/**
 * Conversations through thread keys (#2961; wire spec §2.7), against a real
 * database and the real crate, on both sides.
 *
 * The server half is `ConversationsService` as the webhook and the routes call
 * it. The clients are the crate's own client keyring (`group_keys::call`
 * through `mockClientCall` with each test user's seeds): every group epoch,
 * grant, thread-key generation and client seal is made by the code the apps
 * run. The assertions that matter are about who OPENS what — never only that a
 * row was stored.
 *
 * - #1034: an inbound message is refused, and nothing is written, when the
 *   hub's chain carries no group to seal it to.
 * - Rule 1: a new thread is born with a server-minted generation 1, sealed to
 *   the channel's responders and `admins`; responders read before claim.
 * - Rule 3: the first opening client mints generation 2; a generation sealed
 *   to any other reader set is refused by name.
 * - A claim moves the readers to the claimant's user group and `admins`; until
 *   a client mints for them, the server seals straight to those groups, so the
 *   other responders' generations open nothing written after the claim.
 * - A client seals only to the thread's fresh generation.
 * - The removal gate's server half: after a responder is removed and the
 *   responders group rotated, nothing written later opens on their device.
 * - Removal and erasure release the threads assigned to the member, so nothing
 *   written later is sealed to their user group.
 * - A pending rotation stalls only app-only content (#3247): a reply on a
 *   carrier channel is sealed and stored, and stays readable after the
 *   rotation; a reply on a `web` thread is refused `rotation_pending`.
 * - A generation whose signer has left — the signing device removed, or the
 *   signer's role revoked — is stale on the server and on the client alike:
 *   inbound content is still stored, sealed to the reader groups, and read.
 *
 * Needs DATABASE_URL (a per-run database, #2912). MUST run under `bun test`.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { auditChainHeads, auditLog, conversations, devices, envelopeRevocationJobs, groupGrants, hubs, messages, provisionalAdminHeaders, sealedDocumentHeaders, sigchainLinks, threadKeyGenerations, users } from '../../db/schema'
import { AuditService } from '../../services/audit'
import { ErasureService } from '../../services/erasure'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainService, hubChainLockKey } from '../../services/hub-chain'
import { GroupKeysService, V2RejectedError } from '../../services/group-keys'
import { IdentityService, deleteRevokedDeviceGrantsInTx } from '../../services/identity'
import { ConversationsService, InboundUnreadableError } from '../../services/conversations'
import { appendValidatedSigchainLink, computeEntryHash } from '../../services/crypto-keys'
import { messagingContactHash } from '../../lib/messaging-contact-hash'
import { v2ServerCallJson } from '@llamenos/crypto/ffi'
import { DEVICE_KEM_FORMAT, createSigchainLinkMock, signDevicePopMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, newHubGenesisMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink } from '@protocol/schemas/hub-chain'
import { HUB_VALUE_SCHEMA_VERSION, HUB_VALUE_TYPE, generationDocRef, messageDocRef, respondersGroup, sealedBlobCommit, threadReadersFor, type GroupGrant, type GroupRef, type HeaderWorkItem, type HubTier, type SealedHeader, type SealedTier, type ThreadGeneration, type ThreadGenerationRecord, type V2Rotation } from '@protocol/schemas/sealed'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { heldHubIds, restoreHoldUntil } from '../../lib/restore-hold'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db)
const keys = new GroupKeysService(db)
const chain = new HubChainService(db, keys)
const service = new ConversationsService(db, 'b'.repeat(64), keys)

const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  if (createdHubs.length > 0) {
    await db.delete(auditLog).where(inArray(auditLog.hubId, createdHubs))
    await db.delete(auditChainHeads).where(inArray(auditChainHeads.chainKey, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) {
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
    public head: ChainHead,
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

  /** The app's chain sync: load the hub's chain and adopt this device's grants. */
  async sync(hubId: string): Promise<void> {
    this.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    this.call('adoptGrants', { hub: hubId, grants: await keys.grantsFor(hubId, this.pubkey) })
  }

  /** Adopt every generation of a thread this device's groups open (the app's `adoptThread`). */
  async adoptThread(hubId: string, conversationId: string): Promise<number[]> {
    const adopted: number[] = []
    for (const generation of await keys.generations(conversationId)) {
      try {
        adopted.push(this.call<{ gen: number }>('adoptThread', { hub: hubId, generation }).gen)
      } catch (err) {
        if (!(err instanceof Error) || !err.message.startsWith('no_held_epoch:')) throw err
      }
    }
    return adopted
  }

  /**
   * Open a stored message, or the crate's closed code when this device cannot.
   * Like the apps, the keyring follows the chain on a chain change ({@link sync}),
   * not on every read; a read adopts the thread's generations.
   */
  async read(hubId: string, conversationId: string, messageId: string): Promise<string> {
    await this.adoptThread(hubId, conversationId)
    return this.open(hubId, conversationId, messageId)
  }

  /** {@link read} with only what the keyring already holds: no generation is adopted. */
  async open(hubId: string, conversationId: string, messageId: string): Promise<string> {
    const { messages } = await service.listMessages(conversationId)
    const m = messages.find(x => x.id === messageId)!
    try {
      const { plaintextHex } = this.call<{ plaintextHex: string }>('openTier', {
        format: m.cryptoFormat, doc: messageDocRef(hubId, conversationId, m.id), tier: 'message', blob: m.encryptedContent, headers: m.headers,
      })
      return Buffer.from(plaintextHex, 'hex').toString()
    } catch (err) {
      return `refused:${(err as Error).message.split(':')[0]}`
    }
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

/** Append a link to `user`'s sigchain, signed by `user`'s first device. */
async function appendUserLink(user: Client, linkType: 'device_add' | 'device_remove', payload: Record<string, unknown>): Promise<void> {
  const timestamp = new Date().toISOString()
  const seq = user.head.seq + 1
  const link = createSigchainLinkMock(user.signingSeed, crypto.randomUUID(), `${user.name}-dev`, seq, user.head.hash, timestamp, JSON.stringify(payload))
  await db.transaction(tx => appendValidatedSigchainLink(tx, user.pubkey, {
    seqNo: seq,
    linkType,
    payload,
    signature: link.signature,
    prevHash: user.head.hash,
    hash: link.entryHash,
    signerDeviceId: link.signerDeviceId,
    signerPubkey: link.signerPubkey,
    timestamp,
  }))
  user.head = { seq, hash: link.entryHash }
}

/** `user`'s second device, added to their sigchain: a client of its own, for the same user. */
async function addDevice(user: Client): Promise<Client> {
  const signingSeed = randomBytes(32)
  const encryptionSeed = randomBytes(32)
  const kemSeed = randomBytes(32)
  const devicePubkey = bytesToHex(ed25519.getPublicKey(signingSeed))
  const kem = bytesToHex(ml_kem768_x25519.keygen(kemSeed).publicKey)
  await appendUserLink(user, 'device_add', {
    type: 'device_add', deviceId: `${user.name}-dev2`, devicePubkey, deviceEncryptionPubkey: bytesToHex(x25519.getPublicKey(encryptionSeed)),
    encryptionPubkey: kem, format: DEVICE_KEM_FORMAT, pop: signDevicePopMock(signingSeed, user.pubkey, kem, DEVICE_KEM_FORMAT),
  })
  return new Client(`${user.name}-dev2`, signingSeed, encryptionSeed, kemSeed, user.pubkey, user.head)
}

const rolePerms = (id: string) => expandPermissions(DEFAULT_ROLES.find(r => r.id === id)!.permissions, CATALOG_VERSION)
const bundle = (name: string, permissions: string[]) => {
  const sorted = [...new Set(permissions)].sort()
  return { type: 'policy' as const, kind: 'bundle', bundle: name, permissions: sorted, permsHash: bundlePermsHashMock(sorted) }
}

async function appendSigned(hubId: string, signer: Client, body: HubChainLink['body']): Promise<void> {
  const head = await chain.head(db, hubId)
  await chain.append(hubId, signHubLinkMock({
    hub: hubId, seq: head!.seq + 1, prevHash: head!.hash, signerUser: signer.pubkey, signerUserHead: signer.head, body,
  }, signer.seedHex))
}

/** `rotateGroup` in `signer`'s keyring, appended with its grants as the app appends it (#3247); the keyring keeps the fresh secret. */
async function rotate(hubId: string, signer: Client, target: GroupRef, reason: string): Promise<void> {
  signer.call('loadHub', { chain: await keys.chainInput(db, hubId) })
  const { link, grants } = signer.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: signer.head, target, reason })
  await chain.append(hubId, link, { grants })
}

/** The admin app's removal job: rotate every group someone who left could still hold, then grant. */
async function rotateAfterRemoval(hubId: string, admin: Client): Promise<void> {
  admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
  const { pending } = admin.call<{ pending: { group: string; kind: string }[] }>('rotationPending', { hub: hubId })
  for (const p of pending.filter(p => p.kind !== 'user')) await rotate(hubId, admin, { group: p.group }, 'removal')
  await grantPending(hubId, admin)
}

/** The pending-grant job of `granter`'s app: grant every epoch it holds to every member device that lacks it. */
async function grantPending(hubId: string, granter: Client): Promise<void> {
  granter.call('loadHub', { chain: await keys.chainInput(db, hubId) })
  const { grants } = granter.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
  if (grants.length > 0) await keys.putGrants(hubId, granter.pubkey, grants)
}

/**
 * Each scenario builds its own hub through 11 signed chain appends (each
 * verified by the server) and drives up to five real crate keyrings through a
 * thread's whole life: about 1.7 s of fixture and 1–2 s of scenario on an idle
 * host. That is more work than bun's generic 5 s default is sized for, so the
 * budget is declared, as the repo's other multi-step integration tests do.
 */
const SCENARIO_MS = 20_000

const SMS = respondersGroup('sms')
const ADMINS: GroupRef = { kind: 'purpose', subject: 'admin' }

const makePeople = () => Promise.all(['admin', 'vol1', 'vol2', 'observer'].map(makeClient))

/**
 * A hub founded by `admin`, `vol1` and `vol2` volunteers (responders on SMS),
 * `observer` a member who holds no claim permission. With `groups`, the
 * admin's app has created `admin`, `members` and the SMS responders group, and
 * `vol1`'s app its own user group; every epoch is granted. Pass `people` to
 * found a further hub with the same accounts.
 */
async function hub(groups: boolean, people?: Client[]) {
  const [admin, vol1, vol2, observer] = people ?? await makePeople()
  const hubId = crypto.randomUUID()
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id: hubId, name: `threads ${hubId}`, slug: `threads-${hubId}`, status: 'active', timezone: 'UTC', createdBy: admin.pubkey, createdAt: now, updatedAt: now },
    { pubkey: admin.pubkey, genesis: newHubGenesisMock(hubId, admin.seedHex, admin.head, ['role-hub-admin']) },
  )
  createdHubs.push(hubId)
  await appendSigned(hubId, admin, bundle('role-hub-admin', rolePerms('role-hub-admin')))
  await appendSigned(hubId, admin, bundle('role-volunteer', rolePerms('role-volunteer')))
  await appendSigned(hubId, admin, bundle('observer', ['conversations:read-all']))
  for (const v of [vol1, vol2]) await appendSigned(hubId, admin, { type: 'role_grant', user: v.pubkey, bundle: 'role-volunteer' })
  await appendSigned(hubId, admin, { type: 'role_grant', user: observer.pubkey, bundle: 'observer' })
  if (groups) {
    for (const target of [ADMINS, { kind: 'purpose' as const, subject: 'members' }, SMS]) await rotate(hubId, admin, target, 'create')
    await rotate(hubId, vol1, { kind: 'user', subject: vol1.pubkey }, 'create')
    await grantPending(hubId, admin)
    await grantPending(hubId, vol1)
    for (const c of [admin, vol1, vol2, observer]) await c.sync(hubId)
  }
  return { hubId, admin, vol1, vol2, observer }
}

const sender = () => `+1555${Math.floor(1000000 + Math.random() * 8999999)}`

async function receive(hubId: string, from: string, body: string, channelType: 'sms' | 'telegram' = 'sms') {
  return service.handleIncoming(
    { channelType, externalId: `ext-${crypto.randomUUID()}`, senderIdentifier: from, body, timestamp: new Date().toISOString() },
    messagingContactHash(from, hubId, 'f'.repeat(64)),
    hubId,
  )
}

/** The commitment of a stored message's blob, as the server serves it with a re-wrap item (#3674). */
async function commitOfMessage(messageId: string): Promise<string> {
  const [row] = await db.select({ blob: messages.encryptedContent }).from(messages).where(eq(messages.id, messageId))
  return sealedBlobCommit(row!.blob)
}

async function headersOf(conversationId: string, messageId: string): Promise<SealedHeader[]> {
  const { messages } = await service.listMessages(conversationId)
  return messages.find(m => m.id === messageId)!.headers as SealedHeader[]
}

/** `claimant` claims the thread and mints its generation 2, to their own user group and admins. */
async function claimAndMint(hubId: string, conversationId: string, claimant: Client): Promise<void> {
  await service.claim(conversationId, claimant.pubkey)
  await claimant.sync(hubId)
  await claimant.adoptThread(hubId, conversationId)
  await service.putThreadGeneration(conversationId, claimant.pubkey, claimant.call<ThreadGeneration>('mintThread', {
    hub: hubId, thread: conversationId, gen: 2, readers: [{ kind: 'user', subject: claimant.pubkey }, ADMINS],
  }))
}

/** Until `settled`, or some statement of this database is waiting on a lock. */
async function untilBlockedOr(settled: () => boolean): Promise<void> {
  for (;;) {
    const waiting = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`)
    if (settled() || waiting[0]!.n > 0) return
  }
}

/** A value a scenario has just arranged to exist: its absence is the scenario's failure, named, not a `!`. */
function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is missing`)
  return value
}

async function generationOf(conv: string, gen: number) {
  return defined((await keys.generations(conv)).find(g => g.record.gen === gen), `generation ${gen} of ${conv}`)
}

async function groupId(hubId: string, ref: GroupRef): Promise<{ group: string; epoch: number }> {
  const g = (await keys.currentEpochs(hubId)).groups.find(x => 'kind' in ref && x.kind === ref.kind && x.subject === ref.subject)!
  return { group: g.group, epoch: g.epoch }
}

describe('an inbound message (#1034, wire §2.7 rule 1)', () => {
  it('is REFUSED, and nothing is stored, when the hub has no group to seal it to', async () => {
    const { hubId } = await hub(false)
    await expect(receive(hubId, sender(), 'I need help tonight')).rejects.toBeInstanceOf(InboundUnreadableError)
    expect(await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.hubId, hubId))).toEqual([])
  }, SCENARIO_MS)

  it('opens a thread born with generation 1, sealed to the responders and admins, who read it before any claim', async () => {
    const { hubId, admin, vol1, vol2, observer } = await hub(true)
    const r = await receive(hubId, sender(), 'I need help tonight')
    expect(r.isNew).toBe(true)

    const [g1] = await keys.generations(r.conversationId)
    expect(g1!.record.gen).toBe(1)
    expect(g1!.record.signer).toBeNull()
    const sms = await groupId(hubId, SMS)
    const admins = await groupId(hubId, ADMINS)
    expect(g1!.sealed.headers.map(h => h.rid).sort()).toEqual([sms.group, admins.group].sort())

    const [header] = await headersOf(r.conversationId, r.messageId)
    expect(header).toMatchObject({ hk: 2, epoch: 1, tier: 6 })

    expect(await admin.read(hubId, r.conversationId, r.messageId)).toBe('I need help tonight')
    expect(await vol1.read(hubId, r.conversationId, r.messageId)).toBe('I need help tonight')
    // Every responder reads it, claimed or not (operator decision on #2961).
    expect(await vol2.read(hubId, r.conversationId, r.messageId)).toBe('I need help tonight')
    // A member who is no responder opens nothing.
    expect(await observer.read(hubId, r.conversationId, r.messageId)).toBe('refused:no_held_epoch')
  }, SCENARIO_MS)

  it('on a channel with no claim permission (telegram) is stored for the admins alone, never refused for want of responders', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const r = await receive(hubId, sender(), 'I need help tonight', 'telegram')

    const [g1] = await keys.generations(r.conversationId)
    expect(g1!.sealed.headers.map(h => h.rid)).toEqual([(await groupId(hubId, ADMINS)).group])
    expect(await admin.read(hubId, r.conversationId, r.messageId)).toBe('I need help tonight')
    expect(await vol1.read(hubId, r.conversationId, r.messageId)).toBe('refused:no_held_epoch')
  }, SCENARIO_MS)
})

describe('the thread key follows the conversation\'s readers (wire §2.7 rules 2–4)', () => {
  it('first open mints generation 2; a claim moves the readers; the claimant mints the next; clients seal to the fresh one only', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const first = await receive(hubId, contact, 'first')
    const conv = first.conversationId
    const waitingReaders = [SMS, ADMINS]

    // Rule 3: vol2 opens it first and mints generation 2 to the same readers.
    await vol2.sync(hubId)
    await vol2.adoptThread(hubId, conv)
    const g2 = vol2.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers: waitingReaders })
    await service.putThreadGeneration(conv, vol2.pubkey, g2)
    // A generation to any other reader set is refused by name. The crate will
    // not even mint one no reader would adopt (members is no thread reader);
    // one of an allowed shape that is not this thread's rule — admins alone,
    // on a waiting SMS thread — is minted, signed, and refused by the server,
    // which compares the SIGNED reader set with the rule (#4035).
    expect(() => vol1.call('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [{ kind: 'purpose', subject: 'members' }, ADMINS] })).toThrow(/^thread_unauthorised_signer:/)
    await admin.sync(hubId)
    const narrower = admin.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [ADMINS] })
    expect(((await service.putThreadGeneration(conv, admin.pubkey, narrower).catch(e => e)) as V2RejectedError).reason).toBe('thread_readers_mismatch')
    expect((await keys.generations(conv)).map(g => g.record.gen)).toEqual([1, 2])

    // Inbound now seals to generation 2, which every responder adopts.
    const second = await receive(hubId, contact, 'second')
    expect((await headersOf(conv, second.messageId))[0]).toMatchObject({ hk: 2, epoch: 2 })
    expect(await vol1.read(hubId, conv, second.messageId)).toBe('second')

    // A claim by someone whose app has not created their user group is refused, naming why.
    expect(await service.claim(conv, vol2.pubkey).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_has_no_user_group' })
    await service.claim(conv, vol1.pubkey)

    // Until a client mints for the new readers, the server seals straight to
    // them: the other responder's generations open nothing after the claim.
    const third = await receive(hubId, contact, 'after the claim')
    const userGroup = await groupId(hubId, { kind: 'user', subject: vol1.pubkey })
    const admins = await groupId(hubId, ADMINS)
    expect((await headersOf(conv, third.messageId)).map(h => [h.hk, h.rid]).sort()).toEqual([[1, admins.group], [1, userGroup.group]].sort())
    expect(await vol1.read(hubId, conv, third.messageId)).toBe('after the claim')
    expect(await admin.read(hubId, conv, third.messageId)).toBe('after the claim')
    expect(await vol2.read(hubId, conv, third.messageId)).toBe('refused:no_held_epoch')
    // The responders still read what was written before the claim.
    expect(await vol2.read(hubId, conv, second.messageId)).toBe('second')

    // A client may not seal to the now-stale generation 2.
    const staleId = crypto.randomUUID()
    const stale = vol2.call<SealedTier>('sealTier', {
      doc: messageDocRef(hubId, conv, staleId), tier: 'message', plaintextHex: Buffer.from('stale').toString('hex'), threads: [g2.record],
    })
    const refused = await service.addMessage({ id: staleId, conversationId: conv, direction: 'outbound', authorPubkey: vol2.pubkey, content: { format: CRYPTO_FORMAT_V2, sealed: stale } }).catch(e => e)
    expect((refused as V2RejectedError).reason).toBe('thread_stale')

    // The claimant mints generation 3 to their user group and admins, and seals to it.
    await vol1.sync(hubId)
    const g3 = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [{ kind: 'user', subject: vol1.pubkey }, ADMINS] })
    await service.putThreadGeneration(conv, vol1.pubkey, g3)
    const replyId = crypto.randomUUID()
    const reply = vol1.call<SealedTier>('sealTier', {
      doc: messageDocRef(hubId, conv, replyId), tier: 'message', plaintextHex: Buffer.from('we are here').toString('hex'), threads: [g3.record],
    })
    await service.addMessage({ id: replyId, conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, sealed: reply } })
    expect(await admin.read(hubId, conv, replyId)).toBe('we are here')
    expect(await vol2.adoptThread(hubId, conv)).toEqual([1, 2])
    expect(await vol2.read(hubId, conv, replyId)).toBe('refused:no_held_epoch')
    // vol2 cannot adopt generation 3 at all.
    expect(await vol2.adoptThread(hubId, conv)).toEqual([1, 2])

    // Inbound goes to the fresh generation 3 again.
    const fourth = await receive(hubId, contact, 'thank you')
    expect((await headersOf(conv, fourth.messageId))[0]).toMatchObject({ hk: 2, epoch: 3 })
    expect(await vol1.read(hubId, conv, fourth.messageId)).toBe('thank you')
    expect(await vol2.read(hubId, conv, fourth.messageId)).toBe('refused:no_held_epoch')
  }, SCENARIO_MS)

  it('read-all alone does not let a non-admin, non-responder mint or upload a thread key', async () => {
    const { hubId, admin, observer } = await hub(true)
    const { conversationId: conv } = await receive(hubId, sender(), 'hello')
    const readers = [SMS, ADMINS]
    // Mint while temporarily a responder, then leave only the read-all role.
    // The signed record remains valid history, but its signer is no reader now.
    await appendSigned(hubId, admin, { type: 'role_grant', user: observer.pubkey, bundle: 'role-volunteer' })
    await observer.sync(hubId)
    const generation = observer.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers })
    await appendSigned(hubId, admin, { type: 'role_revoke', user: observer.pubkey, bundle: 'role-volunteer' })
    await observer.sync(hubId)
    expect(() => observer.call('mintThread', { hub: hubId, thread: conv, gen: 3, readers })).toThrow(/^thread_mint_not_reader:/)
    expect(((await service.putThreadGeneration(conv, observer.pubkey, generation).catch(e => e)) as V2RejectedError).reason).toBe('thread_mint_not_reader')
    expect((await keys.generations(conv)).map(g => g.record.gen)).toEqual([1])
  }, SCENARIO_MS)

  it('threadHolders names exactly the candidates a claim accepts, so auto-assignment never picks a refused one', async () => {
    const { hubId, vol1, vol2 } = await hub(true)
    const outsider = (await makeClient('outsider')).pubkey
    expect(await service.threadHolders(hubId, 'sms', [vol2.pubkey, outsider, vol1.pubkey])).toEqual([vol1.pubkey])
    // The claim path agrees on each of them.
    const r = await receive(hubId, sender(), 'hello')
    expect(await service.claim(r.conversationId, vol2.pubkey).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_has_no_user_group' })
    expect(await service.claim(r.conversationId, outsider).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_not_member' })
    expect((await service.claim(r.conversationId, vol1.pubkey)).assignedTo).toBe(vol1.pubkey)
  }, SCENARIO_MS)

  it('a thread on a channel with no responders group (telegram) is held by an admin or by nobody', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    await rotate(hubId, admin, { kind: 'user', subject: admin.pubkey }, 'create')
    await grantPending(hubId, admin)
    const r = await receive(hubId, sender(), 'I need help tonight', 'telegram')
    // vol1 can hold an SMS thread, and could not open this one's first message.
    expect(await vol1.read(hubId, r.conversationId, r.messageId)).toBe('refused:no_held_epoch')
    expect(await service.threadHolders(hubId, 'sms', [vol1.pubkey, admin.pubkey])).toEqual([vol1.pubkey, admin.pubkey])
    expect(await service.threadHolders(hubId, 'telegram', [vol1.pubkey, admin.pubkey])).toEqual([admin.pubkey])

    // Every way to be assigned one refuses vol1: a claim, a transfer, and a thread created assigned.
    const refused = { status: 409, code: 'assignee_cannot_read_channel' }
    expect(await service.claim(r.conversationId, vol1.pubkey).catch(e => e)).toMatchObject(refused)
    expect(await service.update(r.conversationId, { assignedTo: vol1.pubkey }).catch(e => e)).toMatchObject(refused)
    expect(await service.create({ hubId, channelType: 'telegram', assignedTo: vol1.pubkey }).catch(e => e)).toMatchObject(refused)
    expect((await service.getById(r.conversationId)).assignedTo).toBeNull()

    expect((await service.claim(r.conversationId, admin.pubkey)).assignedTo).toBe(admin.pubkey)
    expect(await admin.read(hubId, r.conversationId, r.messageId)).toBe('I need help tonight')
  }, SCENARIO_MS)

  it('a transfer to someone with no user group is refused before anything changes', async () => {
    const { hubId, vol2 } = await hub(true)
    const r = await receive(hubId, sender(), 'hello')
    expect(await service.update(r.conversationId, { assignedTo: vol2.pubkey }).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_has_no_user_group' })
    expect((await service.getById(r.conversationId)).assignedTo).toBeNull()
  }, SCENARIO_MS)
})

describe('the removal gate, server half (#2974 stage 2)', () => {
  it('a removed responder opens nothing written after the responders group rotates, in a waiting thread or a new one', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const before = await receive(hubId, contact, 'before the removal')
    expect(await vol2.read(hubId, before.conversationId, before.messageId)).toBe('before the removal')

    // vol2 leaves the hub; the admin's app rotates the groups vol2 could read and grants the new epochs.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const { pending } = admin.call<{ pending: { group: string }[] }>('rotationPending', { hub: hubId })
    expect(pending.length).toBeGreaterThan(0)
    for (const p of pending) await rotate(hubId, admin, { group: p.group }, 'removal')
    await grantPending(hubId, admin)
    // Every device follows the chain event: the removed one keeps what it held.
    for (const c of [admin, vol1, vol2]) await c.sync(hubId)

    // The waiting thread's generation 1 is sealed to the old responders epoch:
    // stale, so the server seals straight to the current epochs.
    const after = await receive(hubId, contact, 'after the removal')
    expect((await headersOf(before.conversationId, after.messageId)).every(h => h.hk === 1)).toBe(true)
    expect(await vol2.read(hubId, before.conversationId, after.messageId)).toBe('refused:no_held_epoch')
    expect(await vol1.read(hubId, before.conversationId, after.messageId)).toBe('after the removal')

    // A client brings the waiting thread current. A generation that also
    // carries a header to the responders' OLD epoch — which vol2 still holds —
    // is refused by name: exactly one header per reader, at its current epoch.
    await vol1.sync(hubId)
    const [g1] = await keys.generations(before.conversationId)
    const honest = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: before.conversationId, gen: 2, readers: [SMS, ADMINS] })
    const oldSms = g1!.sealed.headers.find(h => h.rid === (honest.sealed.headers.find(x => x.epoch > 1)?.rid))!
    const smuggled = { ...honest, sealed: { ...honest.sealed, headers: [...honest.sealed.headers, oldSms] } }
    expect(((await service.putThreadGeneration(before.conversationId, vol1.pubkey, smuggled).catch(e => e)) as V2RejectedError).reason).toBe('stale_epoch')
    await service.putThreadGeneration(before.conversationId, vol1.pubkey, honest)
    const later = await receive(hubId, contact, 'on the new generation')
    expect((await headersOf(before.conversationId, later.messageId))[0]).toMatchObject({ hk: 2, epoch: 2 })
    expect(await vol2.read(hubId, before.conversationId, later.messageId)).toBe('refused:no_held_epoch')
    expect(await vol1.read(hubId, before.conversationId, later.messageId)).toBe('on the new generation')

    // A new thread's generation 1 is sealed to the new epoch.
    const fresh = await receive(hubId, sender(), 'a new texter')
    expect(await vol2.read(hubId, fresh.conversationId, fresh.messageId)).toBe('refused:no_held_epoch')
    expect(await vol1.read(hubId, fresh.conversationId, fresh.messageId)).toBe('a new texter')
    expect(await admin.read(hubId, fresh.conversationId, fresh.messageId)).toBe('a new texter')
    // What vol2 could read before stays readable to them: removal is forward-only.
    expect(await vol2.read(hubId, before.conversationId, before.messageId)).toBe('before the removal')
  }, SCENARIO_MS)
})

describe('a pending rotation stalls only what exists in the app alone (#3247, operator ruling)', () => {
  // Between a removal and its rotation a reader group's current epoch is the
  // one the removed member holds. Content a carrier already transmits in clear
  // — the caller's inbound message, and the reply a volunteer sends them — is
  // sealed to it regardless: refusing it buys no confidentiality and costs the
  // caller their reply. Content that exists only in the app is refused.
  it('a reply on a carrier channel goes out while its group is pending, and stays readable after the rotation', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const first = await receive(hubId, contact, 'hello')
    const conv = first.conversationId
    await vol1.sync(hubId)
    await vol1.adoptThread(hubId, conv)
    const g2 = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers: [SMS, ADMINS] })
    await service.putThreadGeneration(conv, vol1.pubkey, g2)
    const reply = (text: string, record = g2.record) => {
      const id = crypto.randomUUID()
      const sealed = vol1.call<SealedTier>('sealTier', {
        doc: messageDocRef(hubId, conv, id), tier: 'message', plaintextHex: Buffer.from(text).toString('hex'), threads: [record],
      })
      return service.addMessage({ id, conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, sealed } })
    }
    await reply('before the removal')

    // vol2 is removed; nobody has rotated the responders group yet.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    const sms = await groupId(hubId, SMS)
    expect((await keys.chainView(hubId)).pendingRotation.has(sms.group)).toBe(true)

    // A client seal to the thread's fresh generation — from a device that has
    // not yet seen the removal — is accepted and stored by the server.
    const clientSealed = await reply('in the window')
    // A device that has seen it refuses to mint or seal for the pending group,
    // so the app sends only the plaintext the carrier transmits, and the
    // server seals it — also accepted.
    vol1.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    expect(() => vol1.call('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [SMS, ADMINS] })).toThrow(/^rotation_pending:/)
    expect(() => reply('sealed on a device that saw the removal')).toThrow(/^rotation_pending:/)
    const serverSealed = await service.addMessage({
      conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, plaintext: 'sealed by the server in the window' },
    })
    // The caller's message is accepted too, as it always was.
    const inbound = await receive(hubId, contact, 'are you there?')
    for (const id of [clientSealed.id, serverSealed.id, inbound.messageId]) {
      expect((await headersOf(conv, id))[0]).toMatchObject({ hk: 2, epoch: 2 })
    }

    // The admin's app rotates and grants. What went out in the window stays
    // readable to the hub's readers — including a responder who joins after
    // the rotation, whose grants carry the epochs the history was sealed to.
    await rotateAfterRemoval(hubId, admin)
    expect((await keys.chainView(hubId)).pendingRotation.has(sms.group)).toBe(false)
    expect((await groupId(hubId, SMS)).epoch).toBe(sms.epoch + 1)
    const vol3 = await makeClient('vol3')
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol3.pubkey, bundle: 'role-volunteer' })
    await grantPending(hubId, admin)
    for (const c of [admin, vol1, vol2, vol3]) await c.sync(hubId)
    for (const reader of [vol1, admin, vol3]) {
      expect(await reader.read(hubId, conv, clientSealed.id)).toBe('in the window')
      expect(await reader.read(hubId, conv, serverSealed.id)).toBe('sealed by the server in the window')
      expect(await reader.read(hubId, conv, inbound.messageId)).toBe('are you there?')
    }

    // After the rotation the old generation is stale, and nothing new opens
    // for the removed member.
    expect(() => reply('stale')).toThrow(/^thread_stale:/)
    const g3 = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [SMS, ADMINS] })
    await service.putThreadGeneration(conv, vol1.pubkey, g3)
    const after = await reply('after the rotation', g3.record)
    expect(await vol2.read(hubId, conv, after.id)).toBe('refused:no_held_epoch')
    expect(await vol3.read(hubId, conv, after.id)).toBe('after the rotation')
    expect(await admin.read(hubId, conv, after.id)).toBe('after the rotation')
  }, SCENARIO_MS)

  it('a reply on a thread no carrier transmits (web) is still refused rotation_pending', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const WEB = respondersGroup('web')
    await rotate(hubId, admin, WEB, 'create')
    await grantPending(hubId, admin)
    for (const c of [admin, vol1, vol2]) await c.sync(hubId)
    const conv = (await service.create({ hubId, channelType: 'web', status: 'waiting' })).id
    await vol1.adoptThread(hubId, conv)
    const g2 = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers: [WEB, ADMINS] })
    await service.putThreadGeneration(conv, vol1.pubkey, g2)
    const reply = (text: string) => {
      const id = crypto.randomUUID()
      const sealed = vol1.call<SealedTier>('sealTier', {
        doc: messageDocRef(hubId, conv, id), tier: 'message', plaintextHex: Buffer.from(text).toString('hex'), threads: [g2.record],
      })
      return service.addMessage({ id, conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, sealed } })
    }
    await reply('before the removal')

    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    const web = await groupId(hubId, WEB)
    expect((await keys.chainView(hubId)).pendingRotation.has(web.group)).toBe(true)
    // Through the thread key, and through a copy the server seals: both refused.
    const refused = await reply('in the window').catch(e => e)
    expect(refused).toBeInstanceOf(V2RejectedError)
    expect((refused as V2RejectedError).reason).toBe('rotation_pending')
    const serverSealed = await service.addMessage({
      conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, plaintext: 'in the window' },
    }).catch(e => e)
    expect((serverSealed as V2RejectedError).reason).toBe('rotation_pending')
    // Nothing was stored.
    expect((await service.listMessages(conv)).total).toBe(1)
    // The pre-flight check the route runs refuses it the same way.
    const checked = await service.checkMessageContent(conv, crypto.randomUUID(), { format: CRYPTO_FORMAT_V2, plaintext: 'in the window' }).catch(e => e)
    expect((checked as V2RejectedError).reason).toBe('rotation_pending')

    // Once rotated, the next generation carries replies again.
    await rotateAfterRemoval(hubId, admin)
    await vol1.sync(hubId)
    const g3 = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [WEB, ADMINS] })
    await service.putThreadGeneration(conv, vol1.pubkey, g3)
    const id = crypto.randomUUID()
    const sealed = vol1.call<SealedTier>('sealTier', {
      doc: messageDocRef(hubId, conv, id), tier: 'message', plaintextHex: Buffer.from('after').toString('hex'), threads: [g3.record],
    })
    await service.addMessage({ id, conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, sealed } })
    await vol2.sync(hubId)
    expect(await vol2.read(hubId, conv, id)).toBe('refused:no_held_epoch')
    expect(await admin.read(hubId, conv, id)).toBe('after')
  }, SCENARIO_MS)
})

describe('a generation whose signer left takes nothing new, and inbound still lands (#3247)', () => {
  // The crate refuses to seal to a generation whose signing device is removed
  // or whose signer holds no hub permission (`thread_signer_revoked`). If the
  // server still called that generation fresh, every inbound caller message
  // to the thread would be refused. It is stale instead, on the server and in
  // the clients' freshness check: inbound is sealed to the reader groups, a
  // client seal to it is refused `thread_stale`, and a client mints the next.
  const signedThenLeft = async (leave: 'device' | 'role') => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const conv = (await receive(hubId, contact, 'hello')).conversationId
    // vol2's second device opens the thread first and signs generation 2.
    const dev2 = await addDevice(vol2)
    await grantPending(hubId, admin)
    await dev2.sync(hubId)
    await dev2.adoptThread(hubId, conv)
    const g2 = dev2.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers: [SMS, ADMINS] })
    await service.putThreadGeneration(conv, dev2.pubkey, g2)
    const before = await receive(hubId, contact, 'before they left')
    expect((await headersOf(conv, before.messageId))[0]).toMatchObject({ hk: 2, epoch: 2 })

    if (leave === 'device') {
      await appendUserLink(vol2, 'device_remove', { type: 'device_remove', deviceId: `${dev2.name}`, devicePubkey: bytesToHex(ed25519.getPublicKey(dev2.signingSeed)) })
    } else {
      await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    }

    // The caller's next message is accepted, stored and readable — sealed to
    // the reader groups, not to the generation whose signer left.
    const after = await receive(hubId, contact, 'are you still there?')
    const sms = await groupId(hubId, SMS)
    const admins = await groupId(hubId, ADMINS)
    expect((await headersOf(conv, after.messageId)).map(h => [h.hk, h.rid]).sort()).toEqual([[1, admins.group], [1, sms.group]].sort())
    await vol1.sync(hubId)
    await admin.sync(hubId)
    expect(await vol1.read(hubId, conv, after.messageId)).toBe('are you still there?')
    expect(await admin.read(hubId, conv, after.messageId)).toBe('are you still there?')
    // What was written before stays readable.
    expect(await vol1.read(hubId, conv, before.messageId)).toBe('before they left')

    // The client's freshness check reads the same crate rule the server does.
    expect(vol1.call<{ current: boolean }>('threadSignerCurrent', { hub: hubId, record: g2.record }).current).toBe(false)
    expect(await keys.currentGenerationIfFresh(await keys.chainView(hubId), conv, [SMS, ADMINS])).toBeNull()
    return { hubId, admin, vol1, conv, g2, contact }
  }

  it('the signing DEVICE is removed', async () => {
    const { hubId, admin, vol1, conv, contact } = await signedThenLeft('device')
    // The rotation the removal made due; then a responder mints the next
    // generation, and inbound goes to it again.
    await rotateAfterRemoval(hubId, admin)
    await vol1.sync(hubId)
    const g3 = vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [SMS, ADMINS] })
    await service.putThreadGeneration(conv, vol1.pubkey, g3)
    const next = await receive(hubId, contact, 'thank you')
    expect((await headersOf(conv, next.messageId))[0]).toMatchObject({ hk: 2, epoch: 3 })
    expect(await admin.read(hubId, conv, next.messageId)).toBe('thank you')
  }, SCENARIO_MS)

  it('the signer\'s ROLE is revoked', async () => {
    await signedThenLeft('role')
  }, SCENARIO_MS)
})

describe('while the admin group is memberless, a caller\'s message on an existing thread is still sealed (#3725, #3247 ruling)', () => {
  // The state the append guards cannot keep a hub out of: every admin stopped
  // being able to act outside the chain (here, deactivated), so a role manager
  // may revoke the last admin role, and their removal rotation makes the
  // `admin` group's next epoch with no member.
  it('stores it, sealed to the responders, who read it; a new sender is still refused', async () => {
    const { hubId, admin, vol1, observer: manager } = await hub(true)
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'before')

    await db.update(users).set({ active: false }).where(eq(users.pubkey, admin.pubkey))
    await appendSigned(hubId, manager, { type: 'role_revoke', user: admin.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const { pending } = manager.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId })
    const admins = await groupId(hubId, ADMINS)
    expect(pending.map(p => p.group)).toContain(admins.group)
    for (const p of pending.filter(p => p.kind !== 'user')) await rotate(hubId, manager, { group: p.group }, p.reason)
    const view = await keys.chainView(hubId)
    expect(view.memberless.has(admins.group)).toBe(true)
    await vol1.sync(hubId)

    // The control the crate keeps: no other seal is made in such a hub.
    expect(((await keys.sealFor(hubId, messageDocRef(hubId, conv, crypto.randomUUID()), 'message', new TextEncoder().encode('x'), { groups: [SMS] }).catch(e => e)) as V2RejectedError).reason)
      .toBe('epoch_memberless')

    const inbound = await receive(hubId, contact, 'while admin is memberless')
    expect(inbound.conversationId).toBe(conv)
    const sms = await groupId(hubId, SMS)
    expect((await headersOf(conv, inbound.messageId)).map(h => [h.hk, h.rid])).toEqual([[1, sms.group]])
    expect(await vol1.read(hubId, conv, inbound.messageId)).toBe('while admin is memberless')

    // A first message from a new sender needs a thread born with `admin` among
    // its readers, so it is still refused, and nothing is written.
    const refused = await receive(hubId, sender(), 'new sender').catch(e => e)
    expect(refused).toBeInstanceOf(InboundUnreadableError)
    expect((refused as InboundUnreadableError).reason).toBe('epoch_memberless')
  }, SCENARIO_MS)
})

describe('device grant revocation (#3247 review)', () => {
  const rkeyIdOf = (c: Client) => (JSON.parse(v2ServerCallJson(JSON.stringify({
    op: 'rkeyId', format: DEVICE_KEM_FORMAT, rkey: bytesToHex(ml_kem768_x25519.keygen(c.kemSeed).publicKey),
  }))) as { rkeyId: string }).rkeyId

  it('revoking one of two devices rotates every epoch it held, under reason device; it opens nothing written afterwards, the surviving device opens everything (#3605)', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const dev2 = await addDevice(vol1)
    await grantPending(hubId, admin)
    await grantPending(hubId, vol1)
    await dev2.sync(hubId)
    const contact = sender()
    const { conversationId: conv, messageId: before } = await receive(hubId, contact, 'before the revocation')
    expect(await dev2.read(hubId, conv, before)).toBe('before the revocation')
    const [revoked, surviving] = [rkeyIdOf(dev2), rkeyIdOf(vol1)]
    const heldEpochs = async (rkeyId: string) => (await db.select({ group: groupGrants.groupId, epoch: groupGrants.epoch }).from(groupGrants)
      .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.rkeyId, rkeyId))))
    const held = await heldEpochs(revoked)
    // The members group, the SMS responders and vol1's own user group.
    expect(new Set(held.map(h => h.group)).size).toBe(3)

    const devicePubkey = bytesToHex(ed25519.getPublicKey(dev2.signingSeed))
    await appendUserLink(vol1, 'device_remove', { type: 'device_remove', deviceId: dev2.name, devicePubkey })
    await db.transaction(tx => deleteRevokedDeviceGrantsInTx(tx, vol1.pubkey, devicePubkey, [hubId]))

    // The departure enters hub state only through a hub link pinning the
    // post-removal user head (#4024): the surviving device's own user-group
    // rotation, which alone may sign reason `device`. Until it is signed, no
    // admin device sees a purpose group pending.
    admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    expect(admin.call<{ pending: unknown[] }>('rotationPending', { hub: hubId }).pending).toEqual([])
    vol1.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const own = vol1.call<{ pending: { group: string; kind: string; reason: string; device: boolean }[] }>('rotationPending', { hub: hubId }).pending
    expect(own.filter(p => p.kind === 'user')).toEqual([expect.objectContaining({ reason: 'device', device: true })])
    await rotate(hubId, vol1, { kind: 'user', subject: vol1.pubkey }, 'device')

    // Now every purpose group the device held is pending, under reason `device`.
    admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const pending = admin.call<{ pending: { group: string; kind: string; reason: string; device: boolean }[] }>('rotationPending', { hub: hubId }).pending
    expect(pending.length).toBeGreaterThan(0)
    expect(pending.every(p => p.kind !== 'user' && p.reason === 'device' && p.device)).toBe(true)
    for (const p of pending) await rotate(hubId, admin, { group: p.group }, p.reason)
    await grantPending(hubId, admin)
    await grantPending(hubId, vol1)
    admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    expect(admin.call<{ pending: unknown[] }>('rotationPending', { hub: hubId }).pending).toEqual([])

    // Every epoch the revoked device held has rotated, and each new epoch has
    // an active holder: the surviving device holds a grant to it, and the
    // revoked device holds none.
    const current = (await keys.currentEpochs(hubId)).groups
    const survivorHolds = await heldEpochs(surviving)
    for (const { group, epoch } of held) {
      const now = current.find(g => g.group === group)!
      expect(now.epoch).toBeGreaterThan(epoch)
      expect(survivorHolds).toContainEqual({ group, epoch: now.epoch })
    }
    expect(await heldEpochs(revoked)).toEqual([])

    // What is written afterwards opens on the surviving device and never on the revoked one.
    const { messageId: after } = await receive(hubId, contact, 'after the revocation')
    await dev2.sync(hubId)
    await vol1.sync(hubId)
    expect(await dev2.read(hubId, conv, after)).toBe('refused:no_held_epoch')
    expect(await vol1.read(hubId, conv, after)).toBe('after the revocation')
    expect(await vol1.read(hubId, conv, before)).toBe('before the revocation')
  }, SCENARIO_MS)

  it('deletes only grants addressed to the removed device, after verifying its user chain', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const dev2 = await addDevice(vol1)
    await grantPending(hubId, admin)
    await grantPending(hubId, vol1)
    const before = await db.select({ rkeyId: groupGrants.rkeyId }).from(groupGrants)
      .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, vol1.pubkey)))
    const devicePubkey = bytesToHex(ed25519.getPublicKey(dev2.signingSeed))
    const kem = bytesToHex(ml_kem768_x25519.keygen(dev2.kemSeed).publicKey)
    const { rkeyId } = JSON.parse(v2ServerCallJson(JSON.stringify({ op: 'rkeyId', format: DEVICE_KEM_FORMAT, rkey: kem }))) as { rkeyId: string }
    expect(before.some(row => row.rkeyId === rkeyId)).toBe(true)
    await appendUserLink(vol1, 'device_remove', { type: 'device_remove', deviceId: dev2.name, devicePubkey })
    await db.transaction(tx => deleteRevokedDeviceGrantsInTx(tx, vol1.pubkey, devicePubkey, [hubId]))
    const after = await db.select({ rkeyId: groupGrants.rkeyId }).from(groupGrants)
      .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, vol1.pubkey)))
    expect(after.some(row => row.rkeyId === rkeyId)).toBe(false)
    expect(after.length).toBeGreaterThan(0)
    expect(after.length).toBeLessThan(before.length)
  }, SCENARIO_MS)

  it('a signed revoke deletes them in its own transaction, whatever hex case the device registered its key in', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const dev2 = await addDevice(vol1)
    await grantPending(hubId, admin)
    await grantPending(hubId, vol1)
    const kem = bytesToHex(ml_kem768_x25519.keygen(dev2.kemSeed).publicKey)
    const { rkeyId } = JSON.parse(v2ServerCallJson(JSON.stringify({ op: 'rkeyId', format: DEVICE_KEM_FORMAT, rkey: kem }))) as { rkeyId: string }
    const owned = async () => (await db.select({ rkeyId: groupGrants.rkeyId }).from(groupGrants)
      .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, vol1.pubkey)))).map(row => row.rkeyId)
    expect(await owned()).toContain(rkeyId)

    const deviceId = crypto.randomUUID()
    const devicePubkey = bytesToHex(ed25519.getPublicKey(dev2.signingSeed)).toUpperCase()
    await db.insert(devices).values({ id: deviceId, pubkey: vol1.pubkey, platform: 'ios', ed25519Pubkey: devicePubkey })
    // The link revokeDevice assembles: no `type`, no signer metadata, no timestamp.
    const seqNo = vol1.head.seq + 1
    const hash = computeEntryHash(seqNo, vol1.head.hash, '', '', '', { deviceId, devicePubkey, platform: 'ios' })
    await new IdentityService(db).revokeDevice(vol1.pubkey, deviceId, {
      signature: bytesToHex(ed25519.sign(hexToBytes(hash), vol1.signingSeed)), sigchainHash: hash, sigchainSeqNo: seqNo, sigchainPrevHash: vol1.head.hash,
    })
    expect(await owned()).not.toContain(rkeyId)
    expect((await owned()).length).toBeGreaterThan(0)
  }, SCENARIO_MS)

  it('deletes the grants of a removed device that joined the chain through recovery', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    await grantPending(hubId, admin)
    const [held] = await db.select().from(groupGrants).where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, vol1.pubkey)))
    const devicePubkey = bytesToHex(ed25519.getPublicKey(randomBytes(32)))
    const kem = bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey)
    const { rkeyId } = JSON.parse(v2ServerCallJson(JSON.stringify({ op: 'rkeyId', format: DEVICE_KEM_FORMAT, rkey: kem }))) as { rkeyId: string }
    await db.insert(groupGrants).values({ ...held, rkeyId })
    const store = async (linkType: string, payload: Record<string, unknown>) => {
      const seqNo = vol1.head.seq + 1
      const hash = bytesToHex(randomBytes(32))
      await db.insert(sigchainLinks).values({ id: crypto.randomUUID(), userPubkey: vol1.pubkey, seqNo, linkType, payload, signature: '00'.repeat(64), prevHash: vol1.head.hash, hash })
      vol1.head = { seq: seqNo, hash }
    }
    const owned = async () => (await db.select({ rkeyId: groupGrants.rkeyId }).from(groupGrants)
      .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, vol1.pubkey)))).map(row => row.rkeyId)

    // The payload fields the crate's `recovery_device_add` arm reads (sigchain.rs).
    await store('recovery-device-add', { type: 'recovery_device_add', devicePubkey, encryptionPubkey: kem, format: DEVICE_KEM_FORMAT })
    await db.transaction(tx => deleteRevokedDeviceGrantsInTx(tx, vol1.pubkey, devicePubkey, [hubId]))
    expect(await owned()).toContain(rkeyId)

    await store('device_remove', { type: 'device_remove', deviceId: 'recovered', devicePubkey })
    await db.transaction(tx => deleteRevokedDeviceGrantsInTx(tx, vol1.pubkey, devicePubkey, [hubId]))
    expect(await owned()).not.toContain(rkeyId)
    expect(await owned()).toContain(held.rkeyId)
  }, SCENARIO_MS)
})

describe('removal of a responder releases their threads (#2961 Model 3)', () => {
  it('a claimed thread returns to the queue and nothing new is sealed to their user group; their other hubs are untouched', async () => {
    const people = await makePeople()
    const { hubId, admin, vol1, vol2 } = await hub(true, people)
    const elsewhere = await hub(true, people)
    const theirs = await receive(elsewhere.hubId, sender(), 'another hub')
    await service.claim(theirs.conversationId, vol1.pubkey)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'before the removal')
    await claimAndMint(hubId, conv, vol1)
    const claimed = await receive(hubId, contact, 'while claimed')
    expect(await vol1.read(hubId, conv, claimed.messageId)).toBe('while claimed')
    const userGroup = await groupId(hubId, { kind: 'user', subject: vol1.pubkey })

    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-volunteer' })

    // With the removal itself, before any admin device acts.
    expect(await service.getById(conv)).toMatchObject({ assignedTo: null, status: 'waiting' })
    expect(await service.getById(theirs.conversationId)).toMatchObject({ assignedTo: vol1.pubkey, status: 'active' })
    const between = await receive(hubId, contact, 'before the admin device acts')
    const betweenHeaders = await headersOf(conv, between.messageId)
    expect(betweenHeaders.every(h => h.hk === 1)).toBe(true)
    expect(betweenHeaders.map(h => h.rid)).not.toContain(userGroup.group)

    await rotateAfterRemoval(hubId, admin)
    for (const c of [admin, vol1, vol2]) await c.sync(hubId)
    const after = await receive(hubId, contact, 'after the rotation')
    expect((await headersOf(conv, after.messageId)).map(h => h.rid)).not.toContain(userGroup.group)
    // vol1 keeps the thread key they minted and every epoch they adopted.
    expect(await vol1.open(hubId, conv, after.messageId)).toBe('refused:no_held_epoch')
    expect(await vol2.open(hubId, conv, after.messageId)).toBe('after the rotation')
    expect(await admin.open(hubId, conv, after.messageId)).toBe('after the rotation')
  }, SCENARIO_MS)

  it('a removed member cannot be assigned; added back, only once their app has made a new user-group epoch', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'hello')
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-volunteer' })
    expect(await service.claim(conv, vol1.pubkey).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_not_member' })
    expect(await service.update(conv, { assignedTo: vol1.pubkey }).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_not_member' })

    await rotateAfterRemoval(hubId, admin)
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol1.pubkey, bundle: 'role-volunteer' })
    await grantPending(hubId, admin)
    // Their user group's current epoch is the one from before they left, whose
    // grants the removal deleted.
    expect(await service.claim(conv, vol1.pubkey).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_has_no_user_group' })

    const userGroup = await groupId(hubId, { kind: 'user', subject: vol1.pubkey })
    await rotate(hubId, vol1, { group: userGroup.group }, 'removal')
    await grantPending(hubId, vol1)
    await service.claim(conv, vol1.pubkey)
    const reply = await receive(hubId, contact, 'welcome back')
    await vol1.sync(hubId)
    expect(await vol1.open(hubId, conv, reply.messageId)).toBe('welcome back')
  }, SCENARIO_MS)

  it.each(['claim', 'transfer'] as const)('a %s racing the removal waits for it and is refused', async (how) => {
    const { hubId, admin, vol1 } = await hub(true)
    const { conversationId } = await receive(hubId, sender(), 'hello')
    const head = (await chain.head(db, hubId))!
    const revoke = signHubLinkMock({
      hub: hubId, seq: head.seq + 1, prevHash: head.hash, signerUser: admin.pubkey, signerUserHead: admin.head,
      body: { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-volunteer' },
    }, admin.seedHex)
    // The removal has run, release and all, and not yet committed.
    const appended = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const removing = db.transaction(async (tx) => {
      await chain.appendInTx(tx, hubId, revoke)
      appended.resolve()
      await commit.promise
    })
    await Promise.race([appended.promise, removing])
    let settled = false
    const assigning = (how === 'claim'
      ? service.claim(conversationId, vol1.pubkey)
      : service.update(conversationId, { assignedTo: vol1.pubkey }))
      .catch((e: unknown) => e)
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled)
    commit.resolve()
    await removing
    expect(await assigning).toMatchObject({ status: 409, code: 'assignee_not_member' })
    expect((await service.getById(conversationId)).assignedTo).toBeNull()
  }, SCENARIO_MS)
})

describe('deactivation releases and refuses thread assignment (#3247 review)', () => {
  it('claim, transfer, create-with-assignee and auto-assignment holders all refuse a deactivated user', async () => {
    const { hubId, vol1 } = await hub(true)
    const { conversationId: conv } = await receive(hubId, sender(), 'hello')
    await db.update(users).set({ active: false }).where(eq(users.pubkey, vol1.pubkey))
    expect(await service.threadHolders(hubId, 'sms', [vol1.pubkey])).toEqual([])
    expect(await service.claim(conv, vol1.pubkey).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_deactivated' })
    expect(await service.update(conv, { assignedTo: vol1.pubkey }).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_deactivated' })
    expect(await service.create({ hubId, channelType: 'sms', assignedTo: vol1.pubkey }).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_deactivated' })
  }, SCENARIO_MS)

  it('the deactivation transaction releases an assigned thread before inbound is sealed', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'before')
    await claimAndMint(hubId, conv, vol1)
    const identity = new IdentityService(db, admin.pubkey, 'b'.repeat(64))
    await identity.updateUser(vol1.pubkey, { active: false }, true)
    expect(await service.getById(conv)).toMatchObject({ assignedTo: null, status: 'waiting' })
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    for (const client of [admin, vol1, vol2]) await client.sync(hubId)
    const inbound = await receive(hubId, contact, 'after deactivation')
    expect((await headersOf(conv, inbound.messageId)).every(h => h.hk === 1)).toBe(true)
    await vol2.sync(hubId)
    expect(await vol2.read(hubId, conv, inbound.messageId)).toBe('after deactivation')
    expect(await vol1.open(hubId, conv, inbound.messageId)).toBe('refused:no_held_epoch')
  }, SCENARIO_MS)
})

describe('erasure of a responder (#2961 Model 3)', () => {
  it('a thread they claimed returns to the queue, and nothing written after opens with a key they held', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const first = await receive(hubId, contact, 'before the erasure')
    const conv = first.conversationId
    await claimAndMint(hubId, conv, vol1)

    await new ErasureService(db, undefined, '1a'.repeat(32)).executeErasure(vol1.pubkey, admin.pubkey, 'erasure requested', new AuditService(db))

    // At once, before any admin device acts: nobody is assigned, it waits again,
    // and no header of what arrives names the erased member's own user group,
    // which only their device could ever rotate.
    expect(await service.getById(conv)).toMatchObject({ assignedTo: null, status: 'waiting' })
    const userGroup = await groupId(hubId, { kind: 'user', subject: vol1.pubkey })
    const between = await receive(hubId, contact, 'before the admin device acts')
    const betweenHeaders = await headersOf(conv, between.messageId)
    // Sealed straight to groups, never to the generation the erased member minted.
    expect(betweenHeaders.every(h => h.hk === 1)).toBe(true)
    expect(betweenHeaders.map(h => h.rid)).not.toContain(userGroup.group)
    // Nor may it be handed back to them while the chain still lists them.
    expect(await service.update(conv, { assignedTo: vol1.pubkey }).catch(e => e)).toMatchObject({ status: 409, code: 'assignee_erased' })

    // The admin device signs them out, rotates what they read and grants.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    for (const c of [admin, vol1, vol2]) await c.sync(hubId)

    const after = await receive(hubId, contact, 'after the erasure')
    expect((await headersOf(conv, after.messageId)).every(h => h.hk === 1)).toBe(true)
    // vol1's keyring keeps the thread key it minted and every epoch it was granted.
    expect(await vol1.open(hubId, conv, after.messageId)).toBe('refused:no_held_epoch')
    expect(await vol2.open(hubId, conv, after.messageId)).toBe('after the erasure')
    expect(await admin.open(hubId, conv, after.messageId)).toBe('after the erasure')
  }, SCENARIO_MS)

  // `re-send` names the assignee the thread still shows, read before the erasure committed.
  it.each(['claim', 'transfer', 're-send'] as const)('a %s racing the erasure waits for it and is refused', async (how) => {
    const { hubId, vol1 } = await hub(true)
    const { conversationId } = await receive(hubId, sender(), 'hello')
    if (how === 're-send') await service.claim(conversationId, vol1.pubkey)
    // The erasure holds the user's row from its first statement to its commit.
    const locked = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const erasing = db.transaction(async (tx) => {
      await tx.update(users).set({ status: 'erased' }).where(eq(users.pubkey, vol1.pubkey))
      await tx.update(conversations).set({ assignedTo: null, status: 'waiting' }).where(eq(conversations.assignedTo, vol1.pubkey))
      locked.resolve()
      await commit.promise
    })
    await locked.promise
    let settled = false
    const assigning = (how === 'claim'
      ? service.claim(conversationId, vol1.pubkey)
      : service.update(conversationId, { assignedTo: vol1.pubkey }))
      .catch((e: unknown) => e)
      .finally(() => { settled = true })
    // Until it is waiting on that row (or, wrongly, has finished without looking).
    await untilBlockedOr(() => settled)
    commit.resolve()
    await erasing
    expect(await assigning).toMatchObject({ status: 409, code: 'assignee_erased' })
    expect((await service.getById(conversationId)).assignedTo).toBeNull()
  }, SCENARIO_MS)
})

// ---------------------------------------------------------------------------
// The re-wrap pass over every header source (#3716)
// ---------------------------------------------------------------------------

/**
 * One work item done as the apps do it (`doHeaderWork`), on `device`'s
 * keyring, through the crate and the server's compare-and-set. Whether the
 * header was written; a crate or server refusal throws.
 */
function itemWorker(hubId: string, device: Client, manager: boolean) {
  const minted = new Map<string, ThreadGenerationRecord>()
  const fresh = async (to: { thread: string; channelType: string; assignedTo: string | null }) => {
    const have = minted.get(to.thread)
    if (have) return have
    await device.sync(hubId)
    await device.adoptThread(hubId, to.thread)
    const gens = await keys.generations(to.thread)
    const next = device.call<ThreadGeneration>('mintThread', {
      hub: hubId, thread: to.thread, gen: gens.at(-1)!.record.gen + 1, readers: threadReadersFor(to.channelType, to.assignedTo),
    })
    await service.putThreadGeneration(to.thread, device.pubkey, next)
    minted.set(to.thread, next.record)
    return next.record
  }
  const ref = (h: SealedHeader) => ({ tier: h.tier, hk: h.hk, rid: h.rid, epoch: h.epoch })
  return async (item: HeaderWorkItem): Promise<boolean> => {
    const tier = item.tier === 6 ? 'message' : item.tier === 5 ? 'thread-key' : 'hub'
    let to: SealedHeader
    let from: ReturnType<typeof ref> | null = null
    if ('thread' in item.to) {
      // A mint wraps no existing content; nothing moves to it (#3716 ruling 3 waits for #4035).
      if (item.kind !== 'mint') return false
      await fresh(item.to)
      return true
    }
    // The target is proven by the device's crate from `generation` alone, or refused (#4035).
    const proof = item.generation ? { generation: item.generation } : {}
    const { commit } = item
    if (item.kind === 'add') {
      to = device.call<SealedHeader>('addReader', { format: 2, doc: item.doc, tier, commit, headers: item.headers, to: item.to, ...proof })
      from = item.replaces ? ref(item.replaces) : null
    } else {
      from = ref(item.header!)
      try {
        to = device.call<SealedHeader>('rewrap', { format: 2, doc: item.doc, tier, commit, header: item.header, to: item.to, ...(item.via ? { via: item.via } : {}), ...proof })
      } catch (e) {
        // #4035 item 8: a provisional admin header re-wrapped through itself
        // under its generation, which the crate refused — it does not wrap
        // the tier's key — is discarded.
        if (!item.replaces || !item.generation || !/^(decryption_failed|header_key_mismatch):/.test((e as Error).message)) throw e
        return keys.replaceHeader(device.pubkey, { hub: hubId, typeRef: item.doc.typeRef, doc: item.doc.doc, schemaVersion: item.doc.schemaVersion, thread: item.doc.thread }, from, null, item.source, { manager })
      }
    }
    return keys.replaceHeader(device.pubkey, { hub: hubId, typeRef: item.doc.typeRef, doc: item.doc.doc, schemaVersion: item.doc.schemaVersion, thread: item.doc.thread }, from, to, item.source, { manager, ...(item.via ? { via: ref(item.via) } : {}) })
  }
}

/**
 * The re-wrap pass as the apps run it (`rewrapStaleHeaders`), on `device`'s
 * keyring: walk `headerWork` by its cursor, do each item ({@link itemWorker}),
 * and walk past what fails. A mint runs the pass once more.
 * `manager` false is a responder's device: served, and allowed, only the admin add.
 */
async function rewrapPass(hubId: string, device: Client, { limit, messageLimit, manager = true }: { limit?: number; messageLimit?: number; manager?: boolean } = {}): Promise<{ replaced: number; skipped: number; deleted: number; waiting: number; lapsed: number; kinds: string[]; pages: number }> {
  const out = { replaced: 0, skipped: 0, deleted: 0, waiting: 0, lapsed: 0, kinds: [] as string[], pages: 0 }
  const work = itemWorker(hubId, device, manager)
  for (let pass = 0; pass < 2; pass++) {
    await device.sync(hubId)
    let cursor: string | undefined
    let again = false
    // What the app reports as pending is the last pass's count.
    out.waiting = 0
    out.lapsed = 0
    for (;;) {
      const page = await keys.headerWork(hubId, device.pubkey, cursor, { limit, messageLimit, manager })
      out.pages++
      out.deleted += page.deleted
      out.waiting += page.waiting
      out.lapsed += page.lapsed
      for (const item of page.items) {
        out.kinds.push(`${item.kind}${item.replaces ? '-replace' : ''}${item.via ? '-via' : ''}:${'group' in item.to ? item.to.group : item.to.thread}`)
        again ||= item.kind === 'mint'
        try {
          if (await work(item)) out.replaced++
          else out.skipped++
        } catch {
          out.skipped++
        }
      }
      if (page.cursor === null) break
      cursor = page.cursor
    }
    if (!again) break
  }
  return out
}

/** Every header the hub stores, of every kind, from every source. */
async function everyHeader(hubId: string): Promise<SealedHeader[]> {
  const docs = await db.select().from(sealedDocumentHeaders).where(eq(sealedDocumentHeaders.hubId, hubId))
  const gens = await db.select({ sealed: threadKeyGenerations.sealed }).from(threadKeyGenerations).where(eq(threadKeyGenerations.hubId, hubId))
  const msgs = await db.select({ headers: messages.headers }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(eq(conversations.hubId, hubId))
  return [
    ...docs.map(r => ({ tier: r.tier, hk: r.hk, rid: r.rid, epoch: r.epoch, head: { seq: r.headSeq, hash: r.headHash }, enc: r.enc, ct: r.ct })),
    ...gens.flatMap(g => (g.sealed as SealedTier).headers),
    ...msgs.flatMap(m => m.headers as SealedHeader[]),
  ]
}

const tagRef = (hubId: string, id: string) => ({ hub: hubId, typeRef: HUB_VALUE_TYPE.tag, doc: id, schemaVersion: HUB_VALUE_SCHEMA_VERSION })

async function putTag(hubId: string, writer: Client, id: string): Promise<HubTier> {
  const sealed = writer.call<HubTier>('sealTier', { doc: tagRef(hubId, id), tier: 'hub', plaintextHex: Buffer.from(id).toString('hex'), groups: [{ kind: 'purpose', subject: 'members' }] })
  await db.transaction(tx => keys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, sealed))
  return sealed
}

describe('the re-wrap pass covers every header source (#3716)', () => {
  it('stage gate: after a removal and a completed pass no group header names an epoch the removed member held; a window message keeps its generation until #4035', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    await putTag(hubId, admin, 'tag-before')
    // vol2 has a user group of its own, and a note sealed to it and the admins.
    const user2 = { kind: 'user' as const, subject: vol2.pubkey }
    await rotate(hubId, vol2, user2, 'create')
    await grantPending(hubId, vol2)
    await vol2.sync(hubId)
    const noteDoc = { hub: hubId, typeRef: 'case-note', doc: crypto.randomUUID(), schemaVersion: 1 }
    const noteSealed = vol2.call<SealedTier>('sealTier', { doc: noteDoc, tier: 'summary', plaintextHex: Buffer.from('my note').toString('hex'), groups: [user2, ADMINS] })
    await keys.putHeaders(db, noteDoc, [noteSealed])
    const u2 = await groupId(hubId, user2)
    const contact = sender()
    const before = await receive(hubId, contact, 'before the removal')
    expect(await vol2.read(hubId, before.conversationId, before.messageId)).toBe('before the removal')
    const held = new Set(vol2.call<{ held: { group: string; epoch: number }[] }>('heldEpochs', { hub: hubId }).held.map(h => `${h.group}:${h.epoch}`))
    expect(held.size).toBeGreaterThan(0)

    // vol2 leaves. In the pending window the thread's generation 1 is still
    // fresh, so a caller's message is sealed to it — a secret vol2 holds.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    const during = await receive(hubId, contact, 'in the pending window')
    expect((await headersOf(before.conversationId, during.messageId))[0]).toMatchObject({ hk: 2, epoch: 1 })
    // A reply vol1's device seals straight to the groups before it has seen
    // the removal: its headers name the responders epoch vol2 held.
    const replyId = crypto.randomUUID()
    const groupSealed = vol1.call<SealedTier>('sealTier', {
      doc: messageDocRef(hubId, before.conversationId, replyId), tier: 'message', plaintextHex: Buffer.from('straight to the groups').toString('hex'), groups: [SMS, ADMINS],
    })
    expect(groupSealed.headers.every(h => h.hk === 1)).toBe(true)
    expect(groupSealed.headers.some(h => held.has(`${h.rid}:${h.epoch}`))).toBe(true)
    await service.addMessage({ id: replyId, conversationId: before.conversationId, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, sealed: groupSealed } })
    // The generations vol2 could open: those sealed to an epoch it held.
    const heldGens = new Set((await keys.generations(before.conversationId))
      .filter(g => g.sealed.headers.some(h => h.hk === 1 && held.has(`${h.rid}:${h.epoch}`)))
      .map(g => g.record.gen))
    expect(heldGens.has(1)).toBe(true)
    await rotateAfterRemoval(hubId, admin)
    await vol1.sync(hubId)

    const duringBefore = await headersOf(before.conversationId, during.messageId)
    const pass = await rewrapPass(hubId, admin)
    expect(pass.kinds.filter(k => k.startsWith('move'))).toEqual([])

    // No group header — of a document, a generation's secret or a message,
    // the reply sealed straight to the groups included — names a held epoch.
    // vol2's own user group, which nobody can rotate once vol2 holds no role,
    // is lapsed: its header on vol2's note is deleted beside the note's admin
    // header, which a current reader opens (#4035 item 6), so nothing stays
    // lapsed and re-wrap pending clears.
    const named = (await everyHeader(hubId)).filter(h => h.hk === 1 && held.has(`${h.rid}:${h.epoch}`))
    expect(named).toEqual([])
    expect((await keys.chainView(hubId)).lapsed.has(u2.group)).toBe(true)
    const note = defined((await keys.headersOf({ hub: hubId, typeRef: 'case-note' }, [noteDoc.doc])).get(noteDoc.doc), 'the note headers')
    expect(note.map(h => h.rid)).toEqual([(await groupId(hubId, ADMINS)).group])
    expect(pass.lapsed).toBe(0)
    expect(pass.waiting).toBe(0)
    await admin.sync(hubId)
    expect(Buffer.from(admin.call<{ plaintextHex: string }>('openTier', { format: 2, doc: noteDoc, tier: 'summary', blob: noteSealed.blob, headers: note }).plaintextHex, 'hex').toString()).toBe('my note')
    // The reply sealed straight to the groups has no thread-key header at all.
    expect((await headersOf(before.conversationId, replyId)).filter(h => h.hk === 2)).toEqual([])
    expect(await vol2.open(hubId, before.conversationId, replyId)).toBe('refused:no_held_epoch')
    // #3716 ruling 3 waits for #4035 (#4034 review round 4, F1): the window's
    // message is NOT moved to a later generation, because that generation's
    // readers would be the server's to name. It keeps its generation-1 header,
    // a generation vol2 held — the gap the signed reader set closes.
    const duringAfter = await headersOf(before.conversationId, during.messageId)
    expect(duringAfter).toEqual(duringBefore)
    expect(duringAfter[0]).toMatchObject({ hk: 2, epoch: 1 })
    expect(heldGens.has(duringAfter[0]!.epoch)).toBe(true)
    // Everyone still a reader reads everything.
    for (const c of [admin, vol1]) {
      await c.sync(hubId)
      expect(await c.read(hubId, before.conversationId, before.messageId)).toBe('before the removal')
      expect(await c.read(hubId, before.conversationId, during.messageId)).toBe('in the pending window')
      expect(await c.read(hubId, before.conversationId, replyId)).toBe('straight to the groups')
    }
  }, SCENARIO_MS * 2)

  it('mirror of ruling 4: a caller\'s message from while admin was memberless is read by the admin granted afterwards', async () => {
    const { hubId, admin, vol1, observer: manager } = await hub(true)
    // Bob holds no role here yet, so no group's epoch.
    const bob = await makeClient('bob')
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'before')
    await db.update(users).set({ active: false }).where(eq(users.pubkey, admin.pubkey))
    await appendSigned(hubId, manager, { type: 'role_revoke', user: admin.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    for (const p of manager.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.filter(p => p.kind !== 'user')) {
      await rotate(hubId, manager, { group: p.group }, p.reason)
    }
    const admins = await groupId(hubId, ADMINS)
    expect((await keys.chainView(hubId)).memberless.has(admins.group)).toBe(true)
    await vol1.sync(hubId)
    const inbound = await receive(hubId, contact, 'while admin is memberless')
    expect((await headersOf(conv, inbound.messageId)).map(h => h.rid)).not.toContain(admins.group)

    // Bob is granted admin; the role manager's app signs the first_member rotation.
    await appendSigned(hubId, manager, { type: 'role_grant', user: bob.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const firstMember = manager.call<{ pending: { group: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.find(p => p.group === admins.group)!
    expect(firstMember.reason).toBe('first_member')
    await rotate(hubId, manager, { group: admins.group }, 'first_member')
    await bob.sync(hubId)
    expect(await bob.read(hubId, conv, inbound.messageId)).toBe('refused:no_held_epoch')

    // A current responder's pass — no role manager's — adds the admin header,
    // and is served nothing else.
    const done = await rewrapPass(hubId, vol1, { manager: false })
    expect(done.replaced).toBeGreaterThan(0)
    expect(done.deleted).toBe(0)
    expect(new Set(done.kinds)).toEqual(new Set([`add:${admins.group}`]))
    expect((await headersOf(conv, inbound.messageId)).map(h => h.rid)).toContain(admins.group)
    await bob.sync(hubId)
    expect(await bob.read(hubId, conv, inbound.messageId)).toBe('while admin is memberless')
  }, SCENARIO_MS * 2)

  it('never starves: headers no device can re-wrap at the front of the queue do not block the ones behind them', async () => {
    const { hubId, admin, vol2 } = await hub(true)
    const stuck = ['a-1', 'a-2', 'a-3']
    for (const id of [...stuck, 'z-good']) await putTag(hubId, admin, id)
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    // The first three in the pass's order carry a wrap nothing opens.
    for (const id of stuck) {
      await db.update(sealedDocumentHeaders).set({ ct: 'ab'.repeat(48) })
        .where(and(eq(sealedDocumentHeaders.hubId, hubId), eq(sealedDocumentHeaders.docId, id)))
    }
    const members = await groupId(hubId, { kind: 'purpose', subject: 'members' })
    const result = await rewrapPass(hubId, admin, { limit: 2 })
    expect(result.skipped).toBe(stuck.length)
    const rows = await db.select({ doc: sealedDocumentHeaders.docId, epoch: sealedDocumentHeaders.epoch }).from(sealedDocumentHeaders)
      .where(and(eq(sealedDocumentHeaders.hubId, hubId), eq(sealedDocumentHeaders.rid, members.group)))
    expect(rows.find(r => r.doc === 'z-good')!.epoch).toBe(members.epoch)
    expect(rows.filter(r => stuck.includes(r.doc)).map(r => r.epoch)).toEqual([1, 1, 1])
  }, SCENARIO_MS)

  it('ruling 4 waits for the signed reader set (#4035): a responders group is never added to a tier, not served, not written, not accepted', async () => {
    const { hubId, admin, vol1, vol2, observer: manager } = await hub(true)
    // The hub admin holds every claim permission, so the responders group can
    // only empty without them: a role manager who reads as an admin
    // (`notes:read-all`, `settings:manage`) but claims nothing takes over.
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members', 'notes:read-all', 'settings:manage']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    const sms = await groupId(hubId, SMS)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    await db.update(users).set({ active: false }).where(eq(users.pubkey, admin.pubkey))
    await appendSigned(hubId, manager, { type: 'role_revoke', user: admin.pubkey, bundle: 'role-hub-admin' })
    for (const v of [vol1, vol2]) await appendSigned(hubId, manager, { type: 'role_revoke', user: v.pubkey, bundle: 'role-volunteer' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    for (const p of manager.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.filter(p => p.kind !== 'user')) {
      await rotate(hubId, manager, { group: p.group }, p.reason)
    }
    await grantPending(hubId, manager)
    const view0 = await keys.chainView(hubId)
    const admins = await groupId(hubId, ADMINS)
    expect(view0.memberless.has(sms.group)).toBe(true)
    expect(view0.memberless.has(admins.group)).toBe(false)
    const waiting = await receive(hubId, contact, 'waiting for a responder')
    expect((await headersOf(conv, waiting.messageId)).map(h => h.rid)).toEqual([admins.group])

    // vol2 joins: first_member, which the role manager's app rotates and grants.
    await appendSigned(hubId, manager, { type: 'role_grant', user: vol2.pubkey, bundle: 'role-volunteer' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const first = manager.call<{ pending: { group: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.find(p => p.group === sms.group)!
    expect(first.reason).toBe('first_member')
    await rotate(hubId, manager, { group: sms.group }, 'first_member')
    await grantPending(hubId, manager)
    await vol2.sync(hubId)
    expect(await vol2.read(hubId, conv, waiting.messageId)).toBe('refused:no_held_epoch')

    // Nothing signed names the thread's channel, so a memberless responders
    // group is never offered as "missed": not to a responder, not to the role
    // manager, and the crate refuses to write it.
    const own = await rewrapPass(hubId, vol2, { manager: false })
    const done = await rewrapPass(hubId, manager)
    expect([...own.kinds, ...done.kinds].filter(k => k.endsWith(sms.group))).toEqual([])
    await manager.sync(hubId)
    const waitingHeaders = await headersOf(conv, waiting.messageId)
    const waitingCommit = await commitOfMessage(waiting.messageId)
    const crateRefusal = (() => {
      try {
        manager.call('addReader', { format: 2, doc: messageDocRef(hubId, conv, waiting.messageId), tier: 'message', commit: waitingCommit, headers: waitingHeaders, to: { group: sms.group } })
        return 'added'
      } catch (e) {
        return (e as Error).message.split(':')[0]
      }
    })()
    expect(crateRefusal).toBe('reader_not_declared')
    // A header a client built anyway is refused by the server too.
    const forged = { ...waitingHeaders[0]!, rid: sms.group, epoch: (await groupId(hubId, SMS)).epoch }
    const serverRefusal = await keys.replaceHeader(manager.pubkey, { hub: hubId, typeRef: 'message', doc: waiting.messageId, schemaVersion: 1, thread: conv }, null, forged, 'message').catch(e => e)
    expect((serverRefusal as { code?: string }).code).toBe('reader_not_declared')
    expect((await headersOf(conv, waiting.messageId)).map(h => h.rid)).toEqual([admins.group])
    expect(await vol2.read(hubId, conv, waiting.messageId)).toBe('refused:no_held_epoch')
  }, SCENARIO_MS * 2)

  it("a responder's device is refused every write but the admin add, and the pass deletes nothing for it", async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    // A removal leaves generation 1 stale, so the next message is sealed to the
    // groups; a second removal then leaves that message's responders header stale.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    const { messageId } = await receive(hubId, contact, 'hello')
    expect((await headersOf(conv, messageId)).every(h => h.hk === 1)).toBe(true)
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol2.pubkey, bundle: 'role-volunteer' })
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    await vol1.sync(hubId)
    const sms = await groupId(hubId, SMS)
    const stale = (await headersOf(conv, messageId)).find(h => h.rid === sms.group)!
    expect(stale.epoch).toBeLessThan(sms.epoch)
    // vol1 can re-wrap its own group's header in the crate, but the server takes it only from a role manager.
    const to = vol1.call<SealedHeader>('rewrap', { format: 2, doc: messageDocRef(hubId, conv, messageId), tier: 'message', commit: await commitOfMessage(messageId), header: stale, to: { group: sms.group } })
    const from = { tier: stale.tier, hk: stale.hk, rid: stale.rid, epoch: stale.epoch }
    const err = await keys.replaceHeader(vol1.pubkey, { hub: hubId, typeRef: 'message', doc: messageId, schemaVersion: 1, thread: conv }, from, to, 'message', { manager: false }).catch(e => e)
    expect((err as { code?: string }).code).toBe('rewrap_not_a_reader')
    const pass = await rewrapPass(hubId, vol1, { manager: false })
    expect(pass).toMatchObject({ replaced: 0, deleted: 0, kinds: [] })
    expect((await headersOf(conv, messageId)).find(h => h.rid === sms.group)!.epoch).toBe(stale.epoch)
    // The role manager's pass does it.
    await rewrapPass(hubId, admin)
    expect((await headersOf(conv, messageId)).find(h => h.rid === sms.group)!.epoch).toBe(sms.epoch)
  }, SCENARIO_MS * 2)

  it('ruling 1: a header nobody can move — its group lost its last member — is deleted while the tier keeps the admin header', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    // A permission no default role confers, so vol1 is its group's only member.
    const FAX = 'conversations:claim-fax'
    await appendSigned(hubId, admin, bundle('role-fax', [FAX]))
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol1.pubkey, bundle: 'role-fax' })
    await rotate(hubId, admin, { kind: 'purpose', subject: `perm:${FAX}` }, 'create')
    await grantPending(hubId, admin)
    const fax = await groupId(hubId, { kind: 'purpose', subject: `perm:${FAX}` })
    await admin.sync(hubId)
    const doc = { hub: hubId, typeRef: 'fax-note', doc: crypto.randomUUID(), schemaVersion: 1 }
    const sealed = admin.call<SealedTier>('sealTier', { doc, tier: 'summary', plaintextHex: Buffer.from('fax').toString('hex'), groups: [ADMINS, { group: fax.group }] })
    expect(sealed.headers.map(h => h.rid)).toContain(fax.group)
    await keys.putHeaders(db, doc, [sealed])

    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-fax' })
    await rotateAfterRemoval(hubId, admin)
    expect((await keys.chainView(hubId)).memberless.has(fax.group)).toBe(true)

    const { deleted } = await rewrapPass(hubId, admin)
    expect(deleted).toBe(1)
    const left = (await keys.headersOf({ hub: hubId, typeRef: 'fax-note' }, [doc.doc])).get(doc.doc)!
    expect(left.map(h => h.rid)).toEqual([(await groupId(hubId, ADMINS)).group])
    await admin.sync(hubId)
    expect(Buffer.from(admin.call<{ plaintextHex: string }>('openTier', { format: 2, doc, tier: 'summary', blob: sealed.blob, headers: left }).plaintextHex, 'hex').toString()).toBe('fax')
  }, SCENARIO_MS)

  it('a lying server: a fabricated header naming an accomplice or a foreign channel gets nothing wrapped to it by the admin\'s device (#4034 review F1)', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const WHATSAPP = respondersGroup('whatsapp')
    await rotate(hubId, admin, WHATSAPP, 'create')
    await grantPending(hubId, admin)
    const { conversationId: conv } = await receive(hubId, sender(), 'hello')
    await admin.sync(hubId)
    const [gen1] = await keys.generations(conv)
    const admins = await groupId(hubId, ADMINS)
    const adminHeader = gen1!.sealed.headers.find(h => h.rid === admins.group)!
    // vol1 is the accomplice: the admin holds no epoch of vol1's user group.
    const accomplice = await groupId(hubId, { kind: 'user', subject: vol1.pubkey })
    const foreign = await groupId(hubId, WHATSAPP)
    const work = itemWorker(hubId, admin, true)
    for (const [target, epoch] of [[accomplice.group, accomplice.epoch], [foreign.group, 99]] as const) {
      // What a lying server serves: a stale header for `target` beside the
      // tier's genuine admin header, which the admin's device holds.
      const fabricated: SealedHeader = { ...adminHeader, rid: target, epoch }
      const commit = sealedBlobCommit(gen1!.sealed.blob)
      const item: HeaderWorkItem = {
        source: 'generation', kind: 'rewrap', doc: generationDocRef(hubId, conv, 1), tier: 5, commit,
        header: fabricated, headers: [...gen1!.sealed.headers, fabricated], to: { group: target },
      }
      const refusal = await work(item).catch((e: Error) => e.message.split(':')[0])
      expect(refusal).toBe('no_held_epoch')
      // Through the admin header (#3716 ruling 2): the unsigned generation 1
      // has no signed reader set, so neither group is provable, with or
      // without the generation a lying server serves beside it (#4035).
      for (const proof of [{}, { generation: gen1! }]) {
        expect(() => admin.call('rewrap', { format: 2, doc: item.doc, tier: 'thread-key', commit, header: fabricated, via: adminHeader, to: { group: target }, ...proof })).toThrow(/reader_not_declared/)
      }
      const viaRefusal = await work({ ...item, via: adminHeader, generation: gen1! }).catch((e: Error) => e.message.split(':')[0])
      expect(viaRefusal).toBe('reader_not_declared')
    }
    const [after] = await keys.generations(conv)
    expect(after!.sealed.headers).toEqual(gen1!.sealed.headers)
    await vol1.sync(hubId)
  }, SCENARIO_MS)

  it('a lying server: a move naming an accomplice as the thread\'s assignee gets nothing wrapped to them (#4034 review round 4, F1)', async () => {
    const { hubId, admin, observer } = await hub(true)
    // The accomplice reads no responders group: only a user group of their own.
    await rotate(hubId, observer, { kind: 'user', subject: observer.pubkey }, 'create')
    await grantPending(hubId, observer)
    const accomplice = await groupId(hubId, { kind: 'user', subject: observer.pubkey })
    const { conversationId: conv, messageId } = await receive(hubId, sender(), 'history')
    await admin.sync(hubId)
    await admin.adoptThread(hubId, conv)
    const original = await headersOf(conv, messageId)
    expect(original).toEqual([expect.objectContaining({ hk: 2, epoch: 1 })])

    // The pass serves no move, whatever the thread's state.
    const pass = await rewrapPass(hubId, admin)
    expect(pass.kinds.filter(k => k.startsWith('move'))).toEqual([])

    // What a lying server's move item asks: mint the next generation for the
    // readers it names — the accomplice as assignee — and move the message to
    // it. The mint seals only a FRESH secret, so it goes through.
    const gens = await keys.generations(conv)
    const next = admin.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: gens.at(-1)!.record.gen + 1, readers: threadReadersFor('sms', observer.pubkey) })
    expect(next.sealed.headers.map(h => h.rid)).toContain(accomplice.group)
    // (An honest server would not store it: its SIGNED reader set is not the thread's rule, #4035.)
    expect(await service.putThreadGeneration(conv, admin.pubkey, next).catch((e: { code?: string }) => e.code)).toBe('thread_readers_mismatch')
    // The move is refused by the crate, with or without `to`...
    const doc = messageDocRef(hubId, conv, messageId)
    const commit = await commitOfMessage(messageId)
    for (const extra of [{}, { to: ADMINS }]) {
      expect(() => admin.call('rewrap', { format: 2, doc, tier: 'message', commit, header: original[0], toThread: next.record, ...extra })).toThrow(/unknown field `toThread`/)
    }
    // ...and by the server, for a thread-key header however it was made.
    const ref = { tier: original[0]!.tier, hk: original[0]!.hk, rid: original[0]!.rid, epoch: original[0]!.epoch }
    const forged: SealedHeader = { ...original[0]!, epoch: next.record.gen }
    const refusal = await keys.replaceHeader(admin.pubkey, { hub: hubId, typeRef: doc.typeRef, doc: doc.doc, schemaVersion: doc.schemaVersion, thread: conv }, ref, forged, 'message').catch((e: { code?: string }) => e.code)
    expect(refusal).toBe('invalid_rewrap')

    // Nothing changed, and the accomplice reads not the message.
    expect(await headersOf(conv, messageId)).toEqual(original)
    await observer.sync(hubId)
    expect(await observer.read(hubId, conv, messageId)).toBe('refused:no_held_epoch')
  }, SCENARIO_MS)

  it('a stale user-group header only a non-manager can re-wrap is reported pending to the manager, never silent (#4034 review F3)', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const user1 = { kind: 'user' as const, subject: vol1.pubkey }
    const doc = { hub: hubId, typeRef: 'case-note', doc: crypto.randomUUID(), schemaVersion: 1 }
    const sealed = vol1.call<SealedTier>('sealTier', { doc, tier: 'summary', plaintextHex: Buffer.from('mine').toString('hex'), groups: [user1, ADMINS] })
    await keys.putHeaders(db, doc, [sealed])
    const g0 = await groupId(hubId, user1)
    // vol1's user group moves on; only vol1, who does not manage roles, holds
    // the epoch its header names.
    await rotate(hubId, vol1, user1, 'restore')
    await grantPending(hubId, vol1)
    expect((await groupId(hubId, user1)).epoch).toBe(g0.epoch + 1)

    const pass = await rewrapPass(hubId, admin)
    expect(pass.kinds.filter(k => k.endsWith(g0.group))).toEqual([])
    expect(pass.waiting).toBeGreaterThanOrEqual(1)
    const stored = (await everyHeader(hubId)).filter(h => h.rid === g0.group && h.epoch === g0.epoch)
    expect(stored).toHaveLength(1)
    // A device that does not manage roles reports nothing to the admin view.
    expect((await rewrapPass(hubId, vol1, { manager: false })).waiting).toBe(0)
  }, SCENARIO_MS)

  it("a generic document's admin header is never deleted by ruling 1, even when no current admin holds its epoch (#4034 review F3)", async () => {
    const { hubId, admin, vol1, observer: manager } = await hub(true)
    const bob = await makeClient('bob')
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    await grantPending(hubId, admin)
    const doc = { hub: hubId, typeRef: 'case-note', doc: crypto.randomUUID(), schemaVersion: 1 }
    const sealed = admin.call<SealedTier>('sealTier', { doc, tier: 'summary', plaintextHex: Buffer.from('note').toString('hex'), groups: [ADMINS, { kind: 'purpose', subject: 'members' }] })
    await keys.putHeaders(db, doc, [sealed])
    const admins0 = await groupId(hubId, ADMINS)
    // Every admin who held that epoch leaves; bob becomes the admin later.
    await db.update(users).set({ active: false }).where(eq(users.pubkey, admin.pubkey))
    await appendSigned(hubId, manager, { type: 'role_revoke', user: admin.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    for (const p of manager.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.filter(p => p.kind !== 'user')) {
      await rotate(hubId, manager, { group: p.group }, p.reason)
    }
    await appendSigned(hubId, manager, { type: 'role_grant', user: bob.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    await rotate(hubId, manager, { group: admins0.group }, 'first_member')
    await grantPending(hubId, manager)
    await vol1.sync(hubId)
    const before = (await keys.headersOf({ hub: hubId, typeRef: 'case-note' }, [doc.doc])).get(doc.doc)!
    const staleAdmin = before.find(h => h.rid === admins0.group)!
    expect(staleAdmin.epoch).toBeLessThan((await groupId(hubId, ADMINS)).epoch)

    await rewrapPass(hubId, manager)
    const left = (await keys.headersOf({ hub: hubId, typeRef: 'case-note' }, [doc.doc])).get(doc.doc)!
    // The members header is still there (re-wrapped or not), and so is the admin one: a document has no add path.
    expect(left.find(h => h.rid === admins0.group)).toEqual(staleAdmin)
    expect(left.length).toBe(before.length)
  }, SCENARIO_MS * 2)

  it("a responder's junk admin header never blocks repair: a role manager reading the tier replaces it (#4034 review F4)", async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    const { messageId } = await receive(hubId, contact, 'repair me')
    const { messageId: lone } = await receive(hubId, contact, 'only the responders header and a junk admin header')
    const admins = await groupId(hubId, ADMINS)
    const sealedHeaders = await headersOf(conv, messageId)
    expect(sealedHeaders.every(h => h.hk === 1)).toBe(true)
    const genuineAdmin = sealedHeaders.find(h => h.rid === admins.group)!
    // The tier lacks its admin header (as one sealed while admin was memberless does).
    await db.update(messages).set({ headers: sealedHeaders.filter(h => h !== genuineAdmin) }).where(eq(messages.id, messageId))
    for (const c of [admin, vol1]) await c.sync(hubId)
    // Whether the tier's admin header alone opens it, on the admin's device:
    // what an admin outside the responders group reads by.
    const [{ blob }] = await db.select({ blob: messages.encryptedContent }).from(messages).where(eq(messages.id, messageId))
    const opensByAdmin = async () => {
      const adminHeaders = (await headersOf(conv, messageId)).filter(h => h.rid === admins.group)
      try {
        admin.call('openTier', { format: 2, doc: messageDocRef(hubId, conv, messageId), tier: 'message', blob, headers: adminHeaders })
        return 'opens'
      } catch (e) {
        return (e as Error).message.split(':')[0]
      }
    }
    // vol1, a responder, writes an admin header that wraps nothing (the server cannot tell).
    const docScope = { hub: hubId, typeRef: 'message', doc: messageId, schemaVersion: 1, thread: conv }
    const junk: SealedHeader = { ...genuineAdmin, ct: 'ab'.repeat(48) }
    expect(await keys.replaceHeader(vol1.pubkey, docScope, null, junk, 'message', { manager: false })).toBe(true)
    expect(await db.select().from(provisionalAdminHeaders).where(eq(provisionalAdminHeaders.docId, messageId))).toHaveLength(1)
    expect(await opensByAdmin()).not.toBe('opens')
    // Another responder's add is refused (the tier names admin), and nobody but a manager may replace it.
    expect((await keys.replaceHeader(vol1.pubkey, docScope, null, junk, 'message', { manager: false }).catch(e => e)).code).toBe('reader_not_declared')
    expect((await keys.replaceHeader(vol1.pubkey, docScope, { tier: junk.tier, hk: 1, rid: junk.rid, epoch: junk.epoch }, genuineAdmin, 'message', { manager: false }).catch(e => e)).code).toBe('rewrap_not_a_reader')
    // A responder's pass is never served the replacement.
    const own = await rewrapPass(hubId, vol1, { manager: false })
    expect(own.kinds.filter(k => k.startsWith('add-replace'))).toEqual([])

    // A provisional admin header is never the reader a ruling-1 deletion
    // leaves behind: a tier whose only other header nobody can move keeps it.
    const loneHeaders = await headersOf(conv, lone)
    const loneAdmin = loneHeaders.find(h => h.rid === admins.group)!
    const loneScope = { hub: hubId, typeRef: 'message', doc: lone, schemaVersion: 1, thread: conv }
    await db.update(messages).set({ headers: loneHeaders.filter(h => h !== loneAdmin) }).where(eq(messages.id, lone))
    expect(await keys.replaceHeader(vol1.pubkey, loneScope, null, { ...loneAdmin, ct: 'cd'.repeat(48) }, 'message', { manager: false })).toBe(true)
    // Its responders header now names an epoch no current member holds.
    const unheld = (await headersOf(conv, lone)).map(h => (h.rid === admins.group ? h : { ...h, epoch: 0 }))
    await db.update(messages).set({ headers: unheld }).where(eq(messages.id, lone))

    // The hub admin manages roles and reads the tier through the responders header: its pass replaces the junk.
    const done = await rewrapPass(hubId, admin)
    expect(done.kinds).toContain(`add-replace:${admins.group}`)
    expect(await db.select().from(provisionalAdminHeaders).where(eq(provisionalAdminHeaders.docId, messageId))).toHaveLength(0)
    await admin.sync(hubId)
    expect(await opensByAdmin()).toBe('opens')
    expect(await admin.read(hubId, conv, messageId)).toBe('repair me')
    expect(await headersOf(conv, lone)).toEqual(unheld)
  }, SCENARIO_MS * 2)

  it("#4035 item 8: on an assignee's signed generation a provisional admin header is checked to wrap the tier's key — a junk one is discarded, the honest add then verified", async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    await claimAndMint(hubId, conv, vol1)
    // vol1 mints generation 3, so generation 2 — sealed to vol1's user group
    // and admins only — is an older, signed one.
    await vol1.sync(hubId)
    await vol1.adoptThread(hubId, conv)
    await service.putThreadGeneration(conv, vol1.pubkey, vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: threadReadersFor('sms', vol1.pubkey) }))
    const admins = await groupId(hubId, ADMINS)
    const gen2 = await generationOf(conv, 2)
    const genuine = defined(gen2.sealed.headers.find(h => h.rid === admins.group), 'the admin header of generation 2')
    // Its admin header is gone (as one sealed while admin was memberless is).
    const withoutAdmin = gen2.sealed.headers.filter(h => h !== genuine)
    await db.update(threadKeyGenerations).set({ sealed: { ...gen2.sealed, headers: withoutAdmin } })
      .where(and(eq(threadKeyGenerations.threadId, conv), eq(threadKeyGenerations.gen, 2)))
    const genScope = { hub: hubId, typeRef: 'thread-key', doc: conv, schemaVersion: 2 }
    const provisionalRows = () => db.select().from(provisionalAdminHeaders).where(and(eq(provisionalAdminHeaders.docId, conv), eq(provisionalAdminHeaders.gen, 2)))
    const adminHeaderOf2 = async () => (await generationOf(conv, 2)).sealed.headers.filter(h => h.rid === admins.group)

    // The assignee — no role manager, and the tier's only other reader — writes
    // an admin header that wraps nothing. The server cannot tell.
    const junk: SealedHeader = { ...genuine, ct: 'ab'.repeat(genuine.ct.length / 2) }
    expect(await keys.replaceHeader(vol1.pubkey, genScope, null, junk, 'generation', { manager: false })).toBe(true)
    expect(await provisionalRows()).toHaveLength(1)
    // No role manager holds another header of the tier. The admin is served
    // the provisional header's re-wrap through itself, under the generation;
    // its crate refuses it (the secret it opens does not commit to the
    // record), and the device discards it.
    const checked = await rewrapPass(hubId, admin)
    expect(checked.kinds).toContain(`rewrap-replace:${admins.group}`)
    expect(await adminHeaderOf2()).toEqual([])
    expect(await provisionalRows()).toHaveLength(0)
    // A discard is a provisional admin header's only, on a signed generation.
    expect((await keys.replaceHeader(admin.pubkey, genScope, { tier: junk.tier, hk: 1, rid: junk.rid, epoch: junk.epoch }, null, 'generation').catch(e => e)).code).toBe('invalid_rewrap')
    // The tier lacks its admin header again: the assignee's honest add is
    // served (the mirror of ruling 4) and written provisional…
    const added = await rewrapPass(hubId, vol1, { manager: false })
    expect(added.kinds).toContain(`add:${admins.group}`)
    expect(await provisionalRows()).toHaveLength(1)
    // …and the admin's check passes: the record is cleared, and the admin
    // adopts generation 2 through its own header.
    const verified = await rewrapPass(hubId, admin)
    expect(verified.kinds).toContain(`rewrap-replace:${admins.group}`)
    expect(await provisionalRows()).toHaveLength(0)
    expect(await adminHeaderOf2()).toHaveLength(1)
    await freshSession(admin, hubId)
    expect(await admin.adoptThread(hubId, conv)).toContain(2)
  }, SCENARIO_MS * 2)

  it('#4035 item 8 never on generation 1: the unsigned generation proves nothing, so its provisional admin header is neither checked nor discarded (crypto review of #4089)', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    await claimAndMint(hubId, conv, vol1)
    const admins = await groupId(hubId, ADMINS)
    const gen1 = await generationOf(conv, 1)
    expect(gen1.record.signer ?? null).toBeNull()
    const genuine = defined(gen1.sealed.headers.find(h => h.rid === admins.group), 'the admin header of generation 1')
    await db.update(threadKeyGenerations).set({ sealed: { ...gen1.sealed, headers: gen1.sealed.headers.filter(h => h !== genuine) } })
      .where(and(eq(threadKeyGenerations.threadId, conv), eq(threadKeyGenerations.gen, 1)))
    const genScope = { hub: hubId, typeRef: 'thread-key', doc: conv, schemaVersion: 1 }
    const provisionalRows = () => db.select().from(provisionalAdminHeaders).where(and(eq(provisionalAdminHeaders.docId, conv), eq(provisionalAdminHeaders.gen, 1)))
    const headersOf1 = async () => (await generationOf(conv, 1)).sealed.headers

    // A responder holding the generation's responders epoch adds an admin
    // header that wraps nothing: the mirror of ruling 4, recorded provisional.
    const junk: SealedHeader = { ...genuine, ct: 'ab'.repeat(genuine.ct.length / 2) }
    expect(await keys.replaceHeader(vol1.pubkey, genScope, null, junk, 'generation', { manager: false })).toBe(true)
    expect(await provisionalRows()).toHaveLength(1)
    const stored = await headersOf1()
    const junkRef = { tier: junk.tier, hk: 1, rid: junk.rid, epoch: junk.epoch }
    // The admin holds its epoch, but generation 1 has no signed reader set to
    // check it against: a discard is refused and nothing changes.
    expect((await keys.replaceHeader(admin.pubkey, genScope, junkRef, null, 'generation').catch(e => e)).code).toBe('reader_not_declared')
    expect(await headersOf1()).toEqual(stored)
    expect(await provisionalRows()).toHaveLength(1)
  }, SCENARIO_MS)

  it('pages by message, not by whole thread: a long thread is worked in bounded pages and every header is reached (#4034 review F2)', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push((await receive(hubId, contact, `m${i}`)).messageId)
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol2.pubkey, bundle: 'role-volunteer' })
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    await vol1.sync(hubId)
    const sms = await groupId(hubId, SMS)
    for (const id of ids) expect((await headersOf(conv, id)).find(h => h.rid === sms.group)!.epoch).toBeLessThan(sms.epoch)

    const pass = await rewrapPass(hubId, admin, { messageLimit: 2 })
    // Five messages at two a page: at least three thread pages in the pass.
    expect(pass.pages).toBeGreaterThanOrEqual(3)
    for (const id of ids) expect((await headersOf(conv, id)).find(h => h.rid === sms.group)!.epoch).toBe(sms.epoch)
    // A cursor the pass did not issue is refused.
    expect((await keys.headerWork(hubId, admin.pubkey, `m:${conv}`).catch(e => e)).code).toBe('invalid_cursor')
  }, SCENARIO_MS * 2)

  /** A keyring as it is after the app's next unlock: nothing held but what the chain and its grants give it. */
  const freshSession = async (c: Client, hubId: string) => {
    c.snapshot = { hubs: [] }
    await c.sync(hubId)
  }

  it("Fable's scenario A (#4034 review F1, #4035 ruling 2): a volunteer's only device is replaced; the admin's pass re-wraps the user-group header of the generation they signed through its admin header, so the volunteer's new device reads it and the admin still does", async () => {
    const { hubId, admin, vol2 } = await hub(true)
    // vol2's only device creates vol2's user group: the only holder of its epoch 1.
    await rotate(hubId, vol2, { kind: 'user', subject: vol2.pubkey }, 'create')
    const user2 = await groupId(hubId, { kind: 'user', subject: vol2.pubkey })
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    // vol2 claims, so the thread's readers are [user(vol2), admin], and mints
    // generation 2 — signed by vol2, who reads no other group of it.
    await claimAndMint(hubId, conv, vol2)
    const { messageId } = await receive(hubId, contact, 'sealed to generation 2')
    expect((await headersOf(conv, messageId))[0]).toMatchObject({ hk: 2, epoch: 2 })

    // vol2 loses that device and recovers on a new one, which is granted
    // nothing of the old one's; the old one is removed, and its grants with it.
    // No grant of user(vol2) epoch 1 is left.
    const recovered = await addDevice(vol2)
    const lost = bytesToHex(ed25519.getPublicKey(vol2.signingSeed))
    await appendUserLink(vol2, 'device_remove', { type: 'device_remove', deviceId: `${vol2.name}-dev`, devicePubkey: lost })
    recovered.head = vol2.head
    await db.transaction(tx => deleteRevokedDeviceGrantsInTx(tx, vol2.pubkey, lost, [hubId]))
    await recovered.sync(hubId)
    await rotate(hubId, recovered, { kind: 'user', subject: vol2.pubkey }, 'device')
    admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    for (const p of admin.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.filter(p => p.kind !== 'user')) {
      await rotate(hubId, admin, { group: p.group }, p.reason)
    }
    await grantPending(hubId, admin)
    const [gen2Before] = (await keys.generations(conv)).filter(g => g.record.gen === 2)
    const staleUser = gen2Before!.sealed.headers.find(h => h.rid === user2.group)!
    expect(staleUser.epoch).toBeLessThan((await groupId(hubId, { kind: 'user', subject: vol2.pubkey })).epoch)
    expect(await db.select().from(groupGrants).where(and(eq(groupGrants.groupId, user2.group), eq(groupGrants.epoch, staleUser.epoch)))).toEqual([])

    // The admin's background pass: the current generation needs a mint, which
    // the admin's device makes; generation 2 is then an older, SIGNED one.
    const pass = await rewrapPass(hubId, admin)
    expect(pass.kinds).toContain(`mint:${conv}`)
    const gens = await keys.generations(conv)
    expect(gens.at(-1)!.record.gen).toBe(3)
    // Ruling 2 (#4035): no current member of vol2's user group holds the
    // header's epoch, but generation 2's verified signed reader set names the
    // group, so the admin's device re-wraps it through the admin header to
    // the group's current epoch, rather than ruling 1 deleting it.
    expect(pass.kinds).toContain(`rewrap-via:${user2.group}`)
    const [gen2After] = gens.filter(g => g.record.gen === 2)
    const userNow = (await groupId(hubId, { kind: 'user', subject: vol2.pubkey })).epoch
    expect(gen2After!.sealed.headers.find(h => h.rid === user2.group)!.epoch).toBe(userNow)
    expect(gen2After!.sealed.headers.map(h => h.rid).sort()).toEqual(gen2Before!.sealed.headers.map(h => h.rid).sort())
    // Nothing is left pending on it.
    expect((await rewrapPass(hubId, admin)).kinds.filter(k => k.endsWith(user2.group))).toEqual([])
    // vol2's new device reads the history its lost device was the reader of.
    await recovered.sync(hubId)
    expect(await recovered.adoptThread(hubId, conv)).toContain(2)
    expect(await recovered.read(hubId, conv, messageId)).toBe('sealed to generation 2')

    // From the admin's next unlock, generation 2 still adopts, and its message reads.
    await freshSession(admin, hubId)
    expect(await admin.adoptThread(hubId, conv)).toContain(2)
    expect(await admin.read(hubId, conv, messageId)).toBe('sealed to generation 2')
    // Adoption no longer depends on the headers the server keeps (#4035): the
    // generation's SIGNED reader set still names the user group its signer
    // read, so generation 2 with only its admin header still adopts.
    const adminOnly = { ...gen2After!, sealed: { ...gen2After!.sealed, headers: gen2After!.sealed.headers.filter(h => h.rid !== user2.group) } }
    expect(admin.call<{ gen: number }>('adoptThread', { hub: hubId, generation: adminOnly }).gen).toBe(2)
  }, SCENARIO_MS * 2)

  it("Fable's scenario B (#4034 review F1, #4035 item 5): a responders group loses its last member; ruling 1 deletes the generation's responders header nobody can move, and the generation still adopts for the admins, who read it", async () => {
    const { hubId, admin, vol1, vol2, observer: manager } = await hub(true)
    // A role manager who reads as an admin but claims nothing takes over, so the
    // responders group can lose every member.
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members', 'notes:read-all', 'settings:manage']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    await grantPending(hubId, admin)
    const sms = await groupId(hubId, SMS)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    // vol1, a responder and no admin, mints generation 2 for the waiting thread.
    await vol1.sync(hubId)
    await vol1.adoptThread(hubId, conv)
    await service.putThreadGeneration(conv, vol1.pubkey, vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers: [SMS, ADMINS] }))
    const { messageId } = await receive(hubId, contact, 'sealed to the responder\'s generation')
    expect((await headersOf(conv, messageId))[0]).toMatchObject({ hk: 2, epoch: 2 })

    await db.update(users).set({ active: false }).where(eq(users.pubkey, admin.pubkey))
    await appendSigned(hubId, manager, { type: 'role_revoke', user: admin.pubkey, bundle: 'role-hub-admin' })
    for (const v of [vol1, vol2]) await appendSigned(hubId, manager, { type: 'role_revoke', user: v.pubkey, bundle: 'role-volunteer' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    for (const p of manager.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.filter(p => p.kind !== 'user')) {
      await rotate(hubId, manager, { group: p.group }, p.reason)
    }
    await grantPending(hubId, manager)
    expect((await keys.chainView(hubId)).memberless.has(sms.group)).toBe(true)
    const [gen2Before] = (await keys.generations(conv)).filter(g => g.record.gen === 2)
    const smsHeader = gen2Before!.sealed.headers.find(h => h.rid === sms.group)!

    const pass = await rewrapPass(hubId, manager)
    const [gen2After] = (await keys.generations(conv)).filter(g => g.record.gen === 2)
    expect((await keys.generations(conv)).at(-1)!.record.gen).toBeGreaterThan(2)
    // The responders group's current epoch is memberless, so its stale header
    // has nowhere to be re-wrapped to: ruling 1 deletes it from the signed
    // generation, once the crate confirms the generation still adopts without
    // it (#4035 item 5). Its signed reader set still names the group, so a
    // later member gets it back by the ruling 4 add.
    expect(smsHeader.epoch).toBeLessThan(sms.epoch + 1)
    expect(gen2After!.sealed.headers.find(h => h.rid === sms.group)).toBeUndefined()
    expect(gen2After!.sealed.headers.length).toBeGreaterThan(0)
    expect(pass.deleted).toBeGreaterThanOrEqual(1)

    await freshSession(manager, hubId)
    expect(await manager.adoptThread(hubId, conv)).toContain(2)
    expect(await manager.read(hubId, conv, messageId)).toBe('sealed to the responder\'s generation')
  }, SCENARIO_MS * 2)

  it('the admin-header direction (#4034 review F1): no current admin holds the old admin epoch; the generation a responder signed keeps its admin header, and the responder still adopts it and reads', async () => {
    const { hubId, admin, vol1, observer: manager } = await hub(true)
    const bob = await makeClient('bob')
    await appendSigned(hubId, admin, bundle('role-manager', ['hubs:manage-members']))
    await appendSigned(hubId, admin, { type: 'role_grant', user: manager.pubkey, bundle: 'role-manager' })
    const admins0 = await groupId(hubId, ADMINS)
    const contact = sender()
    const { conversationId: conv } = await receive(hubId, contact, 'first')
    await vol1.sync(hubId)
    await vol1.adoptThread(hubId, conv)
    await service.putThreadGeneration(conv, vol1.pubkey, vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 2, readers: [SMS, ADMINS] }))
    const { messageId } = await receive(hubId, contact, 'on generation 2')
    expect((await headersOf(conv, messageId))[0]).toMatchObject({ hk: 2, epoch: 2 })

    // Every admin who held epoch 1 leaves; bob becomes the admin later.
    await db.update(users).set({ active: false }).where(eq(users.pubkey, admin.pubkey))
    await appendSigned(hubId, manager, { type: 'role_revoke', user: admin.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    for (const p of manager.call<{ pending: { group: string; kind: string; reason: string }[] }>('rotationPending', { hub: hubId }).pending.filter(p => p.kind !== 'user')) {
      await rotate(hubId, manager, { group: p.group }, p.reason)
    }
    await appendSigned(hubId, manager, { type: 'role_grant', user: bob.pubkey, bundle: 'role-hub-admin' })
    manager.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    await rotate(hubId, manager, { group: admins0.group }, 'first_member')
    await grantPending(hubId, manager)
    // vol1 mints generation 3, so generation 2 is an older, signed one.
    await vol1.sync(hubId)
    await vol1.adoptThread(hubId, conv)
    await service.putThreadGeneration(conv, vol1.pubkey, vol1.call<ThreadGeneration>('mintThread', { hub: hubId, thread: conv, gen: 3, readers: [SMS, ADMINS] }))
    const [gen2Before] = (await keys.generations(conv)).filter(g => g.record.gen === 2)
    const staleAdmin = gen2Before!.sealed.headers.find(h => h.rid === admins0.group)!
    expect(staleAdmin.epoch).toBeLessThan((await groupId(hubId, ADMINS)).epoch)

    const pass = await rewrapPass(hubId, manager)
    const [gen2After] = (await keys.generations(conv)).filter(g => g.record.gen === 2)
    expect(gen2After!.sealed.headers).toEqual(gen2Before!.sealed.headers)
    expect(pass.waiting).toBeGreaterThanOrEqual(1)

    await freshSession(vol1, hubId)
    expect(await vol1.adoptThread(hubId, conv)).toContain(2)
    expect(await vol1.read(hubId, conv, messageId)).toBe('on generation 2')
    // Without its admin header the generation still adopts for the responder:
    // its SIGNED reader set names admins, so a header the server withholds
    // changes nothing about who reads it (#4035).
    const smsOnly = { ...gen2After!, sealed: { ...gen2After!.sealed, headers: gen2After!.sealed.headers.filter(h => h.rid !== admins0.group) } }
    expect(vol1.call<{ gen: number }>('adoptThread', { hub: hubId, generation: smsOnly }).gen).toBe(2)
  }, SCENARIO_MS * 2)

  it('ruling 1 deletes only beside a header a current reader opens (#4034 review F3): a lapsed user-group header is not one', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(true)
    const FAX = 'conversations:claim-fax'
    await appendSigned(hubId, admin, bundle('role-fax', [FAX]))
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol1.pubkey, bundle: 'role-fax' })
    await rotate(hubId, admin, { kind: 'purpose', subject: `perm:${FAX}` }, 'create')
    const user2 = { kind: 'user' as const, subject: vol2.pubkey }
    await rotate(hubId, vol2, user2, 'create')
    await grantPending(hubId, admin)
    await grantPending(hubId, vol2)
    const fax = await groupId(hubId, { kind: 'purpose', subject: `perm:${FAX}` })
    const u2 = await groupId(hubId, user2)
    await admin.sync(hubId)
    const doc = { hub: hubId, typeRef: 'fax-note', doc: crypto.randomUUID(), schemaVersion: 1 }
    const sealed = admin.call<SealedTier>('sealTier', { doc, tier: 'summary', plaintextHex: Buffer.from('fax').toString('hex'), groups: [{ group: fax.group }, user2] })
    expect(sealed.headers.map(h => h.rid).sort()).toEqual([fax.group, u2.group].sort())
    await keys.putHeaders(db, doc, [sealed])

    // The fax group loses its last member, and vol2 leaves the hub: the fax
    // header is one nobody can move, and the only other header is a lapsed
    // group's, which no current reader opens.
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-fax' })
    await appendSigned(hubId, admin, { type: 'role_revoke', user: vol2.pubkey, bundle: 'role-volunteer' })
    await rotateAfterRemoval(hubId, admin)
    const view = await keys.chainView(hubId)
    expect(view.memberless.has(fax.group)).toBe(true)
    expect(view.lapsed.has(u2.group)).toBe(true)

    const pass = await rewrapPass(hubId, admin)
    expect(pass.deleted).toBe(0)
    expect((await keys.headersOf({ hub: hubId, typeRef: 'fax-note' }, [doc.doc])).get(doc.doc)!).toHaveLength(2)
    // The unmovable fax header is pending; the lapsed one is reported apart,
    // because nobody can act on it (F2a, #4035).
    expect(pass.waiting).toBeGreaterThanOrEqual(1)
    expect(pass.lapsed).toBeGreaterThanOrEqual(1)
  }, SCENARIO_MS * 2)
})

describe('a restore: no irreversible deletion while a group waits on a rotation, and none under the hold (#3729)', () => {
  /**
   * A fax group (vol1 its one member) whose epoch-1 header sits on a document
   * beside the `admin` header; then a rotation to epoch 2 and every grant of
   * the group lost, as a restore from a backup older than both loses them, and
   * the rotation replayed without grants. Epoch 2 is unheld, so the group
   * waits on its `restore` rotation — and its epoch-1 header looks like one
   * nobody can move, because the grant that held it went with the restore.
   */
  async function restoredFax() {
    const { hubId, admin, vol1 } = await hub(true)
    const FAX = 'conversations:claim-fax'
    await appendSigned(hubId, admin, bundle('role-fax', [FAX]))
    await appendSigned(hubId, admin, { type: 'role_grant', user: vol1.pubkey, bundle: 'role-fax' })
    await rotate(hubId, admin, { kind: 'purpose', subject: `perm:${FAX}` }, 'create')
    await grantPending(hubId, admin)
    const fax = await groupId(hubId, { kind: 'purpose', subject: `perm:${FAX}` })
    await admin.sync(hubId)
    const doc = { hub: hubId, typeRef: 'fax-note', doc: crypto.randomUUID(), schemaVersion: 1 }
    const sealed = admin.call<SealedTier>('sealTier', { doc, tier: 'summary', plaintextHex: Buffer.from('fax').toString('hex'), groups: [ADMINS, { group: fax.group }] })
    await keys.putHeaders(db, doc, [sealed])
    // The rotation to epoch 2, then the restore that loses it and the group's grants.
    const before = (await chain.head(db, hubId))!
    admin.call('loadHub', { chain: await keys.chainInput(db, hubId) })
    const lost = admin.call<V2Rotation>('rotateGroup', { hub: hubId, signerUserHead: admin.head, target: { group: fax.group }, reason: 'restore' })
    await chain.append(hubId, lost.link, { grants: lost.grants })
    await db.execute(sql`DELETE FROM hub_chain_links WHERE hub_id = ${hubId} AND seq > ${before.seq}`)
    await db.delete(groupGrants).where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.groupId, fax.group)))
    // vol1's device replays the lost rotation (any member may: #3729 rule 1).
    await chain.append(hubId, lost.link, { caller: vol1.pubkey, replay: true })
    return { hubId, admin, vol1, fax, doc }
  }

  it('the stale header of a group awaiting its restore rotation is blocked and counted, never deleted by ruling 1', async () => {
    const { hubId, admin, fax, doc } = await restoredFax()
    const view = await keys.chainView(hubId)
    expect(view.unheld.has(fax.group)).toBe(true)
    const page = await keys.headerWork(hubId, admin.pubkey)
    const docs = page.cursor === 't:' ? page : null
    expect(docs).not.toBeNull()
    expect(page.deleted).toBe(0)
    expect(page.waiting).toBe(1)
    const left = (await keys.headersOf({ hub: hubId, typeRef: 'fax-note' }, [doc.doc])).get(doc.doc)!
    expect(left.map(h => h.rid).sort()).toEqual([(await groupId(hubId, ADMINS)).group, fax.group].sort())
  }, SCENARIO_MS)

  it('under the restore hold the pass runs nowhere, and a new hub link is refused while a replay is taken', async () => {
    const { hubId, admin, vol1 } = await hub(true)
    await db.update(hubs).set({ restoreHoldUntil: new Date(Date.now() + 3_600_000) }).where(eq(hubs.id, hubId))
    expect(await keys.headerWork(hubId, admin.pubkey).catch(e => e)).toMatchObject({ status: 423, code: 'restore_hold' })
    // A new link, by its own signer, is refused: an offline admin device's job would fork the hub.
    const head = (await chain.head(db, hubId))!
    const link = signHubLinkMock({ hub: hubId, seq: head.seq + 1, prevHash: head.hash, signerUser: admin.pubkey, signerUserHead: admin.head, body: { type: 'role_revoke', user: vol1.pubkey, bundle: 'role-volunteer' } }, admin.seedHex)
    expect(await chain.append(hubId, link, { caller: admin.pubkey }).catch(e => e)).toMatchObject({ status: 423, code: 'restore_hold' })
    expect(await chain.head(db, hubId)).toEqual(head)
    // The same link as a replay (one a restore lost) is taken, by any member.
    await chain.append(hubId, link, { caller: vol1.pubkey, replay: true })
    expect((await chain.head(db, hubId))!.seq).toBe(head.seq + 1)
    // Rule 8 through the hold: a caller's message and the reply a responder's
    // app sends as carrier plaintext (its own seal refused while the hub is
    // behind) are both stored, sealed by the server, and read by the responder.
    const contact = sender()
    const { conversationId: conv, messageId: inbound } = await receive(hubId, contact, 'is anyone there?')
    const reply = await service.addMessage({
      conversationId: conv, direction: 'outbound', authorPubkey: vol1.pubkey, content: { format: CRYPTO_FORMAT_V2, plaintext: 'yes, we are here' },
    })
    await vol1.sync(hubId)
    expect(await vol1.read(hubId, conv, inbound)).toBe('is anyone there?')
    expect(await vol1.read(hubId, conv, reply.id)).toBe('yes, we are here')
    // A lapsed hold holds nothing.
    await db.update(hubs).set({ restoreHoldUntil: new Date(Date.now() - 1_000) }).where(eq(hubs.id, hubId))
    expect((await keys.headerWork(hubId, admin.pubkey)).items).toBeDefined()
  }, SCENARIO_MS)

  /** Put `hubId` on a restore hold as the playbook does: until `until`, recording the restored head. */
  async function restoreHold(hubId: string, until: Date): Promise<ChainHead> {
    const restored = (await chain.head(db, hubId))!
    await db.update(hubs).set({ restoreHoldUntil: until, restoreHeadSeq: restored.seq, restoreBehindSeq: null }).where(eq(hubs.id, hubId))
    return restored
  }

  /** A role link `admin` signs onto `hubId`'s current head: a link a restore can lose. */
  async function adminLink(hubId: string, admin: Client, target: Client): Promise<HubChainLink> {
    const head = (await chain.head(db, hubId))!
    return signHubLinkMock({ hub: hubId, seq: head.seq + 1, prevHash: head.hash, signerUser: admin.pubkey, signerUserHead: admin.head, body: { type: 'role_revoke', user: target.pubkey, bundle: 'role-volunteer' } }, admin.seedHex)
  }

  const HOUR = 3_600_000

  it('no lift before a link past the restored head is back; once one is, any device that has read it lifts (the anchor is a weak, honest-device check)', async () => {
    const { hubId, admin, vol1 } = await hub(false)
    const restored = await restoreHold(hubId, new Date(Date.now() + HOUR))
    // The offline device's first read moves its anchor only TO the restored
    // head, and its head matches the server's: neither is past the restored head.
    expect(await chain.liftRestoreHold(hubId, restored, restored)).toEqual({ kind: 'anchor_not_past', restoredSeq: restored.seq })
    expect(await chain.liftRestoreHold(hubId, restored, { seq: 1, hash: (await chain.read(hubId, 1, 1)).links[0].entryHash })).toMatchObject({ kind: 'anchor_not_past' })
    expect(await restoreHoldUntil(db, hubId)).not.toBeNull()
    // A device that held the lost link replays it.
    const lost = await adminLink(hubId, admin, vol1)
    await chain.append(hubId, lost, { caller: vol1.pubkey, replay: true, heldSeq: lost.seq })
    const current = { seq: lost.seq, hash: lost.entryHash }
    // The head moved under a device that verified the restored head.
    expect(await chain.liftRestoreHold(hubId, restored, current)).toMatchObject({ kind: 'head_moved', head: current })
    // An anchor at the replayed seq but of another history is not on the chain.
    expect(await chain.liftRestoreHold(hubId, current, { seq: lost.seq, hash: 'ee'.repeat(32) })).toMatchObject({ kind: 'anchor_not_past' })
    // Still the restored head as its pre-read anchor: refused.
    expect(await chain.liftRestoreHold(hubId, current, restored)).toMatchObject({ kind: 'anchor_not_past' })
    // An anchor past the restored head that the server holds: the device
    // that held it — or one offline since the backup, once it has read the
    // replayed chain (every read moves the anchor to the server's head). What
    // protects a device that holds lost links and has not replayed yet is the
    // hold's time, not this check.
    expect(await chain.liftRestoreHold(hubId, current, current)).toEqual({ kind: 'lifted', wasHeld: true, head: current })
    expect(await restoreHoldUntil(db, hubId)).toBeNull()
    const [row] = await db.select({ until: hubs.restoreHoldUntil, restoredSeq: hubs.restoreHeadSeq, behindSeq: hubs.restoreBehindSeq }).from(hubs).where(eq(hubs.id, hubId))
    expect(row).toEqual({ until: null, restoredSeq: null, behindSeq: null })
  }, SCENARIO_MS)

  const behindSeq = async (hubId: string) =>
    (await db.select({ behindSeq: hubs.restoreBehindSeq }).from(hubs).where(eq(hubs.id, hubId)))[0]?.behindSeq ?? null

  it('an unverified replay records nothing, whatever head it claims, and the hold lapses at its time', async () => {
    const { hubId, admin, vol1 } = await hub(false)
    const restored = await restoreHold(hubId, new Date(Date.now() + HOUR))
    // Any member can post a replay the crate refuses — here signed with the
    // wrong key — claiming a head near the top of the seq range: it moves
    // nothing, so it cannot keep the hub held until the operator ends it.
    const first = await adminLink(hubId, admin, vol1)
    const forged = signHubLinkMock({ hub: hubId, seq: first.seq, prevHash: first.prevHash, signerUser: admin.pubkey, signerUserHead: admin.head, body: first.body }, vol1.seedHex)
    expect(await chain.append(hubId, forged, { caller: vol1.pubkey, replay: true, heldSeq: 2_147_483_647 }).catch(e => e)).toBeInstanceOf(Error)
    // Nor does one at a position the chain does not have.
    const farAhead = signHubLinkMock({ hub: hubId, seq: first.seq + 40, prevHash: first.entryHash, signerUser: admin.pubkey, signerUserHead: admin.head, body: first.body }, admin.seedHex)
    expect(await chain.append(hubId, farAhead, { caller: vol1.pubkey, replay: true, heldSeq: 2_000_000_000 }).catch(e => e)).toBeInstanceOf(Error)
    expect(await chain.head(db, hubId)).toEqual(restored)
    expect(await behindSeq(hubId)).toBeNull()
    await db.update(hubs).set({ restoreHoldUntil: new Date(Date.now() - 1_000) }).where(eq(hubs.id, hubId))
    expect(await restoreHoldUntil(db, hubId)).toBeNull()
    expect(await chain.liftRestoreHold(hubId, restored, restored)).toEqual({ kind: 'lifted', wasHeld: false, head: restored })
  }, SCENARIO_MS)

  it('the hold neither lapses nor lifts while a device has replayed a link the server lacks, a verified replay the server refused included', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(false)
    const restored = await restoreHold(hubId, new Date(Date.now() + HOUR))
    await db.update(hubs).set({ restoreHoldUntil: new Date(Date.now() - 1_000) }).where(eq(hubs.id, hubId))
    // Its time has passed and nobody replayed anything: it has lapsed.
    expect(await restoreHoldUntil(db, hubId)).toBeNull()
    await db.update(hubs).set({ restoreHoldUntil: new Date(Date.now() + HOUR) }).where(eq(hubs.id, hubId))
    // A replay the crate verifies but the server then refuses (a replay
    // carries no grants) is recorded all the same: the server lacks it.
    const first = await adminLink(hubId, admin, vol1)
    const refused = await chain.append(hubId, first, { caller: vol1.pubkey, replay: true, heldSeq: first.seq, grants: [{} as never] }).catch(e => e)
    expect(refused).toMatchObject({ code: 'grant_wrong_link' })
    expect(await chain.head(db, hubId)).toEqual(restored)
    expect(await behindSeq(hubId)).toBe(first.seq)
    await db.update(hubs).set({ restoreHoldUntil: new Date(Date.now() - 1_000) }).where(eq(hubs.id, hubId))
    // Its time has passed, but the server is behind: still held everywhere, and no lift.
    expect(await restoreHoldUntil(db, hubId)).not.toBeNull()
    expect((await heldHubIds(db, [hubId])).has(hubId)).toBe(true)
    expect(await keys.headerWork(hubId, admin.pubkey).catch(e => e)).toMatchObject({ status: 423, code: 'restore_hold' })
    expect(await chain.liftRestoreHold(hubId, restored, restored)).toEqual({ kind: 'chain_behind', behindSeq: first.seq, head: restored })
    // A device holding two lost links replays the first and stops: still behind.
    await chain.append(hubId, first, { caller: vol1.pubkey, replay: true, heldSeq: first.seq + 1 })
    const head = { seq: first.seq, hash: first.entryHash }
    expect(await restoreHoldUntil(db, hubId)).not.toBeNull()
    expect(await chain.liftRestoreHold(hubId, head, head)).toEqual({ kind: 'chain_behind', behindSeq: first.seq + 1, head })
    // Once the server holds every link a device said it holds, the lapsed hold holds nothing.
    const second = await adminLink(hubId, admin, vol2)
    await chain.append(hubId, second, { caller: vol1.pubkey, replay: true, heldSeq: second.seq })
    expect(await restoreHoldUntil(db, hubId)).toBeNull()
    expect((await heldHubIds(db, [hubId])).size).toBe(0)
    // And a replay after the hold lapsed — a verified one, claiming more —
    // puts no hub back on hold.
    const third = signHubLinkMock({ hub: hubId, seq: second.seq + 1, prevHash: second.entryHash, signerUser: admin.pubkey, signerUserHead: admin.head, body: { type: 'role_grant', user: vol1.pubkey, bundle: 'role-volunteer' } }, admin.seedHex)
    await chain.append(hubId, third, { caller: vol1.pubkey, replay: true, heldSeq: third.seq + 5 })
    expect(await restoreHoldUntil(db, hubId)).toBeNull()
    expect(await behindSeq(hubId)).toBe(second.seq)
  }, SCENARIO_MS)

  it('a lift waits for an append holding the chain lock, and then sees the head it moved', async () => {
    const { hubId, admin, vol1, vol2 } = await hub(false)
    const restored = await restoreHold(hubId, new Date(Date.now() + HOUR))
    const pastRestored = await adminLink(hubId, admin, vol1)
    // Make the anchor check pass on its own: the lift below names a link past the restored head.
    await chain.append(hubId, pastRestored, { caller: vol1.pubkey, replay: true, heldSeq: pastRestored.seq })
    const verified = { seq: pastRestored.seq, hash: pastRestored.entryHash }
    const next = await adminLink(hubId, admin, vol2)
    // An append holds the chain lock and has written its link, not yet committed.
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const inFlight = new Promise<void>(resolve => { entered = resolve })
    const append = db.transaction(async (tx) => {
      await chain.appendInTx(tx as never, hubId, next, { caller: vol1.pubkey, replay: true })
      entered()
      await gate
    })
    await inFlight
    const lift = chain.liftRestoreHold(hubId, verified, verified)
    // The lift must be waiting on the chain lock, never done: a lift that read
    // the head outside it would see the uncommitted append's old head and clear.
    const blocked = (async () => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const rows = await db.execute(sql`
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND objid::text::bigint = (hashtext(${hubChainLockKey(hubId)})::bigint & 4294967295)
          LIMIT 1`)
        if ([...rows].length > 0) return 'blocked' as const
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return 'never waited' as const
    })()
    const first = await Promise.race([lift.then(() => 'settled' as const), blocked])
    release()
    await append
    expect(first).toBe('blocked')
    expect(await lift).toMatchObject({ kind: 'head_moved', head: { seq: next.seq, hash: next.entryHash } })
    expect(await restoreHoldUntil(db, hubId)).not.toBeNull()
    expect(restored.seq).toBeLessThan(verified.seq)
  }, SCENARIO_MS)
})
