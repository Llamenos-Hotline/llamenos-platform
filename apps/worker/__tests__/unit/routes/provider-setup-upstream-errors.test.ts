/**
 * A system the API calls on an admin's behalf failing is not the admin's session
 * failing (#1330). The desktop client reads every 401 as "the session ended" and
 * signs the operator out, so an ARI that rejects OUR stored credentials must
 * never come back from this API as a 401 — nor as any other status the upstream
 * chose. It is a 502 naming the class of failure, and nothing the upstream said
 * (body or headers) reaches the client: that response can describe our own
 * infrastructure, and the routes are open to anyone holding
 * `telephony:view-providers`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import providerSetupRoutes from '@worker/routes/provider-setup'
import { asteriskProvider } from '@worker/services/provider-setup/providers/asterisk'
import {
  PROVIDER_UPSTREAM_CODES,
  ProviderApiError,
  ProviderUpstreamError,
} from '@worker/services/provider-setup/types'
import { declareDeploymentAri } from '../../helpers/deployment-ari'

const HUB = 'hub-1'

/** What a hostile or merely chatty upstream puts in its refusal */
const UPSTREAM_BODY = 'UPSTREAM-BODY-asterisk-internal-10.0.3.7 realm=pbx-1.internal'
const UPSTREAM_HEADERS = {
  'WWW-Authenticate': 'Basic realm="UPSTREAM-HEADER-realm"',
  'X-Upstream-Leak': 'UPSTREAM-HEADER-leak',
  'Set-Cookie': 'upstream=UPSTREAM-HEADER-cookie',
}

function makeApp(permissions: string[], providerSetup: Record<string, unknown>, hubId: string | null = HUB) {
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('permissions', permissions)
    if (hubId) c.set('hubId', hubId)
    c.set('services', {
      providerSetup,
      providerConfig: { getTelephonyProvider: vi.fn().mockResolvedValue(null) },
      rateLimits: { checkRateLimit: vi.fn().mockResolvedValue({ limited: false }) },
      audit: { log: vi.fn().mockResolvedValue(undefined) },
    } as unknown as AppEnv['Variables']['services'])
    c.set('requestId', 'test-req')
    await next()
  })
  app.route('/', providerSetupRoutes)
  return app
}

const json = (method: string, body: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

/** Everything a client could read of the answer: status, headers and body */
async function wire(res: Response): Promise<string> {
  return `${[...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n')}\n${await res.text()}`
}

function expectNothingUpstream(wireText: string) {
  expect(wireText).not.toContain('UPSTREAM-')
  expect(wireText).not.toContain('10.0.3.7')
  expect(wireText).not.toContain('pbx-1.internal')
  expect(wireText.toLowerCase()).not.toContain('www-authenticate')
  expect(wireText.toLowerCase()).not.toContain('set-cookie')
}

let restoreAri: () => void

beforeEach(() => {
  restoreAri = declareDeploymentAri()
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreAri()
})

describe('GET /sip-trunk when ARI refuses the deployment\'s credentials', () => {
  it('answers 502 CREDENTIALS_REJECTED, never the ARI 401, and echoes nothing the ARI said', async () => {
    vi.stubGlobal('fetch', async () => new Response(UPSTREAM_BODY, { status: 401, headers: UPSTREAM_HEADERS }))
    const app = makeApp(['telephony:view-providers'], {
      getSipTrunkStatus: () => asteriskProvider.getSipTrunkStatus!({}),
    })

    const res = await app.request('/sip-trunk?provider=asterisk')

    expect(res.status).toBe(502)
    expect(res.status).not.toBe(401)
    const text = await wire(res.clone())
    expectNothingUpstream(text)
    expect(await res.json()).toEqual({
      error: "Asterisk refused to read the SIP trunk's aor",
      code: PROVIDER_UPSTREAM_CODES.credentialsRejected,
    })
  })

  // Every status an upstream may use maps to 502 and a class — and none of them is 401 or 403,
  // the two a client reads as its own authentication or authorization failing.
  it.each([
    [401, PROVIDER_UPSTREAM_CODES.credentialsRejected],
    [403, PROVIDER_UPSTREAM_CODES.credentialsRejected],
    [429, PROVIDER_UPSTREAM_CODES.rateLimited],
    [500, PROVIDER_UPSTREAM_CODES.unavailable],
    [503, PROVIDER_UPSTREAM_CODES.unavailable],
    [400, PROVIDER_UPSTREAM_CODES.rejected],
    [409, PROVIDER_UPSTREAM_CODES.rejected],
  ])('maps an upstream %i to 502 with code %s', async (upstreamStatus, code) => {
    vi.stubGlobal('fetch', async () => new Response(UPSTREAM_BODY, { status: upstreamStatus, headers: UPSTREAM_HEADERS }))
    const app = makeApp(['telephony:view-providers'], {
      getSipTrunkStatus: () => asteriskProvider.getSipTrunkStatus!({}),
    })

    const res = await app.request('/sip-trunk?provider=asterisk')

    expect(res.status).toBe(502)
    expectNothingUpstream(await wire(res.clone()))
    expect((await res.json()).code).toBe(code)
  })
})

describe('every provider-setup route maps an upstream failure the same way', () => {
  const upstream = () => new ProviderUpstreamError('Failed to reach the provider', 401, UPSTREAM_BODY)
  const reject = () => vi.fn().mockRejectedValue(upstream())

  // The last element is the hub the request is made under; the PBX's trunk is made under none (#1332).
  const cases: Array<[string, string[], Record<string, unknown>, string, RequestInit, (string | null)?]> = [
    ['POST /configure', ['telephony:manage-providers'], { configure: reject() }, '/configure',
      json('POST', { provider: 'asterisk', credentials: {} })],
    ['GET /phone-numbers', ['telephony:view-numbers'], { listNumbers: reject() }, '/phone-numbers?provider=twilio',
      { method: 'GET' }],
    ['POST /phone-numbers/search', ['telephony:manage-numbers'], { searchNumbers: reject() }, '/phone-numbers/search',
      json('POST', { providerType: 'twilio' })],
    ['POST /phone-numbers/provision', ['telephony:manage-numbers'], { provisionNumber: reject() }, '/phone-numbers/provision',
      json('POST', { phoneNumber: '+15551234567', providerType: 'twilio', autoConfigureWebhooks: false })],
    ['POST /configure-webhooks', ['telephony:manage-providers'], { configureWebhooks: reject() }, '/configure-webhooks',
      json('POST', { provider: 'twilio', numberId: 'PN1' })],
    ['POST /create-sip-trunk', ['system:manage-instance'], { createSipTrunk: reject() }, '/create-sip-trunk',
      json('POST', { provider: 'asterisk', domain: 'sip.carrier.example' }), null],
    ['GET /sip-trunk', ['telephony:view-providers'], { getSipTrunkStatus: reject() }, '/sip-trunk?provider=asterisk',
      { method: 'GET' }],
  ]

  it.each(cases)('%s: an upstream 401 is a 502, not a 401', async (_name, permissions, service, path, init, hubId) => {
    const res = await makeApp(permissions, service, hubId).request(path, init, { HMAC_SECRET: 'test-hmac-secret' })

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: 'Failed to reach the provider',
      code: PROVIDER_UPSTREAM_CODES.credentialsRejected,
    })
  })

  it('the error carries the upstream status and body for the server log only', () => {
    const err = upstream()
    expect(err.statusCode).toBe(502)
    expect(err.upstreamStatus).toBe(401)
    expect(err.responseBody).toBe(UPSTREAM_BODY)
    expect(err.toResponseBody()).toEqual({ error: err.message, code: PROVIDER_UPSTREAM_CODES.credentialsRejected })
    expect(err.toSafeString()).not.toContain(UPSTREAM_BODY)
  })
})

describe('failures that are this API\'s own keep their own status', () => {
  it('a caller without telephony:view-providers is refused 403 before anything is asked of the PBX', async () => {
    const getSipTrunkStatus = vi.fn()
    const res = await makeApp(['telephony:view-numbers'], { getSipTrunkStatus }).request('/sip-trunk?provider=asterisk')

    expect(res.status).toBe(403)
    expect(getSipTrunkStatus).not.toHaveBeenCalled()
  })

  it('a hub the caller does not act in is refused 403, with no failure class', async () => {
    const getSipTrunkStatus = vi.fn()
    const res = await makeApp(['telephony:view-providers'], { getSipTrunkStatus })
      .request('/sip-trunk?provider=asterisk&hubId=other-hub')

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Access denied' })
    expect(getSipTrunkStatus).not.toHaveBeenCalled()
  })

  it('a provider with no saved configuration is an answer (200, nothing provisioned), not a failure', async () => {
    const res = await makeApp(['telephony:view-providers'], {
      getSipTrunkStatus: vi.fn().mockResolvedValue({ provisioned: false }),
    }).request('/sip-trunk?provider=asterisk')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ provisioned: false })
  })

  it.each([
    [400, 'Provider asterisk cannot report its SIP trunk'],
    [424, 'Provider not configured — call /configure first'],
  ])('a local %i stays a %i', async (status, message) => {
    const res = await makeApp(['telephony:view-providers'], {
      getSipTrunkStatus: vi.fn().mockRejectedValue(new ProviderApiError(message, status, 'local')),
    }).request('/sip-trunk?provider=asterisk')

    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: message })
  })
})
