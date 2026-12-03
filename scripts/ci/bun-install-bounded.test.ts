// @suite: repo
// scripts/ci/bun-install-bounded.sh (#3307) against a stub bun.
//
// The stub prints the exact lines bun 1.3.5 printed for each failure, captured
// by running the real thing against an unreachable proxy, a wrong lockfile hash
// and a package.json the lockfile does not match. The real `timeout` is used, so
// every stall below is a genuine wall-clock budget expiring.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, 'bun-install-bounded.sh')

// STUB_PLAN is a space-separated list, one outcome per attempt, consumed in order.
// The last outcome repeats if there are more attempts than outcomes.
//   ok | hang | refused | integrity:<pkg> | frozen | weird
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
  hang) mkdir -p "$BUN_INSTALL_CACHE_DIR/pkg-$n@1.0.0@@@1"; echo "Resolving dependencies"; exec sleep 60 ;;
  refused) echo "error: ConnectionRefused downloading tarball is-odd@3.0.1"; exit 1 ;;
  integrity:*) echo "error: Integrity check failed for tarball: \${mode#integrity:}"; echo "error: IntegrityCheckFailed extracting tarball from \${mode#integrity:}"; exit 1 ;;
  frozen) echo "Resolving dependencies"; echo "Resolved, downloaded and extracted [20]"; echo "error: lockfile had changes, but lockfile is frozen"; echo "note: try re-running without --frozen-lockfile and commit the updated lockfile"; exit 1 ;;
  weird) echo "error: something bun has never said before"; exit 1 ;;
esac
`

let dir: string
let summary: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bun-bounded-test-'))
  summary = join(dir, 'summary.md')
  writeFileSync(join(dir, 'bun'), STUB_BUN)
  chmodSync(join(dir, 'bun'), 0o755)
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
const attempts = (calls: string) => calls.split('\n').filter((l) => l.startsWith('bun ')).length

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
