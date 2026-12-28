import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { UNSCOPED_LANE_ID, type Lane } from './config.js'
import type { VerifyInput, VerifyReport } from './verify.js'
import { changedFilesFrom } from './verify.js'
import { join } from 'node:path'
import {
  buildGateTrace, fragmentValidationLines, laneScopeDeltaLines, reviewLanesLines, trustSnapshotLines,
} from './trace.js'

const execFileAsync = promisify(execFile)

/**
 * The fleet's CI gate. `fleet/verify` is a CI job and a required check: it
 * runs on every pull request and merge group, on GitHub's runners, against
 * the PR's head commit, with no branch-name opt-out. Review is not a CI job
 * (#4145): the ruleset requires a code owner's approval (CODEOWNERS) on the
 * last push, and a code owner gives it by hand.
 *
 * What stops a merge is GitHub. A previous design decided "may this merge?"
 * in-process and then ran the merge itself; GitHub knew nothing about it, so
 * anyone could merge a fleet PR on the repo's own CI alone, which is what
 * happened to the fleet's first live PR (#662).
 *
 * THE INVARIANT: **the gate never executes code from the commit it judges —
 * it reads it.** The job runs this orchestrator from a trusted tree (the
 * PR's base for `fleet/verify`'s gate steps), installed from that tree's
 * lockfile with `--ignore-scripts`. The
 * head commit is fetched as an object and extracted with `git archive | tar`
 * into a directory with no `.git` — files, never a checkout, never a module
 * path. Two named files are the exception, both fetched by `fleet-verify.yml`
 * from the commit its own YAML came from and both owned like that YAML: the
 * `gh-read.sh` retry helper and the pinned Bun installer (#4111).
 *
 * The first version of this design checked out the head and ran
 * `bun install` plus the CLI from it. A PR editing `package.json` (an
 * install script) or `bun.lock` (a postinstall) therefore got arbitrary
 * execution inside the gate BEFORE any verdict was computed — enough to
 * force exit 0. The judge was running the defendant's code; the review
 * caught it.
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

/** `ok` becomes the job's exit code; `summary` is printed, and is the whole
 *  reason a reader needs for why the job is the colour it is. */
export interface CiVerdict { ok: boolean; summary: string }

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
  /** The PR number, for the job log. */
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
