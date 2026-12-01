/**
 * The server's PRODUCTION reader of the format-2 vectors (#2961; wire spec
 * §6.1 "the server: a bun:ffi test"): every `serverSteps` entry of
 * packages/crypto/tests/fixtures/v2/{group-grant,thread-key}.json runs through
 * `v2ServerCall` — the same `ffi_v2` the grant and thread-key routes validate
 * with — and returns exactly its expected answer, or fails with its named
 * code, never merely with an error.
 *
 * Needs no database: MUST run under `bun test` (bun:ffi).
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CryptoError, v2ServerCallJson } from '@llamenos/crypto/ffi'

const FIXTURES = join(import.meta.dir, '../../../../packages/crypto/tests/fixtures/v2')

interface Step { name: string; op: string; request: Record<string, unknown>; expect?: unknown; expectCode?: string }
interface Fixture { chain: unknown; chain2?: unknown; serverSteps?: Step[] }

const load = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as Fixture

/** Replace a request's `"$chain"` / `"$chain2"` with the fixture's chain of that name. */
function resolve(f: Fixture, request: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(request)) {
    out[k] = typeof v === 'string' && v.startsWith('$') ? (f as unknown as Record<string, unknown>)[v.slice(1)] : v
  }
  return out
}

function run(f: Fixture, s: Step): { ok: true; answer: unknown } | { ok: false; code: string } {
  try {
    return { ok: true, answer: JSON.parse(v2ServerCallJson(JSON.stringify({ op: s.op, ...resolve(f, s.request) }))) }
  } catch (e) {
    if (e instanceof CryptoError) return { ok: false, code: e.reason ?? `unparsed: ${e.message}` }
    throw e
  }
}

for (const [file, count] of [['group-grant.json', 19], ['thread-key.json', 3]] as const) {
  describe(`${file} serverSteps through ffi_v2`, () => {
    const f = load(file)
    const steps = f.serverSteps ?? []

    it('carries the steps it was generated with (guards a vacuous pass)', () => {
      expect(steps.length).toBe(count)
    })

    for (const s of steps) {
      it(s.name || s.op, () => {
        const got = run(f, s)
        if (s.expectCode !== undefined) {
          expect(got).toEqual({ ok: false, code: s.expectCode })
        } else {
          expect(got).toEqual({ ok: true, answer: s.expect })
        }
      })
    }
  })
}
