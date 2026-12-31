/**
 * The migration that moves Signal contacts to a hash only the notifier can make (#2137).
 *
 * The hashes stored before it were made with a key the server holds, so none may survive it,
 * and none may be written after it by a previous-release pod still running. The tables the
 * notifier left in the app's schema go too, once it has its own; where it still uses this
 * schema, only the hashes in its audit log do. Run through the real runner, against databases
 * built by every migration before it: one with the runner's ledger and one from before it had one.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { requireDatabaseUrl } from '../helpers/database-url'
import { migrate as migrateNotifier } from '../../../../signal-notifier/src/db/migrate'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const MIGRATIONS = path.join(REPO_ROOT, 'drizzle', 'migrations')
const TARGET = '20261230231059_signal_contacts_notifier_hash.sql'

const DATABASE_URL = requireDatabaseUrl()
const TIMEOUT_MS = 180_000

const PUBKEY = 'a'.repeat(64)
const scratch = mkdtempSync(path.join(tmpdir(), 'signal-hash-'))

const adminSql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} })
const databases: Array<{ name: string; sql: postgres.Sql }> = []

/** A database of its own, empty or a copy of `template`, dropped at the end. */
async function createDatabase(template = 'template1'): Promise<{ name: string; sql: postgres.Sql; url: string }> {
  const name = `signal_hash_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  await adminSql.unsafe(`CREATE DATABASE ${name} TEMPLATE ${template}`)
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {} })
  databases.push({ name, sql })
  return { name, sql, url: url.toString() }
}

function migrate(url: string, dir: string): string {
  const r = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: url, LLAMENOS_MIGRATIONS_DIR: dir },
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
  })
  if (r.status !== 0) throw new Error(`migrations failed (exit ${r.status}):\n${r.stdout}${r.stderr}`)
  return r.stdout + r.stderr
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
const previousReleaseUpsert = (sql: postgres.Sql) => sql`
  INSERT INTO user_signal_contacts (user_pubkey, identifier_hash, identifier_ciphertext, identifier_type)
  VALUES (${PUBKEY}, ${OLD_HASH}, 'cipher', 'phone')
  ON CONFLICT (user_pubkey) DO UPDATE SET identifier_hash = ${OLD_HASH}`

const leftoverTables = async (sql: postgres.Sql) =>
  (await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'signal\\_%' ORDER BY 1`)
    .map((r) => r.tablename)
    .filter((name) => name === 'signal_identifiers' || name === 'signal_audit_log')

/** The tables of a notifier of the previous release, in the app's schema, with a row in each. */
async function previousNotifierTables(sql: postgres.Sql): Promise<void> {
  await sql`CREATE TABLE signal_identifiers (hash text PRIMARY KEY)`
  await sql`CREATE TABLE signal_audit_log (id serial PRIMARY KEY, action text, identifier_hash text, success text, error_message text, metadata text, created_at timestamptz DEFAULT now())`
  await sql`INSERT INTO signal_identifiers VALUES (${OLD_HASH})`
  await sql`INSERT INTO signal_audit_log (action, identifier_hash, success) VALUES ('notify', ${OLD_HASH}, 'true')`
}

const before = migrationsDir('before', (file) => file < TARGET)
const through = migrationsDir('through', (file) => file <= TARGET)

/** The release before TARGET, with a registered contact. Built once; each case upgrades a copy. */
let template: string

beforeAll(async () => {
  const { name, sql, url } = await createDatabase()
  migrate(url, before)
  await sql`INSERT INTO users (pubkey) VALUES (${PUBKEY})`
  await previousReleaseUpsert(sql)
  expect(await sql`SELECT identifier_hash FROM user_signal_contacts`).toEqual([{ identifier_hash: OLD_HASH }])
  // A database with a session open cannot be copied.
  await sql.end()
  template = name
}, TIMEOUT_MS)

async function previousRelease(): Promise<{ sql: postgres.Sql; upgrade: () => string }> {
  const { sql, url } = await createDatabase(template)
  // Up to TARGET and no further: a later release drops the column these tests write.
  return { sql, upgrade: () => migrate(url, through) }
}

afterAll(async () => {
  for (const { name, sql } of databases) {
    await sql.end()
    await adminSql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  }
  await adminSql.end()
  rmSync(scratch, { recursive: true, force: true })
}, TIMEOUT_MS)

describe('migration: Signal contacts move to a hash the server cannot compute', () => {
  let sql: postgres.Sql

  beforeAll(async () => {
    const db = await previousRelease()
    sql = db.sql
    // What a notifier that has moved to its own schema left behind.
    await sql`CREATE SCHEMA signal_notifier`
    await previousNotifierTables(sql)
    expect(await leftoverTables(sql)).toEqual(['signal_audit_log', 'signal_identifiers'])
    db.upgrade()
  }, TIMEOUT_MS)

  it('erases every hash the server made, and leaves the contact unregistered', async () => {
    expect(await sql`SELECT identifier_hash, notifier_hash FROM user_signal_contacts`)
      .toEqual([{ identifier_hash: null, notifier_hash: null }])
  })

  it('accepts a registration from the previous release and keeps no hash from it', async () => {
    await previousReleaseUpsert(sql)
    await sql`DELETE FROM user_signal_contacts`
    await previousReleaseUpsert(sql)
    expect(await sql`SELECT identifier_hash FROM user_signal_contacts`).toEqual([{ identifier_hash: null }])
  })

  it('keeps the hash the notifier issued', async () => {
    await sql`UPDATE user_signal_contacts SET notifier_hash = 'issued'`
    expect(await sql`SELECT notifier_hash FROM user_signal_contacts`).toEqual([{ notifier_hash: 'issued' }])
  })

  it('drops the tables the notifier left in the app schema', async () => {
    expect(await leftoverTables(sql)).toEqual([])
  })
})

describe('migration: a database from before the runner kept a ledger', () => {
  it('erases every hash the server made', async () => {
    const { sql, upgrade } = await previousRelease()
    await sql`DROP TABLE llamenos_schema_migrations`
    expect(upgrade()).toMatch(/catch-up/i)
    expect(await sql`SELECT identifier_hash, notifier_hash FROM user_signal_contacts`)
      .toEqual([{ identifier_hash: null, notifier_hash: null }])
  }, TIMEOUT_MS)
})

describe('migration: a notifier that still uses the app schema', () => {
  const auditHashes = (sql: postgres.Sql) => sql`SELECT action, identifier_hash FROM signal_audit_log`

  it('keeps its audit log, without the hashes the server made', async () => {
    const { sql, upgrade } = await previousRelease()
    await previousNotifierTables(sql)
    upgrade()
    expect(await leftoverTables(sql)).toEqual(['signal_audit_log'])
    expect(await auditHashes(sql)).toEqual([{ action: 'notify', identifier_hash: null }])
  }, TIMEOUT_MS)

  it('leaves the hashes the notifier issued, when the notifier was upgraded first', async () => {
    const { sql, upgrade } = await previousRelease()
    await previousNotifierTables(sql)
    await migrateNotifier(sql)
    expect(await auditHashes(sql)).toEqual([{ action: 'notify', identifier_hash: null }])
    await sql`INSERT INTO signal_audit_log (action, identifier_hash, success) VALUES ('register', 'issued', 'true')`
    upgrade()
    expect(await auditHashes(sql)).toEqual([
      { action: 'notify', identifier_hash: null },
      { action: 'register', identifier_hash: 'issued' },
    ])
  }, TIMEOUT_MS)
})
