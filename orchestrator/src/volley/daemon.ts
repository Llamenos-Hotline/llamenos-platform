/**
 * The review volley's daemon (spec §5, plan Task 13): poll, route, run.
 *
 * Each cycle polls GitHub (poller.ts, into the store's event outbox), then
 * hands every pending event to its PR's queue. A PR's events run one at a
 * time, in order (the per-PR lock: the author and an expert never touch one
 * branch at once); different PRs run side by side, harness jobs capped at
 * `concurrency`, and claude jobs one at a time (its login dir is its state
 * dir). An event is acked only once every action it routed has run, so a
 * crash or a halt replays it.
 *
 * Every action the router returns is executed here, against the store and
 * the poster, under these fences:
 *  - killswitch: `halted()` (the halt file, or the GitHub halt label) stops
 *    every post and every job; polling continues, and events wait unacked;
 *  - shared head (A9): a head another open PR also points at gets no job and
 *    no check, only the `review:shared-head` label, until the heads differ;
 *  - stale head (Review Focus 1): a result is posted only if the head is
 *    unchanged, or every file its findings name is unchanged in the PR's own
 *    diff between the two heads (`changedSince`); otherwise the job reruns on
 *    the new head;
 *  - merge groups (A4, A10): never a review; the entry PR's verdict is posted
 *    on the group sha only when the group's diff of that PR is the reviewed
 *    diff, else a failing gate saying so. It is read from stored state and
 *    posted at once, outside the PR's queue (I4);
 *  - budget: every attempt's usage is recorded, so the router sees the PR's
 *    spend and escalates past the expert's budget; an operator reset
 *    (`review.reset`) runs exactly one review past it;
 *  - no arming (A2): nothing here arms, enables auto-merge or enqueues.
 *
 * The store contracts the router relies on are kept here: `reviewPending`
 * (set when a review is queued, cleared when it posts or fails; a failed
 * review is retried with backoff and escalates after `maxReviewFailures`
 * per head), `lastReviewed` (the
 * sha a review job ran against, set only after a valid result posted, never
 * backwards, epoch-fenced), verdicts with the resolved base sha and the
 * head's patch ids, resolutions recorded before the resolve call and
 * confirmed after, and PR-level blocks for blocking findings with no diff
 * line.
 *
 * The author side (author.ts) is reached through `AuthorSide`; in shadow it
 * runs only for PRs the operator opted in.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { RELEASE_REVIEW_REQUEST_LOGIN } from '../ci.js'
import { FLEET_BOT_LOGIN } from '../config.js'
import { REPO } from '../gh.js'
import { haltedLocally, haltedOnGitHub } from '../killswitch.js'
import { notify } from '../notify.js'
import { VOLLEY_JOBS_DIR, VOLLEY_REPO_DIR, assertVolleyRepoOutsideFleet, VOLLEY_SKILLS_DIR, VOLLEY_STORE_FILE } from '../paths.js'
import { NEW_PR_BLOCK_THREAD, PR_BLOCK_THREAD_PREFIX, writeContext, type ContextOptions, type ContextResult, type ContextThread } from './context.js'
import { loadEgressAllowlist } from './egress.js'
import { computeGate, type GateVerdict } from './gate.js'
import { etagGet, graphqlReader, readToken, repoApiUrl } from './github.js'
import { runJob, type HarnessEvent, type HarnessHost, type JobKind as HarnessJobKind, type JobResult, type JobSpec } from './harness.js'
import { DEFAULT_ENGINE_BINS, resolveEngineBin } from './logins.js'
import { recordSnapshotOutcomes } from './metrics/outcomes.js'
import { skillName } from './metrics/usage.js'
import {
  actorOf, pollOnce, prFacts, trustedLabels, restFetchers, threadStates, toThreadState, type FetchedFile, type Identities, type PollFetchers, type Snapshot,
} from './poller.js'
import {
  ESCALATION_REASONS, buildReviewPayload, diffLinesOf, verifyPreExisting, githubSink, postFollowup, postGate, postReview, runMarkerLine, setExpertCheck, threadScope, type EscalationReason, type ExpertCheckState, type GateName, type Sink,
} from './poster.js'
import { isBlocking, type FollowupResult, type ReviewResult } from './protocol.js'
import { changedSince } from './rangediff.js'
import { gitRepo, type VolleyRepo } from './host-git.js'
import { SUMMON_LABEL_PREFIX, VOLLEY_ENGINES, concernsExpert, globMatches, loadRoster, selectExperts, type Expert, type VolleyEngine } from './roster.js'
import { judgedSha, route, type Action, type PrBlock, type PrState, type SelectedBy, type VolleyEvent } from './router.js'
import { materialiseSkills, readSkillLock, renderPrompt, type SkillLock } from './skills.js'
import { openStore, type StoredEvent, type Store } from './store.js'
import { resolveToolchains } from './toolchains.js'

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** The gate each mode posts (spec A10): never the other's. */
export const MODE_GATES = { shadow: 'fleet/review-next', live: 'fleet/review/recorded' } as const satisfies Record<string, GateName>

/** GitHub's poll floor for this daemon: the core limit is shared with the fleet. */
export const MIN_POLL_MS = 30_000

export const DaemonConfig = z.strictObject({
  mode: z.enum(['shadow', 'live']),
  gateName: z.string(),
  /** PRs the author side may run on; `'all'` for every fleet PR. Empty by default. */
  authorOptIn: z.union([z.literal('all'), z.set(z.number().int().positive())]),
  concurrency: z.number().int().min(1),
  pollMs: z.number().int().min(MIN_POLL_MS),
  /** The poster's continuation cap per review. */
  maxContinuations: z.number().int().positive().optional(),
  /** Failed review jobs per (PR, expert, head) before the expert escalates (`DEFAULT_MAX_REVIEW_FAILURES`). */
  maxReviewFailures: z.number().int().positive().optional(),
  /** The first retry's delay after a failed review; each later one doubles (`DEFAULT_REVIEW_RETRY_MS`). */
  reviewRetryMs: z.number().int().positive().optional(),
}).superRefine((c, ctx) => {
  if (c.gateName !== MODE_GATES[c.mode]) {
    ctx.addIssue({ code: 'custom', message: `${c.mode} mode posts ${MODE_GATES[c.mode]}, never ${JSON.stringify(c.gateName)} (spec A10)` })
  }
  // Shadow pushes only on PRs the operator names one by one (plan Task 19).
  if (c.mode === 'shadow' && c.authorOptIn === 'all') {
    ctx.addIssue({ code: 'custom', message: 'shadow mode takes explicit author opt-in PR numbers, never all' })
  }
})
export type DaemonConfig = z.infer<typeof DaemonConfig>

/** Parse and check a daemon config; throws naming every problem. */
export function parseDaemonConfig(raw: unknown): DaemonConfig {
  const parsed = DaemonConfig.safeParse(raw)
  if (!parsed.success) throw new Error(`invalid volley daemon config: ${z.prettifyError(parsed.error)}`)
  return parsed.data
}

/** May the author side run on `pr`? Only for the operator's opt-ins (all of them in `'all'`). */
export function authorEnabled(cfg: Pick<DaemonConfig, 'authorOptIn'>, pr: number): boolean {
  return cfg.authorOptIn === 'all' || cfg.authorOptIn.has(pr)
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** What the author side (author.ts) does for the daemon. */
export interface AuthorSide {
  /** An author-respond job on `threads`, its fixes applied and its replies posted. */
  respond(ctx: ExecContext, expert: string, threads: readonly string[]): Promise<void>
  /** The one empty CI-bearing commit once every expert approves (§11). */
  ciPush(ctx: ExecContext): Promise<void>
}

export interface DaemonDeps {
  cfg: DaemonConfig
  store: Store
  roster: readonly Expert[]
  identities: Identities
  sink: Sink
  fetchers: PollFetchers
  repo: VolleyRepo
  /** Runs one harness job (harness.ts `runJob` with the daemon's host). */
  runJob(spec: JobSpec): Promise<JobResult>
  /** The materialised skill pack (skills.ts `materialiseSkills`). */
  packRoot(): Promise<string>
  /** context.ts `writeContext`. */
  writeContext(opts: ContextOptions): Promise<ContextResult>
  /** skills.ts `renderPrompt`, bound to the pack. */
  renderPrompt(kind: HarnessJobKind, expert: Expert | undefined, packRoot: string, job: { contextPath: string; packDir: string; engine: VolleyEngine }): string
  /** The linked issue (the brief) for a PR. */
  brief(snap: Snapshot): Promise<{ issue?: number; body: string }>
  /** The killswitch: the halt file or the GitHub halt label. */
  halted(): Promise<boolean>
  now(): number
  log(line: string): void
  author?: AuthorSide
  /** Where job roots live (`VOLLEY_JOBS_DIR`). */
  jobsDir?: string
  /** A job's harness events, for telemetry. */
  harnessLog?: (e: HarnessEvent) => void
  /** The operator channel (notify.ts): told when an event is dropped (M4). Best effort. */
  notifyOperator?: (subject: string, body: string) => Promise<void>
}

/** Failed runs of one event before it is dropped (and the operator told). */
export const MAX_EVENT_FAILURES = 3

/** Everything one action needs. */
export interface ExecContext {
  d: DaemonDeps
  pr: number
  event: VolleyEvent
  /** The stored event's id: replies posted for it are keyed on it, so a retried event never posts one twice (contract 8). */
  eventId?: number
}

/** Thrown when the heads of open PRs are not known this cycle (A9): nothing may run on any PR. */
export class HeadsUnknownError extends Error {
  constructor() {
    super('volley: open PR heads unknown this cycle: no job, no check (A9)')
    this.name = 'HeadsUnknownError'
  }
}

/** Thrown when the killswitch trips mid-event: the event stays unacked. */
export class HaltedError extends Error {
  constructor() {
    super('volley halted: nothing posted')
    this.name = 'HaltedError'
  }
}

/** Refuse to post while halted. */
export async function guardPost(d: DaemonDeps): Promise<void> {
  if (await d.halted()) throw new HaltedError()
}

/** Thrown when the PR's head became shared mid-event (A9, M8): nothing more is posted for it. */
export class SharedHeadError extends Error {
  constructor(pr: number) {
    super(`volley: PR #${pr}'s head is now shared with another open PR: nothing posted (A9)`)
    this.name = 'SharedHeadError'
  }
}

const prUrl = (pr: number): string => `https://github.com/${REPO}/pull/${pr}`
const SHARED_HEAD_LABEL = 'review:shared-head'

// ---------------------------------------------------------------------------
// The job queue: per-PR serialised, a global cap, claude one at a time
// ---------------------------------------------------------------------------

/** A counting semaphore. */
class Slots {
  private free: number
  private readonly waiting: (() => void)[] = []
  constructor(n: number) { this.free = n }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>((r) => this.waiting.push(r))
    try {
      return await fn()
    } finally {
      const next = this.waiting.shift()
      if (next !== undefined) next()
      else this.free++
    }
  }
}

export class JobQueue {
  private readonly chains = new Map<number, Promise<unknown>>()
  private readonly global: Slots
  private readonly claude = new Slots(1)

  constructor(concurrency: number) { this.global = new Slots(concurrency) }

  /** Run `fn` after every earlier task of the same PR. */
  forPr<T>(pr: number, fn: () => Promise<T>): Promise<T> {
    const prior = this.chains.get(pr) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(fn)
    this.chains.set(pr, next)
    void next.finally(() => { if (this.chains.get(pr) === next) this.chains.delete(pr) }).catch(() => undefined)
    return next
  }

  /** A harness job's slot: claude's own lane, else the global cap. */
  slot<T>(engine: VolleyEngine, fn: () => Promise<T>): Promise<T> {
    return (engine === 'claude' ? this.claude : this.global).run(fn)
  }

  /** Resolves once every queued task has settled. */
  async idle(): Promise<void> {
    while (this.chains.size > 0) await Promise.allSettled([...this.chains.values()])
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function expertOf(d: DaemonDeps, name: string): Expert {
  const e = d.roster.find((x) => x.name === name)
  if (e === undefined) throw new Error(`expert ${name} is not on the roster`)
  return e
}

/** How an expert came to be selected (R15): only its own paths let it carry an approval over unrelated changes. */
export function selectedByFor(expert: Expert, snap: Pick<Snapshot, 'labels' | 'files'>): SelectedBy {
  if (snap.labels.some((l) => l.toLowerCase() === `${SUMMON_LABEL_PREFIX}${expert.name}`)) return 'label'
  if (expert.alwaysGlobs !== undefined && snap.files.some((f) => expert.alwaysGlobs?.some((g) => globMatches(f.path, g)) === true)) return 'always'
  if (snap.files.some((f) => concernsExpert(f.path, expert))) return 'globs'
  // Content-summoned (the crypto description, agent instructions): carries only over an empty change.
  return 'description'
}

/** The PR-level block id of an unanchored finding: stable across reviews for the same finding. */
export function prBlockId(expert: string, c: { path?: string; label: string; subject: string }): string {
  return createHash('sha256').update(JSON.stringify([expert, c.path ?? '', c.label, c.subject])).digest('hex').slice(0, 16)
}

/** Patch ids, cached per (base, head); undefined when they cannot be computed (contract: then nothing carries). */
class PatchIdCache {
  private readonly ids = new Map<string, Record<string, string> | undefined>()
  constructor(private readonly repo: VolleyRepo, private readonly log: (l: string) => void) {}
  async of(pr: number | undefined, base: string, head: string): Promise<Record<string, string> | undefined> {
    const key = `${base}...${head}`
    const known = this.ids.get(key)
    if (known !== undefined) return known
    let out: Record<string, string> | undefined
    try {
      await this.repo.ensure(pr, [base, head])
      out = await this.repo.patchIds(base, head)
    } catch (e) {
      this.log(`volley: patch ids of ${key} could not be computed (${e instanceof Error ? e.message : String(e)}): treated as changed`)
      out = undefined
    }
    if (this.ids.size > 2048) this.ids.clear()
    // A failure is not kept: it may be a transient fetch, and the next ask retries.
    if (out !== undefined) this.ids.set(key, out)
    return out
  }
  /** The PR's own-diff paths changed between two heads; undefined when unknown. */
  async changed(pr: number, base: string, oldHead: string, newHead: string): Promise<string[] | undefined> {
    const [a, b] = await Promise.all([this.of(pr, base, oldHead), this.of(pr, base, newHead)])
    return a === undefined || b === undefined ? undefined : changedSince(a, b)
  }
}

/** A sink that posts nothing: runs the poster's whole-batch checks before any real post. */
const probeSink: Sink = {
  review: async () => 'probe',
  comment: async () => 'probe',
  reply: async () => undefined,
  resolve: async () => ({ ok: true }),
  check: async () => undefined,
  label: async () => undefined,
  notice: async () => 'probe',
}

/** Up to `tries` attempts of a post; the last failure is thrown. */
async function retrying<T>(tries: number, fn: () => Promise<T>): Promise<T> {
  let last: unknown
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof HaltedError) throw e
      last = e
    }
  }
  throw last
}

/** The author harness's engine: the one engine whose edits can be confined to the worktree (harness.ts). */
export const AUTHOR_ENGINE: VolleyEngine = 'claude'
/** Model round-trips an author job may take. */
export const AUTHOR_TURN_CAP = 60

/** Failed review jobs for one expert on one PR head before it escalates. */
export const DEFAULT_MAX_REVIEW_FAILURES = 3

/** The first retry's delay after a failed review job; each later retry doubles it. */
export const DEFAULT_REVIEW_RETRY_MS = 120_000

/** What a review's post records, written before the post (a retry after a crash applies it). */
interface PostIntent { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; head: string; base: string; blocks: PrBlock[] }

const blockOf = (expert: string, c: { path?: string; label: string; subject: string }, sha: string): PrBlock =>
  ({ expert, finding: prBlockId(expert, c), subject: c.subject, sha, ...(c.path === undefined ? {} : { path: c.path }) })

/** How many times routing restarts because the head moved while it read the head's facts. */
export const MAX_ROUTE_ATTEMPTS = 5

/** How many times a job reruns because the head moved under it, before giving up for this event. */
export const MAX_STALE_RERUNS = 3

// ---------------------------------------------------------------------------
// The daemon
// ---------------------------------------------------------------------------

export interface TickResult {
  polled: boolean
  halted: boolean
  dispatched: number
}

export class Daemon {
  readonly queue: JobQueue
  private readonly inflight = new Set<number>()
  /** Startup reconciliation of expert checks has been queued. */
  private reconciled = false
  /** Every dispatched task, until it settles (`idle`). */
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly patch: PatchIdCache
  /** Open PRs by head sha, from the latest successful read (A9); undefined while unknown. */
  private heads: Map<string, number[]> | undefined

  constructor(readonly d: DaemonDeps) {
    this.queue = new JobQueue(d.cfg.concurrency)
    this.patch = new PatchIdCache(d.repo, d.log)
  }

  /** One cycle: poll, then (unless halted) dispatch every pending event. */
  async tick(): Promise<TickResult> {
    const { d } = this
    let polled = false
    try {
      const res = await pollOnce(d.store, d.now(), { fetchers: d.fetchers, identities: d.identities, pollIntervalMs: d.cfg.pollMs })
      for (const e of res.errors) d.log(`volley poll: PR #${e.pr}: ${e.message}`)
      polled = true
    } catch (e) {
      d.log(`volley poll failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (!(await this.refreshHeads())) return { polled, halted: false, dispatched: 0 }
    if (await d.halted()) {
      d.log('volley: halted; polling continues, nothing is posted')
      return { polled, halted: true, dispatched: 0 }
    }
    let dispatched = this.sweepSharedHeads() + this.dispatchReviewRetries()
    if (!this.reconciled) {
      this.reconciled = true
      dispatched += this.reconcileChecks()
    }
    for (const ev of d.store.pendingEvents()) {
      if (this.inflight.has(ev.id)) continue
      this.inflight.add(ev.id)
      dispatched++
      // I4: a merge group's gate is read from stored state and posted at once,
      // never queued behind the entry PR's jobs (or the claude slot they wait on).
      const run = ev.event.kind === 'merge_group' ? this.handle(ev) : this.queue.forPr(ev.pr, () => this.handle(ev))
      this.track(run.then((ack) => {
        if (ack) d.store.ackEvent(ev.id)
      }, async (e: unknown) => {
        // The count lives in the store: a restart does not give an event fresh tries (M4).
        const n = d.store.bumpEventFailures(ev.id)
        const why = e instanceof Error ? e.message : String(e)
        d.log(`volley: event ${ev.id} (${ev.event.kind}) on PR #${ev.pr} failed (${n}): ${why}`)
        if (n >= MAX_EVENT_FAILURES) {
          d.log(`volley: event ${ev.id} dropped after ${n} failures`)
          d.store.ackEvent(ev.id)
          // A dropped head event can leave the new head with no gate until a later event: the operator hears of it.
          await d.notifyOperator?.(`review volley: PR #${ev.pr}: an event was dropped`,
            `Event ${ev.id} (${ev.event.kind}) on PR #${ev.pr} failed ${n} times and was dropped; its gate may be stale until the next event. Last error: ${why.slice(0, 500)}`)
            .catch((ne: unknown) => d.log(`volley: notifying the operator of the dropped event ${ev.id} failed: ${String(ne)}`))
        }
      }).finally(() => this.inflight.delete(ev.id)))
    }
    return { polled, halted: false, dispatched }
  }

  private track(p: Promise<unknown>): void {
    this.tasks.add(p)
    void p.finally(() => this.tasks.delete(p)).catch(() => undefined)
  }

  /** Resolves once every task dispatched so far (and any they queued) has settled. */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.allSettled([...this.tasks])
  }

  /**
   * Read every open PR's head (A9). The map is replaced only on a successful
   * read; on a failure every head is unknown until the next one, and nothing
   * runs (no job, no check, no label change). False when unknown.
   */
  async refreshHeads(): Promise<boolean> {
    try {
      const heads = new Map<string, number[]>()
      for (const item of await this.d.fetchers.openPrs()) heads.set(item.head, [...(heads.get(item.head) ?? []), item.pr])
      this.heads = heads
      return true
    } catch (e) {
      this.heads = undefined
      this.d.log(`volley: open PR heads could not be read (${e instanceof Error ? e.message : String(e)}): nothing runs this cycle (A9)`)
      return false
    }
  }

  /** Before any post for `pr`: not halted, and its head not shared with another open PR (A9, M8). */
  private async guardPr(pr: number): Promise<void> {
    await guardPost(this.d)
    const head = this.headNow(pr)
    if (head !== undefined && this.sharedHead(pr, head)) throw new SharedHeadError(pr)
  }

  /** Is another open PR on this PR's head (A9)? Throws while heads are unknown. */
  sharedHead(pr: number, head: string): boolean {
    if (this.heads === undefined) throw new HeadsUnknownError()
    return (this.heads.get(head) ?? []).some((other) => other !== pr)
  }

  /**
   * A9 both ways for every stored PR: label one whose head another PR now
   * shares, and for one whose heads differ again, drop the label and, unless
   * events of its own will route it, route it as newly ready (it got no job
   * and no check while shared).
   */
  private sweepSharedHeads(): number {
    const { d } = this
    if (this.heads === undefined) return 0
    let n = 0
    // A PR with events of its own is routed by them (the stall rule reviews what never was).
    const busy = new Set(d.store.pendingEvents().map((e) => e.pr))
    for (const pr of d.store.openPrs()) {
      const snap = d.store.getSnapshot(pr)
      if (snap === undefined) continue
      const shared = this.sharedHead(pr, snap.head)
      const labelled = snap.labels.includes(SHARED_HEAD_LABEL)
      if (shared === labelled) continue
      n++
      this.track(this.queue.forPr(pr, async () => {
        await guardPost(d)
        await d.sink.label(pr, SHARED_HEAD_LABEL, shared ? 'add' : 'remove')
        d.store.putSnapshot({ ...snap, labels: shared ? [...snap.labels, SHARED_HEAD_LABEL] : snap.labels.filter((l) => l !== SHARED_HEAD_LABEL) })
        // M7: once, as the head becomes shared, a failing gate on it: a gate
        // another PR's review left green on this sha never stands for this
        // PR, whose own selection was never applied. Routing it again once
        // the heads differ posts its own gate.
        if (shared) {
          const verdict: GateVerdict = { pass: false, title: 'shared head: another open PR points at this commit; no review runs until the heads differ', summary: `head ${snap.head}` }
          await postGate(snap.head, verdict, d.sink, { name: d.cfg.gateName as GateName, detailsUrl: prUrl(pr) }, d.log)
        }
        if (!shared && !busy.has(pr)) await this.run(pr, { kind: 'ready_for_review' })
      }).catch((e: unknown) => d.log(`volley: PR #${pr}: shared-head label: ${e instanceof Error ? e.message : String(e)}`)))
    }
    return n
  }

  /**
   * Startup: an expert whose last recorded verdict never got its check (the
   * daemon stopped between the review and the check) gets it now, on the
   * verdict's own head. Shared heads are left alone (A9).
   */
  private reconcileChecks(): number {
    const { d } = this
    let n = 0
    for (const pr of d.store.openPrs()) {
      const st = d.store.prState(pr, d.identities)
      if (st === undefined || this.sharedHead(pr, st.head)) continue
      for (const [name, es] of Object.entries(st.experts)) {
        const op = es.lastOpinion
        if (es.escalated || op === undefined || op.state === 'DISMISSED') continue
        const want: ExpertCheckState = op.state === 'APPROVED' ? 'approved' : 'changes'
        const last = d.store.expertCheck(pr, name)
        if (last?.sha === op.sha && last.state === want) continue
        n++
        this.track(this.queue.forPr(pr, () => this.check(pr, name, want, want === 'approved' ? 'approved' : 'changes requested', op.sha))
          .catch((e: unknown) => d.log(`volley: PR #${pr}: reconciling ${name}'s check: ${e instanceof Error ? e.message : String(e)}`)))
      }
    }
    return n
  }

  /** Run one stored event; true to ack it. */
  async handle(ev: StoredEvent): Promise<boolean> {
    try {
      if (await this.d.halted()) return false
      await this.run(ev.pr, ev.event, ev.id)
      return true
    } catch (e) {
      if (e instanceof HaltedError || e instanceof HeadsUnknownError) return false
      // A9: the shared-head sweep labels it and re-routes it once the heads differ.
      if (e instanceof SharedHeadError) {
        this.d.log(e.message)
        return true
      }
      throw e
    }
  }

  /**
   * Route one event for `pr` and execute its actions, in order. Every router
   * input (state, head patch ids, changed paths) comes from one snapshot: when
   * the poller moved the head while the ids were computed, routing starts
   * again on the new snapshot, so nothing is decided for one head with
   * another head's facts.
   */
  async run(pr: number, event: VolleyEvent, eventId?: number): Promise<void> {
    const { d } = this
    if (event.kind === 'merge_group') return this.mergeGroup(event.pr, event.sha)
    const closing = d.store.getSnapshot(pr)
    if (closing !== undefined) {
      // Metrics never block routing or the drop.
      try { recordSnapshotOutcomes(d.store, closing, d.identities, d.now()) } catch (e) {
        d.log(`volley: PR #${pr}: recording thread outcomes failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (event.kind === 'closed') {
      d.store.dropPr(pr, d.now())
      return
    }
    for (let attempt = 0; attempt < MAX_ROUTE_ATTEMPTS; attempt++) {
      const snap = d.store.getSnapshot(pr)
      if (snap === undefined || snap.closed) return
      if (this.sharedHead(pr, snap.head)) {
        d.log(`volley: PR #${pr}: head ${snap.head.slice(0, 7)} is shared with another open PR: no job, no check (A9)`)
        return
      }
      this.select(pr, snap)
      const headPatchIds = await this.patch.of(pr, snap.base, snap.head)
      const changed = event.kind === 'head_moved' || event.kind === 'author_pushed'
        ? await this.patch.changed(pr, snap.base, event.old, snap.head)
        : undefined
      const st = d.store.prState(pr, d.identities, headPatchIds)
      if (st === undefined) return
      if (st.head !== snap.head || d.store.getSnapshot(pr)?.base !== snap.base) {
        d.log(`volley: PR #${pr}: the head moved while routing ${event.kind}: routing again on ${st.head.slice(0, 7)}`)
        continue
      }
      const ctx: ExecContext = { d, pr, event, ...(eventId === undefined ? {} : { eventId }) }
      for (const action of route(event, st, d.roster, changed)) await this.execute(ctx, action)
      return
    }
    d.log(`volley: PR #${pr}: the head kept moving while routing ${event.kind}; its own head events route it`)
  }

  /** The PR's head now (the poller may have moved it since an action was decided). */
  private headNow(pr: number): string | undefined {
    return this.d.store.getSnapshot(pr)?.head
  }

  /** Record every expert the PR's facts select, with how it was selected. */
  private select(pr: number, snap: Snapshot): void {
    const trusted = { ...snap, labels: trustedLabels(snap, this.d.identities) }
    for (const name of selectExperts(prFacts(snap, this.d.identities), this.d.roster).experts) {
      this.d.store.select(pr, name, selectedByFor(expertOf(this.d, name), trusted))
    }
  }

  private state(pr: number, snap: Snapshot): Promise<PrState | undefined> {
    return this.patch.of(pr, snap.base, snap.head).then((ids) => this.d.store.prState(pr, this.d.identities, ids))
  }

  async execute(ctx: ExecContext, a: Action): Promise<void> {
    const { d, pr } = ctx
    switch (a.kind) {
      case 'ignore':
        d.log(`volley: PR #${pr} ${ctx.event.kind}: ${a.reason}`)
        return
      case 'drop':
        d.store.dropPr(pr, d.now())
        return
      case 'carry':
        // A carry stands only for the head it was decided for.
        if (this.headNow(pr) !== a.sha) {
          d.log(`volley: PR #${pr}: carry of ${a.expert} to ${a.sha.slice(0, 7)} dropped: the head moved`)
          return
        }
        d.store.setCarriedTo(pr, a.expert, a.sha)
        return
      case 'set_check':
        if (this.headNow(pr) !== a.sha) {
          d.log(`volley: PR #${pr}: ${a.expert}'s check on ${a.sha.slice(0, 7)} dropped: the head moved`)
          return
        }
        return this.check(pr, a.expert, a.status === 'completed' ? 'failed' : a.status, a.title, a.sha)
      case 'escalate':
        return this.escalate(pr, a.expert, a.reason)
      case 'approve':
        if (this.headNow(pr) !== a.sha) {
          d.log(`volley: PR #${pr}: rule approve of ${a.expert} on ${a.sha.slice(0, 7)} dropped: the head moved`)
          return
        }
        return this.approve(ctx, a.expert, a.sha)
      case 'review':
        return this.review(ctx, a.expert, a.since, a.reset === true, a.blocks)
      case 'followup':
        return this.followup(ctx, a.expert, a.threads)
      case 'author_respond':
        if (d.author === undefined || !authorEnabled(d.cfg, pr)) {
          d.log(`volley: PR #${pr}: author-respond for ${a.expert} not run (the author side runs only on opted-in PRs)`)
          return
        }
        return d.author.respond(ctx, a.expert, a.threads)
      case 'ci_push':
        if (d.author === undefined || !authorEnabled(d.cfg, pr)) {
          d.log(`volley: PR #${pr}: CI push not made (the author side runs only on opted-in PRs)`)
          return
        }
        return d.author.ciPush(ctx)
      case 'post_gate':
        return this.postGate(pr)
    }
  }

  // -- checks, gate, escalation -------------------------------------------

  private async check(pr: number, expert: string, state: ExpertCheckState, title: string, sha?: string): Promise<void> {
    const snap = this.d.store.getSnapshot(pr)
    const head = sha ?? snap?.head
    if (head === undefined) return
    await this.guardPr(pr)
    await setExpertCheck({ sha: head, expert, state, title, prUrl: prUrl(pr) }, this.d.sink, this.d.log)
    this.d.store.recordExpertCheck(pr, expert, head, state)
  }

  private async postGate(pr: number): Promise<void> {
    const { d } = this
    const snap = d.store.getSnapshot(pr)
    if (snap === undefined) return
    const st = await this.state(pr, snap)
    if (st === undefined) return
    const verdict = computeGate(st, selectExperts(prFacts(snap, d.identities), d.roster))
    await this.guardPr(pr)
    await postGate(snap.head, verdict, d.sink, { name: d.cfg.gateName as GateName, detailsUrl: prUrl(pr) }, d.log)
  }

  /**
   * A4/A10: the entry PR's own gate on the group sha, carried only when the
   * group's diff of that PR (`<group>^1...<group>`) has the same per-path ids
   * as the PR's reviewed diff. Never a review; any doubt posts a failing gate.
   */
  private async mergeGroup(pr: number, sha: string): Promise<void> {
    const { d } = this
    const snap = d.store.getSnapshot(pr)
    let verdict: GateVerdict
    if (snap === undefined) {
      verdict = { pass: false, title: `merge group: PR #${pr} is not one the volley tracks`, summary: `group ${sha}` }
    } else {
      const reviewed = await this.patch.of(pr, snap.base, snap.head)
      const inGroup = await this.patch.of(pr, `${sha}^1`, sha)
      const st = await this.state(pr, snap)
      if (reviewed === undefined || inGroup === undefined || st === undefined) {
        verdict = { pass: false, title: `merge group: could not compare PR #${pr}'s diff in the group with the reviewed diff`, summary: `group ${sha}, head ${snap.head}` }
      } else {
        const differ = changedSince(reviewed, inGroup)
        verdict = differ.length === 0
          ? computeGate(st, selectExperts(prFacts(snap, d.identities), d.roster))
          : { pass: false, title: `merge group: PR #${pr}'s diff in the group differs from the reviewed diff`, summary: ['paths whose diff differs:', ...differ.map((p) => `- ${p}`)].join('\n') }
      }
    }
    await guardPost(d)
    await postGate(sha, verdict, d.sink, { name: d.cfg.gateName as GateName }, d.log)
  }

  /**
   * Label, notify the operator, then mark the expert escalated (M5): a halt
   * or a failed post before the notice leaves it unescalated, so the
   * replayed event escalates it again and the notice is never lost.
   */
  private async escalate(pr: number, expert: string, reason: string): Promise<void> {
    const { d } = this
    await this.guardPr(pr)
    await d.sink.label(pr, 'review:escalated', 'add')
    await d.sink.notice(pr, {
      expert, reason: (ESCALATION_REASONS as readonly string[]).includes(reason) ? reason as EscalationReason : 'round limit',
      rounds: d.store.rounds(pr, expert), budgetUsed: d.store.budgetUsed(pr), operator: d.identities.operator,
    })
    d.store.setEscalated(pr, expert, true)
    await this.check(pr, expert, 'escalated', `escalated: ${reason}`)
  }

  // -- the rule approve ------------------------------------------------------

  /**
   * `rv post-review` APPROVE as the expert: a script rule, no LLM (§5.2).
   * Idempotent across a replayed event (M6): it posts under a run marker
   * with its intent written first, so a retry after a crash between the post
   * and the record finds the marker and records it, posting nothing again.
   */
  private async approve(ctx: ExecContext, name: string, sha: string): Promise<void> {
    const { d, pr } = ctx
    const eventMarker = ctx.eventId === undefined ? undefined : `volley-event-${ctx.eventId}-${name}-approve`
    if (eventMarker !== undefined && await this.recoverPosted(pr, name, eventMarker)) return
    const snap = d.store.getSnapshot(pr)
    if (snap === undefined || snap.head !== sha) return
    const ids = await this.patch.of(pr, snap.base, sha)
    const jobId = this.jobId(pr, 'approve', name)
    d.store.recordJob({ id: jobId, pr, expert: name, kind: 'review', head: sha, startedAt: d.now() })
    await this.guardPr(pr)
    const marker = eventMarker ?? `volley-${jobId}-${name}`
    const result: ReviewResult = { verdict: 'APPROVE', summary: 'No blocking thread of mine is left open on this head: approved by the volley rule.', comments: [] }
    d.store.putPostIntent(marker, pr, name, JSON.stringify({ event: 'APPROVE', head: sha, base: snap.base, blocks: [] } satisfies PostIntent), d.now())
    const posted = await postReview({ pr, expert: name, head: sha, result, diffLines: diffLinesOf([]), openFromExpert: 0, runMarker: marker }, d.sink, d.log)
    if (posted.event !== 'APPROVE') {
      d.store.clearPostIntent(marker)
      return
    }
    const recorded = d.store.recordVerdict(pr, { expert: name, state: 'APPROVED', sha, base: snap.base, patchIds: ids ?? {} }, jobId, d.now())
    d.store.clearPostIntent(marker)
    if (!recorded) {
      d.log(`volley: PR #${pr}: ${name}'s rule approve was overtaken by a dismissal: no check posted`)
      return
    }
    d.store.setLastReviewed(pr, name, sha, jobId)
    await this.check(pr, name, 'approved', 'approved', sha)
  }

  /** Contract 3: a job from before a dismissal or a drop posts nothing at all. */
  private fenced(pr: number, name: string, jobId: string, what: string): boolean {
    if (this.d.store.jobCurrent(jobId)) return false
    this.d.log(`volley: PR #${pr}: ${name}'s ${what} is from before a dismissal or a drop: nothing posted`)
    return true
  }

  /** The reply id for a post (contract 8): see `replyKey`. */
  private replyKey(ctx: ExecContext, jobId: string, who: string, thread: string, content: unknown): string {
    return replyKey(ctx, jobId, who, thread, content)
  }

  // -- harness jobs ------------------------------------------------------------

  private jobId(pr: number, kind: string, expert: string): string {
    return `${pr}-${kind}-${expert}-${randomBytes(4).toString('hex')}`
  }

  /**
   * One harness job in a fresh, private job root (contract 19): `cwd/`
   * (empty), `in/` (context and prompt), `out/`, the worktree checked out at
   * `head`, and a copy of the pack; the harness adds the job HOME and its
   * sockets. Every attempt's usage is recorded. `after` runs while the
   * worktree still exists (the author side commits from it); the root is
   * removed after that.
   *
   * An author job (`kind: 'author'`) runs the author prompt on the
   * `AUTHOR_ENGINE`, over `expert`'s threads, with a writable worktree.
   */
  async harnessJob<T>(spec: {
    pr: number; kind: HarnessJobKind; expert: Expert; head: string; snap: Snapshot
    since?: string; threads?: readonly string[]; rejudge?: readonly string[]
  }, after: (job: { jobId: string; result: JobResult; worktree: string }) => Promise<T>): Promise<T> {
    const { d } = this
    const { pr, kind, expert, head, snap } = spec
    const author = kind === 'author'
    const engine = author ? AUTHOR_ENGINE : expert.engine
    const jobId = this.jobId(pr, kind, expert.name)
    d.store.recordJob({ id: jobId, pr, expert: expert.name, kind: author ? 'author_respond' : kind, head, startedAt: d.now() })
    const jobsDir = d.jobsDir ?? VOLLEY_JOBS_DIR
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 })
    const jobRoot = join(jobsDir, jobId)
    mkdirSync(jobRoot, { mode: 0o700 })
    chmodSync(jobRoot, 0o700)
    const worktree = join(jobRoot, 'worktree')
    let worktreeAdded = false
    try {
      for (const sub of ['cwd', 'in', 'out']) mkdirSync(join(jobRoot, sub), { mode: 0o700 })
      await d.repo.ensure(pr, [snap.base, head, ...(spec.since === undefined ? [] : [spec.since])])
      await d.repo.addWorktree(worktree, head)
      worktreeAdded = true
      const packRoot = await d.packRoot()
      const packDir = join(jobRoot, 'pack')
      cpSync(packRoot, packDir, { recursive: true })
      const contextPath = join(jobRoot, 'in', 'context.md')
      await this.bundle(pr, snap, expert, head, worktree, contextPath, spec)
      const prompt = d.renderPrompt(kind, author ? undefined : expert, packDir, { contextPath, packDir, engine })
      if (!author) await this.check(pr, expert.name, 'in_progress', `${kind} running`, head)
      const result = await this.queue.slot(engine, () => d.runJob({
        kind, pr, ...(author ? {} : { expert }), engine, jobRoot, worktree, packDir, contextPath,
        resultPath: join(jobRoot, 'out', 'result.json'), prompt, turnCap: author ? AUTHOR_TURN_CAP : expert.turnCap[kind === 'review' ? 'review' : 'followup'],
      }))
      const attempts = result.attempts.length > 0 ? result.attempts : [{ engine, usage: result.usage }]
      // The skills read belong to the run that produced the result: its last attempt.
      const skills = result.ok ? result.skillsRead.flatMap((p) => skillName(p) ?? []).join(',') : ''
      for (const at of attempts) {
        d.store.recordUsage(jobId, at.usage, { kind, expert: expert.name, engine: at.engine, ...(skills !== '' && at === attempts.at(-1) ? { skills } : {}) })
      }
      return await after({ jobId, result, worktree })
    } finally {
      if (worktreeAdded) await d.repo.removeWorktree(worktree).catch((e: unknown) => d.log(`volley: job ${jobId}: worktree removal: ${String(e)}`))
      rmSync(jobRoot, { recursive: true, force: true })
    }
  }

  /** The context bundle for one job (context.ts), with the brief, prior threads and PR-level blocks. */
  private async bundle(pr: number, snap: Snapshot, expert: Expert, head: string, worktree: string, out: string,
    opts: { since?: string; threads?: readonly string[]; rejudge?: readonly string[] }): Promise<ContextResult> {
    const { d } = this
    const brief = await d.brief(snap)
    // Every own-diff path changed since the judged head is shown, even with no diff text (undefined: unknown).
    const changed = opts.since === undefined ? undefined : await this.patch.changed(pr, snap.base, opts.since, head)
    return d.writeContext({
      pr: { number: pr, base: snap.base, head, ...(brief.issue === undefined ? {} : { briefIssue: brief.issue }), briefBody: brief.body, body: snap.body },
      expert, selectedBy: d.store.prState(pr, d.identities)?.experts[expert.name]?.selectedBy ?? 'globs',
      worktree, out, priorThreads: this.contextThreads(snap),
      prBlocks: d.store.prBlocks(pr),
      ...(opts.since === undefined ? {} : { since: opts.since }),
      ...(changed === undefined ? {} : { changedSince: changed }),
      ...(opts.threads === undefined ? {} : { threads: opts.threads }),
      ...(opts.rejudge === undefined ? {} : { rejudge: opts.rejudge }),
    })
  }

  /** A throwaway worktree at the PR head in its own private root (the CI push, `rv context`). */
  async scratchWorktree(pr: number, snap: Snapshot, extra: readonly string[] = []): Promise<{ worktree: string; remove: () => Promise<void> }> {
    const { d } = this
    const jobsDir = d.jobsDir ?? VOLLEY_JOBS_DIR
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 })
    const root = join(jobsDir, this.jobId(pr, 'scratch', 'daemon'))
    mkdirSync(root, { mode: 0o700 })
    const worktree = join(root, 'worktree')
    const remove = async (): Promise<void> => {
      await d.repo.removeWorktree(worktree).catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
    try {
      await d.repo.ensure(pr, [snap.base, snap.head, ...extra])
      await d.repo.addWorktree(worktree, snap.head)
    } catch (e) {
      await remove()
      throw e
    }
    return { worktree, remove }
  }

  /** `rv context`: the bundle an expert's job would read, written to `out`. */
  async contextFor(pr: number, snap: Snapshot, expert: Expert, out: string, opts: { since?: string; threads?: readonly string[] }): Promise<ContextResult> {
    const scratch = await this.scratchWorktree(pr, snap, opts.since === undefined ? [] : [opts.since])
    try {
      return await this.bundle(pr, snap, expert, snap.head, scratch.worktree, out, opts)
    } finally {
      await scratch.remove()
    }
  }

  /** Every volley thread with its anchor line and its known-identity comments (contract 9). */
  private contextThreads(snap: Snapshot): ContextThread[] {
    const out: ContextThread[] = []
    for (const t of snap.threads) {
      const thread = toThreadState(t, this.d.identities)
      if (thread === undefined) continue
      const comments = t.comments.filter((c) => actorOf(c.by, this.d.identities).kind !== 'unknown').map((c) => c.body)
      out.push({ thread, comments, ...(t.line === undefined ? {} : { line: t.line }) })
    }
    return out
  }

  /**
   * Is a result for `jobHead` still postable? Yes when the head did not move,
   * or when the PR's own diff is identical on the new head
   * (`changedSince(judged, new)` is empty: a merge from main that left every
   * own-diff path alone). Any own-diff change at all, in a file the result
   * names or not, means the job never judged the new head: rerun it. A posted
   * result always names the judged sha; the router's carry-forward decides
   * whether it covers the new head. `undefined` (closed, or gone) means drop it.
   */
  private async postable(pr: number, jobHead: string, base: string): Promise<{ ok: boolean; head: string } | undefined> {
    const now = this.d.store.getSnapshot(pr)
    if (now === undefined || now.closed) return undefined
    if (now.head === jobHead) return { ok: true, head: jobHead }
    const changed = await this.patch.changed(pr, base, jobHead, now.head)
    return { ok: changed !== undefined && changed.length === 0, head: now.head }
  }

  /** Run a review (spec §5.2), posting it only against a head it still describes. */
  private async review(ctx: ExecContext, name: string, since: string | undefined, reset: boolean, blocks?: readonly string[]): Promise<void> {
    const { d, pr, event } = ctx
    const expert = expertOf(d, name)
    // A re-judge of PR-level blocks (I3) is one round, like a follow-up; a retried event does not count it twice.
    if (blocks !== undefined) this.countRound(ctx, name)
    if (reset) {
      d.store.resetExpert(pr, name)
      d.store.clearReviewFailures(pr, name)
      d.log(`volley: PR #${pr}: operator reset of ${name}: one review runs past the budget (${Math.round(d.store.budgetUsed(pr))} of ${expert.tokenBudgetPerPr} spent)`)
    }
    const known = d.store.prState(pr, d.identities)?.experts[name]
    if (known?.selected !== true) d.store.select(pr, name, event.kind === 'command' ? 'command' : 'label')
    // A retried event: when the earlier attempt's review is already on GitHub
    // (its marker), apply what that attempt recorded, before any model run.
    const eventMarker = ctx.eventId === undefined ? undefined : `volley-event-${ctx.eventId}-${name}`
    if (eventMarker !== undefined && await this.recoverPosted(pr, name, eventMarker)) return
    let snap = d.store.getSnapshot(pr)
    let ran: string | undefined
    for (let run = 0; snap !== undefined && run <= MAX_STALE_RERUNS; run++) {
      const head = snap.head
      ran = head
      d.store.setReviewPending(pr, name, head)
      let job: { jobId: string; result: JobResult }
      try {
        job = await this.harnessJob({ pr, kind: 'review', expert, head, snap, ...(since === undefined ? {} : { since }), ...(blocks === undefined ? {} : { rejudge: blocks }) }, async (j) => j)
      } catch (e) {
        if (e instanceof HaltedError || e instanceof HeadsUnknownError) throw e
        return this.reviewFailed(pr, name, head, since, e instanceof Error ? e.message : String(e), 'job error')
      }
      const { jobId, result } = job
      if (!result.ok) return this.reviewFailed(pr, name, head, since, `${result.reason}: ${result.detail}`, result.reason)
      d.store.clearReviewFailures(pr, name)
      const review = result.result as ReviewResult
      const when = await this.postable(pr, head, snap.base)
      if (when === undefined) return
      if (!when.ok) {
        if (reset) {
          // The reset grants one review past the budget, not one per head move.
          // It is still owed: requeue it within the budget, or a never-judged expert stalls with it pending.
          d.log(`volley: PR #${pr}: ${name}'s reset review of ${head.slice(0, 7)} is stale (head ${when.head.slice(0, 7)}): not rerun past the budget`)
          return this.requeueReview(pr, name, head)
        }
        d.log(`volley: PR #${pr}: ${name}'s review of ${head.slice(0, 7)} is stale (head ${when.head.slice(0, 7)}): rerunning`)
        snap = d.store.getSnapshot(pr)
        continue
      }
      const marker = eventMarker ?? `volley-${jobId}-${name}`
      await this.guardPr(pr)
      const files: FetchedFile[] = await d.fetchers.files(pr)
      // M3: GitHub lists the files of its CURRENT head. If the head moved since
      // `postable` (the poller saw it, or the listed paths are not the judged
      // head's own diff), the anchors would be checked against another diff: rerun.
      const judgedIds = await this.patch.of(pr, snap.base, head)
      const listed = files.map((f) => f.path).sort().join('\n')
      if (this.headNow(pr) !== when.head || (judgedIds !== undefined && files.length > 0 && listed !== Object.keys(judgedIds).sort().join('\n'))) {
        d.log(`volley: PR #${pr}: ${name}'s review of ${head.slice(0, 7)}: the PR's files moved while posting: rerunning`)
        snap = d.store.getSnapshot(pr)
        continue
      }
      // The fence is read last, after the network reads, just before the post (contract 3).
      if (this.fenced(pr, name, jobId, 'review')) return
      const openFromExpert = threadStates(snap, d.identities).filter((t) => t.expert === name && !t.resolved).length
      const input = {
        pr, expert: name, head, result: review, diffLines: diffLinesOf(files), openFromExpert, runMarker: marker,
        ...(d.cfg.maxContinuations === undefined ? {} : { maxContinuations: d.cfg.maxContinuations }),
      }
      const plan = buildReviewPayload(review, input.diffLines, { head, openFromExpert, runMarker: marker, log: () => undefined,
        ...(input.maxContinuations === undefined ? {} : { maxContinuations: input.maxContinuations }) })
      const intent: PostIntent = { event: plan.payload.event, head, base: snap.base, blocks: plan.blockingNotInline.map((c) => blockOf(name, c, head)) }
      d.store.putPostIntent(marker, pr, name, JSON.stringify(intent), d.now())
      const posted = await postReview(input, d.sink, d.log)
      for (const c of posted.unposted) {
        await retrying(2, () => d.sink.comment(pr, name, c)).catch((e: unknown) => d.log(`volley: PR #${pr}: ${name}: a continuation stayed unposted: ${String(e)}`))
      }
      // The review is out: from here on nothing aborts the event, or a replay would post it twice.
      const ok = await this.applyPosted(pr, name, jobId, { event: posted.event, head, base: snap.base, blocks: posted.blockingNotInline.map((c) => blockOf(name, c, head)) })
      d.store.clearPostIntent(marker)
      this.recordPreExisting(pr, name, verifyPreExisting(review, input.diffLines).result)
      if (!ok) {
        d.log(`volley: PR #${pr}: ${name}'s review was overtaken by a dismissal as it posted: no check posted`)
        return
      }
      if (blocks !== undefined) this.clearRejudged(pr, name, blocks, review.cleared ?? [], posted.blockingNotInline.map((c) => prBlockId(name, c)))
      await this.reviewCheck(pr, name, posted.event, head)
      return
    }
    if (ran === undefined) return
    if (this.headNow(pr) === ran) {
      // M3 kept refusing on a head that did not move: a failure, counted toward escalation, not a requeue loop.
      return this.reviewFailed(pr, name, ran, since, 'the PR\'s listed files never matched the judged head\'s diff', 'files mismatch')
    }
    d.log(`volley: PR #${pr}: ${name}: the head kept moving`)
    this.requeueReview(pr, name, ran)
  }

  /**
   * I2: a review owed to `stale`, a head the PR has left, is dropped: its
   * `reviewPending` is cleared and a review is queued on the PR for the head
   * it is at when that task runs, `since` the expert's `judgedSha`. The task
   * does nothing when the expert already judged that head, has a review
   * pending there (a head event queued one), or escalated. Failures counted
   * so far stay counted (`review_failures` is per PR and expert, across heads).
   */
  private requeueReview(pr: number, name: string, stale: string): void {
    const { d } = this
    if (d.store.prState(pr, d.identities)?.experts[name]?.reviewPending === stale) d.store.setReviewPending(pr, name, undefined)
    const ctx: ExecContext = { d, pr, event: { kind: 'ready_for_review' } }
    this.track(this.queue.forPr(pr, async () => {
      const snap = d.store.getSnapshot(pr)
      const es = d.store.prState(pr, d.identities)?.experts[name]
      if (snap === undefined || snap.closed || es === undefined || es.selected !== true || es.escalated || this.sharedHead(pr, snap.head)) return
      if (es.reviewPending !== undefined || judgedSha(es) === snap.head) return
      const since = judgedSha(es)
      d.log(`volley: PR #${pr}: ${name}: review requeued on ${snap.head.slice(0, 7)}${since === undefined ? '' : ` since ${since.slice(0, 7)}`}`)
      await this.execute(ctx, { kind: 'review', expert: name, ...(since === undefined ? {} : { since }) })
      await this.postGate(pr)
    }).catch((e: unknown) => d.log(`volley: PR #${pr}: ${name}'s requeued review: ${e instanceof Error ? e.message : String(e)}`)))
  }

  /**
   * The review's verified `pre-existing` findings (problems the PR did not
   * introduce; `review` has been through `verifyPreExisting`), kept for the
   * planning session to file as follow-up issues (`rv pre-existing`). One
   * decorated `security` or `crypto` is flagged security-relevant. The
   * daemon never files them: the expert Apps have no issues permission, and
   * the tracker is searched for duplicates first.
   */
  private recordPreExisting(pr: number, name: string, review: ReviewResult): void {
    const { d } = this
    for (const c of review.comments.filter((x) => x.decorations.includes('pre-existing'))) {
      const line = c.line ?? c.startLine
      d.store.addPreExisting({
        pr, expert: name, subject: c.subject, body: c.body,
        securityRelevant: c.decorations.includes('security') || c.decorations.includes('crypto'),
        ...(c.path === undefined ? {} : { path: c.path }), ...(line === undefined ? {} : { line }),
      }, d.now())
    }
  }

  /**
   * A review job failed (I2). The review is still owed, so `reviewPending`
   * stays set (the gate and the approve rule keep waiting) until a retry
   * posts or the expert escalates. The failure is counted per (PR, expert)
   * across heads in the store, so new heads never dodge the limit; the job
   * is retried with a doubling delay (`tick`), and at `maxReviewFailures`
   * the expert escalates with a notice to the operator.
   */
  private async reviewFailed(pr: number, name: string, head: string, since: string | undefined, detail: string, reason: string): Promise<void> {
    const { d } = this
    d.log(`volley: PR #${pr}: ${name} review of ${head.slice(0, 7)} failed: ${detail}`)
    const failures = d.store.bumpReviewFailures(pr, name, head, since)
    const max = d.cfg.maxReviewFailures ?? DEFAULT_MAX_REVIEW_FAILURES
    if (failures >= max) {
      d.store.setReviewPending(pr, name, undefined)
      return this.escalate(pr, name, 'review failures')
    }
    const delay = (d.cfg.reviewRetryMs ?? DEFAULT_REVIEW_RETRY_MS) * 2 ** (failures - 1)
    d.store.scheduleReviewRetry(pr, name, head, d.now() + delay)
    await this.check(pr, name, 'failed', `review failed: ${reason} (attempt ${failures} of ${max}, retrying)`, head)
  }

  /**
   * Failed reviews whose retry is due (I2), each run on its PR's queue as a
   * review of the same head with the same `since`, then the gate. A retry
   * whose expert escalated, or whose PR closed, is dropped. One whose head is
   * no longer the PR's is dropped and requeued on the new head
   * (`requeueReview`). Nothing runs on a shared head (A9).
   */
  private dispatchReviewRetries(): number {
    const { d } = this
    let n = 0
    for (const r of d.store.dueReviewRetries(d.now())) {
      d.store.scheduleReviewRetry(r.pr, r.expert, r.head, undefined)
      const snap = d.store.getSnapshot(r.pr)
      const es = d.store.prState(r.pr, d.identities)?.experts[r.expert]
      if (snap === undefined || snap.closed || es?.escalated !== false || es.selected !== true) {
        d.log(`volley: PR #${r.pr}: ${r.expert}'s review retry for ${r.head.slice(0, 7)} dropped: the PR moved on`)
        continue
      }
      if (snap.head !== r.head) {
        d.log(`volley: PR #${r.pr}: ${r.expert}'s review retry for ${r.head.slice(0, 7)} dropped: the head moved to ${snap.head.slice(0, 7)}`)
        this.requeueReview(r.pr, r.expert, r.head)
        n++
        continue
      }
      if (this.sharedHead(r.pr, r.head)) {
        d.log(`volley: PR #${r.pr}: ${r.expert}'s review retry for ${r.head.slice(0, 7)} dropped: the head is shared (A9)`)
        continue
      }
      n++
      const ctx: ExecContext = { d, pr: r.pr, event: { kind: 'ready_for_review' } }
      this.track(this.queue.forPr(r.pr, async () => {
        await this.execute(ctx, { kind: 'review', expert: r.expert, ...(r.since === undefined ? {} : { since: r.since }) })
        await this.postGate(r.pr)
      }).catch((e: unknown) => d.log(`volley: PR #${r.pr}: ${r.expert}'s review retry: ${e instanceof Error ? e.message : String(e)}`)))
    }
    return n
  }

  /**
   * What a posted review records (contracts 2, 5, 10): the verdict on the
   * judged head, `lastReviewed`, the cleared pending review, and a PR-level
   * block per blocking finding not posted inline. False when the dismissal
   * fence refused the verdict or `lastReviewed`.
   */
  private async applyPosted(pr: number, name: string, jobId: string, p: PostIntent): Promise<boolean> {
    const { d } = this
    const ids = await this.patch.of(pr, p.base, p.head)
    const state = p.event === 'APPROVE' ? 'APPROVED' : p.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : undefined
    const recorded = state === undefined || d.store.recordVerdict(pr, { expert: name, state, sha: p.head, base: p.base, patchIds: ids ?? {} }, jobId, d.now())
    const judged = d.store.setLastReviewed(pr, name, p.head, jobId)
    // Only the head this review judged stops being pending; a review owed to another head still is.
    if (d.store.prState(pr, d.identities)?.experts[name]?.reviewPending === p.head) d.store.setReviewPending(pr, name, undefined)
    for (const b of p.blocks) d.store.addPrBlock(pr, b, jobId, d.now())
    return recorded && judged
  }

  /**
   * A review an earlier attempt posted under `marker` but never recorded: its
   * intent's records are applied (verdict and check on the intent's own head)
   * and nothing is posted again. False when there is nothing to recover.
   */
  private async recoverPosted(pr: number, name: string, marker: string): Promise<boolean> {
    const { d } = this
    const earlier = d.store.getPostIntent(marker)
    if (earlier === undefined || !(await this.markedReviewPosted(pr, name, marker))) return false
    const intent = JSON.parse(earlier) as PostIntent
    d.log(`volley: PR #${pr}: ${name}'s review under ${marker} was already posted on ${intent.head.slice(0, 7)}: recording it, not posting or running again`)
    const jobId = this.jobId(pr, 'recover', name)
    d.store.recordJob({ id: jobId, pr, expert: name, kind: 'review', head: intent.head, startedAt: d.now() })
    if (this.fenced(pr, name, jobId, 'recovered review')) return true
    const ok = await this.applyPosted(pr, name, jobId, intent)
    d.store.clearPostIntent(marker)
    if (ok) await this.reviewCheck(pr, name, intent.event, intent.head)
    return true
  }

  /** The expert check after a review posted; a halt now only delays it (the review itself is out). */
  private async reviewCheck(pr: number, name: string, event: PostIntent['event'], head: string): Promise<void> {
    const state: ExpertCheckState = event === 'APPROVE' ? 'approved' : event === 'REQUEST_CHANGES' ? 'changes' : 'in_progress'
    try {
      await this.check(pr, name, state, event === 'COMMENT' ? 'reviewed: comments open' : event === 'APPROVE' ? 'approved' : 'changes requested', head)
    } catch (e) {
      if (!(e instanceof HaltedError)) throw e
      this.d.log(`volley: PR #${pr}: halted after ${name}'s review posted: its check waits (startup reconciliation posts it)`)
    }
  }

  /** Is a review by `name`'s App carrying the run marker already on the PR? */
  private async markedReviewPosted(pr: number, name: string, marker: string): Promise<boolean> {
    const logins = Object.entries(this.d.identities.experts).filter(([, n]) => n === name).map(([l]) => l.toLowerCase())
    const line = runMarkerLine(marker)
    return (await this.d.fetchers.reviews(pr)).some((r) => logins.includes(r.by.toLowerCase()) && r.body.split('\n').some((l) => l.trim() === line))
  }

  /** One round for `name` (a follow-up, or a re-judge of PR-level blocks); a retried event does not count it twice. */
  private countRound(ctx: ExecContext, name: string): void {
    const { d, pr } = ctx
    const round = ctx.eventId === undefined ? undefined : `event-${ctx.eventId}:round:${name}`
    if (round === undefined || d.store.claimReply(round, pr, d.now()) === 'new') {
      d.store.bumpRound(pr, name)
      if (round !== undefined) d.store.markReplyPosted(round)
    }
  }

  /**
   * A re-judge's result (I3): clear each block it names in `cleared` that the
   * job was given, is still the expert's open block, and the same review did
   * not raise again. Anything else is ignored.
   */
  private clearRejudged(pr: number, name: string, given: readonly string[], cleared: readonly string[], reraised: readonly string[]): void {
    const { d } = this
    const open = new Set(d.store.prBlocks(pr).filter((b) => b.expert === name).map((b) => b.finding))
    for (const raw of cleared) {
      const id = raw.startsWith(PR_BLOCK_THREAD_PREFIX) ? raw.slice(PR_BLOCK_THREAD_PREFIX.length) : raw
      if (given.includes(id) && open.has(id) && !reraised.includes(id)) {
        d.store.clearPrBlock(pr, name, id, 'expert')
        d.log(`volley: PR #${pr}: ${name} cleared its PR-level block ${id} on a re-judge`)
      } else {
        d.log(`volley: PR #${pr}: ${name}: ignored clearing ${raw} (not a block this re-judge was given, or raised again)`)
      }
    }
  }

  /** A follow-up (one round) on `threads`: replies, downgrades, resolves, PR-level blocks. */
  private async followup(ctx: ExecContext, name: string, threads: readonly string[]): Promise<void> {
    const { d, pr } = ctx
    const expert = expertOf(d, name)
    this.countRound(ctx, name)
    let snap = d.store.getSnapshot(pr)
    for (let run = 0; snap !== undefined && run <= MAX_STALE_RERUNS; run++) {
      const head = snap.head
      const { jobId, result } = await this.harnessJob({ pr, kind: 'followup', expert, head, snap, threads }, async (j) => j)
      if (!result.ok) {
        d.log(`volley: PR #${pr}: ${name} follow-up failed: ${result.reason}: ${result.detail}`)
        await this.check(pr, name, 'failed', `follow-up failed: ${result.reason}`, head)
        return
      }
      const items = result.result as FollowupResult
      const blockItems = items.filter((it) => it.thread.startsWith(PR_BLOCK_THREAD_PREFIX))
      const threadItems = items.filter((it) => !it.thread.startsWith(PR_BLOCK_THREAD_PREFIX))
      const when = await this.postable(pr, head, snap.base)
      if (when === undefined) return
      if (!when.ok) {
        d.log(`volley: PR #${pr}: ${name}'s follow-up on ${head.slice(0, 7)} is stale (head ${when.head.slice(0, 7)}): rerunning`)
        snap = d.store.getSnapshot(pr)
        continue
      }
      if (this.fenced(pr, name, jobId, 'follow-up')) return
      await this.guardPr(pr)
      const now = d.store.getSnapshot(pr) ?? snap
      // I1: the job may touch exactly the threads it was given, never another thread on the PR.
      const given = new Set(threads)
      const scope = threadScope(pr, threadStates(now, d.identities).filter((t) => given.has(t.id)))
      // The whole batch is checked first (scope, ownership, texts): a refusal posts nothing.
      const probe = await postFollowup(name, threadItems, probeSink, scope, d.log)
      if (!probe.ok) {
        d.log(`volley: PR #${pr}: ${name}'s follow-up refused: ${probe.refused.map((r) => `${r.thread}: ${r.reason}`).join('; ')}`)
        await this.check(pr, name, 'failed', 'follow-up refused: a thread out of scope', head)
        return
      }
      for (const item of threadItems) {
        const replyId = this.replyKey(ctx, jobId, name, item.thread, [item.action, item.label, item.body])
        let toResolve: string[] = item.action === 'resolve' ? [item.thread] : []
        if (d.store.claimReply(replyId, pr, d.now()) === 'new') {
          const out = await retrying(3, () => postFollowup(name, [item], d.sink, scope, d.log))
          if (out.ok) toResolve = out.resolve
          d.store.markReplyPosted(replyId)
        }
        for (const thread of toResolve) await this.resolve(pr, thread, name, head, jobId, scope)
      }
      await this.prBlockItems(pr, name, head, snap, jobId, blockItems)
      return
    }
  }

  /** Contract 7: record the attempt, resolve, confirm on success. A fenced job resolves nothing. */
  private async resolve(pr: number, thread: string, expert: string, judged: string, jobId: string, scope: ReturnType<typeof threadScope>): Promise<void> {
    const { d } = this
    const attempt = randomBytes(8).toString('hex')
    if (!d.store.recordThreadResolution(pr, thread, expert, judged, attempt, jobId, d.now())) {
      d.log(`volley: PR #${pr}: ${expert}'s resolve of ${thread} is from before a dismissal or a drop: not resolved`)
      return
    }
    await this.guardPr(pr)
    const out = await d.sink.resolve(thread, expert, scope)
    if (out.ok) d.store.confirmThreadResolution(thread, attempt)
    else d.log(`volley: PR #${pr}: resolve of ${thread} failed: ${out.reason}`)
  }

  /**
   * A follow-up's PR-level block items (contract 10): `resolve`/`downgrade`
   * on one of the expert's own `prblock-<id>` clears it; a `reply` on
   * `prblock-new` with a blocking label is a new PR-level block, posted as a
   * review carrying that one unanchored finding.
   */
  private async prBlockItems(pr: number, name: string, head: string, snap: Snapshot, jobId: string, items: FollowupResult): Promise<void> {
    const { d } = this
    const own = new Set(d.store.prBlocks(pr).filter((b) => b.expert === name).map((b) => b.finding))
    for (const it of items) {
      if (it.thread === NEW_PR_BLOCK_THREAD) {
        if (it.action !== 'reply') continue
        const [first = '', ...rest] = it.body.replace(/\r\n/g, '\n').trim().split('\n')
        const subject = first.trim() === '' ? 'prompt-injection attempt outside the judged threads' : first.trim()
        const finding = { label: it.label, decorations: ['blocking' as const, 'security' as const], subject, body: rest.join('\n').trim() }
        if (!isBlocking(finding)) continue
        if (this.fenced(pr, name, jobId, 'PR-level finding')) continue
        await this.guardPr(pr)
        const posted = await postReview({ pr, expert: name, head, result: { verdict: 'REQUEST_CHANGES', summary: 'Reported from a follow-up.', comments: [finding] }, diffLines: diffLinesOf([]), openFromExpert: 1 }, d.sink, d.log)
        if (posted.event === 'REQUEST_CHANGES') {
          const ids = await this.patch.of(pr, snap.base, head)
          d.store.recordVerdict(pr, { expert: name, state: 'CHANGES_REQUESTED', sha: head, base: snap.base, patchIds: ids ?? {} }, jobId, d.now())
        }
        for (const c of posted.blockingNotInline) d.store.addPrBlock(pr, { expert: name, finding: prBlockId(name, c), subject: c.subject, sha: head }, jobId, d.now())
        continue
      }
      const finding = it.thread.slice(PR_BLOCK_THREAD_PREFIX.length)
      if ((it.action === 'resolve' || it.action === 'downgrade') && own.has(finding)) {
        d.store.clearPrBlock(pr, name, finding, 'expert')
        d.log(`volley: PR #${pr}: ${name} cleared its PR-level block ${finding}`)
      } else {
        d.log(`volley: PR #${pr}: ${name}: ignored ${it.action} on ${it.thread} (not one of its open PR-level blocks)`)
      }
    }
  }
}

/**
 * The write fence for any other pusher (spec §5.2: the integrator's branch
 * update, a fix worker): on a PR the daemon manages, take its per-PR lock
 * first, and refuse while the daemon holds it. A PR the daemon does not
 * manage (all of them in shadow, by default) is not fenced.
 */
export function acquirePushFence(pr: number, holder: string, file: string = VOLLEY_STORE_FILE, now: number = Date.now()):
  { ok: true; release: () => void } | { ok: false; reason: string } {
  if (!existsSync(file)) return { ok: true, release: () => undefined }
  const store = openStore(file)
  if (!store.isManaged(pr)) {
    store.close()
    return { ok: true, release: () => undefined }
  }
  if (!store.tryLockPr(pr, holder, process.pid, now)) {
    store.close()
    return { ok: false, reason: `PR #${pr} is managed by the review volley and its push lock is held: only the daemon pushes to it now` }
  }
  return { ok: true, release: () => { store.unlockPr(pr, holder); store.close() } }
}

/**
 * A reply's id (contract 8), recorded before it is posted: the triggering
 * event (the job, when there is none), who posts, the thread, and a hash of
 * the reply's content. A retried event that produces the same reply skips
 * it, whatever its place in the batch.
 */
export function replyKey(ctx: Pick<ExecContext, 'eventId'>, jobId: string, who: string, thread: string, content: unknown): string {
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 24)
  return `${ctx.eventId === undefined ? jobId : `event-${ctx.eventId}`}:${who}:${thread}:${hash}`
}

/** The PR-level block a CLI operator clears (contract 10). */
export function clearBlockByOperator(store: Store, pr: number, expert: string, finding: string): boolean {
  return store.clearPrBlock(pr, expert, finding, 'operator')
}

/** Every uncleared block, for `rv status`. */
export function openBlocks(store: Store, pr: number): PrBlock[] {
  return store.prBlocks(pr)
}

/** Sleep `ms` (the poll interval). */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Poll forever. */
export async function loop(daemon: Daemon): Promise<never> {
  for (;;) {
    await daemon.tick()
    await sleep(daemon.d.cfg.pollMs)
  }
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

const VOLLEY_CONFIG = (rel: string): string => fileURLToPath(new URL(`../../volley/${rel}`, import.meta.url))

/**
 * Who the volley listens to: the fleet's author identity, the operator, and
 * each roster expert's App bot login from `VOLLEY_EXPERT_LOGINS`
 * (`security=volley-security[bot],crypto=...`). Every roster expert needs one.
 */
export function volleyIdentities(roster: readonly Expert[], env: Record<string, string | undefined> = process.env): Identities {
  const experts: Record<string, string> = {}
  for (const pair of (env['VOLLEY_EXPERT_LOGINS'] ?? '').split(',').map((p) => p.trim()).filter((p) => p !== '')) {
    const [name = '', login = ''] = pair.split('=').map((x) => x.trim())
    if (!roster.some((e) => e.name === name)) throw new Error(`VOLLEY_EXPERT_LOGINS names ${JSON.stringify(name)}, not a roster expert`)
    experts[login] = name
  }
  const missing = roster.filter((e) => !Object.values(experts).includes(e.name)).map((e) => e.name)
  if (missing.length > 0) throw new Error(`VOLLEY_EXPERT_LOGINS has no bot login for: ${missing.join(', ')}`)
  return { experts, author: FLEET_BOT_LOGIN, operator: RELEASE_REVIEW_REQUEST_LOGIN }
}

/** The issue a PR body closes, fixes or resolves (the brief). */
export function briefIssueOf(body: string): number | undefined {
  const m = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i.exec(body)
  return m?.[1] === undefined ? undefined : Number(m[1])
}

/** The killswitch: the halt file at once, the GitHub halt label checked at most once a minute. */
function haltCheck(): () => Promise<boolean> {
  let cached: { at: number; halted: boolean } | undefined
  return async () => {
    if (haltedLocally()) return true
    if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.halted
    const halted = await haltedOnGitHub()
    cached = { at: Date.now(), halted }
    return halted
  }
}

/**
 * The read token the daemon's reads, fetches and clones use: one expert
 * App's token down-scoped to reading (github.ts `readToken`), from
 * `VOLLEY_READ_EXPERT` (default the first roster expert). The author's write
 * token is spent only by the author side and the poster, and the gate App's
 * only on the gate post.
 */
export function volleyReadToken(roster: readonly Expert[], env: Record<string, string | undefined> = process.env): () => Promise<string> {
  const readerName = env['VOLLEY_READ_EXPERT'] ?? roster[0]?.name
  const reader = roster.find((e) => e.name === readerName)
  if (reader === undefined) throw new Error(`VOLLEY_READ_EXPERT names ${String(readerName)}, not a roster expert`)
  return () => readToken(reader)
}

/** The volley's clone (`VOLLEY_REPO_DIR`), fetching with the read token. */
export function volleyRepo(token: () => Promise<string>): VolleyRepo {
  assertVolleyRepoOutsideFleet()
  return gitRepo(VOLLEY_REPO_DIR, token)
}

/**
 * Each engine's binary, resolved to its real path (`resolveEngineBin`). One
 * refused (writable, foreign-owned) is logged and left out, so only that
 * engine's jobs are refused ("no binary configured"), not the whole daemon.
 */
export function resolveEngineBins(env: Record<string, string | undefined>, log: (l: string) => void): Partial<Record<VolleyEngine, string>> {
  const out: Partial<Record<VolleyEngine, string>> = {}
  for (const e of VOLLEY_ENGINES) {
    try { out[e] = resolveEngineBin(e, env[`VOLLEY_${e.toUpperCase()}_BIN`] ?? DEFAULT_ENGINE_BINS[e]) } catch (err) { log(`volley: ${(err as Error).message}`) }
  }
  return out
}

/** The harness host on this machine: engine binaries, egress allowlist, toolchains. */
export function productionHost(log: (l: string) => void): HarnessHost {
  return {
    hostHome: homedir(),
    engineBins: resolveEngineBins(process.env, log),
    runtimeBin: process.execPath,
    egress: loadEgressAllowlist(JSON.parse(readFileSync(VOLLEY_CONFIG('egress.json'), 'utf8'))),
    toolchains: resolveToolchains(homedir()),
    log: (e) => log(`volley harness: ${JSON.stringify(e)}`),
  }
}

/** The materialised skill pack (project skills read from `mainCheckout`'s `origin/main`), re-materialised at most hourly. */
export function packRootCache(mainCheckout: string = VOLLEY_REPO_DIR, lock: () => SkillLock = readSkillLock): () => Promise<string> {
  let pack: { at: number; root: Promise<string> } | undefined
  return () => {
    if (pack === undefined || Date.now() - pack.at > 60 * 60_000) pack = { at: Date.now(), root: materialiseSkills(lock(), VOLLEY_SKILLS_DIR, mainCheckout) }
    return pack.root
  }
}

/** The roster on this host (`orchestrator/volley/roster.json`). */
export const productionRoster = (): Expert[] => loadRoster(JSON.parse(readFileSync(VOLLEY_CONFIG('roster.json'), 'utf8')))

/** Everything the daemon needs on this host (the author side is attached to the `Daemon`, see `runDaemon`). */
export function productionDeps(cfg: DaemonConfig, opts: { sink?: Sink; log?: (l: string) => void } = {}): DaemonDeps {
  const log = opts.log ?? ((l: string) => { process.stderr.write(`${new Date().toISOString()} ${l}\n`) })
  const store = openStore(VOLLEY_STORE_FILE)
  const roster = productionRoster()
  const identities = volleyIdentities(roster)
  const token = volleyReadToken(roster)
  const fetchers = restFetchers({ token, cache: store, gql: graphqlReader(token) })
  const host = productionHost(log)
  const d: DaemonDeps = {
    cfg, store, roster, identities, fetchers, log,
    sink: opts.sink ?? githubSink({ experts: roster }),
    repo: volleyRepo(token),
    runJob: (spec) => runJob(spec, host),
    packRoot: packRootCache(),
    writeContext,
    renderPrompt,
    brief: async (snap) => {
      const issue = briefIssueOf(snap.body)
      if (issue === undefined) return { body: '' }
      const url = repoApiUrl(`issues/${issue}`)
      const cached = store.getHttp(url)
      const res = await etagGet(url, await token(), cached === undefined ? {} : { etag: cached.etag })
      const body = res.status === 304 ? cached?.body : res.body
      if (res.status === 200 && res.etag !== undefined) store.putHttp(url, res.etag, res.body)
      const text = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['body'] : undefined
      return { issue, body: typeof text === 'string' ? text : '' }
    },
    halted: haltCheck(),
    now: Date.now,
    notifyOperator: async (subject, body) => { await notify(subject, body) },
  }
  return d
}

/**
 * Run the daemon forever (`rv daemon`, the systemd unit). `author` builds the
 * author side (author.ts `authorSide`); it runs only on opted-in PRs.
 */
export async function runDaemon(
  raw: { mode: 'shadow' | 'live'; gateName: string; authorOptIn: Set<number> | 'all'; concurrency: number; pollMs: number },
  opts: { author?: (daemon: Daemon) => AuthorSide } = {},
): Promise<never> {
  const cfg = parseDaemonConfig(raw)
  const deps = productionDeps(cfg)
  const daemon = new Daemon(deps)
  if (opts.author !== undefined) deps.author = opts.author(daemon)
  return loop(daemon)
}
