//! Thread keys (wire spec §2.7): one KEM keypair per conversation generation.
//!
//! - `rid = H(lp(L_V2_THREAD_ID) ‖ lp(hub) ‖ lp(doc))[..16]` names the thread
//!   in every header sealed to it (`hk = 2`, `epoch` = the generation).
//! - Each generation is published as a **record**
//!   `{thread, gen, format, pk, signer, signerUser, head, signerUserHead, sig}`, signed
//!   `Ed25519(device, L_V2_THREAD_KEY_SIG ‖ 0x00 ‖ u16be(format) ‖ lp(hub) ‖ lp(doc) ‖ u32be(gen) ‖ pk
//!   ‖ u64be(head.seq) ‖ head.hash ‖ u64be(signerUserHead.seq) ‖ signerUserHead.hash)`.
//!   The two heads are where the signer is judged ([`verify_record`]): a later
//!   removal of the device or the user does not reach back into history.
//! - Its readers always include `admins` at that group's current epoch
//!   ([`check_admin_reader`], `thread_admins_omitted`): an admin can always
//!   read what a user creates.
//! - The generation's secret is the `thread_key` tier of the conversation,
//!   sealed with [`crate::sealed`] to `responders` and `admins` (or, after a
//!   claim, the claimant's user group and `admins`). Its document is
//!   `(hub, "thread-key", thread, schema_version = gen)`, so every generation's
//!   secret is bound to its own number.
//!
//! **Generation 1 is server-minted** so inbound messages can be sealed before
//! any client has seen the thread. Its record has `signer: null`. Four rules:
//!
//! 1. [`mint_generation_1`] mints, seals and zeroises in one call and returns
//!    only the public key, the record and the sealed tier
//!    (`thread-gen1-secret-never-leaves-crate`: [`MintedGeneration1`] has no
//!    secret to return).
//! 2. A client seals nothing to an unsigned generation:
//!    [`client_thread_recipient`] refuses it (`thread_unsigned_seal`).
//! 3. The first client to open the thread mints generation 2
//!    ([`mint_generation`]), and every claim or transfer mints the next.
//! 4. An unsigned generation after 1 is refused (`thread_unsigned_generation`).

use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use hpke::rand_core::CryptoRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::errors::CryptoError;
use crate::hpke_envelope::{decode_hex_exact, OsRng};
use crate::hub_chain::ChainHead;
use crate::hub_context::HubContext;
use crate::hub_context::{KIND_PURPOSE, KIND_USER};
use crate::kem;
use crate::labels::{LABEL_V2_THREAD_ID, LABEL_V2_THREAD_KEY_SIG};
use crate::sealed::{
    self, format_u16, hash32, lp, rej, DocRef, Header, HeaderKind, ReaderSecret, Recipient,
    SealedTier, Tier,
};

/// The type of the document a thread key's secret is a tier of.
pub const THREAD_KEY_TYPE: &str = "thread-key";

/// The reader purpose every generation is sealed to (§2.7): `admins`.
pub const ADMINS_PURPOSE: &str = "admin";

/// The subject prefix of a channel's responders purpose group, the readers of
/// an unclaimed thread (§2.7; `respondersGroup` in
/// `packages/protocol/schemas/sealed.ts`).
pub const RESPONDERS_PURPOSE_PREFIX: &str = "perm:conversations:claim-";

/// A thread-key generation record (§2.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GenerationRecord {
    /// The conversation (or call) document id.
    pub thread: String,
    pub gen: u32,
    pub format: u32,
    /// The generation's KEM public key, hex.
    pub pk: String,
    /// The signing device's Ed25519 key; `None` only for generation 1.
    pub signer: Option<String>,
    /// The signing device's user, resolved against its user chain.
    pub signer_user: Option<String>,
    /// The hub-chain head the signer minted at: its permission is judged
    /// there. `None` only for generation 1.
    #[serde(default)]
    pub head: Option<ChainHead>,
    /// The signer's user-chain head at signing: its device is judged there.
    /// `None` only for generation 1.
    #[serde(default)]
    pub signer_user_head: Option<ChainHead>,
    pub sig: Option<String>,
}

/// A thread-key generation: its record and its sealed secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Generation {
    pub record: GenerationRecord,
    pub sealed: SealedTier,
}

/// What the server's generation-1 mint returns: no secret, by construction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MintedGeneration1 {
    pub pk: String,
    pub record: GenerationRecord,
    pub sealed: SealedTier,
}

/// `rid` of the thread for `doc` in `hub`, hex.
pub fn thread_rid(hub: &str, doc: &str) -> Result<String, CryptoError> {
    crate::id_profile::check_id("hub", hub)?;
    crate::id_profile::check_id("thread", doc)?;
    let mut m = Vec::with_capacity(128);
    lp(&mut m, LABEL_V2_THREAD_ID.as_bytes())?;
    lp(&mut m, hub.as_bytes())?;
    lp(&mut m, doc.as_bytes())?;
    Ok(hex::encode(&Sha256::digest(&m)[..16]))
}

fn signing_message(
    hub: &str,
    rec: &GenerationRecord,
    head: &ChainHead,
    user_head: &ChainHead,
) -> Result<Vec<u8>, CryptoError> {
    let pk = kem::decode_pk(rec.format, &rec.pk)?;
    let mut m = Vec::with_capacity(pk.len() + 240);
    m.extend_from_slice(LABEL_V2_THREAD_KEY_SIG.as_bytes());
    m.push(0);
    m.extend_from_slice(&format_u16(rec.format)?.to_be_bytes());
    lp(&mut m, hub.as_bytes())?;
    lp(&mut m, rec.thread.as_bytes())?;
    m.extend_from_slice(&rec.gen.to_be_bytes());
    m.extend_from_slice(&pk);
    m.extend_from_slice(&head.seq.to_be_bytes());
    m.extend_from_slice(&hash32("head.hash", &head.hash)?);
    m.extend_from_slice(&user_head.seq.to_be_bytes());
    m.extend_from_slice(&hash32("signerUserHead.hash", &user_head.hash)?);
    Ok(m)
}

fn key_doc(hub: &str, thread: &str, gen: u32) -> DocRef {
    DocRef {
        hub: hub.to_string(),
        type_ref: THREAD_KEY_TYPE.to_string(),
        doc: thread.to_string(),
        schema_version: gen,
        thread: None,
    }
}

/// The signed half of a record: its signer, user, heads and signature, or
/// `None` for the unsigned generation 1 (`thread_unsigned_generation` for an
/// unsigned later one).
struct Signed<'a> {
    signer: &'a str,
    user: &'a str,
    head: &'a ChainHead,
    user_head: &'a ChainHead,
    sig: &'a str,
}

fn signed_part(rec: &GenerationRecord) -> Result<Option<Signed<'_>>, CryptoError> {
    match (
        &rec.signer,
        &rec.signer_user,
        &rec.head,
        &rec.signer_user_head,
        &rec.sig,
    ) {
        (None, None, None, None, None) if rec.gen == 1 => Ok(None),
        (None, _, _, _, _) => Err(rej(
            "thread_unsigned_generation",
            format!(
                "generation {} carries no signer; only generation 1 may",
                rec.gen
            ),
        )),
        (Some(signer), Some(user), Some(head), Some(user_head), Some(sig)) => Ok(Some(Signed {
            signer,
            user,
            head,
            user_head,
            sig,
        })),
        _ => Err(rej(
            "thread_bad_signature",
            "a signed record names signer, signerUser, head, signerUserHead and sig",
        )),
    }
}

/// Verify a generation record against the row's format and, for a signed
/// generation, its signature and its signer **at the point it signed**: the
/// signer is an active device of `signerUser` at the `signerUserHead` it pins
/// ([`HubContext::signer_state_at`]), and `signerUser` holds a hub permission
/// in the chain-derived state at the `head` it pins
/// ([`crate::hub_chain::HubState::holds_permissions`]). A device revoked, or a
/// member whose role was revoked, before signing is refused
/// (`thread_unauthorised_signer`); one removed AFTER signing is not — the
/// thread's history stays readable. Whether anything new may be sealed to the
/// generation is [`check_signer_current`]'s question; ordering against what a
/// reader already holds is [`check_follows`].
pub fn verify_record(
    ctx: &HubContext,
    rec: &GenerationRecord,
    row_format: u32,
) -> Result<(), CryptoError> {
    if rec.format != row_format {
        return Err(rej(
            "format_mismatch",
            format!(
                "the record says format {}, the row {row_format}",
                rec.format
            ),
        ));
    }
    kem::decode_pk(rec.format, &rec.pk)?;
    if rec.gen == 0 {
        return Err(rej("thread_generation_gap", "generations start at 1"));
    }
    let Some(sd) = signed_part(rec)? else {
        return Ok(());
    };
    let bad = |d: &str| rej("thread_bad_signature", d.to_string());
    let vk_b = decode_hex_exact("signer", sd.signer, 32)
        .map_err(|_| bad("signer is not an Ed25519 key"))?;
    let vk_arr: [u8; 32] = vk_b
        .as_slice()
        .try_into()
        .map_err(|_| bad("signer length"))?;
    let vk = VerifyingKey::from_bytes(&vk_arr).map_err(|_| bad("signer is not an Ed25519 key"))?;
    let sig_b =
        decode_hex_exact("sig", sd.sig, 64).map_err(|_| bad("sig must be 64 bytes of hex"))?;
    let sig_arr: [u8; 64] = sig_b.as_slice().try_into().map_err(|_| bad("sig length"))?;
    vk.verify_strict(
        &signing_message(ctx.hub(), rec, sd.head, sd.user_head)?,
        &ed25519_dalek::Signature::from_bytes(&sig_arr),
    )
    .map_err(|_| bad("the generation signature does not verify"))?;
    let unauth = |d: String| rej("thread_unauthorised_signer", d);
    let at = ctx.signer_state_at(sd.user, sd.signer, sd.user_head, sd.head, unauth)?;
    if !at.holds_permissions(sd.user) {
        return Err(unauth(format!(
            "{} held no hub permission at seq {}, where it signed generation {}",
            sd.user, sd.head.seq, rec.gen
        )));
    }
    Ok(())
}

/// Rule 5 for a READER, judged in the chain-derived state at the `head` the
/// record pins — where it signed, like [`verify_record`], so the thread's
/// history stays adoptable after the signer leaves a group:
///
/// - the generation's `thread_key` tier has one of the reader sets §2.7
///   allows: `admins`, and at most one other group, which is a channel's
///   responders ([`RESPONDERS_PURPOSE_PREFIX`]) or a user group (the
///   claimant's). Its headers are not signed, so without this a signer who
///   reads none of the thread's groups could add a header to a group of their
///   own. Which of those groups the thread's state names is the caller's to
///   compare; the crate does not know the conversation;
/// - `signerUser` is a member of one of those groups. A hub member who reads
///   none of a thread's groups may not choose its key.
///
/// Either failure is `thread_unauthorised_signer`. The crate's mint and the
/// server's write guard ask the membership question of the CURRENT state
/// (`thread_mint_not_reader`); this is the check a client makes for itself on
/// adoption, never trusting that the server applied it. Groups are counted
/// once however many epochs' headers name them. Call it on a record
/// [`verify_record`] has accepted.
pub fn check_signer_reads(ctx: &HubContext, generation: &Generation) -> Result<(), CryptoError> {
    let Some(sd) = signed_part(&generation.record)? else {
        return Ok(());
    };
    let gen = generation.record.gen;
    let unauth = |d: String| rej("thread_unauthorised_signer", d);
    let at = ctx.state_at(sd.head)?;
    let mut groups: Vec<&crate::hub_chain::GroupState> = Vec::new();
    for h in &generation.sealed.headers {
        let g = (h.hk == HeaderKind::Group as u8 && h.tier == Tier::ThreadKey as u8)
            .then(|| at.groups.iter().find(|g| crate::ct_hex_eq(&g.group, &h.rid)))
            .flatten()
            .ok_or_else(|| {
                unauth(format!(
                    "generation {gen}'s thread key is sealed to something other than a group of the chain at seq {}",
                    sd.head.seq
                ))
            })?;
        if !groups.iter().any(|x| x.group == g.group) {
            groups.push(g);
        }
    }
    let is_admins =
        |g: &crate::hub_chain::GroupState| g.kind == KIND_PURPOSE && g.subject == ADMINS_PURPOSE;
    let others: Vec<_> = groups.iter().filter(|g| !is_admins(g)).collect();
    let shaped = groups.iter().any(|g| is_admins(g))
        && match others.as_slice() {
            [] => true,
            [g] => {
                g.kind == KIND_USER
                    || (g.kind == KIND_PURPOSE && g.subject.starts_with(RESPONDERS_PURPOSE_PREFIX))
            }
            _ => false,
        };
    if !shaped {
        return Err(unauth(format!(
            "generation {gen}'s thread key is sealed to {} group(s), not admins and at most one responders or user group",
            groups.len()
        )));
    }
    if !groups
        .iter()
        .any(|g| g.members.iter().any(|m| m == sd.user))
    {
        return Err(unauth(format!(
            "{} read none of generation {gen}'s groups at seq {}, where it signed it",
            sd.user, sd.head.seq
        )));
    }
    Ok(())
}

/// Whether anything NEW may be sealed to a verified generation: its signer
/// holds the secret, so a signer whose device has since been removed, or whose
/// role has since been revoked, is refused (`thread_signer_revoked`) — as a
/// write, judged now. Reading the generation's history is unaffected
/// ([`verify_record`]). The unsigned generation 1 has no signer to ask about.
pub fn check_signer_current(ctx: &HubContext, rec: &GenerationRecord) -> Result<(), CryptoError> {
    let Some(sd) = signed_part(rec)? else {
        return Ok(());
    };
    if !ctx.device_active_now(sd.user, sd.signer) {
        return Err(rej(
            "thread_signer_revoked",
            format!(
                "generation {}'s signer is no longer an active device of {}: seal to the next generation",
                rec.gen, sd.user
            ),
        ));
    }
    if !ctx.verified.holds_permissions(sd.user) {
        return Err(rej(
            "thread_signer_revoked",
            format!(
                "generation {}'s signer {} no longer holds a hub permission: seal to the next generation",
                rec.gen, sd.user
            ),
        ));
    }
    Ok(())
}

/// Refuse a generation's `thread_key` tier unless it carries a header for
/// `admins` at that group's current epoch (`thread_admins_omitted`): the
/// standing invariant that an admin can always read what a user creates. The
/// crate refuses to mint such a generation, and the server refuses to store
/// one.
pub fn check_admin_reader(ctx: &HubContext, headers: &[Header]) -> Result<(), CryptoError> {
    let omitted = |d: String| rej("thread_admins_omitted", d);
    let admins = ctx
        .verified
        .group_for(KIND_PURPOSE, ADMINS_PURPOSE)
        .ok_or_else(|| {
            omitted("the chain declares no admins group to seal the thread key to".into())
        })?;
    let sealed_to_admins = headers.iter().any(|h| {
        h.hk == HeaderKind::Group as u8
            && h.tier == Tier::ThreadKey as u8
            && u64::from(h.epoch) == admins.epoch
            && crate::ct_hex_eq(&h.rid, &admins.group)
    });
    if sealed_to_admins {
        Ok(())
    } else {
        Err(omitted(format!(
            "the thread key is not sealed to admins ({}) at its current epoch {}",
            admins.group, admins.epoch
        )))
    }
}

/// Refuse a generation that does not directly follow `prev_gen`.
pub fn check_follows(rec: &GenerationRecord, prev_gen: u32) -> Result<(), CryptoError> {
    if rec.gen != prev_gen + 1 {
        return Err(rej(
            "thread_generation_gap",
            format!("generation {} does not follow {prev_gen}", rec.gen),
        ));
    }
    Ok(())
}

fn recipient_of(hub: &str, rec: &GenerationRecord) -> Result<Recipient, CryptoError> {
    Ok(Recipient {
        hk: HeaderKind::Thread as u8,
        rid: thread_rid(hub, &rec.thread)?,
        epoch: rec.gen,
        format: rec.format,
        pk: rec.pk.clone(),
    })
}

/// The header recipient for a CLIENT seal to a thread: only a signed
/// generation (rule 2) that verifies and whose signer is still entitled to
/// hold its secret ([`verify_record`], [`check_signer_current`]).
pub fn client_thread_recipient(
    ctx: &HubContext,
    rec: &GenerationRecord,
    row_format: u32,
) -> Result<Recipient, CryptoError> {
    verify_record(ctx, rec, row_format)?;
    if rec.signer.is_none() {
        return Err(rej(
            "thread_unsigned_seal",
            format!(
                "a client seals nothing to the unsigned generation {}",
                rec.gen
            ),
        ));
    }
    check_signer_current(ctx, rec)?;
    recipient_of(ctx.hub(), rec)
}

/// The header recipient for a SERVER seal of inbound carrier content: the
/// thread's current generation, signed or the server-minted generation 1,
/// verified, and with a signer still entitled to hold its secret.
pub fn server_thread_recipient(
    ctx: &HubContext,
    rec: &GenerationRecord,
    row_format: u32,
) -> Result<Recipient, CryptoError> {
    verify_record(ctx, rec, row_format)?;
    check_signer_current(ctx, rec)?;
    recipient_of(ctx.hub(), rec)
}

/// The server's write guard for a client-minted generation (rules 3, 4): the
/// record verifies, its signer is entitled NOW (a write), and its secret is
/// sealed to `admins` ([`check_admin_reader`]).
pub fn verify_generation_for_write(
    ctx: &HubContext,
    generation: &Generation,
    row_format: u32,
) -> Result<(), CryptoError> {
    verify_record(ctx, &generation.record, row_format)?;
    check_signer_current(ctx, &generation.record)?;
    if generation.sealed.tier != Tier::ThreadKey as u8 {
        return Err(rej(
            "tier_mismatch",
            "a generation's secret is the thread_key tier",
        ));
    }
    check_admin_reader(ctx, &generation.sealed.headers)?;
    if let Some(sd) = signed_part(&generation.record)? {
        let mut is_reader = false;
        for header in &generation.sealed.headers {
            if header.hk == HeaderKind::Group as u8 && ctx.is_member(&header.rid, sd.user)? {
                is_reader = true;
                break;
            }
        }
        if !is_reader {
            return Err(rej(
                "thread_mint_not_reader",
                format!(
                    "{} is not a current member of any declared reader group of generation {}",
                    sd.user, generation.record.gen
                ),
            ));
        }
    }
    Ok(())
}

fn mint_inner<R: CryptoRng>(
    hub: &str,
    thread: &str,
    gen: u32,
    format: u32,
    readers: &[Recipient],
    head: &ChainHead,
    rng: &mut R,
) -> Result<(Zeroizing<[u8; 32]>, String, SealedTier), CryptoError> {
    let (sk, pk) = kem::generate_with(format, rng)?;
    let sealed = sealed::seal_tier_with_rng(
        format,
        &key_doc(hub, thread, gen),
        Tier::ThreadKey,
        &sk[..],
        readers,
        head,
        rng,
    )?;
    Ok((sk, pk, sealed))
}

/// The server's generation-1 mint (§2.7 rule 1): a fresh keypair, its secret
/// sealed to `readers` (the chain-signed `responders` and `admins` epochs),
/// and the secret zeroised before returning. Only public material comes back.
pub fn mint_generation_1(
    ctx: &HubContext,
    thread: &str,
    format: u32,
    readers: &[Recipient],
) -> Result<MintedGeneration1, CryptoError> {
    mint_generation_1_with_rng(ctx, thread, format, readers, &mut OsRng)
}

pub(crate) fn mint_generation_1_with_rng<R: CryptoRng>(
    ctx: &HubContext,
    thread: &str,
    format: u32,
    readers: &[Recipient],
    rng: &mut R,
) -> Result<MintedGeneration1, CryptoError> {
    let (sk, pk, sealed) = mint_inner(ctx.hub(), thread, 1, format, readers, ctx.head(), rng)?;
    drop(sk); // Zeroizing: wiped before anything else, refusal included.
    check_admin_reader(ctx, &sealed.headers)?;
    let record = GenerationRecord {
        thread: thread.to_string(),
        gen: 1,
        format,
        pk: pk.clone(),
        signer: None,
        signer_user: None,
        head: None,
        signer_user_head: None,
        sig: None,
    };
    Ok(MintedGeneration1 { pk, record, sealed })
}

/// A client's mint of generation `gen ≥ 2` (rule 3): a fresh keypair, a record
/// signed by this device, and the secret sealed to `readers` at the context's
/// head. The secret is returned to the CRATE caller (a session keyring), never
/// to a host.
#[allow(clippy::too_many_arguments)]
pub(crate) fn mint_generation<R: CryptoRng>(
    ctx: &HubContext,
    signer_user: &str,
    signer: &SigningKey,
    thread: &str,
    gen: u32,
    format: u32,
    readers: &[Recipient],
    rng: &mut R,
) -> Result<(Zeroizing<[u8; 32]>, Generation), CryptoError> {
    if gen < 2 {
        return Err(rej(
            "thread_generation_gap",
            "a client mints generation 2 or later",
        ));
    }
    let (sk, pk, sealed) = mint_inner(ctx.hub(), thread, gen, format, readers, ctx.head(), rng)?;
    let head = ctx.head().clone();
    let user_head = ctx
        .own_user_head(signer_user)
        .map_err(|e| rej("thread_unauthorised_signer", e.to_string()))?;
    let mut record = GenerationRecord {
        thread: thread.to_string(),
        gen,
        format,
        pk,
        signer: Some(hex::encode(signer.verifying_key().to_bytes())),
        signer_user: Some(signer_user.to_string()),
        sig: None,
        head: None,
        signer_user_head: None,
    };
    let msg = signing_message(ctx.hub(), &record, &head, &user_head)?;
    record.sig = Some(hex::encode(signer.sign(&msg).to_bytes()));
    record.head = Some(head);
    record.signer_user_head = Some(user_head);
    let generation = Generation { record, sealed };
    // The crate never writes a generation the server's write guard, or a
    // reader, would refuse.
    verify_generation_for_write(ctx, &generation, format)?;
    Ok((sk, generation))
}

/// Open a generation's secret with the epoch secret of one of its readers'
/// groups, and check it is the record's key. Any post-decrypt inconsistency is
/// the opaque `decryption_failed`.
pub fn open_generation(
    hub: &str,
    generation: &Generation,
    header: &sealed::Header,
    reader: &ReaderSecret<'_>,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let rec = &generation.record;
    let pt = sealed::open_tier(
        rec.format,
        &key_doc(hub, &rec.thread, rec.gen),
        Tier::ThreadKey,
        &generation.sealed.blob,
        header,
        reader,
    )?;
    // A plaintext that is not a 32-byte key is a post-AEAD fault: the opaque
    // `decryption_failed`, like every other one.
    let sk = crate::hpke_envelope::to_key(&pt).map_err(|_| CryptoError::DecryptionFailed)?;
    if !crate::ct_hex_eq(&kem::pk_hex_from_sk(rec.format, &sk)?, &rec.pk) {
        return Err(CryptoError::DecryptionFailed);
    }
    Ok(sk)
}

/// The document a generation's secret is sealed under, for re-wrap jobs.
pub fn generation_doc(hub: &str, rec: &GenerationRecord) -> DocRef {
    key_doc(hub, &rec.thread, rec.gen)
}

/// Test support: `rec` signed by `signer` pinning `head` and `user_head`,
/// whatever its signer's standing there — a record no conforming minter
/// writes, for verifier tests and vectors.
#[cfg(test)]
pub(crate) fn sign_record(
    hub: &str,
    rec: &GenerationRecord,
    signer: &SigningKey,
    signer_user: &str,
    head: &ChainHead,
    user_head: &ChainHead,
) -> GenerationRecord {
    let mut r = GenerationRecord {
        signer: Some(hex::encode(signer.verifying_key().to_bytes())),
        signer_user: Some(signer_user.to_string()),
        head: Some(head.clone()),
        signer_user_head: Some(user_head.clone()),
        sig: None,
        ..rec.clone()
    };
    let msg = signing_message(hub, &r, head, user_head).unwrap();
    r.sig = Some(hex::encode(signer.sign(&msg).to_bytes()));
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hub_chain::tests::{
        bundle_body, device, genesis_body, head_of, pk, user_chain, Builder, ADMIN_PERMS,
    };
    use crate::hub_chain::HubChainInput;
    use crate::vectors::rng;
    use serde_json::json;

    const HUB: &str = "0b7c5a1e-2d4f-4c8a-9e1b-3f6d2a7c9e0f";
    const THREAD: &str = "conv-1";

    fn ctx(b: &Builder, users: &[Vec<crate::sigchain::SigchainLink>]) -> HubContext {
        HubContext::verify(&HubChainInput {
            links: b.links.clone(),
            user_chains: users.to_vec(),
            hub_chains: vec![],
            anchor: None,
            hub_anchors: vec![],
        })
        .unwrap()
    }

    /// A generation record `signer` signs at `ctx`'s head and its own current
    /// user head, as a minter would pin them.
    fn signed(
        ctx: &HubContext,
        signer: &crate::device_keys::DeviceSecrets,
        chain: &[crate::sigchain::SigchainLink],
    ) -> GenerationRecord {
        let mut r = rng("thread_key tests");
        let (_, pk_hex) = kem::generate_with(2, &mut r).unwrap();
        let unsigned = GenerationRecord {
            thread: THREAD.into(),
            gen: 2,
            format: 2,
            pk: pk_hex,
            signer: None,
            signer_user: None,
            head: None,
            signer_user_head: None,
            sig: None,
        };
        sign_record(
            HUB,
            &unsigned,
            &signer.signing_key(),
            &pk(signer),
            ctx.head(),
            &head_of(chain),
        )
    }

    /// Membership is the signer's permissions at the head it signed at, for
    /// the founder as for anyone: the founder's generations verify through the
    /// bootstrap (genesis, no bundle defined yet) and while they hold a role.
    /// Once their role is revoked, what they signed before stays verifiable —
    /// its history readable — but nothing new is sealed to it
    /// (`thread_signer_revoked`), and a generation they sign afterwards is
    /// refused (`thread_unauthorised_signer`) — as any revoked member's are.
    #[test]
    fn a_revoked_founders_generation_is_refused_like_any_revoked_members() {
        let (founder, other) = (device(1), device(2));
        let (cf, co) = (user_chain(&founder), user_chain(&other));
        let (f, o) = (pk(&founder), pk(&other));
        let users = vec![cf.clone(), co.clone()];
        let mut b = Builder::new(HUB);
        let mut perms = [ADMIN_PERMS, &["conversations:claim-sms"]].concat();
        perms.sort_unstable();

        // The bootstrap: the genesis alone. The founder's genesis grant names
        // a bundle no policy defines yet, so they hold every permission.
        b.push(&founder, head_of(&cf), genesis_body(&f));
        let boot = ctx(&b, &users);
        assert_eq!(boot.state().bootstrap, 1);
        assert!(boot.verified.permissions_of(&f).is_empty());
        let at_genesis = signed(&boot, &founder, &cf);
        verify_record(&boot, &at_genesis, 2).unwrap();
        check_signer_current(&boot, &at_genesis).unwrap();

        // The bootstrap ends; the founder holds the defined bundle's
        // permissions, and a second admin is granted the same role.
        b.push(
            &founder,
            head_of(&cf),
            bundle_body("role-hub-admin", &perms),
        )
        .push(
            &founder,
            head_of(&cf),
            json!({"type": "role_grant", "user": o, "bundle": "role-hub-admin"}),
        );
        let held = ctx(&b, &users);
        assert_eq!(held.state().bootstrap, 0);
        let founders = signed(&held, &founder, &cf);
        verify_record(&held, &founders, 2).unwrap();
        verify_record(&held, &at_genesis, 2).unwrap();
        check_signer_current(&held, &founders).unwrap();

        // A revoked non-founder: the founder revokes the second admin.
        let mut b_other = Builder {
            hub: b.hub.clone(),
            links: b.links.clone(),
        };
        let others = signed(&held, &other, &co);
        verify_record(&held, &others, 2).unwrap();
        b_other.push(
            &founder,
            head_of(&cf),
            json!({"type": "role_revoke", "user": o, "bundle": "role-hub-admin"}),
        );
        let other_revoked = ctx(&b_other, &users);
        verify_record(&other_revoked, &others, 2).unwrap();
        assert_eq!(
            check_signer_current(&other_revoked, &others)
                .unwrap_err()
                .code(),
            "thread_signer_revoked"
        );
        assert_eq!(
            verify_record(&other_revoked, &signed(&other_revoked, &other, &co), 2)
                .unwrap_err()
                .code(),
            "thread_unauthorised_signer"
        );

        // The founder, revoked by the second admin, is refused the same way:
        // nothing new to any generation they signed, the bootstrap's included,
        // and nothing they sign from now on.
        b.push(
            &other,
            head_of(&co),
            json!({"type": "role_revoke", "user": f, "bundle": "role-hub-admin"}),
        );
        let revoked = ctx(&b, &users);
        assert_eq!(revoked.state().founder, f, "the genesis fact never changes");
        assert!(!revoked.verified.holds_role(&f));
        for rec in [&at_genesis, &founders] {
            verify_record(&revoked, rec, 2).unwrap();
            assert_eq!(
                check_signer_current(&revoked, rec).unwrap_err().code(),
                "thread_signer_revoked"
            );
        }
        assert_eq!(
            verify_record(&revoked, &signed(&revoked, &founder, &cf), 2)
                .unwrap_err()
                .code(),
            "thread_unauthorised_signer"
        );
        verify_record(&revoked, &others, 2).unwrap();
        check_signer_current(&revoked, &others).unwrap();
    }
}
