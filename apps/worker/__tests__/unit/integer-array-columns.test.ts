/**
 * No `integer[]` column in the schema (#3225).
 *
 * Bun 1.3.5 — the version dev and CI pinned when this rule was made — threw
 * ERR_POSTGRES_INVALID_BINARY_DATA when it decoded an EMPTY `int4[]` in a
 * parameterised result. It is raised by Bun's native driver before Drizzle sees
 * a value, so `db/pg-array-patch.ts` (which runs after the driver) cannot
 * intercept it, and a column that can hold `{}` makes every parameterised read
 * of that row throw, INSERT … RETURNING included. `shifts.days` was exactly
 * that, and `files.received_chunks` before it (#3202). `smallint[]`, `bigint[]`,
 * `text[]` and the rest decode empty arrays fine, so the rule is: an array
 * column of small integers is `smallint[]`. The repo now pins one Bun version
 * everywhere (#3865); the rule holds regardless of which Bun that is.
 *
 * This guard is the rule's one home. It walks every table the schema declares,
 * so a column added later is judged without anyone remembering the rule.
 */
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable, type PgColumn } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import * as schema from '@worker/db/schema'

const tables: PgTable[] = Object.values(schema as Record<string, unknown>).filter((v): v is PgTable => is(v, PgTable))

/** The SQL names Postgres gives int4 (`integer`, `int`, `int4`) and its serial. */
const INT4_TYPES = new Set(['integer', 'int', 'int4', 'serial', 'serial4'])

/** The element column of a (possibly multi-dimensional) array column, and its depth. */
function arrayElement(column: PgColumn): { element: PgColumn; depth: number } | null {
  let depth = 0
  let current: PgColumn = column
  while (current.columnType === 'PgArray') {
    current = (current as unknown as { baseColumn: PgColumn }).baseColumn
    depth++
  }
  return depth === 0 ? null : { element: current, depth }
}

describe('array columns of int4 are forbidden (#3225)', () => {
  const arrays = tables.flatMap((t) => {
    const cfg = getTableConfig(t)
    return cfg.columns.flatMap((column) => {
      const a = arrayElement(column)
      return a ? [{ table: cfg.name, column: column.name, element: a.element.getSQLType() }] : []
    })
  })

  it('finds the schema array columns (guards against a vacuous pass)', () => {
    expect(arrays.length).toBeGreaterThan(20)
    const named = new Set(arrays.map((a) => `${a.table}.${a.column}`))
    // The two columns the rule was written for, in their narrowed form.
    expect(named.has('shifts.days_of_week')).toBe(true)
    expect(named.has('files.received_chunks')).toBe(true)
  })

  it('declares no array whose element is int4', () => {
    const offenders = arrays
      .filter((a) => INT4_TYPES.has(a.element))
      .map((a) => `${a.table}.${a.column} is ${a.element}[]`)
    expect(
      offenders,
      'Bun 1.3.5 cannot decode an empty integer[] in a parameterised result ' +
        '(ERR_POSTGRES_INVALID_BINARY_DATA). Declare it smallint(...).array() — and a new column, ' +
        'not a retype, since the migration gate refuses an in-place type change (docs/runbooks/migrations.md).',
    ).toEqual([])
  })
})
