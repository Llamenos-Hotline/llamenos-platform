/**
 * A contact hard delete leaves nothing that names the contact (spec 2026-11-25 §5.2, #2186).
 *
 * `contact_relationships`, `group_members` and `case_contacts` name a contact with no foreign
 * key, so nothing cascades: a delete that forgets one of them leaves the rows (relationship
 * type and sealed notes, group membership, case link) behind for good, and once the contact
 * row is gone nothing can attribute them to it. Two places define a hard delete — the
 * service's `hardDeleteContacts` and the migration that turned the soft-deleted rows into hard
 * deletes — and this test holds both to one list, derived from the schema, so neither can
 * drift from it or from the other. Every other contact delete in the worker (single, bulk, merge,
 * retention purge) must call the service's helper rather than write its own.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import * as schema from '../../db/schema'
import { CONTACT_DEPENDENT_TABLES } from '../../services/contacts'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const MIGRATION = path.join(
  REPO_ROOT,
  'drizzle/migrations/20261201114623_retention_limits_deletion_pending_hard_delete_contacts.sql',
)

/** A column that holds a contact id. */
const NAMES_A_CONTACT = /(^|_)contact_id(_[ab])?$/

const tables = Object.entries(schema).filter(([, v]) => is(v, PgTable)) as [string, PgTable][]

/** Tables naming a contact with no cascading foreign key to `contacts`: a hard delete must reach each. */
function dependentsWithoutCascade(): string[] {
  const out: string[] = []
  for (const [, table] of tables) {
    const config = getTableConfig(table)
    if (config.name === 'contacts') continue
    if (!config.columns.some((c) => NAMES_A_CONTACT.test(c.name))) continue
    const cascades = config.foreignKeys.some(
      (fk) => getTableConfig(fk.reference().foreignTable).name === 'contacts' && fk.onDelete === 'cascade',
    )
    if (!cascades) out.push(config.name)
  }
  return out.sort()
}

/** The SQL table name of every drizzle table `hardDeleteContacts` deletes from, in order. */
function serviceDeletes(): string[] {
  const source = readFileSync(path.resolve(__dirname, '../../services/contacts.ts'), 'utf8')
  const start = source.indexOf('async function hardDeleteContacts(')
  expect(start, 'hardDeleteContacts is gone from services/contacts.ts').toBeGreaterThan(-1)
  const end = source.indexOf('\n}\n', start)
  const byIdentifier = new Map(tables.map(([id, t]) => [id, getTableConfig(t).name]))
  return [...source.slice(start, end).matchAll(/\.delete\((\w+)\)/g)].map((m) => byIdentifier.get(m[1]) ?? m[1])
}

const WORKER_ROOT = path.resolve(__dirname, '../..')

/** Every statement in the worker's own source that deletes contact rows, as `file:function`. */
function contactDeletesInWorker(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) {
        const source = readFileSync(full, 'utf8')
        for (const m of source.matchAll(/\.delete\(contacts\)|DELETE FROM "?contacts"?(?!_)\b/g)) {
          // The nearest enclosing named function or method above the match.
          const before = source.slice(0, m.index)
          const fns = [...before.matchAll(/(?:async\s+function\s+|^\s+async\s+)(\w+)\s*\(/gm)]
          out.push(`${path.relative(WORKER_ROOT, full)}:${fns.at(-1)?.[1] ?? '?'}`)
        }
      }
    }
  }
  walk(WORKER_ROOT)
  return out.sort()
}

/** The tables the migration deletes from, in statement order. */
function migrationDeletes(): string[] {
  const sql = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '')
  return [...sql.matchAll(/DELETE FROM "(\w+)"/g)].map((m) => m[1])
}

describe('a contact hard delete reaches every table that names the contact', () => {
  it('CONTACT_DEPENDENT_TABLES is exactly the schema tables that name a contact without a cascading foreign key', () => {
    expect([...CONTACT_DEPENDENT_TABLES].sort()).toEqual(dependentsWithoutCascade())
  })

  it('hardDeleteContacts deletes each of them, in order, and then the contact', () => {
    expect(serviceDeletes()).toEqual([...CONTACT_DEPENDENT_TABLES, 'contacts'])
  })

  it('nothing else deletes contact rows: every delete goes through hardDeleteContacts, except purgeHub', () => {
    // purgeHub removes a whole hub, and hub-purge-coverage.test.ts holds it to every hub table.
    expect(contactDeletesInWorker()).toEqual(['services/contacts.ts:hardDeleteContacts', 'services/hubs.ts:purgeHub'])
  })

  it('the migration deletes the same tables in the same order, and then the contacts', () => {
    expect(migrationDeletes()).toEqual([...CONTACT_DEPENDENT_TABLES, 'contacts'])
  })
})
