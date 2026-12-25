//! Thread keys (wire spec §2.7): one KEM keypair per conversation generation.
//!
//! - `rid = H(lp(L_V2_THREAD_ID) ‖ lp(hub) ‖ lp(doc))[..16]` names the thread
//!   in every header sealed to it (`hk = 2`, `epoch` = the generation).
//! - Each generation is published as a **record**
//!   `{thread, gen, format, pk, signer, signerUser, head, signerUserHead, readers, sig}`, signed
//!   `Ed25519(device, L_V2_THREAD_KEY_SIG ‖ 0x00 ‖ u16be(format) ‖ lp(hub) ‖ lp(doc) ‖ u32be(gen) ‖ pk
//!   ‖ u64be(head.seq) ‖ head.hash ‖ u64be(signerUserHead.seq) ‖ signerUserHead.hash
//!   ‖ u8(tier = 5) ‖ u8(n) ‖ readers[0] ‖ … ‖ readers[n-1])`.
//!   The two heads are where the signer is judged ([`verify_record`]): a later
//!   removal of the device or the user does not reach back into history.
//! - `readers` is the generation's signed **reader set** (#4035): the group ids
//!   its `thread_key` tier is sealed to, sorted ascending, 16 bytes each. A
//!   reader takes who reads a generation from this list, never from the
//!   headers the server serves: a header to a group outside it is refused
//!   ([`check_reader_set`], `thread_readers_mismatch`), and the reader-set
//!   shape and the signer's membership are judged on it
//!   ([`check_signer_reads`]). Nothing new is sealed to a generation whose
//!   signer is not a member of one of its groups NOW ([`check_signer_current`]).
//! - Its readers always include `admins` at that group's current epoch
//!   ([`check_admin_reader`], `thread_admins_omitted`): an admin can always
//!   read what a user creates.
//! - The generation's secret is the `thread_key` tier of the conversation,
//!   sealed with [`crate::sealed`] to `responders` and `admins` (or, after a
//!   claim, the claimant's user group and `admins`). Its document is
//!   `(hub, "thread-key", thread, schema_version = gen)`, so every generation's
//!   secret is bound to its own number.
//! - The tier's plaintext has one shape per generation: the unsigned
//!   generation 1 seals the 32-byte KEM secret `sk` alone; a signed generation
//!   seals `sk ‖ commitment`, 64 bytes, where
//!   `commitment = SHA-256(signing message ‖ signer ‖ lp(signerUser))`
//!   ([`record_commitment`], #4035). The commitment is sealed with the secret,
//!   not part of the signed record: it is what ties the record a server serves
//!   to the secret its minter sealed, since any hub member can sign a record
//!   over a generation's public `pk`. Every open refuses another length, or a
//!   commitment to another record ([`open_generation`], `decryption_failed`).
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
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::errors::CryptoError;
use crate::hpke_envelope::decode_hex_exact;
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
    /// The signed reader set (#4035): the group ids the `thread_key` tier is
    /// sealed to, sorted ascending, lowercase hex. `None` only for
    /// generation 1.
    #[serde(default)]
    pub readers: Option<Vec<String>>,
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
    readers: &[String],
) -> Result<Vec<u8>, CryptoError> {
    let pk = kem::decode_pk(rec.format, &rec.pk)?;
    let mut m = Vec::with_capacity(pk.len() + 240 + 16 * readers.len());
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
    m.push(Tier::ThreadKey as u8);
    m.extend_from_slice(&reader_set_bytes(readers)?);
    Ok(m)
}

/// `u8(n) ‖ readers[0] ‖ … ‖ readers[n-1]`, 16 bytes each, for a reader set
/// in its one canonical form: non-empty, lowercase hex, strictly ascending
/// (so sorted and without a duplicate). Any other form is `invalid_format`, so
/// a set has exactly one encoding and one signature.
fn reader_set_bytes(readers: &[String]) -> Result<Vec<u8>, CryptoError> {
    let n = u8::try_from(readers.len())
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| rej("invalid_format", "a reader set names 1 to 255 groups"))?;
    if !readers.windows(2).all(|w| w[0] < w[1]) {
        return Err(rej(
            "invalid_format",
            "a reader set is sorted ascending with no group twice",
        ));
    }
    let mut out = Vec::with_capacity(1 + 16 * readers.len());
    out.push(n);
    for g in readers {
        if g.bytes().any(|b| b.is_ascii_uppercase()) {
            return Err(rej(
                "invalid_format",
                "a reader set's group ids are lowercase hex",
            ));
        }
        out.extend_from_slice(&decode_hex_exact("readers", g, 16)?);
    }
    Ok(out)
}

/// The canonical reader set of `groups`: sorted ascending, each once.
pub(crate) fn canonical_readers<'a>(groups: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut v: Vec<String> = groups.into_iter().map(str::to_string).collect();
    v.sort_unstable();
    v.dedup();
    v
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
    readers: &'a [String],
    sig: &'a str,
}

fn signed_part(rec: &GenerationRecord) -> Result<Option<Signed<'_>>, CryptoError> {
    match (
        &rec.signer,
        &rec.signer_user,
        &rec.head,
        &rec.signer_user_head,
        &rec.readers,
        &rec.sig,
    ) {
        (None, None, None, None, None, None) if rec.gen == 1 => Ok(None),
        (None, _, _, _, _, _) => Err(rej(
            "thread_unsigned_generation",
            format!(
                "generation {} carries no signer; only generation 1 may",
                rec.gen
            ),
        )),
        (Some(signer), Some(user), Some(head), Some(user_head), Some(readers), Some(sig)) => {
            Ok(Some(Signed {
                signer,
                user,
                head,
                user_head,
                readers,
                sig,
            }))
        }
        _ => Err(rej(
            "thread_bad_signature",
            "a signed record names signer, signerUser, head, signerUserHead, readers and sig",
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
    verify_record_message(ctx, rec, row_format).map(|_| ())
}

/// [`verify_record`], returning the record's commitment ([`record_commitment`])
/// hashed from the signing message it just verified, so an adoption opens the
/// secret against it without building that message a second time. `None` for
/// the unsigned generation 1.
pub(crate) fn verify_record_committed(
    ctx: &HubContext,
    rec: &GenerationRecord,
    row_format: u32,
) -> Result<Option<RecordCommitment>, CryptoError> {
    verify_record_message(ctx, rec, row_format)?
        .map(|v| commitment_over(v.msg, &v.signer, v.user))
        .transpose()
}

/// What a verified signed record's commitment is built from: the signing
/// message its signature verified over, the signer's key and its user.
struct VerifiedMessage<'r> {
    msg: Vec<u8>,
    signer: [u8; 32],
    user: &'r str,
}

/// [`verify_record`]'s checks, returning the [`VerifiedMessage`] of a signed
/// record. `None` for the unsigned generation 1.
fn verify_record_message<'r>(
    ctx: &HubContext,
    rec: &'r GenerationRecord,
    row_format: u32,
) -> Result<Option<VerifiedMessage<'r>>, CryptoError> {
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
        return Ok(None);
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
    let msg = signing_message(ctx.hub(), rec, sd.head, sd.user_head, sd.readers)?;
    vk.verify_strict(&msg, &ed25519_dalek::Signature::from_bytes(&sig_arr))
        .map_err(|_| bad("the generation signature does not verify"))?;
    let unauth = |d: String| rej("thread_unauthorised_signer", d);
    let at = ctx.signer_state_at(sd.user, sd.signer, sd.user_head, sd.head, unauth)?;
    if !at.holds_permissions(sd.user) {
        return Err(unauth(format!(
            "{} held no hub permission at seq {}, where it signed generation {}",
            sd.user, sd.head.seq, rec.gen
        )));
    }
    Ok(Some(VerifiedMessage {
        msg,
        signer: vk_arr,
        user: sd.user,
    }))
}

/// The generation's headers against its signed reader set (#4035): every
/// header of its `thread_key` tier is a group header (`hk = 1`) to a group the
/// record's `readers` names. A header to any other group, a thread header, or
/// a header of another tier is `thread_readers_mismatch`: who reads a
/// generation is what its signer signed, never what the server serves. A
/// header that is missing is not a mismatch — a server can always withhold a
/// row, and a stale header nobody can move may be deleted (#3716 ruling 1) —
/// so the set is an upper bound on the headers, and the reader-set shape and
/// the signer's membership are judged on the signed set alone
/// ([`check_signer_reads`]). The unsigned generation 1 has no signed set.
pub fn check_reader_set(generation: &Generation) -> Result<(), CryptoError> {
    check_reader_set_of(&generation.record, &generation.sealed.headers)
}

/// [`check_reader_set`] over a record and the headers served with it: what a
/// re-wrap or an added reader of the generation's tier is judged by
/// ([`signed_readers`]), where the client holds only the headers the work
/// item names.
fn check_reader_set_of(rec: &GenerationRecord, headers: &[Header]) -> Result<(), CryptoError> {
    let Some(sd) = signed_part(rec)? else {
        return Ok(());
    };
    let gen = rec.gen;
    for h in headers {
        let named = h.hk == HeaderKind::Group as u8
            && h.tier == Tier::ThreadKey as u8
            && sd.readers.iter().any(|g| crate::ct_hex_eq(g, &h.rid));
        if !named {
            return Err(rej(
                "thread_readers_mismatch",
                format!(
                    "generation {gen} carries a header to {} (hk {}, tier {}), which its signed reader set does not name",
                    h.rid, h.hk, h.tier
                ),
            ));
        }
    }
    Ok(())
}

/// The signed reader set's groups in `state`, or `thread_unauthorised_signer`
/// naming one the state does not declare.
fn reader_groups_in<'s>(
    state: &'s crate::hub_chain::HubState,
    sd: &Signed<'_>,
    gen: u32,
    seq: u64,
) -> Result<Vec<&'s crate::hub_chain::GroupState>, CryptoError> {
    sd.readers
        .iter()
        .map(|r| {
            state
                .groups
                .iter()
                .find(|g| crate::ct_hex_eq(&g.group, r))
                .ok_or_else(|| {
                    rej(
                        "thread_unauthorised_signer",
                        format!(
                            "generation {gen}'s signed reader {r} is not a group of the chain at seq {seq}"
                        ),
                    )
                })
        })
        .collect()
}

/// Rule 5 for a READER (#3345, #4035), judged on the generation's SIGNED
/// reader set in the chain-derived state at the `head` the record pins —
/// where it signed, like [`verify_record`], so the thread's history stays
/// adoptable after the signer leaves a group:
///
/// - the served headers stay inside the signed set ([`check_reader_set`],
///   `thread_readers_mismatch`);
/// - the signed set has one of the shapes §2.7 allows: `admins`, and at most
///   one other group, which is a channel's responders
///   ([`RESPONDERS_PURPOSE_PREFIX`]) or a user group (the claimant's). Which
///   of those groups the thread's state names is the caller's to compare
///   (`generationIsFresh` on every client, the server's `verifyGeneration`
///   `readers`); the crate does not know the conversation;
/// - `signerUser` is a member of one of those groups. A hub member who reads
///   none of a thread's groups may not choose its key.
///
/// The shape and the membership failures are `thread_unauthorised_signer`.
/// Whether anything NEW may be sealed to the generation — its signer still a
/// member of one of the signed groups — is [`check_signer_current`]'s
/// question, asked of the CURRENT state at every seal and store. Call it on a
/// record [`verify_record`] has accepted.
pub fn check_signer_reads(ctx: &HubContext, generation: &Generation) -> Result<(), CryptoError> {
    check_signer_reads_of(ctx, &generation.record, &generation.sealed.headers)
}

/// [`check_signer_reads`] over a record and the headers served with it.
fn check_signer_reads_of(
    ctx: &HubContext,
    rec: &GenerationRecord,
    headers: &[Header],
) -> Result<(), CryptoError> {
    let Some(sd) = signed_part(rec)? else {
        return Ok(());
    };
    check_reader_set_of(rec, headers)?;
    let gen = rec.gen;
    let unauth = |d: String| rej("thread_unauthorised_signer", d);
    let at = ctx.state_at(sd.head)?;
    let groups = reader_groups_in(&at, &sd, gen, sd.head.seq)?;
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
            "generation {gen}'s signed reader set names {} group(s), not admins and at most one responders or user group",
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

/// The signed reader set of a generation, as a proof (#4035): the record
/// verifies where it was signed ([`verify_record`]) and passes every reader's
/// adoption check over the headers served with it ([`check_signer_reads`]:
/// each inside the signed set, the set's shape, the signer a member of one of
/// its groups). The groups it returns are the ones the generation's signer
/// sealed its `thread_key` tier to — a reader a re-wrap or an added header of
/// THAT tier may prove a target from, never from anything the server names.
/// `row_format` is the format the tier is opened at, as for adoption.
/// `None` for the unsigned generation 1: it proves no reader.
pub fn signed_readers(
    ctx: &HubContext,
    rec: &GenerationRecord,
    row_format: u32,
    headers: &[Header],
) -> Result<Option<Vec<String>>, CryptoError> {
    verify_record(ctx, rec, row_format)?;
    check_signer_reads_of(ctx, rec, headers)?;
    Ok(signed_part(rec)?.map(|sd| sd.readers.to_vec()))
}

/// The signer's standing as a write, judged now: its device is still active
/// and it still holds a hub permission (`thread_signer_revoked`).
fn check_signer_entitled(
    ctx: &HubContext,
    rec: &GenerationRecord,
    sd: &Signed<'_>,
) -> Result<(), CryptoError> {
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

/// Whether `user` is a current member of one of the signed reader set's
/// groups ([`HubContext::is_member`]: a user group counts only while its
/// subject holds a role). A group the chain no longer declares reads nothing.
fn reads_now(ctx: &HubContext, sd: &Signed<'_>) -> Result<bool, CryptoError> {
    for r in sd.readers {
        if ctx.verified.group(r).is_some() && ctx.is_member(r, sd.user)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether anything NEW may be sealed to a verified generation, judged against
/// the CURRENT verified chain (#4035): its signer holds the secret, so it must
/// still be entitled — its signing device active, a hub permission held — AND
/// still a member of one of the groups its signed reader set names. A
/// generation pinned to a head where its signer read the thread, whose signer
/// has since left every one of its groups, is refused here
/// (`thread_signer_revoked`) at every seal (client and server) and store,
/// however early a head it pins: backdating a generation buys its signer
/// nothing new. Reading the generation's history is unaffected
/// ([`verify_record`], [`check_signer_reads`]), so an admin keeps reading what
/// was written while the signer was a reader. The unsigned generation 1 has no
/// signer to ask about.
pub fn check_signer_current(ctx: &HubContext, rec: &GenerationRecord) -> Result<(), CryptoError> {
    let Some(sd) = signed_part(rec)? else {
        return Ok(());
    };
    check_signer_entitled(ctx, rec, &sd)?;
    if !reads_now(ctx, &sd)? {
        return Err(rej(
            "thread_signer_revoked",
            format!(
                "generation {}'s signer {} is no longer a member of any group its signed reader set names: seal to the next generation",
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
/// record verifies, its signer is entitled NOW (a write), its secret is the
/// `thread_key` tier sealed to `admins` ([`check_admin_reader`]), its headers
/// stay inside its signed reader set ([`check_reader_set`]), the signed set
/// has a shape §2.7 allows, and the signer is a current member of one of the
/// signed groups (`thread_mint_not_reader`). Which groups the thread's rule
/// names is compared by the op ([`check_rule_readers`]).
pub fn verify_generation_for_write(
    ctx: &HubContext,
    generation: &Generation,
    row_format: u32,
) -> Result<(), CryptoError> {
    verify_record(ctx, &generation.record, row_format)?;
    let sd = signed_part(&generation.record)?;
    if let Some(sd) = &sd {
        check_signer_entitled(ctx, &generation.record, sd)?;
    }
    if generation.sealed.tier != Tier::ThreadKey as u8 {
        return Err(rej(
            "tier_mismatch",
            "a generation's secret is the thread_key tier",
        ));
    }
    check_admin_reader(ctx, &generation.sealed.headers)?;
    let Some(sd) = sd else {
        return Ok(());
    };
    check_reader_set(generation)?;
    if !reads_now(ctx, &sd)? {
        return Err(rej(
            "thread_mint_not_reader",
            format!(
                "{} is not a current member of any group generation {}'s signed reader set names",
                sd.user, generation.record.gen
            ),
        ));
    }
    // The shape, judged where the signer pinned it — the check every reader
    // makes on adoption, so the server never stores what a reader refuses.
    check_signer_reads(ctx, generation)
}

/// The signed reader set of `rec` against the groups the thread's reader rule
/// names now (`threadReadersFor`, resolved on the chain): the same set, or
/// `thread_readers_mismatch`. The server's store compares the rule it holds;
/// a generation's signer never chooses a reader set the rule does not name.
pub fn check_rule_readers(rec: &GenerationRecord, rule: &[String]) -> Result<(), CryptoError> {
    let Some(sd) = signed_part(rec)? else {
        return Ok(());
    };
    let want = canonical_readers(rule.iter().map(String::as_str));
    if sd.readers != want.as_slice() {
        return Err(rej(
            "thread_readers_mismatch",
            format!(
                "generation {}'s signed reader set is not the {} group(s) the thread's reader rule names",
                rec.gen,
                want.len()
            ),
        ));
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
    let sealed = seal_secret(hub, thread, gen, format, &sk, None, readers, head, rng)?;
    Ok((sk, pk, sealed))
}

/// Seal a generation's secret as its `thread_key` tier: the 32-byte key, and
/// for a signed generation the record's commitment after it
/// ([`record_commitment`], #4035).
#[allow(clippy::too_many_arguments)]
fn seal_secret<R: CryptoRng>(
    hub: &str,
    thread: &str,
    gen: u32,
    format: u32,
    sk: &[u8; 32],
    commitment: Option<&RecordCommitment>,
    readers: &[Recipient],
    head: &ChainHead,
    rng: &mut R,
) -> Result<SealedTier, CryptoError> {
    let mut pt = Zeroizing::new(Vec::with_capacity(64));
    pt.extend_from_slice(sk);
    if let Some(c) = commitment {
        pt.extend_from_slice(&c.0);
    }
    sealed::seal_tier_with_rng(
        format,
        &key_doc(hub, thread, gen),
        Tier::ThreadKey,
        &pt,
        readers,
        head,
        rng,
    )
}

/// What a signed generation's secret commits to (#4035):
/// `SHA-256(signing message ‖ signer ‖ lp(signerUser))` — the exact bytes its
/// signer signed ([`signing_message`], which starts with
/// `L_V2_THREAD_KEY_SIG`, so no new label is needed), then the signer's
/// 32-byte Ed25519 key and its user. The signing message pins the signer's
/// user only through `signerUserHead.hash` and its device not at all (the
/// signature binds the key, the message does not), so the commitment names
/// both directly: a record re-signed over the same message by another device,
/// or naming another user, does not match it. The minter seals it after the
/// key, so only someone holding the tier's key — the minter, or a reader who
/// could leak the history anyway — can pair a record with the secret. A record
/// any other hub member signs over the generation's PUBLIC `pk`, naming a
/// reader set of its choosing, verifies on its own; it does not match this, so
/// every open of the tier refuses it ([`open_generation`]: adoption and the
/// proof a re-wrap or an added header takes from the signed reader set,
/// [`open_generation_proven`]). `None` for the unsigned generation 1.
fn record_commitment(
    hub: &str,
    rec: &GenerationRecord,
) -> Result<Option<RecordCommitment>, CryptoError> {
    let Some(sd) = signed_part(rec)? else {
        return Ok(None);
    };
    let msg = signing_message(hub, rec, sd.head, sd.user_head, sd.readers)?;
    let signer: [u8; 32] = decode_hex_exact("signer", sd.signer, 32)?
        .as_slice()
        .try_into()
        .map_err(|_| rej("invalid_format", "signer is 32 bytes"))?;
    commitment_over(msg, &signer, sd.user).map(Some)
}

/// A signed generation's commitment ([`record_commitment`]): built only from
/// a record's own signing message, signer and user, so whoever holds one got
/// it from the record it names.
pub(crate) struct RecordCommitment([u8; 32]);

/// `SHA-256(msg ‖ signer ‖ lp(user))`: the commitment of the record whose
/// signing message is `msg` ([`record_commitment`]). Every path that already
/// holds the message — the minter that signed it, the verifier that checked
/// it — hashes it here rather than building it again.
fn commitment_over(
    mut msg: Vec<u8>,
    signer: &[u8; 32],
    user: &str,
) -> Result<RecordCommitment, CryptoError> {
    msg.extend_from_slice(signer);
    lp(&mut msg, user.as_bytes())?;
    Ok(RecordCommitment(Sha256::digest(&msg).into()))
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
    crate::rng::with_os_rng(|rng| mint_generation_1_with_rng(ctx, thread, format, readers, rng))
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
        readers: None,
        sig: None,
    };
    Ok(MintedGeneration1 { pk, record, sealed })
}

/// A client's mint of generation `gen ≥ 2` (rule 3): a fresh keypair, a record
/// signed by this device, and the secret sealed to `readers` at the context's
/// head. `reader_set` is the signed reader set (#4035): every group the
/// thread's rule declares, a memberless one included, so a header added once
/// it has members is provably one of the generation's readers; the headers
/// are the ones `readers` seals and stay inside it. The secret is returned to
/// the CRATE caller (a session keyring), never to a host.
#[allow(clippy::too_many_arguments)]
pub(crate) fn mint_generation<R: CryptoRng>(
    ctx: &HubContext,
    signer_user: &str,
    signer: &SigningKey,
    thread: &str,
    gen: u32,
    format: u32,
    readers: &[Recipient],
    reader_set: &[String],
    rng: &mut R,
) -> Result<(Zeroizing<[u8; 32]>, Generation), CryptoError> {
    if gen < 2 {
        return Err(rej(
            "thread_generation_gap",
            "a client mints generation 2 or later",
        ));
    }
    let (sk, pk) = kem::generate_with(format, rng)?;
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
        readers: None,
    };
    let reader_set = canonical_readers(reader_set.iter().map(String::as_str));
    let msg = signing_message(ctx.hub(), &record, &head, &user_head, &reader_set)?;
    record.sig = Some(hex::encode(signer.sign(&msg).to_bytes()));
    record.head = Some(head);
    record.signer_user_head = Some(user_head);
    record.readers = Some(reader_set);
    let commitment = commitment_over(msg, &signer.verifying_key().to_bytes(), signer_user)?;
    let sealed = seal_secret(
        ctx.hub(),
        thread,
        gen,
        format,
        &sk,
        Some(&commitment),
        readers,
        ctx.head(),
        rng,
    )?;
    let generation = Generation { record, sealed };
    // The crate never writes a generation the server's write guard, or a
    // reader, would refuse.
    verify_generation_for_write(ctx, &generation, format)?;
    Ok((sk, generation))
}

/// Open a generation's secret with the epoch secret of one of its readers'
/// groups, and check it is the record's key and, for a signed generation, that
/// it commits to the record ([`record_commitment`], #4035). The plaintext has
/// exactly one shape per generation: the unsigned generation 1 is the 32-byte
/// key alone; a signed generation is the key and its 32-byte commitment, 64
/// bytes. Any other length, a key that is not the record's, or a commitment
/// to another record — the one a hub member signed over the public `pk`
/// naming a reader set of its choosing — is the opaque `decryption_failed`,
/// like every other post-AEAD fault. Adoption ([`crate::group_keys::Keyring::adopt_thread`])
/// and every proof from a signed reader set ([`open_generation_proven`]) open
/// through here, so neither takes a record its secret does not commit to.
pub fn open_generation(
    hub: &str,
    generation: &Generation,
    header: &sealed::Header,
    reader: &ReaderSecret<'_>,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let expected = record_commitment(hub, &generation.record)?;
    open_generation_committed(hub, generation, expected.as_ref(), header, reader)
}

/// [`open_generation`] against `expected`, the commitment of the record served
/// with the secret, which the caller already holds from verifying that record
/// ([`verify_record_committed`]); `None` only for the unsigned generation 1.
pub(crate) fn open_generation_committed(
    hub: &str,
    generation: &Generation,
    expected: Option<&RecordCommitment>,
    header: &sealed::Header,
    reader: &ReaderSecret<'_>,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let rec = &generation.record;
    // A signed record opens only against a commitment, generation 1 only
    // without one: a caller cannot drop the check by passing `None`.
    if expected.is_some() != signed_part(rec)?.is_some() {
        return Err(CryptoError::DecryptionFailed);
    }
    let pt = sealed::open_tier(
        rec.format,
        &key_doc(hub, &rec.thread, rec.gen),
        Tier::ThreadKey,
        &generation.sealed.blob,
        header,
        reader,
    )?;
    let key = match (expected, pt.len()) {
        (None, 32) => &pt[..],
        (Some(e), 64) if bool::from(pt[32..].ct_eq(&e.0[..])) => &pt[..32],
        _ => return Err(CryptoError::DecryptionFailed),
    };
    let sk = crate::hpke_envelope::to_key(key).map_err(|_| CryptoError::DecryptionFailed)?;
    if !crate::ct_hex_eq(&kem::pk_hex_from_sk(rec.format, &sk)?, &rec.pk) {
        return Err(CryptoError::DecryptionFailed);
    }
    Ok(sk)
}

/// Open a signed generation's tier through `header` ([`open_generation`],
/// which requires its secret to commit to the record served with it) and
/// return the record's signed reader set: the proof that it is the set the
/// key's minter chose, and not one another member signed over the public
/// `pk`. Only then may a target be proven from the set. A secret that does
/// not commit to the record is `decryption_failed`; the unsigned generation 1
/// has no set and proves nothing (`reader_not_declared`).
pub fn open_generation_proven(
    hub: &str,
    generation: &Generation,
    header: &sealed::Header,
    reader: &ReaderSecret<'_>,
) -> Result<Vec<String>, CryptoError> {
    open_generation(hub, generation, header, reader)?;
    generation.record.readers.clone().ok_or_else(|| {
        rej(
            "reader_not_declared",
            format!(
                "generation {} of thread {} is unsigned, so it has no reader set to prove a reader from",
                generation.record.gen, generation.record.thread
            ),
        )
    })
}

/// The document a generation's secret is sealed under, for re-wrap jobs.
pub fn generation_doc(hub: &str, rec: &GenerationRecord) -> DocRef {
    key_doc(hub, &rec.thread, rec.gen)
}

/// Test support: `rec` signed by `signer` pinning `head` and `user_head`, with
/// `rec`'s own reader set (its `readers`, which must be set), whatever its
/// signer's standing there — a record no conforming minter writes, for
/// verifier tests and vectors.
#[cfg(test)]
pub(crate) fn sign_record(
    hub: &str,
    rec: &GenerationRecord,
    signer: &SigningKey,
    signer_user: &str,
    head: &ChainHead,
    user_head: &ChainHead,
) -> GenerationRecord {
    let readers = rec
        .readers
        .clone()
        .expect("a signed record names its reader set");
    sign_record_with_readers(hub, rec, signer, signer_user, head, user_head, &readers)
}

/// Test support: `sk` sealed as the `thread_key` tier of `rec` the way a
/// conforming minter seals it — with `rec`'s commitment after the key when it
/// is signed — so a record [`sign_record`] builds opens (#4035).
#[cfg(test)]
pub(crate) fn seal_for_record<R: CryptoRng>(
    hub: &str,
    rec: &GenerationRecord,
    sk: &[u8; 32],
    readers: &[Recipient],
    head: &ChainHead,
    rng: &mut R,
) -> SealedTier {
    let commitment = record_commitment(hub, rec).unwrap();
    seal_secret(
        hub,
        &rec.thread,
        rec.gen,
        rec.format,
        sk,
        commitment.as_ref(),
        readers,
        head,
        rng,
    )
    .unwrap()
}

/// Test support: a signed record's signing message and the commitment its
/// secret carries, for vectors.
#[cfg(test)]
pub(crate) fn commitment_parts(hub: &str, rec: &GenerationRecord) -> (Vec<u8>, [u8; 32]) {
    let sd = signed_part(rec).unwrap().expect("a signed record");
    (
        signing_message(hub, rec, sd.head, sd.user_head, sd.readers).unwrap(),
        record_commitment(hub, rec).unwrap().unwrap().0,
    )
}

/// [`sign_record`] over the reader set `readers`, taken as given (not
/// canonicalised), for verifier tests and vectors.
#[cfg(test)]
pub(crate) fn sign_record_with_readers(
    hub: &str,
    rec: &GenerationRecord,
    signer: &SigningKey,
    signer_user: &str,
    head: &ChainHead,
    user_head: &ChainHead,
    readers: &[String],
) -> GenerationRecord {
    let mut r = GenerationRecord {
        signer: Some(hex::encode(signer.verifying_key().to_bytes())),
        signer_user: Some(signer_user.to_string()),
        head: Some(head.clone()),
        signer_user_head: Some(user_head.clone()),
        readers: Some(readers.to_vec()),
        sig: None,
        ..rec.clone()
    };
    let msg = signing_message(hub, &r, head, user_head, readers).unwrap();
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
    /// A reader set naming a group this test's chains never declare: the
    /// founder test is about the signer's own standing, which
    /// [`entitled`] asks without the reader set's membership question.
    const READER: &str = "00112233445566778899aabbccddeeff";

    /// [`check_signer_current`]'s entitlement half alone: device and hub
    /// permission, judged now.
    fn entitled(ctx: &HubContext, rec: &GenerationRecord) -> Result<(), CryptoError> {
        let sd = signed_part(rec)?.expect("signed");
        check_signer_entitled(ctx, rec, &sd)
    }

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
            readers: Some(vec![READER.into()]),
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
        entitled(&boot, &at_genesis).unwrap();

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
        entitled(&held, &founders).unwrap();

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
            entitled(&other_revoked, &others).unwrap_err().code(),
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
                entitled(&revoked, rec).unwrap_err().code(),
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
        entitled(&revoked, &others).unwrap();
    }

    /// The tier's plaintext has one shape per generation, and a signed
    /// generation's commitment is judged at every open (#4035): generation 1
    /// opens with its 32-byte key alone, a signed generation only with its key
    /// and a commitment to the record served with it. A 32-byte plaintext
    /// under a signed record, a 64-byte one under generation 1, a commitment
    /// to another record, and the same signing message re-signed by another
    /// device of the same user (the commitment names the signer, which the
    /// signing message does not) are each the opaque `decryption_failed`.
    #[test]
    fn a_generations_plaintext_has_one_shape_and_its_commitment_is_judged_at_open() {
        let (founder, second) = (device(1), device(2));
        let cf = user_chain(&founder);
        let f = pk(&founder);
        let mut b = Builder::new(HUB);
        b.push(&founder, head_of(&cf), genesis_body(&f));
        let c = ctx(&b, std::slice::from_ref(&cf));
        let mut r = rng("thread_key tests: plaintext shape");
        let (group_sk, group_pk) = kem::generate_with(2, &mut r).unwrap();
        let reader = Recipient {
            hk: HeaderKind::Group as u8,
            rid: READER.into(),
            epoch: 1,
            format: 2,
            pk: group_pk,
        };
        let (sk, pk_hex) = kem::generate_with(2, &mut r).unwrap();
        let unsigned = GenerationRecord {
            thread: THREAD.into(),
            gen: 1,
            format: 2,
            pk: pk_hex,
            signer: None,
            signer_user: None,
            head: None,
            signer_user_head: None,
            readers: None,
            sig: None,
        };
        let signed_rec = sign_record(
            HUB,
            &GenerationRecord {
                gen: 2,
                readers: Some(vec![READER.into()]),
                ..unsigned.clone()
            },
            &founder.signing_key(),
            &f,
            c.head(),
            &head_of(&cf),
        );
        let commitment = record_commitment(HUB, &signed_rec).unwrap().unwrap().0;
        let seal = |rec: &GenerationRecord, pt: &[u8], r: &mut _| Generation {
            record: rec.clone(),
            sealed: sealed::seal_tier_with_rng(
                2,
                &key_doc(HUB, THREAD, rec.gen),
                Tier::ThreadKey,
                pt,
                std::slice::from_ref(&reader),
                c.head(),
                r,
            )
            .unwrap(),
        };
        let open = |g: &Generation| {
            open_generation(
                HUB,
                g,
                &g.sealed.headers[0],
                &ReaderSecret {
                    format: 2,
                    sk: &group_sk,
                },
            )
        };
        let key_and = |tail: &[u8]| [&sk[..], tail].concat();

        // The two conforming shapes open to the record's key.
        let gen1 = seal(&unsigned, &sk[..], &mut r);
        assert_eq!(open(&gen1).unwrap()[..], sk[..]);
        let gen2 = seal(&signed_rec, &key_and(&commitment), &mut r);
        assert_eq!(open(&gen2).unwrap()[..], sk[..]);
        assert_eq!(
            open_generation_proven(
                HUB,
                &gen2,
                &gen2.sealed.headers[0],
                &ReaderSecret {
                    format: 2,
                    sk: &group_sk
                }
            )
            .unwrap(),
            vec![READER.to_string()]
        );

        // Every other shape is refused, opaquely.
        let mut flipped = commitment;
        flipped[0] ^= 1;
        let resigned = sign_record(
            HUB,
            &signed_rec,
            &second.signing_key(),
            &f,
            c.head(),
            &head_of(&cf),
        );
        assert_eq!(
            signing_message(
                HUB,
                &resigned,
                resigned.head.as_ref().unwrap(),
                resigned.signer_user_head.as_ref().unwrap(),
                resigned.readers.as_ref().unwrap()
            )
            .unwrap(),
            signing_message(
                HUB,
                &signed_rec,
                signed_rec.head.as_ref().unwrap(),
                signed_rec.signer_user_head.as_ref().unwrap(),
                signed_rec.readers.as_ref().unwrap()
            )
            .unwrap(),
            "the signing message names no signer"
        );
        let mut other_user = signed_rec.clone();
        other_user.signer_user = Some(pk(&second));
        for (name, g) in [
            (
                "a signed generation's key alone",
                seal(&signed_rec, &sk[..], &mut r),
            ),
            (
                "generation 1's key with a commitment",
                seal(&unsigned, &key_and(&[0; 32]), &mut r),
            ),
            (
                "a commitment to another record",
                seal(&signed_rec, &key_and(&flipped), &mut r),
            ),
            (
                "a key with half a commitment",
                seal(&signed_rec, &key_and(&commitment[..16]), &mut r),
            ),
            (
                "the minter's secret under the record re-signed by another device",
                Generation {
                    record: resigned.clone(),
                    sealed: gen2.sealed.clone(),
                },
            ),
            (
                "the minter's secret under the record naming another user",
                Generation {
                    record: other_user.clone(),
                    sealed: gen2.sealed.clone(),
                },
            ),
        ] {
            assert_eq!(open(&g).unwrap_err().code(), "decryption_failed", "{name}");
        }
    }
}
