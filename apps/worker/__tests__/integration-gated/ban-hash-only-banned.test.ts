/**
 * #2182 (D2): the server keeps a hash of a number ONLY when that number is banned.
 *
 * Real services against real PostgreSQL, through the real routes, prove:
 *
 *  1. An ordinary (unbanned) caller leaves no hash behind. The call is registered
 *     exactly as the webhook path registers it (`startParallelRinging`), then every
 *     table is searched for the number and for every hash that could name it.
 *  2. A banned number matches at hub scope and at platform scope, and a hub's ban
 *     does not match in another hub.
 *  3. Promoting a hub ban to the platform needs the number again; a different
 *     number is refused, and the promoted ban then matches in every hub.
 *  6. Platform bans never receive the number (#2759): the test acts as a client,
 *     blinding the number, having the route evaluate it, and finalizing the digest.
 *  4. Banning a live caller opens the number from `caller_number_sealed`, and the
 *     sealed copy is gone once the call ends.
 *  5. The ban list carries a handle, a sealed reason and a date: no number, masked or not.
 *  7. A hub ban's reason is stored only as ciphertext sealed to the hub's admins (#2191): the
 *     plaintext is refused, no plaintext column exists, and a platform ban carries none.
 *
 * Requires postgres at DATABASE_URL. Own database, dropped on teardown.
 */
// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'
import '../mocks/llamenos-crypto-ffi'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import * as schema from '../../db/schema'
import { createServices, type Services } from '../../services'
import { ServiceError } from '../../services/service-error'
import { startParallelRinging } from '../../services/ringing'
import { banHash, callBanLookup, hashPhone } from '../../lib/crypto'
import { hubScope, PLATFORM_SCOPE } from '@shared/owner-scope'
import bansRoutes from '../../routes/bans'
import platformBansRoutes from '../../routes/platform-bans'
import callsRoutes from '../../routes/calls'
import type { AppEnv, Env } from '../../types'
import { freshHubDb } from './hub-shred-helpers'
import { banDigestBlind, banDigestFinalize } from '../../../../tests/mocks/ban-digest-mock'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const fresh = freshHubDb('ban_hash_only_banned')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const HMAC_SECRET = 'a'.repeat(64)
const SERVER_KEK = 'c'.repeat(64)
const BAN_HASH_KEY = 'e'.repeat(64)
// The transitional instance recipient stands in for the hub's admin reader set: a sealed
// ban reason must name an envelope addressed to it (`assertAdminCanRead`).
const ADMIN_RECIPIENT = 'ad'.repeat(32)
const ENV = { HMAC_SECRET, SERVER_KEK, BAN_HASH_KEY, ADMIN_DECRYPTION_PUBKEY: ADMIN_RECIPIENT } as unknown as Env

const ADMIN = 'ad'.repeat(32)
const VOLUNTEER = 'cd'.repeat(32)

const ORDINARY = '+15550100101'
const BANNED = '+15550100202'
const OTHER = '+15550100303'

/** A sealed ban reason in wire shape. The service stores it as given and never opens it. */
const sealed = (tag: string) => ({
  encryptedContent: Buffer.from(`sealed:${tag}`).toString('hex').padEnd(56, '0'),
  envelopes: [{ pubkey: ADMIN_RECIPIENT, enc: 'cd'.repeat(32), ct: 'ef'.repeat(48) }],
})

let services: Services

beforeAll(async () => {
  // The acting admin is a real account: an audit append for an actor with no user row is refused (#3672).
  await fresh.db.insert(schema.users).values([{ pubkey: ADMIN }, { pubkey: VOLUNTEER }]).onConflictDoNothing()
  services = createServices(fresh.db, {
    hmacSecret: HMAC_SECRET,
    serverKek: SERVER_KEK,
    env: { ENVIRONMENT: 'test', SERVER_SECRET: 'ab'.repeat(32) },
  })
})

/** A route app with the request context the auth/hub middleware would have set. */
function appFor(route: Hono<AppEnv>, mount: string, hubId?: string, pubkey = ADMIN) {
  const app = new Hono<AppEnv>()
  // As apps/worker/app.ts: a ServiceError is its own status.
  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ error: err.message }, err.status as 400 | 422 | 503)
    throw err
  })
  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', ['*'])
    c.set('services', services)
    c.set('allRoles', [])
    c.set('requestId', 'test-req')
    if (hubId !== undefined) c.set('hubId', hubId)
    c.env = ENV as unknown as AppEnv['Bindings']
    await next()
  })
  app.route(mount, route)
  return app
}

const post = (app: Hono<AppEnv>, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

/** A number's platform ban digest, computed as every client does: blind, evaluate, finalize. */
async function platformDigest(platform: Hono<AppEnv>, phone: string): Promise<string> {
  const blind = banDigestBlind(phone)
  const res = await post(platform, '/admin/bans/evaluate', { blindedElements: [blind.blindedElementHex] })
  expect(res.status).toBe(200)
  const { evaluatedElements } = await res.json() as { evaluatedElements: string[] }
  return banDigestFinalize(phone, blind.blindHex, evaluatedElements[0]!)
}

/** A number's digest under every scope (no `hubId` = the platform), for search and promote. */
async function scopedLookups(platform: Hono<AppEnv>, phone: string): Promise<{ hubId?: string; phoneHash: string }[]> {
  const blind = banDigestBlind(phone)
  const res = await post(platform, '/admin/bans/search/evaluate', { blindedElement: blind.blindedElementHex })
  expect(res.status).toBe(200)
  const { evaluations } = await res.json() as { evaluations: { hubId?: string; evaluatedElement: string }[] }
  return evaluations.map(({ hubId, evaluatedElement }) => {
    const phoneHash = banDigestFinalize(phone, blind.blindHex, evaluatedElement)
    return hubId === undefined ? { phoneHash } : { hubId, phoneHash }
  })
}

/** Every row of every table, as text — what a dump of the database would show. */
async function dumpDatabase(): Promise<string> {
  const tables = await fresh.raw<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  const parts: string[] = []
  for (const { table_name } of tables) {
    const rows = await fresh.raw.unsafe(`SELECT t::text AS row FROM "${table_name}" t`)
    for (const r of rows) parts.push(String(r.row))
  }
  return parts.join('\n')
}

/**
 * Whether `digits` is stored as a value of its own in `dump`.
 *
 * The last four digits of a number are a probe a database dump answers by chance:
 * the dump is every row of every table, so it carries the migration ledger's
 * microsecond timestamps and every generated UUID and hash, and any four-digit
 * string turns up in them often enough to fail a run in CI (it did, on unrelated
 * PRs). A last-4 leak is a column or a mask that holds those digits as its own
 * value (`,0202,` / `***0202`), so a match inside a longer token (a hash, a
 * timestamp, a UUID group, a fraction of a second) is not one.
 */
function holdsAsValue(dump: string, digits: string): boolean {
  const withoutUuids = dump.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
  return new RegExp(`(?<![0-9A-Za-z.])${digits}(?![0-9A-Za-z])`).test(withoutUuids)
}

describe('the last-four probe finds a stored value and ignores generated noise', () => {
  const last4 = BANNED.slice(-4)

  it('finds the digits as a column value, a mask, or a JSON field', () => {
    expect(holdsAsValue(`(ban,${last4},harassment)`, last4)).toBe(true)
    expect(holdsAsValue(`(ban,"***${last4}",x)`, last4)).toBe(true)
    expect(holdsAsValue(`(ban,"{""last4"": ""${last4}""}",x)`, last4)).toBe(true)
    expect(holdsAsValue(`first\n${last4}`, last4)).toBe(true)
  })

  it('ignores the digits inside a hash, a timestamp, a fraction of a second or a UUID', () => {
    expect(holdsAsValue(`(m,6f1ced${last4}a11c21c4,"2026-11-01 10:10:35.58${last4}+00")`, last4)).toBe(false)
    expect(holdsAsValue(`(m,x,"2026-11-01 10:10:35.${last4}+00")`, last4)).toBe(false)
    expect(holdsAsValue(`(m,"2026-11-01 10:10:35.${last4}12+00")`, last4)).toBe(false)
    expect(holdsAsValue(`(3f2a1c9e-${last4}-4b1d-9c3e-5d6f7a8b9c0d,x)`, last4)).toBe(false)
    expect(holdsAsValue(`(x,${last4}1,y)`, last4)).toBe(false)
  })
})

describe('an ordinary caller leaves no hash on the server', () => {
  it('registering the call and checking it against the ban lists stores no hash of the number', async () => {
    const callSid = 'CA-ordinary-1'
    // The webhook path: ban check, then the call is registered and rung.
    expect(await services.records.checkBan(callBanLookup(ORDINARY, 'hub-a', BAN_HASH_KEY))).toBe(false)
    const ringing = await startParallelRinging(callSid, ORDINARY, 'https://example.test', ENV, services, 'hub-a')
    expect(ringing.ringing).toBe(false) // nobody on shift: the call is registered, then reported unroutable

    const [call] = await fresh.db.select().from(schema.activeCalls).where(eq(schema.activeCalls.callId, callSid))
    expect(call).toBeTruthy()
    expect(call!.callerNumberSealed).toBeTruthy() // held for the call's life, sealed

    const dump = await dumpDatabase()
    const needles = [
      ORDINARY,
      ORDINARY.slice(1),
      banHash(ORDINARY, hubScope('hub-a'), BAN_HASH_KEY),
      banHash(ORDINARY, PLATFORM_SCOPE, BAN_HASH_KEY),
      hashPhone(ORDINARY, HMAC_SECRET),
    ]
    for (const needle of needles) expect(dump).not.toContain(needle)
    expect(await fresh.db.select().from(schema.bans)).toEqual([])
  })

  it('the rate-limit key written for a caller is not a hash of the number', async () => {
    const { callerRateLimitDigest } = await import('../../lib/crypto')
    await services.rateLimits.checkRateLimit({ key: `phone:hub-a:${callerRateLimitDigest(ORDINARY)}`, maxPerMinute: 5 })
    const dump = await dumpDatabase()
    expect(dump).not.toContain(hashPhone(ORDINARY, HMAC_SECRET).slice(0, 32))
    expect(dump).not.toContain(banHash(ORDINARY, hubScope('hub-a'), BAN_HASH_KEY).slice(0, 32))
  })
})

describe('a banned number matches at hub scope and at platform scope', () => {
  it('a hub ban matches in that hub only, and the response and list carry no number', async () => {
    const hubA = appFor(bansRoutes, '/bans', 'hub-a')
    const res = await post(hubA, '/bans', { phone: BANNED, encryptedReason: sealed('harassment') })
    expect(res.status).toBe(200)
    const created = await res.json() as { ban: Record<string, unknown> }
    expect(Object.keys(created.ban).sort()).toEqual(['bannedAt', 'bannedBy', 'encryptedReason', 'phoneHash'])
    expect(JSON.stringify(created)).not.toContain(BANNED.slice(-4))

    expect(await services.records.checkBan(callBanLookup(BANNED, 'hub-a', BAN_HASH_KEY))).toBe(true)
    expect(await services.records.checkBan(callBanLookup(BANNED, 'hub-b', BAN_HASH_KEY))).toBe(false)
    expect(await services.records.checkBan(callBanLookup(OTHER, 'hub-a', BAN_HASH_KEY))).toBe(false)

    const list = await (await hubA.request('/bans')).json() as { bans: Array<Record<string, unknown>> }
    expect(list.bans).toHaveLength(1)
    expect(Object.keys(list.bans[0]!).sort()).toEqual(['bannedAt', 'bannedBy', 'encryptedReason', 'phoneHash'])
    expect(list.bans[0]!.encryptedReason).toEqual(sealed('harassment'))
    expect(JSON.stringify(list)).not.toContain(BANNED.slice(-4))

    // The stored row keeps no digits of the number beside the hash.
    expect(holdsAsValue(await dumpDatabase(), BANNED.slice(-4))).toBe(false)
  })

  it('a platform ban matches in every hub, and platform and hub hashes of one number differ', async () => {
    const platform = appFor(platformBansRoutes, '/admin/bans')
    expect((await post(platform, '/admin/bans', { phone: OTHER, reason: 'plaintext' })).status).toBe(400)
    const digest = await platformDigest(platform, OTHER)
    // A platform ban carries no free text: a reason, sealed or not, is refused, not dropped (#2191).
    expect((await post(platform, '/admin/bans', { phoneHash: digest, reason: 'known abuser' })).status).toBe(400)
    expect((await post(platform, '/admin/bans', { phoneHash: digest, encryptedReason: sealed('known abuser') })).status).toBe(400)
    expect((await post(platform, '/admin/bans/bulk', { phoneHashes: [digest], reason: 'known abuser' })).status).toBe(400)
    const res = await post(platform, '/admin/bans', { phoneHash: digest })
    expect(res.status).toBe(200)

    for (const hubId of ['hub-a', 'hub-b', 'hub-c']) {
      expect(await services.records.checkBan(callBanLookup(OTHER, hubId, BAN_HASH_KEY))).toBe(true)
    }
    expect(banHash(OTHER, hubScope('hub-a'), BAN_HASH_KEY)).not.toBe(banHash(OTHER, PLATFORM_SCOPE, BAN_HASH_KEY))
    expect(await services.records.checkBan(callBanLookup(ORDINARY, 'hub-a', BAN_HASH_KEY))).toBe(false)
  })

  it('platform search finds the number in every scope that banned it', async () => {
    const platform = appFor(platformBansRoutes, '/admin/bans')
    // hub-a banned BANNED above; the hubs table is what the search walks.
    for (const id of ['hub-a', 'hub-b']) {
      await fresh.db.insert(schema.hubs).values({ id, name: id, slug: id, createdBy: ADMIN }).onConflictDoNothing()
    }
    const res = await post(platform, '/admin/bans/search', { lookups: await scopedLookups(platform, BANNED) })
    expect(res.status).toBe(200)
    const { bans } = await res.json() as { bans: Array<{ hubId: string | null }> }
    expect(bans.map(b => b.hubId)).toEqual(['hub-a'])
  })

  it('unbanning takes the handle from the list; a raw number is refused', async () => {
    const hubA = appFor(bansRoutes, '/bans', 'hub-a')
    const raw = await hubA.request(`/bans/${encodeURIComponent(BANNED)}`, { method: 'DELETE' })
    expect(raw.status).toBe(400)
    expect(await services.records.checkBan(callBanLookup(BANNED, 'hub-a', BAN_HASH_KEY))).toBe(true)

    const { bans } = await (await hubA.request('/bans')).json() as { bans: Array<{ phoneHash: string }> }
    const del = await hubA.request(`/bans/${bans[0]!.phoneHash}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(await services.records.checkBan(callBanLookup(BANNED, 'hub-a', BAN_HASH_KEY))).toBe(false)
  })
})

describe("a hub ban's reason is stored only as ciphertext sealed to the hub's admins (#2191)", () => {
  const TYPED = 'harassing caller named Bob'

  it('has no plaintext reason column on either ban table', async () => {
    for (const table of ['bans', 'ban_reentries']) {
      const columns = await fresh.raw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns WHERE table_name = ${table}`
      const names = columns.map(c => c.column_name)
      expect(names).not.toContain('reason')
      expect(names).toEqual(expect.arrayContaining(['encrypted_reason', 'reason_envelopes']))
    }
  })

  it('refuses a plaintext reason and writes nothing; stores the sealed one, never the text', async () => {
    const hubD = appFor(bansRoutes, '/bans', 'hub-d')
    const before = (await fresh.db.select().from(schema.bans)).length
    expect((await post(hubD, '/bans', { phone: '+15550100505', reason: TYPED })).status).toBe(400)
    expect((await post(hubD, '/bans/bulk', { phones: ['+15550100505'], reason: TYPED })).status).toBe(400)
    expect((await fresh.db.select().from(schema.bans)).length).toBe(before)

    const sealedReason = sealed(TYPED)
    expect((await post(hubD, '/bans', { phone: '+15550100505', encryptedReason: sealedReason })).status).toBe(200)
    expect((await post(hubD, '/bans/bulk', { phones: ['+15550100606', '+15550100707'], encryptedReason: sealedReason })).status).toBe(200)
    const rows = await fresh.db.select().from(schema.bans).where(eq(schema.bans.hubId, 'hub-d'))
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.encryptedReason).toBe(sealedReason.encryptedContent)
      expect(row.reasonEnvelopes).toEqual(sealedReason.envelopes)
    }
    expect(await dumpDatabase()).not.toContain(TYPED)
  })

  it('refuses a sealed reason no admin can open, and a platform-scoped row that carries one', async () => {
    const hubD = appFor(bansRoutes, '/bans', 'hub-d')
    const unreadable = { ...sealed('x'), envelopes: [{ pubkey: 'be'.repeat(32), enc: 'e1'.repeat(32), ct: 'c7'.repeat(48) }] }
    expect((await post(hubD, '/bans', { phone: '+15550100808', encryptedReason: unreadable })).status).toBe(422)
    // The service refuses it too, and so does the database (bans_platform_has_no_reason).
    await expect(services.records.addBan({ scope: PLATFORM_SCOPE, phoneHash: 'ee'.repeat(32), reason: sealed('x'), bannedBy: ADMIN })).rejects.toThrow()
    await expect(fresh.raw.unsafe(
      `INSERT INTO bans (id, hub_id, phone_hash, encrypted_reason, reason_envelopes) VALUES ('p-bad', NULL, '${'ff'.repeat(32)}', 'ab', '[]'::jsonb)`,
    )).rejects.toThrow(/bans_platform_has_no_reason/)
    await expect(fresh.raw.unsafe(
      `INSERT INTO bans (id, hub_id, phone_hash, encrypted_reason) VALUES ('h-bad', 'hub-d', '${'fe'.repeat(32)}', 'ab')`,
    )).rejects.toThrow(/bans_reason_is_sealed/)
  })
})

describe('promoting a hub ban to the platform requires the number again', () => {
  it('refuses a missing or different number, then promotes with the right one', async () => {
    const hubA = appFor(bansRoutes, '/bans', 'hub-a')
    await post(hubA, '/bans', { phone: BANNED, encryptedReason: sealed('repeat harassment') })
    const [source] = await fresh.db.select().from(schema.bans).where(eq(schema.bans.hubId, 'hub-a'))
    expect(source).toBeTruthy()

    // The search evaluation walks the hubs table for the hub scopes.
    await fresh.db.insert(schema.hubs).values({ id: 'hub-a', name: 'hub-a', slug: 'hub-a', createdBy: ADMIN }).onConflictDoNothing()
    const platform = appFor(platformBansRoutes, '/admin/bans')
    const promoteBody = async (phone: string) => {
      const lookups = await scopedLookups(platform, phone)
      return {
        banId: source!.id,
        sourcePhoneHash: lookups.find((l) => l.hubId === 'hub-a')!.phoneHash,
        phoneHash: lookups.find((l) => l.hubId === undefined)!.phoneHash,
      }
    }
    expect((await post(platform, '/admin/bans/promote', { banId: source!.id })).status).toBe(400)
    expect((await post(platform, '/admin/bans/promote', { banId: source!.id, phone: BANNED })).status).toBe(400)
    expect((await post(platform, '/admin/bans/promote', await promoteBody(ORDINARY))).status).toBe(400)
    expect(await services.records.checkBan(callBanLookup(BANNED, 'hub-b', BAN_HASH_KEY))).toBe(false)

    expect((await post(platform, '/admin/bans/promote', await promoteBody(BANNED))).status).toBe(200)
    for (const hubId of ['hub-b', 'hub-c']) {
      expect(await services.records.checkBan(callBanLookup(BANNED, hubId, BAN_HASH_KEY))).toBe(true)
    }
    // The platform row is keyed to the platform, not copied from the hub's hash.
    const platformRows = await fresh.db.select().from(schema.bans).where(eq(schema.bans.phone, banHash(BANNED, PLATFORM_SCOPE, BAN_HASH_KEY)))
    expect(platformRows).toHaveLength(1)
    expect(platformRows[0]!.hubId).toBeNull()
    // The hub's sealed note does not travel with the ban: a platform ban has no reader set (#2191).
    expect(platformRows[0]!.encryptedReason).toBeNull()
    expect(platformRows[0]!.reasonEnvelopes).toBeNull()
  })
})

describe('banning a live caller', () => {
  it('opens the number from the call, bans it in the call\'s hub, and the sealed copy is gone when the call ends', async () => {
    const callSid = 'CA-live-ban-1'
    const live = '+15550100404'
    await startParallelRinging(callSid, live, 'https://example.test', ENV, services, 'hub-live')
    await services.calls.answerCall('hub-live', callSid, VOLUNTEER)

    const calls = appFor(callsRoutes, '/calls', 'hub-live', VOLUNTEER)
    const res = await post(calls, `/calls/${callSid}/ban`, { encryptedReason: sealed('abusive') })
    expect(res.status).toBe(200)
    expect((await res.json() as { banned: boolean }).banned).toBe(true)

    expect(await services.records.checkBan(callBanLookup(live, 'hub-live', BAN_HASH_KEY))).toBe(true)
    expect(await services.records.checkBan(callBanLookup(live, 'hub-other', BAN_HASH_KEY))).toBe(false)

    // The ban hangs up and ends the call: its row, and the sealed number on it, are gone.
    const remaining = await fresh.db.select().from(schema.activeCalls).where(eq(schema.activeCalls.callId, callSid))
    const dump = await dumpDatabase()
    expect(remaining).toEqual([])
    expect(dump).not.toContain(live)
    expect(dump).not.toContain(hashPhone(live, HMAC_SECRET))
  })
})


describe('a ban list is named by its scope, never by an absent hub (#2463)', () => {
  // One opaque handle in several scopes. Real hashes differ per scope (each has its
  // own key), so a shared handle is the only way to prove the scope alone separates rows.
  const H = 'ab'.repeat(32)
  const HUB_A = hubScope('scope-hub-a')
  const HUB_B = hubScope('scope-hub-b')
  const rowsFor = (phone: string) => fresh.db.select().from(schema.bans).where(eq(schema.bans.phone, phone))

  it('keeps each scope to its own rows: list, add, bulk-add and remove never cross a scope', async () => {
    await services.records.addBan({ scope: HUB_A, phoneHash: H, reason: sealed('a'), bannedBy: ADMIN })
    await services.records.addBan({ scope: HUB_B, phoneHash: H, reason: sealed('b'), bannedBy: ADMIN })
    await services.records.addBan({ scope: PLATFORM_SCOPE, phoneHash: H, reason: null, bannedBy: ADMIN })
    expect((await rowsFor(H)).map(r => r.hubId).sort()).toEqual([null, 'scope-hub-a', 'scope-hub-b'].sort())

    expect((await services.records.listBans(HUB_A)).bans.map(b => b.encryptedReason)).toEqual([sealed('a')])
    const platform = (await services.records.listBans(PLATFORM_SCOPE)).bans.filter(b => b.phoneHash === H)
    expect(platform.map(b => b.encryptedReason)).toEqual([null])

    await services.records.removeBan(HUB_A, H)
    expect((await rowsFor(H)).map(r => r.hubId).sort()).toEqual([null, 'scope-hub-b'].sort())
    await services.records.removeBan(PLATFORM_SCOPE, H)
    expect((await rowsFor(H)).map(r => r.hubId)).toEqual(['scope-hub-b'])
  })

  it('dedupes within a scope, on that scope\'s own unique index, for single and bulk adds', async () => {
    const P = 'cd'.repeat(32)
    const first = await services.records.addBan({ scope: PLATFORM_SCOPE, phoneHash: P, reason: null, bannedBy: ADMIN })
    const again = await services.records.addBan({ scope: PLATFORM_SCOPE, phoneHash: P, reason: null, bannedBy: ADMIN })
    expect(again.id).toBe(first.id)
    expect(await services.records.bulkAddBans(PLATFORM_SCOPE, [P, P], null, ADMIN)).toBe(0)
    expect(await services.records.bulkAddBans(HUB_A, [P], sealed('bulk'), ADMIN)).toBe(1)
    expect(await services.records.bulkAddBans(HUB_A, [P], sealed('bulk'), ADMIN)).toBe(0)
    expect((await rowsFor(P)).map(r => r.hubId).sort()).toEqual([null, 'scope-hub-a'].sort())
  })

  it('checks a call against exactly the scopes it is given', async () => {
    await services.records.addBan({ scope: PLATFORM_SCOPE, phoneHash: banHash(OTHER, PLATFORM_SCOPE, BAN_HASH_KEY), reason: null, bannedBy: ADMIN })
    // A hub lookup alone does not see the platform list; the call lookup does.
    expect(await services.records.checkBan([{ scope: HUB_A, phoneHash: banHash(OTHER, HUB_A, BAN_HASH_KEY) }])).toBe(false)
    expect(await services.records.checkBan(callBanLookup(OTHER, HUB_A.hubId, BAN_HASH_KEY))).toBe(true)
    expect(await services.records.checkBan([])).toBe(false)
  })

  it('serves a hub ban list only inside a hub: the router refuses with no hub, and writes nothing', async () => {
    const before = (await fresh.db.select().from(schema.bans)).length
    const unscoped = appFor(bansRoutes, '/bans')
    expect((await unscoped.request('/bans')).status).toBe(404)
    expect((await post(unscoped, '/bans', { phone: '+15550100404', encryptedReason: sealed('x') })).status).toBe(404)
    expect((await post(unscoped, '/bans/bulk', { phones: ['+15550100404'] })).status).toBe(404)
    expect((await fresh.db.select().from(schema.bans)).length).toBe(before)
  })
})
