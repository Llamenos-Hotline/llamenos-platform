import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import banRoutes from '@worker/routes/bans'
import { banHash } from '@worker/lib/crypto'
import { hubScope } from '@shared/owner-scope'
import { ServiceError } from '@worker/services/service-error'

const TEST_BAN_HASH_KEY = 'b'.repeat(64)

// A hub ban's reason is the client's sealed note, never text (#2191).
const ADMIN = 'ad'.repeat(32)
const MEMBER = 'be'.repeat(32)
const envelope = (pubkey: string) => ({ pubkey, enc: 'e1'.repeat(32), ct: 'c7'.repeat(48) })
const sealed = (readers: string[]) => ({ encryptedContent: 'f0'.repeat(40), envelopes: readers.map(envelope) })

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTestApp(opts: {
  permissions?: string[]
  /** The path hub. `null` mounts the router with no hub, which it must refuse (#2463). */
  hubId?: string | null
  pubkey?: string
  serviceMock?: Record<string, unknown>
  auditLogSpy?: ReturnType<typeof vi.fn>
} = {}) {
  const {
    permissions = ['*'],
    hubId = 'hub-1',
    pubkey = 'a'.repeat(64),
    serviceMock = {},
    auditLogSpy = vi.fn().mockResolvedValue(undefined),
  } = opts

  const mockAuditService = { log: auditLogSpy }

  const services: Record<string, unknown> = {
    records: serviceMock.records || {},
    identity: serviceMock.identity || { listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([ADMIN]) },
    audit: mockAuditService,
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
    c.env = {
      HMAC_SECRET: 'a'.repeat(64),
      BAN_HASH_KEY: TEST_BAN_HASH_KEY,
    } as unknown as AppEnv['Bindings']
    await next()
  })

  app.route('/bans', banRoutes)

  return { app, auditLogSpy }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('bans routes', () => {
  // -------------------------------------------------------------------------
  // No hub, no list (#2463)
  // -------------------------------------------------------------------------

  describe('outside a hub', () => {
    // Before #2463 this router was also mounted with no hub, and a missing hub meant
    // the PLATFORM list, reachable with the hub permissions. Every endpoint must now
    // refuse, even for '*', and never reach the service.
    const requests: Array<[string, string, unknown?]> = [
      ['GET', '/bans'],
      ['POST', '/bans', { phone: '+12125551234' }],
      ['POST', '/bans/bulk', { phones: ['+12125551234'] }],
      ['DELETE', `/bans/${'f'.repeat(64)}`],
    ]
    for (const [method, path, body] of requests) {
      it(`${method} ${path} is 404 and touches no ban list`, async () => {
        const records = {
          listBans: vi.fn(), addBan: vi.fn(), bulkAddBans: vi.fn(), removeBan: vi.fn(),
        }
        const { app, auditLogSpy } = createTestApp({ hubId: null, permissions: ['*'], serviceMock: { records } })
        const res = await app.request(path, {
          method,
          ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
        })
        expect(res.status).toBe(404)
        for (const fn of Object.values(records)) expect(fn).not.toHaveBeenCalled()
        expect(auditLogSpy).not.toHaveBeenCalled()
      })
    }
  })

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // -------------------------------------------------------------------------
  // GET /bans — List (via entity-router)
  // -------------------------------------------------------------------------

  describe('GET /bans', () => {
    it('lists bans', async () => {
      const listBansSpy = vi.fn().mockResolvedValue({
        bans: [{ phoneHash: 'f'.repeat(64), encryptedReason: sealed([ADMIN]), bannedBy: 'admin', bannedAt: new Date().toISOString() }],
      })
      const reentry = { id: 'r1', encryptedReason: sealed([ADMIN]), bannedBy: 'admin', bannedAt: new Date().toISOString(), cause: 'digest-scheme', retiredAt: new Date().toISOString() }
      const listReentriesSpy = vi.fn().mockResolvedValue([reentry])
      const { app } = createTestApp({
        permissions: ['bans:read'],
        hubId: 'hub-1',
        serviceMock: { records: { listBans: listBansSpy, listBanReentries: listReentriesSpy } },
      })

      const res = await app.request('/bans')
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.bans).toHaveLength(1)
      // Bans that no longer enforce are in the same response: a defence that went quiet is never invisible (#2829).
      expect(json.reentries).toEqual([reentry])
      expect(listBansSpy).toHaveBeenCalledWith(hubScope('hub-1'))
      expect(listReentriesSpy).toHaveBeenCalledWith(hubScope('hub-1'))
    })

    it('dismisses a re-entry in its own hub, audited, and answers 404 for one it does not hold', async () => {
      const dismiss = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      const auditLogSpy = vi.fn().mockResolvedValue(undefined)
      const { app } = createTestApp({
        permissions: ['bans:delete'],
        hubId: 'hub-1',
        serviceMock: { records: { dismissBanReentry: dismiss } },
        auditLogSpy,
      })
      expect((await app.request('/bans/reentries/r1', { method: 'DELETE' })).status).toBe(200)
      expect(dismiss).toHaveBeenCalledWith(hubScope('hub-1'), 'r1')
      expect(auditLogSpy).toHaveBeenCalledTimes(1)
      expect((await app.request('/bans/reentries/r2', { method: 'DELETE' })).status).toBe(404)
      expect(auditLogSpy).toHaveBeenCalledTimes(1)
    })

    it('dismissing a re-entry needs bans:delete', async () => {
      const { app } = createTestApp({ permissions: ['bans:read'], serviceMock: { records: { dismissBanReentry: vi.fn() } } })
      expect((await app.request('/bans/reentries/r1', { method: 'DELETE' })).status).toBe(403)
    })

    it('requires bans:read permission', async () => {
      const { app } = createTestApp({ permissions: ['other:read'] })
      const res = await app.request('/bans')
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /bans — Ban a number
  // -------------------------------------------------------------------------

  describe('POST /bans', () => {
    it('bans a valid phone number', async () => {
      const addBanSpy = vi.fn().mockResolvedValue({
        phone: banHash('+12125551234', hubScope('hub-1'), TEST_BAN_HASH_KEY),
        encryptedReason: 'f0'.repeat(40),
        reasonEnvelopes: sealed([ADMIN]).envelopes,
        bannedBy: 'a'.repeat(64),
        bannedAt: new Date().toISOString(),
      })
      const { app, auditLogSpy } = createTestApp({
        permissions: ['bans:create'],
        hubId: 'hub-1',
        serviceMock: { records: { addBan: addBanSpy } },
      })

      const res = await app.request('/bans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+12125551234', encryptedReason: sealed([ADMIN]) }),
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      // The response carries an opaque handle, the sealed reason and a date: no number, masked or not.
      expect(Object.keys(json.ban).sort()).toEqual(['bannedAt', 'bannedBy', 'encryptedReason', 'phoneHash'])
      expect(json.ban.encryptedReason).toEqual(sealed([ADMIN]))
      expect(JSON.stringify(json)).not.toContain('1234')
      expect(json.ban.phoneHash).toBe(banHash('+12125551234', hubScope('hub-1'), TEST_BAN_HASH_KEY))
      expect(addBanSpy).toHaveBeenCalledWith({
        scope: hubScope('hub-1'),
        phoneHash: banHash('+12125551234', hubScope('hub-1'), TEST_BAN_HASH_KEY),
        reason: sealed([ADMIN]),
        bannedBy: 'a'.repeat(64),
      })
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('refuses a plaintext reason: the retired field is an error, not silently dropped', async () => {
      const addBanSpy = vi.fn()
      const { app } = createTestApp({ permissions: ['bans:create'], serviceMock: { records: { addBan: addBanSpy } } })
      for (const body of [
        { phone: '+12125551234', reason: 'harassing caller named Bob' },
        { phone: '+12125551234', encryptedReason: 'harassing caller named Bob' },
      ]) {
        const res = await app.request('/bans', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        expect(res.status).toBe(400)
      }
      expect(addBanSpy).not.toHaveBeenCalled()
    })

    it('refuses a sealed reason no admin of the hub can open, and stores nothing', async () => {
      const addBanSpy = vi.fn()
      const identity = { listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([ADMIN]) }
      const { app } = createTestApp({ permissions: ['bans:create'], serviceMock: { records: { addBan: addBanSpy }, identity } })
      const res = await app.request('/bans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+12125551234', encryptedReason: sealed([MEMBER]) }),
      })
      expect(res.status).toBe(422)
      expect(addBanSpy).not.toHaveBeenCalled()
      expect(identity.listAdminEnvelopeRecipients).toHaveBeenCalledWith(undefined, 'hub-1')
    })

    it('keeps the reason out of the audit entry: only the handle is recorded', async () => {
      const addBanSpy = vi.fn().mockResolvedValue({ phone: 'x', encryptedReason: null, reasonEnvelopes: null, bannedBy: 'a', bannedAt: new Date().toISOString() })
      const { app, auditLogSpy } = createTestApp({ permissions: ['bans:create'], serviceMock: { records: { addBan: addBanSpy } } })
      await app.request('/bans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+12125551234', encryptedReason: sealed([ADMIN]) }),
      })
      expect(JSON.stringify(auditLogSpy.mock.calls)).not.toContain('f0f0')
    })

    it('keys the hash to the hub it is made in, so another hub gets a different hash for the same number', async () => {
      const hashesByHub = new Map<string, string>()
      for (const hubId of ['hub-1', 'hub-2']) {
        const addBanSpy = vi.fn().mockResolvedValue({ phone: 'x', encryptedReason: null, reasonEnvelopes: null, bannedBy: 'a', bannedAt: new Date().toISOString() })
        const { app } = createTestApp({ permissions: ['bans:create'], hubId, serviceMock: { records: { addBan: addBanSpy } } })
        await app.request('/bans', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: '+12125551234' }),
        })
        hashesByHub.set(hubId, addBanSpy.mock.calls[0]![0].phoneHash)
      }
      expect(hashesByHub.get('hub-1')).not.toBe(hashesByHub.get('hub-2'))
    })

    it('rejects invalid phone number', async () => {
      const { app } = createTestApp({
        permissions: ['bans:create'],
        serviceMock: { records: {} },
      })

      const res = await app.request('/bans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: 'invalid', encryptedReason: sealed([ADMIN]) }),
      })

      expect(res.status).toBe(400)
    })

    it('returns 403 without bans:create permission', async () => {
      const { app } = createTestApp({ permissions: ['bans:read'] })
      const res = await app.request('/bans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+12125551234' }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // POST /bans/bulk — Bulk ban
  // -------------------------------------------------------------------------

  describe('POST /bans/bulk', () => {
    it('bulk bans valid phone numbers', async () => {
      const bulkAddBansSpy = vi.fn().mockResolvedValue(2)
      const { app, auditLogSpy } = createTestApp({
        permissions: ['bans:bulk-create'],
        hubId: 'hub-1',
        serviceMock: { records: { bulkAddBans: bulkAddBansSpy } },
      })

      const res = await app.request('/bans/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phones: ['+12125551234', '+12125555678'], encryptedReason: sealed([ADMIN]) }),
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.count).toBe(2)
      expect(bulkAddBansSpy).toHaveBeenCalledWith(
        hubScope('hub-1'),
        [
          banHash('+12125551234', hubScope('hub-1'), TEST_BAN_HASH_KEY),
          banHash('+12125555678', hubScope('hub-1'), TEST_BAN_HASH_KEY),
        ],
        sealed([ADMIN]), 'a'.repeat(64),
      )
      expect(auditLogSpy).toHaveBeenCalledOnce()
    })

    it('rejects when any phone is invalid', async () => {
      const { app } = createTestApp({
        permissions: ['bans:bulk-create'],
        serviceMock: { records: {} },
      })

      const res = await app.request('/bans/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phones: ['+12125551234', 'invalid'] }),
      })

      expect(res.status).toBe(400)
    })

    it('returns 403 without bans:bulk-create permission', async () => {
      const { app } = createTestApp({ permissions: ['bans:read'] })
      const res = await app.request('/bans/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phones: ['+12125551234'] }),
      })
      expect(res.status).toBe(403)
    })
  })

  // -------------------------------------------------------------------------
  // DELETE /bans/:phoneHash — Unban
  // -------------------------------------------------------------------------

  describe('DELETE /bans/:phoneHash', () => {
    it('refuses a raw E.164 number in the path: it would land in access logs', async () => {
      const removeBanSpy = vi.fn().mockResolvedValue(true)
      const { app, auditLogSpy } = createTestApp({
        permissions: ['bans:delete'],
        hubId: 'hub-1',
        serviceMock: { records: { removeBan: removeBanSpy } },
      })

      const res = await app.request('/bans/%2B12125551234', { method: 'DELETE' })
      expect(res.status).toBe(400)
      expect(removeBanSpy).not.toHaveBeenCalled()
      expect(auditLogSpy).not.toHaveBeenCalled()
    })

    it('unbans by the handle from the ban list, and the audit entry names that handle', async () => {
      const removeBanSpy = vi.fn().mockResolvedValue(true)
      const handle = banHash('+12125551234', hubScope('hub-1'), TEST_BAN_HASH_KEY)
      const { app, auditLogSpy } = createTestApp({
        permissions: ['bans:delete'],
        hubId: 'hub-1',
        serviceMock: { records: { removeBan: removeBanSpy } },
      })

      const res = await app.request(`/bans/${handle}`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(removeBanSpy).toHaveBeenCalledWith(hubScope('hub-1'), handle)
      expect(auditLogSpy).toHaveBeenCalledOnce()
      // The same handle `numberBanned` recorded, so the unban pairs with the ban it undid (#2575).
      expect(auditLogSpy).toHaveBeenCalledWith(
        'numberUnbanned',
        expect.any(String),
        expect.objectContaining({ phoneHash: handle }),
        'hub-1',
      )
    })

    it('records no unban when no ban was lifted', async () => {
      const removeBanSpy = vi.fn().mockResolvedValue(false)
      const handle = banHash('+12125551234', hubScope('hub-1'), TEST_BAN_HASH_KEY)
      const { app, auditLogSpy } = createTestApp({
        permissions: ['bans:delete'],
        hubId: 'hub-1',
        serviceMock: { records: { removeBan: removeBanSpy } },
      })

      const res = await app.request(`/bans/${handle}`, { method: 'DELETE' })
      expect(res.status).toBe(404)
      expect(auditLogSpy).not.toHaveBeenCalled()
    })

    it('returns 403 without bans:delete permission', async () => {
      const { app } = createTestApp({ permissions: ['bans:read'] })
      const res = await app.request('/bans/+12125551234', { method: 'DELETE' })
      expect(res.status).toBe(403)
    })
  })
})
