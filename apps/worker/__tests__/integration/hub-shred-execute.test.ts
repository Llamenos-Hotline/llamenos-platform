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
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'
import { encryptCallRecordForStorage, encryptMessageForStorage } from '../../lib/crypto'

// The native FFI cannot load under vitest (its module runner strips
// import.meta.dir, which ffi.ts needs to find the .so), so every integration
// test on this import graph mocks it — with a pure-TS HPKE that matches the
// Rust wire format. Unwrap-after-shred throwing is meaningful either way.
vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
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
      hubId, docId: `doc-${hubId}`, typeRef: 'tag', schemaVersion: 1, tier: 4, rk: 1, rid: '00'.repeat(16),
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
      tier: 2, rk: 1, rid: '00'.repeat(16), epoch: 1, head: { seq: 1, hash: '33'.repeat(32) }, enc: 'e', ct: 'c',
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
    fresh.useBlobStorage(undefined as never)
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
