/**
 * A test that builds the database handle the code under test runs on must build it
 * with the app's own factory — `openDatabase` (apps/worker/db/index.ts), which puts the
 * pool gate between drizzle and the driver — never by wrapping a driver's connection in
 * drizzle and casting the result to `Database` (#3667).
 *
 * The cast is the defect: the pool gate (db/pool-gate.ts) is what refuses a root-pool
 * query issued from inside an open transaction (#1208). On a handle built any other way a
 * nested transaction just takes a second connection and commits, so the guard can never
 * fire. The hub shred's isolation suite asserted that a shred writes its audit entry and
 * passed on every run while every production shred aborted on exactly that re-entry
 * (#3665); 27 suites shared the ungated helper, so none of them could have seen it.
 *
 * The shred and recording suites now live in `integration-gated/`, on `openDatabase`. The
 * suites in `LEGACY_UNGATED` still wrap postgres-js (vitest on Node, with the `test-jsonb`
 * alias) and cannot see a re-entry defect. The list only shrinks: a file moves off it by
 * moving to the gated tier, and a NEW file on it is a failure here. An entry whose file no
 * longer builds an ungated handle is also a failure, so the list cannot go stale.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(__dirname, '../../../..')
const SEARCH_ROOTS = ['apps/worker/__tests__', 'tests'].map((d) => join(REPO_ROOT, d))

/** Every drizzle driver entry point: a `drizzle(...)` from one of these is a handle with no gate. */
const DRIVER_IMPORT =
  /^\s*(?:import|export)\b[^;'"]*\bfrom\s*['"]drizzle-orm\/(?:postgres-js|bun-sql|node-postgres|pglite|neon-[a-z]+|vercel-postgres|pg-proxy|aws-data-api\/pg)['"]/m

/** Dynamic `import('drizzle-orm/postgres-js')` / `require(...)` of the same. */
const DRIVER_DYNAMIC =
  /(?:import|require)\(\s*['"]drizzle-orm\/(?:postgres-js|bun-sql|node-postgres|pglite|neon-[a-z]+|vercel-postgres|pg-proxy|aws-data-api\/pg)['"]\s*\)/

/** `drizzle(client, ...) as unknown as Database` — the cast that passes an ungated handle off as the app's. */
const DRIZZLE_CAST = /\bdrizzle\s*\([^;]*?\)\s*as\s+(?:unknown\s+as\s+)?Database\b/s

/**
 * Suites that still wrap postgres-js in drizzle. Each is a file name directly under
 * `apps/worker/__tests__/integration/`. Move a suite to `integration-gated/` (open its
 * database through `freshHubDb` or `openDatabase`) and delete its line here.
 */
const LEGACY_UNGATED = new Set([
  'active-shift-liveness.test.ts',
  'call-history-status-filter.test.ts',
  'call-spam-report.test.ts',
  'call-state-reconciliation.test.ts',
  'call-voicemail-lifecycle.test.ts',
  'contact-no-search-indexes.test.ts',
  'contacts-list-ordering.test.ts',
  'custom-fields-concurrency.test.ts',
  'desktop-device-registration.test.ts',
  'encrypted-name-opacity.test.ts',
  'event-outbox.test.ts',
  'file-upload-chunks.test.ts',
  'hub-shred-schema.test.ts',
  'invite-hub-membership.test.ts',
  'ivr-hub-provider-constraint.test.ts',
  'logout-last-session.test.ts',
  'presence-matches-ring-targets.test.ts',
  'provisioning-poll-rate-limit.test.ts',
  'rate-limit-concurrency.test.ts',
  'referential-integrity-wave3a.test.ts',
  'referential-integrity-wave5.test.ts',
  'ring-requires-clock-in.test.ts',
  'sealed-shift-text-envelopes.test.ts',
  'shift-requests-concurrency.test.ts',
  'sigchain-concurrency.test.ts',
  'signal-message-queue.test.ts',
  'signal-synthetic-bridge-gate.test.ts',
  'telephony-call-token.test.ts',
  'voip-push-no-provider-id.test.ts',
])
const LEGACY_DIR = 'apps/worker/__tests__/integration/'

function testSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.parentPath.includes('node_modules'))
    .map((e) => join(e.parentPath, e.name))
}

/** Source text with `//` and block comments blanked, so prose that names a driver is not an import. */
function code(path: string): string {
  return readFileSync(path, 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

export function buildsUngatedHandle(source: string): boolean {
  return DRIVER_IMPORT.test(source) || DRIVER_DYNAMIC.test(source) || DRIZZLE_CAST.test(source)
}

const offenders = SEARCH_ROOTS.flatMap(testSources)
  // This file spells out each construction it refuses, as string literals.
  .filter((f) => f !== __filename)
  .filter((f) => buildsUngatedHandle(code(f)))
  .map((f) => relative(REPO_ROOT, f))

describe('test database handles are gated (#3667)', () => {
  it('no test builds an ungated database handle, other than the listed legacy suites', () => {
    const unlisted = offenders.filter((f) => !(f.startsWith(LEGACY_DIR) && LEGACY_UNGATED.has(f.slice(LEGACY_DIR.length))))
    expect(
      unlisted,
      'These files wrap a driver connection in drizzle (or cast its result to Database), so the pool gate never ' +
        'sees their queries and a nested transaction cannot trip the re-entry guard (#1208). Open the database with ' +
        '`openDatabase` (apps/worker/db/index.ts) — `freshHubDb` in integration-gated/hub-shred-helpers.ts does it ' +
        'for a per-suite database — and run the suite under integration-gated/.',
    ).toEqual([])
  })

  it('every legacy entry still builds an ungated handle, so the list only shrinks', () => {
    const stillUngated = new Set(offenders.filter((f) => f.startsWith(LEGACY_DIR)).map((f) => f.slice(LEGACY_DIR.length)))
    const stale = [...LEGACY_UNGATED].filter((n) => !stillUngated.has(n))
    expect(stale, 'delete these from LEGACY_UNGATED: they no longer build an ungated handle').toEqual([])
  })

  it('recognises the construction it refuses', () => {
    expect(buildsUngatedHandle("import { drizzle } from 'drizzle-orm/postgres-js'")).toBe(true)
    expect(buildsUngatedHandle("import type { X } from 'drizzle-orm/bun-sql'")).toBe(true)
    expect(buildsUngatedHandle("const { drizzle } = await import('drizzle-orm/node-postgres')")).toBe(true)
    expect(buildsUngatedHandle('const db = drizzle(sql, { schema }) as unknown as Database')).toBe(true)
    expect(buildsUngatedHandle('const db = drizzle(\n  sql,\n  { schema },\n) as Database')).toBe(true)
    expect(buildsUngatedHandle("import { openDatabase } from '../../db'")).toBe(false)
    expect(buildsUngatedHandle("import { pgTable } from 'drizzle-orm/pg-core'")).toBe(false)
    expect(buildsUngatedHandle("import postgres from 'postgres'")).toBe(false)
  })
})
