import { afterAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOT = process.cwd()
const WATCHDOG = join(ROOT, 'orchestrator/bin/llamenos-runner-watchdog')
const MINUTE = 60_000
const scratch: string[] = []

const GH_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_STUB_LOG"
if [ "$1" = api ]; then
  if [[ " $* " == *" --slurp "* && " $* " == *" --jq "* ]]; then
    echo 'the --slurp option is not supported with --jq or --template' >&2
    exit 1
  fi
  if [ "\${GH_STUB_API_FAIL:-0}" = 1 ]; then
    echo 'private API failure' >&2
    exit 1
  fi
  cat "$GH_STUB_RUNNERS"
  exit 0
fi
if [ "$1 $2" = 'issue list' ]; then
  cat "$GH_STUB_ISSUES"
  exit 0
fi
if [ "$1 $2" = 'issue create' ]; then
  echo 'https://github.com/example/repo/issues/77'
  exit 0
fi
if [ "$1 $2" = 'issue close' ]; then
  exit 0
fi
if [ "$1 $2" = 'issue comment' ]; then
  exit 0
fi
echo "unexpected gh invocation: $*" >&2
exit 2
`

function runner(name: string, status: 'online' | 'offline', busy = false) {
  return {
    name,
    status,
    busy,
    labels: [
      { id: 1, name: 'self-hosted', type: 'read-only' },
      { id: 2, name: 'macOS', type: 'read-only' },
      { id: 3, name: 'ios-e2e', type: 'custom' },
    ],
  }
}

const offline = ['mac1-ios-3', 'mac1-ios-4', 'mac1-ios-5', 'mac1-ios-6'].map(name => runner(name, 'offline'))

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
  state: { alertActive: boolean; issueNumber?: string }
  ghLog: string
}

function runCli(input: {
  runners?: unknown
  state?: unknown
  apiFail?: boolean
  receiver?: string
  extraEnv?: Record<string, string>
}): CliResult {
  const root = mkdtempSync(join(tmpdir(), 'runner-watchdog-cli-'))
  scratch.push(root)
  const bin = join(root, 'bin')
  const stateDir = join(root, 'state')
  mkdirSync(bin)
  mkdirSync(stateDir)
  const gh = join(bin, 'gh')
  writeFileSync(gh, GH_STUB)
  chmodSync(gh, 0o755)
  const runners = join(root, 'runners.json')
  const issues = join(root, 'issues.json')
  const ghLog = join(root, 'gh.log')
  writeFileSync(runners, JSON.stringify([{ runners: input.runners ?? offline }]))
  writeFileSync(issues, '[]')
  writeFileSync(ghLog, '')
  writeFileSync(join(stateDir, 'runner-availability.json'), JSON.stringify(input.state ?? {
    failingSince: Date.now() - 11 * MINUTE,
    alertActive: false,
  }))

  const result = spawnSync('bash', [WATCHDOG], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      WATCHDOG_RUNNER_PATH: `${bin}:${process.env.PATH ?? ''}`,
      GH_STUB_LOG: ghLog,
      GH_STUB_RUNNERS: runners,
      GH_STUB_ISSUES: issues,
      GH_STUB_API_FAIL: input.apiFail ? '1' : '0',
      WATCHDOG_RUNNER_GH_REPO: 'example/repo',
      WATCHDOG_RUNNER_STATE_DIR: stateDir,
      ...(input.receiver !== undefined ? { WATCHDOG_RUNNER_ALERT_RECEIVER: input.receiver } : {}),
      ...input.extraEnv,
    },
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    state: JSON.parse(readFileSync(join(stateDir, 'runner-availability.json'), 'utf8')),
    ghLog: readFileSync(ghLog, 'utf8'),
  }
}

afterAll(() => {
  for (const path of scratch) rmSync(path, { recursive: true, force: true })
})

describe('runner watchdog CLI (#3794)', () => {
  it('reads repository runners and opens one tracking issue beyond the threshold', () => {
    const result = runCli({})
    expect(result.status, result.stderr).toBe(0)
    expect(result.ghLog).toContain('repos/example/repo/actions/runners?per_page=100')
    expect(result.ghLog).toContain('issue create')
    expect(result.ghLog).not.toContain('agent-dispatchable')
    expect(result.state).toMatchObject({ alertActive: true, issueNumber: '77' })
    expect(JSON.parse(result.stdout)).toMatchObject({ action: 'alert', observation: { kind: 'unavailable' } })
  })

  it('closes the tracking issue when an expected runner is online and busy', () => {
    const recovered = offline.map(entry => ({ ...entry }))
    recovered[0] = runner('mac1-ios-3', 'online', true)
    const result = runCli({
      runners: recovered,
      state: { failingSince: Date.now() - 20 * MINUTE, alertActive: true, issueNumber: '77' },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.ghLog).toContain('issue close 77')
    expect(result.state).toEqual({ alertActive: false })
    expect(JSON.parse(result.stdout)).toMatchObject({ action: 'resolve', observation: { kind: 'available' } })
  })

  it('fails closed into the same alert when the runner API is unreadable', () => {
    const result = runCli({ apiFail: true })
    expect(result.status, result.stderr).toBe(0)
    expect(result.ghLog).toContain('issue create')
    expect(JSON.parse(result.stdout)).toMatchObject({ action: 'alert', observation: { kind: 'unreadable' } })
    expect(result.stdout).not.toContain('private API failure')
  })

  it('supports a configured command receiver without creating a GitHub issue', () => {
    const root = mkdtempSync(join(tmpdir(), 'runner-watchdog-receiver-'))
    scratch.push(root)
    const eventLog = join(root, 'event.json')
    const receiver = join(root, 'receiver')
    writeFileSync(receiver, '#!/usr/bin/env bash\ncat > "$RECEIVER_EVENT_LOG"\n')
    chmodSync(receiver, 0o755)
    const result = runCli({ receiver, extraEnv: { RECEIVER_EVENT_LOG: eventLog } })
    expect(result.status, result.stderr).toBe(0)
    expect(result.ghLog).not.toContain('issue create')
    expect(JSON.parse(readFileSync(eventLog, 'utf8'))).toMatchObject({ kind: 'alert' })
  })
})
