// @suite: repo
// scripts/ci/queue-early-exit.py (#3787) against a fake Actions API.
//
// The helper is run for real, as a subprocess, with GITHUB_API_URL pointing at a
// local server that serves one run attempt's job list. What is asserted is what a
// workflow step sees: the exit code (the step's conclusion), the message, and the
// structured `early_exit` / `cause` outputs written to $GITHUB_OUTPUT.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, 'queue-early-exit.py')
const ROUTE_SCRIPT = join(import.meta.dir, 'queue-early-exit.ts')

interface FakeStep {
  name: string
  conclusion: string | null
}
interface FakeJob {
  name: string
  status: string
  conclusion: string | null
  runner_name?: string | null
  completed_at?: string | null
  steps?: FakeStep[]
}

const MARKER = 'queue-early-exit:ios-e2e'
const T = (min: number): string => `2026-12-17T10:${String(min).padStart(2, '0')}:00Z`

/** A job that ran on a runner and failed in a test step. */
const realFailure = (name: string, min = 10): FakeJob => ({
  name,
  status: 'completed',
  conclusion: 'failure',
  runner_name: 'runner-a',
  completed_at: T(min),
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Run XCUITests', conclusion: 'failure' },
    { name: 'Complete job', conclusion: 'success' },
  ],
})
const passed = (name: string, min = 5): FakeJob => ({
  name,
  status: 'completed',
  conclusion: 'success',
  runner_name: 'runner-a',
  completed_at: T(min),
  steps: [{ name: 'Run tests', conclusion: 'success' }],
})
const running = (name: string): FakeJob => ({
  name,
  status: 'in_progress',
  conclusion: null,
  runner_name: 'runner-a',
  completed_at: null,
  steps: [
    { name: 'Run tests', conclusion: null },
  ],
})

let attempts: Record<string, FakeJob[]> = {}
let requests: string[] = []
let failWith: number | null = null
let pageSize = 100
let server: ReturnType<typeof Bun.serve>
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'queue-early-exit-'))
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      requests.push(url.pathname + url.search)
      if (failWith) return new Response('boom', { status: failWith })
      const m = url.pathname.match(/\/repos\/o\/r\/actions\/runs\/1\/attempts\/(\d+)\/jobs$/)
      if (!m) return new Response('not found', { status: 404 })
      const all = attempts[m[1]] ?? []
      const per = Number(url.searchParams.get('per_page') ?? 30)
      const page = Number(url.searchParams.get('page') ?? 1)
      const size = Math.min(per, pageSize)
      return Response.json({ total_count: all.length, jobs: all.slice((page - 1) * size, page * size) })
    },
  })
})
afterAll(() => {
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  attempts = {}
  requests = []
  failWith = null
  pageSize = 100
})

interface Result {
  code: number
  out: string
  outputs: Record<string, string>
}

async function check(
  watch: string[],
  jobs: FakeJob[],
  env: Record<string, string> = {},
): Promise<Result> {
  attempts[env.GITHUB_RUN_ATTEMPT ?? '1'] = jobs
  return run(['check', ...watch.flatMap((w) => ['--watch', w])], env)
}

async function route(
  watch: string[],
  jobs: FakeJob[],
  env: Record<string, string> = {},
): Promise<Result> {
  attempts[env.GITHUB_RUN_ATTEMPT ?? '1'] = jobs
  return run(['route', ...watch.flatMap((w) => ['--watch', w])], env, ROUTE_SCRIPT)
}

async function run(args: string[], env: Record<string, string> = {}, script = SCRIPT): Promise<Result> {
  const outputFile = join(dir, `out-${Math.random().toString(36).slice(2)}`)
  writeFileSync(outputFile, '')
  const command = script === ROUTE_SCRIPT ? ['bun', script] : ['python3', script]
  const proc = Bun.spawn([...command, ...args], {
    env: {
      PATH: process.env.PATH ?? '',
      GITHUB_EVENT_NAME: 'merge_group',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_TOKEN: 'token',
      GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      GITHUB_OUTPUT: outputFile,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const outputs: Record<string, string> = {}
  for (const line of readFileSync(outputFile, 'utf8').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1)
  }
  return { code, out: stdout + stderr, outputs }
}

describe('a real failure of a watched job stops the job (merge queue)', () => {
  test('exits non-zero, says "not run: <job> failed", and writes the structured outputs', async () => {
    const r = await check(['^ios-build-test$'], [realFailure('ios-build-test'), running('ios-e2e / ui (0)')])
    expect(r.code).toBe(1)
    expect(r.out).toContain('not run: ios-build-test failed')
    expect(r.outputs.early_exit).toBe('true')
    expect(r.outputs.cause).toBe('ios-build-test')
  })

  test('a failure in a job the caller does not watch does not stop it', async () => {
    const r = await check(['^ios-build-test$'], [realFailure('lint'), running('ios-build-test')])
    expect(r.code).toBe(0)
    expect(r.outputs.early_exit).toBeUndefined()
  })

  test('"any" watches every job in the run', async () => {
    const r = await check(['any'], [realFailure('lint'), running('e2e')])
    expect(r.code).toBe(1)
    expect(r.out).toContain('not run: lint failed')
  })

  test('a passing or skipped job never stops it', async () => {
    const skipped: FakeJob = { ...passed('android-e2e (0)'), conclusion: 'skipped' }
    const r = await check(['any'], [passed('lint'), skipped])
    expect(r.code).toBe(0)
  })

  test('a real failure on a later page of the job list is found', async () => {
    pageSize = 2
    const filler = Array.from({ length: 5 }, (_, i) => passed(`filler-${i}`))
    const r = await check(['^ios-build-test$'], [...filler, realFailure('ios-build-test')])
    expect(r.code).toBe(1)
    expect(r.outputs.cause).toBe('ios-build-test')
  })
})

describe('an infrastructure or no-verdict outcome never stops it', () => {
  const infra: Array<[string, FakeJob]> = [
    [
      'a disk-guard refusal',
      {
        name: 'ios-build-test',
        status: 'completed',
        conclusion: 'failure',
        runner_name: 'runner-a',
        completed_at: T(1),
        steps: [
          { name: 'Set up job', conclusion: 'success' },
          { name: "Guard the runner's disk headroom (wait out a co-tenant)", conclusion: 'failure' },
        ],
      },
    ],
    [
      'a job that never got a runner',
      { ...realFailure('ios-build-test'), runner_name: null, steps: [] },
    ],
    ['a job with a runner name of ""', { ...realFailure('ios-build-test'), runner_name: '' }],
    [
      'a failed job with no failed step',
      { ...realFailure('ios-build-test'), steps: [{ name: 'Run tests', conclusion: 'success' }] },
    ],
    ['an abandoned (cancelled) job', { ...realFailure('ios-build-test'), conclusion: 'cancelled' }],
    ['a timed-out job', { ...realFailure('ios-build-test'), conclusion: 'timed_out' }],
    ['a neutral job', { ...realFailure('ios-build-test'), conclusion: 'neutral' }],
    ['a stale job', { ...realFailure('ios-build-test'), conclusion: 'stale' }],
    ['a job with no conclusion at all', { ...realFailure('ios-build-test'), conclusion: null }],
    [
      'a fork-PR guard refusal',
      {
        ...realFailure('ios-build-test'),
        steps: [{ name: 'Refuse to run on a fork PR (self-hosted runner guard)', conclusion: 'failure' }],
      },
    ],
  ]
  for (const step of [
    'Setup Bun',
    'Install dependencies',
    'Install xcodegen',
    'Install xcbeautify',
    'Install Rust stable (for crypto xcframework)',
    'Setup Gradle',
    'Install Playwright browsers',
    'Download build artifact',
    'Create simulator',
    'Check pinned action version comments match upstream',
  ]) {
    infra.push([`a failed set-up/install step: ${step}`, { ...realFailure('ios-build-test'), steps: [{ name: step, conclusion: 'failure' }] }])
  }
  for (const [label, job] of infra) {
    test(label, async () => {
      const r = await check(['^ios-build-test$'], [job])
      expect(r.code).toBe(0)
      expect(r.outputs.early_exit).toBeUndefined()
    })
  }

  test('a failure in a build or test step is still real', async () => {
    for (const step of ['Build and test', 'Run codegen', 'Run unit tests', 'Lint', 'Run XCUITests (shard 0)']) {
      const r = await check(['^ios-build-test$'], [{ ...realFailure('ios-build-test'), steps: [{ name: step, conclusion: 'failure' }] }])
      expect(r.code, step).toBe(1)
    }
  })

  test('a watched job still in progress does not stop it, even with a failed step so far', async () => {
    const midFlight: FakeJob = {
      ...running('ios-build-test'),
      steps: [
        { name: 'Run tests', conclusion: 'failure' },
        { name: 'Upload logs', conclusion: null },
      ],
    }
    const r = await check(['^ios-build-test$'], [midFlight])
    expect(r.code).toBe(0)
  })

  test('a queued watched job does not stop it', async () => {
    const queued: FakeJob = { name: 'ios-build-test', status: 'queued', conclusion: null, runner_name: null, steps: [] }
    expect((await check(['^ios-build-test$'], [queued])).code).toBe(0)
  })

  test('infrastructure in one job does not hide a real failure in another', async () => {
    const r = await check(
      ['any'],
      [
        { ...realFailure('ios-build-test'), conclusion: 'cancelled' },
        realFailure('android-build-test', 12),
      ],
    )
    expect(r.code).toBe(1)
    expect(r.outputs.cause).toBe('android-build-test')
  })

  test('an unreadable job list (API error) never stops it', async () => {
    failWith = 500
    const r = await check(['any'], [realFailure('lint')])
    expect(r.code).toBe(0)
    expect(r.out).toContain('could not read')
  })

  test('a missing token never stops it', async () => {
    const r = await check(['any'], [realFailure('lint')], { GITHUB_TOKEN: '' })
    expect(r.code).toBe(0)
  })
})

describe('the first real failure is the cause', () => {
  test('names the earliest-completed real failure, not the first one listed', async () => {
    const r = await check(
      ['any'],
      [realFailure('desktop-e2e (ubuntu)', 30), realFailure('backend-bdd', 12), realFailure('e2e', 20)],
    )
    expect(r.code).toBe(1)
    expect(r.outputs.cause).toBe('backend-bdd')
    expect(r.out).toContain('not run: backend-bdd failed')
  })

  test('a job that itself exited early is never named as the cause', async () => {
    const stopped: FakeJob = {
      name: 'ios-e2e / ui (0)',
      status: 'completed',
      conclusion: 'failure',
      runner_name: 'runner-a',
      completed_at: T(2),
      steps: [
        { name: 'Set up job', conclusion: 'success' },
        { name: MARKER, conclusion: 'failure' },
      ],
    }
    const r = await check(['any'], [stopped, realFailure('ios-build-test', 15)])
    expect(r.code).toBe(1)
    expect(r.outputs.cause).toBe('ios-build-test')
  })

  test('early exits alone are not a cause: nothing real has failed', async () => {
    const stopped: FakeJob = {
      name: 'ios-e2e / ui (0)',
      status: 'completed',
      conclusion: 'failure',
      runner_name: 'runner-a',
      completed_at: T(2),
      steps: [{ name: MARKER, conclusion: 'failure' }],
    }
    expect((await check(['any'], [stopped])).code).toBe(0)
  })
})

describe('the routing adapter selects hosted Linux only for a real merge-queue failure', () => {
  test('a real ios-build-test failure produces the hosted-routing verdict without failing the pre-job', async () => {
    const r = await route(['^ios-build-test$'], [realFailure('ios-build-test')])
    expect(r.code).toBe(0)
    expect(r.outputs.early_exit).toBe('true')
    expect(r.outputs.cause).toBe('ios-build-test')
    expect(r.out).toContain('not run: ios-build-test failed')
  })

  test('normal, infrastructure and no-verdict outcomes produce no hosted-routing verdict', async () => {
    const jobs: FakeJob[] = [
      passed('ios-build-test'),
      { ...realFailure('ios-build-test'), runner_name: null, steps: [] },
      { ...realFailure('ios-build-test'), conclusion: 'cancelled' },
      { ...realFailure('ios-build-test'), conclusion: 'timed_out' },
      { ...realFailure('ios-build-test'), steps: [{ name: 'Checkout', conclusion: 'failure' }] },
    ]
    for (const job of jobs) {
      const r = await route(['^ios-build-test$'], [job])
      expect(r.code).toBe(0)
      expect(r.outputs.early_exit).toBeUndefined()
      expect(r.outputs.cause).toBeUndefined()
    }
  })

  test('an unreadable job list keeps the Mac route', async () => {
    failWith = 500
    const r = await route(['^ios-build-test$'], [realFailure('ios-build-test')])
    expect(r.code).toBe(0)
    expect(r.outputs.early_exit).toBeUndefined()
  })

  test('a retry disregards the prior attempt verdict and reads only the current attempt', async () => {
    attempts['1'] = [realFailure('ios-build-test')]
    attempts['2'] = [running('ios-build-test')]
    const r = await run(['route', '--watch', '^ios-build-test$'], { GITHUB_RUN_ATTEMPT: '2' }, ROUTE_SCRIPT)
    expect(r.code).toBe(0)
    expect(r.outputs.early_exit).toBeUndefined()
    expect(r.outputs.cause).toBeUndefined()
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((p) => p.includes('/attempts/2/'))).toBe(true)
  })

  for (const event of ['workflow_dispatch', 'pull_request', 'push', 'schedule', '']) {
    test(`${event || '(no event)'} keeps the Mac route and makes no API call`, async () => {
      const r = await route(['^ios-build-test$'], [realFailure('ios-build-test')], { GITHUB_EVENT_NAME: event })
      expect(r.code).toBe(0)
      expect(r.outputs.early_exit).toBeUndefined()
      expect(requests).toEqual([])
    })
  }

  test('a checker usage error still fails the routing pre-job', async () => {
    const r = await run(['route'], {}, ROUTE_SCRIPT)
    expect(r.code).toBe(2)
    expect(r.outputs.early_exit).toBeUndefined()
  })
})

describe('only merge-queue runs stop early', () => {
  for (const event of ['workflow_dispatch', 'pull_request', 'push', 'schedule', '']) {
    test(`${event || '(no event)'} keeps running and makes no API call`, async () => {
      const r = await check(['any'], [realFailure('ios-build-test')], { GITHUB_EVENT_NAME: event })
      expect(r.code).toBe(0)
      expect(r.outputs.early_exit).toBeUndefined()
      expect(requests).toEqual([])
    })
  }

  test('merge_group does read the job list', async () => {
    await check(['any'], [passed('lint')])
    expect(requests.length).toBeGreaterThan(0)
  })
})

describe('re-running failed jobs', () => {
  test('the helper reads the CURRENT attempt, so a failure being re-run does not stop its sibling', async () => {
    attempts['1'] = [realFailure('ios-build-test')]
    attempts['2'] = [running('ios-build-test')]
    const r = await run(['check', '--watch', '^ios-build-test$'], { GITHUB_RUN_ATTEMPT: '2' })
    expect(r.code).toBe(0)
    expect(requests.every((p) => p.includes('/attempts/2/'))).toBe(true)
  })

  test('an early-exited job concludes `failure` (so "re-run failed jobs" includes it), never skipped or cancelled', async () => {
    const r = await check(['^ios-build-test$'], [realFailure('ios-build-test')])
    // exit 1 is the whole mechanism: the step fails, the job concludes failure.
    expect(r.code).toBe(1)
  })
})

describe('usage', () => {
  test('check with no --watch is refused rather than watching nothing', async () => {
    const r = await run(['check'])
    expect(r.code).toBe(2)
  })
  test('an invalid watch pattern is refused', async () => {
    const r = await run(['check', '--watch', '('])
    expect(r.code).toBe(2)
  })
})
