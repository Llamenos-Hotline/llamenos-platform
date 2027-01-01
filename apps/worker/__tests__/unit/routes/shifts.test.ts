import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import shiftRoutes from '@worker/routes/shifts'
import { ServiceError } from '@worker/services/service-error'
import { hubGrantableRoleIds } from '@worker/lib/hub-admin'
import { boundToCatalog, DEFAULT_ROLES, expandPermissions, permissionGranted, resolveHubPermissions } from '@shared/permissions'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTestApp(opts: {
  permissions?: string[]
  /** The path hub; `null` is a request that did not arrive under /hubs/:hubId. */
  hubId?: string | null
  pubkey?: string
  serviceMock?: Record<string, unknown>
} = {}) {
  const {
    permissions = ['*'],
    hubId = 'hub-1',
    pubkey = 'a'.repeat(64),
    serviceMock = {},
  } = opts

  const services: Record<string, unknown> = {
    shifts: serviceMock.shifts || {},
    callSettings: serviceMock.callSettings || {},
    activeShifts: serviceMock.activeShifts || {},
    shiftAvailability: serviceMock.shiftAvailability || {},
    shiftOverrides: serviceMock.shiftOverrides || {},
    audit: serviceMock.audit || { log: vi.fn().mockResolvedValue(undefined) },
    identity: serviceMock.identity || {},
  }

  const app = new Hono<AppEnv>()
  // As apps/worker/app.ts: a ServiceError is its own status.
  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ error: err.message }, err.status as 400 | 422 | 503)
    throw err
  })

  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('services', services as unknown as AppEnv['Variables']['services'])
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
    if (hubId !== null) {
      c.set('hubId', hubId)
    }
    await next()
  })

  app.route('/shifts', shiftRoutes)

  return { app }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('a version-1 hub admin keeps the shift capabilities shifts:* already granted', () => {
  const allRoles = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '', updatedAt: '' }))
  const permissions = resolveHubPermissions([], [{
    hubId: 'hub-1', roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': 1 },
  }], allRoles, 'hub-1')

  it('resolves both formerly uncatalogued ids without expanding new v1 bundles to include them', () => {
    expect(permissionGranted(permissions, 'shifts:manage')).toBe(true)
    expect(permissionGranted(permissions, 'shifts:read-availability')).toBe(true)
    expect(expandPermissions(['shifts:*'], 1)).not.toContain('shifts:manage')
    expect(expandPermissions(['shifts:*'], 1)).not.toContain('shifts:read-availability')
  })

  it('offers both ids for signing when a custom v1 role names them, so the bundle must declare what it confers', () => {
    const explicit = ['shifts:manage', 'shifts:read-availability']
    expect(expandPermissions(explicit, 1)).toEqual(explicit)
    expect(boundToCatalog(explicit, 1)).toEqual(explicit)

    const customRole = { id: 'role-custom-shift-coordinator', permissions: explicit, hubId: null }
    const grantable = (permissions: string[]) => hubGrantableRoleIds(
      [customRole.id], [customRole], 'hub-1', new Map([[customRole.id, { permissions, catalogVersion: 1 }]]),
    )
    expect(grantable(explicit)).toEqual([customRole.id])
    // A bundle that omits either, or declares nothing, drops the role.
    expect(grantable(['shifts:manage'])).toEqual([])
    expect(grantable(['shifts:read-availability'])).toEqual([])
    expect(grantable([])).toEqual([])
  })

  it('lists who is clocked in', async () => {
    const listActiveByHub = vi.fn().mockResolvedValue({ activeShifts: [] })
    const { app } = createTestApp({ permissions, serviceMock: { activeShifts: { listActiveByHub } } })
    expect((await app.request('/shifts/active')).status).toBe(200)
    expect(listActiveByHub).toHaveBeenCalledWith('hub-1')
  })

  it('lists availability blocks and their reasons', async () => {
    const listByDateRange = vi.fn().mockResolvedValue({ blocks: [] })
    const { app } = createTestApp({ permissions, serviceMock: { shiftAvailability: { listByDateRange } } })
    expect((await app.request('/shifts/availability?from=2026-07-01&to=2026-07-31')).status).toBe(200)
    expect(listByDateRange).toHaveBeenCalledWith('hub-1', '2026-07-01', '2026-07-31')
  })

  it('removes another user\'s availability block', async () => {
    const deleteBlock = vi.fn().mockResolvedValue({ ok: true })
    const get = vi.fn().mockResolvedValue({ userPubkey: 'b'.repeat(64) })
    const { app } = createTestApp({ permissions, serviceMock: { shiftAvailability: { get, delete: deleteBlock } } })
    expect((await app.request('/shifts/availability/blk-1', { method: 'DELETE' })).status).toBe(200)
    expect(deleteBlock).toHaveBeenCalledWith('hub-1', 'blk-1')
  })

  it('passes the manager authority to the service when editing another user\'s shift', async () => {
    const update = vi.fn().mockResolvedValue({
      id: 's1', encryptedName: 'Evening', startTime: '18:00', endTime: '21:00', days: [1, 2],
      ringGroupId: null, userPubkeys: [], createdAt: new Date().toISOString(),
    })
    const { app } = createTestApp({ permissions, serviceMock: { shifts: { update } } })
    const res = await app.request('/shifts/s1', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ encryptedName: 'Evening' }),
    })
    expect(res.status).toBe(200)
    const caller = update.mock.calls[0][3] as { permissions: string[] }
    expect(permissionGranted(caller.permissions, 'shifts:manage')).toBe(true)
  })
})

describe('shifts routes', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // -------------------------------------------------------------------------
  // GET /shifts/my-status — Any authenticated user
  // -------------------------------------------------------------------------

  describe('GET /shifts/my-status', () => {
    it('returns shift status for current user', async () => {
      const getMyStatusSpy = vi.fn().mockResolvedValue({
        onShift: true,
        currentShift: { id: 's1', encryptedName: 'Morning', startTime: '09:00', endTime: '12:00' },
        nextShift: null,
      })
      const { app } = createTestApp({
        permissions: ['shifts:read-own'],
        hubId: 'hub-1',
        serviceMock: {
          shifts: { getMyStatus: getMyStatusSpy },
          activeShifts: { getActive: vi.fn().mockResolvedValue(null) },
        },
      })

      const res = await app.request('/shifts/my-status')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.onShift).toBe(true)
      expect(getMyStatusSpy).toHaveBeenCalledWith('hub-1', 'a'.repeat(64))
    })

    // #2108: scheduled is not the same as being a ring target. The dashboard
    // derives "Ready for calls" from onShift AND clockedIn, so the route must
    // report the volunteer's own clock-in, read from the active_shifts row.
    const startedAt = new Date('2026-10-24T17:12:46.783Z')
    it.each([
      ['has an active_shifts row', { pubkey: 'a'.repeat(64), hubId: 'hub-1', startedAt }, true, startedAt.toISOString()],
      ['has no active_shifts row', null, false, null],
    ])('reports clockedIn from the active_shifts row (%s)', async (_label, row, expected, expectedAt) => {
      const getActiveSpy = vi.fn().mockResolvedValue(row)
      const { app } = createTestApp({
        permissions: ['shifts:read-own'],
        hubId: 'hub-1',
        serviceMock: {
          shifts: {
            getMyStatus: vi.fn().mockResolvedValue({ onShift: true, currentShift: null, nextShift: null }),
          },
          activeShifts: { getActive: getActiveSpy },
        },
      })

      const res = await app.request('/shifts/my-status')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.onShift).toBe(true)
      expect(json.clockedIn).toBe(expected)
      expect(json.clockedInAt).toBe(expectedAt)
      expect(getActiveSpy).toHaveBeenCalledWith('a'.repeat(64), 'hub-1')
    })

    it('has no hubless form: with no path hub it is a 404 and reads nothing (#2461)', async () => {
      const getMyStatusSpy = vi.fn()
      const getActiveSpy = vi.fn()
      const { app } = createTestApp({
        permissions: ['*'],
        hubId: null,
        serviceMock: {
          shifts: { getMyStatus: getMyStatusSpy },
          activeShifts: { getActive: getActiveSpy },
        },
      })

      const res = await app.request('/shifts/my-status')
      expect(res.status).toBe(404)
      expect(getMyStatusSpy).not.toHaveBeenCalled()
      expect(getActiveSpy).not.toHaveBeenCalled()
    })
  })

  // -------------------------------------------------------------------------
  // GET /shifts/fallback — Permission-gated
  // -------------------------------------------------------------------------

  describe('GET /shifts/fallback', () => {
    it('returns fallback group config', async () => {
      const getFallbackGroupSpy = vi.fn().mockResolvedValue({
        userPubkeys: ['b'.repeat(64), 'c'.repeat(64)],
      })
      const { app } = createTestApp({
        permissions: ['shifts:manage-fallback'],
        hubId: 'hub-1',
        serviceMock: { callSettings: { getFallbackGroup: getFallbackGroupSpy } },
      })

      const res = await app.request('/shifts/fallback')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.userPubkeys).toEqual(['b'.repeat(64), 'c'.repeat(64)])
      expect(getFallbackGroupSpy).toHaveBeenCalledWith('hub-1')
    })

    it('requires shifts:manage-fallback permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/fallback')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // PUT /shifts/fallback — Permission-gated
  // -------------------------------------------------------------------------

  describe('PUT /shifts/fallback', () => {
    it('updates fallback group config', async () => {
      const setFallbackGroupSpy = vi.fn().mockResolvedValue({
        userPubkeys: ['d'.repeat(64), 'e'.repeat(64)],
      })
      const { app } = createTestApp({
        permissions: ['shifts:manage-fallback'],
        hubId: 'hub-1',
        serviceMock: { callSettings: { setFallbackGroup: setFallbackGroupSpy } },
      })

      const res = await app.request('/shifts/fallback', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userPubkeys: ['d'.repeat(64), 'e'.repeat(64)] }),
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.userPubkeys).toEqual(['d'.repeat(64), 'e'.repeat(64)])
      expect(setFallbackGroupSpy).toHaveBeenCalledWith({ userPubkeys: ['d'.repeat(64), 'e'.repeat(64)] }, 'hub-1')
    })

    it('requires shifts:manage-fallback permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/fallback', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userPubkeys: ['d'.repeat(64)] }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // There is no unscoped fallback group (#2460, #2461)
  // -------------------------------------------------------------------------

  describe('/shifts/fallback with no hub', () => {
    // The instance-wide group rang only calls that belonged to no hub; such
    // calls are refused now (#2460), and the router is hub-only (#2461).
    it('GET is 404 and reads nothing', async () => {
      const getFallbackGroupSpy = vi.fn()
      const { app } = createTestApp({
        permissions: ['shifts:manage-fallback'],
        hubId: null,
        serviceMock: { callSettings: { getFallbackGroup: getFallbackGroupSpy } },
      })
      const res = await app.request('/shifts/fallback')
      expect(res.status).toBe(404)
      expect(getFallbackGroupSpy).not.toHaveBeenCalled()
    })

    it('PUT is 404 and writes nothing', async () => {
      const setFallbackGroupSpy = vi.fn()
      const { app } = createTestApp({
        permissions: ['shifts:manage-fallback'],
        hubId: null,
        serviceMock: { callSettings: { setFallbackGroup: setFallbackGroupSpy } },
      })
      const res = await app.request('/shifts/fallback', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userPubkeys: ['d'.repeat(64)] }),
      })
      expect(res.status).toBe(404)
      expect(setFallbackGroupSpy).not.toHaveBeenCalled()
    })
  })

  // -------------------------------------------------------------------------
  // GET /shifts — List (via entity-router)
  // -------------------------------------------------------------------------

  describe('GET /shifts', () => {
    it('lists shifts', async () => {
      const listSpy = vi.fn().mockResolvedValue({
        shifts: [{ id: 's1', encryptedName: 'Morning', startTime: '09:00', endTime: '12:00', days: [1, 2, 3], userPubkeys: ['b'.repeat(64)], ringGroupId: null, createdAt: new Date().toISOString() }],
      })
      const { app } = createTestApp({
        permissions: ['shifts:read'],
        hubId: 'hub-1',
        serviceMock: { shifts: { list: listSpy } },
      })

      const res = await app.request('/shifts')
      expect(res.status).toBe(200)
      const json = await res.json() as { shifts: Array<{ userPubkeys: string[] }> }
      expect(json.shifts).toHaveLength(1)
      // The other half of the #1342 decision: `shifts:read` is "view all
      // shifts, including who is on each roster", so the roster must come
      // back whole — the narrowing below must not leak into this path.
      expect(json.shifts[0].userPubkeys).toEqual(['b'.repeat(64)])
      expect(listSpy).toHaveBeenCalledWith('hub-1')
    })

    it('narrows each roster to the caller for shifts:read-own', async () => {
      const self = 'a'.repeat(64)
      const other = 'b'.repeat(64)
      const listSpy = vi.fn().mockResolvedValue({
        shifts: [
          { id: 's1', encryptedName: 'Morning', startTime: '09:00', endTime: '12:00', days: [1], userPubkeys: [other, self], ringGroupId: null, createdBy: self, createdAt: new Date().toISOString() },
          { id: 's2', encryptedName: 'Evening', startTime: '18:00', endTime: '22:00', days: [1], userPubkeys: [other], ringGroupId: null, createdBy: other, createdAt: new Date().toISOString() },
        ],
      })
      const { app } = createTestApp({
        permissions: ['shifts:read-own'],
        hubId: 'hub-1',
        serviceMock: { shifts: { list: listSpy } },
      })

      const res = await app.request('/shifts')
      expect(res.status).toBe(200)
      const json = await res.json() as { shifts: Array<{ id: string; userPubkeys: string[]; createdBy: string | null }> }
      // Neither who else is on a shift nor who else made it.
      expect(json.shifts.map(s => [s.id, s.userPubkeys, s.createdBy])).toEqual([['s1', [self], self], ['s2', [], null]])
    })

    it('requires shifts:read or shifts:read-own — an unrelated permission is refused', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/shifts')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // DELETE /shifts/availability/:id — self-service unless shifts:manage
  // -------------------------------------------------------------------------

  describe('DELETE /shifts/availability/:id', () => {
    const block = (userPubkey: string) => ({
      id: 'blk-1', hubId: 'hub-1', userPubkey, startDate: '2026-09-01', endDate: '2026-09-07',
      encryptedReason: null, reasonEnvelopes: null, createdAt: new Date(),
    })

    it('deletes the caller\'s own block', async () => {
      const deleteSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability'],
        hubId: 'hub-1',
        serviceMock: { shiftAvailability: { get: vi.fn().mockResolvedValue(block('a'.repeat(64))), delete: deleteSpy } },
      })

      const res = await app.request('/shifts/availability/blk-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteSpy).toHaveBeenCalledWith('hub-1', 'blk-1')
    })

    it('reports another user\'s block as not found and leaves it in place', async () => {
      const deleteSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability'],
        hubId: 'hub-1',
        serviceMock: { shiftAvailability: { get: vi.fn().mockResolvedValue(block('b'.repeat(64))), delete: deleteSpy } },
      })

      const res = await app.request('/shifts/availability/blk-1', { method: 'DELETE' })
      expect(res.status).toBe(404)
      expect(deleteSpy).not.toHaveBeenCalled()
    })

    it('lets shifts:manage delete any user\'s block', async () => {
      const deleteSpy = vi.fn().mockResolvedValue({ ok: true })
      const getSpy = vi.fn().mockResolvedValue(block('b'.repeat(64)))
      const { app } = createTestApp({
        permissions: ['shifts:set-availability', 'shifts:manage'],
        hubId: 'hub-1',
        serviceMock: { shiftAvailability: { get: getSpy, delete: deleteSpy } },
      })

      const res = await app.request('/shifts/availability/blk-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteSpy).toHaveBeenCalledWith('hub-1', 'blk-1')
    })

    // A role granted `shifts:manage` by name need not also hold the
    // self-service permission: the manager is not removing a block of their own.
    it('lets shifts:manage alone delete another user\'s block', async () => {
      const deleteSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['shifts:manage'],
        serviceMock: { shiftAvailability: { delete: deleteSpy } },
      })

      const res = await app.request('/shifts/availability/blk-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteSpy).toHaveBeenCalledWith('hub-1', 'blk-1')
    })

    it('refuses a caller holding neither', async () => {
      const deleteSpy = vi.fn()
      const { app } = createTestApp({
        permissions: ['shifts:read', 'shifts:read-availability'],
        serviceMock: { shiftAvailability: { delete: deleteSpy } },
      })

      const res = await app.request('/shifts/availability/blk-1', { method: 'DELETE' })
      expect(res.status).toBe(403)
      expect(deleteSpy).not.toHaveBeenCalled()
    })
  })

  // -------------------------------------------------------------------------
  // GET /shifts/availability — everyone's blocks, reasons included (#2821)
  // -------------------------------------------------------------------------

  describe('GET /shifts/availability', () => {
    const list = () => vi.fn().mockResolvedValue({ blocks: [] })
    const url = '/shifts/availability?from=2026-07-01&to=2026-07-31'

    it.each(['shifts:read-availability', 'shifts:*'])('lists the hub\'s blocks for %s', async (permission) => {
      const listByDateRange = list()
      const { app } = createTestApp({ permissions: [permission], serviceMock: { shiftAvailability: { listByDateRange } } })
      const res = await app.request(url)
      expect(res.status).toBe(200)
      expect(listByDateRange).toHaveBeenCalledWith('hub-1', '2026-07-01', '2026-07-31')
    })

    // The reader set of a sealed reason is `shifts:read-availability`, so no
    // other permission may list the blocks — not even the one that removes them.
    it.each(['shifts:read', 'shifts:set-availability', 'shifts:manage', 'shifts:manage-overrides'])(
      'refuses %s', async (permission) => {
        const listByDateRange = list()
        const { app } = createTestApp({ permissions: [permission], serviceMock: { shiftAvailability: { listByDateRange } } })
        const res = await app.request(url)
        expect(res.status).toBe(403)
        expect(listByDateRange).not.toHaveBeenCalled()
      },
    )
  })

  // -------------------------------------------------------------------------
  // Shift overrides — an override changes who is rung on a date, so making and
  // removing one are both recorded in the hub's audit log (#2575)
  // -------------------------------------------------------------------------

  describe('shift override audit', () => {
    const override = {
      id: 'ov-1', hubId: 'hub-1', shiftId: 'shift-1', date: '2026-07-04', type: 'cancel',
      userPubkeys: null, encryptedNote: null, noteEnvelopes: null, createdBy: 'a'.repeat(64), createdAt: new Date(),
    }

    it('records the override it created, without its note', async () => {
      const auditLog = vi.fn().mockResolvedValue(undefined)
      const { app } = createTestApp({
        permissions: ['shifts:manage-overrides'],
        hubId: 'hub-1',
        serviceMock: {
          shiftOverrides: { create: vi.fn().mockResolvedValue(override) },
          audit: { log: auditLog },
        },
      })

      const res = await app.request('/shifts/overrides', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), date: '2026-07-04', type: 'cancel', shiftId: 'shift-1' }),
      })
      expect(res.status).toBe(200)
      expect(auditLog).toHaveBeenCalledOnce()
      expect(auditLog).toHaveBeenCalledWith(
        'shiftOverrideCreated',
        'a'.repeat(64),
        { overrideId: 'ov-1', shiftId: 'shift-1', date: '2026-07-04', type: 'cancel' },
        'hub-1',
      )
    })

    it('records the override it deleted: which one, its date and its kind', async () => {
      const auditLog = vi.fn().mockResolvedValue(undefined)
      const deleteSpy = vi.fn().mockResolvedValue(override)
      const { app } = createTestApp({
        permissions: ['shifts:manage-overrides'],
        hubId: 'hub-1',
        serviceMock: { shiftOverrides: { delete: deleteSpy }, audit: { log: auditLog } },
      })

      const res = await app.request('/shifts/overrides/ov-1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteSpy).toHaveBeenCalledWith('hub-1', 'ov-1')
      expect(auditLog).toHaveBeenCalledWith(
        'shiftOverrideDeleted',
        'a'.repeat(64),
        { overrideId: 'ov-1', shiftId: 'shift-1', date: '2026-07-04', type: 'cancel' },
        'hub-1',
      )
    })
  })

  // -------------------------------------------------------------------------
  // Sealed free text (#2777, #2778): a reason or note is a ciphertext plus its
  // reader envelopes, never a string, and no admin-unreadable set is stored
  // -------------------------------------------------------------------------

  describe('sealed availability reasons and override notes', () => {
    const ADMIN = 'ad'.repeat(32)
    const MEMBER = 'be'.repeat(32)
    const envelope = (pubkey: string) => ({ pubkey, enc: 'e1'.repeat(32), ct: 'c7'.repeat(48) })
    const sealed = (readers: string[]) => ({ encryptedContent: 'f0'.repeat(40), envelopes: readers.map(envelope) })
    const identity = { listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([ADMIN]) }
    const post = (app: Hono<AppEnv>, path: string, body: unknown) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, {})
    const block = {
      id: 'blk-1', hubId: 'hub-1', userPubkey: 'a'.repeat(64), startDate: '2026-09-01', endDate: '2026-09-02',
      createdAt: new Date(),
    }
    const blockBody = { id: crypto.randomUUID(), startDate: '2026-09-01', endDate: '2026-09-02' }
    const overrideBody = { id: crypto.randomUUID(), date: '2026-07-04', type: 'cancel' }
    const overrideRow = {
      id: 'ov-1', hubId: 'hub-1', shiftId: null, date: '2026-07-04', type: 'cancel', userPubkeys: null,
      createdBy: 'a'.repeat(64), createdAt: new Date(),
    }

    it('refuses an availability reason sent as the typed text', async () => {
      const create = vi.fn()
      const { app } = createTestApp({ permissions: ['shifts:set-availability'], serviceMock: { shiftAvailability: { create }, identity } })
      const res = await post(app, '/shifts/availability', { ...blockBody, encryptedReason: 'medical appointment' })
      expect(res.status).toBe(400)
      expect(create).not.toHaveBeenCalled()
    })

    it('refuses an override note sent as the typed text', async () => {
      const create = vi.fn()
      const { app } = createTestApp({ permissions: ['shifts:manage-overrides'], serviceMock: { shiftOverrides: { create }, identity } })
      const res = await post(app, '/shifts/overrides', { ...overrideBody, encryptedNote: 'Ana covers, Ben is in court' })
      expect(res.status).toBe(400)
      expect(create).not.toHaveBeenCalled()
    })

    it('refuses a sealed reason no admin of the hub can open', async () => {
      const create = vi.fn()
      const { app } = createTestApp({ permissions: ['shifts:set-availability'], serviceMock: { shiftAvailability: { create }, identity } })
      const res = await post(app, '/shifts/availability', { ...blockBody, encryptedReason: sealed([MEMBER]) })
      expect(res.status).toBe(422)
      expect(create).not.toHaveBeenCalled()
      expect(identity.listAdminEnvelopeRecipients).toHaveBeenCalledWith(undefined, 'hub-1')
    })

    it('refuses a sealed note no admin of the hub can open', async () => {
      const create = vi.fn()
      const { app } = createTestApp({ permissions: ['shifts:manage-overrides'], serviceMock: { shiftOverrides: { create }, identity } })
      const res = await post(app, '/shifts/overrides', { ...overrideBody, encryptedNote: sealed([MEMBER]) })
      expect(res.status).toBe(422)
      expect(create).not.toHaveBeenCalled()
    })

    it('stores a reason an admin can open and returns it as the same sealed object', async () => {
      const reason = sealed([MEMBER, ADMIN])
      const create = vi.fn().mockResolvedValue({ ...block, encryptedReason: reason.encryptedContent, reasonEnvelopes: reason.envelopes })
      const { app } = createTestApp({ permissions: ['shifts:set-availability'], serviceMock: { shiftAvailability: { create }, identity } })
      const res = await post(app, '/shifts/availability', { ...blockBody, encryptedReason: reason })
      expect(res.status).toBe(200)
      expect(create).toHaveBeenCalledWith('hub-1', expect.objectContaining({ encryptedReason: reason }))
      const json = await res.json() as Record<string, unknown>
      expect(json.encryptedReason).toEqual(reason)
      expect(json).not.toHaveProperty('reasonEnvelopes')
    })

    it('stores a note an admin can open, and keeps it out of the audit entry', async () => {
      const note = sealed([ADMIN])
      const auditLog = vi.fn().mockResolvedValue(undefined)
      const create = vi.fn().mockResolvedValue({ ...overrideRow, encryptedNote: note.encryptedContent, noteEnvelopes: note.envelopes })
      const { app } = createTestApp({
        permissions: ['shifts:manage-overrides'],
        serviceMock: { shiftOverrides: { create }, identity, audit: { log: auditLog } },
      })
      const res = await post(app, '/shifts/overrides', { ...overrideBody, encryptedNote: note })
      expect(res.status).toBe(200)
      expect(create).toHaveBeenCalledWith('hub-1', expect.objectContaining({ encryptedNote: note }))
      expect((await res.json() as Record<string, unknown>).encryptedNote).toEqual(note)
      expect(JSON.stringify(auditLog.mock.calls)).not.toContain(note.encryptedContent)
    })

    it('a block or override without free text needs no admin check', async () => {
      const listAdmins = vi.fn()
      const createBlock = vi.fn().mockResolvedValue({ ...block, encryptedReason: null, reasonEnvelopes: null })
      const createOverride = vi.fn().mockResolvedValue({ ...overrideRow, encryptedNote: null, noteEnvelopes: null })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability', 'shifts:manage-overrides'],
        serviceMock: {
          shiftAvailability: { create: createBlock },
          shiftOverrides: { create: createOverride },
          identity: { listAdminEnvelopeRecipients: listAdmins },
        },
      })
      const blockRes = await post(app, '/shifts/availability', blockBody)
      expect(blockRes.status).toBe(200)
      expect((await blockRes.json() as Record<string, unknown>).encryptedReason).toBeNull()
      const overrideRes = await post(app, '/shifts/overrides', overrideBody)
      expect(overrideRes.status).toBe(200)
      expect((await overrideRes.json() as Record<string, unknown>).encryptedNote).toBeNull()
      expect(listAdmins).not.toHaveBeenCalled()
    })

    it('lists a row whose ciphertext has lost its envelopes as having no note', async () => {
      const list = vi.fn().mockResolvedValue({ overrides: [{ ...overrideRow, encryptedNote: 'f0'.repeat(40), noteEnvelopes: null }] })
      const { app } = createTestApp({ permissions: ['shifts:manage-overrides'], serviceMock: { shiftOverrides: { listByDateRange: list } } })
      const res = await app.request('/shifts/overrides?from=2026-07-01&to=2026-07-31', {}, {})
      expect(res.status).toBe(200)
      const json = await res.json() as { overrides: Array<Record<string, unknown>> }
      expect(json.overrides[0].encryptedNote).toBeNull()
    })
  })

  // -------------------------------------------------------------------------
  // POST /shifts — Create (via entity-router)
  // -------------------------------------------------------------------------

  describe('POST /shifts', () => {
    it('creates a shift', async () => {
      const createSpy = vi.fn().mockResolvedValue({
        id: 's1',
        encryptedName: 'Morning',
        startTime: '09:00',
        endTime: '12:00',
        days: [1, 2, 3],
        ringGroupId: null,
        userPubkeys: ['b'.repeat(64)],
        createdAt: new Date().toISOString(),
      })
      const { app } = createTestApp({
        permissions: ['shifts:create'],
        hubId: 'hub-1',
        serviceMock: { shifts: { list: vi.fn(), create: createSpy } },
      })

      const res = await app.request('/shifts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '550e8400-e29b-41d4-a716-446655440000', encryptedName: 'Morning', startTime: '09:00', endTime: '12:00', days: [1, 2, 3], userPubkeys: ['b'.repeat(64)] }),
      })

      expect(res.status).toBe(201)
      expect(createSpy).toHaveBeenCalledWith('hub-1', { id: '550e8400-e29b-41d4-a716-446655440000', encryptedName: 'Morning', startTime: '09:00', endTime: '12:00', days: [1, 2, 3], ringGroupId: null, userPubkeys: ['b'.repeat(64)] }, expect.objectContaining({ callerPubkey: expect.any(String), permissions: expect.any(Array) }))
    })

    it('requires shifts:create permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '550e8400-e29b-41d4-a716-446655440000', encryptedName: 'Morning', startTime: '09:00', endTime: '12:00', days: [1, 2, 3], userPubkeys: ['b'.repeat(64)] }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // PATCH /shifts/:id — Update (via entity-router)
  // -------------------------------------------------------------------------

  describe('PATCH /shifts/:id', () => {
    it('updates a shift', async () => {
      const updateSpy = vi.fn().mockResolvedValue({
        id: 's1',
        encryptedName: 'Evening',
        startTime: '18:00',
        endTime: '21:00',
        days: [1, 2],
        ringGroupId: null,
        userPubkeys: ['b'.repeat(64)],
        createdAt: new Date().toISOString(),
      })
      const { app } = createTestApp({
        permissions: ['shifts:update'],
        hubId: 'hub-1',
        serviceMock: { shifts: { list: vi.fn(), update: updateSpy } },
      })

      const res = await app.request('/shifts/s1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ encryptedName: 'Evening' }),
      })

      expect(res.status).toBe(200)
      expect(updateSpy).toHaveBeenCalledWith('hub-1', 's1', { encryptedName: 'Evening' }, expect.objectContaining({ callerPubkey: expect.any(String), permissions: expect.any(Array) }))
    })

    it('requires shifts:update permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/s1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ encryptedName: 'Evening' }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // DELETE /shifts/:id — Delete (via entity-router)
  // -------------------------------------------------------------------------

  describe('DELETE /shifts/:id', () => {
    it('deletes a shift', async () => {
      const deleteSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['shifts:delete'],
        hubId: 'hub-1',
        serviceMock: { shifts: { list: vi.fn(), delete: deleteSpy } },
      })

      const res = await app.request('/shifts/s1', { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(deleteSpy).toHaveBeenCalledWith('hub-1', 's1', expect.objectContaining({ callerPubkey: expect.any(String), permissions: expect.any(Array) }))
    })

    it('requires shifts:delete permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/s1', { method: 'DELETE' })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /shifts/clock-in — Clock in to active roster
  // -------------------------------------------------------------------------

  describe('POST /shifts/clock-in', () => {
    it('clocks in a volunteer and returns { ok: true }', async () => {
      const now = new Date()
      const clockInSpy = vi.fn().mockResolvedValue({
        pubkey: 'a'.repeat(64),
        hubId: 'hub-1',
        startedAt: now,
        lastHeartbeat: now,
      })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability'],
        hubId: 'hub-1',
        serviceMock: { activeShifts: { clockIn: clockInSpy } },
      })

      const res = await app.request('/shifts/clock-in', { method: 'POST' })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json).toEqual({ ok: true })
      expect(clockInSpy).toHaveBeenCalledWith('a'.repeat(64), 'hub-1')
    })

    it('clock-in is idempotent — already-clocked-in volunteer still returns { ok: true }', async () => {
      const now = new Date()
      // clockIn is an upsert; calling it again just updates lastHeartbeat
      const clockInSpy = vi.fn().mockResolvedValue({
        pubkey: 'a'.repeat(64),
        hubId: 'hub-1',
        startedAt: now,
        lastHeartbeat: now,
      })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability'],
        hubId: 'hub-1',
        serviceMock: { activeShifts: { clockIn: clockInSpy } },
      })

      // First call
      await app.request('/shifts/clock-in', { method: 'POST' })
      // Second call — should succeed again (upsert semantics)
      const res = await app.request('/shifts/clock-in', { method: 'POST' })
      expect(res.status).toBe(200)
      expect((await res.json())).toEqual({ ok: true })
      expect(clockInSpy).toHaveBeenCalledTimes(2)
    })

    it('requires shifts:set-availability permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/clock-in', { method: 'POST' })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /shifts/clock-out — Clock out of active roster
  // -------------------------------------------------------------------------

  describe('POST /shifts/clock-out', () => {
    it('clocks out a clocked-in volunteer and returns { ok: true }', async () => {
      const clockOutSpy = vi.fn().mockResolvedValue({ ok: true })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability'],
        hubId: 'hub-1',
        serviceMock: { activeShifts: { clockOut: clockOutSpy } },
      })

      const res = await app.request('/shifts/clock-out', { method: 'POST' })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json).toEqual({ ok: true })
      expect(clockOutSpy).toHaveBeenCalledWith('a'.repeat(64), 'hub-1')
    })

    it('requires shifts:set-availability permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/clock-out', { method: 'POST' })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /shifts/heartbeat — Liveness heartbeat while clocked in
  // -------------------------------------------------------------------------

  describe('POST /shifts/heartbeat', () => {
    it('records heartbeat for a clocked-in volunteer and returns { ok: true }', async () => {
      const now = new Date()
      const heartbeatSpy = vi.fn().mockResolvedValue({
        pubkey: 'a'.repeat(64),
        hubId: 'hub-1',
        startedAt: now,
        lastHeartbeat: now,
      })
      const { app } = createTestApp({
        permissions: ['shifts:set-availability'],
        hubId: 'hub-1',
        serviceMock: { activeShifts: { heartbeat: heartbeatSpy } },
      })

      const res = await app.request('/shifts/heartbeat', { method: 'POST' })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json).toEqual({ ok: true })
      expect(heartbeatSpy).toHaveBeenCalledWith('a'.repeat(64), 'hub-1')
    })

    it('requires shifts:set-availability permission', async () => {
      const { app } = createTestApp({ permissions: ['shifts:read'] })
      const res = await app.request('/shifts/heartbeat', { method: 'POST' })
      expect(res.status).toBe(403)
    })
  })
})
