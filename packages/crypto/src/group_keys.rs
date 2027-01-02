//! The client's group keyring and the one op surface every client calls for
//! format-2 work (#2961 stage 2). Epoch and thread-key secrets live here, in
//! crate state, and never cross to a host (desktop webview, Swift, Kotlin).
//!
//! A client:
//!
//! 1. **loads** each hub's chain ([`Keyring::load_hub`]): full verification,
//!    the forward-only head rule, and a fork stops sealing in that hub (§5.7);
//! 2. **adopts** the grants addressed to this device ([`Keyring::adopt_grants`]),
//!    running all four checks; every failure comes back as an alert, never a
//!    silent skip (#2961 A2);
//! 3. **seals** every write of a ported type to the declared groups' CURRENT
//!    epochs per the chain, and **opens** with whichever epoch secret it holds;
//! 4. as an admin, runs the jobs: **rotation** ([`Keyring::rotate_group`]),
//!    **pending grants** ([`Keyring::pending_grants`]) and **re-wrap**
//!    ([`Keyring::rewrap`]).
//!
//! [`call`] is the JSON surface (UniFFI, Tauri IPC); [`server_call`] is the
//! server's, which holds no secret and seals only to chain-signed keys
//! (`sealFor`, wire spec §2.7 "Server-written headers").

use std::collections::{BTreeMap, BTreeSet};

use hpke::rand_core::CryptoRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::crypto_format::CRYPTO_FORMAT_CURRENT;
use crate::device_keys::DeviceSecrets;
use crate::errors::CryptoError;
use crate::grants::{self, Grant, GrantRecipient, RecipientKeyKind};
use crate::hub_chain::{
    sign_hub_link_with_key, ChainHead, GroupState, HubChainInput, HubChainLink, IndexCommit,
    UnsignedHubLink,
};
use crate::hub_context::{HubContext, KIND_PURPOSE, KIND_USER, PURPOSE_ADMIN};
use crate::index_key::{self, IndexKeyWrap};
use crate::kem;
use crate::sealed::{
    self, rej, DocRef, Header, HeaderKind, ReaderSecret, Recipient, SealedTier, Tier,
};
use crate::thread_key::{self, Generation, GenerationRecord};

pub mod header_work;

/// A group a writer names: by id, or by kind and subject (resolved on the chain).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupRef {
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
}

impl GroupRef {
    fn resolve<'a>(&self, ctx: &'a HubContext) -> Result<&'a GroupState, CryptoError> {
        match (&self.group, &self.kind, &self.subject) {
            (Some(g), None, None) => ctx.group(g),
            (None, Some(k), Some(s)) => ctx.group_for(k, s),
            _ => Err(rej(
                "invalid_group_ref",
                "name a group by id, or by kind and subject",
            )),
        }
    }
}

/// Why a group's current epoch must not be written to, so every client seal to
/// it is refused until it is rotated: someone who could hold it is no longer
/// entitled to it (removal pending; #2961 Models 3 and 7, A3;
/// [`HubChainVerified::departed`](crate::hub_chain::HubChainVerified::departed)),
/// or it was made while the group had no members and the chain has since given
/// it one ([`HubChainVerified::first_members`](crate::hub_chain::HubChainVerified::first_members)).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationPending {
    pub group: String,
    /// With `subject`, who signs the next epoch: a `user` group's own subject,
    /// anyone who may manage groups for the rest.
    pub kind: String,
    pub subject: String,
    pub epoch: u64,
    /// [`crate::hub_chain::HubChainVerified::departed`]: users by key, `""` for an escrow key
    /// the hub has since replaced or removed.
    pub departed: Vec<String>,
    /// The removal was pinned by a post-`device_remove` user-chain head.
    #[serde(default)]
    pub device: bool,
    /// [`crate::hub_chain::HubChainVerified::first_members`]: the members a
    /// memberless epoch has been given since its link. Its rotation is what
    /// grants them (#2961 ruling on empty groups).
    pub first_members: Vec<String>,
    /// The `reason` its rotation signs: the cause the chain derives
    /// (`device`, `removal` or `first_member`;
    /// [`crate::hub_chain::HubChainVerified::rotation_reason`]), which the
    /// verifier refuses any other reason for (#3725). Every platform's
    /// pending-rotation job signs this, never a reason of its own.
    pub reason: String,
    /// The seq of the link a member's removal rotation cites (#3609): present
    /// for a purpose group due a `removal` rotation, when someone who could
    /// hold its epoch has left it
    /// ([`crate::hub_chain::HubChainVerified::removal_trigger`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<u64>,
    /// Set for the user [`Keyring::rotation_pending_for`] was asked about:
    /// this removal rotation is theirs to sign as a member of the group, not
    /// being a role manager (#3609). A role manager signs it without a
    /// trigger, so it is never set for one.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub member_signable: bool,
}

/// Every group whose current epoch must not be written to, whether or not
/// anyone is left who can rotate it: someone who could hold it has departed,
/// or it is a memberless epoch the chain has since given a member. Both are
/// read from the chain alone, so the server (`pendingRotationGroups`,
/// `currentEpochs`) and every client agree on the set.
fn stale_epochs(ctx: &HubContext) -> impl Iterator<Item = (&GroupState, RotationPending)> {
    ctx.state().groups.iter().filter_map(|g| {
        // The verifier's own derivation: the reason listed here is the one
        // `apply_group_epoch` accepts for the next epoch (#3725).
        let causes = ctx.verified.rotation_causes(g);
        let reason = causes.reason()?;
        let mut departed = causes.departed;
        departed.extend(causes.device.iter().cloned());
        departed.sort();
        departed.dedup();
        let pending = RotationPending {
            group: g.group.clone(),
            kind: g.kind.clone(),
            subject: g.subject.clone(),
            epoch: g.epoch,
            departed,
            device: !causes.device.is_empty(),
            first_members: causes.first_members,
            reason: reason.to_string(),
            trigger: (reason == "removal" && g.kind == KIND_PURPOSE)
                .then(|| ctx.verified.removal_trigger(g))
                .flatten(),
            member_signable: false,
        };
        Some((g, pending))
    })
}

/// The rule [`Keyring::add_reader`] applies to `to`, decided from this
/// device's verified chain and the signed data it verified, never from
/// anything the server says (#3716 ruling 4 and its mirror):
///
/// - `admin` reads every thread tier: every thread's reader rule names it
///   (`threadReadersFor`), and no seal leaves it out while it has members —
///   [`group_recipients`] refuses every seal while its epoch is memberless but
///   a caller's inbound message. So a thread tier with no `admin` header is a
///   gap whatever its history, never a choice, and restoring it needs no claim
///   about the seal at all.
/// - Any other group only when `signed` — the verified signed reader set of
///   the generation whose `thread_key` tier this is ([`generation_proof`]) —
///   names it (ruling 4, #4035): the generation's signer sealed its tier to
///   that group, a memberless one included, so a header for it restores a
///   reader the signer chose. Without that proof a responders group is refused
///   (`reader_not_declared`): nothing else signed names a thread's channel, so
///   a server could serve another channel's memberless responders group as
///   "missed", and on a thread no carrier transmits (`web`) that would widen
///   replies the server cannot read to its pick. A message sealed straight to
///   groups, and the unsigned generation 1, have no signed reader set.
fn check_reader_missed(to: &GroupState, signed: Option<&[String]>) -> Result<(), CryptoError> {
    if to.kind == KIND_PURPOSE && to.subject == PURPOSE_ADMIN {
        return Ok(());
    }
    if signed.is_some_and(|set| set.iter().any(|g| crate::ct_hex_eq(g, &to.group))) {
        return Ok(());
    }
    Err(rej(
        "reader_not_declared",
        format!(
            "group {} is not provably this thread's reader: only the admin group, or a group the generation's signed reader set names (#4035)",
            to.group
        ),
    ))
}

/// The verified signed reader set that proves readers of `doc`'s `tier`, from
/// the generation a request carries (#4035), or `None` without one. The
/// generation proves the readers of its OWN `thread_key` tier only: any other
/// tier or document is `reader_not_declared` (a message is not proven by a
/// generation of its thread — the server could serve one the message was not
/// sealed under). Three things must hold, each judged here and never taken from
/// the server:
///
/// 1. the record verifies where it was signed and passes every reader's
///    adoption check over the request's headers and the generation's own
///    ([`thread_key::signed_readers`]): a server-fabricated header naming a
///    group outside the set is `thread_readers_mismatch`;
/// 2. `opener` — the very header whose key the wrap re-wraps — opens the
///    generation's blob to the record's key;
/// 3. that secret commits to the record ([`thread_key::open_generation_proven`]).
///    Any hub member can sign a record over the generation's public `pk`
///    naming a reader set of their choosing; only someone holding the key
///    could make its secret commit to one, so a secret that commits to
///    another record does not open (`decryption_failed`, as on adoption). The
///    unsigned generation 1 proves nothing (`reader_not_declared`).
#[allow(clippy::too_many_arguments)]
fn generation_proof(
    ctx: &HubContext,
    format: u32,
    doc: &DocRef,
    tier: Tier,
    served: &[&Header],
    generation: Option<&Generation>,
    opener: &Header,
    secret: &ReaderSecret<'_>,
) -> Result<Option<Vec<String>>, CryptoError> {
    let Some(g) = generation else {
        return Ok(None);
    };
    let rec = &g.record;
    if tier != Tier::ThreadKey
        || g.sealed.tier != Tier::ThreadKey as u8
        || *doc != thread_key::generation_doc(&doc.hub, rec)
    {
        return Err(rej(
            "reader_not_declared",
            format!(
                "generation {} of thread {} proves the readers of its own thread-key tier only",
                rec.gen, rec.thread
            ),
        ));
    }
    let mut headers: Vec<Header> = served.iter().map(|h| (*h).clone()).collect();
    headers.extend(g.sealed.headers.iter().cloned());
    if thread_key::signed_readers(ctx, rec, format, &headers)?.is_none() {
        return Err(rej(
            "reader_not_declared",
            "the unsigned generation 1 has no signed reader set to prove a reader from",
        ));
    }
    thread_key::open_generation_proven(&doc.hub, g, opener, secret).map(Some)
}

/// The one rule every wrap of EXISTING content obeys (the crypto review of
/// #4034, F1): a device that has opened a tier's key through `opened` wraps it
/// only to a reader it can prove from its verified chain and signed data was
/// already a reader of that content:
///
/// - the group of the header it opened through (holding that group's epoch
///   secret, and the header opening under it, is the proof);
/// - the `admin` group, which reads every tier by rule (§5.6);
/// - a group `signed` names: the verified signed reader set of the generation
///   whose `thread_key` tier this is ([`generation_proof`], #4035). Its signer
///   sealed the tier to that group, so a header for it — the re-wrap of a
///   stale one (#3716 ruling 2) or a missing one (ruling 4) — restores a
///   reader the signer chose.
///
/// Never to a group or thread generation the server names: a server serves
/// every header and work item, so a lying server could otherwise have a device
/// wrap history to an accomplice. A move to a later generation (#3716 ruling
/// 3) is not a wrap this allows: a generation as a target is always refused.
///
/// [`Keyring::wrap_opened`] is the only caller of `sealed::rewrap_header` in a
/// client keyring, and it applies this before writing anything.
fn check_provable_target(
    ctx: &HubContext,
    opened: &Header,
    to: &Recipient,
    signed: Option<&[String]>,
) -> Result<(), CryptoError> {
    let group = HeaderKind::Group as u8;
    if to.hk != group {
        return Err(rej(
            "reader_not_declared",
            "existing content is never wrapped to a thread generation (#3716 ruling 3 is not built)",
        ));
    }
    if opened.hk == group && opened.rid == to.rid {
        return Ok(());
    }
    if signed.is_some_and(|set| set.iter().any(|g| crate::ct_hex_eq(g, &to.rid))) {
        return Ok(());
    }
    match ctx.group_for(KIND_PURPOSE, PURPOSE_ADMIN) {
        Ok(admin) if admin.group == to.rid => Ok(()),
        _ => Err(rej(
            "reader_not_declared",
            format!(
                "group {} is not provably a reader of content opened through {}: only that group, admin, or a group the generation's signed reader set names (#4035)",
                to.rid, opened.rid
            ),
        )),
    }
}

/// The `(group, epoch)` pairs whose current epoch the grant index `existing`
/// leaves unheld (#3729 rule 2): no grant in it reaches an active device of
/// any current member of the group. That is what a restore leaves behind
/// when it loses a `group_epoch`'s grants with its link and the link comes
/// back through a replay: nobody the chain lists can be given the epoch, so
/// nothing new may be sealed to it. It is deliberately looser than the rule a
/// new link must meet at append ([`missing_epoch_holders`]): an epoch whose
/// signer has since removed the device it was granted to is still held by
/// the other members, and sealing to it stays open. The escrow grant is the
/// one part of that rule kept: an epoch that names an escrow key is unheld
/// without a grant to it. An epoch a mere member of the group signed (#3609)
/// is held only by the rule it was appended under: every member it was made
/// for who is still in the group and has an active device holds a grant
/// ([`members_left_out_of_member_signed_epoch`]), whichever path its link and
/// grants arrived by; a member who joined since counts for nothing either
/// way. A memberless epoch, and a
/// group none of whose members has an active device of the epoch's format,
/// is left out: there is nobody to hold it either way, and nothing is sealed
/// to a memberless one anyway.
///
/// Computed from the index whenever it is asked, never stored as a mark at
/// replay time (#3729 item 10): the server cannot tell a faithful replay of a
/// lost `group_epoch` from a new grantless one sent down the replay path by
/// its own signer, and computing it here makes both the same, and harmless.
/// A server that lies about the index costs availability, never secrecy: an
/// index that leaves a grant out makes an epoch look unheld, which costs one
/// extra rotation (rule 4) and refuses seals to it until then; one that lists
/// grants it does not hold — an `rkey_id` is computed from public keys alone,
/// so anyone can name one — makes an unheld epoch look held, and members it
/// never granted cannot open what is sealed to it until a grant reaches them.
/// Neither puts a secret anywhere the chain does not name.
pub fn unheld_epochs(
    ctx: &HubContext,
    existing: &[GrantIndex],
) -> Result<BTreeSet<(String, u64)>, CryptoError> {
    let mut out = BTreeSet::new();
    for g in &ctx.state().groups {
        if ctx.verified.memberless(g) {
            continue;
        }
        let Ok(e32) = u32::try_from(g.epoch) else {
            continue;
        };
        let record = ctx.epoch(&g.group, g.epoch)?;
        let format =
            u32::try_from(record.format).map_err(|_| rej("unknown_format", "format > u32"))?;
        let mut devices = Vec::new();
        for m in &g.members {
            if !ctx.is_member(&g.group, m)? {
                continue;
            }
            let keys = ctx
                .user_state(m)
                .map(|s| s.active_device_keys)
                .unwrap_or_default();
            devices.extend(
                keys.into_iter()
                    .filter(|k| u32::from(k.format) == format)
                    .filter_map(|k| grants::rkey_id(format, &k.encryption_pubkey).ok()),
            );
        }
        let granted: Vec<&GrantIndex> = existing
            .iter()
            .filter(|i| i.group == g.group && i.epoch == e32)
            .collect();
        let held = granted
            .iter()
            .any(|i| devices.iter().any(|d| crate::ct_hex_eq(d, &i.rkey_id)));
        // The escrow grant an epoch naming an escrow key must carry (#3247)
        // is required here too: a replayed epoch topped up with member grants
        // alone would otherwise be one recovery can never open.
        let escrowed = record
            .escrow
            .as_ref()
            .is_none_or(|named| granted.iter().any(|i| crate::ct_hex_eq(named, &i.rkey_id)));
        // A member-signed epoch is held by the stricter rule it is appended
        // under (#3609): one member's device is not enough.
        let ids: BTreeSet<String> = granted.iter().map(|i| i.rkey_id.clone()).collect();
        let left_out =
            !members_left_out_of_member_signed_epoch(ctx, &g.group, g.epoch, &ids)?.is_empty();
        if (!devices.is_empty() && !held) || !escrowed || left_out {
            out.insert((g.group.clone(), g.epoch));
        }
    }
    Ok(out)
}

/// Every group whose current epoch is due a rotation: [`stale_epochs`], and
/// each group whose current epoch is unheld ([`HubContext::unheld`]; #3729
/// rule 3). An unheld epoch's rotation signs the cause the chain derives when
/// there is one — it is then already in [`stale_epochs`], listed once with
/// that reason, since the verifier refuses `restore` whenever a cause applies
/// (the #4024 review's constraint (a)) — and `restore` only when there is
/// none. A user group is in the list like any other: its subject's own device
/// rotates it (rule 9).
fn pending_epochs(ctx: &HubContext) -> impl Iterator<Item = (&GroupState, RotationPending)> {
    let stale: Vec<(&GroupState, RotationPending)> = stale_epochs(ctx).collect();
    let unheld = ctx
        .state()
        .groups
        .iter()
        .filter(|g| ctx.unheld(g) && !stale.iter().any(|(s, _)| s.group == g.group))
        .map(|g| {
            let pending = RotationPending {
                group: g.group.clone(),
                kind: g.kind.clone(),
                subject: g.subject.clone(),
                epoch: g.epoch,
                departed: vec![],
                device: false,
                first_members: vec![],
                reason: "restore".to_string(),
                trigger: None,
                member_signable: false,
            };
            (g, pending)
        })
        .collect::<Vec<_>>();
    stale.into_iter().chain(unheld)
}

/// What a seal does with a reader it may not write a header for: the `admin`
/// group's current epoch memberless or unheld, or a named group's unheld.
#[derive(Clone, Copy, PartialEq, Eq)]
enum AdminMemberless {
    /// Seal nothing (`epoch_memberless` / `epoch_unheld`): every seal but a
    /// caller's message. A named group whose current epoch is memberless gets
    /// no header; one whose epoch is unheld refuses the seal, because it has
    /// members who would never be given a header for it (#3729 rule 2).
    Refuse,
    /// Seal to the named readers that have members and a held epoch, like any
    /// memberless group's tier: a caller's inbound message on an existing
    /// thread, which its carrier has already seen in clear (#3247 ruling).
    /// Such a tier has no header for the group left out, and none is added
    /// after a later rotation until #3716 lands, so a reader granted later
    /// cannot read it.
    SealToMembers,
}

/// The header recipients for a seal that names `groups` as readers, each at
/// its current epoch. `guard` runs first for every named group (a client
/// write's `rotation_pending`). A group whose current epoch is memberless then
/// gets no header (#2961 ruling on empty groups): the tier is sealed to its
/// other readers only — `admin` is on every tier, so the record stays readable
/// — and refused (`epoch_memberless`) if nothing else would read it. While
/// `admin` itself is memberless, `admin_memberless` decides.
fn group_recipients(
    ctx: &HubContext,
    groups: &[GroupRef],
    admin_memberless: AdminMemberless,
    guard: impl Fn(&GroupState) -> Result<(), CryptoError>,
) -> Result<SealedGroups, CryptoError> {
    // Admins read every tier (§5.6). An `admin` epoch with no member would
    // leave the tier readable by nobody the rule promises, so nothing is
    // sealed while it stands — whichever groups the seal names (#3725) —
    // except a caller's message, which the carrier has already read.
    if let Ok(admin) = ctx.group_for(KIND_PURPOSE, PURPOSE_ADMIN) {
        if admin_memberless == AdminMemberless::Refuse {
            match ctx.unsealable(admin) {
                Some(code @ "epoch_memberless") => {
                    return Err(rej(
                        code,
                        format!(
                            "epoch {} of the admin group {} was made while it had no members: no tier is sealed until it has one",
                            admin.epoch, admin.group
                        ),
                    ))
                }
                Some(code) => {
                    return Err(rej(
                        code,
                        format!(
                            "epoch {} of the admin group {} is unheld (its grants were lost in a restore): no tier is sealed until it is rotated",
                            admin.epoch, admin.group
                        ),
                    ))
                }
                None => {}
            }
        }
    }
    let mut out = SealedGroups::default();
    for g in groups {
        let st = g.resolve(ctx)?;
        guard(st)?;
        match ctx.unsealable(st) {
            None => out.recipients.push(ctx.current_recipient(&st.group)?),
            // An unheld group has members: leaving its header out would lose
            // them the tier for good, so the seal is refused instead — the
            // refusal `current_recipient` names.
            Some("epoch_unheld") if admin_memberless == AdminMemberless::Refuse => {
                return ctx.current_recipient(&st.group).map(|_| out);
            }
            Some(code) => {
                if out.memberless.is_none() {
                    out.memberless = Some((st.group.clone(), code));
                }
            }
        }
    }
    Ok(out)
}

/// [`group_recipients`]' answer.
#[derive(Default)]
struct SealedGroups {
    recipients: Vec<Recipient>,
    /// The first named group left out, and why: `epoch_memberless`, or
    /// `epoch_unheld` (an inbound message only).
    memberless: Option<(String, &'static str)>,
}

impl SealedGroups {
    /// Refuse a seal whose every reader was a memberless group's
    /// (`epoch_memberless`), naming it, rather than the bare `no_recipient`:
    /// `others` counts the readers the seal has besides these groups.
    fn require_reader(&self, others: usize) -> Result<(), CryptoError> {
        match &self.memberless {
            Some((g, code)) if self.recipients.is_empty() && others == 0 => Err(rej(
                code,
                if *code == "epoch_memberless" {
                    format!("group {g}'s current epoch was made while it had no members, and the tier has no other reader")
                } else {
                    format!("group {g}'s current epoch is unheld, and the tier has no other reader")
                },
            )),
            _ => Ok(()),
        }
    }
}

/// The group ids and epochs among `recipients` (a thread generation's mint-time readers).
fn reader_groups(recipients: &[Recipient]) -> Vec<(String, u64)> {
    recipients
        .iter()
        .filter(|r| r.hk == HeaderKind::Group as u8)
        .map(|r| (r.rid.clone(), u64::from(r.epoch)))
        .collect()
}

/// [`thread_key::check_signer_current`] as a verdict: `false` for
/// `thread_signer_revoked`, any other refusal passed on.
fn signer_current(ctx: &HubContext, rec: &GenerationRecord) -> Result<bool, CryptoError> {
    match thread_key::check_signer_current(ctx, rec) {
        Ok(()) => Ok(true),
        Err(e) if e.code() == "thread_signer_revoked" => Ok(false),
        Err(e) => Err(e),
    }
}

/// Refuse a tier whose thread headers name a thread other than the one its
/// document belongs to (`thread_mismatch`): a message re-filed under another
/// thread is refused by name on open, not opened with that thread's key.
fn check_thread_headers(doc: &DocRef, headers: &[Header]) -> Result<(), CryptoError> {
    let thread_headers = headers.iter().filter(|h| h.hk == HeaderKind::Thread as u8);
    let mut thread_headers = thread_headers.peekable();
    if thread_headers.peek().is_none() {
        return Ok(());
    }
    let t = doc.thread.as_deref().ok_or_else(|| {
        rej(
            "thread_mismatch",
            "a tier sealed to a thread key is a message of that thread",
        )
    })?;
    let rid = thread_key::thread_rid(&doc.hub, t)?;
    for h in thread_headers {
        if h.rid != rid {
            return Err(rej(
                "thread_mismatch",
                format!("a header names another thread than {t}, the one being read"),
            ));
        }
    }
    Ok(())
}

/// Refuse sealing a message to a thread other than its own (`thread_mismatch`).
fn check_sealing_thread(doc: &DocRef, rec: &GenerationRecord) -> Result<(), CryptoError> {
    if doc.thread.as_deref() == Some(rec.thread.as_str()) {
        Ok(())
    } else {
        Err(rej(
            "thread_mismatch",
            format!(
                "a message of {} is sealed to its own thread, not {}",
                doc.thread.as_deref().unwrap_or("no thread"),
                rec.thread
            ),
        ))
    }
}

/// [`group_recipients`] for a client WRITE: refused while any named group
/// awaits a rotation (`rotation_pending`), the rule every pending group is
/// held to whatever made it pending.
fn writable_recipients(ctx: &HubContext, groups: &[GroupRef]) -> Result<SealedGroups, CryptoError> {
    group_recipients(ctx, groups, AdminMemberless::Refuse, |st| {
        if stale_epochs(ctx).any(|(_, p)| p.group == st.group) {
            return Err(rej(
                "rotation_pending",
                format!("group {} awaits rotation", st.group),
            ));
        }
        Ok(())
    })
}

/// Every grant of `(group, epoch)` that `existing` (`have`) lacks — to each
/// member's active device keys of the epoch's format, and to the escrow key
/// if the epoch names the one in force — signed by `signing` at `ctx`'s head.
/// What it cannot grant goes to `unreachable` (#1105); a refused grant does not
/// end it ([`grants::refuses_one_grant`]), any other error does.
#[allow(clippy::too_many_arguments)]
fn epoch_grants<R: CryptoRng>(
    ctx: &HubContext,
    signing: &ed25519_dalek::SigningKey,
    signer_user: &str,
    group: &str,
    epoch: u32,
    sk: &Zeroizing<[u8; 32]>,
    have: &BTreeSet<(String, u32, String)>,
    users_cache: &mut BTreeMap<String, Option<crate::sigchain::SigchainVerifiedState>>,
    rng: &mut R,
    out: &mut Vec<Grant>,
    unreachable: &mut Vec<Unreachable>,
) -> Result<(), CryptoError> {
    let g = ctx.group(group)?;
    let record = ctx.epoch(group, u64::from(epoch))?;
    let format = u32::try_from(record.format).map_err(|_| rej("unknown_format", "format > u32"))?;
    let missed = |user: &str, reason: &str| Unreachable {
        group: group.to_string(),
        epoch: u64::from(epoch),
        user: user.to_string(),
        reason: reason.to_string(),
    };
    // The member who signed a removal rotation grants it only to the members
    // it was made for (#3609); whoever joined since is a role manager's.
    let made_for = ctx
        .verified
        .member_epoch(group, u64::from(epoch))
        .filter(|m| m.signer == signer_user && !ctx.verified.may_manage_groups(signer_user))
        .map(|m| m.made_for.as_slice());
    let mut targets: Vec<GrantRecipient> = Vec::new();
    for user in &g.members {
        if made_for.is_some_and(|f| !f.iter().any(|m| m == user)) {
            continue;
        }
        let st = users_cache
            .entry(user.clone())
            .or_insert_with(|| ctx.user_state(user).ok())
            .clone();
        let keys_v2: Vec<String> = st
            .map(|s| {
                s.active_device_keys
                    .into_iter()
                    .filter(|k| u32::from(k.format) == format)
                    .map(|k| k.encryption_pubkey)
                    .collect()
            })
            .unwrap_or_default();
        if keys_v2.is_empty() {
            unreachable.push(missed(user, "no_device_key"));
        }
        targets.extend(keys_v2.into_iter().map(|rkey| GrantRecipient {
            rkind: RecipientKeyKind::Device as u8,
            rkey,
            owner_user: user.clone(),
            puk_generation: 0,
        }));
    }
    match (&record.escrow, &ctx.state().escrow) {
        (None, _) => {}
        (Some(named), Some(e)) if crate::ct_hex_eq(named, &e.hash) => {
            targets.push(GrantRecipient {
                rkind: RecipientKeyKind::Escrow as u8,
                rkey: e.pk.clone(),
                owner_user: String::new(),
                puk_generation: 0,
            });
        }
        // Replaced or removed since: check 1 refuses a grant of the
        // epoch to any key but the one it names while that is in force.
        (Some(_), _) => unreachable.push(missed("", "escrow_rotated")),
    }
    for t in targets {
        let id = match grants::rkey_id(format, &t.rkey) {
            Ok(id) => id,
            Err(e) => {
                unreachable.push(missed(&t.owner_user, e.code()));
                continue;
            }
        };
        if have.contains(&(group.to_string(), epoch, id)) {
            continue;
        }
        match grants::seal_grant_with_rng(ctx, signer_user, signing, group, epoch, sk, &t, rng) {
            Ok(grant) => out.push(grant),
            Err(e) if grants::refuses_one_grant(&e) => {
                unreachable.push(missed(&t.owner_user, e.code()));
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// The parties an epoch must be granted to from the moment its `group_epoch`
/// link lands (#3247), so that no epoch is ever on the chain with nobody able
/// to open it — or held only in the memory of the device that made it:
///
/// - an active device of the link's signer, of the epoch's format: the party
///   that made the epoch, and so the one certain to be able to grant it on to
///   whoever joins after. A signer the chain does not place in the group — an
///   admin creating a channel's responders, whose claim permission they do not
///   hold — cannot be granted it at all (check 2), so there it is an active
///   device of any member, whenever one has an active device to grant to; and
/// - the escrow key, whenever the epoch names one.
///
/// Answers each part that `granted` — the recipient key ids `(group, epoch)`
/// is granted to — lacks; empty when it lacks neither. The server refuses a
/// `group_epoch` link whose grants lack a part (`verifyRotationGrants`,
/// `epoch_unheld`); [`Keyring::rotate_group`] and the pending-grant job's
/// audit apply it as part of [`missing_for_held`].
///
/// An epoch a mere member signed (#3609) lands under this same rule, so a
/// rotation too large for one request lands with its signer's and the escrow
/// grants and sends the rest after it, whoever signed it. Until every member
/// it was made for holds a grant it is unheld ([`unheld_epochs`]): nothing is
/// sealed to it and it is rotation pending, by whatever path its link and
/// grants arrived.
pub(crate) fn missing_epoch_holders(
    ctx: &HubContext,
    group: &str,
    epoch: u64,
    granted: &BTreeSet<String>,
) -> Result<Vec<MissingHolder>, CryptoError> {
    let record = ctx.epoch(group, epoch)?;
    let signer = ctx.link_signer(record.seq)?;
    let format = u32::try_from(record.format).map_err(|_| rej("unknown_format", "format > u32"))?;
    let device_ids = |user: &str| -> Vec<String> {
        ctx.user_state(user)
            .map(|s| s.active_device_keys)
            .unwrap_or_default()
            .into_iter()
            .filter(|k| u32::from(k.format) == format)
            .filter_map(|k| grants::rkey_id(format, &k.encryption_pubkey).ok())
            .collect()
    };
    let mut missing = Vec::new();
    if ctx.is_member(group, signer)? {
        if !device_ids(signer).iter().any(|id| granted.contains(id)) {
            missing.push(MissingHolder {
                user: signer.to_string(),
                part: format!("a grant to an active device of its signer {signer}"),
            });
        }
    } else {
        let members = &ctx.group(group)?.members;
        let ids: Vec<String> = members
            .iter()
            .filter(|m| ctx.is_member(group, m).unwrap_or(false))
            .flat_map(|m| device_ids(m))
            .collect();
        if !ids.is_empty() && !ids.iter().any(|id| granted.contains(id)) {
            missing.push(MissingHolder {
                user: signer.to_string(),
                part: format!(
                    "a grant to an active device of any member (its signer {signer} is not in the group, so cannot hold it)"
                ),
            });
        }
    }
    if let Some(named) = &record.escrow {
        if !granted.iter().any(|id| crate::ct_hex_eq(id, named)) {
            missing.push(MissingHolder {
                user: String::new(),
                part: "the grant to the escrow key it names".to_string(),
            });
        }
    }
    Ok(missing)
}

/// Each part `granted` lacks for `(group, epoch)` to count as held: what it
/// must carry to land ([`missing_epoch_holders`]), and for an epoch a mere
/// member signed, a grant to every member it was made for
/// ([`members_left_out_of_member_signed_epoch`]). [`Keyring::rotate_group`]
/// refuses to build an epoch lacking a part, and the pending-grant job audits
/// every current epoch against the server's grant index with it.
pub(crate) fn missing_for_held(
    ctx: &HubContext,
    group: &str,
    epoch: u64,
    granted: &BTreeSet<String>,
) -> Result<Vec<MissingHolder>, CryptoError> {
    let mut missing = missing_epoch_holders(ctx, group, epoch, granted)?;
    missing.extend(members_left_out_of_member_signed_epoch(
        ctx, group, epoch, granted,
    )?);
    Ok(missing)
}

/// An epoch a mere member of its group signed (#3609) is held only once an
/// active device of every member it was made for — the group's members at its
/// link — has a grant, not only its signer and the escrow key as a role
/// manager's is: a grant is stored once and never replaced, so a member left
/// out by whoever signed would otherwise stay out. A member who has left the
/// group since is not counted (the rotation their departure calls for answers
/// them), nor one with no active device of the epoch's format (nobody can
/// grant them), nor anyone who joined after the link (a role manager grants
/// them, as for any epoch; [`crate::grants`]). Empty for any other epoch.
///
/// The one rule for such an epoch wherever it is judged held: by the device
/// that builds it ([`require_epoch_held`]), in the pending-grant job's audit,
/// and in [`unheld_epochs`], which the server and every client ask before
/// sealing. So the path a link arrives by — a new append, a replay, grants
/// uploaded later — cannot leave it counted as held while a member it was made
/// for has no grant.
fn members_left_out_of_member_signed_epoch(
    ctx: &HubContext,
    group: &str,
    epoch: u64,
    granted: &BTreeSet<String>,
) -> Result<Vec<MissingHolder>, CryptoError> {
    let Some(made) = ctx.verified.member_epoch(group, epoch) else {
        return Ok(Vec::new());
    };
    let record = ctx.epoch(group, epoch)?;
    let format = u32::try_from(record.format).map_err(|_| rej("unknown_format", "format > u32"))?;
    let mut missing = Vec::new();
    for member in &made.made_for {
        if !ctx.is_member(group, member)? {
            continue;
        }
        let ids: Vec<String> = ctx
            .user_state(member)
            .map(|s| s.active_device_keys)
            .unwrap_or_default()
            .into_iter()
            .filter(|k| u32::from(k.format) == format)
            .filter_map(|k| grants::rkey_id(format, &k.encryption_pubkey).ok())
            .collect();
        if !ids.is_empty() && !ids.iter().any(|id| granted.contains(id)) {
            missing.push(MissingHolder {
                user: member.clone(),
                part: format!("a grant to an active device of member {member}, as a member-signed epoch is granted to every member it was made for"),
            });
        }
    }
    Ok(missing)
}

/// A party [`missing_epoch_holders`] found an epoch not granted to.
pub(crate) struct MissingHolder {
    /// The signer; empty for the escrow key, as on a [`Grant`].
    pub user: String,
    /// What is missing, as a refusal names it.
    pub part: String,
}

/// [`missing_epoch_holders`] as a refusal, `epoch_unheld`, naming each part
/// the grants lack: what a link must carry to land.
pub(crate) fn require_epoch_holders(
    ctx: &HubContext,
    group: &str,
    epoch: u64,
    granted: &BTreeSet<String>,
) -> Result<(), CryptoError> {
    refuse_missing(
        group,
        epoch,
        missing_epoch_holders(ctx, group, epoch, granted)?,
    )
}

/// [`missing_for_held`] as a refusal, `epoch_unheld`: what the device that
/// makes an epoch grants before it keeps the secret, so it never builds one
/// that lands unheld.
pub(crate) fn require_epoch_held(
    ctx: &HubContext,
    group: &str,
    epoch: u64,
    granted: &BTreeSet<String>,
) -> Result<(), CryptoError> {
    refuse_missing(group, epoch, missing_for_held(ctx, group, epoch, granted)?)
}

fn refuse_missing(group: &str, epoch: u64, missing: Vec<MissingHolder>) -> Result<(), CryptoError> {
    if missing.is_empty() {
        return Ok(());
    }
    Err(rej(
        "epoch_unheld",
        format!(
            "epoch {epoch} of group {group} lands without {}: nobody could be sure to hold it",
            missing
                .into_iter()
                .map(|m| m.part)
                .collect::<Vec<_>>()
                .join(", and without ")
        ),
    ))
}

/// The codes of a grant that verified but does not open to the secret its
/// epoch's link names (§2.8 check 4, or the HPKE open itself).
const UNOPENABLE_GRANT: [&str; 2] = ["grant_pk_mismatch", "decryption_failed"];

/// An alert from adopting grants or thread generations: the code is the
/// closed rejection code, shown to the user (#2961 A2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyAlert {
    pub hub: String,
    pub group: String,
    pub epoch: u64,
    pub code: String,
    pub detail: String,
}

/// A grant a pending-grant job did not write, listed on the admin's side and
/// never skipped silently (#1105). `reason` is:
///
/// - `no_device_key`: the member has no active format-2 device key ("waiting
///   for an admin to finish setup" on their side);
/// - `escrow_rotated`: the epoch names an escrow key the hub has since
///   replaced or removed;
/// - otherwise the closed code the crate refused that one grant with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unreachable {
    pub group: String,
    pub epoch: u64,
    /// The recipient's user; empty for the escrow key, as on a [`Grant`].
    pub user: String,
    pub reason: String,
}

/// A rotation [`Keyring::rotate_group`] made: the signed `group_epoch` link,
/// and the epoch's grants signed against the chain extended by it, to append
/// with the link in one request. `unreachable` is what it could not grant,
/// as the pending-grant job reports it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rotation {
    pub link: HubChainLink,
    pub grants: Vec<Grant>,
    pub unreachable: Vec<Unreachable>,
}

/// An existing grant, as the server lists them, for the pending-grant job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantIndex {
    pub group: String,
    pub epoch: u32,
    pub rkey_id: String,
}

/// What adopting grants yields: the `(group, epoch)` pairs adopted, and the
/// alerts for every grant refused.
pub type Adopted = (Vec<(String, u64)>, Vec<KeyAlert>);

#[derive(Default)]
struct HubKeys {
    ctx: Option<HubContext>,
    /// The chain input the context was verified from (for [`Snapshot`]).
    input: Option<HubChainInput>,
    forked: bool,
    epochs: BTreeMap<(String, u64), Zeroizing<[u8; 32]>>,
    threads: BTreeMap<(String, u32), HeldThread>,
}

/// An epoch secret to keep: `((group, epoch), secret)`.
type HeldEpoch = ((String, u64), Zeroizing<[u8; 32]>);
/// A thread-key generation to keep: `((thread, gen), held)`.
type HeldThreadEntry = ((String, u32), HeldThread);

/// A thread-key generation this device holds: its secret, and — for one this
/// device minted — the groups and epochs it sealed the secret to, which a seal
/// to it must not reach while any of them awaits a removal rotation or after
/// their epochs move ([`Keyring::seal_tier`]). An adopted generation's reader set is `None`: its
/// headers are served metadata its record's signature does not cover, so a
/// server could leave out the header of a group awaiting rotation.
struct HeldThread {
    sk: Zeroizing<[u8; 32]>,
    readers: Option<Vec<(String, u64)>>,
}

/// The per-session keyring: per hub, the verified chain and every epoch and
/// thread secret this device holds. One per unlocked session.
#[derive(Default)]
pub struct Keyring {
    hubs: BTreeMap<String, HubKeys>,
}

impl Keyring {
    pub fn new() -> Self {
        Self::default()
    }

    /// Drop everything (lock / sign-out). Secrets are zeroised on drop.
    pub fn clear(&mut self) {
        self.hubs.clear();
    }

    fn hub(&self, hub: &str) -> Result<&HubKeys, CryptoError> {
        self.hubs
            .get(hub)
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))
    }

    /// The verified context, refusing a forked hub.
    fn ctx(&self, hub: &str) -> Result<&HubContext, CryptoError> {
        let h = self.hub(hub)?;
        if h.forked {
            return Err(CryptoError::HubChainRejected {
                code: "chain_fork",
                detail: format!("hub {hub} is forked: sealing has stopped"),
            });
        }
        self.reading_ctx(hub)
    }

    /// The last verified context, for opening what this device already holds
    /// secrets for: a fork stops sealing, not reading (§5.7).
    fn reading_ctx(&self, hub: &str) -> Result<&HubContext, CryptoError> {
        self.hub(hub)?
            .ctx
            .as_ref()
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))
    }

    /// Verify and load a hub's chain. The head only moves forward: a lower seq
    /// is refused (`head_behind`); an equal seq with another hash, or a chain
    /// that does not contain the held head, marks the hub forked (§5.7) until
    /// a chain that extends the held head, or the caller's anchor, loads.
    pub fn load_hub(&mut self, input: &HubChainInput) -> Result<ChainHead, CryptoError> {
        let hub_id = input
            .links
            .first()
            .map(|l| l.hub.clone())
            .ok_or_else(|| rej("hub_not_loaded", "an empty chain"))?;
        let entry = self.hubs.entry(hub_id.clone()).or_default();
        let ctx = match HubContext::verify(input) {
            Ok(c) => c,
            Err(e) => {
                if e.code() == "chain_fork" {
                    entry.forked = true;
                }
                return Err(e);
            }
        };
        // The held head is always checked against the served chain, whatever
        // anchor the caller supplied: a different link at its seq is a fork,
        // a chain that ends before it is behind.
        if let Some(held) = entry.ctx.as_ref().map(|c| c.head().clone()) {
            if let Err(e) = ctx.check_head(&held) {
                if e.code() == "head_ahead" {
                    return Err(rej(
                        "head_behind",
                        "a chain behind the held head is not loaded",
                    ));
                }
                entry.forked = true;
                return Err(e);
            }
        }
        // Checked against a head this device trusts: the hub is not forked. With
        // neither, the chain was compared with nothing and settles nothing.
        if entry.ctx.is_some() || input.anchor.is_some() {
            entry.forked = false;
        }
        let head = ctx.head().clone();
        // Drop any held secret the chain does not sign (a rotation link that
        // never landed); keep every chain-signed epoch.
        entry.epochs.retain(|(g, e), sk| {
            ctx.epoch(g, *e).is_ok_and(|r| {
                u32::try_from(r.format)
                    .ok()
                    .and_then(|f| kem::pk_hex_from_sk(f, sk).ok())
                    .is_some_and(|pk| crate::ct_hex_eq(&pk, &r.pk))
            })
        });
        // The unheld pairs the last grant index gave carry over, and so do the
        // epochs whose grant to this device did not open: they name `(group,
        // epoch)`, so a rotation since then simply leaves them behind.
        let mut ctx = ctx;
        if let Some(prev) = entry.ctx.as_ref() {
            ctx.set_unheld(prev.unheld_pairs().clone());
            ctx.set_unopenable(prev.unopenable_pairs().clone());
        }
        entry.ctx = Some(ctx);
        entry.input = Some(input.clone());
        Ok(head)
    }

    /// Judge the hub's current epochs against the server's grant index
    /// (`existing`; [`unheld_epochs`]) and keep the verdict: an unheld epoch
    /// is sealed to by nothing ([`HubContext::unheld`]) and its group is
    /// rotation pending ([`Self::rotation_pending`]) until it is rotated.
    pub fn judge_grant_index(
        &mut self,
        hub: &str,
        existing: &[GrantIndex],
    ) -> Result<(), CryptoError> {
        let unheld = unheld_epochs(self.ctx(hub)?, existing)?;
        self.hubs
            .get_mut(hub)
            .and_then(|h| h.ctx.as_mut())
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))?
            .set_unheld(unheld);
        Ok(())
    }

    /// Mark a hub forked on the host's verdict: some forks only the host sees (a
    /// server that serves no chain for a hub this device verified, a head that
    /// does not extend the stored anchor). It only ever stops sealing.
    pub fn mark_forked(&mut self, hub: &str) {
        self.hubs.entry(hub.to_string()).or_default().forked = true;
    }

    /// Whether this hub is forked (the UI's alert).
    pub fn is_forked(&self, hub: &str) -> bool {
        self.hubs.get(hub).is_some_and(|h| h.forked)
    }

    /// Adopt every grant addressed to this device's X-Wing key. Each adopted
    /// grant passed all four checks; each refused one is an alert.
    pub fn adopt_grants(
        &mut self,
        device: &DeviceSecrets,
        hub: &str,
        grants: &[Grant],
    ) -> Result<Adopted, CryptoError> {
        let my_pk = hex::encode(device.kem_pubkey());
        let mut adopted = Vec::new();
        let mut alerts = Vec::new();
        let mut opened = Vec::new();
        {
            let ctx = self.ctx(hub)?;
            for g in grants {
                if g.rkind != RecipientKeyKind::Device as u8 {
                    continue;
                }
                let alert = |e: CryptoError| KeyAlert {
                    hub: hub.to_string(),
                    group: g.group.clone(),
                    epoch: u64::from(g.epoch),
                    code: e.code().to_string(),
                    detail: e.to_string(),
                };
                // A grant served to this device under a format outside the
                // closed suite table cannot be matched to any key, so it is
                // an alert like every other refused grant, never a silent
                // skip (A2).
                let mine = match grants::rkey_id(g.format, &my_pk) {
                    Ok(mine) => mine,
                    Err(e) => {
                        alerts.push(alert(e));
                        continue;
                    }
                };
                if !crate::ct_hex_eq(&mine, &g.rkey_id) {
                    continue;
                }
                match grants::open_grant(ctx, g, &device.kem_seed) {
                    Ok(sk) => opened.push((g.group.clone(), u64::from(g.epoch), sk)),
                    Err(e) => alerts.push(alert(e)),
                }
            }
        }
        let h = self
            .hubs
            .get_mut(hub)
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))?;
        for (g, e, sk) in opened {
            adopted.push((g.clone(), e));
            h.epochs.insert((g, e), sk);
        }
        // A grant of a member-signed current epoch that does not open (#3609
        // ruling): this device cannot hold that epoch, and a stored grant is
        // never replaced, so it treats the epoch as unheld — nothing sealed to
        // it, rotation pending, which a role manager's device rotates — and
        // reports it on the chain so that role managers outside the group
        // learn of it too ([`Self::grant_report`]).
        if let Some(ctx) = h.ctx.as_mut() {
            for a in &alerts {
                let current = ctx
                    .verified
                    .group(&a.group)
                    .is_some_and(|g| g.epoch == a.epoch);
                if current
                    && UNOPENABLE_GRANT.contains(&a.code.as_str())
                    && ctx.verified.member_epoch(&a.group, a.epoch).is_some()
                {
                    ctx.mark_unopenable(&a.group, a.epoch);
                }
            }
        }
        Ok((adopted, alerts))
    }

    /// The `(group, epoch)` pairs this device holds a secret for.
    pub fn held_epochs(&self, hub: &str) -> Vec<(String, u64)> {
        self.hubs
            .get(hub)
            .map(|h| h.epochs.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// The groups due a rotation that someone can still sign: a departed
    /// member's own user group, which nobody can, is not listed (and
    /// [`Self::seal_tier`] still refuses every write to it).
    pub fn rotation_pending(&self, hub: &str) -> Result<Vec<RotationPending>, CryptoError> {
        let ctx = self.ctx(hub)?;
        Ok(pending_epochs(ctx)
            .filter(|(g, _)| ctx.verified.can_rotate(g))
            .map(|(_, pending)| pending)
            .collect())
    }

    /// The chain-derived pending groups plus this device's own user group when
    /// its verified user chain has a removal still needing the hub
    /// acknowledgement. That removal is a `device` cause, which beats every
    /// other (#3729 F1): when the user group is already listed — `restore`
    /// because its epoch is unheld, or a chain-derived cause — its entry
    /// becomes `device`, since the rotation's own link pins the removal and
    /// the verifier refuses `restore` (and `schedule`) at such a link. Only
    /// the user's own user group is affected: the other groups it holds
    /// become `device` pending only once a hub link has pinned the removal.
    pub fn rotation_pending_for(
        &self,
        hub: &str,
        user: &str,
    ) -> Result<Vec<RotationPending>, CryptoError> {
        let ctx = self.ctx(hub)?;
        let mut pending = self.rotation_pending(hub)?;
        if ctx.device_removal_unacknowledged(user)? {
            if let Some(g) = ctx.verified.group_for(KIND_USER, user) {
                match pending.iter_mut().find(|p| p.group == g.group) {
                    Some(p) => {
                        p.device = true;
                        if !p.departed.iter().any(|d| d == user) {
                            p.departed.push(user.to_string());
                            p.departed.sort();
                        }
                        p.reason = "device".to_string();
                    }
                    None => pending.push(RotationPending {
                        group: g.group.clone(),
                        kind: g.kind.clone(),
                        subject: g.subject.clone(),
                        epoch: g.epoch,
                        departed: vec![user.to_string()],
                        device: true,
                        first_members: vec![],
                        // The rotation's own link pins the removal: the
                        // verifier takes `device` for that (#3725).
                        reason: "device".to_string(),
                        trigger: None,
                        member_signable: false,
                    }),
                }
            }
        }
        // A removal rotation no role manager's client signed is any member's
        // to sign (#3609); the crate says which, so no client decides.
        // Never one the verifier would refuse this user for: a member whose
        // user chain removed a device signs only once its PUK has rotated
        // since (DL-2), so until then the rotation is not theirs to sign.
        if !ctx.verified.may_manage_groups(user)
            && ctx.puk_rotated_since_device_removal(user).unwrap_or(false)
        {
            for p in &mut pending {
                p.member_signable =
                    p.trigger.is_some() && ctx.is_member(&p.group, user).unwrap_or(false);
            }
        }
        Ok(pending)
    }

    /// The held secret a header opens with. A thread header opens only with
    /// the key of `thread` — the thread the caller is reading — at the
    /// header's generation; never with whichever held thread its rid names.
    fn secret_for(
        &self,
        hub: &str,
        thread: Option<&str>,
        h: &Header,
    ) -> Option<(u32, &Zeroizing<[u8; 32]>)> {
        let keys = self.hubs.get(hub)?;
        let ctx = keys.ctx.as_ref()?;
        match HeaderKind::from_u8(h.hk).ok()? {
            HeaderKind::Group => {
                let sk = keys.epochs.get(&(h.rid.clone(), u64::from(h.epoch)))?;
                let format =
                    u32::try_from(ctx.epoch(&h.rid, u64::from(h.epoch)).ok()?.format).ok()?;
                Some((format, sk))
            }
            HeaderKind::Thread => {
                let t = thread?;
                if thread_key::thread_rid(hub, t).ok()? != h.rid {
                    return None;
                }
                keys.threads
                    .get(&(t.to_string(), h.epoch))
                    .map(|held| (CRYPTO_FORMAT_CURRENT, &held.sk))
            }
        }
    }

    /// Seal one tier of `doc` to the CURRENT epoch of each group in `groups`
    /// and the current generation of each thread in `threads`. A group with a
    /// pending rotation refuses the write (`rotation_pending`): a departed
    /// member could hold its current epoch, or a new one could not. A group
    /// whose current epoch is memberless gets no header ([`group_recipients`]).
    pub fn seal_tier(
        &self,
        doc: &DocRef,
        tier: Tier,
        plaintext: &[u8],
        groups: &[GroupRef],
        threads: &[GenerationRecord],
    ) -> Result<SealedTier, CryptoError> {
        crate::rng::with_os_rng(|rng| {
            self.seal_tier_with_rng(doc, tier, plaintext, groups, threads, rng)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn seal_tier_with_rng<R: CryptoRng>(
        &self,
        doc: &DocRef,
        tier: Tier,
        plaintext: &[u8],
        groups: &[GroupRef],
        threads: &[GenerationRecord],
        rng: &mut R,
    ) -> Result<SealedTier, CryptoError> {
        let ctx = self.ctx(&doc.hub)?;
        let sealed_groups = writable_recipients(ctx, groups)?;
        sealed_groups.require_reader(threads.len())?;
        let mut recipients = sealed_groups.recipients;
        for t in threads {
            check_sealing_thread(doc, t)?;
            recipients.push(thread_key::client_thread_recipient(
                ctx,
                t,
                CRYPTO_FORMAT_CURRENT,
            )?);
            // Through a thread key, a write reaches every group its secret is
            // sealed to: refused, as a seal to the group itself is, while one
            // awaits a removal rotation — a departed member can still hold
            // its current epoch, and so this generation's secret. The client
            // decides this itself, never leaving it to the server (#3247).
            self.check_thread_writable(ctx, &doc.hub, t)?;
        }
        sealed::seal_tier_with_rng(
            CRYPTO_FORMAT_CURRENT,
            doc,
            tier,
            plaintext,
            &recipients,
            ctx.head(),
            rng,
        )
    }

    /// Open a tier with any header this device holds a secret for. The writer's
    /// head is checked against the verified chain (the fork check on every
    /// read, §2.4).
    /// Refuse a seal to thread generation `t` unless this device minted it —
    /// so the groups its secret is sealed to are the ones this device chose,
    /// never a reader set the server served (`thread_not_held`,
    /// `thread_not_minted_here`) — and none of those groups awaits a removal
    /// rotation (`rotation_pending`).
    fn check_thread_writable(
        &self,
        ctx: &HubContext,
        hub: &str,
        t: &GenerationRecord,
    ) -> Result<(), CryptoError> {
        let held = self
            .hub(hub)?
            .threads
            .get(&(t.thread.clone(), t.gen))
            .ok_or_else(|| {
                rej(
                    "thread_not_held",
                    format!(
                        "generation {} of thread {} is not held here: a client seals only to a generation it minted",
                        t.gen, t.thread
                    ),
                )
            })?;
        let readers = held.readers.as_ref().ok_or_else(|| {
            rej(
                "thread_not_minted_here",
                format!(
                    "generation {} of thread {} was adopted, not minted here: a client seals only to a generation whose readers it chose",
                    t.gen, t.thread
                ),
            )
        })?;
        if let Some((g, _)) =
            stale_epochs(ctx).find(|(g, _)| readers.iter().any(|(r, _)| r == &g.group))
        {
            return Err(rej(
                "rotation_pending",
                format!(
                    "group {} awaits rotation after a removal: nothing more is sealed to thread {} generation {} until an admin rotates it",
                    g.group, t.thread, t.gen
                ),
            ));
        }
        if let Some((group, minted_epoch)) = readers.iter().find(|(group, epoch)| {
            ctx.group(group)
                .is_ok_and(|current| current.epoch != *epoch)
        }) {
            return Err(rej(
                "thread_stale",
                format!(
                    "group {group} has rotated from thread generation {}'s mint-time epoch {minted_epoch}: mint the next generation",
                    t.gen
                ),
            ));
        }
        Ok(())
    }

    /// Whether generation `rec`'s signer may still have something new sealed
    /// to it ([`thread_key::check_signer_current`]): `false` once the signing
    /// device is removed or the signer holds no hub permission. The one rule a
    /// client's freshness check and the server's share (#3247).
    pub fn thread_signer_current(
        &self,
        hub: &str,
        rec: &GenerationRecord,
    ) -> Result<bool, CryptoError> {
        signer_current(self.ctx(hub)?, rec)
    }

    pub fn open_tier(
        &self,
        format: u32,
        doc: &DocRef,
        tier: Tier,
        blob: &str,
        headers: &[Header],
    ) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        let ctx = self.reading_ctx(&doc.hub)?;
        check_thread_headers(doc, headers)?;
        for h in headers {
            if let Some((f, sk)) = self.secret_for(&doc.hub, doc.thread.as_deref(), h) {
                ctx.check_head(&h.head)?;
                return sealed::open_tier(
                    format,
                    doc,
                    tier,
                    blob,
                    h,
                    &ReaderSecret { format: f, sk },
                );
            }
        }
        Err(rej(
            "no_held_epoch",
            "this device holds no secret for any reader of this tier (waiting for an admin to finish setup)",
        ))
    }

    /// The DEK opener for a re-wrap or an added reader: the first of `headers`
    /// this device holds a secret for, its writer's head checked against the
    /// verified chain (the fork check every read makes, §2.4).
    fn opener<'h>(
        &self,
        ctx: &HubContext,
        doc: &DocRef,
        headers: impl IntoIterator<Item = &'h Header>,
    ) -> Result<(&'h Header, ReaderSecret<'_>), CryptoError> {
        for h in headers {
            if let Some((format, sk)) = self.secret_for(&doc.hub, doc.thread.as_deref(), h) {
                ctx.check_head(&h.head)?;
                return Ok((h, ReaderSecret { format, sk }));
            }
        }
        Err(rej(
            "no_held_epoch",
            "this device holds no secret for the header it would open the tier through",
        ))
    }

    /// The current epoch of `to` as a recipient a re-wrap or an added reader
    /// may seal to: refused while the group awaits a rotation
    /// (`rotation_pending`) or its current epoch is memberless
    /// (`epoch_memberless`) — the refusals the server's re-wrap route applies,
    /// so no client authors a header the server refuses.
    fn rewrap_recipient(ctx: &HubContext, to: &GroupRef) -> Result<Recipient, CryptoError> {
        let st = to.resolve(ctx)?;
        if stale_epochs(ctx).any(|(_, p)| p.group == st.group) {
            return Err(rej(
                "rotation_pending",
                format!("group {} awaits rotation", st.group),
            ));
        }
        ctx.current_recipient(&st.group)
    }

    /// Wrap the tier's key, opened through `opener`, to `r`, after
    /// [`check_provable_target`] — the single place a client keyring wraps
    /// existing content, so a re-wrap and an added reader meet one rule.
    /// `signed` is the tier's signed reader set as [`generation_proof`]
    /// proved it through this same `opener`, when the request carried one.
    #[allow(clippy::too_many_arguments)]
    fn wrap_opened(
        ctx: &HubContext,
        format: u32,
        doc: &DocRef,
        tier: Tier,
        opener: &Header,
        secret: &ReaderSecret<'_>,
        r: &Recipient,
        signed: Option<&[String]>,
    ) -> Result<Header, CryptoError> {
        check_provable_target(ctx, opener, r, signed)?;
        sealed::rewrap_header(format, doc, tier, opener, secret, r, ctx.head())
    }

    /// Re-wrap one header to its own group's current epoch, keeping the DEK
    /// (#2961 A4, #3716): `to` is the header's own group (`rewrap_new_reader`
    /// for any other), so a re-wrap moves a reader to a newer epoch and never
    /// adds one. A thread-key generation's tier is re-wrapped like any other,
    /// so its secret reaches the group's current members and escrow.
    ///
    /// Without `via`, the DEK is opened through `header` itself: holding its
    /// secret is what proves its group read the tier ([`check_provable_target`]).
    ///
    /// With `via` (#3716 ruling 2, #4035), the DEK is opened through that
    /// other header of the tier — an admin's device reading the tier through
    /// its `admin` header re-wraps a stale header no current member of its
    /// group holds. Thread content only (a message or a generation's tier),
    /// as for an added reader: `reader_not_declared` for any other tier. The
    /// server serves `header`, so its group is the server's word until
    /// something signed proves it: `to` must be `admin` (a reader of every
    /// thread tier by rule), or `generation` must prove it — the signed reader
    /// set of the generation whose `thread_key` tier this is names it, and the
    /// secret `via` opens commits to that record ([`generation_proof`]). A
    /// header on a message sealed straight to groups, or on the unsigned
    /// generation 1, has no such proof: only its `admin` header is re-wrapped
    /// through another.
    ///
    /// Moving a message to a later thread generation (#3716 ruling 3) is not
    /// here: a `toThread` request is refused `invalid_format`. It needs a
    /// signed or chain-derived pending window as well as the signed reader
    /// sets (#4035).
    #[allow(clippy::too_many_arguments)]
    pub fn rewrap(
        &self,
        format: u32,
        doc: &DocRef,
        tier: Tier,
        header: &Header,
        to: &GroupRef,
        via: Option<&Header>,
        generation: Option<&Generation>,
    ) -> Result<Header, CryptoError> {
        let ctx = self.ctx(&doc.hub)?;
        let mut named = vec![header];
        named.extend(via);
        let named_owned: Vec<Header> = named.iter().map(|h| (*h).clone()).collect();
        check_thread_headers(doc, &named_owned)?;
        if (via.is_some() || generation.is_some())
            && !matches!(tier, Tier::Message | Tier::ThreadKey)
        {
            return Err(rej(
                "reader_not_declared",
                "a header is re-wrapped through another, or proven from a generation, on thread content only",
            ));
        }
        let r = Self::rewrap_recipient(ctx, to)?;
        if (r.hk, &r.rid) != (header.hk, &header.rid) {
            return Err(rej(
                "rewrap_new_reader",
                format!(
                    "a header to {} is re-wrapped to that group's current epoch only, never to {}",
                    header.rid, r.rid
                ),
            ));
        }
        if via.is_some_and(|v| (v.hk, &v.rid) == (header.hk, &header.rid)) {
            return Err(rej(
                "invalid_format",
                "`via` is another header of the tier: a header of the re-wrapped group is opened as `header`",
            ));
        }
        let (opener, secret) = self.opener(ctx, doc, std::iter::once(via.unwrap_or(header)))?;
        let signed = generation_proof(ctx, format, doc, tier, &named, generation, opener, &secret)?;
        Self::wrap_opened(
            ctx,
            format,
            doc,
            tier,
            opener,
            &secret,
            &r,
            signed.as_deref(),
        )
    }

    /// Add a header for `to` at its current epoch to a tier that has none for
    /// it, keeping the DEK (#3716 ruling 4 and its mirror): content sealed
    /// while a reader's epoch was memberless (a caller's inbound message while
    /// `admin` had none, a generation minted while its channel's responders
    /// group had none) went to the readers that had members, and a device that
    /// reads the tier through one of `headers` gives the missed group its
    /// header once it has members. Which groups may be added is decided here
    /// ([`check_reader_missed`]): `admin`, or a group the verified signed
    /// reader set of `generation` names, when the tier is that generation's
    /// own ([`generation_proof`], #4035). Refused for a group the tier already
    /// names (`reader_present`: that header is re-wrapped, never doubled), for
    /// a tier sealed to a thread key (its readers come through the
    /// generation), and as every seal is while the `admin` group's epoch is
    /// memberless, or `to` awaits a rotation.
    pub fn add_reader(
        &mut self,
        format: u32,
        doc: &DocRef,
        tier: Tier,
        headers: &[Header],
        to: &GroupRef,
        generation: Option<&Generation>,
    ) -> Result<Header, CryptoError> {
        let ctx = self.ctx(&doc.hub)?;
        check_thread_headers(doc, headers)?;
        let st = to.resolve(ctx)?;
        if !matches!(tier, Tier::Message | Tier::ThreadKey)
            || headers.iter().any(|h| h.hk != HeaderKind::Group as u8)
        {
            return Err(rej(
                "reader_not_declared",
                format!(
                    "a reader is added only to thread content sealed to groups: never group {}",
                    st.group
                ),
            ));
        }
        if headers
            .iter()
            .any(|h| h.hk == HeaderKind::Group as u8 && h.rid == st.group)
        {
            return Err(rej(
                "reader_present",
                format!(
                    "the tier already has a header for group {}: re-wrap it instead",
                    st.group
                ),
            ));
        }
        if generation.is_none() {
            // Without a generation to prove from, refused before anything is opened.
            check_reader_missed(st, None)?;
        }
        let served: Vec<&Header> = headers.iter().collect();
        let (opener, secret) = self.opener(ctx, doc, headers)?;
        let signed =
            generation_proof(ctx, format, doc, tier, &served, generation, opener, &secret)?;
        check_reader_missed(st, signed.as_deref())?;
        let sealed_groups = writable_recipients(ctx, std::slice::from_ref(to))?;
        let r = sealed_groups.recipients.into_iter().next().ok_or_else(|| {
            rej(
                "epoch_memberless",
                format!(
                    "group {}'s current epoch is memberless: nothing is sealed to it",
                    st.group
                ),
            )
        })?;
        let (group, epoch) = (st.group.clone(), r.epoch);
        let header = Self::wrap_opened(
            ctx,
            format,
            doc,
            tier,
            opener,
            &secret,
            &r,
            signed.as_deref(),
        )?;
        // A generation this device minted keeps the reader set it seals by
        // ([`Self::check_thread_writable`]) in step with its headers.
        if tier == Tier::ThreadKey {
            if let Some(held) = self
                .hubs
                .get_mut(&doc.hub)
                .and_then(|k| k.threads.get_mut(&(doc.doc.clone(), doc.schema_version)))
            {
                if let Some(readers) = held.readers.as_mut() {
                    readers.push((group, u64::from(epoch)));
                }
            }
        }
        Ok(header)
    }

    /// The next `grant_report` link this device should append (#3609
    /// ruling), or `None`: one per member-signed current epoch whose grant to
    /// this device did not open ([`HubContext::mark_unopenable`]), that this
    /// user did not sign, is in the group of, and has not reported yet. The
    /// link says so on the chain, so every role manager's device learns the
    /// epoch is unheld ([`HubChainVerified::reported`]) and rotates it,
    /// whether or not they are in the group. Answered in the shape of a
    /// rotation (no grants) so that hosts append it as they append one.
    pub fn grant_report(
        &self,
        device: &DeviceSecrets,
        signer_user: &str,
        signer_user_head: &ChainHead,
        hub: &str,
    ) -> Result<Option<Rotation>, CryptoError> {
        let ctx = self.ctx(hub)?;
        let due = ctx.unopenable_pairs().iter().find(|(group, epoch)| {
            ctx.verified.group(group).is_some_and(|g| g.epoch == *epoch)
                && ctx
                    .verified
                    .member_epoch(group, *epoch)
                    .is_some_and(|m| m.signer != signer_user)
                && ctx.is_member(group, signer_user).unwrap_or(false)
                && !ctx.verified.reported_by(group, *epoch, signer_user)
        });
        let Some((group, epoch)) = due else {
            return Ok(None);
        };
        let head = ctx.head().clone();
        let unsigned = UnsignedHubLink {
            hub: hub.to_string(),
            seq: head.seq + 1,
            prev_hash: Some(head.hash.clone()),
            signer_user: signer_user.to_string(),
            signer_user_head: signer_user_head.clone(),
            body: json!({"type": "grant_report", "group": group, "epoch": epoch}),
        };
        let link = sign_hub_link_with_key(&device.signing_key(), &unsigned)?;
        // Refused here whenever the server would refuse it.
        let mut extended = self
            .hub(hub)?
            .input
            .clone()
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))?;
        extended.links.push(link.clone());
        HubContext::verify(&extended)?;
        Ok(Some(Rotation {
            link,
            grants: Vec::new(),
            unreachable: Vec::new(),
        }))
    }

    /// Build and sign a `group_epoch` link: a NEW group (`group = None`, epoch
    /// 1, reason `create`) of `kind` / `subject`, or the next epoch of an
    /// existing one. The keypair is fresh randomness (A3).
    ///
    /// The secret never exists in this keyring alone: the [`Rotation`] also
    /// carries the epoch's grants — this user's own devices first, then the
    /// escrow key, then every other member device — signed against the chain
    /// as it will stand once the link lands. The caller appends the link
    /// TOGETHER with them (the server stores both in one transaction), so an
    /// epoch is never on the chain with nobody able to open it: a lock, a
    /// crash or a lost response after the append loses nothing, because every
    /// holder re-adopts it from the server. The extended chain is verified
    /// here and not loaded: a link that loses the append race must not leave
    /// this keyring at a head the server never had.
    #[allow(clippy::too_many_arguments)]
    pub fn rotate_group(
        &mut self,
        device: &DeviceSecrets,
        signer_user: &str,
        signer_user_head: &ChainHead,
        hub: &str,
        target: &GroupRef,
        reason: &str,
        index: Option<IndexCommit>,
    ) -> Result<Rotation, CryptoError> {
        // The epoch secret is minted from the OS RNG, so it is kept only once the
        // RNG has been checked: a failed one would otherwise leave an epoch key
        // derived from zeros in this keyring.
        let (rotation, held) = crate::rng::with_os_rng(|rng| {
            self.plan_rotate_group(
                device,
                signer_user,
                signer_user_head,
                hub,
                target,
                reason,
                index,
                rng,
            )
        })?;
        self.keep_epoch(hub, held);
        Ok(rotation)
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg(test)]
    pub(crate) fn rotate_group_with_rng<R: CryptoRng>(
        &mut self,
        device: &DeviceSecrets,
        signer_user: &str,
        signer_user_head: &ChainHead,
        hub: &str,
        target: &GroupRef,
        reason: &str,
        index: Option<IndexCommit>,
        rng: &mut R,
    ) -> Result<Rotation, CryptoError> {
        let (rotation, held) = self.plan_rotate_group(
            device,
            signer_user,
            signer_user_head,
            hub,
            target,
            reason,
            index,
            rng,
        )?;
        self.keep_epoch(hub, held);
        Ok(rotation)
    }

    fn keep_epoch(&mut self, hub: &str, ((group, epoch), sk): HeldEpoch) {
        if let Some(h) = self.hubs.get_mut(hub) {
            h.epochs.insert((group, epoch), sk);
        }
    }

    /// Everything [`Self::rotate_group`] does except keeping the new epoch
    /// secret: it reads this keyring and writes nothing, so a caller discards
    /// the plan whole if the RNG behind it failed.
    #[allow(clippy::too_many_arguments)]
    fn plan_rotate_group<R: CryptoRng>(
        &self,
        device: &DeviceSecrets,
        signer_user: &str,
        signer_user_head: &ChainHead,
        hub: &str,
        target: &GroupRef,
        reason: &str,
        index: Option<IndexCommit>,
        rng: &mut R,
    ) -> Result<(Rotation, HeldEpoch), CryptoError> {
        let ctx = self.ctx(hub)?;
        let (group, kind, subject, epoch) = match (&target.group, &target.kind, &target.subject) {
            (None, Some(k), Some(s)) if ctx.verified.group_for(k, s).is_none() => {
                if reason != "create" {
                    return Err(rej("chain_epoch", "a new group starts with reason create"));
                }
                let mut g = [0u8; 16];
                rng.fill_bytes(&mut g);
                (hex::encode(g), k.clone(), s.clone(), 1u64)
            }
            _ => {
                let st = target.resolve(ctx)?;
                (
                    st.group.clone(),
                    st.kind.clone(),
                    st.subject.clone(),
                    st.epoch + 1,
                )
            }
        };
        let format = CRYPTO_FORMAT_CURRENT;
        let (sk, pk) = kem::generate_with(format, rng)?;
        let mut body = json!({
            "type": "group_epoch",
            "group": group,
            "kind": kind,
            "subject": subject,
            "epoch": epoch,
            "format": format,
            "pk": pk,
            "reason": reason,
        });
        if let Some(e) = &ctx.state().escrow {
            body["escrow"] = Value::String(e.hash.clone());
        }
        if let Some(ix) = index {
            body["index"] = serde_json::to_value(ix)?;
        }
        // A mere member of a purpose group signs only a removal rotation, and
        // cites the removal it answers (#3609); a role manager cites nothing.
        if kind == KIND_PURPOSE && epoch > 1 && !ctx.verified.may_manage_groups(signer_user) {
            let trigger = ctx
                .verified
                .group(&group)
                .and_then(|g| ctx.verified.removal_trigger(g))
                .ok_or_else(|| {
                    rej(
                        "chain_unauthorised_signer",
                        format!(
                            "{signer_user} may not rotate group {group}: no removal is pending"
                        ),
                    )
                })?;
            body["trigger"] = json!(trigger);
            // The commitment in force, whatever the caller passed (a member
            // may not change it).
            if let Some(b) = body.as_object_mut() {
                b.remove("index");
            }
            if let Some(ix) = ctx.verified.group(&group).and_then(|g| g.index.clone()) {
                body["index"] = serde_json::to_value(ix)?;
            }
        }
        let head = ctx.head().clone();
        let unsigned = UnsignedHubLink {
            hub: hub.to_string(),
            seq: head.seq + 1,
            prev_hash: Some(head.hash.clone()),
            signer_user: signer_user.to_string(),
            signer_user_head: signer_user_head.clone(),
            body,
        };
        let link = sign_hub_link_with_key(&device.signing_key(), &unsigned)?;
        // The chain as it stands once the link lands. Verifying it also
        // refuses here a link the server would refuse (an unauthorised signer).
        let mut extended = self
            .hub(hub)?
            .input
            .clone()
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))?;
        extended.links.push(link.clone());
        let ext = HubContext::verify(&extended)?;
        let e32 = u32::try_from(epoch).map_err(|_| rej("invalid_epoch", "epoch > u32"))?;
        let mut grants = Vec::new();
        let mut unreachable = Vec::new();
        // `rng` decides the link alone, so a fixture's link (the cross-platform
        // vectors) is reproducible; the grants are sealed with fresh OS
        // randomness either way, and a failure of it ends the rotation.
        crate::rng::with_os_rng(|os| {
            epoch_grants(
                &ext,
                &device.signing_key(),
                signer_user,
                &group,
                e32,
                &sk,
                &BTreeSet::new(),
                &mut BTreeMap::new(),
                os,
                &mut grants,
                &mut unreachable,
            )
        })?;
        // The server refuses the link unless these grants reach an active
        // device of this signer and the escrow key it names, and a member's
        // epoch is unheld until they reach every member it was made for;
        // refuse it here first, before the secret is kept, so a device never
        // holds an epoch the chain will not sign or that would land unheld.
        let granted: BTreeSet<String> = grants.iter().map(|g| g.rkey_id.clone()).collect();
        require_epoch_held(&ext, &group, epoch, &granted)?;
        // This user's own devices first, then the escrow key: what a host that
        // must split the grants keeps with the link.
        grants.sort_by_key(|g| {
            if g.owner_user == signer_user {
                0u8
            } else if g.rkind == RecipientKeyKind::Escrow as u8 {
                1
            } else {
                2
            }
        });
        Ok((
            Rotation {
                link,
                grants,
                unreachable,
            },
            ((group, epoch), sk),
        ))
    }

    /// The pending-grant job (#2961 Model 5): for every epoch this device
    /// holds, a grant to every member device, and to the escrow key if the
    /// epoch names the one in force, that has none in `existing`. Whatever it
    /// does not grant is listed as [`Unreachable`], never skipped silently
    /// (#1105), and one refused grant does not end the job
    /// ([`grants::refuses_one_grant`]). "Every epoch" is deliberate: a member
    /// or device added later reads the group's history, because its role does
    /// (`docs/protocol/crypto/reader-sets-and-rewrap.md` §2.4.2).
    ///
    /// Bad inputs do end the job: an unloaded or forked hub, a secret for an
    /// epoch the chain does not sign, a signer who may not grant.
    pub fn pending_grants(
        &self,
        device: &DeviceSecrets,
        signer_user: &str,
        hub: &str,
        existing: &[GrantIndex],
    ) -> Result<(Vec<Grant>, Vec<Unreachable>), CryptoError> {
        crate::rng::with_os_rng(|rng| {
            self.pending_grants_with_rng(device, signer_user, hub, existing, rng)
        })
    }

    pub(crate) fn pending_grants_with_rng<R: CryptoRng>(
        &self,
        device: &DeviceSecrets,
        signer_user: &str,
        hub: &str,
        existing: &[GrantIndex],
        rng: &mut R,
    ) -> Result<(Vec<Grant>, Vec<Unreachable>), CryptoError> {
        let ctx = self.ctx(hub)?;
        let keys = self.hub(hub)?;
        let have: BTreeSet<(String, u32, String)> = existing
            .iter()
            .map(|g| (g.group.clone(), g.epoch, g.rkey_id.clone()))
            .collect();
        let signing = device.signing_key();
        let mut out = Vec::new();
        let mut unreachable = Vec::new();
        let mut users_cache: BTreeMap<String, Option<crate::sigchain::SigchainVerifiedState>> =
            BTreeMap::new();
        for ((group, epoch), sk) in &keys.epochs {
            let g = ctx.group(group)?;
            let may = if g.kind == KIND_USER {
                g.subject == signer_user
            } else {
                ctx.verified.may_manage_groups(signer_user)
                    || (ctx.verified.signed_as_member(group, *epoch, signer_user)
                        && g.members.iter().any(|m| m == signer_user))
            };
            if !may {
                continue;
            }
            let e32 = u32::try_from(*epoch).map_err(|_| rej("invalid_epoch", "epoch > u32"))?;
            epoch_grants(
                ctx,
                &signing,
                signer_user,
                group,
                e32,
                sk,
                &have,
                &mut users_cache,
                rng,
                &mut out,
                &mut unreachable,
            )?;
        }
        // The audit of the server's index against the rule an epoch is held
        // by (#3247): every current epoch is granted to an active device of
        // its signer and to the escrow key it names, and a member-signed one
        // to every member it was made for (#3609) — counting the grants this
        // run is about to upload. One that is not is reported, never
        // skipped (#1105). A group awaiting rotation is already reported as
        // such: its signer or escrow key may be what departed.
        let stale: BTreeSet<String> = stale_epochs(ctx).map(|(g, _)| g.group.clone()).collect();
        for g in &ctx.state().groups {
            if stale.contains(&g.group) {
                continue;
            }
            let Ok(e32) = u32::try_from(g.epoch) else {
                continue;
            };
            let granted: BTreeSet<String> = have
                .iter()
                .filter(|(group, epoch, _)| *group == g.group && *epoch == e32)
                .map(|(_, _, id)| id.clone())
                .chain(
                    out.iter()
                        .filter(|o| o.group == g.group && o.epoch == e32)
                        .map(|o| o.rkey_id.clone()),
                )
                .collect();
            for m in missing_for_held(ctx, &g.group, g.epoch, &granted)? {
                unreachable.push(Unreachable {
                    group: g.group.clone(),
                    epoch: g.epoch,
                    user: m.user,
                    reason: "epoch_unheld".to_string(),
                });
            }
        }
        Ok((out, unreachable))
    }

    /// Mint thread-key generation `gen ≥ 2` for `thread`, sealed to `readers`
    /// (rule 3, §2.7). The secret stays here; the generation goes to the server.
    pub fn mint_thread(
        &mut self,
        device: &DeviceSecrets,
        signer_user: &str,
        hub: &str,
        thread: &str,
        gen: u32,
        readers: &[GroupRef],
    ) -> Result<Generation, CryptoError> {
        let (generation, held) = crate::rng::with_os_rng(|rng| {
            self.plan_mint_thread(device, signer_user, hub, thread, gen, readers, rng)
        })?;
        self.keep_thread(hub, held);
        Ok(generation)
    }

    /// [`Self::mint_thread`] with the caller's RNG: the crate's tests and the
    /// seeded instruction benches (`bench_seams`) only.
    #[allow(clippy::too_many_arguments)]
    #[cfg(any(test, feature = "bench-seams"))]
    pub(crate) fn mint_thread_with_rng<R: CryptoRng>(
        &mut self,
        device: &DeviceSecrets,
        signer_user: &str,
        hub: &str,
        thread: &str,
        gen: u32,
        readers: &[GroupRef],
        rng: &mut R,
    ) -> Result<Generation, CryptoError> {
        let (generation, held) =
            self.plan_mint_thread(device, signer_user, hub, thread, gen, readers, rng)?;
        self.keep_thread(hub, held);
        Ok(generation)
    }

    fn keep_thread(&mut self, hub: &str, (key, held): HeldThreadEntry) {
        if let Some(h) = self.hubs.get_mut(hub) {
            h.threads.insert(key, held);
        }
    }

    /// [`Self::mint_thread`] without keeping the secret (see [`Self::plan_rotate_group`]).
    #[allow(clippy::too_many_arguments)]
    fn plan_mint_thread<R: CryptoRng>(
        &self,
        device: &DeviceSecrets,
        signer_user: &str,
        hub: &str,
        thread: &str,
        gen: u32,
        readers: &[GroupRef],
        rng: &mut R,
    ) -> Result<(Generation, HeldThreadEntry), CryptoError> {
        let ctx = self.ctx(hub)?;
        let mut signer_reads = false;
        for reader in readers {
            let group = reader.resolve(ctx)?;
            if ctx.is_member(&group.group, signer_user)? {
                signer_reads = true;
            }
        }
        if !signer_reads {
            return Err(rej(
                "thread_mint_not_reader",
                format!("{signer_user} is not a current member of any declared reader group"),
            ));
        }
        let sealed_groups = writable_recipients(ctx, readers)?;
        sealed_groups.require_reader(0)?;
        let recipients = sealed_groups.recipients;
        let readers_of = reader_groups(&recipients);
        // The signed reader set is every declared group, a memberless one
        // included (it has no header until it has members, #4035).
        let reader_set = readers
            .iter()
            .map(|r| r.resolve(ctx).map(|g| g.group.clone()))
            .collect::<Result<Vec<_>, _>>()?;
        let (sk, generation) = thread_key::mint_generation(
            ctx,
            signer_user,
            &device.signing_key(),
            thread,
            gen,
            CRYPTO_FORMAT_CURRENT,
            &recipients,
            &reader_set,
            rng,
        )?;
        Ok((
            generation,
            (
                (thread.to_string(), gen),
                HeldThread {
                    sk,
                    readers: Some(readers_of),
                },
            ),
        ))
    }

    /// Adopt a thread-key generation: verify its record, refuse one whose
    /// headers leave its signed reader set (`thread_readers_mismatch`) or
    /// whose signer read none of the signed groups
    /// ([`thread_key::check_signer_reads`], #4035), and open its secret with an
    /// epoch secret this device holds — through a header the signed set names
    /// — requiring a signed generation's secret to commit to its record
    /// ([`thread_key::open_generation`], `decryption_failed`): a record another
    /// hub member signed over the generation's public `pk` is never adopted.
    /// The signer's standing NOW decides only whether anything new may be
    /// sealed to it (`thread_signer_revoked`, [`thread_key::check_signer_current`],
    /// at every seal); reading its history stays open to its readers.
    pub fn adopt_thread(&mut self, hub: &str, generation: &Generation) -> Result<u32, CryptoError> {
        let sk = {
            let ctx = self.ctx(hub)?;
            let commitment = thread_key::verify_record_committed(
                ctx,
                &generation.record,
                CRYPTO_FORMAT_CURRENT,
            )?;
            thread_key::check_signer_reads(ctx, generation)?;
            let mut found = None;
            for h in &generation.sealed.headers {
                if let Some((f, sk)) = self.secret_for(hub, None, h) {
                    found = Some(thread_key::open_generation_committed(
                        hub,
                        generation,
                        commitment.as_ref(),
                        h,
                        &ReaderSecret { format: f, sk },
                    )?);
                    break;
                }
            }
            found.ok_or_else(|| rej("no_held_epoch", "no reader secret for this generation"))?
        };
        let gen = generation.record.gen;
        let threads = &mut self
            .hubs
            .get_mut(hub)
            .ok_or_else(|| rej("hub_not_loaded", format!("hub {hub} has not been loaded")))?
            .threads;
        // Re-adopting a generation this device minted keeps the readers it
        // chose; any other is held with no reader set of its own.
        let key = (generation.record.thread.clone(), gen);
        let readers = threads
            .get(&key)
            .filter(|held| bool::from(held.sk[..].ct_eq(&sk[..])))
            .and_then(|held| held.readers.clone());
        threads.insert(key, HeldThread { sk, readers });
        Ok(gen)
    }

    /// Open an index-key wrap with a held epoch secret, verifying its commitment.
    pub fn open_index_key(&self, wrap: &IndexKeyWrap) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
        let ctx = self.reading_ctx(&wrap.hub)?;
        let sk = self
            .hub(&wrap.hub)?
            .epochs
            .get(&(wrap.group.clone(), u64::from(wrap.epoch)))
            .ok_or_else(|| rej("no_held_epoch", "no secret for the wrap's epoch"))?;
        index_key::open_index_key(ctx, wrap, sk)
    }
}

// ── Snapshot (the desktop test build's mock only) ──

/// A keyring carried by its caller between stateless calls: the Playwright
/// Tauri-IPC mock runs in a plain browser, holds its test device's seeds in JS
/// already, and forwards each `v2_call` to the dev server's crate with the
/// keyring it holds (`server_call` op `mockClientCall`). The snapshot holds
/// nothing the caller did not give the crate; a production client never
/// serialises its keyring.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    hubs: Vec<SnapshotHub>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotHub {
    hub: String,
    #[serde(default)]
    chain: Option<HubChainInput>,
    forked: bool,
    epochs: Vec<(String, u64, String)>,
    threads: Vec<(String, u32, String)>,
    /// The reader groups and mint-time epochs of each held generation this device minted, by `(thread, gen)`.
    #[serde(default)]
    thread_readers: Vec<SnapshotThreadReaders>,
    /// The `(group, epoch)` pairs the last grant index left unheld (#3729).
    #[serde(default)]
    unheld: Vec<(String, u64)>,
    /// The member-signed `(group, epoch)` pairs whose grant to this device did
    /// not open (#3609 ruling).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unopenable: Vec<(String, u64)>,
}

/// `(thread, gen, readers)`, each reader a group and the epoch it stood at when the generation was minted.
type SnapshotThreadReaders = (String, u32, Vec<(String, u64)>);

impl Keyring {
    fn to_snapshot(&self) -> Snapshot {
        Snapshot {
            hubs: self
                .hubs
                .iter()
                .map(|(hub, k)| SnapshotHub {
                    hub: hub.clone(),
                    chain: k.input.clone(),
                    forked: k.forked,
                    epochs: k
                        .epochs
                        .iter()
                        .map(|((g, e), sk)| (g.clone(), *e, hex::encode(&sk[..])))
                        .collect(),
                    threads: k
                        .threads
                        .iter()
                        .map(|((t, g), held)| (t.clone(), *g, hex::encode(&held.sk[..])))
                        .collect(),
                    thread_readers: k
                        .threads
                        .iter()
                        .filter_map(|((t, g), held)| {
                            held.readers.clone().map(|r| (t.clone(), *g, r))
                        })
                        .collect(),
                    unheld: k
                        .ctx
                        .as_ref()
                        .map(|c| c.unheld_pairs().iter().cloned().collect())
                        .unwrap_or_default(),
                    unopenable: k
                        .ctx
                        .as_ref()
                        .map(|c| c.unopenable_pairs().iter().cloned().collect())
                        .unwrap_or_default(),
                })
                .collect(),
        }
    }

    fn from_snapshot(s: Snapshot) -> Result<Self, CryptoError> {
        let key = |h: &str| -> Result<Zeroizing<[u8; 32]>, CryptoError> {
            let b = Zeroizing::new(crate::hpke_envelope::decode_hex_exact(
                "snapshot key",
                h,
                32,
            )?);
            let mut k = Zeroizing::new([0u8; 32]);
            k.copy_from_slice(&b);
            Ok(k)
        };
        let mut kr = Keyring::new();
        for h in s.hubs {
            let mut entry = HubKeys {
                forked: h.forked,
                ..HubKeys::default()
            };
            if let Some(input) = h.chain {
                let mut ctx = HubContext::verify(&input)?;
                ctx.set_unheld(h.unheld.into_iter().collect());
                ctx.set_unopenable(h.unopenable.into_iter().collect());
                entry.ctx = Some(ctx);
                entry.input = Some(input);
            }
            for (g, e, sk) in h.epochs {
                entry.epochs.insert((g, e), key(&sk)?);
            }
            for (t, g, sk) in h.threads {
                let readers = h
                    .thread_readers
                    .iter()
                    .find(|(rt, rg, _)| *rt == t && *rg == g)
                    .map(|(_, _, r)| r.clone());
                entry.threads.insert(
                    (t, g),
                    HeldThread {
                        sk: key(&sk)?,
                        readers,
                    },
                );
            }
            kr.hubs.insert(h.hub, entry);
        }
        Ok(kr)
    }
}

/// One mock-client step: `{device: {signingSeed, encryptionSeed, kemSeed},
/// user, snapshot, request}` → `{answer}` or `{error, code}`, with the keyring
/// after the step either way.
///
/// Besides the [`call`] ops, a mock client mints a file the way a client does,
/// through the crate's file operation (a host's `sealTier` refuses the `file`
/// tier, `file_key_not_host_sealable`): `fileSealStream` `{hub, file,
/// plaintextSize, groups?, threads?}` → `{file: SealedTier, prefix, paddedSize,
/// segments}`. It runs [`crate::file::keyring_file_seal_stream`], so the DEK is
/// drawn and sealed in the crate and never answered. A caller-carried keyring
/// has nowhere to keep the stateful sealer, so it is dropped (and the DEK with
/// it): what a test uploads as segments is opaque to the key-less server.
fn mock_client_call(request: Value) -> Result<Value, CryptoError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Seeds {
        signing_seed: String,
        encryption_seed: String,
        kem_seed: String,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct R {
        device: Seeds,
        user: String,
        #[serde(default)]
        snapshot: Snapshot,
        request: Value,
    }
    let r: R = parse(request, "mockClientCall")?;
    let seed = |h: &str| -> Result<[u8; 32], CryptoError> {
        let b = crate::hpke_envelope::decode_hex_exact("seed", h, 32)?;
        let mut k = [0u8; 32];
        k.copy_from_slice(&b);
        Ok(k)
    };
    let device = DeviceSecrets {
        signing_seed: seed(&r.device.signing_seed)?,
        encryption_seed: seed(&r.device.encryption_seed)?,
        kem_seed: seed(&r.device.kem_seed)?,
    };
    let mut kr = Keyring::from_snapshot(r.snapshot)?;
    let (op, rest) = match r.request {
        Value::Object(mut o) => {
            let op = o
                .remove("op")
                .and_then(|v| v.as_str().map(str::to_string))
                .ok_or_else(|| CryptoError::InvalidFormat("v2 request has no op".into()))?;
            (op, Value::Object(o))
        }
        _ => {
            return Err(CryptoError::InvalidFormat(
                "v2 request is not an object".into(),
            ))
        }
    };
    let result = if op == "fileSealStream" {
        mock_file_seal_stream(&kr, rest)
    } else {
        call(&mut kr, &device, &r.user, &op, rest)
    };
    let snapshot = serde_json::to_value(kr.to_snapshot())?;
    Ok(match result {
        Ok(answer) => json!({"answer": answer, "snapshot": snapshot}),
        Err(e) => {
            json!({"error": format!("{}: {e}", e.code()), "code": e.code(), "snapshot": snapshot})
        }
    })
}

/// The mock client's `fileSealStream` ([`mock_client_call`]).
fn mock_file_seal_stream(keyring: &Keyring, request: Value) -> Result<Value, CryptoError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct R {
        hub: String,
        file: String,
        plaintext_size: u64,
        #[serde(default)]
        groups: Vec<GroupRef>,
        #[serde(default)]
        threads: Vec<GenerationRecord>,
    }
    let r: R = parse(request, "fileSealStream")?;
    let minted = crate::file::keyring_file_seal_stream(
        keyring,
        &r.hub,
        &r.file,
        r.plaintext_size,
        &r.groups,
        &r.threads,
    )?;
    let layout = minted.sealer.layout();
    Ok(json!({
        "file": minted.tier,
        "prefix": hex::encode(minted.sealer.prefix()),
        "paddedSize": layout.padded_size,
        "segments": layout.segments,
    }))
}

// ── JSON surface (clients) ──

fn parse<T: serde::de::DeserializeOwned>(v: Value, op: &str) -> Result<T, CryptoError> {
    serde_json::from_value(v).map_err(|e| CryptoError::InvalidFormat(format!("v2 {op}: {e}")))
}

fn bytes(hex_str: &str) -> Result<Vec<u8>, CryptoError> {
    if !crate::hpke_envelope::is_lower_hex(hex_str) {
        return Err(CryptoError::InvalidFormat(
            "plaintextHex must be lowercase hex".into(),
        ));
    }
    Ok(hex::decode(hex_str)?)
}

/// A client `sealTier` request. The plaintext is never in it: it crosses the
/// host boundary as its own byte argument ([`seal_tier_json`]), so no copy of the
/// record content lives in a JSON string or a non-zeroizing hex `String` (#3247).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealReq {
    doc: DocRef,
    tier: Tier,
    #[serde(default)]
    groups: Vec<GroupRef>,
    #[serde(default)]
    threads: Vec<GenerationRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenReq {
    format: u32,
    doc: DocRef,
    tier: Tier,
    blob: String,
    headers: Vec<Header>,
}

/// The client op surface. `device` is the unlocked device; `user` its user
/// (the genesis signing key of its user chain).
///
/// | `op` | request | response |
/// |---|---|---|
/// | `loadHub` | `{chain: HubChainInput}` | `{head}` |
/// | `adoptGrants` | `{hub, grants}` | `{adopted: [{group, epoch}], alerts}` |
/// | `heldEpochs` | `{hub}` | `{held: [{group, epoch}], forked}` |
/// | `markForked` | `{hub}` | `{forked: true}` — the host's own fork verdict; sealing stops until a `loadHub` that extends the trusted head |
/// | `rotationPending` | `{hub, existing?}` | `{pending}` — [`RotationPending`]; with the server's grant index `existing`, the keyring first judges which current epochs it leaves unheld ([`unheld_epochs`], #3729) and keeps that: each is listed (reason `restore` unless the chain derives a cause) and sealed to by nothing (`epoch_unheld`) |
/// | `sealTier` | `{doc, tier, groups, threads}` + the plaintext bytes | [`SealedTier`] — `rotation_pending` for a group awaiting a rotation; no header for a group whose current epoch is memberless (`epoch_memberless` if that leaves no reader); tier `file` is refused (`file_key_not_host_sealable`) — a file's key is drawn in the crate. Hosts reach it only through [`seal_tier_json`] |
/// | `openTier` | `{format, doc, tier, blob, headers}` | the plaintext bytes; tier `thread-key` is refused (`thread_key_not_host_readable`) and tier `file` (`file_key_not_host_readable`) — those secrets stay in the crate. Hosts reach it only through [`open_tier_json`] |
///
/// `sealTier` and `openTier` are not on [`call_json`]: record content crosses the
/// host boundary only as bytes ([`seal_tier_json`], [`open_tier_json`]). In this
/// function's [`Value`] form (the crate's own tests, the vectors and the desktop
/// test build's mock, `mockClientCall`) a `sealTier` request carries `plaintextHex`
/// and an `openTier` answer is `{plaintextHex}`, as the vectors record them.
/// | `rewrap` | `{format, doc, tier, header, to, via?, generation?}` | [`Header`] — `to` is the header's own group (`rewrap_new_reader`); opened through `header`, or with `via` through that other header of the tier (#3716 ruling 2), which reaches `to` only when it is `admin` or `generation` (`{record, sealed}`, the generation whose `thread_key` tier this is) verifies, `via` opens its blob, its secret commits to the record (`decryption_failed` otherwise, as on adoption) and its signed reader set names `to` (`reader_not_declared` otherwise, and for `via` on a tier that is not thread content; `thread_readers_mismatch` for a served header outside the set, #4035); a `toThread` (a message moved to a later generation, #3716 ruling 3) is refused `invalid_format`; `epoch_memberless` / `rotation_pending` as the server's route |
/// | `addReader` | `{format, doc, tier, headers, to, generation?}` | [`Header`] — a header for `to`, a group none of `headers` names (`reader_present`), opened through the first held of `headers`; `to` is the `admin` group, or a group the signed reader set of `generation` (`{record, sealed}`) names when the tier is that generation's own and the secret the opener opens commits to the record (`decryption_failed` otherwise, #3716 ruling 4, #4035); `reader_not_declared` for any other |
/// | `rotateGroup` | `{hub, signerUserHead, target, reason}` | [`Rotation`]: `{link, grants, unreachable}` — append `link` WITH `grants` |
/// | `grantReport` | `{hub, signerUserHead}` | [`Rotation`] with no grants, or `null`: the next `grant_report` link this device appends, for a member-signed current epoch whose grant to it did not open ([`Keyring::grant_report`]) |
/// | `pendingGrants` | `{hub, existing}` | `{grants, unreachable}` |
/// | `mintThread` | `{hub, thread, gen, readers}` | [`Generation`] |
/// | `adoptThread` | `{hub, generation}` | `{gen}` — the secret opened is the record's key and, for a signed generation, commits to the record (`decryption_failed` otherwise, #4035) |
/// | `threadRid` | `{hub, thread}` | `{rid}` |
/// | `threadSignerCurrent` | `{hub, record}` | `{current}` — `false` once the generation's signer device is removed or the signer holds no hub permission |
/// | `openIndexKey` | `{wrap}` | `{commitVerified, version}` (the key stays in the crate) |
pub fn call(
    keyring: &mut Keyring,
    device: &DeviceSecrets,
    user: &str,
    op: &str,
    request: Value,
) -> Result<Value, CryptoError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Hub {
        hub: String,
    }
    Ok(match op {
        "loadHub" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
            }
            let r: R = parse(request, op)?;
            json!({"head": keyring.load_hub(&r.chain)?})
        }
        "adoptGrants" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                grants: Vec<Grant>,
            }
            let r: R = parse(request, op)?;
            let (adopted, alerts) = keyring.adopt_grants(device, &r.hub, &r.grants)?;
            json!({
                "adopted": adopted.iter().map(|(g, e)| json!({"group": g, "epoch": e})).collect::<Vec<_>>(),
                "alerts": alerts,
            })
        }
        "heldEpochs" => {
            let r: Hub = parse(request, op)?;
            json!({
                "held": keyring.held_epochs(&r.hub).iter().map(|(g, e)| json!({"group": g, "epoch": e})).collect::<Vec<_>>(),
                "forked": keyring.is_forked(&r.hub),
            })
        }
        "markForked" => {
            let r: Hub = parse(request, op)?;
            keyring.mark_forked(&r.hub);
            json!({"forked": true})
        }
        "rotationPending" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                /// The server's grant index: when given, the keyring judges
                /// which current epochs it leaves unheld (#3729) before
                /// answering, and keeps that verdict for every seal.
                #[serde(default)]
                existing: Option<Vec<GrantIndex>>,
            }
            let r: R = parse(request, op)?;
            if let Some(existing) = &r.existing {
                keyring.judge_grant_index(&r.hub, existing)?;
            }
            json!({"pending": keyring.rotation_pending_for(&r.hub, user)?})
        }
        "sealTier" => {
            let mut request = request;
            let hex_pt = request
                .as_object_mut()
                .and_then(|o| o.remove("plaintextHex"))
                .and_then(|v| v.as_str().map(str::to_string))
                .ok_or_else(|| {
                    CryptoError::InvalidFormat("sealTier step has no plaintextHex".into())
                })?;
            let pt = Zeroizing::new(bytes(&hex_pt)?);
            serde_json::to_value(seal_tier(keyring, request, &pt)?)?
        }
        "openTier" => json!({"plaintextHex": hex::encode(&*open_tier(keyring, request)?)}),
        "rewrap" => {
            // `toThread` (#3716 ruling 3's move) is an unknown field, refused
            // `invalid_format`: it needs a signed pending window (#4035).
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                format: u32,
                doc: DocRef,
                tier: Tier,
                header: Header,
                to: GroupRef,
                #[serde(default)]
                via: Option<Header>,
                #[serde(default)]
                generation: Option<Generation>,
            }
            let r: R = parse(request, op)?;
            serde_json::to_value(keyring.rewrap(
                r.format,
                &r.doc,
                r.tier,
                &r.header,
                &r.to,
                r.via.as_ref(),
                r.generation.as_ref(),
            )?)?
        }
        "addReader" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                format: u32,
                doc: DocRef,
                tier: Tier,
                headers: Vec<Header>,
                to: GroupRef,
                #[serde(default)]
                generation: Option<Generation>,
            }
            let r: R = parse(request, op)?;
            serde_json::to_value(keyring.add_reader(
                r.format,
                &r.doc,
                r.tier,
                &r.headers,
                &r.to,
                r.generation.as_ref(),
            )?)?
        }
        "rotateGroup" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct R {
                hub: String,
                signer_user_head: ChainHead,
                target: GroupRef,
                reason: String,
                #[serde(default)]
                index: Option<IndexCommit>,
            }
            let r: R = parse(request, op)?;
            serde_json::to_value(keyring.rotate_group(
                device,
                user,
                &r.signer_user_head,
                &r.hub,
                &r.target,
                &r.reason,
                r.index,
            )?)?
        }
        "grantReport" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct R {
                hub: String,
                signer_user_head: ChainHead,
            }
            let r: R = parse(request, op)?;
            serde_json::to_value(keyring.grant_report(
                device,
                user,
                &r.signer_user_head,
                &r.hub,
            )?)?
        }
        "pendingGrants" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                existing: Vec<GrantIndex>,
            }
            let r: R = parse(request, op)?;
            let (grants, unreachable) =
                keyring.pending_grants(device, user, &r.hub, &r.existing)?;
            json!({"grants": grants, "unreachable": unreachable})
        }
        "mintThread" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                thread: String,
                gen: u32,
                readers: Vec<GroupRef>,
            }
            let r: R = parse(request, op)?;
            serde_json::to_value(
                keyring.mint_thread(device, user, &r.hub, &r.thread, r.gen, &r.readers)?,
            )?
        }
        "adoptThread" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                generation: Generation,
            }
            let r: R = parse(request, op)?;
            json!({"gen": keyring.adopt_thread(&r.hub, &r.generation)?})
        }
        "threadRid" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                thread: String,
            }
            let r: R = parse(request, op)?;
            json!({"rid": thread_key::thread_rid(&r.hub, &r.thread)?})
        }
        "threadSignerCurrent" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                record: GenerationRecord,
            }
            let r: R = parse(request, op)?;
            json!({"current": keyring.thread_signer_current(&r.hub, &r.record)?})
        }
        "openIndexKey" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                wrap: IndexKeyWrap,
            }
            let r: R = parse(request, op)?;
            // The key stays in the crate (D-A computes tokens here); the host
            // learns only that the commitment verified.
            keyring.open_index_key(&r.wrap)?;
            json!({"commitVerified": true, "version": r.wrap.version})
        }
        other => return Err(CryptoError::InvalidInput(format!("unknown v2 op {other}"))),
    })
}

/// [`call`] over `{"op": …, …rest}` JSON text.
pub fn call_json(
    keyring: &mut Keyring,
    device: &DeviceSecrets,
    user: &str,
    request_json: &str,
) -> Result<String, CryptoError> {
    let (op, v) = split_op(request_json)?;
    // Record content crosses the host boundary only as bytes (#3247).
    if op == "sealTier" || op == "openTier" {
        return Err(CryptoError::InvalidInput(format!(
            "v2 {op} takes and returns its plaintext as bytes: use seal_tier_json / open_tier_json"
        )));
    }
    Ok(serde_json::to_string(&call(
        keyring, device, user, &op, v,
    )?)?)
}

/// A file's content key never crosses a host boundary (files spec #3007, F1 of
/// the #4110 crypto review): the `file` tier's plaintext IS the DEK. The crate
/// draws it, seals it and opens it only inside its stateful file operations
/// ([`crate::file::keyring_file_seal_stream`],
/// [`crate::file::keyring_file_open_stream`]), so a host can neither read a
/// file's key through `openTier` nor choose one through `sealTier` / `sealFor`.
fn refuse_file_tier(tier: Tier, code: &'static str, op: &str) -> Result<(), CryptoError> {
    if tier == Tier::File {
        return Err(rej(
            code,
            format!(
                "a file tier holds the file's content key: it is sealed and opened only inside the crate's file operations, never by {op}"
            ),
        ));
    }
    Ok(())
}

fn seal_tier(
    keyring: &Keyring,
    request: Value,
    plaintext: &[u8],
) -> Result<SealedTier, CryptoError> {
    let r: SealReq = parse(request, "sealTier")?;
    refuse_file_tier(r.tier, "file_key_not_host_sealable", "sealTier")?;
    keyring.seal_tier(&r.doc, r.tier, plaintext, &r.groups, &r.threads)
}

fn open_tier(keyring: &Keyring, request: Value) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let r: OpenReq = parse(request, "openTier")?;
    // A thread key's secret never leaves the crate: generations are opened by
    // `adoptThread` and held here; the host reads only the messages sealed to
    // them (§2.7).
    if r.tier == Tier::ThreadKey {
        return Err(rej(
            "thread_key_not_host_readable",
            "a thread-key tier is opened only inside the crate (adoptThread), never returned to the host",
        ));
    }
    refuse_file_tier(r.tier, "file_key_not_host_readable", "openTier")?;
    keyring.open_tier(r.format, &r.doc, r.tier, &r.blob, &r.headers)
}

/// The client `sealTier` op (desktop `v2_seal_tier`, mobile `mobileV2SealTier`):
/// `request_json` is `{doc, tier, groups, threads}` and the plaintext is its own
/// byte argument, read in place — never hex inside the JSON (#3247). The answer is
/// the [`SealedTier`] as JSON.
pub fn seal_tier_json(
    keyring: &Keyring,
    request_json: &str,
    plaintext: &[u8],
) -> Result<String, CryptoError> {
    let request: Value = serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("v2 sealTier request: {e}")))?;
    Ok(serde_json::to_string(&seal_tier(
        keyring, request, plaintext,
    )?)?)
}

/// The client `openTier` op (desktop `v2_open_tier`, mobile `mobileV2OpenTier`):
/// `request_json` is `{format, doc, tier, blob, headers}`; the answer is the
/// plaintext bytes, never hex text (#3247).
pub fn open_tier_json(
    keyring: &Keyring,
    request_json: &str,
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let request: Value = serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("v2 openTier request: {e}")))?;
    open_tier(keyring, request)
}

fn split_op(request_json: &str) -> Result<(String, Value), CryptoError> {
    let mut v: Value = serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("v2 request: {e}")))?;
    let op = v
        .as_object_mut()
        .and_then(|o| o.remove("op"))
        .and_then(|o| o.as_str().map(str::to_string))
        .ok_or_else(|| CryptoError::InvalidFormat("v2 request has no op".into()))?;
    Ok((op, v))
}

// ── JSON surface (server: no secrets) ──

/// Whether a thread may be assigned to a user, who reads it through their own
/// user group (§2.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadAssignee {
    Ready,
    /// They hold no role in the hub.
    NotMember,
    /// Their app has not yet created their user group.
    NoUserGroup,
    /// They left the hub since their user group's current epoch, whose grants
    /// went with them: their app must make the next one first.
    AwaitingEpoch,
}

impl ThreadAssignee {
    fn of(ctx: &HubContext, user: &str) -> Self {
        if !ctx.verified.holds_role(user) {
            return Self::NotMember;
        }
        match ctx.verified.group_for(KIND_USER, user) {
            None => Self::NoUserGroup,
            Some(g) if ctx.verified.departed(g).iter().any(|u| u == user) => Self::AwaitingEpoch,
            Some(_) => Self::Ready,
        }
    }
}

/// The server's op surface (`ffi_server`). It holds no epoch secret; every
/// seal goes to chain-signed public keys only.
///
/// | `op` | request | response |
/// |---|---|---|
/// | `verifyGrant` | `{chain, grant}` | `{ok: true}` — checks 1–3 and the signature |
/// | `verifyGrants` | `{chain, grants}` | `{ok: true}` — `verifyGrant` for each, against one verified chain |
/// | `verifyRotationGrants` | `{chain, group, epoch, grants}` | `{ok: true}` — the grants a `group_epoch` link is appended with, against the chain that link heads: each is of that epoch and passes `verifyGrant`, and together they reach an active device of its signer and the escrow key it names (`epoch_unheld` otherwise, [`missing_epoch_holders`]); a member-signed epoch lands under the same rule and is unheld until every member it was made for holds a grant ([`unheld_epochs`]) |
/// | `currentEpochs` | `{chain, existing?}` | `{head, groups: [{group, kind, subject, epoch, format, members}], pendingRotation, memberless, lapsed, unheld}` — `pendingRotation` is `pendingRotationGroups`' `groups`, from the same verification; `memberless` the groups whose current epoch is memberless, which a tier carries no header for; `lapsed` the groups whose subject has left (a user group of someone holding no role, a revoked connector's group), whose epoch nobody can rotate and nobody current reads; `unheld` the groups whose current epoch the grant index `existing` leaves unheld ([`unheld_epochs`], #3729), which no header may name |
/// | `sealFor` | `{chain, doc, tier, plaintextHex, groups, threads, inbound?, existing?}` | [`SealedTier`] — no header for a group whose current epoch is memberless; `epoch_memberless` if that leaves no reader, and for every seal while `admin`'s current epoch is memberless except `inbound` (a caller's message on its thread, `message` tier only; `tier_mismatch` otherwise); `epoch_unheld` for a group whose current epoch the grant index `existing` leaves unheld (#3729), and while `admin`'s is, except `inbound`, which leaves such a group out like a memberless one |
/// | `mintThreadGen1` | `{chain, thread, readers, existing?}` | [`thread_key::MintedGeneration1`] |
/// | `verifyGeneration` | `{chain, generation, readers}` | `{ok: true}` — the record verifies, its signer is entitled now and a current member of one of its signed reader groups, its secret is sealed to `admins`, its headers stay inside its signed reader set ([`thread_key::verify_generation_for_write`]), and that set is exactly the groups `readers` (the thread's rule) names (`thread_readers_mismatch`, [`thread_key::check_rule_readers`]) |
/// | `generationReaders` | `{chain, generations}` | `{results: [{verifiedWithoutSecret, readers, code?}]}` — per generation, in order: whether it passes every adoption check that needs NO secret over its stored headers ([`thread_key::signed_readers`]: the record verifies where it was signed, each header inside its signed reader set, the set's shape, the signer a member of one of its groups), and the signed reader set those checks verify (`null` for the unsigned generation 1, or with `code` when they fail). `verifiedWithoutSecret` is not "adoption will succeed": a record another member signed over the generation's public `pk` passes these checks, and only a reader opening the secret refuses it (the commitment, `decryption_failed`, #4045). The re-wrap route accepts a proven target from this set (#4035), and every device proves it again from the secret |
/// | `judgeTiers` | `{chain, existing?, holdings, caller, manager, tiers}` | `{verdicts: [{deleted, items, waiting, lapsed, mint}]}` — the re-wrap pass's verdict over a page of stored tiers (#4035 item 9, [`header_work`]): per tier, in order, the indices of its headers to delete (ruling 1; a lapsed group's header beside a current reader, item 6), the work served to `caller` (`rewrap` / `add`, with `via`, `replaces` and `generation` as the device's crate needs them to prove the target; a provisional `admin` header on a signed generation is served as its own re-wrap, which checks it wraps the tier's key, item 8), what stays pending (`waiting`) or can never be acted on (`lapsed`), and for a thread's current generation whether `caller` mints the next. `holdings` is the server's grant rows (`{group, epoch, owner}`); a device without `hubs:manage-members` (`manager: false`) is served only the `admin` add and nothing is deleted for it |
/// | `judgeHeaderWrite` | `{chain, existing?, holdings, caller, manager, write: {source, tier?, from?, to?, via?}}` | `{headers, provisional}` — the write guard on one posted header (`POST /headers/rewrap`, #4035 item 9, [`header_work::WorkView::judge_write`]): a re-wrap (`from`→`to`), an add (no `from`), one through another header (`via`), or the discard of a provisional `admin` header (no `to`). `tier` is the stored tier as `judgeTiers` takes it, absent when none is stored. Answers the tier's headers to store (`null` when the compare-and-set misses) and what becomes of the provisional `admin` record (`keep`, `set` to `to`, or `clear`); refuses with `rewrap_not_a_reader` when the caller does not read the tier, and otherwise with `invalid_rewrap`, `reader_not_declared`, `stale_epoch`, `epoch_memberless`, `epoch_unheld`, `rotation_pending` or `thread_generation_current`. A signed generation's verified reader set is the only proof beyond `admin`: the unsigned generation 1 proves nothing |
/// | `threadSignerCurrent` | `{chain, record}` | `{current}` — `false` once the generation's signing device is removed, its signer holds no hub permission, or its signer is no longer a member of any group its signed reader set names: a generation that may have nothing new sealed to it |
/// | `threadRid` | `{hub, thread}` | `{rid}` |
/// | `rkeyId` | `{format, rkey}` | `{rkeyId}` |
/// | `threadAssignee` | `{chain, user}` | `{status}` — [`ThreadAssignee`] |
/// | `pendingRotationGroups` | `{chain}` | `{groups}` — every group whose current epoch a departed party can still hold, or that is memberless and has since gained a member, so no user's write may be sealed to it, whether or not anyone can rotate it (what a client's [`GroupKeyring::seal_tier`] refuses as `rotation_pending`) |
/// | `mockClientCall` | `{device, user, snapshot, request}` | `{answer, snapshot}` or `{error, code, snapshot}` — the desktop test build's IPC mock only |
pub fn server_call(op: &str, request: Value) -> Result<Value, CryptoError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Chain {
        chain: HubChainInput,
    }
    /// A chain and, optionally, the server's grant index, judged for the
    /// epochs it leaves unheld (#3729 rule 2).
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ChainIndexed {
        chain: HubChainInput,
        #[serde(default)]
        existing: Option<Vec<GrantIndex>>,
    }
    impl ChainIndexed {
        fn context(&self) -> Result<HubContext, CryptoError> {
            indexed_context(&self.chain, self.existing.as_deref())
        }
    }
    Ok(match op {
        "verifyGrant" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                grant: Grant,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            grants::verify_grant(&ctx, &r.grant)?;
            json!({"ok": true})
        }
        "verifyGrants" => {
            // One verification of the chain for a whole batch: what a grant
            // upload, and a rotation appended with its grants, check.
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                grants: Vec<Grant>,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            for g in &r.grants {
                grants::verify_grant(&ctx, g)?;
            }
            json!({"ok": true})
        }
        "verifyRotationGrants" => {
            // A `group_epoch` link is stored only with grants that leave its
            // epoch held (#3247): what the server's append enforces, so an
            // epoch nobody holds cannot be on the chain.
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                group: String,
                epoch: u64,
                grants: Vec<Grant>,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            if ctx.epoch(&r.group, r.epoch)?.seq != ctx.head().seq {
                return Err(rej(
                    "grant_wrong_link",
                    format!(
                        "epoch {} of group {} is not the link at the head",
                        r.epoch, r.group
                    ),
                ));
            }
            let mut granted = BTreeSet::new();
            for g in &r.grants {
                if g.group != r.group || u64::from(g.epoch) != r.epoch {
                    return Err(rej(
                        "grant_wrong_link",
                        "a grant appended with a link is of that link's group and epoch",
                    ));
                }
                grants::verify_grant(&ctx, g)?;
                granted.insert(g.rkey_id.clone());
            }
            require_epoch_holders(&ctx, &r.group, r.epoch, &granted)?;
            json!({"ok": true})
        }
        "currentEpochs" => {
            let r: ChainIndexed = parse(request, op)?;
            let ctx = r.context()?;
            json!({
                "head": ctx.head(),
                "groups": ctx.state().groups.iter().map(|g| json!({
                    "group": g.group, "kind": g.kind, "subject": g.subject,
                    "epoch": g.epoch, "format": g.format, "members": g.members,
                })).collect::<Vec<_>>(),
                // `pendingRotationGroups`' answer, from the same verification:
                // a write guard checks epochs and rotation-pending against one
                // view of the chain, and verifies it once.
                "pendingRotation": stale_epochs(&ctx).map(|(g, _)| g.group.clone()).collect::<Vec<_>>(),
                // The groups whose current epoch is memberless: a tier carries
                // no header for one (`epoch_memberless`).
                "memberless": ctx.state().groups.iter().filter(|g| ctx.verified.memberless(g)).map(|g| g.group.clone()).collect::<Vec<_>>(),
                // The groups whose subject has left the hub: the user group of
                // someone who holds no role, a revoked connector's group. No
                // one can sign their next epoch (`can_rotate`), so a header
                // naming one never falls below its current epoch, and nobody
                // current reads it (#4034 review F2a).
                "lapsed": ctx.state().groups.iter().filter(|g| !ctx.verified.can_rotate(g)).map(|g| g.group.clone()).collect::<Vec<_>>(),
                // The groups whose current epoch the grant index leaves unheld
                // (#3729 rule 2): no header may name one (`epoch_unheld`).
                "unheld": ctx.state().groups.iter().filter(|g| ctx.unheld(g)).map(|g| g.group.clone()).collect::<Vec<_>>(),
            })
        }
        "mintThreadGen1" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                thread: String,
                readers: Vec<GroupRef>,
                #[serde(default)]
                existing: Option<Vec<GrantIndex>>,
            }
            let r: R = parse(request, op)?;
            let ctx = indexed_context(&r.chain, r.existing.as_deref())?;
            let sealed_groups =
                group_recipients(&ctx, &r.readers, AdminMemberless::Refuse, |_| Ok(()))?;
            sealed_groups.require_reader(0)?;
            let recipients = sealed_groups.recipients;
            serde_json::to_value(thread_key::mint_generation_1(
                &ctx,
                &r.thread,
                CRYPTO_FORMAT_CURRENT,
                &recipients,
            )?)?
        }
        "threadSignerCurrent" => {
            // Whether a stored generation may still have something new sealed
            // to it: its signer's device is active, the signer holds a hub
            // permission, and it is a member of one of the generation's signed
            // reader groups now. A generation whose signer is not is stale
            // (#3247, #4035).
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                record: GenerationRecord,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            json!({"current": signer_current(&ctx, &r.record)?})
        }
        "verifyGeneration" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                generation: Generation,
                /// The thread's reader rule (`threadReadersFor`): the signed
                /// reader set must name exactly these groups (#4035).
                readers: Vec<GroupRef>,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            thread_key::verify_generation_for_write(&ctx, &r.generation, CRYPTO_FORMAT_CURRENT)?;
            let rule = r
                .readers
                .iter()
                .map(|g| g.resolve(&ctx).map(|st| st.group.clone()))
                .collect::<Result<Vec<_>, _>>()?;
            thread_key::check_rule_readers(&r.generation.record, &rule)?;
            json!({"ok": true})
        }
        "generationReaders" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                generations: Vec<Generation>,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            let results: Vec<Value> = r
                .generations
                .iter()
                .map(|g| {
                    match thread_key::signed_readers(
                        &ctx,
                        &g.record,
                        CRYPTO_FORMAT_CURRENT,
                        &g.sealed.headers,
                    ) {
                        Ok(readers) => json!({"verifiedWithoutSecret": true, "readers": readers}),
                        Err(e) => json!({"verifiedWithoutSecret": false, "readers": null, "code": e.code()}),
                    }
                })
                .collect();
            json!({"results": results})
        }
        "judgeTiers" => {
            // The re-wrap pass's whole verdict over a page of stored tiers
            // (#4035 item 9): the server writes what this returns and decides
            // no rule of its own ([`header_work`]).
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                #[serde(default)]
                existing: Option<Vec<GrantIndex>>,
                holdings: Vec<header_work::Holding>,
                caller: String,
                manager: bool,
                tiers: Vec<header_work::WorkTier>,
            }
            let r: R = parse(request, op)?;
            let ctx = indexed_context(&r.chain, r.existing.as_deref())?;
            let view = header_work::WorkView::new(&ctx, &r.caller, r.manager, &r.holdings);
            let verdicts = r
                .tiers
                .iter()
                .map(|t| view.judge(t))
                .collect::<Result<Vec<_>, _>>()?;
            json!({"verdicts": verdicts})
        }
        "judgeHeaderWrite" => {
            // The write guard on one posted header (#4035 item 9): the server
            // writes the headers this returns, and decides no rule of its own.
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                #[serde(default)]
                existing: Option<Vec<GrantIndex>>,
                holdings: Vec<header_work::Holding>,
                caller: String,
                manager: bool,
                write: header_work::HeaderWrite,
            }
            let r: R = parse(request, op)?;
            let ctx = indexed_context(&r.chain, r.existing.as_deref())?;
            let view = header_work::WorkView::new(&ctx, &r.caller, r.manager, &r.holdings);
            json!(view.judge_write(&r.write)?)
        }
        "threadRid" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                hub: String,
                thread: String,
            }
            let r: R = parse(request, op)?;
            json!({"rid": thread_key::thread_rid(&r.hub, &r.thread)?})
        }
        "rkeyId" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                format: u32,
                rkey: String,
            }
            let r: R = parse(request, op)?;
            json!({"rkeyId": grants::rkey_id(r.format, &r.rkey)?})
        }
        "threadAssignee" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct R {
                chain: HubChainInput,
                user: String,
            }
            let r: R = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            json!({"status": ThreadAssignee::of(&ctx, &r.user)})
        }
        "pendingRotationGroups" => {
            let r: Chain = parse(request, op)?;
            let ctx = HubContext::verify(&r.chain)?;
            json!({"groups": stale_epochs(&ctx).map(|(g, _)| g.group.clone()).collect::<Vec<_>>()})
        }
        "mockClientCall" => mock_client_call(request)?,
        other => {
            return Err(CryptoError::InvalidInput(format!(
                "unknown v2 server op {other}"
            )))
        }
    })
}

/// `sealFor` (§2.7 "Server-written headers"): seal server-written content — an
/// inbound message, a voicemail, a transcription — to the chain-signed current
/// epochs of `groups` and the current generation of `threads`. The server holds
/// no secret that opens the result.
///
/// The plaintext is its own byte argument, never a field of the JSON request:
/// it then never becomes a hex string on either side of the FFI (a JS string
/// cannot be wiped), and the crate reads it in place and seals it (#3247).
///
/// A `file` tier is refused (`file_key_not_host_sealable`): a file's content
/// key is drawn by the uploading device's crate, never chosen by the server.
pub fn server_seal_for(request: Value, plaintext: &[u8]) -> Result<SealedTier, CryptoError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct R {
        chain: HubChainInput,
        doc: DocRef,
        tier: Tier,
        #[serde(default)]
        groups: Vec<GroupRef>,
        #[serde(default)]
        threads: Vec<GenerationRecord>,
        /// A caller's message received through a carrier, filed on its thread.
        #[serde(default)]
        inbound: bool,
        /// The server's grant index (#3729 rule 2): nothing is sealed to an
        /// epoch it leaves unheld.
        #[serde(default)]
        existing: Option<Vec<GrantIndex>>,
    }
    let r: R = parse(request, "sealFor")?;
    refuse_file_tier(r.tier, "file_key_not_host_sealable", "sealFor")?;
    let ctx = indexed_context(&r.chain, r.existing.as_deref())?;
    if r.doc.hub != ctx.hub() {
        return Err(rej("wrong_hub", "the document names another hub"));
    }
    if r.inbound && r.tier != Tier::Message {
        return Err(rej(
            "tier_mismatch",
            "inbound content is a message of its thread",
        ));
    }
    // Server-written content: no write is stalled by a pending rotation, and
    // nothing is sealed to a memberless epoch. While `admin` is memberless
    // nothing is sealed at all, except a caller's inbound message: its carrier
    // has read it already (#3247 ruling), so it is sealed to the thread's
    // generation or the named groups that have members. A first message from a
    // new sender is still refused then — its thread's generation 1
    // (`mintThreadGen1`) is never minted without `admin` among its readers.
    // A message sealed this way carries no `admin` header. After the later
    // `first_member` rotation, the re-wrap pass (#3716) has a device that
    // reads the tier through another header (a current responder, or the
    // assignee) add one (`addReader`, `admin` only). Adding a responders
    // header to a tier sealed while that group was memberless waits for the
    // signed reader set (#4035).
    let admin_memberless = if r.inbound {
        AdminMemberless::SealToMembers
    } else {
        AdminMemberless::Refuse
    };
    let sealed_groups = group_recipients(&ctx, &r.groups, admin_memberless, |_| Ok(()))?;
    sealed_groups.require_reader(r.threads.len())?;
    let mut recipients = sealed_groups.recipients;
    for t in &r.threads {
        check_sealing_thread(&r.doc, t)?;
        recipients.push(thread_key::server_thread_recipient(
            &ctx,
            t,
            CRYPTO_FORMAT_CURRENT,
        )?);
    }
    sealed::seal_tier(
        CRYPTO_FORMAT_CURRENT,
        &r.doc,
        r.tier,
        plaintext,
        &recipients,
        ctx.head(),
    )
}

/// The verified context of `chain`, judged against the grant index
/// `existing` when one is given ([`unheld_epochs`]).
fn indexed_context(
    chain: &HubChainInput,
    existing: Option<&[GrantIndex]>,
) -> Result<HubContext, CryptoError> {
    let mut ctx = HubContext::verify(chain)?;
    if let Some(existing) = existing {
        let unheld = unheld_epochs(&ctx, existing)?;
        ctx.set_unheld(unheld);
    }
    Ok(ctx)
}

/// [`server_seal_for`] over a JSON request; the sealed tier as JSON text.
pub fn server_seal_for_json(request_json: &str, plaintext: &[u8]) -> Result<String, CryptoError> {
    let request: Value = serde_json::from_str(request_json)
        .map_err(|e| CryptoError::InvalidFormat(format!("sealFor request: {e}")))?;
    Ok(serde_json::to_string(&server_seal_for(
        request, plaintext,
    )?)?)
}

/// A vector's server step: `sealFor` carries its plaintext as `plaintextHex` in
/// the fixture, which this passes as [`server_seal_for`]'s byte argument; every
/// other op goes through [`server_call`].
#[cfg(test)]
pub(crate) fn server_step(op: &str, mut request: Value) -> Result<Value, CryptoError> {
    if op != "sealFor" {
        return server_call(op, request);
    }
    let hex_pt = request
        .as_object_mut()
        .and_then(|o| o.remove("plaintextHex"))
        .and_then(|v| v.as_str().map(str::to_string))
        .ok_or_else(|| CryptoError::InvalidFormat("sealFor step has no plaintextHex".into()))?;
    let pt = Zeroizing::new(bytes(&hex_pt)?);
    Ok(serde_json::to_value(server_seal_for(request, &pt)?)?)
}

/// [`server_call`] over a JSON request; the answer as JSON text.
pub fn server_call_json(request_json: &str) -> Result<String, CryptoError> {
    let (op, v) = split_op(request_json)?;
    Ok(serde_json::to_string(&server_call(&op, v)?)?)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::hub_chain::tests::{
        bundle_body, current_genesis_body, device, head_of, pk, user_chain, Builder, ADMIN_PERMS,
    };
    use crate::sigchain::{create_sigchain_link, sign_device_pop, SigchainLink, DEVICE_KEM_FORMAT};

    pub(crate) const HUB: &str = "0b7c5a1e-2d4f-4c8a-9e1b-3f6d2a7c9e0f";

    fn with_second_device(first: &DeviceSecrets, second: &DeviceSecrets) -> Vec<SigchainLink> {
        let mut chain = user_chain(first);
        let user = pk(first);
        let kem_pk = hex::encode(second.kem_pubkey());
        let payload = json!({
            "type": "device_add",
            "deviceId": "dev-2",
            "devicePubkey": pk(second),
            "deviceEncryptionPubkey": hex::encode(second.encryption_pubkey().to_bytes()),
            "encryptionPubkey": kem_pk,
            "format": DEVICE_KEM_FORMAT,
            "pop": sign_device_pop(second, &user, &kem_pk, DEVICE_KEM_FORMAT).unwrap(),
        });
        let prev = chain[0].entry_hash.clone();
        chain.push(
            create_sigchain_link(
                first,
                "l2",
                "dev",
                2,
                Some(prev),
                "2026-11-28T00:00:01Z",
                &payload.to_string(),
            )
            .unwrap(),
        );
        chain
    }

    pub(crate) struct World {
        b: Builder,
        users: Vec<Vec<SigchainLink>>,
    }

    impl World {
        fn input(&self) -> HubChainInput {
            HubChainInput {
                links: self.b.links.clone(),
                user_chains: self.users.clone(),
                hub_chains: vec![],
                anchor: None,
                hub_anchors: vec![],
            }
        }
    }

    pub(crate) fn purpose(subject: &str) -> GroupRef {
        GroupRef {
            group: None,
            kind: Some("purpose".into()),
            subject: Some(subject.into()),
        }
    }

    fn doc(id: &str) -> DocRef {
        DocRef {
            hub: HUB.into(),
            type_ref: "tags".into(),
            doc: id.into(),
            schema_version: 1,
            thread: None,
        }
    }

    /// #3247: a rotation's grants come with its link, so nothing the device
    /// does after the append can lose the epoch. The admin rotates, the link
    /// lands with its grants, and the admin's keyring is cleared (a lock, a
    /// crash, a kill) before any pending-grant job runs: a fresh keyring — the
    /// same device after unlock, the admin's second device, the volunteer —
    /// adopts the epoch from those grants and opens what was sealed to it. That
    /// holds for a group the signer is not a member of (no grant of its own can
    /// exist), and a rotation whose link never landed has grants no verifier
    /// accepts.
    #[test]
    fn a_rotation_survives_a_lock_right_after_its_link_lands() {
        let admin = device(1);
        let admin2 = device(2);
        let vol = device(3);
        let ca = with_second_device(&admin, &admin2);
        let cv = user_chain(&vol);
        let (a, v) = (pk(&admin), pk(&vol));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cv.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body(
                    "role-volunteer",
                    &["calls:answer", "conversations:claim-sms"],
                ),
            )
            .push(
                &admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": v, "bundle": "role-volunteer"}),
            );

        for (i, (subject, holders)) in [
            // The admin's own devices first, then the volunteer's.
            (
                "members",
                vec![(&admin, true), (&admin2, true), (&vol, true)],
            ),
            // The admin holds no claim permission: only the volunteer is a member.
            (
                "perm:conversations:claim-sms",
                vec![(&admin, false), (&vol, true)],
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let doc_id = format!("after-lock-{i}");
            let mut kr_a = Keyring::new();
            kr_a.load_hub(&w.input()).unwrap();
            let rotation = kr_a
                .rotate_group(
                    &admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None,
                )
                .unwrap();
            assert!(
                rotation.unreachable.is_empty(),
                "{:?}",
                rotation.unreachable
            );
            let owners: Vec<&str> = rotation
                .grants
                .iter()
                .map(|g| g.owner_user.as_str())
                .collect();
            let expected: Vec<&str> = holders
                .iter()
                .filter(|(_, m)| *m)
                .map(|(d, _)| {
                    if std::ptr::eq(*d, &vol) {
                        v.as_str()
                    } else {
                        a.as_str()
                    }
                })
                .collect();
            assert_eq!(
                owners, expected,
                "{subject}: own devices first, every member device granted"
            );

            // A lost race: another link takes the seq. The rotation's grants
            // name a head the chain never had, so no verifier stores them.
            let mut raced = Builder {
                hub: w.b.hub.clone(),
                links: w.b.links.clone(),
            };
            raced.push(
                &admin,
                head_of(&ca),
                bundle_body("role-raced", &["calls:answer"]),
            );
            let raced_ctx = HubContext::verify(&HubChainInput {
                links: raced.links.clone(),
                ..w.input()
            })
            .unwrap();
            assert!(rotation
                .grants
                .iter()
                .all(|g| grants::verify_grant(&raced_ctx, g).is_err()));

            // The link lands with its grants (the server stores both in one
            // transaction) — then the admin's keyring is cleared before any
            // other step: the lock right after the 201.
            w.b.links.push(rotation.link.clone());
            let ctx = HubContext::verify(&w.input()).unwrap();
            for g in &rotation.grants {
                grants::verify_grant(&ctx, g).unwrap();
            }
            kr_a.clear();
            assert!(kr_a.held_epochs(HUB).is_empty());

            // A member writes to the epoch nobody but the grants holds now.
            let member = holders.iter().find(|(_, m)| *m).map(|(d, _)| *d).unwrap();
            let mut writer = Keyring::new();
            writer.load_hub(&w.input()).unwrap();
            writer.adopt_grants(member, HUB, &rotation.grants).unwrap();
            let sealed = writer
                .seal_tier(
                    &doc(&doc_id),
                    Tier::Hub,
                    b"sealed after the lock",
                    &[purpose(subject)],
                    &[],
                )
                .unwrap();

            // The later pass: every member device re-adopts the epoch and
            // opens what was sealed to it.
            for (dev, member) in &holders {
                let mut kr = Keyring::new();
                kr.load_hub(&w.input()).unwrap();
                let (adopted, alerts) = kr.adopt_grants(dev, HUB, &rotation.grants).unwrap();
                assert!(alerts.is_empty(), "{subject}: {alerts:?}");
                assert_eq!(!adopted.is_empty(), *member, "{subject}");
                if *member {
                    assert_eq!(
                        &*kr.open_tier(2, &doc(&doc_id), Tier::Hub, &sealed.blob, &sealed.headers)
                            .unwrap(),
                        b"sealed after the lock"
                    );
                }
            }
        }
    }

    /// The stage 2 gate (#2974), in the crate: a removed member's devices read
    /// nothing written after the rotation; a remaining member's second device
    /// reads everything, old epochs included.
    #[test]
    fn removal_rotates_and_a_second_device_reads_every_epoch() {
        let admin = device(1);
        let admin2 = device(2);
        let vol = device(3);
        let ca = with_second_device(&admin, &admin2);
        let cv = user_chain(&vol);
        let (a, v) = (pk(&admin), pk(&vol));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cv.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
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

        // The admin creates `members`, adopts nothing yet, grants everyone.
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a.load_hub(&w.input()).unwrap();
        let (grants1, unreachable) = kr_a.pending_grants(&admin, &a, HUB, &[]).unwrap();
        assert!(unreachable.is_empty());
        // admin's two devices + the volunteer's one.
        assert_eq!(grants1.len(), 3);
        let ctx = HubContext::verify(&w.input()).unwrap();
        for g in &grants1 {
            grants::verify_grant(&ctx, g).unwrap();
        }
        // Written at epoch 1.
        let old = kr_a
            .seal_tier(
                &doc("t-old"),
                Tier::Hub,
                b"old tags",
                &[purpose("members")],
                &[],
            )
            .unwrap();

        // The volunteer adopts and reads.
        let mut kr_v = Keyring::new();
        kr_v.load_hub(&w.input()).unwrap();
        let (adopted, alerts) = kr_v.adopt_grants(&vol, HUB, &grants1).unwrap();
        assert_eq!(adopted.len(), 1);
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(
            &*kr_v
                .open_tier(2, &doc("t-old"), Tier::Hub, &old.blob, &old.headers)
                .unwrap(),
            b"old tags"
        );

        // Removal: the volunteer's role is revoked; `members` awaits rotation and
        // a sensitive write refuses the stale epoch.
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": v, "bundle": "role-volunteer"}),
        );
        kr_a.load_hub(&w.input()).unwrap();
        let pending = kr_a.rotation_pending(HUB).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].departed, vec![v.clone()]);
        assert_eq!(
            kr_a.seal_tier(&doc("t-new"), Tier::Hub, b"x", &[purpose("members")], &[])
                .unwrap_err()
                .code(),
            "rotation_pending"
        );
        let group = pending[0].group.clone();
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &GroupRef {
                    group: Some(group.clone()),
                    kind: None,
                    subject: None,
                },
                "removal",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a.load_hub(&w.input()).unwrap();
        assert!(kr_a.rotation_pending(HUB).unwrap().is_empty());
        let existing: Vec<GrantIndex> = grants1
            .iter()
            .map(|g| GrantIndex {
                group: g.group.clone(),
                epoch: g.epoch,
                rkey_id: g.rkey_id.clone(),
            })
            .collect();
        let (grants2, _) = kr_a.pending_grants(&admin, &a, HUB, &existing).unwrap();
        // Epoch 2 goes to the admin's two devices only.
        assert_eq!(grants2.len(), 2);
        assert!(grants2.iter().all(|g| g.epoch == 2 && g.owner_user == a));
        let new = kr_a
            .seal_tier(
                &doc("t-new"),
                Tier::Hub,
                b"new tags",
                &[purpose("members")],
                &[],
            )
            .unwrap();
        assert_eq!(new.headers[0].epoch, 2);

        // The removed volunteer cannot read the new write, and a grant of
        // epoch 2 forged to them fails check 2.
        kr_v.load_hub(&w.input()).unwrap();
        let all: Vec<Grant> = grants1.iter().chain(grants2.iter()).cloned().collect();
        kr_v.adopt_grants(&vol, HUB, &all).unwrap();
        assert_eq!(
            kr_v.open_tier(2, &doc("t-new"), Tier::Hub, &new.blob, &new.headers)
                .unwrap_err()
                .code(),
            "no_held_epoch"
        );
        let ctx = HubContext::verify(&w.input()).unwrap();
        let mut forged = grants2[0].clone();
        forged.owner_user = v.clone();
        forged.rkey_id = grants::rkey_id(2, &hex::encode(vol.kem_pubkey())).unwrap();
        assert_eq!(
            grants::verify_grant(&ctx, &forged).unwrap_err().code(),
            "grant_not_member"
        );

        // The admin's second device reads both epochs.
        let mut kr_a2 = Keyring::new();
        kr_a2.load_hub(&w.input()).unwrap();
        let (adopted, alerts) = kr_a2.adopt_grants(&admin2, HUB, &all).unwrap();
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(adopted.len(), 2);
        assert_eq!(
            &*kr_a2
                .open_tier(2, &doc("t-old"), Tier::Hub, &old.blob, &old.headers)
                .unwrap(),
            b"old tags"
        );
        assert_eq!(
            &*kr_a2
                .open_tier(2, &doc("t-new"), Tier::Hub, &new.blob, &new.headers)
                .unwrap(),
            b"new tags"
        );
    }

    /// Check 4: a server that wraps a key of its own choosing to a member's
    /// device, signed as if by a legitimate admin, is refused by name.
    #[test]
    fn a_server_substituted_epoch_key_is_refused_by_check_4() {
        let admin = device(1);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a));
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let link = kr
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("admin"),
                "create",
                None,
            )
            .unwrap()
            .link;
        let group = link.body["group"].as_str().unwrap().to_string();
        w.b.links.push(link);
        kr.load_hub(&w.input()).unwrap();
        let ctx = HubContext::verify(&w.input()).unwrap();
        // Seal a substituted secret: bypass seal_grant's own refusal by sealing
        // the honest secret, then swap the ciphertext for one over another key.
        let (grants, _) = kr.pending_grants(&admin, &a, HUB, &[]).unwrap();
        let honest = grants[0].clone();
        assert!(grants::open_grant(&ctx, &honest, &admin.kem_seed).is_ok());
        let substituted = [42u8; 32];
        assert_eq!(
            grants::seal_grant(
                &ctx,
                &a,
                &admin.signing_key(),
                &group,
                1,
                &substituted,
                &GrantRecipient {
                    rkind: 1,
                    rkey: hex::encode(admin.kem_pubkey()),
                    owner_user: a.clone(),
                    puk_generation: 0,
                }
            )
            .unwrap_err()
            .code(),
            "grant_pk_mismatch"
        );
        let forged = crate::rng::with_os_rng(|rng| {
            Ok(crate::grants::tests_support::forge(
                &ctx,
                &honest,
                &admin,
                &substituted,
                rng,
            ))
        })
        .unwrap();
        assert_eq!(
            grants::open_grant(&ctx, &forged, &admin.kem_seed)
                .unwrap_err()
                .code(),
            "decryption_failed"
        );
        // Adoption reports both refusals as alerts; neither is silently skipped (A2).
        let mut unknown = honest.clone();
        unknown.format = 99;
        let (adopted, alerts) = kr.adopt_grants(&admin, HUB, &[forged, unknown]).unwrap();
        assert!(adopted.is_empty());
        assert_eq!(
            alerts.iter().map(|a| a.code.as_str()).collect::<Vec<_>>(),
            ["decryption_failed", "unknown_format"]
        );
    }

    /// Thread keys: server-minted generation 1, the first client's generation
    /// 2, a claim's generation 3, and the refusals.
    #[test]
    fn thread_generations_and_refusals() {
        let admin = device(1);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(&admin, head_of(&ca), {
                let mut perms = [ADMIN_PERMS, &["conversations:claim-sms"]].concat();
                perms.sort_unstable();
                bundle_body("role-hub-admin", &perms)
            });
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        for subject in ["admin", "perm:conversations:claim-sms"] {
            let link = kr
                .rotate_group(
                    &admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            w.b.links.push(link);
            kr.load_hub(&w.input()).unwrap();
        }
        let (grants, _) = kr.pending_grants(&admin, &a, HUB, &[]).unwrap();
        assert_eq!(grants.len(), 2);
        // The server mints generation 1 and seals an inbound message to it.
        let thread = "conv-1";
        let readers = json!([{"kind": "purpose", "subject": "perm:conversations:claim-sms"}, {"kind": "purpose", "subject": "admin"}]);
        let g1: Value = server_call(
            "mintThreadGen1",
            json!({"chain": w.input(), "thread": thread, "readers": readers}),
        )
        .unwrap();
        assert!(g1.get("secret").is_none() && g1.get("sk").is_none());
        let rec1: GenerationRecord = serde_json::from_value(g1["record"].clone()).unwrap();
        assert!(rec1.signer.is_none());
        let inbound: SealedTier = serde_json::from_value(
            server_step(
                "sealFor",
                json!({
                    "chain": w.input(),
                    "doc": {"hub": HUB, "typeRef": "message", "doc": "msg-1", "schemaVersion": 1, "thread": thread},
                    "tier": "message", "plaintextHex": hex::encode(b"hello"), "threads": [rec1],
                }),
            )
            .unwrap(),
        )
        .unwrap();
        // A client refuses to seal to generation 1.
        let mdoc = DocRef {
            hub: HUB.into(),
            type_ref: "message".into(),
            doc: "msg-2".into(),
            schema_version: 1,
            thread: Some("conv-1".into()),
        };
        assert_eq!(
            kr.seal_tier(
                &mdoc,
                Tier::Message,
                b"reply",
                &[],
                std::slice::from_ref(&rec1)
            )
            .unwrap_err()
            .code(),
            "thread_unsigned_seal"
        );
        // The client adopts generation 1 (via its group grant) and reads inbound.
        let gen1 = Generation {
            record: rec1.clone(),
            sealed: serde_json::from_value(g1["sealed"].clone()).unwrap(),
        };
        assert_eq!(kr.adopt_thread(HUB, &gen1).unwrap(), 1);
        let idoc = DocRef {
            hub: HUB.into(),
            type_ref: "message".into(),
            doc: "msg-1".into(),
            schema_version: 1,
            thread: Some("conv-1".into()),
        };
        assert_eq!(
            &*kr.open_tier(2, &idoc, Tier::Message, &inbound.blob, &inbound.headers)
                .unwrap(),
            b"hello"
        );
        // First open mints generation 2; a client seal to it works.
        let gen2 = kr
            .mint_thread(
                &admin,
                &a,
                HUB,
                thread,
                2,
                &[purpose("perm:conversations:claim-sms"), purpose("admin")],
            )
            .unwrap();
        thread_key::check_follows(&gen2.record, 1).unwrap();
        let reply = kr
            .seal_tier(
                &mdoc,
                Tier::Message,
                b"reply",
                &[],
                std::slice::from_ref(&gen2.record),
            )
            .unwrap();
        assert_eq!(
            &*kr.open_tier(2, &mdoc, Tier::Message, &reply.blob, &reply.headers)
                .unwrap(),
            b"reply"
        );
        let mut future = reply.headers.clone();
        future[0].head.seq += 1;
        assert_eq!(
            kr.open_tier(2, &mdoc, Tier::Message, &reply.blob, &future)
                .unwrap_err()
                .code(),
            "head_ahead"
        );
        // A generation's secret is re-wrapped like any tier (#3716): to each of
        // its groups' current epochs, the generation and its key unchanged.
        let gdoc = thread_key::generation_doc(HUB, &gen2.record);
        for h in &gen2.sealed.headers {
            let own = GroupRef {
                group: Some(h.rid.clone()),
                kind: None,
                subject: None,
            };
            let moved = kr
                .rewrap(2, &gdoc, Tier::ThreadKey, h, &own, None, None)
                .unwrap();
            assert_eq!((&moved.rid, moved.hk), (&h.rid, h.hk));
            // In place: adoption checks the generation's whole reader set (#4033).
            let mut regen = gen2.clone();
            for x in regen.sealed.headers.iter_mut().filter(|x| x.rid == h.rid) {
                *x = moved.clone();
            }
            assert_eq!(kr.adopt_thread(HUB, &regen).unwrap(), 2);
        }
        // An unsigned generation after 1, and a tampered signature, are refused.
        let ctx = HubContext::verify(&w.input()).unwrap();
        let mut unsigned = gen2.record.clone();
        unsigned.signer = None;
        unsigned.signer_user = None;
        unsigned.sig = None;
        assert_eq!(
            thread_key::verify_record(&ctx, &unsigned, 2)
                .unwrap_err()
                .code(),
            "thread_unsigned_generation"
        );
        let mut bad = gen2.record.clone();
        bad.gen = 3;
        assert_eq!(
            thread_key::verify_record(&ctx, &bad, 2).unwrap_err().code(),
            "thread_bad_signature"
        );
        assert_eq!(
            thread_key::check_follows(&bad, 1).unwrap_err().code(),
            "thread_generation_gap"
        );
        let mut wrong_format = gen2.record.clone();
        wrong_format.format = 1;
        assert_eq!(
            thread_key::verify_record(&ctx, &wrong_format, 2)
                .unwrap_err()
                .code(),
            "format_mismatch"
        );
    }

    /// `chain` with `removed` taken out by its first device (`device_remove`).
    fn without_device(
        chain: &[SigchainLink],
        first: &DeviceSecrets,
        removed: &DeviceSecrets,
    ) -> Vec<SigchainLink> {
        let mut chain = chain.to_vec();
        let last = chain.last().unwrap();
        let (seq, prev) = (last.seq + 1, last.entry_hash.clone());
        let payload =
            json!({"type": "device_remove", "deviceId": "dev-2", "devicePubkey": pk(removed)});
        chain.push(
            create_sigchain_link(
                first,
                &format!("l{seq}"),
                "dev",
                seq,
                Some(prev),
                &format!("2026-11-28T00:00:{seq:02}Z"),
                &payload.to_string(),
            )
            .unwrap(),
        );
        chain
    }

    pub(crate) const SMS: &str = "perm:conversations:claim-sms";

    /// A hub with an admin (one device) and a responder `r` whose chain is
    /// `cr`; `admin` and the sms responders exist and every device holds its
    /// grants. Returns the world and the two keyrings.
    pub(crate) fn responder_world(
        admin: &DeviceSecrets,
        resp: &DeviceSecrets,
        cr: &[SigchainLink],
        responder_devices: &[&DeviceSecrets],
    ) -> (World, Keyring, Keyring) {
        let ca = user_chain(admin);
        let (a, r) = (pk(admin), pk(resp));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cr.to_vec()],
        };
        let mut perms = [ADMIN_PERMS, &["conversations:claim-sms"]].concat();
        perms.sort_unstable();
        w.b.push(admin, head_of(&ca), current_genesis_body(&a))
            .push(admin, head_of(&ca), bundle_body("role-hub-admin", &perms))
            .push(
                admin,
                head_of(&ca),
                bundle_body("role-responder", &["conversations:claim-sms"]),
            )
            .push(
                admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": r, "bundle": "role-responder"}),
            );
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        for subject in ["admin", SMS] {
            let link = kr_a
                .rotate_group(
                    admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            w.b.links.push(link);
            kr_a.load_hub(&w.input()).unwrap();
        }
        let (grants, unreachable) = kr_a.pending_grants(admin, &a, HUB, &[]).unwrap();
        assert!(unreachable.is_empty(), "{unreachable:?}");
        let mut kr_r = Keyring::new();
        kr_r.load_hub(&w.input()).unwrap();
        for d in responder_devices {
            let (adopted, alerts) = kr_r.adopt_grants(d, HUB, &grants).unwrap();
            assert!(alerts.is_empty() && !adopted.is_empty(), "{alerts:?}");
        }
        (w, kr_a, kr_r)
    }

    fn message_doc(id: &str) -> DocRef {
        message_doc_in("conv-1", id)
    }

    fn message_doc_in(thread: &str, id: &str) -> DocRef {
        DocRef {
            hub: HUB.into(),
            type_ref: "message".into(),
            doc: id.into(),
            schema_version: 1,
            thread: Some(thread.into()),
        }
    }

    /// #4035: a generation signs its reader set, and a reader takes who reads
    /// it from that set, never from the headers the server serves. A header to
    /// a group the set does not name is refused on adoption and by the
    /// server's store (`thread_readers_mismatch`); a header the server
    /// withholds is not (it costs availability, never secrecy); a reader set
    /// altered after signing breaks the signature; and the server stores only
    /// a set that is exactly the thread rule's groups.
    #[test]
    fn a_header_outside_the_signed_reader_set_is_refused() {
        let (admin, resp) = (device(1), device(3));
        let r = pk(&resp);
        let cr = user_chain(&resp);
        let (mut w, mut kr_a, mut kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        let readers = [purpose(SMS), purpose("admin")];
        let rule = json!([purpose(SMS), purpose("admin")]);
        let honest = kr_r
            .mint_thread(&resp, &r, HUB, "conv-1", 2, &readers)
            .unwrap();
        let ctx = HubContext::verify(&w.input()).unwrap();
        let (sms, admins) = (
            ctx.group_for("purpose", SMS).unwrap().group.clone(),
            ctx.group_for("purpose", "admin").unwrap().group.clone(),
        );
        assert_eq!(
            honest.record.readers.as_deref(),
            Some(thread_key::canonical_readers([sms.as_str(), admins.as_str()]).as_slice()),
            "the minter signs the rule's groups, sorted"
        );

        // A third group's header — the admin's own user group, a shape a
        // claimed thread has — added by the server to the responders'
        // generation.
        let a = pk(&admin);
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&w.users[0]),
                HUB,
                &GroupRef {
                    group: None,
                    kind: Some("user".into()),
                    subject: Some(a.clone()),
                },
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a.load_hub(&w.input()).unwrap();
        let ctx = HubContext::verify(&w.input()).unwrap();
        let user_a = ctx.group_for("user", &a).unwrap().group.clone();
        let extra = sealed::seal_tier(
            2,
            &thread_key::generation_doc(HUB, &honest.record),
            Tier::ThreadKey,
            &[7; 32],
            &[ctx.current_recipient(&user_a).unwrap()],
            ctx.head(),
        )
        .unwrap();
        let mut widened = honest.clone();
        widened.sealed.headers.extend(extra.headers);
        assert_eq!(
            kr_a.adopt_thread(HUB, &widened).unwrap_err().code(),
            "thread_readers_mismatch"
        );
        assert_eq!(
            server_call(
                "verifyGeneration",
                json!({"chain": w.input(), "generation": widened, "readers": rule}),
            )
            .unwrap_err()
            .code(),
            "thread_readers_mismatch"
        );

        // A header the server withholds leaves the signed set intact: the
        // admin still adopts through its own header.
        let mut withheld = honest.clone();
        withheld.sealed.headers.retain(|h| h.rid == admins);
        assert_eq!(kr_a.adopt_thread(HUB, &withheld).unwrap(), 2);

        // The reader set is signed: swapping it after signing — even for the
        // claimed-thread shape — is a bad signature, not a different set.
        let mut swapped = honest.clone();
        swapped.record.readers = Some(thread_key::canonical_readers([
            user_a.as_str(),
            admins.as_str(),
        ]));
        assert_eq!(
            kr_a.adopt_thread(HUB, &swapped).unwrap_err().code(),
            "thread_bad_signature"
        );
        let mut dropped = honest.clone();
        dropped.record.readers = None;
        assert_eq!(
            kr_a.adopt_thread(HUB, &dropped).unwrap_err().code(),
            "thread_bad_signature"
        );

        // One encoding per set: unsorted, duplicated, upper-case or empty is
        // malformed, whoever signed it.
        let ordered = honest.record.readers.clone().unwrap();
        for bad in [
            vec![ordered[1].clone(), ordered[0].clone()],
            vec![ordered[0].clone(), ordered[0].clone()],
            vec![ordered[0].to_uppercase(), ordered[1].clone()],
            vec![],
        ] {
            let mut rec = honest.record.clone();
            rec.readers = Some(bad.clone());
            rec.sig = Some(hex::encode([0u8; 64]));
            let g = Generation {
                record: rec,
                sealed: honest.sealed.clone(),
            };
            assert_eq!(
                kr_a.adopt_thread(HUB, &g).unwrap_err().code(),
                "invalid_format",
                "{bad:?}"
            );
        }

        // The server stores only the rule's set: a responders generation
        // uploaded for a thread whose rule names the claimant is refused.
        let claim_rule = json!([{"kind": "user", "subject": a}, purpose("admin")]);
        assert_eq!(
            server_call(
                "verifyGeneration",
                json!({"chain": w.input(), "generation": honest, "readers": claim_rule}),
            )
            .unwrap_err()
            .code(),
            "thread_readers_mismatch"
        );
        server_call(
            "verifyGeneration",
            json!({"chain": w.input(), "generation": honest, "readers": rule}),
        )
        .unwrap();
    }

    /// #4035: the signer is judged against the CURRENT chain as well as the
    /// head it pins. A generation pinned to a head where its signer read the
    /// thread — minted then, or signed after the signer left and backdated to
    /// it — whose signer is no longer a member of any of its signed groups is
    /// refused at every seal and store (`thread_signer_revoked`, and
    /// `thread_mint_not_reader` for an upload): nothing new reaches a key the
    /// signer holds. Its history stays adoptable, so admins keep reading what
    /// was written while the signer was a reader.
    #[test]
    fn a_generation_whose_signer_left_its_readers_is_sealed_to_by_nobody() {
        let (admin, resp) = (device(1), device(3));
        let r = pk(&resp);
        let cr = user_chain(&resp);
        let ca = user_chain(&admin);
        let (mut w, mut kr_a, mut kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        // The responder also answers calls, so after losing the responders'
        // permission they still hold a hub permission: only the reader-set
        // membership question refuses them.
        w.b.push(
            &admin,
            head_of(&ca),
            bundle_body("role-caller", &["calls:answer"]),
        )
        .push(
            &admin,
            head_of(&ca),
            json!({"type": "role_grant", "user": r, "bundle": "role-caller"}),
        );
        kr_r.load_hub(&w.input()).unwrap();
        kr_a.load_hub(&w.input()).unwrap();
        let readers = [purpose(SMS), purpose("admin")];
        let rule = json!([purpose(SMS), purpose("admin")]);
        let while_reader = kr_r
            .mint_thread(&resp, &r, HUB, "conv-1", 2, &readers)
            .unwrap();
        let pinned = HubContext::verify(&w.input()).unwrap().head().clone();

        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        let now = HubContext::verify(&w.input()).unwrap();
        assert!(now.verified.holds_permissions(&r));
        kr_r.load_hub(&w.input()).unwrap();
        kr_a.load_hub(&w.input()).unwrap();
        // Signed after the revocation, pinning the head where they still read.
        let backdated = Generation {
            record: thread_key::sign_record(
                HUB,
                &GenerationRecord {
                    gen: 3,
                    ..while_reader.record.clone()
                },
                &resp.signing_key(),
                &r,
                &pinned,
                &head_of(&cr),
            ),
            sealed: while_reader.sealed.clone(),
        };
        for g in [&while_reader, &backdated] {
            thread_key::verify_record(&now, &g.record, 2).unwrap();
            thread_key::check_signer_reads(&now, g).unwrap();
            assert_eq!(
                thread_key::check_signer_current(&now, &g.record)
                    .unwrap_err()
                    .code(),
                "thread_signer_revoked"
            );
            assert_eq!(
                server_call(
                    "threadSignerCurrent",
                    json!({"chain": w.input(), "record": g.record}),
                )
                .unwrap(),
                json!({"current": false})
            );
            assert_eq!(
                server_call(
                    "verifyGeneration",
                    json!({"chain": w.input(), "generation": g, "readers": rule}),
                )
                .unwrap_err()
                .code(),
                "thread_mint_not_reader"
            );
            assert_eq!(
                server_step(
                    "sealFor",
                    json!({
                        "chain": w.input(),
                        "doc": {"hub": HUB, "typeRef": "message", "doc": "msg-9", "schemaVersion": 1, "thread": "conv-1"},
                        "tier": "message", "plaintextHex": "00", "threads": [g.record],
                    }),
                )
                .unwrap_err()
                .code(),
                "thread_signer_revoked"
            );
        }
        // The minter's own seal is refused by the same rule.
        assert_eq!(
            kr_r.seal_tier(
                &message_doc("m-2"),
                Tier::Message,
                b"new",
                &[],
                std::slice::from_ref(&while_reader.record),
            )
            .unwrap_err()
            .code(),
            "thread_signer_revoked"
        );
        // History: the admin adopts what was signed while the signer read it.
        assert_eq!(kr_a.adopt_thread(HUB, &while_reader).unwrap(), 2);
    }

    /// A permission to list conversations is not membership in their reader
    /// groups. The minter and the server's generation verifier both refuse it.
    #[test]
    fn a_read_all_only_non_reader_cannot_mint_or_upload_a_thread_generation() {
        let (admin, resp, reader) = (device(1), device(3), device(5));
        let r = pk(&reader);
        let cr = user_chain(&resp);
        let cx = user_chain(&reader);
        let ca = user_chain(&admin);
        let (mut w, _kr_a, _kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        w.users.push(cx.clone());
        w.b.push(
            &admin,
            head_of(&ca),
            bundle_body("role-read-all", &["conversations:read-all"]),
        )
        .push(
            &admin,
            head_of(&ca),
            json!({"type": "role_grant", "user": r, "bundle": "role-responder"}),
        )
        .push(
            &admin,
            head_of(&ca),
            json!({"type": "role_grant", "user": r, "bundle": "role-read-all"}),
        );
        let mut kr_x = Keyring::new();
        kr_x.load_hub(&w.input()).unwrap();
        let readers = [purpose(SMS), purpose("admin")];
        let while_responder = kr_x
            .mint_thread(&reader, &r, HUB, "conv-1", 2, &readers)
            .unwrap();

        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        kr_x.load_hub(&w.input()).unwrap();
        assert_eq!(
            kr_x.mint_thread(&reader, &r, HUB, "conv-1", 3, &readers)
                .unwrap_err()
                .code(),
            "thread_mint_not_reader"
        );
        assert_eq!(
            server_call(
                "verifyGeneration",
                json!({"chain": w.input(), "generation": while_responder, "readers": [purpose(SMS), purpose("admin")]}),
            )
            .unwrap_err()
            .code(),
            "thread_mint_not_reader"
        );
    }

    /// `currentEpochs`' `lapsed`: a member's own user group is not lapsed while
    /// they hold a role, and is once it is revoked — nobody can sign its next
    /// epoch, so a header naming it never goes stale, and the server's re-wrap
    /// pass reports it as pending rather than leaving it silent (#4034 review
    /// F2a). Purpose groups never lapse.
    #[test]
    fn current_epochs_names_the_lapsed_user_group_of_a_departed_member() {
        let (admin, resp) = (device(1), device(3));
        let r = pk(&resp);
        let cr = user_chain(&resp);
        let ca = user_chain(&admin);
        let (mut w, _kr_a, _kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        let mut kr_r = Keyring::new();
        kr_r.load_hub(&w.input()).unwrap();
        let own = GroupRef {
            group: None,
            kind: Some("user".into()),
            subject: Some(r.clone()),
        };
        let link = kr_r
            .rotate_group(&resp, &r, &head_of(&cr), HUB, &own, "create", None)
            .unwrap()
            .link;
        w.b.links.push(link);
        let epochs = |w: &World| server_call("currentEpochs", json!({"chain": w.input()})).unwrap();
        let before = epochs(&w);
        let user_group = before["groups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["kind"] == "user" && g["subject"] == r.as_str())
            .unwrap()["group"]
            .clone();
        assert_eq!(before["lapsed"], json!([]));

        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        assert_eq!(epochs(&w)["lapsed"], json!([user_group]));

        // The re-wrap pass's reverted deletion (#4035 item 6, crypto review of
        // #4089): each header stays and is counted where it stands — the lapsed
        // user group's in `lapsed`, any other in `waiting`, never both in one.
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let ctx = kr.ctx(HUB).unwrap();
        let user_group = user_group.as_str().unwrap();
        let other = ctx
            .state()
            .groups
            .iter()
            .find(|g| g.group != user_group)
            .unwrap()
            .group
            .clone();
        let header = |rid: &str| Header {
            tier: Tier::ThreadKey as u8,
            hk: HeaderKind::Group as u8,
            rid: rid.to_string(),
            epoch: 0,
            head: crate::hub_chain::ChainHead {
                seq: 0,
                hash: String::new(),
            },
            enc: String::new(),
            ct: String::new(),
        };
        let headers = [header(user_group), header(&other), header(&other)];
        let view = header_work::WorkView::new(ctx, &r, true, &[]);
        assert_eq!(view.reverted_counts(&headers, &[0, 1]), (1, 1));
        assert_eq!(view.reverted_counts(&headers, &[0]), (0, 1));
        assert_eq!(view.reverted_counts(&headers, &[1, 2]), (2, 0));
    }

    /// A post-removal user-group epoch pins the removal into the hub chain.
    /// Older purpose-group epochs become pending; the device rotations exclude
    /// the removed device while its surviving device retains old history.
    #[test]
    fn device_revocation_rotates_every_old_reader_epoch() {
        let (admin, r1, r2) = (device(1), device(3), device(4));
        let r = pk(&r1);
        let cr = with_second_device(&r1, &r2);
        let (mut w, mut kr_a, mut kr_r2) = responder_world(&admin, &r1, &cr, &[&r2]);
        let readers = [purpose(SMS), purpose("admin")];
        let (grants, _) = kr_a.pending_grants(&admin, &pk(&admin), HUB, &[]).unwrap();
        let mut kr_r1 = Keyring::new();
        kr_r1.load_hub(&w.input()).unwrap();
        kr_r1.adopt_grants(&r1, HUB, &grants).unwrap();

        let own = kr_r1
            .rotate_group(
                &r1,
                &r,
                &head_of(&cr),
                HUB,
                &GroupRef {
                    group: None,
                    kind: Some("user".into()),
                    subject: Some(r.clone()),
                },
                "create",
                None,
            )
            .unwrap();
        w.b.links.push(own.link);
        kr_r1.load_hub(&w.input()).unwrap();
        kr_r2.load_hub(&w.input()).unwrap();
        let gen2 = kr_r2
            .mint_thread(&r2, &r, HUB, "conv-1", 2, &readers)
            .unwrap();
        let history = kr_r2
            .seal_tier(
                &message_doc("history"),
                Tier::Message,
                b"history",
                &[],
                std::slice::from_ref(&gen2.record),
            )
            .unwrap();

        let cr3 = without_device(&cr, &r1, &r2);
        w.users[1] = cr3.clone();
        kr_r1.load_hub(&w.input()).unwrap();
        let local = call(&mut kr_r1, &r1, &r, "rotationPending", json!({"hub": HUB})).unwrap();
        assert!(local["pending"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| { p["kind"] == "user" && p["subject"] == r && p["device"] == true }));
        let acknowledged = kr_r1
            .rotate_group(
                &r1,
                &r,
                &head_of(&cr3),
                HUB,
                &GroupRef {
                    group: None,
                    kind: Some("user".into()),
                    subject: Some(r.clone()),
                },
                "device",
                None,
            )
            .unwrap();
        w.b.links.push(acknowledged.link);
        kr_a.load_hub(&w.input()).unwrap();
        kr_r1.load_hub(&w.input()).unwrap();
        let pending = kr_a.rotation_pending(HUB).unwrap();
        assert!(pending.iter().any(|p| p.subject == SMS && p.device));
        let sms = pending.into_iter().find(|p| p.subject == SMS).unwrap();
        let rotated = kr_a
            .rotate_group(
                &admin,
                &pk(&admin),
                &head_of(&user_chain(&admin)),
                HUB,
                &by_id(&sms.group),
                "device",
                None,
            )
            .unwrap();
        w.b.links.push(rotated.link);
        for kr in [&mut kr_a, &mut kr_r1, &mut kr_r2] {
            kr.load_hub(&w.input()).unwrap();
        }
        kr_r1.adopt_grants(&r1, HUB, &rotated.grants).unwrap();
        let gen3 = kr_r1
            .mint_thread(&r1, &r, HUB, "conv-1", 3, &readers)
            .unwrap();
        let after = kr_r1
            .seal_tier(
                &message_doc("after"),
                Tier::Message,
                b"after",
                &[],
                std::slice::from_ref(&gen3.record),
            )
            .unwrap();
        kr_r2.adopt_thread(HUB, &gen2).unwrap();
        assert_eq!(
            &*kr_r2
                .open_tier(
                    2,
                    &message_doc("history"),
                    Tier::Message,
                    &history.blob,
                    &history.headers
                )
                .unwrap(),
            b"history"
        );
        assert_eq!(
            kr_r2
                .open_tier(
                    2,
                    &message_doc("after"),
                    Tier::Message,
                    &after.blob,
                    &after.headers
                )
                .unwrap_err()
                .code(),
            "no_held_epoch"
        );
        kr_r1.adopt_thread(HUB, &gen3).unwrap();
        assert_eq!(
            &*kr_r1
                .open_tier(
                    2,
                    &message_doc("after"),
                    Tier::Message,
                    &after.blob,
                    &after.headers
                )
                .unwrap(),
            b"after"
        );
        let later = kr_r1
            .rotate_group(
                &r1,
                &r,
                &head_of(&cr3),
                HUB,
                &GroupRef {
                    group: None,
                    kind: Some("user".into()),
                    subject: Some(r.clone()),
                },
                "restore",
                None,
            )
            .unwrap();
        w.b.links.push(later.link);
        kr_a.load_hub(&w.input()).unwrap();
        assert!(kr_a
            .rotation_pending(HUB)
            .unwrap()
            .iter()
            .all(|p| p.subject != SMS));
    }

    /// A generation is judged at the point it was signed: removing its
    /// signer's DEVICE afterwards leaves an admin able to adopt the thread and
    /// read its history, while nothing new is sealed to it.
    #[test]
    fn removing_a_generations_signer_device_keeps_its_history_readable() {
        let (admin, r1, r2) = (device(1), device(3), device(4));
        let r = pk(&r1);
        let cr = with_second_device(&r1, &r2);
        let (mut w, mut kr_a, mut kr_r) = responder_world(&admin, &r1, &cr, &[&r2]);
        let gen2 = kr_r
            .mint_thread(&r2, &r, HUB, "conv-1", 2, &[purpose(SMS), purpose("admin")])
            .unwrap();
        let msg = kr_r
            .seal_tier(
                &message_doc("m-1"),
                Tier::Message,
                b"history",
                &[],
                std::slice::from_ref(&gen2.record),
            )
            .unwrap();

        // The responder removes the device that signed generation 2.
        w.users[1] = without_device(&cr, &r1, &r2);
        kr_a.load_hub(&w.input()).unwrap();
        assert_eq!(kr_a.adopt_thread(HUB, &gen2).unwrap(), 2);
        assert_eq!(
            &*kr_a
                .open_tier(
                    2,
                    &message_doc("m-1"),
                    Tier::Message,
                    &msg.blob,
                    &msg.headers
                )
                .unwrap(),
            b"history"
        );
    }

    /// Removing a generation's signer USER (their role revoked) after they
    /// signed it leaves its history readable to an admin.
    #[test]
    fn revoking_a_generations_signer_user_keeps_its_history_readable() {
        let (admin, resp) = (device(1), device(3));
        let r = pk(&resp);
        let cr = user_chain(&resp);
        let (mut w, mut kr_a, mut kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        let gen2 = kr_r
            .mint_thread(
                &resp,
                &r,
                HUB,
                "conv-1",
                2,
                &[purpose(SMS), purpose("admin")],
            )
            .unwrap();
        let msg = kr_r
            .seal_tier(
                &message_doc("m-1"),
                Tier::Message,
                b"history",
                &[],
                std::slice::from_ref(&gen2.record),
            )
            .unwrap();

        // The admin revokes the responder.
        let ca = user_chain(&admin);
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        kr_a.load_hub(&w.input()).unwrap();
        assert_eq!(kr_a.adopt_thread(HUB, &gen2).unwrap(), 2);
        assert_eq!(
            &*kr_a
                .open_tier(
                    2,
                    &message_doc("m-1"),
                    Tier::Message,
                    &msg.blob,
                    &msg.headers
                )
                .unwrap(),
            b"history"
        );
    }

    /// A generation whose signer has left takes nothing new — and the client
    /// and the server read that from one crate rule, so neither treats it as
    /// fresh (#3247): removing the signing DEVICE, or revoking the signer's
    /// ROLE, turns `threadSignerCurrent` false on both sides, and a seal to it
    /// is refused, while its history stays readable (the tests above).
    #[test]
    fn a_generation_whose_signer_left_is_not_current_on_client_or_server() {
        let (admin, r1, r2) = (device(1), device(3), device(4));
        let r = pk(&r1);
        let cr = with_second_device(&r1, &r2);
        let readers = [purpose(SMS), purpose("admin")];

        // The signing device is removed.
        let (mut w, _, mut kr_r) = responder_world(&admin, &r1, &cr, &[&r1, &r2]);
        let gen2 = kr_r
            .mint_thread(&r2, &r, HUB, "conv-1", 2, &readers)
            .unwrap();
        let current = |kr: &Keyring, w: &World| {
            let client = kr.thread_signer_current(HUB, &gen2.record).unwrap();
            let server = server_call(
                "threadSignerCurrent",
                json!({"chain": w.input(), "record": gen2.record}),
            )
            .unwrap()["current"]
                .as_bool()
                .unwrap();
            assert_eq!(client, server, "client and server disagree");
            client
        };
        assert!(current(&kr_r, &w));
        w.users[1] = without_device(&cr, &r1, &r2);
        kr_r.load_hub(&w.input()).unwrap();
        assert!(!current(&kr_r, &w));
        let seal = |kr: &Keyring| {
            kr.seal_tier(
                &message_doc("m-1"),
                Tier::Message,
                b"x",
                &[],
                std::slice::from_ref(&gen2.record),
            )
            .unwrap_err()
            .code()
        };
        assert_eq!(seal(&kr_r), "thread_signer_revoked");
        // The client op answers the same verdict.
        assert_eq!(
            call(
                &mut kr_r,
                &r1,
                &r,
                "threadSignerCurrent",
                json!({"hub": HUB, "record": gen2.record})
            )
            .unwrap()["current"],
            json!(false)
        );

        // The signer's role is revoked.
        let cr = user_chain(&r1);
        let (mut w, mut kr_a, mut kr_r) = responder_world(&admin, &r1, &cr, &[&r1]);
        let gen2 = kr_r
            .mint_thread(&r1, &r, HUB, "conv-1", 2, &readers)
            .unwrap();
        let current = |kr: &Keyring, w: &World| {
            let client = kr.thread_signer_current(HUB, &gen2.record).unwrap();
            let server = server_call(
                "threadSignerCurrent",
                json!({"chain": w.input(), "record": gen2.record}),
            )
            .unwrap()["current"]
                .as_bool()
                .unwrap();
            assert_eq!(client, server, "client and server disagree");
            client
        };
        assert!(current(&kr_a, &w));
        w.b.push(
            &admin,
            head_of(&user_chain(&admin)),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        kr_a.load_hub(&w.input()).unwrap();
        kr_r.load_hub(&w.input()).unwrap();
        assert!(!current(&kr_a, &w));
        assert!(!current(&kr_r, &w));
    }

    /// A seal through a thread key reaches every group the key's secret is
    /// sealed to, so the client refuses it while one of them awaits a removal
    /// rotation (`rotation_pending`), as it refuses a seal to that group
    /// itself — on its own, never relying on the server's refusal (#3247). It
    /// knows those groups only for a generation it minted: an adopted one's
    /// headers are served metadata its signature does not cover, so a seal to
    /// it is refused (`thread_not_minted_here`), and re-adopting its own keeps
    /// the readers it chose. The reader set survives the keyring's snapshot.
    #[test]
    fn a_thread_seal_is_refused_while_a_reader_group_awaits_rotation() {
        let (admin, resp) = (device(1), device(3));
        let (a, r) = (pk(&admin), pk(&resp));
        let cr = user_chain(&resp);
        let ca = user_chain(&admin);
        let (mut w, mut kr_a, kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        let gen2 = kr_a
            .mint_thread(
                &admin,
                &a,
                HUB,
                "conv-1",
                2,
                &[purpose(SMS), purpose("admin")],
            )
            .unwrap();
        let admins_only = kr_a
            .mint_thread(&admin, &a, HUB, "conv-2", 2, &[purpose("admin")])
            .unwrap();
        let seal = |kr: &Keyring, rec: &GenerationRecord| {
            let thread = rec.thread.clone();
            kr.seal_tier(
                &message_doc_in(&thread, "m-1"),
                Tier::Message,
                b"x",
                &[],
                std::slice::from_ref(rec),
            )
        };
        seal(&kr_a, &gen2.record).unwrap();
        // The responder holds neither the secret nor a reader set of its own.
        let mut kr_r = kr_r;
        assert_eq!(
            seal(&kr_r, &gen2.record).unwrap_err().code(),
            "thread_not_held"
        );
        // Adopted, it holds the secret but not readers it chose: a server
        // could have left a pending group's header out of what it served.
        let sms = kr_a
            .ctx(HUB)
            .unwrap()
            .group_for("purpose", SMS)
            .unwrap()
            .group
            .clone();
        let mut served = gen2.clone();
        served.sealed.headers.retain(|h| h.rid != sms);
        assert_eq!(served.sealed.headers.len(), gen2.sealed.headers.len() - 1);
        assert_eq!(kr_r.adopt_thread(HUB, &gen2).unwrap(), 2);
        assert_eq!(
            seal(&kr_r, &gen2.record).unwrap_err().code(),
            "thread_not_minted_here"
        );
        // Re-adopting its own generation from a stripped copy keeps the
        // readers the minter chose.
        assert_eq!(kr_a.adopt_thread(HUB, &served).unwrap(), 2);

        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        kr_a.load_hub(&w.input()).unwrap();
        assert_eq!(
            seal(&kr_a, &gen2.record).unwrap_err().code(),
            "rotation_pending"
        );
        // The same through the op, from a keyring restored from its snapshot.
        let doc = json!({"hub": HUB, "typeRef": "message", "doc": "m-2", "schemaVersion": 1, "thread": "conv-1"});
        assert_eq!(
            call(
                &mut kr_a,
                &admin,
                &a,
                "sealTier",
                json!({"doc": doc, "tier": "message", "plaintextHex": "00", "threads": [gen2.record]}),
            )
            .unwrap_err()
            .code(),
            "rotation_pending"
        );
        let mut restored = Keyring::from_snapshot(kr_a.to_snapshot()).unwrap();
        assert_eq!(
            seal(&restored, &gen2.record).unwrap_err().code(),
            "rotation_pending"
        );
        // A thread none of whose groups awaits rotation still takes writes.
        seal(&restored, &admins_only.record).unwrap();

        // The admin rotates the group. The mint-time reader epochs are now
        // stale permanently: the old generation never becomes writable again.
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose(SMS),
                "removal",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        restored.load_hub(&w.input()).unwrap();
        assert!(restored.rotation_pending(HUB).unwrap().is_empty());
        assert_eq!(
            seal(&restored, &gen2.record).unwrap_err().code(),
            "thread_stale"
        );
    }

    /// A grant is judged at the point it was signed: removing the device that
    /// signed it leaves the grantee able to open it.
    #[test]
    fn removing_a_grants_signer_device_keeps_the_grant_openable() {
        let (admin, admin2, vol) = (device(1), device(2), device(3));
        let ca = with_second_device(&admin, &admin2);
        let cv = user_chain(&vol);
        let (a, v) = (pk(&admin), pk(&vol));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cv.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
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
        // The admin's SECOND device creates `members` and signs every grant.
        let mut kr_a2 = Keyring::new();
        kr_a2.load_hub(&w.input()).unwrap();
        let link = kr_a2
            .rotate_group(
                &admin2,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a2.load_hub(&w.input()).unwrap();
        let (grants, _) = kr_a2.pending_grants(&admin2, &a, HUB, &[]).unwrap();
        let sealed = kr_a2
            .seal_tier(&doc("t-1"), Tier::Hub, b"tags", &[purpose("members")], &[])
            .unwrap();

        // The admin removes that device.
        w.users[0] = without_device(&ca, &admin, &admin2);
        let mut kr_v = Keyring::new();
        kr_v.load_hub(&w.input()).unwrap();
        let (adopted, alerts) = kr_v.adopt_grants(&vol, HUB, &grants).unwrap();
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(adopted.len(), 1);
        assert_eq!(
            &*kr_v
                .open_tier(2, &doc("t-1"), Tier::Hub, &sealed.blob, &sealed.headers)
                .unwrap(),
            b"tags"
        );
    }

    /// The device half of check 3 is not dropped: a device removed BEFORE it
    /// signs a grant is refused by name, whether it pins its user chain's
    /// current head (inactive there) or backdates to a head from before its
    /// removal (below the head the hub chain has since seen). The server's
    /// write guard also refuses a NEW upload of a grant it signed while it
    /// was active.
    #[test]
    fn a_device_revoked_before_it_signs_a_grant_is_refused_by_name() {
        let (admin, admin2, vol) = (device(1), device(2), device(3));
        let ca = with_second_device(&admin, &admin2);
        let cv = user_chain(&vol);
        let (a, v) = (pk(&admin), pk(&vol));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cv.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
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
        let mut kr_a2 = Keyring::new();
        kr_a2.load_hub(&w.input()).unwrap();
        let link = kr_a2
            .rotate_group(
                &admin2,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a2.load_hub(&w.input()).unwrap();
        let (grants, _) = kr_a2.pending_grants(&admin2, &a, HUB, &[]).unwrap();
        let honest = grants.iter().find(|g| g.owner_user == v).unwrap().clone();

        // The admin removes the second device, then signs a hub link from the
        // new user head, so the hub chain has seen it.
        let ca3 = without_device(&ca, &admin, &admin2);
        w.users[0] = ca3.clone();
        w.b.push(
            &admin,
            head_of(&ca3),
            bundle_body("role-dispatcher", &["calls:answer"]),
        );
        let ctx = HubContext::verify(&w.input()).unwrap();
        let current =
            grants::tests_support::resign(&ctx, &honest, &admin2, ctx.head(), &head_of(&ca3));
        let backdated =
            grants::tests_support::resign(&ctx, &honest, &admin2, ctx.head(), &head_of(&ca));
        for (g, why) in [
            (&current, "not an active device"),
            (&backdated, "below the"),
        ] {
            let e = grants::verify_grant(&ctx, g).unwrap_err();
            assert_eq!(e.code(), "grant_unauthorised_granter");
            assert!(e.to_string().contains(why), "{e}");
        }
        let mut kr_v = Keyring::new();
        kr_v.load_hub(&w.input()).unwrap();
        let (adopted, alerts) = kr_v.adopt_grants(&vol, HUB, &[current, backdated]).unwrap();
        assert!(adopted.is_empty());
        assert_eq!(
            alerts.iter().map(|a| a.code.as_str()).collect::<Vec<_>>(),
            ["grant_unauthorised_granter", "grant_unauthorised_granter"]
        );
        // The grant it signed while active still opens; a new upload of it is
        // a write, and refused.
        let e = grants::verify_grant(&ctx, &honest).unwrap_err();
        assert_eq!(e.code(), "grant_unauthorised_granter");
        assert!(e.to_string().contains("no longer an active device"), "{e}");
        let (adopted, alerts) = kr_v.adopt_grants(&vol, HUB, &[honest]).unwrap();
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(adopted.len(), 1);
    }

    /// A device removed BEFORE it signs a generation is refused by name: it
    /// cannot mint, its record pinning its user chain's current head is
    /// refused by every reader (`thread_unauthorised_signer`), and the
    /// server's write guard refuses any upload from it, a backdated one
    /// included (`thread_signer_revoked`). What it signed while active stays
    /// readable, but nothing new is sealed to it.
    #[test]
    fn a_device_revoked_before_it_signs_a_generation_is_refused_by_name() {
        let (admin, r1, r2) = (device(1), device(3), device(4));
        let r = pk(&r1);
        let cr = with_second_device(&r1, &r2);
        let (mut w, mut kr_a, mut kr_r) = responder_world(&admin, &r1, &cr, &[&r2]);
        let readers = [purpose(SMS), purpose("admin")];
        let before = kr_r
            .mint_thread(&r2, &r, HUB, "conv-1", 2, &readers)
            .unwrap();

        let cr3 = without_device(&cr, &r1, &r2);
        w.users[1] = cr3.clone();
        kr_r.load_hub(&w.input()).unwrap();
        kr_a.load_hub(&w.input()).unwrap();
        assert_eq!(
            kr_r.mint_thread(&r2, &r, HUB, "conv-1", 3, &readers)
                .unwrap_err()
                .code(),
            "thread_unauthorised_signer"
        );
        let ctx = HubContext::verify(&w.input()).unwrap();
        let forged = |user_head: &ChainHead| Generation {
            record: thread_key::sign_record(
                HUB,
                &GenerationRecord {
                    gen: 3,
                    ..before.record.clone()
                },
                &r2.signing_key(),
                &r,
                ctx.head(),
                user_head,
            ),
            sealed: before.sealed.clone(),
        };
        let current = forged(&head_of(&cr3));
        assert_eq!(
            thread_key::verify_record(&ctx, &current.record, 2)
                .unwrap_err()
                .code(),
            "thread_unauthorised_signer"
        );
        assert_eq!(
            kr_a.adopt_thread(HUB, &current).unwrap_err().code(),
            "thread_unauthorised_signer"
        );
        for g in [&current, &forged(&head_of(&cr)), &before] {
            let code = server_call(
                "verifyGeneration",
                json!({"chain": w.input(), "generation": g, "readers": [purpose(SMS), purpose("admin")]}),
            )
            .unwrap_err()
            .code()
            .to_string();
            assert!(
                code == "thread_unauthorised_signer" || code == "thread_signer_revoked",
                "{code}"
            );
        }
        assert_eq!(
            server_call(
                "verifyGeneration",
                json!({"chain": w.input(), "generation": forged(&head_of(&cr)), "readers": [purpose(SMS), purpose("admin")]}),
            )
            .unwrap_err()
            .code(),
            "thread_signer_revoked"
        );
        // History: the generation it signed while active is adopted; a new
        // seal to it is refused.
        assert_eq!(kr_a.adopt_thread(HUB, &before).unwrap(), 2);
        assert_eq!(
            kr_a.seal_tier(
                &message_doc("m-2"),
                Tier::Message,
                b"new",
                &[],
                std::slice::from_ref(&before.record),
            )
            .unwrap_err()
            .code(),
            "thread_signer_revoked"
        );
    }

    /// A responder cannot publish a generation that locks admins out: the
    /// crate refuses to mint one, the server's op refuses to store one
    /// (`verifyGeneration`), and the server's generation-1 mint refuses
    /// readers without admins — all `thread_admins_omitted`.
    #[test]
    fn a_generation_whose_readers_omit_admins_is_refused() {
        let (admin, resp) = (device(1), device(3));
        let r = pk(&resp);
        let cr = user_chain(&resp);
        let (w, _kr_a, mut kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        assert_eq!(
            kr_r.mint_thread(&resp, &r, HUB, "conv-1", 2, &[purpose(SMS)])
                .unwrap_err()
                .code(),
            "thread_admins_omitted"
        );
        let honest = kr_r
            .mint_thread(
                &resp,
                &r,
                HUB,
                "conv-1",
                2,
                &[purpose(SMS), purpose("admin")],
            )
            .unwrap();
        server_call(
            "verifyGeneration",
            json!({"chain": w.input(), "generation": honest, "readers": [purpose(SMS), purpose("admin")]}),
        )
        .unwrap();
        let ctx = HubContext::verify(&w.input()).unwrap();
        let admins = ctx.group_for("purpose", "admin").unwrap().group.clone();
        let mut locked_out = honest.clone();
        locked_out.sealed.headers.retain(|h| h.rid != admins);
        assert_eq!(
            server_call(
                "verifyGeneration",
                json!({"chain": w.input(), "generation": locked_out, "readers": [purpose(SMS), purpose("admin")]}),
            )
            .unwrap_err()
            .code(),
            "thread_admins_omitted"
        );
        assert_eq!(
            server_call(
                "mintThreadGen1",
                json!({"chain": w.input(), "thread": "conv-2", "readers": [{"kind": "purpose", "subject": SMS}]}),
            )
            .unwrap_err()
            .code(),
            "thread_admins_omitted"
        );
    }

    /// The rotation-pending guard engages on the write paths every client
    /// uses, with no flag to pass: once a responder is revoked, the sms
    /// responders group awaits rotation, and the `sealTier` op and a thread
    /// mint to it are refused (`rotation_pending`) until an admin rotates it.
    #[test]
    fn client_writes_to_a_rotation_pending_group_are_refused() {
        let (admin, resp) = (device(1), device(3));
        let (a, r) = (pk(&admin), pk(&resp));
        let cr = user_chain(&resp);
        let ca = user_chain(&admin);
        let (mut w, mut kr_a, _) = responder_world(&admin, &resp, &cr, &[&resp]);
        let readers = [purpose(SMS), purpose("admin")];
        let seal = json!({
            "doc": {"hub": HUB, "typeRef": "tags", "doc": "t-1", "schemaVersion": 1},
            "tier": "hub", "plaintextHex": "00",
            "groups": [{"kind": "purpose", "subject": SMS}],
        });
        call(&mut kr_a, &admin, &a, "sealTier", seal.clone()).unwrap();

        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": r, "bundle": "role-responder"}),
        );
        kr_a.load_hub(&w.input()).unwrap();
        assert_eq!(kr_a.rotation_pending(HUB).unwrap().len(), 1);
        // The server reads the same from the chain alone, to refuse a user's
        // write sealed through a thread key whose secret that group holds.
        let pending = kr_a.rotation_pending(HUB).unwrap();
        assert_eq!(
            server_call("pendingRotationGroups", json!({"chain": w.input()})).unwrap()["groups"],
            json!([pending[0].group])
        );
        // And `currentEpochs` answers the same with the epochs, from one verification.
        assert_eq!(
            server_call("currentEpochs", json!({"chain": w.input()})).unwrap()["pendingRotation"],
            json!([pending[0].group])
        );
        assert_eq!(
            call(&mut kr_a, &admin, &a, "sealTier", seal.clone())
                .unwrap_err()
                .code(),
            "rotation_pending"
        );
        assert_eq!(
            kr_a.mint_thread(&admin, &a, HUB, "conv-1", 2, &readers)
                .unwrap_err()
                .code(),
            "rotation_pending"
        );
        // A group nobody departed is still written to.
        kr_a.seal_tier(&doc("t-2"), Tier::Hub, b"x", &[purpose("admin")], &[])
            .unwrap();

        // The admin rotates the group; writes resume.
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose(SMS),
                "removal",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a.load_hub(&w.input()).unwrap();
        assert!(kr_a.rotation_pending(HUB).unwrap().is_empty());
        assert_eq!(
            server_call("pendingRotationGroups", json!({"chain": w.input()})).unwrap()["groups"],
            json!([])
        );
        assert_eq!(
            server_call("currentEpochs", json!({"chain": w.input()})).unwrap()["pendingRotation"],
            json!([])
        );
        call(&mut kr_a, &admin, &a, "sealTier", seal).unwrap();
        kr_a.mint_thread(&admin, &a, HUB, "conv-1", 2, &readers)
            .unwrap();
    }

    /// A host's record content crosses the boundary only as bytes (#3247):
    /// `seal_tier_json` takes it as its own argument and `open_tier_json`
    /// answers it as bytes, while the JSON op surface refuses either op rather
    /// than carry the content as hex text inside a request or an answer.
    #[test]
    fn host_tier_content_crosses_only_as_bytes() {
        let (admin, resp) = (device(1), device(3));
        let a = pk(&admin);
        let cr = user_chain(&resp);
        let (_w, mut kr_a, _) = responder_world(&admin, &resp, &cr, &[&resp]);
        let doc = json!({"hub": HUB, "typeRef": "tags", "doc": "t-1", "schemaVersion": 1});
        let sealed: Value = serde_json::from_str(
            &seal_tier_json(
                &kr_a,
                &json!({"doc": doc, "tier": "hub", "groups": [{"kind": "purpose", "subject": "admin"}]})
                    .to_string(),
                b"{\"name\":\"urgent\"}",
            )
            .unwrap(),
        )
        .unwrap();
        let open = json!({
            "format": 2, "doc": doc, "tier": "hub",
            "blob": sealed["blob"], "headers": sealed["headers"],
        });
        assert_eq!(
            &*open_tier_json(&kr_a, &open.to_string()).unwrap(),
            b"{\"name\":\"urgent\"}"
        );
        // A plaintext smuggled into the request is not a field the seal reads.
        assert!(matches!(
            seal_tier_json(
                &kr_a,
                &json!({"doc": doc, "tier": "hub", "plaintextHex": "00", "groups": [{"kind": "purpose", "subject": "admin"}]})
                    .to_string(),
                b"x",
            )
            .unwrap_err(),
            CryptoError::InvalidFormat(_)
        ));
        for (op, rest) in [
            (
                "sealTier",
                json!({"doc": doc, "tier": "hub", "plaintextHex": "00", "groups": [{"kind": "purpose", "subject": "admin"}]}),
            ),
            ("openTier", open),
        ] {
            let mut request = rest;
            request["op"] = json!(op);
            let err = call_json(&mut kr_a, &admin, &a, &request.to_string()).unwrap_err();
            assert!(
                matches!(err, CryptoError::InvalidInput(ref m) if m.contains("as bytes")),
                "{op}: {err}"
            );
        }
    }

    /// A message's sealed content is bound to its thread: a message of
    /// thread A, re-filed by the server under thread B with its id kept, does
    /// not open on a device that holds both threads' keys — refused by name
    /// (`thread_mismatch`) whether it is served with its thread A header or
    /// with that header relabelled to B. Sealing a message of one thread to
    /// another thread's key is refused too.
    #[test]
    fn a_message_moved_to_another_held_thread_does_not_open() {
        let (admin, resp) = (device(1), device(3));
        let r = pk(&resp);
        let cr = user_chain(&resp);
        let (_w, mut kr_a, mut kr_r) = responder_world(&admin, &resp, &cr, &[&resp]);
        let readers = [purpose(SMS), purpose("admin")];
        let ga = kr_r
            .mint_thread(&resp, &r, HUB, "thread-a", 2, &readers)
            .unwrap();
        let gb = kr_r
            .mint_thread(&resp, &r, HUB, "thread-b", 2, &readers)
            .unwrap();
        kr_a.adopt_thread(HUB, &ga).unwrap();
        kr_a.adopt_thread(HUB, &gb).unwrap();
        let in_a = kr_r
            .seal_tier(
                &message_doc_in("thread-a", "m-1"),
                Tier::Message,
                b"thread a only",
                &[],
                std::slice::from_ref(&ga.record),
            )
            .unwrap();
        // Its own thread reads it.
        assert_eq!(
            &*kr_a
                .open_tier(
                    2,
                    &message_doc_in("thread-a", "m-1"),
                    Tier::Message,
                    &in_a.blob,
                    &in_a.headers
                )
                .unwrap(),
            b"thread a only"
        );
        // Re-filed under thread B: refused, by name.
        let in_b = message_doc_in("thread-b", "m-1");
        assert_eq!(
            kr_a.open_tier(2, &in_b, Tier::Message, &in_a.blob, &in_a.headers)
                .unwrap_err()
                .code(),
            "thread_mismatch"
        );
        // Its header relabelled to thread B's rid: the AAD still binds A.
        let mut relabelled = in_a.headers.clone();
        relabelled[0].rid = thread_key::thread_rid(HUB, "thread-b").unwrap();
        assert!(kr_a
            .open_tier(2, &in_b, Tier::Message, &in_a.blob, &relabelled)
            .is_err());
        // A message of thread B is not sealed to thread A's key.
        assert_eq!(
            kr_r.seal_tier(
                &in_b,
                Tier::Message,
                b"x",
                &[],
                std::slice::from_ref(&ga.record)
            )
            .unwrap_err()
            .code(),
            "thread_mismatch"
        );
        // A message names its thread; nothing else does.
        let mut threadless = in_b.clone();
        threadless.thread = None;
        assert_eq!(
            kr_r.seal_tier(
                &threadless,
                Tier::Message,
                b"x",
                &[],
                std::slice::from_ref(&gb.record)
            )
            .unwrap_err()
            .code(),
            "thread_mismatch"
        );
        assert_eq!(
            kr_a.seal_tier(
                &DocRef {
                    thread: Some("thread-a".into()),
                    ..doc("t-1")
                },
                Tier::Hub,
                b"x",
                &[purpose("admin")],
                &[]
            )
            .unwrap_err()
            .code(),
            "thread_mismatch"
        );
    }

    /// The host op surface never hands out a thread key's secret: `openTier`
    /// refuses the thread-key tier, by name, for a server-minted generation 1
    /// and a client-minted generation 2 alike. Adopting a generation and
    /// opening the messages sealed to it (the real route) still work, on the
    /// minting device and on a second device that only holds the grants.
    #[test]
    fn the_open_tier_op_refuses_the_thread_key_tier() {
        let admin = device(1);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(&admin, head_of(&ca), {
                let mut perms = [ADMIN_PERMS, &["conversations:claim-sms"]].concat();
                perms.sort_unstable();
                bundle_body("role-hub-admin", &perms)
            });
        let mut kr = Keyring::new();
        call(&mut kr, &admin, &a, "loadHub", json!({"chain": w.input()})).unwrap();
        for subject in ["admin", "perm:conversations:claim-sms"] {
            let link: HubChainLink = serde_json::from_value(
                call(
                    &mut kr,
                    &admin,
                    &a,
                    "rotateGroup",
                    json!({"hub": HUB, "signerUserHead": head_of(&ca), "target": purpose(subject), "reason": "create"}),
                )
                .unwrap()["link"]
                    .clone(),
            )
            .unwrap();
            w.b.links.push(link);
            call(&mut kr, &admin, &a, "loadHub", json!({"chain": w.input()})).unwrap();
        }
        let grants = call(
            &mut kr,
            &admin,
            &a,
            "pendingGrants",
            json!({"hub": HUB, "existing": []}),
        )
        .unwrap()["grants"]
            .clone();
        let readers = json!([purpose("perm:conversations:claim-sms"), purpose("admin")]);
        let thread = "conv-1";
        let msg_doc = |id: &str| json!({"hub": HUB, "typeRef": "message", "doc": id, "schemaVersion": 1, "thread": thread});

        // Generation 1 (server-minted) and an inbound message sealed to it.
        let g1: Value = server_call(
            "mintThreadGen1",
            json!({"chain": w.input(), "thread": thread, "readers": readers}),
        )
        .unwrap();
        let gen1 = json!({"record": g1["record"], "sealed": g1["sealed"]});
        let inbound: SealedTier = serde_json::from_value(
            server_step(
                "sealFor",
                json!({
                    "chain": w.input(), "doc": msg_doc("msg-1"), "tier": "message",
                    "plaintextHex": hex::encode(b"hello"), "threads": [g1["record"]],
                }),
            )
            .unwrap(),
        )
        .unwrap();
        // Generation 2 (client-minted through the op) and a reply sealed to it.
        let gen2: Generation = serde_json::from_value(
            call(
                &mut kr,
                &admin,
                &a,
                "mintThread",
                json!({"hub": HUB, "thread": thread, "gen": 2, "readers": readers}),
            )
            .unwrap(),
        )
        .unwrap();
        let reply: SealedTier = serde_json::from_value(
            call(
                &mut kr,
                &admin,
                &a,
                "sealTier",
                json!({
                    "doc": msg_doc("msg-2"), "tier": "message",
                    "plaintextHex": hex::encode(b"reply"), "threads": [gen2.record],
                }),
            )
            .unwrap(),
        )
        .unwrap();

        // The refusal: a generation's sealed tier, opened through the host op,
        // is refused by name, whichever generation and whichever device.
        let open_key = |kr: &mut Keyring, generation: &Generation| {
            call(
                kr,
                &admin,
                &a,
                "openTier",
                json!({
                    "format": generation.record.format,
                    "doc": thread_key::generation_doc(HUB, &generation.record),
                    "tier": "thread-key",
                    "blob": generation.sealed.blob,
                    "headers": generation.sealed.headers,
                }),
            )
        };
        let gen1_typed: Generation = serde_json::from_value(gen1.clone()).unwrap();
        for g in [&gen1_typed, &gen2] {
            assert_eq!(
                open_key(&mut kr, g).unwrap_err().code(),
                "thread_key_not_host_readable"
            );
        }

        // The real route still works on the minting device: adopt generation
        // 1, open the inbound message; open the reply to generation 2.
        let open_msg = |kr: &mut Keyring, id: &str, t: &SealedTier| {
            call(
                kr,
                &admin,
                &a,
                "openTier",
                json!({"format": 2, "doc": msg_doc(id), "tier": "message", "blob": t.blob, "headers": t.headers}),
            )
            .map(|v| v["plaintextHex"].as_str().unwrap().to_string())
        };
        assert_eq!(
            call(
                &mut kr,
                &admin,
                &a,
                "adoptThread",
                json!({"hub": HUB, "generation": gen1})
            )
            .unwrap(),
            json!({"gen": 1})
        );
        assert_eq!(
            open_msg(&mut kr, "msg-1", &inbound).unwrap(),
            hex::encode(b"hello")
        );
        assert_eq!(
            open_msg(&mut kr, "msg-2", &reply).unwrap(),
            hex::encode(b"reply")
        );

        // And on a second keyring that holds only the grants: nothing opens
        // before adoption, both messages open after it, and the thread-key
        // tier is still refused once it holds every reader secret.
        let mut kr2 = Keyring::new();
        call(&mut kr2, &admin, &a, "loadHub", json!({"chain": w.input()})).unwrap();
        call(
            &mut kr2,
            &admin,
            &a,
            "adoptGrants",
            json!({"hub": HUB, "grants": grants}),
        )
        .unwrap();
        assert_eq!(
            open_msg(&mut kr2, "msg-2", &reply).unwrap_err().code(),
            "no_held_epoch"
        );
        for (g, n) in [(json!(gen1), 1), (serde_json::to_value(&gen2).unwrap(), 2)] {
            assert_eq!(
                call(
                    &mut kr2,
                    &admin,
                    &a,
                    "adoptThread",
                    json!({"hub": HUB, "generation": g})
                )
                .unwrap(),
                json!({"gen": n})
            );
        }
        assert_eq!(
            open_msg(&mut kr2, "msg-1", &inbound).unwrap(),
            hex::encode(b"hello")
        );
        assert_eq!(
            open_msg(&mut kr2, "msg-2", &reply).unwrap(),
            hex::encode(b"reply")
        );
        for g in [&gen1_typed, &gen2] {
            assert_eq!(
                open_key(&mut kr2, g).unwrap_err().code(),
                "thread_key_not_host_readable"
            );
        }
    }

    /// The held head is checked against every chain loaded after it, whatever
    /// anchor the caller supplies: a rewrite of it marks the hub forked and
    /// sealing stops; a shorter chain is refused as behind.
    #[test]
    fn a_rewritten_held_head_is_a_fork_even_with_a_supplied_anchor() {
        let admin = device(1);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            );
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let link = kr
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr.load_hub(&w.input()).unwrap();
        // A shorter chain is behind.
        let mut short = w.input();
        short.links.truncate(2);
        assert_eq!(kr.load_hub(&short).unwrap_err().code(), "head_behind");
        assert!(!kr.is_forked(HUB));
        // A different seq-3 link, extended to seq 4, with its own seq-4 anchor.
        let mut fork = Builder::new(HUB);
        fork.links = w.b.links[..2].to_vec();
        fork.push(
            &admin,
            head_of(&ca),
            bundle_body("role-volunteer", &["calls:answer"]),
        )
        .push(
            &admin,
            head_of(&ca),
            bundle_body("role-reviewer", &["calls:answer"]),
        );
        let mut input = HubChainInput {
            links: fork.links.clone(),
            ..w.input()
        };
        input.anchor = Some(ChainHead {
            seq: 4,
            hash: fork.links[3].entry_hash.clone(),
        });
        assert_eq!(kr.load_hub(&input).unwrap_err().code(), "chain_fork");
        assert!(kr.is_forked(HUB));
        assert_eq!(
            kr.seal_tier(&doc("t"), Tier::Hub, b"x", &[purpose("members")], &[])
                .unwrap_err()
                .code(),
            "chain_fork"
        );
    }

    /// §5.7: a fork stops sealing in the hub, not reading what this device
    /// already holds, and it lasts until a chain that extends the trusted head
    /// loads. The host reports the forks only it can see (`markForked`).
    #[test]
    fn a_fork_stops_sealing_until_a_chain_that_extends_the_trusted_head_loads() {
        let admin = device(1);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            );
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let link = kr
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr.load_hub(&w.input()).unwrap();
        let seal =
            |kr: &Keyring| kr.seal_tier(&doc("t"), Tier::Hub, b"x", &[purpose("members")], &[]);
        let held = seal(&kr).unwrap();
        let open = |kr: &Keyring| {
            kr.open_tier(2, &doc("t"), Tier::Hub, &held.blob, &held.headers)
                .map(|p| p.to_vec())
        };

        let marked = call(&mut kr, &admin, &a, "markForked", json!({"hub": HUB})).unwrap();
        assert_eq!(marked, json!({"forked": true}));
        assert_eq!(seal(&kr).unwrap_err().code(), "chain_fork");
        assert_eq!(open(&kr).unwrap(), b"x");

        // A chain that does not extend the held head clears nothing.
        let mut short = w.input();
        short.links.truncate(2);
        assert_eq!(kr.load_hub(&short).unwrap_err().code(), "head_behind");
        assert_eq!(seal(&kr).unwrap_err().code(), "chain_fork");
        // One that does ends the fork.
        kr.load_hub(&w.input()).unwrap();
        assert!(seal(&kr).is_ok());

        // A keyring with no head to compare stays forked until the host says
        // which head it trusts.
        let mut cold = Keyring::new();
        cold.mark_forked(HUB);
        cold.load_hub(&w.input()).unwrap();
        assert!(cold.is_forked(HUB));
        cold.clear();
        cold.mark_forked(HUB);
        let mut anchored = w.input();
        anchored.anchor = Some(ChainHead {
            seq: 2,
            hash: w.b.links[1].entry_hash.clone(),
        });
        cold.load_hub(&anchored).unwrap();
        assert!(!cold.is_forked(HUB));
    }

    /// No platform permission makes anyone a member of a hub group: a user
    /// holding no role grant in the hub is never in `members`, and a `perm:`
    /// subject naming an instance-level permission is refused.
    #[test]
    fn platform_permissions_never_add_group_members() {
        let admin = device(1);
        let outsider = device(9);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), user_chain(&outsider)],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            );
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let link = kr
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr.load_hub(&w.input()).unwrap();
        let ctx = HubContext::verify(&w.input()).unwrap();
        let g = ctx.group_for("purpose", "members").unwrap();
        assert_eq!(g.members, vec![a.clone()]);
        assert!(!g.members.contains(&pk(&outsider)));
        for subject in [
            "perm:system:manage-instance",
            "perm:*",
            "perm:system:*",
            "nonsense",
        ] {
            assert!(
                kr.rotate_group(
                    &admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None
                )
                .and_then(|l| {
                    let mut links = w.b.links.clone();
                    links.push(l.link);
                    HubContext::verify(&HubChainInput { links, ..w.input() }).map(|_| ())
                })
                .is_err(),
                "{subject}"
            );
        }
    }

    /// An admin-only hub with an escrow key, `members` and `admin` created
    /// under it and granted. Returns the group ids, those grants, and the
    /// admin's keyring.
    struct Escrowed {
        w: World,
        kr: Keyring,
        members: String,
        admin_group: String,
        granted: Vec<Grant>,
    }

    fn escrow_set(key: &DeviceSecrets) -> Value {
        json!({"type": "escrow_set", "format": 2, "pk": hex::encode(key.kem_pubkey())})
    }

    fn rkid(key: &DeviceSecrets) -> String {
        grants::rkey_id(2, &hex::encode(key.kem_pubkey())).unwrap()
    }

    fn escrowed(admin: &DeviceSecrets, escrow: &DeviceSecrets) -> Escrowed {
        let ca = user_chain(admin);
        let a = pk(admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(admin, head_of(&ca), current_genesis_body(&a))
            .push(
                admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(admin, head_of(&ca), escrow_set(escrow));
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let mut ids = Vec::new();
        for subject in ["members", "admin"] {
            let link = kr
                .rotate_group(
                    admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            ids.push(link.body["group"].as_str().unwrap().to_string());
            w.b.links.push(link);
            kr.load_hub(&w.input()).unwrap();
        }
        let (granted, unreachable) = kr.pending_grants(admin, &a, HUB, &[]).unwrap();
        assert!(unreachable.is_empty(), "{unreachable:?}");
        // Two epochs, each to the admin's device and the escrow key.
        assert_eq!(granted.len(), 4);
        Escrowed {
            w,
            kr,
            admin_group: ids.pop().unwrap(),
            members: ids.pop().unwrap(),
            granted,
        }
    }

    fn index(grants: &[Grant]) -> Vec<GrantIndex> {
        grants
            .iter()
            .map(|g| GrantIndex {
                group: g.group.clone(),
                epoch: g.epoch,
                rkey_id: g.rkey_id.clone(),
            })
            .collect()
    }

    /// The escrow key is replaced, `members` rotates under the new one, and the
    /// admin adds a second device: the state every pending-grant job after an
    /// `escrow_set` rotation starts from.
    fn rotate_escrow_then_add_a_device(
        e: &mut Escrowed,
        admin: &DeviceSecrets,
        admin2: &DeviceSecrets,
        new_escrow: &DeviceSecrets,
    ) {
        let ca = user_chain(admin);
        let a = pk(admin);
        e.w.b.push(admin, head_of(&ca), escrow_set(new_escrow));
        e.kr.load_hub(&e.w.input()).unwrap();
        let link =
            e.kr.rotate_group(
                admin,
                &a,
                &head_of(&ca),
                HUB,
                &GroupRef {
                    group: Some(e.members.clone()),
                    kind: None,
                    subject: None,
                },
                "removal",
                None,
            )
            .unwrap()
            .link;
        e.w.b.links.push(link);
        e.w.users = vec![with_second_device(admin, admin2)];
        e.kr.load_hub(&e.w.input()).unwrap();
    }

    /// After an `escrow_set` rotation, a new device still receives every epoch,
    /// the new escrow key receives the epoch that names it, and the job writes
    /// no grant the crate refuses.
    #[test]
    fn a_device_added_after_an_escrow_rotation_gets_every_epoch() {
        let (admin, admin2) = (device(1), device(2));
        let (escrow1, escrow2) = (device(8), device(9));
        let mut e = escrowed(&admin, &escrow1);
        rotate_escrow_then_add_a_device(&mut e, &admin, &admin2, &escrow2);

        let (grants, unreachable) =
            e.kr.pending_grants(&admin, &pk(&admin), HUB, &index(&e.granted))
                .expect("an escrow rotation must not end the pending-grant job");

        let to = |id: String| -> BTreeSet<(String, u32)> {
            grants
                .iter()
                .filter(|g| g.rkey_id == id)
                .map(|g| (g.group.clone(), g.epoch))
                .collect()
        };
        assert_eq!(
            to(rkid(&admin2)),
            BTreeSet::from([
                (e.members.clone(), 1),
                (e.members.clone(), 2),
                (e.admin_group.clone(), 1),
            ])
        );
        assert_eq!(to(rkid(&escrow2)), BTreeSet::from([(e.members.clone(), 2)]));
        assert!(to(rkid(&escrow1)).is_empty());
        let refused: Vec<&Unreachable> = unreachable
            .iter()
            .filter(|u| u.reason != "escrow_rotated")
            .collect();
        assert!(
            refused.is_empty(),
            "no grant is attempted and refused: {refused:?}"
        );

        let mut kr2 = Keyring::new();
        kr2.load_hub(&e.w.input()).unwrap();
        let (adopted, alerts) = kr2.adopt_grants(&admin2, HUB, &grants).unwrap();
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(adopted.len(), 3);
    }

    /// Each epoch naming a replaced escrow key is reported, not dropped, and so
    /// is each epoch naming a key since removed.
    #[test]
    fn epochs_naming_a_replaced_or_removed_escrow_key_are_reported() {
        let (admin, admin2) = (device(1), device(2));
        let (escrow1, escrow2) = (device(8), device(9));
        let mut e = escrowed(&admin, &escrow1);
        rotate_escrow_then_add_a_device(&mut e, &admin, &admin2, &escrow2);
        let report = |e: &Escrowed| -> BTreeSet<(String, u64, String, String)> {
            e.kr.pending_grants(&admin, &pk(&admin), HUB, &index(&e.granted))
                .unwrap()
                .1
                .into_iter()
                .map(|u| (u.group, u.epoch, u.user, u.reason))
                .collect()
        };
        let rotated = |group: &str, epoch: u64| {
            (
                group.to_string(),
                epoch,
                String::new(),
                "escrow_rotated".to_string(),
            )
        };
        assert_eq!(
            report(&e),
            BTreeSet::from([rotated(&e.members, 1), rotated(&e.admin_group, 1)])
        );

        // Removed outright: the epoch that named the second key joins them.
        e.w.b.push(
            &admin,
            head_of(&user_chain(&admin)),
            json!({"type": "escrow_set"}),
        );
        e.kr.load_hub(&e.w.input()).unwrap();
        assert_eq!(
            report(&e),
            BTreeSet::from([
                rotated(&e.members, 1),
                rotated(&e.members, 2),
                rotated(&e.admin_group, 1),
            ])
        );
    }

    /// The server stores a `group_epoch` link only with grants that leave its
    /// epoch held (#3247): to an active device of its signer AND to the escrow
    /// key it names. The refusal names each part that is missing.
    #[test]
    fn a_rotation_is_appended_only_with_grants_that_hold_its_epoch() {
        let admin = device(1);
        let a = pk(&admin);
        let mut e = escrowed(&admin, &device(8));
        let head = head_of(&e.w.users[0]);
        let r =
            e.kr.rotate_group(&admin, &a, &head, HUB, &purpose("members"), "restore", None)
                .unwrap();
        e.w.b.links.push(r.link.clone());
        let chain = e.w.input();
        let call = |group: &str, epoch: u64, grants: &[Grant]| {
            server_call(
                "verifyRotationGrants",
                json!({"chain": chain, "group": group, "epoch": epoch, "grants": grants}),
            )
        };
        let unheld = |grants: &[Grant]| {
            let err = call(&e.members, 2, grants).unwrap_err();
            assert_eq!(err.code(), "epoch_unheld", "{err:?}");
            format!("{err:?}")
        };
        let own: Vec<Grant> = r
            .grants
            .iter()
            .filter(|g| g.owner_user == a)
            .cloned()
            .collect();
        let escrow: Vec<Grant> = r
            .grants
            .iter()
            .filter(|g| g.rkind == RecipientKeyKind::Escrow as u8)
            .cloned()
            .collect();
        assert!(!own.is_empty() && escrow.len() == 1);

        call(&e.members, 2, &r.grants).unwrap();
        let none = unheld(&[]);
        assert!(
            none.contains("active device of its signer") && none.contains("escrow key"),
            "{none}"
        );
        let no_escrow = unheld(&own);
        assert!(
            !no_escrow.contains("signer") && no_escrow.contains("escrow key"),
            "{no_escrow}"
        );
        let no_signer = unheld(&escrow);
        assert!(
            no_signer.contains("active device of its signer") && !no_signer.contains("escrow key"),
            "{no_signer}"
        );

        // Grants of another epoch, or a link that is not the head, are refused
        // as such — never counted towards this epoch's holders.
        assert_eq!(
            call(&e.members, 2, &e.granted).unwrap_err().code(),
            "grant_wrong_link"
        );
        assert_eq!(
            call(&e.members, 1, &[]).unwrap_err().code(),
            "grant_wrong_link"
        );
        // And each grant is still verified: a forged signature is refused.
        let mut forged = r.grants.clone();
        forged[0].sig = "00".repeat(64);
        assert_eq!(
            call(&e.members, 2, &forged).unwrap_err().code(),
            "grant_bad_signature"
        );
    }

    /// A signer the chain does not place in the group cannot be granted it
    /// (check 2): an admin creating a channel's responders, whose claim
    /// permission they do not hold, before anyone holds it. That epoch is held
    /// by the escrow key it names, which stays required.
    #[test]
    fn a_group_its_signer_is_not_in_needs_its_escrow_grant() {
        let admin = device(1);
        let a = pk(&admin);
        let mut e = escrowed(&admin, &device(8));
        let head = head_of(&e.w.users[0]);
        let r =
            e.kr.rotate_group(
                &admin,
                &a,
                &head,
                HUB,
                &purpose("perm:conversations:claim-sms"),
                "create",
                None,
            )
            .unwrap();
        assert!(r
            .grants
            .iter()
            .all(|g| g.rkind == RecipientKeyKind::Escrow as u8));
        let group = r.link.body["group"].as_str().unwrap().to_string();
        e.w.b.links.push(r.link.clone());
        let call = |grants: &[Grant]| {
            server_call(
                "verifyRotationGrants",
                json!({"chain": e.w.input(), "group": group, "epoch": 1, "grants": grants}),
            )
        };
        call(&r.grants).unwrap();
        let err = call(&[]).unwrap_err();
        assert_eq!(err.code(), "epoch_unheld");
        let detail = format!("{err:?}");
        assert!(
            detail.contains("escrow key") && !detail.contains("signer"),
            "{detail}"
        );
    }

    /// The pending-grant job audits the server's index against the rule the
    /// append enforces (#3247), on a device that holds no epoch at all: a
    /// current epoch whose index lists no grant to its signer's device, or to
    /// the escrow key it names, is reported `epoch_unheld` — and nothing is
    /// reported once the index lists both.
    #[test]
    fn the_pending_grant_job_reports_an_epoch_its_index_leaves_unheld() {
        let admin = device(1);
        let a = pk(&admin);
        let e = escrowed(&admin, &device(8));
        let mut kr = Keyring::new();
        kr.load_hub(&e.w.input()).unwrap();
        let unheld = |existing: &[GrantIndex]| {
            let (grants, unreachable) = kr.pending_grants(&admin, &a, HUB, existing).unwrap();
            assert!(grants.is_empty(), "this keyring holds no epoch to grant");
            unreachable
                .into_iter()
                .map(|u| (u.group, u.epoch, u.user, u.reason))
                .collect::<BTreeSet<_>>()
        };
        assert!(unheld(&index(&e.granted)).is_empty());
        let without_escrow: Vec<Grant> = e
            .granted
            .iter()
            .filter(|g| !(g.group == e.members && g.rkind == RecipientKeyKind::Escrow as u8))
            .cloned()
            .collect();
        assert_eq!(
            unheld(&index(&without_escrow)),
            BTreeSet::from([(
                e.members.clone(),
                1,
                String::new(),
                "epoch_unheld".to_string()
            )])
        );
        let without_signer: Vec<Grant> = e
            .granted
            .iter()
            .filter(|g| !(g.group == e.admin_group && g.owner_user == a))
            .cloned()
            .collect();
        assert_eq!(
            unheld(&index(&without_signer)),
            BTreeSet::from([(
                e.admin_group.clone(),
                1,
                a.clone(),
                "epoch_unheld".to_string()
            )])
        );
    }

    /// One refused grant is recorded under its closed code and the rest of the
    /// job runs: here the keyring's secret for one epoch is not the chain's key.
    /// The server's index (empty here) then holds no grant of that epoch to its
    /// signer or the escrow key, and the audit says so (`epoch_unheld`, #3247).
    #[test]
    fn a_refused_grant_is_reported_and_the_job_goes_on() {
        let admin = device(1);
        let mut e = escrowed(&admin, &device(8));
        e.kr.hubs
            .get_mut(HUB)
            .unwrap()
            .epochs
            .insert((e.members.clone(), 1), Zeroizing::new([42u8; 32]));

        let (grants, unreachable) = e.kr.pending_grants(&admin, &pk(&admin), HUB, &[]).unwrap();

        assert_eq!(grants.len(), 2);
        assert!(grants.iter().all(|g| g.group == e.admin_group));
        assert_eq!(
            unreachable
                .iter()
                .map(|u| (
                    u.group.as_str(),
                    u.epoch,
                    u.user.as_str(),
                    u.reason.as_str()
                ))
                .collect::<Vec<_>>(),
            [
                (
                    e.members.as_str(),
                    1,
                    pk(&admin).as_str(),
                    "grant_pk_mismatch"
                ),
                (e.members.as_str(), 1, "", "grant_pk_mismatch"),
                (e.members.as_str(), 1, pk(&admin).as_str(), "epoch_unheld"),
                (e.members.as_str(), 1, "", "epoch_unheld"),
            ]
        );
    }

    /// Bad inputs are not a refused grant: the job ends with the error and
    /// writes nothing.
    #[test]
    fn bad_job_inputs_still_end_the_pending_grant_job() {
        let admin = device(1);
        let a = pk(&admin);
        let ca = user_chain(&admin);
        let mut e = escrowed(&admin, &device(8));
        let code = |kr: &Keyring, signer: &DeviceSecrets, hub: &str| {
            kr.pending_grants(signer, &a, hub, &[]).unwrap_err().code()
        };

        // The signing device is not in the signer's user chain: no grant it
        // signs would verify, so this is the job's input, not one grant.
        assert_eq!(code(&e.kr, &device(7), HUB), "grant_unauthorised_granter");
        assert_eq!(
            code(&e.kr, &admin, "11111111-2222-4333-8444-555555555555"),
            "hub_not_loaded"
        );
        // A held epoch the loaded chain does not sign (its link never landed).
        e.kr.rotate_group(
            &admin,
            &a,
            &head_of(&ca),
            HUB,
            &GroupRef {
                group: Some(e.members.clone()),
                kind: None,
                subject: None,
            },
            "restore",
            None,
        )
        .unwrap();
        assert_eq!(code(&e.kr, &admin, HUB), "unknown_epoch");
        // Chain verification: a rewritten held head forks the hub.
        let mut fork = Builder::new(HUB);
        fork.links = e.w.b.links[..e.w.b.links.len() - 1].to_vec();
        fork.push(
            &admin,
            head_of(&ca),
            bundle_body("role-volunteer", &["calls:answer"]),
        );
        let input = HubChainInput {
            links: fork.links,
            ..e.w.input()
        };
        assert_eq!(e.kr.load_hub(&input).unwrap_err().code(), "chain_fork");
        assert_eq!(code(&e.kr, &admin, HUB), "chain_fork");
    }

    fn by_id(group: &str) -> GroupRef {
        GroupRef {
            group: Some(group.into()),
            kind: None,
            subject: None,
        }
    }

    /// A hub of `admin` and `vol` where `vol` holds no role yet, `members`
    /// already exists, and the admin's keyring holds its epoch.
    struct Joinable {
        w: World,
        kr: Keyring,
        members: String,
        a: String,
        v: String,
        ca: Vec<SigchainLink>,
        cv: Vec<SigchainLink>,
    }

    impl Joinable {
        fn new(admin: &DeviceSecrets, vol: &DeviceSecrets) -> Self {
            let (ca, cv) = (user_chain(admin), user_chain(vol));
            let (a, v) = (pk(admin), pk(vol));
            let mut w = World {
                b: Builder::new(HUB),
                users: vec![ca.clone(), cv.clone()],
            };
            w.b.push(admin, head_of(&ca), current_genesis_body(&a))
                .push(
                    admin,
                    head_of(&ca),
                    bundle_body("role-hub-admin", ADMIN_PERMS),
                )
                .push(
                    admin,
                    head_of(&ca),
                    bundle_body("role-volunteer", &["calls:answer"]),
                );
            let mut kr = Keyring::new();
            kr.load_hub(&w.input()).unwrap();
            let link = kr
                .rotate_group(
                    admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose("members"),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            let members = link.body["group"].as_str().unwrap().to_string();
            w.b.links.push(link);
            kr.load_hub(&w.input()).unwrap();
            Self {
                w,
                kr,
                members,
                a,
                v,
                ca,
                cv,
            }
        }

        fn role(&mut self, admin: &DeviceSecrets, link: &str) {
            let body = json!({"type": link, "user": self.v, "bundle": "role-volunteer"});
            self.w.b.push(admin, head_of(&self.ca), body);
            self.kr.load_hub(&self.w.input()).unwrap();
        }

        /// The volunteer's own device creates their user group (§5.6), or signs
        /// its next epoch.
        fn own_user_group(&mut self, vol: &DeviceSecrets, reason: &str) -> (Keyring, String) {
            let mut kr = Keyring::new();
            kr.load_hub(&self.w.input()).unwrap();
            let target = GroupRef {
                group: None,
                kind: Some("user".into()),
                subject: Some(self.v.clone()),
            };
            let link = kr
                .rotate_group(vol, &self.v, &head_of(&self.cv), HUB, &target, reason, None)
                .unwrap()
                .link;
            let group = link.body["group"].as_str().unwrap().to_string();
            self.w.b.links.push(link);
            kr.load_hub(&self.w.input()).unwrap();
            self.kr.load_hub(&self.w.input()).unwrap();
            (kr, group)
        }

        fn assignee(&self) -> Value {
            server_call(
                "threadAssignee",
                json!({"chain": self.w.input(), "user": self.v}),
            )
            .unwrap()["status"]
                .clone()
        }
    }

    /// The other half of the removal gate (#2961 Model 3): the pending-grant job
    /// hands every held epoch to every current member, so someone who joined
    /// after the current epoch was made holds it, and their removal must make it
    /// rotation pending like anyone else's.
    #[test]
    fn removing_a_member_who_joined_after_the_epoch_makes_it_rotation_pending() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        let (first, _) = j.kr.pending_grants(&admin, &j.a, HUB, &[]).unwrap();
        assert!(
            first.iter().all(|g| g.owner_user == j.a),
            "vol is not in yet"
        );

        // Joins after epoch 1, and is granted it.
        j.role(&admin, "role_grant");
        assert!(j.kr.rotation_pending(HUB).unwrap().is_empty());
        let (granted, _) =
            j.kr.pending_grants(&admin, &j.a, HUB, &index(&first))
                .unwrap();
        assert_eq!(
            granted
                .iter()
                .map(|g| (g.owner_user.clone(), g.group.clone(), g.epoch))
                .collect::<Vec<_>>(),
            [(j.v.clone(), j.members.clone(), 1)]
        );
        let mut kr_v = Keyring::new();
        kr_v.load_hub(&j.w.input()).unwrap();
        let (adopted, _) = kr_v.adopt_grants(&vol, HUB, &granted).unwrap();
        assert_eq!(adopted, [(j.members.clone(), 1)]);

        // Removed: the epoch they hold is rotation pending, and names them.
        j.role(&admin, "role_revoke");
        assert_eq!(
            j.kr.rotation_pending(HUB).unwrap(),
            [RotationPending {
                group: j.members.clone(),
                kind: "purpose".into(),
                subject: "members".into(),
                epoch: 1,
                departed: vec![j.v.clone()],
                device: false,
                first_members: vec![],
                reason: "removal".into(),
                trigger: Some(j.kr.ctx(HUB).unwrap().head().seq),
                member_signable: false,
            }]
        );
        let seal = |kr: &Keyring, id: &str| {
            kr.seal_tier(&doc(id), Tier::Hub, b"after", &[purpose("members")], &[])
        };
        assert_eq!(seal(&j.kr, "t").unwrap_err().code(), "rotation_pending");

        let link =
            j.kr.rotate_group(
                &admin,
                &j.a,
                &head_of(&j.ca),
                HUB,
                &by_id(&j.members),
                "removal",
                None,
            )
            .unwrap()
            .link;
        j.w.b.links.push(link);
        j.kr.load_hub(&j.w.input()).unwrap();
        assert!(j.kr.rotation_pending(HUB).unwrap().is_empty());
        let (next, _) = j.kr.pending_grants(&admin, &j.a, HUB, &[]).unwrap();
        assert!(next.iter().all(|g| g.owner_user == j.a));
        let after = seal(&j.kr, "t").unwrap();
        // Their device keeps what it held, follows the chain, and opens nothing new.
        kr_v.load_hub(&j.w.input()).unwrap();
        assert_eq!(kr_v.held_epochs(HUB), [(j.members.clone(), 1)]);
        assert_eq!(
            kr_v.open_tier(2, &doc("t"), Tier::Hub, &after.blob, &after.headers)
                .unwrap_err()
                .code(),
            "no_held_epoch"
        );
    }

    /// #3609: an admin removes `c` and the rotation the removal calls for is
    /// withheld. `b`, a plain member, signs it; the chain, the server's grant
    /// check and the keyrings accept it, and `c` opens nothing written after.
    #[test]
    fn a_member_signs_the_rotation_a_removal_left_pending() {
        let (admin, b, c) = (device(1), device(3), device(5));
        let (ca, cb, cc) = (user_chain(&admin), user_chain(&b), user_chain(&c));
        let (a, bp, cp) = (pk(&admin), pk(&b), pk(&c));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cb.clone(), cc.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-volunteer", &["calls:answer"]),
            );
        for user in [&bp, &cp] {
            w.b.push(
                &admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": user, "bundle": "role-volunteer"}),
            );
        }
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        let members = link.body["group"].as_str().unwrap().to_string();
        w.b.links.push(link);
        kr_a.load_hub(&w.input()).unwrap();
        let (granted, _) = kr_a.pending_grants(&admin, &a, HUB, &[]).unwrap();
        let mut kr_b = Keyring::new();
        kr_b.load_hub(&w.input()).unwrap();
        kr_b.adopt_grants(&b, HUB, &granted).unwrap();
        let mut kr_c = Keyring::new();
        kr_c.load_hub(&w.input()).unwrap();
        kr_c.adopt_grants(&c, HUB, &granted).unwrap();
        assert_eq!(kr_c.held_epochs(HUB), [(members.clone(), 1)]);

        // The admin removes `c` and the client goes no further.
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": cp, "bundle": "role-volunteer"}),
        );
        let removed_at = w.b.links.len() as u64;
        for kr in [&mut kr_a, &mut kr_b, &mut kr_c] {
            kr.load_hub(&w.input()).unwrap();
        }

        // `b`'s client is told the rotation is its to sign; `c`'s is not, and
        // refuses to build one, as does the crate for anyone outside the group.
        let pending = kr_b.rotation_pending_for(HUB, &bp).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].reason, "removal");
        assert_eq!(pending[0].trigger, Some(removed_at));
        assert!(pending[0].member_signable);
        assert!(!kr_a.rotation_pending_for(HUB, &a).unwrap()[0].member_signable);
        assert!(!kr_c.rotation_pending_for(HUB, &cp).unwrap()[0].member_signable);
        assert_eq!(
            kr_c.rotate_group(
                &c,
                &cp,
                &head_of(&cc),
                HUB,
                &by_id(&members),
                "removal",
                None
            )
            .unwrap_err()
            .code(),
            "chain_unauthorised_signer"
        );
        // Nor may `b` pass it off as a schedule.
        assert_eq!(
            kr_b.rotate_group(
                &b,
                &bp,
                &head_of(&cb),
                HUB,
                &by_id(&members),
                "schedule",
                None
            )
            .unwrap_err()
            .code(),
            "chain_unauthorised_signer"
        );

        let rotation = kr_b
            .rotate_group(
                &b,
                &bp,
                &head_of(&cb),
                HUB,
                &by_id(&members),
                "removal",
                None,
            )
            .unwrap();
        assert_eq!(rotation.link.body["trigger"], json!(removed_at));
        assert_eq!(rotation.link.body["reason"], "removal");
        // The server's own check of the grants the link is appended with.
        let mut chain = w.input();
        chain.links.push(rotation.link.clone());
        server_call(
            "verifyRotationGrants",
            json!({"chain": chain, "group": members, "epoch": 2, "grants": rotation.grants}),
        )
        .unwrap();
        // A member-signed epoch lands under a role manager's rule (its
        // signer's grant), so no rotation is too large for one request; it is
        // held only once every member it was made for holds a grant, however
        // the rest arrive: the admin's grant cannot be left out.
        let own: Vec<&Grant> = rotation
            .grants
            .iter()
            .filter(|g| g.owner_user == bp)
            .collect();
        server_call(
            "verifyRotationGrants",
            json!({"chain": chain, "group": members, "epoch": 2, "grants": own}),
        )
        .unwrap();
        let unheld_with = |grants: &[&Grant]| {
            let existing: Vec<Value> = grants
                .iter()
                .map(|g| json!({"group": g.group, "epoch": g.epoch, "rkeyId": g.rkey_id}))
                .collect();
            server_call(
                "currentEpochs",
                json!({"chain": chain, "existing": existing}),
            )
            .unwrap()["unheld"]
                .clone()
        };
        assert_eq!(unheld_with(&own), json!([members]));
        let all: Vec<&Grant> = rotation.grants.iter().collect();
        assert_eq!(unheld_with(&all), json!([]));
        let theirs = |g: &&Grant| g.owner_user == a;
        assert_eq!(
            unheld_with(&rotation.grants.iter().filter(theirs).collect::<Vec<_>>()),
            json!([members])
        );
        w.b.links.push(rotation.link.clone());
        for kr in [&mut kr_a, &mut kr_b, &mut kr_c] {
            kr.load_hub(&w.input()).unwrap();
        }
        assert!(kr_b.rotation_pending(HUB).unwrap().is_empty());
        assert!(rotation.grants.iter().all(|g| g.granter_user == bp));
        let owners: BTreeSet<&str> = rotation
            .grants
            .iter()
            .map(|g| g.owner_user.as_str())
            .collect();
        assert_eq!(owners, BTreeSet::from([a.as_str(), bp.as_str()]));

        // Everyone left in the group holds the new epoch; what is written to it
        // opens for them and not for `c`.
        kr_a.adopt_grants(&admin, HUB, &rotation.grants).unwrap();
        let after = kr_b
            .seal_tier(&doc("t"), Tier::Hub, b"after", &[purpose("members")], &[])
            .unwrap();
        assert_eq!(
            kr_a.open_tier(2, &doc("t"), Tier::Hub, &after.blob, &after.headers)
                .unwrap()
                .as_slice(),
            b"after"
        );
        assert_eq!(kr_c.held_epochs(HUB), [(members.clone(), 1)]);
        assert_eq!(
            kr_c.open_tier(2, &doc("t"), Tier::Hub, &after.blob, &after.headers)
                .unwrap_err()
                .code(),
            "no_held_epoch"
        );
        // `b` made the epoch, so it is `b`'s to grant on to the members it was
        // made for: with the admin's grant missing from the index, `b`'s
        // pending-grant run makes exactly that one, and the server takes it.
        let own_only: Vec<Grant> = rotation
            .grants
            .iter()
            .filter(|g| g.owner_user == bp)
            .cloned()
            .collect();
        let (refill, _) = kr_b
            .pending_grants(&b, &bp, HUB, &index(&own_only))
            .unwrap();
        assert_eq!(
            refill
                .iter()
                .map(|g| (g.owner_user.as_str(), g.epoch))
                .collect::<Vec<_>>(),
            [(a.as_str(), 2)]
        );
        grants::verify_grant(&HubContext::verify(&w.input()).unwrap(), &refill[0]).unwrap();
        let (more, _) = kr_b
            .pending_grants(&b, &bp, HUB, &index(&rotation.grants))
            .unwrap();
        assert!(more.is_empty());

        // Someone who joins after is a role manager's to grant, not `b`'s:
        // `b` makes them no grant, and one `b` signs anyway is refused.
        let d = device(7);
        let dp = pk(&d);
        w.users.push(user_chain(&d));
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_grant", "user": dp, "bundle": "role-volunteer"}),
        );
        for kr in [&mut kr_a, &mut kr_b] {
            kr.load_hub(&w.input()).unwrap();
        }
        let (later, _) = kr_b
            .pending_grants(&b, &bp, HUB, &index(&rotation.grants))
            .unwrap();
        assert!(later.is_empty(), "{later:?}");
        let (by_admin, _) = kr_a
            .pending_grants(&admin, &a, HUB, &index(&rotation.grants))
            .unwrap();
        let to_d = by_admin
            .iter()
            .find(|g| g.owner_user == dp && g.epoch == 2)
            .unwrap()
            .clone();
        let ctx = HubContext::verify(&w.input()).unwrap();
        grants::verify_grant(&ctx, &to_d).unwrap();
        let by_b = grants::tests_support::resign(
            &ctx,
            &Grant {
                granter_user: bp.clone(),
                ..to_d.clone()
            },
            &b,
            ctx.head(),
            &head_of(&cb),
        );
        let e = grants::verify_grant(&ctx, &by_b).unwrap_err();
        assert_eq!(e.code(), "grant_unauthorised_granter", "{e}");
        let sk = kr_b
            .hub(HUB)
            .unwrap()
            .epochs
            .get(&(members.clone(), 2))
            .unwrap()
            .clone();
        let to = GrantRecipient {
            rkind: RecipientKeyKind::Device as u8,
            rkey: hex::encode(d.kem_pubkey()),
            owner_user: dp.clone(),
            puk_generation: 0,
        };
        assert_eq!(
            grants::seal_grant(&ctx, &bp, &b.signing_key(), &members, 2, &sk, &to)
                .unwrap_err()
                .code(),
            "grant_unauthorised_granter"
        );

        // Once `b` is removed too, `b` writes no new grant of it, even to a
        // member it was made for.
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": bp, "bundle": "role-volunteer"}),
        );
        let after = HubContext::verify(&w.input()).unwrap();
        let e = grants::verify_grant(&after, &refill[0]).unwrap_err();
        assert_eq!(e.code(), "grant_unauthorised_granter", "{e}");
    }

    /// #3609 ruling: a member who signs a removal rotation uploads, for one
    /// reader, a grant that verifies but does not open. That reader's device
    /// treats the epoch as unheld and reports it with a link the chain
    /// verifies; a role manager who is not in the group learns of it from the
    /// chain alone and rotates it away with `restore`, and the reader reads
    /// again. The report is bounded: once per member, only of a member-signed
    /// current epoch, never by its signer.
    #[test]
    fn a_grant_that_does_not_open_is_reported_and_a_role_manager_rotates_it_away() {
        let (admin, b, c, r) = (device(1), device(3), device(5), device(7));
        let (ca, cb, cr) = (user_chain(&admin), user_chain(&b), user_chain(&r));
        let (a, bp, cp, rp) = (pk(&admin), pk(&b), pk(&c), pk(&r));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cb.clone(), user_chain(&c), cr.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-volunteer", &["calls:answer"]),
            );
        for user in [&bp, &cp, &rp] {
            w.b.push(
                &admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": user, "bundle": "role-volunteer"}),
            );
        }
        // The answering group: the volunteers. The admin manages it and is not in it.
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let created = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("perm:calls:answer"),
                "create",
                None,
            )
            .unwrap();
        let answer = created.link.body["group"].as_str().unwrap().to_string();
        w.b.links.push(created.link.clone());
        let ctx = HubContext::verify(&w.input()).unwrap();
        assert!(!ctx.is_member(&answer, &a).unwrap());
        let mut kr_b = Keyring::new();
        kr_b.load_hub(&w.input()).unwrap();
        kr_b.adopt_grants(&b, HUB, &created.grants).unwrap();

        // The admin removes `c` and goes no further; `b` signs the rotation,
        // and swaps the ciphertext of `r`'s grant for that of its own,
        // re-signing it: a grant the server's checks pass, which `r` cannot
        // open.
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": cp, "bundle": "role-volunteer"}),
        );
        kr_b.load_hub(&w.input()).unwrap();
        let rotation = kr_b
            .rotate_group(
                &b,
                &bp,
                &head_of(&cb),
                HUB,
                &by_id(&answer),
                "removal",
                None,
            )
            .unwrap();
        w.b.links.push(rotation.link.clone());
        let ctx = HubContext::verify(&w.input()).unwrap();
        let own = rotation.grants.iter().find(|g| g.owner_user == bp).unwrap();
        let to_r = rotation.grants.iter().find(|g| g.owner_user == rp).unwrap();
        let junk = grants::tests_support::resign(
            &ctx,
            &Grant {
                ct: own.ct.clone(),
                ..to_r.clone()
            },
            &b,
            &to_r.granter_head,
            &to_r.granter_user_head,
        );
        grants::verify_grant(&ctx, &junk).unwrap();
        let stored: Vec<Grant> = vec![own.clone(), junk.clone()];
        let index_now = index(&stored);
        // Held by the index: every member it was made for has a grant.
        let unheld = |w: &World| {
            server_call(
                "currentEpochs",
                json!({"chain": w.input(), "existing": index_now}),
            )
            .unwrap()["unheld"]
                .clone()
        };
        assert_eq!(unheld(&w), json!([]));
        kr_a.load_hub(&w.input()).unwrap();
        kr_a.judge_grant_index(HUB, &index_now).unwrap();
        assert!(kr_a.rotation_pending(HUB).unwrap().is_empty());

        // `r`'s device cannot open it: it treats the epoch as unheld at once.
        let mut kr_r = Keyring::new();
        kr_r.load_hub(&w.input()).unwrap();
        kr_r.adopt_grants(&r, HUB, &created.grants).unwrap();
        let (adopted, alerts) = kr_r
            .adopt_grants(&r, HUB, std::slice::from_ref(&junk))
            .unwrap();
        assert!(adopted.is_empty());
        assert_eq!(
            alerts.iter().map(|x| x.code.as_str()).collect::<Vec<_>>(),
            ["decryption_failed"]
        );
        assert_eq!(
            kr_r.rotation_pending(HUB)
                .unwrap()
                .iter()
                .map(|p| (p.group.as_str(), p.reason.as_str()))
                .collect::<Vec<_>>(),
            [(answer.as_str(), "restore")]
        );
        // It may not sign the rotation (`restore` is a role manager's)...
        assert!(!kr_r.rotation_pending_for(HUB, &rp).unwrap()[0].member_signable);
        // ...so it reports, with a link the chain verifies.
        let report = kr_r
            .grant_report(&r, &rp, &head_of(&cr), HUB)
            .unwrap()
            .unwrap();
        assert_eq!(
            report.link.body,
            json!({"type": "grant_report", "group": answer, "epoch": 2})
        );
        assert!(report.grants.is_empty());
        // The epoch's signer has nothing to report, and may not.
        assert!(kr_b
            .grant_report(&b, &bp, &head_of(&cb), HUB)
            .unwrap()
            .is_none());
        let mut by_signer = Builder {
            hub: HUB.into(),
            links: w.b.links.clone(),
        };
        by_signer.push(
            &b,
            head_of(&cb),
            json!({"type": "grant_report", "group": answer, "epoch": 2}),
        );
        assert_eq!(
            HubContext::verify(
                &World {
                    b: by_signer,
                    users: w.users.clone()
                }
                .input()
            )
            .unwrap_err()
            .code(),
            "chain_unauthorised_signer"
        );
        w.b.links.push(report.link.clone());

        // The admin, outside the group, learns it from the chain alone, as
        // does the server.
        assert_eq!(unheld(&w), json!([answer]));
        kr_a.load_hub(&w.input()).unwrap();
        kr_a.judge_grant_index(HUB, &index_now).unwrap();
        let pending = kr_a.rotation_pending(HUB).unwrap();
        assert_eq!(
            pending
                .iter()
                .map(|p| (p.group.as_str(), p.reason.as_str()))
                .collect::<Vec<_>>(),
            [(answer.as_str(), "restore")]
        );
        // Reported once per member.
        kr_r.load_hub(&w.input()).unwrap();
        assert!(kr_r
            .grant_report(&r, &rp, &head_of(&cr), HUB)
            .unwrap()
            .is_none());
        let mut twice = Builder {
            hub: HUB.into(),
            links: w.b.links.clone(),
        };
        twice.push(
            &r,
            head_of(&cr),
            json!({"type": "grant_report", "group": answer, "epoch": 2}),
        );
        assert_eq!(
            HubContext::verify(
                &World {
                    b: twice,
                    users: w.users.clone()
                }
                .input()
            )
            .unwrap_err()
            .code(),
            "chain_invalid_body"
        );

        // The admin rotates it away, and `r` reads what is sealed after.
        let next = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &by_id(&answer),
                &pending[0].reason,
                None,
            )
            .unwrap();
        w.b.links.push(next.link.clone());
        for kr in [&mut kr_a, &mut kr_b, &mut kr_r] {
            kr.load_hub(&w.input()).unwrap();
        }
        let mut index_after = index_now.clone();
        index_after.extend(index(&next.grants));
        assert_eq!(
            server_call(
                "currentEpochs",
                json!({"chain": w.input(), "existing": index_after}),
            )
            .unwrap()["unheld"],
            json!([])
        );
        kr_r.adopt_grants(&r, HUB, &next.grants).unwrap();
        assert!(kr_r.rotation_pending(HUB).unwrap().is_empty());
        kr_b.adopt_grants(&b, HUB, &next.grants).unwrap();
        let after = kr_b
            .seal_tier(&doc("t"), Tier::Hub, b"after", &[by_id(&answer)], &[])
            .unwrap();
        assert_eq!(
            kr_r.open_tier(2, &doc("t"), Tier::Hub, &after.blob, &after.headers)
                .unwrap()
                .as_slice(),
            b"after"
        );
        // A report names a current, member-signed epoch: the old one, and
        // the admin's new one, are refused.
        for (epoch, code) in [(2, "chain_epoch"), (3, "chain_invalid_body")] {
            let mut late = Builder {
                hub: HUB.into(),
                links: w.b.links.clone(),
            };
            late.push(
                &r,
                head_of(&cr),
                json!({"type": "grant_report", "group": answer, "epoch": epoch}),
            );
            assert_eq!(
                HubContext::verify(
                    &World {
                        b: late,
                        users: w.users.clone()
                    }
                    .input()
                )
                .unwrap_err()
                .code(),
                code
            );
        }
    }

    /// #3609 review: a member whose user chain removed a device and has not
    /// rotated its PUK since is not told a removal rotation is theirs to sign,
    /// since the verifier would refuse it (DL-2); once the PUK has rotated, it
    /// is.
    #[test]
    fn a_member_is_offered_the_rotation_only_once_its_puk_follows_a_device_removal() {
        let (admin, b1, b2, c) = (device(1), device(3), device(4), device(5));
        let mut cb = with_second_device(&b1, &b2);
        let (ca, cc) = (user_chain(&admin), user_chain(&c));
        let (a, bp, cp) = (pk(&admin), pk(&b1), pk(&c));
        let then = |chain: &mut Vec<SigchainLink>, payload: Value| {
            let prev = chain.last().unwrap().clone();
            let seq = prev.seq + 1;
            chain.push(
                create_sigchain_link(
                    &b2,
                    &format!("l{seq}"),
                    "dev-2",
                    seq,
                    Some(prev.entry_hash),
                    "2026-11-28T00:00:02Z",
                    &payload.to_string(),
                )
                .unwrap(),
            );
        };
        then(
            &mut cb,
            json!({"type": "device_remove", "deviceId": "dev", "devicePubkey": pk(&b1)}),
        );
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cb.clone(), cc],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-volunteer", &["calls:answer"]),
            );
        for user in [&bp, &cp] {
            w.b.push(
                &admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": user, "bundle": "role-volunteer"}),
            );
        }
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let link = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("members"),
                "create",
                None,
            )
            .unwrap()
            .link;
        let members = link.body["group"].as_str().unwrap().to_string();
        w.b.links.push(link);
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": cp, "bundle": "role-volunteer"}),
        );
        let mut kr_b = Keyring::new();
        kr_b.load_hub(&w.input()).unwrap();
        let pending = kr_b.rotation_pending_for(HUB, &bp).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].trigger.is_some());
        assert!(!pending[0].member_signable);
        // The crate refuses to build it, as the verifier would.
        assert_eq!(
            kr_b.rotate_group(
                &b2,
                &bp,
                &head_of(&cb),
                HUB,
                &by_id(&members),
                "removal",
                None
            )
            .unwrap_err()
            .code(),
            "chain_puk_not_rotated"
        );

        then(
            &mut cb,
            json!({"type": "puk_epoch", "generation": 2,
                "signPubkey": "aa".repeat(32), "dhPubkey": "bb".repeat(32)}),
        );
        w.users[1] = cb.clone();
        kr_b.load_hub(&w.input()).unwrap();
        assert!(kr_b.rotation_pending_for(HUB, &bp).unwrap()[0].member_signable);
        kr_b.rotate_group(
            &b2,
            &bp,
            &head_of(&cb),
            HUB,
            &by_id(&members),
            "removal",
            None,
        )
        .unwrap();
    }

    /// The pending state as the server computes it from the chain alone —
    /// `pendingRotationGroups`, and `currentEpochs`' `pendingRotation` — next
    /// to the admin client's keyring's own: they must agree, computed and
    /// never communicated (#2961 ruling on empty groups, D13).
    fn pending_everywhere(j: &Joinable) -> (Vec<String>, Vec<String>, Vec<String>) {
        let mut client: Vec<String> =
            j.kr.rotation_pending(HUB)
                .unwrap()
                .into_iter()
                .map(|p| p.group)
                .collect();
        client.sort();
        let chain = json!({"chain": j.w.input()});
        let strings = |v: &Value| -> Vec<String> {
            let mut out: Vec<String> = serde_json::from_value(v.clone()).unwrap();
            out.sort();
            out
        };
        let server =
            strings(&server_call("pendingRotationGroups", chain.clone()).unwrap()["groups"]);
        let guard = strings(&server_call("currentEpochs", chain).unwrap()["pendingRotation"]);
        (client, server, guard)
    }

    /// A re-wrap moves a header to its own group's current epoch and to no other
    /// group, though the caller opens the header and the target is a real group
    /// with members: that would name a new reader.
    #[test]
    fn a_rewrap_never_names_another_group() {
        let admin = device(1);
        let ca = user_chain(&admin);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            );
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        for target in ["admin", "members"] {
            let link = kr
                .rotate_group(
                    &admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(target),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            w.b.links.push(link);
            kr.load_hub(&w.input()).unwrap();
        }
        let old = kr
            .seal_tier(&doc("t"), Tier::Hub, b"notes", &[purpose("admin")], &[])
            .unwrap();
        let link = kr
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("admin"),
                "restore",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr.load_hub(&w.input()).unwrap();

        let header = &old.headers[0];
        let rewrap = |to: &GroupRef| kr.rewrap(2, &doc("t"), Tier::Hub, header, to, None, None);
        for other in [purpose("members"), {
            let ctx = kr.ctx(HUB).unwrap();
            let g = ctx.group_for("purpose", "members").unwrap();
            GroupRef {
                group: Some(g.group.clone()),
                kind: None,
                subject: None,
            }
        }] {
            assert_eq!(rewrap(&other).unwrap_err().code(), "rewrap_new_reader");
        }
        let moved = rewrap(&purpose("admin")).unwrap();
        assert_eq!((&moved.rid, moved.epoch), (&header.rid, 2));
        assert_eq!(
            &*kr.open_tier(2, &doc("t"), Tier::Hub, &old.blob, &[moved])
                .unwrap(),
            b"notes"
        );
    }

    /// #2961 ruling on empty groups, end to end: a group created while nobody
    /// holds its purpose's permission has a memberless epoch. Nothing is
    /// sealed to it — a tier naming it seals to its other readers, on the
    /// client and the server alike — and it is not pending. The chain then
    /// gives it a member: it is rotation pending (computed by the server and
    /// the client from the chain, with the same answer), and the admin's
    /// rotation is what grants the joiner. The joiner then reads what is
    /// sealed to the group.
    #[test]
    fn an_empty_group_gains_a_member_is_rotated_and_the_member_reads() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        // `admin` (the admin is in it) and `perm:calls:answer`, whose one
        // permission only the volunteer bundle grants — and nobody holds it yet.
        let create = |j: &mut Joinable, subject: &str| -> String {
            let link =
                j.kr.rotate_group(
                    &admin,
                    &j.a,
                    &head_of(&j.ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            let group = link.body["group"].as_str().unwrap().to_string();
            j.w.b.links.push(link);
            j.kr.load_hub(&j.w.input()).unwrap();
            group
        };
        let admins = create(&mut j, "admin");
        let empty = create(&mut j, "perm:calls:answer");
        let ctx = j.kr.ctx(HUB).unwrap();
        let g = ctx.group(&empty).unwrap();
        assert!(g.members.is_empty());
        assert!(ctx.verified.memberless(g));
        assert!(!ctx.verified.memberless(ctx.group(&admins).unwrap()));
        assert_eq!(
            server_call("currentEpochs", json!({"chain": j.w.input()})).unwrap()["memberless"],
            json!([empty])
        );

        // Memberless, nobody joined: not pending, and no header is sealed to it.
        assert_eq!(pending_everywhere(&j), (vec![], vec![], vec![]));
        let both = [by_id(&admins), by_id(&empty)];
        let before =
            j.kr.seal_tier(&doc("before"), Tier::Summary, b"before", &both, &[])
                .unwrap();
        assert_eq!(
            before
                .headers
                .iter()
                .map(|h| h.rid.clone())
                .collect::<Vec<_>>(),
            std::slice::from_ref(&admins),
            "a tier naming a memberless group seals to its other groups only"
        );
        let only_empty = [by_id(&empty)];
        assert_eq!(
            j.kr.seal_tier(&doc("x"), Tier::Summary, b"x", &only_empty, &[])
                .unwrap_err()
                .code(),
            "epoch_memberless"
        );
        assert_eq!(
            j.kr.rewrap(
                2,
                &doc("before"),
                Tier::Summary,
                &before.headers[0],
                &by_id(&empty),
                None,
                None
            )
            .unwrap_err()
            .code(),
            "epoch_memberless",
            "the crate refuses a header to a memberless epoch"
        );
        let server_seal = |groups: &[GroupRef]| {
            server_step(
                "sealFor",
                json!({"chain": j.w.input(), "doc": doc("srv"), "tier": "summary", "plaintextHex": "00", "groups": groups}),
            )
        };
        let sealed: SealedTier = serde_json::from_value(server_seal(&both).unwrap()).unwrap();
        assert_eq!(
            sealed
                .headers
                .iter()
                .map(|h| h.rid.clone())
                .collect::<Vec<_>>(),
            std::slice::from_ref(&admins)
        );
        assert_eq!(
            server_seal(&only_empty).unwrap_err().code(),
            "epoch_memberless"
        );

        // The chain gives it a member: rotation pending, everywhere alike, with
        // nobody departed and the joiner named.
        j.role(&admin, "role_grant");
        assert_eq!(
            j.kr.rotation_pending(HUB).unwrap(),
            [RotationPending {
                group: empty.clone(),
                kind: "purpose".into(),
                subject: "perm:calls:answer".into(),
                epoch: 1,
                departed: vec![],
                device: false,
                first_members: vec![j.v.clone()],
                reason: "first_member".into(),
                trigger: None,
                member_signable: false,
            }]
        );
        assert_eq!(
            pending_everywhere(&j),
            (
                vec![empty.clone()],
                vec![empty.clone()],
                vec![empty.clone()]
            )
        );
        // A pending group is held to the one stall rule, whatever made it pending.
        assert_eq!(
            j.kr.seal_tier(&doc("t"), Tier::Summary, b"t", &both, &[])
                .unwrap_err()
                .code(),
            "rotation_pending"
        );

        // The admin's rotation grants the joiner its epoch.
        let rotation =
            j.kr.rotate_group(
                &admin,
                &j.a,
                &head_of(&j.ca),
                HUB,
                &by_id(&empty),
                "first_member",
                None,
            )
            .unwrap();
        assert!(rotation.unreachable.is_empty());
        assert!(
            rotation
                .grants
                .iter()
                .any(|g| g.owner_user == j.v && g.epoch == 2),
            "the rotation that follows is what grants the joiner"
        );
        j.w.b.links.push(rotation.link.clone());
        j.kr.load_hub(&j.w.input()).unwrap();
        assert_eq!(pending_everywhere(&j), (vec![], vec![], vec![]));
        let ctx = j.kr.ctx(HUB).unwrap();
        assert!(!ctx.verified.memberless(ctx.group(&empty).unwrap()));

        // Sealed to both groups now; the joiner's device adopts its grant and reads.
        let after =
            j.kr.seal_tier(&doc("after"), Tier::Summary, b"after", &both, &[])
                .unwrap();
        assert_eq!(after.headers.len(), 2);
        let mut kr_v = Keyring::new();
        kr_v.load_hub(&j.w.input()).unwrap();
        let (adopted, alerts) = kr_v.adopt_grants(&vol, HUB, &rotation.grants).unwrap();
        assert!(alerts.is_empty());
        assert_eq!(adopted, [(empty.clone(), 2)]);
        assert_eq!(
            kr_v.open_tier(2, &doc("after"), Tier::Summary, &after.blob, &after.headers)
                .unwrap()
                .as_slice(),
            b"after"
        );
    }

    /// A member who joins a memberless epoch and leaves before it is rotated
    /// is a departure like any other: still pending, and named as departed.
    #[test]
    fn a_member_who_joins_and_leaves_a_memberless_epoch_leaves_it_pending() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        let link =
            j.kr.rotate_group(
                &admin,
                &j.a,
                &head_of(&j.ca),
                HUB,
                &purpose("perm:calls:answer"),
                "create",
                None,
            )
            .unwrap()
            .link;
        let empty = link.body["group"].as_str().unwrap().to_string();
        j.w.b.links.push(link);
        j.kr.load_hub(&j.w.input()).unwrap();
        j.role(&admin, "role_grant");
        j.role(&admin, "role_revoke");
        // `members` is pending too: they joined and left it as well.
        let pending = j.kr.rotation_pending(HUB).unwrap();
        let p = pending.iter().find(|p| p.group == empty).unwrap();
        assert_eq!(p.departed, [j.v.clone()]);
        assert!(p.first_members.is_empty());
        let mut both = vec![empty, j.members.clone()];
        both.sort();
        assert_eq!(pending_everywhere(&j), (both.clone(), both.clone(), both));
    }

    /// A grant is written on an authority its granter still has, over an epoch
    /// that existed at the head it names. A manager demoted since writes no new
    /// one, whatever head they pin; one pinned below the epoch's own link is
    /// refused by every reader too; and what they granted as a manager stays
    /// openable.
    #[test]
    fn a_grant_needs_a_granter_who_manages_now_and_a_head_at_or_after_the_epoch() {
        let (admin, manager, vol) = (device(1), device(4), device(3));
        let (ca, cm, cv) = (user_chain(&admin), user_chain(&manager), user_chain(&vol));
        let (a, m, v) = (pk(&admin), pk(&manager), pk(&vol));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cm.clone(), cv.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a));
        for body in [
            bundle_body("role-hub-admin", ADMIN_PERMS),
            bundle_body("role-manager", &["hubs:manage-members"]),
            bundle_body("role-volunteer", &["calls:answer"]),
            json!({"type": "role_grant", "user": m, "bundle": "role-manager"}),
            json!({"type": "role_grant", "user": m, "bundle": "role-volunteer"}),
            json!({"type": "role_grant", "user": v, "bundle": "role-volunteer"}),
        ] {
            w.b.push(&admin, head_of(&ca), body);
        }
        let members = purpose("members");
        let mut kr_m = Keyring::new();
        kr_m.load_hub(&w.input()).unwrap();
        let link = kr_m
            .rotate_group(&manager, &m, &head_of(&cm), HUB, &members, "create", None)
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_m.load_hub(&w.input()).unwrap();
        let (granted, _) = kr_m.pending_grants(&manager, &m, HUB, &[]).unwrap();
        let honest = granted.iter().find(|g| g.owner_user == v).unwrap().clone();
        let managed = HubContext::verify(&w.input()).unwrap();
        grants::verify_grant(&managed, &honest).unwrap();

        // Demoted, and still a member of the hub and of `members`.
        w.b.push(
            &admin,
            head_of(&ca),
            json!({"type": "role_revoke", "user": m, "bundle": "role-manager"}),
        );
        let ctx = HubContext::verify(&w.input()).unwrap();
        let now = grants::tests_support::resign(&ctx, &honest, &manager, ctx.head(), &head_of(&cm));
        for (g, why) in [(&honest, "no longer manages"), (&now, "may not manage")] {
            let e = grants::verify_grant(&ctx, g).unwrap_err();
            assert_eq!(e.code(), "grant_unauthorised_granter");
            assert!(e.to_string().contains(why), "{e}");
        }
        let adopt = |w: &World, g: &Grant| {
            let mut kr = Keyring::new();
            kr.load_hub(&w.input()).unwrap();
            let (adopted, alerts) = kr.adopt_grants(&vol, HUB, std::slice::from_ref(g)).unwrap();
            (
                adopted.len(),
                alerts.into_iter().map(|a| a.code).collect::<Vec<_>>(),
            )
        };
        assert_eq!(
            adopt(&w, &honest),
            (1, vec![]),
            "written while they managed"
        );

        // An epoch the admin makes afterwards, "granted" at a head from when
        // they still managed: that head has no such epoch.
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let rotation = kr_a
            .rotate_group(&admin, &a, &head_of(&ca), HUB, &members, "restore", None)
            .unwrap();
        w.b.links.push(rotation.link.clone());
        let ctx = HubContext::verify(&w.input()).unwrap();
        let theirs = rotation.grants.iter().find(|g| g.owner_user == v).unwrap();
        let mut early = theirs.clone();
        early.granter_user = m.clone();
        let early =
            grants::tests_support::resign(&ctx, &early, &manager, managed.head(), &head_of(&cm));
        let e = grants::verify_grant(&ctx, &early).unwrap_err();
        assert_eq!(e.code(), "grant_unauthorised_granter");
        assert!(e.to_string().contains("before epoch 2"), "{e}");
        assert_eq!(
            adopt(&w, &early),
            (0, vec!["grant_unauthorised_granter".to_string()])
        );
        assert_eq!(adopt(&w, theirs), (1, vec![]));
    }

    /// Whoever signs an epoch made its secret, in the group or not. While they
    /// manage roles that is their job; once they no longer do, the epoch is
    /// rotation pending like any departed holder's, on every client and the
    /// server, and nothing sealed after the rotation opens with what they kept.
    #[test]
    fn a_signer_outside_the_group_is_counted_as_a_holder_of_its_epoch() {
        let (admin, manager, resp) = (device(1), device(4), device(3));
        let (ca, cm, cr) = (user_chain(&admin), user_chain(&manager), user_chain(&resp));
        let (a, m) = (pk(&admin), pk(&manager));
        let mut perms = [ADMIN_PERMS, &["conversations:claim-sms"]].concat();
        perms.sort_unstable();
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cm.clone(), cr.clone()],
        };
        let role = |w: &mut World, ty: &str, user: &str, bundle: &str| {
            let body = json!({"type": ty, "user": user, "bundle": bundle});
            w.b.push(&admin, head_of(&ca), body);
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(&admin, head_of(&ca), bundle_body("role-hub-admin", &perms))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-manager", &["hubs:manage-members"]),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-plain", &["calls:answer"]),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-responder", &["conversations:claim-sms"]),
            );
        role(&mut w, "role_grant", &m, "role-manager");
        role(&mut w, "role_grant", &pk(&resp), "role-responder");

        // The manager, who may not claim, creates the channel's responders.
        let sms = purpose("perm:conversations:claim-sms");
        let mut kr_m = Keyring::new();
        kr_m.load_hub(&w.input()).unwrap();
        let link = kr_m
            .rotate_group(&manager, &m, &head_of(&cm), HUB, &sms, "create", None)
            .unwrap()
            .link;
        let group = link.body["group"].as_str().unwrap().to_string();
        w.b.links.push(link);
        kr_m.load_hub(&w.input()).unwrap();
        assert_eq!(kr_m.held_epochs(HUB), [(group.clone(), 1)]);

        let pending = |w: &World| {
            let mut kr = Keyring::new();
            kr.load_hub(&w.input()).unwrap();
            let client: Vec<Vec<String>> = kr
                .rotation_pending(HUB)
                .unwrap()
                .into_iter()
                .filter(|p| p.group == group)
                .map(|p| p.departed)
                .collect();
            let chain = json!({"chain": w.input()});
            let server = server_call("currentEpochs", chain).unwrap()["pendingRotation"].clone();
            let server = server.as_array().unwrap().contains(&json!(group));
            assert_eq!(!client.is_empty(), server, "client and server agree");
            client
        };
        assert!(pending(&w).is_empty(), "a manager may hold what they made");

        // Demoted to a role that neither manages nor claims, still in the hub.
        role(&mut w, "role_grant", &m, "role-plain");
        role(&mut w, "role_revoke", &m, "role-manager");
        assert_eq!(pending(&w), [[m.clone()]]);
        // A claimer who does not manage is entitled as a member.
        role(&mut w, "role_grant", &m, "role-responder");
        assert!(pending(&w).is_empty());
        // Out of the hub altogether.
        role(&mut w, "role_revoke", &m, "role-responder");
        role(&mut w, "role_revoke", &m, "role-plain");
        assert_eq!(pending(&w), [[m.clone()]]);

        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let seal = |kr: &Keyring| {
            kr.seal_tier(
                &doc("t"),
                Tier::Hub,
                b"after",
                std::slice::from_ref(&sms),
                &[],
            )
        };
        assert_eq!(seal(&kr_a).unwrap_err().code(), "rotation_pending");
        let link = kr_a
            .rotate_group(&admin, &a, &head_of(&ca), HUB, &sms, "removal", None)
            .unwrap()
            .link;
        w.b.links.push(link);
        kr_a.load_hub(&w.input()).unwrap();
        assert!(pending(&w).is_empty());
        let after = seal(&kr_a).unwrap();
        kr_m.load_hub(&w.input()).unwrap();
        assert_eq!(
            kr_m.open_tier(2, &doc("t"), Tier::Hub, &after.blob, &after.headers)
                .unwrap_err()
                .code(),
            "no_held_epoch"
        );
    }

    /// The device half: a signer outside the group who stays a manager but
    /// removes the device that may have made the epoch leaves it pending once
    /// a link of theirs acknowledges the removal.
    #[test]
    fn a_removed_device_of_a_signer_outside_the_group_makes_its_epoch_pending() {
        let (admin, admin2) = (device(1), device(2));
        let ca = with_second_device(&admin, &admin2);
        let a = pk(&admin);
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone()],
        };
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-responder", &["conversations:claim-sms"]),
            );
        let mut kr = Keyring::new();
        kr.load_hub(&w.input()).unwrap();
        let link = kr
            .rotate_group(
                &admin2,
                &a,
                &head_of(&ca),
                HUB,
                &purpose("perm:conversations:claim-sms"),
                "create",
                None,
            )
            .unwrap()
            .link;
        w.b.links.push(link);
        kr.load_hub(&w.input()).unwrap();
        assert!(kr.rotation_pending(HUB).unwrap().is_empty());

        let ca3 = without_device(&ca, &admin, &admin2);
        w.users[0] = ca3.clone();
        w.b.push(
            &admin,
            head_of(&ca3),
            bundle_body("role-dispatcher", &["calls:answer"]),
        );
        kr.load_hub(&w.input()).unwrap();
        let pending = kr.rotation_pending(HUB).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!((&pending[0].departed, pending[0].device), (&vec![a], true));
    }

    /// Escrow is a member of every group (#2961 Model 7), so replacing or
    /// removing the key is a removal from each, user groups included.
    #[test]
    fn replacing_or_removing_the_escrow_key_is_a_removal_from_every_group() {
        let admin = device(1);
        let (escrow1, escrow2) = (device(8), device(9));
        let a = pk(&admin);
        let ca = user_chain(&admin);
        let mut e = escrowed(&admin, &escrow1);
        let own = GroupRef {
            group: None,
            kind: Some("user".into()),
            subject: Some(a.clone()),
        };
        let link =
            e.kr.rotate_group(&admin, &a, &head_of(&ca), HUB, &own, "create", None)
                .unwrap()
                .link;
        let user_group = link.body["group"].as_str().unwrap().to_string();
        e.w.b.links.push(link);
        e.kr.load_hub(&e.w.input()).unwrap();
        let (more, _) =
            e.kr.pending_grants(&admin, &a, HUB, &index(&e.granted))
                .unwrap();
        e.granted.extend(more);
        let groups = BTreeSet::from([e.members.clone(), e.admin_group.clone(), user_group]);
        assert!(e.kr.rotation_pending(HUB).unwrap().is_empty());

        // The old key's holder opens every grant addressed to it while it can.
        let ctx = HubContext::verify(&e.w.input()).unwrap();
        let old_secrets: Vec<Zeroizing<[u8; 32]>> = e
            .granted
            .iter()
            .filter(|g| g.rkey_id == rkid(&escrow1))
            .map(|g| grants::open_grant(&ctx, g, &escrow1.kem_seed).unwrap())
            .collect();
        assert_eq!(old_secrets.len(), 3);

        let pending_now = |e: &Escrowed| -> BTreeMap<String, Vec<String>> {
            e.kr.rotation_pending(HUB)
                .unwrap()
                .into_iter()
                .map(|p| (p.group, p.departed))
                .collect()
        };
        let escrow_left = |groups: &BTreeSet<String>| -> BTreeMap<String, Vec<String>> {
            groups
                .iter()
                .map(|g| (g.clone(), vec![String::new()]))
                .collect()
        };
        let rotate_all = |e: &mut Escrowed| {
            for group in &groups {
                let link =
                    e.kr.rotate_group(
                        &admin,
                        &a,
                        &head_of(&ca),
                        HUB,
                        &by_id(group),
                        "removal",
                        None,
                    )
                    .unwrap()
                    .link;
                e.w.b.links.push(link);
                e.kr.load_hub(&e.w.input()).unwrap();
            }
        };
        let refs: Vec<GroupRef> = groups.iter().map(|g| by_id(g)).collect();
        let seal = |e: &Escrowed, id: &str| {
            e.kr.seal_tier(&doc(id), Tier::Hub, id.as_bytes(), &refs, &[])
        };
        // Whether `secret` opens the header of `sealed` addressed to `rid`.
        let opens = |id: &str, sealed: &SealedTier, secret: &[u8; 32]| {
            sealed.headers.iter().any(|h| {
                let reader = ReaderSecret {
                    format: 2,
                    sk: secret,
                };
                sealed::open_tier(2, &doc(id), Tier::Hub, &sealed.blob, h, &reader).is_ok()
            })
        };

        // Replaced: every group is pending, and refuses a sensitive write.
        e.w.b.push(&admin, head_of(&ca), escrow_set(&escrow2));
        e.kr.load_hub(&e.w.input()).unwrap();
        assert_eq!(pending_now(&e), escrow_left(&groups));
        assert_eq!(seal(&e, "stale").unwrap_err().code(), "rotation_pending");
        rotate_all(&mut e);
        assert!(pending_now(&e).is_empty());
        let (next, unreachable) =
            e.kr.pending_grants(&admin, &a, HUB, &index(&e.granted))
                .unwrap();
        assert!(unreachable.iter().all(|u| u.reason == "escrow_rotated"));
        let after = seal(&e, "after-replacement").unwrap();

        // The old key: no grant of a new epoch, and nothing it held opens the write.
        assert!(next.iter().all(|g| g.rkey_id != rkid(&escrow1)));
        for secret in &old_secrets {
            assert!(!opens("after-replacement", &after, secret));
        }
        // The new key: a grant of every new epoch, and it opens the write.
        let ctx = HubContext::verify(&e.w.input()).unwrap();
        let to_new: Vec<&Grant> = next
            .iter()
            .filter(|g| g.rkey_id == rkid(&escrow2))
            .collect();
        assert_eq!(
            to_new
                .iter()
                .map(|g| g.group.clone())
                .collect::<BTreeSet<_>>(),
            groups
        );
        for g in &to_new {
            assert!(grants::open_grant(&ctx, g, &escrow1.kem_seed).is_err());
            let secret = grants::open_grant(&ctx, g, &escrow2.kem_seed).unwrap();
            assert!(opens("after-replacement", &after, &secret));
        }

        // Removed outright: pending again, and the rotation names no escrow key.
        e.w.b
            .push(&admin, head_of(&ca), json!({"type": "escrow_set"}));
        e.kr.load_hub(&e.w.input()).unwrap();
        assert_eq!(pending_now(&e), escrow_left(&groups));
        let second_secrets: Vec<Zeroizing<[u8; 32]>> = to_new
            .iter()
            .map(|g| grants::open_grant(&ctx, g, &escrow2.kem_seed).unwrap())
            .collect();
        rotate_all(&mut e);
        assert!(pending_now(&e).is_empty());
        let gone = seal(&e, "after-removal").unwrap();
        for secret in &second_secrets {
            assert!(!opens("after-removal", &gone, secret));
        }
    }

    /// A user group's epochs are signed by its subject, who is the only one who
    /// may grant them: while they are out of the hub nobody can rotate it, and
    /// when they come back its grants are gone, so it is due a new epoch.
    #[test]
    fn a_departed_members_user_group_is_closed_until_they_return_and_rotate_it() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        assert_eq!(j.assignee(), "not_member");
        j.role(&admin, "role_grant");
        assert_eq!(j.assignee(), "no_user_group");
        let (kr_v, group) = j.own_user_group(&vol, "create");
        assert_eq!(j.assignee(), "ready");
        let (own, _) = kr_v.pending_grants(&vol, &j.v, HUB, &[]).unwrap();
        assert_eq!(own.len(), 1);

        j.role(&admin, "role_revoke");
        assert_eq!(j.assignee(), "not_member");
        // Not listed: nobody can sign it. Still refused to a sensitive write.
        assert!(j
            .kr
            .rotation_pending(HUB)
            .unwrap()
            .iter()
            .all(|p| p.group != group));
        assert_eq!(
            j.kr.seal_tier(&doc("t"), Tier::Hub, b"x", &[by_id(&group)], &[])
                .unwrap_err()
                .code(),
            "rotation_pending"
        );
        // A user group's subject is in it only while in the hub.
        let ctx = HubContext::verify(&j.w.input()).unwrap();
        assert_eq!(
            grants::verify_grant(&ctx, &own[0]).unwrap_err().code(),
            "grant_not_member"
        );

        // Back: the epoch from before they left is due a new one, theirs to sign.
        j.role(&admin, "role_grant");
        assert_eq!(j.assignee(), "awaiting_epoch");
        let due: Vec<RotationPending> =
            j.kr.rotation_pending(HUB)
                .unwrap()
                .into_iter()
                .filter(|p| p.group == group)
                .collect();
        assert_eq!(due.len(), 1);
        assert_eq!(
            (due[0].kind.as_str(), &due[0].departed),
            ("user", &vec![j.v.clone()])
        );
        j.own_user_group(&vol, "removal");
        assert_eq!(j.assignee(), "ready");
        assert!(j
            .kr
            .rotation_pending(HUB)
            .unwrap()
            .iter()
            .all(|p| p.group != group));
    }

    /// #3716 rulings 2 and 4, bounded by what the device's verified chain and
    /// the signed data it verified prove (the crypto review of #4034, F1;
    /// #4035). A server serves every header a re-wrap or an add is judged by,
    /// so it can fabricate a stale header naming any group, or offer any
    /// memberless group as "missed". The crate takes neither on the server's
    /// word:
    ///
    /// - `addReader` adds `admin`, or a group the signed reader set of the
    ///   generation whose `thread_key` tier it is names (ruling 4: the
    ///   responders group memberless at the mint). On a message sealed straight
    ///   to groups no responders group is added: nothing signed names its
    ///   thread's readers, and a generation proves only its own tier.
    /// - A re-wrap opens the tier through the header it replaces, or (ruling 2)
    ///   through another header of the tier when the target is `admin` or a
    ///   group the generation's verified signed set names. A fabricated header
    ///   naming an accomplice's user group is refused on every path.
    #[test]
    fn add_and_admin_rewrap_reach_only_provable_readers() {
        let (admin, resp, acc) = (device(1), device(3), device(5));
        let (ca, cr, cacc) = (user_chain(&admin), user_chain(&resp), user_chain(&acc));
        let (a, r, x) = (pk(&admin), pk(&resp), pk(&acc));
        let mut w = World {
            b: Builder::new(HUB),
            users: vec![ca.clone(), cr.clone(), cacc.clone()],
        };
        // The admin holds no claim permission: the responders group starts memberless.
        w.b.push(&admin, head_of(&ca), current_genesis_body(&a))
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-hub-admin", ADMIN_PERMS),
            )
            .push(
                &admin,
                head_of(&ca),
                bundle_body("role-responder", &["conversations:claim-sms"]),
            );
        let mut kr_a = Keyring::new();
        kr_a.load_hub(&w.input()).unwrap();
        let mut ids = Vec::new();
        for subject in ["admin", SMS] {
            let link = kr_a
                .rotate_group(
                    &admin,
                    &a,
                    &head_of(&ca),
                    HUB,
                    &purpose(subject),
                    "create",
                    None,
                )
                .unwrap()
                .link;
            ids.push(link.body["group"].as_str().unwrap().to_string());
            w.b.links.push(link);
            kr_a.load_hub(&w.input()).unwrap();
        }
        let (admins, sms) = (ids[0].clone(), ids[1].clone());
        let ctx = kr_a.ctx(HUB).unwrap();
        assert!(ctx.verified.memberless(ctx.group(&sms).unwrap()));
        let seal = |w: &World, id: &str, groups: &[GroupRef]| -> SealedTier {
            serde_json::from_value(
                server_step(
                    "sealFor",
                    json!({"chain": w.input(), "doc": message_doc(id), "tier": "message", "plaintextHex": "6869", "groups": groups, "inbound": true}),
                )
                .unwrap(),
            )
            .unwrap()
        };
        let queue = [by_id(&sms), by_id(&admins)];
        // Sealed while the responders group was memberless: admins only.
        let waiting = seal(&w, "m-waiting", &queue);
        assert_eq!(waiting.headers.len(), 1);
        let gen2 = kr_a
            .mint_thread(&admin, &a, HUB, "conv-1", 2, &queue)
            .unwrap();
        assert_eq!(gen2.sealed.headers.len(), 1);

        // The responder and the accomplice join; the first-member rotation grants them.
        for u in [&r, &x] {
            w.b.push(
                &admin,
                head_of(&ca),
                json!({"type": "role_grant", "user": u, "bundle": "role-responder"}),
            );
        }
        kr_a.load_hub(&w.input()).unwrap();
        let rotation = kr_a
            .rotate_group(
                &admin,
                &a,
                &head_of(&ca),
                HUB,
                &by_id(&sms),
                "first_member",
                None,
            )
            .unwrap();
        w.b.links.push(rotation.link.clone());
        kr_a.load_hub(&w.input()).unwrap();
        // Each joiner creates their own user group (§5.6).
        let own = |dev: &DeviceSecrets, user: &str, chain: &[SigchainLink], w: &mut World| {
            let mut kr = Keyring::new();
            kr.load_hub(&w.input()).unwrap();
            kr.adopt_grants(dev, HUB, &rotation.grants).unwrap();
            let target = GroupRef {
                group: None,
                kind: Some("user".into()),
                subject: Some(user.to_string()),
            };
            let rot = kr
                .rotate_group(dev, user, &head_of(chain), HUB, &target, "create", None)
                .unwrap();
            let group = rot.link.body["group"].as_str().unwrap().to_string();
            w.b.links.push(rot.link.clone());
            kr.load_hub(&w.input()).unwrap();
            kr.adopt_grants(dev, HUB, &rot.grants).unwrap();
            (kr, group)
        };
        let (mut kr_r, user_r) = own(&resp, &r, &cr, &mut w);
        let (kr_x, user_x) = own(&acc, &x, &cacc, &mut w);
        kr_r.load_hub(&w.input()).unwrap();
        kr_a.load_hub(&w.input()).unwrap();

        // --- addReader: `admin` only ---
        let add = |kr: &mut Keyring, tier: Tier, d: &DocRef, t: &SealedTier, to: &str| {
            kr.add_reader(2, d, tier, &t.headers, &by_id(to), None)
        };
        let gdoc = |gen: u32| DocRef {
            hub: HUB.into(),
            type_ref: "thread-key".into(),
            doc: "conv-1".into(),
            schema_version: gen,
            thread: None,
        };
        // The responders group was memberless at the seal and has members now.
        // Without a signed reader set naming it, nothing proves it is this
        // thread's channel's group: refused, on the message and on the
        // generation alike.
        for (tier, d, t) in [
            (Tier::Message, message_doc("m-waiting"), &waiting),
            (Tier::ThreadKey, gdoc(2), &gen2.sealed),
        ] {
            assert_eq!(
                add(&mut kr_a, tier, &d, t, &sms).unwrap_err().code(),
                "reader_not_declared",
                "a responders group is never added on the server's word (#4035)"
            );
        }
        // Ruling 4 (#4035): generation 2's signed reader set names the
        // responders group it was minted for while memberless, so the admin's
        // device proves it and adds its header; the responder then adopts the
        // generation through it.
        assert!(gen2.record.readers.as_ref().unwrap().contains(&sms));
        let proven_add = |kr: &mut Keyring, to: &str, g: &Generation| {
            kr.add_reader(
                2,
                &gdoc(2),
                Tier::ThreadKey,
                &gen2.sealed.headers,
                &by_id(to),
                Some(g),
            )
        };
        let sms_header = proven_add(&mut kr_a, &sms, &gen2).unwrap();
        assert_eq!(
            (sms_header.rid.as_str(), sms_header.hk),
            (sms.as_str(), HeaderKind::Group as u8)
        );
        let mut gen2_widened = gen2.clone();
        gen2_widened.sealed.headers.push(sms_header.clone());
        assert_eq!(kr_r.adopt_thread(HUB, &gen2_widened).unwrap(), 2);
        // The server asks the crate the same question (`generationReaders`):
        // the widened generation adopts and proves its signed set; one with a
        // header outside the set does not; one a header is deleted from still
        // adopts (adoption judges the signed set, not the served headers).
        let mut outside = gen2.clone();
        let mut foreign = gen2.sealed.headers[0].clone();
        foreign.rid = user_x.clone();
        outside.sealed.headers.push(foreign);
        let mut trimmed = gen2_widened.clone();
        trimmed.sealed.headers.retain(|h| h.rid != admins);
        let judged = server_step(
            "generationReaders",
            json!({"chain": w.input(), "generations": [gen2_widened, outside, trimmed]}),
        )
        .unwrap();
        let mut signed_set = vec![admins.clone(), sms.clone()];
        signed_set.sort();
        assert_eq!(
            judged["results"],
            json!([
                {"verifiedWithoutSecret": true, "readers": signed_set},
                {"verifiedWithoutSecret": false, "readers": null, "code": "thread_readers_mismatch"},
                {"verifiedWithoutSecret": true, "readers": signed_set},
            ])
        );
        // The pass's verdict is the crate's (`judgeTiers`, #4035 item 9).
        let epoch_of = |w: &World, g: &str| {
            let mut kr = Keyring::new();
            kr.load_hub(&w.input()).unwrap();
            let e = kr.ctx(HUB).unwrap().group(g).unwrap().epoch;
            e
        };
        let holdings = json!([
            {"group": admins, "epoch": epoch_of(&w, &admins), "owner": a},
            {"group": sms, "epoch": epoch_of(&w, &sms), "owner": r},
        ]);
        let judge = |caller: &str, manager: bool, tiers: Value| {
            server_step(
                "judgeTiers",
                json!({"chain": w.input(), "holdings": holdings, "caller": caller, "manager": manager, "tiers": tiers}),
            )
        };
        let gen_tier = |g: &Generation, provisional: Option<&Header>| {
            let mut t = json!({"source": "generation", "generation": g, "readers": queue});
            if let Some(p) = provisional {
                t["provisional"] = json!({"rid": p.rid, "epoch": p.epoch});
            }
            t
        };
        // Ruling 4: generation 2 (non-current) lacks the responders group its
        // signed set names: the admin is served the add, with the generation.
        let v = judge(&a, true, json!([gen_tier(&gen2, None)])).unwrap();
        let item = &v["verdicts"][0]["items"][0];
        assert_eq!(
            (item["kind"].as_str(), item["to"]["group"].as_str()),
            (Some("add"), Some(sms.as_str()))
        );
        assert_eq!(item["generation"]["record"], json!(gen2.record));
        // A device that does not manage roles is served nothing on it, and
        // nothing is counted for it.
        let v = judge(&r, false, json!([gen_tier(&gen2_widened, None)])).unwrap();
        assert_eq!(v["verdicts"][0]["items"], json!([]));
        assert_eq!(v["verdicts"][0]["waiting"], json!(0));
        // A generation tier carries its generation and no headers of its own.
        assert_eq!(
            judge(
                &a,
                true,
                json!([{"source": "generation", "headers": gen2.sealed.headers}])
            )
            .unwrap_err()
            .code(),
            "invalid_format"
        );
        // Item 8: an `admin` header a responder added is provisional. On a
        // signed generation, a role manager holding its epoch and reading the
        // tier through no other header is served its re-wrap through itself
        // with the generation: its crate re-wraps it only if the secret it
        // opens commits to the record. The honest header passes; a junk one
        // (a ciphertext of something else under the admin group's name) is
        // refused `decryption_failed`, and the device discards it.
        let admin_header = gen2_widened
            .sealed
            .headers
            .iter()
            .find(|h| h.rid == admins)
            .unwrap()
            .clone();
        let mut junk = sms_header.clone();
        junk.rid = admins.clone();
        junk.epoch = admin_header.epoch;
        for (provisional, verdict) in [(&admin_header, Ok(())), (&junk, Err("decryption_failed"))] {
            let mut g = gen2_widened.clone();
            g.sealed.headers = vec![provisional.clone(), sms_header.clone()];
            let v = judge(&a, true, json!([gen_tier(&g, Some(provisional))])).unwrap();
            let item = &v["verdicts"][0]["items"][0];
            assert_eq!(item["kind"], json!("rewrap"));
            assert_eq!(item["header"], json!(provisional));
            assert_eq!(item["replaces"], json!(provisional));
            assert_eq!(item["generation"]["record"], json!(g.record));
            let checked = kr_a.rewrap(
                2,
                &gdoc(2),
                Tier::ThreadKey,
                provisional,
                &by_id(&admins),
                None,
                Some(&g),
            );
            assert_eq!(
                checked.map(|_| ()).map_err(|e| e.code()),
                verdict,
                "a provisional admin header is re-wrapped only if it wraps the tier's key (#4035 item 8)"
            );
            // Without the generation nothing proves it: the plain re-wrap of
            // the junk header has nothing to check it against, so the pass
            // never serves one for a provisional header on a signed tier.
            // On a message tier (no signed reader set) it stays provisional.
            let v = judge(
                &a,
                true,
                json!([{"source": "message", "headers": [provisional, sms_header], "readers": queue, "provisional": {"rid": provisional.rid, "epoch": provisional.epoch}}]),
            )
            .unwrap();
            assert_eq!(v["verdicts"][0]["items"], json!([]));
        }
        // The write guard on a posted header is the crate's too
        // (`judgeHeaderWrite`, #4035 item 9). Generation 1 is unsigned: it
        // proves nothing beyond `admin`, so no item-8 check or discard and no
        // ruling-4 add is accepted on it (crypto review of #4089).
        let write = |caller: &str, manager: bool, w_: Value| {
            server_step(
                "judgeHeaderWrite",
                json!({"chain": w.input(), "holdings": holdings, "caller": caller, "manager": manager, "write": w_}),
            )
        };
        let href = |h: &Header| json!({"tier": h.tier, "hk": h.hk, "rid": h.rid, "epoch": h.epoch});
        let mut checked_gen = gen2_widened.clone();
        checked_gen.sealed.headers = vec![junk.clone(), sms_header.clone()];
        let mut unsigned = checked_gen.clone();
        unsigned.record.signer = None;
        // Item 8's discard of the junk provisional header: on a signed
        // generation the tier keeps only its other header and the record is
        // cleared; on the unsigned generation it is refused.
        let discard = |g: &Generation| json!({"source": "generation", "tier": gen_tier(g, Some(&junk)), "from": href(&junk)});
        assert_eq!(
            write(&a, true, discard(&checked_gen)).unwrap(),
            json!({"headers": [sms_header], "provisional": "clear"})
        );
        assert_eq!(
            write(&a, true, discard(&unsigned)).unwrap_err().code(),
            "reader_not_declared",
            "generation 1 is never checked, so nothing on it is discarded"
        );
        // Item 8's check: the provisional header re-wrapped through itself.
        let mut honest_gen = checked_gen.clone();
        honest_gen.sealed.headers = vec![admin_header.clone(), sms_header.clone()];
        let mut honest_unsigned = honest_gen.clone();
        honest_unsigned.record.signer = None;
        let check = |g: &Generation| json!({"source": "generation", "tier": gen_tier(g, Some(&admin_header)), "from": href(&admin_header), "to": admin_header});
        assert_eq!(
            write(&a, true, check(&honest_gen)).unwrap()["provisional"],
            json!("clear")
        );
        assert_eq!(
            write(&a, true, check(&honest_unsigned)).unwrap_err().code(),
            "rewrap_not_a_reader"
        );
        // Ruling 4's add of the responders group the signed set names: on the
        // signed generation, not on the unsigned one.
        let add_sms = |g: &Generation| json!({"source": "generation", "tier": gen_tier(g, None), "to": sms_header});
        let mut unsigned2 = gen2.clone();
        unsigned2.record.signer = None;
        assert_eq!(
            write(&a, true, add_sms(&gen2)).unwrap(),
            json!({"headers": [admin_header, sms_header], "provisional": "keep"})
        );
        assert_eq!(
            write(&a, true, add_sms(&unsigned2)).unwrap_err().code(),
            "reader_not_declared"
        );
        // A device without `hubs:manage-members`: the `admin` add only, which
        // is recorded provisional; any other write is refused.
        let mut lacking = gen2_widened.clone();
        lacking.sealed.headers = vec![sms_header.clone()];
        assert_eq!(
            write(&r, false, json!({"source": "generation", "tier": gen_tier(&lacking, None), "to": admin_header})).unwrap(),
            json!({"headers": [sms_header, admin_header], "provisional": "set"})
        );
        assert_eq!(
            write(&r, false, check(&honest_gen)).unwrap_err().code(),
            "rewrap_not_a_reader"
        );
        // The current generation is never changed in place; a tier the server
        // no longer holds, or a `from` it no longer stores, writes nothing.
        let mut current = gen_tier(&gen2, None);
        current["current"] = json!(true);
        assert_eq!(
            write(
                &a,
                true,
                json!({"source": "generation", "tier": current, "to": sms_header})
            )
            .unwrap_err()
            .code(),
            "thread_generation_current"
        );
        assert_eq!(
            write(&a, true, json!({"source": "generation", "to": sms_header})).unwrap(),
            json!({"headers": null, "provisional": "keep"})
        );
        assert_eq!(
            write(&a, true, discard(&lacking)).unwrap(),
            json!({"headers": null, "provisional": "keep"})
        );
        // Never a group the signed set leaves out: the accomplice's user group
        // or the responder's own, whatever the server serves.
        for to in [&user_x, &user_r] {
            assert_eq!(
                proven_add(&mut kr_a, to, &gen2).unwrap_err().code(),
                "reader_not_declared"
            );
        }
        // A record whose reader set a server rewrote no longer verifies.
        let mut rewritten = gen2.clone();
        rewritten.record.readers = Some(thread_key::canonical_readers([
            admins.as_str(),
            user_x.as_str(),
        ]));
        assert_eq!(
            proven_add(&mut kr_a, &user_x, &rewritten)
                .unwrap_err()
                .code(),
            "thread_bad_signature"
        );
        // The accomplice, a hub member, validly signs a record over generation
        // 2's PUBLIC key naming their own user group, at a head where they are
        // its member: it verifies, and the real tier's headers sit inside it.
        // But the secret the admin opens commits to the record its minter
        // signed, not this one, so it does not open under it: no proof, and no
        // adoption — the accomplice's record is never what a reader holds.
        let accomplice_rec = Generation {
            record: thread_key::sign_record_with_readers(
                HUB,
                &gen2.record,
                &acc.signing_key(),
                &x,
                kr_a.ctx(HUB).unwrap().head(),
                &head_of(&cacc),
                &thread_key::canonical_readers([admins.as_str(), user_x.as_str()]),
            ),
            sealed: gen2.sealed.clone(),
        };
        {
            let ctx = kr_a.ctx(HUB).unwrap();
            thread_key::verify_record(ctx, &accomplice_rec.record, 2).unwrap();
            thread_key::check_signer_reads(ctx, &accomplice_rec).unwrap();
        }
        assert_eq!(
            proven_add(&mut kr_a, &user_x, &accomplice_rec)
                .unwrap_err()
                .code(),
            "decryption_failed"
        );
        // The admin holds the tier's admin header, which sits inside the
        // accomplice's reader set, so adoption gets as far as the open.
        assert_eq!(
            kr_a.adopt_thread(HUB, &accomplice_rec).unwrap_err().code(),
            "decryption_failed",
            "an adopting keyring refuses the accomplice's record (#4035 F1)"
        );
        assert_eq!(kr_a.adopt_thread(HUB, &gen2).unwrap(), 2);
        // A generation proves its own tier only: never a message of its thread.
        assert_eq!(
            kr_a.add_reader(
                2,
                &message_doc("m-waiting"),
                Tier::Message,
                &waiting.headers,
                &by_id(&sms),
                Some(&gen2)
            )
            .unwrap_err()
            .code(),
            "reader_not_declared"
        );
        // The mirror: a tier with no admin header gets one from a responder.
        let responders_only = seal(&w, "m-no-admin", &[by_id(&sms)]);
        assert_eq!(responders_only.headers.len(), 1);
        let ah = add(
            &mut kr_r,
            Tier::Message,
            &message_doc("m-no-admin"),
            &responders_only,
            &admins,
        )
        .unwrap();
        assert_eq!(ah.rid, admins);
        assert_eq!(
            kr_a.open_tier(
                2,
                &message_doc("m-no-admin"),
                Tier::Message,
                &responders_only.blob,
                &[ah]
            )
            .unwrap()
            .as_slice(),
            b"hi"
        );
        assert_eq!(
            add(
                &mut kr_r,
                Tier::Message,
                &message_doc("m-waiting"),
                &waiting,
                &admins
            )
            .unwrap_err()
            .code(),
            "reader_present"
        );
        // A server rewriting the opener header's head (to another real link,
        // so the fork check passes) gets nothing wrapped: the head is in the
        // header's AAD, so the forged header opens to no DEK.
        let mut forged = responders_only.clone();
        forged.headers[0].head = waiting.headers[0].head.clone();
        assert_ne!(forged.headers[0].head, responders_only.headers[0].head);
        assert_eq!(
            add(
                &mut kr_r,
                Tier::Message,
                &message_doc("m-no-admin"),
                &forged,
                &admins
            )
            .unwrap_err()
            .code(),
            "decryption_failed"
        );
        // Neither another purpose group nor a user group is ever added.
        for to in [&user_r, &user_x] {
            assert_eq!(
                add(
                    &mut kr_r,
                    Tier::Message,
                    &message_doc("m-no-admin"),
                    &responders_only,
                    to
                )
                .unwrap_err()
                .code(),
                "reader_not_declared"
            );
        }

        // --- a re-wrap opens through the header it replaces ---
        // A fabricated stale header: a copy of the admin header renamed to
        // `rid`, at an epoch nobody holds. Without `via`, no other header
        // stands in for the one being re-wrapped: nothing is wrapped to a
        // foreign channel's responders group, this channel's, or an
        // accomplice's user group, on a message or a generation alike.
        let fabricate = |t: &SealedTier, rid: &str| -> Header {
            let mut h = t.headers[0].clone();
            assert_eq!(h.rid, admins);
            h.rid = rid.to_string();
            h.epoch = 99;
            h
        };
        for (tier, d, t) in [
            (Tier::Message, message_doc("m-waiting"), &waiting),
            (Tier::ThreadKey, gdoc(2), &gen2.sealed),
        ] {
            for rid in [&sms, &user_x, &user_r] {
                assert_eq!(
                    kr_a.rewrap(2, &d, tier, &fabricate(t, rid), &by_id(rid), None, None)
                        .unwrap_err()
                        .code(),
                    "no_held_epoch",
                    "a re-wrap to {rid} needs that header's own secret"
                );
            }
        }
        // --- ruling 2 (#4035): through another header, to a provable reader ---
        let admin_h = &gen2.sealed.headers[0];
        assert_eq!(admin_h.rid, admins);
        let via = |kr: &Keyring,
                   d: &DocRef,
                   tier: Tier,
                   h: &Header,
                   to: &str,
                   v: &Header,
                   g: Option<&Generation>| {
            kr.rewrap(2, d, tier, h, &by_id(to), Some(v), g)
        };
        // The admin re-wraps generation 2's stale responders header through its
        // admin header: the generation's verified signed set names the group.
        let stale_sms = fabricate(&gen2.sealed, &sms);
        let moved_sms = via(
            &kr_a,
            &gdoc(2),
            Tier::ThreadKey,
            &stale_sms,
            &sms,
            admin_h,
            Some(&gen2),
        )
        .unwrap();
        assert_eq!(moved_sms.rid, sms);
        let mut gen2_rewrapped = gen2.clone();
        gen2_rewrapped.sealed.headers.push(moved_sms);
        assert_eq!(kr_r.adopt_thread(HUB, &gen2_rewrapped).unwrap(), 2);
        // A header to a group outside the signed set is the server's fabrication.
        for rid in [&user_x, &user_r] {
            assert_eq!(
                via(
                    &kr_a,
                    &gdoc(2),
                    Tier::ThreadKey,
                    &fabricate(&gen2.sealed, rid),
                    rid,
                    admin_h,
                    Some(&gen2)
                )
                .unwrap_err()
                .code(),
                "thread_readers_mismatch"
            );
        }
        // …and the accomplice's record over the public key proves nothing:
        // the secret commits to the minter's record, so it does not open.
        assert_eq!(
            via(
                &kr_a,
                &gdoc(2),
                Tier::ThreadKey,
                &fabricate(&gen2.sealed, &user_x),
                &user_x,
                admin_h,
                Some(&accomplice_rec)
            )
            .unwrap_err()
            .code(),
            "decryption_failed"
        );
        // Without the record, or on a message (a generation proves its own
        // tier only), a responders target is not provable through `admin`.
        assert_eq!(
            via(
                &kr_a,
                &gdoc(2),
                Tier::ThreadKey,
                &stale_sms,
                &sms,
                admin_h,
                None
            )
            .unwrap_err()
            .code(),
            "reader_not_declared"
        );
        let w_admin = &waiting.headers[0];
        for rec in [None, Some(&gen2)] {
            assert_eq!(
                via(
                    &kr_a,
                    &message_doc("m-waiting"),
                    Tier::Message,
                    &fabricate(&waiting, &sms),
                    &sms,
                    w_admin,
                    rec
                )
                .unwrap_err()
                .code(),
                "reader_not_declared"
            );
        }
        // The admin same-group replacement: a stale `admin` header nobody
        // holds is re-wrapped through another header of the tier — admins
        // read every tier, so the target needs no further proof. A responder
        // does it on a message sealed to both groups.
        let both = seal(&w, "m-both", &[by_id(&sms), by_id(&admins)]);
        assert_eq!(both.headers.len(), 2);
        let (b_sms, b_admin) = if both.headers[0].rid == sms {
            (&both.headers[0], &both.headers[1])
        } else {
            (&both.headers[1], &both.headers[0])
        };
        let mut stale_admin = b_admin.clone();
        stale_admin.epoch = 99;
        let replaced = via(
            &kr_r,
            &message_doc("m-both"),
            Tier::Message,
            &stale_admin,
            &admins,
            b_sms,
            None,
        )
        .unwrap();
        assert_eq!(replaced.rid, admins);
        assert_eq!(
            kr_a.open_tier(
                2,
                &message_doc("m-both"),
                Tier::Message,
                &both.blob,
                &[replaced]
            )
            .unwrap()
            .as_slice(),
            b"hi"
        );
        // `via` reaches thread content only: a hub-tier document sealed to the
        // accomplice's user group is never re-wrapped to admin through it.
        let own_doc = kr_x
            .seal_tier(&doc("own-hub"), Tier::Hub, b"x", &[by_id(&user_x)], &[])
            .unwrap();
        let mut fake_admin = own_doc.headers[0].clone();
        fake_admin.rid = admins.clone();
        assert_eq!(
            via(
                &kr_x,
                &doc("own-hub"),
                Tier::Hub,
                &fake_admin,
                &admins,
                &own_doc.headers[0],
                None
            )
            .unwrap_err()
            .code(),
            "reader_not_declared"
        );
        // `via` naming the re-wrapped header's own group is not another header.
        assert_eq!(
            via(
                &kr_r,
                &message_doc("m-both"),
                Tier::Message,
                b_sms,
                &sms,
                b_sms,
                None
            )
            .unwrap_err()
            .code(),
            "invalid_format"
        );

        // The member path is unchanged: the accomplice re-wraps a header of
        // their own group, which they open themselves, and nothing else.
        let to_x = kr_x
            .seal_tier(&doc("own"), Tier::Hub, b"x", &[by_id(&user_x)], &[])
            .unwrap();
        let moved = kr_x
            .rewrap(
                2,
                &doc("own"),
                Tier::Hub,
                &to_x.headers[0],
                &by_id(&user_x),
                None,
                None,
            )
            .unwrap();
        assert_eq!(moved.rid, user_x);

        // --- #3716 ruling 3's move waits for #4035 (round 4, F1) ---
        // A message sealed to generation 2 (admins only). A lying server's
        // move item names the accomplice as the thread's assignee, and the
        // admin's device mints generation 3 for those readers: minting seals a
        // FRESH secret and wraps no existing content, so it is not refused.
        let mdoc = message_doc("m-thread");
        let msg = kr_a
            .seal_tier(
                &mdoc,
                Tier::Message,
                b"history",
                &[],
                std::slice::from_ref(&gen2.record),
            )
            .unwrap();
        assert_eq!(msg.headers.len(), 1);
        assert_eq!(msg.headers[0].hk, HeaderKind::Thread as u8);
        let gen3 = kr_a
            .mint_thread(
                &admin,
                &a,
                HUB,
                "conv-1",
                3,
                &[by_id(&admins), by_id(&user_x)],
            )
            .unwrap();
        // Moving the message to it would wrap its key to the accomplice: the
        // op takes no `toThread`, with or without `to`, so nothing is wrapped.
        for req in [
            json!({"format": 2, "doc": mdoc, "tier": "message", "header": msg.headers[0], "toThread": gen3.record}),
            json!({"format": 2, "doc": mdoc, "tier": "message", "header": msg.headers[0], "to": by_id(&admins), "toThread": gen3.record}),
        ] {
            assert_eq!(
                call(&mut kr_a, &admin, &a, "rewrap", req)
                    .unwrap_err()
                    .code(),
                "invalid_format"
            );
        }
        // The accomplice reads generation 3 and still not the message.
        let mut kr_x = kr_x;
        kr_x.load_hub(&w.input()).unwrap();
        assert_eq!(kr_x.adopt_thread(HUB, &gen3).unwrap(), 3);
        assert_eq!(
            kr_x.open_tier(2, &mdoc, Tier::Message, &msg.blob, &msg.headers)
                .unwrap_err()
                .code(),
            "no_held_epoch"
        );
        // The one rule every wrap of existing content meets: opened through
        // the admin header, the key goes to `admin`, that header's own group,
        // or a group a verified signed reader set names — never to a thread
        // generation, never to another group.
        let ctx = kr_a.ctx(HUB).unwrap();
        let opened = &waiting.headers[0];
        assert_eq!(opened.rid, admins);
        let signed = gen2.record.readers.clone().unwrap();
        check_provable_target(ctx, opened, &ctx.current_recipient(&admins).unwrap(), None).unwrap();
        check_provable_target(
            ctx,
            opened,
            &ctx.current_recipient(&sms).unwrap(),
            Some(&signed),
        )
        .unwrap();
        for (r, set) in [
            (ctx.current_recipient(&user_x).unwrap(), None),
            (
                ctx.current_recipient(&user_x).unwrap(),
                Some(signed.as_slice()),
            ),
            (ctx.current_recipient(&sms).unwrap(), None),
            (
                thread_key::client_thread_recipient(ctx, &gen3.record, CRYPTO_FORMAT_CURRENT)
                    .unwrap(),
                Some(signed.as_slice()),
            ),
        ] {
            assert_eq!(
                check_provable_target(ctx, opened, &r, set)
                    .unwrap_err()
                    .code(),
                "reader_not_declared"
            );
        }
        // A header's own group is provable through that header.
        check_provable_target(
            ctx,
            &to_x.headers[0],
            &ctx.current_recipient(&user_x).unwrap(),
            None,
        )
        .unwrap();
    }

    /// A restore (#3729): the server lost a `group_epoch` link and its grants,
    /// and the link came back through a replay without them. The grant index
    /// is what says so — computed when asked, never a mark on the link.
    fn restored_index(j: &Joinable, admin: &DeviceSecrets) -> Vec<GrantIndex> {
        let (grants, _) = j.kr.pending_grants(admin, &j.a, HUB, &[]).unwrap();
        index(&grants)
    }

    /// Rules 2 and 3: an epoch the grant index leaves unheld is sealed to by
    /// nothing — on the client and in the server's `sealFor` and
    /// `currentEpochs` — and its group is rotation pending with reason
    /// `restore`, the one reason the chain cannot check, because nothing on
    /// the chain makes it due. The rotation lands, and the new epoch is
    /// sealed to and read by the members again.
    #[test]
    fn an_unheld_epoch_is_sealed_to_by_nothing_and_rotated_with_restore() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        j.role(&admin, "role_grant");
        let held = restored_index(&j, &admin);
        let members = j.members.clone();

        // Held: nothing pending, the seal is written.
        j.kr.judge_grant_index(HUB, &held).unwrap();
        assert!(j.kr.rotation_pending(HUB).unwrap().is_empty());
        // Held by any current member is held: the volunteer's grant alone —
        // the signer's lost, say a device it removed — keeps it sealable.
        let vol_rkey = grants::rkey_id(2, &hex::encode(vol.kem_pubkey())).unwrap();
        let vol_only: Vec<GrantIndex> = held
            .iter()
            .filter(|i| i.rkey_id == vol_rkey)
            .cloned()
            .collect();
        assert_eq!(vol_only.len(), 1);
        j.kr.judge_grant_index(HUB, &vol_only).unwrap();
        assert!(j.kr.rotation_pending(HUB).unwrap().is_empty());
        j.kr.seal_tier(&doc("t0"), Tier::Hub, b"x", &[purpose("members")], &[])
            .unwrap();

        // The index lost the epoch's grants.
        j.kr.judge_grant_index(HUB, &[]).unwrap();
        let pending = j.kr.rotation_pending(HUB).unwrap();
        assert_eq!(pending.len(), 1, "{pending:?}");
        assert_eq!(
            (pending[0].group.as_str(), pending[0].reason.as_str()),
            (members.as_str(), "restore")
        );
        assert!(pending[0].departed.is_empty() && pending[0].first_members.is_empty());
        assert_eq!(
            j.kr.seal_tier(&doc("t1"), Tier::Hub, b"x", &[purpose("members")], &[])
                .unwrap_err()
                .code(),
            "epoch_unheld"
        );
        // The verdict survives a reload of the same chain.
        j.kr.load_hub(&j.w.input()).unwrap();
        assert_eq!(
            j.kr.seal_tier(&doc("t1"), Tier::Hub, b"x", &[purpose("members")], &[])
                .unwrap_err()
                .code(),
            "epoch_unheld"
        );

        // The server: `currentEpochs` names it, `sealFor` refuses it, and a
        // caller's inbound message with no other reader is refused by name.
        let chain = j.w.input();
        let epochs = server_call("currentEpochs", json!({"chain": chain, "existing": []})).unwrap();
        assert_eq!(epochs["unheld"], json!([members]));
        let held_epochs =
            server_call("currentEpochs", json!({"chain": chain, "existing": held})).unwrap();
        assert_eq!(held_epochs["unheld"], json!([]));
        let seal = |existing: Value, inbound: bool| {
            server_seal_for(
                json!({"chain": chain, "doc": doc("t2"), "tier": if inbound { "message" } else { "hub" },
                       "groups": [purpose("members")], "inbound": inbound, "existing": existing}),
                b"x",
            )
        };
        assert_eq!(seal(json!([]), false).unwrap_err().code(), "epoch_unheld");
        assert_eq!(seal(json!([]), true).unwrap_err().code(), "epoch_unheld");
        seal(json!(held), false).unwrap();
        assert_eq!(
            server_call("mintThreadGen1", json!({"chain": chain, "thread": "th", "readers": [purpose("members")], "existing": []}))
                .unwrap_err()
                .code(),
            "epoch_unheld"
        );

        // The rotation signs `restore`, and the verifier takes it.
        let rotation =
            j.kr.rotate_group(
                &admin,
                &j.a,
                &head_of(&j.ca),
                HUB,
                &by_id(&members),
                &pending[0].reason,
                None,
            )
            .unwrap();
        j.w.b.links.push(rotation.link.clone());
        j.kr.load_hub(&j.w.input()).unwrap();
        assert_eq!(rotation.link.body["reason"], "restore");
        assert!(j.kr.rotation_pending(HUB).unwrap().is_empty());
        let new =
            j.kr.seal_tier(&doc("t3"), Tier::Hub, b"new", &[purpose("members")], &[])
                .unwrap();
        assert_eq!(new.headers[0].epoch, 2);
        let mut kr_v = Keyring::new();
        kr_v.load_hub(&j.w.input()).unwrap();
        let (adopted, alerts) = kr_v.adopt_grants(&vol, HUB, &rotation.grants).unwrap();
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(adopted, vec![(members.clone(), 2)]);
        assert_eq!(
            &*kr_v
                .open_tier(2, &doc("t3"), Tier::Hub, &new.blob, &new.headers)
                .unwrap(),
            b"new"
        );
    }

    /// The #4024 review's constraint (a): an unheld epoch whose group the
    /// chain also makes due — here a departure — is listed once, with the
    /// cause the chain derives, because the verifier refuses `restore`
    /// whenever a cause applies.
    #[test]
    fn an_unheld_epoch_with_a_cause_signs_the_cause_never_restore() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        j.role(&admin, "role_grant");
        j.kr.judge_grant_index(HUB, &[]).unwrap();
        j.role(&admin, "role_revoke");
        let pending = j.kr.rotation_pending(HUB).unwrap();
        assert_eq!(pending.len(), 1, "{pending:?}");
        assert_eq!(pending[0].reason, "removal");
        assert_eq!(
            j.kr.rotate_group(
                &admin,
                &j.a,
                &head_of(&j.ca),
                HUB,
                &by_id(&j.members),
                "restore",
                None
            )
            .unwrap_err()
            .code(),
            "chain_invalid_body"
        );
        j.kr.rotate_group(
            &admin,
            &j.a,
            &head_of(&j.ca),
            HUB,
            &by_id(&j.members),
            &pending[0].reason,
            None,
        )
        .unwrap();
    }

    /// Rule 9: a user group is rotated only by its subject's device, so the
    /// subject's own job finds its unheld epoch due, and signs `restore`.
    #[test]
    fn an_unheld_own_user_group_is_due_to_its_subject() {
        let (admin, vol) = (device(1), device(3));
        let mut j = Joinable::new(&admin, &vol);
        j.role(&admin, "role_grant");
        let (mut kr_v, group) = j.own_user_group(&vol, "create");
        let (own, _) = kr_v.pending_grants(&vol, &j.v, HUB, &[]).unwrap();
        let v = j.v.clone();
        let due = |kr: &mut Keyring, existing: &[GrantIndex]| -> Vec<RotationPending> {
            let answer = call(
                kr,
                &vol,
                &v,
                "rotationPending",
                json!({"hub": HUB, "existing": existing}),
            )
            .unwrap();
            serde_json::from_value::<Vec<Value>>(answer["pending"].clone())
                .unwrap()
                .into_iter()
                .filter(|p| p["group"] == group)
                .map(|p| RotationPending {
                    group: p["group"].as_str().unwrap().into(),
                    kind: p["kind"].as_str().unwrap().into(),
                    subject: p["subject"].as_str().unwrap().into(),
                    epoch: p["epoch"].as_u64().unwrap(),
                    departed: vec![],
                    device: false,
                    first_members: vec![],
                    reason: p["reason"].as_str().unwrap().into(),
                    trigger: None,
                    member_signable: false,
                })
                .collect()
        };
        // The members epoch is held by the admin's grants; only the user group's is in question.
        let mut existing = restored_index(&j, &admin);
        existing.extend(index(&own));
        assert!(due(&mut kr_v, &existing).is_empty());
        existing.retain(|i| i.group != group);
        let pending = due(&mut kr_v, &existing);
        assert_eq!(pending.len(), 1);
        assert_eq!(
            (pending[0].kind.as_str(), pending[0].reason.as_str()),
            ("user", "restore")
        );
        j.own_user_group(&vol, "restore");
    }

    /// #3729 F1: a device removal its hub has not acknowledged is a `device`
    /// cause for the subject's own user group, and a cause always beats
    /// `restore`. With the user group's epoch also unheld — the server left
    /// its grants out of the index — the pending list still says `device`,
    /// and the verifier refuses the `restore` that would launder the removal
    /// the rotation's own link pins.
    #[test]
    fn an_unheld_own_user_group_with_a_device_removal_signs_device_never_restore() {
        let (admin, vol, vol2) = (device(1), device(3), device(4));
        let mut j = Joinable::new(&admin, &vol);
        j.cv = with_second_device(&vol, &vol2);
        j.w.users[1] = j.cv.clone();
        j.kr.load_hub(&j.w.input()).unwrap();
        j.role(&admin, "role_grant");
        let (mut kr_v, group) = j.own_user_group(&vol, "create");
        // Vol's first device removes the second; no hub link pins it yet.
        j.cv = without_device(&j.cv, &vol, &vol2);
        j.w.users[1] = j.cv.clone();
        kr_v.load_hub(&j.w.input()).unwrap();
        // The members epoch is held by the admin's grants; the user group's
        // grants are left out, so its epoch is unheld.
        let existing = restored_index(&j, &admin);
        let v = j.v.clone();
        let answer = call(
            &mut kr_v,
            &vol,
            &v,
            "rotationPending",
            json!({"hub": HUB, "existing": existing}),
        )
        .unwrap();
        let listed: Vec<&Value> = answer["pending"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| p["group"] == group)
            .collect();
        assert_eq!(listed.len(), 1, "{answer}");
        assert_eq!(listed[0]["reason"], "device", "{answer}");
        assert_eq!(listed[0]["device"], true, "{answer}");
        assert!(kr_v
            .ctx(HUB)
            .unwrap()
            .unheld_pairs()
            .iter()
            .any(|(g, _)| *g == group));
        let target = GroupRef {
            group: None,
            kind: Some("user".into()),
            subject: Some(v.clone()),
        };
        for wrong in ["restore", "schedule"] {
            assert_eq!(
                kr_v.rotate_group(&vol, &v, &head_of(&j.cv), HUB, &target, wrong, None)
                    .unwrap_err()
                    .code(),
                "chain_invalid_body",
                "{wrong}"
            );
        }
        kr_v.rotate_group(&vol, &v, &head_of(&j.cv), HUB, &target, "device", None)
            .unwrap();
    }

    /// An epoch that names an escrow key is unheld without its escrow grant,
    /// however many members hold it: a replayed epoch topped up with member
    /// grants alone must not escape the escrow rule the append enforces.
    #[test]
    fn an_epoch_missing_its_escrow_grant_is_unheld() {
        let (admin, escrow) = (device(1), device(9));
        let mut e = escrowed(&admin, &escrow);
        e.kr.judge_grant_index(HUB, &index(&e.granted)).unwrap();
        assert!(e.kr.rotation_pending(HUB).unwrap().is_empty());
        let escrow_id = rkid(&escrow);
        let without_escrow: Vec<Grant> = e
            .granted
            .iter()
            .filter(|g| !(g.group == e.members && g.rkey_id == escrow_id))
            .cloned()
            .collect();
        e.kr.judge_grant_index(HUB, &index(&without_escrow))
            .unwrap();
        let pending = e.kr.rotation_pending(HUB).unwrap();
        assert_eq!(pending.len(), 1, "{pending:?}");
        assert_eq!(
            (pending[0].group.as_str(), pending[0].reason.as_str()),
            (e.members.as_str(), "restore")
        );
    }
}
