/**
 * Inviter-signed invite records against real PostgreSQL and the real crate
 * (#3142, wire spec §5.7). MUST run under `bun test` (bun:ffi, bun-jsonb):
 *   bun run test:worker:integration-bun -- hub-invite-signing
 *
 * An invite is the inviter's signature over `{hub, inviteCodeHash, bundles,
 * anchor, inviter}`. The server stores it with the pending row; an admin device
 * verifies it against the verified chain before it signs anyone in. What is
 * asserted here, through the production reader (`HubChainService.verifyInvite`
 * → `ffi_hub_chain`) and the production storage:
 *  - a record signed by a holder of invites:create, naming bundles the chain
 *    defines and the inviter holds, verifies;
 *  - a record the server widened, re-pointed or fabricated, or signed by someone
 *    without invites:create, or naming an undefined bundle, is refused by its
 *    named code;
 *  - redeeming stores the record with the pending row, and the pending-members
 *    read serves it; rejecting the pending member removes it;
 *  - the inviter's user chain is readable by a member of the hub (an inviter
 *    need not have signed any link), and nobody else's is.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { erasureRequests, hubPendingInvites, hubs, inviteCodes, sigchainLinks, users } from '../../db/schema'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainRejectedError, HubChainService } from '../../services/hub-chain'
import { GroupKeysService } from '../../services/group-keys'
import { IdentityService } from '../../services/identity'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, newHubGenesisMock, signHubInviteMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink, HubInviteIntent, SignedHubInvite } from '@protocol/schemas/hub-chain'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db, undefined, '1a'.repeat(32))
const chain = new HubChainService(db, new GroupKeysService(db))
const identity = new IdentityService(db, undefined, 'a'.repeat(64), '1a'.repeat(32))

const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
  if (createdHubs.length > 0) {
    await db.delete(inviteCodes).where(inArray(inviteCodes.hubId, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) {
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

interface TestUser { seedHex: string; pubkey: string; head: ChainHead }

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

function next(prev: HubChainLink, signer: TestUser, body: HubChainLink['body']): HubChainLink {
  return signHubLinkMock({ hub: prev.hub, seq: prev.seq + 1, prevHash: prev.entryHash, signerUser: signer.pubkey, signerUserHead: signer.head, body }, signer.seedHex)
}

const rolePerms = (id: string) => expandPermissions(DEFAULT_ROLES.find(r => r.id === id)!.permissions, CATALOG_VERSION)
const bundle = (name: string, permissions: string[]) => ({
  type: 'policy' as const, kind: 'bundle', bundle: name, permissions, permsHash: bundlePermsHashMock(permissions),
})

/**
 * A hub with a founder admin, a volunteer member (no invites:create) and
 * `role-hub-admin` and `role-volunteer` defined: the head is the anchor an
 * invite carries.
 */
async function hubWithMembers() {
  const founder = await makeUser('founder')
  const member = await makeUser('member')
  const id = crypto.randomUUID()
  const genesis = newHubGenesisMock(id, founder.seedHex, founder.head, ['role-hub-admin'])
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id, name: `inv ${id}`, slug: `inv-${id}`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
    { pubkey: founder.pubkey, genesis },
  )
  createdHubs.push(id)
  let head = genesis
  for (const body of [
    bundle('role-hub-admin', rolePerms('role-hub-admin')),
    bundle('role-volunteer', rolePerms('role-volunteer')),
    { type: 'role_grant' as const, user: member.pubkey, bundle: 'role-volunteer' },
  ]) {
    head = next(head, founder, body)
    await chain.append(id, head)
  }
  return { id, founder, member, anchor: { seq: head.seq, hash: head.entryHash } }
}

function intentOf(hub: string, inviter: TestUser, bundles: string[], anchor: ChainHead): HubInviteIntent {
  return { hub, code: crypto.randomUUID(), bundles, anchor, inviter: inviter.pubkey, inviterUserHead: inviter.head }
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (err) {
    if (err instanceof HubChainRejectedError) return err.code
    throw err
  }
}

describe('verifying an inviter-signed invite record through the crate, against the stored chain', () => {
  it('accepts a record signed by a holder of invites:create for bundles the chain defines', async () => {
    const { id, founder, anchor } = await hubWithMembers()
    const intent = intentOf(id, founder, ['role-volunteer'], anchor)
    const record = signHubInviteMock(intent, founder.seedHex)
    expect(await refusal(chain.verifyInvite(id, record, intent.code))).toBeUndefined()
  })

  it('refuses a record the server widened, re-pointed or attributed to someone else', async () => {
    const { id, founder, member, anchor } = await hubWithMembers()
    const intent = intentOf(id, founder, ['role-volunteer'], anchor)
    const record = signHubInviteMock(intent, founder.seedHex)
    expect(await refusal(chain.verifyInvite(id, { ...record, bundles: ['role-hub-admin', 'role-volunteer'] }, intent.code)), 'widened').toBe('invite_bad_signature')
    expect(await refusal(chain.verifyInvite(id, { ...record, anchor: { seq: anchor.seq - 1, hash: anchor.hash } }, intent.code)), 're-anchored').toBe('invite_bad_signature')
    expect(await refusal(chain.verifyInvite(id, { ...record, inviter: member.pubkey }, intent.code)), 'another inviter').toBe('invite_bad_signature')
    expect(await refusal(chain.verifyInvite(id, record, crypto.randomUUID())), 'another code').toBe('invite_code_mismatch')
  })

  it('refuses a record signed by a member without invites:create, and one naming a bundle the chain never defined', async () => {
    const { id, founder, member, anchor } = await hubWithMembers()
    const byMember = signHubInviteMock(intentOf(id, member, ['role-volunteer'], anchor), member.seedHex)
    expect(await refusal(chain.verifyInvite(id, byMember, 'unused'.padEnd(36, '0'))), 'member').toBe('invite_code_mismatch')
    const intent = intentOf(id, founder, ['role-ghost'], anchor)
    expect(await refusal(chain.verifyInvite(id, signHubInviteMock(intent, founder.seedHex), intent.code))).toBe('invite_unknown_bundle')
  })

  it('refuses a record whose signer holds a device the inviter never authorised', async () => {
    const { id, founder, anchor } = await hubWithMembers()
    const impostor = await makeUser('impostor')
    const intent = intentOf(id, founder, ['role-volunteer'], anchor)
    // The impostor's key signs a record naming the founder.
    const forged = signHubInviteMock(intent, impostor.seedHex)
    expect(await refusal(chain.verifyInvite(id, forged, intent.code))).toBe('invite_unauthorised_inviter')
  })
})

describe('the record travels with the pending member', () => {
  async function invited() {
    const hub = await hubWithMembers()
    const newcomer = await makeUser('newcomer')
    const intent = intentOf(hub.id, hub.founder, ['role-volunteer'], hub.anchor)
    const record: SignedHubInvite = signHubInviteMock(intent, hub.founder.seedHex)
    await chain.verifyInvite(hub.id, record, intent.code)
    await identity.createInvite({
      name: 'Newcomer', phone: '', roleIds: ['role-volunteer'], hubId: hub.id, anchor: hub.anchor,
      code: intent.code, signedInvite: record, createdBy: hub.founder.pubkey,
    })
    await identity.redeemInvite({ code: intent.code, pubkey: newcomer.pubkey })
    return { ...hub, newcomer, record }
  }

  it('redeeming stores the record with the pending row, and the pending-members read serves it', async () => {
    const { id, newcomer, record } = await invited()
    const [member] = await chain.pendingMembers(id)
    expect(member.pubkey).toBe(newcomer.pubkey)
    expect(member.invites).toEqual([record])
  })

  it('a code the inviter never signed cannot be redeemed: the invite row carries no record', async () => {
    const hub = await hubWithMembers()
    const newcomer = await makeUser('newcomer')
    const code = crypto.randomUUID()
    // A previous-release pod's invite: no signed record.
    await db.insert(inviteCodes).values({
      code, roleIds: ['role-volunteer'], createdBy: hub.founder.pubkey, hubId: hub.id,
      anchorSeq: hub.anchor.seq, anchorHash: hub.anchor.hash, expiresAt: new Date(Date.now() + 60_000),
    })
    await expect(identity.redeemInvite({ code, pubkey: newcomer.pubkey })).rejects.toMatchObject({ status: 409 })
    expect(await chain.pendingMembers(hub.id)).toEqual([])
  })

  it('a code is single-use: creating a second invite under it is a 409', async () => {
    const { id, founder, anchor, record } = await invited()
    await expect(identity.createInvite({
      name: 'again', phone: '', roleIds: ['role-volunteer'], hubId: id, anchor, code: crypto.randomUUID(), signedInvite: record, createdBy: founder.pubkey,
    })).resolves.toBeDefined()
    const [{ code }] = await db.select({ code: inviteCodes.code }).from(inviteCodes).where(eq(inviteCodes.hubId, id)).limit(1)
    await expect(identity.createInvite({
      name: 'dup', phone: '', roleIds: ['role-volunteer'], hubId: id, anchor, code, signedInvite: record, createdBy: founder.pubkey,
    })).rejects.toMatchObject({ status: 409 })
  })

  it('rejecting the pending member removes their records', async () => {
    const { id, newcomer } = await invited()
    expect(await chain.rejectPending(id, newcomer.pubkey)).toBe(true)
    expect(await db.select().from(hubPendingInvites).where(eq(hubPendingInvites.hubId, id))).toEqual([])
  })

  it('a member of the hub may read the user chain of an inviter who signed no hub link; a stranger may not', async () => {
    const hub = await hubWithMembers()
    // An admin inviter the chain never lists as a signer: granted by the founder, never signed a link.
    const admin = await makeUser('admin')
    let head = (await chain.allLinks(db, hub.id)).at(-1)!
    head = next(head, hub.founder, { type: 'role_grant', user: admin.pubkey, bundle: 'role-hub-admin' })
    await chain.append(hub.id, head)
    const newcomer = await makeUser('newcomer')
    const anchor = { seq: head.seq, hash: head.entryHash }
    const intent = intentOf(hub.id, admin, ['role-volunteer'], anchor)
    const record = signHubInviteMock(intent, admin.seedHex)
    expect(await refusal(chain.verifyInvite(hub.id, record, intent.code))).toBeUndefined()
    await identity.createInvite({ name: 'n', phone: '', roleIds: ['role-volunteer'], hubId: hub.id, anchor, code: intent.code, signedInvite: record, createdBy: admin.pubkey })
    await identity.redeemInvite({ code: intent.code, pubkey: newcomer.pubkey })
    const stranger = await makeUser('stranger')
    expect(await chain.namesUserForVerifier(hub.founder.pubkey, [hub.id], admin.pubkey)).toBe(true)
    expect(await chain.namesUserForVerifier(stranger.pubkey, [], admin.pubkey)).toBe(false)
    // The pending newcomer verifies the hub too, so reads what the admin devices read.
    expect(await chain.namesUserForVerifier(newcomer.pubkey, [], admin.pubkey)).toBe(true)
  })
})
