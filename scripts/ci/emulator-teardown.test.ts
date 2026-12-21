// @suite: repo
// scripts/ci/emulator-teardown.sh and its wiring into ci.yml's android-e2e job (#3875).
//
// The hang it bounds: android-emulator-runner sends `adb emu kill` and then waits for every process
// holding the emulator's stdout, so a qemu that ignores the kill holds the step until the job limit.
// The fakes below are real processes named like the emulator's, inheriting a real pipe, so "the step
// ends" is the same event it is on the runner: the last holder of the pipe is gone. Every fake carries
// a RUNNER_TRACKING_ID made up here, which is all the script will kill.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..', '..')
const SCRIPT = join(import.meta.dir, 'emulator-teardown.sh')

const trackingIds: string[] = []
/** The fakes spawned from here, one of which deliberately carries no id for the sweep to find. */
const fakes: ChildProcess[] = []

/** Everything a test started, grandchildren included: the processes carrying an id it made up. */
function sweep(id: string): void {
  for (const pid of readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    try {
      if (readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`RUNNER_TRACKING_ID=${id}`)) process.kill(Number(pid), 'SIGKILL')
    } catch {
      // another user's process, or one that just exited
    }
  }
}

function newTrackingId(): string {
  const id = `test_${randomUUID()}`
  trackingIds.push(id)
  return id
}

afterEach(() => {
  for (const child of fakes.splice(0)) child.kill('SIGKILL')
  // The watchdog carries the job's id too, so the sweep takes it with the fakes.
  for (const id of trackingIds.splice(0)) sweep(id)
})

interface Job {
  dir: string
  env: Record<string, string>
  run: (...args: string[]) => { status: number | null; out: string }
}

function job(extraEnv: Record<string, string> = {}): Job {
  const dir = tmpDir('emu-teardown-')
  const env = { PATH: process.env.PATH ?? '', EMULATOR_TEARDOWN_DIR: dir, RUNNER_TRACKING_ID: newTrackingId(), ...extraEnv }
  return {
    dir,
    env,
    run: (...args) => {
      const r = spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8' })
      return { status: r.status, out: `${r.stdout}${r.stderr}` }
    },
  }
}

const watch = (j: Job): void => expect(j.run('watch').status).toBe(0)

/** A process with this argv[0] that ignores SIGTERM and lives until it is killed. */
function fake(name: string, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], {
    argv0: `/sdk/emulator/${name}`,
    env,
    stdio: 'ignore',
  })
  fakes.push(child)
  return child
}

const alive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('the watchdog', () => {
  test('a qemu that ignores the kill cannot hold the step past the deadline, and the hang is a warning', async () => {
    const j = job()
    watch(j)
    // The action's shape: a shell that backgrounds the emulator on its own stdout and exits.
    const step = spawn(
      'bash',
      [
        '-c',
        `bash "$1" deadline 2
         for name in qemu-system-x86_64-headless crashpad_handler netsimd; do
           (trap '' TERM; exec -a "/sdk/emulator/$name" "$2" -e 'setInterval(()=>{},1000)') &
         done`,
        'step',
        SCRIPT,
        process.execPath,
      ],
      { env: j.env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const status = await new Promise((resolve) => step.on('close', resolve))
    expect(status).toBe(0)

    await sleep(500) // the warning is written right after the kill that closed the pipe
    const report = j.run('report')
    expect(report.status).toBe(0)
    expect(report.out).toContain('::warning title=INFRASTRUCTURE: emulator teardown hung::')
    for (const name of ['qemu-system-x86_64-headless', 'crashpad_handler', 'netsimd']) expect(report.out).toContain(`${name}(`)
    expect(report.out).not.toContain('not running')
  }, 20_000)

  test("kills only this job's emulator processes", async () => {
    const j = job()
    watch(j)
    const mine = fake('qemu-system-x86_64-headless', j.env)
    const otherJobs = fake('qemu-system-x86_64-headless', { ...j.env, RUNNER_TRACKING_ID: newTrackingId() })
    const untracked = fake('qemu-system-x86_64-headless', { PATH: j.env.PATH ?? '' })
    const notAnEmulator = fake('java', j.env)
    const gone = new Promise((resolve) => mine.on('exit', (_code, signal) => resolve(signal)))
    j.run('deadline', '1')
    expect(await gone).toBe('SIGKILL')
    await sleep(500)
    expect([otherJobs, untracked, notAnEmulator].map(alive)).toEqual([true, true, true])
  }, 20_000)

  test('leaves the emulator alone before the deadline, and while the tests run', async () => {
    const j = job()
    watch(j)
    const qemu = fake('qemu-system-x86_64-headless', j.env)
    j.run('deadline', '600') // booting
    await sleep(2500)
    expect(alive(qemu)).toBe(true)
    j.run('deadline', '2')
    j.run('disarm') // the script started
    await sleep(4000)
    expect(alive(qemu)).toBe(true)
    expect(j.run('report').out).not.toContain('::warning')
  }, 20_000)

  test('a teardown that finishes in time says nothing', async () => {
    const j = job()
    watch(j)
    j.run('deadline', '1')
    await sleep(3000)
    expect(j.run('report')).toEqual({ status: 0, out: '' })
  }, 20_000)

  test('never fails the job, and says so when the bound was lost', async () => {
    const j = job()
    expect(j.run('report')).toEqual({ status: 0, out: '' }) // never started: no emulator ran either

    watch(j)
    process.kill(Number(readFileSync(join(j.dir, 'watchdog.pid'), 'utf8')), 'SIGKILL')
    await sleep(500)
    const report = j.run('report')
    expect(report.status).toBe(0)
    expect(report.out).toContain('was not running')

    const unmarked = spawnSync('bash', [SCRIPT, 'watch'], { env: { PATH: j.env.PATH ?? '', EMULATOR_TEARDOWN_DIR: j.dir }, encoding: 'utf8' })
    expect(unmarked.status).toBe(0)
    expect(unmarked.stdout).toContain('::warning title=Emulator teardown unbounded::')
  })

  // #3910 item 1: the watchdog reads an expired deadline and then deletes the file. The next
  // step's pre-launch script can write a FRESH deadline in that window; the delete must not
  // remove it. The lock holder freezes the watchdog inside its read-and-delete, so the fresh
  // deadline is written exactly in the window — against the unlocked script the watchdog
  // processes the expired deadline during the sleep below and kills the emulator.
  test('a fresh deadline written while the watchdog processes an expired one survives', async () => {
    const j = job()
    watch(j)
    const qemu = fake('qemu-system-x86_64-headless', j.env)

    // Hold the script's lock the way a writer would: fd 9, exclusive, then sleep holding it.
    const holder = spawn('bash', ['-c', 'exec 9>"$1"; flock 9; echo held; exec sleep 30', 'holder', join(j.dir, 'lock')], {
      env: j.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the lock holder never acquired the lock')), 5000)
      holder.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('held')) {
          clearTimeout(timer)
          resolve()
        }
      })
      holder.on('error', reject)
    })

    // An expired deadline, then — while the watchdog is blocked on the lock — the fresh one
    // the next step's pre-launch script writes. Both writes go straight to the file because
    // the test holds the lock the script's own writer would take.
    writeFileSync(join(j.dir, 'deadline'), `${Math.floor(Date.now() / 1000) - 1}\n`)
    await sleep(1500) // the watchdog's next tick is now blocked on the lock
    const fresh = Math.floor(Date.now() / 1000) + 600
    writeFileSync(join(j.dir, 'deadline'), `${fresh}\n`)
    holder.kill('SIGKILL') // releases the lock; the watchdog reads the fresh deadline

    await sleep(2500)
    expect(alive(qemu)).toBe(true)
    expect(Number(readFileSync(join(j.dir, 'deadline'), 'utf8'))).toBe(fresh)
    expect(j.run('report').out).not.toContain('::warning')
  }, 20_000)
})

describe('the force-killed quickboot snapshot (#3910)', () => {
  /** An AVD home with one quickboot snapshot and the config a cold boot still needs. */
  function avdWithSnapshot(): { avdHome: string; snapshots: string; config: string } {
    const avdHome = tmpDir('emu-avd-')
    const avd = join(avdHome, 'test.avd')
    const snapshots = join(avd, 'snapshots', 'default_boot')
    mkdirSync(snapshots, { recursive: true })
    writeFileSync(join(snapshots, 'ram.img'), 'half-written')
    const config = join(avd, 'config.ini')
    writeFileSync(config, 'AvdId=test\n')
    return { avdHome, snapshots: join(avd, 'snapshots'), config }
  }

  test('a force-kill is recorded, and invalidate-snapshot discards the snapshot, not the AVD', async () => {
    const { avdHome, snapshots, config } = avdWithSnapshot()
    const j = job({ ANDROID_AVD_HOME: avdHome })
    watch(j)
    const qemu = fake('qemu-system-x86_64-headless', j.env)
    const gone = new Promise((resolve) => qemu.on('exit', (_code, signal) => resolve(signal)))
    j.run('deadline', '1')
    expect(await gone).toBe('SIGKILL')
    await sleep(500)
    expect(existsSync(join(j.dir, 'force-killed'))).toBe(true)

    const r = j.run('invalidate-snapshot')
    expect(r.status).toBe(0)
    expect(r.out).toContain('::warning title=INFRASTRUCTURE: quickboot snapshot invalidated::')
    expect(existsSync(snapshots)).toBe(false)
    expect(existsSync(config)).toBe(true) // the warm AVD survives; only the boot is cold
    expect(existsSync(join(j.dir, 'force-killed'))).toBe(false)

    // A second call has nothing left to do and says nothing.
    expect(j.run('invalidate-snapshot')).toEqual({ status: 0, out: '' })
  }, 20_000)

  test('without a force-kill the snapshot is left alone', async () => {
    const { avdHome, snapshots } = avdWithSnapshot()
    const j = job({ ANDROID_AVD_HOME: avdHome })
    watch(j)
    j.run('deadline', '600')
    await sleep(1500)
    expect(j.run('invalidate-snapshot')).toEqual({ status: 0, out: '' })
    expect(existsSync(snapshots)).toBe(true)
  }, 20_000)

  test('the default AVD home is honoured, and no watchdog means nothing to invalidate', () => {
    const home = tmpDir('emu-home-')
    const snapshots = join(home, '.android', 'avd', 'test.avd', 'snapshots')
    mkdirSync(snapshots, { recursive: true })
    const j = job({ HOME: home })
    // No `watch`: no marker, no deletion, no noise.
    expect(j.run('invalidate-snapshot')).toEqual({ status: 0, out: '' })
    expect(existsSync(snapshots)).toBe(true)

    watch(j)
    writeFileSync(join(j.dir, 'force-killed'), '')
    const r = j.run('invalidate-snapshot')
    expect(r.status).toBe(0)
    expect(r.out).toContain('quickboot snapshot invalidated')
    expect(existsSync(snapshots)).toBe(false)
  })
})

interface Step {
  name?: string
  uses?: string
  run?: string
  if?: string
  with?: Record<string, string | number>
}

const ciYml = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
const workflow = parseYaml(ciYml) as { jobs: Record<string, { steps?: Step[] }> }
const steps = workflow.jobs['android-e2e']?.steps ?? []
const isEmulator = (step: Step): boolean => step.uses?.startsWith('reactivecircus/android-emulator-runner@') ?? false
const testScript = /<<'SCRIPT'\n([\s\S]*?)\nSCRIPT\n/.exec(steps.find((s) => s.name === 'Write emulator test script')?.run ?? '')?.[1] ?? ''

/** What is wrong with one emulator step's bound; empty when it is bounded. */
function unbounded(step: Step, script: string): string[] {
  const problems: string[] = []
  const boot = Number(step.with?.['emulator-boot-timeout'])
  const armed = /emulator-teardown\.sh deadline (\d+)/.exec(String(step.with?.['pre-emulator-launch-script'] ?? ''))
  // Past the action's own boot limit (or a slow boot is killed), and not far past it.
  if (!armed || !(Number(armed[1]) >= boot + 60 && Number(armed[1]) <= boot + 120)) problems.push('boot deadline')
  const run = String(step.with?.['script'] ?? '')
  const ends = run.startsWith('/tmp/run-android-e2e.sh ')
    ? /^trap 'bash scripts\/ci\/emulator-teardown\.sh deadline 60' EXIT$/m.test(script) && /^bash scripts\/ci\/emulator-teardown\.sh disarm$/m.test(script)
    : run.trimEnd().endsWith('bash scripts/ci/emulator-teardown.sh deadline 60')
  if (!ends) problems.push('teardown deadline')
  return problems
}

describe("ci.yml's android-e2e job", () => {
  const emulatorSteps = steps.filter(isEmulator)

  test('starts the watchdog before the first emulator step and reports after the last', () => {
    expect(emulatorSteps.length).toBeGreaterThan(0)
    const watchAt = steps.findIndex((s) => s.run === 'bash scripts/ci/emulator-teardown.sh watch')
    const reportAt = steps.findIndex((s) => s.run === 'bash scripts/ci/emulator-teardown.sh report')
    expect(watchAt).toBeGreaterThanOrEqual(0)
    expect(watchAt).toBeLessThan(steps.findIndex(isEmulator))
    expect(reportAt).toBeGreaterThan(steps.map(isEmulator).lastIndexOf(true))
    expect(steps[watchAt]?.if).toBeUndefined()
    expect(steps[reportAt]?.if).toBe('always()')
  })

  test('bounds the teardown of every emulator step', () => {
    for (const step of emulatorSteps) expect({ step: step.name, problems: unbounded(step, testScript) }).toEqual({ step: step.name, problems: [] })
  })

  // #3910 item 2: the cache-warm steps are the only place a quickboot snapshot is saved, and a
  // force-kill there can corrupt it. The invalidation must sit after the last warm attempt and
  // before the first test run adopts the AVD.
  test('a force-killed snapshot is invalidated after the cache-warm attempts, before the test runs', () => {
    const at = steps.findIndex((s) => s.run === 'bash scripts/ci/emulator-teardown.sh invalidate-snapshot')
    expect(at).toBeGreaterThan(0)
    const lastWarm = steps.map((s) => s.name?.startsWith('Create AVD snapshot') ?? false).lastIndexOf(true)
    const firstTest = steps.findIndex((s) => isEmulator(s) && String(s.with?.script ?? '').startsWith('/tmp/'))
    expect(at).toBeGreaterThan(lastWarm)
    expect(at).toBeLessThan(firstTest)
  })

  test('only the cache-warm steps save a quickboot snapshot; the test runs never do', () => {
    for (const step of emulatorSteps) {
      const warm = step.name?.startsWith('Create AVD snapshot') ?? false
      const noSave = String(step.with?.['emulator-options'] ?? '').includes('-no-snapshot-save')
      expect({ step: step.name, noSave }).toEqual({ step: step.name, noSave: !warm })
    }
  })

  test('catches a step that lost either half of its bound', () => {
    const [first] = emulatorSteps
    const run = emulatorSteps.find((s) => String(s.with?.['script']).startsWith('/tmp/'))
    if (!first || !run) throw new Error('android-e2e has no emulator steps to break')
    expect(unbounded({ ...first, with: { ...first.with, 'pre-emulator-launch-script': '' } }, testScript)).toEqual(['boot deadline'])
    expect(unbounded({ ...first, with: { ...first.with, script: 'echo done' } }, testScript)).toEqual(['teardown deadline'])
    expect(unbounded(run, testScript.replace(/^trap .*$/m, ''))).toEqual(['teardown deadline'])
  })

  // The test script's own text, run with stand-ins for adb, curl and Gradle.
  test.each([0, 1])('the test script exits %i when Gradle does, with the teardown deadline set', (gradle) => {
    const dir = tmpDir('emu-script-')
    mkdirSync(join(dir, 'bin'))
    mkdirSync(join(dir, 'scripts', 'ci'), { recursive: true })
    mkdirSync(join(dir, 'apps', 'android'), { recursive: true })
    for (const [name, body] of [['adb', 'exit 0'], ['curl', 'echo 200']] as const) {
      writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`)
      chmodSync(join(dir, 'bin', name), 0o755)
    }
    writeFileSync(join(dir, 'scripts', 'ci', 'gradle-retry.sh'), `exit ${gradle}\n`)
    copyFileSync(SCRIPT, join(dir, 'scripts', 'ci', 'emulator-teardown.sh'))
    writeFileSync(join(dir, 'run.sh'), testScript.replaceAll('/tmp/', `${dir}/`))
    const state = join(dir, 'teardown')
    const r = spawnSync('sh', ['run.sh', 'features/x.feature', ''], {
      cwd: dir,
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, EMULATOR_TEARDOWN_DIR: state },
      encoding: 'utf8',
    })
    expect(r.status).toBe(gradle)
    const left = Number(readFileSync(join(state, 'deadline'), 'utf8')) - Date.now() / 1000
    expect(left).toBeGreaterThan(50)
    expect(left).toBeLessThanOrEqual(60)
  })
})
