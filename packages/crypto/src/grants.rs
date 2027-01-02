//! Grants: a group epoch secret wrapped to one recipient (wire spec §2.8).
//!
//! Grants are rows, not chain links (#2963 §7). Each one wraps the 32-byte
//! epoch secret to a recipient key and is signed by the granting device:
//!
//! ```text
//! grant_aad = lp(L_V2_GROUP_GRANT) ‖ u16be(format) ‖ lp(hub) ‖ group(16) ‖ u32be(epoch)
//!           ‖ u8(rkind) ‖ lp(rkey) ‖ lp(owner_user) ‖ u32be(puk_generation)
//! ct        = HPKE.Seal(suite(format), rkey, info = L_V2_GROUP_GRANT, aad = grant_aad, epoch_sk)
//! sig       = Ed25519(granter_device, L_V2_GRANT_SIG ‖ 0x00 ‖ grant_aad ‖ enc ‖ ct
//!                     ‖ u64be(granter_head_seq) ‖ granter_head_hash)
//! ```
//!
//! `rkind` 1 is a device's X-Wing key, 2 the owner's PUK key (user groups
//! only; every such grant is refused until the user chain anchors a format-2
//! PUK key, #3606), 3 the hub's escrow key. The row carries `rkeyId = H(rkey)`; the key
//! itself is always resolved from the owner's verified user chain or the
//! chain's `escrow_set`, never from the row.
//!
//! **Opening a grant runs four checks, each a named, visible failure:**
//!
//! 1. `grant_rkey_inactive`: the recipient key is not active for its owner.
//! 2. `grant_not_member`: the chain does not place the owner in the group.
//! 3. `grant_unauthorised_granter` / `grant_bad_signature`: the granter device
//!    is not active in its user chain, the head it names is before the epoch's
//!    own link, its user may not manage this group at that head, or the
//!    signature does not verify.
//! 4. `pk_from_sk(epoch_sk)` must be the chain's `pk` for `(group, epoch)` —
//!    what stops a server substituting a key of its own. Seal/upload verification
//!    names `grant_pk_mismatch`; the open boundary returns `decryption_failed`.
//!    `format_mismatch` applies when the grant's format is not the epoch's.
//!
//! The server runs 1–3 on every grant it accepts (#2961 Model 4, A2), and
//! accepts one only from a granter who manages the group, from an active
//! device, at the chain's head ([`verify_grant`]): a stored grant takes its
//! recipient's place for that epoch. Every client runs all four on every grant
//! it adopts.

use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use hpke::rand_core::CryptoRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::errors::CryptoError;
use crate::hpke_envelope::{decode_hex_exact, HpkeEnvelope};
use crate::hub_chain::{ChainHead, GroupState, HubState};
use crate::hub_context::{HubContext, KIND_USER};
use crate::kem;
use crate::labels::{LABEL_V2_GRANT_SIG, LABEL_V2_GROUP_GRANT};
use crate::sealed::{format_u16, hash32, id16, lp, rej};

/// The recipient kinds of §2.8.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RecipientKeyKind {
    Device = 1,
    Puk = 2,
    Escrow = 3,
}

impl RecipientKeyKind {
    pub fn from_u8(v: u8) -> Result<Self, CryptoError> {
        match v {
            1 => Ok(Self::Device),
            2 => Ok(Self::Puk),
            3 => Ok(Self::Escrow),
            _ => Err(rej("unknown_rkind", format!("rkind {v} is not defined"))),
        }
    }
}

/// A grant row (§2.8).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub hub: String,
    pub group: String,
    pub epoch: u32,
    /// The epoch's `format` (§5.6).
    pub format: u32,
    pub rkind: u8,
    /// `hex(H(rkey))`.
    pub rkey_id: String,
    /// The recipient's user; empty for an escrow grant.
    pub owner_user: String,
    /// 0 unless `rkind = 2`.
    pub puk_generation: u32,
    pub enc: String,
    pub ct: String,
    /// The granting device's user (resolved and checked, never trusted).
    pub granter_user: String,
    pub granter_device: String,
    pub granter_head: ChainHead,
    /// The granter's user-chain head at signing: check 3 judges the device
    /// there, never by whether it is still active (§2.8).
    pub granter_user_head: ChainHead,
    pub sig: String,
}

/// Who a grant is for: the key kind, the key, and its owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantRecipient {
    pub rkind: u8,
    /// The recipient KEM public key, hex.
    pub rkey: String,
    /// Empty for an escrow grant.
    #[serde(default)]
    pub owner_user: String,
    #[serde(default)]
    pub puk_generation: u32,
}

fn sha256(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}

#[allow(clippy::too_many_arguments)]
fn grant_aad(
    format: u32,
    hub: &str,
    group: &[u8; 16],
    epoch: u32,
    rkind: RecipientKeyKind,
    rkey: &[u8],
    owner_user: &str,
    puk_generation: u32,
) -> Result<Vec<u8>, CryptoError> {
    crate::id_profile::check_id("hub", hub)?;
    let mut a = Vec::with_capacity(rkey.len() + 160);
    lp(&mut a, LABEL_V2_GROUP_GRANT.as_bytes())?;
    a.extend_from_slice(&format_u16(format)?.to_be_bytes());
    lp(&mut a, hub.as_bytes())?;
    a.extend_from_slice(group);
    a.extend_from_slice(&epoch.to_be_bytes());
    a.push(rkind as u8);
    lp(&mut a, rkey)?;
    lp(&mut a, owner_user.as_bytes())?;
    let puk_gen = if rkind == RecipientKeyKind::Puk {
        puk_generation
    } else {
        0
    };
    a.extend_from_slice(&puk_gen.to_be_bytes());
    Ok(a)
}

fn signing_message(
    aad: &[u8],
    enc: &[u8],
    ct: &[u8],
    head: &ChainHead,
    user_head: &ChainHead,
) -> Result<Vec<u8>, CryptoError> {
    let head_hash = hash32("granterHead.hash", &head.hash)?;
    let user_head_hash = hash32("granterUserHead.hash", &user_head.hash)?;
    let mut m =
        Vec::with_capacity(LABEL_V2_GRANT_SIG.len() + 1 + aad.len() + enc.len() + ct.len() + 80);
    m.extend_from_slice(LABEL_V2_GRANT_SIG.as_bytes());
    m.push(0);
    m.extend_from_slice(aad);
    m.extend_from_slice(enc);
    m.extend_from_slice(ct);
    m.extend_from_slice(&head.seq.to_be_bytes());
    m.extend_from_slice(&head_hash);
    m.extend_from_slice(&user_head.seq.to_be_bytes());
    m.extend_from_slice(&user_head_hash);
    Ok(m)
}

/// Resolve the recipient key of `rkind` for `owner_user` from the chain,
/// matching `rkey_id` (check 1). Returns the key bytes.
fn resolve_rkey(
    ctx: &HubContext,
    group: &str,
    epoch: u64,
    format: u32,
    rkind: RecipientKeyKind,
    rkey_id: &[u8; 32],
    owner_user: &str,
) -> Result<Vec<u8>, CryptoError> {
    let inactive = |d: String| rej("grant_rkey_inactive", d);
    match rkind {
        RecipientKeyKind::Device => {
            let st = ctx
                .user_state(owner_user)
                .map_err(|e| inactive(format!("{owner_user}'s user chain does not verify: {e}")))?;
            for k in &st.active_device_keys {
                if u32::from(k.format) != format {
                    continue;
                }
                let bytes = kem::decode_pk(format, &k.encryption_pubkey)?;
                if crate::ct_hex_eq(&hex::encode(sha256(&bytes)), &hex::encode(rkey_id)) {
                    return Ok(bytes);
                }
            }
            Err(inactive(format!(
                "the recipient key is not an active device of {owner_user}"
            )))
        }
        RecipientKeyKind::Puk => {
            if ctx.group(group)?.kind != KIND_USER {
                return Err(rej(
                    "grant_rkind_kind",
                    "a PUK grant is only for a user group",
                ));
            }
            // The user sigchain anchors no format-2 PUK key yet (the PUK is
            // X25519 and its links name no X-Wing key), so no PUK grant can
            // pass check 1. Refused by name, never skipped.
            Err(inactive(format!(
                "{owner_user}'s user chain anchors no format-{format} PUK key"
            )))
        }
        RecipientKeyKind::Escrow => {
            if !owner_user.is_empty() {
                return Err(rej("grant_rkind_kind", "an escrow grant has no owner user"));
            }
            let named = ctx.epoch(group, epoch)?.escrow.clone();
            let escrow = ctx.state().escrow.as_ref();
            match (named, escrow) {
                (Some(h), Some(e))
                    if crate::ct_hex_eq(&h, &e.hash)
                        && crate::ct_hex_eq(&h, &hex::encode(rkey_id)) =>
                {
                    if e.format != u64::from(format) {
                        return Err(rej(
                            "format_mismatch",
                            "the escrow key is of another format",
                        ));
                    }
                    kem::decode_pk(format, &e.pk)
                }
                _ => Err(inactive(format!(
                    "epoch {epoch} of group {group} does not name the escrow key in force"
                ))),
            }
        }
    }
}

/// Check 2: the chain places `owner_user` in `group`.
fn check_member(
    ctx: &HubContext,
    group: &str,
    rkind: RecipientKeyKind,
    owner_user: &str,
) -> Result<(), CryptoError> {
    if rkind == RecipientKeyKind::Escrow {
        // Escrow joins every group (#2963 §5).
        return Ok(());
    }
    if ctx.is_member(group, owner_user)? {
        Ok(())
    } else {
        Err(rej(
            "grant_not_member",
            format!("the chain does not place {owner_user} in group {group}"),
        ))
    }
}

/// Whether `user` may grant epoch `epoch` of `g` to `owner` (empty for the
/// escrow key) in `state`: a user group's own subject; for the rest a role
/// manager, or the founder during the bootstrap, or the member who signed that
/// epoch's removal rotation (#3609) while the state still lists them in the
/// group — their device made the secret, so it is theirs to hand on, but only
/// to the members it was made for (the group's members at its link) and the
/// escrow key it names. Whoever joins after is a role manager's to grant.
fn manages_group(
    ctx: &HubContext,
    state: &HubState,
    g: &GroupState,
    epoch: u32,
    user: &str,
    owner: &str,
) -> bool {
    if g.kind == KIND_USER {
        return g.subject == user;
    }
    if let Some(made) = ctx.verified.member_epoch(&g.group, u64::from(epoch)) {
        if made.signer == user
            && (owner.is_empty() || made.made_for.iter().any(|m| m == owner))
            && state
                .groups
                .iter()
                .any(|x| x.group == g.group && x.members.iter().any(|m| m == user))
        {
            return true;
        }
    }
    (state.bootstrap == 1 && state.founder == user)
        || state.members.iter().any(|m| {
            m.user == user
                && m.permissions
                    .iter()
                    .any(|p| p == crate::hub_chain::role_management_permission())
        })
}

/// Check 3, both halves judged where the grant was signed: `granter_device`
/// is active in `granter_user`'s chain at `user_head`
/// ([`HubContext::signer_state_at`]), and `granter_user` may manage `group`
/// at `head`, which is not before the link that made `epoch`: a head from
/// before it says nothing about who may grant it. A later removal of the
/// device or the user does not reach back: grants it signed while entitled
/// stay openable.
#[allow(clippy::too_many_arguments)]
fn check_granter(
    ctx: &HubContext,
    group: &str,
    epoch: u32,
    owner: &str,
    granter_user: &str,
    granter_device: &str,
    head: &ChainHead,
    user_head: &ChainHead,
) -> Result<(), CryptoError> {
    let unauth = |d: String| rej("grant_unauthorised_granter", d);
    let at = ctx.signer_state_at(granter_user, granter_device, user_head, head, unauth)?;
    let made = ctx.epoch(group, u64::from(epoch))?.seq;
    if head.seq < made {
        return Err(unauth(format!(
            "the grant names seq {}, before epoch {epoch} of group {group} was made at seq {made}",
            head.seq
        )));
    }
    if manages_group(ctx, &at, ctx.group(group)?, epoch, granter_user, owner) {
        Ok(())
    } else {
        Err(unauth(format!(
            "{granter_user} may not manage group {group} at seq {} for {}",
            head.seq,
            if owner.is_empty() {
                "the escrow key"
            } else {
                owner
            }
        )))
    }
}

fn verifying_key(hex_str: &str) -> Result<VerifyingKey, CryptoError> {
    let b = decode_hex_exact("granterDevice", hex_str, 32)?;
    let arr: [u8; 32] = b
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::InvalidPublicKey)?;
    VerifyingKey::from_bytes(&arr).map_err(|_| CryptoError::InvalidPublicKey)
}

/// The grant AAD, rebuilt from the chain-resolved key.
struct Decoded {
    aad: Vec<u8>,
}

/// Checks 1–3 and the signature (the server's half, §2.8; #2961 Model 4).
fn verify_inner(ctx: &HubContext, g: &Grant) -> Result<Decoded, CryptoError> {
    if g.hub != ctx.hub() {
        return Err(rej("grant_wrong_hub", "the grant names another hub"));
    }
    let group = id16("group", &g.group)?;
    let rkind = RecipientKeyKind::from_u8(g.rkind)?;
    let rkey_id = hash32("rkeyId", &g.rkey_id)?;
    let e = ctx.epoch(&g.group, u64::from(g.epoch))?;
    if e.format != u64::from(g.format) {
        return Err(rej(
            "format_mismatch",
            format!("the grant says format {}, the epoch {}", g.format, e.format),
        ));
    }
    let rkey = resolve_rkey(
        ctx,
        &g.group,
        u64::from(g.epoch),
        g.format,
        rkind,
        &rkey_id,
        &g.owner_user,
    )?;
    check_member(ctx, &g.group, rkind, &g.owner_user)?;
    check_granter(
        ctx,
        &g.group,
        g.epoch,
        &g.owner_user,
        &g.granter_user,
        &g.granter_device,
        &g.granter_head,
        &g.granter_user_head,
    )?;
    let aad = grant_aad(
        g.format,
        &g.hub,
        &group,
        g.epoch,
        rkind,
        &rkey,
        &g.owner_user,
        g.puk_generation,
    )?;
    let enc = decode_hex_exact("enc", &g.enc, kem::enc_len(g.format)?)?;
    let ct = decode_hex_exact("ct", &g.ct, crate::hpke_envelope::KEY_WRAP_CT_LEN)?;
    let msg = signing_message(&aad, &enc, &ct, &g.granter_head, &g.granter_user_head)?;
    let vk = verifying_key(&g.granter_device)
        .map_err(|_| rej("grant_bad_signature", "granterDevice is not an Ed25519 key"))?;
    let sig = decode_hex_exact("sig", &g.sig, 64).map_err(|_| {
        rej(
            "grant_bad_signature",
            "sig must be 64 bytes of lowercase hex",
        )
    })?;
    let arr: [u8; 64] = sig
        .as_slice()
        .try_into()
        .map_err(|_| rej("grant_bad_signature", "sig length"))?;
    vk.verify_strict(&msg, &ed25519_dalek::Signature::from_bytes(&arr))
        .map_err(|_| rej("grant_bad_signature", "the grant signature does not verify"))?;
    Ok(Decoded { aad })
}

/// Checks 1–3 and the signature, and — because storing a grant is a write that
/// takes its recipient's place for the epoch — that the granter could sign it
/// now: `granterDevice` is still an active device of `granterUser`, who still
/// manages the group at this chain's head. Grants stored before either ended
/// stay openable (check 3 judges them where they were signed), but no new one
/// is accepted, whatever head it pins. The server runs this before storing a
/// grant.
pub fn verify_grant(ctx: &HubContext, grant: &Grant) -> Result<(), CryptoError> {
    verify_inner(ctx, grant)?;
    let ended = if !ctx.device_active_now(&grant.granter_user, &grant.granter_device) {
        format!(
            "{} is no longer an active device of {}",
            grant.granter_device, grant.granter_user
        )
    } else if !manages_group(
        ctx,
        ctx.state(),
        ctx.group(&grant.group)?,
        grant.epoch,
        &grant.granter_user,
        &grant.owner_user,
    ) {
        format!(
            "{} no longer manages group {} for {}",
            grant.granter_user,
            grant.group,
            if grant.owner_user.is_empty() {
                "the escrow key"
            } else {
                &grant.owner_user
            }
        )
    } else {
        return Ok(());
    };
    Err(rej(
        "grant_unauthorised_granter",
        format!("{ended}: it writes no new grant"),
    ))
}

/// Check 4: the opened secret is the chain's key for `(group, epoch)`.
fn check_pk(
    ctx: &HubContext,
    group: &str,
    epoch: u32,
    format: u32,
    sk: &[u8; 32],
) -> Result<(), CryptoError> {
    let e = ctx.epoch(group, u64::from(epoch))?;
    let pk = kem::pk_hex_from_sk(format, sk)?;
    if !crate::ct_hex_eq(&pk, &e.pk) {
        return Err(rej(
            "grant_pk_mismatch",
            format!("the granted secret is not the chain's key for epoch {epoch} of group {group}"),
        ));
    }
    Ok(())
}

/// Verify a grant (checks 1–3), open it with the recipient's secret, and run
/// check 4. Returns the epoch secret.
pub fn open_grant(
    ctx: &HubContext,
    grant: &Grant,
    recipient_sk: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let d = verify_inner(ctx, grant)?;
    let env = HpkeEnvelope {
        enc: grant.enc.clone(),
        ct: grant.ct.clone(),
    };
    let sk = kem::open_key(
        grant.format,
        recipient_sk,
        LABEL_V2_GROUP_GRANT,
        &d.aad,
        &env,
    )?;
    check_pk(ctx, &grant.group, grant.epoch, grant.format, &sk).map_err(|e| {
        if e.code() == "grant_pk_mismatch" {
            CryptoError::DecryptionFailed
        } else {
            e
        }
    })?;
    Ok(sk)
}

/// Make a grant of `(group, epoch)`'s secret to `to`, signed by this device
/// at the context's head. Refuses a secret that is not the chain's key, and
/// any grant that would fail checks 1–3: the crate never writes a grant a
/// verifier would refuse.
pub fn seal_grant(
    ctx: &HubContext,
    granter_user: &str,
    granter: &SigningKey,
    group: &str,
    epoch: u32,
    epoch_sk: &[u8; 32],
    to: &GrantRecipient,
) -> Result<Grant, CryptoError> {
    crate::rng::with_os_rng(|rng| {
        seal_grant_with_rng(ctx, granter_user, granter, group, epoch, epoch_sk, to, rng)
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_grant_with_rng<R: CryptoRng>(
    ctx: &HubContext,
    granter_user: &str,
    granter: &SigningKey,
    group: &str,
    epoch: u32,
    epoch_sk: &[u8; 32],
    to: &GrantRecipient,
    rng: &mut R,
) -> Result<Grant, CryptoError> {
    let e = ctx.epoch(group, u64::from(epoch))?;
    let format = u32::try_from(e.format).map_err(|_| rej("unknown_format", "format > u32"))?;
    check_pk(ctx, group, epoch, format, epoch_sk)?;
    let group_b = id16("group", group)?;
    let rkind = RecipientKeyKind::from_u8(to.rkind)?;
    let rkey = kem::decode_pk(format, &to.rkey)?;
    let rkey_id = sha256(&rkey);
    let resolved = resolve_rkey(
        ctx,
        group,
        u64::from(epoch),
        format,
        rkind,
        &rkey_id,
        &to.owner_user,
    )?;
    debug_assert_eq!(resolved, rkey);
    check_member(ctx, group, rkind, &to.owner_user)?;
    let device = hex::encode(granter.verifying_key().to_bytes());
    let head = ctx.head().clone();
    let user_head = ctx
        .own_user_head(granter_user)
        .map_err(|e| rej("grant_unauthorised_granter", e.to_string()))?;
    check_granter(
        ctx,
        group,
        epoch,
        &to.owner_user,
        granter_user,
        &device,
        &head,
        &user_head,
    )?;
    let aad = grant_aad(
        format,
        ctx.hub(),
        &group_b,
        epoch,
        rkind,
        &rkey,
        &to.owner_user,
        to.puk_generation,
    )?;
    let env = kem::seal_with_rng(format, &to.rkey, LABEL_V2_GROUP_GRANT, &aad, epoch_sk, rng)?;
    let enc = hex::decode(&env.enc)?;
    let ct = hex::decode(&env.ct)?;
    let msg = signing_message(&aad, &enc, &ct, &head, &user_head)?;
    let sig = hex::encode(granter.sign(&msg).to_bytes());
    Ok(Grant {
        hub: ctx.hub().to_string(),
        group: group.to_string(),
        epoch,
        format,
        rkind: to.rkind,
        rkey_id: hex::encode(rkey_id),
        owner_user: to.owner_user.clone(),
        puk_generation: if rkind == RecipientKeyKind::Puk {
            to.puk_generation
        } else {
            0
        },
        enc: env.enc,
        ct: env.ct,
        granter_user: granter_user.to_string(),
        granter_device: device,
        granter_head: head,
        granter_user_head: user_head,
        sig,
    })
}

/// Whether a [`seal_grant`] error refuses that one grant — its recipient
/// (checks 1 and 2) or the secret it would carry (check 4) — so that a job
/// writing many records it and goes on. Every other error is about the
/// caller's inputs, the granter's authority (check 3) among them.
pub(crate) fn refuses_one_grant(e: &CryptoError) -> bool {
    matches!(
        e.code(),
        "grant_rkey_inactive"
            | "grant_not_member"
            | "grant_rkind_kind"
            | "grant_pk_mismatch"
            | "format_mismatch"
    )
}

/// `hex(H(rkey))` for a recipient key, so hosts index grants without hashing.
pub fn rkey_id(format: u32, rkey_hex: &str) -> Result<String, CryptoError> {
    Ok(hex::encode(sha256(&kem::decode_pk(format, rkey_hex)?)))
}

/// Test support: a grant no conforming writer produces (a substituted secret
/// under a valid signature), for check-4 tests and vectors.
#[cfg(test)]
pub(crate) mod tests_support {
    use super::*;
    use crate::device_keys::DeviceSecrets;

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn aad(
        format: u32,
        hub: &str,
        group: &[u8; 16],
        epoch: u32,
        rkind: RecipientKeyKind,
        rkey: &[u8],
        owner_user: &str,
        puk_generation: u32,
    ) -> Vec<u8> {
        grant_aad(
            format,
            hub,
            group,
            epoch,
            rkind,
            rkey,
            owner_user,
            puk_generation,
        )
        .unwrap()
    }

    pub(crate) fn message(
        aad: &[u8],
        enc: &[u8],
        ct: &[u8],
        head: &ChainHead,
        user_head: &ChainHead,
    ) -> Vec<u8> {
        signing_message(aad, enc, ct, head, user_head).unwrap()
    }

    /// `grant` re-signed by `signer`, pinning `head` and `user_head`: a grant
    /// a device signs with whatever pins it chooses, for check-3 tests.
    pub(crate) fn resign(
        ctx: &HubContext,
        grant: &Grant,
        signer: &DeviceSecrets,
        head: &ChainHead,
        user_head: &ChainHead,
    ) -> Grant {
        let group = id16("group", &grant.group).unwrap();
        let rkind = RecipientKeyKind::from_u8(grant.rkind).unwrap();
        let rkey = resolve_rkey(
            ctx,
            &grant.group,
            u64::from(grant.epoch),
            grant.format,
            rkind,
            &hash32("rkeyId", &grant.rkey_id).unwrap(),
            &grant.owner_user,
        )
        .unwrap();
        let aad = grant_aad(
            grant.format,
            &grant.hub,
            &group,
            grant.epoch,
            rkind,
            &rkey,
            &grant.owner_user,
            grant.puk_generation,
        )
        .unwrap();
        let enc = hex::decode(&grant.enc).unwrap();
        let ct = hex::decode(&grant.ct).unwrap();
        let msg = signing_message(&aad, &enc, &ct, head, user_head).unwrap();
        Grant {
            granter_device: hex::encode(signer.signing_pubkey().to_bytes()),
            granter_head: head.clone(),
            granter_user_head: user_head.clone(),
            sig: hex::encode(signer.signing_key().sign(&msg).to_bytes()),
            ..grant.clone()
        }
    }

    pub(crate) fn forge<R: CryptoRng>(
        ctx: &HubContext,
        honest: &Grant,
        granter: &DeviceSecrets,
        secret: &[u8; 32],
        rng: &mut R,
    ) -> Grant {
        let group = id16("group", &honest.group).unwrap();
        let rkey = kem::decode_pk(honest.format, &hex::encode(granter.kem_pubkey())).unwrap();
        let aad = grant_aad(
            honest.format,
            &honest.hub,
            &group,
            honest.epoch,
            RecipientKeyKind::from_u8(honest.rkind).unwrap(),
            &rkey,
            &honest.owner_user,
            honest.puk_generation,
        )
        .unwrap();
        let env = kem::seal_with_rng(
            honest.format,
            &hex::encode(&rkey),
            LABEL_V2_GROUP_GRANT,
            &aad,
            secret,
            rng,
        )
        .unwrap();
        let enc = hex::decode(&env.enc).unwrap();
        let ct = hex::decode(&env.ct).unwrap();
        let msg = signing_message(
            &aad,
            &enc,
            &ct,
            &honest.granter_head,
            &honest.granter_user_head,
        )
        .unwrap();
        let _ = ctx;
        Grant {
            enc: env.enc,
            ct: env.ct,
            sig: hex::encode(granter.signing_key().sign(&msg).to_bytes()),
            ..honest.clone()
        }
    }
}
