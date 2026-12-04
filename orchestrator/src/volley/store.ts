/**
 * The review volley's local state (spec §5.1, A5, A6): one SQLite file in WAL
 * mode, so a restart re-derives events from the stored snapshots and loses
 * nothing.
 *
 * The daemon runs on Bun and the test suite on Node, so the driver is
 * `bun:sqlite` under Bun and `node:sqlite` under Node, behind the few calls
 * this file makes (the two APIs agree on them).
 *
 * What it holds:
 *  - per PR: the poller's last snapshot, and an event outbox the poller
 *    appends to in the same transaction (the daemon acks each event once it
 *    has run it);
 *  - per (PR, expert): selection, rounds, escalation, `reviewPending`,
 *    `carriedTo`, `lastReviewed` (monotonic, epoch-fenced) and the dismissal
 *    epoch;
 *  - per verdict: expert, state, the judged head, the resolved base sha and
 *    the per-path patch ids (A5);
 *  - per daemon push: its sha and thread map (A6);
 *  - per daemon thread resolution: the head its follow-up judged, with an
 *    attempt id and whether the resolve call was confirmed;
 *  - per PR: an epoch that `dropPr` moves on and never deletes;
 *  - jobs, their usage, thread outcomes, conditional-GET copies, and the
 *    merge-group shas already reported;
 *  - per (PR, expert, finding): PR-level blocks, blocking findings with no
 *    diff line, held until that expert or the operator clears them;
 *  - the write fence (spec §5.2): the PRs the daemon manages (where only it
 *    pushes) and a per-PR lock any pusher to such a PR takes, shared across
 *    processes through this file;
 *  - per reply the daemon posts: an id recorded before the post, so a retry
 *    skips what already went out;
 *  - per (PR, expert, path, subject): problems an expert reported as
 *    `pre-existing` (not introduced by the PR, verified by the poster), for
 *    the planning session to file as follow-up issues (`rv pre-existing`):
 *    path, line, subject and body only, the texts capped, and a
 *    `securityRelevant` flag. Kept when a PR is dropped.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { escapeControls } from './context.js'
import { uncachedEquivalent, type Usage } from './metrics/usage.js'
import { snapshotPrState, type DaemonResolution, type Identities, type OwnPushes, type Snapshot } from './poller.js'
import type { QueueEntry } from './github.js'
import type { ExpertState, OpinionState, PrBlock, PrState, SelectedBy, VolleyEvent } from './router.js'

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

type SqlValue = string | number | null
type Row = Record<string, unknown>

interface Statement {
  run(...params: SqlValue[]): unknown
  get(...params: SqlValue[]): unknown
  all(...params: SqlValue[]): unknown[]
}

interface Db {
  exec(sql: string): void
  prepare(sql: string): Statement
  close(): void
}

type DbCtor = new (path: string) => Db

/** Loaded once, at import: `bun:sqlite` on Bun (the daemon), `node:sqlite` on
 *  Node (the test runner). Bun has no `node:sqlite`, and Node no `bun:sqlite`.
 *  Node's is taken with `process.getBuiltinModule`, not `import()`: Bun's
 *  transpiler resolves every literal `import()` specifier in a file before it
 *  runs a line of it, so a `node:sqlite` import anywhere in this file fails
 *  the whole module under Bun. The credential rail checks this call like an
 *  import (forgery-rails.ts). */
const Driver: DbCtor = process.versions['bun'] !== undefined
  ? (await import('bun:sqlite')).Database as unknown as DbCtor
  : process.getBuiltinModule('node:sqlite').DatabaseSync as unknown as DbCtor

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshots (pr INTEGER PRIMARY KEY, closed INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, pr INTEGER NOT NULL, at INTEGER NOT NULL,
  json TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS experts (pr INTEGER NOT NULL, expert TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0, selected_by TEXT NOT NULL DEFAULT 'globs',
  rounds INTEGER NOT NULL DEFAULT 0, escalated INTEGER NOT NULL DEFAULT 0,
  review_pending TEXT, carried_to TEXT, last_reviewed TEXT, last_reviewed_seq INTEGER NOT NULL DEFAULT 0,
  verdict_seq INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0, rounds_total INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pr, expert));
CREATE TABLE IF NOT EXISTS pr_epochs (pr INTEGER PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS verdicts (id INTEGER PRIMARY KEY AUTOINCREMENT, pr INTEGER NOT NULL, expert TEXT NOT NULL,
  state TEXT NOT NULL, sha TEXT, base TEXT, patch_ids TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pushes (sha TEXT PRIMARY KEY, pr INTEGER NOT NULL, thread_map TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS thread_resolutions (thread TEXT PRIMARY KEY, pr INTEGER NOT NULL, expert TEXT NOT NULL, sha TEXT NOT NULL,
  attempt TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0, recorded_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS thread_outcomes (thread TEXT PRIMARY KEY, pr INTEGER NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL,
  expert TEXT NOT NULL DEFAULT '', blocking INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS pr_settlements (pr INTEGER PRIMARY KEY, settled INTEGER NOT NULL, rounds INTEGER NOT NULL, escalated INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, pr INTEGER NOT NULL, expert TEXT, kind TEXT NOT NULL,
  head TEXT NOT NULL, epoch INTEGER NOT NULL, pr_epoch INTEGER NOT NULL, started_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usage (job_id TEXT NOT NULL, pr INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL, output INTEGER NOT NULL, meta TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS http_cache (url TEXT PRIMARY KEY, pr INTEGER, etag TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS merge_groups (sha TEXT PRIMARY KEY, pr INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS poll_cycles (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pr_blocks (pr INTEGER NOT NULL, expert TEXT NOT NULL, finding TEXT NOT NULL, subject TEXT NOT NULL,
  path TEXT, recorded_at INTEGER NOT NULL, cleared_by TEXT, sha TEXT, PRIMARY KEY (pr, expert, finding));
CREATE TABLE IF NOT EXISTS pre_existing (pr INTEGER NOT NULL, expert TEXT NOT NULL, path TEXT NOT NULL, subject TEXT NOT NULL,
  line INTEGER, body TEXT NOT NULL, security_relevant INTEGER NOT NULL DEFAULT 0, recorded_at INTEGER NOT NULL,
  PRIMARY KEY (pr, expert, path, subject));
CREATE TABLE IF NOT EXISTS managed (pr INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pr_locks (pr INTEGER PRIMARY KEY, holder TEXT NOT NULL, pid INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reply_posts (id TEXT PRIMARY KEY, pr INTEGER NOT NULL, posted INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS expert_checks (pr INTEGER NOT NULL, expert TEXT NOT NULL, sha TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (pr, expert));
CREATE TABLE IF NOT EXISTS post_intents (marker TEXT PRIMARY KEY, pr INTEGER NOT NULL, expert TEXT NOT NULL, intent TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS review_failures (pr INTEGER NOT NULL, expert TEXT NOT NULL, head TEXT NOT NULL, n INTEGER NOT NULL,
  since TEXT, retry_at INTEGER, PRIMARY KEY (pr, expert));
`

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface StoredEvent {
  id: number
  pr: number
  event: VolleyEvent
}

export type JobKind = 'review' | 'followup' | 'author_respond'

export interface JobRecord {
  id: string
  pr: number
  expert?: string
  kind: JobKind
  /** The head the job runs against. */
  head: string
  startedAt: number
}

/** Task 14's end state of an expert comment. */
export type ThreadOutcome = 'fixed' | 'accepted-dispute' | 'downgraded' | 'deferred' | 'operator-fp' | 'escalated' | 'open'

/** Who wrote an outcome's comment, and whether it blocked. */
export interface OutcomeInfo { expert: string; blocking: boolean }

export interface OutcomeRow extends OutcomeInfo { thread: string; pr: number; outcome: ThreadOutcome; at: number }

/** One engine run's usage with its job: what the scorecard sums. */
export interface UsageRow {
  jobId: string
  pr: number
  kind: JobKind
  expert?: string
  engine: string
  usage: Usage
  /** Skills the run read, by name. */
  skills: string[]
  startedAt: number
}

/** How a PR ended, kept after `dropPr` deletes the PR's live state. */
export interface PrSettlement {
  pr: number
  /** The PR merged (through the queue, gate green) and every selected expert's latest opinion was APPROVED. */
  settled: boolean
  /** The most rounds any expert used, counting those before an operator re-summon reset the router's own counter. */
  rounds: number
  escalated: boolean
  at: number
}

/** An opinion a review job posted. A dismissal is not one: the poller records
 *  it (`recordDismissal`). */
export interface Verdict {
  expert: string
  state: Exclude<OpinionState, 'DISMISSED'>
  /** The head the job judged. */
  sha: string
  /** The resolved merge-base commit, never a branch name. */
  base: string
  patchIds: Record<string, string>
}

const SHA40 = /^[0-9a-f]{40}$/

function assertSha(what: string, v: string): void {
  if (!SHA40.test(v)) throw new Error(`${what} must be a 40-hex commit sha, got ${JSON.stringify(v)}`)
}

const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0)
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export interface Store {
  getSnapshot(pr: number): Snapshot | undefined
  putSnapshot(snap: Snapshot): void
  /** PRs with a stored snapshot that is not closed. */
  openPrs(): number[]
  /** Write a poll's snapshot, its events and its expert dismissals, atomically;
   *  delete the resolution records of threads seen unresolved, and the
   *  confirmed records this poll applied (`consumed`: each is single-use). */
  commitPoll(snap: Snapshot, events: readonly VolleyEvent[], dismissedExperts: readonly string[], now: number, consumed?: readonly string[]): StoredEvent[]
  /** Events for merge-group shas not reported before; forgets groups no longer queued. */
  commitMergeGroups(entries: readonly QueueEntry[], now: number): StoredEvent[]
  /** Count one poll and return its number, 1 first; survives restarts. */
  nextPollCycle(): number
  pendingEvents(): StoredEvent[]
  ackEvent(id: number): void
  /** Count one failed run of event `id`; the count survives a restart (M4). */
  bumpEventFailures(id: number): number
  /** Forget a closed PR (the router's `drop`). Its epoch row survives and
   *  moves on, so no job from before the drop can write after a reopen.
   *  First it keeps what the scorecard needs of the PR: how it ended
   *  (`prSettlements`) and the end state of its PR-level blocks (`threadOutcomes`;
   *  an expert's clearing is `fixed`, the operator's overrule `operator-fp`). */
  dropPr(pr: number, now?: number): void

  recordJob(job: JobRecord): void
  recordUsage(jobId: string, usage: Usage, meta: Record<string, string>): void
  /** Tokens spent on the PR so far, as `uncachedEquivalent` units. */
  budgetUsed(pr: number): number
  /** `at` moves only when the outcome changes, so it is when the thread reached its end state. */
  recordThreadOutcome(pr: number, thread: string, outcome: ThreadOutcome, info: OutcomeInfo, now: number): void
  threadOutcome(thread: string): ThreadOutcome | undefined
  /** Read-only views the scorecard sums. They outlive `dropPr`. */
  threadOutcomes(): OutcomeRow[]
  usageRows(): UsageRow[]
  prSettlements(): PrSettlement[]

  rounds(pr: number, expert: string): number
  bumpRound(pr: number, expert: string): number
  select(pr: number, expert: string, by: SelectedBy): void
  setEscalated(pr: number, expert: string, escalated: boolean): void
  /** An operator summons of an escalated expert: rounds to 0, escalation off. */
  resetExpert(pr: number, expert: string): void
  setReviewPending(pr: number, expert: string, sha: string | undefined): void
  setCarriedTo(pr: number, expert: string, sha: string): void
  /**
   * The head a finished review job judged. Ignored, and false returned, when
   * the job was queued in an earlier epoch (a dismissal or a drop came after
   * it) or an equal-or-later job already set it: `lastReviewed` never moves
   * back. Throws on a job that is not this expert's on this PR.
   */
  setLastReviewed(pr: number, expert: string, sha: string, jobId: string): boolean
  epoch(pr: number, expert: string): number
  /** May this job still write (and post)? False once a dismissal of its expert or a drop of its PR came after it was recorded. */
  jobCurrent(jobId: string): boolean
  /** A job's posted opinion, fenced exactly like `setLastReviewed`. */
  recordVerdict(pr: number, v: Verdict, jobId: string, now: number): boolean
  /** A dismissal of the expert's review: DISMISSED opinion, `lastReviewed`
   *  and `carriedTo` cleared, epoch bumped. */
  recordDismissal(pr: number, expert: string, now: number): void

  recordPush(pr: number, sha: string, threadMap: Record<string, string>, now: number): void
  ownPushes(pr: number): OwnPushes
  /**
   * The daemon's resolve of a thread as `expert`, in two steps: record this
   * attempt BEFORE calling resolve (`sha` is the head the follow-up judged),
   * confirm it after the call succeeds. Only a confirmed record credits the
   * expert; an unconfirmed one is dropped after one poll cycle
   * (`expireResolutionAttempts`), and any record is dropped when the poller
   * sees the thread unresolved. Fenced like `recordVerdict`: a follow-up
   * job queued before a dismissal or a drop records nothing (false).
   */
  recordThreadResolution(pr: number, thread: string, expert: string, sha: string, attempt: string, jobId: string, now: number): boolean
  confirmThreadResolution(thread: string, attempt: string): boolean
  expireResolutionAttempts(before: number): void
  /** Confirmed records only. */
  daemonResolutions(pr: number): Map<string, DaemonResolution>

  getHttp(url: string): { etag: string; body: unknown } | undefined
  putHttp(url: string, etag: string, body: unknown): void

  /**
   * Hold a PR-level block for (PR, expert, finding), re-opening a cleared one.
   * Only a job of the PR's current epoch records one (a job from before a
   * drop records nothing: false); a dismissal does not stop it, since a
   * block only ever adds blocking.
   */
  addPrBlock(pr: number, block: PrBlock, jobId: string, now: number): boolean
  /** Clear a block: by its own expert (a follow-up naming it) or the operator. False when none was open. */
  clearPrBlock(pr: number, expert: string, finding: string, by: 'expert' | 'operator'): boolean
  /** Uncleared PR-level blocks, by expert then finding. */
  prBlocks(pr: number): PrBlock[]

  /**
   * Record a `pre-existing` finding, its model texts (path, subject, body)
   * neutralised with `escapeControls` (terminal controls and invisible
   * characters written visibly, defence in depth for `rv pre-existing`) and
   * its subject capped at
   * `PRE_EXISTING_SUBJECT_MAX` and its body at `PRE_EXISTING_BODY_MAX`
   * characters (model text the planning session reads). One row per (PR,
   * expert, path, subject): a later review reporting it again keeps the
   * first sighting. False when it was already recorded.
   */
  addPreExisting(f: Omit<PreExistingFinding, 'recordedAt'>, now: number): boolean
  /** Every recorded `pre-existing` finding, first recorded at or after `since` (ms), oldest first. */
  preExisting(since?: number): PreExistingFinding[]

  /** The write fence's managed set: PRs only the daemon pushes to. */
  setManaged(pr: number, managed: boolean): void
  isManaged(pr: number): boolean
  /**
   * Take the per-PR push lock for `holder` (process `pid`). A lock held by a
   * process that is no longer alive (`alive`) is taken over. False when a
   * live holder has it.
   */
  tryLockPr(pr: number, holder: string, pid: number, now: number, alive?: (pid: number) => boolean): boolean
  unlockPr(pr: number, holder: string): void

  /** The last `review/<expert>` check the daemon posted for (PR, expert). */
  recordExpertCheck(pr: number, expert: string, sha: string, state: string): void
  expertCheck(pr: number, expert: string): { sha: string; state: string } | undefined
  /** A review about to be posted under `marker`, with what its post would record (`intent`, JSON), written before the post. */
  putPostIntent(marker: string, pr: number, expert: string, intent: string, now: number): void
  /** An intent an earlier attempt wrote and never cleared: its review may have posted. */
  getPostIntent(marker: string): string | undefined
  clearPostIntent(marker: string): void
  /**
   * Count one failed review job for (PR, expert), across heads (a new head
   * never resets it: only a posted review or an operator reset does), with
   * the head and `since` it ran with; no retry is scheduled until
   * `scheduleReviewRetry`. Returns the count.
   */
  bumpReviewFailures(pr: number, expert: string, head: string, since: string | undefined): number
  /** Forget every failed attempt of (PR, expert): a review posted, or the operator reset it. */
  clearReviewFailures(pr: number, expert: string): void
  /** Failed reviews whose retry is due by `now`, oldest first. */
  dueReviewRetries(now: number): ReviewRetry[]
  /** When the failed review of (PR, expert, head) is retried; undefined takes it off the schedule (it is under way). */
  scheduleReviewRetry(pr: number, expert: string, head: string, at: number | undefined): void

  /** Record reply `id` before posting it: 'posted' when a retry finds it already sent. */
  claimReply(id: string, pr: number, now: number): 'new' | 'posted'
  markReplyPosted(id: string): void

  prState(pr: number, ids: Identities, headPatchIds?: Record<string, string>): PrState | undefined
  close(): void
}

/** A failed review job waiting for its retry (`Store.dueReviewRetries`). */
export interface ReviewRetry { pr: number; expert: string; head: string; since?: string; failures: number }

export const PRE_EXISTING_SUBJECT_MAX = 200
export const PRE_EXISTING_BODY_MAX = 1000

/** `s` cut to `max` characters (code points), the last one `…` when cut. */
export function capText(s: string, max: number): string {
  const cps = [...s]
  return cps.length <= max ? s : `${cps.slice(0, max - 1).join('')}…`
}

/**
 * A problem an expert reported as not introduced by its PR (decoration
 * `pre-existing`, verified by the poster). Every text in it is model output.
 */
export interface PreExistingFinding {
  pr: number
  expert: string
  /** Absent for a finding about the PR as a whole. */
  path?: string
  /** Its line at the reviewed head. */
  line?: number
  subject: string
  /** The expert's discussion: the failure scenario. */
  body: string
  /** Decorated `security` or `crypto`: the planning session routes it to security review first. */
  securityRelevant: boolean
  recordedAt: number
}

/** `process.kill(pid, 0)`: is the lock holder still running? */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Open (creating if needed) the store at `path`, in WAL mode. */
export function openStore(path: string): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new Driver(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA)

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const one = (sql: string, ...p: SqlValue[]): Row | undefined => db.prepare(sql).get(...p) as Row | undefined
  const all = (sql: string, ...p: SqlValue[]): Row[] => db.prepare(sql).all(...p) as Row[]
  const run = (sql: string, ...p: SqlValue[]): void => { db.prepare(sql).run(...p) }
  // thread_outcomes gained `expert` and `blocking`; a store file from before has neither.
  if (!all('PRAGMA table_info(thread_outcomes)').some((c) => c['name'] === 'expert')) {
    db.exec("ALTER TABLE thread_outcomes ADD COLUMN expert TEXT NOT NULL DEFAULT ''")
    db.exec('ALTER TABLE thread_outcomes ADD COLUMN blocking INTEGER NOT NULL DEFAULT 1')
  }
  // pre_existing dropped `head` and `job_id` and gained `security_relevant`; the texts are capped.
  if (all('PRAGMA table_info(pre_existing)').some((c) => c['name'] === 'head')) {
    db.exec('ALTER TABLE pre_existing DROP COLUMN head')
    db.exec('ALTER TABLE pre_existing DROP COLUMN job_id')
    db.exec('ALTER TABLE pre_existing ADD COLUMN security_relevant INTEGER NOT NULL DEFAULT 0')
    db.exec(`UPDATE pre_existing SET subject = substr(subject, 1, ${PRE_EXISTING_SUBJECT_MAX}), body = substr(body, 1, ${PRE_EXISTING_BODY_MAX})`)
  }
  // experts gained `rounds_total`, the metrics' count that a re-summon does not reset.
  if (!all('PRAGMA table_info(experts)').some((c) => c['name'] === 'rounds_total')) {
    db.exec('ALTER TABLE experts ADD COLUMN rounds_total INTEGER NOT NULL DEFAULT 0')
  }
  // review_failures gained the failed head and a scheduled retry: the old bare counts are dropped.
  if (!all('PRAGMA table_info(review_failures)').some((c) => c['name'] === 'head')) {
    db.exec('DROP TABLE review_failures')
    db.exec(`CREATE TABLE review_failures (pr INTEGER NOT NULL, expert TEXT NOT NULL, head TEXT NOT NULL, n INTEGER NOT NULL,
      since TEXT, retry_at INTEGER, PRIMARY KEY (pr, expert))`)
  }
  if (!all('PRAGMA table_info(events)').some((c) => c['name'] === 'failures')) db.exec('ALTER TABLE events ADD COLUMN failures INTEGER NOT NULL DEFAULT 0')
  if (!all('PRAGMA table_info(pr_blocks)').some((c) => c['name'] === 'sha')) db.exec('ALTER TABLE pr_blocks ADD COLUMN sha TEXT')

  const ensureExpert = (pr: number, expert: string): void => {
    run('INSERT OR IGNORE INTO experts (pr, expert) VALUES (?, ?)', pr, expert)
  }
  const putSnapshot = (snap: Snapshot): void => {
    run('INSERT INTO snapshots (pr, closed, json) VALUES (?, ?, ?) ON CONFLICT (pr) DO UPDATE SET closed = excluded.closed, json = excluded.json',
      snap.pr, snap.closed ? 1 : 0, JSON.stringify(snap))
  }
  const appendEvent = (pr: number, event: VolleyEvent, now: number): StoredEvent => {
    const row = one('INSERT INTO events (pr, at, json) VALUES (?, ?, ?) RETURNING id', pr, now, JSON.stringify(event))
    return { id: num(row?.['id']), pr, event }
  }
  /** The latest opinion row; `sha`/`base` are null for a dismissal of nothing on record. */
  const latestVerdict = (pr: number, expert: string): { state: OpinionState; sha: string | null; base: string | null; patchIds: Record<string, string> } | undefined => {
    const r = one('SELECT * FROM verdicts WHERE pr = ? AND expert = ? ORDER BY id DESC LIMIT 1', pr, expert)
    if (r === undefined) return undefined
    return { state: text(r['state']) as OpinionState, sha: text(r['sha']) ?? null, base: text(r['base']) ?? null,
      patchIds: JSON.parse(text(r['patch_ids']) ?? '{}') as Record<string, string> }
  }
  const recordDismissal = (pr: number, expert: string, now: number): void => {
    ensureExpert(pr, expert)
    const prev = latestVerdict(pr, expert)
    run('INSERT INTO verdicts (pr, expert, state, sha, base, patch_ids, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      pr, expert, 'DISMISSED', prev?.sha ?? null, prev?.base ?? null, JSON.stringify(prev?.patchIds ?? {}), now)
    run('UPDATE experts SET last_reviewed = NULL, last_reviewed_seq = 0, carried_to = NULL, epoch = epoch + 1 WHERE pr = ? AND expert = ?', pr, expert)
  }
  const epoch = (pr: number, expert: string): number => num(one('SELECT epoch FROM experts WHERE pr = ? AND expert = ?', pr, expert)?.['epoch'])
  const prEpoch = (pr: number): number => num(one('SELECT epoch FROM pr_epochs WHERE pr = ?', pr)?.['epoch'])
  /**
   * The job's sequence number if it may still write for (pr, expert), else
   * undefined: queued before a dismissal (expert epoch) or before a drop
   * (PR epoch). Throws when the job is not this expert's on this PR.
   */
  const fence = (pr: number, expert: string, jobId: string): number | undefined => {
    const job = one('SELECT seq, epoch, pr_epoch, pr, expert FROM jobs WHERE id = ?', jobId)
    if (job === undefined || num(job['pr']) !== pr || text(job['expert']) !== expert) throw new Error(`job ${jobId} is not ${expert}'s on PR #${pr}`)
    ensureExpert(pr, expert)
    if (num(job['pr_epoch']) !== prEpoch(pr) || num(job['epoch']) !== epoch(pr, expert)) return undefined
    return num(job['seq'])
  }
  const expertStates = (pr: number): Record<string, ExpertState> => {
    const out: Record<string, ExpertState> = {}
    for (const r of all('SELECT * FROM experts WHERE pr = ?', pr)) {
      const name = text(r['expert']) ?? ''
      const v = latestVerdict(pr, name)
      const opinion = v === undefined || v.sha === null || v.base === null ? undefined : { state: v.state, sha: v.sha, base: v.base, patchIds: v.patchIds }
      const reviewPending = text(r['review_pending'])
      const carriedTo = text(r['carried_to'])
      const lastReviewed = text(r['last_reviewed'])
      out[name] = {
        selected: num(r['selected']) === 1, selectedBy: (text(r['selected_by']) ?? 'globs') as SelectedBy,
        rounds: num(r['rounds']), escalated: num(r['escalated']) === 1,
        ...(opinion === undefined ? {} : { lastOpinion: opinion }),
        ...(carriedTo === undefined ? {} : { carriedTo }),
        ...(reviewPending === undefined ? {} : { reviewPending }),
        ...(lastReviewed === undefined ? {} : { lastReviewed }),
      }
    }
    return out
  }

  const store: Store = {
    getSnapshot: (pr) => {
      const json = text(one('SELECT json FROM snapshots WHERE pr = ?', pr)?.['json'])
      return json === undefined ? undefined : JSON.parse(json) as Snapshot
    },
    putSnapshot,
    openPrs: () => all('SELECT pr FROM snapshots WHERE closed = 0 ORDER BY pr').map((r) => num(r['pr'])),
    commitPoll: (snap, events, dismissed, now, consumed = []) => tx(() => {
      putSnapshot(snap)
      for (const t of snap.threads) if (!t.resolved) run('DELETE FROM thread_resolutions WHERE thread = ?', t.id)
      for (const thread of consumed) run('DELETE FROM thread_resolutions WHERE thread = ? AND confirmed = 1', thread)
      for (const expert of dismissed) recordDismissal(snap.pr, expert, now)
      return events.map((e) => appendEvent(snap.pr, e, now))
    }),
    commitMergeGroups: (entries, now) => tx(() => {
      const live = new Set(entries.map((e) => e.sha))
      for (const r of all('SELECT sha FROM merge_groups')) {
        const sha = text(r['sha']) ?? ''
        if (!live.has(sha)) run('DELETE FROM merge_groups WHERE sha = ?', sha)
      }
      const out: StoredEvent[] = []
      for (const e of entries) {
        if (one('SELECT 1 AS x FROM merge_groups WHERE sha = ?', e.sha) !== undefined) continue
        run('INSERT INTO merge_groups (sha, pr) VALUES (?, ?)', e.sha, e.pr)
        out.push(appendEvent(e.pr, { kind: 'merge_group', sha: e.sha, pr: e.pr }, now))
      }
      return out
    }),
    nextPollCycle: () => num(one('INSERT INTO poll_cycles (id, n) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET n = n + 1 RETURNING n')?.['n']),
    pendingEvents: () => all('SELECT id, pr, json FROM events WHERE acked = 0 ORDER BY id').map((r) => ({
      id: num(r['id']), pr: num(r['pr']), event: JSON.parse(text(r['json']) ?? 'null') as VolleyEvent,
    })),
    ackEvent: (id) => run('UPDATE events SET acked = 1 WHERE id = ?', id),
    bumpEventFailures: (id) => num(one('UPDATE events SET failures = failures + 1 WHERE id = ? RETURNING failures', id)?.['failures']),
    dropPr: (pr, now = Date.now()) => tx(() => {
      const ex = all('SELECT expert, selected, rounds_total, escalated FROM experts WHERE pr = ?', pr)
      const merged = (JSON.parse(text(one('SELECT json FROM snapshots WHERE pr = ?', pr)?.['json']) ?? '{}') as Partial<Snapshot>).merged === true
      if (ex.length > 0) {
        const selected = ex.filter((r) => num(r['selected']) === 1)
        const settled = merged && selected.length > 0 && selected.every((r) => latestVerdict(pr, text(r['expert']) ?? '')?.state === 'APPROVED')
        run(`INSERT INTO pr_settlements (pr, settled, rounds, escalated, at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (pr) DO UPDATE SET settled = excluded.settled, rounds = excluded.rounds, escalated = excluded.escalated, at = excluded.at`,
        pr, settled ? 1 : 0, Math.max(0, ...ex.map((r) => num(r['rounds_total']))), ex.some((r) => num(r['escalated']) === 1) ? 1 : 0, now)
      }
      for (const b of all('SELECT expert, finding, cleared_by FROM pr_blocks WHERE pr = ?', pr)) {
        const by = text(b['cleared_by'])
        const expert = text(b['expert']) ?? ''
        store.recordThreadOutcome(pr, `block:${pr}:${expert}:${text(b['finding']) ?? ''}`,
          by === 'expert' ? 'fixed' : by === 'operator' ? 'operator-fp' : 'open', { expert, blocking: true }, now)
      }
      for (const t of ['snapshots', 'experts', 'verdicts', 'pushes', 'thread_resolutions', 'http_cache', 'pr_blocks', 'managed', 'expert_checks', 'post_intents', 'review_failures']) run(`DELETE FROM ${t} WHERE pr = ?`, pr)
      // Never deleted: every job recorded before this carries the old epoch.
      run('INSERT INTO pr_epochs (pr, epoch) VALUES (?, 1) ON CONFLICT (pr) DO UPDATE SET epoch = epoch + 1', pr)
    }),

    recordJob: (job) => {
      const seq = num(one('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM jobs')?.['n'])
      run('INSERT INTO jobs (id, seq, pr, expert, kind, head, epoch, pr_epoch, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        job.id, seq, job.pr, job.expert ?? null, job.kind, job.head, job.expert === undefined ? 0 : epoch(job.pr, job.expert), prEpoch(job.pr), job.startedAt)
    },
    recordUsage: (jobId, u, meta) => {
      const pr = one('SELECT pr FROM jobs WHERE id = ?', jobId)?.['pr']
      if (pr === undefined) throw new Error(`usage for unknown job ${jobId}`)
      run('INSERT INTO usage (job_id, pr, input, cache_read, cache_write, output, meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
        jobId, num(pr), u.input, u.cacheRead, u.cacheWrite, u.output, JSON.stringify(meta))
    },
    budgetUsed: (pr) => all('SELECT input, cache_read, cache_write, output FROM usage WHERE pr = ?', pr).reduce((n, r) => n + uncachedEquivalent({
      input: num(r['input']), cacheRead: num(r['cache_read']), cacheWrite: num(r['cache_write']), output: num(r['output']),
    }), 0),
    recordThreadOutcome: (pr, thread, outcome, info, now) => run(
      `INSERT INTO thread_outcomes (thread, pr, outcome, at, expert, blocking) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (thread) DO UPDATE SET at = CASE WHEN outcome = excluded.outcome THEN at ELSE excluded.at END,
         outcome = excluded.outcome, expert = excluded.expert, blocking = excluded.blocking`,
      thread, pr, outcome, now, info.expert, info.blocking ? 1 : 0),
    threadOutcome: (thread) => text(one('SELECT outcome FROM thread_outcomes WHERE thread = ?', thread)?.['outcome']) as ThreadOutcome | undefined,
    threadOutcomes: () => all('SELECT thread, pr, outcome, at, expert, blocking FROM thread_outcomes ORDER BY pr, thread').map((r) => ({
      thread: text(r['thread']) ?? '', pr: num(r['pr']), outcome: text(r['outcome']) as ThreadOutcome, at: num(r['at']),
      expert: text(r['expert']) ?? '', blocking: num(r['blocking']) === 1,
    })),
    usageRows: () => all(`SELECT u.job_id, u.pr, u.input, u.cache_read, u.cache_write, u.output, u.meta, j.kind, j.expert, j.started_at
      FROM usage u JOIN jobs j ON j.id = u.job_id ORDER BY j.seq, u.rowid`).map((r) => {
      const meta = JSON.parse(text(r['meta']) ?? '{}') as Record<string, string>
      const expert = text(r['expert'])
      return {
        jobId: text(r['job_id']) ?? '', pr: num(r['pr']), kind: text(r['kind']) as JobKind, ...(expert === undefined ? {} : { expert }),
        engine: meta['engine'] ?? '',
        usage: { input: num(r['input']), cacheRead: num(r['cache_read']), cacheWrite: num(r['cache_write']), output: num(r['output']) },
        skills: (meta['skills'] ?? '').split(',').filter((x) => x !== ''), startedAt: num(r['started_at']),
      }
    }),
    prSettlements: () => all('SELECT pr, settled, rounds, escalated, at FROM pr_settlements ORDER BY pr').map((r) => ({
      pr: num(r['pr']), settled: num(r['settled']) === 1, rounds: num(r['rounds']), escalated: num(r['escalated']) === 1, at: num(r['at']),
    })),

    rounds: (pr, expert) => num(one('SELECT rounds FROM experts WHERE pr = ? AND expert = ?', pr, expert)?.['rounds']),
    bumpRound: (pr, expert) => tx(() => {
      ensureExpert(pr, expert)
      return num(one('UPDATE experts SET rounds = rounds + 1, rounds_total = rounds_total + 1 WHERE pr = ? AND expert = ? RETURNING rounds', pr, expert)?.['rounds'])
    }),
    select: (pr, expert, by) => {
      ensureExpert(pr, expert)
      run('UPDATE experts SET selected = 1, selected_by = ? WHERE pr = ? AND expert = ? AND selected = 0', by, pr, expert)
    },
    setEscalated: (pr, expert, escalated) => {
      ensureExpert(pr, expert)
      run('UPDATE experts SET escalated = ? WHERE pr = ? AND expert = ?', escalated ? 1 : 0, pr, expert)
    },
    resetExpert: (pr, expert) => {
      ensureExpert(pr, expert)
      run('UPDATE experts SET escalated = 0, rounds = 0 WHERE pr = ? AND expert = ?', pr, expert)
    },
    setReviewPending: (pr, expert, sha) => {
      if (sha !== undefined) assertSha('reviewPending', sha)
      ensureExpert(pr, expert)
      run('UPDATE experts SET review_pending = ? WHERE pr = ? AND expert = ?', sha ?? null, pr, expert)
    },
    setCarriedTo: (pr, expert, sha) => {
      assertSha('carriedTo', sha)
      ensureExpert(pr, expert)
      run('UPDATE experts SET carried_to = ? WHERE pr = ? AND expert = ?', sha, pr, expert)
    },
    setLastReviewed: (pr, expert, sha, jobId) => tx(() => {
      assertSha('lastReviewed', sha)
      const seq = fence(pr, expert, jobId)
      const cur = num(one('SELECT last_reviewed_seq FROM experts WHERE pr = ? AND expert = ?', pr, expert)?.['last_reviewed_seq'])
      if (seq === undefined || seq <= cur) return false
      run('UPDATE experts SET last_reviewed = ?, last_reviewed_seq = ? WHERE pr = ? AND expert = ?', sha, seq, pr, expert)
      return true
    }),
    epoch,
    jobCurrent: (jobId) => {
      const job = one('SELECT pr, expert, epoch, pr_epoch FROM jobs WHERE id = ?', jobId)
      if (job === undefined) return false
      const pr = num(job['pr'])
      const expert = text(job['expert'])
      if (num(job['pr_epoch']) !== prEpoch(pr)) return false
      return expert === undefined || num(job['epoch']) === epoch(pr, expert)
    },
    recordVerdict: (pr, v, jobId, now) => tx(() => {
      if ((v.state as OpinionState) === 'DISMISSED') throw new Error('a dismissal is recorded with recordDismissal')
      assertSha('verdict sha', v.sha)
      assertSha('verdict base', v.base)
      const seq = fence(pr, v.expert, jobId)
      const cur = num(one('SELECT verdict_seq FROM experts WHERE pr = ? AND expert = ?', pr, v.expert)?.['verdict_seq'])
      if (seq === undefined || seq <= cur) return false
      run('INSERT INTO verdicts (pr, expert, state, sha, base, patch_ids, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        pr, v.expert, v.state, v.sha, v.base, JSON.stringify(v.patchIds), now)
      run('UPDATE experts SET carried_to = NULL, verdict_seq = ? WHERE pr = ? AND expert = ?', seq, pr, v.expert)
      return true
    }),
    recordDismissal: (pr, expert, now) => tx(() => recordDismissal(pr, expert, now)),

    recordPush: (pr, sha, threadMap, now) => {
      assertSha('push sha', sha)
      run('INSERT INTO pushes (sha, pr, thread_map, at) VALUES (?, ?, ?, ?) ON CONFLICT (sha) DO UPDATE SET thread_map = excluded.thread_map',
        sha, pr, JSON.stringify(threadMap), now)
    },
    ownPushes: (pr) => new Map(all('SELECT sha, thread_map FROM pushes WHERE pr = ?', pr).map((r) =>
      [text(r['sha']) ?? '', JSON.parse(text(r['thread_map']) ?? '{}') as Record<string, string>])),
    recordThreadResolution: (pr, thread, expert, sha, attempt, jobId, now) => tx(() => {
      assertSha('resolution sha', sha)
      if (attempt === '') throw new Error('a resolution attempt needs an id')
      if (fence(pr, expert, jobId) === undefined) return false
      run(`INSERT INTO thread_resolutions (thread, pr, expert, sha, attempt, confirmed, recorded_at) VALUES (?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT (thread) DO UPDATE SET pr = excluded.pr, expert = excluded.expert, sha = excluded.sha, attempt = excluded.attempt,
        confirmed = 0, recorded_at = excluded.recorded_at`, thread, pr, expert, sha, attempt, now)
      return true
    }),
    confirmThreadResolution: (thread, attempt) =>
      one('UPDATE thread_resolutions SET confirmed = 1 WHERE thread = ? AND attempt = ? RETURNING thread', thread, attempt) !== undefined,
    expireResolutionAttempts: (before) => run('DELETE FROM thread_resolutions WHERE confirmed = 0 AND recorded_at < ?', before),
    daemonResolutions: (pr) => new Map(all('SELECT thread, expert, sha FROM thread_resolutions WHERE pr = ? AND confirmed = 1', pr).map((r) =>
      [text(r['thread']) ?? '', { expert: text(r['expert']) ?? '', sha: text(r['sha']) ?? '' }])),

    getHttp: (url) => {
      const r = one('SELECT etag, body FROM http_cache WHERE url = ?', url)
      const etag = text(r?.['etag'])
      return etag === undefined ? undefined : { etag, body: JSON.parse(text(r?.['body']) ?? 'null') as unknown }
    },
    putHttp: (url, etag, body) => {
      const pr = /\/(?:pulls|issues)\/(\d+)(?:[/?]|$)/.exec(url)?.[1]
      run('INSERT INTO http_cache (url, pr, etag, body) VALUES (?, ?, ?, ?) ON CONFLICT (url) DO UPDATE SET etag = excluded.etag, body = excluded.body',
        url, pr === undefined ? null : Number(pr), etag, JSON.stringify(body))
    },

    addPrBlock: (pr, b, jobId, now) => tx(() => {
      const job = one('SELECT pr, pr_epoch FROM jobs WHERE id = ?', jobId)
      if (job === undefined || num(job['pr']) !== pr) throw new Error(`job ${jobId} is not on PR #${pr}`)
      if (num(job['pr_epoch']) !== prEpoch(pr)) return false
      if (b.sha !== undefined) assertSha('block sha', b.sha)
      run(`INSERT INTO pr_blocks (pr, expert, finding, subject, path, recorded_at, cleared_by, sha) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT (pr, expert, finding) DO UPDATE SET subject = excluded.subject, path = excluded.path, recorded_at = excluded.recorded_at,
        cleared_by = NULL, sha = excluded.sha`,
      pr, b.expert, b.finding, b.subject, b.path ?? null, now, b.sha ?? null)
      return true
    }),
    clearPrBlock: (pr, expert, finding, by) =>
      one('UPDATE pr_blocks SET cleared_by = ? WHERE pr = ? AND expert = ? AND finding = ? AND cleared_by IS NULL RETURNING finding', by, pr, expert, finding) !== undefined,
    prBlocks: (pr) => all('SELECT expert, finding, subject, path, sha FROM pr_blocks WHERE pr = ? AND cleared_by IS NULL ORDER BY expert, finding', pr).map((r) => {
      const path = text(r['path'])
      const sha = text(r['sha'])
      return {
        expert: text(r['expert']) ?? '', finding: text(r['finding']) ?? '', subject: text(r['subject']) ?? '',
        ...(path === undefined ? {} : { path }), ...(sha === undefined ? {} : { sha }),
      }
    }),

    addPreExisting: (f, now) => one(`INSERT INTO pre_existing (pr, expert, path, subject, line, body, security_relevant, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (pr, expert, path, subject) DO NOTHING RETURNING pr`,
    f.pr, f.expert, escapeControls(f.path ?? ''), capText(escapeControls(f.subject), PRE_EXISTING_SUBJECT_MAX), f.line ?? null,
    capText(escapeControls(f.body), PRE_EXISTING_BODY_MAX),
    f.securityRelevant ? 1 : 0, now) !== undefined,
    preExisting: (since = 0) => all('SELECT * FROM pre_existing WHERE recorded_at >= ? ORDER BY recorded_at, pr, expert, path, subject', since).map((r) => {
      const path = text(r['path']) ?? ''
      const line = r['line'] === null || r['line'] === undefined ? undefined : num(r['line'])
      return {
        pr: num(r['pr']), expert: text(r['expert']) ?? '', ...(path === '' ? {} : { path }), ...(line === undefined ? {} : { line }),
        subject: text(r['subject']) ?? '', body: text(r['body']) ?? '', securityRelevant: num(r['security_relevant']) === 1, recordedAt: num(r['recorded_at']),
      }
    }),

    setManaged: (pr, managed) => run(managed ? 'INSERT OR IGNORE INTO managed (pr) VALUES (?)' : 'DELETE FROM managed WHERE pr = ?', pr),
    isManaged: (pr) => one('SELECT 1 AS x FROM managed WHERE pr = ?', pr) !== undefined,
    tryLockPr: (pr, holder, pid, now, alive = processAlive) => tx(() => {
      const cur = one('SELECT holder, pid FROM pr_locks WHERE pr = ?', pr)
      if (cur !== undefined && !(text(cur['holder']) === holder && num(cur['pid']) === pid) && alive(num(cur['pid']))) return false
      run('INSERT INTO pr_locks (pr, holder, pid, at) VALUES (?, ?, ?, ?) ON CONFLICT (pr) DO UPDATE SET holder = excluded.holder, pid = excluded.pid, at = excluded.at',
        pr, holder, pid, now)
      return true
    }),
    unlockPr: (pr, holder) => run('DELETE FROM pr_locks WHERE pr = ? AND holder = ?', pr, holder),

    claimReply: (id, pr, now) => tx(() => {
      const cur = one('SELECT posted FROM reply_posts WHERE id = ?', id)
      if (cur !== undefined) return num(cur['posted']) === 1 ? 'posted' : 'new'
      run('INSERT INTO reply_posts (id, pr, posted, at) VALUES (?, ?, 0, ?)', id, pr, now)
      return 'new'
    }),
    markReplyPosted: (id) => run('UPDATE reply_posts SET posted = 1 WHERE id = ?', id),

    recordExpertCheck: (pr, expert, sha, state) => run(
      'INSERT INTO expert_checks (pr, expert, sha, state) VALUES (?, ?, ?, ?) ON CONFLICT (pr, expert) DO UPDATE SET sha = excluded.sha, state = excluded.state',
      pr, expert, sha, state),
    expertCheck: (pr, expert) => {
      const r = one('SELECT sha, state FROM expert_checks WHERE pr = ? AND expert = ?', pr, expert)
      return r === undefined ? undefined : { sha: text(r['sha']) ?? '', state: text(r['state']) ?? '' }
    },
    putPostIntent: (marker, pr, expert, intent, now) => run(
      'INSERT INTO post_intents (marker, pr, expert, intent, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (marker) DO UPDATE SET intent = excluded.intent, at = excluded.at',
      marker, pr, expert, intent, now),
    getPostIntent: (marker) => text(one('SELECT intent FROM post_intents WHERE marker = ?', marker)?.['intent']),
    clearPostIntent: (marker) => run('DELETE FROM post_intents WHERE marker = ?', marker),
    bumpReviewFailures: (pr, expert, head, since) => {
      assertSha('failed review head', head)
      return num(one(`INSERT INTO review_failures (pr, expert, head, n, since, retry_at) VALUES (?, ?, ?, 1, ?, NULL)
        ON CONFLICT (pr, expert) DO UPDATE SET n = n + 1, head = excluded.head, since = excluded.since, retry_at = NULL RETURNING n`,
      pr, expert, head, since ?? null)?.['n'])
    },
    clearReviewFailures: (pr, expert) => run('DELETE FROM review_failures WHERE pr = ? AND expert = ?', pr, expert),
    dueReviewRetries: (now) => all('SELECT pr, expert, head, n, since FROM review_failures WHERE retry_at IS NOT NULL AND retry_at <= ? ORDER BY retry_at, pr, expert', now)
      .map((r) => {
        const since = text(r['since'])
        return { pr: num(r['pr']), expert: text(r['expert']) ?? '', head: text(r['head']) ?? '', failures: num(r['n']), ...(since === undefined ? {} : { since }) }
      }),
    scheduleReviewRetry: (pr, expert, head, at) =>
      run('UPDATE review_failures SET retry_at = ? WHERE pr = ? AND expert = ? AND head = ?', at ?? null, pr, expert, head),

    prState: (pr, ids, headPatchIds) => {
      const snap = store.getSnapshot(pr)
      if (snap === undefined) return undefined
      return {
        ...snapshotPrState(snap, ids, { experts: expertStates(pr), budgetUsed: store.budgetUsed(pr), ...(headPatchIds === undefined ? {} : { headPatchIds }) }),
        prBlocks: store.prBlocks(pr),
      }
    },
    close: () => db.close(),
  }
  return store
}
