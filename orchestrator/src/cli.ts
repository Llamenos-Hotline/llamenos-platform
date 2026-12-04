import { existsSync, mkdirSync, mkdtempSync, appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { acquire } from './lock.js'
import { checkHalt, halt, resume, haltedLocally } from './killswitch.js'
import { readAll, append, since, type RunRecord } from './ledger.js'
import { readResumedAt, isQuotaHaltReason, parseQuotaResumeAt, quotaCooldowns } from './circuit.js'
import { loadLanes, loadGrantableLanes, LIMITS, LANE_MODES_FILE, type Lane } from './config.js'
import { checkDispatchDependency, type DependencyReport } from './dependency.js'
import {
  assessRuntimeCurrency, checkoutProvenance, fleetRuntimeRoot, isFastForwardable, provenanceProblems,
} from './provenance.js'
import { describeSyncOutcome, liveRunPids, readSyncRecord } from './runtime-sync.js'
import { expectedUnits, systemctlProbe, unitProblems, type UnitProbe } from './systemd-units.js'
import { classifyTmuxOwner, ownershipWarning, probeTmuxOwnership, type TmuxOwnership } from './tmux-isolation.js'
import { checkFleetEnvFile } from './fleet-env.js'
import { ghLoginResolver, verifyBotIdentity, type LoginResolver } from './identity.js'
import { buildBrief, renderBrief } from './brief.js'
import { loadContracts, contractsFor, buildMemoryContext, augmentBrief } from './memory.js'
import {
  dispatch as dispatchWorker, doctorRegistryIdForOpencodeModel, modelResolutionProblem, providerOf,
  DEFAULT_OPENCODE_MODEL, type EffortLevel,
} from './engines.js'
import { verifyMechanical, type VerifyReport } from './verify.js'
import {
  secondOpinion, postReview, invokeVerifierEngine, toSecondOpinion, stripReviewerControlFiles,
  exportReviewSnapshot,
  HIGH_IMPACT_MAX_TURNS, HIGH_IMPACT_TIMEOUT_MS,
  type PrClaim,
} from './review.js'
import { resolveReviewerLabel, buildProfileReviewPrompt, AGENT_REGISTRY_DIR } from './specialist.js'
import { artifactReviewCache, diffHash, lastEarnedVerdict, liveLastVerdictDeps } from './review-cache.js'
import { readAppRecordedVerdict, REVIEW_RECORDER_APP_SLUG } from './review-app-verdict.js'
import { runReviewAndMerge, defaultReviewAndMergeDeps, describeOutcome, verdictRecorderPorts } from './review-and-merge.js'
import { IN_VERIFICATION_ENV } from './review-and-merge-guards.js'
import {
  runVerifyCi, runReviewCi, decideReviewGate, decideReviewSet,
  reviewRequestEventFromEnv, reviewRequestFor, reviewTriggerLogins, isRepublishOnlyEvent,
  reviewNotRequestedAdvice, reviewRerequestAdvice, reviewGateFailsClosed,
  ciContextFromEnv, ciDiff, ciChangedFiles, ciHeadTree, automatedProvenance,
  REVIEW_JOB, REVIEW_KEY_ENV, REVIEW_REQUEST_LOGIN, VERIFY_JOB, QUEUE_CLEARED_LABEL,
  itemIdFromBranch, fleetBranchFor, legacyFleetBranchFor,
  type CiContext, type CiVerdict, type ReviewReportEntry,
} from './ci.js'
import { KNOPE_RELEASE_BRANCH } from './roles/release.js'
import {
  settle as settleWorktree,
  destroyWorktree,
  findWorktreeForBranch,
  currentBranch,
  deleteLocalBranch,
  resolveWedgeForDispatch,
  salvageInventory,
  retireObsoleteSalvage,
  type SalvageInventoryEntry,
  type SettleTarget,
} from './worktree.js'
import { GitHubSource, toWorkItem, type RawIssue } from './source.js'
import { tick, type TickDeps, type TickResult, type SettleInput, type DispatchOutcome } from './tick.js'
import { indexTree, type TreeIndex } from './route.js'
import { issuesToRead, judgeCoverage, type CoverageVerdict, type IssueFacts } from './issue-coverage.js'
import { LANE_LABEL_PREFIX } from './select.js'
import { claimReentry, linkTrustedModules } from './reverify.js'
import type { WorkItem } from './source.js'
import { renderDigest, resumeCommand, waitingOnHuman, type DigestInput, type LaneStatus } from './digest.js'
import { salvageLine, summarizeSalvage } from './salvage-report.js'
import { sweepLeftovers } from './leftovers.js'
import { deriveItemStatus, renderItemStatus, type PrFacts, type PrState } from './status.js'
import { runBoard, fetchBoardFacts } from './board.js'
import { runMissingChecks } from './missing-checks.js'
import { runPrWhy } from './pr-why.js'
import { defaultQueueSweepDeps, renderSweepInline, runQueueSweep, sweepQueueRuns } from './queue-sweep.js'
import { unstickStalledReviews, defaultUnstickDeps, tickMayCommentAsReviewer } from './review-unstick.js'
import { runQueueFeedWith, renderQueueFeed, defaultQueueFeedDeps } from './queue-feed.js'
import { runRecordedSweep, renderRecordedSweep, readCoverage } from './review-recorded-sweep.js'
import { defaultRecordedSweepDeps } from './review-recorded-deps.js'
import { notify } from './notify.js'
import { FLEET_DIR, LOG_FILE, HALT_REASON_FILE, DISPATCH_SCRIPT, FLEET_ENV_FILE } from './paths.js'
import { REPO, gh, ghJson, readPrCommits } from './gh.js'
import { GitHubSink } from './sink.js'
import {
  ensureDigestIssue, postDigestComment, digestRunId,
  readLastDigestAt, writeLastDigestAt,
  fleetPrsFromRuns, resolveFleetPrStates, renderFleetPrsSection,
  defaultFetchHumanQueue, renderHumanQueueSection,
} from './digest-issue.js'
import {
  proposeIssues, buildIssueCreateArgs, buildProposalLabelArgs, AGENT_PROPOSED_LABEL, type ProposedIssue,
} from './roles/planner.js'
import { updateBranchFromMain, type UpdateBranchInput, type UpdateBranchResult } from './roles/integrator.js'
import { requestReviewAtOpen, refireReviewRequest, defaultReviewRequestAtOpenDeps } from './review-request.js'
import { armAutoMergeWithQueueClearance } from './automerge.js'
import { MERGE_HOLD_LABEL, readQueueHistory, placeManualHold } from './merge-hold.js'

const execFileAsync = promisify(execFile)

const REPO_ROOT = fleetRuntimeRoot()

function log(msg: string): void {
  mkdirSync(FLEET_DIR, { recursive: true })
  const line = `${new Date().toISOString()} ${msg}\n`
  appendFileSync(LOG_FILE, line)
  process.stdout.write(line)
}

/**
 * Rejected lanes.json entries must surface where an operator actually looks:
 * the fleet log and stdout. Fail-closed (the lane stays off) is only safe if
 * the rejection is also loud — a silently ignored override reads as "the dial
 * did nothing" and gets debugged as a fleet bug.
 */
function rejectLogger(laneId: string, reason: string): void {
  log(`lanes.json rejected: ${reason}`)
}

/**
 * The fleet log is a plain append-only stream of `<timestamp> <message>`
 * lines, and one message per tick is the JSON-encoded TickResult. Reading it
 * back lets `doctor` and `status` — neither of which calls `tick()` — report
 * whether the *last* pass ended in `aborted: 'error'` without needing a
 * second, separate "last result" file to keep in sync with the log.
 */
function lastTickResult(): TickResult | undefined {
  if (!existsSync(LOG_FILE)) return undefined
  const lines = readFileSync(LOG_FILE, 'utf8').split('\n').filter((l) => l.trim().length > 0)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    const spaceIdx = line.indexOf(' ')
    const rest = spaceIdx >= 0 ? line.slice(spaceIdx + 1) : line
    try {
      const parsed: unknown = JSON.parse(rest)
      if (parsed !== null && typeof parsed === 'object' && 'ran' in parsed) return parsed as TickResult
    } catch {
      continue // not a TickResult line — an ordinary log message
    }
  }
  return undefined
}

/**
 * doctor's halt verdict, split out pure so the watchdog-facing behaviour is
 * unit-tested without a real doctor run. A quota-shaped halt (circuit.ts's
 * `quotaBreaker`, issue #817) carries its own resume time and tick() clears
 * it the first pass after that time — status() already reports it as
 * `degraded`, not `halted: YES`, for exactly this reason. FAILing doctor on
 * it sends the hourly watchdog (and any operator) to `resume` a halt that
 * resumes itself, and a watchdog repair dispatch burns the very provider
 * quota the breaker just tripped on. So: quota halt → WARN naming the
 * self-resume instant; every other halt (a human's `llamenos-fleet halt`, a
 * `halt`-labelled issue, the consecutive-failures breaker) → FAIL with the
 * remedy, unchanged.
 */
export type DoctorHaltVerdict =
  | { readonly kind: 'not-halted' }
  | { readonly kind: 'quota-warn'; readonly message: string }
  | { readonly kind: 'halted-fail'; readonly fix: string }

export function doctorHaltVerdict(halted: boolean, haltReason: string | undefined): DoctorHaltVerdict {
  if (!halted) return { kind: 'not-halted' }
  if (isQuotaHaltReason(haltReason)) {
    const resumeAt = haltReason !== undefined ? parseQuotaResumeAt(haltReason) : undefined
    const until = resumeAt !== undefined ? new Date(resumeAt).toISOString() : 'unknown'
    return {
      kind: 'quota-warn',
      message: `halted (quota): ${haltReason ?? ''} — self-healing (issue #817): tick() resumes the fleet itself on the first pass after ${until}; do not run \`llamenos-fleet resume\` for this`,
    }
  }
  return { kind: 'halted-fail', fix: `halted: ${haltReason ?? 'halt file present'} — clear with: llamenos-fleet resume` }
}

/** Seams for the checks that read the host rather than the repo, so tests can
 *  point doctor at a fixture checkout and a fake systemd. */
export interface DoctorDeps {
  /** The checkout whose revision and shipped units are checked. Default: the runtime root. */
  runtimeRoot?: string
  /** Fleet state dir holding the run registry and the last sync record. */
  stateDir?: string
  probe?: UnitProbe
  /** Seam for the tmux-ownership check (#2655): the host's real tmux server in
   *  production, a fixture in tests. */
  tmuxOwnership?: () => TmuxOwnership
  /** Seam for resolving the fleet env file's credential to a login (#2966):
   *  `gh` in production, a fake in tests — no test needs a real credential. */
  resolveLogin?: LoginResolver
}

export async function doctor(deps: DoctorDeps = {}): Promise<number> {
  const runtimeRoot = deps.runtimeRoot ?? REPO_ROOT
  const checks: [string, boolean, string][] = []
  // Declared here (not beside the lane-scope loop below, where it used to
  // live) so the fleet-env WARN case below and the lane-owned-path WARN case
  // further down share one counter and one summary line.
  let warnings = 0
  // A quota-shaped halt is printed as a WARN after the checks loop rather
  // than FAILing the `not halted` check inside it — see doctorHaltVerdict.
  let quotaHaltWarn: string | undefined
  let runtimeWaitingWarn: string | undefined
  let ghOk = false
  try { execFileSync('gh', ['auth', 'status'], { stdio: 'pipe' }); ghOk = true } catch { /* not authed */ }
  checks.push(['gh authenticated', ghOk, 'run: gh auth login'])

  // `gh repo view` takes its target as a bare positional argument, unlike
  // most other `gh` subcommands — it does not accept `-R`/`--repo` at all
  // ("unknown shorthand flag: 'R' in -R"). The shared `gh()` wrapper always
  // appends `-R <REPO>` for exactly the reason documented in gh.ts (pin the
  // repo, never infer it), so it cannot be used for this one command; call
  // the CLI directly instead, the same way the git-remote check below does.
  let repoOk = false
  try { execFileSync('gh', ['repo', 'view', REPO, '--json', 'name'], { stdio: 'pipe' }); repoOk = true } catch { /* unreadable */ }
  checks.push([`repo ${REPO} readable`, repoOk, 'check gh auth and network'])

  // Exactly one remote is an invariant, not a preference: a second remote
  // breaks bare `gh` and makes it possible to push fleet work to the wrong
  // repository. Asserted here so drift surfaces as a failed check.
  // Wrapped: `doctor` is a health check, and a health check that THROWS
  // instead of reporting a failed check is useless in exactly the situation
  // it exists for. This throws wherever REPO_ROOT is not a git repository —
  // including a `git archive` export, which is how the fleet's own tests now
  // run under `fleet/verify`.
  let remotes: string[] = []
  try {
    remotes = execFileSync('git', ['remote'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\n').map((r) => r.trim()).filter(Boolean)
  } catch { /* not a git repo, or git unavailable — reported as a failed check below */ }
  checks.push([`exactly one git remote (found: ${remotes.join(', ') || 'none'})`,
    remotes.length === 1 && remotes[0] === 'origin',
    'git remote remove <name> — this repo must only ever have origin -> llamenos-platform'])

  const lanes = await loadLanes(REPO_ROOT, LANE_MODES_FILE, rejectLogger)
  for (const l of lanes) {
    checks.push([`lane ${l.id} has scope paths`, l.scope.owned.length > 0,
      `check .claude/agents/fragments/${l.id}-supervisor.md "**Owned paths:**" section`])
  }

  // A live opencode lane with no opencode binary dispatches workers that all
  // die at launch — a hard misconfiguration, surfaced as FAIL, not WARN.
  const liveOpencode = lanes.filter((l) => l.mode === 'live' && l.engine === 'opencode')
  if (liveOpencode.length > 0) {
    let opencodeOk = false
    try { execFileSync('opencode', ['--version'], { stdio: 'pipe' }); opencodeOk = true } catch { /* not on PATH */ }
    for (const l of liveOpencode) {
      checks.push([`lane ${l.id} is live on opencode, opencode binary on PATH`, opencodeOk,
        'install opencode (https://opencode.ai), or set this lane\'s engine back to claude in ~/.llamenos-fleet/lanes.json'])
    }

    // Issue #1738: the binary being on PATH says nothing about whether the
    // lane's configured model id still resolves — provider ids vanish or get
    // renamed (kimi-for-coding → kimi-code-plan-global) and the dispatch
    // failure reads like a provider outage, so a doctor that stops at the
    // binary check reports every lane ok over a fleet that is fully halted.
    // Enumerate `opencode models` once and check each lane's effective
    // registry id against it. Enumeration failing is fail-CLOSED here: "we
    // could not verify the model" must never render identically to "the
    // model resolves" — that conflation is the outage this check exists for.
    if (opencodeOk) {
      let availableModels: string[] | undefined
      try {
        availableModels = execFileSync('opencode', ['models'], { stdio: 'pipe', encoding: 'utf8', timeout: 30_000 })
          .split('\n').map((s) => s.trim()).filter((s) => s.length > 0)
      } catch { /* reported as a per-lane failure below */ }
      for (const l of liveOpencode) {
        const rawId = doctorRegistryIdForOpencodeModel(l.model ?? DEFAULT_OPENCODE_MODEL)
        if (rawId === undefined) continue // dispatcher token whose target only dispatch-one.sh itself knows
        const problem = availableModels === undefined
          ? 'could not enumerate `opencode models` — cannot verify this lane\'s configured model resolves'
          : modelResolutionProblem(rawId, availableModels)
        checks.push([`lane ${l.id} is live on opencode, model "${rawId}" resolves`, problem === undefined, problem ?? ''])
      }
    }
  }
  // Issue #1835: a provider in quota cooldown dispatches nothing, yet it
  // trips no breaker and writes no halt file — so every check above and
  // `not halted` below stayed green while every lane on that provider failed.
  // Derived from the ledger on each run, never cached.
  const nowMs = Date.now()
  const cooling = quotaCooldowns(
    readAll(),
    lanes.map((l) => ({ id: l.id, mode: l.mode, provider: providerOf(l.engine, l.model) })),
    nowMs, LIMITS,
  )
  for (const c of cooling) {
    checks.push([`provider ${c.provider} not in quota cooldown (lanes: ${c.lanes.join(', ')})`, false,
      `quota exhausted — these lanes skip dispatch until ${new Date(c.until).toISOString()}; ` +
      'clears by itself, nothing to run'])
  }
  const coolingProviders = new Set(cooling.map((c) => c.provider))
  for (const provider of new Set(lanes.filter((l) => l.mode === 'live').map((l) => providerOf(l.engine, l.model)))) {
    if (!coolingProviders.has(provider)) checks.push([`provider ${provider} not in quota cooldown`, true, ''])
  }
  const haltVerdict = doctorHaltVerdict(haltedLocally(),
    existsSync(HALT_REASON_FILE) ? readFileSync(HALT_REASON_FILE, 'utf8').trim() : undefined)
  if (haltVerdict.kind === 'quota-warn') {
    quotaHaltWarn = haltVerdict.message
  } else {
    checks.push(['not halted', haltVerdict.kind === 'not-halted',
      haltVerdict.kind === 'halted-fail' ? haltVerdict.fix : ''])
  }
  checks.push(['command on PATH', existsSync(`${process.env['HOME']}/.local/bin/llamenos-fleet`),
    `ln -sf ${REPO_ROOT}/orchestrator/bin/llamenos-fleet ~/.local/bin/llamenos-fleet`])

  // R3: tick() never throws — every abnormal exit, including an unexpected
  // one, comes back as `aborted: 'error'`. doctor is a health check, so a
  // pass that errored last time must show up here even though doctor never
  // calls tick() itself.
  const last = lastTickResult()
  checks.push(['last tick pass did not error', last?.aborted !== 'error',
    last?.aborted === 'error' ? `${last.errorMessage ?? '(no message)'} — see ${LOG_FILE}` : ''])

  // Issue #1801: the fleet's OWN runtime checkout is a provenance input, and
  // until this check existed doctor validated configuration and liveness but
  // never provenance — it reported every lane ok for hours while the runtime
  // sat 35 commits behind origin/main on a detached HEAD, so merged fixes
  // (#1771) were reviewed, merged, and not running. This is a hard FAIL, not
  // a WARN: doctor's standing warnings train the reader to skim, and this
  // condition silently disables merged code. Behind-ness names the commit
  // count AND the drifted orchestrator files, because "35 behind" does not
  // tell an operator that review-requesting is off.
  const rt = checkoutProvenance(runtimeRoot)
  const rtProblems = provenanceProblems(rt)
  // #2515: behind-ness that is ONLY waiting on an in-flight run is the one
  // drift that heals itself (the wrapper's runtime-sync adopts it at the next
  // idle run start), so it is a WARN like a quota halt — a FAIL would send the
  // watchdog's repair agent at a condition that resolves when the run ends.
  // Anything else, including behind-and-idle (the update should already have
  // happened — the wrapper was bypassed or the sync step is broken), stays FAIL.
  const liveRuns = liveRunPids(deps.stateDir, process.pid)
  const rtWaiting = rtProblems.length > 0 && isFastForwardable(rt) && liveRuns.length > 0
  if (rtWaiting) {
    warnings++
    runtimeWaitingWarn = `fleet runtime ${rt.commit?.slice(0, 12) ?? '?'} is ${rt.behindBy} commit(s) behind ${rt.upstream}` +
      `${rt.driftedFiles.length > 0 ? ` (drifted: ${rt.driftedFiles.slice(0, 8).join(', ')})` : ''} — ` +
      `update deferred behind in-flight fleet run(s) pid ${liveRuns.join(', ')}; the next run that starts idle adopts it`
  } else {
    checks.push([
      `fleet runtime current with origin/main (${rt.commit?.slice(0, 12) ?? '(unknown)'}${rt.branch !== undefined ? ` on ${rt.branch}` : ', detached'})`,
      rtProblems.length === 0,
      rtProblems.join('; '),
    ])
  }

  // #2515/#2512: the two other ways the fleet is inert while every check above
  // is green — the units it expects are not scheduled, and the mover that
  // keeps the checkout current has not run. WARN, not FAIL: a developer
  // machine or CI runner legitimately has no fleet units.
  const unitWarnings = unitProblems(expectedUnits(runtimeRoot), deps.probe ?? systemctlProbe)
  warnings += unitWarnings.length
  const syncRecord = readSyncRecord(deps.stateDir)

  // #2655: every worker is a client of ONE tmux server and lives exactly as long
  // as the cgroup that server was born in. A server owned by a oneshot unit or a
  // terminal takes every worker with it when that owner exits — six lost, four of
  // them not the fleet's. WARN, not FAIL: a live server cannot be moved (that
  // needs delegation and would kill the sessions doing real work), so nothing
  // doctor reports can be repaired by an agent — and the watchdog dispatches one
  // for every doctor failure. Dispatch itself REFUSES the one case that is a
  // certainty (the server in the dispatcher's own cgroup); see dispatchGuard.
  const tmuxWarning = ownershipWarning(
    (deps.tmuxOwnership ?? (() => classifyTmuxOwner(probeTmuxOwnership())))(),
  )
  if (tmuxWarning !== undefined) warnings++

  // The dispatch dependency lives outside this repo (a symlink into the
  // claude-skills git repo, see paths.ts) and cannot be pinned by a llamenos
  // commit, so doctor is the only place its state is ever surfaced.
  // Issue #1801: a DIRTY dependency repo is now a hard failure like every
  // other problem here, no longer a warning — an uncommitted edit to
  // dispatch-one.sh is the identical provenance hole as a stale runtime
  // (code runs that no reviewed commit describes), and treating the two as
  // one class is the point of that fix. Iterating on the skill means
  // committing in ITS repo, which keeps this check green; working
  // tree edits that are never committed are exactly what must not dispatch.
  const dep = checkDispatchDependency()
  checks.push([`dispatch dependency ok (${DISPATCH_SCRIPT})`, dep.problems.length === 0,
    dep.problems.join('; ')])

  // #773: the fleet's GitHub identity. `absent` is the expected state until
  // the bot account's token is placed here, so it is a WARNING, printed
  // alongside the lane-scope warnings below — never a hard FAIL, and never
  // something this loop or `bad` below sees. `fail` DOES go through the
  // normal checks list: once the file exists, wrong permissions, a missing
  // GH_TOKEN, or (#2966) a token that resolves to anyone but the bot are real
  // misconfiguration, not a transitional state.
  //
  // `ok` is printed ONLY for a credential that was resolved and is the bot's.
  // `unverified` — the file is well-formed but whose token it is could not be
  // established — is a WARNING that says so, never an `ok` line: a present
  // `GH_TOKEN=` is not an identity.
  const envFile = await checkFleetEnvFile(deps.resolveLogin)
  if (envFile.state === 'absent') {
    warnings++
  } else if (envFile.state === 'unverified') {
    warnings++
  } else {
    checks.push([`fleet env file (${FLEET_ENV_FILE})`, envFile.state === 'ok', envFile.message])
  }

  let bad = 0
  for (const [name, ok, fix] of checks) {
    process.stdout.write(`${ok ? '  ok  ' : ' FAIL '} ${name}${ok || !fix ? '' : `\n        ${fix}`}\n`)
    if (!ok) bad++
  }

  if (envFile.state === 'absent' || envFile.state === 'unverified') {
    process.stdout.write(` WARN  ${envFile.message}\n`)
  }

  if (quotaHaltWarn !== undefined) {
    warnings++
    process.stdout.write(` WARN  ${quotaHaltWarn}\n`)
  }
  // Already counted in `warnings` where they were computed.
  if (runtimeWaitingWarn !== undefined) process.stdout.write(` WARN  ${runtimeWaitingWarn}\n`)
  for (const w of unitWarnings) process.stdout.write(` WARN  ${w}\n`)
  if (tmuxWarning !== undefined) process.stdout.write(` WARN  ${tmuxWarning}\n`)
  if (syncRecord === undefined) {
    warnings++
    process.stdout.write(' WARN  no runtime-sync record on this host — bin/llamenos-fleet has never run the step that keeps this checkout current (#2515); ' +
      'pull origin/main into the runtime checkout once, by hand, so the wrapper that carries it is the one in use\n')
  } else if (syncRecord.outcome.kind === 'blocked' || syncRecord.outcome.kind === 'lock-timeout') {
    warnings++
    process.stdout.write(` WARN  last runtime-sync (${syncRecord.at}): ${describeSyncOutcome(syncRecord.outcome)}\n`)
  }

  // F7: a lane's owned list being non-empty (checked above) says nothing
  // about whether the paths in it actually exist. A fragment can drift from
  // the real tree (e.g. declaring `apps/sip-bridge/` when the directory is
  // actually `sip-bridge/` at the repo root) and the scope checker will
  // silently never match anything under it — the lane is not scoped down,
  // it is scoped to nothing. This is a WARNING, not a hard failure: it is
  // expected to fire for real drift already present on this branch (see
  // backend's fragment), and doctor must stay usable while that is fixed
  // separately rather than refusing to run at all.
  for (const l of lanes) {
    const missing = l.scope.owned.filter((p) => !p.includes('*') && !existsSync(join(REPO_ROOT, p)))
    if (missing.length > 0) {
      warnings++
      process.stdout.write(` WARN  lane ${l.id} owns path(s) that do not exist on disk: ${missing.join(', ')}\n`)
      process.stdout.write(`        check .claude/agents/fragments/${l.id}-supervisor.md "**Owned paths:**" section\n`)
    }
  }

  const modes = lanes.map((l) => `${l.id}=${l.mode}/${l.engine}${l.model !== undefined ? `/${l.model}` : ''}${l.milestone !== undefined ? ` milestone:"${l.milestone}"` : ''}`).join(' ')
  process.stdout.write(`\nlanes (mode/engine/model[/milestone]): ${modes}\n`)
  process.stdout.write(`lane modes file: ${LANE_MODES_FILE}${existsSync(LANE_MODES_FILE) ? '' : ' (absent — all lanes off)'}\n`)
  if (warnings > 0) {
    process.stdout.write(`\n${warnings} warning(s) above — non-fatal, see WARN lines\n`)
  }

  process.stdout.write(`\ndispatch dependency: ${DISPATCH_SCRIPT}\n`)
  process.stdout.write(`dispatch dependency commit: ${dep.commit ?? '(unknown — not a readable git repo)'}\n`)
  // Every dependency problem is a FAIL since #1801 — including uncommitted
  // changes, which used to be the one WARN here (see the check above).
  if (dep.problems.length > 0) {
    for (const p of dep.problems) {
      process.stdout.write(` FAIL  dispatch dependency: ${p}\n`)
    }
  }

  // Issue #1801: the runtime's own revision is printed unconditionally, the
  // same way the dependency's is — an operator reading doctor output should
  // never have to wonder which checkout they are looking at.
  process.stdout.write(`\nfleet runtime: ${runtimeRoot}\n`)
  process.stdout.write(
    `fleet runtime commit: ${rt.commit ?? '(unknown — not a readable git repo)'}` +
    `${rt.branch !== undefined ? ` on ${rt.branch}` : ' (detached HEAD)'}` +
    `${rt.behindBy !== undefined ? `, ${rt.behindBy} behind origin/main` : ''}\n`,
  )

  // Issue #1755: the salvage inventory. 39 `salvage/*` branches accrued on
  // the dispatch host with no signal at all — 32 held nothing but a staged
  // test artifact, 7 held completed work that cost more to rebase with every
  // week it sat unreported. Reported as WARN lines (never FAIL): salvage
  // branches existing is a state to reconcile, not a misconfiguration, and
  // doctor must stay usable while an operator works through them. Branches
  // whose diff against origin/main cannot be read are named as unreadable —
  // "could not look" must never render identically to "holds nothing".
  const salvage = await salvageInventory(REPO_ROOT)
  if (salvage.length > 0) {
    const sum = summarizeSalvage(salvage)
    warnings++
    process.stdout.write(` WARN  ${salvageLine(salvage, 0)}\n`)
    for (const e of sum.withWork) {
      process.stdout.write(
        `        ${e.branch}: ${e.realFiles} real file(s) beyond origin/main` +
        `${e.hasWorktree ? ' (worktree attached)' : ''}` +
        `${e.pushed === false ? ' — LOCAL ONLY: git push origin ' + e.branch : ''}` +
        ' — rebase and PR it, or discard it\n',
      )
    }
    for (const e of sum.unreadable) {
      process.stdout.write(`        ${e.branch}: could not diff against origin/main — inspect by hand\n`)
    }
    if (sum.obsoleteKept > 0) {
      process.stdout.write(`        ${sum.obsoleteKept} obsolete branch(es) hold nothing main lacks; the next tick pass retires them\n`)
    }
  }

  // Informational only. #773's bot account isn't live yet, so today this is
  // normally the operator's own login — that's expected, not a problem, and
  // this print is not wired into any check, `bad`, or `warnings` above. It
  // exists purely so a human reading doctor output can see which identity a
  // dispatch would actually push/comment/merge as, without turning "which
  // login is this" into a pass/fail decision doctor makes on anyone's behalf.
  let ghLogin = '(unknown — gh api user failed)'
  try {
    ghLogin = execFileSync('gh', ['api', 'user', '--jq', '.login'], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim()
  } catch { /* informational only — the "gh authenticated" check above already reports auth failures */ }
  process.stdout.write(`\ngh token resolves to GitHub login: ${ghLogin}\n`)

  return bad === 0 ? 0 : 1
}

const BRIEFS_DIR = join(FLEET_DIR, 'briefs')

// dispatch-one.sh's own launcher grace beyond a worker's own timeout is 30s
// (engines.ts's POLL_GRACE_MS); 90 minutes is the worker budget itself — long
// enough for a real implementer pass, short enough that a wedged worker does
// not sit a lane's cap out for the rest of a shift.
const DEFAULT_TIMEOUT_SEC = 90 * 60
const DEFAULT_EFFORT: EffortLevel = 'high'
const DEFAULT_MODEL = 'sonnet'

/** One name identifies a dispatched item everywhere: the tmux session
 *  dispatch-one.sh starts, the status file it polls, and the handle `settle`
 *  uses to stop that same session and find its worktree. Lane + item id is
 *  unique by construction (`claimAcrossLanes` gives an item to exactly one
 *  lane), so this never collides across a concurrent pass. */
function nameFor(lane: Lane, item: WorkItem): string {
  return `fleet-${lane.id}-${item.id}`
}

export interface ResolveDispatchDeps {
  /** `git worktree list` lookup — worktree.ts's `findWorktreeForBranch`. */
  findWorktree(repoRoot: string, branch: string): Promise<string | undefined>
  /** `git -C <wt> rev-parse --abbrev-ref HEAD` — worktree.ts's `currentBranch`. */
  currentBranch(worktree: string): Promise<string | undefined>
  /** The PR's head branch as GitHub reports it; `undefined` when unreadable. */
  prHeadBranch(pr: string): Promise<string | undefined>
  /** The PR's lifecycle state as GitHub reports it; `undefined` when unreadable. */
  prState(pr: string): Promise<'OPEN' | 'MERGED' | 'CLOSED' | undefined>
}

/**
 * Turns a worker's dispatch report into the facts the pipeline acts on, and
 * refuses to act on a report whose work is not on the branch it dispatched.
 *
 * G3 (issue #660/PR #662): audited directly against `dispatch-one.sh`
 * (`~/.claude/skills/supervising-dispatched-sessions/`), the WORKER's own
 * terminal status write (as opposed to the throwaway DISPATCHED seed file
 * the launcher writes before the worker starts) only ever carries `session`,
 * `status`, `pr`, `merged_sha`, `duration_sec`, and `notes` — NEVER `branch`
 * or `worktree`. `branch` is therefore the one known BEFORE dispatch
 * (`fleetBranchFor`, passed to dispatch-one.sh as `--branch` by
 * engines.ts's `buildArgs`), and `worktree` is the one dispatch-one.sh's
 * launch seed reported (engines.ts reads it before the worker can overwrite
 * the file) or, failing that, asked of git directly via `findWorktree`.
 *
 * Issue #812: knowing the expected branch is not the same as the work being
 * on it. dispatch-one.sh used to cut every worktree on the worker NAME
 * (`fleet-shared-704`), so `findWorktree` for `fleet/shared/704` found
 * nothing and tick.ts skipped verification for a "missing worktree" while
 * the PR sat open on a branch neither the fleet nor CI recognised. Both the
 * worktree's ACTUAL checked-out branch and the PR's ACTUAL head branch are
 * now checked against the expected one, and any difference — including one
 * that cannot be read — marks the run FAILED with note
 * `branch-mismatch:<actual>` and sets `branchMismatch`, which tick.ts turns
 * into a PR comment + `needs-human` and never into a verify or an arming.
 * Fail-closed on an unreadable PR head on purpose: auto-merge is armed on a
 * PR NUMBER, and a number whose head is unknown may merge a diff nobody
 * verified.
 *
 * A worker-reported `branch` is never trusted over git: it is replaced by
 * the verified expected branch, or by the actual one on a mismatch.
 *
 * Exported and pure-ish (the git/gh lookups are injected) so this exact
 * repair is unit-tested without a real dispatch-one.sh in sight.
 */
export async function resolveDispatchResult(
  result: DispatchOutcome,
  expectedBranch: string,
  repoRoot: string,
  deps: ResolveDispatchDeps,
): Promise<DispatchOutcome> {
  const worktree = result.worktree ?? await deps.findWorktree(repoRoot, expectedBranch)

  // `actual` is what the note reports; `actualBranch` is only ever a branch
  // git or GitHub really named — a placeholder must never reach the ledger's
  // `branch`, which `revert` later deletes and salvage names branches after.
  let actual: string | undefined
  let actualBranch: string | undefined
  if (worktree !== undefined) {
    const onWorktree = await deps.currentBranch(worktree)
    if (onWorktree !== expectedBranch) { actual = onWorktree ?? 'unknown'; actualBranch = onWorktree }
  }
  // #3098: a PR that is not open is not this attempt's output. A re-dispatched
  // item whose earlier PR merged has the worker name that PR (its head IS the
  // expected branch, and the worktree is long gone), which sailed through the
  // branch check below and ended in a "review PR N from scratch, merge or
  // close it" hand-off for a PR that merged days earlier. Checked only when
  // the worktree itself is not already a mismatch, which is a stronger fact.
  // An unreadable state falls through to the head check, which fails closed.
  if (actual === undefined && result.pr !== undefined) {
    const state = await deps.prState(result.pr)
    if (state === 'MERGED' || state === 'CLOSED') {
      const { pr: stale, ...rest } = result
      const reason = `pr-not-open:${stale} ${state.toLowerCase()}`
      return {
        ...rest,
        branch: expectedBranch,
        worktree,
        stalePr: { pr: stale, state },
        note: result.note ? `${reason} ${result.note}` : reason,
      }
    }
  }
  if (actual === undefined && result.pr !== undefined) {
    const head = await deps.prHeadBranch(result.pr)
    if (head !== expectedBranch) { actual = head ?? 'unreadable-pr-head'; actualBranch = head }
  }

  if (actual !== undefined) {
    const reason = `branch-mismatch:${actual}`
    return {
      ...result,
      outcome: 'FAILED',
      branch: actualBranch,
      worktree,
      branchMismatch: actual,
      note: result.note ? `${reason} ${result.note}` : reason,
    }
  }
  return { ...result, branch: expectedBranch, worktree }
}

function defaultResolveDispatchDeps(): ResolveDispatchDeps {
  return {
    findWorktree: findWorktreeForBranch,
    currentBranch,
    prHeadBranch: async (pr) =>
      (await ghJson<{ headRefName: string }>(['pr', 'view', pr, '--json', 'headRefName']))?.headRefName,
    prState: async (pr) => {
      const state = (await ghJson<{ state?: string }>(['pr', 'view', pr, '--json', 'state']))?.state
      return state === 'OPEN' || state === 'MERGED' || state === 'CLOSED' ? state : undefined
    },
  }
}

export interface OpenPrLookupDeps {
  /** `undefined` on "no open PR" AND on a `gh` read failure — see
   *  `findOpenPrFor`'s own doc comment for why collapsing those two is the
   *  right default here. */
  findOpenPrOnBranch(branch: string): Promise<string | undefined>
}

/**
 * Checks BOTH branch spellings an item's PR could be on — the canonical
 * `fleet/<lane>/<item>` grammar first, then the legacy `fleet-<lane>-<item>`
 * spelling (`legacyFleetBranchFor`, ci.ts) some already-open PRs from before
 * issue #812's fix still use — and returns the first open PR found. Exported
 * and deps-injected, same pattern as `resolveDispatchResult` above, so the
 * "check both spellings, canonical first" behaviour is unit-tested without a
 * real `gh` in sight.
 */
export async function findOpenPrFor(lane: Lane, item: WorkItem, deps: OpenPrLookupDeps): Promise<string | undefined> {
  const canonical = fleetBranchFor(lane.id, item.id)
  const legacy = legacyFleetBranchFor(lane.id, item.id)
  return (await deps.findOpenPrOnBranch(canonical)) ?? (await deps.findOpenPrOnBranch(legacy))
}

function defaultOpenPrLookupDeps(): OpenPrLookupDeps {
  return {
    findOpenPrOnBranch: async (branch) => {
      const rows = await ghJson<{ number: number }[]>(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number'])
      return rows !== undefined && rows.length > 0 ? String(rows[0]?.number) : undefined
    },
  }
}

async function findOpenPr(lane: Lane, item: WorkItem): Promise<string | undefined> {
  return findOpenPrFor(lane, item, defaultOpenPrLookupDeps())
}

/**
 * Issue #1755 / #2735: resolves a salvage wedge for this exact branch — a
 * leftover worktree checked out on `salvage/<branch>-*`. An artifact-only
 * wedge (a staged/committed `.test-encrypted-seed.sqlite` and nothing else)
 * is cleared here and the lane dispatches fresh; a wedge holding real work
 * is returned as a description so tick.ts skips the item WITHOUT launching
 * a worker. The salvage branch is always kept. Evaluated every pass and
 * never persisted as a label: the wedge ends when the worktree does.
 */
async function findWedge(lane: Lane, item: WorkItem): Promise<string | undefined> {
  const branch = fleetBranchFor(lane.id, item.id)
  const wedge = await resolveWedgeForDispatch(REPO_ROOT, branch)
  if (wedge.kind === 'cleared') {
    log(`dispatch: cleared artifact-only salvage wedge for ${branch} (worktree ${wedge.worktree}, branch ${wedge.salvageBranch} kept)`)
  } else if (wedge.kind === 'blocked') {
    return `worktree ${wedge.worktree} is on salvage branch ${wedge.salvageBranch} — ${wedge.reason}`
  }
  return undefined
}

async function realDispatch(item: WorkItem, lane: Lane): Promise<DispatchOutcome> {
  const branch = fleetBranchFor(lane.id, item.id)

  const baseBrief = buildBrief(item, lane, branch)
  // Prior-attempt history and governing contracts are memory.ts's sole
  // concern (see brief.ts's own comment on why: a caller rendering both
  // would duplicate the same failure history under two headings). Contracts
  // are scoped to this lane's owned paths — the same scope the worker's
  // brief already tells it not to leave.
  const contracts = contractsFor(lane.scope.owned, await loadContracts(REPO_ROOT))
  const memoryCtx = buildMemoryContext(item.id, readAll(), contracts)
  const brief = augmentBrief(baseBrief, memoryCtx)
  mkdirSync(BRIEFS_DIR, { recursive: true })
  const briefPath = join(BRIEFS_DIR, `${nameFor(lane, item)}.md`)
  writeFileSync(briefPath, renderBrief(brief))
  const result = await dispatchWorker({
    name: nameFor(lane, item),
    item,
    lane,
    briefPath,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    model: lane.model ?? (lane.engine === 'opencode' ? DEFAULT_OPENCODE_MODEL : DEFAULT_MODEL),
    effort: DEFAULT_EFFORT,
  })
  const resolved = await resolveDispatchResult(result, branch, REPO_ROOT, defaultResolveDispatchDeps())
  if (resolved.branchMismatch !== undefined) {
    log(`dispatch: item ${item.id} ${resolved.note ?? ''} — expected ${branch}`)
  }

  // At PR open, which is the earliest moment the PR exists. Best-effort: the
  // worst case is an issue that stays open after its PR merges, which the
  // digest already surfaces, and it must never cost the dispatch itself.
  // Not on a mismatched branch: the item number is derived from the PR's
  // head branch, which by definition is not a fleet branch there.
  if (resolved.pr !== undefined && resolved.branchMismatch === undefined) {
    try {
      await ensureIssueLinkWith(resolved.pr, defaultIssueLinkDeps())
    } catch (e) {
      log(`issue link: failed for PR ${resolved.pr}: ${errMsg(e)}`)
    }
  }

  // Auto-merge is deliberately NOT requested here (#2732). A PR is armed
  // later, by tick.ts after its verify and review pass or by queue-feed once
  // queue depth allows — see automerge.ts for why arming at open was removed.

  // The review the `fleet/review` gate waits on, requested in the same step
  // the PR is discovered — #1760: before this, nothing in the PR-open path
  // ever made the request, and every fleet PR was born BLOCKED at
  // NO-VERDICT:unreviewed with no way to self-clear. See review-request.ts's
  // module comment for the three rules this honours (event-count
  // confirmation, pending-is-success at open, never ask the author).
  //
  // A cross-lane diff needs nothing extra here: `fleet/verify` no longer
  // gates on which lanes' paths a PR touches (#3056), it names the lanes that
  // should review. So the request is the same for every PR.
  await requestReviewAtOpen(
    { pr: resolved.pr, headRefName: branch, branchMismatch: resolved.branchMismatch },
    defaultReviewRequestAtOpenDeps(log),
  )

  return resolved
}

/** `llamenos-fleet merge-hold <pr> --reason "…"` — hold a PR on purpose, with the
 *  record the release rule depends on (#2876): comment first, then the label.
 *  Release is removing the label; there is no command for it. */
export function parseMergeHoldArgs(rest: readonly string[]): { ok: true; pr: number; reason: string } | { ok: false } {
  const [pr, flag, ...reason] = rest
  if (pr === undefined || !/^\d+$/.test(pr) || flag !== '--reason' || reason.join(' ').trim() === '') return { ok: false }
  return { ok: true, pr: Number(pr), reason: reason.join(' ').trim() }
}

async function runMergeHoldCommand(rest: readonly string[]): Promise<number> {
  const args = parseMergeHoldArgs(rest)
  if (!args.ok) {
    process.stderr.write('usage: llamenos-fleet merge-hold <pr-number> --reason <why it must not merge>\n')
    return 2
  }
  await placeManualHold(args.pr, args.reason, {
    addHoldLabel: async (n) => { await gh(['pr', 'edit', String(n), '--add-label', MERGE_HOLD_LABEL]) },
    postPrComment: async (n, body) => { await gh(['pr', 'comment', String(n), '--body', body]) },
  })
  process.stdout.write(`merge-hold: PR #${args.pr} held — release it by removing the \`${MERGE_HOLD_LABEL}\` label\n`)
  return 0
}

async function prDiff(pr: string): Promise<string> {
  return gh(['pr', 'diff', pr])
}

async function commentOnIssue(itemId: string, body: string): Promise<void> {
  await gh(['issue', 'comment', itemId, '--body', body])
}

/**
 * The tree routing checks cited paths against (#1764): the runtime checkout's
 * HEAD, which `assessRuntimeCurrency` has just confirmed is origin/main. Read
 * from git's object store, never the working tree — nothing here depends on,
 * or touches, checked-out files (#2590).
 */
async function readTrackedTree(): Promise<TreeIndex | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', REPO_ROOT, 'ls-tree', '-r', '--name-only', 'HEAD'], {
      timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    })
    const files = stdout.split('\n').filter((l) => l.length > 0)
    return files.length === 0 ? undefined : indexTree(files)
  } catch (e) {
    log(`routing: git ls-tree failed: ${errMsg(e)}`)
    return undefined
  }
}

/** #1764: move an issue's `lane:` label. One `gh issue edit`, so a failure
 *  leaves either the old label or the new one, never neither. */
async function relabelLane(itemId: string, from: string | undefined, to: string): Promise<void> {
  await gh([
    'issue', 'edit', itemId, '--add-label', `${LANE_LABEL_PREFIX}${to}`,
    ...(from === undefined || from === to ? [] : ['--remove-label', `${LANE_LABEL_PREFIX}${from}`]),
  ])
}

/**
 * `humanAct` is FORWARDED, not dropped — and this mapping is a separate,
 * exported, pure function precisely because it was being dropped here, in a
 * hand-written object literal, where nothing could see it. `settle`'s one
 * remaining label write (the `needs-human` label, worktree.ts) could
 * therefore never fire in production: tick.ts sets it for a claimed SUCCESS
 * the fleet could not verify at all (issue #660's shape), and that label is
 * what stops `judge()` re-dispatching the item on the next pass. Without it
 * the fleet re-claims an unverifiable item every tick, forever.
 *
 * A literal that silently omits one field is invisible to TypeScript when
 * every field it does set is optional on the target. The unit test on this
 * function is what makes the omission visible.
 */
export function settleTargetFor(input: SettleInput): SettleTarget {
  return {
    name: nameFor(input.lane, input.item),
    itemId: input.item.id,
    outcome: input.outcome,
    worktree: input.worktree,
    branch: input.branch,
    humanAct: input.humanAct,
  }
}

async function settleItem(input: SettleInput): Promise<void> {
  await settleWorktree(settleTargetFor(input), log)
}

/**
 * Sends the reviewer's verdict back into the SAME tmux session
 * `dispatch-one.sh` started for this item (see `nameFor`) — the session
 * `dispatch()` (engines.ts) deliberately never tears down on a terminal
 * status, exactly so this call can still reach it with its worktree
 * intact. `tmux send-keys` types the text into the session's own stdin as
 * if a human had, then presses Enter; this is a best-effort mechanism, not
 * a guaranteed one — it depends on the worker's own CLI still being ready
 * to accept another turn of input at this point, which this repo has not
 * yet exercised end-to-end against a live worker. `runReviewLoop`'s bound
 * of `MAX_REVIEW_ROUNDS` (review.ts) limits the blast radius of that being
 * wrong to two rounds, never an unbounded retry.
 */
async function reviseWithWorker(item: WorkItem, lane: Lane, verdictText: string): Promise<void> {
  const name = nameFor(lane, item)
  const message = `The non-author reviewer requested changes on this PR:\n\n${verdictText}\n\nPlease revise.`
  await execFileAsync('tmux', ['send-keys', '-t', name, message, 'Enter'], { timeout: 10_000 })
}

async function commentOnPr(pr: string, body: string): Promise<void> {
  await gh(['pr', 'comment', pr, '--body', body])
}

/** #2738: the PR's live head commit and branch, for re-entry after a failed verification. */
async function prHead(pr: string): Promise<{ sha: string; branch: string } | undefined> {
  const view = await ghJson<{ headRefOid?: string; headRefName?: string; isCrossRepository?: boolean }>(
    ['pr', 'view', pr, '--json', 'headRefOid,headRefName,isCrossRepository'],
  )
  if (view?.headRefOid === undefined || view.headRefName === undefined) return undefined
  // A fork PR can reuse a fleet branch NAME; its head is not code this fleet
  // dispatched, and it must never be fetched and run here.
  if (view.isCrossRepository !== false) return undefined
  return { sha: view.headRefOid, branch: view.headRefName }
}

/**
 * The environment the judged commit's test code runs in: what a test runner
 * needs and none of the credentials in the tick's own environment (GitHub and
 * reviewer tokens). This is credential hygiene, NOT a sandbox: the child still
 * runs as the operator's OS user, so it can read files that user can read
 * (including `gh`'s stored token under the real home) and reach the network.
 * What bounds the exposure is who can trigger it: only a commit pushed to the
 * item's own same-repo fleet branch, which needs write access to this
 * repository, the same population whose code the tick already runs in
 * `verifyMechanical` against a worker's worktree. Real isolation (a container
 * or an unprivileged service account) is separate work; until then do not
 * widen who can reach this path.
 */
function scrubbedTestEnv(tmp: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: tmp,
    TMPDIR: tmp,
    LANG: process.env['LANG'] ?? 'C.UTF-8',
    CI: 'true',
  }
}

/**
 * #2738: mechanical verification of one commit of an open PR, by running the
 * `fleet/verify` gate itself (`runVerifyCi`) — the same code, the same
 * `vitest run --config <suite config>` per routed suite, the same trust-anchor
 * read — against a `git archive` export of exactly that
 * commit, with git decisions made in this trusted checkout. Not against a
 * worker's worktree: settle() destroyed it, and a verdict about "whatever was
 * in a working directory" is how round 1 on #2737 reported a runner that
 * crashed at module load as a failing suite. Returns the report the gate's
 * last `verifyMechanical` call produced.
 */
export async function verifyOpenPrHead(input: { lane: Lane; pr: string; headSha: string; branch: string }): Promise<VerifyReport> {
  const n = input.pr.replace(/^.*\//, '')
  const git = async (...args: string[]): Promise<string> =>
    (await execFileAsync('git', ['-C', REPO_ROOT, ...args], { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim()
  await git('fetch', '--quiet', 'origin', 'main', `+refs/pull/${n}/head:refs/fleet-reverify/${n}`)
  const fetched = await git('rev-parse', `refs/fleet-reverify/${n}`)
  if (fetched !== input.headSha) {
    throw new Error(`PR ${n}'s head moved while it was being fetched (${input.headSha.slice(0, 12)} -> ${fetched.slice(0, 12)}); retrying next pass`)
  }
  const baseSha = await git('rev-parse', 'origin/main')
  const tmp = mkdtempSync(join(tmpdir(), 'llamenos-fleet-reverify-'))
  const headDir = join(tmp, 'head')
  mkdirSync(headDir)
  try {
    await git('archive', '--format=tar', `--output=${join(tmp, 'head.tar')}`, input.headSha)
    await execFileAsync('tar', ['-xf', join(tmp, 'head.tar'), '-C', headDir], { timeout: 300_000 })
    // What `fleet-verify.yml` does to its export before the gate runs: without
    // the link the gate refuses the export as an untrusted test root. This
    // grants the test child nothing it did not already have: it runs as the
    // tick's own OS user, which can write the trusted install with or without
    // the link (see `scrubbedTestEnv` — hygiene, not a sandbox). Real
    // isolation is separate work; do not widen who can reach this path.
    await linkTrustedModules(headDir, join(REPO_ROOT, 'node_modules'))
    const ctx: CiContext = {
      branch: input.branch, repoDir: REPO_ROOT, headDir,
      baseSha, headSha: input.headSha, pr: n,
    }
    let last: VerifyReport | undefined
    const verdict = await runVerifyCi({
      ctx,
      lanes: () => loadGrantableLanes(REPO_ROOT, LANE_MODES_FILE, rejectLogger),
      verify: async (v) => { last = await verifyMechanical({ ...v, testEnv: scrubbedTestEnv(tmp) }); return last },
      pathExists: existsSync,
      log,
    })
    if (last === undefined) throw new Error(`the verify gate produced no report: ${verdict.summary}`)
    return last
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** #2738: re-fire `fleet/review` on a head that now passes. A push never
 *  starts a review, and the previous request is still pending, so it is
 *  cycled (DELETE then POST) and confirmed by the event count. */
async function requestReviewOnNewHead(pr: string, branch: string): Promise<string> {
  const r = await refireReviewRequest({ pr, headRefName: branch }, defaultReviewRequestAtOpenDeps(log))
  if (r.kind === 'requested') return `Review re-requested from ${r.reviewer}.`
  if (r.kind === 'unverified') return `Review re-requested from ${r.reviewer}, but whether it fired could not be confirmed (${r.reason}).`
  throw new Error(r.kind === 'failed' ? r.reason : `review request not made (${r.kind})`)
}

/**
 * The fleet's ONE arming call, and it merges nothing itself: it asks GitHub
 * to merge later, on GitHub's terms — every required check green on that
 * exact head SHA (`ci-status`, `fleet/verify`, `fleet/review`) plus any
 * code-owner approval `CODEOWNERS` demands. A push to the branch invalidates
 * the per-SHA checks, so the verified-commit pin `mergePr` used to enforce
 * with `--match-head-commit` is now a property of the platform rather than a
 * flag this process remembers to pass.
 *
 * Reached only after mechanical verification AND the non-author review have
 * both passed — see tick.ts. No bypass flag is passed here and none may ever
 * be added: see the rail in tests/orchestrator/guards.test.ts.
 *
 * No `--delete-branch`: `gh` REFUSES it outright when the target branch has a
 * merge queue ("Cannot use `-d` or `--delete-branch` when merge queue
 * enabled"), and `main` has one — so passing it made this call fail for every
 * PR the fleet opened, which is #1804. Branch deletion is not lost: the
 * repository sets `delete_branch_on_merge`, so GitHub deletes the head branch
 * itself once the queue merges.
 */
async function enableAutoMerge(pr: string): Promise<void> {
  // Every arm goes through armAutoMergeWithQueueClearance, which applies the
  // `queue-cleared` label to a fleet-dispatched PR first (#2689) — see there.
  await armAutoMergeWithQueueClearance(pr, {
    readPr: async (n) => {
      const raw = JSON.parse(await gh(['pr', 'view', n, '--json', 'headRefName,labels'])) as
        { headRefName?: unknown; labels?: { name?: unknown }[] }
      if (typeof raw.headRefName !== 'string' || !Array.isArray(raw.labels)) {
        throw new Error(`could not read PR ${n}'s head branch and labels`)
      }
      return { headRefName: raw.headRefName, labels: raw.labels.flatMap((l) => (typeof l.name === 'string' ? [l.name] : [])) }
    },
    readQueueHistory: (n) => readQueueHistory(n, log),
    addHoldLabel: async (n) => { await gh(['pr', 'edit', String(n), '--add-label', MERGE_HOLD_LABEL]) },
    postPrComment: async (n, body) => { await gh(['pr', 'comment', String(n), '--body', body]) },
    addQueueClearedLabel: async (n) => { await gh(['pr', 'edit', n, '--add-label', QUEUE_CLEARED_LABEL]) },
    removeQueueClearedLabel: async (n) => {
      try {
        await gh(['pr', 'edit', n, '--remove-label', QUEUE_CLEARED_LABEL])
      } catch (e) {
        log(`auto-merge: could not remove ${QUEUE_CLEARED_LABEL} from PR ${n}: ${errMsg(e)}`)
      }
    },
    requestAutoMerge: async (n) => { await gh(['pr', 'merge', n, '--auto', '--squash']) },
    log,
  })
}

/** Clears an auto-merge armed by an EARLIER attempt on the same PR before
 *  this one was rejected. The only other `gh pr merge` in the fleet, and it
 *  can only ever UN-arm. */
async function disableAutoMerge(pr: string): Promise<void> {
  await gh(['pr', 'merge', pr, '--disable-auto'])
}

/**
 * GitHub closes an issue when a MERGED pull request's body contains
 * `Closes #<n>`. The fleet's workers are told to write that line themselves
 * (brief.ts), but a brief is an instruction, not a guarantee — and a PR that
 * merges without it leaves its issue open forever, with the work already on
 * `main`. This is the belt to that braces.
 *
 * Returns the body to write, or `null` when the line is already present —
 * so the caller can tell "nothing to do" from "write this", and a second
 * tick over the same PR cannot append the line twice.
 *
 * The match is word-bounded on purpose: `Closes #123` must NOT satisfy item
 * `12`. Without `\b` it would, and the fleet would skip linking issue 12
 * because a DIFFERENT issue happened to be referenced — the issue would stay
 * open and nothing would say why. It is case-insensitive because GitHub's
 * own matching is, and a worker writing `closes #12` has satisfied the
 * requirement.
 */
export function ensureClosesLine(body: string, item: string): string | null {
  const escaped = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(String.raw`\bcloses\s+#${escaped}\b`, 'i').test(body)) return null
  // `Part of #N` is a deliberate statement that this PR does NOT finish the
  // issue (#3219); appending `Closes #N` under it would undo exactly that, and
  // is the partial close the statement exists to prevent. The gate
  // (`judgeCoverage`) is what checks the statement declares a remainder.
  if (new RegExp(String.raw`\bpart\s+of\s+#${escaped}\b`, 'i').test(body)) return null
  return `${body.trimEnd()}\n\nCloses #${item}`
}

export interface IssueLinkDeps {
  /** `undefined` on any read failure, matching `ghJson`'s own contract. */
  readPr(pr: string): Promise<{ body: string; headRefName: string } | undefined>
  editBody(pr: string, body: string): Promise<void>
  log(msg: string): void
}

/**
 * The item number comes from the PR's OWN head branch as GitHub reports it
 * (`fleet/<lane>/<item>`), never from the worker's status file — the same
 * reasoning as `resolveDispatchResult` above: the worker's report is the one
 * source that has already been observed to omit fields it promised.
 *
 * A PR on a non-fleet branch has no issue to link and is left alone.
 */
export async function ensureIssueLinkWith(pr: string, deps: IssueLinkDeps): Promise<void> {
  const view = await deps.readPr(pr)
  if (view === undefined) {
    deps.log(`issue link: could not read PR ${pr} — leaving its body alone`)
    return
  }
  const item = itemIdFromBranch(view.headRefName)
  if (item === undefined) {
    deps.log(`issue link: PR ${pr} is on "${view.headRefName}", not a fleet branch — nothing to link`)
    return
  }
  const updated = ensureClosesLine(view.body, item)
  if (updated === null) return
  await deps.editBody(pr, updated)
  deps.log(`issue link: added "Closes #${item}" to PR ${pr}`)
}

/**
 * `--body-file` from a temp file rather than `--body` with the text as an
 * argv element: a PR body is arbitrary worker-authored prose of unbounded
 * length, and passing it as an argument is how you meet the OS argv limit on
 * exactly the PR whose description was most worth reading.
 */
async function editPrBody(pr: string, body: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'llamenos-fleet-prbody-'))
  try {
    const file = join(dir, 'body.md')
    writeFileSync(file, body)
    await gh(['pr', 'edit', pr, '--body-file', file])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function defaultIssueLinkDeps(): IssueLinkDeps {
  return {
    readPr: (pr) => ghJson<{ body: string; headRefName: string }>(['pr', 'view', pr, '--json', 'body,headRefName']),
    editBody: editPrBody,
    log,
  }
}

async function runTick(): Promise<number> {
  // Issue #1801: never dispatch yesterday's rails. Moving the checkout to
  // origin/main is the wrapper's job, before this process starts (#2515,
  // runtime-sync.ts) — a pass must not swap files under itself or its peers.
  // This gate only logs the revision and its distance from origin/main on
  // every pass, and REFUSES when no automatic move can fix the checkout
  // (dirty, detached, diverged, unverifiable): a fleet that stops and says so
  // beats a fleet silently running code that was never reviewed into place.
  const currency = assessRuntimeCurrency(REPO_ROOT, log)
  if (!currency.ok) {
    process.stderr.write(`ERROR: ${currency.reason ?? 'fleet runtime is not current'}\n`)
    return 1
  }

  // #1868: sweep orphaned merge_group runs BEFORE the pass, on every timer
  // fire — the sweep's interval IS the tick timer's. Runs even when the
  // fleet is halted: it only ever cancels runs whose queue entry no longer
  // exists (work GitHub itself has already discarded), which stops nothing
  // a halt protects, and cancellation preserves the run's logs. Best-effort
  // — a hygiene failure is logged, never fatal to the pass.
  try {
    const sweep = await sweepQueueRuns(defaultQueueSweepDeps())
    log(renderSweepInline(sweep))
    for (const e of sweep.errors) log(`queue-sweep error: ${e}`)
  } catch (e) {
    log(`queue-sweep failed: ${errMsg(e)}`)
  }

  // #3113: a fleet PR whose review request was consumed without a verdict has
  // no event left that could start the engine again, so it waits for a human
  // forever. Re-request it (comment-review recovery included) and confirm a run
  // started — the comment-review recovery (a COMMENT as the codeowner) only
  // when the operator has opted the tick into it. Like the sweep above: before the pass, even when halted — it asks
  // GitHub for a review the fleet already owes and starts no worker — and
  // best-effort, so a failure here is logged and never costs the dispatch.
  try {
    await unstickStalledReviews(defaultUnstickDeps(log, fetchBoardFacts, { commentReview: tickMayCommentAsReviewer() }))
  } catch (e) {
    log(`review-unstick failed: ${errMsg(e)}`)
  }

  const lanes = await loadLanes(REPO_ROOT, LANE_MODES_FILE, rejectLogger)

  const deps: TickDeps = {
    lanes,
    now: () => Date.now(),
    acquireLock: acquire,
    checkHalt,
    resumeFleet: resume,
    readLedger: readAll,
    resumedAt: readResumedAt,
    listItems: (lane) => new GitHubSource(lane.requireLabel, lane.milestone).list(),
    readLabels: (id) => new GitHubSource('').labels(id),
    findOpenPr,
    prHead,
    verifyOpenPrHead,
    requestReviewOnNewHead,
    claimReentry: (pr, sha) => claimReentry(pr, sha),
    findWedge,
    readTree: readTrackedTree,
    relabelLane,
    dispatch: realDispatch,
    verifyMechanical,
    prDiff,
    secondOpinion,
    postReview,
    commentOnPr,
    reviseWithWorker,
    haltFleet: halt,
    enableAutoMerge,
    disableAutoMerge,
    commentOnIssue,
    settle: settleItem,
    record: append,
    log,
  }
  const salvageNote = await maintainSalvage()
  await maintainLeftovers()
  const r = await tick(deps)
  log(JSON.stringify(r))

  // R1: `attempted` counts every dispatch() call, success or failure; `failed`
  // is the subset that threw. Printing both means "N attempted" never reads
  // as "N succeeded".
  process.stdout.write(
    `ran: ${r.ran} attempted: ${r.attempted} failed: ${r.failed} shadowed: ${r.shadowed} rejections: ${r.rejections.length}\n`,
  )
  // #1764 / #2623: routing findings are printed beside the counts, so an item
  // that will move — or that no lane can take — is never a silent rejection.
  for (const m of r.misrouted) {
    process.stdout.write(
      `misrouted: #${m.id} ${m.from === undefined ? '(no lane label)' : `lane:${m.from}`} -> ` +
      `${m.to === undefined ? 'NO LANE OWNS ITS PATHS' : `lane:${m.to}`}${m.paths.length > 0 ? ` (${m.paths.join(', ')})` : ''}\n`,
    )
  }
  if (r.unrouted.length > 0) {
    process.stdout.write(`unrouted: ${r.unrouted.length} dispatchable issue(s) claimable by no lane: ${r.unrouted.map((id) => `#${id}`).join(', ')}\n`)
  }

  // Issue #2699: the standing backlog of salvage branches, once per pass, next
  // to the numbers an operator already reads.
  if (salvageNote.length > 0) process.stdout.write(`${salvageNote}\n`)

  // R3: tick() never throws — an aborted: 'error' pass is the CLI's first and
  // only chance to make an operator-visible distinction between "a quiet
  // night" and "something broke".
  if (r.aborted === 'error') {
    process.stderr.write(`ERROR: tick pass aborted with an error: ${r.errorMessage ?? '(no message)'}\n`)
    return 1
  }
  if (r.aborted !== undefined) {
    process.stdout.write(`aborted: ${r.aborted}${r.breakerReason ? ` (${r.breakerReason})` : ''}\n`)
  }
  if (r.halted) {
    process.stdout.write(`halted: ${r.haltReason ?? 'unknown'}\n`)
  }
  return 0
}

/**
 * Issue #2699: the per-pass salvage housekeeping. Retires the branches that
 * provably hold nothing (`retireObsoleteSalvage`) and returns the one-line
 * state of what is left, so the backlog is visible without anyone knowing to
 * look for it. Best-effort: a failure here is logged and must never cost the
 * dispatch pass, which is why it returns a string and never throws.
 */
async function maintainSalvage(): Promise<string> {
  try {
    const before = await salvageInventory(REPO_ROOT)
    const retired = await retireObsoleteSalvage(REPO_ROOT, before, log)
    const gone = new Set(retired.map((e) => e.branch))
    const note = salvageLine(before.filter((e) => !gone.has(e.branch)), retired.length)
    if (note.length > 0) log(note)
    return note
  } catch (e) {
    log(`salvage: inventory failed: ${errMsg(e)}`)
    return ''
  }
}

/**
 * Issue #3256: the per-pass reaper for what a killed worker leaves running — an
 * orphaned dev server or watcher, an abandoned compose stack (each with its own
 * PostgreSQL). `settle()` covers a worker the fleet finished; this covers one
 * that was killed (wall clock, OOM) before any pass could settle it. Best-effort:
 * never throws, and a failure here must never cost the dispatch pass.
 */
async function maintainLeftovers(): Promise<void> {
  try {
    for (const line of await sweepLeftovers(REPO_ROOT)) log(`leftovers: ${line}`)
  } catch (e) {
    log(`leftovers: sweep failed: ${errMsg(e)}`)
  }
}

function status(): number {
  const recent = since(24 * 3_600_000)
  const byOutcome = new Map<string, number>()
  for (const r of recent) byOutcome.set(r.outcome, (byOutcome.get(r.outcome) ?? 0) + 1)

  // Issue #817: a quota-shaped halt is self-healing (see tick.ts) — reporting
  // it as the same `halted: YES` a human-declared halt gets would send an
  // operator to run `resume` for a condition that clears itself.
  const haltedNow = haltedLocally()
  const haltReasonNow = haltedNow && existsSync(HALT_REASON_FILE) ? readFileSync(HALT_REASON_FILE, 'utf8').trim() : undefined
  if (haltedNow && isQuotaHaltReason(haltReasonNow)) {
    const resumeAt = haltReasonNow !== undefined ? parseQuotaResumeAt(haltReasonNow) : undefined
    const until = resumeAt !== undefined ? new Date(resumeAt).toISOString() : 'unknown'
    process.stdout.write(`status: degraded — engine quota exhausted until ${until}\n`)
  } else {
    process.stdout.write(`halted: ${haltedNow ? 'YES' : 'no'}\n`)
  }
  process.stdout.write(`runs (24h): ${recent.length}\n`)
  for (const [k, v] of [...byOutcome].sort()) process.stdout.write(`  ${k}: ${v}\n`)
  process.stdout.write(`limits: ${LIMITS.maxDispatchesPerHour}/h, halt after ${LIMITS.consecutiveFailuresToHalt} consecutive failures\n`)

  // R3: surface the last tick's error state here too — status is the command
  // an operator runs to ask "is this thing OK", and an errored pass must be
  // impossible to mistake for a quiet one.
  const last = lastTickResult()
  if (last?.aborted === 'error') {
    process.stdout.write(`last tick: ERROR — ${last.errorMessage ?? '(no message)'}\n`)
    return 1
  }
  process.stdout.write(`last tick: ${last ? `ok (attempted ${last.attempted}, failed ${last.failed}, shadowed ${last.shadowed})` : 'none recorded yet'}\n`)
  return 0
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// ---------------------------------------------------------------------------
// status <issue> — G1: everything derived on read, nothing from a label.
// ---------------------------------------------------------------------------

export interface StatusItemDeps {
  /** Every ledger row for this item, any order. */
  readRows(itemId: string): RunRecord[]
  /** `undefined` on any read failure, matching `ghJson`'s own contract. */
  readPr(pr: string): Promise<PrFacts | undefined>
  /** `undefined` when the check itself could not be answered (network/auth) —
   *  distinct from a confirmed `false` ("definitely gone"). */
  branchExistsOnOrigin(branch: string): Promise<boolean | undefined>
  findWorktreeForBranch(branch: string): Promise<string | undefined>
}

/**
 * DI-shaped exactly like `revert`/`runIntegrateWith` above, so `gh` and `git`
 * are mocked at this boundary in tests rather than by mocking `child_process`
 * globally. Pulls the most recent PR/branch this item's ledger rows recorded
 * (an item can accumulate several attempts; only the latest PR/branch is
 * still meaningful) and hands everything to `deriveItemStatus` (status.ts),
 * which is pure and reads no label.
 */
export async function statusForItemWith(itemId: string, deps: StatusItemDeps): Promise<string> {
  const rows = deps.readRows(itemId)
  const byRecency = [...rows].sort((a, b) => b.ts - a.ts)
  const latestPr = byRecency.find((r) => r.pr !== undefined)?.pr
  const latestBranch = byRecency.find((r) => r.branch !== undefined)?.branch

  const [pr, branchExists, worktree] = await Promise.all([
    latestPr !== undefined ? deps.readPr(latestPr) : Promise.resolve(undefined),
    latestBranch !== undefined ? deps.branchExistsOnOrigin(latestBranch) : Promise.resolve(undefined),
    latestBranch !== undefined ? deps.findWorktreeForBranch(latestBranch) : Promise.resolve(undefined),
  ])

  return renderItemStatus(deriveItemStatus({
    itemId, rows, pr, branchExists, worktreeExists: latestBranch !== undefined ? worktree !== undefined : undefined,
  }))
}

interface GhPrView {
  state: string
  headRefOid: string
  reviews: { state: string; author: { login: string } }[]
}

function normalizePrState(state: string): PrState {
  if (state === 'MERGED') return 'MERGED'
  if (state === 'CLOSED') return 'CLOSED'
  return 'OPEN'
}

async function readPr(pr: string): Promise<PrFacts | undefined> {
  const view = await ghJson<GhPrView>(['pr', 'view', pr, '--json', 'state,headRefOid,reviews'])
  if (view === undefined) return undefined
  return {
    number: pr,
    state: normalizePrState(view.state),
    headRefOid: view.headRefOid,
    reviews: view.reviews.map((r) => ({ state: r.state, author: r.author.login })),
  }
}

/**
 * `git ls-remote --exit-code` exits 2 specifically for "no matching refs" —
 * a confirmed, definite "the branch is gone" — and non-zero for any other
 * reason (network, auth) means the check itself failed, which must read as
 * `undefined` ("unknown"), never be conflated with a confirmed `false`.
 */
async function branchExistsOnOrigin(branch: string): Promise<boolean | undefined> {
  try {
    await execFileAsync('git', ['ls-remote', '--exit-code', '--heads', 'origin', branch], { cwd: REPO_ROOT, timeout: 15_000 })
    return true
  } catch (e) {
    const err = e as { code?: number }
    return err.code === 2 ? false : undefined
  }
}

function defaultStatusItemDeps(): StatusItemDeps {
  return {
    readRows: (itemId) => readAll().filter((r) => r.itemId === itemId),
    readPr,
    branchExistsOnOrigin,
    findWorktreeForBranch: (branch) => findWorktreeForBranch(REPO_ROOT, branch),
  }
}

async function runStatusForItem(itemId: string): Promise<number> {
  process.stdout.write(await statusForItemWith(itemId, defaultStatusItemDeps()) + '\n')
  return 0
}

/**
 * The comment posted on the PR being reverted. Merges land `--squash`
 * specifically so a revert is always exactly one commit on `main` to undo —
 * this says so on the PR itself, for whoever finds it later wondering what
 * happened. `revert` does not touch the linked issue's labels: a human
 * decides what state the work should be in after a revert, not the fleet —
 * the fleet's job here is to undo its own artifact, not to render a
 * judgement about the work.
 */
const REVERT_COMMENT =
  'Reverted by `llamenos-fleet revert`. Merges land `--squash`, so this PR was exactly one ' +
  "commit on main — that commit is being undone. This does not relabel the linked issue: a " +
  'human decides what state the work should be in after a revert, not the fleet.'

export interface RevertDeps {
  findRecord(runId: string): RunRecord | undefined
  findWorktreeForBranch(branch: string): Promise<string | undefined>
  destroyWorktree(worktree: string): Promise<void>
  closePr(pr: string, comment: string): Promise<void>
  deleteBranch(branch: string): Promise<void>
  log(msg: string): void
}

/**
 * Undoes exactly one dispatched run's own artifact: the PR (closed, with the
 * branch deleted) and, since a squashed PR merge and a still-open PR both
 * leave a branch behind, the worktree and local branch too. Order matters —
 * git refuses to delete a branch that is checked out in any worktree — so
 * the worktree is torn down FIRST, freeing the branch, before either the PR
 * close or the explicit local branch delete run.
 *
 * A run with no `pr` (dispatch failed before one ever opened) still gets its
 * worktree and branch cleaned up; a run with no `branch` at all (dispatch
 * failed before even that) has nothing left to clean up beyond the ledger
 * lookup itself.
 */
export async function revert(runId: string, deps: RevertDeps): Promise<number> {
  const record = deps.findRecord(runId)
  if (record === undefined) {
    process.stderr.write(`revert: no ledger record found for runId "${runId}"\n`)
    return 1
  }

  if (record.branch !== undefined) {
    const worktree = await deps.findWorktreeForBranch(record.branch)
    if (worktree !== undefined) {
      try {
        await deps.destroyWorktree(worktree)
      } catch (e) {
        deps.log(`revert ${runId}: failed to remove worktree ${worktree}: ${errMsg(e)}`)
      }
    }
  }

  if (record.pr !== undefined) {
    try {
      await deps.closePr(record.pr, REVERT_COMMENT)
    } catch (e) {
      deps.log(`revert ${runId}: failed to close PR ${record.pr}: ${errMsg(e)}`)
    }
  }

  if (record.branch !== undefined) {
    try {
      await deps.deleteBranch(record.branch)
    } catch (e) {
      deps.log(`revert ${runId}: failed to delete branch ${record.branch}: ${errMsg(e)}`)
    }
  }

  deps.log(`REVERTED ${runId} (lane=${record.lane} item=${record.itemId})`)
  process.stdout.write(`reverted ${runId} (lane=${record.lane} item=${record.itemId})\n`)
  return 0
}

function defaultRevertDeps(): RevertDeps {
  return {
    findRecord: (runId) => readAll().find((r) => r.runId === runId),
    findWorktreeForBranch: (branch) => findWorktreeForBranch(REPO_ROOT, branch),
    destroyWorktree,
    closePr: async (pr, comment) => {
      await gh(['pr', 'close', pr, '--delete-branch', '--comment', comment])
    },
    deleteBranch: (branch) => deleteLocalBranch(REPO_ROOT, branch),
    log,
  }
}

const DEFAULT_DIGEST_HOURS = 12

/**
 * Pure assembly of `digest.ts`'s `DigestInput` from already-gathered facts —
 * split out from `runDigest` so the one property that matters most (a
 * source-unreadable last pass produces a degraded banner) is testable
 * without a filesystem or a `gh` call in sight.
 *
 * `lastTick` comes from the fleet log's own JSON-encoded `TickResult` lines
 * (`lastTickResult`, above) — `digest` is a separate process invocation from
 * `tick`, so this is the only channel carrying a pass's `rejections` and
 * `aborted` state forward to it.
 */
export function digestInputFrom(
  lastTick: TickResult | undefined,
  halted: boolean,
  haltReason: string | undefined,
  lanes: LaneStatus[],
  recentRuns: RunRecord[],
  dependency: DependencyReport,
  repoRoot: string,
  // G1: already LIVE-filtered by the caller (runDigest) — see
  // digest.ts's `DigestInput.awaitingHuman` and `waitingOnHuman`'s own
  // comment. Defaults to `[]` so every existing call site (and every test
  // that predates G1) keeps compiling and rendering an empty section rather
  // than being forced to thread a live `gh` result through.
  awaitingHuman: RunRecord[] = [],
  // Issue #2699: the salvage backlog, read live by the caller.
  salvage: SalvageInventoryEntry[] | undefined = undefined,
): DigestInput {
  return {
    halted,
    haltReason,
    resumeCommand: resumeCommand(repoRoot),
    lanes,
    recentRuns,
    awaitingHuman,
    salvage,
    rejections: lastTick?.rejections ?? [],
    dependency,
    // R3/digest hardening: tick() reports `aborted: 'source-unreadable'`
    // when a lane's board could not be read, running zero dispatches without
    // halting the fleet. That is exactly the reference system's original
    // failure mode (a credential problem made every read fail, and the
    // digest reported a quiet night over a 98-card backlog) — this is the
    // one line that keeps a source-read failure from rendering identically
    // to a healthy, quiet one.
    sourceUnreadable: lastTick?.aborted === 'source-unreadable',
  }
}

/**
 * G1: turns `waitingOnHuman`'s ledger-only candidates into the actual answer
 * by asking `gh` — live, every call — whether each candidate's PR is still
 * open and unmerged. A candidate with no `pr` at all (dispatch never got
 * that far) or whose live `gh` read fails is dropped rather than assumed:
 * this section exists so an operator can trust it, and "we couldn't check"
 * must never render identically to "yes, waiting."
 */
export async function resolveAwaitingHumanWith(
  candidates: RunRecord[],
  readPrFn: (pr: string) => Promise<PrFacts | undefined>,
): Promise<RunRecord[]> {
  const resolved = await Promise.all(candidates.map(async (r): Promise<RunRecord | undefined> => {
    if (r.pr === undefined) return undefined
    const pr = await readPrFn(r.pr)
    return pr !== undefined && pr.state === 'OPEN' ? r : undefined
  }))
  return resolved.filter((r): r is RunRecord => r !== undefined)
}

async function resolveAwaitingHuman(candidates: RunRecord[]): Promise<RunRecord[]> {
  return resolveAwaitingHumanWith(candidates, readPr)
}

async function runDigest(hoursArg?: string): Promise<number> {
  let hours = DEFAULT_DIGEST_HOURS
  if (hoursArg !== undefined) {
    const parsed = Number(hoursArg)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      process.stderr.write(`digest: invalid hours "${hoursArg}"\n`)
      return 1
    }
    hours = parsed
  }

  const lanes = await loadLanes(REPO_ROOT, LANE_MODES_FILE, rejectLogger)
  const haltedNow = haltedLocally()
  const haltReason = haltedNow && existsSync(HALT_REASON_FILE)
    ? readFileSync(HALT_REASON_FILE, 'utf8').trim()
    : undefined
  const dependency = checkDispatchDependency()
  const recentRuns = since(hours * 3_600_000)
  const awaitingHuman = await resolveAwaitingHuman(waitingOnHuman(recentRuns))

  const input = digestInputFrom(
    lastTickResult(),
    haltedNow,
    haltReason,
    lanes.map((l) => ({ id: l.id, mode: l.mode })),
    recentRuns,
    dependency,
    REPO_ROOT,
    awaitingHuman,
    await salvageInventory(REPO_ROOT),
  )
  const body = renderDigest(input)
  // Issue #838: journal/stdout output is unchanged by this fix — this is the
  // secondary, best-effort channel `notify.ts` and `log()` already covered;
  // the GitHub post below is the new deterministic, always-visible one.
  process.stdout.write(body + '\n')

  // The deterministic, always-visible channel (issue #838): a dedicated,
  // pinned GitHub issue, posted to via the WorkSink port. Best-effort by
  // construction — GitHub being unreachable must never fail this command,
  // since the digest was already printed above.
  try {
    const issueId = await ensureDigestIssue()
    if (issueId === undefined) {
      log('digest: could not resolve or create the digest issue — GitHub comment skipped this pass')
    } else {
      const lastDigestAt = readLastDigestAt()
      // First run ever (no marker yet): fall back to the same `hours`
      // window already used for `recentRuns` above rather than every ledger
      // row this fleet has ever written.
      const sinceRows = lastDigestAt !== undefined ? readAll().filter((r) => r.ts > lastDigestAt) : recentRuns
      const [fleetPrs, humanQueue] = await Promise.all([
        resolveFleetPrStates(fleetPrsFromRuns(sinceRows)),
        defaultFetchHumanQueue(),
      ])
      const githubBody = [
        body,
        renderHumanQueueSection(humanQueue ?? []),
        renderFleetPrsSection(fleetPrs),
      ].join('\n\n')
      const now = Date.now()
      await postDigestComment(new GitHubSink(), issueId, digestRunId(now), githubBody)
      writeLastDigestAt(now)
    }
  } catch (e) {
    log(`digest: posting to GitHub failed: ${errMsg(e)}`)
  }

  // Best-effort, per notify.ts's own contract: a webhook or command sink
  // being unreachable must never fail this command — the digest was still
  // printed above (and to LOG_FILE via `log`), which is the fallback
  // delivery a fresh checkout with nothing configured relies on. This is
  // the operator's OWN notification client (§5.9) — optional and secondary
  // to the GitHub post above, not a replacement for it.
  const result = await notify('Llámenos fleet digest', body)
  if (!result.ok) {
    for (const e of result.errors) log(`digest notify sink failed: ${e}`)
  }
  return 0
}

// ---------------------------------------------------------------------------
// plan — the Planner role, wired to the only sanctioned issue-creation path
// ---------------------------------------------------------------------------

/** The document the Planner reads to decide what to propose next. Missing
 *  entirely is not an error here — the Planner still runs, just with less
 *  context, and its own near-duplicate check and `agent-proposed` gate are
 *  unaffected either way. */
const GOAL_DOCUMENT_PATH = process.env['FLEET_GOAL_DOCUMENT']
  ?? join(REPO_ROOT, 'docs', 'superpowers', 'plans', '2026-09-12-fleet-live-dispatch.md')

const PLANNER_MODEL = 'opus' // "the most capable model at high effort" per the design spec
const PLANNER_MAX_TURNS = 4
const PLANNER_TIMEOUT_MS = 15 * 60_000

/**
 * One-shot, read-only model invocation — the Planner's ENTIRE effectful
 * surface (see `proposeIssues`'s own boundary comment in roles/planner.ts).
 * `--permission-mode plan` is the same enforcement `review.ts` uses for the
 * non-author verifier: the model can reason over the prompt handed to it,
 * but cannot edit a file or run a destructive command even if it tried.
 */
async function invokePlannerModel(prompt: string): Promise<string> {
  const call = execFileAsync('claude', [
    '--print', '--permission-mode', 'plan', '--model', PLANNER_MODEL, '--max-turns', String(PLANNER_MAX_TURNS),
  ], { timeout: PLANNER_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
  call.child?.stdin?.end(prompt)
  const { stdout } = await call
  return stdout
}

/** The FULL open backlog, unfiltered by any lane's `requireLabel` — the
 *  Planner's near-duplicate check (`isNearDuplicate` in roles/planner.ts)
 *  needs every open issue, not just the subset already admitted to a lane's
 *  dispatch queue. `GitHubSource` is deliberately not reused here: its
 *  `list()` always filters by a required label, which is exactly what this
 *  read must NOT do. */
async function listOpenBacklog(): Promise<WorkItem[]> {
  const raw = await ghJson<RawIssue[]>([
    'issue', 'list', '--state', 'open', '--limit', '200',
    '--json', 'number,title,body,url,state,labels,createdAt',
  ])
  return raw === undefined ? [] : raw.map(toWorkItem)
}

export interface PlanDeps {
  listOpenBacklog(): Promise<WorkItem[]>
  readRecentRuns(): RunRecord[]
  readGoalDocument(): string
  invoke(prompt: string): Promise<string>
  /**
   * The ONLY function in this file allowed to actually create a GitHub
   * issue for a plan proposal, and it is typed to accept nothing but the
   * argv `buildIssueCreateArgs` itself produces — there is no other
   * parameter shape a caller could construct issue-create argv from, so
   * this path cannot be bypassed by handing it a hand-assembled arg list
   * that "forgot" a label.
   */
  createIssue(args: ReturnType<typeof buildIssueCreateArgs>): Promise<string>
  /**
   * Makes sure the `agent-proposed` label exists, carrying the question it
   * asks as its description (#1815). Typed to the one argv
   * `buildProposalLabelArgs` produces, like `createIssue`. Run before the
   * first issue is created: `gh issue create --label` refuses a missing label.
   */
  ensureProposalLabel(args: ReturnType<typeof buildProposalLabelArgs>): Promise<void>
  log(msg: string): void
}

/**
 * Turns each of the Planner's proposals into a real GitHub issue through
 * `buildIssueCreateArgs` — the only sanctioned path, per roles/planner.ts's
 * own module comment — so `agent-proposed` is attached unconditionally on
 * every issue this command creates, with no parameter anywhere in this
 * function that could suppress it.
 */
export async function runPlanWith(deps: PlanDeps): Promise<number> {
  const [openBacklog, recentRuns, goalDocument] = [
    await deps.listOpenBacklog(), deps.readRecentRuns(), deps.readGoalDocument(),
  ]
  const proposals: ProposedIssue[] = await proposeIssues({
    goalDocument, openBacklog, recentRuns, invoke: deps.invoke,
  })
  if (proposals.length > 0) await deps.ensureProposalLabel(buildProposalLabelArgs())
  for (const proposal of proposals) {
    const args = buildIssueCreateArgs(proposal)
    const out = await deps.createIssue(args)
    deps.log(`plan: created issue for lane ${proposal.lane} (${AGENT_PROPOSED_LABEL}): ${out.trim()}`)
  }
  process.stdout.write(`plan: proposed ${proposals.length} issue(s), each created with ${AGENT_PROPOSED_LABEL} attached\n`)
  return 0
}

function defaultPlanDeps(): PlanDeps {
  return {
    listOpenBacklog,
    readRecentRuns: () => readAll(),
    readGoalDocument: () => (existsSync(GOAL_DOCUMENT_PATH) ? readFileSync(GOAL_DOCUMENT_PATH, 'utf8') : ''),
    invoke: invokePlannerModel,
    createIssue: (args) => gh(args),
    ensureProposalLabel: async (args) => { await gh(args) },
    log,
  }
}

async function runPlan(): Promise<number> {
  return runPlanWith(defaultPlanDeps())
}

// ---------------------------------------------------------------------------
// integrate — the Integrator role's DIRTY-PR update sweep
// ---------------------------------------------------------------------------

/**
 * The fleet's own branch-naming convention (`realDispatch` above builds
 * branches shaped `fleet/${lane.id}/${item.id}`). This is a SCOPE decision
 * for `integrate` only — which PRs it bothers to update — not a security
 * guard: `updateBranchFromMain` (integrator.ts) never force-pushes anything
 * for any branch, fleet-owned or not, so there is no destructive capability
 * here left to gate. It exists purely so `integrate` does not spend its
 * sweep updating a human's own open PR from `main` uninvited.
 */
function isFleetDispatchedBranch(branch: string): boolean {
  return /^fleet\/[^/]+\/[^/]+$/.test(branch)
}

export interface DirtyFleetPr { pr: string; branch: string }

export interface IntegrateDeps {
  /** Every OPEN pull request whose merge state is conflicted — GitHub's
   *  derived `mergeStateStatus: DIRTY` or the lazy `mergeable: CONFLICTING`
   *  (#1842: either one is decisive) — and whose branch the fleet itself
   *  dispatched (`isFleetDispatchedBranch`) — a human's own dirty PR is
   *  never in this list, purely so `integrate` doesn't touch a PR it
   *  didn't open. */
  listDirtyFleetPrs(): Promise<DirtyFleetPr[]>
  findWorktreeForBranch(branch: string): Promise<string | undefined>
  updateBranch(input: UpdateBranchInput): Promise<UpdateBranchResult>
  commentOnPr(pr: string, body: string): Promise<void>
  /** Re-request the non-author review after a successful update push
   *  (#1842): the push moved the head, so the prior `fleet/review` verdict
   *  — however legitimate when it was earned — no longer describes the
   *  current diff, and a push never starts a review on its own (#1760).
   *  Best-effort: a throw is logged, never propagated. */
  requestReview(pr: string, branch: string): Promise<void>
  /** The review volley's write fence (spec §5.2): on a PR the daemon
   *  manages, its per-PR push lock, refused while the daemon holds it. */
  pushFence(pr: string): Promise<{ ok: true; release: () => void } | { ok: false; reason: string }>
  log(msg: string): void
}

/**
 * Sweeps every conflicted PR the fleet itself dispatched and brings it up
 * to date with `main` via `updateBranchFromMain` (integrator.ts) — a merge
 * plus an ordinary, non-force push, never a rebase. A branch with no
 * worktree left (already cleaned up by `settle`) is skipped rather than
 * guessed at; a merge conflict is commented on the PR naming the
 * conflicting paths, never resolved automatically.
 *
 * After a successful update+push the review is re-requested (#1842): the
 * conflicted PR's old green checks were stale by construction, and the new
 * head needs a fresh `fleet/review` verdict, which only a
 * `review_requested` event can start.
 */
export async function runIntegrateWith(deps: IntegrateDeps): Promise<number> {
  const dirty = await deps.listDirtyFleetPrs()
  let updated = 0
  let needsHuman = 0

  for (const { pr, branch } of dirty) {
    const worktree = await deps.findWorktreeForBranch(branch)
    if (worktree === undefined) {
      deps.log(`integrate: no worktree found for dirty branch "${branch}" (pr ${pr}) — skipping`)
      continue
    }
    const fence = await deps.pushFence(pr)
    if (!fence.ok) {
      deps.log(`integrate: skipping "${branch}" (pr ${pr}): ${fence.reason}`)
      continue
    }
    let result: UpdateBranchResult
    try {
      result = await deps.updateBranch({ worktree, branch })
    } finally {
      fence.release()
    }
    if (result.pushed) {
      updated++
      deps.log(`integrate: updated and re-pushed "${branch}" (pr ${pr})`)
      try {
        await deps.requestReview(pr, branch)
        deps.log(`integrate: re-requested the review on "${branch}" (pr ${pr}) — the push moved the head, so the prior verdict no longer applies`)
      } catch (e) {
        deps.log(`integrate: review re-request on "${branch}" (pr ${pr}) failed: ${e instanceof Error ? e.message : String(e)} — board's REQUEST_REVIEW row is the backstop`)
      }
    } else {
      needsHuman++
      await deps.commentOnPr(pr, `Integrator: ${result.reason}`)
      deps.log(`integrate: did not update "${branch}" (pr ${pr}): ${result.reason}`)
    }
  }

  process.stdout.write(`integrate: ${updated} updated, ${needsHuman} need a human, out of ${dirty.length} dirty PR(s)\n`)
  return 0
}

async function defaultListDirtyFleetPrs(): Promise<DirtyFleetPr[]> {
  const prs = await ghJson<{ number: number; headRefName: string; mergeStateStatus: string; mergeable: string }[]>([
    'pr', 'list', '--state', 'open', '--limit', '100',
    '--json', 'number,headRefName,mergeStateStatus,mergeable',
  ])
  if (prs === undefined) return []
  return prs
    .filter((p) => (p.mergeStateStatus === 'DIRTY' || p.mergeable === 'CONFLICTING') && isFleetDispatchedBranch(p.headRefName))
    .map((p) => ({ pr: String(p.number), branch: p.headRefName }))
}

function defaultIntegrateDeps(): IntegrateDeps {
  return {
    listDirtyFleetPrs: defaultListDirtyFleetPrs,
    findWorktreeForBranch: (branch) => findWorktreeForBranch(REPO_ROOT, branch),
    updateBranch: updateBranchFromMain,
    pushFence: async (pr) => (await import('./volley/daemon.js')).acquirePushFence(Number(pr), 'integrator'),
    commentOnPr: async (pr, body) => { await gh(['pr', 'comment', pr, '--body', body]) },
    requestReview: async (pr, branch) => {
      await requestReviewAtOpen(
        { pr, headRefName: branch, branchMismatch: undefined },
        defaultReviewRequestAtOpenDeps(log),
      )
    },
    log,
  }
}

async function runIntegrate(): Promise<number> {
  return runIntegrateWith(defaultIntegrateDeps())
}

// ---------------------------------------------------------------------------
// verify-ci / review-ci — the two gates, computed on GitHub's own runners
// ---------------------------------------------------------------------------

/**
 * Both CI entry points take their subject from the environment rather than
 * argv: the workflow already has `github.head_ref` as an expression, and a
 * named variable is harder to get silently wrong than a positional argument.
 * A missing one is a non-zero exit — an entry point that does not know what
 * it is judging must refuse, not guess, and a red job is the right direction.
 *
 * The verdict becomes the EXIT CODE and nothing else. The job's own result is
 * already a check run named `fleet/verify` / `fleet/review`, which is what
 * the ruleset requires; the summary goes to the job log, where a reader
 * follows the red check anyway.
 */
/** Plain stdout, not the fleet log: a CI runner has no fleet state directory
 *  worth writing to, and the job log IS the durable record there. */
const ciLog = (msg: string): void => { process.stdout.write(`${msg}\n`) }

async function runCiGate(job: string, run: (ctx: CiContext) => Promise<CiVerdict>): Promise<number> {
  const ctx = ciContextFromEnv(process.env, REPO_ROOT)
  if (ctx === undefined) {
    process.stderr.write(
      `${job}: FLEET_CI_BRANCH, FLEET_CI_HEAD_DIR, FLEET_CI_HEAD_SHA and FLEET_CI_BASE_SHA ` +
      'must all be set — refusing to judge an unknown tree\n',
    )
    return 2
  }
  const verdict = await run(ctx)
  process.stdout.write(`${job}: ${verdict.ok ? 'PASS' : 'FAIL'} — ${verdict.summary}\n`)
  return verdict.ok ? 0 : 1
}

/**
 * The remedy lines for a head with no verdict of its own (#3058). One place,
 * so `unreviewed`, `tree-changed` and `carried` cannot drift apart again: all
 * three used to print "request a review" with no check that the request could
 * emit an event, and none said where the review it starts shows up.
 */
function writeRerequestAdvice(
  ctx: CiContext,
  event: ReturnType<typeof reviewRequestEventFromEnv>,
  requestedReviewers: readonly string[] | undefined,
): void {
  const [ask] = reviewTriggerLogins(event)
  for (const line of reviewRerequestAdvice({
    pr: ctx.pr,
    branch: ctx.branch,
    ask,
    isAuthorStandIn: ask !== REVIEW_REQUEST_LOGIN,
    alreadyRequested: requestedReviewers,
  })) process.stderr.write(`${REVIEW_JOB}: ${line}\n`)
}

/**
 * `review-gate` — the step `fleet-review.yml` runs BEFORE the review
 * engine, now that the job carries no job-level `if:` at all (#848's
 * fail-open bug — a job instantiated on an event and then skipped by `if:`
 * satisfies branch protection exactly like a green check). Its exit code is
 * what enforces the fail-closed branches of `decideReviewGate`. Every
 * outcome `REVIEW_GATE_STANDING` (ci.ts) classifies `no-verdict` —
 * `review-set-unresolved`, `not-requested`, `unreviewed` (#1564),
 * `tree-changed` (#2014), `carry-unreadable` — exits 1, as does a cached or
 * carried FAIL, which
 * stops every subsequent step (the smoke test, the real review) from ever
 * running: GitHub Actions does not run later steps after one fails unless
 * they opt in with `if: always()`/`if: failure()`, and none of the review
 * steps do. `cache-hit` PASS, `low-tier`, `bot-authored` and
 * `run-engine` exit 0; the `outcome` step output is what the workflow's own
 * `if:` on each later step reads, and `profiles`/`clear_labels` are what it
 * carries into `review-ci` and into the label-clearing job.
 *
 * The non-zero exits for a missing verdict are DERIVED, in one place at the
 * bottom of this function, from `reviewGateFailsClosed`. A branch that
 * explains the outcome but forgets to return 1 is therefore still red: that
 * is precisely how `unreviewed` concluded a `PASS:` on a required context
 * for as long as it did (#1564).
 */
async function runReviewGate(): Promise<number> {
  const ctx = ciContextFromEnv(process.env, REPO_ROOT)
  if (ctx === undefined) {
    process.stderr.write(
      'review-gate: FLEET_CI_BRANCH, FLEET_CI_HEAD_DIR, FLEET_CI_HEAD_SHA and FLEET_CI_BASE_SHA ' +
      'must all be set — refusing to judge an unknown tree\n',
    )
    return 2
  }
  // Read the PR ONCE, live — never from the event payload: a label added
  // after this event fired still counts, and `workflow_dispatch` has no
  // payload at all. Unreadable is `undefined`, which fails closed inside
  // `decideReviewSet`.
  const facts = await readPrFacts(ctx.pr)
  // The live author is the THIRD argument, never a replacement for the
  // event's own: `reviewRequestEventFromEnv` prefers the payload where there
  // is one, so the `review_requested` path is unchanged and only a dispatch
  // (no payload) leans on this read (#1471).
  const event = reviewRequestEventFromEnv(process.env, ctx.branch, facts?.author)
  const request = reviewRequestFor(event)
  const outcome = await decideReviewGate({
    ctx,
    prDiff: () => ciDiff(ctx),
    changedFiles: () => ciChangedFiles(ctx),
    cacheFor: (scope) => artifactReviewCache(process.env['FLEET_REVIEW_CACHE_DIR'], ciLog, scope),
    // The cache KEY (#2014) — the tree a verdict judged, never the diff.
    headTree: () => ciHeadTree(ctx),
    // …and the claim half of it (#2336): the title and body the reviewer
    // judges, from the SAME live read the review set uses below. An
    // unreadable PR is `undefined`, which means no key and no cache hit.
    prClaim: async () => facts?.claim,
    requested: request.requested,
    // A push may republish a verdict but never start one (#1284). Passed as
    // its own fact, not inferred from `requested` being false, so the gate
    // enforces it structurally — see `ReviewGateDeps.republishOnly`.
    republishOnly: isRepublishOnlyEvent(event),
    // Asked only on a push whose diff changed — see `ReviewGateDeps.lastVerdict`.
    lastVerdict: () => lastEarnedVerdict(liveLastVerdictDeps(ctx.pr, ctx.branch, process.env['GITHUB_RUN_ID'], ciLog)),
    // The PASS `review-and-merge` recorded as a check run by the review App
    // on this head (#2884) — asked on the same republish-only path, after
    // the cache, before this gate would fail closed `unreviewed`.
    appRecordedVerdict: (binding) => readAppRecordedVerdict(ctx.headSha, binding, ciLog),
    // Same field `reviewRequestFor` consumed above — the gate uses it to
    // recognise an automated dependency PR by identity, not by branch name.
    prAuthor: event.prAuthor,
    // Every commit's author/committer, so that skip also needs the BRANCH to
    // be all bot — not just the PR's author (`commitsAllBotAuthored`).
    prCommits: () => readPrCommits(ctx.pr, (detail) => ciLog(
      `reading the commits of PR #${ctx.pr} failed — the bot-authored skip does not apply, fails closed: ${detail}`)),
    // The BASE checkout's knope.toml (REPO_ROOT is the trusted base, never
    // the head export): the list of files knope versions, which is what a
    // release PR's diff is checked against (release-shape.ts).
    knopeConfig: async () => readFileSync(join(REPO_ROOT, 'knope.toml'), 'utf8'),
    reviewSet: (changedFiles) => decideReviewSet({
      labels: facts?.labels,
      changedFiles,
      description: facts?.description ?? '',
      resolve: (name) => resolveReviewerLabel(name, join(REPO_ROOT, AGENT_REGISTRY_DIR)),
    }),
    log: ciLog,
  })
  // Every later step in the workflow is gated on `outcome == 'run-engine'`,
  // so an outcome that never reaches `$GITHUB_OUTPUT` makes all of them
  // skip and the job conclude GREEN with no review — invariant 5's exact
  // shape, moved from the job level to the step level. Fail instead.
  const ghOutput = process.env['GITHUB_OUTPUT']
  if (ghOutput === undefined) {
    if (outcome.kind === 'run-engine') {
      process.stderr.write(
        `${REVIEW_JOB}: FAILED — GITHUB_OUTPUT is not set, so this gate cannot tell the workflow to run the ` +
        'review; refusing to let the job conclude green with every reviewing step skipped\n',
      )
      return 1
    }
  } else {
    const clear = outcome.kind === 'run-engine' ? outcome.clearLabels.join(',') : ''
    // The head a carried or superseded verdict was EARNED on, for the
    // outcome title's summary — this run's own head is not the one the
    // reviewers read.
    const earnedOn = outcome.kind === 'carried' || outcome.kind === 'tree-changed' ? outcome.earned.headSha : ''
    appendFileSync(ghOutput, `outcome=${outcome.kind}\nclear_labels=${clear}\nearned_sha=${earnedOn}\n`)
  }
  if (outcome.kind === 'review-set-unresolved') {
    process.stderr.write(
      `${REVIEW_JOB}: FAILED — could not work out which reviews this PR needs, so none were run:\n` +
      `  - ${outcome.reason}\n`,
    )
    return 1
  }
  if (outcome.kind === 'not-requested') {
    // Why THIS event did not count, then whom to ask instead — both derived
    // from the event, because the answer depends on who wrote the PR. The
    // fixed "request `llamenos-auto`" this used to print sent #1183's author
    // to request itself, which GitHub refuses (#1232).
    if (!request.requested) process.stderr.write(`${REVIEW_JOB}: ${request.reason}\n`)
    // On a push the gate got this far only because there was no cached
    // verdict for the diff the push produced — say that, rather than leaving
    // "request a review" to imply the previous one was somehow lost.
    if (isRepublishOnlyEvent(event)) {
      process.stderr.write(
        `${REVIEW_JOB}: no verdict this PR has already earned covers this head's tree — it was opened ` +
          'or pushed without a review being requested for it\n',
      )
    }
    // What to DO about it, from `reviewNotRequestedAdvice` — which refuses to
    // print "request a review from X" when X is ALREADY a requested reviewer,
    // because that is the loop #1471 measured as unable to terminate: GitHub
    // emits no event for a login it already has, and re-adds a CODEOWNER's
    // request the instant it is removed. The live list comes from the same PR
    // read above; `undefined` (unreadable) is not "empty" and says nothing
    // about the re-request rather than promising it works.
    const [ask] = reviewTriggerLogins(event)
    for (const line of reviewNotRequestedAdvice({
      pr: ctx.pr,
      branch: ctx.branch,
      ask,
      isAuthorStandIn: ask !== REVIEW_REQUEST_LOGIN,
      alreadyRequested: facts?.requestedReviewers,
    })) process.stderr.write(`${REVIEW_JOB}: ${line}\n`)
    return 1
  }
  // A push (#1284) onto a tree no cached verdict covers. No model call on
  // either of these, and no review report — the earned verdict's comment is
  // already on the PR from the run that earned it. Both are red: a carried
  // FAIL is still a FAIL, and a PASS for another tree is no verdict about
  // this one (#2014 — #1975 sat CLEAN on exactly that PASS).
  if (outcome.kind === 'carried') {
    process.stderr.write(`${REVIEW_JOB}: FAILED — ${outcome.earned.text}\n`)
    writeRerequestAdvice(ctx, event, facts?.requestedReviewers)
    return 1
  }
  if (outcome.kind === 'tree-changed') {
    process.stderr.write(
      `${REVIEW_JOB}: FAILED — this head's tree (${outcome.cacheKey.headTree ?? 'unreadable'}) has no verdict: ` +
      `the last PASS was earned on ${outcome.earned.headSha}, a different tree, so it does not cover this head\n` +
      `${REVIEW_JOB}: ${outcome.earned.text}\n` +
      `${REVIEW_JOB}: this is not a rejection of the code\n`,
    )
    writeRerequestAdvice(ctx, event, facts?.requestedReviewers)
    return 1
  }
  // #1564: nothing has EVER reviewed this PR, so this check has nothing to
  // report — and a required context with nothing to report must be red, not
  // green. It was green, and on #1549 that green was what the PR's
  // `statusCheckRollup` resolved `fleet/review` to while the dispatched run
  // that really read the diff rejected it. The remedy is stated here,
  // because this red is not a finding about the code.
  if (outcome.kind === 'unreviewed') {
    process.stderr.write(
      `${REVIEW_JOB}: FAILED — no review has ever been earned on this PR, and a push never starts one, so ` +
      `NOTHING has judged this diff\n` +
      `${REVIEW_JOB}: this is not a rejection of the code\n`,
    )
    writeRerequestAdvice(ctx, event, facts?.requestedReviewers)
    return 1
  }
  if (outcome.kind === 'carry-unreadable') {
    process.stderr.write(
      `${REVIEW_JOB}: FAILED — could not read the verdict this PR last earned, so none was carried forward ` +
      `(${outcome.reason}); re-run this job, or request a review\n`,
    )
    return 1
  }
  // A cached SUBSTANTIVE verdict (#1158) — no model call either way. A
  // cached PASS concludes green below; a cached FAIL fails HERE, restating
  // the original verdict so the check says WHY rather than going red with
  // no explanation. Neither the tree nor the PR's title and description has
  // changed since that verdict (the cache is keyed on both — #2014, #2336),
  // so reviewing it again could only reach the same conclusion; pushing a
  // fix, or correcting a description the verdict faulted and re-requesting,
  // changes the key and reviews afresh.
  if (outcome.kind === 'cache-hit') {
    // A re-published verdict still reaches the PR as a review, not as a
    // bare status — see `writeReviewReport`.
    await writeReviewReport(ctx, [{ reviewer: 'general', verdict: outcome.verdict.verdict, body: outcome.verdict.text }])
    if (outcome.verdict.verdict === 'FAIL') {
      process.stderr.write(`${REVIEW_JOB}: FAILED — ${outcome.verdict.text}\n`)
      return 1
    }
    // A green required check must always state its reason — see the
    // low-tier branch below, and #848 before it. The cached text names the
    // artifact the verdict came from.
    process.stdout.write(`${REVIEW_JOB}: ${outcome.verdict.text}\n`)
  }
  // Tier 0/1 (no reviewable content): a real, explicit success — never a
  // skip — with the tier and the contributing files printed to stdout, which
  // IS this check's own output. Never silent: a required check that goes
  // green with no stated reason is the exact fail-open shape this file's own
  // header (and #848 before it) exists to prevent.
  // A PASS the review App recorded on this exact head (#2884): `review-and-merge`
  // ran the real review set from the operator's machine and posted the verdict
  // as a check run, which this carrier cannot see as an artifact. Said plainly,
  // with whose verdict it is and what it does not cover — a green required
  // check must always state its reason (#848).
  if (outcome.kind === 'app-recorded') {
    process.stdout.write(
      `${REVIEW_JOB}: PASS recorded by the ${REVIEW_RECORDER_APP_SLUG} App on this exact head — ${outcome.url}\n` +
      `  - written by \`review-and-merge\`, which runs the same review set locally; republished here, not re-run.\n` +
      `  - bound to this head's commit, review set and PR description: a change to any of them is not covered.\n`,
    )
  }
  if (outcome.kind === 'low-tier') {
    process.stdout.write(
      `${REVIEW_JOB}: no reviewable content (tier ${outcome.tier}) — skipping the non-author review\n` +
      (outcome.reasons.length > 0 ? `${outcome.reasons.map((r) => `  - ${r}`).join('\n')}\n` : '  (no changed files)\n'),
    )
  }
  // Automated dependency PR: an explicit green with its reason printed, for
  // the same rule the low-tier branch states — a required check that passes
  // silently is the fail-open shape this file exists to prevent. The reason
  // names the author, so "why did nothing review this?" is answerable from
  // the check's own output.
  if (outcome.kind === 'bot-authored') {
    process.stdout.write(
      `${REVIEW_JOB}: ${outcome.reason}\n` +
      `  - a diff-level review of a lockfile or action pin cannot see the code the registry publishes,\n` +
      `    so the model adds little here; the human who presses Merge is the checkpoint.\n` +
      `  - label the PR for a named reviewer to force a real review anyway.\n`,
    )
  }
  // knope's release PR: the same rule as the two branches above. The check
  // says that NO review ran, and why, and what it was keyed on — so
  // "why did nothing review this?" is answerable from the check itself.
  if (outcome.kind === 'release-pr') {
    process.stdout.write(
      `${REVIEW_JOB}: knope's release PR (${outcome.from} → ${outcome.to}) — no review was run\n` +
      `  - the head branch is "${KNOPE_RELEASE_BRANCH}" AND the diff is nothing but a version swap in ` +
      `${outcome.files.length} file(s) knope.toml lists (plus changelog additions):\n` +
      `${outcome.files.map((f) => `      ${f}`).join('\n')}\n` +
      `  - the operator's ruling is that release PRs need no review; a human still merges it.\n` +
      `  - label the PR for a named reviewer to force a real review anyway.\n`,
    )
  }
  ciLog(`${REVIEW_JOB}: gate outcome = ${outcome.kind}`)
  // The structural half of the guarantee, and the last word: an outcome
  // under which nothing judged the diff is red whatever the branches above
  // printed or returned (`REVIEW_GATE_STANDING`, ci.ts). Each no-verdict
  // branch above still returns 1 itself, with the detail only it knows; this
  // is the net under them, so a NEW no-verdict outcome cannot reach a green
  // by being added to the gate and nowhere else.
  if (reviewGateFailsClosed(outcome.kind)) {
    process.stderr.write(
      `${REVIEW_JOB}: FAILED — "${outcome.kind}" means nothing judged this diff; a required check with no ` +
      'verdict to report fails closed\n',
    )
    return 1
  }
  return 0
}

/**
 * Writes every reviewer's FULL text to `FLEET_REVIEW_REPORT_DIR`, one JSON
 * file each, for the `fleet-review/publish` job to post on the PR.
 *
 * This process cannot post anything itself and must not be able to: it runs
 * a model next to the operator's logged-in `claude` session, so it holds
 * `pull-requests: read` and nothing more. Writing a file the next job picks
 * up (via the run's own artifact) keeps that boundary while still getting
 * the findings onto the PR.
 *
 * Why this exists at all: two real reviews ran on #1117 and
 * `pulls/1117/reviews` and `issues/1117/comments` were both EMPTY. The gate
 * wrote a check run and a job log, so both substantive findings had to be
 * dug out with `gh run view --log`, and anyone opening the PR saw a red
 * check with no reason on it.
 *
 * Never fatal: a report that could not be written costs the PR its comments,
 * and must not also cost it its verdict.
 */
async function writeReviewReport(ctx: CiContext, entries: readonly ReviewReportEntry[]): Promise<void> {
  const dir = process.env['FLEET_REVIEW_REPORT_DIR']
  if (dir === undefined || dir.length === 0 || entries.length === 0) return
  try {
    mkdirSync(dir, { recursive: true })
    const hash = diffHash(await ciDiff(ctx)).slice(0, 12)
    // The judged TREE is in the marker (#2014). Keyed on the diff alone, a
    // fresh review of a NEW tree carrying the same diff — #1975 after its
    // rebase — produced a marker already on the PR, so its verdict was never
    // posted and the thread kept naming the old tree. Unreadable falls back
    // to the head sha: one extra comment at worst, never a suppressed one.
    let judged: string
    try {
      judged = `tree-${await ciHeadTree(ctx)}`
    } catch {
      judged = `head-${ctx.headSha}`
    }
    entries.forEach((e, i) => {
      // `marker` is what makes re-posting idempotent: the publish job skips
      // a comment whose marker is already on the PR, so a re-request on an
      // unchanged tree does not pile up duplicates — the churn this whole
      // issue is about.
      writeFileSync(join(dir, `${String(i).padStart(2, '0')}-${e.reviewer}.json`), JSON.stringify({
        reviewer: e.reviewer,
        verdict: e.verdict,
        marker: `<!-- fleet/review:${e.reviewer}:${hash}:${judged} -->`,
        body: e.body,
      }))
    })
  } catch (e) {
    ciLog(`could not write the review report (the verdict itself is unaffected): ${e instanceof Error ? e.message : String(e)}`)
  }
}

interface ReviewPrFacts {
  labels: string[]
  description: string
  /** The PR's title and body kept SEPARATE — what every reviewer's prompt
   *  needs (`prClaimSection`, review.ts), as against `description`'s
   *  concatenation, which exists for the review set's keyword scan and would
   *  reach a prompt as one unlabelled blob (#1696). One read serves both. */
  claim: PrClaim
  /** The PR's author login. The gate needs it on every event, and only a
   *  `pull_request` payload carries one — `workflow_dispatch` has no payload
   *  at all, so this read is where a dispatch learns who wrote the PR
   *  (#1471). Without it `reviewTriggerLogins` defaults to
   *  `REVIEW_REQUEST_LOGIN`, which on a PR that login authored is the PR's
   *  own author: advice GitHub answers 422. */
  author: string | undefined
  /** The PR's LIVE `requested_reviewers` logins — what makes the dead end
   *  loud (`reviewNotRequestedAdvice`): "request a review from X" is a
   *  guaranteed no-op when X is already on this list. */
  requestedReviewers: string[]
}

/** The live PR facts the review gate needs — labels, title+body, author and
 *  requested reviewers (`ReviewPrFacts`) — or `undefined` when they could not
 *  be read (or the PR number is not a number) — never an empty
 *  list standing in for "could not look", which is what `decideReviewSet`
 *  refuses on. ONE read, so every fact always describes the same PR, and the
 *  author and reviewer list the dispatch path needs (#1471) cost no extra
 *  round trip. Needs only `pull-requests: read`.
 *
 *  `consequence` is what a failed read costs THIS caller, and the log line
 *  states it. The same failed read means different things to the two gates,
 *  and a line naming the wrong one is a false statement in the durable
 *  record: `verify-ci` once logged "the reviews it asks for are unknown,
 *  which fails closed" on every run, although it has no review stage, and
 *  that line — next to its trace's structural `review=not-run` — was read
 *  as a review gate failing open (#1258). */

async function readPrFacts(
  pr: string,
  consequence = 'the reviews it asks for are unknown, which fails closed',
): Promise<ReviewPrFacts | undefined> {
  if (!/^[0-9]+$/.test(pr)) return undefined
  const data = await ghJson<{
    labels: { name: string }[]
    title?: string
    body?: string | null
    user?: { login?: string | null } | null
    requested_reviewers?: { login?: string | null }[] | null
  }>(
    ['api', `repos/${REPO}/pulls/${pr}`],
    30_000,
    (detail) => ciLog(`reading PR #${pr} failed — ${consequence}: ${detail}`),
  )
  if (data === undefined) return undefined
  return {
    labels: data.labels.map((l) => l.name),
    description: `${data.title ?? ''}\n\n${data.body ?? ''}`,
    claim: { title: data.title ?? '', body: data.body ?? '' },
    author: data.user?.login ?? undefined,
    requestedReviewers: (data.requested_reviewers ?? []).flatMap((r) => (r.login == null ? [] : [r.login])),
  }
}

/**
 * `fleet/verify`'s issue-coverage read (#3219): the PR's own body against the
 * issues it closes, over the BASE commit's tracked tree. Returns `undefined`
 * — logged, never refused — when the PR, an issue the claim needs, or the tree
 * cannot be read: this judges a declaration, and a GitHub read failure must
 * not park every PR. The log line is the visibility; a gate that silently
 * stopped judging would otherwise read as one that passed.
 *
 * Reads only: the PR (`readPrFacts`, the same read the review set makes) and
 * `GET /issues/<n>` for the issues its body names.
 */
async function readIssueCoverage(ctx: CiContext, changedFiles: readonly string[]): Promise<CoverageVerdict | undefined> {
  if (!/^[0-9]+$/.test(ctx.pr)) return undefined
  const consequence = 'issue coverage is not judged'
  const facts = await readPrFacts(ctx.pr, consequence)
  if (facts === undefined) return undefined
  const numbers = issuesToRead(facts.claim.body)
  if (numbers.length === 0) return { ok: true, reasons: [], notes: [] }
  const issues = new Map<number, IssueFacts | undefined>()
  for (const n of numbers) {
    const raw = await ghJson<{ body?: string | null; state?: string; pull_request?: unknown }>(
      ['api', `repos/${REPO}/issues/${n}`], 30_000,
      (detail) => ciLog(`reading issue #${n} failed — ${consequence}: ${detail}`),
    )
    issues.set(n, raw === undefined || raw.pull_request !== undefined ? undefined : { body: raw.body ?? '', open: raw.state === 'open' })
  }
  let tree: TreeIndex | undefined
  try {
    const { stdout } = await execFileAsync('git', ['-C', ctx.repoDir, 'ls-tree', '-r', '--name-only', ctx.baseSha], {
      timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    })
    const files = stdout.split('\n').filter((l) => l.length > 0)
    tree = files.length === 0 ? undefined : indexTree(files)
  } catch (e) {
    ciLog(`listing the base tree failed — ${consequence}: ${errMsg(e)}`)
    return undefined
  }
  if (tree === undefined) return undefined
  return judgeCoverage({ prBody: facts.claim.body, changedFiles, tree, issues })
}

/**
 * `review-and-merge <pr> [--merge] [--fresh]` argv. The PR must be a bare
 * number: the in-flight guard keys on it, and `9`, `#9` and a URL naming PR 9
 * must not be three different locks. `merge` is the ONE opt-in (#2742) and is
 * `true` only when `--merge` is spelled exactly. `fresh` (#2726/#2725) only
 * ever makes a run do MORE — review again instead of reusing a green — and
 * so, unlike `merge`, cannot widen what the run is allowed to do. Anything
 * else unrecognised is a usage error, never silently ignored — a mistyped
 * `--mrege` that was dropped would read as a view-only run the operator did
 * not mean.
 */
export function parseReviewAndMergeArgs(rest: readonly string[]):
  { ok: true; pr: string; merge: boolean; fresh: boolean } | { ok: false } {
  let pr: string | undefined
  let merge = false
  let fresh = false
  for (const a of rest) {
    if (a === '--merge') merge = true
    else if (a === '--fresh') fresh = true
    else if (/^\d+$/.test(a) && pr === undefined) pr = a
    else return { ok: false }
  }
  return pr === undefined ? { ok: false } : { ok: true, pr, merge, fresh }
}

/**
 * `llamenos-fleet review-and-merge <pr> [--merge] [--fresh]` — see review-and-merge.ts's
 * own module comment for the full design. This wrapper is deliberately thin:
 * argv parsing and the exit code only, everything else lives in
 * `runReviewAndMerge` over injected deps so it is unit-tested without a real
 * `gh`/`git`/`claude` in sight.
 *
 * VIEW-ONLY BY DEFAULT (#2742): without `--merge` this reviews, records the
 * verdict and stops. This is the ONLY place `merge` is derived from argv, and
 * it is never hard-coded `true` — the call site of the opt-in is the flag the
 * operator typed.
 *
 * Exit 0 for `merged`, `already-merged` and `view-only` (the run did what it
 * was asked to). Every refusal — `needs-codeowner`, `not-mergeable`,
 * `guard-refused` and the rest — is non-zero, stated on stdout via
 * `describeOutcome`.
 */
async function runReviewAndMergeCommand(rest: readonly string[]): Promise<number> {
  const args = parseReviewAndMergeArgs(rest)
  if (!args.ok) {
    process.stderr.write('usage: llamenos-fleet review-and-merge <pr-number> [--merge] [--fresh]\n')
    return 2
  }
  const outcome = await runReviewAndMerge(args.pr, defaultReviewAndMergeDeps(REPO_ROOT, log), { merge: args.merge, fresh: args.fresh })
  process.stdout.write(`${describeOutcome(outcome)}\n`)
  return outcome.kind === 'merged' || outcome.kind === 'already-merged' || outcome.kind === 'view-only' ? 0 : 1
}

/**
 * A command that IS a verification (#2742): everything it spawns inherits the
 * marker `review-and-merge` refuses to run under. Set on `process.env` rather
 * than threaded through each spawn because the children that matter — test
 * runs, reviewer sessions, anything a test shells out to — are started in
 * many places and only environment inheritance reaches all of them.
 */
function asVerification(handler: CommandHandler): CommandHandler {
  return (rest) => {
    process.env[IN_VERIFICATION_ENV] = '1'
    return handler(rest)
  }
}

type CommandHandler = (rest: string[]) => Promise<number> | number

/**
 * One dispatch table, not a `switch` plus a hand-maintained list of valid
 * names: `COMMANDS` (used by the systemd cross-check test) is derived from
 * this object's own keys, so a command that exists here is by construction
 * a command the CLI can run, and there is no second list that can drift out
 * of sync with it. This is exactly the bug this replaces: the digest timer's
 * `ExecStart=... llamenos-fleet digest` pointed at a subcommand that did not
 * exist in the old `switch`, with nothing to catch it before the timer fired
 * for real.
 */
const HANDLERS: Record<string, CommandHandler> = {
  doctor: () => doctor(),
  tick: () => runTick(),
  // With an issue id: derive-and-print that item's status (G1) — everything
  // computed live from the ledger, `gh`, and `git`, nothing from a label.
  // With no argument: the existing fleet-wide overview, unchanged.
  status: (rest) => (rest[0] !== undefined ? runStatusForItem(rest[0]) : status()),
  // Issue #838: awaited (not fire-and-forget) — halt()/resume()'s BLOCKED/
  // RESUMED GitHub ping must be in flight before `main()`'s
  // `process.exit(await handler(...))` can kill this one-shot process.
  halt: async (rest) => { await halt(rest.join(' ') || 'halted by hand'); log('HALTED'); return 0 },
  resume: async () => { await resume(); log('RESUMED'); return 0 },
  revert: (rest) => {
    const runId = rest[0]
    if (runId === undefined) {
      process.stderr.write('usage: llamenos-fleet revert <runId>\n')
      return 2
    }
    return revert(runId, defaultRevertDeps())
  },
  digest: (rest) => runDigest(rest[0]),
  'merge-hold': (rest) => runMergeHoldCommand(rest),
  // The local review volley's toolbox and daemon (volley/cli.ts), loaded on
  // demand: no other command needs the volley, its store or its harness.
  rv: async (rest) => (await import('./volley/cli.js')).runVolleyCli(rest),
  'verify-ci': asVerification(() => runCiGate(VERIFY_JOB, (ctx) => runVerifyCi({
    ctx,
    lanes: () => loadGrantableLanes(REPO_ROOT, LANE_MODES_FILE, rejectLogger),
    verify: verifyMechanical,
    pathExists: existsSync,
    log: ciLog,
    coverage: (changedFiles) => readIssueCoverage(ctx, changedFiles),
    // Whether a LANE-LESS PR is automation, which is the only way one reaches the
    // supply chain (#3308): the same two facts the review gate's own skips read,
    // the release diff's shape and the bot's verified identity, never the branch
    // name. Read only for a branch that names no lane (`runVerifyCi`).
    automated: async () => automatedProvenance({
      ctx,
      diff: () => ciDiff(ctx),
      changedFiles: () => ciChangedFiles(ctx),
      knopeConfig: async () => readFileSync(join(REPO_ROOT, 'knope.toml'), 'utf8'),
      prAuthor: (await readPrFacts(ctx.pr, 'the PR\'s author is unknown, so it gets no supply-chain waiver'))?.author,
      prCommits: () => readPrCommits(ctx.pr, (detail) => ciLog(
        `reading the commits of PR #${ctx.pr} failed — no supply-chain waiver, fails closed: ${detail}`)),
      log: ciLog,
    }),
  }))),
  'review-ci': asVerification(() => runCiGate(REVIEW_JOB, (ctx) => runReviewCi({
    ctx,
    apiKey: process.env[REVIEW_KEY_ENV],
    lanes: () => loadGrantableLanes(REPO_ROOT, LANE_MODES_FILE, rejectLogger),
    verify: verifyMechanical,
    pathExists: existsSync,
    log: ciLog,
    prDiff: () => ciDiff(ctx),
    // The cache KEY (#2014) — the same tree the gate step keyed its lookup
    // on; its claim half is `prClaim` below (#2336).
    headTree: () => ciHeadTree(ctx),
    secondOpinion,
    // The PR's own stated intent, for the `## Pull request` section of every
    // reviewer's prompt (#1696). The SAME live read the review set already
    // makes — `readPrFacts` fetches `title,body` and `decideReviewSet` used
    // the concatenation to pick the crypto reviewer and then discarded it,
    // so the reviewer was asked whether the diff does what the PR claims and
    // shown only the PR NUMBER. An unreadable PR yields `undefined`, which
    // the prompt states as "no claim" rather than inventing one.
    prClaim: async () => (await readPrFacts(
      ctx.pr,
      'no reviewer can be shown what this PR claims to do, so each is told plainly that no claim was stated',
    ))?.claim,
    // Decided HERE, from a live read of the PR — never handed in by the
    // workflow step that started this process, which on a `pull_request`
    // event is the PR's own copy of the workflow file.
    reviewSet: async (changedFiles) => {
      const facts = await readPrFacts(ctx.pr)
      return decideReviewSet({
        labels: facts?.labels,
        changedFiles,
        description: facts?.description ?? '',
        resolve: (name) => resolveReviewerLabel(name, join(REPO_ROOT, AGENT_REGISTRY_DIR)),
      })
    },
    resolveProfile: (name) => resolveReviewerLabel(name, join(REPO_ROOT, AGENT_REGISTRY_DIR)),
    publishReport: (entries) => writeReviewReport(ctx, entries),
    stripExport: async (dir) => { await stripReviewerControlFiles(dir) },
    // The BASE tree, from the trusted base checkout — `git archive | tar -x`,
    // the same export machinery the operator-box path uses for the head. See
    // `ReviewCiDeps.exportBase` for why a failure here only costs context.
    exportBase: (repoDir, sha) => exportReviewSnapshot(repoDir, sha),
    // A profile always gets the high-impact budget: something asked for it
    // by name, either a human's label or the PR's own crypto content.
    // `baseDir` is GRANTED as well as named: the profile's brief tells it the
    // base tree exists, so it must be readable, and the diff parts are
    // compacted against the same two trees the general reviewer gets.
    profileReview: async (profile, diff, changedFiles, claim, baseDir) => toSecondOpinion(await invokeVerifierEngine({
      authorEngine: 'claude',
      exportDir: ctx.headDir,
      baseDir,
      diff,
      brief: (parts) => buildProfileReviewPrompt(profile, ctx.pr, parts, changedFiles, ctx.headDir, claim, baseDir),
      maxTurns: HIGH_IMPACT_MAX_TURNS,
      timeoutMs: HIGH_IMPACT_TIMEOUT_MS,
    })),
    // `FLEET_REVIEW_CACHE_DIR` unset (e.g. a local run) disables recording
    // without disabling lookup — a lookup that finds nothing behaves
    // identically either way, and this command still runs the engine.
    cacheFor: (scope) => artifactReviewCache(process.env['FLEET_REVIEW_CACHE_DIR'], ciLog, scope),
  }))),
  'review-gate': asVerification(() => runReviewGate()),
  'review-and-merge': (rest) => runReviewAndMergeCommand(rest),
  // #2966: "will `gh pr create` from HERE be authored by the fleet bot?" Run by
  // a worker from its worktree before it opens a pull request: the answer comes
  // from the same environment, working directory and `gh` wrapper the PR
  // creation itself will use, so it cannot pass on a different identity than
  // the one that acts. Exit 0 only for a verified bot; 1 for the wrong
  // account; 2 when it could not be established — never 0 for either.
  'assert-identity': () => runAssertIdentity(),
  plan: () => runPlan(),
  integrate: () => runIntegrate(),
  // The deterministic gate decision table (board.ts) — read-only: derives
  // every PR's action live from `gh` and the fleet's own halt state, never
  // labels/approves/merges/re-runs anything. `--porcelain` anywhere in argv
  // selects the machine-readable form.
  board: (rest) => runBoard(rest),
  // #1662: the one blockage no other command can report — a required
  // context that is ABSENT on the head rather than red. `gh pr checks
  // --required` enumerates what exists, so it stays silent on a context
  // nothing ever posted; `board` has the required set but collapses
  // "absent" into the same WAITING row as "still running". This derives the
  // required set from the live ruleset and diffs it against both kinds of
  // context on the head (the Checks API's and the legacy commit statuses),
  // and separates "nothing can post it any more" from "not yet". Read-only;
  // exits 1 when a head is blocked forever, 2 when a required set could not
  // be read.
  'missing-checks': (rest) => runMissingChecks(rest),
  // #2469: "why is this PR not merging?" as a ranked list of named,
  // deterministic verdicts — each with its evidence and remedy — instead of
  // a person remembering which GitHub field lies (`reviewDecision` is
  // permanently "" here; a stale auto-merge is never re-evaluated). Composes
  // with `missing-checks` for the absent-context diagnosis. Read-only: every
  // call goes through `ghRead`, which refuses any write. Exit 0 nothing owed,
  // 1 blocked, 2 a verdict could not be observed.
  'pr-why': (rest) => runPrWhy(rest),
  // #1868: cancel orphaned merge_group runs — a queue reshuffle (dequeue,
  // ejection, rebuild) leaves the old entry's run EXECUTING on a Mac mini
  // whose results can never be used. Also runs automatically at the start
  // of every `tick` pass; this command is the on-demand form. Cancels only
  // runs whose (pr, basesha) no longer matches a live queue entry AND that
  // still have a non-completed job — see queue-sweep.ts's traps.
  'queue-sweep': (rest) => runQueueSweep(rest),
  // #2036: the merge queue has no durable owner — an ejected or never-armed
  // PR sits CLEAN forever because nothing re-arms it. This pass re-arms
  // auto-merge on PRs that pass the feed's four conditions (fresh CLEAN,
  // a PASS verdict for the head tree, changes git merges onto the group,
  // iOS-only-when-alone), using the same enableAutoMerge the tick uses. Exit
  // 2 when a prerequisite read was undecidable.
  // #3113: the tick's review-unstick pass, on demand. Re-requests the review
  // on every fleet PR whose gate holds no verdict and has nothing evaluating
  // it, and CONFIRMS a run started (falling back to a comment review as the
  // reviewer when the request emits no event). Exit 1 when any PR could not be
  // re-fired or has spent its evaluations.
  'review-unstick': async () => {
    // Operator-invoked: the operator is the one acting, so the comment review is on.
    const outcomes = await unstickStalledReviews(defaultUnstickDeps(log, fetchBoardFacts, { commentReview: true }))
    process.stdout.write(`review-unstick: ${outcomes.length} stalled PR(s) considered\n`)
    return outcomes.some((o) => o.kind === 'failed' || o.kind === 'exhausted') ? 1 : 0
  },
  // #3256: reap what killed workers left running — orphaned dev servers and
  // watchers, and compose stacks whose worktree is gone or empty. Provenance
  // only (cwd + session leader + compose working-dir label), fleet worktrees
  // only. `--dry-run` prints what it would do and changes nothing.
  'sweep-leftovers': async (rest) => {
    const lines = await sweepLeftovers(REPO_ROOT, { dryRun: rest.includes('--dry-run') })
    process.stdout.write(lines.length === 0 ? 'sweep-leftovers: nothing to reap\n' : `${lines.join('\n')}\n`)
    return 0
  },
  'queue-feed': async () => {
    const result = await runQueueFeedWith(defaultQueueFeedDeps(REPO_ROOT, enableAutoMerge, log))
    process.stdout.write(`${renderQueueFeed(result)}\n`)
    return result.undecidable.length > 0 ? 2 : 0
  },
  // #3351: the producer of `fleet/review/recorded` the merge queue judges —
  // the unforgeable run that is to become the required context. `--queue`
  // records on merge-group commits (every minute), `--heads` on review-skipped
  // PR heads and on heads whose verdict went stale (every few minutes), no
  // flag does both, and `--coverage` is the READ-ONLY measurement the ruleset
  // edit waits on. Exit 2 = a prerequisite could not be read; 1 = a verdict was
  // judged and could not be written.
  'record-verdicts': async (rest) => {
    const branch = 'main'
    const deps = defaultRecordedSweepDeps(REPO_ROOT, { recorderReady: verdictRecorderPorts.ready, post: verdictRecorderPorts.post }, log)
    if (rest.includes('--coverage')) {
      const c = await readCoverage(deps, branch)
      process.stdout.write(`${[...c.lines, ...c.undecidable.map((u) => `undecidable: ${u}`)].join('\n')}\n`)
      return c.undecidable.length > 0 ? 2 : c.met ? 0 : 1
    }
    const scope = rest.includes('--queue') && !rest.includes('--heads') ? 'queue'
      : rest.includes('--heads') && !rest.includes('--queue') ? 'heads' : 'all'
    const result = await runRecordedSweep(deps, branch, scope)
    process.stdout.write(`${renderRecordedSweep(result)}\n`)
    if (result.undecidable.length > 0) return 2
    return result.outcomes.some((o) => o.act === 'error') ? 1 : 0
  },
}

/**
 * `assert-identity`: the account `gh` will act as from the current directory
 * and environment. An explicit non-empty `GH_TOKEN` is used as given (the gh
 * wrapper passes it through); without one the ambient resolution — the wrapper's
 * per-owner map, then gh's active account — is what is judged.
 */
export async function runAssertIdentity(resolve: LoginResolver = ghLoginResolver()): Promise<number> {
  const token = process.env['GH_TOKEN']
  const v = await verifyBotIdentity(token === '' ? undefined : token, resolve)
  if (v.state === 'bot') {
    process.stdout.write(`identity: ${v.login} (the fleet bot)\n`)
    return 0
  }
  process.stderr.write(`identity: REFUSED — ${v.message}\n` +
    'do not run `gh pr create` from here; write status BLOCKED naming this message\n')
  return v.state === 'wrong' ? 1 : 2
}

/** Every subcommand name this CLI actually implements — see `HANDLERS`. */
export const COMMANDS = Object.keys(HANDLERS)

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  const handler = cmd !== undefined ? HANDLERS[cmd] : undefined
  if (handler === undefined) {
    process.stderr.write(`usage: llamenos-fleet <${COMMANDS.join('|')}>\n`)
    process.exit(2)
  }
  process.exit(await handler(rest))
}

// Guarded so this module can be `import`ed (as tests do, to exercise `doctor`
// and friends directly) without also running the CLI's argv-parsing entry
// point — `import.meta.main` is true only when this file is the process's
// own entry point (`bun orchestrator/src/cli.ts ...` or the `llamenos-fleet`
// wrapper), never when another module imports it.
if (import.meta.main) {
  void main().catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e)
    process.stderr.write(`FATAL: unhandled error in fleet CLI: ${msg}\n`)
    process.exit(1)
  })
}
