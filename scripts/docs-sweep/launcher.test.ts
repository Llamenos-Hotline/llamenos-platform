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
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(import.meta.dir, '..', '..')
const LAUNCHER = readFileSync(join(REPO, 'orchestrator/bin/llamenos-docs-sweep'), 'utf8')
const SERVICE = readFileSync(join(REPO, 'orchestrator/systemd/llamenos-docs-sweep.service'), 'utf8')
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
    for (const v of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN']) expect(LAUNCHER).toContain(`-u ${v}`)
    expect(LAUNCHER).not.toMatch(/^\s*(\.|source)\s+.*llamenos-fleet\/env/m)
    expect(SERVICE).not.toMatch(/^EnvironmentFile=/m)
  })

  test('nothing in the launcher publishes', () => {
    const code = LAUNCHER.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(code).not.toMatch(/\bgit\b[^\n]*\bpush\b/)
    expect(code).not.toMatch(/(^|\s)gh\s/m)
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
})
