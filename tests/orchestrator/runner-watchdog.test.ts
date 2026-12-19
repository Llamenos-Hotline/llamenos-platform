import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RUNNER_LABEL,
  DEFAULT_RUNNER_NAMES,
  observeRunnerPool,
  runRunnerWatchdog,
  type RunnerAlertMessage,
  type RunnerWatchdogState,
} from '../../orchestrator/src/runner-watchdog.js'

const MINUTE = 60_000
const T0 = Date.parse('2026-12-19T12:00:00Z')
const EXPECTED = ['mac1-ios-3', 'mac1-ios-4', 'mac1-ios-5', 'mac1-ios-6']

interface FixtureRunner {
  name: string
  status: 'online' | 'offline'
  busy: boolean
  labels: Array<{ id: number; name: string; type: 'read-only' | 'custom' }>
}

function runner(name: string, status: 'online' | 'offline', busy = false, label = DEFAULT_RUNNER_LABEL): FixtureRunner {
  return {
    name,
    status,
    busy,
    labels: [
      { id: 1, name: 'self-hosted', type: 'read-only' },
      { id: 2, name: 'macOS', type: 'read-only' },
      { id: 3, name: label, type: 'custom' },
    ],
  }
}

function offlinePool(): FixtureRunner[] {
  return EXPECTED.map(name => runner(name, 'offline'))
}

class TrackingReceiver {
  private nextIssue = 40
  readonly issues = new Map<number, { state: 'open' | 'closed'; messages: RunnerAlertMessage[] }>()

  async alert(message: RunnerAlertMessage): Promise<{ issueNumber: string }> {
    const existing = [...this.issues.entries()].find(([, issue]) => issue.state === 'open')
    if (existing !== undefined) {
      existing[1].messages.push(message)
      return { issueNumber: String(existing[0]) }
    }
    const number = this.nextIssue++
    this.issues.set(number, { state: 'open', messages: [message] })
    return { issueNumber: String(number) }
  }

  async resolve(message: RunnerAlertMessage): Promise<void> {
    const number = Number(message.issueNumber)
    const issue = this.issues.get(number)
    if (issue === undefined) throw new Error(`missing issue ${message.issueNumber}`)
    issue.messages.push(message)
    issue.state = 'closed'
  }
}

interface Harness {
  receiver: TrackingReceiver
  state: () => RunnerWatchdogState
  check: (input: { at: number; runners?: unknown; readError?: string }) => Promise<void>
}

function harness(initialState?: RunnerWatchdogState): Harness {
  let state: RunnerWatchdogState = initialState ?? { alertActive: false }
  const receiver = new TrackingReceiver()
  return {
    receiver,
    state: () => state,
    check: async ({ at, runners = offlinePool(), readError }) => {
      await runRunnerWatchdog({
        now: () => at,
        readRunners: async () => {
          if (readError !== undefined) throw new Error(readError)
          return runners
        },
        loadState: () => state,
        saveState: next => { state = next },
        receiver,
      })
    },
  }
}

describe('runner pool observation (#3794)', () => {
  it('expects exactly the four live runners, with retired runners absent', () => {
    expect(DEFAULT_RUNNER_NAMES).toEqual(EXPECTED)
    expect(DEFAULT_RUNNER_NAMES).not.toContain('mac1-ios-1')
    expect(DEFAULT_RUNNER_NAMES).not.toContain('mac1-ios-2')
  })

  it('ignores retired runners even when they are online and carrying the iOS label', () => {
    const observation = observeRunnerPool([
      runner('mac1-ios-1', 'online'),
      runner('mac1-ios-2', 'online', true),
      ...offlinePool(),
    ])
    expect(observation).toEqual({ kind: 'unavailable', expectedCount: 4 })
  })

  it('treats one online idle expected runner as available', () => {
    const runners = offlinePool()
    runners[2] = runner('mac1-ios-5', 'online')
    expect(observeRunnerPool(runners)).toEqual({ kind: 'available', expectedCount: 4 })
  })

  it('treats a busy expected runner as online availability, not lost capacity', () => {
    const runners = offlinePool()
    runners[3] = runner('mac1-ios-6', 'online', true)
    expect(observeRunnerPool(runners)).toEqual({ kind: 'available', expectedCount: 4 })
  })

  it('counts a missing expected registration as offline capacity', () => {
    expect(observeRunnerPool([runner('mac1-ios-3', 'offline')])).toEqual({
      kind: 'unavailable',
      expectedCount: 4,
    })
  })

  it.each([
    ['a non-array response', { runners: [] }],
    ['an unknown status', [runner('mac1-ios-3', 'connecting' as 'online')]],
    ['a duplicate expected runner with conflicting state', [
      runner('mac1-ios-3', 'online'),
      runner('mac1-ios-3', 'offline'),
    ]],
    ['a malformed busy field', [{ ...runner('mac1-ios-3', 'online'), busy: 'false' }]],
  ])('fails closed on %s', (_name, runners) => {
    expect(observeRunnerPool(runners).kind).toBe('unreadable')
  })
})

describe('runner watchdog alert lifecycle (#3794)', () => {
  it('debounces at the ten-minute threshold and alerts only once beyond it', async () => {
    const h = harness()
    await h.check({ at: T0 })
    await h.check({ at: T0 + 10 * MINUTE })
    expect(h.receiver.issues.size).toBe(0)

    await h.check({ at: T0 + 10 * MINUTE + 1 })
    await h.check({ at: T0 + 11 * MINUTE })
    await h.check({ at: T0 + 12 * MINUTE })
    expect(h.receiver.issues.size).toBe(1)
    expect(h.receiver.issues.get(40)?.messages).toHaveLength(1)
    expect(h.state()).toMatchObject({ alertActive: true, issueNumber: '40', failingSince: T0 })
  })

  it('resets the debounce when a job completes and its runner remains online', async () => {
    const h = harness()
    await h.check({ at: T0 })
    const busy = offlinePool()
    busy[0] = runner('mac1-ios-3', 'online', true)
    await h.check({ at: T0 + 9 * MINUTE, runners: busy })
    const idle = offlinePool()
    idle[0] = runner('mac1-ios-3', 'online', false)
    await h.check({ at: T0 + 9 * MINUTE + 30_000, runners: idle })
    await h.check({ at: T0 + 9 * MINUTE + 30_001 })
    await h.check({ at: T0 + 19 * MINUTE + 30_001 })
    expect(h.receiver.issues.size).toBe(0)
    await h.check({ at: T0 + 19 * MINUTE + 30_002 })
    expect(h.receiver.issues.size).toBe(1)
  })

  it('alerts on unreadable API state after the same threshold without exposing API details', async () => {
    const h = harness()
    await h.check({ at: T0, readError: '403 from private host' })
    await h.check({ at: T0 + 10 * MINUTE + 1, readError: '403 from private host' })
    const issue = h.receiver.issues.get(40)
    expect(issue?.state).toBe('open')
    expect(issue?.messages[0]?.observation.kind).toBe('unreadable')
    expect(issue?.messages[0]?.body).not.toContain('403')
    expect(issue?.messages[0]?.body).not.toContain('private host')
  })

  it('preserves the failure timer when offline observations become unreadable', async () => {
    const h = harness()
    await h.check({ at: T0 })
    await h.check({ at: T0 + 10 * MINUTE + 1, readError: 'network unavailable' })
    expect(h.receiver.issues.size).toBe(1)
  })

  it('closes the one tracking issue when any expected runner returns online', async () => {
    const h = harness()
    await h.check({ at: T0 })
    await h.check({ at: T0 + 10 * MINUTE + 1 })
    const recovered = offlinePool()
    recovered[1] = runner('mac1-ios-4', 'online', true)
    await h.check({ at: T0 + 11 * MINUTE, runners: recovered })

    const issue = h.receiver.issues.get(40)
    expect(issue?.state).toBe('closed')
    expect(issue?.messages.at(-1)?.kind).toBe('resolve')
    expect(h.state()).toEqual({ alertActive: false })
  })

  it('does not resolve an active alert on an unreadable recovery check', async () => {
    const h = harness()
    await h.check({ at: T0 })
    await h.check({ at: T0 + 10 * MINUTE + 1 })
    await h.check({ at: T0 + 11 * MINUTE, readError: 'permission denied' })
    expect(h.receiver.issues.get(40)?.state).toBe('open')
    expect(h.state().alertActive).toBe(true)
  })

  it('keeps runner identities and retired capacity out of public alert text', async () => {
    const h = harness()
    const withRetired = [runner('mac1-ios-1', 'online'), runner('mac1-ios-2', 'online'), ...offlinePool()]
    await h.check({ at: T0, runners: withRetired })
    await h.check({ at: T0 + 10 * MINUTE + 1, runners: withRetired })
    const body = h.receiver.issues.get(40)?.messages[0]?.body ?? ''
    expect(body).toContain('4 expected')
    expect(body).toContain('FileVault')
    expect(body).toContain('manual login')
    expect(body).not.toMatch(/mac1-ios-[1-6]/)
  })
})
