//! v2 files: STREAM-sealed segments, a ciphertext Merkle root and the uploader's
//! signature (files spec #3007 §3, §5; #3245).
//!
//! A file is a document of the system type `file` whose `file` tier (tier 8)
//! holds the 32-byte content DEK. The tier is an ordinary [`crate::sealed`]
//! tier — its headers go to the parent's readers (F1) — so this module never
//! wraps a key. It seals the CONTENT, which lives in blob storage as one object
//! per segment:
//!
//! ```text
//! segment_key = HKDF-SHA256(ikm = DEK, salt = L_V2_FILE_SEGMENT_KEY,
//!                           info = lp(hub) ‖ lp(file_id), 32)
//! nonce_i     = prefix(7) ‖ u32be(i) ‖ u8(last)
//! aad_i       = lp(L_V2_FILE_SEGMENT) ‖ u16be(format) ‖ lp(hub) ‖ lp(file_id)
//!             ‖ u32be(i) ‖ u8(last) ‖ u32be(segments)
//! seg_i       = AES-256-GCM(segment_key, nonce_i, plaintext_i, aad_i)   // +16 bytes
//! ```
//!
//! `last` and `segments` are derived from the segment's position, never read from
//! the ciphertext, so a truncated, extended, reordered or re-filed stream fails
//! its AEAD. The plaintext stream is the data followed by zeros up to the
//! [Padmé](padme) length (F3); the true length lives only in the sealed
//! metadata, and the opener takes it and strips the padding.
//!
//! **Integrity.** [`merkle_root`] is computed by the server without keys from the
//! SHA-256 of each stored segment ([`segment_hash`]). The uploader signs the root
//! with its device key ([`sign_file`]); any reader verifies it ([`verify_file`]).

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::crypto_format::{suite, CRYPTO_FORMAT_V2};
use crate::errors::CryptoError;
use crate::group_keys::{GroupRef, Keyring};
use crate::hpke_envelope::decode_hex_exact;
use crate::hub_chain::ChainHead;
use crate::id_profile::check_id;
use crate::labels::{LABEL_V2_FILE_SEGMENT, LABEL_V2_FILE_SEGMENT_KEY, LABEL_V2_FILE_SIG};
use crate::sealed::{
    self, format_u16, lp, rej, DocRef, Header, ReaderSecret, Recipient, SealedTier, Tier,
};
use crate::thread_key::GenerationRecord;

/// The plaintext bytes of every segment but the last (1 MiB).
pub const SEGMENT_SIZE: u64 = 1 << 20;

/// The `type_ref` of a file document.
pub const FILE_TYPE_REF: &str = "file";

/// The `schema_version` of the file tier.
pub const FILE_SCHEMA_VERSION: u32 = 1;

/// The longest file this module lays out (2^40 bytes): far above any hub's
/// per-file limit, and small enough that no size arithmetic here can overflow.
pub const MAX_FILE_SIZE: u64 = 1 << 40;

/// AES-GCM tag bytes every segment ciphertext adds to its plaintext.
pub const SEGMENT_OVERHEAD: u64 = 16;

/// The random per-file nonce prefix (7 bytes).
pub const PREFIX_LEN: usize = 7;

// ── Layout ──

/// Padmé (Nikitin et al., PETS 2019): round `len` up so that it keeps only the
/// top `⌊log2 log2 len⌋ + 1` significant bits. Leaks O(log log len) bits of the
/// length for at most ~12% overhead. `0` and `1` are fixed points.
pub fn padme(len: u64) -> u64 {
    if len < 2 {
        return len;
    }
    let e = 63 - len.leading_zeros();
    let s = (63 - u64::from(e).leading_zeros()) + 1;
    let last_bits = e - s;
    let mask = (1u64 << last_bits) - 1;
    (len + mask) & !mask
}

/// What the server needs before it takes a file: how many segments, and how many
/// padded plaintext bytes they hold in all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLayout {
    pub plaintext_size: u64,
    pub padded_size: u64,
    pub segments: u32,
}

impl FileLayout {
    /// The layout of a file of `plaintext_size` bytes.
    pub fn of(plaintext_size: u64) -> Result<Self, CryptoError> {
        if plaintext_size > MAX_FILE_SIZE {
            return Err(rej("file_too_large", "a file is at most 2^40 bytes"));
        }
        let padded_size = padme(plaintext_size);
        Ok(Self {
            plaintext_size,
            padded_size,
            segments: segments_for(padded_size)?,
        })
    }

    /// A layout a peer sent, checked against the one [`FileLayout::of`] derives.
    pub fn from_parts(
        plaintext_size: u64,
        padded_size: u64,
        segments: u32,
    ) -> Result<Self, CryptoError> {
        let want = Self::of(plaintext_size)?;
        if padded_size != want.padded_size || segments != want.segments {
            return Err(rej(
                "layout_mismatch",
                "padded size and segment count are not the Padmé layout of the plaintext size",
            ));
        }
        Ok(want)
    }

    /// Plaintext bytes (data and padding) segment `i` holds.
    pub fn segment_len(&self, i: u32) -> u64 {
        let start = u64::from(i) * SEGMENT_SIZE;
        self.padded_size.saturating_sub(start).min(SEGMENT_SIZE)
    }

    /// Data bytes (no padding) segment `i` holds.
    pub fn data_len(&self, i: u32) -> u64 {
        let start = u64::from(i) * SEGMENT_SIZE;
        self.plaintext_size
            .saturating_sub(start)
            .min(self.segment_len(i))
    }

    /// The ciphertext length of segment `i`.
    pub fn ciphertext_len(&self, i: u32) -> u64 {
        self.segment_len(i) + SEGMENT_OVERHEAD
    }
}

fn segments_for(padded_size: u64) -> Result<u32, CryptoError> {
    u32::try_from(padded_size.div_ceil(SEGMENT_SIZE).max(1))
        .map_err(|_| rej("file_too_large", "a file has at most 2^32 segments"))
}

/// The ciphertext length bounds of one segment, from the padded size alone: what
/// the server checks without keys when it takes a segment.
pub fn ciphertext_len(padded_size: u64, segments: u32, i: u32) -> Result<u64, CryptoError> {
    if segments_for(padded_size)? != segments {
        return Err(rej(
            "layout_mismatch",
            "segments do not cover the padded size",
        ));
    }
    if i >= segments {
        return Err(rej("segment_out_of_range", "no such segment"));
    }
    let start = u64::from(i) * SEGMENT_SIZE;
    Ok(padded_size.saturating_sub(start).min(SEGMENT_SIZE) + SEGMENT_OVERHEAD)
}

// ── Keys, nonces, AADs ──

struct Ctx {
    format: u32,
    key: Zeroizing<[u8; 32]>,
    hub: String,
    file: String,
    prefix: [u8; PREFIX_LEN],
    layout: FileLayout,
}

impl Ctx {
    fn new(
        dek: &[u8; 32],
        hub: &str,
        file: &str,
        prefix: [u8; PREFIX_LEN],
        layout: FileLayout,
    ) -> Result<Self, CryptoError> {
        check_id("hub", hub)?;
        check_id("file", file)?;
        let mut info = Vec::with_capacity(hub.len() + file.len() + 4);
        lp(&mut info, hub.as_bytes())?;
        lp(&mut info, file.as_bytes())?;
        let hk = Hkdf::<Sha256>::new(Some(LABEL_V2_FILE_SEGMENT_KEY.as_bytes()), dek);
        let mut key = Zeroizing::new([0u8; 32]);
        hk.expand(&info, &mut key[..])
            .map_err(|_| CryptoError::EncryptionFailed("segment key derivation failed".into()))?;
        Ok(Self {
            format: CRYPTO_FORMAT_V2,
            key,
            hub: hub.to_string(),
            file: file.to_string(),
            prefix,
            layout,
        })
    }

    fn nonce(&self, i: u32, last: bool) -> [u8; 12] {
        let mut n = [0u8; 12];
        n[..PREFIX_LEN].copy_from_slice(&self.prefix);
        n[PREFIX_LEN..PREFIX_LEN + 4].copy_from_slice(&i.to_be_bytes());
        n[11] = u8::from(last);
        n
    }

    fn aad(&self, i: u32, last: bool) -> Result<Vec<u8>, CryptoError> {
        let mut a = Vec::with_capacity(160);
        lp(&mut a, LABEL_V2_FILE_SEGMENT.as_bytes())?;
        a.extend_from_slice(&format_u16(self.format)?.to_be_bytes());
        lp(&mut a, self.hub.as_bytes())?;
        lp(&mut a, self.file.as_bytes())?;
        a.extend_from_slice(&i.to_be_bytes());
        a.push(u8::from(last));
        a.extend_from_slice(&self.layout.segments.to_be_bytes());
        Ok(a)
    }

    fn is_last(&self, i: u32) -> bool {
        i + 1 == self.layout.segments
    }

    fn seal(&self, i: u32, data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if i >= self.layout.segments {
            return Err(rej("segment_after_last", "the file has no such segment"));
        }
        if data.len() as u64 != self.layout.data_len(i) {
            return Err(rej(
                "segment_length",
                format!(
                    "segment {i} holds {} data bytes, got {}",
                    self.layout.data_len(i),
                    data.len()
                ),
            ));
        }
        let mut plaintext = Zeroizing::new(vec![0u8; self.layout.segment_len(i) as usize]);
        plaintext[..data.len()].copy_from_slice(data);
        let last = self.is_last(i);
        let cipher = Aes256Gcm::new_from_slice(&self.key[..])
            .map_err(|e| CryptoError::EncryptionFailed(e.to_string()))?;
        cipher
            .encrypt(
                Nonce::from_slice(&self.nonce(i, last)),
                Payload {
                    msg: &plaintext,
                    aad: &self.aad(i, last)?,
                },
            )
            .map_err(|e| CryptoError::EncryptionFailed(e.to_string()))
    }

    fn open(&self, i: u32, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        if i >= self.layout.segments {
            return Err(rej("segment_after_last", "the file has no such segment"));
        }
        let last = self.is_last(i);
        let cipher = Aes256Gcm::new_from_slice(&self.key[..])
            .map_err(|_| rej("segment_auth_failed", "segment did not open"))?;
        let padded = Zeroizing::new(
            cipher
                .decrypt(
                    Nonce::from_slice(&self.nonce(i, last)),
                    Payload {
                        msg: ciphertext,
                        aad: &self.aad(i, last)?,
                    },
                )
                .map_err(|_| {
                    rej(
                        "segment_auth_failed",
                        "the segment is not this file's segment at this position",
                    )
                })?,
        );
        let data_len = self.layout.data_len(i) as usize;
        if padded.len() != self.layout.segment_len(i) as usize
            || padded[data_len..].iter().any(|b| *b != 0)
        {
            return Err(rej(
                "segment_auth_failed",
                "the segment's padding is not zero",
            ));
        }
        Ok(Zeroizing::new(padded[..data_len].to_vec()))
    }
}

// ── The sealer and the opener ──

/// Seals one file a segment at a time, in constant memory.
///
/// Each index is sealed exactly once: the nonce is `prefix ‖ i ‖ last`, so sealing
/// two different plaintexts at one index under one key would reuse a GCM nonce.
/// There is therefore no way to seal an arbitrary index. An upload that must
/// start over (the source changed, the process died) mints a new file — a new
/// DEK, prefix and id — and a retry of one HTTP request re-sends the ciphertext
/// it already has, which the server accepts idempotently (spec §4.1).
pub struct SegmentSealer {
    ctx: Ctx,
    next: u32,
}

impl SegmentSealer {
    /// Start a file from a content DEK and a random prefix (vectors and tests).
    pub(crate) fn from_dek(
        dek: &[u8; 32],
        hub: &str,
        file: &str,
        prefix: [u8; PREFIX_LEN],
        plaintext_size: u64,
    ) -> Result<Self, CryptoError> {
        let layout = FileLayout::of(plaintext_size)?;
        Ok(Self {
            ctx: Ctx::new(dek, hub, file, prefix, layout)?,
            next: 0,
        })
    }

    pub fn layout(&self) -> FileLayout {
        self.ctx.layout
    }

    pub fn prefix(&self) -> [u8; PREFIX_LEN] {
        self.ctx.prefix
    }

    /// How many data bytes the next segment takes.
    pub fn next_data_len(&self) -> u64 {
        self.ctx.layout.data_len(self.next)
    }

    /// The next segment index.
    pub fn next_index(&self) -> u32 {
        self.next
    }

    /// Seal the next segment from exactly [`Self::next_data_len`] data bytes.
    pub fn seal_next(&mut self, data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let ct = self.ctx.seal(self.next, data)?;
        self.next += 1;
        Ok(ct)
    }

    /// Whether every segment has been sealed.
    pub fn is_finished(&self) -> bool {
        self.next == self.ctx.layout.segments
    }
}

/// Opens one file a segment at a time, in constant memory.
pub struct SegmentOpener {
    ctx: Ctx,
    next: u32,
}

impl SegmentOpener {
    pub(crate) fn from_dek(
        dek: &[u8; 32],
        hub: &str,
        file: &str,
        prefix: [u8; PREFIX_LEN],
        layout: FileLayout,
    ) -> Result<Self, CryptoError> {
        Ok(Self {
            ctx: Ctx::new(dek, hub, file, prefix, layout)?,
            next: 0,
        })
    }

    pub fn layout(&self) -> FileLayout {
        self.ctx.layout
    }

    /// Open the next segment of an in-order read.
    pub fn open_next(&mut self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        let i = self.next;
        let data = self.ctx.open(i, ciphertext)?;
        self.next += 1;
        Ok(data)
    }

    /// Open segment `i` (a range read). Does not move the in-order cursor.
    pub fn open_at(&self, i: u32, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        self.ctx.open(i, ciphertext)
    }

    /// End an in-order read: refuses a stream that stopped before its `last`
    /// segment, which no per-segment check can see.
    pub fn finish(&self) -> Result<(), CryptoError> {
        if self.next != self.ctx.layout.segments {
            return Err(rej(
                "file_truncated",
                "the stream ended before the final segment",
            ));
        }
        Ok(())
    }
}

// ── The file tier (the DEK, sealed to the parent's readers) ──

/// A file's identity as a sealed document.
pub fn file_doc(hub: &str, file: &str) -> DocRef {
    DocRef {
        hub: hub.to_string(),
        type_ref: FILE_TYPE_REF.to_string(),
        doc: file.to_string(),
        schema_version: FILE_SCHEMA_VERSION,
        thread: None,
    }
}

/// Everything a client sends at init: the layout, the prefix, the `file` tier,
/// and the sealer that produces the segments.
pub struct NewFile {
    pub sealer: SegmentSealer,
    pub tier: SealedTier,
}

/// Mint a file: a fresh DEK and prefix, the `file` tier sealed to `recipients`
/// (the parent's declared groups or thread generation, F1), and the sealer.
pub fn file_seal_stream(
    hub: &str,
    file: &str,
    plaintext_size: u64,
    recipients: &[Recipient],
    head: &ChainHead,
) -> Result<NewFile, CryptoError> {
    let dek: Zeroizing<[u8; 32]> = Zeroizing::new(crate::rng::array()?);
    let prefix: [u8; PREFIX_LEN] = crate::rng::array()?;
    let tier = sealed::seal_tier(
        CRYPTO_FORMAT_V2,
        &file_doc(hub, file),
        Tier::File,
        &dek[..],
        recipients,
        head,
    )?;
    Ok(NewFile {
        sealer: SegmentSealer::from_dek(&dek, hub, file, prefix, plaintext_size)?,
        tier,
    })
}

/// Open a file: the DEK from the `file` tier through one reader's header, then
/// an opener over the stored layout. `prefix_hex` is the row's clear `prefix`.
#[allow(clippy::too_many_arguments)]
pub fn file_open_stream(
    hub: &str,
    file: &str,
    tier_blob_hex: &str,
    header: &Header,
    secret: &ReaderSecret<'_>,
    prefix_hex: &str,
    plaintext_size: u64,
    padded_size: u64,
    segments: u32,
) -> Result<SegmentOpener, CryptoError> {
    suite(CRYPTO_FORMAT_V2)?;
    let layout = FileLayout::from_parts(plaintext_size, padded_size, segments)?;
    let prefix = decode_prefix(prefix_hex)?;
    let dek_bytes = sealed::open_tier(
        CRYPTO_FORMAT_V2,
        &file_doc(hub, file),
        Tier::File,
        tier_blob_hex,
        header,
        secret,
    )?;
    let dek: Zeroizing<[u8; 32]> = Zeroizing::new(
        dek_bytes[..]
            .try_into()
            .map_err(|_| CryptoError::DecryptionFailed)?,
    );
    SegmentOpener::from_dek(&dek, hub, file, prefix, layout)
}

/// Mint a file for a client: the same as [`file_seal_stream`], but the `file`
/// tier is sealed through the device's [`Keyring`] to the parent's declared
/// `groups` and thread `generations`, under every guard a tier write has
/// (`rotation_pending`, a memberless epoch, a reader-less set). The DEK is drawn
/// here and never crosses the host boundary.
pub fn keyring_file_seal_stream(
    keyring: &Keyring,
    hub: &str,
    file: &str,
    plaintext_size: u64,
    groups: &[GroupRef],
    threads: &[GenerationRecord],
) -> Result<NewFile, CryptoError> {
    let dek: Zeroizing<[u8; 32]> = Zeroizing::new(crate::rng::array()?);
    let prefix: [u8; PREFIX_LEN] = crate::rng::array()?;
    let sealer = SegmentSealer::from_dek(&dek, hub, file, prefix, plaintext_size)?;
    let tier = keyring.seal_tier(&file_doc(hub, file), Tier::File, &dek[..], groups, threads)?;
    Ok(NewFile { sealer, tier })
}

/// Open a file for a client through the device's [`Keyring`]: the first header of
/// `headers` the device holds a secret for yields the DEK, which stays here.
#[allow(clippy::too_many_arguments)]
pub fn keyring_file_open_stream(
    keyring: &Keyring,
    hub: &str,
    file: &str,
    tier_blob_hex: &str,
    headers: &[Header],
    prefix_hex: &str,
    plaintext_size: u64,
    padded_size: u64,
    segments: u32,
) -> Result<SegmentOpener, CryptoError> {
    let layout = FileLayout::from_parts(plaintext_size, padded_size, segments)?;
    let prefix = decode_prefix(prefix_hex)?;
    let dek_bytes = keyring.open_tier(
        CRYPTO_FORMAT_V2,
        &file_doc(hub, file),
        Tier::File,
        tier_blob_hex,
        headers,
    )?;
    let dek: Zeroizing<[u8; 32]> = Zeroizing::new(
        dek_bytes[..]
            .try_into()
            .map_err(|_| CryptoError::DecryptionFailed)?,
    );
    SegmentOpener::from_dek(&dek, hub, file, prefix, layout)
}

/// Parse the clear `prefix` column.
pub fn decode_prefix(prefix_hex: &str) -> Result<[u8; PREFIX_LEN], CryptoError> {
    let b = decode_hex_exact("prefix", prefix_hex, PREFIX_LEN)?;
    let mut out = [0u8; PREFIX_LEN];
    out.copy_from_slice(&b);
    Ok(out)
}

// ── Integrity (F6) ──

/// The hash the server stores per segment and the Merkle leaves are built from.
pub fn segment_hash(ciphertext: &[u8]) -> [u8; 32] {
    Sha256::digest(ciphertext).into()
}

/// The root of the binary SHA-256 Merkle tree over the segment hashes:
/// `leaf = SHA-256(0x00 ‖ segment_hash)`, `node = SHA-256(0x01 ‖ l ‖ r)`, and an
/// unpaired last node of a level is carried up unchanged. Computed by the server
/// from the hashes it stored, without keys.
pub fn merkle_root(segment_hashes: &[[u8; 32]]) -> Result<[u8; 32], CryptoError> {
    if segment_hashes.is_empty() {
        return Err(rej("no_segments", "a file has at least one segment"));
    }
    let mut level: Vec<[u8; 32]> = segment_hashes
        .iter()
        .map(|h| {
            let mut d = Sha256::new();
            d.update([0x00]);
            d.update(h);
            d.finalize().into()
        })
        .collect();
    while level.len() > 1 {
        level = level
            .chunks(2)
            .map(|pair| match pair {
                [l, r] => {
                    let mut d = Sha256::new();
                    d.update([0x01]);
                    d.update(l);
                    d.update(r);
                    d.finalize().into()
                }
                other => other[0],
            })
            .collect();
    }
    Ok(level[0])
}

/// The message an uploader signs:
/// `utf8(L_V2_FILE_SIG) ‖ 0x00 ‖ lp(hub) ‖ lp(file) ‖ merkle_root ‖ H(summary blob)`.
pub fn file_sig_message(
    hub: &str,
    file: &str,
    root: &[u8; 32],
    summary_hash: &[u8; 32],
) -> Result<Vec<u8>, CryptoError> {
    check_id("hub", hub)?;
    check_id("file", file)?;
    let mut m = Vec::with_capacity(160);
    m.extend_from_slice(LABEL_V2_FILE_SIG.as_bytes());
    m.push(0x00);
    lp(&mut m, hub.as_bytes())?;
    lp(&mut m, file.as_bytes())?;
    m.extend_from_slice(root);
    m.extend_from_slice(summary_hash);
    Ok(m)
}

/// `H(summary blob)`: SHA-256 of the bytes of the sealed `summary` tier blob.
///
/// The spec text commits to the summary PLAINTEXT. A bare hash of a guessable
/// plaintext (a name, a MIME type, a size, a content hash) is a confirmation
/// oracle for anyone who sees the signature row, which is the server. The sealed
/// blob is ciphertext under a fresh DEK, so its hash confirms nothing, and the
/// server can recompute it over the blob it stores: it checks that the signed
/// summary is the summary it holds, and a summary swapped after signing breaks
/// the signature for every reader.
pub fn summary_blob_hash(summary_blob_hex: &str) -> Result<[u8; 32], CryptoError> {
    let blob = crate::hpke_envelope::decode_hex_min("summary blob", summary_blob_hex, 1)?;
    Ok(Sha256::digest(&blob).into())
}

/// SHA-256 of plaintext bytes: the `plaintext_sha256` commitment inside the sealed
/// metadata, which a reader compares with the opened content (evidence step 5).
pub fn plaintext_sha256(plaintext: &[u8]) -> [u8; 32] {
    Sha256::digest(plaintext).into()
}

/// Sign a file with the uploader's device signing seed.
pub fn sign_file(
    signing_seed: &[u8; 32],
    hub: &str,
    file: &str,
    root: &[u8; 32],
    summary_hash: &[u8; 32],
) -> Result<[u8; 64], CryptoError> {
    let key = SigningKey::from_bytes(signing_seed);
    Ok(key
        .sign(&file_sig_message(hub, file, root, summary_hash)?)
        .to_bytes())
}

/// Verify an uploader's signature over a file, with `signature_invalid` as the
/// one refusal. Whether the key was an active device of the uploader when it
/// signed is a sigchain question the caller answers.
pub fn verify_file(
    pubkey: &[u8; 32],
    hub: &str,
    file: &str,
    root: &[u8; 32],
    summary_hash: &[u8; 32],
    signature: &[u8],
) -> Result<(), CryptoError> {
    let bad = || {
        rej(
            "signature_invalid",
            "the uploader signature does not verify",
        )
    };
    let key = VerifyingKey::from_bytes(pubkey).map_err(|_| bad())?;
    if key.is_weak() {
        return Err(bad());
    }
    let sig = Signature::from_slice(signature).map_err(|_| bad())?;
    key.verify(&file_sig_message(hub, file, root, summary_hash)?, &sig)
        .map_err(|_| bad())
}

/// Check a stored root against the segment hashes a verifier recomputed
/// (evidence verification step 2, §5).
pub fn check_root(segment_hashes: &[[u8; 32]], stored_root: &[u8; 32]) -> Result<(), CryptoError> {
    if &merkle_root(segment_hashes)? != stored_root {
        return Err(rej(
            "root_mismatch",
            "the segments do not hash to the stored Merkle root",
        ));
    }
    Ok(())
}

// ── The server's op surface (no keys, no content) ──

fn hex32(field: &str, v: &str) -> Result<[u8; 32], CryptoError> {
    let b = decode_hex_exact(field, v, 32)?;
    let mut out = [0u8; 32];
    out.copy_from_slice(&b);
    Ok(out)
}

/// The server's file ops, JSON in and JSON out (`ffi_server::ffi_file`). The
/// server holds no DEK and sees no plaintext: it checks a layout, computes a root
/// from the segment hashes it stored, and verifies the uploader's signature.
///
/// | `op` | request | response |
/// |---|---|---|
/// | `layout` | `{paddedSize, segments}` | `{ciphertextLens: [first, last], segmentSize}` — refuses a padded size that is not a Padmé length or a count that does not cover it (`layout_mismatch`) |
/// | `merkleRoot` | `{segmentHashes: [hex32]}` | `{root}` |
/// | `verifySignature` | `{pubkey, hub, file, root, summaryHash, signature}` | `{ok: true}` or `signature_invalid` |
/// | `summaryBlobHash` | `{summaryBlob}` | `{summaryHash}` |
pub fn server_call(op: &str, request: serde_json::Value) -> Result<serde_json::Value, CryptoError> {
    use serde_json::json;
    let str_of = |k: &str| -> Result<&str, CryptoError> {
        request
            .get(k)
            .and_then(|v| v.as_str())
            .ok_or_else(|| CryptoError::InvalidFormat(format!("file op {op}: {k} is required")))
    };
    Ok(match op {
        "layout" => {
            let padded = request
                .get("paddedSize")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| CryptoError::InvalidFormat("paddedSize is required".into()))?;
            let segments = request
                .get("segments")
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| CryptoError::InvalidFormat("segments is required".into()))?;
            if padded > MAX_FILE_SIZE || padme(padded) != padded {
                return Err(rej("layout_mismatch", "paddedSize is not a Padmé length"));
            }
            json!({
                "ciphertextLens": [
                    ciphertext_len(padded, segments, 0)?,
                    ciphertext_len(padded, segments, segments - 1)?
                ],
                "segmentSize": SEGMENT_SIZE,
            })
        }
        "merkleRoot" => {
            let hashes = request
                .get("segmentHashes")
                .and_then(|v| v.as_array())
                .ok_or_else(|| CryptoError::InvalidFormat("segmentHashes is required".into()))?
                .iter()
                .map(|h| hex32("segmentHash", h.as_str().unwrap_or("")))
                .collect::<Result<Vec<_>, _>>()?;
            json!({ "root": hex::encode(merkle_root(&hashes)?) })
        }
        "verifySignature" => {
            let sig =
                crate::hpke_envelope::decode_hex_exact("signature", str_of("signature")?, 64)?;
            verify_file(
                &hex32("pubkey", str_of("pubkey")?)?,
                str_of("hub")?,
                str_of("file")?,
                &hex32("root", str_of("root")?)?,
                &hex32("summaryHash", str_of("summaryHash")?)?,
                &sig,
            )?;
            json!({ "ok": true })
        }
        "summaryBlobHash" => {
            json!({ "summaryHash": hex::encode(summary_blob_hash(str_of("summaryBlob")?)?) })
        }
        other => {
            return Err(CryptoError::InvalidInput(format!(
                "unknown file op {other}"
            )))
        }
    })
}

/// [`server_call`] over `{"op": …, …rest}` JSON text.
pub fn server_call_json(request_json: &str) -> Result<String, CryptoError> {
    let mut v: serde_json::Value = serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("file request: {e}")))?;
    let op = v
        .as_object_mut()
        .and_then(|o| o.remove("op"))
        .and_then(|o| o.as_str().map(str::to_string))
        .ok_or_else(|| CryptoError::InvalidFormat("file request has no op".into()))?;
    Ok(serde_json::to_string(&server_call(&op, v)?)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn padme_matches_the_paper() {
        assert_eq!(padme(0), 0);
        assert_eq!(padme(1), 1);
        assert_eq!(padme(9), 10);
        assert_eq!(padme(10), 10);
        assert_eq!(padme(1000), 1024);
        assert!(padme(33_000_000) as f64 / 33_000_000.0 <= 1.12);
        for l in [2u64, 3, 100, 4097, 1 << 20, (1 << 20) + 1, 99_999_999] {
            assert!(padme(l) >= l);
            assert_eq!(padme(padme(l)), padme(l));
        }
    }

    #[test]
    fn layout_covers_the_padded_size() {
        for size in [
            0u64,
            1,
            5,
            SEGMENT_SIZE - 1,
            SEGMENT_SIZE,
            SEGMENT_SIZE + 1,
            33_000_000,
        ] {
            let l = FileLayout::of(size).unwrap();
            let data: u64 = (0..l.segments).map(|i| l.data_len(i)).sum();
            let all: u64 = (0..l.segments).map(|i| l.segment_len(i)).sum();
            assert_eq!(data, size);
            assert_eq!(all, l.padded_size);
            assert!(l.segments >= 1);
        }
    }

    #[test]
    fn a_file_sealed_to_a_group_opens_through_its_header_and_only_as_itself() {
        use crate::sealed::tests::{group, head};
        let hub = "7d3e9a10-4b2c-4f5e-8a1d-2c3b4a5d6e7f";
        let file = "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c";
        let (sk, r) = group(&"11".repeat(16), 2);
        let data = pattern_bytes(SEGMENT_SIZE as usize + 100);
        let mut nf = file_seal_stream(hub, file, data.len() as u64, &[r], &head()).unwrap();
        assert_eq!(nf.tier.tier, Tier::File as u8);
        let layout = nf.sealer.layout();
        assert_eq!(layout.segments, 2);
        let prefix = hex::encode(nf.sealer.prefix());
        let mut cts = Vec::new();
        let mut off = 0usize;
        while !nf.sealer.is_finished() {
            let n = nf.sealer.next_data_len() as usize;
            cts.push(nf.sealer.seal_next(&data[off..off + n]).unwrap());
            off += n;
        }
        let secret = ReaderSecret { format: 2, sk: &sk };
        let open = |hub: &str, file: &str| {
            file_open_stream(
                hub,
                file,
                &nf.tier.blob,
                &nf.tier.headers[0],
                &secret,
                &prefix,
                layout.plaintext_size,
                layout.padded_size,
                layout.segments,
            )
        };
        let mut o = open(hub, file).unwrap();
        let mut got = Vec::new();
        for c in &cts {
            got.extend_from_slice(&o.open_next(c).unwrap());
        }
        o.finish().unwrap();
        assert_eq!(got, data);
        // The file tier is bound to its own hub and file id.
        assert!(open("1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", file).is_err());
        assert!(open(hub, "ffffffffffffffffffffffffffffffff").is_err());
        // A range read opens one segment without the cursor.
        assert_eq!(
            &o.open_at(1, &cts[1]).unwrap()[..],
            &data[SEGMENT_SIZE as usize..]
        );
    }

    fn pattern_bytes(n: usize) -> Vec<u8> {
        (0..n).map(|j| (j * 7 % 251) as u8).collect()
    }

    #[test]
    fn a_segment_of_the_wrong_length_is_refused_before_sealing() {
        let mut s = SegmentSealer::from_dek(&[1; 32], "h1", "f1", [0; 7], 10).unwrap();
        assert_eq!(s.seal_next(&[0; 9]).unwrap_err().code(), "segment_length");
    }

    #[test]
    fn the_merkle_root_is_order_and_content_sensitive() {
        let h = |b: u8| segment_hash(&[b]);
        let a = merkle_root(&[h(1), h(2), h(3)]).unwrap();
        assert_ne!(a, merkle_root(&[h(2), h(1), h(3)]).unwrap());
        assert_ne!(a, merkle_root(&[h(1), h(2)]).unwrap());
        assert_ne!(a, merkle_root(&[h(1), h(2), h(3), h(3)]).unwrap());
        assert_eq!(merkle_root(&[]).unwrap_err().code(), "no_segments");
    }

    #[test]
    fn the_server_surface_checks_layout_root_and_signature_without_keys() {
        use serde_json::json;
        let l = FileLayout::of(2_621_440).unwrap();
        let ok = server_call(
            "layout",
            json!({"paddedSize": l.padded_size, "segments": l.segments}),
        )
        .unwrap();
        assert_eq!(ok["ciphertextLens"][0], SEGMENT_SIZE + 16);
        assert_eq!(ok["ciphertextLens"][1], SEGMENT_SIZE / 2 + 16);
        // 2_621_441 is not a Padmé length; nor does 2 cover 2.5 MiB.
        for bad in [
            json!({"paddedSize": 2_621_441u64, "segments": 3}),
            json!({"paddedSize": 2_621_440u64, "segments": 2}),
        ] {
            assert_eq!(
                server_call("layout", bad).unwrap_err().code(),
                "layout_mismatch"
            );
        }
        let hashes: Vec<String> = (0..3u8).map(|b| hex::encode(segment_hash(&[b]))).collect();
        let root = server_call("merkleRoot", json!({"segmentHashes": hashes})).unwrap();
        let seed = [5u8; 32];
        let pk = SigningKey::from_bytes(&seed).verifying_key().to_bytes();
        let r = hex32("root", root["root"].as_str().unwrap()).unwrap();
        let sh = [3u8; 32];
        let sig = sign_file(&seed, "h1", "f1", &r, &sh).unwrap();
        let req = |hub: &str| {
            json!({"pubkey": hex::encode(pk), "hub": hub, "file": "f1",
                   "root": hex::encode(r), "summaryHash": hex::encode(sh),
                   "signature": hex::encode(sig)})
        };
        assert!(server_call("verifySignature", req("h1")).is_ok());
        assert_eq!(
            server_call("verifySignature", req("h2"))
                .unwrap_err()
                .code(),
            "signature_invalid"
        );
    }
}
