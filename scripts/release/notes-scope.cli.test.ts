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
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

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
  const dir = tmpDir('notes-gate-')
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

  const bodyFile = join(dir, 'pr-body.md')
  writeFileSync(bodyFile, body)
  const script = (...args: string[]) => run(['bun', 'scripts/release/notes-scope.ts', ...args], { PR_TITLE: title, PR_BODY_FILE: bodyFile })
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

/**
 * release-notes-scope.yml's own `run:` block, executed against a real remote with a stand-in
 * `gh` (#3730). The step used to export the whole PR description; past Linux's 128 KiB limit
 * on one environment string every later command failed with "Argument list too long", and the
 * red check read as a scope violation on a change nothing had judged.
 */
describe('the pull request workflow step judges a change of any size, and says when it could not', () => {
  const VIOLATION = '::error title=Release notes scope violation::'
  const DID_NOT_RUN = '::error title=Release notes scope did not run::'
  const workflow = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/release-notes-scope.yml'), 'utf8')) as {
    jobs: Record<string, { steps: { run?: string }[] }>
  }
  const script = workflow.jobs['release-notes-scope'].steps.find((s) => s.run?.includes('check-pr'))?.run ?? ''

  // Past the 128 KiB of one environment string, both as a description and as a list of paths.
  const HUGE_BODY = 'lorem ipsum dolor sit amet consectetur adipiscing elit\n'.repeat(4000)
  const MANY_PATHS = Array.from(
    { length: 5000 },
    (_, i) => `tests/steps/a-large-generated-change-set/with-long-directory-names/case-${String(i).padStart(5, '0')}.ts`,
  )

  interface Pull {
    /** Absent: `gh` cannot read it, as when the API call fails. */
    title?: string
    body?: string
    paths: readonly string[]
    /** False: `refs/pull/7/head` does not exist, so the head cannot be fetched. */
    headRef?: boolean
  }

  function runStep(pull: Pull): { code: number; output: string } {
    const dir = tmpDir('notes-gate-workflow-')
    repos.push(dir)
    const [origin, work, bin, temp] = ['origin', 'work', 'bin', 'temp'].map((name) => join(dir, name))
    for (const d of [origin, bin, temp]) mkdirSync(d)
    const git = (cwd: string, ...args: string[]): void => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV, stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
    }
    const write = (path: string, content: string): void => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }

    git(origin, 'init', '-q', '-b', 'main')
    write(join(origin, 'scripts/release/notes-scope.ts'), readFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), 'utf8'))
    copyFileSync(join(ROOT, 'knope.toml'), join(origin, 'knope.toml'))
    git(origin, 'add', '.')
    git(origin, 'commit', '-q', '-m', 'chore: base')
    git(origin, 'checkout', '-q', '-b', 'pr')
    for (const path of pull.paths) write(join(origin, path), 'changed\n')
    git(origin, 'add', '.')
    git(origin, 'commit', '-q', '-m', 'wip')
    if (pull.headRef !== false) git(origin, 'update-ref', 'refs/pull/7/head', 'HEAD')
    git(origin, 'checkout', '-q', 'main')
    git(dir, 'clone', '-q', '--single-branch', '--branch', 'main', origin, work)

    if (pull.title !== undefined) write(join(dir, 'title'), `${pull.title}\n`)
    write(join(dir, 'body'), `${pull.body ?? ''}\n`)
    write(
      join(bin, 'gh'),
      `#!/usr/bin/env bash
case "\${*: -1}" in
  .title) cat '${join(dir, 'title')}' ;;
  '.body // ""') cat '${join(dir, 'body')}' ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
`,
    )
    chmodSync(join(bin, 'gh'), 0o755)
    write(join(temp, 'step.sh'), script)

    // `bash -e {0}`, the runner's shell for a `run:` step, with the step's `env:` filled in.
    const r = Bun.spawnSync(['bash', '-e', join(temp, 'step.sh')], {
      cwd: work,
      env: { ...ENV, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'o/r', PR: '7', BASE_REF: 'main', RUNNER_TEMP: temp },
      stderr: 'pipe',
    })
    return { code: r.exitCode, output: r.stdout.toString() + r.stderr.toString() }
  }

  test('5,000 changed files under a 200 KB description are judged, and a correct title passes', () => {
    const v = runStep({ title: 'test(calls): a large change', body: HUGE_BODY, paths: MANY_PATHS })
    expect(v.output).toContain('has a type that fits what it changes')
    expect(v.output).not.toContain('::error')
    expect(v.code).toBe(0)
  })

  test('one shipped file among 5,000 is still refused, as a violation that names it', () => {
    const v = runStep({ title: 'chore(worker): tidy', body: HUGE_BODY, paths: [...MANY_PATHS, 'apps/worker/lib/call-router.ts'] })
    expect(v.output).toContain(VIOLATION)
    expect(v.output).toContain('`apps/worker/lib/call-router.ts`')
    expect(v.output).not.toContain(DID_NOT_RUN)
    expect(v.code).toBe(1)
  })

  test('the whole description is judged: a BREAKING CHANGE footer after 200 KB is read', () => {
    const v = runStep({ title: 'chore(fleet): tidy', body: `${HUGE_BODY}\nBREAKING CHANGE: the variable is renamed`, paths: ['tests/steps/calls.ts'] })
    expect(v.output).toContain(VIOLATION)
    expect(v.output).toContain('changes nothing that ships')
    expect(v.code).toBe(1)
  })

  test.each<[string, Pull]>([
    ['the API cannot be read', { paths: ['tests/steps/calls.ts'] }],
    ['the PR head cannot be fetched', { title: 'test: x', paths: ['tests/steps/calls.ts'], headRef: false }],
    ['the checker has nothing to judge', { title: '', paths: ['tests/steps/calls.ts'] }],
  ])('when %s the step fails saying it did not run, never that the scope was violated', (_case, pull) => {
    const v = runStep(pull)
    expect(v.code).not.toBe(0)
    expect(v.output).toContain(DID_NOT_RUN)
    expect(v.output).not.toContain(VIOLATION)
  })

  test('check-pr refuses to judge without the description file, instead of judging an empty one', () => {
    const r = Bun.spawnSync(['bun', join(ROOT, 'scripts/release/notes-scope.ts'), 'check-pr', 'HEAD'], {
      env: { ...ENV, PR_TITLE: 'fix: x', PR_BODY_FILE: '' },
      stderr: 'pipe',
    })
    expect(r.exitCode).toBe(2)
    expect(r.stderr.toString()).toContain(DID_NOT_RUN)
    expect(r.stderr.toString()).toContain('PR_BODY_FILE')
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
    const dir = tmpDir('notes-gate-base-')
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
    write('pr-body.md', '')
    return run(['bun', 'scripts/release/notes-scope.ts', 'check-pr', 'main', 'pr'], { PR_TITLE: title, PR_BODY_FILE: join(dir, 'pr-body.md') })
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

// #4193: knope drops every leading `#` of a changeset's summary, so a description such as
// `#3729 rules 1–3 …` reached CHANGELOG.md as `3729 rules …` and `verify` stopped the
// release. This runs the real `prepare-release` steps (changesets → PrepareRelease → verify)
// on a throwaway repository, so it is knope's own output that is checked, not a model of it.
// Skipped where the pinned knope is not installed: CI's repo-tests tier does not install it.
const KNOPE_PIN = '0.22.4'
const knopeVersion = ((): string | null => {
  try {
    const r = Bun.spawnSync(['knope', '--version'], { env: ENV })
    return r.exitCode === 0 ? r.stdout.toString().trim() : null
  } catch {
    return null
  }
})()

describe.skipIf(knopeVersion !== `knope ${KNOPE_PIN}`)(`prepare-release with knope ${KNOPE_PIN} (#4193)`, () => {
  const DESCRIPTIONS = [
    '#3729 rules 1–3 — replay path (part of #3729) (#4037)', '## two hashes', '# hash space',
    '- dash', '* star', '1. numbered', '> quote', '`code` first', '| pipe', '[link](x) first', '<tag> first', '--- rule', '\\backslash first',
    'plain, with a # inside',
  ]

  test('every description reaches CHANGELOG.md as the bullet verify expects, none lost or doubled', () => {
    const dir = tmpDir('notes-knope-')
    repos.push(dir)
    const run = (cmd: string[]) => {
      const r = Bun.spawnSync(cmd, { cwd: dir, env: ENV, stderr: 'pipe' })
      return { passed: r.exitCode === 0, output: r.stdout.toString() + r.stderr.toString() }
    }
    const git = (...args: string[]): void => {
      const r = run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args])
      if (!r.passed) throw new Error(`git ${args.join(' ')}: ${r.output}`)
    }
    mkdirSync(join(dir, 'scripts/release'), { recursive: true })
    copyFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), join(dir, 'scripts/release/notes-scope.ts'))
    // The real extra sections and workflow steps, with this fixture's one versioned file.
    const real = readFileSync(join(ROOT, 'knope.toml'), 'utf8')
    const sections = real.slice(real.indexOf('extra_changelog_sections'), real.indexOf(']\n', real.indexOf('extra_changelog_sections')) + 2)
    writeFileSync(
      join(dir, 'knope.toml'),
      `[package]\nversioned_files = ["package.json"]\nchangelog = "CHANGELOG.md"\n${sections}\n[changes]\nignore_conventional_commits = true\n\n` +
        ['git switch -c release', 'bun scripts/release/notes-scope.ts changesets', null, 'bun scripts/release/notes-scope.ts verify']
          .map((command, i) => (i === 0 ? '[[workflows]]\nname = "prepare-release"\n\n' : '') + `[[workflows.steps]]\ntype = ${command === null ? '"PrepareRelease"' : `"Command"\ncommand = "${command}"`}\n`)
          .join('\n'),
    )
    writeFileSync(join(dir, 'package.json'), '{"name":"x","version":"0.1.0"}\n')
    writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 0.1.0\n\n- init\n')
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-q', '-m', 'chore: base')
    git('tag', 'v0.1.0')
    DESCRIPTIONS.forEach((description, i) => {
      mkdirSync(join(dir, 'apps/worker'), { recursive: true })
      writeFileSync(join(dir, `apps/worker/f${i}.ts`), 'changed\n')
      git('add', '.')
      git('commit', '-q', '-m', `feat: ${description}`)
    })
    const prepared = run(['knope', 'prepare-release'])
    expect(prepared.output).not.toContain('missing or duplicated')
    expect(prepared.output).toContain(`All ${DESCRIPTIONS.length} release-note entries are in CHANGELOG.md exactly as expected`)
    expect(prepared.passed).toBe(true)
    const notes = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
    expect(notes).toContain('- \\#3729 rules 1–3 — replay path (part of #3729) (#4037)')
    expect(notes).toContain('- \\## two hashes')
    expect(notes).toContain('- - dash')
    expect(notes.match(/^- /gm)).toHaveLength(DESCRIPTIONS.length + 1) // + the 0.1.0 bullet
  })
})

/**
 * knope-release-pr.yml prepares the release on the newest release-ready commit, which is often
 * older than main. It used to run THAT commit's copy of the release tooling, so #4194's fix to
 * the notes did nothing in the workflow: every run still checked out 35ae413b7, whose
 * notes-scope.ts predates it, and failed on `feat: #3729 rules 1–3 …` (#4193, second round).
 *
 * These run the workflow's own `run:` blocks, in its order, on a repository where the tested
 * commit S carries the tooling as it was before #4194 and main (T, after S) carries today's:
 * record the tooling commit on main, check out S, take main's tooling, then the steps that use it.
 */
describe("the release is prepared with main's tooling, not the tested commit's (#4193)", () => {
  const PREPARE_YML = join(ROOT, '.github/workflows/knope-release-pr.yml')
  const steps = (Bun.YAML.parse(readFileSync(PREPARE_YML, 'utf8')) as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }>
  }).jobs['prepare-release'].steps
  const stepScript = (name: string): string => {
    const run = steps.find((s) => s.name === name)?.run
    if (!run) throw new Error(`knope-release-pr.yml has no "${name}" step with a run: block`)
    return run
  }
  const SUBJECT = 'feat: #3729 rules 1–3 — replay path (part of #3729) (#4037)'

  /** notes-scope.ts as it was before #4194: a description's leading `#` is written as is. */
  const preFixTooling = (): string => {
    const current = readFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), 'utf8')
    const fix = /return text\.startsWith\('#'\) \? .+ : text\n/
    if (!fix.test(current)) throw new Error("changelogText no longer escapes a leading '#' the way this fixture expects")
    return current.replace(fix, 'return text\n')
  }

  /** The real extra sections, and the real prepare-release steps short of the commit, push and PR. */
  const knopeToml = (retitled = ''): string => {
    const real = readFileSync(join(ROOT, 'knope.toml'), 'utf8')
    const sections = real.slice(real.indexOf('extra_changelog_sections'), real.indexOf(']\n', real.indexOf('extra_changelog_sections')) + 2)
    return (
      `[package]\nversioned_files = ["package.json"]\nchangelog = "CHANGELOG.md"\n${sections}\n${retitled}\n[changes]\nignore_conventional_commits = true\n\n` +
      ['git switch -c release', 'bun scripts/release/notes-scope.ts changesets', null, 'bun scripts/release/notes-scope.ts verify']
        .map((command, i) => (i === 0 ? '[[workflows]]\nname = "prepare-release"\n\n' : '') + `[[workflows.steps]]\ntype = ${command === null ? '"PrepareRelease"' : `"Command"\ncommand = "${command}"`}\n`)
        .join('\n')
    )
  }

  interface Prepared {
    dir: string
    tested: string
    /** Runs one workflow step's `run:` block as the runner does (`bash -e {0}`), from the checkout. */
    step: (name: string, env?: Record<string, string>) => { passed: boolean; output: string }
    git: (...args: string[]) => string
  }

  /**
   * Base (tagged v0.1.0) → S, the tested commit: `mainCommits[0]` on pre-#4194 tooling → T, main:
   * today's tooling and `mainToml(S)` as knope.toml. Leaves the checkout where the workflow has it
   * after the second actions/checkout: on S, with T recorded as the tooling commit; then takes
   * main's tooling unless `takeMainTooling` is false (the workflow before this fix).
   */
  function prepare(tested: { subject: string; paths: string[] }, mainToml: (s: string) => string, takeMainTooling = true): Prepared {
    const dir = tmpDir('notes-tooling-')
    repos.push(dir)
    const temp = join(dir, '.runner-temp')
    const run = (cmd: string[], env: Record<string, string> = {}) => {
      const r = Bun.spawnSync(cmd, { cwd: dir, env: { ...ENV, ...env }, stderr: 'pipe' })
      return { passed: r.exitCode === 0, stdout: r.stdout.toString().trim(), output: r.stdout.toString() + r.stderr.toString() }
    }
    const git = (...args: string[]): string => {
      const r = run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args])
      if (!r.passed) throw new Error(`git ${args.join(' ')}: ${r.output}`)
      return r.stdout
    }
    const write = (path: string, content: string): void => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    const step = (name: string, env: Record<string, string> = {}) => {
      mkdirSync(temp, { recursive: true })
      const file = join(temp, 'step.sh')
      writeFileSync(file, stepScript(name))
      const r = run(['bash', '-e', file], { RUNNER_TEMP: temp, ...env })
      return { passed: r.passed, output: r.output }
    }

    git('init', '-q', '-b', 'main')
    // The runner's temp directory is outside the checkout; here it is ignored instead.
    write('.git/info/exclude', '.runner-temp/\n')
    write('scripts/release/notes-scope.ts', preFixTooling())
    write('knope.toml', knopeToml())
    write('package.json', '{"name":"x","version":"0.1.0"}\n')
    write('CHANGELOG.md', '# Changelog\n\n## 0.1.0\n\n- init\n')
    git('add', '.')
    git('commit', '-q', '-m', 'chore: base')
    git('tag', 'v0.1.0')
    for (const path of tested.paths) write(path, 'changed\n')
    git('add', '.')
    git('commit', '-q', '-m', tested.subject)
    const s = git('rev-parse', 'HEAD')
    write('scripts/release/notes-scope.ts', readFileSync(join(ROOT, 'scripts/release/notes-scope.ts'), 'utf8'))
    write('knope.toml', mainToml(s))
    git('add', '.')
    git('commit', '-q', '-m', "chore(release): a description starting with '#' survives knope into the notes (#4194)")

    // On main, as the first checkout leaves it.
    const output = join(temp, 'output')
    mkdirSync(temp, { recursive: true })
    writeFileSync(output, '')
    const recorded = step('Record the release tooling commit', { GITHUB_OUTPUT: output })
    if (!recorded.passed) throw new Error(recorded.output)
    const tooling = /^sha=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1] ?? ''
    expect(tooling).toBe(git('rev-parse', 'HEAD'))
    git('-c', 'advice.detachedHead=false', 'checkout', '-q', s)
    if (takeMainTooling) {
      const taken = step("Run main's release tooling on the tested commit", { TOOLING_SHA: tooling })
      if (!taken.passed) throw new Error(taken.output)
    }
    return { dir, tested: s, step, git }
  }

  const changeset = (dir: string): string => {
    const r = Bun.spawnSync(['bun', 'scripts/release/notes-scope.ts', 'changesets'], { cwd: dir, env: ENV, stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    const out = r.stdout.toString()
    const file = /→ (\S+\.md)$/m.exec(out)?.[1]
    if (!file) throw new Error(`no changeset written: ${out}`)
    return readFileSync(file, 'utf8')
  }

  test('a description starting with `#` reaches the changeset escaped, as main writes it', () => {
    const fixed = prepare({ subject: SUBJECT, paths: ['apps/worker/f.ts'] }, () => knopeToml())
    expect(changeset(fixed.dir)).toContain('\n# \\#3729 rules 1–3 — replay path (part of #3729) (#4037)\n')

    // The tested commit's own copy writes the `#` that knope then drops: what every run did.
    const before = prepare({ subject: SUBJECT, paths: ['apps/worker/f.ts'] }, () => knopeToml(), false)
    expect(changeset(before.dir)).toContain('\n# #3729 rules 1–3 — replay path (part of #3729) (#4037)\n')
  })

  test('main\'s tooling never enters the index, so the release commit cannot carry it', () => {
    const p = prepare({ subject: SUBJECT, paths: ['apps/worker/f.ts'] }, () => knopeToml())
    expect(p.git('diff', '--cached', '--name-only')).toBe('')
    expect(p.git('diff', '--name-only').split('\n').sort()).toEqual(['scripts/release/notes-scope.ts'])
    expect(p.git('rev-parse', 'HEAD')).toBe(p.tested)
  })

  test('a retitle added on main clears `check` for an older tested commit, as its error message promises', () => {
    const subject = 'chore(worker): add a retry to the call router'
    const retitled = (s: string) => `[package.retitled_commits]\n"${s.slice(0, 12)}" = "fix(worker)"\n`
    const fixed = prepare({ subject, paths: ['apps/worker/lib/call-router.ts'] }, (s) => knopeToml(retitled(s)))
    const passed = fixed.step('No commit type drops a shipped change', { LAST_TAG: 'v0.1.0' })
    expect(passed.output).toContain('No commit in v0.1.0..HEAD would drop a shipped change')
    expect(passed.passed).toBe(true)

    const before = prepare({ subject, paths: ['apps/worker/lib/call-router.ts'] }, (s) => knopeToml(retitled(s)), false)
    const refused = before.step('No commit type drops a shipped change', { LAST_TAG: 'v0.1.0' })
    expect(refused.passed).toBe(false)
    expect(refused.output).toContain('`apps/worker/lib/call-router.ts`')
  })

  test('an unrecorded tooling commit stops the job instead of preparing with the tested commit\'s tooling', () => {
    const p = prepare({ subject: SUBJECT, paths: ['apps/worker/f.ts'] }, () => knopeToml(), false)
    const r = p.step("Run main's release tooling on the tested commit", { TOOLING_SHA: '' })
    expect(r.passed).toBe(false)
    expect(r.output).toContain('No release tooling commit was recorded')
  })

  // The whole of it, with the pinned knope: the workflow's "Prepare release PR" step runs
  // `knope prepare-release` (changesets → PrepareRelease → verify) on the tested commit.
  describe.skipIf(knopeVersion !== `knope ${KNOPE_PIN}`)(`with knope ${KNOPE_PIN}`, () => {
    test('the Prepare release PR step passes verify, and the bullet keeps its `#`', () => {
      const p = prepare({ subject: SUBJECT, paths: ['apps/worker/f.ts'] }, () => knopeToml())
      const prepared = p.step('Prepare release PR', { GITHUB_TOKEN: 'unused' })
      expect(prepared.output).toContain('All 1 release-note entry is in CHANGELOG.md exactly as expected')
      expect(prepared.passed).toBe(true)
      expect(readFileSync(join(p.dir, 'CHANGELOG.md'), 'utf8')).toContain('\n- \\#3729 rules 1–3 — replay path (part of #3729) (#4037)\n')
      // knope staged only what PrepareRelease rewrote; the tooling stays a working-tree change.
      expect(p.git('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort()).toEqual(['CHANGELOG.md', 'package.json'])
    })

    test('without main\'s tooling the same step fails exactly as run 52468997563 did', () => {
      const p = prepare({ subject: SUBJECT, paths: ['apps/worker/f.ts'] }, () => knopeToml(), false)
      const prepared = p.step('Prepare release PR', { GITHUB_TOKEN: 'unused' })
      expect(prepared.passed).toBe(false)
      expect(prepared.output).toContain('"#3729 rules 1–3 — replay path (part of #3729) (#4037)" appears 0× under "### Features"')
    })
  })
})
