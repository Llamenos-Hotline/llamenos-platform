//! Per-User Key (PUK) — stable encryption identity across devices.
//!
//! The PUK provides a deterministic key hierarchy from a single 32-byte seed:
//! - `sign`: Ed25519 signing seed (for PUK-level signatures)
//! - `dh`: X25519 encryption seed (for PUK-level HPKE decapsulation)
//! - `secretbox`: AES-256-GCM key (for CLKR chain links)
//!
//! ## Subkey Derivation
//!
//! ```text
//! subkey = HMAC-SHA256(seed, label || BE32(generation))
//! ```
//!
//! ## CLKR (Closed-Loop Key Rotation)
//!
//! On rotation:
//! 1. Generate new seed, increment generation
//! 2. AES-GCM encrypt old seed under new generation's secretbox key (chain link)
//! 3. HPKE-seal new seed to each remaining device
//!
//! To decrypt historical content: walk the CLKR chain backwards using each
//! generation's secretbox key.

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

use crate::errors::CryptoError;
use crate::hpke_envelope::HpkeEnvelope;
use crate::labels::{LABEL_PUK_DH, LABEL_PUK_PREVIOUS_GEN, LABEL_PUK_SECRETBOX, LABEL_PUK_SIGN};
use crate::shape::{open_key_from, seal_to, Shape};
#[cfg(test)]
use crate::sigchain::verify_sigchain;
use crate::sigchain::{SigchainLink, SigchainVerifiedState};

type HmacSha256 = Hmac<Sha256>;

/// PUK state (public info) — no secret material.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "mobile", derive(uniffi::Record))]
pub struct PukState {
    /// Monotonically incrementing generation (starts at 1)
    pub generation: u32,
    /// Ed25519 verifying key derived from PUK sign subkey, hex-encoded
    pub sign_pubkey_hex: String,
    /// X25519 public key derived from PUK DH subkey, hex-encoded
    pub dh_pubkey_hex: String,
}

/// Result of PUK rotation: new state + envelopes for each device + CLKR chain link.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "mobile", derive(uniffi::Record))]
pub struct RotatePukResult {
    /// New PUK state after rotation
    pub state: PukState,
    /// HPKE envelopes sealing the new seed to each device's X25519 pubkey
    pub device_envelopes: Vec<DevicePukEnvelope>,
    /// AES-GCM encrypted old seed under new secretbox key (CLKR chain link), hex-encoded
    pub clkr_chain_link_hex: String,
}

/// HPKE envelope targeted at a specific device.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "mobile", derive(uniffi::Record))]
pub struct DevicePukEnvelope {
    pub device_id: String,
    pub envelope: HpkeEnvelope,
}

/// Where a device's PUK seed is sealed: the device ID its user's sigchain names
/// for it (the ID the envelope's AAD binds and the server addresses the
/// envelope by) and the X25519 key the chain names for it.
///
/// It is read from the verified chain, never from the device's local state. A
/// device restored from a backup holds the same keys as the device the chain
/// names, but mints a new local ID (`backup.rs`: the backup carries no device
/// ID), so its local ID is not its PUK address (#4036).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PukAddress {
    /// The sigchain device ID (`deviceId` in the link that added the device)
    pub device_id: String,
    /// The device's Ed25519 key, hex
    pub device_pubkey: String,
    /// The device's X25519 key (`deviceEncryptionPubkey`), hex
    pub x25519_pubkey: String,
}

/// The PUK address of every ACTIVE device in `links`, in `verified`'s
/// `active_device_pubkeys` order, or `None` for an active device the chain
/// names without a device ID or an X25519 key. `verified` must be the result
/// of verifying exactly `links` (every caller verifies and walks the same
/// slice), so each active device has exactly one adding link
/// (`chain_key_reused` refuses a second) and a removed device is not listed.
///
/// A `recovery_device_add` names neither field (wire spec §5.8), so a
/// recovered device has no address: it cannot be sealed to.
fn active_addresses(
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
) -> Result<Vec<(String, Option<PukAddress>)>, CryptoError> {
    let mut named: std::collections::BTreeMap<String, (Option<String>, Option<String>)> =
        std::collections::BTreeMap::new();
    for link in links {
        let payload: serde_json::Value =
            serde_json::from_str(&link.payload_json).map_err(CryptoError::JsonError)?;
        let adds = matches!(
            payload.get("type").and_then(|t| t.as_str()),
            Some("user_init" | "device_add" | "recovery_device_add")
        );
        if !adds {
            continue;
        }
        let field = |k: &str| payload.get(k).and_then(|v| v.as_str()).map(str::to_string);
        if let Some(device) = field("devicePubkey") {
            named.insert(
                device.to_ascii_lowercase(),
                (field("deviceId"), field("deviceEncryptionPubkey")),
            );
        }
    }
    Ok(verified
        .active_device_pubkeys
        .iter()
        .map(|device| {
            let device = device.to_ascii_lowercase();
            let address = match named.get(&device) {
                Some((Some(device_id), Some(x25519))) if !device_id.is_empty() => {
                    Some(PukAddress {
                        device_id: device_id.clone(),
                        device_pubkey: device.clone(),
                        x25519_pubkey: x25519.to_ascii_lowercase(),
                    })
                }
                _ => None,
            };
            (device, address)
        })
        .collect())
}

fn no_address(detail: String) -> CryptoError {
    CryptoError::SigchainRejected {
        code: "puk_no_address",
        detail,
    }
}

/// Two active devices the chain names under one device ID. The server keeps
/// one envelope per (user, device ID, generation), so the second would
/// silently overwrite the first and that device would lose its PUK: an
/// address must name exactly one device (#4036).
fn duplicate_device_id(device_id: &str) -> CryptoError {
    CryptoError::SigchainRejected {
        code: "puk_duplicate_device_id",
        detail: format!("the sigchain names more than one active device {device_id}"),
    }
}

/// The PUK address of every active device in `links` (already verified as
/// `verified`). A device with no address is refused by name
/// (`puk_no_address`): a rotation must reach every device, never drop one.
/// Two active devices under one device ID are refused by name
/// (`puk_duplicate_device_id`): their envelopes would share one address.
pub(crate) fn puk_addresses_of(
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
) -> Result<Vec<PukAddress>, CryptoError> {
    let addresses = active_addresses(links, verified)?
        .into_iter()
        .map(|(device, address)| {
            address.ok_or_else(|| {
                no_address(format!(
                    "the sigchain names no device ID and X25519 key for active device {device}"
                ))
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut ids = std::collections::BTreeSet::new();
    for address in &addresses {
        if !ids.insert(address.device_id.as_str()) {
            return Err(duplicate_device_id(&address.device_id));
        }
    }
    Ok(addresses)
}

/// This device's PUK address in `links` (already verified as `verified`):
/// the active device whose Ed25519 key is `device_pubkey`, which the chain
/// must name with `x25519_pubkey` — the key this device holds — or nothing
/// sealed to that address opens here. Only this device's entry is read, so
/// another device's missing address never stops this one opening its own
/// envelope.
pub(crate) fn own_puk_address_of(
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<PukAddress, CryptoError> {
    let active = active_addresses(links, verified)?;
    let (_, address) = active
        .iter()
        .find(|(device, _)| device.eq_ignore_ascii_case(device_pubkey))
        .cloned()
        .ok_or_else(|| {
            no_address(format!(
                "the sigchain does not authorise device {device_pubkey}"
            ))
        })?;
    let own = address.ok_or_else(|| {
        no_address(format!(
            "the sigchain names no device ID and X25519 key for device {device_pubkey}"
        ))
    })?;
    if !own.x25519_pubkey.eq_ignore_ascii_case(x25519_pubkey) {
        return Err(no_address(format!(
            "the sigchain names another X25519 key for device {device_pubkey} than the one it holds"
        )));
    }
    // Another active device under this device's ID shares its address, so
    // whichever envelope is stored last replaces the other.
    let shared = active.iter().any(|(device, address)| {
        !device.eq_ignore_ascii_case(device_pubkey)
            && address
                .as_ref()
                .is_some_and(|a| a.device_id == own.device_id)
    });
    if shared {
        return Err(duplicate_device_id(&own.device_id));
    }
    Ok(own)
}

/// The PUK address of every active device of the user whose chain is `links`,
/// after verifying it (no recovery context: a chain with a
/// `recovery_device_add` is verified in its hubs' context through
/// [`crate::hub_chain::call`]'s `pukAddresses`). These are the recipients of
/// a PUK rotation ([`crate::hub_chain::rotate_puk_in`]).
///
/// Test-only: it judges the chain without the device's held head, which every
/// host-facing PUK operation requires (#4042).
#[cfg(test)]
pub(crate) fn puk_addresses(links: &[SigchainLink]) -> Result<Vec<PukAddress>, CryptoError> {
    puk_addresses_of(links, &verify_sigchain(links)?)
}

/// This device's PUK address in the user chain `links`, after verifying it
/// (see [`own_puk_address_of`]). Test-only, like [`puk_addresses`].
#[cfg(test)]
pub(crate) fn own_puk_address(
    links: &[SigchainLink],
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<PukAddress, CryptoError> {
    own_puk_address_of(
        links,
        &verify_sigchain(links)?,
        device_pubkey,
        x25519_pubkey,
    )
}

/// Open the PUK seed sealed to this device at `own` — its address in its
/// user's chain ([`own_puk_address`]), not its local device ID.
pub fn open_puk_seed(
    encryption_seed: &[u8; 32],
    own: &PukAddress,
    envelope: &HpkeEnvelope,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    open_key_from(
        encryption_seed,
        Shape::PukSeed,
        std::slice::from_ref(&own.device_id),
        envelope,
    )
}

// ── The device's own check of the PUK envelope it is served (#4086) ──

/// The PUK envelope a device is owed: the generation its user's chain claims
/// now, at the address the chain names for the device. A host fetches it
/// (`GET /api/puk/envelopes/:deviceId`) and hands it back to
/// [`check_puk_envelope_of`] (through [`crate::hub_chain::check_puk_envelope_in`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "mobile", derive(uniffi::Record))]
pub struct OwedPukEnvelope {
    /// The sigchain device ID the envelope is stored under and its AAD binds
    pub device_id: String,
    /// The generation the chain's current `puk_epoch` claims
    pub generation: u32,
}

/// A PUK envelope as the server serves it (`GET /api/puk/envelopes/:deviceId`,
/// `pukEnvelopeResponseSchema`). The fields the check does not read (`id`,
/// `createdAt`) are ignored, so a host passes the response as it came.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "mobile", derive(uniffi::Record))]
pub struct ServedPukEnvelope {
    pub user_pubkey: String,
    pub device_id: String,
    pub generation: u32,
    pub envelope: HpkeEnvelope,
}

/// The PUK a user's chain claims now: the highest generation any `puk_epoch`
/// link names, the keys it names for it, and the first link that claims it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PukClaim {
    generation: u32,
    sign_pubkey: String,
    dh_pubkey: String,
    seq: u64,
    signer_pubkey: String,
}

fn envelope_mismatch(detail: String) -> CryptoError {
    CryptoError::SigchainRejected {
        code: "puk_envelope_mismatch",
        detail,
    }
}

/// The chain's current PUK claim ([`PukClaim`]), or `None` before any
/// `puk_epoch`. Two links claiming one generation with different keys are
/// refused by name (`puk_claim_conflict`): there is no one PUK to check
/// against, and the server refuses the second claim (#4083).
fn current_puk_claim(links: &[SigchainLink]) -> Result<Option<PukClaim>, CryptoError> {
    let mut current: Option<PukClaim> = None;
    for link in links {
        let payload: serde_json::Value =
            serde_json::from_str(&link.payload_json).map_err(CryptoError::JsonError)?;
        if payload.get("type").and_then(|t| t.as_str()) != Some("puk_epoch") {
            continue;
        }
        let field = |k: &str| {
            payload.get(k).and_then(|v| v.as_str()).ok_or_else(|| {
                CryptoError::InvalidFormat(format!(
                    "puk_epoch at seq {} is missing `{k}`",
                    link.seq
                ))
            })
        };
        let generation = payload
            .get("generation")
            .and_then(|g| g.as_u64())
            .and_then(|g| u32::try_from(g).ok())
            .ok_or_else(|| {
                CryptoError::InvalidFormat(format!(
                    "puk_epoch at seq {} is missing `generation`",
                    link.seq
                ))
            })?;
        let claim = PukClaim {
            generation,
            sign_pubkey: field("signPubkey")?.to_string(),
            dh_pubkey: field("dhPubkey")?.to_string(),
            seq: link.seq,
            signer_pubkey: link.signer_pubkey.clone(),
        };
        match &current {
            Some(held) if held.generation > generation => {}
            Some(held) if held.generation == generation => {
                let same = crate::ct_hex_eq(&held.sign_pubkey, &claim.sign_pubkey)
                    && crate::ct_hex_eq(&held.dh_pubkey, &claim.dh_pubkey);
                if !same {
                    return Err(CryptoError::SigchainRejected {
                        code: "puk_claim_conflict",
                        detail: format!(
                            "the sigchain claims two PUKs for generation {generation} (seq {} and seq {})",
                            held.seq, claim.seq
                        ),
                    });
                }
            }
            _ => current = Some(claim),
        }
    }
    Ok(current)
}

/// The envelope this device is owed under the chain's current claim, with the
/// device's address and the claim, or `None` when it is owed none:
///
/// - the chain claims no PUK yet;
/// - the claim is generation 1 and another device signed it: the first PUK is
///   sealed to the device that creates it alone ([`create_initial_puk`]);
/// - the claim is a later generation and the chain added this device after
///   it: a rotation seals to the devices active when it is claimed
///   ([`crate::hub_chain::rotate_puk_in`]), so a device linked since waits for
///   the next one.
///
/// The device must be one the chain authorises (`puk_no_address` otherwise). A
/// device owed an envelope must have its own address
/// ([`own_puk_address_of`]); one owed none needs none, so a recovered device
/// (no address, wire spec §5.8) linked after the claim is not refused.
fn owed_of(
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<Option<(PukAddress, PukClaim)>, CryptoError> {
    if !verified
        .active_device_pubkeys
        .iter()
        .any(|d| d.eq_ignore_ascii_case(device_pubkey))
    {
        return Err(no_address(format!(
            "the sigchain does not authorise device {device_pubkey}"
        )));
    }
    let Some(claim) = current_puk_claim(links)? else {
        return Ok(None);
    };
    let owed = if claim.generation == 1 {
        claim.signer_pubkey.eq_ignore_ascii_case(device_pubkey)
    } else {
        // The link that added this device; an active device has exactly one
        // (`chain_key_reused` refuses a second).
        let added_at = links.iter().find_map(|link| {
            let payload: serde_json::Value = serde_json::from_str(&link.payload_json).ok()?;
            let adds = matches!(
                payload.get("type").and_then(|t| t.as_str()),
                Some("user_init" | "device_add" | "recovery_device_add")
            );
            let names = payload
                .get("devicePubkey")
                .and_then(|v| v.as_str())
                .is_some_and(|d| d.eq_ignore_ascii_case(device_pubkey));
            (adds && names).then_some(link.seq)
        });
        added_at.is_some_and(|seq| seq < claim.seq)
    };
    if !owed {
        return Ok(None);
    }
    let own = own_puk_address_of(links, verified, device_pubkey, x25519_pubkey)?;
    Ok(Some((own, claim)))
}

/// The PUK envelope this device (`device_pubkey`, holding `x25519_pubkey`) is
/// owed under the current claim of its user's chain `links` (already verified
/// as `verified`), or `None` when it is owed none (see [`owed_of`]).
pub(crate) fn owed_puk_envelope_of(
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
    device_pubkey: &str,
    x25519_pubkey: &str,
) -> Result<Option<OwedPukEnvelope>, CryptoError> {
    Ok(
        owed_of(links, verified, device_pubkey, x25519_pubkey)?.map(|(own, claim)| {
            OwedPukEnvelope {
                device_id: own.device_id,
                generation: claim.generation,
            }
        }),
    )
}

/// Check the PUK envelope this device is served (`served`, `None` when the
/// server has none for it) against its user's chain `links` (already verified
/// as `verified`), statelessly (#4086): it must be the envelope the device is
/// owed ([`owed_puk_envelope_of`]) — this user's, at the address the chain
/// names for the device, at the generation the chain claims — and it must open
/// with the device's key (`Shape::PukSeed`, AAD bound to that address) to a
/// seed whose subkeys for that generation are the `signPubkey` and `dhPubkey`
/// the claim names. Any difference is refused by name
/// (`puk_envelope_mismatch`), a missing envelope included.
///
/// Answers the envelope it checked, or `None` when the device is owed none
/// (nothing is checked then, and `served` is not read). The seed is opened
/// into a `Zeroizing` buffer and dropped here: it never reaches a host (#4041).
pub(crate) fn check_puk_envelope_of(
    encryption_seed: &[u8; 32],
    links: &[SigchainLink],
    verified: &SigchainVerifiedState,
    device_pubkey: &str,
    x25519_pubkey: &str,
    served: Option<&ServedPukEnvelope>,
) -> Result<Option<OwedPukEnvelope>, CryptoError> {
    let Some((own, claim)) = owed_of(links, verified, device_pubkey, x25519_pubkey)? else {
        return Ok(None);
    };
    let at = format!(
        "device {} at generation {}",
        own.device_id, claim.generation
    );
    let served = served.ok_or_else(|| {
        envelope_mismatch(format!(
            "no PUK envelope is served for {at}, which the chain claims"
        ))
    })?;
    if !served
        .user_pubkey
        .eq_ignore_ascii_case(&verified.user_pubkey)
    {
        return Err(envelope_mismatch(format!(
            "the PUK envelope served for {at} is user {}'s",
            served.user_pubkey
        )));
    }
    if served.device_id != own.device_id {
        return Err(envelope_mismatch(format!(
            "the PUK envelope served for {at} is stored for device {}",
            served.device_id
        )));
    }
    if served.generation != claim.generation {
        return Err(envelope_mismatch(format!(
            "the PUK envelope served for {at} is generation {}",
            served.generation
        )));
    }
    let seed = open_puk_seed(encryption_seed, &own, &served.envelope).map_err(|_| {
        envelope_mismatch(format!(
            "the PUK envelope served for {at} does not open with this device's key"
        ))
    })?;
    let opened = derive_puk_subkeys(&seed, claim.generation);
    drop(seed);
    let claimed = crate::ct_hex_eq(&opened.sign_pubkey_hex, &claim.sign_pubkey)
        && crate::ct_hex_eq(&opened.dh_pubkey_hex, &claim.dh_pubkey);
    if !claimed {
        return Err(envelope_mismatch(format!(
            "the PUK envelope served for {at} opens to a seed whose keys are not the ones the chain claims"
        )));
    }
    Ok(Some(OwedPukEnvelope {
        device_id: own.device_id,
        generation: claim.generation,
    }))
}

/// Derive the PUK subkey for a given label and generation.
///
/// `subkey = HMAC-SHA256(seed, label || BE32(generation))`
#[allow(
    clippy::expect_used,
    reason = "HMAC-SHA256 accepts a key of any length, so new_from_slice cannot fail"
)]
fn derive_subkey(seed: &[u8; 32], label: &str, generation: u32) -> [u8; 32] {
    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(seed).expect("HMAC key length is always valid");
    mac.update(label.as_bytes());
    mac.update(&generation.to_be_bytes());
    let mut result = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&result);
    // The MAC output IS the subkey: wipe this copy as well as handing one back.
    result.as_mut_slice().zeroize();
    out
}

/// Derive PUK subkeys and compute public keys for a given seed + generation.
pub fn derive_puk_subkeys(seed: &[u8; 32], generation: u32) -> PukState {
    let sign_seed = Zeroizing::new(derive_subkey(seed, LABEL_PUK_SIGN, generation));
    let dh_seed = Zeroizing::new(derive_subkey(seed, LABEL_PUK_DH, generation));

    // Ed25519 pubkey from sign subkey
    let signing_key = ed25519_dalek::SigningKey::from_bytes(&sign_seed);
    let sign_pubkey_hex = hex::encode(signing_key.verifying_key().to_bytes());

    // X25519 pubkey from DH subkey
    let dh_secret = x25519_dalek::StaticSecret::from(*dh_seed);
    let dh_pubkey = x25519_dalek::PublicKey::from(&dh_secret);
    let dh_pubkey_hex = hex::encode(dh_pubkey.to_bytes());

    PukState {
        generation,
        sign_pubkey_hex,
        dh_pubkey_hex,
    }
}

/// Derive the secretbox (AES-256-GCM) key for a given generation.
pub fn derive_secretbox_key(seed: &[u8; 32], generation: u32) -> [u8; 32] {
    derive_subkey(seed, LABEL_PUK_SECRETBOX, generation)
}

/// Create the initial PUK for a new user.
///
/// Generates a random seed, derives subkeys for generation 1,
/// and HPKE-seals the seed to the device's X25519 public key.
///
/// Returns (PukState, seed_bytes, envelope_for_device).
pub fn create_initial_puk(
    device_encryption_pubkey_hex: &str,
    device_id: &str,
) -> Result<(PukState, Zeroizing<[u8; 32]>, HpkeEnvelope), CryptoError> {
    // `Zeroizing`: the `?` on the seal below would otherwise skip any trailing
    // wipe. The caller gets the same `Zeroizing` seed, never a bare copy, so it
    // is erased wherever the caller drops it.
    let seed = Zeroizing::new(crate::rng::array::<32>()?);

    let state = derive_puk_subkeys(&seed, 1);

    // Seal seed to device
    let envelope = seal_to(
        device_encryption_pubkey_hex,
        Shape::PukSeed,
        &[device_id.to_string()],
        seed.as_slice(),
    )?;

    Ok((state, seed, envelope))
}

/// Rotate the PUK: generate new seed, create CLKR chain link, seal to `recipients`.
///
/// - `old_seed`: the current PUK seed
/// - `old_gen`: the current generation
/// - `recipients`: the PUK address of every device that receives the new seed
///
/// Crate-private: the recipients are the verified chain's active devices
/// ([`puk_addresses_of`]), never a list a host chose — a host that passed a
/// revoked device, or one its chain never authorised, would hand it the new
/// seed. Hosts rotate through [`crate::hub_chain::rotate_puk_in`].
pub(crate) fn rotate_puk(
    old_seed: &[u8; 32],
    old_gen: u32,
    recipients: &[PukAddress],
) -> Result<RotatePukResult, CryptoError> {
    let new_gen = old_gen + 1;

    // Generate new seed
    let new_seed = Zeroizing::new(crate::rng::array::<32>()?);

    let state = derive_puk_subkeys(&new_seed, new_gen);

    // Create CLKR chain link: encrypt old seed under new generation's secretbox key
    let secretbox_key = Zeroizing::new(derive_secretbox_key(&new_seed, new_gen));
    let clkr_chain_link_hex = encrypt_clkr_link(old_seed, &secretbox_key, new_gen)?;

    // Seal new seed to each recipient, at the device ID its chain names
    let mut device_envelopes = Vec::with_capacity(recipients.len());
    for recipient in recipients {
        let envelope = seal_to(
            &recipient.x25519_pubkey,
            Shape::PukSeed,
            std::slice::from_ref(&recipient.device_id),
            new_seed.as_slice(),
        )?;
        device_envelopes.push(DevicePukEnvelope {
            device_id: recipient.device_id.clone(),
            envelope,
        });
    }

    Ok(RotatePukResult {
        state,
        device_envelopes,
        clkr_chain_link_hex,
    })
}

/// Encrypt a CLKR chain link: AES-GCM(old_seed, secretbox_key, nonce).
///
/// Format: hex(nonce_12 + ciphertext_48)
fn encrypt_clkr_link(
    old_seed: &[u8; 32],
    secretbox_key: &[u8; 32],
    generation: u32,
) -> Result<String, CryptoError> {
    let nonce_bytes: [u8; 12] = crate::rng::array()?;
    let nonce = Nonce::from_slice(&nonce_bytes);

    // Include generation in AAD to prevent replay
    let aad_str = format!("{LABEL_PUK_PREVIOUS_GEN}:{generation}");

    let cipher = Aes256Gcm::new_from_slice(secretbox_key)
        .map_err(|e| CryptoError::EncryptionFailed(e.to_string()))?;

    // Use associated data for binding
    let payload = aes_gcm::aead::Payload {
        msg: old_seed,
        aad: aad_str.as_bytes(),
    };

    let ciphertext = cipher
        .encrypt(nonce, payload)
        .map_err(|e| CryptoError::EncryptionFailed(e.to_string()))?;

    let mut packed = Vec::with_capacity(12 + ciphertext.len());
    packed.extend_from_slice(&nonce_bytes);
    packed.extend_from_slice(&ciphertext);

    Ok(hex::encode(&packed))
}

/// Decrypt a CLKR chain link to recover the old seed.
pub fn decrypt_clkr_link(
    chain_link_hex: &str,
    secretbox_key: &[u8; 32],
    generation: u32,
) -> Result<[u8; 32], CryptoError> {
    let data = hex::decode(chain_link_hex).map_err(CryptoError::HexError)?;
    if data.len() < 12 {
        return Err(CryptoError::InvalidCiphertext);
    }

    let nonce = Nonce::from_slice(&data[..12]);
    let ciphertext = &data[12..];

    let aad_str = format!("{LABEL_PUK_PREVIOUS_GEN}:{generation}");

    let cipher = Aes256Gcm::new_from_slice(secretbox_key)
        .map_err(|e| CryptoError::EncryptionFailed(e.to_string()))?;

    let payload = aes_gcm::aead::Payload {
        msg: ciphertext,
        aad: aad_str.as_bytes(),
    };

    let plaintext = Zeroizing::new(
        cipher
            .decrypt(nonce, payload)
            .map_err(|_| CryptoError::DecryptionFailed)?,
    );

    if plaintext.len() != 32 {
        return Err(CryptoError::InvalidFormat(
            "CLKR chain link must decrypt to 32 bytes".into(),
        ));
    }

    let mut seed = [0u8; 32];
    seed.copy_from_slice(&plaintext);
    Ok(seed) // by-value return: the caller owns, and must wipe, this copy
}

/// Walk the CLKR chain backwards from current generation to target generation.
///
/// Decrypts each chain link in reverse to recover the seed at `target_gen`.
pub fn generation_walk(
    current_seed: &[u8; 32],
    current_gen: u32,
    target_gen: u32,
    chain_links: &[String], // indexed by generation (chain_links[i] = link for gen i+1 → gen i)
) -> Result<[u8; 32], CryptoError> {
    if target_gen >= current_gen {
        if target_gen == current_gen {
            return Ok(*current_seed);
        }
        return Err(CryptoError::InvalidInput(
            "target generation must be <= current generation".into(),
        ));
    }

    // Every intermediate generation's seed lives in `Zeroizing`, so the `?` on a
    // bad chain link cannot return with a PUK seed left un-wiped.
    let mut seed = Zeroizing::new(*current_seed);
    let mut gen = current_gen;

    while gen > target_gen {
        // chain_links is indexed such that chain_links[gen - 2] = link from gen to gen-1
        // (gen 2's link decrypts gen 1's seed, stored at index 0)
        let link_idx = (gen - 2) as usize;
        if link_idx >= chain_links.len() {
            return Err(CryptoError::InvalidInput(format!(
                "missing CLKR chain link for generation {gen}"
            )));
        }

        let secretbox_key = Zeroizing::new(derive_secretbox_key(&seed, gen));
        // Assigning drops (and so wipes) the seed it replaces.
        seed = Zeroizing::new(decrypt_clkr_link(
            &chain_links[link_idx],
            &secretbox_key,
            gen,
        )?);
        gen -= 1;
    }

    Ok(*seed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hpke_envelope::{generate_x25519_keypair, hpke_open};
    use crate::labels::LABEL_PUK_WRAP_TO_DEVICE;

    use crate::device_keys::DeviceSecrets;
    use crate::sigchain::{
        create_sigchain_link, sign_device_pop, user_init_payload, DEVICE_KEM_FORMAT,
    };

    fn pk(d: &DeviceSecrets) -> String {
        hex::encode(d.signing_pubkey().to_bytes())
    }

    fn x25519(d: &DeviceSecrets) -> String {
        hex::encode(d.encryption_pubkey().to_bytes())
    }

    /// Append `payload`, signed by `signer` as `signer_id`, after `chain`.
    fn link(
        chain: &mut Vec<SigchainLink>,
        signer: &DeviceSecrets,
        signer_id: &str,
        payload: String,
    ) {
        let prev = chain.last().map(|l| l.entry_hash.clone());
        let seq = chain.len() as u64 + 1;
        chain.push(
            create_sigchain_link(
                signer,
                &format!("l{seq}"),
                signer_id,
                seq,
                prev,
                "2026-12-24T00:00:00Z",
                &payload,
            )
            .unwrap(),
        );
    }

    fn device_add(user: &DeviceSecrets, new: &DeviceSecrets, device_id: &str) -> String {
        let kem = hex::encode(new.kem_pubkey());
        serde_json::json!({
            "type": "device_add",
            "deviceId": device_id,
            "devicePubkey": pk(new),
            "deviceEncryptionPubkey": x25519(new),
            "encryptionPubkey": kem,
            "format": DEVICE_KEM_FORMAT,
            "pop": sign_device_pop(new, &pk(user), &kem, DEVICE_KEM_FORMAT).unwrap(),
        })
        .to_string()
    }

    /// The PUK request for `chain` as served, held at its own head: what a
    /// device that verified exactly `chain` passes.
    fn request(chain: &[SigchainLink]) -> serde_json::Value {
        request_held_at(chain, chain)
    }

    /// The PUK request for `served`, from a device whose held head is the
    /// last link of `held`.
    fn request_held_at(served: &[SigchainLink], held: &[SigchainLink]) -> serde_json::Value {
        let head = held.last().unwrap();
        let user = &serde_json::from_str::<serde_json::Value>(&held[0].payload_json).unwrap()
            ["devicePubkey"];
        serde_json::json!({
            "links": served,
            "heldHead": {"userPubkey": user, "seq": head.seq, "hash": head.entry_hash},
        })
    }

    /// The addresses come from the chain's adding links, for the devices it
    /// still authorises, under the IDs those links name.
    #[test]
    fn puk_addresses_are_the_ids_the_chain_names_for_its_active_devices() {
        let a = DeviceSecrets::generate().unwrap();
        let b = DeviceSecrets::generate().unwrap();
        let c = DeviceSecrets::generate().unwrap();
        let mut chain = Vec::new();
        link(
            &mut chain,
            &a,
            "dev-a",
            user_init_payload(&a, "dev-a").unwrap(),
        );
        link(&mut chain, &a, "dev-a", device_add(&a, &b, "dev-b"));
        link(&mut chain, &a, "dev-a", device_add(&a, &c, "dev-c"));
        link(
            &mut chain,
            &a,
            "dev-a",
            serde_json::json!({"type": "device_remove", "deviceId": "dev-c", "devicePubkey": pk(&c)})
                .to_string(),
        );

        let addresses = puk_addresses(&chain).unwrap();
        assert_eq!(
            addresses,
            vec![
                PukAddress {
                    device_id: "dev-a".into(),
                    device_pubkey: pk(&a),
                    x25519_pubkey: x25519(&a)
                },
                PukAddress {
                    device_id: "dev-b".into(),
                    device_pubkey: pk(&b),
                    x25519_pubkey: x25519(&b)
                },
            ],
            "a removed device has no address"
        );
        // A link signed by `a` under a different signer device ID (a restored
        // device signing under its new local ID) leaves `a`'s address alone.
        link(
            &mut chain,
            &a,
            "dev-a-restored",
            serde_json::json!({"type": "puk_epoch", "generation": 1, "signPubkey": "00", "dhPubkey": "00"})
                .to_string(),
        );
        assert_eq!(
            own_puk_address(&chain, &pk(&a), &x25519(&a))
                .unwrap()
                .device_id,
            "dev-a"
        );
        assert!(
            own_puk_address(&chain, &pk(&c), &x25519(&c)).is_err(),
            "removed"
        );
        assert!(
            own_puk_address(&chain, &pk(&b), &x25519(&a)).is_err(),
            "the chain names another X25519 key for b"
        );
    }

    /// A rotation sealed to the chain's addresses opens on every device the
    /// chain names, at its address, and on no other ID.
    #[test]
    fn a_rotation_to_the_chain_addresses_opens_at_each_address() {
        let a = DeviceSecrets::generate().unwrap();
        let b = DeviceSecrets::generate().unwrap();
        let mut chain = Vec::new();
        link(
            &mut chain,
            &a,
            "dev-a",
            user_init_payload(&a, "dev-a").unwrap(),
        );
        link(&mut chain, &a, "dev-a", device_add(&a, &b, "dev-b"));
        let rotated = rotate_puk(&[7u8; 32], 1, &puk_addresses(&chain).unwrap()).unwrap();
        for (device, env) in [&a, &b].into_iter().zip(&rotated.device_envelopes) {
            let own = own_puk_address(&chain, &pk(device), &x25519(device)).unwrap();
            assert_eq!(own.device_id, env.device_id);
            let seed = open_puk_seed(&device.encryption_seed, &own, &env.envelope).unwrap();
            assert_eq!(
                derive_puk_subkeys(&seed, 2).dh_pubkey_hex,
                rotated.state.dh_pubkey_hex
            );
            let elsewhere = PukAddress {
                device_id: "another-id".into(),
                ..own
            };
            assert!(open_puk_seed(&device.encryption_seed, &elsewhere, &env.envelope).is_err());
        }
    }

    /// A device the chain names without an X25519 key cannot be sealed to: it
    /// is refused by name, never dropped from a rotation.
    #[test]
    fn a_device_without_an_x25519_key_is_refused_not_dropped() {
        let a = DeviceSecrets::generate().unwrap();
        let b = DeviceSecrets::generate().unwrap();
        let mut chain = Vec::new();
        link(
            &mut chain,
            &a,
            "dev-a",
            user_init_payload(&a, "dev-a").unwrap(),
        );
        let mut add: serde_json::Value =
            serde_json::from_str(&device_add(&a, &b, "dev-b")).unwrap();
        add.as_object_mut()
            .unwrap()
            .remove("deviceEncryptionPubkey");
        link(&mut chain, &a, "dev-a", add.to_string());
        match puk_addresses(&chain) {
            Err(CryptoError::SigchainRejected { code, .. }) => assert_eq!(code, "puk_no_address"),
            other => panic!("expected puk_no_address, got {other:?}"),
        }
        // `a` still resolves, and opens, its own address: b's gap is b's alone.
        assert_eq!(
            own_puk_address(&chain, &pk(&a), &x25519(&a))
                .unwrap()
                .device_id,
            "dev-a"
        );
    }

    /// The chain `a` (dev-a), `b` (dev-b, removed), `c` (dev-c, active).
    fn chain_with_a_removed_device() -> (
        DeviceSecrets,
        DeviceSecrets,
        DeviceSecrets,
        Vec<SigchainLink>,
    ) {
        let a = DeviceSecrets::generate().unwrap();
        let b = DeviceSecrets::generate().unwrap();
        let c = DeviceSecrets::generate().unwrap();
        let mut chain = Vec::new();
        link(
            &mut chain,
            &a,
            "dev-a",
            user_init_payload(&a, "dev-a").unwrap(),
        );
        link(&mut chain, &a, "dev-a", device_add(&a, &b, "dev-b"));
        link(&mut chain, &a, "dev-a", device_add(&a, &c, "dev-c"));
        link(
            &mut chain,
            &a,
            "dev-a",
            serde_json::json!({"type": "device_remove", "deviceId": "dev-b", "devicePubkey": pk(&b)})
                .to_string(),
        );
        (a, b, c, chain)
    }

    /// A host rotates by handing over the chain, never a recipient list: the
    /// crate seals to the devices the verified chain still authorises, so a
    /// device the chain removed opens no envelope of the rotation, whatever
    /// the host believed (#4036, F1).
    #[test]
    fn a_rotation_never_reaches_a_device_the_chain_removed() {
        let (a, b, c, chain) = chain_with_a_removed_device();
        let rotated =
            crate::hub_chain::rotate_puk_in(&[7u8; 32], 1, request(&chain), &pk(&a), &x25519(&a))
                .unwrap();
        let ids: Vec<&str> = rotated
            .device_envelopes
            .iter()
            .map(|e| e.device_id.as_str())
            .collect();
        assert_eq!(ids, ["dev-a", "dev-c"]);
        for (device, env) in [&a, &c].into_iter().zip(&rotated.device_envelopes) {
            let own = own_puk_address(&chain, &pk(device), &x25519(device)).unwrap();
            let seed = open_puk_seed(&device.encryption_seed, &own, &env.envelope).unwrap();
            assert_eq!(
                derive_puk_subkeys(&seed, 2).dh_pubkey_hex,
                rotated.state.dh_pubkey_hex
            );
        }
        // The removed device opens nothing, at its old address or any recipient's.
        for env in &rotated.device_envelopes {
            for id in ["dev-b", env.device_id.as_str()] {
                let at = PukAddress {
                    device_id: id.into(),
                    device_pubkey: pk(&b),
                    x25519_pubkey: x25519(&b),
                };
                assert!(open_puk_seed(&b.encryption_seed, &at, &env.envelope).is_err());
            }
        }
    }

    /// A chain a host extends with a device no authorised device added (here
    /// the outsider signs its own `device_add`) does not verify, so the
    /// rotation is refused and the outsider receives nothing.
    #[test]
    fn a_rotation_refuses_a_device_the_chain_does_not_authorise() {
        let (a, _, _, mut chain) = chain_with_a_removed_device();
        let outsider = DeviceSecrets::generate().unwrap();
        link(
            &mut chain,
            &outsider,
            "dev-x",
            device_add(&outsider, &outsider, "dev-x"),
        );
        assert!(crate::hub_chain::rotate_puk_in(
            &[7u8; 32],
            1,
            request(&chain),
            &pk(&a),
            &x25519(&a),
        )
        .is_err());
    }

    /// A rotation is to the rotating device's own user's chain: handed another
    /// user's valid chain, or a chain that removed it, it refuses by name
    /// rather than sealing this user's PUK to that chain's devices.
    #[test]
    fn a_rotation_refuses_a_chain_that_does_not_authorise_the_rotating_device() {
        let (a, b, _, chain) = chain_with_a_removed_device();
        let other = DeviceSecrets::generate().unwrap();
        let mut other_chain = Vec::new();
        link(
            &mut other_chain,
            &other,
            "dev-o",
            user_init_payload(&other, "dev-o").unwrap(),
        );
        for (links, device) in [(&other_chain, &a), (&chain, &b)] {
            match crate::hub_chain::rotate_puk_in(
                &[7u8; 32],
                1,
                request(links),
                &pk(device),
                &x25519(device),
            ) {
                Err(CryptoError::SigchainRejected { code, .. }) => {
                    assert_eq!(code, "puk_no_address")
                }
                Err(other) => panic!("expected puk_no_address, got {other:?}"),
                Ok(_) => panic!("expected puk_no_address, got a rotation"),
            }
        }
    }

    /// Two active devices under one device ID would share one server address
    /// (one envelope per user, device ID and generation), so the second
    /// envelope would silently replace the first. Refused by name, both for a
    /// rotation and for either device resolving its own address (#4036, F2).
    #[test]
    fn two_active_devices_under_one_device_id_are_refused() {
        let a = DeviceSecrets::generate().unwrap();
        let b = DeviceSecrets::generate().unwrap();
        let mut chain = Vec::new();
        link(
            &mut chain,
            &a,
            "dev-a",
            user_init_payload(&a, "dev-a").unwrap(),
        );
        link(&mut chain, &a, "dev-a", device_add(&a, &b, "dev-a"));
        let refused = |r: Result<_, CryptoError>| match r {
            Err(CryptoError::SigchainRejected { code, .. }) => {
                assert_eq!(code, "puk_duplicate_device_id")
            }
            Err(other) => panic!("expected puk_duplicate_device_id, got {other:?}"),
            Ok(_) => panic!("expected puk_duplicate_device_id, got an address"),
        };
        refused(puk_addresses(&chain).map(|_| ()));
        refused(own_puk_address(&chain, &pk(&a), &x25519(&a)).map(|_| ()));
        refused(own_puk_address(&chain, &pk(&b), &x25519(&b)).map(|_| ()));
        refused(
            crate::hub_chain::rotate_puk_in(&[7u8; 32], 1, request(&chain), &pk(&a), &x25519(&a))
                .map(|_| ()),
        );
    }

    fn refused_not_extended<T: std::fmt::Debug>(r: Result<T, CryptoError>) {
        match r {
            Err(CryptoError::SigchainRejected { code, .. }) => {
                assert_eq!(code, "puk_head_not_extended")
            }
            other => panic!("expected puk_head_not_extended, got {other:?}"),
        }
    }

    /// #4042: a server that serves the chain cut short before a
    /// `device_remove` serves a chain that still verifies, and in which the
    /// removed device is active. Against the head the device holds — the
    /// chain with the removal — the rotation, `pukAddresses` and the device's
    /// own address are all refused, so the removed device is never sealed to.
    #[test]
    fn a_chain_cut_short_before_a_device_remove_is_refused() {
        let (a, b, _, chain) = chain_with_a_removed_device();
        let cut = &chain[..3];
        assert!(
            puk_addresses(cut)
                .unwrap()
                .iter()
                .any(|addr| addr.device_pubkey == pk(&b)),
            "on its own the cut chain verifies, with the removed device active"
        );
        let served = request_held_at(cut, &chain);
        refused_not_extended(crate::hub_chain::rotate_puk_in(
            &[7u8; 32],
            1,
            served.clone(),
            &pk(&a),
            &x25519(&a),
        ));
        refused_not_extended(crate::hub_chain::call("pukAddresses", served.clone()));
        refused_not_extended(crate::hub_chain::own_puk_address_in(
            served,
            &pk(&a),
            &x25519(&a),
        ));
    }

    /// A served chain that extends the held head is the device's chain moved
    /// on: it is taken, and its removal is honoured.
    #[test]
    fn a_strict_extension_of_the_held_head_is_taken() {
        let (a, b, _, chain) = chain_with_a_removed_device();
        let rotated = crate::hub_chain::rotate_puk_in(
            &[7u8; 32],
            1,
            request_held_at(&chain, &chain[..3]),
            &pk(&a),
            &x25519(&a),
        )
        .unwrap();
        let ids: Vec<&str> = rotated
            .device_envelopes
            .iter()
            .map(|e| e.device_id.as_str())
            .collect();
        assert_eq!(ids, ["dev-a", "dev-c"]);
        let answer =
            crate::hub_chain::call("pukAddresses", request_held_at(&chain, &chain[..1])).unwrap();
        assert_eq!(answer["headSeq"], 4);
        assert!(!answer["addresses"]
            .as_array()
            .unwrap()
            .iter()
            .any(|addr| addr["devicePubkey"] == pk(&b)));
    }

    /// A served chain with another link at the held seq (a rewrite), a chain
    /// shorter than the head, and another user's chain are all refused.
    #[test]
    fn a_rewritten_or_another_users_chain_is_refused_against_the_held_head() {
        let (a, _, c, chain) = chain_with_a_removed_device();
        let mut rewritten = chain[..3].to_vec();
        link(
            &mut rewritten,
            &a,
            "dev-a",
            serde_json::json!({"type": "device_remove", "deviceId": "dev-c", "devicePubkey": pk(&c)})
                .to_string(),
        );
        refused_not_extended(crate::hub_chain::call(
            "pukAddresses",
            request_held_at(&rewritten, &chain),
        ));

        let other = DeviceSecrets::generate().unwrap();
        let mut other_chain = Vec::new();
        link(
            &mut other_chain,
            &other,
            "dev-o",
            user_init_payload(&other, "dev-o").unwrap(),
        );
        // Same seq and length as a held head of `chain[..1]`, another user.
        refused_not_extended(crate::hub_chain::call(
            "pukAddresses",
            request_held_at(&other_chain, &chain[..1]),
        ));
        // A held head at seq 0 names no link.
        let mut zero = request(&chain);
        zero["heldHead"]["seq"] = 0.into();
        refused_not_extended(crate::hub_chain::call("pukAddresses", zero));
    }

    /// No PUK operation runs on a served chain alone: a request without the
    /// held head is refused before anything is verified.
    #[test]
    fn a_request_without_the_held_head_is_refused() {
        let (a, _, _, chain) = chain_with_a_removed_device();
        let bare = serde_json::json!({ "links": chain });
        for r in [
            crate::hub_chain::call("pukAddresses", bare.clone()).map(|_| ()),
            crate::hub_chain::own_puk_address_in(bare.clone(), &pk(&a), &x25519(&a)).map(|_| ()),
            crate::hub_chain::rotate_puk_in(&[7u8; 32], 1, bare.clone(), &pk(&a), &x25519(&a))
                .map(|_| ()),
        ] {
            match r {
                Err(CryptoError::InvalidFormat(msg)) => assert!(msg.contains("heldHead"), "{msg}"),
                other => panic!("expected a refused request, got {other:?}"),
            }
        }
    }

    #[test]
    fn subkey_derivation_deterministic() {
        let seed = [42u8; 32];
        let a = derive_subkey(&seed, LABEL_PUK_SIGN, 1);
        let b = derive_subkey(&seed, LABEL_PUK_SIGN, 1);
        assert_eq!(a, b);
    }

    #[test]
    fn subkey_derivation_different_labels() {
        let seed = [42u8; 32];
        let sign = derive_subkey(&seed, LABEL_PUK_SIGN, 1);
        let dh = derive_subkey(&seed, LABEL_PUK_DH, 1);
        let secretbox = derive_subkey(&seed, LABEL_PUK_SECRETBOX, 1);
        assert_ne!(sign, dh);
        assert_ne!(sign, secretbox);
        assert_ne!(dh, secretbox);
    }

    #[test]
    fn subkey_derivation_different_generations() {
        let seed = [42u8; 32];
        let gen1 = derive_subkey(&seed, LABEL_PUK_SIGN, 1);
        let gen2 = derive_subkey(&seed, LABEL_PUK_SIGN, 2);
        assert_ne!(gen1, gen2);
    }

    #[test]
    fn create_initial_puk_roundtrip() {
        let (sk_hex, pk_hex) = generate_x25519_keypair().unwrap();

        let (state, seed, envelope) = create_initial_puk(&pk_hex, "device-1").unwrap();
        assert_eq!(state.generation, 1);
        assert_eq!(state.sign_pubkey_hex.len(), 64);
        assert_eq!(state.dh_pubkey_hex.len(), 64);

        // Decrypt the envelope to recover the seed
        let aad = format!("{}:{}", LABEL_PUK_WRAP_TO_DEVICE, "device-1");
        let recovered =
            hpke_open(&envelope, &sk_hex, LABEL_PUK_WRAP_TO_DEVICE, aad.as_bytes()).unwrap();
        assert_eq!(recovered.len(), 32);
        assert_eq!(&recovered[..], &seed[..]);

        // Verify subkeys match
        let derived_state = derive_puk_subkeys(&seed, 1);
        assert_eq!(derived_state.sign_pubkey_hex, state.sign_pubkey_hex);
        assert_eq!(derived_state.dh_pubkey_hex, state.dh_pubkey_hex);
    }

    #[test]
    fn rotate_puk_creates_chain_link() {
        let (sk1_hex, pk1_hex) = generate_x25519_keypair().unwrap();
        let (sk2_hex, pk2_hex) = generate_x25519_keypair().unwrap();

        let (state1, seed1, _) = create_initial_puk(&pk1_hex, "dev-1").unwrap();
        assert_eq!(state1.generation, 1);

        let address = |device_id: &str, x25519_pubkey: &str| PukAddress {
            device_id: device_id.into(),
            device_pubkey: String::new(),
            x25519_pubkey: x25519_pubkey.into(),
        };
        let devices = vec![address("dev-1", &pk1_hex), address("dev-2", &pk2_hex)];

        let result = rotate_puk(&seed1, 1, &devices).unwrap();
        assert_eq!(result.state.generation, 2);
        assert_eq!(result.device_envelopes.len(), 2);

        // Decrypt new seed from device 1's envelope
        let aad = format!("{}:{}", LABEL_PUK_WRAP_TO_DEVICE, "dev-1");
        let new_seed_bytes = hpke_open(
            &result.device_envelopes[0].envelope,
            &sk1_hex,
            LABEL_PUK_WRAP_TO_DEVICE,
            aad.as_bytes(),
        )
        .unwrap();
        let mut new_seed = [0u8; 32];
        new_seed.copy_from_slice(&new_seed_bytes);

        // Decrypt new seed from device 2's envelope
        let aad2 = format!("{}:{}", LABEL_PUK_WRAP_TO_DEVICE, "dev-2");
        let new_seed2 = hpke_open(
            &result.device_envelopes[1].envelope,
            &sk2_hex,
            LABEL_PUK_WRAP_TO_DEVICE,
            aad2.as_bytes(),
        )
        .unwrap();
        assert_eq!(new_seed_bytes, new_seed2);

        // Decrypt CLKR chain link to recover old seed
        let secretbox_key = derive_secretbox_key(&new_seed, 2);
        let recovered_old_seed =
            decrypt_clkr_link(&result.clkr_chain_link_hex, &secretbox_key, 2).unwrap();
        assert_eq!(recovered_old_seed, *seed1);
    }

    #[test]
    fn generation_walk_multi_step() {
        // Simulate 3 generations
        let mut seed1 = [0u8; 32];
        getrandom::getrandom(&mut seed1).unwrap();

        let mut seed2 = [0u8; 32];
        getrandom::getrandom(&mut seed2).unwrap();

        let mut seed3 = [0u8; 32];
        getrandom::getrandom(&mut seed3).unwrap();

        // Chain link from gen 2 → gen 1 (encrypted under gen 2's secretbox key)
        let sb2 = derive_secretbox_key(&seed2, 2);
        let link_2_to_1 = encrypt_clkr_link(&seed1, &sb2, 2).unwrap();

        // Chain link from gen 3 → gen 2 (encrypted under gen 3's secretbox key)
        let sb3 = derive_secretbox_key(&seed3, 3);
        let link_3_to_2 = encrypt_clkr_link(&seed2, &sb3, 3).unwrap();

        // Walk from gen 3 to gen 1
        let chain_links = vec![link_2_to_1, link_3_to_2];
        let recovered = generation_walk(&seed3, 3, 1, &chain_links).unwrap();
        assert_eq!(recovered, seed1);

        // Walk from gen 3 to gen 2
        let recovered2 = generation_walk(&seed3, 3, 2, &chain_links).unwrap();
        assert_eq!(recovered2, seed2);

        // Walk to same gen returns same seed
        let recovered3 = generation_walk(&seed3, 3, 3, &chain_links).unwrap();
        assert_eq!(recovered3, seed3);
    }

    #[test]
    fn clkr_wrong_key_fails() {
        let seed = [42u8; 32];
        let correct_key = derive_secretbox_key(&seed, 1);
        let link = encrypt_clkr_link(&[99u8; 32], &correct_key, 1).unwrap();

        let wrong_key = [0u8; 32];
        let result = decrypt_clkr_link(&link, &wrong_key, 1);
        assert!(result.is_err());
    }

    #[test]
    fn clkr_wrong_generation_aad_fails() {
        let seed = [42u8; 32];
        let key = derive_secretbox_key(&seed, 2);
        let link = encrypt_clkr_link(&[99u8; 32], &key, 2).unwrap();

        // Try to decrypt with correct key but wrong generation (wrong AAD)
        let result = decrypt_clkr_link(&link, &key, 3);
        assert!(result.is_err());
    }

    // ── The device's own check of its served PUK envelope (#4086) ──

    use crate::device_keys::DEVICE_SEEDS_LEN;
    use crate::vectors::{bytes32, rng, seeded};

    /// A device's secrets from seeded bytes; the same `label` gives the same
    /// keys, as a backup restored onto a new install does.
    fn device(label: &str) -> DeviceSecrets {
        DeviceSecrets::from_seeds(&seeded::<DEVICE_SEEDS_LEN>(&mut rng(label)))
    }

    fn puk_epoch(state: &PukState) -> String {
        serde_json::json!({
            "type": "puk_epoch",
            "generation": state.generation,
            "signPubkey": state.sign_pubkey_hex,
            "dhPubkey": state.dh_pubkey_hex,
        })
        .to_string()
    }

    fn served(
        chain: &[SigchainLink],
        device_id: &str,
        generation: u32,
        envelope: HpkeEnvelope,
    ) -> ServedPukEnvelope {
        let user = serde_json::from_str::<serde_json::Value>(&chain[0].payload_json).unwrap()
            ["devicePubkey"]
            .as_str()
            .unwrap()
            .to_string();
        ServedPukEnvelope {
            user_pubkey: user,
            device_id: device_id.into(),
            generation,
            envelope,
        }
    }

    /// `a`'s identity as its setup leaves it: genesis, the generation-1 PUK
    /// sealed to `a` at `dev-a`, and the `puk_epoch` claiming it.
    fn initialised(a: &DeviceSecrets) -> (Vec<SigchainLink>, ServedPukEnvelope) {
        let mut chain = Vec::new();
        link(
            &mut chain,
            a,
            "dev-a",
            user_init_payload(a, "dev-a").unwrap(),
        );
        let own = own_puk_address(&chain, &pk(a), &x25519(a)).unwrap();
        let (state, _seed, envelope) =
            create_initial_puk(&own.x25519_pubkey, &own.device_id).unwrap();
        link(&mut chain, a, "dev-a", puk_epoch(&state));
        let stored = served(&chain, "dev-a", 1, envelope);
        (chain, stored)
    }

    fn check(
        d: &DeviceSecrets,
        chain: &[SigchainLink],
        stored: Option<&ServedPukEnvelope>,
    ) -> Result<Option<OwedPukEnvelope>, CryptoError> {
        crate::hub_chain::check_puk_envelope_in(
            &d.encryption_seed,
            request(chain),
            &pk(d),
            &x25519(d),
            stored,
        )
    }

    fn owed(d: &DeviceSecrets, chain: &[SigchainLink]) -> Option<OwedPukEnvelope> {
        crate::hub_chain::owed_puk_envelope_in(request(chain), &pk(d), &x25519(d)).unwrap()
    }

    fn refused_mismatch<T: std::fmt::Debug>(r: Result<T, CryptoError>, says: &str) {
        match r {
            Err(CryptoError::SigchainRejected { code, detail }) => {
                assert_eq!(code, "puk_envelope_mismatch", "{detail}");
                assert!(detail.contains(says), "expected `{says}` in: {detail}");
            }
            other => panic!("expected puk_envelope_mismatch, got {other:?}"),
        }
    }

    /// The envelope the creating device sealed opens to the keys the chain
    /// claims; the check needs nothing but the chain, the served envelope and
    /// the device key.
    #[test]
    fn the_sealed_envelope_opens_to_the_claimed_keys() {
        let a = device("puk-check a");
        let (chain, stored) = initialised(&a);
        let want = OwedPukEnvelope {
            device_id: "dev-a".into(),
            generation: 1,
        };
        assert_eq!(owed(&a, &chain), Some(want.clone()));
        assert_eq!(check(&a, &chain, Some(&stored)).unwrap(), Some(want));
    }

    /// A device restored from a backup holds the same keys under a new local
    /// ID and none of the state of the attempt that sealed the envelope. It
    /// finds its envelope at the ID the chain names and checks it all the same
    /// — and a swapped envelope is reported to it, not only to the sealer.
    #[test]
    fn a_restored_device_checks_the_envelope_it_did_not_seal() {
        let a = device("puk-check restored");
        let (chain, stored) = initialised(&a);
        drop(a);
        let restored = device("puk-check restored");
        assert_eq!(owed(&restored, &chain).unwrap().device_id, "dev-a");
        assert!(check(&restored, &chain, Some(&stored)).unwrap().is_some());

        // Another seed, sealed to the restored device at its own address: it
        // opens, but not to the keys the chain claims.
        let other = bytes32(&mut rng("puk-check restored: another seed"));
        let swapped = seal_to(
            &x25519(&restored),
            Shape::PukSeed,
            &["dev-a".to_string()],
            &other,
        )
        .unwrap();
        refused_mismatch(
            check(
                &restored,
                &chain,
                Some(&served(&chain, "dev-a", 1, swapped)),
            ),
            "not the ones the chain claims",
        );
    }

    /// Every way the served envelope can differ from the one the chain claims
    /// is refused by name: none served, another user's, another device's,
    /// another generation's, sealed to another address, or another seed.
    #[test]
    fn every_envelope_the_chain_does_not_claim_is_refused_by_name() {
        let a = device("puk-check mismatch");
        let (chain, stored) = initialised(&a);

        refused_mismatch(check(&a, &chain, None), "no PUK envelope is served");

        let mut other_user = stored.clone();
        other_user.user_pubkey = pk(&device("puk-check mismatch: another user"));
        refused_mismatch(check(&a, &chain, Some(&other_user)), "is user");

        let mut other_device = stored.clone();
        other_device.device_id = "dev-b".into();
        refused_mismatch(
            check(&a, &chain, Some(&other_device)),
            "stored for device dev-b",
        );

        let mut other_generation = stored.clone();
        other_generation.generation = 2;
        refused_mismatch(
            check(&a, &chain, Some(&other_generation)),
            "is generation 2",
        );

        // The claimed seed itself is unknown here; any seed sealed under
        // another ID's AAD fails to open at `dev-a`.
        let seed = bytes32(&mut rng("puk-check mismatch: seed"));
        let elsewhere = seal_to(
            &x25519(&a),
            Shape::PukSeed,
            &["dev-elsewhere".to_string()],
            &seed,
        )
        .unwrap();
        refused_mismatch(
            check(&a, &chain, Some(&served(&chain, "dev-a", 1, elsewhere))),
            "does not open with this device's key",
        );

        let to_another_key = seal_to(
            &x25519(&device("puk-check mismatch: another key")),
            Shape::PukSeed,
            &["dev-a".to_string()],
            &seed,
        )
        .unwrap();
        refused_mismatch(
            check(
                &a,
                &chain,
                Some(&served(&chain, "dev-a", 1, to_another_key)),
            ),
            "does not open with this device's key",
        );
    }

    /// The first PUK is sealed to the device that creates it alone, and a
    /// rotation to the devices active when it is claimed: a device the chain
    /// adds after the current claim is owed nothing, and its check checks
    /// nothing. After a rotation it is owed the new generation.
    #[test]
    fn a_device_is_owed_an_envelope_only_from_a_claim_that_was_sealed_to_it() {
        let a = device("puk-check owed a");
        let b = device("puk-check owed b");
        let (mut chain, _) = initialised(&a);
        link(&mut chain, &a, "dev-a", device_add(&a, &b, "dev-b"));
        assert_eq!(owed(&b, &chain), None);
        assert_eq!(check(&b, &chain, None).unwrap(), None);

        let old_seed = bytes32(&mut rng("puk-check owed: generation 1 seed"));
        let rotated = rotate_puk(&old_seed, 1, &puk_addresses(&chain).unwrap()).unwrap();
        link(&mut chain, &a, "dev-a", puk_epoch(&rotated.state));
        for (d, env) in [&a, &b].into_iter().zip(&rotated.device_envelopes) {
            let want = OwedPukEnvelope {
                device_id: env.device_id.clone(),
                generation: 2,
            };
            assert_eq!(owed(d, &chain), Some(want.clone()));
            let stored = served(&chain, &env.device_id, 2, env.envelope.clone());
            assert_eq!(check(d, &chain, Some(&stored)).unwrap(), Some(want));
        }
        // The generation-1 envelope `a` still has is not the claimed one now.
        let (_, gen1) = initialised(&a);
        refused_mismatch(check(&a, &chain, Some(&gen1)), "is generation 1");

        // A device added after the rotation's claim waits for the next.
        let c = device("puk-check owed c");
        link(&mut chain, &a, "dev-a", device_add(&a, &c, "dev-c"));
        assert_eq!(owed(&c, &chain), None);
    }

    /// Two claims of one generation with different keys leave no PUK to check
    /// against: refused by name. A chain with no claim owes nothing.
    #[test]
    fn two_claims_of_one_generation_are_refused_and_no_claim_owes_nothing() {
        let a = device("puk-check conflict");
        let mut chain = Vec::new();
        link(
            &mut chain,
            &a,
            "dev-a",
            user_init_payload(&a, "dev-a").unwrap(),
        );
        assert_eq!(owed(&a, &chain), None);
        assert_eq!(check(&a, &chain, None).unwrap(), None);

        let (mut chain, stored) = initialised(&a);
        let other = derive_puk_subkeys(&bytes32(&mut rng("puk-check conflict: other seed")), 1);
        link(&mut chain, &a, "dev-a", puk_epoch(&other));
        match check(&a, &chain, Some(&stored)) {
            Err(CryptoError::SigchainRejected { code, .. }) => {
                assert_eq!(code, "puk_claim_conflict")
            }
            other => panic!("expected puk_claim_conflict, got {other:?}"),
        }
    }

    /// The check is bound to the device's held head like every PUK operation,
    /// and to a device the chain authorises.
    #[test]
    fn the_check_refuses_a_rolled_back_chain_and_an_unauthorised_device() {
        let a = device("puk-check bound");
        let (chain, stored) = initialised(&a);
        let rolled_back = crate::hub_chain::check_puk_envelope_in(
            &a.encryption_seed,
            request_held_at(&chain[..1], &chain),
            &pk(&a),
            &x25519(&a),
            Some(&stored),
        );
        refused_not_extended(rolled_back);
        let outsider = device("puk-check bound: outsider");
        match check(&outsider, &chain, Some(&stored)) {
            Err(CryptoError::SigchainRejected { code, .. }) => assert_eq!(code, "puk_no_address"),
            other => panic!("expected puk_no_address, got {other:?}"),
        }
    }

    /// The served envelope is taken as the server answers it: the fields the
    /// check does not read (`id`, `createdAt`) are ignored.
    #[test]
    fn a_served_envelope_parses_from_the_server_response() {
        let a = device("puk-check parse");
        let (chain, stored) = initialised(&a);
        let mut response = serde_json::to_value(&stored).unwrap();
        response["id"] = "row-1".into();
        response["createdAt"] = "2026-12-25T00:00:00Z".into();
        let parsed: ServedPukEnvelope = serde_json::from_value(response).unwrap();
        assert_eq!(parsed, stored);
        assert!(check(&a, &chain, Some(&parsed)).unwrap().is_some());
    }
}
