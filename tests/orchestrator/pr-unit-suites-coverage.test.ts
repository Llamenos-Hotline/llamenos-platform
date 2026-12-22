import { describe, it, expect, afterAll } from 'vitest'
import { getJob, getStep, loadWorkflow, runShellStep, type WorkflowJob } from './helpers/workflow-shell'
import { cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

/**
 * Rail for #3788: `android-build-test` (the Android unit tests and lint),
 * `android-release-logcat` (the release APK scan, #3916) and `backend-bdd` report on
 * the pull request head as well as in the merge queue.
 *
 * `ci-status` reads `skipped` as a pass, so the one thing standing between "this
 * job quietly stopped running on PRs" and a green PR is `platform-suite-coverage`.
 * Before #3788 it recorded a skipped `android-build-test` / `backend-bdd` on
 * `pull_request` as `deferred` — a warning annotation, exit 0. Now that the jobs
 * are meant to run there, a skip with the flag set is wiring drift and must exit 1.
 *
 * Runs the audit step's real `run:` block, parsed from ci.yml, never a copy.
 */

const ci = loadWorkflow('ci.yml')
const script = (getStep(getJob(ci, 'platform-suite-coverage'), 'Audit suite coverage for the changed paths') as { run: string }).run

type Result = 'success' | 'skipped' | 'failure'

const quiet: Record<string, string> = {
  IOS: 'false', IOS_COMPILE: 'false', ANDROID: 'false', DESKTOP: 'false', BACKEND: 'false', CRYPTO: 'false',
  // The audit runs under `set -u`: an unset flag would fail it whatever was skipped.
  DESKTOP_FORCED_FULL: 'false', ANDROID_FORCED_FULL: 'false', IOS_FORCED_FULL: 'false',
  R_IOS_COMPILE: 'skipped', R_IOS_BUILD: 'skipped', R_ANDROID_BUILD: 'skipped', R_ANDROID_LOGCAT: 'skipped',
  R_IOS_E2E: 'skipped', R_ANDROID_E2E: 'skipped', R_E2E: 'skipped', R_DESKTOP_E2E: 'skipped',
  R_BACKEND_BDD: 'skipped', R_CRYPTO: 'skipped',
}

function audit(event: string, overrides: Record<string, string>) {
  return runShellStep(script, { ...quiet, EVENT_NAME: event, GITHUB_STEP_SUMMARY: '/dev/null', ...overrides })
}

/** Every job that must report on a pull_request: its path flags and the result the audit reads. */
const PR_JOBS: [string, Record<string, string>, string][] = [
  ['android-build-test', { ANDROID: 'true' }, 'R_ANDROID_BUILD'],
  ['android-release-logcat', { ANDROID: 'true' }, 'R_ANDROID_LOGCAT'],
  ['backend-bdd', { BACKEND: 'true' }, 'R_BACKEND_BDD'],
]

/** Every PR job ran, so a test can change one result and attribute the outcome to it. */
const allRan = Object.fromEntries(PR_JOBS.map(([, , resultVar]) => [resultVar, 'success']))

describe('platform-suite-coverage audits the jobs that report on pull_request (#3788)', () => {
  it('reads each job\'s result — the audit cannot see a skip it was never handed', () => {
    const job = getJob(ci, 'platform-suite-coverage') as WorkflowJob & { needs: string[] }
    for (const [name, , resultVar] of PR_JOBS) {
      expect(job.needs).toContain(name)
      expect(script).toContain(resultVar)
    }
  })

  it.each(PR_JOBS)('a pull_request with the flag set and %s SKIPPED is a gap, not a deferral', (job, flags, resultVar) => {
    const r = audit('pull_request', { ...flags, ...allRan, [resultVar]: 'skipped' })
    expect(r.status, `a skipped ${job} with its flag set must fail the audit:\n${r.stdout}${r.stderr}`).toBe(1)
    expect(r.stderr + r.stdout).toContain(job)
    expect(r.stderr + r.stdout).not.toContain('deferred')
  })

  it.each(PR_JOBS)('a pull_request where %s RAN (success or failure) is not a coverage gap', (_job, flags, resultVar) => {
    for (const result of ['success', 'failure'] as Result[]) {
      // `failure` is the job's own verdict, which ci-status reports; the audit is only about skips.
      const r = audit('pull_request', { ...flags, ...allRan, [resultVar]: result })
      expect(r.status, `${result}: ${r.stdout}${r.stderr}`).toBe(0)
    }
  })

  it('a docs-only pull_request — every flag false, every job skipped — skips cleanly with no gap', () => {
    const r = audit('pull_request', {})
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(r.stdout).toContain("gap='none'")
  })

  it('the suites that stay queue-only are still only a warning on pull_request', () => {
    const r = audit('pull_request', {
      ANDROID: 'true', DESKTOP: 'true', BACKEND: 'true', ...allRan,
      // e2e, desktop-e2e and android-e2e are skipped by design on a PR.
    })
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(r.stdout).toContain('android-e2e')
    expect(r.stdout).toContain('desktop-e2e')
    expect(r.stdout).not.toMatch(/deferred='[^']*(android-build-test|android-release-logcat|backend-bdd)/)
  })

  it.each(PR_JOBS)('in the merge queue too, a skipped %s with its flag set is a gap', (job, flags, resultVar) => {
    for (const event of ['merge_group', 'workflow_dispatch']) {
      const ran = { ...flags, ...allRan, R_ANDROID_E2E: 'success', R_E2E: 'success', R_DESKTOP_E2E: 'success' }
      expect(audit(event, ran).status, `${event}: the control must pass`).toBe(0)
      const r = audit(event, { ...ran, [resultVar]: 'skipped' })
      expect(r.status, `${event}: ${r.stdout}${r.stderr}`).toBe(1)
      expect(r.stderr + r.stdout).toContain(job)
    }
  })
})

describe('`pr_gate` is the pull_request event and nothing else (#3788)', () => {
  it('the `changes` job derives pr_gate from the event, never from a path flag', () => {
    const changes = getJob(ci, 'changes') as WorkflowJob & { outputs: Record<string, string> }
    expect(changes.outputs['pr_gate']).toBe("${{ github.event_name == 'pull_request' }}")
    expect(changes.outputs['revalidate']).not.toContain('pull_request')
  })
})
