export const DEFAULT_RUNNER_NAMES = ['mac1-ios-3', 'mac1-ios-4', 'mac1-ios-5', 'mac1-ios-6'] as const
export const DEFAULT_RUNNER_LABEL = 'ios-e2e'
export const DEFAULT_OFFLINE_THRESHOLD_MS = 10 * 60_000

export type RunnerObservation =
  | { kind: 'available'; expectedCount: number }
  | { kind: 'unavailable'; expectedCount: number }
  | { kind: 'unreadable'; expectedCount: number; detail: string }

export interface RunnerWatchdogState {
  failingSince?: number
  alertActive: boolean
  issueNumber?: string
}

export interface RunnerAlertMessage {
  kind: 'alert' | 'resolve'
  observation: RunnerObservation
  body: string
  issueNumber?: string
}

export interface RunnerAlertReceiver {
  alert(message: RunnerAlertMessage): Promise<{ issueNumber?: string } | void>
  resolve(message: RunnerAlertMessage): Promise<void>
}

interface RunnerWatchdogTransition {
  state: RunnerWatchdogState
  action: 'none' | 'alert' | 'resolve'
}

export interface RunnerWatchdogOptions {
  now(): number
  readRunners(): Promise<unknown>
  loadState(): RunnerWatchdogState
  saveState(state: RunnerWatchdogState): void
  receiver: RunnerAlertReceiver
  expectedNames?: readonly string[]
  label?: string
  offlineThresholdMs?: number
}

export interface RunnerWatchdogResult {
  observation: RunnerObservation
  action: 'none' | 'alert' | 'resolve'
  state: RunnerWatchdogState
}

function unreadable(expectedCount: number, detail: string): RunnerObservation {
  return { kind: 'unreadable', expectedCount, detail }
}

export function observeRunnerPool(
  value: unknown,
  expectedNames: readonly string[] = DEFAULT_RUNNER_NAMES,
  label = DEFAULT_RUNNER_LABEL,
): RunnerObservation {
  const expectedCount = expectedNames.length
  if (expectedCount === 0 || new Set(expectedNames).size !== expectedCount || label.length === 0) {
    return unreadable(expectedCount, 'invalid expected-runner configuration')
  }
  if (!Array.isArray(value)) return unreadable(expectedCount, 'runner API response is not an array')

  let anyOnline = false
  for (const name of expectedNames) {
    const matches = value.filter(runner => (
      typeof runner === 'object' && runner !== null &&
      'name' in runner && (runner as { name?: unknown }).name === name
    ))
    if (matches.length > 1) return unreadable(expectedCount, `duplicate runner registration for ${name}`)
    if (matches.length === 0) continue

    const candidate = matches[0] as {
      status?: unknown
      busy?: unknown
      labels?: unknown
    }
    if (candidate.status !== 'online' && candidate.status !== 'offline') {
      return unreadable(expectedCount, `unknown runner status for ${name}`)
    }
    if (typeof candidate.busy !== 'boolean' || !Array.isArray(candidate.labels)) {
      return unreadable(expectedCount, `malformed runner state for ${name}`)
    }
    const labels = candidate.labels.map(entry => {
      if (typeof entry !== 'object' || entry === null || !('name' in entry)) return undefined
      const name = (entry as { name?: unknown }).name
      return typeof name === 'string' ? name : undefined
    })
    if (labels.some(name => name === undefined)) {
      return unreadable(expectedCount, `malformed runner labels for ${name}`)
    }
    if (candidate.status === 'online' && labels.includes(label)) anyOnline = true
  }

  return anyOnline
    ? { kind: 'available', expectedCount }
    : { kind: 'unavailable', expectedCount }
}

function alertBody(observation: RunnerObservation, label: string, thresholdMs: number): string {
  const minutes = Math.floor(thresholdMs / 60_000)
  const recovery = 'Follow docs/runbooks/mac-ci-runner-availability.md. After a reboot, a FileVault-enabled Mac can require its disk to be unlocked and a manual login before runner services start.'
  if (observation.kind === 'unreadable') {
    return `Runner state has been unreadable for more than ${minutes} minutes. Availability for the ${observation.expectedCount} expected runners carrying the \`${label}\` label is unknown and treated as unavailable until a successful read proves one is online. ${recovery}`
  }
  return `All ${observation.expectedCount} expected runners carrying the \`${label}\` label have been unavailable for more than ${minutes} minutes. An online runner is available even while busy. ${recovery}`
}

function resolveBody(observation: RunnerObservation, label: string): string {
  return `Runner availability recovered: at least one of the ${observation.expectedCount} expected runners carrying the \`${label}\` label is online.`
}

export function transitionRunnerWatchdog(
  current: RunnerWatchdogState,
  observation: RunnerObservation,
  now: number,
  offlineThresholdMs = DEFAULT_OFFLINE_THRESHOLD_MS,
): RunnerWatchdogTransition {
  if (observation.kind === 'available') {
    return {
      state: { alertActive: false },
      action: current.alertActive ? 'resolve' : 'none',
    }
  }

  const failingSince = current.failingSince ?? now
  if (!current.alertActive && now - failingSince > offlineThresholdMs) {
    return {
      state: { failingSince, alertActive: true },
      action: 'alert',
    }
  }
  return {
    state: { ...current, failingSince },
    action: 'none',
  }
}

export async function runRunnerWatchdog(options: RunnerWatchdogOptions): Promise<RunnerWatchdogResult> {
  const expectedNames = options.expectedNames ?? DEFAULT_RUNNER_NAMES
  const label = options.label ?? DEFAULT_RUNNER_LABEL
  const thresholdMs = options.offlineThresholdMs ?? DEFAULT_OFFLINE_THRESHOLD_MS
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) throw new Error('offline threshold must be a non-negative number')

  let observation: RunnerObservation
  try {
    observation = observeRunnerPool(await options.readRunners(), expectedNames, label)
  } catch (error) {
    observation = unreadable(expectedNames.length, error instanceof Error ? error.message : String(error))
  }

  const current = options.loadState()
  const now = options.now()
  const transition = transitionRunnerWatchdog(current, observation, now, thresholdMs)
  try {
    if (transition.action === 'alert') {
      const message: RunnerAlertMessage = {
        kind: 'alert',
        observation,
        body: alertBody(observation, label, thresholdMs),
      }
      const delivered = await options.receiver.alert(message)
      if (delivered?.issueNumber !== undefined) transition.state.issueNumber = delivered.issueNumber
    } else if (transition.action === 'resolve') {
      await options.receiver.resolve({
        kind: 'resolve',
        observation,
        body: resolveBody(observation, label),
        ...(current.issueNumber !== undefined ? { issueNumber: current.issueNumber } : {}),
      })
    }
  } catch (error) {
    options.saveState({
      ...transition.state,
      alertActive: current.alertActive,
      ...(current.issueNumber !== undefined ? { issueNumber: current.issueNumber } : {}),
    })
    throw error
  }

  options.saveState(transition.state)
  return { observation, action: transition.action, state: transition.state }
}
