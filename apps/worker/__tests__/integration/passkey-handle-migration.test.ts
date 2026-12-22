/**
 * The migration that gives passkeys a stored user handle (20261222020714, #3946).
 *
 * A passkey registered before it carries the old handle and can never sign in again, so the
 * migration deletes it rather than leave a member a dead entry. It keeps the column the release
 * being replaced still writes (`webauthn_challenges.allowed_cred_ids`). Run through the real
 * runner, against a database built by every migration before it.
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
const TARGET = '20261222020714_webauthn_user_handle.sql'

const DATABASE_URL = requireDatabaseUrl()
const TIMEOUT_MS = 180_000

const DB_NAME = `passkey_handle_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const PUBKEY = 'a'.repeat(64)
const scratch = mkdtempSync(path.join(tmpdir(), 'passkey-handle-'))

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

beforeAll(async () => {
  await adminSql.unsafe(`CREATE DATABASE ${DB_NAME}`)
  migrate(migrationsDir('before', (file) => file < TARGET))
  sql = postgres(dbUrl.toString(), { max: 1, onnotice: () => {} })

  // A member as the previous release leaves them: two passkeys under the old handle.
  await sql`INSERT INTO users (pubkey) VALUES (${PUBKEY})`
  for (const id of ['old-passkey-1', 'old-passkey-2']) {
    await sql`INSERT INTO webauthn_credentials (credential_id, pubkey, public_key) VALUES (${id}, ${PUBKEY}, 'key')`
  }
  // Up to TARGET and no further: a later release drops the column the last test writes.
  migrate(migrationsDir('through', (file) => file <= TARGET))
}, TIMEOUT_MS)

afterAll(async () => {
  await sql?.end()
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  await adminSql.end()
  rmSync(scratch, { recursive: true, force: true })
}, TIMEOUT_MS)

describe('migration 20261222020714: passkeys move to a stored random user handle', () => {
  it('leaves a member none of the passkeys registered under the old handle, and keeps the member', async () => {
    expect(await sql`SELECT credential_id FROM webauthn_credentials`).toHaveLength(0)
    const members = await sql`SELECT pubkey, webauthn_user_handle FROM users`
    expect(members.map((m) => [m.pubkey, m.webauthn_user_handle])).toEqual([[PUBKEY, null]])
  })

  it('accepts a passkey registered after it', async () => {
    await sql`INSERT INTO webauthn_credentials (credential_id, pubkey, public_key) VALUES ('new-passkey', ${PUBKEY}, 'key')`
    const rows = await sql`SELECT credential_id FROM webauthn_credentials WHERE pubkey = ${PUBKEY}`
    expect(rows.map((r) => r.credential_id)).toEqual(['new-passkey'])
  })

  it('still takes a sign-in challenge from both the previous release and this one', async () => {
    await sql`INSERT INTO webauthn_challenges (challenge_id, challenge, allowed_cred_ids) VALUES ('previous', 'c', 'id-1,id-2')`
    await sql`INSERT INTO webauthn_challenges (challenge_id, challenge) VALUES ('current', 'c')`
    const rows = await sql`SELECT challenge_id, allowed_cred_ids FROM webauthn_challenges ORDER BY challenge_id`
    expect(rows.map((r) => [r.challenge_id, r.allowed_cred_ids])).toEqual([['current', null], ['previous', 'id-1,id-2']])
  })
})
