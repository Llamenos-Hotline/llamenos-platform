/**
 * The dev reset's delete order is derived from the schema's foreign keys, not
 * written down (#3150).
 *
 * `evidence.file_id` REFERENCES `files(id)` with no ON DELETE, so evidence has to
 * go before files — and before anything whose delete cascades into files, hubs
 * included. A hand-written sequence across services is what got that wrong; these
 * pin the derivation, including for a table nobody has declared yet.
 */
import { describe, expect, it } from 'vitest'
import { getTableConfig, pgTable, text, type AnyPgColumn, type PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../db/schema'
import { clearTables, planClear, schemaTables } from '../../db/reset-tables'
import { ServiceError } from '../../services/service-error'

const names = (tables: readonly PgTable[]): string[] => tables.map((table) => getTableConfig(table).name)
const indexOf = (tables: readonly PgTable[], table: PgTable): number => tables.indexOf(table)

describe('planClear', () => {
  it('clears evidence before the files it names, though only files were asked for', () => {
    const plan = planClear([schema.files])
    expect(names(plan)).toContain('evidence')
    expect(indexOf(plan, schema.evidence)).toBeLessThan(indexOf(plan, schema.files))
  })

  it('follows ON DELETE CASCADE: clearing hubs removes files, so evidence goes first', () => {
    const plan = planClear([schema.hubs])
    expect(indexOf(plan, schema.evidence)).toBeGreaterThanOrEqual(0)
    expect(indexOf(plan, schema.evidence)).toBeLessThan(indexOf(plan, schema.hubs))
  })

  it('does not move tables that block nothing', () => {
    expect(names(planClear([schema.messagingSuppressions]))).toEqual(['messaging_suppressions'])
  })

  it('does not depend on the order the tables are listed in', () => {
    for (const listed of [[schema.files, schema.evidence], [schema.evidence, schema.files]]) {
      const plan = planClear(listed)
      expect(indexOf(plan, schema.evidence)).toBeLessThan(indexOf(plan, schema.files))
    }
  })

  it('picks up a table declared later, with no change to the reset', () => {
    // A table nobody has written a reset for yet, holding a plain FK to files.
    const exhibits = pgTable('exhibits', { fileId: text('file_id').notNull().references(() => schema.files.id) })
    const plan = planClear([schema.files], [...schemaTables(), exhibits])
    expect(indexOf(plan, exhibits)).toBeGreaterThanOrEqual(0)
    expect(indexOf(plan, exhibits)).toBeLessThan(indexOf(plan, schema.files))
    // …and without it declared, it is not invented.
    expect(planClear([schema.files])).not.toContain(exhibits)
  })

  it('refuses a cycle of blocking keys instead of guessing an order', () => {
    const left = pgTable('cycle_left', {
      id: text('id').primaryKey(),
      rightId: text('right_id').references((): AnyPgColumn => right.id),
    })
    const right = pgTable('cycle_right', {
      id: text('id').primaryKey(),
      leftId: text('left_id').references((): AnyPgColumn => left.id),
    })
    expect(() => planClear([left], [left, right])).toThrow(/cycle_left.*cycle_right|cycle_right.*cycle_left/)
  })

  it('can order a clear of every declared table, one at a time and all at once', () => {
    for (const table of schemaTables()) expect(() => planClear([table]), getTableConfig(table).name).not.toThrow()
    const all = planClear(schemaTables())
    expect(all).toHaveLength(schemaTables().length)
    expect(indexOf(all, schema.evidence)).toBeLessThan(indexOf(all, schema.files))
  })
})

describe('clearTables', () => {
  it('names the table and the database reason when a delete is refused', async () => {
    const refused = new Error('Failed query: delete from "files"', {
      cause: new Error('update or delete on table "files" violates foreign key constraint "evidence_file_id_files_id_fk" on table "evidence"'),
    })
    const db = { delete: () => Promise.reject(refused) } as unknown as Parameters<typeof clearTables>[0]
    const failure = await clearTables(db, [schema.messagingSuppressions]).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ServiceError)
    expect((failure as ServiceError).status).toBe(500)
    expect((failure as ServiceError).message).toContain('"messaging_suppressions"')
    expect((failure as ServiceError).message).toContain('evidence_file_id_files_id_fk')
  })

  it('deletes in the planned order', async () => {
    const deleted: PgTable[] = []
    const db = { delete: async (table: PgTable) => void deleted.push(table) } as unknown as Parameters<typeof clearTables>[0]
    await clearTables(db, [schema.files])
    expect(deleted).toEqual(planClear([schema.files]))
  })
})
