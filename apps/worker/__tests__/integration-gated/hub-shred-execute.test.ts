/**
 * HubShredService, against real PostgreSQL (#1037 pattern).
 *
 * Every case here proves readability loss with REAL crypto: a note is sealed
 * with encryptMessageForStorage, decrypted through the real HPKE unwrap before
 * the shred, and must be unrecoverable after it. The blob-mirror case reads
 * the wrap back out of a fake object store and decrypts with it — the mirror
 * is a second copy of the wrap, and clearing the database column alone would
 * leave it fully usable.
 */
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'
import { encryptCallRecordForStorage, encryptMessageForStorage } from '../../lib/crypto'

// The native FFI cannot load under vitest (its module runner strips
// import.meta.dir, which ffi.ts needs to find the .so), so every integration
// test on this import graph mocks it — with a pure-TS HPKE that matches the
// Rust wire format. Unwrap-after-shred throwing is meaningful either way.
vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { erasureExpiryTick } from '../../lib/erasure-expiry-worker'
import { envelopeRevocationTick } from '../../lib/envelope-revocation-worker'
import { ErasureService } from '../../services/erasure'
import { GroupKeysService } from '../../services/group-keys'
import { SealedFilesService } from '../../services/sealed-files'
import type { BlobStorage } from '../../types'
import { BlobStoreTimeoutError } from '../../lib/blob-deadline'
import { silentObjectStore, type SilentObjectStore } from '../helpers/silent-object-store'
import { CallRecordingsService } from '../../services/call-recordings'
import { segmentKey } from '@protocol/schemas/sealed-files'
import {
  freshHubDb,
  openEnvelope,
  readSealed,
  reader,
  seedReadableNote,
  expectNoteReadable,
} from './hub-shred-helpers'

const fresh = freshHubDb('hub_shred_execute')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

let hubCounter = 0
/** A valid audit actor: audit.log requires 'system' or 64-char hex. */
const EXECUTOR = 'ab'.repeat(32)

async function createHub(): Promise<string> {
  const id = `hub-${++hubCounter}-${Math.random().toString(36).slice(2, 8)}`
  await fresh.hubs.createHubWithoutChain({
    id,
    name: `Hub ${id}`,
    slug: id,
    status: 'active',
    createdBy: 'integration-test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  return id
}

/** In-memory stand-in for Env.BLOB_STORAGE that retains objects until deleted. */
function fakeBlobStore() {
  const objects = new Map<string, string>()
  return {
    objects,
    async put(key: string, body: string) {
      objects.set(key, body)
    },
    async delete(key: string) {
      objects.delete(key)
    },
    async list(prefix: string) {
      return {
        objects: [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: new Date() })),
      }
    },
  }
}

describe('HubShredService.execute', () => {
  it('destroys the note content key so neither admin nor author can read it', async () => {
    const hubId = await createHub()
    const { note, author, admin, plaintext } = await seedReadableNote(fresh.db, hubId)

    // Before: both can really decrypt. Without this the test proves nothing.
    await expectNoteReadable(fresh.db, note.id, author.secret, plaintext)
    const before = await fresh.db.select().from(schema.notes).where(eq(schema.notes.id, note.id))
    expect(() => openEnvelope(admin.secret, (before[0]!.adminEnvelopes as { enc: string; ct: string }[])[0]!)).not.toThrow()

    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const after = await fresh.db.select().from(schema.notes).where(eq(schema.notes.id, note.id))
    expect(
      after[0]!.encryptedContent,
      'the row and its ciphertext must survive — this is a shred, not a purge',
    ).toBe(before[0]!.encryptedContent)
    // NULL is "no author envelope" (the column is nullable): nothing left to open.
    expect(after[0]!.authorEnvelope).toBeNull()
    expect(after[0]!.adminEnvelopes).toEqual([])
    // No envelope survives anywhere, so there is nothing left to open.
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })

  it('marks the hub shredded and destroys its format-2 key material', async () => {
    const hubId = await createHub()
    await seedReadableNote(fresh.db, hubId)
    const grant = {
      hubId, groupId: '00'.repeat(16), epoch: 1, rkind: 1, rkeyId: '11'.repeat(32), ownerUser: 'aa'.repeat(32),
      enc: 'e', ct: 'c', granterUser: 'aa'.repeat(32), granterDevice: '22'.repeat(32), granterHeadSeq: 1,
      granterHeadHash: '33'.repeat(32), granterUserHeadSeq: 1, granterUserHeadHash: '35'.repeat(32), sig: '44'.repeat(64),
    }
    await fresh.db.insert(schema.groupGrants).values(grant)
    await fresh.db.insert(schema.sealedDocumentHeaders).values({
      hubId, docId: `doc-${hubId}`, typeRef: 'tag', schemaVersion: 1, tier: 4, hk: 1, rid: '00'.repeat(16),
      epoch: 1, headSeq: 1, headHash: '33'.repeat(32), enc: 'e', ct: 'c',
    })
    await fresh.db.insert(schema.indexKeyWraps).values({ hubId, groupId: '00'.repeat(16), version: 1, epoch: 1, enc: 'e', ct: 'c' })
    await fresh.db.insert(schema.threadKeyGenerations).values({ hubId, threadId: `thread-${hubId}`, gen: 1, pk: 'p', sealed: {} })

    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const [after] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId))
    expect(after!.status).toBe('shredded')
    expect(await fresh.db.select().from(schema.groupGrants).where(eq(schema.groupGrants.hubId, hubId))).toEqual([])
    expect(await fresh.db.select().from(schema.sealedDocumentHeaders).where(eq(schema.sealedDocumentHeaders.hubId, hubId))).toEqual([])
    expect(await fresh.db.select().from(schema.indexKeyWraps).where(eq(schema.indexKeyWraps.hubId, hubId))).toEqual([])
    expect(await fresh.db.select().from(schema.threadKeyGenerations).where(eq(schema.threadKeyGenerations.hubId, hubId))).toEqual([])
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })

  it('destroys the message content key reached through its conversation', async () => {
    const hubId = await createHub()
    const msgReader = reader()
    const [conversation] = await fresh.db
      .insert(schema.conversations)
      .values({ hubId })
      .returning()
    const sealed = encryptMessageForStorage('hub B note', [msgReader.pubkey])
    const [message] = await fresh.db
      .insert(schema.messages)
      .values({
        conversationId: conversation!.id,
        direction: 'inbound',
        encryptedContent: sealed.encryptedContent,
        readerEnvelopes: sealed.readerEnvelopes,
      })
      .returning()

    expect(readSealed(msgReader.secret, sealed.readerEnvelopes[0]!, sealed.encryptedContent))
      .toBe('hub B note')

    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const [after] = await fresh.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, message!.id))
    expect(after!.encryptedContent).toBe(sealed.encryptedContent)
    expect(after!.readerEnvelopes).toEqual([])
  })

  it('destroys a thread message\'s wraps, which are headers on its own row (format 2)', async () => {
    const hubId = await createHub()
    const [conversation] = await fresh.db.insert(schema.conversations).values({ hubId }).returning()
    const header = {
      tier: 2, hk: 1, rid: '00'.repeat(16), epoch: 1, head: { seq: 1, hash: '33'.repeat(32) }, enc: 'e', ct: 'c',
    }
    const [message] = await fresh.db
      .insert(schema.messages)
      .values({
        conversationId: conversation!.id, direction: 'inbound', encryptedContent: 'sealed blob',
        cryptoFormat: 2, headers: [header],
      })
      .returning()
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({
      complete: false,
      residue: expect.arrayContaining(['messages.headers']),
    })

    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const [after] = await fresh.db.select().from(schema.messages).where(eq(schema.messages.id, message!.id))
    expect(after!.encryptedContent, 'the ciphertext stays: a shred destroys wraps').toBe('sealed blob')
    expect(after!.headers).toEqual([])
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })

  it('destroys the call-record content key', async () => {
    const hubId = await createHub()
    const admin = reader()
    const sealed = encryptCallRecordForStorage({ callerNumber: '+15555550142' }, [admin.pubkey])
    const [record] = await fresh.db
      .insert(schema.callRecords)
      .values({
        callId: `call-${Math.random().toString(36).slice(2, 10)}`,
        hubId,
        startedAt: new Date(),
        status: 'completed',
        encryptedContent: sealed.encryptedContent,
        adminEnvelopes: sealed.adminEnvelopes,
      })
      .returning()

    expect(readSealed(admin.secret, sealed.adminEnvelopes[0]!, sealed.encryptedContent, 'call-meta-key'))
      .toContain('5555')

    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const [after] = await fresh.db
      .select()
      .from(schema.callRecords)
      .where(eq(schema.callRecords.callId, record!.callId))
    expect(after!.adminEnvelopes).toEqual([])
  })

  /**
   * A file of `hubId` under each owner kind (#2462). Reached through a
   * conversation join, the shred missed case-record and entity-field files.
   */
  async function fileParent(hubId: string, kind: 'conversation' | 'case_record' | 'entity_field') {
    if (kind === 'conversation') {
      const [conversation] = await fresh.db.insert(schema.conversations).values({ hubId }).returning()
      return { ownerKind: kind, conversationId: conversation!.id }
    }
    if (kind === 'case_record') {
      const [record] = await fresh.db
        .insert(schema.caseRecords)
        .values({ hubId, createdBy: 'creator-pk' })
        .returning()
      return { ownerKind: kind, caseRecordId: record!.id }
    }
    return { ownerKind: kind }
  }

  it.each(['conversation', 'case_record', 'entity_field'] as const)(
    'clears the envelope columns AND deletes the blob-store mirrors of a %s file',
    async (kind) => {
    const hubId = await createHub()
    const fileReader = reader()
    const blob = fakeBlobStore()
    fresh.useBlobStorage(blob)

    const sealed = encryptMessageForStorage('attachment contents', [fileReader.pubkey])
    const [file] = await fresh.db
      .insert(schema.files)
      .values({
        hubId,
        ...(await fileParent(hubId, kind)),
        uploadedBy: fileReader.pubkey,
        recipientEnvelopes: sealed.readerEnvelopes,
        encryptedMetadata: sealed.readerEnvelopes,
        status: 'completed',
      })
      .returning()

    // routes/uploads.ts mirrors every file's envelopes and metadata into the
    // object store — replicate that here so the shred has a mirror to destroy.
    await blob.put(`files/${file!.id}/envelopes`, JSON.stringify(sealed.readerEnvelopes))
    await blob.put(`files/${file!.id}/metadata`, JSON.stringify(sealed.readerEnvelopes))

    // The mirror holds a genuinely usable wrap before the shred.
    const mirrored = JSON.parse(blob.objects.get(`files/${file!.id}/envelopes`)!) as { enc: string; ct: string }[]
    expect(readSealed(fileReader.secret, mirrored[0]!, sealed.encryptedContent))
      .toBe('attachment contents')

    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const [after] = await fresh.db.select().from(schema.files).where(eq(schema.files.id, file!.id))
    expect(after!.recipientEnvelopes).toEqual([])
    expect(after!.encryptedMetadata).toEqual([])

    // BOTH copies are gone — the database column and the object store.
    expect(blob.objects.has(`files/${file!.id}/envelopes`)).toBe(false)
    expect(blob.objects.has(`files/${file!.id}/metadata`)).toBe(false)

    // The mirror marker the shred queued is completed, not left dangling.
    const [marker] = await fresh.db
      .select()
      .from(schema.envelopeRevocationJobs)
      .where(eq(schema.envelopeRevocationJobs.hubId, hubId))
    expect(marker!.scope).toBe('hub')
    expect(marker!.status).toBe('completed')
    },
  )

  it('refuses to shred a hub with files when no blob store is reachable', async () => {
    const hubId = await createHub()
    fresh.useBlobStorage(undefined)
    await fresh.db
      .insert(schema.files)
      .values({
        hubId,
        ownerKind: 'entity_field',
        uploadedBy: 'uploader-pk',
        status: 'completed',
      })
      .returning()

    await expect(fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)).rejects.toMatchObject({
      status: 500,
    })
    const [hub] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId))
    expect(hub!.status, 'a shred that cannot reach the mirrors must not report success').toBe('active')
  })

  /**
   * #4110 N1: the store failing, at each call it is asked for, against a hub that
   * holds both kinds of blob — a format-1 file's envelope mirrors, which are
   * usable wraps, and a format-2 file's segments.
   */
  describe('an object store that fails', () => {
    /** The bucket with `list` or `delete` throwing until `up` is set. */
    function flakyStore(broken: 'list' | 'delete') {
      const blob = fakeBlobStore()
      const state = { up: false }
      const guard = (op: string) => {
        if (!state.up && op === broken) throw new Error(`object store down: ${op}`)
      }
      return {
        state,
        objects: blob.objects,
        delete: async (key: string) => { guard('delete'); await blob.delete(key) },
        list: async (prefix: string) => { guard('list'); return blob.list(prefix) },
      }
    }

    async function hubWithBlobs(blob: { objects: Map<string, string> }) {
      const hubId = await createHub()
      const { note, author, plaintext } = await seedReadableNote(fresh.db, hubId)
      await expectNoteReadable(fresh.db, note.id, author.secret, plaintext)
      const [file] = await fresh.db
        .insert(schema.files)
        .values({ hubId, ownerKind: 'entity_field', uploadedBy: author.pubkey, status: 'completed' })
        .returning()
      const mirrors = [`files/${file!.id}/envelopes`, `files/${file!.id}/metadata`]
      const sealedId = crypto.randomUUID().replaceAll('-', '')
      await fresh.db.insert(schema.sealedFiles).values({
        id: sealedId, hubId, ownerKind: 'entity_field', uploadedBy: author.pubkey, segments: 2, paddedSize: 2 ** 21,
        prefix: '00'.repeat(7), summaryBlob: 'aa', fileBlob: 'bb', summaryHash: '00'.repeat(32),
      })
      const segments = [0, 1].map(i => segmentKey(hubId, sealedId, i))
      for (const key of [...mirrors, ...segments]) blob.objects.set(key, 'x')
      return { hubId, noteId: note.id, mirrors, segments }
    }

    const hubStatus = async (hubId: string) =>
      (await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId)))[0]?.status
    const tombstones = (hubId: string) =>
      fresh.db.select().from(schema.sealedFileTombstones).where(eq(schema.sealedFileTombstones.hubId, hubId))
    const markers = (hubId: string) =>
      fresh.db.select().from(schema.envelopeRevocationJobs).where(eq(schema.envelopeRevocationJobs.hubId, hubId))
    /** The two queues' own workers, over the store the shred used. */
    const collector = (blob: Pick<BlobStorage, 'delete' | 'list'>) =>
      new SealedFilesService(fresh.db, new GroupKeysService(fresh.db), blob as BlobStorage)
    const remainingEntry = async (hubId: string) =>
      (await fresh.audit.list(null)).entries.find(e => e.action === 'hubShredBlobsRemaining' && (e.details as { hubId?: string }).hubId === hubId)

    // The request's own path, override and not, so "not failed" is the request's
    // status and not only the absence of a throw.
    it.each([
      { broken: 'list', emergencyOverride: true },
      { broken: 'delete', emergencyOverride: true },
      { broken: 'list', emergencyOverride: false },
      { broken: 'delete', emergencyOverride: false },
    ] as const)(
      'destroys the keys, completes the request and queues what is left when $broken throws (override: $emergencyOverride)',
      async ({ broken, emergencyOverride }) => {
        const blob = flakyStore(broken)
        fresh.useBlobStorage(blob)
        const { hubId, noteId, mirrors, segments } = await hubWithBlobs(blob)
        await fresh.erasure.createHubShredRequest(hubId, EXECUTOR)
        await fresh.db
          .update(schema.erasureRequests)
          .set({ emergencyOverride, executeAt: new Date(Date.now() - 60_000) })
          .where(eq(schema.erasureRequests.hubId, hubId))

        await erasureExpiryTick({
          erasureService: fresh.erasure, auditService: fresh.audit, hubShred: fresh.shred,
          providerMedia: fresh.providerMedia, incidents: fresh.incidents,
        })

        const [request] = await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.hubId, hubId))
        expect(request!.status).toBe('completed')
        expect(await hubStatus(hubId)).toBe('shredded')
        const [note] = await fresh.db.select().from(schema.notes).where(eq(schema.notes.id, noteId))
        expect([note!.authorEnvelope, note!.adminEnvelopes]).toEqual([null, []])
        expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })

        // What is left is named by a queue, and on the platform chain.
        expect(segments.every(k => blob.objects.has(k))).toBe(true)
        expect(await tombstones(hubId)).toHaveLength(1)
        expect(await remainingEntry(hubId)).toMatchObject({ details: { hubId, sealedFiles: 1 } })
        // Only `delete` reaches the mirrors: with `list` down they are gone already.
        const [marker] = await markers(hubId)
        expect(marker!.status).toBe(broken === 'delete' ? 'queued' : 'completed')
        expect(mirrors.every(k => blob.objects.has(k))).toBe(broken === 'delete')

        // Still down: both retries fail and keep their record.
        if (broken === 'delete') await expect(fresh.erasure.processEnvelopeRevocationJob(marker!.id)).rejects.toThrow(/object store down/)
        await collector(blob).collect()
        expect(await tombstones(hubId)).toHaveLength(1)
        expect((await markers(hubId))[0]!.status).toBe(marker!.status)

        // Back up: once the shred's claim on the job lapses, the worker takes the mirrors...
        blob.state.up = true
        await fresh.db
          .update(schema.envelopeRevocationJobs)
          .set({ lastAttemptedAt: null })
          .where(eq(schema.envelopeRevocationJobs.id, marker!.id))
        await envelopeRevocationTick({ erasureService: fresh.erasure })
        expect((await markers(hubId))[0]!.status).toBe('completed')
        expect(mirrors.some(k => blob.objects.has(k))).toBe(false)
        // ...and the periodic cleanup's collector the segments, with the hub row,
        // and everything that cascades from it, already gone.
        await fresh.db.delete(schema.hubs).where(eq(schema.hubs.id, hubId))
        expect(await hubStatus(hubId)).toBeUndefined()
        await collector(blob).collect()
        expect([...blob.objects.keys()]).toEqual([])
        expect(await tombstones(hubId)).toEqual([])
      },
    )

    it('the shred holds the claim on its mirror job while it deletes, so no worker runs it too (#4221)', async () => {
      const blob = fakeBlobStore()
      const { hubId } = await hubWithBlobs(blob)
      // Only this shred's job is on the queue, so a claim below can only be of it.
      await fresh.db.delete(schema.envelopeRevocationJobs)
      const takenByAWorker: unknown[] = []
      fresh.useBlobStorage({
        delete: async (key) => {
          if ((await hubStatus(hubId)) === 'shredded') takenByAWorker.push(await fresh.erasure.claimEnvelopeRevocationJob())
          await blob.delete(key)
        },
        list: (prefix) => blob.list(prefix),
      })

      await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

      expect(takenByAWorker.length).toBeGreaterThan(0)
      expect(takenByAWorker.every(job => job === null)).toBe(true)
      expect((await markers(hubId))[0]!.status).toBe('completed')
    })

    it('a store that goes down only once the shred has committed does not make it a failed one', async () => {
      const blob = fakeBlobStore()
      const { hubId } = await hubWithBlobs(blob)
      const upUntilCommit = async () => {
        if ((await hubStatus(hubId)) === 'shredded') throw new Error('object store down')
      }
      fresh.useBlobStorage({
        delete: async (key) => { await upUntilCommit(); await blob.delete(key) },
        list: async (prefix) => { await upUntilCommit(); return blob.list(prefix) },
      })
      await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
      expect(await hubStatus(hubId)).toBe('shredded')
      expect(await remainingEntry(hubId)).toMatchObject({ details: { hubId, fileMirrors: 1, sealedFiles: 1 } })

      fresh.useBlobStorage(blob)
      const [marker] = await markers(hubId)
      await fresh.erasure.processEnvelopeRevocationJob(marker!.id)
      await collector(blob).collect()
      expect([...blob.objects.keys()]).toEqual([])
    })

    it('never asks the store about a hub that has no files', async () => {
      const hubId = await createHub()
      const calls: string[] = []
      fresh.useBlobStorage({
        delete: async (key) => { calls.push(key); throw new Error('object store down') },
        list: async (prefix) => { calls.push(prefix); throw new Error('object store down') },
      })
      await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
      expect(await hubStatus(hubId)).toBe('shredded')
      expect(calls).toEqual([])
      expect(await remainingEntry(hubId)).toBeUndefined()
    })

    it('an emergency shred proceeds with no store configured at all, and leaves both queues for one that is', async () => {
      const blob = fakeBlobStore()
      const { hubId, mirrors } = await hubWithBlobs(blob)
      fresh.useBlobStorage(undefined)
      await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia, { emergencyOverride: true })
      expect(await hubStatus(hubId)).toBe('shredded')
      expect(await remainingEntry(hubId)).toMatchObject({ details: { hubId, fileMirrors: 1, sealedFiles: 1 } })
      const [marker] = await markers(hubId)
      expect(marker!.status).toBe('queued')
      expect(await tombstones(hubId)).toHaveLength(1)
      // A retry with nothing to delete through must not call the mirrors deleted.
      await expect(new ErasureService(fresh.db, undefined, '1a'.repeat(32)).processEnvelopeRevocationJob(marker!.id)).rejects.toThrow(/mirror/)
      expect((await markers(hubId))[0]!.status).toBe('queued')

      fresh.useBlobStorage(blob)
      await fresh.erasure.processEnvelopeRevocationJob(marker!.id)
      expect(mirrors.some(k => blob.objects.has(k))).toBe(false)
      await collector(blob).collect()
      expect([...blob.objects.keys()]).toEqual([])
    })

    /** The store takes the request and never answers it, through the real S3 client. */
    describe('by never answering', () => {
      let silent: SilentObjectStore
      beforeEach(async () => { silent = await silentObjectStore({ respondMs: 300, minBytesPerSecond: 1024 * 1024 }) })
      afterEach(async () => {
        fresh.useBlobStorage(fakeBlobStore())
        fresh.useTelephonyAdapter(null)
        await silent.close()
      })

      /** Schedule a shred of the hub, already due, and run the worker's tick over it. */
      async function runDueShred(hubId: string, emergencyOverride: boolean) {
        await fresh.erasure.createHubShredRequest(hubId, EXECUTOR)
        await fresh.db
          .update(schema.erasureRequests)
          .set({ emergencyOverride, executeAt: new Date(Date.now() - 60_000) })
          .where(eq(schema.erasureRequests.hubId, hubId))
        await erasureExpiryTick({
          erasureService: fresh.erasure, auditService: fresh.audit, hubShred: fresh.shred,
          providerMedia: fresh.providerMedia, incidents: fresh.incidents,
        })
        return (await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.hubId, hubId)))[0]!.status
      }
      const withRecordings = (hubId: string, n: number) =>
        fresh.db.insert(schema.callRecords).values(Array.from({ length: n }, (_, i) => ({
          callId: `${hubId}-call-${i}`, hubId, startedAt: new Date(), status: 'completed', encryptedContent: 'x', hasRecording: true,
        })))
      const askedAbout = (text: string) => silent.requests.filter(r => decodeURIComponent(r).includes(text))

      it('an emergency shred destroys the keys and completes, asking about one recording and not all of them', async () => {
        const blob = fakeBlobStore()
        const { hubId, noteId, mirrors, segments } = await hubWithBlobs(blob)
        await withRecordings(hubId, 3)
        // A fourth was copied but its call not marked: only the provider ledger names it.
        const adapter = { providerAccountId: () => 'twilio:AC-silent', deleteRecording: async () => {} }
        fresh.useTelephonyAdapter(adapter)
        const unmarked = `${hubId}-call-3`
        await fresh.db.insert(schema.callRecords).values({ callId: unmarked, hubId, startedAt: new Date(), status: 'completed', encryptedContent: 'x' })
        await fresh.recordings.track({ hubId, callId: unmarked, recordingSid: `RE-${unmarked}`, kind: 'call', adapter })
        const recordings = [0, 1, 2, 3].map(i => CallRecordingsService.blobKey(hubId, `${hubId}-call-${i}`))
        for (const key of recordings) blob.objects.set(key, 'x')
        fresh.useBlobStorage(silent.blobs)

        expect(await runDueShred(hubId, true)).toBe('completed')
        expect(await hubStatus(hubId)).toBe('shredded')
        const [note] = await fresh.db.select().from(schema.notes).where(eq(schema.notes.id, noteId))
        expect([note!.authorEnvelope, note!.adminEnvelopes]).toEqual([null, []])
        expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
        expect(askedAbout('call-recordings/')).toHaveLength(1)

        // Recorded exactly as for a store that throws, and listed under its category.
        const { entries } = await fresh.audit.list(null, { eventType: 'calls', limit: 200 })
        const ofHub = (action: string) => entries.find(e => e.action === action && (e.details as { hubId?: string }).hubId === hubId)
        expect(ofHub('hubShredProviderMediaRemaining')).toMatchObject({ details: { remaining: 4 } })
        expect(ofHub('hubShredBlobsRemaining')).toMatchObject({ details: { fileMirrors: 1, sealedFiles: 1 } })
        expect((await markers(hubId))[0]!.status).toBe('queued')
        expect(await tombstones(hubId)).toHaveLength(1)

        // The collector gives up on the store after one request, whatever is queued.
        await fresh.db.insert(schema.sealedFileTombstones).values({ hubId, fileId: 'ee'.repeat(16) })
        silent.requests.length = 0
        await expect(collector(silent.blobs).collect()).rejects.toBeInstanceOf(BlobStoreTimeoutError)
        expect(silent.requests).toHaveLength(1)
        expect(await tombstones(hubId)).toHaveLength(2)

        // So does the sweep that comes back for the recordings, which no destroyed key protects.
        silent.requests.length = 0
        await fresh.providerMedia.retryPending(0)
        expect(askedAbout(encodeURIComponent(hubId))).toHaveLength(1)
        const stillMarked = () => fresh.db.select().from(schema.callRecords)
          .where(and(eq(schema.callRecords.hubId, hubId), eq(schema.callRecords.hasRecording, true)))
        expect(await stillMarked()).toHaveLength(4)

        // Once the store answers, the queues and the sweep finish it.
        fresh.useBlobStorage(blob)
        await fresh.providerMedia.retryPending(0)
        expect(recordings.some(k => blob.objects.has(k))).toBe(false)
        expect(await stillMarked()).toEqual([])
        await fresh.erasure.processEnvelopeRevocationJob((await markers(hubId))[0]!.id)
        await collector(blob).collect()
        expect([...mirrors, ...segments].some(k => blob.objects.has(k))).toBe(false)
        expect(await tombstones(hubId)).toEqual([])
      })

      it('without the override, a hub whose recordings are left is refused as failed, never left executing', async () => {
        const { hubId } = await hubWithBlobs(fakeBlobStore())
        await withRecordings(hubId, 3)
        fresh.useBlobStorage(silent.blobs)
        expect(await runDueShred(hubId, false)).toBe('failed')
        expect(await hubStatus(hubId)).toBe('shred_pending')
        expect(askedAbout('call-recordings/')).toHaveLength(1)
      })

      it('without the override, a hub with only file blobs is shredded and what is left is queued', async () => {
        const { hubId } = await hubWithBlobs(fakeBlobStore())
        fresh.useBlobStorage(silent.blobs)
        expect(await runDueShred(hubId, false)).toBe('completed')
        expect(await hubStatus(hubId)).toBe('shredded')
        expect(await remainingEntry(hubId)).toMatchObject({ details: { fileMirrors: 1, sealedFiles: 1 } })
      })
    })
  })

  it('404s for a hub that does not exist', async () => {
    await expect(
      fresh.shred.execute('hub-nope', EXECUTOR, fresh.audit, fresh.providerMedia),
    ).rejects.toMatchObject({ status: 404 })
  })

  // #2297: caller audio the telephony provider holds is plaintext on a third
  // party's disk — no key the shred destroys protects it.
  describe('provider-held recordings', () => {
    const account = { providerAccountId: () => 'twilio:AC-test' }
    it('deletes them at the provider before the shred, through the hub adapter', async () => {
      const hubId = await createHub()
      await fresh.recordings.track({ hubId, callId: 'call-a', recordingSid: 'RE-vm', kind: 'voicemail', adapter: account })
      await fresh.recordings.track({ hubId, callId: 'call-b', recordingSid: 'RE-call', kind: 'call', adapter: account })
      const deleted: string[] = []
      fresh.useTelephonyAdapter({ ...account, deleteRecording: async (sid) => { deleted.push(sid) } })
      try {
        await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
      } finally {
        fresh.useTelephonyAdapter(null)
      }
      expect(deleted.sort()).toEqual(['RE-call', 'RE-vm'])
      expect(await fresh.recordings.listHeld(hubId)).toEqual([])
      const [hub] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId))
      expect(hub!.status).toBe('shredded')
    })

    // #2309: the server's own copy is sealed under SERVER_KEK, which no shred
    // destroys — so it has to be deleted, not merely un-keyed.
    it('deletes the server\'s own sealed copy of a call recording', async () => {
      const hubId = await createHub()
      await fresh.db.insert(schema.callRecords).values({
        callId: 'call-copy', hubId, startedAt: new Date(), status: 'completed', encryptedContent: 'x',
      })
      const source = { getRecordingAudio: async () => new Uint8Array([1, 2, 3]).buffer }
      await fresh.callRecordings.copyFromProvider(source, { hubId, callId: 'call-copy', recordingSid: 'RE-gone' })
      expect(await fresh.callRecordings.read(hubId, 'call-copy')).not.toBeNull()

      await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

      expect(await fresh.callRecordings.read(hubId, 'call-copy'), 'a shredded hub must not keep playable audio').toBeNull()
      expect(await fresh.callRecordings.hasCopy(hubId, 'call-copy')).toBe(false)
    })

    it('refuses to shred while the provider will not delete, and keeps the handle', async () => {
      const hubId = await createHub()
      await fresh.recordings.track({ hubId, callId: 'call-c', recordingSid: 'RE-stuck', kind: 'call', adapter: account })
      fresh.useTelephonyAdapter({ ...account, deleteRecording: async () => { throw new Error('Twilio recording deletion failed: 503') } })
      try {
        await expect(fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)).rejects.toMatchObject({
          status: 502,
        })
      } finally {
        fresh.useTelephonyAdapter(null)
      }
      const [hub] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId))
      expect(hub!.status, 'a shred that leaves caller audio at the provider must not report success').toBe('active')
      const held = await fresh.recordings.listHeld(hubId)
      expect(held).toHaveLength(1)
      expect(held[0]!.deleteAttempts).toBe(1)
      expect(held[0]!.lastError).toContain('503')
    })

    it('an emergency shred proceeds anyway, and records what the provider still holds', async () => {
      const hubId = await createHub()
      await fresh.recordings.track({ hubId, callId: 'call-e', recordingSid: 'RE-stuck-e', kind: 'call', adapter: account })
      fresh.useTelephonyAdapter({ ...account, deleteRecording: async () => { throw new Error('provider down') } })
      try {
        await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia, { emergencyOverride: true })
      } finally {
        fresh.useTelephonyAdapter(null)
      }
      const [hub] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId))
      expect(hub!.status, 'a provider outage must not keep a hub readable under an emergency override').toBe('shredded')
      const { entries } = await fresh.audit.list(null)
      const remaining = entries.find(e => e.action === 'hubShredProviderMediaRemaining' && (e.details as { hubId?: string }).hubId === hubId)
      expect(remaining, 'what is left at the provider must be on the platform chain').toBeDefined()
    })

    it('refuses to shred while a recording the provider holds has no handle, even with a working provider', async () => {
      const hubId = await createHub()
      await fresh.recordings.trackUnaddressable({ hubId, callId: 'call-u', kind: 'voicemail', adapter: account })
      const deleted: string[] = []
      fresh.useTelephonyAdapter({ ...account, deleteRecording: async (sid) => { deleted.push(sid) } })
      try {
        await expect(fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)).rejects.toMatchObject({
          status: 502,
        })
      } finally {
        fresh.useTelephonyAdapter(null)
      }
      expect(deleted, 'there is no handle to hand the provider').toEqual([])
      const [hub] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId))
      expect(hub!.status, 'audio nothing can address is not shredded by pretending it is not there').toBe('active')
      expect(await fresh.recordings.listHeld(hubId)).toMatchObject([{ callId: 'call-u', addressable: false }])
    })

    it('refuses to shred when no provider is configured to ask', async () => {
      const hubId = await createHub()
      await fresh.recordings.track({ hubId, callId: 'call-d', recordingSid: 'RE-orphan', kind: 'voicemail', adapter: account })
      await expect(fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)).rejects.toMatchObject({
        status: 502,
      })
      expect(await fresh.recordings.listHeld(hubId)).toHaveLength(1)
    })
  })
})
