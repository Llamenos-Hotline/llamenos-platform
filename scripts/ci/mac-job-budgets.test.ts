// @suite: repo
// The four self-hosted Mac jobs serialize cold Bun installs through one lock.
// Their job caps must include the complete disk wait and install window in
// addition to the work and cleanup budget they already carried.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')

interface Step {
  name?: string
  uses?: string
  'timeout-minutes'?: number
  env?: Record<string, string>
}
interface Job {
  'timeout-minutes'?: number
  steps?: Step[]
}

function job(file: string, id: string): Job {
  const path = join(ROOT, '.github/workflows', file)
  const workflow = Bun.YAML.parse(readFileSync(path, 'utf8')) as { jobs: Record<string, Job> }
  const found = workflow.jobs[id]
  if (!found) throw new Error(`missing workflow job: ${file}:${id}`)
  return found
}

function requiredMinutes(file: string, id: string, workAndCleanup: number): number {
  const current = job(file, id)
  const steps = current.steps ?? []
  const diskWait = steps.find((step) => step.name?.startsWith("Guard the runner's disk headroom"))?.['timeout-minutes'] ?? 0
  const installs = steps.filter((step) => step.uses === './.github/actions/bun-install')
  expect(installs).toHaveLength(1)
  const install = installs[0]
  if (!install) throw new Error(`missing Bun install step: ${file}:${id}`)
  const attempts = Number(install.env?.BUN_INSTALL_MAX_ATTEMPTS)
  const diagnosticAttempts = Number(install.env?.BUN_INSTALL_DIAGNOSTIC_ATTEMPT)
  const lockWaitSeconds = Number(install.env?.BUN_INSTALL_LOCK_WAIT_SEC)
  const attemptBudgetSeconds = 120
  const killGraceSeconds = 15
  expect(diagnosticAttempts).toBe(1)
  const installSeconds = lockWaitSeconds + (attempts + diagnosticAttempts) * (attemptBudgetSeconds + killGraceSeconds)
  expect(installSeconds).toBe(2355)
  return workAndCleanup + diskWait + Math.ceil(installSeconds / 60)
}

describe('self-hosted Mac job budgets include the serialized install window', () => {
  test.each([
    ['ci.yml', 'ios-build-test', 45, 121],
    ['ci.yml', 'ios-compile-check', 30, 106],
    ['ios-e2e.yml', 'build', 45, 121],
    ['ios-e2e.yml', 'ui', 65, 105],
  ])('%s:%s has its original work/cleanup budget plus disk wait and install', (file, id, workAndCleanup, expected) => {
    const required = requiredMinutes(file, id, workAndCleanup)
    expect(required).toBe(expected)
    expect(job(file, id)['timeout-minutes']).toBe(required)
  })

  test('ui keeps its 50-minute test cap and a 15-minute setup/cleanup reserve', () => {
    const steps = job('ios-e2e.yml', 'ui').steps ?? []
    const tests = steps.find((step) => step.name?.startsWith('Run XCUITests'))
    const warmup = steps.find((step) => step.name?.startsWith('Warm the app'))
    expect(tests?.['timeout-minutes']).toBe(50)
    expect(tests?.env?.STEP_TIMEOUT_MIN).toBe('50')
    expect(warmup?.['timeout-minutes']).toBe(10)
    expect(65 - Number(tests?.['timeout-minutes'])).toBeGreaterThanOrEqual(Number(warmup?.['timeout-minutes']))
  })
})
