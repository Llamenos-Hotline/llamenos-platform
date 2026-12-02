/**
 * Every foreign key to `users.pubkey` needs an erasure decision (#3261).
 *
 * Erasure shreds the users row in place and never deletes it, so an
 * `ON DELETE CASCADE` onto it is inert: nothing fires, and the dependent rows
 * survive with the erased pubkey on them. A new table with
 * `references(() => users.pubkey, { onDelete: 'cascade' })` looks self-cleaning
 * in review. This test is what makes it not so: it reads the live drizzle
 * schema, finds every foreign key into `users`, and refuses any that
 * USER_REFERENCE_DECISIONS does not name.
 */
import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../db/schema'
import { USER_REFERENCE_DECISIONS } from '../../services/erasure-user-references'

interface UserForeignKey {
  table: string
  column: string
  onDelete: string
}

/** `table.column` for every foreign key whose target is `users.pubkey`, read from the schema. */
function userForeignKeys(): UserForeignKey[] {
  const found: UserForeignKey[] = []
  for (const value of Object.values(schema)) {
    let config: ReturnType<typeof getTableConfig>
    try {
      config = getTableConfig(value as PgTable)
    } catch {
      continue // not a pg table export
    }
    for (const fk of config.foreignKeys) {
      const { columns, foreignTable, foreignColumns } = fk.reference()
      if (getTableConfig(foreignTable).name !== 'users') continue
      columns.forEach((column, i) => {
        if (foreignColumns[i]?.name !== 'pubkey') return
        found.push({ table: config.name, column: column.name, onDelete: fk.onDelete ?? 'no action' })
      })
    }
  }
  return found
}

const key = (t: string, c: string) => `${t}.${c}`
const decided = new Map(
  USER_REFERENCE_DECISIONS.map(d => [key(getTableConfig(d.table).name, d.column.name), d]),
)

describe('USER_REFERENCE_DECISIONS', () => {
  const foreignKeys = userForeignKeys()

  it('finds the foreign keys it is meant to guard', () => {
    // A guard that reads zero foreign keys passes everything. #3261 counted 10 cascades; #3278 made
    // the sigchain's one a restrict, so the cascades and restricts together are still 10.
    expect(foreignKeys.filter(fk => fk.onDelete === 'cascade' || fk.onDelete === 'restrict').length).toBeGreaterThanOrEqual(10)
  })

  it('decides every foreign key to users.pubkey', () => {
    for (const fk of foreignKeys) {
      if (fk.table === 'users') continue // the self-reference belongs to the row being shredded
      expect(
        decided.has(key(fk.table, fk.column)),
        `${fk.table}.${fk.column} references users.pubkey (on delete ${fk.onDelete}) but erasure has no decision ` +
          `for it. Erasure shreds the users row in place, so the cascade never fires: add it to ` +
          `USER_REFERENCE_DECISIONS in services/erasure-user-references.ts as 'delete' or, with a reason, 'keep'.`,
      ).toBe(true)
    }
  })

  it('names no foreign key that does not exist', () => {
    const real = new Set(foreignKeys.map(fk => key(fk.table, fk.column)))
    for (const d of USER_REFERENCE_DECISIONS) {
      const k = key(getTableConfig(d.table).name, d.column.name)
      expect(real.has(k), `${k} is decided but is not a foreign key to users.pubkey — a stale entry deletes nothing`).toBe(true)
    }
  })

  it('says what an administrator delete does to every row an erasure leaves, and says it truly', () => {
    // ErasureMode 'delete' removes the users row after the cascade, so each surviving row meets its
    // foreign key's ON DELETE action. The registry has to name that action — and name it as the
    // schema declares it, or the decision a reviewer reads is not the one Postgres executes.
    const onDelete = new Map(foreignKeys.map(fk => [key(fk.table, fk.column), fk.onDelete]))
    for (const d of USER_REFERENCE_DECISIONS) {
      if (d.decision === 'delete') continue
      const k = key(getTableConfig(d.table).name, d.column.name)
      expect(d.whenRowDeleted, `${k}: whenRowDeleted disagrees with the foreign key's ON DELETE`).toBe(onDelete.get(k))
    }
  })

  it('names each column once', () => {
    expect(decided.size).toBe(USER_REFERENCE_DECISIONS.length)
  })

  it('gives every decision a reason, and every keep a substantial one', () => {
    for (const d of USER_REFERENCE_DECISIONS) {
      expect(d.reason.trim().length, `${d.column.name} has no reason`).toBeGreaterThan(0)
      if (d.decision === 'keep') expect(d.reason.length, `a keep on ${d.column.name} must say why`).toBeGreaterThan(80)
    }
  })

  it('never lets a delete of the users row reach the sigchain: its foreign key is restrict, not cascade (#3278)', () => {
    // A cascade here would remove every hub link's verifiability for every member. removeUserRow keeps
    // the row of a user with a chain, so a DELETE that reaches one anyway must fail, not cascade.
    const chain = USER_REFERENCE_DECISIONS.find(d => getTableConfig(d.table).name === 'sigchain_links')
    expect(chain?.decision).toBe('keep')
    expect(chain?.decision === 'keep' && chain.whenRowDeleted).toBe('restrict')
    expect(foreignKeys.find(fk => fk.table === 'sigchain_links')?.onDelete).toBe('restrict')
  })

  it('keeps only the sigchain', () => {
    // Anything added here is a row that outlives an erasure: it needs a reviewer's eye on the diff.
    expect(
      USER_REFERENCE_DECISIONS.filter(d => d.decision === 'keep').map(d => getTableConfig(d.table).name),
    ).toEqual(['sigchain_links'])
  })
})
