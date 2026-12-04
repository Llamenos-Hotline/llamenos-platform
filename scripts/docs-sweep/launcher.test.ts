// @suite: repo
/**
 * The headless docs sweep reads repo content that could carry injected
 * instructions, so its tool grants are its whole boundary. These tests pin
 * that boundary: the launcher's allow and deny lists, the environment it
 * strips, and the behaviour of the one shell command the session may run
 * (scripts/docs-sweep/sweep-tool.sh), exercised in throwaway repositories.
 * Git runs only inside tests, never at module scope.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(import.meta.dir, '..', '..')
const LAUNCHER = readFileSync(join(REPO, 'orchestrator/bin/llamenos-docs-sweep'), 'utf8')
const HAS_BWRAP = Bun.spawnSync(['bwrap', '--ro-bind', '/', '/', 'true'], { stderr: 'pipe' }).exitCode === 0
const SERVICE = readFileSync(join(REPO, 'orchestrator/systemd/llamenos-docs-sweep.service'), 'utf8')
const SANDBOX_LIB = join(REPO, 'orchestrator/lib/docs-sweep-sandbox.sh')
const TOOL = join(import.meta.dir, 'sweep-tool.sh')

/** The quoted entries of a bash array literal `NAME=( … )` in the launcher. */
function bashArray(name: string): string[] {
  const m = new RegExp(`^${name}=\\(\\n([\\s\\S]*?)^\\)`, 'm').exec(LAUNCHER)
  if (!m) throw new Error(`no ${name}=( … ) in the launcher`)
  return [...m[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((x) => x[1] ?? x[2])
}

describe('launcher grants', () => {
  const allowed = bashArray('ALLOWED_TOOLS')
  const denied = bashArray('DISALLOWED_TOOLS')

  test('the only shell grant is the fixed sweep tool', () => {
    expect(allowed.filter((t) => t.startsWith('Bash'))).toEqual(['Bash(bash scripts/docs-sweep/sweep-tool.sh:*)'])
  })

  test('the session may write Markdown only', () => {
    for (const t of allowed.filter((x) => /^(Edit|Write|NotebookEdit)\b/.test(x))) expect(t).toMatch(/\*\.md\)$/)
    expect(allowed.some((t) => t === 'Edit' || t === 'Write')).toBe(false)
  })

  test('hook config, scripts, the launcher and settings are denied outright', () => {
    for (const p of ['lefthook.yml', '.husky/**', '.githooks/**', 'scripts/**', 'orchestrator/bin/**', '.claude/settings*.json']) {
      expect(denied).toContain(`Edit(${p})`)
      expect(denied).toContain(`Write(${p})`)
    }
    expect(denied).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']))
  })

  test('the session runs in dontAsk mode without forge credentials or fleet secrets', () => {
    expect(LAUNCHER).toContain('--permission-mode dontAsk')
    const lib = readFileSync(SANDBOX_LIB, 'utf8')
    for (const v of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN']) expect(lib).toContain(`-u ${v}`)
    expect(LAUNCHER).not.toMatch(/^\s*(\.|source)\s+.*llamenos-fleet\/env/m)
    expect(SERVICE).not.toMatch(/^EnvironmentFile=/m)
  })

  test('nothing in the launcher publishes', () => {
    const code = LAUNCHER.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(code).not.toMatch(/\bgit\b[^\n]*\bpush\b/)
    expect(code).not.toMatch(/(^|\s)gh\s/m)
  })
})

describe.skipIf(!HAS_BWRAP)('sandbox reachability (needs a working bwrap)', () => {
  const temps: string[] = []
  afterEach(() => {
    for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true })
  })

  /** What each path-valued DOCS_SWEEP_* variable must be inside the sandbox. */
  const EXPECTED: Record<string, { kind: 'file' | 'dir'; writable: boolean }> = {
    DOCS_SWEEP_STATE: { kind: 'file', writable: false },
    DOCS_SWEEP_OUT: { kind: 'dir', writable: true },
    DOCS_SWEEP_WORKTREE: { kind: 'dir', writable: true },
  }

  /** Runs the launcher's real sandbox and env argv (the sourced lib) around a probe script. */
  function inSandbox(probe: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sweep-sandbox-')))
    temps.push(root)
    const home = join(root, 'home')
    for (const d of ['.claude', '.bun', '.local/bin', '.local/share/claude']) mkdirSync(join(home, d), { recursive: true })
    writeFileSync(join(home, '.claude.json'), '{}')
    const stateDir = join(root, 'state')
    const wt = join(stateDir, 'worktrees/d')
    const out = join(stateDir, 'runs/d')
    const gitCommon = join(root, 'repo/.git')
    for (const d of [wt, out, gitCommon]) mkdirSync(d, { recursive: true })
    const state = join(stateDir, 'state.json')
    const content = JSON.stringify({ version: 1, lastSweep: { commit: 'abc', at: 't', deepDive: 'rotation-x' }, history: [] })
    writeFileSync(state, content)
    const script = `. "$SANDBOX_LIB"; docs_sweep_build_env; docs_sweep_build_sandbox
      [ \${#sandbox[@]} -gt 0 ] || { echo no-sandbox >&2; exit 90; }
      cd "$WT" && "\${sandbox[@]}" "\${clean_env[@]}" bash -c "$PROBE"`
    const r = Bun.spawnSync(['bash', '-c', script], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { PATH: process.env.PATH ?? '', HOME: home, WT: wt, OUT: out, STATE: state, GIT_COMMON: gitCommon, SANDBOX_LIB, PROBE: probe },
    })
    return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), state, content }
  }

  test('the sweep state the session is told to read is the launcher’s file, and read-only', () => {
    const r = inSandbox('cat "$DOCS_SWEEP_STATE"; if { echo x >> "$DOCS_SWEEP_STATE"; } 2>/dev/null; then echo WRITABLE; fi')
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain(r.content)
    expect(r.stdout).not.toContain('WRITABLE')
    expect(readFileSync(r.state, 'utf8')).toBe(r.content)
  })

  test('every path variable passed into the session exists inside it with the expected writability', () => {
    const r = inSandbox(`for v in $(compgen -e | grep '^DOCS_SWEEP_'); do
      p="\${!v}"; k=other; [ -f "$p" ] && k=file; [ -d "$p" ] && k=dir
      w=ro; if [ "$k" = dir ]; then t="$p/.probe.$$"; touch "$t" 2>/dev/null && { w=rw; rm -f "$t"; }
      elif [ "$k" = file ]; then [ -w "$p" ] && ( : >> "$p" ) 2>/dev/null && w=rw; fi
      echo "$v $k $w"; done`)
    expect(r.code).toBe(0)
    const seen = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split(' ')).map(([v, k, w]) => [v, { kind: k, writable: w === 'rw' }]))
    // A new path variable must be given an expectation (and a bind in the lib).
    expect(Object.keys(seen).sort()).toEqual(Object.keys(EXPECTED).sort())
    expect(seen).toEqual(EXPECTED)
    expect(readFileSync(r.state, 'utf8')).toBe(r.content)
  })
})

describe('sweep-tool.sh', () => {
  const temps: string[] = []
  afterEach(() => {
    for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true })
  })

  /** A throwaway repo with the tool at its own path, one commit, and an output dir. */
  function repo(): { root: string; out: string; run: (...args: string[]) => { code: number; out: string } } {
    const root = mkdtempSync(join(tmpdir(), 'sweep-tool-'))
    temps.push(root)
    const out = join(root, '.out')
    mkdirSync(join(root, 'scripts/docs-sweep'), { recursive: true })
    copyFileSync(TOOL, join(root, 'scripts/docs-sweep/sweep-tool.sh'))
    writeFileSync(join(root, 'README.md'), '# r\n')
    writeFileSync(join(root, 'code.ts'), 'x\n')
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    }
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-qm', 'first')
    // A planted hook, by both routes: it must never run.
    const hook = join(root, '.git/hooks/pre-commit')
    writeFileSync(hook, `#!/bin/sh\ntouch "${join(root, 'HOOK_RAN')}"\nexit 1\n`)
    chmodSync(hook, 0o755)
    git('config', 'core.hooksPath', '.git/hooks')
    const run = (...args: string[]) => {
      const r = Bun.spawnSync(['bash', 'scripts/docs-sweep/sweep-tool.sh', ...args], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, DOCS_SWEEP_OUT: out, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
      })
      return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() }
    }
    return { root, out, run }
  }

  test('option-shaped arguments are refused, never passed to git', () => {
    const { root, run } = repo()
    expect(run('diff', '--output=leak.txt').code).toBe(2)
    expect(run('show', '--ext-diff').code).toBe(2)
    expect(run('show', 'HEAD').code).toBe(2)
    expect(run('log', '5', '--output=leak.txt').code).toBe(2)
    expect(run('diff', '../outside').code).toBe(2)
    expect(run('frobnicate').code).toBe(2)
    expect(existsSync(join(root, 'leak.txt'))).toBe(false)
  })

  test('log -S text is one argument: a flag-shaped search writes nothing', () => {
    const { root, run } = repo()
    expect(run('log-s', '--output=leak.txt').code).toBe(0)
    expect(existsSync(join(root, 'leak.txt'))).toBe(false)
  })

  test('commit takes Markdown only, a message from the output dir, and never runs hooks', () => {
    const { root, out, run } = repo()
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'msg.md'), 'docs: fix\n')
    writeFileSync(join(root, 'outside-msg.md'), 'docs: fix\n')
    writeFileSync(join(root, 'README.md'), '# fixed\n')

    expect(run('commit', join(root, 'outside-msg.md')).out).toContain('must be inside')
    rmSync(join(root, 'outside-msg.md'))

    writeFileSync(join(root, 'code.ts'), 'y\n')
    const refused = run('commit', join(out, 'msg.md'))
    expect(refused.code).toBe(2)
    expect(refused.out).toContain('code.ts')

    Bun.spawnSync(['git', 'checkout', '--', 'code.ts'], { cwd: root })
    const ok = run('commit', join(out, 'msg.md'))
    expect(ok.code).toBe(0)
    expect(ok.out).toContain('docs: fix')
    expect(existsSync(join(root, 'HOOK_RAN'))).toBe(false)
  })

  test('commit handles Markdown names with spaces and refuses a non-Markdown one with spaces', () => {
    const { root, out, run } = repo()
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'msg.md'), 'docs: spaces\n')
    writeFileSync(join(root, 'my notes.md'), '# n\n')
    const ok = run('commit', join(out, 'msg.md'))
    expect(ok.code).toBe(0)
    const tracked = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: root }).stdout.toString().split('\0')
    expect(tracked).toContain('my notes.md')

    writeFileSync(join(root, 'my code.ts'), 'x\n')
    const refused = run('commit', join(out, 'msg.md'))
    expect(refused.code).toBe(2)
    expect(refused.out).toContain('my code.ts')
  })
})
