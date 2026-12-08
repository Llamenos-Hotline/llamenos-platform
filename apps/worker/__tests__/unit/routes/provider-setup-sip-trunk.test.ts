/**
 * Who may provision (#1332) and read (#3580) the self-hosted PBX's SIP trunk.
 *
 * The trunk is ONE object for the whole PBX and routes volunteer ringing
 * (`PJSIP/<volunteer phone>@trunk`): whoever sets its carrier host decides where
 * every volunteer's number is sent. So for Asterisk it takes a PLATFORM
 * permission and no hub, and the PBX it writes to is the deployment's — a hub's
 * `telephony:manage-providers` is not enough, and a hosted provider's trunk (the
 * hub's own account) is unchanged. Reading it back names the operator's carrier
 * and account, so it is held to the same rule as writing it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import providerSetupRoutes from '@worker/routes/provider-setup'

const HELD_TRUNK = {
  provisioned: true,
  domain: 'sip.carrier.example',
  authentication: 'registration',
  username: 'acct-1',
  carrier: 'reachable',
}

function makeApp(permissions: string[], hubId?: string) {
  const providerSetup = {
    createSipTrunk: vi.fn().mockResolvedValue({ sipProvider: 'sip.carrier.example', sipUsername: 'acct-1' }),
    getSipTrunkStatus: vi.fn().mockResolvedValue(HELD_TRUNK),
  }
  const audit = { log: vi.fn().mockResolvedValue(undefined) }
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('permissions', permissions)
    // What resolveTargetHub reads for a hub named in the query: a viewer of hub-1.
    c.set('user', { roles: [], hubRoles: [{ hubId: 'hub-1', roleIds: ['viewer'] }] } as unknown as AppEnv['Variables']['user'])
    c.set('allRoles', [{ id: 'viewer', permissions: ['telephony:view-providers'] }] as unknown as AppEnv['Variables']['allRoles'])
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

describe('GET /sip-trunk — the self-hosted PBX', () => {
  const READ = '/sip-trunk?provider=asterisk'

  it('a hub provider viewer cannot read the PBX trunk\'s host or username', async () => {
    // Under the hub's path, outside it, and naming the hub in the query.
    for (const [path, hubId] of [[READ, 'hub-1'], [READ, undefined], [`${READ}&hubId=hub-1`, undefined]] as const) {
      const { app, providerSetup } = makeApp(['telephony:view-providers', 'telephony:manage-providers'], hubId)
      const res = await app.request(path)
      expect(res.status).toBe(403)
      const body = await res.text()
      expect(JSON.parse(body)).toMatchObject({ required: 'system:manage-instance' })
      expect(body).not.toContain('sip.carrier.example')
      expect(body).not.toContain('acct-1')
      expect(providerSetup.getSipTrunkStatus).not.toHaveBeenCalled()
    }
  })

  it('is read by the instance operator, with no hub', async () => {
    const { app, providerSetup } = makeApp(['system:manage-instance'])
    const res = await app.request(READ)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(HELD_TRUNK)
    expect(providerSetup.getSipTrunkStatus).toHaveBeenCalledWith('asterisk', undefined)
  })

  it('holds a super-admin to the same rule: the trunk is not read under a hub, or for one', async () => {
    for (const [path, hubId] of [[READ, 'hub-1'], [`${READ}&hubId=hub-1`, undefined]] as const) {
      const { app, providerSetup } = makeApp(['*'], hubId)
      const res = await app.request(path)
      expect(res.status).toBe(400)
      expect(providerSetup.getSipTrunkStatus).not.toHaveBeenCalled()
    }
  })
})

describe('GET /sip-trunk — a hosted provider', () => {
  it('stays the hub\'s own: telephony:view-providers is enough, and is required', async () => {
    const allowed = makeApp(['telephony:view-providers'], 'hub-1')
    const ok = await allowed.app.request('/sip-trunk?provider=twilio')
    expect(ok.status).toBe(200)
    expect(allowed.providerSetup.getSipTrunkStatus).toHaveBeenCalledWith('twilio', 'hub-1')

    // The platform permission does not stand in for it.
    const refused = makeApp(['system:manage-instance'], 'hub-1')
    const res = await refused.app.request('/sip-trunk?provider=twilio')
    expect(res.status).toBe(403)
    expect(refused.providerSetup.getSipTrunkStatus).not.toHaveBeenCalled()
  })
})
