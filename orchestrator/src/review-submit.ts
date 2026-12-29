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
 * (in `reviewEventFor`) and an event that reaches the POST only through
 * `reviewEventFor`, and refuses every other review site in `orchestrator/`,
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
 * `holds` are the reasons a PASS may not approve: a review class,
 * `head-moved` (the PR was pushed to after the review read it) or
 * `unshown-findings` (the review cannot show what it checked). `selfAuthored`
 * is GitHub's own rule: the reviewer identity cannot approve or request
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

export type ReviewEvent = ReturnType<typeof reviewEventFor>

export interface ReviewInlineComment {
  path: string
  line: number
  side: 'RIGHT'
  body: string
}

export interface ReviewPayload {
  /** The commit the reviewer read. A later push never inherits this review. */
  commit_id: string
  event: ReviewEvent
  body: string
  comments: ReviewInlineComment[]
}

/** What the loop hands over for one review pass. */
export interface PostReviewInput {
  pr: string
  /** The head commit that was reviewed (`VerifyReport.verifiedCommit`). */
  headSha: string
  verdict: ReviewVerdict
  /** The reviewer's text, or the reason there was none for UNREADABLE. */
  text: string
  /** The PR diff the reviewer read; inline comments anchor against it. */
  diff: string
  /** The files changed at `headSha`; the review classes come from these. */
  changedFiles: readonly string[]
}

/** GitHub caps a review body at 65,536 characters; stay under it. */
const REVIEW_BODY_LIMIT = 60_000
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

/**
 * Compose the review. Pure: the same input always yields the same payload.
 *
 * The summary and every numbered finding go in the body. A finding that names
 * a file and a line the diff changes also goes in as an inline comment on this
 * same review; one that cannot be placed on a diff line says so and stays in
 * the body alone. Nothing is posted anywhere else.
 */
export interface ReviewFacts {
  /** The reviewer identity authored the PR. */
  selfAuthored?: boolean
  /** The PR's head is no longer the reviewed commit. */
  headMoved?: boolean
}

export function buildReviewPayload(
  input: PostReviewInput,
  classes: readonly ReviewClass[],
  facts: ReviewFacts = {},
): ReviewPayload {
  const findings = input.verdict === 'UNREADABLE' ? undefined : parseFindings(input.text)
  // A PASS approves only what it can show: its findings must be readable, and a
  // `question` (also what a chunk that passed without a readable list is merged
  // into) is one the reviewer needed answered before signing off.
  const unshown = input.verdict === 'PASS' && (findings === undefined || findings.some((f) => f.label === 'question'))
  const holds = [...classes, ...(facts.headMoved === true ? ['head-moved'] : []), ...(unshown ? ['unshown-findings'] : [])]
  const event = reviewEventFor(input.verdict, holds, facts.selfAuthored)
  const head = `<!-- fleet-advisory-review head=${input.headSha} -->`
  const classNote = classes.length === 0 ? 'none' : classes.join(', ')

  if (input.verdict === 'UNREADABLE') {
    return {
      commit_id: input.headSha,
      event,
      body: truncateBody([head, unavailableBody(input.text)].join('\n')),
      comments: [],
    }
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
      : unshown
        ? '**No blocking findings, comment only** — the reviewer\'s findings were not readable in the numbered format, or include a question it needed answered, so this review does not sign off on what it cannot show.'
      : facts.headMoved === true
        ? '**No blocking findings, comment only** — the PR was pushed to after this review read it, so it does not approve the new head.'
        : facts.selfAuthored === true
          ? '**No blocking findings, comment only** — GitHub does not let the reviewer identity approve its own PR.'
          : '**Approved** — no blocking findings.'

  const body = truncateBody([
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
    `<details><summary>full review (${input.verdict})</summary>\n\n${input.text.trim()}\n\n</details>`,
  ].join('\n').trimEnd())

  return { commit_id: input.headSha, event, body, comments }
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

export interface ReviewIo {
  /** The PR's body and author, read at post time. */
  readPr(pr: string): Promise<{ body: string; author: string; head: string }>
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
  const payload = buildReviewPayload({ ...input, pr, headSha }, classes, {
    selfAuthored: sameLogin(facts.author, session.login),
    // The review is pinned to `headSha` either way; a head that has since moved
    // is a commit this review never read, so it is never approved.
    headMoved: facts.head !== headSha,
  })

  try {
    await session.post(pr, payload)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (payload.comments.length === 0 || !UNANCHORABLE.test(msg)) throw e
    payload.comments = []
    await session.post(pr, payload)
  }
  return payload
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
    throw new Error(`no stored gh login for the code-owner reviewer ${login}: ${scrubSecrets(describeGhFailure(e))}`)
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
        await writeFile(file, JSON.stringify(payload), { mode: 0o600 })
        const childEnv: NodeJS.ProcessEnv = { ...process.env, GH_PER_REPO_ACTIVE: '1', GH_TOKEN: token }
        await execFileAsync('gh', ['api', '--method', 'POST', `repos/${REPO}/pulls/${pr}/reviews`, '--input', file], {
          env: childEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
        })
      } catch (e) {
        throw new Error(scrubSecrets(describeGhFailure(e), [token]))
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

const realReviewIo: ReviewIo = {
  async readPr(pr) {
    const out = JSON.parse(await gh(['pr', 'view', pr, '--json', 'body,author,headRefOid'])) as {
      body?: string; author?: { login?: string }; headRefOid?: string
    }
    return { body: out.body ?? '', author: out.author?.login ?? '', head: out.headRefOid ?? '' }
  },
  reviewerSession: () => realReviewerSession(),
}
