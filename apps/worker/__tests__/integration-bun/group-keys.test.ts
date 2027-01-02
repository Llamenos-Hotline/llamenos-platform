/**
 * Format-2 grants, the write guard, sealFor and thread keys on the server
 * (#2961; wire spec §2.7–§2.8), against a real database and the real crate.
 *
 * The clients here are the crate's own client keyring (`group_keys::call`,
 * through `mockClientCall` with each test user's seeds): every group epoch,
 * grant, header and generation is made by the code the apps run, and the
 * server checks them with the code its routes run.
 *
 * Covers the stage 2 gate's server half: a removed member's grants are deleted,
 * their device gets none of the epoch after the removal and cannot open what is
 * written to it; a write missing a current-epoch header for a declared group is
 * refused.
 *
 * Needs DATABASE_URL (a per-run database, #2912). MUST run under `bun test`.
 */
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { auditLog, auditUserKeys, envelopeRevocationJobs, groupGrants, hubs, indexKeyWraps, sealedDocumentHeaders, sigchainLinks, threadKeyGenerations, users } from '../../db/schema'
import { AuditService } from '../../services/audit'
import { ErasureService } from '../../services/erasure'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainRejectedError, HubChainService, type AppendEffects } from '../../services/hub-chain'
import { GroupKeysService, V2RejectedError } from '../../services/group-keys'
import { HubShredService } from '../../services/hub-shred'
import type { ProviderMediaEraser } from '../../services/provider-recordings'
import { ServiceError } from '../../services/service-error'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { v2ServerCallJson } from '@llamenos/crypto/ffi'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, newHubGenesisMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink } from '@protocol/schemas/hub-chain'
import type { GroupGrant, HubTier, HubValueType, SealedHeader, SealedTier, StoredSealedTier, ThreadGeneration, V2Rotation } from '@protocol/schemas/sealed'
import { ADMINS_GROUP, HUB_VALUE_SCHEMA_VERSION, HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { LABEL_V2_GRANT_SIG, LABEL_V2_GROUP_GRANT } from '@shared/crypto-labels'
import { hubRolesDrift } from '../helpers/hub-roles-invariant'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db)
const keys = new GroupKeysService(db)
const chain = new HubChainService(db, keys)
const erasure = new ErasureService(db, undefined, '1a'.repeat(32))
const audit = new AuditService(db)

const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  if (createdHubs.length > 0) {
    await db.delete(auditLog).where(inArray(auditLog.hubId, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) {
    await db.delete(auditUserKeys).where(inArray(auditUserKeys.userPubkey, createdUsers))
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

/** A test user: a registered one-device user chain, and that device's crate keyring. */
class Client {
  snapshot: unknown = { hubs: [] }
  constructor(
    readonly name: string,
    readonly signingSeed: Uint8Array,
    readonly encryptionSeed: Uint8Array,
    readonly kemSeed: Uint8Array,
    readonly pubkey: string,
    readonly head: ChainHead,
  ) {}

  get seedHex() { return bytesToHex(this.signingSeed) }

  /** One `group_keys::call` on this device's keyring; throws `code: message` like the apps' bindings. */
  call<T = unknown>(op: string, request: Record<string, unknown>): T {
    const step = JSON.parse(v2ServerCallJson(JSON.stringify({
      op: 'mockClientCall',
      device: { signingSeed: bytesToHex(this.signingSeed), encryptionSeed: bytesToHex(this.encryptionSeed), kemSeed: bytesToHex(this.kemSeed) },
      user: this.pubkey,
      snapshot: this.snapshot,
      request: { op, ...request },
    }))) as { answer?: T; error?: string; snapshot: unknown }
    this.snapshot = step.snapshot
    if (step.error !== undefined) throw new Error(step.error)
    return step.answer as T
  }

  async load(hubId: string) {
    return this.call<{ head: ChainHead }>('loadHub', { chain: await keys.chainInput(db, hubId) })
  }
}

async function makeClient(name: string): Promise<Client> {
  const signingSeed = randomBytes(32)
  const encryptionSeed = randomBytes(32)
  const kemSeed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(signingSeed))
  await db.insert(users).values({ pubkey })
  createdUsers.push(pubkey)
  const payloadJson = userInitPayloadMock(
    signingSeed,
    `${name}-dev`,
    bytesToHex(x25519.getPublicKey(encryptionSeed)),
    bytesToHex(ml_kem768_x25519.keygen(kemSeed).publicKey),
  )
  const timestamp = new Date().toISOString()
  const link = createSigchainLinkMock(signingSeed, crypto.randomUUID(), `${name}-dev`, 1, null, timestamp, payloadJson)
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
  return new Client(name, signingSeed, encryptionSeed, kemSeed, pubkey, { seq: 1, hash: link.entryHash })
}

const rolePerms = (id: string) => expandPermissions(DEFAULT_ROLES.find(r => r.id === id)!.permissions, CATALOG_VERSION)
const bundle = (name: string, permissions: string[]) => {
  const sorted = [...new Set(permissions)].sort()
  return { type: 'policy' as const, kind: 'bundle', bundle: name, permissions: sorted, permsHash: bundlePermsHashMock(sorted) }
}

async function appendSigned(hubId: string, signer: Client, body: HubChainLink['body']): Promise<HubChainLink> {
  return (await appendSignedEffects(hubId, signer, body)).link
}

/** {@link appendSigned}, with what the append changed for the hub's members. */
async function appendSignedEffects(hubId: string, signer: Client, body: HubChainLink['body']): Promise<{ link: HubChainLink; effects: AppendEffects }> {
  const head = await chain.head(db, hubId)
  const link = signHubLinkMock({
    hub: hubId, seq: head!.seq + 1, prevHash: head!.hash, signerUser: signer.pubkey, signerUserHead: signer.head, body,
  }, signer.seedHex)
  return { link, effects: await chain.append(hubId, link) }
}

/**
 * Append `rotation` with its signer's own grants only: the part a rotation too
 * large for one request keeps with its link, which the server requires to hold
 * the epoch (#3247). The rest go up through `putGrants`, as the tests below do.
 */
async function appendRotation(hubId: string, rotation: V2Rotation): Promise<void> {
  await chain.append(hubId, rotation.link, { grants: rotation.grants.filter(g => g.ownerUser === rotation.link.signerUser) })
}

/** A hub founded by `admin`, with `vol` granted the volunteer bundle, and a `members` group granted. */
async function hubWithMembers(admin: Client, vol: Client): Promise<{ hubId: string; grants: GroupGrant[] }> {
  const hubId = crypto.randomUUID()
  const genesis = newHubGenesisMock(hubId, admin.seedHex, admin.head, ['role-hub-admin'])
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id: hubId, name: `keys ${hubId}`, slug: `keys-${hubId}`, status: 'active', timezone: 'UTC', createdBy: admin.pubkey, createdAt: now, updatedAt: now },
    { pubkey: admin.pubkey, genesis },
  )
  createdHubs.push(hubId)
  await appendSigned(hubId, admin, bundle('role-hub-admin', rolePerms('role-hub-admin')))
  await appendSigned(hubId, admin, bundle('role-volunteer', rolePerms('role-volunteer')))
  await appendSigned(hubId, admin, { type: 'role_grant', user: vol.pubkey, bundle: 'role-volunteer' })
  await admin.load(hubId)
  for (const subject of ['members', 'admin']) {
    await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { kind: 'purpose', subject }, reason: 'create',
    }))
    await admin.load(hubId)
  }
  const { grants } = admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: [] })
  return { hubId, grants }
}

const doc = (hub: string, id: string) => ({ hub, typeRef: 'tags', doc: id, schemaVersion: 1 })
const hex = (s: string) => Buffer.from(s).toString('hex')
const text = (h: string) => Buffer.from(h, 'hex').toString()

describe('grants (§2.8)', () => {
  it('stores grants that pass checks 1–3, and each member adopts its own', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    // members → admin + vol; admin → admin.
    expect(grants.length).toBe(3)
    // The admin's own two were stored with the links that made the epochs (#3247).
    const admins = grants.filter(g => g.ownerUser === admin.pubkey)
    expect(admins.length).toBe(2)
    expect(await keys.grantIndex(hubId)).toEqual(expect.arrayContaining(admins.map(g => ({ group: g.group, epoch: g.epoch, rkeyId: g.rkeyId }))))
    expect((await keys.grantIndex(hubId)).length).toBe(2)
    // The volunteer's is stored by the upload.
    expect(await keys.putGrants(hubId, admin.pubkey, grants)).toBe(1)
    // Idempotent.
    expect(await keys.putGrants(hubId, admin.pubkey, grants)).toBe(0)
    await vol.load(hubId)
    const mine = await keys.grantsFor(hubId, vol.pubkey)
    expect(mine.length).toBe(1)
    const adopted = vol.call<{ adopted: unknown[]; alerts: unknown[] }>('adoptGrants', { hub: hubId, grants: mine })
    expect(adopted).toEqual({ adopted: [{ group: mine[0]!.group, epoch: 1 }], alerts: [] })
  })

  it('refuses a grant that fails a check, by its code, and stores nothing of the batch', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    const adminGroup = (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'admin')!.group
    const volMembers = grants.find(g => g.ownerUser === vol.pubkey)!
    // Check 2: the admin group's epoch "granted" to the volunteer.
    const forged = { ...volMembers, group: adminGroup }
    const indexBefore = await keys.grantIndex(hubId)
    const err = await keys.putGrants(hubId, admin.pubkey, [volMembers, forged]).catch(e => e)
    expect(err).toBeInstanceOf(V2RejectedError)
    expect((err as V2RejectedError).reason).toBe('grant_not_member')
    // Nothing of the batch: not even the volunteer's valid grant beside the forged one.
    expect(await keys.grantIndex(hubId)).toEqual(indexBefore)
    // A wrong signature.
    const badSig = { ...grants[0]!, sig: '00'.repeat(64) }
    expect(((await keys.putGrants(hubId, admin.pubkey, [badSig]).catch(e => e)) as V2RejectedError).reason).toBe('grant_bad_signature')
    // Only the granter uploads a grant.
    await expect(keys.putGrants(hubId, vol.pubkey, grants)).rejects.toMatchObject({ status: 403 })
  })

  // A stored grant holds its recipient key's one place for the epoch, so only
  // someone who manages the group when it is uploaded may fill it.
  it('refuses a grant by a member who no longer manages the group, and leaves the place for a manager to fill', async () => {
    const admin = await makeClient('admin')
    const manager = await makeClient('manager')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    for (const name of ['role-manager', 'role-volunteer']) {
      await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: name })
    }
    await admin.load(hubId)
    const { grants } = admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
    await keys.putGrants(hubId, admin.pubkey, grants.filter(g => g.ownerUser === manager.pubkey))
    await manager.load(hubId)
    manager.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, manager.pubkey) })
    // Signed while they manage; uploaded once they no longer do.
    const theirs = manager.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) }).grants
      .filter(g => g.ownerUser === vol.pubkey)
    expect(theirs.length).toBe(1)
    await appendSigned(hubId, admin, { type: 'role_revoke', user: manager.pubkey, bundle: 'role-manager' })

    const err = await keys.putGrants(hubId, manager.pubkey, theirs).catch(e => e)
    expect((err as V2RejectedError).reason).toBe('grant_unauthorised_granter')
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])

    // The place is still free: a manager's grant is stored, and it opens.
    await admin.load(hubId)
    const mine = admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) }).grants
      .filter(g => g.ownerUser === vol.pubkey)
    expect(await keys.putGrants(hubId, admin.pubkey, mine)).toBe(1)
    await vol.load(hubId)
    const adopted = vol.call<{ adopted: unknown[]; alerts: unknown[] }>('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })
    expect(adopted).toEqual({ adopted: [{ group: mine[0]!.group, epoch: 1 }], alerts: [] })
  }, 60_000)
})

// A purpose group's epoch decides who can read everything sealed to that
// purpose, so only a signer who manages roles (`hubs:manage-members`, the
// chain's roleManagement) may sign one (#4000). Each forged link below carries
// the exact body an authorised admin's keyring built — a fresh, well-formed
// epoch — signed instead by a member who cannot manage roles.
describe('a group_epoch link from a signer who cannot manage roles is refused (#4000)', () => {
  /** The `group_epoch` body `admin`'s keyring builds for `target`, and the grants that hold it. */
  async function epochBuiltBy(admin: Client, hubId: string, target: Record<string, unknown>, reason: string): Promise<V2Rotation> {
    await admin.load(hubId)
    return admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target, reason })
  }

  /** `body`, signed by `signer` on the hub's current head. */
  async function signedBy(hubId: string, signer: Client, body: HubChainLink['body']): Promise<HubChainLink> {
    const head = await chain.head(db, hubId)
    return signHubLinkMock({ hub: hubId, seq: head!.seq + 1, prevHash: head!.hash, signerUser: signer.pubkey, signerUserHead: signer.head, body }, signer.seedHex)
  }

  async function expectRefused(hubId: string, link: HubChainLink): Promise<void> {
    const before = await chain.head(db, hubId)
    const indexBefore = await keys.grantIndex(hubId)
    const err = await chain.append(hubId, link, { caller: link.signerUser }).catch(e => e)
    expect(err).toBeInstanceOf(HubChainRejectedError)
    expect((err as HubChainRejectedError).code).toBe('chain_unauthorised_signer')
    // Nothing of the refused append is stored: not the link, not a grant.
    expect(await chain.head(db, hubId)).toEqual(before)
    expect(await keys.grantIndex(hubId)).toEqual(indexBefore)
  }

  it('a volunteer may neither rotate a purpose group nor create one', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    const members = (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.group

    const rotation = await epochBuiltBy(admin, hubId, { group: members }, 'restore')
    await expectRefused(hubId, await signedBy(hubId, vol, rotation.link.body))
    const created = await epochBuiltBy(admin, hubId, { kind: 'purpose', subject: 'call-history' }, 'create')
    await expectRefused(hubId, await signedBy(hubId, vol, created.link.body))

    // The control: the same rotation, signed by the admin who built it, lands.
    await chain.append(hubId, rotation.link, { caller: admin.pubkey, grants: rotation.grants.filter(g => g.ownerUser === admin.pubkey) })
    expect((await keys.currentEpochs(hubId)).groups.find(g => g.group === members)!.epoch).toBe(2)
  }, 60_000)

  it('a member whose role management was revoked may no longer sign one', async () => {
    const admin = await makeClient('admin')
    const manager = await makeClient('manager')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-volunteer' })
    const members = (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.group
    // While they manage roles, an epoch their own keyring signs lands…
    const whileManaging = await epochBuiltBy(manager, hubId, { group: members }, 'restore')
    await chain.append(hubId, whileManaging.link, { caller: manager.pubkey, grants: whileManaging.grants.filter(g => g.ownerUser === manager.pubkey) })
    expect((await keys.currentEpochs(hubId)).groups.find(g => g.group === members)!.epoch).toBe(2)

    // …and once role management is revoked, it is not.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: manager.pubkey, bundle: 'role-manager' })
    const after = await epochBuiltBy(admin, hubId, { group: members }, 'restore')
    await expectRefused(hubId, await signedBy(hubId, manager, after.link.body))
  }, 60_000)

  it("a member may not sign another member's user group", async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    // The admin manages roles, and still only the subject's own device signs a user group.
    await vol.load(hubId)
    const own = vol.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: vol.head, target: { kind: 'user', subject: vol.pubkey }, reason: 'create' })
    await expectRefused(hubId, await signedBy(hubId, admin, own.link.body))
  }, 60_000)
})

describe('a rotation is appended with its grants (#3247)', () => {
  /** `rotateGroup` on `members` in `admin`'s keyring: the link and the epoch's grants. */
  async function rotateMembers(hubId: string, admin: Client): Promise<V2Rotation> {
    await admin.load(hubId)
    const members = (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.group
    return admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: members }, reason: 'restore' })
  }
  const withGrants = (caller: string, r: V2Rotation) => ({ caller, grants: r.grants })

  it('a lock right after the 201 loses no epoch: every holder, the signer included, re-adopts it from the server', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const rotation = await rotateMembers(hubId, admin)
    // The signer's own device first, then the volunteer's.
    expect(rotation.grants.map(g => g.ownerUser)).toEqual([admin.pubkey, vol.pubkey])
    expect(rotation.grants.every(g => g.epoch === 2)).toBe(true)
    await chain.append(hubId, rotation.link, withGrants(admin.pubkey, rotation))
    // Stored by the append itself: nothing was left for a later step to do.
    const index = await keys.grantIndex(hubId)
    for (const g of rotation.grants) expect(index).toContainEqual({ group: g.group, epoch: 2, rkeyId: g.rkeyId })

    // The lock right after the 201: the admin's keyring is zeroed before any
    // verification or pending-grant step runs. Nothing on this device holds epoch 2.
    admin.snapshot = { hubs: [] }
    await admin.load(hubId)
    expect(admin.call<{ held: unknown[] }>('heldEpochs', { hub: hubId }).held).toEqual([])

    // The next pass: the admin re-adopts epoch 2 from the server, writes to it, and
    // the volunteer — whose device never saw the rotation — opens that write.
    const adopted = admin.call<{ adopted: { epoch: number }[]; alerts: unknown[] }>('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, admin.pubkey) })
    expect(adopted.alerts).toEqual([])
    expect(adopted.adopted.map(a => a.epoch).sort()).toEqual([1, 1, 2])
    const written = admin.call<SealedTier>('sealTier', {
      doc: doc(hubId, 'after-lock'), tier: 'hub', plaintextHex: hex('written after the lock'), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    expect(written.headers.map(h => h.epoch)).toEqual([2])
    await vol.load(hubId)
    vol.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })
    const opened = vol.call<{ plaintextHex: string }>('openTier', { format: 2, doc: doc(hubId, 'after-lock'), tier: 'hub', blob: written.blob, headers: written.headers })
    expect(text(opened.plaintextHex)).toBe('written after the lock')
  })

  it('the link and its grants commit together: a refused grant refuses the link', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    const before = await chain.head(db, hubId)
    const rotation = await rotateMembers(hubId, admin)
    const indexBefore = await keys.grantIndex(hubId)
    const refusedBy = async (r: V2Rotation, caller = admin.pubkey) => {
      const err = await chain.append(hubId, r.link, withGrants(caller, r)).catch(e => e)
      expect(await chain.head(db, hubId)).toEqual(before)
      expect(await keys.grantIndex(hubId)).toEqual(indexBefore)
      return err
    }
    // A forged grant: the whole append is refused, the link with it.
    const forged = { ...rotation, grants: [rotation.grants[0]!, { ...rotation.grants[1]!, sig: '00'.repeat(64) }] }
    expect(((await refusedBy(forged)) as V2RejectedError).reason).toBe('grant_bad_signature')
    // A grant of another group's epoch is not this link's.
    const other = { ...rotation, grants: [{ ...rotation.grants[0]!, epoch: 1 }] }
    expect(((await refusedBy(other)) as V2RejectedError).reason).toBe('grant_wrong_link')
    // Only the link's signer appends it with grants.
    expect(await refusedBy(rotation, vol.pubkey)).toMatchObject({ status: 403 })
    // The rotation as made lands, with every grant.
    await chain.append(hubId, rotation.link, withGrants(admin.pubkey, rotation))
    expect((await keys.grantIndex(hubId)).length).toBe(indexBefore.length + rotation.grants.length)
  })

  it('an epoch nobody would hold is refused, the refusal naming what is missing', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    const before = await chain.head(db, hubId)
    const indexBefore = await keys.grantIndex(hubId)
    const rotation = await rotateMembers(hubId, admin)
    const unheld = async (grants: V2Rotation['grants']) => {
      const err = await chain.append(hubId, rotation.link, { caller: admin.pubkey, grants }).catch(e => e)
      expect(err).toBeInstanceOf(V2RejectedError)
      expect((err as V2RejectedError).reason).toBe('epoch_unheld')
      // Nothing of the refused append is stored.
      expect(await chain.head(db, hubId)).toEqual(before)
      expect(await keys.grantIndex(hubId)).toEqual(indexBefore)
      return (err as V2RejectedError).message
    }
    // No grants at all: the link alone is an epoch held by the signer's memory.
    expect(await unheld([])).toContain('an active device of its signer')
    // The volunteer's grant alone: the signer — who grants it on — holds nothing.
    expect(await unheld(rotation.grants.filter(g => g.ownerUser === vol.pubkey))).toContain('an active device of its signer')
    // The signer's own grant is enough to land it.
    await chain.append(hubId, rotation.link, { caller: admin.pubkey, grants: rotation.grants.filter(g => g.ownerUser === admin.pubkey) })
    expect((await chain.head(db, hubId))!.seq).toBe(before!.seq + 1)
  })

  it('grants are refused with a link that is not a group epoch', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    const rotation = await rotateMembers(hubId, admin)
    const head = await chain.head(db, hubId)
    const policy = signHubLinkMock({
      hub: hubId, seq: head!.seq + 1, prevHash: head!.hash, signerUser: admin.pubkey, signerUserHead: admin.head, body: bundle('role-extra', ['calls:answer']),
    }, admin.seedHex)
    const err = await chain.append(hubId, policy, { caller: admin.pubkey, grants: rotation.grants }).catch(e => e)
    expect((err as V2RejectedError).reason).toBe('grant_wrong_link')
    expect(await chain.head(db, hubId)).toEqual(head)
  })
})

describe('a restore that lost a group_epoch and its grants (#3729 rules 1–3)', () => {
  /** Rotate `members` (no cause on the chain: `restore`), append it with its grants, then lose both as a restore would. */
  async function lostRotation(hubId: string, admin: Client): Promise<{ rotation: V2Rotation; members: string; before: ChainHead }> {
    const before = (await chain.head(db, hubId))!
    await admin.load(hubId)
    const members = (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.group
    const rotation = admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: members }, reason: 'restore' })
    await chain.append(hubId, rotation.link, { caller: admin.pubkey, grants: rotation.grants })
    // The restore: the link above the backup and the grants it came with are gone.
    await db.execute(sql`DELETE FROM hub_chain_links WHERE hub_id = ${hubId} AND seq > ${before.seq}`)
    await db.delete(groupGrants).where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.groupId, members), eq(groupGrants.epoch, 2)))
    return { rotation, members, before }
  }

  it('a member who did not sign it replays it without grants; nothing is sealed to the unheld epoch; an admin pass rotates it with restore and members read', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const { rotation, members, before } = await lostRotation(hubId, admin)

    // Rule 1: a new link is its signer's; the volunteer may only REPLAY it.
    expect(await chain.append(hubId, rotation.link, { caller: vol.pubkey }).catch(e => e)).toMatchObject({ status: 403, code: 'chain_not_signer' })
    // A replay carries no grants: they were lost with it.
    expect(await chain.append(hubId, rotation.link, { caller: vol.pubkey, replay: true, grants: rotation.grants }).catch(e => e))
      .toBeInstanceOf(HubChainRejectedError)
    expect(await chain.head(db, hubId)).toEqual(before)
    await chain.append(hubId, rotation.link, { caller: vol.pubkey, replay: true })
    expect((await chain.head(db, hubId))!.seq).toBe(before.seq + 1)

    // Rule 2: the epoch is unheld, judged from the grant index now.
    const view = await keys.chainView(hubId)
    expect([...view.unheld]).toEqual([members])
    // A header to it is refused, and so is a server seal to it.
    await admin.load(hubId)
    const written = admin.call<SealedTier>('sealTier', { doc: doc(hubId, 'to-unheld'), tier: 'hub', groups: [{ group: members }], plaintextHex: hex('x') })
    expect(written.headers[0]!.epoch).toBe(2)
    const guard = await keys.assertHeadersCurrent(hubId, [{ tier: 'hub', headers: written.headers }], [{ tier: 'hub', groups: [{ group: members }] }]).catch(e => e)
    expect((guard as V2RejectedError).reason).toBe('epoch_unheld')
    const sealed = await keys.sealFor(hubId, doc(hubId, 'server'), 'hub', new TextEncoder().encode('x'), { groups: [{ group: members }] }).catch(e => e)
    expect((sealed as V2RejectedError).reason).toBe('epoch_unheld')

    // Rule 3: the admin's pending-rotation job, given the index, finds it due
    // with reason `restore` and its keyring seals nothing to it meanwhile.
    const { pending } = admin.call<{ pending: { group: string; reason: string }[] }>('rotationPending', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(pending).toEqual([expect.objectContaining({ group: members, reason: 'restore' })])
    expect(() => admin.call('sealTier', { doc: doc(hubId, 'refused'), tier: 'hub', groups: [{ group: members }], plaintextHex: hex('x') })).toThrow(/^epoch_unheld/)
    const next = admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: members }, reason: pending[0]!.reason })
    await chain.append(hubId, next.link, withRotationGrants(admin.pubkey, next))
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])

    // Every client resumes sealing; the members read what is written now.
    await admin.load(hubId)
    const after = admin.call<SealedTier>('sealTier', { doc: doc(hubId, 'after'), tier: 'hub', groups: [{ group: members }], plaintextHex: hex('after the restore') })
    await keys.assertHeadersCurrent(hubId, [{ tier: 'hub', headers: after.headers }], [{ tier: 'hub', groups: [{ group: members }] }])
    await vol.load(hubId)
    vol.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })
    const opened = vol.call<{ plaintextHex: string }>('openTier', { format: 2, doc: doc(hubId, 'after'), tier: 'hub', blob: after.blob, headers: after.headers })
    expect(text(opened.plaintextHex)).toBe('after the restore')
  })
})

const withRotationGrants = (caller: string, r: V2Rotation) => ({ caller, grants: r.grants })

/**
 * `grant` with ciphertext `ct` in place of its own, signed by `granter`'s
 * device: what a member's client that wants a recipient left unable to open
 * an epoch would upload. The grant AAD and signing message as the crate builds
 * them (`grants.rs` `grant_aad`, `signing_message`; wire spec §2.8).
 */
function resignedWithCt(grant: GroupGrant, ct: string, owner: Client, granter: Client): GroupGrant {
  const u16 = (n: number) => [n >> 8, n & 0xff]
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
  const u64 = (n: number) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)]
  const lp = (b: Uint8Array) => [...u16(b.length), ...b]
  const utf8 = (t: string) => new TextEncoder().encode(t)
  const aad = [
    ...lp(utf8(LABEL_V2_GROUP_GRANT)), ...u16(grant.format), ...lp(utf8(grant.hub)), ...hexToBytes(grant.group),
    ...u32(grant.epoch), grant.rkind, ...lp(ml_kem768_x25519.keygen(owner.kemSeed).publicKey), ...lp(utf8(grant.ownerUser)), ...u32(0),
  ]
  const message = new Uint8Array([
    ...utf8(LABEL_V2_GRANT_SIG), 0, ...aad, ...hexToBytes(grant.enc), ...hexToBytes(ct),
    ...u64(grant.granterHead.seq), ...hexToBytes(grant.granterHead.hash), ...u64(grant.granterUserHead.seq), ...hexToBytes(grant.granterUserHead.hash),
  ])
  return { ...grant, ct, sig: bytesToHex(ed25519.sign(message, granter.signingSeed)) }
}

// After a removal the removing admin's client did not rotate for, any member of
// the group may sign the rotation (#3609). Such an epoch is held only once an
// active device of every member the epoch was made for has a grant: judged the
// same way when the link is appended, when its grants arrive later, and when
// the server and every client ask whether it is held.
describe('a member-signed removal rotation (#3609)', () => {
  /** Admin, `b` and `c` in a hub, `members` granted to all; then the admin removes `c` and goes no further. */
  async function removalLeftPending() {
    const admin = await makeClient('admin')
    const b = await makeClient('b')
    const c = await makeClient('c')
    const { hubId } = await hubWithMembers(admin, b)
    await appendSigned(hubId, admin, { type: 'role_grant', user: c.pubkey, bundle: 'role-volunteer' })
    await admin.load(hubId)
    await keys.putGrants(hubId, admin.pubkey, admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) }).grants)
    await appendSigned(hubId, admin, { type: 'role_revoke', user: c.pubkey, bundle: 'role-volunteer' })
    const members = (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.group
    await b.load(hubId)
    b.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, b.pubkey) })
    const { pending } = b.call<{ pending: { group: string; reason: string; memberSignable?: boolean }[] }>('rotationPending', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(pending).toEqual([expect.objectContaining({ group: members, reason: 'removal', memberSignable: true })])
    const rotation = b.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: b.head, target: { group: members }, reason: 'removal' })
    return { admin, b, c, hubId, members, rotation }
  }

  it('lands through the append route with a grant for every member and is held; with fewer it is refused or unheld', async () => {
    const { admin, b, hubId, members, rotation } = await removalLeftPending()
    expect(new Set(rotation.grants.map(g => g.ownerUser))).toEqual(new Set([admin.pubkey, b.pubkey]))
    const before = await chain.head(db, hubId)
    // Without its signer's grant it does not land, as for any epoch.
    const others = rotation.grants.filter(g => g.ownerUser !== b.pubkey)
    const err = await chain.append(hubId, rotation.link, { caller: b.pubkey, grants: others }).catch(e => e)
    expect((err as V2RejectedError).reason).toBe('epoch_unheld')
    expect(await chain.head(db, hubId)).toEqual(before)
    await chain.append(hubId, rotation.link, withRotationGrants(b.pubkey, rotation))
    const view = await keys.chainView(hubId)
    expect([...view.unheld]).toEqual([])
    expect([...view.pendingRotation]).toEqual([])
    // The admin opens what the member's epoch seals.
    await admin.load(hubId)
    admin.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, admin.pubkey) })
    expect(admin.call<{ held: { group: string; epoch: number }[] }>('heldEpochs', { hub: hubId }).held).toContainEqual({ group: members, epoch: 2 })
  }, 60_000)

  it('too large for one request, it lands with its signer’s grant and is unheld until the rest follow', async () => {
    const { b, hubId, members, rotation } = await removalLeftPending()
    await chain.append(hubId, rotation.link, { caller: b.pubkey, grants: rotation.grants.filter(g => g.ownerUser === b.pubkey) })
    const view = await keys.chainView(hubId)
    expect([...view.unheld]).toEqual([members])
    // Nothing is sealed to it meanwhile.
    const sealed = await keys.sealFor(hubId, doc(hubId, 'early'), 'hub', new TextEncoder().encode('x'), { groups: [{ group: members }] }).catch(e => e)
    expect((sealed as V2RejectedError).reason).toBe('epoch_unheld')
    // The member's pending-grant run sends the rest; then it is held.
    await b.load(hubId)
    const { grants: rest } = b.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(rest.map(g => g.epoch)).toEqual([2])
    await keys.putGrants(hubId, b.pubkey, rest)
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])
  }, 60_000)

  it('sent down the replay path and topped up with its signer’s own grant, it is unheld until every member holds it', async () => {
    const { admin, b, hubId, members, rotation } = await removalLeftPending()
    await chain.append(hubId, rotation.link, { caller: b.pubkey, replay: true })
    await keys.putGrants(hubId, b.pubkey, rotation.grants.filter(g => g.ownerUser === b.pubkey))
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([members])
    // Unheld, so it is due a rotation: a role manager's `restore`.
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string; reason: string }[] }>('rotationPending', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(pending).toEqual([expect.objectContaining({ group: members, reason: 'restore' })])
    // The rest of its grants, from the member who made it, and it is held.
    await keys.putGrants(hubId, b.pubkey, rotation.grants.filter(g => g.ownerUser !== b.pubkey))
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])
  }, 60_000)

  it('a member who joins after it was granted leaves it held; a role manager, not the member who made it, grants them it', async () => {
    const { admin, b, hubId, rotation } = await removalLeftPending()
    await chain.append(hubId, rotation.link, withRotationGrants(b.pubkey, rotation))
    const d = await makeClient('d')
    await appendSigned(hubId, admin, { type: 'role_grant', user: d.pubkey, bundle: 'role-volunteer' })
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])
    // `b` made the epoch for admin and `b`, not for `d`: a role manager grants `d`.
    await b.load(hubId)
    const { grants: byB } = b.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(byB.filter(g => g.ownerUser === d.pubkey)).toEqual([])
    await admin.load(hubId)
    admin.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, admin.pubkey) })
    const { grants: byAdmin } = admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
    const forD = byAdmin.filter(g => g.ownerUser === d.pubkey)
    expect(forD.map(g => g.epoch).sort()).toEqual([1, 2])
    expect(await keys.putGrants(hubId, admin.pubkey, forD)).toBe(2)
  }, 60_000)

  it('a grant that does not open is reported by its reader’s device, and a role manager outside the group rotates it away (#3609 ruling)', async () => {
    // The answering group, and a role manager who is not in it.
    const admin = await makeClient('admin')
    const manager = await makeClient('manager')
    const b = await makeClient('b')
    const c = await makeClient('c')
    const r = await makeClient('r')
    const { hubId } = await hubWithMembers(admin, b)
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    for (const v of [c, r]) await appendSigned(hubId, admin, { type: 'role_grant', user: v.pubkey, bundle: 'role-volunteer' })
    await admin.load(hubId)
    const created = admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { kind: 'purpose', subject: 'perm:calls:answer' }, reason: 'create' })
    await chain.append(hubId, created.link, withRotationGrants(admin.pubkey, created))
    const answer = String(created.link.body.group)
    await appendSigned(hubId, admin, { type: 'role_revoke', user: c.pubkey, bundle: 'role-volunteer' })

    // `b` signs the removal rotation; `r`'s grant carries another grant's ciphertext.
    await b.load(hubId)
    b.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, b.pubkey) })
    const rotation = b.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: b.head, target: { group: answer }, reason: 'removal' })
    const own = rotation.grants.find(g => g.ownerUser === b.pubkey)!
    const grants = rotation.grants.map(g => g.ownerUser === r.pubkey ? resignedWithCt(g, own.ct, r, b) : g)
    await chain.append(hubId, rotation.link, { caller: b.pubkey, grants })
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])

    // `r`'s device cannot open its grant: `b`'s client put another grant's
    // ciphertext in it and signed it, so the server's checks pass.
    await r.load(hubId)
    const { alerts } = r.call<{ alerts: { code: string }[] }>('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, r.pubkey) })
    expect(alerts.map(a => a.code)).toEqual(['decryption_failed'])
    const report = r.call<V2Rotation | null>('grantReport', { hub: hubId, signerUserHead: r.head })
    expect(report?.link.body).toEqual({ type: 'grant_report', group: answer, epoch: 2 })
    expect(report?.grants).toEqual([])
    // Another member's device may not append it; its own device does.
    expect(await chain.append(hubId, report!.link, { caller: b.pubkey }).catch(e => e)).toMatchObject({ status: 403, code: 'chain_not_signer' })
    await chain.append(hubId, report!.link, { caller: r.pubkey })

    // The server counts the epoch unheld from the chain: a seal to it is refused.
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([answer])
    const sealed = await keys.sealFor(hubId, doc(hubId, 'reported'), 'hub', new TextEncoder().encode('x'), { groups: [{ group: answer }] }).catch(e => e)
    expect((sealed as V2RejectedError).reason).toBe('epoch_unheld')

    // The manager, outside the group, finds it due from the chain and rotates it with restore.
    expect((await keys.currentEpochs(hubId)).groups.find(g => g.group === answer)!.members).not.toContain(manager.pubkey)
    await manager.load(hubId)
    const { pending } = manager.call<{ pending: { group: string; reason: string }[] }>('rotationPending', { hub: hubId, existing: await keys.grantIndex(hubId) })
    // (`members` is also due, for `c`'s removal.)
    expect(pending.filter(p => p.group === answer)).toEqual([expect.objectContaining({ group: answer, reason: 'restore' })])
    const next = manager.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: manager.head, target: { group: answer }, reason: 'restore' })
    await chain.append(hubId, next.link, withRotationGrants(manager.pubkey, next))
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])
    await r.load(hubId)
    const after = r.call<{ adopted: { group: string; epoch: number }[]; alerts: unknown[] }>('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, r.pubkey) })
    expect(after.adopted).toContainEqual({ group: answer, epoch: 3 })
  }, 60_000)

  it('a restore that lost it is replayed by another member and rotated away by a role manager', async () => {
    const { admin, b, hubId, members, rotation } = await removalLeftPending()
    const before = (await chain.head(db, hubId))!
    await chain.append(hubId, rotation.link, withRotationGrants(b.pubkey, rotation))
    await db.execute(sql`DELETE FROM hub_chain_links WHERE hub_id = ${hubId} AND seq > ${before.seq}`)
    await db.delete(groupGrants).where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.groupId, members), eq(groupGrants.epoch, 2)))
    await chain.append(hubId, rotation.link, { caller: admin.pubkey, replay: true })
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([members])
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string; reason: string }[] }>('rotationPending', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(pending).toEqual([expect.objectContaining({ group: members, reason: 'restore' })])
    const next = admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: members }, reason: 'restore' })
    await chain.append(hubId, next.link, withRotationGrants(admin.pubkey, next))
    expect([...(await keys.chainView(hubId)).unheld]).toEqual([])
  }, 60_000)
})

describe('the write guard and the removal gate (§2.7, #2974 stage 2)', () => {
  it('accepts headers at every declared group’s current epoch and refuses a stale one after rotation', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const before = admin.call<SealedTier>('sealTier', {
      doc: doc(hubId, 'tag-1'), tier: 'hub', plaintextHex: hex('urgent'), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    const declared = [{ tier: 'hub' as const, groups: [{ kind: 'purpose' as const, subject: 'members' }] }]
    await keys.assertHeadersCurrent(hubId, [{ tier: 'hub', headers: before.headers }], declared)
    // The volunteer's device adopts its grant while still a member.
    await vol.load(hubId)
    vol.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })
    // A write missing the declared group is refused.
    const adminOnly = admin.call<SealedTier>('sealTier', {
      doc: doc(hubId, 'tag-x'), tier: 'hub', plaintextHex: hex('x'), groups: [{ kind: 'purpose', subject: 'admin' }],
    })
    expect(((await keys.assertHeadersCurrent(hubId, [{ tier: 'hub', headers: adminOnly.headers }], declared).catch(e => e)) as V2RejectedError).reason).toBe('stale_epoch')

    // Removal: revoke the volunteer, rotate `members`, grant the new epoch.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    await admin.load(hubId)
    const pending = admin.call<{ pending: { group: string; departed: string[] }[] }>('rotationPending', { hub: hubId })
    expect(pending.pending.map(p => p.departed)).toEqual([[vol.pubkey]])
    const removal = admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: pending.pending[0]!.group }, reason: 'removal',
    })
    // Epoch 2 goes to the admin alone; it is stored with its link (#3247).
    expect(removal.grants.map(g => [g.ownerUser, g.epoch])).toEqual([[admin.pubkey, 2]])
    await appendRotation(hubId, removal)
    await admin.load(hubId)
    const { grants: next } = admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
    expect(next).toEqual([])

    // The old write's headers are stale now; a new write at epoch 2 passes.
    expect(((await keys.assertHeadersCurrent(hubId, [{ tier: 'hub', headers: before.headers }], declared).catch(e => e)) as V2RejectedError).reason).toBe('stale_epoch')
    const after = admin.call<SealedTier>('sealTier', {
      doc: doc(hubId, 'tag-2'), tier: 'hub', plaintextHex: hex('after removal'), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    await keys.assertHeadersCurrent(hubId, [{ tier: 'hub', headers: after.headers }], declared)

    // The server serves the removed volunteer no grant; their device keeps epoch 1
    // and cannot open the new write.
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])
    await vol.load(hubId)
    expect(vol.call<{ held: { epoch: number }[] }>('heldEpochs', { hub: hubId }).held.map(h => h.epoch)).toEqual([1])
    expect(() => vol.call('openTier', { format: 2, doc: doc(hubId, 'tag-2'), tier: 'hub', blob: after.blob, headers: after.headers }))
      .toThrow(/^no_held_epoch:/)
    // The admin reads both epochs.
    expect(text(admin.call<{ plaintextHex: string }>('openTier', { format: 2, doc: doc(hubId, 'tag-1'), tier: 'hub', blob: before.blob, headers: before.headers }).plaintextHex)).toBe('urgent')
    expect(text(admin.call<{ plaintextHex: string }>('openTier', { format: 2, doc: doc(hubId, 'tag-2'), tier: 'hub', blob: after.blob, headers: after.headers }).plaintextHex)).toBe('after removal')
  })
})

// #2961 ruling on empty groups: an epoch the chain gave no member at its link
// is memberless. Nothing is sealed to it, and once the chain gives the group a
// member it is rotation pending — computed from the chain by the server and
// every client alike, never announced — until an admin's rotation grants them.
describe('a group created with no members (#2961 ruling on empty groups)', () => {
  // A permission no default role confers, so the admin does not hold it.
  const FAX = 'conversations:claim-fax'
  const both = (fax: string) => [{ kind: 'purpose' as const, subject: 'admin' }, { group: fax }]

  it('seals nothing to the memberless epoch; a joiner makes it pending, the rotation grants them, and they read', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const hubId = crypto.randomUUID()
    const genesis = newHubGenesisMock(hubId, admin.seedHex, admin.head, ['role-hub-admin'])
    const now = new Date().toISOString()
    await settings.hubs.createHub(
      { id: hubId, name: `keys ${hubId}`, slug: `keys-${hubId}`, status: 'active', timezone: 'UTC', createdBy: admin.pubkey, createdAt: now, updatedAt: now },
      { pubkey: admin.pubkey, genesis },
    )
    createdHubs.push(hubId)
    // Nobody may claim fax conversations yet: the permission is in no bundle anyone holds.
    expect(rolePerms('role-hub-admin')).not.toContain(FAX)
    await appendSigned(hubId, admin, bundle('role-hub-admin', rolePerms('role-hub-admin')))
    await appendSigned(hubId, admin, bundle('role-fax', [FAX]))
    await admin.load(hubId)
    for (const subject of ['admin', `perm:${FAX}`]) {
      await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
        hub: hubId, signerUserHead: admin.head, target: { kind: 'purpose', subject }, reason: 'create',
      }))
      await admin.load(hubId)
    }
    const view = await keys.chainView(hubId)
    const fax = view.groups.find(g => g.subject === `perm:${FAX}`)!
    expect(fax.members).toEqual([])
    expect([...view.memberless]).toEqual([fax.group])
    expect([...view.pendingRotation]).toEqual([])

    // Nothing is sealed to it: the client and the server seal to `admin` only.
    const before = admin.call<SealedTier>('sealTier', { doc: doc(hubId, 'before'), tier: 'summary', plaintextHex: hex('before'), groups: both(fax.group) })
    expect(before.headers.map(h => h.rid)).not.toContain(fax.group)
    expect(before.headers.length).toBe(1)
    const declared = [{ tier: 'summary' as const, groups: both(fax.group) }]
    await keys.assertHeadersCurrent(hubId, [{ tier: 'summary', headers: before.headers }], declared)
    const served = await keys.sealFor(hubId, doc(hubId, 'srv'), 'summary', Buffer.from('inbound'), { groups: both(fax.group) })
    expect(served.headers.map(h => h.rid)).toEqual(before.headers.map(h => h.rid))
    // A header naming the memberless epoch is refused by the write guard from clear columns.
    const forged = { ...before.headers[0]!, rid: fax.group, epoch: fax.epoch }
    expect(((await keys.assertHeadersCurrent(hubId, [{ tier: 'summary', headers: [...before.headers, forged] }], declared).catch(e => e)) as V2RejectedError).reason)
      .toBe('epoch_memberless')
    expect(((await keys.assertHeadersExactly(hubId, 'summary', [...before.headers, forged], both(fax.group)).catch(e => e)) as V2RejectedError).reason)
      .toBe('epoch_memberless')
    expect(((await keys.sealFor(hubId, doc(hubId, 'srv2'), 'summary', Buffer.from('x'), { groups: [{ group: fax.group }] }).catch(e => e)) as V2RejectedError).reason)
      .toBe('epoch_memberless')

    // The chain gives it a member: rotation pending, on the server and on both
    // clients, from the chain alone.
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol.pubkey, bundle: 'role-fax' })
    await admin.load(hubId)
    await vol.load(hubId)
    type Pending = { pending: { group: string; departed: string[]; firstMembers: string[] }[] }
    const pending = admin.call<Pending>('rotationPending', { hub: hubId }).pending
    expect(pending).toEqual([expect.objectContaining({ group: fax.group, departed: [], firstMembers: [vol.pubkey], reason: 'first_member' })])
    expect(vol.call<Pending>('rotationPending', { hub: hubId }).pending.map(p => p.group)).toEqual([fax.group])
    expect([...(await keys.chainView(hubId)).pendingRotation]).toEqual([fax.group])
    // Held to the one stall rule a pending group is held to.
    expect(() => admin.call('sealTier', { doc: doc(hubId, 't'), tier: 'summary', plaintextHex: hex('t'), groups: both(fax.group) }))
      .toThrow(/^rotation_pending:/)

    // The admin's rotation grants the joiner, with its link.
    // A join is signed as a join (#3725): the chain refuses `removal` for it.
    expect(() => admin.call('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: fax.group }, reason: 'removal' }))
      .toThrow(/chain_invalid_body/)
    const rotation = admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: fax.group }, reason: 'first_member' })
    expect(rotation.grants.map(g => [g.ownerUser, g.epoch])).toEqual([[vol.pubkey, 2]])
    await chain.append(hubId, rotation.link, { grants: rotation.grants })
    await admin.load(hubId)
    const after = await keys.chainView(hubId)
    expect([...after.memberless]).toEqual([])
    expect([...after.pendingRotation]).toEqual([])

    // A write now carries both headers, and the joiner reads it.
    const written = admin.call<SealedTier>('sealTier', { doc: doc(hubId, 'after'), tier: 'summary', plaintextHex: hex('after'), groups: both(fax.group) })
    expect(written.headers.length).toBe(2)
    await keys.assertHeadersCurrent(hubId, [{ tier: 'summary', headers: written.headers }], declared)
    await vol.load(hubId)
    const adopted = vol.call<{ adopted: unknown[]; alerts: unknown[] }>('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })
    expect(adopted).toEqual({ adopted: [{ group: fax.group, epoch: 2 }], alerts: [] })
    expect(text(vol.call<{ plaintextHex: string }>('openTier', { format: 2, doc: doc(hubId, 'after'), tier: 'summary', blob: written.blob, headers: written.headers }).plaintextHex))
      .toBe('after')
  })

  // #3725: admins read every tier, so while the `admin` group's current epoch
  // is memberless no write is accepted — not even a tier whose declared readers
  // exclude `admin`, which a client skipping the crate's rule could send. The
  // append guards keep a hub that has an effective admin reader out of that
  // state (a cached admin role is never broader than the chain's bundle), but
  // not one whose every admin stopped being able to act outside the chain; the
  // view is therefore given a memberless `admin` epoch directly.
  it('refuses every sealed write while the admin epoch is memberless, whatever it names', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    const real = await keys.chainView(hubId)
    const admins = real.groups.find(g => g.kind === 'purpose' && g.subject === 'admin')!
    const members = real.groups.find(g => g.kind === 'purpose' && g.subject === 'members')!
    await admin.load(hubId)
    const written = admin.call<SealedTier>('sealTier', { doc: doc(hubId, 'm'), tier: 'summary', plaintextHex: hex('m'), groups: [ADMINS_GROUP, { group: members.group }] })
    // A tier carrying only a `members` header at its current epoch — what a
    // client skipping the crate's rule would send.
    const onlyMembers = [{ group: members.group }]
    const membersOnly = written.headers.filter(h => h.rid === members.group)
    expect(membersOnly.length).toBe(1)
    const declared = [{ tier: 'summary' as const, groups: onlyMembers }]
    // The control: with `admin` held, the guard accepts it.
    await keys.assertHeadersCurrent(hubId, [{ tier: 'summary', headers: membersOnly }], declared)

    const view = spyOn(keys, 'chainView').mockResolvedValue({ ...real, memberless: new Set([...real.memberless, admins.group]) })
    try {
      expect(((await keys.assertHeadersCurrent(hubId, [{ tier: 'summary', headers: membersOnly }], declared).catch(e => e)) as V2RejectedError).reason)
        .toBe('epoch_memberless')
      expect(((await keys.assertHeadersExactly(hubId, 'summary', membersOnly, onlyMembers).catch(e => e)) as V2RejectedError).reason)
        .toBe('epoch_memberless')
    } finally {
      view.mockRestore()
    }
  })
})

/** Every grant row addressed to a device of `user` in the hub, as stored. */
const grantRowsOf = (hubId: string, user: string) =>
  db.select({ epoch: groupGrants.epoch, rkeyId: groupGrants.rkeyId }).from(groupGrants)
    .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, user)))

/** Until `settled`, or `waiters` statements of this database are waiting on a lock. */
async function untilBlockedOr(settled: () => boolean, waiters = 1): Promise<void> {
  for (;;) {
    const waiting = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`)
    if (settled() || waiting[0]!.n >= waiters) return
  }
}

// Deleting the rows protects a grant not yet adopted; the removal rotation
// protects what is written afterwards. Neither does the other's job.
describe('removal deletes the member’s grant rows (#2961 Model 3)', () => {
  it('an epoch granted while the member was offline is gone before they ever fetch it, in that hub only', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const { hubId: otherHub, grants: otherGrants } = await hubWithMembers(admin, vol)
    await keys.putGrants(otherHub, admin.pubkey, otherGrants)
    expect((await grantRowsOf(hubId, vol.pubkey)).map(r => r.epoch)).toEqual([1])
    const adminsRows = await grantRowsOf(hubId, admin.pubkey)

    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })

    expect(await grantRowsOf(hubId, vol.pubkey)).toEqual([])
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])
    expect(await grantRowsOf(hubId, admin.pubkey)).toEqual(adminsRows)
    expect((await grantRowsOf(otherHub, vol.pubkey)).map(r => r.epoch)).toEqual([1])
    // And it cannot be uploaded again.
    const theirs = grants.filter(g => g.ownerUser === vol.pubkey)
    expect(((await keys.putGrants(hubId, admin.pubkey, theirs).catch(e => e)) as V2RejectedError).reason).toBe('grant_not_member')
    expect(await grantRowsOf(hubId, vol.pubkey)).toEqual([])
  })

  it('a grant upload racing the removal stores nothing for the removed member', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    const theirs = grants.filter(g => g.ownerUser === vol.pubkey)
    const head = (await chain.head(db, hubId))!
    const revoke = signHubLinkMock({
      hub: hubId, seq: head.seq + 1, prevHash: head.hash, signerUser: admin.pubkey, signerUserHead: admin.head,
      body: { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' },
    }, admin.seedHex)
    // The removal has run, deletion and all, and not yet committed.
    const appended = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const removing = db.transaction(async (tx) => {
      await chain.appendInTx(tx, hubId, revoke)
      appended.resolve()
      await commit.promise
    })
    await Promise.race([appended.promise, removing])
    let settled = false
    const upload = keys.putGrants(hubId, admin.pubkey, theirs)
      .then(() => null, (error: unknown) => error)
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled)
    commit.resolve()
    await removing
    expect(((await upload) as V2RejectedError | null)?.reason).toBe('grant_not_member')
    expect(await grantRowsOf(hubId, vol.pubkey)).toEqual([])
  })
})

/** A hub with both groups granted, `vol`'s device holding what it was granted. */
async function granted() {
  const admin = await makeClient('admin')
  const vol = await makeClient('vol')
  const { hubId, grants } = await hubWithMembers(admin, vol)
  await keys.putGrants(hubId, admin.pubkey, grants)
  await vol.load(hubId)
  vol.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })
  return { admin, vol, hubId }
}

const erase = (subject: Client, by: Client) => erasure.executeErasure(subject.pubkey, by.pubkey, 'erasure requested', audit)

/** The grants `admin`'s pending-grant job would upload now. */
async function pendingGrantsOf(hubId: string, admin: Client): Promise<GroupGrant[]> {
  await admin.load(hubId)
  return admin.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) }).grants
}

const membersEpoch = async (hubId: string) =>
  (await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.epoch

// Erasure is the server's act and a hub's membership is its chain's: only an
// admin's device can sign the erased member out, which is what makes the
// groups they read "rotation pending" (#2961 Model 3).
describe('erasure (#2961 Model 3)', () => {
  it('an admin device signs the erased member off the chain, the group rotates, and nothing sealed after opens with what they held', async () => {
    const { admin, vol, hubId } = await granted()
    expect(await membersEpoch(hubId)).toBe(1)
    expect(await chain.departedAccountMembers(hubId)).toEqual([])

    await erase(vol, admin)
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])

    // Until a device signs them out the chain still lists them, so an admin's
    // pending-grant job offers them their epochs again: none is stored.
    const offered = await pendingGrantsOf(hubId, admin)
    expect(offered.map(g => g.ownerUser)).toEqual([vol.pubkey])
    expect(await keys.putGrants(hubId, admin.pubkey, offered)).toBe(0)
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])

    // The admin device's job: revoke each bundle of each member the server lists as erased.
    expect(await chain.departedAccountMembers(hubId)).toEqual([vol.pubkey])
    const { effects } = await appendSignedEffects(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    expect(await chain.departedAccountMembers(hubId)).toEqual([])
    // The removal is marked erasure-driven, for its audit entry (routes/hub-chain.ts).
    expect(effects.departed).toEqual([vol.pubkey])
    expect(effects.departedErased).toEqual([vol.pubkey])

    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string; departed: string[] }[] }>('rotationPending', { hub: hubId })
    expect(pending.map(p => p.departed)).toEqual([[vol.pubkey]])
    const rotation = admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: pending[0]!.group }, reason: 'removal',
    })
    // The new epoch is granted to the admin alone: the erased member is off the chain.
    expect(rotation.grants.map(g => g.ownerUser)).toEqual([admin.pubkey])
    await appendRotation(hubId, rotation)
    // Stored with its link (#3247): the pending-grant job has nothing left to do.
    expect(await pendingGrantsOf(hubId, admin)).toEqual([])
    expect(await membersEpoch(hubId)).toBe(2)

    await admin.load(hubId)
    const after = admin.call<SealedTier>('sealTier', {
      doc: doc(hubId, 'after-erasure'), tier: 'hub', plaintextHex: hex('after erasure'), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    const open = { format: 2, doc: doc(hubId, 'after-erasure'), tier: 'hub', blob: after.blob, headers: after.headers }
    // The erased device keeps every secret it was ever granted, and follows the chain.
    await vol.load(hubId)
    expect(vol.call<{ held: { epoch: number }[] }>('heldEpochs', { hub: hubId }).held.map(h => h.epoch)).toEqual([1])
    expect(() => vol.call('openTier', open)).toThrow(/^no_held_epoch:/)
    expect(text(admin.call<{ plaintextHex: string }>('openTier', open).plaintextHex)).toBe('after erasure')
  })

  it('a grant upload racing the erasure stores nothing for the erased member', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    const theirs = grants.filter(g => g.ownerUser === vol.pubkey)
    // The erasure holds the user's row from its first statement to its commit.
    const locked = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const erasing = db.transaction(async (tx) => {
      await tx.update(users).set({ status: 'erased' }).where(eq(users.pubkey, vol.pubkey))
      locked.resolve()
      await commit.promise
    })
    await locked.promise
    let settled = false
    const upload = keys.putGrants(hubId, admin.pubkey, theirs).finally(() => { settled = true })
    // Until the upload is waiting on that row (or, wrongly, has finished without looking).
    await untilBlockedOr(() => settled)
    commit.resolve()
    await erasing
    expect(await upload).toBe(0)
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])
  })

  it('a later chain link does not give an erased member their hub roles back', async () => {
    const { admin, vol, hubId } = await granted()
    await erase(vol, admin)
    // A bundle policy rewrites the role cache of every member the chain lists.
    await appendSigned(hubId, admin, bundle('role-volunteer', rolePerms('role-volunteer')))
    // The chain still lists them until an admin device signs the revoke, so
    // they are the ONE difference between it and the cache, and the cache is empty.
    expect(await hubRolesDrift(db, [hubId])).toEqual([
      { hubId, pubkey: vol.pubkey, expected: [`role-volunteer@${CATALOG_VERSION}`], cached: [] },
    ])
  })

  it('a deactivated member is queued for sign-out like an erased one, gets no new grant, and loses the next epoch', async () => {
    const { admin, vol, hubId } = await granted()
    expect(await membersEpoch(hubId)).toBe(1)
    // Deactivation is the server's act and signs no link (#2961 review of #3247).
    await db.update(users).set({ active: false }).where(eq(users.pubkey, vol.pubkey))

    // Until a device signs them out, an admin's pending-grant job still offers them epochs: none is stored.
    const offered = await pendingGrantsOf(hubId, admin)
    if (offered.length > 0) expect(await keys.putGrants(hubId, admin.pubkey, offered.filter(g => g.ownerUser === vol.pubkey))).toBe(0)

    // The admin device's queue names them, and the revoke it signs is marked deactivation-driven.
    expect(await chain.departedAccountMembers(hubId)).toEqual([vol.pubkey])
    const { effects } = await appendSignedEffects(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    expect(await chain.departedAccountMembers(hubId)).toEqual([])
    expect(effects.departedDeactivated).toEqual([vol.pubkey])
    expect(effects.departedErased).toEqual([])

    // Off the chain, every group they could hold is rotation pending: the next epoch is not theirs.
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string; departed: string[] }[] }>('rotationPending', { hub: hubId })
    expect(pending.map(p => p.departed)).toEqual([[vol.pubkey]])
    await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: pending[0]!.group }, reason: 'removal',
    }))
    await keys.putGrants(hubId, admin.pubkey, await pendingGrantsOf(hubId, admin))
    expect(await membersEpoch(hubId)).toBe(2)
    await admin.load(hubId)
    const after = admin.call<SealedTier>('sealTier', {
      doc: doc(hubId, 'after-deactivation'), tier: 'hub', plaintextHex: hex('after deactivation'), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    await vol.load(hubId)
    expect(() => vol.call('openTier', { format: 2, doc: doc(hubId, 'after-deactivation'), tier: 'hub', blob: after.blob, headers: after.headers })).toThrow(/^no_held_epoch:/)
  })

  it('a grant for a deactivated account is verified and not stored', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await db.update(users).set({ active: false }).where(eq(users.pubkey, vol.pubkey))
    expect(await keys.putGrants(hubId, admin.pubkey, grants.filter(g => g.ownerUser === vol.pubkey))).toBe(0)
    expect(await keys.grantsFor(hubId, vol.pubkey)).toEqual([])
  })

  it('an admin removing a member who is not erased is not marked erasure-driven', async () => {
    const { admin, vol, hubId } = await granted()
    expect(await chain.departedAccountMembers(hubId)).toEqual([])
    const { effects } = await appendSignedEffects(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    expect(effects.departed).toEqual([vol.pubkey])
    // An audit log that marked every removal as an erasure's would hide the one that was.
    expect(effects.departedErased).toEqual([])
    expect(effects.departedDeactivated).toEqual([])
  })
})

describe('a document is (hub, type, doc), never a bare id (#2961 review)', () => {
  // Tag, team and role ids are client-chosen, each unique only in its own
  // table. With headers keyed by id alone, a member creating a tag whose id is
  // a team's replaced that team's headers, and deleting it destroyed them: the
  // team's blob could never be opened again.
  it('a tag sharing a team id, and a tag sharing an id in another hub, leave its headers alone', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const { hubId: otherHub, grants: otherGrants } = await hubWithMembers(admin, vol)
    await keys.putGrants(otherHub, admin.pubkey, otherGrants)

    const id = crypto.randomUUID()
    const members = [{ kind: 'purpose' as const, subject: 'members' }]
    const seal = (hub: string, typeRef: HubValueType, plaintext: string) => admin.call<HubTier>('sealTier', {
      doc: { hub, typeRef, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION }, tier: 'hub', plaintextHex: hex(plaintext), groups: members,
    })
    const open = (hub: string, typeRef: HubValueType, stored: StoredSealedTier) => text(admin.call<{ plaintextHex: string }>('openTier', {
      format: 2, doc: { hub, typeRef, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION }, tier: 'hub', blob: stored.blob, headers: stored.headers,
    }).plaintextHex)

    const team = seal(hubId, HUB_VALUE_TYPE.team, 'the team')
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.team, id, team))
    const tag = seal(hubId, HUB_VALUE_TYPE.tag, 'the tag')
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, tag))
    const elsewhere = seal(otherHub, HUB_VALUE_TYPE.team, 'another hub')
    await db.transaction(tx => keys.putHubValue(tx, otherHub, HUB_VALUE_TYPE.team, id, elsewhere))

    const teamRead = (await keys.hubValues(hubId, HUB_VALUE_TYPE.team, [{ id, sealedBlob: team.blob }])).get(id)!
    const tagRead = (await keys.hubValues(hubId, HUB_VALUE_TYPE.tag, [{ id, sealedBlob: tag.blob }])).get(id)!
    expect(teamRead.headers).toEqual(team.headers)
    expect(tagRead.headers).toEqual(tag.headers)
    expect(open(hubId, HUB_VALUE_TYPE.team, teamRead)).toBe('the team')
    expect(open(hubId, HUB_VALUE_TYPE.tag, tagRead)).toBe('the tag')

    // Deleting the tag, and the other hub's team, deletes their headers only.
    await db.transaction(tx => keys.deleteHeaders(tx, { hub: hubId, typeRef: HUB_VALUE_TYPE.tag }, [id]))
    await db.transaction(tx => keys.deleteHeaders(tx, { hub: otherHub, typeRef: HUB_VALUE_TYPE.team }, [id]))
    expect((await keys.hubValues(hubId, HUB_VALUE_TYPE.tag, [{ id, sealedBlob: tag.blob }])).get(id)!.headers).toEqual([])
    const kept = (await keys.hubValues(hubId, HUB_VALUE_TYPE.team, [{ id, sealedBlob: team.blob }])).get(id)!
    expect(kept.headers).toEqual(team.headers)
    expect(open(hubId, HUB_VALUE_TYPE.team, kept)).toBe('the team')
  })
})

describe('the hub-value write guard is exact (#2961 review)', () => {
  // A hub value is sealed to `members` and nobody else: a header for one more
  // group widens who reads it, so the guard refuses it by name rather than
  // checking only that `members` is covered.
  it('refuses a hub value carrying a header for a reader beside members', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const id = crypto.randomUUID()
    const doc = { hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION }
    const seal = (groups: { kind: 'purpose'; subject: string }[]) => admin.call<HubTier>('sealTier', {
      doc, tier: 'hub', plaintextHex: hex('a tag'), groups,
    })
    const widened = seal([{ kind: 'purpose', subject: 'members' }, { kind: 'purpose', subject: 'admin' }])
    expect(widened.headers).toHaveLength(2)
    const refused = await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, widened)).catch(e => e)
    expect(refused).toBeInstanceOf(V2RejectedError)
    expect((refused as V2RejectedError).reason).toBe('reader_not_declared')
    expect((await keys.hubValues(hubId, HUB_VALUE_TYPE.tag, [{ id, sealedBlob: widened.blob }])).get(id)!.headers).toEqual([])

    // Exactly `members` is stored.
    const exact = seal([{ kind: 'purpose', subject: 'members' }])
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, exact))
    expect((await keys.hubValues(hubId, HUB_VALUE_TYPE.tag, [{ id, sealedBlob: exact.blob }])).get(id)!.headers).toEqual(exact.headers)
  })

  // Between a removal and its rotation `members` is still at the epoch the
  // departed member holds. The crate's keyring refuses to seal to it; the
  // server refuses the write too, rather than relying on every client to — the
  // rule it applies to a user's messages, applied to the hub vocabulary.
  it('refuses a hub value while members awaits a removal rotation, and stores it once rotated', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const id = crypto.randomUUID()
    const doc = { hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION }
    const seal = () => admin.call<HubTier>('sealTier', {
      doc, tier: 'hub', plaintextHex: hex('a tag'), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    // Sealed at epoch 1 while that was writable: what a client that skipped
    // its own check, or raced the removal, would send.
    await admin.load(hubId)
    const atEpoch1 = seal()
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    // Epoch 1 is still `members`' current epoch: only rotation-pending refuses it.
    expect((await keys.currentEpochs(hubId)).groups.find(g => g.subject === 'members')!.epoch).toBe(1)
    const refused = await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, atEpoch1)).catch(e => e)
    expect(refused).toBeInstanceOf(V2RejectedError)
    expect((refused as V2RejectedError).reason).toBe('rotation_pending')
    expect((await keys.hubValues(hubId, HUB_VALUE_TYPE.tag, [{ id, sealedBlob: atEpoch1.blob }])).get(id)!.headers).toEqual([])

    // Rotated: a write to the new epoch is stored.
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string }[] }>('rotationPending', { hub: hubId })
    await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: pending[0]!.group }, reason: 'removal',
    }))
    await admin.load(hubId)
    const atEpoch2 = seal()
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, atEpoch2))
    expect((await keys.hubValues(hubId, HUB_VALUE_TYPE.tag, [{ id, sealedBlob: atEpoch2.blob }])).get(id)!.headers).toEqual(atEpoch2.headers)
  })
})

describe('the re-wrap queue (§2.7)', () => {
  // The limit bounds the queue, not the rows looked at: headers already at the
  // current epoch must not fill it and leave a stale one never listed.
  it('lists a stale header however many current ones the group has', async () => {
    const { admin, vol, hubId } = await granted()
    const members = [{ kind: 'purpose' as const, subject: 'members' }]
    const ref = (id: string) => ({ hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION })
    const sealTag = (id: string) => admin.call<HubTier>('sealTier', {
      doc: ref(id), tier: 'hub', plaintextHex: hex(id), groups: members,
    })
    await admin.load(hubId)
    const before = sealTag('written-before')

    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string }[] }>('rotationPending', { hub: hubId })
    await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: pending[0]!.group }, reason: 'removal',
    }))
    await keys.putGrants(hubId, admin.pubkey, await pendingGrantsOf(hubId, admin))
    await admin.load(hubId)
    for (const id of ['current-1', 'current-2', 'current-3']) {
      const sealed = sealTag(id)
      await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, sealed))
    }
    // Stored after the current ones, past the write guard, as a row still waiting for its re-wrap.
    await keys.putHeaders(db, ref('written-before'), [before])

    expect((await keys.staleHeaders(hubId, 2)).map(s => [s.doc.doc, s.header.epoch])).toEqual([['written-before', 1]])
  })

  // A re-wrap is a user-initiated seal to the group's current epoch: refused, like
  // every other, while that epoch awaits a removal rotation (#3247 review).
  it('replaces a stale header at the current epoch, and refuses one while the group awaits a removal rotation', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const vol2 = await makeClient('vol2')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol2.pubkey, bundle: 'role-volunteer' })
    const ref = (id: string) => ({ hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION })
    await admin.load(hubId)
    const sealed = (id: string) => admin.call<HubTier>('sealTier', {
      doc: ref(id), tier: 'hub', plaintextHex: hex(id), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    const first = sealed('first')
    const second = sealed('second')

    // vol leaves; members rotates to epoch 2, which vol2 holds.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string }[] }>('rotationPending', { hub: hubId })
    const members = pending[0]!.group
    await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: members }, reason: 'removal',
    }))
    await keys.putGrants(hubId, admin.pubkey, await pendingGrantsOf(hubId, admin))
    await admin.load(hubId)
    expect(await membersEpoch(hubId)).toBe(2)
    await keys.putHeaders(db, ref('first'), [first])
    await keys.putHeaders(db, ref('second'), [second])
    const rewrapOf = (id: string, t: HubTier) => admin.call<SealedHeader>('rewrap', {
      format: 2, doc: ref(id), tier: 'hub', header: t.headers[0], to: { group: members },
    })
    const from = { tier: first.headers[0]!.tier, hk: 1, rid: members, epoch: 1 }
    const firstTo = rewrapOf('first', first)
    const secondTo = rewrapOf('second', second)

    // Only a reader of the group may replace its header (#3247 review): the
    // server cannot tell a re-wrap from a wrap of another key, so a caller the
    // chain does not count in `members` — vol, who left — is refused and nothing moves.
    const outsider = await keys.replaceHeader(vol.pubkey, { hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: 'first' }, from, firstTo).catch(e => e)
    expect(outsider).toBeInstanceOf(ServiceError)
    expect([(outsider as ServiceError).status, (outsider as ServiceError).code]).toEqual([403, 'rewrap_not_a_reader'])
    expect((await keys.staleHeaders(hubId)).map(s => [s.doc.doc, s.header.epoch]).sort()).toEqual([['first', 1], ['second', 1]])

    expect(await keys.replaceHeader(admin.pubkey, { hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: 'first' }, from, firstTo)).toBe(true)

    // vol2 leaves: epoch 2 awaits rotation, so nothing more is sealed to it.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    expect([...(await keys.chainView(hubId)).pendingRotation]).toEqual([members])
    const refused = await keys.replaceHeader(admin.pubkey, { hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: 'second' }, from, secondTo).catch(e => e)
    expect(refused).toBeInstanceOf(V2RejectedError)
    expect((refused as V2RejectedError).reason).toBe('rotation_pending')
    // The stale header stays, for the re-wrap after the rotation.
    expect((await keys.staleHeaders(hubId)).map(s => [s.doc.doc, s.header.epoch])).toEqual([['second', 1]])
  })

  it('excludes thread-key generations: only a fresh generation may replace one', async () => {
    const { admin, vol, hubId } = await granted()
    const thread = crypto.randomUUID()
    const readers = [{ kind: 'purpose' as const, subject: 'members' }, { kind: 'purpose' as const, subject: 'admin' }]
    const generation = await db.transaction(tx => keys.mintGeneration1(tx, hubId, thread, readers))
    const stored = (await keys.generations(thread))[0]!
    const generationDoc = { hub: hubId, typeRef: 'thread-key', doc: thread, schemaVersion: 1 }
    await keys.putHeaders(db, generationDoc, [stored.sealed])
    expect(generation.gen).toBe(1)
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol.pubkey, bundle: 'role-volunteer' })
    await admin.load(hubId)
    const { pending } = admin.call<{ pending: { group: string }[] }>('rotationPending', { hub: hubId })
    await appendRotation(hubId, admin.call<V2Rotation>('rotateGroup', {
      hub: hubId, signerUserHead: admin.head, target: { group: pending[0]!.group }, reason: 'removal',
    }))
    expect((await keys.staleHeaders(hubId)).filter(s => s.header.tier === 6)).toEqual([])
  })
})

describe('the escrow key is no device key (#2961 review of #3247)', () => {
  // Every format-2 epoch is granted to the escrow, so an escrow key that is a
  // member's device key keeps that member reading every group after they leave.
  it('an escrow_set naming a registered device encryption key is refused; a fresh key is stored', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId } = await hubWithMembers(admin, vol)
    const volKem = bytesToHex(ml_kem768_x25519.keygen(vol.kemSeed).publicKey)
    const refused = await appendSigned(hubId, admin, { type: 'escrow_set', format: 2, pk: volKem }).catch(e => e)
    expect(refused).toBeInstanceOf(HubChainRejectedError)
    expect((refused as HubChainRejectedError).code).toBe('escrow_is_device_key')
    const fresh = bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey)
    await appendSigned(hubId, admin, { type: 'escrow_set', format: 2, pk: fresh })
  })
})

describe('each sealed document type holds its own size bound (#2961 review)', () => {
  // A hub role's name and description were capped at 4096 characters each before
  // format 2, and a thread key seals one 32-byte secret. The server cannot read a
  // blob, so its size is what it bounds.
  it('a hub role over 4 KiB is refused, the same value as a tag is stored, and an inflated generation is refused', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const id = crypto.randomUUID()
    const sealAs = (typeRef: string, plaintext: string) => admin.call<HubTier>('sealTier', {
      doc: { hub: hubId, typeRef, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION }, tier: 'hub', plaintextHex: hex(plaintext), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    const long = 'd'.repeat(5000)
    const refused = await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.role, id, sealAs(HUB_VALUE_TYPE.role, long))).catch(e => e)
    expect(refused).toMatchObject({ status: 413, code: 'sealed_too_large' })
    expect((await keys.headersOf({ hub: hubId, typeRef: HUB_VALUE_TYPE.role }, [id])).get(id) ?? []).toEqual([])
    const fits = sealAs(HUB_VALUE_TYPE.role, 'd'.repeat(4000))
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.role, id, fits))
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, sealAs(HUB_VALUE_TYPE.tag, long)))

    const thread = crypto.randomUUID()
    const readers = [{ kind: 'purpose' as const, subject: 'members' }, { kind: 'purpose' as const, subject: 'admin' }]
    await db.transaction(tx => keys.mintGeneration1(tx, hubId, thread, readers))
    // A signed generation's reader set has a thread's shape (§2.7, #4035):
    // admins alone, as a waiting thread on a channel with no responders has.
    const signedReaders = [{ kind: 'purpose' as const, subject: 'admin' }]
    const g2 = admin.call<ThreadGeneration>('mintThread', { hub: hubId, thread, gen: 2, readers: signedReaders })
    const inflated = { ...g2, sealed: { ...g2.sealed, blob: g2.sealed.blob + '00'.repeat(1024) } }
    const tooLarge = await db.transaction(tx => keys.putGeneration(tx, hubId, admin.pubkey, thread, inflated, signedReaders)).catch(e => e)
    expect(tooLarge).toMatchObject({ status: 413, code: 'sealed_too_large' })
    await db.transaction(tx => keys.putGeneration(tx, hubId, admin.pubkey, thread, g2, signedReaders))
    expect((await keys.currentGeneration(thread))!.gen).toBe(2)
  })
})

describe('sealFor and thread keys (§2.7)', () => {
  it('seals server-written content to chain-signed keys; generation 1 then a client generation 2', async () => {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    await vol.load(hubId)
    vol.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, vol.pubkey) })

    // Voicemail-style: sealed by the server to `admin`, readable by the admin only.
    const vm = await keys.sealFor(hubId, { hub: hubId, typeRef: 'voicemail', doc: 'vm-1', schemaVersion: 1 }, 'summary', Buffer.from('a voicemail'), { groups: [{ kind: 'purpose', subject: 'admin' }] })
    expect(text(admin.call<{ plaintextHex: string }>('openTier', { format: 2, doc: { hub: hubId, typeRef: 'voicemail', doc: 'vm-1', schemaVersion: 1 }, tier: 'summary', blob: vm.blob, headers: vm.headers }).plaintextHex)).toBe('a voicemail')
    expect(() => vol.call('openTier', { format: 2, doc: { hub: hubId, typeRef: 'voicemail', doc: 'vm-1', schemaVersion: 1 }, tier: 'summary', blob: vm.blob, headers: vm.headers })).toThrow(/^no_held_epoch:/)

    // A thread: the server mints generation 1 to members + admin and seals an inbound message.
    const thread = crypto.randomUUID()
    const readers = [{ kind: 'purpose' as const, subject: 'members' }, { kind: 'purpose' as const, subject: 'admin' }]
    const g1 = await db.transaction(tx => keys.mintGeneration1(tx, hubId, thread, readers))
    expect(g1.signer).toBeNull()
    const msg = await keys.sealFor(hubId, { hub: hubId, typeRef: 'message', doc: 'm-1', schemaVersion: 1, thread }, 'message', Buffer.from('inbound'), { threads: [g1] })
    const gens = await keys.generations(thread)
    expect(vol.call<{ gen: number }>('adoptThread', { hub: hubId, generation: gens[0] })).toEqual({ gen: 1 })
    expect(text(vol.call<{ plaintextHex: string }>('openTier', { format: 2, doc: { hub: hubId, typeRef: 'message', doc: 'm-1', schemaVersion: 1, thread }, tier: 'message', blob: msg.blob, headers: msg.headers }).plaintextHex)).toBe('inbound')

    // The first opener mints generation 2; a racing second generation 2 loses
    // with 409. A signed generation's reader set has a thread's shape (§2.7,
    // #4035): here admins alone, as on a channel with no responders group.
    const signedReaders = [{ kind: 'purpose' as const, subject: 'admin' }]
    const g2 = admin.call<ThreadGeneration>('mintThread', { hub: hubId, thread, gen: 2, readers: signedReaders })
    await db.transaction(tx => keys.putGeneration(tx, hubId, admin.pubkey, thread, g2, signedReaders))
    expect((await keys.currentGeneration(thread))!.gen).toBe(2)
    const racer = admin.call<ThreadGeneration>('mintThread', { hub: hubId, thread, gen: 2, readers: signedReaders })
    await expect(db.transaction(tx => keys.putGeneration(tx, hubId, admin.pubkey, thread, racer, signedReaders))).rejects.toMatchObject({ status: 409 })
    const refuse = async (g: ThreadGeneration, declared: typeof readers) =>
      ((await db.transaction(tx => keys.putGeneration(tx, hubId, admin.pubkey, thread, g, declared)).catch(e => e)) as V2RejectedError).reason
    // An unsigned generation after 1 is refused by name.
    const unsigned = { ...g2, record: { ...g2.record, gen: 3, signer: null, signerUser: admin.pubkey, readers: null, sig: null } }
    expect(await refuse(unsigned, signedReaders)).toBe('thread_unsigned_generation')
    // A generation whose signed reader set is not the thread's rule is refused by name.
    const next = admin.call<ThreadGeneration>('mintThread', { hub: hubId, thread, gen: 3, readers: signedReaders })
    expect(await refuse(next, readers)).toBe('thread_readers_mismatch')
    // A client cannot publish a generation that locks admins out: the crate
    // will not mint one (nor one whose reader set has no thread's shape), and
    // the server's write guard refuses one whose headers leave admins out, and
    // any declared reader set without them.
    expect(() => vol.call('mintThread', { hub: hubId, thread, gen: 3, readers: [readers[0]] })).toThrow(/^thread_admins_omitted:/)
    expect(() => admin.call('mintThread', { hub: hubId, thread, gen: 3, readers })).toThrow(/^thread_unauthorised_signer:/)
    const adminGroup = (await keys.currentEpochs(hubId)).groups.find(g => g.kind === 'purpose' && g.subject === 'admin')!.group
    const lockedOut = { ...next, sealed: { ...next.sealed, headers: gens[0]!.sealed.headers.filter(h => h.rid !== adminGroup) } }
    expect(lockedOut.sealed.headers.length).toBe(1)
    expect(await refuse(lockedOut, signedReaders)).toBe('thread_admins_omitted')
    expect(await refuse(lockedOut, [readers[0]])).toBe('thread_admins_omitted')
    expect((await keys.currentGeneration(thread))!.gen).toBe(2)
  })
})

describe('a hub shred and the writes racing it (#2961 review)', () => {
  const shred = new HubShredService(db)
  const noProviderMedia: ProviderMediaEraser = {
    deleteForCalls: async () => ({ deleted: 0, failed: [] }),
    deleteForHub: async () => ({ deleted: 0, failed: [] }),
    retryPending: async () => ({ deleted: 0, failed: [] }),
  }
  // Production's wiring (#3665): the keyed AuditService `services/index.ts`
  // builds, and the only live caller's actor — the erasure-expiry worker
  // executes every shred as 'system' (lib/erasure-expiry-worker.ts). On the
  // gated pool (`createDatabase`), the shred's audit append landing on the root
  // pool from inside its transaction is a PoolReentryError that aborts it — the
  // defect #3665 records, which the ungated vitest tier cannot see.
  const shredAudit = new AuditService(db, {
    serverSecret: randomBytes(32),
    resolveAdminRecipients: async () => [],
    keyStore: erasure,
  })
  const EXECUTOR = 'system'

  /** The shred's own entry: on the platform chain, committed with the shred. */
  async function shredEntriesOf(hubId: string) {
    return await db.select().from(auditLog).where(and(
      isNull(auditLog.hubId),
      eq(auditLog.action, 'hubShredded'),
      sql`${auditLog.details}->>'hubId' = ${hubId}`,
    ))
  }
  async function expectShredRecorded(hubId: string) {
    const entries = await shredEntriesOf(hubId)
    expect(entries, 'exactly one hubShredded entry on the platform chain').toHaveLength(1)
    expect(entries[0].actorPubkey).toBe('system')
    expect(entries[0].erasedAt).toBeNull()
  }

  /** A hub with grants stored and one hub value's headers, and a second value sealed and not yet stored. */
  async function hubWithKeyMaterial() {
    const admin = await makeClient('admin')
    const vol = await makeClient('vol')
    const { hubId, grants } = await hubWithMembers(admin, vol)
    await keys.putGrants(hubId, admin.pubkey, grants)
    const seal = (id: string) => admin.call<HubTier>('sealTier', {
      doc: { hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION },
      tier: 'hub', plaintextHex: hex(`tag ${id}`), groups: [{ kind: 'purpose', subject: 'members' }],
    })
    const stored = crypto.randomUUID()
    await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, stored, seal(stored)))
    const racingId = crypto.randomUUID()
    return { hubId, racingId, racing: seal(racingId) }
  }

  /** What no shred may leave: any key-material row of the hub, or any header of it. */
  async function keyMaterialOf(hubId: string) {
    const [grantRows, headerRows, wrapRows, generationRows] = await Promise.all([
      db.select().from(groupGrants).where(eq(groupGrants.hubId, hubId)),
      db.select().from(sealedDocumentHeaders).where(eq(sealedDocumentHeaders.hubId, hubId)),
      db.select().from(indexKeyWraps).where(eq(indexKeyWraps.hubId, hubId)),
      db.select().from(threadKeyGenerations).where(eq(threadKeyGenerations.hubId, hubId)),
    ])
    return { grants: grantRows.length, headers: headerRows.length, wraps: wrapRows.length, generations: generationRows.length }
  }
  const NONE = { grants: 0, headers: 0, wraps: 0, generations: 0 }

  it('a header write that starts while the shred runs is refused hub_shredded, and nothing of the hub survives', async () => {
    const { hubId, racingId, racing } = await hubWithKeyMaterial()
    expect((await keyMaterialOf(hubId)).headers).toBeGreaterThan(0)
    expect((await keyMaterialOf(hubId)).grants).toBeGreaterThan(0)

    // Hold the hub's row, so the shred — once it has begun deleting — stops at
    // the statement that marks the hub shredded, its transaction still open.
    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const holding = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM hubs WHERE id = ${hubId} FOR NO KEY UPDATE`)
      held.resolve()
      await release.promise
    })
    await Promise.race([held.promise, holding])
    let shredSettled = false
    const shredding = shred.execute(hubId, EXECUTOR, shredAudit, noProviderMedia)
      .then(() => null, (error: unknown) => error)
      .finally(() => { shredSettled = true })
    await untilBlockedOr(() => shredSettled)

    // The shred has started: a header write now must not survive it.
    let writeSettled = false
    const writing = db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, racingId, racing))
      .then(() => null, (error: unknown) => error)
      .finally(() => { writeSettled = true })
    await untilBlockedOr(() => writeSettled || shredSettled, 2)

    release.resolve()
    await holding
    expect(await shredding, 'the shred completes').toBeNull()
    const refused = await writing
    expect(refused).toBeInstanceOf(ServiceError)
    expect((refused as ServiceError).code).toBe('hub_shredded')
    expect(await keyMaterialOf(hubId)).toEqual(NONE)
    expect(await shred.verifyShredded(hubId)).toEqual({ complete: true })
    await expectShredRecorded(hubId)
  })

  it('a header write already under way when the shred starts commits first, and the shred deletes it', async () => {
    const { hubId, racingId, racing } = await hubWithKeyMaterial()
    const written = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const writing = db.transaction(async (tx) => {
      await keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, racingId, racing)
      written.resolve()
      await commit.promise
    })
    await Promise.race([written.promise, writing])
    let shredSettled = false
    const shredding = shred.execute(hubId, EXECUTOR, shredAudit, noProviderMedia)
      .then(() => null, (error: unknown) => error)
      .finally(() => { shredSettled = true })
    await untilBlockedOr(() => shredSettled)
    commit.resolve()
    await writing
    expect(await shredding, 'the shred completes').toBeNull()
    expect(await keyMaterialOf(hubId)).toEqual(NONE)
    expect(await shred.verifyShredded(hubId)).toEqual({ complete: true })
    await expectShredRecorded(hubId)
    // And the hub refuses the write from now on.
    const again = await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, racingId, racing)).catch(e => e)
    expect((again as ServiceError).code).toBe('hub_shredded')
  })
})

describe('a user-actor audit entry logged inside the caller\'s transaction (#3668)', () => {
  // Production's wiring (services/index.ts): a keyed service, so a user
  // actor's details are sealed under that user's audit key, which the append
  // looks up, creates or repairs. On the gated pool (`createDatabase`) any of
  // that reaching the root pool from inside the caller's transaction is a
  // PoolReentryError that aborts the caller's own write.
  // One server secret for every service here: a key stored by one is opened by the next.
  const serverSecret = randomBytes(32)
  const keyed = (recipients: string[] = []) => new AuditService(db, {
    serverSecret,
    resolveAdminRecipients: async () => recipients,
    keyStore: erasure,
  })

  async function userAndHub() {
    const pubkey = bytesToHex(randomBytes(32))
    await db.insert(users).values({ pubkey })
    createdUsers.push(pubkey)
    const hubId = `hub-audit-within-${crypto.randomUUID()}`
    await db.insert(hubs).values({ id: hubId, name: hubId, slug: hubId, createdBy: 'integration-test' })
    createdHubs.push(hubId)
    return { pubkey, hubId }
  }
  const keyRowOf = async (pubkey: string) =>
    (await db.select().from(auditUserKeys).where(eq(auditUserKeys.userPubkey, pubkey)))[0] ?? null
  const entriesOf = (hubId: string) => db.select().from(auditLog).where(eq(auditLog.hubId, hubId))

  it('a user with no audit key yet: the key is made inside the transaction, and the entry commits with it', async () => {
    const audit = keyed()
    const { pubkey, hubId } = await userAndHub()
    expect(await keyRowOf(pubkey)).toBeNull()

    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM hubs WHERE id = ${hubId} FOR NO KEY UPDATE`)
      await audit.log('hubChainLinkAppended', pubkey, { seq: 1 }, hubId, undefined, tx)
    })

    expect(await keyRowOf(pubkey)).not.toBeNull()
    const [entry] = await entriesOf(hubId)
    expect(entry.actorPubkey).toBe(pubkey)
    expect(entry.details, 'a user actor\'s details are sealed at rest').not.toEqual({ seq: 1 })
    const { entries } = await audit.list(hubId)
    expect(entries.map(e => e.details)).toEqual([{ seq: 1 }])
    expect(await audit.verifyChain(hubId)).toMatchObject({ valid: true })
  })

  it('a user whose key already exists: the lookup runs inside the transaction', async () => {
    const audit = keyed()
    const { pubkey, hubId } = await userAndHub()
    await audit.log('hubChainLinkAppended', pubkey, { seq: 1 }, hubId)
    expect(await keyRowOf(pubkey)).not.toBeNull()

    await db.transaction(tx => audit.log('hubChainLinkAppended', pubkey, { seq: 2 }, hubId, undefined, tx))

    const { entries } = await audit.list(hubId)
    expect(entries.map(e => e.details)).toHaveLength(2)
    expect(entries.map(e => e.details)).toEqual(expect.arrayContaining([{ seq: 1 }, { seq: 2 }]))
  })

  it('a key stored without admin envelopes is repaired inside the transaction', async () => {
    const { pubkey, hubId } = await userAndHub()
    await keyed([]).log('hubChainLinkAppended', pubkey, { seq: 1 }, hubId)
    expect((await keyRowOf(pubkey))?.adminEnvelopes).toEqual([])

    const admin = bytesToHex(x25519.getPublicKey(randomBytes(32)))
    await db.transaction(tx => keyed([admin]).log('hubChainLinkAppended', pubkey, { seq: 2 }, hubId, undefined, tx))

    expect((await keyRowOf(pubkey))?.adminEnvelopes).toHaveLength(1)
    expect(await entriesOf(hubId)).toHaveLength(2)
  })

  it('a transaction that rolls back takes the entry and the key it made with it', async () => {
    const audit = keyed()
    const { pubkey, hubId } = await userAndHub()
    const abort = new Error('the caller\'s write failed')

    const outcome = await db.transaction(async (tx) => {
      await audit.log('hubChainLinkAppended', pubkey, { seq: 1 }, hubId, undefined, tx)
      throw abort
    }).catch((error: unknown) => error)

    expect(outcome).toBe(abort)
    expect(await entriesOf(hubId)).toEqual([])
    expect(await keyRowOf(pubkey)).toBeNull()
  })
})
