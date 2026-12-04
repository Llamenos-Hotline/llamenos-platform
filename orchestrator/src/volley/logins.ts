/**
 * The volley's own model logins (ruling R31): one private dir per engine
 * under `VOLLEY_LOGINS_DIR`, bound into layer 1 in place of the operator's
 * engine dir, which is never mounted.
 *
 * `rv login <engine>` provisions it ONCE by running the engine's OWN
 * interactive login (`claude auth login`, `kimi login`, `codex login`) with
 * `HOME` pointing at a private staging dir. The volley's login is thereby a
 * separate OAuth grant: it never shares a rotating refresh token with the
 * operator's (kimi rotates its refresh token on every refresh, probed in the
 * task-11 report; a copied login would log one side out). Nothing is copied
 * from the operator's home.
 *
 * After the login, only the engine's minimal login files
 * (sandbox.ts `ENGINE_LOGIN_PATHS`) are kept, sanitised: claude's
 * credentials file keeps only its `claudeAiOauth` login, and kimi's
 * `config.toml` only its provider, model and loop sections (no hooks, MCP
 * servers, plugins or extra skill and agent dirs).
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { VOLLEY_LOGINS_DIR } from '../paths.js'
import { VOLLEY_ENGINES, type VolleyEngine } from './roster.js'
import { ENGINE_LOGIN_PATHS, ENGINE_NOT_LAUNCHABLE, loginDir, loginDirLeftovers } from './sandbox.js'

/** The only `config.toml` tables a volley kimi login keeps (and their sub-tables). */
const KIMI_KEEP_TABLE = /^(providers|models|loop_control)(\.|$)/
/** The only top-level `config.toml` keys it keeps. */
const KIMI_KEEP_KEYS: ReadonlySet<string> = new Set(['default_model', 'default_thinking_effort'])

/**
 * kimi's `config.toml` cut down to what names the model and its provider.
 * Line-based: every table but `KIMI_KEEP_TABLE`'s is dropped, every array of
 * tables (`[[hooks]]` among them) too, and at the top level only
 * `KIMI_KEEP_KEYS`. A multi-line string is refused rather than parsed: a line
 * inside one could pass for a table header.
 */
export function sanitizeKimiConfig(text: string): string {
  const out = ['# Written by `llamenos-fleet rv login kimi`: the provider and model sections of the operator\'s config only.']
  let keep = true
  let topLevel = true
  for (const line of text.split('\n')) {
    if (line.includes('"""') || line.includes("'''")) throw new Error('logins: kimi config.toml has a multi-line string; refusing to guess at its tables')
    const header = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)
    if (header !== null) {
      topLevel = false
      keep = header[1] === '[' && KIMI_KEEP_TABLE.test(header[2] ?? '')
      if (keep) out.push(line)
      continue
    }
    if (topLevel) {
      const key = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1]
      if (key !== undefined && KIMI_KEEP_KEYS.has(key)) out.push(line)
      continue
    }
    if (keep) out.push(line)
  }
  return `${out.join('\n').trimEnd()}\n`
}

/** claude's `.credentials.json` with only its own OAuth login. */
export function sanitizeClaudeCredentials(text: string): string {
  const v: unknown = JSON.parse(text)
  const oauth = typeof v === 'object' && v !== null ? (v as Record<string, unknown>)['claudeAiOauth'] : undefined
  if (typeof oauth !== 'object' || oauth === null) throw new Error('logins: claude .credentials.json has no claudeAiOauth login')
  return `${JSON.stringify({ claudeAiOauth: oauth })}\n`
}

/**
 * Every token string in the volley's login files right now (claude's OAuth
 * access and refresh tokens, kimi's), for the poster's exact-value scan
 * (credential-scan.ts). Read at post time, so a refreshed token is current.
 * Missing or unreadable files contribute nothing.
 */
export function loginSecrets(): string[] {
  const out: string[] = []
  const collect = (v: unknown): void => {
    if (typeof v === 'string') { if (v.length >= 16) out.push(v); return }
    if (typeof v === 'object' && v !== null) for (const x of Object.values(v)) collect(x)
  }
  const read = (f: string): void => {
    try { collect(JSON.parse(readFileSync(f, 'utf8'))) } catch { /* absent or not JSON */ }
  }
  read(join(loginDir('claude'), '.claude/.credentials.json'))
  read(join(loginDir('codex'), '.codex/auth.json'))
  const kimi = join(loginDir('kimi'), '.kimi-code/credentials')
  if (existsSync(kimi)) for (const n of readdirSync(kimi)) read(join(kimi, n))
  return out
}

/** Login files rewritten to their minimal fields after the login, keyed by engine and home-relative path. */
const SANITIZERS: Partial<Record<VolleyEngine, Record<string, (text: string) => string>>> = {
  claude: { '.claude/.credentials.json': sanitizeClaudeCredentials },
  kimi: { '.kimi-code/config.toml': sanitizeKimiConfig },
}

/** Where each engine's binary usually lives on this host; `rv login --bin` overrides it. */
export const DEFAULT_ENGINE_BINS: Readonly<Record<VolleyEngine, string>> = {
  claude: join(homedir(), '.local/bin/claude'),
  kimi: join(homedir(), '.kimi-code/bin/kimi'),
  codex: join(homedir(), '.volta/bin/codex'),
  opencode: join(homedir(), '.bun/bin/opencode'),
}

/**
 * The engine binary's real path, resolved once at config load. The harness
 * refuses a symlinked binary, and `~/.local/bin/claude` is one (to a
 * versioned file), so the resolved target is what gets bound; nothing is
 * followed at bind time. Accepted only as a regular file owned by this user
 * or root and not writable by group or other.
 */
export function resolveEngineBin(engine: VolleyEngine, configured: string): string {
  // Absent: left as configured, so that engine's jobs fail at launch ("not a regular file") instead of the whole daemon at startup.
  if (!existsSync(configured)) return configured
  const real = realpathSync(configured)
  const st = statSync(real)
  if (!st.isFile()) throw new Error(`logins: ${engine} binary ${real} (from ${configured}) is not a regular file`)
  if (st.uid !== (process.getuid?.() ?? 0) && st.uid !== 0) throw new Error(`logins: ${engine} binary ${real} is owned by uid ${st.uid}, not this user or root`)
  if ((st.mode & 0o022) !== 0) throw new Error(`logins: ${engine} binary ${real} is group- or other-writable`)
  return real
}

/** The engine's own interactive login subcommand. */
export const ENGINE_LOGIN_COMMANDS: Readonly<Record<VolleyEngine, readonly string[]>> = {
  claude: ['auth', 'login'],
  kimi: ['login'],
  codex: ['login'],
  opencode: ['auth', 'login'],
}

/**
 * The login's env: `HOME` (and codex's `CODEX_HOME`) at the staging dir, no
 * auto-update or telemetry, and only what the operator's terminal and browser
 * need to finish an OAuth flow. Nothing else of the daemon's env.
 */
function loginEnv(engine: VolleyEngine, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/bin:/bin', LANG: process.env['LANG'] ?? 'C.UTF-8', TERM: process.env['TERM'] ?? 'dumb' }
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'BROWSER']) {
    const v = process.env[k]
    if (v !== undefined) env[k] = v
  }
  if (engine === 'claude') env['DISABLE_AUTOUPDATER'] = '1'
  if (engine === 'kimi') Object.assign(env, { KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_DISABLE_TELEMETRY: '1' })
  if (engine === 'codex') env['CODEX_HOME'] = join(home, '.codex')
  return env
}

/** Throws on any symlink at or under `p`; makes dirs 0700 and files 0600. */
function lockDown(p: string): void {
  const st = lstatSync(p)
  if (st.isSymbolicLink()) throw new Error(`logins: ${p} is a symlink; refusing it as a login file`)
  if (st.isDirectory()) {
    chmodSync(p, 0o700)
    for (const n of readdirSync(p)) lockDown(join(p, n))
  } else if (st.isFile()) {
    chmodSync(p, 0o600)
  } else {
    throw new Error(`logins: ${p} is neither a file nor a directory`)
  }
}

/** Login dirs an engine may leave out; created empty (kimi's refresh-lock dir). */
const CREATE_IF_MISSING: ReadonlySet<string> = new Set(['.kimi-code/oauth'])

/**
 * Keeps only `engine`'s login paths from a login run in `staging`, sanitised
 * and locked down, in `final`: a `keep` dir pruned to its kept files, every
 * other path whole. Throws when a login path is missing (the login did not
 * complete) or a symlink.
 */
function keepLoginFiles(engine: VolleyEngine, staging: string, final: string): string[] {
  const kept: string[] = []
  for (const l of ENGINE_LOGIN_PATHS[engine]) {
    const src = join(staging, l.path)
    const dst = join(final, l.path)
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 })
    if (!existsSync(src)) {
      if (!CREATE_IF_MISSING.has(l.path)) throw new Error(`logins: the ${engine} login wrote no ${l.path}; did it complete?`)
      mkdirSync(dst, { mode: 0o700 })
      continue
    }
    if (lstatSync(src).isSymbolicLink()) throw new Error(`logins: ${src} is a symlink; refusing it as a login file`)
    if (l.keep !== undefined) {
      if (!lstatSync(src).isDirectory()) throw new Error(`logins: ${src} must be a directory`)
      mkdirSync(dst, { mode: 0o700 })
      for (const k of l.keep) {
        if (!existsSync(join(src, k))) throw new Error(`logins: the ${engine} login wrote no ${join(l.path, k)}; did it complete?`)
        renameSync(join(src, k), join(dst, k))
        kept.push(join(l.path, k))
      }
    } else {
      renameSync(src, dst)
      kept.push(l.path)
    }
    lockDown(dst)
  }
  for (const [rel, sanitize] of Object.entries(SANITIZERS[engine] ?? {})) {
    const f = join(final, rel)
    writeFileSync(f, sanitize(readFileSync(f, 'utf8')))
    chmodSync(f, 0o600)
  }
  return kept
}

export interface ProvisionOptions {
  /** The engine binary (default `DEFAULT_ENGINE_BINS[engine]`). */
  bin?: string
  /** How the login's stdio is wired (default: inherited, it is interactive). */
  stdio?: 'inherit' | 'ignore'
}

/**
 * Runs `engine`'s own interactive login against a private staging dir under
 * `VOLLEY_LOGINS_DIR`, keeps only its minimal login files (sanitised) and
 * renames them into place as the engine's dedicated login dir. Refuses when
 * the dedicated dir already exists or the engine is not launchable; leaves
 * nothing behind when the login fails.
 */
export function provisionLogin(engine: VolleyEngine, opts: ProvisionOptions = {}): { dir: string; kept: string[] } {
  const refused = ENGINE_NOT_LAUNCHABLE[engine]
  if (refused !== undefined) throw new Error(`logins: refusing ${engine}: ${refused}`)
  const dest = loginDir(engine)
  if (existsSync(dest)) throw new Error(`logins: ${engine} already has a volley login at ${dest}; delete it first to log in again`)
  const bin = opts.bin ?? DEFAULT_ENGINE_BINS[engine]
  if (!existsSync(bin)) throw new Error(`logins: no ${engine} binary at ${bin} (pass --bin)`)
  mkdirSync(VOLLEY_LOGINS_DIR, { recursive: true, mode: 0o700 })
  chmodSync(VOLLEY_LOGINS_DIR, 0o700)
  // A staging dir an earlier run left (a browser the login started can keep
  // writing its profile into it after the run removed it) goes first.
  for (const name of readdirSync(VOLLEY_LOGINS_DIR)) {
    if (name.startsWith(`.${engine}-login-`) || name.startsWith(`.${engine}-final-`)) removeTree(join(VOLLEY_LOGINS_DIR, name))
  }
  const staging = mkdtempSync(join(VOLLEY_LOGINS_DIR, `.${engine}-login-`))
  const final = mkdtempSync(join(VOLLEY_LOGINS_DIR, `.${engine}-final-`))
  try {
    chmodSync(staging, 0o700)
    chmodSync(final, 0o700)
    const r = spawnSync(bin, [...ENGINE_LOGIN_COMMANDS[engine]], { cwd: staging, env: loginEnv(engine, staging), stdio: opts.stdio ?? 'inherit' })
    if (r.error !== undefined) throw new Error(`logins: could not run ${bin}: ${r.error.message}`)
    if (r.status !== 0) throw new Error(`logins: ${engine} login exited ${String(r.status ?? r.signal)}`)
    const kept = keepLoginFiles(engine, staging, final)
    renameSync(final, dest)
    return { dir: dest, kept }
  } finally {
    removeTree(staging)
    removeTree(final)
  }
}

/**
 * Remove `dir` and everything in it, even what the login left read-only (a
 * browser profile can hold mode 0555 dirs, which `rm -r` cannot empty):
 * every dir under it is made owner-writable first.
 */
function removeTree(dir: string): void {
  if (!existsSync(dir)) return
  const open = (d: string): void => {
    chmodSync(d, 0o700)
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(join(d, e.name))
  }
  if (!lstatSync(dir).isSymbolicLink()) open(dir)
  rmSync(dir, { recursive: true, force: true })
}

/**
 * Removes whatever a job left in `engine`'s login dir beyond its login files
 * (claude's session state, for one). The harness calls it before and after
 * every job, with no other job of that engine running.
 */
export function pruneLoginDir(engine: VolleyEngine): string[] {
  const leftovers = loginDirLeftovers(engine)
  for (const rel of leftovers) rmSync(join(loginDir(engine), rel), { recursive: true, force: true })
  return leftovers
}

const isEngine = (s: string | undefined): s is VolleyEngine => (VOLLEY_ENGINES as readonly (string | undefined)[]).includes(s)

/** `llamenos-fleet rv login <engine> [--bin <path>]`. */
export function runLoginCli(args: string[]): number {
  const engine = args[0]
  const binAt = args.indexOf('--bin')
  const bin = binAt < 0 ? undefined : args[binAt + 1]
  if (!isEngine(engine) || (binAt >= 0 && bin === undefined)) {
    process.stderr.write(`usage: llamenos-fleet rv login <${VOLLEY_ENGINES.join('|')}> [--bin <path>]\n`)
    return 2
  }
  process.stdout.write(`Logging ${engine} in for the review volley (a separate login from yours), into ${loginDir(engine)}.\n`)
  try {
    const { dir, kept } = provisionLogin(engine, bin === undefined ? {} : { bin })
    process.stdout.write(`kept ${kept.join(', ')} in ${dir}\n`)
    return 0
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  }
}
