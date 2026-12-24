// @suite: repo
/**
 * `bun run prepush` (#4058): each of the four PR-head failures that cost reviewed PRs a round on
 * 2026-12-24 makes the command fail, with the fix named. Synthetic inputs only: file lists, flags
 * and a scratch git repository, never the live branch.
 *
 *   bun test scripts/prepush.test.ts
 *
 * What is real and what is not: the flags come from the real `detect-changed-platforms.sh`, run as a
 * process on a synthetic file list, so a check is selected exactly when CI would schedule it. The
 * title check is run for real, in a scratch repository, because `notes-scope.ts` takes its refs from
 * the working directory. The i18n and orchestrator checks measure the live checkout, so for those the
 * command line is planned for real and its exit status is supplied; the suites behind them have
 * their own tests.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../tests/helpers/tmp'
import { parseFlags, planChecks, resolveTitle, runChecks, type Check } from './prepush'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..')
// Without GIT_*: run from a git hook, an inherited GIT_DIR would aim the fixture at this repository.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

const flagsFor = (changedFiles: readonly string[]) => {
  const r = Bun.spawnSync(['bash', '.github/scripts/detect-changed-platforms.sh'], { cwd: ROOT, stdin: Buffer.from(changedFiles.join('\n') + '\n'), stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return parseFlags(r.stdout.toString())
}

const plan = (changedFiles: readonly string[], title = 'ci(tooling): x') =>
  planChecks({ changedFiles, flags: flagsFor(changedFiles), title, bodyFile: '/dev/null' })
const names = (checks: readonly Check[]) => checks.map((c) => c.name)

/** Runs the plan with exactly `failing` failing, and returns what the command reported. */
function runFailing(checks: readonly Check[], failing: string) {
  const log: string[] = []
  const { failed } = runChecks(checks, (c) => (c.name === failing ? 1 : 0), (line) => log.push(line))
  return { failed: names(failed), log: log.join('\n') }
}

const LOCALE = 'packages/i18n/locales/de.json'
const NEW_SCRIPT = 'scripts/ci/new-check.sh'

describe('which checks a branch gets', () => {
  test('a locale change runs both i18n gates', () => {
    expect(names(plan([LOCALE]))).toEqual(expect.arrayContaining(['i18n:untranslated', 'i18n:validate:all']))
  })

  test('a change to no locale runs neither', () => {
    expect(names(plan(['apps/worker/lib/phone.ts'])).filter((n) => n.startsWith('i18n'))).toEqual([])
  })

  test('a new CI script runs the wide audits (ci-tooling-inputs, ios-isolation)', () => {
    expect(names(plan([NEW_SCRIPT]))).toContain('orchestrator audits (fleet-wide)')
  })

  test('a workflow change runs the audits, wide and narrow', () => {
    expect(names(plan(['.github/workflows/ci.yml']))).toEqual(expect.arrayContaining(['orchestrator audits (fleet-wide)', 'orchestrator audits (fleet-narrow)']))
  })

  test('a product-only change runs the wide audits (as backend-unit does) but not the narrow group', () => {
    const got = names(plan(['apps/worker/lib/phone.ts']))
    expect(got).toContain('orchestrator audits (fleet-wide)')
    expect(got).not.toContain('orchestrator audits (fleet-narrow)')
  })

  test('a docs-only change runs no orchestrator audit', () => {
    expect(names(plan(['README.md'])).filter((n) => n.startsWith('orchestrator'))).toEqual([])
  })

  test('fleet input that is markdown still runs the audits that read it', () => {
    expect(names(plan(['.claude/agents/fragments/backend-supervisor.md.source', 'docs/protocol/PROTOCOL.md']))).toContain('orchestrator audits (fleet-narrow)')
  })

  test('the title is judged on every branch', () => {
    expect(names(plan(['README.md']))).toContain('release-notes scope (PR title)')
  })

  test('a flag the detector did not emit runs its check: a skip is only ever the detector saying false', () => {
    const got = names(planChecks({ changedFiles: ['README.md'], flags: new Map(), title: 't', bodyFile: '/dev/null' }))
    expect(got).toEqual(expect.arrayContaining(['orchestrator audits (fleet-wide)', 'orchestrator audits (fleet-narrow)']))
  })
})

describe('each of the four failures fails the command, with its fix', () => {
  const all = plan([LOCALE, NEW_SCRIPT, '.github/workflows/ci.yml'])
  const cases: Array<[string, string, RegExp]> = [
    ['an English string copied into 21 locales', 'i18n:untranslated', /_same_as_en/],
    ['a crate test reading files the narrowed run does not schedule (ci-tooling-inputs)', 'orchestrator audits (fleet-wide)', /ci-tooling-inputs[^]*detect-changed-platforms\.sh/],
    ['a script iOS jobs run, missing from the iOS harness classification (ios-isolation)', 'orchestrator audits (fleet-wide)', /ios-isolation[^]*IOS_GATE_HARNESS/],
    ['a `perf(` title over a diff that ships nothing', 'release-notes scope (PR title)', /Edit the PR title/],
  ]
  for (const [what, check, fix] of cases) {
    test(what, () => {
      const { failed, log } = runFailing(all, check)
      expect(failed).toEqual([check])
      expect(log).toMatch(fix)
      expect(log).toContain('1 of ')
    })
  }

  test('every check still runs after one fails, and all failures are repeated at the end', () => {
    const log: string[] = []
    const { failed } = runChecks(all, () => 1, (line) => log.push(line))
    expect(failed).toEqual(all)
    expect(log.join('\n')).toContain(`${all.length} of ${all.length} pre-push checks failed`)
  })

  test('nothing failing is nothing reported as failed', () => {
    expect(runFailing(all, 'none of them').failed).toEqual([])
  })
})

describe('the title check is the release-notes gate, run for real', () => {
  /** The planned title command, run in a scratch repo whose `origin/main` is `main` before the commit. */
  function titleVerdict(title: string, paths: readonly string[]): number {
    const dir = tmpDir('prepush-title-')
    const run = (cmd: string[], env: Record<string, string> = {}) => Bun.spawnSync(cmd, { cwd: dir, env: { ...ENV, ...env }, stderr: 'pipe', stdout: 'pipe' })
    const git = (...args: string[]) => {
      const r = run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args])
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    }
    mkdirSync(join(dir, 'scripts/release'), { recursive: true })
    copyFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), join(dir, 'scripts/release/notes-scope.ts'))
    copyFileSync(join(ROOT, 'knope.toml'), join(dir, 'knope.toml'))
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-q', '-m', 'chore: base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    for (const path of paths) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), 'changed\n')
    }
    git('add', '.')
    git('commit', '-q', '-m', title)
    const bodyFile = join(dir, 'pr-body.md')
    writeFileSync(bodyFile, '')
    const check = planChecks({ changedFiles: paths, flags: flagsFor(paths), title, bodyFile }).find((c) => c.name.startsWith('release-notes'))!
    return run(check.cmd, check.env).exitCode
  }

  test('`perf(ios):` over an XCUITest-only diff fails', () => {
    expect(titleVerdict('perf(ios): parallelize XCUITests', ['apps/ios/Tests/UI/FooTests.swift'])).toBe(1)
  })

  test('`ci(tooling):` over the same diff passes', () => {
    expect(titleVerdict('ci(tooling): parallelize XCUITests', ['apps/ios/Tests/UI/FooTests.swift'])).toBe(0)
  })

  test('`fix(worker):` over a diff that ships passes', () => {
    expect(titleVerdict('fix(worker): refuse a phone the hotline cannot dial', ['apps/worker/lib/phone.ts'])).toBe(0)
  })
})

describe('where the title comes from', () => {
  const headSubject = () => 'ci(tooling): head subject'
  const viaGh = (status: number, stdout: string) => resolveTitle(undefined, { prView: () => ({ status, stdout }), headSubject })

  test('an argument wins', () => {
    expect(resolveTitle('feat(x): arg', { prView: () => ({ status: 0, stdout: '{}' }), headSubject }).title).toBe('feat(x): arg')
  })
  test('the open PR supplies title and body', () => {
    expect(viaGh(0, JSON.stringify({ title: 'fix(x): pr', body: 'b' }))).toMatchObject({ title: 'fix(x): pr', body: 'b', from: 'the open PR' })
  })
  test('gh exiting 0 with something other than JSON falls back to the HEAD subject', () => {
    expect(viaGh(0, 'Warning: 1 uncommitted change\n')).toMatchObject({ title: 'ci(tooling): head subject', body: '' })
    expect(viaGh(0, '')).toMatchObject({ title: 'ci(tooling): head subject' })
    expect(viaGh(0, 'null')).toMatchObject({ title: 'ci(tooling): head subject' })
    expect(viaGh(0, '{"body":"no title"}')).toMatchObject({ title: 'ci(tooling): head subject' })
  })
  test('gh failing falls back to the HEAD subject', () => {
    expect(viaGh(1, '')).toMatchObject({ title: 'ci(tooling): head subject' })
  })
})
