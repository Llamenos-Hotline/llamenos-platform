//! Hub authority chain (#2963; wire spec 2026-11-24-encryption-v2-wire-format §5).
//!
//! One append-only, hash-linked, signed chain per hub. Who may sign each link
//! is evaluated from the chain itself, so the server stores and serves it but
//! cannot forge a link. Every client and the server verify it here, and nowhere
//! else: no host canonicalises, hashes or signs a link itself.
//!
//! - **Canonical form (D10, §5.2):** sorted compact JSON under a restricted
//!   profile — ASCII camelCase keys; integers `0 ≤ n ≤ 2^53 − 1`; strings in
//!   `[0-9a-z:_.-]*`; `null` only for `prevHash` at `seq = 1`; every string
//!   array is a set, sorted ascending and unique. The verifier re-canonicalises
//!   from the parsed value and compares, so the server may store `jsonb`.
//! - **Signature (D11, §5.3):** `Ed25519(signerDevice, L_HUB_CHAIN_SIG ‖ 0x00 ‖ entryHash)`.
//! - **Validity (§5.4):** linkage; `signerDevice` active in `signerUser`'s
//!   verified user chain at `signerUserHead`; the per-user highest referenced
//!   head (D13); permission in the chain-derived state at `n − 1`; the body
//!   valid for its type (§5.6).
//! - **Bundles (D12 option A, permission ids in clear):** `policy {kind:
//!   bundle, bundle, permissions, permsHash}`.
//! - **State:** [`state_after`] — roles, bundles, groups and epochs, escrow,
//!   connectors, policies and the recovery group. Everything else reads it.
//! - **Recovery (D14, §5.8):** [`sign_recovery_approval`], and the
//!   [`RecoveryVerifier`] that decides a user chain's `recovery_device_add`.
//!
//! **Bootstrap (filled here; §5.6 leaves it open).** A new-hub genesis names the
//! founder's bundles before any `policy {kind: bundle}` can define them. Until
//! the first bundle policy link, the founder alone holds every permission; from
//! that link on, every permission comes from defined bundles only.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::device_keys::DeviceSecrets;
use crate::errors::CryptoError;
use crate::labels::{
    LABEL_HUB_BUNDLE_PERMS, LABEL_HUB_CHAIN_SIG, LABEL_HUB_INVITE_SIG, LABEL_RECOVERY_APPROVAL,
};
use crate::sigchain::{
    decode_kem_public_key, decode_key_hex, verify_sigchain_with, RecoveryVerifier, SigchainLink,
    SigchainVerifiedState,
};

/// The largest integer a link may carry (`2^53 − 1`, the JSON-safe range).
pub const MAX_LINK_INT: u64 = (1u64 << 53) - 1;

/// How deep a recovery link may send the verifier into another chain before it
/// gives up (`recovery_unverifiable`). Bounds a crafted reference cycle.
const MAX_CONTEXT_DEPTH: u8 = 4;

fn rej(code: &'static str, detail: impl Into<String>) -> CryptoError {
    CryptoError::HubChainRejected {
        code,
        detail: detail.into(),
    }
}

// ── Permission vocabulary ──
//
// The system permission ids the chain evaluates. They are constants of the
// crate, not read from `packages/protocol/` at compile time: the crate builds
// on its own (the server image's Rust stage, `cargo package`, the mobile
// builds carry only `packages/crypto/`). `packages/protocol/hub-chain-permissions.json`
// states the same vocabulary for the hosts, and `vocabulary_matches_protocol_json`
// fails CI if the two drift — the `labels.rs` / `crypto-labels.json` pattern.

/// The permission that authorises role and group administration links.
const ROLE_MANAGEMENT: &str = "hubs:manage-members";

/// A permission whose reach is the deployment, not a hub: every `system:` id
/// except the read-only `system:view-` ones. No bundle may carry one (#3133) —
/// the host-side predicate is `isInstanceLevel` in `packages/shared/permissions.ts`,
/// and `apps/worker/__tests__/integration-bun/hub-chain-append.test.ts` pins the
/// two together over the whole permission catalog. (The `*` wildcards it also
/// names are outside the §5.2 profile, so no bundle can commit them anyway.)
fn is_instance_level(permission: &str) -> bool {
    permission.starts_with("system:") && !permission.starts_with("system:view-")
}

// ── Catalogue versions (#3648) ──
//
// The permission catalogue grows (M3 adds whole domains), and a hub chain
// written under an older catalogue must keep verifying, and keep its admins,
// after it does. So the rules a link is judged by are versioned, and a chain
// PINS the version it is evaluated against:
//
// - a genesis may name `catalog: N` (absent: version 1, the catalogue every
//   chain written before versioning was written under);
// - only a signed `policy {kind: catalog, version}` link — by a holder of role
//   management — advances it, strictly upward, and never past the newest
//   version this verifier knows (`chain_catalog_unknown`: an older verifier
//   refuses rules it cannot evaluate rather than guessing);
// - every link is judged under the version in force at its position: an
//   `escrow_set` needs the reader purposes of THAT version, a purpose group may
//   only be created for a purpose that version knows, and a bundle written
//   under version N may not name a permission a later version introduces
//   (`chain_permission_after_catalog`), apart from the two explicitly listed
//   formerly opaque v1 compatibility ids. History therefore verifies under the
//   rules in force when it was written, and a new permission reaches a role
//   only by a bundle policy signed after the chain adopted it;
// - each bundle remembers the version it was defined under
//   (`BundleState::catalog_version`): the server bounds a role it resolves
//   from the chain to that version, so growing the catalogue neither strips an
//   existing bundle's role nor widens it without a signature.

/// One version of the catalogue: what it introduces over the one before.
pub(crate) struct CatalogueVersion {
    pub(crate) version: u64,
    /// The permission ids this version introduces. Version 1 is the baseline
    /// and lists none here: an id no later version introduces is a version-1 id
    /// (the chain treats bundle permission ids as opaque, exactly as before
    /// versioning — it refuses only an id from a version the chain has not
    /// adopted, never an id it does not recognise).
    pub(crate) permissions: &'static [&'static str],
    /// The reader purposes this version introduces, each with the permissions
    /// whose holders are that purpose group's members.
    pub(crate) reader_purposes: &'static [(&'static str, &'static [&'static str])],
}

/// The catalogue versions, oldest first, numbered from 1 without gaps. To grow
/// the catalogue, APPEND a version naming what it introduces — never edit an
/// existing one, or chains written under it stop verifying.
/// `packages/protocol/hub-chain-permissions.json` (`catalogVersions`) states
/// the same table; `vocabulary_matches_protocol_json` pins the two.
const CATALOGUE: &[CatalogueVersion] = &[
    CatalogueVersion {
        version: 1,
        permissions: &[],
        reader_purposes: &[
            ("admin", &["notes:read-all", "settings:manage"]),
            ("call-history", &["calls:read-history"]),
            ("shift-overrides", &["shifts:manage-overrides"]),
        ],
    },
    CatalogueVersion {
        version: 2,
        permissions: &["shifts:manage", "shifts:read-availability"],
        reader_purposes: &[("shift-availability", &["shifts:read-availability"])],
    },
    CatalogueVersion {
        version: 3,
        permissions: &[
            "recovery:approve",
            "recovery:hold-share",
            "recovery:manage",
            "recovery:view",
        ],
        reader_purposes: &[("members", &[])],
    },
];

/// Formerly uncatalogued ids that a signed v1 bundle could already contain.
/// They keep their v2 introduction everywhere except in a v1 bundle, which may
/// name them, and in the host's resolution of a v1 role: one that names either
/// id must have it declared by its bundle, and a v1 wildcard keeps granting both.
const V1_COMPATIBILITY_PERMISSIONS: &[&str] = &["shifts:manage", "shifts:read-availability"];

/// The prefix of a permission-holder group subject: `perm:<permission>`.
pub const PERM_SUBJECT_PREFIX: &str = "perm:";

/// True for a concrete hub permission id (`domain:action`, lowercase, `-`):
/// the only thing a `perm:` subject may name. Instance-level permissions never
/// make anyone a member of a hub group.
fn is_hub_permission_id(p: &str) -> bool {
    let Some((domain, action)) = p.split_once(':') else {
        return false;
    };
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'-');
    ok(domain) && ok(action) && !is_instance_level(p)
}

/// The permissions whose holders are a purpose group's members, for a
/// closed purpose word or a `perm:` subject. `None` if `subject` is neither.
fn subject_permissions(rules: &Rules, subject: &str) -> Option<Vec<String>> {
    if let Some(p) = subject.strip_prefix(PERM_SUBJECT_PREFIX) {
        return is_hub_permission_id(p).then(|| vec![p.to_string()]);
    }
    rules.purpose_permissions(subject).map(<[String]>::to_vec)
}

/// The rules a chain is evaluated under, indexed from a [`CatalogueVersion`] table.
pub(crate) struct Rules {
    current: u64,
    /// Permission id → the version that introduced it, for ids after version 1.
    introduced: BTreeMap<String, u64>,
    /// Reader purpose → (the version that introduced it, its permissions).
    purposes: BTreeMap<String, (u64, Vec<String>)>,
}

impl Rules {
    pub(crate) fn from_versions(versions: &[CatalogueVersion]) -> Self {
        let mut introduced = BTreeMap::new();
        let mut purposes = BTreeMap::new();
        for (i, v) in versions.iter().enumerate() {
            assert_eq!(
                v.version,
                i as u64 + 1,
                "catalogue versions are 1, 2, … without gaps"
            );
            for p in v.permissions {
                assert!(
                    introduced.insert(p.to_string(), v.version).is_none(),
                    "{p} is introduced twice"
                );
            }
            for (purpose, perms) in v.reader_purposes {
                let perms = perms.iter().map(|p| p.to_string()).collect();
                assert!(
                    purposes
                        .insert(purpose.to_string(), (v.version, perms))
                        .is_none(),
                    "reader purpose {purpose} is introduced twice"
                );
            }
        }
        Rules {
            current: versions.len() as u64,
            introduced,
            purposes,
        }
    }

    /// The newest catalogue version this verifier can evaluate.
    pub(crate) fn current(&self) -> u64 {
        self.current
    }

    /// The version that introduced `permission` (1 for every baseline id).
    fn permission_version(&self, permission: &str) -> u64 {
        self.introduced.get(permission).copied().unwrap_or(1)
    }

    /// Whether a bundle at catalogue `at` may commit `permission`. The two
    /// compatibility ids were valid opaque ids in pre-versioning bundles; the
    /// exception applies only to replaying or writing a v1 bundle and does not
    /// change their introduced-in version anywhere else.
    fn bundle_permission_allowed(&self, permission: &str, at: u64) -> bool {
        self.permission_version(permission) <= at
            || (at == 1 && V1_COMPATIBILITY_PERMISSIONS.contains(&permission))
    }

    /// A purpose's permissions, whatever version introduced it — for the
    /// membership of a purpose group that already exists.
    fn purpose_permissions(&self, purpose: &str) -> Option<&[String]> {
        self.purposes.get(purpose).map(|(_, p)| p.as_slice())
    }

    /// The reader purposes of catalogue version `at`.
    fn purposes_at(&self, at: u64) -> BTreeMap<String, Vec<String>> {
        self.purposes
            .iter()
            .filter(|(_, (since, _))| *since <= at)
            .map(|(k, (_, p))| (k.clone(), p.clone()))
            .collect()
    }

    /// Escrow management under version `at`: every permission of every reader
    /// purpose that version knows. The escrow-key route's rule
    /// (`hubEscrowManagePermissions`) is bounded to the version the same way and
    /// is stricter: it also asks for `hubs:manage-keys` and the contact tiers.
    fn escrow_management(&self, at: u64) -> Vec<String> {
        self.purposes_at(at)
            .into_values()
            .flatten()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }
}

static RULES: LazyLock<Rules> = LazyLock::new(|| Rules::from_versions(CATALOGUE));

/// The newest catalogue version this crate evaluates, and the one a genesis it
/// builds pins.
pub fn catalogue_version() -> u64 {
    RULES.current()
}

/// The permission that authorises role and group administration links.
pub fn role_management_permission() -> &'static str {
    ROLE_MANAGEMENT
}

fn is_base_catalogue(v: &u64) -> bool {
    *v == 1
}

fn base_catalogue() -> u64 {
    1
}

// ── Canonical profile (D10) ──

fn is_camel_key(k: &str) -> bool {
    let b = k.as_bytes();
    !b.is_empty() && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_alphanumeric())
}

fn is_profile_string(s: &str) -> bool {
    s.bytes()
        .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'z' | b':' | b'_' | b'.' | b'-'))
}

/// Refuse `v` unless it is inside the §5.2 profile. `null_ok` names the one
/// top-level key that may be `null` (`prevHash` at `seq = 1`).
fn check_profile(v: &Value, path: &str, null_ok: bool) -> Result<(), CryptoError> {
    match v {
        Value::Null if null_ok => Ok(()),
        Value::Null => Err(rej("chain_profile", format!("{path} is null"))),
        Value::Bool(_) => Err(rej("chain_profile", format!("{path} is a boolean"))),
        Value::Number(n) => match n.as_u64() {
            Some(i) if i <= MAX_LINK_INT => Ok(()),
            _ => Err(rej(
                "chain_profile",
                format!("{path} is not an integer in 0..=2^53-1"),
            )),
        },
        Value::String(s) if is_profile_string(s) => Ok(()),
        Value::String(_) => Err(rej(
            "chain_profile",
            format!("{path} has a character outside [0-9a-z:_.-]"),
        )),
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                check_profile(item, &format!("{path}[{i}]"), false)?;
            }
            if items.iter().all(Value::is_string) {
                let strs: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
                if strs.windows(2).any(|w| w[0] >= w[1]) {
                    return Err(rej(
                        "chain_unsorted_set",
                        format!("{path} is not sorted ascending and unique"),
                    ));
                }
            }
            Ok(())
        }
        Value::Object(map) => {
            for (k, item) in map {
                if !is_camel_key(k) {
                    return Err(rej(
                        "chain_profile",
                        format!("{path} has a key outside ASCII camelCase"),
                    ));
                }
                let child = if path.is_empty() {
                    k.clone()
                } else {
                    format!("{path}.{k}")
                };
                check_profile(item, &child, path.is_empty() && k == "prevHash" && null_ok)?;
            }
            Ok(())
        }
    }
}

/// The canonical bytes of `v` (D10): profile-checked, keys sorted at every
/// depth (serde_json's `Map` is a `BTreeMap` in this crate), compact.
fn canonical(v: &Value, prev_hash_null_ok: bool) -> Result<String, CryptoError> {
    check_profile(v, "", prev_hash_null_ok)?;
    Ok(serde_json::to_string(v)?)
}

fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

fn labelled(label: &str, digest: &[u8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(label.len() + 1 + digest.len());
    msg.extend_from_slice(label.as_bytes());
    msg.push(0x00);
    msg.extend_from_slice(digest);
    msg
}

fn put_lp(out: &mut Vec<u8>, b: &[u8]) -> Result<(), CryptoError> {
    let len = u16::try_from(b.len())
        .map_err(|_| CryptoError::InvalidInput("lp field longer than 65535 bytes".into()))?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(b);
    Ok(())
}

/// `permsHash = H(lp(utf8(L_HUB_BUNDLE_PERMS)) ‖ lp(utf8(p_1)) ‖ … ‖ lp(utf8(p_k)))`
/// over sorted, unique, in-profile permission ids (D12).
pub fn bundle_perms_hash(permissions: &[String]) -> Result<String, CryptoError> {
    let arr = Value::Array(permissions.iter().cloned().map(Value::String).collect());
    check_profile(&arr, "permissions", false)?;
    let mut buf = Vec::new();
    put_lp(&mut buf, LABEL_HUB_BUNDLE_PERMS.as_bytes())?;
    for p in permissions {
        if p.is_empty() {
            return Err(rej("chain_profile", "a permission id is empty"));
        }
        put_lp(&mut buf, p.as_bytes())?;
    }
    Ok(sha256_hex(&buf))
}

// ── Link envelope (§5.1) ──

/// A chain head: `{seq, hash}`. Also the wire shape of a trusted anchor (§5.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChainHead {
    pub seq: u64,
    pub hash: String,
}

/// One hub-chain link as stored and served (§5.1). `body` is the type-tagged
/// link body (§5.6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HubChainLink {
    pub hub: String,
    pub seq: u64,
    pub prev_hash: Option<String>,
    pub signer_user: String,
    pub signer_device: String,
    pub signer_user_head: ChainHead,
    pub body: Value,
    pub entry_hash: String,
    pub sig: String,
}

/// A link before signing: everything but `signerDevice` (the signing device's
/// own key), `entryHash` and `sig`, which the crate fills in.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnsignedHubLink {
    pub hub: String,
    pub seq: u64,
    pub prev_hash: Option<String>,
    pub signer_user: String,
    pub signer_user_head: ChainHead,
    pub body: Value,
}

fn signed_form(link: &Value, seq: u64) -> Result<(String, String), CryptoError> {
    let mut obj = link
        .as_object()
        .cloned()
        .ok_or_else(|| rej("chain_profile", "a link is not an object"))?;
    obj.remove("entryHash");
    obj.remove("sig");
    let canon = canonical(&Value::Object(obj), seq == 1)?;
    let hash = sha256_hex(canon.as_bytes());
    Ok((canon, hash))
}

/// The entry hash and the exact bytes the signer device signs for `unsigned`
/// signed by `signer_device_hex`. For hosts whose signing key lives outside a
/// crate session (the server's test fixtures); clients use [`sign_hub_link`].
pub fn hub_link_signing_message(
    unsigned: &UnsignedHubLink,
    signer_device_hex: &str,
) -> Result<(String, Vec<u8>), CryptoError> {
    let mut v = serde_json::to_value(unsigned)?;
    v["signerDevice"] = Value::String(signer_device_hex.to_string());
    let (_, hash) = signed_form(&v, unsigned.seq)?;
    let digest = hex::decode(&hash).map_err(CryptoError::HexError)?;
    Ok((hash, labelled(LABEL_HUB_CHAIN_SIG, &digest)))
}

/// Assemble a link from `unsigned`, its signer device and that device's
/// signature over [`hub_link_signing_message`].
pub fn assemble_hub_link(
    unsigned: &UnsignedHubLink,
    signer_device_hex: &str,
    sig_hex: &str,
) -> Result<HubChainLink, CryptoError> {
    let (entry_hash, _) = hub_link_signing_message(unsigned, signer_device_hex)?;
    Ok(HubChainLink {
        hub: unsigned.hub.clone(),
        seq: unsigned.seq,
        prev_hash: unsigned.prev_hash.clone(),
        signer_user: unsigned.signer_user.clone(),
        signer_device: signer_device_hex.to_string(),
        signer_user_head: unsigned.signer_user_head.clone(),
        body: unsigned.body.clone(),
        entry_hash,
        sig: sig_hex.to_string(),
    })
}

/// Assemble a link with a given entry hash, unchecked. Test-only: negative
/// vectors need links no conforming writer can produce.
#[cfg(test)]
pub(crate) fn assemble_hub_link_unchecked(
    unsigned: &UnsignedHubLink,
    signer_device_hex: &str,
    entry_hash: &str,
    sig_hex: &str,
) -> HubChainLink {
    HubChainLink {
        hub: unsigned.hub.clone(),
        seq: unsigned.seq,
        prev_hash: unsigned.prev_hash.clone(),
        signer_user: unsigned.signer_user.clone(),
        signer_device: signer_device_hex.to_string(),
        signer_user_head: unsigned.signer_user_head.clone(),
        body: unsigned.body.clone(),
        entry_hash: entry_hash.to_string(),
        sig: sig_hex.to_string(),
    }
}

/// Sign `unsigned` with this device (D11).
pub fn sign_hub_link(
    secrets: &DeviceSecrets,
    unsigned: &UnsignedHubLink,
) -> Result<HubChainLink, CryptoError> {
    sign_hub_link_with_key(&secrets.signing_key(), unsigned)
}

/// Sign `unsigned` with the device whose Ed25519 key is `key`: the signer
/// device is that key's pubkey. The one place a link's signature is made.
pub(crate) fn sign_hub_link_with_key(
    key: &SigningKey,
    unsigned: &UnsignedHubLink,
) -> Result<HubChainLink, CryptoError> {
    let device = hex::encode(key.verifying_key().to_bytes());
    let (_, msg) = hub_link_signing_message(unsigned, &device)?;
    let sig = hex::encode(key.sign(&msg).to_bytes());
    assemble_hub_link(unsigned, &device, &sig)
}

fn verifying_key(hex_str: &str, what: &str) -> Result<VerifyingKey, CryptoError> {
    let b = decode_key_hex(hex_str, 32, what)?;
    let arr: [u8; 32] = b
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::InvalidPublicKey)?;
    VerifyingKey::from_bytes(&arr).map_err(|_| CryptoError::InvalidPublicKey)
}

fn verify_sig(
    key_hex: &str,
    msg: &[u8],
    sig_hex: &str,
    code: &'static str,
    what: &str,
) -> Result<(), CryptoError> {
    let vk = verifying_key(key_hex, what)
        .map_err(|_| rej(code, format!("{what} is not an Ed25519 key")))?;
    let sig = decode_key_hex(sig_hex, 64, "sig")
        .map_err(|_| rej(code, "sig must be 64 bytes of lowercase hex"))?;
    let arr: [u8; 64] = sig
        .as_slice()
        .try_into()
        .map_err(|_| rej(code, "sig length"))?;
    vk.verify_strict(msg, &ed25519_dalek::Signature::from_bytes(&arr))
        .map_err(|_| rej(code, format!("signature by {what} does not verify")))
}

// ── Chain-derived state ──

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexCommit {
    pub version: u64,
    pub commit: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupState {
    pub group: String,
    pub kind: String,
    pub subject: String,
    pub epoch: u64,
    pub format: u64,
    pub pk: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub escrow: Option<String>,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub index: Option<IndexCommit>,
    /// Derived, never listed in a link: a purpose group's members are the
    /// users holding its purpose's permissions; a user group's is its subject
    /// user (whose active devices hold its grants; a PUK grant is not accepted
    /// yet, #3606); a connector group's is the connector.
    pub members: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleState {
    pub bundle: String,
    pub permissions: Vec<String>,
    pub perms_hash: String,
    /// The catalogue version in force when this bundle's policy link was
    /// applied (#3648). The server resolves a role from this bundle bounded to
    /// that version. Omitted at version 1, so a state written before versioning
    /// hashes exactly as it did (a `checkpoint` commits that hash).
    #[serde(skip_serializing_if = "is_base_catalogue", default = "base_catalogue")]
    pub catalog_version: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberState {
    pub user: String,
    pub bundles: Vec<String>,
    /// The concrete permissions the member's defined bundles grant. During the
    /// bootstrap the founder holds every permission (`HubState::bootstrap`).
    pub permissions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserHeadState {
    pub user: String,
    pub seq: u64,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscrowState {
    pub format: u64,
    pub pk: String,
    /// `H(pk bytes)`, the value each `group_epoch` names as `escrow`.
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorState {
    pub connector: String,
    pub signing_pk: String,
    pub format: u64,
    pub encryption_pk: String,
    pub manifest_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationState {
    pub group: String,
    pub period_days: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryGroupState {
    pub format: u64,
    pub group_pk: String,
    pub threshold: u64,
    pub holders: Vec<String>,
    pub commitments: String,
    pub delay_hours: u64,
    pub emergency_floor_hours: u64,
}

/// One `group_epoch` link as the chain committed it: what check 4 of a grant
/// (§2.8) and every header seal compare against. Every epoch of every group is
/// kept, so a reader opens old epochs with their own chain-signed keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpochRecord {
    pub group: String,
    pub epoch: u64,
    pub format: u64,
    pub pk: String,
    /// The seq of the link that introduced it.
    pub seq: u64,
    /// `H(escrow pk)` the epoch named, if the hub had an escrow key then.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub escrow: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub index: Option<IndexCommit>,
}

/// What happened to a group's membership from its current epoch's link to the
/// head: who could hold that epoch. A grant is accepted only for a member at
/// the moment it is checked (§2.8 check 2), and every epoch is granted to every
/// member there then is, so someone who joined after the link and left again
/// could hold it as well as anyone who was there when it was made (#2961
/// Model 3). History, not state: no `checkpoint` commits it.
#[derive(Debug, Clone, Default)]
pub(crate) struct EpochWindow {
    /// Who signed the epoch's own link. Their device made its secret, so they
    /// hold it whether or not the chain ever placed them in the group.
    signer: String,
    /// Every user the chain placed in the group after any of those links.
    seen: BTreeSet<String>,
    /// A user group only: after one of them, its subject held no role. Leaving
    /// a hub deletes the leaver's grants and only the subject may grant a user
    /// group, so the epoch cannot be handed back to them if they return.
    lapsed: bool,
    /// The chain placed nobody in the group at the epoch's own link: a
    /// memberless epoch ([`HubChainVerified::memberless`]). Fixed when the
    /// window opens, so every verifier of the same links agrees on it.
    memberless: bool,
    /// Per user the chain placed in the group since the epoch's link and no
    /// longer lists there: the seq of the first link whose state lacked them
    /// (#3609). A removal rotation a mere member signs cites one of these
    /// seqs as its trigger. A user who is back in the group has no entry, and
    /// a new epoch opens a new window, so a trigger an epoch has cited is
    /// never in a later window: each can be cited once.
    departures: BTreeMap<String, u64>,
}

/// The chain-derived state after a verified prefix (§5.4, §5.6). Every
/// collection is sorted by its key, so its canonical form is deterministic;
/// a `checkpoint` link commits `H(canonical(state))`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubState {
    pub hub: String,
    pub head: ChainHead,
    pub founder: String,
    /// `1` until the first bundle policy link: the founder holds every permission.
    pub bootstrap: u64,
    /// The catalogue version the chain is evaluated under at its head (#3648):
    /// its genesis's `catalog`, advanced only by `policy {kind: catalog}`.
    /// Omitted at version 1, so a pre-versioning state hashes as it did.
    #[serde(skip_serializing_if = "is_base_catalogue", default = "base_catalogue")]
    pub catalog_version: u64,
    pub bundles: Vec<BundleState>,
    pub members: Vec<MemberState>,
    /// Per user, the highest `signerUserHead` any accepted link referenced (D13).
    pub user_heads: Vec<UserHeadState>,
    pub groups: Vec<GroupState>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub escrow: Option<EscrowState>,
    pub connectors: Vec<ConnectorState>,
    pub rotations: Vec<RotationState>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub recovery_group: Option<RecoveryGroupState>,
}

impl HubState {
    /// [`HubChainVerified::holds_permissions`], asked of this state — the
    /// current one, or the state at the head a signer named.
    pub fn holds_permissions(&self, user: &str) -> bool {
        self.members.iter().any(|m| {
            m.user == user
                && (!m.permissions.is_empty() || (self.bootstrap == 1 && self.founder == user))
        })
    }

    /// The highest user-chain head of `user` any link in this state referenced
    /// (D13), if they signed one.
    pub fn user_head(&self, user: &str) -> Option<ChainHead> {
        self.user_heads
            .iter()
            .find(|h| h.user == user)
            .map(|h| ChainHead {
                seq: h.seq,
                hash: h.hash.clone(),
            })
    }
}

/// Mutable state while replaying a chain.
#[derive(Clone)]
struct Replay {
    /// The catalogue table the chain is judged against: [`RULES`] in
    /// production, a grown table in the catalogue-growth tests.
    rules: &'static Rules,
    /// The catalogue version in force (#3648).
    catalog: u64,
    hub: String,
    head: Option<ChainHead>,
    founder: String,
    bootstrap: bool,
    bundles: BTreeMap<String, BTreeSet<String>>,
    /// The catalogue version each bundle was defined under.
    bundle_versions: BTreeMap<String, u64>,
    roles: BTreeMap<String, BTreeSet<String>>,
    user_heads: BTreeMap<String, ChainHead>,
    groups: BTreeMap<String, GroupState>,
    escrow: Option<EscrowState>,
    connectors: BTreeMap<String, ConnectorState>,
    revoked_connectors: BTreeSet<String>,
    rotations: BTreeMap<String, u64>,
    recovery_group: Option<RecoveryGroupState>,
    epochs: BTreeMap<(String, u64), EpochRecord>,
    /// Every epoch public key the chain has named (the decoded key bytes, not
    /// a hex string built per link: #3634) → the `(group, epoch)` that named
    /// it. An epoch key is named once, ever, in any group: a "rotation" that
    /// re-publishes an earlier key re-keys nothing (`chain_key_reused`, as the
    /// user chain refuses a key named for two devices).
    epoch_pks: BTreeMap<Vec<u8>, (String, u64)>,
    /// Per group, since its current epoch.
    windows: BTreeMap<String, EpochWindow>,
    /// Per user, the hub seq whose link first pinned their latest device
    /// removal, and that removal's user-chain seq ([`HubChainVerified::device_departed`]).
    device_removals: BTreeMap<String, (u64, u64)>,
    /// Per `(group, epoch)` whose link a mere member of the group signed
    /// (#3609): that member, and whom the epoch was made for.
    member_epochs: BTreeMap<(String, u64), MemberEpoch>,
    /// Per member-signed `(group, epoch)`, the members who reported their
    /// grant of it does not open ([`apply_grant_report`]).
    reports: BTreeMap<(String, u64), BTreeSet<String>>,
}

/// An epoch a mere member of its group signed (#3609): its signer, and the
/// members of the group at its link, whom it was made for. A member-signed
/// epoch is held only once an active device of each of those still in the
/// group has a grant, and its signer grants it to them and nobody else
/// ([`crate::group_keys`], [`crate::grants`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MemberEpoch {
    pub(crate) signer: String,
    /// Sorted.
    pub(crate) made_for: Vec<String>,
}

impl Replay {
    fn new(hub: &str, rules: &'static Rules) -> Self {
        Replay {
            rules,
            catalog: 1,
            hub: hub.to_string(),
            head: None,
            founder: String::new(),
            bootstrap: false,
            bundles: BTreeMap::new(),
            bundle_versions: BTreeMap::new(),
            roles: BTreeMap::new(),
            user_heads: BTreeMap::new(),
            groups: BTreeMap::new(),
            escrow: None,
            connectors: BTreeMap::new(),
            revoked_connectors: BTreeSet::new(),
            rotations: BTreeMap::new(),
            recovery_group: None,
            epochs: BTreeMap::new(),
            epoch_pks: BTreeMap::new(),
            windows: BTreeMap::new(),
            device_removals: BTreeMap::new(),
            member_epochs: BTreeMap::new(),
            reports: BTreeMap::new(),
        }
    }

    /// Whether `user` may sign purpose `group_epoch` links and grants here:
    /// [`HubChainVerified::may_manage_groups`] asked of the state at `n − 1`.
    fn may_manage_groups(&self, user: &str) -> bool {
        (self.bootstrap && self.founder == user)
            || self.permissions_of(user).contains(ROLE_MANAGEMENT)
    }

    /// The reason the chain derives for rotating `g`'s current epoch now
    /// ([`rotation_reason`]), from the same rules the clients read their
    /// rotation-pending list from at this head.
    fn rotation_reason(&self, g: &GroupState) -> Option<&'static str> {
        RotationCauses::of(
            self.windows.get(&g.group),
            &self.members_of(g),
            g.escrow.as_deref(),
            self.escrow.as_ref().map(|e| e.hash.as_str()),
            |u| self.may_manage_groups(u),
            self.epochs.get(&(g.group.clone(), g.epoch)).map(|e| e.seq),
            &self.device_removals,
        )
        .reason()
    }

    fn is_member(&self, user: &str) -> bool {
        self.roles.get(user).is_some_and(|b| !b.is_empty())
    }

    fn permissions_of(&self, user: &str) -> BTreeSet<String> {
        self.roles
            .get(user)
            .into_iter()
            .flatten()
            .filter_map(|b| self.bundles.get(b))
            .flatten()
            .cloned()
            .collect()
    }

    fn has_all(&self, user: &str, perms: &[String]) -> bool {
        if self.bootstrap && user == self.founder {
            return true;
        }
        let held = self.permissions_of(user);
        perms.iter().all(|p| held.contains(p))
    }

    fn purpose_members(&self, purpose: &str) -> Vec<String> {
        let Some(perms) = subject_permissions(self.rules, purpose) else {
            return vec![];
        };
        self.roles
            .keys()
            .filter(|u| self.is_member(u) && self.has_all(u, &perms))
            .cloned()
            .collect()
    }

    fn members_of(&self, g: &GroupState) -> Vec<String> {
        match g.kind.as_str() {
            "purpose" => self.purpose_members(&g.subject),
            _ => vec![g.subject.clone()],
        }
    }

    /// Add what the state now says, after a link of `signer`'s, to every
    /// group's [`EpochWindow`].
    fn observe_membership(&mut self, signer: &str, n: u64) {
        let now: Vec<(String, Vec<String>, bool)> = self
            .groups
            .values()
            .map(|g| {
                (
                    g.group.clone(),
                    self.members_of(g),
                    g.kind == "user" && !self.is_member(&g.subject),
                )
            })
            .collect();
        for (group, members, lapsed) in now {
            // A window opens at its epoch's own link (`apply_group_epoch`
            // removes the last one), and this is its first observation, so
            // `signer` is who signed that link.
            let window = self.windows.entry(group).or_insert_with(|| EpochWindow {
                signer: signer.to_string(),
                memberless: members.is_empty(),
                ..EpochWindow::default()
            });
            window.seen.extend(members.iter().cloned());
            window.lapsed |= lapsed;
            // Who the group lists no longer is departed from this link on;
            // a member who is back is not.
            let listed: BTreeSet<&String> = members.iter().collect();
            for user in &window.seen {
                if listed.contains(user) {
                    window.departures.remove(user);
                } else {
                    window.departures.entry(user.clone()).or_insert(n);
                }
            }
        }
    }

    fn view(&self) -> HubState {
        let groups = self
            .groups
            .values()
            .map(|g| {
                let mut g = g.clone();
                g.members = self.members_of(&g);
                g
            })
            .collect();
        HubState {
            hub: self.hub.clone(),
            head: self.head.clone().unwrap_or(ChainHead {
                seq: 0,
                hash: String::new(),
            }),
            founder: self.founder.clone(),
            bootstrap: u64::from(self.bootstrap),
            catalog_version: self.catalog,
            bundles: self
                .bundles
                .iter()
                .map(|(b, p)| {
                    let permissions: Vec<String> = p.iter().cloned().collect();
                    BundleState {
                        bundle: b.clone(),
                        perms_hash: bundle_perms_hash(&permissions).unwrap_or_default(),
                        permissions,
                        catalog_version: self.bundle_versions.get(b).copied().unwrap_or(1),
                    }
                })
                .collect(),
            members: self
                .roles
                .iter()
                .filter(|(_, b)| !b.is_empty())
                .map(|(u, b)| MemberState {
                    user: u.clone(),
                    bundles: b.iter().cloned().collect(),
                    permissions: self.permissions_of(u).into_iter().collect(),
                })
                .collect(),
            user_heads: self
                .user_heads
                .iter()
                .map(|(u, h)| UserHeadState {
                    user: u.clone(),
                    seq: h.seq,
                    hash: h.hash.clone(),
                })
                .collect(),
            groups,
            escrow: self.escrow.clone(),
            connectors: self.connectors.values().cloned().collect(),
            rotations: self
                .rotations
                .iter()
                .map(|(g, d)| RotationState {
                    group: g.clone(),
                    period_days: *d,
                })
                .collect(),
            recovery_group: self.recovery_group.clone(),
        }
    }

    fn state_hash(&self) -> Result<String, CryptoError> {
        let v = serde_json::to_value(self.view())?;
        Ok(sha256_hex(canonical(&v, false)?.as_bytes()))
    }
}

// ── Body field readers ──

struct Body<'a> {
    obj: &'a Map<String, Value>,
    ty: &'a str,
}

impl<'a> Body<'a> {
    fn of(v: &'a Value) -> Result<Self, CryptoError> {
        let obj = v
            .as_object()
            .ok_or_else(|| rej("chain_invalid_body", "body is not an object"))?;
        let ty = obj
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| rej("chain_invalid_body", "body has no type"))?;
        Ok(Body { obj, ty })
    }

    /// Refuse a key the type does not define.
    fn only(&self, allowed: &[&str]) -> Result<(), CryptoError> {
        for k in self.obj.keys() {
            if k != "type" && !allowed.contains(&k.as_str()) {
                return Err(rej(
                    "chain_invalid_body",
                    format!("{} body has an unknown field `{k}`", self.ty),
                ));
            }
        }
        Ok(())
    }

    fn str(&self, k: &str) -> Result<&'a str, CryptoError> {
        self.obj.get(k).and_then(Value::as_str).ok_or_else(|| {
            rej(
                "chain_invalid_body",
                format!("{} body is missing string `{k}`", self.ty),
            )
        })
    }

    fn opt_str(&self, k: &str) -> Result<Option<&'a str>, CryptoError> {
        match self.obj.get(k) {
            None => Ok(None),
            Some(Value::String(s)) => Ok(Some(s)),
            Some(_) => Err(rej(
                "chain_invalid_body",
                format!("{} body `{k}` is not a string", self.ty),
            )),
        }
    }

    fn opt_int(&self, k: &str) -> Result<Option<u64>, CryptoError> {
        match self.obj.get(k) {
            None => Ok(None),
            Some(v) => v.as_u64().map(Some).ok_or_else(|| {
                rej(
                    "chain_invalid_body",
                    format!("{} body `{k}` is not an integer", self.ty),
                )
            }),
        }
    }

    fn int(&self, k: &str) -> Result<u64, CryptoError> {
        self.obj.get(k).and_then(Value::as_u64).ok_or_else(|| {
            rej(
                "chain_invalid_body",
                format!("{} body is missing integer `{k}`", self.ty),
            )
        })
    }

    fn strings(&self, k: &str) -> Result<Vec<String>, CryptoError> {
        let arr = self.obj.get(k).and_then(Value::as_array).ok_or_else(|| {
            rej(
                "chain_invalid_body",
                format!("{} body is missing array `{k}`", self.ty),
            )
        })?;
        arr.iter()
            .map(|v| {
                v.as_str().map(str::to_string).ok_or_else(|| {
                    rej(
                        "chain_invalid_body",
                        format!("{} body `{k}` holds a non-string", self.ty),
                    )
                })
            })
            .collect()
    }
}

fn user_id(v: &str, what: &str) -> Result<(), CryptoError> {
    decode_key_hex(v, 32, what).map(|_| ()).map_err(|_| {
        rej(
            "chain_invalid_body",
            format!("{what} is not a 32-byte hex key"),
        )
    })
}

fn slug_id(v: &str, what: &str) -> Result<(), CryptoError> {
    crate::id_profile::check_id(what, v)
}

fn hash32(v: &str, what: &str) -> Result<(), CryptoError> {
    decode_key_hex(v, 32, what).map(|_| ()).map_err(|_| {
        rej(
            "chain_invalid_body",
            format!("{what} is not a 32-byte hex hash"),
        )
    })
}

/// A KEM public key of `format`'s suite (D16). Only format 2 (X-Wing) is
/// defined; any other format is `unknown_format`.
fn kem_pk(pk: &str, format: u64) -> Result<Vec<u8>, CryptoError> {
    let f = u16::try_from(format).map_err(|_| {
        rej(
            "unknown_format",
            format!("no KEM suite for crypto_format {format}"),
        )
    })?;
    decode_kem_public_key(pk, f)
}

// ── Verification context ──

/// The chains a verifier was handed: user chains by user, and other hubs'
/// chains by hub (a recovery link may name another hub's head).
struct Context<'a> {
    users: BTreeMap<String, &'a [SigchainLink]>,
    hubs: BTreeMap<String, &'a [HubChainLink]>,
    /// Hubs whose supplied chain the verifier may take recovery evidence from:
    /// the chain being verified (checked against its anchor) and every other
    /// hub chain that matched a trusted anchor this device holds for it.
    anchored: BTreeSet<String>,
    depth: u8,
    /// The catalogue table every hub chain in this context is judged against.
    rules: &'static Rules,
}

impl<'a> Context<'a> {
    fn new(
        user_chains: &'a [Vec<SigchainLink>],
        hub_chains: &'a [Vec<HubChainLink>],
        hub_anchors: &[HubAnchor],
    ) -> Result<Self, CryptoError> {
        let mut users = BTreeMap::new();
        for c in user_chains {
            if let Some(g) = c.first() {
                if users
                    .insert(g.signer_pubkey.to_ascii_lowercase(), c.as_slice())
                    .is_some()
                {
                    return Err(rej(
                        "chain_duplicate_input",
                        format!("two user chains were supplied for {}", g.signer_pubkey),
                    ));
                }
            }
        }
        let mut hubs = BTreeMap::new();
        for c in hub_chains {
            if let Some(g) = c.first() {
                if hubs.insert(g.hub.clone(), c.as_slice()).is_some() {
                    return Err(rej(
                        "chain_duplicate_input",
                        format!("two chains were supplied for hub {}", g.hub),
                    ));
                }
            }
        }
        let mut anchored = BTreeSet::new();
        for a in hub_anchors {
            if let Some(links) = hubs.get(&a.hub) {
                check_anchor(links, &a.head)?;
                anchored.insert(a.hub.clone());
            }
        }
        Ok(Context {
            users,
            hubs,
            anchored,
            depth: 0,
            rules: &RULES,
        })
    }

    fn deeper(&self) -> Result<Context<'a>, CryptoError> {
        if self.depth >= MAX_CONTEXT_DEPTH {
            return Err(rej(
                "recovery_unverifiable",
                "recovery evidence nests too deeply to verify",
            ));
        }
        Ok(Context {
            users: self.users.clone(),
            hubs: self.hubs.clone(),
            anchored: self.anchored.clone(),
            depth: self.depth + 1,
            rules: self.rules,
        })
    }

    fn user_chain(&self, user: &str) -> Result<&'a [SigchainLink], CryptoError> {
        self.users.get(user).copied().ok_or_else(|| {
            rej(
                "chain_user_unknown",
                format!("no user chain was supplied for {user}"),
            )
        })
    }

    /// `user`'s verified user-chain state at exactly `head`.
    fn user_state_at(
        &self,
        user: &str,
        head: &ChainHead,
    ) -> Result<SigchainVerifiedState, CryptoError> {
        let chain = self.user_chain(user)?;
        let n = usize::try_from(head.seq).unwrap_or(usize::MAX);
        if head.seq == 0 || n > chain.len() {
            return Err(rej(
                "chain_user_head",
                format!("{user}'s user chain has no link at seq {}", head.seq),
            ));
        }
        let state = verify_sigchain_with(&chain[..n], &self.deeper()?)?;
        if !crate::ct_hex_eq(&state.head_hash, &head.hash) {
            return Err(rej(
                "chain_user_head",
                format!(
                    "{user}'s user chain at seq {} does not have the referenced hash",
                    head.seq
                ),
            ));
        }
        Ok(state)
    }

    /// `user`'s whole supplied user chain, verified.
    fn user_state(&self, user: &str) -> Result<SigchainVerifiedState, CryptoError> {
        verify_sigchain_with(self.user_chain(user)?, &self.deeper()?)
    }
}

/// An advisory finding: the chain is valid, but something deserves the user's
/// attention (D13's stale-signer alert).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubChainAlert {
    /// `stale_signer`: the signer device is removed in the signer's user chain
    /// after the head the link referenced.
    pub kind: String,
    pub seq: u64,
    pub user: String,
    pub device: String,
}

fn replay(
    links: &[HubChainLink],
    ctx: &Context<'_>,
    alerts: &mut Vec<HubChainAlert>,
) -> Result<Replay, CryptoError> {
    let first = links
        .first()
        .ok_or_else(|| rej("chain_genesis", "a hub chain has at least its genesis"))?;
    crate::id_profile::check_id("hub", &first.hub)?;
    let mut st = Replay::new(&first.hub, ctx.rules);
    for (i, link) in links.iter().enumerate() {
        apply_link(&mut st, link, i as u64 + 1, ctx, alerts)?;
    }
    Ok(st)
}

fn apply_link(
    st: &mut Replay,
    link: &HubChainLink,
    expect_seq: u64,
    ctx: &Context<'_>,
    alerts: &mut Vec<HubChainAlert>,
) -> Result<(), CryptoError> {
    let n = link.seq;
    // 1. Linkage, entry hash, signature.
    if link.hub != st.hub {
        return Err(rej(
            "chain_hub_mismatch",
            format!("link {n} names hub {} in the chain of {}", link.hub, st.hub),
        ));
    }
    if n != expect_seq {
        return Err(rej(
            "chain_seq",
            format!("expected seq {expect_seq}, got {n}"),
        ));
    }
    match (&st.head, &link.prev_hash) {
        (None, None) => {}
        (Some(prev), Some(ph)) if crate::ct_hex_eq(&prev.hash, ph) => {}
        _ => {
            return Err(rej(
                "chain_prev_hash",
                format!("prevHash at seq {n} does not link to seq {}", n - 1),
            ))
        }
    }
    let v = serde_json::to_value(link)?;
    let (_, hash) = signed_form(&v, n)?;
    if !crate::ct_hex_eq(&hash, &link.entry_hash) {
        return Err(rej(
            "chain_entry_hash",
            format!("entryHash at seq {n} is not the hash of the link"),
        ));
    }
    let digest = hex::decode(&hash).map_err(CryptoError::HexError)?;
    verify_sig(
        &link.signer_device,
        &labelled(LABEL_HUB_CHAIN_SIG, &digest),
        &link.sig,
        "chain_bad_signature",
        "signerDevice",
    )?;

    // 2. signerDevice active in signerUser's verified chain at signerUserHead,
    //    and D13: the head is at or above the highest this user referenced.
    let user = link.signer_user.as_str();
    user_id(user, "signerUser")?;
    if let Some(prev) = st.user_heads.get(user) {
        if link.signer_user_head.seq < prev.seq
            || (link.signer_user_head.seq == prev.seq
                && !crate::ct_hex_eq(&link.signer_user_head.hash, &prev.hash))
        {
            return Err(rej(
                "chain_stale_head",
                format!(
                    "link {n} references {user}'s user head {} below the {} this hub already saw",
                    link.signer_user_head.seq, prev.seq
                ),
            ));
        }
    }
    let ustate = ctx.user_state_at(user, &link.signer_user_head)?;
    if !ustate
        .active_device_pubkeys
        .iter()
        .any(|d| crate::ct_hex_eq(d, &link.signer_device))
    {
        return Err(rej(
            "chain_unauthorised_signer",
            format!(
                "signerDevice of link {n} is not active in {user}'s chain at seq {}",
                link.signer_user_head.seq
            ),
        ));
    }
    // Advisory: removed later in the copy of the user chain this verifier holds.
    if let Ok(full) = ctx.user_state(user) {
        if !full
            .active_device_pubkeys
            .iter()
            .any(|d| crate::ct_hex_eq(d, &link.signer_device))
        {
            alerts.push(HubChainAlert {
                kind: "stale_signer".into(),
                seq: n,
                user: user.to_string(),
                device: link.signer_device.clone(),
            });
        }
    }

    // A device removal this link's pinned user head carries that no earlier
    // link of the user pinned: this link acknowledges it into the hub chain.
    let acked_removal = {
        let removal = latest_device_removal(ctx.user_chain(user)?, &link.signer_user_head);
        let previous = st.device_removals.get(user).map_or(0, |(_, r)| *r);
        (removal > previous).then_some(removal)
    };

    // 3–4. Permission at n − 1 and the body.
    let body = Body::of(&link.body)?;
    if n == 1 && body.ty != "genesis" {
        return Err(rej("chain_genesis", "the first link must be a genesis"));
    }
    if n > 1 && body.ty == "genesis" {
        return Err(rej("chain_genesis", format!("genesis at seq {n}")));
    }
    let role_mgmt = [ROLE_MANAGEMENT.to_string()];
    let require = |st: &Replay, perms: &[String]| -> Result<(), CryptoError> {
        if (st.is_member(user) || (st.bootstrap && user == st.founder)) && st.has_all(user, perms) {
            return Ok(());
        }
        Err(rej(
            "chain_unauthorised_signer",
            format!("{user} may not sign a {} link at seq {n}", body.ty),
        ))
    };
    match body.ty {
        "genesis" => apply_genesis(st, &body, user)?,
        "role_grant" | "role_revoke" => {
            require(st, &role_mgmt)?;
            body.only(&["user", "bundle"])?;
            let target = body.str("user")?;
            let bundle = body.str("bundle")?;
            user_id(target, "user")?;
            slug_id(bundle, "bundle")?;
            if !st.bundles.contains_key(bundle) {
                return Err(rej(
                    "chain_unknown_bundle",
                    format!("bundle {bundle} has no bundle policy"),
                ));
            }
            let held = st.roles.entry(target.to_string()).or_default();
            let changed = if body.ty == "role_grant" {
                held.insert(bundle.to_string())
            } else {
                held.remove(bundle)
            };
            if !changed {
                return Err(rej(
                    "chain_invalid_body",
                    format!("{} at seq {n} changes nothing", body.ty),
                ));
            }
        }
        "group_epoch" => {
            // DL-2 (#3609): a member-signed rotation comes after the PUK step
            // of any device removal its signer's chain carries. Read only for
            // such a link, which is the one that names a trigger.
            let puk_rotated = if body.obj.contains_key("trigger") {
                puk_follows_device_removal(ctx.user_chain(user)?, &link.signer_user_head)
            } else {
                true
            };
            apply_group_epoch(
                st,
                &body,
                user,
                &role_mgmt,
                n,
                acked_removal.is_some(),
                puk_rotated,
                &require,
            )?
        }
        "connector_enroll" => {
            require(st, &role_mgmt)?;
            body.only(&[
                "connector",
                "signingPk",
                "format",
                "encryptionPk",
                "manifestHash",
            ])?;
            let id = body.str("connector")?;
            slug_id(id, "connector")?;
            if st.connectors.contains_key(id) || st.revoked_connectors.contains(id) {
                return Err(rej(
                    "chain_invalid_body",
                    format!("connector {id} was already enrolled"),
                ));
            }
            let signing_pk = body.str("signingPk")?;
            verifying_key(signing_pk, "signingPk")
                .map_err(|_| rej("chain_invalid_body", "signingPk is not an Ed25519 key"))?;
            let format = body.int("format")?;
            let encryption_pk = body.str("encryptionPk")?;
            kem_pk(encryption_pk, format)?;
            let manifest = body.str("manifestHash")?;
            hash32(manifest, "manifestHash")?;
            st.connectors.insert(
                id.to_string(),
                ConnectorState {
                    connector: id.to_string(),
                    signing_pk: signing_pk.to_string(),
                    format,
                    encryption_pk: encryption_pk.to_string(),
                    manifest_hash: manifest.to_string(),
                },
            );
        }
        "connector_revoke" => {
            require(st, &role_mgmt)?;
            body.only(&["connector"])?;
            let id = body.str("connector")?;
            if st.connectors.remove(id).is_none() {
                return Err(rej(
                    "chain_invalid_body",
                    format!("connector {id} is not enrolled"),
                ));
            }
            st.revoked_connectors.insert(id.to_string());
        }
        "escrow_set" => {
            // The requirement of the catalogue version in force HERE: a link
            // written before a version added a reader purpose is judged
            // without it, so it keeps verifying after the catalogue grows.
            require(st, &st.rules.escrow_management(st.catalog))?;
            body.only(&["format", "pk"])?;
            let format = body.obj.get("format");
            let pk = body.opt_str("pk")?;
            st.escrow = match (format, pk) {
                (None, None) => None,
                (Some(_), Some(pk)) => {
                    let format = body.int("format")?;
                    let bytes = kem_pk(pk, format)?;
                    Some(EscrowState {
                        format,
                        pk: pk.to_string(),
                        hash: sha256_hex(&bytes),
                    })
                }
                _ => {
                    return Err(rej(
                        "chain_invalid_body",
                        "escrow_set carries both format and pk, or neither",
                    ))
                }
            };
        }
        "policy" => {
            require(st, &role_mgmt)?;
            match body.str("kind")? {
                "bundle" => {
                    body.only(&["kind", "bundle", "permissions", "permsHash"])?;
                    let bundle = body.str("bundle")?;
                    slug_id(bundle, "bundle")?;
                    let perms = body.strings("permissions")?;
                    // Checked here, not left to the signer: the bootstrap
                    // founder holds every permission, so the signer-holds rule
                    // would let them commit deployment-wide authority to a hub.
                    if let Some(p) = perms.iter().find(|p| is_instance_level(p)) {
                        return Err(rej(
                            "chain_invalid_body",
                            format!("bundle {bundle} carries the instance-level permission {p}"),
                        ));
                    }
                    // A permission reaches a bundle only after the chain adopted
                    // the catalogue version that introduced it, by its own signed
                    // `policy {kind: catalog}` link. The two formerly opaque ids
                    // named by the v1 compatibility list are the sole exception.
                    if let Some(p) = perms
                        .iter()
                        .find(|p| !st.rules.bundle_permission_allowed(p, st.catalog))
                    {
                        return Err(rej(
                            "chain_permission_after_catalog",
                            format!(
                                "bundle {bundle} names {p}, which catalogue version {} introduces; the chain is at version {}",
                                st.rules.permission_version(p),
                                st.catalog
                            ),
                        ));
                    }
                    let expected = bundle_perms_hash(&perms)?;
                    if !crate::ct_hex_eq(&expected, body.str("permsHash")?) {
                        return Err(rej(
                            "chain_perms_hash",
                            format!("permsHash of bundle {bundle} does not commit its permissions"),
                        ));
                    }
                    st.bundles
                        .insert(bundle.to_string(), perms.into_iter().collect());
                    st.bundle_versions.insert(bundle.to_string(), st.catalog);
                    st.bootstrap = false;
                }
                "catalog" => {
                    body.only(&["kind", "version"])?;
                    let version = body.int("version")?;
                    if version <= st.catalog {
                        return Err(rej(
                            "chain_catalog_not_advancing",
                            format!(
                                "catalog link at seq {n} names version {version}; the chain is already at {}",
                                st.catalog
                            ),
                        ));
                    }
                    if version > st.rules.current() {
                        return Err(rej(
                            "chain_catalog_unknown",
                            format!(
                                "catalogue version {version} is newer than this verifier's {}",
                                st.rules.current()
                            ),
                        ));
                    }
                    st.catalog = version;
                }
                "rotation" => {
                    body.only(&["kind", "group", "periodDays"])?;
                    let group = body.str("group")?;
                    if !st.groups.contains_key(group) {
                        return Err(rej(
                            "chain_invalid_body",
                            format!("rotation names unknown group {group}"),
                        ));
                    }
                    let days = body.int("periodDays")?;
                    if days == 0 {
                        return Err(rej("chain_invalid_body", "periodDays is at least 1"));
                    }
                    st.rotations.insert(group.to_string(), days);
                }
                other => {
                    return Err(rej(
                        "chain_policy_unsupported",
                        format!("policy kind {other} is not defined"),
                    ))
                }
            }
        }
        "recovery_group" => {
            require(st, &role_mgmt)?;
            body.only(&[
                "format",
                "groupPk",
                "threshold",
                "holders",
                "commitments",
                "delayHours",
                "emergencyFloorHours",
            ])?;
            let format = body.int("format")?;
            let group_pk = body.str("groupPk")?;
            kem_pk(group_pk, format)?;
            let threshold = body.int("threshold")?;
            let holders = body.strings("holders")?;
            for h in &holders {
                user_id(h, "holder")?;
            }
            if !(2..=5).contains(&threshold) || threshold as usize > holders.len() {
                return Err(rej(
                    "chain_invalid_body",
                    "threshold is 2–5 and at most the number of holders",
                ));
            }
            let commitments = body.str("commitments")?;
            hash32(commitments, "commitments")?;
            let delay = body.int("delayHours")?;
            let floor = body.int("emergencyFloorHours")?;
            if !(4..=168).contains(&delay) || !(1..=24).contains(&floor) || floor > delay {
                return Err(rej(
                    "chain_invalid_body",
                    "delayHours is 4–168, emergencyFloorHours 1–24 and no more than delayHours",
                ));
            }
            st.recovery_group = Some(RecoveryGroupState {
                format,
                group_pk: group_pk.to_string(),
                threshold,
                holders,
                commitments: commitments.to_string(),
                delay_hours: delay,
                emergency_floor_hours: floor,
            });
        }
        "grant_report" => apply_grant_report(st, &body, user, n)?,
        "checkpoint" => {
            require(st, &role_mgmt)?;
            body.only(&["state"])?;
            if !crate::ct_hex_eq(&st.state_hash()?, body.str("state")?) {
                return Err(rej(
                    "chain_checkpoint_mismatch",
                    format!(
                        "checkpoint at seq {n} does not commit the state at seq {}",
                        n - 1
                    ),
                ));
            }
        }
        other => {
            return Err(rej(
                "chain_invalid_body",
                format!("unknown link type {other}"),
            ))
        }
    }

    // Every link but these may change who is in a group (a link type added
    // later is observed until it is listed here).
    if !matches!(
        body.ty,
        "connector_enroll"
            | "connector_revoke"
            | "escrow_set"
            | "recovery_group"
            | "checkpoint"
            | "grant_report"
    ) {
        st.observe_membership(user, n);
    }
    if let Some(removal) = acked_removal {
        st.device_removals.insert(user.to_string(), (n, removal));
    }
    st.user_heads
        .insert(user.to_string(), link.signer_user_head.clone());
    st.head = Some(ChainHead {
        seq: n,
        hash: link.entry_hash.clone(),
    });
    Ok(())
}

/// A `grant_report` (#3609 ruling): a member of a purpose group says, with a
/// link their own device signs, that their grant of the group's current epoch
/// does not open to the secret its link names. Only an epoch a mere member of
/// the group signed is reported — a role manager's own epoch is the role
/// manager's word — and the report makes it unheld
/// ([`HubChainVerified::reported`]): nothing is sealed to it and a role manager
/// rotates it with `restore`. The chain cannot check the claim (a grant is not
/// on it), so it bounds it: the reporter is in the group at `n − 1` and did not
/// sign the epoch, it names the group's current epoch, and each member reports
/// an epoch once. A false report costs one rotation of an epoch a member
/// signed; it puts no secret anywhere.
fn apply_grant_report(
    st: &mut Replay,
    body: &Body<'_>,
    signer: &str,
    n: u64,
) -> Result<(), CryptoError> {
    body.only(&["group", "epoch"])?;
    let group = body.str("group")?;
    let epoch = body.int("epoch")?;
    let Some(g) = st.groups.get(group) else {
        return Err(rej(
            "chain_invalid_body",
            format!(
                "grant_report at seq {n} names group {group}, which the chain does not declare"
            ),
        ));
    };
    if g.epoch != epoch {
        return Err(rej(
            "chain_epoch",
            format!(
                "grant_report at seq {n} names epoch {epoch} of group {group}, whose current epoch is {}",
                g.epoch
            ),
        ));
    }
    let Some(made) = st.member_epochs.get(&(group.to_string(), epoch)) else {
        return Err(rej(
            "chain_invalid_body",
            format!("epoch {epoch} of group {group} was not signed by a member: nothing to report"),
        ));
    };
    if made.signer == signer || !st.members_of(g).iter().any(|m| m == signer) {
        return Err(rej(
            "chain_unauthorised_signer",
            format!(
                "a grant_report of epoch {epoch} of group {group} is signed by a member of the group who did not sign the epoch"
            ),
        ));
    }
    if !st
        .reports
        .entry((group.to_string(), epoch))
        .or_default()
        .insert(signer.to_string())
    {
        return Err(rej(
            "chain_invalid_body",
            format!("{signer} has already reported epoch {epoch} of group {group}"),
        ));
    }
    Ok(())
}

/// A permission check against the state at `n − 1`.
type Require<'a> = dyn Fn(&Replay, &[String]) -> Result<(), CryptoError> + 'a;

fn apply_genesis(st: &mut Replay, body: &Body<'_>, signer: &str) -> Result<(), CryptoError> {
    body.only(&["founder", "migration", "members", "catalog"])?;
    let founder = body.str("founder")?;
    user_id(founder, "founder")?;
    if founder != signer {
        return Err(rej(
            "chain_genesis",
            "a new-hub genesis is signed by its founder's device",
        ));
    }
    match body.int("migration")? {
        0 => {}
        1 => {
            return Err(rej(
                "chain_migration_unsupported",
                "a migration genesis is not built (#3068): every hub starts from a new-hub genesis",
            ))
        }
        _ => return Err(rej("chain_invalid_body", "migration is 0 or 1")),
    }
    let members = body
        .obj
        .get("members")
        .and_then(Value::as_array)
        .ok_or_else(|| rej("chain_invalid_body", "genesis has no members"))?;
    if members.len() != 1 {
        return Err(rej(
            "chain_genesis",
            "a new-hub genesis names the founder alone",
        ));
    }
    let m = Body {
        obj: members[0]
            .as_object()
            .ok_or_else(|| rej("chain_invalid_body", "a genesis member is not an object"))?,
        ty: "genesis member",
    };
    m.only(&["user", "bundles"])?;
    if m.str("user")? != founder {
        return Err(rej("chain_genesis", "the genesis member is the founder"));
    }
    let bundles = m.strings("bundles")?;
    if bundles.is_empty() {
        return Err(rej(
            "chain_genesis",
            "the founder holds at least one bundle",
        ));
    }
    for b in &bundles {
        slug_id(b, "bundle")?;
    }
    // The catalogue version the hub is founded under; a genesis written before
    // versioning names none and is a version-1 chain.
    if body.obj.contains_key("catalog") {
        let version = body.int("catalog")?;
        if version == 0 {
            return Err(rej("chain_invalid_body", "catalog is at least 1"));
        }
        if version > st.rules.current() {
            return Err(rej(
                "chain_catalog_unknown",
                format!(
                    "catalogue version {version} is newer than this verifier's {}",
                    st.rules.current()
                ),
            ));
        }
        st.catalog = version;
    }
    st.founder = founder.to_string();
    st.bootstrap = true;
    st.roles
        .insert(founder.to_string(), bundles.into_iter().collect());
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_group_epoch(
    st: &mut Replay,
    body: &Body<'_>,
    signer: &str,
    role_mgmt: &[String],
    n: u64,
    acks_device_removal: bool,
    puk_rotated: bool,
    require: &Require<'_>,
) -> Result<(), CryptoError> {
    body.only(&[
        "group", "kind", "subject", "epoch", "format", "pk", "escrow", "reason", "index", "trigger",
    ])?;
    let group = body.str("group")?;
    if group.len() != 32 || !crate::hpke_envelope::is_lower_hex(group) {
        return Err(rej(
            "chain_invalid_body",
            "group is 16 bytes of lowercase hex",
        ));
    }
    let kind = body.str("kind")?;
    let subject = body.str("subject")?;
    // A purpose group's epoch is a role manager's, except a removal rotation
    // any member of the group may sign when its remover's client did not
    // (#3609): checked below, once the group's previous epoch is known.
    let mut member_signed = false;
    match kind {
        "purpose" => {
            if subject_permissions(st.rules, subject).is_none() {
                return Err(rej(
                    "chain_invalid_body",
                    format!("{subject} is not a reader purpose or a hub permission subject"),
                ));
            }
            let after_catalog = match subject.strip_prefix(PERM_SUBJECT_PREFIX) {
                Some(permission) => st.rules.permission_version(permission) > st.catalog,
                None => !st.rules.purposes_at(st.catalog).contains_key(subject),
            };
            if after_catalog {
                return Err(rej(
                    "chain_purpose_after_catalog",
                    format!(
                        "reader purpose {subject} belongs to a catalogue version the chain (at {}) has not adopted",
                        st.catalog
                    ),
                ));
            }
            member_signed = require(st, role_mgmt).is_err();
        }
        "user" => {
            user_id(subject, "subject")?;
            if subject != signer || !st.is_member(subject) {
                return Err(rej(
                    "chain_unauthorised_signer",
                    format!("a user group's epoch at seq {n} is signed by its subject member's own device"),
                ));
            }
        }
        "connector" => {
            if !st.connectors.contains_key(subject) {
                return Err(rej(
                    "chain_invalid_body",
                    format!("connector {subject} is not enrolled"),
                ));
            }
            require(st, role_mgmt)?;
        }
        other => {
            return Err(rej(
                "chain_invalid_body",
                format!("group kind {other} is not defined"),
            ))
        }
    }
    let epoch = body.int("epoch")?;
    let format = body.int("format")?;
    let pk = body.str("pk")?;
    let pk_key = kem_pk(pk, format)?;
    // A new epoch is a new key. An epoch `pk` named before — by an earlier
    // epoch of this group or by any other group — is refused, so a removal
    // or scheduled rotation that re-publishes the key the departed member
    // already holds cannot verify (F7, #2961).
    if let Some((g, e)) = st.epoch_pks.get(&pk_key) {
        return Err(rej(
            "chain_key_reused",
            format!(
                "epoch {epoch} of group {group} at seq {n} names the key of epoch {e} of group {g}"
            ),
        ));
    }
    // A group is created by a role manager alone.
    if member_signed && !st.groups.contains_key(group) {
        require(st, role_mgmt)?;
    }
    let trigger = body.opt_int("trigger")?;
    if trigger.is_some() && !member_signed {
        return Err(rej(
            "chain_invalid_body",
            "only a member-signed rotation names a trigger",
        ));
    }
    let reason = body.str("reason")?;
    if !EPOCH_REASONS.contains(&reason) {
        return Err(rej(
            "chain_invalid_body",
            format!("epoch reason {reason} is not defined"),
        ));
    }
    let escrow = body.opt_str("escrow")?;
    match (&st.escrow, escrow) {
        (None, None) => {}
        (Some(e), Some(h)) if crate::ct_hex_eq(&e.hash, h) => {}
        _ => {
            return Err(rej(
                "chain_escrow_mismatch",
                format!("epoch at seq {n} does not name the escrow key in force"),
            ))
        }
    }
    let index = match body.obj.get("index") {
        None => None,
        Some(v) => {
            let ix = Body {
                obj: v
                    .as_object()
                    .ok_or_else(|| rej("chain_invalid_body", "index is not an object"))?,
                ty: "index",
            };
            ix.only(&["version", "commit"])?;
            let commit = ix.str("commit")?;
            hash32(commit, "index.commit")?;
            Some(IndexCommit {
                version: ix.int("version")?,
                commit: commit.to_string(),
            })
        }
    };
    match st.groups.get(group) {
        None => {
            if epoch != 1 || reason != "create" {
                return Err(rej(
                    "chain_epoch",
                    format!("group {group} starts at epoch 1 with reason create"),
                ));
            }
            // One group per kind and subject, or `group_for` could answer with
            // another than the one content is already sealed to.
            if let Some(g) = st
                .groups
                .values()
                .find(|g| g.kind == kind && g.subject == subject)
            {
                return Err(rej(
                    "chain_group_exists",
                    format!(
                        "group {group} at seq {n} is a second {kind} group for {subject}: {} is the first",
                        g.group
                    ),
                ));
            }
        }
        Some(prev) => {
            if epoch != prev.epoch + 1 || reason == "create" {
                return Err(rej(
                    "chain_epoch",
                    format!("group {group} epoch {epoch} does not follow {}", prev.epoch),
                ));
            }
            if prev.kind != kind || prev.subject != subject {
                return Err(rej(
                    "chain_epoch",
                    format!("group {group} cannot change its kind or subject"),
                ));
            }
            if member_signed {
                check_member_rotation(st, prev, signer, reason, trigger, puk_rotated, &index)?;
            }
            // The reason names the cause the chain derives for this rotation
            // (#3725): an audit trail whose reasons nobody checks says nothing.
            let derived = st.rotation_reason(prev);
            // `schedule` needs a rotation policy naming the group (§5.4), so
            // the chain can check it; `restore` is the one reason it cannot:
            // only the server's report that the epoch is unheld names it
            // (#3729), and a wrong one costs one extra rotation.
            let scheduled = st.rotations.contains_key(group);
            // A link that is the first to pin its signer's own device removal
            // makes `device` a cause at that link — but only when the signer
            // could hold the epoch it replaces (its window: placed in the
            // group since the epoch, or its signer), as `device_departed`
            // counts holders. A signer who never held it may not name it.
            let signer_held = st
                .windows
                .get(group)
                .is_some_and(|w| w.signer == signer || w.seen.contains(signer));
            let acknowledges = acks_device_removal && signer_held;
            // `restore` and `schedule` say nothing on the chain made the
            // rotation due. Such a link is itself a cause — `device` — so
            // neither may stand for it (#3729 F1): a `restore` would launder
            // the removal it pins into a report only the server makes.
            let matches_cause = match derived {
                Some(r) => reason == r,
                None if acknowledges => false,
                None => reason == "restore" || (reason == "schedule" && scheduled),
            };
            if !matches_cause && !(reason == "device" && acknowledges) {
                let expected = match derived {
                    Some(r) if acknowledges => {
                        format!("{r} or device (this link pins a device removal)")
                    }
                    Some(r) => r.to_string(),
                    None if acknowledges => {
                        "device (this link pins its signer's device removal)".to_string()
                    }
                    None if scheduled => "no cause (schedule or restore)".to_string(),
                    None => "no cause (restore; schedule needs a rotation policy naming the group)"
                        .to_string(),
                };
                return Err(rej(
                    "chain_invalid_body",
                    format!(
                        "epoch {epoch} of group {group} at seq {n} says {reason}; the chain derives {expected}"
                    ),
                ));
            }
            if format < prev.format {
                return Err(rej(
                    "chain_epoch",
                    format!("group {group} format may not fall below {}", prev.format),
                ));
            }
        }
    }
    st.epoch_pks.insert(pk_key, (group.to_string(), epoch));
    if member_signed {
        // A member never creates a group (above), so the group is there: the
        // members at `n − 1` are the members at this link, which changes none.
        let mut made_for = st
            .groups
            .get(group)
            .map(|prev| st.members_of(prev))
            .unwrap_or_default();
        made_for.sort();
        made_for.dedup();
        st.member_epochs.insert(
            (group.to_string(), epoch),
            MemberEpoch {
                signer: signer.to_string(),
                made_for,
            },
        );
    }
    st.epochs.insert(
        (group.to_string(), epoch),
        EpochRecord {
            group: group.to_string(),
            epoch,
            format,
            pk: pk.to_string(),
            seq: n,
            escrow: escrow.map(str::to_string),
            index: index.clone(),
        },
    );
    // A new epoch's window opens at its own link.
    st.windows.remove(group);
    st.groups.insert(
        group.to_string(),
        GroupState {
            group: group.to_string(),
            kind: kind.to_string(),
            subject: subject.to_string(),
            epoch,
            format,
            pk: pk.to_string(),
            escrow: escrow.map(str::to_string),
            reason: reason.to_string(),
            index,
            members: vec![],
        },
    );
    Ok(())
}

/// What a mere member of a purpose group must show to sign its next epoch
/// (#3609): after a removal the removing admin's client did not rotate for, any
/// member may, under all of these.
///
/// - the signer is a member of the group in the state at `n − 1`;
/// - the epoch is rotation-only, with reason `removal` (the caller then holds
///   it to the cause the chain derives, so a `schedule`, `device` or
///   `restore` rotation stays a role manager's);
/// - it cites, as `trigger`, the seq of a link at which someone who could hold
///   the current epoch stopped being listed in the group
///   ([`EpochWindow::departures`]). The window ends with the epoch, so a
///   trigger an epoch has cited belongs to no later window: each is cited
///   once;
/// - the signer's own user chain has rotated its PUK since its last device
///   removal (DL-2);
/// - it carries the group's index commitment already in force, so a member
///   cannot swap the key search is committed to.
fn check_member_rotation(
    st: &Replay,
    prev: &GroupState,
    signer: &str,
    reason: &str,
    trigger: Option<u64>,
    puk_rotated: bool,
    index: &Option<IndexCommit>,
) -> Result<(), CryptoError> {
    let unauth = |detail: String| rej("chain_unauthorised_signer", detail);
    if !st.members_of(prev).iter().any(|m| m == signer) {
        return Err(unauth(format!(
            "{signer} is neither a role manager nor a member of group {}",
            prev.group
        )));
    }
    if reason != "removal" {
        return Err(unauth(format!(
            "a member signs only a removal rotation, not {reason}"
        )));
    }
    // The group's index key commitment (§2.9) is a role manager's to change:
    // a member's rotation carries the one in force, never another.
    if *index != prev.index {
        return Err(unauth(format!(
            "a member's rotation of group {} carries the index commitment already in force",
            prev.group
        )));
    }
    let Some(trigger) = trigger else {
        return Err(rej(
            "chain_invalid_body",
            "a member-signed rotation cites its trigger",
        ));
    };
    let epoch_seq = st
        .epochs
        .get(&(prev.group.clone(), prev.epoch))
        .map(|e| e.seq);
    if epoch_seq.is_some_and(|e| trigger <= e) {
        return Err(rej(
            "chain_trigger_reused",
            format!(
                "trigger {trigger} predates epoch {} of group {}, which already answered it",
                prev.epoch, prev.group
            ),
        ));
    }
    let departed = st
        .windows
        .get(&prev.group)
        .is_some_and(|w| w.departures.values().any(|seq| *seq == trigger));
    if !departed {
        return Err(rej(
            "chain_trigger_unknown",
            format!(
                "seq {trigger} is no link at which a holder of group {}'s epoch {} left it",
                prev.group, prev.epoch
            ),
        ));
    }
    if !puk_rotated {
        return Err(rej(
            "chain_puk_not_rotated",
            format!("{signer} removed a device and has not rotated the PUK since (DL-2)"),
        ));
    }
    Ok(())
}

/// Every `group_epoch` reason (§5.6, #3725). `create` starts a group; each
/// other names what made its rotation due, and [`apply_group_epoch`] refuses a
/// reason that is not the cause the chain derives ([`rotation_reason`]):
///
/// - `device`: a holder of the current epoch had a device removed, pinned by
///   one of their hub links ([`HubChainVerified::device_departed`]), or this
///   very link pins its signer's own unacknowledged removal and its signer
///   could hold the epoch it replaces;
/// - `removal`: someone who could hold the epoch is no longer entitled to it,
///   a departed member or a replaced escrow key ([`HubChainVerified::departed`]);
/// - `first_member`: a memberless epoch gained its first members
///   ([`HubChainVerified::first_members`]);
/// - `schedule`: nothing on the chain makes it due, and a rotation policy
///   names the group (its period, measured on the rotating device's clock,
///   is the one part the chain cannot see);
/// - `restore`: nothing on the chain makes it due, and the server reported
///   the epoch unheld after a restore (#3729). The one reason the chain cannot
///   check: a wrong `restore` costs one extra rotation.
///
/// `schedule` and `restore` both say no cause applies, so neither is accepted
/// where one does — including at a link that is itself a `device` cause (it
/// is the first to pin its signer's own device removal, and its signer could
/// hold the epoch it replaces).
pub const EPOCH_REASONS: [&str; 6] = [
    "create",
    "device",
    "removal",
    "first_member",
    "schedule",
    "restore",
];

/// The causes the chain derives for rotating one group's current epoch, and
/// the reason a rotation must give for them ([`Self::reason`]). The replay
/// (at each link), [`HubChainVerified::rotation_reason`] (at the head) and the
/// crate's rotation-pending list all derive it here, so the reason a client
/// is told to sign is the reason the verifier accepts.
pub(crate) struct RotationCauses {
    /// [`HubChainVerified::device_departed`].
    pub(crate) device: Vec<String>,
    /// [`HubChainVerified::departed`].
    pub(crate) departed: Vec<String>,
    /// [`HubChainVerified::first_members`].
    pub(crate) first_members: Vec<String>,
}

impl RotationCauses {
    fn of(
        window: Option<&EpochWindow>,
        members: &[String],
        epoch_escrow: Option<&str>,
        escrow_in_force: Option<&str>,
        may_manage_groups: impl Fn(&str) -> bool,
        epoch_seq: Option<u64>,
        device_removals: &BTreeMap<String, (u64, u64)>,
    ) -> Self {
        let first_members = if window.is_some_and(|w| w.memberless) {
            members.to_vec()
        } else {
            Vec::new()
        };
        RotationCauses {
            device: device_departed_from(window, epoch_seq, device_removals),
            departed: departed_from(
                window,
                members,
                epoch_escrow,
                escrow_in_force,
                may_manage_groups,
            ),
            first_members,
        }
    }

    /// The reason a rotation must give, or `None` when no cause applies
    /// (`schedule` or `restore`). One rotation answers every cause at once,
    /// so the first that applies names it: `device`, then `removal`, then
    /// `first_member`. A device removal and a departure are both someone
    /// holding what they should not; the device removal is ranked first
    /// because only the hub chain's pin of it records it at all, and a
    /// departure before a first member because a departure is what the audit
    /// trail must not hide.
    pub(crate) fn reason(&self) -> Option<&'static str> {
        if !self.device.is_empty() {
            Some("device")
        } else if !self.departed.is_empty() {
            Some("removal")
        } else if !self.first_members.is_empty() {
            Some("first_member")
        } else {
            None
        }
    }
}

/// [`HubChainVerified::departed`] from its inputs, so the replay derives a
/// rotation's cause at its link by the same rule the clients read at the head.
fn departed_from(
    window: Option<&EpochWindow>,
    members: &[String],
    epoch_escrow: Option<&str>,
    escrow_in_force: Option<&str>,
    may_manage_groups: impl Fn(&str) -> bool,
) -> Vec<String> {
    // A recipient of an epoch: a user, or ("") an escrow key by its hash.
    type Holder = (String, String);
    fn user(u: &str) -> Holder {
        (u.to_owned(), String::new())
    }
    fn escrow(hash: &str) -> Holder {
        (String::new(), hash.to_ascii_lowercase())
    }
    let lapsed = window.is_some_and(|w| w.lapsed);
    let could_hold: BTreeSet<Holder> = window
        .into_iter()
        .flat_map(|w| {
            let signer = Some(&w.signer).filter(|s| !may_manage_groups(s));
            w.seen.iter().chain(signer).map(|u| user(u))
        })
        .chain(epoch_escrow.map(escrow))
        .collect();
    let entitled: BTreeSet<Holder> = members
        .iter()
        .filter(|_| !lapsed)
        .map(|u| user(u))
        .chain(escrow_in_force.map(escrow))
        .collect();
    could_hold
        .difference(&entitled)
        .map(|(u, _)| u.clone())
        .collect()
}

/// [`HubChainVerified::device_departed`] from its inputs. A holder is counted
/// when the link that pinned their removal comes after the epoch's own
/// (`seq < ack`). An epoch made at that very link (`seq == ack`) is fresh
/// against it, whatever its reason: its signer's device made the secret under
/// a user head that already carries the removal. Whether that link may say
/// `device` is [`apply_group_epoch`]'s question — yes exactly when its signer
/// could hold the epoch it replaced, the same holders this counts.
fn device_departed_from(
    window: Option<&EpochWindow>,
    epoch_seq: Option<u64>,
    device_removals: &BTreeMap<String, (u64, u64)>,
) -> Vec<String> {
    let Some(seq) = epoch_seq else {
        return Vec::new();
    };
    let holders: BTreeSet<&String> = window
        .into_iter()
        .flat_map(|w| w.seen.iter().chain(Some(&w.signer)))
        .collect();
    holders
        .into_iter()
        .filter(|user| {
            device_removals
                .get(*user)
                .is_some_and(|(ack, _)| seq < *ack)
        })
        .cloned()
        .collect()
}

/// The user-chain seq of the latest `device_remove` at or below `head`, or 0.
fn latest_device_removal(chain: &[SigchainLink], head: &ChainHead) -> u64 {
    chain
        .iter()
        .take(usize::try_from(head.seq).unwrap_or(usize::MAX))
        .filter(|user_link| {
            serde_json::from_str::<serde_json::Value>(&user_link.payload_json)
                .ok()
                .and_then(|payload| payload.get("type")?.as_str().map(str::to_string))
                .as_deref()
                == Some("device_remove")
        })
        .map(|user_link| user_link.seq)
        .max()
        .unwrap_or(0)
}

/// The type of each user-chain link up to `head`, as `(seq, type)`.
fn user_link_types<'c>(
    chain: &'c [SigchainLink],
    head: &ChainHead,
) -> impl Iterator<Item = (u64, String)> + 'c {
    chain
        .iter()
        .take(usize::try_from(head.seq).unwrap_or(usize::MAX))
        .filter_map(|l| {
            let payload = serde_json::from_str::<serde_json::Value>(&l.payload_json).ok()?;
            Some((l.seq, payload.get("type")?.as_str()?.to_string()))
        })
}

/// Whether the user chain, at `head`, has rotated the PUK since its last
/// device removal: a `puk_epoch` follows the last `device_remove`, or there is
/// no removal (DL-2, device-linking spec §7: `device_remove`, then `puk_epoch`,
/// then any group epoch). Seqs only, never time.
pub(crate) fn puk_follows_device_removal(chain: &[SigchainLink], head: &ChainHead) -> bool {
    let (mut removal, mut puk) = (0, 0);
    for (seq, ty) in user_link_types(chain, head) {
        match ty.as_str() {
            "device_remove" => removal = removal.max(seq),
            "puk_epoch" => puk = puk.max(seq),
            _ => {}
        }
    }
    removal == 0 || puk > removal
}

// ── Public verification API ──

/// A trusted anchor for a hub other than the one being verified (§5.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HubAnchor {
    pub hub: String,
    pub head: ChainHead,
}

/// Everything a verifier needs (§5.4, §5.7): the hub chain, the user chains of
/// its signers (and of recovery holders), any other hub chains a recovery link
/// names, and the trusted anchor `{seq, hash}` this device already holds —
/// from provisioning, an invite or its own last verification, never from the
/// server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HubChainInput {
    pub links: Vec<HubChainLink>,
    #[serde(default, deserialize_with = "user_chains_any_shape")]
    pub user_chains: Vec<Vec<SigchainLink>>,
    #[serde(default)]
    pub hub_chains: Vec<Vec<HubChainLink>>,
    #[serde(default)]
    pub anchor: Option<ChainHead>,
    /// Trusted anchors for the chains in `hub_chains`. A recovery link may only
    /// draw its evidence from an anchored hub chain (or the chain being verified).
    #[serde(default)]
    pub hub_anchors: Vec<HubAnchor>,
}

/// A verified hub chain: its head, the state after it, `H(canonical(state))`
/// (what a `checkpoint` at the next seq commits), and advisory alerts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubChainVerified {
    pub hub: String,
    pub head: ChainHead,
    pub state: HubState,
    pub state_hash: String,
    pub alerts: Vec<HubChainAlert>,
    /// Every epoch of every group, in `(group, epoch)` order. Not part of
    /// `state_hash`: it is the history the state's latest epochs came from.
    pub epochs: Vec<EpochRecord>,
    /// Per group, since its current epoch ([`Self::departed`]). Never
    /// serialised: only a verification fills it.
    #[serde(skip)]
    pub(crate) windows: BTreeMap<String, EpochWindow>,
    /// Hub sequence at which each user's latest link pins a user chain that
    /// contains a device removal at or below its signed user head.
    #[serde(skip)]
    pub(crate) device_removals: BTreeMap<String, (u64, u64)>,
    /// The epochs a mere member of their group signed (#3609), with that
    /// member and whom the epoch was made for: [`Self::signed_as_member`],
    /// [`Self::member_epoch`].
    #[serde(skip)]
    pub(crate) member_epochs: BTreeMap<(String, u64), MemberEpoch>,
    /// Per member-signed `(group, epoch)`, who reported their grant of it
    /// does not open: [`Self::reported`].
    #[serde(skip)]
    pub(crate) reports: BTreeMap<(String, u64), BTreeSet<String>>,
}

impl HubChainVerified {
    /// The chain-signed epoch `(group, epoch)`, if the chain has one.
    pub fn epoch(&self, group: &str, epoch: u64) -> Option<&EpochRecord> {
        self.epochs
            .iter()
            .find(|e| e.group == group && e.epoch == epoch)
    }

    /// The group's current state, if the chain declares it.
    pub fn group(&self, group: &str) -> Option<&GroupState> {
        self.state.groups.iter().find(|g| g.group == group)
    }

    /// The group of `kind`/`subject` (a purpose word, `perm:` subject or
    /// user), if the chain declares one. There is never a second: the chain
    /// refuses it (`chain_group_exists`).
    pub fn group_for(&self, kind: &str, subject: &str) -> Option<&GroupState> {
        self.state
            .groups
            .iter()
            .find(|g| g.kind == kind && g.subject == subject)
    }

    /// Whether `user` holds a role grant: a member of the hub.
    pub fn holds_role(&self, user: &str) -> bool {
        self.state.members.iter().any(|m| m.user == user)
    }

    /// Who could hold `g`'s current epoch and is not entitled to it now (#2961
    /// Models 3 and 7): users by key, and the escrow key, a member of every
    /// group, as `""` (as on a grant). While this is not empty, the epoch must
    /// not be written to.
    ///
    /// - Could hold: everyone in the group at any link from the epoch's own to
    ///   the head ([`EpochWindow`]), whoever signed the epoch, in the group or
    ///   not (their device made its secret), and the escrow key the epoch names
    ///   (§2.8 check 1 refuses a grant of it to any other).
    /// - Entitled now: the group's members, and the escrow key in force. The
    ///   subject of a user group who has left the hub since the epoch is not,
    ///   back or not. A signer the chain never placed in the group is entitled
    ///   while they manage groups, which is what they made the epoch as.
    pub fn departed(&self, g: &GroupState) -> Vec<String> {
        departed_from(
            self.windows.get(&g.group),
            &g.members,
            g.escrow.as_deref(),
            self.state.escrow.as_ref().map(|e| e.hash.as_str()),
            |u| self.may_manage_groups(u),
        )
    }

    /// Current-epoch holders, its signer included, whose device removal was later pinned by one of
    /// their hub links. An epoch after that acknowledgement is already fresh;
    /// its own `reason: device` user-group epoch is the acknowledgement itself.
    pub fn device_departed(&self, g: &GroupState) -> Vec<String> {
        device_departed_from(
            self.windows.get(&g.group),
            self.epoch(&g.group, g.epoch).map(|e| e.seq),
            &self.device_removals,
        )
    }

    /// Every cause the chain derives for rotating `g`'s current epoch now,
    /// by the rule [`apply_group_epoch`] applies at the next link.
    pub(crate) fn rotation_causes(&self, g: &GroupState) -> RotationCauses {
        RotationCauses::of(
            self.windows.get(&g.group),
            &g.members,
            g.escrow.as_deref(),
            self.state.escrow.as_ref().map(|e| e.hash.as_str()),
            |u| self.may_manage_groups(u),
            self.epoch(&g.group, g.epoch).map(|e| e.seq),
            &self.device_removals,
        )
    }

    /// The reason the next `group_epoch` of `g` must give, as
    /// [`apply_group_epoch`] derives it ([`RotationCauses::reason`]): `None`
    /// when nothing makes it due, so only `restore` fits, or `schedule` when
    /// a rotation policy names the group. A signer whose own link pins a
    /// device removal no earlier link did, and who could hold the epoch, may
    /// also give `device`.
    pub fn rotation_reason(&self, g: &GroupState) -> Option<&'static str> {
        self.rotation_causes(g).reason()
    }

    /// Whether `user` signed epoch `(group, epoch)` as a mere member of the
    /// group, under the rule of #3609. Such a signer holds the secret they
    /// made and may grant it on, as a role manager would
    /// ([`crate::grants`]).
    pub fn signed_as_member(&self, group: &str, epoch: u64, user: &str) -> bool {
        self.member_epoch(group, epoch)
            .is_some_and(|m| m.signer == user)
    }

    /// Whether a member of `g` has reported that their grant of `g`'s current
    /// epoch does not open ([`apply_grant_report`]; #3609 ruling): that epoch
    /// is then unheld ([`crate::hub_context::HubContext::unheld`]), so nothing
    /// is sealed to it and a role manager rotates it.
    pub fn reported(&self, g: &GroupState) -> bool {
        self.reports
            .get(&(g.group.clone(), g.epoch))
            .is_some_and(|r| !r.is_empty())
    }

    /// Whether `user` has reported epoch `(group, epoch)`.
    pub fn reported_by(&self, group: &str, epoch: u64, user: &str) -> bool {
        self.reports
            .get(&(group.to_string(), epoch))
            .is_some_and(|r| r.contains(user))
    }

    /// Epoch `(group, epoch)`'s signer and whom it was made for, when a mere
    /// member of the group signed it (#3609); `None` for any other epoch.
    pub(crate) fn member_epoch(&self, group: &str, epoch: u64) -> Option<&MemberEpoch> {
        self.member_epochs.get(&(group.to_string(), epoch))
    }

    /// The trigger a member's removal rotation of `g` cites (#3609): the seq
    /// of the earliest link at which someone who could hold `g`'s current
    /// epoch stopped being listed in the group, or `None` when nobody did. The
    /// verifier accepts any of the window's departures; the clients cite this
    /// one, so every device signs the same link.
    pub fn removal_trigger(&self, g: &GroupState) -> Option<u64> {
        self.windows
            .get(&g.group)
            .and_then(|w| w.departures.values().min().copied())
    }

    /// Whether `g`'s current epoch is memberless: the chain placed nobody in
    /// the group at the epoch's own link, so no member could be granted it
    /// there (#2961 ruling on empty groups). Nothing is sealed to such an
    /// epoch — [`crate::hub_context::HubContext::current_recipient`] refuses
    /// the header (`epoch_memberless`) — and once the chain gives the group a
    /// member it is rotation pending ([`Self::first_members`]). Computed from
    /// the chain alone, as [`Self::departed`] is, so the server and every
    /// client agree on it.
    pub fn memberless(&self, g: &GroupState) -> bool {
        self.windows.get(&g.group).is_some_and(|w| w.memberless)
    }

    /// The members a memberless epoch ([`Self::memberless`]) has been given
    /// since its link: while this is not empty the group is rotation pending,
    /// and the rotation that follows is what grants them. Empty for an epoch
    /// made while the group had members — a member who joins one is granted it
    /// on purpose, for the history their role reads.
    pub fn first_members(&self, g: &GroupState) -> Vec<String> {
        if self.memberless(g) {
            g.members.clone()
        } else {
            Vec::new()
        }
    }

    /// Whether anyone can sign `g`'s next epoch: not for the user group of
    /// someone who holds no role, nor for a revoked connector's group
    /// (`apply_group_epoch` refuses both).
    pub fn can_rotate(&self, g: &GroupState) -> bool {
        match g.kind.as_str() {
            "user" => self.holds_role(&g.subject),
            "connector" => self
                .state
                .connectors
                .iter()
                .any(|c| c.connector == g.subject),
            _ => true,
        }
    }

    /// The member's chain-derived permissions (empty for a non-member).
    pub fn permissions_of(&self, user: &str) -> Vec<String> {
        self.state
            .members
            .iter()
            .find(|m| m.user == user)
            .map(|m| m.permissions.clone())
            .unwrap_or_default()
    }

    /// Whether `user` holds any hub permission in this state — what makes a
    /// user's signature count as a member's (a thread-key generation's
    /// `signerUser`, §2.7).
    ///
    /// A user holds permissions only through a role grant they still hold: a
    /// revoked user holds none, whoever they are. What a grant confers is its
    /// defined bundles' permissions. Before the first `policy {kind: bundle}`
    /// link no bundle is defined yet, so the founder's genesis grant confers
    /// every permission (the bootstrap, [`HubState::bootstrap`]). That is
    /// bounded by the founding epoch: `bootstrap` is set only by the genesis
    /// and cleared for good by the first bundle policy, and no role can be
    /// granted or revoked before then (a role link names a defined bundle). It
    /// never outlives the founder's own role grant.
    pub fn holds_permissions(&self, user: &str) -> bool {
        self.state.holds_permissions(user)
    }

    /// Whether `user` may manage groups (sign purpose `group_epoch` links and
    /// grants) per this state: the founder during the bootstrap, or a holder of
    /// role management.
    pub fn may_manage_groups(&self, user: &str) -> bool {
        (self.state.bootstrap == 1 && self.state.founder == user)
            || self
                .permissions_of(user)
                .iter()
                .any(|p| p == role_management_permission())
    }
}

/// Refuse a served chain that does not contain the trusted anchor: a different
/// hash at the anchor's seq, or a chain shorter than it (§5.7). This is the
/// fork alert — the device must stop sealing in this hub.
fn check_anchor(links: &[HubChainLink], anchor: &ChainHead) -> Result<(), CryptoError> {
    if anchor.seq == 0 {
        return Err(rej("chain_fork", "an anchor names a seq of at least 1"));
    }
    let idx = usize::try_from(anchor.seq - 1).unwrap_or(usize::MAX);
    match links.get(idx) {
        None => Err(rej(
            "chain_fork",
            format!(
                "the served chain ends before the trusted head at seq {}",
                anchor.seq
            ),
        )),
        Some(l) if l.seq == anchor.seq && crate::ct_hex_eq(&l.entry_hash, &anchor.hash) => Ok(()),
        Some(_) => Err(rej(
            "chain_fork",
            format!(
                "the served chain has a different link at the trusted seq {}",
                anchor.seq
            ),
        )),
    }
}

/// Verify a hub chain from genesis (§5.4), against `input.anchor` if given.
pub fn verify_hub_chain(input: &HubChainInput) -> Result<HubChainVerified, CryptoError> {
    verify_hub_chain_under(input, &RULES)
}

/// [`verify_hub_chain`] against a given catalogue table. Production always
/// passes [`RULES`]; the catalogue-growth tests pass a grown table, to replay
/// one chain under the catalogue before and after it grows.
pub(crate) fn verify_hub_chain_under(
    input: &HubChainInput,
    rules: &'static Rules,
) -> Result<HubChainVerified, CryptoError> {
    if let Some(anchor) = &input.anchor {
        check_anchor(&input.links, anchor)?;
    }
    // The chain being verified is its own recovery evidence: put it in the
    // context (refusing a second copy of it in `hub_chains`) as anchored.
    let mut hub_chains = input.hub_chains.clone();
    hub_chains.push(input.links.clone());
    let mut ctx = Context::new(&input.user_chains, &hub_chains, &input.hub_anchors)?;
    ctx.rules = rules;
    if let Some(first) = input.links.first() {
        ctx.anchored.insert(first.hub.clone());
    }
    let mut alerts = Vec::new();
    let st = replay(&input.links, &ctx, &mut alerts)?;
    let state_hash = st.state_hash()?;
    Ok(HubChainVerified {
        hub: st.hub.clone(),
        head: st
            .head
            .clone()
            .ok_or_else(|| rej("chain_profile", "a replayed chain has no head"))?,
        state: st.view(),
        state_hash,
        alerts,
        epochs: st.epochs.values().cloned().collect(),
        device_removals: st.device_removals,
        member_epochs: st.member_epochs,
        reports: st.reports,
        windows: st.windows,
    })
}

/// A served chain that lost links this device holds (§5.7 "Server behind"):
/// what [`verify_hub_behind`] asks about. `links` is the chain the server
/// serves; `held` is this device's own record of the chain it last verified
/// (from genesis), never anything the server supplied for this question.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HubChainBehindInput {
    pub links: Vec<HubChainLink>,
    pub held: Vec<HubChainLink>,
    #[serde(default, deserialize_with = "user_chains_any_shape")]
    pub user_chains: Vec<Vec<SigchainLink>>,
    #[serde(default)]
    pub hub_chains: Vec<Vec<HubChainLink>>,
    /// This device's trusted anchor. Required: with no anchor there is nothing
    /// a served chain could be behind.
    pub anchor: ChainHead,
    #[serde(default)]
    pub hub_anchors: Vec<HubAnchor>,
}

/// The server is behind this device: its chain is a strict prefix of the
/// chain this device holds — a restore from a backup, not a rewrite.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubChainBehind {
    /// The head the server serves.
    pub served_head: ChainHead,
    /// The held links above `served_head`, in order: what the server lost,
    /// for this device to re-submit. Each extends the one before it, the
    /// first extends `served_head`.
    pub resubmit: Vec<HubChainLink>,
    /// The held chain, verified from genesis against the anchor — what this
    /// device still trusts. Not the served chain's state.
    pub verified: HubChainVerified,
}

/// Decide whether a served chain that does not contain the trusted anchor is
/// merely BEHIND this device (§5.7): a server restored from a backup serves a
/// strict prefix of the chain every client verified, and that is recoverable
/// by re-submitting the lost links. Everything else stays a fork — and that
/// boundary is the safety property: a restore is recoverable, a rewrite is not.
///
/// The served chain is behind only when ALL of these hold:
/// - it is non-empty and ends below the anchor (a chain that reaches the
///   anchor's seq either contains it — no question — or holds a different
///   link there, a fork);
/// - `held` contains the anchor, and is longer than the served chain;
/// - every served link is IDENTICAL to the held link at its position — one
///   different link at any seq, anchored or not, is a fork;
/// - `held`, verified from genesis against the anchor with the supplied user
///   chains, is a valid chain.
///
/// Anything else is `chain_fork`. Any refusal of `held` itself carries the
/// crate's own code (an unauthorised link, a bad signature): this device will
/// not re-submit, or trust, a chain it cannot verify.
pub fn verify_hub_behind(input: &HubChainBehindInput) -> Result<HubChainBehind, CryptoError> {
    let served = &input.links;
    let Some(served_last) = served.last() else {
        return Err(rej(
            "chain_fork",
            "the server serves no chain, so it cannot be behind this device",
        ));
    };
    if served_last.seq >= input.anchor.seq || served.len() as u64 >= input.anchor.seq {
        return Err(rej(
            "chain_fork",
            format!(
                "the served chain reaches the trusted seq {} without containing the trusted head",
                input.anchor.seq
            ),
        ));
    }
    // The held chain must reach the anchor: it is what this device verified.
    // A held record that does not is not evidence of anything.
    check_anchor(&input.held, &input.anchor).map_err(|_| {
        rej(
            "chain_fork",
            format!(
                "this device holds no verified links reaching its trusted seq {}",
                input.anchor.seq
            ),
        )
    })?;
    if input.held.len() <= served.len() {
        return Err(rej(
            "chain_fork",
            "the served chain is not shorter than the chain this device holds",
        ));
    }
    for (i, (s, h)) in served.iter().zip(&input.held).enumerate() {
        if s != h {
            return Err(rej(
                "chain_fork",
                format!(
                    "the served chain has a different link at seq {} than the chain this device verified",
                    i + 1
                ),
            ));
        }
    }
    let verified = verify_hub_chain(&HubChainInput {
        links: input.held.clone(),
        user_chains: input.user_chains.clone(),
        hub_chains: input.hub_chains.clone(),
        anchor: Some(input.anchor.clone()),
        hub_anchors: input.hub_anchors.clone(),
    })?;
    Ok(HubChainBehind {
        served_head: ChainHead {
            seq: served_last.seq,
            hash: served_last.entry_hash.clone(),
        },
        resubmit: input.held[served.len()..].to_vec(),
        verified,
    })
}

/// The chain-derived state after `links` (§5.4) — [`verify_hub_chain`]
/// without an anchor, returning the state only.
pub fn state_after(
    links: &[HubChainLink],
    user_chains: &[Vec<SigchainLink>],
) -> Result<HubState, CryptoError> {
    let own = [links.to_vec()];
    let mut ctx = Context::new(user_chains, &own, &[])?;
    if let Some(first) = links.first() {
        ctx.anchored.insert(first.hub.clone());
    }
    Ok(replay(links, &ctx, &mut Vec::new())?.view())
}

/// `user`'s whole user chain from `user_chains`, verified with `hub_links` (an
/// already-verified hub chain, so anchored) as recovery evidence. What a grant
/// verifier asks for a recipient's or granter's devices (§2.8 checks 1 and 3).
pub fn verify_user_in_context(
    user: &str,
    user_chains: &[Vec<SigchainLink>],
    hub_links: &[HubChainLink],
) -> Result<SigchainVerifiedState, CryptoError> {
    let own = [hub_links.to_vec()];
    let mut ctx = Context::new(user_chains, &own, &[])?;
    if let Some(first) = hub_links.first() {
        ctx.anchored.insert(first.hub.clone());
    }
    ctx.user_state(user)
}

/// `user`'s user chain from `user_chains` at exactly `head` (a prefix of the
/// supplied chain, ending in that hash), verified like
/// [`verify_user_in_context`]. What a verifier asks when it judges a signer at
/// the point it signed (§2.7, §2.8 check 3).
pub fn verify_user_at_in_context(
    user: &str,
    head: &ChainHead,
    user_chains: &[Vec<SigchainLink>],
    hub_links: &[HubChainLink],
) -> Result<SigchainVerifiedState, CryptoError> {
    let own = [hub_links.to_vec()];
    let mut ctx = Context::new(user_chains, &own, &[])?;
    if let Some(first) = hub_links.first() {
        ctx.anchored.insert(first.hub.clone());
    }
    ctx.user_state_at(user, head)
}

/// Verify `links` as a user sigchain, deciding each `recovery_device_add` with
/// the hub chains (and holders' user chains) supplied (§5.8).
pub fn verify_sigchain_in_context(
    links: &[SigchainLink],
    user_chains: &[Vec<SigchainLink>],
    hub_chains: &[Vec<HubChainLink>],
    hub_anchors: &[HubAnchor],
) -> Result<SigchainVerifiedState, CryptoError> {
    let ctx = Context::new(user_chains, hub_chains, hub_anchors)?;
    verify_sigchain_with(links, &ctx)
}

/// The head of its own user chain a device persisted after it last verified
/// that chain (`{userPubkey, seq, hash}`; docs/protocol/crypto/hmac-and-device-keys.md,
/// "The verified head"). The device's own record, never the server's: every
/// PUK operation is bound to it (#4042).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeldUserHead {
    pub user_pubkey: String,
    pub seq: u64,
    pub hash: String,
}

/// A PUK operation's request: the user chain as served (the `verifySigchain`
/// request) and `heldHead`, the head this device persisted for its own chain.
/// `heldHead` is required: no PUK operation runs on a served chain alone.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PukChainReq {
    #[serde(deserialize_with = "user_chain_any_shape")]
    links: Vec<SigchainLink>,
    #[serde(default, deserialize_with = "user_chains_any_shape")]
    user_chains: Vec<Vec<SigchainLink>>,
    #[serde(default)]
    hub_chains: Vec<Vec<HubChainLink>>,
    #[serde(default)]
    hub_anchors: Vec<HubAnchor>,
    held_head: HeldUserHead,
}

fn head_not_extended(detail: String) -> CryptoError {
    CryptoError::SigchainRejected {
        code: "puk_head_not_extended",
        detail,
    }
}

/// Refuse a verified user chain that is not `held` or a strict extension of
/// it (the #3729 rollback rule): it must be the same user's chain, and its
/// link at `held.seq` must be the held head. `links` is hash-chained and
/// verified, so that one link fixes every link below it. A served chain cut
/// short before a `device_remove` still verifies; this is what stops a PUK
/// operation on it from reaching the removed device again (#4042).
fn extends_held_head(
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
    held: &HeldUserHead,
) -> Result<(), CryptoError> {
    if !verified.user_pubkey.eq_ignore_ascii_case(&held.user_pubkey) {
        return Err(head_not_extended(format!(
            "the served chain is user {}'s, and the head this device holds is user {}'s",
            verified.user_pubkey, held.user_pubkey
        )));
    }
    let at = held
        .seq
        .checked_sub(1)
        .and_then(|i| usize::try_from(i).ok())
        .and_then(|i| links.get(i));
    match at {
        Some(link) if link.seq == held.seq && crate::ct_hex_eq(&link.entry_hash, &held.hash) => {
            Ok(())
        }
        Some(_) => Err(head_not_extended(format!(
            "the served chain has another link at seq {} than the head this device verified",
            held.seq
        ))),
        None => Err(head_not_extended(format!(
            "the served chain ends at seq {}, before the head this device verified at seq {}",
            verified.head_seq, held.seq
        ))),
    }
}

/// The user chain in a PUK operation's `request`, verified in its hubs'
/// context and checked against the device's held head ([`extends_held_head`]).
fn verified_puk_chain(
    request: Value,
) -> Result<(Vec<SigchainLink>, SigchainVerifiedState), CryptoError> {
    let r: PukChainReq = parse(request, "pukAddresses")?;
    let verified =
        verify_sigchain_in_context(&r.links, &r.user_chains, &r.hub_chains, &r.hub_anchors)?;
    extends_held_head(&r.links, &verified, &r.held_head)?;
    Ok((r.links, verified))
}

/// This device's PUK address in its user's chain, verified from `request`
/// (the `pukAddresses` request: `{links, userChains, hubChains, hubAnchors,
/// heldHead}`; the served chain must extend `heldHead`, see
/// [`extends_held_head`]): the active device whose Ed25519 key is
/// `device_pubkey`, named with the X25519 key `x25519_pubkey` this device
/// holds. Every host's stateful PUK create and open resolves its address here,
/// so a device restored under a new local ID still seals and opens at the ID
/// its chain names (#4036).
pub fn own_puk_address_in(
    request: Value,
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<crate::puk::PukAddress, CryptoError> {
    let (links, verified) = verified_puk_chain(request)?;
    crate::puk::own_puk_address_of(&links, &verified, device_pubkey, x25519_pubkey)
}

/// The PUK envelope this device (`device_pubkey`, holding `x25519_pubkey`) is
/// owed under the current claim of its user's chain, verified from `request`
/// (the `pukAddresses` request; the served chain must extend `heldHead`, see
/// [`extends_held_head`]), or `None` when it is owed none
/// ([`crate::puk::owed_puk_envelope_of`]). A host fetches the envelope stored
/// at the answer's `deviceId` and checks it with [`check_puk_envelope_in`].
pub fn owed_puk_envelope_in(
    request: Value,
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<Option<crate::puk::OwedPukEnvelope>, CryptoError> {
    let (links, verified) = verified_puk_chain(request)?;
    crate::puk::owed_puk_envelope_of(&links, &verified, device_pubkey, x25519_pubkey)
}

/// The device's own check of the PUK envelope it is served (#4086), against
/// its user's chain verified from `request` (as [`owed_puk_envelope_in`]):
/// `served` must open with the device's key to the keys the chain's current
/// `puk_epoch` claims, or it is refused by name (`puk_envelope_mismatch`; see
/// [`crate::puk::check_puk_envelope_of`]). Stateless, so a device restored
/// from a backup, or restarted between its claim and the check, runs it the
/// same as the device that sealed the envelope.
///
/// `encryption_seed` never crosses a host boundary: the desktop shell passes
/// the one its Rust `CryptoState` holds and mobile the one its crate session
/// holds.
pub fn check_puk_envelope_in(
    encryption_seed: &[u8; 32],
    request: Value,
    device_pubkey: &str,
    x25519_pubkey: &str,
    served: Option<&crate::puk::ServedPukEnvelope>,
) -> Result<Option<crate::puk::OwedPukEnvelope>, CryptoError> {
    let (links, verified) = verified_puk_chain(request)?;
    crate::puk::check_puk_envelope_of(
        encryption_seed,
        &links,
        &verified,
        device_pubkey,
        x25519_pubkey,
        served,
    )
}

/// The verified chain and the PUK address of every active device in it, from
/// `request` (the `pukAddresses` request; see [`crate::puk::puk_addresses_of`]
/// for what is refused, and [`extends_held_head`]).
fn puk_addresses_in(
    request: Value,
) -> Result<(SigchainVerifiedState, Vec<crate::puk::PukAddress>), CryptoError> {
    let (links, verified) = verified_puk_chain(request)?;
    let addresses = crate::puk::puk_addresses_of(&links, &verified)?;
    Ok((verified, addresses))
}

/// Rotate the PUK from `old_seed` (generation `old_gen`) to every active device
/// of the user chain in `request` (the `pukAddresses` request), at the address
/// that chain names for each. The recipients are the crate's, never the
/// host's: a device the chain removed, or never authorised, is not a
/// recipient whatever the host believes, and a device the chain names without
/// an address, or two under one ID, refuses the rotation by name (#4036). The
/// served chain must extend the head the device holds ([`extends_held_head`]),
/// so a chain cut short before a `device_remove` is refused, not sealed to
/// (#4042).
///
/// The rotating device (`device_pubkey`, holding `x25519_pubkey`) must be an
/// active device of that chain with its own address, as create and open
/// require ([`crate::puk::own_puk_address_of`]): a host cannot rotate this
/// user's PUK to the devices of a chain that is not this device's user's.
///
/// `old_seed` never crosses a host boundary: the desktop shell passes the seed
/// its Rust `CryptoState` holds, and mobile the seed its crate session holds
/// (#4041). No binding takes it from Swift, Kotlin or the webview.
pub fn rotate_puk_in(
    old_seed: &[u8; 32],
    old_gen: u32,
    request: Value,
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<crate::puk::RotatePukResult, CryptoError> {
    let (links, verified) = verified_puk_chain(request)?;
    crate::puk::own_puk_address_of(&links, &verified, device_pubkey, x25519_pubkey)?;
    let recipients = crate::puk::puk_addresses_of(&links, &verified)?;
    crate::puk::rotate_puk(old_seed, old_gen, &recipients)
}

// ── Recovery approvals (D14, §5.8) ──

/// The approval a share holder signs for one recovery: the new device's keys,
/// the session and the hub head it saw.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnsignedRecoveryApproval {
    pub hub: String,
    pub hub_head: ChainHead,
    pub subject_user: String,
    pub new_signing_pk: String,
    pub new_encryption_pk: String,
    pub session: String,
    pub holder_user: String,
}

fn approval_value(a: &UnsignedRecoveryApproval, holder_device: &str) -> Result<Value, CryptoError> {
    let mut v = serde_json::to_value(a)?;
    v["type"] = Value::String("recovery_approval".into());
    v["holderDevice"] = Value::String(holder_device.to_string());
    Ok(v)
}

/// The bytes a holder device signs for an approval:
/// `utf8(L_RECOVERY_APPROVAL) ‖ 0x00 ‖ H(utf8(canonical(approval without sig)))`.
pub fn recovery_approval_signing_message(
    approval: &UnsignedRecoveryApproval,
    holder_device_hex: &str,
) -> Result<Vec<u8>, CryptoError> {
    let canon = canonical(&approval_value(approval, holder_device_hex)?, false)?;
    Ok(labelled(
        LABEL_RECOVERY_APPROVAL,
        &Sha256::digest(canon.as_bytes()),
    ))
}

/// Sign a recovery approval with this holder device. Returns the approval
/// object as it travels inside `recovery_device_add.approvals`.
pub fn sign_recovery_approval(
    secrets: &DeviceSecrets,
    approval: &UnsignedRecoveryApproval,
) -> Result<Value, CryptoError> {
    let device = hex::encode(secrets.signing_pubkey().to_bytes());
    let msg = recovery_approval_signing_message(approval, &device)?;
    let sig = hex::encode(secrets.signing_key().sign(&msg).to_bytes());
    let mut v = approval_value(approval, &device)?;
    v["sig"] = Value::String(sig);
    Ok(v)
}

/// Parse and check one approval's signature; return its fields.
fn open_approval(v: &Value) -> Result<(UnsignedRecoveryApproval, String), CryptoError> {
    let mut obj = v
        .as_object()
        .cloned()
        .ok_or_else(|| rej("recovery_approval_mismatch", "an approval is not an object"))?;
    if obj.get("type").and_then(Value::as_str) != Some("recovery_approval") {
        return Err(rej(
            "recovery_approval_mismatch",
            "an approval has type recovery_approval",
        ));
    }
    let sig = obj
        .remove("sig")
        .and_then(|s| s.as_str().map(str::to_string))
        .ok_or_else(|| rej("recovery_bad_signature", "an approval has no sig"))?;
    let device = obj
        .remove("holderDevice")
        .and_then(|s| s.as_str().map(str::to_string))
        .ok_or_else(|| {
            rej(
                "recovery_approval_mismatch",
                "an approval has no holderDevice",
            )
        })?;
    obj.remove("type");
    let a: UnsignedRecoveryApproval = serde_json::from_value(Value::Object(obj))
        .map_err(|e| rej("recovery_approval_mismatch", format!("approval: {e}")))?;
    let msg = recovery_approval_signing_message(&a, &device)?;
    verify_sig(
        &device,
        &msg,
        &sig,
        "recovery_bad_signature",
        "holderDevice",
    )?;
    Ok((a, device))
}

impl RecoveryVerifier for Context<'_> {
    fn verify_recovery(
        &self,
        user: &str,
        link: &SigchainLink,
        payload: &Value,
    ) -> Result<(), CryptoError> {
        let p = Body {
            obj: payload
                .as_object()
                .ok_or_else(|| rej("recovery_unverifiable", "payload is not an object"))?,
            ty: "recovery_device_add",
        };
        p.only(&[
            "devicePubkey",
            "encryptionPubkey",
            "format",
            "hub",
            "hubHead",
            "session",
            "approvals",
            "emergency",
        ])?;
        let device = p.str("devicePubkey")?;
        let enc = p.str("encryptionPubkey")?;
        let hub = p.str("hub")?;
        let session = p.str("session")?;
        let hub_head: ChainHead =
            serde_json::from_value(p.obj.get("hubHead").cloned().unwrap_or(Value::Null))
                .map_err(|_| rej("recovery_unverifiable", "hubHead is {seq, hash}"))?;
        if !self.anchored.contains(hub) {
            return Err(rej(
                "recovery_unverifiable",
                format!(
                    "recovery at seq {} names hub {hub}, for which no trusted anchor is held",
                    link.seq
                ),
            ));
        }
        let hub_links = self.hubs.get(hub).copied().ok_or_else(|| {
            rej(
                "recovery_unverifiable",
                format!(
                    "recovery at seq {} names hub {hub}, whose chain was not supplied",
                    link.seq
                ),
            )
        })?;
        let n = usize::try_from(hub_head.seq).unwrap_or(usize::MAX);
        if hub_head.seq == 0 || n > hub_links.len() {
            return Err(rej(
                "recovery_hub_head",
                format!("hub {hub} has no link at seq {}", hub_head.seq),
            ));
        }
        let deeper = self.deeper()?;
        let hub_state = replay(&hub_links[..n], &deeper, &mut Vec::new())?;
        if !hub_state
            .head
            .as_ref()
            .is_some_and(|h| crate::ct_hex_eq(&h.hash, &hub_head.hash))
        {
            return Err(rej(
                "recovery_hub_head",
                format!("hub {hub} has a different link at seq {}", hub_head.seq),
            ));
        }
        if !hub_state.is_member(user) {
            return Err(rej(
                "recovery_not_member",
                format!(
                    "{user} is not a member of hub {hub} at seq {}",
                    hub_head.seq
                ),
            ));
        }
        let group = hub_state.recovery_group.clone().ok_or_else(|| {
            rej(
                "recovery_no_group",
                format!("hub {hub} has no recovery group at seq {}", hub_head.seq),
            )
        })?;

        let expect = |a: &UnsignedRecoveryApproval| -> Result<(), CryptoError> {
            if a.hub != hub
                || a.hub_head != hub_head
                || a.subject_user != user
                || a.new_signing_pk != device
                || a.new_encryption_pk != enc
                || a.session != session
            {
                return Err(rej(
                    "recovery_approval_mismatch",
                    "an approval is over a different hub head, user, device keys or session",
                ));
            }
            Ok(())
        };
        let holder_device_active = |holder: &str, device: &str| -> Result<(), CryptoError> {
            let state = deeper.user_state(holder)?;
            if state
                .active_device_pubkeys
                .iter()
                .any(|d| crate::ct_hex_eq(d, device))
            {
                Ok(())
            } else {
                Err(rej(
                    "recovery_holder_device",
                    format!("approval device is not active in holder {holder}'s chain"),
                ))
            }
        };

        let approvals = p
            .obj
            .get("approvals")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                rej(
                    "recovery_threshold",
                    "recovery_device_add carries approvals",
                )
            })?;
        let mut last: Option<String> = None;
        for v in approvals {
            let (a, holder_device) = open_approval(v)?;
            if last.as_deref().is_some_and(|l| l >= a.holder_user.as_str()) {
                return Err(rej(
                    "recovery_duplicate_holder",
                    "approvals are sorted by holderUser, one per holder",
                ));
            }
            expect(&a)?;
            if !group.holders.iter().any(|h| h == &a.holder_user) {
                return Err(rej(
                    "recovery_not_holder",
                    format!(
                        "{} is not a recovery holder at hub seq {}",
                        a.holder_user, hub_head.seq
                    ),
                ));
            }
            holder_device_active(&a.holder_user, &holder_device)?;
            last = Some(a.holder_user);
        }
        if (approvals.len() as u64) < group.threshold {
            return Err(rej(
                "recovery_threshold",
                format!(
                    "{} approvals, below the threshold of {}",
                    approvals.len(),
                    group.threshold
                ),
            ));
        }
        if let Some(e) = p.obj.get("emergency") {
            let (a, approver_device) = open_approval(e)?;
            expect(&a)?;
            let admin = hub_state
                .rules
                .purpose_permissions("admin")
                .map(<[String]>::to_vec)
                .unwrap_or_default();
            if !hub_state.is_member(&a.holder_user) || !hub_state.has_all(&a.holder_user, &admin) {
                return Err(rej(
                    "recovery_emergency_unauthorised",
                    "the emergency approval is signed by an admins-group member",
                ));
            }
            holder_device_active(&a.holder_user, &approver_device)?;
        }
        Ok(())
    }
}

// ── Invite records (#3142, §5.7) ──

/// The permission an inviter must hold in the chain at the invite's anchor.
/// (Not a role-management or reader-purpose permission, so it needs no entry
/// in the shared vocabulary.)
const INVITE_PERMISSION: &str = "invites:create";

/// What an inviter's device signs when it creates an invite: the code (the
/// crate hashes it), the bundles the redeemer is to receive, the inviter's
/// verified head of the hub chain (the anchor), and the inviter's own user
/// chain head, so a verifier can check the signing device was theirs then.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HubInviteIntent {
    pub hub: String,
    pub code: String,
    pub bundles: Vec<String>,
    pub anchor: ChainHead,
    pub inviter: String,
    pub inviter_user_head: ChainHead,
}

/// The invite record as signed and as served: `{hub, inviteCodeHash, bundles,
/// anchor, inviter}` (the issue's record), plus `inviterUserHead` and
/// `inviterDevice`, which tie the signature to a device that was authorised
/// for `inviter` (the same two facts a hub link carries).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignedHubInvite {
    pub hub: String,
    pub invite_code_hash: String,
    pub bundles: Vec<String>,
    pub anchor: ChainHead,
    pub inviter: String,
    pub inviter_user_head: ChainHead,
    pub inviter_device: String,
    pub sig: String,
}

/// `H(lp(utf8(L_HUB_INVITE_SIG)) ‖ lp(utf8(code)))`: the hash of an invite code
/// the record names. The code is a bearer token, so only its hash is signed.
pub fn invite_code_hash(code: &str) -> Result<String, CryptoError> {
    if code.is_empty() {
        return Err(rej("invite_code", "an invite code is empty"));
    }
    let mut buf = Vec::new();
    put_lp(&mut buf, LABEL_HUB_INVITE_SIG.as_bytes())?;
    put_lp(&mut buf, code.as_bytes())?;
    Ok(sha256_hex(&buf))
}

/// The record a device signs, without `sig`: type-tagged, bundles a sorted set.
fn invite_value(
    intent: &HubInviteIntent,
    inviter_device: &str,
) -> Result<(Value, Vec<String>), CryptoError> {
    let bundles = sorted_set(&intent.bundles);
    if bundles.is_empty() {
        return Err(rej("invite_bundles", "an invite names at least one bundle"));
    }
    for b in &bundles {
        slug_id(b, "bundle")?;
    }
    user_id(&intent.inviter, "inviter")?;
    let v = serde_json::json!({
        "type": "hub_invite",
        "hub": intent.hub,
        "inviteCodeHash": invite_code_hash(&intent.code)?,
        "bundles": bundles,
        "anchor": intent.anchor,
        "inviter": intent.inviter,
        "inviterUserHead": intent.inviter_user_head,
        "inviterDevice": inviter_device,
    });
    Ok((v, bundles))
}

fn invite_message_of(record_without_sig: &Value) -> Result<Vec<u8>, CryptoError> {
    let canon = canonical(record_without_sig, false)?;
    Ok(labelled(
        LABEL_HUB_INVITE_SIG,
        &Sha256::digest(canon.as_bytes()),
    ))
}

/// The bytes `inviter_device_hex` signs for `intent`:
/// `utf8(L_HUB_INVITE_SIG) ‖ 0x00 ‖ H(utf8(canonical(record without sig)))`.
pub fn hub_invite_signing_message(
    intent: &HubInviteIntent,
    inviter_device_hex: &str,
) -> Result<Vec<u8>, CryptoError> {
    invite_message_of(&invite_value(intent, inviter_device_hex)?.0)
}

/// Sign an invite with the device whose Ed25519 key is `key`.
fn sign_invite_with_key(
    key: &SigningKey,
    intent: &HubInviteIntent,
) -> Result<SignedHubInvite, CryptoError> {
    let device = hex::encode(key.verifying_key().to_bytes());
    let (v, bundles) = invite_value(intent, &device)?;
    let sig = hex::encode(key.sign(&invite_message_of(&v)?).to_bytes());
    Ok(SignedHubInvite {
        hub: intent.hub.clone(),
        invite_code_hash: invite_code_hash(&intent.code)?,
        bundles,
        anchor: intent.anchor.clone(),
        inviter: intent.inviter.clone(),
        inviter_user_head: intent.inviter_user_head.clone(),
        inviter_device: device,
        sig,
    })
}

/// Sign an invite with this device.
pub fn sign_hub_invite(
    secrets: &DeviceSecrets,
    intent: &HubInviteIntent,
) -> Result<SignedHubInvite, CryptoError> {
    sign_invite_with_key(&secrets.signing_key(), intent)
}

fn invite_intent(json: &str) -> Result<HubInviteIntent, CryptoError> {
    serde_json::from_str(json).map_err(|e| CryptoError::InvalidFormat(format!("hub invite: {e}")))
}

/// [`sign_hub_invite`] over JSON: a [`HubInviteIntent`] in, the [`SignedHubInvite`] out.
pub fn sign_invite_json(secrets: &DeviceSecrets, intent_json: &str) -> Result<String, CryptoError> {
    Ok(serde_json::to_string(&sign_hub_invite(
        secrets,
        &invite_intent(intent_json)?,
    )?)?)
}

/// [`sign_invite_json`] for a device whose Ed25519 signing seed is held outside
/// a crate session (see [`sign_intent_with_signing_key_json`]).
pub fn sign_invite_with_signing_key_json(
    signing_key_hex: &str,
    intent_json: &str,
) -> Result<String, CryptoError> {
    let key = crate::auth::signing_key_from_hex(signing_key_hex)?;
    Ok(serde_json::to_string(&sign_invite_with_key(
        &key,
        &invite_intent(intent_json)?,
    )?)?)
}

/// What a verifier of an invite record is handed: the record, the hub chain
/// (the whole served chain; the record is checked against the state AT its
/// anchor) and the user chains of the chain's signers and of the inviter. With
/// `code`, the record must name that code's hash too (the server, at creation).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HubInviteInput {
    pub invite: SignedHubInvite,
    pub links: Vec<HubChainLink>,
    #[serde(default, deserialize_with = "user_chains_any_shape")]
    pub user_chains: Vec<Vec<SigchainLink>>,
    #[serde(default)]
    pub code: Option<String>,
    /// The trusted head this verifier already holds for the hub (§5.7): the
    /// served chain must contain it, as for [`HubChainInput::anchor`].
    #[serde(default)]
    pub anchor: Option<ChainHead>,
}

/// A verified invite record: the facts a host may act on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubInviteVerified {
    pub hub: String,
    pub inviter: String,
    pub invite_code_hash: String,
    pub bundles: Vec<String>,
    pub anchor: ChainHead,
}

/// Verify an invite record (#3142): the inviter's device signed it; that device
/// was active in the inviter's user chain at `inviterUserHead` and still is in
/// the whole chain supplied; the hub chain holds the anchor; and in the state
/// at the anchor AND at the chain's head the inviter holds `invites:create`,
/// every named bundle is defined, and the inviter holds every permission of
/// every bundle (an inviter cannot invite above themselves).
/// Nothing the server says is trusted: a record it fabricated or widened fails
/// the signature or the permission check. Residual: a server that withholds a
/// later link of the inviter's user chain hides a device removal from this
/// check; no verifier can tell a withheld link from one that never existed.
pub fn verify_hub_invite(input: &HubInviteInput) -> Result<HubInviteVerified, CryptoError> {
    let inv = &input.invite;
    let first = input
        .links
        .first()
        .ok_or_else(|| rej("chain_genesis", "a hub chain has at least its genesis"))?;
    if inv.hub != first.hub {
        return Err(rej(
            "invite_hub_mismatch",
            format!(
                "the invite names hub {}, the chain is hub {}",
                inv.hub, first.hub
            ),
        ));
    }
    if inv.bundles.is_empty() {
        return Err(rej("invite_bundles", "an invite names at least one bundle"));
    }
    user_id(&inv.inviter, "inviter")?;
    if let Some(code) = &input.code {
        if !crate::ct_hex_eq(&invite_code_hash(code)?, &inv.invite_code_hash) {
            return Err(rej(
                "invite_code_mismatch",
                "the invite does not name this code",
            ));
        }
    }
    // The signature: over the record as served, re-canonicalised (D10). A
    // bundles list that is not a sorted set fails the profile check here.
    let mut v = serde_json::to_value(inv)?;
    let obj = v
        .as_object_mut()
        .ok_or_else(|| rej("chain_profile", "a record is not an object"))?;
    let sig = obj
        .remove("sig")
        .and_then(|s| s.as_str().map(str::to_string))
        .unwrap_or_default();
    obj.insert("type".into(), Value::String("hub_invite".into()));
    verify_sig(
        &inv.inviter_device,
        &invite_message_of(&v)?,
        &sig,
        "invite_bad_signature",
        "inviterDevice",
    )?;

    // The anchor is a link of the chain served; the state at it decides.
    if let Some(trusted) = &input.anchor {
        check_anchor(&input.links, trusted)?;
    }
    check_anchor(&input.links, &inv.anchor)?;
    let hub_chains = vec![input.links.clone()];
    let ctx = {
        let mut c = Context::new(&input.user_chains, &hub_chains, &[])?;
        c.anchored.insert(first.hub.clone());
        c
    };
    let upto = usize::try_from(inv.anchor.seq).unwrap_or(usize::MAX);
    let st = replay(&input.links[..upto], &ctx, &mut Vec::new())?;

    // The signing device was the inviter's at the head the record names.
    let ustate = ctx.user_state_at(&inv.inviter, &inv.inviter_user_head)?;
    if !ustate
        .active_device_pubkeys
        .iter()
        .any(|d| crate::ct_hex_eq(d, &inv.inviter_device))
    {
        return Err(rej(
            "invite_unauthorised_inviter",
            "inviterDevice is not active in the inviter's chain at inviterUserHead",
        ));
    }

    // What the inviter held at the anchor, and — because a record is acted on
    // later, by a device that has the whole chain — still holds at its head:
    // an inviter demoted since (or whose device was removed from their user
    // chain, say because it was stolen) leaves a record nobody should sign in.
    let current = replay(&input.links, &ctx, &mut Vec::new())?;
    for (at, state) in [
        (inv.anchor.seq, &st),
        (current.head.as_ref().map_or(0, |h| h.seq), &current),
    ] {
        let founder_in_bootstrap = state.bootstrap && inv.inviter == state.founder;
        if !(state.is_member(&inv.inviter) || founder_in_bootstrap)
            || !state.has_all(&inv.inviter, &[INVITE_PERMISSION.to_string()])
        {
            return Err(rej(
                "invite_unauthorised_inviter",
                format!("the inviter did not hold {INVITE_PERMISSION} at seq {at}"),
            ));
        }
        for bundle in &inv.bundles {
            let Some(perms) = state.bundles.get(bundle) else {
                return Err(rej(
                    "invite_unknown_bundle",
                    format!("bundle {bundle} was not defined at seq {at}"),
                ));
            };
            let perms: Vec<String> = perms.iter().cloned().collect();
            if !state.has_all(&inv.inviter, &perms) {
                return Err(rej(
                    "invite_exceeds_inviter",
                    format!(
                        "the inviter did not hold every permission of bundle {bundle} at seq {at}"
                    ),
                ));
            }
        }
    }
    if !ctx
        .user_state(&inv.inviter)?
        .active_device_pubkeys
        .iter()
        .any(|d| crate::ct_hex_eq(d, &inv.inviter_device))
    {
        return Err(rej(
            "invite_device_removed",
            "inviterDevice has since been removed from the inviter's user chain",
        ));
    }
    Ok(HubInviteVerified {
        hub: inv.hub.clone(),
        inviter: inv.inviter.clone(),
        invite_code_hash: inv.invite_code_hash.clone(),
        bundles: inv.bundles.clone(),
        anchor: inv.anchor.clone(),
    })
}

// ── One JSON entry point for every host (ffi_server, Tauri, UniFFI) ──

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SigningMessageReq {
    unsigned: UnsignedHubLink,
    signer_device: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssembleReq {
    unsigned: UnsignedHubLink,
    signer_device: String,
    sig: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SigchainReq {
    #[serde(deserialize_with = "user_chain_any_shape")]
    links: Vec<SigchainLink>,
    #[serde(default, deserialize_with = "user_chains_any_shape")]
    user_chains: Vec<Vec<SigchainLink>>,
    #[serde(default)]
    hub_chains: Vec<Vec<HubChainLink>>,
    #[serde(default)]
    hub_anchors: Vec<HubAnchor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApprovalMessageReq {
    approval: UnsignedRecoveryApproval,
    holder_device: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InviteMessageReq {
    intent: HubInviteIntent,
    inviter_device: String,
}

fn parse<T: serde::de::DeserializeOwned>(v: Value, op: &str) -> Result<T, CryptoError> {
    serde_json::from_value(v).map_err(|e| CryptoError::InvalidFormat(format!("{op}: {e}")))
}

/// The stateless hub-chain operations, by name, JSON in and JSON out. Every host
/// calls this one function — the server through `ffi_hub_chain`, desktop
/// through a Tauri command, mobile through `mobile_hub_chain` — so the request
/// and answer shapes are the crate's, never a host's:
///
/// | `op` | request | answer |
/// |---|---|---|
/// | `verify` | [`HubChainInput`] | [`HubChainVerified`] |
/// | `verifyBehind` | [`HubChainBehindInput`] | [`HubChainBehind`]: a served chain that is a strict prefix of the chain this device holds (a restore); anything else is `chain_fork` |
/// | `signingMessage` | `{unsigned, signerDevice}` | `{entryHash, message}` (hex) |
/// | `assemble` | `{unsigned, signerDevice, sig}` | [`HubChainLink`] |
/// | `permsHash` | `{permissions}` | `{permsHash}` |
/// | `verifySigchain` | `{links, userChains, hubChains, hubAnchors}` | [`SigchainVerifiedState`] |
/// | `pukAddresses` | `{links, userChains, hubChains, hubAnchors, heldHead}`: `heldHead` ([`HeldUserHead`]) is the head this device persisted for its own chain, and is required | `{userPubkey, headSeq, headHash, addresses}`: the verified chain's user and head (for the same checks a `verifySigchain` caller applies), and the [`crate::puk::PukAddress`] (sigchain device ID, Ed25519 key, X25519 key) of every active device of the verified chain — the recipients of a PUK rotation, and where each device's envelope is addressed (#4036); an active device with no address (a recovered device: `recovery_device_add` names no `deviceId` or X25519 key, #4039) is refused as `puk_no_address`, never left out, and two active devices under one device ID as `puk_duplicate_device_id`. A served chain that is not `heldHead` or a strict extension of it is refused as `puk_head_not_extended` (#4042). A host rotates through [`rotate_puk_in`], which resolves these itself |
/// | `sigchainAppendBody` | `{link}`: a held user-chain link, either shape | `{body}`: the `POST /users/:pubkey/sigchain` body re-submitting it with every signed field unchanged (`sigchain::append_body`); a link whose hash or signature is not its own is refused |
/// | `approvalMessage` | `{approval, holderDevice}` | `{message}` (hex) |
/// | `inviteCodeHash` | `{code}` | `{inviteCodeHash}` |
/// | `inviteMessage` | `{intent, inviterDevice}` ([`HubInviteIntent`]) | `{message}` (hex) |
/// | `verifyInvite` | [`HubInviteInput`] | [`HubInviteVerified`] |
/// | `build` | [`LinkIntentRequest`] | [`UnsignedHubLink`] (for hosts whose key is outside a crate session) |
/// | `usersNamed` | `{links}` | `{users}`: every user whose chain a verifier of `links` needs (each signer, each recovery holder, each user a role link names), sorted |
/// | `vocabulary` | `{catalogVersion?}` | `{roleManagement, readerPurposes, catalogVersion}`: the permission ids the chain evaluates and the newest catalogue version this crate knows, so no host restates them. Given a chain's `catalogVersion`, `readerPurposes` holds only what that version knows: the purpose groups a hub at it may have |
pub fn call(op: &str, request: Value) -> Result<Value, CryptoError> {
    Ok(match op {
        "verify" => serde_json::to_value(verify_hub_chain(&parse(request, op)?)?)?,
        "verifyBehind" => serde_json::to_value(verify_hub_behind(&parse(request, op)?)?)?,
        "signingMessage" => {
            let r: SigningMessageReq = parse(request, op)?;
            let (entry_hash, msg) = hub_link_signing_message(&r.unsigned, &r.signer_device)?;
            serde_json::json!({"entryHash": entry_hash, "message": hex::encode(msg)})
        }
        "assemble" => {
            let r: AssembleReq = parse(request, op)?;
            serde_json::to_value(assemble_hub_link(&r.unsigned, &r.signer_device, &r.sig)?)?
        }
        "permsHash" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                permissions: Vec<String>,
            }
            let r: R = parse(request, op)?;
            serde_json::json!({"permsHash": bundle_perms_hash(&r.permissions)?})
        }
        "verifySigchain" => {
            let r: SigchainReq = parse(request, op)?;
            serde_json::to_value(verify_sigchain_in_context(
                &r.links,
                &r.user_chains,
                &r.hub_chains,
                &r.hub_anchors,
            )?)?
        }
        "pukAddresses" => {
            let (verified, addresses) = puk_addresses_in(request)?;
            serde_json::json!({
                "userPubkey": verified.user_pubkey,
                "headSeq": verified.head_seq,
                "headHash": verified.head_hash,
                "addresses": addresses,
            })
        }
        "build" => serde_json::to_value(build_intent(&parse(request, op)?)?)?,
        "vocabulary" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct R {
                catalog_version: Option<u64>,
            }
            let r: R = parse(request, op)?;
            let at = r.catalog_version.unwrap_or(RULES.current());
            if !(1..=RULES.current()).contains(&at) {
                return Err(rej(
                    "chain_catalog_unknown",
                    format!(
                        "this verifier knows catalogue versions 1 to {}, not {at}",
                        RULES.current()
                    ),
                ));
            }
            serde_json::json!({
                "roleManagement": ROLE_MANAGEMENT,
                "readerPurposes": RULES.purposes_at(at),
                "catalogVersion": RULES.current(),
            })
        }
        "usersNamed" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                links: Vec<Value>,
            }
            let r: R = parse(request, op)?;
            serde_json::json!({"users": users_named(&r.links)})
        }
        "sigchainAppendBody" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                link: Value,
            }
            let r: R = parse(request, op)?;
            let link =
                crate::sigchain::link_from_any_shape(r.link).map_err(CryptoError::InvalidInput)?;
            serde_json::json!({"body": crate::sigchain::append_body(&link)?})
        }
        "approvalMessage" => {
            let r: ApprovalMessageReq = parse(request, op)?;
            let msg = recovery_approval_signing_message(&r.approval, &r.holder_device)?;
            serde_json::json!({"message": hex::encode(msg)})
        }
        "inviteCodeHash" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                code: String,
            }
            let r: R = parse(request, op)?;
            serde_json::json!({"inviteCodeHash": invite_code_hash(&r.code)?})
        }
        "inviteMessage" => {
            let r: InviteMessageReq = parse(request, op)?;
            let msg = hub_invite_signing_message(&r.intent, &r.inviter_device)?;
            serde_json::json!({"message": hex::encode(msg)})
        }
        "verifyInvite" => serde_json::to_value(verify_hub_invite(&parse(request, op)?)?)?,
        other => {
            return Err(CryptoError::InvalidInput(format!(
                "unknown hub-chain op {other}"
            )))
        }
    })
}

/// [`call`] over a JSON request `{"op": …, …rest}`; the answer is JSON text.
pub fn call_json(request_json: &str) -> Result<String, CryptoError> {
    let mut v: Value = serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("hub-chain request: {e}")))?;
    let op = v
        .as_object_mut()
        .and_then(|o| o.remove("op"))
        .and_then(|o| o.as_str().map(str::to_string))
        .ok_or_else(|| CryptoError::InvalidFormat("hub-chain request has no op".into()))?;
    Ok(serde_json::to_string(&call(&op, v)?)?)
}

/// Every user whose chain a verifier of `links` needs — each signer, each
/// recovery holder, and every user a role link names (the genesis members and
/// each `role_grant` / `role_revoke` user, whose devices format-2 grants are
/// made to and checked against, §2.8 check 1) — sorted and unique. Hosts ask
/// this instead of reading link fields themselves; a malformed link names
/// nothing and is refused by `verify` on its own terms.
pub fn users_named(links: &[Value]) -> Vec<String> {
    let mut named = BTreeSet::new();
    for l in links {
        if let Some(u) = l.get("signerUser").and_then(Value::as_str) {
            named.insert(u.to_string());
        }
        let body = l.get("body");
        match body.and_then(|b| b.get("type")).and_then(Value::as_str) {
            Some("role_grant") | Some("role_revoke") => {
                if let Some(u) = body.and_then(|b| b.get("user")).and_then(Value::as_str) {
                    named.insert(u.to_string());
                }
            }
            Some("genesis") => {
                for m in body
                    .and_then(|b| b.get("members"))
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(u) = m.get("user").and_then(Value::as_str) {
                        named.insert(u.to_string());
                    }
                }
            }
            _ => {}
        }
        if body.and_then(|b| b.get("type")).and_then(Value::as_str) == Some("recovery_group") {
            if let Some(hs) = body
                .and_then(|b| b.get("holders"))
                .and_then(Value::as_array)
            {
                named.extend(hs.iter().filter_map(Value::as_str).map(str::to_string));
            }
        }
    }
    named.into_iter().collect()
}

// ── User-chain links as hosts are served them ──

fn user_chain_any_shape<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<SigchainLink>, D::Error> {
    Vec::<Value>::deserialize(d)?
        .into_iter()
        .map(|v| crate::sigchain::link_from_any_shape(v).map_err(serde::de::Error::custom))
        .collect()
}

fn user_chains_any_shape<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<Vec<SigchainLink>>, D::Error> {
    Vec::<Vec<Value>>::deserialize(d)?
        .into_iter()
        .map(|c| {
            c.into_iter()
                .map(|v| crate::sigchain::link_from_any_shape(v).map_err(serde::de::Error::custom))
                .collect()
        })
        .collect()
}

// ── Building links from intent (#3133: no client assembles a signed field) ──

/// What a client means a link to say. The crate derives every signed field
/// from it — `seq`, `prevHash`, the body, its sorted sets and `permsHash` — so
/// no host builds, parses or hashes a link (the condition the wire spec's
/// codegen amendment is accepted on).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum LinkIntent {
    /// A new hub's genesis: the signer founds it, holding `bundles` (§5.6).
    Genesis { bundles: Vec<String> },
    /// `policy {kind: bundle}` committing a bundle's permissions (D12).
    BundlePolicy {
        bundle: String,
        permissions: Vec<String>,
    },
    /// `role_grant {user, bundle}`.
    RoleGrant { user: String, bundle: String },
    /// `role_revoke {user, bundle}`.
    RoleRevoke { user: String, bundle: String },
    /// `escrow_set {format, pk}` naming the hub's escrow key, or removing it
    /// when both are absent (#2961 Model 7).
    EscrowSet {
        #[serde(default)]
        format: Option<u64>,
        #[serde(default)]
        pk: Option<String>,
    },
    /// `policy {kind: rotation, group, periodDays}` (#2961 A3, decision 4).
    RotationPolicy {
        group: String,
        #[serde(rename = "periodDays")]
        period_days: u64,
    },
    /// `policy {kind: catalog, version}` (#3648): adopt catalogue `version`.
    CatalogUpgrade { version: u64 },
}

/// A request to build and sign one link.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkIntentRequest {
    pub hub: String,
    /// The verified head the link extends; `None` only for a genesis.
    pub prev: Option<ChainHead>,
    pub signer_user: String,
    pub signer_user_head: ChainHead,
    pub intent: LinkIntent,
}

/// A link this device signed, and the head it makes — the head a client
/// advances its anchor to, so it never reads one out of a link.
#[derive(Debug, Clone, Serialize)]
pub struct SignedIntent {
    pub link: HubChainLink,
    pub head: ChainHead,
}

fn sorted_set(xs: &[String]) -> Vec<String> {
    xs.iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// The unsigned link `req` describes. Refuses a genesis that extends a head,
/// and any other link that extends none.
pub fn build_intent(req: &LinkIntentRequest) -> Result<UnsignedHubLink, CryptoError> {
    let (seq, prev_hash) = match (&req.intent, &req.prev) {
        (LinkIntent::Genesis { .. }, None) => (1, None),
        (LinkIntent::Genesis { .. }, Some(_)) => {
            return Err(rej("chain_genesis", "a genesis extends no head"))
        }
        (_, Some(p)) => (p.seq + 1, Some(p.hash.clone())),
        (_, None) => return Err(rej("chain_seq", "only a genesis extends no head")),
    };
    let body = match &req.intent {
        // A new hub is founded under the newest catalogue this crate knows.
        LinkIntent::Genesis { bundles } => serde_json::json!({
            "type": "genesis",
            "founder": req.signer_user,
            "migration": 0,
            "catalog": RULES.current(),
            "members": [{ "user": req.signer_user, "bundles": sorted_set(bundles) }],
        }),
        LinkIntent::BundlePolicy {
            bundle,
            permissions,
        } => {
            let permissions = sorted_set(permissions);
            let perms_hash = bundle_perms_hash(&permissions)?;
            serde_json::json!({
                "type": "policy",
                "kind": "bundle",
                "bundle": bundle,
                "permissions": permissions,
                "permsHash": perms_hash,
            })
        }
        LinkIntent::RoleGrant { user, bundle } => {
            serde_json::json!({ "type": "role_grant", "user": user, "bundle": bundle })
        }
        LinkIntent::RoleRevoke { user, bundle } => {
            serde_json::json!({ "type": "role_revoke", "user": user, "bundle": bundle })
        }
        LinkIntent::EscrowSet { format, pk } => match (format, pk) {
            (Some(f), Some(pk)) => {
                serde_json::json!({ "type": "escrow_set", "format": f, "pk": pk })
            }
            (None, None) => serde_json::json!({ "type": "escrow_set" }),
            _ => {
                return Err(rej(
                    "chain_invalid_body",
                    "escrow_set carries both format and pk, or neither",
                ))
            }
        },
        LinkIntent::RotationPolicy { group, period_days } => serde_json::json!({
            "type": "policy",
            "kind": "rotation",
            "group": group,
            "periodDays": period_days,
        }),
        LinkIntent::CatalogUpgrade { version } => {
            serde_json::json!({ "type": "policy", "kind": "catalog", "version": version })
        }
    };
    Ok(UnsignedHubLink {
        hub: req.hub.clone(),
        seq,
        prev_hash,
        signer_user: req.signer_user.clone(),
        signer_user_head: req.signer_user_head.clone(),
        body,
    })
}

/// Build the link `req` describes and sign it with this device (D11).
pub fn sign_intent(
    secrets: &DeviceSecrets,
    req: &LinkIntentRequest,
) -> Result<SignedIntent, CryptoError> {
    sign_intent_with_key(&secrets.signing_key(), req)
}

fn sign_intent_with_key(
    key: &SigningKey,
    req: &LinkIntentRequest,
) -> Result<SignedIntent, CryptoError> {
    let link = sign_hub_link_with_key(key, &build_intent(req)?)?;
    let head = ChainHead {
        seq: link.seq,
        hash: link.entry_hash.clone(),
    };
    Ok(SignedIntent { link, head })
}

fn intent_request(request_json: &str) -> Result<LinkIntentRequest, CryptoError> {
    serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("hub link intent: {e}")))
}

/// [`sign_intent`] over JSON: a [`LinkIntentRequest`] in, `{link, head}` out.
pub fn sign_intent_json(
    secrets: &DeviceSecrets,
    request_json: &str,
) -> Result<String, CryptoError> {
    Ok(serde_json::to_string(&sign_intent(
        secrets,
        &intent_request(request_json)?,
    )?)?)
}

/// [`sign_intent_json`] for a device whose Ed25519 signing seed is held
/// outside a crate session (`signing_key_hex`, 32 bytes of hex) — the
/// counterpart of `auth::create_auth_token_from_signing_key`. The crate still
/// builds and signs every field from the intent; only the key's custody
/// differs. Stateless: the loaded device state is untouched.
pub fn sign_intent_with_signing_key_json(
    signing_key_hex: &str,
    request_json: &str,
) -> Result<String, CryptoError> {
    let key = crate::auth::signing_key_from_hex(signing_key_hex)?;
    Ok(serde_json::to_string(&sign_intent_with_key(
        &key,
        &intent_request(request_json)?,
    )?)?)
}

/// Sign a recovery approval (JSON) with this holder device; the approval as JSON.
pub fn sign_approval_json(
    secrets: &DeviceSecrets,
    approval_json: &str,
) -> Result<String, CryptoError> {
    let a: UnsignedRecoveryApproval = serde_json::from_str(approval_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("recovery approval: {e}")))?;
    Ok(serde_json::to_string(&sign_recovery_approval(
        secrets, &a,
    )?)?)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::sigchain::{create_sigchain_link, user_init_payload};

    #[test]
    fn a_seed_held_outside_the_session_signs_the_same_link_the_session_device_does() {
        let alice = device(7);
        let chain_a = user_chain(&alice);
        let a = pk(&alice);
        let req = serde_json::json!({
            "hub": "hub-seed", "prev": null, "signerUser": a,
            "signerUserHead": head_of(&chain_a),
            "intent": {"type": "genesis", "bundles": ["b-admin"]},
        })
        .to_string();
        let by_session = sign_intent_json(&alice, &req).unwrap();
        let by_seed =
            sign_intent_with_signing_key_json(&hex::encode(alice.signing_seed), &req).unwrap();
        // Ed25519 is deterministic: one key, one intent, one link.
        assert_eq!(by_seed, by_session);
        let signed: Value = serde_json::from_str(&by_seed).unwrap();
        assert_eq!(signed["link"]["signerDevice"], serde_json::json!(a));
        let verified = call(
            "verify",
            serde_json::json!({"links": [signed["link"]], "userChains": [chain_a]}),
        )
        .unwrap();
        assert_eq!(verified["head"], signed["head"]);
        // A seed that is not 32 bytes of hex is refused, never padded or truncated.
        assert!(sign_intent_with_signing_key_json("00", &req).is_err());
        assert!(sign_intent_with_signing_key_json("zz", &req).is_err());
    }

    #[test]
    fn sign_intent_derives_every_signed_field_and_the_chain_verifies() {
        let alice = device(1);
        let chain_a = user_chain(&alice);
        let a = pk(&alice);
        let head_a = head_of(&chain_a);
        let hub = "hub-intent".to_string();
        let req = |prev: Option<ChainHead>, intent: LinkIntent| LinkIntentRequest {
            hub: hub.clone(),
            prev,
            signer_user: a.clone(),
            signer_user_head: head_a.clone(),
            intent,
        };
        let g = sign_intent(
            &alice,
            &req(
                None,
                LinkIntent::Genesis {
                    bundles: vec!["b-admin".into()],
                },
            ),
        )
        .unwrap();
        assert_eq!(
            g.head,
            ChainHead {
                seq: 1,
                hash: g.link.entry_hash.clone()
            }
        );
        let p = sign_intent(
            &alice,
            &req(
                Some(g.head.clone()),
                LinkIntent::BundlePolicy {
                    bundle: "b-admin".into(),
                    // Unsorted, duplicated: the crate sorts and dedupes the signed set.
                    permissions: vec![
                        ROLE_MANAGEMENT.into(),
                        "calls:answer".into(),
                        "calls:answer".into(),
                    ],
                },
            ),
        )
        .unwrap();
        assert_eq!(p.link.prev_hash.as_deref(), Some(g.head.hash.as_str()));
        assert_eq!(
            p.link.body["permissions"],
            serde_json::json!(["calls:answer", ROLE_MANAGEMENT])
        );
        let input = HubChainInput {
            links: vec![g.link.clone(), p.link.clone()],
            user_chains: vec![chain_a.clone()],
            hub_chains: vec![],
            anchor: None,
            hub_anchors: vec![],
        };
        let v = verify_hub_chain(&input).unwrap();
        assert_eq!(v.head, p.head);
        // A genesis extends no head; anything else must extend one.
        assert!(sign_intent(
            &alice,
            &req(
                Some(g.head.clone()),
                LinkIntent::Genesis { bundles: vec![] }
            )
        )
        .is_err());
        assert!(sign_intent(
            &alice,
            &req(
                None,
                LinkIntent::RoleGrant {
                    user: a.clone(),
                    bundle: "b-admin".into()
                }
            )
        )
        .is_err());
        // `build` over JSON names the same unsigned link the signer signed.
        let built = call(
            "build",
            serde_json::json!({
                "hub": hub, "prev": g.head, "signerUser": a, "signerUserHead": head_a,
                "intent": {"type": "roleRevoke", "user": a, "bundle": "b-admin"},
            }),
        )
        .unwrap();
        assert_eq!(
            built["body"],
            serde_json::json!({"type": "role_revoke", "user": a, "bundle": "b-admin"})
        );
        assert_eq!(built["seq"], 2);
        // The server's sigchain record shape verifies the same as the crate's.
        let l = &chain_a[0];
        let served = serde_json::json!({
            "id": l.id, "userPubkey": a, "seqNo": l.seq, "linkType": "genesis",
            "payload": serde_json::from_str::<Value>(&l.payload_json).unwrap(),
            "signature": l.signature, "prevHash": "", "hash": l.entry_hash,
            "signerDeviceId": l.signer_device_id, "signerPubkey": l.signer_pubkey,
            "timestamp": l.timestamp, "createdAt": "2026-11-28T00:00:00Z",
        });
        let verified = call(
            "verify",
            serde_json::json!({
                "links": [g.link, p.link], "userChains": [[served.clone()]],
            }),
        )
        .unwrap();
        assert_eq!(verified["head"]["seq"], 2);
        let own = call("verifySigchain", serde_json::json!({"links": [served]})).unwrap();
        assert_eq!(own["headSeq"], 1);
        let vocab = call("vocabulary", serde_json::json!({})).unwrap();
        assert_eq!(vocab["roleManagement"], ROLE_MANAGEMENT);
        assert_eq!(
            vocab["readerPurposes"]["admin"],
            serde_json::json!(["notes:read-all", "settings:manage"])
        );
        // #3949: a host asks which purposes a chain has adopted, so it never
        // tries to create a group the chain refuses.
        let known = |at: u64, purpose: &str| {
            call("vocabulary", serde_json::json!({"catalogVersion": at})).unwrap()["readerPurposes"]
                .get(purpose)
                .is_some()
        };
        assert!(!known(1, "shift-availability"));
        assert!(known(1, "shift-overrides"));
        assert!(known(2, "shift-availability"));
        assert!(!known(2, "members"), "a version-3 purpose");
        assert!(known(3, "members"));
        assert!(vocab["readerPurposes"].get("shift-availability").is_some());
        for unknown in [0, catalogue_version() + 1] {
            let err =
                call("vocabulary", serde_json::json!({"catalogVersion": unknown})).unwrap_err();
            assert_eq!(err.code(), "chain_catalog_unknown");
        }
        // `usersNamed` names each signer once.
        let named = call("usersNamed", serde_json::json!({"links": [g.link, p.link]})).unwrap();
        assert_eq!(named["users"], serde_json::json!([a]));
    }

    /// CI GUARD: the crate's permission vocabulary is the one
    /// `packages/protocol/hub-chain-permissions.json` states for the hosts.
    #[test]
    fn vocabulary_matches_protocol_json() {
        let v: Value =
            serde_json::from_str(include_str!("../../protocol/hub-chain-permissions.json"))
                .expect("hub-chain-permissions.json parses");
        assert_eq!(v["roleManagement"].as_str(), Some(ROLE_MANAGEMENT));
        let mut compatibility: Vec<String> =
            serde_json::from_value(v["v1CompatibilityPermissions"].clone())
                .expect("v1CompatibilityPermissions list");
        compatibility.sort();
        let mut expected_compatibility: Vec<String> = V1_COMPATIBILITY_PERMISSIONS
            .iter()
            .map(|p| p.to_string())
            .collect();
        expected_compatibility.sort();
        assert_eq!(compatibility, expected_compatibility);
        let json: BTreeMap<String, Vec<String>> =
            serde_json::from_value(v["readerPurposes"].clone()).expect("readerPurposes map");
        assert_eq!(
            json,
            RULES.purposes_at(RULES.current()),
            "readerPurposes drifted from the crate"
        );
        // The catalogue versions, version by version: what each introduces.
        // Version 1's permission list is the baseline catalogue, which the
        // crate does not hold (an id no later version introduces is a
        // version-1 id), so only the later versions' permissions are compared.
        let versions = v["catalogVersions"].as_array().expect("catalogVersions");
        assert_eq!(
            versions.len(),
            CATALOGUE.len(),
            "catalogVersions drifted from the crate's CATALOGUE"
        );
        for (json, ours) in versions.iter().zip(CATALOGUE) {
            assert_eq!(json["version"].as_u64(), Some(ours.version));
            let mut purposes: Vec<String> =
                serde_json::from_value(json["readerPurposes"].clone()).expect("purpose names");
            purposes.sort();
            let mut expected: Vec<String> = ours
                .reader_purposes
                .iter()
                .map(|(p, _)| p.to_string())
                .collect();
            expected.sort();
            assert_eq!(
                purposes, expected,
                "version {} reader purposes",
                ours.version
            );
            if ours.version > 1 {
                let mut perms: Vec<String> =
                    serde_json::from_value(json["permissions"].clone()).expect("permissions");
                perms.sort();
                let mut expected: Vec<String> =
                    ours.permissions.iter().map(|p| p.to_string()).collect();
                expected.sort();
                assert_eq!(perms, expected, "version {} permissions", ours.version);
            }
        }
    }

    pub(crate) fn device(seed: u8) -> DeviceSecrets {
        DeviceSecrets {
            signing_seed: [seed; 32],
            encryption_seed: [seed.wrapping_add(100); 32],
            kem_seed: [seed.wrapping_add(200); 32],
        }
    }

    pub(crate) fn pk(s: &DeviceSecrets) -> String {
        hex::encode(s.signing_pubkey().to_bytes())
    }

    pub(crate) fn user_chain(s: &DeviceSecrets) -> Vec<SigchainLink> {
        vec![create_sigchain_link(
            s,
            "g",
            "dev",
            1,
            None,
            "2026-11-28T00:00:00Z",
            &user_init_payload(s, "dev").unwrap(),
        )
        .unwrap()]
    }

    pub(crate) fn head_of(chain: &[SigchainLink]) -> ChainHead {
        let l = chain.last().unwrap();
        ChainHead {
            seq: l.seq,
            hash: l.entry_hash.clone(),
        }
    }

    pub(crate) struct Builder {
        pub hub: String,
        pub links: Vec<HubChainLink>,
    }

    impl Builder {
        pub fn new(hub: &str) -> Self {
            Builder {
                hub: hub.into(),
                links: vec![],
            }
        }

        pub fn unsigned(
            &self,
            signer: &DeviceSecrets,
            head: ChainHead,
            body: Value,
        ) -> UnsignedHubLink {
            UnsignedHubLink {
                hub: self.hub.clone(),
                seq: self.links.len() as u64 + 1,
                prev_hash: self.links.last().map(|l| l.entry_hash.clone()),
                signer_user: pk(signer),
                signer_user_head: head,
                body,
            }
        }

        pub fn push(&mut self, signer: &DeviceSecrets, head: ChainHead, body: Value) -> &mut Self {
            let u = self.unsigned(signer, head, body);
            self.links.push(sign_hub_link(signer, &u).unwrap());
            self
        }
    }

    pub(crate) fn genesis_body(founder: &str) -> Value {
        serde_json::json!({
            "type": "genesis",
            "founder": founder,
            "migration": 0,
            "members": [{"user": founder, "bundles": ["role-hub-admin"]}],
        })
    }

    pub(crate) fn current_genesis_body(founder: &str) -> Value {
        let mut body = genesis_body(founder);
        body["catalog"] = serde_json::json!(catalogue_version());
        body
    }

    pub(crate) fn bundle_body(bundle: &str, perms: &[&str]) -> Value {
        let perms: Vec<String> = perms.iter().map(|s| s.to_string()).collect();
        serde_json::json!({
            "type": "policy",
            "kind": "bundle",
            "bundle": bundle,
            "permissions": perms,
            "permsHash": bundle_perms_hash(&perms).unwrap(),
        })
    }

    pub(crate) const PRE_GROWTH_ADMIN_PERMS: &[&str] = &[
        "calls:read-history",
        "hubs:manage-members",
        "notes:read-all",
        "settings:manage",
        "shifts:manage-overrides",
    ];

    pub(crate) const ADMIN_PERMS: &[&str] = &[
        "calls:read-history",
        "hubs:manage-members",
        "notes:read-all",
        "settings:manage",
        "shifts:manage-overrides",
        "shifts:read-availability",
    ];

    fn verify(
        links: &[HubChainLink],
        users: &[Vec<SigchainLink>],
    ) -> Result<HubChainVerified, CryptoError> {
        verify_hub_chain(&HubChainInput {
            links: links.to_vec(),
            user_chains: users.to_vec(),
            hub_chains: vec![],
            anchor: None,
            hub_anchors: vec![],
        })
    }

    /// The chain is the escrow key's only source (#2961 Model 7), and the key
    /// reads every group epoch made after it: naming one takes every
    /// reader-purpose permission. Managing hub keys confers none of them.
    #[test]
    fn escrow_set_needs_every_reader_permission() {
        let founder = device(1);
        let signer = device(2);
        let (cf, cs) = (user_chain(&founder), user_chain(&signer));
        // A bundle's permissions are a sorted set on the wire.
        let readers: Vec<&str> = CATALOGUE
            .iter()
            .flat_map(|version| version.reader_purposes)
            .flat_map(|(_, perms)| perms.iter().copied())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        assert!(readers.len() > 1, "more than one reader permission to omit");
        let escrow = hex::encode(device(9).kem_pubkey());

        // `signer` holds `perms` (nothing when empty), then names an escrow key.
        let attempt = |perms: &[&str]| {
            let mut c = Builder::new("hub-1");
            c.push(&founder, head_of(&cf), current_genesis_body(&pk(&founder)))
                .push(
                    &founder,
                    head_of(&cf),
                    bundle_body("role-hub-admin", ADMIN_PERMS),
                );
            if !perms.is_empty() {
                c.push(&founder, head_of(&cf), bundle_body("role-custom", perms))
                    .push(
                        &founder,
                        head_of(&cf),
                        serde_json::json!({"type": "role_grant", "user": pk(&signer), "bundle": "role-custom"}),
                    );
            }
            c.push(
                &signer,
                head_of(&cs),
                serde_json::json!({"type": "escrow_set", "format": 2, "pk": escrow}),
            );
            verify(&c.links, &[cf.clone(), cs.clone()])
        };
        let refused = |perms: &[&str]| match attempt(perms) {
            Err(e) => assert_eq!(e.code(), "chain_unauthorised_signer", "{perms:?}"),
            Ok(_) => panic!("escrow_set accepted from a signer holding {perms:?}"),
        };

        // No role in this hub, which is what another hub's admin is here.
        refused(&[]);
        refused(&["hubs:manage-keys"]);
        for missing in &readers {
            let rest: Vec<&str> = readers.iter().copied().filter(|p| p != missing).collect();
            refused(&rest);
        }
        assert!(
            attempt(&readers).is_ok(),
            "every reader permission names the escrow key"
        );
    }

    // ── Catalogue growth (#3648) ──
    //
    // The production catalogue's version 2 adds two shift permissions and a
    // reader purpose gated by one of them (which makes it a new requirement of
    // `escrow_set`). GROWN repeats that growth so the same chain can be replayed
    // under both tables: what a chain written before the growth proves under the
    // old catalogue, it must still prove under the new one.

    const GROWN_TABLE: &[CatalogueVersion] = &[
        CatalogueVersion {
            version: 1,
            permissions: &[],
            reader_purposes: CATALOGUE[0].reader_purposes,
        },
        CatalogueVersion {
            version: 2,
            permissions: &[
                "shifts:manage",
                "shifts:read-availability",
                "shifts:future-permission",
            ],
            reader_purposes: &[("shift-availability", &["shifts:read-availability"])],
        },
    ];

    static GROWN: LazyLock<Rules> = LazyLock::new(|| Rules::from_versions(GROWN_TABLE));

    fn verify_under(
        rules: &'static Rules,
        links: &[HubChainLink],
        users: &[Vec<SigchainLink>],
    ) -> Result<HubChainVerified, CryptoError> {
        verify_hub_chain_under(
            &HubChainInput {
                links: links.to_vec(),
                user_chains: users.to_vec(),
                hub_chains: vec![],
                anchor: None,
                hub_anchors: vec![],
            },
            rules,
        )
    }

    fn catalog_body(version: u64) -> Value {
        serde_json::json!({"type": "policy", "kind": "catalog", "version": version})
    }

    fn escrow_body(seed: u8) -> Value {
        let pk = hex::encode(crate::device_keys::xwing_public_key(&[seed; 32]));
        serde_json::json!({"type": "escrow_set", "format": 2, "pk": pk})
    }

    /// Alice founds a hub before the catalogue grows: her admin bundle, a
    /// volunteer bundle granted to Bob, an escrow key, and a checkpoint.
    fn pre_growth_hub() -> (
        DeviceSecrets,
        DeviceSecrets,
        Vec<Vec<SigchainLink>>,
        Builder,
    ) {
        let (a, b) = (device(1), device(2));
        let (ca, cb) = (user_chain(&a), user_chain(&b));
        let mut c = Builder::new("hub-1");
        c.push(&a, head_of(&ca), genesis_body(&pk(&a)))
            .push(
                &a,
                head_of(&ca),
                bundle_body("role-hub-admin", PRE_GROWTH_ADMIN_PERMS),
            )
            .push(&a, head_of(&ca), bundle_body("role-volunteer", &["calls:answer"]))
            .push(
                &a,
                head_of(&ca),
                serde_json::json!({"type": "role_grant", "user": pk(&b), "bundle": "role-volunteer"}),
            )
            .push(&a, head_of(&ca), escrow_body(7));
        let users = vec![ca.clone(), cb];
        let hash = verify(&c.links, &users).unwrap().state_hash;
        c.push(
            &a,
            head_of(&ca),
            serde_json::json!({"type": "checkpoint", "state": hash}),
        );
        (a, b, users, c)
    }

    #[test]
    fn an_escrow_set_written_before_a_requirement_existed_still_verifies_after_it_is_added() {
        let (_, _, users, c) = pre_growth_hub();
        let before = verify(&c.links, &users).unwrap();
        // GROWN adds `shifts:read-availability` to escrow management. Alice's
        // escrow_set (seq 5) was written without it, and so was the
        // checkpoint over the state it made: both still verify, to the same
        // head, state and hash.
        assert!(GROWN
            .escrow_management(2)
            .contains(&"shifts:read-availability".to_string()));
        assert!(!before.state.bundles[0]
            .permissions
            .contains(&"shifts:read-availability".to_string()));
        let after = verify_under(&GROWN, &c.links, &users).unwrap();
        assert_eq!(after.head, before.head);
        assert_eq!(after.state, before.state);
        assert_eq!(after.state_hash, before.state_hash);
        assert_eq!(after.state.catalog_version, 1);
    }

    #[test]
    fn a_hub_founded_before_the_catalogue_grows_keeps_its_admin_and_its_admin_can_grant_the_new_permission_after_the_signed_upgrade(
    ) {
        let (a, b, users, mut c) = pre_growth_hub();
        let alice = pk(&a);
        let ca = &users[0];
        // After the growth, Alice is still the hub's admin: she holds the
        // admin purpose (so an admin group created now names her) and role
        // management, and every link she signs under it verifies.
        let admins_group = "0123456789abcdef0123456789abcdef";
        let epoch_pk = hex::encode(crate::device_keys::xwing_public_key(&[9; 32]));
        let escrow_hash = verify(&c.links, &users).unwrap().state.escrow.unwrap().hash;
        c.push(
            &a,
            head_of(ca),
            serde_json::json!({"type": "group_epoch", "group": admins_group, "kind": "purpose",
                "subject": "admin", "epoch": 1, "format": 2, "pk": epoch_pk, "escrow": escrow_hash,
                "reason": "create"}),
        );
        let v = verify_under(&GROWN, &c.links, &users).unwrap();
        let group = v
            .state
            .groups
            .iter()
            .find(|g| g.group == admins_group)
            .unwrap();
        assert_eq!(group.members, vec![alice.clone()]);
        // She adopts catalogue 2 by a signed link, then re-signs her bundle
        // and a shift-lead bundle with the new permissions, and grants it.
        let mut grown_admin: Vec<&str> = PRE_GROWTH_ADMIN_PERMS.to_vec();
        grown_admin.extend(["shifts:manage", "shifts:read-availability"]);
        grown_admin.sort();
        c.push(&a, head_of(ca), catalog_body(2))
            .push(&a, head_of(ca), bundle_body("role-hub-admin", &grown_admin))
            .push(&a, head_of(ca), bundle_body("role-shift-lead", &["shifts:manage"]))
            .push(
                &a,
                head_of(ca),
                serde_json::json!({"type": "role_grant", "user": pk(&b), "bundle": "role-shift-lead"}),
            );
        let v = verify_under(&GROWN, &c.links, &users).unwrap();
        assert_eq!(v.state.catalog_version, 2);
        let bundle = |id: &str| {
            v.state
                .bundles
                .iter()
                .find(|x| x.bundle == id)
                .unwrap()
                .clone()
        };
        assert_eq!(bundle("role-hub-admin").catalog_version, 2);
        assert_eq!(bundle("role-shift-lead").catalog_version, 2);
        // The bundle nobody re-signed keeps the version it was written under.
        assert_eq!(bundle("role-volunteer").catalog_version, 1);
        let bob = v.state.members.iter().find(|m| m.user == pk(&b)).unwrap();
        assert!(bob.permissions.contains(&"shifts:manage".to_string()));
        // And now the new requirement of escrow_set holds for her, so a new
        // escrow key verifies under version 2.
        c.push(&a, head_of(ca), escrow_body(8));
        verify_under(&GROWN, &c.links, &users).unwrap();
    }

    #[test]
    fn version_1_bundles_with_formerly_opaque_shift_permissions_still_verify() {
        for permission in ["shifts:manage", "shifts:read-availability"] {
            let a = device(1);
            let ca = user_chain(&a);
            let users = vec![ca.clone()];
            let mut c = Builder::new("hub-1");
            c.push(&a, head_of(&ca), genesis_body(&pk(&a))).push(
                &a,
                head_of(&ca),
                bundle_body("role-shift-lead", &["hubs:manage-members", permission]),
            );
            let v = verify(&c.links, &users).unwrap();
            assert!(v.state.bundles[0]
                .permissions
                .contains(&permission.to_string()));
            assert_eq!(v.state.bundles[0].catalog_version, 1);
        }
    }

    /// Versions are append-only: what #2961 and #3292 added (`members`, the
    /// `recovery:*` ids) is version 3. A hub at version 1 or 2 has none of it
    /// until its admin signs the upgrade, and then has all of it.
    #[test]
    fn the_members_purpose_and_recovery_permissions_arrive_with_version_3() {
        let a = device(1);
        let ca = user_chain(&a);
        let users = vec![ca.clone()];
        const RECOVERY: [&str; 4] = [
            "recovery:approve",
            "recovery:hold-share",
            "recovery:manage",
            "recovery:view",
        ];
        for founded_at in [1, 2] {
            let hub = |upgrade: bool, body: Value| {
                let mut g = genesis_body(&pk(&a));
                g["catalog"] = serde_json::json!(founded_at);
                let mut c = Builder::new("hub-1");
                c.push(&a, head_of(&ca), g).push(
                    &a,
                    head_of(&ca),
                    bundle_body("role-hub-admin", PRE_GROWTH_ADMIN_PERMS),
                );
                if upgrade {
                    c.push(&a, head_of(&ca), catalog_body(3));
                }
                c.push(&a, head_of(&ca), body);
                verify(&c.links, &users)
                    .map(|_| ())
                    .map_err(|e| e.code().to_string())
            };
            let members = || group_body(&"01".repeat(16), "members", 3);
            assert_eq!(
                hub(false, members()),
                Err("chain_purpose_after_catalog".into()),
                "founded at {founded_at}"
            );
            assert_eq!(hub(true, members()), Ok(()), "founded at {founded_at}");
            for p in RECOVERY {
                let body = || bundle_body("role-recovery", &[p]);
                assert_eq!(
                    hub(false, body()),
                    Err("chain_permission_after_catalog".into()),
                    "{p}, founded at {founded_at}"
                );
                assert_eq!(hub(true, body()), Ok(()), "{p}, founded at {founded_at}");
                // Nor may a group be made of its holders.
                assert_eq!(
                    hub(false, group_body(&"02".repeat(16), &format!("perm:{p}"), 4)),
                    Err("chain_purpose_after_catalog".into()),
                    "{p}, founded at {founded_at}"
                );
            }
        }
    }

    /// The first epoch of purpose group `group` for `subject`, in a hub with no escrow key.
    fn group_body(group: &str, subject: &str, key_seed: u8) -> Value {
        serde_json::json!({"type": "group_epoch", "group": group, "kind": "purpose",
            "subject": subject, "epoch": 1, "format": 2,
            "pk": hex::encode(crate::device_keys::xwing_public_key(&[key_seed; 32])),
            "reason": "create"})
    }

    /// One group per kind and subject: with two, `group_for` would name
    /// whichever id sorts first, so a second `admin` group could take over what
    /// is sealed to admins. Its own next epoch is no second group.
    #[test]
    fn a_second_group_with_the_same_kind_and_subject_is_refused() {
        let a = device(1);
        let ca = user_chain(&a);
        let users = vec![ca.clone()];
        let hub = |bodies: &[Value]| {
            let mut c = Builder::new("hub-1");
            c.push(&a, head_of(&ca), current_genesis_body(&pk(&a)))
                .push(&a, head_of(&ca), bundle_body("role-hub-admin", ADMIN_PERMS))
                .push(
                    &a,
                    head_of(&ca),
                    serde_json::json!({"type": "connector_enroll", "connector": "intake-1",
                        "signingPk": pk(&device(6)), "format": 2,
                        "encryptionPk": hex::encode(device(6).kem_pubkey()),
                        "manifestHash": "ab".repeat(32)}),
                );
            for body in bodies {
                c.push(&a, head_of(&ca), body.clone());
            }
            verify(&c.links, &users).map_err(|e| e.code().to_string())
        };
        let (first, second) = ("0f".repeat(16), "01".repeat(16));
        for (kind, subject) in [
            ("purpose", "admin".to_string()),
            ("purpose", "perm:conversations:claim-sms".to_string()),
            ("user", pk(&a)),
            ("connector", "intake-1".to_string()),
        ] {
            let of = |group: &str, seed: u8| {
                let mut body = group_body(group, &subject, seed);
                body["kind"] = serde_json::json!(kind);
                body
            };
            let mut next = of(&first, 5);
            next["epoch"] = serde_json::json!(2);
            next["reason"] = serde_json::json!("restore");
            let v = hub(&[of(&first, 3), next]).unwrap();
            assert_eq!(v.group_for(kind, &subject).unwrap().group, first);
            assert_eq!(
                hub(&[of(&first, 3), of(&second, 4)]).err(),
                Some("chain_group_exists".into()),
                "{kind} {subject}"
            );
        }
        // Another subject is another group.
        hub(&[
            group_body(&first, "admin", 3),
            group_body(&second, "members", 4),
        ])
        .unwrap();
    }

    // ── Member-signed removal rotation (#3609) ──

    /// Admin `a`, members `b` and `c` (each with a role, so each is in the
    /// `members` group), the group's epoch 1 at seq 6, and `a` removing `c` at
    /// seq 7: the rotation the removal calls for was withheld.
    struct Removal {
        a: DeviceSecrets,
        b: DeviceSecrets,
        c: DeviceSecrets,
        users: Vec<Vec<SigchainLink>>,
        chain: Builder,
        group: String,
    }

    const REMOVED_AT: u64 = 7;

    fn removal_hub() -> Removal {
        let (a, b, c) = (device(1), device(2), device(3));
        let users = vec![user_chain(&a), user_chain(&b), user_chain(&c)];
        let group = "0f".repeat(16);
        let mut chain = Builder::new("hub-1");
        let ha = head_of(&users[0]);
        chain
            .push(&a, ha.clone(), current_genesis_body(&pk(&a)))
            .push(&a, ha.clone(), bundle_body("role-hub-admin", ADMIN_PERMS))
            .push(&a, ha.clone(), bundle_body("role-volunteer", &["calls:answer"]))
            .push(
                &a,
                ha.clone(),
                serde_json::json!({"type": "role_grant", "user": pk(&b), "bundle": "role-volunteer"}),
            )
            .push(
                &a,
                ha.clone(),
                serde_json::json!({"type": "role_grant", "user": pk(&c), "bundle": "role-volunteer"}),
            )
            .push(&a, ha.clone(), group_body(&group, "members", 3))
            .push(
                &a,
                ha,
                serde_json::json!({"type": "role_revoke", "user": pk(&c), "bundle": "role-volunteer"}),
            );
        Removal {
            a,
            b,
            c,
            users,
            chain,
            group,
        }
    }

    impl Removal {
        fn rotation(&self, epoch: u64, reason: &str, trigger: Option<u64>, seed: u8) -> Value {
            let mut body = group_body(&self.group, "members", seed);
            body["epoch"] = serde_json::json!(epoch);
            body["reason"] = serde_json::json!(reason);
            if let Some(t) = trigger {
                body["trigger"] = serde_json::json!(t);
            }
            body
        }

        /// A builder holding `links`.
        fn chain_with(&self, links: &[HubChainLink]) -> Builder {
            let mut chain = Builder::new("hub-1");
            chain.links = links.to_vec();
            chain
        }

        /// The chain with `signer`'s link `body` appended, verified.
        fn with(&self, signer: &DeviceSecrets, body: Value) -> Result<HubChainVerified, String> {
            let mut chain = Builder::new("hub-1");
            chain.links = self.chain.links.clone();
            let user = self
                .users
                .iter()
                .find(|u| u[0].signer_pubkey == pk(signer))
                .unwrap();
            chain.push(signer, head_of(user), body);
            verify(&chain.links, &self.users).map_err(|e| e.code().to_string())
        }
    }

    #[test]
    fn a_member_signs_the_removal_rotation_the_removing_admin_withheld() {
        let h = removal_hub();
        let before = verify(&h.chain.links, &h.users).unwrap();
        let g = before.group(&h.group).unwrap();
        assert_eq!(before.rotation_reason(g), Some("removal"));
        assert_eq!(before.departed(g), vec![pk(&h.c)]);
        assert_eq!(before.removal_trigger(g), Some(REMOVED_AT));
        let after = h
            .with(&h.b, h.rotation(2, "removal", Some(REMOVED_AT), 4))
            .unwrap();
        let g = after.group(&h.group).unwrap();
        assert_eq!(g.epoch, 2);
        assert_eq!(g.reason, "removal");
        assert!(after.departed(g).is_empty(), "the rotation answers it");
        assert_eq!(after.removal_trigger(g), None);
        assert!(after.signed_as_member(&h.group, 2, &pk(&h.b)));
        assert!(!after.signed_as_member(&h.group, 2, &pk(&h.a)));
        assert!(!after.signed_as_member(&h.group, 1, &pk(&h.b)));
        // The admin's own rotation of the same removal is as before: no trigger.
        let admin = h.with(&h.a, h.rotation(2, "removal", None, 4)).unwrap();
        assert!(!admin.signed_as_member(&h.group, 2, &pk(&h.a)));
    }

    #[test]
    fn a_signature_from_outside_the_group_is_refused() {
        let h = removal_hub();
        // `c` was the removed member; the signer's membership is read at n − 1.
        assert_eq!(
            h.with(&h.c, h.rotation(2, "removal", Some(REMOVED_AT), 4))
                .err(),
            Some("chain_unauthorised_signer".into())
        );
        // A member the chain removed in a link before this one is out too.
        let mut gone = removal_hub();
        let ha = head_of(&gone.users[0]);
        gone.chain.push(
            &gone.a,
            ha,
            serde_json::json!({"type": "role_revoke", "user": pk(&gone.b), "bundle": "role-volunteer"}),
        );
        assert_eq!(
            gone.with(&gone.b, gone.rotation(2, "removal", Some(REMOVED_AT), 4))
                .err(),
            Some("chain_unauthorised_signer".into())
        );
    }

    #[test]
    fn a_trigger_is_cited_once_and_must_name_a_departure() {
        let h = removal_hub();
        // 8: `b` rotates answering the removal at 7. 9: `c` is back. 10: `c`
        // is removed again, which is a trigger of its own.
        let mut chain = h.chain_with(&h.chain.links);
        let ha = head_of(&h.users[0]);
        chain.push(
            &h.b,
            head_of(&h.users[1]),
            h.rotation(2, "removal", Some(REMOVED_AT), 4),
        );
        chain.push(
            &h.a,
            ha.clone(),
            serde_json::json!({"type": "role_grant", "user": pk(&h.c), "bundle": "role-volunteer"}),
        );
        chain.push(
            &h.a,
            ha,
            serde_json::json!({"type": "role_revoke", "user": pk(&h.c), "bundle": "role-volunteer"}),
        );
        let cite = |trigger: u64| {
            let mut next = h.chain_with(&chain.links);
            next.push(
                &h.b,
                head_of(&h.users[1]),
                h.rotation(3, "removal", Some(trigger), 5),
            );
            verify(&next.links, &h.users).map_err(|e| e.code().to_string())
        };
        assert_eq!(cite(REMOVED_AT).err(), Some("chain_trigger_reused".into()));
        assert_eq!(cite(8).err(), Some("chain_trigger_reused".into()));
        assert_eq!(
            cite(9).err(),
            Some("chain_trigger_unknown".into()),
            "a join"
        );
        assert_eq!(cite(99).err(), Some("chain_trigger_unknown".into()));
        assert!(cite(10).is_ok());
    }

    #[test]
    fn a_member_signs_nothing_but_a_removal_rotation() {
        let h = removal_hub();
        for reason in ["schedule", "restore", "device", "first_member"] {
            assert_eq!(
                h.with(&h.b, h.rotation(2, reason, Some(REMOVED_AT), 4))
                    .err(),
                Some("chain_unauthorised_signer".into()),
                "{reason}"
            );
        }
        // A rotation with no trigger is a manager's.
        assert_eq!(
            h.with(&h.b, h.rotation(2, "removal", None, 4)).err(),
            Some("chain_invalid_body".into())
        );
        // A member carries the group's index commitment in force, never a new one.
        let mut indexed = h.rotation(2, "removal", Some(REMOVED_AT), 4);
        indexed["index"] = serde_json::json!({"version": 1, "commit": "ab".repeat(32)});
        assert_eq!(
            h.with(&h.b, indexed.clone()).err(),
            Some("chain_unauthorised_signer".into())
        );
        // A role manager may, and cites no trigger.
        indexed.as_object_mut().unwrap().remove("trigger");
        assert!(h.with(&h.a, indexed).is_ok());
        // A role manager cites no trigger.
        assert_eq!(
            h.with(&h.a, h.rotation(2, "removal", Some(REMOVED_AT), 4))
                .err(),
            Some("chain_invalid_body".into())
        );
        // A member does not create a group.
        let mut create = group_body(&"01".repeat(16), "admin", 9);
        create["subject"] = serde_json::json!("admin");
        assert_eq!(
            h.with(&h.b, create).err(),
            Some("chain_unauthorised_signer".into())
        );
    }

    #[test]
    fn a_member_who_removed_a_device_signs_only_after_rotating_the_puk() {
        let (b1, b2) = (device(2), device(4));
        let user_b = pk(&b1);
        let mut cb = user_chain(&b1);
        let then = |chain: &mut Vec<SigchainLink>,
                    signer: &DeviceSecrets,
                    device_id: &str,
                    payload: Value| {
            let prev = chain.last().unwrap().clone();
            let seq = prev.seq + 1;
            chain.push(
                create_sigchain_link(
                    signer,
                    &format!("{device_id}-{seq}"),
                    device_id,
                    seq,
                    Some(prev.entry_hash),
                    "2026-11-28T00:00:00Z",
                    &payload.to_string(),
                )
                .unwrap(),
            );
        };
        let kem = hex::encode(b2.kem_pubkey());
        then(
            &mut cb,
            &b1,
            "dev",
            serde_json::json!({
                "type": "device_add",
                "deviceId": "dev-2",
                "devicePubkey": pk(&b2),
                "deviceEncryptionPubkey": hex::encode(b2.encryption_pubkey().to_bytes()),
                "encryptionPubkey": kem,
                "format": crate::sigchain::DEVICE_KEM_FORMAT,
                "pop": crate::sigchain::sign_device_pop(&b2, &user_b, &kem, crate::sigchain::DEVICE_KEM_FORMAT).unwrap(),
            }),
        );
        then(
            &mut cb,
            &b2,
            "dev-2",
            serde_json::json!({"type": "device_remove", "deviceId": "dev", "devicePubkey": pk(&b1)}),
        );
        let removed_only = cb.clone();
        then(
            &mut cb,
            &b2,
            "dev-2",
            serde_json::json!({"type": "puk_epoch", "generation": 2,
                "signPubkey": "aa".repeat(32), "dhPubkey": "bb".repeat(32)}),
        );
        let h = removal_hub();
        let run = |chain_b: &[SigchainLink]| {
            let users = vec![h.users[0].clone(), chain_b.to_vec(), h.users[2].clone()];
            let mut chain = Builder::new("hub-1");
            chain.links = h.chain.links.clone();
            let mut u = chain.unsigned(
                &b2,
                head_of(chain_b),
                h.rotation(2, "removal", Some(REMOVED_AT), 4),
            );
            u.signer_user = user_b.clone();
            chain.links.push(sign_hub_link(&b2, &u).unwrap());
            verify(&chain.links, &users).map_err(|e| e.code().to_string())
        };
        assert_eq!(
            run(&removed_only).err(),
            Some("chain_puk_not_rotated".into())
        );
        assert!(run(&cb).is_ok());
    }

    #[test]
    fn a_new_permission_reaches_a_bundle_only_through_a_signed_catalog_upgrade() {
        let (a, _, users, c) = pre_growth_hub();
        let ca = &users[0];
        // The synthetic future id keeps the generic version gate covered: the
        // two production shift ids have a narrow historical-v1 exception.
        let mut no_upgrade = Builder {
            hub: c.hub.clone(),
            links: c.links.clone(),
        };
        no_upgrade.push(
            &a,
            head_of(ca),
            bundle_body("role-shift-lead", &["shifts:future-permission"]),
        );
        assert_eq!(
            verify_under(&GROWN, &no_upgrade.links, &users)
                .unwrap_err()
                .code(),
            "chain_permission_after_catalog"
        );
        // Nor may a purpose group of a version-2 purpose be created.
        let mut no_upgrade = Builder {
            hub: c.hub.clone(),
            links: c.links.clone(),
        };
        let escrow_hash = verify(&c.links, &users).unwrap().state.escrow.unwrap().hash;
        no_upgrade.push(
            &a,
            head_of(ca),
            serde_json::json!({"type": "group_epoch", "group": "00112233445566778899aabbccddeeff",
                "kind": "purpose", "subject": "shift-availability", "epoch": 1, "format": 2,
                "pk": hex::encode(crate::device_keys::xwing_public_key(&[3; 32])),
                "escrow": escrow_hash, "reason": "create"}),
        );
        assert_eq!(
            verify_under(&GROWN, &no_upgrade.links, &users)
                .unwrap_err()
                .code(),
            "chain_purpose_after_catalog"
        );
        // After the upgrade, an escrow_set by an admin whose bundle predates
        // version 2 is refused: the requirement in force now includes the new
        // purpose's permission, and only a re-signed bundle carries it.
        let mut upgraded = Builder {
            hub: c.hub.clone(),
            links: c.links.clone(),
        };
        upgraded
            .push(&a, head_of(ca), catalog_body(2))
            .push(&a, head_of(ca), escrow_body(8));
        assert_eq!(
            verify_under(&GROWN, &upgraded.links, &users)
                .unwrap_err()
                .code(),
            "chain_unauthorised_signer"
        );
    }

    #[test]
    fn a_catalog_upgrade_from_a_non_admin_is_refused() {
        let (_, b, users, mut c) = pre_growth_hub();
        // Bob holds only the volunteer bundle: no role management.
        c.push(&b, head_of(&users[1]), catalog_body(2));
        assert_eq!(
            verify_under(&GROWN, &c.links, &users).unwrap_err().code(),
            "chain_unauthorised_signer"
        );
    }

    #[test]
    fn a_catalog_upgrade_advances_strictly_and_never_past_what_the_verifier_knows() {
        let (a, _, users, c) = pre_growth_hub();
        let ca = &users[0];
        let with = |body: Value| {
            let mut b = Builder {
                hub: c.hub.clone(),
                links: c.links.clone(),
            };
            b.push(&a, head_of(ca), body);
            b.links
        };
        assert_eq!(
            verify_under(&GROWN, &with(catalog_body(1)), &users)
                .unwrap_err()
                .code(),
            "chain_catalog_not_advancing"
        );
        assert_eq!(
            verify_under(&GROWN, &with(catalog_body(3)), &users)
                .unwrap_err()
                .code(),
            "chain_catalog_unknown"
        );
        // The production crate evaluates version 2, so the same signed upgrade
        // succeeds under the production rules too.
        let production = verify(&with(catalog_body(2)), &users).unwrap();
        assert_eq!(production.state.catalog_version, 2);
        let mut extra = catalog_body(2);
        extra["bundle"] = serde_json::json!("role-hub-admin");
        assert_eq!(
            verify_under(&GROWN, &with(extra), &users)
                .unwrap_err()
                .code(),
            "chain_invalid_body"
        );
    }

    #[test]
    fn a_genesis_pins_the_catalogue_it_founds_the_hub_under() {
        let a = device(1);
        let ca = user_chain(&a);
        let users = vec![ca.clone()];
        let genesis = |catalog: Value| {
            let mut g = genesis_body(&pk(&a));
            g["catalog"] = catalog;
            let mut c = Builder::new("hub-1");
            c.push(&a, head_of(&ca), g);
            c
        };
        // Founded under version 2: the new permissions are available at once.
        let mut c = genesis(serde_json::json!(2));
        c.push(
            &a,
            head_of(&ca),
            bundle_body("role-hub-admin", &["hubs:manage-members", "shifts:manage"]),
        );
        let v = verify_under(&GROWN, &c.links, &users).unwrap();
        assert_eq!(v.state.catalog_version, 2);
        assert_eq!(v.state.bundles[0].catalog_version, 2);
        let production = verify(&genesis(serde_json::json!(2)).links, &users).unwrap();
        assert_eq!(production.state.catalog_version, 2);
        assert_eq!(
            verify(&genesis(serde_json::json!(0)).links, &users)
                .unwrap_err()
                .code(),
            "chain_invalid_body"
        );
        // An explicit version 1 is the same chain state as none.
        let explicit = verify(&genesis(serde_json::json!(1)).links, &users).unwrap();
        assert_eq!(explicit.state.catalog_version, 1);
    }

    #[test]
    fn a_version_1_state_serialises_without_catalogue_fields() {
        // A checkpoint commits H(canonical(state)); a pre-versioning chain's
        // checkpoints must hash the same, so version 1 adds no key.
        let (_, _, users, c) = pre_growth_hub();
        let v = verify(&c.links, &users).unwrap();
        let text = serde_json::to_string(&v.state).unwrap();
        assert!(!text.contains("catalogVersion"), "{text}");
        let back: HubState = serde_json::from_str(&text).unwrap();
        assert_eq!(back.catalog_version, 1);
        assert!(back.bundles.iter().all(|b| b.catalog_version == 1));
    }

    #[test]
    fn build_pins_the_current_catalogue_in_a_genesis_and_builds_a_catalog_upgrade() {
        let a = device(1);
        let ca = user_chain(&a);
        let req = |prev: Option<ChainHead>, intent: Value| -> Value {
            call(
                "build",
                serde_json::json!({
                    "hub": "hub-1", "prev": prev, "signerUser": pk(&a),
                    "signerUserHead": head_of(&ca), "intent": intent,
                }),
            )
            .unwrap()
        };
        let g = req(
            None,
            serde_json::json!({"type": "genesis", "bundles": ["role-hub-admin"]}),
        );
        assert_eq!(g["body"]["catalog"], serde_json::json!(catalogue_version()));
        let head = ChainHead {
            seq: 1,
            hash: "00".repeat(32),
        };
        let u = req(
            Some(head),
            serde_json::json!({"type": "catalogUpgrade", "version": 2}),
        );
        assert_eq!(u["body"], catalog_body(2));
        let vocab = call("vocabulary", serde_json::json!({})).unwrap();
        assert_eq!(
            vocab["catalogVersion"],
            serde_json::json!(catalogue_version())
        );
    }

    #[test]
    fn genesis_bootstrap_then_bundles_and_grants() {
        let a = device(1);
        let b = device(2);
        let (ca, cb) = (user_chain(&a), user_chain(&b));
        let mut c = Builder::new("hub-1");
        c.push(&a, head_of(&ca), current_genesis_body(&pk(&a)))
            .push(&a, head_of(&ca), bundle_body("role-hub-admin", ADMIN_PERMS))
            .push(&a, head_of(&ca), bundle_body("role-volunteer", &["calls:answer"]))
            .push(
                &a,
                head_of(&ca),
                serde_json::json!({"type": "role_grant", "user": pk(&b), "bundle": "role-volunteer"}),
            );
        let v = verify(&c.links, &[ca.clone(), cb.clone()]).unwrap();
        assert_eq!(v.head.seq, 4);
        assert_eq!(v.state.bootstrap, 0);
        assert_eq!(v.state.members.len(), 2);
        // The volunteer cannot grant roles.
        c.push(
            &b,
            head_of(&cb),
            serde_json::json!({"type": "role_grant", "user": pk(&b), "bundle": "role-hub-admin"}),
        );
        assert_eq!(
            verify(&c.links, &[ca, cb]).unwrap_err().code(),
            "chain_unauthorised_signer"
        );
    }

    #[test]
    fn a_bundle_policy_carrying_an_instance_level_permission_is_refused() {
        // A deployment-wide permission is never a hub permission. The
        // bootstrap founder holds every permission, so without this rule they
        // could sign one into a bundle and every verifier would accept it.
        let a = device(1);
        let ca = user_chain(&a);
        for perm in [
            "system:manage-instance",
            "system:manage-hubs",
            "system:create-hub",
        ] {
            let mut c = Builder::new("hub-1");
            c.push(&a, head_of(&ca), genesis_body(&pk(&a))).push(
                &a,
                head_of(&ca),
                bundle_body("role-hub-admin", &["hubs:manage-members", perm]),
            );
            let err = verify(&c.links, std::slice::from_ref(&ca)).unwrap_err();
            assert_eq!(err.code(), "chain_invalid_body", "{perm}");
        }
        // The read-only `system:view-*` permissions are hub-safe.
        let mut c = Builder::new("hub-1");
        c.push(&a, head_of(&ca), genesis_body(&pk(&a))).push(
            &a,
            head_of(&ca),
            bundle_body(
                "role-hub-admin",
                &["hubs:manage-members", "system:view-audit"],
            ),
        );
        verify(&c.links, std::slice::from_ref(&ca)).unwrap();
    }

    #[test]
    fn canonical_profile_refusals() {
        for (v, code) in [
            (serde_json::json!({"a": true}), "chain_profile"),
            (serde_json::json!({"a": -1}), "chain_profile"),
            (
                serde_json::json!({"a": 9007199254740992u64}),
                "chain_profile",
            ),
            (serde_json::json!({"a": 1.5}), "chain_profile"),
            (serde_json::json!({"a": "Upper"}), "chain_profile"),
            (serde_json::json!({"a": "with space"}), "chain_profile"),
            (serde_json::json!({"a_b": 1}), "chain_profile"),
            (serde_json::json!({"a": null}), "chain_profile"),
            (serde_json::json!({"a": ["b", "a"]}), "chain_unsorted_set"),
            (serde_json::json!({"a": ["a", "a"]}), "chain_unsorted_set"),
        ] {
            assert_eq!(canonical(&v, false).unwrap_err().code(), code, "{v}");
        }
        assert_eq!(
            canonical(&serde_json::json!({"b": 1, "a": ["x", "y"]}), false).unwrap(),
            r#"{"a":["x","y"],"b":1}"#
        );
    }

    #[test]
    fn anchor_mismatch_is_a_fork() {
        let a = device(1);
        let ca = user_chain(&a);
        let mut c = Builder::new("hub-1");
        c.push(&a, head_of(&ca), genesis_body(&pk(&a)));
        let input = HubChainInput {
            links: c.links.clone(),
            user_chains: vec![ca],
            hub_chains: vec![],
            anchor: Some(ChainHead {
                seq: 1,
                hash: "00".repeat(32),
            }),
            hub_anchors: vec![],
        };
        assert_eq!(verify_hub_chain(&input).unwrap_err().code(), "chain_fork");
    }

    /// A hub of four links by `a` (genesis, two bundle policies, a grant to
    /// `b`), with the user chains a verifier needs.
    fn four_link_hub(a: &DeviceSecrets, b: &DeviceSecrets) -> (Builder, Vec<Vec<SigchainLink>>) {
        let (ca, cb) = (user_chain(a), user_chain(b));
        let mut c = Builder::new("hub-1");
        c.push(a, head_of(&ca), current_genesis_body(&pk(a)))
            .push(a, head_of(&ca), bundle_body("role-hub-admin", ADMIN_PERMS))
            .push(a, head_of(&ca), bundle_body("role-volunteer", &["calls:answer"]))
            .push(
                a,
                head_of(&ca),
                serde_json::json!({"type": "role_grant", "user": pk(b), "bundle": "role-volunteer"}),
            );
        (c, vec![ca, cb])
    }

    fn head_at(links: &[HubChainLink], seq: usize) -> ChainHead {
        ChainHead {
            seq: seq as u64,
            hash: links[seq - 1].entry_hash.clone(),
        }
    }

    fn behind(
        served: &[HubChainLink],
        held: &[HubChainLink],
        users: &[Vec<SigchainLink>],
        anchor: ChainHead,
    ) -> Result<HubChainBehind, CryptoError> {
        verify_hub_behind(&HubChainBehindInput {
            links: served.to_vec(),
            held: held.to_vec(),
            user_chains: users.to_vec(),
            hub_chains: vec![],
            anchor,
            hub_anchors: vec![],
        })
    }

    #[test]
    fn a_served_strict_prefix_of_the_held_chain_is_behind_and_names_the_lost_links() {
        let (a, b) = (device(1), device(2));
        let (c, users) = four_link_hub(&a, &b);
        let anchor = head_at(&c.links, 4);
        // The restored server serves seq 1..=2; this device verified 1..=4.
        let served = &c.links[..2];
        // The anchor check alone calls this a fork…
        let plain = verify_hub_chain(&HubChainInput {
            links: served.to_vec(),
            user_chains: users.clone(),
            hub_chains: vec![],
            anchor: Some(anchor.clone()),
            hub_anchors: vec![],
        });
        assert_eq!(plain.unwrap_err().code(), "chain_fork");
        // …and the held chain shows it is only behind.
        let got = behind(served, &c.links, &users, anchor.clone()).unwrap();
        assert_eq!(got.served_head, head_at(&c.links, 2));
        assert_eq!(got.resubmit, c.links[2..].to_vec());
        assert_eq!(got.verified.head, anchor);
        assert_eq!(got.verified.state.members.len(), 2);
        // Re-submitted on the served head, the server's chain is the held one
        // again and verifies against the anchor without any behind question.
        let mut restored = served.to_vec();
        restored.extend(got.resubmit.iter().cloned());
        let v = verify_hub_chain(&HubChainInput {
            links: restored,
            user_chains: users.clone(),
            hub_chains: vec![],
            anchor: Some(anchor.clone()),
            hub_anchors: vec![],
        })
        .unwrap();
        assert_eq!(v.head, anchor);
        // Over the JSON boundary every host calls, the answer is the same.
        let json = call(
            "verifyBehind",
            serde_json::json!({
                "links": served, "held": c.links, "userChains": users, "anchor": anchor,
            }),
        )
        .unwrap();
        assert_eq!(json["servedHead"]["seq"], 2);
        assert_eq!(json["resubmit"].as_array().map(Vec::len), Some(2));
        assert_eq!(json["verified"]["head"]["seq"], 4);
    }

    #[test]
    fn a_different_link_below_the_anchor_in_a_shorter_chain_is_a_fork_not_behind() {
        let (a, b) = (device(1), device(2));
        let (c, users) = four_link_hub(&a, &b);
        let anchor = head_at(&c.links, 4);
        // A rewrite: same genesis, a DIFFERENT link at seq 2, shorter than the anchor.
        let ca = &users[0];
        let mut other = Builder::new("hub-1");
        other
            .push(&a, head_of(ca), current_genesis_body(&pk(&a)))
            .push(
                &a,
                head_of(ca),
                bundle_body("role-volunteer", &["calls:answer"]),
            );
        assert_eq!(other.links[0], c.links[0]);
        assert_ne!(other.links[1], c.links[1]);
        let err = behind(&other.links, &c.links, &users, anchor.clone()).unwrap_err();
        assert_eq!(err.code(), "chain_fork");
        // A served chain that differs at a seq this device anchored — even one
        // as short as the held chain's own prefix — is never behind.
        let short_anchor = head_at(&c.links, 2);
        let err = behind(&other.links[..1], &other.links, &users, short_anchor).unwrap_err();
        assert_eq!(err.code(), "chain_fork");
    }

    #[test]
    fn a_different_link_at_the_anchored_seq_is_a_fork_not_behind() {
        let (a, b) = (device(1), device(2));
        let (c, users) = four_link_hub(&a, &b);
        let anchor = head_at(&c.links, 3);
        let ca = &users[0];
        // The server serves seq 1..=3 with a different link at seq 3.
        let mut other = Builder::new("hub-1");
        other
            .push(&a, head_of(ca), current_genesis_body(&pk(&a)))
            .push(&a, head_of(ca), bundle_body("role-hub-admin", ADMIN_PERMS))
            .push(
                &a,
                head_of(ca),
                bundle_body("role-reporter", &["calls:answer"]),
            );
        assert_ne!(other.links[2], c.links[2]);
        for served in [&other.links[..], &c.links[..]] {
            // Reaching the anchored seq is never "behind": it holds the
            // anchor (normal verify) or a different link there (a fork).
            let err = behind(served, &c.links[..3], &users, anchor.clone()).unwrap_err();
            assert_eq!(err.code(), "chain_fork");
        }
        let plain = verify_hub_chain(&HubChainInput {
            links: other.links.clone(),
            user_chains: users.clone(),
            hub_chains: vec![],
            anchor: Some(anchor),
            hub_anchors: vec![],
        });
        assert_eq!(plain.unwrap_err().code(), "chain_fork");
    }

    #[test]
    fn behind_needs_held_links_that_reach_the_anchor_and_verify() {
        let (a, b) = (device(1), device(2));
        let (mut c, users) = four_link_hub(&a, &b);
        let anchor = head_at(&c.links, 4);
        // No chain served at all: a fork, not a restore this device can repair.
        assert_eq!(
            behind(&[], &c.links, &users, anchor.clone())
                .unwrap_err()
                .code(),
            "chain_fork"
        );
        // Held links that stop below the anchor prove nothing.
        assert_eq!(
            behind(&c.links[..1], &c.links[..3], &users, anchor.clone())
                .unwrap_err()
                .code(),
            "chain_fork"
        );
        // A held chain with a different hash at the anchored seq proves nothing.
        let wrong = ChainHead {
            seq: 4,
            hash: "00".repeat(32),
        };
        assert_eq!(
            behind(&c.links[..1], &c.links, &users, wrong)
                .unwrap_err()
                .code(),
            "chain_fork"
        );
        // A held chain this device cannot verify is never re-submitted: here
        // the volunteer grants itself the admin bundle.
        let cb = users[1].clone();
        c.push(
            &b,
            head_of(&cb),
            serde_json::json!({"type": "role_grant", "user": pk(&b), "bundle": "role-hub-admin"}),
        );
        let forged_anchor = head_at(&c.links, 5);
        assert_eq!(
            behind(&c.links[..2], &c.links, &users, forged_anchor)
                .unwrap_err()
                .code(),
            "chain_unauthorised_signer"
        );
        // Missing the user chain of the held links' signer: not verifiable, not behind.
        assert!(behind(&c.links[..2], &c.links[..4], &users[1..], anchor).is_err());
    }

    #[test]
    fn hub_and_user_signatures_are_domain_separated() {
        // A hub-link signature never verifies as the raw-hash user-chain signature.
        let a = device(1);
        let ca = user_chain(&a);
        let mut c = Builder::new("hub-1");
        c.push(&a, head_of(&ca), genesis_body(&pk(&a)));
        let l = &c.links[0];
        let raw = hex::decode(&l.entry_hash).unwrap();
        let sig = hex::decode(&l.sig).unwrap();
        assert!(!crate::device_keys::verify_signature(&raw, &sig, &pk(&a)).unwrap());
    }
}

#[cfg(test)]
mod invite_tests {
    use super::tests::{device, head_of, pk, user_chain};
    use super::*;

    struct Fixture {
        alice: DeviceSecrets,
        a: String,
        chain_a: Vec<SigchainLink>,
        bob: DeviceSecrets,
        b: String,
        chain_b: Vec<SigchainLink>,
        links: Vec<HubChainLink>,
    }

    /// A hub: alice (admin: manages roles, may invite, holds calls:answer and
    /// the admin reader permission) and bob (a plain member with
    /// calls:answer). Bundles b-admin, b-vol (calls:answer), b-wide (beyond bob).
    fn fixture() -> Fixture {
        let alice = device(31);
        let bob = device(32);
        let (a, b) = (pk(&alice), pk(&bob));
        let (chain_a, chain_b) = (user_chain(&alice), user_chain(&bob));
        let hub = "hub-invite".to_string();
        let mut links: Vec<HubChainLink> = Vec::new();
        let mut prev: Option<ChainHead> = None;
        let mut push = |signer: &DeviceSecrets, who: &str, head: &ChainHead, intent: LinkIntent| {
            let s = sign_intent(
                signer,
                &LinkIntentRequest {
                    hub: hub.clone(),
                    prev: prev.clone(),
                    signer_user: who.to_string(),
                    signer_user_head: head.clone(),
                    intent,
                },
            )
            .unwrap();
            prev = Some(s.head.clone());
            links.push(s.link);
        };
        let ha = head_of(&chain_a);
        let policy = |bundle: &str, perms: &[&str]| LinkIntent::BundlePolicy {
            bundle: bundle.into(),
            permissions: perms.iter().map(|p| p.to_string()).collect(),
        };
        push(
            &alice,
            &a,
            &ha,
            LinkIntent::Genesis {
                bundles: vec!["b-admin".into()],
            },
        );
        push(
            &alice,
            &a,
            &ha,
            policy(
                "b-admin",
                &[
                    ROLE_MANAGEMENT,
                    INVITE_PERMISSION,
                    "calls:answer",
                    "settings:manage",
                ],
            ),
        );
        push(&alice, &a, &ha, policy("b-vol", &["calls:answer"]));
        push(
            &alice,
            &a,
            &ha,
            policy("b-wide", &["calls:answer", "notes:read-all"]),
        );
        push(
            &alice,
            &a,
            &ha,
            LinkIntent::RoleGrant {
                user: b.clone(),
                bundle: "b-vol".into(),
            },
        );
        Fixture {
            alice,
            a,
            chain_a,
            bob,
            b,
            chain_b,
            links,
        }
    }

    fn intent(
        f: &Fixture,
        who: &str,
        head: &ChainHead,
        bundles: &[&str],
        seq: u64,
    ) -> HubInviteIntent {
        HubInviteIntent {
            hub: "hub-invite".into(),
            code: "0b8f4d0e-6c1e-4a52-9d77-2d4a3f0c9a11".into(),
            bundles: bundles.iter().map(|b| b.to_string()).collect(),
            anchor: ChainHead {
                seq,
                hash: f.links[seq as usize - 1].entry_hash.clone(),
            },
            inviter: who.to_string(),
            inviter_user_head: head.clone(),
        }
    }

    fn input(f: &Fixture, invite: SignedHubInvite) -> HubInviteInput {
        HubInviteInput {
            invite,
            links: f.links.clone(),
            user_chains: vec![f.chain_a.clone(), f.chain_b.clone()],
            code: None,
            anchor: None,
        }
    }

    fn code_of(r: Result<HubInviteVerified, CryptoError>) -> String {
        match r.unwrap_err() {
            CryptoError::HubChainRejected { code, .. } => code.to_string(),
            other => panic!("expected a hub-chain rejection, got {other:?}"),
        }
    }

    #[test]
    fn an_invite_signed_by_a_holder_of_invites_create_verifies() {
        let f = fixture();
        let ha = head_of(&f.chain_a);
        let i = intent(&f, &f.a, &ha, &["b-vol", "b-vol", "b-admin"], 5);
        let signed = sign_hub_invite(&f.alice, &i).unwrap();
        // The crate sorted and de-duplicated the signed set, and named the code by its hash.
        assert_eq!(signed.bundles, vec!["b-admin", "b-vol"]);
        assert_eq!(signed.invite_code_hash, invite_code_hash(&i.code).unwrap());
        assert_ne!(signed.invite_code_hash, i.code);
        let mut inp = input(&f, signed.clone());
        inp.code = Some(i.code.clone());
        let v = verify_hub_invite(&inp).unwrap();
        assert_eq!(v.bundles, vec!["b-admin", "b-vol"]);
        assert_eq!(v.inviter, f.a);
        // The JSON ops agree with the Rust API.
        let msg = call(
            "inviteMessage",
            serde_json::json!({"intent": i, "inviterDevice": f.a}),
        )
        .unwrap();
        assert_eq!(
            msg["message"],
            hex::encode(hub_invite_signing_message(&i, &f.a).unwrap())
        );
        let by_json = call(
            "verifyInvite",
            serde_json::json!({"invite": signed, "links": f.links, "userChains": [f.chain_a, f.chain_b]}),
        )
        .unwrap();
        assert_eq!(by_json["inviter"], serde_json::json!(f.a));
        // A seed held outside the session signs the same record.
        let by_seed = sign_invite_with_signing_key_json(
            &hex::encode(f.alice.signing_seed),
            &serde_json::to_string(&i).unwrap(),
        )
        .unwrap();
        assert_eq!(by_seed, serde_json::to_string(&signed).unwrap());
    }

    #[test]
    fn a_widened_or_re_pointed_record_is_refused() {
        let f = fixture();
        let ha = head_of(&f.chain_a);
        let signed = sign_hub_invite(&f.alice, &intent(&f, &f.a, &ha, &["b-vol"], 5)).unwrap();

        // The server widens the bundles: the signature no longer covers them.
        let mut widened = signed.clone();
        widened.bundles = vec!["b-admin".into(), "b-vol".into()];
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, widened))),
            "invite_bad_signature"
        );

        // The server swaps the code the record names, or the anchor.
        let mut other_code = signed.clone();
        other_code.invite_code_hash = invite_code_hash("another-code").unwrap();
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, other_code))),
            "invite_bad_signature"
        );
        let mut moved = signed.clone();
        moved.anchor = ChainHead {
            seq: 4,
            hash: f.links[3].entry_hash.clone(),
        };
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, moved))),
            "invite_bad_signature"
        );

        // A record for a code other than the one presented.
        let mut inp = input(&f, signed.clone());
        inp.code = Some("not-the-code".into());
        assert_eq!(code_of(verify_hub_invite(&inp)), "invite_code_mismatch");

        // Another hub's chain does not contain the anchor.
        let mut forked = input(&f, signed.clone());
        forked.links[4].entry_hash = "0".repeat(64);
        assert_eq!(code_of(verify_hub_invite(&forked)), "chain_fork");

        // A signature by someone else's key over the same record.
        let forged = sign_hub_invite(&f.bob, &intent(&f, &f.a, &ha, &["b-vol"], 5)).unwrap();
        assert_ne!(forged.inviter_device, f.a);
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, forged))),
            "invite_unauthorised_inviter"
        );

        // Another hub's name on the record.
        let mut other_hub = signed;
        other_hub.hub = "hub-other".into();
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, other_hub))),
            "invite_hub_mismatch"
        );
    }

    #[test]
    fn the_inviter_must_hold_invites_create_and_the_bundles_permissions_at_the_anchor() {
        let f = fixture();
        let hb = head_of(&f.chain_b);
        // Bob holds only calls:answer: no invites:create.
        let by_bob = sign_hub_invite(&f.bob, &intent(&f, &f.b, &hb, &["b-vol"], 5)).unwrap();
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, by_bob))),
            "invite_unauthorised_inviter"
        );
        // At seq 4 bob was not yet granted anything, so alice's record is fine
        // there, but a bundle defined only after the anchor is unknown.
        let ha = head_of(&f.chain_a);
        let early = sign_hub_invite(&f.alice, &intent(&f, &f.a, &ha, &["b-wide"], 3)).unwrap();
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, early))),
            "invite_unknown_bundle"
        );
        // An invite for a bundle the inviter does not hold every permission of.
        let g = fixture();
        let hga = head_of(&g.chain_a);
        // alice lacks notes:read-all, which b-wide grants.
        let wide = sign_hub_invite(&g.alice, &intent(&g, &g.a, &hga, &["b-wide"], 5)).unwrap();
        assert_eq!(
            code_of(verify_hub_invite(&input(&g, wide))),
            "invite_exceeds_inviter"
        );
        // An invite naming no bundle is refused at signing.
        let none = intent(&g, &g.a, &hga, &[], 5);
        assert!(sign_hub_invite(&g.alice, &none).is_err());
    }

    #[test]
    fn the_signing_device_must_be_active_in_the_inviters_chain_at_the_named_head() {
        let f = fixture();
        let ha = head_of(&f.chain_a);
        let i = intent(&f, &f.a, &ha, &["b-vol"], 5);
        // A device that is bob's, naming alice as the inviter.
        let signed = sign_hub_invite(&f.bob, &i).unwrap();
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, signed))),
            "invite_unauthorised_inviter"
        );
        // No user chain for the inviter at all.
        let ok = sign_hub_invite(&f.alice, &i).unwrap();
        let mut missing = input(&f, ok);
        missing.user_chains = vec![f.chain_b.clone()];
        assert_eq!(code_of(verify_hub_invite(&missing)), "chain_user_unknown");
    }

    #[test]
    fn an_inviter_demoted_since_leaves_a_record_nobody_signs_in() {
        let mut f = fixture();
        let ha = head_of(&f.chain_a);
        let signed = sign_hub_invite(&f.alice, &intent(&f, &f.a, &ha, &["b-vol"], 5)).unwrap();
        assert!(verify_hub_invite(&input(&f, signed.clone())).is_ok());
        // Alice revokes her own admin bundle after the anchor.
        let last = f.links.last().unwrap();
        let prev = ChainHead {
            seq: last.seq,
            hash: last.entry_hash.clone(),
        };
        let revoke = sign_intent(
            &f.alice,
            &LinkIntentRequest {
                hub: "hub-invite".into(),
                prev: Some(prev),
                signer_user: f.a.clone(),
                signer_user_head: ha,
                intent: LinkIntent::RoleRevoke {
                    user: f.a.clone(),
                    bundle: "b-admin".into(),
                },
            },
        )
        .unwrap();
        f.links.push(revoke.link);
        assert_eq!(
            code_of(verify_hub_invite(&input(&f, signed))),
            "invite_unauthorised_inviter"
        );
    }

    #[test]
    fn the_invite_label_is_its_own_domain() {
        // The record's signature is not a hub-link signature, a recovery
        // approval or a user-chain signature: its label differs from each.
        for other in [
            LABEL_HUB_CHAIN_SIG,
            LABEL_RECOVERY_APPROVAL,
            LABEL_HUB_BUNDLE_PERMS,
        ] {
            assert_ne!(LABEL_HUB_INVITE_SIG, other);
        }
        assert!(crate::labels::LABEL_REGISTRY.contains(&LABEL_HUB_INVITE_SIG));
    }
}
