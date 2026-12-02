/**
 * retention-coverage (spec 2026-11-25-v2-retention-and-deletion R2, #2186).
 *
 * Retention used to be four tables a hub's admin had to opt into; the other 100+
 * were kept until a hub was shredded, and nothing noticed a new table arriving
 * the same way. This test is the check that does: it enumerates EVERY table the
 * Drizzle schema declares and fails for one with no declared lifetime, so a new
 * table cannot ship without answering "how long do you live, and what deletes
 * you?".
 *
 * It runs inside the existing worker unit suite, so CI already runs it. To see
 * it bite, add a `pgTable` to apps/worker/db/schema/ without a line in
 * services/retention-lifetimes.ts: the first test names the table.
 */
import { describe, expect, it } from 'vitest'
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../db/schema'
import { TABLE_LIFETIMES } from '../../services/retention-lifetimes'
import { RETENTION_PURGE_TABLES } from '../../services/retention'
import { RETENTION_STARTING_LIMITS, limitsAreOrdered } from '../../services/retention-limits'
import { RETENTION_CATEGORIES } from '@protocol/schemas/retention'

/** Every table name the schema declares, derived — never listed here. */
function schemaTables(source: Record<string, unknown> = schema): string[] {
  return Object.values(source)
    .filter((t): t is PgTable => is(t, PgTable))
    .map((t) => getTableConfig(t).name)
    .sort()
}

/** The tables with no declared lifetime. The one check the whole file exists for. */
export function tablesWithoutLifetime(
  tables: readonly string[],
  lifetimes: Record<string, unknown> = TABLE_LIFETIMES,
): string[] {
  return tables.filter((t) => !(t in lifetimes))
}

describe('retention-coverage', () => {
  it('every table in the schema declares a lifetime', () => {
    expect(tablesWithoutLifetime(schemaTables())).toEqual([])
  })

  it('fails for a table that declares none (the check itself is live)', () => {
    // The mutation: a table the lifetimes have never heard of.
    const withNewTable = [...schemaTables(), 'a_new_table_nobody_declared']
    expect(tablesWithoutLifetime(withNewTable)).toEqual(['a_new_table_nobody_declared'])
  })

  it('declares no lifetime for a table that does not exist', () => {
    const tables = new Set(schemaTables())
    expect(Object.keys(TABLE_LIFETIMES).filter((t) => !tables.has(t))).toEqual([])
  })

  it('a child names a parent that has a lifetime of its own', () => {
    const missing: string[] = []
    for (const [table, lifetime] of Object.entries(TABLE_LIFETIMES)) {
      if (lifetime.kind !== 'child') continue
      for (const parent of [lifetime.of].flat()) {
        if (!(parent in TABLE_LIFETIMES) || parent === table) missing.push(`${table} -> ${parent}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('no chain of children loops', () => {
    for (const start of Object.keys(TABLE_LIFETIMES)) {
      const seen = new Set<string>()
      const walk = (table: string) => {
        const lifetime = TABLE_LIFETIMES[table]
        if (lifetime?.kind !== 'child') return
        expect(seen.has(table), `${start} loops through ${table}`).toBe(false)
        seen.add(table)
        for (const parent of [lifetime.of].flat()) walk(parent)
      }
      walk(start)
    }
  })

  it('a category table is on its category purge, and a purge names only real tables', () => {
    const tables = new Set(schemaTables())
    const unpurged: string[] = []
    for (const [table, lifetime] of Object.entries(TABLE_LIFETIMES)) {
      if (lifetime.kind === 'category' && !RETENTION_PURGE_TABLES[lifetime.category].includes(table)) {
        unpurged.push(`${table} (${lifetime.category})`)
      }
    }
    expect(unpurged).toEqual([])
    for (const names of Object.values(RETENTION_PURGE_TABLES)) {
      for (const name of names) expect(tables.has(name), `${name} is not a table`).toBe(true)
    }
  })

  it('every purge table has a declared lifetime that agrees a purge deletes it', () => {
    for (const [category, names] of Object.entries(RETENTION_PURGE_TABLES)) {
      for (const name of names) {
        const lifetime = TABLE_LIFETIMES[name]
        expect(lifetime, `${name} (purged by ${category})`).toBeDefined()
        // A purged table is on a category, follows a parent that is, or has its own
        // TTL as well (the Signal queue expires on its own AND goes with its conversation).
        expect(['category', 'child', 'ttl']).toContain(lifetime.kind)
      }
    }
  })

  it('every category has tables, starting limits and a purge', () => {
    for (const category of RETENTION_CATEGORIES) {
      const onCategory = Object.values(TABLE_LIFETIMES).filter((l) => l.kind === 'category' && l.category === category)
      expect(onCategory.length, `${category} owns no table`).toBeGreaterThan(0)
      expect(RETENTION_PURGE_TABLES[category].length, `${category} has no purge`).toBeGreaterThan(0)
      expect(limitsAreOrdered(RETENTION_STARTING_LIMITS[category]), `${category} limits unordered`).toBe(true)
    }
  })

  it('a TTL names where it is enforced', () => {
    for (const [table, lifetime] of Object.entries(TABLE_LIFETIMES)) {
      if (lifetime.kind === 'ttl') expect(lifetime.by.length, `${table} ttl.by`).toBeGreaterThan(10)
    }
  })
})
