/**
 * Server startup initialisation (#1138) — boots the real entry point.
 *
 * Every other test path reaches initialisation through `/api/test-reset` or the
 * sample seeder, both of which call `ensureInit` themselves. Production has
 * neither, so a fresh deployment came up with no settings row, no roles and no
 * admin — ADMIN_PUBKEY was inert. These tests boot `src/server/index.ts` as a
 * subprocess against a freshly migrated, never-seeded database and inspect what
 * the boot alone left behind. Initialisation now runs on every boot, so they
 * also pin that a reboot never overwrites what an operator has changed.
 *
 * Each test gets its own database, dropped on teardown.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { ed25519 } from '@noble/curves/ed25519.js'
import { DEFAULT_ROLES } from '@shared/permissions'
import { bytesToHex } from '@shared/encoding'
import { requireDatabaseUrl } from '../helpers/database-url'

const REPO_ROOT = path.resolve(__dirname, '../../../..')

const DATABASE_URL = requireDatabaseUrl()

const ADMIN_PUBKEY = 'c'.repeat(64)
/**
 * The admin's X25519 HPKE recipient key. `validateConfig` (apps/worker/lib/
 * config.ts) refuses to start a server that has ADMIN_PUBKEY without it, and
 * refuses one where the two are equal — an Ed25519 signing key is not an HPKE
 * recipient, and envelopes sealed to it are undecryptable forever. So any boot
 * that configures an admin must configure both, exactly as a real deployment
 * does. Nothing here decrypts anything, so the value only has to be distinct
 * and well-formed.
 */
const ADMIN_DECRYPTION_PUBKEY = 'd'.repeat(64)
const BOOT_TIMEOUT_MS = 60_000

// BAN_HASH_KEY reaches the server only as a secret file; BAN_HASH_KEY_FILE points
// this boot at a scratch one, exactly as a deployment mounts /run/secrets/ban-hash-key.
const SECRET_DIR = mkdtempSync(path.join(tmpdir(), 'startup-init-secrets-'))
const BAN_HASH_KEY_FILE = path.join(SECRET_DIR, 'ban-hash-key')
writeFileSync(BAN_HASH_KEY_FILE, `${'e'.repeat(64)}\n`)
const MESSAGING_HASH_KEY_FILE = path.join(SECRET_DIR, 'messaging-hash-key')
writeFileSync(MESSAGING_HASH_KEY_FILE, `${'f'.repeat(64)}\n`)
afterAll(() => rmSync(SECRET_DIR, { recursive: true, force: true }))

const createdDatabases: string[] = []

function databaseUrlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

/** Create an empty database and apply every migration — nothing seeded. */
async function freshMigratedDatabase(): Promise<string> {
  const name = `boot_init_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`)
  } finally {
    await admin.end()
  }
  createdDatabases.push(name)

  const url = databaseUrlFor(name)
  const migrate = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: url },
    encoding: 'utf-8',
    timeout: BOOT_TIMEOUT_MS,
  })
  if (migrate.status !== 0) {
    throw new Error(`migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)
  }
  return url
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') {
        srv.close()
        reject(new Error('could not allocate a port'))
        return
      }
      srv.close(() => resolve(address.port))
    })
  })
}

/**
 * Boot the production entry point, wait until it serves, then shut it down.
 *
 * Serving begins only after the module's top-level awaits resolve, so a
 * response proves the whole startup sequence has run. `--no-env-file` keeps the
 * repo's `.env` out: the server sees exactly the environment given here, plus
 * `extraEnv`. `whileServing` runs against the live server before shutdown.
 * Resolves to everything the server wrote to stdout and stderr.
 */
async function bootServer(
  databaseUrl: string,
  adminPubkey: string | undefined,
  opts: { extraEnv?: Record<string, string>; whileServing?: (base: string) => Promise<void> } = {},
): Promise<string> {
  const port = await freePort()
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    DATABASE_URL: databaseUrl,
    PORT: String(port),
    HMAC_SECRET: 'a'.repeat(64),
    SERVER_SECRET: 'b'.repeat(64),
    SERVER_KEK: 'c'.repeat(64),
    BAN_HASH_KEY_FILE,
    MESSAGING_HASH_KEY_FILE,
    HOTLINE_NAME: 'Boot Test',
    ENVIRONMENT: 'production',
    WEBHOOK_BASE_URL: 'https://boot-test.invalid',
    CORS_ALLOWED_ORIGINS: 'https://app.boot-test.invalid',
    // Production refuses to boot without an allowlist posture (#1622); these
    // tests are about startup ordering, not the control, so opt out explicitly.
    WEBHOOK_IP_ALLOWLIST: 'disabled',
    // Blob storage is constructed at boot but never contacted by these tests.
    STORAGE_ENDPOINT: 'http://127.0.0.1:1',
    STORAGE_ACCESS_KEY: 'boot-test',
    STORAGE_SECRET_KEY: 'boot-test',
  }
  if (adminPubkey) {
    env.ADMIN_PUBKEY = adminPubkey
    env.ADMIN_DECRYPTION_PUBKEY = ADMIN_DECRYPTION_PUBKEY
  }
  Object.assign(env, opts.extraEnv)
  if (process.env.LLAMENOS_CRYPTO_LIB) env.LLAMENOS_CRYPTO_LIB = process.env.LLAMENOS_CRYPTO_LIB

  // Own process group: `bun` may be a version-manager shim that does not forward
  // signals to the real server, so shutdown signals the whole group.
  const child = spawn('bun', ['--no-env-file', 'src/server/index.ts'], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  const pid = child.pid
  if (pid === undefined) throw new Error('failed to spawn the server')
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  let exitCode: number | null | undefined
  // 'close', not 'exit': it fires once both pipes are drained, so `output` is whole.
  const exited = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      exitCode = code
      resolve()
    })
  })

  try {
    const deadline = Date.now() + BOOT_TIMEOUT_MS
    for (;;) {
      if (exitCode !== undefined) {
        throw new Error(`server exited (code ${exitCode}) before serving:\n${output}`)
      }
      if (Date.now() > deadline) {
        throw new Error(`server did not start serving within ${BOOT_TIMEOUT_MS}ms:\n${output}`)
      }
      const live = await fetch(`http://127.0.0.1:${port}/api/health/live`).catch(() => null)
      if (live?.ok) {
        await opts.whileServing?.(`http://127.0.0.1:${port}`)
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  } finally {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      // group already gone
    }
    await exited
    await waitForPortClosed(port)
  }
  return output
}

/** The server exits only after its shutdown handler; a reboot must not overlap it. */
async function waitForPortClosed(port: number): Promise<void> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  while (Date.now() < deadline) {
    const open = await fetch(`http://127.0.0.1:${port}/api/health/live`).then(() => true, () => false)
    if (!open) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`server on port ${port} did not shut down`)
}

async function withDb<T>(databaseUrl: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(databaseUrl, { max: 1 })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

// Teardown gets an explicit budget rather than vitest's 10s default: vitest
// runs test FILES in parallel, so this DROP DATABASE competes with whatever
// other integration file is hammering the same Postgres, and a forced drop
// there routinely takes longer than 10s. The tests themselves already pass —
// only the cleanup was timing out, turning a green run red.
afterEach(async () => {
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    for (const name of createdDatabases.splice(0)) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    }
  } finally {
    await admin.end()
  }
}, BOOT_TIMEOUT_MS)

const DEFAULT_ROLE_IDS = DEFAULT_ROLES.map((r) => r.id).sort()

/** The server's structured log lines announcing a seeded role reset. */
function resetLines(output: string): Record<string, unknown>[] {
  return output
    .split('\n')
    .filter((line) => line.includes('Seeded role reset to its template'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function seededRoleResets(sql: postgres.Sql) {
  const rows = await sql<{ hub_id: string | null; actor_pubkey: string; details: unknown }[]>`
    SELECT hub_id, actor_pubkey, details FROM audit_log WHERE action = 'seededRoleReset' ORDER BY seq`
  return [...rows]
}

describe('server startup: one role per secret', () => {
  it('refuses to boot without the ban-hash-key secret file', async () => {
    const url = await freshMigratedDatabase()
    await expect(
      bootServer(url, undefined, { extraEnv: { BAN_HASH_KEY_FILE: path.join(SECRET_DIR, 'absent') } }),
    ).rejects.toThrow(/ban-hash-key/)
  }, BOOT_TIMEOUT_MS * 2)

  it('refuses to boot without the messaging-hash-key secret file', async () => {
    const url = await freshMigratedDatabase()
    await expect(
      bootServer(url, undefined, { extraEnv: { MESSAGING_HASH_KEY_FILE: path.join(SECRET_DIR, 'absent') } }),
    ).rejects.toThrow(/messaging-hash-key/)
  }, BOOT_TIMEOUT_MS * 2)

  it('refuses MESSAGING_HASH_KEY as an environment variable even with the file present', async () => {
    const url = await freshMigratedDatabase()
    await expect(
      bootServer(url, undefined, { extraEnv: { MESSAGING_HASH_KEY: 'e'.repeat(64) } }),
    ).rejects.toThrow(/must not be set as an environment variable/)
  }, BOOT_TIMEOUT_MS * 2)

  it('refuses BAN_HASH_KEY as an environment variable even with the file present', async () => {
    const url = await freshMigratedDatabase()
    await expect(
      bootServer(url, undefined, { extraEnv: { BAN_HASH_KEY: 'f'.repeat(64) } }),
    ).rejects.toThrow(/must not be set as an environment variable/)
  }, BOOT_TIMEOUT_MS * 2)

  it('refuses to boot when HMAC_SECRET and SERVER_KEK are one value', async () => {
    const url = await freshMigratedDatabase()
    await expect(
      bootServer(url, undefined, { extraEnv: { SERVER_KEK: 'a'.repeat(64) } }),
    ).rejects.toThrow(/identical/)
  }, BOOT_TIMEOUT_MS * 2)
})

describe('server startup: the ban list and the ban key agree (#2829)', () => {
  const REPLACED_KEY_FILE = path.join(SECRET_DIR, 'ban-hash-key-replaced')
  writeFileSync(REPLACED_KEY_FILE, `${'9'.repeat(64)}\n`)

  it('moves bans the new digest cannot match to the re-entry list, then refuses a replaced key unless it is acknowledged', async () => {
    const url = await freshMigratedDatabase()
    // What the HMAC-era release left behind: a 64-hex digest and no recorded key.
    await withDb(url, (sql) => sql`
      INSERT INTO bans (id, hub_id, phone_hash, banned_by, banned_at)
      VALUES ('legacy', NULL, ${'1a'.repeat(32)}, ${ADMIN_PUBKEY}, '2026-10-02T12:00:00Z')`)

    await bootServer(url, ADMIN_PUBKEY)
    await withDb(url, async (sql) => {
      expect(await sql`SELECT 1 FROM bans`).toHaveLength(0)
      const reentries = await sql<{ encrypted_reason: string | null; cause: string }[]>`SELECT encrypted_reason, cause FROM ban_reentries`
      expect(reentries).toEqual([{ encrypted_reason: null, cause: 'digest-scheme' }])
    })

    // A restart with the same key is quiet.
    await bootServer(url, ADMIN_PUBKEY)

    // The key file was lost and regenerated: the server will not serve a ban list that matches nothing.
    const replaced = { extraEnv: { BAN_HASH_KEY_FILE: REPLACED_KEY_FILE } }
    const refusal = await bootServer(url, ADMIN_PUBKEY, replaced).then(() => null, (e: unknown) => e as Error)
    expect(refusal?.message).toMatch(/BAN_HASH_KEY is not the key the stored bans were made under/)
    const fingerprint = refusal?.message.match(/BAN_KEY_REPLACED_ACK=([0-9a-f]+)/)?.[1]
    expect(fingerprint).toMatch(/^[0-9a-f]{128}$/)

    // The operator names the new key's fingerprint: the replacement is deliberate.
    await bootServer(url, ADMIN_PUBKEY, { extraEnv: { ...replaced.extraEnv, BAN_KEY_REPLACED_ACK: fingerprint! } })
    await bootServer(url, ADMIN_PUBKEY, replaced)
  }, BOOT_TIMEOUT_MS * 5)
})

describe('server startup: which secrets the data was made under (#2176)', () => {
  it('serves on a changed secret, says so at every boot, and keeps the original fingerprint until it is acknowledged', async () => {
    const url = await freshMigratedDatabase()
    const recorded = () => withDb(url, async (sql) =>
      Object.fromEntries((await sql<{ secret: string; fingerprint: string; unacknowledged_fingerprint: string | null }[]>`
        SELECT secret, fingerprint, unacknowledged_fingerprint FROM server_secret_checks`)
        .map((row) => [row.secret, [row.fingerprint, row.unacknowledged_fingerprint]])))

    expect(await bootServer(url, ADMIN_PUBKEY)).not.toContain("this database's data was made under")
    const first = await recorded()
    expect(Object.keys(first).sort()).toEqual(['HMAC_SECRET', 'MESSAGING_HASH_KEY', 'SERVER_KEK', 'SERVER_SECRET'])

    const changed = { HMAC_SECRET: '9a'.repeat(32) }
    let fingerprint = ''
    for (let boot = 0; boot < 2; boot++) {
      const output = await bootServer(url, ADMIN_PUBKEY, { extraEnv: changed })
      expect(output).toContain("SECURITY: HMAC_SECRET is not the value this database's data was made under")
      fingerprint = output.match(/SERVER_SECRETS_CHANGED_ACK=([0-9a-f]{64})/)?.[1] ?? ''
      expect(await recorded()).toEqual({ ...first, HMAC_SECRET: [first.HMAC_SECRET[0], fingerprint] })
    }

    // The value the log gave is the way out, and only for that change.
    const acknowledged = await bootServer(url, ADMIN_PUBKEY, { extraEnv: { ...changed, SERVER_SECRETS_CHANGED_ACK: fingerprint } })
    expect(acknowledged).toContain('the replacement of HMAC_SECRET was acknowledged')
    expect(await recorded()).toEqual({ ...first, HMAC_SECRET: [fingerprint, null] })
  }, BOOT_TIMEOUT_MS * 5)
})

describe('server startup initialisation', () => {
  it('a never-seeded database boots with the configured admin and the default roles', async () => {
    const url = await freshMigratedDatabase()

    await bootServer(url, ADMIN_PUBKEY)

    await withDb(url, async (sql) => {
      const admins = await sql<{ roles: string[]; active: boolean }[]>`
        SELECT roles, active FROM users WHERE pubkey = ${ADMIN_PUBKEY}`
      expect(admins).toHaveLength(1)
      expect(admins[0].roles).toContain('role-super-admin')
      expect(admins[0].active).toBe(true)

      const roles = await sql<{ id: string }[]>`SELECT id FROM roles ORDER BY id`
      expect(roles.map((r) => r.id)).toEqual(DEFAULT_ROLE_IDS)

      const settings = await sql<{ spam_settings: Record<string, unknown>; ivr_languages: string[] }[]>`
        SELECT spam_settings, ivr_languages FROM system_settings`
      expect(settings).toHaveLength(1)
      expect(Object.keys(settings[0].spam_settings).length).toBeGreaterThan(0)
      expect(settings[0].ivr_languages.length).toBeGreaterThan(0)
    })
  }, BOOT_TIMEOUT_MS * 3)

  it('without ADMIN_PUBKEY the roles are seeded but no user is created, leaving the bootstrap flow open', async () => {
    const url = await freshMigratedDatabase()

    await bootServer(url, undefined)

    await withDb(url, async (sql) => {
      const [{ count: userCount }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM users`
      expect(userCount).toBe(0)
      const roles = await sql<{ id: string }[]>`SELECT id FROM roles ORDER BY id`
      expect(roles.map((r) => r.id)).toEqual(DEFAULT_ROLE_IDS)
    })
  }, BOOT_TIMEOUT_MS * 3)

  it('rebooting preserves operator changes to settings, roles and the configured admin', async () => {
    const url = await freshMigratedDatabase()
    await bootServer(url, ADMIN_PUBKEY)

    const customSpam = { voiceCaptchaEnabled: true, rateLimitEnabled: false, maxCallsPerMinute: 9, blockDurationMinutes: 5 }
    await withDb(url, async (sql) => {
      await sql`UPDATE system_settings SET spam_settings = ${sql.json(customSpam)}, ivr_languages = ${['fr']}`
      await sql`UPDATE roles SET description = 'edited by operator' WHERE id = 'role-volunteer'`
      await sql`DELETE FROM roles WHERE id = 'role-reporter'`
      await sql`INSERT INTO roles (id, slug, permissions) VALUES ('role-custom', 'role-custom', ${['calls:read']})`
      // An admin deliberately deactivated the configured admin and gave it a second role.
      await sql`UPDATE users SET active = false, roles = ${['role-super-admin', 'role-volunteer']} WHERE pubkey = ${ADMIN_PUBKEY}`
    })

    await bootServer(url, ADMIN_PUBKEY)

    await withDb(url, async (sql) => {
      const [settings] = await sql<{ spam_settings: Record<string, unknown>; ivr_languages: string[] }[]>`
        SELECT spam_settings, ivr_languages FROM system_settings`
      expect(settings.spam_settings).toEqual(customSpam)
      expect(settings.ivr_languages).toEqual(['fr'])

      const roles = await sql<{ id: string; description: string }[]>`SELECT id, description FROM roles ORDER BY id`
      const roleIds = roles.map((r) => r.id)
      expect(roleIds).toContain('role-custom')
      expect(roleIds).not.toContain('role-reporter')
      expect(roles.find((r) => r.id === 'role-volunteer')?.description).toBe('edited by operator')

      const [admin] = await sql<{ roles: string[]; active: boolean }[]>`
        SELECT roles, active FROM users WHERE pubkey = ${ADMIN_PUBKEY}`
      expect(admin.active).toBe(false)
      expect(admin.roles).toEqual(['role-super-admin', 'role-volunteer'])
    })
  }, BOOT_TIMEOUT_MS * 4)

  it('rebooting brings each seeded role\'s permissions to this release\'s template, both ways', async () => {
    const url = await freshMigratedDatabase()
    await bootServer(url, ADMIN_PUBKEY)

    const template = (id: string) => DEFAULT_ROLES.find((r) => r.id === id)!.permissions
    // What an older release seeded: role-hub-admin before #3292 added recovery
    // (manage/view/approve), and a role-volunteer carrying a permission a
    // release has since taken away.
    const preRecovery = template('role-hub-admin').filter((p) => !p.startsWith('recovery:'))
    expect(preRecovery.length).toBeLessThan(template('role-hub-admin').length)
    const withdrawn = [...template('role-volunteer'), 'bans:create-platform']
    await withDb(url, async (sql) => {
      await sql`UPDATE roles SET permissions = ${preRecovery} WHERE id = 'role-hub-admin'`
      await sql`UPDATE roles SET permissions = ${withdrawn}, description = 'edited by operator' WHERE id = 'role-volunteer'`
      await sql`INSERT INTO roles (id, slug, permissions) VALUES ('role-custom', 'role-custom', ${['calls:read']})`
    })

    await bootServer(url, ADMIN_PUBKEY)

    await withDb(url, async (sql) => {
      const rows = await sql<{ id: string; permissions: string[]; description: string }[]>`
        SELECT id, permissions, description FROM roles ORDER BY id`
      const byId = new Map(rows.map((r) => [r.id, r]))
      for (const r of DEFAULT_ROLES) expect(byId.get(r.id)?.permissions, r.id).toEqual(r.permissions)
      expect(byId.get('role-hub-admin')?.permissions).toEqual(
        expect.arrayContaining(['recovery:manage', 'recovery:view', 'recovery:approve']),
      )
      expect(byId.get('role-volunteer')?.permissions).not.toContain('bans:create-platform')
      // Only permissions are a release's: the rest of a seeded row, and a custom role, are the operator's.
      expect(byId.get('role-volunteer')?.description).toBe('edited by operator')
      expect(byId.get('role-custom')?.permissions).toEqual(['calls:read'])
    })
  }, BOOT_TIMEOUT_MS * 4)

  it('resets a seeded role edited in the database, and audits and logs exactly what differed', async () => {
    const url = await freshMigratedDatabase()
    const firstBoot = await bootServer(url, ADMIN_PUBKEY)
    // Seeding is not a reset: nothing differed.
    expect(resetLines(firstBoot)).toEqual([])

    const template = (id: string) => DEFAULT_ROLES.find((r) => r.id === id)!.permissions
    const [withheld, ...kept] = template('role-volunteer')
    await withDb(url, async (sql) => {
      expect(await seededRoleResets(sql)).toEqual([])
      // An operator's edit made behind the server's back: one permission taken away, two granted.
      await sql`UPDATE roles SET permissions = ${[...kept, 'bans:create-platform', 'system:manage-hubs']}
        WHERE id = 'role-volunteer'`
      // The same set in another order grants nothing different, so it is not a change.
      await sql`UPDATE roles SET permissions = ${[...template('role-hub-admin')].reverse()} WHERE id = 'role-hub-admin'`
    })

    const reset = { roleId: 'role-volunteer', added: [withheld], removed: ['bans:create-platform', 'system:manage-hubs'] }
    const secondBoot = await bootServer(url, ADMIN_PUBKEY)

    await withDb(url, async (sql) => {
      const [row] = await sql<{ permissions: string[] }[]>`SELECT permissions FROM roles WHERE id = 'role-volunteer'`
      expect(row.permissions).toEqual(template('role-volunteer'))
      // One entry, on the platform chain, for the one role that changed.
      expect(await seededRoleResets(sql)).toEqual([{ hub_id: null, actor_pubkey: 'system', details: reset }])
    })
    expect(resetLines(secondBoot)).toHaveLength(1)
    expect(resetLines(secondBoot)[0]).toMatchObject({ level: 'warn', ...reset })

    // Nothing differs now, so the next boot writes and says nothing.
    const thirdBoot = await bootServer(url, ADMIN_PUBKEY)
    expect(resetLines(thirdBoot)).toEqual([])
    await withDb(url, async (sql) => {
      expect(await seededRoleResets(sql)).toHaveLength(1)
    })
  }, BOOT_TIMEOUT_MS * 4)

  it('refuses to boot when bringing a seeded role to its template would leave a hub with no admin', async () => {
    const url = await freshMigratedDatabase()
    await bootServer(url, ADMIN_PUBKEY)

    // A hub whose only admin holds that authority through an older release's
    // role-volunteer, edited to carry the admin minimum.
    const edited = [...DEFAULT_ROLES.find((r) => r.id === 'role-volunteer')!.permissions, 'settings:manage', 'notes:read-all']
    await withDb(url, async (sql) => {
      await sql`INSERT INTO hubs (id, name, slug, created_by) VALUES ('hub-strand', 'Strand', 'strand', ${ADMIN_PUBKEY})`
      await sql`UPDATE users SET hub_roles = ${sql.json([{ hubId: 'hub-strand', roleIds: ['role-volunteer'] }])} WHERE pubkey = ${ADMIN_PUBKEY}`
      await sql`UPDATE roles SET permissions = ${edited} WHERE id = 'role-volunteer'`
    })

    const refusal = await bootServer(url, ADMIN_PUBKEY).then(() => null, (e: unknown) => e as Error)
    expect(refusal?.message).toMatch(/Cannot bring seeded role role-volunteer to this release's permissions/)

    // Nothing was stripped: the hub keeps the admin it had.
    await withDb(url, async (sql) => {
      const [volunteer] = await sql<{ permissions: string[] }[]>`SELECT permissions FROM roles WHERE id = 'role-volunteer'`
      expect(volunteer.permissions).toEqual(edited)
    })
  }, BOOT_TIMEOUT_MS * 4)

  it('rebooting restores role-super-admin to the configured admin without discarding its other roles', async () => {
    const url = await freshMigratedDatabase()
    await bootServer(url, ADMIN_PUBKEY)
    await withDb(url, async (sql) => {
      await sql`UPDATE users SET roles = ${['role-volunteer']} WHERE pubkey = ${ADMIN_PUBKEY}`
    })

    await bootServer(url, ADMIN_PUBKEY)

    await withDb(url, async (sql) => {
      const [admin] = await sql<{ roles: string[] }[]>`SELECT roles FROM users WHERE pubkey = ${ADMIN_PUBKEY}`
      expect(admin.roles).toEqual(['role-volunteer', 'role-super-admin'])
    })
  }, BOOT_TIMEOUT_MS * 4)
})

/**
 * The shipped entry point on an environment that is NOT on the `/api/test-*`
 * allowlist (`ENVIRONMENT=demo`), with the dev flag and a strong secret set
 * anyway. Nothing may mint, reveal or register a sample identity there, and the
 * destructive reset must 404.
 *
 * #1604 narrowed what this covers, and that is the point of keeping it.
 * `ENVIRONMENT=demo` used to be the one environment demo mode was *for*, and
 * `isMockTelephonyAllowed` accepted it; the dev-surface allowlist is
 * `['development', 'staging']` and never did. So the removal made this host
 * strictly less capable, and the rail asserts the narrower result rather than
 * the mode's old one. Two of the endpoints it used to probe
 * (`GET /api/config/demo/credentials`, `POST /api/demo/reset`) no longer exist
 * and are not asserted 404 here — a 404 for an absent route would pass forever
 * for the wrong reason.
 */
describe('sample identities on the shipped entry point, off the allowlist', () => {
  // >= MIN_DEPLOYED_SECRET_LENGTH so the refusal under test is the ENVIRONMENT
  // allowlist, not the secret-length check. lib/config.ts refuses to START with
  // DEV_ROUTES_ENABLED on a non-development environment and a short secret, so a
  // weak one here would never reach the route layer at all.
  const RESET_SECRET = 'b'.repeat(64)
  const adminSecret = ed25519.utils.randomSecretKey()
  const adminPubkey = bytesToHex(ed25519.getPublicKey(adminSecret))

  it('an off-allowlist deployment with the flag and a strong secret registers and reveals nothing', async () => {
    const url = await freshMigratedDatabase()
    const extraEnv = {
      ENVIRONMENT: 'demo',
      DEV_ROUTES_ENABLED: 'true',
      DEV_RESET_SECRET: RESET_SECRET,
    }
    await bootServer(url, adminPubkey, { extraEnv })

    await bootServer(url, adminPubkey, {
      extraEnv,
      whileServing: async (base) => {
        const devHeaders = { 'X-Test-Secret': RESET_SECRET, 'Content-Type': 'application/json' }
        expect((await fetch(`${base}/api/test-seed-sample`, { method: 'POST', headers: devHeaders, body: '{}' })).status).toBe(404)
        const identities = await fetch(`${base}/api/test-sample-identities`, { headers: devHeaders })
        expect(identities.status).toBe(404)
        expect(await identities.text()).not.toMatch(/seed/i)
        expect((await fetch(`${base}/api/test-reset`, { method: 'POST', headers: devHeaders })).status).toBe(404)
      },
    })

    await withDb(url, async (sql) => {
      const users = await sql<{ pubkey: string }[]>`SELECT pubkey FROM users`
      expect(users.map((u) => u.pubkey)).toEqual([adminPubkey])
    })
  }, BOOT_TIMEOUT_MS * 4)
})
