/**
 * Deleting a case deletes its files (#3364), against real PostgreSQL and an
 * object store that can be LISTED.
 *
 * Every assertion is on the store's listing as well as on rows: the defect was
 * ciphertext no row names, which a row-only test cannot see.
 */
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { freshHubDb } from './hub-shred-helpers'
import { DeletionService } from '../../services/deletion'
import { CasesService } from '../../services/cases'
import { GroupKeysService } from '../../services/group-keys'
import { SealedFilesService } from '../../services/sealed-files'
import { filePrefix, segmentKey } from '@protocol/schemas/sealed-files'
import type { BlobListPage, BlobStorage } from '../../types'

const fresh = freshHubDb('case_delete_files')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

class ListableStore implements Pick<BlobStorage, 'put' | 'get' | 'delete' | 'list'> {
  objects = new Map<string, { size: number; lastModified: Date }>()
  refuseDeleteOf: string | null = null
  async put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array | string) {
    const size = typeof body === 'string' ? body.length : body instanceof ReadableStream ? 0 : body.byteLength
    this.objects.set(key, { size, lastModified: new Date() })
  }
  async get() { return null }
  async delete(key: string) {
    if (this.refuseDeleteOf && key.startsWith(this.refuseDeleteOf)) throw new Error('store refused the delete')
    this.objects.delete(key)
  }
  async list(prefix: string, opts?: { cursor?: string; limit?: number }): Promise<BlobListPage> {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort()
    const start = opts?.cursor ? keys.findIndex((k) => k > opts.cursor!) : 0
    if (start < 0) return { objects: [] }
    const limit = opts?.limit ?? 1000
    const page = keys.slice(start, start + limit)
    return {
      objects: page.map((key) => ({ key, ...this.objects.get(key)! })),
      nextCursor: start + limit < keys.length ? page[page.length - 1] : undefined,
    }
  }
  keysUnder(prefix: string) { return [...this.objects.keys()].filter((k) => k.startsWith(prefix)) }
}

let hubCounter = 0
async function createHub(): Promise<string> {
  const id = `hub-cdf-${++hubCounter}-${Math.random().toString(36).slice(2, 8)}`
  await fresh.hubs.createHubWithoutChain({
    id, name: id, slug: id, status: 'active', createdBy: 'integration-test',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  return id
}

function build(store: ListableStore) {
  const deletion = new DeletionService(fresh.db, { blobs: store, incidents: { signal: vi.fn(), signalPlatform: vi.fn() } as never })
  const sealedFiles = new SealedFilesService(fresh.db, new GroupKeysService(fresh.db), store as unknown as BlobStorage, { format2Files: true })
  return new CasesService(fresh.db, { deletion, sealedFiles })
}

async function seedCase(hubId: string) {
  const [kase] = await fresh.db.insert(schema.caseRecords).values({ hubId, createdBy: 'x', encryptedSummary: 's' } as never).returning()
  return kase
}

/** A legacy (v1) file of the case, its blobs in `store`. */
async function seedLegacyFile(store: ListableStore, hubId: string, caseId: string) {
  const [file] = await fresh.db.insert(schema.files).values({
    hubId, ownerKind: 'case_record', caseRecordId: caseId, uploadedBy: 'x', status: 'complete',
  }).returning()
  for (const part of ['content', 'envelopes', 'metadata', 'chunk-000000']) await store.put(`files/${file.id}/${part}`, 'x'.repeat(10))
  return file.id
}

/** A sealed (v2) file of the case, its segment in `store`. */
async function seedSealedFile(store: ListableStore, hubId: string, caseId: string) {
  const id = crypto.randomUUID().replaceAll('-', '')
  await fresh.db.insert(schema.sealedFiles).values({
    id, hubId, ownerKind: 'case_record', caseRecordId: caseId, uploadedBy: 'x', segments: 1, paddedSize: 10,
    prefix: '00000000000000', summaryBlob: 's', fileBlob: 'f', summaryHash: 'h', status: 'complete', merkleRoot: 'r', signature: 's', uploaderDevice: 'd',
  })
  await store.put(segmentKey(hubId, id, 0), 'x'.repeat(10))
  return id
}

async function seedEvidence(caseId: string, fileId: string) {
  const [row] = await fresh.db.insert(schema.evidence).values({
    caseId, fileId, filename: 'f', mimeType: 'image/png', sizeBytes: 10, classification: 'c',
    integrityHash: 'h', uploadedBy: 'x',
  } as never).returning()
  return row.id
}

const fileRows = (ids: string[]) => fresh.db.select().from(schema.files).then((r) => r.filter((f) => ids.includes(f.id)))

describe('deleting a case deletes its files and their blobs', () => {
  it('removes the legacy and sealed files of the case, rows and objects, and leaves another case alone', async () => {
    const store = new ListableStore()
    const cases = build(store)
    const hubId = await createHub()
    const kase = await seedCase(hubId)
    const other = await seedCase(hubId)
    const legacy = await seedLegacyFile(store, hubId, kase.id)
    const sealed = await seedSealedFile(store, hubId, kase.id)
    const otherLegacy = await seedLegacyFile(store, hubId, other.id)
    const otherSealed = await seedSealedFile(store, hubId, other.id)

    await cases.delete(kase.id)

    expect(await fresh.db.select().from(schema.caseRecords).where(eq(schema.caseRecords.id, kase.id))).toEqual([])
    expect(await fileRows([legacy])).toEqual([])
    expect(await fresh.db.select().from(schema.sealedFiles).where(eq(schema.sealedFiles.id, sealed))).toEqual([])
    expect(store.keysUnder(`files/${legacy}/`)).toEqual([])
    expect(store.keysUnder(filePrefix(hubId, sealed))).toEqual([])

    expect(await fileRows([otherLegacy])).toHaveLength(1)
    expect(await fresh.db.select().from(schema.sealedFiles).where(eq(schema.sealedFiles.id, otherSealed))).toHaveLength(1)
    expect(store.keysUnder(`files/${otherLegacy}/`)).not.toEqual([])
    expect(store.keysUnder(filePrefix(hubId, otherSealed))).not.toEqual([])
  })

  it('keeps the case and its files whole, and answers 502, when the store refuses a delete; a retry then completes', async () => {
    const store = new ListableStore()
    const cases = build(store)
    const hubId = await createHub()
    const kase = await seedCase(hubId)
    const legacy = await seedLegacyFile(store, hubId, kase.id)
    const evidenceId = await seedEvidence(kase.id, legacy)

    store.refuseDeleteOf = `files/${legacy}/`
    await expect(cases.delete(kase.id)).rejects.toMatchObject({ status: 502 })
    expect(await fresh.db.select().from(schema.caseRecords).where(eq(schema.caseRecords.id, kase.id))).toHaveLength(1)
    expect(await fileRows([legacy])).toHaveLength(1)
    expect(await fresh.db.select().from(schema.evidence).where(eq(schema.evidence.id, evidenceId))).toHaveLength(1)

    store.refuseDeleteOf = null
    await cases.delete(kase.id)
    expect(await fresh.db.select().from(schema.caseRecords).where(eq(schema.caseRecords.id, kase.id))).toEqual([])
    expect(await fileRows([legacy])).toEqual([])
    expect(store.keysUnder(`files/${legacy}/`)).toEqual([])
  })

  it('answers 404, deleting nothing, for a case that does not exist', async () => {
    const store = new ListableStore()
    await expect(build(store).delete('no-such-case')).rejects.toMatchObject({ status: 404 })
  })

  it('a merged-away record deleted afterwards does not take the primary\'s evidence file with it', async () => {
    const store = new ListableStore()
    const cases = build(store)
    const hubId = await createHub()
    const primary = await seedCase(hubId)
    const secondary = await seedCase(hubId)
    const file = await seedLegacyFile(store, hubId, secondary.id)
    await seedEvidence(secondary.id, file)

    await cases.mergeRecords(hubId, primary.id, secondary.id)
    await cases.delete(secondary.id)

    const [row] = await fileRows([file])
    expect(row.caseRecordId).toBe(primary.id)
    expect(store.keysUnder(`files/${file}/`)).not.toEqual([])
    expect(await fresh.db.select().from(schema.evidence).where(and(eq(schema.evidence.fileId, file), eq(schema.evidence.caseId, primary.id)))).toHaveLength(1)
  })

  it('a file whose case does not exist cannot be stored: the composite foreign key refuses it', async () => {
    const hubId = await createHub()
    await expect(
      fresh.db.insert(schema.files).values({
        hubId, ownerKind: 'case_record', caseRecordId: 'no-such-case', uploadedBy: 'x', status: 'complete',
      }),
    ).rejects.toThrow()
  })
})
