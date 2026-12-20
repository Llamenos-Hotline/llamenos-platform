// @suite: repo
// ci.yml's `ci-status` step against early-exited jobs (#3787).
//
// The step's own `run:` script is extracted from ci.yml and executed, with the
// `needs.<job>.result` expressions replaced by values and `gh` replaced by a stub
// that serves a canned job list. What is asserted is what ci-status prints and
// whether it exits non-zero: an early exit is never a pass, it is never reported as
// an independent failure, and the first real failure is named as the cause.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  dir = mkdtempSync(join(tmpdir(), 'ci-status-early-exit-'))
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
const stoppedEarly = (name: string, id: string, minute: number, phase = ''): FakeJob => ({
  name,
  conclusion: 'failure',
  runner_name: 'r',
  completed_at: `2026-12-17T10:${String(minute).padStart(2, '0')}:00Z`,
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: `queue-early-exit:${id}${phase}`, conclusion: 'failure' },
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

describe('ci-status and early exits', () => {
  test('the jobs that early-exit are required by ci-status', () => {
    for (const id of ['ios-build-test', 'ios-e2e', 'android-build-test', 'android-e2e', 'desktop-e2e', 'e2e', 'backend-bdd', 'backend-bdd-opt-in']) {
      expect(NEEDS).toContain(id)
    }
  })

  test('all green passes', () => {
    const r = runStatus({}, [])
    expect(r.code).toBe(0)
    expect(r.out).toContain('All checks passed!')
  })

  test('the first real failure is the cause; the early exits it caused are not reported as failures', () => {
    const r = runStatus(
      { 'ios-build-test': 'failure', 'ios-e2e': 'failure', 'android-e2e': 'failure' },
      [
        stoppedEarly('ios-e2e / ui (0)', 'ios-e2e', 12),
        failedAt('ios-build-test', 10),
        stoppedEarly('android-e2e (1)', 'android-e2e', 14, ':before-bootstrap-backend'),
      ],
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: ios-build-test(failure)')
    expect(r.out).not.toMatch(/Failed jobs:.*ios-e2e/)
    expect(r.out).not.toMatch(/Failed jobs:.*android-e2e/)
    expect(r.out).toContain('First real failure: ios-build-test')
    const stopped = r.out.match(/Stopped early by it \(not independent failures\):(.*)/)![1]
    expect(stopped).toContain('ios-e2e(failure)')
    expect(stopped).toContain('android-e2e(failure)')
    expect(r.summary).toContain('**ios-build-test**')
  })

  test('with two real failures the earliest-completed one is the cause', () => {
    const r = runStatus(
      { 'backend-bdd': 'failure', e2e: 'failure', 'desktop-e2e': 'failure' },
      [failedAt('e2e', 30), failedAt('backend-bdd', 11), stoppedEarly('E2E (ubuntu-24.04)', 'desktop-e2e', 40)],
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('First real failure: backend-bdd')
    const failed = r.out.match(/^Failed jobs:(.*)$/m)![1]
    expect(failed).toContain('backend-bdd(failure)')
    expect(failed).toContain('e2e(failure)')
    expect(failed).not.toContain('desktop-e2e')
    expect(r.out).toMatch(/Stopped early by it \(not independent failures\): desktop-e2e\(failure\)/)
  })

  test('an early exit is never a pass, even when the job that caused it cannot be found', () => {
    const r = runStatus({ 'ios-e2e': 'failure' }, [stoppedEarly('ios-e2e / ui (0)', 'ios-e2e', 12)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('First real failure: none found')
  })

  test('an unreadable job list reports every failure as a failure, with no attribution', () => {
    const r = runStatus({ 'ios-build-test': 'failure', 'ios-e2e': 'failure' }, null)
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: ios-build-test(failure) ios-e2e(failure)')
    expect(r.out).not.toContain('Stopped early')
  })

  test('a failure with no early exit anywhere reads exactly as before', () => {
    const r = runStatus({ lint: 'failure' }, [failedAt('lint', 3)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: lint(failure)')
    expect(r.out).not.toContain('Stopped early')
  })

  test('a no-verdict job is still infrastructure, not an early exit', () => {
    const r = runStatus({ 'ios-e2e': 'cancelled' }, [])
    expect(r.code).toBe(1)
    expect(r.out).toContain('No-verdict jobs (infrastructure, not failures): ios-e2e(cancelled)')
    expect(r.out).not.toContain('Stopped early')
  })

  test('an iOS Boot simulator failure is infrastructure and stays red', () => {
    const r = runStatus({ 'ios-e2e': 'failure' }, [failedAt('ios-e2e / ui (0)', 10, 'Boot simulator')])
    expect(r.code).toBe(1)
    expect(r.out).toContain('No-verdict jobs (infrastructure, not failures): ios-e2e(failure)')
    expect(r.out).not.toContain('Failed jobs:')
    expect(r.out).not.toContain('First real failure:')
    expect(r.out).toContain('Affected jobs:   - ios-e2e / ui (0): failure, runner=r, stopped step=Boot simulator')
    expect(r.summary).toContain('### ci-status: INFRASTRUCTURE — no verdict, not failed')
    expect(r.summary).toContain('Boot simulator step failure')
    expect(r.summary).toContain('  - ios-e2e / ui (0): failure, runner=r, stopped step=Boot simulator')
  })

  test('a real failure in one shard keeps the whole matrix failed when another shard cannot boot', () => {
    const r = runStatus({ 'ios-e2e': 'failure' }, [
      failedAt('ios-e2e / ui (0)', 10, 'Boot simulator'),
      failedAt('ios-e2e / ui (1)', 12, 'Run XCUITests'),
    ])
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: ios-e2e(failure)')
    expect(r.out).not.toContain('No-verdict jobs:')
    expect(r.out).not.toContain('re-queue unchanged')
    expect(r.summary).not.toContain('INFRASTRUCTURE')
  })

  test('a Boot simulator failure is not the first real failure when a genuine test failure also exists', () => {
    const r = runStatus(
      { 'ios-e2e': 'failure', 'ios-build-test': 'failure', 'desktop-e2e': 'failure' },
      [
        failedAt('ios-e2e / ui (0)', 10, 'Boot simulator'),
        failedAt('ios-build-test', 12),
        stoppedEarly('desktop-e2e', 'desktop-e2e', 14),
      ],
    )
    expect(r.code).toBe(1)
    expect(r.out).toContain('Failed jobs: ios-build-test(failure)')
    expect(r.out).toContain('No-verdict jobs (infrastructure, not failures): ios-e2e(failure)')
    expect(r.out).toContain('First real failure: ios-build-test')
    const realFailures = r.summary.split('Every real failure, earliest first:\n\n')[1].split('### ci-status:')[0]
    expect(realFailures).toBe('- ios-build-test\n')
  })
})
