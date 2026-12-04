/**
 * The review volley's poller (spec §5.1, A4, A6): GitHub state in, typed
 * events out. It decides who said what, so every login goes through
 * `Identities` and anything it cannot place is `unknown`, whose text is never
 * a command (§7, Review Focus 4).
 *
 * Three layers:
 *  - `assembleSnapshot` (pure): fetched pages plus the previous snapshot and
 *    the daemon's own records → the next `Snapshot`;
 *  - `snapshotDiff` (pure): previous and next snapshot → `VolleyEvent`s;
 *  - `pollOnce`: fetches through injected `PollFetchers`, then commits each
 *    PR's snapshot and its events to the store in one transaction (an
 *    outbox: the daemon acks an event once it has run it, so a crash between
 *    the poll and the routing loses nothing).
 */
import { REVIEW_SKIP_AUTHORS, PR_COMMITS_PAGE_SIZE, type PrCommitIdentity } from '../ci.js'
import { releasePrShape } from '../release-shape.js'
import { KNOPE_RELEASE_BRANCH } from '../roles/release.js'
import {
  RateLimitedError, VolleyGitHubError, covers, describeFailure, etagGet, fetchMergeQueue, fetchThreads, repoApiUrl,
  type EtagGetOptions, type GraphqlReader, type QueueEntry, type RawThread, type ThreadRead,
} from './github.js'
import { isBlocking, parseComment, type CComment } from './protocol.js'
import { SUMMON_LABEL_PREFIX, type PrFacts } from './roster.js'
import type { Actor, PrState, ThreadState, VolleyEvent } from './router.js'
import type { StoredEvent, Store } from './store.js'

// ---------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------

/** Who the volley listens to. Every login is compared case-insensitively. */
export interface Identities {
  /** Each expert App's REST bot login (`volley-security[bot]`) → expert name. */
  experts: Record<string, string>
  /** The fleet's author identity. */
  author: string
  operator: string
}

const lc = (s: string): string => s.trim().toLowerCase()

/**
 * Refuses identities that could make one login two actors: an empty login,
 * an expert login that is not an App's `[bot]` login, or any login used twice.
 */
export function checkIdentities(ids: Identities): void {
  const logins = [ids.author, ids.operator, ...Object.keys(ids.experts)].map(lc)
  if (logins.some((l) => l === '')) throw new Error('volley identities: an empty login')
  for (const l of Object.keys(ids.experts)) {
    if (!lc(l).endsWith('[bot]')) throw new Error(`volley identities: expert login ${l} is not an App's [bot] login`)
  }
  if (new Set(logins).size !== logins.length) throw new Error('volley identities: a login is listed twice')
}

/** The actor behind a REST-style login. */
export function actorOf(login: string, ids: Identities): Actor {
  const l = lc(login)
  if (l === '') return { kind: 'unknown', login }
  for (const [bot, name] of Object.entries(ids.experts)) if (lc(bot) === l) return { kind: 'expert', name }
  if (l === lc(ids.author)) return { kind: 'author' }
  if (l === lc(ids.operator)) return { kind: 'operator' }
  return { kind: 'unknown', login }
}

export function authorKindOf(login: string, ids: Identities): PrState['authorKind'] {
  const a = actorOf(login, ids)
  if (a.kind === 'author') return 'fleet'
  if (a.kind === 'operator') return 'operator'
  if (REVIEW_SKIP_AUTHORS.some((b) => lc(b) === lc(login))) return 'bot'
  return 'other'
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export type ApiReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'

export interface SnapReview { id: number; by: string; state: ApiReviewState; sha: string; body: string }
export interface SnapComment { id: number; by: string; body: string }
export interface SnapCommit extends PrCommitIdentity { message: string }

/** A review thread with what the poller adds: when it was resolved, and by
 *  which expert when the daemon's own resolution is the only record of it. */
export interface SnapThread extends RawThread {
  /** Set while resolved: the daemon-recorded sha, else the head when first seen resolved. */
  resolvedAt?: string
  /** The expert the daemon recorded resolving it, used when GitHub names no resolver. */
  daemonResolver?: string
}

export interface Snapshot {
  pr: number
  updatedAt: string
  closed: boolean
  /** Set when the poller sees the PR close: it merged (through the queue, so with the gate green), not just closed. */
  merged?: boolean
  author: string
  title: string
  body: string
  headRef: string
  head: string
  /** The base branch's sha as the PR list reported it. */
  base: string
  draft: boolean
  labels: string[]
  /** Each label's latest labeller, from the issue's `labeled` events. */
  labelActors: Record<string, string>
  /** A live merge-queue entry. */
  queued: boolean
  reviews: SnapReview[]
  threads: SnapThread[]
  /** Issue comments (commands live here). */
  comments: SnapComment[]
  files: { path: string; changes: number }[]
  /** One page (`PR_COMMITS_PAGE_SIZE`); undefined when unread. */
  commits: SnapCommit[] | undefined
  /** knope's version-only release PR (`releasePrShape`), judged when the head or base last moved. */
  isRelease: boolean
  /** The base sha `isRelease` was judged against. */
  releaseBase: string
  /** The review ids the last thread read reflects (`ThreadRead`). */
  threadReviewIds: number[]
  threadReviewsTruncated: boolean
  /** Reviews read but held back: their threads were not yet in the thread
   *  read. They are left out of `reviews`, so the next poll sees them as new. */
  deferredReviews: number[]
}

/** The commit-message markers that make GitHub skip workflow runs. */
const SKIP_CI = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i

/** The head commit carries a skip-CI marker. False when the head is not on the commit page read. */
export function headSkipsCi(snap: Pick<Snapshot, 'head' | 'commits'>): boolean {
  const head = snap.commits?.find((c) => c.sha === snap.head)
  return head !== undefined && SKIP_CI.test(head.message)
}

/** What a daemon recorded when it resolved a thread itself (`Store.recordThreadResolution`). */
export interface DaemonResolution { expert: string; sha: string }

/** The daemon's own pushes: push sha → { thread id → the commit claiming to fix it }. */
export type OwnPushes = ReadonlyMap<string, Readonly<Record<string, string>>>

export interface PrListItem {
  pr: number
  updatedAt: string
  author: string
  title: string
  body: string
  headRef: string
  head: string
  base: string
  /** The head branch lives in another repository (a fork). Unknown counts as true. */
  crossRepo: boolean
  draft: boolean
  labels: string[]
}

/** A changed file as REST lists it; `patch` is absent for binary or huge diffs. */
export interface FetchedFile { path: string; changes: number; status: string; patch?: string }

export interface FetchedPr {
  reviews: SnapReview[]
  comments: SnapComment[]
  labelActors: Record<string, string>
  files: Snapshot['files']
  commits: Snapshot['commits']
  threads: ThreadRead
  isRelease: boolean
  releaseBase: string
}

/**
 * The next snapshot.
 *
 * `resolvedAt` (carry 1): the sha of the daemon's CONFIRMED record when its
 * own expert resolved the thread, never overwritten; else the head when the
 * poller first saw it resolved, kept until it is unresolved. `daemon` holds
 * only confirmed records the store still trusts (`Store.daemonResolutions`).
 * A record is single-use: the poll that applies it consumes it, and the
 * credit then lives only in the snapshot, carried while the thread is seen
 * resolved without a break. Once the poller sees it unresolved the credit is
 * gone, and a later null resolver with no fresh record stays unknown, which
 * still blocks.
 *
 * Reviews (carry 7): a review new since `prev` that the thread read does not
 * reflect (`covers`) is deferred to the next poll, so its `review_submitted`
 * is never routed before its threads are in the snapshot.
 */
export function assembleSnapshot(
  item: PrListItem, fetched: FetchedPr, queued: boolean, prev: Snapshot | undefined,
  daemon: ReadonlyMap<string, DaemonResolution>, ids: Identities,
): Snapshot {
  const prevThreads = new Map((prev?.threads ?? []).map((t) => [t.id, t]))
  const threads = fetched.threads.threads.map((t): SnapThread => {
    if (!t.resolved) return { ...t }
    const rec = daemon.get(t.id)
    const resolver = t.resolvedByLogin === null ? undefined : actorOf(t.resolvedByLogin, ids)
    const daemonDidIt = rec !== undefined && (resolver === undefined || (resolver.kind === 'expert' && resolver.name === rec.expert))
    if (daemonDidIt) return { ...t, resolvedAt: rec.sha, ...(resolver === undefined ? { daemonResolver: rec.expert } : {}) }
    const before = prevThreads.get(t.id)
    // A credit lives on in the snapshot while the thread is seen continuously
    // resolved; the record itself was single-use (consumed by `commitPoll`).
    if (before?.resolved === true && before.daemonResolver !== undefined && resolver === undefined && before.resolvedAt !== undefined) {
      return { ...t, resolvedAt: before.resolvedAt, daemonResolver: before.daemonResolver }
    }
    // Seen resolved without a break: the first sighting's sha stands.
    if (before?.resolved === true && before.resolvedAt !== undefined) return { ...t, resolvedAt: before.resolvedAt }
    return { ...t, resolvedAt: item.head }
  })
  const fresh = prev === undefined || prev.closed
  const known = new Set(prev?.reviews.map((r) => r.id) ?? [])
  const reviews: SnapReview[] = []
  const deferredReviews: number[] = []
  for (const r of fetched.reviews) {
    if (fresh || known.has(r.id) || r.state === 'PENDING' || covers(fetched.threads, r.id)) reviews.push(r)
    else deferredReviews.push(r.id)
  }
  return {
    ...item, closed: false, labelActors: fetched.labelActors, queued, reviews, threads,
    comments: fetched.comments, files: fetched.files, commits: fetched.commits, isRelease: fetched.isRelease, releaseBase: fetched.releaseBase,
    threadReviewIds: fetched.threads.reviewIds, threadReviewsTruncated: fetched.threads.reviewsTruncated, deferredReviews,
  }
}

/**
 * A volley thread's state, or undefined when the thread is not one: its first
 * comment is not by an expert App. `blocking` starts from that comment (one
 * that does not parse blocks: fail closed) and moves only on the thread's own
 * expert's later word: a well-formed comment decorated `non-blocking` lowers
 * it (a follow-up downgrade), a blocking one raises it. A thread with more
 * comments than were read blocks: an unread comment may have raised it.
 * `lastBy` skips comments from anyone the volley does not know, and other
 * experts.
 */
export function toThreadState(t: SnapThread, ids: Identities): ThreadState | undefined {
  const root = t.comments[0]
  if (root === undefined) return undefined
  const owner = actorOf(root.by, ids)
  if (owner.kind !== 'expert') return undefined
  const expert = owner.name
  const first = parseComment(root.body)
  let blocking = first === null ? true : isBlocking(first)
  let lastBy: ThreadState['lastBy'] = 'expert'
  for (const c of t.comments.slice(1)) {
    const a = actorOf(c.by, ids)
    if (a.kind === 'expert' && a.name === expert) {
      lastBy = 'expert'
      const parsed = parseComment(c.body)
      if (parsed?.decorations.includes('non-blocking') === true) blocking = false
      else if (parsed !== null && isBlocking(parsed)) blocking = true
    } else if (a.kind === 'author' || a.kind === 'operator') {
      lastBy = a.kind
    }
  }
  if (t.truncated) blocking = true
  return {
    id: t.id, expert, blocking, resolved: t.resolved, outdated: t.outdated, lastBy, path: t.path,
    resolvedBy: resolverOf(t, ids),
    ...(t.resolved && t.resolvedAt !== undefined ? { resolvedAt: t.resolvedAt } : {}),
  }
}

function resolverOf(t: SnapThread, ids: Identities): Actor | undefined {
  if (!t.resolved) return undefined
  if (t.resolvedByLogin !== null) return actorOf(t.resolvedByLogin, ids)
  return t.daemonResolver === undefined ? undefined : { kind: 'expert', name: t.daemonResolver }
}

export function threadStates(snap: Snapshot, ids: Identities): ThreadState[] {
  return snap.threads.map((t) => toThreadState(t, ids)).filter((t): t is ThreadState => t !== undefined)
}

/** One entry of a thread's history, for Task 14's outcome classifier. */
export interface ThreadEvent {
  thread: string
  /** The comment's id, as `fpComments` names it. */
  commentId: string
  at: string
  by: 'expert' | 'author' | 'operator'
  comment: CComment | null
  /** The commit a `resolved:` reply names. */
  sha?: string
}

/** The known-identity comments of a volley thread, in order. */
export function threadHistory(t: SnapThread, ids: Identities): ThreadEvent[] {
  const state = toThreadState(t, ids)
  if (state === undefined) return []
  const out: ThreadEvent[] = []
  for (const c of t.comments) {
    const a = actorOf(c.by, ids)
    const by = a.kind === 'expert' ? (a.name === state.expert ? 'expert' : undefined) : a.kind === 'unknown' ? undefined : a.kind
    if (by === undefined) continue
    const comment = parseComment(c.body)
    out.push({ thread: t.id, commentId: String(c.id), at: c.at, by, comment, ...(comment?.label === 'resolved' && comment.ref !== undefined ? { sha: comment.ref } : {}) })
  }
  return out
}

/** Review comments the operator flagged 👎 (Task 14's false-positive flag), by id. */
export function fpComments(snap: Snapshot, ids: Identities): Set<string> {
  const out = new Set<string>()
  for (const t of snap.threads) {
    for (const c of t.comments) {
      if (actorOf(c.by, ids).kind !== 'expert') continue
      if (c.thumbsDown.some((l) => lc(l) === lc(ids.operator))) out.add(String(c.id))
    }
  }
  return out
}

/**
 * The `git diff` `releasePrShape` reads, rebuilt from the REST file list. A
 * plain edit with a patch becomes its hunks; anything else (added, removed,
 * renamed, binary or too large to carry a patch) gets a header line
 * `releasePrShape` refuses, so such a PR is never a release.
 */
export function diffFromFiles(files: readonly FetchedFile[]): string {
  return files.map((f) => {
    const head = `diff --git a/${f.path} b/${f.path}\n`
    if (f.status !== 'modified' || f.patch === undefined) return `${head}unsupported change: ${f.status}${f.patch === undefined ? ', no patch' : ''}\n`
    return `${head}--- a/${f.path}\n+++ b/${f.path}\n${f.patch}\n`
  }).join('')
}

/** Is this knope's version-only release PR? Only a same-repository head on
 *  the `release` branch is checked (a fork can name its branch `release`
 *  too: cli.ts's `prHead` refuses cross-repository heads the same way); the
 *  base's knope.toml is read only then. */
export async function releaseCheck(item: PrListItem, files: readonly FetchedFile[], f: Pick<PollFetchers, 'knopeToml'>): Promise<boolean> {
  if (item.crossRepo || item.headRef !== KNOPE_RELEASE_BRANCH) return false
  const knopeToml = await f.knopeToml(item.base)
  return releasePrShape({ branch: item.headRef, diff: diffFromFiles(files), changedFiles: files.map((x) => x.path), knopeToml }).ok
}

/** `selectExperts`' input, all from the snapshot. */
/**
 * The PR's labels as selection may read them (M2): a summons label
 * (`review:<expert>`) counts only when the author or the operator added it,
 * the same rule the router's summons applies; anyone else's (a triager's)
 * selects no expert and adds nothing to the gate.
 */
export function trustedLabels(snap: Pick<Snapshot, 'labels' | 'labelActors'>, ids: Identities): string[] {
  return snap.labels.filter((l) => {
    if (!l.toLowerCase().startsWith(SUMMON_LABEL_PREFIX)) return true
    const login = snap.labelActors[l]
    const by = login === undefined ? undefined : actorOf(login, ids)
    return by?.kind === 'author' || by?.kind === 'operator'
  })
}

export function prFacts(snap: Snapshot, ids: Identities): PrFacts {
  return {
    author: snap.author, labels: trustedLabels(snap, ids), body: `${snap.title}\n\n${snap.body}`, files: snap.files, isRelease: snap.isRelease,
    commits: snap.commits?.map(({ sha, authorLogin, committerLogin, verified }) => ({ sha, authorLogin, committerLogin, verified })),
    headSha: snap.head,
  }
}

// ---------------------------------------------------------------------------
// The diff
// ---------------------------------------------------------------------------

const COMMAND = /^\/review\s+([a-z][a-z0-9-]*)\s*$/i

/** The expert a comment's first line summons with `/review <expert>`. */
export function parseCommand(body: string): string | undefined {
  const first = body.replace(/\r\n/g, '\n').trim().split('\n')[0] ?? ''
  return COMMAND.exec(first.trim())?.[1]?.toLowerCase()
}

/**
 * One expert reply makes a thread comment AND a COMMENTED review (carry 6).
 * That review is the reply's shell: empty body, and its only comments are
 * replies (no thread starts in it). The thread_reply is the event; the shell
 * is not.
 */
function isReplyShell(r: SnapReview, threads: readonly SnapThread[]): boolean {
  if (r.state !== 'COMMENTED' || r.body.trim() !== '') return false
  let replies = 0
  for (const t of threads) {
    for (const [i, c] of t.comments.entries()) {
      if (c.reviewId !== r.id) continue
      if (i === 0) return false
      replies++
    }
  }
  return replies > 0
}

/**
 * Does an `author_pushed` already count this author reply (carry 5)? Only a
 * `resolved:` whose sha is the daemon push, or the commit that push claims
 * for this very thread.
 */
function coveredByOwnPush(thread: string, comment: CComment | null, pushes: OwnPushes): boolean {
  if (comment?.label !== 'resolved' || comment.ref === undefined) return false
  const ref = comment.ref
  for (const [pushSha, map] of pushes) {
    const claimed = map[thread]
    if (claimed === undefined) continue
    if (pushSha.startsWith(ref) || claimed.startsWith(ref)) return true
  }
  return false
}

const UNKNOWN: Actor = { kind: 'unknown', login: '' }

/**
 * The events between two snapshots of one PR, in routing order: head,
 * readiness, queue, reviews, thread replies, resolutions, labels, commands,
 * false-positive flags. A PR seen for the first time (or reopened) yields
 * only `opened`: nothing already on it is replayed as a command.
 */
export function snapshotDiff(prev: Snapshot | undefined, next: Snapshot, ids: Identities, ownPushes: OwnPushes): VolleyEvent[] {
  if (next.closed) return prev !== undefined && !prev.closed ? [{ kind: 'closed' }] : []
  if (prev === undefined || prev.closed) return [{ kind: 'opened' }]
  const out: VolleyEvent[] = []

  if (prev.head !== next.head) {
    const push = ownPushes.get(next.head)
    out.push(push === undefined
      ? { kind: 'head_moved', old: prev.head, new: next.head }
      : { kind: 'author_pushed', old: prev.head, sha: next.head, threads: Object.keys(push) })
  }
  if (prev.draft && !next.draft) out.push({ kind: 'ready_for_review' })
  if (prev.queued !== next.queued) out.push({ kind: next.queued ? 'queue_entered' : 'queue_left' })

  const prevReviews = new Map(prev.reviews.map((r) => [r.id, r]))
  for (const r of next.reviews) {
    if (r.state === 'PENDING') continue
    const before = prevReviews.get(r.id)
    const by = actorOf(r.by, ids)
    if (before === undefined) {
      if (!isReplyShell(r, next.threads)) out.push({ kind: 'review_submitted', by, state: r.state })
    } else if (r.state === 'DISMISSED' && before.state !== 'DISMISSED') {
      out.push({ kind: 'review_submitted', by, state: 'DISMISSED' })
    }
  }

  const prevThreads = new Map(prev.threads.map((t) => [t.id, t]))
  const resolutions: VolleyEvent[] = []
  for (const t of next.threads) {
    const state = toThreadState(t, ids)
    if (state === undefined) continue
    const before = prevThreads.get(t.id)
    const seen = new Set(before?.comments.map((c) => c.id) ?? [])
    for (const [i, c] of t.comments.entries()) {
      if (i === 0 || seen.has(c.id)) continue
      const by = actorOf(c.by, ids)
      const comment = parseComment(c.body)
      if (by.kind === 'author' && coveredByOwnPush(t.id, comment, ownPushes)) continue
      out.push({ kind: 'thread_reply', thread: t.id, by, comment })
    }
    // Resolved now, or resolved before by no one on record and now credited
    // (the daemon confirmed its resolve after the poll that first saw it).
    const credited = before?.resolved === true && toThreadState(before, ids)?.resolvedBy === undefined && state.resolvedBy !== undefined
    if ((t.resolved && before?.resolved !== true) || credited) resolutions.push({ kind: 'thread_resolved', thread: t.id, by: state.resolvedBy ?? UNKNOWN })
  }
  out.push(...resolutions)

  const prevLabels = new Set(prev.labels)
  for (const label of next.labels) {
    if (prevLabels.has(label)) continue
    const login = next.labelActors[label]
    out.push({ kind: 'label_added', label, by: login === undefined ? UNKNOWN : actorOf(login, ids) })
  }

  const prevComments = new Set(prev.comments.map((c) => c.id))
  for (const c of next.comments) {
    if (prevComments.has(c.id)) continue
    const expert = parseCommand(c.body)
    if (expert === undefined) continue
    const by = actorOf(c.by, ids)
    if (by.kind === 'unknown') continue // never a command (§7)
    out.push({ kind: 'command', expert, by })
  }

  const prevFp = fpComments(prev, ids)
  for (const id of fpComments(next, ids)) if (!prevFp.has(id)) out.push({ kind: 'reaction_fp', commentId: id })
  return out
}

// ---------------------------------------------------------------------------
// Fetchers
// ---------------------------------------------------------------------------

/** Everything `pollOnce` reads from GitHub. Injected, so tests need no network. */
export interface PollFetchers {
  openPrs(): Promise<PrListItem[]>
  reviews(pr: number): Promise<SnapReview[]>
  issueComments(pr: number): Promise<SnapComment[]>
  labelActors(pr: number): Promise<Record<string, string>>
  files(pr: number): Promise<FetchedFile[]>
  commits(pr: number): Promise<Snapshot['commits']>
  threads(pr: number): Promise<ThreadRead>
  mergeQueue(): Promise<QueueEntry[]>
  /** Did the PR merge? Read once, when it is no longer open. */
  merged(pr: number): Promise<boolean>
  /** `knope.toml` at a base commit. */
  knopeToml(baseSha: string): Promise<string>
}

/** Where conditional GETs keep the copy their ETag names. */
export interface HttpCache {
  getHttp(url: string): { etag: string; body: unknown } | undefined
  putHttp(url: string, etag: string, body: unknown): void
}

export const PAGE = 100
/** GitHub lists at most 3000 files on a PR. */
const MAX_PAGES = 30

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Json : {})
const s = (v: unknown): string => (typeof v === 'string' ? v : '')
const login = (v: unknown): string => s(obj(v)['login'])
const id = (v: unknown, what: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`${what}: no numeric id`)
  return v
}

const REVIEW_STATES: ReadonlySet<string> = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'])

export function parsePrListItem(v: unknown): PrListItem {
  const p = obj(v)
  const head = obj(p['head'])
  const sha = s(head['sha'])
  const base = s(obj(p['base'])['sha'])
  const headRepo = s(obj(head['repo'])['full_name'])
  const baseRepo = s(obj(obj(p['base'])['repo'])['full_name'])
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('a PR came back without a head sha')
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('a PR came back without a base sha')
  return {
    pr: id(p['number'], 'pull request'), updatedAt: s(p['updated_at']), author: login(p['user']),
    title: s(p['title']), body: s(p['body']), headRef: s(head['ref']), head: sha, base,
    crossRepo: headRepo === '' || headRepo.toLowerCase() !== baseRepo.toLowerCase(), draft: p['draft'] === true,
    labels: (Array.isArray(p['labels']) ? p['labels'] : []).map((l) => s(obj(l)['name'])).filter((l) => l !== ''),
  }
}

export function parseReview(v: unknown): SnapReview {
  const r = obj(v)
  const state = s(r['state'])
  if (!REVIEW_STATES.has(state)) throw new Error(`review: unknown state ${JSON.stringify(state)}`)
  return { id: id(r['id'], 'review'), by: login(r['user']), state: state as ApiReviewState, sha: s(r['commit_id']), body: s(r['body']) }
}

export function parseIssueComment(v: unknown): SnapComment {
  const c = obj(v)
  return { id: id(c['id'], 'issue comment'), by: login(c['user']), body: s(c['body']) }
}

/** Each label's latest labeller, from issue events in order. */
export function parseLabelActors(events: readonly unknown[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const v of events) {
    const e = obj(v)
    if (e['event'] !== 'labeled') continue
    const name = s(obj(e['label'])['name'])
    if (name !== '') out[name] = login(e['actor'])
  }
  return out
}

export function parseFile(v: unknown): FetchedFile {
  const f = obj(v)
  const patch = f['patch']
  return { path: s(f['filename']), changes: Number(f['changes']) || 0, status: s(f['status']), ...(typeof patch === 'string' ? { patch } : {}) }
}

export function parseCommit(v: unknown): SnapCommit {
  const c = obj(v)
  const commit = obj(c['commit'])
  const verified = obj(commit['verification'])['verified']
  return {
    sha: s(c['sha']), authorLogin: login(c['author']) || null, committerLogin: login(c['committer']) || null,
    verified: typeof verified === 'boolean' ? verified : null, message: s(commit['message']),
  }
}

export interface RestFetcherDeps {
  token: () => Promise<string>
  cache: HttpCache
  gql: GraphqlReader
  get?: Pick<EtagGetOptions, 'http' | 'rate' | 'now'>
}

/** The live fetchers: REST with ETags (a 304 reuses the cached page), GraphQL for threads and the queue. */
export function restFetchers(deps: RestFetcherDeps): PollFetchers {
  /** A conditional GET; a 304 reuses the cached copy. */
  const get = async (path: string): Promise<unknown> => {
    const url = repoApiUrl(path)
    const cached = deps.cache.getHttp(url)
    const res = await etagGet(url, await deps.token(), { ...deps.get, ...(cached === undefined ? {} : { etag: cached.etag }) })
    if (res.status === 304) {
      if (cached === undefined) throw new Error(`GET ${path}: 304 with no cached copy`)
      return cached.body
    }
    if (res.etag !== undefined) deps.cache.putHttp(url, res.etag, res.body)
    return res.body
  }
  /** Every page of a list. A list still full at `maxPages` throws, unless the
   *  caller reads one bounded page on purpose (`truncates`). */
  const pages = async (path: string, maxPages = MAX_PAGES, truncates = false): Promise<unknown[]> => {
    const items: unknown[] = []
    for (let page = 1; page <= maxPages; page++) {
      const body = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`)
      if (!Array.isArray(body)) throw new Error(`GET ${path}: not a list`)
      items.push(...(body as unknown[]))
      if (body.length < PAGE) return items
    }
    if (truncates) return items
    throw new Error(`GET ${path}: more than ${maxPages * PAGE} items; the rest were not read`)
  }
  return {
    openPrs: async () => (await pages('pulls?state=open')).map(parsePrListItem),
    reviews: async (pr) => (await pages(`pulls/${pr}/reviews`)).map(parseReview),
    issueComments: async (pr) => (await pages(`issues/${pr}/comments`)).map(parseIssueComment),
    labelActors: async (pr) => parseLabelActors(await pages(`issues/${pr}/events`)),
    files: async (pr) => (await pages(`pulls/${pr}/files`)).map(parseFile),
    // One page, like `readPrCommits`: `commitsAllBotAuthored` refuses a full one.
    commits: async (pr) => (await pages(`pulls/${pr}/commits`, PR_COMMITS_PAGE_SIZE / PAGE, true)).map(parseCommit),
    threads: async (pr) => fetchThreads(pr, deps.gql),
    mergeQueue: async () => fetchMergeQueue(deps.gql),
    merged: async (pr) => {
      try {
        return obj(await get(`pulls/${pr}`))['merged'] === true
      } catch (e) {
        // A PR that is gone (404/410) will never answer: it closed unmerged. Anything else is retried.
        if (e instanceof VolleyGitHubError && !(e instanceof RateLimitedError) && /HTTP (404|410)\b/.test(e.message)) return false
        throw e
      }
    },
    knopeToml: async (baseSha) => {
      if (!/^[0-9a-f]{40}$/.test(baseSha)) throw new Error('knope.toml: the base is not a commit sha')
      const c = obj(await get(`contents/knope.toml?ref=${baseSha}`))
      if (c['encoding'] !== 'base64' || typeof c['content'] !== 'string') throw new Error('knope.toml: not a base64 file body')
      return Buffer.from(c['content'], 'base64').toString('utf8')
    },
  }
}

// ---------------------------------------------------------------------------
// One poll
// ---------------------------------------------------------------------------

export interface PollDeps {
  fetchers: PollFetchers
  identities: Identities
  /** The poll interval: a daemon resolve record still unconfirmed after one cycle is dropped. */
  pollIntervalMs: number
  /** Every Nth poll re-reads every managed PR's threads whatever its
   *  `updated_at` (default `FULL_THREAD_REFRESH_EVERY`). */
  fullThreadRefreshEvery?: number
}

/**
 * A thread unresolved on an all-resolved PR may not bump `updated_at`, and a
 * reopened blocker the poller never sees would leave the gate green. So every
 * Nth poll re-reads all threads: about 5 minutes at a 60 s poll. GraphQL cost
 * per refresh: open managed PRs × thread pages.
 */
export const FULL_THREAD_REFRESH_EVERY = 5

export interface PollResult {
  /** The events this poll appended to the store's outbox, in order. */
  events: StoredEvent[]
  /** PRs skipped this round because a read failed (scrubbed); they retry next poll. */
  errors: { pr: number; message: string }[]
}

/**
 * Fetch threads? Always when the PR changed; else whenever it holds an
 * unresolved thread, because a resolution may not bump `updated_at` (carry
 * 11, the conservative rule until the Task 1 spike says otherwise).
 */
export function needsThreads(prev: Snapshot | undefined, item: PrListItem, fullRefresh = false): boolean {
  return fullRefresh || prev === undefined || prev.closed || prev.updatedAt !== item.updatedAt || prev.threads.some((t) => !t.resolved)
}

async function fetchPr(item: PrListItem, prev: Snapshot | undefined, f: PollFetchers, fullRefresh: boolean): Promise<FetchedPr> {
  const changed = prev === undefined || prev.closed || prev.updatedAt !== item.updatedAt || prev.deferredReviews.length > 0 || prev.base !== item.base
  if (!changed) {
    const threads: ThreadRead = needsThreads(prev, item, fullRefresh)
      ? await f.threads(item.pr)
      : { threads: prev.threads, reviewIds: prev.threadReviewIds, reviewsTruncated: prev.threadReviewsTruncated }
    return {
      reviews: prev.reviews, comments: prev.comments, labelActors: prev.labelActors, files: prev.files, commits: prev.commits, threads,
      isRelease: prev.isRelease, releaseBase: prev.releaseBase,
    }
  }
  const headMoved = prev === undefined || prev.head !== item.head
  // The release decision stands on a head AND a base: either moving re-judges it.
  const rejudge = headMoved || prev.releaseBase !== item.base
  // Reviews strictly BEFORE threads: a review this read returns was submitted
  // before the thread read began, so the thread read can reflect it.
  const [reviews, comments, labelActors, files, commits] = await Promise.all([
    f.reviews(item.pr), f.issueComments(item.pr), f.labelActors(item.pr),
    rejudge ? f.files(item.pr) : undefined,
    headMoved ? f.commits(item.pr) : prev.commits,
  ])
  const isRelease = files === undefined ? prev?.isRelease ?? false : await releaseCheck(item, files, f)
  const threads = await f.threads(item.pr)
  return {
    reviews, comments, labelActors, commits, threads, isRelease, releaseBase: item.base,
    files: files === undefined ? prev?.files ?? [] : files.map(({ path, changes }) => ({ path, changes })),
  }
}

/**
 * One poll: list open PRs, read what changed for each managed PR (fleet,
 * operator and bot authors; outside contributors are never read), diff
 * against the stored snapshot, and commit snapshot + events + dismissals per
 * PR in one transaction. A stored PR no longer open yields `closed`. New
 * merge-group shas yield `merge_group`. A rate limit ends the poll (what was
 * committed stays); any other failure skips that PR until the next poll.
 */
export async function pollOnce(store: Store, now: number, deps: PollDeps): Promise<PollResult> {
  const ids = deps.identities
  checkIdentities(ids)
  const f = deps.fetchers
  const events: StoredEvent[] = []
  const errors: PollResult['errors'] = []
  store.expireResolutionAttempts(now - deps.pollIntervalMs)
  const every = deps.fullThreadRefreshEvery ?? FULL_THREAD_REFRESH_EVERY
  if (!Number.isInteger(every) || every < 1) throw new Error(`fullThreadRefreshEvery must be a positive integer, got ${every}`)
  const fullRefresh = store.nextPollCycle() % every === 0
  const [list, queue] = await Promise.all([f.openPrs(), f.mergeQueue()])
  const queuedPrs = new Set(queue.map((e) => e.pr))
  const open = new Set<number>()

  for (const item of list) {
    if (authorKindOf(item.author, ids) === 'other') continue
    open.add(item.pr)
    const prev = store.getSnapshot(item.pr)
    try {
      const fetched = await fetchPr(item, prev, f, fullRefresh)
      const daemon = store.daemonResolutions(item.pr)
      const next = assembleSnapshot(item, fetched, queuedPrs.has(item.pr), prev, daemon, ids)
      const consumed = next.threads.filter((t) => t.resolved && daemon.has(t.id)).map((t) => t.id)
      events.push(...commit(store, prev, next, ids, now, consumed))
    } catch (e) {
      if (e instanceof RateLimitedError) throw e
      errors.push({ pr: item.pr, message: describeFailure(e) })
    }
  }

  for (const pr of store.openPrs()) {
    if (open.has(pr)) continue
    const prev = store.getSnapshot(pr)
    if (prev === undefined) continue
    try {
      events.push(...commit(store, prev, { ...prev, closed: true, merged: await f.merged(pr), queued: false }, ids, now))
    } catch (e) {
      if (e instanceof RateLimitedError) throw e
      errors.push({ pr, message: describeFailure(e) }) // still stored open: the next poll retries the close
    }
  }

  events.push(...store.commitMergeGroups(queue, now))
  return { events, errors }
}

function commit(store: Store, prev: Snapshot | undefined, next: Snapshot, ids: Identities, now: number, consumed: readonly string[] = []): StoredEvent[] {
  const evs = snapshotDiff(prev, next, ids, store.ownPushes(next.pr))
  const dismissals = evs.flatMap((e) => {
    if (e.kind !== 'review_submitted' || e.state !== 'DISMISSED' || e.by.kind !== 'expert') return []
    return [e.by.name]
  })
  return store.commitPoll(next, evs, dismissals, now, consumed)
}

/** The router's view of a PR: the snapshot under the store's per-expert records. */
export function snapshotPrState(
  snap: Snapshot, ids: Identities, rest: Pick<PrState, 'experts' | 'budgetUsed'> & { headPatchIds?: Record<string, string> },
): PrState {
  return {
    pr: snap.pr, head: snap.head, draft: snap.draft, authorKind: authorKindOf(snap.author, ids),
    experts: rest.experts, threads: threadStates(snap, ids), budgetUsed: rest.budgetUsed, queued: snap.queued,
    headSkipsCi: headSkipsCi(snap), ...(rest.headPatchIds === undefined ? {} : { headPatchIds: rest.headPatchIds }),
  }
}
