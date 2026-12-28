/**
 * A volunteer's identity never reaches the database in the clear (#2181) — the
 * defect checked the way the audit found it, against real PostgreSQL, Bun-native
 * driver, through the real worker app (`apps/worker/app.ts`) and real services.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/volunteer-identity-probe.test.ts
 *
 * A volunteer, an invite and a device are created through the API with probe
 * values generated for this run (a name, a phone, a push token, a VoIP token, a
 * device name, an invitee's name and phone), the volunteer is renamed and given a
 * new number, and then EVERY column of EVERY table in the database is searched for
 * each probe — as text, and as the hex a `bytea` column would render it in. A
 * check that one column is encrypted can pass while the value leaks into another
 * table; this one cannot. Everything the server logged while serving the requests
 * is searched too.
 *
 * It also proves the probe-free database is not a database that lost the values:
 * the API still answers each one where a client is entitled to it, and the
 * permission checks that guard those routes still refuse a member without them.
 *
 * Two things are stood in, and only these: the auth middleware's signature check
 * (the caller is named in a header and then loaded from the database, its
 * permissions resolved exactly as the real middleware does), and the crate's
 * verdict on the inviter's signed invite record, which needs a real hub chain
 * (hub-invite-signing.test.ts holds that one).
 *
 * Requires postgres at DATABASE_URL with migrations applied and the Rust crypto
 * library. Everything created here is removed on teardown.
 */
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { hubChainLinks, hubs, inviteCodes, users } from '../../db/schema'
import { createServices, type Services } from '../../services'
import type { AppEnv } from '../../types'
import { DEFAULT_ROLES, resolvePermissions, type Role } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { seedHubRolesCache } from '../helpers/hub-roles-cache'

const db = createDatabase(requireDatabaseUrl())
// The KEK the other integration-bun files seal under. `mock.module` is process-wide in
// bun, so another file's routes may be served by this file's auth stand-in (and this
// file's by theirs); both must open the same users.
const KEK = 'a'.repeat(64)
const HMAC = 'd'.repeat(64)

const rand = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('')
const digits = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => String(b % 10)).join('')
const hex = (lead: string) => `${lead}${rand}`.padEnd(64, '0')

const SUPER = hex('5a')
const VOLUNTEER = hex('7b')
const OUTSIDER = hex('8c')
const HUB = `hub-probe-${rand}`
const ANCHOR_HASH = 'a'.repeat(64)

/** Every value is generated for this run, so nothing that looks like live data is committed. */
const PROBE = {
  name: `Probename${rand}`,
  renamed: `Proberenamed${rand}`,
  phone: `+1555${digits(7)}`,
  newPhone: `+1555${digits(7)}`,
  pushToken: `probepush${rand}`,
  voipToken: `probevoip${rand}`,
  deviceName: `Probedevice${rand}`,
  inviteeName: `Probeinvitee${rand}`,
  inviteePhone: `+1555${digits(7)}`,
} as const

const ALL_ROLES: Role[] = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }))

const services: Services = createServices(db, { serverKek: KEK, hmacSecret: HMAC, env: { ADMIN_PUBKEY: SUPER } })
// The crate's verdict on the inviter's record needs a real hub chain; this file is
// about where the invitee's details land, not about who signed the invite.
const testServices = { ...services, hubChain: Object.create(services.hubChain, { verifyInvite: { value: async () => undefined } }) }

mock.module('../../middleware/auth', () => ({
  auth: async (c: { req: { header(n: string): string | undefined }; set(k: string, v: unknown): void; json(b: unknown, s: number): Response }, next: () => Promise<void>) => {
    const user = await services.identity.getUserInternal(c.req.header('x-test-pubkey') ?? '')
    if (!user) return c.json({ error: 'Authentication failed' }, 401)
    c.set('pubkey', user.pubkey)
    c.set('user', user)
    c.set('allRoles', ALL_ROLES)
    c.set('permissions', resolvePermissions(user.roles, ALL_ROLES))
    await next()
  },
}))
const { default: workerApp } = await import('../../app')

// `development` exempts the in-process requests from the rate limiter's per-IP buckets.
const ENV = { ENVIRONMENT: 'development', HMAC_SECRET: HMAC, SERVER_KEK: KEK, SERVER_SECRET: 'e'.repeat(64), ADMIN_PUBKEY: SUPER }

function app(): Hono<AppEnv> {
  const a = new Hono<AppEnv>()
  a.use('*', async (c, next) => {
    c.set('services', testServices as unknown as Services)
    await next()
  })
  a.route('/', workerApp as unknown as Hono<AppEnv>)
  return a
}

async function call(as: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app().request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-pubkey': as },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, ENV)
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) as Record<string, unknown> } catch { /* not JSON */ }
  return { status: res.status, json }
}

/** Everything the process wrote to the console while the requests were served. */
const logged: string[] = []
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const
const originalConsole = Object.fromEntries(consoleMethods.map(m => [m, console[m]])) as Record<(typeof consoleMethods)[number], (...args: unknown[]) => void>
function captureConsole(): void {
  for (const m of consoleMethods) {
    console[m] = (...args: unknown[]) => {
      logged.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      originalConsole[m](...args)
    }
  }
}
function releaseConsole(): void {
  for (const m of consoleMethods) console[m] = originalConsole[m]
}

/** Every base table in every non-system schema, quoted for a query. */
async function allTables(): Promise<string[]> {
  const rows = (await db.execute(sql`
    SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS t
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
  `)) as unknown as { t: string }[]
  return rows.map(r => r.t)
}

/**
 * Every table holding `needle` anywhere in any column: as text (a `to_jsonb` of the
 * row renders every column, arrays and jsonb included), and as the `\x…` hex a
 * `bytea` column renders the same bytes in.
 */
async function tablesHolding(needle: string, tables: readonly string[]): Promise<string[]> {
  const asHex = Buffer.from(needle, 'utf8').toString('hex')
  const hits: string[] = []
  for (const table of tables) {
    const rows = (await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sql.raw(table)} r
      WHERE strpos(to_jsonb(r)::text, ${needle}) > 0 OR strpos(lower(to_jsonb(r)::text), ${asHex}) > 0
    `)) as unknown as { n: number }[]
    if (rows[0].n > 0) hits.push(table)
  }
  return hits
}

/** The forms a phone could be stored in: E.164, and its digits without the `+`. */
const phoneForms = (phone: string) => [phone, phone.slice(1)]

let inviteCode = ''

beforeAll(async () => {
  await services.settingsBootstrap.ensureInit()
  await db.insert(users).values({ pubkey: SUPER, roles: ['role-super-admin'], encryptedSecretKey: '' })
  await db.insert(hubs).values({ id: HUB, name: HUB, slug: HUB, createdBy: SUPER })
  // A stored first link, for the invite's anchor to name (#3133).
  await db.insert(hubChainLinks).values({ hubId: HUB, seq: 1, prevHash: null, entryHash: ANCHOR_HASH, linkJson: {} })

  captureConsole()
  try {
    // The volunteer: created by an admin, then renamed and given a new number.
    const created = await call(SUPER, 'POST', '/api/users', {
      pubkey: VOLUNTEER, name: PROBE.name, phone: PROBE.phone, roleIds: ['role-volunteer'],
    })
    expect(created.status, JSON.stringify(created.json)).toBe(201)
    const updated = await call(SUPER, 'PATCH', `/api/users/${VOLUNTEER}`, { name: PROBE.renamed, phone: PROBE.newPhone })
    expect(updated.status, JSON.stringify(updated.json)).toBe(200)

    // Their device: registered by the volunteer, with push and VoIP tokens and a name.
    const device = await call(VOLUNTEER, 'POST', '/api/devices/register', {
      platform: 'android', pushToken: PROBE.pushToken, wakeKeyPublic: hex('3d'), deviceName: PROBE.deviceName,
    })
    expect(device.status, JSON.stringify(device.json)).toBe(204)
    const voip = await call(VOLUNTEER, 'POST', '/api/devices/voip-token', { platform: 'ios', voipToken: PROBE.voipToken })
    expect(voip.status, JSON.stringify(voip.json)).toBe(204)

    // An invite naming someone who has not accepted yet.
    inviteCode = crypto.randomUUID()
    const invite = await call(SUPER, 'POST', '/api/invites', {
      name: PROBE.inviteeName, phone: PROBE.inviteePhone, roleIds: ['role-volunteer'], hubId: HUB,
      anchor: { hub: HUB, seq: 1, hash: ANCHOR_HASH },
      code: inviteCode,
      inviterSignature: { inviterDevice: 'd'.repeat(64), inviterUserHead: { seq: 1, hash: 'e'.repeat(64) }, sig: 'f'.repeat(128) },
    })
    expect(invite.status, JSON.stringify(invite.json)).toBe(201)
  } finally {
    releaseConsole()
  }
})

afterAll(async () => {
  await db.delete(inviteCodes).where(inArray(inviteCodes.hubId, [HUB]))
  await db.execute(sql`DELETE FROM devices WHERE pubkey = ${VOLUNTEER}`)
  await db.execute(sql`DELETE FROM audit_log WHERE hub_id = ${HUB}`).catch(() => undefined)
  await db.execute(sql`DELETE FROM audit_chain_heads WHERE chain_key = ${HUB}`).catch(() => undefined)
  await db.delete(users).where(inArray(users.pubkey, [SUPER, VOLUNTEER, OUTSIDER]))
  await db.delete(hubChainLinks).where(inArray(hubChainLinks.hubId, [HUB]))
  await db.delete(hubs).where(inArray(hubs.id, [HUB]))
})

describe('a volunteer, a device and an invite created through the API (#2181)', () => {
  it('leave none of their probe values anywhere in the database', async () => {
    const tables = await allTables()
    expect(tables.length, 'found no tables to search').toBeGreaterThan(50)
    const found: Record<string, string[]> = {}
    const needles: Array<[string, string]> = [
      ['name', PROBE.name],
      ['renamed', PROBE.renamed],
      ...phoneForms(PROBE.phone).map((p): [string, string] => ['phone', p]),
      ...phoneForms(PROBE.newPhone).map((p): [string, string] => ['newPhone', p]),
      ['pushToken', PROBE.pushToken],
      ['voipToken', PROBE.voipToken],
      ['deviceName', PROBE.deviceName],
      ['inviteeName', PROBE.inviteeName],
      ...phoneForms(PROBE.inviteePhone).map((p): [string, string] => ['inviteePhone', p]),
    ]
    for (const [label, needle] of needles) {
      const hits = await tablesHolding(needle, tables)
      if (hits.length > 0) found[`${label} (${needle})`] = hits
    }
    expect(found).toEqual({})
  })

  it('the search itself finds a value that IS stored in the clear', async () => {
    // A search that cannot find anything proves nothing: the hub's own name is
    // stored in the clear, so it must be found, in `hubs`.
    expect(await tablesHolding(HUB, await allTables())).toContain('public.hubs')
  })

  it('and none of them in anything the server logged while serving the requests', () => {
    const all = logged.join('\n')
    for (const value of Object.values(PROBE)) {
      expect(all.includes(value), `the server logged ${value}`).toBe(false)
    }
  })
})

describe('the values are sealed, not lost: the API answers them where a client is entitled to them', () => {
  it('an admin reads the volunteer\'s current name and number', async () => {
    const res = await call(SUPER, 'GET', `/api/users/${VOLUNTEER}`)
    expect(res.status).toBe(200)
    expect(res.json.name).toBe(PROBE.renamed)
    expect(res.json.phone).toBe(PROBE.newPhone)
  })

  it('the volunteer reads their own name and number', async () => {
    const res = await call(VOLUNTEER, 'GET', '/api/auth/me')
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    expect(res.json.name).toBe(PROBE.renamed)
    expect(res.json.phone).toBe(PROBE.newPhone)
  })

  it('the volunteer lists their device by its name', async () => {
    const res = await call(VOLUNTEER, 'GET', '/api/devices')
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    const names = (res.json.devices as Array<{ deviceName: string | null }>).map(d => d.deviceName)
    expect(names).toContain(PROBE.deviceName)
  })

  it('the ring leg and the push send still get the number and the tokens', async () => {
    const { phones, unopenable } = await services.identity.openRingPhones([VOLUNTEER])
    expect(unopenable).toEqual([])
    expect(phones.get(VOLUNTEER)).toBe(PROBE.newPhone)
    expect((await services.identity.getDevices(VOLUNTEER)).devices.map(d => d.pushToken)).toContain(PROBE.pushToken)
    expect((await services.identity.getVoipTokens([VOLUNTEER])).devices.map(d => d.voipToken)).toContain(PROBE.voipToken)
  })

  it('an admin lists the invite with the invitee\'s name and number, and the public check names them', async () => {
    const res = await call(SUPER, 'GET', '/api/invites')
    expect(res.status).toBe(200)
    const mine = (res.json.invites as Array<{ code: string; name: string; phone: string }>).find(i => i.code === inviteCode)
    expect(mine?.name).toBe(PROBE.inviteeName)
    expect(mine?.phone).toBe(PROBE.inviteePhone)
    expect((await services.identity.validateInvite(inviteCode)).name).toBe(PROBE.inviteeName)
  })
})

describe('authorization still branches on permissions (#2181 changed no role storage)', () => {
  beforeAll(async () => {
    // A member of the hub whose roles grant no `users:read` / `users:update`.
    await services.identity.createUser({ pubkey: OUTSIDER, name: `Outsider${rand}`, phone: '', roleIds: [], encryptedSecretKey: '' })
    await seedHubRolesCache(db, { pubkey: OUTSIDER, hubId: HUB, roleIds: ['role-volunteer'] })
  })

  it('a member without users:read cannot read the volunteer\'s record', async () => {
    const res = await call(OUTSIDER, 'GET', `/api/users/${VOLUNTEER}`)
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.json)).not.toContain(PROBE.newPhone)
    expect(JSON.stringify(res.json)).not.toContain(PROBE.renamed)
  })

  it('a member without users:update cannot rename them', async () => {
    const res = await call(OUTSIDER, 'PATCH', `/api/users/${VOLUNTEER}`, { name: 'not allowed' })
    expect(res.status).toBe(403)
    expect((await services.identity.getUserInternal(VOLUNTEER))?.name).toBe(PROBE.renamed)
  })

  it('a member without invites permission cannot list the invitee', async () => {
    const res = await call(OUTSIDER, 'GET', '/api/invites')
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.json)).not.toContain(PROBE.inviteeName)
  })
})
