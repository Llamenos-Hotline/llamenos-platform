// @suite: repo
// scripts/ci/fail-fast.py `watch` (#3869) against a fake Actions API that models
// the REAL endpoints:
//
//   * there is NO per-job cancel route — GitHub's REST API has only run-level
//     cancel (`POST /actions/runs/{id}/cancel`) and force-cancel, so a POST to
//     `/actions/jobs/{id}/cancel` is a 404, exactly as in production;
//   * a run cancel concludes every unfinished job WITHOUT `if: always()` as
//     cancelled; jobs with `if: always()` (ci-status, platform-suite-coverage,
//     the watcher) keep running and reach their own conclusion;
//   * jobs held by `needs:` are NOT listed until their needs complete, and may
//     materialise a poll or more later (reusable-workflow and matrix children).
//
// The helper is run for real, as a subprocess, with GITHUB_API_URL pointing at
// the local server. What is asserted is what the run sees: whether the RUN was
// cancelled, which jobs concluded cancelled, which were left alone, the exit
// code, and the structured `cause` / `cancelled` outputs written to $GITHUB_OUTPUT.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, 'fail-fast.py')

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
  /** Job names this job waits for; it is not listed until they all complete. */
  needs?: string[]
  /** Extra polls after its needs complete before it appears (late materialisation). */
  lag?: number
  /** `if: always()` — survives a run cancel and reaches its own conclusion. */
  always?: boolean
  /** Poll at which this running job completes successfully. */
  completeAtPoll?: number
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
let runCancelCalls = 0
let failJobsWith: number | null = null
let failJobsTimes = 0
let failRunCancelWith: number | null = null
let failRunCancelTimes = 0
let completeAfterPolls = 0
let polls = 0
let runCancelling = false
let cancelPoll = 0
const needsMetAtPoll = new Map<string, number>()
let server: ReturnType<typeof Bun.serve>
let dir: string

const allCompleted = (): boolean => jobs.every((j) => j.status === 'completed')

/** A job is listed only once its needs have completed (plus any materialisation lag).
 *  Concluded jobs are always listed — it is the pending/running needs-gated jobs
 *  that do not appear until they are scheduled. */
function isVisible(j: FakeJob, poll: number): boolean {
  if (j.status === 'completed') return true
  if (j.needs && j.needs.length > 0) {
    const met = needsMetAtPoll.get(j.name)
    if (met === undefined) return false
    return poll >= met + (j.lag ?? 0)
  }
  return true
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fail-fast-'))
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      requests.push(`${req.method} ${url.pathname}`)

      // Run-level cancel — the ONLY cancel GitHub's API offers.
      const runCancel = url.pathname.match(/\/repos\/o\/r\/actions\/runs\/1\/cancel$/)
      if (runCancel && req.method === 'POST') {
        if (failRunCancelWith && failRunCancelTimes > 0) {
          failRunCancelTimes -= 1
          return new Response('boom', { status: failRunCancelWith })
        }
        if (allCompleted()) return new Response('already finished', { status: 409 })
        runCancelCalls += 1
        runCancelling = true
        cancelPoll = polls
        // Every unfinished job without `if: always()` concludes cancelled; the
        // always() verdict jobs keep running and finish on a later poll.
        for (const j of jobs) {
          if (j.status !== 'completed' && !j.always) {
            j.status = 'completed'
            j.conclusion = 'cancelled'
            j.completed_at = T(59)
          }
        }
        return new Response(null, { status: 202 })
      }

      // This attempt's job list — only materialised jobs.
      const list = url.pathname.match(/\/repos\/o\/r\/actions\/runs\/1\/attempts\/(\d+)\/jobs$/)
      if (list && req.method === 'GET') {
        if (failJobsWith && failJobsTimes > 0) {
          failJobsTimes -= 1
          return new Response('boom', { status: failJobsWith })
        }
        polls += 1
        const poll = polls
        for (const j of jobs) {
          if (j.status !== 'completed' && j.completeAtPoll !== undefined && poll >= j.completeAtPoll) {
            j.status = 'completed'
            j.conclusion = 'success'
            j.completed_at = T(58)
          }
        }
        if (completeAfterPolls > 0 && poll >= completeAfterPolls) {
          for (const j of jobs) {
            if (j.status !== 'completed') {
              j.status = 'completed'
              j.conclusion = 'success'
              j.completed_at = T(58)
            }
          }
        }
        if (runCancelling && poll > cancelPoll) {
          for (const j of jobs) {
            if (j.status !== 'completed' && j.always) {
              j.status = 'completed'
              j.conclusion = 'success'
              j.completed_at = T(58)
            }
          }
        }
        for (const j of jobs) {
          if (j.needs && j.needs.length > 0 && !needsMetAtPoll.has(j.name)) {
            const deps = j.needs.map((n) => jobs.find((x) => x.name === n))
            if (deps.every((d) => d !== undefined && d.status === 'completed')) {
              needsMetAtPoll.set(j.name, poll)
            }
          }
        }
        const visible = jobs.filter((j) => isVisible(j, poll))
        return Response.json({ total_count: visible.length, jobs: visible })
      }

      // This attempt's run status.
      const attempt = url.pathname.match(/\/repos\/o\/r\/actions\/runs\/1\/attempts\/(\d+)$/)
      if (attempt && req.method === 'GET') {
        const done = allCompleted()
        const conclusion = !done
          ? null
          : jobs.some((j) => j.conclusion === 'failure')
            ? 'failure'
            : jobs.some((j) => j.conclusion === 'cancelled')
              ? 'cancelled'
              : 'success'
        return Response.json({ status: done ? 'completed' : 'in_progress', conclusion })
      }

      // Everything else — including the NONEXISTENT per-job cancel route — is a 404.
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
  runCancelCalls = 0
  failJobsWith = null
  failJobsTimes = 0
  failRunCancelWith = null
  failRunCancelTimes = 0
  completeAfterPolls = 0
  polls = 0
  runCancelling = false
  cancelPoll = 0
  needsMetAtPoll.clear()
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

/** The watcher itself, as the API lists it (`if: always()` so it survives its own cancel). */
const watcher = (): FakeJob => ({ ...running('fail-fast'), always: true })
/** The verdict jobs, both `if: always()` so a run cancel still lets them report. */
const verdictJobs = (): FakeJob[] => [
  { ...running('ci-status'), always: true },
  { ...queued('platform-suite-coverage'), always: true },
]
const runCancelPosts = (): string[] => requests.filter((q) => q === 'POST /repos/o/r/actions/runs/1/cancel')
const jobCancelPosts = (): string[] => requests.filter((q) => /POST \/repos\/o\/r\/actions\/jobs\/\d+\/cancel/.test(q))

describe('merge_group: the first real failure cancels the RUN (F1)', () => {
  test('cancels the run, not individual jobs; the always() verdict jobs still report', async () => {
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
    // Exactly one RUN-level cancel; the nonexistent per-job route is never used.
    expect(runCancelPosts()).toHaveLength(1)
    expect(jobCancelPosts()).toEqual([])
    // Every unfinished non-verdict job concluded cancelled; the verdict jobs ran on.
    const byName = new Map(jobs.map((j) => [j.name, j]))
    for (const n of ['ios-e2e / ui (0)', 'ios-e2e / ui (1)', 'e2e (1)', 'backend-bdd']) {
      expect(byName.get(n)!.conclusion, n).toBe('cancelled')
    }
    expect(byName.get('ci-status')!.conclusion).toBe('success')
    expect(byName.get('platform-suite-coverage')!.conclusion).toBe('success')
    expect(r.outputs.cancelled).toBe('4')
    expect(r.out).toContain('repo-tests failed')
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
    expect(runCancelPosts()).toHaveLength(1)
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

  test('a green run cancels nothing and exits when ci-status completes', async () => {
    completeAfterPolls = 2
    const r = await watch([running('e2e (1)'), running('lint'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(runCancelPosts()).toEqual([])
    expect(r.outputs.cause).toBeUndefined()
    expect(r.out).toContain('no real failure')
  })

  test('an already-finished run exits at once', async () => {
    const r = await watch([passed('lint'), passed('e2e (1)'), watcher(), { ...passed('ci-status'), always: true }, { ...passed('platform-suite-coverage'), always: true }])
    expect(r.code).toBe(0)
    expect(runCancelPosts()).toEqual([])
  })

  test('a transient run-cancel error is retried on the next poll', async () => {
    failRunCancelWith = 500
    failRunCancelTimes = 1
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(runCancelPosts().length).toBeGreaterThanOrEqual(1)
    expect(r.outputs.cancelled).toBe('1')
  })

  test('a 409 (run already finished) is not retried forever', async () => {
    failRunCancelWith = 409
    failRunCancelTimes = 100
    completeAfterPolls = 2
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(r.out).toContain('already completed or cancelling')
    // Tried once; a conflict is terminal, not a transient error to retry.
    expect(runCancelPosts()).toHaveLength(1)
  })

  test('a token that cannot cancel (fork) leaves the run to finish', async () => {
    failRunCancelWith = 403
    failRunCancelTimes = 100
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(r.out).toContain('cannot cancel')
    expect(jobs.filter((j) => j.conclusion === 'cancelled')).toEqual([])
  })
})

describe('merge_group: needs-gated jobs appear late, the watcher must wait (F2)', () => {
  test('does not exit while a late expensive job is still to come (green run)', async () => {
    // changes completes poll 2; build (needs changes) completes poll 3; e2e
    // (needs changes+build, lag 1) only appears poll 4. At poll 3 every VISIBLE
    // job is done — the old watcher exited here, before e2e existed.
    const r = await watch([
      { ...running('changes'), completeAtPoll: 2 },
      { ...running('build'), needs: ['changes'], completeAtPoll: 3 },
      { ...running('e2e (1)'), needs: ['changes', 'build'], lag: 1, completeAtPoll: 5 },
      watcher(),
      { ...running('ci-status'), always: true, completeAtPoll: 6 },
      { ...queued('platform-suite-coverage'), always: true, completeAtPoll: 6 },
    ])
    expect(r.code).toBe(0)
    expect(r.out).toContain('no real failure')
    // It kept polling through e2e's appearance (poll 4) to the verdict (poll 6).
    expect(polls).toBeGreaterThanOrEqual(5)
    expect(runCancelPosts()).toEqual([])
  })

  test('a run cancel still reaches a job that has not materialised yet', async () => {
    // repo-tests has already failed; e2e (needs changes, lag 1) is not listed yet.
    // The run-level cancel must still conclude it cancelled.
    const r = await watch([
      realFailure('repo-tests', 6),
      { ...running('changes'), completeAtPoll: 2 },
      { ...running('e2e (1)'), needs: ['changes'], lag: 1 },
      watcher(),
      ...verdictJobs(),
    ])
    expect(r.code).toBe(0)
    expect(r.outputs.cause).toBe('repo-tests')
    expect(runCancelPosts()).toHaveLength(1)
    const e2e = jobs.find((j) => j.name === 'e2e (1)')!
    expect(e2e.conclusion).toBe('cancelled')
    expect(r.outputs.cancelled).toBe('2') // changes + e2e
  })

  test('exits on the completed run when ci-status itself is needs-gated and late', async () => {
    // ci-status is not listed until e2e completes; until then the watcher must
    // poll the run status, never exit on a momentarily-empty visible list.
    const r = await watch([
      { ...running('lint'), completeAtPoll: 2 },
      { ...running('e2e (1)'), needs: ['lint'], lag: 1, completeAtPoll: 4 },
      { ...running('ci-status'), needs: ['e2e (1)'], always: true, completeAtPoll: 5 },
      watcher(),
    ])
    expect(r.code).toBe(0)
    expect(r.out).toContain('no real failure')
    expect(polls).toBeGreaterThanOrEqual(5)
    // It read the run attempt while ci-status was absent.
    expect(requests.some((q) => q === 'GET /repos/o/r/actions/runs/1/attempts/1')).toBe(true)
  })
})

describe('pull_request: the expensive-tier path is inert pending the #3869 ruling', () => {
  const PR = { GITHUB_EVENT_NAME: 'pull_request' }

  test('a cheap failure is reported as the cause, but no per-job cancel exists to stop the e2e jobs', async () => {
    completeAfterPolls = 3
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
    // GitHub has no per-job cancel: the attempts 404 and nothing is stopped.
    expect(jobCancelPosts().length).toBeGreaterThan(0)
    expect(r.outputs.cancelled).toBe('0')
    // The run itself is never cancelled on a PR head.
    expect(runCancelPosts()).toEqual([])
    // The expensive jobs ran to their own conclusion, not cancelled.
    expect(jobs.filter((j) => j.conclusion === 'cancelled')).toEqual([])
  })

  test('an expensive suite’s own failure is not a cause', async () => {
    completeAfterPolls = 2
    const r = await watch([
      realFailure('e2e (1)', 20),
      running('android-e2e (0)'),
      running('backend-bdd'),
      watcher(),
      ...verdictJobs(),
    ], PR)
    expect(r.code).toBe(0)
    expect(r.outputs.cause).toBeUndefined()
    expect(runCancelPosts()).toEqual([])
  })

  test('a green PR run cancels nothing', async () => {
    completeAfterPolls = 2
    const r = await watch([running('e2e (1)'), running('lint'), watcher(), ...verdictJobs()], PR)
    expect(r.code).toBe(0)
    expect(runCancelPosts()).toEqual([])
    expect(r.outputs.cause).toBeUndefined()
  })

  test('waits for ci-status even when the expensive tier is already skipped', async () => {
    completeAfterPolls = 2
    const r = await watch([
      realFailure('backend-unit', 4),
      skipped('ios-e2e'),
      skipped('e2e'),
      running('repo-tests'),
      watcher(),
      ...verdictJobs(),
    ], PR)
    expect(r.code).toBe(0)
    expect(r.outputs.cause).toBe('backend-unit')
    expect(runCancelPosts()).toEqual([])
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
      completeAfterPolls = 2
      const r = await watch([job, passed('lint'), watcher(), ...verdictJobs()])
      expect(r.code).toBe(0)
      expect(runCancelPosts()).toEqual([])
      expect(r.outputs.cause).toBeUndefined()
    })
  }

  test('a failure in a build or test step is still real', async () => {
    for (const step of ['Build and test', 'Run codegen', 'Run unit tests', 'Lint', 'Run XCUITests (shard 0)']) {
      requests = []
      runCancelCalls = 0
      polls = 0
      runCancelling = false
      cancelPoll = 0
      needsMetAtPoll.clear()
      const r = await watch([
        { ...realFailure('ios-build-test'), steps: [{ name: step, conclusion: 'failure' }] },
        running('e2e (1)'),
        watcher(),
        ...verdictJobs(),
      ])
      expect(r.code, step).toBe(0)
      expect(r.outputs.cause, step).toBe('ios-build-test')
      expect(runCancelPosts(), step).toHaveLength(1)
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
    expect(runCancelPosts()).toEqual([])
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
    expect(runCancelPosts()).toHaveLength(1)
  })
})

describe('API failures resolve to keep going, never to a wrong cancel', () => {
  test('an unreadable job list is retried, not fatal and not a cancel', async () => {
    failJobsWith = 500
    failJobsTimes = 2
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher(), ...verdictJobs()])
    expect(r.code).toBe(0)
    expect(r.out).toContain('could not read')
    expect(runCancelPosts()).toHaveLength(1)
  })

  test('a missing token never cancels', async () => {
    const r = await watch([realFailure('repo-tests', 6), running('e2e (1)'), watcher()], { GITHUB_TOKEN: '' })
    expect(r.code).toBe(0)
    expect(runCancelPosts()).toEqual([])
  })
})

describe('events and attempts', () => {
  for (const event of ['workflow_dispatch', 'push', 'schedule', '']) {
    test(`${event || '(no event)'} makes no API call and cancels nothing`, async () => {
      const r = await watch([realFailure('repo-tests', 6), running('e2e (1)')], { GITHUB_EVENT_NAME: event })
      expect(r.code).toBe(0)
      expect(requests).toEqual([])
      expect(runCancelPosts()).toEqual([])
    })
  }

  test('the watcher reads only the CURRENT attempt, so a re-run is not decided by the old failure', async () => {
    const r = await watch([passed('lint'), watcher(), { ...passed('ci-status'), always: true }, { ...passed('platform-suite-coverage'), always: true }], { GITHUB_RUN_ATTEMPT: '2' })
    expect(r.code).toBe(0)
    expect(requests.filter((q) => q.startsWith('GET')).every((q) => q.includes('/attempts/2/'))).toBe(true)
    expect(runCancelPosts()).toEqual([])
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
