import { describe, it, expect, afterEach, vi, afterAll } from 'vitest'
import { rmSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'
import { resolveFleetHome } from '../../orchestrator/src/paths.js'

afterAll(cleanupTmpDirs)

/**
 * J1 fix: this box runs both this test suite and a real fleet, and
 * `orchestrator/src/paths.ts` resolves every fleet state path — including
 * the halt file — through a single `FLEET_HOME` override so the suite can
 * never write to the real `$HOME`'s fleet state. This file asserts that the
 * override actually reaches every exported path, not just the ones a human
 * remembered to check by hand.
 *
 * These tests set `process.env['FLEET_HOME']` themselves and re-import via
 * `vi.resetModules()` + dynamic `import()` — the whole suite already runs
 * with `FLEET_HOME` pinned to one temp dir by `vitest.orchestrator.config.ts`
 * (`test.env`), so proving the override actually moves things requires
 * pointing it at a SECOND, different temp dir here and re-evaluating the
 * module fresh.
 */
// `resolveFleetHome` compares only what it is handed, so the account home here is a
// stand-in: it is "the real home" because it is passed as `realHome`.
const ACCOUNT_HOME = '/srv/accounts/fleet'
const HOMES = { home: ACCOUNT_HOME, realHome: ACCOUNT_HOME }

describe('FLEET_HOME — single resolution point for fleet state paths', () => {
  const originalFleetHome = process.env['FLEET_HOME']
  let tempHome: string | undefined

  afterEach(() => {
    if (originalFleetHome === undefined) delete process.env['FLEET_HOME']
    else process.env['FLEET_HOME'] = originalFleetHome
    vi.resetModules()
    if (tempHome !== undefined) {
      try { rmSync(tempHome, { recursive: true, force: true }) } catch { /* already gone */ }
      tempHome = undefined
    }
  })

  it('every fleet-state path exported by paths.ts resolves under FLEET_HOME when it is set', async () => {
    tempHome = tmpDir('llamenos-fleet-paths-test-')
    process.env['FLEET_HOME'] = tempHome
    vi.resetModules()
    const paths = await import('../../orchestrator/src/paths.js')

    // Iterate the module's own exports rather than listing constants by
    // hand: a state path added to paths.ts later is covered automatically,
    // which is the actual gap this test exists to close — an override that
    // some paths honour and others don't is worse than no override, because
    // it LOOKS isolated while leaking.
    const stringExports = Object.entries(paths).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    )
    expect(stringExports.length).toBeGreaterThan(0)

    // DISPATCH_SKILL_DIR / DISPATCH_SCRIPT are a real, pinned dependency
    // location outside this repo's own runtime state (see the comment on
    // DISPATCH_SKILL_DIR in paths.ts) — they are deliberately NOT fleet
    // state and must NOT move with FLEET_HOME, so they are excluded here by
    // name rather than silently passing (or silently failing) the loop.
    const notFleetState = new Set(['DISPATCH_SKILL_DIR', 'DISPATCH_SCRIPT'])
    const fleetStatePaths = stringExports.filter(([name]) => !notFleetState.has(name))
    expect(fleetStatePaths.length).toBeGreaterThan(0)

    for (const [name, value] of fleetStatePaths) {
      expect(value.startsWith(tempHome), `${name} = ${JSON.stringify(value)} did not resolve under FLEET_HOME (${tempHome})`).toBe(true)
    }
  })

  it('LANE_MODES_FILE (config.ts) also resolves under FLEET_HOME, via FLEET_DIR', async () => {
    tempHome = tmpDir('llamenos-fleet-paths-test-')
    process.env['FLEET_HOME'] = tempHome
    vi.resetModules()
    const { LANE_MODES_FILE } = await import('../../orchestrator/src/config.js')
    expect(LANE_MODES_FILE.startsWith(tempHome)).toBe(true)
  })

  // #4162: outside a test process an unset FLEET_HOME is the real home (production
  // behaviour, unchanged). Inside one it must never be: `resumed-at`, the halt file
  // and the ledger there are the live fleet's.
  it('outside a test process, an unset FLEET_HOME falls back to the real home directory', () => {
    expect(resolveFleetHome({}, HOMES, () => { throw new Error('no scratch dir expected') })).toBe(ACCOUNT_HOME)
    expect(resolveFleetHome({ FLEET_HOME: '/srv/f' }, HOMES, () => '/unused')).toBe('/srv/f')
  })

  it.each([
    ['vitest', { VITEST: 'true' }],
    ['bun test', { NODE_ENV: 'test' }],
  ])('a %s process with no FLEET_HOME gets a scratch directory, never the real home', (_runner, env) => {
    const home = HOMES.home
    const resolved = resolveFleetHome(env, HOMES, (prefix) => `/tmp/${prefix}x`)
    expect(resolved).toBe('/tmp/llamenos-fleet-unset-home-x')
    expect(resolved).not.toBe(home)
  })

  it.each([
    ['vitest', { VITEST: 'true' }],
    ['bun test', { NODE_ENV: 'test' }],
  ])('a %s process whose FLEET_HOME is the real home directory is refused', (_runner, env) => {
    expect(() => resolveFleetHome({ ...env, FLEET_HOME: `${ACCOUNT_HOME}/` }, HOMES, () => '/tmp/x'))
      .toThrow(/real home directory/)
  })

  // The runtime-sync suite runs the wrapper with HOME and FLEET_HOME both set to one
  // throwaway directory; that is isolation, not a leak, and must not trip the guard.
  it('a test process whose HOME was moved to a throwaway FLEET_HOME is accepted', () => {
    expect(resolveFleetHome({ VITEST: 'true', FLEET_HOME: '/tmp/state' }, { home: '/tmp/state', realHome: ACCOUNT_HOME }, () => '/tmp/x'))
      .toBe('/tmp/state')
  })

  it('this very test process (any runner) never resolves FLEET_DIR or HALT_FILE under the real home directory', async () => {
    delete process.env['FLEET_HOME']
    vi.resetModules()
    const { FLEET_DIR, HALT_FILE } = await import('../../orchestrator/src/paths.js')
    const real = join(homedir(), '.llamenos-fleet')
    expect(FLEET_DIR).not.toBe(real)
    expect(FLEET_DIR.startsWith(homedir() + '/')).toBe(false)
    expect(HALT_FILE).not.toBe(join(homedir(), '.llamenos-fleet-disabled'))
    expect(FLEET_DIR.startsWith(HALT_FILE.replace(/\.llamenos-fleet-disabled$/, ''))).toBe(true)
  })

  it('importing paths.ts with FLEET_HOME pointed at the real home throws in a test process', async () => {
    process.env['FLEET_HOME'] = homedir()
    vi.resetModules()
    await expect(import('../../orchestrator/src/paths.js')).rejects.toThrow(/real home directory/)
  })

  // MUTATION GUARD: a version of fleetHome() that only some exports called
  // (e.g. FLEET_DIR derived from it but HALT_FILE hardcoded to homedir()
  // directly, as it was before this fix) would still pass a test that only
  // checked FLEET_DIR. This asserts the specific path the incident in J1
  // was about.
  it('HALT_FILE specifically — the path a leftover write would silently stop a live fleet through — resolves under FLEET_HOME', async () => {
    tempHome = tmpDir('llamenos-fleet-paths-test-')
    process.env['FLEET_HOME'] = tempHome
    vi.resetModules()
    const { HALT_FILE } = await import('../../orchestrator/src/paths.js')
    expect(HALT_FILE.startsWith(tempHome)).toBe(true)
    expect(HALT_FILE).not.toBe(join(homedir(), '.llamenos-fleet-disabled'))
  })

  // Non-self-referential: this asserts the literal suffix
  // `/.llamenos-fleet/env`, not "whatever fleetHome() + something computes
  // to" — a regression back to `join(fleetHome(), 'env')` (FLEET_ENV_FILE's
  // state before this fix) resolves to `<tempHome>/env`, which does NOT end
  // with `/.llamenos-fleet/env`, so that mutation fails this test.
  it('FLEET_ENV_FILE resolves under FLEET_HOME AND ends with the literal /.llamenos-fleet/env suffix the wrapper and systemd units hardcode', async () => {
    tempHome = tmpDir('llamenos-fleet-paths-test-')
    process.env['FLEET_HOME'] = tempHome
    vi.resetModules()
    const { FLEET_ENV_FILE } = await import('../../orchestrator/src/paths.js')
    expect(FLEET_ENV_FILE.startsWith(tempHome)).toBe(true)
    expect(FLEET_ENV_FILE.endsWith('/.llamenos-fleet/env')).toBe(true)
  })

  // The wrapper (`orchestrator/bin/llamenos-fleet`) and both systemd units
  // hardcode `.llamenos-fleet/env` as a literal string — they cannot import
  // FLEET_DIR (one is bash, the other is a unit file), so the only way to
  // keep them in sync with FLEET_DIR's basename is to assert the literal
  // here. If FLEET_DIR's basename ever changes without updating these three
  // files, this is the test that catches it.
  it('FLEET_DIR basename + "/env" matches the literal path hardcoded in the wrapper and both systemd units', async () => {
    vi.resetModules()
    const { FLEET_DIR } = await import('../../orchestrator/src/paths.js')
    const expectedSuffix = `${FLEET_DIR.split('/').pop()}/env`
    expect(expectedSuffix).toBe('.llamenos-fleet/env')

    const wrapperPath = join(import.meta.dirname, '..', '..', 'orchestrator', 'bin', 'llamenos-fleet')
    const wrapperContent = readFileSync(wrapperPath, 'utf8')
    expect(wrapperContent).toContain(`$HOME/${expectedSuffix}`)

    for (const unit of ['llamenos-fleet-tick.service', 'llamenos-fleet-digest.service']) {
      const unitPath = join(import.meta.dirname, '..', '..', 'orchestrator', 'systemd', unit)
      const unitContent = readFileSync(unitPath, 'utf8')
      expect(unitContent).toContain(`%h/${expectedSuffix}`)
    }
  })
})
