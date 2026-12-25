//! Shared Argon2id KDF parameters.
//!
//! Centralized to ensure device_keys and encryption modules use identical
//! parameters. The `test-kdf` feature gates fast parameters for test/debug builds.

// C-M3: Prevent test-kdf from being compiled into release builds.
// debug_assertions is disabled in --release; this fires before any other code compiles.
// The Android emulator build (scripts/build-mobile.sh, CI android-e2e job) uses the
// `emulator` Cargo profile instead of `--release` for exactly this reason — it inherits
// release's optimizations but keeps debug_assertions on, so it passes this guard while
// a real `--release` build (shipped to production devices/browsers) still fails.
#[cfg(all(feature = "test-kdf", not(debug_assertions)))]
compile_error!(
    "The `test-kdf` feature MUST NOT be enabled in release builds. \
     It reduces Argon2id KDF resistance from ~seconds to ~microseconds per guess, \
     making brute-force of device PIN encryption trivially fast."
);

/// KDF version byte stored in encrypted key material for future-proofing.
/// v2 = Argon2id (64MB, 3 iterations, 4 parallelism).
pub const KDF_VERSION: u8 = 2;

/// Argon2id parameters — tuned for GPU/ASIC resistance.
/// The `test-kdf` feature uses minimal params so emulator tests finish in seconds.
#[cfg(not(feature = "test-kdf"))]
pub const ARGON2_M_COST_KIB: u32 = 65_536; // 64 MB
#[cfg(not(feature = "test-kdf"))]
pub const ARGON2_T_COST: u32 = 3; // 3 iterations
#[cfg(not(feature = "test-kdf"))]
pub const ARGON2_P_COST: u32 = 4; // 4 lanes

#[cfg(feature = "test-kdf")]
pub const ARGON2_M_COST_KIB: u32 = 1_024; // 1 MB
#[cfg(feature = "test-kdf")]
pub const ARGON2_T_COST: u32 = 1;
#[cfg(feature = "test-kdf")]
pub const ARGON2_P_COST: u32 = 1;

/// Length of every key this crate derives with Argon2id (an AES-256-GCM KEK).
pub const ARGON2_OUTPUT_LEN: usize = 32;

/// Most threads the Argon2id lane pool runs: the production lane count. More
/// threads than lanes would idle; a backup carrying more lanes than this shares
/// these threads, with an identical result.
const MAX_LANE_THREADS: usize = ARGON2_P_COST as usize;

/// Why an Argon2id derivation produced no key.
#[derive(Debug)]
pub enum KdfError {
    /// Argon2 refused the parameters or inputs, or the memory matrix could not
    /// be allocated.
    Argon2(argon2::Error),
    /// Not even one lane thread could be started. Nothing was derived — there is
    /// no sequential fallback that could derive a different key — and the next
    /// call tries to start the pool again.
    LanePool(String),
}

impl std::fmt::Display for KdfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KdfError::Argon2(e) => write!(f, "{e}"),
            KdfError::LanePool(e) => write!(f, "Argon2id lane threads could not start: {e}"),
        }
    }
}

impl std::error::Error for KdfError {}

impl From<argon2::Error> for KdfError {
    fn from(e: argon2::Error) -> Self {
        KdfError::Argon2(e)
    }
}

static LANE_POOL: std::sync::Mutex<Option<std::sync::Arc<rayon::ThreadPool>>> =
    std::sync::Mutex::new(None);

/// The pool Argon2id's lanes run on — the crate's own, never rayon's global
/// pool. rayon builds its global pool on first use and, if it cannot spawn its
/// threads, panics on that call and every later one ("The global thread pool
/// has not been initialized"); a host app's own rayon work would also queue in
/// front of an unlock there. This pool is started on the first derivation with
/// `min(available parallelism, MAX_LANE_THREADS)` threads, then with one thread
/// if that fails; if both fail the error is returned and nothing is cached, so
/// the next derivation tries again.
fn lane_pool() -> Result<std::sync::Arc<rayon::ThreadPool>, KdfError> {
    let mut slot = LANE_POOL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(pool) = slot.as_ref() {
        return Ok(pool.clone());
    }
    let wanted = std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .clamp(1, MAX_LANE_THREADS);
    let build = |threads: usize| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("llamenos-argon2-{i}"))
            .build()
    };
    let pool = build(wanted)
        .or_else(|_| build(1))
        .map_err(|e| KdfError::LanePool(e.to_string()))?;
    let pool = std::sync::Arc::new(pool);
    *slot = Some(pool.clone());
    Ok(pool)
}

/// Start the Argon2id lane pool now, if it is not running yet. A PIN unlock
/// calls this BEFORE it counts the attempt: once the pool is up a derivation
/// cannot fail to start its lanes, so a pool that cannot start is reported as
/// that, and never costs an attempt toward the wipe.
pub fn start_lane_pool() -> Result<(), KdfError> {
    lane_pool().map(drop)
}

/// The crate's one Argon2id call: Argon2id v0x13 over `credential` and `salt`
/// with the given cost, into a 32-byte key that is wiped on drop.
///
/// Every PIN/passphrase KDF in the crate goes through here (device keys,
/// `encrypt_with_pin`, the backup PIN block), and so does the desktop shell.
/// `p_cost` is the Argon2 lane count — a KDF parameter that is part of the
/// output, never a thread count. With argon2's `parallel` feature the lanes of
/// each slice are computed on [`lane_pool`]; Argon2 makes lanes within a slice
/// independent by construction, so the scheduling can change how fast the key
/// is produced and never which key (pinned by `tests/fixtures/argon2id-kdf-vectors.json`).
///
/// The memory matrix (`m_cost_kib` KiB) is allocated here and wiped before it
/// is freed. argon2's `zeroize` feature wipes only the initial hash and the
/// final block hash; `hash_password_into` leaves the matrix to the allocator
/// (0.5 and 0.6 alike), and the XOR of its last column is the pre-image of the
/// derived key, so a freed copy would hand the key to whoever reads that memory.
pub fn derive_argon2id_key(
    credential: &[u8],
    salt: &[u8],
    m_cost_kib: u32,
    t_cost: u32,
    p_cost: u32,
) -> Result<zeroize::Zeroizing<[u8; ARGON2_OUTPUT_LEN]>, KdfError> {
    let pool = lane_pool()?;
    derive_argon2id_key_on(&pool, credential, salt, m_cost_kib, t_cost, p_cost)
}

/// [`derive_argon2id_key`] with its lanes on `pool`. Separate so the tests can
/// pin the key on pools of every size, one thread included.
fn derive_argon2id_key_on(
    pool: &rayon::ThreadPool,
    credential: &[u8],
    salt: &[u8],
    m_cost_kib: u32,
    t_cost: u32,
    p_cost: u32,
) -> Result<zeroize::Zeroizing<[u8; ARGON2_OUTPUT_LEN]>, KdfError> {
    let params = argon2::Params::new(m_cost_kib, t_cost, p_cost, Some(ARGON2_OUTPUT_LEN))?;
    let block_count = params.block_count();
    let argon2 = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    // `Zeroizing<Vec<Block>>` wipes every block, then the spare capacity, on
    // drop — on the error path as well. A failed allocation is an error, not an
    // abort, as it is inside `hash_password_into`.
    let mut blocks: zeroize::Zeroizing<Vec<argon2::Block>> = zeroize::Zeroizing::new(Vec::new());
    blocks
        .try_reserve_exact(block_count)
        .map_err(|_| argon2::Error::OutOfMemory)?;
    blocks.resize(block_count, argon2::Block::default());
    let mut key = zeroize::Zeroizing::new([0u8; ARGON2_OUTPUT_LEN]);
    pool.install(|| {
        argon2.hash_password_into_with_memory(credential, salt, key.as_mut(), blocks.as_mut_slice())
    })?;
    Ok(key)
}

/// [`derive_argon2id_key`] at this build's parameters ([`ARGON2_M_COST_KIB`],
/// [`ARGON2_T_COST`], [`ARGON2_P_COST`]).
pub fn derive_argon2id_key_at_build_params(
    credential: &[u8],
    salt: &[u8],
) -> Result<zeroize::Zeroizing<[u8; ARGON2_OUTPUT_LEN]>, KdfError> {
    derive_argon2id_key(
        credential,
        salt,
        ARGON2_M_COST_KIB,
        ARGON2_T_COST,
        ARGON2_P_COST,
    )
}

/// Known-answer vectors for every Argon2id parameter set the crate derives with
/// (#3281). The expected keys in `tests/fixtures/argon2id-kdf-vectors.json` were
/// computed with argon2 0.5 (sequential lanes), before the move to 0.6 with
/// parallel lanes, and are never regenerated by a routine vector refresh: a moved
/// key would lock every existing PIN-encrypted blob out, so if one moves the
/// change is wrong, not the vector.
///
/// Each vector also carries blobs sealed under its key, so every platform checks
/// the KDF through the entry points the app really calls (#4052):
/// - `deviceKeys`, an `EncryptedDeviceKeys` for the two sets a build can derive
///   with, through the production unlock (`unlock_device_keys` —
///   `mobileUnlock` over UniFFI). Unlock derives at the BUILD's parameters, so
///   the blob for the build's own set opens, and only that one.
/// - `backupJson`, a backup file whose PIN block records the vector's own
///   parameters, through the production restore (`open_backup` —
///   `mobileRestoreBackupAndLoad`). Restore derives at the FILE's parameters,
///   so every backup opens on every build. This is how a `test-kdf` build — the
///   Android emulator library — still runs production 4-lane Argon2id.
/// - `pinBlob`, an `EncryptedKeyData` for `decrypt_with_pin` (`decryptWithPin`),
///   which is exported but no app calls to unlock: the same rule as `deviceKeys`.
#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use serde_json::{json, Value};
    use sha2::Digest;

    pub(crate) const KAT_PATH: &str = "tests/fixtures/argon2id-kdf-vectors.json";

    /// Creation time written into each vector's backup file (already on the hour).
    const BACKUP_CREATED_AT: u64 = 1_766_534_400;

    /// Name of the parameter set this build derives with.
    fn build_param_set() -> &'static str {
        if cfg!(feature = "test-kdf") {
            "test-kdf"
        } else {
            "production"
        }
    }

    /// (set, m KiB, t, p, credential). `production` and `test-kdf` are the two
    /// sets `ARGON2_*` can be; `backup-envelope` sets are ones a backup file may
    /// carry (`backup::check_backup_kdf_params` honours them) — eight lanes, more
    /// than any build writes, and an odd lane count.
    const CASES: &[(&str, u32, u32, u32, &str)] = &[
        ("production", 65_536, 3, 4, "24681357"),
        (
            "production",
            65_536,
            3,
            4,
            "contraseña segura ñ 🔐 passphrase",
        ),
        ("test-kdf", 1_024, 1, 1, "24681357"),
        ("backup-envelope", 8_192, 2, 8, "backup passphrase 8"),
        ("backup-envelope", 3_072, 1, 3, "13572468"),
    ];

    fn generate() -> Value {
        let mut vectors = Vec::new();
        for (i, (set, m, t, p, credential)) in CASES.iter().enumerate() {
            let mut r = crate::vectors::rng(&format!("argon2id-kdf/{i}"));
            let salt = crate::vectors::bytes32(&mut r);
            let key = derive_argon2id_key(credential.as_bytes(), &salt, *m, *t, *p).unwrap();
            let mut v = json!({
                "paramSet": set,
                "credential": credential,
                "saltHex": hex::encode(salt),
                "mCostKib": m,
                "tCost": t,
                "pCost": p,
                "outputLen": ARGON2_OUTPUT_LEN,
                "keyHex": hex::encode(*key),
            });
            // A `decrypt_with_pin` blob (`EncryptedKeyData`) sealed under that
            // key, for the two sets a build can derive with. No app unlocks with
            // it; the production unlock reads `deviceKeys` below.
            if *set != "backup-envelope" {
                let nonce: [u8; 12] = crate::vectors::bytes32(&mut r)[..12].try_into().unwrap();
                let key_material = hex::encode(crate::vectors::bytes32(&mut r));
                let pubkey_hex = hex::encode(crate::vectors::bytes32(&mut r));
                let ciphertext = Aes256Gcm::new_from_slice(key.as_slice())
                    .unwrap()
                    .encrypt(Nonce::from_slice(&nonce), key_material.as_bytes())
                    .unwrap();
                let key_id = sha2::Sha256::digest(
                    format!("{}{pubkey_hex}", crate::labels::HMAC_KEYID_PREFIX).as_bytes(),
                );
                v["pinBlob"] = serde_json::to_value(crate::encryption::EncryptedKeyData {
                    salt: hex::encode(salt),
                    iterations: 0,
                    nonce: hex::encode(nonce),
                    ciphertext: hex::encode(ciphertext),
                    pubkey: hex::encode(&key_id[..8]),
                })
                .unwrap();
                v["keyMaterial"] = json!(key_material);
            }
            // The device the remaining blobs hold, and the blobs: all drawn after
            // every value above, so appending them left the pinned values where
            // they were.
            let secrets = crate::device_keys::DeviceSecrets {
                signing_seed: crate::vectors::bytes32(&mut r),
                encryption_seed: crate::vectors::bytes32(&mut r),
                kem_seed: crate::vectors::bytes32(&mut r),
            };
            let state =
                crate::device_keys::DeviceKeyState::of(&format!("argon2id-kat-{i}"), &secrets);
            if *set != "backup-envelope" {
                let device_keys = crate::device_keys::seal_device_secrets(
                    &secrets,
                    &key,
                    &salt,
                    &crate::vectors::nonce12(&mut r),
                    [*m, *t, *p],
                    &state,
                )
                .unwrap();
                v["deviceKeys"] = serde_json::to_value(device_keys).unwrap();
            }
            let sealing = crate::backup::BackupSealing {
                pin_salt: salt,
                pin_nonce: crate::vectors::nonce12(&mut r),
                recovery_salt: crate::vectors::bytes32(&mut r),
                recovery_nonce: crate::vectors::nonce12(&mut r),
            };
            // The recovery block is required by the format; its key is not in the
            // file. Only the PIN block is a known answer.
            let recovery_key =
                crate::backup::encode_recovery_key(&crate::vectors::bytes32(&mut r)[..16]);
            let backup = crate::backup::create_backup_with(
                &secrets,
                &key,
                [*m, *t, *p],
                &recovery_key,
                BACKUP_CREATED_AT,
                &sealing,
            )
            .unwrap();
            v["backupJson"] = json!(serde_json::to_string(&backup).unwrap());
            v["deviceState"] = serde_json::to_value(state).unwrap();
            vectors.push(v);
        }
        json!({
            "description": "Argon2id (v0x13) known answers for every parameter set the crate derives with (#3281). \
                            keyHex = Argon2id(credential UTF-8, salt, m KiB, t, p, 32 bytes). The keys were \
                            computed with argon2 0.5 (sequential lanes) and pin the output of every later \
                            implementation — parallel lanes included. Every blob below is sealed under keyHex, \
                            for the vector's credential (#4052). `deviceKeys` (production and test-kdf only) is \
                            an EncryptedDeviceKeys: the production unlock (unlock_device_keys / mobileUnlock) \
                            derives at the build's parameters (production: 64 MiB, 3 passes, 4 lanes; test-kdf: \
                            1 MiB, 1 pass, 1 lane), so it opens exactly the blob whose paramSet the build derives \
                            with, to deviceState, and refuses the other as wrong_pin. `backupJson` is a backup \
                            file whose PIN block records the vector's parameters: the production restore \
                            (open_backup / mobileRestoreBackupAndLoad with the credential as a PIN) derives at \
                            the file's parameters, so every build restores every vector, to deviceState; its \
                            recovery block is sealed under a key the file does not carry. `pinBlob` is an \
                            EncryptedKeyData for decrypt_with_pin / decryptWithPin, which no app calls to \
                            unlock; it follows the deviceKeys rule, opening to keyMaterial.",
            "generator": "packages/crypto/src/kdf_params.rs (LLAMENOS_WRITE_ARGON2_KAT=1 cargo test --lib kdf_params; \
                          only for an intended KDF change, which locks out every existing blob)",
            "vectors": vectors,
        })
    }

    fn load() -> Value {
        serde_json::from_str(&std::fs::read_to_string(KAT_PATH).unwrap()).unwrap()
    }

    fn key_of(v: &Value) -> String {
        key_on(&lane_pool().unwrap(), v)
    }

    fn key_on(pool: &rayon::ThreadPool, v: &Value) -> String {
        let salt = hex::decode(v["saltHex"].as_str().unwrap()).unwrap();
        let n = |k: &str| u32::try_from(v[k].as_u64().unwrap()).unwrap();
        let key = derive_argon2id_key_on(
            pool,
            v["credential"].as_str().unwrap().as_bytes(),
            &salt,
            n("mCostKib"),
            n("tCost"),
            n("pCost"),
        )
        .unwrap();
        hex::encode(*key)
    }

    /// Writes the file only when asked to by its own variable — never by
    /// `LLAMENOS_WRITE_VECTORS`, which refreshes the wire vectors.
    #[test]
    fn write_argon2id_kat_when_asked() {
        if std::env::var_os("LLAMENOS_WRITE_ARGON2_KAT").is_some() {
            let mut s = serde_json::to_string_pretty(&generate()).unwrap();
            s.push('\n');
            std::fs::write(KAT_PATH, s).unwrap();
        }
    }

    /// The committed file is what the generator produces from its public inputs
    /// (credential, a public rng label per case, the parameters). `.gitleaks.toml`
    /// allows each `keyHex` / `keyMaterial` value in it by exact value, on the
    /// strength of that: a value that did not come from these inputs would be a
    /// secret hiding behind the allowance. The generator never overwrites the file
    /// here — it only has to reproduce the pinned values.
    #[test]
    fn committed_file_is_what_the_generator_produces() {
        assert_eq!(
            load(),
            generate(),
            "the fixture is not what the generator produces from its public inputs"
        );
    }

    #[test]
    fn every_parameter_set_derives_its_pinned_key() {
        let f = load();
        let vectors = f["vectors"].as_array().unwrap();
        assert_eq!(vectors.len(), CASES.len(), "a parameter set has no vector");
        for (v, (set, m, t, p, credential)) in vectors.iter().zip(CASES) {
            // The file is the one CASES describes — nothing was edited by hand.
            assert_eq!(v["paramSet"], *set);
            assert_eq!(v["credential"], *credential);
            assert_eq!(
                (
                    v["mCostKib"].as_u64(),
                    v["tCost"].as_u64(),
                    v["pCost"].as_u64()
                ),
                (
                    Some(u64::from(*m)),
                    Some(u64::from(*t)),
                    Some(u64::from(*p))
                )
            );
            assert_eq!(
                key_of(v),
                v["keyHex"].as_str().unwrap(),
                "{set} m={m} t={t} p={p}"
            );
        }
    }

    /// The public keys of a vector's `deviceState`.
    fn pubkeys_of(state: &Value) -> (String, String, String) {
        let k = |name: &str| state[name].as_str().unwrap().to_string();
        (
            k("signingPubkeyHex"),
            k("encryptionPubkeyHex"),
            k("kemPubkeyHex"),
        )
    }

    fn pubkeys(state: &crate::device_keys::DeviceKeyState) -> (String, String, String) {
        (
            state.signing_pubkey_hex.clone(),
            state.encryption_pubkey_hex.clone(),
            state.kem_pubkey_hex.clone(),
        )
    }

    fn secrets_pubkeys(s: &crate::device_keys::DeviceSecrets) -> (String, String, String) {
        pubkeys(&crate::device_keys::DeviceKeyState::of("", s))
    }

    fn device_keys_of(v: &Value) -> Option<crate::device_keys::EncryptedDeviceKeys> {
        v.get("deviceKeys")
            .map(|b| serde_json::from_value(b.clone()).unwrap())
    }

    /// The production unlock (#4052): `unlock_device_keys` opens the device-key
    /// blob of the build's own parameter set, to the vector's device, and refuses
    /// the other set's as a wrong PIN — it derives at the build's parameters,
    /// whatever the blob records.
    #[test]
    fn unlock_device_keys_opens_only_the_build_param_set_blob() {
        let f = load();
        let (mut opened, mut refused) = (0, 0);
        for v in f["vectors"].as_array().unwrap() {
            let Some(blob) = device_keys_of(v) else {
                assert_eq!(v["paramSet"], "backup-envelope", "{v}");
                continue;
            };
            let got =
                crate::device_keys::unlock_device_keys(&blob, v["credential"].as_str().unwrap());
            if v["paramSet"] == build_param_set() {
                assert_eq!(
                    secrets_pubkeys(&got.unwrap()),
                    pubkeys_of(&v["deviceState"])
                );
                opened += 1;
            } else {
                assert!(matches!(got, Err(crate::errors::CryptoError::WrongPin)));
                refused += 1;
            }
        }
        assert!(
            opened >= 1,
            "no device-key blob for the build's parameter set"
        );
        assert!(
            refused >= 1,
            "no device-key blob for the other parameter set"
        );
    }

    /// The production restore: `open_backup` with the credential as a PIN derives
    /// at the parameters the file records, so every vector's backup restores on
    /// every build, to the vector's device — the 4-lane production set on a
    /// `test-kdf` build included, and the 8- and 3-lane backup-envelope sets.
    #[test]
    fn every_backup_restores_at_its_own_parameters() {
        let f = load();
        let vectors = f["vectors"].as_array().unwrap();
        for v in vectors {
            let file: crate::backup::BackupFile =
                serde_json::from_str(v["backupJson"].as_str().unwrap()).unwrap();
            let n = |k: &str| u32::try_from(v[k].as_u64().unwrap()).unwrap();
            assert_eq!(
                (file.d.m, file.d.i, file.d.p),
                (n("mCostKib"), n("tCost"), n("pCost"))
            );
            assert_eq!(file.d.s, v["saltHex"].as_str().unwrap());
            let secrets = crate::backup::open_backup(
                &file,
                crate::backup::BackupCredential::Pin(v["credential"].as_str().unwrap()),
            )
            .unwrap();
            assert_eq!(secrets_pubkeys(&secrets), pubkeys_of(&v["deviceState"]));
            let wrong = crate::backup::open_backup(
                &file,
                crate::backup::BackupCredential::Pin("not the credential 1"),
            );
            assert!(matches!(
                wrong,
                Err(crate::errors::CryptoError::DecryptionFailed)
            ));
        }
        assert!(
            vectors.iter().any(|v| v["paramSet"] == "production"),
            "no production backup"
        );
    }

    /// The same two rules through the exact UniFFI functions the iOS and Android
    /// apps call: `mobile_unlock` and `mobile_restore_backup_and_load`.
    #[cfg(feature = "mobile")]
    #[test]
    fn the_mobile_unlock_and_restore_entry_points_follow_the_same_rules() {
        let f = load();
        for v in f["vectors"].as_array().unwrap() {
            let credential = v["credential"].as_str().unwrap().to_string();
            let want = pubkeys_of(&v["deviceState"]);
            if let Some(blob) = device_keys_of(v) {
                let got = crate::ffi_v3::mobile_unlock(blob, credential.clone());
                if v["paramSet"] == build_param_set() {
                    assert_eq!(pubkeys(&got.unwrap()), want);
                } else {
                    assert!(matches!(got, Err(crate::errors::CryptoError::WrongPin)));
                }
            }
            let restored = crate::ffi_v3::mobile_restore_backup_and_load(
                v["backupJson"].as_str().unwrap().to_string(),
                credential,
                false,
                "13572468".into(),
                "argon2id-kat-restored".into(),
            )
            .unwrap();
            assert_eq!(pubkeys(&restored.state), want);
            assert_eq!(
                pubkeys(&crate::ffi_v3::mobile_get_device_state().unwrap()),
                want
            );
            crate::ffi_v3::mobile_lock();
        }
    }

    /// `decrypt_with_pin` (exported, but no app unlocks with it) follows the
    /// device-key rule: it opens the build's own set's blob and refuses the other.
    #[test]
    fn decrypt_with_pin_opens_only_the_build_param_set_blob() {
        let f = load();
        let mut opened = 0;
        for v in f["vectors"].as_array().unwrap() {
            let Some(blob) = v.get("pinBlob") else {
                continue;
            };
            let blob: crate::encryption::EncryptedKeyData =
                serde_json::from_value(blob.clone()).unwrap();
            let got = crate::encryption::decrypt_with_pin(&blob, v["credential"].as_str().unwrap());
            if v["paramSet"] == build_param_set() {
                assert_eq!(got.unwrap(), v["keyMaterial"].as_str().unwrap());
                let n = |k: &str| u32::try_from(v[k].as_u64().unwrap()).unwrap();
                assert_eq!(
                    (n("mCostKib"), n("tCost"), n("pCost")),
                    (ARGON2_M_COST_KIB, ARGON2_T_COST, ARGON2_P_COST)
                );
                opened += 1;
            } else {
                assert!(matches!(got, Err(crate::errors::CryptoError::WrongPin)));
            }
        }
        assert!(opened >= 1, "no blob for the build's parameter set");
    }

    /// Parallel and sequential lanes agree (#3281): every multi-lane vector
    /// derived on a one-thread pool (lanes strictly one after another), on pools
    /// of exactly `p`, fewer and more threads than `p`, and on the crate's lane
    /// pool, is the pinned key every time. The thread count is scheduling, never
    /// a KDF parameter.
    #[test]
    fn parallel_and_sequential_lanes_derive_the_same_pinned_key() {
        let f = load();
        for v in f["vectors"].as_array().unwrap() {
            if v["paramSet"] == "test-kdf" {
                continue; // one lane: nothing to schedule
            }
            let want = v["keyHex"].as_str().unwrap();
            for threads in [1, 2, 3, 4, 16] {
                let pool = rayon::ThreadPoolBuilder::new()
                    .num_threads(threads)
                    .build()
                    .unwrap();
                assert_eq!(key_on(&pool, v), want, "{threads} thread(s): {v}");
            }
            assert_eq!(key_of(v), want, "lane pool: {v}");
        }
    }

    /// The lane pool is started once and reused, with no more threads than the
    /// production lane count.
    #[test]
    fn the_lane_pool_is_shared_and_bounded() {
        let a = lane_pool().unwrap();
        let b = lane_pool().unwrap();
        assert!(std::sync::Arc::ptr_eq(&a, &b));
        assert!((1..=MAX_LANE_THREADS).contains(&a.current_num_threads()));
    }

    /// The device-key and backup KDFs are this same function at the same
    /// parameters, so the pinned key is theirs too.
    #[test]
    fn build_param_kdf_matches_the_pinned_key() {
        let f = load();
        let v = f["vectors"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["paramSet"] == build_param_set())
            .unwrap();
        let salt = hex::decode(v["saltHex"].as_str().unwrap()).unwrap();
        let credential = v["credential"].as_str().unwrap();
        let key = derive_argon2id_key_at_build_params(credential.as_bytes(), &salt).unwrap();
        assert_eq!(hex::encode(*key), v["keyHex"].as_str().unwrap());
        let pin_key = crate::encryption::derive_kek_from_pin(credential, &salt).unwrap();
        assert_eq!(hex::encode(*pin_key), v["keyHex"].as_str().unwrap());
    }
}
