// @suite: repo
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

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
  releaseHead: string
  output: string
  summary: string
}

interface Pull {
  number: number
  state: string
  merged_at: string | null
  merge_commit_sha: string
  base: { ref: string }
  head: { ref: string; sha: string; repo: { full_name: string } }
}

interface Review {
  state: string
  commit_id: string
  submitted_at: string
  user: { login: string }
}

function setPulls(f: Fixture, pulls: Pull[]): void {
  writeFileSync(join(f.dir, 'statuses', `${f.c}.pulls.json`), JSON.stringify(pulls))
}

function setReviews(f: Fixture, reviews: Review[]): void {
  writeFileSync(join(f.dir, 'statuses', 'reviews.json'), JSON.stringify([reviews]))
}

function setPermission(f: Fixture, login: string, permission: string): void {
  writeFileSync(join(f.dir, 'statuses', `${login}.permission.json`), JSON.stringify({ permission }))
}

function fixture(shape: CandidateShape = 'valid'): Fixture {
  const dir = tmpDir('exact-release-')
  cleanups.push(dir)
  write(dir, BASE_FILES)
  for (const path of ['knope.toml', '.github/scripts/is-release-bump.sh', 'scripts/release/notes-scope.ts']) {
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

  git(dir, 'checkout', '--quiet', '-b', 'release', a)
  if (shape !== 'empty') write(dir, BUMP)
  if (shape === 'outside') write(dir, { 'apps/worker/app.ts': 'export const app = 3\n' })
  if (shape === 'non-version') write(dir, { 'package.json': '{\n  "name": "x",\n  "version": "1.0.1",\n  "scripts": {"postinstall": "unexpected"}\n}\n' })
  if (shape === 'changeset') write(dir, { '.changeset/leftover.md': '---\n---\nleft over\n' })
  git(dir, 'add', '--all')
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'chore: prepare release 1.0.1')
  const releaseHead = git(dir, 'rev-parse', 'HEAD')

  git(dir, 'checkout', '--quiet', 'main')
  if (shape === 'merge') {
    write(dir, { 'side.txt': 'side\n' })
    git(dir, 'add', '--all')
    git(dir, 'commit', '--quiet', '-m', 'side parent')
    git(dir, 'merge', '--quiet', '--no-ff', 'release', '-m', 'merge release')
  } else {
    git(dir, 'merge', '--quiet', '--squash', 'release')
    git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'chore: prepare release 1.0.1 (#7)')
  }
  let c = git(dir, 'rev-parse', 'HEAD')
  if (shape === 'second') {
    write(dir, { 'CHANGELOG.md': `${BUMP['CHANGELOG.md']}- a second commit\n` })
    git(dir, 'add', '--all')
    git(dir, 'commit', '--quiet', '-m', 'second release commit')
    c = git(dir, 'rev-parse', 'HEAD')
  }
  const b = c
  git(dir, 'push', '--quiet', 'origin', 'main')
  git(dir, 'fetch', '--quiet', 'origin', 'main')

  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const gh = join(bin, 'gh')
  writeFileSync(gh, `#!/bin/sh
set -eu
args="$*"
case "$args" in
  *"/commits/"*"/statuses"*)
    sha=$(printf '%s\\n' "$@" | sed -n 's#^repos/.*/commits/\\([0-9a-f]*\\)/statuses.*$#\\1#p')
    if [ "\${GH_FAIL_SHA:-}" = "$sha" ]; then
      echo 'API rate limit exceeded' >&2
      exit 1
    fi
    cat "\${STATUS_DIR}/$sha.json"
    ;;
  *"/commits/"*"/pulls"*)
    sha=$(printf '%s\\n' "$@" | sed -n 's#^repos/.*/commits/\\([0-9a-f]*\\)/pulls.*$#\\1#p')
    if [ "\${GH_FAIL_PR:-}" = "1" ]; then
      echo 'temporary GitHub API failure' >&2
      exit 1
    fi
    cat "\${STATUS_DIR}/$sha.pulls.json"
    ;;
  *"/pulls/"*"/reviews"*)
    cat "\${STATUS_DIR}/reviews.json"
    ;;
  *"/collaborators/"*"/permission"*)
    login=$(printf '%s\\n' "$@" | sed -n 's#^repos/.*/collaborators/\\([^/]*\\)/permission.*$#\\1#p')
    cat "\${STATUS_DIR}/$login.permission.json"
    ;;
  *"/git/commits/"*)
    sha=$(printf '%s\\n' "$@" | sed -n 's#^repos/.*/git/commits/\\([0-9a-f]*\\)$#\\1#p')
    tree=$(git -C "\${FIXTURE_DIR}" rev-parse "$sha^{tree}")
    printf '{"tree":{"sha":"%s"}}\\n' "$tree"
    ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`)
  chmodSync(gh, 0o755)
  mkdirSync(join(dir, 'statuses'))
  writeFileSync(join(dir, 'statuses', `${a}.json`), JSON.stringify(green(a)))
  writeFileSync(join(dir, 'statuses', `${b}.json`), '[]')
  writeFileSync(join(dir, 'statuses', `${releaseHead}.json`), '[]')
  const output = join(dir, 'github-output')
  const summary = join(dir, 'github-summary')
  writeFileSync(output, '')
  writeFileSync(summary, '')
  const f = { dir, origin, a, b, c, releaseHead, output, summary }
  setPulls(f, [{
    number: 7,
    state: 'closed',
    merged_at: '2026-12-20T00:00:00Z',
    merge_commit_sha: c,
    base: { ref: 'main' },
    head: { ref: 'release', sha: releaseHead, repo: { full_name: 'example/llamenos' } },
  }])
  setReviews(f, [{
    state: 'APPROVED',
    commit_id: releaseHead,
    submitted_at: '2026-12-20T00:00:00Z',
    user: { login: 'reviewer' },
  }])
  setPermission(f, 'reviewer', 'write')
  return f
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
      FIXTURE_DIR: f.dir,
      REPO: 'example/llamenos',
      GH_TOKEN: 'token',
      MAIN_REF: 'origin/main',
      RELEASE_SHA: f.c,
      REQUESTED_SHA: '',
      EVENT_NAME: 'workflow_dispatch',
      DISPATCH_REF: 'refs/heads/main',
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

function runTagStep(f: Fixture, releaseSha = f.c): { status: number | null; output: string } {
  const r = spawnSync('bash', ['-eo', 'pipefail', '-c', tagStep()], {
    cwd: f.dir,
    encoding: 'utf8',
    env: { ...ENV, NEW_VERSION: '1.0.1', RELEASE_SHA: releaseSha },
  })
  return { status: r.status, output: `${r.stdout}${r.stderr}` }
}

function advanceMain(f: Fixture): string {
  write(f.dir, { 'apps/worker/app.ts': 'export const app = 2\n' })
  git(f.dir, 'add', '--all')
  git(f.dir, 'commit', '--quiet', '-m', 'fix(worker): advance main')
  git(f.dir, 'push', '--quiet', 'origin', 'main')
  git(f.dir, 'fetch', '--quiet', 'origin', 'main')
  return git(f.dir, 'rev-parse', 'HEAD')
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
    expect(runExact(f, 'select', [], { REQUESTED_SHA: f.releaseHead }).status).toBe(1)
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

  test('a transient gh failure on the newest commit fails instead of selecting an older green SHA', () => {
    const f = fixture()
    const r = runExact(f, 'select', [], { GH_FAIL_SHA: f.c })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/rate limit|gh api failed/i)
    expect(r.outputs.green_sha).toBeUndefined()
    expect(r.stdout).not.toContain(`Selected newest release-ready first-parent main commit ${f.a}`)
  })
})

describe('the release candidate is exactly one tested knope commit', () => {
  test('the squash-merged C=A+knope on main passes and exports C, A, the run URL and version', () => {
    const f = fixture()
    expect(f.c).not.toBe(f.releaseHead)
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
    expect(git(f.dir, 'rev-parse', 'origin/main')).toBe(f.c)
    expect(readFileSync(f.summary, 'utf8')).toContain('Release PR: #7')
  })

  test('an outside file is refused', () => expectRefusal(fixture('outside'), /not a knope versioned file/))
  test('a second commit after the knope commit is refused', () => expectRefusal(fixture('second'), /main|tested|tree/))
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
    ['userinfo in Actions URL', [{ context: READY, state: 'success', target_url: 'https://user@github.com/example/llamenos/actions/runs/101', description: 'placeholder' }]],
    ['port in Actions URL', [{ context: READY, state: 'success', target_url: 'https://github.com:444/example/llamenos/actions/runs/101', description: 'placeholder' }]],
  ])('%s readiness evidence is refused before tagging', (_name, statuses) => {
    const f = fixture()
    const typed = statuses as Status[]
    if (typed[0]?.description === 'placeholder') typed[0].description = `Full regression green at ${f.a}`
    setStatuses(f, f.a, typed)
    expectRefusal(f, /release-ready|regression|evidence|Actions run/i)
  })
})

describe('the dispatch is the current main squash of a reviewed release PR', () => {
  test('only workflow_dispatch on refs/heads/main is eligible', () => {
    const wrongRef = fixture()
    const wrongRefResult = runExact(wrongRef, 'validate', [], { DISPATCH_REF: 'refs/heads/release' })
    expect(wrongRefResult.status).toBe(1)
    expect(wrongRefResult.stderr).toMatch(/refs\/heads\/main/)
    expect(wrongRefResult.outputs.release_sha).toBeUndefined()

    const wrongEvent = fixture()
    const r = runExact(wrongEvent, 'validate', [], { EVENT_NAME: 'push' })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/workflow_dispatch/)
  })

  test('an older main commit or the pre-squash release head is refused', () => {
    const older = fixture()
    const oldResult = runExact(older, 'validate', [], { RELEASE_SHA: older.a })
    expect(oldResult.status).toBe(1)
    expect(oldResult.stderr).toMatch(/current.*main|main.*current/i)

    const branch = fixture()
    const branchResult = runExact(branch, 'validate', [], { RELEASE_SHA: branch.releaseHead })
    expect(branchResult.status).toBe(1)
    expect(branchResult.stderr).toMatch(/current.*main|main.*current/i)
  })

  test('no merged release PR associated with C is refused', () => {
    const f = fixture()
    setPulls(f, [])
    expectRefusal(f, /reviewed release PR|associated.*release/i)
  })

  test('an absent, stale, or superseded approval is refused', () => {
    const missing = fixture()
    setReviews(missing, [])
    expectRefusal(missing, /approved.*current head|reviewed release PR/i)

    const stale = fixture()
    setReviews(stale, [{ state: 'APPROVED', commit_id: stale.a, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } }])
    expectRefusal(stale, /approved.*current head|reviewed release PR/i)

    const changed = fixture()
    setReviews(changed, [
      { state: 'APPROVED', commit_id: changed.releaseHead, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } },
      { state: 'CHANGES_REQUESTED', commit_id: changed.releaseHead, submitted_at: '2026-12-20T00:01:00Z', user: { login: 'reviewer' } },
    ])
    expectRefusal(changed, /changes requested|reviewed release PR/i)
  })

  test('comments preserve approvals and unresolved change requests', () => {
    const objection = fixture()
    setReviews(objection, [
      { state: 'CHANGES_REQUESTED', commit_id: objection.releaseHead, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } },
      { state: 'COMMENTED', commit_id: objection.releaseHead, submitted_at: '2026-12-20T00:01:00Z', user: { login: 'reviewer' } },
      { state: 'APPROVED', commit_id: objection.releaseHead, submitted_at: '2026-12-20T00:02:00Z', user: { login: 'approver' } },
    ])
    setPermission(objection, 'approver', 'write')
    expectRefusal(objection, /changes requested/i)

    const approval = fixture()
    setReviews(approval, [
      { state: 'APPROVED', commit_id: approval.releaseHead, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } },
      { state: 'COMMENTED', commit_id: approval.releaseHead, submitted_at: '2026-12-20T00:01:00Z', user: { login: 'reviewer' } },
    ])
    const approved = runExact(approval, 'validate')
    expect(approved.status, approved.stderr).toBe(0)
  })

  test('only a later approval or dismissal supersedes a change request', () => {
    const approved = fixture()
    setReviews(approved, [
      { state: 'CHANGES_REQUESTED', commit_id: approved.releaseHead, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } },
      { state: 'APPROVED', commit_id: approved.releaseHead, submitted_at: '2026-12-20T00:01:00Z', user: { login: 'reviewer' } },
    ])
    const approvedResult = runExact(approved, 'validate')
    expect(approvedResult.status, approvedResult.stderr).toBe(0)

    const dismissed = fixture()
    setReviews(dismissed, [
      { state: 'CHANGES_REQUESTED', commit_id: dismissed.releaseHead, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } },
      { state: 'DISMISSED', commit_id: dismissed.releaseHead, submitted_at: '2026-12-20T00:01:00Z', user: { login: 'reviewer' } },
      { state: 'APPROVED', commit_id: dismissed.releaseHead, submitted_at: '2026-12-20T00:02:00Z', user: { login: 'approver' } },
    ])
    setPermission(dismissed, 'approver', 'admin')
    const dismissedResult = runExact(dismissed, 'validate')
    expect(dismissedResult.status, dismissedResult.stderr).toBe(0)
  })

  test('an unresolved change request survives a later release-head regeneration', () => {
    const f = fixture()
    setReviews(f, [
      { state: 'CHANGES_REQUESTED', commit_id: f.a, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } },
      { state: 'COMMENTED', commit_id: f.releaseHead, submitted_at: '2026-12-20T00:01:00Z', user: { login: 'reviewer' } },
      { state: 'APPROVED', commit_id: f.releaseHead, submitted_at: '2026-12-20T00:02:00Z', user: { login: 'approver' } },
    ])
    setPermission(f, 'approver', 'write')
    expectRefusal(f, /unresolved changes requested/i)
  })

  test('an outsider approval does not satisfy the release review gate', () => {
    const f = fixture()
    setPermission(f, 'reviewer', 'read')
    expectRefusal(f, /approved.*write.*maintain.*admin|approved.*authorit/i)
  })

  test.each(['write', 'maintain', 'admin'])('%s repository authority can approve a release', permission => {
    const f = fixture()
    setPermission(f, 'reviewer', permission)
    const r = runExact(f, 'validate')
    expect(r.status, r.stderr).toBe(0)
  })

  test('the merged tree must be the reviewed release head tree', () => {
    const f = fixture()
    setPulls(f, [{
      number: 7,
      state: 'closed',
      merged_at: '2026-12-20T00:00:00Z',
      merge_commit_sha: f.c,
      base: { ref: 'main' },
      head: { ref: 'release', sha: f.a, repo: { full_name: 'example/llamenos' } },
    }])
    setReviews(f, [{ state: 'APPROVED', commit_id: f.a, submitted_at: '2026-12-20T00:00:00Z', user: { login: 'reviewer' } }])
    expectRefusal(f, /tree|reviewed release head/i)
  })

  test('a transient PR lookup failure is fatal even with emergency override', () => {
    const f = fixture()
    setStatuses(f, f.a, [])
    const r = runExact(f, 'validate', [], {
      GH_FAIL_PR: '1', EMERGENCY_OVERRIDE: 'true', OVERRIDE_REASON: 'security hotfix',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/temporary GitHub API failure|gh api failed/i)
    expect(r.outputs.release_sha).toBeUndefined()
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
    permissions?: Record<string, string>
    steps?: Array<{ name?: string; uses?: string; env?: Record<string, string>; with?: { ref?: string } }>
  }>
}

describe('workflow wiring tags and builds the reviewed squash commit on main', () => {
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
    expect(doc.jobs.check?.permissions).toMatchObject({ 'pull-requests': 'read' })
    expect(doc.jobs.check?.steps?.find(s => s.name === 'Validate exact-tested release candidate')?.env).toMatchObject({
      DISPATCH_REF: '${{ github.ref }}',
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

  test('the real tag step tags squash-merged C, reachable from main and visible to the next release', () => {
    const f = fixture()
    const r = runTagStep(f)
    expect(r.status, r.output).toBe(0)
    expect(git(f.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(f.c)
    expect(git(f.dir, 'rev-parse', `${f.c}^`)).toBe(f.a)
    expect(git(f.dir, 'tag', '--merged', 'origin/main', '--list', 'v1.0.1')).toBe('v1.0.1')

    write(f.dir, { 'apps/worker/app.ts': 'export const app = 2\n' })
    git(f.dir, 'add', '--all')
    git(f.dir, 'commit', '--quiet', '-m', 'fix(worker): next release')
    const lastTag = spawnSync('bun', ['scripts/release/notes-scope.ts', 'last-tag'], { cwd: f.dir, encoding: 'utf8' })
    expect(lastTag.status, lastTag.stderr).toBe(0)
    expect(lastTag.stdout.trim()).toBe('v1.0.1')
  })

  test('an existing tag is accepted only at C and a wrong tag is never force-moved', () => {
    const good = fixture()
    git(good.dir, 'tag', 'v1.0.1', good.c)
    expect(runTagStep(good).status).toBe(0)
    expect(git(good.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(good.c)

    const advanced = advanceMain(good)
    expect(advanced).not.toBe(good.c)
    const retry = runTagStep(good)
    expect(retry.status, retry.output).toBe(0)
    expect(retry.output).toContain('leaving it unchanged')
    expect(git(good.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(good.c)

    const wrong = fixture()
    git(wrong.dir, 'tag', 'v1.0.1', wrong.a)
    const r = runTagStep(wrong)
    expect(r.status).toBe(1)
    expect(r.output).toMatch(/resolves to|already exists/i)
    expect(git(wrong.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(wrong.a)
  })

  test('main may advance before tagging, but an unreachable release commit is refused', () => {
    const advanced = fixture()
    advanceMain(advanced)
    const r = runTagStep(advanced)
    expect(r.status, r.output).toBe(0)
    expect(git(advanced.dir, 'rev-parse', 'refs/tags/v1.0.1^{commit}')).toBe(advanced.c)
    expect(git(advanced.dir, 'tag', '--merged', 'origin/main', '--list', 'v1.0.1')).toBe('v1.0.1')

    const unreachable = fixture()
    const refused = runTagStep(unreachable, unreachable.releaseHead)
    expect(refused.status).toBe(1)
    expect(refused.output).toMatch(/ancestor|reachable/i)
    expect(git(unreachable.dir, 'tag', '--list', 'v1.0.1')).toBe('')
  })

  test('the draft names C as target_commitish and notes/provenance use check evidence', () => {
    const text = readFileSync(RELEASE_YML, 'utf8')
    expect(text).toContain('ra_create_draft "v${NEW_VERSION}" "v${NEW_VERSION} API" release-notes.md "$RELEASE_SHA" false')
    expect(text).toContain('bun scripts/release/exact-release.ts evidence >> release-notes.md')
    expect(text).toContain('bun scripts/release/exact-release.ts provenance provenance.json')
  })
})
