/**
 * A provider-setup route acts only on a hub the caller may act in (#3614).
 *
 * The permission middleware answers for the request's own scope. These routes
 * then act on a hub named elsewhere: by the record an ID points at, or by the
 * request body. Both are checked against that hub.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import providerSetupRoutes from '@worker/routes/provider-setup'
import { DEFAULT_ROLES } from '@shared/permissions'

const HUB_A = 'hub-a'
const HUB_B = 'hub-b'
const ID = 'record-of-hub-b'
const GLOBAL_STATE = 'platform-oauth-state'

const ROLES = DEFAULT_ROLES.map((role) => ({ ...role, createdAt: '', updatedAt: '' }))

const PERMISSIONS = [
  'messaging:manage-signal',
  'telephony:manage-a2p',
  'telephony:manage-providers',
  'telephony:manage-numbers',
]

/** Every service method a refused request must never reach. */
function makeServices() {
  const ok = () => vi.fn().mockResolvedValue({ hubId: HUB_B })
  const oauthState = (hubId: string | null) => ({
    id: ID,
    hubId,
    provider: 'twilio',
    status: 'pending',
    redirectUrl: 'app://callback',
    callbackScheme: null,
    error: null,
    expiresAt: new Date(),
    createdAt: new Date(),
  })
  return {
    signalRegistration: {
      getRegistrationHubId: vi.fn().mockResolvedValue(HUB_B),
      startRegistration: ok(),
      checkStatus: ok(),
      verifyCode: ok(),
      unregister: ok(),
      getAccountInfo: ok(),
    },
    a2pRegistration: {
      getRegistrationHubId: vi.fn().mockResolvedValue(HUB_B),
      submitBrand: ok(),
      submitCampaign: ok(),
      checkStatus: ok(),
      skip: ok(),
    },
    providerSetup: {
      testConnection: ok(),
      provisionNumber: ok(),
      configureWebhooks: ok(),
      getOAuthState: vi.fn(async (id: string) => oauthState(id === GLOBAL_STATE ? null : HUB_B)),
    },
    rateLimits: { checkRateLimit: vi.fn().mockResolvedValue({ limited: false }) },
    audit: { log: vi.fn().mockResolvedValue(undefined) },
  }
}

interface Caller {
  /** The hub in the request path, as hubContext would set it. */
  pathHub?: string
  /** Global role ids (authority outside a hub). */
  roles?: string[]
  /** Hubs the caller is a hub admin of. */
  adminOf?: string[]
  /** What the permission middleware sees for this request's scope. */
  permissions?: string[]
}

function makeApp(caller: Caller) {
  const services = makeServices()
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('user', {
      roles: caller.roles ?? [],
      hubRoles: (caller.adminOf ?? []).map((hubId) => ({ hubId, roleIds: ['role-hub-admin'] })),
    } as unknown as AppEnv['Variables']['user'])
    c.set('allRoles', ROLES)
    c.set('permissions', caller.permissions ?? PERMISSIONS)
    if (caller.pathHub) c.set('hubId', caller.pathHub)
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    c.set('requestId', 'test-req')
    Object.defineProperty(c, 'env', { value: {}, writable: true, configurable: true })
    await next()
  })
  app.route('/', providerSetupRoutes)
  return { app, services }
}

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

const campaignInfo = {
  useCase: 'LOW_VOLUME',
  description: 'd',
  helpMessage: 'h',
  optinMessage: 'i',
  optoutMessage: 'o',
  sampleMessages: ['s'],
}

const brandInfo = {
  entityType: 'NON_PROFIT',
  companyName: 'Org',
  ein: '12-3456789',
  phone: '+15005550001',
  street: '1 Main St',
  city: 'Anytown',
  state: 'CA',
  postalCode: '90210',
  country: 'US',
  email: 'admin@example.com',
}

/** Routes that load a record by ID: [name, path, init, the method that acts]. */
const BY_ID = [
  ['signal status', `/signal/status?registrationId=${ID}`, undefined, (s: Services) => s.signalRegistration.checkStatus],
  ['signal verify', '/signal/verify', post({ registrationId: ID, code: '123456' }), (s: Services) => s.signalRegistration.verifyCode],
  ['signal unregister', `/signal/unregister?registrationId=${ID}`, { method: 'DELETE' }, (s: Services) => s.signalRegistration.unregister],
  ['signal account', `/signal/account?registrationId=${ID}`, undefined, (s: Services) => s.signalRegistration.getAccountInfo],
  ['a2p campaign', '/a2p/campaign', post({ registrationId: ID, campaignInfo }), (s: Services) => s.a2pRegistration.submitCampaign],
  ['a2p status', `/a2p/status?registrationId=${ID}`, undefined, (s: Services) => s.a2pRegistration.checkStatus],
  ['oauth status', `/oauth/status/${ID}`, undefined, undefined],
] as const

/** Routes that take the hub from the request body. */
const BY_BODY = [
  ['signal register', '/signal/register', { bridgeUrl: 'https://bridge.example.com', phoneNumber: '+15005550001', method: 'sms' }, (s: Services) => s.signalRegistration.startRegistration],
  ['a2p brand', '/a2p/brand', { providerType: 'twilio', brandInfo }, (s: Services) => s.a2pRegistration.submitBrand],
  ['a2p skip', '/a2p/skip', { providerType: 'twilio' }, (s: Services) => s.a2pRegistration.skip],
  ['test connection', '/test', { provider: 'twilio' }, (s: Services) => s.providerSetup.testConnection],
  ['provision number', '/phone-numbers/provision', { providerType: 'twilio', phoneNumber: '+15005550001' }, (s: Services) => s.providerSetup.provisionNumber],
  ['configure webhooks', '/configure-webhooks', { provider: 'twilio', numberId: 'n1' }, (s: Services) => s.providerSetup.configureWebhooks],
] as const

type Services = ReturnType<typeof makeServices>

beforeEach(() => vi.clearAllMocks())

describe.each(BY_ID)('%s, given an ID of hub B', (_name, path, init, acts) => {
  const allowed = async (caller: Caller) => {
    const { app, services } = makeApp(caller)
    const res = await app.request(path, init)
    expect(res.status).toBe(200)
    if (acts) expect(acts(services)).toHaveBeenCalledOnce()
  }
  const refused = async (caller: Caller) => {
    const { app, services } = makeApp(caller)
    const res = await app.request(path, init)
    expect(res.status).toBe(403)
    if (acts) expect(acts(services)).not.toHaveBeenCalled()
  }

  it('refuses hub A\'s admin under hub A\'s path', () => refused({ pathHub: HUB_A, adminOf: [HUB_A] }))
  it('refuses a global role that holds nothing in hub B', () => refused({ roles: ['role-hub-admin'] }))
  it('allows hub B\'s admin under hub B\'s path', () => allowed({ pathHub: HUB_B, adminOf: [HUB_B] }))
  it('allows a super-admin outside a hub', () => allowed({ roles: ['role-super-admin'] }))
})

describe.each(BY_BODY)('%s, naming hub B in the body', (_name, path, body, acts) => {
  const init = post({ ...body, hubId: HUB_B })

  it.each([
    ['hub A\'s admin under hub A\'s path', { pathHub: HUB_A, adminOf: [HUB_A] }],
    ['a global role that holds nothing in hub B', { roles: ['role-hub-admin'] }],
  ])('refuses %s', async (_who, caller) => {
    const { app, services } = makeApp(caller)
    const res = await app.request(path, init)
    expect(res.status).toBe(403)
    expect(acts(services)).not.toHaveBeenCalled()
  })

  it('allows hub B\'s admin under hub B\'s path', async () => {
    const { app, services } = makeApp({ pathHub: HUB_B, adminOf: [HUB_B] })
    const res = await app.request(path, init)
    expect(res.status).toBe(200)
    expect(acts(services)).toHaveBeenCalledOnce()
  })
})

describe('a platform OAuth state (no hub)', () => {
  it('is not readable through a hub\'s path', async () => {
    const { app } = makeApp({ pathHub: HUB_A, adminOf: [HUB_A] })
    expect((await app.request(`/oauth/status/${GLOBAL_STATE}`)).status).toBe(403)
  })

  it('is readable outside a hub', async () => {
    const { app } = makeApp({ roles: ['role-super-admin'] })
    expect((await app.request(`/oauth/status/${GLOBAL_STATE}`)).status).toBe(200)
  })
})
