import { VALID_HUB_FOUNDING } from '../../helpers/hub-genesis'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import hubRoutes from '@worker/routes/hubs'
import { HubNotFoundError, ServiceError } from '@worker/services/service-error'
import { SealedRecordingDeleteError } from '@worker/services/call-recordings'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '@shared/permissions'


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * `permissions` is expressed as a role so hub-scoped routes (behind hubContext)
 * resolve it the way production does: `['*']` makes the caller a global
 * super-admin; anything else is a `role-test` assignment in hub-1 (unless
 * `userHubRoles` says otherwise) and NO global role — a non-super-admin global
 * role carries no hub authority (#1037).
 */
const noProviderMedia = {
  deleteForCalls: async () => ({ deleted: 0, failed: [] }),
  deleteForHub: async () => ({ deleted: 0, failed: [] }),
  retryPending: async () => ({ deleted: 0, failed: [] }),
}

function createTestApp(opts: {
  permissions?: string[]
  hubId?: string
  pubkey?: string
  userHubRoles?: { hubId: string; roleIds: string[] }[]
  globalRoles?: string[]
  serviceMock?: Record<string, unknown>
  env?: Record<string, unknown>
  auditLogSpy?: ReturnType<typeof vi.fn>
} = {}) {
  const {
    permissions = ['*'],
    hubId,
    pubkey = 'a'.repeat(64),
    serviceMock = {},
    auditLogSpy = vi.fn().mockResolvedValue(undefined),
  } = opts
  const isSuper = permissions.includes('*')
  const userHubRoles = opts.userHubRoles ?? (isSuper ? [] : [{ hubId: 'hub-1', roleIds: ['role-test'] }])
  const globalRoles = opts.globalRoles ?? (isSuper ? ['role-super-admin'] : [])
  const allRoles = [{ id: 'role-test', name: 'Test', slug: 'test', permissions, isDefault: false, isSystem: false, description: '' }]

  const mockAuditService = { log: auditLogSpy }

  const hubsMock = (serviceMock.hubs || {}) as Record<string, unknown>
  const services: Record<string, unknown> = {
    // every settings-domain service a test mocks (hubKeys, hubStorage, ...)
    ...serviceMock,
    hubs: {
      // hubContext looks the hub up first
      getHub: vi.fn().mockImplementation(async (id: string) => ({ hub: { id, name: id, status: 'active' } })),
      ...hubsMock,
    },
    identity: serviceMock.identity || {},
    audit: mockAuditService,
    // Hub deletion erases our sealed call recordings first (#2338); a test of
    // another route never reaches it.
    hubBlobs: serviceMock.hubBlobs || { eraseForHub: vi.fn().mockResolvedValue(undefined) },
    incidents: serviceMock.incidents || { signal: vi.fn().mockResolvedValue(undefined) },
    // Hub deletion asks the provider to delete caller audio first (#2364).
    providerRecordings: serviceMock.providerRecordings ?? { eraser: vi.fn().mockReturnValue(noProviderMedia) },
  }

  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    c.set('allRoles', allRoles as unknown as AppEnv['Variables']['allRoles'])
    c.set('requestId', 'test-req-1')
    c.set('user', {
      pubkey,
      name: 'Test User',
      phone: '+1555000000',
      roles: globalRoles,
      hubRoles: userHubRoles,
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
    // Minimal env
    c.env = {
      HMAC_SECRET: 'test-hmac-secret',
      ...opts.env,
    } as unknown as AppEnv['Bindings']
    await next()
  })

  app.route('/hubs', hubRoutes)

  return { app, auditLogSpy }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('hubs routes', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // -------------------------------------------------------------------------
  // GET /hubs — List
  // -------------------------------------------------------------------------

  describe('GET /hubs', () => {
    it('lists all active hubs for super admin', async () => {
      const getHubsSpy = vi.fn().mockResolvedValue({
        hubs: [
          { id: 'hub-1', name: 'Hub 1', status: 'active' },
          { id: 'hub-2', name: 'Hub 2', status: 'suspended' },
          { id: 'hub-3', name: 'Hub 3', status: 'active' },
        ],
      })

      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { hubs: { getHubs: getHubsSpy } },
      })

      const res = await app.request('/hubs')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.hubs).toHaveLength(2)
      expect(json.hubs.map((h: { id: string }) => h.id)).toEqual(['hub-1', 'hub-3'])
    })

    it('lists only member hubs for non-super-admin', async () => {
      const getHubsSpy = vi.fn().mockResolvedValue({
        hubs: [
          { id: 'hub-1', name: 'Hub 1', status: 'active' },
          { id: 'hub-2', name: 'Hub 2', status: 'active' },
          { id: 'hub-3', name: 'Hub 3', status: 'active' },
        ],
      })

      const { app } = createTestApp({
        permissions: ['hubs:read'],
        userHubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }],
        serviceMock: { hubs: { getHubs: getHubsSpy } },
      })

      const res = await app.request('/hubs')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.hubs).toHaveLength(1)
      expect(json.hubs[0].id).toBe('hub-1')
    })

    it('returns empty list when user has no hub memberships', async () => {
      const getHubsSpy = vi.fn().mockResolvedValue({
        hubs: [{ id: 'hub-1', name: 'Hub 1', status: 'active' }],
      })

      const { app } = createTestApp({
        permissions: ['hubs:read'],
        userHubRoles: [],
        serviceMock: { hubs: { getHubs: getHubsSpy } },
      })

      const res = await app.request('/hubs')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.hubs).toHaveLength(0)
    })

    // #1708: the list has to describe the caller's ACCESS, not one permission.
    // `role-reporter` holds no `hubs:read` but is admitted to
    // `/hubs/:hubId/reports`, so filtering on `hubs:read` hid the only hub such
    // a member can use — and the desktop client, which resolves its active hub
    // from this endpoint, then had nothing to browse.
    it('lists a member hub even when the caller lacks hubs:read in it', async () => {
      const { app } = createTestApp({
        permissions: ['reports:create', 'reports:read-own'],
        userHubRoles: [{ hubId: 'hub-1', roleIds: ['role-test'] }],
        serviceMock: { hubs: { getHubs: vi.fn().mockResolvedValue({ hubs: [{ id: 'hub-1', name: 'Hub 1', status: 'active' }] }) } },
      })

      const res = await app.request('/hubs')
      expect(res.status).toBe(200)
      expect((await res.json()).hubs.map((h: { id: string }) => h.id)).toEqual(['hub-1'])
    })

    it('omits a hub the caller holds no permission in', async () => {
      const { app } = createTestApp({
        permissions: ['reports:create'],
        userHubRoles: [{ hubId: 'hub-1', roleIds: ['role-test'] }],
        serviceMock: {
          hubs: {
            getHubs: vi.fn().mockResolvedValue({
              hubs: [
                { id: 'hub-1', name: 'Hub 1', status: 'active' },
                { id: 'hub-2', name: 'Hub 2', status: 'active' },
              ],
            }),
          },
        },
      })

      const res = await app.request('/hubs')
      expect(res.status).toBe(200)
      expect((await res.json()).hubs.map((h: { id: string }) => h.id)).toEqual(['hub-1'])
    })

    // #1037: a non-super-admin global role is not membership of every hub
    it('does not list hubs to a non-super-admin global role without membership', async () => {
      const { app } = createTestApp({
        permissions: ['hubs:read'],
        globalRoles: ['role-hub-admin'],
        userHubRoles: [],
        serviceMock: { hubs: { getHubs: vi.fn().mockResolvedValue({ hubs: [{ id: 'hub-1', name: 'Hub 1', status: 'active' }] }) } },
      })

      const res = await app.request('/hubs')
      expect(res.status).toBe(200)
      expect((await res.json()).hubs).toEqual([])
    })
  })

  // -------------------------------------------------------------------------
  // POST /hubs — Create
  // -------------------------------------------------------------------------

  describe('POST /hubs', () => {
    // A number named at creation is the deployment's own only when instance authority names
    // it: a self-serve creator's number reaches the hub through its own provider account, so
    // it cannot claim the deployment's number and the messages delivered to it (#3954).
    it.each([
      ['system:manage-hubs', 'platform'],
      ['system:create-hub', 'hub'],
    ] as const)('a %s caller declares the numbers it names with %s scope', async (permission, numberScope) => {
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {} })
      const { app } = createTestApp({ permissions: [permission], serviceMock: { hubs: { createHub: createHubSpy } } })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'Numbered', phoneNumber: '+15550100160' }),
      })

      expect(res.status).toBe(201)
      expect(createHubSpy.mock.calls[0]?.[1]).toMatchObject({ numberScope })
    })

    // Creating a second hub gives the first the channels nobody assigned (#3954). It is
    // always audited; only an instance administrator is told which hub holds what.
    it.each([
      ['an instance administrator is told what the first hub kept', ['system:manage-hubs'], true],
      ['a self-serve creator is not told', ['system:create-hub'], false],
    ] as const)('%s, and the keep is audited either way', async (_who, permissions, told) => {
      const kept = { hubId: 'hub-first', channels: ['telegram'] }
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {}, assignments: { kept } })
      const { app, auditLogSpy } = createTestApp({
        permissions: [...permissions],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'Second Hub' }),
      })

      expect(res.status).toBe(201)
      const json = await res.json()
      if (told) expect(json.assignments).toEqual({ kept })
      else expect(json).not.toHaveProperty('assignments')
      expect(auditLogSpy.mock.calls.map(([event]) => event)).toContain('channelsKeptForFirstHub')
    })

    it('creates a hub with explicit slug', async () => {
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {} })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'New Hub', slug: 'new-hub' }),
      })

      expect(res.status).toBe(201)
      const json = await res.json()
      expect(json.hub.name).toBe('New Hub')
      expect(json.hub.slug).toBe('new-hub')
      expect(createHubSpy).toHaveBeenCalledOnce()
    })

    it('gives a hub that names no zone UTC, and keeps the zone one names', async () => {
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {} })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })
      const post = (body: unknown) => app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      const plain = await post({ ...VALID_HUB_FOUNDING, name: 'Plain Hub' })
      expect(plain.status).toBe(201)
      expect((await plain.json()).hub.timezone).toBe('UTC')
      expect(createHubSpy.mock.calls[0][0].timezone).toBe('UTC')

      const berlin = await post({ ...VALID_HUB_FOUNDING, name: 'Berlin Hub', timezone: 'Europe/Berlin' })
      expect(berlin.status).toBe(201)
      expect((await berlin.json()).hub.timezone).toBe('Europe/Berlin')
      expect(createHubSpy.mock.calls[1][0].timezone).toBe('Europe/Berlin')
    })

    it('generates slug from name when not provided', async () => {
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {} })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'My Test Hub' }),
      })

      expect(res.status).toBe(201)
      const json = await res.json()
      expect(json.hub.slug).toBe('my-test-hub')
    })

    it('rejects empty name-derived slug with 400', async () => {
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {} })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: '   ' }),
      })

      expect(res.status).toBe(400)
      const json = await res.json()
      expect(json.error).toMatch(/generated slug is empty/i)
      expect(createHubSpy).not.toHaveBeenCalled()
    })

    it('returns 403 without system:manage-hubs permission', async () => {
      const { app } = createTestApp({
        permissions: ['hubs:read'],
        serviceMock: { settings: {} },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'New Hub' }),
      })
      expect(res.status).toBe(403)
    })

    it('founds the hub with its creator as admin, in the one createHub call (#2126)', async () => {
      const createHubSpy = vi.fn().mockResolvedValue({ hub: {} })
      const setHubRoleSpy = vi.fn()
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy }, identity: { setHubRole: setHubRoleSpy } },
      })

      await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'New Hub' }),
      })

      expect(createHubSpy).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'New Hub', id: VALID_HUB_FOUNDING.id }),
        // No role named: the founder's roles are the bundles of their signed
        // genesis, which the service validates and stores (#2963).
        { pubkey: 'a'.repeat(64), genesis: VALID_HUB_FOUNDING.genesis, numberScope: 'platform' },
      )
      // No second, separately-failable step that could leave the hub adminless
      expect(setHubRoleSpy).not.toHaveBeenCalled()
    })

    it('does not report a hub as created when its founder cannot be made admin', async () => {
      const createHubSpy = vi.fn().mockRejectedValue(new ServiceError(404, 'Hub founder not found'))
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'New Hub' }),
      })

      expect(res.status).toBe(404)
      expect((await res.json()).error).toBe('Hub founder not found')
    })

    it('handles ServiceError from createHub', async () => {
      const createHubSpy = vi.fn().mockRejectedValue(
        Object.assign(new Error('Hub already exists'), { status: 409 }),
      )
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { createHub: createHubSpy } },
      })

      const res = await app.request('/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_HUB_FOUNDING, name: 'Existing Hub' }),
      })

      expect(res.status).toBe(500)
    })
  })

  // -------------------------------------------------------------------------
  // GET /hubs/:hubId — Get details
  // -------------------------------------------------------------------------

  describe('GET /hubs/:hubId', () => {
    it('returns hub details for super admin', async () => {
      const getHubSpy = vi.fn().mockResolvedValue({
        hub: { id: 'hub-1', name: 'Hub 1', status: 'active' },
      })
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { hubs: { getHub: getHubSpy } },
      })

      const res = await app.request('/hubs/hub-1')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.hub.id).toBe('hub-1')
    })

    it('returns hub details for hub member', async () => {
      const getHubSpy = vi.fn().mockResolvedValue({
        hub: { id: 'hub-1', name: 'Hub 1', status: 'active' },
      })
      const { app } = createTestApp({
        permissions: ['hubs:read'],
        userHubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }],
        serviceMock: { hubs: { getHub: getHubSpy } },
      })

      const res = await app.request('/hubs/hub-1')
      expect(res.status).toBe(200)
    })

    it('returns 403 for non-member non-super-admin', async () => {
      const getHubSpy = vi.fn().mockResolvedValue({
        hub: { id: 'hub-1', name: 'Hub 1', status: 'active' },
      })
      const { app } = createTestApp({
        permissions: ['hubs:read'],
        userHubRoles: [{ hubId: 'hub-2', roleIds: ['role-volunteer'] }],
        serviceMock: { hubs: { getHub: getHubSpy } },
      })

      const res = await app.request('/hubs/hub-1')
      expect(res.status).toBe(403)
    })

    it('returns 404 when hub not found', async () => {
      const getHubSpy = vi.fn().mockRejectedValue(new HubNotFoundError())
      const { app } = createTestApp({
        permissions: ['*'],
        serviceMock: { hubs: { getHub: getHubSpy } },
      })

      const res = await app.request('/hubs/nonexistent')
      expect(res.status).toBe(404)
      expect((await res.json()).code).toBe('HUB_NOT_FOUND')
    })

    it('returns 403 without hubs:read permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/hubs/hub-1')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // PATCH /hubs/:hubId — Update
  // -------------------------------------------------------------------------

  describe('PATCH /hubs/:hubId', () => {
    it('reports and audits what the active hub kept when an archived hub is reactivated (#3954)', async () => {
      const kept = { hubId: 'hub-2', channels: ['rcs'] }
      const updateHubSpy = vi.fn().mockResolvedValue({ hub: { id: 'hub-1', status: 'active' }, assignments: { kept } })
      const { app, auditLogSpy } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { updateHub: updateHubSpy } },
      })

      const res = await app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      })

      expect(res.status).toBe(200)
      expect((await res.json()).assignments).toEqual({ kept })
      // In the instance's log (no hub), as every channel assignment is.
      expect(auditLogSpy.mock.calls.find(([event]) => event === 'channelsKeptForFirstHub')?.slice(2))
        .toEqual([{ channels: ['rcs'], hubId: 'hub-2', reactivatedHubId: 'hub-1' }, null])
    })

    it('reports and audits what the only active hub kept when it is archived (#3954)', async () => {
      const kept = { hubId: 'hub-1', channels: ['telegram', 'rcs'] }
      const updateHubSpy = vi.fn().mockResolvedValue({ hub: { id: 'hub-1', status: 'archived' }, assignments: { kept } })
      const { app, auditLogSpy } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { updateHub: updateHubSpy } },
      })

      const res = await app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'archived' }),
      })

      expect(res.status).toBe(200)
      expect((await res.json()).assignments).toEqual({ kept })
      expect(auditLogSpy.mock.calls.find(([event]) => event === 'channelsKeptByArchivedHub')?.slice(2))
        .toEqual([{ channels: ['telegram', 'rcs'], hubId: 'hub-1', archivedHubId: 'hub-1' }, null])
    })

    it('updates a hub', async () => {
      const updateHubSpy = vi.fn().mockResolvedValue({ hub: { id: 'hub-1', name: 'Updated' } })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { updateHub: updateHubSpy } },
      })

      const res = await app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })

      expect(res.status).toBe(200)
      expect(updateHubSpy).toHaveBeenCalledWith('hub-1', { name: 'Updated' })
    })

    // A default materialised for an omitted key would reset the hub's zone and
    // move its whole shift roster (#1643 / #1054).
    it('does not hand the service a timezone the client did not send', async () => {
      const updateHubSpy = vi.fn().mockResolvedValue({ hub: { id: 'hub-1', name: 'Updated' } })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { updateHub: updateHubSpy } },
      })
      const patch = (body: unknown) => app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      await patch({ name: 'Updated' })
      expect(updateHubSpy.mock.calls[0][1]).not.toHaveProperty('timezone')

      await patch({ timezone: 'Asia/Kolkata' })
      expect(updateHubSpy.mock.calls[1][1]).toEqual({ timezone: 'Asia/Kolkata' })
    })

    it('returns 403 without system:manage-hubs permission', async () => {
      const { app } = createTestApp({ permissions: ['hubs:read'] })
      const res = await app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })
      expect(res.status).toBe(403)
    })

    // #1700: a bare catch turned the service's 404 into an unlogged 500.
    it('answers 404 when the hub does not exist (#1700)', async () => {
      const updateHubSpy = vi.fn().mockRejectedValue(new HubNotFoundError())
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { updateHub: updateHubSpy } },
      })

      const res = await app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })

      expect(res.status).toBe(404)
      expect((await res.json()).code).toBe('HUB_NOT_FOUND')
    })

    it('answers 500 for an unexpected store failure', async () => {
      const updateHubSpy = vi.fn().mockRejectedValue(new Error('connection reset'))
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: { hubs: { updateHub: updateHubSpy } },
      })

      const res = await app.request('/hubs/hub-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })

      expect(res.status).toBe(500)
      expect((await res.json()).error).toBe('Failed to update hub')
    })
  })

  // -------------------------------------------------------------------------
  // Membership is signed (#3133): no unsigned member write exists
  // -------------------------------------------------------------------------

  describe('membership routes', () => {
    it('has no unsigned member write: POST and DELETE /hubs/:hubId/members are gone', async () => {
      const { app } = createTestApp({ permissions: ['*'], hubId: 'hub-1' })
      const add = await app.request('/hubs/hub-1/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: 'b'.repeat(64), roleIds: ['role-volunteer'] }),
      })
      expect(add.status).toBe(404)
      const remove = await app.request(`/hubs/hub-1/members/${'b'.repeat(64)}`, { method: 'DELETE' })
      expect(remove.status).toBe(404)
    })
  })

  describe('GET /hubs/:hubId/pending-members', () => {
    it('lists the pending members for a caller who manages members', async () => {
      const members = [{ pubkey: 'b'.repeat(64), bundles: ['role-volunteer'], invitedBy: 'a'.repeat(64), createdAt: new Date().toISOString() }]
      const pendingMembers = vi.fn().mockResolvedValue(members)
      const { app } = createTestApp({ permissions: ['hubs:manage-members'], hubId: 'hub-1', serviceMock: { hubChain: { pendingMembers } } })
      const res = await app.request('/hubs/hub-1/pending-members')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ members })
      expect(pendingMembers).toHaveBeenCalledWith('hub-1')
    })

    it('refuses (403) a member who does not manage members', async () => {
      const pendingMembers = vi.fn()
      const { app } = createTestApp({ permissions: ['calls:answer'], hubId: 'hub-1', serviceMock: { hubChain: { pendingMembers } } })
      const res = await app.request('/hubs/hub-1/pending-members')
      expect(res.status).toBe(403)
      expect(pendingMembers).not.toHaveBeenCalled()
    })
  })

  describe('GET /hubs/:hubId/erased-members', () => {
    it('lists the erased members still on the chain for a caller who manages members', async () => {
      const departedAccountMembers = vi.fn().mockResolvedValue(['b'.repeat(64)])
      const { app } = createTestApp({ permissions: ['hubs:manage-members'], hubId: 'hub-1', serviceMock: { hubChain: { departedAccountMembers } } })
      const res = await app.request('/hubs/hub-1/erased-members')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ members: ['b'.repeat(64)] })
      expect(departedAccountMembers).toHaveBeenCalledWith('hub-1')
    })

    it('refuses (403) a member who does not manage members', async () => {
      const departedAccountMembers = vi.fn()
      const { app } = createTestApp({ permissions: ['calls:answer'], hubId: 'hub-1', serviceMock: { hubChain: { departedAccountMembers } } })
      expect((await app.request('/hubs/hub-1/erased-members')).status).toBe(403)
      expect(departedAccountMembers).not.toHaveBeenCalled()
    })
  })

  describe('DELETE /hubs/:hubId/pending-members/:pubkey', () => {
    it('rejects a pending member for a caller who manages members, and audits it', async () => {
      const rejectPending = vi.fn().mockResolvedValue(true)
      const { app, auditLogSpy } = createTestApp({ permissions: ['hubs:manage-members'], hubId: 'hub-1', serviceMock: { hubChain: { rejectPending } } })
      const res = await app.request(`/hubs/hub-1/pending-members/${'b'.repeat(64)}`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(rejectPending).toHaveBeenCalledWith('hub-1', 'b'.repeat(64))
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('answers 404 for someone who is not pending there', async () => {
      const { app } = createTestApp({ permissions: ['hubs:manage-members'], hubId: 'hub-1', serviceMock: { hubChain: { rejectPending: vi.fn().mockResolvedValue(false) } } })
      expect((await app.request(`/hubs/hub-1/pending-members/${'b'.repeat(64)}`, { method: 'DELETE' })).status).toBe(404)
    })

    it('refuses (403) a member who does not manage members', async () => {
      const rejectPending = vi.fn()
      const { app } = createTestApp({ permissions: ['calls:answer'], hubId: 'hub-1', serviceMock: { hubChain: { rejectPending } } })
      expect((await app.request(`/hubs/hub-1/pending-members/${'b'.repeat(64)}`, { method: 'DELETE' })).status).toBe(403)
      expect(rejectPending).not.toHaveBeenCalled()
    })
  })

  describe('GET /hubs/pending and /hubs/pending/:hubId/chain', () => {
    it('lists the hubs the caller waits in', async () => {
      const pending = [{ hubId: 'hub-1', hubName: 'Hub', bundles: ['role-volunteer'], anchor: { hub: 'hub-1', seq: 2, hash: 'c'.repeat(64) }, createdAt: new Date().toISOString() }]
      const pendingHubsOf = vi.fn().mockResolvedValue(pending)
      const { app } = createTestApp({ permissions: [], pubkey: 'd'.repeat(64), userHubRoles: [], serviceMock: { hubChain: { pendingHubsOf } } })
      const res = await app.request('/hubs/pending')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ pending })
      expect(pendingHubsOf).toHaveBeenCalledWith('d'.repeat(64))
    })

    it('serves the chain to a pending member of the hub', async () => {
      const page = { links: [], head: null, hasMore: false }
      const read = vi.fn().mockResolvedValue(page)
      const { app } = createTestApp({
        permissions: [], userHubRoles: [],
        serviceMock: { hubChain: { isPending: vi.fn().mockResolvedValue(true), read } },
      })
      const res = await app.request('/hubs/pending/hub-1/chain?from=1')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ hubId: 'hub-1', ...page })
    })

    it('serves nothing (404) to a caller who is not pending in that hub', async () => {
      const read = vi.fn()
      const { app } = createTestApp({
        permissions: [], userHubRoles: [],
        serviceMock: { hubChain: { isPending: vi.fn().mockResolvedValue(false), read } },
      })
      const res = await app.request('/hubs/pending/hub-1/chain')
      expect(res.status).toBe(404)
      expect(read).not.toHaveBeenCalled()
    })
  })

  describe('GET /hubs/:hubId/bundles', () => {
    it('names each hub-grantable bundle with its concrete permissions, never one with instance authority', async () => {
      const catalogVersion = vi.fn().mockResolvedValue(1)
      const { app } = createTestApp({ permissions: ['calls:answer'], hubId: 'hub-1', serviceMock: { hubChain: { catalogVersion } } })
      const res = await app.request('/hubs/hub-1/bundles')
      expect(res.status).toBe(200)
      const body = await res.json() as { bundles: Array<{ bundle: string; permissions: string[] }>; catalogVersion: number }
      const { bundles } = body
      expect(bundles.map(b => b.bundle)).toContain('role-volunteer')
      expect(bundles.map(b => b.bundle)).not.toContain('role-super-admin')
      for (const b of bundles) expect(b.permissions.some(p => p.includes('*'))).toBe(false)
      // Expanded at the version the hub's chain is at (#3648).
      expect(catalogVersion).toHaveBeenCalledWith('hub-1')
      expect(body.catalogVersion).toBe(1)
      const volunteer = DEFAULT_ROLES.find(r => r.id === 'role-volunteer')!.permissions
      expect(bundles.find(b => b.bundle === 'role-volunteer')!.permissions).toEqual(expandPermissions(volunteer, 1))
    })

    it('expands at a requested catalogue version without reading the chain, and refuses one newer than the server knows (#3648)', async () => {
      const catalogVersion = vi.fn().mockResolvedValue(1)
      const { app } = createTestApp({ permissions: ['calls:answer'], hubId: 'hub-1', serviceMock: { hubChain: { catalogVersion } } })
      const asked = await app.request(`/hubs/hub-1/bundles?catalogVersion=${CATALOG_VERSION}`)
      expect(asked.status).toBe(200)
      expect((await asked.json() as { catalogVersion: number }).catalogVersion).toBe(CATALOG_VERSION)
      expect(catalogVersion).not.toHaveBeenCalled()
      const tooNew = await app.request(`/hubs/hub-1/bundles?catalogVersion=${CATALOG_VERSION + 1}`)
      expect(tooNew.status).toBe(400)
    })
  })

  // -------------------------------------------------------------------------

  describe('DELETE /hubs/:hubId', () => {
    it('deletes a hub', async () => {
      const deleteHubSpy = vi.fn().mockResolvedValue({ ok: true })
      const getHubStorageCredentialsSpy = vi.fn().mockResolvedValue(undefined)
      const hubBlobs = { eraseForHub: vi.fn().mockResolvedValue(undefined) }
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: {
          hubs: {
            deleteHub: deleteHubSpy,
          },
          hubStorage: {
            getHubStorageCredentials: getHubStorageCredentialsSpy,
          },
          identity: { listUserFacts: vi.fn().mockResolvedValue({ users: [] }) },
          hubBlobs,
        },
      })

      const res = await app.request('/hubs/hub-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteHubSpy).toHaveBeenCalledWith('hub-1', hubBlobs, noProviderMedia, { beforeDrop: expect.any(Function) })
    })

    // #4013: what the hub held is held by no hub now. The instance's log says so,
    // as it does for every channel assignment; nothing is logged when it held nothing.
    it.each([
      ['what the hub held', { channels: ['telegram'], numbers: ['+15550100101'] }, [[{ deletedHubId: 'hub-1', channels: ['telegram'], numbers: ['+15550100101'] }, null]]],
      ['nothing, when the hub held nothing', undefined, []],
    ])('audits the release of %s', async (_what, released, logged) => {
      const { app, auditLogSpy } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: {
          hubs: { deleteHub: vi.fn().mockResolvedValue({ ok: true, ...(released ? { released } : {}) }) },
          hubStorage: { getHubStorageCredentials: vi.fn().mockResolvedValue(undefined) },
          identity: { listUserFacts: vi.fn().mockResolvedValue({ users: [] }) },
        },
      })

      expect((await app.request('/hubs/hub-1', { method: 'DELETE' })).status).toBe(200)
      expect(auditLogSpy.mock.calls.filter(([event]) => event === 'channelsReleasedByDeletedHub').map((call) => call.slice(2)))
        .toEqual(logged)
    })

    // #2338: the sealed recordings are deleted before ANYTHING is destroyed, and
    // a recording the object store refuses to delete refuses the deletion — with
    // the hub intact, an audit entry, and an incident for the provider managers.
    it('refuses the deletion, and reports it, when a stored call recording cannot be deleted', async () => {
      const getHubStorageCredentialsSpy = vi.fn().mockResolvedValue(undefined)
      const deleteHubSpy = vi.fn().mockResolvedValue({ ok: true })
      const signal = vi.fn().mockResolvedValue(undefined)
      const { app, auditLogSpy } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: {
          hubs: { deleteHub: deleteHubSpy }, hubStorage: { getHubStorageCredentials: getHubStorageCredentialsSpy },
          identity: { listUserFacts: vi.fn().mockResolvedValue({ users: [] }) },
          hubBlobs: {
            eraseForHub: vi.fn().mockRejectedValue(new SealedRecordingDeleteError('hub-1', [
              { callId: 'call-1', error: 'the server\'s copy of the recording could not be deleted: store down' },
            ])),
          },
          incidents: { signal },
        },
      })

      const res = await app.request('/hubs/hub-1', { method: 'DELETE' })
      expect(res.status).toBe(502)
      expect(((await res.json()) as { error: string }).error).toMatch(/store down/)
      expect(getHubStorageCredentialsSpy, 'nothing is destroyed once a recording survives').not.toHaveBeenCalled()
      expect(deleteHubSpy).not.toHaveBeenCalled()
      expect(auditLogSpy).toHaveBeenCalledWith(
        'callRecordingCopyDeleteFailed',
        expect.any(String),
        expect.objectContaining({ callId: 'call-1' }),
        'hub-1',
      )
      expect(signal).toHaveBeenCalledWith('hub-1', 'provider-media', 'delete_failed', 1)
    })

    // Deleting a hub strips its role from every member, so it is a
    // member-removal path: the roster is read BEFORE the hub goes, and each
    // member the deletion leaves roleless loses their SIP identity (#1540).
    it('reads the roster before deleting and revokes the roleless members', async () => {
      const order: string[] = []
      const listUserFactsSpy = vi.fn().mockImplementation(async () => {
        order.push('listUserFacts')
        return { users: [{ pubkey: 'member-1' }, { pubkey: 'member-2' }] }
      })
      const getUserInternalSpy = vi.fn().mockImplementation(async (pk: string) => {
        order.push(`getUserInternal:${pk}`)
        // member-1 belonged only to this hub; member-2 is still in hub-2.
        return pk === 'member-1'
          ? { pubkey: pk, roles: [], hubRoles: [] }
          : { pubkey: pk, roles: [], hubRoles: [{ hubId: 'hub-2', roleIds: ['role-test'] }] }
      })
      const getTelephonyProviderSpy = vi.fn().mockResolvedValue(null)
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: {
          hubs: {
            deleteHub: vi.fn().mockImplementation(async () => { order.push('deleteHub'); return { ok: true } }),
          },
          hubStorage: {
            getHubStorageCredentials: vi.fn().mockResolvedValue(undefined),
          },
          providerConfig: {
            getTelephonyProvider: getTelephonyProviderSpy,
          },
          identity: { listUserFacts: listUserFactsSpy, getUserInternal: getUserInternalSpy },
        },
      })

      expect((await app.request('/hubs/hub-1', { method: 'DELETE' })).status).toBe(200)
      expect(listUserFactsSpy).toHaveBeenCalledWith('hub-1')
      expect(order[0]).toBe('listUserFacts')
      expect(order[1]).toBe('deleteHub')
      // Only the member left with no hub role is checked against the PBX.
      expect(getTelephonyProviderSpy).toHaveBeenCalledTimes(1)
    })

    it('still deletes the hub when the roster cannot be read', async () => {
      const deleteHubSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: {
          hubs: {
            deleteHub: deleteHubSpy,
          },
          hubStorage: {
            getHubStorageCredentials: vi.fn().mockResolvedValue(undefined),
          },
          identity: { listUserFacts: vi.fn().mockRejectedValue(new Error('db down')) },
        },
      })
      expect((await app.request('/hubs/hub-1', { method: 'DELETE' })).status).toBe(200)
      expect(deleteHubSpy).toHaveBeenCalledWith('hub-1', expect.anything(), noProviderMedia, { beforeDrop: expect.any(Function) })
    })

    // #2364: storage teardown is irreversible, so it is handed to deleteHub as
    // `beforeDrop` — which runs only after the provider confirmed — rather
    // than run up front, where a refused deletion would already have lost it.
    it('defers storage teardown to deleteHub instead of running it first', async () => {
      const destroyHub = vi.fn().mockResolvedValue(undefined)
      const deleteHub = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        env: { STORAGE_MANAGER: { destroyHub } },
        serviceMock: {
          hubs: {
            deleteHub,
          },
          hubStorage: {
            getHubStorageCredentials: vi.fn().mockResolvedValue({ userName: 'hub-user' }),
          },
          identity: { listUserFacts: vi.fn().mockResolvedValue({ users: [] }) },
        },
      })
      expect((await app.request('/hubs/hub-1', { method: 'DELETE' })).status).toBe(200)
      expect(destroyHub).not.toHaveBeenCalled()
      const { beforeDrop } = deleteHub.mock.calls[0]![3] as { beforeDrop: () => Promise<void> }
      await beforeDrop()
      expect(destroyHub).toHaveBeenCalledWith('hub-1', 'hub-user')
    })

    it('answers 502 when the provider refuses to delete the hub\'s recordings', async () => {
      const { app } = createTestApp({
        permissions: ['system:manage-hubs'],
        serviceMock: {
          hubs: {
            deleteHub: vi.fn().mockRejectedValue(new ServiceError(502, 'Hub deletion refused: caller audio is still held')),
          },
          identity: { listUserFacts: vi.fn().mockResolvedValue({ users: [] }) },
        },
      })
      const res = await app.request('/hubs/hub-1', { method: 'DELETE' })
      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ error: 'Hub deletion refused: caller audio is still held' })
    })

    it('returns 403 without system:manage-hubs permission', async () => {
      const { app } = createTestApp({ permissions: ['hubs:read'] })
      const res = await app.request('/hubs/hub-1', { method: 'DELETE' })
      expect(res.status).toBe(403)
    })
  })
})
