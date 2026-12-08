//! Thread keys (wire spec §2.7): one KEM keypair per conversation generation.
//!
//! - `rid = H(lp(L_V2_THREAD_ID) ‖ lp(hub) ‖ lp(doc))[..16]` names the thread
//!   in every header sealed to it (`rk = 2`, `epoch` = the generation).
//! - Each generation is published as a **record**
//!   `{thread, gen, format, pk, signer, signerUser, sig}`, signed
//!   `Ed25519(device, L_V2_THREAD_KEY_SIG ‖ 0x00 ‖ u16be(format) ‖ lp(hub) ‖ lp(doc) ‖ u32be(gen) ‖ pk)`.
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
use crate::kem;
use crate::labels::{LABEL_V2_THREAD_ID, LABEL_V2_THREAD_KEY_SIG};
use crate::sealed::{
    self, format_u16, lp, rej, DocRef, ReaderSecret, Recipient, RecipientKind, SealedTier, Tier,
};

/// The type of the document a thread key's secret is a tier of.
pub const THREAD_KEY_TYPE: &str = "thread-key";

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

fn signing_message(hub: &str, rec: &GenerationRecord) -> Result<Vec<u8>, CryptoError> {
    let pk = kem::decode_pk(rec.format, &rec.pk)?;
    let mut m = Vec::with_capacity(pk.len() + 160);
    m.extend_from_slice(LABEL_V2_THREAD_KEY_SIG.as_bytes());
    m.push(0);
    m.extend_from_slice(&format_u16(rec.format)?.to_be_bytes());
    lp(&mut m, hub.as_bytes())?;
    lp(&mut m, rec.thread.as_bytes())?;
    m.extend_from_slice(&rec.gen.to_be_bytes());
    m.extend_from_slice(&pk);
    Ok(m)
}

fn key_doc(hub: &str, thread: &str, gen: u32) -> DocRef {
    DocRef {
        hub: hub.to_string(),
        type_ref: THREAD_KEY_TYPE.to_string(),
        doc: thread.to_string(),
        schema_version: gen,
    }
}

/// Verify a generation record against the row's format and, for a signed
/// generation, against its signer's verified user chain in `ctx`: the signer
/// is an active device of `signerUser`, who holds a hub permission at `ctx`'s
/// head ([`crate::hub_chain::HubChainVerified::holds_permissions`]) — so a revoked
/// member's generations stop verifying, the founder's included. Ordering
/// against what a reader already holds is [`check_follows`].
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
    let (signer, user, sig) = match (&rec.signer, &rec.signer_user, &rec.sig) {
        (None, None, None) if rec.gen == 1 => return Ok(()),
        (None, _, _) => {
            return Err(rej(
                "thread_unsigned_generation",
                format!(
                    "generation {} carries no signer; only generation 1 may",
                    rec.gen
                ),
            ))
        }
        (Some(s), Some(u), Some(g)) => (s, u, g),
        _ => {
            return Err(rej(
                "thread_bad_signature",
                "a signed record names signer, signerUser and sig",
            ))
        }
    };
    let bad = |d: &str| rej("thread_bad_signature", d.to_string());
    let st = ctx
        .user_state(user)
        .map_err(|_| bad("the signer's user chain does not verify"))?;
    if !st
        .active_device_pubkeys
        .iter()
        .any(|d| d.eq_ignore_ascii_case(signer))
    {
        return Err(bad("the signer is not an active device of its user"));
    }
    if !ctx.verified.holds_permissions(user) {
        return Err(bad("the signer's user is not a member of the hub"));
    }
    let vk_b =
        decode_hex_exact("signer", signer, 32).map_err(|_| bad("signer is not an Ed25519 key"))?;
    let vk_arr: [u8; 32] = vk_b
        .as_slice()
        .try_into()
        .map_err(|_| bad("signer length"))?;
    let vk = VerifyingKey::from_bytes(&vk_arr).map_err(|_| bad("signer is not an Ed25519 key"))?;
    let sig_b = decode_hex_exact("sig", sig, 64).map_err(|_| bad("sig must be 64 bytes of hex"))?;
    let sig_arr: [u8; 64] = sig_b.as_slice().try_into().map_err(|_| bad("sig length"))?;
    vk.verify_strict(
        &signing_message(ctx.hub(), rec)?,
        &ed25519_dalek::Signature::from_bytes(&sig_arr),
    )
    .map_err(|_| bad("the generation signature does not verify"))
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
        rk: RecipientKind::Thread as u8,
        rid: thread_rid(hub, &rec.thread)?,
        epoch: rec.gen,
        format: rec.format,
        pk: rec.pk.clone(),
    })
}

/// The header recipient for a CLIENT seal to a thread: only a verified, signed
/// generation (rule 2). `rec` must already have passed [`verify_record`].
pub fn client_thread_recipient(
    hub: &str,
    rec: &GenerationRecord,
) -> Result<Recipient, CryptoError> {
    if rec.signer.is_none() {
        return Err(rej(
            "thread_unsigned_seal",
            format!(
                "a client seals nothing to the unsigned generation {}",
                rec.gen
            ),
        ));
    }
    recipient_of(hub, rec)
}

/// The header recipient for a SERVER seal of inbound carrier content: the
/// thread's current generation, signed or the server-minted generation 1.
pub fn server_thread_recipient(
    hub: &str,
    rec: &GenerationRecord,
) -> Result<Recipient, CryptoError> {
    if rec.signer.is_none() && rec.gen != 1 {
        return Err(rej(
            "thread_unsigned_generation",
            format!("generation {} carries no signer", rec.gen),
        ));
    }
    recipient_of(hub, rec)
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
    hub: &str,
    thread: &str,
    format: u32,
    readers: &[Recipient],
    head: &ChainHead,
) -> Result<MintedGeneration1, CryptoError> {
    mint_generation_1_with_rng(hub, thread, format, readers, head, &mut OsRng)
}

pub(crate) fn mint_generation_1_with_rng<R: CryptoRng>(
    hub: &str,
    thread: &str,
    format: u32,
    readers: &[Recipient],
    head: &ChainHead,
    rng: &mut R,
) -> Result<MintedGeneration1, CryptoError> {
    let (sk, pk, sealed) = mint_inner(hub, thread, 1, format, readers, head, rng)?;
    drop(sk); // Zeroizing: wiped here, before anything is returned.
    let record = GenerationRecord {
        thread: thread.to_string(),
        gen: 1,
        format,
        pk: pk.clone(),
        signer: None,
        signer_user: None,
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
    let mut record = GenerationRecord {
        thread: thread.to_string(),
        gen,
        format,
        pk,
        signer: Some(hex::encode(signer.verifying_key().to_bytes())),
        signer_user: Some(signer_user.to_string()),
        sig: None,
    };
    let msg = signing_message(ctx.hub(), &record)?;
    record.sig = Some(hex::encode(signer.sign(&msg).to_bytes()));
    Ok((sk, Generation { record, sealed }))
}

/// Open a generation's secret with the epoch secret of one of its readers'
/// groups, and check it is the record's key (`thread_pk_mismatch`).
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
    let sk = crate::hpke_envelope::to_key(&pt)?;
    if !crate::ct_hex_eq(&kem::pk_hex_from_sk(rec.format, &sk)?, &rec.pk) {
        return Err(rej(
            "thread_pk_mismatch",
            format!("the sealed secret is not generation {}'s key", rec.gen),
        ));
    }
    Ok(sk)
}

/// The document a generation's secret is sealed under, for re-wrap jobs.
pub fn generation_doc(hub: &str, rec: &GenerationRecord) -> DocRef {
    key_doc(hub, &rec.thread, rec.gen)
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

    /// A generation `signer` signs at `ctx`'s head, sealed to a stand-in reader.
    fn signed(ctx: &HubContext, signer: &crate::device_keys::DeviceSecrets) -> GenerationRecord {
        let mut r = rng("thread_key tests");
        let (_, reader_pk) = kem::generate_with(2, &mut r).unwrap();
        let reader = Recipient {
            rk: RecipientKind::Thread as u8,
            rid: thread_rid(HUB, THREAD).unwrap(),
            epoch: 1,
            format: 2,
            pk: reader_pk,
        };
        mint_generation(
            ctx,
            &pk(signer),
            &signer.signing_key(),
            THREAD,
            2,
            2,
            &[reader],
            &mut r,
        )
        .unwrap()
        .1
        .record
    }

    /// Membership is the signer's permissions at the head, for the founder as
    /// for anyone: the founder's generations verify through the bootstrap
    /// (genesis, no bundle defined yet) and while they hold a role, and stop
    /// verifying once their role is revoked — as any revoked member's do.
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
        let at_genesis = signed(&boot, &founder);
        verify_record(&boot, &at_genesis, 2).unwrap();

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
        let founders = signed(&held, &founder);
        verify_record(&held, &founders, 2).unwrap();
        verify_record(&held, &at_genesis, 2).unwrap();

        // A revoked non-founder: the founder revokes the second admin.
        let mut b_other = Builder {
            hub: b.hub.clone(),
            links: b.links.clone(),
        };
        let others = signed(&held, &other);
        verify_record(&held, &others, 2).unwrap();
        b_other.push(
            &founder,
            head_of(&cf),
            json!({"type": "role_revoke", "user": o, "bundle": "role-hub-admin"}),
        );
        assert_eq!(
            verify_record(&ctx(&b_other, &users), &others, 2)
                .unwrap_err()
                .code(),
            "thread_bad_signature"
        );

        // The founder, revoked by the second admin, is refused the same way:
        // every generation they signed, the bootstrap's included.
        b.push(
            &other,
            head_of(&co),
            json!({"type": "role_revoke", "user": f, "bundle": "role-hub-admin"}),
        );
        let revoked = ctx(&b, &users);
        assert_eq!(revoked.state().founder, f, "the genesis fact never changes");
        assert!(!revoked.verified.holds_role(&f));
        for rec in [&at_genesis, &founders, &signed(&revoked, &founder)] {
            assert_eq!(
                verify_record(&revoked, rec, 2).unwrap_err().code(),
                "thread_bad_signature"
            );
        }
        verify_record(&revoked, &others, 2).unwrap();
    }
}
