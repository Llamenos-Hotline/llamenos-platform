//! A verified hub: the hub chain and its signers' user chains, verified once
//! by the crate, and the questions every format-2 operation asks of them.
//!
//! - Which epoch `pk` a group is at now, or was at for a given epoch (headers
//!   are sealed only to chain-signed keys; grants are checked against them).
//! - Who a group's members are (derived from the chain, never listed).
//! - Which devices a user has (their verified user sigchain).
//! - Whether a head a writer names is on this chain (the fork check, §5.7).
//!
//! It is always the output of a full crate verification (#3133 decision 7).
//! Nothing here is persisted.

use crate::errors::CryptoError;
use crate::hub_chain::{
    state_after, verify_hub_chain, verify_user_at_in_context, verify_user_in_context, ChainHead,
    EpochRecord, GroupState, HubChainInput, HubChainLink, HubChainVerified, HubState,
};
use crate::sealed::{rej, HeaderKind, Recipient};
use crate::sigchain::{SigchainLink, SigchainVerifiedState};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, MutexGuard};

/// The kind of a user's own group, as the chain names it.
pub const KIND_USER: &str = "user";
/// The kind of a reader-purpose group (`admins`, `members`, `perm:…`).
pub const KIND_PURPOSE: &str = "purpose";
/// The purpose word of the admins' group: a reader of every tier (§5.6).
pub const PURPOSE_ADMIN: &str = "admin";

/// A hub chain verified by the crate, with the user chains it was verified
/// against.
#[derive(Debug, Clone)]
pub struct HubContext {
    pub verified: HubChainVerified,
    links: Vec<HubChainLink>,
    user_chains: Vec<Vec<SigchainLink>>,
    memo: Memo,
    /// The `(group, epoch)` pairs the grant index this context was last given
    /// leaves unheld (#3729 rule 2; [`crate::group_keys::unheld_epochs`]).
    /// Computed from the index each time, never stored as a mark on a link:
    /// nothing is sealed to one, and its group is rotation pending.
    unheld: BTreeSet<(String, u64)>,
    /// The member-signed `(group, epoch)` pairs whose grant to this device
    /// did not open (#3609 ruling; [`Self::mark_unopenable`]). A client's own
    /// verdict, never the server's: it holds until the epoch is rotated.
    unopenable: BTreeSet<(String, u64)>,
}

/// What this context has already verified, keyed by everything the answer
/// depends on beyond the context's own `links` and `user_chains`, which never
/// change once it is built. A grant job seals one grant per member device per
/// epoch, and a grant verifier checks each one, and every grant asks for the
/// state at its head and for its granter's and recipient's user chains (§2.8).
/// Re-verifying the hub chain prefix for each of them made a batch quadratic in
/// the chain's length (#4000: 400 grants on a 40-member hub took 97s to seal and
/// 43s to verify). Only successes are kept: a refusal is recomputed, so it is
/// never served from here with less detail than it was found with.
#[derive(Debug, Default)]
struct Memo {
    states: Mutex<BTreeMap<u64, HubState>>,
    users: Mutex<BTreeMap<String, SigchainVerifiedState>>,
    users_at: Mutex<BTreeMap<(String, u64, String), SigchainVerifiedState>>,
}

/// A clone is a context over the same chains: it starts with nothing verified.
impl Clone for Memo {
    fn clone(&self) -> Self {
        Memo::default()
    }
}

/// The map behind `m`, whether or not a panic elsewhere poisoned it: every
/// entry is a finished verification, inserted whole, so none is half-written.
fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// `compute`'s answer for `key`, from `cache` when an earlier call verified it.
fn memoised<K: Ord + Clone, V: Clone>(
    cache: &Mutex<BTreeMap<K, V>>,
    key: K,
    compute: impl FnOnce() -> Result<V, CryptoError>,
) -> Result<V, CryptoError> {
    if let Some(hit) = held(cache).get(&key) {
        return Ok(hit.clone());
    }
    let value = compute()?;
    held(cache).insert(key, value.clone());
    Ok(value)
}

impl HubContext {
    /// Verify `input` (§5.4, against its anchor if any).
    pub fn verify(input: &HubChainInput) -> Result<Self, CryptoError> {
        let verified = verify_hub_chain(input)?;
        Ok(HubContext {
            verified,
            links: input.links.clone(),
            user_chains: input.user_chains.clone(),
            memo: Memo::default(),
            unheld: BTreeSet::new(),
            unopenable: BTreeSet::new(),
        })
    }

    /// Record the `(group, epoch)` pairs a grant index leaves unheld
    /// ([`crate::group_keys::unheld_epochs`]), replacing the last.
    pub fn set_unheld(&mut self, unheld: BTreeSet<(String, u64)>) {
        self.unheld = unheld;
    }

    /// The unheld `(group, epoch)` pairs this context was last given.
    pub fn unheld_pairs(&self) -> &BTreeSet<(String, u64)> {
        &self.unheld
    }

    /// Record that this device's grant of member-signed epoch `(group,
    /// epoch)` did not open to the secret its link names (#3609 ruling): the
    /// device treats that epoch as unheld until it is rotated, and reports it
    /// on the chain ([`crate::group_keys::Keyring::grant_report`]).
    pub fn mark_unopenable(&mut self, group: &str, epoch: u64) {
        self.unopenable.insert((group.to_string(), epoch));
    }

    /// The pairs [`Self::mark_unopenable`] recorded.
    pub fn unopenable_pairs(&self) -> &BTreeSet<(String, u64)> {
        &self.unopenable
    }

    /// Carry [`Self::mark_unopenable`]'s pairs over from an earlier context.
    pub fn set_unopenable(&mut self, unopenable: BTreeSet<(String, u64)>) {
        self.unopenable = unopenable;
    }

    /// Whether `g`'s current epoch is unheld, so that nothing is sealed to it
    /// and it is rotation pending until a role manager rotates it:
    ///
    /// - the grant index leaves it unheld (#3729 rule 2,
    ///   [`crate::group_keys::unheld_epochs`]): no grant reaches an active
    ///   device of its signer (of a member, for a signer outside the group) or
    ///   the escrow key it names — so after a restore it marks an epoch whose
    ///   link came back through a replay and whose grants did not — or, for an
    ///   epoch a mere member signed, a member it was made for (#3609);
    /// - a member of the group reported on the chain that their grant of it
    ///   does not open ([`HubChainVerified::reported`]; #3609 ruling); or
    /// - this device's own grant of it, signed by a member, did not open
    ///   ([`Self::mark_unopenable`]).
    pub fn unheld(&self, g: &GroupState) -> bool {
        let key = (g.group.clone(), g.epoch);
        self.unheld.contains(&key) || self.unopenable.contains(&key) || self.verified.reported(g)
    }

    /// Why a seal naming `g` writes it no header, by the closed code a seal
    /// whose only reader it is meets: `epoch_memberless`, or `epoch_unheld`.
    pub fn unsealable(&self, g: &GroupState) -> Option<&'static str> {
        if self.verified.memberless(g) {
            Some("epoch_memberless")
        } else if self.unheld(g) {
            Some("epoch_unheld")
        } else {
            None
        }
    }

    pub fn hub(&self) -> &str {
        &self.verified.hub
    }

    /// The validated head every header and grant this device writes binds.
    pub fn head(&self) -> &ChainHead {
        &self.verified.head
    }

    pub fn state(&self) -> &HubState {
        &self.verified.state
    }

    /// `user`'s verified user chain.
    pub fn user_state(&self, user: &str) -> Result<SigchainVerifiedState, CryptoError> {
        memoised(&self.memo.users, user.to_string(), || {
            verify_user_in_context(user, &self.user_chains, &self.links)
        })
    }

    /// Whether `user`'s verified chain contains a device removal no hub link
    /// has acknowledged yet. This is the surviving device's local maintenance
    /// trigger; other groups become pending only after that acknowledgement.
    pub fn device_removal_unacknowledged(&self, user: &str) -> Result<bool, CryptoError> {
        self.user_state(user)?;
        let latest = self
            .user_chains
            .iter()
            .filter(|chain| chain.first().is_some_and(|link| link.signer_pubkey == user))
            .flatten()
            .filter(|link| {
                serde_json::from_str::<serde_json::Value>(&link.payload_json)
                    .ok()
                    .and_then(|payload| payload.get("type")?.as_str().map(str::to_string))
                    .as_deref()
                    == Some("device_remove")
            })
            .map(|link| link.seq)
            .max()
            .unwrap_or(0);
        let acknowledged = self
            .verified
            .device_removals
            .get(user)
            .map(|(_, removal)| *removal)
            .unwrap_or(0);
        Ok(latest > acknowledged)
    }

    /// Whether `user`'s verified user chain, at its head, has rotated the PUK
    /// since its last device removal (DL-2): what the verifier requires of a
    /// member who signs a removal rotation (#3609) at the head the link pins,
    /// asked here of the head a client of `user`'s would pin.
    pub fn puk_rotated_since_device_removal(&self, user: &str) -> Result<bool, CryptoError> {
        let head = self.own_user_head(user)?;
        let chain = self
            .user_chains
            .iter()
            .find(|chain| chain.first().is_some_and(|link| link.signer_pubkey == user))
            .map(Vec::as_slice)
            .unwrap_or_default();
        Ok(crate::hub_chain::puk_follows_device_removal(chain, &head))
    }

    /// `user`'s verified user chain at exactly `head`.
    pub fn user_state_at(
        &self,
        user: &str,
        head: &ChainHead,
    ) -> Result<SigchainVerifiedState, CryptoError> {
        memoised(
            &self.memo.users_at,
            (user.to_string(), head.seq, head.hash.clone()),
            || verify_user_at_in_context(user, head, &self.user_chains, &self.links),
        )
    }

    /// The signer's own user-chain head as this context holds it: what a
    /// writer pins so readers can judge it at the point it signed.
    pub fn own_user_head(&self, user: &str) -> Result<ChainHead, CryptoError> {
        let st = self.user_state(user)?;
        Ok(ChainHead {
            seq: st.head_seq,
            hash: st.head_hash,
        })
    }

    /// Judge a signer at the point it signed (§2.7, §2.8 check 3), never by
    /// whether it is still active now: `device` is active in `user`'s chain at
    /// the `user_head` the signature pins, and that head is not below the
    /// highest one the hub chain had already seen `user` reference by
    /// `hub_head` (D13, as for a hub link) — so a device removed before it
    /// signed cannot pin a head from before its removal once the hub has seen
    /// the newer one. Returns the chain-derived state at `hub_head`, for the
    /// caller's permission half. `refuse` names the caller's rejection; a
    /// `hub_head` off this chain is the fork alert, unchanged.
    pub fn signer_state_at(
        &self,
        user: &str,
        device: &str,
        user_head: &ChainHead,
        hub_head: &ChainHead,
        refuse: impl Fn(String) -> CryptoError,
    ) -> Result<HubState, CryptoError> {
        let at = self.state_at(hub_head)?;
        if let Some(seen) = at.user_head(user) {
            if user_head.seq < seen.seq
                || (user_head.seq == seen.seq && !crate::ct_hex_eq(&user_head.hash, &seen.hash))
            {
                return Err(refuse(format!(
                    "the signature pins {user}'s user head {}, below the {} the hub chain had seen by seq {}",
                    user_head.seq, seen.seq, hub_head.seq
                )));
            }
        }
        let st = self.user_state_at(user, user_head).map_err(|e| {
            refuse(format!(
                "{user}'s user chain has no head {} to judge the signer at: {e}",
                user_head.seq
            ))
        })?;
        if !st
            .active_device_pubkeys
            .iter()
            .any(|d| crate::ct_hex_eq(d, device))
        {
            return Err(refuse(format!(
                "{device} is not an active device of {user} at its user head {}",
                user_head.seq
            )));
        }
        Ok(at)
    }

    /// Whether `device` is an active device of `user` in the user chain this
    /// context holds — a WRITE-time question (a write guard, a seal to a key
    /// the device holds), never a reason to stop reading history.
    pub fn device_active_now(&self, user: &str, device: &str) -> bool {
        self.user_state(user).is_ok_and(|st| {
            st.active_device_pubkeys
                .iter()
                .any(|d| crate::ct_hex_eq(d, device))
        })
    }

    /// The chain-derived state at `head`, which must be on this chain: a
    /// different hash at its seq is the fork alert (§5.7); a seq past this
    /// chain's head means the reader must fetch forward first.
    pub fn state_at(&self, head: &ChainHead) -> Result<HubState, CryptoError> {
        // The head is checked on every call, so a seq names one prefix of
        // `links`: the one whose last link has this head's hash.
        self.check_head(head)?;
        memoised(&self.memo.states, head.seq, || {
            let n = usize::try_from(head.seq).unwrap_or(usize::MAX);
            state_after(&self.links[..n], &self.user_chains)
        })
    }

    /// Refuse a head that is not on this chain.
    pub fn check_head(&self, head: &ChainHead) -> Result<(), CryptoError> {
        let n = usize::try_from(head.seq).unwrap_or(usize::MAX);
        if head.seq == 0 {
            return Err(rej("invalid_head", "a head names seq ≥ 1"));
        }
        match self.links.get(n - 1) {
            None => Err(rej(
                "head_ahead",
                format!(
                    "head seq {} is past this chain's head {}: fetch forward",
                    head.seq, self.verified.head.seq
                ),
            )),
            Some(l) if crate::ct_hex_eq(&l.entry_hash, &head.hash) => Ok(()),
            Some(_) => Err(CryptoError::HubChainRejected {
                code: "chain_fork",
                detail: format!("a write names a different link at seq {}", head.seq),
            }),
        }
    }

    /// The user who signed link `seq` on this chain.
    pub fn link_signer(&self, seq: u64) -> Result<&str, CryptoError> {
        let n = usize::try_from(seq).unwrap_or(usize::MAX);
        self.links
            .get(n.wrapping_sub(1))
            .map(|l| l.signer_user.as_str())
            .ok_or_else(|| rej("head_ahead", format!("no link at seq {seq}")))
    }

    /// The entry hash of link `seq` on this chain.
    pub fn link_hash(&self, seq: u64) -> Result<String, CryptoError> {
        let n = usize::try_from(seq).unwrap_or(usize::MAX);
        self.links
            .get(n.wrapping_sub(1))
            .map(|l| l.entry_hash.clone())
            .ok_or_else(|| rej("head_ahead", format!("no link at seq {seq}")))
    }

    pub fn group(&self, group: &str) -> Result<&GroupState, CryptoError> {
        self.verified.group(group).ok_or_else(|| {
            rej(
                "unknown_group",
                format!("the chain declares no group {group}"),
            )
        })
    }

    /// The current group of `kind` / `subject`.
    pub fn group_for(&self, kind: &str, subject: &str) -> Result<&GroupState, CryptoError> {
        self.verified.group_for(kind, subject).ok_or_else(|| {
            rej(
                "unknown_group",
                format!("the chain declares no {kind} group for {subject}"),
            )
        })
    }

    pub fn epoch(&self, group: &str, epoch: u64) -> Result<&EpochRecord, CryptoError> {
        self.verified.epoch(group, epoch).ok_or_else(|| {
            rej(
                "unknown_epoch",
                format!("the chain has no epoch {epoch} of group {group}"),
            )
        })
    }

    /// The header recipient for a group's epoch, from its chain-signed `pk`.
    pub fn recipient(&self, group: &str, epoch: u64) -> Result<Recipient, CryptoError> {
        let e = self.epoch(group, epoch)?;
        Ok(Recipient {
            hk: HeaderKind::Group as u8,
            rid: e.group.clone(),
            epoch: u32::try_from(e.epoch).map_err(|_| rej("invalid_epoch", "epoch > u32"))?,
            format: u32::try_from(e.format).map_err(|_| rej("unknown_format", "format > u32"))?,
            pk: e.pk.clone(),
        })
    }

    /// The header recipient for a group's CURRENT epoch per the chain.
    /// Refused for a memberless epoch (`epoch_memberless`,
    /// [`HubChainVerified::memberless`]): nothing is sealed to an epoch the
    /// chain gave no member at its link (#2961 ruling on empty groups), and
    /// for an unheld one (`epoch_unheld`, [`Self::unheld`]; #3729 rule 2). A
    /// seal naming such a group as one reader among others leaves it out
    /// ([`Self::sealable`]); a re-wrap to it waits until the group has been
    /// rotated.
    pub fn current_recipient(&self, group: &str) -> Result<Recipient, CryptoError> {
        let g = self.group(group)?;
        match self.unsealable(g) {
            Some(code @ "epoch_memberless") => Err(rej(
                code,
                format!(
                    "epoch {} of group {} was made while the group had no members: nothing is sealed to it",
                    g.epoch, g.group
                ),
            )),
            Some(code) => Err(rej(
                code,
                format!(
                    "epoch {} of group {} is unheld: its grants were lost (a restore), so nothing is sealed to it until it is rotated",
                    g.epoch, g.group
                ),
            )),
            None => self.recipient(&g.group, g.epoch),
        }
    }

    /// Whether a seal naming `g` as a reader writes it a header: not while its
    /// current epoch is memberless or unheld ([`Self::current_recipient`]).
    pub fn sealable(&self, g: &GroupState) -> bool {
        self.unsealable(g).is_none()
    }

    /// Whether `user` is a member of `group` per the current state. A user
    /// group's subject is in it only while they are in the hub.
    pub fn is_member(&self, group: &str, user: &str) -> Result<bool, CryptoError> {
        let g = self.group(group)?;
        Ok(g.members.iter().any(|m| m == user)
            && (g.kind != KIND_USER || self.verified.holds_role(user)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_keys::DeviceSecrets;
    use crate::hub_chain::tests::{
        bundle_body, device, genesis_body, head_of, pk, user_chain, Builder, ADMIN_PERMS,
    };
    use crate::hub_chain::HubChainInput;
    use crate::sigchain::{create_sigchain_link, sign_device_pop, DEVICE_KEM_FORMAT};
    use serde_json::json;

    const HUB: &str = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

    /// `first`'s user chain with a `device_add` for each of `added`, so the
    /// chain has a prefix head at every seq from 1 to `added.len() + 1`.
    fn chain_with(first: &DeviceSecrets, added: &[DeviceSecrets]) -> Vec<SigchainLink> {
        let mut chain = user_chain(first);
        let user = pk(first);
        for (i, d) in added.iter().enumerate() {
            let kem_pk = hex::encode(d.kem_pubkey());
            let payload = json!({
                "type": "device_add",
                "deviceId": format!("dev-{}", i + 2),
                "devicePubkey": pk(d),
                "deviceEncryptionPubkey": hex::encode(d.encryption_pubkey().to_bytes()),
                "encryptionPubkey": kem_pk,
                "format": DEVICE_KEM_FORMAT,
                "pop": sign_device_pop(d, &user, &kem_pk, DEVICE_KEM_FORMAT).unwrap(),
            });
            let prev = chain.last().unwrap().entry_hash.clone();
            let seq = chain.len() as u64 + 1;
            chain.push(
                create_sigchain_link(
                    first,
                    &format!("l{seq}"),
                    "dev",
                    seq,
                    Some(prev),
                    &format!("2026-11-28T00:00:0{seq}Z"),
                    &payload.to_string(),
                )
                .unwrap(),
            );
        }
        chain
    }

    /// A four-link hub whose admin has three devices and whose volunteer has
    /// two, so each user chain has heads below its tip.
    struct World {
        input: HubChainInput,
        /// Each signer's user key and user chain.
        users: Vec<(String, Vec<SigchainLink>)>,
    }

    fn world() -> World {
        let (admin, vol) = (device(1), device(2));
        let ca = chain_with(&admin, &[device(3), device(4)]);
        let cv = chain_with(&vol, &[device(5)]);
        let (a, v) = (pk(&admin), pk(&vol));
        let mut b = Builder::new(HUB);
        b.push(&admin, head_of(&ca), genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-volunteer", &["calls:answer"]),
            )
            .push(
                &admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": v, "bundle": "role-volunteer"}),
            );
        World {
            input: HubChainInput {
                links: b.links.clone(),
                user_chains: vec![ca.clone(), cv.clone()],
                hub_chains: vec![],
                anchor: None,
                hub_anchors: vec![],
            },
            users: vec![(a, ca), (v, cv)],
        }
    }

    /// Everything an answer says, comparable across calls and contexts:
    /// SigchainVerifiedState has no PartialEq, but its Debug form lists every
    /// field; a refusal is its closed code and its whole message.
    fn outcome<T: std::fmt::Debug>(
        r: Result<T, CryptoError>,
    ) -> Result<String, (&'static str, String)> {
        r.map(|v| format!("{v:?}"))
            .map_err(|e| (e.code(), e.to_string()))
    }

    fn head(link: &SigchainLink) -> ChainHead {
        ChainHead {
            seq: link.seq,
            hash: link.entry_hash.clone(),
        }
    }

    /// The memo answers exactly what verifying again answers (#4000): at every
    /// head, on the first ask and the second, and from a clone. A head with
    /// another hash at a cached seq is still the fork it was, because the head
    /// is checked on every call before the memo is read.
    #[test]
    fn a_memoised_answer_is_the_answer_verifying_again_gives() {
        let w = world();
        let (links, users) = (&w.input.links, &w.input.user_chains);
        let ctx = HubContext::verify(&w.input).unwrap();

        for (i, link) in links.iter().enumerate() {
            let head = ChainHead {
                seq: link.seq,
                hash: link.entry_hash.clone(),
            };
            let fresh = state_after(&links[..=i], users).unwrap();
            assert_eq!(ctx.state_at(&head).unwrap(), fresh);
            assert_eq!(
                ctx.state_at(&head).unwrap(),
                fresh,
                "the second ask is served from the memo"
            );
            assert_eq!(ctx.clone().state_at(&head).unwrap(), fresh);
            let forked = ChainHead {
                seq: link.seq,
                hash: "00".repeat(32),
            };
            let err = ctx.state_at(&forked).unwrap_err();
            assert!(
                matches!(
                    err,
                    CryptoError::HubChainRejected {
                        code: "chain_fork",
                        ..
                    }
                ),
                "{err:?}"
            );
        }

        for (user, _) in &w.users {
            let fresh = outcome(verify_user_in_context(user, users, links));
            assert!(fresh.is_ok(), "{fresh:?}");
            assert_eq!(outcome(ctx.user_state(user)), fresh);
            assert_eq!(outcome(ctx.user_state(user)), fresh);
        }
    }

    /// `user_state_at` answers what verifying again answers at EVERY prefix
    /// head of each user chain, not only at its tip; and once a (user, seq) is
    /// cached, any other hash at that seq — a forged one, or the hash of
    /// another prefix — is refused as a fresh verification refuses it, because
    /// the memo is keyed by the head's hash as well as its seq.
    #[test]
    fn user_state_at_is_memoised_per_prefix_head_and_its_hash() {
        let w = world();
        let (links, users) = (&w.input.links, &w.input.user_chains);
        let ctx = HubContext::verify(&w.input).unwrap();

        for (user, chain) in &w.users {
            for link in chain {
                let at = head(link);
                let fresh = outcome(verify_user_at_in_context(user, &at, users, links));
                assert!(fresh.is_ok(), "{user} at {}: {fresh:?}", at.seq);
                assert_eq!(outcome(ctx.user_state_at(user, &at)), fresh);
                assert_eq!(
                    outcome(ctx.user_state_at(user, &at)),
                    fresh,
                    "the second ask is served from the memo"
                );
                assert_eq!(outcome(ctx.clone().user_state_at(user, &at)), fresh);
            }
            // Every (user, seq) above is cached now: a different hash at any of
            // them must still be judged, never served the cached success.
            for link in chain {
                let others = chain
                    .iter()
                    .filter(|l| l.seq != link.seq)
                    .map(|l| l.entry_hash.clone());
                for hash in std::iter::once("00".repeat(32)).chain(others) {
                    let forged = ChainHead {
                        seq: link.seq,
                        hash,
                    };
                    let fresh = outcome(verify_user_at_in_context(user, &forged, users, links));
                    assert_eq!(
                        fresh.as_ref().map_err(|(code, _)| *code),
                        Err("chain_user_head"),
                        "{user} at {}: {fresh:?}",
                        forged.seq
                    );
                    assert_eq!(outcome(ctx.user_state_at(user, &forged)), fresh);
                    assert_eq!(outcome(ctx.user_state_at(user, &forged)), fresh);
                }
            }
        }
    }

    /// Only successes are memoised (#4000): a refusal is recomputed every time,
    /// so it comes back with the code and detail a fresh context gives — even
    /// for a user, and at a seq, whose success is already in the memo, and
    /// even after the refusal has been asked before.
    #[test]
    fn a_refusal_is_never_memoised() {
        let w = world();
        let (links, users) = (&w.input.links, &w.input.user_chains);
        let ctx = HubContext::verify(&w.input).unwrap();

        for (user, chain) in &w.users {
            let tip = head_of(chain);
            let ok = outcome(ctx.user_state_at(user, &tip));
            assert!(ok.is_ok(), "{ok:?}");
            assert!(outcome(ctx.user_state(user)).is_ok());

            // Same seq as the cached success, another hash.
            let forged = ChainHead {
                seq: tip.seq,
                hash: "00".repeat(32),
            };
            // A head past the end of the user chain.
            let ahead = ChainHead {
                seq: tip.seq + 1,
                hash: tip.hash.clone(),
            };
            for refused in [&forged, &ahead] {
                let fresh = outcome(
                    HubContext::verify(&w.input)
                        .unwrap()
                        .user_state_at(user, refused),
                );
                assert_eq!(
                    fresh.as_ref().map_err(|(code, _)| *code),
                    Err("chain_user_head"),
                    "{fresh:?}"
                );
                assert_eq!(
                    fresh,
                    outcome(verify_user_at_in_context(user, refused, users, links))
                );
                for _ in 0..2 {
                    assert_eq!(outcome(ctx.user_state_at(user, refused)), fresh);
                    assert_eq!(
                        outcome(ctx.user_state_at(user, &tip)),
                        ok,
                        "a refusal leaves the cached success as it was"
                    );
                }
            }
        }

        // Every seq of the hub chain cached, then a head past its end: still
        // `head_ahead` with a fresh context's detail, every time.
        for link in links {
            ctx.state_at(&ChainHead {
                seq: link.seq,
                hash: link.entry_hash.clone(),
            })
            .unwrap();
        }
        let last = links.last().unwrap();
        let ahead = ChainHead {
            seq: last.seq + 1,
            hash: last.entry_hash.clone(),
        };
        let fresh = outcome(HubContext::verify(&w.input).unwrap().state_at(&ahead));
        assert_eq!(
            fresh.as_ref().map_err(|(code, _)| *code),
            Err("head_ahead"),
            "{fresh:?}"
        );
        assert_eq!(outcome(ctx.state_at(&ahead)), fresh);
        assert_eq!(outcome(ctx.state_at(&ahead)), fresh);
    }
}
