/**
 * The review volley's router (spec §5.2, amendments A2, A4, A5, A6): a pure,
 * table-driven function from one event and the PR's state to the actions the
 * daemon runs. No I/O; every decision is here, in code, and unit-tested.
 *
 * Contract with the caller:
 *  - `st` is the PR's state AFTER the event's facts are recorded (the poller's
 *    new snapshot): `head` is the new head, threads show the reply or the
 *    resolution, and a submitted review is already the expert's `lastOpinion`.
 *    Only the router's own decisions (carry, escalation, rounds) are not yet in it.
 *  - `changed` is, for `head_moved` and `author_pushed`, the paths whose own-diff
 *    patch ids differ between the event's old and new heads (`changedSince`,
 *    rangediff.ts). `undefined` means they could not be computed: the router then
 *    carries nothing and re-reviews every previously approved expert in full.
 *  - Executing a `followup` counts one round for its expert. The router emits at
 *    most one `followup` per expert per event, so a batch of threads is one round.
 *
 * What the router never does (A2): arm, enable auto-merge or enqueue. A green
 * gate means "reviewed"; arming stays with queue-feed / automerge.
 */
import type { CComment } from './protocol.js'
import { carries, changedSince } from './rangediff.js'
import { SUMMON_LABEL_PREFIX, concernsExpert, type Expert } from './roster.js'

/** Author-respond cycles per (PR, expert) before the volley stops and escalates (§5.2: N, default 3). */
export const MAX_ROUNDS = 3

/** Who did something, as the poller resolved the login. `unknown` is anyone
 *  else: their text is never a command (§7, Review Focus 4). An `expert` whose
 *  name the roster does not hold counts as unknown. */
export type Actor =
  | { kind: 'expert'; name: string }
  | { kind: 'author' }
  | { kind: 'operator' }
  | { kind: 'unknown'; login: string }

/** An opinionated review state (§8). COMMENTED is not one: every reply makes one. */
export type OpinionState = 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED'

export type VolleyEvent =
  | { kind: 'opened' }
  | { kind: 'ready_for_review' }
  | { kind: 'head_moved'; old: string; new: string }
  /** A push the daemon itself made (A6): `sha` is recorded in the store with
   *  the threads it addresses. `old` is the head it was pushed onto. */
  | { kind: 'author_pushed'; old: string; sha: string; threads: string[] }
  | { kind: 'queue_entered' }
  | { kind: 'queue_left' }
  | { kind: 'review_submitted'; by: Actor; state: OpinionState | 'COMMENTED' }
  /** `comment` is null when the reply is not a well-formed Conventional Comment. */
  | { kind: 'thread_reply'; thread: string; by: Actor; comment: CComment | null }
  | { kind: 'thread_resolved'; thread: string; by: Actor }
  /** `by` is the labeller, from the labeled event's actor. */
  | { kind: 'label_added'; label: string; by: Actor }
  | { kind: 'command'; expert: string; by: Actor }
  | { kind: 'reaction_fp'; commentId: string }
  | { kind: 'closed' }
  /** A merge-queue entry's group sha, for the entry's own PR `pr` (§8, A4). */
  | { kind: 'merge_group'; sha: string; pr: number }

/**
 * How an expert came to be selected (ruling R15). Only an expert its own paths
 * selected (`globs`, `always`) can carry an approval over a change that misses
 * those paths; one summoned by a `review:x` label, a `/review x` command or the
 * crypto description trigger carries only over an empty change.
 */
export type SelectedBy = 'globs' | 'always' | 'label' | 'command' | 'description'

export interface ExpertState {
  selected: boolean
  selectedBy: SelectedBy
  /** The expert's latest opinionated review. `base` is the resolved merge-base
   *  commit sha (never a branch name) and `patchIds` the per-path ids of
   *  `base...sha` (A5). */
  lastOpinion?: { state: OpinionState; sha: string; base: string; patchIds: Record<string, string> }
  /** The latest head `lastOpinion` was carried to; cleared when a new opinion is recorded. */
  carriedTo?: string
  /** The head a `review` was queued for, set by the executor when it queues
   *  one and cleared when that review is posted (any state) or fails (the
   *  executor retries a failed one with backoff). While set, the
   *  approve rule waits: a follow-up alone never approves a head that still
   *  owes an incremental review. */
  reviewPending?: string
  /**
   * The sha the expert's latest review job RAN AGAINST (not the head when it
   * posted). Contract for the executor (Task 13):
   *  - set only by a review job that finished judging and produced a valid
   *    result (any state, COMMENT included), or by the approve rule's APPROVE;
   *    a failed or aborted job never sets it;
   *  - it never moves backwards;
   *  - recording a DISMISSED opinion clears it (and `carriedTo`), and a review
   *    queued before the dismissal never sets it afterwards.
   * Every incremental review is anchored at it (`judgedSha`), so a review job
   * always covers everything since the last judged head, and a review that
   * ran on the head covers it for the approve rule.
   */
  lastReviewed?: string
  rounds: number
  /** Terminal until an operator `/review x` or a `review:x` label resets it. */
  escalated: boolean
}

export interface ThreadState {
  id: string
  expert: string
  blocking: boolean
  resolved: boolean
  outdated: boolean
  lastBy: 'expert' | 'author' | 'operator'
  path: string
  /** Who resolved it; undefined while unresolved. Only the thread's own
   *  expert or the operator can clear a blocking thread by resolving it. */
  resolvedBy: Actor | undefined
  /** The PR head sha when it was resolved (the poller fills it). */
  resolvedAt?: string
}

/**
 * A blocking finding with no diff line (an injection in the PR body, a hidden
 * binary): it has no thread to keep it open, so the store holds it per (PR,
 * expert, finding) until that expert clears it in a follow-up that names it,
 * or the operator clears it. Until then it blocks like an unresolved
 * blocking thread, in the approve rule and in the gate.
 */
export interface PrBlock {
  expert: string
  /** Stable id of the finding (`prBlockId`). */
  finding: string
  subject: string
  path?: string
  /** The head it was last raised on; a block raised on another head than
   *  the current one is re-judged once the expert has judged the head (I3). */
  sha?: string
}

export interface PrState {
  pr: number
  head: string
  draft: boolean
  authorKind: 'fleet' | 'operator' | 'bot' | 'other'
  experts: Record<string, ExpertState>
  threads: ThreadState[]
  /** Tokens spent on this PR so far, all jobs. */
  budgetUsed: number
  /** A live merge-queue entry (A4): no author job and no push while true. */
  queued: boolean
  /** The head commit carries `[skip ci]`: no CI-bearing commit since the last
   *  intermediate push (§11), so required contexts are absent on it. */
  headSkipsCi: boolean
  /** Per-path own-diff patch ids of `base...head` (`patchIds`, rangediff.ts);
   *  undefined when they could not be computed. The approve rule compares an
   *  expert's stored ids against these. */
  headPatchIds?: Record<string, string>
  /** Uncleared PR-level blocks (`PrBlock`). The store's `prState` always fills
   *  it; absent means none. */
  prBlocks?: readonly PrBlock[]
}

/** The expert's uncleared PR-level blocks. */
export function prBlocksOf(st: Pick<PrState, 'prBlocks'>, expert: string): PrBlock[] {
  return (st.prBlocks ?? []).filter((b) => b.expert === expert)
}

export type CheckStatus = 'queued' | 'in_progress' | 'completed'
export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'action_required'

export type Action =
  /** Run an expert review; incremental from `since` when given, else full.
   *  `reset` clears the expert's escalation and rounds first (operator only).
   *  For a summons (`label_added`, `command`) of an unselected expert, the
   *  executor first selects it with `selectedBy` 'label' or 'command'.
   *  `blocks` makes it a re-judge of those PR-level blocks (I3): a full
   *  review, one round, whose result may clear exactly those blocks. */
  | { kind: 'review'; expert: string; since?: string; reset?: true; blocks?: string[] }
  | { kind: 'followup'; expert: string; threads: string[] }
  | { kind: 'author_respond'; expert: string; threads: string[] }
  /** `rv post-review` submits APPROVE as the expert: a script rule, no LLM. */
  /** `sha` is the head the rule decided for; the executor applies it to no other head. */
  | { kind: 'approve'; expert: string; sha: string }
  /** `sha` is the head the check was decided for; the executor posts it on no other head. */
  | { kind: 'set_check'; expert: string; status: CheckStatus; conclusion?: CheckConclusion; title: string; sha: string }
  /** Record that the expert's approval stands on `sha` (`carriedTo`), the head
   *  the carry was decided for; the executor applies it to no other head. */
  | { kind: 'carry'; expert: string; sha: string }
  /** Mark escalated, label `review:escalated`, ping the operator. */
  | { kind: 'escalate'; expert: string; reason: string }
  /** One empty CI-bearing commit, once every expert approves (§11). */
  | { kind: 'ci_push' }
  /** Recompute and post `fleet/review` (gate.ts). */
  | { kind: 'post_gate' }
  | { kind: 'drop' }
  | { kind: 'ignore'; reason: string }

/** Every action kind, checked against the union in both directions at compile time. */
const KINDS = {
  review: true, followup: true, author_respond: true, approve: true, set_check: true, carry: true,
  escalate: true, ci_push: true, post_gate: true, drop: true, ignore: true,
} as const satisfies Record<Action['kind'], true>
export const ACTION_KINDS = Object.keys(KINDS) as readonly Action['kind'][]

const ignore = (reason: string): Action => ({ kind: 'ignore', reason })

/** Has the expert's approval reached `sha`, by its own review or by carry? */
export function approvedOn(es: ExpertState | undefined, sha: string): boolean {
  return es?.lastOpinion?.state === 'APPROVED' && (es.lastOpinion.sha === sha || es.carriedTo === sha)
}

/**
 * The last head the expert actually judged: `lastReviewed`, else its last
 * opinion's sha; undefined when it never reviewed. Every incremental
 * `review.since` anchors here, never at an event's `old`: a stale review the
 * executor dropped never leaves a gap between what was judged and `since`.
 *
 * A DISMISSED latest opinion judges nothing (the author has write access and
 * can dismiss): only a review after the dismissal (`lastReviewed`, which the
 * dismissal cleared) counts, so the expert needs a fresh full review.
 */
export function judgedSha(es: ExpertState): string | undefined {
  if (es.lastOpinion?.state === 'DISMISSED') return es.lastReviewed
  return es.lastReviewed ?? es.lastOpinion?.sha
}

/** The last opinion, unless it was dismissed: a dismissed one covers nothing. */
function standingOpinion(es: ExpertState): ExpertState['lastOpinion'] {
  return es.lastOpinion?.state === 'DISMISSED' ? undefined : es.lastOpinion
}

/** Did an authority resolve the thread: its own expert, or the operator? */
function resolvedByAuthority(t: ThreadState): boolean {
  const by = t.resolvedBy
  return t.resolved && by !== undefined && (by.kind === 'operator' || (by.kind === 'expert' && by.name === t.expert))
}

/**
 * Is the thread still a blocker? A blocking thread is cleared only when its own
 * expert or the operator resolved it, or it was downgraded to non-blocking. One
 * the author (or anyone else) resolved still blocks, in the router and the gate.
 */
export function blocksMerge(t: ThreadState): boolean {
  return t.blocking && !resolvedByAuthority(t)
}

/** Still open for the volley: unresolved, or a blocker nobody with authority cleared. */
function unsettled(t: ThreadState): boolean {
  return !t.resolved || blocksMerge(t)
}

/** Unsettled threads of `expert` matching `pick`, in state order. */
function openThreadStates(st: PrState, expert: string, pick: (t: ThreadState) => boolean = () => true): ThreadState[] {
  return st.threads.filter((t) => t.expert === expert && unsettled(t) && pick(t))
}

function openThreads(st: PrState, expert: string, pick?: (t: ThreadState) => boolean): string[] {
  return openThreadStates(st, expert, pick).map((t) => t.id)
}

/** One routing pass: collects actions, escalates each expert at most once. */
class Plan {
  readonly actions: Action[] = []
  private readonly escalatedNow = new Set<string>()
  private readonly carriedNow = new Set<string>()

  constructor(private readonly st: PrState, private readonly roster: readonly Expert[]) {}

  rosterExpert(name: string): Expert | undefined {
    return this.roster.find((e) => e.name === name)
  }

  isKnown(by: Actor): boolean {
    return by.kind === 'author' || by.kind === 'operator' || (by.kind === 'expert' && this.rosterExpert(by.name) !== undefined)
  }

  /** Selected experts in roster order, then any the roster no longer holds. */
  selected(): string[] {
    const names = Object.keys(this.st.experts).filter((n) => this.st.experts[n]?.selected === true)
    const order = (n: string): number => {
      const i = this.roster.findIndex((e) => e.name === n)
      return i === -1 ? this.roster.length : i
    }
    return names.sort((a, b) => order(a) - order(b))
  }

  escalated(name: string): boolean {
    return this.st.experts[name]?.escalated === true || this.escalatedNow.has(name)
  }

  escalate(name: string, reason: string): void {
    if (this.escalatedNow.has(name)) return
    this.escalatedNow.add(name)
    this.actions.push({ kind: 'escalate', expert: name, reason })
  }

  /** May a harness job run for `name`? Pushes the ignore/escalate when not. */
  private runnable(name: string, reset = false): boolean {
    if (!reset && this.escalated(name)) {
      this.actions.push(ignore(`${name} escalated`))
      return false
    }
    const expert = this.rosterExpert(name)
    if (expert === undefined) {
      this.actions.push(ignore(`unknown expert ${name}`))
      return false
    }
    if (!reset && this.st.budgetUsed > expert.tokenBudgetPerPr) {
      this.escalate(name, 'token budget')
      return false
    }
    return true
  }

  review(name: string, since?: string, opts: { reset?: boolean; queuedCheck?: boolean } = {}): void {
    if (!this.runnable(name, opts.reset)) return
    if (opts.queuedCheck === true) this.actions.push({ kind: 'set_check', expert: name, status: 'queued', title: 'queued for review', sha: this.st.head })
    this.actions.push({
      kind: 'review', expert: name,
      ...(since === undefined ? {} : { since }),
      ...(opts.reset === true ? { reset: true as const } : {}),
    })
  }

  followup(name: string, threads: string[]): void {
    if (threads.length === 0 || !this.runnable(name)) return
    this.actions.push({ kind: 'followup', expert: name, threads })
  }

  /** Only the fleet author is run by the daemon; never on the operator's or a bot's PR (§5.2). */
  authorRespond(name: string, threads: string[]): void {
    if (this.escalated(name)) {
      this.actions.push(ignore(`${name} escalated`))
      return
    }
    if (this.st.authorKind !== 'fleet') {
      this.actions.push(ignore(`${this.st.authorKind}-authored: no author-respond`))
      return
    }
    if ((this.st.experts[name]?.rounds ?? 0) >= MAX_ROUNDS) {
      this.escalate(name, 'round limit')
      return
    }
    if (!this.runnable(name)) return
    this.actions.push(this.st.queued ? ignore('queued') : { kind: 'author_respond', expert: name, threads })
  }

  /**
   * The script rule that ends a volley. Once the expert has no blocking thread
   * left (`blocksMerge`), no review queued (`reviewPending`), and has not
   * approved this head, it approves only if its judgement covers the head:
   *  - its last opinion is recorded on the head, carried to it, or its last
   *    review job ran on it (`lastReviewed`); or
   *  - nothing that concerns it changed since its last opinion (an empty
   *    `changedSince` in its area: a carry).
   * A follow-up never covers anything: it judges only its threads (C1). Any
   * other head carries changes the expert never reviewed: an incremental
   * review `since` the last head it judged (`judgedSha`), never an approval.
   */
  closeIfClear(name: string): void {
    const es = this.st.experts[name]
    if (es?.selected !== true || this.escalated(name)) return
    const judged = judgedSha(es)
    if (judged === undefined) return
    if (approvedOn(es, this.st.head) || es.reviewPending !== undefined) return
    const mine = this.st.threads.filter((t) => t.expert === name)
    if (mine.some(blocksMerge)) return
    if (prBlocksOf(this.st, name).length > 0) {
      this.rejudgeBlocks(name)
      return
    }
    const head = this.st.head
    const opinion = standingOpinion(es)
    const covered = (opinion !== undefined && (opinion.sha === head || es.carriedTo === head)) || es.lastReviewed === head
    if (covered || this.unchangedForExpert(es, name)) {
      this.actions.push({ kind: 'approve', expert: name, sha: head })
      return
    }
    this.review(name, judged)
  }

  /**
   * I3: PR-level blocks have no thread, so no follow-up ever clears them.
   * When they are all that holds the expert back (no blocking thread, no
   * review queued), it has judged the current head, and one of them was
   * raised on an earlier head, re-judge them: a full review with the block
   * list, counted as a round, so the round limit escalates an endless one.
   */
  rejudgeBlocks(name: string): void {
    const es = this.st.experts[name]
    if (es?.selected !== true || this.escalated(name) || es.reviewPending !== undefined) return
    const head = this.st.head
    if (es.lastReviewed !== head && standingOpinion(es)?.sha !== head) return
    if (this.st.threads.some((t) => t.expert === name && blocksMerge(t))) return
    const stale = prBlocksOf(this.st, name).filter((b) => b.sha !== head)
    if (stale.length === 0) return
    if (es.rounds >= MAX_ROUNDS) {
      this.escalate(name, 'round limit')
      return
    }
    if (!this.runnable(name)) return
    this.actions.push({ kind: 'review', expert: name, blocks: stale.map((b) => b.finding) })
  }

  /** Did nothing that concerns the expert change in the PR's own diff since
   *  its standing opinion? Unknown patch ids count as changed. */
  private unchangedForExpert(es: ExpertState, name: string): boolean {
    const opinion = standingOpinion(es)
    if (opinion === undefined || this.st.headPatchIds === undefined) return false
    const expert = this.rosterExpert(name)
    return !changedSince(opinion.patchIds, this.st.headPatchIds).some((p) => this.concerns(es, expert, p))
  }

  /** Does a change to `path` concern the expert? Per R15, an expert its own
   *  paths did not select is concerned by every path; an expert the roster no
   *  longer holds is concerned by everything (fail toward review). */
  private concerns(es: ExpertState, expert: Expert | undefined, path: string): boolean {
    if (expert === undefined) return true
    if (es.selectedBy === 'globs' || es.selectedBy === 'always') return concernsExpert(path, expert)
    return true
  }

  /** Can `name`'s approval, vouched for the old head, carry over `changed`? */
  private canCarry(es: ExpertState, expert: Expert | undefined, changed: readonly string[] | undefined): boolean {
    if (changed === undefined || expert === undefined) return false
    if (es.selectedBy === 'globs' || es.selectedBy === 'always') return carries(changed, expert)
    return changed.length === 0
  }

  /**
   * A head move, foreign or the daemon's own. For each selected expert:
   *  1. follow up on the threads `follow` picks;
   *  2. with `changed` unknown: a full review for every expert previously
   *     approved or being followed up; nothing carries;
   *  3. an approval never vouched for the old head (stale): full review;
   *  4. a review still pending (owed): that review, on the new head, never a
   *     carry (M1); an approval the change does not concern: carry it;
   *  5. otherwise, for any expert that has judged a head: an incremental
   *     review `since: judgedSha` (never `old`: a stale review the executor
   *     dropped would leave old's own changes unseen) when a changed path
   *     concerns it, a followed thread's path included (C1). A follow-up
   *     sees only its thread's anchor window and handles only the thread, so
   *     every edit in the expert's area gets a review; the approve rule then
   *     waits on both (`reviewPending`).
   */
  headMoved(old: string, changed: readonly string[] | undefined, follow: (name: string) => ThreadState[]): void {
    for (const name of this.selected()) {
      const es = this.st.experts[name]
      if (es === undefined) continue
      if (this.escalated(name)) {
        this.actions.push(ignore(`${name} escalated`))
        continue
      }
      const threads = follow(name)
      this.followup(name, threads.map((t) => t.id))
      const approved = es.lastOpinion?.state === 'APPROVED'
      if (changed === undefined) {
        if (approved || threads.length > 0) this.review(name)
        continue
      }
      const judged = judgedSha(es)
      if (judged === undefined) continue // never reviewed: route's stall rule reviews it
      const expert = this.rosterExpert(name)
      if (approved && !approvedOn(es, old)) {
        this.review(name)
        continue
      }
      // M1: a review still owed (an operator summons, a crash mid-review) is
      // never skipped by a carry: the new head gets that review instead.
      if (es.reviewPending !== undefined) {
        this.review(name, judged)
        continue
      }
      if (approved && this.canCarry(es, expert, changed)) {
        this.carriedNow.add(name)
        this.actions.push({ kind: 'carry', expert: name, sha: this.st.head })
        continue
      }
      if (changed.some((p) => this.concerns(es, expert, p))) this.review(name, judged)
    }
  }

  /**
   * Close every gate-relevant event: when every selected expert approves the
   * head (or carries to it now) with no blocking thread open, a `[skip ci]`
   * head on a fleet PR gets its one CI-bearing push (§11); then the gate is posted.
   */
  settle(): void {
    const done = this.selected().every((n) => !this.escalated(n) && (approvedOn(this.st.experts[n], this.st.head) || this.carriedNow.has(n)))
      && !this.st.threads.some(blocksMerge) && (this.st.prBlocks ?? []).length === 0
    if (done && this.st.headSkipsCi && this.st.authorKind === 'fleet') this.actions.push(this.st.queued ? ignore('queued') : { kind: 'ci_push' })
    this.actions.push({ kind: 'post_gate' })
  }

  /**
   * `review:x` label or `/review x`: add x and review. The actor must be a
   * known identity and not an expert; on an escalated expert only the
   * operator's summons is a reset, anyone else's is ignored.
   */
  summon(name: string, by: Actor): Action[] {
    if (!this.isKnown(by)) return [ignore('unknown identity')]
    if (by.kind === 'expert') return [ignore('experts do not summon experts')]
    if (this.rosterExpert(name) === undefined) return [ignore(`unknown expert ${name}`)]
    const escalated = this.st.experts[name]?.escalated === true
    if (escalated && by.kind !== 'operator') return [ignore(`${name} escalated: only the operator resets it`)]
    this.review(name, undefined, { reset: escalated })
    this.settle()
    return this.actions
  }
}

/**
 * Route one event. Returns the actions in the order the daemon must run them.
 * Throws only on a caller bug: a merge-group event for a PR other than `st.pr`.
 *
 * The stall rule: on any event for a managed, non-draft PR, a selected expert
 * that has never been reviewed (no `judgedSha`), has no review queued and is
 * not escalated gets a `review`, before the gate is posted. A lost first
 * review can never stall a PR.
 */
export function route(ev: VolleyEvent, st: PrState, roster: readonly Expert[], changed?: readonly string[]): Action[] {
  const out = routeEvent(ev, st, roster, changed)
  if (st.draft || st.authorKind === 'other' || ev.kind === 'closed' || ev.kind === 'merge_group') return out
  const stall = new Plan(st, roster)
  for (const name of stall.selected()) {
    const es = st.experts[name]
    if (es === undefined || es.escalated || judgedSha(es) !== undefined || es.reviewPending !== undefined) continue
    if (out.some((a) => 'expert' in a && a.expert === name)) continue
    stall.review(name)
  }
  if (stall.actions.length === 0) return out
  const gate = out.findIndex((a) => a.kind === 'post_gate')
  return gate === -1 ? [...out, ...stall.actions] : [...out.slice(0, gate), ...stall.actions, ...out.slice(gate)]
}

function routeEvent(ev: VolleyEvent, st: PrState, roster: readonly Expert[], changed?: readonly string[]): Action[] {
  if (ev.kind === 'closed') return [{ kind: 'drop' }]
  if (ev.kind === 'merge_group') {
    // A4: never a review on a group sha. The gate reported is the entry's own
    // PR gate (§8), so the state passed must be that PR's.
    if (ev.pr !== st.pr) throw new Error(`merge_group for PR #${ev.pr} routed with the state of PR #${st.pr}`)
    return [{ kind: 'post_gate' }]
  }
  // §5.1: only fleet, operator and bot PRs are managed. Outside contributors
  // are not reviewed and get no gate: the missing required check keeps the PR
  // blocked, which fails safe.
  if (st.authorKind === 'other') return [ignore('outside contributor')]

  const plan = new Plan(st, roster)
  const thread = (id: string): ThreadState | undefined => st.threads.find((t) => t.id === id)

  switch (ev.kind) {
    case 'opened':
    case 'ready_for_review': {
      if (st.draft) return [ignore('draft')]
      for (const name of plan.selected()) {
        if (!approvedOn(st.experts[name], st.head)) plan.review(name, undefined, { queuedCheck: true })
      }
      plan.settle()
      return plan.actions
    }

    case 'review_submitted': {
      if (!plan.isKnown(ev.by)) return [ignore('unknown identity')]
      if (ev.by.kind !== 'expert') return [ignore('not an expert review')]
      const name = ev.by.name
      if (st.experts[name]?.selected !== true) return [ignore(`${name} not selected`)]
      if (ev.state === 'COMMENTED') {
        // No opinion, but it may be the incremental review the approve rule
        // was waiting on (`reviewPending` now cleared) with nothing blocking.
        plan.closeIfClear(name)
        if (plan.actions.length === 0) return [ignore('COMMENTED carries no opinion')]
        plan.settle()
        return plan.actions
      }
      if (ev.state === 'CHANGES_REQUESTED') plan.authorRespond(name, openThreads(st, name))
      // Approved, yet PR-level blocks from an earlier head still stand: re-judge them (I3).
      if (ev.state === 'APPROVED') plan.rejudgeBlocks(name)
      // A dismissal voids what the expert judged: a fresh full review from base.
      // Rounds are untouched; the approve rule waits on that review.
      if (ev.state === 'DISMISSED') plan.review(name)
      plan.settle()
      return plan.actions
    }

    case 'thread_reply': {
      if (!plan.isKnown(ev.by)) return [ignore('unknown identity')]
      const t = thread(ev.thread)
      if (t === undefined) return [ignore(`unknown thread ${ev.thread}`)]
      if (ev.comment === null) return [ignore('no label')]
      if (ev.by.kind === 'expert') {
        if (ev.by.name !== t.expert) return [ignore(`${ev.by.name} replied on ${t.expert}'s thread`)]
        plan.closeIfClear(t.expert)
        if ((ev.comment.label === 'question' || ev.comment.label === 'issue') && unsettled(t)) plan.authorRespond(t.expert, [t.id])
      } else {
        // The author, or the operator (who is the author on their own PRs).
        if (!unsettled(t)) return [ignore(`thread ${t.id} resolved`)]
        plan.followup(t.expert, [t.id])
      }
      plan.settle()
      return plan.actions
    }

    case 'thread_resolved': {
      if (!plan.isKnown(ev.by)) return [ignore('unknown identity')]
      const t = thread(ev.thread)
      if (t === undefined) return [ignore(`unknown thread ${ev.thread}`)]
      // Its own expert or the operator resolving it can lead to an approval.
      // Anyone else resolving a blocking thread never clears it: the expert
      // judges it in a follow-up.
      if (ev.by.kind === 'operator' || (ev.by.kind === 'expert' && ev.by.name === t.expert)) plan.closeIfClear(t.expert)
      else if (t.blocking) plan.followup(t.expert, [t.id])
      plan.settle()
      return plan.actions
    }

    case 'head_moved': {
      if (st.draft) return [ignore('draft')]
      const touched = new Set(changed ?? [])
      plan.headMoved(ev.old, changed, (name) => openThreadStates(st, name, (t) => changed === undefined || touched.has(t.path)))
      plan.settle()
      return plan.actions
    }

    case 'author_pushed': {
      const claimed = new Set(ev.threads)
      plan.headMoved(ev.old, changed, (name) => openThreadStates(st, name, (t) => claimed.has(t.id)))
      plan.settle()
      return plan.actions
    }

    case 'label_added': {
      if (!ev.label.toLowerCase().startsWith(SUMMON_LABEL_PREFIX)) return [ignore('not a summons label')]
      return plan.summon(ev.label.slice(SUMMON_LABEL_PREFIX.length).trim().toLowerCase(), ev.by)
    }

    case 'command': {
      return plan.summon(ev.expert, ev.by)
    }

    case 'queue_left': {
      // Resume what the queue fence held back: threads owed an author reply,
      // and the CI-bearing push.
      for (const name of plan.selected()) {
        const owed = openThreads(st, name, (t) => t.lastBy === 'expert')
        if (owed.length > 0) plan.authorRespond(name, owed)
      }
      plan.settle()
      return plan.actions
    }

    case 'queue_entered':
      return [ignore('queue entry recorded')]

    case 'reaction_fp':
      return [ignore('false-positive flag is a metric')]
  }
}
