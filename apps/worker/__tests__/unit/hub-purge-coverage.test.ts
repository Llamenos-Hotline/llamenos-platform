/**
 * `purgeHub` leaves no hub-scoped table behind (#1620 gap 2, #2186).
 *
 * `purgeHub` relies on the hub row's foreign-key cascade for most tables and on a
 * hand-written delete for the rest; a table with a plain `hub_id` and no foreign
 * key is reached by neither unless someone remembers it. That is how
 * `hub_recovery_groups`, `invite_codes`, `call_tokens`, `retention_settings` and
 * others were orphaned for every purged hub. This test derives the set from the
 * schema and fails for the next one.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../db/schema'
import { PURGE_HUB_NO_FK_TABLES } from '../../services/hubs'

const hubsSource = readFileSync(path.resolve(__dirname, '../../services/hubs.ts'), 'utf8')

/** Tables whose hub rows are deleted by a named statement inside `purgeHub` (drizzle camelCase identifier). */
function deletedByName(): Set<string> {
  const names = new Set<string>()
  const body = hubsSource.slice(hubsSource.indexOf('async purgeHub('))
  // `events as hubCaseEvents`: a name the file imports under an alias is the same table.
  const original = new Map([...hubsSource.matchAll(/(\w+) as (\w+)/g)].map((m) => [m[2], m[1]]))
  for (const m of body.matchAll(/\.delete\((\w+)\)/g)) names.add(original.get(m[1]) ?? m[1])
  return names
}

describe('purgeHub covers every hub-scoped table', () => {
  const tables = Object.entries(schema).filter(([, v]) => is(v, PgTable)) as [string, PgTable][]

  it('a table with a hub_id is cascaded from hubs, deleted by name, listed, or cascaded from a parent that is', () => {
    const byName = deletedByName()
    const listed = new Set<string>(PURGE_HUB_NO_FK_TABLES)
    const uncovered: string[] = []
    for (const [identifier, table] of tables) {
      const config = getTableConfig(table)
      if (!config.columns.some((c) => c.name === 'hub_id')) continue
      const cascadedFromHub = config.foreignKeys.some((fk) => {
        const ref = fk.reference()
        return getTableConfig(ref.foreignTable).name === 'hubs' && fk.onDelete === 'cascade'
      })
      // A child whose parent is covered goes with it.
      const cascadedFromParent = config.foreignKeys.some((fk) => fk.onDelete === 'cascade')
      if (cascadedFromHub || cascadedFromParent || byName.has(identifier) || listed.has(config.name)) continue
      uncovered.push(config.name)
    }
    expect(uncovered).toEqual([])
  })

  it('lists only real hub-scoped tables', () => {
    const real = new Map(tables.map(([, t]) => [getTableConfig(t).name, getTableConfig(t)]))
    for (const name of PURGE_HUB_NO_FK_TABLES) {
      expect(real.has(name), `${name} is not a table`).toBe(true)
      expect(real.get(name)!.columns.some((c) => c.name === 'hub_id'), `${name} has no hub_id`).toBe(true)
    }
  })
})
