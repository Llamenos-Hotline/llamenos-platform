//! The desktop's at-rest device-key vault (#3207, #2145).
//!
//! What protects the device keys against someone holding a copy of the disk is
//! the credential envelope that already exists: the device key blob is sealed
//! under a key derived from the user's passphrase with Argon2id at production
//! cost (`packages/crypto/src/device_keys.rs`). An offline attacker faces one
//! Argon2id run per guess, with no other secret involved. This module adds no
//! second wrap, because none it could add would change that: Tauri Stronghold
//! wrapped the same blob in a vault whose password was written in the source,
//! and an OS keychain is declined by design on #3207 (it adds a platform daemon
//! dependency, missing or locked on many Linux installs, for a secret the
//! envelope already protects, and spreads the vault's security over three OS
//! implementations instead of one audited path).
//!
//! What it does:
//!
//! * the passphrase-encrypted device key blob, which only Rust reads or writes,
//!   and the records the webview persists (the verified sigchain head, the hub
//!   chain anchors) live in one JSON file, [`VAULT_FILE`], under the app data
//!   directory;
//! * the failed-unlock counter and lockout deadline live beside it in
//!   [`LOCKOUT_FILE`], so restarting the app does not reset them (the #2145
//!   defect: they were process memory), and the tenth failure deletes both;
//! * every write goes to a fresh temporary file created with mode 0600, is
//!   flushed to disk, and is renamed over the old file: a crash leaves the old
//!   file or the new one, never a torn one, and the file is never readable by
//!   another local user, not even for the moment before a `chmod`.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

/// The records file, in the app data directory.
pub const VAULT_FILE: &str = "vault.json";

/// The persisted failed-unlock state, beside [`VAULT_FILE`].
pub const LOCKOUT_FILE: &str = "unlock-lockout.json";

/// The Stronghold vault an earlier build wrote, opened with a password written
/// in the source. Nothing reads it any more; a wipe still removes it, because a
/// test install may have left one on disk holding a device key that constant opens.
const RETIRED_VAULT_FILE: &str = "vault.hold";

/// The answer to the attempt that wipes the vault. The webview matches "Keys wiped".
pub const TOO_MANY_ATTEMPTS: &str = "Too many failed attempts. Keys wiped.";

/// The passphrase-encrypted device key blob. Rust's own record: the commands
/// that produce a device key write it and `unlock_with_pin` reads it. It is NOT
/// in [`ALLOWED_RECORDS`], so no command hands it to the webview (#3613).
pub const DEVICE_KEYS_RECORD: &str = "llamenos-encrypted-device-keys";

/// The user-sigchain head the webview last verified (#2496), with its links.
pub const SIGCHAIN_HEAD_RECORD: &str = "llamenos-verified-sigchain-head";

/// The links of each hub's chain as this device verified them, one map keyed by
/// hub id (#3717): what proves a server restored from a backup is behind, not
/// forked. One fixed name, never one per hub, so the allowlist stays closed.
pub const HUB_CHAIN_LINKS_RECORD: &str = "llamenos-verified-hub-chain-links";

/// The records the webview may keep in the vault. Anything else is refused: the
/// vault is not a general key/value store a compromised renderer can fill. The
/// Playwright IPC mock keeps the same list (`MOCK_VAULT_RECORDS` in
/// tests/mocks/vault-storage.ts); `src/client/lib/vault-records.test.ts` pins
/// the two equal, and every record platform.ts stores to this list.
pub const ALLOWED_RECORDS: [&str; 5] = [
    SIGCHAIN_HEAD_RECORD,
    "llamenos-verified-hub-chain-anchors",
    HUB_CHAIN_LINKS_RECORD,
    // This user's own format-2 grants not yet stored by the server (#2961): the
    // durable copy of a fresh epoch's secret, each HPKE-sealed to a device key.
    "llamenos-group-key-grant-outbox",
    // Per admin, the members their device revoked on the server's report of an
    // erasure, until the admin dismisses the notice (#2961 Model 3, #3247): the
    // record of a server-driven revoke a server cannot suppress.
    "llamenos-erasure-revoked",
];

// ── The lockout ──────────────────────────────────────────────────────

/// The persisted failed-unlock state.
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
    /// The tenth failure: the vault is wiped.
    Wipe,
}

/// The schedule: 1-4 failures free, 5-6 → 30 s, 7-8 → 2 min, 9 → 10 min, 10 → wipe.
pub fn penalty_for(failed: u32) -> Penalty {
    match failed {
        0..=4 => Penalty::Wait(0),
        5..=6 => Penalty::Wait(30_000),
        7..=8 => Penalty::Wait(120_000),
        9 => Penalty::Wait(600_000),
        // The tenth failure, and any beyond it.
        _ => Penalty::Wipe,
    }
}

// ── The vault ────────────────────────────────────────────────────────

type Records = BTreeMap<String, serde_json::Value>;

fn check_record_name(name: &str) -> Result<(), String> {
    if ALLOWED_RECORDS.contains(&name) {
        Ok(())
    } else {
        Err(format!("vault: '{name}' is not a record this vault keeps"))
    }
}

/// The temporary file a write to `name` goes through before its rename.
fn tmp_name(name: &str) -> String {
    format!(".{name}.tmp")
}

/// The records file and the lockout file in one directory.
pub struct Vault {
    dir: PathBuf,
    /// Serialises every read-modify-write, so two commands running at once
    /// cannot lose a record or a counted failure between them.
    lock: Mutex<()>,
}

impl Vault {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            lock: Mutex::new(()),
        }
    }

    fn guard(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.lock
            .lock()
            .map_err(|_| "vault: lock poisoned".to_string())
    }

    /// The bytes of `name`, or `None` when it does not exist.
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        match std::fs::read(self.dir.join(name)) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("vault: cannot read {name}: {e}")),
        }
    }

    fn read_records(&self) -> Result<Records, String> {
        match self.read(VAULT_FILE)? {
            None => Ok(Records::new()),
            // A file that does not parse is refused, never read as empty: an
            // empty vault would be overwritten by the next write.
            Some(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("vault: {VAULT_FILE} is unreadable: {e}")),
        }
    }

    fn write_records(&self, records: &Records) -> Result<(), String> {
        let bytes = serde_json::to_vec(records).map_err(|e| format!("vault: {e}"))?;
        write_atomic(&self.dir, VAULT_FILE, &bytes)
    }

    pub fn get(&self, name: &str) -> Result<Option<serde_json::Value>, String> {
        check_record_name(name)?;
        let _g = self.guard()?;
        Ok(self.read_records()?.remove(name))
    }

    pub fn set(&self, name: &str, value: serde_json::Value) -> Result<(), String> {
        check_record_name(name)?;
        let _g = self.guard()?;
        let mut records = self.read_records()?;
        records.insert(name.to_string(), value);
        self.write_records(&records)
    }

    pub fn delete(&self, name: &str) -> Result<(), String> {
        check_record_name(name)?;
        let _g = self.guard()?;
        let mut records = self.read_records()?;
        if records.remove(name).is_some() {
            self.write_records(&records)?;
        }
        Ok(())
    }

    // ── the device key ──

    /// The device key blob, for Rust to unlock. No command returns it.
    pub fn device_keys(&self) -> Result<Option<serde_json::Value>, String> {
        let _g = self.guard()?;
        Ok(self.read_records()?.remove(DEVICE_KEYS_RECORD))
    }

    /// Replace the device key blob with one this process just produced. Refused
    /// while a lockout runs. The new key starts with no failures: the count
    /// guarded the blob this replaces, which is gone. A sigchain head verified
    /// for another identity is dropped in the same write; the same identity's is
    /// kept, so its rollback guard survives a restore.
    pub fn store_device_keys(
        &self,
        blob: serde_json::Value,
        signing_pubkey_hex: &str,
        now_ms: u64,
    ) -> Result<(), String> {
        let _g = self.guard()?;
        self.admit_locked(now_ms)?;
        let mut records = self.read_records()?;
        if records
            .get(SIGCHAIN_HEAD_RECORD)
            .is_some_and(|head| head["userPubkey"] != signing_pubkey_hex)
        {
            records.remove(SIGCHAIN_HEAD_RECORD);
        }
        records.insert(DEVICE_KEYS_RECORD.to_string(), blob);
        self.write_records(&records)?;
        self.clear_lockout_locked()
    }

    /// Delete every file the vault owns: the records, any temporary file a
    /// crash left behind, a retired Stronghold vault, and the lockout. Every
    /// deletion is attempted and the first error reported, with one exception:
    /// the lockout goes only once everything else is gone. A wipe that could not
    /// delete the device key must not reset the count that guards it; the count
    /// stays, and [`Vault::begin_attempt`] refuses and retries the wipe.
    pub fn wipe(&self) -> Result<(), String> {
        let _g = self.guard()?;
        self.wipe_locked()
    }

    /// [`Vault::wipe`], for a caller already holding the guard.
    fn wipe_locked(&self) -> Result<(), String> {
        let remove = |name: &str| match std::fs::remove_file(self.dir.join(name)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to delete {name}: {e}")),
        };
        let mut result = Ok(());
        for name in [
            VAULT_FILE.to_string(),
            tmp_name(VAULT_FILE),
            RETIRED_VAULT_FILE.to_string(),
        ] {
            result = result.and(remove(&name));
        }
        result?;
        remove(LOCKOUT_FILE).and(remove(&tmp_name(LOCKOUT_FILE)))
    }

    // ── lockout ──

    fn read_lockout(&self) -> Result<Lockout, String> {
        match self.read(LOCKOUT_FILE)? {
            None => Ok(Lockout::default()),
            // An unreadable record is not "no failures": it is refused, so a
            // damaged counter is not a way to reset it.
            Some(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| "vault: the lockout record is corrupt".to_string()),
        }
    }

    fn write_lockout(&self, lockout: Lockout) -> Result<(), String> {
        let bytes = serde_json::to_vec(&lockout).map_err(|e| format!("vault: {e}"))?;
        write_atomic(&self.dir, LOCKOUT_FILE, &bytes)
    }

    #[cfg(test)]
    pub fn lockout(&self) -> Result<Lockout, String> {
        let _g = self.guard()?;
        self.read_lockout()
    }

    /// The gate every attempt on the device key passes at `now_ms`: refused
    /// while a lockout runs.
    ///
    /// The deadline is wall-clock time, so a clock that stepped back since it was
    /// written leaves it further off than the count's penalty (#3613). It is then
    /// brought in to the penalty, on disk, so the wait runs out.
    fn admit_locked(&self, now_ms: u64) -> Result<Lockout, String> {
        let mut lockout = self.read_lockout()?;
        let penalty_ms = match penalty_for(lockout.failed) {
            Penalty::Wait(ms) => ms,
            // The count already reached the wipe, so an earlier wipe did not
            // finish: nothing is let through; the wipe is retried.
            Penalty::Wipe => {
                self.wipe_locked()
                    .map_err(|e| format!("Keys could not be wiped: {e}"))?;
                return Err(TOO_MANY_ATTEMPTS.to_string());
            }
        };
        let latest = now_ms.saturating_add(penalty_ms);
        if lockout.until_ms > latest {
            lockout.until_ms = latest;
            self.write_lockout(lockout)?;
        }
        if now_ms < lockout.until_ms {
            let remaining = (lockout.until_ms - now_ms).div_ceil(1000);
            return Err(format!("Locked out. Try again in {remaining} seconds"));
        }
        Ok(lockout)
    }

    /// Start one unlock attempt at `now_ms`: refused while a lockout runs,
    /// otherwise the failure count is advanced on disk BEFORE the passphrase is
    /// checked, and the new count returned. Killing the process between the
    /// guess and its verdict therefore still costs the attempt; only
    /// [`Vault::clear_lockout`] or a replaced key gives it back.
    pub fn begin_attempt(&self, now_ms: u64) -> Result<u32, String> {
        let _g = self.guard()?;
        let lockout = self.admit_locked(now_ms)?;
        let failed = lockout.failed.saturating_add(1);
        self.write_lockout(Lockout {
            failed,
            until_ms: lockout.until_ms,
        })?;
        Ok(failed)
    }

    /// Hold off further attempts until `until_ms`, keeping the current count.
    pub fn lock_until(&self, until_ms: u64) -> Result<(), String> {
        let _g = self.guard()?;
        let lockout = self.read_lockout()?;
        self.write_lockout(Lockout {
            failed: lockout.failed,
            until_ms: until_ms.max(lockout.until_ms),
        })
    }

    /// A successful unlock: no failures, no lockout.
    pub fn clear_lockout(&self) -> Result<(), String> {
        let _g = self.guard()?;
        self.clear_lockout_locked()
    }

    /// [`Vault::clear_lockout`], for a caller already holding the guard.
    fn clear_lockout_locked(&self) -> Result<(), String> {
        match std::fs::remove_file(self.dir.join(LOCKOUT_FILE)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("vault: cannot clear the lockout: {e}")),
        }
    }
}

/// Create `dir` if needed, owner-only on Unix.
fn ensure_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
    };
    #[cfg(not(unix))]
    let created = std::fs::create_dir_all(dir);
    created.map_err(|e| format!("vault: cannot create {dir:?}: {e}"))
}

/// Replace `dir/name` with `bytes`, atomically.
///
/// The bytes go to a temporary file in the same directory, created fresh
/// (`create_new`, so a file or link someone left at that path is never written
/// through) with mode 0600 on Unix from the first byte, flushed to disk, then
/// renamed over the target. The rename keeps the temporary file's inode and so
/// its mode. On Unix the directory is flushed too, so the rename itself
/// survives a power cut.
fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    ensure_dir(dir)?;
    let tmp = dir.join(tmp_name(name));
    let fail = |what: &str, e: std::io::Error| format!("vault: cannot {what} {name}: {e}");

    // A temporary file left by a crash is debris, never reused.
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(fail("clear the temporary file for", e)),
    }

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&tmp).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(fail("write", e));
    }
    if let Err(e) = std::fs::rename(&tmp, dir.join(name)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(fail("replace", e));
    }
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|d| d.sync_all())
        .map_err(|e| fail("flush the directory holding", e))?;
    Ok(())
}

// ── Tauri commands ───────────────────────────────────────────────────

/// Whether a device key is stored. The blob itself stays in Rust.
#[tauri::command]
pub fn has_device_keys(vault: tauri::State<'_, Vault>) -> Result<bool, String> {
    Ok(vault.device_keys()?.is_some())
}

/// One record from the vault, or `null`. Only the names in [`ALLOWED_RECORDS`].
#[tauri::command]
pub fn secure_store_get(
    vault: tauri::State<'_, Vault>,
    name: String,
) -> Result<Option<serde_json::Value>, String> {
    vault.get(&name)
}

/// Write one record into the vault.
#[tauri::command]
pub fn secure_store_set(
    vault: tauri::State<'_, Vault>,
    name: String,
    value: serde_json::Value,
) -> Result<(), String> {
    vault.set(&name, value)
}

/// Remove one record from the vault.
#[tauri::command]
pub fn secure_store_delete(vault: tauri::State<'_, Vault>, name: String) -> Result<(), String> {
    vault.delete(&name)
}

#[cfg(test)]
pub(crate) fn scratch_dir(tag: &str) -> PathBuf {
    use rand::Rng;
    let dir = std::env::temp_dir().join(format!(
        "llamenos-vault-{tag}-{}",
        hex::encode(rand::rngs::OsRng.r#gen::<[u8; 8]>())
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blob() -> serde_json::Value {
        serde_json::json!({ "salt": "00", "ciphertext": "11" })
    }

    const IDENTITY: &str = "aa";

    fn store_key(vault: &Vault) {
        vault.store_device_keys(blob(), IDENTITY, 0).unwrap();
    }

    fn head(user_pubkey: &str) -> serde_json::Value {
        serde_json::json!({ "userPubkey": user_pubkey, "seq": 1 })
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_record_round_trips() {
        let vault = Vault::new(scratch_dir("roundtrip"));
        vault.set(SIGCHAIN_HEAD_RECORD, head(IDENTITY)).unwrap();
        assert_eq!(
            vault.get(SIGCHAIN_HEAD_RECORD).unwrap(),
            Some(head(IDENTITY))
        );
    }

    /// The file holds the envelope exactly as it was produced and nothing
    /// else: no passphrase, no derived key, no second wrap.
    #[test]
    fn the_file_holds_only_the_envelope() {
        let dir = scratch_dir("contents");
        let vault = Vault::new(&dir);
        store_key(&vault);
        let on_disk: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join(VAULT_FILE)).unwrap()).unwrap();
        assert_eq!(on_disk, serde_json::json!({ DEVICE_KEYS_RECORD: blob() }));
    }

    #[cfg(unix)]
    #[test]
    fn every_file_is_written_owner_only() {
        let dir = scratch_dir("mode").join("app-data");
        let vault = Vault::new(&dir);
        store_key(&vault);
        vault.begin_attempt(0).unwrap();
        assert_eq!(mode(&dir.join(VAULT_FILE)), 0o600);
        assert_eq!(mode(&dir.join(LOCKOUT_FILE)), 0o600);
        assert_eq!(
            mode(&dir),
            0o700,
            "a directory the vault creates is owner-only"
        );
    }

    /// A file a crash left at the temporary path — here world-readable — is
    /// discarded, not written through: the new file is fresh and owner-only.
    #[cfg(unix)]
    #[test]
    fn a_leftover_temporary_file_is_never_reused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("leftover");
        let tmp = dir.join(tmp_name(VAULT_FILE));
        std::fs::write(&tmp, b"torn").unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).unwrap();

        let vault = Vault::new(&dir);
        store_key(&vault);

        assert!(!tmp.exists(), "the write renamed its temporary file away");
        assert_eq!(mode(&dir.join(VAULT_FILE)), 0o600);
        assert_eq!(vault.device_keys().unwrap(), Some(blob()));
    }

    /// Write-then-rename: a write that fails before its rename leaves the old
    /// file whole. Here the temporary path is made unwritable (a non-empty
    /// directory sits on it), so the write fails at the temporary file.
    #[test]
    fn a_failed_write_leaves_the_previous_file_intact() {
        let dir = scratch_dir("atomic");
        let vault = Vault::new(&dir);
        store_key(&vault);
        let before = std::fs::read(dir.join(VAULT_FILE)).unwrap();

        let blocker = dir.join(tmp_name(VAULT_FILE));
        std::fs::create_dir(&blocker).unwrap();
        std::fs::write(blocker.join("x"), b"x").unwrap();
        assert!(
            vault
                .set(ALLOWED_RECORDS[1], serde_json::json!({ "seq": 1 }))
                .is_err()
        );

        assert_eq!(std::fs::read(dir.join(VAULT_FILE)).unwrap(), before);
        assert_eq!(vault.device_keys().unwrap(), Some(blob()));
        assert_eq!(vault.get(ALLOWED_RECORDS[1]).unwrap(), None);
    }

    #[test]
    fn an_unreadable_vault_is_refused_not_read_as_empty() {
        let dir = scratch_dir("corrupt-vault");
        std::fs::write(dir.join(VAULT_FILE), b"{ not json").unwrap();
        let vault = Vault::new(&dir);
        assert!(vault.device_keys().is_err());
        assert!(
            vault.set(ALLOWED_RECORDS[1], serde_json::json!(1)).is_err(),
            "a write must not replace a file it could not read"
        );
        assert_eq!(std::fs::read(dir.join(VAULT_FILE)).unwrap(), b"{ not json");
    }

    #[test]
    fn only_known_records_are_kept() {
        let vault = Vault::new(scratch_dir("names"));
        assert!(vault.set("anything-else", blob()).is_err());
        assert!(vault.get("anything-else").is_err());
        assert!(vault.delete("anything-else").is_err());
        // A name per hub is not a record either: the held chains are one map
        // under one name, so the webview cannot mint records by choosing ids.
        let per_hub = format!("{HUB_CHAIN_LINKS_RECORD}:hub-1");
        assert!(vault.set(&per_hub, blob()).is_err());
        assert!(vault.get(&per_hub).is_err());
    }

    /// The held hub chains (#3717) are kept, beside the anchors, and removed
    /// on their own and by a wipe: they name members and their roles.
    #[test]
    fn the_held_hub_chains_are_kept_and_removed() {
        let dir = scratch_dir("hub-chain-links");
        let vault = Vault::new(&dir);
        let held = serde_json::json!({
            "hub-1": { "head": { "seq": 2, "hash": "22" }, "links": [{ "seq": 1 }, { "seq": 2 }] },
        });
        vault.set(HUB_CHAIN_LINKS_RECORD, held.clone()).unwrap();
        assert_eq!(
            vault.get(HUB_CHAIN_LINKS_RECORD).unwrap(),
            Some(held.clone())
        );

        vault.delete(HUB_CHAIN_LINKS_RECORD).unwrap();
        assert_eq!(vault.get(HUB_CHAIN_LINKS_RECORD).unwrap(), None);

        vault.set(HUB_CHAIN_LINKS_RECORD, held).unwrap();
        vault.wipe().unwrap();
        assert_eq!(vault.get(HUB_CHAIN_LINKS_RECORD).unwrap(), None);
        assert!(!dir.join(VAULT_FILE).exists());
    }

    #[test]
    fn delete_removes_one_record_and_keeps_the_rest() {
        let vault = Vault::new(scratch_dir("delete"));
        store_key(&vault);
        vault.set(SIGCHAIN_HEAD_RECORD, head(IDENTITY)).unwrap();
        vault
            .set(ALLOWED_RECORDS[1], serde_json::json!({ "seq": 1 }))
            .unwrap();
        vault.delete(SIGCHAIN_HEAD_RECORD).unwrap();
        assert_eq!(vault.get(SIGCHAIN_HEAD_RECORD).unwrap(), None);
        assert_eq!(vault.device_keys().unwrap(), Some(blob()));
        assert_eq!(
            vault.get(ALLOWED_RECORDS[1]).unwrap(),
            Some(serde_json::json!({ "seq": 1 }))
        );
    }

    /// The #2145 defect was a counter in process memory. Here a second `Vault`
    /// over the same directory stands for the app after a restart.
    #[test]
    fn the_lockout_survives_a_restart() {
        let dir = scratch_dir("restart");
        let before = Vault::new(&dir);
        for _ in 0..6 {
            before.begin_attempt(1_000).unwrap();
        }
        before.lock_until(1_234_567).unwrap();
        drop(before);

        let after = Vault::new(&dir);
        assert_eq!(
            after.lockout().unwrap(),
            Lockout {
                failed: 6,
                until_ms: 1_234_567
            }
        );
        let err = after.begin_attempt(1_000).unwrap_err();
        assert!(err.starts_with("Locked out. Try again in"), "{err}");
        assert_eq!(
            after.begin_attempt(1_234_567).unwrap(),
            7,
            "once the lockout ends the count carries on from where it was"
        );
    }

    #[test]
    fn an_attempt_is_counted_before_its_verdict() {
        let dir = scratch_dir("counted");
        let vault = Vault::new(&dir);
        assert_eq!(vault.begin_attempt(0).unwrap(), 1);
        // The process dies here, before the passphrase is checked.
        drop(vault);
        assert_eq!(Vault::new(&dir).lockout().unwrap().failed, 1);
    }

    #[test]
    fn clearing_the_lockout_resets_it() {
        let vault = Vault::new(scratch_dir("clear"));
        vault.begin_attempt(0).unwrap();
        vault.lock_until(99).unwrap();
        vault.clear_lockout().unwrap();
        assert_eq!(vault.lockout().unwrap(), Lockout::default());
    }

    #[test]
    fn a_corrupt_lockout_is_refused_not_reset() {
        let dir = scratch_dir("corrupt");
        std::fs::write(dir.join(LOCKOUT_FILE), b"not json").unwrap();
        let vault = Vault::new(&dir);
        assert!(vault.lockout().is_err());
        assert!(vault.begin_attempt(0).is_err());
    }

    #[test]
    fn wipe_removes_every_file_the_vault_owns() {
        let dir = scratch_dir("wipe");
        let vault = Vault::new(&dir);
        store_key(&vault);
        vault.begin_attempt(0).unwrap();
        std::fs::write(dir.join(tmp_name(VAULT_FILE)), b"debris").unwrap();
        std::fs::write(dir.join(RETIRED_VAULT_FILE), b"old snapshot").unwrap();

        vault.wipe().unwrap();

        for name in [
            VAULT_FILE,
            LOCKOUT_FILE,
            &tmp_name(VAULT_FILE),
            RETIRED_VAULT_FILE,
        ] {
            assert!(!dir.join(name).exists(), "{name} is deleted");
        }
        assert_eq!(vault.device_keys().unwrap(), None);
        assert_eq!(vault.lockout().unwrap(), Lockout::default());
    }

    /// A wipe that cannot delete the device key keeps the count, so the reset it
    /// would otherwise give an attacker never happens.
    #[test]
    fn a_wipe_that_cannot_delete_the_vault_keeps_the_lockout() {
        let dir = scratch_dir("wipe-partial");
        let vault = Vault::new(&dir);
        for _ in 0..10 {
            vault.begin_attempt(0).unwrap();
        }
        let blocker = dir.join(VAULT_FILE);
        std::fs::create_dir(&blocker).unwrap();
        std::fs::write(blocker.join("x"), b"x").unwrap();

        assert!(vault.wipe().is_err());

        assert_eq!(
            vault.lockout().unwrap().failed,
            10,
            "the count is not reset"
        );
    }

    /// With the count already at the wipe, no attempt is let through to the
    /// passphrase check: it is refused and the wipe is retried.
    #[test]
    fn an_attempt_past_the_wipe_is_refused_and_the_wipe_retried() {
        let dir = scratch_dir("wipe-retry");
        let vault = Vault::new(&dir);
        store_key(&vault);
        for _ in 0..10 {
            vault.begin_attempt(0).unwrap();
        }

        assert_eq!(vault.begin_attempt(0).unwrap_err(), TOO_MANY_ATTEMPTS);

        assert!(!dir.join(VAULT_FILE).exists());
        assert_eq!(vault.lockout().unwrap(), Lockout::default());
    }

    #[test]
    fn wiping_an_empty_vault_is_not_an_error() {
        Vault::new(scratch_dir("wipe-empty")).wipe().unwrap();
    }

    /// The record is Rust's: the three webview commands are `get`, `set` and
    /// `delete`, and each refuses it (#3613).
    #[test]
    fn the_webview_commands_refuse_the_device_key_record() {
        let dir = scratch_dir("device-record");
        std::fs::write(
            dir.join(VAULT_FILE),
            serde_json::to_vec(&serde_json::json!({ DEVICE_KEYS_RECORD: blob() })).unwrap(),
        )
        .unwrap();
        let vault = Vault::new(&dir);
        let before = std::fs::read(dir.join(VAULT_FILE)).unwrap();

        assert!(vault.get(DEVICE_KEYS_RECORD).is_err(), "get");
        assert!(vault.set(DEVICE_KEYS_RECORD, blob()).is_err(), "set");
        assert!(vault.delete(DEVICE_KEYS_RECORD).is_err(), "delete");
        assert_eq!(std::fs::read(dir.join(VAULT_FILE)).unwrap(), before);
    }

    /// A clock that stepped back after a lockout was written leaves a deadline
    /// further off than any penalty. The wait is the penalty, and it passes.
    #[test]
    fn a_deadline_beyond_the_penalty_is_capped() {
        const NOW: u64 = 1_000_000_000;
        let dir = scratch_dir("clock-step");
        let vault = Vault::new(&dir);
        for _ in 0..5 {
            vault.begin_attempt(NOW).unwrap();
        }
        vault.lock_until(NOW + 10 * 60 * 60 * 1000).unwrap();

        assert_eq!(
            vault.begin_attempt(NOW).unwrap_err(),
            "Locked out. Try again in 30 seconds"
        );
        // Written down, so the capped wait runs out and survives a restart.
        assert_eq!(Vault::new(&dir).begin_attempt(NOW + 30_000).unwrap(), 6);
    }

    /// Replacing the key is gated like unlocking it, and the old one stays until
    /// the replacement is allowed. The new key starts with no failures.
    #[test]
    fn a_lockout_refuses_a_replacement_and_a_replacement_resets_the_count() {
        let vault = Vault::new(scratch_dir("replace"));
        store_key(&vault);
        for _ in 0..5 {
            vault.begin_attempt(0).unwrap();
        }
        vault.lock_until(30_000).unwrap();

        let next = serde_json::json!({ "salt": "22" });
        assert!(vault.store_device_keys(next.clone(), IDENTITY, 0).is_err());
        assert_eq!(vault.device_keys().unwrap(), Some(blob()));

        vault
            .store_device_keys(next.clone(), IDENTITY, 30_000)
            .unwrap();
        assert_eq!(vault.device_keys().unwrap(), Some(next));
        assert_eq!(vault.lockout().unwrap(), Lockout::default());
    }

    #[test]
    fn a_replacement_drops_only_another_identitys_sigchain_head() {
        let vault = Vault::new(scratch_dir("head"));
        vault.set(SIGCHAIN_HEAD_RECORD, head(IDENTITY)).unwrap();
        store_key(&vault);
        assert_eq!(
            vault.get(SIGCHAIN_HEAD_RECORD).unwrap(),
            Some(head(IDENTITY))
        );
        vault.store_device_keys(blob(), "bb", 0).unwrap();
        assert_eq!(vault.get(SIGCHAIN_HEAD_RECORD).unwrap(), None);
    }

    #[test]
    fn the_penalty_schedule() {
        assert_eq!(penalty_for(4), Penalty::Wait(0));
        assert_eq!(penalty_for(5), Penalty::Wait(30_000));
        assert_eq!(penalty_for(6), Penalty::Wait(30_000));
        assert_eq!(penalty_for(7), Penalty::Wait(120_000));
        assert_eq!(penalty_for(8), Penalty::Wait(120_000));
        assert_eq!(penalty_for(9), Penalty::Wait(600_000));
        assert_eq!(penalty_for(10), Penalty::Wipe);
        assert_eq!(penalty_for(11), Penalty::Wipe);
    }
}
