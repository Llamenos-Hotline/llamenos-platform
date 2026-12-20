import ignore, { type Ignore } from 'ignore'
import { checkHalt } from './killswitch.js'
import { isQuotaHaltReason } from './circuit.js'
import { REPO, gh, ghJson, describeGhFailure } from './gh.js'

/**
 * `llamenos-fleet board` — the deterministic gate decision table.
 *
 * Same principle as `status.ts` (G1, see its own module comment): every fact
 * is derived live from `gh` at read time, nothing is cached, nothing is a
 * label. This module adds two things `status.ts` does not need for a single
 * item: a total classification of EVERY open PR into exactly one action, and
 * the infrastructure-vs-substantive split for a failed `fleet/review`.
 *
 * Split the same way `ci.ts`/`status.ts` are: a pure decision function
 * (`buildBoard`) that takes an already-gathered `BoardFacts` and returns a
 * `BoardView` — this is where the classification tests live, with zero
 * network — and a separate, impure gather step (`fetchBoardFacts`) that
 * turns real `gh` calls into that same `BoardFacts` shape. `board` itself
 * (cli.ts) does nothing but call gather then render; it never labels,
 * approves, merges, or re-runs anything (see the module-level "Read-only"
 * note near `renderBoard`).
 */

// ---------------------------------------------------------------------------
// Facts — exactly what `gh` can answer, nothing inferred yet.
// ---------------------------------------------------------------------------

export type CheckState = 'PASS' | 'FAIL' | 'PENDING'

/**
 * One GraphQL `CheckRun` or `StatusContext` off a PR's `commits(last:1)`
 * rollup. Today every one of `ci-status`/`fleet/verify`/`fleet/review` is a
 * genuine GitHub Actions job — see `ci.ts`'s own comment ("An Actions job
 * already IS a check run... posting a same-named status on top would be a
 * second copy") — so all three currently surface as `CheckRun`, never
 * `StatusContext`. Both shapes are still fetched and normalized here: a
 * commit status (`StatusContext`) is how an external tool (a third-party CI,
 * a status-API-only GitHub App) would post instead, and a query that only
 * read one shape would silently never see a required context implemented
 * that way — the asymmetry that let the by-hand version of this command trip
 * on `fleet/review` before this command existed. This type carries both so
 * `buildBoard` does not have to care which one any given context turns out
 * to be.
 *
 * `sha` is carried explicitly, not assumed to already equal the PR's head —
 * even though `fetchBoardFacts` always sets it from the SAME `commits(last:1)`
 * node the rollup came from (so in practice it is always the head). The
 * field exists so `buildBoard` can — and does — enforce the head-binding
 * rule ITSELF (see `checksOnHead` below) rather than trusting that whatever
 * gathered these facts already filtered correctly. That is what makes the
 * #862 regression (a `fleet/review` SUCCESS read off a stale SHA) a case
 * `buildBoard`'s own tests can pin down with nothing but a `BoardFacts`
 * literal — no mocked `gh` calls involved.
 */
export interface PrCheckContext {
  name: string
  kind: 'CheckRun' | 'StatusContext'
  sha: string
  state: CheckState
  /** CheckRun only: the run's own `startedAt` (ISO-8601). The staleness
   *  signal #1842 ages evidence with — a PASS whose run STARTED before the
   *  base branch's current head commit existed is a verdict about an older
   *  base, not about this PR against the base it claims to pass against
   *  (see `staleGreenNote`). `undefined` for a `StatusContext` (commit
   *  statuses carry no start time) and for any CheckRun whose `startedAt`
   *  the API did not return — both are treated as un-ageable, never as
   *  fresh. */
  startedAt?: string
}

export interface PrFact {
  number: number
  authorLogin: string
  isDraft: boolean
  createdAt: string
  headRefOid: string
  headRefName: string
  /** The branch the PR merges INTO — the ruleset that gates it is the one
   *  for this branch (see `BoardFacts.gates`). */
  baseRefName: string
  /** GitHub's own verdict on whether the merge button works right now —
   *  `CLEAN` | `UNSTABLE` | `HAS_HOOKS` | `BLOCKED` | `BEHIND` | `DIRTY` |
   *  `UNKNOWN` | `DRAFT`. Read as the final word on MERGE (see
   *  `classifyPr`), never as a substitute for deriving WHY. */
  mergeStateStatus: string
  /** GitHub's lazily-computed mergeability verdict — `MERGEABLE` |
   *  `CONFLICTING` | `UNKNOWN`. This is the signal #1842 is about: GitHub
   *  runs no `pull_request` workflows for a conflicted PR, so its checks
   *  freeze at whatever they were when the conflict appeared while every
   *  reader of checks keeps reporting them green. `UNKNOWN` is what the API
   *  answers until the merge commit has been computed — one query is never
   *  an answer, so `fetchBoardFactsWith` re-polls it (`resolveMergeable`)
   *  and a value that stays `UNKNOWN` is treated as UNKNOWN, never as
   *  mergeable. */
  mergeable: string
  labels: string[]
  /** `latestOpinionatedReviews(writersOnly: true)` — each writer's latest
   *  APPROVED / CHANGES_REQUESTED / DISMISSED review. Deliberately NOT
   *  `reviewDecision`: under a repository ruleset GitHub reports
   *  `reviewDecision: null` even on a PR the ruleset's code-owner rule is
   *  blocking (verified live 2026-09-25 on #970, which touches the owned
   *  `apps/worker/middleware/`), so it cannot answer "is review satisfied". */
  reviews: PrReview[]
  /** Changed paths, as far as the query's page reached — compare against
   *  `changedFiles` before treating it as the whole diff. */
  files: string[]
  /** GitHub's own count of changed files; `> files.length` means `files` was
   *  truncated and cannot prove the PR touches no code-owned path. */
  changedFiles: number
  /** Every context off `commits(last:1)`'s rollup — CheckRun and
   *  StatusContext both, unfiltered by SHA (see `PrCheckContext.sha`). */
  checks: PrCheckContext[]
  /** The PR's live `requested_reviewers` logins (user logins; team slugs).
   *  What makes the #1760 dead state decidable from facts alone: a PR whose
   *  `fleet/review` is ABSENT or `NO-VERDICT:unreviewed` and whose list is
   *  EMPTY has never had a review requested, and a push never starts one —
   *  it stays BLOCKED until somebody asks. */
  reviewRequests: string[]
}

export interface PrReview { login: string; state: string }

export interface FleetStateFact {
  halted: boolean
  haltReason?: string
  /** `true` for exactly the halt reasons `circuit.ts`'s `quotaBreaker`
   *  produces (`isQuotaHaltReason`) — never for a human-typed halt, a
   *  GitHub `halt`-labelled issue, or the plain consecutive-failures/rate
   *  breakers. */
  isQuotaHalt: boolean
}

/**
 * What the base branch's live repository ruleset demands of a PR —
 * `GET /repos/{owner}/{repo}/rules/branches/{branch}`, reduced by
 * `deriveBranchRuleset`. This repo gates `main` with a ruleset and nothing
 * else: `GET .../branches/main/protection` answers 404 "Branch not
 * protected", so anything that learns the required set from classic branch
 * protection learns nothing and falls back to a guess.
 */
export interface BranchRuleset {
  branch: string
  /** Union of every `required_status_checks` rule's contexts, in first-seen order. */
  requiredContexts: string[]
  requireCodeOwnerReview: boolean
  requiredApprovingReviewCount: number
  requireExtraApprovalForUnattributedChanges: boolean
}

/** `ok: false` is "could not learn the ruleset" — never "no rules". A board
 *  that cannot read the required set says so (CANNOT_DECIDE) instead of
 *  substituting one. */
export type RulesetFact = { ok: true; rules: BranchRuleset } | { ok: false; reason: string }

/** One CODEOWNERS line. `owners` are logins/team slugs without the `@`; an
 *  empty list is a line that un-owns what it matches (last match wins). */
export interface CodeOwnerRule { pattern: string; owners: string[] }

export type CodeOwnersFact = { ok: true; rules: CodeOwnerRule[] } | { ok: false; reason: string }

/** Everything about a base branch that gates merges into it. `codeOwners`
 *  is only gathered when the ruleset requires code-owner review, and is
 *  `undefined` otherwise. */
export interface BranchGate {
  ruleset: RulesetFact
  codeOwners?: CodeOwnersFact
}

export interface BoardFacts {
  fleet: FleetStateFact
  prs: PrFact[]
  /** Keyed by base branch name, gathered once per invocation (see
   *  `fetchBoardFactsWith`). A PR whose base has no entry is CANNOT_DECIDE. */
  gates: Record<string, BranchGate>
  /** Keyed by base branch name: the base branch HEAD commit's committer
   *  date (ISO-8601), `undefined` when it could not be read. This is what
   *  `staleGreenNote` ages a green check against (#1842). An unreadable
   *  entry silences the note — never let a failed read masquerade as
   *  "everything is fresh". */
  baseHeads: Record<string, string | undefined>
}

// ---------------------------------------------------------------------------
// Classification — every open PR lands in exactly one of these.
// ---------------------------------------------------------------------------

/**
 * `REVIEW_BLOCKED`: every required check passes but the ruleset's
 * `pull_request` rule does not — a code-owned path with no code-owner
 * approval (including the case where the author is the only owner, and
 * self-approval is impossible), too few approvals, or changes requested.
 *
 * `REQUEST_REVIEW` (#1760, #3868): every required check is green, the
 * review the ruleset needs has not been given, and `requested_reviewers` is
 * empty. A review runs only when one is requested and a push never requests
 * one, so the one remedy is requesting a review. Every such PR is named,
 * because the whole point is that these used to sit unnoticed (seven of them
 * on 2026-10-09).
 *
 * `NEEDS_FIX` covers a red required check and a CHANGES_REQUESTED review
 * alike: fix, push, and (for a review) re-request it.
 *
 * `CANNOT_DECIDE`: the facts the decision needs (the ruleset, or CODEOWNERS
 * when the ruleset requires code-owner review) could not be read. Never
 * collapsed into a guess: a decision table that guesses is worse than one
 * that says it cannot decide.
 */
/**
 * `REBASE` (#1842): the PR has a merge conflict with its base
 * (`mergeable: CONFLICTING`, or GitHub's derived `mergeStateStatus: DIRTY`).
 * GitHub runs no `pull_request` workflows for a conflicted PR — there is no
 * merge commit to run them against — so every check on it is frozen at
 * whatever it earned BEFORE the conflict appeared, and no review action can
 * ever clear the state: a `review_requested` event fires and no workflow
 * run is created (measured live on #1373, 2026-10-12). The one remedy is
 * updating the branch from the base — never a re-review, never a rerun.
 * This bucket is named BEFORE any check or review bucket, exactly because
 * the checks on such a PR are stale by construction and classifying off
 * them would report a diff from days ago as ready.
 */
export type BoardAction =
  | 'MERGE' | 'REQUEST_REVIEW' | 'REBASE'
  | 'NEEDS_FIX' | 'REVIEW_BLOCKED' | 'WAITING' | 'OPERATOR' | 'CANNOT_DECIDE'

export interface BoardRow {
  number: number
  author: string
  action: BoardAction
  headRefOid: string
  /** Names of the required contexts that are actually failing — populated
   *  only for `NEEDS_FIX`; empty for every other action. */
  failingContexts: string[]
  reason: string
}

export interface BoardView {
  fleet: FleetStateFact
  /** Sorted by action (most-actionable first — see `ACTION_ORDER`), then by
   *  PR number within an action. */
  rows: BoardRow[]
}

/** Branch name knope's own release-PR automation uses — never a fleet branch
 *  (`fleet/<lane>/<item>`), so `ci.ts`'s `laneIdFromBranch` already treats it
 *  as unscoped; this module only needs the literal name to recognise it. */
const RELEASE_BRANCH = 'release'

/**
 * GitHub's bot logins are inconsistent across surfaces: the REST API
 * typically reports `dependabot[bot]`/`github-actions[bot]`, but a live
 * `gh api graphql` query against THIS repo's own open PRs (verified
 * 2026-09-19, PR #594 authored by knope's release automation and #626/#630/
 * #831/#832 by Dependabot) shows GraphQL's `PullRequest.author.login`
 * returning the bare `github-actions` / `dependabot` — no `[bot]` suffix, no
 * `app/` prefix. All four shapes are matched, plus the two general
 * suffix/prefix patterns GitHub uses for other bot/App accounts, so a future
 * surface returning yet another format is still caught. Overinclusive on
 * purpose: the only consequence of a false positive here is asking for one
 * extra code-owner approval that `require_extra_approval_for_unattributed_
 * changes` did not actually require, never a false MERGE of unreviewed
 * bot-authored code.
 */
const KNOWN_BOT_LOGINS: ReadonlySet<string> = new Set([
  'dependabot', 'github-actions', 'app/dependabot', 'app/github-actions',
  'dependabot[bot]', 'github-actions[bot]',
])

export function isBotAuthor(login: string): boolean {
  return KNOWN_BOT_LOGINS.has(login) || login.endsWith('[bot]') || login.startsWith('app/')
}

/**
 * Pure. Reduces the raw `rules/branches/{branch}` body to the requirements
 * the board gates on. Every rule that applies to the branch is folded in —
 * `required_status_checks` contexts are UNIONED across rules (two rulesets
 * each requiring different checks means a PR needs all of them), and the
 * `pull_request` requirements take the strictest value any rule sets.
 *
 * Refuses (`ok: false`) rather than returning a thin ruleset when the body
 * is not a rule list, a `required_status_checks` entry is malformed, or no
 * rule requires any status check at all: every one of those means the board
 * does not know what GitHub will demand, and an empty required set would
 * make every PR look mergeable on checks.
 *
 * A required check's `integration_id` (a check that must come from one
 * specific GitHub App) is not modelled — only the context name is matched.
 * `mergeStateStatus` (see `classifyPr`) still refuses MERGE if GitHub
 * disagrees, and so do `require_last_push_approval` and
 * `required_review_thread_resolution`.
 */
export function deriveBranchRuleset(branch: string, raw: unknown): RulesetFact {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `rules/branches/${branch} did not return a rule list` }
  }
  if (raw.length === 0) {
    return { ok: false, reason: `no active ruleset applies to ${branch}` }
  }
  const contexts = new Set<string>()
  let requireCodeOwnerReview = false
  let requiredApprovingReviewCount = 0
  let requireExtraApprovalForUnattributedChanges = false

  for (const rule of raw as { type?: unknown; parameters?: Record<string, unknown> }[]) {
    const params = rule.parameters ?? {}
    if (rule.type === 'required_status_checks') {
      const checks = params.required_status_checks
      if (!Array.isArray(checks)) {
        return { ok: false, reason: `a required_status_checks rule on ${branch} carries no check list` }
      }
      for (const check of checks as { context?: unknown }[]) {
        if (typeof check.context !== 'string' || check.context.length === 0) {
          return { ok: false, reason: `a required_status_checks rule on ${branch} has an entry with no context name` }
        }
        contexts.add(check.context)
      }
    } else if (rule.type === 'pull_request') {
      requireCodeOwnerReview ||= params.require_code_owner_review === true
      requireExtraApprovalForUnattributedChanges ||= params.require_extra_approval_for_unattributed_changes === true
      const count = params.required_approving_review_count
      if (typeof count === 'number') requiredApprovingReviewCount = Math.max(requiredApprovingReviewCount, count)
    }
  }

  if (contexts.size === 0) {
    return { ok: false, reason: `the rules for ${branch} require no status checks — refusing to treat an empty required set as "all green"` }
  }
  return {
    ok: true,
    rules: {
      branch,
      requiredContexts: [...contexts],
      requireCodeOwnerReview,
      requiredApprovingReviewCount,
      requireExtraApprovalForUnattributedChanges,
    },
  }
}

/** Pure. CODEOWNERS text → rules, in file order. Comments and blank lines
 *  are dropped; the `@` is stripped from each owner. */
export function parseCodeOwners(text: string): CodeOwnerRule[] {
  const rules: CodeOwnerRule[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').trim()
    if (line.length === 0) continue
    const [pattern, ...owners] = line.split(/\s+/)
    if (pattern === undefined) continue
    rules.push({ pattern, owners: owners.map((o) => o.replace(/^@/, '')) })
  }
  return rules
}

const compiledPatterns = new WeakMap<CodeOwnerRule, Ignore>()

/**
 * Pure. The owners of `path`: the LAST matching rule's owners, the way GitHub
 * resolves CODEOWNERS. Matched with the `ignore` package's gitignore
 * semantics — the same syntax GitHub parses CODEOWNERS with, and the same
 * matcher `tests/orchestrator/codeowners.ts` holds the real file to — never a
 * prefix comparison (`apps/worker/lib/auth` does not own `auth.ts`).
 */
export function codeOwnersOf(rules: CodeOwnerRule[], path: string): string[] {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]
    if (rule === undefined) continue
    let matcher = compiledPatterns.get(rule)
    if (matcher === undefined) {
      matcher = ignore().add(rule.pattern)
      compiledPatterns.set(rule, matcher)
    }
    if (matcher.ignores(path)) return rule.owners
  }
  return []
}

/**
 * THE head-binding rule (see the module docstring and `PrCheckContext.sha`'s
 * own comment): every context this module ever looks at is filtered down to
 * ones bound to the PR's CURRENT `headRefOid` first. A context recorded
 * against any other commit does not exist as far as classification is
 * concerned — it is never "helpfully" reused, which is exactly the #862
 * regression (a `fleet/review` SUCCESS read off a stale SHA very nearly
 * green-lit a merge).
 */
function checksOnHead(pr: PrFact): PrCheckContext[] {
  return pr.checks.filter((c) => c.sha === pr.headRefOid)
}

/** The state of a required context on the head, or `undefined` if nothing
 *  by that name posted. Several same-named contexts (two workflows both
 *  naming a job `CodeQL`) resolve to the WORST of them — a red one is never
 *  hidden behind a green one that happened to be listed first. */
function requiredContextState(onHead: PrCheckContext[], name: string): CheckState | undefined {
  const states = onHead.filter((c) => c.name === name).map((c) => c.state)
  if (states.length === 0) return undefined
  if (states.includes('FAIL')) return 'FAIL'
  if (states.includes('PENDING')) return 'PENDING'
  return 'PASS'
}

export interface PrClassification {
  action: BoardAction
  reason: string
  failingContexts: string[]
}

/**
 * Pure. What the ruleset's `pull_request` rule still demands of this PR, as
 * human-readable blockers — empty means review is satisfied. Approvals are
 * each writer's LATEST opinionated review, the author's own never counted
 * (GitHub never lets a PR author approve their own PR).
 *
 * `needsApprovalOnly` is `true` when every blocker is a missing approval
 * that some OTHER person could give — the distinction between a PR a
 * requested review can clear and one that is stuck regardless (changes
 * requested, or the author is the only owner).
 *
 * Code-owner review is checked per changed path against the base branch's
 * CODEOWNERS: each owned path needs an approval from one of its owners. A
 * team owner (`org/team`) is never assumed satisfied — the board cannot see
 * team membership, so it refuses rather than guesses. A truncated file list
 * cannot prove the PR touches no owned path, so it blocks too.
 */
export function reviewBlockers(
  pr: PrFact, rules: BranchRuleset, codeOwners: CodeOwnerRule[] | undefined,
): { blockers: string[]; needsApprovalOnly: boolean } {
  const blockers: string[] = []
  let needsApprovalOnly = true
  const approvers = new Set(
    pr.reviews.filter((r) => r.state === 'APPROVED' && r.login !== pr.authorLogin).map((r) => r.login),
  )

  const changesRequestedBy = pr.reviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => `@${r.login}`)
  if (changesRequestedBy.length > 0) {
    blockers.push(`changes requested by ${changesRequestedBy.join(', ')}`)
    needsApprovalOnly = false
  }

  if (approvers.size < rules.requiredApprovingReviewCount) {
    blockers.push(`${approvers.size}/${rules.requiredApprovingReviewCount} required approving reviews`)
  }

  if (rules.requireCodeOwnerReview && codeOwners !== undefined) {
    if (pr.changedFiles > pr.files.length) {
      blockers.push(`only ${pr.files.length} of ${pr.changedFiles} changed files were read — cannot prove no code-owned path is touched`)
      // Nothing a review does makes the unread paths readable here.
      needsApprovalOnly = false
    }
    const unapproved = pr.files.filter((path) => {
      const owners = codeOwnersOf(codeOwners, path)
      return owners.length > 0 && !owners.some((o) => !o.includes('/') && approvers.has(o))
    })
    if (unapproved.length > 0) {
      const shown = unapproved.slice(0, 3).join(', ') + (unapproved.length > 3 ? ` (+${unapproved.length - 3} more)` : '')
      blockers.push(`code-owner review required (require_code_owner_review) for ${shown}`)
      // A path whose only owner is the author can never be approved; a path
      // owned only by teams cannot be shown approved from here, since a team
      // is never resolved to its members.
      const unclearable = unapproved.some((path) => {
        const owners = codeOwnersOf(codeOwners, path)
        return owners.every((o) => o === pr.authorLogin) || owners.every((o) => o.includes('/'))
      })
      if (unclearable) needsApprovalOnly = false
    }
  }

  if (rules.requireExtraApprovalForUnattributedChanges && isBotAuthor(pr.authorLogin) && approvers.size === 0) {
    blockers.push('bot-authored PR needs an approval (require_extra_approval_for_unattributed_changes)')
  }

  return { blockers, needsApprovalOnly }
}

/** `mergeStateStatus` values under which GitHub's merge button works:
 *  `UNSTABLE` is a failing NON-required check, `HAS_HOOKS` is a clean merge
 *  with pre-receive hooks. Every other value refuses MERGE. */
const MERGEABLE_STATES: ReadonlySet<string> = new Set(['CLEAN', 'UNSTABLE', 'HAS_HOOKS'])

function cannotDecide(reason: string): PrClassification {
  return { action: 'CANNOT_DECIDE', reason, failingContexts: [] }
}

/**
 * The one, total function every open PR passes through. Every branch below
 * returns — there is no fallthrough default, so a PR can never silently miss
 * the board the way #862's stale-SHA read did.
 *
 * The required set is `gate.ruleset` — the live ruleset for the PR's base
 * branch — and nothing else. It used to be a hardcoded
 * `['ci-status', 'fleet/verify']`, which is how #961 (`gitleaks=fail`, every
 * hardcoded context green) was classified MERGE and then refused by GitHub.
 */
export function classifyPr(pr: PrFact, gate: BranchGate): PrClassification {
  if (pr.isDraft) {
    return { action: 'OPERATOR', reason: 'draft PR — never auto-actionable', failingContexts: [] }
  }
  if (pr.headRefName === RELEASE_BRANCH && isBotAuthor(pr.authorLogin)) {
    return {
      action: 'OPERATOR',
      reason: 'knope release PR on branch "release" — cutting a release is a human decision, never automated',
      failingContexts: [],
    }
  }

  // #1842, named before ANY check or review reading: a conflicted PR's
  // checks are frozen at whatever they earned before the conflict appeared
  // (GitHub creates no workflow runs for one — verified live on #1373,
  // where a review_request emitted the event and no run followed), so no
  // bucket derived from checks or reviews can ever describe it, and no
  // review action can clear it. `mergeable` and `mergeStateStatus` are both
  // consulted: the first is the lazy per-PR verdict this issue is about,
  // the second is GitHub's derived merge-button state — either one saying
  // "conflicted" is decisive, and a persistent UNKNOWN on `mergeable` is
  // unknown, never mergeable (it simply falls through to the normal tree).
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    const signal = pr.mergeable === 'CONFLICTING' ? 'mergeable=CONFLICTING' : 'mergeStateStatus=DIRTY'
    return {
      action: 'REBASE',
      reason: `merge conflict with ${pr.baseRefName} (${signal}) — GitHub runs no workflows for a conflicted PR, ` +
        `so every check and verdict on it is stale by construction and a review request can never fire one; ` +
        `the remedy is updating the branch from ${pr.baseRefName} (llamenos-fleet integrate), never a re-review (#1842)`,
      failingContexts: [],
    }
  }

  if (!gate.ruleset.ok) {
    return cannotDecide(`the required set for ${pr.baseRefName} is unknown: ${gate.ruleset.reason}`)
  }
  const rules = gate.ruleset.rules
  let codeOwners: CodeOwnerRule[] | undefined
  if (rules.requireCodeOwnerReview) {
    if (gate.codeOwners === undefined) return cannotDecide(`the ${pr.baseRefName} ruleset requires code-owner review but CODEOWNERS was not read`)
    if (!gate.codeOwners.ok) return cannotDecide(`the ${pr.baseRefName} ruleset requires code-owner review but CODEOWNERS is unreadable: ${gate.codeOwners.reason}`)
    codeOwners = gate.codeOwners.rules
  }

  const onHead = checksOnHead(pr)
  const cheap = rules.requiredContexts
    .map((name) => ({ name, state: requiredContextState(onHead, name) }))
  const cheapFailing = cheap.filter((c) => c.state === 'FAIL')
  const cheapPendingOrMissing = cheap.filter((c) => c.state === undefined || c.state === 'PENDING')

  if (cheapFailing.length > 0) {
    return {
      action: 'NEEDS_FIX',
      reason: 'required check(s) failed',
      failingContexts: cheapFailing.map((c) => c.name),
    }
  }
  if (cheapPendingOrMissing.length > 0) {
    // "Pending" and "absent" are different facts and used to print as one
    // (#1662). A required context that is PENDING will resolve on its own; a
    // required context with no carrier at all may never arrive, because a
    // job GitHub failed to create leaves the context ABSENT rather than red
    // and the PR then reads BLOCKED with every visible check green, forever.
    // This row cannot tell which case it is — deciding that needs the head's
    // workflow runs, which this query does not fetch — so it names the two
    // groups separately and points at the command that can
    // (`llamenos-fleet missing-checks`), instead of describing an absent
    // context as "still in flight".
    const pending = cheapPendingOrMissing.filter((c) => c.state === 'PENDING').map((c) => c.name)
    const absent = cheapPendingOrMissing.filter((c) => c.state === undefined).map((c) => c.name)
    const parts: string[] = []
    if (pending.length > 0) parts.push(`still in flight: ${pending.join(', ')}`)
    if (absent.length > 0) {
      parts.push(
        `nothing posted on this head: ${absent.join(', ')} ` +
        '(if every workflow run on the head has finished, this never arrives — ' +
        'run `llamenos-fleet missing-checks --pr <n>`)',
      )
    }
    return {
      action: 'WAITING',
      reason: `required check(s) not yet green — ${parts.join('; ')}`,
      failingContexts: [],
    }
  }

  // Every required context is pass-or-skip on the current head. What is left
  // is review (#3868): GitHub's own — each writer's latest opinionated review
  // against the ruleset and CODEOWNERS — started only by requesting one.
  const { blockers, needsApprovalOnly } = reviewBlockers(pr, rules, codeOwners)
  if (blockers.length > 0) {
    const changesRequested = pr.reviews.some((r) => r.state === 'CHANGES_REQUESTED')
    if (changesRequested) {
      return {
        action: 'NEEDS_FIX',
        reason: `every required check is green, but ${blockers.join('; ')} — fix the findings, push, and re-request the review`,
        failingContexts: [],
      }
    }
    if (!needsApprovalOnly) {
      return {
        action: 'REVIEW_BLOCKED',
        reason: `every required check is green, but the ${pr.baseRefName} ruleset's review requirements cannot be met by another review: ${blockers.join('; ')}`,
        failingContexts: [],
      }
    }
    if (pr.reviewRequests.length > 0) {
      return {
        action: 'WAITING',
        reason: `review requested from ${pr.reviewRequests.join(', ')}; still owed: ${blockers.join('; ')}`,
        failingContexts: [],
      }
    }
    return {
      action: 'REQUEST_REVIEW',
      reason: `every required check is green and no review is requested, so nothing will review it — request one (${blockers.join('; ')})`,
      failingContexts: [],
    }
  }
  // Everything the board derives from the ruleset is satisfied. GitHub's
  // own mergeStateStatus is still the last word — it is what `gh pr merge`
  // obeys, and it sees requirements the board does not model. (DIRTY is
  // not handled here: it is the REBASE branch at the top of classifyPr,
  // because a conflicted PR's checks are stale by construction, #1842.)
  if (pr.mergeStateStatus === 'UNKNOWN') {
    return { action: 'WAITING', reason: 'GitHub has not computed mergeability yet (mergeStateStatus=UNKNOWN)', failingContexts: [] }
  }
  if (!MERGEABLE_STATES.has(pr.mergeStateStatus)) {
    return {
      action: 'OPERATOR',
      reason: `every ruleset requirement the board models is met, yet GitHub reports mergeStateStatus=${pr.mergeStateStatus} — a requirement the board does not model; investigate before merging`,
      failingContexts: [],
    }
  }
  return { action: 'MERGE', reason: 'every ruleset-required context is pass-or-skip on the current head and its review requirements are met', failingContexts: [] }
}

/** Most-actionable first — see `renderBoard`'s own comment for why this
 *  ordering, not alphabetical or PR-number order, is the default grouping. */
const ACTION_ORDER: readonly BoardAction[] = [
  'CANNOT_DECIDE', 'MERGE', 'REQUEST_REVIEW', 'REBASE', 'NEEDS_FIX',
  'REVIEW_BLOCKED', 'WAITING', 'OPERATOR',
]

/**
 * The #1842 evidence-aging note: a required context that is PASS on the
 * head but whose run STARTED before the base branch's current head commit
 * existed is a verdict about an older base — the stale-green shape that let
 * 36 conflicted PRs read as ready for a week. Returns the note text, or
 * `undefined` when nothing is stale (or when the base head date or the
 * check's `startedAt` is missing: un-ageable is quiet, never "fresh").
 *
 * Reports, never blocks: this repo's ruleset does not require up-to-date
 * checks (`strict_required_status_checks_policy: false`), so main moving
 * after a PR's checks ran is routine — the note is a reader's cue about
 * what the green is actually worth, and the conflicted case it was built
 * for is already hard-classified REBASE before this ever runs.
 */
export function staleGreenNote(pr: PrFact, rules: BranchRuleset, baseHeadDate: string | undefined): string | undefined {
  if (baseHeadDate === undefined) return undefined
  const onHead = checksOnHead(pr)
  const latestStartByName = new Map<string, string>()
  for (const name of rules.requiredContexts) {
    // The same worst-of-same-named resolution classification uses: a
    // context whose CURRENT verdict is red (a newer FAIL beside an older
    // PASS) is not a green anyone is trusting, and naming it "stale green"
    // would contradict the row's own failing-context list.
    if (requiredContextState(onHead, name) !== 'PASS') continue
    for (const c of onHead) {
      if (c.name !== name || c.state !== 'PASS' || c.startedAt === undefined) continue
      if (c.startedAt >= baseHeadDate) continue
      const prior = latestStartByName.get(name)
      if (prior === undefined || c.startedAt > prior) latestStartByName.set(name, c.startedAt)
    }
  }
  if (latestStartByName.size === 0) return undefined
  const detail = [...latestStartByName.entries()].map(([name, started]) => `${name} (started ${started})`).join(', ')
  return `stale green: ${detail} — older than ${pr.baseRefName}'s head commit (${baseHeadDate}); ` +
    'a green that predates the base it claims to pass against is not evidence about the current PR (#1842)'
}

/**
 * Pure: every fact `buildBoard` needs is already in `facts` — no `gh` call,
 * no filesystem read, no label read. `classifyPr` decides every PR
 * independently, and this only ages the evidence and orders the rows.
 */
export function buildBoard(facts: BoardFacts): BoardView {
  const classified = facts.prs.map((pr) => {
    const gate: BranchGate = facts.gates[pr.baseRefName]
      ?? { ruleset: { ok: false, reason: `no ruleset was gathered for base branch ${pr.baseRefName}` } }
    return { pr, gate, result: classifyPr(pr, gate) }
  })

  const rows: BoardRow[] = classified.map(({ pr, gate, result }) => {
    // #1842: age the evidence on every row, whatever its action — the note
    // is what keeps a green earned against a days-older base from reading
    // as a fresh verdict. Appended to the reason (never a separate verdict)
    // per staleGreenNote's own report-never-block comment.
    const stale = gate.ruleset.ok ? staleGreenNote(pr, gate.ruleset.rules, facts.baseHeads[pr.baseRefName]) : undefined
    const agedReason = stale === undefined ? result.reason : `${result.reason} — ${stale}`
    return {
      number: pr.number,
      author: pr.authorLogin,
      headRefOid: pr.headRefOid,
      action: result.action,
      failingContexts: result.failingContexts,
      reason: agedReason,
    }
  })

  rows.sort((a, b) => ACTION_ORDER.indexOf(a.action) - ACTION_ORDER.indexOf(b.action) || a.number - b.number)

  return { fleet: facts.fleet, rows }
}

// ---------------------------------------------------------------------------
// Rendering — read-only. `board` never labels, approves, merges, or re-runs;
// keeping the observer free of side effects is what makes it safe to run on
// every heartbeat and safe to test (see the module docstring).
// ---------------------------------------------------------------------------

function fleetLine(fleet: FleetStateFact): string {
  if (!fleet.halted) return 'fleet: not halted'
  const classifier = fleet.isQuotaHalt ? 'QUOTA' : 'consecutive-failure (or other)'
  return `fleet: HALTED — ${fleet.haltReason ?? 'unknown reason'} [${classifier}]`
}

/** Default, human-facing table: grouped by action, most-actionable first —
 *  see `ACTION_ORDER`. Never parsed by another program; see `renderBoardPorcelain`. */
export function renderBoard(view: BoardView): string {
  const lines: string[] = [fleetLine(view.fleet), '']

  for (const action of ACTION_ORDER) {
    const rows = view.rows.filter((r) => r.action === action)
    if (rows.length === 0) continue
    lines.push(`## ${action} (${rows.length})`)
    for (const r of rows) {
      const failing = r.failingContexts.length > 0 ? ` [failing: ${r.failingContexts.join(', ')}]` : ''
      lines.push(`- #${r.number} @${r.author} (${r.headRefOid.slice(0, 8)})${failing} — ${r.reason}`)
    }
    lines.push('')
  }

  if (view.rows.length === 0) lines.push('(no open pull requests)')

  return lines.join('\n').trimEnd()
}

/**
 * One unpadded, pipe-delimited row per PR and nothing else — copying
 * `status.sh`'s own `--porcelain` contract exactly, including its lesson:
 * document the field order here, in one place, and never let a caller parse
 * the padded human table instead.
 *
 * Field order: `number|action|author|headRefOid|failingContexts|reason`
 *   - `failingContexts`: comma-joined context names, empty string if none.
 *   - `reason`: any literal `|` in the reason text is replaced with `/` so a
 *     naive `split('|')` by a caller can never be thrown off by it — every
 *     reason string in this module is fleet-authored prose, never
 *     free-form GitHub text, so this never fires in practice; it exists so
 *     that stays true by construction, not by convention.
 *
 * A leading `fleet|<halted:yes/no>|<reason>|<QUOTA|OTHER>` line always comes
 * first, distinguishable by its literal `fleet` first field — the same shape
 * `dstat`'s own porcelain output does not need (it has no fleet-wide state
 * line) but this command does, per the brief.
 */
export function renderBoardPorcelain(view: BoardView): string {
  const lines: string[] = []
  const classifier = view.fleet.isQuotaHalt ? 'QUOTA' : 'OTHER'
  lines.push(['fleet', view.fleet.halted ? 'yes' : 'no', (view.fleet.haltReason ?? '').replace(/\|/g, '/'), classifier].join('|'))
  for (const r of view.rows) {
    lines.push([
      String(r.number), r.action, r.author, r.headRefOid,
      r.failingContexts.join(','), r.reason.replace(/\|/g, '/'),
    ].join('|'))
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Data acquisition — impure. Injected as `BoardFetchDeps` so this half is
// also unit-tested (a fake `graphql`/`jobSteps`), never exercised only by a
// real `gh` call.
// ---------------------------------------------------------------------------

const PR_QUERY = `
query($owner: String!, $repo: String!, $count: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: $count, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        author { login }
        isDraft
        createdAt
        headRefOid
        headRefName
        baseRefName
        mergeStateStatus
        mergeable
        labels(first: 50) { nodes { name } }
        changedFiles
        files(first: 100) { nodes { path } }
        latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { author { login } state } }
        reviewRequests(first: 50) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: 50) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      id
                      name
                      status
                      conclusion
                      startedAt
                      checkSuite { workflowRun { databaseId } }
                    }
                    ... on StatusContext {
                      context
                      state
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`.trim()

interface GqlCheckRunNode {
  __typename: 'CheckRun'
  /** The check run's GraphQL node id — what `fetchCheckRunAnnotations`
   *  reads its annotations by. */
  id?: string | null
  name: string
  status: string
  conclusion: string | null
  startedAt?: string | null
  checkSuite?: { workflowRun?: { databaseId: number } | null } | null
}
interface GqlStatusContextNode {
  __typename: 'StatusContext'
  context: string
  state: string
}
type GqlContextNode = GqlCheckRunNode | GqlStatusContextNode

interface GqlPrNode {
  number: number
  author: { login: string } | null
  isDraft: boolean
  createdAt: string
  headRefOid: string
  headRefName: string
  baseRefName: string
  mergeStateStatus: string
  mergeable: string
  labels: { nodes: { name: string }[] }
  changedFiles: number
  files: { nodes: { path: string }[] } | null
  latestOpinionatedReviews: { nodes: { author: { login: string } | null; state: string }[] } | null
  reviewRequests: { nodes: { requestedReviewer: { __typename: string; login?: string; slug?: string } | null }[] } | null
  commits: { nodes: { commit: { oid: string; statusCheckRollup: { contexts: { nodes: GqlContextNode[] } } | null } }[] }
}

interface GqlPrConnection {
  nodes: GqlPrNode[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

interface GqlResponse {
  data?: { repository?: { pullRequests?: GqlPrConnection } | null } | null
  errors?: unknown
  stderr?: string
}

/** `CheckRun.status !== 'COMPLETED'` is still running or queued — never
 *  scored pass or fail. `SKIPPED`/`NEUTRAL` both count as pass-or-skip, per
 *  the brief; every other completed conclusion (`FAILURE`, `TIMED_OUT`,
 *  `CANCELLED`, `ACTION_REQUIRED`, `STARTUP_FAILURE`, `STALE`) is a fail. */
export function normalizeCheckRunState(status: string, conclusion: string | null): CheckState {
  if (status !== 'COMPLETED') return 'PENDING'
  if (conclusion === 'SUCCESS' || conclusion === 'SKIPPED' || conclusion === 'NEUTRAL') return 'PASS'
  return 'FAIL'
}

/** `StatusState`: `EXPECTED`/`PENDING` are still running, `SUCCESS` passes,
 *  everything else (`ERROR`, `FAILURE`) fails. */
export function normalizeStatusContextState(state: string): CheckState {
  if (state === 'SUCCESS') return 'PASS'
  if (state === 'PENDING' || state === 'EXPECTED') return 'PENDING'
  return 'FAIL'
}

const BOARD_PAGE_SIZE = 20
const BOARD_PAGE_ATTEMPTS = 3

export interface BoardFetchDeps {
  /** `gh api graphql` for one page of the query above. */
  queryOpenPrs(after?: string): Promise<GqlResponse | string | undefined>
  checkFleetHalt(): Promise<{ halted: boolean; reason?: string }>
  /** `gh api repos/{REPO}/rules/branches/{branch}` — the raw rule list,
   *  every page. THROWS on failure (with the `gh` detail as the message) so
   *  a failed read can never be mistaken for an empty rule list. */
  fetchBranchRules(branch: string): Promise<unknown>
  /** The base branch's CODEOWNERS text, from the first of `.github/`, the
   *  root, and `docs/` that has one — GitHub's own lookup order. `null` when
   *   none exists; THROWS when it could not be read. */
  fetchCodeOwners(branch: string): Promise<string | null>
  /** One PR's live `mergeable` verdict (`gh pr view <n> --json mergeable`),
   *  called ONLY by `resolveMergeable` when the GraphQL answer was
   *  `UNKNOWN` — each REST read nudges GitHub to actually compute the merge
   *  commit. `undefined` on any read failure, which the caller folds back
   *  into `UNKNOWN` (unknown is never mergeable — see `PrFact.mergeable`). */
  fetchMergeable(prNumber: number): Promise<string | undefined>
  /** The base branch HEAD commit's committer date (ISO-8601), once per
   *  base branch per invocation — the yardstick `staleGreenNote` ages
   *  checks against (#1842). `undefined` on any read failure. */
  fetchBaseHeadDate(branch: string): Promise<string | undefined>
  /** Injectable delay for `resolveMergeable`'s backoff so tests do not wait
   *  real seconds. Defaults to a real `setTimeout` sleep. */
  sleep?(ms: number): Promise<void>
}

/**
 * Resolving `mergeable` properly (#1842): GitHub computes the merge commit
 * LAZILY and answers `UNKNOWN` until it has — one query is not an answer,
 * and the issue's own measurement (`mergeable` is `UNKNOWN` until GitHub is
 * asked twice) is exactly that. Poll with backoff until the verdict is
 * `MERGEABLE` or `CONFLICTING`; a verdict still `UNKNOWN` after every
 * attempt is returned as `UNKNOWN` — unknown, never mergeable.
 */
const MERGEABLE_POLL_ATTEMPTS = 4
const MERGEABLE_POLL_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000]

export async function resolveMergeable(
  deps: Pick<BoardFetchDeps, 'fetchMergeable' | 'sleep'>,
  prNumber: number,
  initial: string,
): Promise<string> {
  let value = initial
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  for (let attempt = 0; value === 'UNKNOWN' && attempt < MERGEABLE_POLL_ATTEMPTS; attempt++) {
    await sleep(MERGEABLE_POLL_BACKOFF_MS[attempt] ?? MERGEABLE_POLL_BACKOFF_MS[MERGEABLE_POLL_BACKOFF_MS.length - 1] ?? 8_000)
    value = (await deps.fetchMergeable(prNumber)) ?? 'UNKNOWN'
  }
  return value
}

function toCheckState(node: GqlContextNode): { name: string; kind: 'CheckRun' | 'StatusContext'; state: CheckState; startedAt?: string } {
  if (node.__typename === 'CheckRun') {
    return {
      name: node.name,
      kind: 'CheckRun',
      state: normalizeCheckRunState(node.status, node.conclusion),
      startedAt: node.startedAt ?? undefined,
    }
  }
  return { name: node.context, kind: 'StatusContext', state: normalizeStatusContextState(node.state) }
}

/**
 * Turns every page of `gh api graphql` open-PR results plus, for any FAILed
 * `fleet/review` CheckRun found in them, one
 * `gh api .../actions/runs/{id}/jobs` lookup and one
 * `CHECK_RUN_ANNOTATIONS_QUERY` read each, into `BoardFacts`.
 */
async function gatherGate(deps: BoardFetchDeps, branch: string): Promise<BranchGate> {
  let ruleset: RulesetFact
  try {
    ruleset = deriveBranchRuleset(branch, await deps.fetchBranchRules(branch))
  } catch (e) {
    return { ruleset: { ok: false, reason: `GET repos/${REPO}/rules/branches/${branch} failed: ${describeError(e)}` } }
  }
  if (!ruleset.ok || !ruleset.rules.requireCodeOwnerReview) return { ruleset }
  try {
    const text = await deps.fetchCodeOwners(branch)
    return { ruleset, codeOwners: { ok: true, rules: text === null ? [] : parseCodeOwners(text) } }
  } catch (e) {
    return { ruleset, codeOwners: { ok: false, reason: `reading CODEOWNERS on ${branch} failed: ${describeError(e)}` } }
  }
}

function describeError(e: unknown): string {
  return e instanceof Error && !('stderr' in e) ? e.message : describeGhFailure(e)
}

function pullRequestsFromResponse(response: GqlResponse | string | undefined): GqlPrConnection {
  if (typeof response === 'string') {
    throw new Error(`Open PR query returned no data.repository.pullRequests (response body: ${response.slice(0, 500)})`)
  }
  if (Array.isArray(response?.errors) && response.errors.length > 0) {
    const details = [`GraphQL errors: ${JSON.stringify(response.errors)}`]
    if (typeof response.stderr === 'string' && response.stderr.length > 0) details.push(`gh stderr: ${response.stderr}`)
    throw new Error(`Open PR query failed (${details.join('; ')})`)
  }
  const connection = response?.data?.repository?.pullRequests
  if (connection === undefined || connection === null) {
    const details: string[] = []
    if (typeof response?.stderr === 'string' && response.stderr.length > 0) details.push(`gh stderr: ${response.stderr}`)
    if (response?.errors !== undefined) details.push(`GraphQL errors: ${JSON.stringify(response.errors)}`)
    if (response === undefined) details.push('no response; gh stderr unavailable')
    if (details.length === 0) details.push('gh stderr unavailable')
    throw new Error(`Open PR query returned no data.repository.pullRequests (${details.join('; ')})`)
  }
  if (!Array.isArray(connection.nodes) || connection.pageInfo === undefined
    || typeof connection.pageInfo.hasNextPage !== 'boolean'
    || !(typeof connection.pageInfo.endCursor === 'string' || connection.pageInfo.endCursor === null)) {
    throw new Error('Open PR query returned malformed pullRequests nodes or pageInfo')
  }
  return connection
}

function isRetryablePrQueryError(error: unknown): boolean {
  const candidate = error as { message?: unknown; stderr?: unknown; stdout?: unknown }
  const detail = [candidate?.message, candidate?.stderr, candidate?.stdout]
    .filter((part): part is string => typeof part === 'string')
    .join('\n')
  return /\b5\d\d\b|HTTP\s+5\d\d|not valid JSON|not JSON|<html|unicorn/i.test(detail)
}

function formatPrQueryFailure(error: unknown): string {
  const candidate = error as { stdout?: unknown }
  const stdout = typeof candidate?.stdout === 'string' && candidate.stdout.length > 0
    ? `; response body: ${candidate.stdout.slice(0, 500)}`
    : ''
  return `Open PR query failed: ${describeError(error)}${stdout}`
}

async function queryOpenPrPage(deps: BoardFetchDeps, after?: string): Promise<GqlPrConnection> {
  for (let attempt = 0; attempt < BOARD_PAGE_ATTEMPTS; attempt++) {
    try {
      return pullRequestsFromResponse(await deps.queryOpenPrs(after))
    } catch (error) {
      if (attempt + 1 < BOARD_PAGE_ATTEMPTS && isRetryablePrQueryError(error)) continue
      throw new Error(formatPrQueryFailure(error), { cause: error })
    }
  }
  throw new Error('Open PR query retry loop ended unexpectedly')
}

export async function fetchBoardFactsWith(deps: BoardFetchDeps): Promise<BoardFacts> {
  const halt = await deps.checkFleetHalt()
  const fleet: FleetStateFact = { halted: halt.halted, haltReason: halt.reason, isQuotaHalt: isQuotaHaltReason(halt.reason) }

  const nodes: GqlPrNode[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  while (true) {
    const pullRequests = await queryOpenPrPage(deps, cursor)
    nodes.push(...pullRequests.nodes)
    if (!pullRequests.pageInfo.hasNextPage) break
    const nextCursor = pullRequests.pageInfo.endCursor
    if (nextCursor === null || nextCursor.length === 0 || seenCursors.has(nextCursor)) {
      throw new Error(`Open PR query pagination returned an invalid or repeated cursor: ${String(nextCursor)}`)
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }

  const prs = await Promise.all(nodes.map(async (node): Promise<PrFact> => {
    const commit = node.commits.nodes[0]?.commit
    const contextNodes = commit?.statusCheckRollup?.contexts.nodes ?? []
    const sha = commit?.oid ?? node.headRefOid
    // `mergeable` comes back UNKNOWN whenever GitHub has not computed the
    // merge commit yet — resolve it before anyone classifies off it (#1842).
    const mergeable = await resolveMergeable(deps, node.number, node.mergeable)

    const checks = contextNodes.map((n): PrCheckContext => {
      const base = toCheckState(n)
      return { name: base.name, kind: base.kind, sha, state: base.state, startedAt: base.startedAt }
    })

    return {
      number: node.number,
      authorLogin: node.author?.login ?? '(unknown)',
      isDraft: node.isDraft,
      createdAt: node.createdAt,
      headRefOid: node.headRefOid,
      headRefName: node.headRefName,
      baseRefName: node.baseRefName,
      mergeStateStatus: node.mergeStateStatus,
      mergeable,
      labels: node.labels.nodes.map((l) => l.name),
      reviews: (node.latestOpinionatedReviews?.nodes ?? [])
        .map((r) => ({ login: r.author?.login ?? '(unknown)', state: r.state })),
      files: (node.files?.nodes ?? []).map((f) => f.path),
      changedFiles: node.changedFiles,
      checks,
      reviewRequests: (node.reviewRequests?.nodes ?? [])
        .flatMap((r) => {
          const reviewer = r.requestedReviewer
          if (reviewer === null) return []
          const login = reviewer.__typename === 'Team' ? reviewer.slug : reviewer.login
          return login === undefined || login.length === 0 ? [] : [login]
        }),
    }
  }))

  // One ruleset read (and at most one CODEOWNERS read) per distinct base
  // branch, per invocation — in practice exactly one, for `main`. Held only
  // in this call's locals: the next `board` run re-reads the live ruleset,
  // because a cached ruleset is a claim about GitHub that drifts the moment
  // the operator edits it.
  const bases = [...new Set(prs.map((p) => p.baseRefName))].sort()
  const gates: Record<string, BranchGate> = {}
  for (const branch of bases) gates[branch] = await gatherGate(deps, branch)

  // One base-head read per distinct base branch — the yardstick the
  // evidence-aging note (#1842) compares every green check against.
  const baseHeads: Record<string, string | undefined> = {}
  for (const branch of bases) baseHeads[branch] = await deps.fetchBaseHeadDate(branch)

  return { fleet, prs, gates, baseHeads }
}

function defaultBoardFetchDeps(): BoardFetchDeps {
  return {
    queryOpenPrs: async (after) => {
      const [owner, repoName] = REPO.split('/')
      const args = [
        'api', 'graphql',
        '-f', `query=${PR_QUERY}`,
        '-f', `owner=${owner ?? ''}`,
        '-f', `repo=${repoName ?? ''}`,
        '-F', `count=${BOARD_PAGE_SIZE}`,
      ]
      if (after !== undefined) args.push('-f', `after=${after}`)
      let raw: string
      try {
        raw = await gh(args)
      } catch (error) {
        throw new Error(formatPrQueryFailure(error), { cause: error })
      }
      let response: GqlResponse
      try {
        response = JSON.parse(raw) as GqlResponse
      } catch (error) {
        throw new Error(`Open PR GraphQL response was not valid JSON: ${raw.slice(0, 500)}`, { cause: error })
      }
      pullRequestsFromResponse(response)
      return response
    },
    checkFleetHalt: checkHalt,
    fetchBranchRules: async (branch) => {
      const pages = JSON.parse(await gh([
        'api', '--paginate', '--slurp', `repos/${REPO}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
      ])) as unknown
      return Array.isArray(pages) ? pages.flat() : pages
    },
    fetchCodeOwners: async (branch) => {
      const [owner, repoName] = REPO.split('/')
      const out = JSON.parse(await gh([
        'api', 'graphql',
        '-f', `query=${CODEOWNERS_QUERY}`,
        '-f', `owner=${owner ?? ''}`,
        '-f', `repo=${repoName ?? ''}`,
        '-f', `github=${branch}:.github/CODEOWNERS`,
        '-f', `root=${branch}:CODEOWNERS`,
        '-f', `docs=${branch}:docs/CODEOWNERS`,
      ])) as CodeOwnersResponse
      return codeOwnersTextFrom(out)
    },
    fetchMergeable: async (prNumber) => {
      const data = await ghJson<{ mergeable?: string }>(['pr', 'view', String(prNumber), '--json', 'mergeable'], 30_000)
      return data?.mergeable
    },
    fetchBaseHeadDate: async (branch) => {
      const data = await ghJson<{ commit?: { committer?: { date?: string | null } | null } | null }>(
        ['api', `repos/${REPO}/commits/${encodeURIComponent(branch)}`],
        30_000,
      )
      return data?.commit?.committer?.date ?? undefined
    },
  }
}

/** GitHub's CODEOWNERS lookup order — `.github/`, root, `docs/` — as three
 *  aliased blob reads in one query. A missing file is a `null` object, not
 *  an error, which is what lets `fetchCodeOwners` tell "no CODEOWNERS" from
 *  "could not read it". */
export const CODEOWNERS_QUERY = `
query($owner: String!, $repo: String!, $github: String!, $root: String!, $docs: String!) {
  repository(owner: $owner, name: $repo) {
    github: object(expression: $github) { ... on Blob { text } }
    root: object(expression: $root) { ... on Blob { text } }
    docs: object(expression: $docs) { ... on Blob { text } }
  }
}
`.trim()

export interface CodeOwnersResponse {
  data?: { repository?: { github: { text?: string } | null; root: { text?: string } | null; docs: { text?: string } | null } | null } | null
  errors?: unknown
}

/** Pure. The CODEOWNERS text GitHub would use — first of `.github/`, root,
 *  `docs/` — out of a `CODEOWNERS_QUERY` response; `null` when none of the
 *  three exists. THROWS when the response has no repository, so an
 *  unreadable answer is never mistaken for "this branch has no owners". */
export function codeOwnersTextFrom(out: CodeOwnersResponse): string | null {
  const repo = out.data?.repository
  if (repo === undefined || repo === null) throw new Error(`CODEOWNERS query returned no repository${out.errors ? `: ${JSON.stringify(out.errors)}` : ''}`)
  return repo.github?.text ?? repo.root?.text ?? repo.docs?.text ?? null
}

export async function fetchBoardFacts(): Promise<BoardFacts> {
  return fetchBoardFactsWith(defaultBoardFetchDeps())
}

/** Wired into `cli.ts`'s `HANDLERS`. `--porcelain` anywhere in argv selects
 *  the machine-readable form; everything else prints the grouped table. */
export async function runBoard(args: string[], deps: BoardFetchDeps = defaultBoardFetchDeps()): Promise<number> {
  const facts = await fetchBoardFactsWith(deps)
  const view = buildBoard(facts)
  const porcelain = args.includes('--porcelain')
  process.stdout.write((porcelain ? renderBoardPorcelain(view) : renderBoard(view)) + '\n')
  return 0
}
