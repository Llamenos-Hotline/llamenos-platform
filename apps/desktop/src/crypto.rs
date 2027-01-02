//! Tauri command wrappers around llamenos-core crypto operations (v3 API).
//!
//! All commands use `DeviceKeyState` which holds Ed25519 + X25519 keypairs
//! exclusively in the Rust process. The webview never receives secret key material.
//!
//! On desktop, the webview calls stateful commands via `platform.ts`.
//! Device keys are decrypted once (unlock_with_pin), stored in DeviceKeyState,
//! and zeroized on lock/quit/sleep.
//!
//! Encrypted device key blobs are persisted in the vault of `vault.rs`: an
//! owner-only file in the app data directory, written atomically. The commands
//! here write and read the blob themselves; no command hands it to the webview
//! (#3613). This module holds the in-memory crypto state and counts failed
//! unlocks in a file beside the blob, so a restart does not reset the count.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use llamenos_core::{
    auth, backup, ban_reason, case_record, device_keys, encryption,
    encryption::RecipientKeyEnvelope,
    events::{EventKeyring, ServerEventKey},
    hpke_envelope, kdf_params,
    labels::{LABEL_RECOVERY_SHARE_CONTRIBUTE, LABEL_WS_CHALLENGE},
    puk, recovery_liveness, rng, sas, shamir, shape,
    shape::Shape,
    sigchain,
};
use tauri::Manager;

use crate::vault::{Penalty, TOO_MANY_ATTEMPTS, Vault, penalty_for};

#[cfg(test)]
use rand::Rng;

fn err_str(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A crate error as `"{code}: {message}"`, so the webview (and a negative
/// vector) can branch on the closed rejection code (spec §6.1).
fn crypto_err(e: llamenos_core::CryptoError) -> String {
    format!("{}: {e}", e.code())
}

// ── Random sources: randomness is the value's ONLY initialisation ────
//
// A nonce, salt or key must never be born as a literal. The
// zero-init-then-fill idiom (`let mut b = [0u8; N]; fill_bytes(&mut b)`)
// compiles fine with the fill dropped, reordered or misplaced — and under
// AES-GCM a fixed nonce with a fixed key destroys both confidentiality and
// integrity, so the failure mode that idiom invites is the most severe one
// available, reached by an edit that looks harmless. Returning the value from
// the RNG makes a missing fill UNREPRESENTABLE rather than merely wrong, and
// leaves no constant for a reader or a static analyser (CodeQL
// `rust/hard-coded-cryptographic-value`) to have to rule out. (#1718, #1726)
//
// The shell has no generator of its own: every value comes from the crate's
// `rng::array`, which fills uninitialised memory, so no `[0u8; N]` is ever a
// random value's first state (#4091). The OS RNG can refuse (a sandbox that
// closes `/dev/urandom`, an early-boot kernel); that is an `Err` the IPC
// caller receives, never a panic that takes the app down (#4082). `rand`'s
// `r#gen()` panics on that failure, so it is not used for a nonce, salt, key
// or seed.
//
// This does NOT apply to `[0u8; N]` buffers an API writes into with no
// returning form — HKDF/Argon2 output buffers, recovered-seed destinations.
// Those are sinks, not sources, and stay as they are.

/// A fresh random 12-byte AES-GCM nonce (tests).
#[cfg(test)]
fn random_nonce() -> [u8; 12] {
    rng::array().unwrap()
}

/// A fresh random 32-byte KDF salt (tests).
#[cfg(test)]
fn random_salt() -> [u8; 32] {
    rng::array().unwrap()
}

/// A fresh random 32-byte key or seed (tests).
#[cfg(test)]
fn random_key() -> [u8; 32] {
    rng::array().unwrap()
}

/// Acquire a mutex lock, converting a poisoned-mutex error to a descriptive String.
/// Mutex poisoning can only occur if another thread panicked while holding the lock.
/// Returning an error here allows Tauri commands to surface the failure to the caller
/// instead of crashing the process via panic.
fn lock_mutex<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>, String> {
    mutex
        .lock()
        .map_err(|_| "Internal error: state lock poisoned".to_string())
}

// ── Shape allow-list for the webview HPKE-open command ────────────────
//
// `shape_open_from_state` unwraps with the device X25519 key and hands the
// plaintext to the webview. Left open to every shape it would be an unwrap
// oracle: webview JS could open the hub-key envelope or the PUK seed envelope
// and walk away with a long-lived secret that otherwise never leaves Rust. So
// the shape is checked HERE, in Rust, against the closed set whose plaintext the
// webview legitimately needs. Everything else — hub key, PUK seed, recovery
// shares, provisioning, audit keys — has a dedicated Rust-only command and is
// refused.
//
// The webview names a shape (a closed enum), never a label or an AAD: the crate
// maps the shape to both (spec D1, `llamenos_core::shape`).

/// Shapes whose plaintext the webview may receive:
/// - a PER-ITEM content key (one note, message, call record, file's content or
///   metadata, or contact tier), which the webview needs to run the AES-GCM
///   content layer over bytes it already holds — it unlocks exactly one record
///   (#3003 for files);
/// - a platform role's own name or description, sealed by an admin to their own
///   device, which the UI renders.
const WEBVIEW_OPENABLE_SHAPES: &[Shape] = &[
    Shape::NoteKey,
    Shape::MessageKey,
    Shape::CallMetaKey,
    Shape::FileKey,
    Shape::FileMetadataKey,
    Shape::ContactProfileKey,
    Shape::ContactIdKey,
    Shape::PlatformRoleName,
    Shape::PlatformRoleDescription,
];

fn require_webview_openable(shape: Shape) -> Result<(), String> {
    if WEBVIEW_OPENABLE_SHAPES.contains(&shape) {
        Ok(())
    } else {
        Err(format!(
            "shape_open_from_state: {shape:?} is not openable from the webview"
        ))
    }
}

// ── CryptoState — device key secrets live ONLY here, never in the webview ──

/// Holds the decrypted device key secrets in Rust memory. Zeroized on lock/quit.
pub struct CryptoState {
    /// Device secrets (Ed25519 signing seed + X25519 encryption seed), or None if locked.
    secrets: Mutex<Option<device_keys::DeviceSecrets>>,
    /// Device key state (public info: device_id, signing pubkey, encryption pubkey).
    device_state: Mutex<Option<device_keys::DeviceKeyState>>,
    /// Relay-event keys, per `(hub, epoch)` (spec D9, #2999) — the keys
    /// `GET /api/auth/me` hands out for this user's hubs. Opened only in Rust.
    event_keys: Mutex<EventKeyring>,
    /// Recovery group key — reconstructed from Shamir shares, held temporarily for decryption.
    /// Zeroized after use (set to None after recovery_group_load_puk_seed).
    recovery_group_key: Mutex<Option<zeroize::Zeroizing<Vec<u8>>>>,
    /// Ephemeral X25519 secret for device provisioning (new device side).
    /// Generated by provision_create_session, consumed by provision_decrypt_and_import.
    provisioning_ephemeral: Mutex<Option<[u8; 32]>>,
    /// PUK (Per-User Key) seed — stored in Rust to avoid exposing it to JavaScript.
    /// Set by puk_create_from_state, puk_unwrap_seed_from_state or
    /// recovery_group_load_puk_seed, consumed by puk_rotate_from_state. Held as
    /// `Zeroizing` and never copied out of the slot: it is zeroized when it is
    /// replaced, taken or the state locks (#4041).
    puk_seed: Mutex<Option<zeroize::Zeroizing<[u8; 32]>>>,
    /// Format-2 group epoch and thread-key secrets, per hub, with each hub's
    /// verified chain (#2961). Every hub the user belongs to, never only the
    /// one on screen (the multi-hub axiom). Cleared on lock; never reaches JS.
    keyring: Mutex<llamenos_core::group_keys::Keyring>,
    /// The v2 file sessions in flight (#3245), by handle: each holds a content
    /// key, so [`CryptoState::lock`] drops them all. Handles are random and
    /// belong to one unlock; the webview carries only the handle and the bytes.
    file_sessions: Mutex<HashMap<String, FileSession>>,
}

/// One v2 file being uploaded, downloaded or verified.
enum FileSession {
    Upload(llamenos_core::file_client::UploadSession),
    Download(llamenos_core::file_client::OpenSession),
    Verify(llamenos_core::file_client::VerifySession),
}

impl CryptoState {
    pub fn new() -> Self {
        Self {
            secrets: Mutex::new(None),
            device_state: Mutex::new(None),
            event_keys: Mutex::new(EventKeyring::default()),
            recovery_group_key: Mutex::new(None),
            provisioning_ephemeral: Mutex::new(None),
            puk_seed: Mutex::new(None),
            keyring: Mutex::new(llamenos_core::group_keys::Keyring::new()),
            file_sessions: Mutex::new(HashMap::new()),
        }
    }

    /// Whether device secrets are loaded. A poisoned mutex reads as locked.
    pub fn is_unlocked(&self) -> bool {
        self.secrets.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    /// Replace the relay-event keyring. Refused while locked: locking empties
    /// it, and a list fetched before or after the lock must not refill it. The
    /// secrets mutex is held across the write so `lock()` cannot fall between.
    fn hold_event_keys(&self, keys: &[ServerEventKey]) -> Result<(), String> {
        let secrets = lock_mutex(&self.secrets)?;
        if secrets.is_none() {
            return Err(locked_err());
        }
        *lock_mutex(&self.event_keys)? = EventKeyring::from_keys(keys).map_err(err_str)?;
        Ok(())
    }

    /// Zeroize secrets and lock.
    /// Uses `unwrap_or_else(|e| e.into_inner())` to recover from poisoned mutexes so that
    /// zeroization succeeds even if another thread panicked while holding a lock.
    pub fn lock(&self) {
        // DeviceSecrets implements Zeroize on drop
        *self.secrets.lock().unwrap_or_else(|e| e.into_inner()) = None;
        *self.device_state.lock().unwrap_or_else(|e| e.into_inner()) = None;
        *self.event_keys.lock().unwrap_or_else(|e| e.into_inner()) = EventKeyring::default();
        self.keyring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        *self
            .recovery_group_key
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        *self
            .provisioning_ephemeral
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        *self.puk_seed.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.file_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    fn with_secrets<T>(
        &self,
        f: impl FnOnce(&device_keys::DeviceSecrets) -> Result<T, String>,
    ) -> Result<T, String> {
        let guard = lock_mutex(&self.secrets)?;
        let secrets = guard
            .as_ref()
            .ok_or_else(|| "Device key is locked. Enter PIN to unlock.".to_string())?;
        f(secrets)
    }

    fn get_device_state(&self) -> Result<device_keys::DeviceKeyState, String> {
        lock_mutex(&self.device_state)?
            .clone()
            .ok_or_else(|| "Device key is locked. Enter PIN to unlock.".into())
    }

    /// Body of [`generate_backup_from_state`], without Tauri state.
    fn backup_json(&self, pin: &str, recovery_key: &str) -> Result<String, String> {
        let file = self.with_secrets(|secrets| {
            backup::create_backup(secrets, pin, recovery_key, unix_now_seconds()).map_err(err_str)
        })?;
        serde_json::to_string(&file).map_err(err_str)
    }

    /// Load a device's secrets and public state, returning the state.
    fn load(
        &self,
        secrets: device_keys::DeviceSecrets,
        device_state: device_keys::DeviceKeyState,
    ) -> Result<device_keys::DeviceKeyState, String> {
        *lock_mutex(&self.secrets)? = Some(secrets);
        *lock_mutex(&self.device_state)? = Some(device_state.clone());
        Ok(device_state)
    }

    /// Adopt a device key this process just produced: its encrypted blob goes
    /// into the vault, and only then are the secrets loaded. The blob stays in
    /// Rust (#3613); the webview gets the public state.
    fn adopt(
        &self,
        vault: &Vault,
        secrets: device_keys::DeviceSecrets,
        blob: device_keys::EncryptedDeviceKeys,
    ) -> Result<device_keys::DeviceKeyState, String> {
        vault.store_device_keys(
            serde_json::to_value(&blob).map_err(err_str)?,
            &blob.state.signing_pubkey_hex,
            unix_now_millis(),
        )?;
        self.load(secrets, blob.state)
    }

    /// Body of [`device_generate_and_load`], without Tauri state.
    fn generate(
        &self,
        vault: &Vault,
        pin: &str,
        device_id: &str,
    ) -> Result<device_keys::DeviceKeyState, String> {
        let blob = device_keys::generate_device_keys(device_id, pin).map_err(err_str)?;
        let secrets = device_keys::unlock_device_keys(&blob, pin).map_err(err_str)?;
        self.adopt(vault, secrets, blob)
    }

    /// Body of [`device_generate_ephemeral`], without Tauri state.
    fn generate_ephemeral(&self, device_id: &str) -> Result<device_keys::DeviceKeyState, String> {
        let secrets = device_keys::DeviceSecrets::generate().map_err(crypto_err)?;
        let device_state = device_keys::DeviceKeyState::of(device_id, &secrets);
        self.load(secrets, device_state)
    }

    /// Body of [`device_import_and_load`], without Tauri state.
    fn import(
        &self,
        vault: &Vault,
        signing_secret_hex: &str,
        pin: &str,
        device_id: &str,
    ) -> Result<device_keys::DeviceKeyState, String> {
        let signing_seed_bytes = hex::decode(signing_secret_hex).map_err(err_str)?;
        if signing_seed_bytes.len() != 32 {
            return Err(format!(
                "Signing seed must be 32 bytes, got {}",
                signing_seed_bytes.len()
            ));
        }
        let mut signing_seed = [0u8; 32];
        signing_seed.copy_from_slice(&signing_seed_bytes);

        // The X25519 seed is derived from the signing seed (an imported single-seed
        // identity has no other); the device's own X-Wing seed is drawn here, once,
        // as the device is created — unlocking never redraws it.
        let secrets = device_keys::DeviceSecrets::imported_from_signing_seed(&signing_seed);
        zeroize::Zeroize::zeroize(&mut signing_seed);
        let secrets = secrets.map_err(err_str)?;

        let device_state = device_keys::DeviceKeyState::of(device_id, &secrets);
        // Encrypt the imported seeds with PIN (Argon2id + AES-256-GCM)
        let blob = device_keys::encrypt_device_secrets(&secrets, pin, &device_state)
            .map_err(crypto_err)?;
        self.adopt(vault, secrets, blob)
    }

    /// Body of [`restore_backup_and_load`], without Tauri state. A backup
    /// without the X-Wing seed is refused by `open_backup` as
    /// `backup_missing_xwing_seed` (#3053) and loads nothing.
    fn restore_backup(
        &self,
        vault: &Vault,
        backup_json: &str,
        credential: backup::BackupCredential<'_>,
        new_pin: &str,
        device_id: &str,
    ) -> Result<device_keys::DeviceKeyState, String> {
        let file: backup::BackupFile = serde_json::from_str(backup_json).map_err(err_str)?;
        let secrets = backup::open_backup(&file, credential).map_err(crypto_err)?;
        // All three seeds, so the restored X-Wing key is the one the chain names.
        let device_state = device_keys::DeviceKeyState::of(device_id, &secrets);

        let blob = device_keys::encrypt_device_secrets(&secrets, new_pin, &device_state)
            .map_err(crypto_err)?;
        self.adopt(vault, secrets, blob)
    }

    /// Body of [`user_init_payload_from_state`], without Tauri state.
    fn user_init_payload(&self) -> Result<String, String> {
        let ds = self.get_device_state()?;
        self.with_secrets(|secrets| {
            sigchain::user_init_payload(secrets, &ds.device_id).map_err(crypto_err)
        })
    }

    /// Open an envelope of `shape` with this device's X25519 secret (any shape —
    /// Rust-internal; the webview reaches this only through
    /// [`Self::shape_open_for_webview`]).
    fn shape_open(
        &self,
        shape: Shape,
        aad_fields: &[String],
        envelope: &hpke_envelope::HpkeEnvelope,
    ) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
        self.with_secrets(|s| {
            shape::open_from(&s.encryption_seed, shape, aad_fields, envelope).map_err(crypto_err)
        })
    }

    /// Open an envelope of a webview-openable `shape` and return the plaintext as
    /// hex — the inner half of `shape_open_from_state`, callable without a Tauri
    /// runtime so the conformance tests open vectors through the exact production
    /// call.
    fn shape_open_for_webview(
        &self,
        shape: Shape,
        aad_fields: &[String],
        envelope: &hpke_envelope::HpkeEnvelope,
    ) -> Result<String, String> {
        require_webview_openable(shape)?;
        Ok(hex::encode(&*self.shape_open(shape, aad_fields, envelope)?))
    }

    /// Open the PUK seed sealed to the recovery group with the reconstructed
    /// recovery group key and load it as this state's PUK seed — the inner half
    /// of `recovery_group_load_puk_seed`. The key is taken out of state first,
    /// so it is one-shot whether or not the envelope opens; the seed goes from
    /// HPKE straight into the `Zeroizing` slot and is never returned (#4041).
    fn load_recovery_puk_seed(&self, envelope_json: &str) -> Result<(), String> {
        let key = lock_mutex(&self.recovery_group_key)?
            .take()
            .ok_or_else(|| {
                "No recovery group key loaded. Reconstruct from shares first.".to_string()
            })?;
        let secret = zeroize::Zeroizing::new(
            <[u8; 32]>::try_from(key.as_slice())
                .map_err(|_| "Recovery group key must be 32 bytes".to_string())?,
        );
        drop(key);
        let envelope: hpke_envelope::HpkeEnvelope =
            serde_json::from_str(envelope_json).map_err(err_str)?;
        let seed = shape::open_key_from(&secret, Shape::RecoveryPukSeed, &[], &envelope)
            .map_err(crypto_err)?;
        *lock_mutex(&self.puk_seed)? = Some(seed);
        Ok(())
    }

    /// Open a relay frame with the event key held for its hub and epoch — the
    /// inner half of `open_server_event`.
    fn open_server_event_json(
        &self,
        hub_id: &str,
        kind: u32,
        epoch: u64,
        payload_hex: &str,
    ) -> Result<String, String> {
        lock_mutex(&self.event_keys)?
            .open(hub_id, kind, epoch, payload_hex)
            .map_err(crypto_err)
    }

    /// Seal device-local data (a draft, the offline write queue) under a key
    /// derived from this device's own X25519 seed — the inner half of
    /// `seal_device_local_from_state`. Needs no hub key: per-device data must
    /// stay sealable and readable whether or not any hub key is loaded.
    fn seal_device_local_hex(&self, plaintext: &str, purpose: &str) -> Result<String, String> {
        self.with_secrets(|s| {
            encryption::seal_device_local(plaintext.as_bytes(), purpose, &s.encryption_seed)
                .map(hex::encode)
                .map_err(err_str)
        })
    }

    /// Open data sealed by [`Self::seal_device_local_hex`] — the inner half of
    /// `open_device_local_from_state`.
    fn open_device_local_hex(&self, ciphertext_hex: &str, purpose: &str) -> Result<String, String> {
        let packed = hex::decode(ciphertext_hex).map_err(err_str)?;
        let plaintext = self.with_secrets(|s| {
            encryption::open_device_local(&packed, purpose, &s.encryption_seed).map_err(err_str)
        })?;
        String::from_utf8(plaintext.to_vec())
            .map_err(|e| format!("Invalid UTF-8 in device-local plaintext: {e}"))
    }

    /// Seal a case ciphertext as this device — the inner half of
    /// `seal_case_from_state`, callable without a Tauri runtime so the
    /// conformance tests run the exact production call.
    fn seal_case(
        &self,
        purpose: case_record::CasePurpose,
        plaintext: &str,
        reader_pubkeys: &[String],
    ) -> Result<case_record::EncryptedCaseCiphertext, String> {
        let ds = self.get_device_state()?;
        case_record::seal_as_device(purpose, &ds, plaintext, reader_pubkeys).map_err(err_str)
    }

    /// Open a case ciphertext as this device — the inner half of
    /// `open_case_from_state`.
    fn open_case(
        &self,
        purpose: case_record::CasePurpose,
        encrypted_content: &str,
        envelopes: &[RecipientKeyEnvelope],
    ) -> Result<String, String> {
        let ds = self.get_device_state()?;
        self.with_secrets(|secrets| {
            case_record::open_as_device(purpose, secrets, &ds, encrypted_content, envelopes)
                .map_err(err_str)
        })
    }

    /// Seal a hub ban's reason as this device — the inner half of
    /// `seal_ban_reason_from_state`, callable without a Tauri runtime.
    fn seal_ban_reason(
        &self,
        plaintext: &str,
        reader_pubkeys: &[String],
    ) -> Result<ban_reason::EncryptedBanReason, String> {
        let ds = self.get_device_state()?;
        ban_reason::seal_as_device(&ds, plaintext, reader_pubkeys).map_err(err_str)
    }

    /// Open a hub ban's reason as this device — the inner half of
    /// `open_ban_reason_from_state`.
    fn open_ban_reason(
        &self,
        encrypted_content: &str,
        envelopes: &[RecipientKeyEnvelope],
    ) -> Result<String, String> {
        let ds = self.get_device_state()?;
        self.with_secrets(|secrets| {
            ban_reason::open_as_device(secrets, &ds, encrypted_content, envelopes).map_err(err_str)
        })
    }

    /// Sign `message` with the device signing key — private: the only callers are
    /// the purpose-bound commands below, which build the message themselves.
    fn sign_hex(&self, message: &str) -> Result<String, String> {
        self.with_secrets(|secrets| {
            Ok(hex::encode(device_keys::sign_bytes(
                secrets,
                message.as_bytes(),
            )))
        })
    }

    /// Signature over the relay WebSocket auth challenge (see
    /// `sign_ws_challenge_from_state`).
    fn ws_challenge_signature(&self, nonce: &str, ts: u64) -> Result<String, String> {
        let ds = self.get_device_state()?;
        self.sign_hex(&format!(
            "{LABEL_WS_CHALLENGE}:{}:{nonce}:{ts}",
            ds.signing_pubkey_hex
        ))
    }

    /// Nonce-bearing auth token (serialized JSON, the `Bearer` payload) signed by
    /// the device key in state.
    pub(crate) fn auth_token_json(
        &self,
        timestamp: u64,
        method: &str,
        path: &str,
    ) -> Result<String, String> {
        self.with_secrets(|secrets| {
            let token =
                auth::create_auth_token(secrets, timestamp, method, path).map_err(err_str)?;
            serde_json::to_string(&token).map_err(err_str)
        })
    }

    /// Body of `recovery_share_contribute_from_state`, without Tauri state.
    ///
    /// `session` is the server's own record of the recovery session, fetched by
    /// Rust (see `net::fetch_json`) — the recipient key and session id come from
    /// it, never from the caller.
    fn recovery_share_contribution(
        &self,
        envelope: &hpke_envelope::HpkeEnvelope,
        commitment_hex: String,
        session: &RecoverySession,
    ) -> Result<serde_json::Value, String> {
        session.ensure_contributable()?;
        let ds = self.get_device_state()?;
        let share = self.shape_open(Shape::RecoveryGroupShare, &[], envelope)?;
        let Some((&x, y)) = share.split_first() else {
            return Err("Decrypted share is empty".into());
        };
        if !shamir_verify(x, hex::encode(y), commitment_hex)? {
            return Err("Share does not match its commitment".into());
        }

        let session_id = &session.session_id;
        let sealed = shape::seal_to(
            &session.new_device_pubkey,
            Shape::RecoveryShareContribution,
            &[session_id.clone(), ds.signing_pubkey_hex.clone()],
            &share,
        )
        .map_err(err_str)?;
        let encrypted_share = serde_json::to_string(&sealed).map_err(err_str)?;
        let signature = self.sign_hex(&format!(
            "{LABEL_RECOVERY_SHARE_CONTRIBUTE}:{session_id}:{encrypted_share}"
        ))?;

        Ok(serde_json::json!({
            "encryptedShare": encrypted_share,
            "signature": signature,
        }))
    }

    /// Body of `recovery_share_liveness_proof_from_state`, without Tauri state.
    ///
    /// Opens this device's share envelope, derives the share's liveness key and
    /// signs (hub, this device's signing pubkey, challenge) with it (#2782). The
    /// holder identity is this device's own signing key — the same pubkey the
    /// server authenticates the submission as — never an argument.
    fn recovery_share_liveness_proof(
        &self,
        envelope: &hpke_envelope::HpkeEnvelope,
        hub_id: &str,
        challenge_hex: &str,
    ) -> Result<String, String> {
        let challenge: [u8; recovery_liveness::LIVENESS_CHALLENGE_LEN] = hex::decode(challenge_hex)
            .map_err(err_str)?
            .as_slice()
            .try_into()
            .map_err(|_| "Liveness challenge must be 32 bytes".to_string())?;
        let ds = self.get_device_state()?;
        let plaintext = self.shape_open(Shape::RecoveryGroupShare, &[], envelope)?;
        let Some((&x, y)) = plaintext.split_first() else {
            return Err("Decrypted share is empty".into());
        };
        let share = shamir::Share { x, y: y.to_vec() };
        let sig = recovery_liveness::sign_liveness_proof(
            &share,
            hub_id,
            &ds.signing_pubkey_hex,
            &challenge,
        )
        .map_err(err_str)?;
        Ok(hex::encode(sig))
    }

    #[cfg(test)]
    fn load_secrets_for_test(
        &self,
        secrets: device_keys::DeviceSecrets,
        device_state: device_keys::DeviceKeyState,
    ) {
        *self.secrets.lock().unwrap() = Some(secrets);
        *self.device_state.lock().unwrap() = Some(device_state);
    }
}

// ── Stateful commands (device secrets stay in Rust) ──────────────────

/// Generate a new device keypair, store it encrypted under the PIN, and load it
/// into CryptoState. Returns the public device state only.
#[tauri::command]
pub fn device_generate_and_load(
    state: tauri::State<'_, CryptoState>,
    vault: tauri::State<'_, Vault>,
    pin: String,
    device_id: String,
) -> Result<device_keys::DeviceKeyState, String> {
    state.generate(&vault, &pin, &device_id)
}

/// Load a new device keypair into CryptoState without storing it: account
/// recovery needs one to receive shares, and the stored key stays as it is.
#[tauri::command]
pub fn device_generate_ephemeral(
    state: tauri::State<'_, CryptoState>,
    device_id: String,
) -> Result<device_keys::DeviceKeyState, String> {
    state.generate_ephemeral(&device_id)
}

/// Decrypt the stored device keys with the passphrase, load into CryptoState.
/// Returns only the device state (public keys) — secrets NEVER leave the Rust process.
///
/// The stored blob is Rust's alone (#3613): the commands that produce a device
/// key write it ([`CryptoState::adopt`]), this command reads it, and no command
/// returns it (`secure_store_*` refuse its name). So every guess at the stored
/// key's passphrase is made here, under the counter below. The webview can
/// replace the key or wipe the vault; both destroy the stored blob, and neither
/// yields a guess at it. Unlocking only reads the device's X-Wing seed; it is never redrawn (spec
/// 2026-11-25-v2-device-linking-and-recovery §5 as revised 2026-11-26).
///
/// The failed-attempt counter lives in a file beside the vault
/// ([`Vault::begin_attempt`]), so restarting the app does not reset it (#2145).
/// It is advanced BEFORE the passphrase is checked and cleared only by a
/// success: killing the process between the guess and its verdict still costs
/// the attempt.
///
/// Lockout schedule ([`penalty_for`]):
///   1-4 failures: no lockout
///   5-6 failures: 30s lockout
///   7-8 failures: 2min lockout
///   9 failures: 10min lockout
///   10 failures: the vault and the counter are deleted
#[tauri::command]
pub fn unlock_with_pin(
    state: tauri::State<'_, CryptoState>,
    vault: tauri::State<'_, Vault>,
    pin: String,
) -> Result<serde_json::Value, String> {
    state.unlock(&vault, &pin, unix_now_millis())
}

impl CryptoState {
    /// Body of [`unlock_with_pin`], without Tauri state.
    fn unlock(&self, vault: &Vault, pin: &str, now_ms: u64) -> Result<serde_json::Value, String> {
        let data: device_keys::EncryptedDeviceKeys = match vault.device_keys()? {
            Some(record) => serde_json::from_value(record)
                .map_err(|e| format!("The stored device key is unreadable: {e}"))?,
            None => return Err("No device key is stored".to_string()),
        };
        // Before the attempt is counted: a KDF that cannot start its lane
        // threads checked no PIN, so it must not move the count toward the wipe.
        kdf_params::start_lane_pool().map_err(|e| e.to_string())?;
        let failed = vault.begin_attempt(now_ms)?;

        match device_keys::unlock_device_keys(&data, pin) {
            Ok(secrets) => {
                vault.clear_lockout()?;
                let device_state = self.load(secrets, data.state)?;
                serde_json::to_value(&device_state).map_err(err_str)
            }
            Err(_) => match penalty_for(failed) {
                Penalty::Wipe => {
                    self.lock();
                    vault
                        .wipe()
                        .map_err(|e| format!("Keys could not be wiped: {e}"))?;
                    Err(TOO_MANY_ATTEMPTS.to_string())
                }
                Penalty::Wait(ms) => {
                    if ms > 0 {
                        vault.lock_until(now_ms + ms)?;
                    }
                    Err("Wrong PIN".to_string())
                }
            },
        }
    }
}

/// End the device's session: zeroize the device secrets AND tear down in-app
/// audio. A locked or wiped desktop must not keep a SIP registration answering
/// on the volunteer's identity (#1770, spec §5.3): the core unregisters and
/// drops the SIP password and TURN credential; the phone leg still rings.
///
/// Every path that ends the session calls THIS, never `CryptoState::lock` and
/// `VoiceState::release` separately — two calls to remember is how `wipe_keys`
/// once skipped the second. The crypto state locks first, so an answer racing
/// the teardown already sees a locked device. Returns whether a running voice
/// core was told to unregister.
pub(crate) fn end_session(crypto: &CryptoState, voice: &crate::voice::VoiceState) -> bool {
    crypto.lock();
    voice.release()
}

/// The refusal for an action that acts as the volunteer, on a device whose
/// secrets are gone (locked, wiped, or never unlocked).
#[cfg_attr(not(feature = "voice"), allow(dead_code))] // its caller, `voice_answer`, is built only with in-app audio
pub(crate) fn require_unlocked(crypto: &CryptoState) -> Result<(), String> {
    if crypto.is_unlocked() {
        Ok(())
    } else {
        Err("device is locked".to_string())
    }
}

/// Lock the crypto state — zeroizes device secrets and tears down in-app audio
/// with them ([`end_session`]).
#[tauri::command]
pub fn lock_crypto(app: tauri::AppHandle, state: tauri::State<'_, CryptoState>) {
    if end_session(&state, &app.state::<crate::voice::VoiceState>()) {
        crate::voice::announce_unregistered(&app);
    }
}

/// Check if the crypto state is unlocked.
#[tauri::command]
pub fn is_crypto_unlocked(state: tauri::State<'_, CryptoState>) -> bool {
    state.is_unlocked()
}

/// Get the device public keys from CryptoState (no secret key exposure).
#[tauri::command]
pub fn get_device_pubkeys(
    state: tauri::State<'_, CryptoState>,
) -> Result<serde_json::Value, String> {
    let ds = state.get_device_state()?;
    serde_json::to_value(&ds).map_err(err_str)
}

// ── Auth tokens (Ed25519) ───────────────────────────────────────────

/// Create an Ed25519 auth token using the device signing key in CryptoState.
///
/// Always nonce-bearing: the nonce is generated inside Rust and signed into the
/// message, so the caller MUST forward the `nonce` field it gets back (the
/// server rebuilds the same message to verify). There is deliberately no nonce
/// parameter — a caller can neither supply one nor ask for it to be omitted.
#[tauri::command]
pub fn create_auth_token_from_state(
    state: tauri::State<'_, CryptoState>,
    timestamp: u64,
    method: String,
    path: String,
) -> Result<String, String> {
    state.auth_token_json(timestamp, &method, &path)
}

/// Create an Ed25519 auth token with NO nonce, for routes whose wire schema has
/// no `nonce` field — today only `POST /api/invites/redeem` (#1389).
///
/// The message is signed under `LABEL_DEVICE_AUTH_NO_NONCE`, a separate domain
/// the server accepts only on routes that opt in. Use
/// `create_auth_token_from_state` everywhere else.
#[tauri::command]
pub fn create_nonceless_auth_token_from_state(
    state: tauri::State<'_, CryptoState>,
    timestamp: u64,
    method: String,
    path: String,
) -> Result<String, String> {
    state.with_secrets(|secrets| {
        let token = auth::create_auth_token_without_nonce(secrets, timestamp, &method, &path)
            .map_err(err_str)?;
        serde_json::to_string(&token).map_err(err_str)
    })
}

// ── Ed25519 signing/verification ────────────────────────────────────
//
// There is deliberately NO command that signs caller-supplied bytes: that would
// be the device key exported as an oracle. Every signature the webview can ask
// for is purpose-bound — Rust builds the message from a fixed domain label plus
// typed fields, so the signature is only ever valid in that one context.

/// Sign the relay WebSocket auth challenge with the device's Ed25519 key.
///
/// The signed message is `{LABEL_WS_CHALLENGE}:{signing pubkey}:{nonce}:{ts}` —
/// the exact string `apps/worker/routes/ws.ts` rebuilds to verify. The pubkey is
/// read from CryptoState, not from the caller, so JS cannot have the device
/// vouch for another identity.
#[tauri::command]
pub fn sign_ws_challenge_from_state(
    state: tauri::State<'_, CryptoState>,
    nonce: String,
    ts: u64,
) -> Result<String, String> {
    state.ws_challenge_signature(&nonce, ts)
}

/// Verify an Ed25519 signature (stateless — no secrets needed).
#[tauri::command]
pub fn ed25519_verify(
    message_hex: String,
    signature_hex: String,
    pubkey_hex: String,
) -> Result<bool, String> {
    let message = hex::decode(&message_hex).map_err(err_str)?;
    let signature = hex::decode(&signature_hex).map_err(err_str)?;
    device_keys::verify_signature(&message, &signature, &pubkey_hex).map_err(err_str)
}

// ── HPKE envelopes, by shape (spec D1) ──────────────────────────────

/// Seal `plaintext_hex` as `shape` to a recipient's X25519 pubkey (stateless).
/// The crate maps the shape to its label and AAD; the webview names neither.
/// `aad_fields` are the per-record values the shape binds (most bind none).
#[tauri::command]
pub fn shape_seal(
    shape: Shape,
    recipient_pubkey_hex: String,
    aad_fields: Vec<String>,
    plaintext_hex: String,
) -> Result<hpke_envelope::HpkeEnvelope, String> {
    let plaintext = zeroize::Zeroizing::new(
        hpke_envelope::decode_hex_min("plaintext", &plaintext_hex, 0).map_err(err_str)?,
    );
    shape::seal_to(&recipient_pubkey_hex, shape, &aad_fields, &plaintext).map_err(err_str)
}

/// Open an envelope of `shape` with the device's X25519 key from CryptoState.
/// Only the shapes in [`WEBVIEW_OPENABLE_SHAPES`] are openable; the plaintext is
/// returned as hex.
#[tauri::command]
pub fn shape_open_from_state(
    state: tauri::State<'_, CryptoState>,
    shape: Shape,
    aad_fields: Vec<String>,
    envelope: hpke_envelope::HpkeEnvelope,
) -> Result<String, String> {
    state.shape_open_for_webview(shape, &aad_fields, &envelope)
}

/// The content-layer AAD of `shape`, hex. The webview runs AES-GCM over item
/// bytes with WebCrypto (files are too large to round-trip through IPC as hex,
/// #3003) and takes the AAD from here — it never builds one.
#[tauri::command]
pub fn shape_content_aad(shape: Shape) -> Result<String, String> {
    shape::content_aad_of(shape)
        .map(hex::encode)
        .map_err(err_str)
}

// ── Case records + case comments, sealed per purpose (#2499) ────────

/// Seal a case record's summary or fields, or a case comment, as this device
/// for this device plus `reader_pubkeys` (X25519, hex).
///
/// `purpose` is `"summary"`, `"fields"` or `"comment"`. There is no label and
/// no AAD argument: `llamenos_core::case_record` derives both, the same code
/// iOS, Android and the server run. The desktop used to compose this in the
/// webview from `hpke_seal_key` + AES-GCM under `LABEL_MESSAGE` with no AAD,
/// which no other platform opened (#2499). Neither the device key nor the
/// content key crosses into the webview.
#[tauri::command]
pub fn seal_case_from_state(
    state: tauri::State<'_, CryptoState>,
    purpose: case_record::CasePurpose,
    plaintext: String,
    reader_pubkeys: Vec<String>,
) -> Result<case_record::EncryptedCaseCiphertext, String> {
    state.seal_case(purpose, &plaintext, &reader_pubkeys)
}

/// Open a case ciphertext as this device. Takes all of its envelopes; Rust
/// picks the one addressed to this device's X25519 key.
#[tauri::command]
pub fn open_case_from_state(
    state: tauri::State<'_, CryptoState>,
    purpose: case_record::CasePurpose,
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, String> {
    state.open_case(purpose, &encrypted_content, &envelopes)
}

// ── A hub ban's free-text reason, sealed (#2191) ────────────────────

/// Seal a hub ban's reason as this device for this device plus `reader_pubkeys`
/// (X25519, hex) — the hub's admin reader set. No label and no AAD argument:
/// `llamenos_core::ban_reason` fixes both, the same code iOS and Android run.
/// Neither the device key nor the content key crosses into the webview.
#[tauri::command]
pub fn seal_ban_reason_from_state(
    state: tauri::State<'_, CryptoState>,
    plaintext: String,
    reader_pubkeys: Vec<String>,
) -> Result<ban_reason::EncryptedBanReason, String> {
    state.seal_ban_reason(&plaintext, &reader_pubkeys)
}

/// Open a hub ban's reason as this device. Takes all of its envelopes; Rust
/// picks the one addressed to this device's X25519 key.
#[tauri::command]
pub fn open_ban_reason_from_state(
    state: tauri::State<'_, CryptoState>,
    encrypted_content: String,
    envelopes: Vec<RecipientKeyEnvelope>,
) -> Result<String, String> {
    state.open_ban_reason(&encrypted_content, &envelopes)
}

// ── PUK (Per-User Key) ─────────────────────────────────────────────

/// This device's PUK address: the sigchain device ID and X25519 key its user's
/// chain names for its keys, verified from `chain` (the `verifySigchain`
/// request, `{links, userChains?, hubChains?, hubAnchors?}`). Never the local
/// device ID — a device restored from a backup has a new one but is the device
/// the chain names (#4036).
fn own_puk_address(
    ds: &device_keys::DeviceKeyState,
    chain: serde_json::Value,
) -> Result<puk::PukAddress, String> {
    llamenos_core::hub_chain::own_puk_address_in(
        chain,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
    )
    .map_err(crypto_err)
}

/// Create the initial PUK (generation 1), sealed to this device's X25519 key at
/// the address its user's chain (`chain`, see [`own_puk_address`]) names for it.
/// The PUK seed is stored in CryptoState — it NEVER enters JavaScript.
/// Returns `{pukState, envelope, deviceId}`: `deviceId` is the address the
/// envelope is stored under (`POST /api/puk/envelopes`).
#[tauri::command]
pub fn puk_create_from_state(
    state: tauri::State<'_, CryptoState>,
    chain: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let ds = state.get_device_state()?;
    let own = own_puk_address(&ds, chain)?;
    let (puk_state, seed, envelope) =
        puk::create_initial_puk(&own.x25519_pubkey, &own.device_id).map_err(err_str)?;

    // Store PUK seed in CryptoState — never return it to JS
    *lock_mutex(&state.puk_seed)? = Some(seed);

    Ok(serde_json::json!({
        "pukState": serde_json::to_value(&puk_state).map_err(err_str)?,
        "envelope": serde_json::to_value(&envelope).map_err(err_str)?,
        "deviceId": own.device_id,
    }))
}

/// Rotate the PUK to a new generation using the seed stored in CryptoState,
/// sealed to every active device of the user chain `chain` (the
/// `verifySigchain` request) at the address that chain names for it. The
/// crate picks the recipients from the verified chain, never the webview: a
/// device the chain removed is not one. This device must be an active device
/// of that chain (`hub_chain::rotate_puk_in`).
/// The old PUK seed NEVER enters JavaScript — it stays in Rust throughout the
/// rotation. The seed is cleared afterwards: the caller unwraps its own new
/// envelope (`puk_unwrap_seed_from_state`) to load the new generation.
#[tauri::command]
pub fn puk_rotate_from_state(
    state: tauri::State<'_, CryptoState>,
    old_gen: u32,
    chain: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let ds = state.get_device_state()?;
    // The seed is read in place, under the lock, and never copied out of its
    // `Zeroizing` slot; a refused rotation leaves it loaded.
    let mut slot = lock_mutex(&state.puk_seed)?;
    let old_seed = slot
        .as_ref()
        .ok_or_else(|| "No PUK seed loaded. Unwrap or create PUK first.".to_string())?;

    let result = llamenos_core::hub_chain::rotate_puk_in(
        old_seed,
        old_gen,
        chain,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
    )
    .map_err(crypto_err)?;

    *slot = None;

    serde_json::to_value(&result).map_err(err_str)
}

/// Unwrap a PUK seed from an HPKE envelope and store it in CryptoState.
/// The PUK seed NEVER enters JavaScript — it goes from HPKE decryption straight to state.
#[tauri::command]
pub fn puk_unwrap_seed_from_state(
    state: tauri::State<'_, CryptoState>,
    envelope: hpke_envelope::HpkeEnvelope,
    chain: serde_json::Value,
) -> Result<(), String> {
    // The PUK seed shape binds the sigchain device ID the user's chain names
    // for this device — the crate, not the webview, decides the AAD, and reads
    // the ID from the verified chain, never the local one (#4036).
    let ds = state.get_device_state()?;
    let own = own_puk_address(&ds, chain)?;
    let seed = state.with_secrets(|s| {
        puk::open_puk_seed(&s.encryption_seed, &own, &envelope).map_err(err_str)
    })?;
    *lock_mutex(&state.puk_seed)? = Some(seed);
    Ok(())
}

/// The PUK envelope this device is owed under the current `puk_epoch` claim of
/// its user's chain `chain` (the PUK chain request), or `null` when it is owed
/// none (`hub_chain::owed_puk_envelope_in`). Its `deviceId` is where the
/// webview fetches it for [`puk_check_envelope_from_state`].
#[tauri::command]
pub fn puk_owed_envelope_from_state(
    state: tauri::State<'_, CryptoState>,
    chain: serde_json::Value,
) -> Result<Option<puk::OwedPukEnvelope>, String> {
    let ds = state.get_device_state()?;
    llamenos_core::hub_chain::owed_puk_envelope_in(
        chain,
        &ds.signing_pubkey_hex,
        &ds.encryption_pubkey_hex,
    )
    .map_err(crypto_err)
}

/// The device's own check of the PUK envelope it is served (#4086): `served`
/// (`null` when the server has none for it) must open with this device's key
/// to the keys the current `puk_epoch` claim of `chain` names, or it is refused
/// (`puk_envelope_mismatch`; `hub_chain::check_puk_envelope_in`). Stateless,
/// so it runs on every identity verification. The seed is opened and dropped
/// in Rust: it is neither stored in CryptoState nor returned to JavaScript.
#[tauri::command]
pub fn puk_check_envelope_from_state(
    state: tauri::State<'_, CryptoState>,
    chain: serde_json::Value,
    served: Option<puk::ServedPukEnvelope>,
) -> Result<Option<puk::OwedPukEnvelope>, String> {
    let ds = state.get_device_state()?;
    state.with_secrets(|s| {
        llamenos_core::hub_chain::check_puk_envelope_in(
            &s.encryption_seed,
            chain,
            &ds.signing_pubkey_hex,
            &ds.encryption_pubkey_hex,
            served.as_ref(),
        )
        .map_err(crypto_err)
    })
}

// ── Sigchain ────────────────────────────────────────────────────────

/// Sign a new sigchain link using the device's Ed25519 key from CryptoState.
#[tauri::command]
pub fn sigchain_create_link_from_state(
    state: tauri::State<'_, CryptoState>,
    id: String,
    seq: u64,
    prev_hash: Option<String>,
    timestamp: String,
    payload_json: String,
) -> Result<serde_json::Value, String> {
    let ds = state.get_device_state()?;
    state.with_secrets(|secrets| {
        let link = sigchain::create_sigchain_link(
            secrets,
            &id,
            &ds.device_id,
            seq,
            prev_hash.clone(),
            &timestamp,
            &payload_json,
        )
        .map_err(err_str)?;
        serde_json::to_value(&link).map_err(err_str)
    })
}

/// This device's genesis `user_init` payload JSON (spec
/// 2026-11-25-v2-device-linking-and-recovery §5 as revised 2026-11-26): its
/// Ed25519, X25519 and X-Wing keys, `format: 2` and the possession signature,
/// made in Rust. Sign the link carrying it with `sigchain_create_link_from_state`.
#[tauri::command]
pub fn user_init_payload_from_state(
    state: tauri::State<'_, CryptoState>,
) -> Result<String, String> {
    state.user_init_payload()
}

/// Verify several users' chains together, refusing a key named by two users'
/// chains (`chain_key_reused`) (stateless).
#[tauri::command]
pub fn sigchain_verify_users(chains_json: String) -> Result<serde_json::Value, String> {
    let chains: Vec<Vec<sigchain::SigchainLink>> =
        serde_json::from_str(&chains_json).map_err(err_str)?;
    let states = sigchain::verify_user_sigchains(&chains).map_err(crypto_err)?;
    serde_json::to_value(&states).map_err(err_str)
}

// ── Hub authority chain (#2963; wire spec §5) ───────────────────────

/// One stateless hub-chain operation (`llamenos_core::hub_chain::call`): the
/// request is `{"op": "verify" | "signingMessage" | "assemble" | "permsHash" |
/// "verifySigchain" | "approvalMessage", …}`, the answer the crate's JSON. The
/// webview verifies every hub chain it is served through this command and
/// never canonicalises, hashes or checks a link itself.
#[tauri::command]
pub fn hub_chain_call(request_json: String) -> Result<String, String> {
    llamenos_core::hub_chain::call_json(&request_json).map_err(crypto_err)
}

/// Build and sign one hub-chain link from an intent (JSON
/// `hub_chain::LinkIntentRequest`) with this device's Ed25519 key, held in
/// CryptoState. Returns `{link, head}`; the webview never assembles a link.
#[tauri::command]
pub fn hub_chain_sign_from_state(
    state: tauri::State<'_, CryptoState>,
    request_json: String,
) -> Result<String, String> {
    state.with_secrets(|secrets| {
        llamenos_core::hub_chain::sign_intent_json(secrets, &request_json).map_err(crypto_err)
    })
}

// ── Format 2: group keys, sealed documents, thread keys (#2961) ──────

/// One format-2 operation on this device's keyring (`group_keys::call`): the
/// request is `{"op": "loadHub" | "adoptGrants" | "heldEpochs" |
/// "rotationPending" | "rewrap" | "addReader" | "rotateGroup" | "grantReport" | "pendingGrants" |
/// "mintThread" | "adoptThread" | "threadRid" | "openIndexKey", …}`; `user` is
/// this device's user. Sealing and opening a tier carry record content and are
/// their own commands, in bytes ([`v2_seal_tier`], [`v2_open_tier`]). Epoch and
/// thread secrets stay in CryptoState; the webview sees only public material and
/// plaintext it asked to open.
#[tauri::command]
pub fn v2_call(
    state: tauri::State<'_, CryptoState>,
    user: String,
    request_json: String,
) -> Result<String, String> {
    v2_call_on(&state, &user, &request_json)
}

fn v2_call_on(state: &CryptoState, user: &str, request_json: &str) -> Result<String, String> {
    let secrets = lock_mutex(&state.secrets)?;
    let secrets = secrets
        .as_ref()
        .ok_or_else(|| "Device key is locked. Enter PIN to unlock.".to_string())?;
    let mut keyring = lock_mutex(&state.keyring)?;
    llamenos_core::group_keys::call_json(&mut keyring, secrets, user, request_json)
        .map_err(crypto_err)
}

/// Seal one tier of a document with this device's keyring (`sealTier`):
/// `request_json` is `{doc, tier, groups, threads}` and `plaintext` the record
/// content as bytes — never hex inside the JSON (#3247). Zeroized once sealed.
/// A file tier is refused (`file_key_not_host_sealable`): a file's content key
/// is drawn in the crate.
#[tauri::command]
pub fn v2_seal_tier(
    state: tauri::State<'_, CryptoState>,
    request_json: String,
    plaintext: Vec<u8>,
) -> Result<String, String> {
    v2_seal_tier_on(&state, &request_json, zeroize::Zeroizing::new(plaintext))
}

fn v2_seal_tier_on(
    state: &CryptoState,
    request_json: &str,
    plaintext: zeroize::Zeroizing<Vec<u8>>,
) -> Result<String, String> {
    let secrets = lock_mutex(&state.secrets)?;
    if secrets.is_none() {
        return Err("Device key is locked. Enter PIN to unlock.".to_string());
    }
    let keyring = lock_mutex(&state.keyring)?;
    llamenos_core::group_keys::seal_tier_json(&keyring, request_json, &plaintext)
        .map_err(crypto_err)
}

/// Open one tier of a document with this device's keyring (`openTier`):
/// `request_json` is `{format, doc, tier, blob, headers}`; the answer is the
/// record content as bytes (#3247). A thread-key tier is refused
/// (`thread_key_not_host_readable`), and a file tier
/// (`file_key_not_host_readable`): a file's content key stays in the crate.
#[tauri::command]
pub fn v2_open_tier(
    state: tauri::State<'_, CryptoState>,
    request_json: String,
) -> Result<Vec<u8>, String> {
    v2_open_tier_on(&state, &request_json)
}

fn v2_open_tier_on(state: &CryptoState, request_json: &str) -> Result<Vec<u8>, String> {
    let secrets = lock_mutex(&state.secrets)?;
    if secrets.is_none() {
        return Err("Device key is locked. Enter PIN to unlock.".to_string());
    }
    let keyring = lock_mutex(&state.keyring)?;
    let plaintext =
        llamenos_core::group_keys::open_tier_json(&keyring, request_json).map_err(crypto_err)?;
    Ok(plaintext.to_vec())
}

// ── v2 files: streaming upload, download and verification (#3245) ────
//
// The webview moves bytes: one segment (at most 1 MiB) in, one segment out,
// through a session that lives here, in the crate. It composes no key, nonce,
// AAD, summary or signature message, and never holds a file whole. A session is
// named by a random handle, holds a content key, and ends with the unlock.
// Segment bytes cross as raw IPC bodies (the handle and index in headers): a
// JSON number array per megabyte would cost more than the cryptography.

fn file_handle() -> Result<String, String> {
    let raw: [u8; 16] = rng::array().map_err(crypto_err)?;
    Ok(hex::encode(raw))
}

fn locked_err() -> String {
    "Device key is locked. Enter PIN to unlock.".to_string()
}

fn started(
    state: &CryptoState,
    session: FileSession,
    extra: serde_json::Value,
) -> Result<String, String> {
    let handle = file_handle()?;
    lock_mutex(&state.file_sessions)?.insert(handle.clone(), session);
    let mut answer = serde_json::json!({ "handle": handle });
    if let (Some(a), Some(e)) = (answer.as_object_mut(), extra.as_object()) {
        a.extend(e.clone());
    }
    Ok(answer.to_string())
}

fn no_session() -> String {
    "No such file session: it ended with a lock, or was never started".to_string()
}

/// Start an upload (`mobile_file_upload_begin`'s twin): `request_json` is
/// `{hub, fileId, name, mime, caption?, plaintextSize, plaintextSha256, groups,
/// threads?}`. The answer is `{handle, init}`, `init` being the
/// `POST /hubs/:hubId/files` body but for `parent`.
#[tauri::command]
pub fn file_upload_begin(
    state: tauri::State<'_, CryptoState>,
    request_json: String,
) -> Result<String, String> {
    file_upload_begin_on(&state, &request_json)
}

fn file_upload_begin_on(state: &CryptoState, request_json: &str) -> Result<String, String> {
    let req: llamenos_core::file_client::UploadBeginReq = serde_json::from_str(request_json)
        .map_err(|e| format!("invalid_format: file upload request: {e}"))?;
    let secrets = lock_mutex(&state.secrets)?;
    let secrets = secrets.as_ref().ok_or_else(locked_err)?;
    let keyring = lock_mutex(&state.keyring)?;
    let (session, init) =
        llamenos_core::file_client::UploadSession::begin(&keyring, &secrets.signing_seed, req)
            .map_err(crypto_err)?;
    drop(keyring);
    let init = serde_json::to_value(&init).map_err(err_str)?;
    started(state, FileSession::Upload(session), serde_json::json!({ "init": init }))
}

/// `{index, dataLen}`: the next segment's index and how many plaintext bytes it takes.
#[tauri::command]
pub fn file_upload_next(
    state: tauri::State<'_, CryptoState>,
    handle: String,
) -> Result<String, String> {
    file_upload_next_on(&state, &handle)
}

fn file_upload_next_on(state: &CryptoState, handle: &str) -> Result<String, String> {
    match lock_mutex(&state.file_sessions)?.get(handle) {
        Some(FileSession::Upload(s)) => {
            Ok(serde_json::json!({ "index": s.next_index(), "dataLen": s.next_data_len() }).to_string())
        }
        _ => Err(no_session()),
    }
}

/// Seal the next segment: the raw body is exactly `dataLen` plaintext bytes, the
/// `x-file-handle` header the handle; the answer is the ciphertext to `PUT`.
#[tauri::command]
pub fn file_upload_seal_next(
    state: tauri::State<'_, CryptoState>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let (handle, body) = raw_call(&request)?;
    file_upload_seal_next_on(&state, &handle, body).map(tauri::ipc::Response::new)
}

fn file_upload_seal_next_on(
    state: &CryptoState,
    handle: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    match lock_mutex(&state.file_sessions)?.get_mut(handle) {
        Some(FileSession::Upload(s)) => s.seal_next(plaintext).map_err(crypto_err),
        _ => Err(no_session()),
    }
}

/// Sign the finished file: `{merkleRoot, signature}`, the `…/complete` body. The
/// session is spent.
#[tauri::command]
pub fn file_upload_finish(
    state: tauri::State<'_, CryptoState>,
    handle: String,
) -> Result<String, String> {
    file_upload_finish_on(&state, &handle)
}

fn file_upload_finish_on(state: &CryptoState, handle: &str) -> Result<String, String> {
    let secrets = lock_mutex(&state.secrets)?;
    let secrets = secrets.as_ref().ok_or_else(locked_err)?;
    let mut sessions = lock_mutex(&state.file_sessions)?;
    match sessions.remove(handle) {
        Some(FileSession::Upload(s)) => {
            let done = s.finish(&secrets.signing_seed).map_err(crypto_err)?;
            serde_json::to_string(&done).map_err(err_str)
        }
        Some(other) => {
            sessions.insert(handle.to_string(), other);
            Err(no_session())
        }
        None => Err(no_session()),
    }
}

/// Open a served file: `file_json` is `GET /hubs/:hubId/files/:fileId`, whole.
/// The answer is `{handle, summary, layout}`.
#[tauri::command]
pub fn file_download_begin(
    state: tauri::State<'_, CryptoState>,
    file_json: String,
) -> Result<String, String> {
    file_download_begin_on(&state, &file_json)
}

fn served_file(file_json: &str) -> Result<llamenos_core::file_client::ServedFile, String> {
    serde_json::from_str(file_json).map_err(|e| format!("invalid_format: file row: {e}"))
}

fn file_download_begin_on(state: &CryptoState, file_json: &str) -> Result<String, String> {
    let served = served_file(file_json)?;
    if lock_mutex(&state.secrets)?.is_none() {
        return Err(locked_err());
    }
    let keyring = lock_mutex(&state.keyring)?;
    let session = llamenos_core::file_client::OpenSession::begin(&keyring, served).map_err(crypto_err)?;
    drop(keyring);
    let extra = serde_json::json!({
        "summary": serde_json::to_value(session.summary()).map_err(err_str)?,
        "layout": serde_json::to_value(session.layout()).map_err(err_str)?,
    });
    started(state, FileSession::Download(session), extra)
}

/// Open the next segment of an in-order read (raw body: the stored ciphertext).
#[tauri::command]
pub fn file_download_open_next(
    state: tauri::State<'_, CryptoState>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let (handle, body) = raw_call(&request)?;
    file_download_open_next_on(&state, &handle, body).map(tauri::ipc::Response::new)
}

fn file_download_open_next_on(
    state: &CryptoState,
    handle: &str,
    ciphertext: &[u8],
) -> Result<Vec<u8>, String> {
    match lock_mutex(&state.file_sessions)?.get_mut(handle) {
        Some(FileSession::Download(s)) => Ok(s.open_next(ciphertext).map_err(crypto_err)?.to_vec()),
        _ => Err(no_session()),
    }
}

/// Open segment `x-file-index` on its own (a range read).
#[tauri::command]
pub fn file_download_open_at(
    state: tauri::State<'_, CryptoState>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let (handle, body) = raw_call(&request)?;
    let index: u32 = request
        .headers()
        .get("x-file-index")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| "invalid_format: x-file-index header".to_string())?;
    file_download_open_at_on(&state, &handle, index, body).map(tauri::ipc::Response::new)
}

fn file_download_open_at_on(
    state: &CryptoState,
    handle: &str,
    index: u32,
    ciphertext: &[u8],
) -> Result<Vec<u8>, String> {
    match lock_mutex(&state.file_sessions)?.get(handle) {
        Some(FileSession::Download(s)) => Ok(s.open_at(index, ciphertext).map_err(crypto_err)?.to_vec()),
        _ => Err(no_session()),
    }
}

/// End an in-order read (`file_truncated`, `plaintext_hash_mismatch`); the
/// session is spent.
#[tauri::command]
pub fn file_download_finish(
    state: tauri::State<'_, CryptoState>,
    handle: String,
) -> Result<(), String> {
    file_download_finish_on(&state, &handle)
}

fn file_download_finish_on(state: &CryptoState, handle: &str) -> Result<(), String> {
    let mut sessions = lock_mutex(&state.file_sessions)?;
    match sessions.remove(handle) {
        Some(FileSession::Download(s)) => s.finish().map_err(crypto_err),
        Some(other) => {
            sessions.insert(handle.to_string(), other);
            Err(no_session())
        }
        None => Err(no_session()),
    }
}

/// Start verifying a served file as evidence (spec §5): `{handle, summary, layout}`.
#[tauri::command]
pub fn file_verify_begin(
    state: tauri::State<'_, CryptoState>,
    file_json: String,
) -> Result<String, String> {
    file_verify_begin_on(&state, &file_json)
}

fn file_verify_begin_on(state: &CryptoState, file_json: &str) -> Result<String, String> {
    let served = served_file(file_json)?;
    if lock_mutex(&state.secrets)?.is_none() {
        return Err(locked_err());
    }
    let keyring = lock_mutex(&state.keyring)?;
    let session = llamenos_core::file_client::VerifySession::begin(&keyring, served).map_err(crypto_err)?;
    drop(keyring);
    let extra = serde_json::json!({
        "summary": serde_json::to_value(session.summary()).map_err(err_str)?,
        "layout": serde_json::to_value(session.layout()).map_err(err_str)?,
    });
    started(state, FileSession::Verify(session), extra)
}

/// Feed the next stored segment (raw body), in order.
#[tauri::command]
pub fn file_verify_feed(
    state: tauri::State<'_, CryptoState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let (handle, body) = raw_call(&request)?;
    file_verify_feed_on(&state, &handle, body)
}

fn file_verify_feed_on(state: &CryptoState, handle: &str, ciphertext: &[u8]) -> Result<(), String> {
    match lock_mutex(&state.file_sessions)?.get_mut(handle) {
        Some(FileSession::Verify(s)) => {
            s.feed(ciphertext);
            Ok(())
        }
        _ => Err(no_session()),
    }
}

/// The report: `{verified, failedStep, steps, uploaderKind, uploaderDevice}`. The
/// session is spent.
#[tauri::command]
pub fn file_verify_finish(
    state: tauri::State<'_, CryptoState>,
    handle: String,
) -> Result<String, String> {
    file_verify_finish_on(&state, &handle)
}

fn file_verify_finish_on(state: &CryptoState, handle: &str) -> Result<String, String> {
    let mut sessions = lock_mutex(&state.file_sessions)?;
    match sessions.remove(handle) {
        Some(FileSession::Verify(s)) => serde_json::to_string(&s.finish()).map_err(err_str),
        Some(other) => {
            sessions.insert(handle.to_string(), other);
            Err(no_session())
        }
        None => Err(no_session()),
    }
}

/// Drop a session that will not be finished (a cancelled upload, a closed viewer).
#[tauri::command]
pub fn file_session_close(
    state: tauri::State<'_, CryptoState>,
    handle: String,
) -> Result<(), String> {
    lock_mutex(&state.file_sessions)?.remove(&handle);
    Ok(())
}

/// The handle header and the raw body of a segment call.
fn raw_call<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<(String, &'a [u8]), String> {
    let handle = request
        .headers()
        .get("x-file-handle")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "invalid_format: x-file-handle header".to_string())?
        .to_string();
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok((handle, bytes.as_slice())),
        tauri::ipc::InvokeBody::Json(_) => Err("invalid_format: a segment is a raw body".to_string()),
    }
}

/// Sign a recovery approval (JSON) with this holder device's key (D14).
#[tauri::command]
pub fn recovery_approval_sign_from_state(
    state: tauri::State<'_, CryptoState>,
    approval_json: String,
) -> Result<String, String> {
    state.with_secrets(|secrets| {
        llamenos_core::hub_chain::sign_approval_json(secrets, &approval_json).map_err(crypto_err)
    })
}

/// Sign a hub invite record (JSON `hub_chain::HubInviteIntent`) with this
/// device's key (#3142). Returns the signed record; the webview never builds
/// or hashes one.
#[tauri::command]
pub fn hub_invite_sign_from_state(
    state: tauri::State<'_, CryptoState>,
    intent_json: String,
) -> Result<String, String> {
    state.with_secrets(|secrets| {
        llamenos_core::hub_chain::sign_invite_json(secrets, &intent_json).map_err(crypto_err)
    })
}

/// Verify a sigchain (stateless — no secrets needed).
#[tauri::command]
pub fn sigchain_verify(links_json: String) -> Result<serde_json::Value, String> {
    let links: Vec<sigchain::SigchainLink> = serde_json::from_str(&links_json).map_err(err_str)?;
    let result = sigchain::verify_sigchain(&links).map_err(crypto_err)?;
    serde_json::to_value(&result).map_err(err_str)
}

/// Verify a single sigchain link (stateless).
#[tauri::command]
pub fn sigchain_verify_link(
    link_json: String,
    expected_signer_pubkey: String,
) -> Result<bool, String> {
    let link: sigchain::SigchainLink = serde_json::from_str(&link_json).map_err(err_str)?;
    sigchain::verify_sigchain_link(&link, &expected_signer_pubkey).map_err(err_str)
}

// ── SFrame key derivation ───────────────────────────────────────────

/// Derive an SFrame key for a call participant (stateless).
#[tauri::command]
pub fn sframe_derive_key(
    exporter_secret_hex: String,
    call_id: String,
    participant_index: u32,
) -> Result<String, String> {
    let exporter_secret = hex::decode(&exporter_secret_hex).map_err(err_str)?;
    let key =
        llamenos_core::sframe::derive_sframe_key(&exporter_secret, &call_id, participant_index)
            .map_err(err_str)?;
    Ok(hex::encode(key))
}

// ── Member key fingerprint (#3971) ─────────────────────────────────

/// The fingerprint of a member's Ed25519 signing key: six five-digit groups an
/// admin and the member compare before the admin signs the member's role grants.
/// The derivation is the crate's (`member_fingerprint`); this only carries it.
#[tauri::command]
pub fn member_key_fingerprint(signing_pubkey_hex: String) -> Result<String, String> {
    llamenos_core::member_fingerprint::member_key_fingerprint(&signing_pubkey_hex)
        .map_err(|e| e.code().to_string())
}

// ── SAS emoji verification ─────────────────────────────────────────

/// Derive 10 SAS emoji indices from two Ed25519 public keys and a random nonce.
/// Both parties compute the same result regardless of argument order.
/// Returns an array of 10 indices (0-255) and the corresponding emoji strings.
/// Entropy: 80 bits (10 symbols from 256-entry table).
#[tauri::command]
pub fn derive_sas(
    pubkey_a_hex: String,
    pubkey_b_hex: String,
    nonce_hex: String,
) -> Result<serde_json::Value, String> {
    let pk_a_bytes = hex::decode(&pubkey_a_hex).map_err(err_str)?;
    let pk_b_bytes = hex::decode(&pubkey_b_hex).map_err(err_str)?;
    let nonce_bytes = hex::decode(&nonce_hex).map_err(err_str)?;

    if pk_a_bytes.len() != 32 {
        return Err(format!(
            "pubkey_a must be 32 bytes, got {}",
            pk_a_bytes.len()
        ));
    }
    if pk_b_bytes.len() != 32 {
        return Err(format!(
            "pubkey_b must be 32 bytes, got {}",
            pk_b_bytes.len()
        ));
    }
    if nonce_bytes.len() != 32 {
        return Err(format!("nonce must be 32 bytes, got {}", nonce_bytes.len()));
    }

    let mut pk_a = [0u8; 32];
    let mut pk_b = [0u8; 32];
    let mut nonce = [0u8; 32];
    pk_a.copy_from_slice(&pk_a_bytes);
    pk_b.copy_from_slice(&pk_b_bytes);
    nonce.copy_from_slice(&nonce_bytes);

    let indices = sas::derive_sas(&pk_a, &pk_b, &nonce).map_err(err_str)?;
    let emojis: Vec<&str> = indices.iter().map(|&i| sas::sas_emoji(i)).collect();

    Ok(serde_json::json!({
        "indices": indices,
        "emojis": emojis,
    }))
}

// ── Hub event decryption (H2 hardening — symmetric key stays in Rust) ──

/// Replace the relay-event keys held in CryptoState with the server's list —
/// one per (hub, epoch), for the hubs this user belongs to (`GET /api/auth/me`,
/// #2999). The keys never come back out to the webview.
#[tauri::command]
pub fn set_server_event_keys(
    state: tauri::State<'_, CryptoState>,
    keys: Vec<ServerEventKey>,
) -> Result<(), String> {
    state.hold_event_keys(&keys)
}

/// Open one relay frame with the key held for its hub and epoch (spec D9). The
/// frame's hub, kind and epoch are bound in its AAD; a frame of a hub this user
/// holds no key for is `no_event_key`.
#[tauri::command]
pub fn open_server_event(
    state: tauri::State<'_, CryptoState>,
    hub_id: String,
    kind: u32,
    epoch: u64,
    payload_hex: String,
) -> Result<String, String> {
    state.open_server_event_json(&hub_id, kind, epoch, &payload_hex)
}

/// Seal per-device data (note drafts, the offline write queue) under a key
/// derived in the crate from the device's own X25519 seed. `purpose` must be one
/// of `encryption::DEVICE_LOCAL_PURPOSES`. Output: hex `nonce(12) ‖ ct ‖ tag`.
/// The derived key never leaves Rust.
#[tauri::command]
pub fn seal_device_local_from_state(
    state: tauri::State<'_, CryptoState>,
    plaintext: String,
    purpose: String,
) -> Result<String, String> {
    state.seal_device_local_hex(&plaintext, &purpose)
}

/// Open data sealed by `seal_device_local_from_state` for the same purpose.
#[tauri::command]
pub fn open_device_local_from_state(
    state: tauri::State<'_, CryptoState>,
    ciphertext_hex: String,
    purpose: String,
) -> Result<String, String> {
    state.open_device_local_hex(&ciphertext_hex, &purpose)
}

// ── Shamir Secret Sharing ──────────────────────────────────────────
//
// The GF(2^8) arithmetic, the split/combine and the share commitment all live
// in `llamenos_core::shamir` — the one implementation iOS and Android also
// call. This module only adapts it to the hex JSON the IPC bridge carries.
// The commitment is `SHA-256(LABEL_SHAMIR_COMMIT || x || y)`; desktop used to
// hash `x || y` alone, so its commitments verified nowhere else and carried no
// domain separation.

/// The crate's `Share` for an IPC `{x, y}` pair.
fn share_from_hex(x: u8, y_hex: &str) -> Result<shamir::Share, String> {
    Ok(shamir::Share {
        x,
        y: hex::decode(y_hex).map_err(err_str)?,
    })
}

/// Shamir commit: the crate's domain-separated SHA-256 commitment for a share.
#[tauri::command]
pub fn shamir_commit(x: u8, y_hex: String) -> Result<String, String> {
    let share = share_from_hex(x, &y_hex)?;
    Ok(hex::encode(shamir::commit(&share)))
}

/// Shamir verify: check a share against its commitment (constant-time, in the
/// crate). A commitment that is not 32 bytes of hex-decodable data never matches.
#[tauri::command]
pub fn shamir_verify(x: u8, y_hex: String, commitment_hex: String) -> Result<bool, String> {
    let share = share_from_hex(x, &y_hex)?;
    let expected = hex::decode(&commitment_hex).map_err(err_str)?;
    let Ok(expected) = <[u8; 32]>::try_from(expected.as_slice()) else {
        return Ok(false);
    };
    Ok(shamir::verify(&share, &expected))
}

// ── Ban digest (#2759): an admin's number becomes a ban digest without the server seeing it ──

/// The client half of one blinded ban-digest evaluation, as the webview receives it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BanDigestBlindIpc {
    /// Kept by the caller until `ban_digest_finalize`; never sent to the server.
    pub blind_hex: String,
    /// Sent to `POST /api/admin/bans/evaluate`.
    pub blinded_element_hex: String,
}

/// Blind an E.164 number (`llamenos_core::ban_digest::blind`). Refuses anything not E.164.
#[tauri::command]
pub fn ban_digest_blind(phone: String) -> Result<BanDigestBlindIpc, String> {
    let b = llamenos_core::ban_digest::blind(&phone).map_err(err_str)?;
    Ok(BanDigestBlindIpc {
        blind_hex: hex::encode(b.blind),
        blinded_element_hex: hex::encode(b.blinded_element),
    })
}

/// Finalize the server's evaluated element into the number's ban digest (128 hex chars).
#[tauri::command]
pub fn ban_digest_finalize(
    phone: String,
    blind_hex: String,
    evaluated_element_hex: String,
) -> Result<String, String> {
    let blind: [u8; 32] = hex::decode(&blind_hex)
        .map_err(err_str)?
        .try_into()
        .map_err(|_| "blind must be 32 bytes".to_string())?;
    let evaluated = hex::decode(&evaluated_element_hex).map_err(err_str)?;
    let digest =
        llamenos_core::ban_digest::finalize(&phone, &blind, &evaluated).map_err(err_str)?;
    Ok(hex::encode(digest))
}

// ── H16: Recovery group key isolation — combine+decrypt in Rust only ──

/// Generate an X25519 recovery group keypair, Shamir-split the private key, and
/// seal each share to its holder's X25519 pubkey — all inside Rust.
///
/// Returns the group public key, one sealed envelope per holder (in
/// `holder_encryption_pubkeys` order), the share commitments, and one liveness
/// verifying key per share (same order) for the server to check liveness
/// proofs against (#2782). Neither the
/// private key nor any plaintext share crosses the IPC boundary: with N ≥
/// threshold plaintext shares the webview could reconstruct the group key
/// itself, which is the same as being handed the key.
#[tauri::command]
pub fn recovery_group_create(
    total: u8,
    threshold: u8,
    holder_encryption_pubkeys: Vec<String>,
) -> Result<serde_json::Value, String> {
    use x25519_dalek::{PublicKey, StaticSecret};

    if holder_encryption_pubkeys.len() != usize::from(total) {
        return Err("Exactly one holder pubkey is required per share".into());
    }

    // `StaticSecret::random_from_rng` takes a rand_core 0.10 RNG and this crate's
    // `rand` is 0.8, so draw the 32 bytes the same way every other key here is
    // drawn (`random_key`) and wipe our copy once the secret owns its own.
    let mut seed = rng::array::<32>().map_err(crypto_err)?;
    let secret = StaticSecret::from(seed);
    zeroize::Zeroize::zeroize(&mut seed);
    let public = PublicKey::from(&secret);

    // Split immediately — the private key bytes are consumed here (also validates
    // total/threshold). `StaticSecret` zeroizes on drop.
    let shares = shamir::split(secret.as_bytes(), total, threshold).map_err(err_str)?;
    drop(secret);

    let commitments: Vec<String> = shares
        .iter()
        .map(|share| hex::encode(shamir::commit(share)))
        .collect();
    let mut share_envelopes = Vec::with_capacity(shares.len());
    let mut liveness_public_keys = Vec::with_capacity(shares.len());
    for (share, holder_pubkey) in shares.iter().zip(&holder_encryption_pubkeys) {
        // The verifier the server checks this holder's liveness proofs against
        // (#2782) — a one-way function of the share, safe to hand to the server.
        liveness_public_keys.push(hex::encode(
            recovery_liveness::liveness_public_key(share).map_err(err_str)?,
        ));
        // Share plaintext: x (1 byte) || y.
        let mut plaintext = zeroize::Zeroizing::new(vec![share.x]);
        plaintext.extend_from_slice(&share.y);
        let sealed = shape::seal_to(holder_pubkey, Shape::RecoveryGroupShare, &[], &plaintext)
            .map_err(err_str)?;
        share_envelopes.push(serde_json::to_value(sealed).map_err(err_str)?);
    }

    Ok(serde_json::json!({
        "publicKeyHex": hex::encode(public.as_bytes()),
        "shareEnvelopes": share_envelopes,
        "commitments": commitments,
        "livenessPublicKeys": liveness_public_keys,
    }))
}

/// The server's record of a recovery session — the only fields Rust trusts, read
/// from `GET /api/recovery-group/session/:id` (`recoverySessionStatusResponseSchema`).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoverySession {
    session_id: String,
    status: String,
    /// X25519 public key of the recovering user's new device — the recipient the
    /// share is sealed to.
    new_device_pubkey: String,
}

impl RecoverySession {
    /// The server only accepts contributions in `verified`/`active` (see
    /// `RecoveryGroupService.contributeShare`); sealing a share for any other
    /// session would hand a recipient key a share the server will refuse anyway.
    fn ensure_contributable(&self) -> Result<(), String> {
        match self.status.as_str() {
            "verified" | "active" => Ok(()),
            other => Err(format!(
                "Recovery session is '{other}' — shares are only released for verified or active sessions"
            )),
        }
    }
}

/// A recovery session id as the server mints them (UUIDs). Anything else is
/// refused before it can reach a URL path, so a hostile id cannot steer Rust's
/// authenticated request to another route.
fn is_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Approve a recovery session: open this device's share, check it against its
/// commitment, seal it to the recovering user's new device, and sign the result
/// — all inside Rust, so the plaintext share never reaches the webview.
///
/// **The recipient is not an argument.** The webview names only the session;
/// Rust fetches that session from the configured, certificate-pinned backend
/// (authenticated with this device's key) and seals to the `newDevicePubkey` the
/// server holds for it. A compromised webview therefore cannot choose the key a
/// share is sealed to: it does not relay the response, cannot change the origin
/// or pins, and can only point Rust at a session the server itself lists as
/// `verified`/`active` (which needs the user's out-of-band Signal verification)
/// and that this device is entitled to read.
///
/// Returns `{ encryptedShare, signature }`. `encryptedShare` is the serialized
/// sealed envelope; `signature` covers
/// `{LABEL_RECOVERY_SHARE_CONTRIBUTE}:{session_id}:{encryptedShare}` under the
/// device signing key, so it binds the contribution to this session.
#[tauri::command]
pub async fn recovery_share_contribute_from_state(
    app: tauri::AppHandle,
    state: tauri::State<'_, CryptoState>,
    pinned: tauri::State<'_, crate::net::PinnedNet>,
    envelope: hpke_envelope::HpkeEnvelope,
    commitment_hex: String,
    session_id: String,
) -> Result<serde_json::Value, String> {
    if !is_session_id(&session_id) {
        return Err("Invalid recovery session id".into());
    }
    let path = format!("/api/recovery-group/session/{session_id}");
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(err_str)?
        .as_millis() as u64;
    let token = state.auth_token_json(timestamp, "GET", &path)?;
    let body = crate::net::fetch_json(&app, &pinned, &path, &token).await?;
    let session: RecoverySession = serde_json::from_value(body)
        .map_err(|e| format!("Unexpected recovery session response: {e}"))?;
    if session.session_id != session_id {
        return Err("Server returned a different recovery session".into());
    }
    state.recovery_share_contribution(&envelope, commitment_hex, &session)
}

/// Prove this device still holds its recovery share (#2782): open the share,
/// derive its liveness key and sign the server's challenge with it — all in
/// Rust, so neither the share nor the derived key reaches the webview. Returns
/// the 64-byte proof as hex for `POST /api/recovery-group/shares/liveness`.
///
/// A webview could only ask this device to prove what it can in fact prove:
/// the signature is bound to this device's own signing pubkey and to the hub
/// and challenge passed, so it is useless as a proof for anyone else.
#[tauri::command]
pub fn recovery_share_liveness_proof_from_state(
    state: tauri::State<'_, CryptoState>,
    envelope: hpke_envelope::HpkeEnvelope,
    hub_id: String,
    challenge_hex: String,
) -> Result<String, String> {
    state.recovery_share_liveness_proof(&envelope, &hub_id, &challenge_hex)
}

/// HPKE-encrypted share envelope for recovery group reconstruction.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedShareEnvelope {
    pub envelope: hpke_envelope::HpkeEnvelope,
    /// The contributing holder's signing pubkey — bound in the contribution's
    /// AAD together with the session id (`Shape::RecoveryShareContribution`).
    pub contributor_pubkey: String,
}

/// Decrypt HPKE-encrypted share envelopes using device X25519 key, combine via Shamir,
/// and store the reconstructed recovery group key in CryptoState.
/// Returns only { success: true } — NO key material enters JavaScript.
#[tauri::command]
pub fn recovery_group_reconstruct_from_shares(
    state: tauri::State<'_, CryptoState>,
    envelopes_json: String,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let envelopes: Vec<EncryptedShareEnvelope> =
        serde_json::from_str(&envelopes_json).map_err(err_str)?;

    if envelopes.len() < 2 {
        return Err("Need at least 2 share envelopes".into());
    }

    // Open each contribution as the shape it was sealed as: bound to this
    // session and to the holder that contributed it. Then parse x (first byte)
    // and y (rest).
    let mut shares: Vec<shamir::Share> = Vec::with_capacity(envelopes.len());
    for env in &envelopes {
        let plaintext = state.shape_open(
            Shape::RecoveryShareContribution,
            &[session_id.clone(), env.contributor_pubkey.clone()],
            &env.envelope,
        )?;

        let Some((&x, y)) = plaintext.split_first() else {
            return Err("Decrypted share is empty".into());
        };
        shares.push(shamir::Share { x, y: y.to_vec() });
    }

    // Combine shares via Shamir. The threshold is not known to the caller, so
    // every share supplied is used (the crate rejects duplicate or zero x and
    // mismatched lengths).
    let threshold = u8::try_from(shares.len()).map_err(|_| "Too many shares".to_string())?;
    let recovered = zeroize::Zeroizing::new(shamir::combine(&shares, threshold).map_err(err_str)?);

    // Store in CryptoState — key NEVER enters JavaScript
    *lock_mutex(&state.recovery_group_key)? = Some(zeroize::Zeroizing::new(recovered.to_vec()));

    Ok(serde_json::json!({ "success": true }))
}

/// Load the PUK seed sealed to the recovery group (the `recovery-puk-seed`
/// shape, `envelope_json` an HPKE envelope as JSON) into CryptoState, opened
/// with the recovery group key reconstructed from shares. The seed NEVER
/// enters JavaScript (#4041): it goes from HPKE decryption straight to the
/// state's `Zeroizing` slot, where `puk_rotate_from_state` uses it. The
/// recovery group key is one-shot: it is taken out of state (and zeroized)
/// whether or not the envelope opens.
#[tauri::command]
pub fn recovery_group_load_puk_seed(
    state: tauri::State<'_, CryptoState>,
    envelope_json: String,
) -> Result<(), String> {
    state.load_recovery_puk_seed(&envelope_json)
}

// ── C06: Missing IPC commands ──────────────────────────────────────────

/// Import a known Ed25519 signing seed as device keys, stored encrypted under
/// the PIN. Derives the X25519 encryption key from the signing seed via HKDF.
/// Returns the public device state only.
#[tauri::command]
pub fn device_import_and_load(
    state: tauri::State<'_, CryptoState>,
    vault: tauri::State<'_, Vault>,
    signing_secret_hex: String,
    pin: String,
    device_id: String,
) -> Result<device_keys::DeviceKeyState, String> {
    state.import(&vault, &signing_secret_hex, &pin, &device_id)
}

/// Generate a fresh 128-bit recovery key for display to the user.
/// Base32, dash-grouped — the exact string `generate_backup_from_state` expects back.
#[tauri::command]
pub fn generate_recovery_key() -> Result<String, String> {
    backup::generate_recovery_key().map_err(err_str)
}

/// Generate an encrypted backup of the loaded device key.
///
/// Both credentials protect the same plaintext — all three device seeds, so a
/// restore yields the same X25519 key (#2140) and the same X-Wing key the
/// user's chain names (#3053): the PIN (Argon2id) and the
/// recovery key (HKDF-SHA256). Format, KDFs and rationale live in
/// `packages/crypto/src/backup.rs` — this command only plumbs CryptoState into
/// it so the seed never crosses the IPC boundary.
#[tauri::command]
pub fn generate_backup_from_state(
    state: tauri::State<'_, CryptoState>,
    pin: String,
    recovery_key: String,
) -> Result<String, String> {
    state.backup_json(&pin, &recovery_key)
}

/// Check that a credential opens a backup file, without restoring anything.
///
/// Lets the restore UI reject a mistyped recovery key or PIN at the step where
/// it was entered, instead of failing later during the new-PIN step. The
/// recovered seed is dropped (and zeroized) immediately.
#[tauri::command]
pub fn backup_verify_credential(
    backup_json: String,
    credential: String,
    is_recovery_key: bool,
) -> Result<(), String> {
    let file: backup::BackupFile = serde_json::from_str(&backup_json).map_err(err_str)?;
    backup::open_backup(&file, backup_credential(&credential, is_recovery_key))
        .map(|_| ())
        .map_err(err_str)
}

/// Restore a device key from a backup file and load it into CryptoState.
///
/// The recovered seeds — signing, X25519 and X-Wing, exactly as they were before
/// the backup (#2140, #3053) — go straight from the backup into `CryptoState`, and
/// into the vault re-encrypted under `new_pin`. Returns the public device state only.
#[tauri::command]
pub fn restore_backup_and_load(
    state: tauri::State<'_, CryptoState>,
    vault: tauri::State<'_, Vault>,
    backup_json: String,
    credential: String,
    is_recovery_key: bool,
    new_pin: String,
    device_id: String,
) -> Result<device_keys::DeviceKeyState, String> {
    state.restore_backup(
        &vault,
        &backup_json,
        backup_credential(&credential, is_recovery_key),
        &new_pin,
        &device_id,
    )
}

fn backup_credential(credential: &str, is_recovery_key: bool) -> backup::BackupCredential<'_> {
    if is_recovery_key {
        backup::BackupCredential::RecoveryKey(credential)
    } else {
        backup::BackupCredential::Pin(credential)
    }
}

/// Wall-clock unix milliseconds, for the persisted lockout deadline.
fn unix_now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Wall-clock unix seconds. Used only for the hour-rounded `t` field of a backup.
fn unix_now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ── H17: vault wipe ──────────────────────────────────────────────────

/// The wipe itself, with its collaborators passed in so it can be tested:
/// 1. [`end_session`] — zeroizes all secrets AND unregisters in-app audio
/// 2. deletes the vault ([`Vault::wipe`]): the device-key file, the lockout
///    record, and any retired Stronghold vault
///
/// The session ends BEFORE the vault is touched: a file that cannot be deleted
/// must still leave a device that no longer answers as the volunteer.
fn wipe_session(
    crypto: &CryptoState,
    voice: &crate::voice::VoiceState,
    vault: &Vault,
) -> (bool, Result<(), String>) {
    let had_voice_core = end_session(crypto, voice);
    (had_voice_core, vault.wipe())
}

/// Ends the session and deletes the vault, telling the webview a voice
/// registration ended. Shared by [`wipe_keys`] and [`wipe_device`].
fn wipe_session_and_announce(state: &CryptoState, app: &tauri::AppHandle) -> Result<(), String> {
    let (had_voice_core, deleted) = wipe_session(
        state,
        &app.state::<crate::voice::VoiceState>(),
        &app.state::<Vault>(),
    );
    // The webview is told the registration ended whether or not the vault could
    // be deleted: the session ended either way.
    if had_voice_core {
        crate::voice::announce_unregistered(app);
    }
    deleted
}

/// Wipe all crypto state, tear down in-app audio, and delete the device-key
/// vault from disk ([`wipe_session`]). Leaves the configured server
/// address alone: logout and PIN-lockout wipes keep the device pointed at its
/// server.
#[tauri::command]
pub fn wipe_keys(
    state: tauri::State<'_, CryptoState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    wipe_session_and_announce(&state, &app)
}

/// The panic wipe's sequence, apart from the app handle so a test can run it:
/// mark the device wiped, then end the session, then forget the server.
///
/// The mark comes FIRST, ahead of `forget`. `api_config_set` is open exactly
/// while no server is configured, and Tauri commands run concurrently, so a
/// renderer could slip a `set` in between the forget and a flag raised after it
/// (#3558). With the flag already up, `set` needs the native confirmation token
/// from the moment the server is gone. `desktop-ipc-boundary.test.ts` pins this
/// order in the source.
///
/// Both halves always run: the server address is forgotten even when the vault
/// could not be deleted, and the one failure must not keep the other.
fn panic_wipe(
    wiped: &crate::api_config::WipedState,
    end_session: impl FnOnce() -> Result<(), String>,
    forget: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    // Held until the server is forgotten: `api_config_set`'s write waits on it.
    let _wiped = wiped.mark();
    let session = end_session();
    let server = forget();
    match (session, server) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(a), Ok(())) | (Ok(()), Err(a)) => Err(a),
        (Err(a), Err(b)) => Err(format!("{a}; {b}")),
    }
}

/// The panic wipe (#2199): [`wipe_keys`] plus forgetting the configured server
/// address and its certificate pins, so a seized device no longer names the
/// organisation it belonged to — then a restart, so no renderer state outlives
/// the forgotten configuration (#3558).
///
/// Unlike `api_config_clear` this needs no native confirmation, and must not
/// gain one: a volunteer may have seconds before the device is taken, and the
/// webview that can call this can already call `wipe_keys` and destroy the
/// identity. What it leaves is a device with neither a key nor a server — it has
/// nothing to impersonate. The other direction is gated instead: until the
/// restart, `api_config_set` needs the native confirmation token ([`panic_wipe`]
/// raises the flag before the server is forgotten), so a compromised webview
/// cannot re-point the app's traffic afterwards (#788).
///
/// A failure of either half is logged, not returned: the restart happens
/// regardless, since the process is the thing that must not carry on.
#[tauri::command]
pub fn wipe_device(
    state: tauri::State<'_, CryptoState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let outcome = panic_wipe(
        &app.state::<crate::api_config::WipedState>(),
        || wipe_session_and_announce(&state, &app),
        || crate::api_config::forget_server(&app),
    );
    if let Err(e) = outcome {
        tauri_plugin_log::log::error!("panic wipe incomplete: {e}");
    }
    // A pending sensitive clip dies with the timer, and `restart` skips the
    // exit events that normally clear it (#3169).
    crate::clear_clipboard_on_exit(&app);
    app.restart()
}

// ── Device provisioning (nsec NEVER enters the webview) ────────────

/// New device: generate an ephemeral X25519 keypair for provisioning.
/// The secret is stored in CryptoState. Only the pubkey is returned.
#[tauri::command]
pub fn provision_create_session(state: tauri::State<'_, CryptoState>) -> Result<String, String> {
    let ephemeral_secret = rng::array::<32>().map_err(crypto_err)?;

    let ephemeral_public =
        x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(ephemeral_secret));
    let pubkey_hex = hex::encode(ephemeral_public.as_bytes());

    *lock_mutex(&state.provisioning_ephemeral)? = Some(ephemeral_secret);

    Ok(pubkey_hex)
}

impl CryptoState {
    /// Body of [`provision_compute_sas`], without Tauri state.
    fn provisioning_sas(&self, claim_hex: &str) -> Result<String, String> {
        let guard = lock_mutex(&self.provisioning_ephemeral)?;
        let ephemeral_secret = guard.as_ref().ok_or_else(|| {
            "No provisioning session. Call provision_create_session first.".to_string()
        })?;
        llamenos_core::provisioning::compute_provisioning_sas(claim_hex, ephemeral_secret)
            .map_err(err_str)
    }

    /// Body of [`provision_decrypt_and_import`], without Tauri state.
    fn provisioning_import(
        &self,
        vault: &Vault,
        encrypted_hex: &str,
        claim_hex: &str,
        pin: &str,
        device_id: &str,
    ) -> Result<device_keys::DeviceKeyState, String> {
        // Take the ephemeral secret out (consumed — one-shot)
        let ephemeral_secret = lock_mutex(&self.provisioning_ephemeral)?
            .take()
            .ok_or_else(|| {
                "No provisioning session. Call provision_create_session first.".to_string()
            })?;

        // Decrypt the provisioned payload — returns BOTH device seeds.
        //
        // Both seeds are used exactly as transported. Re-deriving the encryption
        // seed from the signing seed here (as this command used to do) gives the
        // linked device a different X25519 key than the one existing ciphertext was
        // wrapped to: it authenticates fine and decrypts nothing, with no error on
        // either side. See packages/crypto/src/provisioning.rs and its
        // `linked_device_decrypts_ciphertext_wrapped_to_primary` regression test.
        let decrypted = llamenos_core::provisioning::decrypt_provisioned_bundle(
            encrypted_hex,
            claim_hex,
            &ephemeral_secret,
        )
        .map_err(err_str)?;

        // The transported seeds, plus this device's own X-Wing seed, drawn by
        // the crate as the device is created — never carried in the bundle.
        let secrets = decrypted.secrets;

        let device_state = device_keys::DeviceKeyState::of(device_id, &secrets);
        let blob = device_keys::encrypt_device_secrets(&secrets, pin, &device_state)
            .map_err(crypto_err)?;
        self.adopt(vault, secrets, blob)
    }
}

/// New device: verify the primary's signed claim and compute the provisioning SAS
/// from the stored ephemeral secret. The SAS is displayed for verification.
///
/// `claim_hex` is the 129-byte claim the primary published for this room
/// (PROTOCOL.md §6.3, #1865) — NOT a public key. The crate checks the version,
/// the Ed25519 signature, and that the signature covers THIS device's ephemeral
/// public key before it derives anything, so a claim minted for another room is
/// refused here and no SAS is ever shown for an unauthenticated exchange.
#[tauri::command]
pub fn provision_compute_sas(
    state: tauri::State<'_, CryptoState>,
    claim_hex: String,
) -> Result<String, String> {
    state.provisioning_sas(&claim_hex)
}

/// New device: decrypt the provisioned key bundle and import it as device keys.
/// The decrypted seeds NEVER enter JavaScript — they go directly from decryption
/// into CryptoState, and into the vault encrypted under the user's PIN.
/// `claim_hex` is the primary's signed claim, verified against this device's
/// ephemeral key before decryption (see [`provision_compute_sas`]).
/// Returns the public device state only.
#[tauri::command]
pub fn provision_decrypt_and_import(
    state: tauri::State<'_, CryptoState>,
    vault: tauri::State<'_, Vault>,
    encrypted_hex: String,
    claim_hex: String,
    pin: String,
    device_id: String,
) -> Result<device_keys::DeviceKeyState, String> {
    state.provisioning_import(&vault, &encrypted_hex, &claim_hex, &pin, &device_id)
}

// ── Internal helpers ────────────────────────────────────────────────

/// The v2 vectors (`packages/crypto/tests/fixtures/v2/`, spec D15), opened
/// through the desktop's production readers — the same `CryptoState` methods the
/// `#[tauri::command]`s delegate to. Never through the webview's JS mock (#2104).
#[cfg(test)]
mod v2_vector_tests {
    use super::*;

    fn load(name: &str) -> serde_json::Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/crypto/tests/fixtures/v2")
            .join(name);
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn strings(v: &serde_json::Value) -> Vec<String> {
        serde_json::from_value(v.clone()).unwrap()
    }

    /// `CryptoError::code` is carried as the first word of the error string.
    fn code(err: &str) -> &str {
        err.split(':').next().unwrap_or(err)
    }

    /// The format-2 vectors (#2961, wire spec §6.1 "desktop: a Tauri-command
    /// test in Rust"): every step through `v2_call`'s body on a CryptoState
    /// holding the fixture device — each exact answer, each closed code.
    #[test]
    fn v2_vectors_through_the_v2_call_command() {
        for name in ["sealed-document", "group-grant", "index-key", "thread-key"] {
            let f = load(&format!("{name}.json"));
            let seed = |k: &str| -> [u8; 32] {
                hex::decode(f["device"][k].as_str().unwrap())
                    .unwrap()
                    .try_into()
                    .unwrap()
            };
            let state = CryptoState::new();
            *state.secrets.lock().unwrap() = Some(device_keys::DeviceSecrets {
                signing_seed: seed("signingSeed"),
                encryption_seed: seed("encryptionSeed"),
                kem_seed: seed("kemSeed"),
            });
            let user = f["user"].as_str().unwrap();
            let steps = f["steps"].as_array().unwrap();
            assert!(steps.len() > 2, "{name} carries its steps");
            for s in steps {
                let mut req = s["request"].as_object().unwrap().clone();
                for v in req.values_mut() {
                    if let Some(chain) = v.as_str().and_then(|x| x.strip_prefix('$')) {
                        *v = f[chain].clone();
                    }
                }
                // A tier's plaintext crosses as bytes (#3247): a `sealTier` step's
                // `plaintextHex` is the command's byte argument, and an `openTier`
                // answer is compared as the `{plaintextHex}` the vector records.
                let got = match s["op"].as_str().unwrap() {
                    "sealTier" => {
                        let pt = req
                            .remove("plaintextHex")
                            .and_then(|v| v.as_str().map(str::to_string))
                            .unwrap();
                        v2_seal_tier_on(
                            &state,
                            &serde_json::Value::Object(req).to_string(),
                            zeroize::Zeroizing::new(hex::decode(pt).unwrap()),
                        )
                    }
                    "openTier" => {
                        v2_open_tier_on(&state, &serde_json::Value::Object(req).to_string()).map(
                            |pt| serde_json::json!({"plaintextHex": hex::encode(pt)}).to_string(),
                        )
                    }
                    op => {
                        req.insert("op".into(), op.into());
                        v2_call_on(&state, user, &serde_json::Value::Object(req).to_string())
                    }
                };
                match (s.get("expect"), s.get("expectCode")) {
                    (Some(want), None) => {
                        let mut got: serde_json::Value = serde_json::from_str(
                            &got.unwrap_or_else(|e| panic!("{name}: {}: {e}", s["name"])),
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
                    (None, Some(want)) => {
                        let err = got.expect_err(&format!("{name}: {} must fail", s["name"]));
                        assert_eq!(
                            code(&err),
                            want.as_str().unwrap(),
                            "{name}: {}: {err}",
                            s["name"]
                        );
                    }
                    _ => panic!("a step has expect or expectCode"),
                }
            }
            state.lock();
        }
    }

    /// file-client.json (#3245): a file sealed by the crate's client sealer on
    /// another device opens through the file commands, the production reader the
    /// webview uses — the literal plaintext and summary, and every negative's
    /// closed code and the evidence step it fails at.
    #[test]
    fn file_client_vector_through_the_file_commands() {
        let f = load("file-client.json");
        let seed = |k: &str| -> [u8; 32] {
            hex::decode(f["device"][k].as_str().unwrap()).unwrap().try_into().unwrap()
        };
        let state = CryptoState::new();
        *state.secrets.lock().unwrap() = Some(device_keys::DeviceSecrets {
            signing_seed: seed("signingSeed"),
            encryption_seed: seed("encryptionSeed"),
            kem_seed: seed("kemSeed"),
        });
        let user = f["user"].as_str().unwrap();
        for step in f["steps"].as_array().unwrap() {
            let mut req = step["request"].as_object().unwrap().clone();
            req.insert("op".into(), step["op"].clone());
            if req.get("chain").is_some() {
                req.insert("chain".into(), f["chain"].clone());
            }
            v2_call_on(&state, user, &serde_json::Value::Object(req).to_string()).unwrap();
        }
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
            let handle_of = |answer: &str| -> String {
                serde_json::from_str::<serde_json::Value>(answer).unwrap()["handle"]
                    .as_str()
                    .unwrap()
                    .to_string()
            };

            // An in-order read.
            let want = &case["expect"]["open"];
            let got = (|| -> serde_json::Value {
                let answer = match file_download_begin_on(&state, &served) {
                    Ok(a) => a,
                    Err(e) => return serde_json::json!({"code": code(&e), "at": "begin"}),
                };
                let h = handle_of(&answer);
                let mut data = Vec::new();
                for (i, s) in segments.iter().enumerate() {
                    match file_download_open_next_on(&state, &h, s) {
                        Ok(d) => data.extend_from_slice(&d),
                        Err(e) => {
                            return serde_json::json!({"code": code(&e), "at": format!("segment {i}")})
                        }
                    }
                }
                match file_download_finish_on(&state, &h) {
                    Ok(()) => serde_json::json!({"code": null, "plaintextHex": hex::encode(data)}),
                    Err(e) => serde_json::json!({"code": code(&e), "at": "finish"}),
                }
            })();
            assert_eq!(&got, want, "{name}: open");

            // Evidence verification.
            let want = &case["expect"]["verify"];
            let got = match file_verify_begin_on(&state, &served) {
                Err(e) => serde_json::json!({"beginCode": code(&e)}),
                Ok(answer) => {
                    let h = handle_of(&answer);
                    for s in &segments {
                        file_verify_feed_on(&state, &h, s).unwrap();
                    }
                    serde_json::from_str(&file_verify_finish_on(&state, &h).unwrap()).unwrap()
                }
            };
            assert_eq!(&got, want, "{name}: verify");
        }
        let positive: serde_json::Value = f["positive"].clone();
        assert_eq!(
            positive["expect"]["open"]["plaintextHex"],
            f["file"]["plaintextHex"],
            "the literal plaintext, not only the crate's own answer"
        );
        // Sessions end with the unlock: a handle begun now is gone after a lock.
        let h = serde_json::from_str::<serde_json::Value>(
            &file_download_begin_on(&state, &positive["served"].to_string()).unwrap(),
        )
        .unwrap()["handle"]
            .as_str()
            .unwrap()
            .to_string();
        state.lock();
        assert!(file_download_open_next_on(&state, &h, &[0; 32]).is_err());
        assert!(file_download_begin_on(&state, &positive["served"].to_string()).is_err());
    }

    /// The upload commands refuse what they must: an unknown handle, a group the
    /// keyring holds no hub for, and a locked device.
    #[test]
    fn the_file_upload_commands_refuse_an_unknown_handle_a_missing_hub_and_a_lock() {
        let f = load("file-client.json");
        let seed = |k: &str| -> [u8; 32] {
            hex::decode(f["device"][k].as_str().unwrap()).unwrap().try_into().unwrap()
        };
        let state = CryptoState::new();
        *state.secrets.lock().unwrap() = Some(device_keys::DeviceSecrets {
            signing_seed: seed("signingSeed"),
            encryption_seed: seed("encryptionSeed"),
            kem_seed: seed("kemSeed"),
        });
        // A locked device and an unknown handle are refused by name.
        let begin = serde_json::json!({
            "hub": f["hub"], "fileId": "c0ffee00d15ea5e0a11ce00decade002", "name": "n",
            "mime": "text/plain", "plaintextSize": 3, "plaintextSha256": "00".repeat(32),
            "groups": [{"kind": "purpose", "subject": "admin"}],
        })
        .to_string();
        assert!(file_upload_next_on(&state, "nope").is_err());
        assert!(file_upload_seal_next_on(&state, "nope", &[1, 2, 3]).is_err());
        assert!(file_upload_finish_on(&state, "nope").is_err());
        // The keyring holds no hub here (nothing was loaded): sealing to a group is refused.
        let err = file_upload_begin_on(&state, &begin).unwrap_err();
        assert!(!err.is_empty());
        state.lock();
        assert_eq!(file_upload_begin_on(&state, &begin).unwrap_err(), locked_err());
    }

    /// thread-key.json's `plaintext` (#4035), computed here apart from the
    /// crate: a signed generation's tier plaintext is
    /// `sk ‖ SHA-256(signing message ‖ signer ‖ u16be(len(signerUser)) ‖ signerUser)`,
    /// and the three refusals it names are `adoptThread` steps that
    /// [`v2_vectors_through_the_v2_call_command`] replays to `decryption_failed`.
    #[test]
    fn thread_key_plaintext_vector_matches_its_formula() {
        use sha2::Digest;
        let f = load("thread-key.json");
        let p = &f["plaintext"];
        let hx = |k: &str| hex::decode(p[k].as_str().unwrap()).unwrap();
        let user = p["signerUser"].as_str().unwrap().as_bytes();
        let mut m = hx("signingMessageHex");
        m.extend_from_slice(&hx("signer"));
        m.extend_from_slice(&u16::try_from(user.len()).unwrap().to_be_bytes());
        m.extend_from_slice(user);
        let commitment = sha2::Sha256::digest(&m).to_vec();
        assert_eq!(commitment, hx("commitmentHex"));
        let pt = hx("plaintextHex");
        assert_eq!((pt.len(), &pt[32..]), (64, &commitment[..]));
        let refusals = strings(&p["refusals"]);
        assert_eq!(refusals.len(), 3);
        for name in &refusals {
            let step = f["steps"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["name"] == name.as_str())
                .unwrap();
            assert_eq!(
                (step["op"].as_str(), step["expectCode"].as_str()),
                (Some("adoptThread"), Some("decryption_failed")),
                "{name}"
            );
        }
    }

    /// hub-chain.json (#2963): every case through the `hub_chain_call` command,
    /// the production reader the webview uses — each positive's head and state
    /// hash, each negative's closed code.
    #[test]
    fn hub_chain_vectors_through_the_hub_chain_call_command() {
        let f = load("hub-chain.json");
        let chain = f["chain"].as_array().unwrap();
        let input = |c: &serde_json::Value| {
            let n = c["prefix"].as_u64().unwrap() as usize;
            let mut links: Vec<serde_json::Value> = chain[..n].to_vec();
            links.extend(c["append"].as_array().unwrap().iter().cloned());
            let mut req =
                serde_json::json!({"op": "verify", "links": links, "userChains": f["userChains"]});
            if let Some(a) = c.get("anchor") {
                req["anchor"] = a.clone();
            }
            req.to_string()
        };
        for p in f["positives"].as_array().unwrap() {
            let v: serde_json::Value =
                serde_json::from_str(&hub_chain_call(input(p)).unwrap()).unwrap();
            assert_eq!(v["head"], p["expect"]["head"], "{}", p["name"]);
            assert_eq!(v["stateHash"], p["expect"]["stateHash"], "{}", p["name"]);
        }
        let negatives = f["negatives"].as_array().unwrap();
        assert_eq!(negatives.len(), 61);
        for n in negatives {
            let err = hub_chain_call(input(n)).unwrap_err();
            assert_eq!(
                code(&err),
                n["expect"].as_str().unwrap(),
                "{}: {err}",
                n["name"]
            );
        }
    }

    /// device-binding.json (#2496): every case through the
    /// `sigchain_verify_users` command — the multi-user verifier, which verifies
    /// each chain and refuses cross-user key reuse — asserting each positive's
    /// active device keys and each negative's closed code.
    #[test]
    fn device_binding_vectors_through_the_verify_users_command() {
        let f = load("device-binding.json");
        let chains = |c: &serde_json::Value| c["chains"].to_string();
        for p in f["positives"].as_array().unwrap() {
            let states = sigchain_verify_users(chains(p)).unwrap();
            let keys: Vec<serde_json::Value> = states
                .as_array()
                .unwrap()
                .iter()
                .map(|st| st["activeDeviceKeys"].clone())
                .collect();
            assert_eq!(serde_json::Value::Array(keys), p["expect"], "{}", p["name"]);
        }
        let negatives = f["negatives"].as_array().unwrap();
        assert_eq!(negatives.len(), 9);
        for n in negatives {
            let err = sigchain_verify_users(chains(n)).unwrap_err();
            assert_eq!(
                code(&err),
                n["expect"].as_str().unwrap(),
                "{}: {err}",
                n["name"]
            );
        }
    }

    /// A new device's genesis, built by `user_init_payload_from_state`, names
    /// the X-Wing key the device holds, and a chain naming it verifies.
    #[test]
    fn the_genesis_names_the_devices_own_xwing_key() {
        let pin = "12345678";
        let blob = device_keys::generate_device_keys("genesis-desktop", pin).unwrap();
        let secrets = device_keys::unlock_device_keys(&blob, pin).unwrap();
        let ds = blob.state.clone();
        let state = CryptoState::new();
        state.load_secrets_for_test(secrets, ds.clone());

        let payload = state.user_init_payload().unwrap();
        let genesis = state
            .with_secrets(|s| {
                sigchain::create_sigchain_link(
                    s,
                    "g",
                    &ds.device_id,
                    1,
                    None,
                    "2026-11-26T00:00:00Z",
                    &payload,
                )
                .map_err(err_str)
            })
            .unwrap();
        let verified = sigchain_verify(serde_json::to_string(&vec![genesis]).unwrap()).unwrap();
        assert_eq!(
            verified["activeDeviceKeys"][0]["encryptionPubkey"],
            serde_json::json!(ds.kem_pubkey_hex)
        );
    }

    #[test]
    fn event_keys_are_held_only_while_unlocked() {
        let f = load("server-event.json");
        let keys: Vec<ServerEventKey> = serde_json::from_value(f["heldKeys"].clone()).unwrap();
        let state = CryptoState::new();
        assert_eq!(state.hold_event_keys(&keys), Err(locked_err()));

        state.generate_ephemeral("temp").unwrap();
        state.hold_event_keys(&keys).unwrap();
        state.lock();
        assert_eq!(state.hold_event_keys(&keys), Err(locked_err()));

        let frame = &f["frames"][0];
        let opened = state.open_server_event_json(
            frame["hubId"].as_str().unwrap(),
            frame["kind"].as_u64().unwrap() as u32,
            frame["epoch"].as_u64().unwrap(),
            frame["payload"].as_str().unwrap(),
        );
        assert!(opened.unwrap_err().starts_with("no_event_key"));
    }

    #[test]
    fn every_server_event_vector_opens_or_fails_with_its_code() {
        let f = load("server-event.json");
        let state = CryptoState::new();
        let keys: Vec<ServerEventKey> = serde_json::from_value(f["heldKeys"].clone()).unwrap();
        *state.event_keys.lock().unwrap() = EventKeyring::from_keys(&keys).unwrap();
        let open = |v: &serde_json::Value| {
            state.open_server_event_json(
                v["hubId"].as_str().unwrap(),
                v["kind"].as_u64().unwrap() as u32,
                v["epoch"].as_u64().unwrap(),
                v["payload"].as_str().unwrap(),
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
            "a member of hub A opens hub A's frames and nothing else"
        );
        for n in f["negatives"].as_array().unwrap() {
            let err = open(n).expect_err(n["name"].as_str().unwrap());
            assert_eq!(
                code(&err),
                n["expect"].as_str().unwrap(),
                "{}: {err}",
                n["name"]
            );
        }
    }

    /// The webview may open exactly the allow-listed shapes; every other shape is
    /// refused by the gate before HPKE runs, though Rust itself opens it.
    #[test]
    fn every_hpke_wrap_vector_opens_through_the_gate_or_is_refused_by_it() {
        let f = load("hpke-wrap.json");
        let seed: [u8; 32] = hex::decode(f["recipientSecretHex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let secrets = device_keys::DeviceSecrets {
            signing_seed: random_key(),
            encryption_seed: seed,
            kem_seed: random_key(),
        };
        let ds = device_keys::DeviceKeyState {
            device_id: "v2-vectors".into(),
            signing_pubkey_hex: hex::encode(secrets.signing_pubkey().to_bytes()),
            encryption_pubkey_hex: hex::encode(secrets.encryption_pubkey().to_bytes()),
            kem_pubkey_hex: hex::encode(secrets.kem_pubkey()),
        };
        let state = CryptoState::new();
        state.load_secrets_for_test(secrets, ds);
        for p in f["positives"].as_array().unwrap() {
            let shape: Shape = serde_json::from_value(p["shape"].clone()).unwrap();
            let fields = strings(&p["aadFields"]);
            let env: hpke_envelope::HpkeEnvelope =
                serde_json::from_value(p["envelope"].clone()).unwrap();
            let want = p["plaintextHex"].as_str().unwrap();
            if WEBVIEW_OPENABLE_SHAPES.contains(&shape) {
                assert_eq!(
                    state.shape_open_for_webview(shape, &fields, &env).unwrap(),
                    want
                );
            } else {
                let err = state
                    .shape_open_for_webview(shape, &fields, &env)
                    .unwrap_err();
                assert!(
                    err.contains("not openable from the webview"),
                    "{shape:?}: {err}"
                );
                assert_eq!(
                    hex::encode(&*state.shape_open(shape, &fields, &env).unwrap()),
                    want
                );
            }
        }
        for n in f["negatives"].as_array().unwrap() {
            let shape: Shape = serde_json::from_value(n["shape"].clone()).unwrap();
            let env: hpke_envelope::HpkeEnvelope =
                serde_json::from_value(n["envelope"].clone()).unwrap();
            let err = shape::open_from(&seed, shape, &strings(&n["aadFields"]), &env).unwrap_err();
            assert_eq!(err.code(), n["expect"].as_str().unwrap(), "{}", n["name"]);
            // ...and the desktop's own reader refuses the same bytes, same code.
            let err = state
                .shape_open(shape, &strings(&n["aadFields"]), &env)
                .unwrap_err();
            assert_eq!(
                code(&err),
                n["expect"].as_str().unwrap(),
                "{}: {err}",
                n["name"]
            );
        }
    }
}

#[cfg(test)]
mod stored_record_conformance_tests {
    use super::*;
    use aes_gcm::{
        Aes256Gcm, Nonce,
        aead::{Aead, KeyInit, Payload},
    };
    use llamenos_core::labels::{LABEL_CALL_META, LABEL_MESSAGE};

    const FIXTURE: &str =
        include_str!("../../../packages/crypto/tests/fixtures/stored-record-vectors.json");

    /// The shape a stored record's label names.
    fn shape_of(label: &str) -> Shape {
        if label == LABEL_MESSAGE {
            Shape::MessageKey
        } else if label == LABEL_CALL_META {
            Shape::CallMetaKey
        } else {
            panic!("no stored-record shape for {label}")
        }
    }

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
        reader_envelopes: Vec<FixtureEnvelope>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureEnvelope {
        pubkey: String,
        enc: String,
        ct: String,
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

    /// A CryptoState unlocked with the fixture reader's X25519 secret.
    fn state_for(reader: &FixtureReader) -> CryptoState {
        // The reader's X25519 secret is a published known-answer vector from
        // the shared fixture (not production key material).
        let encryption_seed: [u8; 32] = hex::decode(&reader.x25519_secret_hex)
            .unwrap()
            .try_into()
            .expect("fixture x25519 secret is 32 bytes");
        // The signing seed is irrelevant to these vectors: draw it at random.
        let signing_seed: [u8; 32] = Aes256Gcm::generate_key(aes_gcm::aead::OsRng).into();
        let secrets = device_keys::DeviceSecrets {
            signing_seed,
            encryption_seed,
            kem_seed: random_key(),
        };
        let ds = device_keys::DeviceKeyState {
            device_id: format!("vector-{}", reader.name),
            signing_pubkey_hex: hex::encode(secrets.signing_pubkey().to_bytes()),
            encryption_pubkey_hex: hex::encode(secrets.encryption_pubkey().to_bytes()),
            kem_pubkey_hex: hex::encode(secrets.kem_pubkey()),
        };
        assert_eq!(
            ds.encryption_pubkey_hex, reader.x25519_pubkey_hex,
            "the fixture's published pubkey must be the one its secret derives"
        );
        let state = CryptoState::new();
        state.load_secrets_for_test(secrets, ds);
        state
    }

    /// The webview's `aesGcmDecrypt(.., aadHex)`: nonce(12) || ciphertext+tag.
    fn aes_gcm_decrypt(
        encrypted_content_hex: &str,
        key_hex: &str,
        aad: &[u8],
    ) -> Result<String, String> {
        let data = hex::decode(encrypted_content_hex).map_err(err_str)?;
        let key_bytes = hex::decode(key_hex).map_err(err_str)?;
        let cipher = Aes256Gcm::new_from_slice(&key_bytes).map_err(err_str)?;
        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&data[..12]),
                Payload {
                    msg: &data[12..],
                    aad,
                },
            )
            .map_err(|_| "AES-256-GCM open failed".to_string())?;
        String::from_utf8(plaintext).map_err(err_str)
    }

    /// The desktop production reader for a stored record: the wire envelope →
    /// `shape_open_for_webview` (the inner half of `shape_open_from_state`) →
    /// AES-256-GCM in the webview under the AAD `shape_content_aad` returns.
    fn open_record_as(
        state: &CryptoState,
        rec: &FixtureRecord,
        reader: &FixtureReader,
        shape: Shape,
    ) -> Result<String, String> {
        let wire = rec
            .reader_envelopes
            .iter()
            .find(|e| e.pubkey == reader.x25519_pubkey_hex)
            .expect("the fixture sealed no envelope to this reader");
        let envelope = hpke_envelope::HpkeEnvelope {
            enc: wire.enc.clone(),
            ct: wire.ct.clone(),
        };
        let key_hex = state.shape_open_for_webview(shape, &[], &envelope)?;
        let aad = hex::decode(shape_content_aad(shape)?).map_err(err_str)?;
        aes_gcm_decrypt(&rec.encrypted_content, &key_hex, &aad)
    }

    #[test]
    fn the_fixture_declares_the_stored_record_aad_as_empty() {
        let f = fixture();
        assert_eq!(f.aad_hex.content, "");
        assert_eq!(f.aad_hex.key_wrap, "");
        for label in [LABEL_MESSAGE, LABEL_CALL_META] {
            let rec = record(&f, label);
            assert_eq!(rec.reader_envelopes.len(), f.readers.len(), "{}", rec.name);
        }
        // The stored-record shapes carry no content AAD either.
        assert_eq!(shape_content_aad(Shape::MessageKey).unwrap(), "");
        assert_eq!(shape_content_aad(Shape::CallMetaKey).unwrap(), "");
    }

    #[test]
    fn every_reader_opens_the_server_written_records() {
        let f = fixture();
        for reader in &f.readers {
            let state = state_for(reader);
            for label in [LABEL_MESSAGE, LABEL_CALL_META] {
                let rec = record(&f, label);
                assert_eq!(
                    open_record_as(&state, rec, reader, shape_of(label)).unwrap_or_else(
                        |e| panic!("{} cannot open {}: {e}", reader.name, rec.name)
                    ),
                    rec.plaintext,
                    "{} opened {} but the plaintext differs",
                    reader.name,
                    rec.name
                );
            }
        }
    }

    /// A stored record does not open as another shape — not as the other stored
    /// record, and not as a note (the canonical-AAD shape, the #1927 defect).
    #[test]
    fn a_server_written_record_opens_as_its_own_shape_only() {
        let f = fixture();
        let reader = &f.readers[0];
        let state = state_for(reader);
        for (label, wrong) in [
            (LABEL_MESSAGE, Shape::CallMetaKey),
            (LABEL_CALL_META, Shape::MessageKey),
            (LABEL_MESSAGE, Shape::NoteKey),
        ] {
            let rec = record(&f, label);
            assert!(
                open_record_as(&state, rec, reader, wrong).is_err(),
                "{} opened as {wrong:?}",
                rec.name
            );
        }
    }
}

// ── IPC surface: nothing here hands a long-lived secret to the webview ──
//
// These tests call the same `CryptoState` methods the `#[tauri::command]`
// wrappers delegate to. Every denial test seals the envelope under the denied
// label FIRST, so the refusal can only come from the allow-list — a plain label
// mismatch would fail for the wrong reason and prove nothing.
#[cfg(test)]
mod ipc_surface_tests {
    use super::*;
    use llamenos_core::labels::LABEL_HUB_KEY_WRAP;

    struct TestDevice {
        state: CryptoState,
        encryption_seed: [u8; 32],
        encryption_pubkey_hex: String,
        signing_pubkey_hex: String,
    }

    fn device() -> TestDevice {
        let signing_seed = random_key();
        let encryption_seed = random_key();
        let secrets = device_keys::DeviceSecrets {
            signing_seed,
            encryption_seed,
            kem_seed: random_key(),
        };
        let ds = device_keys::DeviceKeyState {
            device_id: "ipc-surface-test".into(),
            signing_pubkey_hex: hex::encode(secrets.signing_pubkey().to_bytes()),
            encryption_pubkey_hex: hex::encode(secrets.encryption_pubkey().to_bytes()),
            kem_pubkey_hex: hex::encode(secrets.kem_pubkey()),
        };
        let state = CryptoState::new();
        let (encryption_pubkey_hex, signing_pubkey_hex) = (
            ds.encryption_pubkey_hex.clone(),
            ds.signing_pubkey_hex.clone(),
        );
        state.load_secrets_for_test(secrets, ds);
        TestDevice {
            state,
            encryption_seed,
            encryption_pubkey_hex,
            signing_pubkey_hex,
        }
    }

    fn fields(shape: Shape) -> Vec<String> {
        (0..shape.arity()).map(|i| format!("f{i}")).collect()
    }

    fn seal(dev: &TestDevice, plaintext: &[u8], shape: Shape) -> hpke_envelope::HpkeEnvelope {
        shape::seal_to(&dev.encryption_pubkey_hex, shape, &fields(shape), plaintext).unwrap()
    }

    /// The offline queue and drafts are per-device: they must seal and open with
    /// NO group epoch held — a device that belongs to no hub yet, or that no
    /// admin has granted an epoch. Sealing them under hub key material made
    /// every queued write vanish on restart.
    #[test]
    fn device_local_seal_needs_no_hub_key_material() {
        use llamenos_core::labels::{HKDF_CONTEXT_DRAFTS, LABEL_OFFLINE_QUEUE};
        let dev = device();
        for purpose in [LABEL_OFFLINE_QUEUE, HKDF_CONTEXT_DRAFTS] {
            let sealed = dev
                .state
                .seal_device_local_hex("[{\"id\":\"op\"}]", purpose)
                .unwrap();
            let opened = dev.state.open_device_local_hex(&sealed, purpose).unwrap();
            assert_eq!(opened, "[{\"id\":\"op\"}]");
        }
    }

    /// The key is derived from the device's X25519 seed, so a ciphertext
    /// survives a lock/unlock of the same device and opens for no other.
    #[test]
    fn device_local_seal_is_bound_to_this_device() {
        use llamenos_core::labels::LABEL_OFFLINE_QUEUE;
        let dev = device();
        let sealed = dev
            .state
            .seal_device_local_hex("queue", LABEL_OFFLINE_QUEUE)
            .unwrap();
        let packed = hex::decode(&sealed).unwrap();
        let opened =
            encryption::open_device_local(&packed, LABEL_OFFLINE_QUEUE, &dev.encryption_seed)
                .unwrap();
        assert_eq!(opened.as_slice(), b"queue");
        assert!(
            device()
                .state
                .open_device_local_hex(&sealed, LABEL_OFFLINE_QUEUE)
                .is_err()
        );
    }

    #[test]
    fn device_local_seal_refuses_a_locked_state_and_a_foreign_purpose() {
        use llamenos_core::labels::LABEL_OFFLINE_QUEUE;
        assert!(
            CryptoState::new()
                .seal_device_local_hex("queue", LABEL_OFFLINE_QUEUE)
                .is_err()
        );
        let dev = device();
        assert!(
            dev.state
                .seal_device_local_hex("x", LABEL_HUB_KEY_WRAP)
                .is_err()
        );
    }

    #[test]
    fn open_returns_the_plaintext_for_every_webview_openable_shape() {
        let dev = device();
        for &shape in WEBVIEW_OPENABLE_SHAPES {
            let env = seal(&dev, &[9u8; 32], shape);
            assert_eq!(
                dev.state
                    .shape_open_for_webview(shape, &fields(shape), &env)
                    .unwrap(),
                hex::encode([9u8; 32]),
                "{shape:?}"
            );
        }
    }

    /// Every shape outside the allow-list is refused even though the envelope
    /// IS valid for it — so the refusal can only come from the gate.
    #[test]
    fn open_refuses_the_hub_key_puk_recovery_and_audit_envelopes() {
        let dev = device();
        for shape in Shape::ALL {
            if WEBVIEW_OPENABLE_SHAPES.contains(&shape) {
                continue;
            }
            let env = seal(&dev, &[7u8; 32], shape);
            assert!(
                shape::open_from(&dev.encryption_seed, shape, &fields(shape), &env).is_ok(),
                "{shape:?}: the envelope must be valid, or the test proves nothing"
            );
            let err = dev
                .state
                .shape_open_for_webview(shape, &fields(shape), &env)
                .unwrap_err();
            assert!(
                err.contains("not openable from the webview"),
                "{shape:?}: {err}"
            );
        }
    }

    /// The recovery group's PUK seed goes from HPKE straight into the state's
    /// PUK slot and is never answered (#4041); the recovery group key is
    /// one-shot whether or not the envelope opens.
    #[test]
    fn recovery_group_load_puk_seed_loads_the_seed_into_state_and_spends_the_key() {
        let state = CryptoState::new();
        let secret: [u8; 32] = rand::rngs::OsRng.r#gen();
        let public = x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(secret));
        let seed = [0x5au8; 32];
        let env = shape::seal_to(
            &hex::encode(public.as_bytes()),
            Shape::RecoveryPukSeed,
            &[],
            &seed,
        )
        .unwrap();
        let env_json = serde_json::to_string(&env).unwrap();

        // No key loaded: refused, nothing loaded.
        assert!(state.load_recovery_puk_seed(&env_json).is_err());
        assert!(state.puk_seed.lock().unwrap().is_none());

        *state.recovery_group_key.lock().unwrap() = Some(zeroize::Zeroizing::new(secret.to_vec()));
        state.load_recovery_puk_seed(&env_json).unwrap();
        assert_eq!(**state.puk_seed.lock().unwrap().as_ref().unwrap(), seed);
        assert!(
            state.recovery_group_key.lock().unwrap().is_none(),
            "the key is one-shot"
        );

        // A wrong envelope still spends the key and leaves the loaded seed alone.
        *state.recovery_group_key.lock().unwrap() = Some(zeroize::Zeroizing::new(secret.to_vec()));
        let other = shape::seal_to(
            &hex::encode(public.as_bytes()),
            Shape::HubKey,
            &[],
            &[1u8; 32],
        )
        .unwrap();
        assert!(
            state
                .load_recovery_puk_seed(&serde_json::to_string(&other).unwrap())
                .is_err()
        );
        assert!(state.recovery_group_key.lock().unwrap().is_none());
        assert_eq!(**state.puk_seed.lock().unwrap().as_ref().unwrap(), seed);
    }

    fn fresh_nonce() -> String {
        let bytes: [u8; 16] = rand::rngs::OsRng.r#gen();
        hex::encode(bytes)
    }

    #[test]
    fn ws_challenge_signature_is_bound_to_the_label_pubkey_nonce_and_timestamp() {
        let dev = device();
        let (nonce, other_nonce) = (fresh_nonce(), fresh_nonce());
        let ts = 1_700_000_000;
        let sig = dev.state.ws_challenge_signature(&nonce, ts).unwrap();
        let sig_bytes = hex::decode(&sig).unwrap();
        let verify = |message: String| {
            device_keys::verify_signature(message.as_bytes(), &sig_bytes, &dev.signing_pubkey_hex)
                .unwrap_or(false)
        };
        assert!(verify(format!(
            "{LABEL_WS_CHALLENGE}:{}:{nonce}:{ts}",
            dev.signing_pubkey_hex
        )));
        assert!(!verify(format!(
            "{LABEL_WS_CHALLENGE}:{}:{nonce}:{}",
            dev.signing_pubkey_hex,
            ts + 1
        )));
        assert!(!verify(format!(
            "{LABEL_WS_CHALLENGE}:{}:{other_nonce}:{ts}",
            dev.signing_pubkey_hex
        )));
    }

    #[test]
    fn a_locked_device_signs_nothing() {
        let locked = CryptoState::new();
        assert!(locked.ws_challenge_signature(&fresh_nonce(), 1).is_err());
    }

    #[test]
    fn recovery_group_create_seals_every_share_and_returns_no_plaintext() {
        let holders: Vec<TestDevice> = (0..3).map(|_| device()).collect();
        let pubkeys: Vec<String> = holders
            .iter()
            .map(|h| h.encryption_pubkey_hex.clone())
            .collect();
        let out = recovery_group_create(3, 2, pubkeys).unwrap();

        let keys: Vec<&String> = out.as_object().unwrap().keys().collect();
        assert!(
            !keys.iter().any(|k| *k == "shares"),
            "plaintext shares must not be returned, got keys {keys:?}"
        );

        let envelopes = out["shareEnvelopes"].as_array().unwrap();
        assert_eq!(envelopes.len(), 3);
        // Each holder can open exactly its own envelope, and two shares rebuild
        // the group key whose public half was returned.
        let mut shares = Vec::new();
        for (holder, env) in holders.iter().zip(envelopes).take(2) {
            let env: hpke_envelope::HpkeEnvelope = serde_json::from_value(env.clone()).unwrap();
            let plain = shape::open_from_hex(
                &hex::encode(holder.encryption_seed),
                Shape::RecoveryGroupShare,
                &[],
                &env,
            )
            .map(|p| p.to_vec())
            .unwrap();
            shares.push(shamir::Share {
                x: plain[0],
                y: plain[1..].to_vec(),
            });
        }
        let group_secret = shamir::combine(&shares, 2).unwrap();
        let secret: [u8; 32] = group_secret.try_into().unwrap();
        let public = x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(secret));
        assert_eq!(
            out["publicKeyHex"].as_str().unwrap(),
            hex::encode(public.as_bytes())
        );
        assert_eq!(out["commitments"].as_array().unwrap().len(), 3);

        // Holder 0 cannot open holder 1's envelope.
        let other: hpke_envelope::HpkeEnvelope =
            serde_json::from_value(envelopes[1].clone()).unwrap();
        assert!(
            shape::open_from_hex(
                &hex::encode(holders[0].encryption_seed),
                Shape::RecoveryGroupShare,
                &[],
                &other
            )
            .map(|p| p.to_vec())
            .is_err()
        );
    }

    #[test]
    fn recovery_group_create_needs_one_holder_pubkey_per_share() {
        let holders: Vec<TestDevice> = (0..2).map(|_| device()).collect();
        let pubkeys: Vec<String> = holders
            .iter()
            .map(|h| h.encryption_pubkey_hex.clone())
            .collect();
        assert!(recovery_group_create(3, 2, pubkeys).is_err());
    }

    #[test]
    fn recovery_share_contribution_reseals_the_share_without_exposing_it() {
        let holder = device();
        let recovering = device();
        let created = recovery_group_create(
            3,
            2,
            vec![
                holder.encryption_pubkey_hex.clone(),
                device().encryption_pubkey_hex,
                device().encryption_pubkey_hex,
            ],
        )
        .unwrap();
        let held: hpke_envelope::HpkeEnvelope =
            serde_json::from_value(created["shareEnvelopes"][0].clone()).unwrap();
        let commitment = created["commitments"][0].as_str().unwrap().to_string();

        let out = holder
            .state
            .recovery_share_contribution(
                &held,
                commitment.clone(),
                &session("sess-1", "verified", &recovering.encryption_pubkey_hex),
            )
            .unwrap();
        let keys: Vec<&String> = out.as_object().unwrap().keys().collect();
        assert_eq!(
            keys.len(),
            2,
            "only the sealed share and its signature: {keys:?}"
        );

        // The recovering device opens the contribution under the contribution
        // label with the session-bound AAD, and gets back the holder's own share.
        let encrypted = out["encryptedShare"].as_str().unwrap();
        let contribution: hpke_envelope::HpkeEnvelope = serde_json::from_str(encrypted).unwrap();
        let aad = ["sess-1".to_string(), holder.signing_pubkey_hex.clone()];
        let opened = shape::open_from_hex(
            &hex::encode(recovering.encryption_seed),
            Shape::RecoveryShareContribution,
            &aad,
            &contribution,
        )
        .map(|p| p.to_vec())
        .unwrap();
        assert_eq!(
            shamir_commit(opened[0], hex::encode(&opened[1..])).unwrap(),
            commitment
        );
        assert!(
            shape::open_from_hex(
                &hex::encode(recovering.encryption_seed),
                Shape::RecoveryShareContribution,
                &["sess-2".to_string(), "wrong".to_string()],
                &contribution
            )
            .map(|p| p.to_vec())
            .is_err()
        );

        let signature = hex::decode(out["signature"].as_str().unwrap()).unwrap();
        let signed = format!("{LABEL_RECOVERY_SHARE_CONTRIBUTE}:sess-1:{encrypted}");
        assert!(
            device_keys::verify_signature(
                signed.as_bytes(),
                &signature,
                &holder.signing_pubkey_hex
            )
            .unwrap()
        );
    }

    #[test]
    fn recovery_share_contribution_refuses_a_share_that_fails_its_commitment() {
        let holder = device();
        let recovering = device();
        let created = recovery_group_create(
            3,
            2,
            vec![
                holder.encryption_pubkey_hex.clone(),
                device().encryption_pubkey_hex,
                device().encryption_pubkey_hex,
            ],
        )
        .unwrap();
        let held: hpke_envelope::HpkeEnvelope =
            serde_json::from_value(created["shareEnvelopes"][0].clone()).unwrap();
        // Commitment of a DIFFERENT share.
        let wrong = created["commitments"][1].as_str().unwrap().to_string();
        let err = holder
            .state
            .recovery_share_contribution(
                &held,
                wrong,
                &session("sess-1", "verified", &recovering.encryption_pubkey_hex),
            )
            .unwrap_err();
        assert!(err.contains("commitment"), "{err}");
    }

    #[test]
    fn recovery_share_liveness_proof_verifies_only_against_its_own_share() {
        let holder = device();
        let other = device();
        let created = recovery_group_create(
            3,
            2,
            vec![
                holder.encryption_pubkey_hex.clone(),
                other.encryption_pubkey_hex.clone(),
                device().encryption_pubkey_hex,
            ],
        )
        .unwrap();
        let keys = created["livenessPublicKeys"].as_array().unwrap();
        assert_eq!(keys.len(), 3);
        let key = |i: usize| -> [u8; 32] {
            hex::decode(keys[i].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap()
        };
        let held: hpke_envelope::HpkeEnvelope =
            serde_json::from_value(created["shareEnvelopes"][0].clone()).unwrap();
        let challenge = [9u8; 32];
        let proof = holder
            .state
            .recovery_share_liveness_proof(&held, "hub-1", &hex::encode(challenge))
            .unwrap();
        let sig: [u8; 64] = hex::decode(proof).unwrap().try_into().unwrap();

        assert!(recovery_liveness::verify_liveness_proof(
            &key(0),
            "hub-1",
            &holder.signing_pubkey_hex,
            &challenge,
            &sig
        ));
        // Not another holder's key, hub, or identity.
        assert!(!recovery_liveness::verify_liveness_proof(
            &key(1),
            "hub-1",
            &holder.signing_pubkey_hex,
            &challenge,
            &sig
        ));
        assert!(!recovery_liveness::verify_liveness_proof(
            &key(0),
            "hub-2",
            &holder.signing_pubkey_hex,
            &challenge,
            &sig
        ));
        assert!(!recovery_liveness::verify_liveness_proof(
            &key(0),
            "hub-1",
            &other.signing_pubkey_hex,
            &challenge,
            &sig
        ));
        // A device that does not hold the share cannot open it to prove anything.
        assert!(
            other
                .state
                .recovery_share_liveness_proof(&held, "hub-1", &hex::encode(challenge))
                .is_err()
        );
    }

    /// The server's record of a session, as `fetch_json` would hand it over.
    fn session(id: &str, status: &str, new_device_pubkey: &str) -> RecoverySession {
        serde_json::from_value(serde_json::json!({
            "sessionId": id,
            "status": status,
            "newDevicePubkey": new_device_pubkey,
            // The rest of the response is ignored, not trusted.
            "userPubkey": "ignored",
        }))
        .unwrap()
    }

    #[test]
    fn recovery_share_contribution_seals_to_the_session_key_and_no_other() {
        // The recipient is whatever the server's session says. There is no
        // parameter through which a caller can substitute a key of its own, so
        // the attacker's key never opens the contribution.
        let holder = device();
        let recovering = device();
        let attacker = device();
        let created = recovery_group_create(
            3,
            2,
            vec![
                holder.encryption_pubkey_hex.clone(),
                device().encryption_pubkey_hex,
                device().encryption_pubkey_hex,
            ],
        )
        .unwrap();
        let held: hpke_envelope::HpkeEnvelope =
            serde_json::from_value(created["shareEnvelopes"][0].clone()).unwrap();
        let commitment = created["commitments"][0].as_str().unwrap().to_string();

        let out = holder
            .state
            .recovery_share_contribution(
                &held,
                commitment,
                &session("sess-1", "active", &recovering.encryption_pubkey_hex),
            )
            .unwrap();
        let contribution: hpke_envelope::HpkeEnvelope =
            serde_json::from_str(out["encryptedShare"].as_str().unwrap()).unwrap();
        let aad = ["sess-1".to_string(), holder.signing_pubkey_hex.clone()];
        assert!(
            shape::open_from_hex(
                &hex::encode(recovering.encryption_seed),
                Shape::RecoveryShareContribution,
                &aad,
                &contribution
            )
            .map(|p| p.to_vec())
            .is_ok()
        );
        assert!(
            shape::open_from_hex(
                &hex::encode(attacker.encryption_seed),
                Shape::RecoveryShareContribution,
                &aad,
                &contribution
            )
            .map(|p| p.to_vec())
            .is_err()
        );
    }

    #[test]
    fn recovery_share_contribution_refuses_sessions_the_server_would_not_accept() {
        let holder = device();
        let recovering = device();
        let created = recovery_group_create(
            3,
            2,
            vec![
                holder.encryption_pubkey_hex.clone(),
                device().encryption_pubkey_hex,
                device().encryption_pubkey_hex,
            ],
        )
        .unwrap();
        let held: hpke_envelope::HpkeEnvelope =
            serde_json::from_value(created["shareEnvelopes"][0].clone()).unwrap();
        let commitment = created["commitments"][0].as_str().unwrap().to_string();
        for status in ["pending", "completed", "expired", "cancelled"] {
            let err = holder
                .state
                .recovery_share_contribution(
                    &held,
                    commitment.clone(),
                    &session("sess-1", status, &recovering.encryption_pubkey_hex),
                )
                .unwrap_err();
            assert!(err.contains(status), "{err}");
        }
    }

    #[test]
    fn recovery_session_ids_cannot_steer_the_request_path() {
        assert!(is_session_id("0b9f3c52-6d1e-4a77-9a0c-0f2f6a1d9e11"));
        for bad in [
            "",
            "../hubs",
            "a/b",
            "a?x=1",
            "a#b",
            "a b",
            "a%2f",
            &"x".repeat(65),
        ] {
            assert!(!is_session_id(bad), "{bad:?} must be refused");
        }
    }

    // ── Shamir: one implementation, one commitment format (#2764) ──────────

    /// `SHA-256("llamenos:shamir-commit:v1" || 0x07 || 0102..10)`, computed
    /// outside Rust. Pinned so the commitment cannot drift back to the bare
    /// `SHA-256(x || y)` desktop used to emit — a value iOS/Android would
    /// never accept, and one with no domain separation.
    const COMMIT_VECTOR_X: u8 = 7;
    const COMMIT_VECTOR_Y_HEX: &str = "0102030405060708090a0b0c0d0e0f10";
    const COMMIT_VECTOR: &str = "5a46e2f7c18caaa8227164f370875bcea284606ed6abe0dc1d1fb8cc0dff2db5";
    /// The retired desktop format: `SHA-256(x || y)`, no label.
    const UNLABELLED_COMMIT_VECTOR: &str =
        "504b8fe1342d38eb394453eb2b208a5532d442ba129731c8e001bd8b39480565";

    #[test]
    fn shamir_commit_is_the_domain_separated_commitment_every_platform_uses() {
        assert_eq!(
            shamir_commit(COMMIT_VECTOR_X, COMMIT_VECTOR_Y_HEX.into()).unwrap(),
            COMMIT_VECTOR
        );
        assert_ne!(COMMIT_VECTOR, UNLABELLED_COMMIT_VECTOR);
        // The retired un-labelled commitment no longer verifies.
        assert!(
            !shamir_verify(
                COMMIT_VECTOR_X,
                COMMIT_VECTOR_Y_HEX.into(),
                UNLABELLED_COMMIT_VECTOR.into()
            )
            .unwrap()
        );
    }

    #[test]
    fn a_commitment_made_by_the_crate_verifies_on_desktop_and_back() {
        // What iOS/Android produce (`mobile_shamir_commit` → `shamir::commit`)
        // is accepted by the desktop command...
        let shares = shamir::split(b"0123456789abcdef0123456789abcdef", 3, 2).unwrap();
        for share in &shares {
            let crate_commitment = hex::encode(shamir::commit(share));
            let y_hex = hex::encode(&share.y);
            assert!(shamir_verify(share.x, y_hex.clone(), crate_commitment.clone()).unwrap());
            // ...and what desktop produces is accepted by the crate.
            assert_eq!(
                shamir_commit(share.x, y_hex.clone()).unwrap(),
                crate_commitment
            );
            let desktop: [u8; 32] = hex::decode(shamir_commit(share.x, y_hex.clone()).unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            assert!(shamir::verify(share, &desktop));

            // Tampering with either coordinate, or the commitment, fails.
            let mut other_y = share.y.clone();
            other_y[0] ^= 1;
            assert!(
                !shamir_verify(share.x, hex::encode(&other_y), crate_commitment.clone()).unwrap()
            );
            assert!(
                !shamir_verify(share.x ^ 0x10, y_hex.clone(), crate_commitment.clone()).unwrap()
            );
            assert!(!shamir_verify(share.x, y_hex.clone(), "00".repeat(32)).unwrap());
            assert!(
                !shamir_verify(share.x, y_hex, "00".repeat(31)).unwrap(),
                "short commitment"
            );
        }
    }

    #[test]
    fn recovery_group_commitments_are_the_crates_commitments_for_the_sealed_shares() {
        let holders: Vec<TestDevice> = (0..3).map(|_| device()).collect();
        let pubkeys: Vec<String> = holders
            .iter()
            .map(|h| h.encryption_pubkey_hex.clone())
            .collect();
        let out = recovery_group_create(3, 2, pubkeys).unwrap();
        let commitments = out["commitments"].as_array().unwrap();
        for ((holder, env), commitment) in holders
            .iter()
            .zip(out["shareEnvelopes"].as_array().unwrap())
            .zip(commitments)
        {
            let env: hpke_envelope::HpkeEnvelope = serde_json::from_value(env.clone()).unwrap();
            let plain = shape::open_from_hex(
                &hex::encode(holder.encryption_seed),
                Shape::RecoveryGroupShare,
                &[],
                &env,
            )
            .map(|p| p.to_vec())
            .unwrap();
            let share = shamir::Share {
                x: plain[0],
                y: plain[1..].to_vec(),
            };
            let expected: [u8; 32] = hex::decode(commitment.as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            assert!(
                shamir::verify(&share, &expected),
                "a commitment the group returned does not verify under the crate"
            );
        }
    }

    // ── Hub field / event: the crate's AES-GCM, not a desktop copy (#2766) ──

    // ── Provisioning: the signed claim, not a bare pubkey (#2765, #1865) ───

    /// A new device (`new_device`) mid-link and the primary's bundle for it.
    fn provisioning_room() -> (
        CryptoState,
        device_keys::DeviceSecrets,
        String,
        String,
        String,
    ) {
        let primary_signing = random_key();
        let primary_encryption = random_key();
        let primary = device_keys::DeviceSecrets {
            signing_seed: primary_signing,
            encryption_seed: primary_encryption,
            kem_seed: random_key(),
        };
        let new_device = CryptoState::new();
        let ephemeral_pubkey_hex = new_device_session(&new_device);
        let result = llamenos_core::provisioning::encrypt_device_bundle_for_provisioning(
            &primary,
            &ephemeral_pubkey_hex,
        )
        .unwrap();
        (
            new_device,
            primary,
            result.claim_hex,
            result.encrypted_hex,
            result.sas_code,
        )
    }

    /// What `provision_create_session` does, without Tauri state.
    fn new_device_session(state: &CryptoState) -> String {
        let secret = random_key();
        let public = x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(secret));
        *state.provisioning_ephemeral.lock().unwrap() = Some(secret);
        hex::encode(public.as_bytes())
    }

    #[test]
    fn provisioning_sas_comes_from_the_verified_claim_and_matches_the_primary() {
        let (new_device, _primary, claim_hex, _encrypted, primary_sas) = provisioning_room();
        assert_eq!(
            new_device.provisioning_sas(&claim_hex).unwrap(),
            primary_sas
        );
    }

    #[test]
    fn provisioning_sas_refuses_a_pubkey_in_place_of_the_claim() {
        // Desktop used to take the primary's encryption pubkey here and derive a
        // SAS from it with no signature check at all.
        let (new_device, primary, claim_hex, _encrypted, _sas) = provisioning_room();
        let pubkey_hex = hex::encode(primary.encryption_pubkey().to_bytes());
        assert!(new_device.provisioning_sas(&pubkey_hex).is_err());

        // A genuine claim signed for another room's ephemeral key is refused too.
        let (_other_device, _other_primary, other_claim, _e, _s) = provisioning_room();
        assert_ne!(claim_hex, other_claim);
        assert!(new_device.provisioning_sas(&other_claim).is_err());

        // A claim whose signature byte is flipped is refused.
        let mut forged = hex::decode(&claim_hex).unwrap();
        *forged.last_mut().unwrap() ^= 1;
        assert!(new_device.provisioning_sas(&hex::encode(forged)).is_err());
    }

    #[test]
    fn provisioning_import_adopts_the_primarys_seeds_only_for_a_verified_claim() {
        let (new_device, primary, claim_hex, encrypted, _sas) = provisioning_room();
        let vault = Vault::new(crate::vault::scratch_dir("provision"));
        // A pubkey where the claim belongs fails closed — and consumes the
        // one-shot ephemeral, so the room cannot be retried against the same key.
        let pubkey_hex = hex::encode(primary.encryption_pubkey().to_bytes());
        assert!(
            new_device
                .provisioning_import(&vault, &encrypted, &pubkey_hex, "12345678", "dev-2")
                .is_err()
        );
        assert!(new_device.secrets.lock().unwrap().is_none());
        assert!(vault.device_keys().unwrap().is_none());

        let (new_device, primary, claim_hex2, encrypted2, _sas) = provisioning_room();
        assert_ne!(claim_hex, claim_hex2);
        new_device
            .provisioning_import(&vault, &encrypted2, &claim_hex2, "12345678", "dev-2")
            .unwrap();
        // The imported key is stored, and unlocks after a restart.
        let restarted = CryptoState::new();
        restarted.unlock(&vault, "12345678", 0).unwrap();
        let ds = restarted.get_device_state().unwrap();
        assert_eq!(
            ds.signing_pubkey_hex,
            hex::encode(primary.signing_pubkey().to_bytes())
        );
        assert_eq!(
            ds.encryption_pubkey_hex,
            hex::encode(primary.encryption_pubkey().to_bytes())
        );
    }
}

// ── Case-record conformance against the server-persisted vectors (#2499) ──
//
// The desktop's production reader and writer for case ciphertexts are
// `open_case_from_state` / `seal_case_from_state`. These tests run their inner
// halves (`CryptoState::open_case` / `seal_case`) against
// `packages/crypto/tests/fixtures/case-record-vectors.json` — bytes the server
// persisted — with the reader's secret held in `CryptoState` the whole time.
// Before #2499 the desktop opened case records as stored messages
// (`LABEL_MESSAGE`, empty AAD); `the_pre_2499_desktop_reader_cannot_open_them`
// keeps that reading pinned as a failure.
#[cfg(test)]
mod case_record_conformance_tests {
    use super::*;
    use llamenos_core::encryption::open_record_for_reader;
    use llamenos_core::labels::LABEL_MESSAGE;

    const FIXTURE: &str =
        include_str!("../../../packages/crypto/tests/fixtures/case-record-vectors.json");

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        readers: Vec<Reader>,
        records: Vec<Record>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reader {
        name: String,
        x25519_secret_hex: String,
        x25519_pubkey_hex: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Record {
        name: String,
        purpose: case_record::CasePurpose,
        plaintext: String,
        encrypted_content: String,
        reader_envelopes: Vec<RecipientKeyEnvelope>,
    }

    fn fixture() -> Fixture {
        serde_json::from_str(FIXTURE).expect("case-record-vectors.json does not parse")
    }

    /// A CryptoState unlocked with a fixture reader's published X25519 secret.
    fn state_for(reader: &Reader) -> CryptoState {
        let encryption_seed: [u8; 32] = hex::decode(&reader.x25519_secret_hex)
            .unwrap()
            .try_into()
            .expect("fixture x25519 secret is 32 bytes");
        let secrets = device_keys::DeviceSecrets {
            signing_seed: [0x5a; 32],
            encryption_seed,
            kem_seed: random_key(),
        };
        let ds = device_keys::DeviceKeyState {
            device_id: format!("vector-{}", reader.name),
            signing_pubkey_hex: hex::encode(secrets.signing_pubkey().to_bytes()),
            encryption_pubkey_hex: hex::encode(secrets.encryption_pubkey().to_bytes()),
            kem_pubkey_hex: hex::encode(secrets.kem_pubkey()),
        };
        assert_eq!(ds.encryption_pubkey_hex, reader.x25519_pubkey_hex);
        let state = CryptoState::new();
        state.load_secrets_for_test(secrets, ds);
        state
    }

    #[test]
    fn every_reader_opens_every_persisted_case_ciphertext() {
        let f = fixture();
        assert_eq!(f.records.len(), 3, "summary, fields and comment");
        for reader in &f.readers {
            let state = state_for(reader);
            for rec in &f.records {
                let opened = state
                    .open_case(rec.purpose, &rec.encrypted_content, &rec.reader_envelopes)
                    .unwrap_or_else(|e| panic!("{} cannot open {}: {e}", reader.name, rec.name));
                assert_eq!(opened, rec.plaintext, "{} / {}", reader.name, rec.name);
            }
        }
    }

    #[test]
    fn the_pre_2499_desktop_reader_cannot_open_them() {
        let f = fixture();
        let reader = &f.readers[0];
        for rec in &f.records {
            assert!(
                open_record_for_reader(
                    &rec.encrypted_content,
                    &rec.reader_envelopes,
                    &[&reader.x25519_pubkey_hex],
                    &reader.x25519_secret_hex,
                    LABEL_MESSAGE,
                )
                .is_err(),
                "{} opened as a stored message",
                rec.name
            );
        }
    }

    /// The writer half: what the desktop seals, the other fixture reader opens
    /// through the same production reader — and the device is always a reader,
    /// even when the webview passes its Ed25519 account key as it used to.
    #[test]
    fn a_case_ciphertext_this_desktop_seals_opens_for_the_other_reader() {
        let f = fixture();
        let (volunteer, admin) = (&f.readers[0], &f.readers[1]);
        let writer = state_for(volunteer);
        let account_key = writer.get_device_state().unwrap().signing_pubkey_hex;
        for purpose in case_record::CasePurpose::ALL {
            let sealed = writer
                .seal_case(
                    purpose,
                    "desktop-sealed",
                    &[account_key.clone(), admin.x25519_pubkey_hex.clone()],
                )
                .unwrap();
            let addresses: Vec<&str> = sealed
                .reader_envelopes
                .iter()
                .map(|e| e.pubkey.as_str())
                .collect();
            assert_eq!(
                addresses,
                vec![
                    volunteer.x25519_pubkey_hex.as_str(),
                    admin.x25519_pubkey_hex.as_str()
                ]
            );
            let opened = state_for(admin)
                .open_case(purpose, &sealed.encrypted_content, &sealed.reader_envelopes)
                .unwrap();
            assert_eq!(opened, "desktop-sealed");
        }
    }
}

// ── #2191: a hub ban's reason is sealed in Rust, to the hub's admins ──
//
// The inner halves of `seal_ban_reason_from_state` / `open_ban_reason_from_state`, against
// two real devices: what one desktop seals the other opens, and the sealing device is always
// a reader even when the webview passes its Ed25519 account key.
#[cfg(test)]
mod ban_reason_tests {
    use super::*;

    fn device_state() -> (CryptoState, device_keys::DeviceKeyState) {
        let secrets = device_keys::DeviceSecrets {
            signing_seed: random_key(),
            encryption_seed: random_key(),
            kem_seed: random_key(),
        };
        let ds = device_keys::DeviceKeyState {
            device_id: "ban-reason-test".into(),
            signing_pubkey_hex: hex::encode(secrets.signing_pubkey().to_bytes()),
            encryption_pubkey_hex: hex::encode(secrets.encryption_pubkey().to_bytes()),
            kem_pubkey_hex: hex::encode(secrets.kem_pubkey()),
        };
        let state = CryptoState::new();
        state.load_secrets_for_test(secrets, ds.clone());
        (state, ds)
    }

    #[test]
    fn a_ban_reason_one_desktop_seals_the_admin_desktop_opens() {
        let (author, author_ds) = device_state();
        let (admin, admin_ds) = device_state();
        let sealed = author
            .seal_ban_reason(
                "harassing caller named Bob",
                &[
                    author_ds.signing_pubkey_hex.clone(),
                    admin_ds.encryption_pubkey_hex.clone(),
                ],
            )
            .unwrap();
        let addressed: Vec<&str> = sealed
            .reader_envelopes
            .iter()
            .map(|e| e.pubkey.as_str())
            .collect();
        assert_eq!(
            addressed,
            vec![
                author_ds.encryption_pubkey_hex.as_str(),
                admin_ds.encryption_pubkey_hex.as_str()
            ]
        );
        for opener in [&author, &admin] {
            assert_eq!(
                opener
                    .open_ban_reason(&sealed.encrypted_content, &sealed.reader_envelopes)
                    .unwrap(),
                "harassing caller named Bob"
            );
        }
    }

    #[test]
    fn a_device_that_is_not_a_reader_cannot_open_it() {
        let (author, _) = device_state();
        let (outsider, _) = device_state();
        let sealed = author.seal_ban_reason("x", &[]).unwrap();
        assert!(
            outsider
                .open_ban_reason(&sealed.encrypted_content, &sealed.reader_envelopes)
                .is_err()
        );
    }
}

// ── #1726: an all-zero nonce must be a test failure, not a code review ──
//
// These tests are the "verify by breaking it" half of #1726: reverting any
// random source in this file to the zero-init-then-fill shape and dropping
// the fill makes one of them fail deterministically. Without them, an
// all-zero nonce reaching AES-GCM was something only a code reviewer — or a
// static analyser — could catch.
#[cfg(test)]
mod random_source_tests {
    use super::*;

    /// If a refactor ever turns one of these helpers back into a literal (the
    /// zero-init-then-fill shape with the fill dropped), this fails
    /// deterministically instead of shipping an all-zero nonce.
    #[test]
    fn random_helpers_never_return_all_zero() {
        assert_ne!(random_nonce(), [0u8; 12]);
        assert_ne!(random_salt(), [0u8; 32]);
        assert_ne!(random_key(), [0u8; 32]);
    }
}

/// The device backup through the production commands' bodies (#3053): a v6
/// backup restores the very keys data was sealed to before it was written —
/// the X25519 key the hub key was wrapped to, and the X-Wing key the device's
/// genesis named — and a backup without the X-Wing seed is refused by name.
#[cfg(test)]
mod backup_restore_tests {
    use super::*;

    const PIN: &str = "12345678";
    const NEW_PIN: &str = "87654321";

    /// A freshly generated device loaded into a CryptoState, with its genesis.
    fn device() -> (
        CryptoState,
        device_keys::DeviceKeyState,
        sigchain::SigchainLink,
    ) {
        let blob = device_keys::generate_device_keys("backup-desktop", PIN).unwrap();
        let state = CryptoState::new();
        state.load_secrets_for_test(
            device_keys::unlock_device_keys(&blob, PIN).unwrap(),
            blob.state.clone(),
        );
        let payload = state.user_init_payload().unwrap();
        let genesis = state
            .with_secrets(|s| {
                sigchain::create_sigchain_link(
                    s,
                    "g",
                    &blob.state.device_id,
                    1,
                    None,
                    "2026-11-26T00:00:00Z",
                    &payload,
                )
                .map_err(err_str)
            })
            .unwrap();
        (state, blob.state, genesis)
    }

    #[test]
    fn a_restored_device_opens_what_was_sealed_to_it_before_the_backup() {
        let (original, ds, genesis) = device();
        // Sealed to this device before the backup: a note key wrapped to its
        // X25519 key, and an X-Wing encapsulation to the key its genesis names.
        let note_key = random_key();
        let wrap =
            shape::seal_to(&ds.encryption_pubkey_hex, Shape::NoteKey, &[], &note_key).unwrap();
        let chain_named = sigchain::verify_sigchain(std::slice::from_ref(&genesis))
            .unwrap()
            .active_device_keys[0]
            .encryption_pubkey
            .clone();
        let ek = x_wing::EncapsulationKey::try_from(hex::decode(&chain_named).unwrap().as_slice())
            .unwrap();
        let mut randomness = [0u8; 64];
        randomness[..32].copy_from_slice(&random_key());
        randomness[32..].copy_from_slice(&random_key());
        let (ct, shared) = ek.encapsulate_deterministic(&randomness.into());

        let recovery_key = backup::generate_recovery_key().unwrap();
        let backup_json = original.backup_json(PIN, &recovery_key).unwrap();
        drop(original);

        let vault = Vault::new(crate::vault::scratch_dir("restore"));
        CryptoState::new()
            .restore_backup(
                &vault,
                &backup_json,
                backup::BackupCredential::RecoveryKey(&recovery_key),
                NEW_PIN,
                "restored-desktop",
            )
            .unwrap();
        // The restored key is stored under the new PIN, not the old one.
        let restored = CryptoState::new();
        assert_eq!(restored.unlock(&vault, PIN, 0).unwrap_err(), "Wrong PIN");
        restored.unlock(&vault, NEW_PIN, 0).unwrap();
        // The note key opens with the restored X25519 seed.
        let opened_key = restored
            .with_secrets(|s| {
                shape::open_key_from(&s.encryption_seed, Shape::NoteKey, &[], &wrap)
                    .map_err(err_str)
            })
            .unwrap();
        assert_eq!(*opened_key, note_key);
        // The X-Wing ciphertext opens with the restored seed, and the restored
        // device's X-Wing key is the one its chain names.
        let opened = restored
            .with_secrets(|s| {
                use x_wing::Decapsulate;
                Ok(device_keys::xwing_decapsulation_key(&s.kem_seed).decapsulate(&ct))
            })
            .unwrap();
        assert_eq!(opened.as_slice(), shared.as_slice());
        assert_eq!(
            restored.get_device_state().unwrap().kem_pubkey_hex,
            chain_named
        );
    }

    #[test]
    fn a_backup_without_the_xwing_seed_is_refused_by_name() {
        let (original, _, _) = device();
        let recovery_key = backup::generate_recovery_key().unwrap();
        let mut v5: serde_json::Value =
            serde_json::from_str(&original.backup_json(PIN, &recovery_key).unwrap()).unwrap();
        v5["v"] = 5.into();

        let vault = Vault::new(crate::vault::scratch_dir("restore-v5"));
        let restored = CryptoState::new();
        let err = restored
            .restore_backup(
                &vault,
                &v5.to_string(),
                backup::BackupCredential::RecoveryKey(&recovery_key),
                NEW_PIN,
                "r",
            )
            .unwrap_err();
        assert!(vault.device_keys().unwrap().is_none());
        assert!(err.starts_with("backup_missing_xwing_seed: "), "{err}");
        assert!(err.contains("X-Wing seed"), "{err}");
        assert!(
            restored.get_device_state().is_err(),
            "a refused backup loads nothing"
        );
    }
}

/// Session teardown (#1770, #3404): everything that ends the device's session
/// ends the voice registration with it. The IPC commands themselves need a live
/// `AppHandle`; these tests drive the shared routines they delegate to
/// (`end_session`, `wipe_session`) — a command that skips them is the one gap
/// left, and it is two lines of glue.
#[cfg(test)]
mod session_teardown_tests {
    use super::*;
    use crate::voice::{LifecycleState, VoiceState};

    fn unlocked_state() -> CryptoState {
        let secrets = device_keys::DeviceSecrets {
            signing_seed: random_key(),
            encryption_seed: random_key(),
            kem_seed: random_key(),
        };
        let ds = device_keys::DeviceKeyState {
            device_id: "teardown-test".into(),
            signing_pubkey_hex: hex::encode(secrets.signing_pubkey().to_bytes()),
            encryption_pubkey_hex: hex::encode(secrets.encryption_pubkey().to_bytes()),
            kem_pubkey_hex: hex::encode(secrets.kem_pubkey()),
        };
        let state = CryptoState::new();
        state.load_secrets_for_test(secrets, ds);
        state
    }

    /// A device mid-session: unlocked, registered, a TURN refresh scheduled.
    fn live_session() -> (CryptoState, VoiceState) {
        let crypto = unlocked_state();
        let voice = VoiceState::default();
        voice.arm_for_test();
        assert!(crypto.is_unlocked());
        assert_eq!(voice.snapshot_for_test().1, LifecycleState::Active);
        assert!(voice.snapshot_for_test().2, "a refresh is scheduled");
        (crypto, voice)
    }

    fn assert_session_ended(crypto: &CryptoState, voice: &VoiceState, generation_before: u64) {
        assert!(!crypto.is_unlocked(), "device secrets are zeroized");
        let (generation, lifecycle, refresh_scheduled) = voice.snapshot_for_test();
        assert!(
            generation > generation_before,
            "an in-flight fetch or refresh is invalidated, so it cannot re-register"
        );
        assert_eq!(lifecycle, LifecycleState::Idle, "the lifecycle is reset");
        assert!(!refresh_scheduled, "the TURN refresh is stopped");
    }

    #[test]
    fn end_session_locks_the_device_and_tears_down_the_registration() {
        let (crypto, voice) = live_session();
        let before = voice.snapshot_for_test().0;
        end_session(&crypto, &voice);
        assert_session_ended(&crypto, &voice, before);
    }

    /// A vault holding a device-key record and a counted failure.
    fn vault_with_keys(dir: &std::path::Path) -> Vault {
        let vault = Vault::new(dir);
        vault
            .store_device_keys(serde_json::json!({ "ciphertext": "00" }), "aa", 0)
            .unwrap();
        vault.begin_attempt(0).unwrap();
        vault
    }

    /// H17: the wipe removes every key — the device-key file and the lockout
    /// record — and ends the session.
    #[test]
    fn wipe_unregisters_voice_and_deletes_the_vault() {
        let (crypto, voice) = live_session();
        let before = voice.snapshot_for_test().0;
        let dir = crate::vault::scratch_dir("wipe");
        let vault = vault_with_keys(&dir);
        assert!(dir.join(crate::vault::VAULT_FILE).exists());
        assert!(dir.join(crate::vault::LOCKOUT_FILE).exists());

        let (_, deleted) = wipe_session(&crypto, &voice, &vault);

        deleted.unwrap();
        assert!(
            !dir.join(crate::vault::VAULT_FILE).exists(),
            "the device-key file is deleted"
        );
        assert!(
            !dir.join(crate::vault::LOCKOUT_FILE).exists(),
            "the lockout record is deleted"
        );
        assert_session_ended(&crypto, &voice, before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A wipe that cannot delete the vault still ends the session: a wiped
    /// device must never keep answering as the volunteer. A non-empty directory
    /// sitting where the vault file goes makes the deletion fail.
    #[test]
    fn wipe_ends_the_session_even_when_the_vault_cannot_be_deleted() {
        let (crypto, voice) = live_session();
        let before = voice.snapshot_for_test().0;
        let dir = crate::vault::scratch_dir("wipe-undeletable");
        let blocker = dir.join(crate::vault::VAULT_FILE);
        std::fs::create_dir(&blocker).unwrap();
        std::fs::write(blocker.join("x"), b"x").unwrap();

        let (_, deleted) = wipe_session(&crypto, &voice, &Vault::new(&dir));

        assert!(deleted.is_err());
        assert_session_ended(&crypto, &voice, before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    const PASSPHRASE: &str = "correct horse battery";
    const NOW: u64 = 1_800_000_000_000;

    /// A device key generated under [`PASSPHRASE`] and stored by the command's body.
    fn enrol(vault: &Vault) {
        CryptoState::new()
            .generate(vault, PASSPHRASE, "unlock-test")
            .unwrap();
    }

    /// Generate and import each store the key themselves: a fresh process
    /// unlocks the very key that was produced.
    #[test]
    fn a_generated_or_imported_key_is_stored_and_unlocks_after_a_restart() {
        let dir = crate::vault::scratch_dir("produced");
        let vault = Vault::new(&dir);
        let producer = CryptoState::new();
        let generated = producer.generate(&vault, PASSPHRASE, "g").unwrap();
        let restarted = CryptoState::new();
        restarted.unlock(&vault, PASSPHRASE, NOW).unwrap();
        assert_eq!(
            restarted.get_device_state().unwrap().signing_pubkey_hex,
            generated.signing_pubkey_hex
        );

        let imported = producer
            .import(&vault, &hex::encode(random_key()), PASSPHRASE, "i")
            .unwrap();
        let restarted = CryptoState::new();
        restarted.unlock(&vault, PASSPHRASE, NOW).unwrap();
        assert_eq!(
            restarted.get_device_state().unwrap().kem_pubkey_hex,
            imported.kem_pubkey_hex
        );
    }

    /// Account recovery's throwaway key is loaded, never stored: the key the
    /// device holds is still the one that unlocks.
    #[test]
    fn an_ephemeral_key_leaves_the_stored_one_in_place() {
        let dir = crate::vault::scratch_dir("ephemeral");
        let vault = Vault::new(&dir);
        enrol(&vault);
        let before = vault.device_keys().unwrap();
        let state = CryptoState::new();
        state.generate_ephemeral("temp").unwrap();
        assert!(state.is_unlocked());
        assert_eq!(vault.device_keys().unwrap(), before);
    }

    /// A key that cannot be stored is not left live in memory.
    #[test]
    fn a_key_that_cannot_be_stored_is_not_loaded() {
        let dir = crate::vault::scratch_dir("unstorable");
        std::fs::create_dir(dir.join(crate::vault::VAULT_FILE)).unwrap();
        let state = CryptoState::new();
        assert!(state.generate(&Vault::new(&dir), PASSPHRASE, "g").is_err());
        assert!(!state.is_unlocked());
    }

    /// A tenth-failure wipe that cannot delete a key file says so: it is not a
    /// wrong passphrase.
    #[test]
    fn a_wipe_that_fails_is_reported_as_its_own_error() {
        let dir = crate::vault::scratch_dir("wipe-fails");
        let vault = Vault::new(&dir);
        enrol(&vault);
        // A non-empty directory where a file the wipe deletes should be.
        let blocker = dir.join("vault.hold");
        std::fs::create_dir(&blocker).unwrap();
        std::fs::write(blocker.join("x"), b"x").unwrap();
        for _ in 0..9 {
            vault.begin_attempt(NOW).unwrap();
        }
        let err = CryptoState::new()
            .unlock(&vault, "wrong passphrase", NOW)
            .unwrap_err();
        assert!(err.starts_with("Keys could not be wiped: "), "{err}");
    }

    /// The #2145 defect: the counter was process memory, so a restart reset it.
    /// Each "restart" here is a fresh `CryptoState` and a fresh `Vault` over the
    /// same app data directory, which is all a new process shares with the old.
    #[test]
    fn a_wrong_passphrase_is_counted_and_the_count_survives_a_restart() {
        let dir = crate::vault::scratch_dir("restart");
        let vault = Vault::new(&dir);
        enrol(&vault);
        let state = CryptoState::new();
        for _ in 0..4 {
            assert_eq!(
                state.unlock(&vault, "wrong passphrase", NOW).unwrap_err(),
                "Wrong PIN"
            );
        }
        drop(state);
        drop(vault);

        let restarted = CryptoState::new();
        let vault = Vault::new(&dir);
        assert_eq!(vault.lockout().unwrap().failed, 4);
        // The fifth failure on the new process is the fifth overall, with its lockout.
        assert_eq!(
            restarted
                .unlock(&vault, "wrong passphrase", NOW)
                .unwrap_err(),
            "Wrong PIN"
        );
        assert_eq!(
            vault.lockout().unwrap(),
            crate::vault::Lockout {
                failed: 5,
                until_ms: NOW + 30_000
            }
        );
        drop(restarted);
        drop(vault);

        // And the lockout holds across another restart, even for the right passphrase.
        let again = CryptoState::new();
        let vault = Vault::new(&dir);
        let err = again.unlock(&vault, PASSPHRASE, NOW + 1_000).unwrap_err();
        assert!(err.starts_with("Locked out. Try again in"), "{err}");
        assert!(!again.is_unlocked());
    }

    #[test]
    fn the_right_passphrase_clears_the_count() {
        let vault = Vault::new(crate::vault::scratch_dir("clear"));
        enrol(&vault);
        let state = CryptoState::new();
        state.unlock(&vault, "wrong passphrase", NOW).unwrap_err();
        state.unlock(&vault, PASSPHRASE, NOW).unwrap();
        assert!(state.is_unlocked());
        assert_eq!(vault.lockout().unwrap(), crate::vault::Lockout::default());
    }

    /// The blob comes from the vault, so a caller cannot reset the count by
    /// bringing a key of its own: with nothing enrolled there is nothing to unlock.
    #[test]
    fn unlocking_reads_the_vault_and_nothing_else() {
        let vault = Vault::new(crate::vault::scratch_dir("nothing"));
        let state = CryptoState::new();
        assert_eq!(
            state.unlock(&vault, PASSPHRASE, NOW).unwrap_err(),
            "No device key is stored"
        );
        assert_eq!(vault.lockout().unwrap(), crate::vault::Lockout::default());
    }

    /// Ten guesses, each from a fresh process that waits out the lockout: the
    /// tenth deletes the device key and the counter, and locks the device.
    #[test]
    fn the_tenth_failure_wipes_the_vault_even_across_restarts() {
        let dir = crate::vault::scratch_dir("wipe10");
        enrol(&Vault::new(&dir));
        let mut now = NOW;
        for attempt in 1..=10 {
            let state = CryptoState::new();
            let vault = Vault::new(&dir);
            now += 700_000;
            let err = state.unlock(&vault, "wrong passphrase", now).unwrap_err();
            if attempt < 10 {
                assert_eq!(err, "Wrong PIN", "attempt {attempt}");
            } else {
                assert_eq!(err, "Too many failed attempts. Keys wiped.");
            }
        }
        assert!(!dir.join(crate::vault::VAULT_FILE).exists());
        assert!(!dir.join(crate::vault::LOCKOUT_FILE).exists());
        // Nothing left to unlock, even with the right passphrase.
        assert_eq!(
            CryptoState::new()
                .unlock(&Vault::new(&dir), PASSPHRASE, now)
                .unwrap_err(),
            "No device key is stored"
        );
    }

    /// Answering acts as the volunteer, so a locked, wiped or never-unlocked
    /// device refuses it.
    #[test]
    fn a_locked_or_wiped_device_refuses_to_act_as_the_volunteer() {
        let crypto = unlocked_state();
        assert!(require_unlocked(&crypto).is_ok());
        let voice = VoiceState::default();
        end_session(&crypto, &voice);
        assert_eq!(require_unlocked(&crypto).unwrap_err(), "device is locked");
        assert!(require_unlocked(&CryptoState::new()).is_err());
    }

    /// With the real core (needs the vendored SDK): the teardown reaches it.
    #[cfg(feature = "voice")]
    #[test]
    fn end_session_tells_a_running_core_to_unregister() {
        let voice = VoiceState::default();
        let dir = crate::vault::scratch_dir("core");
        let core = llamenos_voice::VoiceCore::start(llamenos_voice::VoiceConfig::new(
            dir.join("voice-state"),
            std::path::PathBuf::from(llamenos_voice::VENDORED_SDK_SHARE),
            std::path::PathBuf::from(llamenos_voice::VENDORED_SDK_PLUGINS),
            std::sync::Arc::new(|_| {}),
        ))
        .unwrap();
        voice.install_core_for_test(core);
        assert!(
            end_session(&unlocked_state(), &voice),
            "a running core was told to unregister"
        );
        assert!(
            !end_session(&unlocked_state(), &VoiceState::default()),
            "and with no core there is nothing to tell"
        );
        std::fs::remove_dir_all(dir).ok();
    }
}

#[cfg(test)]
mod panic_wipe_tests {
    use super::panic_wipe;
    use crate::api_config::{ClearConfirmState, WipedState, authorize_set};
    use std::cell::Cell;

    #[test]
    fn the_flag_is_up_before_the_server_is_forgotten() {
        // The ordering IS the security property (#3558): in the moment the server
        // is gone, `api_config_set` must already need the native token.
        let wiped = WipedState::default();
        let seen_at_forget = Cell::new(None);
        let seen_at_session_end = Cell::new(None);
        let outcome = panic_wipe(
            &wiped,
            || {
                seen_at_session_end.set(Some(
                    authorize_set(&wiped, &ClearConfirmState::default(), None).is_err(),
                ));
                Ok(())
            },
            || {
                seen_at_forget.set(Some(
                    authorize_set(&wiped, &ClearConfirmState::default(), None).is_err(),
                ));
                Ok(())
            },
        );
        assert_eq!(outcome, Ok(()));
        assert_eq!(
            seen_at_forget.get(),
            Some(true),
            "set was open while forgetting"
        );
        assert_eq!(seen_at_session_end.get(), Some(true));
    }

    #[test]
    fn after_the_panic_wipe_api_config_set_is_refused_without_the_native_token() {
        let wiped = WipedState::default();
        assert!(
            authorize_set(&wiped, &ClearConfirmState::default(), None).is_ok(),
            "first run is open"
        );
        panic_wipe(&wiped, || Ok(()), || Ok(())).unwrap();
        // …and stays refused: nothing in the process can lower the flag, so every
        // later call is still refused until the app restarts.
        for _ in 0..3 {
            let err = authorize_set(&wiped, &ClearConfirmState::default(), None).unwrap_err();
            assert!(err.contains("wiped"), "{err}");
            assert!(authorize_set(&wiped, &ClearConfirmState::default(), Some("guess")).is_err());
        }
    }

    #[test]
    fn a_failed_half_neither_skips_the_other_nor_leaves_the_server_settable() {
        let wiped = WipedState::default();
        let forgot = Cell::new(false);
        let outcome = panic_wipe(
            &wiped,
            || Err("vault".to_string()),
            || {
                forgot.set(true);
                Err("store".to_string())
            },
        );
        assert!(
            forgot.get(),
            "the server must be forgotten although the vault failed"
        );
        assert_eq!(outcome, Err("vault; store".to_string()));
        assert!(authorize_set(&wiped, &ClearConfirmState::default(), None).is_err());

        let wiped = WipedState::default();
        let ended = Cell::new(false);
        let outcome = panic_wipe(
            &wiped,
            || {
                ended.set(true);
                Ok(())
            },
            || Err("store".to_string()),
        );
        assert!(ended.get());
        assert_eq!(outcome, Err("store".to_string()));
    }
}

// ── Member key fingerprint vectors (#3971) ──
//
// `packages/crypto/tests/fixtures/member-fingerprint.json` through the IPC
// command itself: each positive yields the fingerprint iOS and Android assert
// for the same key, each negative the same closed rejection code.
#[cfg(test)]
mod member_fingerprint_vector_tests {
    use super::member_key_fingerprint;

    const FIXTURE: &str =
        include_str!("../../../packages/crypto/tests/fixtures/member-fingerprint.json");

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Positive {
        name: String,
        signing_pubkey: String,
        fingerprint: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Negative {
        name: String,
        signing_pubkey: String,
        expect: String,
    }

    #[derive(serde::Deserialize)]
    struct Fixture {
        positives: Vec<Positive>,
        negatives: Vec<Negative>,
    }

    #[test]
    fn the_command_matches_every_vector() {
        let f: Fixture = serde_json::from_str(FIXTURE).expect("member-fingerprint.json parses");
        assert_eq!(f.positives.len(), 4);
        assert_eq!(f.negatives.len(), 7);
        for p in f.positives {
            assert_eq!(
                member_key_fingerprint(p.signing_pubkey).as_deref(),
                Ok(p.fingerprint.as_str()),
                "{}",
                p.name
            );
        }
        for n in f.negatives {
            assert_eq!(
                member_key_fingerprint(n.signing_pubkey),
                Err(n.expect),
                "{}",
                n.name
            );
        }
    }
}

/// The crate's Argon2id known answers (`packages/crypto/tests/fixtures/argon2id-kdf-vectors.json`,
/// #3281) in the desktop's own build: every parameter set derives its pinned key, and
/// the production PIN reader opens exactly the blob for the desktop's parameters
/// (production — the desktop never builds `test-kdf`).
#[cfg(test)]
mod argon2id_kat_tests {
    use super::*;

    fn load() -> serde_json::Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/crypto/tests/fixtures/argon2id-kdf-vectors.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn every_argon2id_parameter_set_derives_its_pinned_key() {
        let f = load();
        let vectors = f["vectors"].as_array().unwrap();
        assert!(!vectors.is_empty());
        for v in vectors {
            let n = |k: &str| u32::try_from(v[k].as_u64().unwrap()).unwrap();
            let salt = hex::decode(v["saltHex"].as_str().unwrap()).unwrap();
            let key = kdf_params::derive_argon2id_key(
                v["credential"].as_str().unwrap().as_bytes(),
                &salt,
                n("mCostKib"),
                n("tCost"),
                n("pCost"),
            )
            .unwrap();
            assert_eq!(hex::encode(*key), v["keyHex"].as_str().unwrap(), "{v}");
        }
    }

    #[test]
    fn the_pin_reader_opens_only_the_production_blob() {
        let f = load();
        let mut opened = 0;
        for v in f["vectors"].as_array().unwrap() {
            let Some(blob) = v.get("pinBlob") else {
                continue;
            };
            let blob: encryption::EncryptedKeyData = serde_json::from_value(blob.clone()).unwrap();
            let got = encryption::decrypt_with_pin(&blob, v["credential"].as_str().unwrap());
            if v["paramSet"] == "production" {
                assert_eq!(got.unwrap(), v["keyMaterial"].as_str().unwrap());
                opened += 1;
            } else {
                assert!(matches!(
                    got,
                    Err(llamenos_core::errors::CryptoError::WrongPin)
                ));
            }
        }
        assert!(opened >= 1, "no production blob");
    }
}
