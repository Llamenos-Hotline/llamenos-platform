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
use crate::sealed::{rej, Recipient, RecipientKind};
use crate::sigchain::{SigchainLink, SigchainVerifiedState};
use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};

/// The kind of a user's own group, as the chain names it.
pub const KIND_USER: &str = "user";
/// The kind of a reader-purpose group (`admins`, `members`, `perm:…`).
pub const KIND_PURPOSE: &str = "purpose";

/// A hub chain verified by the crate, with the user chains it was verified
/// against.
#[derive(Debug, Clone)]
pub struct HubContext {
    pub verified: HubChainVerified,
    links: Vec<HubChainLink>,
    user_chains: Vec<Vec<SigchainLink>>,
    memo: Memo,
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
        })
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
            rk: RecipientKind::Group as u8,
            rid: e.group.clone(),
            epoch: u32::try_from(e.epoch).map_err(|_| rej("invalid_epoch", "epoch > u32"))?,
            format: u32::try_from(e.format).map_err(|_| rej("unknown_format", "format > u32"))?,
            pk: e.pk.clone(),
        })
    }

    /// The header recipient for a group's CURRENT epoch per the chain.
    /// Refused for a memberless epoch (`epoch_memberless`,
    /// [`HubChainVerified::memberless`]): nothing is sealed to an epoch the
    /// chain gave no member at its link (#2961 ruling on empty groups). A seal
    /// naming such a group as one reader among others leaves it out
    /// ([`Self::sealable`]); a re-wrap to it waits until the group has a
    /// member and has been rotated.
    pub fn current_recipient(&self, group: &str) -> Result<Recipient, CryptoError> {
        let g = self.group(group)?;
        if self.verified.memberless(g) {
            return Err(rej(
                "epoch_memberless",
                format!(
                    "epoch {} of group {} was made while the group had no members: nothing is sealed to it",
                    g.epoch, g.group
                ),
            ));
        }
        self.recipient(&g.group, g.epoch)
    }

    /// Whether a seal naming `g` as a reader writes it a header: not while its
    /// current epoch is memberless ([`Self::current_recipient`]).
    pub fn sealable(&self, g: &GroupState) -> bool {
        !self.verified.memberless(g)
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
    use crate::hub_chain::tests::{
        bundle_body, device, genesis_body, head_of, pk, user_chain, Builder, ADMIN_PERMS,
    };
    use crate::hub_chain::HubChainInput;
    use serde_json::json;

    const HUB: &str = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

    /// The memo answers exactly what verifying again answers (#4000): at every
    /// head, on the first ask and the second, and from a clone. A head with
    /// another hash at a cached seq is still the fork it was, because the head
    /// is checked on every call before the memo is read.
    #[test]
    fn a_memoised_answer_is_the_answer_verifying_again_gives() {
        let (admin, vol) = (device(1), device(2));
        let (ca, cv) = (user_chain(&admin), user_chain(&vol));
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
        let users = vec![ca.clone(), cv.clone()];
        let ctx = HubContext::verify(&HubChainInput {
            links: b.links.clone(),
            user_chains: users.clone(),
            hub_chains: vec![],
            anchor: None,
            hub_anchors: vec![],
        })
        .unwrap();

        for (i, link) in b.links.iter().enumerate() {
            let head = ChainHead {
                seq: link.seq,
                hash: link.entry_hash.clone(),
            };
            let fresh = state_after(&b.links[..=i], &users).unwrap();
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

        // SigchainVerifiedState has no PartialEq; its Debug form lists every field.
        let same = |x: &SigchainVerifiedState, y: &SigchainVerifiedState| {
            format!("{x:?}") == format!("{y:?}")
        };
        for (user, chain) in [(&a, &ca), (&v, &cv)] {
            let fresh = verify_user_in_context(user, &users, &b.links).unwrap();
            assert!(same(&ctx.user_state(user).unwrap(), &fresh));
            assert!(same(&ctx.user_state(user).unwrap(), &fresh));
            let head = head_of(chain);
            let fresh_at = verify_user_at_in_context(user, &head, &users, &b.links).unwrap();
            assert!(same(&ctx.user_state_at(user, &head).unwrap(), &fresh_at));
            assert!(same(&ctx.user_state_at(user, &head).unwrap(), &fresh_at));
        }
        // A refusal is never memoised: an unknown user is refused every time.
        assert!(ctx.user_state(&"ab".repeat(32)).is_err());
        assert!(ctx.user_state(&"ab".repeat(32)).is_err());
    }
}
