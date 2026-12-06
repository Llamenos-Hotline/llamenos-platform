import { execFile } from 'node:child_process'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { promisify } from 'node:util'
import { gh } from './gh.js'
import type { Outcome } from './ledger.js'
import { HUMAN_ACT_HEADER, NEEDS_HUMAN_LABEL } from './hold-labels.js'
import { liveWorkerPids, readProcesses, reapWorktree, type ProcFacts, type WorkerTarget } from './leftovers.js'

const execFileAsync = promisify(execFile)

/** Longest tail of each captured stream kept in a failure message. Hooks and
 *  `git push` print their reason LAST, so the tail is what is worth keeping. */
const FAILURE_STREAM_TAIL = 4000

function tail(text: string): string {
  const t = text.trim()
  return t.length > FAILURE_STREAM_TAIL ? `…${t.slice(-FAILURE_STREAM_TAIL)}` : t
}

/**
 * Renders a failed `execFile` as ONE message that says why. Issue #2667: this
 * used to be `err.stderr ?? err.stdout`, which (a) dropped stdout whenever
 * stderr was merely present — lefthook prints which hook failed on stdout, so a
 * failed pre-push logged only git's trailing `error: failed to push some
 * refs` — and (b) said nothing at all about a timeout, the likeliest cause of a
 * hook-laden push, which kills the child and leaves whatever it had printed so
 * far. Exit code, signal and the timeout are now named explicitly.
 */
export function describeRunFailure(e: unknown, timeoutMs: number): string {
  const err = e as { stdout?: string; stderr?: string; code?: unknown; signal?: string | null; killed?: boolean }
  const parts: string[] = []
  if (err.killed === true) {
    parts.push(`killed by ${err.signal ?? 'a signal'} (timeout is ${timeoutMs} ms — a timeout shows as this)`)
  } else if (err.code !== undefined) {
    parts.push(`exit ${String(err.code)}`)
  }
  const stderr = tail(err.stderr ?? '')
  const stdout = tail(err.stdout ?? '')
  if (stderr.length > 0) parts.push(`stderr: ${stderr}`)
  if (stdout.length > 0) parts.push(`stdout: ${stdout}`)
  return parts.length > 0 ? parts.join('\n') : String(e)
}

async function run(cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}): Promise<string> {
  const timeout = opts.timeout ?? 30_000
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout,
      cwd: opts.cwd,
      maxBuffer: 8 * 1024 * 1024,
    })
    return stdout
  } catch (e) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${describeRunFailure(e, timeout)}`)
  }
}

/**
 * Budget for the salvage push. Its own constant because the default 30 s is
 * wrong for it (issue #2667): the push runs the repo's lefthook pre-push hooks
 * — measured at ~19 s IDLE, `check-codegen-drift` alone 17 s — and salvage runs
 * exactly when the box is busiest (a tick pass, a just-killed worker). A push
 * killed at 30 s strands a dead worker's output on one machine.
 */
export const SALVAGE_PUSH_TIMEOUT_MS = 600_000

/**
 * Stops the tmux session `dispatch-one.sh` started for this worker, by name.
 * A session that has already ended — the common case, since the worker's own
 * launcher footer already tore it down on a terminal status — makes
 * `tmux kill-session` exit non-zero; that is "nothing to stop", not a
 * failure, so it is swallowed rather than propagated.
 */
export async function stopSession(name: string): Promise<void> {
  try {
    await execFileAsync('tmux', ['kill-session', '-t', name], { timeout: 10_000 })
  } catch {
    // No such session — already stopped.
  }
}

/**
 * Reaps everything a finished worker left running in its worktree: every process
 * whose working directory (or argv) is inside it, and every compose stack it
 * started (see leftovers.ts, issue #3256). This used to be `pkill -f <path>`,
 * which matches argv only: `bun --watch src/server/index.ts` names no path, so
 * the dev server a killed worker had started survived `settle()` for hours.
 * Best-effort and never throws; returns a line per action for the log.
 */
export async function killWorktreeProcesses(worktree: string): Promise<string[]> {
  return reapWorktree(worktree)
}

export type LiveWorkerCheck =
  | { state: 'none' }
  | { state: 'live'; pids: number[] }
  | { state: 'unknown'; reason: string }

export interface LiveWorkerDeps {
  /** The process table; throws when it cannot be read. Defaults to /proc. */
  read?: () => ProcFacts[]
  /** The orchestrator's own pid, never counted as a worker. */
  selfPid?: number
}

/**
 * Is a worker for `target` still running — one named `target.name`, or any
 * worker whose working directory is inside `target.worktree`? The answer is
 * `liveWorkerPids` (leftovers.ts), the same predicate the leftovers sweep uses
 * to decide a worktree is live, so the teardown and the sweep cannot disagree
 * about it. Three answers, because the third matters: when the process table
 * cannot be read the fleet does NOT know, and "I do not know" must never be
 * spelled "no".
 *
 * #3250: this is what stands between the fleet's cleanup and a running
 * worker's worktree. A worker had written a terminal status mid-run (while it
 * was still mutation-testing, i.e. holding deliberately broken code in the
 * tree); the tick took the status as "the worker is done", and `settle()`
 * salvaged the live worktree as a `salvage/*` branch and deleted it.
 */
export function checkLiveWorker(target: WorkerTarget, deps: LiveWorkerDeps = {}): LiveWorkerCheck {
  let procs: ProcFacts[]
  try {
    procs = (deps.read ?? (() => readProcesses()))()
  } catch (e) {
    return { state: 'unknown', reason: `process table unreadable: ${errMsg(e)}` }
  }
  const pids = liveWorkerPids(procs, target, deps.selfPid ?? process.pid)
  return pids.length > 0 ? { state: 'live', pids } : { state: 'none' }
}

function describeTarget(target: WorkerTarget): string {
  if (target.name !== undefined && target.worktree !== undefined) return `${target.name} (or in ${target.worktree})`
  return target.name ?? (target.worktree !== undefined ? `${target.worktree}` : 'this worktree')
}

/**
 * The reason a teardown must leave `target` alone, or `undefined` when it may
 * proceed. The single policy, written down once:
 *
 *  - a worker is RUNNING  → leave everything (session, processes, worktree,
 *    uncommitted files) exactly as it is. A running worker's tree is
 *    in-progress by definition — it may be holding a deliberate mutation, a
 *    half-applied edit, anything — and the fleet cannot tell finished work
 *    from that. The next pass tries again once the worker has exited.
 *  - the process table is UNREADABLE → treated the same way. Not knowing is
 *    not permission: the cost of waiting is a worktree that lingers one more
 *    pass, the cost of guessing wrong is a live worker's work destroyed.
 *  - no worker → proceed. A worker that really died (wall clock, crash) is
 *    exactly what salvage exists for, and this guard does not touch that path.
 */
export function teardownRefusal(target: WorkerTarget, deps?: LiveWorkerDeps): string | undefined {
  const check = checkLiveWorker(target, deps)
  if (check.state === 'live') {
    return `a worker for ${describeTarget(target)} is still running (pid ${check.pids.join(', ')})`
  }
  if (check.state === 'unknown') {
    return `cannot tell whether a worker for ${describeTarget(target)} is still running (${check.reason})`
  }
  return undefined
}

export interface SalvageResult {
  salvaged: boolean
  branch?: string
  /**
   * Issue #1755: set (and > 0) when the tree's ONLY changes were
   * ignored-but-staged artifacts (e.g. a `.test-encrypted-seed.sqlite` that
   * dispatch-one.sh's seed cache copied in and something force-added).
   * Those are unstaged in place — never salvaged, never committed — and the
   * tree is then reported as having had no work, exactly like a clean tree.
   * Absent entirely when the tree was clean, so `salvaged: false` keeps
   * meaning "nothing happened" bit-for-bit.
   */
  clearedArtifacts?: number
}

export interface WorktreeChanges {
  /** Porcelain entries whose path is NOT matched by any ignore rule — real
   *  work that must be preserved. */
  real: string[]
  /** Porcelain entries whose path IS matched by an ignore rule, even though
   *  it sits in the index (`.gitignore` does not apply to a path already
   *  staged — issue #1755's wedge). Worthless by definition: the repo has
   *  already declared the path disposable. */
  artifacts: string[]
}

/**
 * Parses `git status --porcelain -z --no-renames` output into raw paths.
 * `-z` terminates each entry with NUL and disables the `old -> new` rename
 * quoting; `--no-renames` additionally splits a rename into its delete and
 * add halves, so each entry is exactly `XY <path>\0` and no second path ever
 * follows. Entries shorter than the 2-char status + space prefix (a
 * truncated write) are skipped rather than misparsed.
 */
export function parsePorcelainPaths(z: string): string[] {
  const out: string[] = []
  for (const entry of z.split('\0')) {
    if (entry.length < 4) continue
    out.push(entry.slice(3))
  }
  return out
}

/**
 * The set of `paths` that match the repo's own ignore rules, asked of
 * `git check-ignore --no-index`. `--no-index` is the whole point: plain
 * `check-ignore` consults the index and reports NOTHING for a path that is
 * already staged — exactly the state issue #1755 wedges on — while
 * `--no-index` evaluates the ignore rules alone, so a staged
 * `.test-encrypted-seed.sqlite` still classifies as the artifact the
 * gitignore says it is.
 */
export async function ignoredPathsAmong(worktree: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  // `check-ignore` exits 1 when NO path matched — a rejection the promisified
  // execFile surfaces with the (empty) stdout still attached — and 0 when any
  // matched. Any other failure (128: not a repo) is treated as "unclassifiable"
  // → nothing is ignored: fail-safe toward preserving, never toward discarding.
  const proc = execFileAsync('git', ['-C', worktree, 'check-ignore', '--no-index', '-z', '--stdin'], {
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  ;(proc as unknown as { child?: { stdin?: { end(s: string): void } } }).child?.stdin?.end(paths.join('\0') + '\0')
  let out: string
  try {
    out = (await proc).stdout
  } catch (e) {
    out = (e as { stdout?: string }).stdout ?? ''
  }
  return new Set(out.split('\0').filter((p) => p.length > 0))
}

/**
 * Splits a worktree's uncommitted changes into real work vs known-worthless
 * artifacts. The rule — not a hardcoded list that would rot — is "ignored by
 * the repo's own .gitignore, even if staged": a path the repository declares
 * disposable cannot be work worth salvaging, and everything else is.
 */
export async function classifyWorktreeChanges(worktree: string): Promise<WorktreeChanges> {
  const status = await run('git', ['-C', worktree, 'status', '--porcelain', '-z', '--no-renames'])
  const paths = parsePorcelainPaths(status)
  if (paths.length === 0) return { real: [], artifacts: [] }
  const ignored = await ignoredPathsAmong(worktree, paths)
  const real: string[] = []
  const artifacts: string[] = []
  for (const p of paths) {
    if (ignored.has(p)) artifacts.push(p)
    else real.push(p)
  }
  return { real, artifacts }
}

/**
 * Unstages the given paths (`git restore --staged`), leaving the files
 * themselves on disk. For a staged-and-ignored artifact this returns the
 * tree to genuinely clean — the file goes back to untracked-and-ignored,
 * which no porcelain-based check reports at all. Best-effort by contract of
 * its only callers: a failed unstage must never masquerade as "no work".
 */
async function unstageArtifacts(worktree: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  await run('git', ['-C', worktree, 'restore', '--staged', '--', ...paths])
}

/**
 * The salvage commit's message. #3250: a salvage branch used to say only
 * "salvage", which everywhere else in this system means RECOVERABLE WORK — and
 * one held a snapshot of a worker's deliberate mutation run (a guard removed on
 * purpose to prove a test catches it). The fleet cannot tell finished work from
 * an experiment, so the message says exactly that, in a trailer a human or a
 * tool can match, rather than letting the branch name imply a trust it cannot
 * back. If a future pass can positively establish the contents are good, that
 * is a different trailer value — this one never claims it.
 */
export const SALVAGE_TRUST_TRAILER = 'Salvage-Trust: UNVERIFIED'

export function salvageCommitMessage(branchHint: string, cause: string): string {
  return [
    `salvage: uncommitted work from ${branchHint}`,
    '',
    SALVAGE_TRUST_TRAILER,
    'Salvage-Warning: this is a raw snapshot of a worktree, NOT reviewed work. The fleet cannot tell finished',
    '  work from an in-progress experiment (a mutation run leaves deliberately broken code in the tree).',
    '  Read the diff before restoring any of it; never replay this branch automatically.',
    `Salvage-Cause: ${cause}`,
  ].join('\n')
}

/**
 * Commits and pushes any uncommitted work in `worktree` to a fresh, clearly
 * named branch — BEFORE the worktree is destroyed. This is the fix for the
 * loss the spec calls out by name: a worker killed mid-flight (a timeout, a
 * crash, an operator's `halt`) can leave correct, uncommitted work sitting in
 * its worktree, and destroying that worktree without salvaging it first
 * throws the work away even though it was right. A worktree with nothing
 * uncommitted salvages nothing and reports `salvaged: false` — there was
 * nothing to preserve, not a failure to preserve it.
 *
 * Issue #1755: "nothing uncommitted" is judged by `classifyWorktreeChanges`,
 * not by a bare dirty-tree check. A worktree whose ONLY changes are
 * gitignored-but-staged artifacts (32 of 39 salvage branches on the dispatch
 * host held exactly one `.test-encrypted-seed.sqlite` and nothing else) has
 * no work: the artifacts are unstaged in place, nothing is committed, no
 * `salvage/*` branch is created, and the worktree is left on its original
 * branch so the next dispatch is not wedged on a branch mismatch. When real
 * work DOES exist, the artifacts are still unstaged first, so the salvage
 * commit carries the work and not a 1.3 GB test seed. The guard against
 * losing work is unchanged: one genuinely modified source file still
 * triggers a full commit+push salvage.
 */
export async function salvageUncommittedWork(
  worktree: string,
  branchHint: string,
  cause = 'the fleet salvaged this worktree during teardown',
): Promise<SalvageResult> {
  const { real, artifacts } = await classifyWorktreeChanges(worktree)
  if (real.length === 0 && artifacts.length === 0) return { salvaged: false }

  if (real.length === 0) {
    await unstageArtifacts(worktree, artifacts)
    return { salvaged: false, clearedArtifacts: artifacts.length }
  }

  if (artifacts.length > 0) {
    await unstageArtifacts(worktree, artifacts)
  }

  const salvageBranch = `salvage/${branchHint}-${Date.now()}`
  await run('git', ['-C', worktree, 'checkout', '-b', salvageBranch])
  await run('git', ['-C', worktree, 'add', '-A'])
  // `--no-verify`: this commit is data preservation, not a quality gate — a
  // human reviews the salvage branch before any of it merges. Running the
  // repo's lefthook pre-commit hooks here makes salvage IMPOSSIBLE precisely
  // in the states it exists for: 2026-10-11, issue #1684 — the runtime
  // worktree's hook environment could not even start vitest or eslint
  // (system node predates `util.styleText`), every salvage commit failed,
  // and the lane stayed wedged on real work, pass after pass.
  await run('git', ['-C', worktree, 'commit', '--no-verify', '-m', salvageCommitMessage(branchHint, cause)])
  // Deliberately NO `--no-verify` here, unlike the commit above: the repo's
  // standing rule is that checks are fixed or reported, never bypassed, and
  // skipping pre-push hooks is the operator's call, not this function's. A
  // failed push is safe — settle() keeps the worktree and the local salvage
  // commit, and reports it (see `reportStrandedSalvage`). The cost of keeping
  // the hooks is paid in time, hence the dedicated timeout.
  await run('git', ['-C', worktree, 'push', '-u', 'origin', salvageBranch], { timeout: SALVAGE_PUSH_TIMEOUT_MS })
  return { salvaged: true, branch: salvageBranch }
}

/**
 * `--force` because a worktree that just had work salvaged onto a new branch
 * checked out inside it is, from the main repo's point of view, exactly as
 * "dirty" as `--force` exists to push through — the salvage step above is
 * what makes discarding that state safe.
 *
 * Resolves the repository's shared `.git` directory first (`rev-parse
 * --git-common-dir`, run from inside the worktree itself) and passes it via
 * `--git-dir`, rather than relying on the caller's own working directory
 * being somewhere inside the repo. `tick`'s `SettleInput` carries only the
 * worktree path, not a separate handle on the main checkout — this makes
 * that unnecessary.
 */
export async function destroyWorktree(worktree: string): Promise<void> {
  const commonDirRaw = (await run('git', ['-C', worktree, 'rev-parse', '--git-common-dir'])).trim()
  const gitDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolvePath(worktree, commonDirRaw)
  await run('git', ['--git-dir', gitDir, 'worktree', 'remove', '--force', worktree])
}

export async function labelIssue(itemId: string, label: string): Promise<void> {
  await gh(['issue', 'edit', itemId, '--add-label', label])
}

/**
 * Finds the worktree checked out on `branch`, if one still exists, by asking
 * `repoRoot`'s own git — not by reconstructing dispatch-one.sh's worktree
 * naming convention (`~/projects/<repo>-<name>`). That convention lives in a
 * dependency this repo does not own (see paths.ts's `DISPATCH_SCRIPT`
 * comment) and can change there with no llamenos commit at all; asking git
 * directly is the only source of truth that cannot drift out from under
 * `revert`.
 *
 * `git worktree list --porcelain` emits one blank-line-separated block per
 * worktree, each a `worktree <path>` line followed by either `branch
 * refs/heads/<name>` or `detached` (or `bare` for the main worktree with no
 * checkout). Only a `branch` line is ever matched against.
 */
export async function findWorktreeForBranch(repoRoot: string, branch: string): Promise<string | undefined> {
  const out = await run('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'])
  let current: string | undefined
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = line.slice('worktree '.length).trim()
    } else if (line.startsWith('branch ') && current !== undefined) {
      if (line.slice('branch '.length).trim() === `refs/heads/${branch}`) return current
    } else if (line.trim().length === 0) {
      current = undefined
    }
  }
  return undefined
}

/**
 * The branch `worktree` actually has checked out, asked of that worktree's
 * own git — `undefined` when it cannot be read (the path is gone, or is not
 * a worktree). A detached HEAD reads as the literal `HEAD`, which is never a
 * fleet branch and so is reported as a mismatch by the caller, not hidden.
 */
export async function currentBranch(worktree: string): Promise<string | undefined> {
  try {
    const out = (await run('git', ['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    return out.length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

/**
 * Deletes a local branch by name, swallowing "no such branch" the same way
 * `stopSession` swallows "no such session" — the common caller (`revert`)
 * may run this after `gh pr close --delete-branch` already removed it, or
 * against a run that never got far enough to push a branch at all.
 */
export async function deleteLocalBranch(repoRoot: string, branch: string): Promise<void> {
  try {
    await run('git', ['-C', repoRoot, 'branch', '-D', branch])
  } catch {
    // Already gone, or never existed.
  }
}

export interface SettleTarget {
  name: string
  itemId: string
  outcome: Outcome
  worktree?: string
  branch?: string
  /**
   * The one control-label write settle() still performs: when set, the fleet
   * is leaving this item for a PERSON rather than something it will retry
   * itself, and this string is the act that person must take (see
   * `SettleInput.humanAct` in tick.ts for exactly which outcomes set it).
   * settle() posts it on the issue under `HUMAN_ACT_HEADER` and adds
   * `needs-human`. #1815: the act is the input, not a boolean, so the fleet
   * cannot put `needs-human` on an issue without saying what it is asking —
   * a bare label read exactly like "an agent proposed this", and like
   * "blocked on credentials", and nobody could see a question to answer.
   * `judge()` (select.ts) vetoes any item carrying `needs-human`, which is
   * what keeps a handed-off item from being re-claimed on the next pass.
   */
  humanAct?: string
}

/**
 * The single teardown path for a dispatched item, whatever happened to it.
 * Order is the safety property:
 *
 * 1. Stop the session and kill any surviving process FIRST — nothing should
 *    still be writing into the worktree while it is being salvaged.
 * 2. Salvage. If salvage itself fails, the worktree is deliberately left
 *    standing rather than destroyed: "salvage before teardown" only holds if
 *    a failed salvage also cancels the teardown, not just runs before it and
 *    gets ignored.
 * 3. Destroy — reached only when salvage succeeded or had nothing to do.
 * 4. Post the act a person must take and add `needs-human`, if the caller
 *    names one (see `SettleTarget.humanAct`'s own comment). This is the ONLY label
 *    `settle()` writes — see ledger.ts's module comment on why an outcome
 *    label (`fleet:merged`, `fleet:rejected`, ...) is never written here at
 *    all: whether a PR merged is a fact about GitHub's state, derived on
 *    read (`llamenos-fleet status <issue>`), never cached as a label that
 *    can drift from what actually happened to the PR.
 *
 * Each step's own failure is logged and does not stop the ones after it
 * (except salvage -> destroy, per above): a labelling failure must not skip
 * destroying an already-salvaged worktree, since skipping that is exactly
 * how a worktree leaks.
 */
export async function settle(
  target: SettleTarget,
  log: (msg: string) => void,
  deps: { liveWorker?: LiveWorkerDeps } = {},
): Promise<void> {
  // #3250: step 0 — a RUNNING worker's worktree is not ours to tear down. See
  // `teardownRefusal` for the policy (running or unknowable → hands off).
  // Everything destructive below is skipped, including stopping the session and
  // killing processes; only the human hand-off (a statement about the OUTCOME,
  // not the worktree) still happens.
  const refusal = teardownRefusal({ name: target.name, worktree: target.worktree }, deps.liveWorker)
  if (refusal !== undefined) {
    log(
      `settle: issue ${target.itemId} — NOT tearing down${target.worktree !== undefined ? ` ${target.worktree}` : ''}: ` +
      `${refusal}. Session, processes, uncommitted files and worktree are untouched; no salvage branch is cut.`,
    )
    if (target.humanAct !== undefined) await handOffToHuman(target.itemId, target.humanAct, log)
    return
  }

  await stopSession(target.name)

  if (target.worktree !== undefined) {
    for (const line of await killWorktreeProcesses(target.worktree)) log(line)

    let safeToDestroy = true
    try {
      const result = await salvageUncommittedWork(
        target.worktree,
        target.branch ?? target.name,
        `settle() after outcome ${target.outcome} for issue ${target.itemId}; no worker process was found for ${target.name}`,
      )
      if (result.salvaged) log(`salvaged uncommitted work for issue ${target.itemId} to ${result.branch}`)
    } catch (e) {
      safeToDestroy = false
      log(`salvage failed for issue ${target.itemId} — refusing to destroy the worktree: ${errMsg(e)}`)
      await reportStrandedSalvage(target, e, log)
    }

    if (safeToDestroy) {
      try {
        await destroyWorktree(target.worktree)
      } catch (e) {
        log(`worktree removal failed for issue ${target.itemId}: ${errMsg(e)}`)
      }
    }
  }

  if (target.humanAct !== undefined) await handOffToHuman(target.itemId, target.humanAct, log)
}

/**
 * The reason first, then the label. If the comment fails the label is still
 * added — the veto is the safety property and must not depend on a comment
 * write — and the failure is logged, so a bare label is at least explained in
 * fleet.log.
 */
async function handOffToHuman(itemId: string, act: string, log: (msg: string) => void): Promise<void> {
  try {
    await gh(['issue', 'comment', itemId, '--body', `${HUMAN_ACT_HEADER} ${act}`])
  } catch (e) {
    log(`posting the ${NEEDS_HUMAN_LABEL} reason on issue ${itemId} failed (${act}): ${errMsg(e)}`)
  }
  try {
    await labelIssue(itemId, NEEDS_HUMAN_LABEL)
  } catch (e) {
    log(`labelling issue ${itemId} with ${NEEDS_HUMAN_LABEL} failed: ${errMsg(e)}`)
  }
}

/**
 * Issue #2667: a failed salvage used to be one log line and nothing else, so a
 * dead worker's output sat on one machine until somebody happened to read the
 * log. The work is still safe (the worktree is kept), but nobody was told.
 * This makes it visible where the fleet already looks: `needs-human` (which
 * also stops the item being re-claimed onto a worktree that is still standing)
 * plus an issue comment naming the worktree, the local branch and the reason.
 * Best-effort — each write logs its own failure and never throws.
 */
async function reportStrandedSalvage(target: SettleTarget, cause: unknown, log: (msg: string) => void): Promise<void> {
  const worktree = target.worktree ?? '(unknown)'
  const localBranch = target.worktree !== undefined ? await currentBranch(target.worktree) : undefined
  const body = [
    `${HUMAN_ACT_HEADER} salvage failed — this worker's output is stranded on the dispatch host, and only ` +
      'a person on that host can push it. Remove the label once it is pushed (or deliberately discarded).',
    '',
    `- worktree (kept, not destroyed): \`${worktree}\``,
    `- local branch: \`${localBranch ?? 'unknown'}\``,
    '- push it by hand from that worktree: `git push -u origin HEAD`',
    '',
    '```',
    errMsg(cause).slice(-3000),
    '```',
  ].join('\n')
  try {
    await gh(['issue', 'comment', target.itemId, '--body', body])
  } catch (e) {
    log(`commenting the failed salvage on issue ${target.itemId} failed: ${errMsg(e)}`)
  }
  try {
    await labelIssue(target.itemId, NEEDS_HUMAN_LABEL)
  } catch (e) {
    log(`labelling issue ${target.itemId} with ${NEEDS_HUMAN_LABEL} after a failed salvage failed: ${errMsg(e)}`)
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// ---------------------------------------------------------------------------
// Issue #1755: salvage-wedge detection, clearing, and inventory
// ---------------------------------------------------------------------------

export interface WedgedWorktree {
  worktree: string
  salvageBranch: string
}

/**
 * The fleet branch a salvage branch was created FROM, recovered by parsing
 * the name structurally — or `undefined` when `branch` is not a salvage
 * branch in either known form. Salvage names are
 * `salvage/<fleet branch>-<epoch>` (slash form, current) and
 * `salvage/<fleet branch with / → ->-<epoch>` (dash form, the older
 * worker-name flow); in both, `<epoch>` is the `Date.now()` that
 * `salvageUncommittedWork` appends — a trailing run of digits. The parse is
 * therefore: strip `salvage/`, strip the ONE trailing `-<digits>` segment.
 *
 * Matching is EQUALITY on the recovered fleet branch, never a prefix test:
 * item ids are issue numbers, and issue numbers prefix each other —
 * `salvage/fleet/ios/1` is a prefix of `salvage/fleet/ios/12-…` and of
 * `salvage/fleet/ios/1755-…`. A `startsWith` match (what this replaced)
 * wedges item 1 behind item 1755's leftover worktree and posts the
 * reconcile-comment/`needs-human` label on the WRONG issue — the review
 * rejection on PR #1772. An epoch-less `salvage/<name>` matches NOTHING: it
 * is not a name this fleet writes, and failing to recognise one fails toward
 * a human looking at it (the worktree's branch-mismatch guard still refuses
 * the dispatch), never toward touching another item's state.
 */
export function salvagedFleetBranch(branch: string): string | undefined {
  if (!branch.startsWith('salvage/')) return undefined
  const body = branch.slice('salvage/'.length)
  // Leftmost-successful `-\d+$`: `.*`-less anchoring means the match is the
  // LAST `-<digits>` run, so `fleet-ios-7-1790000000000` strips only the
  // epoch and yields `fleet-ios-7`.
  const epoch = /-\d+$/.exec(body)
  if (epoch === null) return undefined
  const fleetBranch = body.slice(0, epoch.index)
  return fleetBranch.length > 0 ? fleetBranch : undefined
}

/**
 * Whether `branch` is a salvage branch OF `fleetBranch` — slash form or dash
 * form, compared by equality on the parsed item, so one item's wedge can
 * never match a sibling item whose id merely extends it (`1` vs `1755`).
 */
function isSalvageBranchFor(branch: string, fleetBranch: string): boolean {
  const salvaged = salvagedFleetBranch(branch)
  return salvaged === fleetBranch || salvaged === fleetBranch.replaceAll('/', '-')
}

/**
 * Finds worktrees checked out on a salvage branch belonging to
 * `fleetBranch` — the physical shape of an issue #1755 wedge: settle()'s
 * salvage checked the worktree out onto `salvage/<branch>-<epoch>` and the
 * worktree was never destroyed, so dispatch-one.sh's unsaved-work check
 * keeps it and its branch-mismatch guard refuses every later dispatch for
 * the item.
 */
export async function findWedgedWorktrees(repoRoot: string, fleetBranch: string): Promise<WedgedWorktree[]> {
  const out = await run('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'])
  const found: WedgedWorktree[] = []
  let current: string | undefined
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = line.slice('worktree '.length).trim()
    } else if (line.startsWith('branch ') && current !== undefined) {
      const branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
      if (isSalvageBranchFor(branch, fleetBranch)) {
        found.push({ worktree: current, salvageBranch: branch })
      }
    } else if (line.trim().length === 0) {
      current = undefined
    }
  }
  return found
}

/**
 * Files `branch` carries beyond its merge-base with `origin/main`, split
 * into real vs artifact by the same ignore-rule classification as
 * `classifyWorktreeChanges` — a salvage branch whose ONLY content is a
 * committed `.test-encrypted-seed.sqlite` holds no work, and one whose diff
 * contains a single real source file must still refuse loudly. Returns
 * `undefined` when the comparison cannot be made (no `origin/main` ref, an
 * unreadable branch): the caller fails CLOSED on `undefined`, never treats
 * "could not look" as "nothing there".
 */
export async function salvageBranchContent(
  repoRoot: string,
  branch: string,
): Promise<{ real: string[]; artifacts: string[] } | undefined> {
  const paths = await salvageBranchPaths(repoRoot, branch)
  if (paths === undefined) return undefined
  try {
    const ignored = await ignoredPathsAmong(repoRoot, paths)
    return {
      real: paths.filter((p) => !ignored.has(p)),
      artifacts: paths.filter((p) => ignored.has(p)),
    }
  } catch {
    return undefined
  }
}

/** Every path `branch` changes beyond its merge-base with `origin/main`;
 *  `undefined` when the comparison cannot be made. */
async function salvageBranchPaths(repoRoot: string, branch: string): Promise<string[] | undefined> {
  try {
    const mergeBase = (await run('git', ['-C', repoRoot, 'merge-base', 'origin/main', branch])).trim()
    const diff = await run('git', ['-C', repoRoot, 'diff', '--name-only', '-z', '--no-renames', `${mergeBase}..${branch}`])
    return diff.split('\0').filter((p) => p.length > 0)
  } catch {
    return undefined
  }
}

/** Paths per `git diff -- <paths>` call, so a 700-file salvage cannot exceed
 *  the argv limit. */
const OBSOLETE_PATHSPEC_CHUNK = 200

/**
 * Issue #2699: whether `branch` provably holds nothing — every path it changes
 * beyond its merge-base already has, on `origin/main`, exactly the content the
 * branch has. That is true of a branch with no commits of its own, of one
 * whose change landed by a squash merge (the branch's commits are not
 * ancestors of main, so `git branch --merged` says nothing), and of one whose
 * every edit main has since made identically. Deleting such a branch loses no
 * byte that main does not already carry.
 *
 * `undefined` when it cannot be established — no `origin/main`, an unreadable
 * branch, a failed diff. The caller fails CLOSED: "could not look" is never
 * "nothing there". Real work, or an artifact the branch carries that main does
 * not, makes this `false`; a path main has since changed to something else
 * makes it `false` too, because then the branch may hold a decision main
 * reversed and a human should see it.
 */
export async function isSalvageBranchObsolete(repoRoot: string, branch: string): Promise<boolean | undefined> {
  const differing = await pathsDifferingFromMain(repoRoot, branch)
  return differing === undefined ? undefined : differing.length === 0
}

/**
 * The paths `branch` changes beyond its merge-base with `origin/main` whose
 * content on `branch` is NOT what `origin/main` has. Empty means everything
 * the branch ever changed is already in main byte for byte. `undefined` when
 * the comparison cannot be made (see `isSalvageBranchObsolete`).
 */
async function pathsDifferingFromMain(repoRoot: string, branch: string): Promise<string[] | undefined> {
  const paths = await salvageBranchPaths(repoRoot, branch)
  if (paths === undefined) return undefined
  try {
    const differing: string[] = []
    for (let i = 0; i < paths.length; i += OBSOLETE_PATHSPEC_CHUNK) {
      const chunk = paths.slice(i, i + OBSOLETE_PATHSPEC_CHUNK)
      const out = await run('git', [
        '--literal-pathspecs', '-C', repoRoot, 'diff', '--name-only', '--no-renames', 'origin/main', branch, '--', ...chunk,
      ])
      differing.push(...out.split('\n').filter((p) => p.trim().length > 0))
    }
    return differing
  } catch {
    return undefined
  }
}

export type WedgeResolution =
  | { kind: 'none' }
  | { kind: 'cleared'; worktree: string; salvageBranch: string }
  | { kind: 'blocked'; worktree: string; salvageBranch: string; reason: string }

/**
 * The pre-dispatch half of the #1755 fix, run by `realDispatch` before a
 * worker is launched for `fleetBranch`:
 *
 * - No salvage worktree for this branch → `none`, dispatch proceeds.
 * - A salvage worktree holding ONLY artifacts (a staged/committed
 *   `.test-encrypted-seed.sqlite` and nothing else, on both axes: the
 *   worktree's own uncommitted state and the salvage branch's committed
 *   diff) → the worktree is removed (`--force`; the salvage BRANCH is kept —
 *   deleting any salvage branch is an operator decision, never this
 *   function's), and the lane dispatches fresh. This is the break-it case
 *   that must keep dispatching.
 * - Any real work anywhere in the wedge → `blocked`, naming the worktree and
 *   the salvage branch, so the caller can skip the item (and audit it as a
 *   WEDGED row) instead of burning a dispatch, with no label written (#2735).
 *   This is the break-it case that must keep refusing: seven salvage branches
 *   hold genuinely completed work, and the whole value of the guard is that it
 *   preserved them.
 */
export async function resolveWedgeForDispatch(repoRoot: string, fleetBranch: string): Promise<WedgeResolution> {
  const wedges = await findWedgedWorktrees(repoRoot, fleetBranch)
  if (wedges.length === 0) return { kind: 'none' }

  let cleared: { worktree: string; salvageBranch: string } | undefined
  // #3250: the same hands-off rule as settle(). This path also deletes a
  // worktree (the artifact-only wedge), and a running worker's tree can look
  // exactly like one for the instant before its first edit. The fleet's worker
  // name is its fleet branch with the slashes dashed (`fleet/backend/3229` →
  // `fleet-backend-3229`, as `nameFor` in cli.ts builds it); the worktree is
  // asked about too, which is what catches a worker dispatched by hand under
  // another name on the same branch.
  for (const wedge of wedges) {
    const liveRefusal = teardownRefusal({ name: fleetBranch.replaceAll('/', '-'), worktree: wedge.worktree })
    if (liveRefusal !== undefined) {
      return { kind: 'blocked', worktree: wedge.worktree, salvageBranch: wedge.salvageBranch, reason: liveRefusal }
    }
  }

  for (const wedge of wedges) {
    const uncommitted = await classifyWorktreeChanges(wedge.worktree)
    const committed = await salvageBranchContent(repoRoot, wedge.salvageBranch)

    if (committed === undefined) {
      return {
        kind: 'blocked', worktree: wedge.worktree, salvageBranch: wedge.salvageBranch,
        reason: `could not diff ${wedge.salvageBranch} against origin/main — refusing to guess whether it holds work`,
      }
    }
    if (uncommitted.real.length > 0) {
      return {
        kind: 'blocked', worktree: wedge.worktree, salvageBranch: wedge.salvageBranch,
        reason: `worktree holds uncommitted real changes (${uncommitted.real.length} file(s): ${uncommitted.real.slice(0, 5).join(', ')})`,
      }
    }
    if (committed.real.length > 0) {
      return {
        kind: 'blocked', worktree: wedge.worktree, salvageBranch: wedge.salvageBranch,
        reason: `salvage branch holds real work (${committed.real.length} file(s): ${committed.real.slice(0, 5).join(', ')})`,
      }
    }

    // Artifact-only: unstage any staged artifacts first so no later
    // porcelain-based check can mistake the tree for dirty, then remove the
    // worktree. The salvage branch itself is deliberately kept.
    await unstageArtifacts(wedge.worktree, uncommitted.artifacts)
    await destroyWorktree(wedge.worktree)
    cleared = wedge
  }
  return cleared !== undefined
    ? { kind: 'cleared', worktree: cleared.worktree, salvageBranch: cleared.salvageBranch }
    : { kind: 'none' }
}

export type LeftoverBranchResolution =
  | { kind: 'none' }
  | { kind: 'moved-aside'; branch: string; sha: string; keepBranch: string; commits: number }
  | { kind: 'blocked'; branch: string; sha: string; reason: string }

/**
 * Issue #3540: the pre-dispatch half of the launcher's "branch already exists"
 * guard. `dispatch-one.sh` refuses to re-cut `fleetBranch` when a local ref of
 * that name has commits that are not ancestors of `origin/main` — right, for
 * work that exists nowhere else. But every fleet PR merges by SQUASH, so the
 * branch of a merged PR keeps commits that can never become ancestors of main
 * (`git cherry` reports them all `+`, `merge-base --is-ancestor` is false), and
 * the guard then fires on it forever. Three of those tripped the failure
 * breaker and halted the whole fleet with 14 claimable issues open.
 *
 * The decisive question is the one the commit graph cannot answer: does main
 * already hold every byte this branch changed? (`pathsDifferingFromMain`.)
 *
 * - No local branch, a worktree attached to it (the launcher reuses those), or
 *   no commits beyond `origin/main` (the launcher deletes those itself) →
 *   `none`; the launcher's own handling applies unchanged.
 * - Every path it changed already has main's content → the branch is spent.
 *   It is MOVED ASIDE to `keep/<branch>-<sha>` — never deleted — so the name is
 *   free and the commits stay one `git branch` away. The move is
 *   compare-and-swap on the sha that was read.
 * - Anything else, including "could not tell" → `blocked`, naming the branch,
 *   its commit count and the paths that differ. The caller skips the item
 *   without launching, which the launcher would have refused anyway, but as a
 *   named, non-failure outcome instead of a FAILED row the breaker counts.
 *   Failing closed is the whole point: the thing protected is unpushed work.
 */
export async function resolveLeftoverBranchForDispatch(
  repoRoot: string,
  fleetBranch: string,
): Promise<LeftoverBranchResolution> {
  const ref = `refs/heads/${fleetBranch}`
  let sha: string
  try {
    sha = (await run('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', ref])).trim()
  } catch {
    return { kind: 'none' }
  }
  if (sha.length === 0) return { kind: 'none' }

  try {
    const wt = await run('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'])
    if (wt.split('\n').some((l) => l.trim() === `branch ${ref}`)) return { kind: 'none' }
  } catch (e) {
    return { kind: 'blocked', branch: fleetBranch, sha, reason: `could not list worktrees (${errMsg(e)}) — refusing to guess whether it is in use` }
  }

  let commits: number
  try {
    commits = Number.parseInt((await run('git', ['-C', repoRoot, 'rev-list', '--count', `origin/main..${ref}`])).trim(), 10)
  } catch (e) {
    return { kind: 'blocked', branch: fleetBranch, sha, reason: `could not compare against origin/main (${errMsg(e)}) — refusing to guess whether it holds work` }
  }
  if (!Number.isFinite(commits)) {
    return { kind: 'blocked', branch: fleetBranch, sha, reason: 'could not count its commits beyond origin/main — refusing to guess whether it holds work' }
  }
  if (commits === 0) return { kind: 'none' }

  const differing = await pathsDifferingFromMain(repoRoot, fleetBranch)
  if (differing === undefined) {
    return { kind: 'blocked', branch: fleetBranch, sha, reason: `${commits} commit(s) not in origin/main and could not diff it against origin/main — refusing to guess whether it holds work` }
  }
  if (differing.length > 0) {
    return {
      kind: 'blocked', branch: fleetBranch, sha,
      reason: `${commits} commit(s) not in origin/main, ${differing.length} file(s) differ from main (${differing.slice(0, 5).join(', ')})`,
    }
  }

  const keepBranch = `keep/${fleetBranch}-${sha.slice(0, 9)}`
  try {
    // Create-only (old value = zero oid), then compare-and-swap delete of the
    // old name: a branch that moved in between, or a keep name already taken,
    // leaves everything standing.
    await run('git', ['-C', repoRoot, 'update-ref', `refs/heads/${keepBranch}`, sha, '0'.repeat(sha.length)])
    try {
      await run('git', ['-C', repoRoot, 'update-ref', '-d', ref, sha])
    } catch (e) {
      await run('git', ['-C', repoRoot, 'update-ref', '-d', `refs/heads/${keepBranch}`, sha]).catch(() => undefined)
      throw e
    }
  } catch (e) {
    return { kind: 'blocked', branch: fleetBranch, sha, reason: `spent (main has every file it changed) but could not be moved aside to ${keepBranch}: ${errMsg(e)}` }
  }
  return { kind: 'moved-aside', branch: fleetBranch, sha, keepBranch, commits }
}

export interface SalvageInventoryEntry {
  branch: string
  /** The commit the branch points at — what `retireObsoleteSalvage` deletes
   *  against, so a branch that moved since it was read is left alone. */
  sha: string
  /** Whether a worktree is currently attached to this salvage branch. */
  hasWorktree: boolean
  /** The issue this branch was salvaged for, parsed from its name. */
  itemId?: string
  /** Real (non-artifact) files beyond origin/main. `undefined` when the
   *  comparison could not be made — reported as "unreadable", never as
   *  "empty". */
  realFiles?: number
  artifactFiles?: number
  /** `isSalvageBranchObsolete`: it holds nothing main does not already have.
   *  `undefined` when that could not be established. */
  obsolete?: boolean
  /** Whether origin already has every commit of this branch. `undefined` when
   *  origin could not be asked — never read as "pushed" and never as "not". */
  pushed?: boolean
}

/** The item id a salvage branch was cut for: the trailing digits of the fleet
 *  branch it names (`fleet/desktop/1008`, or the older `fleet-desktop-1008`). */
export function salvageItemId(branch: string): string | undefined {
  const fleet = salvagedFleetBranch(branch)
  return fleet === undefined ? undefined : /(\d+)$/.exec(fleet)?.[1]
}

/** branch → sha for every `refs/heads/salvage/` ref on origin; `undefined`
 *  when origin could not be reached. */
async function originSalvageRefs(repoRoot: string): Promise<Map<string, string> | undefined> {
  try {
    const out = await run('git', ['-C', repoRoot, 'ls-remote', '--heads', 'origin', 'refs/heads/salvage/*'], { timeout: 60_000 })
    const refs = new Map<string, string>()
    for (const line of out.split('\n')) {
      const [sha, ref] = line.trim().split(/\s+/)
      if (sha !== undefined && ref !== undefined && ref.startsWith('refs/heads/')) refs.set(ref.slice('refs/heads/'.length), sha)
    }
    return refs
  } catch {
    return undefined
  }
}

/** Whether `local` is contained in what origin holds under the same name. */
async function isPushed(repoRoot: string, local: string, remote: string | undefined): Promise<boolean> {
  if (remote === undefined) return false
  if (remote === local) return true
  try {
    await run('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', local, remote])
    return true
  } catch {
    return false
  }
}

/**
 * Every local salvage branch, classified. 39 of these accrued on the dispatch
 * host with no signal at all in #1755 (32 held nothing but the test-seed
 * artifact, 7 held completed work); #2699 found 61, 48 of them on this one
 * disk and nowhere else. Read from `refs/heads/salvage/` — the trailing slash
 * matters, because `refs/heads/salvage/*` as a ref glob misses every nested
 * `salvage/fleet/<lane>/<n>` branch, which is most of them.
 * Never throws: an inventory that crashes on one unreadable branch reports
 * nothing about the other 60.
 */
export async function salvageInventory(repoRoot: string): Promise<SalvageInventoryEntry[]> {
  let branches: { branch: string; sha: string }[]
  try {
    branches = (await run('git', ['-C', repoRoot, 'for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads/salvage/']))
      .split('\n')
      .map((l) => l.trim().split('\t'))
      .flatMap(([branch, sha]) => (branch !== undefined && branch.length > 0 && sha !== undefined ? [{ branch, sha }] : []))
  } catch {
    return []
  }
  if (branches.length === 0) return []

  // One worktree listing and one `ls-remote` serve every branch — asking
  // either per branch would put the same question N times.
  const attached = new Set<string>()
  try {
    const wt = await run('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'])
    for (const line of wt.split('\n')) {
      if (line.startsWith('branch ')) attached.add(line.slice('branch '.length).trim().replace(/^refs\/heads\//, ''))
    }
  } catch { /* treated as none attached */ }
  const remote = await originSalvageRefs(repoRoot)

  const entries: SalvageInventoryEntry[] = []
  for (const { branch, sha } of branches) {
    const content = await salvageBranchContent(repoRoot, branch)
    entries.push({
      branch,
      sha,
      hasWorktree: attached.has(branch),
      itemId: salvageItemId(branch),
      realFiles: content?.real.length,
      artifactFiles: content?.artifacts.length,
      obsolete: await isSalvageBranchObsolete(repoRoot, branch),
      pushed: remote === undefined ? undefined : await isPushed(repoRoot, sha, remote.get(branch)),
    })
  }
  return entries
}

/**
 * Issue #2699: retires the salvage branches that provably hold nothing — the
 * cheap half of the backlog. A branch is deleted only when it is obsolete
 * (`isSalvageBranchObsolete`) AND no worktree is attached to it, and the
 * delete is compare-and-swap on the sha that was read, so a branch that moved
 * in between is left alone. The commits stay recoverable through the reflog.
 * Never throws, and a failed delete leaves the branch standing and says so.
 * Returns the branches actually deleted.
 */
export async function retireObsoleteSalvage(
  repoRoot: string,
  entries: SalvageInventoryEntry[],
  log: (msg: string) => void = () => {},
): Promise<SalvageInventoryEntry[]> {
  const retired: SalvageInventoryEntry[] = []
  for (const e of entries) {
    if (e.obsolete !== true || e.hasWorktree) continue
    try {
      await run('git', ['-C', repoRoot, 'update-ref', '-d', `refs/heads/${e.branch}`, e.sha])
      retired.push(e)
      log(`salvage: retired ${e.branch} (${e.sha.slice(0, 9)}) — every path it changes already has main's content`)
    } catch (err) {
      log(`salvage: could not retire ${e.branch}: ${errMsg(err)}`)
    }
  }
  return retired
}
