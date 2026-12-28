/**
 * v2 files (#3245, files spec #3007 §9 "at the server boundary"), against a real
 * database, an in-memory bucket and the real crate on both sides: the clients'
 * seals are the crate's own keyring (`mockClientCall`), and the server's layout,
 * Merkle root and signature checks run through `ffi_file`.
 *
 * - the header guard: a file tier sealed to anyone but the parent's declared
 *   readers is refused, as is a summary hash that is not the summary blob's;
 * - the upload protocol: idempotent segments (same bytes a no-op, different bytes
 *   409), out-of-range and wrong-length segments refused, complete a
 *   compare-and-set that needs every segment and a valid uploader signature;
 * - access: a member of the parent's readers reads it, nobody else does;
 * - quota and per-file maximum are 413s, never truncation;
 * - deletion leaves NOTHING under the prefix, proved by listing the bucket: a
 *   file, its parent, its hub, and a stale pending upload;
 * - the format-2 switch: off by default, when init is refused
 *   `format_not_enabled` through the real routes and stores nothing, while a
 *   format-1 upload runs to completion. Every other test here turns it on.
 *
 * Needs DATABASE_URL (a per-run database, #2912). MUST run under `bun test`.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { DEFAULT_PG_POOL_ACQUIRE_TIMEOUT_MS, DEFAULT_PG_POOL_SIZE, closeDatabase, createDatabase, openDatabase } from '../../db'
import { auditLog, conversations, envelopeRevocationJobs, files as format1Files, hubSettings, hubs, sealedDocumentHeaders, sealedFileTombstones, sealedFiles, sigchainLinks, users } from '../../db/schema'
import { createServices } from '../../services'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainService } from '../../services/hub-chain'
import { GroupKeysService, V2RejectedError } from '../../services/group-keys'
import { ConversationsService } from '../../services/conversations'
import { SealedFilesService } from '../../services/sealed-files'
import { ServiceError, serviceErrorBody } from '../../services/service-error'
import { hubContext } from '../../middleware/hub'
import filesRoutes from '../../routes/files'
import sealedFilesRoutes from '../../routes/sealed-files'
import uploadsRoutes from '../../routes/uploads'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { messagingContactHash } from '../../lib/messaging-contact-hash'
import { fileServerCall, v2ServerCallJson } from '@llamenos/crypto/ffi'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { bundlePermsHashMock, newHubGenesisMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink } from '@protocol/schemas/hub-chain'
import { respondersGroup, threadReadersFor, type GroupGrant, type GroupRef, type SealedTier, type V2Rotation, type V2ServerSealForRequest } from '@protocol/schemas/sealed'
import { filePrefix, hubPrefix, initSealedFileBodySchema, sealedFileResponseSchema, segmentKey, type InitSealedFileBody } from '@protocol/schemas/sealed-files'
import type { AppEnv, BlobStorage } from '../../types'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions, resolvePermissions, type Role } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { silentObjectStore } from '../helpers/silent-object-store'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db)
const keys = new GroupKeysService(db)
const chain = new HubChainService(db, keys)
const conversationsService = new ConversationsService(db, 'b'.repeat(64), keys)

/** An in-memory bucket with the production adapter's surface. */
function memoryBucket(): BlobStorage & { keys(): string[] } {
  const m = new Map<string, Uint8Array<ArrayBuffer>>()
  return {
    async put(key, body) { m.set(key, new Uint8Array(body as Uint8Array<ArrayBuffer>)) },
    async get(key) {
      const v = m.get(key)
      return v ? { body: new Response(v).body!, size: v.length, arrayBuffer: async () => v.buffer as ArrayBuffer } : null
    },
    async delete(key) { m.delete(key) },
    async list(prefix, opts) {
      const all = [...m.keys()].filter(k => k.startsWith(prefix)).sort()
      const limit = opts?.limit ?? 1000
      return { objects: all.slice(0, limit).map(key => ({ key, size: m.get(key)!.length, lastModified: new Date() })), nextCursor: undefined }
    },
    keys: () => [...m.keys()],
  }
}
const bucket = memoryBucket()
// The format-2 switch is off by default; these tests are of what it turns on.
const files = new SealedFilesService(db, keys, bucket, { format2Files: true })

const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  if (createdHubs.length > 0) {
    await db.delete(auditLog).where(inArray(auditLog.hubId, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
    await db.delete(sealedFiles).where(inArray(sealedFiles.hubId, createdHubs))
    await db.delete(sealedFileTombstones).where(inArray(sealedFileTombstones.hubId, createdHubs))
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

/** The pending-grant job of `granter`'s app: grant every epoch it holds to every member device that lacks it. */
async function grantPending(hubId: string, granter: Client): Promise<void> {
  granter.call('loadHub', { chain: await keys.chainInput(db, hubId) })
  const { grants } = granter.call<{ grants: GroupGrant[] }>('pendingGrants', { hub: hubId, existing: await keys.grantIndex(hubId) })
  if (grants.length > 0) await keys.putGrants(hubId, granter.pubkey, grants)
}


const SCENARIO_MS = 30_000
const SMS = respondersGroup('sms')
const ADMINS: GroupRef = { kind: 'purpose', subject: 'admin' }
const lp = (s: string) => { const b = new TextEncoder().encode(s); return new Uint8Array([b.length >> 8, b.length & 255, ...b]) }
const concat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length } return o }

async function hub() {
  const [admin, vol] = await Promise.all(['admin', 'vol'].map(makeClient))
  const hubId = crypto.randomUUID()
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id: hubId, name: `files ${hubId}`, slug: `files-${hubId}`, status: 'active', timezone: 'UTC', createdBy: admin.pubkey, createdAt: now, updatedAt: now },
    { pubkey: admin.pubkey, genesis: newHubGenesisMock(hubId, admin.seedHex, admin.head, ['role-hub-admin']) },
  )
  createdHubs.push(hubId)
  await appendSigned(hubId, admin, bundle('role-hub-admin', rolePerms('role-hub-admin')))
  await appendSigned(hubId, admin, bundle('role-volunteer', rolePerms('role-volunteer')))
  await appendSigned(hubId, admin, { type: 'role_grant', user: vol.pubkey, bundle: 'role-volunteer' })
  for (const target of [ADMINS, { kind: 'purpose' as const, subject: 'members' }, SMS]) await rotate(hubId, admin, target, 'create')
  await grantPending(hubId, admin)
  for (const c of [admin, vol]) await c.sync(hubId)
  return { hubId, admin, vol }
}

/**
 * What a client sends at init for a file of `plaintextSize` bytes, sealed by
 * `client` to `groups`. The file tier, its prefix and its Padmé layout come from
 * the crate's own file mint (`fileSealStream`): a host's `sealTier` refuses the
 * `file` tier, whose plaintext is the content key.
 */
function initBody(hubId: string, client: Client, parent: InitSealedFileBody['parent'], groups: GroupRef[], plaintextSize: number, fileId = bytesToHex(randomBytes(16))): InitSealedFileBody {
  const summary = client.call<SealedTier>('sealTier', {
    doc: { hub: hubId, typeRef: 'file', doc: fileId, schemaVersion: 1 },
    tier: 'summary',
    plaintextHex: bytesToHex(new TextEncoder().encode('{"name":"door.jpg"}')),
    groups,
    threads: [],
  })
  const minted = client.call<{ file: SealedTier; prefix: string; paddedSize: number; segments: number }>('fileSealStream', {
    hub: hubId, file: fileId, plaintextSize, groups, threads: [],
  })
  return {
    fileId, parent, cryptoFormat: 2, segments: minted.segments, paddedSize: minted.paddedSize, prefix: minted.prefix, summary, file: minted.file,
    summaryHash: bytesToHex(sha256(hexToBytes(summary.blob))),
  }
}

/** The ciphertext lengths the layout fixes: opaque random bytes of exactly that length stand in for sealed segments (the server holds no key and checks length, hash, root and signature). */
function segmentBytes(paddedSize: number, segments: number): Uint8Array[] {
  const MIB = 1 << 20
  return Array.from({ length: segments }, (_, i) => {
    // `crypto.getRandomValues` takes at most 64 KiB a call.
    const out = new Uint8Array(Math.min(MIB, paddedSize - i * MIB) + 16)
    for (let o = 0; o < out.length; o += 65536) crypto.getRandomValues(out.subarray(o, o + 65536))
    return out
  })
}

/** The uploader's signature, built independently of the crate from the spec's message. */
async function sign(client: Client, hubId: string, fileId: string, body: InitSealedFileBody, segs: Uint8Array[]): Promise<string> {
  const { root } = fileServerCall('merkleRoot', { segmentHashes: segs.map(s => bytesToHex(sha256(s))) })
  const msg = concat(new TextEncoder().encode('llamenos:v2-file-sig:v1'), new Uint8Array([0]), lp(hubId), lp(fileId), hexToBytes(root), hexToBytes(body.summaryHash))
  return bytesToHex(ed25519.sign(msg, client.signingSeed))
}

async function upload(hubId: string, client: Client, body: InitSealedFileBody, segs = segmentBytes(body.paddedSize, body.segments)) {
  await files.init(hubId, client.pubkey, body)
  for (const [i, s] of segs.entries()) await files.putSegment(hubId, body.fileId, client.pubkey, i, s)
  return files.complete(hubId, body.fileId, client.pubkey, client.pubkey, await sign(client, hubId, body.fileId, body, segs))
}

const refusal = async (p: Promise<unknown>) => p.then(() => 'accepted', (e: unknown) => e instanceof V2RejectedError ? e.code ?? e.message : e instanceof ServiceError ? `${e.status}:${e.code ?? ''}` : String(e))
/** Age a file's segment-write deadline, as time passing does: its tombstone is collectable at once. */
const finishedWriting = (fileId: string) => db.update(sealedFiles).set({ writesUntil: new Date(Date.now() - 1000) }).where(eq(sealedFiles.id, fileId))
const listed = async (prefix: string) => (await bucket.list(prefix)).objects.map(o => o.key)

describe('v2 files at the server boundary', () => {
  it('uploads, completes and serves a three-segment file to the parent\'s readers only', async () => {
    const { hubId, admin, vol } = await hub()
    const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 2_621_440)
    // The crate's Padmé layout of 2.5 MiB: exactly that, in three segments.
    expect([body.paddedSize, body.segments]).toEqual([2_621_440, 3])
    const padded = body.paddedSize
    const done = await upload(hubId, admin, body)
    expect(done.row.status).toBe('complete')
    expect(done.row.merkleRoot).toHaveLength(64)
    expect(done.received).toEqual([0, 1, 2])
    expect(await listed(filePrefix(hubId, body.fileId))).toEqual([0, 1, 2].map(i => segmentKey(hubId, body.fileId, i)))
    // The row carries no name, type or true size, and its headers go to the declared group.
    const res = await files.responseFor(done, admin.pubkey)
    expect(Object.keys(res)).not.toContain('name')
    expect(res.file.headers.map(h => h.hk)).toEqual([1])
    expect(await files.callerReads(done.row, admin.pubkey)).toBe(true)
    expect(await files.callerReads(done.row, vol.pubkey)).toBe(false)
    // A volunteer is not a reader of the admin group: no read, and a complete file serves segments.
    expect((await files.readSegment(hubId, body.fileId, 2)).size).toBe(padded - 2 * (1 << 20) + 16)
  }, SCENARIO_MS)

  it('never lets a host open or choose a file tier\'s key: only the crate\'s file mint seals one', async () => {
    const { hubId, admin } = await hub()
    const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    const doc = { hub: hubId, typeRef: 'file', doc: body.fileId, schemaVersion: 1 }
    // The minting device holds the admin epoch, so only the refusal stands between it and the key.
    expect(() => admin.call('openTier', { format: 2, doc, tier: 'file', blob: body.file.blob, headers: body.file.headers })).toThrow(/^file_key_not_host_readable:/)
    expect(() => admin.call('sealTier', { doc, tier: 'file', plaintextHex: '07'.repeat(32), groups: [ADMINS], threads: [] })).toThrow(/^file_key_not_host_sealable:/)
    // The summary tier, sealed by the same host route, still opens.
    expect(admin.call<{ plaintextHex: string }>('openTier', { format: 2, doc, tier: 'summary', blob: body.summary.blob, headers: body.summary.headers }).plaintextHex)
      .toBe(bytesToHex(new TextEncoder().encode('{"name":"door.jpg"}')))
    // And the server's sealFor refuses it too.
    expect(await refusal(keys.sealFor(hubId, doc, 'file' as never, new Uint8Array(32), { groups: [ADMINS] }))).toBe('file_key_not_host_sealable')
    // As its request's type says: `tsc` fails here if the type admits the tier again.
    const typeAdmitsFile: 'file' extends V2ServerSealForRequest['tier'] ? true : false = false
    expect(typeAdmitsFile).toBe(false)
  }, SCENARIO_MS)

  it('serves a reader only the headers of their own groups', async () => {
    const { hubId, admin, vol } = await hub()
    const conv = await conversationsService.handleIncoming(
      { channelType: 'sms', externalId: `ext-${crypto.randomUUID()}`, senderIdentifier: '+15550002222', body: 'hi', timestamp: new Date().toISOString() },
      messagingContactHash('+15550002222', hubId, 'f'.repeat(64)),
      hubId,
    )
    const readers = threadReadersFor('sms', null)
    const done = await upload(hubId, admin, initBody(hubId, admin, { kind: 'conversation', conversationId: conv.conversationId }, readers, 100))
    const groups = (await keys.currentEpochs(hubId)).groups
    const idOf = (ref: GroupRef) => {
      const g = groups.find(g => 'kind' in ref && g.kind === ref.kind && g.subject === ref.subject)
      if (!g) throw new Error(`no group ${JSON.stringify(ref)} on the chain`)
      return g.group
    }
    const [smsId, adminId] = [idOf(SMS), idOf(ADMINS)]
    // Stored: one header per declared group, on each tier.
    expect(done.headers.filter(h => h.tier === 8).map(h => h.rid).sort()).toEqual([smsId, adminId].sort())
    for (const [who, client] of [['admin', admin], ['vol', vol]] as const) {
      const mine = await keys.memberGroupIds(hubId, client.pubkey)
      const res = await files.responseFor(done, client.pubkey)
      for (const tier of [res.summary, res.file]) {
        expect(tier.headers.length, `${who} gets a header`).toBeGreaterThan(0)
        expect(tier.headers.every(h => h.hk === 1 && mine.has(h.rid)), `${who} gets only their own groups' headers`).toBe(true)
      }
    }
    // The volunteer reads through the responders group and is not in admin: the admin header is not theirs.
    expect((await keys.memberGroupIds(hubId, vol.pubkey)).has(adminId)).toBe(false)
    expect((await files.responseFor(done, vol.pubkey)).file.headers.map(h => h.rid)).toEqual([smsId])
  }, SCENARIO_MS)

  it('deletes a pending upload only while it is pending: a completion in between wins', async () => {
    const { hubId, admin } = await hub()
    // The uploader's DELETE (or the collector) decided on `pending`; the upload completed first.
    const raced = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    await upload(hubId, admin, raced)
    expect(await files.deleteFile(hubId, raced.fileId, 'pending')).toBe(false)
    expect((await files.find(hubId, raced.fileId)).row.status).toBe('complete')
    expect(await listed(filePrefix(hubId, raced.fileId))).toEqual([segmentKey(hubId, raced.fileId, 0)])

    // The collector selects a stale pending upload; it completes before the collector reaches it.
    const stale = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    const segs = segmentBytes(stale.paddedSize, stale.segments)
    await files.init(hubId, admin.pubkey, stale)
    for (const [i, seg] of segs.entries()) await files.putSegment(hubId, stale.fileId, admin.pubkey, i, seg)
    await db.update(sealedFiles).set({ createdAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(sealedFiles.id, stale.fileId))
    const signature = await sign(admin, hubId, stale.fileId, stale, segs)
    const realDelete = files.deleteFile.bind(files)
    files.deleteFile = async (h, id, from) => {
      if (id === stale.fileId) await files.complete(hubId, stale.fileId, admin.pubkey, admin.pubkey, signature)
      return realDelete(h, id, from)
    }
    try {
      expect((await files.collect()).stale).toBe(0)
    } finally {
      files.deleteFile = realDelete
    }
    expect((await files.find(hubId, stale.fileId)).row.status).toBe('complete')
    expect(await listed(filePrefix(hubId, stale.fileId))).toEqual([segmentKey(hubId, stale.fileId, 0)])

    // A files manager's delete (no status decided on) still removes a complete file.
    expect(await files.deleteFile(hubId, raced.fileId)).toBe(true)
    expect(await listed(filePrefix(hubId, raced.fileId))).toEqual([])
  }, SCENARIO_MS)

  it('leaves a file deleting, for a later retry, when the store keeps listing what it acknowledged deleting', async () => {
    const { hubId, admin } = await hub()
    const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    await upload(hubId, admin, body)
    // A store whose deletes are acknowledged and not performed.
    const lying = new SealedFilesService(db, keys, { ...bucket, delete: async () => {} }, { format2Files: true })
    expect(await refusal(lying.deleteFile(hubId, body.fileId))).toMatch(/acknowledged deleting/)
    const [row] = await db.select().from(sealedFiles).where(eq(sealedFiles.id, body.fileId))
    expect(row?.status).toBe('deleting')
    expect(await listed(filePrefix(hubId, body.fileId))).toHaveLength(1)
    // The collector over a store that does delete finishes it.
    expect((await files.collect()).resumed).toBeGreaterThanOrEqual(1)
    expect(await listed(filePrefix(hubId, body.fileId))).toEqual([])
    expect(await db.select().from(sealedFiles).where(eq(sealedFiles.id, body.fileId))).toEqual([])
  }, SCENARIO_MS)

  it('refuses every write the header guard and layout checks name', async () => {
    const { hubId, admin, vol } = await hub()
    const a = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    // Sealed to a group the parent does not declare.
    const wrongReaders = initBody(hubId, admin, { kind: 'entity_field' }, [{ kind: 'purpose', subject: 'members' }], 100)
    expect(await refusal(files.init(hubId, admin.pubkey, wrongReaders))).toBe('reader_not_declared')
    // A padded size that is not a Padmé length (105), and a count that does not cover it.
    expect(await refusal(files.init(hubId, admin.pubkey, { ...a, paddedSize: 105 }))).toBe('layout_mismatch')
    expect(await refusal(files.init(hubId, admin.pubkey, { ...a, segments: 2 }))).toBe('layout_mismatch')
    // A summary hash that is not the summary blob's.
    expect(await refusal(files.init(hubId, admin.pubkey, { ...a, summaryHash: '00'.repeat(32) }))).toBe('summary_hash_mismatch')
    // The summary and file tiers swapped.
    expect(await refusal(files.init(hubId, admin.pubkey, { ...a, summary: a.file, file: a.summary }))).toBe('tier_mismatch')
    // A conversation parent of another hub is a 404, not a guess.
    expect(await refusal(files.init(hubId, admin.pubkey, { ...a, parent: { kind: 'conversation', conversationId: crypto.randomUUID() } }))).toBe('404:')
    // And nothing was stored by any refusal.
    expect(await db.select().from(sealedFiles).where(eq(sealedFiles.hubId, hubId))).toEqual([])
    await files.init(hubId, admin.pubkey, a)
    expect(await refusal(files.init(hubId, vol.pubkey, a))).toBe('409:file_exists')
  }, SCENARIO_MS)

  it('takes segments idempotently, and refuses a conflict, a wrong length and an index outside the layout', async () => {
    const { hubId, admin, vol } = await hub()
    const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 2_621_440)
    await files.init(hubId, admin.pubkey, body)
    const segs = segmentBytes(body.paddedSize, body.segments)
    const first = await files.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!)
    expect(first.duplicate).toBe(false)
    expect((await files.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!)).duplicate).toBe(true)
    expect(await refusal(files.putSegment(hubId, body.fileId, admin.pubkey, 0, segmentBytes(body.paddedSize, body.segments)[0]!))).toBe('409:segment_conflict')
    expect(await refusal(files.putSegment(hubId, body.fileId, admin.pubkey, 3, segs[0]!))).toBe('400:segment_out_of_range')
    expect(await refusal(files.putSegment(hubId, body.fileId, admin.pubkey, 1, segs[2]!))).toBe('400:segment_length')
    expect(await refusal(files.putSegment(hubId, body.fileId, vol.pubkey, 1, segs[1]!))).toBe('403:')
    // The received set counts each index once however often it is re-sent.
    expect((await files.find(hubId, body.fileId)).received).toEqual([0])
    // Complete needs every segment.
    expect(await refusal(files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, '00'.repeat(64)))).toBe('409:upload_incomplete')
    // A pending file serves nothing.
    expect(await refusal(files.readSegment(hubId, body.fileId, 0))).toBe('409:upload_incomplete')
  }, SCENARIO_MS)

  it('completes only with the uploader\'s signature over the root and the summary, and only once', async () => {
    const { hubId, admin, vol } = await hub()
    const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    // padme(100) = 104, one segment.
    expect([body.paddedSize, body.segments]).toEqual([104, 1])
    const segs = segmentBytes(body.paddedSize, body.segments)
    await files.init(hubId, admin.pubkey, body)
    await files.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!)
    const good = await sign(admin, hubId, body.fileId, body, segs)
    // A signature by a different device key, over another file, or over another root.
    expect(await refusal(files.complete(hubId, body.fileId, admin.pubkey, vol.pubkey, good))).toBe('signature_invalid')
    expect(await refusal(files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, await sign(admin, hubId, 'ab'.repeat(16), body, segs)))).toBe('signature_invalid')
    expect(await refusal(files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, await sign(admin, hubId, body.fileId, body, segmentBytes(body.paddedSize, body.segments))))).toBe('signature_invalid')
    expect(await refusal(files.complete(hubId, body.fileId, vol.pubkey, vol.pubkey, good))).toBe('403:')
    expect((await files.find(hubId, body.fileId)).row.status).toBe('pending')
    const done = await files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, good)
    expect(done.row.status).toBe('complete')
    expect(done.row.uploaderDevice).toBe(admin.pubkey)
    // Concurrent completes: one transition, the same answer for both.
    const again = await Promise.all([1, 2].map(() => files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, good)))
    expect(again.every(r => r.row.status === 'complete' && r.row.merkleRoot === done.row.merkleRoot)).toBe(true)
    // A complete file is immutable.
    expect(await refusal(files.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!))).toBe('409:upload_not_pending')
  }, SCENARIO_MS)

  it('refuses a file over the per-file maximum and over the hub quota with 413, never by truncating', async () => {
    const { hubId, admin } = await hub()
    const settings = { files: { maxFileBytes: 200, hubQuotaBytes: 300 } }
    await db.insert(hubSettings).values({ hubId, settings }).onConflictDoUpdate({ target: hubSettings.hubId, set: { settings } })
    // padme(100) = 104 and padme(190) = 192: both fit the 200-byte maximum.
    await files.init(hubId, admin.pubkey, initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100))
    expect(await refusal(files.init(hubId, admin.pubkey, initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 2_621_440)))).toBe('413:file_too_large')
    await files.init(hubId, admin.pubkey, initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 190))
    // 104 + 192 = 296 of 300; another 104 does not fit.
    expect(await refusal(files.init(hubId, admin.pubkey, initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)))).toBe('413:quota_exceeded')
  }, SCENARIO_MS)

  // A real pool of the server's default size and acquire timeout: what a segment
  // PUT may hold while the store is silent is measured against the connections a
  // hub shred and every other request need.
  it.each([
    ['for distinct indices', (n: number) => Array.from({ length: n }, (_, i) => i)],
    ['for one index', (n: number) => Array.from({ length: n }, () => 0)],
  ] as const)('segment PUTs a store never answers, %s, leave a hub shred and other requests the database', async (_case, indices) => {
    const { hubId, admin } = await hub()
    const pool = openDatabase(requireDatabaseUrl(), { name: 'stalled-puts', max: DEFAULT_PG_POOL_SIZE, idleTimeout: 0, acquireTimeoutMs: DEFAULT_PG_POOL_ACQUIRE_TIMEOUT_MS })
    // Silent for longer than a connection may be waited for: a PUT that held one
    // while it waited would leave the shred none.
    const limits = { respondMs: DEFAULT_PG_POOL_ACQUIRE_TIMEOUT_MS * 2, minBytesPerSecond: 1024 ** 3 }
    const silent = await silentObjectStore(limits)
    try {
      const uploads = new SealedFilesService(pool, new GroupKeysService(pool), { ...bucket, put: silent.blobs.put }, { format2Files: true, storeLimits: limits })
      // More segments than the pool has connections.
      const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], (DEFAULT_PG_POOL_SIZE + 1) * (1 << 20))
      expect(body.segments).toBeGreaterThan(DEFAULT_PG_POOL_SIZE)
      await files.init(hubId, admin.pubkey, body)
      const segs = segmentBytes(body.paddedSize, body.segments)
      const stalled = indices(DEFAULT_PG_POOL_SIZE).map(i => refusal(uploads.putSegment(hubId, body.fileId, admin.pubkey, i, segs[i]!)))
      // Every one of them is waiting on the store, none on the database.
      await silent.received('PUT', stalled.length)
      expect(silent.requests).toHaveLength(stalled.length)

      // An unrelated request gets a connection.
      const [{ one }] = await pool.execute<{ one: number }>(sql`SELECT 1 AS one`)
      expect(one).toBe(1)
      // And so does a shred, which finishes while the PUTs are still waiting.
      const services = createServices(pool, { blobStorage: bucket, env: { ADMIN_DECRYPTION_PUBKEY: ESCROW } })
      const noProviderMedia = { deleteForHub: async () => ({ deleted: 0, failed: [] }), deleteForCalls: async () => ({ deleted: 0, failed: [] }), retryPending: async () => ({ deleted: 0, failed: [] }) }
      await services.hubShred.execute(hubId, 'system', services.audit, noProviderMedia)
      expect((await db.select().from(hubs).where(eq(hubs.id, hubId)))[0]!.status).toBe('shredded')
      expect(await services.hubShred.verifyShredded(hubId)).toEqual({ complete: true })
      // The file's tombstone is not collected before the writes in flight can no longer land.
      const [tomb] = await db.select().from(sealedFileTombstones).where(and(eq(sealedFileTombstones.hubId, hubId), eq(sealedFileTombstones.fileId, body.fileId)))
      expect(tomb?.collectAfter?.getTime() ?? 0).toBeGreaterThan(Date.now() + limits.respondMs / 2)

      // A PUT that starts after the shred is refused without reaching the store.
      expect(await refusal(uploads.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!))).toBe('404:')
      expect(silent.requests).toHaveLength(stalled.length)
      await silent.close()
      // The store went away: none of the stalled PUTs was stored.
      for (const r of await Promise.all(stalled)) expect(r).not.toBe('accepted')
    } finally {
      await silent.close()
      await closeDatabase(pool)
    }
  }, SCENARIO_MS)

  it('collects a segment whose write lands after its file was deleted, once no write can still land', async () => {
    const { hubId, admin } = await hub()
    let land!: () => void
    const landed = new Promise<void>(resolve => { land = resolve })
    let writing!: () => void
    const started = new Promise<void>(resolve => { writing = resolve })
    // A store that takes the write and finishes it only when told to.
    const late = new SealedFilesService(db, keys, { ...bucket, put: async (key, b) => { writing(); await landed; await bucket.put(key, b) } }, { format2Files: true })
    const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    await files.init(hubId, admin.pubkey, body)
    const seg = segmentBytes(body.paddedSize, body.segments)[0]!
    const put = refusal(late.putSegment(hubId, body.fileId, admin.pubkey, 0, seg))
    await started
    expect(await files.deleteFile(hubId, body.fileId)).toBe(true)
    land()
    expect(await put).toBe('404:')
    expect(await listed(filePrefix(hubId, body.fileId))).toEqual([segmentKey(hubId, body.fileId, 0)])
    // The tombstone waits for the write's deadline: collecting it now could leave the blob for good.
    await files.collect()
    expect(await listed(filePrefix(hubId, body.fileId))).toHaveLength(1)
    // Once that has passed, the collector deletes the blob and then the tombstone.
    await db.update(sealedFileTombstones).set({ collectAfter: new Date(Date.now() - 1000) }).where(eq(sealedFileTombstones.fileId, body.fileId))
    await files.collect()
    expect(await listed(filePrefix(hubId, body.fileId))).toEqual([])
    expect(await db.select().from(sealedFileTombstones).where(eq(sealedFileTombstones.fileId, body.fileId))).toEqual([])
  }, SCENARIO_MS)

  it('keeps the bytes a segment was first sent with after a write that timed out, and completes only once it is stored', async () => {
    const { hubId, admin } = await hub()
    const limits = { respondMs: 300, minBytesPerSecond: 1024 ** 3 }
    const silent = await silentObjectStore(limits)
    try {
      const stalling = new SealedFilesService(db, keys, { ...bucket, put: silent.blobs.put }, { format2Files: true, storeLimits: limits })
      const body = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
      await files.init(hubId, admin.pubkey, body)
      const segs = segmentBytes(body.paddedSize, body.segments)
      expect(await refusal(stalling.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!))).toContain('BlobStoreTimeoutError')
      // The write may still land, so the index keeps its bytes: other bytes are a conflict.
      expect(await refusal(files.putSegment(hubId, body.fileId, admin.pubkey, 0, segmentBytes(body.paddedSize, body.segments)[0]!))).toBe('409:segment_conflict')
      // Not stored, so not received, and the file does not complete.
      expect((await files.find(hubId, body.fileId)).received).toEqual([])
      const signature = await sign(admin, hubId, body.fileId, body, segs)
      expect(await refusal(files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, signature))).toBe('409:upload_incomplete')
      // The same bytes again are stored, and then it completes.
      expect(await files.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!)).toMatchObject({ duplicate: false, received: 1 })
      expect((await files.putSegment(hubId, body.fileId, admin.pubkey, 0, segs[0]!)).duplicate).toBe(true)
      expect((await files.complete(hubId, body.fileId, admin.pubkey, admin.pubkey, signature)).row.status).toBe('complete')
      const stored = await bucket.get(segmentKey(hubId, body.fileId, 0))
      expect(bytesToHex(new Uint8Array(await stored!.arrayBuffer()))).toBe(bytesToHex(segs[0]!))
    } finally {
      await silent.close()
    }
  }, SCENARIO_MS)

  it('deleting a file, a stale upload, a parent and a hub each leave nothing under the prefix', async () => {
    const { hubId, admin } = await hub()
    // A file.
    const one = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 2_621_440)
    await upload(hubId, admin, one)
    expect((await listed(filePrefix(hubId, one.fileId))).length).toBe(3)
    await files.deleteFile(hubId, one.fileId)
    expect(await listed(filePrefix(hubId, one.fileId))).toEqual([])
    expect(await db.select().from(sealedFiles).where(eq(sealedFiles.id, one.fileId))).toEqual([])
    expect((await keys.headersOf({ hub: hubId, typeRef: 'file' }, [one.fileId])).get(one.fileId) ?? []).toEqual([])

    // A pending upload older than 24 h is collected, blobs included.
    const stale = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 2_621_440)
    await files.init(hubId, admin.pubkey, stale)
    await files.putSegment(hubId, stale.fileId, admin.pubkey, 0, segmentBytes(stale.paddedSize, stale.segments)[0]!)
    expect((await files.collect()).stale).toBe(0)
    await db.update(sealedFiles).set({ createdAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(sealedFiles.id, stale.fileId))
    expect((await files.collect()).stale).toBe(1)
    expect(await listed(filePrefix(hubId, stale.fileId))).toEqual([])

    // A parent: the conversation's deletion cascades the row; the tombstone brings the blobs down.
    const conv = await conversationsService.handleIncoming(
      { channelType: 'sms', externalId: `ext-${crypto.randomUUID()}`, senderIdentifier: '+15550001111', body: 'hi', timestamp: new Date().toISOString() },
      messagingContactHash('+15550001111', hubId, 'f'.repeat(64)),
      hubId,
    )
    const readers = threadReadersFor('sms', null)
    const attached = initBody(hubId, admin, { kind: 'conversation', conversationId: conv.conversationId }, readers, 100)
    await upload(hubId, admin, attached)
    // Its segment writes finished long ago (until then the tombstone waits for them, tested above).
    await finishedWriting(attached.fileId)
    expect((await listed(filePrefix(hubId, attached.fileId))).length).toBe(1)
    await db.delete(conversations).where(eq(conversations.id, conv.conversationId))
    expect(await db.select().from(sealedFiles).where(eq(sealedFiles.id, attached.fileId))).toEqual([])
    // The cascade took the key material with the row, not only the blobs.
    expect((await keys.headersOf({ hub: hubId, typeRef: 'file' }, [attached.fileId])).get(attached.fileId) ?? []).toEqual([])
    // Until its blobs are collected the id is not reusable: a re-init would have its prefix deleted under it.
    expect(await refusal(files.init(hubId, admin.pubkey, initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100, attached.fileId)))).toBe('409:file_exists')
    expect((await files.collect()).orphaned).toBeGreaterThanOrEqual(1)
    expect(await listed(filePrefix(hubId, attached.fileId))).toEqual([])
    expect(await db.select().from(sealedFileTombstones).where(eq(sealedFileTombstones.fileId, attached.fileId))).toEqual([])

    // A hub.
    const last = initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)
    await upload(hubId, admin, last)
    await files.deleteHubFiles(hubId)
    expect(await listed(hubPrefix(hubId))).toEqual([])
    expect(await db.select().from(sealedFiles).where(eq(sealedFiles.hubId, hubId))).toEqual([])
    // And a hub deleted outright (its rows cascade) is finished by the collector.
    const { hubId: other, admin: a2 } = await hub()
    const orphan = initBody(other, a2, { kind: 'entity_field' }, [ADMINS], 100)
    await upload(other, a2, orphan)
    await finishedWriting(orphan.fileId)
    await db.delete(hubs).where(eq(hubs.id, other))
    await files.collect()
    expect(await listed(hubPrefix(other))).toEqual([])
  }, SCENARIO_MS * 2)
})

const ESCROW = bytesToHex(x25519.getPublicKey(randomBytes(32)))
const ROLES: Role[] = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }))

/** The three files routers as `app.ts` mounts them under a hub, behind the real `hubContext`, over `createServices` with or without the switch. */
function requester(hubId: string, opts: { format2Files?: boolean }) {
  const services = createServices(db, { blobStorage: bucket, env: { ADMIN_DECRYPTION_PUBKEY: ESCROW }, ...opts })
  return async (caller: Client, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const user = await services.identity.getUserInternal(caller.pubkey)
    if (!user) throw new Error(`no user ${caller.name}`)
    const app = new Hono<AppEnv>()
    app.onError((err, c) => {
      if (err instanceof ServiceError) return c.json(serviceErrorBody(err), err.status as 400)
      throw err
    })
    app.use('*', async (c, next) => {
      c.set('pubkey', caller.pubkey)
      c.set('devicePubkey', caller.pubkey)
      c.set('user', user)
      c.set('allRoles', ROLES)
      c.set('permissions', resolvePermissions(user.roles, ROLES))
      c.set('services', services)
      await next()
    })
    const hubScoped = new Hono<AppEnv>()
    hubScoped.use('*', hubContext)
    hubScoped.route('/uploads', uploadsRoutes)
    hubScoped.route('/files', sealedFilesRoutes)
    hubScoped.route('/files', filesRoutes)
    app.route('/hubs/:hubId', hubScoped)
    const raw = body instanceof Uint8Array
    const res = await app.request(`/hubs/${hubId}${path}`, {
      method,
      headers: body === undefined || raw ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
    }, { BLOB_STORAGE: bucket, ADMIN_DECRYPTION_PUBKEY: ESCROW })
    const text = await res.text()
    return { status: res.status, json: res.headers.get('Content-Type')?.includes('json') ? JSON.parse(text) as Record<string, unknown> : { text } }
  }
}

/** Everything a format-2 init writes for this hub: rows, headers, blobs and the audit entry. */
async function format2Writes(hubId: string) {
  return {
    rows: (await db.select().from(sealedFiles).where(eq(sealedFiles.hubId, hubId))).length,
    headers: (await db.select().from(sealedDocumentHeaders).where(and(eq(sealedDocumentHeaders.hubId, hubId), eq(sealedDocumentHeaders.typeRef, 'file')))).length,
    blobs: (await listed(hubPrefix(hubId))).length,
    audits: (await db.select().from(auditLog).where(and(eq(auditLog.hubId, hubId), eq(auditLog.action, 'fileUploadStarted')))).length,
  }
}
const NOTHING = { rows: 0, headers: 0, blobs: 0, audits: 0 }

describe('the format-2 switch', () => {
  async function smsThread(hubId: string): Promise<string> {
    const conv = await conversationsService.handleIncoming(
      { channelType: 'sms', externalId: `ext-${crypto.randomUUID()}`, senderIdentifier: '+15550003333', body: 'hi', timestamp: new Date().toISOString() },
      messagingContactHash('+15550003333', hubId, 'f'.repeat(64)),
      hubId,
    )
    return conv.conversationId
  }

  it('is off by default: no parent takes a format-2 file, and a refusal stores nothing', async () => {
    const { hubId, admin, vol } = await hub()
    const off = requester(hubId, {})
    const conversationId = await smsThread(hubId)
    const attempts: [Client, InitSealedFileBody][] = [
      [admin, initBody(hubId, admin, { kind: 'entity_field' }, [ADMINS], 100)],
      [admin, initBody(hubId, admin, { kind: 'conversation', conversationId }, threadReadersFor('sms', null), 100)],
      [admin, initBody(hubId, admin, { kind: 'case_record', caseRecordId: crypto.randomUUID() }, [ADMINS], 100)],
      // A volunteer's `files:upload` is no way round it either.
      [vol, initBody(hubId, vol, { kind: 'entity_field' }, [ADMINS], 100)],
    ]
    for (const [caller, body] of attempts) {
      const res = await off(caller, 'POST', '/files', body)
      expect({ status: res.status, code: res.json.code }, `${caller.name} on ${body.parent.kind}`).toEqual({ status: 400, code: 'format_not_enabled' })
      // With no row there is nothing for the later steps to finish.
      expect((await off(caller, 'PUT', `/files/${body.fileId}/segments/0`, segmentBytes(body.paddedSize, body.segments)[0])).status).toBe(404)
      expect((await off(caller, 'POST', `/files/${body.fileId}/complete`, { signature: '00'.repeat(64) })).status).toBe(404)
    }
    expect(await format2Writes(hubId)).toEqual(NOTHING)
    // The service's own default is the same, whoever constructs it.
    expect(await refusal(new SealedFilesService(db, keys, bucket).init(hubId, admin.pubkey, attempts[0]![1]))).toBe('400:format_not_enabled')
    expect(await format2Writes(hubId)).toEqual(NOTHING)
  }, SCENARIO_MS)

  it('on, takes the same upload through the routes to a complete file its readers fetch', async () => {
    const { hubId, admin } = await hub()
    const body = initBody(hubId, admin, { kind: 'conversation', conversationId: await smsThread(hubId) }, threadReadersFor('sms', null), 100)
    expect((await requester(hubId, {})(admin, 'POST', '/files', body)).json.code).toBe('format_not_enabled')
    const on = requester(hubId, { format2Files: true })
    // The very body the default refused: only the switch stood in its way.
    expect((await on(admin, 'POST', '/files', body)).status).toBe(201)
    expect(await format2Writes(hubId)).toMatchObject({ rows: 1, audits: 1 })
    const segs = segmentBytes(body.paddedSize, body.segments)
    for (const [i, seg] of segs.entries()) expect((await on(admin, 'PUT', `/files/${body.fileId}/segments/${i}`, seg)).status).toBe(200)
    const done = await on(admin, 'POST', `/files/${body.fileId}/complete`, { signature: await sign(admin, hubId, body.fileId, body, segs) })
    expect([done.status, done.json.status]).toEqual([200, 'complete'])
    expect((await on(admin, 'GET', `/files/${body.fileId}`)).json.id).toBe(body.fileId)
  }, SCENARIO_MS)

  it('answers an uploader who is not a reader with a file that has no header, as the response schema says', async () => {
    const { hubId, admin, vol } = await hub()
    const on = requester(hubId, { format2Files: true })
    const body = initBody(hubId, vol, { kind: 'entity_field' }, [ADMINS], 100)
    const segs = segmentBytes(body.paddedSize, body.segments)
    const headerCounts = (json: unknown) => {
      const { summary, file } = sealedFileResponseSchema.parse(json)
      return [summary.headers.length, file.headers.length]
    }
    // The volunteer may attach the file, and is not in the admin group it is sealed to.
    const init = await on(vol, 'POST', '/files', body)
    expect([init.status, headerCounts(init.json)]).toEqual([201, [0, 0]])
    const pending = await on(vol, 'GET', `/files/${body.fileId}`)
    expect([pending.status, headerCounts(pending.json)]).toEqual([200, [0, 0]])
    for (const [i, seg] of segs.entries()) expect((await on(vol, 'PUT', `/files/${body.fileId}/segments/${i}`, seg)).status).toBe(200)
    const done = await on(vol, 'POST', `/files/${body.fileId}/complete`, { signature: await sign(vol, hubId, body.fileId, body, segs) })
    expect([done.status, headerCounts(done.json)]).toEqual([200, [0, 0]])
    // A reader of the same file gets theirs.
    expect(headerCounts((await on(admin, 'GET', `/files/${body.fileId}`)).json)).toEqual([1, 1])
    // What is submitted still names a reader on each tier.
    expect(initSealedFileBodySchema.safeParse(body).success).toBe(true)
    for (const tier of ['summary', 'file'] as const) {
      const headerless = { ...body, fileId: bytesToHex(randomBytes(16)), [tier]: { ...body[tier], headers: [] } }
      expect(initSealedFileBodySchema.safeParse(headerless).success).toBe(false)
      expect((await on(vol, 'POST', '/files', headerless)).status).toBe(400)
    }
  }, SCENARIO_MS)

  it('off, leaves a format-1 upload working end to end', async () => {
    const { hubId, admin } = await hub()
    const off = requester(hubId, {})
    const init = await off(admin, 'POST', '/uploads/init', {
      totalSize: 5, totalChunks: 1, owner: { kind: 'entity_field' },
      recipientEnvelopes: [{ pubkey: ESCROW, enc: 'b'.repeat(64), ct: 'c'.repeat(96) }],
    })
    expect(init.status).toBe(200)
    const id = String(init.json.uploadId)
    expect((await off(admin, 'PUT', `/uploads/${id}/chunks/0`, new TextEncoder().encode('bytes'))).status).toBe(200)
    expect((await off(admin, 'POST', `/uploads/${id}/complete`)).status).toBe(200)
    expect((await off(admin, 'GET', `/files/${id}/content`)).json.text).toBe('bytes')
    expect((await db.select({ status: format1Files.status }).from(format1Files).where(eq(format1Files.id, id)))).toEqual([{ status: 'complete' }])
  }, SCENARIO_MS)
})
