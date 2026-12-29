import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { TRUST_ANCHOR_APPROVERS } from './config.js'
import { commitSha, describeGhFailure, gh, normalizePrReference, REPO } from './gh.js'
import { ghLoginResolver, type LoginResolver } from './identity.js'
import { reviewClasses, type ReviewClass } from './review-classes.js'
import { FINDINGS_HEADING, parseFindings, type ReviewFinding } from './review-findings.js'
import { scrubSecrets } from './scrub-secrets.js'

const execFileAsync = promisify(execFile)

/**
 * The advisory review's output (#4171): every review pass ends in ONE submitted
 * GitHub review with a status — never a comment detached from a review, and
 * never a `fleet/*` status check.
 *
 * It is submitted as the code-owner reviewer identity (the trusted approver,
 * `TRUST_ANCHOR_APPROVERS`), not the PR's author: GitHub does not let an author
 * approve or request changes on their own PR, and the fleet bot authors every
 * fleet PR. No new account exists for it.
 *
 * THIS FILE IS THE ONE SUBMISSION SITE. The rail in tests/orchestrator/
 * guards.test.ts admits exactly one review POST, exactly one APPROVE literal
 * (in `reviewEventFor`) and one set of posted bytes (`reviewRequest`), whose
 * event is `reviewEventFor`'s result and nothing else, and refuses every other review site in `orchestrator/`,
 * `scripts/` and `.github/`. Keep it that way: add no second site here.
 */

export type ReviewVerdict = 'PASS' | 'FAIL' | 'UNREADABLE'

/**
 * The verdict-to-event table, and the ONLY place an event is decided:
 *  - PASS → APPROVE, except in a crypto, security or supply-chain class, where
 *    the release-engineering gate review does the approving and a PASS is a
 *    comment-only review;
 *  - FAIL → REQUEST_CHANGES;
 *  - UNREADABLE → COMMENT (no independent review happened, and it says so).
 * `holds` are the reasons a PASS may not approve: a review class or a `Hold`.
 * `selfAuthored` is GitHub's own rule: the reviewer identity cannot approve or request
 * changes on a PR it authored, so such a review is comment-only.
 */
export function reviewEventFor(
  verdict: ReviewVerdict,
  holds: readonly string[],
  selfAuthored = false,
) {
  if (selfAuthored) return 'COMMENT'
  switch (verdict) {
    case 'PASS': return holds.length === 0 ? 'APPROVE' : 'COMMENT'
    case 'FAIL': return 'REQUEST_CHANGES'
    case 'UNREADABLE': return 'COMMENT'
  }
}

export interface ReviewInlineComment {
  path: string
  line: number
  side: 'RIGHT'
  body: string
}

/** Why a PASS outside every review class still may not approve, and what the
 *  review says about it. */
const HOLD_NOTES = {
  'gate-rejected': 'the code owner\'s own review requests changes on this PR, and this advisory loop, which submits as the same account, does not clear it. That review\'s author approves or dismisses it.',
  'already-rejected': 'a review already requested changes on this commit, or on one with the same content, and a second reading does not clear that. Push a fix, or have the reviewer dismiss it.',
  'commit-mismatch': 'the diff the reviewer read, the tree it was given and the commit that was verified are not all the same commit.',
  'partial-diff': 'GitHub did not return the whole change, so the reviewer may not have read every changed file.',
  'base-moved': 'the PR now targets a different branch than the one its diff was read against.',
  'head-moved': 'the PR was pushed to after this review read it, so it does not approve the new head.',
  'unshown-findings': 'the reviewer\'s findings were not readable in the numbered format, or include a question it needed answered, so this review does not sign off on what it cannot show.',
} as const
export type Hold = keyof typeof HOLD_NOTES

/**
 * One composed review. It carries what the event is decided FROM, never an
 * event: `reviewRequest` decides that as it writes the bytes.
 */
export interface ReviewPayload {
  /** The commit the reviewer read. A later push never inherits this review. */
  commit_id: string
  verdict: ReviewVerdict
  holds: readonly (ReviewClass | Hold)[]
  selfAuthored: boolean
  body: string
  comments: readonly ReviewInlineComment[]
}

/**
 * The request body GitHub receives, and the only bytes this file ever posts.
 * The event is decided here, in the same expression that serialises it, so no
 * field of the PR, the engine's output or the composed review can supply one.
 * The body is cut to GitHub's limit here too, after everything is scrubbed.
 */
export function reviewRequest(review: ReviewPayload): string {
  const event = reviewEventFor(review.verdict, review.holds, review.selfAuthored)
  return JSON.stringify({ commit_id: review.commit_id, event, body: truncateBody(review.body), comments: review.comments })
}

/** What the loop hands over for one review pass. */
export interface PostReviewInput {
  pr: string
  /** The commit whose own diff the reviewer read (`PrChange.commit`). */
  headSha: string
  /** The commit the mechanical gates judged (`VerifyReport.verifiedCommit`). */
  verifiedSha: string | undefined
  /** The commit whose tree the reviewer was given (`SecondOpinionResult.reviewedCommit`). */
  treeSha: string | undefined
  /** Whether `diff` is the whole change (`PrChange.complete`). */
  diffComplete: boolean
  verdict: ReviewVerdict
  /** The reviewer's text, or the reason there was none for UNREADABLE. */
  text: string
  /** The base branch `diff` was read against (`PrChange.base`). */
  baseRef: string
  /** The PR diff the reviewer read; inline comments anchor against it. */
  diff: string
  /** The files changed at `headSha`, GitHub's list and the local one together;
   *  the review classes come from these. */
  changedFiles: readonly string[]
}

/** GitHub caps a review body at 65,536 characters; stay under it. */
const REVIEW_BODY_LIMIT = 60_000
/** Opens every body this loop submits. The loop shares its account with the gate
 *  reviewer, so this is what tells their reviews apart. */
const ADVISORY_MARKER = '<!-- fleet-advisory-review'
/** Findings beyond this many stay in the body only. */
const MAX_INLINE_COMMENTS = 50

/**
 * The (path, new-side line) pairs a unified diff can anchor a review comment
 * to: every added or context line inside a hunk, on the RIGHT side. GitHub
 * refuses the WHOLE review when one inline comment names a line outside the
 * diff, so a finding anchored elsewhere stays in the body.
 */
export function diffAnchors(diff: string): Set<string> {
  const anchors = new Set<string>()
  let path: string | undefined
  let newLine = 0
  let inHunk = false
  // A renamed file's anchors can be refused (422) even under its new path; its
  // findings stay in the body, which always lands.
  let renamed = false
  for (const line of diff.split('\n')) {
    const file = /^\+\+\+ b\/(.+)$/.exec(line)
    if (file !== null) {
      path = renamed ? undefined : file[1]
      inHunk = false
      continue
    }
    if (line.startsWith('diff --git ')) {
      path = undefined
      inHunk = false
      renamed = false
      continue
    }
    if (/^(?:rename (?:from|to) |similarity index |dissimilarity index )/.test(line)) {
      renamed = true
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk !== null) {
      newLine = Number(hunk[1])
      inHunk = true
      continue
    }
    if (!inHunk || path === undefined) continue
    if (line.startsWith('+') || line.startsWith(' ')) {
      anchors.add(`${path}:${newLine}`)
      newLine += 1
    } else if (!line.startsWith('-')) {
      inHunk = false
    }
  }
  return anchors
}

/** Every reviewer-written field is scrubbed before it is composed, and before
 *  anything is cut to length: a secret shortened at a cut no longer looks like
 *  one. Field by field, so a redaction can never swallow the finding after it. */
function scrubFinding(f: ReviewFinding): ReviewFinding {
  const s = (t: string): string => scrubSecrets(t)
  // A path that carries a secret cannot be an anchor; its finding stays in the body.
  const path = f.path !== undefined && s(f.path) === f.path ? f.path : undefined
  return { ...f, subject: s(f.subject), where: s(f.where), path, problem: s(f.problem), fix: s(f.fix), decorations: f.decorations.map(s) }
}

const findingTitle = (f: ReviewFinding): string => `F${f.n} ${f.label} (${f.decorations.join(', ')}): ${f.subject}`

function renderFinding(f: ReviewFinding, placement: string): string {
  return [
    findingTitle(f),
    `- path: ${f.where || '(no line named)'}${placement}`,
    `- problem: ${f.problem}`,
    `- fix: ${f.fix}`,
  ].join('\n')
}

function truncateBody(body: string): string {
  if (body.length <= REVIEW_BODY_LIMIT) return body
  return `${body.slice(0, REVIEW_BODY_LIMIT)}\n\n… (truncated: GitHub caps a review body at 65,536 characters)`
}

/** The notice an UNREADABLE review carries: no independent review happened. */
function unavailableBody(reason: string): string {
  const why = reason.trim().length > 0 ? reason.trim() : 'no reason was recorded'
  return [
    '**No independent review happened for this head.**',
    '',
    'Every PR the fleet opens is meant to get a review from a different engine than the one that wrote ' +
      'the diff. That review could not be completed:',
    '',
    ...why.split('\n').map((l) => `> ${l}`),
    '',
    'This is a comment-only review. Nobody has reviewed this commit independently yet; if you are ' +
      'reviewing it, you are the only review it has had.',
  ].join('\n')
}

export interface ReviewFacts {
  /** The reviewer identity authored the PR. */
  selfAuthored?: boolean
  /** The PR's head is no longer the reviewed commit. */
  headMoved?: boolean
  /** The PR's base is no longer the branch the diff was read against. */
  baseMoved?: boolean
  /** A review already requested changes on the reviewed commit, or its content. */
  alreadyRejected?: boolean
  /** The reviewer identity's latest review not written by this loop requests changes. */
  gateRejected?: boolean
}

/**
 * Compose the review. Pure: the same input always yields the same payload.
 *
 * The summary and every numbered finding go in the body. A finding that names
 * a file and a line the diff changes also goes in as an inline comment on this
 * same review; one that cannot be placed on a diff line says so and stays in
 * the body alone. Nothing is posted anywhere else.
 */
export function buildReviewPayload(
  input: PostReviewInput,
  classes: readonly ReviewClass[],
  facts: ReviewFacts = {},
): ReviewPayload {
  const text = scrubSecrets(input.text)
  const findings = input.verdict === 'UNREADABLE' ? undefined : parseFindings(input.text)?.map(scrubFinding)
  // A PASS approves only what it can show: its findings must be readable, and a
  // `question` (also what a chunk that passed without a readable list is merged
  // into) is one the reviewer needed answered before signing off.
  const unshown = input.verdict === 'PASS' && (findings === undefined || findings.some((f) => f.label === 'question'))
  const checks: [Hold, boolean][] = [
    ['gate-rejected', facts.gateRejected === true],
    ['already-rejected', facts.alreadyRejected === true],
    ['commit-mismatch', input.verifiedSha !== input.headSha || input.treeSha !== input.headSha],
    ['partial-diff', !input.diffComplete],
    ['base-moved', facts.baseMoved === true],
    ['head-moved', facts.headMoved === true],
    ['unshown-findings', unshown],
  ]
  const held = checks.filter(([, on]) => on).map(([hold]) => hold)
  const decided = {
    commit_id: input.headSha,
    verdict: input.verdict,
    holds: [...classes, ...held],
    selfAuthored: facts.selfAuthored === true,
  }
  const head = `${ADVISORY_MARKER} head=${input.headSha} -->`
  const classNote = classes.length === 0 ? 'none' : classes.join(', ')

  if (input.verdict === 'UNREADABLE') {
    return { ...decided, body: [head, unavailableBody(text)].join('\n'), comments: [] }
  }

  const anchors = diffAnchors(input.diff)
  const comments: ReviewInlineComment[] = []
  const blocks: string[] = []
  for (const f of findings ?? []) {
    const anchored = f.path !== undefined && f.line !== undefined && anchors.has(`${f.path}:${f.line}`)
    const inline = anchored && comments.length < MAX_INLINE_COMMENTS
    blocks.push(renderFinding(f, inline
      ? ' (also inline on this review)'
      : f.path !== undefined && !anchored ? ' — not a line this diff changes, so it stays in the body' : ''))
    if (inline && f.path !== undefined && f.line !== undefined) {
      comments.push({ path: f.path, line: f.line, side: 'RIGHT', body: `${findingTitle(f)}\n\n${f.problem}\n\nFix: ${f.fix}` })
    }
  }

  const blocking = (findings ?? []).filter((f) => f.blocking).length
  const verdictLine = input.verdict === 'FAIL'
    ? `**Changes requested** — ${blocking > 0 ? `${blocking} blocking finding${blocking === 1 ? '' : 's'}` : 'the reviewer rejected the diff'}. Fix them, push, and the next pass reviews the new head.`
    : classes.length > 0
      ? `**No blocking findings, comment only** — this change is in review class ${classNote}, so the release-engineering gate review approves it, not this advisory loop.`
      : held[0] !== undefined
        ? `**No blocking findings, comment only** — ${HOLD_NOTES[held[0]]}`
        : decided.selfAuthored
          ? '**No blocking findings, comment only** — GitHub does not let the reviewer identity approve its own PR.'
          : '**Approved** — no blocking findings.'

  const body = [
    head,
    verdictLine,
    '',
    `Reviewed commit: \`${input.headSha}\` · review classes: ${classNote}`,
    'Conventional Comments: any `(blocking)` finding requests changes.',
    '',
    FINDINGS_HEADING,
    '',
    ...(findings === undefined
      ? ['The reviewer\'s findings were not in the numbered format; its full text is below.', '']
      : blocks.length === 0 ? ['None.', ''] : blocks.flatMap((b) => [b, ''])),
    `<details><summary>full review (${input.verdict})</summary>\n\n${text.trim()}\n\n</details>`,
  ].join('\n').trimEnd()

  return { ...decided, body, comments }
}

// ---------------------------------------------------------------------------
// Submission
// ---------------------------------------------------------------------------

/** The reviewer identity once it has proved who it is. It holds the credential
 *  in a closure: nothing else gets the token, and it is passed to the one `gh`
 *  child's ENVIRONMENT, never argv, never a log line. */
export interface ReviewerSession {
  login: string
  post(pr: string, payload: ReviewPayload): Promise<void>
}

/** One review already on the PR. */
export interface PriorReview {
  author: string
  state: string
  commit: string | undefined
  /** This loop submitted it. */
  advisory: boolean
}

export interface PrFacts {
  body: string
  author: string
  head: string
  base: string
  /** Oldest first. A dismissed review has the state DISMISSED. */
  reviews: readonly PriorReview[]
}

export interface ReviewIo {
  /** Read at post time. */
  readPr(pr: string): Promise<PrFacts>
  /** The tree a commit holds: two commits with one tree have the same content. */
  treeOf(commit: string): Promise<string>
  /** Resolve and VERIFY the reviewer identity; throws when it cannot. */
  reviewerSession(): Promise<ReviewerSession>
}

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** A failure GitHub answers when an inline comment names a line it will not anchor. */
const UNANCHORABLE = /\b422\b|Unprocessable|Pull request review thread/i

/**
 * Submit ONE review for one pass. Throws, with nothing posted, when the
 * identity cannot be verified or the PR cannot be read — never falls back to a
 * comment. A refused inline comment (422) is retried once with the findings in
 * the body alone; a refused POST creates no review, so that is still one.
 */
export async function submitReview(input: PostReviewInput, io: ReviewIo = realReviewIo): Promise<ReviewPayload> {
  const pr = normalizePrReference(input.pr)
  if (!/^\d+$/.test(pr)) throw new Error(`not a pull request number: ${JSON.stringify(input.pr)}`)
  const headSha = commitSha(input.headSha)

  const [facts, session] = await Promise.all([io.readPr(pr), io.reviewerSession()])
  const classes = reviewClasses(input.changedFiles, facts.body)
  // Where the gate reviewer stands: their own latest approval or change request.
  // This loop's reviews are left out, so nothing it posts can cover theirs, and so
  // are dismissed ones, which say nothing about the review before them.
  const gate = facts.reviews.filter((r) =>
    sameLogin(r.author, session.login) && !r.advisory && (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED')).at(-1)
  const payload = buildReviewPayload({ ...input, pr, headSha }, classes, {
    selfAuthored: sameLogin(facts.author, session.login),
    // The review is pinned to `headSha` either way; a head that has since moved
    // is a commit this review never read, so it is never approved.
    headMoved: facts.head !== headSha,
    baseMoved: facts.base !== input.baseRef,
    alreadyRejected: input.verdict === 'PASS' && await isRejected(headSha, facts.reviews, io),
    gateRejected: gate?.state === 'CHANGES_REQUESTED',
  })

  try {
    await session.post(pr, payload)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (payload.comments.length === 0 || !UNANCHORABLE.test(msg)) throw e
    const bare = { ...payload, comments: [] }
    await session.post(pr, bare)
    return bare
  }
  return payload
}

/** Whether any undismissed review requested changes on this commit or on one with
 *  the same content, such as the commit an empty or reworded one replaced. */
async function isRejected(headSha: string, reviews: readonly PriorReview[], io: ReviewIo): Promise<boolean> {
  const rejected = new Set(reviews.flatMap((r) => r.state === 'CHANGES_REQUESTED' && r.commit !== undefined ? [r.commit] : []))
  if (rejected.size === 0) return false
  if (rejected.has(headSha)) return true
  const [tree, ...others] = await Promise.all([headSha, ...rejected].map((c) => io.treeOf(c)))
  return others.some((t) => t === tree)
}

/** The code owner's login — the one `CODEOWNERS` names and the ruleset requires. */
function reviewerLogin(): string {
  const login = TRUST_ANCHOR_APPROVERS[0]
  if (login === undefined) throw new Error('no code-owner login is configured (TRUST_ANCHOR_APPROVERS is empty)')
  return login
}

/**
 * The reviewer's credential is the host's own stored `gh` login for the
 * code-owner account, read once at post time into this closure. It is not an
 * environment variable of this process, not in any file this repo reads, and
 * not handed to a worker session. The identity is then PROVED by asking GitHub
 * whose token it is: anything but the code owner refuses the post.
 */
export async function realReviewerSession(resolve: LoginResolver = ghLoginResolver()): Promise<ReviewerSession> {
  const login = reviewerLogin()
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PER_REPO_ACTIVE: '1' }
  delete env['GH_TOKEN']
  let token: string
  try {
    token = (await execFileAsync('gh', ['auth', 'token', '--user', login], { env, timeout: 20_000 })).stdout.trim()
  } catch (e) {
    throw new Error(`no stored gh login for the code-owner reviewer ${login}: ${describeGhFailure(e)}`)
  }
  if (token === '') throw new Error(`the stored gh login for the code-owner reviewer ${login} holds no token`)
  const who = await resolve(token)
  if (who.kind !== 'login') throw new Error(`could not verify whose credential the reviewer token is: ${scrubSecrets(who.reason, [token])}`)
  if (!sameLogin(who.login, login)) {
    throw new Error(`refusing to submit the review: the reviewer credential resolves to "${who.login}", not the code owner "${login}"`)
  }
  return {
    login,
    async post(pr, payload) {
      const dir = await mkdtemp(join(tmpdir(), 'fleet-review-'))
      try {
        const file = join(dir, 'review.json')
        // The composed text is already scrubbed by shape; this is the one place
        // that also holds the credential itself, whatever shape it has.
        const clean = (t: string): string => scrubSecrets(t, [token])
        await writeFile(file, reviewRequest({
          ...payload, body: clean(payload.body), comments: payload.comments.map((c) => ({ ...c, body: clean(c.body) })),
        }), { mode: 0o600 })
        const childEnv: NodeJS.ProcessEnv = { ...process.env, GH_PER_REPO_ACTIVE: '1', GH_TOKEN: token }
        await execFileAsync('gh', ['api', '--method', 'POST', `repos/${REPO}/pulls/${pr}/reviews`, '--input', file], {
          env: childEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
        })
      } catch (e) {
        throw new Error(describeGhFailure(e, [token]))
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

export const realReviewIo: ReviewIo = {
  async readPr(pr) {
    const out = JSON.parse(await gh(['pr', 'view', pr, '--json', 'body,author,headRefOid,baseRefName,reviews'])) as {
      body?: string; author?: { login?: string }; headRefOid?: string; baseRefName?: string
      reviews?: { author?: { login?: string } | null; state?: string; body?: string; commit?: { oid?: string } | null }[]
    }
    // Without the reviews there is no telling whether this commit was rejected.
    if (!Array.isArray(out.reviews)) throw new Error(`could not read the reviews of PR ${pr}`)
    return {
      body: out.body ?? '', author: out.author?.login ?? '', head: out.headRefOid ?? '', base: out.baseRefName ?? '',
      reviews: out.reviews.map((r) => ({
        author: r.author?.login ?? '', state: r.state ?? '', commit: r.commit?.oid || undefined,
        advisory: r.body?.startsWith(ADVISORY_MARKER) === true,
      })),
    }
  },
  treeOf: async (commit) => commitSha((await gh(['api', `repos/${REPO}/git/commits/${commitSha(commit)}`, '--jq', '.tree.sha'])).trim()),
  reviewerSession: () => realReviewerSession(),
}
