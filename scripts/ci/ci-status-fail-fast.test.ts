// @suite: repo
// ci.yml's `ci-status` step against fail-fast cancellations (#3869).
//
// The step's own `run:` script is extracted from ci.yml and executed, with the
// `needs.<job>.result` expressions replaced by values and `gh` replaced by a stub
// that serves a canned job list. The property that matters: CANCELLATION NEVER
// LETS A RUN GO GREEN. A cancelled required job is NO VERDICT, ci-status exits 1,
// and the merge group ejects — while only the job that really failed is reported
// as a failure, and the cause is named.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

interface Step {
  name?: string
  run?: string
}
interface Workflow {
  jobs: Record<string, { needs?: string[]; steps?: Step[] }>
}

const ci = Bun.YAML.parse(readFileSync(join(import.meta.dir, '..', '..', '.github', 'workflows', 'ci.yml'), 'utf8')) as Workflow
const statusJob = ci.jobs['ci-status']
const NEEDS = statusJob.needs as string[]
const SCRIPT = statusJob.steps!.find((s) => s.name === 'Check all required jobs')!.run!

let dir: string
beforeAll(() => {
  dir = tmpDir('ci-status-fail-fast-')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

interface FakeJob {
  name: string
  conclusion: string | null
  runner_name?: string
  completed_at?: string
  steps?: Array<{ name: string; conclusion: string | null }>
}

const failedAt = (name: string, minute: number, step = 'Run tests'): FakeJob => ({
  name,
  conclusion: 'failure',
  runner_name: 'r',
  completed_at: `2026-12-17T10:${String(minute).padStart(2, '0')}:00Z`,
  steps: [{ name: step, conclusion: 'failure' }],
})
const cancelledAt = (name: string, minute: number): FakeJob => ({
  name,
  conclusion: 'cancelled',
  runner_name: 'r',
  completed_at: `2026-12-17T10:${String(minute).padStart(2, '0')}:00Z`,
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Run tests', conclusion: 'cancelled' },
  ],
})

/** Run ci-status with these results (everything else `success`) and this job list (null: the API call fails). */
function runStatus(results: Record<string, string>, jobs: FakeJob[] | null): { code: number; out: string; summary: string } {
  const script = SCRIPT.replace(/\$\{\{\s*needs\.([\w-]+)\.result\s*\}\}/g, (_, id: string) => results[id] ?? 'success')
  const bin = join(dir, 'bin')
  const jobsFile = join(dir, 'jobs.json')
  const summary = join(dir, 'summary.md')
  writeFileSync(summary, '')
  Bun.spawnSync(['mkdir', '-p', bin])
  if (jobs === null) {
    writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\necho "gh: HTTP 500" >&2\nexit 1\n')
  } else {
    writeFileSync(jobsFile, JSON.stringify({ jobs }))
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env bash\nfilter=""\nwhile [[ $# -gt 0 ]]; do\n  if [[ "$1" == "--jq" ]]; then\n    filter="$2"\n    shift 2\n  else\n    shift\n  fi\ndone\njq -r "$filter" "${jobsFile}"\n`,
    )
  }
  chmodSync(join(bin, 'gh'), 0o755)
  const r = Bun.spawnSync(['bash', '-e', '-c', script], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      GH_TOKEN: 't',
      REPO: 'o/r',
      RUN_ID: '1',
      RUN_ATTEMPT: '1',
      MIGRATION_DID_NOT_RUN: '',
      GITHUB_STEP_SUMMARY: summary,
    },
  })
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), summary: readFileSync(summary, 'utf8') }
}

describe('ci-status and fail-fast cancellations (#3869)', () => {
  test('the expensive suites and the cheap suites that decide them are required by ci-status', () => {
    for (const id of ['ios-build-test', 'ios-e2e', 'android-build-test', 'android-release-logcat', 'android-e2e', 'desktop-e2e', 'e2e', 'backend-bdd', 'backend-unit', 'repo-tests', 'lint', 'build']) {
      expect(NEEDS).toContain(id)
    }
  })

  test('all green passes; skipped counts as passing', () => {
    const r = runStatus({ 'ios-e2e': 'skipped' }, [])
    expect(r.code).toBe(0)
    expect(r.out).toContain('All checks passed!')
  })

  test('NEVER GREEN: a cheap failure with the e2e tier cancelled fails ci-status, and only the cause is a failure', () => {
    const r = runStatus(
      { 'repo-tests': 'failure', e2e: 'cancelled', 'ios-e2e': 'cancelled', 'android-e2e': 'cancelled', 'desktop-e2e': 'cancelled' },
      [
        failedAt('repo-tests', 6),
        cancelledAt('e2e (1)', 8),
        cancelledAt('ios-e2e / ui (0)', 8),
        cancelledAt('android-e2e (0)', 8),
        cancelledAt('E2E (Linux)', 8),
      ],
    )
    expect(r.code, 'a cancelled required job must never read as passing').toBe(1)
    expect(r.out).toContain('Failed jobs: repo-tests(failure)')
    expect(r.out).not.toMatch(/Failed jobs:.*e2e/)
    expect(r.out).not.toMatch(/Failed jobs:.*ios-e2e/)
    expect(r.out).toContain('First real failure: repo-tests')
    expect(r.out).toContain('No-verdict jobs (infrastructure, not failures):')
    for (const id of ['e2e', 'ios-e2e', 'android-e2e', 'desktop-e2e']) {
      expect(r.out).toContain(`${id}(cancelled)`)
    }
    expect(r.summary).toContain('**repo-tests**')
    expect(r.summary).toContain('fail-fast')
    expect(r.summary).toContain('genuine failures')
  })

  test('NEVER GREEN: every job cancelled with no failure at all is still red (a lost run, not a pass)', () => {
    const r = runStatus({ e2e: 'cancelled', 'ios-e2e': 'cancelled', lint: 'cancelled' }, [
      cancelledAt('e2e (1)', 8),
      cancelledAt('ios-e2e / ui (0)', 8),
      cancelledAt('lint', 8),
    ])
    expect(r.code).toBe(1)
    expect(r.out).not.toContain('Failed jobs:')
    expect(r.out).toContain('re-queue unchanged')
  })

  test('a single cancelled required job with everything else green is red', () => {
    const r = runStatus({ 'ios-e2e': 'cancelled' }, [cancelledAt('ios-e2e / ui (0)', 8)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('ios-e2e(cancelled)')
  })

  test('an unreadable job list reports every failure as a failure, with no attribution, and stays red', () => {
    const r = runStatus({ 'repo-tests': 'failure', e2e: 'cancelled' }, null)
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: repo-tests(failure)')
    expect(r.out).toContain('No-verdict jobs (infrastructure, not failures): e2e(cancelled)')
  })

  test('a failure with no cancellation anywhere reads exactly as before', () => {
    const r = runStatus({ lint: 'failure' }, [failedAt('lint', 3)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: lint(failure)')
    expect(r.out).toContain('First real failure: lint')
  })

  test('with two real failures the earliest-completed one is the cause', () => {
    const r = runStatus(
      { 'backend-bdd': 'failure', e2e: 'failure', 'desktop-e2e': 'cancelled' },
      [failedAt('e2e', 30), failedAt('backend-bdd', 11), cancelledAt('E2E (Linux)', 40)],
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('First real failure: backend-bdd')
    const failed = r.out.match(/^Failed jobs:(.*)$/m)![1]
    expect(failed).toContain('backend-bdd(failure)')
    expect(failed).toContain('e2e(failure)')
    expect(failed).not.toContain('desktop-e2e')
  })

  test('an iOS Boot simulator failure is infrastructure and stays red', () => {
    const r = runStatus({ 'ios-e2e': 'failure' }, [failedAt('ios-e2e / ui (0)', 10, 'Boot simulator')])
    expect(r.code).toBe(1)
    expect(r.out).toContain('No-verdict jobs (infrastructure, not failures): ios-e2e(failure)')
    expect(r.out).not.toContain('Failed jobs:')
    expect(r.out).not.toContain('First real failure:')
    expect(r.summary).toContain('### ci-status: INFRASTRUCTURE — no verdict, not failed')
  })

  test('a real failure in one shard keeps the whole matrix failed when another shard cannot boot', () => {
    const r = runStatus({ 'ios-e2e': 'failure' }, [
      failedAt('ios-e2e / ui (0)', 10, 'Boot simulator'),
      failedAt('ios-e2e / ui (1)', 12, 'Run XCUITests'),
    ])
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: ios-e2e(failure)')
    expect(r.out).not.toContain('No-verdict jobs:')
    expect(r.summary).not.toContain('INFRASTRUCTURE')
  })

  test('a Boot simulator failure is not the first real failure when a genuine test failure also exists', () => {
    const r = runStatus(
      { 'ios-e2e': 'failure', 'ios-build-test': 'failure', 'desktop-e2e': 'cancelled' },
      [
        failedAt('ios-e2e / ui (0)', 10, 'Boot simulator'),
        failedAt('ios-build-test', 12),
        cancelledAt('E2E (Linux)', 14),
      ],
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: ios-build-test(failure)')
    expect(r.out).toMatch(/No-verdict jobs \(infrastructure, not failures\):.*ios-e2e\(failure\)/)
    expect(r.out).toContain('First real failure: ios-build-test')
    const realFailures = r.summary.split('Every real failure, earliest first:\n\n')[1].split('\n\nJobs cancelled')[0]
    expect(realFailures).toBe('- ios-build-test')
  })
})
