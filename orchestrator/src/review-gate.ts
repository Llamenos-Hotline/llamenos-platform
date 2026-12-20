import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ghJson, REPO, describeGhFailure } from './gh.js'
import { defaultCommentReviewIo } from './review-unstick.js'

const execFileAsync = promisify(execFile)

/**
 * The ONE review gate predicate (#3868, round 2).
 *
 * Round 1 made `fleet/review` always conclude success and posted a
 * REQUEST_CHANGES review as `github-actions[bot]` on a FAIL. The Opus gate
 * review proved that gates NOTHING: the bot is not a collaborator with write
 * access, so its changes-requested review does not block a merge, and
 * `fleet/review` is no longer a required status check (ruleset 15885614
 * requires `ci-status`, `gitleaks`, `CodeQL`, `fleet/verify`). A PR with one
 * code-owner approval merged with no review on its head.
 *
 * The gate that DOES block is the code-owner approval the ruleset already
 * requires on the last push (`require_code_owner_review` +
 * `require_last_push_approval`, owner `rhonda-rodododo`). This module makes
 * that approval MECHANICAL: one shared predicate — "a PASS on this exact head
 * covering the computed review set, and no outstanding blocking findings" —
 * consulted by every path that approves as the code owner (review-and-merge
 * and scripts/fleet-approve.ts), by the merge-queue feed, and by Dependabot
 * auto-approve. None of them keys on a check name or conclusion.
 *
 * When the head's review has blocking findings, the approver (running locally
 * with the code-owner identity, never in a GitHub Actions workflow) posts a
 * REQUEST_CHANGES review AS the code owner carrying the findings, so GitHub
 * really blocks. Only that identity's later predicate-gated APPROVE clears it
 * — GitHub replaces a reviewer's own changes-requested review with their later
 * approval, so there is no stuck state. The bot's review stays informational:
 * it is the source of the findings, never the gate.
 */

/** The identity the CI review job posts its (informational) review as. */
export const FLEET_REVIEW_BOT_LOGIN = 'github-actions[bot]'

/** The code owner whose approval the ruleset requires, and the only identity
 *  whose APPROVE clears its own REQUEST_CHANGES. Must match CODEOWNERS and
 *  ruleset 15885614's code-owner requirement. */
export const GATE_APPROVER_LOGIN = 'rhonda-rodododo'

/** One submitted GitHub review, as the gate reads it. `commitId` names the
 *  head it judged (a review is posted with `commit_id`); `submittedAt` orders
 *  a reviewer's own reviews so the LATEST state decides, never "any of them". */
export interface PrReviewSummary {
  login: string
  state: string
  commitId?: string
  submittedAt?: string
  body?: string
}

interface RawReview {
  user?: { login?: string }
  state?: string
  commit_id?: string
  submitted_at?: string
  body?: string
}

/**
 * The ONE live review read (F7: this was written twice — queue-feed and
 * review-and-merge — and a third time as merge-group bash). Paginated REST,
 * not GraphQL: a PR with hundreds of reviews must not silently truncate to
 * the first page and hide the one objection that blocks. `undefined` on any
 * failure — never an empty list, which would read as "no objection".
 */
export async function readPrReviews(
  pr: number | string, log: (msg: string) => void = () => {},
): Promise<readonly PrReviewSummary[] | undefined> {
  const pages = await ghJson<RawReview[][]>(
    ['api', '--paginate', '--slurp', `repos/${REPO}/pulls/${pr}/reviews?per_page=100`],
    60_000,
    (detail) => log(`could not read the reviews on PR #${pr}: ${detail}`),
  )
  if (pages === undefined) return undefined
  return pages.flat().map((r) => ({
    login: r.user?.login ?? '',
    state: r.state ?? '',
    commitId: r.commit_id,
    submittedAt: r.submitted_at,
    body: r.body,
  }))
}

/** The prefix every review the gate itself posts carries (its APPROVE and its
 *  REQUEST_CHANGES). It is how the gate recognises ITS OWN earlier review —
 *  never a login, which the operator's manual review shares. */
export const GATE_REVIEW_PREFIX = 'fleet/review gate:'

/** Whether a review is one the gate ITSELF posted: the approver's login with
 *  the gate's body prefix. The operator and the gate share the approver login,
 *  so the login alone cannot say who spoke — the prefix does. */
export function isGateReview(r: PrReviewSummary): boolean {
  return r.login === GATE_APPROVER_LOGIN && (r.body ?? '').startsWith(GATE_REVIEW_PREFIX)
}

/** The identity a review's state is tracked under. The gate's reviews and the
 *  operator's MANUAL reviews share one login but are two reviewers: each keeps
 *  its own latest state, so the gate's later review can never stand in for —
 *  or clear — the operator's objection, in either order (#3868 F1). */
function reviewerKey(r: PrReviewSummary): string {
  return isGateReview(r) ? `${r.login}#gate` : r.login
}

const GATE_REVIEWER_KEY = `${GATE_APPROVER_LOGIN}#gate`

/** Each reviewer's LATEST decisive review, by `submittedAt` (array order as
 *  the tiebreak — the REST list is chronological), keyed by `reviewerKey`: a
 *  login, except that the gate's own reviews are a separate reviewer from the
 *  approver's manual ones. A reviewer's state is their newest APPROVED /
 *  CHANGES_REQUESTED / DISMISSED review, so an APPROVE after a
 *  CHANGES_REQUESTED clears it. A COMMENTED or PENDING review is not a
 *  decision and clears nothing: GitHub does not lift a changes-requested with
 *  a comment (F6). */
export function latestReviewPerReviewer(reviews: readonly PrReviewSummary[]): Map<string, PrReviewSummary> {
  const latest = new Map<string, PrReviewSummary>()
  for (const r of reviews) {
    if (r.state === 'COMMENTED' || r.state === 'PENDING') continue
    const key = reviewerKey(r)
    const prev = latest.get(key)
    if (prev === undefined || (r.submittedAt ?? '') >= (prev.submittedAt ?? '')) latest.set(key, r)
  }
  return latest
}

/**
 * The outstanding BLOCKING findings: a latest CHANGES_REQUESTED review from
 * any reviewer whose objection the fleet must respect. Two reviewers are exempt:
 *  - the bot's (`FLEET_REVIEW_BOT_LOGIN`): informational, blocks nothing on
 *    GitHub; a PASS on the head supersedes it;
 *  - the gate's OWN reviews (`isGateReview`): its REQUEST_CHANGES is cleared BY
 *    the predicate-gated APPROVE — counting it would be the stuck state, the
 *    approval could never fire because the objection it exists to clear would
 *    refuse it.
 * The approver's MANUAL objection is a different reviewer (`reviewerKey`): the
 * human code owner speaking. It blocks whatever the gate posted before or
 * after it, and only the operator's own manual APPROVE or a dismissal clears
 * it — the gate's approval never does, because the gate never approves over it
 * (F1). Everyone else — a human, another reviewer — blocks likewise.
 */
export function outstandingBlockingReviews(reviews: readonly PrReviewSummary[]): PrReviewSummary[] {
  const blocking: PrReviewSummary[] = []
  for (const [key, r] of latestReviewPerReviewer(reviews)) {
    if (r.state !== 'CHANGES_REQUESTED') continue
    if (r.login === FLEET_REVIEW_BOT_LOGIN || key === GATE_REVIEWER_KEY) continue
    blocking.push(r)
  }
  return blocking
}

/** Whether the gate's own REQUEST_CHANGES already stands on THIS head — the
 *  gate's latest decisive review is a REQUEST_CHANGES naming this head. Posting
 *  it again would stack an identical review on every run. */
export function gateAlreadyRequestedChanges(reviews: readonly PrReviewSummary[], headSha: string): boolean {
  const own = latestReviewPerReviewer(reviews).get(GATE_REVIEWER_KEY)
  return own !== undefined && own.state === 'CHANGES_REQUESTED' && own.commitId === headSha
}

/** What the FAIL path does with its REQUEST_CHANGES. A REQUEST_CHANGES can only
 *  ADD a block, never lift one, so the direction that fails closed is posting:
 *  an unreadable review list posts (the gate cannot tell a block already
 *  stands, and a redundant one is harmless — the operator's manual objection is
 *  tracked separately and the gate's own review never clears it). It skips only
 *  when it is KNOWN to add nothing: a blocking review already stands (the
 *  gate's would layer over the human's) or the gate's own is already on this
 *  head. Skipping never unblocks anything — the predicate still refuses. */
export type GateChangesPlan =
  | { kind: 'post' }
  | { kind: 'skip'; reason: string }

export function planGateRequestChanges(
  reviews: readonly PrReviewSummary[] | undefined, headSha: string,
): GateChangesPlan {
  if (reviews === undefined) return { kind: 'post' }
  const blocking = outstandingBlockingReviews(reviews)
  if (blocking.length > 0) {
    return { kind: 'skip', reason: `a blocking review from ${blocking.map((r) => r.login).join(', ')} already stands — not layering the gate's over it` }
  }
  if (gateAlreadyRequestedChanges(reviews, headSha)) {
    return { kind: 'skip', reason: 'the gate already requested changes on this head' }
  }
  return { kind: 'post' }
}

/** Whether a PASS covers this exact head and review set. Produced by
 *  `reviewCoverageFor` (queue-feed.ts): an artifact PASS, the App-recorded
 *  PASS, or one of the gate's no-review-needed greens — and never when a FAIL
 *  is recorded for this tree and claim. */
export type CoverageResult = { covered: true; via: string } | { covered: false; reason: string }

export type ReviewGateAction =
  /** The predicate holds: approve as the code owner. */
  | { kind: 'approve'; via: string }
  /** The head's review has blocking findings: post REQUEST_CHANGES as the
   *  code owner carrying them, so GitHub really blocks. */
  | { kind: 'request-changes'; reason: string; findings: string }
  /** Neither: no PASS covers this head, or a human objection stands, or the
   *  reviews could not be read. Refuse — never approve. */
  | { kind: 'refuse'; reason: string }

/**
 * The shared predicate. Pure, so every fail-closed branch is a direct unit
 * test. `coverage` is the verdict evidence for THIS head (tree + claim +
 * review set); `reviews` the PR's submitted reviews; `headSha` the head the
 * approver is about to act on.
 */
export function decideReviewGateAction(input: {
  coverage: CoverageResult
  reviews: readonly PrReviewSummary[] | undefined
  headSha: string
}): ReviewGateAction {
  if (input.reviews === undefined) {
    return { kind: 'refuse', reason: 'the PR\'s reviews could not be read — cannot tell whether a blocking objection stands' }
  }
  const blocking = outstandingBlockingReviews(input.reviews)
  if (blocking.length > 0) {
    return {
      kind: 'refuse',
      reason: `outstanding changes-requested review(s) from ${blocking.map((r) => r.login).join(', ')} — ` +
        'a human objection the fleet never approves over',
    }
  }
  if (input.coverage.covered) return { kind: 'approve', via: input.coverage.via }
  // No PASS covers this head. If the fleet reviewer's own latest review on
  // THIS head requests changes, carry its findings as the code owner so the
  // block is real (the bot's review alone blocks nothing).
  const latest = latestReviewPerReviewer(input.reviews)
  if (gateAlreadyRequestedChanges(input.reviews, input.headSha)) {
    return { kind: 'refuse', reason: `the gate already requested changes on this head — ${input.coverage.reason}` }
  }
  const bot = latest.get(FLEET_REVIEW_BOT_LOGIN)
  if (bot !== undefined && bot.state === 'CHANGES_REQUESTED' && bot.commitId === input.headSha) {
    return {
      kind: 'request-changes',
      reason: input.coverage.reason,
      findings: bot.body ?? input.coverage.reason,
    }
  }
  return { kind: 'refuse', reason: input.coverage.reason }
}

// ---------------------------------------------------------------------------
// Submitting as the code owner — identity-checked, local only.
// ---------------------------------------------------------------------------

/** What the gate does as the code owner. Words, not GitHub event names: the
 *  APPROVE event is written in exactly ONE function (`postApproveReview`
 *  below), which the rail in tests/orchestrator/guards.test.ts pins. */
export type GateReviewKind = 'approve' | 'request-changes'

/** The seams the gate's review submission runs through. NEVER wired into a
 *  GitHub Actions workflow: a same-repo PR head runs the PR's own workflow
 *  file, so a code-owner token there would be exposed to the PR. */
export interface GateReviewIo {
  tokenFor(login: string): Promise<string | undefined>
  resolve: ReturnType<typeof defaultCommentReviewIo>['resolve']
  /** Post an APPROVE review. Only `submitGateReviewAs` calls this, after the
   *  identity check. */
  approve(token: string, pr: number, headSha: string, body: string): Promise<void>
  /** Post a REQUEST_CHANGES review. Only `submitGateReviewAs` calls this. */
  requestChanges(token: string, pr: number, headSha: string, body: string): Promise<void>
}

/**
 * Submit an approving or changes-requesting review on `pr`'s head as `login`
 * (the code owner), from the operator's own machine. The credential is
 * identity-checked first: a token that resolves to anyone but `login` is
 * refused. The caller has already established the shared predicate
 * (`decideReviewGateAction`); this function is the single door every
 * code-owner review goes through, and it can post nothing but those two.
 */
export async function submitGateReviewAs(
  io: GateReviewIo, pr: number, login: string, headSha: string, kind: GateReviewKind, body: string,
): Promise<void> {
  const token = await io.tokenFor(login)
  if (token === undefined || token === '') {
    throw new Error(
      `no stored credential for ${login} on this machine, so the gate cannot ${kind === 'approve' ? 'approve' : 'request changes'} ` +
      `as the code owner — run \`gh auth login --user ${login}\` in the operator's own shell`,
    )
  }
  const who = await io.resolve(token)
  if (who.kind !== 'login') throw new Error(`the stored credential for ${login} could not be resolved (${who.reason}) — refusing to write with it`)
  if (who.login.toLowerCase() !== login.toLowerCase()) {
    throw new Error(`the stored credential for ${login} resolves to ${who.login} — refusing to write as the wrong identity`)
  }
  if (kind === 'approve') await io.approve(token, pr, headSha, body)
  else await io.requestChanges(token, pr, headSha, body)
}

/** Post a review through the REST API as `token`'s owner. The token travels in
 *  the child's environment only, never argv. */
async function postGateReviewEvent(token: string, pr: number, headSha: string, event: string, body: string): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PER_REPO_ACTIVE: '1', GH_TOKEN: token }
  try {
    await execFileAsync(
      'gh',
      ['api', '-X', 'POST', `repos/${REPO}/pulls/${pr}/reviews`, '-f', `event=${event}`, '-f', `commit_id=${headSha}`, '-f', `body=${body}`, '--silent'],
      { env, timeout: 30_000 },
    )
  } catch (e) {
    throw new Error(describeGhFailure(e).split(token).join('[redacted]'))
  }
}

/**
 * THE one function in orchestrator/, scripts/ and .github/ that writes an
 * APPROVE review event (#3868). Reachable only through
 * `submitGateReviewAs` (identity-checked) via `defaultGateReviewIo().approve`.
 * The one other approval the repo can post is Dependabot auto-approve's
 * `llamenos-auto` approval in `.github/workflows/dependabot-auto-approve.yml`;
 * both are named in the rail, and a third APPROVE site fails it.
 */
async function postApproveReview(token: string, pr: number, headSha: string, body: string): Promise<void> {
  await postGateReviewEvent(token, pr, headSha, 'APPROVE', body)
}

/** The live io: the code-owner credential from the operator's keyring, the
 *  same identity resolution the comment-review recovery uses. */
export function defaultGateReviewIo(): GateReviewIo {
  const base = defaultCommentReviewIo()
  return {
    tokenFor: base.tokenFor,
    resolve: base.resolve,
    approve: postApproveReview,
    requestChanges: (token, pr, headSha, body) => postGateReviewEvent(token, pr, headSha, 'REQUEST_CHANGES', body),
  }
}

/** The APPROVE body: names the PASS evidence, so an approval is never a bare
 *  rubber stamp — it says which verdict covers this head. */
export function gateApproveBody(via: string, headSha: string): string {
  return `${GATE_REVIEW_PREFIX} a PASS covers this head (\`${headSha}\`) and its review set — ${via}. ` +
    'No outstanding blocking findings. Approved as code owner by the mechanical gate predicate (#3868).'
}

/** The REQUEST_CHANGES body: carries the fleet reviewer's findings verbatim,
 *  framed as the code owner's objection so GitHub blocks the merge. */
export function gateChangesBody(findings: string, headSha: string): string {
  return `${GATE_REVIEW_PREFIX} the review of this head (\`${headSha}\`) found blocking defects — requesting changes as code owner ` +
    `so the merge is blocked until they are addressed (#3868).\n\n${findings}`
}
