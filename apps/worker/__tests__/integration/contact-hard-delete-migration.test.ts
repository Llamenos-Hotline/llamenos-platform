/**
 * The migration that ends contact soft deletes (20261201114623, #2186) deletes what hangs off a
 * soft-deleted contact, not only the contact.
 *
 * `contact_relationships`, `group_members` and `case_contacts` have no foreign key to contacts,
 * so a bare `DELETE FROM contacts` orphans their rows for good: the relationship type and its
 * sealed notes, the group membership and the case link stay, and with the contact row gone no
 * join can attribute them to it again. The migration must delete them the way
 * `hardDeleteContacts` does (the unit guard `contact-hard-delete-coverage.test.ts` holds the two
 * to one list); this test runs it, through the real runner, against a database built by every
 * migration before it and seeded the way the previous release left contacts.
 *
 * The last test drops each of the migration's child deletes in turn and requires this test's
 * check to catch the leftovers, so the check cannot pass vacuously.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { requireDatabaseUrl } from '../helpers/database-url'
import { CONTACT_DEPENDENT_TABLES } from '../../services/contacts'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const MIGRATIONS = path.join(REPO_ROOT, 'drizzle', 'migrations')
const TARGET = '20261201114623_retention_limits_deletion_pending_hard_delete_contacts.sql'
const TARGET_SQL = readFileSync(path.join(MIGRATIONS, TARGET), 'utf8')
const BREAKPOINT = '--> statement-breakpoint'

const DATABASE_URL = requireDatabaseUrl()
const TIMEOUT_MS = 180_000

const databases: string[] = []
const scratchDirs: string[] = []
let template = ''

function databaseUrlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

async function withDb<T>(name: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(databaseUrlFor(name), { max: 1, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

async function admin<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

async function newDatabase(from?: string): Promise<string> {
  const name = `contact_hd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  await admin((sql) => sql.unsafe(`CREATE DATABASE ${name}${from ? ` TEMPLATE ${from}` : ''}`))
  databases.push(name)
  return name
}

/** A scratch migrations directory: every migration before TARGET, plus TARGET as `targetSql` (omitted when null). */
function migrationsDir(targetSql: string | null): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'contact-hd-'))
  scratchDirs.push(dir)
  cpSync(MIGRATIONS, dir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src)
      return !base.endsWith('.sql') || base < TARGET
    },
  })
  if (targetSql !== null) writeFileSync(path.join(dir, TARGET), targetSql)
  return dir
}

function migrate(name: string, dir: string): void {
  const r = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrlFor(name), LLAMENOS_MIGRATIONS_DIR: dir },
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
  })
  if (r.status !== 0) throw new Error(`migrations failed (exit ${r.status}):\n${r.stdout}${r.stderr}`)
}

/**
 * Run TARGET (as `targetSql`) on a copy of the seeded pre-migration database and read it with
 * `inspect`. The copy is dropped as soon as it has been read, so teardown never has a backlog.
 */
async function afterTarget<T>(targetSql: string, inspect: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const db = await newDatabase(template)
  try {
    migrate(db, migrationsDir(targetSql))
    return await withDb(db, inspect)
  } finally {
    await admin((sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`))
    databases.splice(databases.indexOf(db), 1)
  }
}

// ---------------------------------------------------------------------------
// The state the previous release leaves: soft deletes, merges, and orphans
// ---------------------------------------------------------------------------

const HUB = 'hub-contact-hd'
const LIVE_1 = 'contact-live-1'
const LIVE_2 = 'contact-live-2'
/** Bulk-deleted by the old code: `deleted_at` set, everything hanging off it left in place. */
const DELETED = 'contact-deleted'
/** Merged into LIVE_1 by the old merge, which moved relationships and memberships but not case links. */
const MERGED = 'contact-merged'
/** Merged into MERGED before MERGED was merged into LIVE_1. */
const MERGED_CHAIN = 'contact-merged-chain'
/** Merged into DELETED, whose own soft delete leaves the chain with no live end. */
const MERGED_DEAD_END = 'contact-merged-dead-end'
/** A contact the old single `delete` removed, leaving its case link (it never deleted those). */
const GONE = 'contact-gone'

async function seed(sql: postgres.Sql): Promise<void> {
  const contact = (id: string, deleted: boolean, mergedInto: string | null = null) =>
    sql`INSERT INTO contacts (id, hub_id, encrypted_summary, deleted_at, merged_into_id)
        VALUES (${id}, ${HUB}, 'sealed', ${deleted ? new Date() : null}, ${mergedInto})`
  await contact(LIVE_1, false)
  await contact(LIVE_2, false)
  await contact(DELETED, true)
  await contact(MERGED, true, LIVE_1)
  await contact(MERGED_CHAIN, true, MERGED)
  await contact(MERGED_DEAD_END, true, DELETED)

  const rel = (id: string, a: string, b: string) =>
    sql`INSERT INTO contact_relationships (id, hub_id, contact_id_a, contact_id_b, relationship_type, encrypted_notes, created_by)
        VALUES (${id}, ${HUB}, ${a}, ${b}, 'family', 'sealed-notes', 'x')`
  await rel('rel-live', LIVE_1, LIVE_2)
  await rel('rel-deleted-a', DELETED, LIVE_2)
  await rel('rel-deleted-b', LIVE_1, DELETED)
  await rel('rel-gone', GONE, LIVE_1)

  const group = (id: string, members: string[]) => sql.begin(async (tx) => {
    await tx`INSERT INTO affinity_groups (id, hub_id, encrypted_details, member_count, created_by)
             VALUES (${id}, ${HUB}, 'sealed', ${members.length}, 'x')`
    for (const m of members) await tx`INSERT INTO group_members (group_id, contact_id) VALUES (${id}, ${m})`
  })
  await group('group-mixed', [LIVE_1, DELETED, GONE])
  await group('group-live', [LIVE_2])

  const kase = (id: string, linked: string[]) => sql.begin(async (tx) => {
    await tx`INSERT INTO case_records (id, hub_id, encrypted_summary, contact_count, created_by)
             VALUES (${id}, ${HUB}, 'sealed', ${linked.length}, 'x')`
    for (const [i, c] of linked.entries()) {
      await tx`INSERT INTO case_contacts (case_id, contact_id, added_by, added_at)
               VALUES (${id}, ${c}, 'x', ${new Date(Date.UTC(2026, 0, 1 + i))})`
    }
  })
  await kase('case-both', [LIVE_1, MERGED])
  await kase('case-merged', [MERGED])
  await kase('case-chain', [MERGED_CHAIN])
  await kase('case-two-merged', [MERGED, MERGED_CHAIN])
  await kase('case-dead-end', [MERGED_DEAD_END])
  await kase('case-deleted', [DELETED, LIVE_2])
  await kase('case-gone', [GONE])
}

// ---------------------------------------------------------------------------
// What the migration must leave
// ---------------------------------------------------------------------------

/**
 * Every row, in every table a hard delete must reach, that names a contact which is not live:
 * a soft-deleted contact or one with no row at all. The contact-id columns are read from the
 * catalog, not listed here.
 */
async function rowsNamingNoLiveContact(sql: postgres.Sql): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const table of CONTACT_DEPENDENT_TABLES) {
    const columns = (await sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table} AND column_name ~ '(^|_)contact_id(_[ab])?$'
    `).map((r) => r.column_name as string)
    expect(columns.length, `${table} has no contact column`).toBeGreaterThan(0)
    const notLive = columns
      .map((c) => `NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = t."${c}" AND c.deleted_at IS NULL)`)
      .join(' OR ')
    const [{ n }] = await sql.unsafe(`SELECT count(*)::int AS n FROM "${table}" t WHERE ${notLive}`)
    out[table] = n as number
  }
  return out
}

const NONE = Object.fromEntries(CONTACT_DEPENDENT_TABLES.map((t) => [t, 0]))

beforeAll(async () => {
  template = await newDatabase()
  migrate(template, migrationsDir(null))
  await withDb(template, seed)
  // The seed really is the leftover-producing state the migration has to clean.
  const before = await withDb(template, rowsNamingNoLiveContact)
  for (const table of CONTACT_DEPENDENT_TABLES) expect(before[table], table).toBeGreaterThan(0)
}, TIMEOUT_MS)

afterAll(async () => {
  await admin(async (sql) => {
    for (const name of databases.splice(0)) await sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  })
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}, TIMEOUT_MS)

describe('migration 20261201114623: a soft-deleted contact is hard-deleted with what hangs off it', () => {
  it('leaves no relationship, group membership or case link naming a contact that is not live', async () => {
    await afterTarget(TARGET_SQL, async (sql) => {
      expect(await rowsNamingNoLiveContact(sql)).toEqual(NONE)

      const contacts = (await sql`SELECT id FROM contacts ORDER BY id`).map((r) => r.id)
      expect(contacts).toEqual([LIVE_1, LIVE_2])

      const relationships = (await sql`SELECT id FROM contact_relationships ORDER BY id`).map((r) => r.id)
      expect(relationships).toEqual(['rel-live'])

      const members = await sql`SELECT group_id, contact_id FROM group_members ORDER BY group_id, contact_id`
      expect(members.map((m) => `${m.group_id}:${m.contact_id}`)).toEqual([`group-live:${LIVE_2}`, `group-mixed:${LIVE_1}`])
      const groups = await sql`SELECT id, member_count FROM affinity_groups ORDER BY id`
      expect(groups.map((g) => `${g.id}:${g.member_count}`)).toEqual(['group-live:1', 'group-mixed:1'])
    })
  }, TIMEOUT_MS)

  it("hands a merged contact's case links to the live contact it was merged into, as mergeContacts does", async () => {
    await afterTarget(TARGET_SQL, async (sql) => {
      const links = await sql`SELECT case_id, contact_id FROM case_contacts ORDER BY case_id, contact_id`
      expect(links.map((l) => `${l.case_id}:${l.contact_id}`)).toEqual([
        `case-both:${LIVE_1}`, // already named the survivor: one link, not two
        `case-chain:${LIVE_1}`, // followed MERGED_CHAIN -> MERGED -> LIVE_1
        `case-deleted:${LIVE_2}`,
        `case-merged:${LIVE_1}`,
        `case-two-merged:${LIVE_1}`, // two merged contacts, one survivor: one link
      ])
      // Every count matches the links that remain: case-dead-end and case-gone lose theirs.
      const counts = await sql`
        SELECT r.id, r.contact_count, (SELECT count(*)::int FROM case_contacts l WHERE l.case_id = r.id) AS links
        FROM case_records r ORDER BY r.id`
      for (const c of counts) expect(c.contact_count, c.id).toBe(c.links)
      expect(counts.map((c) => `${c.id}:${c.contact_count}`)).toEqual([
        'case-both:1', 'case-chain:1', 'case-dead-end:0', 'case-deleted:1', 'case-gone:0', 'case-merged:1', 'case-two-merged:1',
      ])
    })
  }, TIMEOUT_MS)

  // One test per child delete: each runs the migration once, like every other test in this file,
  // so each mutation has the whole budget and a failure names the delete it was about.
  it.each([...CONTACT_DEPENDENT_TABLES])(
    'needs its %s delete: dropping it leaves rows the check above catches',
    async (table) => {
      const statements = TARGET_SQL.split(BREAKPOINT)
      const index = statements.findIndex((s) => s.includes(`DELETE FROM "${table}"`))
      expect(index, `the migration has no delete for ${table}`).toBeGreaterThan(-1)
      const mutated = statements.filter((_, i) => i !== index).join(BREAKPOINT)
      const left = await afterTarget(mutated, rowsNamingNoLiveContact)
      expect(left[table], `dropping the ${table} delete went unnoticed`).toBeGreaterThan(0)
    },
    TIMEOUT_MS,
  )

  it('has at least one child delete to mutate (an empty list would collect no test above)', () => {
    expect(CONTACT_DEPENDENT_TABLES.length).toBeGreaterThan(0)
  })
})
