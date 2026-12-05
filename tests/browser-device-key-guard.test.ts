// @suite: repo
// A user a browser signs in as must be registered under the key that browser holds (#3445).
//
// `createVolunteerViaApi` registers the seed as a RAW X25519 scalar — the key a
// test that unwraps in test code holds. `loginAsVolunteer` imports the seed as a
// DEVICE, whose encryption key is HKDF(signingSeed, LABEL_DEVICE_ENCRYPTION_SEED).
// Once any admin client distributes a hub's key, it wraps for the REGISTERED key,
// and the volunteer's webview — holding the other one — fails `useHubKeys` with
// `decryption_failed: HPKE open failed`. The console guard reports it in whichever
// spec happens to be running, only when another worker's admin has distributed
// the key first, so it surfaces in the merge queue (desktop E2E runs nowhere
// else) rather than on the PR that introduced the spec.
//
// `createBrowserVolunteerViaApi` registers the key the browser holds. This guard
// fails, on the first run, any browser-driven test that signs in as a user it
// created with the other helper.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const TESTS = import.meta.dir

const SKIP_DIRS = new Set(['node_modules', 'live', 'storage', 'generated', 'playwright-report', 'test-results'])

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sources(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

/**
 * Variables bound to `createVolunteerViaApi(...)` that are then handed to
 * `loginAsVolunteer(page, <var>.…)` before the same name is bound again.
 */
export function findBrowserLoginsOfRawKeyUsers(source: string): string[] {
  const found: string[] = []
  for (const m of source.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*await\s+createVolunteerViaApi\b/g)) {
    const name = m[1]
    const rest = source.slice(m.index + m[0].length)
    const rebound = rest.search(new RegExp(`\\b(?:const|let)\\s+${name}\\s*=`))
    const scope = rebound === -1 ? rest : rest.slice(0, rebound)
    if (new RegExp(`\\bloginAsVolunteer\\(\\s*\\w+\\s*,\\s*${name}\\.`).test(scope)) found.push(name)
  }
  return found
}

describe('browser sign-in registers the key the browser holds (#3445)', () => {
  test('no test signs a browser in as a user created with createVolunteerViaApi', () => {
    const offenders = sources(TESTS)
      .filter((file) => file !== join(TESTS, 'browser-device-key-guard.test.ts'))
      .flatMap((file) =>
        findBrowserLoginsOfRawKeyUsers(readFileSync(file, 'utf8')).map((v) => `${relative(TESTS, file)}  (${v})`),
      )
    expect(
      offenders,
      'the browser imports the seed as an HKDF-derived device key; use createBrowserVolunteerViaApi so an admin-wrapped hub key opens',
    ).toEqual([])
  })

  test('recognises the shape the bug took', () => {
    const buggy = [
      'const volunteer = await createVolunteerViaApi(request, { hubId })',
      'await loginAsVolunteer(page, volunteer.seedHex)',
    ].join('\n')
    expect(findBrowserLoginsOfRawKeyUsers(buggy)).toEqual(['volunteer'])
  })

  test('accepts the browser helper and API-only use', () => {
    const fixed = [
      'const volunteer = await createBrowserVolunteerViaApi(request, { hubId })',
      'await loginAsVolunteer(page, volunteer.seedHex)',
    ].join('\n')
    expect(findBrowserLoginsOfRawKeyUsers(fixed)).toEqual([])
    const apiOnly = [
      'const vol = await createVolunteerViaApi(request, {})',
      'await getMeViaApi(request, vol.nsec)',
    ].join('\n')
    expect(findBrowserLoginsOfRawKeyUsers(apiOnly)).toEqual([])
  })
})
