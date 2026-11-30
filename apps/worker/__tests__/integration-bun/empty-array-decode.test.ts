/**
 * An empty array column decodes as `[]` through Bun's driver (#3225).
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/empty-array-decode.test.ts
 *
 * Bun 1.3.5 throws ERR_POSTGRES_INVALID_BINARY_DATA when it decodes an empty
 * `int4[]` in a parameterised result — raised by the native driver, before
 * `db/pg-array-patch.ts` or Drizzle see a value. `shifts.days` was an
 * `integer[]` whose DEFAULT is the empty array, so creating a shift with no
 * days, and every later read of it by id, threw. These tests go through the
 * real Drizzle schema and the real migrations: a column that regresses to
 * `integer[]` fails here on the decode itself, not on a service test that
 * happened to use it.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { eq, inArray, sql } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { shifts } from '../../db/schema'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const shiftIds: string[] = []
const newShiftId = () => {
  const id = `shift-${suffix}-${shiftIds.length}`
  shiftIds.push(id)
  return id
}
const base = { encryptedName: 'sealed-name', startTime: '09:00', endTime: '17:00' }

afterAll(async () => {
  if (shiftIds.length > 0) await db.delete(shifts).where(inArray(shifts.id, shiftIds))
})

describe('shifts.days decodes an empty array (#3225)', () => {
  it('INSERT … RETURNING on the column default reads back []', async () => {
    const id = newShiftId()
    const [row] = await db.insert(shifts).values({ id, ...base }).returning()
    expect(row.days).toEqual([])
  })

  it('a parameterised read of a shift with no days returns []', async () => {
    const id = newShiftId()
    await db.insert(shifts).values({ id, ...base, days: [] })
    const [row] = await db.select().from(shifts).where(eq(shifts.id, id))
    expect(row.days).toEqual([])
    const [only] = await db.select({ days: shifts.days }).from(shifts).where(eq(shifts.id, id))
    expect(only.days).toEqual([])
  })

  it('days round-trip as plain numbers (control: the non-empty path still decodes)', async () => {
    const id = newShiftId()
    const [row] = await db.insert(shifts).values({ id, ...base, days: [1, 3, 5] }).returning()
    expect(row.days).toEqual([1, 3, 5])
    const [read] = await db.select().from(shifts).where(eq(shifts.id, id))
    expect(read.days).toEqual([1, 3, 5])
    expect(Array.isArray(read.days)).toBe(true)
  })

  it('an empty-days shift does not poison a parameterised list that includes it', async () => {
    const empty = newShiftId()
    const full = newShiftId()
    await db.insert(shifts).values({ id: empty, ...base })
    await db.insert(shifts).values({ id: full, ...base, days: [0, 6] })
    const rows = await db.select().from(shifts).where(inArray(shifts.id, [empty, full]))
    expect(rows.find((r) => r.id === empty)?.days).toEqual([])
    expect(rows.find((r) => r.id === full)?.days).toEqual([0, 6])
  })
})

describe('the narrowed element type is what decodes (#3202, #3225)', () => {
  it('an empty smallint[] in a parameterised result reads back []', async () => {
    const rows = (await db.execute(sql`SELECT '{}'::smallint[] AS a WHERE ${1}::int = 1`)) as unknown as Array<{ a: unknown }>
    expect(Array.from(rows[0].a as ArrayLike<unknown>)).toEqual([])
  })
})
