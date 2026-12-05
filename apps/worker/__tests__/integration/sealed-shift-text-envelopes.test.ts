/**
 * #2820 (follow-up to #2819): the database refuses a sealed shift field whose ciphertext
 * lands without its envelopes.
 *
 * `encrypted_reason` / `encrypted_note` hold hex ciphertext whose content key is wrapped
 * only in `reason_envelopes` / `note_envelopes`. A ciphertext with no envelopes is
 * unreadable by every reader, and is the shape the pre-#2819 release wrote a typed
 * string in. The server already refuses it at the schema (400) and the read mapping
 * answers `null`; these CHECKs are the layer under that, so a raw INSERT or UPDATE that
 * skips the service fails too.
 *
 * Real PostgreSQL, in an isolated schema built from the Drizzle declarations, so a
 * mocked `db` cannot stand in for the constraint.
 */

// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { requireDatabaseUrl } from '../helpers/database-url'
import { createSchemaTables, insertTestHub } from '../helpers/schema-ddl'

const DATABASE_URL = requireDatabaseUrl()
const TEST_SCHEMA = `test_sealed_shift_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const HUB = 'hub-sealed-shift'
const CIPHERTEXT = 'a1b2c3d4e5f6'
const ENVELOPES = [{ pubkey: 'ab'.repeat(32), enc: 'cd'.repeat(32), ct: 'ef'.repeat(48) }]

let adminSql: ReturnType<typeof postgres>
let sql: ReturnType<typeof postgres>
let db: Database

beforeAll(async () => {
  adminSql = postgres(DATABASE_URL, { max: 1 })
  await createSchemaTables(adminSql, TEST_SCHEMA, [schema.hubs, schema.shiftOverrides, schema.userAvailabilityBlocks])
  sql = postgres(DATABASE_URL, { max: 2, connection: { search_path: TEST_SCHEMA } })
  db = drizzle({ client: sql, schema }) as unknown as Database
  await insertTestHub(db, HUB)
})

afterAll(async () => {
  await adminSql`DROP SCHEMA IF EXISTS ${adminSql(TEST_SCHEMA)} CASCADE`
  await adminSql.end()
  await sql.end()
})

const override = (id: string, over: Partial<typeof schema.shiftOverrides.$inferInsert>) => ({
  id,
  hubId: HUB,
  date: '2026-12-24',
  type: 'cancel',
  createdBy: 'pk-admin',
  ...over,
})

const block = (id: string, over: Partial<typeof schema.userAvailabilityBlocks.$inferInsert>) => ({
  id,
  hubId: HUB,
  userPubkey: 'pk-volunteer',
  startDate: '2026-12-24',
  endDate: '2026-12-26',
  ...over,
})

/** The constraint violation is on the cause, not on the wrapping drizzle query error. */
async function violation(run: Promise<unknown>): Promise<{ code?: string; constraint_name?: string }> {
  try {
    await run
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause ?? err
    return cause as { code?: string; constraint_name?: string }
  }
  throw new Error('expected a CHECK violation, the write succeeded')
}

describe('shift_overrides.encrypted_note requires note_envelopes', () => {
  it('refuses ciphertext inserted with no envelopes', async () => {
    const err = await violation(db.insert(schema.shiftOverrides).values(override('ov-bare', { encryptedNote: CIPHERTEXT })))
    expect(err.code).toBe('23514')
    expect(err.constraint_name).toBe('shift_overrides_note_sealed')
  })

  it('refuses an update that strips the envelopes from a sealed note', async () => {
    await db.insert(schema.shiftOverrides).values(override('ov-sealed', { encryptedNote: CIPHERTEXT, noteEnvelopes: ENVELOPES }))
    const err = await violation(sql`UPDATE shift_overrides SET note_envelopes = NULL WHERE id = 'ov-sealed'`)
    expect(err.constraint_name).toBe('shift_overrides_note_sealed')
  })

  it('admits a sealed note and an override with no note at all', async () => {
    await db.insert(schema.shiftOverrides).values(override('ov-none', { date: '2026-12-25' }))
    const rows = await sql`SELECT id FROM shift_overrides WHERE id IN ('ov-sealed', 'ov-none') ORDER BY id`
    expect(rows.map((r) => r.id)).toEqual(['ov-none', 'ov-sealed'])
  })
})

describe('user_availability_blocks.encrypted_reason requires reason_envelopes', () => {
  it('refuses ciphertext inserted with no envelopes', async () => {
    const err = await violation(db.insert(schema.userAvailabilityBlocks).values(block('blk-bare', { encryptedReason: CIPHERTEXT })))
    expect(err.code).toBe('23514')
    expect(err.constraint_name).toBe('user_availability_blocks_reason_sealed')
  })

  it('refuses an update that strips the envelopes from a sealed reason', async () => {
    await db.insert(schema.userAvailabilityBlocks).values(block('blk-sealed', { encryptedReason: CIPHERTEXT, reasonEnvelopes: ENVELOPES }))
    const err = await violation(sql`UPDATE user_availability_blocks SET reason_envelopes = NULL WHERE id = 'blk-sealed'`)
    expect(err.constraint_name).toBe('user_availability_blocks_reason_sealed')
  })

  it('admits a sealed reason and a block with no reason at all', async () => {
    await db.insert(schema.userAvailabilityBlocks).values(block('blk-none', {}))
    const rows = await sql`SELECT id FROM user_availability_blocks WHERE id IN ('blk-sealed', 'blk-none') ORDER BY id`
    expect(rows.map((r) => r.id)).toEqual(['blk-none', 'blk-sealed'])
  })
})

describe('the migration', () => {
  const MIGRATION = readFileSync(
    path.resolve(__dirname, '../../../../drizzle/migrations/20261205113150_sealed_shift_text_requires_envelopes.sql'),
    'utf8',
  )

  it('scrubs a bare ciphertext row and then adds both CHECKs, on a database the CHECKs are not yet on', async () => {
    // The previous release's tables: the declared ones with the two CHECKs taken off.
    const scratch = `${TEST_SCHEMA}_mig`
    await createSchemaTables(adminSql, scratch, [schema.hubs, schema.shiftOverrides, schema.userAvailabilityBlocks])
    try {
      await adminSql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${scratch}"`)
        await tx.unsafe(`ALTER TABLE shift_overrides DROP CONSTRAINT shift_overrides_note_sealed`)
        await tx.unsafe(`ALTER TABLE user_availability_blocks DROP CONSTRAINT user_availability_blocks_reason_sealed`)
        await tx.unsafe(`INSERT INTO hubs (id, name, slug, created_by) VALUES ('h', 'h', 'h', 'x')`)
        await tx.unsafe(
          `INSERT INTO shift_overrides (id, hub_id, date, type, created_by, encrypted_note, note_envelopes) VALUES
           ('bare', 'h', '2026-12-24', 'cancel', 'x', 'aa', NULL), ('ok', 'h', '2026-12-25', 'cancel', 'x', 'bb', '[]'::jsonb)`,
        )
        await tx.unsafe(
          `INSERT INTO user_availability_blocks (id, hub_id, user_pubkey, start_date, end_date, encrypted_reason, reason_envelopes) VALUES
           ('bare', 'h', 'pk', '2026-12-24', '2026-12-24', 'aa', NULL), ('ok', 'h', 'pk', '2026-12-25', '2026-12-25', 'bb', '[]'::jsonb)`,
        )
        for (const statement of MIGRATION.split('--> statement-breakpoint')) await tx.unsafe(statement)
        const overrides = await tx.unsafe(`SELECT id, encrypted_note FROM shift_overrides ORDER BY id`)
        const blocks = await tx.unsafe(`SELECT id, encrypted_reason FROM user_availability_blocks ORDER BY id`)
        expect(overrides.map((r) => [r.id, r.encrypted_note])).toEqual([['bare', null], ['ok', 'bb']])
        expect(blocks.map((r) => [r.id, r.encrypted_reason])).toEqual([['bare', null], ['ok', 'bb']])
      })
    } finally {
      await adminSql.unsafe(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`)
    }
  })
})
