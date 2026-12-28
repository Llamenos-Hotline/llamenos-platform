/**
 * `purgeHub` leaves no hub-scoped table behind (#1620 gap 2, #2186).
 *
 * `purgeHub` relies on the hub row's foreign-key cascade for most tables and on a
 * hand-written delete for the rest; a table with a plain `hub_id` and no foreign
 * key is reached by neither unless someone remembers it. That is how
 * `hub_recovery_groups`, `invite_codes`, `call_tokens`, `retention_settings` and
 * others were orphaned for every purged hub. This test derives the set from the
 * schema and fails for the next one.
 *
 * Two shapes are deliberately not covered, each declared in the service and held to
 * its promise by a test here: a queue that must outlive the hub row
 * (`PURGE_HUB_OUTLIVES_HUB_TABLES`: no cascade from `hubs`, a TTL lifetime naming its
 * drainer), and an instance routing record the deletion releases rather than removes
 * (`PURGE_HUB_RELEASED_TABLES`: its foreign key to `hubs` sets null).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../db/schema'
import { PURGE_HUB_NO_FK_TABLES, PURGE_HUB_OUTLIVES_HUB_TABLES, PURGE_HUB_RELEASED_TABLES } from '../../services/hubs'
import { TABLE_LIFETIMES } from '../../services/retention-lifetimes'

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

  it('a table with a hub_id is cascaded from hubs, deleted by name, listed, outlives or is released by declaration, or cascaded from a parent that is', () => {
    const byName = deletedByName()
    const listed = new Set<string>(PURGE_HUB_NO_FK_TABLES)
    const outlives = new Set<string>(PURGE_HUB_OUTLIVES_HUB_TABLES)
    const releasedTables = new Set<string>(PURGE_HUB_RELEASED_TABLES)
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
      if (cascadedFromHub || cascadedFromParent || byName.has(identifier) || listed.has(config.name) || outlives.has(config.name) || releasedTables.has(config.name)) continue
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

  /**
   * A table `purgeHub` leaves behind is a queue something else drains, so the
   * declaration is only honest if it names that drainer: a real hub-scoped table
   * with no cascade from `hubs` (a cascade would delete the rows the queue exists
   * to keep), whose retention lifetime is a TTL naming where it is enforced.
   */
  it('a table that outlives the hub is a real hub-scoped queue with a declared drainer', () => {
    const real = new Map(tables.map(([, t]) => [getTableConfig(t).name, getTableConfig(t)]))
    for (const name of PURGE_HUB_OUTLIVES_HUB_TABLES) {
      const config = real.get(name)
      expect(config, `${name} is not a table`).toBeDefined()
      if (!config) continue
      expect(config.columns.some((c) => c.name === 'hub_id'), `${name} has no hub_id`).toBe(true)
      const cascadedFromHub = config.foreignKeys.some((fk) => {
        const ref = fk.reference()
        return getTableConfig(ref.foreignTable).name === 'hubs' && fk.onDelete === 'cascade'
      })
      expect(cascadedFromHub, `${name} cascades from hubs, so it cannot outlive the hub`).toBe(false)
      const lifetime = TABLE_LIFETIMES[name]
      expect(lifetime?.kind, `${name} must declare a ttl lifetime naming its drainer`).toBe('ttl')
    }
  })

  /** A released row survives its hub naming no hub: only a foreign key that sets null guarantees that. */
  it('a table the deletion releases sets its hub_id null when the hub row goes', () => {
    const real = new Map(tables.map(([, t]) => [getTableConfig(t).name, getTableConfig(t)]))
    for (const name of PURGE_HUB_RELEASED_TABLES) {
      const fromHubs = real.get(name)?.foreignKeys.filter((fk) => getTableConfig(fk.reference().foreignTable).name === 'hubs')
      expect(fromHubs?.map((fk) => fk.onDelete), name).toEqual(['set null'])
    }
  })
})
