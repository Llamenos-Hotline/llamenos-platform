import { describe, expect, it, afterAll } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { getJob, getStep, loadWorkflow, runShellStep, type WorkflowJob, type WorkflowStep } from './helpers/workflow-shell.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

interface Step extends WorkflowStep { if?: string }
interface Job extends Omit<WorkflowJob, 'steps'> { if?: string; needs?: string[]; steps: Step[] }
interface Action {
  inputs?: Record<string, { required?: boolean; default?: string }>
}

const ci = loadWorkflow('ci.yml')
const jobs = ci.jobs as Record<string, Job>
const job = (name: string): Job => getJob(ci, name) as Job
const step = (j: Job, name: string): Step => getStep(j, name) as Step
const ciText = readFileSync('.github/workflows/ci.yml', 'utf8')
const status = job('ci-status')
const statusText = ciText.slice(ciText.indexOf('\n  ci-status:'))

describe('#3801 consolidated job and required-context map', () => {
  it('removes the five redundant job definitions while retaining their owning jobs', () => {
    for (const removed of [
      'backend-integration-bun',
      'backend-bdd-opt-in',
      'no-generated-files-in-git',
      'verify-updater-config',
      'android-compile-check',
    ]) {
      expect(jobs, removed).not.toHaveProperty(removed)
      expect(status.needs ?? [], removed).not.toContain(removed)
      expect(statusText, removed).not.toContain(`needs.${removed}.result`)
    }
    for (const retained of ['backend-integration', 'backend-bdd', 'docs-guard', 'android-build-test']) {
      expect(jobs).toHaveProperty(retained)
      expect(status.needs).toContain(retained)
      expect(statusText).toContain(`check_job "${retained}"`)
    }
  })

  it('removes the dead desktop push trigger and its release-push-only changes guard', () => {
    const triggers = ciText.split('\njobs:\n')[0] ?? ''
    expect(triggers).not.toMatch(/^  push:/m)
    expect(triggers).not.toContain('branches: [desktop]')
    expect(job('changes').if).toBeUndefined()
    expect(ciText).not.toContain("github.event_name != 'push' || !startsWith(github.event.head_commit.message")
    expect(ciText).not.toContain('github.event.before')
    expect(ciText).not.toContain('github.event.after')
  })
})

describe('#3801 docs guards keep both checks as steps', () => {
  const docs = job('docs-guard')

  it('runs the generated-file and updater trust-anchor checks in docs-guard', () => {
    expect(step(docs, 'Check for tracked generated files').run).toContain('GENERATED_PATTERNS=')
    const updater = step(docs, 'Verify updater pubkey').run ?? ''
    expect(updater).toContain('plugins?.updater?.pubkey')
    expect(updater).toContain('minisign public key')
    expect(updater).toContain('PLACEHOLDERS=')
  })
})

describe('#3801 backend integration runs both real database tiers in one job', () => {
  const integration = job('backend-integration')

  it('keeps the vitest tier and adds the Bun-native tier with a clean migrated database', () => {
    const names = integration.steps.map((s) => s.name)
    const vitest = names.indexOf('Run backend integration tests')
    const reset = names.indexOf('Reset database for Bun-native integration tests')
    const migrate = names.indexOf('Apply migrations for Bun-native integration tests')
    const bun = names.indexOf('Run Bun-native integration tests')
    expect(vitest).toBeGreaterThanOrEqual(0)
    expect(reset).toBeGreaterThan(vitest)
    expect(migrate).toBeGreaterThan(reset)
    expect(bun).toBeGreaterThan(migrate)
    expect(step(integration, 'Run Bun-native integration tests').run).toContain('bun run test:worker:integration-bun')
    expect(step(integration, 'Run Bun-native integration tests').run).toContain('ran_files')
  })
})

describe('#3801 backend BDD owns the opt-in signed-webhook project', () => {
  const bdd = job('backend-bdd')
  const bootstraps = bdd.steps.filter((s) => s.uses === './.github/actions/bootstrap-backend')

  it('uses the shared bootstrap with Twilio only for the queue-only opt-in phase', () => {
    expect(bootstraps).toHaveLength(2)
    expect(bootstraps[0]?.with).not.toHaveProperty('twilio_account_sid')
    expect(bootstraps[1]?.if).toBe("needs.changes.outputs.revalidate == 'true'")
    expect(bootstraps[1]?.with).toMatchObject({
      twilio_account_sid: 'ACtest0000000000000000000000000000',
      twilio_auth_token: 'ci-test-twilio-auth-token-not-a-real-secret',
      twilio_phone_number: '+15559876543',
    })
    const optIn = step(bdd, 'Run opt-in backend BDD projects')
    expect(optIn.if).toBe("needs.changes.outputs.revalidate == 'true'")
    expect(optIn.run).toContain('bunx playwright test --project=backend-bdd-signed-webhooks --no-deps')
    expect(optIn.env?.TWILIO_AUTH_TOKEN).toBe('ci-test-twilio-auth-token-not-a-real-secret')
  })

  it('adds optional Twilio inputs without changing bootstraps that omit them', () => {
    const action = parseYaml(readFileSync('.github/actions/bootstrap-backend/action.yml', 'utf8')) as Action
    for (const input of ['twilio_account_sid', 'twilio_auth_token', 'twilio_phone_number']) {
      expect(action.inputs?.[input]).toMatchObject({ required: false, default: '' })
    }
    const actionText = readFileSync('.github/actions/bootstrap-backend/action.yml', 'utf8')
    expect(actionText).toContain('if [[ -n "$TWILIO_ACCOUNT_SID$TWILIO_AUTH_TOKEN$TWILIO_PHONE_NUMBER" ]]')
    expect(actionText).toContain('>> .env')
  })
})

describe('#3801 Android PR coverage stays in android-build-test', () => {
  it('compiles every former compile-gate source set in addition to running unit tests and lint', () => {
    const android = job('android-build-test')
    const build = step(android, 'Build debug APK + androidTest APK').run ?? ''
    for (const task of ['assembleDebug', 'compileDebugUnitTestKotlin', 'assembleDebugAndroidTest']) {
      expect(build).toContain(task)
    }
    expect(step(android, 'Run unit tests').run).toContain('testDebugUnitTest')
    expect(step(android, 'Lint').run).toContain('lintDebug')
    expect(android.if).toContain("needs.changes.outputs.pr_gate == 'true'")
  })
})

describe('#3801 verify-ci trace records selected suites and their ci.yml owners', () => {
  it('derives the selection from the real route table before Verify runs', () => {
    const verify = parseYaml(readFileSync('.github/workflows/fleet-verify.yml', 'utf8')) as { jobs: Record<string, Job> }
    const fleet = verify.jobs['fleet-verify']!
    const trace = step(fleet, 'Trace verify-ci suite selection and ci.yml coverage')
    expect(trace.run).toContain('testTargetsFor')
    expect(trace.run).toContain('orchestrator:')
    expect(trace.run).toContain('"worker-unit":')
    expect(trace.run).toContain('ci.yml:backend-unit')
    expect(trace.run).toContain('selected=')
    const names = fleet.steps.map((s) => s.name)
    expect(names.indexOf('Trace verify-ci suite selection and ci.yml coverage')).toBeLessThan(names.indexOf('Verify'))
  })

  it('executes the real trace against a real orchestrator diff', () => {
    const verify = parseYaml(readFileSync('.github/workflows/fleet-verify.yml', 'utf8')) as { jobs: Record<string, Job> }
    const trace = step(verify.jobs['fleet-verify']!, 'Trace verify-ci suite selection and ci.yml coverage')
    const dir = tmpDir('verify-ci-trace-')
    try {
      cpSync('orchestrator', join(dir, 'orchestrator'), { recursive: true })
      symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir')
      const git = (...args: string[]): void => {
        execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
      }
      git('init', '--quiet', '--initial-branch=main')
      git('config', 'user.name', 'Trace Test')
      git('config', 'user.email', 'trace@example.invalid')
      git('add', 'orchestrator')
      git('commit', '--quiet', '-m', 'base')
      writeFileSync(join(dir, 'orchestrator/src/trace-fixture.ts'), 'export {}\n')
      git('add', 'orchestrator/src/trace-fixture.ts')
      git('commit', '--quiet', '-m', 'route an orchestrator change')
      const result = runShellStep(trace.run ?? '', { BASE_SHA: 'HEAD^', HEAD_SHA: 'HEAD' }, dir)
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
      expect(result.stdout).toContain('verify-ci trace: changed=1 selected=orchestrator')
      expect(result.stdout).toContain('selected=orchestrator ci=ci.yml:backend-unit')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('#3801 ECIES regression guard is single-pass and still rejects active pseudocode', () => {
  const script = 'scripts/check-ecies-active.sh'

  it('uses one awk scan instead of forking grep for every line', () => {
    const source = readFileSync(script, 'utf8')
    expect(source).toContain("awk '")
    expect(source).not.toContain('while IFS= read -r line')
  })

  it('fails on a planted forbidden term in an active section of a real protocol copy', () => {
    const dir = tmpDir('ecies-guard-')
    try {
      const protocol = join(dir, 'protocol')
      cpSync('docs/protocol', protocol, { recursive: true })
      const index = join(protocol, 'PROTOCOL.md')
      writeFileSync(index, `## 1. Active test section\n\neciesWrapKey(devicePublicKey, noteKey)\n\n${readFileSync(index, 'utf8')}`)
      const result = spawnSync('bash', [script], {
        cwd: process.cwd(),
        env: { ...process.env, ECIES_PROTOCOL_DIR: protocol },
        encoding: 'utf8',
        timeout: 1000,
      })
      expect(result.error).toBeUndefined()
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(1)
      expect(result.stdout).toContain('eciesWrapKey')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes the current active protocol sections', () => {
    const result = spawnSync('bash', [script], { cwd: process.cwd(), encoding: 'utf8', timeout: 1000 })
    expect(result.error).toBeUndefined()
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
  })
})
