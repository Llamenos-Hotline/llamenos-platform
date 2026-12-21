// @suite: repo
// scripts/ci/bun-install-bounded.sh (#3307) against a stub bun.
//
// The stub prints the exact lines bun 1.3.5 printed for each failure, captured
// by running the real thing against an unreachable proxy, a wrong lockfile hash
// and a package.json the lockfile does not match. The real `timeout` is used, so
// every stall below is a genuine wall-clock budget expiring.
import { afterEach, beforeEach, describe, expect, test, afterAll } from 'bun:test'
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = join(import.meta.dir, 'bun-install-bounded.sh')

// STUB_PLAN is a space-separated list, one outcome per attempt, consumed in order.
// The last outcome repeats if there are more attempts than outcomes.
//   ok | hang | hangchild | refused | integrity:<pkg> | frozen | weird
const STUB_BUN = `#!/usr/bin/env bash
echo "bun $*" >> "$STUB_CALLS"
n=$(( $(cat "$STUB_COUNT" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$STUB_COUNT"
read -r -a plan <<< "$STUB_PLAN"
i=$(( n - 1 )); [ "$i" -lt "\${#plan[@]}" ] || i=$(( \${#plan[@]} - 1 ))
mode="\${plan[$i]}"
echo "bun install v1.3.5 (1e86cebd)"
case "$mode" in
  ok) echo "1330 packages installed [9.82s]" ;;
  slow) echo "start $RUNNER_NAME" >> "$STUB_EVENTS"; sleep 1; echo "1330 packages installed [1.00s]"; echo "end $RUNNER_NAME" >> "$STUB_EVENTS" ;;
  hang) mkdir -p "$BUN_INSTALL_CACHE_DIR/pkg-$n@1.0.0@@@1"; echo "Resolving dependencies"; exec sleep 60 ;;
  hangchild) mkdir -p "$BUN_INSTALL_CACHE_DIR/pkg-$n@1.0.0@@@1"; echo "Resolving dependencies"; sleep 60 & wait ;;
  hangsecret) mkdir -p "$BUN_INSTALL_CACHE_DIR/pkg-$n@1.0.0@@@1"; echo "Resolving dependencies"; bash -c 'sleep 60; sleep 60' --token=supersecret & wait ;;
  refused) echo "error: ConnectionRefused downloading tarball is-odd@3.0.1"; exit 1 ;;
  integrity:*) echo "error: Integrity check failed for tarball: \${mode#integrity:}"; echo "error: IntegrityCheckFailed extracting tarball from \${mode#integrity:}"; exit 1 ;;
  frozen) echo "Resolving dependencies"; echo "Resolved, downloaded and extracted [20]"; echo "error: lockfile had changes, but lockfile is frozen"; echo "note: try re-running without --frozen-lockfile and commit the updated lockfile"; exit 1 ;;
  weird) echo "error: something bun has never said before"; exit 1 ;;
esac
`

let dir: string
let summary: string

beforeEach(() => {
  dir = tmpDir('bun-bounded-test-')
  summary = join(dir, 'summary.md')
  writeFileSync(join(dir, 'bun'), STUB_BUN)
  chmodSync(join(dir, 'bun'), 0o755)
  writeFileSync(join(dir, 'sample'), `#!/usr/bin/env bash
echo "sample $*" >> "$STUB_SAMPLES"
echo "Call graph: stub sample for pid $1"
`)
  chmodSync(join(dir, 'sample'), 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(plan: string, extra: Record<string, string> = {}) {
  const started = Date.now()
  const r = Bun.spawnSync(['bash', SCRIPT], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: summary,
      BUN_INSTALL_CACHE_DIR: join(dir, 'cache'),
      STUB_CALLS: join(dir, 'calls.log'),
      STUB_COUNT: join(dir, 'count'),
      STUB_PLAN: plan,
      STUB_SAMPLES: join(dir, 'samples.log'),
      BUN_INSTALL_BUDGET_SEC: '2',
      ...extra,
    },
  })
  let calls = ''
  try { calls = readFileSync(join(dir, 'calls.log'), 'utf8') } catch { /* the stub was never run */ }
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), seconds: (Date.now() - started) / 1000, calls }
}

// Parsed as the runner parses it: the title ends at the first raw comma or `::`.
function annotation(out: string, level: 'error' | 'warning') {
  const line = out.split('\n').find((l) => l.startsWith(`::${level} `)) ?? ''
  const m = /^::\w+ title=([^,:]*)(?:[^:]*)::(.*)$/.exec(line)
  const decode = (v: string) => v.replace(/%2C/g, ',').replace(/%3A/g, ':').replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%25/g, '%')
  return { found: line !== '', title: m ? decode(m[1]) : '', message: m ? decode(m[2]) : '' }
}
// A second `run` in the same test must not inherit the first one's call log and attempt counter.
const reset = () => { for (const f of ['calls.log', 'count']) rmSync(join(dir, f), { force: true }) }
const attempts = (calls: string) => calls.split('\n').filter((l) => l.startsWith('bun ')).length

function expectFourthAttemptSuccess(r: ReturnType<typeof run>) {
  expect(r.code).toBe(0)
  expect(r.calls.trim().split('\n')).toEqual(Array(4).fill('bun install --frozen-lockfile'))
  const warn = annotation(r.out, 'warning')
  expect(warn.title).toContain('passed only after 3 failed attempt(s)')
  expect(warn.message).toContain('attempt 3: STALLED')
  const attempt4 = r.out.split('\n').find((line) => line.includes('attempt 4/4')) ?? ''
  expect(attempt4).toContain("3 package(s) in bun's cache")
  expect(attempt4).toContain('per-job, never restored')
}

describe('bun-install-bounded.sh', () => {
  test('a healthy install: one attempt, --frozen-lockfile and nothing else, no annotation', () => {
    const r = run('ok')
    expect(r.code).toBe(0)
    expect(r.calls.trim()).toBe('bun install --frozen-lockfile')
    expect(r.out).not.toContain('::error')
    expect(r.out).not.toContain('::warning')
  })

  test('a stalled attempt is bounded, retried, and the pass is still reported as a retry', () => {
    const r = run('hang ok')
    expect(r.code).toBe(0)
    expect(r.seconds).toBeLessThan(15)
    expect(attempts(r.calls)).toBe(2)
    const warn = annotation(r.out, 'warning')
    expect(warn.title).toContain('passed only after 1 failed attempt(s)')
    expect(warn.message).toContain('STALLED — no completion within 2s')
    // Evidence a slow connection and a dead one are told apart by.
    expect(warn.message).toContain('1 package(s) landed in bun')
  })

  test('a fourth attempt resumes the isolated cache after three stalls', () => {
    const r = run('hang hang hang ok', { BUN_INSTALL_MAX_ATTEMPTS: '4', BUN_INSTALL_ISOLATED_CACHE: '1' })
    expectFourthAttemptSuccess(r)
  }, 20_000)

  test('every attempt stalling ends in a named failure of this step, not a silent cancel', () => {
    const r = run('hang', { BUN_INSTALL_MAX_ATTEMPTS: '2' })
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(2)
    const err = annotation(r.out, 'error')
    expect(err.title).toBe('Install dependencies — the registry fetch did not complete in 2 attempts of 2s')
    expect(err.message).toContain('attempt 1: STALLED')
    expect(err.message).toContain('attempt 2: STALLED')
    expect(readFileSync(summary, 'utf8')).toContain('attempt 2: STALLED')
  })

  test('a transport error is retried', () => {
    const r = run('refused ok')
    expect(r.code).toBe(0)
    expect(attempts(r.calls)).toBe(2)
    expect(annotation(r.out, 'warning').message).toContain('ConnectionRefused downloading tarball is-odd@3.0.1')
  })

  test('an integrity failure that does not repeat is a corrupted download: retried, and reported', () => {
    const r = run('integrity:left-pad ok')
    expect(r.code).toBe(0)
    expect(attempts(r.calls)).toBe(2)
    expect(annotation(r.out, 'warning').message).toContain('INTEGRITY check failed for left-pad')
  })

  test('integrity failing on a DIFFERENT package each attempt is the fetch failing, and never passes silently', () => {
    const r = run('integrity:a integrity:b integrity:c')
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(3)
    const err = annotation(r.out, 'error')
    expect(err.title).toContain('at least one download failed its integrity check')
    expect(err.message).toContain('No attempt installed anything unverified')
  })

  test('the SAME package failing integrity twice is a real defect: stopped at once, named, distinguishable from a stall', () => {
    const r = run('integrity:left-pad integrity:left-pad ok')
    expect(r.code).toBe(1)
    // The third attempt would have passed; it must never run.
    expect(attempts(r.calls)).toBe(2)
    const err = annotation(r.out, 'error')
    expect(err.title).toBe('Install dependencies — INTEGRITY: the lockfile hash for left-pad does not match what the registry served, twice (a real defect, not a flaky fetch)')
    expect(err.title).not.toContain('did not complete')
  })

  test('a lockfile that disagrees with the tree is never retried', () => {
    const r = run('frozen ok')
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(1)
    expect(annotation(r.out, 'error').title).toContain('the lockfile and the tree disagree')
  })

  test('an error it cannot name is never assumed to be transient', () => {
    const r = run('weird ok')
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(1)
    expect(annotation(r.out, 'error').message).toContain('something bun has never said before')
  })

  test('a failure after a retry is not hidden by the retry: stall then lockfile defect still fails', () => {
    const r = run('hang frozen')
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(2)
    const err = annotation(r.out, 'error')
    expect(err.message).toContain('attempt 1: STALLED')
    expect(err.message).toContain('attempt 2: the lockfile and the tree disagree')
  })
})

describe('bun-install-bounded.sh exclusive install lock', () => {
  test('two cold installs on one host never overlap', async () => {
    const lock = join(dir, 'host-bun-install.lock')
    const events = join(dir, 'events.log')
    const results = await Promise.all(['a', 'b'].map(async (name) => {
      const p = Bun.spawn(['bash', SCRIPT], {
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          HOME: dir,
          RUNNER_TEMP: dir,
          RUNNER_NAME: name,
          GITHUB_STEP_SUMMARY: summary,
          BUN_INSTALL_CACHE_DIR: join(dir, `cache-${name}`),
          BUN_INSTALL_ISOLATED_CACHE: '1',
          BUN_INSTALL_LOCK_FILE: lock,
          BUN_INSTALL_LOCK_WAIT_SEC: '10',
          BUN_INSTALL_BUDGET_SEC: '5',
          STUB_CALLS: join(dir, `calls-${name}.log`),
          STUB_COUNT: join(dir, `count-${name}`),
          STUB_EVENTS: events,
          STUB_PLAN: 'slow',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ])
      return { name, code, out: stdout + stderr }
    }))

    expect(results.map((r) => r.code)).toEqual([0, 0])
    expect(readFileSync(events, 'utf8').trim().split('\n').map((l) => l.split(' ')[0])).toEqual(['start', 'end', 'start', 'end'])
    for (const r of results) {
      expect(readFileSync(join(dir, `calls-${r.name}.log`), 'utf8').trim()).toBe('bun install --frozen-lockfile')
      expect(r.out).toContain('per-job, never restored')
    }
    expect(() => lstatSync(lock)).toThrow()
  }, 15_000)

  test('concurrent stale reclaimers cannot delete a newly acquired live lock', async () => {
    const lock = join(dir, 'host-bun-install.lock')
    const events = join(dir, 'events.log')
    const staleOwner = '99999999:stale-holder'
    symlinkSync(staleOwner, lock)

    // Both real script processes validate the same stale owner. The wrappers then
    // hold the second reclaimer until the first has acquired its replacement lock.
    writeFileSync(join(dir, 'readlink'), `#!/usr/bin/env bash
result="$(/usr/bin/readlink "$@")"
if [ -n "\${RACE_DIR:-}" ] && [ "$result" = "$STALE_OWNER" ]; then
  count="\$RACE_DIR/readlink-$RUNNER_NAME"
  n=$(( $(cat "$count" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$count"
  if [ "$n" -eq 2 ]; then
    : > "\$RACE_DIR/validated-$RUNNER_NAME"
    other=a; [ "$RUNNER_NAME" = a ] && other=b
    waited=0
    while [ ! -f "\$RACE_DIR/validated-$other" ]; do
      [ "$waited" -lt 1000 ] || exit 1
      sleep 0.01
      waited=$((waited + 1))
    done
  fi
fi
printf '%s\n' "$result"
`)
    writeFileSync(join(dir, 'rm'), `#!/usr/bin/env bash
if [ -n "\${RACE_DIR:-}" ] && [ "\${1:-}" = -f ] && [ "\${2:-}" = "$BUN_INSTALL_LOCK_FILE" ]; then
  if [ "$RUNNER_NAME" = b ]; then
    current="$(/usr/bin/readlink "$BUN_INSTALL_LOCK_FILE" 2>/dev/null || true)"
    case "$current" in *:b) exec /bin/rm "$@" ;; esac
    waited=0
    while [ ! -L "$BUN_INSTALL_LOCK_FILE" ] || [ "$(/usr/bin/readlink "$BUN_INSTALL_LOCK_FILE" 2>/dev/null)" = "$STALE_OWNER" ]; do
      [ "$waited" -lt 1000 ] || exit 1
      sleep 0.01
      waited=$((waited + 1))
    done
    /bin/rm "$@"
    : > "\$RACE_DIR/deleted-live-b"
    exit
  fi
  /bin/rm "$@"
  : > "\$RACE_DIR/removed-a"
  exit
fi
exec /bin/rm "$@"
`)
    chmodSync(join(dir, 'readlink'), 0o755)
    chmodSync(join(dir, 'rm'), 0o755)

    const results = await Promise.all(['a', 'b'].map(async (name) => {
      const p = Bun.spawn(['bash', SCRIPT], {
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          HOME: dir,
          RUNNER_TEMP: dir,
          RUNNER_NAME: name,
          RACE_DIR: dir,
          STALE_OWNER: staleOwner,
          GITHUB_STEP_SUMMARY: summary,
          BUN_INSTALL_CACHE_DIR: join(dir, `cache-${name}`),
          BUN_INSTALL_ISOLATED_CACHE: '1',
          BUN_INSTALL_LOCK_FILE: lock,
          BUN_INSTALL_LOCK_WAIT_SEC: '10',
          BUN_INSTALL_BUDGET_SEC: '5',
          STUB_CALLS: join(dir, `calls-${name}.log`),
          STUB_COUNT: join(dir, `count-${name}`),
          STUB_EVENTS: events,
          STUB_PLAN: 'slow',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ])
      return { name, code, out: stdout + stderr }
    }))

    expect(results.map((r) => r.code)).toEqual([0, 0])
    expect(existsSync(join(dir, 'deleted-live-b'))).toBe(false)
    expect(readFileSync(events, 'utf8').trim().split('\n').map((l) => l.split(' ')[0])).toEqual(['start', 'end', 'start', 'end'])
    expect(() => lstatSync(lock)).toThrow()
  }, 15_000)

  test('a dead owner is reclaimed and the replacement lock is cleaned up', () => {
    const lock = join(dir, 'host-bun-install.lock')
    symlinkSync('99999999:stale-holder', lock)
    const r = run('ok', { BUN_INSTALL_LOCK_FILE: lock, BUN_INSTALL_LOCK_WAIT_SEC: '1' })
    expect(r.code).toBe(0)
    expect(r.calls.trim()).toBe('bun install --frozen-lockfile')
    expect(r.out).toContain('removed stale exclusive install lock held by dead pid 99999999')
    expect(() => lstatSync(lock)).toThrow()
  })

  test('a failed install releases a lock it owns', () => {
    const lock = join(dir, 'host-bun-install.lock')
    const r = run('weird', { BUN_INSTALL_LOCK_FILE: lock })
    expect(r.code).toBe(1)
    expect(() => lstatSync(lock)).toThrow()
  })

  test('a live lock owner ends in a named failure before bun runs, within the wait budget', () => {
    const lock = join(dir, 'host-bun-install.lock')
    symlinkSync(`${process.pid}:test-holder`, lock)
    const r = run('ok', { BUN_INSTALL_LOCK_FILE: lock, BUN_INSTALL_LOCK_WAIT_SEC: '1' })
    expect(r.code).toBe(1)
    expect(r.calls).toBe('')
    expect(r.seconds).toBeLessThan(10)
    expect(annotation(r.out, 'error').title).toContain('exclusive install lock was not available within 1s')
  }, 15_000)
})

// The Mac has no GNU `timeout`, and Windows' is another program: the same budget
// has to be enforced without it (#3312). The stubs below make `timeout` and
// `gtimeout` fail the probe, exactly as an absent or incompatible one does.
describe('bun-install-bounded.sh without a usable GNU timeout (macOS, Windows)', () => {
  beforeEach(() => {
    for (const name of ['timeout', 'gtimeout']) {
      writeFileSync(join(dir, name), '#!/usr/bin/env bash\necho "not GNU timeout" >&2\nexit 125\n')
      chmodSync(join(dir, name), 0o755)
    }
  })

  test('a stalled attempt is still bounded and retried', () => {
    const r = run('hang ok')
    expect(r.code).toBe(0)
    expect(r.seconds).toBeLessThan(20)
    expect(attempts(r.calls)).toBe(2)
    expect(r.out).toContain('via the built-in watchdog')
    expect(annotation(r.out, 'warning').message).toContain('STALLED — no completion within 2s')
  })

  test('a fourth attempt resumes the isolated cache after three stalls', () => {
    const r = run('hang hang hang ok', { BUN_INSTALL_MAX_ATTEMPTS: '4', BUN_INSTALL_ISOLATED_CACHE: '1' })
    expectFourthAttemptSuccess(r)
    expect(r.out).toContain('via the built-in watchdog')
  }, 20_000)

  test('every attempt stalling ends in a named failure, and does not wait for a child of bun that outlives it', () => {
    const r = run('hangchild', { BUN_INSTALL_MAX_ATTEMPTS: '2' })
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(2)
    // Two 2 s budgets plus grace; an orphaned `sleep 60` holding the pipe open would take a minute each.
    expect(r.seconds).toBeLessThan(30)
    expect(annotation(r.out, 'error').title).toContain('did not complete in 2 attempts of 2s')
  })

  test('a healthy install and a real failure behave exactly as with timeout', () => {
    expect(run('ok').code).toBe(0)
    reset()
    const r = run('frozen ok')
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(1)
  })

  test('the macOS watchdog samples the install tree before terminating a diagnostic stall', () => {
    const r = run('hangchild', {
      BUN_INSTALL_MAX_ATTEMPTS: '1',
      BUN_INSTALL_BUDGET_SEC: '1',
      BUN_INSTALL_DIAGNOSTIC_ATTEMPT: '1',
    })
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(2)
    expect(r.out).toContain('diagnostic install process tree')
    expect(r.out).toContain('Call graph: stub sample for pid')
    expect(r.seconds).toBeLessThan(20)
  }, 20_000)
})

describe('bun-install-bounded.sh flags', () => {
  test('--ignore-scripts is added only when asked for, and nothing else ever is', () => {
    expect(run('ok', { BUN_INSTALL_IGNORE_SCRIPTS: '1' }).calls.trim()).toBe('bun install --frozen-lockfile --ignore-scripts')
    reset()
    expect(run('ok', { BUN_INSTALL_IGNORE_SCRIPTS: '0' }).calls.trim()).toBe('bun install --frozen-lockfile')
    reset()
    // No other variation is available: a caller cannot pass --no-verify, --force or a changed lockfile.
    expect(run('ok', { BUN_INSTALL_IGNORE_SCRIPTS: '--no-verify' }).calls.trim()).toBe('bun install --frozen-lockfile')
  })
})

describe('bun-install-bounded.sh same-cache diagnostic attempt', () => {
  const diagnostic = {
    BUN_INSTALL_MAX_ATTEMPTS: '2',
    BUN_INSTALL_BUDGET_SEC: '1',
    BUN_INSTALL_DIAGNOSTIC_ATTEMPT: '1',
  }

  test('one verbose attempt follows the final normal stall and records cache and live-process evidence before failing honestly', () => {
    const r = run('hang hang hangsecret', diagnostic)
    expect(r.code).toBe(1)
    expect(r.calls.trim().split('\n')).toEqual([
      'bun install --frozen-lockfile',
      'bun install --frozen-lockfile',
      'bun install --frozen-lockfile --verbose',
    ])
    expect(r.out).toContain('diagnostic cache before (2 entries, sorted)')
    expect(r.out).toContain('diagnostic cache after (3 entries, sorted)')
    expect(r.out).toContain('diagnostic cache entries that landed (1)')
    expect(r.out).toContain('pkg-3@1.0.0@@@1')
    expect(r.out).toContain('diagnostic install process tree')
    expect(r.out).toContain('Call graph: stub sample for pid')
    expect(r.out).toContain('via the built-in watchdog')
    expect(r.out).not.toContain('supersecret')
    expect(r.out).toContain('[REDACTED]')
    const err = annotation(r.out, 'error')
    expect(err.title).toContain('did not complete after 2 normal attempts and 1 diagnostic attempt')
    expect(err.message).toContain('diagnostic attempt: STALLED')
    expect(err.message).not.toContain('could not finish downloading')
  }, 20_000)

  test('a diagnostic attempt that completes is a warned success and still captures before/after cache names', () => {
    const r = run('hang hang ok', diagnostic)
    expect(r.code).toBe(0)
    expect(r.calls.trim().split('\n')[2]).toBe('bun install --frozen-lockfile --verbose')
    expect(r.out).toContain('diagnostic cache before (2 entries, sorted)')
    expect(r.out).toContain('diagnostic cache after (2 entries, sorted)')
    expect(r.out).toContain('diagnostic cache entries that landed (0)')
    expect(annotation(r.out, 'warning').title).toContain('passed only after 2 failed attempt(s)')
    expect(existsSync(join(dir, 'samples.log'))).toBe(false)
  }, 20_000)

  test('a final non-stall failure does not get a diagnostic retry', () => {
    const r = run('hang weird', diagnostic)
    expect(r.code).toBe(1)
    expect(attempts(r.calls)).toBe(2)
    expect(r.calls).not.toContain('--verbose')
    expect(existsSync(join(dir, 'samples.log'))).toBe(false)
  }, 20_000)
})

// A self-hosted runner's HOME survives the job. bun does not re-check a cached
// package against the lockfile, so a cache that outlives the job would let one
// job's packages be installed unverified by the next (#3312).
describe('bun-install-bounded.sh on a runner that keeps state between jobs', () => {
  const iso = { BUN_INSTALL_ISOLATED_CACHE: '1' }

  test('a cache under RUNNER_TEMP installs, and the log says it was never restored', () => {
    const r = run('ok', iso)
    expect(r.code).toBe(0)
    expect(r.out).toContain('per-job, never restored')
  })

  test.each([
    ['unset (bun would use ~/.bun/install/cache)', ''],
    ['the home cache', '/Users/runner/.bun/install/cache'],
    ['a sibling of RUNNER_TEMP that merely shares its prefix', '__SIBLING__'],
    ['a ".." escape out of RUNNER_TEMP', '__ESCAPE__'],
    ['RUNNER_TEMP itself', '__SELF__'],
  ])('%s is refused before bun runs', (_label, value) => {
    const v = value === '__SIBLING__' ? `${dir}-other/cache` : value === '__ESCAPE__' ? `${dir}/x/../../elsewhere` : value === '__SELF__' ? dir : value
    const r = run('ok', { ...iso, BUN_INSTALL_CACHE_DIR: v })
    expect(r.code).toBe(1)
    expect(r.calls).toBe('')
    expect(annotation(r.out, 'error').title).toContain('refusing to install into a cache that survives the job')
  })

  test('without the flag, hosted runners are unaffected', () => {
    expect(run('ok', { BUN_INSTALL_CACHE_DIR: '/Users/runner/.bun/install/cache' }).code).toBe(0)
  })
})
