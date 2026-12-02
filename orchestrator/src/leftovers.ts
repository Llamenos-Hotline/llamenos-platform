import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve as resolvePath, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Issue #3256 — what a worker leaves behind when it dies.
 *
 * A worker starts things the fleet never sees: `bun run dev:server &`, a test
 * runner, a file watcher, a compose stack. When the worker is killed on wall
 * clock (`timeout` → rc=124), none of them is a child of anything that is still
 * alive; they are reparented to the user's systemd and keep their port, their
 * memory, their file watcher and their database pool until somebody notices.
 * `settle()` used to look for them with `pkill -f <worktree path>`, which matches
 * a process's ARGV — and `bun --watch src/server/index.ts` carries a relative
 * path, so the very process this was meant to catch never matched.
 *
 * Two facts identify what belongs to a worker without trusting a name:
 *
 *   1. A process's working directory. A worker runs in its worktree and so does
 *      everything it starts; it survives reparenting and a volta shim in front of
 *      `bun` (the shim execs the real binary, which inherits the cwd).
 *   2. A process's session. The launcher runs the worker under `setsid`, so the
 *      worker and all it starts share one session id, and that id is the pid of
 *      the session leader. When the leader is gone the session has no owner left.
 *
 * Teardown at settle uses (1): the worker is finished, so everything in its
 * worktree goes. The sweep uses (1) AND (2): a process in a fleet worktree whose
 * session leader no longer exists is an orphan — unless a worker is still running
 * in that worktree (`liveWorkerPids`, the same answer settle() refuses on, #3250):
 * a live worker's tool calls run in sessions of their own, so its background dev
 * server can be leaderless while it is very much in use. The sweep is the safety
 * net for a pass that never reached `settle()`.
 *
 * Compose stacks are proven the same way scripts/worktree-db.ts proves a database
 * abandoned: from provenance Docker recorded at `up` time (the compose project's
 * working directory label), never from a name pattern. Anything that cannot be
 * proven is left alone.
 */

// ── Paths ────────────────────────────────────────────────────────────────────

/** The shared dev stack (deploy/docker/docker-compose.dev.yml `name:`). It holds
 *  every worktree's own database; its compose files are usually reached through
 *  SOME worktree, so the working-directory label alone would let a sweep drop it. */
export const PROTECTED_COMPOSE_PROJECTS: ReadonlySet<string> = new Set(['llamenos-dev'])

/** Directory-name prefix of a dispatched worker's worktree (same rule as scripts/worktree-db.ts). */
export const FLEET_DIR_PREFIX = 'llamenos-fleet-'
export const FLEET_BRANCH_PREFIX = 'fleet/'

function realOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolvePath(path)
  }
}

/** True when `path` is `dir` or lies beneath it. Compares whole path segments. */
export function isInside(path: string, dir: string): boolean {
  const a = path.endsWith(sep) ? path.slice(0, -1) : path
  const b = dir.endsWith(sep) ? dir.slice(0, -1) : dir
  return a === b || a.startsWith(`${b}${sep}`)
}

export interface WorktreeEntry {
  path: string
  branch: string | undefined
}

/** `git worktree list --porcelain`, one entry per worktree, paths as git prints them. */
export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  for (const block of porcelain.split(/\n\s*\n/)) {
    let path: string | undefined
    let branch: string | undefined
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length)
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
    }
    if (path !== undefined) entries.push({ path, branch })
  }
  return entries
}

/** A dispatched worker's worktree: branch `fleet/...` or directory `llamenos-fleet-...`. */
export function isFleetWorktree(entry: WorktreeEntry): boolean {
  return (entry.branch ?? '').startsWith(FLEET_BRANCH_PREFIX) || basename(entry.path).startsWith(FLEET_DIR_PREFIX)
}

// ── Processes ────────────────────────────────────────────────────────────────

export interface ProcFacts {
  pid: number
  ppid: number
  /** Session id: the pid of the session leader. */
  sid: number
  /** `starttime` from /proc/<pid>/stat, in clock ticks since boot. */
  startTicks: number
  /** `Z` = zombie, etc. */
  state: string
  /** Real path of the working directory, undefined when it could not be read. */
  cwd: string | undefined
  /** argv joined with spaces. */
  cmdline: string
}

/**
 * Parses /proc/<pid>/stat. The command name sits in parentheses and may itself
 * contain spaces and parentheses, so the fields after it are found from the LAST
 * `)`, never by splitting the whole line.
 */
export function parseStat(stat: string): { state: string; ppid: number; sid: number; startTicks: number } | undefined {
  const close = stat.lastIndexOf(')')
  if (close < 0) return undefined
  const f = stat.slice(close + 2).split(' ')
  // f[0]=state f[1]=ppid f[2]=pgrp f[3]=session ... f[19]=starttime
  const ppid = Number(f[1])
  const sid = Number(f[3])
  const startTicks = Number(f[19])
  if (!Number.isInteger(ppid) || !Number.isInteger(sid) || !Number.isFinite(startTicks)) return undefined
  return { state: f[0] ?? '?', ppid, sid, startTicks }
}

/**
 * Every process in the table. THROWS when the table itself cannot be listed:
 * an empty answer would read as "nothing is running", and every caller acts on
 * that — settle() would tear down a live worker's worktree, the sweep would take
 * every fleet worktree for unoccupied. "Cannot tell" has to stay distinguishable
 * from "no", so each caller decides what not knowing means for it.
 */
export function readProcesses(procRoot = '/proc'): ProcFacts[] {
  const out: ProcFacts[] = []
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const stat = parseStat(readFileSync(`${procRoot}/${name}/stat`, 'utf8'))
      if (stat === undefined) continue
      let cwd: string | undefined
      try {
        cwd = realOrSelf(readlinkSync(`${procRoot}/${name}/cwd`))
      } catch {
        cwd = undefined // another user's process, or already gone
      }
      let cmdline = ''
      try {
        cmdline = readFileSync(`${procRoot}/${name}/cmdline`, 'utf8').split('\0').join(' ').trim()
      } catch {
        cmdline = ''
      }
      out.push({ pid, ...stat, cwd, cmdline })
    } catch {
      // The process exited while it was being read.
    }
  }
  return out
}

/**
 * Infrastructure that can have a worktree as its working directory without
 * belonging to the worker in it: the tmux server inherits the cwd of whoever
 * started it, and ending it ends EVERY worker's session. Never a target.
 */
export function isInfrastructure(p: ProcFacts): boolean {
  const argv0 = basename(p.cmdline.split(' ')[0] ?? '')
  return p.pid === 1 || /^(tmux|systemd|sshd|dbus-daemon)\b/.test(argv0) || argv0.startsWith('(sd-pam)')
}

/** The caller and every ancestor: never a target, whatever its cwd says. */
export function selfAndAncestors(procs: readonly ProcFacts[], pid = process.pid): Set<number> {
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  const keep = new Set<number>([pid])
  for (let cur = byPid.get(pid); cur !== undefined && cur.ppid > 0 && !keep.has(cur.ppid); cur = byPid.get(cur.ppid)) {
    keep.add(cur.ppid)
  }
  return keep
}

/** `procs` plus everything that descends from one of them. */
function withDescendants(procs: readonly ProcFacts[], seeds: ReadonlySet<number>): Set<number> {
  const children = new Map<number, number[]>()
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid])
  const all = new Set(seeds)
  const stack = [...seeds]
  while (stack.length > 0) {
    for (const child of children.get(stack.pop() as number) ?? []) {
      if (!all.has(child)) {
        all.add(child)
        stack.push(child)
      }
    }
  }
  return all
}

/**
 * Everything that belongs to `worktree`, for the teardown after its worker is
 * finished: a process whose working directory is inside it, one whose argv names
 * a path inside it (a script run from elsewhere), and every descendant of those.
 * `protectedPids` (the caller and its ancestors) are never returned.
 */
export function processesOfWorktree(
  procs: readonly ProcFacts[],
  worktree: string,
  protectedPids: ReadonlySet<number>,
): ProcFacts[] {
  const root = realOrSelf(worktree)
  const seeds = new Set<number>()
  for (const p of procs) {
    if (protectedPids.has(p.pid) || isInfrastructure(p)) continue
    const cwdInside = p.cwd !== undefined && isInside(p.cwd, root)
    const argvInside = p.cmdline.split(' ').some((word) => isInside(word, root) || isInside(word, worktree))
    if (cwdInside || argvInside) seeds.add(p.pid)
  }
  const all = withDescendants(procs, seeds)
  return procs.filter((p) => all.has(p.pid) && !protectedPids.has(p.pid) && !isInfrastructure(p))
}

// ── Worker liveness ──────────────────────────────────────────────────────────
//
// ONE answer to "is a worker running in this worktree", shared by every path
// that may touch one: settle() and the wedge path in worktree.ts (refuse to tear
// a live worktree down, #3250) and the sweep below (never reap inside a live
// worktree). Two answers would let one path destroy what the other protects.
//
// Why a session leader is NOT that answer: a worker's own tool calls run in
// sessions of their own (the agent runtime starts each shell with setsid), so
// `bun run dev:server &` from a RUNNING worker outlives the shell call that
// started it and has no session leader minutes later — while the worker it
// serves is alive and about to run tests against it. Leaderless means orphaned
// only once no worker is left in the worktree.

/** Flags the launcher (`dispatch-one.sh`) names a worker with: claude, copilot and glm take `--name`, opencode `--title`. */
const WORKER_NAME_FLAGS: readonly string[] = ['--name', '--title']

/** The worker names `args` carries (`--name X`, `--name=X`, `--title X`, `--title=X`). */
export function workerNamesOf(args: readonly string[]): string[] {
  const names: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    const next = args[i + 1]
    if (WORKER_NAME_FLAGS.includes(a) && next !== undefined && next !== '') names.push(next)
    for (const flag of WORKER_NAME_FLAGS) {
      if (a.startsWith(`${flag}=`) && a.length > flag.length + 1) names.push(a.slice(flag.length + 1))
    }
  }
  return names
}

/**
 * Whether `args` is a worker launched under the session name `name`. The
 * launcher starts every worker as `setsid timeout <n>s <runtime> … --name <name>`
 * (or `--title <name>`), so the name is on the argv of the worker AND of its
 * `timeout` wrapper. Exact value only: `fleet-backend-3229` never matches
 * `fleet-backend-32290`.
 */
export function isWorkerProcess(args: readonly string[], name: string): boolean {
  return workerNamesOf(args).includes(name)
}

/** argv from the space-joined cmdline. Worker names never contain spaces. */
function argvOf(p: ProcFacts): string[] {
  return p.cmdline.split(' ').filter((a) => a.length > 0)
}

/** What a liveness question is about: a worker's name, the worktree it runs in, or both. */
export interface WorkerTarget {
  name?: string
  worktree?: string
}

/**
 * Pids of every running worker that owns `target`: a process carrying a worker
 * name that is either `target.name` (wherever it runs) or ANY worker name with
 * its working directory inside `target.worktree`. The second form is what the
 * sweep can ask (it knows worktrees, not names), and it also catches a worker
 * dispatched by hand under a name the fleet did not choose. A zombie is not
 * running; `selfPid` (the orchestrator) is never counted.
 */
export function liveWorkerPids(procs: readonly ProcFacts[], target: WorkerTarget, selfPid = process.pid): number[] {
  const root = target.worktree !== undefined ? realOrSelf(target.worktree) : undefined
  const pids: number[] = []
  for (const p of procs) {
    if (p.pid === selfPid || p.state === 'Z' || p.state === 'X') continue
    const names = workerNamesOf(argvOf(p))
    if (names.length === 0) continue
    const byName = target.name !== undefined && names.includes(target.name)
    const byWorktree =
      root !== undefined &&
      p.cwd !== undefined &&
      (isInside(p.cwd, root) || isInside(p.cwd, target.worktree as string))
    if (byName || byWorktree) pids.push(p.pid)
  }
  return pids
}

/** The worktrees (of `roots`) a worker is running in — `liveWorkerPids` per worktree, nothing else. */
export function liveWorktrees(procs: readonly ProcFacts[], roots: readonly string[], selfPid = process.pid): Set<string> {
  return new Set(roots.filter((r) => liveWorkerPids(procs, { worktree: r }, selfPid).length > 0))
}

/**
 * Whether the session `p` belongs to still has its leader. The leader is the
 * process whose pid is the session id. A pid that was reused by something that
 * started AFTER `p` is not p's leader, and a zombie leader is a dead worker the
 * launcher has not reaped yet — both mean there is no owner.
 */
export function sessionHasLeader(p: ProcFacts, byPid: ReadonlyMap<number, ProcFacts>): boolean {
  if (p.sid === p.pid) return true
  const leader = byPid.get(p.sid)
  if (leader === undefined) return false
  if (leader.state === 'Z' || leader.state === 'X') return false
  return leader.startTicks <= p.startTicks
}

export interface Orphan {
  proc: ProcFacts
  worktree: string
}

/**
 * Processes in a fleet worktree that no worker is running in, whose session has
 * no leader. Both conditions: a live worker's own background processes can be
 * leaderless (see "Worker liveness"), so a worktree with a worker in it is never
 * swept, whatever its sessions look like; and a process whose session still has
 * a leader (a human's shell, a self-daemonised server) is not proven abandoned.
 * Nothing outside a fleet worktree is ever considered, and neither is the caller
 * or its ancestry.
 */
export function findOrphans(
  procs: readonly ProcFacts[],
  fleetWorktrees: readonly string[],
  protectedPids: ReadonlySet<number>,
  selfPid = process.pid,
): Orphan[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  const roots = fleetWorktrees.map(realOrSelf)
  const live = liveWorktrees(procs, roots, selfPid)
  const found: Orphan[] = []
  for (const p of procs) {
    if (protectedPids.has(p.pid) || isInfrastructure(p) || p.cwd === undefined || p.state === 'Z') continue
    const worktree = roots.find((r) => isInside(p.cwd as string, r))
    if (worktree === undefined || live.has(worktree)) continue
    if (!sessionHasLeader(p, byPid)) found.push({ proc: p, worktree })
  }
  return found
}

/** Worktrees (of `roots`) with a process that is NOT an orphan: a worker, or a person, is still in them. */
export function occupiedWorktrees(procs: readonly ProcFacts[], roots: readonly string[], orphanPids: ReadonlySet<number>): Set<string> {
  const occupied = new Set<string>()
  for (const p of procs) {
    if (p.cwd === undefined || orphanPids.has(p.pid) || p.state === 'Z') continue
    for (const r of roots) if (isInside(p.cwd, r)) occupied.add(r)
  }
  return occupied
}

export interface Terminator {
  signal(pid: number, sig: 'SIGTERM' | 'SIGKILL'): void
  alive(pid: number): boolean
  sleep(ms: number): Promise<void>
}

export const realTerminator: Terminator = {
  signal: (pid, sig) => {
    try {
      process.kill(pid, sig)
    } catch {
      // Already gone.
    }
  },
  alive: (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM'
    }
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
}

/**
 * SIGTERM, a grace period for watchers to close their sockets and database
 * pools, then SIGKILL for whatever is still there. Returns the pids that needed
 * the SIGKILL. A zombie answers `kill -0` until its parent reaps it; the caller
 * passes only pids it read as live, and a reparented zombie is reaped by init.
 */
export async function terminate(pids: readonly number[], t: Terminator = realTerminator, graceMs = 5000): Promise<number[]> {
  for (const pid of pids) t.signal(pid, 'SIGTERM')
  const deadline = Date.now() + graceMs
  let alive = pids.filter((p) => t.alive(p))
  while (alive.length > 0 && Date.now() < deadline) {
    await t.sleep(100)
    alive = alive.filter((p) => t.alive(p))
  }
  for (const pid of alive) t.signal(pid, 'SIGKILL')
  return alive
}

// ── Compose stacks ───────────────────────────────────────────────────────────

export interface StackContainer {
  project: string
  /** `com.docker.compose.project.working_dir`: the directory of the first compose file. */
  workingDir: string
  createdAt: Date
}

export interface StackProbes {
  /** Worktree directory state: absent only when the path is provably gone. */
  pathState(path: string): 'present' | 'absent' | 'unknown'
  /** True when git still lists `path` as a worktree. */
  registered(path: string): boolean
}

export type StackVerdict =
  | { action: 'remove'; project: string; reason: string }
  | { action: 'keep'; project: string; reason: string }

/** The `llamenos-fleet-*` directory a path lies in, for a worktree that no longer exists. */
function fleetDirOf(path: string): string | undefined {
  for (let cur = path; ; cur = dirname(cur)) {
    if (basename(cur).startsWith(FLEET_DIR_PREFIX)) return cur
    if (dirname(cur) === cur) return undefined
  }
}

/**
 * Whether one compose project is abandoned. Removed only when every container of
 * it was started from the same fleet worktree AND that worktree is either gone,
 * or has nobody in it and the project is older than the grace period. The shared
 * dev stack is never removed, whatever its label says.
 */
export function classifyStack(
  project: string,
  containers: readonly StackContainer[],
  fleet: readonly WorktreeEntry[],
  occupied: ReadonlySet<string>,
  probes: StackProbes,
  now: Date,
  graceMs: number,
): StackVerdict {
  if (PROTECTED_COMPOSE_PROJECTS.has(project)) {
    return { action: 'keep', project, reason: 'protected project — the shared dev stack is never swept' }
  }
  const dirs = new Set(containers.map((c) => c.workingDir))
  if (dirs.size !== 1 || [...dirs][0] === '') {
    return { action: 'keep', project, reason: 'no single working directory recorded — cannot prove whose it is' }
  }
  const workingDir = [...dirs][0] as string
  const real = realOrSelf(workingDir)
  const owner = fleet.find((w) => isInside(real, realOrSelf(w.path)) || isInside(workingDir, w.path))
  const newest = Math.max(...containers.map((c) => c.createdAt.getTime()))
  const age = now.getTime() - newest

  if (owner !== undefined) {
    const root = realOrSelf(owner.path)
    if (probes.pathState(owner.path) !== 'present') {
      return { action: 'keep', project, reason: `cannot stat ${owner.path} — not proving it gone from a stat error` }
    }
    if (occupied.has(root)) {
      return { action: 'keep', project, reason: `worktree ${owner.path} still has a live process in it` }
    }
    if (age < graceMs) {
      return { action: 'keep', project, reason: `started ${Math.round(age / 60000)} min ago — inside the grace period` }
    }
    return { action: 'remove', project, reason: `started from fleet worktree ${owner.path}, which has no live process in it` }
  }

  // Not a worktree git knows. Only a fleet worktree that is provably DELETED counts.
  const fleetDir = fleetDirOf(workingDir)
  if (fleetDir === undefined) {
    return { action: 'keep', project, reason: `${workingDir} is not inside a fleet worktree` }
  }
  if (probes.pathState(fleetDir) !== 'absent') {
    return { action: 'keep', project, reason: `${fleetDir} is not provably gone` }
  }
  if (probes.pathState(dirname(fleetDir)) !== 'present') {
    return { action: 'keep', project, reason: `parent of ${fleetDir} is missing too — cannot tell a deleted worktree from an unmounted volume` }
  }
  if (probes.registered(fleetDir)) {
    return { action: 'keep', project, reason: `git still lists ${fleetDir}` }
  }
  return { action: 'remove', project, reason: `its fleet worktree ${fleetDir} no longer exists` }
}

export function groupStacks(containers: readonly StackContainer[]): Map<string, StackContainer[]> {
  const byProject = new Map<string, StackContainer[]>()
  for (const c of containers) byProject.set(c.project, [...(byProject.get(c.project) ?? []), c])
  return byProject
}

const LABEL_PROJECT = 'com.docker.compose.project'
const LABEL_WORKDIR = 'com.docker.compose.project.working_dir'

/** Every container Compose created (running or not), with the provenance Docker recorded. */
export async function listComposeContainers(): Promise<StackContainer[]> {
  const ids = (
    await execFileAsync('docker', ['ps', '-a', '-q', '--filter', `label=${LABEL_PROJECT}`], { timeout: 30_000 })
  ).stdout.split('\n').filter((l) => l.trim() !== '')
  if (ids.length === 0) return []
  const format = `{{.Created}}|{{index .Config.Labels "${LABEL_PROJECT}"}}|{{index .Config.Labels "${LABEL_WORKDIR}"}}`
  const { stdout } = await execFileAsync('docker', ['inspect', '-f', format, ...ids], { timeout: 30_000 })
  const out: StackContainer[] = []
  for (const line of stdout.split('\n')) {
    const [created, project, ...rest] = line.split('|')
    const when = new Date(created ?? '')
    if (project === undefined || project === '' || Number.isNaN(when.getTime())) continue
    out.push({ project, workingDir: rest.join('|'), createdAt: when })
  }
  return out
}

/** `down` by project name: Compose finds the containers, networks and volumes by label. */
export async function removeStack(project: string): Promise<void> {
  await execFileAsync('docker', ['compose', '-p', project, 'down', '--volumes', '--remove-orphans', '--timeout', '10'], {
    timeout: 180_000,
  })
}

const defaultStackProbes: StackProbes = {
  pathState: (path) => {
    try {
      lstatSync(path)
      return 'present'
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown'
    }
  },
  registered: () => false,
}

// ── Entry points ─────────────────────────────────────────────────────────────

async function gitWorktrees(repoRoot: string): Promise<WorktreeEntry[]> {
  const { stdout } = await execFileAsync('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'], { timeout: 30_000 })
  return parseWorktreeList(stdout)
}

/**
 * Teardown of one finished worker's worktree (`settle()`): every process in it,
 * then every compose stack started from it. Never throws — the worktree is about
 * to be salvaged and destroyed whatever happens here — and returns a line per
 * action so the log says what was reaped.
 */
export async function reapWorktree(
  worktree: string,
  opts: { terminator?: Terminator; graceMs?: number; docker?: boolean } = {},
): Promise<string[]> {
  const notes: string[] = []
  try {
    const procs = readProcesses()
    const targets = processesOfWorktree(procs, worktree, selfAndAncestors(procs))
    if (targets.length > 0) {
      const stubborn = await terminate(targets.map((p) => p.pid), opts.terminator, opts.graceMs)
      notes.push(
        `reaped ${targets.length} process(es) left in ${worktree}: ${targets.map((p) => `${p.pid} ${p.cmdline.slice(0, 60)}`).join('; ')}` +
          (stubborn.length > 0 ? ` (SIGKILL needed for ${stubborn.join(',')})` : ''),
      )
    }
  } catch (e) {
    notes.push(`process reap in ${worktree} failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (opts.docker === false) return notes
  try {
    const root = realOrSelf(worktree)
    const byProject = groupStacks(await listComposeContainers())
    for (const [project, containers] of byProject) {
      if (PROTECTED_COMPOSE_PROJECTS.has(project)) continue
      if (containers.every((c) => c.workingDir !== '' && isInside(realOrSelf(c.workingDir), root))) {
        await removeStack(project)
        notes.push(`removed compose stack ${project} (started from ${worktree})`)
      }
    }
  } catch (e) {
    notes.push(`compose teardown for ${worktree} failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  return notes
}

export interface SweepOptions {
  /** Report what would be reaped, change nothing. */
  dryRun?: boolean
  graceMs?: number
  now?: Date
  terminator?: Terminator
  docker?: boolean
  /** Where the process table is read from (tests point it somewhere unreadable). */
  procRoot?: string
}

/** Stacks younger than this are left alone even when nobody is in the worktree. */
export const DEFAULT_STACK_GRACE_MS = 20 * 60_000

/**
 * The safety net for a pass that never reached `settle()`: reaps orphaned
 * processes and abandoned stacks of FLEET worktrees only. Returns a line per
 * finding (`would ...` for a dry run). Anything that cannot be proven is kept.
 */
export async function sweepLeftovers(repoRoot: string, opts: SweepOptions = {}): Promise<string[]> {
  const notes: string[] = []
  const say = opts.dryRun === true ? 'would reap' : 'reaped'
  const fleet = (await gitWorktrees(repoRoot)).filter(isFleetWorktree)
  const roots = fleet.map((w) => realOrSelf(w.path))
  let procs: ProcFacts[]
  try {
    procs = readProcesses(opts.procRoot)
  } catch (e) {
    // Not knowing who is in a worktree is not "nobody": without the table no
    // orphan can be told from a live worker's process and no worktree can be
    // shown to be empty, so neither processes nor stacks are touched this pass.
    notes.push(`process table unreadable (${e instanceof Error ? e.message : String(e)}) — swept nothing`)
    return notes
  }
  const protectedPids = selfAndAncestors(procs)
  const orphans = findOrphans(procs, roots, protectedPids)

  if (orphans.length > 0) {
    notes.push(
      `${say} ${orphans.length} orphaned process(es): ` +
        orphans.map((o) => `${o.proc.pid} (${o.proc.cmdline.slice(0, 60)}) in ${o.worktree}`).join('; '),
    )
    if (opts.dryRun !== true) await terminate(orphans.map((o) => o.proc.pid), opts.terminator)
  }

  if (opts.docker === false) return notes
  const probes: StackProbes = {
    ...defaultStackProbes,
    registered: (path) => fleet.some((w) => realOrSelf(w.path) === path || w.path === path),
  }
  const occupied = occupiedWorktrees(procs, roots, new Set(orphans.map((o) => o.proc.pid)))
  const now = opts.now ?? new Date()
  const graceMs = opts.graceMs ?? DEFAULT_STACK_GRACE_MS
  for (const [project, containers] of groupStacks(await listComposeContainers())) {
    const verdict = classifyStack(project, containers, fleet, occupied, probes, now, graceMs)
    if (verdict.action !== 'remove') continue
    notes.push(`${opts.dryRun === true ? 'would remove' : 'removed'} compose stack ${project}: ${verdict.reason}`)
    if (opts.dryRun !== true) await removeStack(project)
  }
  return notes
}
