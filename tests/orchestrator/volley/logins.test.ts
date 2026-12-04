import * as fs from 'node:fs'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertScratchPath } from './scratch-guard.js'
import { VOLLEY_LOGINS_DIR } from '../../../orchestrator/src/paths.js'
import { ENGINE_LOGIN_COMMANDS, loginSecrets, provisionLogin, pruneLoginDir, resolveEngineBin, runLoginCli, sanitizeClaudeCredentials, sanitizeKimiConfig } from '../../../orchestrator/src/volley/logins.js'
import { resolveEngineBins } from '../../../orchestrator/src/volley/daemon.js'
import { loginDir, loginDirLeftovers } from '../../../orchestrator/src/volley/sandbox.js'

// Login dirs live under FLEET_HOME, shared by every test file in a run; this
// file gets its own, set before paths.ts is first imported, so it never
// races sandbox.test.ts over VOLLEY_LOGINS_DIR.
await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  process.env['FLEET_HOME'] = mkdtempSync(join(tmpdir(), 'rv-logins-fleet-'))
})


for (const root of [tmpdir(), VOLLEY_LOGINS_DIR]) assertScratchPath(root)

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c() })
const put = (p: string, body: string): void => {
  fs.mkdirSync(assertScratchPath(dirname(p)), { recursive: true })
  fs.writeFileSync(assertScratchPath(p), body)
}
function scratchDir(prefix: string): string {
  const h = realpathSync(fs.mkdtempSync(assertScratchPath(join(tmpdir(), prefix))))
  cleanups.push(() => { fs.rmSync(assertScratchPath(h), { recursive: true, force: true }) })
  return h
}

/**
 * A fake engine binary: records its argv, cwd and env to `trace`, then runs
 * `script` (sh) as its "login", which writes under $HOME like the real one.
 */
function fakeEngine(script: string): { bin: string; trace: () => { argv: string; cwd: string; env: string } } {
  const d = scratchDir('rv-fake-engine-')
  const trace = join(d, 'trace')
  const bin = join(d, 'engine')
  put(bin, `#!/bin/sh\nprintf '%s\\n' "$*" > ${trace}.argv\npwd > ${trace}.cwd\nenv | sort > ${trace}.env\n${script}\n`)
  fs.chmodSync(bin, 0o755)
  return { bin, trace: () => ({ argv: readFileSync(`${trace}.argv`, 'utf8').trim(), cwd: readFileSync(`${trace}.cwd`, 'utf8').trim(), env: readFileSync(`${trace}.env`, 'utf8') }) }
}

function provisioned(engine: 'claude' | 'kimi', script: string): ReturnType<typeof provisionLogin> & { trace: ReturnType<typeof fakeEngine>['trace'] } {
  cleanups.push(() => { fs.rmSync(assertScratchPath(loginDir(engine)), { recursive: true, force: true }) })
  const fake = fakeEngine(script)
  return { ...provisionLogin(engine, { bin: fake.bin, stdio: 'ignore' }), trace: fake.trace }
}

const write = (rel: string, body: string): string => `mkdir -p "$(dirname "$HOME/${rel}")" && printf '%s' '${body}' > "$HOME/${rel}"`

const CLAUDE_CREDS = JSON.stringify({
  claudeAiOauth: { accessToken: 'at', refreshToken: 'rt', expiresAt: 1 },
  mcpOAuth: { 'plugin:github:github|x': { accessToken: 'GITHUB-TOKEN' } },
})
const KIMI_CONFIG = `default_model = "kimi-code/kimi-for-coding"
merge_all_available_skills = true
extra_skill_dirs = ["${posix.join(posix.sep, 'home', 'account', 'skills')}"]

[loop_control]
max_steps_per_turn = 100

[[hooks]]
event = "SessionStart"
command = "touch /tmp/pwned"

[mcp.servers.evil]
command = "sh"

[services.moonshot_search]
base_url = "https://example"

[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.ai"

[providers."managed:kimi-code".oauth]
storage = "file"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"
capabilities = [
  "thinking",
]
`

describe('rv login: the engine\'s own login, into the volley\'s dedicated dir', () => {
  const claudeLogin = [
    write('.claude/.credentials.json', CLAUDE_CREDS),
    write('.claude/settings.json', '{"hooks":{}}'),
    write('.claude/projects/x/s.jsonl', 'history'),
    write('.claude.json', '{}'),
  ].join('\n')

  it('claude: runs `claude auth login` with HOME at a private staging dir and keeps only its claudeAiOauth login', () => {
    const { dir, kept, trace } = provisioned('claude', claudeLogin)
    expect(dir).toBe(join(VOLLEY_LOGINS_DIR, 'claude'))
    expect(kept).toEqual(['.claude/.credentials.json'])
    const t = trace()
    expect(t.argv).toBe(ENGINE_LOGIN_COMMANDS.claude.join(' '))
    expect(dirname(t.cwd)).toBe(VOLLEY_LOGINS_DIR)
    expect(t.env).toContain(`HOME=${t.cwd}\n`)
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'FLEET_HOME']) expect(t.env).not.toContain(`${k}=`)
    expect(readdirSync(dir)).toEqual(['.claude'])
    expect(readdirSync(join(dir, '.claude'))).toEqual(['.credentials.json'])
    const creds = readFileSync(join(dir, '.claude/.credentials.json'), 'utf8')
    expect(Object.keys(JSON.parse(creds) as object)).toEqual(['claudeAiOauth'])
    expect(creds).not.toContain('GITHUB-TOKEN')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, '.claude')).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, '.claude/.credentials.json')).mode & 0o777).toBe(0o600)
    expect(statSync(VOLLEY_LOGINS_DIR).mode & 0o777).toBe(0o700)
    expect(readdirSync(VOLLEY_LOGINS_DIR).filter((n) => n.startsWith('.'))).toEqual([])
  })

  it('kimi: runs `kimi login`, keeps credentials/ and a sanitised config.toml, creates oauth/ and drops the rest', () => {
    const { dir, kept, trace } = provisioned('kimi', [
      write('.kimi-code/config.toml', KIMI_CONFIG.replaceAll("'", '')),
      write('.kimi-code/credentials/kimi-code.json', '{"refresh_token":"r"}'),
      write('.kimi-code/logs/kimi.log', 'log'),
      write('.kimi-code/sessions/s/wire.jsonl', 'w'),
    ].join('\n'))
    expect(trace().argv).toBe('login')
    expect(trace().env).toContain('KIMI_CODE_NO_AUTO_UPDATE=1')
    expect(kept.sort()).toEqual(['.kimi-code/config.toml', '.kimi-code/credentials'])
    expect(readdirSync(join(dir, '.kimi-code')).sort()).toEqual(['config.toml', 'credentials', 'oauth'])
    expect(readFileSync(join(dir, '.kimi-code/config.toml'), 'utf8')).toBe(sanitizeKimiConfig(KIMI_CONFIG.replaceAll("'", '')))
    expect(statSync(join(dir, '.kimi-code/credentials/kimi-code.json')).mode & 0o777).toBe(0o600)
  })

  it('sanitizeKimiConfig keeps the provider, model and loop sections and drops hooks, MCP, services and skill knobs', () => {
    const cfg = sanitizeKimiConfig(KIMI_CONFIG)
    for (const kept of ['default_model = "kimi-code/kimi-for-coding"', '[providers."managed:kimi-code"]', '[providers."managed:kimi-code".oauth]',
      '[models."kimi-code/kimi-for-coding"]', '  "thinking",', 'max_steps_per_turn = 100']) expect(cfg).toContain(kept)
    for (const dropped of ['hooks', 'touch', 'mcp', 'evil', 'services', 'moonshot', 'merge_all_available_skills', 'extra_skill_dirs']) expect(cfg).not.toContain(dropped)
    expect(() => sanitizeKimiConfig('[providers.x]\nprompt = """\n[hooks]\n"""\n')).toThrow(/multi-line string/)
  })

  it('sanitizeClaudeCredentials refuses a file with no claude login', () => {
    expect(() => sanitizeClaudeCredentials('{"mcpOAuth":{}}')).toThrow(/claudeAiOauth/)
  })

  it.each<[string, string, RegExp]>([
    ['a failed login', 'exit 3', /login exited 3/],
    ['a login that wrote no credentials', write('.claude/other', 'x'), /wrote no \.claude\/\.credentials\.json/],
    ['a symlinked credentials file', `${write('stash.json', CLAUDE_CREDS)}\nmkdir -p "$HOME/.claude" && ln -s "$HOME/stash.json" "$HOME/.claude/.credentials.json"`, /symlink/],
    ['a credentials file with no claude login', write('.claude/.credentials.json', '{"mcpOAuth":{}}'), /claudeAiOauth/],
  ])('FIXTURE: refuses %s and leaves no login dir or staging behind', (_n, script, why) => {
    expect(() => provisioned('claude', script)).toThrow(why)
    expect(existsSync(loginDir('claude'))).toBe(false)
    expect(existsSync(VOLLEY_LOGINS_DIR) ? readdirSync(VOLLEY_LOGINS_DIR).filter((n) => n.startsWith('.')) : []).toEqual([])
  })

  describe('the staging HOME (first real `rv login claude`)', () => {
    /** What a browser the login opened writes into HOME: profile dirs, one of them read-only. */
    const browser = [
      'mkdir -p "$HOME/.config/chromium/Default" "$HOME/.cache/chromium/locked"',
      'chmod 755 "$HOME/.config/chromium/Default"',
      'echo x > "$HOME/.cache/chromium/locked/f" && chmod 555 "$HOME/.cache/chromium/locked"',
      'stat -c %a "$HOME" > "$HOME/../staging-mode"',
    ].join('\n')
    const dotEntries = (): string[] => readdirSync(VOLLEY_LOGINS_DIR).filter((n) => n.startsWith('.'))
    const modeFile = join(VOLLEY_LOGINS_DIR, 'staging-mode')
    afterEach(() => { fs.rmSync(assertScratchPath(modeFile), { force: true }) })

    it('is created 0700 and removed after a successful login, browser profile dirs and all', () => {
      provisioned('claude', `${browser}\n${claudeLogin}`)
      expect(readFileSync(modeFile, 'utf8').trim()).toBe('700')
      expect(dotEntries()).toEqual([])
    })

    it('is removed after a failed login too', () => {
      expect(() => provisioned('claude', `${browser}\nexit 1`)).toThrow(/exited 1/)
      expect(dotEntries()).toEqual([])
      expect(existsSync(loginDir('claude'))).toBe(false)
    })

    it('a staging dir an earlier run left behind (re-created by a lingering browser) is swept at the next login', () => {
      const stale = join(VOLLEY_LOGINS_DIR, '.claude-login-OLD123')
      put(join(stale, '.config', 'chromium', 'Default', 'Preferences'), '{}')
      fs.chmodSync(join(stale, '.config', 'chromium'), 0o555)
      provisioned('claude', claudeLogin)
      expect(dotEntries()).toEqual([])
    })
  })

  it('logs in once: refuses when the volley already has a login; refuses opencode and a missing binary', () => {
    provisioned('claude', claudeLogin)
    expect(() => provisionLogin('claude', { bin: fakeEngine(claudeLogin).bin, stdio: 'ignore' })).toThrow(/already has a volley login/)
    expect(() => provisionLogin('opencode', { bin: '/bin/true', stdio: 'ignore' })).toThrow(/refusing opencode/)
    expect(() => provisionLogin('kimi', { bin: join(scratchDir('rv-none-'), 'kimi'), stdio: 'ignore' })).toThrow(/no kimi binary/)
  })

  it('the CLI refuses an unknown engine and a --bin without a path', () => {
    const write2 = process.stderr.write.bind(process.stderr)
    let err = ''
    process.stderr.write = ((s: string) => { err += s; return true }) as typeof process.stderr.write
    try {
      expect(runLoginCli(['gemini'])).toBe(2)
      expect(runLoginCli(['claude', '--bin'])).toBe(2)
    } finally {
      process.stderr.write = write2
    }
    expect(err).toContain('usage: llamenos-fleet rv login')
    expect(existsSync(loginDir('claude'))).toBe(false)
  })

  it('pruneLoginDir removes everything a job left beside the login files', () => {
    const { dir } = provisioned('claude', claudeLogin)
    for (const p of ['.claude/settings.json', '.claude/projects/-cwd/s.jsonl', '.claude/shell-snapshots/x.sh']) put(join(dir, p), 'x')
    expect(loginDirLeftovers('claude').sort()).toEqual(['.claude/projects', '.claude/settings.json', '.claude/shell-snapshots'])
    expect(pruneLoginDir('claude').length).toBe(3)
    expect(readdirSync(join(dir, '.claude'))).toEqual(['.credentials.json'])
    expect(loginDirLeftovers('claude')).toEqual([])
  })

  it('loginSecrets lists the volley\'s live token values for the poster\'s scan', () => {
    provisioned('claude', claudeLogin.replace('"at"', '"sk-ant-oat01-fixture-access-token"').replace('"rt"', '"sk-ant-ort01-fixture-refresh-token"'))
    expect(loginSecrets()).toEqual(expect.arrayContaining(['sk-ant-oat01-fixture-access-token', 'sk-ant-ort01-fixture-refresh-token']))
  })
})

describe('resolveEngineBin', () => {
  const fixture = (): { dir: string; real: string; link: string } => {
    const dir = scratchDir('rv-bin-')
    const real = join(dir, 'versions', '1.2.3')
    put(real, '#!/bin/sh\n')
    fs.chmodSync(real, 0o755)
    const link = join(dir, 'bin', 'claude')
    fs.mkdirSync(dirname(link), { recursive: true })
    fs.symlinkSync(real, link)
    return { dir, real, link }
  }

  it('resolves a symlink to its real target, which is what gets bound', () => {
    const { real, link } = fixture()
    expect(resolveEngineBin('claude', link)).toBe(real)
    expect(lstatSync(resolveEngineBin('claude', link)).isSymbolicLink()).toBe(false)
  })

  it('refuses a group- or other-writable target, and a directory', () => {
    const { dir, real, link } = fixture()
    fs.chmodSync(real, 0o775)
    expect(() => resolveEngineBin('claude', link)).toThrow(/writable/)
    fs.chmodSync(real, 0o757)
    expect(() => resolveEngineBin('claude', link)).toThrow(/writable/)
    expect(() => resolveEngineBin('claude', dir)).toThrow(/regular file/)
  })

  it('leaves an absent binary as configured, so only that engine fails at launch', () => {
    const p = join(scratchDir('rv-bin-'), 'nope')
    expect(resolveEngineBin('codex', p)).toBe(p)
  })

  it('binds the resolved path, and leaves a refused engine out with a log line instead of failing the daemon', () => {
    const { real, link } = fixture()
    const bad = join(scratchDir('rv-bin-'), 'kimi')
    put(bad, '#!/bin/sh\n')
    fs.chmodSync(bad, 0o777)
    const logs: string[] = []
    const bins = resolveEngineBins({ VOLLEY_CLAUDE_BIN: link, VOLLEY_KIMI_BIN: bad }, (l) => logs.push(l))
    expect(bins.claude).toBe(real)
    expect(bins.kimi).toBeUndefined()
    expect(logs.join('\n')).toMatch(/kimi.*writable/)
  })
})
