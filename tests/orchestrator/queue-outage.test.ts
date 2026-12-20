import { describe, it, expect } from 'vitest'
import {
  stepFailuresOf, findOutage, describeOutage, outageTrackerRefs, resolveBlocker,
  HOST_CORROBORATION_WINDOW_SEC,
  type OutageFinding, type OutageSubject, type StepFailure,
} from '../../orchestrator/src/queue-outage.js'
import type { AttemptJob, PlatformFlags } from '../../orchestrator/src/queue-attempt.js'

const NO_FLAGS: PlatformFlags = { ios: false, android: false, desktop: false, backend: false, crypto: false, ansible: false }
const IOS: PlatformFlags = { ...NO_FLAGS, ios: true }

const CI = '.github/workflows/ci.yml'

function fail(over: Partial<StepFailure> = {}): StepFailure {
  return {
    workflow: CI, job: 'ios-e2e / build (mac)', step: 'Generate project',
    runner: undefined, selfHosted: false, at: undefined, nodeId: 'CR_1',
    ...over,
  }
}

function must(f: OutageFinding | undefined): OutageFinding {
  if (f === undefined) throw new Error('expected an outage finding')
  return f
}

function subject(pr: number, files: string[], failures: StepFailure[] = [fail()]): OutageSubject {
  return { pr, files, failures }
}

function aJob(over: Partial<AttemptJob> & { failedStep?: string; stepEnd?: string } = {}): AttemptJob {
  const { failedStep, stepEnd, ...rest } = over
  return {
    nodeId: 'CR_1', name: 'ios-e2e / build (mac)', conclusion: 'failure',
    startedAt: '2026-11-08T00:00:00Z', completedAt: '2026-11-08T00:05:00Z',
    steps: failedStep === undefined ? [] : [
      { name: 'Set up job', conclusion: 'success', completedAt: '2026-11-08T00:00:01Z' },
      { name: failedStep, conclusion: 'failure', completedAt: stepEnd ?? '2026-11-08T00:04:00Z' },
      { name: 'Later step', conclusion: 'skipped', completedAt: undefined },
    ],
    runId: 7, workflowPath: CI, headSha: 'e'.repeat(40),
    ...rest,
  }
}

describe('stepFailuresOf — the concrete failing step of each failed job the diff schedules', () => {
  it('names the workflow, job and the step that concluded in failure', () => {
    const out = stepFailuresOf([aJob({ failedStep: 'Generate project' })], IOS)
    expect(out).toEqual([expect.objectContaining({ workflow: CI, job: 'ios-e2e / build (mac)', step: 'Generate project', selfHosted: false })])
  })

  it('a failed job with no failed step has no concrete step — it can never be corroborated', () => {
    const out = stepFailuresOf([aJob()], IOS)
    expect(out).toHaveLength(1)
    expect(out[0]?.step).toBeUndefined()
  })

  it('a job the diff does not schedule is not evidence — it failed for a sibling\'s sake', () => {
    expect(stepFailuresOf([aJob({ failedStep: 'x' })], { ...NO_FLAGS, backend: true })).toEqual([])
  })

  it('passing, cancelled and aggregate jobs are not failures', () => {
    const jobs = [
      aJob({ name: 'ios-build-test', conclusion: 'success', failedStep: 'x' }),
      aJob({ name: 'ios-e2e / e2e', conclusion: 'cancelled', failedStep: 'x' }),
      aJob({ name: 'ci-status', failedStep: 'x' }),
    ]
    expect(stepFailuresOf(jobs, IOS)).toEqual([])
  })

  it('records the runner, whether it is self-hosted, and when the step failed', () => {
    const out = stepFailuresOf([aJob({ failedStep: 'Generate project', stepEnd: '2026-11-08T00:04:00Z', runnerName: 'mac-a', labels: ['self-hosted', 'macOS'] })], IOS)
    expect(out[0]).toMatchObject({ runner: 'mac-a', selfHosted: true, at: '2026-11-08T00:04:00Z' })
    const hosted = stepFailuresOf([aJob({ failedStep: 'Generate project', runnerName: 'GitHub Actions 5', labels: ['macos-latest'] })], IOS)
    expect(hosted[0]?.selfHosted).toBe(false)
  })
})

describe('findOutage — two disjoint current-head PRs failing the same concrete step', () => {
  const A = subject(2555, ['CHANGELOG.md', 'apps/ios/Info.plist'])
  const B = subject(2478, ['apps/worker/scope.ts'])

  it('reports the break for each PR, naming the other', () => {
    const forA = findOutage(2555, ['ios-e2e / build (mac)'], [A, B])
    const forB = findOutage(2478, ['ios-e2e / build (mac)'], [A, B])
    expect(forA?.peers).toEqual([2478])
    expect(forB?.peers).toEqual([2555])
    expect(forA?.steps).toEqual(['ios-e2e / build (mac) › Generate project'])
  })

  it('a single PR never claims a repo-wide break', () => {
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [A])).toBeUndefined()
  })

  it('a shared shard alone is not enough — the failing STEP must be the same', () => {
    const other = subject(2478, ['apps/worker/scope.ts'], [fail({ step: 'Run xcodebuild test' })])
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [A, other])).toBeUndefined()
  })

  it('the same step in a different JOB is not the same failure', () => {
    const other = subject(2478, ['apps/worker/scope.ts'], [fail({ job: 'ios-build-test' })])
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [A, other])).toBeUndefined()
  })

  it('the same job in a different WORKFLOW is not the same failure', () => {
    const other = subject(2478, ['apps/worker/scope.ts'], [fail({ workflow: '.github/workflows/ios-e2e.yml' })])
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [A, other])).toBeUndefined()
  })

  it('PRs whose diffs share a file are not independent witnesses', () => {
    const overlapping = subject(2478, ['apps/ios/Info.plist'])
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [A, overlapping])).toBeUndefined()
  })

  it('an overlapping PR is excluded, but a disjoint third still corroborates both', () => {
    const overlapping = subject(2549, ['apps/ios/Info.plist'])
    const forA = findOutage(2555, ['ios-e2e / build (mac)'], [A, overlapping, B])
    expect(forA?.peers).toEqual([2478])
    const forOverlapping = findOutage(2549, ['ios-e2e / build (mac)'], [A, overlapping, B])
    expect(forOverlapping?.peers).toEqual([2478])
  })

  it('an empty file list proves nothing about disjointness', () => {
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [A, subject(2478, [])])).toBeUndefined()
  })

  it('a failure with no concrete step is never corroborated', () => {
    const noStep = [fail({ step: undefined })]
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [subject(2555, ['a'], noStep), subject(2478, ['b'], noStep)])).toBeUndefined()
  })

  it('a PR with a genuine failure of its own beside the shared one stays a defect', () => {
    const mixed = subject(2555, ['a'], [fail(), fail({ job: 'backend-bdd', step: 'Run scenarios' })])
    const peer = subject(2478, ['b'])
    expect(findOutage(2555, ['ios-e2e / build (mac)', 'backend-bdd'], [mixed, peer])).toBeUndefined()
    // …while the shared failure alone is explained.
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [mixed, peer])?.peers).toEqual([2478])
  })

  it('a PR absent from the evidence (stale head, unreadable diff) is never relabelled', () => {
    expect(findOutage(2555, ['ios-e2e / build (mac)'], [B, subject(2549, ['c'])])).toBeUndefined()
  })

  it('the subject must have a failure for every own-diff job it is judged on', () => {
    expect(findOutage(2555, ['ios-e2e / build (mac)', 'ios-build-test'], [A, B])).toBeUndefined()
    expect(findOutage(2555, [], [A, B])).toBeUndefined()
  })
})

describe('findOutage — a host/toolchain condition needs corroboration', () => {
  const at = (sec: number): string => new Date(Date.parse('2026-11-08T00:04:00Z') + sec * 1000).toISOString()
  const onRunner = (runner: string, sec: number, selfHosted = true): StepFailure =>
    fail({ runner, selfHosted, at: at(sec) })
  const cause = (a: StepFailure, b: StepFailure) =>
    findOutage(1, ['ios-e2e / build (mac)'], [subject(1, ['a'], [a]), subject(2, ['b'], [b])])?.cause

  it('two distinct self-hosted runners failing the same step within 60 s is a host condition', () => {
    expect(cause(onRunner('mac-a', 0), onRunner('mac-b', HOST_CORROBORATION_WINDOW_SEC))).toBe('host')
  })

  it('the same two runners 61 s apart is shared but not host-classified', () => {
    expect(cause(onRunner('mac-a', 0), onRunner('mac-b', HOST_CORROBORATION_WINDOW_SEC + 1))).toBe('undetermined')
  })

  it('one runner is not two — the same host failing twice is uncorroborated', () => {
    expect(cause(onRunner('mac-a', 0), onRunner('mac-a', 5))).toBe('undetermined')
  })

  it('a GitHub-hosted runner is not a host this repo controls', () => {
    expect(cause(onRunner('mac-a', 0), onRunner('hosted-1', 5, false))).toBe('undetermined')
  })

  it('a runner or a time the API did not report corroborates nothing', () => {
    expect(cause(fail({ selfHosted: true, at: at(0) }), onRunner('mac-b', 5))).toBe('undetermined')
    expect(cause(onRunner('mac-a', 0), fail({ runner: 'mac-b', selfHosted: true, at: undefined }))).toBe('undetermined')
  })

  it('never prints a runner identity', () => {
    const f = must(findOutage(1, ['ios-e2e / build (mac)'], [subject(1, ['a'], [onRunner('mac-a', 0)]), subject(2, ['b'], [onRunner('mac-b', 5)])]))
    const text = describeOutage(f, 'run 9', undefined)
    expect(text).not.toMatch(/mac-a|mac-b/)
    expect(text).toMatch(/two distinct self-hosted runners/i)
  })
})

describe('describeOutage — what the skip reason says', () => {
  const finding = must(findOutage(1, ['ios-e2e / build (mac)'], [subject(1, ['a']), subject(2, ['b']), subject(3, ['c'])]))

  it('names every correlated PR and the step, and says the PR is not armed', () => {
    const text = describeOutage(finding, 'run 9', undefined)
    expect(text).toContain('#2')
    expect(text).toContain('#3')
    expect(text).toContain('ios-e2e / build (mac) › Generate project')
    expect(text).toMatch(/not armed/)
    expect(text).not.toMatch(/defect to fix, not a retry/)
  })

  it('names no blocking issue unless explicit evidence gave one', () => {
    expect(describeOutage(finding, 'run 9', undefined)).not.toMatch(/#\d{4}/)
    expect(describeOutage(finding, 'run 9', '#2576')).toContain('#2576')
  })
})

describe('the blocker is named only when the correlated failures themselves name it', () => {
  it('parses the tracker marker out of failure annotations', () => {
    expect(outageTrackerRefs(['::error::xcodegen failed — fleet-outage-tracker: #2576'])).toEqual([2576])
    expect(outageTrackerRefs(['no marker here, but see #2576'])).toEqual([])
  })

  it('needs the same reference from at least two distinct PRs', () => {
    expect(resolveBlocker(new Map([[1, [2576]], [2, [2576]]]))).toBe('#2576')
    expect(resolveBlocker(new Map([[1, [2576]]]))).toBeUndefined()
    expect(resolveBlocker(new Map([[1, [2576]], [2, []]]))).toBeUndefined()
  })

  it('two different references name nothing', () => {
    expect(resolveBlocker(new Map([[1, [2576]], [2, [9]]]))).toBeUndefined()
    expect(resolveBlocker(new Map([[1, [2576, 9]], [2, [2576, 9]]]))).toBeUndefined()
  })
})
