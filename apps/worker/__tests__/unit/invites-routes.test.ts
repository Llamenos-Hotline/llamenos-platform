/**
 * Unit tests for apps/worker/routes/invites.ts
 *
 * Tests invite creation, redemption, validation, revocation,
 * privilege escalation prevention.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types/infra'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockVerifyAuthToken = vi.fn()
const mockConsumeAuthToken = vi.fn()
const mockCheckRateLimit = vi.fn().mockResolvedValue(false)
const mockHashIP = vi.fn().mockReturnValue('hashed')
const mockAudit = vi.fn().mockResolvedValue(undefined)

vi.mock('@worker/lib/auth', () => ({
  verifyAuthToken: (...args: unknown[]) => mockVerifyAuthToken(...args),
  consumeAuthToken: (...args: unknown[]) => mockConsumeAuthToken(...args),
}))

vi.mock('@worker/lib/helpers', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

vi.mock('@worker/lib/crypto', () => ({
  hashIP: (...args: unknown[]) => mockHashIP(...args),
  getClientIp: () => '127.0.0.1',
}))

vi.mock('@worker/services/audit', () => ({
  audit: (...args: unknown[]) => mockAudit(...args),
}))

vi.mock('@worker/middleware/auth', () => ({
  auth: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}))

// POST /invites names the code by its crate hash (`hubChainCall('inviteCodeHash')`).
// In this tier the FFI is the Node mock, whose hub-chain ops run the real crate
// in a `bun` subprocess that dlopens packages/crypto's server cdylib — an
// artefact fleet/verify does not have and must not build: it would mean running
// the commit under judgement's Rust build in the gate, or a `globalSetup` from
// the export in vitest's main process, which owns the verdict (#3241). So the
// one op the route calls is answered by `inviteCodeHashMock`, which
// hub-chain-vectors.test.ts pins to the crate byte for byte against hub-invite.json,
// and every other op is refused rather than silently answered. The route
// end to end against the real crate is the backend BDD's (invite.steps.ts);
// the record's verdict is `hubChain.verifyInvite`'s, stubbed per test below.
vi.mock('@llamenos/crypto/ffi', async (importOriginal) => {
  const { inviteCodeHashMock } = await import('../../../../tests/mocks/hub-chain-mock')
  return {
    ...(await importOriginal<typeof import('@llamenos/crypto/ffi')>()),
    hubChainCall: (op: string, request: { code?: string }) => {
      if (op === 'inviteCodeHash' && typeof request.code === 'string') return { inviteCodeHash: inviteCodeHashMock(request.code) }
      throw new Error(`invites-routes.test.ts: the route made a hub-chain crate call this tier does not answer: ${op}`)
    },
  }
})

vi.mock('hono-openapi', () => ({
  describeRoute: () => async (_c: unknown, next: () => Promise<void>) => next(),
  resolver: (s: unknown) => s,
  validator: (_type: string, _schema: unknown) => {
    return async (c: { req: { url: string; json: () => Promise<unknown>; valid: (t: string) => unknown } }, next: () => Promise<void>) => {
      const orig = c.req.valid.bind(c.req)
      const query = Object.fromEntries(new URL(c.req.url).searchParams)
      c.req.valid = (t: string) => t === 'query' ? query : orig(t)
      try { const body = await c.req.json(); const prior = c.req.valid.bind(c.req); c.req.valid = (t: string) => t === 'json' ? body : prior(t) } catch {}
      await next()
    }
  },
}))

import invitesRoutes from '@worker/routes/invites'
import { HubNotFoundError, ServiceError, serviceErrorBody } from '@worker/services/service-error'
import { HubChainRejectedError } from '@worker/services/hub-chain'
import { inviteCodeHashMock } from '../../../../tests/mocks/hub-chain-mock'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const allRoles = [
  { id: 'role-volunteer', name: 'Volunteer', slug: 'volunteer', permissions: ['calls:answer', 'notes:create'] },
  { id: 'role-super-admin', name: 'Super Admin', slug: 'super-admin', permissions: ['*'] },
  { id: 'role-hub-admin', name: 'Hub Admin', slug: 'hub-admin', permissions: ['users:*', 'settings:*', 'invites:*', 'calls:answer', 'notes:create'] },
]

const HUB_ADMIN_OF_HUB_1 = { pubkey: 'creator-pk', roles: [], hubRoles: [{ hubId: 'hub-1', roleIds: ['role-hub-admin'] }] }
const SUPER_ADMIN = { pubkey: 'creator-pk', roles: ['role-super-admin'], hubRoles: [] }

/**
 * `permissions` is the request's GLOBAL permission set (what the auth middleware
 * resolves from `user.roles`); a hub admin's grant lives in `hubRoles` only, so
 * authority over invites comes from the user's hub assignment, not from it.
 * A wildcard `permissions` therefore defaults the caller to a super-admin.
 */
function createApp(
  permissions: string[] = [],
  user: { pubkey: string; roles: string[]; hubRoles?: Array<{ hubId: string; roleIds: string[] }> } =
    permissions.includes('*') ? SUPER_ADMIN : HUB_ADMIN_OF_HUB_1,
) {
  const app = new Hono<AppEnv>()
  // Same mapping as the global handler in apps/worker/app.ts.
  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json(serviceErrorBody(err), err.status as 400 | 403 | 404 | 409)
    throw err
  })
  const services = {
    identity: {
      validateInvite: vi.fn().mockResolvedValue({ valid: true, name: 'Test Invite' }),
      redeemInvite: vi.fn().mockResolvedValue({
        volunteer: { pubkey: 'new-user' },
        admission: { hubId: 'hub-1', roleIds: ['role-volunteer'], invitedBy: 'creator-pk' },
      }),
      createInvite: vi.fn().mockResolvedValue({ code: 'INV-123', name: 'New Invite' }),
      revokeInvite: vi.fn().mockResolvedValue(undefined),
      getInvites: vi.fn().mockResolvedValue({ invites: [] }),
      isDeviceKeyRevoked: vi.fn().mockResolvedValue(false),
    },
    rateLimits: {
      checkRateLimit: vi.fn().mockResolvedValue({ limited: false }),
    },
    hubs: {
      getHubs: vi.fn().mockResolvedValue({ hubs: [{ id: 'hub-1', status: 'active' }] }),
      getHub: vi.fn().mockResolvedValue({ id: 'hub-1', status: 'active' }),
    },
    templateState: {
      getAppliedTemplates: vi.fn().mockResolvedValue({ appliedTemplates: [] }),
    },
    roles: {
      getRoles: vi.fn().mockResolvedValue({ roles: allRoles }),
    },
    audit: {},
    // The inviter-signed record must verify against the hub's stored chain (#3133, #3142).
    // The grant ceiling asks at the hub chain's catalogue version (#3648).
    hubChain: { verifyInvite: vi.fn().mockResolvedValue(undefined), catalogVersion: vi.fn().mockResolvedValue(1) },
  }

  app.use('*', async (c, next) => {
    c.set('services', services as never)
    c.set('pubkey', 'creator-pk' as never)
    c.set('permissions', permissions as never)
    c.set('allRoles', allRoles as never)
    c.set('user', user as never)
    await next()
  })

  app.route('/invites', invitesRoutes)

  return { app, services }
}

const defaultEnv = { HMAC_SECRET: 'test' } as never

/** What the inviter's device adds to an invite (#3142); the crate's verdict on it is `hubChain.verifyInvite`'s. */
const signedBy = {
  code: '0b8f4d0e-6c1e-4a52-9d77-2d4a3f0c9a11',
  inviterSignature: { inviterDevice: 'd'.repeat(64), inviterUserHead: { seq: 1, hash: 'e'.repeat(64) }, sig: 'f'.repeat(128) },
}

/** The inviter's verified head of `hub` (#3133). */
const anchorOf = (hub: string) => ({ hub, seq: 2, hash: 'c'.repeat(64) })

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('invites routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockVerifyAuthToken.mockReturnValue(true)
    mockConsumeAuthToken.mockResolvedValue('consumed')
    mockCheckRateLimit.mockResolvedValue(false)
  })

  describe('GET /invites/validate/:code', () => {
    it('validates an invite code', async () => {
      const { app } = createApp()

      const res = await app.request('/invites/validate/INV-123', {}, defaultEnv)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.valid).toBe(true)
    })

    it('rate limits validation attempts', async () => {
      mockCheckRateLimit.mockResolvedValue(true)
      const { app } = createApp()

      const res = await app.request('/invites/validate/INV-123', {}, defaultEnv)
      expect(res.status).toBe(429)
    })
  })

  describe('POST /invites/redeem', () => {
    it('redeems a valid invite', async () => {
      const { app } = createApp()

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'INV-123',
          pubkey: 'new-user',
          timestamp: Date.now(),
          token: 'valid-sig',
        }),
      }, defaultEnv)

      expect(res.status).toBe(200)
      // The declared answer — not the redeemer's user record, on a public
      // route: the redeemer is a pending member of the invite's hub (#3133).
      expect(await res.json()).toEqual({ ok: true, hubId: 'hub-1', pending: true })
    })

    it('audits the join as the volunteer\'s own act, in the invite\'s hub (#1231)', async () => {
      // The redemption is signed with a key only the volunteer's device holds,
      // so this entry is attributable to them and nobody else.
      const { app } = createApp()

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'INV-123', pubkey: 'new-user', timestamp: Date.now(), token: 'valid-sig' }),
      }, defaultEnv)

      expect(res.status).toBe(200)
      expect(mockAudit).toHaveBeenCalledWith(
        expect.anything(),
        'userAdded',
        'new-user',
        expect.objectContaining({ target: 'new-user', via: 'invite', invitedBy: 'creator-pk', roles: ['role-volunteer'] }),
        undefined,
        'hub-1',
      )
    })

    it('rejects invalid signature', async () => {
      mockVerifyAuthToken.mockReturnValue(false)
      const { app } = createApp()

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'INV-123',
          pubkey: 'new-user',
          timestamp: Date.now(),
          token: 'bad-sig',
        }),
      }, defaultEnv)

      expect(res.status).toBe(401)
      const body = await res.json()
      expect(body.error).toBe('Authentication failed')
    })

    it('rate limits redemption attempts', async () => {
      // Signature check happens first, then rate limit
      mockVerifyAuthToken.mockReturnValue(true)
      mockCheckRateLimit.mockResolvedValue(true)
      const { app } = createApp()

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'INV-123',
          pubkey: 'new-user',
          timestamp: Date.now(),
          token: 'valid-sig',
        }),
      }, defaultEnv)

      expect(res.status).toBe(429)
    })

    it('verifies the signed nonce and consumes the token before redeeming', async () => {
      const { app, services } = createApp()
      const body = { code: 'INV-123', pubkey: 'new-user', timestamp: Date.now(), token: 'valid-sig', nonce: 'ab'.repeat(16) }

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, defaultEnv)

      expect(res.status).toBe(200)
      const authPayload = { pubkey: body.pubkey, timestamp: body.timestamp, token: body.token, nonce: body.nonce }
      expect(mockVerifyAuthToken).toHaveBeenCalledWith(authPayload, 'POST', '/invites/redeem', { allowMissingNonce: true })
      expect(mockConsumeAuthToken).toHaveBeenCalledWith(authPayload, services.identity)
    })

    it('rejects a replayed token without redeeming', async () => {
      mockConsumeAuthToken.mockResolvedValue('replay_detected')
      const { app, services } = createApp()

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'INV-123', pubkey: 'new-user', timestamp: Date.now(), token: 'valid-sig' }),
      }, defaultEnv)

      expect(res.status).toBe(401)
      expect(services.identity.redeemInvite).not.toHaveBeenCalled()
    })

    it('refuses a revoked device key with the uniform authentication failure (#3945)', async () => {
      const { app, services } = createApp()
      services.identity.isDeviceKeyRevoked.mockResolvedValue(true)

      const res = await app.request('/invites/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'INV-123', pubkey: 'new-user', timestamp: Date.now(), token: 'valid-sig' }),
      }, defaultEnv)

      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'Authentication failed' })
      expect(services.identity.isDeviceKeyRevoked).toHaveBeenCalledWith('new-user')
      expect(services.identity.redeemInvite).not.toHaveBeenCalled()
    })
  })

  describe('POST /invites (create)', () => {
    it('refuses an invite that would grant no role (#2194)', async () => {
      // Neither the inviter nor the hub's template named a role. Such an
      // invite admits someone who can do nothing and whom no shift or ring
      // group will ever pick up: refuse it rather than mint it.
      const { app, services } = createApp()

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('role')
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('stamps the sole active hub onto an invite that names none', async () => {
      // Without a hub on the invite, redemption produces a user with no hub
      // membership — invisible to the operator and unrungable (#1037).
      const { app, services } = createApp(['*'])

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(201)
      expect(services.identity.createInvite).toHaveBeenCalledWith(
        expect.objectContaining({ hubId: 'hub-1' }),
      )
    })

    it('refuses to mint a hub-less invite when the hub is ambiguous', async () => {
      const { app, services } = createApp(['*'])
      services.hubs.getHubs.mockResolvedValue({
        hubs: [{ id: 'hub-a', status: 'active' }, { id: 'hub-b', status: 'active' }],
      })

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('hubId is required')
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('resolves the creator\'s sole hub when the server has several', async () => {
      const { app, services } = createApp(
        ['*'],
        { pubkey: 'creator-pk', roles: ['role-hub-admin'], hubRoles: [{ hubId: 'hub-b', roleIds: ['role-hub-admin'] }] },
      )
      services.hubs.getHubs.mockResolvedValue({
        hubs: [{ id: 'hub-a', status: 'active' }, { id: 'hub-b', status: 'active' }],
      })

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], anchor: anchorOf('hub-b'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(201)
      expect(services.identity.createInvite).toHaveBeenCalledWith(
        expect.objectContaining({ hubId: 'hub-b' }),
      )
    })

    it('refuses an invite before any hub exists (#2194)', async () => {
      // An invite admits someone into a hub. With none to name, the invite
      // would produce a user with no membership — so it is never minted, and
      // the setup wizard invites only once it has created the hub.
      const { app, services } = createApp(['*'])
      services.hubs.getHubs.mockResolvedValue({ hubs: [] })

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(409)
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('honours an explicitly named hub when the server has several', async () => {
      const { app, services } = createApp(
        ['*'],
        { pubkey: 'creator-pk', roles: [], hubRoles: [{ hubId: 'hub-b', roleIds: ['role-hub-admin'] }] },
      )
      services.hubs.getHubs.mockResolvedValue({
        hubs: [{ id: 'hub-a', status: 'active' }, { id: 'hub-b', status: 'active' }],
      })
      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], hubId: 'hub-b', anchor: anchorOf('hub-b'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(201)
      expect(services.identity.createInvite).toHaveBeenCalledWith(
        expect.objectContaining({ hubId: 'hub-b' }),
      )
    })

    it('rejects an invite naming a hub that does not exist', async () => {
      const { app, services } = createApp(['*'])
      services.hubs.getHub.mockRejectedValue(new HubNotFoundError())

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], hubId: 'hub-nope', anchor: anchorOf('hub-nope'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(404)
      expect((await res.json()).code).toBe('HUB_NOT_FOUND')
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('refuses a creator with no permission in the named hub', async () => {
      const { app, services } = createApp(['invites:create'], { pubkey: 'vol-pk', roles: ['role-volunteer'] })

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', roleIds: ['role-volunteer'], anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(403)
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('prevents privilege escalation — cannot grant roles you do not have', async () => {
      // Hub admin does NOT have '*' permission, so they can't grant super-admin
      const { app } = createApp(['invites:create', 'invites:read', 'users:*', 'settings:*'])

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Escalation Attempt',
          anchor: anchorOf('hub-1'), ...signedBy,
          roleIds: ['role-super-admin'],
        }),
      }, defaultEnv)

      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.error).toContain('Cannot grant role')
    })

    it('refuses an anchor naming another hub than the invite\'s (#3133)', async () => {
      const { app, services } = createApp(['*'])
      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', phone: '', roleIds: ['role-volunteer'], hubId: 'hub-1', anchor: anchorOf('hub-other'), ...signedBy }),
      }, defaultEnv)
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('chain_hub_mismatch')
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('refuses an anchor that is not a link of the hub\'s stored chain (#3133)', async () => {
      const { app, services } = createApp(['*'])
      services.hubChain.verifyInvite.mockRejectedValue(new HubChainRejectedError('chain_fork', 'the served chain has a different link at the trusted seq 2'))
      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', phone: '', roleIds: ['role-volunteer'], hubId: 'hub-1', anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('chain_fork')
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('records the anchor with the invite', async () => {
      const { app, services } = createApp(['*'])
      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', phone: '', roleIds: ['role-volunteer'], hubId: 'hub-1', anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)
      expect(res.status).toBe(201)
      expect(services.identity.createInvite).toHaveBeenCalledWith(expect.objectContaining({ anchor: { seq: 2, hash: 'c'.repeat(64) } }))
    })

    it('rebuilds the signed record from what the server resolved, and stores it only after the crate verifies it (#3142)', async () => {
      const { app, services } = createApp(['*'])
      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', phone: '', roleIds: ['role-volunteer', 'role-volunteer'], hubId: 'hub-1', anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)
      expect(res.status).toBe(201)
      // The record names the hub, the roles the invite finally names (a sorted set),
      // the anchor and the AUTHENTICATED creator — never a field the body chose.
      const [hub, record, code] = services.hubChain.verifyInvite.mock.calls[0]
      expect(hub).toBe('hub-1')
      expect(code).toBe(signedBy.code)
      expect(record).toMatchObject({
        hub: 'hub-1',
        bundles: ['role-volunteer'],
        anchor: { seq: 2, hash: 'c'.repeat(64) },
        inviter: 'creator-pk',
        ...signedBy.inviterSignature,
      })
      // The hash of the code the body carried — the crate's (pinned: hub-chain-vectors.test.ts).
      expect(record.inviteCodeHash).toBe(inviteCodeHashMock(signedBy.code))
      expect(services.identity.createInvite).toHaveBeenCalledWith(expect.objectContaining({ code: signedBy.code, signedInvite: record }))
    })

    it('mints nothing when the crate refuses the record — a forged, widened or unauthorised invite (#3142)', async () => {
      const { app, services } = createApp(['*'])
      services.hubChain.verifyInvite.mockRejectedValue(new HubChainRejectedError('invite_bad_signature', 'signature by inviterDevice does not verify'))
      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Invite', phone: '', roleIds: ['role-volunteer'], hubId: 'hub-1', anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('invite_bad_signature')
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })

    it('super admin can grant any role', async () => {
      const { app } = createApp(['*'])

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Admin Invite',
          anchor: anchorOf('hub-1'), ...signedBy,
          roleIds: ['role-super-admin'],
        }),
      }, defaultEnv)

      expect(res.status).toBe(201)
    })

    it('rejects unknown role IDs', async () => {
      const { app } = createApp(['invites:create', 'calls:answer'])

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Bad Invite',
          anchor: anchorOf('hub-1'), ...signedBy,
          roleIds: ['role-nonexistent'],
        }),
      }, defaultEnv)

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toContain('Unknown role')
    })
  })

  describe('GET /invites/default-roles', () => {
    it('answers the roles the hub template designates, for a caller who may invite into the hub', async () => {
      const { app, services } = createApp()
      services.templateState.getAppliedTemplates.mockResolvedValue({ appliedTemplates: [] })
      const res = await app.request('/invites/default-roles?hubId=hub-1', {}, defaultEnv)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ roleIds: [] })
    })

    it('refuses a caller with no invite authority in the named hub', async () => {
      const { app } = createApp([], { pubkey: 'vol-pk', roles: ['role-volunteer'], hubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }] })
      expect((await app.request('/invites/default-roles?hubId=hub-1', {}, defaultEnv)).status).toBe(403)
    })
  })

  describe('GET /invites', () => {
    it('lists only the invites of the hubs the caller may read them in', async () => {
      const { app, services } = createApp()
      services.identity.getInvites.mockImplementation(async (hubId?: string) => ({ invites: [{ code: `inv-${hubId}` }] }))

      const res = await app.request('/invites', {}, defaultEnv)

      expect(res.status).toBe(200)
      expect((await res.json()).invites).toEqual([{ code: 'inv-hub-1' }])
      expect(services.identity.getInvites).toHaveBeenCalledTimes(1)
      expect(services.identity.getInvites).toHaveBeenCalledWith('hub-1')
    })

    it('a super-admin lists every invite, including one that names no hub', async () => {
      const { app, services } = createApp(['*'])

      expect((await app.request('/invites', {}, defaultEnv)).status).toBe(200)
      expect(services.identity.getInvites).toHaveBeenCalledWith()
    })

    it('refuses a caller who may read invites in no hub', async () => {
      const { app, services } = createApp(['invites:read'], { pubkey: 'vol-pk', roles: ['role-volunteer'], hubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }] })

      expect((await app.request('/invites', {}, defaultEnv)).status).toBe(403)
      expect(services.identity.getInvites).not.toHaveBeenCalled()
    })

    it('a global permission without a hub assignment reads nothing', async () => {
      // A global role other than super-admin reaches no hub: having
      // `invites:read` globally must not list every hub's invites.
      const { app, services } = createApp(['invites:read'], { pubkey: 'x', roles: ['role-hub-admin'], hubRoles: [] })

      expect((await app.request('/invites', {}, defaultEnv)).status).toBe(403)
      expect(services.identity.getInvites).not.toHaveBeenCalled()
    })
  })

  describe('POST /invites authority', () => {
    it('a hub admin whose grant is in hubRoles only can invite into their hub', async () => {
      const { app, services } = createApp([], HUB_ADMIN_OF_HUB_1)

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', roleIds: ['role-volunteer'], anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(201)
      expect(services.identity.createInvite).toHaveBeenCalledWith(expect.objectContaining({ hubId: 'hub-1' }))
    })

    it('refuses an invite before any hub exists, whoever asks', async () => {
      const { app, services } = createApp([], HUB_ADMIN_OF_HUB_1)
      services.hubs.getHubs.mockResolvedValue({ hubs: [] })

      const res = await app.request('/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', roleIds: ['role-volunteer'], anchor: anchorOf('hub-1'), ...signedBy }),
      }, defaultEnv)

      expect(res.status).toBe(409)
      expect(services.identity.createInvite).not.toHaveBeenCalled()
    })
  })

  describe('DELETE /invites/:code', () => {
    it('revokes an invite of the caller\'s hub', async () => {
      const { app, services } = createApp()

      const res = await app.request('/invites/INV-123', { method: 'DELETE' }, defaultEnv)
      expect(res.status).toBe(200)
      expect(services.identity.revokeInvite).toHaveBeenCalledWith('INV-123', 'hub-1')
    })

    it('an invite of another hub is a 404, like one that does not exist', async () => {
      const { app, services } = createApp()
      services.identity.revokeInvite.mockRejectedValue(new ServiceError(404, 'Invite not found'))

      const res = await app.request('/invites/INV-OTHER', { method: 'DELETE' }, defaultEnv)
      expect(res.status).toBe(404)
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('a super-admin revokes any invite', async () => {
      const { app, services } = createApp(['*'])

      expect((await app.request('/invites/INV-123', { method: 'DELETE' }, defaultEnv)).status).toBe(200)
      expect(services.identity.revokeInvite).toHaveBeenCalledWith('INV-123')
    })

    it('refuses a caller who may revoke invites in no hub', async () => {
      const { app, services } = createApp([], { pubkey: 'vol-pk', roles: ['role-volunteer'], hubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }] })

      expect((await app.request('/invites/INV-123', { method: 'DELETE' }, defaultEnv)).status).toBe(403)
      expect(services.identity.revokeInvite).not.toHaveBeenCalled()
    })

    it('audits revocation', async () => {
      const { app } = createApp()

      await app.request('/invites/INV-123', { method: 'DELETE' }, defaultEnv)
      expect(mockAudit).toHaveBeenCalledWith(
        expect.anything(),
        'inviteRevoked',
        'creator-pk',
        expect.objectContaining({ code: 'INV-123' }),
        undefined,
        null,
      )
    })
  })
})
