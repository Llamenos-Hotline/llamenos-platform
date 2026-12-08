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
    state_after, verify_hub_chain, verify_user_in_context, ChainHead, EpochRecord, GroupState,
    HubChainInput, HubChainLink, HubChainVerified, HubState,
};
use crate::sealed::{rej, Recipient, RecipientKind};
use crate::sigchain::{SigchainLink, SigchainVerifiedState};

/// The kind of a user's own group, as the chain names it.
pub const KIND_USER: &str = "user";

/// A hub chain verified by the crate, with the user chains it was verified
/// against.
#[derive(Debug, Clone)]
pub struct HubContext {
    pub verified: HubChainVerified,
    links: Vec<HubChainLink>,
    user_chains: Vec<Vec<SigchainLink>>,
}

impl HubContext {
    /// Verify `input` (§5.4, against its anchor if any).
    pub fn verify(input: &HubChainInput) -> Result<Self, CryptoError> {
        let verified = verify_hub_chain(input)?;
        Ok(HubContext {
            verified,
            links: input.links.clone(),
            user_chains: input.user_chains.clone(),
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
        verify_user_in_context(user, &self.user_chains, &self.links)
    }

    /// The chain-derived state at `head`, which must be on this chain: a
    /// different hash at its seq is the fork alert (§5.7); a seq past this
    /// chain's head means the reader must fetch forward first.
    pub fn state_at(&self, head: &ChainHead) -> Result<HubState, CryptoError> {
        self.check_head(head)?;
        let n = usize::try_from(head.seq).unwrap_or(usize::MAX);
        state_after(&self.links[..n], &self.user_chains)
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
    pub fn current_recipient(&self, group: &str) -> Result<Recipient, CryptoError> {
        let g = self.group(group)?;
        self.recipient(&g.group, g.epoch)
    }

    /// Whether `user` is a member of `group` per the current state. A user
    /// group's subject is in it only while they are in the hub.
    pub fn is_member(&self, group: &str, user: &str) -> Result<bool, CryptoError> {
        let g = self.group(group)?;
        Ok(g.members.iter().any(|m| m == user)
            && (g.kind != KIND_USER || self.verified.holds_role(user)))
    }
}
