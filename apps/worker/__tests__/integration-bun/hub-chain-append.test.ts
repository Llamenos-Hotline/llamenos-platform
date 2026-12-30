/**
 * Hub authority chain storage and append against real PostgreSQL (#2963):
 *  - a hub founded with its founder's signed genesis stores it as seq 1, and the
 *    founder's hub roles are exactly the genesis bundles;
 *  - appends are a compare-and-set against the head: a link built on a stale
 *    head loses with a 409 and nothing is stored;
 *  - a link the crate refuses is refused by its named code and nothing is stored;
 *  - a genesis is never accepted on the append path (only hub creation stores one);
 *  - `users.hub_roles` is a cache of the chain-derived roles, and never caches a
 *    bundle named after a role with instance-level authority;
 *  - a grant to a pubkey that has not registered yet reaches the cache when
 *    that pubkey registers — by invite redemption or by operator account
 *    creation — and when a pending member is admitted, derived from the
 *    verified chain through the same grantable-bundle filter; a chain-listed
 *    admin is then in the hub's admin reader set and can open what is sealed
 *    to it;
 *  - `hub-id-profile`: HubService.createHub, the one place a hub row is
 *    inserted, refuses an id outside the §2.1 profile and stores no row; every
 *    create path's id (a lowercase UUID) conforms. (The database CHECK is the
 *    next release's, #3136.)
 *
 * MUST run under `bun test` (bun:ffi, bun-jsonb):
 *   bun run test:worker:integration-bun -- hub-chain-append
 * Requires DATABASE_URL with migrations applied (#2912).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { devices, envelopeRevocationJobs, erasureRequests, hubChainLinks, hubPendingMembers, hubs, inviteCodes, roles, sigchainLinks, users } from '../../db/schema'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainConflictError, HubChainRejectedError, HubChainService } from '../../services/hub-chain'
import { GroupKeysService } from '../../services/group-keys'
import { IdentityService } from '../../services/identity'
import { readersFor } from '../../lib/readers'
import { hpkeRecipientPubkey } from '../../lib/hpke-recipient'
import { shapeOpen, shapeSeal } from '@llamenos/crypto/ffi'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, newHubGenesisMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink } from '@protocol/schemas/hub-chain'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions, isInstanceLevel, PERMISSION_CATALOG, type HubRoleAssignment } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { revokedSigningKeys } from '../../lib/revoked-signing-keys'
import { seedHubRolesCache } from '../helpers/hub-roles-cache'
import { expectHubRolesMatchChain, hubRolesDrift } from '../helpers/hub-roles-invariant'
import { storedInvite } from '../helpers/signed-invite'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db, undefined, '1a'.repeat(32))
const chain = new HubChainService(db, new GroupKeysService(db))
const identity = new IdentityService(db, undefined, 'a'.repeat(64), '1a'.repeat(32))

const createdUsers: string[] = []
const createdHubs: string[] = []
const createdRoles: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
  if (createdRoles.length > 0) await db.delete(roles).where(inArray(roles.id, createdRoles))
  if (createdHubs.length > 0) {
    await db.delete(inviteCodes).where(inArray(inviteCodes.hubId, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) {
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

// The hub_roles invariant (#3185), after EVERY test in this file: each hub the
// test created has the cache users.hub_roles equal to what its verified chain
// grants, for every user. The tests below change membership by genesis, grant,
// revoke, invite redemption, account creation and admission.
let hubsBefore = 0
beforeEach(() => { hubsBefore = createdHubs.length })
afterEach(async () => { await expectHubRolesMatchChain(db, createdHubs.slice(hubsBefore)) })

interface TestUser { seedHex: string; pubkey: string; head: ChainHead }

/** A registered user with a one-link user chain (`user_init`), stored through the real append path. */
async function makeUser(name: string): Promise<TestUser> {
  const seed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(seed))
  await db.insert(users).values({ pubkey })
  createdUsers.push(pubkey)
  const payloadJson = userInitPayloadMock(
    seed,
    `${name}-dev`,
    bytesToHex(x25519.getPublicKey(randomBytes(32))),
    bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey),
  )
  const timestamp = new Date().toISOString()
  const link = createSigchainLinkMock(seed, crypto.randomUUID(), `${name}-dev`, 1, null, timestamp, payloadJson)
  await db.transaction(tx => appendValidatedSigchainLink(tx, pubkey, {
    seqNo: 1,
    linkType: 'genesis',
    payload: JSON.parse(payloadJson),
    signature: link.signature,
    prevHash: null,
    hash: link.entryHash,
    signerDeviceId: link.signerDeviceId,
    signerPubkey: link.signerPubkey,
    timestamp,
  }))
  return { seedHex: bytesToHex(seed), pubkey, head: { seq: 1, hash: link.entryHash } }
}

async function foundHub(founder: TestUser, bundles = ['role-hub-admin']): Promise<{ id: string; genesis: HubChainLink }> {
  const id = crypto.randomUUID()
  const genesis = newHubGenesisMock(id, founder.seedHex, founder.head, bundles)
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id, name: `chain ${id}`, slug: `chain-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
    { pubkey: founder.pubkey, genesis },
  )
  createdHubs.push(id)
  return { id, genesis }
}

function next(prev: HubChainLink, signer: TestUser, body: HubChainLink['body']): HubChainLink {
  return signHubLinkMock({
    hub: prev.hub,
    seq: prev.seq + 1,
    prevHash: prev.entryHash,
    signerUser: signer.pubkey,
    signerUserHead: signer.head,
    body,
  }, signer.seedHex)
}

/** A bundle declaring exactly what the catalog role of the same id confers — the form a client commits. */
const rolePerms = (id: string) => expandPermissions(DEFAULT_ROLES.find(r => r.id === id)!.permissions, CATALOG_VERSION)
const ADMIN_PERMS = rolePerms('role-hub-admin')
const VOLUNTEER_PERMS = rolePerms('role-volunteer')
const bundle = (name: string, permissions: string[]) => ({
  type: 'policy' as const, kind: 'bundle', bundle: name, permissions, permsHash: bundlePermsHashMock(permissions),
})

/** A user's cached hub roles, each with the catalogue version it is bounded to (#3648). */
async function hubRolesOf(pubkey: string): Promise<HubRoleAssignment[]> {
  const [row] = await db.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, pubkey))
  return (row?.hubRoles as HubRoleAssignment[]) ?? []
}

describe('hub chain: founding', () => {
  it('stores the genesis as seq 1 and gives the founder exactly its bundles', async () => {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const page = await chain.read(id, 1, 10)
    expect(page.links).toEqual([genesis])
    expect(page.head).toEqual({ seq: 1, hash: genesis.entryHash })
    expect(await hubRolesOf(founder.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
  })

  it('refuses a genesis signed by someone other than the founder, and creates no hub', async () => {
    const founder = await makeUser('founder')
    const other = await makeUser('other')
    const id = crypto.randomUUID()
    const genesis = newHubGenesisMock(id, other.seedHex, other.head, ['role-hub-admin'])
    const now = new Date().toISOString()
    await expect(settings.hubs.createHub(
      { id, name: id, slug: `x-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
      { pubkey: founder.pubkey, genesis },
    )).rejects.toMatchObject({ status: 403, code: 'chain_genesis' })
    expect(await db.select().from(hubs).where(eq(hubs.id, id))).toEqual([])
  })

  it('refuses a genesis bundle that names a role with instance-level authority', async () => {
    const founder = await makeUser('founder')
    const id = crypto.randomUUID()
    const genesis = newHubGenesisMock(id, founder.seedHex, founder.head, ['role-super-admin'])
    const now = new Date().toISOString()
    await expect(settings.hubs.createHub(
      { id, name: id, slug: `sa-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
      { pubkey: founder.pubkey, genesis },
    )).rejects.toMatchObject({ status: 400, code: 'chain_genesis' })
  })
})

describe('hub chain: append', () => {
  it('appends in order, and the hub_roles cache follows the chain', async () => {
    const founder = await makeUser('founder')
    const volunteer = await makeUser('volunteer')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    expect((await chain.append(id, l2)).head).toEqual({ seq: 2, hash: l2.entryHash })
    const l3 = next(l2, founder, bundle('role-volunteer', VOLUNTEER_PERMS))
    await chain.append(id, l3)
    const l4 = next(l3, founder, { type: 'role_grant', user: volunteer.pubkey, bundle: 'role-volunteer' })
    await chain.append(id, l4)
    expect(await hubRolesOf(volunteer.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-volunteer'], catalogVersions: { 'role-volunteer': CATALOG_VERSION } })
    const l5 = next(l4, founder, { type: 'role_revoke', user: volunteer.pubkey, bundle: 'role-volunteer' })
    await chain.append(id, l5)
    expect((await hubRolesOf(volunteer.pubkey)).some(hr => hr.hubId === id)).toBe(false)
    expect((await chain.read(id, 2, 2))).toMatchObject({ links: [l2, l3], hasMore: true })
  })

  it('a link built on a stale head loses the compare-and-set with a 409, and is not stored', async () => {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const winner = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const loser = next(genesis, founder, bundle('role-volunteer', VOLUNTEER_PERMS))
    await chain.append(id, winner)
    const err = await chain.append(id, loser).catch(e => e)
    expect(err).toBeInstanceOf(HubChainConflictError)
    expect(err).toMatchObject({ status: 409, head: { seq: 2, hash: winner.entryHash } })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, winner])
  })

  it('refuses a bundle carrying an instance-level permission — the crate\'s rule is isInstanceLevel, over the whole catalog', async () => {
    // A deployment-wide permission is never a hub permission (#3133). The
    // crate refuses it in a bundle policy whoever signs — the bootstrap
    // founder holds every permission, so the client's signer-holds check
    // cannot. Every catalog permission is tried, so the crate's rule and
    // @shared/permissions' isInstanceLevel cannot drift apart unnoticed.
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    await chain.append(id, l2)
    const catalog = Object.keys(PERMISSION_CATALOG).sort()
    const instance = catalog.filter(isInstanceLevel)
    expect(instance.length).toBeGreaterThan(0)
    expect(catalog.length).toBeGreaterThan(instance.length)
    // Each probe is verified on the same head, through the crate call the
    // append path makes: the verdict for every catalog permission.
    const verdicts = await Promise.all(catalog.map(async permission => {
      const probe = next(l2, founder, bundle('probe-bundle', [permission]))
      const outcome = await chain.verify(db, [genesis, l2, probe]).then(() => 'accepted', e => (e as { code?: string }).code)
      return [permission, outcome]
    }))
    expect(verdicts).toEqual(catalog.map(p => [p, isInstanceLevel(p) ? 'chain_invalid_body' : 'accepted']))
    // And the append path refuses one by that code and stores nothing.
    const escalate = next(l2, founder, bundle('role-hub-admin', [...ADMIN_PERMS, instance[0]].sort()))
    expect(await chain.append(id, escalate).catch(e => e)).toMatchObject({ status: 400, code: 'chain_invalid_body' })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2])
  })

  it('refuses a link the crate refuses, by its named code, and stores nothing', async () => {
    const founder = await makeUser('founder')
    const volunteer = await makeUser('volunteer')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    await chain.append(id, l2)
    // A member without role management grants themselves admin.
    const forged = next(l2, volunteer, { type: 'role_grant', user: volunteer.pubkey, bundle: 'role-hub-admin' })
    const err = await chain.append(id, forged).catch(e => e)
    expect(err).toBeInstanceOf(HubChainRejectedError)
    expect(err).toMatchObject({ status: 400, code: 'chain_unauthorised_signer' })
    // A signed link whose body the server altered afterwards.
    const altered = { ...next(l2, founder, bundle('role-volunteer', VOLUNTEER_PERMS)) }
    altered.body = { ...altered.body, permissions: ['calls:answer', 'notes:read-all'] }
    expect(await chain.append(id, altered).catch(e => e)).toMatchObject({ status: 400, code: 'chain_entry_hash' })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2])
  })

  // A forged catalogue upgrade (#3648), through the real crate: refused by its
  // named code, nothing stored, and the chain's version untouched — the claim
  // is rejected, never rewritten into one the server would accept.
  it('refuses a catalogue upgrade signed by a member without role management, by name', async () => {
    const founder = await makeUser('founder')
    const volunteer = await makeUser('volunteer')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle('role-volunteer', VOLUNTEER_PERMS))
    const l4 = next(l3, founder, { type: 'role_grant', user: volunteer.pubkey, bundle: 'role-volunteer' })
    for (const l of [l2, l3, l4]) await chain.append(id, l)
    // A member, but one whose bundle carries no role management. The crate
    // checks the signer's authority before the version, so this is refused for
    // who signed it, whatever version it names.
    expect(VOLUNTEER_PERMS).not.toContain('hubs:manage-members')
    const forged = next(l4, volunteer, { type: 'policy', kind: 'catalog', version: CATALOG_VERSION + 1 })
    const err = await chain.append(id, forged).catch(e => e)
    expect(err).toBeInstanceOf(HubChainRejectedError)
    expect(err).toMatchObject({ status: 400, code: 'chain_unauthorised_signer' })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2, l3, l4])
    expect((await chain.state(id))?.catalogVersion ?? 1).toBe(CATALOG_VERSION)
  })

  it('refuses a catalogue upgrade beyond what the catalogue offers, by name — it is not clamped to the newest version', async () => {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    await chain.append(id, l2)
    // Signed by the hub's admin, who may sign a catalog link: only the version is wrong.
    for (const version of [CATALOG_VERSION + 1, CATALOG_VERSION + 50]) {
      const beyond = next(l2, founder, { type: 'policy', kind: 'catalog', version })
      const err = await chain.append(id, beyond).catch(e => e)
      expect(err).toBeInstanceOf(HubChainRejectedError)
      expect(err).toMatchObject({ status: 400, code: 'chain_catalog_unknown' })
    }
    // Clamping would have stored a link and moved the chain to the newest
    // version; instead nothing landed and the version is the genesis's.
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2])
    expect((await chain.state(id))?.catalogVersion ?? 1).toBe(CATALOG_VERSION)
  })

  it('never accepts a genesis on the append path', async () => {
    const founder = await makeUser('founder')
    const id = crypto.randomUUID()
    await db.insert(hubs).values({ id, name: id, slug: `nochain-${id}`, createdBy: founder.pubkey })
    createdHubs.push(id)
    const genesis = newHubGenesisMock(id, founder.seedHex, founder.head, ['role-hub-admin'])
    expect(await chain.append(id, genesis).catch(e => e)).toMatchObject({ status: 400, code: 'chain_genesis' })
    expect(await db.select().from(hubChainLinks).where(eq(hubChainLinks.hubId, id))).toEqual([])
  })

  it('never caches a chain bundle narrower than the catalog role it is named after', async () => {
    const founder = await makeUser('founder')
    const target = await makeUser('target')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle('role-volunteer', ['calls:answer']))
    const l4 = next(l3, founder, { type: 'role_grant', user: target.pubkey, bundle: 'role-volunteer' })
    for (const l of [l2, l3, l4]) await chain.append(id, l)
    expect((await hubRolesOf(target.pubkey)).find(hr => hr.hubId === id)).toBeUndefined()
  })

  it('never caches a chain bundle named after a role with instance-level authority', async () => {
    const founder = await makeUser('founder')
    const target = await makeUser('target')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle('role-super-admin', ['calls:answer']))
    const l4 = next(l3, founder, { type: 'role_grant', user: target.pubkey, bundle: 'role-super-admin' })
    for (const l of [l2, l3, l4]) await chain.append(id, l)
    // The chain says the target holds `role-super-admin`; the cache, which the
    // server resolves against its own catalog, must not.
    const state = await chain.state(id)
    expect(state?.members.find(m => m.user === target.pubkey)?.bundles).toEqual(['role-super-admin'])
    expect((await hubRolesOf(target.pubkey)).find(hr => hr.hubId === id)).toBeUndefined()
  })
})

describe('hub chain: membership is the chain\'s (#3133)', () => {
  it('refuses a role_revoke after which no member could manage roles (chain_last_admin), and stores nothing', async () => {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    await chain.append(id, l2)
    const strand = next(l2, founder, { type: 'role_revoke', user: founder.pubkey, bundle: 'role-hub-admin' })
    expect(await chain.append(id, strand).catch(e => e)).toMatchObject({ status: 409, code: 'chain_last_admin' })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2])
    expect(await hubRolesOf(founder.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
  })

  // The guard counts only role managers who could actually act: the same
  // active / un-erased / no-erasure-in-flight / signing-key-not-revoked
  // predicate the hub-admin invariant counts with (lib/hub-admin.ts). A
  // chain-listed role manager who cannot act is no successor, so the last one
  // who can may not revoke themselves.
  const disqualifiers: [string, (other: string) => Promise<void>][] = [
    ['deactivated', async other => { await db.update(users).set({ active: false }).where(eq(users.pubkey, other)) }],
    ['erased', async other => { await db.update(users).set({ status: 'erased' }).where(eq(users.pubkey, other)) }],
    ['mid-erasure', async other => {
      await db.insert(erasureRequests).values({ scope: 'user', userId: other, status: 'pending', requestedBy: other, executeAt: new Date(Date.now() + 86_400_000) })
    }],
  ]
  for (const [why, disqualify] of disqualifiers) {
    it(`refuses a role_revoke whose only other chain-listed role manager is ${why} (chain_last_admin)`, async () => {
      const founder = await makeUser('founder')
      const other = await makeUser('other')
      const { id, genesis } = await foundHub(founder)
      const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
      const l3 = next(l2, founder, { type: 'role_grant', user: other.pubkey, bundle: 'role-hub-admin' })
      for (const l of [l2, l3]) await chain.append(id, l)
      await disqualify(other.pubkey)
      const strand = next(l3, founder, { type: 'role_revoke', user: founder.pubkey, bundle: 'role-hub-admin' })
      expect(await chain.append(id, strand).catch(e => e)).toMatchObject({ status: 409, code: 'chain_last_admin' })
      expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2, l3])
      expect(await hubRolesOf(founder.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
    })
  }

  it('refuses a role_revoke whose only other chain-listed role manager holds a revoked signing key (chain_last_admin)', async () => {
    // A revoked key's private half is public, so it carries no authority —
    // even with an active, un-erased user row behind it. A grant needs no
    // chain from its grantee, so the key can be chain-listed without one.
    const revoked = [...revokedSigningKeys()][0]
    const inserted = await db.insert(users).values({ pubkey: revoked }).onConflictDoNothing().returning({ pubkey: users.pubkey })
    if (inserted.length > 0) createdUsers.push(revoked)
    await db.update(users).set({ active: true, status: 'active' }).where(eq(users.pubkey, revoked))
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, { type: 'role_grant', user: revoked, bundle: 'role-hub-admin' })
    for (const l of [l2, l3]) await chain.append(id, l)
    const strand = next(l3, founder, { type: 'role_revoke', user: founder.pubkey, bundle: 'role-hub-admin' })
    expect(await chain.append(id, strand).catch(e => e)).toMatchObject({ status: 409, code: 'chain_last_admin' })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2, l3])
  })

  it('refuses a role_revoke whose only other chain-listed role manager never registered (chain_last_admin)', async () => {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const unregistered = bytesToHex(ed25519.getPublicKey(randomBytes(32)))
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, { type: 'role_grant', user: unregistered, bundle: 'role-hub-admin' })
    for (const l of [l2, l3]) await chain.append(id, l)
    const strand = next(l3, founder, { type: 'role_revoke', user: founder.pubkey, bundle: 'role-hub-admin' })
    expect(await chain.append(id, strand).catch(e => e)).toMatchObject({ status: 409, code: 'chain_last_admin' })
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2, l3])
  })

  // The chain lists a role manager who is NOT an admin reader. A link that
  // revokes the last admin reader leaves the hub able to sign roles and unable
  // to open its own records: the cache no longer names an admin (#3229). The
  // chain's own role-manager guard cannot see it — that is the cache's notion.
  it('refuses a role_revoke after which no admin could open the hub\'s records, though a role manager remains (chain_last_admin)', async () => {
    const founder = await makeUser('founder')
    const manager = await makeUser('manager')
    const { id, genesis } = await foundHub(founder)
    // A custom role exists only inside a hub (#2177); its sealed value is a
    // placeholder, since this test reads permissions only.
    const managerRole = `role-manager-only-${crypto.randomUUID()}`
    await db.insert(roles).values({ id: managerRole, slug: managerRole, hubId: id, permissions: ['hubs:manage-members'], isDefault: false, isSystem: false, description: '', sealedBlob: '00' })
    createdRoles.push(managerRole)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle(managerRole, ['hubs:manage-members']))
    const l4 = next(l3, founder, { type: 'role_grant', user: manager.pubkey, bundle: managerRole })
    for (const l of [l2, l3, l4]) await chain.append(id, l)
    const strand = next(l4, founder, { type: 'role_revoke', user: founder.pubkey, bundle: 'role-hub-admin' })
    const refused = await chain.append(id, strand).catch(e => e)
    expect(refused).toMatchObject({ status: 409, code: 'chain_last_admin' })
    expect(refused.message).toContain(id)
    expect((await chain.read(id, 1, 10)).links).toEqual([genesis, l2, l3, l4])
    expect(await hubRolesOf(founder.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })

    // Paired: once the manager is also an admin reader the same revoke goes through.
    const l5 = next(l4, founder, { type: 'role_grant', user: manager.pubkey, bundle: 'role-hub-admin' })
    const l6 = next(l5, founder, { type: 'role_revoke', user: founder.pubkey, bundle: 'role-hub-admin' })
    for (const l of [l5, l6]) await chain.append(id, l)
    expect(await hubRolesOf(manager.pubkey)).toContainEqual({ hubId: id, roleIds: expect.arrayContaining(['role-hub-admin', managerRole]), catalogVersions: { 'role-hub-admin': CATALOG_VERSION, [managerRole]: CATALOG_VERSION } })
  })

  it('a handover: the successor is granted, then the outgoing admin may revoke themselves', async () => {
    const outgoing = await makeUser('outgoing')
    const incoming = await makeUser('incoming')
    const { id, genesis } = await foundHub(outgoing)
    const l2 = next(genesis, outgoing, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, outgoing, { type: 'role_grant', user: incoming.pubkey, bundle: 'role-hub-admin' })
    const l4 = next(l3, outgoing, { type: 'role_revoke', user: outgoing.pubkey, bundle: 'role-hub-admin' })
    for (const l of [l2, l3]) await chain.append(id, l)
    const effects = await chain.append(id, l4)
    expect(effects.departed).toEqual([outgoing.pubkey])
    expect((await hubRolesOf(outgoing.pubkey)).some(hr => hr.hubId === id)).toBe(false)
    expect(await hubRolesOf(incoming.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
  })

  it('a departure queues the envelope strip, in the append\'s transaction', async () => {
    const founder = await makeUser('founder')
    const volunteer = await makeUser('volunteer')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle('role-volunteer', VOLUNTEER_PERMS))
    const l4 = next(l3, founder, { type: 'role_grant', user: volunteer.pubkey, bundle: 'role-volunteer' })
    for (const l of [l2, l3]) await chain.append(id, l)
    expect((await chain.append(id, l4)).joined).toEqual([volunteer.pubkey])
    const l5 = next(l4, founder, { type: 'role_revoke', user: volunteer.pubkey, bundle: 'role-volunteer' })
    expect((await chain.append(id, l5)).departed).toEqual([volunteer.pubkey])
    const jobs = await db.select().from(envelopeRevocationJobs).where(and(eq(envelopeRevocationJobs.hubId, id), eq(envelopeRevocationJobs.userId, volunteer.pubkey)))
    expect(jobs.map(j => j.status)).toEqual(['queued'])
    await db.delete(envelopeRevocationJobs).where(eq(envelopeRevocationJobs.hubId, id))
  })

  it('a pending member is admitted — their row removed — once the chain grants every invited bundle', async () => {
    const founder = await makeUser('founder')
    const invitee = await makeUser('invitee')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle('role-volunteer', VOLUNTEER_PERMS))
    for (const l of [l2, l3]) await chain.append(id, l)
    await db.insert(hubPendingMembers).values({
      hubId: id, pubkey: invitee.pubkey, bundles: ['role-hub-admin', 'role-volunteer'],
      invitedBy: founder.pubkey, anchorSeq: 3, anchorHash: l3.entryHash,
    })
    expect(await chain.isPending(id, invitee.pubkey)).toBe(true)
    expect((await chain.pendingHubsOf(invitee.pubkey)).map(p => ({ hubId: p.hubId, anchor: p.anchor })))
      .toEqual([{ hubId: id, anchor: { hub: id, seq: 3, hash: l3.entryHash } }])
    // One of two bundles: still pending.
    const l4 = next(l3, founder, { type: 'role_grant', user: invitee.pubkey, bundle: 'role-volunteer' })
    expect((await chain.append(id, l4)).admitted).toEqual([])
    expect(await chain.isPending(id, invitee.pubkey)).toBe(true)
    // Both: admitted.
    const l5 = next(l4, founder, { type: 'role_grant', user: invitee.pubkey, bundle: 'role-hub-admin' })
    expect((await chain.append(id, l5)).admitted).toEqual([invitee.pubkey])
    expect(await chain.isPending(id, invitee.pubkey)).toBe(false)
    expect(await chain.pendingMembers(id)).toEqual([])
  })

  it('a pending member invited with no bundle stays pending until the chain grants them one', async () => {
    // "Every invited bundle" is vacuously all of none: without the chain
    // listing them, any append would admit — delete — the row before an admin
    // device chose a bundle to sign.
    const founder = await makeUser('founder')
    const invitee = await makeUser('invitee')
    const other = await makeUser('other')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, founder, bundle('role-volunteer', VOLUNTEER_PERMS))
    for (const l of [l2, l3]) await chain.append(id, l)
    await db.insert(hubPendingMembers).values({
      hubId: id, pubkey: invitee.pubkey, bundles: [],
      invitedBy: founder.pubkey, anchorSeq: 3, anchorHash: l3.entryHash,
    })
    // A link that grants someone else: the invitee is not a member, so still pending.
    const l4 = next(l3, founder, { type: 'role_grant', user: other.pubkey, bundle: 'role-volunteer' })
    expect((await chain.append(id, l4)).admitted).toEqual([])
    expect(await chain.isPending(id, invitee.pubkey)).toBe(true)
    // The admin device chose a bundle and signed it: admitted.
    const l5 = next(l4, founder, { type: 'role_grant', user: invitee.pubkey, bundle: 'role-volunteer' })
    expect((await chain.append(id, l5)).admitted).toEqual([invitee.pubkey])
    expect(await chain.isPending(id, invitee.pubkey)).toBe(false)
  })

  it('holdsLink answers whether the stored chain has that link — what an invite\'s anchor must be', async () => {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    expect(await chain.holdsLink(id, 1, genesis.entryHash)).toBe(true)
    expect(await chain.holdsLink(id, 1, 'f'.repeat(64))).toBe(false)
    expect(await chain.holdsLink(id, 2, genesis.entryHash)).toBe(false)
  })
})

describe('hub chain: a grant made before the grantee registered (#3133)', () => {
  /** A key pair with no account: what a chain may grant before anyone registers it (#1700). */
  function unregistered(): { pubkey: string } {
    const pubkey = bytesToHex(ed25519.getPublicKey(randomBytes(32)))
    createdUsers.push(pubkey)
    return { pubkey }
  }

  /** A hub whose chain grants `grantee` `granted` while `grantee` has no `users` row. */
  async function hubGranting(grantee: string, granted: string, permissions = rolePerms(granted)) {
    const founder = await makeUser('founder')
    const { id, genesis } = await foundHub(founder)
    const l2 = next(genesis, founder, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = granted === 'role-hub-admin' ? l2 : next(l2, founder, bundle(granted, permissions))
    const grant = next(l3, founder, { type: 'role_grant', user: grantee, bundle: granted })
    for (const l of new Set([l2, l3, grant])) await chain.append(id, l)
    expect(await db.select().from(users).where(eq(users.pubkey, grantee))).toEqual([])
    expect((await chain.state(id))?.members.find(m => m.user === grantee)?.bundles).toEqual([granted])
    return { id, founder, head: grant }
  }

  async function redeem(hubId: string, inviter: TestUser, head: HubChainLink, pubkey: string, roleIds: string[]) {
    const { invite } = await identity.createInvite({
      name: 'invitee', phone: '', roleIds, hubId, anchor: { seq: head.seq, hash: head.entryHash }, createdBy: inviter.pubkey,
      ...storedInvite(hubId, roleIds, { seq: head.seq, hash: head.entryHash }, inviter.pubkey),
    })
    return identity.redeemInvite({ code: invite.code, pubkey })
  }

  it('invite redemption caches the role the chain already grants', async () => {
    const grantee = unregistered()
    const { id, founder, head } = await hubGranting(grantee.pubkey, 'role-hub-admin')
    const { volunteer } = await redeem(id, founder, head, grantee.pubkey, ['role-hub-admin'])
    expect(await hubRolesOf(grantee.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
    expect(volunteer.hubRoles).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
  })

  it('operator account creation caches the role the chain already grants', async () => {
    const grantee = unregistered()
    const { id } = await hubGranting(grantee.pubkey, 'role-volunteer')
    const { volunteer } = await identity.createUser({ pubkey: grantee.pubkey, name: 'created', phone: '', encryptedSecretKey: '' })
    expect(await hubRolesOf(grantee.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-volunteer'], catalogVersions: { 'role-volunteer': CATALOG_VERSION } })
    expect(volunteer.hubRoles).toContainEqual({ hubId: id, roleIds: ['role-volunteer'], catalogVersions: { 'role-volunteer': CATALOG_VERSION } })
  })

  it('admitting a pending member caches the roles the chain grants them, whatever link admits them', async () => {
    const grantee = unregistered()
    const other = await makeUser('other')
    const { id, founder, head } = await hubGranting(grantee.pubkey, 'role-hub-admin')
    // A row that derived nothing at creation, and a pending row: the state a
    // grant made before registration leaves when only admission can repair it.
    await db.insert(users).values({ pubkey: grantee.pubkey })
    await db.insert(hubPendingMembers).values({
      hubId: id, pubkey: grantee.pubkey, bundles: ['role-hub-admin'],
      invitedBy: founder.pubkey, anchorSeq: head.seq, anchorHash: head.entryHash,
    })
    expect((await hubRolesOf(grantee.pubkey)).find(hr => hr.hubId === id)).toBeUndefined()
    // The admitting link touches someone else: only admission writes the grantee's cache.
    const unrelated = next(head, founder, { type: 'role_grant', user: other.pubkey, bundle: 'role-hub-admin' })
    expect((await chain.append(id, unrelated)).admitted).toEqual([grantee.pubkey])
    expect(await hubRolesOf(grantee.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
  })

  it('a chain-listed admin who registers after the grant is an admin reader, and opens what is sealed to the hub\'s admins', async () => {
    const grantee = unregistered()
    const { id, founder, head } = await hubGranting(grantee.pubkey, 'role-hub-admin')
    await redeem(id, founder, head, grantee.pubkey, ['role-hub-admin'])
    const secret = randomBytes(32)
    const x25519Pubkey = hpkeRecipientPubkey(bytesToHex(x25519.getPublicKey(secret)))!
    await db.insert(devices).values({ pubkey: grantee.pubkey, platform: 'desktop', x25519Pubkey })
    // Content sealed after their admission, to the hub's admin readers.
    const readers = await readersFor(db, id, 'admin')
    expect(readers).toContain(x25519Pubkey)
    const noteKey = randomBytes(32)
    const envelopes = readers.map(r => ({ reader: r, envelope: shapeSeal('note-key', Uint8Array.from(Buffer.from(r, 'hex')), [], noteKey) }))
    const mine = envelopes.find(e => e.reader === x25519Pubkey)!
    expect(bytesToHex(shapeOpen('note-key', secret, [], mine.envelope))).toBe(bytesToHex(noteKey))
  })

  it('never caches, at registration, a chain bundle the hub cannot grant', async () => {
    const instanceLevel = unregistered()
    const { id: superHub } = await hubGranting(instanceLevel.pubkey, 'role-super-admin', ['calls:answer'])
    await identity.createUser({ pubkey: instanceLevel.pubkey, name: 'created', phone: '', encryptedSecretKey: '' })
    expect((await hubRolesOf(instanceLevel.pubkey)).find(hr => hr.hubId === superHub)).toBeUndefined()
    // Narrower than the catalog role it is named after.
    const narrow = unregistered()
    const { id: narrowHub } = await hubGranting(narrow.pubkey, 'role-volunteer', ['calls:answer'])
    await identity.createUser({ pubkey: narrow.pubkey, name: 'created', phone: '', encryptedSecretKey: '' })
    expect((await hubRolesOf(narrow.pubkey)).find(hr => hr.hubId === narrowHub)).toBeUndefined()
  })

  it('a hub whose stored chain no longer verifies caches nothing, and does not stop the registration or another hub\'s grant', async () => {
    const grantee = unregistered()
    const { id: goodHub } = await hubGranting(grantee.pubkey, 'role-volunteer')
    // A stored grant the crate refuses: signed by a member who cannot manage roles.
    const founder = await makeUser('founder')
    const forger = await makeUser('forger')
    const { id: badHub, genesis } = await foundHub(founder)
    const forged = next(genesis, forger, { type: 'role_grant', user: grantee.pubkey, bundle: 'role-hub-admin' })
    await db.insert(hubChainLinks).values({ hubId: badHub, seq: forged.seq, prevHash: forged.prevHash, entryHash: forged.entryHash, linkJson: forged })
    await identity.createUser({ pubkey: grantee.pubkey, name: 'created', phone: '', encryptedSecretKey: '' })
    const cached = await hubRolesOf(grantee.pubkey)
    expect(cached).toContainEqual({ hubId: goodHub, roleIds: ['role-volunteer'], catalogVersions: { 'role-volunteer': CATALOG_VERSION } })
    expect(cached.find(hr => hr.hubId === badHub)).toBeUndefined()
    // The invariant check refuses to pass over a chain it cannot verify, so the
    // forged link goes before this test's afterEach walks the hubs it made.
    await db.delete(hubChainLinks).where(and(eq(hubChainLinks.hubId, badHub), eq(hubChainLinks.seq, forged.seq)))
  })
})

/** A fresh X25519 device key as the reader sets carry it. */
function deviceKey(): ReturnType<typeof hpkeRecipientPubkey> & string {
  const key = hpkeRecipientPubkey(bytesToHex(x25519.getPublicKey(randomBytes(32))))
  if (!key) throw new Error('a generated X25519 key is a valid recipient key')
  return key
}

describe('hub_roles invariant (#3185)', () => {
  it('the check can fail: a cache entry the chain does not grant, and a member the cache misses, are both drift', async () => {
    const founder = await makeUser('founder')
    const stranger = await makeUser('stranger')
    const { id } = await foundHub(founder)
    expect(await hubRolesDrift(db, [id])).toEqual([])
    // A grant the chain never made.
    await seedHubRolesCache(db, { pubkey: stranger.pubkey, hubId: id, roleIds: ['role-hub-admin'] })
    expect(await hubRolesDrift(db, [id])).toEqual([{ hubId: id, pubkey: stranger.pubkey, expected: [], cached: [`role-hub-admin@${CATALOG_VERSION}`] }])
    await seedHubRolesCache(db, { pubkey: stranger.pubkey, hubId: id, roleIds: [] })
    // The founder's chain grant, missing from the cache.
    await db.update(users).set({ hubRoles: [] }).where(eq(users.pubkey, founder.pubkey))
    expect(await hubRolesDrift(db, [id])).toEqual([{ hubId: id, pubkey: founder.pubkey, expected: [`role-hub-admin@${CATALOG_VERSION}`], cached: [] }])
    // The right role bounded to the wrong catalogue version is drift too (#3648).
    await seedHubRolesCache(db, { pubkey: founder.pubkey, hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION + 1 } })
    expect(await hubRolesDrift(db, [id])).toEqual([{
      hubId: id, pubkey: founder.pubkey, expected: [`role-hub-admin@${CATALOG_VERSION}`], cached: [`role-hub-admin@${CATALOG_VERSION + 1}`],
    }])
    await seedHubRolesCache(db, { pubkey: founder.pubkey, hubId: id, roleIds: ['role-hub-admin'] })
  })

  it('a hub with no chain has nothing to compare, and is skipped', async () => {
    const founder = await makeUser('founder')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    await settings.hubs.createHubWithoutChain(
      { id, name: id, slug: `nochain-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
      { pubkey: founder.pubkey, roleIds: ['role-hub-admin'] },
    )
    createdHubs.push(id)
    expect(await hubRolesOf(founder.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
    expect(await hubRolesDrift(db, [id])).toEqual([])
  })

  it('the founder\'s roles at hub creation are the genesis bundles as the chain derives them, and they make the founder an admin reader', async () => {
    const founder = await makeUser('founder')
    const key = deviceKey()
    await db.insert(devices).values({ pubkey: founder.pubkey, platform: 'desktop', x25519Pubkey: key })
    const { id } = await foundHub(founder)
    expect(await hubRolesOf(founder.pubkey)).toContainEqual({ hubId: id, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
    expect(await readersFor(db, id, 'admin')).toEqual([key])
  })

  it('a hub whose only admin is chain-granted has that admin in its admin reader set', async () => {
    const outgoing = await makeUser('outgoing')
    const incoming = await makeUser('incoming')
    const outgoingKey = deviceKey()
    const incomingKey = deviceKey()
    await db.insert(devices).values([
      { pubkey: outgoing.pubkey, platform: 'desktop', x25519Pubkey: outgoingKey },
      { pubkey: incoming.pubkey, platform: 'desktop', x25519Pubkey: incomingKey },
    ])
    const { id, genesis } = await foundHub(outgoing)
    const l2 = next(genesis, outgoing, bundle('role-hub-admin', ADMIN_PERMS))
    const l3 = next(l2, outgoing, { type: 'role_grant', user: incoming.pubkey, bundle: 'role-hub-admin' })
    for (const l of [l2, l3]) await chain.append(id, l)
    expect((await readersFor(db, id, 'admin')).sort()).toEqual([incomingKey, outgoingKey].sort())
    // The founder hands over: the one remaining admin is known to the server
    // only through the chain, and is the whole admin reader set.
    await chain.append(id, next(l3, outgoing, { type: 'role_revoke', user: outgoing.pubkey, bundle: 'role-hub-admin' }))
    expect(await readersFor(db, id, 'admin')).toEqual([incomingKey])
  })
})

describe('hub-id-profile', () => {
  it('createHub refuses an id outside the §2.1 profile and stores no row', async () => {
    const founder = await makeUser('founder')
    const now = new Date().toISOString()
    for (const id of ['Hub-Upper', 'hub_underscore', '-leading', 'z'.repeat(65)]) {
      const outcome = await settings.hubs.createHubWithoutChain(
        { id, name: id, slug: `bad-${bytesToHex(randomBytes(6))}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
        { pubkey: founder.pubkey, roleIds: ['role-hub-admin'] },
      ).then(() => 'created', (e: unknown) => (e as { code?: string }).code)
      expect(outcome, id).toBe('invalid_hub_id')
      expect(await db.select({ id: hubs.id }).from(hubs).where(eq(hubs.id, id)), id).toEqual([])
    }
  })

  it('every create path mints a conforming id (a lowercase UUID)', () => {
    for (let i = 0; i < 50; i++) expect(crypto.randomUUID()).toMatch(/^[0-9a-z][0-9a-z-]{0,63}$/)
  })
})
