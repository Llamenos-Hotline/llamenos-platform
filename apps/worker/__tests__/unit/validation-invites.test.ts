/**
 * OpenAPI request validation tests for invite routes.
 *
 * Invites are a public entry point (redeem) — validates UUID format,
 * pubkey format, and auth token presence.
 *
 * POST /invites (create) uses internal auth middleware, so we test
 * that schema directly via Zod parse.
 */
import { describe, it, expect } from 'vitest'
import invitesRoutes from '../../routes/invites'
import {
  createTestApp,
  sendJSON,
  VALID_PUBKEY,
  VALID_UUID,
} from '../helpers/openapi-validation'
import { createInviteBodySchema } from '@protocol/schemas/invites'

function createApp() {
  return createTestApp({
    prefix: '/invites',
    routes: invitesRoutes,
    // Public routes — no auth for validation testing
  })
}

describe('invites route validation', () => {
  // -----------------------------------------------------------------------
  // POST /invites/redeem (public route)
  // -----------------------------------------------------------------------
  describe('POST /invites/redeem', () => {
    const VALID_REDEEM = {
      code: VALID_UUID,
      pubkey: VALID_PUBKEY,
      timestamp: Date.now(),
      token: 'auth-token',
    }

    it('rejects empty body', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/invites/redeem', {})
      expect(res.status).toBe(400)
    })

    it('rejects invalid UUID code', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/invites/redeem', {
        ...VALID_REDEEM,
        code: 'not-a-uuid',
      })
      expect(res.status).toBe(400)
    })

    it('rejects invalid pubkey', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/invites/redeem', {
        ...VALID_REDEEM,
        pubkey: 'short',
      })
      expect(res.status).toBe(400)
    })

    it('rejects missing token', async () => {
      const app = createApp()
      const { token: _, ...body } = VALID_REDEEM
      const res = await sendJSON(app, '/invites/redeem', body)
      expect(res.status).toBe(400)
    })

    it('rejects empty token', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/invites/redeem', {
        ...VALID_REDEEM,
        token: '',
      })
      expect(res.status).toBe(400)
    })

    it('rejects timestamp as string', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/invites/redeem', {
        ...VALID_REDEEM,
        timestamp: '2024-01-01',
      })
      expect(res.status).toBe(400)
    })

    it('accepts valid redeem body', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/invites/redeem', VALID_REDEEM)
      expect(res.status).not.toBe(400)
    })
  })

  // -----------------------------------------------------------------------
  // createInviteBodySchema (direct schema test — route has internal auth)
  // -----------------------------------------------------------------------
  describe('createInviteBodySchema', () => {
    const ANCHOR = { hub: 'hub-1', seq: 2, hash: 'c'.repeat(64) }
    const VALID_INVITE = {
      name: 'New Volunteer',
      phone: '+12125551234',
      roleIds: ['role-volunteer'],
      anchor: ANCHOR,
      code: VALID_UUID,
      inviterSignature: { inviterDevice: 'd'.repeat(64), inviterUserHead: { seq: 1, hash: 'e'.repeat(64) }, sig: 'f'.repeat(128) },
    }

    it('rejects an invite the inviter\'s device did not sign, or whose code was not chosen by it (#3142)', () => {
      const { inviterSignature: _sig, ...unsigned } = VALID_INVITE
      expect(createInviteBodySchema.safeParse(unsigned).success).toBe(false)
      const { code: _code, ...codeless } = VALID_INVITE
      expect(createInviteBodySchema.safeParse(codeless).success).toBe(false)
      expect(createInviteBodySchema.safeParse({ ...VALID_INVITE, code: 'not-a-uuid' }).success).toBe(false)
      expect(createInviteBodySchema.safeParse({ ...VALID_INVITE, inviterSignature: { ...VALID_INVITE.inviterSignature, sig: 'abc' } }).success).toBe(false)
    })

    it('rejects an invite without the inviter\'s hub-chain anchor (#3133)', () => {
      const { anchor: _anchor, ...withoutAnchor } = VALID_INVITE
      expect(createInviteBodySchema.safeParse(withoutAnchor).success).toBe(false)
    })

    it('rejects an anchor whose hash is not 32 lowercase-hex bytes', () => {
      expect(createInviteBodySchema.safeParse({ ...VALID_INVITE, anchor: { ...ANCHOR, hash: 'C'.repeat(64) } }).success).toBe(false)
      expect(createInviteBodySchema.safeParse({ ...VALID_INVITE, anchor: { ...ANCHOR, seq: 0 } }).success).toBe(false)
    })

    it('rejects empty body', () => {
      const result = createInviteBodySchema.safeParse({})
      expect(result.success).toBe(false)
    })

    it('rejects empty name', () => {
      const result = createInviteBodySchema.safeParse({ ...VALID_INVITE, name: '' })
      expect(result.success).toBe(false)
    })

    it('rejects name that is too long', () => {
      const result = createInviteBodySchema.safeParse({ ...VALID_INVITE, name: 'x'.repeat(201) })
      expect(result.success).toBe(false)
    })

    it('accepts an empty roleIds array (the route refuses it: the roles are what the inviter signed, #3142)', () => {
      const result = createInviteBodySchema.safeParse({ ...VALID_INVITE, roleIds: [] })
      expect(result.success).toBe(true)
    })

    it('defaults missing roleIds to an empty array rather than rejecting', () => {
      const result = createInviteBodySchema.safeParse({ ...VALID_INVITE, roleIds: undefined })
      expect(result.success).toBe(true)
      expect(result.success && result.data.roleIds).toEqual([])
    })

    it('accepts an explicit hubId', () => {
      const result = createInviteBodySchema.safeParse({ ...VALID_INVITE, hubId: 'hub-1' })
      expect(result.success).toBe(true)
      expect(result.success && result.data.hubId).toBe('hub-1')
    })

    it('rejects an empty hubId', () => {
      // Empty string is not "no hub": it would be stamped onto the invite and
      // produce a hubRoles entry for a hub that does not exist.
      const result = createInviteBodySchema.safeParse({ ...VALID_INVITE, hubId: '' })
      expect(result.success).toBe(false)
    })

    it('accepts valid invite creation', () => {
      const result = createInviteBodySchema.safeParse(VALID_INVITE)
      expect(result.success).toBe(true)
    })
  })
})
