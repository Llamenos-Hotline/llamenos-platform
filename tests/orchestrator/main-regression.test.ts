import { readFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it, afterAll } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  CLIENTS,
  RELEASE_READY_CONTEXT,
  TRACKING_TITLE,
  clientContext,
  parseTrackingBody,
  recordRegression,
  routeRegression,
  type Client,
  type ClientOutcome,
  type CommitStatus,
  type RegressionIo,
  type TrackingIssue,
} from '../../.github/scripts/main-regression.js'
import { injectCanaryJob } from '../../.github/scripts/gen-android-nightly.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'
import { evalTemplate, truthy, type ExprValue } from './helpers/github-expr.js'

afterAll(cleanupTmpDirs)

const ROOT = join(__dirname, '..', '..')
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const RUN_A = 'https://github.com/example/llamenos/actions/runs/101'
const RUN_B = 'https://github.com/example/llamenos/actions/runs/102'
const outcomes = (desktop: ClientOutcome, android: ClientOutcome, ios: ClientOutcome): Record<Client, ClientOutcome> => ({ desktop, android, ios })

class FakeIo implements RegressionIo {
  issues: TrackingIssue[] = []
  statuses: CommitStatus[] = []
  posted: Array<{ sha: string; status: CommitStatus }> = []
  created = 0
  updated: number[] = []
  closed: number[] = []
  comments: number[] = []
  failReads = false

  listIssues(): TrackingIssue[] {
    if (this.failReads) throw new Error('API unavailable')
    return this.issues
  }
  getStatuses(): CommitStatus[] {
    if (this.failReads) throw new Error('API unavailable')
    return this.statuses
  }
  postStatus(sha: string, status: CommitStatus): void {
    this.posted.push({ sha, status })
  }
  createIssue(title: string, body: string): number {
    this.created += 1
    const number = 900 + this.created
    this.issues.push({ number, title, body })
    return number
  }
  updateIssue(number: number, body: string): void {
    this.updated.push(number)
    const issue = this.issues.find(i => i.number === number)
    if (issue) issue.body = body
  }
  commentIssue(number: number): void {
    this.comments.push(number)
  }
  closeIssue(number: number): void {
    this.closed.push(number)
    this.issues = this.issues.filter(i => i.number !== number)
  }
}

function record(io: FakeIo, result: Record<Client, ClientOutcome>, sha = SHA_A, runUrl = RUN_A): void {
  recordRegression(io, { sha, runUrl, outcomes: result, evidence: 'failed jobs and suspects' })
}

describe('exact-SHA full-regression evidence (#3802 stage 1)', () => {
  it('posts green release-ready and per-client statuses to the tested SHA, with the run as evidence', () => {
    const io = new FakeIo()
    record(io, outcomes('success', 'success', 'success'))

    expect(io.posted.map(p => p.sha)).toEqual(Array(4).fill(SHA_A))
    expect(io.posted.map(p => p.status.context).sort()).toEqual([RELEASE_READY_CONTEXT, ...CLIENTS.map(clientContext)].sort())
    for (const p of io.posted) {
      expect(p.status.state).toBe('success')
      expect(p.status.target_url).toBe(RUN_A)
      expect(p.status.description).toContain(SHA_A)
    }
  })

  it('never writes release-ready green for a partial or missing verdict', () => {
    for (const result of [outcomes('success', 'failure', 'success'), outcomes('success', 'none', 'success')]) {
      const io = new FakeIo()
      record(io, result)
      const ready = io.posted.find(p => p.status.context === RELEASE_READY_CONTEXT)
      expect(ready?.status.state).not.toBe('success')
    }
  })

  it('refuses a branch name, merge ref, short SHA, or evidence URL unrelated to the run', () => {
    for (const bad of [
      { sha: 'main', runUrl: RUN_A },
      { sha: SHA_A.slice(0, 7), runUrl: RUN_A },
      { sha: SHA_A, runUrl: 'https://example.com/not-the-run' },
    ]) {
      const io = new FakeIo()
      expect(() => recordRegression(io, { ...bad, outcomes: outcomes('success', 'success', 'success'), evidence: '' })).toThrow()
      expect(io.posted).toEqual([])
    }
  })

  it('does not write any state for a non-main dispatch, even before contacting GitHub', () => {
    const r = spawnSync('bun', [join(ROOT, '.github/scripts/main-regression.ts'), 'record'], {
      env: { ...process.env, RELEASE_ELIGIBLE: 'false', REPO: '', SHA: 'not-a-sha', RUN_URL: 'not-a-run' },
      encoding: 'utf8',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('Not a main-branch run')
  })

  it('marks a red run on the exact SHA and names the affected client in its status', () => {
    const io = new FakeIo()
    record(io, outcomes('failure', 'success', 'success'))
    const ready = io.posted.find(p => p.status.context === RELEASE_READY_CONTEXT)
    const desktop = io.posted.find(p => p.status.context === clientContext('desktop'))
    expect(ready).toMatchObject({ sha: SHA_A })
    expect(ready?.status.state).toBe('failure')
    expect(desktop?.status.state).toBe('failure')
    expect(desktop?.status.target_url).toBe(RUN_A)
  })
})

describe('one tracking issue and red/green transitions', () => {
  it('opens once, updates that issue on the next red run, and accumulates affected clients', () => {
    const io = new FakeIo()
    record(io, outcomes('failure', 'success', 'success'))
    record(io, outcomes('success', 'failure', 'success'), SHA_B, RUN_B)

    expect(io.created).toBe(1)
    expect(io.updated).toEqual([901])
    expect(io.issues).toHaveLength(1)
    expect(io.issues[0]?.title).toBe(TRACKING_TITLE)
    expect(io.issues[0]?.body).toContain(SHA_B)
    expect(io.issues[0]?.body).toContain(RUN_B)
    expect(parseTrackingBody(io.issues[0]!.body)).toEqual({
      desktop: { sha: SHA_A, runUrl: RUN_A },
      android: { sha: SHA_B, runUrl: RUN_B },
    })
  })

  it('does not clear a previously red client on a partial green run', () => {
    const io = new FakeIo()
    record(io, outcomes('failure', 'success', 'success'))
    record(io, outcomes('success', 'failure', 'success'), SHA_B, RUN_B)
    expect(parseTrackingBody(io.issues[0]!.body)).toHaveProperty('desktop')
    expect(io.closed).toEqual([])
  })

  it('clears all forced-FULL state and closes only after an all-client green run on a new SHA', () => {
    const io = new FakeIo()
    record(io, outcomes('failure', 'failure', 'success'))
    record(io, outcomes('success', 'success', 'success'), SHA_B, RUN_B)
    expect(io.created).toBe(1)
    expect(io.closed).toEqual([901])
    expect(io.issues).toEqual([])
    expect(io.posted.filter(p => p.status.context === RELEASE_READY_CONTEXT).at(-1)).toMatchObject({
      sha: SHA_B,
      status: { state: 'success', target_url: RUN_B },
    })
  })

  it('treats cancelled or unreadable client results as no verdict, never recovery', () => {
    const io = new FakeIo()
    record(io, outcomes('failure', 'success', 'success'))
    record(io, outcomes('none', 'none', 'none'), SHA_B, RUN_B)
    expect(io.closed).toEqual([])
    expect(parseTrackingBody(io.issues[0]!.body)).toHaveProperty('desktop')
  })

  it('upgrades a legacy tracker without duplicating it, and lets a full green run close it', () => {
    const io = new FakeIo()
    io.issues = [{ number: 88, title: '[main-canary] main is red at old', body: 'legacy evidence without machine state' }]
    record(io, outcomes('failure', 'success', 'success'))
    expect(io.created).toBe(0)
    expect(io.updated).toEqual([88])
    expect(parseTrackingBody(io.issues[0]!.body)).toEqual({
      desktop: { sha: SHA_A, runUrl: RUN_A },
      android: { sha: SHA_A, runUrl: RUN_A },
      ios: { sha: SHA_A, runUrl: RUN_A },
    })
    record(io, outcomes('success', 'success', 'success'), SHA_B, RUN_B)
    expect(io.closed).toEqual([88])
  })

  it('repairs duplicate open trackers by updating the oldest and closing the rest', () => {
    const io = new FakeIo()
    record(io, outcomes('failure', 'success', 'success'))
    const first = io.issues[0]!
    io.issues.push({ ...first, number: 902 })
    record(io, outcomes('failure', 'success', 'success'), SHA_B, RUN_B)
    expect(io.created).toBe(1)
    expect(io.updated).toContain(901)
    expect(io.closed).toEqual([902])
  })
})

describe('merge-group forced-FULL routing', () => {
  function redIssue(red: Client[] = ['desktop']): TrackingIssue {
    const io = new FakeIo()
    record(io, outcomes(red.includes('desktop') ? 'failure' : 'success', red.includes('android') ? 'failure' : 'success', red.includes('ios') ? 'failure' : 'success'))
    return io.issues[0]!
  }

  it('preserves every requested client tier when no stop-the-line issue exists', () => {
    const io = new FakeIo()
    expect(routeRegression(io, SHA_B, 'smoke', 'smoke', 'smoke')).toMatchObject({
      forced: { desktop: false, android: false, ios: false },
      desktopTier: 'smoke',
      androidTier: 'smoke',
      iosTier: 'smoke',
    })
  })

  it('forces only the affected client while its recovery SHA has no green verdict', () => {
    const io = new FakeIo()
    io.issues = [redIssue(['desktop'])]
    expect(routeRegression(io, SHA_B, 'smoke', 'smoke', 'smoke')).toMatchObject({
      forced: { desktop: true, android: false, ios: false },
      desktopTier: 'full',
      androidTier: 'smoke',
      iosTier: 'smoke',
    })
  })

  it('clears forced FULL only for valid green release-ready evidence on the current target SHA', () => {
    const io = new FakeIo()
    io.issues = [redIssue(['desktop', 'ios'])]
    io.statuses = [{ context: RELEASE_READY_CONTEXT, state: 'success', target_url: RUN_B, description: `green at ${SHA_B}` }]
    expect(routeRegression(io, SHA_B, 'smoke')).toMatchObject({
      forced: { desktop: false, android: false, ios: false },
      iosTier: 'smoke',
    })
  })

  it.each([
    ['missing', []],
    ['pending', [{ context: RELEASE_READY_CONTEXT, state: 'pending', target_url: RUN_B, description: `at ${SHA_B}` }]],
    ['red', [{ context: RELEASE_READY_CONTEXT, state: 'failure', target_url: RUN_B, description: `at ${SHA_B}` }]],
    ['wrong-SHA evidence', [{ context: RELEASE_READY_CONTEXT, state: 'success', target_url: RUN_B, description: `at ${SHA_A}` }]],
    ['wrong run evidence', [{ context: RELEASE_READY_CONTEXT, state: 'success', target_url: 'https://example.com', description: `at ${SHA_B}` }]],
  ])('keeps forced FULL for %s recovery evidence', (_name, statuses) => {
    const io = new FakeIo()
    io.issues = [redIssue(['desktop'])]
    io.statuses = statuses as CommitStatus[]
    expect(routeRegression(io, SHA_B, 'smoke').forced.desktop).toBe(true)
  })

  it('fails closed to FULL for every client when the tracking issue is malformed', () => {
    const io = new FakeIo()
    io.issues = [{ number: 1, title: TRACKING_TITLE, body: 'old canary issue without machine state' }]
    expect(routeRegression(io, SHA_B, 'smoke')).toMatchObject({
      forced: { desktop: true, android: true, ios: true },
      iosTier: 'full',
    })
  })

  it('fails closed to FULL when the API cannot be read', () => {
    const io = new FakeIo()
    io.issues = [redIssue(['desktop'])]
    io.failReads = true
    expect(() => routeRegression(io, SHA_B, 'smoke')).toThrow('API unavailable')
  })

  it('emits forced FULL for every client when the route command cannot read evidence', () => {
    const dir = tmpDir('main-regression-route-')
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "HTTP 503" >&2\nexit 1\n')
    chmodSync(join(bin, 'gh'), 0o755)
    const output = join(dir, 'github-output')
    writeFileSync(output, '')
    const r = spawnSync('bun', [join(ROOT, '.github/scripts/main-regression.ts'), 'route'], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        EVENT_NAME: 'merge_group',
        CURRENT_SHA: SHA_B,
        IOS_TIER: 'smoke',
        REPO: 'example/llamenos',
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(output, 'utf8').split('\n').filter(Boolean).sort()).toEqual([
      'android_forced_full=true',
      'android_tier=full',
      'desktop_forced_full=true',
      'desktop_tier=full',
      'ios_forced_full=true',
      'ios_tier=full',
    ])
  })

  it('forces an unknown tier to FULL for every client even without a red issue', () => {
    const io = new FakeIo()
    expect(routeRegression(io, SHA_B, 'unexpected', 'unexpected', 'unexpected')).toMatchObject({
      desktopTier: 'full',
      androidTier: 'full',
      iosTier: 'full',
    })
  })
})

describe('workflow wiring for stages 1 and 2', () => {
  const canaryText = readFileSync(join(ROOT, '.github/workflows/main-canary.yml'), 'utf8')
  const canary = parseYaml(canaryText) as { jobs: Record<string, { needs?: string[]; if?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string>; permissions?: Record<string, string>; steps?: Array<{ run?: string }> }> }
  const ciText = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  const ci = parseYaml(ciText) as { jobs: Record<string, { outputs?: Record<string, string>; if?: string; steps?: Array<{ run?: string }> }> }

  it('runs every full client suite on the same tested SHA', () => {
    expect(canary.jobs['desktop-e2e']).toBeDefined()
    expect(canary.jobs['android-e2e']?.steps?.length).toBeGreaterThan(0)
    expect(canaryText).toContain('BEGIN GENERATED ANDROID E2E')
    expect(canary.jobs['ios-e2e']).toMatchObject({ uses: './.github/workflows/ios-e2e.yml', with: { tier: 'full' } })
    expect(canaryText).not.toMatch(/with:\s*\n\s*tier:\s*['"]?smoke/)
  })

  it('keeps the generated full Android job synchronized with the queue job', () => {
    expect(injectCanaryJob(canaryText, ciText)).toBe(canaryText)
  })

  it('records both red and green verdicts with permission to write commit statuses', () => {
    for (const name of ['report', 'recover']) {
      const job = canary.jobs[name]!
      expect(job.permissions?.statuses).toBe('write')
      expect(job.env?.RELEASE_ELIGIBLE).toBe("${{ github.ref == 'refs/heads/main' }}")
      expect(JSON.stringify(job.steps)).toContain('.github/scripts/main-regression.ts record')
      expect(job.if).toContain('desktop-e2e')
      expect(job.if).toContain('android-e2e')
      expect(job.if).toContain('ios-e2e')
    }
  })

  it('routes merge groups from the verdict and forces the affected full suites to run', () => {
    expect(ci.jobs.changes?.outputs).toHaveProperty('desktop_forced_full')
    expect(ci.jobs.changes?.outputs).toHaveProperty('android_forced_full')
    expect(ci.jobs.changes?.outputs).toHaveProperty('ios_forced_full')
    expect(JSON.stringify(ci.jobs.changes?.steps)).toContain('.github/scripts/main-regression.ts route')
    expect(ci.jobs.e2e?.if).toContain('desktop_forced_full')
    expect(ci.jobs['desktop-e2e']?.if).toContain('desktop_forced_full')
    expect(ci.jobs['android-e2e']?.if).toContain('android_forced_full')
    expect(ci.jobs['ios-e2e']?.if).toContain('ios_forced_full')
  })

  it('publishes effective Android and desktop tiers from the stop-the-line router in stage 2', () => {
    expect(ci.jobs.changes?.outputs).toHaveProperty('android_tier')
    expect(ci.jobs.changes?.outputs).toHaveProperty('desktop_tier')
    expect(ciText).toContain('--project=bdd-smoke')
    expect(ciText).toContain('--project=chromium-smoke')
    expect(ciText).toContain('cucumberTags')
  })
})

describe('a release-ready canary dispatches the release PR (#3984)', () => {
  interface Job { needs?: string[]; if: string; permissions?: Record<string, string>; steps: Array<{ env?: Record<string, string>; run?: string; uses?: string }> }
  const read = (name: string): string => readFileSync(join(ROOT, '.github/workflows', name), 'utf8')
  const jobs = (parseYaml(read('main-canary.yml')) as { jobs: Record<string, Job> }).jobs
  const SUITES = ['gate', 'build', 'backend-images', 'e2e', 'desktop-e2e', 'android-e2e', 'ios-e2e']

  /** Evaluates the two real `if:` conditions, in order, for one set of suite results. */
  function dispatches(results: Record<string, string> = {}, ref = 'refs/heads/main', recoverOutcome = 'success'): boolean {
    const needs: Record<string, ExprValue> = Object.fromEntries(SUITES.map(job => [job, { result: results[job] ?? 'success' }]))
    const recover = truthy(evalTemplate(jobs.recover!.if, { needs })) ? recoverOutcome : 'skipped'
    return truthy(evalTemplate(jobs['release-pr']!.if, { github: { ref }, needs: { recover: { result: recover } } }))
  }

  it('dispatches after a fully green canary on main, only once readiness is recorded', () => {
    expect(jobs['release-pr']?.needs).toEqual(['recover'])
    expect(jobs.recover?.needs).toEqual(SUITES)
    expect(dispatches()).toBe(true)
  })

  it.each(SUITES.flatMap(suite => ['failure', 'cancelled', 'skipped'].map(result => [suite, result] as const)))(
    'does not dispatch when %s ends %s',
    (suite, result) => {
      expect(dispatches({ [suite]: result })).toBe(false)
    },
  )

  // Such a run CONCLUDES success without publishing release-ready, so the run conclusion is not the trigger.
  it('does not dispatch for a run the gate skipped', () => {
    expect(dispatches(Object.fromEntries(SUITES.slice(1).map(suite => [suite, 'skipped'])))).toBe(false)
  })

  it('does not dispatch off main, or when recording readiness failed', () => {
    expect(dispatches({}, 'refs/heads/topic')).toBe(false)
    expect(dispatches({}, 'refs/heads/main', 'failure')).toBe(false)
  })

  it('passes exactly the tested SHA to the input knope-release-pr.yml declares', () => {
    const step = jobs['release-pr']!.steps[0]!
    expect(step.env).toEqual({ GH_TOKEN: '${{ github.token }}', REPO: '${{ github.repository }}', SHA: '${{ github.sha }}' })
    const dir = tmpDir('canary-dispatch-')
    const calls = join(dir, 'gh-calls')
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${calls}'\n`)
    chmodSync(join(dir, 'gh'), 0o755)
    const r = spawnSync('bash', ['-e', '-c', step.run!], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}`, REPO: 'example/llamenos', SHA: SHA_A },
      encoding: 'utf8',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(
      ['workflow', 'run', 'knope-release-pr.yml', '--repo', 'example/llamenos', '--ref', 'main', '-f', `sha=${SHA_A}`],
    )
    expect((parseYaml(read('knope-release-pr.yml')) as { on: { workflow_dispatch: { inputs: object } } }).on.workflow_dispatch.inputs).toHaveProperty('sha')
  })

  it('dispatches with actions:write alone, and leaves the release token out of the canary', () => {
    expect(jobs['release-pr']?.permissions).toEqual({ actions: 'write' })
    expect(jobs['release-pr']?.steps.map(step => step.uses)).toEqual([undefined])
    expect(Object.entries(jobs).filter(([, job]) => job.permissions?.actions === 'write').map(([name]) => name)).toEqual(['release-pr'])
    expect(read('main-canary.yml')).not.toContain('RELEASE_BOT_TOKEN')
  })
})
