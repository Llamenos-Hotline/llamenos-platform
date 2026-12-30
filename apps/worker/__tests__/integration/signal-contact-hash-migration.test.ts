/**
 * The migration that moves Signal contacts to a hash only the notifier can make (#2137).
 *
 * The hashes stored before it were made with a key the server holds, so none may survive it,
 * and none may be written after it by a previous-release pod still running. The tables the
 * notifier left in the app's schema go too, once it has its own. Run through the real runner,
 * against a database built by every migration before it.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { requireDatabaseUrl } from '../helpers/database-url'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const MIGRATIONS = path.join(REPO_ROOT, 'drizzle', 'migrations')
const TARGET = '20261230231059_signal_contacts_notifier_hash.sql'

const DATABASE_URL = requireDatabaseUrl()
const TIMEOUT_MS = 180_000

const DB_NAME = `signal_hash_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const PUBKEY = 'a'.repeat(64)
const scratch = mkdtempSync(path.join(tmpdir(), 'signal-hash-'))

const dbUrl = new URL(DATABASE_URL)
dbUrl.pathname = `/${DB_NAME}`

const adminSql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} })
let sql: postgres.Sql

function migrate(dir: string): void {
  const r = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: dbUrl.toString(), LLAMENOS_MIGRATIONS_DIR: dir },
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
  })
  if (r.status !== 0) throw new Error(`migrations failed (exit ${r.status}):\n${r.stdout}${r.stderr}`)
}

/** A scratch copy of the migrations directory holding only the `.sql` files `include` accepts. */
function migrationsDir(name: string, include: (file: string) => boolean): string {
  const dir = path.join(scratch, name)
  cpSync(MIGRATIONS, dir, {
    recursive: true,
    filter: (src) => !src.endsWith('.sql') || include(path.basename(src)),
  })
  return dir
}

const OLD_HASH = 'f'.repeat(64)

/** A registration as the previous release writes it. */
const previousReleaseUpsert = () => sql`
  INSERT INTO user_signal_contacts (user_pubkey, identifier_hash, identifier_ciphertext, identifier_type)
  VALUES (${PUBKEY}, ${OLD_HASH}, 'cipher', 'phone')
  ON CONFLICT (user_pubkey) DO UPDATE SET identifier_hash = ${OLD_HASH}`

const leftoverTables = async () =>
  (await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'signal\\_%' ORDER BY 1`)
    .map((r) => r.tablename)
    .filter((name) => name === 'signal_identifiers' || name === 'signal_audit_log')

beforeAll(async () => {
  await adminSql.unsafe(`CREATE DATABASE ${DB_NAME}`)
  migrate(migrationsDir('before', (file) => file < TARGET))
  sql = postgres(dbUrl.toString(), { max: 1, onnotice: () => {} })
  await sql`INSERT INTO users (pubkey) VALUES (${PUBKEY})`
  await previousReleaseUpsert()
  expect(await sql`SELECT identifier_hash FROM user_signal_contacts`).toEqual([{ identifier_hash: OLD_HASH }])

  // What a notifier that has moved to its own schema left behind.
  await sql`CREATE SCHEMA signal_notifier`
  await sql`CREATE TABLE signal_identifiers (hash text PRIMARY KEY)`
  await sql`CREATE TABLE signal_audit_log (id serial PRIMARY KEY)`
  expect(await leftoverTables()).toEqual(['signal_audit_log', 'signal_identifiers'])

  // Up to TARGET and no further: a later release drops the column these tests write.
  migrate(migrationsDir('through', (file) => file <= TARGET))
}, TIMEOUT_MS)

afterAll(async () => {
  await sql?.end()
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  await adminSql.end()
  rmSync(scratch, { recursive: true, force: true })
}, TIMEOUT_MS)

describe('migration: Signal contacts move to a hash the server cannot compute', () => {
  it('erases every hash the server made, and leaves the contact unregistered', async () => {
    expect(await sql`SELECT identifier_hash, notifier_hash FROM user_signal_contacts`)
      .toEqual([{ identifier_hash: null, notifier_hash: null }])
  })

  it('accepts a registration from the previous release and keeps no hash from it', async () => {
    await previousReleaseUpsert()
    await sql`DELETE FROM user_signal_contacts`
    await previousReleaseUpsert()
    expect(await sql`SELECT identifier_hash FROM user_signal_contacts`).toEqual([{ identifier_hash: null }])
  })

  it('keeps the hash the notifier issued', async () => {
    await sql`UPDATE user_signal_contacts SET notifier_hash = 'issued'`
    expect(await sql`SELECT notifier_hash FROM user_signal_contacts`).toEqual([{ notifier_hash: 'issued' }])
  })

  it('drops the tables the notifier left in the app schema', async () => {
    expect(await leftoverTables()).toEqual([])
  })
})
