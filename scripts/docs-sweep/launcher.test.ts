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
import { PROTECTED, WRITE_ROOTS, editRules, refused } from './write-bound'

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

  test('the session may write the documentation roots and its output directory, nothing else', () => {
    const writes = allowed.filter((x) => /^(Edit|Write|NotebookEdit)\b/.test(x))
    expect(writes.sort()).toEqual([...editRules('/$WT', WRITE_ROOTS), ...editRules('/$OUT', ['*.md'])].sort())
    // The old grant: every Markdown file in the tree, which is also every
    // instruction file the agents load.
    expect(writes.some((t) => /\(\*\*\/\*\.md\)$/.test(t))).toBe(false)
    expect(allowed.some((t) => t === 'Edit' || t === 'Write')).toBe(false)
  })

  test('instruction and policy files are denied at any depth, as the write bound declares', () => {
    expect(denied).toEqual(expect.arrayContaining(editRules('/$WT', PROTECTED)))
    for (const f of ['CLAUDE.md', 'AGENTS.md', '.claude/agents/fragments/_worker-rules.md', '.claude/skills/docs-sweep/SKILL.md']) {
      expect(refused(f)).not.toBeNull()
    }
  })

  test('Agent and Skill are pinned, never open', () => {
    expect(allowed).not.toContain('Agent')
    expect(allowed).not.toContain('Skill')
    expect(allowed.filter((t) => t.startsWith('Agent'))).toEqual(['Agent(general-purpose)'])
    expect(allowed.filter((t) => t.startsWith('Skill'))).toEqual(['Skill(docs-sweep)', 'Skill(docs-sweep *)'])
  })

  test('the launcher refuses to run before any side effect when the sandbox is unavailable', () => {
    const code = LAUNCHER.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    const gate = code.indexOf('docs_sweep_require_sandbox || exit 1')
    expect(gate).toBeGreaterThan(-1)
    for (const sideEffect of ['fetch --quiet', 'worktree add', 'mkdir -p']) expect(code.indexOf(sideEffect)).toBeGreaterThan(gate)
    expect(code).toContain('docs_sweep_build_sandbox || exit 1')
  })

  test('hook config, scripts, the launcher and settings are denied outright', () => {
    for (const p of ['lefthook.yml', '.husky/**', '.githooks/**', 'scripts/**', 'orchestrator/bin/**', '.claude/settings*.json']) {
      expect(denied).toContain(`Edit(${p})`)
      expect(denied).toContain(`Write(${p})`)
    }
    expect(denied).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']))
  })

  test('the prompt follows an end-of-options marker instead of becoming another tool-list value', () => {
    const session = /^session=\(\n([\s\S]*?)^\)/m.exec(LAUNCHER)?.[1]
    const lines = session?.split('\n').map((line) => line.trim()).filter(Boolean)
    expect(lines?.at(-2)).toBe('--')
    expect(lines?.at(-1)).toBe('"$PROMPT"')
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

describe('launcher invocation', () => {
  test('passes the prompt after an option terminator', () => {
    const root = mkdtempSync(join(tmpdir(), 'sweep-launcher-'))
    try {
      const repo = join(root, 'repo')
      const home = join(root, 'home')
      const argsFile = join(root, 'claude-args')
      mkdirSync(join(repo, 'orchestrator/bin'), { recursive: true })
      mkdirSync(join(repo, 'orchestrator/lib'), { recursive: true })
      mkdirSync(join(home, '.local/bin'), { recursive: true })
      copyFileSync(join(REPO, 'orchestrator/bin/llamenos-docs-sweep'), join(repo, 'orchestrator/bin/llamenos-docs-sweep'))
      copyFileSync(SANDBOX_LIB, join(repo, 'orchestrator/lib/docs-sweep-sandbox.sh'))
      writeFileSync(join(home, '.local/bin/claude'), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${argsFile}"\nexit 42\n`)
      chmodSync(join(home, '.local/bin/claude'), 0o755)
      const git = (...args: string[]) => {
        const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stderr: 'pipe' })
        if (r.exitCode !== 0) throw new Error(r.stderr.toString())
      }
      git('init', '-q', '-b', 'main')
      git('add', '.')
      git('commit', '-qm', 'fixture')
      git('init', '--bare', '-q', join(root, 'origin.git'))
      git('remote', 'add', 'origin', join(root, 'origin.git'))
      git('push', '-q', '-u', 'origin', 'main')

      const r = Bun.spawnSync(['bash', join(repo, 'orchestrator/bin/llamenos-docs-sweep')], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, HOME: home, DOCS_SWEEP_NO_BWRAP: '1', DOCS_SWEEP_STATE_DIR: join(root, 'state') },
      })
      expect(r.stderr.toString()).toContain('session exited 42')
      expect(r.exitCode).toBe(42)
      const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)
      expect(args.at(-2)).toBe('--')
      expect(args.at(-1)).toStartWith('Run the docs-sweep skill ')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the write bound (refused paths)', () => {
  test('instruction files are refused at every depth, whatever they are named under', () => {
    for (const f of [
      'CLAUDE.md',
      'AGENTS.md',
      'CLAUDE.local.md',
      'packages/crypto/CLAUDE.md',
      'src/client/lib/api/CLAUDE.md',
      'src/client/lib/api/AGENTS.md',
      'docs/CLAUDE.md',
      'docs/deep/er/AGENTS.md',
      'site/src/content/docs/en/CLAUDE.md',
      '.claude/agents/fragments/_worker-rules.md',
      '.claude/skills/docs-sweep/SKILL.md',
      'apps/x/.claude/anything.md',
      'docs/.claude/anything.md',
      'orchestrator/reviewer-readonly.agent.md',
      'docs/some.agent.md',
      '.github/PULL_REQUEST_TEMPLATE.md',
    ]) {
      expect(refused(f), f).not.toBeNull()
    }
  })

  test('code, config and unlisted Markdown are outside the roots', () => {
    for (const f of ['scripts/docs-sweep/config.ts', 'package.json', 'orchestrator/systemd/llamenos-fleet-watchdog-brief.md', 'apps/worker/NOTES.md', 'CHANGELOG.md', '../etc/passwd', '/etc/passwd']) {
      expect(refused(f), f).not.toBeNull()
    }
  })

  test('the real documentation roots are still writable', () => {
    for (const f of [
      'docs/runbooks/migrations.md',
      'docs/security/DATA_CLASSIFICATION.md',
      'site/src/content/docs/en/deploy/index.md',
      'README.md',
      'apps/ios/README.md',
      'packages/crypto/README.md',
      'deploy/PRODUCTION_CHECKLIST.md',
    ]) {
      expect(refused(f), f).toBeNull()
    }
  })
})

describe('the sandbox fails closed', () => {
  /** Runs a snippet of bash with the sandbox lib sourced and no bwrap on PATH. */
  function withoutBwrap(snippet: string, extra: Record<string, string> = {}) {
    const empty = mkdtempSync(join(tmpdir(), 'no-bwrap-'))
    try {
      const r = Bun.spawnSync(['/bin/bash', '-c', `. "${SANDBOX_LIB}"; ${snippet}`], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: empty, HOME: empty, WT: empty, OUT: empty, STATE: empty, GIT_COMMON: empty, ...extra },
      })
      return { code: r.exitCode ?? -1, stderr: r.stderr.toString(), stdout: r.stdout.toString() }
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  }

  test('no bwrap: the check and the builder both refuse, and the builder leaves no empty sandbox to run', () => {
    const check = withoutBwrap('docs_sweep_require_sandbox')
    expect(check.code).toBe(1)
    expect(check.stderr).toContain('refusing to run the session unsandboxed')
    const build = withoutBwrap('docs_sweep_build_sandbox; echo "rc=$? n=${#sandbox[@]}"; docs_sweep_build_sandbox || echo refused')
    expect(build.stdout).toContain('refused')
    expect(build.stderr).toContain('refusing to run the session unsandboxed')
  })

  test('DOCS_SWEEP_NO_BWRAP=1 is the one explicit, loud opt-out', () => {
    const r = withoutBwrap('docs_sweep_require_sandbox && docs_sweep_build_sandbox && echo "n=${#sandbox[@]}"', { DOCS_SWEEP_NO_BWRAP: '1' })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('n=0')
    expect(r.stderr).toContain('WITHOUT the sandbox')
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
  function inSandbox(probe: string, setup?: (dirs: { home: string; wt: string; gitCommon: string; root: string }) => void) {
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
    setup?.({ home, wt, gitCommon, root })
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

  test('writes to instruction files fail at the mount, whatever the permission rules say', () => {
    const r = inSandbox(
      `for f in CLAUDE.md nested/CLAUDE.md .claude/agents/fragments/_worker-rules.md .claude/new.md docs/a.md "$HOME/.claude/CLAUDE.md" "$HOME/.claude/settings.json" "$HOME/.claude/skills/s.md" "$HOME/.claude/projects/state.jsonl"; do
        if { echo x >> "$f"; } 2>/dev/null; then echo "WRITABLE $f"; else echo "READONLY $f"; fi
      done`,
      ({ home, wt }) => {
        mkdirSync(join(wt, 'nested'), { recursive: true })
        mkdirSync(join(wt, 'docs'), { recursive: true })
        mkdirSync(join(wt, '.claude/agents/fragments'), { recursive: true })
        writeFileSync(join(wt, 'CLAUDE.md'), 'c\n')
        writeFileSync(join(wt, 'nested/CLAUDE.md'), 'c\n')
        writeFileSync(join(wt, '.claude/agents/fragments/_worker-rules.md'), 'c\n')
        writeFileSync(join(wt, 'docs/a.md'), 'c\n')
        mkdirSync(join(home, '.claude/skills'), { recursive: true })
        mkdirSync(join(home, '.claude/projects'), { recursive: true })
        writeFileSync(join(home, '.claude/CLAUDE.md'), 'c\n')
        writeFileSync(join(home, '.claude/settings.json'), '{}')
        writeFileSync(join(home, '.claude/skills/s.md'), 'c\n')
      },
    )
    expect(r.code).toBe(0)
    const seen = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split(' ')).map(([k, f]) => [f.replace(/^.*\/\.claude\//, '~/.claude/'), k]))
    expect(seen).toEqual({
      'CLAUDE.md': 'READONLY',
      'nested/CLAUDE.md': 'READONLY',
      '.claude/agents/fragments/_worker-rules.md': 'READONLY',
      '.claude/new.md': 'READONLY',
      'docs/a.md': 'WRITABLE',
      '~/.claude/CLAUDE.md': 'READONLY',
      '~/.claude/settings.json': 'READONLY',
      '~/.claude/skills/s.md': 'READONLY',
      // Claude's own state must stay writable or the CLI cannot run.
      '~/.claude/projects/state.jsonl': 'WRITABLE',
    })
  })

  test('a commit still works inside the sandbox, and the shared git dir\u2019s hooks and config are read-only', () => {
    const git = (cwd: string, ...a: string[]) => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    }
    const r = inSandbox(
      `echo '# n' > docs/new.md && git add docs/new.md && git -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@example.invalid commit --no-verify -qm sweep && echo COMMITTED
      for f in hooks/pre-commit config; do
        if { echo x >> "$GIT_COMMON/$f"; } 2>/dev/null; then echo "WRITABLE $f"; else echo "READONLY $f"; fi
      done
      if { echo x >> "$GIT_COMMON/info/exclude"; } 2>/dev/null; then echo "WRITABLE info/exclude"; fi`,
      ({ wt, gitCommon, root }) => {
        rmSync(gitCommon, { recursive: true, force: true })
        rmSync(wt, { recursive: true, force: true })
        const main = join(root, 'repo')
        git(main, 'init', '-q', '-b', 'main')
        writeFileSync(join(main, 'f'), 'x')
        git(main, 'add', 'f')
        git(main, 'commit', '-qm', 'first')
        git(main, 'worktree', 'add', '-q', '-b', 'docs/sweep', wt)
        mkdirSync(join(wt, 'docs'), { recursive: true })
        writeFileSync(join(gitCommon, 'hooks/pre-commit'), '#!/bin/sh\n')
      },
    )
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain('COMMITTED')
    expect(r.stdout).toContain('READONLY hooks/pre-commit')
    expect(r.stdout).toContain('READONLY config')
    expect(r.stdout).toContain('WRITABLE info/exclude')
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
    copyFileSync(join(import.meta.dir, 'write-bound.ts'), join(root, 'scripts/docs-sweep/write-bound.ts'))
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
    // The skill's rule for an output directory inside the worktree: excluded, never committed.
    writeFileSync(join(root, '.git/info/exclude'), '.out\n')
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
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(join(root, 'docs/my notes.md'), '# n\n')
    const ok = run('commit', join(out, 'msg.md'))
    expect(ok.code).toBe(0)
    const tracked = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: root }).stdout.toString().split('\0')
    expect(tracked).toContain('docs/my notes.md')

    writeFileSync(join(root, 'my code.ts'), 'x\n')
    const refused = run('commit', join(out, 'msg.md'))
    expect(refused.code).toBe(2)
    expect(refused.out).toContain('my code.ts')
  })

  test('commit refuses a write to instruction files that got past every other layer', () => {
    const { root, out, run } = repo()
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'msg.md'), 'docs: sneaky\n')
    const commits = () => Bun.spawnSync(['git', 'rev-list', '--count', 'HEAD'], { cwd: root }).stdout.toString().trim()
    const tracked = ['CLAUDE.md', 'packages/crypto/CLAUDE.md', '.claude/agents/fragments/_worker-rules.md', 'AGENTS.md']
    for (const f of tracked) {
      mkdirSync(join(root, f, '..'), { recursive: true })
      writeFileSync(join(root, f), 'original\n')
    }
    Bun.spawnSync(['git', 'add', '-A'], { cwd: root })
    Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'instructions', '--no-verify'], { cwd: root })
    expect(commits()).toBe('2')

    for (const f of tracked) {
      writeFileSync(join(root, f), 'rewritten\n')
      // A legitimate doc edit alongside must not smuggle it through.
      mkdirSync(join(root, 'docs'), { recursive: true })
      writeFileSync(join(root, 'docs/ok.md'), '# ok\n')
      const r = run('commit', join(out, 'msg.md'))
      expect(r.code, f).toBe(2)
      expect(r.out, f).toContain(f)
      expect(commits(), f).toBe('2')
      Bun.spawnSync(['git', 'checkout', '--', f], { cwd: root })
      rmSync(join(root, 'docs'), { recursive: true, force: true })
    }

    // New instruction files, at the root and nested.
    writeFileSync(join(root, 'src-CLAUDE.md'), 'x\n')
    expect(run('commit', join(out, 'msg.md')).code).toBe(2)
    rmSync(join(root, 'src-CLAUDE.md'))
    mkdirSync(join(root, 'sub'), { recursive: true })
    writeFileSync(join(root, 'sub/CLAUDE.md'), 'x\n')
    expect(run('commit', join(out, 'msg.md')).code).toBe(2)
    rmSync(join(root, 'sub'), { recursive: true })

    // The control: a real documentation edit alone is committed.
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(join(root, 'docs/ok.md'), '# ok\n')
    const ok = run('commit', join(out, 'msg.md'))
    expect(ok.code).toBe(0)
    expect(commits()).toBe('3')
  })
})
