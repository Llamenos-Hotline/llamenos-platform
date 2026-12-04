/**
 * The review volley's poster (spec §5.3, §7): the only code that writes to
 * GitHub for the volley. It posts an expert's review (and, when its findings
 * outgrow one review body, the expert's "continued findings" comments), an
 * expert's or the author's thread reply, an expert's thread resolution, and
 * check runs: each expert's `review/<expert>` as that expert's own App, and
 * the gate (`fleet/review-next` in shadow, `fleet/review/recorded` after
 * cut-over, spec A10) as the existing review App through `github-app.ts`,
 * never as an expert. As the gate App it also adds and removes the volley's
 * own labels (`VOLLEY_LABELS`, nothing else) and posts the daemon's
 * escalation notice, a body built here from fixed fields, never model text.
 *
 * It holds write tokens, so its surface is closed: the seven `Sink` calls are
 * all it can do. It never edits a PR's title or body (§11), never arms,
 * merges or queues a PR (A2), and touches no label outside `VOLLEY_LABELS`.
 *
 * Every write is built once, as a `PostRequest`, by code both sinks share:
 * `githubSink` sends it, `fileSink` (the dry run the bench and the tests use)
 * records it. The recorded body is the same string the real sink sends, and
 * both sinks refuse the same identities.
 *
 * A review is one opinionated review per post (spec §5.3, Review Focus 2):
 * every finding anchored to a diff line rides in that review's `comments[]`;
 * a finding that cannot be anchored (unanchored by the expert, or on lines
 * outside the diff) goes in the review body under "Findings outside the
 * diff", blocking ones first. Every finding, anchored or not, counts in the
 * review's event. A finding's text is clipped to a
 * bound (logged and counted), and what does not fit in the body continues
 * in up to `MAX_CONTINUATIONS` PR comments by the same expert; past that cap
 * findings are dropped, lowest priority first, and logged, counted and named
 * in the review body. The review's event comes from `reviewState`, never
 * from the model's `verdict`, so a dropped blocking finding still blocks.
 *
 * Model-written text is untrusted: thread ids are checked against the job's
 * `ThreadScope` before any request is built, and every model string that
 * reaches a body is escaped (`escapeMarkdown`, R27) so it can open no
 * construct that spans into the next finding, and mentions no one.
 *
 * Resolving is a bare primitive here (`Sink.resolve`): it reports success or
 * failure and records nothing. The daemon records the attempt in the store
 * before the call and confirms it after (store.ts).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO } from '../gh.js'
import { GITHUB_API, mintInstallationToken } from '../github-app.js'
import {
  RateGate, VolleyGitHubError, describeFailure, expertToken, graphql, graphqlBody, restPost, type ExpertTokenOptions, type VolleyHttp,
} from './github.js'
import { authorTokenFrom } from './author-token.js'
import { credentialLeak } from './credential-scan.js'
import { loginSecrets } from './logins.js'
import type { GateVerdict } from './gate.js'
import {
  formatComment, isBlocking, reviewState, type AuthorResult, type CComment, type Decoration, type FollowupResult, type ReviewResult,
  type ReviewState,
} from './protocol.js'
import type { CheckConclusion, CheckStatus, ThreadState } from './router.js'
import type { Expert } from './roster.js'

type Log = (line: string) => void

const defaultLog: Log = (line) => {
  process.stderr.write(`${line}\n`)
}

// ---------------------------------------------------------------------------
// Untrusted text
// ---------------------------------------------------------------------------

/** GitHub refuses a review body, comment body or check summary over 65,536 characters. */
export const TEXT_MAX = 65_000
/** One finding's discussion, and a review summary, are clipped to this. */
export const FINDING_MAX = 16_000
/** A Conventional Comment subject is one line; it is clipped to this. */
export const SUBJECT_MAX = 1_000
/** GitHub documents no check-run title limit; 255, the Checks API's one
 *  documented title limit (an annotation's), keeps it safely displayable. */
export const CHECK_TITLE_MAX = 255

interface Clipped { text: string; cut: boolean }

/** `text` at most `max` characters, the marker included when it is cut. */
function clip(text: string, max: number, marker: string): Clipped {
  return text.length > max ? { text: `${text.slice(0, max - marker.length)}${marker}`, cut: true } : { text, cut: false }
}

const ZWJ = '‍'

/** `@name` with a zero-width joiner after the `@`: it reads the same and mentions no one. */
export function neutraliseMentions(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWJ}`)
}

/** A run that could open a code fence. */
const FENCE_RUN = /`{3,}|~{3,}/g

/**
 * Model text made inert for a Markdown body (R27). `<` becomes `&lt;`, so no
 * HTML block or comment can open. Every run of three or more backticks or
 * tildes, anywhere in a line (so inside a list item or a quote too), has a
 * zero-width joiner between each character, so no fence can open. Mentions
 * are neutralised. Single and double backticks stay: an inline code span
 * ends with its paragraph, so it cannot reach the next finding. Idempotent.
 */
export function escapeMarkdown(text: string): string {
  return neutraliseMentions(text).replace(/</g, '&lt;').replace(FENCE_RUN, (run) => [...run].join(ZWJ))
}

/** `s` as one inline code span, whatever backticks it holds. */
export function codeSpan(s: string): string {
  const flat = s.replace(/[\r\n]+/g, ' ')
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${flat}${pad}${fence}`
}

/** Untrusted prose for a body: escaped, then clipped. A clip cannot open a
 *  construct: the escaped text holds none to cut in half. */
function safeProse(text: string, max: number): Clipped {
  return clip(escapeMarkdown(text), max, '\n\n… (truncated)')
}

/** A Conventional Comment from untrusted parts, escaped and bounded. */
function renderComment(c: CComment, max: number): Clipped {
  const subject = clip(escapeMarkdown(c.subject), SUBJECT_MAX, '…')
  const body = safeProse(c.body, max)
  return { text: formatComment({ ...c, subject: subject.text, body: body.text }), cut: subject.cut || body.cut }
}

// ---------------------------------------------------------------------------
// Anchors
// ---------------------------------------------------------------------------

export type Side = 'LEFT' | 'RIGHT'

/** Per side, per path: a set of line numbers. */
export type SideLines = Record<Side, Map<string, Set<number>>>

/**
 * Per side, per path: the lines GitHub accepts a review comment on (context
 * lines on both sides, removed lines on LEFT, added lines on RIGHT), and in
 * `changed` the removed and added lines alone: what the PR itself changed.
 */
export type DiffLines = SideLines & { changed: SideLines }

/** A PR file as the REST files list returns it (poller.ts's `FetchedFile`). */
export interface DiffFile { path: string; status: string; patch?: string }

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/**
 * The commentable lines of each file's patch: a context line on both sides,
 * a removed line on LEFT, an added line on RIGHT. A deleted file and a file
 * with no patch (binary, or too large for GitHub to inline) contribute
 * nothing, so every comment on one goes to the review body.
 */
export function diffLinesOf(files: readonly DiffFile[]): DiffLines {
  const out: DiffLines = { LEFT: new Map(), RIGHT: new Map(), changed: { LEFT: new Map(), RIGHT: new Map() } }
  const put = (lines: SideLines, side: Side, path: string, line: number): void => {
    const set = lines[side].get(path) ?? new Set<number>()
    set.add(line)
    lines[side].set(path, set)
  }
  const add = (side: Side, path: string, line: number, changed = false): void => {
    put(out, side, path, line)
    if (changed) put(out.changed, side, path, line)
  }
  for (const f of files) {
    if (f.status === 'removed' || f.patch === undefined) continue
    let left = 0
    let right = 0
    let inHunk = false
    for (const line of f.patch.split('\n')) {
      const m = HUNK.exec(line)
      if (m) {
        left = Number(m[1])
        right = Number(m[2])
        inHunk = true
        continue
      }
      if (!inHunk) continue
      const mark = line[0]
      if (mark === ' ') {
        add('LEFT', f.path, left++)
        add('RIGHT', f.path, right++)
      } else if (mark === '-') {
        add('LEFT', f.path, left++, true)
      } else if (mark === '+') {
        add('RIGHT', f.path, right++, true)
      }
    }
  }
  return out
}

type Finding = ReviewResult['comments'][number]

/**
 * Whether a finding's `pre-existing` claim holds: it is anchored (path, side,
 * and a line or range) and none of its lines is one the PR changed. A context
 * line, a line outside the hunks, or a file not in the diff qualifies.
 */
function preExistingHolds(c: Finding, diff: DiffLines): boolean {
  if (c.path === undefined || c.side === undefined) return false
  const [start, end] = c.line !== undefined ? [c.line, c.line] : [c.startLine, c.endLine]
  if (start === undefined || end === undefined) return false
  const changed = diff.changed[c.side].get(c.path)
  if (changed === undefined) return true
  for (let l = start; l <= end; l++) if (changed.has(l)) return false
  return true
}

/**
 * The result with every unverified `pre-existing` claim removed. The
 * decoration makes a finding non-blocking, so a prompt-injected expert could
 * use it to wave a real finding through; it is honoured only where the poster
 * can see the problem is not the PR's (`preExistingHolds`). A finding on a
 * changed line, or unanchored, loses the decoration and is the PR's own
 * finding under the normal blocking rules. Idempotent.
 */
export function verifyPreExisting(result: ReviewResult, diff: DiffLines): { result: ReviewResult; demoted: Finding[] } {
  const demoted: Finding[] = []
  const comments = result.comments.map((c) => {
    if (!c.decorations.includes('pre-existing') || preExistingHolds(c, diff)) return c
    demoted.push(c)
    return { ...c, decorations: c.decorations.filter((d) => d !== 'pre-existing') }
  })
  return { result: { ...result, comments }, demoted }
}

/** A line finding whose every line is in the diff on its side; a range that
 *  is also keeps within one hunk. Stops at the first line that is not. An
 *  unanchored finding (no side, no line) never is. */
function isAnchorable(c: Finding, diff: DiffLines): c is Finding & { path: string; side: Side } {
  if (c.path === undefined || c.side === undefined) return false
  const lines = diff[c.side].get(c.path)
  if (lines === undefined) return false
  const [start, end] = c.line !== undefined ? [c.line, c.line] : [c.startLine ?? 0, c.endLine ?? 0]
  for (let l = start; l <= end; l++) if (!lines.has(l)) return false
  return true
}

// ---------------------------------------------------------------------------
// The review payload
// ---------------------------------------------------------------------------

export const FINDINGS_OUTSIDE_DIFF = 'Findings outside the diff'
export const CONTINUED_FINDINGS = 'Continued findings outside the diff'

const SHA40 = /^[0-9a-f]{40}$/

function assertSha(what: string, sha: string): void {
  if (!SHA40.test(sha)) throw new VolleyGitHubError(`${what} must be a 40-hex commit sha, got ${JSON.stringify(sha.slice(0, 64))}`)
}

export interface ReviewPayloadComment {
  path: string
  body: string
  line: number
  side: Side
  start_line?: number
  start_side?: Side
}

/** The body of `POST /repos/{R}/pulls/{pr}/reviews`. */
export interface ReviewPayload {
  /** The head the review judged: every anchor's line numbers refer to it. */
  commit_id: string
  event: ReviewState
  body: string
  comments: ReviewPayloadComment[]
}

/** Continuation comments per review, by default; `maxContinuations` overrides it. */
export const MAX_CONTINUATIONS = 5

/** A continuation comment and the findings in it. Frozen: `postReview`
 *  registers each one for its PR and expert, and `Sink.comment` posts
 *  nothing else. */
export interface Continuation { readonly body: string; readonly findings: number; readonly blocking: number }

export interface ReviewPlan {
  payload: ReviewPayload
  /** The findings outside the diff that did not fit in the body, as PR
   *  comments to post after the review, in order. */
  continuations: Continuation[]
  /** Texts clipped: finding discussions, subjects, paths and the summary. */
  truncated: number
  /** Findings past the continuation cap, not posted: blocking, and the rest. */
  droppedBlocking: number
  droppedOther: number
  /** Every blocking finding that is not an inline comment of the review (in
   *  the body, in a continuation, or dropped): it has no thread to keep it
   *  open, so the daemon holds each as a PR-level block. */
  blockingNotInline: Finding[]
}

export interface ReviewPayloadContext {
  /** The head the job judged. */
  head: string
  /** Threads this expert still has open on the PR (`reviewState`). */
  openFromExpert: number
  /** Continuation comments allowed (`MAX_CONTINUATIONS` by default). */
  maxContinuations?: number
  /** The daemon's post-intent marker, written as the body's last line
   *  (`volley-run: <marker>`), so a retry can find a review already posted. */
  runMarker?: string
  log?: Log
}

/** The footer line a run marker is written as. */
export const runMarkerLine = (marker: string): string => `volley-run: ${marker}`
const RUN_MARKER = /^[A-Za-z0-9._-]{1,128}$/

const ccommentOf = (c: Finding): CComment => ({ label: c.label, decorations: c.decorations, subject: c.subject, body: c.body })

/** Where a finding sits, its path as a code span (whose content Markdown
 *  never interprets) clipped to `SUBJECT_MAX`. */
function whereOf(c: Finding): Clipped {
  if (c.path === undefined) return { text: 'The pull request', cut: false }
  const path = clip(c.path, SUBJECT_MAX, '…')
  if (c.side === undefined) return { text: `${codeSpan(path.text)} (file)`, cut: path.cut }
  const lines = c.line !== undefined ? `line ${c.line}` : `lines ${c.startLine ?? 0}-${c.endLine ?? 0}`
  return { text: `${codeSpan(path.text)} ${lines} (${c.side})`, cut: path.cut }
}

/** Room kept in the body for the "continues below" note. */
const NOTE_ROOM = 200

interface Block { text: string; blocking: boolean }

/** Pack blocks, in order, into chunks that fit a comment under its heading. */
function packChunks(blocks: readonly Block[]): Block[][] {
  const chunks: { blocks: Block[]; size: number }[] = []
  const room = TEXT_MAX - CONTINUED_FINDINGS.length - 40
  for (const b of blocks) {
    const last = chunks.at(-1)
    if (last !== undefined && last.size + 2 + b.text.length <= room) {
      last.blocks.push(b)
      last.size += 2 + b.text.length
    } else {
      chunks.push({ blocks: [b], size: b.text.length })
    }
  }
  return chunks.map((c) => c.blocks)
}

/** The continuation comments, numbered over the chunks actually posted. */
function renderContinuations(chunks: readonly Block[][]): Continuation[] {
  return chunks.map((blocks, i) => Object.freeze({
    body: [`### ${CONTINUED_FINDINGS} (${i + 1} of ${chunks.length})`, ...blocks.map((b) => b.text)].join('\n\n'),
    findings: blocks.length,
    blocking: blocks.filter((b) => b.blocking).length,
  }))
}

/**
 * One review: anchored findings inline, the rest in the body (blocking
 * first), the event by rule. What does not fit continues in `continuations`;
 * every clip is logged and counted.
 */
export function buildReviewPayload(raw: ReviewResult, diffLines: DiffLines, ctx: ReviewPayloadContext): ReviewPlan {
  assertSha('the reviewed head', ctx.head)
  if (ctx.runMarker !== undefined && !RUN_MARKER.test(ctx.runMarker)) throw new VolleyGitHubError(`not a run marker: ${JSON.stringify(ctx.runMarker.slice(0, 64))}`)
  const log = ctx.log ?? defaultLog
  const { result, demoted } = verifyPreExisting(raw, diffLines)
  for (const c of demoted) log(`volley poster: a finding claims pre-existing but is ${c.side === undefined ? 'unanchored' : 'on a changed line'}: posted as the PR's own finding`)
  const event = reviewState(result.comments.map(ccommentOf), ctx.openFromExpert)
  if (event !== result.verdict) log(`volley poster: the result's verdict ${result.verdict} disagrees with the protocol's ${event}; posting ${event}`)

  let truncated = 0
  const render = (c: Finding): string => {
    const r = renderComment(ccommentOf(c), FINDING_MAX)
    if (r.cut) {
      truncated++
      log(`volley poster: the finding at ${c.path ?? 'the PR'} ${c.line ?? c.startLine ?? 0} was clipped to fit GitHub's limit`)
    }
    return r.text
  }

  const inline: ReviewPayloadComment[] = []
  const outside: Block[] = []
  const blockingNotInline: Finding[] = []
  for (const c of result.comments) {
    const text = render(c)
    if (!isAnchorable(c, diffLines)) {
      if (isBlocking(ccommentOf(c))) blockingNotInline.push(c)
      const where = whereOf(c)
      if (where.cut) {
        truncated++
        log(`volley poster: a finding's path was clipped to ${SUBJECT_MAX} characters`)
      }
      outside.push({ text: `**${where.text}**\n\n${text}`, blocking: isBlocking(ccommentOf(c)) })
      continue
    }
    inline.push(c.line !== undefined
      ? { path: c.path, line: c.line, side: c.side, body: text }
      : { path: c.path, start_line: c.startLine ?? 0, start_side: c.side, line: c.endLine ?? 0, side: c.side, body: text })
  }
  // Stable: blocking findings first, each group in the result's order.
  outside.sort((a, b) => Number(b.blocking) - Number(a.blocking))

  const summary = safeProse(result.summary.trim() === '' ? `Review: ${event}.` : result.summary.trim(), FINDING_MAX)
  if (summary.cut) {
    truncated++
    log('volley poster: the review summary was clipped to fit GitHub\'s limit')
  }
  let body = outside.length === 0 ? summary.text : `${summary.text}\n\n### ${FINDINGS_OUTSIDE_DIFF}`
  let fitted = 0
  for (const o of outside) {
    if (body.length + 2 + o.text.length > TEXT_MAX - NOTE_ROOM) break
    body += `\n\n${o.text}`
    fitted++
  }
  const chunks = packChunks(outside.slice(fitted))
  const cap = ctx.maxContinuations ?? MAX_CONTINUATIONS
  const continuations = renderContinuations(chunks.slice(0, cap))
  const dropped = chunks.slice(cap).flat()
  const droppedBlocking = dropped.filter((b) => b.blocking).length
  const droppedOther = dropped.length - droppedBlocking
  if (continuations.length > 0) {
    const continued = continuations.reduce((n, c) => n + c.findings, 0)
    body += `\n\n_${continued} more finding(s) outside the diff continue in ${continuations.length} comment(s) below._`
    log(`volley poster: ${continued} finding(s) outside the diff did not fit the review body; continuing them in ${continuations.length} comment(s)`)
  }
  if (dropped.length > 0) {
    body += `\n\n_${dropped.length} further finding(s) (${droppedBlocking} blocking) exceeded the ${cap}-comment cap and were not posted._`
    log(`volley poster: ${dropped.length} finding(s) (${droppedBlocking} blocking) exceeded the ${cap}-comment continuation cap and were dropped`)
  }
  if (ctx.runMarker !== undefined) body += `\n\n${runMarkerLine(ctx.runMarker)}`
  return { payload: { commit_id: ctx.head, event, body, comments: inline }, continuations, truncated, droppedBlocking, droppedOther, blockingNotInline }
}

// ---------------------------------------------------------------------------
// Thread scope
// ---------------------------------------------------------------------------

/** The threads a job may touch, each with the expert that opened it: for a
 *  follow-up, exactly the volley threads it was given (I1); for an author
 *  job, the PR's volley threads. Anything else is refused. */
export interface ThreadScope {
  pr: number
  openedBy: ReadonlyMap<string, string>
}

export function threadScope(pr: number, threads: readonly Pick<ThreadState, 'id' | 'expert'>[]): ThreadScope {
  return { pr, openedBy: new Map(threads.map((t) => [t.id, t.expert])) }
}

export interface Refusal { thread: string; reason: string }

/** Why `thread` is out of scope, or undefined. `owner` demands the thread be that expert's own. */
function outOfScope(scope: ThreadScope, thread: string, owner?: string): string | undefined {
  const opener = scope.openedBy.get(thread)
  if (opener === undefined) return `not a thread this job was given on PR #${scope.pr}`
  if (owner !== undefined && opener !== owner) return `opened by ${opener}, not ${owner}`
  return undefined
}

// ---------------------------------------------------------------------------
// Requests: built once, sent or recorded
// ---------------------------------------------------------------------------

export type ExpertId = { kind: 'expert'; name: string }
export type ReplyAs = ExpertId | { kind: 'author' }
export type CheckAs = ExpertId | { kind: 'gate' }
export type PostAs = ReplyAs | CheckAs

/** The body of `POST /repos/{R}/check-runs`. */
export interface CheckRunPayload {
  name: string
  head_sha: string
  status: CheckStatus
  conclusion?: CheckConclusion
  details_url?: string
  output: { title: string; summary: string }
}

export type ResolveOutcome = { ok: true } | { ok: false; reason: string }

/** The only labels the volley sets: escalation (§5.2) and a shared head (A9). */
export const VOLLEY_LABELS = ['review:escalated', 'review:shared-head'] as const
export type VolleyLabel = (typeof VOLLEY_LABELS)[number]
const VOLLEY_LABEL_SET: ReadonlySet<string> = new Set(VOLLEY_LABELS)

/**
 * The daemon's escalation notice (§5.2: "ping the operator in a summary
 * comment"). Structured, so the body is built here from fixed text and
 * checked fields: an expert on the roster, a router reason, counts, and the
 * operator's login, the one mention it makes.
 */
/** Why an expert escalated: a fixed set, so no model or PR text reaches the notice. */
export const ESCALATION_REASONS = ['token budget', 'round limit', 'review failures', 'author push refused'] as const
export type EscalationReason = (typeof ESCALATION_REASONS)[number]

export interface EscalationNotice {
  expert: string
  reason: EscalationReason
  rounds: number
  budgetUsed: number
  operator: string
}

/** Everything the volley writes to GitHub. Model text never reaches a
 *  `Sink` unescaped: the functions below build every body. */
export interface Sink {
  /** One review by `expert`; returns the review's id. */
  review(pr: number, expert: string, payload: ReviewPayload): Promise<string>
  /** A continuation comment by `expert` on the PR; only one `postReview`
   *  built and registered for this PR and expert. Returns its id. */
  comment(pr: number, expert: string, continuation: Continuation): Promise<string>
  /** Reply on a thread in `scope`; throws, building nothing, otherwise. */
  reply(thread: string, as: ReplyAs, body: string, scope: ThreadScope): Promise<void>
  /** Resolve one of `expert`'s own threads in `scope`. Never throws: a
   *  failure, or a thread out of scope, is returned. */
  resolve(thread: string, expert: string, scope: ThreadScope): Promise<ResolveOutcome>
  check(as: CheckAs, run: CheckRunPayload): Promise<void>
  /** Add or remove one of `VOLLEY_LABELS` on the PR, as the gate App. */
  label(pr: number, label: VolleyLabel, action: 'add' | 'remove'): Promise<void>
  /** The escalation notice on the PR, as the gate App. Returns its id. */
  notice(pr: number, notice: EscalationNotice): Promise<string>
}

const REPLY_MUTATION = `mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } }
}`

const RESOLVE_MUTATION = `mutation($thread: ID!) {
  resolveReviewThread(input: { threadId: $thread }) { thread { id isResolved } }
}`

/** The PR's and the label's node ids, which the label mutations take. A read, as the gate App. */
const LABEL_IDS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $label: String!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) { id } label(name: $label) { id } }
}`

const LABEL_MUTATIONS = {
  add: `mutation($labelable: ID!, $label: ID!) {
  addLabelsToLabelable(input: { labelableId: $labelable, labelIds: [$label] }) { clientMutationId }
}`,
  remove: `mutation($labelable: ID!, $label: ID!) {
  removeLabelsFromLabelable(input: { labelableId: $labelable, labelIds: [$label] }) { clientMutationId }
}`,
} as const

type Op = 'review' | 'comment' | 'reply' | 'resolve' | 'check' | 'label-ids' | 'label' | 'notice'

type PostRequest =
  | { op: 'review' | 'comment' | 'check' | 'notice'; as: PostAs; method: 'POST'; url: string; body: string }
  | { op: 'reply' | 'resolve' | 'label-ids' | 'label'; as: PostAs; query: string; variables: Record<string, unknown> }

/** What goes on the wire: the one rendering both sinks use. */
function wire(req: PostRequest): { method: 'POST'; url: string; body: string } {
  return 'query' in req
    ? { method: 'POST', url: `${GITHUB_API}/graphql`, body: graphqlBody(req.query, req.variables) }
    : { method: req.method, url: req.url, body: req.body }
}

function prNumber(pr: number): number {
  if (!Number.isSafeInteger(pr) || pr <= 0) throw new VolleyGitHubError(`not a PR number: ${pr}`)
  return pr
}

function nonEmpty(what: string, v: string): string {
  if (v.trim() === '') throw new VolleyGitHubError(`${what} is empty`)
  return v
}

const reviewRequest = (pr: number, expert: string, payload: ReviewPayload): PostRequest => ({
  op: 'review', as: { kind: 'expert', name: expert },
  method: 'POST', url: `${GITHUB_API}/repos/${REPO}/pulls/${prNumber(pr)}/reviews`, body: JSON.stringify(payload),
})

const commentRequest = (pr: number, expert: string, body: string): PostRequest => ({
  op: 'comment', as: { kind: 'expert', name: expert },
  method: 'POST', url: `${GITHUB_API}/repos/${REPO}/issues/${prNumber(pr)}/comments`, body: JSON.stringify({ body }),
})

const replyRequest = (thread: string, as: ReplyAs, body: string): PostRequest => ({
  op: 'reply', as, query: REPLY_MUTATION, variables: { thread: nonEmpty('thread id', thread), body: nonEmpty('reply', body) },
})

const resolveRequest = (thread: string, expert: string): PostRequest => ({
  op: 'resolve', as: { kind: 'expert', name: expert }, query: RESOLVE_MUTATION, variables: { thread: nonEmpty('thread id', thread) },
})

const checkRequest = (as: CheckAs, run: CheckRunPayload): PostRequest => ({
  op: 'check', as, method: 'POST', url: `${GITHUB_API}/repos/${REPO}/check-runs`, body: JSON.stringify(run),
})

function assertVolleyLabel(label: string): asserts label is VolleyLabel {
  if (!VOLLEY_LABEL_SET.has(label)) throw new VolleyGitHubError(`the volley sets only ${VOLLEY_LABELS.join(', ')}, not ${JSON.stringify(label)}`)
}

const repoVars = (): { owner: string; name: string } => {
  const [owner = '', name = ''] = REPO.split('/')
  return { owner, name }
}

const labelIdsRequest = (pr: number, label: VolleyLabel): PostRequest => ({
  op: 'label-ids', as: { kind: 'gate' }, query: LABEL_IDS_QUERY, variables: { ...repoVars(), pr: prNumber(pr), label },
})

const labelRequest = (action: 'add' | 'remove', labelable: string, label: string): PostRequest => ({
  op: 'label', as: { kind: 'gate' }, query: LABEL_MUTATIONS[action],
  variables: { labelable: nonEmpty('PR node id', labelable), label: nonEmpty('label node id', label) },
})

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

/** The escalation notice's body: fixed text around checked fields. */
export function escalationBody(n: EscalationNotice): string {
  if (!GITHUB_LOGIN.test(n.operator)) throw new VolleyGitHubError(`not a GitHub login: ${JSON.stringify(n.operator.slice(0, 64))}`)
  if (!(ESCALATION_REASONS as readonly string[]).includes(n.reason)) throw new VolleyGitHubError(`not an escalation reason: ${JSON.stringify(n.reason)}`)
  if (!Number.isSafeInteger(n.rounds) || n.rounds < 0 || !Number.isFinite(n.budgetUsed) || n.budgetUsed < 0) {
    throw new VolleyGitHubError('an escalation notice needs non-negative counts')
  }
  return [
    `**Review volley: \`${n.expert}\` escalated (${n.reason}).**`,
    '',
    `@${n.operator}: the volley stopped running \`${n.expert}\` on this PR after ${n.rounds} round(s), with ${Math.round(n.budgetUsed)} tokens (uncached-equivalent) spent on the PR.`,
    `Its gate stays failing until you reset it: comment \`/review ${n.expert}\` or add the \`review:${n.expert}\` label.`,
  ].join('\n')
}

const noticeRequest = (pr: number, body: string): PostRequest => ({
  op: 'notice', as: { kind: 'gate' }, method: 'POST', url: `${GITHUB_API}/repos/${REPO}/issues/${prNumber(pr)}/comments`, body: JSON.stringify({ body }),
})

/** The shadow gate, then the cut-over gate: `fleet/review/recorded`, the
 *  App-pinned context (spec A10, `ci.ts`'s `REVIEW_RECORDED_JOB`). */
export const GATE_NAMES = ['fleet/review-next', 'fleet/review/recorded'] as const
export type GateName = (typeof GATE_NAMES)[number]

const GATE_NAME_SET: ReadonlySet<string> = new Set(GATE_NAMES)
const isGateName = (n: string): n is GateName => GATE_NAME_SET.has(n)

export const expertCheckName = (expert: string): string => `review/${expert}`

/** An expert App posts its own `review/<expert>` only; the gate App a gate name only. */
function assertCheckIdentity(as: CheckAs, run: CheckRunPayload): void {
  const allowed = as.kind === 'gate' ? isGateName(run.name) : run.name === expertCheckName(as.name)
  if (!allowed) {
    throw new VolleyGitHubError(`${as.kind === 'gate' ? 'the gate App' : `expert ${as.name}`} may not post the check ${JSON.stringify(run.name)}`)
  }
  assertSha('a check run head_sha', run.head_sha)
  if (run.status === 'completed' && run.conclusion === undefined) throw new VolleyGitHubError(`check ${run.name}: completed with no conclusion`)
}

/** A transport answers each request with the JSON GitHub returns (the
 *  GraphQL `data` for a mutation). */
type Transport = (req: PostRequest) => Promise<unknown>

function field(v: unknown, ...path: string[]): unknown {
  let cur = v
  for (const k of path) cur = typeof cur === 'object' && cur !== null ? (cur as Record<string, unknown>)[k] : undefined
  return cur
}

function idOf(v: unknown, what: string): string {
  const id = field(v, 'id')
  if (typeof id !== 'number' && typeof id !== 'string') throw new VolleyGitHubError(`${what} came back with no id`)
  return String(id)
}

/** Every continuation `postReview` built, with the PR and expert it belongs to. */
const issued = new WeakMap<Continuation, { pr: number; expert: string }>()

/**
 * The `Sink` calls over a transport: the same identity checks, the same
 * requests and the same response checks for the real sink and the dry run.
 * Every check runs before its request is built.
 */
function sinkOver(transport: Transport, roster: readonly Pick<Expert, 'name'>[], secrets: () => readonly string[]): Sink {
  // The pre-send hook every write passes: no credential leaves in a body.
  const send: Transport = (req) => {
    const leak = credentialLeak(wire(req).body, secrets())
    if (leak !== undefined) throw new VolleyGitHubError(`refusing to post the ${req.op} as ${req.as.kind === 'expert' ? req.as.name : req.as.kind}: ${leak}`)
    return transport(req)
  }
  const assertKnown = (as: PostAs): void => {
    if (as.kind === 'expert' && !roster.some((e) => e.name === as.name)) throw new VolleyGitHubError(`expert ${as.name} is not on the roster`)
  }
  const expert = (name: string): ExpertId => ({ kind: 'expert', name })
  return {
    async review(pr, name, payload) {
      assertKnown(expert(name))
      return idOf(await send(reviewRequest(pr, name, payload)), `PR #${pr}: the review by ${name}`)
    },
    async comment(pr, name, continuation) {
      assertKnown(expert(name))
      // An expert's PR comment is only ever a continuation `postReview`
      // packed for this PR and expert: never free text, so never a
      // `/review x` command line, and never another PR's findings.
      const owner = issued.get(continuation)
      if (owner === undefined || owner.pr !== pr || owner.expert !== name) {
        throw new VolleyGitHubError(`expert ${name} may post only a continuation postReview built for PR #${pr} as a PR comment`)
      }
      return idOf(await send(commentRequest(pr, name, continuation.body)), `PR #${pr}: the comment by ${name}`)
    },
    async reply(thread, as, body, scope) {
      assertKnown(as)
      const refused = outOfScope(scope, thread)
      if (refused !== undefined) throw new VolleyGitHubError(`thread ${thread}: ${refused}`)
      const data = await send(replyRequest(thread, as, body))
      if (field(data, 'addPullRequestReviewThreadReply', 'comment', 'id') === undefined) {
        throw new VolleyGitHubError(`thread ${thread}: the reply came back with no comment`)
      }
    },
    async resolve(thread, name, scope) {
      try {
        assertKnown(expert(name))
        const refused = outOfScope(scope, thread, name)
        if (refused !== undefined) return { ok: false, reason: `thread ${thread}: ${refused}` }
        const data = await send(resolveRequest(thread, name))
        return field(data, 'resolveReviewThread', 'thread', 'isResolved') === true
          ? { ok: true }
          : { ok: false, reason: `thread ${thread}: GitHub did not report it resolved` }
      } catch (e) {
        return { ok: false, reason: describeFailure(e) }
      }
    },
    async check(as, run) {
      assertKnown(as)
      assertCheckIdentity(as, run)
      if (run.output.title.length > CHECK_TITLE_MAX || run.output.summary.length > TEXT_MAX) {
        throw new VolleyGitHubError(`check ${run.name}: its output is over GitHub's limits; bound it (checkOutput) first`)
      }
      idOf(await send(checkRequest(as, run)), `check ${run.name}: the check run`)
    },
    async label(pr, label, action) {
      assertVolleyLabel(label)
      if (action !== 'add' && action !== 'remove') throw new VolleyGitHubError(`label: not an action: ${JSON.stringify(action)}`)
      const ids = await send(labelIdsRequest(pr, label))
      const labelable = field(ids, 'repository', 'pullRequest', 'id')
      const labelId = field(ids, 'repository', 'label', 'id')
      if (typeof labelable !== 'string') throw new VolleyGitHubError(`PR #${pr}: no such pull request`)
      if (typeof labelId !== 'string') throw new VolleyGitHubError(`the repository has no label ${label}; create it first`)
      await send(labelRequest(action, labelable, labelId))
    },
    async notice(pr, n) {
      assertKnown(expert(n.expert))
      return idOf(await send(noticeRequest(pr, escalationBody(n))), `PR #${pr}: the escalation notice`)
    },
  }
}

// ---------------------------------------------------------------------------
// The sinks
// ---------------------------------------------------------------------------

/**
 * The dry run: each call writes one JSON file, `<n>-<op>.json`, holding the
 * identity and exactly the method, URL and body `githubSink` would send. It
 * refuses what `githubSink` refuses (the same roster) and answers like
 * GitHub, so the calls behave as they would live.
 */
export function fileSink(dir: string, roster: readonly Pick<Expert, 'name'>[], secrets: () => readonly string[] = loginSecrets): Sink {
  mkdirSync(dir, { recursive: true })
  let n = 0
  const answer: Record<Op, (req: PostRequest, id: number) => unknown> = {
    review: (_r, id) => ({ id }),
    comment: (_r, id) => ({ id }),
    check: (_r, id) => ({ id }),
    reply: (_r, id) => ({ addPullRequestReviewThreadReply: { comment: { id: `dry-run-${id}` } } }),
    resolve: (r) => ({ resolveReviewThread: { thread: { id: 'query' in r ? r.variables['thread'] : null, isResolved: true } } }),
    'label-ids': (r) => ({ repository: { pullRequest: { id: `dry-run-pr-${String('query' in r ? r.variables['pr'] : '')}` }, label: { id: 'dry-run-label' } } }),
    label: () => ({ clientMutationId: null }),
    notice: (_r, id) => ({ id }),
  }
  return sinkOver(async (req) => {
    n += 1
    const file = join(dir, `${String(n).padStart(4, '0')}-${req.op}.json`)
    writeFileSync(file, `${JSON.stringify({ as: req.as, ...wire(req) }, null, 2)}\n`, { flag: 'wx' })
    return answer[req.op](req, n)
  }, roster, secrets)
}

export interface GithubSinkDeps {
  /** The roster: an expert identity resolves to its App here. */
  experts: readonly Pick<Expert, 'name' | 'appIdEnv' | 'keyFile'>[]
  /** The author identity's token (spec §7); `authorTokenFrom` by default. */
  authorToken?: () => Promise<string>
  /** The gate App's installation token: `github-app.ts`'s mint by default,
   *  once per gate post, never kept. */
  gateToken?: () => Promise<string>
  env?: Record<string, string | undefined>
  http?: VolleyHttp
  now?: () => number
  /** The expert App token exchange (`expertToken`'s `mint`). */
  mint?: ExpertTokenOptions['mint']
  /** Live secret values no body may contain (default: the volley's login tokens, `loginSecrets`). */
  secrets?: () => readonly string[]
}

/** The real sink: each write as its own identity, with a rate gate per identity. */
export function githubSink(deps: GithubSinkDeps): Sink {
  const rates = new Map<string, RateGate>()
  const rateFor = (key: string): RateGate => {
    const r = rates.get(key) ?? new RateGate()
    rates.set(key, r)
    return r
  }
  const gateToken = deps.gateToken ?? (() => mintInstallationToken(deps.env === undefined ? {} : { env: deps.env }))
  const tokenFor = async (as: PostAs): Promise<string> => {
    if (as.kind === 'author') return deps.authorToken === undefined ? authorTokenFrom() : deps.authorToken()
    if (as.kind === 'gate') return gateToken()
    const expert = deps.experts.find((e) => e.name === as.name)
    if (expert === undefined) throw new VolleyGitHubError(`expert ${as.name} is not on the roster`)
    return expertToken(expert, {
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.mint === undefined ? {} : { mint: deps.mint }),
    })
  }
  return sinkOver(async (req) => {
    const token = await tokenFor(req.as)
    const opts = {
      rate: rateFor(req.as.kind === 'expert' ? `expert:${req.as.name}` : req.as.kind),
      ...(deps.http === undefined ? {} : { http: deps.http }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    }
    return 'query' in req ? graphql(req.query, req.variables, token, opts) : restPost(req.url, req.body, token, opts)
  }, deps.experts, deps.secrets ?? loginSecrets)
}

// ---------------------------------------------------------------------------
// What the daemon calls
// ---------------------------------------------------------------------------

export interface ReviewPost {
  pr: number
  expert: string
  /** The head the job judged. */
  head: string
  result: ReviewResult
  diffLines: DiffLines
  openFromExpert: number
  /** From config; `MAX_CONTINUATIONS` by default. */
  maxContinuations?: number
  /** `ReviewPayloadContext.runMarker`. */
  runMarker?: string
}

export interface ReviewPosted {
  reviewId: string
  event: ReviewState
  /** Texts clipped to fit GitHub's limits, plus non-blocking findings
   *  dropped past the continuation cap (each logged). */
  truncated: number
  /** Blocking findings that reached no GitHub text: past the continuation
   *  cap, or in a continuation whose post failed after the review posted. */
  droppedBlocking: number
  /** The continuations that failed, in order: the daemon may retry each
   *  with `sink.comment` (they stay registered for this PR and expert). */
  unposted: Continuation[]
  /** `ReviewPlan.blockingNotInline`: the daemon records a PR-level block for each. */
  blockingNotInline: ReviewResult['comments']
}

/**
 * Post one expert review, then its continuation comments. The review is
 * the opinion: once it is posted this never throws, so a retry cannot post
 * a second review; a continuation that fails is reported in `unposted`, and
 * its blocking findings in `droppedBlocking`.
 */
export async function postReview(input: ReviewPost, sink: Sink, log: Log = defaultLog): Promise<ReviewPosted> {
  const prefix = (line: string): void => log(`PR #${input.pr} ${input.expert}: ${line}`)
  const plan = buildReviewPayload(input.result, input.diffLines, {
    head: input.head, openFromExpert: input.openFromExpert, log: prefix,
    ...(input.maxContinuations === undefined ? {} : { maxContinuations: input.maxContinuations }),
    ...(input.runMarker === undefined ? {} : { runMarker: input.runMarker }),
  })
  for (const c of plan.continuations) issued.set(c, { pr: input.pr, expert: input.expert })
  const reviewId = await sink.review(input.pr, input.expert, plan.payload)
  let droppedBlocking = plan.droppedBlocking
  const unposted: Continuation[] = []
  for (const c of plan.continuations) {
    try {
      await sink.comment(input.pr, input.expert, c)
    } catch (e) {
      droppedBlocking += c.blocking
      unposted.push(c)
      prefix(`volley poster: a continuation comment failed (${c.blocking} blocking finding(s) in it): ${describeFailure(e)}`)
    }
  }
  return { reviewId, event: plan.payload.event, truncated: plan.truncated + plan.droppedOther, droppedBlocking, unposted, blockingNotInline: plan.blockingNotInline }
}

/** A reply's text: its first line is the subject, the rest the discussion. */
function replyText(label: CComment['label'], decorations: Decoration[], text: string, fallbackSubject?: string): Clipped {
  const [first = '', ...rest] = text.replace(/\r\n/g, '\n').trim().split('\n')
  const subject = first.trim() !== '' ? first.trim() : fallbackSubject
  if (subject === undefined) throw new VolleyGitHubError('a reply has no text')
  return renderComment({ label, decorations, subject, body: rest.join('\n').replace(/^\n+/, '') }, TEXT_MAX - SUBJECT_MAX - 200)
}

function textOrThrow(thread: string, build: () => Clipped): Clipped {
  try {
    return build()
  } catch (e) {
    throw new VolleyGitHubError(`thread ${thread}: ${describeFailure(e)}`)
  }
}

export type ScopedResult<T> = ({ ok: true } & T) | { ok: false; refused: Refusal[] }

/** Post built replies; each clip is logged and counted. */
async function postReplies(replies: readonly { thread: string; text: Clipped }[], as: ReplyAs, sink: Sink, scope: ThreadScope, log: Log): Promise<number> {
  let truncated = 0
  for (const r of replies) {
    if (r.text.cut) {
      truncated++
      log(`volley poster: the reply on thread ${r.thread} was clipped to fit GitHub's limit`)
    }
    await sink.reply(r.thread, as, r.text.text, scope)
  }
  return truncated
}

/**
 * An expert's follow-up. Every thread must be in `scope` (this PR's volley
 * threads), and a downgrade or resolve must be on one of the expert's own
 * threads; anything else refuses the whole follow-up before any request is
 * built. Replies and downgrades are posted as the expert; a downgrade is a
 * reply decorated `non-blocking`, which is how the poller recognises it. A
 * resolve posts its text (if any) as a reply, and the thread is returned in
 * `resolve`, unresolved: the daemon records the attempt, calls
 * `sink.resolve`, and confirms. Every text is built before anything is
 * posted, so a malformed item (a reply with no text) throws and posts nothing.
 */
export async function postFollowup(
  expert: string, items: FollowupResult, sink: Sink, scope: ThreadScope, log: Log = defaultLog,
): Promise<ScopedResult<{ resolve: string[]; truncated: number }>> {
  const refused: Refusal[] = []
  for (const it of items) {
    const reason = outOfScope(scope, it.thread, it.action === 'reply' ? undefined : expert)
    if (reason !== undefined) refused.push({ thread: it.thread, reason })
  }
  if (refused.length > 0) return { ok: false, refused }

  const replies: { thread: string; text: Clipped }[] = []
  const resolve: string[] = []
  for (const it of items) {
    if (it.action === 'downgrade') {
      replies.push({ thread: it.thread, text: textOrThrow(it.thread, () => replyText(it.label, ['non-blocking'], it.body, 'downgraded to non-blocking')) })
    } else if (it.action === 'reply') {
      replies.push({ thread: it.thread, text: textOrThrow(it.thread, () => replyText(it.label, [], it.body)) })
    } else {
      if (it.body.trim() !== '') replies.push({ thread: it.thread, text: textOrThrow(it.thread, () => replyText(it.label, [], it.body)) })
      resolve.push(it.thread)
    }
  }
  const truncated = await postReplies(replies, { kind: 'expert', name: expert }, sink, scope, log)
  return { ok: true, resolve, truncated }
}

/**
 * The author's replies, as the author identity, on threads in `scope` only
 * (refused as a whole before any request is built otherwise). The ref goes
 * in the subject: `resolved:` names the FULL 40-character fix sha (R10),
 * never an abbreviation; `deferred:` names its `#issue`. All are built
 * before any is posted.
 */
export async function postAuthorReplies(
  replies: AuthorResult['replies'], sink: Sink, scope: ThreadScope, log: Log = defaultLog,
): Promise<ScopedResult<{ truncated: number }>> {
  const refused: Refusal[] = []
  for (const r of replies) {
    const reason = outOfScope(scope, r.thread)
    if (reason !== undefined) refused.push({ thread: r.thread, reason })
  }
  if (refused.length > 0) return { ok: false, refused }

  const built = replies.map((r) => ({
    thread: r.thread,
    text: textOrThrow(r.thread, () => {
      if (r.label === 'resolved' || r.label === 'deferred') {
        if (r.label === 'resolved' && (r.ref === undefined || !SHA40.test(r.ref))) {
          throw new VolleyGitHubError(`resolved: needs the full 40-hex fix sha, got ${JSON.stringify(r.ref)}`)
        }
        if (r.ref === undefined) throw new VolleyGitHubError('deferred: needs an #issue')
        const subject = r.label === 'resolved' ? `fixed in ${r.ref}` : `follow-up filed as ${r.ref}`
        const body = safeProse(r.body.trim(), TEXT_MAX - SUBJECT_MAX - 200)
        return { text: formatComment({ label: r.label, decorations: [], subject, body: body.text, ref: r.ref }), cut: body.cut }
      }
      return replyText(r.label, [], r.body)
    }),
  }))
  const truncated = await postReplies(built, { kind: 'author' }, sink, scope, log)
  return { ok: true, truncated }
}

/** `review/<expert>` conclusions (spec §5.1). A failed job is neutral with its reason (Review Focus 5). */
export const EXPERT_CONCLUSIONS = {
  approved: 'success',
  changes: 'action_required',
  escalated: 'neutral',
  failed: 'neutral',
} as const satisfies Record<string, CheckConclusion>

export type ExpertCheckState = 'queued' | 'in_progress' | keyof typeof EXPERT_CONCLUSIONS

export interface ExpertCheck {
  sha: string
  expert: string
  state: ExpertCheckState
  title: string
  summary?: string
  /** The PR's URL: `action_required` needs a `details_url`. */
  prUrl: string
}

function assertPrUrl(url: string): void {
  if (!url.startsWith(`https://github.com/${REPO}/pull/`) || !/\/pull\/\d+$/.test(url)) {
    throw new VolleyGitHubError(`not this repository's PR URL: ${JSON.stringify(url.slice(0, 200))}`)
  }
}

/** A check's title and summary within GitHub's limits; each clip logged and counted. */
export function checkOutput(name: string, title: string, summary: string, log: Log = defaultLog): { output: CheckRunPayload['output']; truncated: number } {
  const t = clip(title, CHECK_TITLE_MAX, '…')
  const s = clip(summary, TEXT_MAX, '\n\n… (truncated)')
  if (t.cut) log(`volley poster: check ${name}: its title was clipped to ${CHECK_TITLE_MAX} characters`)
  if (s.cut) log(`volley poster: check ${name}: its summary was clipped to ${TEXT_MAX} characters`)
  return { output: { title: t.text, summary: s.text }, truncated: Number(t.cut) + Number(s.cut) }
}

/** Set an expert's `review/<expert>` check, as that expert's App. */
export async function setExpertCheck(c: ExpertCheck, sink: Sink, log: Log = defaultLog): Promise<{ truncated: number }> {
  assertPrUrl(c.prUrl)
  const { output, truncated } = checkOutput(expertCheckName(c.expert), c.title, c.summary ?? c.title, log)
  const base = { name: expertCheckName(c.expert), head_sha: c.sha }
  const run: CheckRunPayload = c.state === 'queued' || c.state === 'in_progress'
    ? { ...base, status: c.state, details_url: c.prUrl, output }
    : { ...base, status: 'completed', conclusion: EXPERT_CONCLUSIONS[c.state], details_url: c.prUrl, output }
  await sink.check({ kind: 'expert', name: c.expert }, run)
  return { truncated }
}

export interface GateOptions {
  /** From config: `fleet/review-next` in shadow, `fleet/review/recorded` after cut-over. */
  name: GateName
  /** The PR's URL, when there is one PR (not on a merge-group sha). */
  detailsUrl?: string
}

/** Post the gate verdict on `sha` (a PR head or a merge-group sha), as the gate App. */
export async function postGate(sha: string, verdict: GateVerdict, sink: Sink, opts: GateOptions, log: Log = defaultLog): Promise<{ truncated: number }> {
  if (!isGateName(opts.name)) throw new VolleyGitHubError(`not a gate name: ${JSON.stringify(opts.name)}`)
  if (opts.detailsUrl !== undefined) assertPrUrl(opts.detailsUrl)
  const { output, truncated } = checkOutput(opts.name, verdict.title, verdict.summary, log)
  await sink.check({ kind: 'gate' }, {
    name: opts.name, head_sha: sha, status: 'completed', conclusion: verdict.pass ? 'success' : 'failure',
    ...(opts.detailsUrl === undefined ? {} : { details_url: opts.detailsUrl }),
    output,
  })
  return { truncated }
}
