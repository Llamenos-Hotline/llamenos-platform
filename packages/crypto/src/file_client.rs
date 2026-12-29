//! The client side of a v2 file (#3245): one implementation of upload, download
//! and evidence verification that desktop (Tauri), iOS (UniFFI) and Android
//! (UniFFI) all call, so no host composes a key, a nonce, an AAD, a summary or a
//! signature message.
//!
//! The hosts move bytes and nothing else:
//!
//! - **Upload.** [`UploadSession::begin`] mints the file (a fresh DEK and
//!   prefix, the `file` and `summary` tiers sealed to the parent's declared
//!   readers) and answers the `POST /files` body. The host then asks
//!   [`UploadSession::next_data_len`] how many plaintext bytes the next segment
//!   takes, reads exactly that many from its source, and sends back
//!   [`UploadSession::seal_next`]'s ciphertext as one `PUT`. [`UploadSession::finish`]
//!   signs the root with the device's key, for `POST …/complete`. Nothing is held
//!   whole: one segment (1 MiB) at a time.
//! - **Download.** [`OpenSession::begin`] takes the file row as the server served
//!   it, opens the `summary` and `file` tiers, and answers the sealed summary.
//!   [`OpenSession::open_next`] opens one segment; [`OpenSession::open_at`] opens
//!   any one (a range read).
//! - **Evidence.** [`VerifySession`] runs the five steps of spec §5 and answers
//!   which one failed.
//!
//! **The plaintext hash is committed before any segment is sent.** The `summary`
//! tier carries `plaintext_sha256` and is sealed at init, so a streaming source is
//! read twice: once to hash, once to seal. The session hashes what it seals, and
//! [`UploadSession::finish`] refuses to sign a file whose bytes changed between
//! the passes (`plaintext_changed`), so a commitment is never signed over content
//! it does not match.

use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::crypto_format::CRYPTO_FORMAT_V2;
use crate::errors::CryptoError;
use crate::file::{
    check_root, file_doc, keyring_file_open_stream, merkle_root, segment_hash, sign_file,
    summary_blob_hash, verify_file, FileLayout, SegmentOpener, SegmentSealer, PREFIX_LEN,
    SEGMENT_SIZE,
};
use crate::group_keys::{GroupRef, Keyring};
use crate::hpke_envelope::decode_hex_exact;
use crate::sealed::{rej, SealedTier, Tier};
use crate::thread_key::GenerationRecord;

/// The longest name, type and caption a summary carries, in bytes.
pub const NAME_MAX: usize = 1024;
pub const MIME_MAX: usize = 255;
pub const CAPTION_MAX: usize = 4096;

/// The sealed metadata of a file (the `summary` tier, spec §2): what the server
/// never sees. The field names are the spec's and are the wire shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileSummary {
    pub name: String,
    pub mime: String,
    pub plaintext_size: u64,
    /// SHA-256 of the plaintext, lowercase hex.
    pub plaintext_sha256: String,
    pub segment_size: u64,
    pub segments: u32,
    /// The uploader's device signing key, lowercase hex.
    pub uploader_device: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

impl FileSummary {
    fn check_lengths(&self) -> Result<(), CryptoError> {
        if self.name.len() > NAME_MAX || self.mime.len() > MIME_MAX {
            return Err(rej("summary_invalid", "a file's name or type is too long"));
        }
        if self.caption.as_ref().is_some_and(|c| c.len() > CAPTION_MAX) {
            return Err(rej("summary_invalid", "a file's caption is too long"));
        }
        Ok(())
    }
}

fn hex32(field: &str, v: &str) -> Result<[u8; 32], CryptoError> {
    let b = decode_hex_exact(field, v, 32)?;
    let mut out = [0u8; 32];
    out.copy_from_slice(&b);
    Ok(out)
}

// ── Upload ──

/// What a client knows when it starts an upload.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadBeginReq {
    pub hub: String,
    /// 16 random bytes, lowercase hex, chosen by the client so the AAD binds it
    /// before any byte is sent (spec §4.1).
    pub file_id: String,
    pub name: String,
    pub mime: String,
    #[serde(default)]
    pub caption: Option<String>,
    pub plaintext_size: u64,
    /// SHA-256 of the whole plaintext, hex: the first pass over the source.
    pub plaintext_sha256: String,
    /// The parent's declared reader groups (F1).
    #[serde(default)]
    pub groups: Vec<GroupRef>,
    #[serde(default)]
    pub threads: Vec<GenerationRecord>,
}

/// The `POST /hubs/:hubId/files` body, but for `parent`, which the host owns.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadInit {
    pub file_id: String,
    pub crypto_format: u32,
    pub segments: u32,
    pub padded_size: u64,
    pub prefix: String,
    pub summary: SealedTier,
    pub file: SealedTier,
    pub summary_hash: String,
}

/// The `POST …/complete` body, and the root it signs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadCompletion {
    pub merkle_root: String,
    pub signature: String,
}

pub struct UploadSession {
    hub: String,
    file: String,
    sealer: SegmentSealer,
    hashes: Vec<[u8; 32]>,
    summary_hash: [u8; 32],
    committed: [u8; 32],
    sealed_plaintext: Sha256,
}

impl UploadSession {
    /// Mint a file. `uploader_signing_seed` is the device's signing seed: it
    /// names `uploader_device` in the summary, and the session signs with it at
    /// [`UploadSession::finish`] (the host passes it again there, so the session
    /// holds no key). The content key and nonce prefix are drawn here, from the
    /// OS RNG, and never leave the crate.
    pub fn begin(
        keyring: &Keyring,
        uploader_signing_seed: &[u8; 32],
        req: UploadBeginReq,
    ) -> Result<(Self, UploadInit), CryptoError> {
        let dek: Zeroizing<[u8; 32]> = Zeroizing::new(crate::rng::array()?);
        let prefix: [u8; PREFIX_LEN] = crate::rng::array()?;
        crate::rng::with_os_rng(|rng| {
            Self::begin_with(
                keyring,
                uploader_signing_seed,
                req.clone(),
                &dek,
                prefix,
                rng,
            )
        })
    }

    /// [`Self::begin`] with the randomness supplied: the vectors' seeded
    /// generator and nothing else.
    pub(crate) fn begin_with<R: hpke::rand_core::CryptoRng>(
        keyring: &Keyring,
        uploader_signing_seed: &[u8; 32],
        req: UploadBeginReq,
        dek: &[u8; 32],
        prefix: [u8; PREFIX_LEN],
        rng: &mut R,
    ) -> Result<(Self, UploadInit), CryptoError> {
        let committed = hex32("plaintextSha256", &req.plaintext_sha256)?;
        let sealer =
            SegmentSealer::from_dek(dek, &req.hub, &req.file_id, prefix, req.plaintext_size)?;
        let layout = sealer.layout();
        let uploader_device = hex::encode(
            SigningKey::from_bytes(uploader_signing_seed)
                .verifying_key()
                .to_bytes(),
        );
        let summary = FileSummary {
            name: req.name,
            mime: req.mime,
            plaintext_size: req.plaintext_size,
            plaintext_sha256: req.plaintext_sha256,
            segment_size: SEGMENT_SIZE,
            segments: layout.segments,
            uploader_device,
            caption: req.caption,
        };
        summary.check_lengths()?;
        let doc = file_doc(&req.hub, &req.file_id);
        let file_tier = keyring.seal_tier_with_rng(
            &doc,
            Tier::File,
            &dek[..],
            &req.groups,
            &req.threads,
            rng,
        )?;
        let summary_bytes = Zeroizing::new(serde_json::to_vec(&summary)?);
        let summary_tier = keyring.seal_tier_with_rng(
            &doc,
            Tier::Summary,
            &summary_bytes,
            &req.groups,
            &req.threads,
            rng,
        )?;
        let summary_hash = summary_blob_hash(&summary_tier.blob)?;
        let init = UploadInit {
            file_id: req.file_id.clone(),
            crypto_format: CRYPTO_FORMAT_V2,
            segments: layout.segments,
            padded_size: layout.padded_size,
            prefix: hex::encode(prefix),
            summary: summary_tier,
            file: file_tier,
            summary_hash: hex::encode(summary_hash),
        };
        Ok((
            Self {
                hub: req.hub,
                file: req.file_id,
                sealer,
                hashes: Vec::with_capacity(layout.segments as usize),
                summary_hash,
                committed,
                sealed_plaintext: Sha256::new(),
            },
            init,
        ))
    }

    pub fn layout(&self) -> FileLayout {
        self.sealer.layout()
    }

    /// The next segment index: the `i` of its `PUT`.
    pub fn next_index(&self) -> u32 {
        self.sealer.next_index()
    }

    /// How many plaintext bytes the next segment takes (never padding).
    pub fn next_data_len(&self) -> u64 {
        self.sealer.next_data_len()
    }

    /// Seal the next segment from exactly [`Self::next_data_len`] bytes.
    pub fn seal_next(&mut self, data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let ct = self.sealer.seal_next(data)?;
        self.sealed_plaintext.update(data);
        self.hashes.push(segment_hash(&ct));
        Ok(ct)
    }

    /// Sign the finished file: refuses one that is not fully sealed
    /// (`file_truncated`) or whose bytes are not the ones whose hash the summary
    /// committed to (`plaintext_changed`).
    pub fn finish(&self, signing_seed: &[u8; 32]) -> Result<UploadCompletion, CryptoError> {
        if !self.sealer.is_finished() {
            return Err(rej(
                "file_truncated",
                "the file is not fully sealed: every segment is sealed before it is signed",
            ));
        }
        let sealed: [u8; 32] = self.sealed_plaintext.clone().finalize().into();
        if sealed != self.committed {
            return Err(rej(
                "plaintext_changed",
                "the file changed while it was being uploaded: its hash is not the one in its summary",
            ));
        }
        let root = merkle_root(&self.hashes)?;
        let signature = sign_file(
            signing_seed,
            &self.hub,
            &self.file,
            &root,
            &self.summary_hash,
        )?;
        Ok(UploadCompletion {
            merkle_root: hex::encode(root),
            signature: hex::encode(signature),
        })
    }
}

// ── Download ──

/// A file row as the server serves it (`GET /hubs/:hubId/files/:fileId`). Fields
/// this module does not read are ignored, so a host passes the response whole.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServedFile {
    pub id: String,
    pub hub_id: String,
    pub prefix: String,
    pub padded_size: u64,
    pub segments: u32,
    pub summary: SealedTier,
    pub file: SealedTier,
    #[serde(default)]
    pub uploader_kind: Option<String>,
    #[serde(default)]
    pub uploader_device: Option<String>,
    #[serde(default)]
    pub summary_hash: Option<String>,
    #[serde(default)]
    pub merkle_root: Option<String>,
    #[serde(default)]
    pub signature: Option<String>,
}

pub struct OpenSession {
    served: ServedFile,
    summary: FileSummary,
    layout: FileLayout,
    opener: SegmentOpener,
    plaintext: Sha256,
}

impl OpenSession {
    /// Open the summary and the content key of a served file. Every refusal is
    /// the crate's: no header this device can open, a layout that is not the
    /// Padmé layout of the sealed size, a summary that disagrees with the row.
    pub fn begin(keyring: &Keyring, served: ServedFile) -> Result<Self, CryptoError> {
        let doc = file_doc(&served.hub_id, &served.id);
        let summary_bytes = keyring.open_tier(
            CRYPTO_FORMAT_V2,
            &doc,
            Tier::Summary,
            &served.summary.blob,
            &served.summary.headers,
        )?;
        let summary: FileSummary = serde_json::from_slice(&summary_bytes)
            .map_err(|_| rej("summary_invalid", "the file's summary does not parse"))?;
        summary.check_lengths()?;
        if summary.segments != served.segments || summary.segment_size != SEGMENT_SIZE {
            return Err(rej(
                "layout_mismatch",
                "the summary's layout is not the file row's",
            ));
        }
        hex32("plaintextSha256", &summary.plaintext_sha256)?;
        let layout =
            FileLayout::from_parts(summary.plaintext_size, served.padded_size, served.segments)?;
        let opener = keyring_file_open_stream(
            keyring,
            &served.hub_id,
            &served.id,
            &served.file.blob,
            &served.file.headers,
            &served.prefix,
            summary.plaintext_size,
            served.padded_size,
            served.segments,
        )?;
        Ok(Self {
            served,
            summary,
            layout,
            opener,
            plaintext: Sha256::new(),
        })
    }

    pub fn summary(&self) -> &FileSummary {
        &self.summary
    }

    pub fn layout(&self) -> FileLayout {
        self.layout
    }

    /// The ciphertext length of segment `i`: what a ranged `GET` expects.
    pub fn ciphertext_len(&self, i: u32) -> Result<u64, CryptoError> {
        if i >= self.layout.segments {
            return Err(rej("segment_out_of_range", "no such segment"));
        }
        Ok(self.layout.ciphertext_len(i))
    }

    /// Open the next segment of an in-order read; the data excludes padding.
    pub fn open_next(&mut self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        let data = self.opener.open_next(ciphertext)?;
        self.plaintext.update(&data[..]);
        Ok(data)
    }

    /// Open segment `i` on its own (a range read). It is not counted toward the
    /// plaintext hash of an in-order read.
    pub fn open_at(&self, i: u32, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        self.opener.open_at(i, ciphertext)
    }

    /// End an in-order read: a stream that stopped early (`file_truncated`) or
    /// whose plaintext is not the one the summary committed to
    /// (`plaintext_hash_mismatch`) is refused.
    pub fn finish(&self) -> Result<(), CryptoError> {
        self.opener.finish()?;
        let got: [u8; 32] = self.plaintext.clone().finalize().into();
        if hex::encode(got) != self.summary.plaintext_sha256 {
            return Err(rej(
                "plaintext_hash_mismatch",
                "the opened content is not the content the summary's hash commits to",
            ));
        }
        Ok(())
    }
}

// ── Evidence verification (§5) ──

/// One of the five steps of §5, in order.
pub const STEP_DOWNLOAD: &str = "download";
pub const STEP_MERKLE_ROOT: &str = "merkle_root";
pub const STEP_SIGNATURE: &str = "signature";
pub const STEP_AEAD: &str = "aead";
pub const STEP_PLAINTEXT_HASH: &str = "plaintext_hash";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyStep {
    pub step: &'static str,
    /// `pass`, `fail`, or `skipped` (a step that has nothing to check, or that
    /// needs one that failed).
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyReport {
    /// `true` only when all five steps pass. A server-sealed file has no
    /// uploader signature to check, so it is never "verified" by a device: its
    /// `signature` step is `skipped` with the code `uploader_is_server`.
    pub verified: bool,
    /// The first step that failed, in the order of §5.
    pub failed_step: Option<&'static str>,
    pub steps: Vec<VerifyStep>,
    pub uploader_kind: String,
    /// The device key the signature was checked against (the sealed summary's
    /// `uploader_device`). Whether it was an active device of the uploader's user
    /// chain when it signed is a sigchain question this crate cannot answer from
    /// a file row: the host asks it of the verified chain, and a UI that says
    /// "verified" must not drop that question.
    pub uploader_device: String,
}

/// Verifies a stored file end to end, tolerating a bad segment so that the
/// report can name the first step that failed rather than stop at whichever the
/// feed happened to hit.
pub struct VerifySession {
    open: OpenSession,
    fed: u32,
    hashes: Vec<[u8; 32]>,
    aead_failure: Option<String>,
}

impl VerifySession {
    pub fn begin(keyring: &Keyring, served: ServedFile) -> Result<Self, CryptoError> {
        Ok(Self {
            open: OpenSession::begin(keyring, served)?,
            fed: 0,
            hashes: Vec::new(),
            aead_failure: None,
        })
    }

    pub fn summary(&self) -> &FileSummary {
        self.open.summary()
    }

    pub fn layout(&self) -> FileLayout {
        self.open.layout()
    }

    /// Feed the next segment's stored ciphertext, in order. Never refuses on
    /// content: a segment that does not open is recorded for the report.
    pub fn feed(&mut self, ciphertext: &[u8]) {
        self.hashes.push(segment_hash(ciphertext));
        self.fed += 1;
        if self.aead_failure.is_some() {
            return;
        }
        if let Err(e) = self.open.open_next(ciphertext) {
            self.aead_failure = Some(e.code().to_string());
        }
    }

    pub fn finish(self) -> VerifyReport {
        let served = &self.open.served;
        let step = |step, ok: Result<(), String>| match ok {
            Ok(()) => VerifyStep {
                step,
                status: "pass",
                code: None,
            },
            Err(code) => VerifyStep {
                step,
                status: "fail",
                code: Some(code),
            },
        };
        let code_of = |e: CryptoError| e.code().to_string();
        let total = served.segments;
        let download = step(
            STEP_DOWNLOAD,
            if self.fed == total {
                Ok(())
            } else {
                Err("file_truncated".to_string())
            },
        );
        let root = step(STEP_MERKLE_ROOT, {
            let stored = served
                .merkle_root
                .as_deref()
                .ok_or_else(|| "root_missing".to_string())
                .and_then(|r| hex32("merkleRoot", r).map_err(code_of));
            stored.and_then(|stored| {
                if self.hashes.is_empty() {
                    Err("no_segments".to_string())
                } else {
                    check_root(&self.hashes, &stored).map_err(code_of)
                }
            })
        });
        // The row's `uploaderKind` is served, not signed, so it never selects a
        // skip by itself: a server-sealed file carries no signature and no
        // device, and a row that says "server" yet carries either is refused.
        let kind = served.uploader_kind.as_deref().unwrap_or("device");
        let signature = match kind {
            "server" if served.signature.is_none() && served.uploader_device.is_none() => {
                VerifyStep {
                    step: STEP_SIGNATURE,
                    status: "skipped",
                    code: Some("uploader_is_server".to_string()),
                }
            }
            "server" => VerifyStep {
                step: STEP_SIGNATURE,
                status: "fail",
                code: Some("uploader_kind_mismatch".to_string()),
            },
            "device" => step(STEP_SIGNATURE, {
                (|| -> Result<(), String> {
                    let sig = served
                        .signature
                        .as_deref()
                        .ok_or_else(|| "signature_missing".to_string())?;
                    let device = served
                        .uploader_device
                        .as_deref()
                        .ok_or_else(|| "signature_missing".to_string())?;
                    // The key that verifies the signature is the one the SEALED
                    // summary names, never only the one the row serves: a row
                    // re-pointed at another key (and re-signed by it) is refused.
                    if device != self.open.summary.uploader_device {
                        return Err("uploader_device_mismatch".to_string());
                    }
                    let root_hex = served
                        .merkle_root
                        .as_deref()
                        .ok_or_else(|| "root_missing".to_string())?;
                    // The signature commits to the summary blob as it is stored:
                    // the one the row's own hash names, and the one served.
                    let summary_hash = summary_blob_hash(&served.summary.blob).map_err(code_of)?;
                    if let Some(h) = &served.summary_hash {
                        if hex::encode(summary_hash) != *h {
                            return Err("summary_hash_mismatch".to_string());
                        }
                    }
                    let sig = decode_hex_exact("signature", sig, 64).map_err(code_of)?;
                    verify_file(
                        &hex32("uploaderDevice", device).map_err(code_of)?,
                        &served.hub_id,
                        &served.id,
                        &hex32("merkleRoot", root_hex).map_err(code_of)?,
                        &summary_hash,
                        &sig,
                    )
                    .map_err(code_of)
                })()
            }),
            _ => VerifyStep {
                step: STEP_SIGNATURE,
                status: "fail",
                code: Some("uploader_kind_unknown".to_string()),
            },
        };
        let aead = step(
            STEP_AEAD,
            match (&self.aead_failure, self.fed == total) {
                (Some(code), _) => Err(code.clone()),
                (None, true) => Ok(()),
                (None, false) => Err("file_truncated".to_string()),
            },
        );
        let plaintext_hash = if aead.status != "pass" {
            VerifyStep {
                step: STEP_PLAINTEXT_HASH,
                status: "skipped",
                code: None,
            }
        } else {
            step(STEP_PLAINTEXT_HASH, self.open.finish().map_err(code_of))
        };
        let steps = vec![download, root, signature, aead, plaintext_hash];
        let failed_step = steps.iter().find(|s| s.status == "fail").map(|s| s.step);
        let verified = steps.iter().all(|s| s.status == "pass");
        VerifyReport {
            verified,
            failed_step,
            steps,
            uploader_kind: kind.to_string(),
            uploader_device: self.open.summary.uploader_device.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::group_keys::tests::{purpose, responder_world, HUB, SMS};
    use crate::hub_chain::tests::{device, pk, user_chain};

    const FILE: &str = "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c";

    fn data(n: usize) -> Vec<u8> {
        (0..n).map(|j| (j * 31 % 253) as u8).collect()
    }

    /// Upload `bytes` as the admin, to the responders and the admins; returns the
    /// served row and the stored segments.
    fn upload(kr: &Keyring, seed: &[u8; 32], bytes: &[u8]) -> (serde_json::Value, Vec<Vec<u8>>) {
        let req = serde_json::json!({
            "hub": HUB, "fileId": FILE, "name": "intake.pdf", "mime": "application/pdf",
            "plaintextSize": bytes.len(),
            "plaintextSha256": hex::encode(Sha256::digest(bytes)),
            "groups": [purpose(SMS), purpose("admin")],
        });
        let (mut up, init) =
            UploadSession::begin(kr, seed, serde_json::from_value(req).unwrap()).unwrap();
        let mut cts = Vec::new();
        let mut off = 0usize;
        while up.next_index() < up.layout().segments {
            let n = up.next_data_len() as usize;
            cts.push(up.seal_next(&bytes[off..off + n]).unwrap());
            off += n;
        }
        let done = up.finish(seed).unwrap();
        let served = serde_json::json!({
            "id": FILE, "hubId": HUB, "prefix": init.prefix, "paddedSize": init.padded_size,
            "segments": init.segments, "summary": init.summary, "file": init.file,
            "summaryHash": init.summary_hash, "uploaderKind": "device",
            "uploaderDevice": hex::encode(SigningKey::from_bytes(seed).verifying_key().to_bytes()),
            "merkleRoot": done.merkle_root, "signature": done.signature,
        });
        (served, cts)
    }

    fn served(v: &serde_json::Value) -> ServedFile {
        serde_json::from_value(v.clone()).unwrap()
    }

    #[test]
    fn a_file_uploaded_by_the_admin_opens_for_a_responder_and_verifies() {
        let (admin, resp) = (device(1), device(3));
        let cr = user_chain(&resp);
        let (_w, kr_a, kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        let bytes = data(SEGMENT_SIZE as usize * 2 + 4321);
        let (row, cts) = upload(&kr_a, &admin.signing_seed, &bytes);
        assert_eq!(cts.len(), 3);
        for kr in [&kr_a, &kr_r] {
            let mut open = OpenSession::begin(kr, served(&row)).unwrap();
            assert_eq!(open.summary().name, "intake.pdf");
            assert_eq!(open.summary().plaintext_size, bytes.len() as u64);
            assert_eq!(open.summary().uploader_device, pk(&admin));
            let mut got = Vec::new();
            for ct in &cts {
                got.extend_from_slice(&open.open_next(ct).unwrap());
            }
            open.finish().unwrap();
            assert_eq!(got, bytes);
            // A range read opens one segment on its own.
            assert_eq!(
                &open.open_at(2, &cts[2]).unwrap()[..],
                &bytes[2 * SEGMENT_SIZE as usize..]
            );
            let mut v = VerifySession::begin(kr, served(&row)).unwrap();
            for ct in &cts {
                v.feed(ct);
            }
            let report = v.finish();
            assert!(report.verified, "{report:?}");
            assert_eq!(report.failed_step, None);
        }
    }

    #[test]
    fn evidence_verification_names_the_step_that_failed() {
        let (admin, resp) = (device(1), device(3));
        let cr = user_chain(&resp);
        let (_w, kr_a, _) = responder_world(&admin, &resp, &cr, &[&resp]);
        let bytes = data(SEGMENT_SIZE as usize + 10);
        let (row, cts) = upload(&kr_a, &admin.signing_seed, &bytes);
        let verify = |row: &serde_json::Value, cts: &[Vec<u8>]| {
            let mut v = VerifySession::begin(&kr_a, served(row)).unwrap();
            for ct in cts {
                v.feed(ct);
            }
            v.finish()
        };
        // A flipped bit in a stored segment: the stored root no longer matches
        // (step 2 comes first), and the segment does not open either.
        let mut tampered = cts.clone();
        tampered[1][3] ^= 1;
        let r = verify(&row, &tampered);
        assert!(!r.verified);
        assert_eq!(r.failed_step, Some(STEP_MERKLE_ROOT));
        assert_eq!(r.steps[3].status, "fail");
        assert_eq!(r.steps[3].code.as_deref(), Some("segment_auth_failed"));
        // A missing segment.
        let r = verify(&row, &cts[..1]);
        assert_eq!(r.failed_step, Some(STEP_DOWNLOAD));
        // A row whose root was rewritten to match swapped content still fails
        // the signature, which commits to the root.
        let mut forged = row.clone();
        let hashes: Vec<[u8; 32]> = tampered.iter().map(|c| segment_hash(c)).collect();
        forged["merkleRoot"] = serde_json::json!(hex::encode(merkle_root(&hashes).unwrap()));
        let r = verify(&forged, &tampered);
        assert_eq!(r.steps[1].status, "pass");
        assert_eq!(r.failed_step, Some(STEP_SIGNATURE));
        // A signature by another device.
        let mut other = row.clone();
        other["uploaderDevice"] = serde_json::json!(pk(&device(9)));
        assert_eq!(verify(&other, &cts).failed_step, Some(STEP_SIGNATURE));
        // The row re-pointed at another device that re-signed the same root:
        // the signature is valid, but not by the device the sealed summary names.
        let other_seed = device(9).signing_seed;
        let mut repointed = row.clone();
        let root = hex32("root", row["merkleRoot"].as_str().unwrap()).unwrap();
        let sh = hex32("summaryHash", row["summaryHash"].as_str().unwrap()).unwrap();
        repointed["uploaderDevice"] = serde_json::json!(pk(&device(9)));
        repointed["signature"] = serde_json::json!(hex::encode(
            sign_file(&other_seed, HUB, FILE, &root, &sh).unwrap()
        ));
        let r = verify(&repointed, &cts);
        assert_eq!(r.steps[2].code.as_deref(), Some("uploader_device_mismatch"));
        assert_eq!(r.failed_step, Some(STEP_SIGNATURE));
        // A row that says "server" yet carries a signature, and an unknown kind.
        let mut liar = row.clone();
        liar["uploaderKind"] = serde_json::json!("server");
        assert_eq!(
            verify(&liar, &cts).steps[2].code.as_deref(),
            Some("uploader_kind_mismatch")
        );
        let mut odd = row.clone();
        odd["uploaderKind"] = serde_json::json!("robot");
        assert_eq!(
            verify(&odd, &cts).steps[2].code.as_deref(),
            Some("uploader_kind_unknown")
        );
        // A server-sealed file is reported honestly, never as verified by a device.
        let mut server = row.clone();
        server["uploaderKind"] = serde_json::json!("server");
        server["signature"] = serde_json::Value::Null;
        server["uploaderDevice"] = serde_json::Value::Null;
        let r = verify(&server, &cts);
        assert!(!r.verified);
        assert_eq!(r.failed_step, None);
        assert_eq!(r.steps[2].code.as_deref(), Some("uploader_is_server"));
    }

    #[test]
    fn an_upload_whose_source_changed_is_never_signed() {
        let (admin, resp) = (device(1), device(3));
        let cr = user_chain(&resp);
        let (_w, kr_a, _) = responder_world(&admin, &resp, &cr, &[&resp]);
        let bytes = data(100);
        let req = serde_json::json!({
            "hub": HUB, "fileId": FILE, "name": "n", "mime": "text/plain",
            "plaintextSize": bytes.len(), "plaintextSha256": hex::encode(Sha256::digest(&bytes)),
            "groups": [purpose("admin")],
        });
        let (mut up, _) = UploadSession::begin(
            &kr_a,
            &admin.signing_seed,
            serde_json::from_value(req).unwrap(),
        )
        .unwrap();
        // Not sealed yet: truncated.
        assert_eq!(
            up.finish(&admin.signing_seed).unwrap_err().code(),
            "file_truncated"
        );
        let mut changed = bytes.clone();
        changed[0] ^= 1;
        up.seal_next(&changed).unwrap();
        assert_eq!(
            up.finish(&admin.signing_seed).unwrap_err().code(),
            "plaintext_changed"
        );
    }

    #[test]
    fn a_summary_that_disagrees_with_its_row_or_a_wrong_file_does_not_open() {
        let (admin, resp) = (device(1), device(3));
        let cr = user_chain(&resp);
        let (_w, kr_a, _) = responder_world(&admin, &resp, &cr, &[&resp]);
        let (row, _) = upload(&kr_a, &admin.signing_seed, &data(10));
        let mut wrong_layout = row.clone();
        wrong_layout["paddedSize"] = serde_json::json!(4096);
        assert!(OpenSession::begin(&kr_a, served(&wrong_layout)).is_err());
        let mut wrong_file = row.clone();
        wrong_file["id"] = serde_json::json!("ffffffffffffffffffffffffffffffff");
        assert!(OpenSession::begin(&kr_a, served(&wrong_file)).is_err());
        let mut wrong_hub = row.clone();
        wrong_hub["hubId"] = serde_json::json!("1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f");
        assert!(OpenSession::begin(&kr_a, served(&wrong_hub)).is_err());
    }
}
