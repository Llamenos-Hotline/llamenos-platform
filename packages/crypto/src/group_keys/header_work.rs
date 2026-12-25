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
//! Op `judgeTiers` (see [`super::server_call`]).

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
        let mut awaits: BTreeSet<&str> = stale_epochs(ctx).map(|(g, _)| g.group.as_str()).collect();
        awaits.extend(
            groups
                .iter()
                .filter(|g| ctx.unheld(g))
                .map(|g| g.group.as_str()),
        );
        let mut holders: BTreeMap<(String, u64), BTreeSet<String>> = BTreeMap::new();
        for h in holdings {
            let current = !lapsed.contains(h.group.as_str())
                && by_id
                    .get(h.group.as_str())
                    .is_some_and(|g| g.members.iter().any(|m| *m == h.owner));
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
                v.waiting += u32::try_from(v.deleted.len()).unwrap_or(u32::MAX);
                v.deleted.clear();
            }
        }
        v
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
    /// its crate performs only if the secret it opens commits to the record —
    /// the tier's key, and nothing else. A junk header fails that check
    /// (`decryption_failed`) and the device discards it, so the honest add
    /// is served again.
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
