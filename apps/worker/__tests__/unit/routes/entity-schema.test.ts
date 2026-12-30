import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'

// Mock template-related modules — they load files from disk at runtime
vi.mock('@worker/lib/template-loader', () => ({
  loadBundledTemplates: vi.fn().mockResolvedValue([]),
}))
vi.mock('@worker/lib/template-engine', () => ({
  applyTemplate: vi.fn().mockReturnValue({
    entityTypes: [],
    relationshipTypes: [],
    reportTypes: [],
    appliedRecord: { templateId: 'test-tpl', version: '1.0.0', appliedAt: new Date().toISOString() },
  }),
  detectTemplateUpdates: vi.fn().mockReturnValue([]),
}))

import entitySchemaRoutes from '@worker/routes/entity-schema'
import { loadBundledTemplates } from '@worker/lib/template-loader'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTestApp(opts: {
  permissions?: string[]
  hubId?: string
  pubkey?: string
  serviceMock?: Record<string, unknown>
  auditLogSpy?: ReturnType<typeof vi.fn>
} = {}) {
  const {
    permissions = ['*'],
    hubId,
    pubkey = 'a'.repeat(64),
    serviceMock = {},
    auditLogSpy = vi.fn().mockResolvedValue(undefined),
  } = opts

  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('services', {
      ...serviceMock,
      audit: { log: auditLogSpy },
    } as unknown as AppEnv['Variables']['services'])
    c.set('allRoles', [])
    c.set('requestId', 'test-req-1')
    c.set('user', {
      pubkey,
      name: 'Test User',
      phone: '+1555000000',
      roles: permissions.includes('*') ? ['role-super-admin'] : ['role-volunteer'],
      active: true,
      createdAt: new Date().toISOString(),
      encryptedSecretKey: '',
      transcriptionEnabled: false,
      spokenLanguages: ['en'],
      uiLanguage: 'en',
      profileCompleted: true,
      onBreak: false,
      callPreference: 'phone',
    })
    if (hubId !== undefined) {
      c.set('hubId', hubId)
    }
    await next()
  })

  app.route('/cms', entitySchemaRoutes)

  return { app, auditLogSpy }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('entity-schema routes', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // Reset template loader mock to empty default
    vi.mocked(loadBundledTemplates).mockResolvedValue([])
  })

  // -------------------------------------------------------------------------
  // GET /cms/case-management — Feature toggle
  // -------------------------------------------------------------------------

  describe('GET /cms/case-management', () => {
    it('returns enabled status', async () => {
      const getCaseManagementEnabledSpy = vi.fn().mockResolvedValue({ enabled: true })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        serviceMock: { hubSettings: { getCaseManagementEnabled: getCaseManagementEnabledSpy } },
      })

      const res = await app.request('/cms/case-management')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.enabled).toBe(true)
    })

    it('requires settings:read permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/cms/case-management')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // PUT /cms/case-management — Toggle case management
  // -------------------------------------------------------------------------

  describe('PUT /cms/case-management', () => {
    it('enables case management and logs audit event', async () => {
      const setCaseMgmtSpy = vi.fn().mockResolvedValue({ enabled: true })
      const { app, auditLogSpy } = createTestApp({
        permissions: ['settings:manage-cms'],
        serviceMock: { hubSettings: { setCaseManagementEnabled: setCaseMgmtSpy } },
      })

      const res = await app.request('/cms/case-management', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.enabled).toBe(true)
      expect(setCaseMgmtSpy).toHaveBeenCalledWith({ enabled: true }, undefined)
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('requires settings:manage-cms permission', async () => {
      const { app } = createTestApp({ permissions: ['settings:read'] })
      const res = await app.request('/cms/case-management', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // GET /cms/entity-types — List entity types
  // -------------------------------------------------------------------------

  describe('GET /cms/entity-types', () => {
    it('returns entity types list for settings:read', async () => {
      const getEntityTypesSpy = vi.fn().mockResolvedValue({
        entityTypes: [
          { id: 'et-1', name: 'Case', hubId: 'hub-1' },
          { id: 'et-2', name: 'Person', hubId: 'hub-1' },
        ],
      })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        hubId: 'hub-1',
        serviceMock: { entitySchema: { getEntityTypes: getEntityTypesSpy } },
      })

      const res = await app.request('/cms/entity-types')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.entityTypes).toHaveLength(2)
    })

    it('accepts cases:read-own permission', async () => {
      const getEntityTypesSpy = vi.fn().mockResolvedValue({ entityTypes: [] })
      const { app } = createTestApp({
        permissions: ['cases:read-own'],
        hubId: 'hub-1',
        serviceMock: { entitySchema: { getEntityTypes: getEntityTypesSpy } },
      })

      const res = await app.request('/cms/entity-types')
      expect(res.status).toBe(200)
      expect(getEntityTypesSpy).toHaveBeenCalledWith('hub-1')
    })

    // #3683: a request that names no hub used to reach the service with `undefined`, which
    // dropped the hub filter and answered with EVERY hub's case schemas.
    it('refuses a list that names no hub, and never asks the service', async () => {
      const getEntityTypesSpy = vi.fn().mockResolvedValue({ entityTypes: [{ id: 'et-other-hub' }] })
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { entitySchema: { getEntityTypes: getEntityTypesSpy } },
      })

      const res = await app.request('/cms/entity-types')
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain('et-other-hub')
      expect(getEntityTypesSpy).not.toHaveBeenCalled()
    })

    // #1044: inside /hubs/:hubId a query hub must not widen the request to another hub
    it('refuses a query hubId that differs from the path hub', async () => {
      const getEntityTypesSpy = vi.fn().mockResolvedValue({ entityTypes: [] })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        hubId: 'hub-1',
        serviceMock: { entitySchema: { getEntityTypes: getEntityTypesSpy } },
      })

      const res = await app.request('/cms/entity-types?hubId=hub-2')
      expect(res.status).toBe(403)
      expect(getEntityTypesSpy).not.toHaveBeenCalled()
    })

    it('honours a query hubId outside a hub for a super-admin', async () => {
      const getEntityTypesSpy = vi.fn().mockResolvedValue({ entityTypes: [] })
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { entitySchema: { getEntityTypes: getEntityTypesSpy } },
      })

      const res = await app.request('/cms/entity-types?hubId=hub-2')
      expect(res.status).toBe(200)
      expect(getEntityTypesSpy).toHaveBeenCalledWith('hub-2')
    })

    it('falls back to context hubId when query param absent', async () => {
      const getEntityTypesSpy = vi.fn().mockResolvedValue({ entityTypes: [] })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        hubId: 'hub-3',
        serviceMock: { entitySchema: { getEntityTypes: getEntityTypesSpy } },
      })

      const res = await app.request('/cms/entity-types')
      expect(res.status).toBe(200)
      expect(getEntityTypesSpy).toHaveBeenCalledWith('hub-3')
    })

    it('returns 403 without any required permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/cms/entity-types')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /cms/entity-types — Create entity type
  // -------------------------------------------------------------------------

  describe('POST /cms/entity-types', () => {
    it('creates an entity type and returns 201', async () => {
      const createEntityTypeSpy = vi.fn().mockResolvedValue({
        id: 'et-new',
        name: 'Incident',
        hubId: 'hub-1',
      })
      const { app, auditLogSpy } = createTestApp({
        permissions: ['cases:manage-types'],
        hubId: 'hub-1',
        serviceMock: {
          entitySchema: {
            createEntityType: createEntityTypeSpy,
            getEntityTypes: vi.fn(),
          },
        },
      })

      const res = await app.request('/cms/entity-types', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Incident',
          label: 'Incident',
          labelPlural: 'Incidents',
          category: 'case',
          statuses: [{ value: 'open', label: 'Open' }],
          defaultStatus: 'open',
        }),
      })

      expect(res.status).toBe(201)
      expect(createEntityTypeSpy).toHaveBeenCalledOnce()
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('requires cases:manage-types permission', async () => {
      const { app } = createTestApp({ permissions: ['settings:read'] })
      const res = await app.request('/cms/entity-types', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Incident',
          label: 'Incident',
          labelPlural: 'Incidents',
          category: 'case',
          statuses: [{ value: 'open', label: 'Open' }],
          defaultStatus: 'open',
        }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // PATCH /cms/entity-types/:id — Update entity type
  // -------------------------------------------------------------------------

  describe('PATCH /cms/entity-types/:id', () => {
    it('updates an entity type and returns 200', async () => {
      const updateEntityTypeSpy = vi.fn().mockResolvedValue({ id: 'et-1', label: 'Updated' })
      const { app, auditLogSpy } = createTestApp({
        permissions: ['cases:manage-types'],
        serviceMock: {
          entitySchema: { updateEntityType: updateEntityTypeSpy },
        },
      })

      const res = await app.request('/cms/entity-types/et-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Updated' }),
      })

      expect(res.status).toBe(200)
      // Outside a hub the write is to the platform's own types, stored under hub ''.
      expect(updateEntityTypeSpy).toHaveBeenCalledWith('et-1', '', { label: 'Updated' })
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('passes the PATH hub to the service — never a hub-less id (#2631)', async () => {
      const updateEntityTypeSpy = vi.fn().mockResolvedValue({ id: 'et-1', label: 'Updated' })
      const { app } = createTestApp({
        permissions: ['cases:manage-types'],
        hubId: 'hub-a',
        serviceMock: { entitySchema: { updateEntityType: updateEntityTypeSpy } },
      })

      const res = await app.request('/cms/entity-types/et-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Updated' }),
      })

      expect(res.status).toBe(200)
      expect(updateEntityTypeSpy).toHaveBeenCalledWith('et-1', 'hub-a', { label: 'Updated' })
    })

    it('requires cases:manage-types permission', async () => {
      const { app } = createTestApp({ permissions: ['settings:read'] })
      const res = await app.request('/cms/entity-types/et-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // DELETE /cms/entity-types/:id — Delete entity type
  // -------------------------------------------------------------------------

  describe('DELETE /cms/entity-types/:id', () => {
    it('deletes an entity type and returns 200', async () => {
      const deleteEntityTypeSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['cases:manage-types'],
        serviceMock: { entitySchema: { deleteEntityType: deleteEntityTypeSpy } },
      })

      const res = await app.request('/cms/entity-types/et-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteEntityTypeSpy).toHaveBeenCalledWith('et-1', '')
    })

    it('passes the PATH hub to the service — never a hub-less id (#2631)', async () => {
      const deleteEntityTypeSpy = vi.fn().mockResolvedValue({ deleted: true })
      const { app } = createTestApp({
        permissions: ['cases:manage-types'],
        hubId: 'hub-a',
        serviceMock: { entitySchema: { deleteEntityType: deleteEntityTypeSpy } },
      })

      const res = await app.request('/cms/entity-types/et-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteEntityTypeSpy).toHaveBeenCalledWith('et-1', 'hub-a')
    })

    it('requires cases:manage-types permission', async () => {
      const { app } = createTestApp({ permissions: ['settings:read'] })
      const res = await app.request('/cms/entity-types/et-1', { method: 'DELETE' })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // GET /cms/templates — List templates
  // -------------------------------------------------------------------------

  describe('GET /cms/templates', () => {
    it('returns template catalog with applied template IDs', async () => {
      vi.mocked(loadBundledTemplates).mockResolvedValue([
        {
          id: 'general-hotline',
          version: '1.0.0',
          name: 'General Hotline',
          description: 'For crisis hotlines',
          tags: ['hotline'],
          entityTypes: [{ name: 'Call', fields: [] }],
          reportTypes: [],
          suggestedRoles: [],
        } as never,
      ])

      const getAppliedTemplatesSpy = vi.fn().mockResolvedValue({
        appliedTemplates: [{ templateId: 'general-hotline', version: '1.0.0', appliedAt: '2024-01-01' }],
      })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        serviceMock: { templateState: { getAppliedTemplates: getAppliedTemplatesSpy } },
      })

      const res = await app.request('/cms/templates')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.templates).toHaveLength(1)
      expect(json.templates[0].id).toBe('general-hotline')
      expect(json.appliedTemplateIds).toContain('general-hotline')
    })

    it('requires settings:read permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/cms/templates')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // GET /cms/templates/:id — Get single template
  // -------------------------------------------------------------------------

  describe('GET /cms/templates/:id', () => {
    it('returns full template details', async () => {
      const mockTemplate = {
        id: 'general-hotline',
        version: '1.0.0',
        name: 'General Hotline',
        description: 'Hotline template',
        tags: [],
        entityTypes: [],
        reportTypes: [],
        suggestedRoles: [],
      }
      vi.mocked(loadBundledTemplates).mockResolvedValue([mockTemplate as never])

      const { app } = createTestApp({ permissions: ['settings:read'] })

      const res = await app.request('/cms/templates/general-hotline')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.id).toBe('general-hotline')
    })

    it('returns 404 for unknown template', async () => {
      vi.mocked(loadBundledTemplates).mockResolvedValue([])
      const { app } = createTestApp({ permissions: ['settings:read'] })

      const res = await app.request('/cms/templates/no-such-template')
      expect(res.status).toBe(404)
    })

    it('requires settings:read permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/cms/templates/general-hotline')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /cms/templates/apply — Apply a template
  // -------------------------------------------------------------------------

  describe('POST /cms/templates/apply', () => {
    it('applies a template to the current hub', async () => {
      const mockTemplate = {
        id: 'general-hotline',
        version: '1.0.0',
        name: 'General Hotline',
        description: 'Hotline template',
        tags: [],
        entityTypes: [],
        reportTypes: [],
        suggestedRoles: [{ name: 'Crisis Counselor', slug: 'crisis-counselor', description: '', permissions: [] }],
        extends: undefined,
      }
      vi.mocked(loadBundledTemplates).mockResolvedValue([mockTemplate as never])

      const getEntityTypesSpy = vi.fn().mockResolvedValue({ entityTypes: [] })
      const getCmsReportTypesSpy = vi.fn().mockResolvedValue({ reportTypes: [] })
      const getRelationshipTypesSpy = vi.fn().mockResolvedValue({ relationshipTypes: [] })
      const bulkSetEntityTypesSpy = vi.fn().mockResolvedValue(undefined)
      const bulkSetRelationshipTypesSpy = vi.fn().mockResolvedValue(undefined)
      const getAppliedTemplatesSpy = vi.fn().mockResolvedValue({ appliedTemplates: [] })
      const setAppliedTemplatesSpy = vi.fn().mockResolvedValue(undefined)
      const setCaseMgmtSpy = vi.fn().mockResolvedValue(undefined)

      const { app, auditLogSpy } = createTestApp({
        permissions: ['cases:manage-types'],
        hubId: 'hub-1',
        serviceMock: {
          entitySchema: {
            getEntityTypes: getEntityTypesSpy,
            getRelationshipTypes: getRelationshipTypesSpy,
            bulkSetEntityTypes: bulkSetEntityTypesSpy,
            bulkSetRelationshipTypes: bulkSetRelationshipTypesSpy,
          },
          reportTypes: {
            getCmsReportTypes: getCmsReportTypesSpy,
          },
          templateState: {
            getAppliedTemplates: getAppliedTemplatesSpy,
            setAppliedTemplates: setAppliedTemplatesSpy,
          },
          hubSettings: {
            setCaseManagementEnabled: setCaseMgmtSpy,
          },
        },
      })

      const res = await app.request('/cms/templates/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'general-hotline' }),
      })

      expect(res.status).toBe(201)
      const json = await res.json()
      expect(json.applied).toBe(true)
      // Template application auto-enables case management — in the hub it was
      // applied to, never the deployment default every hub inherits (#2367)
      expect(setCaseMgmtSpy).toHaveBeenCalledWith({ enabled: true }, 'hub-1')
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('returns 404 for unknown template ID', async () => {
      vi.mocked(loadBundledTemplates).mockResolvedValue([])
      const { app } = createTestApp({ permissions: ['cases:manage-types'] })

      const res = await app.request('/cms/templates/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'no-such-template' }),
      })

      expect(res.status).toBe(404)
    })

    it('requires cases:manage-types permission', async () => {
      const { app } = createTestApp({ permissions: ['settings:read'] })
      const res = await app.request('/cms/templates/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'general-hotline' }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /cms/roles/from-template — removed (#2780)
  // -------------------------------------------------------------------------

  describe('POST /cms/roles/from-template', () => {
    it('is gone: the server no longer writes a template role\'s name in the clear', async () => {
      const createRoleSpy = vi.fn()
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { roles: { createRole: createRoleSpy } },
      })
      const res = await app.request('/cms/roles/from-template', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roles: [{ name: 'Legal observer', slug: 'legal-observer', description: 'Observes', permissions: ['cases:read-own'] }],
        }),
      })
      expect(res.status).toBe(404)
      expect(createRoleSpy).not.toHaveBeenCalled()
    })
  })

  // -------------------------------------------------------------------------
  // GET/PUT /cms/auto-assignment — Hub-scoped toggle
  // -------------------------------------------------------------------------

  describe('auto-assignment', () => {
    it('GET returns auto-assignment status from hub settings', async () => {
      const getHubSettingsSpy = vi.fn().mockResolvedValue({ autoAssignment: true })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        hubId: 'hub-1',
        serviceMock: { hubSettings: { getHubSettings: getHubSettingsSpy } },
      })

      const res = await app.request('/cms/auto-assignment')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.enabled).toBe(true)
      expect(getHubSettingsSpy).toHaveBeenCalledWith('hub-1')
    })

    it('PUT updates auto-assignment and logs audit event', async () => {
      const updateHubSettingsSpy = vi.fn().mockResolvedValue(undefined)
      const { app, auditLogSpy } = createTestApp({
        permissions: ['cases:manage'],
        hubId: 'hub-1',
        serviceMock: { hubSettings: { updateHubSettings: updateHubSettingsSpy } },
      })

      const res = await app.request('/cms/auto-assignment', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.enabled).toBe(false)
      expect(updateHubSettingsSpy).toHaveBeenCalledWith('hub-1', { autoAssignment: false })
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })
  })

  // -------------------------------------------------------------------------
  // GET /cms/report-types — List CMS report types
  // -------------------------------------------------------------------------

  describe('GET /cms/report-types', () => {
    it('lists CMS report types scoped by hubId from context', async () => {
      const getCmsReportTypesSpy = vi.fn().mockResolvedValue({
        reportTypes: [{ id: 'rt-1', name: 'Emergency', hubId: 'hub-1' }],
      })
      const { app } = createTestApp({
        permissions: ['settings:read'],
        hubId: 'hub-1',
        serviceMock: { reportTypes: { getCmsReportTypes: getCmsReportTypesSpy } },
      })

      const res = await app.request('/cms/report-types')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.reportTypes).toHaveLength(1)
      expect(getCmsReportTypesSpy).toHaveBeenCalledWith('hub-1')
    })

    it('requires settings:read permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/cms/report-types')
      expect(res.status).toBe(403)
    })

    it('accepts reports:read-types in place of settings:read (#1363)', async () => {
      const getCmsReportTypesSpy = vi.fn().mockResolvedValue({ reportTypes: [] })
      const { app } = createTestApp({
        permissions: ['reports:read-types'],
        hubId: 'hub-1',
        serviceMock: { reportTypes: { getCmsReportTypes: getCmsReportTypesSpy } },
      })

      const res = await app.request('/cms/report-types')
      expect(res.status).toBe(200)
      expect(getCmsReportTypesSpy).toHaveBeenCalledWith('hub-1')
    })
  })

  // -------------------------------------------------------------------------
  // The hub-owned lists never answer "every hub" (#3683)
  // -------------------------------------------------------------------------

  describe.each([
    { path: '/cms/relationship-types', service: 'entitySchema', method: 'getRelationshipTypes', key: 'relationshipTypes' },
    { path: '/cms/report-types', service: 'reportTypes', method: 'getCmsReportTypes', key: 'reportTypes' },
  ])('GET $path', ({ path, service, method, key }) => {
    it('refuses a list that names no hub, and never asks the service', async () => {
      const spy = vi.fn().mockResolvedValue({ [key]: [{ id: 'row-of-another-hub' }] })
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { [service]: { [method]: spy } },
      })

      const res = await app.request(path)
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain('row-of-another-hub')
      expect(spy).not.toHaveBeenCalled()
    })

    it('lists the hub named by the query for a caller who can read there', async () => {
      const spy = vi.fn().mockResolvedValue({ [key]: [] })
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { [service]: { [method]: spy } },
      })

      const res = await app.request(`${path}?hubId=hub-2`)
      expect(res.status).toBe(200)
      expect(spy).toHaveBeenCalledWith('hub-2')
    })
  })
})
