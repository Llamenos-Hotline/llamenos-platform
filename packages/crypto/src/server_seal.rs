//! Server at-rest seals (#3620): values the SERVER must read back at runtime —
//! a reply address, a push token, a provider credential — sealed under
//! `SERVER_KEK` (or `SERVER_SECRET`), never to a reader's key.
//!
//! ```text
//! key  = HKDF-SHA256(ikm = server secret, salt = none, info = utf8(label(purpose)), 32)
//! aad  = utf8(label(purpose)) ‖ ":" ‖ utf8(record_id)
//! seal = nonce(12) ‖ AES-256-GCM(key, nonce, plaintext, aad) ‖ tag(16)
//! ```
//!
//! The host names a [`ServerSealPurpose`] and a record id. It never sees the
//! label, the derived key or the AAD, and it has no HKDF or AEAD of its own to
//! compose them with: the crate's C-ABI exports no raw primitive for either.
//!
//! * The purpose set is **closed**. Each purpose has its own label, so a value
//!   sealed for one purpose does not open as another even for the same record.
//! * The record id is **required** (non-empty). It is the row the value belongs
//!   to — a call, a user, a device, a conversation — so a ciphertext copied onto
//!   another row fails to open instead of decrypting to the wrong row's data.
//! * A purpose whose record is a deployment singleton (the messaging channels'
//!   credentials) names that singleton's scope as its record id.

use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::encryption::{aes256gcm_decrypt, aes256gcm_encrypt};
use crate::errors::CryptoError;
use crate::labels::*;

/// Longest record id accepted. Record ids are uuids, pubkeys, invite codes and
/// short composite keys; a longer one is a caller bug, not a record.
const MAX_RECORD_ID_BYTES: usize = 512;

/// A server secret shorter than this is not a key.
const MIN_SECRET_BYTES: usize = 32;

/// What a server seal is for. Closed: adding a purpose is a contract change.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum ServerSealPurpose {
    /// A live caller's number, for the life of one call. Record: the call id.
    CallerNumber = 0,
    /// A volunteer's personal phone number. Record: the user's pubkey.
    UserPhone = 1,
    /// A device's push or VoIP token. Record: the device id.
    DevicePushToken = 2,
    /// A volunteer's display name. Record: the user's pubkey.
    UserName = 3,
    /// An invitee's name and phone on an invite. Record: the invite code.
    InviteContact = 4,
    /// A device's name. Record: the device id.
    DeviceName = 5,
    /// A stored call recording. Record: `{hub id}:{call id}`.
    CallRecording = 6,
    /// The server-held copy of a user's audit key. Record: the user's pubkey.
    AuditUserKey = 7,
    /// A conversation's sender identifier. Record: the conversation id.
    ConversationContact = 8,
    /// A blast subscriber's identifier. Record: the subscriber id.
    BlastSubscriber = 9,
    /// A queued Signal message's recipient. Record: the queue row id.
    SignalQueueRecipient = 10,
    /// A queued Signal message's body. Record: the queue row id.
    SignalQueueBody = 11,
    /// A hub's storage IAM secret. Record: the hub id.
    StorageCredential = 12,
    /// A telephony provider's credentials. Record: the hub id, or `platform`.
    ProviderCredential = 13,
    /// The messaging channels' credentials. Record: the messaging config's scope.
    MessagingSecrets = 14,
    /// A Signal / A2P registration's stored value. Record: the registration id,
    /// or `{hub id}:{field}`.
    ProviderRegistration = 15,
}

impl ServerSealPurpose {
    /// Every purpose, in discriminant order.
    pub const ALL: [ServerSealPurpose; 16] = [
        Self::CallerNumber,
        Self::UserPhone,
        Self::DevicePushToken,
        Self::UserName,
        Self::InviteContact,
        Self::DeviceName,
        Self::CallRecording,
        Self::AuditUserKey,
        Self::ConversationContact,
        Self::BlastSubscriber,
        Self::SignalQueueRecipient,
        Self::SignalQueueBody,
        Self::StorageCredential,
        Self::ProviderCredential,
        Self::MessagingSecrets,
        Self::ProviderRegistration,
    ];

    /// The purpose with discriminant `byte`, or `None` outside the closed set.
    pub fn from_byte(byte: u8) -> Option<Self> {
        Self::ALL.get(byte as usize).copied()
    }

    /// The label this purpose seals under. Crate-private: no host needs it.
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::CallerNumber => LABEL_CALLER_NUMBER_SEAL,
            Self::UserPhone => LABEL_USER_PHONE_SEAL,
            Self::DevicePushToken => LABEL_DEVICE_PUSH_TOKEN_SEAL,
            Self::UserName => LABEL_USER_NAME_SEAL,
            Self::InviteContact => LABEL_INVITE_CONTACT_SEAL,
            Self::DeviceName => LABEL_DEVICE_NAME_SEAL,
            Self::CallRecording => LABEL_CALL_RECORDING_SEAL,
            Self::AuditUserKey => LABEL_AUDIT_USER_KEY_SERVER_SEAL,
            Self::ConversationContact => LABEL_CONVERSATION_CONTACT_SEAL,
            Self::BlastSubscriber => LABEL_BLAST_SUBSCRIBER_SEAL,
            Self::SignalQueueRecipient => LABEL_SIGNAL_QUEUE_RECIPIENT_SEAL,
            Self::SignalQueueBody => LABEL_SIGNAL_QUEUE_BODY_SEAL,
            Self::StorageCredential => LABEL_STORAGE_CREDENTIAL_WRAP,
            Self::ProviderCredential => LABEL_PROVIDER_CREDENTIAL_SEAL,
            Self::MessagingSecrets => LABEL_MESSAGING_SECRETS_SEAL,
            Self::ProviderRegistration => LABEL_PROVIDER_REGISTRATION_SEAL,
        }
    }
}

fn seal_key(
    purpose: ServerSealPurpose,
    server_secret: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if server_secret.len() < MIN_SECRET_BYTES {
        return Err(CryptoError::InvalidInput(
            "server secret must be at least 32 bytes".into(),
        ));
    }
    let mut key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, server_secret)
        .expand(purpose.label().as_bytes(), key.as_mut())
        .map_err(|_| CryptoError::HkdfExpandError)?;
    Ok(key)
}

fn seal_aad(purpose: ServerSealPurpose, record_id: &str) -> Result<Vec<u8>, CryptoError> {
    if record_id.is_empty() {
        return Err(CryptoError::InvalidInput(
            "a server seal needs the id of the record it belongs to".into(),
        ));
    }
    if record_id.len() > MAX_RECORD_ID_BYTES {
        return Err(CryptoError::InvalidInput(format!(
            "record id over {MAX_RECORD_ID_BYTES} bytes"
        )));
    }
    Ok(format!("{}:{record_id}", purpose.label()).into_bytes())
}

/// Seal `plaintext` for `purpose`, bound to `record_id`. Output =
/// nonce(12) ‖ ciphertext ‖ tag(16).
pub fn server_seal(
    purpose: ServerSealPurpose,
    record_id: &str,
    server_secret: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let aad = seal_aad(purpose, record_id)?;
    let key = seal_key(purpose, server_secret)?;
    aes256gcm_encrypt(&key, plaintext, &aad)
}

/// Open a value sealed by [`server_seal`]. Fails on a wrong secret, a wrong
/// purpose, a wrong record id or a tampered value — all `decryption_failed`.
pub fn server_open(
    purpose: ServerSealPurpose,
    record_id: &str,
    server_secret: &[u8],
    sealed: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let aad = seal_aad(purpose, record_id)?;
    let key = seal_key(purpose, server_secret)?;
    aes256gcm_decrypt(&key, sealed, &aad).map_err(|_| CryptoError::DecryptionFailed)
}

// ── Server-secret derivations the host used to compose with raw HKDF ────

/// The server's Ed25519 signing seed, derived from `SERVER_SECRET`.
///
/// `HKDF-SHA256(ikm = secret, salt = utf8(LABEL_SERVER_SIGNING_KEY),
/// info = utf8(LABEL_SERVER_SIGNING_INFO), 32)`.
pub fn derive_server_signing_seed(
    server_secret: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if server_secret.len() < MIN_SECRET_BYTES {
        return Err(CryptoError::InvalidInput(
            "server secret must be at least 32 bytes".into(),
        ));
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(LABEL_SERVER_SIGNING_KEY.as_bytes()), server_secret)
        .expand(LABEL_SERVER_SIGNING_INFO.as_bytes(), seed.as_mut())
        .map_err(|_| CryptoError::HkdfExpandError)?;
    Ok(seed)
}

/// The thread / subscriber identity of a messaging contact:
/// `HMAC-SHA256(HKDF(root_key, info = "{LABEL_MESSAGING_CONTACT_HUB_KEY}:{scope}"),
/// "{HMAC_MESSAGING_CONTACT_PREFIX}{identifier}")`. Deterministic, keyed per scope.
pub fn messaging_contact_hash(
    root_key: &[u8],
    scope: &str,
    identifier: &str,
) -> Result<[u8; 32], CryptoError> {
    use hmac::{Hmac, Mac};
    if root_key.len() < MIN_SECRET_BYTES {
        return Err(CryptoError::InvalidInput(
            "messaging hash key must be at least 32 bytes".into(),
        ));
    }
    if scope.is_empty() {
        return Err(CryptoError::InvalidInput(
            "a messaging contact hash needs a scope".into(),
        ));
    }
    let info = format!("{LABEL_MESSAGING_CONTACT_HUB_KEY}:{scope}");
    let mut scope_key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, root_key)
        .expand(info.as_bytes(), scope_key.as_mut())
        .map_err(|_| CryptoError::HkdfExpandError)?;
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(scope_key.as_ref())
        .map_err(|_| CryptoError::InvalidInput("bad hmac key".into()))?;
    mac.update(HMAC_MESSAGING_CONTACT_PREFIX.as_bytes());
    mac.update(identifier.as_bytes());
    Ok(mac.finalize().into_bytes().into())
}

/// The X25519 encryption seed of a device, derived from its 32-byte Ed25519
/// signing seed: `HKDF-SHA256(ikm = signing seed, salt = none,
/// info = utf8(LABEL_DEVICE_ENCRYPTION_SEED), 32)`. Sample/dev fixtures only.
pub fn derive_device_encryption_seed(
    signing_seed: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if signing_seed.len() != 32 {
        return Err(CryptoError::InvalidInput(
            "signing seed must be 32 bytes".into(),
        ));
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, signing_seed)
        .expand(LABEL_DEVICE_ENCRYPTION_SEED.as_bytes(), seed.as_mut())
        .map_err(|_| CryptoError::HkdfExpandError)?;
    Ok(seed)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: [u8; 32] = [7u8; 32];

    #[test]
    fn every_purpose_round_trips_and_binds_its_record() {
        for purpose in ServerSealPurpose::ALL {
            let sealed = server_seal(purpose, "record-a", &SECRET, b"value").unwrap();
            assert_eq!(
                server_open(purpose, "record-a", &SECRET, &sealed).unwrap(),
                b"value",
                "{purpose:?} does not round-trip"
            );
            assert!(
                server_open(purpose, "record-b", &SECRET, &sealed).is_err(),
                "{purpose:?}: a value moved to another record's row opened"
            );
        }
    }

    #[test]
    fn a_value_under_the_wrong_purpose_does_not_open() {
        for sealed_as in ServerSealPurpose::ALL {
            let sealed = server_seal(sealed_as, "record-a", &SECRET, b"value").unwrap();
            for opened_as in ServerSealPurpose::ALL {
                if opened_as == sealed_as {
                    continue;
                }
                assert!(
                    server_open(opened_as, "record-a", &SECRET, &sealed).is_err(),
                    "{sealed_as:?} opened as {opened_as:?}"
                );
            }
        }
    }

    #[test]
    fn a_record_id_is_required() {
        for purpose in ServerSealPurpose::ALL {
            assert!(server_seal(purpose, "", &SECRET, b"v").is_err());
            let sealed = server_seal(purpose, "r", &SECRET, b"v").unwrap();
            assert!(server_open(purpose, "", &SECRET, &sealed).is_err());
        }
    }

    #[test]
    fn the_wrong_secret_or_a_tampered_value_does_not_open() {
        let p = ServerSealPurpose::ConversationContact;
        let mut sealed = server_seal(p, "c1", &SECRET, b"+15551234567").unwrap();
        assert!(server_open(p, "c1", &[8u8; 32], &sealed).is_err());
        let last = sealed.len() - 1;
        sealed[last] ^= 1;
        assert!(server_open(p, "c1", &SECRET, &sealed).is_err());
        assert!(server_open(p, "c1", &SECRET, &[0u8; 10]).is_err());
    }

    #[test]
    fn a_short_secret_is_refused() {
        assert!(server_seal(ServerSealPurpose::UserName, "u", &[1u8; 16], b"x").is_err());
    }

    #[test]
    fn purposes_have_distinct_registered_labels() {
        let mut seen = std::collections::HashSet::new();
        for purpose in ServerSealPurpose::ALL {
            assert!(
                LABEL_REGISTRY.contains(&purpose.label()),
                "{purpose:?}: label is not registered"
            );
            assert!(seen.insert(purpose.label()), "{purpose:?}: label reused");
            assert_eq!(ServerSealPurpose::from_byte(purpose as u8), Some(purpose));
        }
        assert_eq!(ServerSealPurpose::from_byte(16), None);
    }

    /// The byte layout every pre-#3620 sealed row has: HKDF(info = label), AAD
    /// `label:record`, nonce ‖ ct ‖ tag. A seal made the way the worker used to
    /// make it must still open.
    #[test]
    fn existing_purposes_keep_the_stored_layout() {
        use aes_gcm::{
            aead::{Aead, KeyInit, Payload},
            Aes256Gcm, Nonce,
        };
        let mut key = [0u8; 32];
        Hkdf::<Sha256>::new(None, &SECRET)
            .expand(LABEL_CALLER_NUMBER_SEAL.as_bytes(), &mut key)
            .unwrap();
        let nonce = [3u8; 12];
        let aad = format!("{LABEL_CALLER_NUMBER_SEAL}:call-9");
        let ct = Aes256Gcm::new_from_slice(&key)
            .unwrap()
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: b"+15550001111",
                    aad: aad.as_bytes(),
                },
            )
            .unwrap();
        let mut stored = nonce.to_vec();
        stored.extend_from_slice(&ct);
        assert_eq!(
            server_open(ServerSealPurpose::CallerNumber, "call-9", &SECRET, &stored).unwrap(),
            b"+15550001111"
        );
    }

    #[test]
    fn messaging_contact_hash_is_scoped_and_deterministic() {
        let a = messaging_contact_hash(&SECRET, "hub-1", "+15551230000").unwrap();
        assert_eq!(
            a,
            messaging_contact_hash(&SECRET, "hub-1", "+15551230000").unwrap()
        );
        assert_ne!(
            a,
            messaging_contact_hash(&SECRET, "hub-2", "+15551230000").unwrap()
        );
        assert_ne!(
            a,
            messaging_contact_hash(&SECRET, "hub-1", "+15551230001").unwrap()
        );
        assert!(messaging_contact_hash(&SECRET, "", "x").is_err());
    }

    #[test]
    fn server_signing_seed_is_deterministic_per_secret() {
        let a = derive_server_signing_seed(&SECRET).unwrap();
        assert_eq!(*a, *derive_server_signing_seed(&SECRET).unwrap());
        assert_ne!(*a, *derive_server_signing_seed(&[9u8; 32]).unwrap());
    }
}
