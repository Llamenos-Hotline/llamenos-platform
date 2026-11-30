/**
 * Unit tests for routes/reports.ts
 *
 * Tests: report access control, isReport guard, conversionEnabled auth,
 * message sending permissions, report type visibility.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../../types'
import reportsRouter from '../../routes/reports'
import { ServiceError } from '../../services/service-error'
import { settingsDomainMock } from '../helpers/settings-domain-mock'

// ---------------------------------------------------------------------------
// Schema-valid test data helpers
// ---------------------------------------------------------------------------

const HEX64 = 'a'.repeat(64)
const HPKE_ENC = 'b'.repeat(64)
const WRAPPED_CT = 'c'.repeat(96) // a 48-byte key wrap, lowercase hex (spec D2)

/** A valid recipientEnvelope for use in test request bodies. */
const testEnvelope = { pubkey: HEX64, enc: HPKE_ENC, ct: WRAPPED_CT }

// ---------------------------------------------------------------------------
// Test app factory
// ---------------------------------------------------------------------------

type ConvLike = {
  id: string
  contactIdentifierHash: string
  assignedTo?: string | null
  metadata?: unknown
  status?: string
}

type ReportTypeLike = { id: string; allowCaseConversion: boolean; isArchived?: boolean }

/**
 * A fixture as the full row the service returns — nulls and Dates — since the
 * route serializes rows into the wire shape (#2118).
 */
function asRow(conv: ConvLike) {
  const at = new Date('2026-11-01T12:00:00.000Z')
  return {
    hubId: 'hub-1',
    channelType: 'web',
    status: 'waiting',
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
    messageCount: 1,
    ...conv,
    assignedTo: conv.assignedTo ?? null,
    metadata: conv.metadata ?? null,
  }
}

function makeApp(opts: {
  permissions?: string[]
  pubkey?: string
  conversations?: ConvLike[]
  conversation?: ConvLike
  hubId?: string
  /**
   * Report type definitions keyed by the hub that owns them. The
   * `getCmsReportTypes` fake below mirrors the real service: a hub id selects
   * that hub's rows, no hub id selects every hub's rows.
   */
  reportTypesByHub?: Record<string, ReportTypeLike[]>
  /** X25519 keys the caller's devices registered. */
  deviceKeys?: string[]
} = {}) {
  const {
    permissions = ['reports:read-all', 'reports:create', 'reports:assign', 'reports:update', 'reports:send-message', 'cases:read-all'],
    pubkey = 'admin-pubkey',
    conversations = [],
    conversation = {
      id: 'report-1',
      contactIdentifierHash: 'reporter-pub',
      assignedTo: null,
      metadata: { type: 'report' },
    },
    hubId = 'hub-1',
    reportTypesByHub,
    deviceKeys = [],
  } = opts

  const mockAudit = { log: vi.fn().mockResolvedValue(undefined) }
  const mockConversations = {
    list: vi.fn().mockResolvedValue({ conversations: conversations.map(asRow), total: conversations.length }),
    // The hub guard (#2011) is its own fetch; the handler's getById stays the
    // mock these tests override per case.
    getByIdForHub: vi.fn().mockResolvedValue(asRow(conversation)),
    getById: vi.fn().mockResolvedValue(asRow(conversation)),
    create: vi.fn().mockResolvedValue(asRow(conversation)),
    addMessage: vi.fn().mockResolvedValue({
      id: 'msg-1', conversationId: 'report-1', direction: 'outbound', authorPubkey: null, externalId: null,
      encryptedContent: 'cafe', readerEnvelopes: [], hasAttachments: false, attachmentIds: [], status: 'sent',
      deliveredAt: null, readAt: null, failureReason: null, retryCount: 0, createdAt: new Date('2026-11-01T12:00:00.000Z'),
    }),
    update: vi.fn().mockResolvedValue(asRow(conversation)),
    listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
    listFiles: vi.fn().mockResolvedValue([]),
    listConversationFiles: vi.fn().mockResolvedValue([]),
  }
  const mockCases = {
    listReportCases: vi.fn().mockResolvedValue({ links: [] }),
    linkReportCase: vi.fn().mockResolvedValue({ id: 'link-1' }),
    unlinkReportCase: vi.fn().mockResolvedValue(undefined),
  }
  const mockSettings = {
    getReportCategories: vi.fn().mockResolvedValue({ categories: [] }),
    getReportTypes: vi.fn().mockResolvedValue({ reportTypes: [] }),
    getCmsReportTypes: vi.fn(async (scope?: string) => ({
      reportTypes: reportTypesByHub === undefined
        ? []
        : Object.entries(reportTypesByHub)
          .filter(([owner]) => scope === undefined || owner === scope)
          .flatMap(([, types]) => types),
    })),
  }

  const app = new Hono<AppEnv>()
  // Same mapping as the app's global handler: a ServiceError carries its own status.
  app.onError((err, c) => (
    err instanceof ServiceError
      ? c.json({ error: err.message }, err.status as 400 | 403 | 404 | 422)
      : c.json({ error: 'Internal server error' }, 500)
  ))
  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('hubId', hubId)
    // No ADMIN_DECRYPTION_PUBKEY: the admin recipients come from the identity mock below.
    Object.defineProperty(c, 'env', { value: {}, configurable: true })
    c.set('requestId', 'req-test')
    c.set('services', {
      audit: mockAudit,
      conversations: mockConversations,
      cases: mockCases,
      ...settingsDomainMock(mockSettings),
      // HEX64 — the admin key `testEnvelope` is addressed to (#2113).
      identity: {
        listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([HEX64]),
        // The caller's registered device keys — an envelope may be addressed to one.
        getHpkeRecipients: vi.fn().mockResolvedValue(deviceKeys),
      },
    } as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/', reportsRouter)

  return { app, mockConversations, mockCases, mockSettings, mockAudit }
}

// ---------------------------------------------------------------------------
// GET / — list reports
// ---------------------------------------------------------------------------

describe('GET /reports', () => {
  it('admin sees all reports (no authorPubkey filter)', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:read-all'] })
    await app.request('/?page=1&limit=10')
    expect(mockConversations.list).toHaveBeenCalledWith(
      expect.objectContaining({ authorPubkey: undefined }),
    )
  })

  it('reporter with no special permissions only sees own reports', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:create'],
      pubkey: 'reporter-pub',
    })
    await app.request('/?page=1&limit=10')
    expect(mockConversations.list).toHaveBeenCalledWith(
      expect.objectContaining({ authorPubkey: 'reporter-pub' }),
    )
  })

  it('caps limit at 100', async () => {
    const { app, mockConversations } = makeApp()
    await app.request('/?page=1&limit=150') // schema max is 200, route caps at 100
    expect(mockConversations.list).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100 }),
    )
  })

  it('rejects conversionEnabled filter for non-admin', async () => {
    const { app } = makeApp({ permissions: ['reports:create'] })
    const res = await app.request('/?page=1&limit=10&conversionEnabled=true')
    expect(res.status).toBe(403)
  })

  it('allows conversionEnabled filter for admin', async () => {
    const { app } = makeApp({ permissions: ['reports:read-all'] })
    const res = await app.request('/?page=1&limit=10&conversionEnabled=true')
    expect(res.status).toBe(200)
  })

  it('filters by conversionStatus in-memory', async () => {
    const convs: ConvLike[] = [
      { id: 'r1', contactIdentifierHash: 'p1', metadata: { type: 'report', conversionStatus: 'pending' } },
      { id: 'r2', contactIdentifierHash: 'p2', metadata: { type: 'report', conversionStatus: 'completed' } },
    ]
    const { app, mockConversations } = makeApp({ permissions: ['reports:read-all'], conversations: convs })
    mockConversations.list.mockResolvedValueOnce({ conversations: convs.map(asRow), total: 2 })
    const res = await app.request('/?page=1&limit=10&conversionStatus=pending')
    expect(res.status).toBe(200)
    const body = await res.json() as { conversations: ConvLike[] }
    expect(body.conversations).toHaveLength(1)
    expect(body.conversations[0].id).toBe('r1')
  })
})

// ---------------------------------------------------------------------------
// GET / — conversionEnabled triage queue is scoped to the active hub (#1591)
// ---------------------------------------------------------------------------

describe('GET /reports?conversionEnabled — hub scoping', () => {
  // Hub A archived its report type; hub B's equivalent is still live. Both are
  // flagged for case conversion, so only the hub the request acts on decides
  // which report ids the triage queue treats as conversion-enabled.
  const reportTypesByHub = {
    'hub-a': [{ id: 'rt-archived-in-a', allowCaseConversion: true, isArchived: true }],
    'hub-b': [{ id: 'rt-live-in-b', allowCaseConversion: true, isArchived: false }],
  }

  /** Reports in whichever hub is under test, one per hub's report type. */
  const convs: ConvLike[] = [
    { id: 'r-typed-a', contactIdentifierHash: 'p1', metadata: { type: 'report', reportTypeId: 'rt-archived-in-a' } },
    { id: 'r-typed-b', contactIdentifierHash: 'p2', metadata: { type: 'report', reportTypeId: 'rt-live-in-b' } },
  ]

  async function triageQueue(hubId: string) {
    const { app, mockConversations, mockSettings } = makeApp({
      permissions: ['reports:read-all'],
      hubId,
      conversations: convs,
      reportTypesByHub,
    })
    mockConversations.list.mockResolvedValueOnce({ conversations: convs.map(asRow), total: convs.length })
    const res = await app.request('/?page=1&limit=10&conversionEnabled=true')
    const body = await res.json() as { conversations: ConvLike[]; total: number }
    return { res, body, mockSettings }
  }

  it('resolves report types for the hub the request acts on', async () => {
    const { mockSettings } = await triageQueue('hub-b')
    expect(mockSettings.getCmsReportTypes).toHaveBeenCalledWith('hub-b')
  })

  it("another hub's report type does not make a report conversion-enabled here", async () => {
    const { res, body } = await triageQueue('hub-b')
    expect(res.status).toBe(200)
    expect(body.conversations.map(c => c.id)).toEqual(['r-typed-b'])
    expect(body.total).toBe(1)
  })

  it("a report type archived in one hub does not gate another hub's queue", async () => {
    const { res, body } = await triageQueue('hub-a')
    expect(res.status).toBe(200)
    expect(body.conversations.map(c => c.id)).toEqual(['r-typed-a'])
    expect(body.total).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// GET /:id — isReport guard and access control
// ---------------------------------------------------------------------------

describe('GET /reports/:id', () => {
  it('returns 404 when conversation is not a report', async () => {
    const { app, mockConversations } = makeApp()
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'conv-1',
      contactIdentifierHash: 'someone',
      metadata: { type: 'conversation' },
    }))
    const res = await app.request('/conv-1')
    expect(res.status).toBe(404)
  })

  it('returns 403 for user with no access to the report', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:create'],
      pubkey: 'stranger-pub',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter-pub',
      assignedTo: 'vol-pub',
      metadata: { type: 'report' },
    }))
    const res = await app.request('/report-1')
    expect(res.status).toBe(403)
  })

  it('allows reporter to access own report', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:create'],
      pubkey: 'reporter-pub',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter-pub',
      metadata: { type: 'report' },
    }))
    const res = await app.request('/report-1')
    expect(res.status).toBe(200)
  })

  it('allows admin (reports:read-all) to access any report', async () => {
    const { app } = makeApp({
      permissions: ['reports:read-all'],
      pubkey: 'admin-pub',
    })
    const res = await app.request('/report-1')
    expect(res.status).toBe(200)
  })

  it('allows assigned volunteer (reports:read-assigned) to access report', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:read-assigned'],
      pubkey: 'vol-pub',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter',
      assignedTo: 'vol-pub',
      metadata: { type: 'report' },
    }))
    const res = await app.request('/report-1')
    expect(res.status).toBe(200)
  })

  it('handles double-serialized JSONB metadata gracefully', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:read-all'] })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter',
      metadata: JSON.stringify({ type: 'report' }),
    }))
    const res = await app.request('/report-1')
    expect(res.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// POST /:id/messages — send message permissions
// ---------------------------------------------------------------------------

describe('POST /reports/:id/messages', () => {
  const msgBody = {
    encryptedContent: 'msg-content',
    readerEnvelopes: [testEnvelope],
  }

  it('allows users with reports:send-message to reply', async () => {
    const { app } = makeApp({ permissions: ['reports:send-message'] })
    const res = await app.request('/report-1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    })
    expect(res.status).toBe(200)
  })

  it('allows reporter to reply to own report (reports:send-message-own)', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:send-message-own'],
      pubkey: 'reporter-pub',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter-pub',
      metadata: { type: 'report' },
    }))
    const res = await app.request('/report-1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    })
    expect(res.status).toBe(200)
  })

  it('blocks reporter from replying to other reports (reports:send-message-own)', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:send-message-own'],
      pubkey: 'reporter-pub',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-2',
      contactIdentifierHash: 'someone-else',
      assignedTo: 'vol',
      metadata: { type: 'report' },
    }))
    const res = await app.request('/report-2/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    })
    expect(res.status).toBe(403)
  })

  it('allows assigned volunteer to reply even without reports:send-message', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:create'],
      pubkey: 'assigned-vol',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter',
      assignedTo: 'assigned-vol',
      metadata: { type: 'report' },
    }))
    const res = await app.request('/report-1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    })
    expect(res.status).toBe(200)
  })

  it('sets direction "inbound" for reporter, "outbound" for volunteer', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:send-message'],
      pubkey: 'vol-pub',
    })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'report-1',
      contactIdentifierHash: 'reporter-pub', // NOT the same as pubkey
      metadata: { type: 'report' },
    }))
    await app.request('/report-1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    })
    expect(mockConversations.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'outbound' }),
    )
  })

  it('returns 404 for non-report conversation', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:send-message'] })
    mockConversations.getById.mockResolvedValueOnce(asRow({
      id: 'conv-1',
      contactIdentifierHash: 'p',
      metadata: { type: 'conversation' },
    }))
    const res = await app.request('/conv-1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    })
    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// GET /types — report types visibility
// ---------------------------------------------------------------------------

describe('GET /reports/types', () => {
  it('filters out archived types for non-admin', async () => {
    const { app, mockSettings } = makeApp({ permissions: ['reports:create'] })
    mockSettings.getReportTypes.mockResolvedValueOnce({
      reportTypes: [
        { id: 'rt-1', name: 'Active', isArchived: false },
        { id: 'rt-2', name: 'Archived', isArchived: true },
      ],
    })
    const res = await app.request('/types')
    expect(res.status).toBe(200)
    const body = await res.json() as { reportTypes: Array<{ id: string }> }
    expect(body.reportTypes).toHaveLength(1)
    expect(body.reportTypes[0].id).toBe('rt-1')
  })

  it('admin sees all types including archived', async () => {
    const { app, mockSettings } = makeApp({ permissions: ['settings:manage-fields'] })
    mockSettings.getReportTypes.mockResolvedValueOnce({
      reportTypes: [
        { id: 'rt-1', name: 'Active', isArchived: false },
        { id: 'rt-2', name: 'Archived', isArchived: true },
      ],
    })
    const res = await app.request('/types')
    expect(res.status).toBe(200)
    const body = await res.json() as { reportTypes: Array<{ id: string }> }
    expect(body.reportTypes).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// POST / — create report
// ---------------------------------------------------------------------------

describe('POST /reports', () => {
  it('rejects without reports:create', async () => {
    const { app } = makeApp({ permissions: [] })
    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', encryptedContent: 'enc', readerEnvelopes: [testEnvelope] }),
    })
    expect(res.status).toBe(403)
  })

  it('refuses (422) a report no admin can open and creates no conversation', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:create'] })
    // A non-empty set that no admin holds a key for: shape-valid, so only the
    // server's admin check stands between it and storage. (An EMPTY set never
    // gets that far — the schema's own min(1) answers 400.)
    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', encryptedContent: 'enc', readerEnvelopes: [{ ...testEnvelope, pubkey: 'c'.repeat(64) }] }),
    })
    expect(res.status).toBe(422)
    expect(mockConversations.create).not.toHaveBeenCalled()
    expect(mockConversations.addMessage).not.toHaveBeenCalled()
  })

  it('sets contactIdentifierHash to reporter pubkey', async () => {
    const { app, mockConversations } = makeApp({
      permissions: ['reports:create'],
      pubkey: 'reporter-pub',
    })
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', encryptedContent: 'enc', readerEnvelopes: [testEnvelope] }),
    })
    expect(mockConversations.create).toHaveBeenCalledWith(
      expect.objectContaining({ contactIdentifierHash: 'reporter-pub' }),
    )
  })

  it('writes conversionStatus: pending into metadata at creation', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:create'] })
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'My Report', encryptedContent: 'enc', readerEnvelopes: [testEnvelope] }),
    })
    expect(mockConversations.create).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ conversionStatus: 'pending' }) }),
    )
  })

  it('includes type:report in metadata', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:create'] })
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'My Report', encryptedContent: 'enc', readerEnvelopes: [testEnvelope] }),
    })
    expect(mockConversations.create).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ type: 'report' }) }),
    )
  })
})

// ---------------------------------------------------------------------------
// PATCH /:id — update report
// ---------------------------------------------------------------------------

describe('PATCH /reports/:id', () => {
  it('rejects without reports:update', async () => {
    const { app } = makeApp({ permissions: ['reports:read-all'] })
    const res = await app.request('/report-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    })
    expect(res.status).toBe(403)
  })

  it('updates status via conversation service', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:update'] })
    await app.request('/report-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    })
    expect(mockConversations.update).toHaveBeenCalledWith(
      'report-1',
      expect.objectContaining({ status: 'closed' }),
    )
  })

  it('maps conversionStatus into metadata patch', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:update'] })
    await app.request('/report-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversionStatus: 'completed' }),
    })
    expect(mockConversations.update).toHaveBeenCalledWith(
      'report-1',
      expect.objectContaining({ metadata: expect.objectContaining({ conversionStatus: 'completed' }) }),
    )
  })
})

// ---------------------------------------------------------------------------
// GET /reports/:id/files — a recipient sees their own envelopes (#3004)
// ---------------------------------------------------------------------------

describe('GET /reports/:id/files', () => {
  const ME = 'a1'.repeat(32)
  const MY_DEVICE = 'd1'.repeat(32)
  const OTHER = 'b2'.repeat(32)
  const envelope = (pubkey: string) => ({ pubkey, enc: HPKE_ENC, ct: WRAPPED_CT })
  const metadata = (pubkey: string) => ({ pubkey, encryptedContent: 'aa', enc: HPKE_ENC, ct: WRAPPED_CT })
  const fileRow = {
    id: 'f1', hubId: 'hub-1', ownerKind: 'conversation', conversationId: 'report-1', caseRecordId: null,
    messageId: null, uploadedBy: OTHER, totalSize: 4, totalChunks: 1, completedChunks: 1, receivedChunks: [0],
    status: 'complete', createdAt: new Date('2026-11-01T12:00:00.000Z'), completedAt: new Date('2026-11-01T12:00:00.000Z'),
    recipientEnvelopes: [envelope(HEX64), envelope(MY_DEVICE), envelope(OTHER)],
    encryptedMetadata: [metadata(HEX64), metadata(MY_DEVICE), metadata(OTHER)],
  }
  const fetchFiles = async (opts: Parameters<typeof makeApp>[0]) => {
    const { app, mockConversations } = makeApp({ pubkey: ME, deviceKeys: [MY_DEVICE], ...opts })
    mockConversations.listConversationFiles.mockResolvedValue([fileRow])
    const res = await app.request('/report-1/files')
    expect(res.status).toBe(200)
    return (await res.json()) as { files: Array<{ recipientEnvelopes: Array<{ pubkey: string }>; encryptedMetadata: Array<{ pubkey: string }> }> }
  }

  it("returns only the caller's own envelopes and metadata, not the other recipients'", async () => {
    const { files } = await fetchFiles({ permissions: ['reports:read-all'] })
    expect(files[0].recipientEnvelopes.map((e) => e.pubkey)).toEqual([MY_DEVICE])
    expect(files[0].encryptedMetadata.map((m) => m.pubkey)).toEqual([MY_DEVICE])
  })

  it('returns every recipient only to a caller holding files:download-all', async () => {
    const { files } = await fetchFiles({ permissions: ['reports:read-all', 'files:download-all'] })
    expect(files[0].recipientEnvelopes).toHaveLength(3)
    expect(files[0].encryptedMetadata).toHaveLength(3)
  })

  it('does not expose the server-side received-chunk set', async () => {
    const { files } = await fetchFiles({ permissions: ['reports:read-all', 'files:download-all'] })
    expect(files[0]).not.toHaveProperty('receivedChunks')
  })
})

describe('POST /reports/:id/messages — attachmentIds (#3004)', () => {
  const post = (app: ReturnType<typeof makeApp>['app'], attachmentIds: unknown) =>
    app.request('/report-1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encryptedContent: 'm', readerEnvelopes: [testEnvelope], attachmentIds }),
    })

  it('refuses ids that are not file ids, without storing a message', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:send-message'] })
    expect((await post(app, ['../../etc/passwd'])).status).toBe(400)
    expect((await post(app, [''])).status).toBe(400)
    expect(mockConversations.addMessage).not.toHaveBeenCalled()
  })

  it('refuses an unbounded list of attachments', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:send-message'] })
    const ids = Array.from({ length: 33 }, () => crypto.randomUUID())
    expect((await post(app, ids)).status).toBe(400)
    expect(mockConversations.addMessage).not.toHaveBeenCalled()
  })

  it('hands well-formed ids to the service, which checks the files themselves', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:send-message'] })
    const id = crypto.randomUUID()
    expect((await post(app, [id])).status).toBe(200)
    expect(mockConversations.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'report-1', hasAttachments: true, attachmentIds: [id] }),
    )
  })

  it('surfaces the service refusing an attachment as 400', async () => {
    const { app, mockConversations } = makeApp({ permissions: ['reports:send-message'] })
    mockConversations.addMessage.mockRejectedValueOnce(new ServiceError(400, 'Every attachment must be a completed file of this conversation'))
    expect((await post(app, [crypto.randomUUID()])).status).toBe(400)
  })
})
