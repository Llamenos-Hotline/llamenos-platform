import { describe, it, expect } from 'vitest'
import { getJob, getStep, loadWorkflow, runShellStep, type WorkflowJob } from './helpers/workflow-shell'

/**
 * Rail for #3788: `android-build-test` (the Android unit tests and lint) and
 * `backend-bdd` report on the pull request head as well as in the merge queue.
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
  R_IOS_COMPILE: 'skipped', R_ANDROID_COMPILE: 'skipped', R_IOS_BUILD: 'skipped', R_ANDROID_BUILD: 'skipped',
  R_IOS_E2E: 'skipped', R_ANDROID_E2E: 'skipped', R_E2E: 'skipped', R_DESKTOP_E2E: 'skipped',
  R_BACKEND_BDD: 'skipped', R_CRYPTO: 'skipped',
}

function audit(event: string, overrides: Record<string, string>) {
  return runShellStep(script, { ...quiet, EVENT_NAME: event, GITHUB_STEP_SUMMARY: '/dev/null', ...overrides })
}

describe('platform-suite-coverage audits the two jobs moved onto pull_request (#3788)', () => {
  it('reads both jobs\' results — the audit cannot see a skip it was never handed', () => {
    const job = getJob(ci, 'platform-suite-coverage') as WorkflowJob & { needs: string[] }
    expect(job.needs).toEqual(expect.arrayContaining(['android-build-test', 'backend-bdd']))
    expect(script).toContain('R_ANDROID_BUILD')
    expect(script).toContain('R_BACKEND_BDD')
  })

  it.each([
    ['android-build-test', { ANDROID: 'true', R_ANDROID_COMPILE: 'success' }, 'R_ANDROID_BUILD'],
    ['backend-bdd', { BACKEND: 'true' }, 'R_BACKEND_BDD'],
  ])('a pull_request with the flag set and %s SKIPPED is a gap, not a deferral', (job, flags, resultVar) => {
    const r = audit('pull_request', { ...flags, [resultVar as string]: 'skipped' })
    expect(r.status, `a skipped ${job} with its flag set must fail the audit:\n${r.stdout}${r.stderr}`).toBe(1)
    expect(r.stderr + r.stdout).toContain(job)
    expect(r.stderr + r.stdout).not.toContain('deferred')
  })

  it.each([
    ['android-build-test', { ANDROID: 'true', R_ANDROID_COMPILE: 'success' }, 'R_ANDROID_BUILD'],
    ['backend-bdd', { BACKEND: 'true' }, 'R_BACKEND_BDD'],
  ])('a pull_request where %s RAN (success or failure) is not a coverage gap', (_job, flags, resultVar) => {
    for (const result of ['success', 'failure'] as Result[]) {
      // `failure` is the job's own verdict, which ci-status reports; the audit is only about skips.
      const r = audit('pull_request', { ...flags, [resultVar as string]: result })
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
      ANDROID: 'true', R_ANDROID_COMPILE: 'success', R_ANDROID_BUILD: 'success',
      DESKTOP: 'true', BACKEND: 'true', R_BACKEND_BDD: 'success',
      // e2e, desktop-e2e and android-e2e are skipped by design on a PR.
    })
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(r.stdout).toContain('android-e2e')
    expect(r.stdout).toContain('desktop-e2e')
    expect(r.stdout).not.toMatch(/deferred='[^']*(android-build-test|backend-bdd)/)
  })

  it('the merge queue behaviour is unchanged: a skip of either job with its flag set is a gap', () => {
    for (const event of ['merge_group', 'workflow_dispatch']) {
      expect(audit(event, { ANDROID: 'true', R_ANDROID_BUILD: 'skipped', R_ANDROID_E2E: 'success' }).status).toBe(1)
      expect(audit(event, { BACKEND: 'true', DESKTOP: 'true', R_BACKEND_BDD: 'skipped', R_E2E: 'success', R_DESKTOP_E2E: 'success' }).status).toBe(1)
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
