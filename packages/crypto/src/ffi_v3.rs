//! V3 FFI functions for mobile (Swift/Kotlin) via UniFFI.
//!
//! Provides a stateful crypto service that mirrors the desktop Tauri CryptoState:
//! device secrets (Ed25519 + X25519) are held in Rust memory, never exposed to
//! the host language. The mobile CryptoService calls these FFI functions to perform
//! all cryptographic operations.
//!
//! ## Architecture
//!
//! A static `MobileState` holds the decrypted `DeviceSecrets` in a Mutex.
//! (Under `cfg(test)` that storage is per thread — see [`state`].)
//! - `mobile_generate_and_load` / `mobile_unlock`: load secrets into state
//! - `mobile_lock`: zeroize and clear secrets
//! - All `mobile_*` functions that need secrets extract them from the static state
//!
//! Stateless functions (HPKE seal, sigchain verify, ed25519 verify) do NOT
//! access the static state and can be called without unlocking.

use std::sync::Mutex;

use crate::auth;
use crate::device_keys::{self, DeviceKeyState, DeviceSecrets, EncryptedDeviceKeys};
use crate::encryption::{self, RecipientKeyEnvelope};
use crate::errors::CryptoError;
use crate::events::{EventKeyring, ServerEventKey};
use crate::hpke_envelope::{self, HpkeEnvelope};
use crate::labels::LABEL_OFFLINE_QUEUE;
use crate::puk::{self, RotatePukResult};
use crate::shape::{self, Shape};
use crate::sigchain::{self, SigchainLink, SigchainVerifiedState};
use zeroize::Zeroizing;

// ── Static mobile state ────────────────────────────────────────────

struct MobileState {
    secrets: Option<DeviceSecrets>,
    device_state: Option<DeviceKeyState>,
    /// Hub symmetric keys: hubId → 32-byte key. Cleared on lock. The values are
    /// `Zeroizing`, so replacing an entry, removing it, clearing the map and
    /// dropping the whole state all wipe the bytes — a bare `[u8; 32]` is `Copy`
    /// and would leave every overwritten key behind in the freed heap (#1107).
    /// Relay-event keys, per `(hub, epoch)` (#2999). Replaced whole on every set.
    event_keys: EventKeyring,
    /// Format-2 group epoch and thread-key secrets, per hub, with each hub's
    /// verified chain (#2961). Cleared on lock; never crosses to Swift/Kotlin.
    keyring: crate::group_keys::Keyring,
    /// The PUK seed this device created or opened (#4041). It never crosses
    /// to Swift/Kotlin: create and open load it here, rotate consumes it.
    /// Cleared on lock and whenever another device's secrets are loaded.
    puk_seed: Option<Zeroizing<[u8; 32]>>,
    /// Ephemeral X25519 secret for device-linking ECDH. Zeroized after use.
    ephemeral_secret: Option<Zeroizing<[u8; 32]>>,
    /// Wake key X25519 secret for push notification decryption.
    /// Persists across lock/unlock — wake key must be available without PIN.
    wake_key_secret: Option<Zeroizing<[u8; 32]>>,
    /// Bumped whenever the device is locked or another device's secrets are
    /// loaded: a v2 file handle (#3245) remembers the value it began under and
    /// refuses to run under any other.
    lock_epoch: u64,
    /// Every live v2 file handle's session slot, so a lock wipes the content
    /// keys they hold rather than waiting for the host to drop the handle.
    file_slots: Vec<std::sync::Weak<dyn WipeSlot + Send + Sync>>,
}

/// A v2 file handle's session slot, emptied by [`mobile_lock`].
trait WipeSlot {
    fn wipe(&self);
}

impl<S> WipeSlot for Mutex<Option<S>> {
    fn wipe(&self) {
        *self
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }
}

impl MobileState {
    fn new() -> Self {
        Self {
            secrets: None,
            device_state: None,
            event_keys: EventKeyring::default(),
            keyring: crate::group_keys::Keyring::new(),
            puk_seed: None,
            ephemeral_secret: None,
            wake_key_secret: None,
            lock_epoch: 0,
            file_slots: Vec::new(),
        }
    }
}

/// The device's mobile crypto state.
///
/// A shipped build has exactly one `MobileState` per process — the device has
/// one identity, and every `mobile_*` entry point reads and writes it under a
/// `Mutex`, from whichever thread Swift or Kotlin happens to call on.
#[cfg(not(test))]
fn state() -> &'static Mutex<MobileState> {
    static STATE: std::sync::OnceLock<Mutex<MobileState>> = std::sync::OnceLock::new();
    STATE.get_or_init(|| Mutex::new(MobileState::new()))
}

/// The same state, resolved **per thread** under `cfg(test)`.
///
/// `cargo test` runs each `#[test]` on its own thread, so this gives every test
/// its own device: a test can neither observe nor disturb another test's lock
/// state. Isolation is therefore structural rather than something each new test
/// has to remember.
///
/// This replaces a serialising mutex the test module used to take by hand.
/// That guard worked only for the tests that asked for it, and #1484 is what
/// happened when one did not: a later test called `mobile_lock()` outside the
/// guard, wiped the device out from under `hpke_roundtrip_with_state`
/// mid-roundtrip, and ejected an unrelated PR from the merge queue with
/// `InvalidInput("Device is locked. Enter PIN to unlock.")`. A guard narrows
/// the window; per-thread storage removes it.
///
/// Scope: `cfg(test)` is set only for this crate's own unit tests. Integration
/// tests under `tests/` link the library as a normal dependency and get the
/// process-wide state above — none of them touch the `mobile_*` surface today,
/// and one that did would share state between its own `#[test]`s.
///
/// The box is leaked so the reference is `'static`, matching the shipped
/// signature and leaving every call site identical. One allocation per test
/// thread in a short-lived process, with the same never-dropped lifetime the
/// `static` above has.
#[cfg(test)]
fn state() -> &'static Mutex<MobileState> {
    thread_local! {
        static STATE: &'static Mutex<MobileState> =
            Box::leak(Box::new(Mutex::new(MobileState::new())));
    }
    STATE.with(|s| *s)
}

/// The state's lock. A thread that panicked while holding it (a bug in a host
/// callback, never in this crate's non-panicking paths) leaves the mutex
/// poisoned; the state it guards is plain data that stays consistent between
/// assignments, so the next call recovers it rather than aborting the app.
fn lock_state() -> std::sync::MutexGuard<'static, MobileState> {
    state()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn with_secrets<T>(
    f: impl FnOnce(&DeviceSecrets, &DeviceKeyState) -> Result<T, CryptoError>,
) -> Result<T, CryptoError> {
    let guard = lock_state();
    let secrets = guard.secrets.as_ref().ok_or_else(|| {
        CryptoError::InvalidInput("Device is locked. Enter PIN to unlock.".into())
    })?;
    let ds = guard
        .device_state
        .as_ref()
        .ok_or_else(|| CryptoError::InvalidInput("Device is locked.".into()))?;
    f(secrets, ds)
}

// ── Device key management (stateful) ───────────────────────────────

/// Generate a new device keypair, encrypt with PIN, load into mobile state.
/// Returns the EncryptedDeviceKeys blob for persistent storage.
#[uniffi::export]
pub fn mobile_generate_and_load(
    device_id: String,
    pin: String,
) -> Result<EncryptedDeviceKeys, CryptoError> {
    let encrypted = device_keys::generate_device_keys(&device_id, &pin)?;
    let secrets = device_keys::unlock_device_keys(&encrypted, &pin)?;

    let mut guard = lock_state();
    guard.device_state = Some(encrypted.state.clone());
    guard.secrets = Some(secrets);
    guard.lock_epoch += 1;
    guard.puk_seed = None;

    Ok(encrypted)
}

/// Unlock device keys from PIN-encrypted storage, load into mobile state.
/// Returns the DeviceKeyState (public keys only — secrets stay in Rust).
#[uniffi::export]
pub fn mobile_unlock(
    data: EncryptedDeviceKeys,
    pin: String,
) -> Result<DeviceKeyState, CryptoError> {
    let secrets = device_keys::unlock_device_keys(&data, &pin)?;
    let ds = data.state.clone();

    let mut guard = lock_state();
    guard.secrets = Some(secrets);
    guard.lock_epoch += 1;
    guard.device_state = Some(ds.clone());
    guard.puk_seed = None;

    Ok(ds)
}

// ── Device backup (the one canonical file format, `crate::backup`) ─────

/// A fresh 128-bit recovery key for display: base32, dash-grouped — the exact
/// string [`mobile_create_backup`] expects back.
#[uniffi::export]
pub fn mobile_generate_recovery_key() -> Result<String, CryptoError> {
    crate::backup::generate_recovery_key()
}

/// The loaded device's backup file (JSON): its three seeds, sealed under both
/// `pin` (Argon2id) and `recovery_key` (HKDF). The seeds never leave Rust.
#[uniffi::export]
pub fn mobile_create_backup(pin: String, recovery_key: String) -> Result<String, CryptoError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let file =
        with_secrets(|secrets, _| crate::backup::create_backup(secrets, &pin, &recovery_key, now))?;
    Ok(serde_json::to_string(&file)?)
}

/// Restore a device from a backup file and load it. The restored seeds — all
/// three, so the X-Wing key is the one the user's chain names (#3053) — go
/// straight into the mobile state; the returned blob is the device re-encrypted
/// under `new_pin`, for the caller to store. A backup without the X-Wing seed
/// is refused as `BackupMissingXwingSeed`, never half-restored.
#[uniffi::export]
pub fn mobile_restore_backup_and_load(
    backup_json: String,
    credential: String,
    is_recovery_key: bool,
    new_pin: String,
    device_id: String,
) -> Result<EncryptedDeviceKeys, CryptoError> {
    if !device_keys::is_valid_credential(&new_pin) {
        return Err(CryptoError::InvalidPin);
    }
    let file: crate::backup::BackupFile = serde_json::from_str(&backup_json)?;
    let credential = if is_recovery_key {
        crate::backup::BackupCredential::RecoveryKey(&credential)
    } else {
        crate::backup::BackupCredential::Pin(&credential)
    };
    let secrets = crate::backup::open_backup(&file, credential)?;
    let ds = DeviceKeyState::of(&device_id, &secrets);
    let encrypted = device_keys::encrypt_device_secrets(&secrets, &new_pin, &ds)?;

    let mut guard = lock_state();
    guard.secrets = Some(secrets);
    guard.lock_epoch += 1;
    guard.device_state = Some(ds);
    guard.puk_seed = None;

    Ok(encrypted)
}

/// Lock the mobile crypto state — zeroize device secrets, hub keys, and server event keys.
#[uniffi::export]
pub fn mobile_lock() {
    let mut guard = lock_state();
    // DeviceSecrets implements Zeroize on drop
    guard.secrets = None;
    guard.device_state = None;
    // A v2 file handle holds a content key: wipe every live one (#3245).
    guard.lock_epoch += 1;
    for slot in guard.file_slots.drain(..) {
        if let Some(slot) = slot.upgrade() {
            slot.wipe();
        }
    }
    // Server event keys, the keyring's secrets and the ephemeral key are all
    // `Zeroizing`: dropping them wipes them.
    guard.event_keys = EventKeyring::default();
    guard.keyring.clear();
    guard.puk_seed = None;
    guard.ephemeral_secret = None;
    // NOTE: wake_key_secret intentionally NOT cleared on lock —
    // it must remain available for push notification decryption without PIN.
}

/// Check if the mobile crypto state is unlocked.
#[uniffi::export]
pub fn mobile_is_unlocked() -> bool {
    lock_state().secrets.is_some()
}

/// Get the device public keys from mobile state (no secrets exposed).
#[uniffi::export]
pub fn mobile_get_device_state() -> Result<DeviceKeyState, CryptoError> {
    let guard = lock_state();
    guard
        .device_state
        .clone()
        .ok_or_else(|| CryptoError::InvalidInput("Device is locked.".into()))
}

/// Validate credential format: numeric PIN (8+ digits) or alphanumeric passphrase (8+ chars).
#[uniffi::export]
pub fn mobile_is_valid_pin(pin: String) -> bool {
    device_keys::is_valid_credential(&pin)
}

// ── Auth tokens (Ed25519, stateful) ────────────────────────────────

/// Create an Ed25519 auth token using the device signing key in mobile state.
#[uniffi::export]
pub fn mobile_create_auth_token(
    timestamp: u64,
    method: String,
    path: String,
) -> Result<auth::AuthToken, CryptoError> {
    with_secrets(|secrets, _| auth::create_auth_token(secrets, timestamp, &method, &path))
}

/// Create an Ed25519 auth token from a raw signing-key secret hex.
///
/// Stateless: does NOT touch the loaded mobile device state. Used by integration
/// tests that need to sign requests on behalf of a server-side identity (e.g.
/// admin bootstrap) where the signing secret is provided out-of-band.
#[uniffi::export]
pub fn mobile_create_auth_token_from_signing_key(
    signing_key_hex: String,
    timestamp: u64,
    method: String,
    path: String,
) -> Result<auth::AuthToken, CryptoError> {
    auth::create_auth_token_from_signing_key(&signing_key_hex, timestamp, &method, &path)
}

/// Create an Ed25519 auth token with NO nonce, using the device signing key in
/// mobile state.
///
/// For the routes whose wire schema has no `nonce` field — today only
/// `POST /api/invites/redeem`, whose body is `{ code, pubkey, timestamp, token }`.
/// The message is signed under `LABEL_DEVICE_AUTH_NO_NONCE`, a domain the
/// server accepts only on routes that opt in, so this token is useless
/// anywhere else. Every other call site must use `mobile_create_auth_token`.
#[uniffi::export]
pub fn mobile_create_auth_token_without_nonce(
    timestamp: u64,
    method: String,
    path: String,
) -> Result<auth::AuthToken, CryptoError> {
    with_secrets(|secrets, _| {
        auth::create_auth_token_without_nonce(secrets, timestamp, &method, &path)
    })
}

/// Verify an Ed25519 auth token (stateless).
///
/// Exposed so platform tests can assert the domain-separation property
/// directly: a nonce-less token verifies only under its own label, and a
/// nonce-bearing token whose nonce was dropped does not verify at all.
#[uniffi::export]
pub fn mobile_verify_auth_token(
    token: auth::AuthToken,
    method: String,
    path: String,
) -> Result<bool, CryptoError> {
    auth::verify_auth_token(&token, &method, &path)
}

/// Build the canonical auth message bytes — the one construction path, exposed
/// so platform code never hand-builds the signed string.
///
/// `nonce: None` selects the nonce-less shape (a different label); `Some(n)`
/// the nonce-bearing one. Platform tests use this to pin byte-equality against
/// the interop vectors.
#[uniffi::export]
pub fn mobile_build_auth_message(
    pubkey_hex: String,
    timestamp: u64,
    method: String,
    path: String,
    nonce: Option<String>,
) -> Vec<u8> {
    auth::build_auth_message(&pubkey_hex, timestamp, &method, &path, nonce.as_deref())
}

// ── Ed25519 signing (stateful) ─────────────────────────────────────

/// Sign a message (hex-encoded) using the device's Ed25519 key.
#[uniffi::export]
pub fn mobile_sign(message_hex: String) -> Result<String, CryptoError> {
    let message = hex::decode(&message_hex).map_err(CryptoError::HexError)?;
    with_secrets(|secrets, _| {
        let sig = device_keys::sign_bytes(secrets, &message);
        Ok(hex::encode(sig))
    })
}

/// Verify an Ed25519 signature (stateless — no secrets needed).
#[uniffi::export]
pub fn mobile_ed25519_verify(
    message_hex: String,
    signature_hex: String,
    pubkey_hex: String,
) -> Result<bool, CryptoError> {
    let message = hex::decode(&message_hex).map_err(CryptoError::HexError)?;
    let signature = hex::decode(&signature_hex).map_err(CryptoError::HexError)?;
    device_keys::verify_signature(&message, &signature, &pubkey_hex)
}

// ── HPKE envelopes, by shape (D1) ─────────────────────────────────

/// Seal `plaintext_hex` as `shape` to `recipient_pubkey_hex` (stateless).
/// The crate chooses the label and AAD; `aad_fields` are the per-record values
/// the shape binds (see [`Shape::arity`]).
#[uniffi::export]
pub fn mobile_shape_seal(
    shape: Shape,
    recipient_pubkey_hex: String,
    aad_fields: Vec<String>,
    plaintext_hex: String,
) -> Result<HpkeEnvelope, CryptoError> {
    let plaintext = Zeroizing::new(hpke_envelope::decode_hex_min(
        "plaintext",
        &plaintext_hex,
        0,
    )?);
    shape::seal_to(&recipient_pubkey_hex, shape, &aad_fields, &plaintext)
}

/// Open an envelope of `shape` with the device's X25519 key from mobile state.
/// Returns the plaintext as hex. A shape whose plaintext is a PUK seed
/// ([`Shape::holds_puk_seed`]) is refused: the seed never crosses to Swift or
/// Kotlin (#4041), and a device opens its own PUK envelope with
/// [`mobile_puk_unwrap_seed`], which keeps the seed in the session.
#[uniffi::export]
pub fn mobile_shape_open(
    shape: Shape,
    aad_fields: Vec<String>,
    envelope: HpkeEnvelope,
) -> Result<String, CryptoError> {
    if shape.holds_puk_seed() {
        return Err(CryptoError::InvalidInput(format!(
            "{shape:?} holds a PUK seed, which never leaves the crate: open it with mobile_puk_unwrap_seed"
        )));
    }
    with_secrets(|secrets, _| {
        let pt = shape::open_from(&secrets.encryption_seed, shape, &aad_fields, &envelope)?;
        Ok(hex::encode(&*pt))
    })
}

// ── Device-local sealing: the offline write queue (#4296) ──────────

/// Seal the offline write queue for this device only, under the key desktop uses
/// (`encryption::seal_device_local`, `LABEL_OFFLINE_QUEUE`, from the loaded device's
/// X25519 seed). Returns `nonce_12 ‖ ciphertext ‖ tag_16` as bytes. Needs the device
/// unlocked; the caller names no label, so it cannot seal under another purpose.
#[uniffi::export]
pub fn mobile_seal_offline_queue(plaintext: Vec<u8>) -> Result<Vec<u8>, CryptoError> {
    let plaintext = Zeroizing::new(plaintext);
    with_secrets(|secrets, _| {
        encryption::seal_device_local(&plaintext, LABEL_OFFLINE_QUEUE, &secrets.encryption_seed)
    })
}

/// Open an offline write queue sealed by [`mobile_seal_offline_queue`]. Fails for
/// another device's queue, and for a truncated or altered one.
#[uniffi::export]
pub fn mobile_open_offline_queue(packed: Vec<u8>) -> Result<Vec<u8>, CryptoError> {
    with_secrets(|secrets, _| {
        encryption::open_device_local(&packed, LABEL_OFFLINE_QUEUE, &secrets.encryption_seed)
            .map(|plaintext| plaintext.to_vec())
    })
}

// ── Content layer, by shape ────────────────────────────────────────

/// Seal `plaintext_hex` under a fresh content key with `shape`'s content AAD.
/// Returns `[ciphertext_hex, key_hex]`; the key is what the shape's HPKE layer
/// wraps for each reader (`mobile_shape_seal`).
#[uniffi::export]
pub fn mobile_content_seal(
    shape: Shape,
    plaintext_hex: String,
) -> Result<Vec<String>, CryptoError> {
    let plaintext = Zeroizing::new(hpke_envelope::decode_hex_min(
        "plaintext",
        &plaintext_hex,
        0,
    )?);
    let sealed = shape::content_seal(shape, &plaintext)?;
    Ok(vec![hex::encode(sealed.packed), hex::encode(*sealed.key)])
}

/// Open a content ciphertext of `shape` with its key. Returns the plaintext as hex.
#[uniffi::export]
pub fn mobile_content_open(
    shape: Shape,
    ciphertext_hex: String,
    key_hex: String,
) -> Result<String, CryptoError> {
    let key_hex = Zeroizing::new(key_hex);
    let key = Zeroizing::new(hpke_envelope::decode_hex_exact("key", &key_hex, 32)?);
    let key: [u8; 32] = key
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::InvalidSecretKey)?;
    let key = Zeroizing::new(key);
    let packed = hpke_envelope::decode_hex_min("ciphertext", &ciphertext_hex, 28)?;
    Ok(hex::encode(&*shape::content_open(shape, &packed, &key)?))
}

/// Open the content of `shape` in one call: unwrap the content key from
/// `envelope` with the device key, then open `ciphertext_hex`. The content key
/// never leaves Rust. Returns the plaintext as hex. A PUK seed shape
/// ([`Shape::holds_puk_seed`]) has no content layer and is refused before its
/// key is opened.
#[uniffi::export]
pub fn mobile_open_sealed_content(
    shape: Shape,
    ciphertext_hex: String,
    envelope: HpkeEnvelope,
) -> Result<String, CryptoError> {
    if shape.holds_puk_seed() {
        return Err(CryptoError::InvalidInput(format!(
            "{shape:?} holds a PUK seed, which never leaves the crate"
        )));
    }
    let packed = hpke_envelope::decode_hex_min("ciphertext", &ciphertext_hex, 28)?;
    with_secrets(|secrets, _| {
        let key = shape::open_key_from(&secrets.encryption_seed, shape, &[], &envelope)?;
        Ok(hex::encode(&*shape::content_open(shape, &packed, &key)?))
    })
}

/// Prove this device still holds its recovery share (#2782).
///
/// Opens `share_envelope` (sealed to this device under
/// `LABEL_RECOVERY_GROUP_SHARE_WRAP`) with the device key in mobile state,
/// derives the share's liveness key and signs the server's single-use
/// `challenge_hex`, bound to `hub_id` and to this device's own signing pubkey —
/// the identity the server authenticates the submission as. Returns the 64-byte
/// proof as hex. Neither the share nor the derived key leaves Rust.
#[uniffi::export]
pub fn mobile_recovery_share_liveness_proof(
    share_envelope: HpkeEnvelope,
    hub_id: String,
    challenge_hex: String,
) -> Result<String, CryptoError> {
    let challenge_bytes = hex::decode(&challenge_hex).map_err(CryptoError::HexError)?;
    let challenge: [u8; crate::recovery_liveness::LIVENESS_CHALLENGE_LEN] =
        challenge_bytes.as_slice().try_into().map_err(|_| {
            CryptoError::InvalidInput(format!(
                "liveness challenge must be 32 bytes, got {}",
                challenge_bytes.len()
            ))
        })?;
    with_secrets(|secrets, ds| {
        let plaintext = shape::open_from(
            &secrets.encryption_seed,
            Shape::RecoveryGroupShare,
            &[],
            &share_envelope,
        )?;
        let Some((&x, y)) = plaintext.split_first() else {
            return Err(CryptoError::InvalidInput("Decrypted share is empty".into()));
        };
        let share = crate::shamir::Share { x, y: y.to_vec() };
        let sig = crate::recovery_liveness::sign_liveness_proof(
            &share,
            &hub_id,
            &ds.signing_pubkey_hex,
            &challenge,
        )?;
        Ok(hex::encode(sig))
    })
}

// ── Stored multi-reader records (messages, call metadata) ───────────

/// Open a stored record as this device: the envelope may be addressed to the
/// device's Ed25519 account key or its X25519 key, and is opened with the
/// device's X25519 secret. The content key never leaves Rust.
fn open_stored_record(
    secrets: &DeviceSecrets,
    ds: &DeviceKeyState,
    encrypted_content: &str,
    envelopes: &[RecipientKeyEnvelope],
    label: &str,
) -> Result<String, CryptoError> {
    let secret_hex = Zeroizing::new(hex::encode(secrets.encryption_seed));
    let plaintext = encryption::open_record_for_reader(
        encrypted_content,
        envelopes,
        &[&ds.signing_pubkey_hex, &ds.encryption_pubkey_hex],
        &secret_hex,
        label,
    )?;
    String::from_utf8(plaintext.to_vec()).map_err(|_| CryptoError::DecryptionFailed)
}

fn open_call_metadata(
    secrets: &DeviceSecrets,
    ds: &DeviceKeyState,
    encrypted_content: &str,
    envelopes: &[RecipientKeyEnvelope],
) -> Result<String, CryptoError> {
    open_stored_record(
        secrets,
        ds,
        encrypted_content,
        envelopes,
        crate::labels::LABEL_CALL_META,
    )
}

fn open_message(
    secrets: &DeviceSecrets,
    ds: &DeviceKeyState,
    encrypted_content: &str,
    envelopes: &[RecipientKeyEnvelope],
) -> Result<String, CryptoError> {
    open_stored_record(
        secrets,
        ds,
        encrypted_content,
        envelopes,
        crate::labels::LABEL_MESSAGE,
    )
}

/// Decrypt a call record's metadata (`LABEL_CALL_META`) as this device.
/// Takes the record's `encryptedContent` and all of its `adminEnvelopes`.
#[uniffi::export]
pub fn mobile_decrypt_call_metadata(
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, CryptoError> {
    with_secrets(|secrets, ds| open_call_metadata(secrets, ds, &encrypted_content, &envelopes))
}

/// Decrypt a conversation message (`LABEL_MESSAGE`) as this device, whether a
/// client or the server sealed it. Takes all of the message's reader envelopes.
#[uniffi::export]
pub fn mobile_decrypt_message(
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, CryptoError> {
    with_secrets(|secrets, ds| open_message(secrets, ds, &encrypted_content, &envelopes))
}

/// Seal a conversation message (`LABEL_MESSAGE`) for several readers in the
/// stored-record format — the writer half of [`mobile_decrypt_message`].
///
/// `reader_pubkeys` are X25519 encryption keys; each is both the envelope's
/// `pubkey` address and the key the wrap is sealed to. The result is
/// byte-compatible with the server's `encryptMessageForStorage` and the
/// desktop's `encryptMessage`: empty AAD on both layers, label as HPKE `info`
/// (PROTOCOL.md §2.4). The AAD is chosen here, not by the caller, because the
/// caller choosing it is how both mobile clients came to seal messages with
/// the canonical notes AAD that no other reader supplies.
///
/// An empty reader list is refused, as on the server: the record would be
/// ciphertext nobody can ever open.
#[uniffi::export]
pub fn mobile_encrypt_message(
    plaintext: String,
    reader_pubkeys: Vec<String>,
) -> Result<encryption::EncryptedMessage, CryptoError> {
    if reader_pubkeys.is_empty() {
        return Err(CryptoError::InvalidInput(
            "mobile_encrypt_message: no readers — the message would be undecryptable by everyone"
                .into(),
        ));
    }
    let readers: Vec<encryption::RecordReader> = reader_pubkeys
        .into_iter()
        .map(|pk| encryption::RecordReader {
            address: pk.clone(),
            encryption_pubkey: pk,
        })
        .collect();
    encryption::seal_record_for_readers(
        plaintext.as_bytes(),
        &readers,
        crate::labels::LABEL_MESSAGE,
    )
}

// ── Case records + case comments, sealed per purpose (#2499) ─────────

/// Seal a case ciphertext — a record's summary or fields, or a comment — as
/// this device, for this device plus `reader_pubkeys` (X25519, hex).
///
/// There is no label and no AAD argument: `crate::case_record` derives both
/// from `purpose`, so Swift and Kotlin cannot seal a case record under
/// `LABEL_MESSAGE` or without its AAD (the #2499 split). The result maps onto
/// the API's `encrypted*` / `*Envelopes` pair unchanged.
#[uniffi::export]
pub fn mobile_seal_case(
    purpose: crate::case_record::CasePurpose,
    plaintext: String,
    reader_pubkeys: Vec<String>,
) -> Result<crate::case_record::EncryptedCaseCiphertext, CryptoError> {
    with_secrets(|_, ds| {
        crate::case_record::seal_as_device(purpose, ds, &plaintext, &reader_pubkeys)
    })
}

/// Open a case ciphertext as this device. Takes all of its envelopes; Rust
/// picks the one addressed to this device's X25519 key. Neither the device key
/// nor the content key reaches Swift or Kotlin.
#[uniffi::export]
pub fn mobile_open_case(
    purpose: crate::case_record::CasePurpose,
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, CryptoError> {
    with_secrets(|secrets, ds| {
        crate::case_record::open_as_device(purpose, secrets, ds, &encrypted_content, &envelopes)
    })
}

// ── Free-text shift fields, sealed per purpose (#2777, #2778) ────────

/// Seal an availability reason or a shift override note as this device, for
/// this device plus `reader_pubkeys` (X25519, hex).
///
/// No label and no AAD argument: `crate::shift_record` derives both from
/// `purpose`. The result maps onto `encryptedReason`/`reasonEnvelopes` and
/// `encryptedNote`/`noteEnvelopes` unchanged.
#[uniffi::export]
pub fn mobile_seal_shift_field(
    purpose: crate::shift_record::ShiftFieldPurpose,
    plaintext: String,
    reader_pubkeys: Vec<String>,
) -> Result<crate::shift_record::EncryptedShiftField, CryptoError> {
    with_secrets(|_, ds| {
        crate::shift_record::seal_as_device(purpose, ds, &plaintext, &reader_pubkeys)
    })
}

/// Open a shift field as this device from all of its envelopes; Rust picks the
/// one addressed to this device's X25519 key.
#[uniffi::export]
pub fn mobile_open_shift_field(
    purpose: crate::shift_record::ShiftFieldPurpose,
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, CryptoError> {
    with_secrets(|secrets, ds| {
        crate::shift_record::open_as_device(purpose, secrets, ds, &encrypted_content, &envelopes)
    })
}

// ── A hub ban's free-text reason, sealed (#2191) ──────────────────────

/// Seal a hub ban's reason as this device, for this device plus
/// `reader_pubkeys` (X25519, hex). No label and no AAD argument:
/// `crate::ban_reason` fixes both. The result maps onto the create-ban body's
/// `encryptedReason` as `{ encryptedContent, envelopes: readerEnvelopes }`.
#[uniffi::export]
pub fn mobile_seal_ban_reason(
    plaintext: String,
    reader_pubkeys: Vec<String>,
) -> Result<crate::ban_reason::EncryptedBanReason, CryptoError> {
    with_secrets(|_, ds| crate::ban_reason::seal_as_device(ds, &plaintext, &reader_pubkeys))
}

/// Open a ban reason as this device from all of its envelopes; Rust picks the
/// one addressed to this device's X25519 key.
#[uniffi::export]
pub fn mobile_open_ban_reason(
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, CryptoError> {
    with_secrets(|secrets, ds| {
        crate::ban_reason::open_as_device(secrets, ds, &encrypted_content, &envelopes)
    })
}

// ── Envelope AAD derivation (exported so mobile never re-spells the rule) ──

/// `UTF-8(label)` as hex — the AAD bound to an envelope's *content* layer.
///
/// The admin reader set of a hub, from `GET /api/hubs/:hubId/readers?purpose=admin`.
///
/// The one place mobile decides which keys count as readers of hub content
/// (#1035): normalises, drops malformed entries, deduplicates, and returns
/// `CryptoError.NoAdminReader` when nothing is left, so the caller refuses the
/// write instead of sealing to the author alone. See [`crate::readers`].
#[uniffi::export]
pub fn mobile_resolve_admin_readers(
    server_recipients: Vec<String>,
) -> Result<Vec<String>, CryptoError> {
    crate::readers::resolve_admin_readers(&server_recipients)
}

// ── PUK operations ─────────────────────────────────────────────────
//
// The PUK seed never crosses to Swift or Kotlin (#4041): create and open load
// it into the mobile state, rotate takes it from there, and no export takes or
// returns a seed. The host holds only what it stores or posts — the envelopes
// and the public PUK state. `packages/crypto/tests/envelope_aad_cross_platform/puk_seed_boundary.rs`
// guards it.
//
// Every operation takes `chain_json`, the PUK chain request: the user chain
// as served (`{links, userChains?, hubChains?, hubAnchors?}`) and `heldHead`,
// the `{userPubkey, seq, hash}` this device persisted when it last verified
// its own chain. The crate refuses a served chain that is not that head or a
// strict extension of it (`puk_head_not_extended`, #4042).

/// This device's PUK address in its user's chain, from `chain_json` (the PUK
/// chain request above): the ID that chain names for this device's keys,
/// never the local device ID — a device restored from a backup has a new local
/// ID but is the device the chain names (#4036).
fn own_puk_address(chain_json: &str, ds: &DeviceKeyState) -> Result<puk::PukAddress, CryptoError> {
    crate::hub_chain::own_puk_address_in(
        puk_chain_request(chain_json)?,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
    )
}

fn puk_chain_request(chain_json: &str) -> Result<serde_json::Value, CryptoError> {
    serde_json::from_str(chain_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("PUK chain request: {e}")))
}

/// Create the initial PUK (generation 1), sealed to this device's X25519 key
/// at the address its user's chain (`chain_json`, see [`own_puk_address`])
/// names for it. The seed is loaded into the mobile state for a later
/// [`mobile_puk_rotate`]; it is not returned.
/// Returns JSON: `{ pukState, envelope, deviceId }` — `deviceId` is the
/// address to store the envelope under (`POST /api/puk/envelopes`).
#[uniffi::export]
pub fn mobile_puk_create(chain_json: String) -> Result<String, CryptoError> {
    let mut guard = lock_state();
    let ds = guard
        .device_state
        .as_ref()
        .filter(|_| guard.secrets.is_some())
        .ok_or_else(|| {
            CryptoError::InvalidInput("Device is locked. Enter PIN to unlock.".into())
        })?;
    let own = own_puk_address(&chain_json, ds)?;
    let (puk_state, seed, envelope) = puk::create_initial_puk(&own.x25519_pubkey, &own.device_id)?;

    let result = serde_json::json!({
        "pukState": serde_json::to_value(&puk_state).map_err(|e| CryptoError::InvalidInput(e.to_string()))?,
        "envelope": serde_json::to_value(&envelope).map_err(|e| CryptoError::InvalidInput(e.to_string()))?,
        "deviceId": own.device_id,
    });
    let answer =
        serde_json::to_string(&result).map_err(|e| CryptoError::InvalidInput(e.to_string()))?;
    guard.puk_seed = Some(seed);
    Ok(answer)
}

/// Rotate the PUK to a new generation from the seed loaded in the mobile state
/// (by [`mobile_puk_create`] or [`mobile_puk_unwrap_seed`]; generation
/// `old_gen`), sealed to every active device of the user chain in
/// `chain_json` (the PUK chain request) at the address that chain names for
/// it. The crate picks the recipients from the verified chain, never the host:
/// a removed device is not one, and a served chain that does not extend the
/// held head is refused. This device must be an active device of that chain
/// (see [`crate::hub_chain::rotate_puk_in`]).
///
/// The loaded seed is cleared afterwards: open this device's own new envelope
/// ([`mobile_puk_unwrap_seed`]) to load the new generation.
#[uniffi::export]
pub fn mobile_puk_rotate(old_gen: u32, chain_json: String) -> Result<RotatePukResult, CryptoError> {
    let request = puk_chain_request(&chain_json)?;
    let mut guard = lock_state();
    let ds = guard
        .device_state
        .as_ref()
        .filter(|_| guard.secrets.is_some())
        .ok_or_else(|| {
            CryptoError::InvalidInput("Device is locked. Enter PIN to unlock.".into())
        })?;
    let old_seed = guard.puk_seed.as_ref().ok_or_else(|| {
        CryptoError::InvalidInput("No PUK seed loaded. Unwrap or create the PUK first.".into())
    })?;
    let result = crate::hub_chain::rotate_puk_in(
        old_seed,
        old_gen,
        request,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
    )?;
    guard.puk_seed = None;
    Ok(result)
}

/// Open a PUK seed sealed to this device (`Shape::PukSeed`, bound to the
/// sigchain device ID its user's chain `chain_json` names for it — see
/// [`own_puk_address`]) with the device's X25519 key, and load it into the
/// mobile state. The seed is not returned.
#[uniffi::export]
pub fn mobile_puk_unwrap_seed(
    envelope: HpkeEnvelope,
    chain_json: String,
) -> Result<(), CryptoError> {
    let mut guard = lock_state();
    let (secrets, ds) = match (guard.secrets.as_ref(), guard.device_state.as_ref()) {
        (Some(secrets), Some(ds)) => (secrets, ds),
        _ => {
            return Err(CryptoError::InvalidInput(
                "Device is locked. Enter PIN to unlock.".into(),
            ))
        }
    };
    let own = own_puk_address(&chain_json, ds)?;
    let seed = puk::open_puk_seed(&secrets.encryption_seed, &own, &envelope)?;
    guard.puk_seed = Some(seed);
    Ok(())
}

/// The PUK envelope this device is owed under the current `puk_epoch` claim of
/// its user's chain `chain_json` (the PUK chain request), or `None` when it is
/// owed none (no claim yet, or a claim sealed before the chain added this
/// device): its `deviceId` is where to fetch it
/// (`GET /api/puk/envelopes/:deviceId`) for [`mobile_puk_check_envelope`].
#[uniffi::export]
pub fn mobile_puk_owed_envelope(
    chain_json: String,
) -> Result<Option<puk::OwedPukEnvelope>, CryptoError> {
    let guard = lock_state();
    let ds = guard
        .device_state
        .as_ref()
        .filter(|_| guard.secrets.is_some())
        .ok_or_else(|| {
            CryptoError::InvalidInput("Device is locked. Enter PIN to unlock.".into())
        })?;
    crate::hub_chain::owed_puk_envelope_in(
        puk_chain_request(&chain_json)?,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
    )
}

/// The device's own check of the PUK envelope it is served (#4086): `served`
/// (`None` when the server has none for it) must open with this device's key
/// to the keys the current `puk_epoch` claim of `chain_json` names, or it is
/// refused with `SigchainRejected` code `puk_envelope_mismatch`. Stateless: run
/// on every identity verification, by a restored device as by the one that
/// sealed it. Answers the envelope it checked, or `None` when the device is
/// owed none. The seed is opened inside the crate and dropped there; it is
/// neither loaded into the mobile state nor returned (#4041).
#[uniffi::export]
pub fn mobile_puk_check_envelope(
    served: Option<puk::ServedPukEnvelope>,
    chain_json: String,
) -> Result<Option<puk::OwedPukEnvelope>, CryptoError> {
    let request = puk_chain_request(&chain_json)?;
    let guard = lock_state();
    let (secrets, ds) = match (guard.secrets.as_ref(), guard.device_state.as_ref()) {
        (Some(secrets), Some(ds)) => (secrets, ds),
        _ => {
            return Err(CryptoError::InvalidInput(
                "Device is locked. Enter PIN to unlock.".into(),
            ))
        }
    };
    crate::hub_chain::check_puk_envelope_in(
        &secrets.encryption_seed,
        request,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
        served.as_ref(),
    )
}

// ── Sigchain operations ────────────────────────────────────────────

/// Create a new sigchain link using the device's Ed25519 key from mobile state.
#[uniffi::export]
pub fn mobile_sigchain_create_link(
    id: String,
    seq: u64,
    prev_hash: Option<String>,
    timestamp: String,
    payload_json: String,
) -> Result<SigchainLink, CryptoError> {
    with_secrets(|secrets, ds| {
        sigchain::create_sigchain_link(
            secrets,
            &id,
            &ds.device_id,
            seq,
            prev_hash.clone(),
            &timestamp,
            &payload_json,
        )
    })
}

/// Verify a complete sigchain (stateless).
#[uniffi::export]
pub fn mobile_sigchain_verify(links_json: String) -> Result<SigchainVerifiedState, CryptoError> {
    // The crate's link shape or the server's record shape (#3133).
    sigchain::verify_sigchain(&sigchain::links_from_json_any_shape(&links_json)?)
}

/// This device's genesis `user_init` payload JSON (spec
/// 2026-11-25-v2-device-linking-and-recovery §5 as revised 2026-11-26): its
/// Ed25519, X25519 and X-Wing keys, `format: 2` and the possession signature,
/// made in Rust. Sign the link carrying it with [`mobile_sigchain_create_link`].
#[uniffi::export]
pub fn mobile_user_init_payload() -> Result<String, CryptoError> {
    with_secrets(|secrets, ds| sigchain::user_init_payload(secrets, &ds.device_id))
}

/// The identity initialisation (genesis, PUK generation-1 envelope, puk_epoch)
/// of the imported identity whose Ed25519 signing seed is `signing_key_hex`,
/// provided out-of-band rather than loaded in mobile state — the
/// identity-initialisation counterpart of
/// [`mobile_create_auth_token_from_signing_key`]
/// (`sigchain::imported_identity_init`). Stateless: does NOT touch the loaded
/// mobile device state. Used by the UI-test harness that gives the well-known
/// test admin its user chain inside an app whose session holds its own key.
#[uniffi::export]
pub fn mobile_imported_identity_init(
    signing_key_hex: String,
    device_id: String,
    timestamp: String,
) -> Result<sigchain::ImportedIdentityInit, CryptoError> {
    let signing_key_hex = Zeroizing::new(signing_key_hex);
    sigchain::imported_identity_init(&signing_key_hex, &device_id, &timestamp)
}

/// Verify several users' chains together, refusing any key named by two
/// users' chains (`chain_key_reused`). `chains_json` is a JSON array of link
/// arrays.
#[uniffi::export]
pub fn mobile_sigchain_verify_users(
    chains_json: String,
) -> Result<Vec<SigchainVerifiedState>, CryptoError> {
    let chains: Vec<serde_json::Value> =
        serde_json::from_str(&chains_json).map_err(|e| CryptoError::InvalidInput(e.to_string()))?;
    let chains = chains
        .into_iter()
        .map(|c| sigchain::links_from_json_any_shape(&c.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    sigchain::verify_user_sigchains(&chains)
}

/// Verify a single sigchain link (stateless).
#[uniffi::export]
pub fn mobile_sigchain_verify_link(
    link_json: String,
    expected_signer_pubkey: String,
) -> Result<bool, CryptoError> {
    let link: SigchainLink =
        serde_json::from_str(&link_json).map_err(|e| CryptoError::InvalidInput(e.to_string()))?;
    sigchain::verify_sigchain_link(&link, &expected_signer_pubkey)
}

// ── Hub authority chain (#2963; wire spec §5) ───────────────────────

/// One stateless hub-chain operation, JSON in and JSON out
/// (`hub_chain::call`): `{"op": "verify" | "signingMessage" | "assemble" |
/// "permsHash" | "verifySigchain" | "approvalMessage", …}`. The app verifies
/// every hub chain it is served through this, and never canonicalises, hashes
/// or checks a link itself. A refusal is a `CryptoError` whose message starts
/// with its closed rejection code.
#[uniffi::export]
pub fn mobile_hub_chain(request_json: String) -> Result<String, CryptoError> {
    crate::hub_chain::call_json(&request_json)
}

/// Build and sign one hub-chain link from an intent (JSON
/// `hub_chain::LinkIntentRequest`) with this device's key from mobile state;
/// the answer is `{link, head}`. The crate derives every signed field: the app
/// never assembles or parses one (#3133).
#[uniffi::export]
pub fn mobile_hub_chain_sign(request_json: String) -> Result<String, CryptoError> {
    with_secrets(|secrets, _| crate::hub_chain::sign_intent_json(secrets, &request_json))
}

/// [`mobile_hub_chain_sign`] for a device whose Ed25519 signing seed is
/// provided out-of-band (`signing_key_hex`) rather than loaded in mobile state —
/// the hub-chain counterpart of [`mobile_create_auth_token_from_signing_key`].
/// The crate builds and signs the link from the intent exactly as it does for
/// the session device; the answer is `{link, head}`. Stateless: does NOT touch
/// the loaded mobile device state. Used by the UI-test harness that acts as the
/// well-known test admin's device inside an app whose session holds its own key.
#[uniffi::export]
pub fn mobile_hub_chain_sign_with_signing_key(
    signing_key_hex: String,
    request_json: String,
) -> Result<String, CryptoError> {
    let signing_key_hex = Zeroizing::new(signing_key_hex);
    crate::hub_chain::sign_intent_with_signing_key_json(&signing_key_hex, &request_json)
}

/// Sign a recovery approval (JSON) with this holder device's key (D14).
#[uniffi::export]
pub fn mobile_recovery_approval_sign(approval_json: String) -> Result<String, CryptoError> {
    with_secrets(|secrets, _| crate::hub_chain::sign_approval_json(secrets, &approval_json))
}

/// Sign a hub invite record (JSON `hub_chain::HubInviteIntent`) with this
/// device's key from mobile state (#3142); the answer is the signed record
/// the server stores with the invite. The crate hashes the code and builds
/// every signed field: the app never assembles one.
#[uniffi::export]
pub fn mobile_hub_invite_sign(intent_json: String) -> Result<String, CryptoError> {
    with_secrets(|secrets, _| crate::hub_chain::sign_invite_json(secrets, &intent_json))
}

/// [`mobile_hub_invite_sign`] for a device whose Ed25519 signing seed is
/// provided out-of-band, as [`mobile_hub_chain_sign_with_signing_key`] does for
/// links. Stateless: the loaded mobile device state is untouched.
#[uniffi::export]
pub fn mobile_hub_invite_sign_with_signing_key(
    signing_key_hex: String,
    intent_json: String,
) -> Result<String, CryptoError> {
    let signing_key_hex = Zeroizing::new(signing_key_hex);
    crate::hub_chain::sign_invite_with_signing_key_json(&signing_key_hex, &intent_json)
}

// ── Format 2: group keys, sealed documents, thread keys (#2961) ──────

/// One format-2 operation on this device's keyring (`group_keys::call`), JSON
/// in and JSON out: `{"op": "loadHub" | "adoptGrants" | "heldEpochs" |
/// "rotationPending" | "rewrap" | "addReader" | "rotateGroup" | "grantReport" | "pendingGrants" |
/// "mintThread" | "adoptThread" | "threadRid" | "openIndexKey", …}`. Sealing
/// and opening a tier carry record content, so they are their own calls
/// taking and returning bytes ([`mobile_v2_seal_tier`], [`mobile_v2_open_tier`]).
/// `user` is this device's user (its user chain's genesis key). Epoch and thread
/// secrets stay in Rust; a refusal is a `CryptoError` whose message starts with
/// its closed rejection code.
#[uniffi::export]
pub fn mobile_v2(user: String, request_json: String) -> Result<String, CryptoError> {
    let mut guard = lock_state();
    let MobileState {
        secrets, keyring, ..
    } = &mut *guard;
    let secrets = secrets.as_ref().ok_or_else(|| {
        CryptoError::InvalidInput("Device is locked. Enter PIN to unlock.".into())
    })?;
    crate::group_keys::call_json(keyring, secrets, &user, &request_json)
}

/// Seal one tier of a document with this device's keyring (`sealTier`):
/// `request_json` is `{doc, tier, groups, threads}` and `plaintext` the record
/// content, as bytes — never hex inside the JSON (#3247). Zeroized here once
/// sealed. Returns the sealed tier as JSON. A file tier is refused
/// (`file_key_not_host_sealable`): a file's content key is drawn in the crate.
#[uniffi::export]
pub fn mobile_v2_seal_tier(
    request_json: String,
    plaintext: Vec<u8>,
) -> Result<String, CryptoError> {
    let plaintext = Zeroizing::new(plaintext);
    let guard = lock_state();
    if guard.secrets.is_none() {
        return Err(CryptoError::InvalidInput(
            "Device is locked. Enter PIN to unlock.".into(),
        ));
    }
    crate::group_keys::seal_tier_json(&guard.keyring, &request_json, &plaintext)
}

/// Open one tier of a document with this device's keyring (`openTier`):
/// `request_json` is `{format, doc, tier, blob, headers}`; the answer is the
/// record content as bytes (#3247). A thread-key tier is refused
/// (`thread_key_not_host_readable`), and a file tier
/// (`file_key_not_host_readable`): a file's content key stays in the crate.
#[uniffi::export]
pub fn mobile_v2_open_tier(request_json: String) -> Result<Vec<u8>, CryptoError> {
    let guard = lock_state();
    if guard.secrets.is_none() {
        return Err(CryptoError::InvalidInput(
            "Device is locked. Enter PIN to unlock.".into(),
        ));
    }
    let plaintext = crate::group_keys::open_tier_json(&guard.keyring, &request_json)?;
    // UniFFI lowers the answer into its own buffer; the crate's copy is zeroized on drop.
    Ok(plaintext.to_vec())
}

// ── Hub key + server event key management ───────────────────────────

/// Replace the relay-event keys held in Rust with the server's list (one entry per
/// hub the user belongs to and epoch it hands out, `GET /api/auth/me`). The keys
/// never come back out (#2999).
#[uniffi::export]
pub fn mobile_set_server_event_keys(keys: Vec<ServerEventKey>) -> Result<(), CryptoError> {
    let ring = EventKeyring::from_keys(&keys)?;
    lock_state().event_keys = ring;
    Ok(())
}

/// Open one relay frame of `hub_id` with the key held for its epoch (D9). The
/// frame's `hubId`, `kind` and `epoch` are bound in the AAD.
#[uniffi::export]
pub fn mobile_open_server_event(
    hub_id: String,
    kind: u32,
    epoch: u64,
    payload_hex: String,
) -> Result<String, CryptoError> {
    lock_state()
        .event_keys
        .open(&hub_id, kind, epoch, &payload_hex)
}

// ── Utility ────────────────────────────────────────────────────────

/// Generate 32 random bytes as hex (for nonces, IDs, etc.).
#[uniffi::export]
pub fn mobile_random_bytes_hex() -> Result<String, CryptoError> {
    Ok(hex::encode(crate::rng::array::<32>()?))
}

// ── Device linking ephemeral keypair ────────────────────────────────

/// Ephemeral X25519 keypair for device-linking ECDH provisioning.
///
/// Unlike identity keys, the secret IS exposed — provisioning is a one-shot
/// flow where the new device must perform ECDH with the primary device, and
/// the ephemeral secret only lives in client memory for the duration of the
/// linking handshake. Callers must zero or drop the secret immediately after
/// the SAS verification step.
#[derive(uniffi::Record)]
pub struct EphemeralKeyPair {
    /// hex-encoded 32-byte secret key (caller is responsible for clearing)
    pub secret_key_hex: String,
    /// hex-encoded 32-byte x-only public key
    pub public_key: String,
}

/// Generate an ephemeral X25519 keypair for device-linking ECDH provisioning.
#[uniffi::export]
pub fn generate_ephemeral_keypair_mobile() -> Result<EphemeralKeyPair, CryptoError> {
    let (sk, pk) = hpke_envelope::generate_x25519_keypair()?;
    Ok(EphemeralKeyPair {
        secret_key_hex: (*sk).clone(),
        public_key: pk,
    })
}

/// Derive the X25519 public key from a hex-encoded 32-byte secret key.
///
/// Used by WakeKeyService to obtain the registration public key from a stored private key,
/// without re-generating the keypair. The wake key lifecycle requires the private key to
/// persist in the Keychain while only the public key is sent to the server at registration.
#[uniffi::export]
pub fn get_public_key(secret_key_hex: String) -> Result<String, CryptoError> {
    use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

    let secret_key_hex = Zeroizing::new(secret_key_hex);
    let sk_arr = crate::encryption::secret_from_hex(&secret_key_hex)?;
    // `StaticSecret` zeroizes on drop (x25519-dalek `zeroize` feature).
    let secret = X25519StaticSecret::from(*sk_arr);
    let public_key = X25519PublicKey::from(&secret);
    Ok(hex::encode(public_key.as_bytes()))
}

/// Clear the relay-event keys from Rust memory.
#[uniffi::export]
pub fn mobile_clear_server_event_keys() {
    lock_state().event_keys = EventKeyring::default();
}

// ── A3: Ephemeral ECDH held entirely in Rust ─────────────────────────

/// Generate an ephemeral X25519 keypair for device-linking ECDH.
/// The secret key is stored in Rust state and NEVER returned to the caller.
/// Returns only the public key hex.
#[uniffi::export]
pub fn mobile_generate_ephemeral_key() -> Result<String, CryptoError> {
    use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

    let rng_bytes = Zeroizing::new(crate::rng::array::<32>()?);
    let secret = X25519StaticSecret::from(*rng_bytes);
    let public_key = X25519PublicKey::from(&secret);
    let pubkey_hex = hex::encode(public_key.as_bytes());

    // Store the secret in Rust state
    let mut guard = lock_state();
    guard.ephemeral_secret = Some(rng_bytes);

    Ok(pubkey_hex)
}

/// Perform ECDH using the stored ephemeral secret and the peer's public key.
/// Returns the shared secret hex. The ephemeral secret is zeroized and removed
/// from state after this call — it cannot be used again.
#[uniffi::export]
pub fn mobile_ecdh_complete(their_pubkey_hex: String) -> Result<String, CryptoError> {
    use x25519_dalek::StaticSecret as X25519StaticSecret;

    let mut guard = lock_state();
    let ephemeral_bytes = guard
        .ephemeral_secret
        .take() // Remove from state (Zeroizing will clear on drop)
        .ok_or_else(|| {
            CryptoError::InvalidInput(
                "No ephemeral key in state. Call mobile_generate_ephemeral_key first.".into(),
            )
        })?;

    drop(guard); // Release lock before ECDH computation
                 // `StaticSecret` zeroizes on drop; `ephemeral_bytes` (Zeroizing) is wiped
                 // when it goes out of scope.
    let secret = X25519StaticSecret::from(*ephemeral_bytes);

    let public_key = crate::provisioning::parse_x25519_pubkey(&their_pubkey_hex)?;
    let shared = secret.diffie_hellman(&public_key);
    // `SharedSecret` zeroizes on drop; keep the working copy in `Zeroizing` too.
    let shared_bytes = Zeroizing::new(*shared.as_bytes());

    if *shared_bytes == [0u8; 32] {
        return Err(CryptoError::EcdhFailed);
    }

    Ok(hex::encode(*shared_bytes))
}

/// Clear the ephemeral key from state without performing ECDH.
/// Called when the device linking flow is cancelled.
#[uniffi::export]
pub fn mobile_clear_ephemeral_key() {
    let mut guard = lock_state();
    // Zeroizing<[u8; 32]> handles zeroization on drop
    guard.ephemeral_secret = None;
}

// ── A5: Wake key held in Rust state ──────────────────────────────────

/// Generate a wake key X25519 keypair entirely in Rust.
/// The secret is stored in Rust state; only the public key hex is returned.
#[uniffi::export]
pub fn mobile_generate_wake_key() -> Result<String, CryptoError> {
    use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

    let rng_bytes = Zeroizing::new(crate::rng::array::<32>()?);
    let secret = X25519StaticSecret::from(*rng_bytes);
    let public_key = X25519PublicKey::from(&secret);
    let pubkey_hex = hex::encode(public_key.as_bytes());

    let mut guard = lock_state();
    guard.wake_key_secret = Some(rng_bytes);

    Ok(pubkey_hex)
}

/// Load a wake key secret into Rust state from encrypted storage.
/// Called at app startup after decrypting the wake secret from AndroidKeyStore.
/// The secret bytes are consumed and the input is zeroized by the caller.
#[uniffi::export]
pub fn mobile_load_wake_key(secret_hex: String) -> Result<(), CryptoError> {
    let secret_hex = Zeroizing::new(secret_hex);
    let arr = crate::encryption::secret_from_hex(&secret_hex)?;

    let mut guard = lock_state();
    guard.wake_key_secret = Some(arr);
    Ok(())
}

/// Export the wake key secret as hex for encrypted persistence.
/// The caller MUST immediately encrypt this and zeroize the hex string.
#[uniffi::export]
pub fn mobile_export_wake_key_hex() -> Result<String, CryptoError> {
    let guard = lock_state();
    let secret = guard
        .wake_key_secret
        .as_ref()
        .ok_or_else(|| CryptoError::InvalidInput("No wake key in state".into()))?;
    Ok(hex::encode(secret.as_ref()))
}

/// Derive the public key from the stored wake key secret.
#[uniffi::export]
pub fn mobile_wake_key_pubkey() -> Result<String, CryptoError> {
    use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

    let guard = lock_state();
    let secret_bytes = guard
        .wake_key_secret
        .as_ref()
        .ok_or_else(|| CryptoError::InvalidInput("No wake key in state".into()))?;
    let secret = X25519StaticSecret::from(**secret_bytes);
    let public_key = X25519PublicKey::from(&secret);
    Ok(hex::encode(public_key.as_bytes()))
}

/// Check whether a wake key is loaded in Rust state.
#[uniffi::export]
pub fn mobile_has_wake_key() -> bool {
    lock_state().wake_key_secret.is_some()
}

/// Open a push payload of `shape` with the stored wake key (not the device key),
/// for decrypting push notifications while the device is locked. Only the
/// push shapes are accepted: the wake key opens nothing else.
#[uniffi::export]
pub fn mobile_shape_open_with_wake_key(
    shape: Shape,
    envelope: HpkeEnvelope,
) -> Result<String, CryptoError> {
    if shape != Shape::PushWake {
        return Err(CryptoError::InvalidInput(
            "the wake key opens only wake-tier push payloads".into(),
        ));
    }
    let secret = {
        let guard = lock_state();
        Zeroizing::new(
            **guard
                .wake_key_secret
                .as_ref()
                .ok_or_else(|| CryptoError::InvalidInput("No wake key in state".into()))?,
        )
    };
    let pt = shape::open_from(&secret, shape, &[], &envelope)?;
    Ok(hex::encode(&*pt))
}

/// Clear the wake key from Rust state. Called on logout/wipe.
#[uniffi::export]
pub fn mobile_clear_wake_key() {
    let mut guard = lock_state();
    // Zeroizing<[u8; 32]> handles zeroization on drop
    guard.wake_key_secret = None;
}

// ── v2 files: streaming upload, download and evidence verification (#3245) ──
//
// Three stateful handles over the crate's one implementation
// (`crate::file_client`). Swift and Kotlin move bytes between the file or the
// network and these objects, one segment at a time; they compose no key, nonce,
// AAD, summary or signature message. Requests and answers are JSON text, except
// the segment bytes, which cross as bytes.
//
// A handle holds a content key, so it lives no longer than the unlock it began
// under: `mobile_lock` empties every live handle's slot, and a handle whose
// device was locked (or replaced) since it began refuses every call.

fn locked() -> CryptoError {
    CryptoError::InvalidInput("Device is locked. Enter PIN to unlock.".into())
}

fn served_file(json: &str) -> Result<crate::file_client::ServedFile, CryptoError> {
    serde_json::from_str(json).map_err(|e| CryptoError::InvalidFormat(format!("file row: {e}")))
}

/// A session slot and the unlock it began under.
struct Live<S> {
    slot: std::sync::Arc<Mutex<Option<S>>>,
    epoch: u64,
}

impl<S: 'static + Send> Live<S> {
    /// Register a session with the state, under its lock.
    fn begin(guard: &mut MobileState, session: S) -> Self {
        let slot = std::sync::Arc::new(Mutex::new(Some(session)));
        guard.file_slots.retain(|w| w.strong_count() > 0);
        let weak: std::sync::Weak<dyn WipeSlot + Send + Sync> = std::sync::Arc::downgrade(
            &(slot.clone() as std::sync::Arc<dyn WipeSlot + Send + Sync>),
        );
        guard.file_slots.push(weak);
        Self {
            slot,
            epoch: guard.lock_epoch,
        }
    }

    /// Run `f` on the session while the device is still unlocked as it was at
    /// `begin`. The state lock is held throughout, so a lock cannot land
    /// between the check and the use.
    fn with<T>(
        &self,
        f: impl FnOnce(&mut S, &MobileState) -> Result<T, CryptoError>,
    ) -> Result<T, CryptoError> {
        let guard = lock_state();
        let mut slot = self
            .slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.secrets.is_none() || guard.lock_epoch != self.epoch {
            *slot = None;
            return Err(locked());
        }
        let session = slot.as_mut().ok_or_else(locked)?;
        f(session, &guard)
    }

    /// Like [`Self::with`], consuming the session.
    fn take<T>(
        &self,
        f: impl FnOnce(S, &MobileState) -> Result<T, CryptoError>,
    ) -> Result<T, CryptoError> {
        let guard = lock_state();
        let mut slot = self
            .slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.secrets.is_none() || guard.lock_epoch != self.epoch {
            *slot = None;
            return Err(locked());
        }
        let session = slot.take().ok_or_else(locked)?;
        f(session, &guard)
    }
}

/// One file being uploaded.
#[derive(uniffi::Object)]
pub struct FileUpload {
    live: Live<crate::file_client::UploadSession>,
    init_json: String,
}

/// Start an upload: `request_json` is `{hub, fileId, name, mime, caption?,
/// plaintextSize, plaintextSha256, groups, threads?}`, with `plaintextSha256`
/// the hash of the whole source (a first pass over it). The file is minted here:
/// its content key is drawn and sealed in the crate and never crosses to Swift
/// or Kotlin.
#[uniffi::export]
pub fn mobile_file_upload_begin(
    request_json: String,
) -> Result<std::sync::Arc<FileUpload>, CryptoError> {
    let req: crate::file_client::UploadBeginReq = serde_json::from_str(&request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("file upload request: {e}")))?;
    let mut guard = lock_state();
    let (session, init) = {
        let secrets = guard.secrets.as_ref().ok_or_else(locked)?;
        crate::file_client::UploadSession::begin(&guard.keyring, &secrets.signing_seed, req)?
    };
    let init_json = serde_json::to_string(&init)?;
    Ok(std::sync::Arc::new(FileUpload {
        live: Live::begin(&mut guard, session),
        init_json,
    }))
}

#[uniffi::export]
impl FileUpload {
    /// The `POST /hubs/:hubId/files` body, but for `parent`.
    pub fn init_json(&self) -> String {
        self.init_json.clone()
    }

    /// The index of the next segment: the `i` of its `PUT`.
    pub fn next_index(&self) -> Result<u32, CryptoError> {
        self.live.with(|s, _| Ok(s.next_index()))
    }

    /// How many plaintext bytes the next segment takes.
    pub fn next_data_len(&self) -> Result<u64, CryptoError> {
        self.live.with(|s, _| Ok(s.next_data_len()))
    }

    /// Seal the next segment from exactly `next_data_len` bytes; the answer is
    /// the ciphertext to `PUT`. Zeroized here once sealed.
    pub fn seal_next(&self, data: Vec<u8>) -> Result<Vec<u8>, CryptoError> {
        let data = Zeroizing::new(data);
        self.live.with(|s, _| s.seal_next(&data))
    }

    /// Sign the finished file: the `POST …/complete` body as JSON. Refused while
    /// a segment is unsealed (`file_truncated`) or when the bytes sealed are not
    /// the ones the summary's hash committed to (`plaintext_changed`). The
    /// handle is spent either way.
    pub fn finish(&self) -> Result<String, CryptoError> {
        self.live.take(|s, state| {
            let secrets = state.secrets.as_ref().ok_or_else(locked)?;
            Ok(serde_json::to_string(&s.finish(&secrets.signing_seed)?)?)
        })
    }
}

/// One file being downloaded.
#[derive(uniffi::Object)]
pub struct FileDownload {
    live: Live<crate::file_client::OpenSession>,
}

/// Open a served file (`GET /hubs/:hubId/files/:fileId`, passed whole). Refused
/// when no header is one this device can open, or the row's layout, hub or id is
/// not the one the sealed summary and content key are bound to.
#[uniffi::export]
pub fn mobile_file_download_begin(
    file_json: String,
) -> Result<std::sync::Arc<FileDownload>, CryptoError> {
    let served = served_file(&file_json)?;
    let mut guard = lock_state();
    if guard.secrets.is_none() {
        return Err(locked());
    }
    let session = crate::file_client::OpenSession::begin(&guard.keyring, served)?;
    Ok(std::sync::Arc::new(FileDownload {
        live: Live::begin(&mut guard, session),
    }))
}

#[uniffi::export]
impl FileDownload {
    /// The sealed summary: `{name, mime, plaintext_size, plaintext_sha256, …}`.
    pub fn summary_json(&self) -> Result<String, CryptoError> {
        self.live
            .with(|s, _| Ok(serde_json::to_string(s.summary())?))
    }

    /// `{plaintextSize, paddedSize, segments}`.
    pub fn layout_json(&self) -> Result<String, CryptoError> {
        self.live
            .with(|s, _| Ok(serde_json::to_string(&s.layout())?))
    }

    /// The ciphertext length of segment `i`: what its `GET` answers.
    pub fn ciphertext_len(&self, i: u32) -> Result<u64, CryptoError> {
        self.live.with(|s, _| s.ciphertext_len(i))
    }

    /// Open the next segment of an in-order read; the answer is data, no padding.
    pub fn open_next(&self, ciphertext: Vec<u8>) -> Result<Vec<u8>, CryptoError> {
        self.live
            .with(|s, _| Ok(s.open_next(&ciphertext)?.to_vec()))
    }

    /// Open segment `i` on its own (a range read).
    pub fn open_at(&self, i: u32, ciphertext: Vec<u8>) -> Result<Vec<u8>, CryptoError> {
        self.live
            .with(|s, _| Ok(s.open_at(i, &ciphertext)?.to_vec()))
    }

    /// End an in-order read: refuses a stream that stopped early
    /// (`file_truncated`) or whose plaintext is not the summary's hash
    /// (`plaintext_hash_mismatch`).
    pub fn finish(&self) -> Result<(), CryptoError> {
        self.live.with(|s, _| s.finish())
    }
}

/// One file being verified as evidence (spec §5).
#[derive(uniffi::Object)]
pub struct FileVerify {
    live: Live<crate::file_client::VerifySession>,
}

/// Start verifying a served file. The answer of `finish` names the first of the
/// five steps that failed.
#[uniffi::export]
pub fn mobile_file_verify_begin(
    file_json: String,
) -> Result<std::sync::Arc<FileVerify>, CryptoError> {
    let served = served_file(&file_json)?;
    let mut guard = lock_state();
    if guard.secrets.is_none() {
        return Err(locked());
    }
    let session = crate::file_client::VerifySession::begin(&guard.keyring, served)?;
    Ok(std::sync::Arc::new(FileVerify {
        live: Live::begin(&mut guard, session),
    }))
}

#[uniffi::export]
impl FileVerify {
    pub fn segments(&self) -> Result<u32, CryptoError> {
        self.live.with(|s, _| Ok(s.layout().segments))
    }

    /// The ciphertext length of segment `i`.
    pub fn ciphertext_len(&self, i: u32) -> Result<u64, CryptoError> {
        self.live.with(|s, _| Ok(s.layout().ciphertext_len(i)))
    }

    /// Feed the next segment's stored ciphertext, in order.
    pub fn feed(&self, ciphertext: Vec<u8>) -> Result<(), CryptoError> {
        self.live.with(|s, _| {
            s.feed(&ciphertext);
            Ok(())
        })
    }

    /// The report as JSON: `{verified, failedStep, steps, uploaderKind,
    /// uploaderDevice}`. The handle is spent.
    pub fn finish(&self) -> Result<String, CryptoError> {
        self.live
            .take(|s, _| Ok(serde_json::to_string(&s.finish())?))
    }
}

#[cfg(test)]
mod tests {
    /// file-client.json (#3245) through the mobile handles, the production reader
    /// iOS and Android call: the literal plaintext and summary, and every
    /// negative's closed code and the evidence step it fails at.
    #[test]
    fn file_client_vector_through_the_mobile_handles() {
        let f: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/v2/file-client.json")).unwrap();
        let seed = |k: &str| -> [u8; 32] {
            hex::decode(f["device"][k].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap()
        };
        mobile_lock();
        lock_state().secrets = Some(DeviceSecrets {
            signing_seed: seed("signingSeed"),
            encryption_seed: seed("encryptionSeed"),
            kem_seed: seed("kemSeed"),
        });
        let user = f["user"].as_str().unwrap().to_string();
        for step in f["steps"].as_array().unwrap() {
            let mut req = step["request"].as_object().unwrap().clone();
            req.insert("op".into(), step["op"].clone());
            if req.get("chain").is_some() {
                req.insert("chain".into(), f["chain"].clone());
            }
            mobile_v2(user.clone(), serde_json::Value::Object(req).to_string()).unwrap();
        }
        let code = |e: &CryptoError| e.code().to_string();
        let cases: Vec<&serde_json::Value> = std::iter::once(&f["positive"])
            .chain(f["negatives"].as_array().unwrap())
            .collect();
        assert!(cases.len() > 8);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let served = case["served"].to_string();
            let segments: Vec<Vec<u8>> = case["segments"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| hex::decode(s.as_str().unwrap()).unwrap())
                .collect();
            let open = (|| -> serde_json::Value {
                let d = match mobile_file_download_begin(served.clone()) {
                    Ok(d) => d,
                    Err(e) => return serde_json::json!({"code": code(&e), "at": "begin"}),
                };
                let mut data = Vec::new();
                for (i, s) in segments.iter().enumerate() {
                    match d.open_next(s.clone()) {
                        Ok(x) => data.extend(x),
                        Err(e) => {
                            return serde_json::json!({"code": code(&e), "at": format!("segment {i}")})
                        }
                    }
                }
                match d.finish() {
                    Ok(()) => serde_json::json!({"code": null, "plaintextHex": hex::encode(data)}),
                    Err(e) => serde_json::json!({"code": code(&e), "at": "finish"}),
                }
            })();
            assert_eq!(open, case["expect"]["open"], "{name}: open");
            let verify = match mobile_file_verify_begin(served) {
                Err(e) => serde_json::json!({"beginCode": code(&e)}),
                Ok(v) => {
                    for s in &segments {
                        v.feed(s.clone()).unwrap();
                    }
                    serde_json::from_str(&v.finish().unwrap()).unwrap()
                }
            };
            assert_eq!(verify, case["expect"]["verify"], "{name}: verify");
        }
        mobile_lock();
    }

    /// A v2 file through the mobile handles end to end, and the handles' lifetime:
    /// a lock empties every live one, so no content key outlives the unlock it
    /// was opened under (#3245).
    #[test]
    fn file_handles_round_trip_and_die_with_the_unlock() {
        use crate::group_keys::tests::{purpose, responder_world, HUB};
        use crate::hub_chain::tests::{device, user_chain};
        use sha2::{Digest, Sha256};
        let (admin, resp) = (device(1), device(3));
        let cr = user_chain(&resp);
        let (_w, kr_a, _) = responder_world(&admin, &resp, &cr, &[&resp]);
        {
            let mut g = lock_state();
            g.keyring = kr_a;
            g.secrets = Some(device(1));
            g.lock_epoch += 1;
        }
        let bytes: Vec<u8> = (0..(1usize << 20) + 77).map(|j| (j % 251) as u8).collect();
        let begin = |name: &str| {
            mobile_file_upload_begin(
                serde_json::json!({
                    "hub": HUB, "fileId": "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c",
                    "name": name, "mime": "image/png", "plaintextSize": bytes.len(),
                    "plaintextSha256": hex::encode(Sha256::digest(&bytes)),
                    "groups": [purpose("admin")],
                })
                .to_string(),
            )
            .unwrap()
        };
        let up = begin("a.png");
        let init: serde_json::Value = serde_json::from_str(&up.init_json()).unwrap();
        let mut cts = Vec::new();
        let mut off = 0usize;
        while (up.next_index().unwrap() as u64) < init["segments"].as_u64().unwrap() {
            let n = up.next_data_len().unwrap() as usize;
            cts.push(up.seal_next(bytes[off..off + n].to_vec()).unwrap());
            off += n;
        }
        let done: serde_json::Value = serde_json::from_str(&up.finish().unwrap()).unwrap();
        // The handle is spent by finish.
        assert!(up.finish().is_err());
        let device_pk = hex::encode(
            ed25519_dalek::SigningKey::from_bytes(&device(1).signing_seed)
                .verifying_key()
                .to_bytes(),
        );
        let row = serde_json::json!({
            "id": "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c", "hubId": HUB, "prefix": init["prefix"],
            "paddedSize": init["paddedSize"], "segments": init["segments"],
            "summary": init["summary"], "file": init["file"], "summaryHash": init["summaryHash"],
            "uploaderKind": "device", "uploaderDevice": device_pk,
            "merkleRoot": done["merkleRoot"], "signature": done["signature"],
        })
        .to_string();

        let down = mobile_file_download_begin(row.clone()).unwrap();
        let summary: serde_json::Value =
            serde_json::from_str(&down.summary_json().unwrap()).unwrap();
        assert_eq!(summary["name"], "a.png");
        let mut got = Vec::new();
        for ct in &cts {
            got.extend(down.open_next(ct.clone()).unwrap());
        }
        down.finish().unwrap();
        assert_eq!(got, bytes);

        let ver = mobile_file_verify_begin(row.clone()).unwrap();
        for ct in &cts {
            ver.feed(ct.clone()).unwrap();
        }
        let report: serde_json::Value = serde_json::from_str(&ver.finish().unwrap()).unwrap();
        assert_eq!(report["verified"], true, "{report}");

        // Handles begun, then the device locks: every call is refused, and the
        // session is gone (not merely gated) — an unlock again does not revive it.
        let up2 = begin("b.png");
        let down2 = mobile_file_download_begin(row.clone()).unwrap();
        let ver2 = mobile_file_verify_begin(row).unwrap();
        mobile_lock();
        let refused = |e: CryptoError| assert!(e.to_string().contains("locked"), "{e}");
        refused(up2.next_index().unwrap_err());
        refused(up2.next_data_len().unwrap_err());
        refused(up2.seal_next(vec![0; 1]).unwrap_err());
        refused(up2.finish().unwrap_err());
        refused(down2.summary_json().unwrap_err());
        refused(down2.layout_json().unwrap_err());
        refused(down2.open_next(cts[0].clone()).unwrap_err());
        refused(down2.open_at(0, cts[0].clone()).unwrap_err());
        refused(down2.finish().unwrap_err());
        refused(ver2.feed(cts[0].clone()).unwrap_err());
        refused(ver2.finish().unwrap_err());
        lock_state().secrets = Some(device(1));
        assert!(up2.next_index().is_err() && down2.summary_json().is_err());
    }

    /// A locked device opens, seals and verifies no file: every v2 file entry
    /// point refuses before it reads a request, and a request that is not the
    /// documented shape is refused as one.
    #[test]
    fn the_file_entry_points_refuse_a_locked_device() {
        mobile_lock();
        fn err<T>(r: Result<T, CryptoError>) -> String {
            match r {
                Err(e) => e.to_string(),
                Ok(_) => "accepted".into(),
            }
        }
        let upload = serde_json::json!({
            "hub": "0b7c5a1e-2d4f-4c8a-9e1b-3f6d2a7c9e0f", "fileId": "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c",
            "name": "n", "mime": "text/plain", "plaintextSize": 1,
            "plaintextSha256": "00".repeat(32), "groups": [],
        })
        .to_string();
        assert!(err(mobile_file_upload_begin(upload)).contains("locked"));
        let row = serde_json::json!({
            "id": "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c", "hubId": "0b7c5a1e-2d4f-4c8a-9e1b-3f6d2a7c9e0f",
            "prefix": "00".repeat(7), "paddedSize": 1, "segments": 1,
            "summary": {"tier": 1, "blob": "00", "headers": []},
            "file": {"tier": 8, "blob": "00", "headers": []},
        })
        .to_string();
        assert!(err(mobile_file_download_begin(row.clone())).contains("locked"));
        assert!(err(mobile_file_verify_begin(row)).contains("locked"));
        assert!(err(mobile_file_download_begin("{}".into())).contains("file row"));
    }

    use super::*;

    // ── Stored records: which key opens them ─────────────────────────

    use crate::encryption::{seal_record_for_readers, RecordReader};
    use crate::labels::{LABEL_CALL_META, LABEL_MESSAGE};

    /// A freshly generated device whose Ed25519 and X25519 keys are, as
    /// always, different keys.
    fn a_device() -> (DeviceSecrets, DeviceKeyState) {
        let secrets = DeviceSecrets::generate().unwrap();
        let ds = DeviceKeyState::of("stored-record-dev", &secrets);
        assert_ne!(ds.signing_pubkey_hex, ds.encryption_pubkey_hex);
        (secrets, ds)
    }

    const CALL_META: &str = r#"{"answeredBy":null,"callerNumber":"+15555550142"}"#;

    #[test]
    fn call_metadata_opens_whichever_device_key_the_envelope_is_addressed_to() {
        let (secrets, ds) = a_device();
        let (_, other_pk) = crate::hpke_envelope::generate_x25519_keypair().unwrap();
        // The server and desktop address envelopes by the account (Ed25519) key;
        // iOS and Android address their own by the X25519 key. Either way the
        // wrap is sealed to the X25519 key.
        for address in [&ds.signing_pubkey_hex, &ds.encryption_pubkey_hex] {
            let record = seal_record_for_readers(
                CALL_META.as_bytes(),
                &[
                    RecordReader {
                        address: other_pk.clone(),
                        encryption_pubkey: other_pk.clone(),
                    },
                    RecordReader {
                        address: address.clone(),
                        encryption_pubkey: ds.encryption_pubkey_hex.clone(),
                    },
                ],
                LABEL_CALL_META,
            )
            .unwrap();
            let opened = open_call_metadata(
                &secrets,
                &ds,
                &record.encrypted_content,
                &record.reader_envelopes,
            )
            .unwrap();
            assert_eq!(opened, CALL_META);
        }
    }

    #[test]
    fn a_wrap_sealed_to_the_ed25519_key_does_not_open() {
        // Both keys are 64 hex chars; sealing to the signing key as though it were
        // X25519 (#1021, #1283) yields an envelope nobody can open.
        let (secrets, ds) = a_device();
        let record = seal_record_for_readers(
            CALL_META.as_bytes(),
            &[RecordReader {
                address: ds.signing_pubkey_hex.clone(),
                encryption_pubkey: ds.signing_pubkey_hex.clone(),
            }],
            LABEL_CALL_META,
        )
        .unwrap();
        assert!(matches!(
            open_call_metadata(
                &secrets,
                &ds,
                &record.encrypted_content,
                &record.reader_envelopes
            ),
            Err(CryptoError::DecryptionFailed)
        ));
    }

    #[test]
    fn call_metadata_and_message_readers_are_bound_to_their_labels() {
        let (secrets, ds) = a_device();
        let reader = [RecordReader {
            address: ds.signing_pubkey_hex.clone(),
            encryption_pubkey: ds.encryption_pubkey_hex.clone(),
        }];
        let message = seal_record_for_readers(b"hola", &reader, LABEL_MESSAGE).unwrap();
        let meta = seal_record_for_readers(CALL_META.as_bytes(), &reader, LABEL_CALL_META).unwrap();

        assert_eq!(
            open_message(
                &secrets,
                &ds,
                &message.encrypted_content,
                &message.reader_envelopes
            )
            .unwrap(),
            "hola"
        );
        assert!(open_call_metadata(
            &secrets,
            &ds,
            &message.encrypted_content,
            &message.reader_envelopes
        )
        .is_err());
        assert!(open_message(
            &secrets,
            &ds,
            &meta.encrypted_content,
            &meta.reader_envelopes
        )
        .is_err());
    }

    /// Isolation regression test for #1484.
    ///
    /// `hpke_roundtrip_with_state` failed a merge-queue run with
    /// `InvalidInput("Device is locked. Enter PIN to unlock.")`. The roundtrip
    /// was correct; a sibling test's `mobile_lock()` landed between this test's
    /// unlock and its open. That is only reachable while every test shares one
    /// `MobileState`, so this test forces the interleaving rather than waiting
    /// for a loaded runner to produce it: one thread loads a device and parks,
    /// a second thread calls every state-clearing entry point, and the first
    /// must still hold its own device and complete an HPKE roundtrip.
    ///
    /// Against a process-wide `MobileState` this fails on every run with the
    /// exact panic from CI. It is the deterministic form of that flake, and it
    /// fails again if the per-test state resolution in [`state`] is reverted.
    #[test]
    fn one_threads_lock_cannot_reach_anothers_device() {
        use std::sync::{Arc, Barrier};

        let loaded = Arc::new(Barrier::new(2));
        let cleared = Arc::new(Barrier::new(2));
        let (their_loaded, their_cleared) = (Arc::clone(&loaded), Arc::clone(&cleared));

        let clearer = std::thread::spawn(move || {
            their_loaded.wait();
            // Every entry point that wipes state, fired inside the window the
            // flake hit.
            mobile_lock();
            mobile_clear_server_event_keys();
            mobile_clear_ephemeral_key();
            assert!(
                !mobile_is_unlocked(),
                "the clearing thread must see its own device locked"
            );
            their_cleared.wait();
        });

        let _encrypted = mobile_generate_and_load("iso-dev".into(), "19283746".into()).unwrap();
        let ds = mobile_get_device_state().unwrap();

        loaded.wait();
        cleared.wait();

        assert!(
            mobile_is_unlocked(),
            "another thread's mobile_lock() must not lock this test's device"
        );
        assert_eq!(
            mobile_get_device_state().unwrap().device_id,
            "iso-dev",
            "the loaded device must still be the one this test generated"
        );

        let plaintext = hex::encode([0x15u8; 32]);
        let envelope = mobile_shape_seal(
            Shape::NoteKey,
            ds.encryption_pubkey_hex.clone(),
            vec![],
            plaintext.clone(),
        )
        .unwrap();
        assert_eq!(
            mobile_shape_open(Shape::NoteKey, vec![], envelope).unwrap(),
            plaintext
        );

        clearer.join().unwrap();
    }

    #[test]
    fn generate_unlock_lock_cycle() {
        // Generate and load
        let encrypted = mobile_generate_and_load("test-dev".into(), "12345678".into()).unwrap();
        assert!(mobile_is_unlocked());

        let ds = mobile_get_device_state().unwrap();
        assert_eq!(ds.device_id, "test-dev");
        assert_eq!(ds.signing_pubkey_hex.len(), 64);
        assert_eq!(ds.encryption_pubkey_hex.len(), 64);

        // Lock
        mobile_lock();
        assert!(!mobile_is_unlocked());
        assert!(mobile_get_device_state().is_err());

        // Unlock
        let ds2 = mobile_unlock(encrypted, "12345678".into()).unwrap();
        assert!(mobile_is_unlocked());
        assert_eq!(ds2.device_id, "test-dev");
        assert_eq!(ds2.signing_pubkey_hex, ds.signing_pubkey_hex);

        mobile_lock();
    }

    #[test]
    fn auth_token_roundtrip() {
        let _encrypted = mobile_generate_and_load("auth-dev".into(), "12345678".into()).unwrap();

        let token =
            mobile_create_auth_token(1708900000000, "GET".into(), "/api/test".into()).unwrap();
        assert!(token.nonce.is_some());
        assert_eq!(token.pubkey.len(), 64);
        assert_eq!(token.token.len(), 128); // Ed25519 sig = 64 bytes = 128 hex

        let valid = auth::verify_auth_token(&token, "GET", "/api/test").unwrap();
        assert!(valid);

        mobile_lock();
    }

    /// The FFI surface must expose the nonce-less variant and it must verify —
    /// this is the export desktop and Android consume for invite redemption.
    #[test]
    fn nonceless_auth_token_via_ffi() {
        let _encrypted =
            mobile_generate_and_load("auth-dev-nonceless".into(), "12345678".into()).unwrap();

        let token = mobile_create_auth_token_without_nonce(
            1708900000000,
            "POST".into(),
            "/api/invites/redeem".into(),
        )
        .unwrap();
        assert!(token.nonce.is_none());
        assert!(auth::verify_auth_token(&token, "POST", "/api/invites/redeem").unwrap());

        // The nonce-bearing domain must reject it even at the FFI layer.
        let dressed = auth::AuthToken {
            nonce: Some(hex::encode([0x5au8; 16])),
            ..token
        };
        assert!(!auth::verify_auth_token(&dressed, "POST", "/api/invites/redeem").unwrap());

        mobile_lock();
    }

    /// The exported builder is the same function the Kotlin/Swift bindings call.
    #[test]
    fn exported_builder_matches_core() {
        let pubkey = hex::encode([0xabu8; 32]);
        assert_eq!(
            mobile_build_auth_message(pubkey.clone(), 7, "GET".into(), "/x".into(), None),
            auth::build_auth_message(&pubkey, 7, "GET", "/x", None)
        );
        let nonce = hex::encode([0xcdu8; 16]);
        assert_eq!(
            mobile_build_auth_message(
                pubkey.clone(),
                7,
                "GET".into(),
                "/x".into(),
                Some(nonce.clone())
            ),
            auth::build_auth_message(&pubkey, 7, "GET", "/x", Some(&nonce))
        );
    }

    #[test]
    fn shape_roundtrip_with_state() {
        let _encrypted = mobile_generate_and_load("hpke-dev".into(), "65432100".into()).unwrap();
        let ds = mobile_get_device_state().unwrap();

        let key = hex::encode([0xabu8; 32]);
        let envelope = mobile_shape_seal(
            Shape::NoteKey,
            ds.encryption_pubkey_hex.clone(),
            vec![],
            key.clone(),
        )
        .unwrap();
        assert_eq!(
            mobile_shape_open(Shape::NoteKey, vec![], envelope.clone()).unwrap(),
            key
        );
        // Another shape is another label as HPKE info: it does not open.
        assert_eq!(
            mobile_shape_open(Shape::FileKey, vec![], envelope)
                .unwrap_err()
                .code(),
            "decryption_failed"
        );
        // A key shape refuses a non-key plaintext.
        assert!(mobile_shape_seal(
            Shape::NoteKey,
            ds.encryption_pubkey_hex.clone(),
            vec![],
            hex::encode(b"short")
        )
        .is_err());
        // Uppercase hex is refused, never normalised (D2).
        assert_eq!(
            mobile_shape_seal(
                Shape::NoteKey,
                ds.encryption_pubkey_hex,
                vec![],
                key.to_uppercase()
            )
            .unwrap_err()
            .code(),
            "invalid_format"
        );

        mobile_lock();
        assert!(mobile_shape_open(
            Shape::NoteKey,
            vec![],
            HpkeEnvelope {
                enc: "00".repeat(32),
                ct: "00".repeat(48),
            }
        )
        .is_err());
    }

    #[test]
    fn recovery_share_liveness_proof_signs_with_the_share_key_and_own_identity() {
        let _encrypted =
            mobile_generate_and_load("liveness-dev".into(), "13572468".into()).unwrap();
        let ds = mobile_get_device_state().unwrap();

        let secret = [5u8; 32];
        let shares = crate::shamir::split(&secret, 3, 2).unwrap();
        let mut plaintext = vec![shares[0].x];
        plaintext.extend_from_slice(&shares[0].y);
        let envelope = shape::seal_to(
            &ds.encryption_pubkey_hex,
            Shape::RecoveryGroupShare,
            &[],
            &plaintext,
        )
        .unwrap();

        let challenge = [3u8; 32];
        let proof = mobile_recovery_share_liveness_proof(
            envelope.clone(),
            "hub-1".into(),
            hex::encode(challenge),
        )
        .unwrap();
        let sig: [u8; 64] = hex::decode(proof).unwrap().try_into().unwrap();
        let pk = crate::recovery_liveness::liveness_public_key(&shares[0]).unwrap();
        assert!(crate::recovery_liveness::verify_liveness_proof(
            &pk,
            "hub-1",
            &ds.signing_pubkey_hex,
            &challenge,
            &sig
        ));
        let other = crate::recovery_liveness::liveness_public_key(&shares[1]).unwrap();
        assert!(!crate::recovery_liveness::verify_liveness_proof(
            &other,
            "hub-1",
            &ds.signing_pubkey_hex,
            &challenge,
            &sig
        ));
        assert!(mobile_recovery_share_liveness_proof(
            envelope.clone(),
            "hub-1".into(),
            "00".into()
        )
        .is_err());

        mobile_lock();
        assert!(mobile_recovery_share_liveness_proof(
            envelope,
            "hub-1".into(),
            hex::encode(challenge)
        )
        .is_err());
    }

    #[test]
    fn content_roundtrip() {
        let plaintext = hex::encode(b"hello world");
        let result = mobile_content_seal(Shape::MessageKey, plaintext.clone()).unwrap();
        assert_eq!(result.len(), 2);
        let decrypted =
            mobile_content_open(Shape::MessageKey, result[0].clone(), result[1].clone()).unwrap();
        assert_eq!(decrypted, plaintext);
        // A shape with no content layer is refused.
        assert!(mobile_content_seal(Shape::HubKey, plaintext).is_err());
    }

    /// The queue opens for the device that sealed it, across a lock, and for no other;
    /// a locked device neither seals nor opens one (#4296).
    #[test]
    fn the_offline_queue_is_sealed_to_this_device() {
        let keys = mobile_generate_and_load("queue-device".into(), "12345678".into()).unwrap();
        let sealed = mobile_seal_offline_queue(b"[{\"id\":\"op\"}]".to_vec()).unwrap();
        assert!(!sealed.windows(4).any(|w| w == b"\"op\""));

        mobile_lock();
        assert!(mobile_seal_offline_queue(b"x".to_vec()).is_err());
        assert!(mobile_open_offline_queue(sealed.clone()).is_err());

        mobile_unlock(keys, "12345678".into()).unwrap();
        assert_eq!(
            mobile_open_offline_queue(sealed.clone()).unwrap(),
            b"[{\"id\":\"op\"}]"
        );
        let mut altered = sealed.clone();
        altered[20] ^= 1;
        assert!(mobile_open_offline_queue(altered).is_err());

        mobile_generate_and_load("another-device".into(), "12345678".into()).unwrap();
        assert!(mobile_open_offline_queue(sealed).is_err());
    }

    /// A file's content layer is the RAW BYTES of the file, on every client (#3003).
    ///
    /// `tests/fixtures/file-content-vectors.json` holds one file sealed by the
    /// desktop's production primitive (WebCrypto) and one sealed by the crate's
    /// C-ABI, both under the `Shape::FileKey` content AAD. `mobile_content_open`
    /// is what iOS and Android call, so opening the DESKTOP vector here is "a file
    /// sealed on desktop opens on iOS and Android".
    #[test]
    fn a_file_sealed_by_the_desktop_opens_through_the_mobile_entry_point() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/file-content-vectors.json"))
                .expect("file-content-vectors.json does not parse");
        let field = |name: &str| fixture[name].as_str().unwrap().to_string();

        assert_eq!(
            field("aadHex"),
            hex::encode(shape::content_aad_of(Shape::FileKey).unwrap()),
            "the fixture's AAD is not the file shape's content AAD"
        );
        let plaintext_hex = field("plaintextHex");
        let plaintext_len = plaintext_hex.len() / 2;

        for (sealer, key_field) in [
            ("desktopCiphertextHex", "keyHex"),
            ("crateCiphertextHex", "crateKeyHex"),
        ] {
            let ct_hex = field(sealer);
            assert_eq!(
                ct_hex.len() / 2,
                plaintext_len + 28,
                "{sealer}: not raw bytes"
            );
            let opened = mobile_content_open(Shape::FileKey, ct_hex.clone(), field(key_field))
                .unwrap_or_else(|e| panic!("{sealer} does not open through mobile: {e}"));
            assert_eq!(opened, plaintext_hex, "{sealer} opened to different bytes");
            // Verify by breaking it: the open is bound to the file shape's AAD.
            assert!(
                mobile_content_open(Shape::FileMetadataKey, ct_hex, field(key_field)).is_err(),
                "{sealer} opened as another shape"
            );
        }
    }

    /// The mobile sealer is raw-bytes too: `n` file bytes seal to `n + 28`, not `2n + 28`.
    #[test]
    fn mobile_seals_the_bytes_of_a_file_not_their_hex_text() {
        let file: Vec<u8> = (0..=255u8).collect();
        let sealed = mobile_content_seal(Shape::FileKey, hex::encode(&file)).unwrap();
        assert_eq!(hex::decode(&sealed[0]).unwrap().len(), file.len() + 28);
        let opened =
            mobile_content_open(Shape::FileKey, sealed[0].clone(), sealed[1].clone()).unwrap();
        assert_eq!(hex::decode(opened).unwrap(), file);
    }

    /// No two content shapes open each other's ciphertext.
    #[test]
    fn content_open_rejects_every_other_shape() {
        let plaintext = hex::encode(b"the volunteer reply");
        let result = mobile_content_seal(Shape::NoteKey, plaintext.clone()).unwrap();
        for other in Shape::ALL {
            if other == Shape::NoteKey || other.content_aad().is_none() {
                continue;
            }
            assert!(
                mobile_content_open(other, result[0].clone(), result[1].clone()).is_err(),
                "{other:?} opened a note ciphertext"
            );
        }
    }

    /// A note sealed by the crate's server-side reference (`encrypt_note`) opens
    /// through the mobile one-call reader, and the content key never surfaces.
    #[test]
    fn open_sealed_content_reads_a_note_sealed_elsewhere() {
        let _ = mobile_generate_and_load("aad-dev".into(), "24681357".into()).unwrap();
        let ds = mobile_get_device_state().unwrap();
        let note = crate::encryption::encrypt_note("are you safe?", &ds.encryption_pubkey_hex, &[])
            .unwrap();
        let opened = mobile_open_sealed_content(
            Shape::NoteKey,
            note.encrypted_content.clone(),
            note.author_envelope.clone(),
        )
        .unwrap();
        assert_eq!(hex::decode(opened).unwrap(), b"are you safe?");
        assert!(mobile_open_sealed_content(
            Shape::FileKey,
            note.encrypted_content,
            note.author_envelope
        )
        .is_err());
        mobile_lock();
    }

    /// This device's genesis, signed in the mobile session: the user's chain as
    /// the server serves it once the device that created the user has started.
    fn mobile_genesis() -> SigchainLink {
        mobile_sigchain_create_link(
            "genesis".into(),
            1,
            None,
            "2026-12-24T00:00:00Z".into(),
            mobile_user_init_payload().unwrap(),
        )
        .unwrap()
    }

    /// The PUK chain request for `links` from a device that verified exactly
    /// them: its held head is their last link.
    fn chain_request(links: &[SigchainLink]) -> String {
        chain_request_held_at(links, links)
    }

    /// The PUK chain request for `served` from a device whose held head is the
    /// last link of `held` (#4042).
    fn chain_request_held_at(served: &[SigchainLink], held: &[SigchainLink]) -> String {
        let head = held.last().unwrap();
        let genesis: serde_json::Value = serde_json::from_str(&held[0].payload_json).unwrap();
        serde_json::json!({
            "links": served,
            "heldHead": {"userPubkey": genesis["devicePubkey"], "seq": head.seq, "hash": head.entry_hash},
        })
        .to_string()
    }

    /// The PUK seed loaded in this thread's mobile session, if any. Only a
    /// test inside the crate can read it; no export returns it (#4041).
    fn loaded_puk_seed() -> Option<[u8; 32]> {
        lock_state().puk_seed.as_deref().copied()
    }

    /// Sign `payload_json` in the mobile session as the link after `chain`.
    fn mobile_append(chain: &mut Vec<SigchainLink>, payload_json: String) {
        let prev = chain.last().map(|l| l.entry_hash.clone());
        let seq = chain.len() as u64 + 1;
        chain.push(
            mobile_sigchain_create_link(
                format!("l{seq}"),
                seq,
                prev,
                "2026-12-24T00:00:00Z".into(),
                payload_json,
            )
            .unwrap(),
        );
    }

    #[test]
    fn puk_create_and_rotate() {
        let _encrypted = mobile_generate_and_load("puk-dev".into(), "12345678".into()).unwrap();
        let chain = chain_request(&[mobile_genesis()]);

        let puk_json = mobile_puk_create(chain.clone()).unwrap();
        let puk_value: serde_json::Value = serde_json::from_str(&puk_json).unwrap();
        assert_eq!(puk_value["pukState"]["generation"], 1);
        assert_eq!(puk_value["deviceId"], "puk-dev");

        // The seed stays in the session: the answer carries the envelope and
        // the public state, and nothing else (#4041).
        let mut keys: Vec<&str> = puk_value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["deviceId", "envelope", "pukState"]);
        let seed = loaded_puk_seed().expect("create loads the seed into the session");
        assert_eq!(
            puk::derive_puk_subkeys(&seed, 1).dh_pubkey_hex,
            puk_value["pukState"]["dhPubkeyHex"]
        );

        // Opening the envelope loads the same seed, and returns nothing.
        let envelope: HpkeEnvelope = serde_json::from_value(puk_value["envelope"].clone()).unwrap();
        lock_state().puk_seed = None;
        mobile_puk_unwrap_seed(envelope, chain).unwrap();
        assert_eq!(loaded_puk_seed(), Some(seed));

        let _ = mobile_generate_and_load("puk-dev-2".into(), "12345678".into());
        assert_eq!(loaded_puk_seed(), None, "loading a device clears the seed");
        mobile_lock();
        assert_eq!(loaded_puk_seed(), None, "locking clears the seed");
    }

    /// #4086: the served envelope is checked against the chain's claim with
    /// nothing held from the attempt that sealed it — after a restart (lock
    /// and unlock) between the claim and the check, the check still passes for
    /// the sealed envelope and still refuses a swapped one, and it never loads
    /// a seed into the session.
    #[test]
    fn the_puk_envelope_check_survives_a_restart_and_refuses_a_swap() {
        let encrypted = mobile_generate_and_load("check-dev".into(), "12345678".into()).unwrap();
        let mut links = vec![mobile_genesis()];
        let created: serde_json::Value =
            serde_json::from_str(&mobile_puk_create(chain_request(&links)).unwrap()).unwrap();
        let state = &created["pukState"];
        let payload = serde_json::json!({
            "type": "puk_epoch", "generation": state["generation"],
            "signPubkey": state["signPubkeyHex"], "dhPubkey": state["dhPubkeyHex"],
        });
        mobile_append(&mut links, payload.to_string());
        let user = mobile_get_device_state().unwrap().signing_pubkey_hex;
        let sealed = puk::ServedPukEnvelope {
            user_pubkey: user,
            device_id: "check-dev".into(),
            generation: 1,
            envelope: serde_json::from_value(created["envelope"].clone()).unwrap(),
        };

        // The restart: the session, and the seed create loaded, are gone.
        mobile_lock();
        mobile_unlock(encrypted, "12345678".into()).unwrap();
        assert_eq!(loaded_puk_seed(), None);

        let chain = chain_request(&links);
        let owed = mobile_puk_owed_envelope(chain.clone()).unwrap().unwrap();
        assert_eq!((owed.device_id.as_str(), owed.generation), ("check-dev", 1));
        assert_eq!(
            mobile_puk_check_envelope(Some(sealed.clone()), chain.clone()).unwrap(),
            Some(owed)
        );
        assert_eq!(loaded_puk_seed(), None, "the check loads no seed");

        let ds = mobile_get_device_state().unwrap();
        let other = crate::vectors::bytes32(&mut crate::vectors::rng("mobile puk check: swap"));
        let swapped = puk::ServedPukEnvelope {
            envelope: shape::seal_to(
                &ds.encryption_pubkey_hex,
                Shape::PukSeed,
                &["check-dev".to_string()],
                &other,
            )
            .unwrap(),
            ..sealed
        };
        for served in [Some(swapped), None] {
            match mobile_puk_check_envelope(served, chain.clone()) {
                Err(CryptoError::SigchainRejected { code, .. }) => {
                    assert_eq!(code, "puk_envelope_mismatch")
                }
                other => panic!("expected puk_envelope_mismatch, got {other:?}"),
            }
        }
        mobile_lock();
        assert!(mobile_puk_check_envelope(None, chain).is_err(), "locked");
    }

    /// #4041: open loads the seed, rotate consumes it, lock clears it — and a
    /// rotation with no seed loaded is refused rather than taking one from the
    /// host, which no export accepts.
    #[test]
    fn the_puk_seed_moves_through_the_session_only() {
        let _ = mobile_generate_and_load("seed-dev".into(), "12345678".into()).unwrap();
        let chain = chain_request(&[mobile_genesis()]);
        let created: serde_json::Value =
            serde_json::from_str(&mobile_puk_create(chain.clone()).unwrap()).unwrap();
        let gen1 = loaded_puk_seed().unwrap();
        let envelope: HpkeEnvelope = serde_json::from_value(created["envelope"].clone()).unwrap();

        let rotated = mobile_puk_rotate(1, chain.clone()).unwrap();
        assert_eq!(loaded_puk_seed(), None, "a rotation consumes the seed");
        assert!(
            mobile_puk_rotate(1, chain.clone()).is_err(),
            "no seed is loaded to rotate from"
        );

        mobile_puk_unwrap_seed(envelope, chain.clone()).unwrap();
        assert_eq!(loaded_puk_seed(), Some(gen1));
        mobile_puk_unwrap_seed(rotated.device_envelopes[0].envelope.clone(), chain).unwrap();
        let gen2 = loaded_puk_seed().unwrap();
        assert_eq!(
            puk::derive_puk_subkeys(&gen2, 2).dh_pubkey_hex,
            rotated.state.dh_pubkey_hex
        );
        mobile_lock();
        assert_eq!(loaded_puk_seed(), None);
    }

    /// #4041: the generic open never hands a PUK seed to the host — not the
    /// envelope create returns, nor one sealed to a recovery group — though
    /// both are valid envelopes the device key opens.
    #[test]
    fn mobile_shape_open_refuses_a_puk_seed() {
        let _ = mobile_generate_and_load("open-dev".into(), "12345678".into()).unwrap();
        let chain = chain_request(&[mobile_genesis()]);
        let created: serde_json::Value =
            serde_json::from_str(&mobile_puk_create(chain).unwrap()).unwrap();
        let envelope: HpkeEnvelope = serde_json::from_value(created["envelope"].clone()).unwrap();
        let fields = vec!["open-dev".to_string()];
        assert!(
            with_secrets(|secrets, _| Ok(shape::open_from(
                &secrets.encryption_seed,
                Shape::PukSeed,
                &fields,
                &envelope
            )
            .is_ok()))
            .unwrap(),
            "the envelope must be valid, or the refusal proves nothing"
        );
        assert!(mobile_shape_open(Shape::PukSeed, fields, envelope).is_err());

        let ds = mobile_get_device_state().unwrap();
        let recovery = shape::seal_to(
            &ds.encryption_pubkey_hex,
            Shape::RecoveryPukSeed,
            &[],
            &[7u8; 32],
        )
        .unwrap();
        assert!(mobile_shape_open(Shape::RecoveryPukSeed, vec![], recovery).is_err());
        mobile_lock();
    }

    /// #4042: a served chain cut short before a `device_remove` still verifies,
    /// with the removed device active. The mobile rotation and `pukAddresses`
    /// both refuse it against the head this device holds, so the removed
    /// device is never sealed to; the chain the device holds rotates as usual.
    #[test]
    fn a_chain_cut_short_before_a_device_remove_is_refused_on_mobile() {
        let _ = mobile_generate_and_load("dev-a".into(), "12345678".into()).unwrap();
        let ds = mobile_get_device_state().unwrap();
        let removed = DeviceSecrets::generate().unwrap();
        let removed_pk = hex::encode(removed.signing_pubkey().to_bytes());
        let removed_kem = hex::encode(removed.kem_pubkey());
        let mut chain = vec![mobile_genesis()];
        mobile_append(
            &mut chain,
            serde_json::json!({
                "type": "device_add",
                "deviceId": "dev-b",
                "devicePubkey": removed_pk,
                "deviceEncryptionPubkey": hex::encode(removed.encryption_pubkey().to_bytes()),
                "encryptionPubkey": removed_kem,
                "format": sigchain::DEVICE_KEM_FORMAT,
                "pop": sigchain::sign_device_pop(&removed, &ds.signing_pubkey_hex, &removed_kem, sigchain::DEVICE_KEM_FORMAT).unwrap(),
            })
            .to_string(),
        );
        mobile_append(
            &mut chain,
            serde_json::json!({"type": "device_remove", "deviceId": "dev-b", "devicePubkey": removed_pk})
                .to_string(),
        );
        mobile_puk_create(chain_request(&chain)).unwrap();

        let cut = chain_request_held_at(&chain[..2], &chain);
        let not_extended = |e: CryptoError| assert_eq!(e.code(), "puk_head_not_extended", "{e}");
        not_extended(mobile_puk_rotate(1, cut.clone()).unwrap_err());
        assert!(
            loaded_puk_seed().is_some(),
            "a refused rotation keeps the seed"
        );
        let mut addresses: serde_json::Value = serde_json::from_str(&cut).unwrap();
        addresses["op"] = "pukAddresses".into();
        not_extended(mobile_hub_chain(addresses.to_string()).unwrap_err());
        not_extended(mobile_puk_create(cut.clone()).unwrap_err());

        let rotated = mobile_puk_rotate(1, chain_request(&chain)).unwrap();
        let ids: Vec<&str> = rotated
            .device_envelopes
            .iter()
            .map(|e| e.device_id.as_str())
            .collect();
        assert_eq!(ids, ["dev-a"], "the removed device is not a recipient");
        mobile_lock();
    }

    /// #4036: a same-identity restore loads the backed-up keys under a NEW
    /// local device ID (the backup carries none). The user's chain still names
    /// the original ID, and the PUK envelope is sealed and addressed to it. The
    /// restored device opens that envelope, and the one a later rotation seals
    /// to every device its chain names, at the ID its chain names — and the
    /// CLKR chain still reaches generation 1.
    #[test]
    fn a_restored_device_opens_the_puk_now_and_after_a_rotation() {
        let _ = mobile_generate_and_load("original-dev".into(), "13572468".into()).unwrap();
        let genesis = mobile_genesis();
        let chain = chain_request(std::slice::from_ref(&genesis));
        let created: serde_json::Value =
            serde_json::from_str(&mobile_puk_create(chain.clone()).unwrap()).unwrap();
        assert_eq!(created["deviceId"], "original-dev");
        let gen1_seed = loaded_puk_seed().unwrap();
        let gen1_envelope: HpkeEnvelope =
            serde_json::from_value(created["envelope"].clone()).unwrap();
        let recovery_key = crate::backup::generate_recovery_key().unwrap();
        let backup = mobile_create_backup("13572468".into(), recovery_key.clone()).unwrap();
        mobile_lock();

        let restored = mobile_restore_backup_and_load(
            backup,
            recovery_key,
            true,
            "24681357".into(),
            "restored-dev".into(),
        )
        .unwrap();
        assert_eq!(restored.state.device_id, "restored-dev");
        assert_ne!(restored.state.device_id, "original-dev");
        assert_eq!(loaded_puk_seed(), None);

        // The envelope binds the ID the chain names, so the restored device's
        // local ID does not open it: the address has to come from the chain.
        let secrets_open_at_local_id = with_secrets(|secrets, ds| {
            Ok(shape::open_key_from(
                &secrets.encryption_seed,
                Shape::PukSeed,
                std::slice::from_ref(&ds.device_id),
                &gen1_envelope,
            )
            .is_ok())
        })
        .unwrap();
        assert!(!secrets_open_at_local_id);

        // Now: the stored generation-1 envelope opens on the restored device.
        mobile_puk_unwrap_seed(gen1_envelope, chain.clone()).unwrap();
        assert_eq!(loaded_puk_seed(), Some(gen1_seed));

        // After a rotation to every device the chain names, which the crate
        // reads from the chain (the restored device is the one the chain names).
        let rotated = mobile_puk_rotate(1, chain.clone()).unwrap();
        assert_eq!(rotated.device_envelopes.len(), 1);
        assert_eq!(rotated.device_envelopes[0].device_id, "original-dev");
        mobile_puk_unwrap_seed(rotated.device_envelopes[0].envelope.clone(), chain.clone())
            .unwrap();
        let gen2 = loaded_puk_seed().unwrap();
        assert_eq!(
            puk::derive_puk_subkeys(&gen2, 2).dh_pubkey_hex,
            rotated.state.dh_pubkey_hex,
            "the restored device holds the rotated PUK"
        );
        assert_eq!(
            puk::generation_walk(
                &gen2,
                2,
                1,
                std::slice::from_ref(&rotated.clkr_chain_link_hex)
            )
            .unwrap(),
            gen1_seed,
            "and reaches generation 1 through the CLKR link"
        );

        mobile_lock();
    }

    /// #1107: `[u8; 32]` is `Copy`, so a secret stored bare is never wiped when
    /// it is replaced or dropped with the state. Pin the stored value types so
    /// reverting to a bare array fails to compile.
    #[test]
    fn stored_secrets_are_zeroized_on_drop() {
        fn assert_option_zeroize_on_drop<V: zeroize::ZeroizeOnDrop>(_: &Option<V>) {}
        let st = MobileState::new();
        assert_option_zeroize_on_drop(&st.ephemeral_secret);
        assert_option_zeroize_on_drop(&st.wake_key_secret);
        assert_option_zeroize_on_drop(&st.puk_seed);
    }

    /// The keyring opens only the hubs and epochs it was handed (#2999), and is
    /// replaced whole on every set.
    #[test]
    fn server_event_keyring_opens_only_its_own_hubs_and_epochs() {
        let secret = [0x11u8; 32];
        let key = |hub: &str, epoch: u64| ServerEventKey {
            hub_id: hub.into(),
            epoch,
            key_hex: hex::encode(
                *crate::events::derive_server_event_key(&secret, hub, epoch).unwrap(),
            ),
        };
        let seal = |hub: &str, epoch: u64| {
            let k = crate::events::derive_server_event_key(&secret, hub, epoch).unwrap();
            crate::events::seal_server_event(&k, hub, 1000, epoch, r#"{"type":"presence:summary"}"#)
                .unwrap()
        };
        let a7 = seal("hub-a", 7);
        let a6 = seal("hub-a", 6);
        let b7 = seal("hub-b", 7);

        mobile_set_server_event_keys(vec![key("hub-a", 7), key("hub-a", 6)]).unwrap();
        assert!(mobile_open_server_event("hub-a".into(), 1000, 7, a7.clone()).is_ok());
        assert!(mobile_open_server_event("hub-a".into(), 1000, 6, a6.clone()).is_ok());
        assert_eq!(
            mobile_open_server_event("hub-b".into(), 1000, 7, b7.clone())
                .unwrap_err()
                .code(),
            "no_event_key"
        );
        // A frame presented as another hub or kind does not open.
        assert!(mobile_open_server_event("hub-a".into(), 1001, 7, a7.clone()).is_err());

        // Replaced whole: the old hub's keys are gone.
        mobile_set_server_event_keys(vec![key("hub-b", 7)]).unwrap();
        assert!(mobile_open_server_event("hub-b".into(), 1000, 7, b7).is_ok());
        assert!(mobile_open_server_event("hub-a".into(), 1000, 7, a7.clone()).is_err());

        mobile_clear_server_event_keys();
        assert_eq!(
            mobile_open_server_event("hub-a".into(), 1000, 7, a7)
                .unwrap_err()
                .code(),
            "no_event_key"
        );
        // A malformed key list is refused whole.
        assert!(mobile_set_server_event_keys(vec![ServerEventKey {
            hub_id: "Hub_A".into(),
            epoch: 1,
            key_hex: "00".repeat(32),
        }])
        .is_err());
    }

    #[test]
    fn lock_clears_server_keys() {
        let mut key_bytes = [0u8; 32];
        getrandom::getrandom(&mut key_bytes).unwrap();
        let key = hex::encode(key_bytes);
        mobile_set_server_event_keys(vec![ServerEventKey {
            hub_id: "hub-lock-test".into(),
            epoch: 1,
            key_hex: key,
        }])
        .unwrap();
        assert!(!lock_state().event_keys.is_empty());

        mobile_lock();

        assert!(lock_state().event_keys.is_empty());
    }

    #[test]
    fn backup_restores_the_chain_named_xwing_key_and_refuses_a_backup_without_it() {
        let encrypted = mobile_generate_and_load("bk-dev".into(), "12345678".into()).unwrap();
        let recovery_key = mobile_generate_recovery_key().unwrap();
        let backup = mobile_create_backup("12345678".into(), recovery_key.clone()).unwrap();
        mobile_lock();

        let restored = mobile_restore_backup_and_load(
            backup.clone(),
            recovery_key.clone(),
            true,
            "87654321".into(),
            "bk-dev-restored".into(),
        )
        .unwrap();
        assert_eq!(
            restored.state.kem_pubkey_hex,
            encrypted.state.kem_pubkey_hex
        );
        assert_eq!(
            restored.state.encryption_pubkey_hex,
            encrypted.state.encryption_pubkey_hex
        );
        assert!(mobile_is_unlocked());
        mobile_lock();

        let mut v5: serde_json::Value = serde_json::from_str(&backup).unwrap();
        v5["v"] = 5.into();
        let err = mobile_restore_backup_and_load(
            v5.to_string(),
            recovery_key,
            true,
            "87654321".into(),
            "bk-dev-restored".into(),
        )
        .unwrap_err();
        assert!(
            matches!(err, CryptoError::BackupMissingXwingSeed),
            "got {err}"
        );
        assert!(!mobile_is_unlocked(), "a refused backup loads nothing");
    }

    #[test]
    fn sigchain_create_and_verify() {
        let encrypted = mobile_generate_and_load("sig-dev".into(), "12345678".into()).unwrap();

        let link = mobile_sigchain_create_link(
            "link-1".into(),
            1,
            None,
            "2026-04-27T00:00:00Z".into(),
            mobile_user_init_payload().unwrap(),
        )
        .unwrap();

        assert_eq!(link.seq, 1);
        assert_eq!(link.entry_hash.len(), 64);
        assert_eq!(link.signature.len(), 128);

        // Verify the link
        let valid = mobile_sigchain_verify_link(
            serde_json::to_string(&link).unwrap(),
            link.signer_pubkey.clone(),
        )
        .unwrap();
        assert!(valid);

        // Verify the chain
        let links_json = serde_json::to_string(&vec![link]).unwrap();
        let verified = mobile_sigchain_verify(links_json).unwrap();
        assert_eq!(verified.verified_count, 1);
        assert_eq!(verified.head_seq, 1);
        // The genesis names this device's own X-Wing key.
        assert_eq!(
            verified.active_device_keys[0].encryption_pubkey,
            encrypted.state.kem_pubkey_hex
        );

        mobile_lock();
    }
}

/// The server's stored records, opened through the mobile FFI surface.
///
/// `tests/fixtures/stored-record-vectors.json` holds bytes the **server**
/// wrote (`packages/crypto/scripts/gen-stored-record-vectors.ts` runs
/// `apps/worker/lib/crypto.ts` on the real library). These tests open those
/// bytes the way the mobile clients do, instead of sealing and opening with
/// one implementation — which agrees with itself whatever AAD it binds, and is
/// how the mobile and server halves of `LABEL_MESSAGE` drifted apart unseen.
#[cfg(test)]
mod stored_record_vector_tests {
    use super::*;
    use crate::labels::{LABEL_CALL_META, LABEL_MESSAGE};

    const FIXTURE: &str = include_str!("../tests/fixtures/stored-record-vectors.json");

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        aad_hex: FixtureAad,
        readers: Vec<FixtureReader>,
        records: Vec<FixtureRecord>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureAad {
        content: String,
        key_wrap: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureReader {
        name: String,
        x25519_secret_hex: String,
        x25519_pubkey_hex: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureRecord {
        name: String,
        label: String,
        plaintext: String,
        encrypted_content: String,
        reader_envelopes: Vec<RecipientKeyEnvelope>,
    }

    fn fixture() -> Fixture {
        serde_json::from_str(FIXTURE).expect("stored-record-vectors.json does not parse")
    }

    fn record<'a>(f: &'a Fixture, label: &str) -> &'a FixtureRecord {
        f.records
            .iter()
            .find(|r| r.label == label)
            .unwrap_or_else(|| panic!("the fixture has no {label} record"))
    }

    /// Load `reader` into this thread's mobile state, as an unlocked device.
    /// The fixture publishes only the reader's X25519 secret; the device's
    /// signing and X-Wing seeds play no part in opening a stored record, so
    /// they are drawn fresh.
    fn load_reader(reader: &FixtureReader) {
        use rand::Rng;
        let secrets = DeviceSecrets {
            signing_seed: rand::rngs::OsRng.gen(),
            encryption_seed: hex::decode(&reader.x25519_secret_hex)
                .unwrap()
                .try_into()
                .expect("a fixture X25519 secret is 32 bytes"),
            kem_seed: rand::rngs::OsRng.gen(),
        };
        let ds = DeviceKeyState::of(&format!("vector-{}", reader.name), &secrets);
        // The fixture's published pubkey must be the one its secret derives.
        assert_eq!(ds.encryption_pubkey_hex, reader.x25519_pubkey_hex);
        let mut guard = lock_state();
        guard.secrets = Some(secrets);
        guard.device_state = Some(ds);
    }

    /// Open one reader's envelope under an explicit AAD pair — the crate-internal
    /// primitive, so a test can show which AADs a record does and does not open under.
    fn open_by_hand(
        rec: &FixtureRecord,
        reader: &FixtureReader,
        key_wrap_aad_hex: &str,
        content_aad_hex: &str,
    ) -> Result<String, CryptoError> {
        let wire = rec
            .reader_envelopes
            .iter()
            .find(|e| e.pubkey == reader.x25519_pubkey_hex)
            .expect("the fixture sealed no envelope to this reader");
        let pt = with_secrets(|secrets, _| {
            crate::encryption::open_multi_reader(
                &rec.encrypted_content,
                std::slice::from_ref(wire),
                &[&reader.x25519_pubkey_hex],
                &hex::encode(secrets.encryption_seed),
                &rec.label,
                &hex::decode(content_aad_hex).unwrap(),
                &hex::decode(key_wrap_aad_hex).unwrap(),
            )
        })?;
        Ok(String::from_utf8(pt.to_vec()).unwrap())
    }

    #[test]
    fn the_fixture_declares_the_stored_record_aad_as_empty() {
        // PROTOCOL.md §2.4/§2.5. The fixture is server output; this pins that
        // the generator still describes it truthfully.
        let f = fixture();
        assert_eq!(f.aad_hex.content, "");
        assert_eq!(f.aad_hex.key_wrap, "");
        for label in [LABEL_MESSAGE, LABEL_CALL_META] {
            let rec = record(&f, label);
            assert_eq!(rec.reader_envelopes.len(), f.readers.len(), "{}", rec.name);
        }
    }

    #[test]
    fn every_reader_opens_server_written_messages_and_call_metadata() {
        let f = fixture();
        for reader in &f.readers {
            load_reader(reader);
            let msg = record(&f, LABEL_MESSAGE);
            assert_eq!(
                mobile_decrypt_message(msg.encrypted_content.clone(), msg.reader_envelopes.clone())
                    .unwrap(),
                msg.plaintext,
                "{} cannot open the server's message",
                reader.name
            );
            let meta = record(&f, LABEL_CALL_META);
            assert_eq!(
                mobile_decrypt_call_metadata(
                    meta.encrypted_content.clone(),
                    meta.reader_envelopes.clone()
                )
                .unwrap(),
                meta.plaintext,
                "{} cannot open the server's call metadata",
                reader.name
            );
            // The hand-built path opens it too — but only under the AAD the
            // fixture declares, which is the server's.
            for rec in [msg, meta] {
                assert_eq!(
                    open_by_hand(rec, reader, &f.aad_hex.key_wrap, &f.aad_hex.content).unwrap(),
                    rec.plaintext
                );
            }
        }
    }

    /// The canonical `label` / `label:key-wrap` AAD is the notes/files/contacts
    /// convention. Applied to a stored record it must not open — this is the
    /// shape every mobile `decryptMessage(envelope:)` had (#1528's derivation
    /// meeting #1393's empty-AAD server).
    #[test]
    fn the_canonical_aad_does_not_open_a_server_written_record() {
        let f = fixture();
        let reader = &f.readers[0];
        load_reader(reader);
        for label in [LABEL_MESSAGE, LABEL_CALL_META] {
            let rec = record(&f, label);
            let wrap = hex::encode(crate::envelope_aad::key_wrap_aad(label));
            let content = hex::encode(crate::envelope_aad::content_aad(label));
            assert!(
                open_by_hand(rec, reader, &wrap, &content).is_err(),
                "{} opened under the canonical AAD — the fixture no longer pins the stored-record format",
                rec.name
            );
            assert!(open_by_hand(rec, reader, &wrap, "").is_err());
            assert!(open_by_hand(rec, reader, "", &content).is_err());
        }
    }

    /// The mobile writer must produce what the server's reader convention —
    /// the one the fixture records — opens. Every reader below also opened
    /// the server's own bytes in the test above, so agreement here is
    /// agreement with the server, not with this crate.
    #[test]
    fn mobile_encrypt_message_writes_the_servers_format() {
        let f = fixture();
        let plaintext = "volunteer: estoy aquí, I'm listening";
        let sealed = mobile_encrypt_message(
            plaintext.into(),
            f.readers
                .iter()
                .map(|r| r.x25519_pubkey_hex.clone())
                .collect(),
        )
        .unwrap();
        let rec = FixtureRecord {
            name: "mobile-sealed".into(),
            label: LABEL_MESSAGE.into(),
            plaintext: plaintext.into(),
            encrypted_content: sealed.encrypted_content.clone(),
            reader_envelopes: sealed.reader_envelopes.clone(),
        };
        for reader in &f.readers {
            load_reader(reader);
            assert_eq!(
                mobile_decrypt_message(rec.encrypted_content.clone(), rec.reader_envelopes.clone())
                    .unwrap(),
                plaintext
            );
            assert_eq!(
                open_by_hand(&rec, reader, &f.aad_hex.key_wrap, &f.aad_hex.content).unwrap(),
                plaintext
            );
            let wrap = hex::encode(crate::envelope_aad::key_wrap_aad(LABEL_MESSAGE));
            let content = hex::encode(crate::envelope_aad::content_aad(LABEL_MESSAGE));
            assert!(open_by_hand(&rec, reader, &wrap, &content).is_err());
        }
        // Wire shape the server writes: hex enc (32 B) and hex ct (48 B).
        for env in &sealed.reader_envelopes {
            assert_eq!(env.enc.len(), 64);
            assert_eq!(env.ct.len(), 96);
        }
    }

    #[test]
    fn mobile_encrypt_message_refuses_an_empty_reader_list() {
        assert!(matches!(
            mobile_encrypt_message("x".into(), vec![]),
            Err(CryptoError::InvalidInput(_))
        ));
    }

    /// What `encryptMessage` on iOS and Android sealed before
    /// `mobile_encrypt_message` existed: the canonical AAD on both layers,
    /// chosen at the call site. The stored-record reader — the one iOS's own
    /// conversation screen, the desktop and the server use — cannot open it.
    #[test]
    fn a_message_sealed_with_the_canonical_aad_is_unreadable_by_the_stored_record_reader() {
        let f = fixture();
        let reader = &f.readers[0];
        load_reader(reader);
        let plaintext = "sealed the pre-fix mobile way";
        let pt_hex = hex::encode(plaintext.as_bytes());
        // The note shape carries the canonical AAD on both layers.
        let out = mobile_content_seal(Shape::NoteKey, pt_hex).unwrap();
        let env = mobile_shape_seal(
            Shape::NoteKey,
            reader.x25519_pubkey_hex.clone(),
            vec![],
            out[1].clone(),
        )
        .unwrap();
        let envelopes = vec![RecipientKeyEnvelope {
            pubkey: reader.x25519_pubkey_hex.clone(),
            enc: env.enc,
            ct: env.ct,
        }];
        assert!(matches!(
            mobile_decrypt_message(out[0].clone(), envelopes),
            Err(CryptoError::DecryptionFailed)
        ));
    }
}

/// The v2 vectors, opened through the mobile FFI surface — what iOS and Android
/// call (`tests/fixtures/v2/`, generated by `crate::vectors`).
#[cfg(test)]
mod v2_vector_tests {
    use super::*;

    fn load(name: &str) -> serde_json::Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/v2")
            .join(name);
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn strings(v: &serde_json::Value) -> Vec<String> {
        serde_json::from_value(v.clone()).unwrap()
    }

    #[test]
    fn every_server_event_vector_opens_or_fails_with_its_code() {
        let f = load("server-event.json");
        mobile_set_server_event_keys(serde_json::from_value(f["heldKeys"].clone()).unwrap())
            .unwrap();
        let open = |v: &serde_json::Value| {
            mobile_open_server_event(
                v["hubId"].as_str().unwrap().into(),
                v["kind"].as_u64().unwrap() as u32,
                v["epoch"].as_u64().unwrap(),
                v["payload"].as_str().unwrap().into(),
            )
        };
        let mut opened = 0;
        for fr in f["frames"].as_array().unwrap() {
            if let Ok(json) = open(fr) {
                assert_eq!(json, fr["plaintext"].as_str().unwrap());
                opened += 1;
            }
        }
        assert_eq!(
            opened, 3,
            "a member of hub A opens hub A's three frames and nothing else"
        );
        for n in f["negatives"].as_array().unwrap() {
            assert_eq!(
                open(n).unwrap_err().code(),
                n["expect"].as_str().unwrap(),
                "{}",
                n["name"]
            );
        }
        mobile_clear_server_event_keys();
    }

    /// The mobile reader opens with the device key, so unlock the vectors'
    /// recipient as this device through the production `mobile_unlock`, from the
    /// PIN blob the vectors carry — exactly what the iOS XCTest does.
    #[test]
    fn every_hpke_wrap_vector_opens_or_fails_with_its_code() {
        let f = load("hpke-wrap.json");
        // The blob is committed at production Argon2id parameters, so a `test-kdf`
        // build derives another KEK and cannot open it (`WrongPin`; the same reason
        // `every_fixture_reader_device_unlocks_to_its_reader` is skipped there).
        // That build installs the recipient from its raw encryption seed instead:
        // every open below reads only that seed. The `mobile_unlock` path itself
        // is proved by the production-parameter runs.
        let pubkey = if cfg!(feature = "test-kdf") {
            let encryption_seed: [u8; 32] = hex::decode(f["recipientSecretHex"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            // The signing and KEM seeds are drawn from a seeded stream under a
            // public label: no vector reads them, and no literal stands in for a key.
            let mut stream = crate::vectors::rng("hpke-wrap test-kdf recipient device");
            let secrets = DeviceSecrets {
                signing_seed: crate::vectors::bytes32(&mut stream),
                encryption_seed,
                kem_seed: crate::vectors::bytes32(&mut stream),
            };
            let state_of = DeviceKeyState::of("v2-vectors", &secrets);
            let mut guard = lock_state();
            guard.device_state = Some(state_of.clone());
            guard.secrets = Some(secrets);
            state_of.encryption_pubkey_hex
        } else {
            let dk = &f["recipientDeviceKeys"];
            let blob: EncryptedDeviceKeys = serde_json::from_value(dk["blob"].clone()).unwrap();
            mobile_unlock(blob, dk["pin"].as_str().unwrap().into())
                .unwrap()
                .encryption_pubkey_hex
        };
        assert_eq!(pubkey, f["recipientPubkeyHex"].as_str().unwrap());
        let shape_of =
            |v: &serde_json::Value| -> Shape { serde_json::from_value(v.clone()).unwrap() };
        for p in f["positives"].as_array().unwrap() {
            let shape = shape_of(&p["shape"]);
            let envelope: HpkeEnvelope = serde_json::from_value(p["envelope"].clone()).unwrap();
            if shape.holds_puk_seed() {
                // A PUK seed never reaches the host (#4041): the generic open
                // refuses it, and the vector opens only inside the crate.
                assert!(
                    mobile_shape_open(shape, strings(&p["aadFields"]), envelope.clone()).is_err(),
                    "{shape:?}"
                );
                let pt = with_secrets(|secrets, _| {
                    shape::open_from(
                        &secrets.encryption_seed,
                        shape,
                        &strings(&p["aadFields"]),
                        &envelope,
                    )
                })
                .unwrap();
                assert_eq!(hex::encode(&*pt), p["plaintextHex"].as_str().unwrap());
                continue;
            }
            let pt = mobile_shape_open(shape, strings(&p["aadFields"]), envelope).unwrap();
            assert_eq!(pt, p["plaintextHex"].as_str().unwrap());
        }
        for n in f["negatives"].as_array().unwrap() {
            let err = mobile_shape_open(
                shape_of(&n["shape"]),
                strings(&n["aadFields"]),
                serde_json::from_value(n["envelope"].clone()).unwrap(),
            )
            .unwrap_err();
            assert_eq!(err.code(), n["expect"].as_str().unwrap(), "{}", n["name"]);
        }
        mobile_lock();
    }

    /// The format-2 vectors through `mobile_v2` — and `mobile_v2_seal_tier` /
    /// `mobile_v2_open_tier` for a tier's content — the entry points Swift and
    /// Kotlin call (#2961; wire spec §6.1): each step's exact answer, or its
    /// closed rejection code. The device is the fixture's, installed as the
    /// unlocked session device.
    #[test]
    fn v2_vectors_open_through_mobile_v2() {
        for name in ["sealed-document", "group-grant", "index-key", "thread-key"] {
            let path = format!(
                "{}/tests/fixtures/v2/{name}.json",
                env!("CARGO_MANIFEST_DIR")
            );
            let f: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
            let seed = |k: &str| -> [u8; 32] {
                hex::decode(f["device"][k].as_str().unwrap())
                    .unwrap()
                    .try_into()
                    .unwrap()
            };
            let secrets = DeviceSecrets {
                signing_seed: seed("signingSeed"),
                encryption_seed: seed("encryptionSeed"),
                kem_seed: seed("kemSeed"),
            };
            {
                let mut guard = lock_state();
                guard.device_state = Some(DeviceKeyState::of("v2-vector", &secrets));
                guard.secrets = Some(secrets);
            }
            let user = f["user"].as_str().unwrap().to_string();
            let steps = f["steps"].as_array().unwrap();
            assert!(steps.len() > 2, "{name} carries its steps");
            for s in steps {
                let mut req = s["request"].as_object().unwrap().clone();
                for v in req.values_mut() {
                    if let Some(chain) = v.as_str().and_then(|x| x.strip_prefix('$')) {
                        *v = f[chain].clone();
                    }
                }
                // A tier's content crosses as bytes (#3247): the step's
                // `plaintextHex` is the byte argument, and an opened tier's
                // bytes are the `{plaintextHex}` answer the vector records.
                let got = match s["op"].as_str().unwrap() {
                    "sealTier" => {
                        let pt = hex::decode(req.remove("plaintextHex").unwrap().as_str().unwrap())
                            .unwrap();
                        mobile_v2_seal_tier(serde_json::Value::Object(req).to_string(), pt)
                    }
                    "openTier" => mobile_v2_open_tier(serde_json::Value::Object(req).to_string())
                        .map(|pt| serde_json::json!({"plaintextHex": hex::encode(pt)}).to_string()),
                    op => {
                        req.insert("op".into(), op.into());
                        mobile_v2(user.clone(), serde_json::Value::Object(req).to_string())
                    }
                };
                match (s.get("expect"), s.get("expectCode")) {
                    (Some(want), None) => {
                        let mut got: serde_json::Value = serde_json::from_str(
                            &got.unwrap_or_else(|e| panic!("{}: {e}", s["name"])),
                        )
                        .unwrap();
                        let mut want = want.clone();
                        for v in [&mut got, &mut want] {
                            if let Some(alerts) = v.get_mut("alerts").and_then(|a| a.as_array_mut())
                            {
                                for a in alerts {
                                    a["detail"] = serde_json::json!("");
                                }
                            }
                        }
                        assert_eq!(got, want, "{name}: {}", s["name"]);
                    }
                    (None, Some(code)) => {
                        let e = got.expect_err(&format!("{name}: {} must fail", s["name"]));
                        assert_eq!(
                            e.code(),
                            code.as_str().unwrap(),
                            "{name}: {}: {e}",
                            s["name"]
                        );
                    }
                    _ => panic!("a step has expect or expectCode"),
                }
            }
            mobile_lock();
        }
    }
}
