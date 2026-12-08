/**
 * The desktop vault keeps only the records it lists (`ALLOWED_RECORDS` in
 * apps/desktop/src/vault.rs) and refuses any other name. A record the webview
 * reads or writes through the secure store that the vault does not list fails
 * only on a real desktop: the Playwright mock (tests/mocks/vault-storage.ts)
 * keeps its own list. This pins all three to one set.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MOCK_VAULT_RECORDS } from '../../../tests/mocks/vault-storage'

const root = path.resolve(import.meta.dirname, '../../..')
const read = (file: string) => readFileSync(path.join(root, file), 'utf8')

/** The names `ALLOWED_RECORDS` lists, with a `const` it names resolved. */
function rustAllowlist(): string[] {
  const src = read('apps/desktop/src/vault.rs')
  const block = /pub const ALLOWED_RECORDS: \[&str; \d+\] = \[([\s\S]*?)\];/.exec(src)?.[1]
  if (!block) throw new Error('ALLOWED_RECORDS not found in vault.rs')
  return block
    .split('\n')
    .map(line => line.replace(/\/\/.*$/, '').trim().replace(/,$/, ''))
    .filter(Boolean)
    .map(item => {
      const literal = /^"([^"]+)"$/.exec(item)?.[1]
      if (literal) return literal
      const named = new RegExp(`const ${item}: &str = "([^"]+)";`).exec(src)?.[1]
      if (!named) throw new Error(`vault.rs: ${item} does not resolve to a name`)
      return named
    })
}

/** Every record name platform.ts reads, writes or deletes through the secure store. */
function webviewRecords(): string[] {
  const src = read('src/client/lib/platform.ts')
  const consts = [...src.matchAll(/store\.(?:get|set|delete)(?:<[^(]*>)?\((\w+)/g)].map(m => m[1])
  return [...new Set(consts)].map(name => {
    const value = new RegExp(`const ${name} = '([^']+)'`).exec(src)?.[1]
    if (!value) throw new Error(`platform.ts: ${name} does not resolve to a record name`)
    return value
  })
}

describe('vault records', () => {
  it('every record the webview keeps is one the Rust vault accepts', () => {
    const allowed = rustAllowlist()
    expect(webviewRecords().filter(name => !allowed.includes(name))).toEqual([])
  })

  it('the Playwright mock accepts exactly the records the Rust vault does', () => {
    expect([...MOCK_VAULT_RECORDS].sort()).toEqual(rustAllowlist().sort())
  })
})
