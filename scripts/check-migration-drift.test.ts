/**
 * The drift comparator, broken on purpose (#3593): take one object away from
 * the side the migrations build, see it named; put it back, see nothing.
 *
 *   bun test scripts/check-migration-drift.test.ts
 *
 * Every snapshot here is serialised by drizzle-kit itself, from this repo's
 * migrations and schema or from a small declared one, never written by hand.
 */
import { beforeAll, describe, expect, test } from 'bun:test'
import { generateDrizzleJson } from 'drizzle-kit/api'
import { sql } from 'drizzle-orm'
import { check, pgPolicy, pgRole, pgSchema, pgTable, pgView, text } from 'drizzle-orm/pg-core'
import { join } from 'node:path'
import { schemaDrift } from './check-migration-drift'
import { declaredSchemaSnapshot } from './lib/drizzle-schema'
import { MigrationGraph } from './lib/migration-graph'

type Snapshot = ReturnType<typeof generateDrizzleJson>

const ROOT = join(import.meta.dir, '..')

/** `built` minus what `remove` deletes is drift, reported as `lines`; `built` whole is not. */
function breaks(built: Snapshot, declared: Snapshot, remove: (s: Snapshot) => void, lines: string[]): void {
  const broken = structuredClone(built)
  remove(broken)
  expect(schemaDrift(broken, declared)).toEqual(lines)
  expect(schemaDrift(built, declared)).toEqual([])
}

describe("this repo's migrations against its declared schema", () => {
  let built: Snapshot
  let declared: Snapshot

  beforeAll(async () => {
    built = MigrationGraph.load(join(ROOT, 'drizzle', 'migrations', 'meta')).state().schema as Snapshot
    declared = (await declaredSchemaSnapshot(ROOT)) as Snapshot
  })

  test('are in step', () => {
    expect(schemaDrift(built, declared)).toEqual([])
  })

  test('a sealed-column CHECK missing from the snapshot is drift', () => {
    breaks(
      built,
      declared,
      (s) => delete s.tables['public.shift_overrides'].checkConstraints.shift_overrides_note_sealed,
      ['+ Check constraint added: public.shift_overrides.shift_overrides_note_sealed'],
    )
  })

  test('so is one whose expression differs', () => {
    breaks(
      built,
      declared,
      (s) => {
        s.tables['public.shift_overrides'].checkConstraints.shift_overrides_note_sealed.value = 'true'
      },
      ['~ Check constraint modified: public.shift_overrides.shift_overrides_note_sealed'],
    )
  })
})

/** One of each object the repo's schema does not declare yet. */
function declaredFixture(): Snapshot {
  const t = pgTable('t', { id: text('id').primaryKey() }, (c) => [
    pgPolicy('p', { using: sql`${c.id} = 'a'` }),
    check('c', sql`${c.id} <> ''`),
  ])
  const locked = pgTable('locked', { id: text('id') }).enableRLS()
  const s = pgSchema('s')
  return generateDrizzleJson({
    t,
    locked,
    s,
    inSchema: s.table('x', { id: text('id') }),
    v: pgView('v').as((q) => q.select().from(t)),
    reader: pgRole('app_reader'),
  })
}

describe('every structural key a snapshot records is compared', () => {
  const declared = declaredFixture()

  test.each([
    ['a policy', (s: Snapshot) => delete s.tables['public.t'].policies.p, '+ Policy added: public.t.p'],
    ['a view', (s: Snapshot) => delete s.views['public.v'], '+ View added: public.v'],
    ['a role', (s: Snapshot) => delete s.roles.app_reader, '+ Role added: app_reader'],
    ['a schema', (s: Snapshot) => delete s.schemas.s, '+ Schema added: s'],
    ['a table', (s: Snapshot) => delete s.tables['public.locked'], '+ Table added: public.locked'],
    [
      'row-level security',
      (s: Snapshot) => {
        s.tables['public.locked'].isRLSEnabled = false
      },
      '~ public.locked.isRLSEnabled changed: false -> true',
    ],
  ])('%s', (_what, remove, line) => {
    breaks(declared, declared, remove, [line])
  })

  test('an object the schema no longer declares is drift too', () => {
    const without = structuredClone(declared)
    delete without.tables['public.t'].policies.p
    expect(schemaDrift(declared, without)).toEqual(['- Policy removed: public.t.p'])
  })

  test('a key drizzle adds later is compared without being listed here', () => {
    expect(schemaDrift(declared, { ...declared, domains: { d: {} } } as Snapshot)).toEqual(['+ domains added: d'])
  })

  test('snapshot identity and rename bookkeeping are not schema', () => {
    const other = { ...declared, id: 'other', prevId: 'other', _meta: { schemas: {}, tables: { a: 'b' }, columns: {} } }
    expect(schemaDrift(other, declared)).toEqual([])
  })
})
