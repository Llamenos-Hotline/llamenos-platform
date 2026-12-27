//! Offline key backup — the single canonical definition of the backup file.
//!
//! # Why this module exists
//!
//! Before #1709 the backup format was defined three independent times and no two
//! agreed, so the feature could not work in either direction:
//!
//! | | recovery-key bytes | KDF | container |
//! |---|---|---|---|
//! | writer (`apps/desktop/src/crypto.rs`) | `hex::decode(recovery_key)` | HKDF-SHA256 | `{v:3, deviceId, …, encryptedPayload}` |
//! | generator (`src/client/lib/backup.ts`) | base32 + dashes | — | — |
//! | reader (`src/client/lib/backup.ts`) | normalized UTF-8 | PBKDF2-SHA256, 100k | `{v:1, id, t, d, r}` |
//!
//! The writer hex-decoded a base32 string, so **every** download failed at the
//! first non-hex character of the key the user had just been shown. Even with
//! that fixed, the reader rejected `v:3` and used a different KDF over different
//! key bytes, so nothing the writer produced was readable.
//!
//! This module is now the only implementation. `apps/desktop/src/crypto.rs`
//! exposes it over IPC; `src/client/lib/backup.ts` does file I/O and nothing
//! else. There is deliberately **no second implementation in TypeScript** — the
//! duplication is what produced the three-way split, and the webview must not
//! handle device key material at all (desktop-security-audit wave 2, HIGH).
//!
//! # Canonical format (v6)
//!
//! Field names are short and generic so a backup found on a seized device does
//! not advertise which application wrote it, and no plaintext device identifier
//! appears in the file. `id` is a 6-hex-char digest prefix — enough for a user
//! to tell two of their own backups apart, not enough to link the file to a
//! public key. `t` is rounded to the hour to blunt timing correlation. The
//! device id is deliberately absent: a restored key lands on a *different*
//! device, which mints its own local id. It is still the device the user's
//! sigchain names for those keys, and nothing re-authorises it: its PUK address
//! is the id its chain names, which the crate reads from the verified chain
//! ([`crate::puk::PukAddress`], #4036).
//!
//! ```json
//! {
//!   "v": 6,
//!   "id": "a1b2c3",
//!   "t": 1760000000,
//!   "d": { "kv": 2, "s": "<32B hex>", "m": 65536, "i": 3, "p": 4,
//!          "n": "<12B hex>", "c": "<112B hex>" },
//!   "r": { "kv": 1, "s": "<32B hex>", "n": "<12B hex>", "c": "<112B hex>" }
//! }
//! ```
//!
//! Both blocks encrypt the **same 96-byte plaintext**: the Ed25519 signing seed,
//! the X25519 encryption seed and the X-Wing seed (`signing_seed ||
//! encryption_seed || kem_seed`, the same layout as the on-disk device-key blob
//! in [`crate::device_keys`]).
//!
//! ## Why the X-Wing seed (v6, #3053)
//!
//! A device's X-Wing key is fixed for its life: it is named once in the user
//! sigchain (`user_init` or `device_add`) and never redrawn. A restore that
//! brought back only the signing and X25519 seeds would leave the restored
//! device active under its Ed25519 identity while the X-Wing key its chain
//! names has no private half anywhere — it would sign in and decrypt nothing.
//! Re-keying is remove-and-relink, which needs a second device to sign it, so
//! for a single-device user that is a lockout. v6 therefore carries the third
//! seed, and a backup without it is refused by name
//! ([`CryptoError::BackupMissingXwingSeed`]) rather than half-restored. The
//! backup already held this device's private seeds under the user's PIN; the
//! third changes nothing about what it is trusted with. (A provisioning payload
//! in flight is a different question, and never carries a seed.)
//!
//! ## Why both seeds (#2140)
//!
//! v4 stored only the signing seed and documented the encryption seed as
//! "HKDF-derived from the signing seed". That was false for every key an app
//! generates: [`crate::device_keys::generate_device_keys`] draws the two seeds
//! independently (PROTOCOL.md §2.11 seed independence — holding the signing seed
//! must not mean holding the decryption key). Restore therefore re-derived a
//! *different* X25519 key: the user kept their identity and lost the ability to
//! open anything sealed to them before the backup — and if that user was the
//! hub's only admin, every admin envelope on the deployment.
//!
//! The fix keeps seed independence and stores the encryption seed. The backup
//! is the device's whole secret, and [`open_backup`] returns a complete
//! [`DeviceSecrets`], so no caller is left holding half a key and choosing how
//! to fill in the rest. A restored device publishes the *same* X25519 pubkey it
//! had before, and every envelope sealed to it still opens.
//!
//! | | credential | KDF | key bytes fed to the KDF |
//! |---|---|---|---|
//! | `d` | PIN / passphrase | Argon2id, params recorded in the block | credential UTF-8 |
//! | `r` | recovery key | HKDF-SHA256, salt `s`, info `LABEL_BACKUP_HKDF_INFO` | [`normalize_recovery_key`] UTF-8 |
//!
//! Cipher for both: AES-256-GCM, 12-byte random nonce, with the block's role
//! bound as AAD (`LABEL_BACKUP` for `d`, `LABEL_BACKUP_HKDF_INFO` for `r`) so a
//! block cannot be moved from one slot to the other.
//!
//! ## The two decisions that mattered
//!
//! **Recovery-key bytes are the normalized key string's UTF-8, not a decode of
//! it.** The user is shown base32 and may retype it; the KDF input must be
//! derived from what they can actually produce. [`normalize_recovery_key`]
//! absorbs dashes, spaces and case, so `qmvp 4mmt…` opens a backup written for
//! `QMVP-4MMT-…`. A 26-character base32 string carries the full 128 bits of the
//! underlying random key, so feeding the string rather than its decode costs no
//! entropy — and it removes a decode step that can fail.
//!
//! **Two KDFs, on purpose.** The recovery key is 128 bits of OS randomness, so
//! stretching it buys nothing and HKDF is the correct primitive. A PIN is
//! low-entropy and guessable, so its block uses Argon2id with the same
//! parameters as the on-disk vault ([`crate::kdf_params`]). Using PBKDF2 for the
//! recovery key (the old reader) was wasted work; using HKDF for a PIN (what a
//! single-KDF format would force) would be a real weakness.
//!
//! ## Compatibility
//!
//! v6 is a clean break. A `v:5` file holds no X-Wing seed and is refused as
//! [`CryptoError::BackupMissingXwingSeed`], pointing the user at recovery onto
//! a new device identity (L7); older versions are refused as unsupported. After
//! the pre-M2 reset, older backups hold only test data.
//! Before v6: no `v:1`, `v:3` or `v:4` file is readable. v1/v3 were
//! never readable by anything. A v4 file holds only a signing seed, and the only
//! way to "restore" one is to invent an encryption key — precisely the #2140
//! defect — so it is refused loudly rather than half-restored. The project is
//! pre-production and v4 never left internal testing, so a v4 holder makes a
//! fresh backup from a device that still holds the key.

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::device_keys::DeviceSecrets;
use crate::errors::CryptoError;
use crate::kdf_params::{
    derive_argon2id_key, ARGON2_M_COST_KIB, ARGON2_P_COST, ARGON2_T_COST, KDF_VERSION,
};
use crate::labels::{LABEL_BACKUP, LABEL_BACKUP_HKDF_INFO};

/// Container version written by [`create_backup`] and the only one
/// [`open_backup`] accepts.
pub const BACKUP_FORMAT_VERSION: u8 = 6;

/// The last container version without the X-Wing seed. Refused by name.
const LAST_VERSION_WITHOUT_XWING_SEED: u8 = 5;

/// KDF version recorded in the recovery-key block (1 = HKDF-SHA256).
const RECOVERY_KDF_VERSION: u8 = 1;

/// Largest Argon2id memory cost this build will honour out of a backup file,
/// in KiB (1 GiB). Production writes 64 MiB ([`crate::kdf_params`]) and a
/// `test-kdf` build writes 1 MiB; the ceiling leaves room for a future
/// parameter increase to stay readable without obeying an impossible request.
const MAX_BACKUP_ARGON2_M_COST_KIB: u32 = 1_048_576;
/// Largest Argon2id time cost honoured out of a backup file. Production writes 3.
const MAX_BACKUP_ARGON2_T_COST: u32 = 64;
/// Largest Argon2id lane count honoured out of a backup file. Production writes 4.
const MAX_BACKUP_ARGON2_P_COST: u32 = 255;

/// Salt length both blocks are written with, in bytes.
const BACKUP_SALT_LEN: usize = 32;
/// AES-256-GCM nonce length, in bytes.
const BACKUP_NONCE_LEN: usize = 12;
/// Sealed plaintext length: the 32-byte signing seed, the 32-byte X25519
/// encryption seed, then the 32-byte X-Wing seed.
const BACKUP_PLAINTEXT_LEN: usize = crate::device_keys::DEVICE_SEEDS_LEN;
/// A payload of only the first two seeds — what v5 sealed.
const TWO_SEED_PLAINTEXT_LEN: usize = 64;
/// Sealed payload length: the plaintext plus the 16-byte GCM tag.
const BACKUP_CIPHERTEXT_LEN: usize = BACKUP_PLAINTEXT_LEN + 16;

/// RFC 4648 base32 alphabet, upper-case, no padding.
const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// Bytes of entropy in a recovery key (128 bits).
const RECOVERY_KEY_BYTES: usize = 16;

/// Characters per dash-separated group in a displayed recovery key.
const RECOVERY_KEY_GROUP: usize = 4;

/// PIN-protected block: Argon2id over the credential, AES-256-GCM.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinBlock {
    /// KDF version (2 = Argon2id).
    pub kv: u8,
    /// Argon2id salt, hex (32 bytes).
    pub s: String,
    /// Argon2id memory cost, KiB.
    pub m: u32,
    /// Argon2id time cost (iterations).
    pub i: u32,
    /// Argon2id parallelism (lanes).
    pub p: u32,
    /// AES-256-GCM nonce, hex (12 bytes).
    pub n: String,
    /// AES-256-GCM ciphertext of `signing_seed || encryption_seed || kem_seed`, hex.
    pub c: String,
}

/// Recovery-key block: HKDF-SHA256 over the normalized key, AES-256-GCM.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryBlock {
    /// KDF version (1 = HKDF-SHA256).
    pub kv: u8,
    /// HKDF salt, hex (32 bytes).
    pub s: String,
    /// AES-256-GCM nonce, hex (12 bytes).
    pub n: String,
    /// AES-256-GCM ciphertext of `signing_seed || encryption_seed || kem_seed`, hex.
    pub c: String,
}

/// The on-disk backup file. See the module docs for the field contract.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupFile {
    /// Format version — always [`BACKUP_FORMAT_VERSION`] when written here.
    pub v: u8,
    /// First 6 hex chars of SHA-256(signing pubkey hex). Identification only.
    pub id: String,
    /// Creation time, unix seconds, rounded to the nearest hour.
    pub t: u64,
    /// PIN-protected copy of the three device seeds.
    pub d: PinBlock,
    /// Recovery-key-protected copy of the three device seeds.
    pub r: RecoveryBlock,
}

/// Which credential is being used to open a backup.
#[derive(Debug, Clone, Copy)]
pub enum BackupCredential<'a> {
    /// The PIN or passphrase that protected the device at backup time.
    Pin(&'a str),
    /// The displayed recovery key, in any capitalization or grouping.
    RecoveryKey(&'a str),
}

/// Generate a fresh 128-bit recovery key, base32-encoded and dash-grouped
/// (`XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX`).
///
/// This is the only generator: the string shown to the user and the string fed
/// to [`create_backup`] come from here, and the round-trip tests in this module
/// consume exactly what it produces.
pub fn generate_recovery_key() -> Result<String, CryptoError> {
    let bytes = Zeroizing::new(crate::rng::array::<RECOVERY_KEY_BYTES>()?);
    Ok(encode_recovery_key(bytes.as_ref()))
}

/// A fresh random AES-256-GCM nonce.
///
/// Returned rather than filled in place, like [`random_salt`] below. The usual
/// `let mut buf = [0u8; N]; fill_bytes(&mut buf)` shape makes a crypto
/// parameter momentarily a hard-coded all-zero value, which a missing or
/// misplaced fill would silently leave in place — and a repeated AES-GCM nonce
/// under a fixed key destroys both confidentiality and integrity. Returning the
/// bytes makes that unrepresentable, and leaves no constant for a reader or a
/// static analyser to have to rule out (CodeQL
/// `rust/hard-coded-cryptographic-value` reported exactly that shape here).
fn random_nonce() -> Result<[u8; 12], CryptoError> {
    crate::rng::array()
}

/// A fresh random 32-byte KDF salt. See [`random_nonce`] for why it is returned
/// rather than written into a zeroed buffer.
fn random_salt() -> Result<[u8; 32], CryptoError> {
    crate::rng::array()
}

/// Base32-encode (RFC 4648, no padding) and group into dash-separated quads.
pub(crate) fn encode_recovery_key(bytes: &[u8]) -> String {
    let mut chars = String::with_capacity(bytes.len() * 8 / 5 + 1);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            chars.push(BASE32_ALPHABET[((buffer >> bits) & 0x1f) as usize] as char);
        }
    }
    if bits > 0 {
        chars.push(BASE32_ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize] as char);
    }

    chars
        .as_bytes()
        .chunks(RECOVERY_KEY_GROUP)
        .map(|chunk| chunk.iter().map(|&b| char::from(b)).collect::<String>())
        .collect::<Vec<_>>()
        .join("-")
}

/// Canonicalize a recovery key as typed by a human: drop everything that is not
/// an ASCII letter or digit (dashes, spaces, line breaks, stray punctuation),
/// then upper-case.
///
/// The result's UTF-8 bytes — not a base32 decode of them — are the KDF input.
/// See the module docs for why.
pub fn normalize_recovery_key(recovery_key: &str) -> String {
    recovery_key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// First 6 hex characters of SHA-256 over the signing pubkey hex string.
fn truncated_pubkey_id(signing_pubkey_hex: &str) -> String {
    let digest = Sha256::digest(signing_pubkey_hex.as_bytes());
    hex::encode(digest)[..6].to_string()
}

/// Round unix seconds to the nearest hour.
fn round_to_hour(unix_seconds: u64) -> u64 {
    const HOUR: u64 = 3_600;
    ((unix_seconds + HOUR / 2) / HOUR) * HOUR
}

/// Derive the recovery-key KEK: HKDF-SHA256 over the normalized key's UTF-8.
fn derive_recovery_kek(
    recovery_key: &str,
    salt: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let normalized = Zeroizing::new(normalize_recovery_key(recovery_key));
    if normalized.is_empty() {
        return Err(CryptoError::InvalidInput(
            "Recovery key is empty after normalization".into(),
        ));
    }
    let hk = hkdf::Hkdf::<sha2::Sha256>::new(Some(salt), normalized.as_bytes());
    let mut kek = Zeroizing::new([0u8; 32]);
    hk.expand(LABEL_BACKUP_HKDF_INFO.as_bytes(), kek.as_mut())
        .map_err(|_| CryptoError::HkdfExpandError)?;
    Ok(kek)
}

/// Check Argon2id parameters read out of a backup file before deriving with them.
///
/// The parameters have to be *recorded* — a future increase to the production
/// cost must leave older backups readable, and a `test-kdf` build writes its
/// own — but they must not be *obeyed unbounded*. A backup file is untrusted
/// input: it is chosen by whoever is sitting at the login screen's recovery
/// flow. `Params::new` validates only lower bounds, and `hash_password_into`
/// allocates `m_cost` KiB, so an unchecked `m = u32::MAX` is a ~4 TiB
/// allocation that aborts the process, and an unchecked `t` is unbounded CPU.
///
/// The envelope turns that from unbounded into bounded: the worst a crafted
/// file can now buy is a known, finite amount of work on an action the user
/// explicitly took, instead of a crash. Rust is the authority here rather than
/// the TypeScript shape gate in `src/client/lib/backup.ts`, which stays purely
/// structural — a second copy of these numbers would be a second source of
/// truth, and anything calling the IPC command directly bypasses it anyway.
fn validate_pin_kdf_params(block: &PinBlock) -> Result<(), CryptoError> {
    let offending = if block.m > MAX_BACKUP_ARGON2_M_COST_KIB {
        Some(("memory cost (KiB)", block.m, MAX_BACKUP_ARGON2_M_COST_KIB))
    } else if block.i > MAX_BACKUP_ARGON2_T_COST {
        Some(("time cost", block.i, MAX_BACKUP_ARGON2_T_COST))
    } else if block.p > MAX_BACKUP_ARGON2_P_COST {
        Some(("parallelism", block.p, MAX_BACKUP_ARGON2_P_COST))
    } else {
        None
    };
    match offending {
        None => Ok(()),
        Some((name, got, max)) => Err(CryptoError::InvalidFormat(format!(
            "Backup Argon2id {name} {got} exceeds the maximum this build will honour ({max})"
        ))),
    }
}

/// Decode a salt and hold it to the length the format is written with, so a
/// crafted file cannot hand the KDF an arbitrarily long one.
fn decode_salt(salt_hex: &str) -> Result<Vec<u8>, CryptoError> {
    let salt = hex::decode(salt_hex)?;
    if salt.len() != BACKUP_SALT_LEN {
        return Err(CryptoError::InvalidFormat(format!(
            "Backup salt must be {BACKUP_SALT_LEN} bytes, got {}",
            salt.len()
        )));
    }
    Ok(salt)
}

/// Derive the PIN KEK: Argon2id with the given parameters.
fn derive_pin_kek(
    credential: &str,
    salt: &[u8],
    m_cost: u32,
    t_cost: u32,
    p_cost: u32,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if credential.is_empty() {
        return Err(CryptoError::InvalidInput("PIN is empty".into()));
    }
    derive_argon2id_key(credential.as_bytes(), salt, m_cost, t_cost, p_cost)
        .map_err(|e| CryptoError::KeyDerivationFailed(format!("Argon2id: {e}")))
}

/// AES-256-GCM seal under `nonce_bytes`, with the block role bound as AAD.
fn seal(
    kek: &[u8; 32],
    nonce_bytes: &[u8; BACKUP_NONCE_LEN],
    plaintext: &[u8],
    aad: &str,
) -> Result<(String, String), CryptoError> {
    let cipher = Aes256Gcm::new_from_slice(kek)
        .map_err(|e| CryptoError::EncryptionFailed(format!("Invalid KEK: {e}")))?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(nonce_bytes),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| CryptoError::EncryptionFailed("AES-256-GCM seal failed".into()))?;
    Ok((hex::encode(nonce_bytes), hex::encode(ciphertext)))
}

/// AES-256-GCM open, returning the three device seeds.
fn open_secrets(
    kek: &[u8; 32],
    nonce_hex: &str,
    ciphertext_hex: &str,
    aad: &str,
) -> Result<DeviceSecrets, CryptoError> {
    let nonce_bytes = hex::decode(nonce_hex)?;
    if nonce_bytes.len() != BACKUP_NONCE_LEN {
        return Err(CryptoError::InvalidFormat(format!(
            "Backup nonce must be {BACKUP_NONCE_LEN} bytes, got {}",
            nonce_bytes.len()
        )));
    }
    let ciphertext = hex::decode(ciphertext_hex)?;
    // Exactly one sealed seed triple. v6 stores nothing else, so holding the
    // length here keeps a crafted file from handing AES-GCM a large buffer.
    // A sealed seed PAIR is a payload without the X-Wing seed: refused by name.
    if ciphertext.len() == TWO_SEED_PLAINTEXT_LEN + 16 {
        return Err(CryptoError::BackupMissingXwingSeed);
    }
    if ciphertext.len() != BACKUP_CIPHERTEXT_LEN {
        return Err(CryptoError::InvalidFormat(format!(
            "Backup payload must be {BACKUP_CIPHERTEXT_LEN} bytes, got {}",
            ciphertext.len()
        )));
    }
    let cipher = Aes256Gcm::new_from_slice(kek)
        .map_err(|e| CryptoError::EncryptionFailed(format!("Invalid KEK: {e}")))?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &ciphertext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| CryptoError::DecryptionFailed)?,
    );
    let seeds: &[u8; BACKUP_PLAINTEXT_LEN] = plaintext.as_slice().try_into().map_err(|_| {
        CryptoError::InvalidFormat(format!(
            "Backup payload must be {BACKUP_PLAINTEXT_LEN} bytes of device seeds, got {}",
            plaintext.len()
        ))
    })?;
    // Each seed is built from its own bytes of the zeroizing plaintext; no
    // zeroed or partly filled `DeviceSecrets` exists on any path.
    Ok(DeviceSecrets::from_seeds(seeds))
}

/// Write a v6 backup of a device's secrets — all three seeds — protected by both
/// `pin` and `recovery_key`.
///
/// `recovery_key` is accepted exactly as [`generate_recovery_key`] produced it —
/// base32 with dashes. `created_at_unix` is supplied by the caller (so the crate
/// stays clock-free and deterministic under test) and is rounded to the hour
/// before it is stored.
pub fn create_backup(
    secrets: &DeviceSecrets,
    pin: &str,
    recovery_key: &str,
    created_at_unix: u64,
) -> Result<BackupFile, CryptoError> {
    // Independent per-backup salts, both random, and fresh nonces. Nothing in
    // this file derives a KEK under a fixed salt.
    let sealing = BackupSealing {
        pin_salt: random_salt()?,
        pin_nonce: random_nonce()?,
        recovery_salt: random_salt()?,
        recovery_nonce: random_nonce()?,
    };
    let pin_params = [ARGON2_M_COST_KIB, ARGON2_T_COST, ARGON2_P_COST];
    let [m, t, p] = pin_params;
    let pin_kek = derive_pin_kek(pin, &sealing.pin_salt, m, t, p)?;
    create_backup_with(
        secrets,
        &pin_kek,
        pin_params,
        recovery_key,
        created_at_unix,
        &sealing,
    )
}

/// The salts and nonces a backup is sealed with (all public in the file).
/// [`create_backup`] draws them fresh; the Argon2id known answers
/// (`crate::kdf_params`) fix them so their backup file is reproducible.
pub(crate) struct BackupSealing {
    pub pin_salt: [u8; BACKUP_SALT_LEN],
    pub pin_nonce: [u8; BACKUP_NONCE_LEN],
    pub recovery_salt: [u8; BACKUP_SALT_LEN],
    pub recovery_nonce: [u8; BACKUP_NONCE_LEN],
}

/// [`create_backup`] under an already derived PIN KEK, recording `pin_params`
/// (`[m KiB, t, p]`) as the Argon2id parameters it was derived with — the ones
/// [`open_backup`] derives with, out of the file. The known answers seal under
/// their pinned key at each pinned parameter set, so a restore on any build runs
/// Argon2id at exactly those parameters.
pub(crate) fn create_backup_with(
    secrets: &DeviceSecrets,
    pin_kek: &[u8; 32],
    pin_params: [u32; 3],
    recovery_key: &str,
    created_at_unix: u64,
    sealing: &BackupSealing,
) -> Result<BackupFile, CryptoError> {
    let signing_pubkey_hex = hex::encode(secrets.signing_pubkey().to_bytes());
    let mut plaintext = Zeroizing::new([0u8; BACKUP_PLAINTEXT_LEN]);
    plaintext[..32].copy_from_slice(&secrets.signing_seed);
    plaintext[32..64].copy_from_slice(&secrets.encryption_seed);
    plaintext[64..].copy_from_slice(&secrets.kem_seed);

    let (pin_nonce, pin_ciphertext) = seal(
        pin_kek,
        &sealing.pin_nonce,
        plaintext.as_ref(),
        LABEL_BACKUP,
    )?;

    let recovery_kek = derive_recovery_kek(recovery_key, &sealing.recovery_salt)?;
    let (recovery_nonce, recovery_ciphertext) = seal(
        &recovery_kek,
        &sealing.recovery_nonce,
        plaintext.as_ref(),
        LABEL_BACKUP_HKDF_INFO,
    )?;

    let [m, i, p] = pin_params;
    Ok(BackupFile {
        v: BACKUP_FORMAT_VERSION,
        id: truncated_pubkey_id(&signing_pubkey_hex),
        t: round_to_hour(created_at_unix),
        d: PinBlock {
            kv: KDF_VERSION,
            s: hex::encode(sealing.pin_salt),
            m,
            i,
            p,
            n: pin_nonce,
            c: pin_ciphertext,
        },
        r: RecoveryBlock {
            kv: RECOVERY_KDF_VERSION,
            s: hex::encode(sealing.recovery_salt),
            n: recovery_nonce,
            c: recovery_ciphertext,
        },
    })
}

/// Recover a device's secrets — all three seeds — from a v6 backup.
///
/// The returned [`DeviceSecrets`] is exactly the seeds the backup was written
/// from, so the restored device's X25519 and X-Wing keys equal the original's
/// (the X-Wing key is the one its chain names) and everything sealed to it
/// before the backup still opens (#2140, #3053).
///
/// A backup without the X-Wing seed — a v5 file, or a two-seed payload — is
/// refused as [`CryptoError::BackupMissingXwingSeed`], never half-restored.
///
/// A wrong credential is indistinguishable from a corrupted file: both surface
/// as [`CryptoError::DecryptionFailed`] from the AEAD tag check.
pub fn open_backup(
    backup: &BackupFile,
    credential: BackupCredential<'_>,
) -> Result<DeviceSecrets, CryptoError> {
    if backup.v == LAST_VERSION_WITHOUT_XWING_SEED {
        return Err(CryptoError::BackupMissingXwingSeed);
    }
    if backup.v != BACKUP_FORMAT_VERSION {
        return Err(CryptoError::InvalidFormat(format!(
            "Unsupported backup version {} (this build reads v{})",
            backup.v, BACKUP_FORMAT_VERSION
        )));
    }

    match credential {
        BackupCredential::Pin(pin) => {
            if backup.d.kv != KDF_VERSION {
                return Err(CryptoError::InvalidFormat(format!(
                    "Unsupported PIN KDF version {}",
                    backup.d.kv
                )));
            }
            validate_pin_kdf_params(&backup.d)?;
            let salt = decode_salt(&backup.d.s)?;
            let kek = derive_pin_kek(pin, &salt, backup.d.m, backup.d.i, backup.d.p)?;
            open_secrets(&kek, &backup.d.n, &backup.d.c, LABEL_BACKUP)
        }
        BackupCredential::RecoveryKey(recovery_key) => {
            if backup.r.kv != RECOVERY_KDF_VERSION {
                return Err(CryptoError::InvalidFormat(format!(
                    "Unsupported recovery KDF version {}",
                    backup.r.kv
                )));
            }
            let salt = decode_salt(&backup.r.s)?;
            let kek = derive_recovery_kek(recovery_key, &salt)?;
            open_secrets(&kek, &backup.r.n, &backup.r.c, LABEL_BACKUP_HKDF_INFO)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kdf_params::{ARGON2_M_COST_KIB, ARGON2_P_COST, ARGON2_T_COST};

    const PIN: &str = "correct-horse-8";

    /// A device whose two seeds are unrelated — the shape every app-generated
    /// key has. A fixture whose encryption seed were derived from its signing
    /// seed could not tell a working backup from the #2140 defect.
    fn secrets() -> DeviceSecrets {
        DeviceSecrets {
            signing_seed: std::array::from_fn(|i| (i as u8).wrapping_mul(7).wrapping_add(13)),
            encryption_seed: std::array::from_fn(|i| (i as u8).wrapping_mul(11).wrapping_add(101)),
            kem_seed: std::array::from_fn(|i| (i as u8).wrapping_mul(5).wrapping_add(37)),
        }
    }

    fn signing_pubkey_hex() -> String {
        hex::encode(secrets().signing_pubkey().to_bytes())
    }

    fn write(recovery_key: &str) -> BackupFile {
        create_backup(&secrets(), PIN, recovery_key, 1_760_000_123).expect("create_backup")
    }

    /// Both seeds came back, byte for byte.
    fn assert_restored(recovered: &DeviceSecrets) {
        let original = secrets();
        assert_eq!(
            recovered.signing_seed, original.signing_seed,
            "signing seed"
        );
        assert_eq!(
            recovered.encryption_seed, original.encryption_seed,
            "encryption seed — a mismatch here is #2140"
        );
        assert_eq!(
            recovered.kem_seed, original.kem_seed,
            "X-Wing seed — a mismatch here is #3053"
        );
    }

    #[test]
    fn generated_key_has_the_displayed_shape() {
        let key = generate_recovery_key().unwrap();
        // 16 bytes -> 26 base32 chars -> 6 quads + a pair.
        let groups: Vec<&str> = key.split('-').collect();
        assert_eq!(groups.len(), 7, "key was {} groups: {key}", groups.len());
        assert!(groups[..6].iter().all(|g| g.len() == 4));
        assert_eq!(groups[6].len(), 2);
        assert!(
            key.chars()
                .all(|c| c == '-' || BASE32_ALPHABET.contains(&(c as u8))),
            "non-base32 character in {key}"
        );
        assert_ne!(
            key,
            generate_recovery_key().unwrap(),
            "generator is not random"
        );
    }

    #[test]
    fn round_trips_a_generated_recovery_key() {
        // The production generator feeds the production writer and reader, with
        // no hand-written key in between. This is the whole of #1709.
        for _ in 0..16 {
            let key = generate_recovery_key().unwrap();
            let backup = write(&key);
            let recovered = open_backup(&backup, BackupCredential::RecoveryKey(&key))
                .expect("recovery-key open");
            assert_restored(&recovered);
        }
    }

    #[test]
    fn round_trips_a_key_that_is_not_valid_hex() {
        // The live failure was `Invalid character 'Q' at position 0` — the key's
        // first character simply is not a hex digit. Pin that exact case so
        // reinstating a hex decode fails here deterministically, rather than on
        // whichever random key happens to start outside [0-9a-f].
        //
        // Built from bytes through the production encoder instead of written out
        // as a string: 0x80 leads with base32 index 16, which is 'Q', so this is
        // the same first character the live trap reported — and there is no
        // secret-shaped literal in the source for a scanner to flag.
        let key = encode_recovery_key(&[0x80u8; RECOVERY_KEY_BYTES]);
        assert!(
            key.starts_with('Q'),
            "expected the live trap's leading character, got {key}"
        );
        assert!(
            hex::decode(&key).is_err(),
            "test key must not be decodable as hex, or it proves nothing"
        );
        let backup = write(&key);
        let recovered =
            open_backup(&backup, BackupCredential::RecoveryKey(&key)).expect("recovery-key open");
        assert_restored(&recovered);
    }

    #[test]
    fn round_trips_the_pin() {
        let backup = write(&generate_recovery_key().unwrap());
        let recovered = open_backup(&backup, BackupCredential::Pin(PIN)).expect("pin open");
        assert_restored(&recovered);
    }

    #[test]
    fn accepts_the_recovery_key_as_a_human_retypes_it() {
        let key = generate_recovery_key().unwrap();
        let backup = write(&key);
        let stripped = key.replace('-', "");
        for variant in [
            key.to_lowercase(),
            stripped.clone(),
            stripped.to_lowercase(),
            format!(" {} ", key.replace('-', " ")),
            key.replace('-', "\n"),
        ] {
            let recovered = open_backup(&backup, BackupCredential::RecoveryKey(&variant))
                .unwrap_or_else(|e| panic!("variant {variant:?} failed: {e}"));
            assert_restored(&recovered);
        }
    }

    #[test]
    fn rejects_a_wrong_recovery_key() {
        let backup = write(&generate_recovery_key().unwrap());
        let err = open_backup(
            &backup,
            BackupCredential::RecoveryKey(&generate_recovery_key().unwrap()),
        )
        .expect_err("a different key must not open the backup");
        assert!(matches!(err, CryptoError::DecryptionFailed));
    }

    #[test]
    fn rejects_a_wrong_pin() {
        let backup = write(&generate_recovery_key().unwrap());
        let err = open_backup(&backup, BackupCredential::Pin("wrong-pin-123"))
            .expect_err("a different PIN must not open the backup");
        assert!(matches!(err, CryptoError::DecryptionFailed));
    }

    #[test]
    fn rejects_an_empty_credential() {
        let backup = write(&generate_recovery_key().unwrap());
        assert!(open_backup(&backup, BackupCredential::Pin("")).is_err());
        assert!(open_backup(&backup, BackupCredential::RecoveryKey("----")).is_err());
    }

    #[test]
    fn rejects_a_tampered_ciphertext() {
        let key = generate_recovery_key().unwrap();
        let mut backup = write(&key);
        let mut bytes = hex::decode(&backup.r.c).unwrap();
        bytes[0] ^= 0x01;
        backup.r.c = hex::encode(bytes);
        let err = open_backup(&backup, BackupCredential::RecoveryKey(&key))
            .expect_err("AEAD must reject a flipped bit");
        assert!(matches!(err, CryptoError::DecryptionFailed));
    }

    #[test]
    fn blocks_are_not_interchangeable() {
        // Swapping the two blocks' material must leave neither credential able
        // to open the file.
        let key = generate_recovery_key().unwrap();
        let backup = write(&key);
        let swapped = BackupFile {
            d: PinBlock {
                s: backup.r.s.clone(),
                n: backup.r.n.clone(),
                c: backup.r.c.clone(),
                ..backup.d.clone()
            },
            r: RecoveryBlock {
                s: backup.d.s.clone(),
                n: backup.d.n.clone(),
                c: backup.d.c.clone(),
                ..backup.r.clone()
            },
            ..backup.clone()
        };
        assert!(open_backup(&swapped, BackupCredential::RecoveryKey(&key)).is_err());
        assert!(open_backup(&swapped, BackupCredential::Pin(PIN)).is_err());
    }

    #[test]
    fn aad_binds_a_block_to_its_role() {
        // Even holding the right key, a ciphertext sealed in the PIN role will
        // not open in the recovery role: the role is authenticated as AAD.
        // The KEK is random rather than a fixed array: this test is about the
        // AAD, so nothing here needs a constant key, and a literal one would be
        // a hard-coded cryptographic value whether or not it is a test.
        let kek: [u8; 32] = crate::rng::array().unwrap();
        let plaintext = [0x5au8; BACKUP_PLAINTEXT_LEN];
        let (nonce, ciphertext) =
            seal(&kek, &random_nonce().unwrap(), &plaintext, LABEL_BACKUP).unwrap();
        assert!(open_secrets(&kek, &nonce, &ciphertext, LABEL_BACKUP).is_ok());
        let err = open_secrets(&kek, &nonce, &ciphertext, LABEL_BACKUP_HKDF_INFO)
            .expect_err("role mismatch must fail the AEAD check");
        assert!(matches!(err, CryptoError::DecryptionFailed));
    }

    #[test]
    fn rejects_other_container_versions() {
        let key = generate_recovery_key().unwrap();
        let mut backup = write(&key);
        for version in [1u8, 3, 4, 7] {
            backup.v = version;
            let err = open_backup(&backup, BackupCredential::RecoveryKey(&key))
                .expect_err("only v6 is readable");
            assert!(
                matches!(err, CryptoError::InvalidFormat(_)),
                "v{version} gave {err}"
            );
        }
    }

    #[test]
    fn refuses_a_v5_backup_by_name() {
        // v5 carried the signing and X25519 seeds but no X-Wing seed. Its
        // refusal names what is missing rather than reading as "unsupported".
        let key = generate_recovery_key().unwrap();
        let mut backup = write(&key);
        backup.v = 5;
        for credential in [
            BackupCredential::RecoveryKey(&key),
            BackupCredential::Pin(PIN),
        ] {
            let err = open_backup(&backup, credential).expect_err("v5 must be refused");
            assert!(
                matches!(err, CryptoError::BackupMissingXwingSeed),
                "got {err}"
            );
            assert_eq!(err.code(), "backup_missing_xwing_seed");
            assert!(err.to_string().contains("X-Wing seed"), "{err}");
        }
    }

    #[test]
    fn refuses_a_two_seed_payload_by_name() {
        // The v5 payload shape — signing and X25519 seeds, no X-Wing seed —
        // relabelled as v6 and sealed under the right key, is refused by name:
        // never restored with an invented or missing X-Wing key.
        let key = generate_recovery_key().unwrap();
        let mut backup = write(&key);
        let salt = decode_salt(&backup.r.s).unwrap();
        let kek = derive_recovery_kek(&key, &salt).unwrap();
        let mut two = [0u8; TWO_SEED_PLAINTEXT_LEN];
        two[..32].copy_from_slice(&secrets().signing_seed);
        two[32..].copy_from_slice(&secrets().encryption_seed);
        let (nonce, ciphertext) =
            seal(&kek, &random_nonce().unwrap(), &two, LABEL_BACKUP_HKDF_INFO).unwrap();
        backup.r.n = nonce;
        backup.r.c = ciphertext;
        let err = open_backup(&backup, BackupCredential::RecoveryKey(&key))
            .expect_err("a two-seed payload must be refused");
        assert!(
            matches!(err, CryptoError::BackupMissingXwingSeed),
            "got {err}"
        );
    }

    #[test]
    fn refuses_a_signing_seed_only_payload() {
        // The v4 shape — one 32-byte seed — must never be half-restored by
        // inventing the encryption seed, even if relabelled as v6 and sealed
        // under the right recovery key. That invention is #2140.
        let key = generate_recovery_key().unwrap();
        let mut backup = write(&key);
        let salt = decode_salt(&backup.r.s).unwrap();
        let kek = derive_recovery_kek(&key, &salt).unwrap();
        let (nonce, ciphertext) = seal(
            &kek,
            &random_nonce().unwrap(),
            &secrets().signing_seed,
            LABEL_BACKUP_HKDF_INFO,
        )
        .unwrap();
        backup.r.n = nonce;
        backup.r.c = ciphertext;
        let err = open_backup(&backup, BackupCredential::RecoveryKey(&key))
            .expect_err("a signing-seed-only payload must be refused");
        assert!(matches!(err, CryptoError::InvalidFormat(_)), "got {err}");
    }

    #[test]
    fn rejects_argon2_parameters_that_exceed_the_honoured_envelope() {
        // A backup file is untrusted: it is whatever the person at the login
        // screen uploaded. `Params::new` only enforces lower bounds, so without
        // this check `m = u32::MAX` reaches `hash_password_into` as a ~4 TiB
        // allocation and aborts the process. Each of these must be refused
        // BEFORE any derivation — the test returning at all is the evidence.
        let key = generate_recovery_key().unwrap();
        let base = write(&key);
        for (label, block) in [
            (
                "memory",
                PinBlock {
                    m: u32::MAX,
                    ..base.d.clone()
                },
            ),
            (
                "memory just over",
                PinBlock {
                    m: MAX_BACKUP_ARGON2_M_COST_KIB + 1,
                    ..base.d.clone()
                },
            ),
            (
                "time",
                PinBlock {
                    i: u32::MAX,
                    ..base.d.clone()
                },
            ),
            (
                "lanes",
                PinBlock {
                    p: MAX_BACKUP_ARGON2_P_COST + 1,
                    ..base.d.clone()
                },
            ),
        ] {
            let crafted = BackupFile {
                d: block,
                ..base.clone()
            };
            let err = match open_backup(&crafted, BackupCredential::Pin(PIN)) {
                Ok(_) => panic!("{label}: must be refused"),
                Err(e) => e,
            };
            assert!(
                matches!(err, CryptoError::InvalidFormat(_)),
                "{label} gave {err}"
            );
        }
    }

    #[test]
    fn honours_the_parameters_real_builds_write() {
        // The envelope exists to bound abuse, not to reject legitimate files:
        // whatever this build writes must round-trip, and the ceiling must sit
        // above it so a future cost increase stays readable.
        let key = generate_recovery_key().unwrap();
        let backup = write(&key);
        assert_eq!(backup.d.m, ARGON2_M_COST_KIB);
        assert_eq!(backup.d.i, ARGON2_T_COST);
        assert_eq!(backup.d.p, ARGON2_P_COST);
        assert!(validate_pin_kdf_params(&backup.d).is_ok());
        // Compile-time: a runtime assert on constants would be optimized out.
        const _: () = assert!(ARGON2_M_COST_KIB < MAX_BACKUP_ARGON2_M_COST_KIB);
        const _: () = assert!(ARGON2_T_COST < MAX_BACKUP_ARGON2_T_COST);
        const _: () = assert!(ARGON2_P_COST < MAX_BACKUP_ARGON2_P_COST);
        assert!(open_backup(&backup, BackupCredential::Pin(PIN)).is_ok());
    }

    #[test]
    fn rejects_fields_that_are_not_the_written_length() {
        // Everything but the ciphertext is fixed-length in v6, and the
        // ciphertext is exactly one sealed seed triple. Nothing variable reaches a
        // primitive.
        let key = generate_recovery_key().unwrap();
        let base = write(&key);
        assert_eq!(hex::decode(&base.d.s).unwrap().len(), BACKUP_SALT_LEN);
        assert_eq!(hex::decode(&base.d.n).unwrap().len(), BACKUP_NONCE_LEN);
        assert_eq!(hex::decode(&base.d.c).unwrap().len(), BACKUP_CIPHERTEXT_LEN);

        let long_salt = hex::encode(vec![0xABu8; 4096]);
        let pin_salt = BackupFile {
            d: PinBlock {
                s: long_salt.clone(),
                ..base.d.clone()
            },
            ..base.clone()
        };
        assert!(open_backup(&pin_salt, BackupCredential::Pin(PIN)).is_err());
        let recovery_salt = BackupFile {
            r: RecoveryBlock {
                s: long_salt,
                ..base.r.clone()
            },
            ..base.clone()
        };
        assert!(open_backup(&recovery_salt, BackupCredential::RecoveryKey(&key)).is_err());

        let long_payload = BackupFile {
            r: RecoveryBlock {
                c: hex::encode(vec![0u8; 1_048_576]),
                ..base.r.clone()
            },
            ..base.clone()
        };
        let err = open_backup(&long_payload, BackupCredential::RecoveryKey(&key))
            .expect_err("an oversized payload must be refused");
        assert!(matches!(err, CryptoError::InvalidFormat(_)), "got {err}");
    }

    #[test]
    fn container_hides_device_identifiers() {
        let key = generate_recovery_key().unwrap();
        let backup = write(&key);
        let json = serde_json::to_string(&backup).unwrap();
        assert!(
            !json.contains(&signing_pubkey_hex()),
            "the signing pubkey must not appear in the file"
        );
        assert!(!json.contains("deviceId"), "no plaintext device id");
        assert_eq!(backup.id.len(), 6);
        assert_eq!(backup.t % 3_600, 0, "timestamp must be hour-rounded");
    }

    #[test]
    fn survives_a_json_round_trip() {
        // The desktop IPC boundary hands this struct across as JSON in both
        // directions; serde must read back exactly what it wrote.
        let key = generate_recovery_key().unwrap();
        let backup = write(&key);
        let json = serde_json::to_string(&backup).unwrap();
        let parsed: BackupFile = serde_json::from_str(&json).unwrap();
        let recovered =
            open_backup(&parsed, BackupCredential::RecoveryKey(&key)).expect("open after reparse");
        assert_restored(&recovered);
    }
}
