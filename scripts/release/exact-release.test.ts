// @suite: repo
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const SCRIPT = join(ROOT, 'scripts/release/exact-release.ts')
const RELEASE_YML = join(ROOT, '.github/workflows/release.yml')
const PREPARE_YML = join(ROOT, '.github/workflows/knope-release-pr.yml')
const READY = 'llamenos/full-regression/release-ready'
const RUN_A = 'https://github.com/example/llamenos/actions/runs/101'
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const cleanups: string[] = []
afterAll(() => {
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true })
})

const BASE_FILES: Record<string, string> = {
  'package.json': '{\n  "name": "x",\n  "version": "1.0.0"\n}\n',
  'apps/desktop/Cargo.lock': '[[package]]\nname = "llamenos-desktop"\nversion = "1.0.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n',
  'apps/android/app/build.gradle.kts': '        versionName = "1.0.0"\n',
  'CHANGELOG.md': '# Changelog\n',
  'apps/worker/app.ts': 'export const app = 1\n',
}
const BUMP: Record<string, string> = {
  'package.json': '{\n  "name": "x",\n  "version": "1.0.1"\n}\n',
  'apps/desktop/Cargo.lock': '[[package]]\nname = "llamenos-desktop"\nversion = "1.0.1"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n',
  'apps/android/app/build.gradle.kts': '        versionName = "1.0.1"\n',
  'CHANGELOG.md': '# Changelog\n\n## 1.0.1\n\n- a fix\n',
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', [
    '-c', 'user.name=rail', '-c', 'user.email=rail@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args,
  ], { cwd, env: ENV, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stdout}${r.stderr}`)
  return r.stdout.trim()
}

interface Status {
  context: string
  state: string
  target_url: string
  description: string
}
const green = (sha: string): Status[] => [{
  context: READY,
  state: 'success',
  target_url: RUN_A,
  description: `Full regression green at ${sha}`,
}]

type CandidateShape = 'valid' | 'outside' | 'second' | 'merge' | 'non-version' | 'changeset' | 'empty'
interface Fixture {
  dir: string
  origin: string
  a: string
  b: string
  c: string
  output: string
  summary: string
}

function fixture(shape: CandidateShape = 'valid'): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'exact-release-'))
  cleanups.push(dir)
  write(dir, BASE_FILES)
  for (const path of ['knope.toml', '.github/scripts/is-release-bump.sh']) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(ROOT, path), join(dir, path))
  }
  git(dir, 'init', '--quiet', '--initial-branch=main')
  git(dir, 'add', '--all')
  git(dir, 'commit', '--quiet', '-m', 'base A')
  const a = git(dir, 'rev-parse', 'HEAD')

  const origin = `${dir}-origin`
  cleanups.push(origin)
  git(dir, 'clone', '--bare', '--quiet', '.', origin)
  git(dir, 'remote', 'add', 'origin', origin)
  write(dir, { 'apps/worker/app.ts': 'export const app = 2\n' })
  git(dir, 'add', '--all')
  git(dir, 'commit', '--quiet', '-m', 'later main B')
  const b = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'push', '--quiet', 'origin', 'main')
  git(dir, 'fetch', '--quiet', 'origin', 'main')

  git(dir, 'checkout', '--quiet', '--detach', a)
  if (shape !== 'empty') write(dir, BUMP)
  if (shape === 'outside') write(dir, { 'apps/worker/app.ts': 'export const app = 3\n' })
  if (shape === 'non-version') write(dir, { 'package.json': '{\n  "name": "x",\n  "version": "1.0.1",\n  "scripts": {"postinstall": "unexpected"}\n}\n' })
  if (shape === 'changeset') write(dir, { '.changeset/leftover.md': '---\n---\nleft over\n' })
  git(dir, 'add', '--all')
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'chore: prepare release 1.0.1')
  let c = git(dir, 'rev-parse', 'HEAD')

  if (shape === 'second') {
    write(dir, { 'CHANGELOG.md': `${BUMP['CHANGELOG.md']}- a second commit\n` })
    git(dir, 'add', '--all')
    git(dir, 'commit', '--quiet', '-m', 'second release commit')
    c = git(dir, 'rev-parse', 'HEAD')
  }
  if (shape === 'merge') {
    git(dir, 'checkout', '--quiet', '-b', 'side', a)
    write(dir, { 'side.txt': 'side\n' })
    git(dir, 'add', '--all')
    git(dir, 'commit', '--quiet', '-m', 'side parent')
    git(dir, 'checkout', '--quiet', '--detach', c)
    git(dir, 'merge', '--quiet', '--no-ff', 'side', '-m', 'merge release')
    c = git(dir, 'rev-parse', 'HEAD')
  }

  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const gh = join(bin, 'gh')
  writeFileSync(gh, `#!/bin/sh
sha=$(printf '%s\\n' "$@" | sed -n 's#^repos/.*/commits/\\([0-9a-f]*\\)/statuses.*$#\\1#p')
[ -n "$sha" ] || { echo "unexpected gh call: $*" >&2; exit 2; }
cat "\${STATUS_DIR}/$sha.json"
`)
  chmodSync(gh, 0o755)
  mkdirSync(join(dir, 'statuses'))
  writeFileSync(join(dir, 'statuses', `${a}.json`), JSON.stringify(green(a)))
  writeFileSync(join(dir, 'statuses', `${b}.json`), '[]')
  writeFileSync(join(dir, 'statuses', `${c}.json`), '[]')
  const output = join(dir, 'github-output')
  const summary = join(dir, 'github-summary')
  writeFileSync(output, '')
  writeFileSync(summary, '')
  return { dir, origin, a, b, c, output, summary }
}

function setStatuses(f: Fixture, sha: string, statuses: Status[]): void {
  writeFileSync(join(f.dir, 'statuses', `${sha}.json`), JSON.stringify(statuses))
}

interface Result {
  status: number | null
  stdout: string
  stderr: string
  outputs: Record<string, string>
}
function runExact(f: Fixture, command: string, args: string[] = [], over: Record<string, string> = {}): Result {
  const r = spawnSync('bun', [SCRIPT, command, ...args], {
    cwd: f.dir,
    encoding: 'utf8',
    env: {
      ...ENV,
      PATH: `${join(f.dir, 'bin')}:${process.env.PATH ?? ''}`,
      STATUS_DIR: join(f.dir, 'statuses'),
      REPO: 'example/llamenos',
      GH_TOKEN: 'token',
      MAIN_REF: 'origin/main',
      RELEASE_SHA: f.c,
      REQUESTED_SHA: '',
      EVENT_NAME: 'workflow_dispatch',
      EMERGENCY_OVERRIDE: 'false',
      OVERRIDE_REASON: '',
      OVERRIDE_ACTOR: 'releaser',
      GREEN_SHA: f.a,
      REGRESSION_RUN_URL: RUN_A,
      GITHUB_OUTPUT: f.output,
      GITHUB_STEP_SUMMARY: f.summary,
      ...over,
    },
  })
  const outputs: Record<string, string> = {}
  if (command === 'validate' || command === 'select') {
    for (const line of readFileSync(f.output, 'utf8').split('\n')) {
      const at = line.indexOf('=')
      if (at > 0) outputs[line.slice(0, at)] = line.slice(at + 1)
    }
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, outputs }
}

function expectRefusal(f: Fixture, pattern: RegExp): void {
  const r = runExact(f, 'validate')
  expect(r.status).toBe(1)
  expect(`${r.stdout}${r.stderr}`).toMatch(pattern)
  expect(r.outputs.release_sha).toBeUndefined()
}

function tagStep(): string {
  const doc = Bun.YAML.parse(readFileSync(RELEASE_YML, 'utf8')) as {
    jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>
  }
  const run = doc.jobs.draft?.steps?.find(s => s.name === 'Create git tag (idempotent for retries)')?.run
  if (!run) throw new Error('release tag step is missing')
  return run
}

function runTagStep(f: Fixture): { status: number | null; output: string } {
  const r = spawnSync('bash', ['-eo', 'pipefail', '-c', tagStep()], {
    cwd: f.dir,
    encoding: 'utf8',
    env: { ...ENV, NEW_VERSION: '1.0.1', RELEASE_SHA: f.c },
  })
  return { status: r.status, output: `${r.stdout}${r.stderr}` }
}

describe('selecting the exact main commit to prepare', () => {
  test('empty input selects green A on first-parent main, not later untested B', () => {
    const f = fixture()
    const r = runExact(f, 'select')
    expect(r.status, r.stderr).toBe(0)
    expect(r.outputs.green_sha).toBe(f.a)
    expect(r.outputs.regression_run_url).toBe(RUN_A)
    expect(r.outputs.green_sha).not.toBe(f.b)
  })

  test('an explicit SHA must be full and an ancestor of main', () => {
    const f = fixture()
    expect(runExact(f, 'select', [], { REQUESTED_SHA: f.a.slice(0, 12) }).status).toBe(1)
    expect(runExact(f, 'select', [], { REQUESTED_SHA: f.c }).status).toBe(1)
    const r = runExact(f, 'select', [], { REQUESTED_SHA: f.a })
    expect(r.status, r.stderr).toBe(0)
    expect(r.outputs.green_sha).toBe(f.a)
  })

  test('an explicit ungreen main SHA can be prepared for a later reasoned emergency override', () => {
    const f = fixture()
    const r = runExact(f, 'select', [], { REQUESTED_SHA: f.b })
    expect(r.status, r.stderr).toBe(0)
    expect(r.outputs.green_sha).toBe(f.b)
    expect(r.outputs.regression_run_url).toBe('')
  })
})

describe('the release candidate is exactly one tested knope commit', () => {
  test('valid C=A+knope passes and exports C, A, the run URL and version', () => {
    const f = fixture()
    const r = runExact(f, 'validate')
    expect(r.status, r.stderr).toBe(0)
    expect(r.outputs).toMatchObject({
      release_sha: f.c,
      green_sha: f.a,
      regression_run_url: RUN_A,
      version: '1.0.1',
      emergency_override: 'false',
    })
    expect(git(f.dir, 'rev-parse', `${f.c}^`)).toBe(f.a)
    const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', f.b, f.c], { cwd: f.dir })
    expect(ancestry.status).toBe(1)
  })

  test('an outside file is refused', () => expectRefusal(fixture('outside'), /not a knope versioned file/))
  test('a second commit after the knope commit is refused', () => expectRefusal(fixture('second'), /main|tested/))
  test('a merge candidate is refused', () => expectRefusal(fixture('merge'), /exactly one parent|non-merge/))
  test('a non-version edit in a versioned file is refused', () => expectRefusal(fixture('non-version'), /non-version line|changes .* lines/))
  test('a committed changeset is refused', () => expectRefusal(fixture('changeset'), /changeset/i))
  test('an empty release diff is refused', () => expectRefusal(fixture('empty'), /empty diff/))

  test.each([
    ['missing', []],
    ['red', [{ context: READY, state: 'failure', target_url: RUN_A, description: 'red' }]],
    ['wrong-SHA', [{ context: READY, state: 'success', target_url: RUN_A, description: 'Full regression green at another SHA' }]],
    ['malformed URL', [{ context: READY, state: 'success', target_url: 'https://example.com/not-actions', description: 'placeholder' }]],
    ['attacker-hosted Actions URL', [{ context: READY, state: 'success', target_url: 'https://evil.example/example/llamenos/actions/runs/101', description: 'placeholder' }]],
  ])('%s readiness evidence is refused before tagging', (_name, statuses) => {
    const f = fixture()
    const typed = statuses as Status[]
    if (_name === 'malformed URL' || _name === 'attacker-hosted Actions URL') typed[0]!.description = `Full regression green at ${f.a}`
    setStatuses(f, f.a, typed)
    expectRefusal(f, /release-ready|regression|evidence|Actions run/i)
  })
})

describe('dispatch-only emergency override and durable evidence', () => {
  test('missing evidence without override fails; a blank override reason also fails', () => {
    const missing = fixture()
    setStatuses(missing, missing.a, [])
    expectRefusal(missing, /release-ready|regression|evidence/i)

    const blank = fixture()
    setStatuses(blank, blank.a, [])
    const r = runExact(blank, 'validate', [], { EMERGENCY_OVERRIDE: 'true', OVERRIDE_REASON: '   ' })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/reason/i)
  })

  test('override requires workflow_dispatch even with a reason', () => {
    const f = fixture()
    setStatuses(f, f.a, [])
    const r = runExact(f, 'validate', [], {
      EVENT_NAME: 'push', EMERGENCY_OVERRIDE: 'true', OVERRIDE_REASON: 'security hotfix',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/workflow_dispatch/)
  })

  test('a reasoned override passes and records actor and reason in the summary', () => {
    const f = fixture()
    setStatuses(f, f.a, [])
    const r = runExact(f, 'validate', [], {
      EMERGENCY_OVERRIDE: 'true', OVERRIDE_REASON: 'security hotfix', OVERRIDE_ACTOR: 'release-admin',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.outputs.regression_run_url).toBe('')
    expect(r.outputs.emergency_override).toBe('true')
    expect(readFileSync(f.summary, 'utf8')).toContain('release-admin')
    expect(readFileSync(f.summary, 'utf8')).toContain('security hotfix')
  })

  test('release notes contain the release SHA, tested SHA and regression run', () => {
    const f = fixture()
    const r = runExact(f, 'evidence')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(f.c)
    expect(r.stdout).toContain(f.a)
    expect(r.stdout).toContain(RUN_A)
  })

  test('override notes contain actor and reason when no run URL exists', () => {
    const f = fixture()
    const r = runExact(f, 'evidence', [], {
      REGRESSION_RUN_URL: '', EMERGENCY_OVERRIDE: 'true', OVERRIDE_REASON: 'security hotfix', OVERRIDE_ACTOR: 'release-admin',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('release-admin')
    expect(r.stdout).toContain('security hotfix')
  })

  test('provenance carries tested evidence while config and material digests stay on C', () => {
    const f = fixture()
    const path = join(f.dir, 'provenance.json')
    writeFileSync(path, JSON.stringify({
      invocation: { configSource: { digest: { sha1: f.c } }, parameters: {} },
      materials: [{ digest: { sha1: f.c } }],
    }))
    const r = runExact(f, 'provenance', [path])
    expect(r.status, r.stderr).toBe(0)
    const provenance = JSON.parse(readFileSync(path, 'utf8'))
    expect(provenance.invocation.configSource.digest.sha1).toBe(f.c)
    expect(provenance.materials[0].digest.sha1).toBe(f.c)
    expect(provenance.invocation.parameters).toMatchObject({
      releaseSha: f.c,
      testedSha: f.a,
      fullRegressionRunUrl: RUN_A,
    })
  })

  test('override provenance records the dispatch actor and reason', () => {
    const f = fixture()
    const path = join(f.dir, 'provenance.json')
    writeFileSync(path, JSON.stringify({
      invocation: { configSource: { digest: { sha1: f.c } }, parameters: {} },
      materials: [{ digest: { sha1: f.c } }],
    }))
    const r = runExact(f, 'provenance', [path], {
      REGRESSION_RUN_URL: '', EMERGENCY_OVERRIDE: 'true', OVERRIDE_REASON: 'security hotfix', OVERRIDE_ACTOR: 'release-admin',
    })
    expect(r.status, r.stderr).toBe(0)
    const provenance = JSON.parse(readFileSync(path, 'utf8'))
    expect(provenance.invocation.parameters.emergencyOverride).toEqual({
      actor: 'release-admin', reason: 'security hotfix',
    })
  })
})

interface DispatchWorkflow {
  on: { workflow_dispatch: { inputs: Record<string, { required?: boolean; type?: string }> } }
  jobs: Record<string, {
    outputs?: Record<string, string>
    steps?: Array<{ uses?: string; with?: { ref?: string } }>
  }>
}

describe('workflow wiring tags and builds C, never a PR merge or later main B', () => {
  test('both workflows are dispatch-only and preparation checks out the selected SHA', () => {
    const prepare = Bun.YAML.parse(readFileSync(PREPARE_YML, 'utf8')) as DispatchWorkflow
    const release = Bun.YAML.parse(readFileSync(RELEASE_YML, 'utf8')) as DispatchWorkflow
    expect(Object.keys(prepare.on)).toEqual(['workflow_dispatch'])
    expect(prepare.on.workflow_dispatch.inputs.sha?.required).toBe(false)
    expect(Object.keys(release.on)).toEqual(['workflow_dispatch'])
    expect(release.on.workflow_dispatch.inputs.emergency_override?.type).toBe('boolean')
    expect(release.on.workflow_dispatch.inputs.override_reason?.required).toBe(false)
    expect(JSON.stringify(prepare.jobs['prepare-release']?.steps)).toContain('steps.select.outputs.green_sha')
    expect(JSON.stringify(prepare.jobs['prepare-release']?.steps)).not.toContain('MAIN_SHA: ${{ github.sha }}')
  })

  test('check exports exact-SHA evidence and every checkout uses the trusted dispatch SHA directly', () => {
    const doc = Bun.YAML.parse(readFileSync(RELEASE_YML, 'utf8')) as DispatchWorkflow
    expect(doc.jobs.check?.outputs).toMatchObject({
      release_sha: '${{ steps.exact.outputs.release_sha }}',
      green_sha: '${{ steps.exact.outputs.green_sha }}',
      regression_run_url: '${{ steps.exact.outputs.regression_run_url }}',
      version: '${{ steps.read.outputs.version }}',
    })
    for (const [name, job] of Object.entries(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/checkout@')) {
          expect(step.with?.ref, `${name} checks out the exact dispatch commit without a tainted job output`).toBe('${{ github.sha }}')
        }
      }
    }
    expect(readFileSync(RELEASE_YML, 'utf8')).not.toContain('merge_commit_sha')
  })

  test('the real tag step tags C while HEAD is later main B, so B is not released', () => {
    const f = fixture()
    git(f.dir, 'checkout', '--quiet', '--detach', f.b)
    const r = runTagStep(f)
    expect(r.status, r.output).toBe(0)
    expect(git(f.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(f.c)
    expect(git(f.dir, 'rev-parse', `${f.c}^`)).toBe(f.a)
    const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', f.b, f.c], { cwd: f.dir })
    expect(ancestry.status).toBe(1)
  })

  test('an existing tag is accepted only at C and a wrong tag is never force-moved', () => {
    const good = fixture()
    git(good.dir, 'tag', 'v1.0.1', good.c)
    expect(runTagStep(good).status).toBe(0)
    expect(git(good.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(good.c)

    const wrong = fixture()
    git(wrong.dir, 'tag', 'v1.0.1', wrong.b)
    const r = runTagStep(wrong)
    expect(r.status).toBe(1)
    expect(r.output).toMatch(/resolves to|already exists/i)
    expect(git(wrong.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(wrong.b)
  })

  test('the draft names C as target_commitish and notes/provenance use check evidence', () => {
    const text = readFileSync(RELEASE_YML, 'utf8')
    expect(text).toContain('ra_create_draft "v${NEW_VERSION}" "v${NEW_VERSION} API" release-notes.md "$RELEASE_SHA" false')
    expect(text).toContain('bun scripts/release/exact-release.ts evidence >> release-notes.md')
    expect(text).toContain('bun scripts/release/exact-release.ts provenance provenance.json')
  })
})
