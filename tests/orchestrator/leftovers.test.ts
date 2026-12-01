import { afterEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyStack,
  findOrphans,
  groupStacks,
  isFleetWorktree,
  isInfrastructure,
  isWorkerProcess,
  liveWorktrees,
  occupiedWorktrees,
  parseStat,
  parseWorktreeList,
  processesOfWorktree,
  reapWorktree,
  readProcesses,
  selfAndAncestors,
  sessionHasLeader,
  sweepLeftovers,
  type ProcFacts,
  type StackContainer,
  type StackProbes,
} from '../../orchestrator/src/leftovers.js'

// Issue #3256: what a killed worker leaves running. The pure classification is
// tested with constructed facts; the end-to-end cases start REAL process trees
// (a session leader that is killed, a watcher it left behind) in a scratch
// directory named like a fleet worktree and prove the sweep ends exactly those.

// Every constructed path sits under one neutral root: the classifier cares
// about the SHAPE (a fleet/ branch, a llamenos-fleet- directory, a path inside
// one), never whose home directory holds it.
const ROOT = '/work'
const WT = `${ROOT}/llamenos-fleet-backend-1`
const PRIMARY = `${ROOT}/llamenos`

function proc(over: Partial<ProcFacts> & { pid: number }): ProcFacts {
  return { ppid: 1, sid: over.pid, startTicks: 100, state: 'S', cwd: undefined, cmdline: 'x', ...over }
}

describe('parseStat', () => {
  it('reads state, ppid, session and starttime past a command name holding spaces and parens', () => {
    const stat = '4242 (bun --watch (x)) S 1 4242 4242 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 987654 1 2 3'
    expect(parseStat(stat)).toEqual({ state: 'S', ppid: 1, sid: 4242, startTicks: 987654 })
  })
  it('refuses a line it cannot read', () => {
    expect(parseStat('garbage')).toBeUndefined()
  })
})

describe('parseWorktreeList / isFleetWorktree', () => {
  const porcelain = [
    `worktree ${PRIMARY}\nHEAD aaa\nbranch refs/heads/main`,
    `worktree ${ROOT}/llamenos-k3232c\nHEAD bbb\nbranch refs/heads/fleet/infra/3232`,
    `worktree ${ROOT}/llamenos-fleet-runtime-fleet-backend-3256\nHEAD ccc\nbranch refs/heads/other`,
    `worktree ${ROOT}/llamenos-scratch\nHEAD ddd\nbranch refs/heads/feature/x`,
  ].join('\n\n')
  it('treats a fleet/ branch or a llamenos-fleet- directory as a fleet worktree, nothing else', () => {
    const fleet = parseWorktreeList(porcelain).filter(isFleetWorktree).map((w) => w.path)
    expect(fleet).toEqual([`${ROOT}/llamenos-k3232c`, `${ROOT}/llamenos-fleet-runtime-fleet-backend-3256`])
  })
})

describe('sessionHasLeader', () => {
  const leader = proc({ pid: 500, startTicks: 10 })
  const child = proc({ pid: 600, sid: 500, startTicks: 20 })
  it('is true while the session leader lives', () => {
    expect(sessionHasLeader(child, new Map([[500, leader], [600, child]]))).toBe(true)
  })
  it('is false once the leader is gone', () => {
    expect(sessionHasLeader(child, new Map([[600, child]]))).toBe(false)
  })
  it('is false for a zombie leader (a killed worker the launcher has not reaped)', () => {
    expect(sessionHasLeader(child, new Map([[500, { ...leader, state: 'Z' }], [600, child]]))).toBe(false)
  })
  it('is false when the leader pid was reused by a process younger than the child', () => {
    expect(sessionHasLeader(child, new Map([[500, { ...leader, startTicks: 999 }], [600, child]]))).toBe(false)
  })
})

describe('findOrphans', () => {
  const live = proc({ pid: 10, cwd: WT, cmdline: 'timeout 5400s claude' })
  const liveChild = proc({ pid: 11, sid: 10, startTicks: 200, cwd: WT, cmdline: 'bun --watch src/server/index.ts' })
  const orphan = proc({ pid: 21, sid: 20, startTicks: 200, cwd: `${WT}/apps/worker`, cmdline: 'bun --watch src/server/index.ts' })
  const elsewhere = proc({ pid: 31, sid: 30, cwd: PRIMARY, cmdline: 'bun --watch src/server/index.ts' })

  it('flags only a fleet-worktree process whose session has no leader', () => {
    const procs = [live, liveChild, orphan, elsewhere]
    const found = findOrphans(procs, [WT], new Set())
    expect(found.map((o) => o.proc.pid)).toEqual([21])
  })
  it('never flags the caller or its ancestry', () => {
    expect(findOrphans([orphan], [WT], new Set([21]))).toEqual([])
  })
  it('never flags infrastructure whose cwd happens to be a worktree', () => {
    const tmux = proc({ pid: 40, sid: 39, cwd: WT, cmdline: 'tmux: server' })
    expect(isInfrastructure(tmux)).toBe(true)
    expect(findOrphans([tmux], [WT], new Set())).toEqual([])
  })
  // #3250 composed with #3256: a running worker's tool calls get sessions of
  // their own, so its background server is leaderless while it is in use.
  it('never flags a leaderless process while a worker is running in the same worktree', () => {
    const worker = proc({ pid: 50, cwd: WT, cmdline: 'timeout 3600s claude --print --name k3256x' })
    expect(findOrphans([worker, orphan], [WT], new Set())).toEqual([])
    expect(liveWorktrees([worker, orphan], [WT])).toEqual(new Set([WT]))
  })
  it('a worker in ANOTHER worktree, or a zombie worker, does not protect this one', () => {
    const elsewhereWorker = proc({ pid: 51, cwd: PRIMARY, cmdline: 'claude --name k1' })
    const zombieWorker = proc({ pid: 52, cwd: WT, state: 'Z', cmdline: 'claude --name k2' })
    expect(findOrphans([elsewhereWorker, zombieWorker, orphan], [WT], new Set()).map((o) => o.proc.pid)).toEqual([21])
  })
  it('reports a worktree occupied while a non-orphan stays in it', () => {
    const procs = [live, orphan]
    expect(occupiedWorktrees(procs, [WT], new Set([21]))).toEqual(new Set([WT]))
    expect(occupiedWorktrees([orphan], [WT], new Set([21]))).toEqual(new Set())
  })
})

describe('isWorkerProcess', () => {
  it('matches --name / --title in both spellings, by exact value only', () => {
    expect(isWorkerProcess(['claude', '--name', 'k1'], 'k1')).toBe(true)
    expect(isWorkerProcess(['opencode', 'run', '--title=k1'], 'k1')).toBe(true)
    expect(isWorkerProcess(['claude', '--name', 'k10'], 'k1')).toBe(false)
    expect(isWorkerProcess(['claude', '--name='], '')).toBe(false)
  })
})

describe('processesOfWorktree', () => {
  it('matches by cwd, by an argv path, and by descent — not by an unrelated process', () => {
    const procs = [
      proc({ pid: 2, cwd: WT, cmdline: 'bun --watch src/server/index.ts' }),
      proc({ pid: 3, cwd: '/elsewhere', cmdline: `bun ${WT}/scripts/x.ts` }),
      proc({ pid: 4, ppid: 2, cwd: '/tmp', cmdline: 'sleep 9' }),
      proc({ pid: 5, cwd: PRIMARY, cmdline: 'bun --watch src/server/index.ts' }),
      proc({ pid: 6, cwd: `${WT}-other`, cmdline: 'sleep 1' }),
      // The directory that HOLDS the worktree is not inside it: a shell there
      // (or the primary checkout's parent) belongs to nobody's worktree.
      proc({ pid: 9, cwd: ROOT, cmdline: 'bash' }),
    ]
    expect(processesOfWorktree(procs, WT, new Set()).map((p) => p.pid).sort()).toEqual([2, 3, 4])
  })
  it('spares the tmux server (and the other workers it hosts) even when it was started inside the worktree', () => {
    const procs = [proc({ pid: 7, cwd: WT, cmdline: 'tmux: server' }), proc({ pid: 8, ppid: 7, cwd: '/x', cmdline: 'bash' })]
    expect(processesOfWorktree(procs, WT, new Set())).toEqual([])
  })
})

describe('classifyStack', () => {
  const now = new Date('2026-12-01T12:00:00Z')
  const old = new Date('2026-12-01T09:00:00Z')
  const fleet = [{ path: WT, branch: 'fleet/backend/1' }]
  const probes = (state: 'present' | 'absent' | 'unknown' = 'present', registered = false): StackProbes => ({
    pathState: () => state,
    registered: () => registered,
  })
  const c = (workingDir: string, createdAt = old): StackContainer => ({ project: 'p', workingDir, createdAt })
  const grace = 20 * 60_000

  it('removes a stack whose fleet worktree has nobody in it', () => {
    const v = classifyStack('p', [c(`${WT}/deploy/docker`)], fleet, new Set(), probes(), now, grace)
    expect(v.action).toBe('remove')
  })
  it('keeps it while the worker (any live process) is in the worktree', () => {
    const v = classifyStack('p', [c(`${WT}/deploy/docker`)], fleet, new Set([WT]), probes(), now, grace)
    expect(v.action).toBe('keep')
  })
  it('keeps a stack inside the grace period', () => {
    const fresh = new Date('2026-12-01T11:55:00Z')
    expect(classifyStack('p', [c(`${WT}/deploy/docker`, fresh)], fleet, new Set(), probes(), now, grace).action).toBe('keep')
  })
  it('NEVER removes the shared dev stack, even from an empty fleet worktree', () => {
    const v = classifyStack('llamenos-dev', [{ ...c(`${WT}/deploy/docker`), project: 'llamenos-dev' }], fleet, new Set(), probes(), now, grace)
    expect(v.action).toBe('keep')
  })
  it('keeps a stack started from the primary checkout', () => {
    expect(classifyStack('p', [c(`${PRIMARY}/deploy/docker`)], fleet, new Set(), probes(), now, grace).action).toBe('keep')
  })
  it('keeps a stack whose containers disagree about where they came from', () => {
    expect(classifyStack('p', [c(`${WT}/a`), c(`${PRIMARY}/b`)], fleet, new Set(), probes(), now, grace).action).toBe('keep')
  })
  it('removes a stack of a fleet worktree that is provably deleted', () => {
    const dir = `${ROOT}/llamenos-fleet-gone/deploy/docker`
    expect(classifyStack('p', [c(dir)], fleet, new Set(), { pathState: (p) => (p.endsWith('llamenos-fleet-gone') ? 'absent' : 'present'), registered: () => false }, now, grace).action).toBe('remove')
  })
  it('keeps it when the directory cannot be stat-ed, or its parent is missing too (unmounted volume)', () => {
    const dir = `${ROOT}/llamenos-fleet-gone/deploy/docker`
    expect(classifyStack('p', [c(dir)], fleet, new Set(), probes('unknown'), now, grace).action).toBe('keep')
    expect(classifyStack('p', [c(dir)], fleet, new Set(), probes('absent'), now, grace).action).toBe('keep')
  })
  it('groups containers by project', () => {
    expect([...groupStacks([c('a'), { ...c('b'), project: 'q' }, c('c')]).keys()]).toEqual(['p', 'q'])
  })
})

// ── Real processes ───────────────────────────────────────────────────────────

const scratch: string[] = []
const spawned: ChildProcess[] = []

afterEach(() => {
  for (const c of spawned.splice(0)) {
    try {
      if (c.pid !== undefined) process.kill(-c.pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true })
})

function fleetDir(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'leftovers-')))
  scratch.push(parent)
  const dir = join(parent, 'llamenos-fleet-test-1')
  mkdirSync(dir)
  return dir
}

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 50))
  }
}

/**
 * A stand-in for a worker: a session leader that starts a background watcher in
 * `cwd` (as `bun run dev:server &` does) and then waits. Resolves with the
 * leader's pid and the watcher's pid.
 */
async function startWorker(cwd: string): Promise<{ leader: ChildProcess; watcher: number }> {
  // `detached` makes node call setsid(2) on the child, so bash IS the session
  // leader — what `setsid timeout claude ...` makes of a real worker.
  const leader = spawn('bash', ['-c', 'sleep 600 & echo $! ; wait'], { cwd, stdio: ['ignore', 'pipe', 'ignore'], detached: true })
  spawned.push(leader)
  const watcher = await new Promise<number>((resolve) => {
    leader.stdout?.once('data', (b: Buffer) => resolve(Number(b.toString().trim())))
  })
  return { leader, watcher }
}

const isAlive = (pid: number): boolean => spawnSync('kill', ['-0', String(pid)]).status === 0

describe('sweepLeftovers against real processes', () => {
  it('leaves a live worker alone, then reaps what its death orphaned', async () => {
    const dir = fleetDir()
    const { leader, watcher } = await startWorker(dir)
    const procs = (): ProcFacts[] => readProcesses()
    const own = (): Set<number> => selfAndAncestors(procs())

    // Alive: the session has a leader, so nothing in it is an orphan.
    expect(findOrphans(procs(), [dir], own()).map((o) => o.proc.pid)).toEqual([])

    // The worker is killed on wall clock: the leader dies, the watcher lives on.
    process.kill(leader.pid as number, 'SIGKILL')
    await waitFor(() => !isAlive(leader.pid as number) || procs().find((p) => p.pid === leader.pid)?.state === 'Z')
    expect(isAlive(watcher)).toBe(true)

    const orphans = findOrphans(procs(), [dir], own())
    expect(orphans.map((o) => o.proc.pid)).toContain(watcher)

    // The settle path: everything in the worktree goes, whatever its session.
    await reapWorktree(dir, { docker: false, graceMs: 2000 })
    await waitFor(() => !isAlive(watcher))
    expect(procs().filter((p) => p.cwd === dir)).toEqual([])
  }, 30_000)

  it('reapWorktree ends a watcher whose argv names no path, and spares one in another worktree', async () => {
    const dir = fleetDir()
    const other = fleetDir()
    const mine = await startWorker(dir)
    const theirs = await startWorker(other)

    await reapWorktree(dir, { docker: false, graceMs: 2000 })
    await waitFor(() => !isAlive(mine.watcher))
    expect(isAlive(theirs.watcher)).toBe(true)
  }, 30_000)

  it('spares a RUNNING worker\'s leaderless background server, then reaps it once the worker is gone', async () => {
    // The shape a live agent leaves: the worker process (named, in the
    // worktree) and a server started by a shell call that has since returned,
    // so the server's own session has no leader.
    const dir = fleetDir()
    const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', '--print', '--name', `k-sweep-${process.pid}`], {
      cwd: dir, stdio: 'ignore', detached: true,
    })
    spawned.push(worker)
    const call = spawn('bash', ['-c', 'sleep 600 & echo $!'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    const server = await new Promise<number>((resolve) => call.stdout?.once('data', (b: Buffer) => resolve(Number(b.toString().trim()))))
    await waitFor(() => !isAlive(call.pid as number) || readProcesses().find((p) => p.pid === call.pid)?.state === 'Z')
    await waitFor(() => readProcesses().some((p) => p.pid === worker.pid && p.cmdline.includes('--name')))
    const procs = (): ProcFacts[] => readProcesses()
    const own = (): Set<number> => selfAndAncestors(procs())

    try {
      const leader = procs().find((p) => p.pid === server)
      expect(leader !== undefined && !sessionHasLeader(leader, new Map(procs().map((p) => [p.pid, p])))).toBe(true)
      expect(findOrphans(procs(), [dir], own())).toEqual([])

      process.kill(worker.pid as number, 'SIGKILL')
      await waitFor(() => !isAlive(worker.pid as number) || procs().find((p) => p.pid === worker.pid)?.state === 'Z')
      expect(findOrphans(procs(), [dir], own()).map((o) => o.proc.pid)).toContain(server)
    } finally {
      try {
        process.kill(server, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
  }, 30_000)

  it('sweepLeftovers touches nothing when the process table cannot be read', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'leftovers-noproc-')))
    scratch.push(parent)
    const repo = join(parent, 'repo')
    mkdirSync(repo)
    const git = (...a: string[]): void => {
      const r = spawnSync('git', a, { cwd: repo, encoding: 'utf8' })
      expect(r.status, r.stderr).toBe(0)
    }
    git('init', '-q', '-b', 'main')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
    // docker left ON: an unreadable table must stop the stack pass too, not only the process pass.
    const notes = await sweepLeftovers(repo, { procRoot: join(parent, 'no-such-proc') })
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/process table unreadable .* swept nothing/)
  })

  it('sweepLeftovers --dry-run reports an orphan and kills nothing', async () => {
    // A real git worktree on a fleet/ branch, so the sweep's own discovery is exercised.
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'leftovers-git-')))
    scratch.push(parent)
    const repo = join(parent, 'repo')
    const wt = join(parent, 'llamenos-fleet-sweep-1')
    const git = (...a: string[]): void => {
      const r = spawnSync('git', a, { cwd: repo, encoding: 'utf8' })
      expect(r.status, r.stderr).toBe(0)
    }
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
    git('worktree', 'add', '-q', '-b', 'fleet/backend/1', wt)

    const { leader, watcher } = await startWorker(wt)
    process.kill(leader.pid as number, 'SIGKILL')
    await waitFor(() => !isAlive(leader.pid as number) || readProcesses().find((p) => p.pid === leader.pid)?.state === 'Z')

    const dry = await sweepLeftovers(repo, { dryRun: true, docker: false })
    expect(dry.join('\n')).toContain(`${watcher} (`)
    expect(isAlive(watcher)).toBe(true)

    const real = await sweepLeftovers(repo, { docker: false, terminator: undefined })
    expect(real.join('\n')).toContain('reaped 1 orphaned process')
    await waitFor(() => !isAlive(watcher))
  }, 40_000)
})
