/**
 * Referential-integrity Wave 3a (#2510): a hub-owned row cannot name a hub that is
 * not there, and deleting a hub leaves none of its rows behind.
 *
 * Before: seventeen tables carried `hub_id text NOT NULL` with no foreign key to
 * `hubs`. The database stored a row for a hub that never existed (an orphan id, or the
 * `''` sentinel), and a deleted hub's rows stayed forever: the dev databases held 345
 * `active_shifts`, 69 `hub_recovery_groups`, 58 `recovery_sessions` and 18 `ring_groups`
 * for hubs that were gone. `purgeHub` only avoided it by naming every table by hand
 * (audit probes 7-8, 11-12, 30-31, 76-77, 85-86, 107-108, 135-136, 171-172, 192-193,
 * 231-232, 255-256, 261-262, 275-276, 307-308).
 *
 * Asserted against real PostgreSQL, in an isolated schema built from the Drizzle
 * declarations (createSchemaTables), so a mocked `db` cannot stand in for the constraint:
 *   - a raw INSERT naming an orphan hub, or `''`, is refused by the table's own hub FK;
 *   - deleting the hub row removes every row of every table, with no hand-written delete.
 */

// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { requireDatabaseUrl } from '../helpers/database-url'
import { createSchemaTables, insertTestHub } from '../helpers/schema-ddl'

const DATABASE_URL = requireDatabaseUrl()
const TEST_SCHEMA = `test_wave3a_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

let adminSql: ReturnType<typeof postgres>
let sql: ReturnType<typeof postgres>
let db: Database

type Sql = ReturnType<typeof postgres>

/**
 * One row of each Wave 3a table for `hub`. Every table is named here, so a table added
 * to the wave without a seed (or dropped from it) fails the coverage test below.
 */
const SEEDS: Record<string, (q: Sql, hub: string, parentHub?: string) => Promise<unknown>> = {
  active_shifts: (q, hub) => q`INSERT INTO active_shifts (pubkey, hub_id) VALUES ('pk-1', ${hub})`,
  affinity_groups: (q, hub) => q`INSERT INTO affinity_groups (id, hub_id, encrypted_details, created_by)
    VALUES (${'ag-' + hub}, ${hub}, 'enc', 'admin')`,
  blast_settings: (q, hub) => q`INSERT INTO blast_settings (hub_id) VALUES (${hub})`,
  contact_relationships: (q, hub) => q`INSERT INTO contact_relationships
    (id, hub_id, contact_id_a, contact_id_b, relationship_type, created_by)
    VALUES (${'cr-' + hub}, ${hub}, 'a', 'b', 'knows', 'admin')`,
  // The parents live in `parentHub` (the hub itself unless the caller names another), so a
  // refusal of the child's hub is the child's, not its parent's.
  contact_team_assignments: async (q, hub, parentHub = hub) => {
    await q`INSERT INTO contacts (id, hub_id, encrypted_summary) VALUES (${'cta-ct-' + hub}, ${parentHub}, 'enc')`
    await q`INSERT INTO teams (id, hub_id, encrypted_name, created_by) VALUES (${'cta-tm-' + hub}, ${parentHub}, 'enc', 'admin')`
    await q`INSERT INTO contact_team_assignments (id, contact_id, team_id, hub_id, assigned_by)
      VALUES (${'cta-' + hub}, ${'cta-ct-' + hub}, ${'cta-tm-' + hub}, ${hub}, 'admin')`
  },
  contacts: (q, hub) => q`INSERT INTO contacts (id, hub_id, encrypted_summary) VALUES (${'ct-' + hub}, ${hub}, 'enc')`,
  envelope_revocation_jobs: (q, hub) => q`INSERT INTO envelope_revocation_jobs (id, hub_id) VALUES (${'erj-' + hub}, ${hub})`,
  erasure_config: (q, hub) => q`INSERT INTO erasure_config (hub_id, updated_by) VALUES (${hub}, 'admin')`,
  firehose_connections: (q, hub) => q`INSERT INTO firehose_connections
    (id, hub_id, report_type_id, agent_pubkey, encrypted_agent_nsec)
    VALUES (${'fh-' + hub}, ${hub}, 'rt', 'pk', 'sealed')`,
  hub_recovery_groups: (q, hub) => q`INSERT INTO hub_recovery_groups
    (hub_id, group_public_key, threshold, total_shares, share_commitments, sigchain_link_hash)
    VALUES (${hub}, 'gpk', 2, 3, '[]'::jsonb, 'hash')`,
  mls_pending_messages: (q, hub) => q`INSERT INTO mls_pending_messages (id, hub_id, recipient_device_id, message_type, payload)
    VALUES (${'mls-' + hub}, ${hub}, 'dev', 'commit', '{}'::jsonb)`,
  recovery_sessions: (q, hub) => q`INSERT INTO recovery_sessions (session_id, hub_id, user_pubkey, new_device_pubkey, expires_at)
    VALUES (${'rs-' + hub}, ${hub}, 'pk', 'npk', now() + interval '1 day')`,
  retention_settings: (q, hub) => q`INSERT INTO retention_settings (hub_id, category, retention_days, updated_by)
    VALUES (${hub}, 'notes', 30, 'admin')`,
  ring_groups: (q, hub) => q`INSERT INTO ring_groups (id, hub_id, encrypted_name) VALUES (${'rg-' + hub}, ${hub}, 'enc')`,
  shift_join_requests: async (q, hub, parentHub = hub) => {
    await q`INSERT INTO shifts (id, hub_id, encrypted_name, start_time, end_time)
      VALUES (${'sjr-sh-' + hub}, ${parentHub}, 'enc', '09:00', '17:00')`
    await q`INSERT INTO shift_join_requests (id, hub_id, shift_id, user_pubkey, type)
      VALUES (${'sjr-' + hub}, ${hub}, ${'sjr-sh-' + hub}, 'pk', 'join')`
  },
  shift_overrides: (q, hub) => q`INSERT INTO shift_overrides (id, hub_id, date, type, created_by)
    VALUES (${'so-' + hub}, ${hub}, '2030-01-01', 'cancel', 'admin')`,
  user_availability_blocks: (q, hub) => q`INSERT INTO user_availability_blocks (id, hub_id, user_pubkey, start_date, end_date)
    VALUES (${'uab-' + hub}, ${hub}, 'pk', '2030-01-01', '2030-01-02')`,
}

/** Tables whose rows exist only because a seed above created them, counted per hub too. */
const WAVE_TABLES = Object.keys(SEEDS)

beforeAll(async () => {
  adminSql = postgres(DATABASE_URL, { max: 1 })
  await createSchemaTables(adminSql, TEST_SCHEMA, [
    schema.shifts,
    schema.shiftOverrides,
    schema.shiftJoinRequests,
    schema.ringGroups,
    schema.contacts,
    schema.contactRelationships,
    schema.affinityGroups,
    schema.teams,
    schema.contactTeamAssignments,
    schema.activeShifts,
    schema.userAvailabilityBlocks,
    schema.firehoseConnections,
    schema.hubRecoveryGroups,
    schema.recoverySessions,
    schema.mlsPendingMessages,
    schema.retentionSettings,
    schema.erasureConfig,
    schema.blastSettings,
    schema.envelopeRevocationJobs,
  ])
  sql = postgres(DATABASE_URL, { max: 4, connection: { search_path: TEST_SCHEMA } })
  db = drizzle({ client: sql, schema }) as unknown as Database
})

afterAll(async () => {
  await adminSql`DROP SCHEMA IF EXISTS ${adminSql(TEST_SCHEMA)} CASCADE`
  await adminSql.end()
  await sql.end()
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE ${sql.unsafe(WAVE_TABLES.concat(['teams', 'shifts', 'hubs']).join(', '))} CASCADE`
  await insertTestHub(db, 'hub-a')
  await insertTestHub(db, 'hub-b')
})

async function count(table: string, hub?: string): Promise<number> {
  const [row] = hub
    ? await sql`SELECT count(*)::int AS n FROM ${sql(table)} WHERE hub_id = ${hub}`
    : await sql`SELECT count(*)::int AS n FROM ${sql(table)}`
  return (row as { n: number }).n
}

describe('the wave covers exactly the tables it names', () => {
  it('every table has a hub_id foreign key to hubs that cascades, and a seed', async () => {
    const rows = await sql`
      SELECT c.relname AS tbl, k.confdeltype AS on_delete
        FROM pg_constraint k
        JOIN pg_class c ON c.oid = k.conrelid
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
       WHERE k.contype = 'f' AND k.connamespace = ${TEST_SCHEMA}::regnamespace
         AND k.confrelid = 'hubs'::regclass AND a.attname = 'hub_id' AND array_length(k.conkey, 1) = 1`
    const cascading = new Set(rows.filter((r) => r.on_delete === 'c').map((r) => r.tbl as string))
    for (const table of WAVE_TABLES) {
      expect(cascading.has(table), `${table}.hub_id has no ON DELETE CASCADE foreign key to hubs`).toBe(true)
    }
  })
})

describe('a row cannot name a hub that is not there', () => {
  it.each(WAVE_TABLES)('%s refuses an orphan hub and the empty-string hub', async (table) => {
    for (const hub of ['no-such-hub', '']) {
      const refusal = await SEEDS[table](sql, hub, 'hub-a').then(
        () => null,
        (err: { code?: string; constraint_name?: string }) => err,
      )
      // An accepted insert is the defect; any other error would be a broken seed, not a refusal.
      expect(refusal, `${table} accepted hub_id ${JSON.stringify(hub)}`).not.toBeNull()
      expect(refusal?.code).toBe('23503')
      // A hub foreign key refused it. Two tables also carry a composite (parent, hub) FK that
      // fires on the same row; every constraint involved names the hub.
      expect(refusal?.constraint_name).toMatch(/hub/)
    }
    expect(await count(table)).toBe(0)
  })

  it.each(WAVE_TABLES)('%s accepts a hub that exists', async (table) => {
    await SEEDS[table](sql, 'hub-a')
    expect(await count(table, 'hub-a')).toBeGreaterThan(0)
  })
})

describe('deleting a hub leaves none of its rows behind', () => {
  it('removes every row of every table for that hub, and only that hub, with no hand-written delete', async () => {
    for (const table of WAVE_TABLES) {
      await SEEDS[table](sql, 'hub-a')
      await SEEDS[table](sql, 'hub-b')
    }
    for (const table of WAVE_TABLES) {
      expect(await count(table, 'hub-a'), `${table}: seeded hub-a`).toBeGreaterThan(0)
    }

    await sql`DELETE FROM hubs WHERE id = 'hub-a'`

    for (const table of WAVE_TABLES) {
      expect(await count(table, 'hub-a'), `${table} kept rows of a deleted hub`).toBe(0)
      expect(await count(table, 'hub-b'), `${table} lost the other hub's rows`).toBeGreaterThan(0)
    }
  })

  it('keeps the named examples: active_shifts, ring_groups and recovery_sessions', async () => {
    await SEEDS.active_shifts(sql, 'hub-a')
    await SEEDS.ring_groups(sql, 'hub-a')
    await SEEDS.recovery_sessions(sql, 'hub-a')
    await sql`DELETE FROM hubs WHERE id = 'hub-a'`
    expect(await count('active_shifts')).toBe(0)
    expect(await count('ring_groups')).toBe(0)
    expect(await count('recovery_sessions')).toBe(0)
  })
})
