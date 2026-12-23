/**
 * What a hub role confers is what its signed bundle declares (#2821, #3648):
 * the unit matrix (unit/named-permission-binding.test.ts) again, over real HTTP.
 * A listening server, the real hub, chain and shift routers behind the real
 * hubContext, real PostgreSQL, and the real crate verifying every signed link.
 *
 * Each case does what an admin device does. It asks `GET /hubs/:id/bundles` for
 * the set to sign, signs a bundle, grants it with `POST /hubs/:id/chain`, and
 * then the member calls the routes the permissions gate. The one stand-in is the
 * request signature: the caller is named in a header, then loaded from the
 * database with their roles exactly as the auth middleware loads them.
 *
 * MUST run under `bun test` (bun:ffi, bun-jsonb):
 *   bun run test:worker:integration-bun -- named-permission-binding
 * Requires DATABASE_URL with migrations applied (#2912).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { devices, hubs, roles, sigchainLinks, users } from '../../db/schema'
import { createServices } from '../../services'
import { invalidateRolesCache } from '../../services/roles'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { hubContext } from '../../middleware/hub'
import hubsRoutes from '../../routes/hubs'
import hubChainRoutes from '../../routes/hub-chain'
import shiftsRoutes from '../../routes/shifts'
import type { AppEnv } from '../../types'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink } from '@protocol/schemas/hub-chain'
import { DEFAULT_ROLES, expandPermissions, resolvePermissions } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { expectHubRolesMatchChain } from '../helpers/hub-roles-invariant'

const db = createDatabase(requireDatabaseUrl())
const services = createServices(db, { serverKek: 'a'.repeat(64), hmacSecret: 'd'.repeat(64), env: {} })

const createdUsers: string[] = []
const createdHubs: string[] = []
const createdRoles: string[] = []

const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  const user = await services.identity.getUserInternal(c.req.header('x-test-pubkey') ?? '')
  if (!user) return c.json({ error: 'Authentication failed' }, 401)
  const { roles: allRoles } = await services.roles.getRoles()
  c.set('services', services)
  c.set('pubkey', user.pubkey)
  c.set('user', user)
  c.set('allRoles', allRoles)
  c.set('permissions', resolvePermissions(user.roles, allRoles))
  await next()
})
app.route('/api/hubs', hubsRoutes)
const scoped = new Hono<AppEnv>()
scoped.use('*', hubContext)
scoped.route('/chain', hubChainRoutes)
scoped.route('/shifts', shiftsRoutes)
app.route('/api/hubs/:hubId', scoped)
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => app.fetch(req, { ENVIRONMENT: 'test' }) })

// The hub_roles invariant (#3185), for the hubs each test created.
let hubsBefore = 0
beforeEach(() => { hubsBefore = createdHubs.length })
afterEach(async () => { await expectHubRolesMatchChain(db, createdHubs.slice(hubsBefore)) })
afterAll(async () => {
  await server.stop(true)
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  if (createdRoles.length > 0) await db.delete(roles).where(inArray(roles.id, createdRoles))
  if (createdUsers.length > 0) {
    await db.delete(devices).where(inArray(devices.pubkey, createdUsers))
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

interface TestUser { seedHex: string; pubkey: string; head: ChainHead; deviceKey: string }

/** A registered user with a one-link user chain and one device that can be a reader. */
async function makeUser(name: string): Promise<TestUser> {
  const seed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(seed))
  const deviceKey = bytesToHex(x25519.getPublicKey(randomBytes(32)))
  await db.insert(users).values({ pubkey })
  createdUsers.push(pubkey)
  await db.insert(devices).values({ pubkey, platform: 'desktop', x25519Pubkey: deviceKey })
  const payloadJson = userInitPayloadMock(seed, `${name}-dev`, deviceKey, bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey))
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
  return { seedHex: bytesToHex(seed), pubkey, head: { seq: 1, hash: link.entryHash }, deviceKey }
}

async function http(as: TestUser, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${server.url.origin}/api/hubs${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-pubkey': as.pubkey },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

/** A hub whose signed chain is at catalogue `version`, driven by its founder over HTTP. */
class SignedHub {
  private constructor(readonly id: string, readonly founder: TestUser, private last: HubChainLink) {}

  static async found(version: number): Promise<SignedHub> {
    const founder = await makeUser('founder')
    const id = crypto.randomUUID()
    const genesis = signHubLinkMock({
      hub: id,
      seq: 1,
      prevHash: null,
      signerUser: founder.pubkey,
      signerUserHead: founder.head,
      // A genesis from before versioning has no `catalog`: that is version 1.
      body: { type: 'genesis', founder: founder.pubkey, migration: 0, ...(version === 1 ? {} : { catalog: version }), members: [{ user: founder.pubkey, bundles: ['role-hub-admin'] }] },
    }, founder.seedHex)
    const now = new Date().toISOString()
    await services.hubs.createHub(
      { id, name: `named ${id}`, slug: `named-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
      { pubkey: founder.pubkey, genesis },
    )
    createdHubs.push(id)
    const hub = new SignedHub(id, founder, genesis)
    await hub.signBundle('role-hub-admin', (await hub.offered()).get('role-hub-admin') ?? [])
    return hub
  }

  /** What the server offers an admin device to sign, by role. */
  async offered(): Promise<Map<string, string[]>> {
    const { status, json } = await http(this.founder, 'GET', `/${this.id}/bundles`)
    expect(status, JSON.stringify(json)).toBe(200)
    return new Map((json as { bundles: { bundle: string; permissions: string[] }[] }).bundles.map(b => [b.bundle, b.permissions]))
  }

  private async append(body: HubChainLink['body']): Promise<void> {
    const link = signHubLinkMock({
      hub: this.id,
      seq: this.last.seq + 1,
      prevHash: this.last.entryHash,
      signerUser: this.founder.pubkey,
      signerUserHead: this.founder.head,
      body,
    }, this.founder.seedHex)
    const { status, json } = await http(this.founder, 'POST', `/${this.id}/chain`, { link })
    expect(status, JSON.stringify(json)).toBe(201)
    this.last = link
  }

  async signBundle(bundle: string, permissions: string[]): Promise<void> {
    await this.append({ type: 'policy', kind: 'bundle', bundle, permissions, permsHash: bundlePermsHashMock(permissions) })
  }

  /** Advance the chain to catalogue `version`; every bundle stays at the version it was signed under. */
  async adopt(version: number): Promise<void> {
    await this.append({ type: 'policy', kind: 'catalog', version })
  }

  /** A new member holding `roleId`, whose bundle is signed as exactly `signed`. */
  async memberWith(roleId: string, signed: string[]): Promise<TestUser> {
    const member = await makeUser('member')
    await this.signBundle(roleId, signed)
    await this.append({ type: 'role_grant', user: member.pubkey, bundle: roleId })
    return member
  }

  /** What `member` gets from the routes the shift permissions gate, and whether they are an availability reader. */
  async answers(member: TestUser): Promise<{ shifts: number; clockedIn: number; availability: number; reader: boolean }> {
    const status = async (path: string) => (await http(member, 'GET', `/${this.id}/shifts${path}`)).status
    const [readers, shifts, clockedIn, availability] = await Promise.all([
      http(this.founder, 'GET', `/${this.id}/readers?purpose=shift-availability`),
      status(''),
      status('/active'),
      status('/availability?from=2026-01-01&to=2026-12-31'),
    ])
    expect(readers.status, JSON.stringify(readers.json)).toBe(200)
    return { shifts, clockedIn, availability, reader: (readers.json as { recipients: string[] }).recipients.includes(member.deviceKey) }
  }
}

const NAMED = ['shifts:manage', 'shifts:read', 'shifts:read-availability']
const ALL = { shifts: 200, clockedIn: 200, availability: 200, reader: true }
/** {@link ALL} at catalogue `version`: a version-1 chain has no `shift-availability` readers at all (#3949). */
const allAt = (version: number) => ({ ...ALL, reader: version >= 2 })
const NOTHING = { shifts: 403, clockedIn: 403, availability: 403, reader: false }

type MakeRole = (hubId: string, permissions: string[]) => Promise<string>
// The rows are written directly: the server offers no route that makes a
// deployment-wide role any more, and a hub role's sealed name is not under test.
const insertRole = async (hubId: string | null, permissions: string[]): Promise<string> => {
  const id = `role-${crypto.randomUUID()}`
  await db.insert(roles).values({ id, slug: id, hubId, permissions, isDefault: false, isSystem: false, description: '', sealedBlob: hubId === null ? null : '00' })
  invalidateRolesCache()
  createdRoles.push(id)
  return id
}
const platformRole: MakeRole = (_hubId, permissions) => insertRole(null, permissions)
const hubRole: MakeRole = insertRole
const KINDS: [string, MakeRole][] = [['platform role', platformRole], ['custom hub role', hubRole]]
const CASES = [1, 2].flatMap(version => KINDS.map(([kind, make]) => ({ version, kind, make })))

describe('a role that names shift permissions, over HTTP', () => {
  for (const { version, kind, make } of CASES) {
    describe(`${kind}, catalogue ${version}`, () => {
      it('is offered with every id it names, and signing that confers all of them', async () => {
        const hub = await SignedHub.found(version)
        const id = await make(hub.id, NAMED)
        const offered = (await hub.offered()).get(id)
        expect(offered).toEqual(NAMED)
        expect(await hub.answers(await hub.memberWith(id, offered!))).toEqual(allAt(version))
      })

      it.each(NAMED)('is dropped whole when its signed bundle omits %s', async omitted => {
        const hub = await SignedHub.found(version)
        const member = await hub.memberWith(await make(hub.id, NAMED), NAMED.filter(p => p !== omitted))
        expect(await hub.answers(member)).toEqual(NOTHING)
      })

      it.each([
        ['all three', NAMED],
        ['shifts:manage', ['shifts:manage']],
        ['shifts:read-availability', ['shifts:read-availability']],
        ['shifts:*', ['shifts:*']],
      ])('naming %s, confers nothing on an empty signed bundle', async (_label, permissions) => {
        const hub = await SignedHub.found(version)
        const member = await hub.memberWith(await make(hub.id, permissions), [])
        expect(await hub.answers(member)).toEqual(NOTHING)
      })
    })
  }
})

describe('wildcard and shipped roles, over HTTP', () => {
  it.each([1, 2])('shifts:* at catalogue %i: signing what is offered confers all of it', async version => {
    const hub = await SignedHub.found(version)
    const id = await platformRole(hub.id, ['shifts:*'])
    const offered = (await hub.offered()).get(id)!
    // Version 1 has neither id to offer; a version-1 shifts:* keeps both anyway.
    expect(offered.includes('shifts:manage')).toBe(version === 2)
    expect(offered.includes('shifts:read-availability')).toBe(version === 2)
    expect(await hub.answers(await hub.memberWith(id, offered))).toEqual(allAt(version))
  })

  it.each([1, 2])('* at catalogue %i is never offered, and a bundle named after it confers nothing', async version => {
    const hub = await SignedHub.found(version)
    const id = await platformRole(hub.id, ['*'])
    expect((await hub.offered()).has(id)).toBe(false)
    expect(await hub.answers(await hub.memberWith(id, NAMED))).toEqual(NOTHING)
  })

  it.each([1, 2])('every shipped role at catalogue %i is offered its own set, and the hub admin holds the shift ids', async version => {
    const hub = await SignedHub.found(version)
    const offered = await hub.offered()
    for (const r of DEFAULT_ROLES.filter(r => offered.has(r.id))) expect(offered.get(r.id), r.id).toEqual(expandPermissions(r.permissions, version))
    expect(offered.has('role-super-admin')).toBe(false)
    expect(await hub.answers(hub.founder)).toEqual(allAt(version))
    expect(await hub.answers(await hub.memberWith('role-volunteer', offered.get('role-volunteer')!))).toEqual({ ...NOTHING, shifts: 200 })
  })
})

// #3949: a purpose's readers are served only where the chain has adopted it, and
// only to roles whose signed bundle declares its permission: the members the crate
// gives the purpose's group.
describe('availability readers follow the signed chain, over HTTP', () => {
  it('chain at 2, bundles still at 1: a wildcard is no reader until its bundle is re-signed; a named id is', async () => {
    const hub = await SignedHub.found(1)
    const wildcard = await platformRole(hub.id, ['shifts:*'])
    const named = await platformRole(hub.id, NAMED)
    const offered = await hub.offered()
    const byWildcard = await hub.memberWith(wildcard, offered.get(wildcard)!)
    const byName = await hub.memberWith(named, offered.get(named)!)
    for (const member of [hub.founder, byWildcard, byName]) expect((await hub.answers(member)).reader).toBe(false)

    await hub.adopt(2)
    expect((await hub.answers(byName)).reader).toBe(true)
    for (const member of [hub.founder, byWildcard]) expect(await hub.answers(member)).toEqual({ ...ALL, reader: false })

    const upgraded = await hub.offered()
    await hub.signBundle(wildcard, upgraded.get(wildcard)!)
    await hub.signBundle('role-hub-admin', upgraded.get('role-hub-admin')!)
    for (const member of [hub.founder, byWildcard, byName]) expect(await hub.answers(member)).toEqual(ALL)
  })
})
