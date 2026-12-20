// @suite: repo
// scripts/ci/queue-early-exit.py `watch` (#3869) against a fake Actions API.
//
// The helper is run for real, as a subprocess, with GITHUB_API_URL pointing at a
// local server that serves one run attempt's job list and accepts job cancels.
// What is asserted is what the run sees: which jobs were cancelled (and in which
// order — Macs first), which were left alone, the exit code, and the structured
// `cause` / `cancelled` outputs written to $GITHUB_OUTPUT.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, 'queue-early-exit.py')

interface FakeStep {
  name: string
  conclusion: string | null
}
interface FakeJob {
  id: number
  name: string
  status: string
  conclusion: string | null
  runner_name?: string | null
  completed_at?: string | null
  labels?: string[]
  steps?: FakeStep[]
}

const T = (min: number): string => `2026-12-17T10:${String(min).padStart(2, '0')}:00Z`
const MAC = ['self-hosted', 'macOS', 'ARM64', 'ios-e2e']
const LINUX = ['ubuntu-latest']

let nextId = 1
/** A job that ran on a runner and failed in a test step. */
const realFailure = (name: string, min = 10, labels = LINUX): FakeJob => ({
  id: nextId++,
  name,
  status: 'completed',
  conclusion: 'failure',
  runner_name: 'runner-a',
  completed_at: T(min),
  labels,
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Run tests', conclusion: 'failure' },
    { name: 'Complete job', conclusion: 'success' },
  ],
})
const passed = (name: string, min = 5, labels = LINUX): FakeJob => ({
  id: nextId++,
  name,
  status: 'completed',
  conclusion: 'success',
  runner_name: 'runner-a',
  completed_at: T(min),
  labels,
  steps: [{ name: 'Run tests', conclusion: 'success' }],
})
const running = (name: string, labels = LINUX): FakeJob => ({
  id: nextId++,
  name,
  status: 'in_progress',
  conclusion: null,
  runner_name: 'runner-a',
  completed_at: null,
  labels,
  steps: [{ name: 'Run tests', conclusion: null }],
})
const queued = (name: string, labels = LINUX): FakeJob => ({
  id: nextId++,
  name,
  status: 'queued',
  conclusion: null,
  runner_name: null,
  completed_at: null,
  labels,
  steps: [],
})
const skipped = (name: string, labels = LINUX): FakeJob => ({
  ...passed(name, 1, labels),
  conclusion: 'skipped',
})

let jobs: FakeJob[] = []
let requests: string[] = []
let cancelOrder: string[] = []
let failJobsWith: number | null = null
let failJobsTimes = 0
let failCancelWith: number | null = null
let failCancelTimes = 0
let completeAfterPolls = 0
let polls = 0
let addAfterFirstCancel: FakeJob[] = []
let server: ReturnType<typeof Bun.serve>
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'queue-fail-fast-'))
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      requests.push(`${req.method} ${url.pathname}`)
      const cancel = url.pathname.match(/\/repos\/o\/r\/actions\/jobs\/(\d+)\/cancel$/)
      if (cancel && req.method === 'POST') {
        if (failCancelWith && failCancelTimes > 0) {
          failCancelTimes -= 1
          return new Response('boom', { status: failCancelWith })
        }
        const job = jobs.find((j) => j.id === Number(cancel[1]))
        if (!job) return new Response('not found', { status: 404 })
        cancelOrder.push(job.name)
        // GitHub's cancel: the job winds down (cleanup steps) and concludes cancelled.
        job.status = 'completed'
        job.conclusion = 'cancelled'
        job.completed_at = T(59)
        if (addAfterFirstCancel.length > 0) {
          jobs.push(...addAfterFirstCancel)
          addAfterFirstCancel = []
        }
        return new Response(null, { status: 202 })
      }
      const list = url.pathname.match(/\/repos\/o\/r\/actions\/runs\/1\/attempts\/(\d+)\/jobs$/)
      if (list && req.method === 'GET') {
        if (failJobsWith && failJobsTimes > 0) {
          failJobsTimes -= 1
          return new Response('boom', { status: failJobsWith })
        }
        polls += 1
        if (completeAfterPolls > 0 && polls >= completeAfterPolls) {
          for (const j of jobs) {
            if (j.status !== 'completed') {
              j.status = 'completed'
              j.conclusion = 'success'
              j.completed_at = T(58)
            }
          }
        }
        return Response.json({ total_count: jobs.length, jobs })
      }
      return new Response('not found', { status: 404 })
    },
  })
})
afterAll(() => {
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  jobs = []
  requests = []
  cancelOrder = []
  failJobsWith = null
  failJobsTimes = 0
  failCancelWith = null
  failCancelTimes = 0
  completeAfterPolls = 0
  polls = 0
  addAfterFirstCancel = []
})

interface Result {
  code: number
  out: string
  outputs: Record<string, string>
}

async function watch(initial: FakeJob[], env: Record<string, string> = {}): Promise<Result> {
  jobs = initial
  const outputFile = join(dir, `out-${Math.random().toString(36).slice(2)}`)
  writeFileSync(outputFile, '')
  const proc = Bun.spawn(['python3', SCRIPT, 'watch', '--interval', '0'], {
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
  // A watch that never exits is a bug, not a slow test: bound it.
  const timer = setTimeout(() => proc.kill(), 15000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  const outputs: Record<string, string> = {}
  for (const line of readFileSync(outputFile, 'utf8').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1)
  }
  return { code, out: stdout + stderr, outputs }
}

/** The watcher itself, as the API lists it. */
const watcher = (): FakeJob => running('fail-fast')
const verdictJobs = (): FakeJob[] => [running('ci-status'), queued('platform-suite-coverage')]

describe('merge_group: the first real failure cancels the rest of the run', () => {
  test('cancels every unfinished job, Macs first, and never the verdict jobs or itself', async () => {
    const r = await watch([
      realFailure('repo-tests', 6),
      running('ios-e2e / ui (0)', MAC),
      queued('ios-e2e / ui (1)', MAC),
      running('e2e (1)'),
      running('backend-bdd'),
      passed('lint'),
      watcher(),
      ...verdictJobs(),
    ])
    expect(r.code).toBe(0)
    expect(r.outputs.cause).toBe('repo-tests')
    expect(r.outputs.cancelled).toBe('4')
    expect(cancelOrder).toEqual(['ios-e2e / ui (0)', 'ios-e2e / ui (1)', 'backend-bdd', 'e2e (1)'])
    expect(r.out).toContain('repo-tests failed')
    // The verdict jobs and the watcher were never cancel targets.
    expect(requests.filter((q) => q.startsWith('POST'))).toHaveLength(4)
  })

  test('an expensive suite’s own failure also decides the run', async () => {
    const r = await watch([
      realFailure('ios-e2e / ui (0)', 12, MAC),
      running('ios-build-test', MAC),
      running('e2e (1)'),
      watcher(),
      ...verdictJobs(),
    ])
    expect(r.code).toBe(0)
    expect(r.outputs.cause).toBe('ios-e2e / ui (0)')
    expect(cancelOrder).toEqual(['ios-build-test', 'e2e (1)'])
  })

  test('the cause is the earliest-completed real failure', async () => {
    const r = await watch([
      realFailure('desktop-e2e (ubuntu)', 30),
      realFailure('backend-bdd', 12),
      running('e2e (1)'),
      watcher(),
      ...verdictJobs(),
    ])
    expect(r.outputs.cause).toBe('backend-bdd')
  })

  test('a job that materialises after the first sweep is cancelled too', async () => {
    addAfterFirstCancel = [running('ios-e2e / ui (2)', MAC)]
    const r = await watch([
      realFailure('repo-tests', 6),
      running('ios-e2e / build (mac)', MAC),
      watcher(),
      ...verdictJobs(),
    ])
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual(['ios-e2e / build (mac)', 'ios-e2e / ui (2)'])
    expect(r.outputs.cancelled).toBe('2')
  })

  test('a green run cancels nothing and exits when the jobs finish', async () => {
    completeAfterPolls = 2
    const r = await watch([running('e2e (1)'), running('lint'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
    expect(r.outputs.cause).toBeUndefined()
    expect(r.out).toContain('no real failure')
  })

  test('an already-finished run exits at once', async () => {
    const r = await watch([passed('lint'), passed('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
  })
})

describe('pull_request: only the expensive tier is cancelled, cheap suites finish', () => {
  const PR = { GITHUB_EVENT_NAME: 'pull_request' }

  test('a unit failure cancels the running e2e jobs and leaves the other cheap suites running', async () => {
    const r = await watch([
      realFailure('backend-unit', 4),
      running('ios-e2e / ui (0)', MAC),
      queued('android-e2e (0)'),
      running('e2e (1)'),
      running('E2E (Linux)'),
      running('backend-bdd'),
      running('repo-tests'),
      watcher(),
      ...verdictJobs(),
    ], PR)
    expect(r.code).toBe(0)
    expect(r.outputs.cause).toBe('backend-unit')
    expect(cancelOrder).toEqual(['ios-e2e / ui (0)', 'E2E (Linux)', 'android-e2e (0)', 'e2e (1)'])
    // The cheap suites were never cancel targets, and the watcher did not wait for them.
    expect(requests.filter((q) => q.startsWith('POST'))).toHaveLength(4)
  })

  test('an expensive suite’s own failure does not cancel its siblings', async () => {
    completeAfterPolls = 2
    const r = await watch([
      realFailure('e2e (1)', 20),
      running('android-e2e (0)'),
      running('backend-bdd'),
      watcher(),
      ...verdictJobs(),
    ], PR)
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
    expect(r.outputs.cause).toBeUndefined()
  })

  test('with the expensive tier already skipped (the PR-head deferral), it exits at once', async () => {
    const r = await watch([
      realFailure('backend-unit', 4),
      skipped('ios-e2e'),
      skipped('e2e'),
      running('repo-tests'),
      watcher(),
      ...verdictJobs(),
    ], PR)
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
  })

  test('a green PR run with the expensive tier running cancels nothing', async () => {
    completeAfterPolls = 2
    const r = await watch([running('e2e (1)'), running('lint'), watcher(), ...verdictJobs()], PR)
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
  })
})

describe('an infrastructure or no-verdict outcome never cancels anything', () => {
  const infra: Array<[string, FakeJob]> = [
    [
      'a disk-guard refusal',
      {
        ...realFailure('ios-build-test', 1, MAC),
        steps: [
          { name: 'Set up job', conclusion: 'success' },
          { name: "Guard the runner's disk headroom (wait out a co-tenant)", conclusion: 'failure' },
        ],
      },
    ],
    ['a job that never got a runner', { ...realFailure('ios-build-test'), runner_name: null, steps: [] }],
    ['a job with a runner name of ""', { ...realFailure('ios-build-test'), runner_name: '' }],
    ['a failed job with no failed step', { ...realFailure('ios-build-test'), steps: [{ name: 'Run tests', conclusion: 'success' }] }],
    ['a cancelled job', { ...realFailure('ios-build-test'), conclusion: 'cancelled' }],
    ['a timed-out job', { ...realFailure('ios-build-test'), conclusion: 'timed_out' }],
    ['a neutral job', { ...realFailure('ios-build-test'), conclusion: 'neutral' }],
    ['a stale job', { ...realFailure('ios-build-test'), conclusion: 'stale' }],
    ['a job with no conclusion at all', { ...realFailure('ios-build-test'), conclusion: null }],
    [
      'a fork-PR guard refusal',
      { ...realFailure('ios-build-test'), steps: [{ name: 'Refuse to run on a fork PR (self-hosted runner guard)', conclusion: 'failure' }] },
    ],
  ]
  for (const step of [
    'Setup Bun',
    'Install dependencies',
    'Install xcodegen',
    'Install Rust stable (for crypto xcframework)',
    'Setup Gradle',
    'Install Playwright browsers',
    'Download build artifact',
    'Create simulator',
    'Boot simulator',
    'Check pinned action version comments match upstream',
  ]) {
    infra.push([`a failed set-up/install step: ${step}`, { ...realFailure('ios-build-test'), steps: [{ name: step, conclusion: 'failure' }] }])
  }
  for (const [label, job] of infra) {
    test(label, async () => {
      const r = await watch([job, passed('lint'), watcher(), ...verdictJobs()])
      expect(r.code).toBe(0)
      expect(cancelOrder).toEqual([])
      expect(r.outputs.cause).toBeUndefined()
    })
  }

  test('a failure in a build or test step is still real', async () => {
    for (const step of ['Build and test', 'Run codegen', 'Run unit tests', 'Lint', 'Run XCUITests (shard 0)']) {
      cancelOrder = []
      const r = await watch([
        { ...realFailure('ios-build-test'), steps: [{ name: step, conclusion: 'failure' }] },
        running('e2e (1)'),
        watcher(),
        ...verdictJobs(),
      ])
      expect(r.code, step).toBe(0)
      expect(cancelOrder, step).toEqual(['e2e (1)'])
    }
  })

  test('a job still in progress is not a cause, even with a failed step so far', async () => {
    completeAfterPolls = 2
    const midFlight: FakeJob = {
      ...running('ios-build-test'),
      steps: [
        { name: 'Run tests', conclusion: 'failure' },
        { name: 'Upload logs', conclusion: null },
      ],
    }
    const r = await watch([midFlight, passed('lint'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
  })

  test('infrastructure in one job does not hide a real failure in another', async () => {
    const r = await watch([
      { ...realFailure('ios-build-test'), conclusion: 'cancelled' },
      realFailure('android-build-test', 12),
      running('e2e (1)'),
      watcher(),
      ...verdictJobs(),
    ])
    expect(r.outputs.cause).toBe('android-build-test')
    expect(cancelOrder).toEqual(['e2e (1)'])
  })
})

describe('API failures resolve to keep going, never to a wrong cancel', () => {
  test('an unreadable job list is retried, not fatal and not a cancel', async () => {
    failJobsWith = 500
    failJobsTimes = 2
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(r.out).toContain('could not read')
    expect(cancelOrder).toEqual(['e2e (1)'])
  })

  test('a transient cancel error is retried on the next poll', async () => {
    failCancelWith = 500
    failCancelTimes = 1
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual(['e2e (1)'])
    expect(r.outputs.cancelled).toBe('1')
  })

  test('a token that cannot cancel (fork PR) leaves the run to finish', async () => {
    failCancelWith = 403
    failCancelTimes = 100
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(r.out).toContain('cannot cancel')
    expect(cancelOrder).toEqual([])
  })

  test('a missing token never cancels', async () => {
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher()], { GITHUB_TOKEN: '' })
    expect(r.code).toBe(0)
    expect(cancelOrder).toEqual([])
  })
})

describe('events and attempts', () => {
  for (const event of ['workflow_dispatch', 'push', 'schedule', '']) {
    test(`${event || '(no event)'} makes no API call and cancels nothing`, async () => {
      const r = await watch([realFailure('repo-tests', 6), running('e2e (1)')], { GITHUB_EVENT_NAME: event })
      expect(r.code).toBe(0)
      expect(requests).toEqual([])
      expect(cancelOrder).toEqual([])
    })
  }

  test('the watcher reads only the CURRENT attempt, so a re-run is not decided by the old failure', async () => {
    const r = await watch([passed('lint'), watcher(), ...verdictJobs()], { GITHUB_RUN_ATTEMPT: '2' })
    expect(r.code).toBe(0)
    expect(requests.filter((q) => q.startsWith('GET')).every((q) => q.includes('/attempts/2/'))).toBe(true)
    expect(cancelOrder).toEqual([])
  })
})

describe('usage', () => {
  test('the removed check mode is refused: one mechanism, not two', async () => {
    const proc = Bun.spawnSync(['python3', SCRIPT, 'check', '--watch', 'any'])
    expect(proc.exitCode).toBe(2)
  })
  test('an invalid interval is refused', async () => {
    const proc = Bun.spawnSync(['python3', SCRIPT, 'watch', '--interval', 'soon'])
    expect(proc.exitCode).toBe(2)
  })
  test('no mode is refused', async () => {
    const proc = Bun.spawnSync(['python3', SCRIPT])
    expect(proc.exitCode).toBe(2)
  })
})
