/**
 * Unit tests for routes/uploads.ts
 *
 * Tests: hub scoping (#2462), size limits, ownership checks, chunk validation,
 * completion logic.
 *
 * Bug fixed: chunk upload previously used `files:download-all` to gate admin overrides,
 * now correctly uses `files:manage-all`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../../types'
import uploadsRouter from '../../routes/uploads'
import { serviceErrorHandler } from '../helpers/service-error-handler'
import { ServiceError } from '../../services/service-error'

// ---------------------------------------------------------------------------
// Test app factory
// ---------------------------------------------------------------------------

type FileRecordLike = {
  id: string
  uploadedBy: string
  status: string
  completedChunks: number
  totalChunks: number
  totalSize: number
  recipientEnvelopes?: unknown[]
  encryptedMetadata?: unknown[]
}

const BLOB_STUB = {
  put: vi.fn().mockResolvedValue(undefined),
  get: vi.fn(),
  delete: vi.fn().mockResolvedValue(undefined),
  list: vi.fn().mockResolvedValue({ objects: [] }),
}

/** What the services answer for a hub the shred has deleted the keys of (#3666). */
const hubShredded = () => new ServiceError(409, 'Hub is shredded — its keys are destroyed', 'hub_shredded')

// Hono bindings — passed as 3rd arg to app.request() so that c.env.BLOB_STORAGE resolves
const BLOB_BINDINGS = { BLOB_STORAGE: BLOB_STUB }

const HUB = 'hub-1'
// The hub's admin recipient: a file's key must be wrapped for it (#2174).
const ADMIN = 'ad'.repeat(32)
const NON_ADMIN = 'ee'.repeat(32)
const fileKeyFor = (pubkey: string) => ({ pubkey, enc: 'b'.repeat(64), ct: 'a3d5ebd6ebc146da4dd81d9c119edd1efadeca1c1e73fabd70b9c1addfcac598fc460778415adbd1ed098712511ab244' })
/** An init body's key envelopes, sealed to the admin. */
const SEALED = { recipientEnvelopes: [fileKeyFor(ADMIN), fileKeyFor(NON_ADMIN)] }
const COMPLETED_AT = new Date('2026-11-05T12:00:00.000Z')

function makeApp(opts: {
  permissions?: string[]
  pubkey?: string
  fileRecord?: FileRecordLike
  /** The path hub hubContext would set; `null` = an unscoped mount. */
  hubId?: string | null
  /** The hub has been shredded: every upload step is refused before it stores anything. */
  shredded?: boolean
} = {}) {
  const {
    shredded = false,
    hubId = HUB,
    permissions = ['files:upload'],
    pubkey = 'uploader-pub',
    fileRecord = {
      id: 'upload-1',
      uploadedBy: 'uploader-pub',
      status: 'uploading',
      completedChunks: 0,
      totalChunks: 3,
      totalSize: 1024,
      recipientEnvelopes: [],
      encryptedMetadata: [],
    },
  } = opts

  const mockAudit = { log: vi.fn().mockResolvedValue(undefined) }
  const mockConversations = {
    createFile: vi.fn().mockResolvedValue(undefined),
    // A plain (non-report) conversation assigned to the caller.
    getByIdForHub: vi.fn().mockResolvedValue({ id: 'c1', assignedTo: pubkey, contactIdentifierHash: 'h', metadata: null }),
    getFileInHub: vi.fn().mockResolvedValue({ hubId: HUB, ownerKind: 'entity_field', ...fileRecord }),
    recordChunk: vi.fn().mockResolvedValue({ completedChunks: 1, totalChunks: fileRecord.totalChunks }),
    claimFileForAssembly: vi.fn().mockResolvedValue(true),
    releaseFileAssembly: vi.fn().mockResolvedValue(undefined),
    markFileComplete: vi.fn().mockResolvedValue(COMPLETED_AT),
    assertHubAcceptsUploads: vi.fn().mockImplementation(async () => { if (shredded) throw hubShredded() }),
  }

  const mockErasure = { queueHubMirrorSweep: vi.fn().mockResolvedValue(undefined) }
  const mockIdentity = { listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([ADMIN]) }

  const app = new Hono<AppEnv>()
  app.onError(serviceErrorHandler)
  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    if (hubId) c.set('hubId', hubId)
    c.set('requestId', 'req-test')
    c.set('services', {
      audit: mockAudit,
      conversations: mockConversations,
      erasure: mockErasure,
      identity: mockIdentity,
    } as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/', uploadsRouter)

  // Wrap app.request to always inject BLOB_STORAGE as Hono bindings (c.env.BLOB_STORAGE)
  const request = (input: string, init?: RequestInit) =>
    app.request(input, init, BLOB_BINDINGS)

  return { app, request, mockConversations, mockAudit, mockErasure, mockIdentity }
}

// ---------------------------------------------------------------------------
// Global permission gate
// ---------------------------------------------------------------------------

describe('uploads route — hub-scoped permission gate (files:upload)', () => {
  it('rejects users without files:upload on POST /init', async () => {
    const { request } = makeApp({ permissions: [] })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(403)
  })

  it('is not served outside a hub (#2462)', async () => {
    // An unscoped request's permissions come from global roles alone, which a
    // hub member does not have — and a file made there would have no hub.
    const { request, mockConversations } = makeApp({ hubId: null, permissions: ['*'] })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'entity_field' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(404)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('refuses an upload naming no owner', async () => {
    const { request, mockConversations } = makeApp()
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(400)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('refuses attaching to a conversation the caller cannot post into', async () => {
    const { request, mockConversations } = makeApp({ permissions: ['files:upload'] })
    mockConversations.getByIdForHub.mockResolvedValueOnce({ id: 'c1', assignedTo: 'someone-else', contactIdentifierHash: 'h', metadata: null })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(403)
    expect(mockConversations.getByIdForHub).toHaveBeenCalledWith('c1', HUB)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('refuses attaching to a report the caller cannot read', async () => {
    const { request, mockConversations } = makeApp({ permissions: ['files:upload'] })
    mockConversations.getByIdForHub.mockResolvedValueOnce({ id: 'r1', assignedTo: null, contactIdentifierHash: 'other-reporter', metadata: { type: 'report' } })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'r1' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(403)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('refuses a case-record file without evidence:upload', async () => {
    const { request, mockConversations } = makeApp({ permissions: ['files:upload'] })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'case_record', caseRecordId: 'case-1' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(403)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('records a case-record file for a caller with evidence:upload', async () => {
    const { request, mockConversations } = makeApp({ permissions: ['files:upload', 'evidence:upload'] })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'case_record', caseRecordId: 'case-1' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(200)
    expect(mockConversations.createFile).toHaveBeenCalledWith(
      expect.objectContaining({ hubId: HUB, owner: { kind: 'case_record', caseRecordId: 'case-1' } }),
    )
  })

  it('refuses to complete when the chunks do not add up to the declared size', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) })
    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading',
        completedChunks: 1, totalChunks: 1, totalSize: 3,
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(400)
    expect(mockConversations.markFileComplete).not.toHaveBeenCalled()
  })

  it('refuses more chunks, or a second completion, once the upload is complete', async () => {
    const done = {
      id: 'upload-1', uploadedBy: 'uploader-pub', status: 'complete',
      completedChunks: 1, totalChunks: 1, totalSize: 3,
    }
    const { request, mockConversations } = makeApp({ fileRecord: done })
    const chunk = await request('/upload-1/chunks/0', { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
    expect(chunk.status).toBe(409)
    const again = await request('/upload-1/complete', { method: 'POST' })
    expect(again.status).toBe(409)
    expect(mockConversations.recordChunk).not.toHaveBeenCalled()
    expect(mockConversations.markFileComplete).not.toHaveBeenCalled()
  })

  it('reads an upload only through its path hub', async () => {
    const { request, mockConversations } = makeApp()
    await request('/upload-1/status')
    expect(mockConversations.getFileInHub).toHaveBeenCalledWith('upload-1', HUB)
  })

  it('allows users with files:upload', async () => {
    const { request } = makeApp({ permissions: ['files:upload'] })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// POST /init — size limits
// ---------------------------------------------------------------------------

describe('POST /uploads/init — a file an admin can open (#2174)', () => {
  const init = (request: ReturnType<typeof makeApp>['request'], body: Record<string, unknown>) =>
    request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: 100, totalChunks: 1, ...body }),
    })

  it('accepts a file key wrapped for an admin among other recipients', async () => {
    const { request, mockConversations, mockIdentity } = makeApp()
    const res = await init(request, { recipientEnvelopes: [fileKeyFor(NON_ADMIN), fileKeyFor(ADMIN)] })
    expect(res.status).toBe(200)
    expect(mockConversations.createFile).toHaveBeenCalledOnce()
    expect(mockIdentity.listAdminEnvelopeRecipients).toHaveBeenCalledWith(undefined, HUB)
  })

  it('REFUSES (422) a file whose key no admin can unwrap, and creates no row', async () => {
    const { request, mockConversations, mockAudit } = makeApp()
    const res = await init(request, { recipientEnvelopes: [fileKeyFor(NON_ADMIN)] })
    expect(res.status).toBe(422)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
    expect(mockAudit.log).not.toHaveBeenCalled()
  })

  it('REFUSES (422) a file sent with no key envelopes at all', async () => {
    const { request, mockConversations } = makeApp()
    for (const body of [{}, { recipientEnvelopes: [] }]) {
      const res = await init(request, body)
      expect(res.status).toBe(422)
    }
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('REFUSES (503) when the hub has no admin recipient at all', async () => {
    const { request, mockConversations, mockIdentity } = makeApp()
    mockIdentity.listAdminEnvelopeRecipients.mockResolvedValueOnce([])
    const res = await init(request, SEALED)
    expect(res.status).toBe(503)
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })
})

describe('POST /uploads/init', () => {
  it('rejects files over 100 MB', async () => {
    const { request } = makeApp()
    const oversized = 100 * 1024 * 1024 + 1
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: oversized, totalChunks: 1 }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/too large/)
  })

  it('accepts files exactly at 100 MB limit', async () => {
    const { request } = makeApp()
    const exactly100MB = 100 * 1024 * 1024
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: exactly100MB, totalChunks: 10 }),
    })
    expect(res.status).toBe(200)
  })

  it('returns uploadId and totalChunks', async () => {
    const { request } = makeApp()
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: 1024, totalChunks: 3 }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { uploadId: string; totalChunks: number }
    expect(typeof body.uploadId).toBe('string')
    expect(body.totalChunks).toBe(3)
  })

  it('stores file record via service', async () => {
    const { request, mockConversations } = makeApp({ pubkey: 'user-pub' })
    await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'conv-1' }, totalSize: 500, totalChunks: 1 }),
    })
    expect(mockConversations.createFile).toHaveBeenCalledWith(
      expect.objectContaining({
        hubId: HUB,
        owner: { kind: 'conversation', conversationId: 'conv-1' },
        uploadedBy: 'user-pub',
        totalSize: 500,
        totalChunks: 1,
      }),
    )
  })

  it('audits upload start', async () => {
    const { request, mockAudit } = makeApp()
    await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'conversation', conversationId: 'c1' }, totalSize: 100, totalChunks: 1 }),
    })
    const started = mockAudit.log.mock.calls.find((call: unknown[]) => call[0] === 'fileUploadStarted')
    expect(started).toBeDefined()
    // Audited on the hub's chain, not the platform's.
    expect(started).toContain(HUB)
  })
})

// ---------------------------------------------------------------------------
// PUT /:id/chunks/:chunkIndex — chunk validation
// ---------------------------------------------------------------------------

describe('PUT /uploads/:id/chunks/:chunkIndex', () => {
  it('rejects invalid chunk index (NaN)', async () => {
    const { request } = makeApp()
    const res = await request('/upload-1/chunks/notanumber', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/Invalid chunk index/)
  })

  it('rejects negative chunk index', async () => {
    const { request } = makeApp()
    const res = await request('/upload-1/chunks/-1', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(400)
  })

  it('rejects empty chunk body', async () => {
    const { request } = makeApp()
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      body: new ArrayBuffer(0),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/Empty chunk/)
  })

  it('rejects chunk over 10 MB', async () => {
    const { request } = makeApp()
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1)
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      body: oversized,
    })
    expect(res.status).toBe(413)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/too large/)
  })

  it('refuses an oversized body from its Content-Length, before reading it (#3004)', async () => {
    BLOB_STUB.put.mockClear()
    const { request, mockConversations } = makeApp()
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      headers: { 'Content-Length': String(10 * 1024 * 1024 + 1) },
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(413)
    expect(BLOB_STUB.put).not.toHaveBeenCalled()
    expect(mockConversations.recordChunk).not.toHaveBeenCalled()
  })

  it('refuses a chunk index at or past totalChunks, and stores nothing (#3004)', async () => {
    BLOB_STUB.put.mockClear()
    const { request, mockConversations } = makeApp() // totalChunks: 3
    for (const index of ['3', '4', '99999']) {
      const res = await request(`/upload-1/chunks/${index}`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'Chunk index out of range', totalChunks: 3 })
    }
    expect(BLOB_STUB.put).not.toHaveBeenCalled()
    expect(mockConversations.recordChunk).not.toHaveBeenCalled()
  })

  it('refuses a non-canonical chunk index that parseInt would have read as a number (#3004)', async () => {
    const { request, mockConversations } = makeApp()
    for (const index of ['1abc', '01', '1.5', '1e1', '+1']) {
      const res = await request(`/upload-1/chunks/${index}`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
      expect(res.status).toBe(400)
    }
    expect(mockConversations.recordChunk).not.toHaveBeenCalled()
  })

  it('records the chunk by its index, in its hub (#3004)', async () => {
    const { request, mockConversations } = makeApp()
    const res = await request('/upload-1/chunks/2', { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
    expect(res.status).toBe(200)
    expect(mockConversations.recordChunk).toHaveBeenCalledWith('upload-1', HUB, 2)
  })

  it('answers 409 when the upload was claimed while the chunk was in flight (#3004)', async () => {
    const { request, mockConversations } = makeApp()
    mockConversations.recordChunk.mockResolvedValueOnce(null)
    const res = await request('/upload-1/chunks/0', { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
    expect(res.status).toBe(409)
  })

  it('rejects upload from non-owner (IDOR protection)', async () => {
    const { request } = makeApp({
      pubkey: 'attacker-pub',
      permissions: ['files:upload'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'victim-pub',
        status: 'uploading',
        completedChunks: 0,
        totalChunks: 1,
        totalSize: 100,
      },
    })
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(403)
  })

  it('allows files:manage-all to bypass ownership check on chunks', async () => {
    const { request } = makeApp({
      pubkey: 'admin-pub',
      permissions: ['files:upload', 'files:manage-all'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 0,
        totalChunks: 1,
        totalSize: 100,
      },
    })
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(200)
  })

  it('rejects files:download-all from bypassing upload ownership', async () => {
    const { request } = makeApp({
      pubkey: 'admin-pub',
      permissions: ['files:upload', 'files:download-all'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 0,
        totalChunks: 1,
        totalSize: 100,
      },
    })
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(403)
  })

  it('accepts valid chunk from owner', async () => {
    const { request } = makeApp()
    const res = await request('/upload-1/chunks/0', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { chunkIndex: number; completedChunks: number }
    expect(body.chunkIndex).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// POST /:id/complete — completion logic
// ---------------------------------------------------------------------------

describe('POST /uploads/:id/complete', () => {
  beforeEach(() => {
    BLOB_STUB.get.mockReset()
    BLOB_STUB.put.mockReset()
    BLOB_STUB.delete.mockReset()
    BLOB_STUB.put.mockResolvedValue(undefined)
    BLOB_STUB.delete.mockResolvedValue(undefined)
  })

  it('rejects completion when not all chunks uploaded', async () => {
    const { request } = makeApp({
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'uploader-pub',
        status: 'uploading',
        completedChunks: 1,
        totalChunks: 3,
        totalSize: 300,
        recipientEnvelopes: [],
        encryptedMetadata: [],
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string; completedChunks: number; totalChunks: number }
    expect(body.error).toMatch(/Not all chunks/)
    expect(body.completedChunks).toBe(1)
    expect(body.totalChunks).toBe(3)
  })

  it('returns 403 for non-owner trying to complete', async () => {
    const { request } = makeApp({
      pubkey: 'attacker',
      permissions: ['files:upload'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'victim',
        status: 'uploading',
        completedChunks: 2,
        totalChunks: 2,
        totalSize: 200,
        recipientEnvelopes: [],
        encryptedMetadata: [],
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(403)
  })

  it('allows files:manage-all to bypass ownership check on complete', async () => {
    const chunk0 = new Uint8Array([1, 2])
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(chunk0.buffer) })
    BLOB_STUB.put.mockResolvedValue(undefined)
    BLOB_STUB.delete.mockResolvedValue(undefined)

    const { request } = makeApp({
      pubkey: 'admin-pub',
      permissions: ['files:upload', 'files:manage-all'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 1,
        totalChunks: 1,
        totalSize: 2,
        recipientEnvelopes: [],
        encryptedMetadata: [],
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(200)
  })

  it('rejects files:download-all from bypassing ownership on complete', async () => {
    const { request } = makeApp({
      pubkey: 'admin-pub',
      permissions: ['files:upload', 'files:download-all'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 2,
        totalChunks: 2,
        totalSize: 200,
        recipientEnvelopes: [],
        encryptedMetadata: [],
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(403)
  })

  it('returns 500 when a chunk is missing from blob storage', async () => {
    BLOB_STUB.get.mockResolvedValueOnce(null) // chunk 0 is missing
    const { request } = makeApp({
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'uploader-pub',
        status: 'uploading',
        completedChunks: 2,
        totalChunks: 2,
        totalSize: 200,
        recipientEnvelopes: [],
        encryptedMetadata: [],
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(500)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/Missing chunk/)
  })

  it('refuses a second concurrent complete without assembling (#2491)', async () => {
    BLOB_STUB.get.mockClear()
    BLOB_STUB.put.mockClear()
    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading',
        completedChunks: 2, totalChunks: 2, totalSize: 4,
      },
    })
    mockConversations.claimFileForAssembly.mockResolvedValueOnce(false)
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(BLOB_STUB.get).not.toHaveBeenCalled()
    expect(BLOB_STUB.put).not.toHaveBeenCalled()
    expect(mockConversations.markFileComplete).not.toHaveBeenCalled()
    // It never held the claim, so it has nothing to hand back.
    expect(mockConversations.releaseFileAssembly).not.toHaveBeenCalled()
  })

  it('claims the upload in its hub before reading a chunk (#2491)', async () => {
    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading',
        completedChunks: 1, totalChunks: 1, totalSize: 2,
      },
    })
    BLOB_STUB.get.mockImplementationOnce(async () => {
      expect(mockConversations.claimFileForAssembly).toHaveBeenCalledWith('upload-1', HUB)
      return { arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) }
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(200)
  })

  it('hands the claim back when assembly fails, so the complete can be retried (#2491)', async () => {
    BLOB_STUB.get.mockResolvedValueOnce(null)
    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading',
        completedChunks: 1, totalChunks: 1, totalSize: 2,
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(500)
    expect(mockConversations.releaseFileAssembly).toHaveBeenCalledWith('upload-1')
  })

  it('hands the claim back when the assembled size is wrong (#2491)', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) })
    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading',
        completedChunks: 1, totalChunks: 1, totalSize: 2,
      },
    })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(400)
    expect(mockConversations.releaseFileAssembly).toHaveBeenCalledWith('upload-1')
  })

  it('does not hand the claim back once the file is complete (#2491)', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) })
    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading',
        completedChunks: 1, totalChunks: 1, totalSize: 2,
      },
    })
    expect((await request('/upload-1/complete', { method: 'POST' })).status).toBe(200)
    expect(mockConversations.releaseFileAssembly).not.toHaveBeenCalled()
  })

  it('assembles chunks and marks file complete', async () => {
    const chunk0 = new Uint8Array([1, 2])
    const chunk1 = new Uint8Array([3, 4])
    BLOB_STUB.get
      .mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(chunk0.buffer) })
      .mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(chunk1.buffer) })

    const { request, mockConversations } = makeApp({
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'uploader-pub',
        status: 'uploading',
        completedChunks: 2,
        totalChunks: 2,
        totalSize: 4,
        recipientEnvelopes: [],
        encryptedMetadata: [],
      },
    })

    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json() as { fileId: string; status: string; completedAt: string }
    expect(body.fileId).toBe('upload-1')
    expect(body.status).toBe('complete')
    expect(body.completedAt).toBe(COMPLETED_AT.toISOString())
    expect(mockConversations.markFileComplete).toHaveBeenCalledWith('upload-1')
  })
})

// ---------------------------------------------------------------------------
// A shredded hub stores nothing more (#3666)
// ---------------------------------------------------------------------------

describe('an upload to a shredded hub', () => {
  beforeEach(() => {
    BLOB_STUB.get.mockReset()
    BLOB_STUB.put.mockReset()
    BLOB_STUB.delete.mockReset()
    BLOB_STUB.list.mockReset()
    BLOB_STUB.put.mockResolvedValue(undefined)
    BLOB_STUB.delete.mockResolvedValue(undefined)
    BLOB_STUB.list.mockResolvedValue({ objects: [] })
  })
  const COMPLETE_READY: FileRecordLike = {
    id: 'upload-1', uploadedBy: 'uploader-pub', status: 'uploading', completedChunks: 1, totalChunks: 1, totalSize: 2,
    recipientEnvelopes: [fileKeyFor(ADMIN)], encryptedMetadata: [],
  }
  const answer = async (res: Response) => (await res.json()) as { code?: string }

  it('is refused at init, before a row exists', async () => {
    const { request, mockConversations } = makeApp({ shredded: true })
    const res = await request('/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...SEALED, owner: { kind: 'entity_field' }, totalSize: 100, totalChunks: 1 }),
    })
    expect(res.status).toBe(409)
    expect((await answer(res)).code).toBe('hub_shredded')
    expect(mockConversations.createFile).not.toHaveBeenCalled()
  })

  it('is refused at a chunk, before the chunk is put in the store', async () => {
    const { request, mockConversations } = makeApp({ shredded: true })
    const res = await request('/upload-1/chunks/0', { method: 'PUT', body: new Uint8Array([1]) })
    expect(res.status).toBe(409)
    expect((await answer(res)).code).toBe('hub_shredded')
    expect(BLOB_STUB.put).not.toHaveBeenCalled()
    expect(mockConversations.recordChunk).not.toHaveBeenCalled()
  })

  it('is refused at complete, before the claim and before the mirror is written', async () => {
    const { request, mockConversations } = makeApp({ shredded: true, fileRecord: COMPLETE_READY })
    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(409)
    expect((await answer(res)).code).toBe('hub_shredded')
    expect(mockConversations.claimFileForAssembly).not.toHaveBeenCalled()
    expect(BLOB_STUB.put).not.toHaveBeenCalled()
  })

  it('that the shred overtakes at the last step has its content and mirrors deleted, and is handed back', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) })
    const keys = ['files/upload-1/content', 'files/upload-1/envelopes', 'files/upload-1/metadata']
    BLOB_STUB.list.mockResolvedValueOnce({ objects: keys.map(key => ({ key })) }).mockResolvedValue({ objects: [] })
    const { request, mockConversations } = makeApp({ fileRecord: COMPLETE_READY })
    mockConversations.markFileComplete.mockRejectedValueOnce(hubShredded())
    // The hub reads shredded again when the route asks after the failure.
    mockConversations.assertHubAcceptsUploads.mockResolvedValueOnce(undefined).mockRejectedValue(hubShredded())

    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(409)
    expect((await answer(res)).code).toBe('hub_shredded')
    expect(BLOB_STUB.list).toHaveBeenCalledWith('files/upload-1/', expect.anything())
    expect(BLOB_STUB.delete.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(keys))
    expect(mockConversations.releaseFileAssembly).toHaveBeenCalledWith('upload-1')
  })

  it('records what it could not delete, rather than leaving a wrap behind unsaid', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) })
    BLOB_STUB.list.mockRejectedValue(new Error('store down'))
    const { request, mockConversations, mockAudit, mockErasure } = makeApp({ fileRecord: COMPLETE_READY })
    mockConversations.markFileComplete.mockRejectedValueOnce(hubShredded())
    mockConversations.assertHubAcceptsUploads.mockResolvedValueOnce(undefined).mockRejectedValue(hubShredded())

    const res = await request('/upload-1/complete', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(mockAudit.log).toHaveBeenCalledWith('hubShredBlobsRemaining', 'system', expect.objectContaining({ hubId: HUB, errors: ['store down'] }))
    expect(mockErasure.queueHubMirrorSweep).toHaveBeenCalledWith(HUB)
  })

  it('deletes only the mirrors it wrote when it failed for another reason and the hub is not shredded', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) })
    const { request, mockConversations } = makeApp({ fileRecord: COMPLETE_READY })
    mockConversations.markFileComplete.mockRejectedValueOnce(new Error('connection reset'))

    expect((await request('/upload-1/complete', { method: 'POST' })).status).toBe(500)
    expect(mockConversations.releaseFileAssembly).toHaveBeenCalledWith('upload-1')
    expect(BLOB_STUB.delete.mock.calls.map(c => c[0]).filter(key => !key.includes('/chunk-')).sort()).toEqual(['files/upload-1/envelopes', 'files/upload-1/metadata'])
    expect(BLOB_STUB.list).not.toHaveBeenCalled()
  })

  it('still deletes the mirrors when handing the claim back fails, or the hub cannot be asked', async () => {
    BLOB_STUB.get.mockResolvedValueOnce({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) })
    const { request, mockConversations, mockErasure } = makeApp({ fileRecord: COMPLETE_READY })
    mockConversations.markFileComplete.mockRejectedValueOnce(new Error('connection reset'))
    mockConversations.releaseFileAssembly.mockRejectedValueOnce(new Error('connection reset'))
    mockConversations.assertHubAcceptsUploads.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('connection reset'))

    expect((await request('/upload-1/complete', { method: 'POST' })).status).toBe(500)
    expect(BLOB_STUB.delete.mock.calls.map(c => c[0]).filter(key => !key.includes('/chunk-')).sort()).toEqual(['files/upload-1/envelopes', 'files/upload-1/metadata'])
    expect(mockErasure.queueHubMirrorSweep).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// GET /:id/status — upload status
// ---------------------------------------------------------------------------

describe('GET /uploads/:id/status', () => {
  it('returns upload status for the owner', async () => {
    const { request } = makeApp({
      pubkey: 'uploader-pub',
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'uploader-pub',
        status: 'uploading',
        completedChunks: 1,
        totalChunks: 3,
        totalSize: 300,
      },
    })
    const res = await request('/upload-1/status')
    expect(res.status).toBe(200)
    const body = await res.json() as { status: string; completedChunks: number }
    expect(body.status).toBe('uploading')
    expect(body.completedChunks).toBe(1)
  })

  it('returns 404 for non-owner (obfuscated as not found)', async () => {
    const { request } = makeApp({
      pubkey: 'stranger',
      permissions: ['files:upload'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 1,
        totalChunks: 3,
        totalSize: 300,
      },
    })
    const res = await request('/upload-1/status')
    expect(res.status).toBe(404)
  })

  it('allows files:manage-all to bypass ownership check on status', async () => {
    const { request } = makeApp({
      pubkey: 'admin-pub',
      permissions: ['files:upload', 'files:manage-all'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 2,
        totalChunks: 3,
        totalSize: 300,
      },
    })
    const res = await request('/upload-1/status')
    expect(res.status).toBe(200)
    const body = await res.json() as { status: string }
    expect(body.status).toBe('uploading')
  })

  it('rejects files:download-all from bypassing ownership on status', async () => {
    const { request } = makeApp({
      pubkey: 'admin-pub',
      permissions: ['files:upload', 'files:download-all'],
      fileRecord: {
        id: 'upload-1',
        uploadedBy: 'someone-else',
        status: 'uploading',
        completedChunks: 1,
        totalChunks: 3,
        totalSize: 300,
      },
    })
    const res = await request('/upload-1/status')
    expect(res.status).toBe(404)
  })
})
