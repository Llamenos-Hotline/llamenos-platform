import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_OFFLINE_THRESHOLD_MS,
  DEFAULT_RUNNER_LABEL,
  DEFAULT_RUNNER_NAMES,
  runRunnerWatchdog,
  type RunnerAlertMessage,
  type RunnerAlertReceiver,
  type RunnerWatchdogState,
} from './runner-watchdog.js'

const execFileAsync = promisify(execFile)
const ISSUE_TITLE = '[runner-watchdog] iOS runner availability'

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 })
  return stdout
}

async function repository(): Promise<string> {
  const configured = process.env['WATCHDOG_RUNNER_GH_REPO'] ?? process.env['FLEET_WATCHDOG_GH_REPO']
  if (configured !== undefined && configured.length > 0) return configured
  const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { timeout: 10_000 })
  const origin = stdout.trim()
  const match = /^(?:git@[^:]+:|https?:\/\/[^/]+\/)([^/]+\/[^/]+?)(?:\.git)?$/.exec(origin)
  if (match?.[1] === undefined) throw new Error('could not resolve the GitHub repository from origin')
  return match[1]
}

async function findOpenIssue(repo: string): Promise<string | undefined> {
  const output = await gh([
    'issue', 'list', '-R', repo, '--state', 'open', '--limit', '100',
    '--json', 'number,title', '--search', `"${ISSUE_TITLE}" in:title`,
  ])
  const issues = JSON.parse(output) as Array<{ number?: unknown; title?: unknown }>
  const issue = issues.find(candidate => candidate.title === ISSUE_TITLE && typeof candidate.number === 'number')
  return issue === undefined ? undefined : String(issue.number)
}

function githubIssueReceiver(repo: string): RunnerAlertReceiver {
  return {
    async alert(message) {
      const existing = await findOpenIssue(repo)
      if (existing !== undefined) {
        await gh(['issue', 'comment', existing, '-R', repo, '--body', message.body])
        return { issueNumber: existing }
      }
      const output = await gh([
        'issue', 'create', '-R', repo, '--title', ISSUE_TITLE,
        '--label', process.env['WATCHDOG_RUNNER_ALERT_ISSUE_LABEL'] ?? 'ci', '--body', message.body,
      ])
      const match = /\/issues\/(\d+)\s*$/.exec(output.trim())
      if (match?.[1] === undefined) throw new Error('could not parse the tracking issue number')
      return { issueNumber: match[1] }
    },
    async resolve(message) {
      const issueNumber = message.issueNumber ?? await findOpenIssue(repo)
      if (issueNumber === undefined) return
      await gh(['issue', 'close', issueNumber, '-R', repo, '--comment', message.body])
    },
  }
}

async function deliverToCommand(command: string, message: RunnerAlertMessage): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [], { stdio: ['pipe', 'inherit', 'inherit'] })
    const timeout = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error('alert receiver timed out'))
    }, 60_000)
    child.once('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', code => {
      clearTimeout(timeout)
      if (code === 0) resolve()
      else reject(new Error(`alert receiver exited with status ${code ?? 'unknown'}`))
    })
    child.stdin.end(JSON.stringify(message))
  })
}

function commandReceiver(command: string): RunnerAlertReceiver {
  return {
    alert: async message => { await deliverToCommand(command, message) },
    resolve: async message => { await deliverToCommand(command, message) },
  }
}

function stateFile(): string {
  const configured = process.env['WATCHDOG_RUNNER_STATE_DIR']
  const root = configured ?? process.env['FLEET_WATCHDOG_DIR'] ??
    join(process.env['FLEET_HOME'] ?? homedir(), '.llamenos-fleet', 'watchdog')
  return join(root, 'runner-availability.json')
}

function loadState(): RunnerWatchdogState {
  const path = stateFile()
  if (!existsSync(path)) return { alertActive: false }
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<RunnerWatchdogState>
  if (typeof value.alertActive !== 'boolean') throw new Error('runner watchdog state is invalid')
  if (value.failingSince !== undefined && (!Number.isFinite(value.failingSince) || value.failingSince < 0)) {
    throw new Error('runner watchdog failure timestamp is invalid')
  }
  if (value.issueNumber !== undefined && !/^\d+$/.test(value.issueNumber)) {
    throw new Error('runner watchdog issue number is invalid')
  }
  return {
    alertActive: value.alertActive,
    ...(value.failingSince !== undefined ? { failingSince: value.failingSince } : {}),
    ...(value.issueNumber !== undefined ? { issueNumber: value.issueNumber } : {}),
  }
}

function saveState(state: RunnerWatchdogState): void {
  const path = stateFile()
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

function thresholdMs(): number {
  const configured = process.env['WATCHDOG_RUNNER_OFFLINE_MINUTES']
  if (configured === undefined) return DEFAULT_OFFLINE_THRESHOLD_MS
  const minutes = Number(configured)
  if (!Number.isFinite(minutes) || minutes < 0) throw new Error('WATCHDOG_RUNNER_OFFLINE_MINUTES must be non-negative')
  return minutes * 60_000
}

async function main(): Promise<void> {
  const receiverConfig = process.env['WATCHDOG_RUNNER_ALERT_RECEIVER'] ?? 'issue'
  const receiver = receiverConfig === 'issue'
    ? githubIssueReceiver(await repository())
    : commandReceiver(receiverConfig)
  const expectedNames = (process.env['WATCHDOG_RUNNER_NAMES'] ?? DEFAULT_RUNNER_NAMES.join(' '))
    .split(/[\s,]+/).filter(name => name.length > 0)
  const result = await runRunnerWatchdog({
    now: Date.now,
    readRunners: async () => {
      const repo = await repository()
      const output = await gh([
        'api', '--paginate', '--slurp', `repos/${repo}/actions/runners?per_page=100`,
      ])
      const pages = JSON.parse(output) as Array<{ runners?: unknown }>
      if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page.runners))) {
        throw new Error('runner API returned a malformed page')
      }
      return pages.flatMap(page => page.runners as unknown[])
    },
    loadState,
    saveState,
    receiver,
    expectedNames,
    label: process.env['WATCHDOG_RUNNER_LABEL'] ?? DEFAULT_RUNNER_LABEL,
    offlineThresholdMs: thresholdMs(),
  })
  console.log(JSON.stringify({
    action: result.action,
    observation: { kind: result.observation.kind, expectedCount: result.observation.expectedCount },
    ...(result.state.issueNumber !== undefined ? { issueNumber: result.state.issueNumber } : {}),
  }))
}

try {
  await main()
} catch (error) {
  console.error(`runner watchdog failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
}
