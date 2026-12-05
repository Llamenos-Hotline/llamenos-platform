/**
 * The volley's two-layer sandbox (spec §7, ruling R33). PR code is untrusted,
 * and so is any harness that has read it.
 *
 * Layer 1, the harness. Each expert or author harness (claude, codex, kimi,
 * opencode) runs in `bwrap` with:
 * - its OWN network namespace (`--unshare-net`): no host loopback service and
 *   no abstract unix socket (X11, adb, databases) is reachable. The only way
 *   out is the daemon's per-job CONNECT proxy (egress.ts), reached through a
 *   unix socket bound in and a forwarder on 127.0.0.1 that the engine is
 *   pointed at with `HTTPS_PROXY`;
 * - the host system read-only (`/usr`, `/etc`, the merged-usr symlinks), and
 *   a fresh `/tmp`, `/proc` and `/dev`;
 * - `HOME`, the worktree, the skill pack and the egress socket all inside one
 *   job root under `VOLLEY_JOBS_DIR`, with no symlink anywhere in their paths;
 * - the worktree read-only, or read-write for the author with its `.git`
 *   (and the gitdir a `.git` file points to) bound read-only on top;
 * - that engine's OWN model login and nothing else: the volley's dedicated
 *   copy under `VOLLEY_LOGINS_DIR/<engine>` (`rv login`, logins.ts), never
 *   the operator's own engine dir;
 * - `--clearenv` plus an explicit env allowlist.
 *
 * The mount set is an allowlist; nothing outside it exists in the sandbox.
 * `FORBIDDEN_PATHS` is the tripwire on top: `assertNoCredentialMounts`
 * refuses any bind that is inside a forbidden path (other than the engine's
 * own login paths in their pinned modes, or the job root) or that CONTAINS
 * one (binding `~` or `/run/user` would expose every credential at once). An
 * exemption holds only when the path has no symlink in it.
 *
 * Login paths are mounted read-write, as DIRECTORIES, where the engine
 * refreshes its OAuth token (by rename, which a file bind cannot take). A
 * read-only token store would make each job refresh and drop the result;
 * where the provider rotates refresh tokens, that silently logs the volley
 * out. A harness can already read its own token, so write access adds only
 * tamper risk to its own login. A login dir that is also the engine's state
 * dir (claude's `.claude`) names the files it keeps (`LoginPath.keep`):
 * anything else in it is pruned before and after every job (logins.ts), and
 * `layer1Mounts` refuses to start on a dir holding more. Config the engine
 * reads as code (kimi's `config.toml`) is read-only.
 *
 * Layer 2, code execution (`rv run`). The daemon runs the command on the
 * harness's behalf (layer 1 has no systemd user bus by design): it copies the
 * worktree to a throwaway dir, then runs a stricter `bwrap` with no network,
 * no `HOME`, no nested user namespaces, a clean env and a tmpfs `/tmp`, under
 * a transient systemd scope with CPU, memory, task and wall-clock limits,
 * plus `RLIMIT_CPU`.
 *
 * Accepted minor: `/proc/self/mountinfo` inside either layer names the host
 * source paths of its binds (job root, worktree, login files). Paths, not
 * contents; nothing there is reachable.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir, constants as osConstants } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { FLEET_DIR, VOLLEY_JOBS_DIR, VOLLEY_LOGINS_DIR } from '../paths.js'
import { FORWARDER_PORT } from './egress.js'
import type { VolleyEngine } from './roster.js'

const execFileAsync = promisify(execFile)

/** Absolute, so a PATH entry can never substitute a binary the sandbox relies on. */
export const BWRAP = '/usr/bin/bwrap'
export const SYSTEMD_RUN = '/usr/bin/systemd-run'
const SYSTEMCTL = '/usr/bin/systemctl'
const CP = '/usr/bin/cp'
const CHMOD = '/usr/bin/chmod'
/** Inside layer 2 (`/usr` is mounted), it sets `RLIMIT_CPU` for the command. */
export const PRLIMIT = '/usr/bin/prlimit'

/** The in-namespace relay to the egress proxy, bound into layer 1 read-only. */
export const FORWARDER_SCRIPT = fileURLToPath(new URL('./egress-forwarder.ts', import.meta.url))
/** Where layer 1 sees the forwarder's runtime, script and the egress socket. */
const RV_DIR = '/run/rv'
const IN_RUNTIME = `${RV_DIR}/bun`
const IN_FORWARDER = `${RV_DIR}/forwarder.ts`
const IN_SOCKET = `${RV_DIR}/egress.sock`
/** `rv run`'s client and its command (rv-bridge.ts), bound read-only when the job has a bridge. */
export const RV_CLIENT_SCRIPT = fileURLToPath(new URL('./rv-client.ts', import.meta.url))
export const RV_COMMAND = fileURLToPath(new URL('../../volley/rv', import.meta.url))
const IN_RV_CLIENT = `${RV_DIR}/rv-client.ts`
const IN_RV_BIN_DIR = `${RV_DIR}/bin`
const IN_RV_SOCKET = `${RV_DIR}/rv.sock`
/** claude's flag-level settings: `disableAllHooks`, outranking any user or project file. */
export const CLAUDE_LOCKDOWN_SETTINGS = fileURLToPath(new URL('../../volley/claude-lockdown.json', import.meta.url))
const IN_CLAUDE_SETTINGS = `${RV_DIR}/claude-settings.json`

/**
 * Where every engine runs (ruling R36): an empty, read-only dir bound from
 * `<jobRoot>/cwd`. No engine ever has the worktree as its cwd: the
 * Bun-compiled engines (claude, kimi, opencode) may autoload a `.env` and a
 * `bunfig.toml` (whose `preload` is code) from their cwd, and every engine
 * discovers project config, hooks and MCP servers from its cwd and that
 * cwd's git root. The worktree is reached by absolute path and
 * `engineLaunchArgs`.
 */
export const NEUTRAL_CWD = `${RV_DIR}/cwd`

/**
 * Flags that stop each engine loading code-bearing config from the PR. Probed
 * per engine (task-10 report, fix round 1). Env-level switches live in
 * `engineEnv`; with the neutral cwd, what remains is:
 * - claude: only user settings (the empty job HOME), no MCP servers but
 *   `--mcp-config` ones, every hook disabled by flag-level settings. The
 *   worktree is an `--add-dir`, whose settings claude never loads.
 * - kimi: no flag exists. Project MCP (`.mcp.json`, `.kimi-code/mcp.json`)
 *   and `local.toml` are read from the cwd and its git root only, and MCP
 *   also needs workspace trust, which a fresh job HOME never grants; hooks
 *   come from the user `config.toml` only (the volley's sanitised copy,
 *   logins.ts). Auto-update, telemetry and cron are off by env. Skills come
 *   only from the harness's `--skills-dir` (harness.ts; probed: worktree
 *   `.kimi-code/skills` and `.agents/skills` do not load), and worktree
 *   `AGENTS.md` files are masked (`instructionMasks`).
 * - codex: no flag needed. Project `.codex/config.toml`, hooks and exec
 *   policies are disabled unless the project is trusted in `CODEX_HOME`
 *   (fresh per job), and are discovered from the cwd only.
 * - opencode: by env (`OPENCODE_DISABLE_PROJECT_CONFIG`, `OPENCODE_PURE`,
 *   `OPENCODE_DISABLE_CLAUDE_CODE`, ...), which also covers its `run`
 *   subcommand, where a global flag would not.
 */
export const ENGINE_LOCKDOWN_ARGS: Readonly<Record<VolleyEngine, readonly string[]>> = {
  claude: ['--setting-sources', 'user', '--strict-mcp-config', '--settings', IN_CLAUDE_SETTINGS],
  codex: [],
  kimi: [],
  opencode: [],
}

export type MountMode = 'ro' | 'rw'
export interface Mount { src: string; dst: string; mode: MountMode }
/**
 * A login path, relative both to the engine's dedicated login dir and to the
 * job HOME it is bound into. `keep`, on a directory that is also the
 * engine's state dir, names the only entries that persist across jobs.
 */
export interface LoginPath {
  path: string
  mode: MountMode
  keep?: readonly string[]
  /** Where layer 1 sees it, when not at `path` under the job HOME (the engine is pointed there by env). */
  mountAt?: string
}

/**
 * claude's config dir (its login and state) inside layer 1: under `/run/rv`,
 * not the job HOME. No file tool can read, grep or list it (the lockdown
 * settings deny `//run/rv/**`, probed), and layer 2 never sees it. Accepted
 * residual: the NAMES of the files in it are listable, because layer 1's
 * shell expands a glob before `rv run` gets its argv (`rv run echo
 * /run/rv/claude-config/*` prints the names), never their contents. claude
 * finds it through `CLAUDE_CONFIG_DIR` (probed).
 */
export const IN_CLAUDE_CONFIG_DIR = `${RV_DIR}/claude-config`

export interface Layer1Spec {
  engine: VolleyEngine
  /**
   * The operator's home on the host: whose credentials `forbiddenPaths`
   * keeps out, and where an engine binary that lives in its own state dir
   * (kimi's) is found. Must be `homedir()` or the configured
   * `VOLLEY_SANDBOX_HOST_HOME`; see `allowedHostHomes`. Logins never come
   * from it: they come from `loginDir(engine)`.
   */
  hostHome: string
  /** `VOLLEY_JOBS_DIR/<job>`; jobHome, worktree, packDir and egressSocket live inside it. */
  jobRoot: string
  /** Per-job scratch dir; becomes `HOME` inside the sandbox. */
  jobHome: string
  worktree: string
  /** True for the author harness only. */
  writable: boolean
  /** Skill packs and config from main. */
  packDir: string
  /** The job's inputs (prompt, context bundle, agent file), inside the job root; bound read-only. */
  inputDir?: string
  /** The engine's native executable (a regular file), bound read-only at its own path. */
  engineBin: string
  /** The bun executable that runs the egress forwarder (a regular file). */
  runtimeBin: string
  /** The job's egress proxy socket (egress.ts `startEgressProxy`). */
  egressSocket: string
  /**
   * The job's rv-run bridge socket (rv-bridge.ts `startRvBridge`), inside the
   * job root. When set, `rv` is on the harness's `PATH`; without it, there is
   * no way to run code.
   */
  rvSocket?: string
}

/** Env var naming one more home a spec may use (a test's scratch home); validated by `allowedHostHomes`. */
export const HOST_HOME_ENV = 'VOLLEY_SANDBOX_HOST_HOME'

/**
 * The homes a spec may name: `homedir()`, and `VOLLEY_SANDBOX_HOST_HOME` when
 * it is set to an absolute, symlink-free directory owned by this user and
 * writable by no one else. Throws on a set but invalid value.
 */
export function allowedHostHomes(): string[] {
  const configured = process.env[HOST_HOME_ENV]
  if (configured === undefined || configured === '') return [homedir()]
  requireAbsolute(HOST_HOME_ENV, configured)
  requireNoSymlink(HOST_HOME_ENV, configured)
  const st = lstatSync(configured)
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0) {
    throw new Error(`sandbox: ${HOST_HOME_ENV} must be a directory owned by this user and writable by no one else: ${configured}`)
  }
  return [...new Set([homedir(), configured])]
}

/** Engines `layer1Mounts` refuses, and why (no verified lockdown or egress yet). */
export const ENGINE_NOT_LAUNCHABLE: Readonly<Partial<Record<VolleyEngine, string>>> = {
  opencode: 'opencode has no verified lockdown: it loads opencode.json and plugins, its env switches are unprobed, and it has no egress allowlist',
}

/**
 * Each engine's minimal credential set, found by probing the binary under an
 * empty `HOME` (task-10 report, 2026-12-03; task-11 report), as it lies in
 * the engine's dedicated login dir and in the job HOME:
 * - claude: `.claude`, its config and state dir, bound whole (at
 *   `IN_CLAUDE_CONFIG_DIR`, outside HOME) so a token refresh by rename
 *   lands; only `.credentials.json` (its OAuth login, nothing else: `rv
 *   login` keeps the `claudeAiOauth` entry alone) persists.
 * - codex: `CODEX_HOME` (the job home's `.codex`), keeping `auth.json`;
 *   its docs (`AuthCredentialsStoreMode::File`, the default) put the login
 *   there. Unverified: codex is not logged in on the probe host.
 * - kimi: `config.toml` (names the managed provider; read-only), `credentials/`
 *   (the OAuth tokens, refreshed in place) and `oauth/` (the refresh lock
 *   files, shared so two jobs never refresh concurrently).
 * - opencode: `auth.json` in its data dir, from its layout; not probed.
 */
export const ENGINE_LOGIN_PATHS: Readonly<Record<VolleyEngine, readonly LoginPath[]>> = {
  claude: [{ path: '.claude', mode: 'rw', keep: ['.credentials.json'], mountAt: IN_CLAUDE_CONFIG_DIR }],
  codex: [{ path: '.codex', mode: 'rw', keep: ['auth.json'] }],
  kimi: [
    { path: '.kimi-code/config.toml', mode: 'ro' },
    { path: '.kimi-code/credentials', mode: 'rw' },
    { path: '.kimi-code/oauth', mode: 'rw' },
  ],
  opencode: [{ path: '.local/share/opencode', mode: 'rw', keep: ['auth.json'] }],
}

/** The engine's dedicated login dir: `VOLLEY_LOGINS_DIR/<engine>`, never the operator's. */
export function loginDir(engine: VolleyEngine): string {
  return join(VOLLEY_LOGINS_DIR, engine)
}

/** Entries of a `keep` login dir that are not login files (state a job left behind). */
export function loginDirLeftovers(engine: VolleyEngine): string[] {
  return ENGINE_LOGIN_PATHS[engine].flatMap((l) => {
    if (l.keep === undefined) return []
    const dir = join(loginDir(engine), l.path)
    const keep = new Set(l.keep)
    return existsSync(dir) ? readdirSync(dir).filter((n) => !keep.has(n)).map((n) => join(l.path, n)) : []
  })
}

/**
 * The only top-level fields a login file may hold when it reaches layer 1.
 * claude's credentials file can also carry the operator's MCP server OAuth
 * tokens (`mcpOAuth`: GitHub, Stripe, ...); `rv login` keeps only the
 * claude login, and this refuses a file that holds anything more.
 */
export const LOGIN_FILE_FIELDS: Readonly<Partial<Record<VolleyEngine, Readonly<Record<string, readonly string[]>>>>> = {
  claude: { '.claude/.credentials.json': ['claudeAiOauth'] },
}

function assertMinimalLoginFields(engine: VolleyEngine, dir: string): void {
  for (const [rel, allowed] of Object.entries(LOGIN_FILE_FIELDS[engine] ?? {})) {
    const f = join(dir, rel)
    if (!existsSync(f)) continue
    let v: unknown
    try { v = JSON.parse(readFileSync(f, 'utf8')) } catch { throw new Error(`sandbox: ${engine} login file is not JSON: ${f}`) }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`sandbox: ${engine} login file is not a JSON object: ${f}`)
    const extra = Object.keys(v).filter((k) => !allowed.includes(k))
    if (extra.length > 0) throw new Error(`sandbox: ${engine} login file ${f} holds more than its login (${extra.join(', ')}); re-run rv login ${engine}`)
  }
}

/**
 * The login binds for `engine`, built from the policy table only (a caller
 * cannot name a login path). Throws unless the dedicated dir is a private
 * (0700) directory owned by this user with no symlink in its path, every
 * login path exists and is not a symlink, a `keep` path is a directory
 * holding nothing but its kept files, and no login path is group- or
 * world-accessible.
 */
function loginMounts(engine: VolleyEngine, jobHome: string): Mount[] {
  const dir = loginDir(engine)
  if (!existsSync(dir)) throw new Error(`sandbox: ${engine} has no volley login; run \`llamenos-fleet rv login ${engine}\`: ${dir}`)
  requireNoSymlink(`${engine}'s login dir`, dir)
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new Error(`sandbox: ${engine}'s login dir must be a private (0700) directory owned by this user: ${dir}`)
  }
  const leftovers = loginDirLeftovers(engine)
  if (leftovers.length > 0) throw new Error(`sandbox: ${engine}'s login dir holds more than its login files (prune it first): ${leftovers.join(', ')}`)
  assertMinimalLoginFields(engine, dir)
  return ENGINE_LOGIN_PATHS[engine].map((l): Mount => {
    const src = join(dir, l.path)
    let lst
    try { lst = lstatSync(src) } catch { throw new Error(`sandbox: login path does not exist: ${src}`) }
    if (lst.isSymbolicLink()) throw new Error(`sandbox: login path must not be a symlink: ${src}`)
    if (l.keep !== undefined && !lst.isDirectory()) throw new Error(`sandbox: login path must be a directory: ${src}`)
    if ((lst.mode & 0o077) !== 0) throw new Error(`sandbox: login path must not be group- or world-accessible: ${src}`)
    return { src, dst: l.mountAt ?? join(jobHome, l.path), mode: l.mode }
  })
}

/** Engine executables that live INSIDE the engine's own login dir; bound read-only. */
const ENGINE_BIN_IN_LOGIN_DIR: Readonly<Record<VolleyEngine, readonly string[]>> = {
  claude: [], codex: [], kimi: ['.kimi-code/bin/kimi'], opencode: [],
}

/** Every engine's whole state dir: history, sessions, config, tokens. */
const ENGINE_LOGIN_DIRS: Readonly<Record<VolleyEngine, readonly string[]>> = {
  claude: ['.claude', '.claude.json'],
  codex: ['.codex'],
  kimi: ['.kimi-code', '.kimi'],
  opencode: ['.local/share/opencode', '.config/opencode'],
}

/**
 * The engine's own env, beyond PATH, LANG, TERM, HOME and the proxy vars.
 * claude's two switches stop the traffic the egress probe saw it attempt
 * besides the model API (telemetry, claude.ai MCP connectors).
 */
function engineEnv(engine: VolleyEngine, jobHome: string): [string, string][] {
  switch (engine) {
    case 'claude': return [['CLAUDE_CONFIG_DIR', IN_CLAUDE_CONFIG_DIR], ['DISABLE_AUTOUPDATER', '1'], ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1'], ['ENABLE_CLAUDEAI_MCP_SERVERS', 'false']]
    case 'codex': return [['CODEX_HOME', join(jobHome, '.codex')]]
    case 'kimi': return [['KIMI_CODE_NO_AUTO_UPDATE', '1'], ['KIMI_DISABLE_TELEMETRY', '1'], ['KIMI_DISABLE_CRON', '1']]
    case 'opencode': return [
      ['OPENCODE_DISABLE_PROJECT_CONFIG', '1'], ['OPENCODE_PURE', '1'], ['OPENCODE_DISABLE_CLAUDE_CODE', '1'],
      ['OPENCODE_DISABLE_EXTERNAL_SKILLS', '1'], ['OPENCODE_DISABLE_AUTOUPDATE', '1'], ['OPENCODE_DISABLE_DEFAULT_PLUGINS', '1'],
    ]
  }
}

/** How each engine is pointed at the worktree without it being the cwd. */
function engineWorktreeArgs(engine: VolleyEngine, worktree: string): string[] {
  switch (engine) {
    case 'claude': return ['--add-dir', worktree]
    case 'kimi': return ['--add-dir', worktree]
    // Its read-only sandbox reads any path; an author's write access is the runner's `--add-dir` after `exec`.
    case 'codex': return []
    case 'opencode': return []
  }
}

/** Lockdown flags then worktree flags: what `layer1Argv` puts between the engine binary and the caller's args. */
export function engineLaunchArgs(spec: Pick<Layer1Spec, 'engine' | 'worktree'>): string[] {
  return [...ENGINE_LOCKDOWN_ARGS[spec.engine], ...engineWorktreeArgs(spec.engine, spec.worktree)]
}

/**
 * Files a Bun runtime autoloads from its cwd. No engine runs in the worktree,
 * so these never load; a worktree with one at its root is refused anyway, so
 * a regression in the cwd rule cannot turn into code execution.
 */
export const BUN_AUTOLOAD_FILES: readonly string[] = [
  'bunfig.toml', '.bunfig.toml', '.env', '.env.local',
  ...['development', 'production', 'test'].flatMap((m) => [`.env.${m}`, `.env.${m}.local`]),
]

/** Throws, naming each file, when the worktree root holds a file a Bun runtime would autoload. */
export function assertNoAutoloadFiles(worktree: string): void {
  const found = BUN_AUTOLOAD_FILES.filter((f) => {
    try { lstatSync(join(worktree, f)); return true } catch { return false }
  })
  if (found.length > 0) throw new Error(`sandbox: refusing to start a harness on a worktree with Bun autoload files at its root: ${found.join(', ')}`)
}

const PROXY_URL = `http://127.0.0.1:${FORWARDER_PORT}`
/** Both spellings: runtimes disagree on which they read. `NO_PROXY` empty: nothing bypasses it. */
const PROXY_ENV: [string, string][] = [
  ['HTTPS_PROXY', PROXY_URL], ['https_proxy', PROXY_URL], ['HTTP_PROXY', PROXY_URL], ['http_proxy', PROXY_URL],
  ['NO_PROXY', ''], ['no_proxy', ''],
]

const OPERATOR_CREDENTIALS = [
  '.config/gh', '.ssh', '.gnupg', '.aws', '.netrc', '.git-credentials', '.config/git/credentials', '.docker',
  '.npmrc', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml', '.kube', '.config/gcloud', '.azure',
  '.local/share/keyrings', '.password-store', '.llamenos-fleet',
]

/**
 * What no layer-1 or layer-2 bind may be inside of, or contain, relative to
 * `hostHome`. Also the real `homedir()`'s set, so a fixture home can never
 * make the real one bindable, and `FLEET_DIR`, which `FLEET_HOME` may move.
 */
export function forbiddenPaths(hostHome: string): string[] {
  const uid = process.getuid?.() ?? 0
  const homes = [...new Set([hostHome, homedir()])]
  const rel = [...OPERATOR_CREDENTIALS, ...Object.values(ENGINE_LOGIN_DIRS).flat()]
  return [...new Set([
    ...homes.flatMap((h) => rel.map((r) => join(h, r))),
    FLEET_DIR,
    `/run/user/${uid}`,
    '/run/docker.sock', '/var/run/docker.sock', '/run/podman', '/var/run/podman',
  ])]
}

export const FORBIDDEN_PATHS: readonly string[] = Object.freeze(forbiddenPaths(homedir()))

const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep)
const strictlyWithin = (p: string, root: string): boolean => p !== root && within(p, root)

/** `p` with its longest existing prefix resolved through symlinks. */
function canonical(p: string): string {
  let head = p
  const tail: string[] = []
  while (!existsSync(head)) {
    const up = dirname(head)
    if (up === head) return p
    tail.unshift(head.slice(up.length + (up.endsWith(sep) ? 0 : 1)))
    head = up
  }
  return join(realpathSync(head), ...tail)
}

function requireAbsolute(what: string, p: string): void {
  if (!isAbsolute(p) || normalize(p) !== p || (p.length > 1 && p.endsWith(sep))) {
    throw new Error(`sandbox: ${what} must be an absolute, normalised path: ${JSON.stringify(p)}`)
  }
}

/** Throws unless `p` exists with no symlink anywhere in it. */
function requireNoSymlink(what: string, p: string): void {
  if (!existsSync(p)) throw new Error(`sandbox: ${what} does not exist: ${p}`)
  if (realpathSync(p) !== p) throw new Error(`sandbox: ${what} must not be or pass through a symlink: ${p}`)
}

function requireRegularFile(what: string, p: string): void {
  let st
  try { st = lstatSync(p) } catch { throw new Error(`sandbox: ${what} does not exist: ${p}`) }
  if (!st.isFile()) throw new Error(`sandbox: ${what} must be a regular file (not a symlink or directory): ${p}`)
}

/**
 * Throws unless the worktree has a root `.git` (a directory or a gitdir file,
 * never a symlink) and no `.git` anywhere below the root. A nested repo is
 * one host git would enter (its config, hooks and filters are PR content),
 * and a missing root `.git` is one the author could create. Run before the
 * job, AND after it as a mandatory gate before any host git touches the
 * worktree: the author can create a nested repo mid-run.
 */
export function assertWorktreeGitShape(worktree: string): void {
  const nested: string[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.name === '.git' && dir !== worktree) nested.push(relative(worktree, p))
      else if (e.isDirectory() && !(e.name === '.git' && dir === worktree)) walk(p)
    }
  }
  walk(worktree)
  if (nested.length > 0) throw new Error(`sandbox: worktree has a nested .git: ${nested.join(', ')}`)
  let st
  try { st = lstatSync(join(worktree, '.git')) } catch { throw new Error(`sandbox: worktree has no root .git: ${worktree}`) }
  if (!st.isDirectory() && !st.isFile()) throw new Error(`sandbox: ${join(worktree, '.git')} is neither a directory nor a gitdir file`)
}

/**
 * The read-only binds that keep the author from rewriting git metadata the
 * daemon later runs git against: `<worktree>/.git`, and when that is a
 * pointer file, the gitdir it names.
 */
function gitMounts(worktree: string): Mount[] {
  assertWorktreeGitShape(worktree)
  const dotGit = join(worktree, '.git')
  // One open, then every question is asked of the descriptor: nothing the
  // author swaps in at `.git` after the open can change what is judged or read.
  // O_NOFOLLOW makes a symlink at `.git` fail the open (ELOOP); O_NONBLOCK keeps a FIFO
  // planted there from hanging it (the type check below then refuses it).
  const fd = openSync(dotGit, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  let pointer: string
  try {
    const st = fstatSync(fd)
    if (st.isDirectory()) return [{ src: dotGit, dst: dotGit, mode: 'ro' }]
    if (!st.isFile()) throw new Error(`sandbox: ${dotGit} is neither a directory nor a gitdir file`)
    pointer = readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
  const m = /^gitdir: (.+)$/m.exec(pointer)
  if (m?.[1] === undefined) throw new Error(`sandbox: ${dotGit} is not a gitdir pointer`)
  const named = resolve(worktree, m[1].trim())
  return [{ src: dotGit, dst: dotGit, mode: 'ro' }, { src: realGitdir(named), dst: named, mode: 'ro' }]
}

/**
 * The real path of the gitdir a pointer file names, once it has been opened
 * as a directory (O_DIRECTORY fails for anything else, in the same call that
 * opens it) rather than tested with a separate stat.
 */
function realGitdir(named: string): string {
  let real: string
  try { real = realpathSync(named) } catch { throw new Error(`sandbox: gitdir ${named} is not a directory`) }
  let fd: number
  try { fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW) } catch { throw new Error(`sandbox: gitdir ${named} is not a directory`) }
  closeSync(fd)
  return real
}

/**
 * Instruction files an engine surfaces from any path it reads, with no switch
 * to turn that off. kimi, on reading a file under a dir holding an
 * `AGENTS.md` (or `agents.md`), injects a reminder that those instructions
 * apply, whether or not the dir is a workspace (probed, task-11 report). In
 * the worktree that is PR content posing as operator instructions, so each
 * one is masked by an empty file; the expert still sees its diff in the
 * context bundle. claude loads no worktree instructions under its lockdown.
 */
const MASKED_INSTRUCTION_FILES: Readonly<Record<VolleyEngine, ReadonlySet<string>>> = {
  claude: new Set(), codex: new Set(), kimi: new Set(['agents.md']), opencode: new Set(),
}
/** A worktree with more masked files than this is refused, not bound file by file. */
export const MAX_MASKED_FILES = 256

/** `/dev/null` bound read-only over each of `engine`'s instruction files in the worktree (outside `.git`). */
function instructionMasks(engine: VolleyEngine, worktree: string): Mount[] {
  const names = MASKED_INSTRUCTION_FILES[engine]
  if (names.size === 0) return []
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (names.has(e.name.toLowerCase())) {
        if (!e.isFile()) throw new Error(`sandbox: ${p} must be a regular file for ${engine} to run on this worktree`)
        found.push(p)
      } else if (e.isDirectory() && !(e.name === '.git' && dir === worktree)) {
        walk(p)
      }
    }
  }
  walk(worktree)
  if (found.length > MAX_MASKED_FILES) throw new Error(`sandbox: the worktree has ${found.length} instruction files for ${engine} to mask, more than ${MAX_MASKED_FILES}`)
  return found.map((dst) => ({ src: '/dev/null', dst, mode: 'ro' }))
}

const optionalPaths = (spec: Layer1Spec): (readonly [string, string])[] => [
  ...(spec.rvSocket === undefined ? [] : [['rvSocket', spec.rvSocket] as const]),
  ...(spec.inputDir === undefined ? [] : [['inputDir', spec.inputDir] as const]),
]

export function layer1Mounts(spec: Layer1Spec): Mount[] {
  for (const [what, p] of [['hostHome', spec.hostHome], ['jobRoot', spec.jobRoot], ['jobHome', spec.jobHome],
    ['worktree', spec.worktree], ['packDir', spec.packDir], ['engineBin', spec.engineBin],
    ['runtimeBin', spec.runtimeBin], ['egressSocket', spec.egressSocket], ...optionalPaths(spec)] as const) requireAbsolute(what, p)
  const refused = ENGINE_NOT_LAUNCHABLE[spec.engine]
  if (refused !== undefined) throw new Error(`sandbox: refusing to launch ${spec.engine}: ${refused}`)
  if (!allowedHostHomes().includes(spec.hostHome)) {
    throw new Error(`sandbox: hostHome must be one of ${allowedHostHomes().join(', ')}: ${spec.hostHome}`)
  }
  requireNoSymlink('hostHome', spec.hostHome)
  if (dirname(spec.jobRoot) !== VOLLEY_JOBS_DIR) throw new Error(`sandbox: jobRoot must be a dir directly under ${VOLLEY_JOBS_DIR}: ${spec.jobRoot}`)
  requireNoSymlink('jobRoot', spec.jobRoot)
  for (const [what, p] of [['jobHome', spec.jobHome], ['worktree', spec.worktree], ['packDir', spec.packDir],
    ['egressSocket', spec.egressSocket], ...optionalPaths(spec)] as const) {
    if (!strictlyWithin(p, spec.jobRoot)) throw new Error(`sandbox: ${what} must be inside the job root ${spec.jobRoot}: ${p}`)
    requireNoSymlink(what, p)
  }
  requireRegularFile('engineBin', spec.engineBin)
  requireRegularFile('runtimeBin', spec.runtimeBin)
  const cwd = join(spec.jobRoot, 'cwd')
  requireNoSymlink('the neutral cwd', cwd)
  if (!lstatSync(cwd).isDirectory() || readdirSync(cwd).length > 0) throw new Error(`sandbox: the neutral cwd must be an empty directory: ${cwd}`)
  const logins = loginMounts(spec.engine, spec.jobHome)
  return [
    { src: '/usr', dst: '/usr', mode: 'ro' },
    { src: '/etc', dst: '/etc', mode: 'ro' },
    { src: spec.jobHome, dst: spec.jobHome, mode: 'rw' },
    ...logins,
    { src: spec.engineBin, dst: spec.engineBin, mode: 'ro' },
    { src: spec.runtimeBin, dst: IN_RUNTIME, mode: 'ro' },
    { src: FORWARDER_SCRIPT, dst: IN_FORWARDER, mode: 'ro' },
    { src: spec.egressSocket, dst: IN_SOCKET, mode: 'ro' },
    { src: cwd, dst: NEUTRAL_CWD, mode: 'ro' },
    ...(spec.rvSocket === undefined ? [] : [
      { src: spec.rvSocket, dst: IN_RV_SOCKET, mode: 'ro' as const },
      { src: RV_CLIENT_SCRIPT, dst: IN_RV_CLIENT, mode: 'ro' as const },
      { src: RV_COMMAND, dst: `${IN_RV_BIN_DIR}/rv`, mode: 'ro' as const },
    ]),
    ...(spec.engine === 'claude' ? [{ src: CLAUDE_LOCKDOWN_SETTINGS, dst: IN_CLAUDE_SETTINGS, mode: 'ro' as const }] : []),
    { src: spec.packDir, dst: spec.packDir, mode: 'ro' },
    ...(spec.inputDir === undefined ? [] : [{ src: spec.inputDir, dst: spec.inputDir, mode: 'ro' as const }]),
    { src: spec.worktree, dst: spec.worktree, mode: spec.writable ? 'rw' : 'ro' },
    ...gitMounts(spec.worktree),
    ...instructionMasks(spec.engine, spec.worktree),
  ]
}

/**
 * Throws if any mount exposes a credential: a source that contains a
 * forbidden path, or one inside a forbidden path that is neither one of
 * `engine`'s own pinned login paths (in its dedicated login dir) in its
 * pinned mode, nor its own binary in its pinned dir, nor inside `jobRoot` (a
 * dir directly under `VOLLEY_JOBS_DIR`). Exemptions apply only to a source
 * with no symlink in its path. Another engine's login dir is under
 * `FLEET_DIR`, so it is refused like any credential.
 */
export function assertNoCredentialMounts(mounts: readonly Mount[], engine: VolleyEngine, hostHome: string, jobRoot: string): void {
  const own = new Map<string, MountMode>([
    ...ENGINE_LOGIN_PATHS[engine].map((l): [string, MountMode] => [join(loginDir(engine), l.path), l.mode]),
    ...ENGINE_BIN_IN_LOGIN_DIR[engine].map((p): [string, MountMode] => [join(hostHome, p), 'ro']),
  ])
  const jobRootOk = dirname(jobRoot) === VOLLEY_JOBS_DIR && canonical(jobRoot) === jobRoot
  const forbidden = forbiddenPaths(hostHome).flatMap((f) => [f, canonical(f)])
  for (const m of mounts) {
    const literal = canonical(m.src) === m.src
    const exempt = literal && (own.get(m.src) === m.mode || (jobRootOk && strictlyWithin(m.src, jobRoot)))
    for (const src of new Set([m.src, canonical(m.src)])) {
      for (const f of forbidden) {
        if (within(f, src)) throw new Error(`sandbox: credential exposure: ${m.src} contains forbidden ${f}`)
        if (within(src, f) && !exempt) {
          throw new Error(`sandbox: credential exposure: ${m.src} (${m.mode}) is inside forbidden ${f} and is not ${engine}'s own login or the job root`)
        }
      }
    }
  }
}

const SYSTEM_LAYOUT = [
  '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
  '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
]
const BASE_ENV: [string, string][] = [['PATH', '/usr/bin:/bin'], ['LANG', 'C.UTF-8'], ['TERM', 'dumb']]

const bindArgs = (m: Mount): string[] => [m.mode === 'ro' ? '--ro-bind' : '--bind', m.src, m.dst]
const envArgs = (env: [string, string][]): string[] => env.flatMap(([k, v]) => ['--setenv', k, v])

const envKeys = (env: [string, string][]): string => env.map(([k]) => k).join(',')

/**
 * The `bwrap` prefix for a harness, ending with the egress forwarder and its
 * `--`: whatever follows runs in `NEUTRAL_CWD` once the forwarder listens.
 * bwrap and bun start in `/run/rv`, and bun runs with no `.env` and no
 * bunfig, so a PR's `.env` or `bunfig.toml` (a `preload` is code) never
 * loads beside the login and the egress socket. Throws before returning if
 * the mount set exposes a credential or the options lose isolation.
 *
 * Exported for tests and probes; a harness is started with `layer1Argv`.
 */
export function layer1Prefix(spec: Layer1Spec): string[] {
  const mounts = layer1Mounts(spec)
  assertNoCredentialMounts(mounts, spec.engine, spec.hostHome, spec.jobRoot)
  const [usr, etc, ...rest] = mounts
  if (usr === undefined || etc === undefined) throw new Error('sandbox: layer 1 lost its system mounts')
  // With a bridge, `rv` comes first on PATH, so no file of that name elsewhere can shadow it.
  const path: [string, string] = ['PATH', spec.rvSocket === undefined ? '/usr/bin:/bin' : `${IN_RV_BIN_DIR}:/usr/bin:/bin`]
  const env: [string, string][] = [path, ...BASE_ENV.filter(([k]) => k !== 'PATH'), ['HOME', spec.jobHome], ...PROXY_ENV, ...engineEnv(spec.engine, spec.jobHome)]
  const argv = [
    BWRAP, '--unshare-all', '--unshare-net', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv',
    ...bindArgs(usr), ...bindArgs(etc), ...SYSTEM_LAYOUT,
    // After `--tmpfs /tmp`, so nothing a bind puts there is hidden.
    ...rest.flatMap(bindArgs),
    // Last: the root tmpfs (and so /run/rv) becomes read-only; only the job
    // HOME, /tmp and an author's worktree stay writable.
    '--remount-ro', '/',
    '--chdir', RV_DIR,
    ...envArgs(env),
    '--', IN_RUNTIME, '--no-env-file', '--config=/dev/null', IN_FORWARDER,
    String(FORWARDER_PORT), IN_SOCKET, NEUTRAL_CWD, envKeys(env), '--',
  ]
  assertBwrapIsolated(argv)
  assertNeutralEngineCwd(argv)
  return argv
}

/**
 * Throws unless a layer-1 argv starts bwrap (and so bun) in `/run/rv` and
 * hands the forwarder `NEUTRAL_CWD` as the engine's cwd (ruling R36).
 */
export function assertNeutralEngineCwd(argv: readonly string[]): void {
  const end = argv.indexOf('--')
  const chdirs = argv.slice(0, end).flatMap((a, i, opts) => (a === '--chdir' && opts[i - 1] !== '--setenv' ? [opts[i + 1]] : []))
  if (chdirs.length !== 1 || chdirs[0] !== RV_DIR) throw new Error(`sandbox: layer 1 must start in ${RV_DIR}, not ${chdirs.join(', ')}`)
  const fwd = argv.indexOf(IN_FORWARDER, end)
  if (fwd < 0 || argv[fwd + 3] !== NEUTRAL_CWD) {
    throw new Error(`sandbox: the engine's cwd must be ${NEUTRAL_CWD}, not ${fwd < 0 ? '(no forwarder)' : argv[fwd + 3]}`)
  }
}

/**
 * The full argv for a harness: `layer1Prefix`, the engine binary,
 * `engineLaunchArgs` (lockdown and worktree flags), then `engineArgs`. The
 * engine runs in `NEUTRAL_CWD`. Refuses a worktree with Bun autoload files
 * at its root (`assertNoAutoloadFiles`).
 */
export function layer1Argv(spec: Layer1Spec, engineArgs: readonly string[] = []): string[] {
  assertNoAutoloadFiles(spec.worktree)
  return [...layer1Prefix(spec), spec.engineBin, ...engineLaunchArgs(spec), ...engineArgs]
}

export interface RunLimits { cpuSec: number; memMiB: number; wallSec: number }
/** `wallSec` stays under claude's Bash tool timeout (10 min), so a run never outlives the call that waits for it. */
export const DEFAULT_RV_LIMITS: RunLimits = { cpuSec: 480, memMiB: 4096, wallSec: 540 }
/** Scope-wide caps that `RunLimits` does not name: a fork bomb, a swap storm. */
const RV_CPU_QUOTA = '200%'
const RV_TASKS_MAX = 1024
/** Where the worktree copy appears inside layer 2: no host path leaks into the PR's view. */
export const LAYER2_WORKDIR = '/work'

/**
 * A language toolchain bound read-only into layer 2 at its own host path
 * (toolchains.ts `resolveToolchains`): `src` (a file or a directory), the
 * dirs inside it that go on `PATH`, and the env it needs.
 */
export interface Toolchain {
  name: string
  src: string
  path: readonly string[]
  env?: readonly (readonly [string, string])[]
}

/** The only env a toolchain may set in layer 2. */
const TOOLCHAIN_ENV_KEYS: ReadonlySet<string> = new Set(['RUSTUP_HOME', 'CARGO_HOME'])

/**
 * Package-manager and tool config that can hold a registry token, relative to
 * the home: no toolchain bind may contain or be inside one. `.config` covers
 * gh, git, npm and every XDG tool's config at once.
 */
const TOOLCHAIN_EXCLUDED = ['.config', '.npmrc', '.bunfig.toml', '.yarnrc', '.yarnrc.yml', '.cargo/credentials', '.cargo/credentials.toml', '.cargo/config.toml', '.cargo/config']

/**
 * Throws unless `t` may be bound into layer 2: an absolute, symlink-free
 * file or directory that is not the home (or above it), and that neither
 * contains nor is inside a forbidden path or a `TOOLCHAIN_EXCLUDED` one;
 * its `PATH` dirs are inside it, and it sets only `TOOLCHAIN_ENV_KEYS`.
 */
export function assertToolchainBindable(t: Toolchain): void {
  requireAbsolute(`toolchain ${t.name}`, t.src)
  // Containment is a question about the path, not the filesystem, so it is
  // answered BEFORE existence: a forbidden path must be refused as forbidden
  // whether or not it exists on this host (a host with no ~/.ssh must not
  // turn "this is ~/.ssh" into "this does not exist", which skips the check
  // and reports a different reason than the one that matters).
  const home = homedir()
  const excluded = [home, ...FORBIDDEN_PATHS, ...TOOLCHAIN_EXCLUDED.map((r) => join(home, r))]
  for (const f of new Set(excluded.flatMap((x) => [x, canonical(x)]))) {
    if (within(f, t.src)) throw new Error(`sandbox: toolchain ${t.name} (${t.src}) contains ${f}`)
    if (f !== home && within(t.src, f)) throw new Error(`sandbox: toolchain ${t.name} (${t.src}) is inside ${f}`)
  }
  requireNoSymlink(`toolchain ${t.name}`, t.src)
  for (const p of t.path) {
    if (!within(p, t.src) && !(lstatSync(t.src).isFile() && p === dirname(t.src))) {
      throw new Error(`sandbox: toolchain ${t.name} PATH entry ${p} is outside ${t.src}`)
    }
  }
  for (const [k, v] of t.env ?? []) {
    if (!TOOLCHAIN_ENV_KEYS.has(k)) throw new Error(`sandbox: toolchain ${t.name} may not set ${k}`)
    requireAbsolute(`toolchain ${t.name} ${k}`, v)
  }
}

/**
 * The full argv for a layer-2 run: a transient systemd user scope named
 * `unit`, with the limits, around a `bwrap` with no network, no HOME and no
 * nested user namespaces, around `prlimit` (CPU seconds; a scope has no
 * CPU-time cap), around `cmd`. The scope is not `--collect`ed, so its Result
 * (oom-kill, timeout) survives the run; `rvRun` reads and clears it.
 * `toolchains` are bound read-only at their own paths and put on `PATH`.
 */
export function layer2Argv(cmd: string[], worktreeCopy: string, limits: RunLimits, unit = `rv-run-${randomBytes(6).toString('hex')}`,
  toolchains: readonly Toolchain[] = []): string[] {
  if (cmd.length === 0 || cmd[0] === '') throw new Error('sandbox: rv run needs a command')
  requireAbsolute('worktreeCopy', worktreeCopy)
  if (!/^rv-run-[a-z0-9-]+$/.test(unit)) throw new Error(`sandbox: bad scope unit name: ${unit}`)
  for (const [k, v] of Object.entries(limits)) {
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`sandbox: limit ${k} must be a positive integer, got ${v}`)
  }
  for (const t of toolchains) assertToolchainBindable(t)
  const env: [string, string][] = [
    ['PATH', [...toolchains.flatMap((t) => t.path), '/usr/bin', '/bin'].join(':')],
    ...BASE_ENV.filter(([k]) => k !== 'PATH'),
    ...toolchains.flatMap((t) => (t.env ?? []).map(([k, v]): [string, string] => [k, v])),
  ]
  const argv = [
    // `--expand-environment=no`: with it on, systemd-run itself rewrites `$VAR`,
    // `${VAR}` and `$$` in the command's arguments (and refuses `$(`) from ITS
    // environment, so a run's argument would not arrive as written and a `${HOME}`
    // would name the host's. `--scope` has defaulted to off, but the man page says
    // that will flip, and a newer systemd already has. Never leave it to the default.
    SYSTEMD_RUN, '--user', '--scope', '--quiet', '--expand-environment=no', `--unit=${unit}`,
    '-p', `CPUQuota=${RV_CPU_QUOTA}`, '-p', `MemoryMax=${limits.memMiB}M`, '-p', 'MemorySwapMax=0',
    '-p', `TasksMax=${RV_TASKS_MAX}`, '-p', `RuntimeMaxSec=${limits.wallSec}`, '--',
    BWRAP, '--unshare-all', '--unshare-net', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc', ...SYSTEM_LAYOUT,
    ...toolchains.flatMap((t) => ['--ro-bind', t.src, t.src]),
    '--bind', worktreeCopy, LAYER2_WORKDIR, '--remount-ro', '/', '--chdir', LAYER2_WORKDIR,
    ...envArgs(env),
    '--', PRLIMIT, `--cpu=${limits.cpuSec}:${limits.cpuSec}`, '--', ...cmd,
  ]
  assertLayer2Isolated(argv, toolchains)
  return argv
}

/** The bwrap options the sandbox may use, with their argument counts. Anything else is refused. */
const BWRAP_OPTIONS: ReadonlyMap<string, number> = new Map([
  ['--unshare-all', 0], ['--unshare-net', 0], ['--unshare-user', 0], ['--disable-userns', 0],
  ['--die-with-parent', 0], ['--new-session', 0], ['--clearenv', 0],
  ['--ro-bind', 2], ['--bind', 2], ['--symlink', 2], ['--proc', 1], ['--dev', 1], ['--tmpfs', 1],
  ['--chdir', 1], ['--setenv', 2], ['--remount-ro', 1],
])
const LAYER1_REQUIRED = ['--unshare-all', '--unshare-net', '--unshare-user', '--disable-userns', '--clearenv', '--die-with-parent', '--new-session']

/**
 * Throws unless the bwrap options in `argv` use only `BWRAP_OPTIONS`, include
 * every `LAYER1_REQUIRED` flag (both layers need them) and a tmpfs `/tmp`,
 * set no HOME when `forbidHome`, and bind nothing overlapping a
 * forbidden path or the home dir unless `allowBind` says so.
 */
function assertBwrapIsolated(argv: readonly string[], opts: { forbidHome: boolean; allowBind?: (src: string, option: string) => boolean } = { forbidHome: false }): void {
  const allowBind = opts.allowBind ?? (() => true)
  const start = argv.indexOf(BWRAP)
  if (start < 0) throw new Error('sandbox: not a bwrap invocation')
  const seen = new Set<string>()
  let i = start + 1
  for (; i < argv.length && argv[i] !== '--'; i++) {
    const o = argv[i] ?? ''
    const arity = BWRAP_OPTIONS.get(o)
    if (arity === undefined) throw new Error(`sandbox: bwrap option ${o} is not allowed`)
    const args = argv.slice(i + 1, i + 1 + arity)
    if (args.length !== arity) throw new Error(`sandbox: bwrap option ${o} is missing its argument`)
    if (o === '--tmpfs' && args[0] === '/tmp') seen.add('--tmpfs /tmp')
    if (o === '--remount-ro' && args[0] === '/') seen.add('--remount-ro /')
    if (o === '--bind' || o === '--ro-bind') {
      const src = args[0] ?? ''
      if (!allowBind(src, o)) throw new Error(`sandbox: binds ${src}, which is not allowed here`)
    }
    if (o === '--setenv' && args[0] === 'HOME') seen.add('HOME')
    seen.add(o)
    i += arity
  }
  if (i >= argv.length) throw new Error('sandbox: bwrap options are not terminated by --')
  for (const f of LAYER1_REQUIRED) if (!seen.has(f)) throw new Error(`sandbox: bwrap is missing ${f}`)
  if (!seen.has('--tmpfs /tmp')) throw new Error('sandbox: bwrap is missing --tmpfs /tmp')
  if (!seen.has('--remount-ro /')) throw new Error('sandbox: bwrap is missing --remount-ro /')
  if (opts.forbidHome && seen.has('HOME')) throw new Error('sandbox: layer 2 must not set HOME')
}

/**
 * Throws unless a layer-2 argv has no network, no HOME, no nested user
 * namespaces, a clean env and a tmpfs /tmp, uses only allowed options, and
 * binds nothing overlapping the home dir or a forbidden path, except one of
 * `toolchains`, read-only, that `assertToolchainBindable` accepts.
 */
export function assertLayer2Isolated(argv: readonly string[], toolchains: readonly Toolchain[] = []): void {
  const forbidden = [homedir(), ...FORBIDDEN_PATHS]
  const tools = new Map(toolchains.map((t) => [t.src, t]))
  assertBwrapIsolated(argv, { forbidHome: true, allowBind: (src, option) => {
    const tool = tools.get(src)
    if (tool !== undefined) {
      if (option !== '--ro-bind') return false
      assertToolchainBindable(tool)
      return true
    }
    for (const s of new Set([src, canonical(src)])) {
      for (const f of forbidden) if (within(s, f) || within(f, s)) return false
    }
    return true
  } })
}

/** Every symlink under `root` (a canonical path) whose target leaves it. */
function escapingSymlinks(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isSymbolicLink()) {
        let target: string
        try {
          target = realpathSync(p)
        } catch {
          // Dangling or looping: judge the link text against its real directory.
          const text = readlinkSync(p)
          target = isAbsolute(text) ? text : resolve(realpathSync(dir), text)
        }
        if (!within(target, root)) out.push(relative(root, p))
      } else if (e.isDirectory()) {
        walk(p)
      }
    }
  }
  walk(root)
  return out
}

/** Read at the moment it is called (a signal aborts asynchronously; no narrowing). */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** Caps what a run can make the daemon hold in memory. */
export const RV_OUTPUT_MAX_BYTES = 1024 * 1024

export interface RvResult {
  code: number
  stdout: string
  stderr: string
  /** Set when a limit ended the run: the scope's memory cap (OOM kill), its wall clock, RLIMIT_CPU, or a cancel. */
  limit?: 'memory' | 'wall' | 'cpu' | 'cancelled'
}

/**
 * `rv run`: copy the worktree to a private throwaway dir (never following
 * symlinks), refuse a copy with a symlink that leaves it, run `cmd` in layer
 * 2 with `limits` and `toolchains`, then delete the copy. The original is
 * never touched. Aborting `signal` kills the run's whole scope at once
 * (`limit: 'cancelled'`): the bridge does that when its caller goes away.
 */
export async function rvRun(cmd: string[], worktree: string, limits: RunLimits = DEFAULT_RV_LIMITS, toolchains: readonly Toolchain[] = [],
  signal?: AbortSignal): Promise<RvResult> {
  requireAbsolute('worktree', worktree)
  if (signal?.aborted === true) throw new Error('sandbox: rv run cancelled before it started')
  if (!lstatSync(worktree).isDirectory()) throw new Error(`sandbox: worktree is not a directory: ${worktree}`)
  const copy = await realpath(await mkdtemp(join(tmpdir(), 'rv-run-')))
  try {
    // `-a` implies `--no-dereference`: a symlink is copied as a symlink, never followed.
    await execFileAsync(CP, ['--reflink=auto', '-a', '--', `${worktree}/.`, copy])
    // `cp -a src/. dst` gives dst the source root's mode; keep the copy private.
    await chmod(copy, 0o700)
    // A cancel that came during the copy: the run never starts.
    if (isAborted(signal)) return { code: 125, stdout: '', stderr: 'rv run: cancelled before it started\n', limit: 'cancelled' }
    const escaping = escapingSymlinks(copy)
    if (escaping.length > 0) throw new Error(`sandbox: refusing worktree with symlink(s) leaving it: ${escaping.join(', ')}`)
    const unit = `rv-run-${randomBytes(6).toString('hex')}`
    const r = await runCapped(layer2Argv(cmd, copy, limits, unit, toolchains), limits.wallSec, unit, signal)
    const limit = (r.cancelled ? 'cancelled' : undefined) ?? (await scopeLimit(unit)) ?? (r.code === 128 + osConstants.signals.SIGXCPU ? 'cpu' : undefined)
    if (r.cancelled) await scopeLimit(unit)
    const out: RvResult = { code: r.code, stdout: r.stdout, stderr: r.stderr }
    return limit === undefined ? out : { ...out, limit }
  } finally {
    // The run may have left dirs without write permission; same uid, so we can restore it.
    await execFileAsync(CHMOD, ['-R', 'u+rwX', '--', copy]).catch(() => undefined)
    await rm(copy, { recursive: true, force: true })
  }
}

/** Which scope limit ended the run, from systemd's Result; clears the failed unit. */
async function scopeLimit(unit: string): Promise<'memory' | 'wall' | undefined> {
  const scope = `${unit}.scope`
  const shown = await execFileAsync(SYSTEMCTL, ['--user', 'show', '-p', 'Result', '--value', scope], { env: scopeEnv() })
    .then((r) => r.stdout.trim(), () => '')
  await execFileAsync(SYSTEMCTL, ['--user', 'reset-failed', scope], { env: scopeEnv() }).catch(() => undefined)
  return shown === 'oom-kill' ? 'memory' : shown === 'timeout' ? 'wall' : undefined
}

/** Only what systemd-run needs to reach the user manager; bwrap clears it anyway. */
function scopeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
  for (const k of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) if (process.env[k] !== undefined) env[k] = process.env[k]
  return env
}

/**
 * Kills every process in the run's transient scope, then the bwrap that
 * `systemd-run --scope` became (its `--die-with-parent` takes the sandboxed
 * tree down with it too).
 */
async function killScope(unit: string, child: { kill: (s: NodeJS.Signals) => boolean }): Promise<void> {
  await execFileAsync(SYSTEMCTL, ['--user', 'kill', '--signal=SIGKILL', `${unit}.scope`], { env: scopeEnv() }).catch(() => undefined)
  child.kill('SIGKILL')
  await execFileAsync(SYSTEMCTL, ['--user', 'stop', `${unit}.scope`], { env: scopeEnv() }).catch(() => undefined)
}

function runCapped(argv: string[], wallSec: number, unit: string, signal?: AbortSignal): Promise<RvResult & { cancelled: boolean }> {
  return new Promise((resolvePromise, reject) => {
    // The program is the constant SYSTEMD_RUN, never an element of `argv`: the
    // run's own command is in the tail of `argv` (it came over the bridge), and
    // spawn() takes no shell, so every element after it is one literal argument.
    const [bin, ...args] = argv
    if (bin !== SYSTEMD_RUN) { reject(new Error(`sandbox: a layer-2 run starts with ${SYSTEMD_RUN}`)); return }
    // Backstop to the scope's RuntimeMaxSec: the daemon never waits forever.
    const child = spawn(SYSTEMD_RUN, args, { env: scopeEnv(), stdio: ['ignore', 'pipe', 'pipe'], timeout: (wallSec + 30) * 1000, killSignal: 'SIGKILL' })
    let cancelled = false
    const onAbort = (): void => { cancelled = true; void killScope(unit, child) }
    signal?.addEventListener('abort', onAbort, { once: true })
    // An abort between the caller's check and the listener would never fire it.
    if (isAborted(signal)) onAbort()
    const collect = (stream: NodeJS.ReadableStream): (() => string) => {
      const parts: Buffer[] = []
      let size = 0
      let dropped = 0
      stream.on('data', (b: Buffer) => {
        const room = RV_OUTPUT_MAX_BYTES - size
        if (room > 0) { parts.push(b.subarray(0, room)); size += Math.min(room, b.length) }
        dropped += Math.max(0, b.length - Math.max(room, 0))
      })
      return () => Buffer.concat(parts).toString('utf8') + (dropped > 0 ? `\n[rv run: ${dropped} more bytes dropped]\n` : '')
    }
    const stdout = collect(child.stdout)
    const stderr = collect(child.stderr)
    child.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e) })
    child.on('close', (code, sigName) => {
      signal?.removeEventListener('abort', onAbort)
      const sig = sigName === null ? 0 : osConstants.signals[sigName]
      resolvePromise({ code: code ?? 128 + sig, stdout: stdout(), stderr: stderr(), cancelled })
    })
  })
}
