/**
 * Erasure is final for a key (#4185), against real PostgreSQL.
 *
 * An erased account leaves a keyed marker (`erased_actors`) in place of, or beside, its user
 * row. Every path that creates a user refuses a key that carries it, with one error:
 * "this identity was erased; enrol with a new key". A person who comes back enrols through a
 * normal invite, which generates a new identity key. There is no override.
 *
 * One test per creating path (admin add, invite redemption, first-admin bootstrap, the dev
 * reset's and the startup's admin, the sample seeder), each driven after BOTH ways an erasure
 * ends an account (the row deleted; the row shredded in place). And the other half: a user a
 * hub purge deletes is marked erased in the purge's own transaction, so it reads as erased
 * afterwards, not as one who never existed.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database.
 */
import '../../db/pg-array-patch'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq, inArray, sql } from 'drizzle-orm'
import * as schema from '../../db/schema'
import { erasedActorMarker } from '../../lib/crypto'
import { sampleIdentities } from '../../lib/sample-identities'
import { hexToBytes } from '@shared/encoding'
import { AuditService } from '../../services/audit'
import { IdentityService } from '../../services/identity'
import { ErasedIdentityError, ServiceError } from '../../services/service-error'
import { auditKeyLockKey } from '../../services/erased-actors'
import { hubRolesCacheLockKey } from '../../services/hub-chain'
import { storedInvite } from '../helpers/signed-invite'
import { insertHubFounder } from '../helpers/hub-founder'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { freshHubDb, HMAC_SECRET } from './hub-shred-helpers'

const fresh = freshHubDb('erased_key_creation')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const KEK = 'a'.repeat(64)
const NEW_KEY_MESSAGE = 'This identity was erased; enrol with a new key'

let counter = 0
const freshKey = () => (++counter).toString(16).padStart(4, '0').repeat(16)

type EndedHow = 'row deleted' | 'row shredded in place'
const ENDINGS: readonly EndedHow[] = ['row deleted', 'row shredded in place']

/** A registered user, then erased the way `how` says. Returns the erased pubkey. */
async function erasedUser(how: EndedHow): Promise<string> {
  const pubkey = freshKey()
  await fresh.db.insert(schema.users).values({ pubkey })
  await fresh.erasure.executeErasure(pubkey, 'system', 'test', fresh.audit, how === 'row deleted' ? 'delete' : 'anonymize')
  const rows = await fresh.db.select().from(schema.users).where(eq(schema.users.pubkey, pubkey))
  expect(rows.length, 'the erasure ended the account the way this case says').toBe(how === 'row deleted' ? 0 : 1)
  return pubkey
}

const usersNamed = (...pubkeys: string[]) =>
  fresh.db.select().from(schema.users).where(inArray(schema.users.pubkey, pubkeys))

const markerRows = () => fresh.db.select().from(schema.erasedActors)

async function advisoryWaiters(key: string, mode: 'ExclusiveLock' | 'ShareLock' = 'ExclusiveLock'): Promise<number> {
  const [row] = await fresh.raw<{ waiting: number }[]>`
    SELECT count(*)::int AS waiting FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted AND mode = ${mode}
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND objsubid = 1
      AND classid::bigint = ((hashtext(${key})::bigint >> 32) & 4294967295)
      AND objid::bigint = (hashtext(${key})::bigint & 4294967295)`
  return row?.waiting ?? 0
}

async function until(probe: () => Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return false
}

async function refused(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(ErasedIdentityError)
  await expect(promise).rejects.toMatchObject({ status: 403, message: NEW_KEY_MESSAGE })
}

describe.each(ENDINGS)('a key whose account ended with its %s', (how) => {
  it('admin add (createUser) is refused, and creates nothing', async () => {
    const pubkey = await erasedUser(how)
    const before = await usersNamed(pubkey)
    await refused(fresh.identity.createUser({ pubkey, name: 'Back Again', roleIds: [], encryptedSecretKey: '' }))
    expect(await usersNamed(pubkey)).toEqual(before)
  })

  it('invite redemption is refused, the invite stays unused and no pending membership is made', async () => {
    const hub = await createHub()
    const pubkey = await erasedUser(how)
    const code = await invite(hub)
    const before = await usersNamed(pubkey)

    await refused(fresh.identity.redeemInvite({ code, pubkey }))

    expect(await usersNamed(pubkey)).toEqual(before)
    const [row] = await fresh.db.select().from(schema.inviteCodes).where(eq(schema.inviteCodes.code, code))
    expect(row.usedAt, 'the refusal rolled the claim back, so the invite redeems under a new key').toBeNull()
    expect(await fresh.db.select().from(schema.hubPendingMembers).where(eq(schema.hubPendingMembers.pubkey, pubkey))).toEqual([])
    // The way back is a normal invite and a new key.
    const newKey = freshKey()
    await expect(fresh.identity.redeemInvite({ code, pubkey: newKey })).resolves.toMatchObject({ volunteer: { pubkey: newKey } })
  })

  it('first-admin bootstrap is refused', async () => {
    const pubkey = await erasedUser(how)
    const before = await usersNamed(pubkey)
    await refused(fresh.identity.bootstrapAdmin(pubkey))
    expect(await usersNamed(pubkey)).toEqual(before)
    expect(await fresh.identity.hasAdmin()).toEqual({ hasAdmin: false })
  })

  it('the reset\'s admin seed (ensureInit) is refused', async () => {
    const pubkey = await erasedUser(how)
    const before = await usersNamed(pubkey)
    await refused(fresh.identity.ensureInit(pubkey))
    expect(await usersNamed(pubkey)).toEqual(before)
  })

  it('the startup\'s configured platform admin (ensurePlatformAdmin) is not created, and the boot goes on', async () => {
    const pubkey = await erasedUser(how)
    const before = await usersNamed(pubkey)
    // Refusing to boot would take every volunteer's hotline down over one setting.
    await expect(new IdentityService(fresh.db, pubkey, KEK, HMAC_SECRET).ensurePlatformAdmin()).resolves.toBeUndefined()
    expect(await usersNamed(pubkey)).toEqual(before)
    // Booting went on, and the instance is still claimed: first-admin bootstrap is not open to a stranger.
    const stranger = freshKey()
    await expect(fresh.identity.bootstrapAdmin(stranger)).rejects.toMatchObject({ status: 403, message: 'Admin already exists' })
    expect(await usersNamed(stranger)).toEqual([])
    await fresh.raw`UPDATE system_settings SET first_admin_claimed_at = NULL`
  })
})

describe('the sample seeder', () => {
  const ENV = { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true' } as const
  const cast = sampleIdentities(ENV)

  afterEach(async () => {
    await fresh.erasure.forgetFixtureMarkers(cast.map(a => a.pubkey))
    await fresh.db.delete(schema.sigchainLinks).where(inArray(schema.sigchainLinks.userPubkey, cast.map(a => a.pubkey)))
    await fresh.db.delete(schema.users).where(inArray(schema.users.pubkey, cast.map(a => a.pubkey)))
  })

  it.each(ENDINGS)('refuses a sample account whose own erasure ended it with its %s, and creates none of the cast', async (how) => {
    const target = cast[1]
    await fresh.db.insert(schema.users).values({ pubkey: target.pubkey })
    await fresh.erasure.executeErasure(target.pubkey, 'system', 'test', fresh.audit, how === 'row deleted' ? 'delete' : 'anonymize')

    await refused(fresh.identity.ensureSampleAccounts(cast))

    expect(await usersNamed(target.pubkey)).toHaveLength(how === 'row deleted' ? 0 : 1)
    if (how === 'row shredded in place') {
      expect((await usersNamed(target.pubkey))[0].status, 'not put back').toBe('erased')
    }
  })

  it('still puts back an account its own teardown left shredded, once the teardown forgot the marker', async () => {
    // Not the super-admin: the instance's only one cannot be removed.
    const first = cast.find(a => !a.roleIds.includes('role-super-admin'))!
    await fresh.identity.ensureSampleAccounts(cast)
    // The teardown: removed with a chain, the row is kept erased and marked, and the dev route forgets the markers of its own cast.
    await fresh.db.insert(schema.sigchainLinks).values(sigchainLinkFor(first.pubkey))
    await fresh.identity.deleteUser(first.pubkey)
    expect((await usersNamed(first.pubkey))[0].status).toBe('erased')
    await refused(fresh.identity.ensureSampleAccounts(cast))

    await fresh.erasure.forgetFixtureMarkers(cast.map(a => a.pubkey))
    await fresh.identity.ensureSampleAccounts(cast)

    expect((await usersNamed(first.pubkey))[0].status).toBe('active')
  })
})

describe('a hub purge marks the users it deletes as erased (#4185)', () => {
  const noRecordings = { eraseForHub: async () => {} }

  /** A user whose only hub is `hubId`. */
  async function memberOnly(hubId: string, extra: Partial<typeof schema.users.$inferInsert> = {}): Promise<string> {
    const pubkey = freshKey()
    await fresh.db.insert(schema.users).values({ pubkey, hubRoles: [{ hubId, roleIds: ['role-volunteer'] }] as never, ...extra })
    return pubkey
  }

  it('leaves the marker in the same transaction as the delete, so the user reads as erased and not as unknown', async () => {
    const hub = await createHub()
    const gone = await memberOnly(hub)
    const kept = await memberOnly(hub)

    await fresh.hubs.purgeHub(hub, noRecordings, { keepUsers: [kept] })

    expect(await usersNamed(gone)).toEqual([])
    expect(await fresh.db.transaction(tx => fresh.erasure.auditActorStanding(tx, gone))).toBe('erased')
    expect((await markerRows()).map(m => m.actorHash)).toContain(erasedActorMarker(gone, HMAC_SECRET))
    expect(JSON.stringify(await markerRows())).not.toContain(gone)
    // An audit append naming them is the erased tombstone, not a refusal as an unknown actor.
    const keyed = new AuditService(fresh.db, {
      serverSecret: hexToBytes('3c'.repeat(32)),
      resolveAdminRecipients: async () => [],
      keyStore: fresh.erasure,
    })
    const late = await keyed.log('noteCreated', gone, { noteId: 'n' }, null)
    expect(late.actorPubkey).toBe('[erased]')
    // A kept user stays what it was.
    expect(await usersNamed(kept)).toHaveLength(1)
    expect(await fresh.db.transaction(tx => fresh.erasure.auditActorStanding(tx, kept))).toBe('active')
    // And a key the purge deleted is never created again.
    await refused(fresh.identity.createUser({ pubkey: gone, name: 'Back', roleIds: [], encryptedSecretKey: '' }))
  })

  it('marks a user it keeps shredded for their sigchain, too', async () => {
    const hub = await createHub()
    const chained = await memberOnly(hub)
    await fresh.db.insert(schema.sigchainLinks).values(sigchainLinkFor(chained))

    await fresh.hubs.purgeHub(hub, noRecordings)

    expect((await usersNamed(chained))[0].status).toBe('erased')
    expect((await markerRows()).map(m => m.actorHash)).toContain(erasedActorMarker(chained, HMAC_SECRET))
    await fresh.db.delete(schema.sigchainLinks).where(eq(schema.sigchainLinks.userPubkey, chained))
  })

  it('leaves no marker, and deletes no user, when the purge rolls back', async () => {
    const hub = await createHub()
    const stays = await memberOnly(hub)
    await fresh.raw.unsafe(`
      CREATE OR REPLACE FUNCTION refuse_hub_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'purge refused'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_hub_delete BEFORE DELETE ON hubs FOR EACH ROW EXECUTE FUNCTION refuse_hub_delete();
    `)
    try {
      await expect(fresh.hubs.purgeHub(hub, noRecordings)).rejects.toThrow()
    } finally {
      await fresh.raw.unsafe('DROP TRIGGER refuse_hub_delete ON hubs; DROP FUNCTION refuse_hub_delete()')
    }

    expect(await usersNamed(stays)).toHaveLength(1)
    expect((await markerRows()).map(m => m.actorHash)).not.toContain(erasedActorMarker(stays, HMAC_SECRET))
  })

  it('refuses to delete a user it cannot mark, rather than leave one that reads as unknown', async () => {
    const hub = await createHub()
    const stays = await memberOnly(hub)
    const { HubService } = await import('../../services/hubs')

    await expect(new HubService(fresh.db).purgeHub(hub, noRecordings)).rejects.toThrow(/HMAC_SECRET/)

    expect(await usersNamed(stays)).toHaveLength(1)
  })

  it('keeps an account that is pending in another hub, and leaves that pending membership', async () => {
    const purged = await createHub()
    const joined = await createHub()
    const pending = await memberOnly(purged)
    await fresh.db.insert(schema.hubPendingMembers).values({
      hubId: joined,
      pubkey: pending,
      bundles: ['role-volunteer'],
      anchorSeq: 1,
      anchorHash: 'a'.repeat(64),
    })

    await fresh.hubs.purgeHub(purged, noRecordings)

    const [survivor] = await usersNamed(pending)
    expect(survivor.status).toBe('active')
    expect(survivor.hubRoles).toEqual([])
    expect((await markerRows()).map(m => m.actorHash)).not.toContain(erasedActorMarker(pending, HMAC_SECRET))
    expect(await fresh.db.select().from(schema.hubPendingMembers).where(eq(schema.hubPendingMembers.pubkey, pending))).toHaveLength(1)
  })

  it('keeps an account with a global role other than super-admin', async () => {
    const hub = await createHub()
    const reviewer = await memberOnly(hub, { roles: ['role-reviewer'] })

    await fresh.hubs.purgeHub(hub, noRecordings)

    const [survivor] = await usersNamed(reviewer)
    expect(survivor.roles).toEqual(['role-reviewer'])
    expect(survivor.hubRoles).toEqual([])
    expect((await markerRows()).map(m => m.actorHash)).not.toContain(erasedActorMarker(reviewer, HMAC_SECRET))
  })

  it('sees an other-hub grant that was already in flight when the purge began', async () => {
    const purged = await createHub()
    const joined = await createHub()
    const pubkey = await memberOnly(purged)
    const cacheKey = hubRolesCacheLockKey(pubkey)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let locked!: () => void
    const holding = new Promise<void>(resolve => { locked = resolve })

    const grant = fresh.raw.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${cacheKey}))`
      locked()
      await gate
      await tx`SELECT pubkey FROM users WHERE pubkey = ${pubkey} FOR UPDATE`
      await tx`
        UPDATE users
        SET hub_roles = hub_roles || ${tx.json([{ hubId: joined, roleIds: ['role-volunteer'] }])}::jsonb
        WHERE pubkey = ${pubkey}`
    })
    await holding

    let purgeSettled = false
    const purge = fresh.hubs.purgeHub(purged, noRecordings).then(() => { purgeSettled = true })
    const parked = await until(async () => purgeSettled || await advisoryWaiters(cacheKey) === 1)
    release()

    const [granted, completed] = await Promise.allSettled([grant, purge])
    expect(granted.status).toBe('fulfilled')
    expect(completed.status).toBe('fulfilled')
    expect(parked, 'the purge reached the cache lock before the grant was released').toBe(true)
    expect(purgeSettled).toBe(true)
    const [survivor] = await usersNamed(pubkey)
    expect(survivor.hubRoles).toEqual([{ hubId: joined, roleIds: ['role-volunteer'] }])
    expect((await markerRows()).map(m => m.actorHash)).not.toContain(erasedActorMarker(pubkey, HMAC_SECRET))
  })
})

describe('erasure and account creation take the identity lock before the user row', () => {
  it('a second-hub invite redemption and an erasure of the same account both complete', async () => {
    const pubkey = freshKey()
    await fresh.db.insert(schema.users).values({ pubkey })
    const code = await invite(await createHub())
    const identityKey = auditKeyLockKey(pubkey)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let locked!: () => void
    const holding = new Promise<void>(resolve => { locked = resolve })
    const holder = fresh.raw.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${identityKey}))`
      locked()
      await gate
    })
    await holding

    let redeemSettled = false
    const redeeming = fresh.identity.redeemInvite({ code, pubkey }).then(() => { redeemSettled = true })
    const redeemParked = await until(async () => redeemSettled || await advisoryWaiters(identityKey, 'ShareLock') === 1)

    let erasureSettled = false
    const erasing = fresh.erasure.executeErasure(pubkey, 'system', 'race', fresh.audit).then(() => { erasureSettled = true })
    const erasureParked = await until(async () => erasureSettled || await advisoryWaiters(identityKey) === 1)
    release()

    const [held, redeemed, erased] = await Promise.allSettled([holder, redeeming, erasing])
    expect(held.status).toBe('fulfilled')
    expect(redeemParked, 'the redemption queued for the identity lock first').toBe(true)
    expect(erasureParked, 'the erasure queued for the identity lock second').toBe(true)
    expect(redeemed.status, redeemed.status === 'rejected' ? String(redeemed.reason) : 'redeemed').toBe('fulfilled')
    expect(erased.status, erased.status === 'rejected' ? String(erased.reason) : 'erased').toBe('fulfilled')
    expect(erasureSettled).toBe(true)
  })
})

describe('erasing a key that never had an account', () => {
  it('is refused and leaves no marker', async () => {
    const ghost = freshKey()
    const refusal = fresh.erasure.executeErasure(ghost, 'system', 'mistyped key', fresh.audit)

    await expect(refusal).rejects.toBeInstanceOf(ServiceError)
    await expect(refusal).rejects.toMatchObject({ status: 404 })
    expect((await markerRows()).map(m => m.actorHash)).not.toContain(erasedActorMarker(ghost, HMAC_SECRET))
    expect(JSON.stringify(await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'userErasureExecuted')))).not.toContain(ghost)
  })

  it('still completes a real executing request whose subject a hub purge already removed', async () => {
    const hub = await createHub()
    const pubkey = freshKey()
    await fresh.db.insert(schema.users).values({ pubkey, hubRoles: [{ hubId: hub, roleIds: ['role-volunteer'] }] as never })
    const [request] = await fresh.db.insert(schema.erasureRequests).values({
      scope: 'user', userId: pubkey, requestedBy: pubkey, executeAt: new Date(), status: 'executing', attempts: 1,
    }).returning()
    await fresh.hubs.purgeHub(hub, { eraseForHub: async () => {} })

    await expect(fresh.erasure.executeErasure(
      pubkey, 'system', 'queued before the purge', fresh.audit, 'anonymize', { id: request.id, attempt: 1 },
    )).resolves.toEqual({ envelopeRevocationJobIds: [] })

    const [after] = await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.id, request.id))
    expect(after.status).toBe('completed')
  })
})

describe('erasure outcome entries name the request and the marker, never the account (#4206)', () => {
  async function entriesNamed(action: string) {
    return await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action))
  }

  it('userErasureExecuted carries the request id and the marker, no account id or pubkey, and the chain still verifies', async () => {
    const pubkey = freshKey()
    await fresh.db.insert(schema.users).values({ pubkey })
    const request = { id: crypto.randomUUID(), attempt: 1 }

    await fresh.erasure.executeErasure(pubkey, 'system', 'self-service', fresh.audit, 'anonymize', request)

    const mine = (await entriesNamed('userErasureExecuted')).filter(e => (e.details as { requestId?: string } | null)?.requestId === request.id)
    expect(mine).toHaveLength(1)
    const details = mine[0].details as Record<string, unknown>
    expect(details).toMatchObject({ requestId: request.id, attempt: 1, erasedActor: erasedActorMarker(pubkey, HMAC_SECRET) })
    expect(details).not.toHaveProperty('targetUserId')
    expect(JSON.stringify(mine[0])).not.toContain(pubkey)
    expect((await fresh.audit.verifyFullChain(undefined)).valid).toBe(true)
  })

  it('a failed person\'s erasure names the marker too, and never the account', async () => {
    const pubkey = freshKey()
    await fresh.db.insert(schema.users).values({ pubkey })
    const [row] = await fresh.db.insert(schema.erasureRequests).values({
      scope: 'user', userId: pubkey, requestedBy: pubkey, executeAt: new Date(), status: 'executing', attempts: 1,
    }).returning()
    const { stageFailure } = await import('../../services/erasure-failure')

    await fresh.erasure.markFailed(row.id, stageFailure('erase-account', 'statement-failed', `could not erase ${pubkey}`), fresh.audit)

    const [after] = await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.id, row.id))
    const [logged] = await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.id, after.failureAuditEntryId!))
    expect(logged.details).toMatchObject({ requestId: row.id, subjectMarker: erasedActorMarker(pubkey, HMAC_SECRET) })
    expect(logged.details).not.toHaveProperty('erasedActor')
    expect(JSON.stringify(logged)).not.toContain(pubkey)
    expect((await fresh.audit.verifyFullChain(undefined)).valid).toBe(true)
  })
})

// ── fixtures ────────────────────────────────────────────────────────────────

async function createHub(): Promise<string> {
  const id = `hub-${++counter}-${Math.random().toString(36).slice(2, 8)}`
  await fresh.hubs.createHubWithoutChain({
    id, name: `Hub ${id}`, slug: id, status: 'active', createdBy: 'integration-test',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  return id
}

async function invite(hubId: string): Promise<string> {
  const anchor = { seq: 1, hash: 'a'.repeat(64) }
  const { invite: created } = await fresh.identity.createInvite({
    name: 'Volunteer', phone: '+10000000000', roleIds: ['role-volunteer'], hubId, anchor,
    ...storedInvite(hubId, ['role-volunteer'], anchor, 'operator-pk'),
    createdBy: 'operator-pk',
  })
  return created.code
}

/** The smallest sigchain link row: what makes `removeUserRow` keep a shredded row instead of deleting it. */
function sigchainLinkFor(pubkey: string): typeof schema.sigchainLinks.$inferInsert {
  return { userPubkey: pubkey, seqNo: 0, linkType: 'genesis', payload: {}, signature: 'aa'.repeat(64), hash: freshKey().padEnd(64, '0') }
}
