/**
 * An erased user's sigchain is never deleted, in either erasure mode (#3278) —
 * real PostgreSQL and the real crate. MUST run under `bun test` (bun:ffi, bun-jsonb):
 *   bun run test:worker:integration-bun -- erasure-keeps-sigchain
 *
 * A sigchain holds public keys and signatures only, is append-only, and hub-chain
 * verification takes it as input. If an administrator's delete took the chain with
 * the `users` row (`sigchain_links.user_pubkey` was ON DELETE CASCADE), every hub link
 * the user's devices ever signed — a role grant they made as an admin — would stop
 * verifying for every member, and a pending member's signed invite naming them as
 * inviter would stop verifying when the pending member is approved.
 *
 * Each case, in both modes: an admin who signed a role grant and who invited a
 * still-pending member is erased. Then (a) the hub chain verifies end to end,
 * (b) the pending member's signed invite verifies and the pending member is
 * approved, (c) the erased user's personal data is gone.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import {
  auditChainHeads, auditLog, envelopeRevocationJobs, erasureRequests, hubPendingInvites, hubPendingMembers, hubs, inviteCodes,
  securityEvents, sessions, sigchainLinks, users,
} from '../../db/schema'
import { ErasureService, type ErasureMode } from '../../services/erasure'
import { AuditService } from '../../services/audit'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainService } from '../../services/hub-chain'
import { GroupKeysService } from '../../services/group-keys'
import { IdentityService } from '../../services/identity'
import { sealUserPhone } from '../../lib/crypto'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, newHubGenesisMock, signHubInviteMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink, HubInviteIntent } from '@protocol/schemas/hub-chain'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db, undefined, '1a'.repeat(32))
const chain = new HubChainService(db, new GroupKeysService(db))
const KEK = 'a'.repeat(64)
const identity = new IdentityService(db, undefined, KEK, '1a'.repeat(32))
const erasure = new ErasureService(db, undefined, '1a'.repeat(32))
const audit = new AuditService(db)

const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) {
    await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
    await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  }
  if (createdHubs.length > 0) {
    await db.delete(inviteCodes).where(inArray(inviteCodes.hubId, createdHubs))
    await db.delete(auditLog).where(inArray(auditLog.hubId, createdHubs))
    await db.delete(auditChainHeads).where(inArray(auditChainHeads.chainKey, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) {
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

interface TestUser { seedHex: string; pubkey: string; head: ChainHead }

/** A registered user with a one-link user chain (`user_init`), stored through the real append path. */
async function makeUser(name: string): Promise<TestUser> {
  const seed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(seed))
  await db.insert(users).values({ pubkey, phoneSealed: sealUserPhone('+15550100', pubkey, KEK) })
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

function next(prev: HubChainLink, signer: TestUser, body: HubChainLink['body']): HubChainLink {
  return signHubLinkMock({ hub: prev.hub, seq: prev.seq + 1, prevHash: prev.entryHash, signerUser: signer.pubkey, signerUserHead: signer.head, body }, signer.seedHex)
}

const rolePerms = (id: string) => expandPermissions(DEFAULT_ROLES.find(r => r.id === id)!.permissions, CATALOG_VERSION)
const bundle = (name: string, permissions: string[]) => ({
  type: 'policy' as const, kind: 'bundle', bundle: name, permissions, permsHash: bundlePermsHashMock(permissions),
})

/**
 * A hub whose chain has two admins — the founder and `departing` — where `departing`
 * signed a role grant, and a still-pending member `departing` invited under a signed record.
 */
async function scenario() {
  const founder = await makeUser('founder')
  const departing = await makeUser('departing')
  const member = await makeUser('member')
  const newcomer = await makeUser('newcomer')
  const id = crypto.randomUUID()
  const genesis = newHubGenesisMock(id, founder.seedHex, founder.head, ['role-hub-admin'])
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id, name: `keeps ${id}`, slug: `keeps-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
    { pubkey: founder.pubkey, genesis },
  )
  createdHubs.push(id)
  let head = genesis
  const append = async (signer: TestUser, body: HubChainLink['body']) => {
    head = next(head, signer, body)
    await chain.append(id, head)
  }
  await append(founder, bundle('role-hub-admin', rolePerms('role-hub-admin')))
  await append(founder, bundle('role-volunteer', rolePerms('role-volunteer')))
  await append(founder, { type: 'role_grant', user: departing.pubkey, bundle: 'role-hub-admin' })
  // The link whose signer is the user about to be erased.
  await append(departing, { type: 'role_grant', user: member.pubkey, bundle: 'role-volunteer' })

  const anchor = { seq: head.seq, hash: head.entryHash }
  const intent: HubInviteIntent = {
    hub: id, code: crypto.randomUUID(), bundles: ['role-volunteer'], anchor, inviter: departing.pubkey, inviterUserHead: departing.head,
  }
  const record = signHubInviteMock(intent, departing.seedHex)
  await chain.verifyInvite(id, record, intent.code)
  await identity.createInvite({
    name: 'Newcomer', phone: '', roleIds: ['role-volunteer'], hubId: id, anchor, code: intent.code, signedInvite: record, createdBy: departing.pubkey,
  })
  await identity.redeemInvite({ code: intent.code, pubkey: newcomer.pubkey })
  await db.insert(sessions).values({ token: crypto.randomUUID(), pubkey: departing.pubkey, expiresAt: new Date(Date.now() + 3_600_000) })

  return { id, founder, departing, newcomer, record, code: intent.code, getHead: () => head, append }
}

describe('an erased admin who signed a hub link and invited a pending member', () => {
  const MODES: readonly ErasureMode[] = ['anonymize', 'delete']
  for (const mode of MODES) {
    it(`leaves the hub chain verifying, the invite verifiable and the member approvable, and their data gone (${mode})`, async () => {
      const s = await scenario()
      const chainBefore = await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, s.departing.pubkey))
      expect(chainBefore.length).toBeGreaterThan(0)
      await identity.getOrCreateWebAuthnUserHandle(s.departing.pubkey)

      await erasure.executeErasure(s.departing.pubkey, 'system', 'account erased', audit, mode)

      // (a) The hub chain — including the role grant the erased admin signed — verifies end to end.
      const links = await chain.allLinks(db, s.id)
      expect(links.some(l => l.signerUser === s.departing.pubkey), 'the erased user signed a link').toBe(true)
      await chain.verify(db, links)

      // (c) The personal data is gone. The row that stays is the pubkey, shredded.
      const [row] = await db.select().from(users).where(eq(users.pubkey, s.departing.pubkey))
      expect(row, 'a user with a sigchain keeps a minimal identity row in both modes').toBeDefined()
      expect(row?.status).toBe('erased')
      expect(row?.nameSealed).toBeNull()
      expect(row?.phoneSealed).toBeNull()
      expect(row?.webauthnUserHandle).toBeNull()
      expect(row?.roles).toEqual([])
      expect(row?.hubRoles).toEqual([])
      expect(row?.active).toBe(false)
      expect(await db.select().from(sessions).where(eq(sessions.pubkey, s.departing.pubkey))).toHaveLength(0)

      // The chain is untouched: same links, nothing re-signed, no erasure state in it.
      const chainAfter = await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, s.departing.pubkey))
      expect(chainAfter).toEqual(chainBefore)

      // The other side of the inviter's erasure (#3267): the pending row no longer names them…
      const [pending] = await db.select().from(hubPendingMembers).where(eq(hubPendingMembers.pubkey, s.newcomer.pubkey))
      expect(pending, 'the invitee is still pending').toBeDefined()
      expect(pending?.invitedBy).toBeNull()
      // …but the signed record is kept, and still verifies against the stored chains.
      const [{ record }] = await db.select().from(hubPendingInvites).where(eq(hubPendingInvites.pubkey, s.newcomer.pubkey))
      expect(record).toEqual(s.record)
      await chain.verifyInvite(s.id, s.record, s.code)

      // (b) The pending member is approved: the founder's grant admits them.
      const [pendingRead] = await chain.pendingMembers(s.id)
      expect(pendingRead?.pubkey).toBe(s.newcomer.pubkey)
      expect(pendingRead?.invites).toEqual([s.record])
      const founderHead = s.getHead()
      const grant = next(founderHead, { ...s.founder, head: s.founder.head }, { type: 'role_grant', user: s.newcomer.pubkey, bundle: 'role-volunteer' })
      expect((await chain.append(s.id, grant)).admitted).toEqual([s.newcomer.pubkey])
      expect(await chain.isPending(s.id, s.newcomer.pubkey)).toBe(false)
    })
  }

  it('deletes the row of an administrator-deleted user who has no sigchain: nothing to keep', async () => {
    const pubkey = bytesToHex(randomBytes(32))
    await db.insert(users).values({ pubkey })
    createdUsers.push(pubkey)
    await erasure.executeErasure(pubkey, 'system', 'account deleted by an administrator', audit, 'delete')
    expect(await db.select().from(users).where(eq(users.pubkey, pubkey))).toHaveLength(0)
  })

  it('refuses a bare DELETE of a users row that still has a chain, rather than cascading it away', async () => {
    const user = await makeUser('bare-delete')
    await expect((async () => { await db.delete(users).where(eq(users.pubkey, user.pubkey)) })()).rejects.toThrow()
    expect(await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, user.pubkey))).toHaveLength(1)
  })

  it('identity.deleteUser keeps a chain-holder\'s shredded row too', async () => {
    const user = await makeUser('identity-delete')
    await db.insert(securityEvents).values({ userPubkey: user.pubkey, eventType: 'loginSuccess', metadata: {} })
    await identity.deleteUser(user.pubkey)
    // The SET NULL a real DELETE would have fired: the event no longer names the shredded row.
    expect(await db.select().from(securityEvents).where(eq(securityEvents.userPubkey, user.pubkey))).toHaveLength(0)
    const [row] = await db.select().from(users).where(eq(users.pubkey, user.pubkey))
    expect(row?.status).toBe('erased')
    expect(row?.nameSealed).toBeNull()
    expect(await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, user.pubkey))).toHaveLength(1)
  })
})
