import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// worktree.ts calls `promisify(execFile)` once at import time, same reasoning
// as review.test.ts: the `util.promisify.custom` hook must exist on the mock
// BEFORE worktree.ts is imported. `git` passes through to the REAL execFile
// (salvage/destroy are exercised against real temp git repos below); `tmux`,
// `pkill` and `gh` are trapped by the mock so this suite never depends on
// those binaries being installed or authenticated.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { vi: vitest } = await import('vitest')
  const { promisify: nodePromisify } = await import('node:util')
  const realExecFileAsync = nodePromisify(actual.execFile)
  const mockFn = vitest.fn()
  ;(mockFn as unknown as Record<symbol, unknown>)[nodePromisify.custom] =
    (file: string, args?: readonly string[], options?: unknown) => {
      if (file === 'git') return realExecFileAsync(file, args as string[], options as never)
      return mockFn(file, args, options)
    }
  return { ...actual, execFile: mockFn }
})

import { execFile } from 'node:child_process'
import {
  stopSession, salvageUncommittedWork, destroyWorktree, labelIssue, settle,
  classifyWorktreeChanges, parsePorcelainPaths, findWedgedWorktrees, resolveWedgeForDispatch,
  salvageInventory, salvagedFleetBranch, describeRunFailure, SALVAGE_PUSH_TIMEOUT_MS,
  retireObsoleteSalvage, isSalvageBranchObsolete, salvageItemId, resolveLeftoverBranchForDispatch,
  checkLiveWorker, teardownRefusal, salvageCommitMessage, SALVAGE_TRUST_TRAILER,
} from '../../orchestrator/src/worktree.js'
import { findOrphans, isWorkerProcess, liveWorktrees, readProcesses, type ProcFacts } from '../../orchestrator/src/leftovers.js'
import { HUMAN_ACT_HEADER } from '../../orchestrator/src/hold-labels.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>

beforeEach(() => {
  mockExecFile.mockReset()
  mockExecFile.mockResolvedValue({ stdout: '', stderr: '' })
})

// --- Real git fixtures: a bare "origin" plus a linked worktree off a main repo ---

const createdDirs: string[] = []

function tmp(prefix: string): string {
  const dir = tmpDir(prefix)
  createdDirs.push(dir)
  return dir
}

interface Fixture { bareOrigin: string; mainRepo: string; worktree: string; branch: string }

function makeFixture(): Fixture {
  const bareOrigin = tmp('llamenos-fleet-wt-origin-')
  execSync('git init -q --bare', { cwd: bareOrigin })

  const mainRepo = tmp('llamenos-fleet-wt-main-')
  execSync('git init -q -b main', { cwd: mainRepo })
  execSync('git config user.email test@example.com', { cwd: mainRepo })
  execSync('git config user.name Test', { cwd: mainRepo })
  writeFileSync(join(mainRepo, 'file.txt'), 'hello\n')
  // The ignore rules the #1755 artifact classification is exercised against.
  writeFileSync(join(mainRepo, '.gitignore'), '/*.sqlite\n')
  execSync('git add file.txt .gitignore', { cwd: mainRepo })
  execSync('git commit -q -m init', { cwd: mainRepo })
  execSync(`git remote add origin ${bareOrigin}`, { cwd: mainRepo })
  execSync('git push -q -u origin main', { cwd: mainRepo })

  const branch = 'work-1'
  const worktree = join(tmp('llamenos-fleet-wt-parent-'), 'wt')
  execSync(`git worktree add -q -b ${branch} ${worktree} main`, { cwd: mainRepo })
  execSync('git config user.email test@example.com', { cwd: worktree })
  execSync('git config user.name Test', { cwd: worktree })

  return { bareOrigin, mainRepo, worktree, branch }
}

/** A gitignored artifact force-staged into the index (`git status` reports
 *  `A`), which a bare dirty-tree check cannot tell apart from real work. */
function stageIgnoredArtifact(dir: string, name = 'artifact.sqlite'): string {
  writeFileSync(join(dir, name), 'fake artifact\n')
  execSync(`git add -f ${name}`, { cwd: dir })
  return name
}

afterEach(() => {
  for (const d of createdDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* already gone */ }
  }
})

describe('stopSession', () => {
  it('calls tmux kill-session with the given name', async () => {
    await stopSession('fleet-ios-42')
    expect(mockExecFile).toHaveBeenCalledWith('tmux', ['kill-session', '-t', 'fleet-ios-42'], expect.anything())
  })

  it('does not throw when the session no longer exists', async () => {
    mockExecFile.mockRejectedValueOnce(new Error('no session'))
    await expect(stopSession('gone')).resolves.toBeUndefined()
  })
})

describe('salvageUncommittedWork', () => {
  it('reports salvaged: false and touches nothing when the worktree is clean', async () => {
    const f = makeFixture()
    const result = await salvageUncommittedWork(f.worktree, f.branch)
    expect(result).toEqual({ salvaged: false })
    // MUTATION GUARD: a version of this function that always tries to push
    // would fail loudly here (there is nothing to commit), which is exactly
    // the case this early return exists to skip.
  })

  it('commits and pushes uncommitted work to a new salvage branch', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'rescue me\n')
    const result = await salvageUncommittedWork(f.worktree, f.branch)
    expect(result.salvaged).toBe(true)
    expect(result.branch).toMatch(new RegExp(`^salvage/${f.branch}-\\d+$`))

    // Proof it actually reached the remote, not just a local branch: list
    // branches on the bare "origin" fixture directly.
    const remoteBranches = execSync('git branch --list', { cwd: f.bareOrigin }).toString()
    expect(remoteBranches).toContain(result.branch)
  })

  it('preserves the uncommitted file content in the pushed branch', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'the 1070 correct lines\n')
    const result = await salvageUncommittedWork(f.worktree, f.branch)
    const showOutput = execSync(`git show ${result.branch}:uncommitted.txt`, { cwd: f.bareOrigin }).toString()
    expect(showOutput).toBe('the 1070 correct lines\n')
  })

  // 2026-10-11, issue #1684: the runtime worktree's lefthook hooks could not
  // even start (system node predates `util.styleText`), every salvage commit
  // failed, and the lane stayed wedged on real work pass after pass. The
  // salvage commit is data preservation, not a quality gate — it must commit
  // with `--no-verify`, past a hook that always fails.
  it('commits past a failing pre-commit hook — salvage is data preservation, not a quality gate', async () => {
    const f = makeFixture()
    writeFileSync(join(f.mainRepo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n')
    execSync('chmod +x .git/hooks/pre-commit', { cwd: f.mainRepo })
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'rescue me\n')
    const result = await salvageUncommittedWork(f.worktree, f.branch)
    expect(result.salvaged).toBe(true)
    const showOutput = execSync(`git show ${result.branch}:uncommitted.txt`, { cwd: f.bareOrigin }).toString()
    expect(showOutput).toBe('rescue me\n')
  })
})

// Issue #2667: the salvage push keeps the repo's pre-push hooks (checks are
// never bypassed), so a hook that fails must (a) keep the worktree, (b) put the
// hook's own output — printed on stdout, not stderr — into the log, and
// (c) tell a human instead of stranding the work silently.
describe('salvage push under a failing pre-push hook (issue #2667)', () => {
  function failingPrePush(f: Fixture): void {
    writeFileSync(
      join(f.mainRepo, '.git', 'hooks', 'pre-push'),
      '#!/bin/sh\necho "check-codegen-drift: DRIFT DETECTED" \nexit 1\n',
    )
    execSync('chmod +x .git/hooks/pre-push', { cwd: f.mainRepo })
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'rescue me\n')
  }

  it('keeps the worktree and logs the hook output, not just git\'s trailing "failed to push"', async () => {
    const f = makeFixture()
    failingPrePush(f)
    const log = vi.fn()
    await settle({ name: 'fleet-ios-1', itemId: '7', outcome: 'BLOCKED', worktree: f.worktree, branch: f.branch }, log)
    expect(existsSync(f.worktree)).toBe(true)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('DRIFT DETECTED'))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('exit 1'))
  })

  it('reports the stranded salvage: an issue comment naming the worktree and needs-human', async () => {
    const f = makeFixture()
    failingPrePush(f)
    await settle({ name: 'fleet-ios-1', itemId: '7', outcome: 'BLOCKED', worktree: f.worktree, branch: f.branch }, () => {})
    const ghCalls = mockExecFile.mock.calls.filter((c) => c[0] === 'gh').map((c) => c[1] as string[])
    const comment = ghCalls.find((a) => a.includes('comment'))
    if (comment === undefined) throw new Error('no issue comment was posted for the stranded salvage')
    const body = comment[comment.indexOf('--body') + 1]
    expect(body).toContain(f.worktree)
    expect(body).toContain('DRIFT DETECTED')
    // #1815: the label never appears without the act it asks for.
    expect(body).toContain(HUMAN_ACT_HEADER)
    expect(ghCalls.some((a) => a.includes('--add-label') && a.includes('needs-human'))).toBe(true)
  })

  it('does not report anything when salvage succeeds', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'rescue me\n')
    await settle({ name: 'fleet-ios-1', itemId: '7', outcome: 'BLOCKED', worktree: f.worktree, branch: f.branch }, () => {})
    expect(mockExecFile.mock.calls.some((c) => c[0] === 'gh')).toBe(false)
  })

  it('gives the push a budget well above the 30 s default the hooks alone nearly consume', () => {
    expect(SALVAGE_PUSH_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000)
  })
})

describe('describeRunFailure (issue #2667: the reason must survive into the log)', () => {
  it('keeps BOTH streams — stdout is where lefthook says which hook failed', () => {
    const msg = describeRunFailure({ code: 1, stdout: 'hook X failed', stderr: 'error: failed to push' }, 30_000)
    expect(msg).toContain('exit 1')
    expect(msg).toContain('stderr: error: failed to push')
    expect(msg).toContain('stdout: hook X failed')
  })

  it('names a timeout kill and the budget, instead of leaving a half-printed stderr', () => {
    const msg = describeRunFailure({ killed: true, signal: 'SIGTERM', stderr: 'error: failed' }, 30_000)
    expect(msg).toContain('SIGTERM')
    expect(msg).toContain('30000 ms')
    expect(msg).toContain('error: failed')
  })

  it('keeps the tail of an oversized stream, where the reason is printed', () => {
    const msg = describeRunFailure({ code: 1, stderr: `${'x'.repeat(10_000)}THE-REASON` }, 30_000)
    expect(msg).toContain('THE-REASON')
    expect(msg.length).toBeLessThan(5_000)
  })

  it('falls back to the error itself when it carries no output', () => {
    expect(describeRunFailure(new Error('spawn ENOENT'), 30_000)).toContain('spawn ENOENT')
  })
})

describe('parsePorcelainPaths', () => {
  it('parses NUL-terminated entries and skips truncated tails', () => {
    expect(parsePorcelainPaths('A  artifact.sqlite\0 M src/a.ts\0?? b.txt\0x')).toEqual([
      'artifact.sqlite', 'src/a.ts', 'b.txt',
    ])
  })

  it('parses nothing from an empty status', () => {
    expect(parsePorcelainPaths('')).toEqual([])
  })
})

describe('classifyWorktreeChanges (issue #1755)', () => {
  it('reports a clean tree as neither real nor artifact', async () => {
    const f = makeFixture()
    expect(await classifyWorktreeChanges(f.worktree)).toEqual({ real: [], artifacts: [] })
  })

  it('classifies a staged gitignored artifact as an artifact, NOT as work — the wedge shape', async () => {
    const f = makeFixture()
    const name = stageIgnoredArtifact(f.worktree)
    const result = await classifyWorktreeChanges(f.worktree)
    expect(result.real).toEqual([])
    expect(result.artifacts).toEqual([name])
  })

  it('classifies by the ignore rule, not by one known filename', async () => {
    const f = makeFixture()
    const name = stageIgnoredArtifact(f.worktree, 'other.sqlite')
    const result = await classifyWorktreeChanges(f.worktree)
    expect(result.artifacts).toEqual([name])
  })

  it('classifies one genuinely modified source file as real work — the guard that must never weaken', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'file.txt'), 'changed\n')
    const result = await classifyWorktreeChanges(f.worktree)
    expect(result.real).toEqual(['file.txt'])
    expect(result.artifacts).toEqual([])
  })

  it('classifies an untracked, non-ignored file as real work', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'new-feature.ts'), 'export {}\n')
    const result = await classifyWorktreeChanges(f.worktree)
    expect(result.real).toEqual(['new-feature.ts'])
  })

  it('separates real work from artifacts in a mixed tree', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'file.txt'), 'changed\n')
    const name = stageIgnoredArtifact(f.worktree)
    const result = await classifyWorktreeChanges(f.worktree)
    expect(result.real).toEqual(['file.txt'])
    expect(result.artifacts).toEqual([name])
  })
})

describe('salvageUncommittedWork with ignored artifacts (issue #1755)', () => {
  it('treats an artifact-only tree as having no work: unstages the artifact, creates no salvage branch, leaves the file on disk', async () => {
    const f = makeFixture()
    const name = stageIgnoredArtifact(f.worktree)
    const result = await salvageUncommittedWork(f.worktree, f.branch)
    expect(result).toEqual({ salvaged: false, clearedArtifacts: 1 })

    // The tree now reads genuinely clean to a porcelain-based check — the
    // artifact is back to untracked-and-ignored — and the file itself is
    // untouched on disk.
    const status = execSync('git status --porcelain', { cwd: f.worktree }).toString()
    expect(status.trim()).toBe('')
    expect(existsSync(join(f.worktree, name))).toBe(true)

    // No salvage branch was created, locally or on the remote.
    const branches = execSync('git branch --list', { cwd: f.mainRepo }).toString()
    expect(branches).not.toContain('salvage/')
    // And the worktree is still on its ORIGINAL branch — the wedge was that
    // salvage left it checked out somewhere else.
    const onBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: f.worktree }).toString().trim()
    expect(onBranch).toBe(f.branch)
  })

  it('still salvages real work, and the salvage commit does NOT carry the artifact', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'rescue me\n')
    const name = stageIgnoredArtifact(f.worktree)
    const result = await salvageUncommittedWork(f.worktree, f.branch)
    expect(result.salvaged).toBe(true)
    const files = execSync(`git show --name-only --format= ${result.branch}`, { cwd: f.bareOrigin }).toString()
    expect(files).toContain('uncommitted.txt')
    expect(files).not.toContain(name)
  })
})

describe('salvagedFleetBranch (PR #1772 review: structural parse, never prefix)', () => {
  it('recovers the fleet branch from the slash form', () => {
    expect(salvagedFleetBranch('salvage/fleet/ios/1755-1790000000000')).toBe('fleet/ios/1755')
  })

  it('recovers the dash form (older worker-name flow) by stripping only the trailing epoch', () => {
    expect(salvagedFleetBranch('salvage/fleet-ios-7-1790000000000')).toBe('fleet-ios-7')
  })

  it('does NOT confuse an item id with the epoch when the ids prefix each other', () => {
    // The whole defect: item 1's prefix also matches items 12 and 1755. The
    // parse must keep the item-id segment intact for comparison.
    expect(salvagedFleetBranch('salvage/fleet/ios/1-1790000000000')).toBe('fleet/ios/1')
    expect(salvagedFleetBranch('salvage/fleet/ios/1755-1790000000000')).toBe('fleet/ios/1755')
    expect(salvagedFleetBranch('salvage/fleet/ios/12-1790000000000')).toBe('fleet/ios/12')
  })

  it('rejects non-salvage branches and epoch-less salvage names', () => {
    expect(salvagedFleetBranch('fleet/ios/1')).toBeUndefined()
    expect(salvagedFleetBranch('main')).toBeUndefined()
    expect(salvagedFleetBranch('salvage/fleet/ios/1')).toBeUndefined()
  })
})

describe('resolveWedgeForDispatch (issue #1755)', () => {
  /**
   * Builds the wedge: the worktree is checked out onto
   * `salvage/<branch>-<epoch>` with the given files committed there.
   * `artifact` commits an ignored file via `git add -f`; `realFile` commits
   * a genuine source change.
   */
  function wedgeFixture(f: Fixture, opts: { artifact?: boolean; realFile?: boolean; salvageBranch?: string }): string {
    const salvageBranch = opts.salvageBranch ?? `salvage/${f.branch}-1790000000000`
    execSync(`git checkout -q -b ${salvageBranch}`, { cwd: f.worktree })
    if (opts.artifact === true) {
      stageIgnoredArtifact(f.worktree)
    }
    if (opts.realFile === true) {
      writeFileSync(join(f.worktree, 'real-work.ts'), 'export const finished = true\n')
      execSync('git add real-work.ts', { cwd: f.worktree })
    }
    execSync('git commit -q -m salvage', { cwd: f.worktree })
    return salvageBranch
  }

  it('reports none when no salvage worktree exists for the branch', async () => {
    const f = makeFixture()
    expect(await resolveWedgeForDispatch(f.mainRepo, f.branch)).toEqual({ kind: 'none' })
  })

  it('refuses a wedge holding no real work too, and destroys nothing — removing a worktree is an operator decision', async () => {
    const f = makeFixture()
    const salvageBranch = wedgeFixture(f, { artifact: true })
    const result = await resolveWedgeForDispatch(f.mainRepo, f.branch)
    expect(result).toEqual({
      kind: 'blocked',
      worktree: f.worktree,
      salvageBranch,
      reason: expect.stringContaining('holds no real work'),
    })
    // #3906: the hint gives the command that works — a staged artifact makes
    // plain `git worktree remove` refuse, so it must carry --force.
    if (result.kind !== 'blocked') throw new Error('unreachable')
    expect(result.reason).toContain(`git worktree remove --force ${f.worktree}`)
    // Neither the worktree nor the salvage BRANCH is this function's to remove.
    expect(existsSync(f.worktree)).toBe(true)
    const branches = execSync('git branch --list', { cwd: f.mainRepo }).toString()
    expect(branches).toContain(salvageBranch)
  })

  it('the removal hint works on the leftover state: a staged artifact refuses plain remove, --force removes the worktree and keeps the salvage branch (#3906)', async () => {
    const f = makeFixture()
    const salvageBranch = wedgeFixture(f, { artifact: true })
    // The exact leftover the hint addresses: an ignored artifact STAGED but
    // not committed, so the tree is dirty while holding no real work. A new
    // name — re-staging the committed artifact byte-for-byte changes nothing.
    stageIgnoredArtifact(f.worktree, 'leftover.sqlite')
    const result = await resolveWedgeForDispatch(f.mainRepo, f.branch)
    expect(result.kind).toBe('blocked')
    if (result.kind !== 'blocked') throw new Error('unreachable')
    expect(result.reason).toContain('holds no real work')
    expect(result.reason).toContain(`git worktree remove --force ${f.worktree}`)
    // Plain remove refuses on this state — the bug the old hint shipped.
    expect(() => execSync(`git worktree remove ${f.worktree}`, { cwd: f.mainRepo, stdio: 'pipe' })).toThrow()
    expect(existsSync(f.worktree)).toBe(true)
    // The hinted command succeeds and keeps the salvage branch.
    execSync(`git worktree remove --force ${f.worktree}`, { cwd: f.mainRepo })
    expect(existsSync(f.worktree)).toBe(false)
    const branches = execSync('git branch --list', { cwd: f.mainRepo }).toString()
    expect(branches).toContain(salvageBranch)
  })

  it('refuses a wedge whose salvage branch holds real work, and preserves everything', async () => {
    const f = makeFixture()
    const salvageBranch = wedgeFixture(f, { artifact: true, realFile: true })
    const result = await resolveWedgeForDispatch(f.mainRepo, f.branch)
    expect(result.kind).toBe('blocked')
    if (result.kind !== 'blocked') throw new Error('unreachable')
    expect(result.worktree).toBe(f.worktree)
    expect(result.salvageBranch).toBe(salvageBranch)
    expect(result.reason).toContain('real-work.ts')
    // Nothing was destroyed: the work is exactly where the guard found it.
    expect(existsSync(f.worktree)).toBe(true)
    expect(existsSync(join(f.worktree, 'real-work.ts'))).toBe(true)
    const branches = execSync('git branch --list', { cwd: f.mainRepo }).toString()
    expect(branches).toContain(salvageBranch)
  })

  it('refuses a wedge whose worktree holds uncommitted real changes even when the salvage branch is artifact-only', async () => {
    const f = makeFixture()
    wedgeFixture(f, { artifact: true })
    writeFileSync(join(f.worktree, 'file.txt'), 'real modification\n')
    const result = await resolveWedgeForDispatch(f.mainRepo, f.branch)
    expect(result.kind).toBe('blocked')
    if (result.kind !== 'blocked') throw new Error('unreachable')
    expect(result.reason).toContain('file.txt')
    expect(existsSync(f.worktree)).toBe(true)
  })

  it('finds the dash-form salvage branch name (older flow named branches after the worker, not the fleet branch)', async () => {
    const f = makeFixture()
    // fleetBranch 'fleet/ios/7' wedges under BOTH `salvage/fleet/ios/7-*` and
    // `salvage/fleet-ios-7-*`; exercise the dash form explicitly.
    const salvageBranch = wedgeFixture(f, { artifact: true, salvageBranch: 'salvage/fleet-ios-7-1790000000000' })
    const found = await findWedgedWorktrees(f.mainRepo, 'fleet/ios/7')
    expect(found).toEqual([{ worktree: f.worktree, salvageBranch }])
    const result = await resolveWedgeForDispatch(f.mainRepo, 'fleet/ios/7')
    expect(result.kind).toBe('blocked')
  })

  it('does NOT wedge item 1 behind item 1755\'s salvage branch — issue ids prefix each other (PR #1772 review)', async () => {
    const f = makeFixture()
    // The genuine prefix pair the original suite never exercised (it used
    // items 1 and 7): `salvage/fleet/ios/1` is a string prefix of
    // `salvage/fleet/ios/1755-…`, so an undelimited startsWith matched one
    // item's wedge against a sibling item whose id merely extends it. Wedge
    // the worktree on item 1755's salvage branch, then resolve for item 1.
    wedgeFixture(f, { artifact: true, salvageBranch: 'salvage/fleet/ios/1755-1790000000000' })

    // Item 1 sees NO wedge: the parse compares the recovered fleet branch by
    // equality, and 'fleet/ios/1755' !== 'fleet/ios/1'.
    expect(await findWedgedWorktrees(f.mainRepo, 'fleet/ios/1')).toEqual([])
    expect(await resolveWedgeForDispatch(f.mainRepo, 'fleet/ios/1')).toEqual({ kind: 'none' })

    // Item 1's dispatch therefore proceeds — and because WEDGED is the only
    // outcome that posts the reconcile comment and applies `needs-human`
    // (tick.ts), no comment or label lands on item 1 for item 1755's state.
    // resolveWedgeForDispatch itself never calls gh; assert the precondition
    // directly: nothing was cleared or destroyed for item 1 either.
    expect(existsSync(f.worktree)).toBe(true)

    // …and the wedge still belongs to item 1755, found intact.
    expect(await findWedgedWorktrees(f.mainRepo, 'fleet/ios/1755'))
      .toEqual([{ worktree: f.worktree, salvageBranch: 'salvage/fleet/ios/1755-1790000000000' }])
  })
})

describe('salvageInventory (issue #1755 doctor report)', () => {
  it('reports nothing when no salvage branches exist', async () => {
    const f = makeFixture()
    expect(await salvageInventory(f.mainRepo)).toEqual([])
  })

  it('counts salvage branches and names the ones holding real work', async () => {
    const f = makeFixture()

    // Artifact-only salvage branch, no worktree attached.
    execSync('git branch salvage/old-artifact-1 main', { cwd: f.mainRepo })

    // Real-work salvage branch attached to the fixture worktree.
    execSync('git checkout -q -b salvage/work-1-1790000000000', { cwd: f.worktree })
    writeFileSync(join(f.worktree, 'real-work.ts'), 'export const finished = true\n')
    execSync('git add real-work.ts', { cwd: f.worktree })
    stageIgnoredArtifact(f.worktree)
    execSync('git commit -q -m salvage', { cwd: f.worktree })

    const inventory = await salvageInventory(f.mainRepo)
    const byBranch = new Map(inventory.map((e) => [e.branch, e]))
    expect(inventory.length).toBe(2)

    const artifactOnly = byBranch.get('salvage/old-artifact-1')
    expect(artifactOnly?.realFiles).toBe(0)
    expect(artifactOnly?.hasWorktree).toBe(false)

    const withWork = byBranch.get('salvage/work-1-1790000000000')
    expect(withWork?.realFiles).toBe(1)
    expect(withWork?.artifactFiles).toBe(1)
    expect(withWork?.hasWorktree).toBe(true)
  })
})

describe('salvage backlog (issue #2699)', () => {
  const git = (cwd: string, cmd: string): string => execSync(`git ${cmd}`, { cwd }).toString().trim()

  /** A salvage branch off main carrying `file` = `content`, no worktree. */
  function salvageBranch(f: Fixture, name: string, file: string, content: string): void {
    git(f.mainRepo, `checkout -q -b ${name} main`)
    writeFileSync(join(f.mainRepo, file), content)
    git(f.mainRepo, `add ${file}`)
    git(f.mainRepo, 'commit -q -m salvage')
    git(f.mainRepo, 'checkout -q main')
  }

  it('finds nested salvage/fleet/<lane>/<n> branches, which a refs/heads/salvage/* glob misses', async () => {
    const f = makeFixture()
    salvageBranch(f, 'salvage/fleet/desktop/1008-1794300019226', 'a.ts', 'a\n')
    salvageBranch(f, 'salvage/fleet-ios-7-1790000000000', 'b.ts', 'b\n')
    const inv = await salvageInventory(f.mainRepo)
    expect(inv.map((e) => e.branch).sort()).toEqual(['salvage/fleet-ios-7-1790000000000', 'salvage/fleet/desktop/1008-1794300019226'])
    expect(inv.find((e) => e.branch.includes('1008'))?.itemId).toBe('1008')
    expect(inv.find((e) => e.branch.includes('ios-7'))?.itemId).toBe('7')
  })

  it('parses the item id from either name form and from nothing else', () => {
    expect(salvageItemId('salvage/fleet/android/1278-1794334898128')).toBe('1278')
    expect(salvageItemId('salvage/fleet-ios-7-1790000000000')).toBe('7')
    expect(salvageItemId('salvage/no-epoch')).toBeUndefined()
    expect(salvageItemId('fleet/ios/7')).toBeUndefined()
  })

  it('reports whether origin holds each branch, and flags the ones that exist on this disk alone', async () => {
    const f = makeFixture()
    salvageBranch(f, 'salvage/fleet/backend/1-1790000000001', 'a.ts', 'a\n')
    salvageBranch(f, 'salvage/fleet/backend/2-1790000000002', 'b.ts', 'b\n')
    git(f.mainRepo, 'push -q origin salvage/fleet/backend/1-1790000000001')
    const byBranch = new Map((await salvageInventory(f.mainRepo)).map((e) => [e.branch, e]))
    expect(byBranch.get('salvage/fleet/backend/1-1790000000001')?.pushed).toBe(true)
    expect(byBranch.get('salvage/fleet/backend/2-1790000000002')?.pushed).toBe(false)

    // A branch that moved on after its push has commits origin lacks.
    git(f.mainRepo, 'checkout -q salvage/fleet/backend/1-1790000000001')
    writeFileSync(join(f.mainRepo, 'c.ts'), 'c\n')
    git(f.mainRepo, 'add c.ts')
    git(f.mainRepo, 'commit -q -m more')
    git(f.mainRepo, 'checkout -q main')
    const again = new Map((await salvageInventory(f.mainRepo)).map((e) => [e.branch, e]))
    expect(again.get('salvage/fleet/backend/1-1790000000001')?.pushed).toBe(false)
  })

  it('leaves push state unknown, not "pushed" and not "unpushed", when origin cannot be asked', async () => {
    const f = makeFixture()
    salvageBranch(f, 'salvage/fleet/backend/1-1790000000001', 'a.ts', 'a\n')
    git(f.mainRepo, 'remote set-url origin /nonexistent/origin.git')
    const [e] = await salvageInventory(f.mainRepo)
    expect(e?.pushed).toBeUndefined()
  })

  describe('isSalvageBranchObsolete', () => {
    it('is true for a branch with no commits of its own', async () => {
      const f = makeFixture()
      git(f.mainRepo, 'branch salvage/fleet/backend/9-1790000000000 main')
      expect(await isSalvageBranchObsolete(f.mainRepo, 'salvage/fleet/backend/9-1790000000000')).toBe(true)
    })

    it('is true when main took the same change by another route (a squash merge)', async () => {
      const f = makeFixture()
      salvageBranch(f, 'salvage/fleet/backend/9-1790000000000', 'landed.ts', 'same\n')
      writeFileSync(join(f.mainRepo, 'landed.ts'), 'same\n')
      git(f.mainRepo, 'add landed.ts')
      git(f.mainRepo, 'commit -q -m "squash of the same change"')
      git(f.mainRepo, 'push -q origin main')
      expect(await isSalvageBranchObsolete(f.mainRepo, 'salvage/fleet/backend/9-1790000000000')).toBe(true)
    })

    it('is false when the branch holds a file main does not have — the break-it case', async () => {
      const f = makeFixture()
      salvageBranch(f, 'salvage/fleet/backend/9-1790000000000', 'unmerged.ts', 'real work\n')
      expect(await isSalvageBranchObsolete(f.mainRepo, 'salvage/fleet/backend/9-1790000000000')).toBe(false)
    })

    it('is false when main later changed the path to something else', async () => {
      const f = makeFixture()
      salvageBranch(f, 'salvage/fleet/backend/9-1790000000000', 'file.txt', 'branch version\n')
      writeFileSync(join(f.mainRepo, 'file.txt'), 'main moved on\n')
      git(f.mainRepo, 'commit -qam "main edits the same file"')
      git(f.mainRepo, 'push -q origin main')
      expect(await isSalvageBranchObsolete(f.mainRepo, 'salvage/fleet/backend/9-1790000000000')).toBe(false)
    })

    it('is undefined, never true, when the comparison cannot be made', async () => {
      const f = makeFixture()
      git(f.mainRepo, 'branch salvage/fleet/backend/9-1790000000000 main')
      expect(await isSalvageBranchObsolete(f.mainRepo, 'salvage/does/not/exist-1')).toBeUndefined()
    })

    it('checks every path of a branch larger than one pathspec chunk', async () => {
      const f = makeFixture()
      git(f.mainRepo, 'checkout -q -b salvage/fleet/backend/9-1790000000000 main')
      for (let i = 0; i < 230; i++) writeFileSync(join(f.mainRepo, `f${i}.txt`), `${i}\n`)
      git(f.mainRepo, 'add .')
      git(f.mainRepo, 'commit -q -m big')
      git(f.mainRepo, 'checkout -q main')
      // Main lands all but the LAST file: the differing path sits in chunk two.
      for (let i = 0; i < 229; i++) writeFileSync(join(f.mainRepo, `f${i}.txt`), `${i}\n`)
      git(f.mainRepo, 'add .')
      git(f.mainRepo, 'commit -q -m "most of it"')
      git(f.mainRepo, 'push -q origin main')
      expect(await isSalvageBranchObsolete(f.mainRepo, 'salvage/fleet/backend/9-1790000000000')).toBe(false)
    })
  })

  describe('retireObsoleteSalvage', () => {
    it('deletes obsolete branches and keeps real work, artifact-only branches and branches with a worktree', async () => {
      const f = makeFixture()
      git(f.mainRepo, 'branch salvage/fleet/backend/1-1790000000001 main') // empty -> retire
      salvageBranch(f, 'salvage/fleet/backend/2-1790000000002', 'work.ts', 'work\n') // real work -> keep
      git(f.worktree, 'checkout -q -b salvage/work-1-1790000000003') // empty but a worktree is on it -> keep

      const inv = await salvageInventory(f.mainRepo)
      const retired = await retireObsoleteSalvage(f.mainRepo, inv)
      expect(retired.map((e) => e.branch)).toEqual(['salvage/fleet/backend/1-1790000000001'])
      const left = git(f.mainRepo, "for-each-ref '--format=%(refname:short)' refs/heads/salvage/").split('\n').sort()
      expect(left).toEqual(['salvage/fleet/backend/2-1790000000002', 'salvage/work-1-1790000000003'])
    })

    it('does not delete a branch that moved after it was read', async () => {
      const f = makeFixture()
      git(f.mainRepo, 'branch salvage/fleet/backend/1-1790000000001 main')
      const inv = await salvageInventory(f.mainRepo)
      // Someone adds real work between the read and the delete.
      git(f.mainRepo, 'checkout -q salvage/fleet/backend/1-1790000000001')
      writeFileSync(join(f.mainRepo, 'late.ts'), 'late\n')
      git(f.mainRepo, 'add late.ts')
      git(f.mainRepo, 'commit -q -m late')
      git(f.mainRepo, 'checkout -q main')
      const logs: string[] = []
      expect(await retireObsoleteSalvage(f.mainRepo, inv, (m) => logs.push(m))).toEqual([])
      expect(git(f.mainRepo, 'branch --list salvage/fleet/backend/1-1790000000001')).not.toBe('')
      expect(logs.join('\n')).toContain('could not retire')
    })

    it('keeps the commits recoverable through the reflog target — the sha is logged', async () => {
      const f = makeFixture()
      git(f.mainRepo, 'branch salvage/fleet/backend/1-1790000000001 main')
      const logs: string[] = []
      await retireObsoleteSalvage(f.mainRepo, await salvageInventory(f.mainRepo), (m) => logs.push(m))
      expect(logs[0]).toContain(git(f.mainRepo, 'rev-parse --short=9 main'))
    })
  })
})

describe('destroyWorktree', () => {
  it('removes the worktree directory and deregisters it from the repo', async () => {
    const f = makeFixture()
    expect(existsSync(f.worktree)).toBe(true)
    await destroyWorktree(f.worktree)
    expect(existsSync(f.worktree)).toBe(false)
    const list = execSync('git worktree list', { cwd: f.mainRepo }).toString()
    expect(list).not.toContain(f.worktree)
  })

  it('removes a worktree even after it was checked out onto a fresh salvage branch (dirty from the main repo\'s view)', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'x\n')
    await salvageUncommittedWork(f.worktree, f.branch)
    await expect(destroyWorktree(f.worktree)).resolves.toBeUndefined()
    expect(existsSync(f.worktree)).toBe(false)
  })
})

describe('labelIssue', () => {
  it('calls gh issue edit with --add-label', async () => {
    await labelIssue('42', 'fleet:merged')
    expect(mockExecFile).toHaveBeenCalledWith(
      'gh', expect.arrayContaining(['issue', 'edit', '42', '--add-label', 'fleet:merged']), expect.anything(),
    )
  })
})

describe('settle', () => {
  it('stops the session, salvages, destroys the worktree, then states the act and labels needs-human, in that order, when the caller names an act', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'salvage me\n')
    const log = vi.fn()

    await settle(
      { name: 'fleet-ios-1', itemId: '1', outcome: 'BLOCKED', worktree: f.worktree, branch: f.branch, humanAct: 'provide the signing key' },
      log,
    )

    // Ordering: tmux kill-session must be the FIRST mocked call, and the
    // gh label call must be the LAST — with the real git salvage/destroy
    // calls (not visible on the mock) happening in between. This is the
    // "salvage before destroy" property, made observable: if destroy ran
    // before salvage, the worktree directory would already be gone by the
    // time salvageUncommittedWork tried to read its status, and salvage
    // would throw instead of succeeding.
    // The two gh calls are the last two, and the reason comes BEFORE the
    // label, so the label is never on the issue without its question.
    expect(mockExecFile.mock.calls[0]?.[0]).toBe('tmux')
    const calls = mockExecFile.mock.calls
    const ghCallIndex = calls.findIndex((c) => c[0] === 'gh')
    expect(ghCallIndex).toBe(calls.length - 2)
    expect(calls[ghCallIndex]?.[1]).toEqual(
      expect.arrayContaining(['issue', 'comment', '1', '--body', `${HUMAN_ACT_HEADER} provide the signing key`]),
    )
    expect(calls[calls.length - 1]?.[1]).toEqual(expect.arrayContaining(['--add-label', 'needs-human']))
    expect(existsSync(f.worktree)).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('salvaged uncommitted work'))
  })

  it('destroys the worktree on a FAILED outcome too', async () => {
    const f = makeFixture()
    const log = vi.fn()
    await settle({ name: 'fleet-ios-1', itemId: '1', outcome: 'FAILED', worktree: f.worktree, branch: f.branch }, log)
    expect(existsSync(f.worktree)).toBe(false)
  })

  it('does NOT destroy the worktree when salvage itself fails — teardown must not run ahead of a failed salvage', async () => {
    const f = makeFixture()
    writeFileSync(join(f.worktree, 'uncommitted.txt'), 'at risk\n')
    // git calls in this suite pass straight through to the REAL execFile (see
    // the vi.mock factory above), so the push leg is broken authentically —
    // by pointing origin at a path that cannot receive a push — rather than
    // by intercepting the call. checkout/add/commit still succeed against the
    // real local repo (proving there IS uncommitted work worth salvaging);
    // only the push, the step that actually gets it out of the doomed
    // worktree, fails.
    execSync(`git remote set-url origin ${join(tmpdir(), 'llamenos-fleet-nonexistent-origin')}`, { cwd: f.worktree })
    const log = vi.fn()
    await settle({ name: 'fleet-ios-1', itemId: '1', outcome: 'BLOCKED', worktree: f.worktree, branch: f.branch, humanAct: 'decide X' }, log)
    expect(existsSync(f.worktree)).toBe(true)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('refusing to destroy the worktree'))
  })

  it('skips worktree steps entirely when no worktree is known, but still hands off when asked', async () => {
    const log = vi.fn()
    await settle({ name: 'fleet-ios-1', itemId: '1', outcome: 'BLOCKED', humanAct: 'decide X' }, log)
    const ghCalls = mockExecFile.mock.calls.filter((c) => c[0] === 'gh').map((c) => c[1] as string[])
    expect(ghCalls.some((a) => a.includes('--add-label') && a.includes('needs-human'))).toBe(true)
  })

  // The veto is the safety property; it must not depend on a comment write.
  it('still adds needs-human when posting the reason fails, and logs the act it could not post', async () => {
    mockExecFile.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args.includes('comment')) throw new Error('HTTP 502')
      return { stdout: '', stderr: '' }
    })
    const log = vi.fn()
    await settle({ name: 'fleet-ios-1', itemId: '1', outcome: 'BLOCKED', humanAct: 'decide X' }, log)
    const ghCalls = mockExecFile.mock.calls.filter((c) => c[0] === 'gh').map((c) => c[1] as string[])
    expect(ghCalls.some((a) => a.includes('--add-label') && a.includes('needs-human'))).toBe(true)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('decide X'))
  })

  // G1: this is the property the whole redesign exists for. settle() must
  // NEVER write an outcome-shaped label (`fleet:merged`, `fleet:rejected`,
  // ...) for ANY outcome — that is exactly the cached claim that drifted
  // from reality on issue #660 (`fleet:merged` on a PR that was never
  // merged). A label is only ever `needs-human`, and only when the caller
  // names the act a person must take.
  it('applies NO label at all for any outcome when no humanAct is given — outcome labels no longer exist', () => {
    return Promise.all(
      (['SUCCESS', 'REJECTED', 'BLOCKED', 'FAILED', 'TIMEOUT', 'QUOTA', 'SHADOW', 'DISPATCHED'] as const).map(async (outcome) => {
        mockExecFile.mockClear()
        await settle({ name: 'fleet-ios-1', itemId: '1', outcome }, () => {})
        const ghCall = mockExecFile.mock.calls.find((c) => c[0] === 'gh')
        expect(ghCall, `outcome ${outcome} must not label the issue`).toBeUndefined()
      }),
    )
  })

  it('applies needs-human even for a claimed SUCCESS the fleet could not verify', async () => {
    const log = vi.fn()
    await settle({ name: 'fleet-ios-1', itemId: '1', outcome: 'SUCCESS', humanAct: 'review PR 9 from scratch' }, log)
    const ghCalls = mockExecFile.mock.calls.filter((c) => c[0] === 'gh').map((c) => c[1] as string[])
    expect(ghCalls.some((a) => a.includes('--add-label') && a.includes('needs-human'))).toBe(true)
  })
})

// #3250: fleet salvage deleted a RUNNING worker's worktree and published a
// snapshot of its mutation run as `salvage/fleet/backend/3229-…`. The worker had
// written a terminal status mid-run; the tick read that as "done" and settle()
// tore the tree down under it. A live worker's worktree must be unsalvageable.
describe('a running worker is never torn down (#3250)', () => {
  const ps = (pid: number, ...args: string[]): ProcFacts =>
    ({ pid, ppid: 1, sid: pid, startTicks: 100, state: 'S', cwd: undefined, cmdline: args.join(' ') })
  const liveList = (name: string) => (): ProcFacts[] => [
    ps(10, 'bash', '/tmp/launch-x.sh'),
    ps(11, 'setsid', 'timeout', '3600s', 'claude', '--print', '--model', 'opus', '--name', name),
    ps(12, 'claude', '--print', '--model', 'opus', '--name', name),
  ]

  describe('isWorkerProcess', () => {
    it('matches --name / --title in both spellings, by exact value', () => {
      expect(isWorkerProcess(['claude', '--print', '--name', 'fleet-backend-3229'], 'fleet-backend-3229')).toBe(true)
      expect(isWorkerProcess(['copilot', '--name=fleet-backend-3229'], 'fleet-backend-3229')).toBe(true)
      expect(isWorkerProcess(['opencode', 'run', '--title', 'fleet-backend-3229'], 'fleet-backend-3229')).toBe(true)
      expect(isWorkerProcess(['opencode', 'run', '--title=fleet-backend-3229'], 'fleet-backend-3229')).toBe(true)
    })

    it('never matches a different worker whose name merely shares a prefix', () => {
      expect(isWorkerProcess(['claude', '--name', 'fleet-backend-32290'], 'fleet-backend-3229')).toBe(false)
      expect(isWorkerProcess(['claude', '--name', 'fleet-backend-322'], 'fleet-backend-3229')).toBe(false)
    })

    it('does not match a process that only mentions the name in some other argument', () => {
      expect(isWorkerProcess(['tail', '-f', '/tmp/fleet-backend-3229.log'], 'fleet-backend-3229')).toBe(false)
      expect(isWorkerProcess(['claude', '--print', 'fleet-backend-3229'], 'fleet-backend-3229')).toBe(false)
    })
  })

  describe('checkLiveWorker', () => {
    it('reports every pid of the worker, wrapper included', () => {
      expect(checkLiveWorker({ name: 'fleet-backend-3229' }, { read: liveList('fleet-backend-3229'), selfPid: 1 }))
        .toEqual({ state: 'live', pids: [11, 12] })
    })

    it('reports none when no process carries the name', () => {
      expect(checkLiveWorker({ name: 'fleet-backend-3229' }, { read: liveList('fleet-ios-1'), selfPid: 1 })).toEqual({ state: 'none' })
    })

    it('never counts the orchestrator itself', () => {
      expect(checkLiveWorker({ name: 'fleet-backend-3229' }, { read: liveList('fleet-backend-3229'), selfPid: 11 }))
        .toEqual({ state: 'live', pids: [12] })
    })

    it('finds a worker by the worktree it runs in, whatever name it was launched under', () => {
      // A worker dispatched by hand on the fleet's branch: the fleet asks about
      // `fleet-backend-3229`, the worker is `--name k3229x`, in that worktree.
      const procs = (): ProcFacts[] => [{ ...ps(21, 'claude', '--print', '--name', 'k3229x'), cwd: '/work/wt-3229/apps/worker' }]
      expect(checkLiveWorker({ name: 'fleet-backend-3229', worktree: '/work/wt-3229' }, { read: procs, selfPid: 1 }))
        .toEqual({ state: 'live', pids: [21] })
      expect(checkLiveWorker({ name: 'fleet-backend-3229', worktree: '/work/wt-3229-other' }, { read: procs, selfPid: 1 }))
        .toEqual({ state: 'none' })
    })

    it('a process in the worktree that is not a worker (a leftover dev server) does not hold the teardown', () => {
      const procs = (): ProcFacts[] => [{ ...ps(22, 'bun', '--watch', 'src/server/index.ts'), cwd: '/work/wt-3229' }]
      expect(checkLiveWorker({ name: 'fleet-backend-3229', worktree: '/work/wt-3229' }, { read: procs, selfPid: 1 }))
        .toEqual({ state: 'none' })
    })

    it('a zombie worker is not running', () => {
      const procs = (): ProcFacts[] => [{ ...ps(23, 'claude', '--name', 'fleet-backend-3229'), cwd: '/work/wt-3229', state: 'Z' }]
      expect(checkLiveWorker({ name: 'fleet-backend-3229', worktree: '/work/wt-3229' }, { read: procs, selfPid: 1 }))
        .toEqual({ state: 'none' })
    })

    it('says UNKNOWN — never none — when the process table cannot be read', () => {
      const r = checkLiveWorker({ name: 'fleet-backend-3229' }, { read: () => { throw new Error('EACCES: /proc') } })
      expect(r.state).toBe('unknown')
      expect(teardownRefusal({ name: 'fleet-backend-3229' }, { read: () => { throw new Error('EACCES: /proc') } })).toMatch(/cannot tell/)
    })
  })

  describe('against the real process table', () => {
    let child: ChildProcess | undefined
    afterEach(() => { child?.kill('SIGKILL'); child = undefined })

    function spawnWorker(name: string): ChildProcess {
      // Same argv shape the launcher gives a worker: the name follows `--name`.
      child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', '--print', '--name', name], { stdio: 'ignore' })
      return child
    }

    it('finds a live process by its --name, and stops finding it once it has exited', async () => {
      const name = `fleet-test-${process.pid}-${Date.now()}`
      const c = spawnWorker(name)
      expect(c.pid).toBeDefined()
      expect(readProcesses().some((p) => p.pid === c.pid)).toBe(true)
      expect(checkLiveWorker({ name })).toEqual({ state: 'live', pids: [c.pid] })

      const exited = new Promise((r) => c.once('exit', r))
      c.kill('SIGKILL')
      await exited
      expect(checkLiveWorker({ name })).toEqual({ state: 'none' })
    })

    it('resolveWedgeForDispatch refuses a wedge whose worker is running', async () => {
      const f = makeFixture()
      execSync(`git checkout -q -b salvage/${f.branch}-1790000000000`, { cwd: f.worktree })
      stageIgnoredArtifact(f.worktree)
      execSync('git commit -q -m salvage', { cwd: f.worktree })
      spawnWorker(f.branch)

      const r = await resolveWedgeForDispatch(f.mainRepo, f.branch)
      expect(r.kind).toBe('blocked')
      expect(r.kind === 'blocked' && r.reason).toMatch(/still running/)
      expect(existsSync(f.worktree)).toBe(true)
    })
  })

  describe('settle', () => {
    it('leaves a running worker\'s dirty worktree exactly as it was: no salvage branch, no delete, no session stop, no kill', async () => {
      const f = makeFixture()
      // The mutation run: a guard removed on purpose, uncommitted.
      writeFileSync(join(f.worktree, 'file.txt'), 'hello\n// guard removed on purpose\n')
      const log = vi.fn()

      await settle(
        { name: 'fleet-backend-3229', itemId: '3229', outcome: 'UNVERIFIED' as never, worktree: f.worktree, branch: f.branch },
        log,
        { liveWorker: { read: liveList('fleet-backend-3229'), selfPid: 1 } },
      )

      expect(existsSync(f.worktree)).toBe(true)
      expect(execSync('git status --porcelain', { cwd: f.worktree }).toString()).toContain('file.txt')
      expect(execSync('git rev-parse --abbrev-ref HEAD', { cwd: f.worktree }).toString().trim()).toBe(f.branch)
      expect(execSync('git branch --list "salvage/*"', { cwd: f.mainRepo }).toString().trim()).toBe('')
      expect(execSync('git ls-remote --heads origin "salvage/*"', { cwd: f.mainRepo }).toString().trim()).toBe('')
      expect(mockExecFile).not.toHaveBeenCalled() // no tmux kill-session, no pkill, no gh
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/NOT tearing down.*still running \(pid 11, 12\)/))
    })

    it('leaves the worktree alone when a worker under ANOTHER name is running in it', async () => {
      const f = makeFixture()
      writeFileSync(join(f.worktree, 'file.txt'), 'a hand-dispatched worker is mid-edit\n')
      const log = vi.fn()
      const procs = (): ProcFacts[] => [{ ...ps(31, 'claude', '--print', '--name', 'k3229x'), cwd: f.worktree }]

      await settle(
        { name: 'fleet-backend-3229', itemId: '3229', outcome: 'FAILED', worktree: f.worktree, branch: f.branch },
        log,
        { liveWorker: { read: procs, selfPid: 1 } },
      )

      expect(existsSync(f.worktree)).toBe(true)
      expect(execSync('git status --porcelain', { cwd: f.worktree }).toString()).toContain('file.txt')
      expect(execSync('git branch --list "salvage/*"', { cwd: f.mainRepo }).toString().trim()).toBe('')
      expect(mockExecFile).not.toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/NOT tearing down.*still running \(pid 31\)/))
    })

    it('leaves the worktree alone when it cannot tell whether the worker is running', async () => {
      const f = makeFixture()
      writeFileSync(join(f.worktree, 'file.txt'), 'edited\n')
      const log = vi.fn()

      await settle(
        { name: 'fleet-backend-3229', itemId: '3229', outcome: 'FAILED', worktree: f.worktree, branch: f.branch },
        log,
        { liveWorker: { read: () => { throw new Error('EACCES') }, selfPid: 1 } },
      )

      expect(existsSync(f.worktree)).toBe(true)
      expect(execSync('git branch --list "salvage/*"', { cwd: f.mainRepo }).toString().trim()).toBe('')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('cannot tell whether a worker'))
    })

    it('still states the human act for the outcome while it leaves the worktree alone', async () => {
      const f = makeFixture()
      await settle(
        { name: 'fleet-backend-3229', itemId: '3229', outcome: 'SUCCESS', worktree: f.worktree, branch: f.branch, humanAct: 'review PR 3248' },
        () => {},
        { liveWorker: { read: liveList('fleet-backend-3229'), selfPid: 1 } },
      )
      expect(existsSync(f.worktree)).toBe(true)
      const ghCalls = mockExecFile.mock.calls.filter((c) => c[0] === 'gh').map((c) => c[1] as string[])
      expect(ghCalls.some((a) => a.includes('--add-label') && a.includes('needs-human'))).toBe(true)
      expect(mockExecFile.mock.calls.some((c) => c[0] === 'tmux' || c[0] === 'pkill')).toBe(false)
    })

    // The other half of the contract: the guard must not make salvage do LESS
    // when a worker really has died. Same dirty worktree, no process.
    it('still salvages and destroys when the worker has really died (guard does not weaken salvage)', async () => {
      const f = makeFixture()
      writeFileSync(join(f.worktree, 'uncommitted.txt'), 'real work from a worker killed at rc=124\n')
      const log = vi.fn()

      await settle(
        { name: 'fleet-backend-3229', itemId: '3229', outcome: 'TIMEOUT', worktree: f.worktree, branch: f.branch },
        log,
        { liveWorker: { read: liveList('fleet-ios-1'), selfPid: 1 } },
      )

      expect(existsSync(f.worktree)).toBe(false)
      expect(execSync('git ls-remote --heads origin "salvage/*"', { cwd: f.mainRepo }).toString()).toContain('salvage/work-1-')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('salvaged uncommitted work'))
    })
  })

  // The leftovers sweep (#3256) and this guard both decide whether a worktree
  // may be touched. They must give ONE answer to "is a worker running in it":
  // the guard refuses exactly when the sweep treats the worktree as live and
  // leaves its leaderless processes alone, in every case below.
  describe('the teardown guard and the leftovers sweep agree on "is this worktree live"', () => {
    const W = '/work/llamenos-fleet-backend-3229'
    // A leaderless process in W: what a worker's `bun run dev:server &` looks
    // like once the shell call that started it has returned (its own session).
    const server: ProcFacts = { pid: 50, ppid: 1, sid: 49, startTicks: 300, state: 'S', cwd: W, cmdline: 'bun --watch src/server/index.ts' }
    const worker = (over: Partial<ProcFacts> = {}): ProcFacts =>
      ({ pid: 60, ppid: 1, sid: 60, startTicks: 100, state: 'S', cwd: W, cmdline: 'claude --print --name k3229x', ...over })
    const cases: Array<[string, ProcFacts[], boolean]> = [
      ['a worker runs in it', [worker(), server], true],
      ['a worker under the fleet name runs in a subdirectory', [worker({ cwd: `${W}/apps/worker`, cmdline: 'timeout 3600s claude --name fleet-backend-3229' }), server], true],
      ['only a leftover server is left', [server], false],
      ['the worker is a zombie', [worker({ state: 'Z' }), server], false],
      ['the worker runs in a sibling whose name shares a prefix', [worker({ cwd: `${W}0` }), server], false],
      ['the worker runs in the directory that holds the worktree', [worker({ cwd: '/work' }), server], false],
      ['only the tmux server sits in it', [{ pid: 70, ppid: 1, sid: 70, startTicks: 1, state: 'S', cwd: W, cmdline: 'tmux: server' }, server], false],
    ]
    for (const [label, procs, live] of cases) {
      it(`${label} → ${live ? 'live: guard refuses, sweep reaps nothing' : 'not live: guard allows, sweep reaps the leftover'}`, () => {
        const refusal = teardownRefusal({ worktree: W }, { read: () => procs, selfPid: 1 })
        expect(refusal !== undefined).toBe(live)
        expect(liveWorktrees(procs, [W], 1).has(W)).toBe(live)
        expect(findOrphans(procs, [W], new Set(), 1).map((o) => o.proc.pid)).toEqual(live ? [] : [50])
      })
    }
  })

  describe('a salvage branch says what it cannot know', () => {
    it('salvageCommitMessage carries an UNVERIFIED trust trailer and the cause', () => {
      const msg = salvageCommitMessage('fleet/backend/3229', 'because')
      expect(msg.split('\n')[0]).toBe('salvage: uncommitted work from fleet/backend/3229')
      expect(msg).toContain(SALVAGE_TRUST_TRAILER)
      expect(msg).toContain('mutation run')
      expect(msg).toContain('Salvage-Cause: because')
    })

    it('the commit on a real salvage branch carries it', async () => {
      const f = makeFixture()
      writeFileSync(join(f.worktree, 'uncommitted.txt'), 'x\n')
      const r = await salvageUncommittedWork(f.worktree, f.branch)
      expect(r.salvaged).toBe(true)
      const body = execSync(`git log -1 --format=%B ${r.branch}`, { cwd: f.worktree }).toString()
      expect(body).toContain('Salvage-Trust: UNVERIFIED')
      expect(body).toContain('Salvage-Cause:')
    })
  })
})

// Issue #3540: a fleet branch left behind by a PR that merged by SQUASH.
describe('resolveLeftoverBranchForDispatch (issue #3540)', () => {
  const BRANCH = 'fleet/infra/1770'
  const sh = (cwd: string, cmd: string): string => execSync(`git ${cmd}`, { cwd }).toString().trim()

  /** The fleet branch with two commits, then main taking the SAME content as
   *  ONE new commit — what a squash merge leaves: the branch's commits are not
   *  ancestors of main and no patch-id matches. */
  function squashMergedLeftover(f: Fixture): string {
    sh(f.mainRepo, `checkout -q -b ${BRANCH} main`)
    writeFileSync(join(f.mainRepo, 'a.ts'), 'a1\n')
    sh(f.mainRepo, 'add a.ts'); sh(f.mainRepo, 'commit -q -m "wip 1"')
    writeFileSync(join(f.mainRepo, 'a.ts'), 'a2\n')
    writeFileSync(join(f.mainRepo, 'b.ts'), 'b\n')
    sh(f.mainRepo, 'add .'); sh(f.mainRepo, 'commit -q -m "wip 2"')
    const tip = sh(f.mainRepo, 'rev-parse HEAD')
    sh(f.mainRepo, 'checkout -q main')
    writeFileSync(join(f.mainRepo, 'a.ts'), 'a2\n')
    writeFileSync(join(f.mainRepo, 'b.ts'), 'b\n')
    sh(f.mainRepo, 'add .'); sh(f.mainRepo, 'commit -q -m "feat: the squash (#1)"')
    sh(f.mainRepo, 'push -q origin main')
    return tip
  }

  it('moves a squash-merged leftover aside, deleting nothing, and frees the name', async () => {
    const f = makeFixture()
    const tip = squashMergedLeftover(f)
    // The guard's own premise, so this test would fail if the case were not the motivating one:
    // the commit graph says "unmerged" (2 commits ahead, tip not an ancestor of main).
    expect(sh(f.mainRepo, `rev-list --count origin/main..${BRANCH}`)).toBe('2')
    expect(() => sh(f.mainRepo, `merge-base --is-ancestor ${BRANCH} origin/main`)).toThrow()

    const result = await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)
    expect(result).toEqual({ kind: 'moved-aside', branch: BRANCH, sha: tip, keepBranch: `keep/${BRANCH}-${tip.slice(0, 9)}`, commits: 2 })
    // The name is free, so the launcher's "branch already exists" guard cannot fire...
    expect(sh(f.mainRepo, `branch --list ${BRANCH}`)).toBe('')
    // ...and every commit is still on a ref.
    expect(sh(f.mainRepo, `rev-parse refs/heads/keep/${BRANCH}-${tip.slice(0, 9)}`)).toBe(tip)
  })

  it('refuses a branch with genuinely unmerged content, and leaves the ref exactly where it was', async () => {
    const f = makeFixture()
    sh(f.mainRepo, `checkout -q -b ${BRANCH} main`)
    writeFileSync(join(f.mainRepo, 'unmerged.ts'), 'only here\n')
    sh(f.mainRepo, 'add .'); sh(f.mainRepo, 'commit -q -m "real work"')
    const tip = sh(f.mainRepo, 'rev-parse HEAD')
    sh(f.mainRepo, 'checkout -q main')

    const result = await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)
    expect(result.kind).toBe('blocked')
    if (result.kind !== 'blocked') throw new Error('unreachable')
    expect(result.branch).toBe(BRANCH)
    expect(result.reason).toContain('1 commit(s) not in origin/main')
    expect(result.reason).toContain('unmerged.ts')
    expect(sh(f.mainRepo, `rev-parse refs/heads/${BRANCH}`)).toBe(tip)
    expect(sh(f.mainRepo, 'branch --list "keep/*"')).toBe('')
  })

  it('refuses a branch where most files landed but one did not', async () => {
    const f = makeFixture()
    squashMergedLeftover(f)
    sh(f.mainRepo, `checkout -q ${BRANCH}`)
    writeFileSync(join(f.mainRepo, 'late.ts'), 'added after the squash\n')
    sh(f.mainRepo, 'add .'); sh(f.mainRepo, 'commit -q -m "late"')
    sh(f.mainRepo, 'checkout -q main')
    const result = await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)
    expect(result.kind).toBe('blocked')
    expect(sh(f.mainRepo, `branch --list ${BRANCH}`)).toContain(BRANCH)
  })

  it('refuses, never guesses, when the comparison cannot be made', async () => {
    const f = makeFixture()
    squashMergedLeftover(f)
    sh(f.mainRepo, 'update-ref -d refs/remotes/origin/main')
    const result = await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)
    expect(result.kind).toBe('blocked')
    expect(sh(f.mainRepo, `branch --list ${BRANCH}`)).toContain(BRANCH)
  })

  it('refuses rather than overwrite a keep branch that already exists', async () => {
    const f = makeFixture()
    const tip = squashMergedLeftover(f)
    sh(f.mainRepo, `branch keep/${BRANCH}-${tip.slice(0, 9)} main`)
    const result = await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)
    expect(result.kind).toBe('blocked')
    expect(sh(f.mainRepo, `rev-parse refs/heads/${BRANCH}`)).toBe(tip)
    expect(sh(f.mainRepo, `rev-parse refs/heads/keep/${BRANCH}-${tip.slice(0, 9)}`)).toBe(sh(f.mainRepo, 'rev-parse main'))
  })

  it('leaves alone a branch with no local ref, no commits of its own, or a worktree on it', async () => {
    const f = makeFixture()
    expect(await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)).toEqual({ kind: 'none' })
    sh(f.mainRepo, `branch ${BRANCH} main`)
    expect(await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)).toEqual({ kind: 'none' })
    sh(f.mainRepo, `branch -D ${BRANCH}`)

    // A worktree on a spent branch is the launcher's to reuse or reap, not ours to pull the ref out from under.
    squashMergedLeftover(f)
    sh(f.mainRepo, `worktree add -q ${join(tmp('llamenos-fleet-wt-leftover-'), 'wt')} ${BRANCH}`)
    expect(await resolveLeftoverBranchForDispatch(f.mainRepo, BRANCH)).toEqual({ kind: 'none' })
    expect(sh(f.mainRepo, `branch --list ${BRANCH}`)).toContain(BRANCH)
  })
})
