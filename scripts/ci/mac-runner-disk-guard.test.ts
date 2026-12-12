// @suite: repo
// Runs the disk guard's own `selftest` (it works on Linux: selftest is dispatched
// before the Darwin check) so the DerivedData ownership rules are enforced by CI
// rather than by whoever remembers to run it by hand after editing the script.
//
// The selftest is the break-it suite for #2530. It asserts both directions:
//   reclaimed  - an idle `Llamenos-<hash>` with NO info.plist under a runner's own
//                _work/DerivedData (and its bytes reported), the same under a
//                runner root whose plist names a live workspace, and a plist-less
//                run-output-only entry in the shared host root;
//   survives   - a fresh runner-root entry, a plist-less host entry holding
//                compiled products, a host entry whose workspace exists, a
//                foreign-named entry, a live headless build, and a hash dir that
//                is not under any DerivedData root (rm_ci_path must refuse it).
//
// And the break-it for #2566: a delete the filesystem refuses (EINTR on unlink,
// or rm exiting 0 with the path still present) is named, is never counted as
// freed, does not abort the rest of the reclaim, and does not by itself refuse
// a disk whose measured free space is enough.
//
// And the break-it for the CI work volume (2026-11-14): the guard measures EVERY
// volume a job writes to rather than assuming the internal disk. A RUNNER_TEMP or
// device set on another readable volume is measured on it; a short work volume
// refuses the job even when the host volume has room, and the refusal names the
// short one whichever is listed first; a dangling link (the disk image not
// attached) is refused as disk-guard-wrong-volume and says why; and a simulator
// device set that is a SYMLINK is still swept, because plain `find` on a link
// matches nothing (the control case reproduces that trap).
//
// And the break-it for per-volume floors (2026-11-16): each volume is held to what a
// job puts on IT. With `_work` and the device set on the CI work volume, the internal
// disk carries only swap + the agent's _diag (5 GiB floor), the work volume device
// data + build products (7 GiB), and a host with everything on one disk still gets
// the #1665 12 GiB. The selftest drives check_write_paths + gate over stand-in
// volumes in both directions: a genuinely short volume refuses and is named, a
// short volume nothing writes to is never measured, the healthy internal disk the
// cutover left (11 GiB) passes, and - the control - the old one-number rule
// refuses that same healthy host.
//
// And the break-it for #2760: macOS df prints a header per OPERAND, so a two-operand
// `df a b | awk 'NR>1 ...'` reads the second header as data and reports 0 GiB free.
// The hang fallback is now the guard's own `gate` mode (one df per path), and the
// sweep below fails on any parsed multi-operand df left anywhere in CI scripts or
// workflows.
//
// And the break-it for the hourly timer: its wrapper refreshes the script it runs
// from origin/main, never adopts one that does not parse, and says STALE when it
// could not refresh. The timer had been running a copy pinned six weeks earlier.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SCRIPT = join(import.meta.dir, 'mac-runner-disk-guard.sh')

// The floors under test are the script's DEFAULTS, so no operator override may
// leak in from the environment running the suite.
const selftestEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MAC_DISK_')))

describe('mac-runner-disk-guard.sh selftest', () => {
  const run = spawnSync('bash', [SCRIPT, 'selftest'], { encoding: 'utf8', timeout: 120_000, env: selftestEnv })
  const out = `${run.stdout}${run.stderr}`

  test('passes with no failing case', () => {
    expect(out).not.toContain('  FAIL  ')
    expect(run.status).toBe(0)
    expect(out).toContain('selftest passed')
  })

  test.each([
    'runner-root leftover with NO info.plist was reclaimed',
    'runner-root leftover whose workspace still exists was reclaimed (location, not plist)',
    'host-root plist-less logs-only headless build was reclaimed',
    'the removal line reports the reclaimed bytes',
    'fresh runner-root entry survives (live job)',
    'host-root plist-less entry holding Build/Products survives',
    'host-root entry whose workspace exists survives',
    'host-root plist-less entry with a foreign name survives',
    'fresh host-root headless entry survives (live build)',
    'host-root headless entry idle 90 min survives (could be a live test run)',
    'entry outside any DerivedData root survives',
    'rm_ci_path refuses a hash dir outside every DerivedData root',
    'reclaim survived the failed deletes (rc=0), it did not abort',
    'the EINTR entry is still on disk',
    'the rm-exited-0 entry is still on disk',
    'the healthy entry after them was still reclaimed',
    'the EINTR failure is named with its error and marked NOT freed',
    'an rm that exits 0 but leaves the path is a failure, not a delete',
    'the EINTR entry is not reported as removed',
    'the rm-exited-0 entry is not reported as removed',
    'the healthy entry is reported as removed',
    'exactly the two failed deletes are counted',
    'a refusal exits 1',
    'a refusal names the paths reclaim failed to free',
    'a failed delete does not fail closed when measured space is enough',
    'a healthy gate passes',
    'a healthy gate mentions no failures',
    'accepts write paths on the host volume',
    'a write path on another readable volume is measured, not waved through and not refused for being there',
    'a device set SYMLINKED onto another volume is measured on the volume it really lands on',
    'refuses a dangling symlink (what an unattached CI work volume leaves behind)',
    'a RUNNER_TEMP link to an unattached work volume is refused as disk-guard-wrong-volume and says why',
    'a short work volume refuses the job even though the host volume has room, and names it',
    'the refusal does not depend on which volume is listed first',
    'every measured volume above the floor passes, each reported',
    "cut over: 11 GiB on the internal disk passes its 5 GiB floor (swap + _diag), the work volume is held to 7",
    'a short volume no write path is on is never measured, so it cannot refuse a job',
    "(control) the old one-floor-for-all rule refuses that same healthy host on the internal disk's number",
    'cut over: an internal disk genuinely short of swap + _diag refuses, and names it',
    'cut over: a work volume genuinely short of device data + build products refuses, the healthy internal disk does not',
    'everything on the internal disk: it is held to the full 12 GiB (#1665), and an idle work volume is not measured',
    'everything on the internal disk with 13 GiB free passes its 12 GiB floor',
    "a consumer is counted once per volume, however many runners' paths land there",
    'report refuses a detached work volume instead of omitting its measurement',
    'report refuses a dangling work volume instead of omitting its measurement',
    'report refuses an unstatable work volume instead of omitting its measurement',
    'report accepts a complete internal-only layout',
    '(control) a plain find on a symlinked device set matches nothing - the trap',
    'the idle device under a symlinked device set is found, the young one is not',
    'timer: first run fetches main and pins its guard',
    "timer: first run executes the pinned guard with 'reclaim'",
    'timer: a new commit on main replaces the pinned guard',
    'timer: the refreshed guard is the one that runs',
    'timer: a guard that does not parse is not adopted',
    'timer: a guard that does not parse is named STALE in the log',
    'timer: the previous guard still runs after a bad refresh',
    'timer: an unreachable origin is named STALE, not silent',
    'timer: an unreachable origin still runs the pinned guard',
    'timer: no pin and no origin aborts loudly instead of running nothing',
    // #2644: the /private/var/tmp sweep, the teardown, and the legible refusal.
    "rm_ci_path refuses 'notes.txt' in the shared temp dir (rc=1)",
    "rm_ci_path refuses 'com.apple.launchd.AbCdEf1234' in the shared temp dir (rc=1)",
    "rm_ci_path refuses 'com.apple.CoreSimulator.SimDevice.not-a-uuid' in the shared temp dir (rc=1)",
    'the real /private/var/tmp is not an allowed parent while the sandbox stands in',
    'every refused name is still on disk',
    'no device listing: the orphan is NOT removed (cannot tell it from a live device)',
    'no device listing: the stale spindump is still removed (needs no listing)',
    'the orphaned SimDevice directory is removed',
    "a BOOTED device's directory survives",
    "a Shutdown device's directory survives",
    'a young orphan survives the age floor',
    'the stale spindump directory is removed',
    'a fresh spindump survives',
    'an unrelated file survives the sweep',
    'an unrelated launchd dir survives the sweep',
    'the removal is announced',
    'delete-sim never fails the teardown step (rc=0)',
    'delete-sim removes the runtime directory of the device it deleted',
    'delete-sim keeps the directory of a device that is still registered',
    'delete-sim says so when a device is still registered',
    'delete-sim with no udid is a no-op',
    'delete-sim refuses a non-UDID',
    'a refusal carries free/need/short/reclaimed as one parseable line',
    'a refusal still names the shortfall in prose',
    // #3319: a host refusal is told apart from a code failure without the log.
    "the refusal annotation is titled as the host's, with free and needed GiB",
    'a passing gate carries no refusal title',
    'the refusal job summary says the host refused, nothing about the PR, and the numbers',
  ])('asserts: %s', (label) => {
    // A case that silently stopped running would otherwise read as green.
    expect(out).toContain(`  ok    ${label}`)
  })
})

// A df whose output is parsed must take ONE path operand. GNU df prints one
// header then a row per operand; BSD/macOS df prints header,row,header,row, so any
// row-index parse (NR==2, NR>1, tail -1) of a multi-operand df is wrong on the Mac
// runners (#2760). Display-only calls (`df -h / /tmp || true`) are not parsed and
// are left alone.
describe('no CI script parses a multi-operand df', () => {
  const REPO = join(import.meta.dir, '..', '..')
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full, out)
      else if (/\.(sh|ya?ml)$/.test(name)) out.push(full)
    }
    return out
  }
  const files = [
    ...walk(join(REPO, 'scripts')),
    ...walk(join(REPO, '.github')),
    ...walk(join(REPO, 'orchestrator')),
    ...walk(join(REPO, 'deploy/scripts')),
  ]
  // `df`, any flags, then two or more operands, whose output is piped or captured.
  const MULTI_OPERAND_PARSED = /(?:^\s*|\$\(\s*|[|;&`(]\s*)df(?:\s+-[A-Za-z]+)*(?:\s+["$/.~][^\s|)]*){2,}[^\n]*(?:\|\s*(?:awk|sed|tail|head|grep|cut|sort|while)\b|\))/

  test('the sweep reads the files it is meant to', () => {
    expect(files.some((f) => f.endsWith('.github/workflows/ios-e2e.yml'))).toBe(true)
    expect(files.some((f) => f.endsWith('scripts/ci/mac-runner-disk-guard.sh'))).toBe(true)
  })

  test('the pattern catches the #2760 shape and spares single-operand and display-only calls', () => {
    expect(MULTI_OPERAND_PARSED.test(`free=$(df -k "$volume" "$RUNNER_TEMP" 2>/dev/null | awk 'NR>1 {print $4}')`)).toBe(true)
    expect(MULTI_OPERAND_PARSED.test(`df -P /a /b | tail -1`)).toBe(true)
    expect(MULTI_OPERAND_PARSED.test(`df -k "$1" | awk 'NR==2 {print $4}'`)).toBe(false)
    expect(MULTI_OPERAND_PARSED.test(`df -h / /tmp || true`)).toBe(false)
  })

  test('no script or workflow parses df output taken over several operands', () => {
    const offenders: string[] = []
    for (const f of files) {
      if (f === __filename) continue
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*#/.test(line)) return
        if (MULTI_OPERAND_PARSED.test(line)) offenders.push(`${relative(REPO, f)}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders).toEqual([])
  })

  test("the workflow hang fallback is the guard's own per-volume gate, not a second floor", () => {
    const wf = readFileSync(join(REPO, '.github/workflows/ios-e2e.yml'), 'utf8')
    expect(wf).toContain('bash scripts/ci/mac-runner-disk-guard.sh gate >"$fallback_log"')
    // A uniform floor exported by the workflow would override every derived
    // per-volume floor and put the internal disk back on 12 GiB.
    expect(wf).not.toMatch(/MAC_DISK_MIN_FREE_GIB|DISK_MIN_FREE_GIB/)
  })
})

// The internal disk's floor leaves Xcode's shared DerivedData root out of the
// budget because CI never writes it: every xcodebuild that can run on the
// self-hosted Mac puts its DerivedData under RUNNER_TEMP (on the CI work volume,
// and removed by the runner after the job). One that did not would write the
// build's GiBs to the internal disk behind the guard's back, so it fails here.
describe('every self-hosted Mac xcodebuild keeps DerivedData under RUNNER_TEMP', () => {
  const WORKFLOWS = join(import.meta.dir, '..', '..', '.github', 'workflows')
  interface Step { name?: string; run?: string }
  interface Job { 'runs-on'?: unknown; steps?: Step[] }
  const ACTION = /\s(build|test|build-for-testing|test-without-building|archive|analyze)(\s|$)/
  const XCODEBUILD_COMMAND = /(?:^|&&|\|\||;|\$\()\s*(?:(?:if|then|do|!|exec|time)\s+)*xcodebuild\s/
  const UNDER_RUNNER_TEMP = /\s-derivedDataPath\s+"?(\$RUNNER_TEMP|\$\{\{\s*runner\.temp\s*\}\})\//

  const invocations: { where: string; command: string }[] = []
  for (const file of readdirSync(WORKFLOWS).sort()) {
    if (!/\.ya?ml$/.test(file)) continue
    const wf = Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as { jobs?: Record<string, Job> }
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      const runsOn = JSON.stringify(job['runs-on'] ?? '')
      if (!/self-hosted/.test(runsOn) || !/macOS/i.test(runsOn)) continue
      for (const step of job.steps ?? []) {
        // One logical command per backslash-continued line.
        for (const command of (step.run ?? '').replace(/\\\n/g, ' ').split('\n')) {
          if (/^\s*#/.test(command)) continue
          // xcodebuild as a COMMAND (line start, after `if !`, `&&`, `;`,
          // `$(`), never the word inside an echo'd message.
          if (XCODEBUILD_COMMAND.test(command) && ACTION.test(command)) {
            invocations.push({ where: `${file}:${id}:${step.name ?? '?'}`, command: command.trim() })
          }
        }
      }
    }
  }

  test('the sweep finds the build, ui and ios-build-test invocations (it cannot pass on nothing)', () => {
    const where = invocations.map((i) => i.where).join('\n')
    expect(where).toContain('ios-e2e.yml:build:')
    expect(where).toContain('ios-e2e.yml:ui:')
    expect(where).toContain('ci.yml:ios-build-test:')
  })

  test('the pattern tells an in-RUNNER_TEMP DerivedData from the shared root', () => {
    expect(UNDER_RUNNER_TEMP.test(' -derivedDataPath "$RUNNER_TEMP/llamenos-build"')).toBe(true)
    expect(UNDER_RUNNER_TEMP.test(' -derivedDataPath ${{ runner.temp }}/llamenos-build')).toBe(true)
    expect(UNDER_RUNNER_TEMP.test(' -derivedDataPath "$HOME/Library/Developer/Xcode/DerivedData"')).toBe(false)
    expect(UNDER_RUNNER_TEMP.test('xcodebuild test -scheme X')).toBe(false)
    expect(XCODEBUILD_COMMAND.test('          if ! xcodebuild build-for-testing \\')).toBe(true)
    expect(XCODEBUILD_COMMAND.test('  xcodebuild test -project P')).toBe(true)
    expect(XCODEBUILD_COMMAND.test('echo "::error::shard failed (xcodebuild exit $rc)"')).toBe(false)
  })

  test('none writes the shared DerivedData root', () => {
    const offenders = invocations.filter((i) => !UNDER_RUNNER_TEMP.test(i.command)).map((i) => `${i.where}: ${i.command}`)
    expect(offenders).toEqual([])
  })
})
