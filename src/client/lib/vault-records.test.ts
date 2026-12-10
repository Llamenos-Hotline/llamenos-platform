/**
 * The device vault's record names, across the three places that must agree
 * (#3721 review):
 *
 *   1. `apps/desktop/src/vault.rs` — `ALLOWED_RECORDS`, the allowlist Rust
 *      enforces: any other name is refused (`… is not a record this vault keeps`).
 *   2. `tests/mocks/vault-storage.ts` — `MOCK_VAULT_RECORDS`, the same list in
 *      the IPC mock that every desktop unit test and Playwright run stores
 *      through. A mock that accepts a name Rust refuses passes every test and
 *      breaks the packaged app.
 *   3. `src/client/lib/platform.ts` — the only module that stores records: every
 *      name it passes to the vault must be on the list. A name built at run
 *      time (one per hub, say) is refused here, because Rust would refuse it.
 *
 * These are static reads of the real source files, not a mock: the property
 * under test ("the lists agree") lives in the files themselves.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MOCK_VAULT_RECORDS } from '../../../tests/mocks/vault-storage'

const ROOT = path.resolve(__dirname, '../../..')
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8')

/** `ALLOWED_RECORDS` in vault.rs, each entry a string literal or a `&str` const of the file. */
function rustAllowedRecords(): string[] {
  const rs = read('apps/desktop/src/vault.rs')
  const consts = new Map([...rs.matchAll(/pub const ([A-Z_]+): &str = "([^"]*)";/g)].map(m => [m[1], m[2]]))
  const list = rs.match(/pub const ALLOWED_RECORDS: \[&str; (\d+)\] = \[([\s\S]*?)\];/)
  if (!list) throw new Error('ALLOWED_RECORDS not found in apps/desktop/src/vault.rs')
  const entries = list[2].replace(/\/\/.*$/gm, '').split(',').map(e => e.trim()).filter(Boolean)
  const names = entries.map(e => {
    const literal = /^"([^"]*)"$/.exec(e)
    if (literal) return literal[1]
    const value = consts.get(e)
    if (value === undefined) throw new Error(`ALLOWED_RECORDS entry ${e} is neither a string literal nor a &str const in vault.rs`)
    return value
  })
  expect(names.length).toBe(Number(list[1]))
  return names
}

/** Every record name platform.ts passes to the vault (`store.get/set/delete`, `setPerHubRecord`, `getPerHubRecord`). */
function platformRecordNames(): string[] {
  const ts = read('src/client/lib/platform.ts')
  const consts = new Map([...ts.matchAll(/^const ([A-Z_]+) = '([^']*)'$/gm)].map(m => [m[1], m[2]]))
  const args = [
    ...ts.matchAll(/\bstore\.(?:get|set|delete)(?:<[\s\S]*?>)?\(\s*([^,)]+)/g),
    // Calls only: the helpers' own definitions name a parameter, not a record.
    ...ts.matchAll(/(?<!function )\b(?:set|get)PerHubRecord(?:<[\s\S]*?>)?\(\s*([^,)]+)/g),
  ].map(m => m[1].trim())
  expect(args.length).toBeGreaterThan(0)
  return [...new Set(args.filter(a => a !== 'name' && a !== 'key'))].map(arg => {
    const literal = /^'([^']*)'$/.exec(arg)
    if (literal) return literal[1]
    const value = consts.get(arg)
    if (value === undefined) {
      throw new Error(`platform.ts stores a vault record under ${arg}, which is not a fixed name — the Rust vault keeps only the names on its allowlist`)
    }
    return value
  })
}

describe('device vault record names', () => {
  it('the IPC mock keeps exactly the records the Rust vault keeps', () => {
    expect([...MOCK_VAULT_RECORDS].sort()).toEqual(rustAllowedRecords().sort())
  })

  it('every record platform.ts stores is one the Rust vault keeps', () => {
    const allowed = new Set(rustAllowedRecords())
    const stored = platformRecordNames()
    expect(stored).toEqual(expect.arrayContaining(['llamenos-verified-hub-chain-anchors', 'llamenos-verified-hub-chain-links']))
    for (const name of stored) expect(allowed, `platform.ts stores '${name}'`).toContain(name)
  })
})
