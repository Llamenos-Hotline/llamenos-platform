/**
 * The app's half of the SIP edge (#3579, #3240): what the deployment declares,
 * the carrier list the edge pulls, the route it pulls it from, and the one write
 * that gives the PBX its identify and the edge its allowlist together.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import type { Database } from '@worker/db'

// app.ts imports the Bun-native db driver; only the route table is exercised here.
vi.mock('@worker/db', () => ({ createDatabase: vi.fn(), getDb: vi.fn(), closeDb: vi.fn(), schema: {} }))

import app from '@worker/app'
import { requireDeploymentSipEdge, sipEdgeToken } from '@worker/lib/deployment-sip-edge'
import { createCarrierResolver, reloadSipEdge } from '@worker/lib/sip-edge-carriers'
import { ProviderSetup, ProviderApiError, registerAllProviders } from '@worker/services/provider-setup'
import { declareDeploymentAri } from '../helpers/deployment-ari'
import { declareDeploymentSipEdge, TEST_SIP_EDGE } from '../helpers/deployment-sip-edge'

let restoreEdge: () => void
let restoreAri: () => void

beforeEach(() => {
  restoreEdge = declareDeploymentSipEdge()
  restoreAri = declareDeploymentAri()
  registerAllProviders()
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreAri()
  restoreEdge()
})

describe('the SIP edge a deployment declares', () => {
  it('is the header secret and the edge token', () => {
    expect(requireDeploymentSipEdge()).toEqual({
      trunkHeaderSecret: TEST_SIP_EDGE.SIP_TRUNK_HEADER_SECRET,
      token: TEST_SIP_EDGE.SIP_EDGE_TOKEN,
      controlUrl: TEST_SIP_EDGE.SIP_EDGE_CONTROL_URL,
    })
  })

  it.each(['SIP_TRUNK_HEADER_SECRET', 'SIP_EDGE_TOKEN'] as const)('names %s when it is missing', (name) => {
    restoreEdge()
    restoreEdge = declareDeploymentSipEdge({ [name]: undefined })
    expect(() => requireDeploymentSipEdge()).toThrow(name)
  })

  // The value is written into a SIP header and an Asterisk `match_header`, where a
  // value wrapped in slashes is a REGEX: only a plain token may pass.
  it.each(['short', 'trunk', `/${'.'.repeat(40)}/`, `${'a1'.repeat(20)} x`, `${'a1'.repeat(20)}\r\nX: y`])(
    'refuses %j as the header secret',
    (value) => {
      restoreEdge()
      restoreEdge = declareDeploymentSipEdge({ SIP_TRUNK_HEADER_SECRET: value })
      expect(() => requireDeploymentSipEdge()).toThrow('SIP_TRUNK_HEADER_SECRET')
    },
  )

  it('treats a token that is too short to be a secret as not declared', () => {
    restoreEdge()
    restoreEdge = declareDeploymentSipEdge({ SIP_EDGE_TOKEN: 'changeme' })
    expect(sipEdgeToken()).toBeNull()
  })
})

describe('the carrier list the edge is given', () => {
  let dns: Record<string, string[]>
  const resolver = () =>
    createCarrierResolver(async (host) => {
      const found = dns[host]
      if (!found) throw new Error(`ENOTFOUND ${host}`)
      return found
    })

  beforeEach(() => {
    dns = { 'sip.carrier.example': ['192.0.2.50', '192.0.2.51'] }
  })

  it('is CIDRs: addresses as /32, networks as written, hostnames resolved, without duplicates', async () => {
    const cidrs = await resolver()(['203.0.113.7', '198.51.100.0/24', 'sip.carrier.example', '192.0.2.50'])
    expect(cidrs).toEqual(['203.0.113.7/32', '198.51.100.0/24', '192.0.2.50/32', '192.0.2.51/32'])
  })

  it('keeps a hostname\'s last addresses through a failed lookup, and leaves out one it never resolved', async () => {
    const resolve = resolver()
    const entries = ['203.0.113.7', 'sip.carrier.example', 'gone.carrier.example']
    await resolve(entries)
    dns = {}
    expect(await resolve(entries)).toEqual(['203.0.113.7/32', '192.0.2.50/32', '192.0.2.51/32'])
  })

  it('never lets a hostname name a loopback or unspecified address', async () => {
    dns = { 'sneaky.example': ['127.0.0.1', '0.0.0.0', '192.0.2.9'] }
    expect(await resolver()(['sneaky.example'])).toEqual(['192.0.2.9/32'])
  })
})

describe('the kick after the allowlist changes', () => {
  it('asks the edge to reload, with the edge token', async () => {
    const fetched = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetched)
    await reloadSipEdge()
    expect(fetched).toHaveBeenCalledTimes(1)
    const [url, init] = fetched.mock.calls[0] as unknown as [string, RequestInit]
    expect(String(url)).toBe('http://kamailio:5070/carriers/reload')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TEST_SIP_EDGE.SIP_EDGE_TOKEN}`)
    // Kamailio reads an HTTP request's end from Content-Length.
    expect(init.body).toBeTruthy()
  })

  it('does not fail the operator\'s request when the edge is unreachable: it pulls on its own timer', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED')
    })
    await expect(reloadSipEdge()).resolves.toBeUndefined()
  })
})

describe('GET /internal/sip-edge/carrier-sources', () => {
  const list = [{ cidr: '203.0.113.7/32', trunkId: 'trunk' }]
  const providerSetup = { sipEdgeCarrierSources: vi.fn(async () => list) }

  function server() {
    const root = new Hono<AppEnv>()
    root.use('*', async (c, next) => {
      c.set('services', { providerSetup } as unknown as AppEnv['Variables']['services'])
      await next()
    })
    root.route('/', app as unknown as Hono<AppEnv>)
    return root
  }
  const get = (path: string, token?: string) =>
    server().request(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} }, { ENVIRONMENT: 'production' })

  beforeEach(() => providerSetup.sipEdgeCarrierSources.mockClear())

  it('answers the edge with the list and nothing else', async () => {
    const res = await get('/internal/sip-edge/carrier-sources', TEST_SIP_EDGE.SIP_EDGE_TOKEN)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(list)
  })

  it.each([undefined, 'wrong', TEST_SIP_EDGE.SIP_TRUNK_HEADER_SECRET])('refuses bearer %j', async (token) => {
    const res = await get('/internal/sip-edge/carrier-sources', token)
    expect(res.status).toBe(401)
    expect(providerSetup.sipEdgeCarrierSources).not.toHaveBeenCalled()
  })

  it('does not exist on a deployment with no edge token', async () => {
    restoreEdge()
    restoreEdge = declareDeploymentSipEdge({ SIP_EDGE_TOKEN: undefined })
    expect((await get('/internal/sip-edge/carrier-sources', '')).status).toBe(404)
  })

  it('is not part of the public API: nothing serves it under /api', async () => {
    const res = await get('/api/internal/sip-edge/carrier-sources', TEST_SIP_EDGE.SIP_EDGE_TOKEN)
    // /api is session-authenticated: the edge token is no credential there.
    expect(res.status).toBe(401)
    expect(providerSetup.sipEdgeCarrierSources).not.toHaveBeenCalled()
  })
})

describe('ProviderSetup writes the identify and the edge\'s allowlist together', () => {
  let stored: string[] | undefined
  let order: string[]
  let ariStatus: number

  const db = {
    insert: () => ({
      values: (row: { sipCarrierSources: string[] }) => ({
        onConflictDoUpdate: async () => {
          stored = row.sipCarrierSources
          order.push('allowlist stored')
        },
      }),
    }),
  } as unknown as Database
  const setup = () => new ProviderSetup(db, 'k'.repeat(64), 'https://hotline.example.org')

  beforeEach(() => {
    stored = undefined
    order = []
    ariStatus = 204
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input))
      order.push(url.host === 'kamailio:5070' ? 'edge reload' : `${init.method} ${url.pathname.split('res_pjsip/')[1]}`)
      return new Response(null, { status: init.method === 'PUT' ? ariStatus : 204 })
    })
  })

  it('stores the carrier\'s addresses once the PBX has the trunk, then tells the edge', async () => {
    await setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example', inboundMatch: [' 203.0.113.7', '198.51.100.0/24'] })
    expect(stored).toEqual(['203.0.113.7', '198.51.100.0/24'])
    expect(order.slice(-3)).toEqual(['PUT identify/trunk', 'allowlist stored', 'edge reload'])
  })

  it('allows the carrier\'s SIP host when the operator lists no addresses, so one call is enough', async () => {
    await setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example:5080' })
    expect(stored).toEqual(['sip.carrier.example'])
  })

  it('leaves the allowlist alone when the PBX refuses the trunk', async () => {
    ariStatus = 500
    await expect(setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example' })).rejects.toBeInstanceOf(ProviderApiError)
    expect(stored).toBeUndefined()
    expect(order).not.toContain('edge reload')
  })

  it.each(['SIP_TRUNK_HEADER_SECRET', 'SIP_EDGE_TOKEN'] as const)(
    'refuses with 503 and touches nothing when the deployment does not declare %s',
    async (name) => {
      restoreEdge()
      restoreEdge = declareDeploymentSipEdge({ [name]: undefined })
      const err = await setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example' }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ProviderApiError)
      expect((err as ProviderApiError).statusCode).toBe(503)
      expect((err as ProviderApiError).message).toContain(name)
      expect(order).toEqual([])
    },
  )
})
