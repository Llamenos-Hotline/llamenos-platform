import { describe, it, expect, afterAll } from 'vitest'
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'
import {
  checkReleaseFreeze, releaseFreezeStatusLine, RELEASE_FREEZE_SETTING, type ReleaseFreeze,
} from '../../orchestrator/src/release-freeze.js'
import { armAutoMergeWithQueueClearance } from '../../orchestrator/src/automerge.js'

afterAll(cleanupTmpDirs)

// The real watchdog runs end-to-end against PATH stubs for external fleet and
// host measurements. Each Mac alias returns its own complete guard report so a
// host volume, a CI work volume, and an unreadable report are distinct inputs.
const REPO = process.cwd()
const SCRIPT = join(REPO, 'orchestrator/bin/llamenos-fleet-watchdog')
const BRIEF_TEMPLATE = join(REPO, 'orchestrator/systemd/llamenos-fleet-watchdog-brief.md')
const DISK_GUARD = join(REPO, 'scripts/ci/mac-runner-disk-guard.sh')
const scratch: string[] = []

const INTERNAL_HEALTHY = `── disk (every volume this host's CI writes to; each is held to the floor) ──
disk-guard-expected: /System/Volumes/Data
free on /System/Volumes/Data: 20.0 GiB   (refuse below 12.0 GiB, warn below 16.0 GiB; floor is host + temp + sim + agent)
disk-guard-report: complete
── swap ──
vm.swapusage: healthy fixture
`
const SPLIT_HEALTHY = `── disk (every volume this host's CI writes to; each is held to the floor) ──
disk-guard-expected: /System/Volumes/Data
free on /System/Volumes/Data: 14.0 GiB   (refuse below 5.0 GiB, warn below 9.0 GiB; floor is host + agent)
disk-guard-expected: /Volumes/<ci-work-volume>
free on /Volumes/<ci-work-volume>: 100.0 GiB   (refuse below 7.0 GiB, warn below 11.0 GiB; floor is temp + sim)
disk-guard-report: complete
── swap ──
vm.swapusage: healthy fixture
`
const SPLIT_HOST_ONLY = `── disk (every volume this host's CI writes to; each is held to the floor) ──
disk-guard-expected: /System/Volumes/Data
free on /System/Volumes/Data: 14.0 GiB   (refuse below 5.0 GiB, warn below 9.0 GiB; floor is host + agent)
disk-guard-expected: /Volumes/<ci-work-volume>
disk-guard-report: complete
── swap ──
vm.swapusage: healthy fixture
`
const SPLIT_HOST_LOW = SPLIT_HEALTHY.replace('14.0 GiB', '8.0 GiB')
const SPLIT_WORK_LOW = SPLIT_HEALTHY.replace(
  'free on /Volumes/<ci-work-volume>: 100.0 GiB   (refuse below 7.0 GiB, warn below 11.0 GiB; floor is temp + sim)',
  'free on /Volumes/<ci-work-volume>: 6.0 GiB   (refuse below 7.0 GiB, warn below 11.0 GiB; floor is temp + sim)',
)
const INTERNAL_LOW = INTERNAL_HEALTHY.replace('20.0 GiB', '10.0 GiB')
const CUSTOM_LOW = `disk-guard-expected: /Volumes/<ci-work-volume>
free on /Volumes/<ci-work-volume>: 20.5 GiB   (refuse below 7.5 GiB, warn below 23.5 GiB; floor is operator override)
disk-guard-report: complete
`

function isoHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

interface Pr {
  number: number
  isDraft: boolean
  mergeStateStatus: string
  autoMergeRequest: { enabledAt: string } | null
}

const cleanArmed = (n: number): Pr => ({ number: n, isDraft: false, mergeStateStatus: 'CLEAN', autoMergeRequest: { enabledAt: 'x' } })
const cleanUnarmed = (n: number): Pr => ({ number: n, isDraft: false, mergeStateStatus: 'CLEAN', autoMergeRequest: null })
const draftUnarmed = (n: number): Pr => ({ number: n, isDraft: true, mergeStateStatus: 'CLEAN', autoMergeRequest: null })
const blockedUnarmed = (n: number): Pr => ({ number: n, isDraft: false, mergeStateStatus: 'BLOCKED', autoMergeRequest: null })

const STUBS: Record<string, string> = {
  gh: `#!/usr/bin/env bash
echo "gh $*" >> "$STUB_LOG"
if [ "\${GH_STUB_FAIL:-0}" = 1 ]; then echo "gh: stubbed api outage" >&2; exit 1; fi
jqexpr=""
args=("$@")
for ((i=0;i<\${#args[@]};i++)); do
  if [ "\${args[$i]}" = "--jq" ]; then jqexpr="\${args[$((i+1))]}"; fi
done
if [[ " $* " == *" pr "* && " $* " == *" list "* ]]; then
  out="$GH_STUB_PRS"
elif [[ " $* " == *"commits/main"* ]]; then
  out="{\\"commit\\":{\\"committer\\":{\\"date\\":\\"$GH_STUB_MAIN_DATE\\"}}}"
elif [[ " $* " == *" graphql "* ]]; then
  out="{\\"data\\":{\\"repository\\":{\\"mergeQueue\\":{\\"entries\\":{\\"totalCount\\":\${GH_STUB_QUEUE:-0}}}}}}"
else
  echo "gh stub: unexpected args: $*" >&2; exit 2
fi
if [ -n "$jqexpr" ]; then printf '%s' "$out" | jq -r "$jqexpr"; else printf '%s\\n' "$out"; fi
`,
  ssh: `#!/usr/bin/env bash
echo "ssh $*" >> "$STUB_LOG"
if [ "\${SSH_STUB_MODE:-fixture}" = real ]; then exec /usr/bin/ssh "$@"; fi
host=""
while ((\$#)); do
  case "$1" in
    -o) shift 2 ;;
    *) host="$1"; shift; break ;;
  esac
done
if [ "$*" != "bash -s report" ]; then
  echo "ssh stub: unexpected remote command: $*" >&2
  exit 2
fi
streamed="$(cat)"
case "$streamed" in
  *"report()"*) ;;
  *) echo "ssh stub: guard was not streamed on stdin" >&2; exit 2 ;;
esac
mode=ok
[ ! -f "$SSH_STUB_REPORT_DIR/$host.mode" ] || mode="$(cat "$SSH_STUB_REPORT_DIR/$host.mode")"
case "$mode" in
  fail)
    echo "ssh: connect to host $host port 22: Connection timed out" >&2
    exit 255
    ;;
  timeout)
    sleep 5
    ;;
  empty)
    exit 0
    ;;
esac
cat "$SSH_STUB_REPORT_DIR/$host.report"
`,
  systemctl: `#!/usr/bin/env bash
if [[ " $* " == *" is-active "* ]]; then
  echo "\${SYSTEMCTL_STUB_TIMER_ACTIVE:-active}"
  [ "\${SYSTEMCTL_STUB_TIMER_ACTIVE:-active}" = active ] && exit 0 || exit 3
fi
if [[ " $* " == *" show "* ]]; then
  case "$*" in
    *Result*) echo "\${SYSTEMCTL_STUB_RESULT:-success}" ;;
    *ActiveState*) echo "\${SYSTEMCTL_STUB_ACTIVE_STATE:-inactive}" ;;
    *InactiveExitTimestamp*) date '+%a %Y-%m-%d %H:%M:%S %Z' ;;
    *LastTriggerUSec*) echo "\${SYSTEMCTL_STUB_LAST_TRIGGER:-$(date '+%a %Y-%m-%d %H:%M:%S %Z')}" ;;
  esac
fi
exit 0
`,
  'llamenos-fleet': `#!/usr/bin/env bash
case "\${1:-}" in
  status) echo "\${FLEET_STUB_STATUS_LINE:-halted: no}"; exit "\${FLEET_STUB_STATUS_EXIT:-0}" ;;
  doctor) echo "\${FLEET_STUB_DOCTOR_OUT:-ok: all checks passed}"; exit "\${FLEET_STUB_DOCTOR_EXIT:-0}" ;;
esac
exit 0
`,
  pgrep: '#!/usr/bin/env bash\nexit 0\n',
  tmux: '#!/usr/bin/env bash\nexit 1\n',
  journalctl: '#!/usr/bin/env bash\necho "${JOURNAL_STUB_OUT:-stub tick journal}"\n',
  'systemd-run': `#!/usr/bin/env bash
echo "scope-wrapped" >> "$STUB_LOG"
while [[ "\${1:-}" != -- ]]; do shift; done
shift
exec "$@"
`,
  dispatch: `#!/usr/bin/env bash
echo "dispatch $*" >> "$STUB_LOG"
exit 0
`,
}

interface RunResult {
  status: number | null
  stderr: string
  log: string
  stubLog: string
  brief: string | null
}

interface Scenario {
  prs?: Pr[]
  mainDate?: string
  queue?: number
  sshMode?: 'real'
  macHosts?: string[]
  macHostsText?: string
  reports?: Record<string, string>
  hostModes?: Record<string, 'fail' | 'timeout' | 'empty'>
  sshConnectTimeout?: string
  reportTimeout?: string
  timerActive?: 'active' | 'inactive'
  ghFail?: boolean
  /** What `llamenos-fleet status` prints. */
  statusOutput?: string
  /** What the tick's journal holds. */
  journal?: string
}

function runWatchdog(s: Scenario): RunResult {
  const root = tmpDir('watchdog-test-')
  scratch.push(root)
  const bin = join(root, 'bin')
  const state = join(root, 'state')
  const repo = join(root, 'repo')
  const reportDir = join(root, 'reports')
  mkdirSync(bin, { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(reportDir, { recursive: true })
  mkdirSync(join(repo, 'orchestrator/systemd'), { recursive: true })
  mkdirSync(join(repo, 'scripts/ci'), { recursive: true })

  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  cpSync(BRIEF_TEMPLATE, join(repo, 'orchestrator/systemd/llamenos-fleet-watchdog-brief.md'))
  cpSync(DISK_GUARD, join(repo, 'scripts/ci/mac-runner-disk-guard.sh'))

  const hosts = s.macHosts ?? ['mac']
  for (const host of hosts) {
    writeFileSync(join(reportDir, `${host}.report`), s.reports?.[host] ?? (host === 'mac' ? INTERNAL_HEALTHY : SPLIT_HEALTHY))
    if (s.hostModes?.[host]) writeFileSync(join(reportDir, `${host}.mode`), s.hostModes[host])
  }

  spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' })
  spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:Llamenos-Hotline/llamenos-platform.git'], { encoding: 'utf8' })

  const stubLog = join(root, 'stub.log')
  const env: Record<string, string> = {
    HOME: root,
    PATH: `${bin}:/usr/bin:/bin`,
    FLEET_WATCHDOG_PATH: `${bin}:/usr/bin:/bin`,
    FLEET_WATCHDOG_REPO: repo,
    FLEET_WATCHDOG_DIR: state,
    FLEET_WATCHDOG_DISPATCH: join(bin, 'dispatch'),
    STUB_LOG: stubLog,
    GH_STUB_PRS: JSON.stringify(s.prs ?? []),
    GH_STUB_MAIN_DATE: s.mainDate ?? isoHoursAgo(1),
    GH_STUB_QUEUE: String(s.queue ?? 0),
    GH_STUB_FAIL: s.ghFail ? '1' : '0',
    SSH_STUB_MODE: s.sshMode ?? 'fixture',
    SSH_STUB_REPORT_DIR: reportDir,
    ...(s.macHosts ? { WATCHDOG_MAC_HOSTS: s.macHosts.join(' ') } : {}),
    ...(s.macHostsText !== undefined ? { WATCHDOG_MAC_HOSTS: s.macHostsText } : {}),
    ...(s.sshConnectTimeout ? { WATCHDOG_SSH_CONNECT_TIMEOUT: s.sshConnectTimeout } : {}),
    ...(s.reportTimeout ? { WATCHDOG_MAC_REPORT_TIMEOUT: s.reportTimeout } : {}),
    ...(s.timerActive ? { SYSTEMCTL_STUB_TIMER_ACTIVE: s.timerActive } : {}),
    ...(s.statusOutput ? { FLEET_STUB_STATUS_LINE: s.statusOutput } : {}),
    ...(s.journal ? { JOURNAL_STUB_OUT: s.journal } : {}),
  }
  const r = spawnSync('bash', [SCRIPT], { env, encoding: 'utf8', timeout: 60_000 })

  const log = readFileSync(join(state, 'watchdog.log'), 'utf8')
  const briefFile = readdirSync(state).find((f) => /^fleet-watchdog-.*\.md$/.test(f))
  return {
    status: r.status,
    stderr: r.stderr ?? '',
    log,
    stubLog: readFileSync(stubLog, 'utf8'),
    brief: briefFile ? readFileSync(join(state, briefFile), 'utf8') : null,
  }
}

function expectHealthy(r: RunResult) {
  expect(r.status, r.stderr).toBe(0)
  expect(r.log).not.toContain('UNHEALTHY')
  expect(r.log.trimEnd().endsWith(' ok')).toBe(true)
  expect(r.stubLog).not.toContain('dispatch ')
}

function expectUnhealthy(r: RunResult, pattern: RegExp) {
  expect(r.status, r.stderr).toBe(0)
  expect(r.log).toContain('UNHEALTHY')
  expect(r.log).toMatch(pattern)
  expect(r.stubLog).toContain('dispatch fleet-watchdog-')
  expect(r.stubLog).toMatch(/scope-wrapped\n(?:.*\n)*dispatch fleet-watchdog-/)
  expect(r.brief).not.toBeNull()
  expect(r.brief as string).toMatch(pattern)
}

function expectHostQueried(r: RunResult, host: string) {
  expect(r.stubLog).toContain(` ${host} bash -s report`)
}

afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true })
})

describe('llamenos-fleet-watchdog outcome checks (#1834)', () => {
  it('stays ok when every liveness AND outcome measurement is healthy', () => {
    const r = runWatchdog({ prs: [cleanArmed(2442)], mainDate: isoHoursAgo(1), queue: 1 })
    expectHealthy(r)
    expect(r.stubLog).toContain('-R Llamenos-Hotline/llamenos-platform')
    expectHostQueried(r, 'mac')
  })

  it('queries split and internal-only hosts and accepts their own warning bands', () => {
    const r = runWatchdog({
      macHosts: ['mac-split', 'mac-internal'],
      reports: { 'mac-split': SPLIT_HEALTHY, 'mac-internal': INTERNAL_HEALTHY },
    })
    expectHealthy(r)
    expectHostQueried(r, 'mac-split')
    expectHostQueried(r, 'mac-internal')
  })

  it('rejects a split report whose only measurement is the healthy host volume', () => {
    const r = runWatchdog({ macHosts: ['mac-split'], reports: { 'mac-split': SPLIT_HOST_ONLY } })
    expectUnhealthy(r, /iOS runner disk report on mac-split is missing expected measurements: \/Volumes\/<ci-work-volume>/)
    expectHostQueried(r, 'mac-split')
  })

  it('fails closed when WATCHDOG_MAC_HOSTS contains only whitespace', () => {
    const r = runWatchdog({ macHostsText: '  \t  ' })
    expectUnhealthy(r, /WATCHDOG_MAC_HOSTS has no configured hosts/)
    expect(r.stubLog).not.toContain('ssh ')
  })

  it('fails closed when WATCHDOG_MAC_HOSTS is explicitly empty', () => {
    const r = runWatchdog({ macHostsText: '' })
    expectUnhealthy(r, /WATCHDOG_MAC_HOSTS has no configured hosts/)
    expect(r.stubLog).not.toContain('ssh ')
  })

  it('merge drought fires: mergeable open PR present, last merge N+1h ago', () => {
    const r = runWatchdog({ prs: [cleanArmed(2442)], mainDate: isoHoursAgo(7.5) })
    expectUnhealthy(r, /merge drought: no merge to main in 7h \(threshold 6h\) while 1 open PR\(s\) are CLEAN\/MERGEABLE/)
    expect(r.brief).toContain('### Outcome evidence')
    expect(r.brief).toContain('merge queue entries: 0')
  })

  it('merge drought does NOT fire on a genuinely quiet repo', () => {
    const r = runWatchdog({ prs: [blockedUnarmed(2439)], mainDate: isoHoursAgo(7.5) })
    expectHealthy(r)
  })

  it('mergeable-but-unqueued fires: 3 green un-armed PRs and an empty queue', () => {
    const prs = [cleanUnarmed(1), cleanUnarmed(2), cleanUnarmed(3), draftUnarmed(4), blockedUnarmed(5)]
    const r = runWatchdog({ prs, mainDate: isoHoursAgo(1), queue: 0 })
    expectUnhealthy(r, /mergeable but unqueued: 3 open non-draft base-main PRs are CLEAN\/MERGEABLE .* no autoMergeRequest, and the merge queue is empty \(threshold >2\)/)
  })

  // Every freeze here is read by the real check from a real path, so the lines
  // the watchdog sees are the ones the fleet prints.
  const freezeAt = (path: string): ReleaseFreeze => checkReleaseFreeze({ [RELEASE_FREEZE_SETTING]: path })
  const setFreeze = () => {
    const path = join(tmpDir('watchdog-freeze-'), 'operator-freeze-file')
    writeFileSync(path, '')
    return { path, freeze: freezeAt(path) }
  }
  const unreadableFreeze = () => {
    const path = join(tmpDir('watchdog-freeze-'), 'no-such-dir', 'operator-freeze-file')
    return { path, freeze: freezeAt(path) }
  }
  const statusWith = (freeze: ReleaseFreeze) => `halted: no\n${releaseFreezeStatusLine(freeze)}\nruns (24h): 0`
  const stalled: Scenario = {
    prs: [cleanUnarmed(1), cleanUnarmed(2), cleanUnarmed(3)], mainDate: isoHoursAgo(30), queue: 0,
  }

  /** The line the tick's journal holds when the arming point meets this freeze. */
  async function tickJournalLine(freeze: ReleaseFreeze): Promise<string> {
    const lines: string[] = []
    const unreached = async (): Promise<never> => { throw new Error('nothing is read or written under a freeze') }
    await expect(armAutoMergeWithQueueClearance('9', {
      checkReleaseFreeze: () => freeze,
      readPr: unreached, readQueueHistory: unreached, addHoldLabel: unreached, postPrComment: unreached,
      addQueueClearedLabel: unreached, removeQueueClearedLabel: unreached, requestAutoMerge: unreached,
      log: (m) => { lines.push(m) },
    })).rejects.toThrow('release freeze')
    return lines.join('\n')
  }

  it('a release freeze is not a stall: unarmed PRs and a quiet main dispatch no repair, and the log says why (#4266)', () => {
    const { path, freeze } = setFreeze()
    const r = runWatchdog({ ...stalled, statusOutput: statusWith(freeze) })
    expect(r.log).toContain(`release freeze: set — ${RELEASE_FREEZE_SETTING}=${path} exists`)
    expect(r.log).toMatch(/ ok$/m)
    expect(r.stubLog).not.toContain('dispatch ')
  })

  it('a release freeze hides nothing else: a stopped tick timer still fires (#4266)', () => {
    const r = runWatchdog({ statusOutput: statusWith(setFreeze().freeze), timerActive: 'inactive' })
    expect(r.log).toContain('tick timer not active')
  })

  it('the repair brief says a freeze is set, never the operator path or reason (#4266)', async () => {
    const { path, freeze } = setFreeze()
    const r = runWatchdog({
      statusOutput: statusWith(freeze), journal: await tickJournalLine(freeze), timerActive: 'inactive',
    })
    expect(r.brief).toContain('release freeze: set')
    expect(r.brief).toContain('auto-merge: PR 9 NOT armed — release freeze set')
    expect(r.brief).toContain('runs (24h): 0')
    expect(r.brief).not.toContain(path)
    expect(r.brief).not.toContain(RELEASE_FREEZE_SETTING)
    expect(r.brief).not.toMatch(/freeze.* exists/)
    // Local output keeps the whole line.
    expect(r.log).toContain(`${RELEASE_FREEZE_SETTING}=${path} exists`)
  })

  it('a freeze nobody can read is a failure, and the stall checks still report (#4266)', async () => {
    const { path, freeze } = unreadableFreeze()
    const r = runWatchdog({ ...stalled, statusOutput: statusWith(freeze), journal: await tickJournalLine(freeze) })
    expectUnhealthy(r, /release freeze setting cannot be read, so the fleet arms no auto-merge/)
    expectUnhealthy(r, /merge drought: no merge to main in 30h/)
    expectUnhealthy(r, /mergeable but unqueued: 3 /)
    expect(r.brief).toContain('release freeze: unreadable, so treated as set')
    expect(r.brief).not.toContain(path)
    expect(r.brief).not.toContain(RELEASE_FREEZE_SETTING)
    expect(r.brief).not.toContain('directory that cannot be read')
    expect(r.log).toContain(`${RELEASE_FREEZE_SETTING}=${path} is in a directory that cannot be read (ENOENT)`)
  })

  it('a freeze nobody can read is a failure even when nothing has stalled yet (#4266)', () => {
    const r = runWatchdog({ statusOutput: statusWith(unreadableFreeze().freeze) })
    expectUnhealthy(r, /release freeze setting cannot be read/)
  })

  it('mergeable-but-unqueued does NOT fire while the merge queue is draining', () => {
    const prs = [cleanUnarmed(1), cleanUnarmed(2), cleanUnarmed(3)]
    const r = runWatchdog({ prs, mainDate: isoHoursAgo(1), queue: 2 })
    expectHealthy(r)
  })

  it('uses a split host report values and consumers instead of the old fixed band', () => {
    const r = runWatchdog({ macHosts: ['mac-split'], reports: { 'mac-split': SPLIT_HOST_LOW } })
    expectUnhealthy(r, /mac-split:\/System\/Volumes\/Data: 8\.0 GiB free, below the 9\.0 GiB warn band \(refusal floor 5\.0 GiB; floor is host \+ agent\)/)
    expect(r.log).not.toContain('below the 16 GiB warn band')
  })

  it('catches a low CI work volume when the host volume has ample space', () => {
    const r = runWatchdog({ macHosts: ['mac-split'], reports: { 'mac-split': SPLIT_WORK_LOW } })
    expectUnhealthy(r, /mac-split:\/Volumes\/<ci-work-volume>: 6\.0 GiB free, below the 11\.0 GiB warn band \(refusal floor 7\.0 GiB; floor is temp \+ sim; also below the refusal floor\)/)
  })

  it('retains the internal-only report 16/12 values', () => {
    const r = runWatchdog({ reports: { mac: INTERNAL_LOW } })
    expectUnhealthy(r, /mac:\/System\/Volumes\/Data: 10\.0 GiB free, below the 16\.0 GiB warn band \(refusal floor 12\.0 GiB; floor is host \+ temp \+ sim \+ agent; also below the refusal floor\)/)
  })

  it('honors custom report values verbatim without deriving defaults', () => {
    const r = runWatchdog({ macHosts: ['mac-custom'], reports: { 'mac-custom': CUSTOM_LOW } })
    expectUnhealthy(r, /mac-custom:\/Volumes\/<ci-work-volume>: 20\.5 GiB free, below the 23\.5 GiB warn band \(refusal floor 7\.5 GiB; floor is operator override\)/)
  })

  it('attempts every host and aggregates unreachable and low-volume failures', () => {
    const r = runWatchdog({
      macHosts: ['mac-down', 'mac-low', 'mac-healthy'],
      hostModes: { 'mac-down': 'fail' },
      reports: { 'mac-low': SPLIT_HOST_LOW, 'mac-healthy': SPLIT_HEALTHY },
    })
    expectUnhealthy(r, /iOS runner mac-down unreachable over ssh/)
    expect(r.log).toMatch(/mac-low:\/System\/Volumes\/Data: 8\.0 GiB free/)
    expectHostQueried(r, 'mac-down')
    expectHostQueried(r, 'mac-low')
    expectHostQueried(r, 'mac-healthy')
    expect(r.brief).toContain('Mac guard report (mac-down):')
    expect(r.brief).toContain('Connection timed out')
    expect(r.brief).toContain('Mac guard report (mac-low):')
    expect(r.brief).toContain('free on /System/Volumes/Data: 8.0 GiB')
    expect(r.brief).toContain('Mac guard report (mac-healthy):')
  })

  it.each([
    ['empty output', '', 'mac-empty'],
    ['no measurements', 'df output without a measurement\n', 'mac-none'],
    ['malformed numbers', `${INTERNAL_HEALTHY}free on /Volumes/<ci-work-volume>: many GiB   (refuse below 7.0 GiB, warn below 11.0 GiB; floor is temp + sim)\n`, 'mac-nan'],
    ['incomplete measurements', `${INTERNAL_HEALTHY}free on /Volumes/<ci-work-volume>: 20.0 GiB   (refuse below 7.0 GiB; floor is temp + sim)\n`, 'mac-partial'],
  ])('fails closed on %s even alongside a valid volume', (_name, report, host) => {
    const r = runWatchdog({ macHosts: [host], reports: { [host]: report } })
    expectUnhealthy(r, new RegExp(`iOS runner disk report on ${host}.*refusing to call an unmeasured gate healthy`))
    expectHostQueried(r, host)
  })

  it('times out a report, fails closed, and still measures later hosts', () => {
    const r = runWatchdog({
      macHosts: ['mac-slow', 'mac-healthy'],
      hostModes: { 'mac-slow': 'timeout' },
      reportTimeout: '1',
    })
    expectUnhealthy(r, /iOS runner disk report on mac-slow timed out after 1s.*refusing to call an unmeasured gate healthy/)
    expectHostQueried(r, 'mac-slow')
    expectHostQueried(r, 'mac-healthy')
    expect(r.brief).toContain('Mac guard report (mac-healthy):')
  }, 15_000)

  it('an unreachable Mac is a FAIL, not a silent pass (stubbed ssh timeout)', () => {
    const r = runWatchdog({ hostModes: { mac: 'fail' } })
    expectUnhealthy(r, /iOS runner mac unreachable over ssh/)
  })

  it('an unroutable real ssh target fails loudly rather than returning 0', () => {
    const r = runWatchdog({
      sshMode: 'real',
      macHosts: ['192.0.2.1'],
      sshConnectTimeout: '3',
    })
    expectUnhealthy(r, /iOS runner 192\.0\.2\.1 unreachable over ssh/)
  }, 45_000)

  it('a GitHub read failure is reported, never treated as "nothing wrong"', () => {
    const r = runWatchdog({ ghFail: true })
    expectUnhealthy(r, /outcome checks: could not read GitHub state/)
  })

  it('the existing liveness checks still behave: tick timer stopped is caught', () => {
    const r = runWatchdog({ prs: [cleanArmed(2442)], mainDate: isoHoursAgo(1), queue: 1, timerActive: 'inactive' })
    expectUnhealthy(r, /tick timer not active/)
  })
})
