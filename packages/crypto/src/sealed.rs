//! Format-2 sealed documents: the v2 DEK header (wire spec §2, #2961 Model 2).
//!
//! A **document** is `(hub, type_ref, doc_id)`. Each of its sealed **tiers** is
//! written under a fresh DEK (D5), padded with [`crate::padding`] (D6), and
//! AES-256-GCM-sealed with the **content AAD**:
//!
//! ```text
//! commit      = HKDF-SHA256(salt = L_V2_DEK_COMMIT, ikm = DEK, info = content_aad)   // 32 B
//! blob        = u16be(format) ‖ commit ‖ nonce(12) ‖ AES-256-GCM(DEK, pad(pt), content_aad ‖ commit)
//! content_aad = lp(L_V2_CONTENT) ‖ u16be(format) ‖ lp(hub) ‖ lp(type_ref) ‖ lp(doc)
//!             ‖ u8(tier) ‖ u32be(schema_version)
//! ```
//!
//! The DEK is wrapped once per reader in a **header** to a group epoch
//! (`hk = 1`) or a thread-key generation (`hk = 2`):
//!
//! ```text
//! header_aad  = lp(L_V2_HEADER) ‖ lp(content_aad) ‖ u8(hk) ‖ rid(16) ‖ u32be(epoch)
//!             ‖ u64be(head_seq) ‖ head_hash(32)
//! ct          = HPKE.Seal(suite(format), pk, info = L_V2_DEK_WRAP, aad = header_aad, DEK)
//! ```
//!
//! No host builds an AAD, a label or a tier: they exist only inside this
//! module. A header is sealed only to an epoch or generation whose `format`
//! equals the row's; anything else is `format_mismatch`, on seal and on open.
//!
//! A **re-wrap** ([`rewrap_header`]) keeps the DEK and the blob and replaces one
//! header (#2961 A4, D5): revocation, definition changes and the #2947
//! reconciliation all run through it, one compare-and-set row at a time.
//!
//! **Key commitment (#3674).** The server holds no key, so it cannot tell a
//! header that wraps the tier's DEK from one that wraps another: readers do.
//! The seal writes `commit` into the blob, where the blob's AEAD binds it, and
//! every DEK a header opens to is checked against it — before the content is
//! opened and before the key is wrapped again. A header for another key is
//! `header_key_mismatch`.

use hkdf::Hkdf;
use hpke::rand_core::CryptoRng;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::crypto_format::{suite, CRYPTO_FORMAT_V2};
use crate::encryption::{aes256gcm_decrypt, aes256gcm_encrypt_with_nonce};
use crate::errors::CryptoError;
use crate::hpke_envelope::{decode_hex_exact, decode_hex_min, HpkeEnvelope};
use crate::hub_chain::ChainHead;
use crate::id_profile::check_id;
use crate::kem;
use crate::labels::{LABEL_V2_CONTENT, LABEL_V2_DEK_COMMIT, LABEL_V2_DEK_WRAP, LABEL_V2_HEADER};

pub(crate) fn rej(code: &'static str, detail: impl Into<String>) -> CryptoError {
    CryptoError::V2Rejected {
        code,
        detail: detail.into(),
    }
}

// ── Tuple encoding (D3) ──

/// `lp(b) = u16be(len(b)) ‖ b`. Longer than 65535 is an error, never truncated.
pub(crate) fn lp(out: &mut Vec<u8>, b: &[u8]) -> Result<(), CryptoError> {
    let len = u16::try_from(b.len())
        .map_err(|_| rej("aad_overflow", "an AAD field is longer than 65535 bytes"))?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(b);
    Ok(())
}

/// The format as the u16 every v2 AAD and blob prefix carries.
pub(crate) fn format_u16(format: u32) -> Result<u16, CryptoError> {
    suite(format)?;
    u16::try_from(format).map_err(|_| rej("unknown_format", "format does not fit u16"))
}

/// Decode a 16-byte id (`group_id`, thread `rid`) from lowercase hex.
pub(crate) fn id16(field: &str, hex_str: &str) -> Result<[u8; 16], CryptoError> {
    let b = decode_hex_exact(field, hex_str, 16)?;
    let mut out = [0u8; 16];
    out.copy_from_slice(&b);
    Ok(out)
}

/// Decode a 32-byte hash from lowercase hex.
pub(crate) fn hash32(field: &str, hex_str: &str) -> Result<[u8; 32], CryptoError> {
    let b = decode_hex_exact(field, hex_str, 32)?;
    let mut out = [0u8; 32];
    out.copy_from_slice(&b);
    Ok(out)
}

// ── Objects (§2.1) ──

/// A tier: the closed enum the crate owns (#2947). Adding one is a crate
/// change, never a definition change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[repr(u8)]
pub enum Tier {
    Summary = 1,
    Fields = 2,
    Pii = 3,
    /// Hub-level vocabulary (tags, teams, role bundles, shift names) sealed to
    /// the `members` group (#2961 "The hub key today, and the move").
    Hub = 4,
    /// A thread key's secret, sealed to `responders` and `admins` (§2.7).
    ThreadKey = 5,
    /// A message, sealed to its thread's current generation (§2.7).
    Message = 6,
    /// A personal export (the notes export, #2961 stage 2 decision 2), sealed
    /// to the exporting user's own user group.
    Export = 7,
    /// A file's content DEK, sealed to its parent's readers (files spec #3007
    /// §2, #3245). The content is segments in blob storage (`crate::file`),
    /// never a blob in a tier. Spec text calls this "tier 7"; 7 was already
    /// `Export`, so the next free number is 8 and it is a permanent identity.
    File = 8,
}

impl Tier {
    pub const ALL: [Tier; 8] = [
        Tier::Summary,
        Tier::Fields,
        Tier::Pii,
        Tier::Hub,
        Tier::ThreadKey,
        Tier::Message,
        Tier::Export,
        Tier::File,
    ];

    pub fn from_u8(v: u8) -> Result<Self, CryptoError> {
        Self::ALL
            .iter()
            .copied()
            .find(|t| *t as u8 == v)
            .ok_or_else(|| rej("unknown_tier", format!("tier {v} is not defined")))
    }
}

/// What a header wraps the DEK to: its header kind `hk` (§2.1, §2.4). Not the
/// grant field `rkind` (device, PUK, escrow), which is a different enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum HeaderKind {
    Group = 1,
    Thread = 2,
}

impl HeaderKind {
    pub fn from_u8(v: u8) -> Result<Self, CryptoError> {
        match v {
            1 => Ok(Self::Group),
            2 => Ok(Self::Thread),
            _ => Err(rej("unknown_header_kind", format!("hk {v} is not defined"))),
        }
    }
}

/// A document reference: everything the content AAD binds but the tier.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocRef {
    pub hub: String,
    pub type_ref: String,
    pub doc: String,
    /// The definition version the tier was written under.
    pub schema_version: u32,
    /// The thread a `message` tier belongs to (§2.7), and only that tier: the
    /// content AAD binds it, so a message's blob opens under its own thread
    /// alone — never one the server re-files it under.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
}

impl DocRef {
    fn check(&self, tier: Tier) -> Result<(), CryptoError> {
        check_id("hub", &self.hub)?;
        check_id("typeRef", &self.type_ref)?;
        check_id("doc", &self.doc)?;
        match (tier, &self.thread) {
            (Tier::Message, Some(t)) => check_id("thread", t),
            (Tier::Message, None) => Err(rej(
                "thread_mismatch",
                "a message names the thread it belongs to",
            )),
            (_, Some(_)) => Err(rej("thread_mismatch", "only a message names a thread")),
            (_, None) => Ok(()),
        }
    }
}

/// One reader of a tier: a group epoch or a thread-key generation, and the
/// public key and format the chain (or the signed generation record) gives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Recipient {
    pub hk: u8,
    /// 16 bytes, hex: a `group_id` or a thread `rid`.
    pub rid: String,
    pub epoch: u32,
    /// The `format` of the epoch or generation (§5.6, §2.7).
    pub format: u32,
    /// Its KEM public key, hex.
    pub pk: String,
}

/// One header (§2.7 wire shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Header {
    pub tier: u8,
    pub hk: u8,
    pub rid: String,
    pub epoch: u32,
    pub head: ChainHead,
    pub enc: String,
    pub ct: String,
}

/// A sealed tier: the content blob and one header per reader.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SealedTier {
    pub tier: u8,
    /// `hex(u16be(format) ‖ commit ‖ nonce ‖ ct ‖ tag)`.
    pub blob: String,
    pub headers: Vec<Header>,
}

// ── AADs (D3, D4) ──

pub(crate) fn content_aad(format: u32, doc: &DocRef, tier: Tier) -> Result<Vec<u8>, CryptoError> {
    doc.check(tier)?;
    let mut a = Vec::with_capacity(200);
    lp(&mut a, LABEL_V2_CONTENT.as_bytes())?;
    a.extend_from_slice(&format_u16(format)?.to_be_bytes());
    lp(&mut a, doc.hub.as_bytes())?;
    lp(&mut a, doc.type_ref.as_bytes())?;
    lp(&mut a, doc.doc.as_bytes())?;
    a.push(tier as u8);
    a.extend_from_slice(&doc.schema_version.to_be_bytes());
    // A message's thread (only a message has one, `DocRef::check`).
    if let Some(t) = &doc.thread {
        lp(&mut a, t.as_bytes())?;
    }
    Ok(a)
}

pub(crate) fn header_aad(
    content_aad: &[u8],
    hk: HeaderKind,
    rid: &[u8; 16],
    epoch: u32,
    head: &ChainHead,
) -> Result<Vec<u8>, CryptoError> {
    let head_hash = hash32("head.hash", &head.hash)?;
    let mut a = Vec::with_capacity(content_aad.len() + 96);
    lp(&mut a, LABEL_V2_HEADER.as_bytes())?;
    lp(&mut a, content_aad)?;
    a.push(hk as u8);
    a.extend_from_slice(rid);
    a.extend_from_slice(&epoch.to_be_bytes());
    a.extend_from_slice(&head.seq.to_be_bytes());
    a.extend_from_slice(&head_hash);
    Ok(a)
}

// ── Key commitment (#3674) ──

/// Bytes of a tier's key commitment.
pub const COMMIT_LEN: usize = 32;

/// `HKDF-SHA256(salt = L_V2_DEK_COMMIT, ikm = DEK, info = content_aad)`. The
/// content AAD binds the document and the tier, so a commitment is of one key
/// for one tier.
fn dek_commit(dek: &[u8; 32], caad: &[u8]) -> Result<[u8; COMMIT_LEN], CryptoError> {
    let mut commit = [0u8; COMMIT_LEN];
    Hkdf::<Sha256>::new(Some(LABEL_V2_DEK_COMMIT.as_bytes()), dek)
        .expand(caad, &mut commit)
        .map_err(|_| CryptoError::EncryptionFailed("key commitment derivation failed".into()))?;
    Ok(commit)
}

/// The blob's AEAD AAD: the content AAD, then the commitment the blob carries,
/// so neither can be swapped.
fn blob_aad(caad: &[u8], commit: &[u8; COMMIT_LEN]) -> Vec<u8> {
    [caad, commit].concat()
}

fn check_recipient_format(row_format: u32, r: &Recipient) -> Result<(), CryptoError> {
    if r.format != row_format {
        return Err(rej(
            "format_mismatch",
            format!(
                "a format-{row_format} row cannot be sealed to a format-{} key",
                r.format
            ),
        ));
    }
    Ok(())
}

fn check_head(head: &ChainHead) -> Result<(), CryptoError> {
    if head.seq == 0 {
        return Err(rej(
            "invalid_head",
            "a header binds a validated head (seq ≥ 1)",
        ));
    }
    hash32("head.hash", &head.hash)?;
    Ok(())
}

fn wrap_dek<R: CryptoRng>(
    format: u32,
    caad: &[u8],
    tier: Tier,
    dek: &[u8; 32],
    r: &Recipient,
    head: &ChainHead,
    rng: &mut R,
) -> Result<Header, CryptoError> {
    check_recipient_format(format, r)?;
    let hk = HeaderKind::from_u8(r.hk)?;
    let rid = id16("rid", &r.rid)?;
    let haad = header_aad(caad, hk, &rid, r.epoch, head)?;
    let env = kem::seal_with_rng(format, &r.pk, LABEL_V2_DEK_WRAP, &haad, dek, rng)?;
    Ok(Header {
        tier: tier as u8,
        hk: r.hk,
        rid: r.rid.clone(),
        epoch: r.epoch,
        head: head.clone(),
        enc: env.enc,
        ct: env.ct,
    })
}

// ── Seal / open ──

/// Seal one tier of `doc` to `recipients` under a fresh DEK, binding the
/// writer's validated chain `head` in every header.
pub fn seal_tier(
    format: u32,
    doc: &DocRef,
    tier: Tier,
    plaintext: &[u8],
    recipients: &[Recipient],
    head: &ChainHead,
) -> Result<SealedTier, CryptoError> {
    crate::rng::with_os_rng(|rng| {
        seal_tier_with_rng(format, doc, tier, plaintext, recipients, head, rng)
    })
}

/// [`seal_tier`] with an explicit RNG (the seeded vectors).
pub(crate) fn seal_tier_with_rng<R: CryptoRng>(
    format: u32,
    doc: &DocRef,
    tier: Tier,
    plaintext: &[u8],
    recipients: &[Recipient],
    head: &ChainHead,
    rng: &mut R,
) -> Result<SealedTier, CryptoError> {
    if recipients.is_empty() {
        return Err(rej(
            "no_recipient",
            "a tier is sealed to at least one reader",
        ));
    }
    check_head(head)?;
    for r in recipients {
        check_recipient_format(format, r)?;
    }
    let caad = content_aad(format, doc, tier)?;
    let mut dek = Zeroizing::new([0u8; 32]);
    rng.fill_bytes(&mut dek[..]);
    let padded = Zeroizing::new(crate::padding::pad_to_bucket_with(plaintext, |t| {
        rng.fill_bytes(t);
        Ok(())
    })?);
    let mut nonce = [0u8; 12];
    rng.fill_bytes(&mut nonce);
    let commit = dek_commit(&dek, &caad)?;
    let packed = aes256gcm_encrypt_with_nonce(&dek, &nonce, &padded, &blob_aad(&caad, &commit))?;
    let mut blob = Vec::with_capacity(2 + COMMIT_LEN + packed.len());
    blob.extend_from_slice(&format_u16(format)?.to_be_bytes());
    blob.extend_from_slice(&commit);
    blob.extend_from_slice(&packed);
    let headers = recipients
        .iter()
        .map(|r| wrap_dek(format, &caad, tier, &dek, r, head, rng))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SealedTier {
        tier: tier as u8,
        blob: hex::encode(blob),
        headers,
    })
}

/// The secret a reader holds for a header's recipient: a group epoch secret or
/// a thread-key secret, and the `format` of that epoch or generation.
pub struct ReaderSecret<'a> {
    pub format: u32,
    pub sk: &'a [u8; 32],
}

fn check_header_shape(tier: Tier, header: &Header) -> Result<(), CryptoError> {
    if header.tier != tier as u8 {
        return Err(rej("tier_mismatch", "the header names another tier"));
    }
    Ok(())
}

/// Open a header's DEK, and check it is the key `commit` names: the only way
/// the crate takes a DEK out of a header, so no open and no re-wrap skips the
/// check (#3674).
fn open_dek(
    format: u32,
    doc: &DocRef,
    tier: Tier,
    commit: &[u8; COMMIT_LEN],
    header: &Header,
    secret: &ReaderSecret<'_>,
) -> Result<(Vec<u8>, Zeroizing<[u8; 32]>), CryptoError> {
    suite(format)?;
    if secret.format != format {
        return Err(rej(
            "format_mismatch",
            format!(
                "a format-{format} header cannot be opened with a format-{} key",
                secret.format
            ),
        ));
    }
    check_header_shape(tier, header)?;
    let hk = HeaderKind::from_u8(header.hk)?;
    let rid = id16("rid", &header.rid)?;
    check_head(&header.head)?;
    let caad = content_aad(format, doc, tier)?;
    let haad = header_aad(&caad, hk, &rid, header.epoch, &header.head)?;
    let env = HpkeEnvelope {
        enc: header.enc.clone(),
        ct: header.ct.clone(),
    };
    let dek = kem::open_key(format, secret.sk, LABEL_V2_DEK_WRAP, &haad, &env)?;
    if !bool::from(dek_commit(&dek, &caad)?.ct_eq(commit)) {
        return Err(rej(
            "header_key_mismatch",
            format!(
                "the header to hk {} rid {} epoch {} wraps a key that is not the key of tier {} of {}/{}",
                header.hk, header.rid, header.epoch, header.tier, doc.type_ref, doc.doc
            ),
        ));
    }
    Ok((caad, dek))
}

/// Bytes a blob carries besides its padded plaintext: the format prefix, the
/// key commitment, the nonce and the GCM tag.
pub const BLOB_OVERHEAD: usize = 2 + COMMIT_LEN + 12 + 16;

/// Whether `len` is the byte length of a padded blob: `2 + 32 + 12 + 2^k + 16`
/// with `k ≥ 9` (§1.3, §2.6). Every blob [`seal_tier`] writes has one, so a
/// stored length never says more than the bucket the plaintext fell in.
pub fn is_padded_blob_len(len: usize) -> bool {
    len.checked_sub(BLOB_OVERHEAD)
        .is_some_and(|b| b >= crate::padding::MIN_BUCKET && b.is_power_of_two())
}

/// A blob, split: its key commitment and its AES-GCM part.
struct Blob {
    commit: [u8; COMMIT_LEN],
    body: Vec<u8>,
}

/// Split a blob, refusing a length that is not a padding bucket
/// (`padding_bucket`) and a format prefix that differs from the row's column
/// (`format_mismatch`).
fn parse_blob(format: u32, blob_hex: &str) -> Result<Blob, CryptoError> {
    let blob = decode_hex_min("blob", blob_hex, BLOB_OVERHEAD)?;
    if !is_padded_blob_len(blob.len()) {
        return Err(rej(
            "padding_bucket",
            format!(
                "a {}-byte blob is not 2 + 32 + 12 + 2^k + 16 bytes with k >= 9",
                blob.len()
            ),
        ));
    }
    let prefix = u16::from_be_bytes([blob[0], blob[1]]);
    if u32::from(prefix) != format {
        return Err(rej(
            "format_mismatch",
            format!("the blob says format {prefix}, the row says {format}"),
        ));
    }
    let mut commit = [0u8; COMMIT_LEN];
    commit.copy_from_slice(&blob[2..2 + COMMIT_LEN]);
    Ok(Blob {
        commit,
        body: blob[2 + COMMIT_LEN..].to_vec(),
    })
}

/// The key commitment a blob carries, hex: what a re-wrap or an added reader
/// of its tier is checked against.
pub fn blob_commit(format: u32, blob_hex: &str) -> Result<String, CryptoError> {
    Ok(hex::encode(parse_blob(format, blob_hex)?.commit))
}

/// Open one tier with the secret of one of its headers' recipients.
pub fn open_tier(
    format: u32,
    doc: &DocRef,
    tier: Tier,
    blob_hex: &str,
    header: &Header,
    secret: &ReaderSecret<'_>,
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let blob = parse_blob(format, blob_hex)?;
    let (caad, dek) = open_dek(format, doc, tier, &blob.commit, header, secret)?;
    let padded = Zeroizing::new(aes256gcm_decrypt(
        &dek,
        &blob.body,
        &blob_aad(&caad, &blob.commit),
    )?);
    // Past the AEAD every fault is the one opaque `decryption_failed`: a padding
    // fault in authenticated bytes must not be told apart from a wrong key.
    let plaintext = crate::padding::unpad(&padded).map_err(|_| CryptoError::DecryptionFailed)?;
    Ok(Zeroizing::new(plaintext))
}

/// Re-wrap: open `header`'s DEK with `secret` and wrap the SAME DEK to
/// `to`, binding `head`. The blob is untouched (#2961 A4, D5). `commit` is the
/// tier's ([`blob_commit`]): a `header` wrapping another key is
/// `header_key_mismatch`, so the new header never carries it on (#3674).
#[allow(clippy::too_many_arguments)]
pub(crate) fn rewrap_header(
    format: u32,
    doc: &DocRef,
    tier: Tier,
    commit: &str,
    header: &Header,
    secret: &ReaderSecret<'_>,
    to: &Recipient,
    head: &ChainHead,
) -> Result<Header, CryptoError> {
    crate::rng::with_os_rng(|rng| {
        rewrap_header_with_rng(format, doc, tier, commit, header, secret, to, head, rng)
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn rewrap_header_with_rng<R: CryptoRng>(
    format: u32,
    doc: &DocRef,
    tier: Tier,
    commit: &str,
    header: &Header,
    secret: &ReaderSecret<'_>,
    to: &Recipient,
    head: &ChainHead,
    rng: &mut R,
) -> Result<Header, CryptoError> {
    check_head(head)?;
    let commit = hash32("commit", commit)?;
    let (caad, dek) = open_dek(format, doc, tier, &commit, header, secret)?;
    wrap_dek(format, &caad, tier, &dek, to, head, rng)
}

/// The format a v2 writer stamps (re-exported for hosts that must name it).
pub const SEALED_FORMAT: u32 = CRYPTO_FORMAT_V2;

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn doc() -> DocRef {
        DocRef {
            hub: "0b7c5a1e-2d4f-4c8a-9e1b-3f6d2a7c9e0f".into(),
            type_ref: "tags".into(),
            doc: "doc-1".into(),
            schema_version: 1,
            thread: None,
        }
    }

    pub(crate) fn head() -> ChainHead {
        ChainHead {
            seq: 7,
            hash: "ab".repeat(32),
        }
    }

    pub(crate) fn group(rid: &str, epoch: u32) -> (Zeroizing<[u8; 32]>, Recipient) {
        let (sk, pk) = kem::generate(2).unwrap();
        (
            sk,
            Recipient {
                hk: 1,
                rid: rid.into(),
                epoch,
                format: 2,
                pk,
            },
        )
    }

    #[test]
    fn roundtrip_two_readers_same_dek_padded() {
        let (ska, a) = group(&"11".repeat(16), 1);
        let (skb, b) = group(&"22".repeat(16), 3);
        let t = seal_tier(2, &doc(), Tier::Hub, b"tag names", &[a, b], &head()).unwrap();
        // 2 + 32 + 12 + 512 + 16 bytes
        assert_eq!(t.blob.len(), 2 * (2 + 32 + 12 + 512 + 16));
        assert_eq!(&t.blob[..4], "0002");
        for (h, sk) in t.headers.iter().zip([&ska, &skb]) {
            let s = ReaderSecret { format: 2, sk };
            let pt = open_tier(2, &doc(), Tier::Hub, &t.blob, h, &s).unwrap();
            assert_eq!(&*pt, b"tag names");
        }
    }

    #[test]
    fn every_bound_field_is_bound() {
        let (sk, a) = group(&"11".repeat(16), 1);
        let t = seal_tier(2, &doc(), Tier::Summary, b"x", &[a], &head()).unwrap();
        let s = ReaderSecret { format: 2, sk: &sk };
        let h = &t.headers[0];
        let mut d = doc();
        d.hub = "other-hub".into();
        assert!(open_tier(2, &d, Tier::Summary, &t.blob, h, &s).is_err());
        let mut d = doc();
        d.type_ref = "teams".into();
        assert!(open_tier(2, &d, Tier::Summary, &t.blob, h, &s).is_err());
        let mut d = doc();
        d.doc = "doc-2".into();
        assert!(open_tier(2, &d, Tier::Summary, &t.blob, h, &s).is_err());
        let mut d = doc();
        d.schema_version = 2;
        assert!(open_tier(2, &d, Tier::Summary, &t.blob, h, &s).is_err());
        let mut h2 = h.clone();
        h2.tier = Tier::Fields as u8;
        assert!(open_tier(2, &doc(), Tier::Fields, &t.blob, &h2, &s).is_err());
        let mut h2 = h.clone();
        h2.epoch = 2;
        assert!(open_tier(2, &doc(), Tier::Summary, &t.blob, &h2, &s).is_err());
        let mut h2 = h.clone();
        h2.head.seq = 8;
        assert!(open_tier(2, &doc(), Tier::Summary, &t.blob, &h2, &s).is_err());
        let mut h2 = h.clone();
        h2.rid = "33".repeat(16);
        assert!(open_tier(2, &doc(), Tier::Summary, &t.blob, &h2, &s).is_err());
        let mut h2 = h.clone();
        h2.hk = 2;
        assert!(open_tier(2, &doc(), Tier::Summary, &t.blob, &h2, &s).is_err());
    }

    #[test]
    fn a_padding_fault_past_the_aead_is_the_opaque_decryption_failed() {
        // Authenticated bytes that do not unpad must look exactly like a wrong key:
        // re-encrypt a body that is not padded under the tier's own DEK and AAD.
        let (sk, a) = group(&"11".repeat(16), 1);
        let t = seal_tier(2, &doc(), Tier::Hub, b"x", &[a], &head()).unwrap();
        let s = ReaderSecret { format: 2, sk: &sk };
        let commit = parse_blob(2, &t.blob).unwrap().commit;
        let (caad, dek) = open_dek(2, &doc(), Tier::Hub, &commit, &t.headers[0], &s).unwrap();
        // A determined nonce, derived from the AAD so the source holds no constant
        // for one; it is not the seal's random nonce, and need not be.
        let digest = <sha2::Sha256 as sha2::Digest>::digest(&caad);
        let nonce: [u8; 12] = digest[..12].try_into().unwrap();
        // A bucket-sized body whose length prefix overruns it: the blob passes
        // the bucket rule and fails only once authenticated.
        let aad = blob_aad(&caad, &commit);
        let packed = aes256gcm_encrypt_with_nonce(&dek, &nonce, &[0xffu8; 512], &aad).unwrap();
        let unpadded = format!("0002{}{}", hex::encode(commit), hex::encode(packed));
        assert!(matches!(
            open_tier(2, &doc(), Tier::Hub, &unpadded, &t.headers[0], &s),
            Err(CryptoError::DecryptionFailed)
        ));
    }

    #[test]
    fn a_blob_whose_length_is_not_a_padding_bucket_is_refused_before_any_key() {
        // §1.3, §2.6 (#3370 item 1): `2 + 32 + 12 + 2^k + 16`, k >= 9, and nothing else.
        assert!(is_padded_blob_len(574));
        assert!(is_padded_blob_len(BLOB_OVERHEAD + 4096));
        for len in [
            0,
            62,
            542,
            573,
            575,
            BLOB_OVERHEAD + 256,
            BLOB_OVERHEAD + 768,
        ] {
            assert!(!is_padded_blob_len(len), "{len}");
        }
        let (sk, a) = group(&"11".repeat(16), 1);
        let t = seal_tier(2, &doc(), Tier::Hub, b"x", &[a], &head()).unwrap();
        assert_eq!(t.blob.len(), 2 * 574);
        let s = ReaderSecret { format: 2, sk: &sk };
        let short = &t.blob[..t.blob.len() - 2];
        let long = format!("{}00", t.blob);
        for blob in [short, long.as_str()] {
            assert_eq!(
                open_tier(2, &doc(), Tier::Hub, blob, &t.headers[0], &s)
                    .unwrap_err()
                    .code(),
                "padding_bucket"
            );
        }
        open_tier(2, &doc(), Tier::Hub, &t.blob, &t.headers[0], &s).unwrap();
    }

    #[test]
    fn format_mismatch_on_seal_and_open() {
        let (sk, mut a) = group(&"11".repeat(16), 1);
        a.format = 1;
        assert_eq!(
            seal_tier(2, &doc(), Tier::Hub, b"x", &[a.clone()], &head())
                .unwrap_err()
                .code(),
            "format_mismatch"
        );
        a.format = 2;
        let t = seal_tier(2, &doc(), Tier::Hub, b"x", &[a], &head()).unwrap();
        let wrong = ReaderSecret { format: 1, sk: &sk };
        assert_eq!(
            open_tier(2, &doc(), Tier::Hub, &t.blob, &t.headers[0], &wrong)
                .unwrap_err()
                .code(),
            "format_mismatch"
        );
        // The blob prefix differs from the column.
        let s = ReaderSecret { format: 2, sk: &sk };
        let relabelled = format!("0001{}", &t.blob[4..]);
        assert_eq!(relabelled.len(), t.blob.len());
        assert_eq!(
            open_tier(2, &doc(), Tier::Hub, &relabelled, &t.headers[0], &s)
                .unwrap_err()
                .code(),
            "format_mismatch"
        );
        // A row relabelled to format 1 is not a v2 row: the v2 reader has no
        // suite for it.
        assert_eq!(
            open_tier(1, &doc(), Tier::Hub, &relabelled, &t.headers[0], &s)
                .unwrap_err()
                .code(),
            "unknown_format"
        );
    }

    #[test]
    fn a_fresh_dek_per_write_and_rewrap_keeps_it() {
        let (ska, a) = group(&"11".repeat(16), 1);
        let t1 = seal_tier(
            2,
            &doc(),
            Tier::Pii,
            b"same",
            std::slice::from_ref(&a),
            &head(),
        )
        .unwrap();
        let t2 = seal_tier(2, &doc(), Tier::Pii, b"same", &[a], &head()).unwrap();
        assert_ne!(t1.blob, t2.blob);
        let (skb, b) = group(&"11".repeat(16), 2);
        let s = ReaderSecret {
            format: 2,
            sk: &ska,
        };
        let mut new_head = head();
        new_head.seq = 9;
        let commit = blob_commit(2, &t1.blob).unwrap();
        let h = rewrap_header(
            2,
            &doc(),
            Tier::Pii,
            &commit,
            &t1.headers[0],
            &s,
            &b,
            &new_head,
        )
        .unwrap();
        assert_eq!(h.epoch, 2);
        let sb = ReaderSecret {
            format: 2,
            sk: &skb,
        };
        assert_eq!(
            &*open_tier(2, &doc(), Tier::Pii, &t1.blob, &h, &sb).unwrap(),
            b"same"
        );
    }

    /// #3674: a header that wraps another key than the tier's — what only a
    /// reader can tell — is refused by an open and by a re-wrap alike.
    #[test]
    fn a_header_for_another_key_is_refused_on_open_and_rewrap() {
        let (sk, a) = group(&"11".repeat(16), 1);
        let (_, b) = group(&"11".repeat(16), 2);
        let seal = |pt: &[u8]| {
            seal_tier(2, &doc(), Tier::Pii, pt, std::slice::from_ref(&a), &head()).unwrap()
        };
        let (tier, other) = (seal(b"content"), seal(b"content"));
        // The other write's header: the same document, tier, reader, epoch and
        // head, so it opens — to another DEK.
        let wrong = &other.headers[0];
        let s = ReaderSecret { format: 2, sk: &sk };
        let commit = blob_commit(2, &tier.blob).unwrap();
        assert_ne!(commit, blob_commit(2, &other.blob).unwrap());
        assert_eq!(
            open_tier(2, &doc(), Tier::Pii, &tier.blob, wrong, &s)
                .unwrap_err()
                .code(),
            "header_key_mismatch"
        );
        let rewrap = |h: &Header| rewrap_header(2, &doc(), Tier::Pii, &commit, h, &s, &b, &head());
        assert_eq!(rewrap(wrong).unwrap_err().code(), "header_key_mismatch");
        rewrap(&tier.headers[0]).unwrap();
        // The commitment is bound into the blob's AAD: swapped for the other
        // key's, the header that matches it still opens nothing.
        let swapped = format!(
            "{}{}{}",
            &tier.blob[..4],
            blob_commit(2, &other.blob).unwrap(),
            &tier.blob[4 + 2 * COMMIT_LEN..]
        );
        assert!(matches!(
            open_tier(2, &doc(), Tier::Pii, &swapped, wrong, &s),
            Err(CryptoError::DecryptionFailed)
        ));
    }

    /// The commitment is `HKDF(DEK, label, content AAD)`, and the content AAD
    /// names the tier: one key commits differently under another tier.
    #[test]
    fn the_commitment_binds_the_key_and_the_tier() {
        let dek = [7u8; 32];
        let summary = content_aad(2, &doc(), Tier::Summary).unwrap();
        let fields = content_aad(2, &doc(), Tier::Fields).unwrap();
        let c = dek_commit(&dek, &summary).unwrap();
        assert_ne!(c, dek_commit(&dek, &fields).unwrap());
        assert_ne!(c, dek_commit(&[8u8; 32], &summary).unwrap());
    }

    #[test]
    fn v2_aads_never_equal_v1_aads() {
        let c = content_aad(2, &doc(), Tier::Summary).unwrap();
        assert_eq!(c[0], 0x00);
        // A v1 AAD starts with its label; no registered label starts with this byte.
        assert!(crate::labels::LABEL_REGISTRY
            .iter()
            .all(|label| label.as_bytes().first() != Some(&c[0])));
    }

    #[test]
    fn ids_outside_the_profile_are_refused() {
        let mut d = doc();
        d.doc = "Doc:1".into();
        assert_eq!(
            content_aad(2, &d, Tier::Summary).unwrap_err().code(),
            "invalid_id"
        );
    }
}
