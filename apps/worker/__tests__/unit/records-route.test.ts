/**
 * Unit tests for routes/records.ts
 *
 * Tests: getAccessLevel helper, IDOR prevention on get/:id and the path-hub binding of by-number/:number,
 * PATCH update ownership, permission gates, interaction access control.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../../types'
import recordsRouter from '../../routes/records'
import { settingsDomainMock } from '../helpers/settings-domain-mock'
import { serviceErrorHandler } from '../helpers/service-error-handler'

// ---------------------------------------------------------------------------
// Schema-valid test data helpers
// ---------------------------------------------------------------------------

const HEX64 = 'a'.repeat(64)
const HPKE_ENC = 'b'.repeat(64)
const WRAPPED_CT = 'c'.repeat(96) // a 48-byte key wrap, lowercase hex (spec D2)
const TEST_ENVELOPE = { pubkey: HEX64, enc: HPKE_ENC, ct: WRAPPED_CT }
const VALID_UUID = '00000000-0000-4000-8000-000000000001'
// The hub's one admin recipient is TEST_ENVELOPE's key; NON_ADMIN_ENVELOPE names no admin (#2174).
const NON_ADMIN_ENVELOPE = { pubkey: 'e'.repeat(64), enc: HPKE_ENC, ct: WRAPPED_CT }

/** Minimal valid body for createRecordBodySchema */
const validCreateBody = {
  entityTypeId: VALID_UUID,
  encryptedSummary: 'enc-summary-data',
  summaryEnvelopes: [TEST_ENVELOPE],
}

// ---------------------------------------------------------------------------
// Test app factory
// ---------------------------------------------------------------------------

type RecordLike = {
  id: string
  createdBy: string
  assignedTo: string[]
  entityTypeId?: string
  caseNumber?: string
  hubId?: string
}

function makeApp(opts: {
  permissions?: string[]
  pubkey?: string
  record?: RecordLike
  hubId?: string
  users?: Array<{ pubkey: string; active: boolean; roles: string[]; hubRoles: { hubId: string; roleIds: string[] }[] }>
  roles?: Array<{ id: string; slug: string; permissions: string[] }>
  /** user pubkey -> that user's registered device X25519 encryption keys */
  deviceKeys?: Record<string, string[]>
} = {}) {
  const {
    permissions = ['cases:read-all', 'cases:create', 'cases:update', 'cases:delete', 'cases:assign', 'cases:link'],
    pubkey = 'admin-pubkey',
    record = { id: 'rec-1', createdBy: 'owner-pub', assignedTo: ['assignee-pub'], entityTypeId: 'et-1' },
    hubId = 'hub-1',
  } = opts
  // Records live in the app's hub unless a test says otherwise
  const hubRecord = { hubId, ...opts.record ?? record }

  const mockAudit = { log: vi.fn().mockResolvedValue(undefined) }
  const mockCases = {
    list: vi.fn().mockResolvedValue({ records: [], total: 0 }),
    get: vi.fn().mockResolvedValue(hubRecord),
    getByNumber: vi.fn().mockResolvedValue(hubRecord),
    create: vi.fn().mockResolvedValue(record),
    update: vi.fn().mockResolvedValue(record),
    delete: vi.fn().mockResolvedValue(undefined),
    assign: vi.fn().mockResolvedValue(record),
    unassign: vi.fn().mockResolvedValue(record),
    // A real case_contacts row: the route serialises it through toRecordContact.
    linkContact: vi.fn().mockResolvedValue({
      caseId: 'rec-1',
      contactId: '550e8400-e29b-41d4-a716-446655440000',
      role: 'caller',
      addedAt: new Date('2026-01-01T00:00:00.000Z'),
      addedBy: 'a'.repeat(64),
    }),
    unlinkContact: vi.fn().mockResolvedValue(undefined),
    listContacts: vi.fn().mockResolvedValue([]),
    listByContact: vi.fn().mockResolvedValue({ records: [] }),
    getBySource: vi.fn().mockResolvedValue({ linked: false }),
    listInteractions: vi.fn().mockResolvedValue({ interactions: [], total: 0 }),
    createInteraction: vi.fn().mockResolvedValue({ id: 'int-1' }),
    deleteInteraction: vi.fn().mockResolvedValue(undefined),
    linkReportCase: vi.fn().mockResolvedValue({ id: 'link-1' }),
    unlinkReportCase: vi.fn().mockResolvedValue(undefined),
    listCaseReports: vi.fn().mockResolvedValue({ links: [] }),
    listReportCases: vi.fn().mockResolvedValue({ links: [] }),
    countByAssignment: vi.fn().mockResolvedValue({ count: 0 }),
  }
  const mockSettings = {
    getEntityTypeById: vi.fn().mockResolvedValue({ id: 'et-1', numberingEnabled: false }),
    generateCaseNumber: vi.fn().mockResolvedValue({ number: 'CASE-001' }),
    getRoles: vi.fn().mockResolvedValue({ roles: opts.roles ?? [] }),
  }
  const mockIdentity = {
    listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([HEX64]),
    listUserFacts: vi.fn().mockResolvedValue({ users: opts.users ?? [] }),
    // Mirrors IdentityService.resolveDeviceEncryptionPubkeys: users with no
    // registered device key are ABSENT from the map, never mapped to [].
    resolveDeviceEncryptionPubkeys: vi.fn(async (pubkeys: string[]) => {
      const table = opts.deviceKeys ?? {}
      const map = new Map<string, string[]>()
      for (const pubkey of pubkeys) {
        const keys = table[pubkey]
        if (keys?.length) map.set(pubkey, keys)
      }
      return map
    }),
  }
  const mockShifts = {
    getCurrentVolunteers: vi.fn().mockResolvedValue([]),
  }

  const app = new Hono<AppEnv>()
  app.onError(serviceErrorHandler)
  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('hubId', hubId)
    // No ADMIN_DECRYPTION_PUBKEY: the admin recipients come from the identity mock.
    Object.defineProperty(c, 'env', { value: {}, configurable: true })
    c.set('requestId', 'req-test')
    c.set('services', {
      audit: mockAudit,
      cases: mockCases,
      ...settingsDomainMock(mockSettings),
      identity: mockIdentity,
      shifts: mockShifts,
    } as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/', recordsRouter)

  return { app, mockCases, mockSettings, mockIdentity, mockAudit }
}

// ---------------------------------------------------------------------------
// getAccessLevel — permission hierarchy
// ---------------------------------------------------------------------------

describe('getAccessLevel (via route behaviour)', () => {
  it('allows listing with cases:read-all', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all'] })
    const res = await app.request('/?page=1&limit=10')
    expect(res.status).toBe(200)
  })

  it('allows listing with cases:read-assigned', async () => {
    const { app } = makeApp({ permissions: ['cases:read-assigned'] })
    const res = await app.request('/?page=1&limit=10')
    expect(res.status).toBe(200)
  })

  it('allows listing with cases:read-own', async () => {
    const { app } = makeApp({ permissions: ['cases:read-own'] })
    const res = await app.request('/?page=1&limit=10')
    expect(res.status).toBe(200)
  })

  it('rejects listing with no cases:read-* permission', async () => {
    const { app } = makeApp({ permissions: ['notes:create'] })
    const res = await app.request('/?page=1&limit=10')
    expect(res.status).toBe(403)
  })

  it('scopes list by pubkey when not read-all', async () => {
    const { app, mockCases } = makeApp({ permissions: ['cases:read-own'], pubkey: 'my-pub' })
    await app.request('/?page=1&limit=10')
    expect(mockCases.list).toHaveBeenCalledWith(
      expect.objectContaining({ assignedTo: 'my-pub' }),
    )
  })

  it('does not scope list when user has cases:read-all', async () => {
    const { app, mockCases } = makeApp({ permissions: ['cases:read-all'], pubkey: 'admin-pub' })
    await app.request('/?page=1&limit=10')
    expect(mockCases.list).toHaveBeenCalledWith(
      expect.not.objectContaining({ assignedTo: 'admin-pub' }),
    )
  })
})

// ---------------------------------------------------------------------------
// GET /:id — IDOR prevention
// ---------------------------------------------------------------------------

describe('GET /records/:id — IDOR prevention', () => {
  it('allows admin (cases:read-all) to access any record', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-all'],
      pubkey: 'someone-else',
      record: { id: 'rec-1', createdBy: 'owner', assignedTo: [] },
    })
    const res = await app.request('/rec-1')
    expect(res.status).toBe(200)
  })

  it('allows the record creator (cases:read-own) to see their record', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own'],
      pubkey: 'creator-pub',
      record: { id: 'rec-1', createdBy: 'creator-pub', assignedTo: [] },
    })
    const res = await app.request('/rec-1')
    expect(res.status).toBe(200)
  })

  it('allows an assignee (cases:read-assigned) to see the record', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-assigned'],
      pubkey: 'assignee-pub',
      record: { id: 'rec-1', createdBy: 'someone-else', assignedTo: ['assignee-pub'] },
    })
    const res = await app.request('/rec-1')
    expect(res.status).toBe(200)
  })

  it('blocks non-assigned, non-creator user (IDOR protection)', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own'],
      pubkey: 'attacker-pub',
      record: { id: 'rec-1', createdBy: 'victim-pub', assignedTo: ['volunteer-pub'] },
    })
    const res = await app.request('/rec-1')
    expect(res.status).toBe(403)
  })

  it('blocks user with cases:read-assigned who is not assigned', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-assigned'],
      pubkey: 'other-vol-pub',
      record: { id: 'rec-1', createdBy: 'someone', assignedTo: ['assigned-vol-pub'] },
    })
    const res = await app.request('/rec-1')
    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// GET /by-number/:number — IDOR prevention
// ---------------------------------------------------------------------------

describe('GET /records/by-number/:number — IDOR prevention', () => {
  it('allows admin to look up any case number', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-all'],
      pubkey: 'admin',
      record: { id: 'rec-1', createdBy: 'someone', assignedTo: [] },
    })
    const res = await app.request('/by-number/CASE-001')
    expect(res.status).toBe(200)
  })

  it('blocks non-admin from accessing a case they are not assigned to (IDOR)', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own'],
      pubkey: 'attacker',
      record: { id: 'rec-1', createdBy: 'victim', assignedTo: ['someone-else'] },
    })
    const res = await app.request('/by-number/CASE-001')
    expect(res.status).toBe(403)
  })

  it('allows creator to look up by case number', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own'],
      pubkey: 'creator-pub',
      record: { id: 'rec-1', createdBy: 'creator-pub', assignedTo: [] },
    })
    const res = await app.request('/by-number/CASE-001')
    expect(res.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// PATCH /:id — update ownership
// ---------------------------------------------------------------------------

describe('PATCH /records/:id — update ownership', () => {
  it('rejects without any update permission', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all'] })
    const res = await app.request('/rec-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closedAt: '2026-01-02T00:00:00.000Z' }),
    })
    expect(res.status).toBe(403)
  })

  it('allows update with cases:update (all records)', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all', 'cases:update'] })
    const res = await app.request('/rec-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closedAt: '2026-01-02T00:00:00.000Z' }),
    })
    expect(res.status).toBe(200)
  })

  it('allows update with cases:update-own when user is creator', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own', 'cases:update-own'],
      pubkey: 'creator-pub',
      record: { id: 'rec-1', createdBy: 'creator-pub', assignedTo: [] },
    })
    const res = await app.request('/rec-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closedAt: '2026-01-02T00:00:00.000Z' }),
    })
    expect(res.status).toBe(200)
  })

  it('blocks update with cases:update-own when user is not creator or assignee', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own', 'cases:update-own'],
      pubkey: 'stranger-pub',
      record: { id: 'rec-1', createdBy: 'owner-pub', assignedTo: ['vol-pub'] },
    })
    const res = await app.request('/rec-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closedAt: '2026-01-02T00:00:00.000Z' }),
    })
    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// POST / — create record
// ---------------------------------------------------------------------------

describe('POST /records', () => {
  it('rejects without cases:create', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all'] })
    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entityTypeId: 'et-1', title: 'Test' }),
    })
    expect(res.status).toBe(403)
  })

  it('creates record with hubId from context', async () => {
    const { app, mockCases } = makeApp({ permissions: ['cases:read-all', 'cases:create'], hubId: 'hub-abc' })
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validCreateBody),
    })
    expect(mockCases.create).toHaveBeenCalledWith(
      expect.objectContaining({ hubId: 'hub-abc' }),
    )
  })

  it('audits record creation', async () => {
    const { app, mockAudit } = makeApp({ permissions: ['cases:read-all', 'cases:create'] })
    await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validCreateBody),
    })
    expect(mockAudit.log.mock.calls.some((call: unknown[]) => call[0] === 'recordCreated')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// DELETE /:id
// ---------------------------------------------------------------------------

describe('DELETE /records/:id', () => {
  it('rejects without cases:delete', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all'] })
    const res = await app.request('/rec-1', { method: 'DELETE' })
    expect(res.status).toBe(403)
  })

  it('deletes record and returns ok', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all', 'cases:delete'] })
    const res = await app.request('/rec-1', { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean }
    expect(body.ok).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Unlink endpoints
// ---------------------------------------------------------------------------

describe('unlink endpoints honor cases:unlink as well as cases:link', () => {
  it('DELETE /records/:id/contacts/:contactId rejects with neither link nor unlink', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all'] })
    const res = await app.request('/rec-1/contacts/con-1', { method: 'DELETE' })
    expect(res.status).toBe(403)
  })

  it('DELETE /records/:id/contacts/:contactId allows cases:unlink without cases:link', async () => {
    const { app, mockCases } = makeApp({ permissions: ['cases:read-all', 'cases:unlink'] })
    const res = await app.request('/rec-1/contacts/con-1', { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(mockCases.unlinkContact).toHaveBeenCalledWith('rec-1', 'con-1')
  })

  it('DELETE /records/:id/reports/:reportId allows cases:unlink without cases:link', async () => {
    const { app, mockCases } = makeApp({ permissions: ['cases:read-all', 'cases:unlink'] })
    const res = await app.request('/rec-1/reports/rep-1', { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(mockCases.unlinkReportCase).toHaveBeenCalledWith('rec-1', 'rep-1')
  })
})

// ---------------------------------------------------------------------------
// POST /:id/interactions — access control
// ---------------------------------------------------------------------------

describe('POST /records/:id/interactions', () => {
  it('rejects without update permission', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all'] })
    const res = await app.request('/rec-1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactionType: 'note', sourceId: 'n1', interactionTypeHash: 'h1' }),
    })
    expect(res.status).toBe(403)
  })

  it('allows interaction creation with cases:update', async () => {
    const { app } = makeApp({ permissions: ['cases:read-all', 'cases:update'] })
    const res = await app.request('/rec-1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactionType: 'note', sourceId: 'n1', interactionTypeHash: 'h1' }),
    })
    expect(res.status).toBe(201)
  })

  it('blocks cases:update-own for non-creator non-assignee', async () => {
    const { app } = makeApp({
      permissions: ['cases:read-own', 'cases:update-own'],
      pubkey: 'stranger',
      record: { id: 'rec-1', createdBy: 'owner', assignedTo: ['vol'] },
    })
    const res = await app.request('/rec-1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactionType: 'note', sourceId: 'n1', interactionTypeHash: 'h1' }),
    })
    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// The never-orphaned guard on every sealed tier (#2174)
// ---------------------------------------------------------------------------

describe('POST /records — every sealed tier names an admin reader (#2174)', () => {
  const post = (app: ReturnType<typeof makeApp>['app'], body: Record<string, unknown>) =>
    app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('accepts a summary, fields and PII tier each sealed to an admin among other readers', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, {
      ...validCreateBody,
      summaryEnvelopes: [NON_ADMIN_ENVELOPE, TEST_ENVELOPE],
      encryptedFields: 'enc-fields',
      fieldEnvelopes: [TEST_ENVELOPE],
      encryptedPII: 'enc-pii',
      piiEnvelopes: [TEST_ENVELOPE],
    })
    expect(res.status).toBe(201)
    expect(mockCases.create).toHaveBeenCalledOnce()
  })

  it('REFUSES (422) a summary no admin can open, and neither numbers nor stores the case', async () => {
    const { app, mockCases, mockSettings } = makeApp()
    mockSettings.getEntityTypeById.mockResolvedValue({ id: 'et-1', numberingEnabled: true, numberPrefix: 'C' })
    const res = await post(app, { ...validCreateBody, summaryEnvelopes: [NON_ADMIN_ENVELOPE] })
    expect(res.status).toBe(422)
    expect(mockCases.create).not.toHaveBeenCalled()
    expect(mockSettings.generateCaseNumber).not.toHaveBeenCalled()
  })

  it('REFUSES (422) a readable summary beside a fields tier no admin can open', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, {
      ...validCreateBody,
      encryptedFields: 'enc-fields',
      fieldEnvelopes: [NON_ADMIN_ENVELOPE],
    })
    expect(res.status).toBe(422)
    expect(mockCases.create).not.toHaveBeenCalled()
  })

  it('REFUSES (422) a PII tier sent without any envelope', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, { ...validCreateBody, encryptedPII: 'enc-pii' })
    expect(res.status).toBe(422)
    expect(mockCases.create).not.toHaveBeenCalled()
  })

  it('REFUSES (503) when the hub has no admin recipient at all', async () => {
    const { app, mockCases, mockIdentity } = makeApp()
    mockIdentity.listAdminEnvelopeRecipients.mockResolvedValueOnce([])
    const res = await post(app, validCreateBody)
    expect(res.status).toBe(503)
    expect(mockCases.create).not.toHaveBeenCalled()
  })
})

describe('PATCH /records/:id — every sealed tier it touches names an admin reader (#2174)', () => {
  const patch = (app: ReturnType<typeof makeApp>['app'], body: Record<string, unknown>) =>
    app.request('/rec-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('accepts a re-sealed fields tier that names an admin', async () => {
    const { app, mockCases } = makeApp()
    const res = await patch(app, { encryptedFields: 'new', fieldEnvelopes: [TEST_ENVELOPE] })
    expect(res.status).toBe(200)
    expect(mockCases.update).toHaveBeenCalledOnce()
  })

  it('REFUSES (422) a re-sealed fields tier no admin can open', async () => {
    const { app, mockCases } = makeApp()
    const res = await patch(app, { encryptedFields: 'new', fieldEnvelopes: [NON_ADMIN_ENVELOPE] })
    expect(res.status).toBe(422)
    expect(mockCases.update).not.toHaveBeenCalled()
  })

  it('REFUSES (422) new ciphertext sent without envelopes — the stored set wraps the old key', async () => {
    const { app, mockCases } = makeApp()
    const res = await patch(app, { encryptedSummary: 'new' })
    expect(res.status).toBe(422)
    expect(mockCases.update).not.toHaveBeenCalled()
  })

  it('REFUSES (422) a bare envelope swap that drops the admin', async () => {
    const { app, mockCases } = makeApp()
    const res = await patch(app, { piiEnvelopes: [NON_ADMIN_ENVELOPE] })
    expect(res.status).toBe(422)
    expect(mockCases.update).not.toHaveBeenCalled()
  })

  it('REFUSES (422) a status-change comment no admin can open', async () => {
    const { app, mockCases } = makeApp()
    const res = await patch(app, {
      statusChangeContent: 'why',
      statusChangeEnvelopes: [NON_ADMIN_ENVELOPE],
    })
    expect(res.status).toBe(422)
    expect(mockCases.update).not.toHaveBeenCalled()
  })

  it('does not consult the readers for an update that seals nothing', async () => {
    const { app, mockCases, mockIdentity } = makeApp()
    const res = await patch(app, { closedAt: '2026-01-02T00:00:00.000Z' })
    expect(res.status).toBe(200)
    expect(mockCases.update).toHaveBeenCalledOnce()
    expect(mockIdentity.listAdminEnvelopeRecipients).not.toHaveBeenCalled()
  })
})

describe('POST /records/:id/interactions — an inline comment names an admin reader (#2174)', () => {
  const post = (app: ReturnType<typeof makeApp>['app'], body: Record<string, unknown>) =>
    app.request('/rec-1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const comment = { interactionType: 'comment', interactionTypeHash: 'h1', encryptedContent: 'enc-comment' }

  it('accepts a comment sealed to an admin', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, { ...comment, contentEnvelopes: [NON_ADMIN_ENVELOPE, TEST_ENVELOPE] })
    expect(res.status).toBe(201)
    expect(mockCases.createInteraction).toHaveBeenCalledOnce()
  })

  it('REFUSES (422) a comment no admin can open', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, { ...comment, contentEnvelopes: [NON_ADMIN_ENVELOPE] })
    expect(res.status).toBe(422)
    expect(mockCases.createInteraction).not.toHaveBeenCalled()
  })

  it('REFUSES (422) a comment sent without envelopes', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, comment)
    expect(res.status).toBe(422)
    expect(mockCases.createInteraction).not.toHaveBeenCalled()
  })

  it('accepts a linked interaction, which carries no sealed content of its own', async () => {
    const { app, mockCases } = makeApp()
    const res = await post(app, { interactionType: 'note', sourceId: 'n1', interactionTypeHash: 'h1' })
    expect(res.status).toBe(201)
    expect(mockCases.createInteraction).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// GET /records/by-contact/:contactId — IDOR hub isolation
// ---------------------------------------------------------------------------

describe('GET /records/by-contact/:contactId — IDOR hub isolation', () => {
  it('passes hubId to listByContact so results are scoped to caller hub', async () => {
    const { app, mockCases } = makeApp({ hubId: 'hub-A' })
    mockCases.listByContact.mockResolvedValue({ records: [{ id: 'rec-1', hubId: 'hub-A' }], total: 1 })

    const res = await app.request('/by-contact/contact-1')
    expect(res.status).toBe(200)

    expect(mockCases.listByContact).toHaveBeenCalledWith('contact-1', 'hub-A')
  })

  it('returns empty list when caller hub has no records for that contact', async () => {
    const { app, mockCases } = makeApp({ hubId: 'hub-B' })
    mockCases.listByContact.mockResolvedValue({ records: [], total: 0 })

    const res = await app.request('/by-contact/contact-1')
    expect(res.status).toBe(200)
    const body = await res.json() as { records: unknown[] }
    expect(body.records).toHaveLength(0)
    // listByContact must have been called with hub-B, not hub-A
    expect(mockCases.listByContact).toHaveBeenCalledWith('contact-1', 'hub-B')
  })
})

// ---------------------------------------------------------------------------
// Hub isolation (#1037) — a record of another hub is invisible from this hub
// ---------------------------------------------------------------------------

describe('records — hub isolation', () => {
  const foreign = { id: 'rec-a', createdBy: 'owner', assignedTo: [], entityTypeId: 'et-1', hubId: 'hub-A' }

  it.each([
    ['GET', '/rec-a'],
    ['PATCH', '/rec-a'],
    ['DELETE', '/rec-a'],
    ['GET', '/rec-a/envelope-recipients'],
    ['POST', '/rec-a/assign'],
    ['GET', '/rec-a/contacts'],
  ])('%s %s returns 404 for a record of another hub', async (method, path) => {
    const { app, mockCases } = makeApp({ hubId: 'hub-B', record: foreign })
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify({ pubkeys: ['x'] }) }),
    })
    expect(res.status).toBe(404)
    expect(mockCases.update).not.toHaveBeenCalled()
    expect(mockCases.delete).not.toHaveBeenCalled()
    expect(mockCases.assign).not.toHaveBeenCalled()
  })

  // The hub filter lives in the service query (a case number is unique per hub,
  // not globally, so a lookup by number alone can return another hub's row).
  // The service is mocked here, so what this pins is that the route hands it the
  // PATH hub; records-hub-scope.test.ts runs the real query against two hubs.
  it('GET /by-number/:number and /interactions/by-source/:id look up within the path hub', async () => {
    const { app, mockCases } = makeApp({ hubId: 'hub-B' })
    await app.request('/by-number/CASE-1')
    expect(mockCases.getByNumber).toHaveBeenCalledWith('hub-B', 'CASE-1')
    await app.request('/interactions/by-source/src-1')
    expect(mockCases.getBySource).toHaveBeenCalledWith('hub-B', 'src-1')
  })

  // --- Envelope recipients: who, and by WHICH key ------------------------
  //
  // Two separate properties, both verified against the HTTP response because
  // that response is the wire: a client HPKE-wraps each record tier for
  // exactly the strings it finds here.
  //
  //  1. hub isolation (#1037) — only this hub's members and super-admins
  //  2. key type (#1021/#1283/#1466) — only `devices.x25519_pubkey` values.
  //     `users.pubkey` is Ed25519; DHKEM(X25519) accepts any 32 bytes, so a
  //     client obeying this response would store envelopes no secret key can
  //     open, with no error at write time or read time.

  const envRoles = [
    { id: 'role-super-admin', slug: 'super-admin', permissions: ['*'] },
    { id: 'role-hub-admin', slug: 'hub-admin', permissions: ['cases:*'] },
    { id: 'role-volunteer', slug: 'volunteer', permissions: ['cases:read-own'] },
  ]
  const envUsers = [
    { pubkey: 'member-admin', active: true, roles: [], hubRoles: [{ hubId: 'hub-B', roleIds: ['role-hub-admin'] }] },
    // Admin of ANOTHER hub, and a legacy global hub-admin: neither may receive hub-B keys
    { pubkey: 'other-hub-admin', active: true, roles: [], hubRoles: [{ hubId: 'hub-A', roleIds: ['role-hub-admin'] }] },
    { pubkey: 'global-hub-admin', active: true, roles: ['role-hub-admin'], hubRoles: [] },
    { pubkey: 'super', active: true, roles: ['role-super-admin'], hubRoles: [] },
    { pubkey: 'assignee', active: true, roles: [], hubRoles: [{ hubId: 'hub-B', roleIds: ['role-volunteer'] }] },
    // A hub-B volunteer who has never registered a device encryption key
    { pubkey: 'keyless', active: true, roles: [], hubRoles: [{ hubId: 'hub-B', roleIds: ['role-volunteer'] }] },
  ]
  const DEV = {
    memberAdmin: 'a1'.repeat(32),
    otherHubAdmin: 'a2'.repeat(32),
    globalHubAdmin: 'a3'.repeat(32),
    super: 'a4'.repeat(32),
    assignee: 'a5'.repeat(32),
    assignee2: 'a6'.repeat(32),
  }
  const envDeviceKeys: Record<string, string[]> = {
    'member-admin': [DEV.memberAdmin],
    'other-hub-admin': [DEV.otherHubAdmin],
    'global-hub-admin': [DEV.globalHubAdmin],
    super: [DEV.super],
    // Two devices — both must be named, or the volunteer's second device
    // cannot read a record their first device can
    assignee: [DEV.assignee, DEV.assignee2],
  }

  function envelopeApp(assignedTo: string[] = []) {
    return makeApp({
      hubId: 'hub-B',
      record: { id: 'rec-b', createdBy: 'member-admin', assignedTo, entityTypeId: 'et-1' },
      users: envUsers,
      roles: envRoles,
      deviceKeys: envDeviceKeys,
    })
  }

  async function recipients(assignedTo: string[] = []) {
    const { app } = envelopeApp(assignedTo)
    const res = await app.request('/rec-b/envelope-recipients')
    expect(res.status).toBe(200)
    const body = await res.json() as { summary: string[]; fields: string[]; pii: string[] }
    return { body, everyone: new Set([...body.summary, ...body.fields, ...body.pii]) }
  }

  it('names only members of the record\'s hub (and super-admins) as envelope recipients', async () => {
    const { everyone } = await recipients()
    expect(everyone.has(DEV.memberAdmin)).toBe(true)
    expect(everyone.has(DEV.super)).toBe(true)
    expect(everyone.has(DEV.otherHubAdmin)).toBe(false)
    expect(everyone.has(DEV.globalHubAdmin)).toBe(false)
  })

  it('names device encryption keys, never a users.pubkey identity key', async () => {
    const { everyone } = await recipients(['assignee'])
    for (const user of envUsers) {
      expect(everyone.has(user.pubkey)).toBe(false)
    }
    // ...and what it does name is a device key of an entitled member
    expect(everyone.has(DEV.memberAdmin)).toBe(true)
  })

  it('names every device of an assigned volunteer in the fields tier', async () => {
    const { body } = await recipients(['assignee'])
    expect(body.fields).toContain(DEV.assignee)
    expect(body.fields).toContain(DEV.assignee2)
    expect(body.fields).not.toContain('assignee')
  })

  it('omits a member with no registered device key rather than naming their identity key', async () => {
    const { everyone } = await recipients(['keyless'])
    expect(everyone.has('keyless')).toBe(false)
    expect(everyone.has(DEV.memberAdmin)).toBe(true)
  })

  it('names device keys on the by-entity-type variant too', async () => {
    const { app } = envelopeApp()
    const res = await app.request('/envelope-recipients?entityTypeId=et-1&assignedTo=assignee')
    expect(res.status).toBe(200)
    const body = await res.json() as { summary: string[]; fields: string[]; pii: string[] }
    const everyone = new Set([...body.summary, ...body.fields, ...body.pii])
    for (const user of envUsers) {
      expect(everyone.has(user.pubkey)).toBe(false)
    }
    expect(body.fields).toContain(DEV.assignee)
  })
})

// ---------------------------------------------------------------------------
// #2461 — a change to a record is audited to the hub that owns it
// ---------------------------------------------------------------------------

describe('record mutations audit to the record\'s hub, never the platform chain (#2461)', () => {
  const mutations: Array<[string, string, string, unknown]> = [
    ['recordUpdated', 'PATCH', '/rec-1', { closedAt: '2026-01-02T00:00:00.000Z' }],
    ['recordDeleted', 'DELETE', '/rec-1', undefined],
    ['recordAssigned', 'POST', '/rec-1/assign', { pubkeys: ['b'.repeat(64)] }],
    ['recordContactLinked', 'POST', '/rec-1/contacts', { contactId: '550e8400-e29b-41d4-a716-446655440000', role: 'caller' }],
  ]

  for (const [event, method, path, body] of mutations) {
    it(`${method} ${path} → '${event}' lands in the record's hub chain`, async () => {
      const { app, mockAudit } = makeApp({ hubId: 'hub-owner' })
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      expect(res.status, await res.clone().text()).toBeLessThan(300)
      const call = mockAudit.log.mock.calls.find((c: unknown[]) => c[0] === event)
      expect(call, `${event} was audited`).toBeDefined()
      // AuditService.log(event, actor, details, hubId): `null` is the platform chain.
      expect(call?.[3]).toBe('hub-owner')
    })
  }

  it('a record of another hub is refused before anything is changed or audited', async () => {
    const { app, mockAudit, mockCases } = makeApp({
      hubId: 'hub-path',
      record: { id: 'rec-1', createdBy: 'owner-pub', assignedTo: [], hubId: 'hub-owner' },
    })
    const res = await app.request('/rec-1', { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(mockCases.delete).not.toHaveBeenCalled()
    expect(mockAudit.log).not.toHaveBeenCalled()
  })
})
