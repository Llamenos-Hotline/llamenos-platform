// @suite: repo
/**
 * The release gate end to end (#3496): the commit TYPE decides what is published and
 * what bumps the version, and the gate judges the type against the diff.
 *
 *   bun test scripts/release/notes-scope.cli.test.ts
 *
 * Each case is a real git repository holding a copy of the script and knope.toml, and
 * only the command line is used, so the cases say what the gate does and nothing about
 * how. Every one of them fails against the scope-based gate this replaced.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const repos: string[] = []
// Without GIT_*: run from a git hook, an inherited GIT_DIR would aim the fixture at this repository.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
afterAll(() => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true })
})

interface Verdict {
  /** How many release-note entries the commit produces: 0 is "left out". */
  admitted: number
  /** The pull-request gate, run on the title the squash commit would carry. */
  pr: { passed: boolean; output: string }
  /** The release-time gate, run on the merged commit. */
  release: { passed: boolean; output: string }
  /** The "left out of these notes" section of the release PR body. */
  excluded: string
}

/** One commit titled `title`, changing `paths`, on top of release v0.1.0. */
function judge(title: string, paths: readonly string[], body = ''): Verdict {
  const dir = mkdtempSync(join(tmpdir(), 'notes-gate-'))
  repos.push(dir)
  const run = (cmd: string[], env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(cmd, { cwd: dir, env: { ...ENV, ...env }, stderr: 'pipe' })
    return { passed: r.exitCode === 0, stdout: r.stdout.toString(), output: r.stdout.toString() + r.stderr.toString() }
  }
  const git = (...args: string[]): void => {
    const r = run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args])
    if (!r.passed) throw new Error(`git ${args.join(' ')}: ${r.output}`)
  }
  mkdirSync(join(dir, 'scripts/release'), { recursive: true })
  copyFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), join(dir, 'scripts/release/notes-scope.ts'))
  copyFileSync(join(ROOT, 'knope.toml'), join(dir, 'knope.toml'))
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'chore: base')
  git('tag', 'v0.1.0')
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), 'changed\n')
  }
  git('add', '.')
  git('commit', '-q', '-m', body === '' ? title || 'wip' : `${title}\n\n${body}`)

  const script = (...args: string[]) => run(['bun', 'scripts/release/notes-scope.ts', ...args], { PR_TITLE: title, PR_BODY: body })
  return {
    admitted: Number(script('admitted', 'v0.1.0', 'HEAD').stdout.trim()),
    pr: script('check-pr', 'v0.1.0', 'HEAD'),
    release: script('check', 'v0.1.0', 'HEAD'),
    excluded: script('excluded', 'v0.1.0', 'HEAD').stdout,
  }
}

// The real file lists of the three commits that blocked release #3492.
const D9187BC9F = ['.env.example', '.github/workflows/ci.yml', 'deploy/PRODUCTION_CHECKLIST.md', 'deploy/docker/.env.example', 'deploy/docker/docker-compose.yml', 'deploy/docker/first-run.sh', 'deploy/docker/tests/no-default-secrets.test.ts', 'docs/QUICKSTART.md']
const C181A2A2C = ['.claude/skills/docs-sweep/SKILL.md', 'orchestrator/README.md', 'orchestrator/bin/llamenos-docs-sweep', 'orchestrator/systemd/llamenos-docs-sweep.timer', 'scripts/docs-sweep/config.ts', 'scripts/docs-sweep/sweep-tool.sh']
const BD01568D9 = ['tests/api-helpers.ts', 'tests/browser-device-key-guard.test.ts', 'tests/steps/admin/roles-extended-steps.ts', 'tests/voice-desktop.spec.ts']

describe('the three commits that blocked #3492', () => {
  test('d9187bc9f fix(infra) on the deploy files is a correct `fix`: published, and neither gate objects', () => {
    const v = judge('fix(infra): deploy SIGNAL_NOTIFIER_AT_REST_SECRET; pin every variable the notifier reads', D9187BC9F)
    expect(v.admitted).toBe(1)
    expect(v.pr.passed).toBe(true)
    expect(v.release.passed).toBe(true)
  })

  test('c181a2a2c feat(docs-sweep) is tooling typed `feat`: out, and refused on the PR naming `chore`', () => {
    const v = judge('feat(docs-sweep): weekly documentation sweep tooling (not installed)', C181A2A2C)
    expect(v.admitted).toBe(0)
    expect(v.pr.passed).toBe(false)
    expect(v.pr.output).toContain('changes nothing that ships')
    expect(v.pr.output).toContain('Use `chore`')
    // Already merged, it cannot inflate anything, so it does not block a release.
    expect(v.release.passed).toBe(true)
  })

  test('bd01568d9 fix(test) is a test typed `fix`: out, and refused on the PR naming `test`', () => {
    const v = judge('fix(test): register the key a browser-signed-in volunteer actually holds', BD01568D9)
    expect(v.admitted).toBe(0)
    expect(v.pr.passed).toBe(false)
    expect(v.pr.output).toContain('Use `test`')
  })
})

describe('the type decides; the scope is only a location', () => {
  // The titles that needed a hand correction in one day, plus a scope nobody has used.
  test.each(['phone', 'infra', 'users', 'fleet', 'a-brand-new-area'])('fix(%s) on shipping code is published with no title correction', (scope) => {
    const v = judge(`fix(${scope}): refuse a phone the hotline cannot dial`, ['apps/worker/lib/phone.ts'])
    expect(v.admitted).toBe(1)
    expect(v.pr.passed).toBe(true)
    expect(v.release.passed).toBe(true)
  })

  test('a `chore` that changes shipped code is refused on both gates, naming the file and the types to use', () => {
    const v = judge('chore(worker): add a retry to the call router', ['apps/worker/lib/call-router.ts'])
    expect(v.admitted).toBe(0)
    for (const gate of [v.pr, v.release]) {
      expect(gate.passed).toBe(false)
      expect(gate.output).toContain('`apps/worker/lib/call-router.ts`')
      expect(gate.output).toContain('`fix` or `feat`')
    }
    expect(v.excluded).toContain('chore(worker): add a retry to the call router')
  })

  test('a `feat` that changes only CI is refused on the PR: it would inflate the version', () => {
    const v = judge('feat(ci): cache the Gradle build', ['.github/workflows/ci.yml'])
    expect(v.admitted).toBe(0)
    expect(v.pr.passed).toBe(false)
    expect(v.pr.output).toContain('Use `ci`')
  })

  test('a `test` commit is out by convention, and refused when it carries a product fix', () => {
    const testsOnly = judge('test(calls): routing BDD drives the signed webhook chain', ['tests/steps/calls.ts'])
    expect([testsOnly.admitted, testsOnly.pr.passed, testsOnly.release.passed]).toEqual([0, true, true])

    const carrying = judge('test(calls): routing BDD; fixes per-hub webhook auth', ['tests/steps/calls.ts', 'apps/worker/routes/telephony.ts'])
    expect(carrying.admitted).toBe(0)
    expect(carrying.pr.passed).toBe(false)
    expect(carrying.release.passed).toBe(false)
  })

  test.each([
    ['chore(fleet)!: drop the v1 envelope', ''],
    ['chore(fleet): tidy', 'BREAKING CHANGE: the env var is renamed'],
  ])('a breaking marker is published whatever the type and scope: %s %s', (title, body) => {
    const v = judge(title, ['apps/worker/lib/envelope.ts'], body)
    expect(v.admitted).toBe(1)
    expect(v.pr.passed).toBe(true)
    expect(v.release.passed).toBe(true)
  })

  test('a commit whose every path is tests or CI is out under any shipping type, and listed as left out', () => {
    const v = judge('fix(ios): flaky XCUITest', ['apps/ios/Tests/UI/FooTests.swift', '.github/workflows/ios-e2e.yml'])
    expect(v.admitted).toBe(0)
    expect(v.excluded).toContain('fix(ios): flaky XCUITest')
    expect(v.pr.passed).toBe(false)
    expect(v.release.passed).toBe(true)
  })
})

describe('the gate cannot pass on a title it cannot read', () => {
  test.each([
    ['', 'no title'],
    ['Fix the thing', 'is not `type(scope): description`'],
    ['deploy: delete the dead Dockerfile', '`deploy` is not a commit type'],
  ])('%j is refused', (title, reason) => {
    const v = judge(title, ['apps/worker/lib/x.ts'])
    expect(v.pr.passed).toBe(false)
    expect(v.pr.output).toContain(reason)
  })
})

/**
 * The pull-request workflow checks out the BASE and runs the script it finds there; the PR head
 * is only a ref to judge (#3535). Running the head's copy failed with a usage error on any branch
 * cut before `check-pr` existed, and let a branch that edited the checker rule on itself.
 */
describe('the checker comes from the base, never from the branch it judges', () => {
  const OLD_CHECKER = "console.error('usage: bun scripts/release/notes-scope.ts excluded <from-ref> [<to-ref>]'); process.exit(2)\n"
  const DISARMED_CHECKER = 'process.exit(0)\n'

  /**
   * A branch cut when the checker was `branchChecker`, changing `paths`, while `main` has since moved
   * on to the current script. Judged the way the workflow does: from main's checkout, the branch by ref.
   */
  function judgeBranch(branchChecker: string, title: string, paths: readonly string[]): { passed: boolean; output: string } {
    const dir = mkdtempSync(join(tmpdir(), 'notes-gate-base-'))
    repos.push(dir)
    const run = (cmd: string[], env: Record<string, string> = {}) => {
      const r = Bun.spawnSync(cmd, { cwd: dir, env: { ...ENV, ...env }, stderr: 'pipe' })
      return { passed: r.exitCode === 0, stdout: r.stdout.toString(), output: r.stdout.toString() + r.stderr.toString() }
    }
    const git = (...args: string[]): void => {
      const r = run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args])
      if (!r.passed) throw new Error(`git ${args.join(' ')}: ${r.output}`)
    }
    const write = (path: string, content: string): void => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    git('init', '-q', '-b', 'main')
    write('scripts/release/notes-scope.ts', OLD_CHECKER)
    copyFileSync(join(ROOT, 'knope.toml'), join(dir, 'knope.toml'))
    git('add', '.')
    git('commit', '-q', '-m', 'chore: the checker before check-pr existed')
    git('checkout', '-q', '-b', 'pr')
    write('scripts/release/notes-scope.ts', branchChecker)
    for (const path of paths) write(path, 'changed\n')
    git('add', '.')
    git('commit', '-q', '-m', title)
    git('checkout', '-q', 'main')
    copyFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), join(dir, 'scripts/release/notes-scope.ts'))
    git('add', '.')
    git('commit', '-q', '-m', 'chore: main gains check-pr')
    return run(['bun', 'scripts/release/notes-scope.ts', 'check-pr', 'main', 'pr'], { PR_TITLE: title, PR_BODY: '' })
  }

  test('a branch cut before check-pr existed gets a verdict, not a usage error', () => {
    const v = judgeBranch(OLD_CHECKER, 'fix(infra): refuse a phone the hotline cannot dial', ['apps/worker/lib/phone.ts'])
    expect(v.passed).toBe(true)
    expect(v.output).not.toContain('usage:')
  })

  test('the same old branch is still refused for a scope violation, and the file is named', () => {
    const v = judgeBranch(OLD_CHECKER, 'chore(worker): add a retry to the call router', ['apps/worker/lib/call-router.ts'])
    expect(v.passed).toBe(false)
    expect(v.output).not.toContain('usage:')
    expect(v.output).toContain('`apps/worker/lib/call-router.ts`')
  })

  test('a branch that replaces the checker with one that always passes is still refused', () => {
    const v = judgeBranch(DISARMED_CHECKER, 'chore(worker): add a retry to the call router', ['apps/worker/lib/call-router.ts'])
    expect(v.passed).toBe(false)
    expect(v.output).toContain('`apps/worker/lib/call-router.ts`')
  })
})
