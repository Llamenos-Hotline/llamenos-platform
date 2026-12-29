import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath, sep } from 'node:path'
import { TRUST_ANCHOR_APPROVERS } from './config.js'
import { commitSha, gh, normalizePrReference, REPO } from './gh.js'
import { ghLoginResolver, type LoginResolver } from './identity.js'
import { reviewClasses, type ReviewClass } from './review-classes.js'
import { FINDINGS_HEADING, parseFindings, type ReviewFinding } from './review-findings.js'
import { scrubSecrets } from './scrub-secrets.js'

/**
 * The advisory review's output (#4171): every review pass ends in ONE submitted
 * GitHub review with a status — never a comment detached from a review, and
 * never a `fleet/*` status check.
 *
 * Who submits it (the #4171 ruling on F5 of the #4187 gate review): this loop
 * never reads a `gh` login, a keyring or any credential of the code-owner
 * reviewer. Those are reachable from every worker session on a shared host user,
 * so a loop that could read them would hand the approving identity to PR-run
 * code. Instead:
 *
 *  - with an APPROVER COMMAND configured (`APPROVER_COMMAND_ENV`), the review is
 *    handed to that operator-side program, which holds the code owner's
 *    credential and submits ONE review pinned to the given SHA. Only it can
 *    approve or request changes;
 *  - without one, the review is posted as the fleet's OWN `gh` account, which is
 *    refused if it turns out to be the code owner, and it is always comment-only:
 *    the PASS or FAIL verdict is in its body, never in its status.
 *
 * The tick leaves the approver command unset until workers run under a separate
 * OS user from the host that holds it (orchestrator/README.md).
 *
 * THIS FILE IS THE ONE SUBMISSION SITE. The rail in tests/orchestrator/
 * guards.test.ts admits exactly one review endpoint, exactly one APPROVE literal
 * (in `reviewEventFor`) and one maker of the request (`reviewRequest`), whose
 * event is `reviewEventFor`'s result and nothing else, and refuses every other
 * review site in `orchestrator/`, `scripts/` and `.github/`. Keep it that way:
 * add no second site here.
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
 * `viaApprover` is whether the configured approver command submits it. Without
 * one nothing approves or requests changes: every review is a comment.
 * `selfAuthored` is GitHub's own rule: the reviewer identity cannot approve or request
 * changes on a PR it authored, so such a review is comment-only.
 */
export function reviewEventFor(
  verdict: ReviewVerdict,
  holds: readonly string[],
  viaApprover: boolean,
  selfAuthored = false,
) {
  if (!viaApprover || selfAuthored) return 'COMMENT'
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
  'already-rejected': 'a review already requested changes on this commit, or on one with the same content, or an advisory review found it failing, and a second reading does not clear that. Push a fix, or have the reviewer dismiss it.',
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
  /** The configured approver command that submits this review, or undefined:
   *  the fleet's own account posts it, comment-only. */
  approver: string | undefined
  body: string
  comments: readonly ReviewInlineComment[]
}

/** One review submission: a program, its argv and its stdin. Run without a shell. */
export interface ReviewRequest {
  via: 'approver' | 'fleet'
  command: string
  args: readonly string[]
  /** UTF-8 text written to the program's stdin. */
  stdin: string
}

/** The approver command's stdin cap (its contract: at most 64 KiB). */
const APPROVER_STDIN_LIMIT = 64 * 1024

/**
 * The request that submits one review, and the only thing this file ever runs to
 * submit one. The event is decided here, in the same function that writes it,
 * so no field of the PR, the engine's output or the composed review can supply
 * one. The body is cut to length here too, after everything is scrubbed.
 *
 *  - Approver: `<command> --repo OWNER/NAME --pr N --sha <40-hex> --event E
 *    [--comments-json]`, stdin the body, or `{ body, comments }` when inline
 *    comments ride along, so the pass stays ONE review. Comments that would push
 *    stdin past 64 KiB are dropped; their findings are in the body already.
 *  - Fleet: `gh api --method POST …/reviews --input -`, stdin GitHub's own
 *    request body. Its event is always COMMENT (`reviewEventFor`).
 */
export function reviewRequest(review: ReviewPayload, pr: string): ReviewRequest {
  if (!/^\d+$/.test(pr)) throw new Error(`not a pull request number: ${JSON.stringify(pr)}`)
  const sha = commitSha(review.commit_id)
  const event = reviewEventFor(review.verdict, review.holds, review.approver !== undefined, review.selfAuthored)
  const body = truncateBody(review.body)
  if (review.approver === undefined) {
    return {
      via: 'fleet',
      command: 'gh',
      args: ['api', '--method', 'POST', `repos/${REPO}/pulls/${pr}/reviews`, '--input', '-'],
      stdin: JSON.stringify({ commit_id: sha, event, body, comments: review.comments }),
    }
  }
  const withComments = JSON.stringify({ body, comments: review.comments })
  const inline = review.comments.length > 0 && Buffer.byteLength(withComments, 'utf8') <= APPROVER_STDIN_LIMIT
  return {
    via: 'approver',
    command: review.approver,
    args: ['--repo', REPO, '--pr', pr, '--sha', sha, '--event', event, ...(inline ? ['--comments-json'] : [])],
    stdin: inline ? withComments : body,
  }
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

/** GitHub caps a review body at 65,536 characters and the approver's stdin at
 *  64 KiB; a body of at most this many UTF-8 bytes is under both. */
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
  const bytes = Buffer.from(body, 'utf8')
  if (bytes.length <= REVIEW_BODY_LIMIT) return body
  // Cut on a character boundary: a split one decodes to U+FFFD, dropped here.
  const cut = bytes.subarray(0, REVIEW_BODY_LIMIT).toString('utf8').replace(/\uFFFD+$/, '')
  return `${cut}\n\n… (truncated: a review body is capped at ${REVIEW_BODY_LIMIT} bytes)`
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
  /** The configured approver command. Absent: the fleet's own account posts the
   *  review, and it is comment-only whatever the verdict. */
  approver?: string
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
    approver: facts.approver,
  }
  // The verdict is machine-readable: a FAIL posted comment-only still holds a later
  // PASS on this commit (`isRejected`).
  const head = `${ADVISORY_MARKER} head=${input.headSha} verdict=${input.verdict} -->`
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
  const why = blocking > 0 ? `${blocking} blocking finding${blocking === 1 ? '' : 's'}` : 'the reviewer rejected the diff'
  // Without an approver command the fleet's own account posts this, and it can
  // neither approve nor request changes: the verdict is in these words alone.
  const unapproved = 'no approver command is configured, so this advisory loop posts as the fleet\'s own account and neither approves nor requests changes.'
  const verdictLine = facts.approver === undefined
    ? input.verdict === 'FAIL'
      ? `**Advisory verdict: FAIL, comment only** — ${why}. They block this PR all the same; ${unapproved} Fix them, push, and the next pass reviews the new head.`
      : `**Advisory verdict: PASS, comment only** — no blocking findings; ${unapproved} The PR still needs the code owner's approval.`
    : input.verdict === 'FAIL'
    ? `**Changes requested** — ${why}. Fix them, push, and the next pass reviews the new head.`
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
    `Advisory verdict: ${input.verdict} · reviewed commit: \`${input.headSha}\` · review classes: ${classNote}`,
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

/** One review already on the PR. */
export interface PriorReview {
  author: string
  state: string
  commit: string | undefined
  /** This loop submitted it. */
  advisory: boolean
  /** The verdict an advisory review recorded in its marker. */
  verdict: ReviewVerdict | undefined
}

export interface PrFacts {
  body: string
  author: string
  head: string
  base: string
  /** Oldest first. A dismissed review has the state DISMISSED. */
  reviews: readonly PriorReview[]
}

/** How one submission ended. `started` is false when the program never ran. */
export interface RunResult {
  started: boolean
  code: number | null
  signal: string | null
  stderr: string
}

export interface ReviewIo {
  /** Read at post time. */
  readPr(pr: string): Promise<PrFacts>
  /** The tree a commit holds: two commits with one tree have the same content. */
  treeOf(commit: string): Promise<string>
  /** The configured approver command, checked (`approverCommand`), or undefined
   *  when none is configured. Throws when one is configured but unusable. */
  approver(): string | undefined
  /** The login the fleet's own `gh` acts as. Throws when it cannot be told. */
  fleetLogin(): Promise<string>
  /** Runs one submission, never through a shell. */
  run(request: ReviewRequest): Promise<RunResult>
}

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** A failure GitHub answers when an inline comment names a line it will not anchor. */
const UNANCHORABLE = /\b422\b|Unprocessable|Pull request review thread/i

/** A submission that did not end in exit 0. `maybeSubmitted` says whether a
 *  review may exist anyway; such a submission must never be retried blindly. */
export class ReviewSubmitError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly maybeSubmitted: boolean) {
    super(message)
    this.name = 'ReviewSubmitError'
  }
}

/** The approver command's exit codes, from its contract. 0 is submitted. */
const APPROVER_EXITS: Record<number, { what: string; maybeSubmitted: boolean }> = {
  2: { what: 'the approver refused the request as invalid; nothing was submitted', maybeSubmitted: false },
  3: { what: 'the PR\'s head moved off the reviewed commit; nothing was submitted', maybeSubmitted: false },
  4: { what: 'GitHub refused the review or failed; nothing was submitted', maybeSubmitted: false },
  5: { what: 'the approver\'s configuration or log failed; nothing was submitted', maybeSubmitted: false },
  6: { what: 'the result is unknown: the review MAY have been submitted, so it is not retried', maybeSubmitted: true },
  7: { what: 'the review WAS submitted but the approver could not log it, so it is not retried', maybeSubmitted: true },
}

const STDERR_CHARS = 300
/** The fleet's own credentials, scrubbed by value from anything reported, whatever their shape. */
const fleetSecrets = (): string[] => FLEET_CREDENTIAL_VARS.flatMap((v) => {
  const t = process.env[v]
  return t !== undefined && t.length >= 8 ? [t] : []
})
/** Scrubbed BEFORE it is cut: a secret shortened at a cut no longer looks like one. */
const stderrLine = (t: string): string => scrubSecrets(t.replace(/\s+/g, ' ').trim(), fleetSecrets()).slice(0, STDERR_CHARS)

function submitFailure(out: RunResult, via: ReviewRequest['via'], pr: string): ReviewSubmitError {
  const detail = stderrLine(out.stderr)
  const tail = detail === '' ? '' : ` (${detail})`
  if (!out.started) {
    return new ReviewSubmitError(`could not start the ${via === 'approver' ? 'approver command' : 'gh'} for PR ${pr}; nothing was submitted${tail}`, null, false)
  }
  const how = out.code !== null ? `exit ${out.code}` : `killed (${out.signal ?? 'unknown signal'})`
  if (via === 'approver') {
    const known = out.code === null ? undefined : APPROVER_EXITS[out.code]
    const what = known?.what ?? 'an exit the approver contract does not define: the review MAY have been submitted, so it is not retried'
    return new ReviewSubmitError(`approver command, PR ${pr}: ${how}: ${what}${tail}`, out.code, known?.maybeSubmitted ?? true)
  }
  // `gh api` names GitHub's answer; a 4xx created nothing. Anything else (a kill,
  // a 5xx, a dropped connection) may have, so it is never retried.
  const refused = /HTTP 4\d\d\b/.test(out.stderr)
  return new ReviewSubmitError(
    `gh review POST, PR ${pr}: ${how}${refused ? ': GitHub refused it; nothing was submitted' : ': the review MAY have been submitted, so it is not retried'}${tail}`,
    out.code, !refused)
}

/** Whether a failed submission was GitHub refusing an inline anchor, with nothing created. */
function refusedAnchor(out: RunResult, via: ReviewRequest['via']): boolean {
  if (!out.started || out.code === null || !UNANCHORABLE.test(out.stderr)) return false
  return via === 'approver' ? out.code === 4 : /HTTP 422\b/.test(out.stderr)
}

/**
 * Submit ONE review for one pass. Throws, with nothing posted, when the approver
 * command is misconfigured, the posting account cannot be told or is the code
 * owner's, or the PR cannot be read — never falls back to a comment. A non-zero
 * exit throws `ReviewSubmitError`, which says whether a review may exist. A
 * refused inline comment is retried once with the findings in the body alone; a
 * refused submission creates no review, so that is still one.
 */
export async function submitReview(input: PostReviewInput, io: ReviewIo = realReviewIo): Promise<ReviewPayload> {
  const pr = normalizePrReference(input.pr)
  if (!/^\d+$/.test(pr)) throw new Error(`not a pull request number: ${JSON.stringify(input.pr)}`)
  const headSha = commitSha(input.headSha)
  const owner = codeOwnerLogin()
  const approver = io.approver()

  const [facts, poster] = await Promise.all([io.readPr(pr), approver === undefined ? io.fleetLogin() : undefined])
  if (poster !== undefined && TRUST_ANCHOR_APPROVERS.some((a) => sameLogin(a, poster))) {
    throw new ReviewSubmitError(
      `refusing to post the review on PR ${pr}: the fleet's own gh acts as the code owner "${poster}", and without an approver command this loop never submits as the code owner`,
      null, false)
  }
  const classes = reviewClasses(input.changedFiles, facts.body)
  // Where the gate reviewer stands: their own latest approval or change request.
  // This loop's reviews are left out, so nothing it posts can cover theirs, and so
  // are dismissed ones, which say nothing about the review before them.
  const gate = facts.reviews.filter((r) =>
    sameLogin(r.author, owner) && !r.advisory && (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED')).at(-1)
  const payload = buildReviewPayload({ ...input, pr, headSha }, classes, {
    selfAuthored: sameLogin(facts.author, owner),
    // The review is pinned to `headSha` either way; a head that has since moved
    // is a commit this review never read, so it is never approved.
    headMoved: facts.head !== headSha,
    baseMoved: facts.base !== input.baseRef,
    alreadyRejected: input.verdict === 'PASS' && await isRejected(headSha, facts.reviews, io),
    gateRejected: gate?.state === 'CHANGES_REQUESTED',
    ...(approver === undefined ? {} : { approver }),
  })

  const send = async (review: ReviewPayload): Promise<RunResult> => io.run(reviewRequest(review, pr))
  const via = approver === undefined ? 'fleet' : 'approver'
  let sent = payload
  let out = await send(payload)
  if (out.code !== 0 && payload.comments.length > 0 && refusedAnchor(out, via)) {
    sent = { ...payload, comments: [] }
    out = await send(sent)
  }
  if (!out.started || out.code !== 0) throw submitFailure(out, via, pr)
  return sent
}

/** Whether any undismissed review requested changes on this commit or on one with
 *  the same content, such as the commit an empty or reworded one replaced. An
 *  advisory FAIL counts too: without an approver command it is posted
 *  comment-only, and a later PASS through one must not approve over it. Any
 *  author's counts, since a review that only holds an approval cannot grant one. */
async function isRejected(headSha: string, reviews: readonly PriorReview[], io: ReviewIo): Promise<boolean> {
  const rejects = (r: PriorReview): boolean =>
    r.state === 'CHANGES_REQUESTED' || (r.advisory && r.verdict === 'FAIL' && r.state !== 'DISMISSED')
  const rejected = new Set(reviews.flatMap((r) => rejects(r) && r.commit !== undefined ? [r.commit] : []))
  if (rejected.size === 0) return false
  if (rejected.has(headSha)) return true
  const [tree, ...others] = await Promise.all([headSha, ...rejected].map((c) => io.treeOf(c)))
  return others.some((t) => t === tree)
}

/** The verdict an advisory review's marker records, if it is one. */
function advisoryVerdict(body: string | undefined): ReviewVerdict | undefined {
  const m = /^<!-- fleet-advisory-review head=[0-9a-f]{40} verdict=(PASS|FAIL|UNREADABLE) -->/.exec(body ?? '')
  const v = m?.[1]
  return v === 'PASS' || v === 'FAIL' || v === 'UNREADABLE' ? v : undefined
}

/** The code owner's login — the one `CODEOWNERS` names and the ruleset requires.
 *  A login only: this loop holds no credential of it. */
function codeOwnerLogin(): string {
  const login = TRUST_ANCHOR_APPROVERS[0]
  if (login === undefined) throw new Error('no code-owner login is configured (TRUST_ANCHOR_APPROVERS is empty)')
  return login
}

/**
 * The environment variable that names the approver command: an absolute path to
 * an operator-side program, run with no shell and no arguments of its own. The
 * tick unit does not set it (orchestrator/systemd/llamenos-fleet-tick.service),
 * and it stays unset until workers run as a separate OS user.
 */
export const APPROVER_COMMAND_ENV = 'FLEET_REVIEW_APPROVER_COMMAND'

/** This checkout. Every file in it is one a PR can change. */
const CHECKOUT = resolvePath(import.meta.dirname, '..', '..')

/**
 * The configured approver command, or undefined when none is configured. Throws
 * when one is configured but is not an absolute path to an executable regular
 * file that its group and others cannot write, or when it lies inside this
 * checkout, where a PR could replace it.
 */
export function approverCommand(env: NodeJS.ProcessEnv = process.env, checkout: string = CHECKOUT): string | undefined {
  const raw = env[APPROVER_COMMAND_ENV]?.trim() ?? ''
  if (raw === '') return undefined
  const bad = (why: string): Error => new Error(`${APPROVER_COMMAND_ENV} is set but unusable: ${why}`)
  if (!isAbsolute(raw)) throw bad('it must be an absolute path to the approver program')
  let real: string
  let root: string
  try {
    real = realpathSync(raw)
    root = realpathSync(checkout)
  } catch {
    throw bad(`${raw} does not exist`)
  }
  if (real === root || real.startsWith(root + sep)) throw bad(`${raw} lies inside the fleet checkout, which pull requests change`)
  const st = statSync(real)
  if (!st.isFile()) throw bad(`${raw} is not a regular file`)
  if ((st.mode & 0o022) !== 0) throw bad(`${raw} is writable by its group or others`)
  if ((st.mode & 0o111) === 0) throw bad(`${raw} is not executable`)
  return real
}

/** Credentials of the fleet's own account that the approver never needs: it
 *  submits with its own. */
const FLEET_CREDENTIAL_VARS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

/** The fleet's own `gh` environment: what every other `gh` call of this process
 *  sees, an empty `GH_TOKEN` removed so it cannot mean two things. */
function fleetEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (env['GH_TOKEN'] === '') delete env['GH_TOKEN']
  return env
}

const RUN_TIMEOUT_MS = 120_000
const STDERR_CAP = 64 * 1024

export function realReviewIoWith(resolve: LoginResolver = ghLoginResolver()): ReviewIo {
  return {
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
        verdict: advisoryVerdict(r.body),
        })),
      }
    },
    treeOf: async (commit) => commitSha((await gh(['api', `repos/${REPO}/git/commits/${commitSha(commit)}`, '--jq', '.tree.sha'])).trim()),
    approver: () => approverCommand(),
    async fleetLogin() {
      // The same environment the post runs with, so the answer is who posts.
      const who = await resolve(fleetEnv()['GH_TOKEN'])
      if (who.kind !== 'login') throw new Error(`could not tell which account the fleet's own gh acts as, so the review is not posted: ${who.reason}`)
      return who.login
    },
    run: (request) => new Promise<RunResult>((done) => {
      const env = request.via === 'fleet' ? fleetEnv() : { ...process.env }
      if (request.via === 'approver') for (const v of FLEET_CREDENTIAL_VARS) delete env[v]
      // Kept from the front and never trimmed there, so nothing reported starts
      // mid-secret; past the cap the partial last word is dropped and nothing more kept.
      let stderr = ''
      let full = false
      const child = spawn(request.command, [...request.args], { env, stdio: ['pipe', 'ignore', 'pipe'], timeout: RUN_TIMEOUT_MS })
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        if (full) return
        stderr += d
        if (stderr.length > STDERR_CAP) {
          stderr = stderr.slice(0, STDERR_CAP).replace(/\S*$/, '')
          full = true
        }
      })
      child.on('error', (e) => done({ started: child.pid !== undefined, code: null, signal: null, stderr: `${stderr} ${e.message}` }))
      child.on('close', (code, signal) => done({ started: true, code, signal, stderr }))
      // A program that exits before reading all of stdin says how by its exit code.
      child.stdin.on('error', () => undefined)
      child.stdin.end(request.stdin, 'utf8')
    }),
  }
}

export const realReviewIo: ReviewIo = realReviewIoWith()
