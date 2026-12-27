import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { UNSCOPED_LANE_ID, type Lane } from './config.js'
import type { VerifyInput, VerifyReport } from './verify.js'
import { changedFilesFrom } from './verify.js'
import { finalLine, outOfScopeFindings, type PrClaim, type SecondOpinionInput, type SecondOpinionResult, type EngineFailureKind, type PartialReview } from './review.js'
import { join } from 'node:path'
import {
  buildGateTrace, fragmentValidationLines, laneScopeDeltaLines, reviewLanesLines, trustSnapshotLines,
} from './trace.js'
import { type ReviewerProfile, type ReviewerResolution } from './specialist.js'
import { approves, buildReviewPayload, type ReviewPayload } from './review-findings.js'
import {
  CRYPTO_SECURITY_REVIEWER_AGENT, FABLE_PASS_REVIEWER, FABLE_REVIEW_MODEL, GENERAL_REVIEWER_AGENT,
  REVIEW_LABEL_PREFIX, REVIEW_PROFILES, profileMatchedFiles, profileRowForLabel,
} from './review-profiles.js'
import { reserveFableReviewPass, type FablePassReservation } from './review-budget.js'
import { KNOPE_RELEASE_BRANCH } from './roles/release.js'

const execFileAsync = promisify(execFile)

/**
 * The fleet's CI gates. `fleet/verify` is a CI job and a required check: it
 * runs on every pull request and merge group, on GitHub's runners, against
 * the PR's head commit, with no branch-name opt-out. The fleet review is NOT
 * a check (#3868): `review-ci` runs only when a review is requested, and its
 * outcome is ONE GitHub pull-request review that the ruleset's code-owner
 * rule counts — or, with no verdict, nothing at all.
 *
 * What stops a merge is GitHub. A previous design decided "may this merge?"
 * in-process and then ran the merge itself; GitHub knew nothing about it, so
 * anyone could merge a fleet PR on the repo's own CI alone, which is what
 * happened to the fleet's first live PR (#662).
 *
 * THE INVARIANT: **the gate never executes code from the commit it judges —
 * it reads it.** The jobs run this orchestrator from a trusted tree (the
 * PR's base for `fleet/verify`'s gate steps, the default branch for the
 * review), installed from that tree's lockfile with `--ignore-scripts`. The
 * head commit is fetched as an object and extracted with `git archive | tar`
 * into a directory with no `.git` — files, never a checkout, never a module
 * path. Two named files are the exception, both fetched by `fleet-verify.yml`
 * from the commit its own YAML came from and both owned like that YAML: the
 * `gh-read.sh` retry helper and the pinned Bun installer (#4111).
 *
 * The first version of this design checked out the head and ran
 * `bun install` plus the CLI from it. A PR editing `package.json` (an
 * install script) or `bun.lock` (a postinstall) therefore got arbitrary
 * execution inside both gate jobs BEFORE any verdict was computed — enough
 * to force exit 0 on both and to read the review key out of the runner's
 * HOME. The judge was running the defendant's code; the review caught it.
 *
 * Nothing here posts a commit status. An Actions job already IS a check run
 * named after the job, and that name is what the ruleset requires — posting a
 * same-named status on top would be a second copy of the same verdict, and
 * the `statuses: write` permission it needed is exactly what makes fork PRs
 * unmergeable. These functions return a verdict; the CLI turns it into an
 * exit code and prints the reason.
 *
 * Check runs and reviews are per-commit, so the verified-commit pin the old
 * merge path enforced with a gh flag comes free: a push moves the head, the
 * new head has no green check of its own, and `require_last_push_approval`
 * asks for a fresh approval.
 */
export const VERIFY_JOB = 'fleet/verify'
/** The prefix of every line `review-ci` prints to its job log. */
export const REVIEW_LOG = 'fleet-review'
/**
 * The display name of the mandatory non-author review (`secondOpinion`),
 * which is in every review set and is never a reviewer PROFILE — profiles
 * (specialist.ts) run alongside it, never instead of it.
 */
export const GENERAL_REVIEWER = 'general'

/**
 * The fleet review runs when a review is REQUESTED from this account (#1158).
 * Requesting a review is a real, human-meaningful act that already means
 * "look at this now"; the `review` LABEL it replaces never meant that, which
 * is why release PRs could never satisfy the gate at all (#1114) — nothing
 * labelled them.
 */
export const REVIEW_REQUEST_LOGIN = 'llamenos-auto'

/** The operator's own login. Accepted on the knope release PR, and on any PR
 *  `REVIEW_REQUEST_LOGIN` itself authored — see `reviewTriggerLogins`. */
export const RELEASE_REVIEW_REQUEST_LOGIN = 'rhonda-rodododo'

export interface ReviewRequestEvent {
  /** `github.event_name`. */
  eventName: string
  /** `github.event.action` — which `pull_request` action fired. The event
   *  NAME alone cannot tell `review_requested` from `synchronize`, and the
   *  two mean opposite things here: one asks for a review, the other only
   *  moves the head under one already given. */
  action?: string | undefined
  /** `github.event.requested_reviewer.login` — `undefined` when the request
   *  named a TEAM (`requested_team`) rather than a user, and on every event
   *  that is not `review_requested`. */
  requestedReviewer: string | undefined
  /** `github.event.requested_team.slug` — set INSTEAD of `requestedReviewer`
   *  when the request named a team. Never a trigger (see `reviewRequestFor`);
   *  carried only so the refusal can say so, rather than a team request
   *  failing with advice that never mentions it. */
  requestedTeam?: string | undefined
  /** The PR's AUTHOR, who can never be its trigger (see
   *  `reviewTriggerLogins`): `github.event.pull_request.user.login`. Absent
   *  only narrows: with no author the stand-in route below stays shut, and a
   *  request for `REVIEW_REQUEST_LOGIN` rests on GitHub's own refusal to
   *  request a PR's author. */
  prAuthor?: string | undefined
  /** The PR's head branch, for the release-PR exception. */
  branch: string
}

/** GitHub logins are case-insensitive; `undefined` for an absent or blank one. */
function loginOf(raw: string | undefined): string | undefined {
  const login = (raw ?? '').trim().toLowerCase()
  return login.length === 0 ? undefined : login
}

/**
 * The users a review may be requested from to run the fleet review on THIS PR:
 * never empty, and never the PR's own author.
 *
 * `REVIEW_REQUEST_LOGIN` on every PR it did not write. On a PR it DID write,
 * GitHub refuses the request outright (422 "Review cannot be requested from
 * pull request author"), so the operator stands in for it — without that,
 * such a PR had no route to a review at all and could never merge (#1232,
 * live on #1183). The knope release PR accepts the operator as well, since
 * they are who actually reads it, whoever the release automation ran as.
 *
 * Deliberately NOT "either login, whenever it is not the author". CODEOWNERS
 * names `rhonda-rodododo` on every high-impact path, so GitHub requests that
 * login automatically when almost any PR opens; accepting it everywhere
 * would start a full model review on every dependabot PR the moment it is
 * opened. The operator counts only where the fleet's own identity cannot be
 * asked. fleet-review.yml's job `if:` pre-filters on the union of these
 * logins (`REVIEW_TRIGGER_LOGINS`), so a CODEOWNERS request for anyone else
 * never even starts a runner; this function makes the per-PR decision.
 */
export function reviewTriggerLogins(pr: Pick<ReviewRequestEvent, 'prAuthor' | 'branch'>): [string, ...string[]] {
  const author = loginOf(pr.prAuthor)
  if (author === REVIEW_REQUEST_LOGIN) return [RELEASE_REVIEW_REQUEST_LOGIN]
  if (pr.branch === KNOPE_RELEASE_BRANCH && author !== RELEASE_REVIEW_REQUEST_LOGIN) {
    return [REVIEW_REQUEST_LOGIN, RELEASE_REVIEW_REQUEST_LOGIN]
  }
  return [REVIEW_REQUEST_LOGIN]
}

/** Every login `reviewTriggerLogins` can return — the set fleet-review.yml's
 *  job `if:` pre-filters on (review-request-trigger.test.ts pins the two
 *  equal). */
export const REVIEW_TRIGGER_LOGINS = [REVIEW_REQUEST_LOGIN, RELEASE_REVIEW_REQUEST_LOGIN] as const

/** The one event that starts a fleet review (#3868): fleet-review.yml's trigger. */
export const REVIEW_REQUEST_EVENT = 'pull_request_target'
export const REVIEW_REQUEST_ACTION = 'review_requested'

/** `reviewRequestFor`'s answer: a request, or the reason this event is not one. */
export type ReviewRequestDecision =
  | { requested: true }
  | { requested: false; reason: string }

/**
 * Whether THIS event is the one asking the fleet for a review (#3868): a
 * `pull_request_target` `review_requested` naming one of this PR's trigger
 * logins (`reviewTriggerLogins`). Nothing else starts a review — not a push,
 * not a label, not a dispatch.
 *
 * A TEAM is never a trigger. GitHub refuses a request naming the PR's author
 * but accepts one naming a team the author belongs to: on #1183 the
 * operator requested `review-agent-team`, whose only member is
 * `llamenos-auto`, on a PR `llamenos-auto` wrote. Accepting teams would let
 * a PR's author ask itself for its own review.
 */
export function reviewRequestFor(e: ReviewRequestEvent): ReviewRequestDecision {
  if (e.eventName !== REVIEW_REQUEST_EVENT || (e.action ?? '').trim() !== REVIEW_REQUEST_ACTION) {
    return {
      requested: false,
      reason: `\`${e.eventName || '(no event)'}\`/\`${(e.action ?? '').trim() || '(no action)'}\` is not a review ` +
        `request — only \`${REVIEW_REQUEST_EVENT}\`/\`${REVIEW_REQUEST_ACTION}\` starts a review`,
    }
  }
  const login = loginOf(e.requestedReviewer)
  if (login === undefined) {
    const team = (e.requestedTeam ?? '').trim()
    return {
      requested: false,
      reason: team.length === 0
        ? 'this review request named no user'
        : `this review was requested from the team \`${team}\`, and a team is never a trigger — GitHub accepts ` +
          "a team request even when the PR's own author is on that team, so it cannot stand for a non-author review",
    }
  }
  const triggers = reviewTriggerLogins(e)
  if (triggers.includes(login)) return { requested: true }
  return {
    requested: false,
    reason: `\`${login}\` is not a review trigger on this PR (author \`${loginOf(e.prAuthor) ?? 'unknown'}\`, ` +
      `branch \`${e.branch}\`) — only ${triggers.map((t) => `\`${t}\``).join(' or ')} is`,
  }
}

/**
 * The raw review-request fields fleet-review.yml's review step hands over in
 * `env:`, uninterpreted — `reviewRequestFor` judges them. The one reader of
 * those variable names, so the workflow and the gate cannot disagree on one.
 * The workflow is `pull_request_target`, so the copy that sets them is the
 * default branch's — the same commit as this module.
 */
export function reviewRequestEventFromEnv(env: NodeJS.ProcessEnv, branch: string): ReviewRequestEvent {
  return {
    eventName: env['FLEET_REVIEW_EVENT_NAME'] ?? '',
    action: env['FLEET_REVIEW_EVENT_ACTION'],
    requestedReviewer: env['FLEET_REVIEW_REQUESTED_REVIEWER'],
    requestedTeam: env['FLEET_REVIEW_REQUESTED_TEAM'],
    prAuthor: env['FLEET_REVIEW_PR_AUTHOR'],
    branch,
  }
}

/**
 * A PR whose branch is not `fleet/<lane>/<item>` has no lane, so there is no
 * owned-path scope to hold it to — but NEVER-WRITE still binds everyone (no
 * PR may add a secret), and the non-author review still runs. `checkScope`
 * gives exactly that for an empty `owned` list, which is the same rail
 * guards.test.ts already asserts ("never-write binds even an unrestricted
 * lane"). Supply-chain paths are allowed and routed to security and human
 * review; branch identity never changes the mechanical verdict (#3860).
 *
 * There is deliberately no opt-out and no discriminator. An earlier revision
 * passed non-fleet branches trivially, which was wrong twice over: the user's
 * policy is green CI plus a non-author review for ALL work, and author login
 * could not have distinguished the two anyway — the fleet pushes with the
 * operator's own GitHub account.
 */
export const UNSCOPED_LANE: Lane = {
  id: UNSCOPED_LANE_ID,
  mode: 'off',
  cap: 0,
  // `verifierFor` (review.ts) resolves the PRIMARY reviewer via
  // `reviewPrimaryEngine()` regardless of this value (kimi by default since
  // the 2026-10-04 availability reorder; `FLEET_REVIEW_PRIMARY=claude` flips
  // it back; whichever engine runs first, the other is its cannot-run
  // fallback — see the comment above `verifierFor`) — this field stays
  // `claude` only because `Lane.engine` still means "who authored this",
  // and a human PR has no fleet author at all.
  engine: 'claude',
  requireLabel: '',
  vetoLabels: [],
  scope: { owned: [], notOwned: [] },
}

/**
 * The CI secret this job's `FLEET_REVIEW_API_KEY` env var reads from — kept
 * as a required repo secret for two reasons that have nothing to do with
 * authenticating the reviewer itself (see `VERIFIER_ENV_ALLOWLIST`'s doc
 * comment in review.ts: `claude` authenticates via the self-hosted runner's
 * own logged-in session under `HOME`, not this key):
 *   1. it is still the operator's explicit "review is enabled for this
 *      repo" toggle — the same UX as before #812, so absence still FAILS
 *      the job rather than skipping or passing it;
 *   2. `fleet-review.yml`'s job naming an explicit `secrets.*` reference is
 *      what keeps CodeQL's cache-poisoning query treating that job as
 *      privileged (`isPrivileged()`) and therefore out of its scope — see
 *      the "the job that executes the judged commit's code cannot be reached
 *      by a cache-write event" rail in guards.test.ts for the mechanism.
 */
export const REVIEW_KEY_ENV = 'FLEET_REVIEW_API_KEY'

/** `ok` becomes the job's exit code; `summary` is printed, and is the whole
 *  reason a reader needs for why the job is the colour it is. */
export interface CiVerdict { ok: boolean; summary: string }

/**
 * What `runReviewCi` concluded, as ONE token rather than as prose (#1230).
 *
 * The job's exit code carries only pass/fail, and `summary` is prose written
 * for a human — so before this existed, `fleet-review.yml` could not tell a
 * reviewer rejecting the diff from a scope refusal or an unparseable verdict
 * without reading its own log, and the "Assert this run reached a real
 * verdict" step reported every real FAIL as `review-did-not-run`. Every
 * return path of `runReviewCi` names exactly one of these; the workflow's
 * "Name this run's outcome" step maps each to its title.
 *
 *  - `pass` / `fail`: every reviewer produced a parsed verdict; `fail` if
 *    any of them rejected the diff. A FAIL alongside an UNREADABLE is still
 *    `fail` — a reviewer DID read the diff and reject it, so re-running it
 *    unchanged is not the fix.
 *  - `unreadable`: no reviewer rejected the diff, but at least one produced
 *    no verdict that could be read (or never ran).
 *  - `budget-exhausted`: a reviewer spent its whole turn budget without
 *    reaching a verdict, and nothing could be salvaged from it either.
 *  - `incomplete` (#3226): a reviewer stopped before it had read the whole
 *    diff (its transcript proves it — `diff-unread`/`brief-unread`), on a
 *    wall clock or a turn count rather than on a finding. A HOLD: it names no
 *    defect, so it is never `fail`, and re-requesting the same diff is not the
 *    whole remedy — a diff past one session's reach is reviewed in chunks
 *    (`REVIEW_CHUNK_MAX_PARTS`, review-diff.ts).
 *  - `verdict-missing` (#3226): a reviewer read the WHOLE diff and wrote a
 *    review that ended without a `VERDICT:` line, and a re-ask for it gave
 *    none. Also a hold, and the reading is done — the summary says so.
 *  - `partial-fail` / `partial-pass`: a reviewer ran out of turns, and the
 *    salvage call recovered what it HAD concluded (review.ts's
 *    `PartialReview`). Both are printed and neither posts a review: both
 *    carry `verdict: 'UNREADABLE'`. `partial-pass` is "nothing wrong in the
 *    part I read", which is not the claim a PASS makes.
 *  - `scope`: the mechanical pre-check refused the diff — secret material, a
 *    fragment that fails its checks, or a check that could not run — so no
 *    reviewer was asked. (A trust-anchor change is not among them since #3189:
 *    that review moved to the release boundary.)
 *  - `review-set-unresolved`, `review-disabled`,
 *    `export-unsafe`: refused before any reviewer ran, for the reason named.
 */
export const REVIEW_CI_RESULTS = [
  'pass', 'fail', 'unreadable', 'budget-exhausted', 'incomplete', 'verdict-missing', 'partial-fail', 'partial-pass',
  'scope', 'review-set-unresolved', 'review-disabled', 'export-unsafe',
] as const
export type ReviewCiResult = (typeof REVIEW_CI_RESULTS)[number]

export interface ReviewCiVerdict extends CiVerdict { result: ReviewCiResult }

/**
 * `realDispatch` (cli.ts) builds every fleet branch as `fleet/<lane>/<item>`.
 * ONE regex for that grammar, used by everything that reads a fleet branch —
 * deriving the lane (CI, to load its real scope) and the item (cli.ts, to
 * link the PR to its issue) from the branch NAME rather than from a label, a
 * ledger row, or a worker's own status report, which is the only source that
 * is both authoritative and available with no state of its own.
 */
const FLEET_BRANCH_RE = /^fleet\/([^/]+)\/([^/]+)$/

/**
 * The one WRITER of that grammar, next to the one reader. `buildArgs`
 * (engines.ts) passes this to `dispatch-one.sh --branch`, and `realDispatch`
 * (cli.ts) verifies the worktree and PR head against it — neither may spell
 * the format out itself. Issue #812: the dispatcher used to name the branch
 * after the worker (`fleet-shared-704`), which this regex does not
 * recognise, so the fleet skipped verify/review for the PR and CI treated it
 * as a non-fleet branch with no lane scope.
 *
 * Throws rather than returning a branch its own reader would reject: a lane
 * or item id containing `/` (or an empty one) would otherwise produce a
 * branch every consumer above treats as "not a fleet branch".
 */
export function fleetBranchFor(laneId: string, itemId: string): string {
  const branch = `fleet/${laneId}/${itemId}`
  if (laneIdFromBranch(branch) !== laneId || itemIdFromBranch(branch) !== itemId) {
    throw new Error(`lane "${laneId}" / item "${itemId}" cannot form a fleet branch (fleet/<lane>/<item>)`)
  }
  return branch
}

export function laneIdFromBranch(branch: string): string | undefined {
  return FLEET_BRANCH_RE.exec(branch)?.[1]
}

/**
 * The pre-#812 branch spelling (`fleet-<lane>-<item>`, same grammar the
 * worker NAME and tmux session use — see `nameFor` in cli.ts). Some PRs
 * opened before #812's fix still live on it. Issues
 * #705/#724/#729/#775/#784/#785 each burned three worker attempts
 * rediscovering a PR that was already open and simply waiting on the review
 * gate; a pre-dispatch "does an open PR already exist" check that only
 * looked at the canonical `fleet/<lane>/<item>` grammar would miss every one
 * of them. Never used to WRITE a branch — only to check whether one already
 * has an open PR before dispatching a brand new worker attempt.
 */
export function legacyFleetBranchFor(laneId: string, itemId: string): string {
  return `fleet-${laneId}-${itemId}`
}

export function itemIdFromBranch(branch: string): string | undefined {
  return FLEET_BRANCH_RE.exec(branch)?.[2]
}

/**
 * The out-of-scope findings a reviewer reported, rendered for the run's own
 * summary — or `undefined` when there are none, which is the common case.
 * The reviewer's full text, findings and all, is in the posted review's body;
 * this banner puts the ones a human must file as issues at the top of the
 * job log too (#1664).
 *
 * WHY NOT AUTO-FILE AN ISSUE. It was considered and rejected on two grounds.
 * First authority: this process holds `pull-requests: read` and cannot write
 * to GitHub at all — on purpose, because it runs a model next to the review
 * key. Giving it `issues: write` to file a model's unreviewed prose would
 * widen the one boundary that makes the review job safe to hold that key, to
 * buy a convenience. Second accuracy: these are model findings nobody has
 * triaged, in a PUBLIC repository, and an auto-filed issue per review run is
 * a backlog of unverified claims that nobody owns. A human reading the review
 * and filing the real ones keeps the triage step where triage belongs.
 */
export function outOfScopeSummary(
  entries: readonly { reviewer: string; findings: readonly string[] }[],
): string | undefined {
  const withFindings = entries.filter((e) => e.findings.length > 0)
  const total = withFindings.reduce((n, e) => n + e.findings.length, 0)
  if (total === 0) return undefined
  const lines = withFindings.flatMap((e) => e.findings.map((f) => `- ${e.reviewer}: ${f}`))
  return `${total} OUT-OF-SCOPE FINDING${total === 1 ? '' : 'S'} — present at the base commit, not introduced ` +
    'by this diff, and so NOT grounds for rejecting it (#1664). This PR cannot fix them in scope; ' +
    'file each one as its own issue so it does not die with this run.\n\n' +
    `${lines.join('\n')}`
}

/** The one line `parseVerdict` judged — the reviewer's final non-empty line,
 *  selected by the same function (`finalLine`), so the printed summary and the
 *  job's exit code can never name different verdicts. Never an invented
 *  summary and never a search of its own. */
export function verdictSummary(text: string): string {
  return finalLine(text) ?? '(no reviewer output)'
}

export interface CiContext {
  /** The PR's HEAD branch name — `github.head_ref`. Used only to derive the
   *  lane; it is a NAME, never something that gets checked out. */
  branch: string
  /** The BASE checkout: trusted git history, trusted orchestrator code,
   *  trusted `node_modules`. Every decision is computed from here. */
  repoDir: string
  /** `git archive <headSha> | tar -x` of the commit under judgement — its
   *  files, with no `.git` and nothing executed. */
  headDir: string
  /** LHS of the diff range: the commit the PR is based on. */
  baseSha: string
  /** RHS of the diff range: the commit under judgement, fetched into the
   *  base checkout as an object. */
  headSha: string
  /** For the reviewer's prompt only. */
  pr: string
}

export interface CiDeps {
  ctx: CiContext
  lanes(): Promise<Lane[]>
  verify(input: VerifyInput): Promise<VerifyReport>
  /** Injected so the export-not-a-checkout invariant below is testable
   *  without a filesystem. */
  pathExists(p: string): boolean
  /** The job log — the durable record of what the gate saw. */
  log(msg: string): void
}

export type VerifyCiDeps = CiDeps

export interface ReviewCiDeps extends CiDeps {
  /** `undefined`/empty when the repo secret is not configured. */
  apiKey: string | undefined
  prDiff(): Promise<string>
  secondOpinion(input: SecondOpinionInput): Promise<SecondOpinionResult>
  /**
   * `decideReviewSet`, wired to a LIVE read of the PR — decided HERE, from
   * scratch, never handed in.
   *
   * An earlier revision of #1158 had the gate step resolve the set once and
   * pass it to this one through a `FLEET_REVIEW_PROFILES` env var. That was
   * a fail-open: on a `pull_request` event the workflow file is the PR's
   * OWN copy, so a PR could set that variable to the empty string and the
   * crypto reviewer would silently never run — and the resulting
   * general-only PASS would approve a PR whose review set nobody ran. Base code decides what to review, or the decision is
   * the defendant's to make.
   */
  reviewSet(changedFiles: readonly string[]): Promise<ReviewSetDecision>
  resolveProfile(name: string): Promise<ReviewerResolution>
  /**
   * `stripReviewerControlFiles` (review.ts) over the export, awaited ONCE
   * before any reviewer starts. Required, not optional: it is a security
   * control, and an unwired one would be a silent fail-open.
   *
   * `secondOpinion` strips the snapshot itself on the CI path, which was
   * enough while it was the only reader. It is not enough now that profiles
   * read the SAME directory concurrently (#1158) — a strip racing a reader
   * is a reader that may see `.claude/`, `AGENTS.md` or a symlink out of the
   * export, which is exactly what the strip exists to prevent. Hoisting it
   * here makes the ordering a fact rather than a timing accident;
   * `secondOpinion`'s own strip then finds nothing left to do.
   */
  stripExport(dir: string): Promise<void>
  /**
   * Exports the DIFF RANGE'S BASE as a second read-only tree, from the base
   * checkout (`ctx.repoDir`, trusted git history) at `ctx.baseSha`. The
   * reviewer gets it as context and never as the thing under judgement —
   * review.ts's `reviewFilesSection` explains why that second tree is a
   * TURN-BUDGET fix: a symbol this diff removes is absent from the head tree
   * by definition, so "what used to reference it" is unanswerable from the
   * head alone and a reviewer asking it greps until its budget ends (#1485).
   *
   * OPTIONAL, and the one dependency here that is deliberately allowed to
   * fail soft. If it is unwired or throws, the review runs exactly as it did
   * before this existed: one tree, one grant, a prompt that names only the
   * head. Missing CONTEXT is a worse review; missing a security control
   * (`stripExport`) is an unsafe one. Only the second may stop the gate.
   */
  exportBase?(repoDir: string, sha: string): Promise<{ dir: string; cleanup(): Promise<void> }>
  /**
   * The PR's own stated intent — title and body — read LIVE from the PR, for
   * the `## Pull request` section of every reviewer's prompt
   * (`prClaimSection`, review.ts). `undefined` means the read FAILED, and
   * the prompt then says plainly that no claim was stated (#1696).
   *
   * OPTIONAL and fail-soft, for the same reason as `exportBase` above: a
   * missing claim is a WORSE review (the reviewer is back to judging "does
   * the diff do what the PR claims" against a bare PR number), never an
   * UNSAFE one. Only a missing security control may stop the gate.
   *
   * Read ONCE per run, so every reviewer's prompt describes the same read.
   * The reviewer judges the description too — it is told to FAIL one that
   * misstates the diff — so a corrected description is re-judged by
   * re-requesting the review.
   */
  prClaim?(): Promise<PrClaim | undefined>
  /** Runs ONE resolved profile, read-only, against the same export. The
   *  claim travels to the profile too — see `buildProfileReviewPrompt`'s own
   *  comment for why the profile half is the load-bearing one (#1696).
   *
   *  `fable`, when given, runs the profile as the crypto profile's ONE Fable
   *  pass (#3866): the model is the routing upgrade (`FABLE_REVIEW_MODEL`),
   *  the engine is claude, and the reserved weekly slot travels with it so
   *  the budget guard in `invokeVerifierEngine` honours the Fable id. */
  profileReview(
    profile: ReviewerProfile, diff: string, changedFiles: readonly string[], claim?: PrClaim, baseDir?: string,
    fable?: { model: string; slot: { week: string; slot: number } },
  ): Promise<SecondOpinionResult>
  /** Reserves the weekly Fable slot for this PR's final pass. Optional: a
   *  caller without it (tests, the operator-box loop) gets the Opus verdict
   *  with the "no Fable pass" note. Defaults to the shared-ledger reservation
   *  (`reserveFableReviewPass`, review-budget.ts). */
  reserveFableSlot?(pr: string): Promise<FablePassReservation>
  /**
   * Writes the composed GitHub review (#3868) — event, body and inline
   * comments — for fleet-review.yml's `post` job, the only holder of the
   * reviewer token, to post as ONE review. Written only for a substantive
   * verdict: no verdict, no payload, and the run fails. Optional: a caller
   * without it (tests) simply posts nothing.
   */
  publishPayload?(payload: ReviewPayload): Promise<void>
}

// ---------------------------------------------------------------------------
// The review SET — which reviews the fleet review runs for this PR (#1158).
// ---------------------------------------------------------------------------

export type ReviewSetDecision =
  /** `profiles` always starts with the general reviewer; `notes` says, per
   *  profile, why it ran (or why a label was ignored) — one line each, listed
   *  in the composed review's body. */
  | { ok: true; profiles: string[]; notes: string[] }
  | { ok: false; reason: string }

export interface ReviewSetDeps {
  /** The PR's labels, read LIVE. `undefined` means the read FAILED — never
   *  an empty list standing in for "could not look", which is the whole
   *  reason the two are different values. */
  labels: readonly string[] | undefined
  /** Every path the diff touches, from the trusted base checkout — both
   *  sides of a rename (`ciChangedFiles`). */
  changedFiles: readonly string[]
  /** `resolveReviewerLabel` against the BASE checkout's agent registry
   *  (specialist.ts), injected rather than imported so this module does not
   *  reach into the filesystem. */
  resolve(name: string): Promise<ReviewerResolution>
}

/**
 * The reviews to run — ONE loop over the reviewer-profile table
 * (`REVIEW_PROFILES`, review-profiles.ts), and nothing else (#3866).
 *
 * Paths select: the general reviewer always runs; security, crypto and
 * supply-chain join when the diff touches their paths. Prose NEVER selects —
 * the old description keyword scan spent the scarce crypto reviewer on
 * test-only diffs whose Evidence section quoted a run output (#3735). A
 * `review:*` label adds a profile, except `review:crypto` on a diff with no
 * crypto path: that is ignored, and the note says so.
 *
 * Fail CLOSED, every direction, because the alternative is a PR that looks
 * reviewed and was not: unreadable labels, an unknown `review:*` label, an
 * unknown profile, an unreadable agent registry — each REFUSES, and the run
 * fails with no review posted. None of them may become "no review needed".
 *
 * The general reviewer is not resolved here: it runs through `secondOpinion`
 * with `VERIFIER_BRIEF`, whose role text is loaded from the SAME
 * `general-reviewer.md` definition in the trusted base checkout (review.ts,
 * one source — #3866 gate F4) with the shared contracts appended in code. It
 * is not routed through `resolveProfile` because it always runs and needs no
 * label/path selection, but its instructions come from the registry file just
 * as every specialist's do, and a missing definition fails the brief closed.
 */
export async function decideReviewSet(deps: ReviewSetDeps): Promise<ReviewSetDecision> {
  if (deps.labels === undefined) {
    return {
      ok: false,
      reason: 'the PR\'s labels could not be read, so the reviews it asks for are unknown — ' +
        'refusing to treat an unreadable worklist as an empty one',
    }
  }
  const reviewLabels = deps.labels.filter((l) => l.startsWith(REVIEW_LABEL_PREFIX))
  for (const label of reviewLabels) {
    if (profileRowForLabel(label) === undefined) {
      const known = REVIEW_PROFILES.flatMap((r) => r.label === undefined ? [] : [r.label])
      return {
        ok: false,
        reason: `the "${label}" label names no reviewer profile — known review labels: ${known.join(', ')}`,
      }
    }
  }
  const profiles: string[] = []
  const notes: string[] = []
  for (const row of REVIEW_PROFILES) {
    const matched = profileMatchedFiles(row, deps.changedFiles)
    const byLabel = row.label !== undefined && reviewLabels.includes(row.label)
    if (row.agent === CRYPTO_SECURITY_REVIEWER_AGENT && byLabel && matched.length === 0) {
      notes.push('review:crypto label ignored: the diff touches no crypto path, so the encryption-critical ' +
        'reviewer does not run on it (a label never spends the scarce model alone)')
      continue
    }
    if (row.paths.length > 0 && matched.length === 0 && !byLabel) continue
    if (row.agent === GENERAL_REVIEWER_AGENT) {
      profiles.push(row.agent)
      notes.push(`${row.agent} (engine dial): always runs — the non-author general review`)
      continue
    }
    const resolved = await deps.resolve(row.agent)
    if (!resolved.ok) {
      return {
        ok: false,
        reason: byLabel && matched.length === 0
          ? `the "${row.label}" label asks for a review that cannot be run: ${resolved.reason}`
          : `this PR's changed paths ask for the "${row.agent}" review, which cannot be run: ${resolved.reason}`,
      }
    }
    const why: string[] = []
    if (matched.length > 0) why.push(`required by changed paths: ${matched.join(', ')}`)
    if (byLabel) why.push(`requested by label ${row.label}`)
    profiles.push(row.agent)
    notes.push(`${row.agent} (${resolved.profile.model ?? 'engine dial'}): ${why.join('; ')}`)
  }
  return { ok: true, profiles, notes }
}

/**
 * The lane the branch names, which only decides who is asked to review. A
 * branch that names no lane, an unknown one or a scope-only fragment (#2600)
 * is judged as `UNSCOPED_LANE`, like anything else: no verdict depends on a
 * PR's lane (#3860).
 */
async function resolveLane(deps: CiDeps): Promise<Lane> {
  const laneId = laneIdFromBranch(deps.ctx.branch)
  if (laneId === undefined) return UNSCOPED_LANE
  return (await deps.lanes()).find((l) => l.id === laneId && l.scopeOnly !== true) ?? UNSCOPED_LANE
}

/**
 * The supervisor's explicit queue-admission signal (#1894). The queue guard
 * step in `.github/workflows/fleet-verify.yml` rejects a merge_group entry
 * for any fleet-dispatched PR (`fleet/<lane>/<item>` branch) that carries
 * neither an armed auto-merge NOR this label — the two ways the supervisor,
 * and only the supervisor, sends a fleet PR to the queue
 * (`enableAutoMerge` in cli.ts; the label, applied by hand). The label
 * string is duplicated byte-for-byte in that workflow step's bash, and
 * tests/orchestrator/queue-guard-merge-group.test.ts pins the two to agree:
 * a rename here without a rename there would make the supervisor's
 * clearance invisible to the guard and eject its own merges.
 */
export const QUEUE_CLEARED_LABEL = 'queue-cleared'

/**
 * Asserted, never assumed. A `.git` inside the head directory means someone
 * changed the workflow to CHECK OUT the commit under judgement instead of
 * exporting it — restoring exactly the hole this design closed, silently and
 * with both jobs still green. Refusing here makes that edit fail loudly on
 * its own PR.
 */
export function headDirRefusal(deps: Pick<CiDeps, 'ctx' | 'pathExists'>): CiVerdict | undefined {
  if (!deps.pathExists(join(deps.ctx.headDir, '.git'))) return undefined
  return {
    ok: false,
    summary: `refusing to judge: ${deps.ctx.headDir} contains a .git — the commit under ` +
      'judgement must be exported as data (git archive), never checked out',
  }
}

/** The diff range, taken entirely inside the trusted base checkout. */
function rangeFor(ctx: CiContext): Pick<VerifyInput, 'worktree' | 'base' | 'branch'> {
  return { worktree: ctx.repoDir, base: ctx.baseSha, branch: ctx.headSha }
}

function supplyChainReviewLines(report: Pick<VerifyReport, 'supplyChainReview'>): string[] {
  const review = report.supplyChainReview
  return review === undefined ? [] : [`- supply-chain review required: ${review.files.join(', ')} — ${review.reason}`]
}

/** `fleet/verify` — scope, impact, and diff-targeted tests against
 *  `origin/main...HEAD`. */
export async function runVerifyCi(deps: VerifyCiDeps): Promise<CiVerdict> {
  const refusal = headDirRefusal(deps)
  if (refusal !== undefined) return refusal

  const lane = await resolveLane(deps)

  // PHASE 1 — trusted only. git runs in the base checkout; scope, never-write
  // and impact are pure functions over the file list it returns. No code from
  // the commit under judgement has executed, or can, at this point.
  const gate = await deps.verify({
    ...rangeFor(deps.ctx), lane, allLanes: await deps.lanes(), skipTests: true,
  })
  deps.log(`gate (no code from the commit under judgement executed): ${buildGateTrace({ report: gate })}`)
  if (!gate.passed) {
    return {
      ok: false,
      summary: [
        buildGateTrace({ report: gate }), ...gate.reasons.map((r) => `- ${r}`), ...reviewLanesLines(gate),
        ...supplyChainReviewLines(gate), ...fragmentValidationLines(gate), ...laneScopeDeltaLines(gate), ...trustSnapshotLines(gate),
      ].join('\n'),
    }
  }

  // PHASE 2 — the ONLY place the judged commit's code runs, and running it is
  // unavoidable: these are its own tests. It happens AFTER the verdict above
  // was computed and printed, in a separate process, against the export — so
  // it can only AND into the result, never revise it. This job holds no
  // secrets for that code to reach.
  const withTests = await deps.verify({
    ...rangeFor(deps.ctx), lane, allLanes: await deps.lanes(), testDir: deps.ctx.headDir,
  })
  return {
    ok: withTests.passed,
    summary: [
      buildGateTrace({ report: withTests }),
      ...(withTests.testResults ?? []).map((r) => `- ${r}`),
      ...withTests.reasons.map((r) => `- ${r}`),
      ...reviewLanesLines(withTests),
      ...supplyChainReviewLines(withTests),
      ...fragmentValidationLines(withTests),
      ...laneScopeDeltaLines(withTests),
      ...trustSnapshotLines(withTests),
    ].join('\n'),
  }
}

// ---------------------------------------------------------------------------
// Composing N reviewers into ONE verdict (#1637).
// ---------------------------------------------------------------------------

/** One reviewer's contribution to a composed verdict. */
export interface ComposedReviewer {
  name: string
  verdict: 'PASS' | 'FAIL' | 'UNREADABLE'
  /** The one-line form the composed summary leads with. */
  headline: string
  /** The reviewer's own text in full. */
  text: string
  failureKind: EngineFailureKind | undefined
  partial: PartialReview | undefined
}

export interface ComposedReview {
  ok: boolean
  /** The single verdict the whole SET composes to. `PASS` only when every
   *  member passed; `FAIL` when any member substantively failed; otherwise
   *  `UNREADABLE`. */
  verdict: 'PASS' | 'FAIL' | 'UNREADABLE'
  summary: string
  result: ReviewCiResult
  results: ComposedReviewer[]
}

/**
 * THE composition rule for a review set, in ONE function: ANY FAIL FAILS,
 * and an UNREADABLE is a failure too, so a profile's verdict can never be
 * outranked by the general reviewer's PASS.
 *
 * `decideReviewSet` decides WHAT to review and this composes WHAT THEY SAID
 * (#1637); each has exactly one implementation.
 *
 * Pure: `names` positionally matches `settled`, and a REJECTED entry is that
 * reviewer's own UNREADABLE rather than an opaque crash — which is why every
 * caller must use `Promise.allSettled`, so one reviewer throwing cannot
 * discard the verdicts of the others.
 */
export function composeReviewSet(
  names: readonly string[],
  settled: readonly PromiseSettledResult<SecondOpinionResult>[],
): ComposedReview {
  const results: ComposedReviewer[] = settled.map((s, i) => {
    const name = names[i] as string
    // The general reviewer says "review unavailable"/"review misconfigured",
    // exactly as it did before this job learned to batch — that wording is
    // what an operator scans a red check for. A profile says its own name.
    const who = name === GENERAL_REVIEWER ? 'review' : name
    if (s.status === 'rejected') {
      const detail = s.reason instanceof Error ? s.reason.message : String(s.reason)
      return { name, verdict: 'UNREADABLE' as const, headline: `${who} unavailable: ${detail}`, text: detail, failureKind: undefined, partial: undefined }
    }
    const r = s.value
    // UNREADABLE and FAIL both fail, but they are different facts and the
    // summary says which: "the reviewer could not be run" is not "the
    // reviewer found a problem". Within UNREADABLE, `failureKind` draws one
    // more distinction: `'engine-misconfigured'` (a `--model`/engine id the
    // reviewer refuses outright) is a MISCONFIGURATION — a defect retrying
    // will never fix — not an AVAILABILITY problem, which is what
    // "unavailable" implies to a human reading the check. #866 hit exactly
    // this: the engine was reachable and ran, and still produced an opaque
    // `review unavailable: {"name":"UnknownError",...}` for what was,
    // underneath, a bad model id — the wrong diagnostic sent whoever read
    // it looking for an outage that was never happening.
    //
    // A PARTIAL review (review.ts's `PartialReview`) is still UNREADABLE as
    // far as the gate is concerned, but "ran out of turns" undersells it: a
    // reviewer that ran out AFTER finding something has told us a fact about
    // the code, and the headline says which part of the diff that fact
    // covers. The verdict itself is in the text's final line, which
    // `verdictSummary` picks up — stamped `VERDICT (partial):`, never
    // `VERDICT:`.
    const unreadablePrefix = r.failureKind === 'engine-misconfigured' ? `${who} misconfigured`
      : r.partial !== undefined ? `${who} ran out of turns \u2014 PARTIAL ${r.partial.verdict}, not a full review`
      : r.failureKind === 'budget-exhausted' ? `${who} ran out of turns`
      : r.failureKind === 'brief-too-large' ? `${who} brief too large`
      : r.failureKind === 'brief-unread' ? `${who} did not read the whole brief`
      : r.failureKind === 'diff-unread' ? `${who} did not finish reading the diff (a hold, not a finding)`
      : r.failureKind === 'verdict-missing' ? `${who} read the whole diff but wrote no verdict line (a hold, not a finding)`
      : `${who} unavailable`
    const headline = r.verdict === 'UNREADABLE'
      ? `${unreadablePrefix}: ${verdictSummary(r.text)}`
      : verdictSummary(r.text)
    return { name, verdict: r.verdict, headline, text: r.text, failureKind: r.failureKind, partial: r.partial }
  })

  const ok = results.every((r) => r.verdict === 'PASS')
  // A set of exactly one is the general reviewer on its own — the ordinary
  // case — and its summary is spelled EXACTLY as it was before this job
  // learned to batch, so the common check output did not change shape for a
  // feature most PRs never use. More than one gets a roll-call line first
  // (which reviewer said what, scannable without scrolling) and then every
  // reviewer's full text under its own heading.
  //
  // Out-of-scope findings (#1664) are hoisted to the TOP, directly under the
  // verdict line or roll-call — not left buried in the reviewer's prose.
  // Under `DIFF_SCOPE_CONTRACT` these are findings the reviewer judged
  // pre-existing and therefore did NOT reject for, so this is the one place a
  // GREEN check has something a human still has to act on; it has to be the
  // first thing read, not the last. When there are none — the common case —
  // `outOfScopeSummary` returns `undefined` and this output is unchanged.
  const outOfScope = outOfScopeSummary(results.map((r) => ({ reviewer: r.name, findings: outOfScopeFindings(r.text) })))
  const banner = outOfScope === undefined ? '' : `${outOfScope}\n\n`
  const summary = results.length === 1
    ? `${(results[0] as { headline: string }).headline}\n\n${banner}${(results[0] as { text: string }).text}`
    : `${results.length} reviews — ${results.map((r) => `${r.name}: ${r.verdict}`).join(', ')}\n\n${banner}` +
      results.map((r) => `### ${r.name}\n\n${r.headline}\n\n${r.text}`).join('\n\n---\n\n')
  // A substantive rejection outranks an UNREADABLE beside it: somebody DID
  // read this diff and reject it, so the outcome to report is "fix the
  // code", not "re-run the reviewer" — see `REVIEW_CI_RESULTS`.
  // A substantive FAIL still outranks everything. Among the non-FAIL
  // failures, an exhausted budget is reported as itself: it is the one whose
  // remedy is NOT "re-request" (that re-runs the same diff under the same
  // budget), so collapsing it into `unreadable` hands the reader advice that
  // cannot work.
  //
  // The two PARTIAL outcomes sit between a substantive FAIL and a bare
  // exhaustion, in that order, for the same "report the most actionable true
  // thing" reason the rest of this ladder follows. A full FAIL outranks a
  // partial one (it rests on the whole diff); a partial FAIL outranks a
  // partial PASS (a found problem outranks a narrow absence of one); and
  // both outrank `budget-exhausted`, which is the case where even the
  // salvage call came back with nothing. None of them is ever `ok`: `ok` is
  // computed above from `verdict === 'PASS'`, and a partial review's verdict
  // is UNREADABLE by construction (`toSecondOpinion`), so there is no path
  // from here to a green check — which is the point.
  const result: ReviewCiResult = ok
    ? 'pass'
    : results.some((r) => r.verdict === 'FAIL') ? 'fail'
    : results.some((r) => r.partial?.verdict === 'FAIL') ? 'partial-fail'
    : results.some((r) => r.partial?.verdict === 'PASS') ? 'partial-pass'
    : results.some((r) => r.failureKind === 'budget-exhausted') ? 'budget-exhausted'
    : results.some((r) => r.failureKind === 'verdict-missing') ? 'verdict-missing'
    : results.some((r) => r.failureKind === 'diff-unread' || r.failureKind === 'brief-unread') ? 'incomplete'
    : 'unreadable'
  // The one verdict the SET composes to. `PASS` iff `ok`, so a producer that
  // posts this can never post green on a set that did not all pass; a
  // substantive FAIL is reported as a FAIL and everything else as
  // UNREADABLE, which is the same two-way distinction `result` draws above
  // in more detail.
  const verdict = ok ? 'PASS' as const : results.some((r) => r.verdict === 'FAIL') ? 'FAIL' as const : 'UNREADABLE' as const
  return { ok, verdict, summary, result, results }
}

/**
 * The fleet review of ONE pull request (#3868), run by fleet-review.yml's
 * `review` job on a requested review, on the runner, against the exact head
 * commit from a `.git`-less snapshot the reviewers only ever READ.
 *
 * N reviews, one GitHub review (#1158). The general non-author review
 * (`secondOpinion`) always runs; every reviewer PROFILE in this run's review
 * set (`decideReviewSet`) runs CONCURRENTLY WITH it against the same export.
 * ANY FAIL FAILS, and an UNREADABLE is never a pass.
 *
 * Concurrency is `Promise.allSettled`, deliberately: one reviewer throwing
 * must not discard the verdicts of the others, and a thrown reviewer is
 * recorded as UNREADABLE for itself rather than as an opaque job crash.
 *
 * Scope is re-checked but tests are NOT re-run: `fleet/verify` runs them.
 *
 * Only a substantive set — every reviewer reached PASS or FAIL — writes the
 * review payload (`publishPayload`). Anything else writes nothing, and the
 * CLI exits non-zero so the run is visibly red; re-requesting retries.
 */
export async function runReviewCi(deps: ReviewCiDeps): Promise<ReviewCiVerdict> {
  return reviewCiVerdict(deps)
}

async function reviewCiVerdict(deps: ReviewCiDeps): Promise<ReviewCiVerdict> {
  const refusal = headDirRefusal(deps)
  if (refusal !== undefined) return { ...refusal, result: 'export-unsafe' }

  if (deps.apiKey === undefined || deps.apiKey.length === 0) {
    return {
      ok: false,
      summary: `review unavailable: ${REVIEW_KEY_ENV} is not configured on this repository`,
      result: 'review-disabled',
    }
  }
  const lane = await resolveLane(deps)

  const report = await deps.verify({
    ...rangeFor(deps.ctx),
    lane,
    allLanes: await deps.lanes(),
    skipTests: true,
  })
  if (!report.passed) {
    return {
      ok: false,
      summary: `no review requested: ${report.reasons.join('; ') || 'mechanical verification failed'}`,
      result: 'scope',
    }
  }

  // Decided HERE, in base code, from the PR's live labels and its changed
  // paths — never taken from the workflow step that invoked this process
  // (see `reviewSet`). Fails CLOSED.
  const set = await deps.reviewSet(report.changedFiles)
  if (!set.ok) return { ok: false, summary: `review set refused: ${set.reason}`, result: 'review-set-unresolved' }
  // The general reviewer runs through `secondOpinion` (the code-side brief);
  // every other selected profile is resolved against the BASE registry.
  const profiles: ReviewerProfile[] = []
  for (const name of set.profiles.filter((n) => n !== GENERAL_REVIEWER_AGENT)) {
    const resolved = await deps.resolveProfile(name)
    if (!resolved.ok) return { ok: false, summary: `review set refused: ${resolved.reason}`, result: 'review-set-unresolved' }
    profiles.push(resolved.profile)
  }

  const diff = await deps.prDiff()

  // Read ONCE and shared by every reviewer in the batch, so the generalist
  // and every profile judge the diff against the SAME stated intent.
  // Fail-soft: an unreadable claim is `undefined` and the prompt says so (see
  // `ReviewCiDeps.prClaim`).
  const claim = await deps.prClaim?.().catch(() => undefined)
  if (claim === undefined) {
    deps.log(`no PR title/body available for pr=${deps.ctx.pr} — every reviewer is told plainly that ` +
      'this PR stated no claim, rather than being shown a bare PR number as if it were one')
  }

  // ONCE, and before any reviewer starts — see `stripExport`'s doc comment
  // for why this may not be left to `secondOpinion` now that the export has
  // concurrent readers. A strip that cannot run at all fails the check:
  // handing a reviewer an unstripped tree is not a review worth having.
  try {
    await deps.stripExport(deps.ctx.headDir)
  } catch (e) {
    return {
      ok: false,
      summary: 'review unavailable: could not strip agent configuration from the PR head export — ' +
        `refusing to hand any reviewer an unstripped tree: ${e instanceof Error ? e.message : String(e)}`,
      result: 'export-unsafe',
    }
  }

  // The BASE tree, for context the head tree cannot carry (see
  // `exportBase`). `git archive | tar -x` from the base checkout, so it is
  // as `.git`-less and as non-executing as the head export; stripped by the
  // same `stripExport` for the same reason, because a commit already on the
  // base branch is trusted HISTORY, not trusted CONTENT. Best-effort
  // throughout: any failure logs and reviews without it.
  let baseExport: { dir: string; cleanup(): Promise<void> } | undefined
  if (deps.exportBase !== undefined) {
    try {
      baseExport = await deps.exportBase(deps.ctx.repoDir, deps.ctx.baseSha)
      await deps.stripExport(baseExport.dir)
    } catch (e) {
      deps.log(
        `could not export the base tree at ${deps.ctx.baseSha} (reviewing with the head tree ` +
        `alone, as before): ${e instanceof Error ? e.message : String(e)}`,
      )
      if (baseExport !== undefined) {
        // A strip that failed leaves a tree no reviewer may read. Drop it
        // rather than hand it over unstripped.
        await baseExport.cleanup().catch(() => {})
        baseExport = undefined
      }
    }
  }

  // The batch. `snapshotDir`, never `worktree`: the export already exists,
  // so this job runs no git and creates nothing. Zero execution of the
  // judged commit's code anywhere in this job — which is what lets it hold
  // the key, and what every reviewer in this batch inherits.
  const names = [GENERAL_REVIEWER, ...profiles.map((p) => p.agent)]
  const settled = await Promise.allSettled([
    deps.secondOpinion({
      authorEngine: lane.engine, pr: deps.ctx.pr, snapshotDir: deps.ctx.headDir,
      baseDir: baseExport?.dir, diff, report, claim,
    }),
    ...profiles.map((p) => baseExport === undefined
      ? deps.profileReview(p, diff, report.changedFiles, claim)
      : deps.profileReview(p, diff, report.changedFiles, claim, baseExport.dir)),
  ])

  const composed = composeReviewSet(names, settled)
  let results = composed.results
  let verdict: ReviewCiVerdict = { ok: composed.ok, summary: composed.summary, result: composed.result }
  const notes = [...set.notes]
  const payloadInputs = (): { reviewer: string; verdict: 'PASS' | 'FAIL'; text: string }[] =>
    results.filter((r): r is ComposedReviewer & { verdict: 'PASS' | 'FAIL' } => r.verdict !== 'UNREADABLE')
      .map((r) => ({ reviewer: r.name, verdict: r.verdict, text: r.text }))

  // ONE GitHub review, and only for a verdict every reviewer reached: an
  // UNREADABLE member means part of the set never judged the diff, so there
  // is nothing honest to post.
  let payload: ReviewPayload | undefined = results.every((r) => r.verdict !== 'UNREADABLE')
    ? buildReviewPayload(payloadInputs(), diff, notes)
    : undefined

  // THE FABLE FINAL PASS (#3866). "Final" = the run that would otherwise
  // APPROVE: fleet PRs open ready, so a "marked ready" signal would count
  // every first review as final. When the composed payload approves and the
  // crypto profile was selected, reserve ONE weekly slot and re-judge the
  // diff on Fable, adding the pass as `CF`. No slot (4/4, this PR already
  // used one, ledger unreadable): the Opus verdict stands and posts, with a
  // note — never UNREADABLE. A Fable pass that starts but gives no verdict:
  // the normal rule — nothing posted, a red run; the slot is spent, so a
  // re-request finishes on Opus. Accepted cost: fixes to Fable's findings
  // are checked by Opus only.
  const cryptoProfile = profiles.find((p) => p.agent === CRYPTO_SECURITY_REVIEWER_AGENT)
  if (approves(payload) && cryptoProfile !== undefined) {
    const reserve = deps.reserveFableSlot ?? ((pr: string) => reserveFableReviewPass({ model: FABLE_REVIEW_MODEL, pr }))
    const reservation = await reserve(deps.ctx.pr)
    if (reservation.status === 'reserved') {
      notes.push(`${FABLE_PASS_REVIEWER} (${FABLE_REVIEW_MODEL}): final pass on the run that would otherwise approve — ` +
        `slot ${reservation.slot} of ISO week ${reservation.week}`)
      let fableSettled: PromiseSettledResult<SecondOpinionResult>
      try {
        fableSettled = {
          status: 'fulfilled',
          value: await deps.profileReview(cryptoProfile, diff, report.changedFiles, claim, baseExport?.dir, {
            model: FABLE_REVIEW_MODEL, slot: { week: reservation.week, slot: reservation.slot },
          }),
        }
      } catch (reason) {
        fableSettled = { status: 'rejected', reason }
      }
      const fableComposed = composeReviewSet([...names, FABLE_PASS_REVIEWER], [...settled, fableSettled])
      results = fableComposed.results
      verdict = { ok: fableComposed.ok, summary: fableComposed.summary, result: fableComposed.result }
      payload = fableComposed.results.every((r) => r.verdict !== 'UNREADABLE')
        ? buildReviewPayload(payloadInputs(), diff, notes)
        : undefined
    } else {
      notes.push(`Fable budget spent, ran on Opus: ${reservation.status === 'refused' ? reservation.reason : 'the reserved model is not Fable'}`)
      payload = buildReviewPayload(payloadInputs(), diff, notes)
    }
  }

  // Every reviewer has finished (the batch and any Fable pass), so the base
  // tree has no readers left. Removed here rather than in a `finally`
  // wrapping the rest of this function: nothing below it reads the export,
  // and a leaked 76MB directory per review would accumulate on a long-lived
  // self-hosted runner.
  if (baseExport !== undefined) await baseExport.cleanup().catch(() => {})

  if (payload !== undefined && deps.publishPayload !== undefined) await deps.publishPayload(payload)

  return verdict
}

/** `undefined` when the workflow did not supply a branch — a CI entry point
 *  with no idea what it is judging must refuse, not guess. */
export function ciContextFromEnv(env: NodeJS.ProcessEnv, repoDir: string): CiContext | undefined {
  const branch = env['FLEET_CI_BRANCH'] ?? ''
  const headDir = env['FLEET_CI_HEAD_DIR'] ?? ''
  const headSha = env['FLEET_CI_HEAD_SHA'] ?? ''
  const baseSha = env['FLEET_CI_BASE_SHA'] ?? ''
  if (branch.length === 0 || headDir.length === 0 || headSha.length === 0 || baseSha.length === 0) return undefined
  return { branch, repoDir, headDir, headSha, baseSha, pr: env['FLEET_CI_PR'] ?? '(unknown)' }
}

/**
 * `git diff` flags that make the text a function of the two commits ALONE.
 *
 * The reviewer reads this text, split into diff parts, and the session
 * digests (`sessionInputDigests`, review-provenance.ts) hash it: a text that
 * varied with the machine would let two runs disagree about whether they
 * judged the same diff, which is the ambiguity #1170 was.
 *
 * `--full-index` is the one that was live. Without it the `index a1b2c3d..`
 * line carries blob ids abbreviated to `core.abbrev=auto`, whose width
 * grows with the clone's OBJECT COUNT: 8 hex digits below 65,536 objects, 9
 * above, so a hosted runner's fresh clone and the review box's grown one
 * could disagree about the same diff (#1170).
 *
 * The rest pin the output against a runner's own git config — prefixes,
 * colour, an external or textconv diff driver — which the operator's `HOME`
 * on the review box may set and a hosted runner never does.
 */
export const CI_DIFF_FLAGS: readonly string[] = [
  '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
]

/** Read inside the trusted base checkout, over the fetched head object.
 *  `...` (merge-base), never `..`: against a moved base the two-dot form
 *  reports files the PR never touched. Read from git, never the GitHub diff
 *  API, so a PR above that API's size ceiling is still reviewed (#3481). */
export async function ciDiff(ctx: Pick<CiContext, 'repoDir' | 'baseSha' | 'headSha'>): Promise<string> {
  const { stdout } = await execFileAsync(
    'git', ['-C', ctx.repoDir, 'diff', ...CI_DIFF_FLAGS, `${ctx.baseSha}...${ctx.headSha}`],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  return stdout
}

/**
 * The changed-file LIST, not the diff text — the reviewer-profile resolution
 * and the brief's impact section need every touched path, including a binary file's
 * (no `+++`/`---` header a text-diff scan could find). A separate `git
 * diff --name-only` call, matching `verifyMechanical`'s own (verify.ts), is
 * simpler and more robust than parsing `ciDiff`'s unified-diff text for file
 * headers — this is the same trusted base checkout either call runs in, so
 * the extra `git` invocation costs nothing in trust, only one more process.
 *
 * `--no-renames` for the same reason `verifyMechanical`'s GATE_DIFF_FLAGS
 * pins it (#3868): git's rename detection lists only the DESTINATION, so a
 * `git mv` out of a supply-chain path (a workflow into `docs/`) would hide
 * the old path from `supplyChainFiles` and from `tierFor` — the gate would
 * see a Tier 0 docs diff and conclude `low-tier` green with no security
 * review. Both paths must reach every decision, exactly as fleet/verify
 * sees them.
 */
export async function ciChangedFiles(ctx: CiContext): Promise<string[]> {
  const { stdout } = await execFileAsync(
    'git', ['-C', ctx.repoDir, 'diff', '--no-renames', '--name-only', `${ctx.baseSha}...${ctx.headSha}`],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  return changedFilesFrom(stdout)
}
