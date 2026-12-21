import { describe, it, expect, beforeAll } from 'vitest'
import { checkScope } from '../../orchestrator/src/scope.js'
import { loadLaneScopes, type LaneScope } from '../../orchestrator/src/fragments.js'
import { GRANT_EXCLUDED_PATHS, NEVER_WRITE_PATHS, supplyChainFiles } from '../../orchestrator/src/config.js'
import { trackedFiles } from './codeowners.js'

/**
 * #2642. Shared test harness is worked on by every lane, and the lane map used
 * to name four harness files for backend and call the rest of the `tests/`
 * root desktop's. So every NEW harness file a backend PR needed was a new
 * `scope=fail` -> `review=not-run` stall, silent until the PR already existed:
 * `tests/db-helpers.ts` four times, then `tests/global-setup.ts` — six
 * instances, two in one evening (#2654, #2647). Adding a fifth filename would
 * have fixed instance 6 and guaranteed instance 7.
 *
 * So this test does not list files. It reads the REAL fragments and the REAL
 * tracked tree, and requires that a backend-lane PR may write every shared
 * harness module that exists today — and, by construction, any that is added
 * tomorrow — while still straying on everything that is another lane's
 * to judge. It is the rail an untested lane map did not have.
 *
 * "Shared harness" is a CLASS, not a list: the modules directly under `tests/`
 * that are not themselves suites (`*.spec.ts`, `*.test.ts`), plus the two
 * helper directories every lane's steps import from. Suites, the Tauri IPC
 * mocks (a key boundary, CODEOWNERS-held), desktop's step code and the
 * orchestrator's own tests are NOT harness and stay out of reach.
 */

const SUITE = /\.(spec|test)\.ts$/
const HARNESS_DIRS = ['tests/helpers/', 'tests/fixtures/']

/** Every tracked file that is shared test harness rather than a suite. */
function harnessFiles(): string[] {
  return trackedFiles().filter((f) => {
    if (SUITE.test(f)) return false
    if (HARNESS_DIRS.some((d) => f.startsWith(d))) return true
    return /^tests\/[^/]+\.ts$/.test(f)
  })
}

describe('shared test harness is writable by the backend lane (#2642)', () => {
  let backend: LaneScope
  let desktop: LaneScope
  // `outside` is what used to be `strayed`: the files the PR's own lane does
  // not own. Since #3056 that is routing, not a refusal — what this class of
  // file still decides is whether the lane OWNS the harness, so that a backend
  // PR names no other lane to review it.
  const outsideOf = (files: string[], own: LaneScope) => checkScope(files, own, NEVER_WRITE_PATHS).strayed

  beforeAll(async () => {
    const scopes = await loadLaneScopes(process.cwd())
    const [b, d] = [scopes.backend, scopes.desktop]
    if (!b || !d) throw new Error('backend and desktop fragments must both parse — the lane map is the thing under test')
    backend = b
    desktop = d
  })

  it('finds the harness it is about to judge — a vacuous class proves nothing', () => {
    const files = harnessFiles()
    expect(files).toEqual(expect.arrayContaining([
      'tests/db-helpers.ts',
      'tests/global-setup.ts',
      'tests/api-helpers.ts',
      'tests/helpers.ts',
    ]))
    expect(files.length).toBeGreaterThanOrEqual(15)
  })

  it.each(['tests/db-helpers.ts', 'tests/global-setup.ts'])(
    'instance %s: nothing outside the lane, so the PR names no other reviewing lane',
    (file) => {
      expect(outsideOf([file], backend)).toEqual([])
    },
  )

  it('every tracked shared harness file is in backend scope — a file added tomorrow is covered by the class', () => {
    const files = harnessFiles()
    expect(outsideOf(files, backend)).toEqual([])
  })

  it('an invented future harness module is covered too (the class, not a list)', () => {
    expect(outsideOf(['tests/some-harness-nobody-has-written-yet.ts'], backend)).toEqual([])
    expect(outsideOf(['tests/helpers/some-future-helper.ts'], backend)).toEqual([])
  })

  it('shared-write, not a transfer: desktop still writes the same harness on its own PR', () => {
    expect(outsideOf(harnessFiles(), desktop)).toEqual([])
  })

  describe('what stays outside the backend lane (routed to its owner, not refused)', () => {
    it.each([
      ['a desktop Playwright suite at the tests/ root', 'tests/hub-settings.spec.ts'],
      ['a Bun guard suite at the tests/ root', 'tests/guards.test.ts'],
      ['the Mac lane’s runner rail', 'tests/runner-boundary.spec.ts'],
      ['the Tauri IPC mocks (CODEOWNERS key boundary)', 'tests/mocks/tauri-core.ts'],
      ['desktop browser-driving step code', 'tests/steps/admin/admin.steps.ts'],
      ['the orchestrator’s own tests', 'tests/orchestrator/scope.test.ts'],
    ])('%s', (_what, file) => {
      expect(outsideOf([file], backend)).toEqual([file])
    })
  })

  describe('the supply chain this issue is explicitly NOT about (#1115, #3860)', () => {
    it.each([
      '.github/workflows/ci.yml',
      '.github/actions/setup/action.yml',
      'deploy/docker/docker-compose.yml',
      'Dockerfile',
      'Caddyfile',
      'knope.toml',
    ])('%s is supply chain, so it earns the security review', (file) => {
      expect(supplyChainFiles([file])).toEqual([file])
    })

    it('GRANT_EXCLUDED_PATHS is unchanged in what it protects: it does not (and need not) name tests/', () => {
      expect(GRANT_EXCLUDED_PATHS.some((p) => 'tests/db-helpers.ts'.startsWith(p))).toBe(false)
      for (const p of ['.github/workflows/', '.github/actions/', 'deploy/', 'Dockerfile*', 'Caddyfile*', 'knope.toml', 'package.json', 'bun.lockb']) {
        expect(GRANT_EXCLUDED_PATHS).toContain(p)
      }
    })
  })
})
