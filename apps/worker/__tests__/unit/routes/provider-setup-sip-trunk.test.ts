/**
 * Who may provision the self-hosted PBX's SIP trunk (#1332).
 *
 * The trunk is ONE object for the whole PBX and routes volunteer ringing
 * (`PJSIP/<volunteer phone>@trunk`): whoever sets its carrier host decides where
 * every volunteer's number is sent. So for Asterisk it takes a PLATFORM
 * permission and no hub, and the PBX it writes to is the deployment's — a hub's
 * `telephony:manage-providers` is not enough, and a hosted provider's trunk (the
 * hub's own account) is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import providerSetupRoutes from '@worker/routes/provider-setup'

function makeApp(permissions: string[], hubId?: string) {
  const providerSetup = {
    createSipTrunk: vi.fn().mockResolvedValue({ sipProvider: 'sip.carrier.example', sipUsername: 'acct-1' }),
  }
  const audit = { log: vi.fn().mockResolvedValue(undefined) }
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('permissions', permissions)
    if (hubId) c.set('hubId', hubId)
    c.set('services', { providerSetup, audit } as unknown as AppEnv['Variables']['services'])
    c.set('requestId', 'test-req')
    await next()
  })
  app.route('/', providerSetupRoutes)
  return { app, providerSetup, audit }
}

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

/** Bindings the route's audit entry reads */
const ENV = { HMAC_SECRET: 'test-hmac-secret' }

const ASTERISK = { provider: 'asterisk', domain: 'sip.carrier.example', username: 'acct-1', password: 'carrier-secret' }

beforeEach(() => vi.clearAllMocks())

describe('POST /create-sip-trunk — the self-hosted PBX', () => {
  it('is refused for a hub provider administrator: telephony:manage-providers is a hub\'s permission', async () => {
    const { app, providerSetup } = makeApp(['telephony:manage-providers', 'telephony:view-providers'])
    const res = await app.request('/create-sip-trunk', post(ASTERISK), ENV)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ required: 'system:manage-instance' })
    expect(providerSetup.createSipTrunk).not.toHaveBeenCalled()
  })

  it('is refused with no telephony permission at all', async () => {
    const { app, providerSetup } = makeApp(['telephony:view-numbers'])
    const res = await app.request('/create-sip-trunk', post(ASTERISK), ENV)
    expect(res.status).toBe(403)
    expect(providerSetup.createSipTrunk).not.toHaveBeenCalled()
  })

  it('is provisioned by the instance operator, with no hub and nothing a hub typed', async () => {
    const { app, providerSetup, audit } = makeApp(['system:manage-instance'])
    const res = await app.request('/create-sip-trunk', post(ASTERISK), ENV)
    expect(res.status).toBe(200)
    expect(providerSetup.createSipTrunk).toHaveBeenCalledWith(
      'asterisk',
      { domain: 'sip.carrier.example', username: 'acct-1', password: 'carrier-secret', inboundMatch: undefined },
      undefined,
    )
    // Who pointed every volunteer's ringing at which carrier — never its credentials.
    expect(audit.log).toHaveBeenCalledTimes(1)
    const [event, , details] = audit.log.mock.calls[0]
    expect(event).toBe('sipTrunkProvisioned')
    expect(details).toMatchObject({ provider: 'asterisk', carrierHost: 'sip.carrier.example', registration: true })
    expect(JSON.stringify(details)).not.toContain('carrier-secret')
  })

  it('holds a super-admin to the same rule: the trunk is not provisioned under a hub', async () => {
    const { app, providerSetup } = makeApp(['*'], 'hub-1')
    const res = await app.request('/create-sip-trunk', post(ASTERISK), ENV)
    expect(res.status).toBe(400)
    expect(providerSetup.createSipTrunk).not.toHaveBeenCalled()
  })

  it('refuses a body that names a hub', async () => {
    const { app, providerSetup } = makeApp(['system:manage-instance'])
    const res = await app.request('/create-sip-trunk', post({ ...ASTERISK, hubId: 'hub-1' }))
    expect(res.status).toBe(400)
    expect(providerSetup.createSipTrunk).not.toHaveBeenCalled()
  })

  it('does not return the carrier password', async () => {
    const { app } = makeApp(['system:manage-instance'])
    const res = await app.request('/create-sip-trunk', post(ASTERISK), ENV)
    expect(JSON.stringify(await res.json())).not.toContain('carrier-secret')
  })
})

describe('POST /create-sip-trunk — a hosted provider', () => {
  it('stays the hub\'s own: telephony:manage-providers is enough, and is required', async () => {
    const allowed = makeApp(['telephony:manage-providers'], 'hub-1')
    const ok = await allowed.app.request('/create-sip-trunk', post({ provider: 'twilio', domain: 'x.sip.twilio.com' }))
    expect(ok.status).toBe(200)
    expect(allowed.providerSetup.createSipTrunk).toHaveBeenCalledWith('twilio', expect.anything(), 'hub-1')

    // The platform permission does not stand in for it.
    const refused = makeApp(['system:manage-instance'], 'hub-1')
    const res = await refused.app.request('/create-sip-trunk', post({ provider: 'twilio', domain: 'x.sip.twilio.com' }))
    expect(res.status).toBe(403)
    expect(refused.providerSetup.createSipTrunk).not.toHaveBeenCalled()
  })
})
