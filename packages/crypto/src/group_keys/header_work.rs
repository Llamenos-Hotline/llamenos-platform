//! The re-wrap pass's verdict (#3716, #4035 item 9): which stale headers of a
//! page of tiers are deleted (ruling 1), which re-wraps, adds and mints the
//! asking device is served, and what stays pending.
//!
//! The server walks its stored tiers and writes what this returns; it decides
//! no rule itself. Everything is judged from the verified chain, the grant
//! rows the server holds (who holds which epoch), and — for a signed thread
//! generation — the reader set the record signs, verified here. The server's
//! word decides nothing a device relies on: every served target is proven
//! again by the device's own crate before anything is wrapped
//! ([`super::check_provable_target`], [`super::check_reader_missed`]), so a
//! lying server costs availability (work not served, or a deletion of what
//! nobody current reads), never a wrap to a reader the device cannot prove.
//!
//! Ops `judgeTiers` (the pass) and `judgeHeaderWrite` (the write guard on a
//! posted header, [`WorkView::judge_write`]); see [`super::server_call`].

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::{stale_epochs, GroupRef};
use crate::crypto_format::CRYPTO_FORMAT_CURRENT;
use crate::errors::CryptoError;
use crate::hub_chain::GroupState;
use crate::hub_context::{HubContext, KIND_PURPOSE, PURPOSE_ADMIN};
use crate::sealed::{rej, Header, HeaderKind};
use crate::thread_key::{self, Generation};

/// Where a tier is stored: the generic header table, a thread-key
/// generation, or a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkSource {
    Document,
    Generation,
    Message,
}

/// One grant row the server holds: `owner` was granted `group`'s `epoch`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Holding {
    pub group: String,
    pub epoch: u64,
    pub owner: String,
}

/// The `admin` header a device without `hubs:manage-members` added to a
/// thread tier: nothing has checked that it wraps the tier's key.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provisional {
    pub rid: String,
    pub epoch: u32,
}

/// One stored tier the pass judges.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTier {
    pub source: WorkSource,
    /// A document's or a message's headers. A generation's come from
    /// `generation` and this is empty.
    #[serde(default)]
    pub headers: Vec<Header>,
    /// The thread's declared readers (`threadReadersFor`); none for a document.
    #[serde(default)]
    pub readers: Vec<GroupRef>,
    #[serde(default)]
    pub provisional: Option<Provisional>,
    /// A generation tier: the generation (record and sealed secret).
    #[serde(default)]
    pub generation: Option<Generation>,
    /// A generation tier: whether it is its thread's current generation,
    /// which is never changed in place (work on it is a mint of the next).
    #[serde(default)]
    pub current: bool,
}

/// A served item's target: always a group (a mint names its thread, which
/// the server adds, since only it knows the thread's routing).
#[derive(Debug, Clone, Serialize)]
pub struct Target {
    pub group: String,
}

/// One item of work for the asking device (`HeaderWorkItem` without the
/// document, which the server knows).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItem {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header: Option<Header>,
    pub headers: Vec<Header>,
    pub to: Target,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaces: Option<Header>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<Header>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<Generation>,
}

/// The verdict on one tier.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TierVerdict {
    /// Indices into the tier's headers the server deletes now (ruling 1, and
    /// a lapsed group's header beside a current reader, item 6).
    pub deleted: Vec<usize>,
    pub items: Vec<WorkItem>,
    /// Stale headers left standing that this device is not served, and
    /// missing signed readers nobody asking can add: pending work.
    pub waiting: u32,
    /// Headers naming a lapsed group that stay: nobody can act on them.
    pub lapsed: u32,
    /// A current generation: the asking device is served the mint of the next.
    pub mint: bool,
}

/// A header as a compare-and-set names it.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HeaderRef {
    pub tier: u8,
    pub hk: u8,
    pub rid: String,
    pub epoch: u32,
}

impl HeaderRef {
    fn names(&self, h: &Header) -> bool {
        h.tier == self.tier && h.hk == self.hk && h.rid == self.rid && h.epoch == self.epoch
    }
}

/// One posted header write (`POST /headers/rewrap`, #2961 A4, #3716): replace
/// `from` with `to`, add `to` (`from` absent), or discard `from` (`to` absent).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeaderWrite {
    pub source: WorkSource,
    /// The stored tier, or absent when the server holds none (nothing is written).
    #[serde(default)]
    pub tier: Option<WorkTier>,
    #[serde(default)]
    pub from: Option<HeaderRef>,
    #[serde(default)]
    pub to: Option<Header>,
    #[serde(default)]
    pub via: Option<HeaderRef>,
}

/// What a write does to a thread tier's provisional `admin` header record.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProvisionalChange {
    Keep,
    /// Record `to` as provisional: unchecked.
    Set,
    Clear,
}

/// The verdict on a posted header write: the tier's headers to store, or
/// `None` when the compare-and-set misses (the tier or `from` is gone).
#[derive(Debug, Clone, Serialize)]
pub struct WriteVerdict {
    pub headers: Option<Vec<Header>>,
    pub provisional: ProvisionalChange,
}

/// What the whole page is judged against, built once.
pub struct WorkView<'a> {
    ctx: &'a HubContext,
    caller: &'a str,
    manager: bool,
    by_id: BTreeMap<&'a str, &'a GroupState>,
    admin: Option<&'a GroupState>,
    memberless: BTreeSet<&'a str>,
    lapsed: BTreeSet<&'a str>,
    /// Awaiting a rotation: one a departed party can still hold
    /// (`rotation_pending`), or whose current epoch the grant index leaves
    /// unheld (#3729, `epoch_unheld`).
    awaits: BTreeSet<&'a str>,
    /// Awaiting a removal rotation (`rotation_pending`).
    pending: BTreeSet<&'a str>,
    /// Current epoch unheld (#3729, `epoch_unheld`).
    unheld: BTreeSet<&'a str>,
    /// `(group, epoch)` → the current members of the group holding it. A
    /// lapsed group has no current member, whatever its subject.
    holders: BTreeMap<(String, u64), BTreeSet<String>>,
}

impl<'a> WorkView<'a> {
    pub fn new(ctx: &'a HubContext, caller: &'a str, manager: bool, holdings: &[Holding]) -> Self {
        let groups = &ctx.state().groups;
        let by_id: BTreeMap<&str, &GroupState> =
            groups.iter().map(|g| (g.group.as_str(), g)).collect();
        let lapsed: BTreeSet<&str> = groups
            .iter()
            .filter(|g| !ctx.verified.can_rotate(g))
            .map(|g| g.group.as_str())
            .collect();
        let memberless = groups
            .iter()
            .filter(|g| ctx.verified.memberless(g))
            .map(|g| g.group.as_str())
            .collect();
        let pending: BTreeSet<&str> = stale_epochs(ctx).map(|(g, _)| g.group.as_str()).collect();
        let unheld: BTreeSet<&str> = groups
            .iter()
            .filter(|g| ctx.unheld(g))
            .map(|g| g.group.as_str())
            .collect();
        let awaits = pending.union(&unheld).copied().collect();
        let mut holders: BTreeMap<(String, u64), BTreeSet<String>> = BTreeMap::new();
        for h in holdings {
            let current = !lapsed.contains(h.group.as_str())
                && by_id
                    .get(h.group.as_str())
                    .is_some_and(|g| g.members.contains(&h.owner));
            if current {
                holders
                    .entry((h.group.clone(), h.epoch))
                    .or_default()
                    .insert(h.owner.clone());
            }
        }
        Self {
            ctx,
            caller,
            manager,
            by_id,
            admin: ctx.group_for(KIND_PURPOSE, PURPOSE_ADMIN).ok(),
            memberless,
            lapsed,
            awaits,
            pending,
            unheld,
            holders,
        }
    }

    fn any_holder(&self, h: &Header) -> bool {
        h.hk == HeaderKind::Group as u8
            && self
                .holders
                .get(&(h.rid.clone(), u64::from(h.epoch)))
                .is_some_and(|s| !s.is_empty())
    }

    fn caller_holds(&self, h: &Header) -> bool {
        h.hk == HeaderKind::Group as u8
            && self
                .holders
                .get(&(h.rid.clone(), u64::from(h.epoch)))
                .is_some_and(|s| s.contains(self.caller))
    }

    fn is_admin(&self, group: &str) -> bool {
        self.admin.is_some_and(|a| a.group == group)
    }

    /// The tier's headers: a generation's come from the generation.
    fn tier_headers(t: &WorkTier) -> Result<&[Header], CryptoError> {
        match (t.source, &t.generation) {
            (WorkSource::Generation, Some(g)) if t.headers.is_empty() => Ok(&g.sealed.headers),
            (WorkSource::Generation, _) => Err(rej(
                "invalid_format",
                "a generation tier carries its generation, and no headers of its own",
            )),
            (_, Some(_)) => Err(rej(
                "invalid_format",
                "only a generation tier carries a generation",
            )),
            (_, None) => Ok(&t.headers),
        }
    }

    /// The write guard on one posted header (op `judgeHeaderWrite`, #4035
    /// item 9): nothing here can tell whether `to` wraps the same key as the
    /// tier, so only someone who reads the tier may write its header.
    ///
    /// - a re-wrap: a member of the header's group, holding a grant of the
    ///   epoch it replaces (never a role manager outside it), to that group's
    ///   current epoch;
    /// - a re-wrap through another header (`via`, #3716 ruling 2): a role
    ///   manager holding the epoch of `via`, another header of a thread tier,
    ///   re-wraps a header to its group's current epoch when that group is
    ///   provable — `admin`, or a group a signed generation's verified reader
    ///   set names. The unsigned generation 1 and a message sealed straight to
    ///   groups prove nothing beyond `admin`;
    /// - an add (ruling 4 and its mirror): the `admin` group, to thread content
    ///   with no header for it, by a member holding the epoch of one of the
    ///   tier's headers; or, by a role manager, a group the signed set names.
    ///   Written by a caller without `hubs:manage-members`, an `admin` header is
    ///   recorded as provisional;
    /// - a replacement (#4034 review F4): a role manager reading the tier
    ///   through another of its headers writes its own `admin` header in a
    ///   provisional one's place, which clears the record;
    /// - the check of a provisional `admin` header on a signed generation whose
    ///   set verifies (item 8): a role manager holding its epoch re-wraps it
    ///   through itself — its crate does so only if the secret commits to the
    ///   record — which clears the record; or discards it (`to` absent) when
    ///   its crate refused. Never on the unsigned generation 1;
    /// - never a move to a thread generation (`to.hk = 2`, #3716 ruling 3), and
    ///   never a change to a thread's current generation
    ///   (`thread_generation_current`: the pass mints the next one instead).
    ///
    /// A refusal is a [`CryptoError::V2Rejected`]; `rewrap_not_a_reader` is
    /// the caller not reading the tier (the server answers 403).
    pub fn judge_write(&self, w: &HeaderWrite) -> Result<WriteVerdict, CryptoError> {
        let group_hk = HeaderKind::Group as u8;
        let not_a_reader = |detail: &str| rej("rewrap_not_a_reader", detail.to_owned());
        let invalid = |detail: &str| rej("invalid_rewrap", detail.to_owned());
        let miss = WriteVerdict {
            headers: None,
            provisional: ProvisionalChange::Keep,
        };
        let admin = self.admin.map(|a| a.group.as_str());
        let source = w.source;
        // A caller who does not manage roles has exactly one write: adding the
        // `admin` group's header to thread content (the mirror of ruling 4).
        if !self.manager
            && (w.from.is_some()
                || w.via.is_some()
                || source == WorkSource::Document
                || w.to
                    .as_ref()
                    .is_none_or(|to| to.hk != group_hk || Some(to.rid.as_str()) != admin))
        {
            return Err(not_a_reader(
                "Without hubs:manage-members a device only adds the admin group's header to thread content",
            ));
        }
        if w.via.is_some() && w.from.is_none() {
            return Err(invalid(
                "A re-wrap through another header names the header it replaces",
            ));
        }
        if w.to.is_none()
            && (w.from.is_none() || w.via.is_some() || source != WorkSource::Generation)
        {
            return Err(invalid(
                "Only a generation's provisional admin header is discarded, named as `from` (#4035 item 8)",
            ));
        }
        let Some(t) = &w.tier else {
            return Ok(miss);
        };
        if t.source != source {
            return Err(rej(
                "invalid_format",
                "the stored tier is of another source",
            ));
        }
        if t.current {
            return Err(rej(
                "thread_generation_current",
                "A thread's current generation is replaced by minting the next, never changed in place",
            ));
        }
        let headers = Self::tier_headers(t)?;
        let thread_content = source != WorkSource::Document;
        let provisional = t.provisional.as_ref().filter(|_| thread_content);
        let replacing = match (&w.from, provisional) {
            (Some(f), Some(p)) => f.hk == group_hk && f.rid == p.rid && f.epoch == p.epoch,
            _ => false,
        };
        // A signed generation's reader set, when it passes every adoption
        // check that needs no secret over the stored headers; `None` for the
        // unsigned generation 1, a message or a document, which prove nothing
        // beyond `admin`.
        let verified = t
            .generation
            .as_ref()
            .filter(|g| source == WorkSource::Generation && g.record.signer.is_some())
            .and_then(|g| self.signed_set(g, headers));
        let stored = |r: &HeaderRef| headers.iter().any(|h| r.names(h));
        let holds_ref = |r: &HeaderRef| {
            r.hk == group_hk
                && self
                    .holders
                    .get(&(r.rid.clone(), u64::from(r.epoch)))
                    .is_some_and(|s| s.contains(self.caller))
        };

        let Some(to) = &w.to else {
            // Item 8: the caller's crate refused to re-wrap the provisional
            // header through itself under the generation.
            // `from` is present: a write with neither side was refused above.
            // Refused again here rather than asserted (no panic, #4082).
            let Some(from) = w.from.as_ref() else {
                return Err(invalid(
                    "Only a generation's provisional admin header is discarded, named as `from` (#4035 item 8)",
                ));
            };
            if !replacing {
                return Err(invalid("Only a provisional admin header is discarded"));
            }
            if !stored(from) {
                return Ok(miss);
            }
            if !holds_ref(from) {
                return Err(not_a_reader(
                    "Only a role manager holding the epoch of a provisional admin header discards it",
                ));
            }
            if verified.is_none() {
                return Err(rej(
                    "reader_not_declared",
                    "A provisional admin header is checked, and discarded, only on a signed generation whose reader set verifies (#4035 item 8)",
                ));
            }
            return Ok(WriteVerdict {
                headers: Some(headers.iter().filter(|h| !from.names(h)).cloned().collect()),
                provisional: ProvisionalChange::Clear,
            });
        };

        if let Some(from) = &w.from {
            if from.tier != to.tier
                || from.hk != to.hk
                || from.rid != to.rid
                || to.epoch < from.epoch
                || (to.epoch == from.epoch && !replacing)
            {
                return Err(invalid(
                    "A re-wrap keeps the tier and recipient and moves to a later epoch",
                ));
            }
            if !stored(from) {
                return Ok(miss);
            }
        }
        if to.hk != group_hk {
            // #3716 ruling 3 waits for a signed pending window (#4035).
            return Err(invalid(
                "A header moves only to its own group's current epoch: a message is never moved to a later thread generation (#4035)",
            ));
        }
        let rid = to.rid.as_str();
        if self
            .by_id
            .get(rid)
            .is_none_or(|g| g.epoch != u64::from(to.epoch))
        {
            return Err(rej(
                "stale_epoch",
                "A re-wrap moves a header to its group's current epoch",
            ));
        }
        if self.memberless.contains(rid) {
            return Err(rej(
                "epoch_memberless",
                format!("Group {rid}'s current epoch was made while it had no members: no header may name it"),
            ));
        }
        if self.unheld.contains(rid) {
            return Err(rej(
                "epoch_unheld",
                format!("Group {rid}'s current epoch is unheld (a restore lost its grants): no header may name it until it is rotated"),
            ));
        }
        if self.pending.contains(rid) {
            return Err(rej(
                "rotation_pending",
                format!("Group {rid} awaits rotation after a removal: nothing more is sealed to it until an admin rotates it"),
            ));
        }
        let is_admin = self.is_admin(rid);
        let in_set = |group: &str| {
            verified
                .as_ref()
                .is_some_and(|set| set.iter().any(|s| s == group))
        };
        // A provisional admin header's replacement: opened through another of
        // the tier's headers, so it is the manager's own read of the tier.
        let replaces = replacing
            && self.manager
            && thread_content
            && is_admin
            && w.from
                .as_ref()
                .is_some_and(|f| headers.iter().any(|h| !f.names(h) && self.caller_holds(h)));
        // Item 8: the provisional header re-wrapped through itself on a signed
        // generation whose set verifies — the caller's crate checked it wraps
        // the tier's key.
        let verifies = replacing
            && self.manager
            && verified.is_some()
            && w.from.as_ref().is_some_and(holds_ref);
        match (&w.from, &w.via) {
            (Some(from), Some(via)) => {
                // #3716 ruling 2: opened through another header of a thread tier.
                let opener = headers.iter().find(|h| via.names(h));
                let Some(opener) = opener.filter(|_| {
                    thread_content
                        && !(via.hk == from.hk && via.rid == from.rid)
                        && to.epoch != from.epoch
                }) else {
                    return Err(invalid(
                        "A re-wrap through another header names another stored header of a thread tier and moves to a later epoch",
                    ));
                };
                if !self.caller_holds(opener) {
                    return Err(not_a_reader(
                        "Only a role manager holding the epoch of the header it opens the tier through re-wraps another",
                    ));
                }
                if !is_admin && !in_set(rid) {
                    return Err(rej(
                        "reader_not_declared",
                        format!("Group {rid} is not provably a reader of this tier: only admin, or a group a signed generation's verified reader set names (#4035)"),
                    ));
                }
            }
            (Some(from), None) => {
                if to.epoch == from.epoch && !replaces && !verifies {
                    return Err(not_a_reader(
                        "Only a role manager reading the tier through another of its headers, or checking it under a signed generation, replaces its provisional admin header",
                    ));
                }
                if !replaces && !holds_ref(from) {
                    return Err(rej(
                        "rewrap_not_a_reader",
                        format!("Only a member of group {rid} holding the epoch it replaces may re-wrap its header"),
                    ));
                }
            }
            (None, _) => {
                let declared = is_admin || (self.manager && in_set(rid));
                if !thread_content
                    || !declared
                    || headers.iter().any(|h| h.hk == group_hk && h.rid == rid)
                    || headers.iter().any(|h| h.hk != group_hk)
                {
                    return Err(rej(
                        "reader_not_declared",
                        format!("Only the admin group's header, or a group a signed generation's reader set names, is added to thread content sealed to groups that has none for it (#4035), never group {rid}"),
                    ));
                }
                if !headers.iter().any(|h| self.caller_holds(h)) {
                    return Err(not_a_reader(
                        "Only a member holding the epoch of one of the tier's headers may add a reader",
                    ));
                }
            }
        }
        // The record follows the admin header: set by a non-manager's add,
        // carried by a re-wrap of the provisional header (still unchecked),
        // cleared when a manager writes its own in its place or checks it.
        let provisional = if !thread_content || !is_admin {
            ProvisionalChange::Keep
        } else if w.from.is_none() && !self.manager {
            ProvisionalChange::Set
        } else if replaces || verifies {
            ProvisionalChange::Clear
        } else if replacing {
            ProvisionalChange::Set
        } else {
            ProvisionalChange::Keep
        };
        let next = match &w.from {
            Some(from) => headers
                .iter()
                .map(|h| if from.names(h) { to.clone() } else { h.clone() })
                .collect(),
            None => headers.iter().cloned().chain([to.clone()]).collect(),
        };
        Ok(WriteVerdict {
            headers: Some(next),
            provisional,
        })
    }

    /// The verdict on one tier.
    pub fn judge(&self, t: &WorkTier) -> Result<TierVerdict, CryptoError> {
        match (t.source, &t.generation) {
            (WorkSource::Generation, Some(g)) if t.headers.is_empty() => {
                Ok(self.judge_generation(t, g))
            }
            (WorkSource::Generation, _) => Err(rej(
                "invalid_format",
                "a generation tier carries its generation, and no headers of its own",
            )),
            (_, Some(_)) => Err(rej(
                "invalid_format",
                "only a generation tier carries a generation",
            )),
            (WorkSource::Message, None)
                if t.headers.iter().any(|h| h.hk == HeaderKind::Thread as u8) =>
            {
                // A message sealed to a thread generation is never moved to a
                // later one (#3716 ruling 3 needs a signed pending window), and
                // is not counted pending: which messages sit in a removal's
                // window is not in anything the server stores (#4034 review F2b).
                Ok(TierVerdict::default())
            }
            (source, None) => {
                let j = self.judge_tier(
                    &t.headers,
                    source,
                    &t.readers,
                    t.provisional.as_ref(),
                    true,
                    None,
                    true,
                );
                Ok(j.verdict())
            }
        }
    }

    fn judge_generation(&self, t: &WorkTier, g: &Generation) -> TierVerdict {
        let headers = &g.sealed.headers;
        if t.current {
            // Never changed in place — a re-wrapped or widened current
            // generation would look fresh while a removed reader still holds
            // its secret — so any work on it is the mint of the next.
            let j = self.judge_tier(
                headers,
                WorkSource::Generation,
                &t.readers,
                t.provisional.as_ref(),
                true,
                None,
                false,
            );
            let mint = !j.items.is_empty() || j.unmovable > 0 || j.blocked;
            if mint && self.manager && headers.iter().any(|h| self.caller_holds(h)) {
                return TierVerdict {
                    lapsed: j.lapsed,
                    mint: true,
                    ..TierVerdict::default()
                };
            }
            // Its stale headers nobody asking can move, and a mint this device
            // cannot make (it reads none of its headers): pending, not silent.
            return TierVerdict {
                waiting: j.waiting + u32::from(mint && self.manager),
                lapsed: j.lapsed,
                ..TierVerdict::default()
            };
        }
        let signed = g.record.signer.is_some();
        // A signed generation adopts on its signed reader set, not its served
        // headers (#4044), so ruling 1 may delete from one whose set verifies —
        // and that set proves the targets of rulings 2 and 4. One whose set
        // does not verify is left alone.
        let proof = if signed {
            self.signed_set(g, headers)
        } else {
            None
        };
        let deletable = !signed || proof.is_some();
        let j = self.judge_tier(
            headers,
            WorkSource::Generation,
            &t.readers,
            t.provisional.as_ref(),
            deletable,
            proof.as_ref().map(|set| (g, set.as_slice())),
            true,
        );
        let mut v = j.verdict();
        if signed && !v.deleted.is_empty() {
            // A deletion never leaves a signed generation a reader's adoption
            // check refuses: judged again without the deleted headers.
            let trimmed: Vec<Header> = headers
                .iter()
                .enumerate()
                .filter(|(i, _)| !v.deleted.contains(i))
                .map(|(_, h)| h.clone())
                .collect();
            if self.signed_set(g, &trimmed).is_none() {
                let (waiting, lapsed) = self.reverted_counts(headers, &v.deleted);
                v.waiting += waiting;
                v.lapsed += lapsed;
                v.deleted.clear();
            }
        }
        v
    }

    /// A reverted deletion's headers stay, each counted where it stands:
    /// `(waiting, lapsed)` — a lapsed group's header in `lapsed` (nobody can
    /// act on it, item 6), a stale one in `waiting`.
    pub(super) fn reverted_counts(&self, headers: &[Header], deleted: &[usize]) -> (u32, u32) {
        let lapsed = deleted
            .iter()
            .filter(|&&i| self.lapsed.contains(headers[i].rid.as_str()))
            .count();
        let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
        (count(deleted.len() - lapsed), count(lapsed))
    }

    /// The generation's signed reader set when it passes every adoption check
    /// that needs no secret ([`thread_key::signed_readers`]) over `headers`.
    fn signed_set(&self, g: &Generation, headers: &[Header]) -> Option<Vec<String>> {
        thread_key::signed_readers(self.ctx, &g.record, CRYPTO_FORMAT_CURRENT, headers)
            .ok()
            .flatten()
    }

    /// One tier's verdict. `proof` is a non-current signed generation's own
    /// tier with its verified signed reader set (#4035); the targets it makes
    /// provable — and nothing else the server holds — decide two kinds of
    /// work, each proven again by the device's crate from the generation (its
    /// signed set, and its secret's commitment to that record):
    ///
    /// - ruling 2: a stale header no current member of its group holds, its
    ///   group in the signed set, is re-wrapped through another header of the
    ///   tier the caller holds (`via`), never deleted. `admin` is always in
    ///   the set, so this is also the same-group replacement of an unheld
    ///   stale `admin` header;
    /// - ruling 4: a group the signed set names that the tier has no header
    ///   for — a responders group memberless when the generation was minted —
    ///   is added once its current epoch has members.
    ///
    /// Ruling 1 deletes a stale header nobody can move (its group's current
    /// epoch is memberless, or no current member holds its epoch and no proof
    /// makes it a ruling-2 re-wrap) only while a header stays that a CURRENT
    /// reader opens: not itself deleted, not provisional, its epoch held by a
    /// current member of its group (#4034 review F3). Deletion is the pass's
    /// one irreversible act. A generic document's `admin` header is never
    /// deleted: a document has no add path, so it is the only way admins read
    /// it again.
    ///
    /// Item 6: a header naming a lapsed group — the user group of someone who
    /// left, a revoked connector's — never goes stale (nobody can rotate the
    /// group) and nobody current reads it. With `resolve_lapsed` it is
    /// deleted under the same rule as ruling 1, beside a header a current
    /// reader opens; that header is how the content stays read, and the
    /// departed party loses the one path the server still served them. Where
    /// no current reader stays it is kept and reported in `lapsed`.
    ///
    /// Item 8: an `admin` header a device without `hubs:manage-members` added
    /// is provisional — nothing checked that it wraps the tier's key — so it
    /// never counts as the reader a deletion leaves behind. A role manager
    /// reading the tier through another header writes its own in its place
    /// (`add` with `replaces`). On a signed generation, a role manager holding
    /// its epoch checks it directly: it is served a re-wrap of that header
    /// through itself with the generation (`rewrap` with `replaces`), which
    /// its crate performs only if the header opens to the blob's DEK and the
    /// secret there commits to the record — the tier's key, and nothing else.
    /// A junk header fails that check (`header_key_mismatch`, or
    /// `decryption_failed` when it opens to nothing) and the device discards
    /// it, so the honest add is served again.
    #[allow(clippy::too_many_arguments)]
    fn judge_tier(
        &self,
        headers: &[Header],
        source: WorkSource,
        readers: &[GroupRef],
        provisional: Option<&Provisional>,
        deletable: bool,
        proof: Option<(&Generation, &[String])>,
        resolve_lapsed: bool,
    ) -> Judged {
        let group_hk = HeaderKind::Group as u8;
        let thread_content = source != WorkSource::Document;
        let provable = |group: &str| proof.is_some_and(|(_, set)| set.iter().any(|s| s == group));
        let mut unmovable = Vec::new();
        let mut movable = Vec::new();
        let mut proven = Vec::new();
        let mut stale = Vec::new();
        let mut lapsed = Vec::new();
        let mut blocked = false;
        for (i, h) in headers.iter().enumerate() {
            if h.hk != group_hk {
                continue;
            }
            let Some(g) = self.by_id.get(h.rid.as_str()) else {
                continue;
            };
            if self.lapsed.contains(g.group.as_str()) {
                lapsed.push(i);
                continue;
            }
            if u64::from(h.epoch) >= g.epoch {
                continue;
            }
            stale.push(i);
            // A group awaiting a rotation is judged before ruling 1: a restore
            // that lost its older epochs' grants makes its headers look
            // unmovable, but the devices that hold those epochs may still
            // re-wrap them once it is rotated (#3729). Its headers wait.
            if self.awaits.contains(g.group.as_str()) {
                blocked = true;
            } else if self.memberless.contains(g.group.as_str()) {
                if !thread_content && self.is_admin(&g.group) {
                    continue;
                }
                unmovable.push(i);
            } else if !self.any_holder(h) && provable(&g.group) {
                proven.push(i);
            } else if !self.any_holder(h) {
                if !thread_content && self.is_admin(&g.group) {
                    continue;
                }
                unmovable.push(i);
            } else {
                movable.push(i);
            }
        }
        let prov = provisional.filter(|_| thread_content).and_then(|p| {
            headers.iter().enumerate().position(|(i, h)| {
                h.hk == group_hk && h.rid == p.rid && h.epoch == p.epoch && !unmovable.contains(&i)
            })
        });
        let mut candidates: Vec<usize> = Vec::new();
        if self.manager && deletable {
            candidates.extend(&unmovable);
            if resolve_lapsed {
                candidates.extend(&lapsed);
            }
            candidates.sort_unstable();
        }
        let opens_for_current_reader = |i: usize| {
            headers[i].hk == group_hk
                && Some(i) != prov
                && !candidates.contains(&i)
                && self.any_holder(&headers[i])
        };
        let deleted: Vec<usize> =
            if !candidates.is_empty() && (0..headers.len()).any(opens_for_current_reader) {
                candidates
            } else {
                Vec::new()
            };
        let kept_idx: Vec<usize> = (0..headers.len())
            .filter(|i| !deleted.contains(i))
            .collect();
        let kept: Vec<Header> = kept_idx.iter().map(|&i| headers[i].clone()).collect();
        let mut items = Vec::new();
        let admin_writable = self
            .admin
            .is_some_and(|a| !self.memberless.contains(a.group.as_str()));
        let admin_awaits = self
            .admin
            .is_some_and(|a| self.awaits.contains(a.group.as_str()));
        let replace = self.manager
            && admin_writable
            && prov.is_some()
            && kept_idx
                .iter()
                .any(|&i| Some(i) != prov && self.caller_holds(&headers[i]));
        let generation = proof.map(|(g, _)| g.clone());
        if self.manager {
            for &i in &movable {
                if replace && Some(i) == prov {
                    continue;
                }
                if self.caller_holds(&headers[i]) {
                    // The provisional header's own re-wrap on a signed
                    // generation checks it (item 8): proven or refused.
                    let verifies = Some(i) == prov && generation.is_some();
                    items.push(WorkItem {
                        kind: "rewrap",
                        header: Some(headers[i].clone()),
                        headers: kept.clone(),
                        to: Target {
                            group: headers[i].rid.clone(),
                        },
                        replaces: verifies.then(|| headers[i].clone()),
                        via: None,
                        generation: if verifies { generation.clone() } else { None },
                    });
                }
            }
        }
        // Item 8: a current-epoch provisional `admin` header on a signed
        // generation, checked by a role manager who holds its epoch and reads
        // the tier through no other header.
        if let (true, Some(p), Some(g)) = (
            self.manager && !replace && admin_writable,
            prov,
            &generation,
        ) {
            let h = &headers[p];
            let current = self
                .by_id
                .get(h.rid.as_str())
                .is_some_and(|st| u64::from(h.epoch) >= st.epoch);
            if current && self.caller_holds(h) {
                if admin_awaits {
                    blocked = true;
                } else {
                    items.push(WorkItem {
                        kind: "rewrap",
                        header: Some(h.clone()),
                        headers: kept.clone(),
                        to: Target {
                            group: h.rid.clone(),
                        },
                        replaces: Some(h.clone()),
                        via: None,
                        generation: Some(g.clone()),
                    });
                }
            }
        }
        // Ruling 2: opened through a header the caller holds that is not the
        // provisional one — one this page does not re-wrap first, so the
        // opener is still stored when the re-wrap through it is posted.
        let openers: Vec<usize> = kept_idx
            .iter()
            .copied()
            .filter(|&i| {
                headers[i].hk == group_hk && Some(i) != prov && self.caller_holds(&headers[i])
            })
            .collect();
        let opener = openers
            .iter()
            .copied()
            .find(|i| !movable.contains(i))
            .or_else(|| openers.first().copied());
        if let (true, Some(g), Some(o)) = (self.manager, &generation, opener) {
            for &i in &proven {
                items.push(WorkItem {
                    kind: "rewrap",
                    header: Some(headers[i].clone()),
                    headers: kept.clone(),
                    to: Target {
                        group: headers[i].rid.clone(),
                    },
                    replaces: None,
                    via: Some(headers[o].clone()),
                    generation: Some(g.clone()),
                });
            }
        }
        if let (true, Some(p), Some(a)) = (replace, prov, self.admin) {
            if admin_awaits {
                blocked = true;
            } else {
                items.push(WorkItem {
                    kind: "add",
                    header: None,
                    headers: kept_idx
                        .iter()
                        .filter(|&&i| i != p)
                        .map(|&i| headers[i].clone())
                        .collect(),
                    to: Target {
                        group: a.group.clone(),
                    },
                    replaces: Some(headers[p].clone()),
                    via: None,
                    generation: None,
                });
            }
        }
        // The mirror of ruling 4: a thread tier with no `admin` header, which
        // every thread's reader rule names.
        if let Some(a) = self.admin.filter(|_| thread_content && admin_writable) {
            let lacks =
                kept.iter().all(|h| h.hk == group_hk) && !kept.iter().any(|h| h.rid == a.group);
            let named = readers
                .iter()
                .any(|r| r.resolve(self.ctx).is_ok_and(|g| g.group == a.group));
            if lacks && named {
                if admin_awaits {
                    blocked = true;
                } else if kept.iter().any(|h| self.caller_holds(h)) {
                    items.push(WorkItem {
                        kind: "add",
                        header: None,
                        headers: kept.clone(),
                        to: Target {
                            group: a.group.clone(),
                        },
                        replaces: None,
                        via: None,
                        generation: None,
                    });
                }
            }
        }
        // Ruling 4 (#4035): a group the signed set names that the tier has no
        // header for, once its current epoch has members. Served to a role
        // manager reading the tier; pending for anyone else.
        let mut missing = 0u32;
        if let Some((g, set)) = proof {
            for group in set {
                if self.is_admin(group)
                    || !self.by_id.contains_key(group.as_str())
                    || kept.iter().any(|h| h.hk == group_hk && h.rid == *group)
                    || self.memberless.contains(group.as_str())
                    || self.lapsed.contains(group.as_str())
                {
                    continue;
                }
                if self.awaits.contains(group.as_str()) {
                    blocked = true;
                } else if self.manager && opener.is_some() {
                    items.push(WorkItem {
                        kind: "add",
                        header: None,
                        headers: kept.clone(),
                        to: Target {
                            group: group.clone(),
                        },
                        replaces: None,
                        via: None,
                        generation: Some(g.clone()),
                    });
                } else {
                    missing += 1;
                }
            }
        }
        // #4034 review F3: a stale header this pass neither deletes nor
        // serves to this device is pending, as is a missing signed reader
        // nobody here can add. A lapsed group's header that stays is reported
        // apart: nobody can act on it.
        let served: Vec<&Header> = items
            .iter()
            .flat_map(|i| [i.header.as_ref(), i.replaces.as_ref()])
            .flatten()
            .collect();
        let count = |v: &[usize]| {
            u32::try_from(
                v.iter()
                    .filter(|i| !deleted.contains(i) && !served.contains(&&headers[**i]))
                    .count(),
            )
            .unwrap_or(u32::MAX)
        };
        let (waiting, lapsed_left) = if self.manager {
            (count(&stale) + missing, count(&lapsed))
        } else {
            (0, 0)
        };
        Judged {
            deleted,
            unmovable: unmovable.len(),
            items,
            blocked: self.manager && blocked,
            waiting,
            lapsed: lapsed_left,
        }
    }
}

struct Judged {
    deleted: Vec<usize>,
    unmovable: usize,
    items: Vec<WorkItem>,
    blocked: bool,
    waiting: u32,
    lapsed: u32,
}

impl Judged {
    fn verdict(self) -> TierVerdict {
        TierVerdict {
            deleted: self.deleted,
            items: self.items,
            waiting: self.waiting,
            lapsed: self.lapsed,
            mint: false,
        }
    }
}
