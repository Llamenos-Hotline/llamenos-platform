/**
 * #3139 — the dev surface and the sample seeder found hubs with a signed
 * genesis and sign their members in on the hub's chain.
 *
 * A fixture hub used to be built with no chain and its members written straight
 * into `users.hub_roles`: a member no client that verifies the chain would
 * recognise. Each case here reads the CHAIN (verified by the crate) and not the
 * cache, because the cache agreeing with itself proves nothing:
 *  - `DevFixtureService.foundHub` stores the founder's genesis as seq 1 and the
 *    founder bundles' policy links, and gives a seed with no user chain its own;
 *  - `setMemberBundles` grants and revokes through signed `role_grant` /
 *    `role_revoke` links;
 *  - `POST /test-create-hub`, the declarative `POST /test-seed` members and
 *    `seedSampleDataset` all end with hubs whose chain lists their members;
 *  - `POST /test-add-hub-member` is gone.
 *  - `ensureReaderGroups` grants a device that joins after the hub's reader
 *    groups exist (#2961): a mobile app's own device, enrolled after a scenario
 *    hub's groups were created.
 *  - `POST /test-simulate/hub-value` seals a hub-vocabulary value to the
 *    `members` group that an enrolled app device opens, and opens what such a
 *    device sealed (the iOS UI tests' tag scenarios, #2961).
 *
 * MUST run under `bun test` (bun:ffi, bun-jsonb):
 *   bun run test:worker:integration-bun -- dev-fixtures
 * Requires DATABASE_URL with migrations applied (#2912).
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import { v2ServerCallJson } from '@llamenos/crypto/ffi'
import { ADMINS_GROUP, HUB_VALUE_SCHEMA_VERSION, HUB_VALUE_TYPE, MEMBERS_GROUP, respondersGroup, type HubTier } from '@protocol/schemas/sealed'
import { hubPurposeGroups } from '@shared/permissions'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { activeCalls, auditLog, hubs, sigchainLinks, users } from '../../db/schema'
import { createServices } from '../../services'
import { openUserName, openUserPhone, sealUserName } from '../../lib/crypto'
import { seedSampleDataset } from '../../services/sample-seeder'
import { sampleIdentities } from '../../lib/sample-identities'
import { SAMPLE_HUB } from '../../lib/sample-dataset'
import dev from '../../routes/dev'
import type { AppEnv } from '../../types'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())

const SECRET = 'dev-fixtures-test-secret-0123456789abcdef'
const ENV = {
  ENVIRONMENT: 'development',
  DEV_ROUTES_ENABLED: 'true',
  DEV_RESET_SECRET: SECRET,
  MESSAGING_HASH_KEY: 'ab'.repeat(32),
  BAN_HASH_KEY: '12'.repeat(32),
  // Keys the audit log's per-user path: without it the log vouches for no actor.
  SERVER_SECRET: '34'.repeat(32),
  SERVER_KEK: 'ef'.repeat(32),
}
const services = createServices(db, {
  hmacSecret: 'cd'.repeat(32),
  serverKek: ENV.SERVER_KEK,
  messagingHashKey: ENV.MESSAGING_HASH_KEY,
  env: ENV,
})

const createdUsers: string[] = []
const createdHubs: string[] = []

// A purge of the sample hub deletes the cast members that belong to it alone, and a deleted user is
// marked erased for good (#4185). The cast's keys are this process's fixtures and the next test seeds
// them again, so their markers go with the test, as the dev teardown route forgets them.
afterEach(async () => {
  await services.erasure.forgetFixtureMarkers(sampleIdentities(ENV).map(a => a.pubkey))
})

afterAll(async () => {
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  // The sample cast is seeded by several tests here and was never removed. Each row
  // holds a phone sealed under THIS file's SERVER_KEK, which no other file can open,
  // so a leftover one fails every later test that lists the instance's users (#2181).
  for (const account of sampleIdentities(ENV)) if (!createdUsers.includes(account.pubkey)) createdUsers.push(account.pubkey)
  if (createdUsers.length > 0) {
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

interface Identity { seedHex: string; pubkey: string }

/** A registered user whose Ed25519 seed the fixture holds, and who has NO user chain yet. */
async function makeIdentity(name: string): Promise<Identity> {
  const seed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(seed))
  await db.insert(users).values({ pubkey, nameSealed: sealUserName(name, pubkey, ENV.SERVER_KEK) })
  createdUsers.push(pubkey)
  return { seedHex: bytesToHex(seed), pubkey }
}

function hubRow(name: string) {
  const id = crypto.randomUUID()
  createdHubs.push(id)
  return {
    id,
    name: `${name}-${id.slice(0, 8)}`,
    slug: `${name}-${id.slice(0, 8)}`,
    status: 'active' as const,
    timezone: 'UTC',
    createdBy: 'test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/** The members the crate says the hub's chain lists, and the bundles each holds. */
async function chainMembers(hubId: string): Promise<Map<string, string[]>> {
  const state = await services.hubChain.state(hubId)
  if (!state) throw new Error(`hub ${hubId} has no chain`)
  return new Map(state.members.map(m => [m.user, [...m.bundles].sort()]))
}

async function cachedRoles(pubkey: string, hubId: string): Promise<string[]> {
  const [row] = await db.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, pubkey))
  const entry = (row?.hubRoles as Array<{ hubId: string; roleIds: string[] }> | null)?.find(h => h.hubId === hubId)
  return [...(entry?.roleIds ?? [])].sort()
}

describe('DevFixtureService', () => {
  it('gives a seed with no user chain its genesis and PUK epoch, once', async () => {
    const who = await makeIdentity('fixture-chainless')
    const head = await services.devFixtures.ensureUserChain(who.seedHex)
    expect(head.seq).toBe(2)
    const links = await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, who.pubkey))
    expect(links.map(l => l.linkType).sort()).toEqual(['genesis', 'puk_epoch'])
    expect(await services.devFixtures.ensureUserChain(who.seedHex)).toEqual(head)
  })

  it('founds a hub with the founder\'s signed genesis and commits the founder bundle\'s policy', async () => {
    const founder = await makeIdentity('fixture-founder')
    const hub = hubRow('fixture-found')
    await services.devFixtures.foundHub(hub, founder.seedHex)

    const links = await services.hubChain.allLinks(db, hub.id)
    expect(links[0].seq).toBe(1)
    expect(links[0].body.type).toBe('genesis')
    expect(links[0].signerUser).toBe(founder.pubkey)
    expect(links.slice(1).every(l => l.body.type === 'policy')).toBe(true)
    expect([...(await chainMembers(hub.id)).get(founder.pubkey) ?? []].length).toBeGreaterThan(0)
    expect((await cachedRoles(founder.pubkey, hub.id)).length).toBeGreaterThan(0)
  })

  it('signs a member in with a role_grant and out with a role_revoke', async () => {
    const founder = await makeIdentity('fixture-admin')
    const member = await makeIdentity('fixture-member')
    const hub = hubRow('fixture-member')
    await services.devFixtures.foundHub(hub, founder.seedHex)

    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, member.pubkey, ['role-volunteer'])
    expect((await chainMembers(hub.id)).get(member.pubkey)).toEqual(['role-volunteer'])
    expect(await cachedRoles(member.pubkey, hub.id)).toEqual(['role-volunteer'])

    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, member.pubkey, ['role-reporter'])
    expect((await chainMembers(hub.id)).get(member.pubkey)).toEqual(['role-reporter'])

    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, member.pubkey, [])
    expect((await chainMembers(hub.id)).has(member.pubkey)).toBe(false)
    expect(await cachedRoles(member.pubkey, hub.id)).toEqual([])
  })

  it('refuses a bundle the hub may not grant, signing nothing', async () => {
    const founder = await makeIdentity('fixture-refuse')
    const member = await makeIdentity('fixture-refused')
    const hub = hubRow('fixture-refuse')
    await services.devFixtures.foundHub(hub, founder.seedHex)
    const before = (await services.hubChain.allLinks(db, hub.id)).length
    // role-super-admin carries instance-level authority: no hub chain may name it.
    await expect(services.devFixtures.setMemberBundles(hub.id, founder.seedHex, member.pubkey, ['role-super-admin'])).rejects.toThrow()
    expect((await services.hubChain.allLinks(db, hub.id)).length).toBe(before)
  })
})

/** A user with one device on its chain whose X-Wing key the test holds: an app's own device. */
async function makeDevice(name: string) {
  const signingSeed = randomBytes(32)
  const encryptionSeed = randomBytes(32)
  const kemSeed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(signingSeed))
  await db.insert(users).values({ pubkey })
  createdUsers.push(pubkey)
  const payloadJson = userInitPayloadMock(
    signingSeed, `${name}-dev`, bytesToHex(x25519.getPublicKey(encryptionSeed)), bytesToHex(ml_kem768_x25519.keygen(kemSeed).publicKey),
  )
  const timestamp = new Date().toISOString()
  const link = createSigchainLinkMock(signingSeed, crypto.randomUUID(), `${name}-dev`, 1, null, timestamp, payloadJson)
  await db.transaction(tx => appendValidatedSigchainLink(tx, pubkey, {
    seqNo: 1, linkType: 'genesis', payload: JSON.parse(payloadJson), signature: link.signature, prevHash: null,
    hash: link.entryHash, signerDeviceId: link.signerDeviceId, signerPubkey: link.signerPubkey, timestamp,
  }))
  let snapshot: unknown = { hubs: [] }
  const call = <T>(op: string, request: Record<string, unknown>): T => {
    const step = JSON.parse(v2ServerCallJson(JSON.stringify({
      op: 'mockClientCall',
      device: { signingSeed: bytesToHex(signingSeed), encryptionSeed: bytesToHex(encryptionSeed), kemSeed: bytesToHex(kemSeed) },
      user: pubkey, snapshot, request: { op, ...request },
    }))) as { answer?: T; error?: string; snapshot: unknown }
    snapshot = step.snapshot
    if (step.error !== undefined) throw new Error(step.error)
    return step.answer as T
  }
  return { pubkey, call }
}

describe('DevFixtureService.ensureReaderGroups', () => {
  it('grants the epochs of groups it created earlier to a device that joins later', async () => {
    const founder = await makeIdentity('fixture-readers-admin')
    const hub = hubRow('fixture-readers')
    await services.devFixtures.foundHub(hub, founder.seedHex)
    const purposes = [ADMINS_GROUP, respondersGroup('sms')]
    await services.devFixtures.ensureReaderGroups(hub.id, founder.seedHex, [], purposes)
    const created = await services.groupKeys.currentEpochs(hub.id)
    const responders = created.groups.find(g => g.kind === 'purpose' && g.subject === respondersGroup('sms').subject)!
    expect(responders).toBeDefined()

    // The app's device enrols after the groups exist, as a responder.
    const app = await makeDevice('fixture-readers-app')
    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, app.pubkey, ['role-volunteer'])
    await services.devFixtures.ensureReaderGroups(hub.id, founder.seedHex, [], purposes)

    // Nothing was rotated to reach it: the epoch is the one created first.
    const after = await services.groupKeys.currentEpochs(hub.id)
    expect(after.groups.find(g => g.group === responders.group)!.epoch).toBe(responders.epoch)
    // Its own keyring adopts the grant and holds that epoch.
    app.call('loadHub', { chain: await services.groupKeys.chainInput(db, hub.id) })
    const { alerts } = app.call<{ alerts: unknown[] }>('adoptGrants', { hub: hub.id, grants: await services.groupKeys.grantsFor(hub.id, app.pubkey) })
    expect(alerts).toEqual([])
    const { held } = app.call<{ held: Array<{ group: string; epoch: number }> }>('heldEpochs', { hub: hub.id })
    expect(held).toContainEqual({ group: responders.group, epoch: responders.epoch })
  }, 20_000)

  // The sample seeder purges its hub and founds it again under the same id on
  // every seed. A keyring this process kept from the hub's previous chain holds
  // that chain's head; the crate refuses to load a chain without it as a fork.
  // The new chain is as long as the old one here, so a staleness test on chain
  // LENGTH keeps the old keyring, and every seed after the first was refused
  // with `chain_fork` (#2961 merge group).
  it('starts a fresh keyring for a hub purged and founded again on a chain as long as the old one', async () => {
    const founder = await makeIdentity('fixture-refound-admin')
    const member = await makeIdentity('fixture-refound-member')
    // A purge removes the users who belonged to the purged hub alone; a second
    // hub keeps the founder, as the seeder puts its sample accounts back.
    await services.devFixtures.foundHub(hubRow('fixture-refound-other'), founder.seedHex)
    const hub = hubRow('fixture-refound')
    await services.devFixtures.foundHub(hub, founder.seedHex)
    await services.devFixtures.ensureReaderGroups(hub.id, founder.seedHex, [], [ADMINS_GROUP])
    const first = await services.hubChain.allLinks(db, hub.id)

    await services.hubs.purgeHub(hub.id, services.callRecordings)
    await services.devFixtures.foundHub(hub, founder.seedHex)
    // Two role links where the first chain had its two group links: the same
    // length, a different link at the old head's seq.
    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, member.pubkey, ['role-volunteer'])
    const refounded = await services.hubChain.allLinks(db, hub.id)
    expect(refounded.length).toBe(first.length)
    expect(refounded.at(-1)?.entryHash).not.toBe(first.at(-1)?.entryHash)

    await services.devFixtures.ensureReaderGroups(hub.id, founder.seedHex, [], [ADMINS_GROUP])
    const { groups } = await services.groupKeys.currentEpochs(hub.id)
    expect(groups.some(g => g.kind === ADMINS_GROUP.kind && g.subject === ADMINS_GROUP.subject)).toBe(true)
    expect(groups.some(g => g.kind === 'user' && g.subject === founder.pubkey)).toBe(true)
  }, 20_000)
})

function devApp() {
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => { c.set('services', services); await next() })
  app.route('/', dev)
  return app
}

const headers = { 'content-type': 'application/json', 'X-Test-Secret': SECRET }

describe('the dev surface', () => {
  it('POST /test-create-hub founds the hub with its admin\'s signed genesis', async () => {
    const admin = await makeIdentity('fixture-route-admin')
    const res = await devApp().request('/test-create-hub', {
      method: 'POST', headers, body: JSON.stringify({ name: `route-${Date.now()}`, adminSeed: admin.seedHex }),
    }, ENV)
    expect(res.status).toBe(200)
    const { id } = await res.json() as { id: string }
    createdHubs.push(id)
    const links = await services.hubChain.allLinks(db, id)
    expect(links[0].body.type).toBe('genesis')
    expect((await chainMembers(id)).has(admin.pubkey)).toBe(true)
  })

  it('POST /test-create-hub refuses a body with no admin seed: a pubkey cannot sign a genesis', async () => {
    const res = await devApp().request('/test-create-hub', {
      method: 'POST', headers, body: JSON.stringify({ name: `route-${Date.now()}`, adminPubkey: 'ab'.repeat(32) }),
    }, ENV)
    expect(res.status).toBe(400)
  })

  it('POST /test-seed signs its members into the hub\'s chain', async () => {
    const admin = await makeIdentity('fixture-seed-admin')
    const member = await makeIdentity('fixture-seed-member')
    const hub = hubRow('fixture-seed')
    await services.devFixtures.foundHub(hub, admin.seedHex)
    const res = await devApp().request('/test-seed', {
      method: 'POST', headers,
      body: JSON.stringify({ hubId: hub.id, adminSeed: admin.seedHex, members: [{ pubkey: member.pubkey, roleIds: ['role-volunteer'] }] }),
    }, ENV)
    expect(res.status).toBe(200)
    expect((await res.json() as { ok: boolean }).ok).toBe(true)
    expect((await chainMembers(hub.id)).get(member.pubkey)).toEqual(['role-volunteer'])
  })

  it('has no unsigned way to add a hub member: POST /test-add-hub-member is gone', async () => {
    const res = await devApp().request('/test-add-hub-member', {
      method: 'POST', headers, body: JSON.stringify({ pubkey: 'ab'.repeat(32), hubId: crypto.randomUUID() }),
    }, ENV)
    expect(res.status).toBe(404)
  })
})

describe('POST /test-simulate/answer-call (#4160)', () => {
  const post = (path: string, body: Record<string, unknown>) => devApp().request(`/test-simulate/${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  }, ENV)

  async function ringingCall(name: string) {
    const founder = await makeIdentity(`${name}-admin`)
    const hub = hubRow(name)
    await services.devFixtures.foundHub(hub, founder.seedHex)
    const res = await post('incoming-call', { callerNumber: '+15551234567', hubId: hub.id })
    expect(res.status).toBe(200)
    const { callId } = await res.json() as { callId: string }
    return { hubId: hub.id, callId }
  }

  const callRow = async (callId: string) =>
    (await db.select().from(activeCalls).where(eq(activeCalls.callId, callId)))[0]
  const answeredEntries = (hubId: string, actor: string) =>
    db.select().from(auditLog).where(and(eq(auditLog.hubId, hubId), eq(auditLog.action, 'callAnswered'), eq(auditLog.actorPubkey, actor)))

  it('answers as a registered user and audits the answer under that user', async () => {
    const { hubId, callId } = await ringingCall('fixture-answer-known')
    const volunteer = await makeIdentity('fixture-answer-volunteer')
    const res = await post('answer-call', { callId, pubkey: volunteer.pubkey })
    expect(res.status).toBe(200)
    expect((await callRow(callId)).status).toBe('in-progress')
    expect(await answeredEntries(hubId, volunteer.pubkey)).toHaveLength(1)
  })

  it('refuses a pubkey that is no user before it touches the call: the call keeps ringing and nothing is audited', async () => {
    const { hubId, callId } = await ringingCall('fixture-answer-unknown')
    const stranger = bytesToHex(ed25519.getPublicKey(randomBytes(32)))
    const res = await post('answer-call', { callId, pubkey: stranger })
    expect(res.status).toBe(404)
    const row = await callRow(callId)
    expect(row.status).toBe('ringing')
    expect(row.answeredBy).toBeNull()
    expect(await answeredEntries(hubId, stranger)).toHaveLength(0)
  })
})

describe('POST /test-simulate/hub-value', () => {
  const post = (body: Record<string, unknown>) => devApp().request('/test-simulate/hub-value', {
    method: 'POST', headers, body: JSON.stringify(body),
  }, ENV)

  /** A founded hub with an app device signed in as a member, whose keyring the test holds. */
  async function hubWithApp(name: string) {
    const founder = await makeIdentity(`${name}-admin`)
    const hub = hubRow(name)
    await services.devFixtures.foundHub(hub, founder.seedHex)
    const app = await makeDevice(`${name}-app`)
    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, app.pubkey, ['role-volunteer'])
    return { founder, hubId: hub.id, app }
  }

  const tagDoc = (hub: string, doc: string) => ({ hub, typeRef: HUB_VALUE_TYPE.tag, doc, schemaVersion: HUB_VALUE_SCHEMA_VERSION })

  it('seals a value to the members group that a member app device, granted by the same call, opens', async () => {
    const { founder, hubId, app } = await hubWithApp('fixture-hubvalue-seal')
    const docId = crypto.randomUUID()
    const res = await post({ hubId, adminSeed: founder.seedHex, op: 'seal', typeRef: 'tag', docId, value: { label: 'Urgent', category: null } })
    expect(res.status).toBe(200)
    const { sealed } = await res.json() as { sealed: HubTier }

    const members = (await services.groupKeys.currentEpochs(hubId)).groups.find(g => g.kind === 'purpose' && g.subject === 'members')!
    expect(members).toBeDefined()
    expect(sealed.tier).toBe(4)
    expect(sealed.headers.map(h => [h.hk, h.rid, h.epoch])).toEqual([[1, members.group, members.epoch]])

    app.call('loadHub', { chain: await services.groupKeys.chainInput(db, hubId) })
    const { alerts } = app.call<{ alerts: unknown[] }>('adoptGrants', { hub: hubId, grants: await services.groupKeys.grantsFor(hubId, app.pubkey) })
    expect(alerts).toEqual([])
    const { plaintextHex } = app.call<{ plaintextHex: string }>('openTier', {
      format: 2, doc: tagDoc(hubId, docId), tier: 'hub', blob: sealed.blob, headers: sealed.headers,
    })
    expect(JSON.parse(Buffer.from(plaintextHex, 'hex').toString('utf8'))).toEqual({ label: 'Urgent', category: null })
  }, 30_000)

  it('opens a value a member app device sealed, as another member would, and refuses one bound to another document', async () => {
    const { founder, hubId, app } = await hubWithApp('fixture-hubvalue-open')
    const granted = await post({ hubId, adminSeed: founder.seedHex, op: 'readers' })
    expect(granted.status).toBe(200)
    app.call('loadHub', { chain: await services.groupKeys.chainInput(db, hubId) })
    app.call('adoptGrants', { hub: hubId, grants: await services.groupKeys.grantsFor(hubId, app.pubkey) })
    const docId = crypto.randomUUID()
    const sealed = app.call<HubTier>('sealTier', {
      doc: tagDoc(hubId, docId), tier: 'hub',
      plaintextHex: Buffer.from(JSON.stringify({ label: 'Made on iOS' }), 'utf8').toString('hex'), groups: [MEMBERS_GROUP],
    })

    const opened = await post({ hubId, adminSeed: founder.seedHex, op: 'open', typeRef: 'tag', docId, sealed: { ...sealed, format: 2 } })
    expect(opened.status).toBe(200)
    expect((await opened.json() as { value: unknown }).value).toEqual({ label: 'Made on iOS' })

    // The content AAD binds the document: the same tier read as another tag does not open.
    const other = await post({ hubId, adminSeed: founder.seedHex, op: 'open', typeRef: 'tag', docId: crypto.randomUUID(), sealed: { ...sealed, format: 2 } })
    expect(other.status).not.toBe(200)
  }, 30_000)

  it('refuses a body it cannot act on', async () => {
    const admin = await makeIdentity('fixture-hubvalue-refuse')
    const hubId = crypto.randomUUID()
    expect((await post({ hubId, adminSeed: 'nothex', op: 'readers' })).status).toBe(400)
    expect((await post({ hubId, adminSeed: admin.seedHex, op: 'seal', typeRef: 'not-a-type', docId: 'd', value: {} })).status).toBe(400)
    expect((await post({ hubId, adminSeed: admin.seedHex, op: 'seal', typeRef: 'tag', docId: 'd' })).status).toBe(400)
    expect((await post({ hubId, adminSeed: admin.seedHex, op: 'open', typeRef: 'tag', docId: 'd', sealed: { blob: 'ab' } })).status).toBe(400)
    expect((await post({ hubId, adminSeed: admin.seedHex, op: 'unknown', typeRef: 'tag', docId: 'd' })).status).toBe(400)
  })

  it('is not served without the test secret', async () => {
    const res = await devApp().request('/test-simulate/hub-value', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'readers' }),
    }, ENV)
    expect(res.status).toBe(404)
  })
})

describe('POST /test-simulate/hub-founding-groups (#4000)', () => {
  const post = (body: Record<string, unknown>, h: Record<string, string> = headers) => devApp().request('/test-simulate/hub-founding-groups', {
    method: 'POST', headers: h, body: JSON.stringify(body),
  }, ENV)

  it("creates every purpose group the app's founding creates, granted to a member device, and is idempotent", async () => {
    const founder = await makeIdentity('fixture-founding-groups')
    const hub = hubRow('fixture-founding-groups')
    await services.devFixtures.foundHub(hub, founder.seedHex)
    const app = await makeDevice('fixture-founding-groups-app')
    await services.devFixtures.setMemberBundles(hub.id, founder.seedHex, app.pubkey, ['role-volunteer'])
    expect((await services.groupKeys.currentEpochs(hub.id)).groups).toEqual([])

    expect((await post({ hubId: hub.id, founderSeed: founder.seedHex })).status).toBe(200)
    const purposeSubjects = async () => (await services.groupKeys.currentEpochs(hub.id)).groups.filter(g => g.kind === 'purpose').map(g => g.subject).sort()
    const expected = hubPurposeGroups(await services.hubChain.catalogVersion(hub.id)).map(g => g.subject).sort()
    expect(await purposeSubjects()).toEqual(expected)
    expect(expected).toEqual(expect.arrayContaining([ADMINS_GROUP.subject, MEMBERS_GROUP.subject, respondersGroup('sms').subject]))

    // The member device was granted the groups it reads: at least `members`.
    app.call('loadHub', { chain: await services.groupKeys.chainInput(db, hub.id) })
    const { adopted, alerts } = app.call<{ adopted: { group: string }[]; alerts: unknown[] }>('adoptGrants', { hub: hub.id, grants: await services.groupKeys.grantsFor(hub.id, app.pubkey) })
    expect(alerts).toEqual([])
    const members = (await services.groupKeys.currentEpochs(hub.id)).groups.find(g => g.subject === MEMBERS_GROUP.subject)!
    expect(adopted.map(a => a.group)).toContain(members.group)

    // Again: nothing new is signed.
    const head = await services.hubChain.head(db, hub.id)
    expect((await post({ hubId: hub.id, founderSeed: founder.seedHex })).status).toBe(200)
    expect(await services.hubChain.head(db, hub.id)).toEqual(head)
  }, 60_000)

  it('refuses a body it cannot act on, and is not served without the test secret', async () => {
    expect((await post({ hubId: crypto.randomUUID(), founderSeed: 'nothex' })).status).toBe(400)
    expect((await post({ founderSeed: 'ab'.repeat(32) })).status).toBe(400)
    expect((await post({ hubId: crypto.randomUUID(), founderSeed: 'ab'.repeat(32) }, { 'content-type': 'application/json' })).status).toBe(404)
  })
})

describe('seedSampleDataset', () => {
  it('founds the sample hub on a chain that lists every sample account with its bundles', async () => {
    await services.identity.ensureSampleAccounts(sampleIdentities(ENV))
    await seedSampleDataset(services, { ...ENV, ENVIRONMENT: 'development' })
    const members = await chainMembers(SAMPLE_HUB.id)
    const accounts = sampleIdentities(ENV)
    for (const account of accounts) {
      expect(members.has(account.pubkey)).toBe(true)
      expect((await cachedRoles(account.pubkey, SAMPLE_HUB.id)).length).toBeGreaterThan(0)
    }
    const links = await services.hubChain.allLinks(db, SAMPLE_HUB.id)
    expect(links[0].body.type).toBe('genesis')
    await services.hubs.purgeHub(SAMPLE_HUB.id, services.callRecordings)
  })

  // #3278: the sample admin founds the hub, so it holds a sigchain, and removing a
  // chain-holder keeps a shredded pubkey-only row. DELETE /test-seed-sample removes the
  // cast; the next seed asks for the same per-process keys and was refused with 409
  // "Hub founder is not an active user" — every @sample-dataset scenario after the first.
  it('seeds again after DELETE /test-seed-sample, putting back the admin row kept for its chain', async () => {
    const app = devApp()
    const admin = sampleIdentities(ENV).find(a => a.roleIds.includes('role-super-admin'))
    if (!admin) throw new Error('the sample cast has no super-admin')
    const adminRow = async () => (await db.select().from(users).where(eq(users.pubkey, admin.pubkey)))[0]
    const chain = () => db.select({ id: sigchainLinks.id, hash: sigchainLinks.hash })
      .from(sigchainLinks).where(eq(sigchainLinks.userPubkey, admin.pubkey)).orderBy(sigchainLinks.seqNo)
    // The stored phone and name are sealed afresh on every write (a random nonce), so
    // two rows that hold the same values differ in the seals: compare what they open to.
    const comparable = ({ createdAt: _c, updatedAt: _u, phoneSealed, nameSealed, ...rest }: typeof users.$inferSelect) => ({
      ...rest,
      phone: phoneSealed ? openUserPhone(phoneSealed, rest.pubkey, ENV.SERVER_KEK) : null,
      name: nameSealed ? openUserName(nameSealed, rest.pubkey, ENV.SERVER_KEK) : null,
    })

    expect((await app.request('/test-seed-sample', { method: 'POST', headers, body: '{}' }, ENV)).status).toBe(200)
    const seeded = await adminRow()
    const chainBefore = await chain()
    expect(chainBefore.length).toBeGreaterThan(0)

    expect((await app.request('/test-seed-sample', { method: 'DELETE', headers }, ENV)).status).toBe(200)
    const kept = await adminRow()
    expect(kept?.status).toBe('erased')
    expect(kept?.nameSealed).toBeNull()
    expect(await chain()).toEqual(chainBefore)

    const again = await app.request('/test-seed-sample', { method: 'POST', headers, body: '{}' }, ENV)
    expect(again.status, await again.clone().text()).toBe(200)
    const reseeded = await adminRow()
    if (!seeded || !reseeded) throw new Error('sample admin row missing')
    expect(comparable(reseeded)).toEqual(comparable(seeded))
    expect(await chain()).toEqual(chainBefore)
    expect((await chainMembers(SAMPLE_HUB.id)).has(admin.pubkey)).toBe(true)
    await services.hubs.purgeHub(SAMPLE_HUB.id, services.callRecordings)
    // Two full seeds of the fixed dataset and a teardown: ~3s alone, more beside the rest of the tier.
  }, 30_000)

  it('leaves a live sample account exactly as it is', async () => {
    const accounts = sampleIdentities(ENV)
    await services.identity.ensureSampleAccounts(accounts)
    const volunteer = accounts.find(a => a.roleIds.includes('role-volunteer'))
    if (!volunteer) throw new Error('the sample cast has no volunteer')
    await db.update(users).set({ nameSealed: sealUserName('renamed by a test', volunteer.pubkey, ENV.SERVER_KEK), availability: 'available' }).where(eq(users.pubkey, volunteer.pubkey))
    await services.identity.ensureSampleAccounts(accounts)
    const [row] = await db.select().from(users).where(eq(users.pubkey, volunteer.pubkey))
    expect(row?.nameSealed && openUserName(row.nameSealed, volunteer.pubkey, ENV.SERVER_KEK)).toBe('renamed by a test')
    expect(row?.availability).toBe('available')
  })
})
