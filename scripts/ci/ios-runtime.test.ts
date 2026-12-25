// @suite: repo
/**
 * scripts/ci/ios-runtime.sh, run for real through bash with a fake `xcrun` first on PATH
 * (no simulator is touched, so this runs on Linux): a host without the pinned runtime
 * fails loudly and never falls back; a device on another runtime is rejected.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = resolve(import.meta.dir, 'ios-runtime.sh')
const PIN = readFileSync(resolve(import.meta.dir, 'ios-runtime.pin'), 'utf8')
const VERSION = /^IOS_RUNTIME_VERSION=(.+)$/m.exec(PIN)![1]
const BUILD = /^IOS_RUNTIME_BUILD=(.+)$/m.exec(PIN)![1]
const rid = (v: string) => `com.apple.CoreSimulator.SimRuntime.iOS-${v.replace('.', '-')}`

interface Runtime { version: string; build: string; isAvailable?: boolean }

let tmp: string

function setup(runtimes: Runtime[], devices: Record<string, string[]> = {}): void {
  writeFileSync(
    join(tmp, 'runtimes.json'),
    JSON.stringify({
      runtimes: runtimes.map((r) => ({
        identifier: rid(r.version), version: r.version, buildversion: r.build, platform: 'iOS', isAvailable: r.isAvailable ?? true,
      })),
    }),
  )
  writeFileSync(
    join(tmp, 'devices.json'),
    JSON.stringify({ devices: Object.fromEntries(Object.entries(devices).map(([v, udids]) => [rid(v), udids.map((udid) => ({ udid }))])) }),
  )
  writeFileSync(
    join(tmp, 'devicetypes.json'),
    JSON.stringify({ devicetypes: [{ identifier: 'T-Future', name: 'iPhone Future' }, { identifier: 'T-17', name: 'iPhone 17' }] }),
  )
}

beforeEach(() => {
  tmp = tmpDir('ios-runtime-')
  const fake = join(tmp, 'xcrun')
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
set -eu
[ "$1" = simctl ] || exit 2
case "$2 \${3:-}" in
  "list runtimes") cat "$FAKE_DIR/runtimes.json" ;;
  "list devices") cat "$FAKE_DIR/devices.json" ;;
  "list devicetypes") cat "$FAKE_DIR/devicetypes.json" ;;
  "create "*)
    echo "$*" >> "$FAKE_DIR/creates.log"
    [ "$4" != T-Future ] || { echo "Incompatible device" >&2; exit 1; }
    echo "NEW-UDID" ;;
  *) exit 2 ;;
esac
`,
  )
  chmodSync(fake, 0o755)
})

function run(...args: string[]): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(['bash', SCRIPT, ...args], {
    env: { PATH: `${tmp}:${process.env.PATH}`, FAKE_DIR: tmp, RUNNER_NAME: 'mac-ios-test-1', RUNNER_TEMP: tmp, HOME: tmp },
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

const pinned: Runtime = { version: VERSION, build: BUILD }
const other: Runtime = { version: '26.5', build: '23F77' }

describe('ios-runtime.sh', () => {
  test('create fails loudly, naming the runner and the runtime, when the host lacks the pinned runtime', () => {
    setup([other])
    const r = run('create', 'sim', 'iPhone 17 Pro')
    expect(r.code).toBe(1)
    expect(r.err).toContain("runner 'mac-ios-test-1'")
    expect(r.err).toContain(`iOS ${VERSION} (build ${BUILD})`)
    expect(r.err).toContain('never falls back')
    expect(existsSync(join(tmp, 'creates.log'))).toBe(false)
  })

  test('the right version with another build is not the pinned runtime', () => {
    setup([{ version: VERSION, build: 'OTHERBUILD' }])
    expect(run('runtime-id').code).toBe(1)
  })

  test('an unavailable pinned runtime is not usable', () => {
    setup([{ ...pinned, isAvailable: false }])
    expect(run('runtime-id').code).toBe(1)
  })

  test('with both runtimes installed, create targets the pinned one, not the newest', () => {
    setup([pinned, { version: '28.0', build: '25A1' }, other])
    const r = run('create', 'sim', 'iPhone 17 Pro')
    expect(r.code).toBe(0)
    expect(r.out.trim()).toBe('NEW-UDID')
    expect(readFileSync(join(tmp, 'creates.log'), 'utf8').trim()).toBe(`simctl create sim iPhone 17 Pro ${rid(VERSION)}`)
  })

  test('create without a device type skips types simctl refuses', () => {
    setup([pinned])
    const r = run('create', 'sim')
    expect(r.code).toBe(0)
    expect(r.out.trim()).toBe('NEW-UDID')
    expect(readFileSync(join(tmp, 'creates.log'), 'utf8')).toContain(`simctl create sim T-17 ${rid(VERSION)}`)
  })

  test('assert-device prints the runtime used and passes on the pin', () => {
    setup([pinned, other], { [VERSION]: ['AAAA'] })
    const r = run('assert-device', 'aaaa')
    expect(r.code).toBe(0)
    expect(r.out).toContain(`runs iOS ${VERSION} (build ${BUILD}`)
  })

  test('assert-device fails on a device that is on another runtime', () => {
    setup([pinned, other], { '26.5': ['BBBB'] })
    const r = run('assert-device', 'BBBB')
    expect(r.code).toBe(1)
    expect(r.err).toContain('runs iOS 26.5')
    expect(r.err).toContain("runner 'mac-ios-test-1'")
  })

  test('assert-device fails on an unknown device', () => {
    setup([pinned], { [VERSION]: ['AAAA'] })
    expect(run('assert-device', 'ZZZZ').code).toBe(1)
  })
})
