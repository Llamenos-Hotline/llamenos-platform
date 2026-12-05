//! A hub ban's free-text reason, sealed per reader (#2191).
//!
//! An admin who bans a caller can write why ("harassing caller named Bob").
//! `bans.reason` held that sentence as typed, so a seized database read the
//! organisation's account of its own callers. This module is the one place
//! that decides how the sentence is sealed:
//!
//! ```text
//! label   LABEL_BAN_REASON            ("llamenos:ban-reason:v1")
//! content AAD   UTF-8(label)
//! key-wrap AAD  UTF-8(label ":key-wrap")
//!
//! encryptedReason = hex(iv(12) || AES-256-GCM(content_key, plaintext, content AAD) || tag(16))
//! envelope        = { pubkey, enc, ct }   all hex
//!   pubkey = the reader's X25519 key — the key the wrap is sealed to
//!   enc    = the 32-byte HPKE encapsulated key
//!   ct     = HPKE(info = label, aad = key-wrap AAD).Seal(content_key)
//! ```
//!
//! The construction is [`crate::shift_record`]'s and [`crate::case_record`]'s,
//! for the same reason: a field with a client as its only writer gets the
//! canonical label and AAD, and no platform is handed either to choose. A ban
//! reason opens as no case comment, shift note or any other field, so a server
//! cannot move one into another's column.
//!
//! ## Who the readers are
//!
//! The crate refuses an empty reader set and the device-scoped entry points
//! always add the sealing device. The clients seal to the author's device and
//! the hub's `admin` reader set (PROTOCOL §2.4.2); the server refuses a write
//! whose envelopes name no admin (`assertAdminCanRead`). Never the instance
//! admin key (D1), and never on a platform-wide ban: a platform ban applies to
//! every hub and has no reader set, so it carries no free text at all.

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::device_keys::{DeviceKeyState, DeviceSecrets};
use crate::encryption::{self, RecipientKeyEnvelope};
use crate::envelope_aad::{content_aad, key_wrap_aad};
use crate::errors::CryptoError;
use crate::labels::LABEL_BAN_REASON;

/// A sealed ban reason in wire form: the ciphertext plus one envelope per
/// reader. Maps onto the request body's `encryptedReason` as
/// `{ encryptedContent, envelopes: readerEnvelopes }`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "mobile", derive(uniffi::Record))]
pub struct EncryptedBanReason {
    /// hex: iv(12) || ciphertext || tag(16)
    pub encrypted_content: String,
    /// The content key wrapped for each reader, `pubkey` = the reader's X25519 key.
    pub reader_envelopes: Vec<RecipientKeyEnvelope>,
}

/// Seal `plaintext` as a ban reason for `reader_pubkeys` (X25519, hex).
pub fn seal(plaintext: &str, reader_pubkeys: &[String]) -> Result<EncryptedBanReason, CryptoError> {
    let readers = encryption::normalise_x25519_readers(reader_pubkeys, "ban reason")?;
    let sealed = encryption::seal_multi_reader(
        plaintext.as_bytes(),
        &readers,
        LABEL_BAN_REASON,
        &content_aad(LABEL_BAN_REASON),
        &key_wrap_aad(LABEL_BAN_REASON),
    )?;
    Ok(EncryptedBanReason {
        encrypted_content: sealed.encrypted_content,
        reader_envelopes: sealed.reader_envelopes,
    })
}

/// Open a ban reason with the envelope addressed to `reader_pubkey` (X25519,
/// hex), using that key's secret.
pub fn open(
    encrypted_content: &str,
    envelopes: &[RecipientKeyEnvelope],
    reader_pubkey: &str,
    secret_key_hex: &str,
) -> Result<String, CryptoError> {
    let plaintext: Zeroizing<Vec<u8>> = encryption::open_multi_reader(
        encrypted_content,
        envelopes,
        &[reader_pubkey],
        secret_key_hex,
        LABEL_BAN_REASON,
        &content_aad(LABEL_BAN_REASON),
        &key_wrap_aad(LABEL_BAN_REASON),
    )?;
    String::from_utf8(plaintext.to_vec()).map_err(|_| CryptoError::DecryptionFailed)
}

/// Seal as this device: the device's own X25519 key is always a reader, so the
/// author can read back what they wrote. The device's Ed25519 key, if a caller
/// passes it, is dropped — an HPKE wrap to an Ed25519 key opens for nobody.
pub fn seal_as_device(
    device: &DeviceKeyState,
    plaintext: &str,
    other_readers: &[String],
) -> Result<EncryptedBanReason, CryptoError> {
    let mut readers = Vec::with_capacity(other_readers.len() + 1);
    readers.push(device.encryption_pubkey_hex.clone());
    readers.extend(
        other_readers
            .iter()
            .filter(|pk| !pk.eq_ignore_ascii_case(&device.signing_pubkey_hex))
            .cloned(),
    );
    seal(plaintext, &readers)
}

/// Open as this device, with the envelope addressed to its X25519 key.
pub fn open_as_device(
    secrets: &DeviceSecrets,
    device: &DeviceKeyState,
    encrypted_content: &str,
    envelopes: &[RecipientKeyEnvelope],
) -> Result<String, CryptoError> {
    let secret_hex = Zeroizing::new(hex::encode(secrets.encryption_seed));
    open(
        encrypted_content,
        envelopes,
        &device.encryption_pubkey_hex,
        &secret_hex,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::case_record::{self, CasePurpose};
    use crate::shift_record::{self, ShiftFieldPurpose};
    use x25519_dalek::{PublicKey, StaticSecret};

    fn keypair(byte: u8) -> (String, String) {
        let secret = StaticSecret::from([byte; 32]);
        let public = PublicKey::from(&secret);
        (
            hex::encode(secret.to_bytes()),
            hex::encode(public.as_bytes()),
        )
    }

    #[test]
    fn round_trips_for_every_reader() {
        let (author_sk, author_pk) = keypair(0x61);
        let (admin_sk, admin_pk) = keypair(0x62);
        let sealed = seal(
            "harassing caller named Bob",
            &[author_pk.clone(), admin_pk.clone()],
        )
        .unwrap();
        assert_eq!(sealed.reader_envelopes.len(), 2);
        for (sk, pk) in [(&author_sk, &author_pk), (&admin_sk, &admin_pk)] {
            let opened = open(&sealed.encrypted_content, &sealed.reader_envelopes, pk, sk).unwrap();
            assert_eq!(opened, "harassing caller named Bob");
        }
    }

    /// The defect this module closes: the stored value is not the typed text.
    #[test]
    fn the_ciphertext_does_not_contain_the_plaintext() {
        let (_, pk) = keypair(0x63);
        let typed = "harassing caller named Bob";
        let sealed = seal(typed, std::slice::from_ref(&pk)).unwrap();
        assert!(!sealed.encrypted_content.contains(typed));
        assert!(!sealed.encrypted_content.contains(&hex::encode(typed)));
    }

    /// A ban reason opens as no case ciphertext or shift field, and none opens as it.
    #[test]
    fn a_ban_reason_is_its_own_domain() {
        let (sk, pk) = keypair(0x64);
        let ban = seal("x", std::slice::from_ref(&pk)).unwrap();
        for case_purpose in CasePurpose::ALL {
            assert!(case_record::open(
                case_purpose,
                &ban.encrypted_content,
                &ban.reader_envelopes,
                &pk,
                &sk
            )
            .is_err());
            let case = case_record::seal(case_purpose, "x", std::slice::from_ref(&pk)).unwrap();
            assert!(open(&case.encrypted_content, &case.reader_envelopes, &pk, &sk).is_err());
        }
        for purpose in ShiftFieldPurpose::ALL {
            assert!(shift_record::open(
                purpose,
                &ban.encrypted_content,
                &ban.reader_envelopes,
                &pk,
                &sk
            )
            .is_err());
            let shift = shift_record::seal(purpose, "x", std::slice::from_ref(&pk)).unwrap();
            assert!(open(&shift.encrypted_content, &shift.reader_envelopes, &pk, &sk).is_err());
        }
    }

    #[test]
    fn a_non_reader_cannot_open() {
        let (_, reader_pk) = keypair(0x65);
        let (outsider_sk, outsider_pk) = keypair(0x66);
        let sealed = seal("x", std::slice::from_ref(&reader_pk)).unwrap();
        assert!(open(
            &sealed.encrypted_content,
            &sealed.reader_envelopes,
            &outsider_pk,
            &outsider_sk
        )
        .is_err());
    }

    #[test]
    fn an_empty_reader_set_is_refused() {
        assert!(seal("x", &[]).is_err());
    }

    #[test]
    fn readers_are_deduplicated_and_must_be_x25519_sized() {
        let (_, pk) = keypair(0x67);
        let sealed = seal("x", &[pk.clone(), pk.to_uppercase()]).unwrap();
        assert_eq!(sealed.reader_envelopes.len(), 1);
        assert!(seal("x", &["ab".repeat(16)]).is_err());
    }

    #[test]
    fn the_device_is_always_a_reader_and_its_ed25519_key_is_dropped() {
        let (device_sk, device_pk) = keypair(0x68);
        let (_, admin_pk) = keypair(0x69);
        let device = DeviceKeyState {
            device_id: "d".into(),
            signing_pubkey_hex: "ed".repeat(32),
            encryption_pubkey_hex: device_pk.clone(),
            kem_pubkey_hex: "4b".repeat(crate::device_keys::XWING_PUBLIC_KEY_LEN),
        };
        let sealed = seal_as_device(
            &device,
            "repeat caller",
            &[admin_pk.clone(), "ed".repeat(32)],
        )
        .unwrap();
        let addressed: Vec<&str> = sealed
            .reader_envelopes
            .iter()
            .map(|e| e.pubkey.as_str())
            .collect();
        assert_eq!(addressed, vec![device_pk.as_str(), admin_pk.as_str()]);
        assert_eq!(
            open(
                &sealed.encrypted_content,
                &sealed.reader_envelopes,
                &device_pk,
                &device_sk
            )
            .unwrap(),
            "repeat caller"
        );
    }
}
