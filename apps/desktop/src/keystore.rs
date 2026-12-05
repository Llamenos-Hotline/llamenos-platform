//! The desktop's at-rest vault, bound to the operating system's keystore (#2145).
//!
//! The device key blob is already encrypted under the user's passphrase
//! (Argon2id). On its own that is the only thing between a copy of the disk and
//! the key: an offline attacker gets unlimited, unmetered guesses. This module
//! adds a second secret that is **not on the disk image**:
//!
//! * a random 32-byte vault key lives in the OS keystore (macOS Keychain,
//!   Windows Credential Manager, Linux Secret Service) and never leaves Rust —
//!   no IPC command returns it;
//! * everything the webview persists (the passphrase-encrypted device key blob,
//!   the verified sigchain head, the hub chain anchors) is sealed with it,
//!   AES-256-GCM with [`LABEL_DEVICE_KEYSTORE_WRAP`] as associated data, into one
//!   file under the app data directory;
//! * the failed-attempt counter and the lockout deadline are a second keystore
//!   entry, so restarting the app does not reset them, and the tenth failure
//!   crypto-shreds: it deletes the vault key, and with it every byte of the file.
//!
//! There is no fallback. With no keystore the vault refuses to open and
//! enrolment is refused ([`VaultError::Unavailable`]): a passphrase-only mode is
//! exactly the offline-guessable state this module exists to remove.

use std::collections::BTreeMap;
use std::path::PathBuf;

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use llamenos_core::labels::LABEL_DEVICE_KEYSTORE_WRAP;
use rand::Rng;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// The sealed vault file, in the app data directory.
pub const VAULT_FILE: &str = "vault.sealed";

/// The Stronghold vault an earlier build wrote, opened with a password written
/// in the source. Nothing reads it any more; a wipe still removes it, because a
/// test install may have left one on disk holding a device key that constant opens.
const RETIRED_VAULT_FILE: &str = "vault.hold";

/// Keystore entry holding the 32-byte vault key.
const VAULT_KEY_ENTRY: &str = "vault-key";
/// Keystore entry holding the persisted [`Lockout`] record.
const LOCKOUT_ENTRY: &str = "pin-lockout";
/// Keystore entry the availability probe writes and removes.
const PROBE_ENTRY: &str = "probe";

/// Service name every keystore entry is filed under.
const KEYSTORE_SERVICE: &str = "org.llamenos.hotline.desktop";

/// Format version byte at the head of the sealed file.
const FORMAT_VERSION: u8 = 1;
const NONCE_LEN: usize = 12;

/// The passphrase-encrypted device key blob. Rust reads it from here to unlock.
pub const DEVICE_KEYS_RECORD: &str = "llamenos-encrypted-device-keys";

/// The records the webview may keep in the vault. Anything else is refused: the
/// vault is not a general key/value store a compromised renderer can fill.
pub const ALLOWED_RECORDS: [&str; 3] = [
    DEVICE_KEYS_RECORD,
    "llamenos-verified-sigchain-head",
    "llamenos-verified-hub-chain-anchors",
];

/// Why a vault operation failed.
#[derive(Debug)]
pub enum VaultError {
    /// The OS has no usable keystore (no Secret Service running, access denied,
    /// platform failure). The refusal carries the OS's own words.
    Unavailable(String),
    /// Anything else: an unreadable file, a corrupt record, a refused name.
    Failed(String),
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // The webview matches this prefix to show the keystore-required screen.
            VaultError::Unavailable(why) => write!(f, "keystore_unavailable: {why}"),
            VaultError::Failed(why) => write!(f, "{why}"),
        }
    }
}

impl From<VaultError> for String {
    fn from(e: VaultError) -> Self {
        e.to_string()
    }
}

// ── The keystore itself ──────────────────────────────────────────────

/// A place the operating system keeps small secrets. Entries are addressed by
/// name; values are opaque bytes.
pub trait KeyStore: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultError>;
    fn set(&self, name: &str, value: &[u8]) -> Result<(), VaultError>;
    /// Removing an entry that does not exist is not an error.
    fn delete(&self, name: &str) -> Result<(), VaultError>;
}

/// The real OS keystore, through the `keyring` crate.
pub struct OsKeyStore;

impl OsKeyStore {
    fn entry(name: &str) -> Result<keyring::Entry, VaultError> {
        keyring::Entry::new(KEYSTORE_SERVICE, name).map_err(os_error)
    }
}

fn os_error(e: keyring::Error) -> VaultError {
    VaultError::Unavailable(e.to_string())
}

impl KeyStore for OsKeyStore {
    fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultError> {
        match Self::entry(name)?.get_secret() {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(os_error(e)),
        }
    }

    fn set(&self, name: &str, value: &[u8]) -> Result<(), VaultError> {
        Self::entry(name)?.set_secret(value).map_err(os_error)
    }

    fn delete(&self, name: &str) -> Result<(), VaultError> {
        match Self::entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(os_error(e)),
        }
    }
}

// ── The lockout ──────────────────────────────────────────────────────

/// The persisted failed-unlock state. Lives in the keystore, not in process
/// memory and not in a file the webview or a disk copy can edit.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lockout {
    /// Failed attempts since the last successful unlock.
    pub failed: u32,
    /// Epoch milliseconds before which no attempt is allowed; zero for none.
    pub until_ms: u64,
}

/// What a failed attempt costs.
#[derive(Debug, PartialEq, Eq)]
pub enum Penalty {
    /// Try again after this many milliseconds (zero: straight away).
    Wait(u64),
    /// The tenth failure: the vault is shredded.
    Shred,
}

/// The schedule: 1-4 failures free, 5-6 → 30 s, 7-8 → 2 min, 9 → 10 min, 10 → shred.
pub fn penalty_for(failed: u32) -> Penalty {
    match failed {
        0..=4 => Penalty::Wait(0),
        5..=6 => Penalty::Wait(30_000),
        7..=8 => Penalty::Wait(120_000),
        9 => Penalty::Wait(600_000),
        // The tenth failure, and any beyond it.
        _ => Penalty::Shred,
    }
}

// ── The vault ────────────────────────────────────────────────────────

/// The sealed file plus the keystore that holds its key and the lockout.
pub struct Vault<K: KeyStore> {
    dir: PathBuf,
    keys: K,
}

type Records = BTreeMap<String, serde_json::Value>;

fn random_vault_key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new(rand::rngs::OsRng.r#gen())
}

fn random_nonce() -> [u8; NONCE_LEN] {
    rand::rngs::OsRng.r#gen()
}

fn check_record_name(name: &str) -> Result<(), VaultError> {
    if ALLOWED_RECORDS.contains(&name) {
        Ok(())
    } else {
        Err(VaultError::Failed(format!(
            "vault: '{name}' is not a record this vault keeps"
        )))
    }
}

impl<K: KeyStore> Vault<K> {
    pub fn new(dir: impl Into<PathBuf>, keys: K) -> Self {
        Self {
            dir: dir.into(),
            keys,
        }
    }

    fn path(&self) -> PathBuf {
        self.dir.join(VAULT_FILE)
    }

    /// Whether the OS keystore can be written, read and cleared right now. This
    /// is what enrolment is gated on.
    pub fn probe(&self) -> Result<(), VaultError> {
        let marker = random_vault_key();
        self.keys.set(PROBE_ENTRY, marker.as_slice())?;
        let back = self.keys.get(PROBE_ENTRY)?;
        self.keys.delete(PROBE_ENTRY)?;
        match back {
            Some(v) if v.as_slice() == marker.as_slice() => Ok(()),
            _ => Err(VaultError::Unavailable(
                "the keystore did not return what was stored".into(),
            )),
        }
    }

    fn vault_key(&self) -> Result<Option<Zeroizing<[u8; 32]>>, VaultError> {
        match self.keys.get(VAULT_KEY_ENTRY)? {
            None => Ok(None),
            Some(bytes) => {
                let key: [u8; 32] = bytes.as_slice().try_into().map_err(|_| {
                    VaultError::Failed("vault: the keystore key is malformed".into())
                })?;
                Ok(Some(Zeroizing::new(key)))
            }
        }
    }

    /// The records on disk. With no keystore key, or a file the key does not
    /// open (the keystore was reset, the file came from another machine), there
    /// is nothing readable: the vault is empty.
    fn read_records(&self) -> Result<Records, VaultError> {
        let Some(key) = self.vault_key()? else {
            return Ok(Records::new());
        };
        let bytes = match std::fs::read(self.path()) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Records::new()),
            Err(e) => return Err(VaultError::Failed(format!("vault: cannot read: {e}"))),
        };
        Ok(open(&key, &bytes).unwrap_or_default())
    }

    fn write_records(&self, key: &[u8; 32], records: &Records) -> Result<(), VaultError> {
        let sealed = seal(key, records)?;
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| VaultError::Failed(format!("vault: cannot create {:?}: {e}", self.dir)))?;
        // Write beside, then rename over: a crash leaves the old vault or the new
        // one, never a torn file.
        let tmp = self.dir.join(format!("{VAULT_FILE}.tmp"));
        std::fs::write(&tmp, sealed)
            .and_then(|()| std::fs::rename(&tmp, self.path()))
            .map_err(|e| VaultError::Failed(format!("vault: cannot write: {e}")))
    }

    pub fn get(&self, name: &str) -> Result<Option<serde_json::Value>, VaultError> {
        check_record_name(name)?;
        Ok(self.read_records()?.remove(name))
    }

    pub fn set(&self, name: &str, value: serde_json::Value) -> Result<(), VaultError> {
        check_record_name(name)?;
        let key = match self.vault_key()? {
            Some(k) => k,
            None => {
                let fresh = random_vault_key();
                self.keys.set(VAULT_KEY_ENTRY, fresh.as_slice())?;
                fresh
            }
        };
        let mut records = self.read_records()?;
        records.insert(name.to_string(), value);
        self.write_records(&key, &records)
    }

    pub fn delete(&self, name: &str) -> Result<(), VaultError> {
        check_record_name(name)?;
        let Some(key) = self.vault_key()? else {
            return Ok(());
        };
        let mut records = self.read_records()?;
        if records.remove(name).is_some() {
            self.write_records(&key, &records)?;
        }
        Ok(())
    }

    /// Crypto-shred: the vault key goes first, so the file is unreadable the
    /// moment this returns even if deleting it then fails; then the file and the
    /// lockout. Every step is attempted; the first error is reported.
    pub fn shred(&self) -> Result<(), VaultError> {
        let key = self.keys.delete(VAULT_KEY_ENTRY);
        let lockout = self.keys.delete(LOCKOUT_ENTRY);
        let remove = |name: &str| match std::fs::remove_file(self.dir.join(name)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(VaultError::Failed(format!("Failed to delete {name}: {e}"))),
        };
        let file = remove(VAULT_FILE);
        let retired = remove(RETIRED_VAULT_FILE);
        key.and(lockout).and(file).and(retired)
    }

    // ── lockout ──

    pub fn lockout(&self) -> Result<Lockout, VaultError> {
        match self.keys.get(LOCKOUT_ENTRY)? {
            None => Ok(Lockout::default()),
            // An unreadable record is not "no failures": it is refused, so a
            // damaged counter cannot be a way to reset it.
            Some(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| VaultError::Failed("vault: the lockout record is corrupt".into())),
        }
    }

    pub fn set_lockout(&self, lockout: Lockout) -> Result<(), VaultError> {
        let bytes =
            serde_json::to_vec(&lockout).map_err(|e| VaultError::Failed(format!("vault: {e}")))?;
        self.keys.set(LOCKOUT_ENTRY, &bytes)
    }

    pub fn clear_lockout(&self) -> Result<(), VaultError> {
        self.keys.delete(LOCKOUT_ENTRY)
    }
}

/// Seal `records` under `key`: `version ‖ nonce ‖ AES-256-GCM(json)`, with
/// [`LABEL_DEVICE_KEYSTORE_WRAP`] as associated data.
fn seal(key: &[u8; 32], records: &Records) -> Result<Vec<u8>, VaultError> {
    let plaintext = Zeroizing::new(
        serde_json::to_vec(records).map_err(|e| VaultError::Failed(format!("vault: {e}")))?,
    );
    let nonce = random_nonce();
    let cipher = Aes256Gcm::new(key.into());
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &plaintext,
                aad: LABEL_DEVICE_KEYSTORE_WRAP.as_bytes(),
            },
        )
        .map_err(|_| VaultError::Failed("vault: seal failed".into()))?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + ct.len());
    out.push(FORMAT_VERSION);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Open a sealed file, or `None` when `key` does not open it.
fn open(key: &[u8; 32], file: &[u8]) -> Option<Records> {
    let (&version, rest) = file.split_first()?;
    if version != FORMAT_VERSION || rest.len() < NONCE_LEN {
        return None;
    }
    let (nonce, ct) = rest.split_at(NONCE_LEN);
    let plaintext = Aes256Gcm::new(key.into())
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ct,
                aad: LABEL_DEVICE_KEYSTORE_WRAP.as_bytes(),
            },
        )
        .ok()?;
    let plaintext = Zeroizing::new(plaintext);
    serde_json::from_slice(&plaintext).ok()
}

// ── Tauri commands ───────────────────────────────────────────────────

/// The vault the app runs on: the sealed file plus the real OS keystore.
pub type VaultState = Vault<OsKeyStore>;

/// Whether the OS keystore is usable. The webview shows its keystore-required
/// screen, and enrolment stops, when it is not.
#[tauri::command]
pub fn keystore_status(vault: tauri::State<'_, VaultState>) -> serde_json::Value {
    match vault.probe() {
        Ok(()) => serde_json::json!({ "available": true }),
        Err(e) => serde_json::json!({
            "available": false,
            "reason": match e {
                VaultError::Unavailable(why) | VaultError::Failed(why) => why,
            },
        }),
    }
}

/// One record from the vault, or `null`. Only the names in [`ALLOWED_RECORDS`].
#[tauri::command]
pub fn secure_store_get(
    vault: tauri::State<'_, VaultState>,
    name: String,
) -> Result<Option<serde_json::Value>, String> {
    vault.get(&name).map_err(String::from)
}

/// Seal one record into the vault. Refused with `keystore_unavailable: …` when
/// the OS has no keystore: nothing is written.
#[tauri::command]
pub fn secure_store_set(
    vault: tauri::State<'_, VaultState>,
    name: String,
    value: serde_json::Value,
) -> Result<(), String> {
    vault.set(&name, value).map_err(String::from)
}

/// Remove one record from the vault.
#[tauri::command]
pub fn secure_store_delete(
    vault: tauri::State<'_, VaultState>,
    name: String,
) -> Result<(), String> {
    vault.delete(&name).map_err(String::from)
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    /// An in-memory keystore. Clones share one store, so a test can hand a clone
    /// to a second [`Vault`] and read it as "the same OS keystore after a
    /// restart".
    #[derive(Clone, Default)]
    pub struct MemoryKeyStore {
        entries: Arc<Mutex<HashMap<String, Vec<u8>>>>,
        /// When set, every call fails as an OS with no Secret Service would.
        pub unavailable: Arc<Mutex<bool>>,
    }

    impl MemoryKeyStore {
        pub fn set_unavailable(&self, v: bool) {
            *self.unavailable.lock().unwrap() = v;
        }
        fn check(&self) -> Result<(), VaultError> {
            if *self.unavailable.lock().unwrap() {
                Err(VaultError::Unavailable("no secret service".into()))
            } else {
                Ok(())
            }
        }
        pub fn raw(&self, name: &str) -> Option<Vec<u8>> {
            self.entries.lock().unwrap().get(name).cloned()
        }
    }

    impl KeyStore for MemoryKeyStore {
        fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultError> {
            self.check()?;
            Ok(self
                .entries
                .lock()
                .unwrap()
                .get(name)
                .cloned()
                .map(Zeroizing::new))
        }
        fn set(&self, name: &str, value: &[u8]) -> Result<(), VaultError> {
            self.check()?;
            self.entries
                .lock()
                .unwrap()
                .insert(name.to_string(), value.to_vec());
            Ok(())
        }
        fn delete(&self, name: &str) -> Result<(), VaultError> {
            self.check()?;
            self.entries.lock().unwrap().remove(name);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::MemoryKeyStore;
    use super::*;

    const DEVICE_KEYS: &str = "llamenos-encrypted-device-keys";

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "llamenos-vault-{tag}-{}",
            hex::encode(rand::rngs::OsRng.r#gen::<[u8; 8]>())
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn blob() -> serde_json::Value {
        serde_json::json!({ "salt": "00", "ciphertext": "11" })
    }

    #[test]
    fn a_record_round_trips_and_the_file_holds_no_plaintext() {
        let dir = tmp_dir("roundtrip");
        let vault = Vault::new(&dir, MemoryKeyStore::default());
        vault.set(DEVICE_KEYS, blob()).unwrap();
        assert_eq!(vault.get(DEVICE_KEYS).unwrap(), Some(blob()));
        let on_disk = std::fs::read(dir.join(VAULT_FILE)).unwrap();
        assert!(
            !String::from_utf8_lossy(&on_disk).contains("ciphertext"),
            "the record is sealed, not stored as JSON"
        );
    }

    /// The defect (#2145): on main the vault is opened with a password written in
    /// the source (`'llamenos-device-keys'`), so a disk copy opens under any
    /// install's copy of the binary. Here no key derivable from the source — not
    /// the old constant, not the label, not zeros — opens the file; only the
    /// keystore-held key does.
    #[test]
    fn only_the_keystore_held_key_opens_the_vault() {
        let dir = tmp_dir("only-key");
        let keys = MemoryKeyStore::default();
        let vault = Vault::new(&dir, keys.clone());
        vault.set(DEVICE_KEYS, blob()).unwrap();
        let file = std::fs::read(dir.join(VAULT_FILE)).unwrap();

        let held: [u8; 32] = keys.raw(VAULT_KEY_ENTRY).unwrap().try_into().unwrap();
        assert!(open(&held, &file).is_some(), "the keystore key opens it");

        let mut from_source = [0u8; 32];
        let constant = b"llamenos-device-keys";
        from_source[..constant.len()].copy_from_slice(constant);
        for guess in [from_source, [0u8; 32], {
            let mut g = [0u8; 32];
            let l = LABEL_DEVICE_KEYSTORE_WRAP.as_bytes();
            g[..l.len().min(32)].copy_from_slice(&l[..l.len().min(32)]);
            g
        }] {
            assert!(
                open(&guess, &file).is_none(),
                "a source-derived key must not open the vault"
            );
        }
    }

    #[test]
    fn a_disk_copy_without_the_keystore_reads_as_empty() {
        let dir = tmp_dir("diskcopy");
        let vault = Vault::new(&dir, MemoryKeyStore::default());
        vault.set(DEVICE_KEYS, blob()).unwrap();
        // Another machine: same file, a different (empty) keystore.
        let other = Vault::new(&dir, MemoryKeyStore::default());
        assert_eq!(other.get(DEVICE_KEYS).unwrap(), None);
        // And a different keystore key does not open it either.
        let wrong = MemoryKeyStore::default();
        wrong.set(VAULT_KEY_ENTRY, &[7u8; 32]).unwrap();
        assert_eq!(Vault::new(&dir, wrong).get(DEVICE_KEYS).unwrap(), None);
    }

    #[test]
    fn the_label_is_bound_as_associated_data() {
        let key = [3u8; 32];
        let mut records = Records::new();
        records.insert(DEVICE_KEYS.into(), blob());
        let sealed = seal(&key, &records).unwrap();
        let (nonce, ct) = sealed[1..].split_at(NONCE_LEN);
        let wrong_aad = Aes256Gcm::new((&key).into()).decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ct,
                aad: b"llamenos:stronghold:v1",
            },
        );
        assert!(wrong_aad.is_err());
    }

    #[test]
    fn a_tampered_file_does_not_open() {
        let key = [9u8; 32];
        let mut records = Records::new();
        records.insert(DEVICE_KEYS.into(), blob());
        let mut sealed = seal(&key, &records).unwrap();
        let last = sealed.len() - 1;
        sealed[last] ^= 1;
        assert!(open(&key, &sealed).is_none());
    }

    #[test]
    fn only_known_records_are_kept() {
        let vault = Vault::new(tmp_dir("names"), MemoryKeyStore::default());
        assert!(vault.set("anything-else", blob()).is_err());
        assert!(vault.get("anything-else").is_err());
        assert!(vault.delete("anything-else").is_err());
    }

    #[test]
    fn delete_removes_one_record_and_keeps_the_rest() {
        let vault = Vault::new(tmp_dir("delete"), MemoryKeyStore::default());
        vault.set(DEVICE_KEYS, blob()).unwrap();
        vault
            .set(ALLOWED_RECORDS[1], serde_json::json!({ "seq": 1 }))
            .unwrap();
        vault.delete(DEVICE_KEYS).unwrap();
        assert_eq!(vault.get(DEVICE_KEYS).unwrap(), None);
        assert_eq!(
            vault.get(ALLOWED_RECORDS[1]).unwrap(),
            Some(serde_json::json!({ "seq": 1 }))
        );
    }

    #[test]
    fn with_no_keystore_the_vault_refuses_to_enrol() {
        let keys = MemoryKeyStore::default();
        keys.set_unavailable(true);
        let vault = Vault::new(tmp_dir("nokeystore"), keys);
        assert!(matches!(vault.probe(), Err(VaultError::Unavailable(_))));
        let err = vault.set(DEVICE_KEYS, blob()).unwrap_err();
        assert!(
            err.to_string().starts_with("keystore_unavailable:"),
            "{err}"
        );
    }

    #[test]
    fn a_working_keystore_passes_the_probe_and_keeps_nothing() {
        let keys = MemoryKeyStore::default();
        let vault = Vault::new(tmp_dir("probe"), keys.clone());
        vault.probe().unwrap();
        assert!(keys.raw(PROBE_ENTRY).is_none());
    }

    #[test]
    fn the_lockout_survives_a_restart() {
        let dir = tmp_dir("restart");
        let keys = MemoryKeyStore::default();
        let before = Vault::new(&dir, keys.clone());
        before
            .set_lockout(Lockout {
                failed: 6,
                until_ms: 1_234_567,
            })
            .unwrap();
        drop(before);
        // A new process: new Vault value, the same OS keystore.
        let after = Vault::new(&dir, keys);
        assert_eq!(
            after.lockout().unwrap(),
            Lockout {
                failed: 6,
                until_ms: 1_234_567
            }
        );
    }

    #[test]
    fn a_corrupt_lockout_is_refused_not_reset() {
        let keys = MemoryKeyStore::default();
        keys.set(LOCKOUT_ENTRY, b"not json").unwrap();
        let vault = Vault::new(tmp_dir("corrupt"), keys);
        assert!(vault.lockout().is_err());
    }

    #[test]
    fn shred_removes_the_key_the_file_and_the_lockout() {
        let dir = tmp_dir("shred");
        let keys = MemoryKeyStore::default();
        let vault = Vault::new(&dir, keys.clone());
        vault.set(DEVICE_KEYS, blob()).unwrap();
        vault
            .set_lockout(Lockout {
                failed: 9,
                until_ms: 5,
            })
            .unwrap();
        let file = std::fs::read(dir.join(VAULT_FILE)).unwrap();
        let held: [u8; 32] = keys.raw(VAULT_KEY_ENTRY).unwrap().try_into().unwrap();

        vault.shred().unwrap();

        assert!(keys.raw(VAULT_KEY_ENTRY).is_none());
        assert!(keys.raw(LOCKOUT_ENTRY).is_none());
        assert!(!dir.join(VAULT_FILE).exists());
        assert_eq!(vault.get(DEVICE_KEYS).unwrap(), None);
        // A copy of the file taken before the shred is now unopenable: the only
        // key that opened it is gone from the machine.
        assert!(
            open(&held, &file).is_some(),
            "the test still holds the old key"
        );
        assert_eq!(
            Vault::new(&dir, keys).get(DEVICE_KEYS).unwrap(),
            None,
            "but the keystore no longer does"
        );
    }

    #[test]
    fn shred_also_removes_a_retired_stronghold_vault() {
        let dir = tmp_dir("retired");
        std::fs::write(dir.join(RETIRED_VAULT_FILE), b"old snapshot").unwrap();
        let vault = Vault::new(&dir, MemoryKeyStore::default());
        vault.shred().unwrap();
        assert!(!dir.join(RETIRED_VAULT_FILE).exists());
    }

    #[test]
    fn the_penalty_schedule() {
        assert_eq!(penalty_for(4), Penalty::Wait(0));
        assert_eq!(penalty_for(5), Penalty::Wait(30_000));
        assert_eq!(penalty_for(6), Penalty::Wait(30_000));
        assert_eq!(penalty_for(7), Penalty::Wait(120_000));
        assert_eq!(penalty_for(8), Penalty::Wait(120_000));
        assert_eq!(penalty_for(9), Penalty::Wait(600_000));
        assert_eq!(penalty_for(10), Penalty::Shred);
        assert_eq!(penalty_for(11), Penalty::Shred);
    }
}
