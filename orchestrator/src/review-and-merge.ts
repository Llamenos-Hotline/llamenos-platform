import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { REPO, gh, ghJson, describeGhFailure } from './gh.js'
import { GH_PR_FILES_API_CAP } from './gh-pr-files.js'
import {
  GITHUB_API, appApiRequest, checkVerdictRecorder, describeRecorderFailure, fetchAppHttp,
  githubErrorDetail, mintInstallationToken, VerdictRecorderError,
  type AppHttp, type RecorderReadiness,
} from './github-app.js'
import {
  composeReviewSet, decideReviewSet, reviewTriggerLogins, laneIdFromBranch, GENERAL_REVIEWER, REVIEW_JOB, REVIEW_RECORDED_JOB,
  REVIEW_REQUEST_LOGIN, QUEUE_CLEARED_LABEL, ciDiff, type ReviewSetDecision,
} from './ci.js'
import {
  buildProfileReviewPrompt, resolveReviewerLabel, profileEngineInputs, AGENT_REGISTRY_DIR,
  type ReviewerProfile, type ReviewerResolution,
} from './specialist.js'
import { classifyImpact, isGeneratedArtifactPath } from './impact.js'
import {
  acquireInFlight, nestedInVerification, recordAttempt,
  type AttemptClaim, type InFlightClaim,
} from './review-and-merge-guards.js'
import type { VerifyReport } from './verify.js'
import {
  buildReviewPrompt, claimDigest, exportReviewSnapshot, invokeVerifierEngine, reviewPrimaryEngine, toSecondOpinion,
  type PrClaim,
  DEFAULT_MAX_TURNS, HIGH_IMPACT_MAX_TURNS, DEFAULT_TIMEOUT_MS, HIGH_IMPACT_TIMEOUT_MS,
  type ReviewRunEngine, type SecondOpinionResult, type ReviewSnapshot,
} from './review.js'
import type { ReviewDiffPlan } from './review-diff.js'
import { REVIEW_RECORDER_APP_SLUG } from './review-app-verdict.js'
import { reviewBinding, reviewSetTag } from './review-cache.js'
import { provenanceText, type ReviewerProvenance, type VerdictProvenance } from './review-provenance.js'
import { describeCarrierRefresh, liveCarrierRefreshDeps, refreshFailedCarriers } from './review-carrier-refresh.js'
import {
  decideReviewGateAction, planGateRequestChanges, gateApproveBody, gateChangesBody, submitGateReviewAs, defaultGateReviewIo,
  readPrReviews, GATE_APPROVER_LOGIN, type CoverageResult, type PrReviewSummary,
} from './review-gate.js'
import { defaultQueueFeedDeps, reviewCoverageFor } from './queue-feed.js'

const execFileAsync = promisify(execFile)

/**
 * `llamenos-fleet review-and-merge <pr> [--merge]` — a coding-agent session
 * reviews a pull request AS the `fleet/review` check-run and records the
 * verdict. It stops there unless the caller opted in to merging (#2742); with
 * `--merge`, only once every required check (including that one) is green on
 * an unmoved head, it merges.
 *
 * **View-only by default (#2742).** Merging is one boolean, `merge`, default
 * `false`. A forgotten flag must never merge anything, every call site that
 * can merge is visible as an explicit `merge: true`, and a new call site
 * cannot inherit merge authority by accident. A view-only run says so, out
 * loud, in its outcome (`view-only`) — never by silence.
 *
 * Three more guards sit around it, each a separate failure mode of the
 * 2026-11-11 fork bomb (44,158 processes, ~4,900 of them `review-and-merge`)
 * and each in `review-and-merge-guards.ts`: it refuses to run from inside a
 * verification, refuses to process one head SHA more than a fixed number of
 * times, and refuses a second concurrent run on a PR already being processed.
 *
 * This supersedes running `fleet/review` as a GitHub Actions job
 * (`.github/workflows/fleet-review.yml`) as the PRIMARY way that check gets
 * produced. The Actions version is not deleted here — see that workflow's
 * own file header for why a repo must never have a window with no reviewer —
 * but a coding-agent session run from an operator's own terminal reviews far
 * better than a metered API call boxed into a CI job's turn/timeout budget,
 * and every attempt to hand this to CI cost this repo a PR of pure plumbing
 * (bootstrap ordering, base-ref CLI availability, skipped-vs-absent
 * semantics, label association, engine smoke tests, quota exhaustion). None
 * of that plumbing exists here: this runs on the operator's own machine, with
 * the operator's own `claude` login.
 *
 * GitHub stays the enforcer regardless of where the review ran. This file
 * posts a verdict as a real `fleet/review` check-run — the exact same
 * check-run name the Actions job posts as its own job result — attached to
 * the PR's head SHA via the real GitHub Checks API, so the repo's ruleset
 * treats it identically either way. A stray `gh pr merge` from anywhere else,
 * or a bug in this file's own merge step, cannot skip that: `runMerge` below
 * checks the SAME required-checks state GitHub itself would refuse a naive
 * merge attempt against, and refuses first, with a stated reason, rather
 * than relying on `gh pr merge` to reject afterwards.
 *
 * Every step is pure or dependency-injected (`ReviewAndMergeDeps`) so the
 * real network/process calls this needs — read the PR, export its head, run
 * the reviewer, check that a verdict CAN be recorded, record it, merge — are
 * exercised in tests as plain mocks, exactly like every other CI-adjacent
 * file in this orchestrator (`ci.ts`, `review.ts`).
 *
 * #1483 — one of those calls cannot use the operator's `gh` credentials at
 * all. The Checks API refuses a personal access token
 * (`You must authenticate via a GitHub App. (HTTP 403)`), so the verdict is
 * posted with a short-lived GitHub App installation token minted per
 * invocation by `github-app.ts`. Nothing else here uses it. Until that App
 * exists this command fails CLOSED — it refuses before spending a review
 * (`cannot-record`), or, if the post fails after one ran, says plainly that
 * the verdict is lost (`review-unrecorded`) and exits non-zero. There is no
 * PAT fallback, and `POST …/statuses` on a commit — which a PAT *would* accept — is
 * rejected permanently, because a PAT-written green status could override a
 * red check run and a review gate must fail closed.
 */

// ---------------------------------------------------------------------------
// Step 1 — freshness: does the PR's CURRENT head SHA already carry a
// successful `fleet/review` check-run?
// ---------------------------------------------------------------------------

export interface CheckRunInfo {
  id: number
  status: string
  conclusion: string | null
  /** The check run's name — the review App's verdict is believed only under `REVIEW_RECORDED_JOB`. */
  name?: string
  /** The creating app — `review-app-verdict.ts` trusts the slug, never the name. */
  app?: { slug?: string } | null
  /** The verdict's binding (`reviewBinding`) when the review App posted it. */
  external_id?: string | null
}

interface CheckRunsResponse { total_count: number; check_runs: CheckRunInfo[] }

const checkRunsPath = (sha: string, name: string) =>
  `repos/${REPO}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}`

/**
 * Reads the review App's recorded verdicts (`fleet/review/recorded`) on this
 * exact commit — never a time window, never the PR number, exactly as
 * `review-cache.ts`'s own module comment argues for its artifact cache: a
 * rebase changes the head SHA, so a stale review can never be mistaken for a
 * fresh one, and a re-run of this command on an UNCHANGED head always finds
 * what an earlier run of it already posted.
 *
 * Never the Actions `fleet/review` carrier (#3868 F1): since #3861 it
 * concludes `success` on EVERY outcome — rejected and no-verdict included —
 * so its colour is not evidence of a PASS and is not read here.
 *
 * `undefined` on any read failure (auth, network, rate limit) — `ghJson`'s
 * own contract — and `hasSuccessfulReview` below treats that identically to
 * "no check-run yet": both mean "run the engine", the same fail-safe
 * direction every other cache in this fleet takes.
 */
export async function fetchReviewCheckRuns(sha: string): Promise<CheckRunInfo[] | undefined> {
  return (await ghJson<CheckRunsResponse>(['api', checkRunsPath(sha, REVIEW_RECORDED_JOB)]))?.check_runs
}

/**
 * Whether this head already carries a PASS this command may reuse: ONLY a
 * `success` the review App recorded under `fleet/review/recorded`, BOUND to
 * the review set and description this run would judge now (#2884 — the gate
 * refuses an unbound one, `appRecordedVerdictFrom`). The binding is
 * mandatory: there is no unbound reuse, and no other author's green is a PASS
 * — the Actions carrier concludes success on a rejection too (#3868 F1). A
 * prior `failure`, `neutral` or in-progress run is never fresh, so "reuse a
 * FAIL as fresh" stays the one shape this function cannot produce.
 */
export function hasSuccessfulReview(checkRuns: CheckRunInfo[] | undefined, binding: string | undefined): boolean {
  return binding !== undefined && (checkRuns?.some((c) => c.conclusion === 'success' &&
    c.app?.slug === REVIEW_RECORDER_APP_SLUG && c.name === REVIEW_RECORDED_JOB && c.external_id === binding) ?? false)
}

// ---------------------------------------------------------------------------
// Step 2 — review: export the head, build the same prompt `secondOpinion`
// builds, run a non-author `claude` session against it read-only.
// ---------------------------------------------------------------------------

/**
 * The engine this command's reviewers run on — KIMI, and resolved through
 * `reviewPrimaryEngine()` (review.ts) rather than named as a literal here
 * (except a profile that requires claude, `profileEngineInputs`),
 * so this command and the CI gate cannot disagree about which engine
 * produces a `fleet/review` verdict. Both post the SAME check-run name
 * against the same commit; two independent engine decisions would mean the
 * check means one thing when CI produced it and another when the operator
 * did.
 *
 * #1637 moved this command OFF `claude`-with-an-`opus`-override as its
 * engine, which is what `REVIEW_AND_MERGE_FALLBACK_MODEL` below used to be
 * the whole story of. It is still a function and not a constant on purpose:
 * `FLEET_REVIEW_PRIMARY=claude` remains the operator dial, and it is the
 * dial that makes the non-authorship argument below hold on a kimi-authored
 * lane. Hard-pinning kimi here would read as stricter and would in fact
 * REMOVE the one mitigation for the only case where the reviewer and the
 * author share a vendor.
 *
 * ### How non-authorship is guaranteed once the reviewer is kimi
 *
 * Non-authorship was never a property of the model NAME, and it must not
 * become one now that the name can coincide with a lane's own:
 *
 *   - **Session independence, unconditional.** The reviewer is a separate
 *     process in a separate session with no shared context: it never sees
 *     the author's reasoning, its scratch state, its tool transcript, or
 *     its worktree. What it is handed is the PR's diff plus a `.git`-less,
 *     control-file-stripped read-only export of the head commit
 *     (`exportReviewSnapshot`, `stripReviewerControlFiles`) — the same
 *     export the CI gate hands its reviewers — under a tool profile with no
 *     shell and no edit tool (`REVIEWER_TOOLS`,
 *     `reviewer-readonly.agent.md`). A reviewer that cannot write cannot
 *     launder its own diff into a pass.
 *   - **Vendor independence, conditional — and stated as conditional.**
 *     This fleet's default authoring engine is claude at `cli.ts`'s
 *     `DEFAULT_MODEL` (`'sonnet'`), so on a default lane a kimi reviewer is
 *     a different vendor as well as a different session. A lane configured
 *     `engine: opencode` with a kimi model (`config.ts`) authors on the same
 *     vendor the reviewer now runs, and on THAT lane vendor independence is
 *     simply not available from this code — exactly as review.ts's comment
 *     above `verifierFor` already says of the gate. The honest mitigations
 *     are operational and both still exist: `FLEET_REVIEW_PRIMARY=claude`
 *     moves this command's reviewer to the other vendor outright, and
 *     `FLEET_REVIEW_KIMI_MODEL` separates the TIER within kimi. Neither is
 *     claimed here as automatic.
 *
 * The kimi reviewer takes no model id from this file: `kimiArgs` passes
 * `FLEET_REVIEW_KIMI_MODEL` when set and otherwise no `--model` at all, so
 * kimi resolves its own configured `default_model`. That is deliberate —
 * #891's finding was that a silently-defaulted provider/model id goes stale
 * under everyone's feet and then fails as something that reads like an
 * outage (the fleet's opencode provider id has been renamed twice; the
 * current one is `kimi-code-plan-global`, and the retired `kimi-for-coding`
 * fails as a fake "server error" rather than as a rejected id). Nothing in
 * this file invents one.
 */
export function reviewAndMergeEngine(): ReviewRunEngine {
  return reviewPrimaryEngine()
}

/**
 * The CLAUDE tier used only when claude actually runs here — as the
 * fallback arm after a kimi cannot-run failure, or under
 * `FLEET_REVIEW_PRIMARY=claude`. Deliberately NOT `cli.ts`'s `DEFAULT_MODEL`
 * (`'sonnet'`, what a dispatched worker authors with): on the claude arm an
 * author-tier model would review a diff with the same model family and
 * rough capability that wrote it, which is exactly the "a model reviewing
 * its own output shares its own blind spots" problem `VERIFIER_BRIEF`
 * (review.ts) opens with. `opus` is the heavier tier this fleet already
 * reserves for its other highest-stakes single-shot calls (the Planner role,
 * `cli.ts`'s `PLANNER_MODEL`) — never a guess at a new tier this codebase
 * has not already trusted with a one-shot, no-edit review.
 *
 * It is passed on EVERY invocation, kimi-primary included, because
 * `invokeVerifierEngine` consumes it only on whichever arm runs claude:
 * leaving it off would silently hand the fallback arm the authoring tier,
 * which is the quiet lapse #1637 was told not to let happen.
 */
export const REVIEW_AND_MERGE_FALLBACK_MODEL = 'opus'

export interface PrSnapshotFacts {
  headSha: string
  baseSha: string
  changedFiles: string[]
  addedLines: number
  authorLogin: string
  authorIsBot: boolean
  /** The head branch — with the author, it decides whom a review may be
   *  requested from (`reviewTriggerLogins`). */
  headBranch: string
  /** The PR's own stated intent — title and body — for the `## Pull request`
   *  section of every reviewer's prompt (`prClaimSection`, review.ts). Read
   *  in the SAME `gh pr view` as every other fact here, so the claim can
   *  never describe a different revision of the PR than the diff does
   *  (#1696). */
  claim: PrClaim
}

interface GhPrViewForReview {
  headRefOid: string
  baseRefOid: string
  headRefName: string
  author: { login: string; is_bot?: boolean }
  title?: string
  body?: string | null
}

export interface ChangedFileStat {
  path: string
  additions: number
}

/**
 * Parses `git diff --numstat -z` output. With `-z` a plain entry is
 * `<added>\t<deleted>\t<path>\0`; a rename or copy is
 * `<added>\t<deleted>\t\0<old>\0<new>\0` — the path field is empty and the
 * two paths follow as their own NUL fields. BOTH paths are kept (#3868): a
 * rename out of a supply-chain path must not hide its old path from the
 * review set. The additions belong to the new path; the old path is a
 * deletion and counts 0. `localChangedFileStats` also pins `--no-renames`,
 * so in production a rename arrives as two plain entries already — this
 * branch keeps the parser safe if that flag ever drifts. A binary file's
 * counts are `-`, read as 0 additions (as the API does).
 */
export function parseNumstatZ(out: string): ChangedFileStat[] {
  const fields = out.split('\0')
  const stats: ChangedFileStat[] = []
  for (let i = 0; i < fields.length; i++) {
    const head = fields[i]
    if (head === undefined || head === '') continue
    // Split on the first two tabs only: a path may itself contain one.
    const t1 = head.indexOf('\t')
    const t2 = head.indexOf('\t', t1 + 1)
    if (t1 < 0 || t2 < 0) continue
    const added = head.slice(0, t1)
    const path = head.slice(t2 + 1)
    const additions = added === '-' ? 0 : Number(added)
    if (path === '') {
      const from = fields[i + 1]
      const to = fields[i + 2]
      if (from !== undefined && from !== '') stats.push({ path: from, additions: 0 })
      if (to !== undefined && to !== '') stats.push({ path: to, additions })
      i += 2
    } else {
      stats.push({ path, additions })
    }
  }
  return stats
}

/**
 * Every file the PR changes against its merge base, read from this repo's own
 * object database (the caller has already fetched both ends). `...`, not
 * `..`: see `ciDiff`. `--no-renames` (#3868) so a rename lists BOTH its old
 * and new path, exactly as `ciChangedFiles` and `verifyMechanical` see them —
 * a `git mv` out of a supply-chain path must not hide the old path from the
 * review set.
 */
export async function localChangedFileStats(repoRoot: string, baseSha: string, headSha: string): Promise<ChangedFileStat[]> {
  const { stdout } = await execFileAsync(
    'git', ['-C', repoRoot, 'diff', '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', `${baseSha}...${headSha}`],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  return parseNumstatZ(stdout)
}

function snapshotFactsFrom(view: GhPrViewForReview, files: readonly ChangedFileStat[]): PrSnapshotFacts {
  return {
    headSha: view.headRefOid,
    baseSha: view.baseRefOid,
    changedFiles: files.map((f) => f.path),
    addedLines: files.reduce((n, f) => (isGeneratedArtifactPath(f.path) ? n : n + f.additions), 0),
    authorLogin: view.author.login,
    authorIsBot: view.author.is_bot === true,
    headBranch: view.headRefName,
    claim: { title: view.title ?? '', body: view.body ?? '' },
  }
}

/**
 * The PR's facts. The file list comes from the paginated REST listing, which
 * names a rename's OLD path (`previous_filename`) as well as its new one —
 * `gh pr view --json files` names only the destination, so a `git mv` out of
 * a supply-chain path would hide the old path from the review set (#3868).
 * When that listing cannot be read, or is long enough that GitHub may have
 * cut it (the REST ceiling), the list is read from the objects instead
 * (`git fetch` of both ends, then `git diff --numstat --no-renames` from the
 * merge base) — both sources name both sides of a rename, exactly as the CI
 * gate's own `ciChangedFiles` does.
 */
function readPrSnapshotFactsIn(repoRoot: string): (pr: string) => Promise<PrSnapshotFacts | undefined> {
  return async (pr) => {
    const view = await ghJson<GhPrViewForReview>(
      ['pr', 'view', pr, '--json', 'headRefOid,baseRefOid,headRefName,author,title,body'],
    )
    if (view === undefined) return undefined
    const pages = await ghJson<{ filename?: string; previous_filename?: string; additions?: number }[][]>(
      ['api', '--paginate', '--slurp', `repos/${REPO}/pulls/${pr}/files?per_page=100`],
    )
    const listed = pages?.flat()
    if (listed !== undefined && listed.length < GH_PR_FILES_API_CAP) {
      const files: ChangedFileStat[] = listed.flatMap((f) => {
        if (typeof f.filename !== 'string') return []
        const additions = typeof f.additions === 'number' ? f.additions : 0
        return [
          { path: f.filename, additions },
          ...(typeof f.previous_filename === 'string' && f.previous_filename !== ''
            ? [{ path: f.previous_filename, additions: 0 }]
            : []),
        ]
      })
      return snapshotFactsFrom(view, files)
    }
    await fetchRangeObjects(repoRoot, view.headRefOid, view.baseRefOid)
    return snapshotFactsFrom(view, await localChangedFileStats(repoRoot, view.baseRefOid, view.headRefOid))
  }
}

/**
 * A `VerifyReport` shaped only enough to feed `buildReviewPrompt`'s impact
 * note and file list — `passed: true` and `reasons: []` unconditionally,
 * because this command never runs (and must never run) the mechanical
 * scope/never-write/test gates `verifyMechanical` runs: that is
 * `fleet/verify`'s job, already required and already checked independently
 * at merge time (`readRequiredChecks` below). Re-deriving it here would be a
 * second, silently-driftable copy of a decision GitHub's own required checks
 * already make.
 */
function reportForPrompt(facts: PrSnapshotFacts): VerifyReport {
  const { impact, reasons } = classifyImpact(facts.changedFiles, facts.addedLines)
  return { passed: true, reasons: [], changedFiles: facts.changedFiles, addedLines: facts.addedLines, impact, impactReasons: reasons }
}

/**
 * Fetches both ends of the diff range into this repo's own object database
 * as objects — never a checkout of either — then hands off to
 * `exportReviewSnapshot` (review.ts) for the actual `git archive | tar -x`
 * plus control-file strip. GitHub's git servers allow fetching any commit
 * SHA reachable from the fork network (`uploadpack.allowReachableSHA1InWant`
 * is set repo-wide on github.com), which every PR head and base commit is by
 * definition — so this never needs `refs/pull/<pr>/head` or any other named
 * ref, only the two SHAs `readPrSnapshotFactsIn` already read from the PR.
 */
async function fetchAndExportHead(repoRoot: string, headSha: string, baseSha: string): Promise<ReviewSnapshot> {
  await fetchRangeObjects(repoRoot, headSha, baseSha)
  return exportReviewSnapshot(repoRoot, headSha)
}

/** Both ends of the diff range as objects in `repoRoot` — see above. */
async function fetchRangeObjects(repoRoot: string, headSha: string, baseSha: string): Promise<void> {
  await execFileAsync('git', ['-C', repoRoot, 'fetch', '--no-tags', 'origin', headSha, baseSha], { timeout: 120_000 })
}

/**
 * One reviewer invocation, shared by the general reviewer and every profile
 * so neither can drift into a weaker posture than the other: the same
 * `invokeVerifierEngine` (review.ts), the same engine resolution
 * (`reviewAndMergeEngine`), the same read-only permission mode, env
 * allowlist and empty-project-root isolation every other reviewer
 * invocation in this fleet gets, and the same `toSecondOpinion` mapping from
 * raw engine run to PASS/FAIL/UNREADABLE. Only the PROMPT differs between
 * them — which is the only thing that should.
 */
async function invokeOneReviewer(
  pr: string,
  diff: string,
  brief: (parts: ReviewDiffPlan) => string,
  report: VerifyReport,
  exportDir: string,
  highImpact: boolean,
  profile?: ReviewerProfile,
): Promise<SecondOpinionResult> {
  const run = await invokeVerifierEngine({
    // Consumed only on whichever arm runs claude (see
    // `REVIEW_AND_MERGE_FALLBACK_MODEL`); the kimi arm resolves its own
    // model and never receives a claude tier. A profile that pins its own
    // model in its agent definition (`ReviewerProfile.model`) replaces the
    // command's tier for that profile only.
    authorEngine: 'claude',
    model: REVIEW_AND_MERGE_FALLBACK_MODEL,
    ...(profile === undefined ? {} : profileEngineInputs(profile)),
    exportDir,
    diff,
    brief,
    // So an exhausted budget here salvages a partial verdict too, rather
    // than this operator command being the one reviewer path that still
    // loses everything its session concluded (review.ts's
    // `salvagePartialVerdict` needs the changed-file list to ask "which of
    // these did you not reach"). This command exports only the PR head, so
    // it passes no `baseDir` and gets the single-tree prompt.
    pr,
    changedFiles: report.changedFiles,
    maxTurns: highImpact ? HIGH_IMPACT_MAX_TURNS : DEFAULT_MAX_TURNS,
    timeoutMs: highImpact ? HIGH_IMPACT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
  })
  return toSecondOpinion(run)
}

/**
 * The general non-author review: `buildReviewPrompt` (review.ts) builds the
 * exact prompt `secondOpinion` would. Mandatory for every diff — it is
 * never in `ReviewSetDecision.profiles` and no label or path can add or
 * remove it.
 */
async function runNonAuthorReview(
  pr: string,
  diff: string,
  facts: PrSnapshotFacts,
  exportDir: string,
): Promise<SecondOpinionResult> {
  const report = reportForPrompt(facts)
  return invokeOneReviewer(
    pr, diff, (parts) => buildReviewPrompt(pr, parts, report, exportDir, undefined, facts.claim),
    report, exportDir, report.impact === 'high',
  )
}

/**
 * ONE reviewer PROFILE (#1637) — `crypto-security-reviewer` and anything
 * else `decideReviewSet` puts in the set, by label or by the diff's own
 * content. Its prompt is `buildProfileReviewPrompt` (specialist.ts): the
 * agent definition's own instructions, read from the TRUSTED local
 * checkout's `.claude/agents/` and never from the export (which has
 * `.claude/` stripped), followed by the same read-only and verdict contract
 * the general reviewer gets.
 *
 * A profile always gets the HIGH-IMPACT budget, exactly as the CI gate's
 * `profileReview` does (`cli.ts`): something asked for this reviewer by
 * name — a human's label or the PR's own crypto content — so its session is
 * never the one cut short for a diff nobody flagged.
 */
async function runProfileReview(
  profile: ReviewerProfile,
  pr: string,
  diff: string,
  facts: PrSnapshotFacts,
  exportDir: string,
): Promise<SecondOpinionResult> {
  const report = reportForPrompt(facts)
  return invokeOneReviewer(
    pr, diff, (parts) => buildProfileReviewPrompt(profile, pr, parts, report.changedFiles, exportDir, facts.claim),
    report, exportDir, true, profile,
  )
}

/**
 * The required profiles that are NOT covered by the profiles actually
 * resolved and about to run — empty when the run is complete.
 *
 * Exported and pure because it is the last line of defence on the property
 * this whole command rests on: the `fleet/review` it posts must be the
 * verdict of the WHOLE set the PR requires, never a narrower one wearing
 * the same name. `decideReviewSet` says what is required and
 * `resolveReviewerLabel` says what can run; this compares the two by NAME
 * rather than by count, so a resolution that quietly answered with a
 * different agent than the one asked for is caught as an uncovered
 * requirement instead of passing a length check.
 */
export function uncoveredProfiles(
  required: readonly string[],
  resolved: readonly ReviewerProfile[],
): string[] {
  const running = new Set(resolved.map((p) => p.agent))
  return required.filter((name) => !running.has(name))
}

// ---------------------------------------------------------------------------
// Step 3 — record the verdict as the real `fleet/review` check-run.
// ---------------------------------------------------------------------------

export type ReviewVerdict = 'PASS' | 'FAIL' | 'UNREADABLE'

export function checkRunConclusion(verdict: ReviewVerdict): 'success' | 'failure' {
  return verdict === 'PASS' ? 'success' : 'failure'
}

const CHECK_RUN_TITLES: Record<ReviewVerdict, string> = {
  PASS: 'Non-author review passed',
  FAIL: 'Non-author review found a problem',
  UNREADABLE: 'Non-author review was unreadable',
}

/** The Checks API's own cap on `output.summary` (65535 characters) — GitHub
 *  rejects a longer body outright, which would turn a genuine PASS into a
 *  failed `gh api` call and no check-run at all. Truncated, never rejected. */
const CHECK_RUN_SUMMARY_MAX = 65_000

export interface PostCheckRunOptions {
  /** The check run's title, when it is not a review's own verdict — the verdict
   *  recorder (`review-recorded-sweep.ts`) records skips and carried verdicts
   *  that no reviewer produced, and "Non-author review passed" would lie. */
  title?: string
  /** Injected in tests; production mints per invocation and keeps no copy. */
  mintToken?: () => Promise<string>
  http?: AppHttp
}

/**
 * The ONLY place in `orchestrator/src` that creates a check run — see the
 * "created in exactly one file" rail in guards.test.ts, which this change
 * keeps true: `github-app.ts` holds the AUTH (JWT + installation token) and
 * never touches this endpoint, so there is still exactly one place this
 * process can post a verdict.
 *
 * #1483 — this is the one call in the whole orchestrator that cannot use the
 * operator's own `gh` credentials. The Checks API refuses a personal access
 * token outright (`You must authenticate via a GitHub App. (HTTP 403)`), so
 * the verdict is posted with a short-lived installation token minted here and
 * used for nothing else. Reading the PR, exporting its head and merging all
 * keep using the operator's own `gh`.
 *
 * Posted in-process over `fetch`, not `gh api --input <file>`. The temp-file
 * form existed because `output.summary` is the reviewer's own unbounded prose
 * and this codebase does not hand unbounded model text to a subprocess as an
 * argv element — in-process there is no argv and no temp file at all, which
 * satisfies that constraint more completely, and it also keeps the
 * installation token out of any subprocess's environment or command line.
 *
 * Throws on every failure, never returns quietly: `runReviewAndMerge` turns a
 * throw here into the `review-unrecorded` outcome, which says plainly that a
 * review ran and could not be recorded. There is no PAT fallback and no
 * commit-status path — see `github-app.ts` for why that shortcut is rejected
 * permanently.
 */
export async function postReviewCheckRun(
  sha: string,
  verdict: ReviewVerdict,
  text: string,
  binding: string,
  /** What produced this verdict (#3575). Required: no record goes unattributed. */
  provenance: VerdictProvenance,
  opts: PostCheckRunOptions = {},
): Promise<void> {
  const summary = text.length > CHECK_RUN_SUMMARY_MAX
    ? `${text.slice(0, CHECK_RUN_SUMMARY_MAX)}\n\n… (truncated)`
    : text
  const body = JSON.stringify({
    name: REVIEW_RECORDED_JOB,
    head_sha: sha,
    status: 'completed',
    conclusion: checkRunConclusion(verdict),
    // What this verdict judged besides the commit — the review set and the PR
    // description — so the gate can refuse it for a head whose set or
    // description has since changed (`reviewBinding`, #2884).
    external_id: binding,
    // `text` carries the provenance, in its own size budget — see
    // `review-provenance.ts` for why not `summary` or `external_id`.
    output: { title: opts.title ?? CHECK_RUN_TITLES[verdict], summary, text: provenanceText(provenance) },
  })
  const token = await (opts.mintToken ?? mintInstallationToken)()
  const what = `recording the ${REVIEW_RECORDED_JOB} verdict for ${sha}`
  const res = await appApiRequest(opts.http ?? fetchAppHttp, {
    method: 'POST',
    url: `${GITHUB_API}/repos/${REPO}/check-runs`,
    authorization: `token ${token}`,
    body,
  }, [token], what)
  if (res.status !== 201) {
    throw new VerdictRecorderError(
      `${what} failed: HTTP ${res.status} — ${githubErrorDetail(res.body, [token])}`,
      [token],
    )
  }
}

/**
 * The two ports the verdict recorder (`review-recorded-sweep.ts`, #3351) is
 * wired to by the CLI. They live HERE because this file is the one holder of
 * both the App credential check and the one check-run POST (the rails in
 * guards.test.ts and credential-boundary.test.ts); the recorder holds neither
 * and is handed these, so there is still exactly one place that can write a
 * verdict and one place that reads the key.
 */
export const verdictRecorderPorts = {
  ready: async (): Promise<RecorderReadiness> => checkVerdictRecorder(),
  post: (sha: string, verdict: 'PASS' | 'FAIL', text: string, binding: string, title: string): Promise<void> =>
    postReviewCheckRun(sha, verdict, text, binding, { producer: 'recorder' }, { title }),
}

// ---------------------------------------------------------------------------
// Step 4 — merge readiness and the merge itself.
// ---------------------------------------------------------------------------

export type CheckBucket = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel'
export interface RequiredCheck { name: string; state: string; bucket: CheckBucket }

/** `gh pr checks <pr> --required` — the exact set branch protection binds
 *  this PR to, already bucketed pass/fail/pending/skipping/cancel by `gh`
 *  itself. `fleet/review` (this command's own check-run, once posted) shows
 *  up in this same list like any other required check, so one call answers
 *  both "did my own review pass" and "is everything else green". */
async function readRequiredChecks(pr: string): Promise<RequiredCheck[] | undefined> {
  return ghJson<RequiredCheck[]>(['pr', 'checks', pr, '--required', '--json', 'name,state,bucket'])
}

/**
 * Whether this PR was opened by the FLEET rather than by a human making a
 * decision — the condition under which this command stops short of merging
 * and asks for a human code-owner instead.
 *
 * GitHub's `author.is_bot` alone is NOT that test, and #1637's live run
 * against PR #1546 proved it by breaking the stop: every PR the fleet's own
 * workers open is authored by `llamenos-auto` (`REVIEW_REQUEST_LOGIN`,
 * ci.ts), which is a real GitHub USER account — a second write identity, not
 * a GitHub App — so `gh pr view --json author` answers
 * `{"login":"llamenos-auto","is_bot":false}` and the `is_bot` branch never
 * fired. The guard read as "the fleet never merges its own work unapproved"
 * and in fact covered only App-authored PRs, of which the fleet opens none.
 *
 * `is_bot` is KEPT alongside the login check rather than replaced by it:
 * dependabot and any future App-authored PR are genuinely non-human and must
 * stop here too, and matching on a login list alone would silently let a new
 * App through.
 *
 * Matched on AUTHOR, never on branch name — a `fleet/...` branch name is a
 * convention anyone with push access can imitate, and `REVIEW_SKIP_AUTHORS`
 * (ci.ts) already records why keying this class of decision on a branch
 * hands out a free bypass. Logins are case-insensitive on GitHub, so the
 * comparison is too.
 */
export function authorNeedsHumanApproval(facts: Pick<PrSnapshotFacts, 'authorLogin' | 'authorIsBot'>): boolean {
  return facts.authorIsBot || facts.authorLogin.trim().toLowerCase() === REVIEW_REQUEST_LOGIN
}

export type MergeReadiness = { ready: true } | { ready: false; reason: string }

/**
 * Pure and exported so every fail-closed branch — head moved, checks
 * unreadable, some required check red — is a direct unit test with no `gh`
 * in sight.
 *
 * #3868: `fleet/review` is NO LONGER a required status check (ruleset 15885614
 * requires `ci-status`, `gitleaks`, `CodeQL`, `fleet/verify`); the review gate
 * is the code-owner approval predicate (review-gate.ts), not the check's
 * presence in this list. So an absent `fleet/review` is not a refusal, and a
 * present one is judged like any other required check: not green, not ready.
 */
export function evaluateMergeReadiness(input: {
  currentHeadSha: string
  reviewedHeadSha: string
  requiredChecks: RequiredCheck[] | undefined
}): MergeReadiness {
  if (input.currentHeadSha !== input.reviewedHeadSha) {
    return {
      ready: false,
      reason: `head moved from ${input.reviewedHeadSha} to ${input.currentHeadSha} since the review — ` +
        'refusing to merge a commit that was never reviewed',
    }
  }
  if (input.requiredChecks === undefined) {
    return { ready: false, reason: 'could not read this PR\'s required checks — refusing to merge on an unknown state' }
  }
  const notGreen = input.requiredChecks.filter((c) => c.bucket !== 'pass')
  if (notGreen.length > 0) {
    return {
      ready: false,
      reason: `required check(s) not green: ${notGreen.map((c) => `${c.name}=${c.bucket}`).join(', ')}`,
    }
  }
  // No separate specialist tree to consult (#1158): every reviewer a PR
  // needs runs inside the one `fleet/review` job, so its verdict above
  // already carries them. There is nothing left here that GitHub's own
  // required-context check does not already refuse on.
  return { ready: true }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export type ReviewAndMergeOutcome =
  | { kind: 'already-merged'; pr: string }
  | { kind: 'merged'; pr: string; headSha: string }
  | { kind: 'not-mergeable'; pr: string; reason: string }
  /** #1483 — the App credentials that record a verdict are absent or
   *  unusable. Caught BEFORE the reviewer runs, so nothing was spent and
   *  nothing was posted. */
  | { kind: 'cannot-record'; pr: string; reason: string }
  /** #1483 — the review RAN and its verdict could not be written to GitHub.
   *  The one outcome this command must never render as a success: a verdict
   *  that is quietly lost is worse than the 403 it replaced, which at least
   *  shouted. */
  | { kind: 'review-unrecorded'; pr: string; headSha: string; verdict: ReviewVerdict; reason: string }
  /** #1637 — the PR requires a reviewer the command cannot RUN (an agent
   *  definition that is missing, malformed, or unreadable in the local
   *  checkout). Caught BEFORE anything is spent and BEFORE anything is
   *  posted: a narrower verdict wearing the `fleet/review` name is the one
   *  shape this command must never produce, so it refuses instead. */
  | { kind: 'review-set-unrunnable'; pr: string; reason: string }
  /** #2742 — the review passed (or an earlier passing one was reused) and the
   *  caller did not ask to merge. The DEFAULT end of a successful run. */
  | { kind: 'view-only'; pr: string; headSha: string; reused: boolean }
  /** #2742 — a runaway guard refused before any review or merge was
   *  attempted. `guard` names which of the three, because they are separate
   *  failure modes and an operator needs to know which one tripped. */
  | { kind: 'guard-refused'; pr: string; guard: RunawayGuard; reason: string }

export type RunawayGuard = 'nested' | 'attempt-ceiling' | 'in-flight'

export function describeOutcome(o: ReviewAndMergeOutcome): string {
  switch (o.kind) {
    case 'already-merged': return `review-and-merge: PR ${o.pr} is already merged — nothing to do`
    case 'merged': return `review-and-merge: merged PR ${o.pr} at ${o.headSha}`
    case 'not-mergeable': return `review-and-merge: PR ${o.pr} not merged — ${o.reason}`
    case 'cannot-record':
      return `review-and-merge: PR ${o.pr} NOT reviewed and NOT merged — this command cannot record a ` +
        `${REVIEW_JOB} verdict, so it refused before spending a review: ${o.reason}. ` +
        'Nothing was posted. Use the CI gate (request a review on the PR) until the GitHub App exists — see issue #1483'
    case 'review-set-unrunnable':
      return `review-and-merge: PR ${o.pr} NOT reviewed and NOT merged — ${o.reason}. Nothing was posted: ` +
        `this command will not post a ${REVIEW_JOB} for a narrower review set than the PR requires`
    case 'view-only':
      return `review-and-merge: PR ${o.pr} head ${o.headSha} passed review` +
        `${o.reused ? ' (an earlier passing ' + REVIEW_JOB + ' on this head was reused)' : ' and the verdict was recorded'}` +
        ' — NOT merged: this run was view-only because merging was not requested. ' +
        'Rerun with --merge to merge once every required check is green'
    case 'guard-refused':
      return `review-and-merge: PR ${o.pr} NOT reviewed and NOT merged — refused by the ${o.guard} guard (#2742): ${o.reason}`
    case 'review-unrecorded':
      return `review-and-merge: PR ${o.pr} — a non-author review RAN on head ${o.headSha} and reached ` +
        `${o.verdict}, but it could NOT be recorded as the ${REVIEW_JOB} check run: ${o.reason}. ` +
        'That verdict is LOST — nothing was posted and nothing was merged. Fix the GitHub App ' +
        'credentials (issue #1483) and run this again'
  }
}

export interface ReviewAndMergeDeps {
  /** `undefined` on any read failure — never guessed at. */
  prState(pr: string): Promise<'OPEN' | 'MERGED' | 'CLOSED' | undefined>
  readPr(pr: string): Promise<PrSnapshotFacts | undefined>
  /** The PR's diff from its MERGE BASE, built from the objects `exportHead`
   *  fetched — never GitHub's diff endpoint, which refuses a PR above its
   *  size ceiling (#3481). Called AFTER `exportHead`, which is what puts the
   *  two ends in the object database. */
  prDiff(headSha: string, baseSha: string): Promise<string>
  fetchReviewCheckRuns(sha: string): Promise<CheckRunInfo[] | undefined>
  /** Export + strip the head commit; caller always calls `cleanup()`. */
  exportHead(headSha: string, baseSha: string): Promise<ReviewSnapshot>
  /** The MANDATORY general non-author review — in every set, never a
   *  profile, never skippable. */
  invokeReviewer(pr: string, diff: string, facts: PrSnapshotFacts, exportDir: string): Promise<SecondOpinionResult>
  /** #1637 — resolves one profile NAME from the review set to a runnable
   *  agent definition, or refuses with a reason. The SAME
   *  `resolveReviewerLabel` the CI gate resolves with, against the same
   *  trusted-checkout registry. */
  resolveProfile(name: string): Promise<ReviewerResolution>
  /** #1637 — runs ONE resolved profile, read-only, against the same export
   *  the general reviewer reads. */
  invokeProfileReviewer(
    profile: ReviewerProfile, pr: string, diff: string, facts: PrSnapshotFacts, exportDir: string,
  ): Promise<SecondOpinionResult>
  /** #1483 — can this process record a verdict at all? Local-only (no
   *  network, no token minted) so a missing App credential costs a
   *  millisecond rather than a whole `opus` review. */
  recorderReady(): Promise<RecorderReadiness>
  /** Throws on every failure — there is no "posted it, probably" return. */
  postCheckRun(
    sha: string, verdict: ReviewVerdict, text: string, binding: string, provenance: VerdictProvenance,
  ): Promise<void>
  /** #2884 — after a PASS is on the head (posted now, or already there), have
   *  the head's Actions `fleet/review` carrier run again so the required
   *  context reads it instead of staying red under a recorded PASS. Resolves
   *  to a line for the log and NEVER throws: the verdict is recorded
   *  whether or not the re-run could be requested. */
  refreshCarrier(sha: string): Promise<string>
  currentHeadSha(pr: string): Promise<string | undefined>
  requiredChecks(pr: string): Promise<RequiredCheck[] | undefined>
  /** Every review on the PR (author login + state, head, time, body), for the
   *  #3868 gate predicate: an outstanding human objection blocks the approval.
   *  `undefined` on any failure — never "none outstanding". */
  readPrReviews(pr: string): Promise<readonly PrReviewSummary[] | undefined>
  /** #3868 — whether a PASS covers this exact head and review set, answered by
   *  `reviewCoverageFor` (queue-feed.ts): the artifact cache, the App-recorded
   *  PASS, the no-review-needed greens, and a recorded FAIL for the same tree
   *  forbidding all of them. Never `covered: true` on a read failure. */
  reviewCoverage(pr: string, facts: PrSnapshotFacts): Promise<CoverageResult>
  /** #3868 — approve as the code owner (identity-checked) when the shared
   *  predicate holds, for a PR whose author is the fleet or a bot. Throws on
   *  failure — a PR that cannot be approved is never merged. */
  approveAsGate(pr: string, headSha: string, body: string): Promise<void>
  /** #3868 — post REQUEST_CHANGES as the code owner carrying the findings on a
   *  FAIL, so GitHub really blocks. Best-effort at the call site. Throws on failure. */
  requestChangesAsGate(pr: string, headSha: string, body: string): Promise<void>
  /** #1158 — the reviews this PR needs, so the command can refuse rather
   *  than post a `fleet/review` for a set it does not actually run. */
  reviewSet(pr: string, changedFiles: readonly string[]): Promise<ReviewSetDecision>
  /** #1894 — the merge-queue guard (fleet-verify.yml's queue-guard step)
   *  admits a fleet-dispatched PR only when the supervisor signalled the
   *  landing: an armed auto-merge, or the `queue-cleared` label. This
   *  command merges WITHOUT arming auto-merge, so it applies the label
   *  itself immediately before merging a fleet-branch PR. Throws on failure
   *  — a fleet PR that cannot be labelled is one the guard will eject, and
   *  merging anyway would move the refusal one step later and record it as
   *  the PR's fault. */
  clearForQueue(pr: string): Promise<void>
  /** Best-effort inverse of `clearForQueue`, called when the merge itself
   *  fails so a stale queue-admission signal never outlives the act it
   *  cleared. Never throws. */
  unclearForQueue(pr: string): Promise<void>
  merge(pr: string): Promise<void>
  /** #2742 — the reason this process is inside a verification (and so must
   *  not run at all), or `undefined`. Local-only; read from the environment. */
  nestedIn(): string | undefined
  /** #2742 — claim the right to process this PR; refuses if another run holds
   *  it. The returned claim is always released, success or not. */
  acquireInFlight(pr: string): InFlightClaim
  /** #2742 — count one processing attempt of this head SHA; refuses past the
   *  ceiling. */
  recordAttempt(sha: string): AttemptClaim
  log(msg: string): void
}

export interface ReviewAndMergeOptions {
  /** Review afresh even when this head already carries a green `fleet/review`.
   *  Orthogonal to `merge`: a fresh run is still view-only unless `merge` is
   *  also set, and a fresh run that merges has re-earned the green it merges
   *  on rather than inheriting it. */
  fresh?: boolean
  /** The opt-in. `false` (the default) reviews, records the verdict and
   *  STOPS; only an explicit `true` may merge. */
  merge?: boolean
}

/**
 * The whole command, steps 1–4 of the module comment above, as one function
 * over injected deps. Every early return is a fail-closed refusal with a
 * stated reason — there is no path here that merges on a guess.
 *
 * Idempotent on an unchanged head by construction, not by a special case:
 * a PR already `MERGED` returns immediately (no review, no merge attempt —
 * the very first check below), and a PR whose head already carries a
 * successful `fleet/review` check-run (step 1) skips straight to the
 * readiness check in step 4 without invoking the engine again. Running this
 * command twice in a row against the same head therefore costs, at most, one
 * extra `gh` read on the second call — never a second review and never a
 * second merge attempt.
 */
export async function runReviewAndMerge(
  pr: string,
  deps: ReviewAndMergeDeps,
  opts: ReviewAndMergeOptions = {},
): Promise<ReviewAndMergeOutcome> {
  // Guard 1 — nesting. FIRST, before a single `gh` call or lock: a run that
  // starts inside a verification is the recursion edge itself, and refusing
  // it here is what bounds the process tree. View-only does not exempt it:
  // a view-only run that still starts a review inside a verification recurses
  // just the same.
  const nested = deps.nestedIn()
  if (nested !== undefined) return { kind: 'guard-refused', pr, guard: 'nested', reason: nested }

  // Guard 3 — one run per PR at a time.
  const claim = deps.acquireInFlight(pr)
  if (!claim.ok) return { kind: 'guard-refused', pr, guard: 'in-flight', reason: claim.reason }
  try {
    return await processPr(pr, deps, opts)
  } finally {
    claim.release()
  }
}

async function processPr(pr: string, deps: ReviewAndMergeDeps, opts: ReviewAndMergeOptions): Promise<ReviewAndMergeOutcome> {
  const merge = opts.merge === true
  const state = await deps.prState(pr)
  if (state === 'MERGED') {
    deps.log(`review-and-merge: PR ${pr} is already merged — nothing to do`)
    return { kind: 'already-merged', pr }
  }
  if (state === undefined) return { kind: 'not-mergeable', pr, reason: `could not read PR ${pr}'s state` }
  if (state === 'CLOSED') return { kind: 'not-mergeable', pr, reason: `PR ${pr} is closed, not merged` }

  const facts = await deps.readPr(pr)
  if (facts === undefined) return { kind: 'not-mergeable', pr, reason: `could not read PR ${pr}` }

  // Guard 2 — per-head-SHA attempt ceiling. Counted here, once the head is
  // known and the PR is open, before any reviewer or merge is considered.
  const attempt = deps.recordAttempt(facts.headSha)
  if (!attempt.ok) return { kind: 'guard-refused', pr, guard: 'attempt-ceiling', reason: attempt.reason }
  deps.log(`review-and-merge: PR ${pr} head ${facts.headSha} — attempt ${attempt.attempt} of ${attempt.ceiling}`)

  // This command is an INDEPENDENT producer of the required `fleet/review`
  // check: it runs the reviewers itself and posts the verdict itself. Under
  // #1092 a narrower run was held back by the specialists' own
  // `fleet/review/<agent>` contexts, which `evaluateMergeReadiness` refused
  // on. Those contexts are gone (#1158) — every reviewer runs inside the one
  // check — so nothing in the PLATFORM would stop this command posting a
  // GREEN `fleet/review` on a crypto PR after running only the general
  // review. What stops it is this file.
  //
  // Until #1637 the answer was a blanket refusal on any PR with a profile in
  // its set, with the advice "request a review and let the CI gate run the
  // whole set". That advice turned out to name an impossible act: when the
  // required reviewer is a CODEOWNER of a path the PR touches, GitHub
  // re-adds the request the instant it is removed, so no `review_requested`
  // event is ever emitted and nothing starts (#1471) — and `synchronize` is
  // structurally forbidden from reviewing (`republishOnly`, ci.ts). A PR in
  // that state had no route back to green at all.
  //
  // So the command runs the WHOLE set instead: the general reviewer plus
  // every profile `decideReviewSet` names — the SAME decision function the
  // CI gate calls, deciding from the PR's `-reviewer` labels AND from the
  // diff itself, so a crypto diff gets the crypto review whether or not
  // anybody labelled it. The refusal is not deleted; it MOVES to the one
  // honest trigger for it (a reviewer that cannot be run at all), because a
  // `fleet/review` narrower than it claims is still the worst outcome
  // available here.
  const reviewSet = await deps.reviewSet(pr, facts.changedFiles)
  if (!reviewSet.ok) {
    return { kind: 'not-mergeable', pr, reason: `could not work out which reviews PR ${pr} needs: ${reviewSet.reason}` }
  }
  const profiles: ReviewerProfile[] = []
  for (const name of reviewSet.profiles) {
    const resolved = await deps.resolveProfile(name)
    if (!resolved.ok) {
      return {
        kind: 'review-set-unrunnable', pr,
        reason: `PR ${pr} requires the "${name}" review and it cannot be run: ${resolved.reason}`,
      }
    }
    profiles.push(resolved.profile)
  }
  // Belt AND braces on the one property that matters: compare the set that
  // will RUN against the set that is REQUIRED, by name. `resolveProfile`
  // answering with some other agent, or a future edit dropping a profile
  // between resolution and invocation, is an uncovered requirement here
  // rather than a silently narrower verdict later.
  const uncovered = uncoveredProfiles(reviewSet.profiles, profiles)
  if (uncovered.length > 0) {
    return {
      kind: 'review-set-unrunnable', pr,
      reason: `PR ${pr} requires ${uncovered.join(', ')} and this command did not resolve a reviewer for ` +
        // Whom to ask depends on who wrote the PR: GitHub refuses to request
        // a PR's own author, so naming one fixed login here sent every PR
        // `llamenos-auto` wrote to a request that cannot be made (#1232).
        `${uncovered.length === 1 ? 'it' : 'them'}. Ask ` +
        `${reviewTriggerLogins({ prAuthor: facts.authorLogin, branch: facts.headBranch })[0]} to review it by hand`,
    }
  }

  // A green `fleet/review` on this SHA is a WHOLE-SET green, and nothing
  // extra is needed here to make that true. A check-run carries no review-set
  // tag — unlike the gate's per-diff cache, which `reviewSetTag` namespaces —
  // so this reuse would be unsound if any producer could post a green
  // `fleet/review` for a narrower set than the PR requires. Neither can:
  // `runReviewCi` runs the whole set, this command now runs the whole set,
  // and the version of this command that did NOT refused every
  // profile-bearing PR outright rather than posting one.
  // `fresh` (#2726/#2725) never consults the cache: the head's existing green
  // is exactly what is in doubt (e.g. judged by an engine that could not read
  // the whole diff), and reusing it would reuse the verdict being questioned.
  const binding = reviewBinding(reviewSetTag(reviewSet.profiles), claimDigest(facts.claim))
  const cachedCheckRuns = opts.fresh === true ? undefined : await deps.fetchReviewCheckRuns(facts.headSha)
  let reused = false
  if (hasSuccessfulReview(cachedCheckRuns, binding)) {
    deps.log(
      `review-and-merge: PR ${pr} head ${facts.headSha} already carries an App-recorded PASS bound to this review set ` +
      'check-run — reusing it, no new review',
    )
    reused = true
  } else {
    // #1483 — refuse BEFORE the review, not after. The Checks API will not
    // accept the operator's PAT, so without working App credentials this
    // command would perform a full `opus` review and then have nowhere to
    // put the answer. Checked only on this branch: the freshness-hit path
    // above posts nothing and so needs no recorder.
    const recorder = await deps.recorderReady()
    if (!recorder.ok) return { kind: 'cannot-record', pr, reason: recorder.reason }

    // Export FIRST: it fetches both ends of the range, and the diff is built
    // from those objects rather than asked of GitHub's diff endpoint (#3481).
    const snapshot = await deps.exportHead(facts.headSha, facts.baseSha)
    // The whole set, CONCURRENTLY, against the one export — exactly the
    // shape `runReviewCi` uses (ci.ts). `Promise.allSettled` deliberately:
    // one reviewer throwing must not discard the verdicts of the others,
    // and a thrown reviewer is recorded as its own UNREADABLE rather than
    // as an opaque crash of the command.
    const names = [GENERAL_REVIEWER, ...profiles.map((p) => p.agent)]
    let settled: PromiseSettledResult<SecondOpinionResult>[]
    try {
      const diff = await deps.prDiff(facts.headSha, facts.baseSha)
      settled = await Promise.allSettled([
        deps.invokeReviewer(pr, diff, facts, snapshot.dir),
        ...profiles.map((p) => deps.invokeProfileReviewer(p, pr, diff, facts, snapshot.dir)),
      ])
    } finally {
      await snapshot.cleanup()
    }
    const composed = composeReviewSet(names, settled)
    const reviewers: ReviewerProvenance[] = composed.results.map((r, i) => {
      const s = settled[i]
      return { reviewer: r.name, verdict: r.verdict, sessions: s?.status === 'fulfilled' ? s.value.sessions ?? [] : [] }
    })
    // The engine is NAMED in the log, not just in a doc comment: which
    // engine earned a verdict is the first thing an operator needs when a
    // review reads oddly, and `reviewAndMergeEngine` resolves a dial
    // (`FLEET_REVIEW_PRIMARY`) rather than a constant — so "it was kimi" is
    // a fact to record per run, never an assumption.
    // A profile may require an engine of its own (`profileEngineInputs`), so
    // each reviewer is followed by what actually answered it.
    const outcomes = reviewers.map((r) => {
      const engines = [...new Set(r.sessions.map((s) => s.engine))].join('+')
      return `${r.reviewer}: ${r.verdict}${engines === '' ? '' : ` on ${engines}`}`
    })
    deps.log(
      `review-and-merge: PR ${pr} review set (primary engine ${reviewAndMergeEngine()}) — ${outcomes.join(', ')}`,
    )
    // `composeReviewSet` (ci.ts) is the SAME composition the CI gate
    // applies: ANY FAIL FAILS, and an UNREADABLE is a failure too, so a
    // profile's verdict can never be outranked by the general reviewer's
    // PASS. One implementation, because two producers of the same check-run
    // name composing differently would be a verdict that means one thing
    // from CI and another from here.
    try {
      await deps.postCheckRun(facts.headSha, composed.verdict, composed.summary, binding, { producer: 'review', reviewers })
    } catch (e) {
      // The verdict existed and is now unrecorded. Said plainly, with a
      // non-zero exit, and never as "posted" — the log line below is
      // reached only on a real 201.
      return {
        kind: 'review-unrecorded', pr, headSha: facts.headSha, verdict: composed.verdict,
        reason: describeRecorderFailure(e),
      }
    }
    deps.log(`review-and-merge: posted ${REVIEW_JOB}=${checkRunConclusion(composed.verdict)} for PR ${pr} head ${facts.headSha}`)
    if (composed.verdict !== 'PASS') {
      // #3868: a FAIL posts REQUEST_CHANGES AS the code owner carrying the
      // findings, so GitHub really blocks (the bot's review blocks nothing).
      // Best-effort: the FAIL check run is already recorded, and the predicate
      // stays false regardless (a FAIL records no PASS). Only that identity's
      // later predicate-gated APPROVE clears this objection.
      try {
        const plan = planGateRequestChanges(await deps.readPrReviews(pr), facts.headSha)
        if (plan.kind === 'skip') {
          deps.log(`review-and-merge: not requesting changes on PR ${pr} head ${facts.headSha} as code owner — ${plan.reason}`)
        } else {
          await deps.requestChangesAsGate(pr, facts.headSha, gateChangesBody(composed.summary, facts.headSha))
          deps.log(`review-and-merge: requested changes on PR ${pr} head ${facts.headSha} as code owner (${GATE_APPROVER_LOGIN})`)
        }
      } catch (e) {
        deps.log(`review-and-merge: could not request changes as code owner on PR ${pr}: ${describeGhFailure(e)}`)
      }
      return {
        kind: 'not-mergeable', pr,
        reason: `non-author review verdict was ${composed.verdict} (${composed.result}) for PR ${pr} — ` +
          `see the ${REVIEW_JOB} check`,
      }
    }
  }

  // #2884: the PASS is on this head now, as a check run the Actions carrier
  // could not see — and on a head whose carrier already concluded
  // `unreviewed`, the required context is the worst of the two, so the
  // recorded PASS alone does not open the route this command exists to be.
  // Re-run the carrier so it reads the PASS. Reached only on a PASS (every
  // other verdict returned above), on the fresh AND the reused path alike: a
  // head whose PASS was posted by an earlier run is exactly the state to heal.
  deps.log(`review-and-merge: ${await deps.refreshCarrier(facts.headSha)}`)

  // The opt-in gate. Everything above is review-and-record; nothing below
  // this line runs unless the caller asked to merge (#2742).
  if (!merge) {
    deps.log(`review-and-merge: PR ${pr} head ${facts.headSha} reviewed — not merging (view-only; merging was not requested)`)
    return { kind: 'view-only', pr, headSha: facts.headSha, reused }
  }

  const currentHead = await deps.currentHeadSha(pr)
  if (currentHead === undefined) return { kind: 'not-mergeable', pr, reason: `could not re-read PR ${pr}'s current head` }

  const requiredChecksNow = await deps.requiredChecks(pr)
  const readiness = evaluateMergeReadiness({
    currentHeadSha: currentHead, reviewedHeadSha: facts.headSha, requiredChecks: requiredChecksNow,
  })
  if (!readiness.ready) return { kind: 'not-mergeable', pr, reason: readiness.reason }

  // #3868: the gate is the code-owner approval, made mechanical by the ONE
  // shared predicate (review-gate.ts). This command just earned (or reused) a
  // whole-set PASS on this exact head, so the coverage conjunct holds; the
  // predicate refuses only on an outstanding human objection or an unreadable
  // review list. When it holds, the command approves AS the code owner
  // (rhonda) — the approval the ruleset requires on the last push — and that
  // approval clears any earlier REQUEST_CHANGES the same identity posted (no
  // stuck state, F6). The bot's informational CR blocks nothing and is not
  // consulted here.
  // Coverage is read back through `reviewCoverageFor` — the SAME function the
  // queue feed asks — not assumed from this run's own PASS: a CI FAIL recorded
  // for this tree and claim forbids every green, and approving what the queue
  // feed would refuse is exactly the disagreement the shared predicate exists
  // to remove.
  const coverage = await deps.reviewCoverage(pr, facts)
  const reviews = await deps.readPrReviews(pr)
  const action = decideReviewGateAction({ coverage, reviews, headSha: facts.headSha })
  if (action.kind !== 'approve') {
    return { kind: 'not-mergeable', pr, reason: `review gate refused the approval: ${action.reason}` }
  }
  // A PR the fleet or a bot opened needs the code owner's approval, and this
  // command gives it — through the predicate above, never around it. A human
  // author's PR is theirs to approve: CODEOWNERS forbids self-approval, so
  // there is nothing for the gate to post.
  if (authorNeedsHumanApproval(facts)) {
    try {
      await deps.approveAsGate(pr, facts.headSha, gateApproveBody(action.via, facts.headSha))
      deps.log(`review-and-merge: approved PR ${pr} head ${facts.headSha} as code owner (${GATE_APPROVER_LOGIN}) — the predicate held`)
    } catch (e) {
      return { kind: 'not-mergeable', pr, reason: `could not approve PR ${pr} as code owner: ${describeGhFailure(e)}` }
    }
  }

  // #1894: this command's merge enqueues a fleet-dispatched PR WITHOUT an
  // armed auto-merge, so it applies the supervisor's queue-admission label
  // first — without it the queue guard rejects the entry as a worker's own
  // enqueue. A merge that still fails hands the clearance back, best-effort:
  // the label must never outlive the act it cleared.
  const fleetDispatched = laneIdFromBranch(facts.headBranch) !== undefined
  if (fleetDispatched) {
    try {
      await deps.clearForQueue(pr)
    } catch (e) {
      return {
        kind: 'not-mergeable', pr,
        reason: `could not apply the ${QUEUE_CLEARED_LABEL} label to PR ${pr} — the merge-queue guard ` +
          `(#1894) would eject a fleet PR's entry without it: ${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  try {
    await deps.merge(pr)
  } catch (e) {
    if (fleetDispatched) {
      await deps.unclearForQueue(pr).catch((rm) =>
        deps.log(`review-and-merge: merge failed AND the ${QUEUE_CLEARED_LABEL} label could not be removed from PR ${pr}: ${rm}`))
    }
    throw e
  }
  deps.log(`review-and-merge: merged PR ${pr} at head ${facts.headSha}`)
  return { kind: 'merged', pr, headSha: facts.headSha }
}

/** The real, non-test wiring — one `gh`/`git` call per `ReviewAndMergeDeps`
 *  method, nothing more. `repoRoot` is the trusted checkout `git fetch` and
 *  `git archive` run in — the CLI passes its own `REPO_ROOT`. */
export function defaultReviewAndMergeDeps(repoRoot: string, log: (msg: string) => void): ReviewAndMergeDeps {
  return {
    prState: async (pr) => (await ghJson<{ state: 'OPEN' | 'MERGED' | 'CLOSED' }>(['pr', 'view', pr, '--json', 'state']))?.state,
    readPr: readPrSnapshotFactsIn(repoRoot),
    prDiff: (headSha, baseSha) => ciDiff({ repoDir: repoRoot, baseSha, headSha }),
    fetchReviewCheckRuns,
    exportHead: (headSha, baseSha) => fetchAndExportHead(repoRoot, headSha, baseSha),
    invokeReviewer: runNonAuthorReview,
    // The SAME resolver the CI gate uses, against the SAME registry
    // directory, read from the local trusted checkout — never the export
    // (which has `.claude/` stripped, `REVIEWER_CONTROL_NAMES`). A PR that
    // ADDS a reviewer profile therefore cannot use it until that definition
    // has merged, here exactly as in CI.
    resolveProfile: (name) => resolveReviewerLabel(name, join(repoRoot, AGENT_REGISTRY_DIR)),
    invokeProfileReviewer: runProfileReview,
    recorderReady: async () => checkVerdictRecorder(),
    postCheckRun: (sha, verdict, text, binding, provenance) => postReviewCheckRun(sha, verdict, text, binding, provenance),
    refreshCarrier: async (sha) => {
      try {
        return describeCarrierRefresh(await refreshFailedCarriers(sha, liveCarrierRefreshDeps(log)), sha)
      } catch (e) {
        return describeCarrierRefresh({ kind: 'not-refreshed', why: e instanceof Error ? e.message : String(e) }, sha)
      }
    },
    currentHeadSha: async (pr) => (await ghJson<{ headRefOid: string }>(['pr', 'view', pr, '--json', 'headRefOid']))?.headRefOid,
    requiredChecks: readRequiredChecks,
    readPrReviews: (pr) => readPrReviews(pr, (d) => log(`review-and-merge: ${d}`)),
    approveAsGate: async (pr, headSha, body) => {
      await submitGateReviewAs(defaultGateReviewIo(), Number(pr), GATE_APPROVER_LOGIN, headSha, 'APPROVE', body)
    },
    requestChangesAsGate: async (pr, headSha, body) => {
      await submitGateReviewAs(defaultGateReviewIo(), Number(pr), GATE_APPROVER_LOGIN, headSha, 'REQUEST_CHANGES', body)
    },
    reviewCoverage: async (pr, facts) => {
      // The queue feed's own reads, so the two paths cannot disagree about
      // what "covered" means. Nothing here can enable auto-merge.
      const feed = defaultQueueFeedDeps(repoRoot, async () => {
        throw new Error('review-and-merge never arms auto-merge through the queue feed deps')
      }, log)
      const view = await feed.readPr(Number(pr))
      if (view === undefined) return { covered: false, reason: `could not read PR ${pr} to compute its review coverage` }
      const headTree = await feed.readHeadTree(facts.headSha)
      // The head this command judged, not whatever the PR reads now.
      return reviewCoverageFor({ ...view, headRefOid: facts.headSha }, facts.changedFiles, headTree, feed)
    },
    reviewSet: async (pr, changedFiles) => {
      const view = await ghJson<{ labels: { name: string }[]; title: string; body: string | null }>(
        ['pr', 'view', pr, '--json', 'labels,title,body'],
      )
      return decideReviewSet({
        labels: view?.labels.map((l) => l.name),
        changedFiles,
        description: `${view?.title ?? ''}\n\n${view?.body ?? ''}`,
        resolve: (name) => resolveReviewerLabel(name, join(repoRoot, AGENT_REGISTRY_DIR)),
      })
    },
    // The one merge call in this file — a REAL squash merge, not the
    // fleet's own `enableAutoMerge` (cli.ts), which only ever ARMS
    // auto-merge for GitHub to complete later. This command is the
    // operator's own explicit act, run by hand against one named PR with
    // `--merge` (#2742: view-only otherwise), gated by everything above —
    // never the autonomous tick loop, which still never merges anything
    // itself.
    // No `--delete-branch` here either — see enableAutoMerge in cli.ts (#1804).
    merge: async (pr) => { await gh(['pr', 'merge', pr, '--squash']) },
    // #1894 — see the deps interface. `--add-label` fails when the label
    // does not exist on the repository, which is the loud refusal the
    // interface promises (create it once: `gh label create queue-cleared`).
    clearForQueue: async (pr) => { await gh(['pr', 'edit', pr, '--add-label', QUEUE_CLEARED_LABEL]) },
    unclearForQueue: async (pr) => {
      try {
        await gh(['pr', 'edit', pr, '--remove-label', QUEUE_CLEARED_LABEL])
      } catch (e) {
        log(`review-and-merge: could not remove ${QUEUE_CLEARED_LABEL} from PR ${pr}: ${e instanceof Error ? e.message : String(e)}`)
      }
    },
    nestedIn: () => nestedInVerification(),
    acquireInFlight: (pr) => acquireInFlight(pr),
    recordAttempt: (sha) => recordAttempt(sha),
    log,
  }
}
