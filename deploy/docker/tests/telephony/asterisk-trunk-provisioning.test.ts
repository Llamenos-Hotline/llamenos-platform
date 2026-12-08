/**
 * The Asterisk provider's createSipTrunk against a recorded ARI: what it writes,
 * in what order, and what it refuses. run-call-e2e.sh proves the same trunk
 * routes real calls; this pins the shape of what reaches the PBX.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asteriskProvider, TRUNK_HEADER } from '../../../../apps/worker/services/provider-setup/providers/asterisk'
import { ProviderApiError } from '../../../../apps/worker/services/provider-setup/types'
import { declareDeploymentAri } from '../../../../apps/worker/__tests__/helpers/deployment-ari'
import { declareDeploymentSipEdge, TEST_SIP_EDGE } from '../../../../apps/worker/__tests__/helpers/deployment-sip-edge'

// The PBX is the deployment's (ARI_REST_URL, ARI_USERNAME, ARI_PASSWORD), declared in
// beforeEach — the credentials a hub saved are not consulted, so none are passed (#1332).
const CREDENTIALS = {}
const CARRIER_PASSWORD = 'carrier-issued-secret'

interface AriCall {
  method: string
  object: string
  fields?: Record<string, string>
}

let calls: AriCall[]
/** Every origin the app wrote to */
let origins: Set<string>
let restoreAri: () => void
let restoreEdge: () => void
/** Status ARI answers with, by "METHOD type/id"; anything unlisted is 200 (PUT) or 204 (DELETE) */
let statusFor: Record<string, number>

beforeEach(() => {
  restoreAri = declareDeploymentAri()
  restoreEdge = declareDeploymentSipEdge()
  calls = []
  origins = new Set()
  statusFor = {}
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const prefix = '/ari/asterisk/config/dynamic/res_pjsip/'
    origins.add(url.origin)
    expect(url.pathname.startsWith(prefix)).toBe(true)
    expect(new Headers(init.headers).get('authorization')).toBe(`Basic ${btoa('llamenos:ari-pass')}`)
    const method = init.method ?? 'GET'
    const object = url.pathname.slice(prefix.length)
    const body = init.body ? (JSON.parse(String(init.body)) as { fields: Array<{ attribute: string; value: string }> }) : undefined
    calls.push({
      method,
      object,
      fields: body && Object.fromEntries(body.fields.map((f) => [f.attribute, f.value])),
    })
    const status = statusFor[`${method} ${object}`] ?? (method === 'DELETE' ? 204 : 200)
    return new Response(status === 204 ? null : JSON.stringify(status < 300 ? [] : { message: 'nope' }), { status })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreAri()
  restoreEdge()
})

/** What the identify matches: the trunk's id and this deployment's secret, as the edge stamps them */
const MATCH_HEADER = `X-Llamenos-Trunk: trunk.${TEST_SIP_EDGE.SIP_TRUNK_HEADER_SECRET}`

const put = (object: string) => calls.find((c) => c.method === 'PUT' && c.object === object)

describe('asteriskProvider.createSipTrunk', () => {
  it('writes an IP-authenticated trunk from scratch: aor, endpoint, identify — no auth, no registration', async () => {
    const trunk = await asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example:5080' })

    expect(calls.map((c) => `${c.method} ${c.object}`)).toEqual([
      'DELETE registration/trunk',
      'DELETE identify/trunk',
      'DELETE endpoint/trunk',
      'DELETE aor/trunk',
      'DELETE auth/trunk-auth',
      'PUT aor/trunk',
      'PUT endpoint/trunk',
      'PUT identify/trunk',
    ])
    expect(put('aor/trunk')?.fields).toMatchObject({ contact: 'sip:sip.carrier.example:5080' })
    expect(put('endpoint/trunk')?.fields).toMatchObject({ context: 'from-trunk', aors: 'trunk' })
    expect(put('endpoint/trunk')?.fields).not.toHaveProperty('outbound_auth')
    // The trunk is identified by the header the edge stamps on the carrier's
    // requests, never by source address: the PBX only ever sees the edge's.
    expect(put('identify/trunk')?.fields).toEqual({ endpoint: 'trunk', match_header: MATCH_HEADER })
    expect(trunk).toEqual({ sipProvider: 'sip.carrier.example:5080', sipUsername: undefined, carrierSources: ['sip.carrier.example'] })
  })

  it('lets nothing a client writes select the trunk endpoint: identify_by is the header and nothing else (#3249)', async () => {
    for (const request of [{ domain: 'sip.carrier.example' }, { domain: 'sip.carrier.example', username: 'acct-1234', password: CARRIER_PASSWORD }]) {
      calls = []
      await asteriskProvider.createSipTrunk(CREDENTIALS, request)
      // The trunk has no inbound auth; Asterisk's default identify_by includes `username`,
      // which would make a From user of `trunk` the carrier.
      expect(put('endpoint/trunk')?.fields).toHaveProperty('identify_by', 'header')
      expect(put('endpoint/trunk')?.fields).not.toHaveProperty('auth')
    }
  })

  it('never identifies the trunk by source address, whatever the operator lists', async () => {
    await asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example', inboundMatch: ['203.0.113.7', '198.51.100.0/24'] })
    const fields = put('identify/trunk')?.fields ?? {}
    // `match` is res_pjsip's source-address identification: behind the edge it
    // would name the edge and make everything the edge relays the carrier.
    expect(Object.keys(fields).sort()).toEqual(['endpoint', 'match_header'])
    expect(fields.match_header).toBe(`${TRUNK_HEADER}: trunk.${TEST_SIP_EDGE.SIP_TRUNK_HEADER_SECRET}`)
  })

  it('accepts the carrier\'s own addresses as the edge\'s allowlist', async () => {
    await expect(
      asteriskProvider.createSipTrunk(CREDENTIALS, {
        domain: 'sip.carrier.example',
        inboundMatch: ['203.0.113.7', '198.51.100.0/24', '10.0.0.0/8', 'sip2.carrier.example'],
      }),
    ).resolves.toBeDefined()
  })

  it('sets a caller ID with a name and no number, so astdb cannot turn it into the caller number "unknown"', async () => {
    await asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example' })
    const callerid = put('endpoint/trunk')?.fields?.callerid ?? ''
    expect(callerid).not.toBe('')
    // Asterisk parses a number out of <...> or out of a bare numeric string.
    expect(callerid).not.toMatch(/[<>]/)
    expect(callerid).toMatch(/[A-Za-z]/)
  })

  it('writes a registration trunk with the carrier-issued credentials, and never returns the password', async () => {
    const trunk = await asteriskProvider.createSipTrunk(CREDENTIALS, {
      domain: 'sip.carrier.example',
      username: 'acct-1234',
      password: CARRIER_PASSWORD,
      inboundMatch: ['203.0.113.0/24', 'sip2.carrier.example'],
    })

    const puts = calls.filter((c) => c.method === 'PUT').map((c) => c.object)
    // Each object refers only to ones written before it.
    expect(puts).toEqual(['auth/trunk-auth', 'aor/trunk', 'endpoint/trunk', 'identify/trunk', 'registration/trunk'])
    expect(put('auth/trunk-auth')?.fields).toEqual({ auth_type: 'userpass', username: 'acct-1234', password: CARRIER_PASSWORD })
    expect(put('endpoint/trunk')?.fields).toMatchObject({
      outbound_auth: 'trunk-auth',
      from_user: 'acct-1234',
      from_domain: 'sip.carrier.example',
    })
    // `inboundMatch` is the EDGE's allowlist of the carrier's addresses: it
    // reaches no object on the PBX.
    expect(put('identify/trunk')?.fields).toEqual({ endpoint: 'trunk', match_header: MATCH_HEADER })
    expect(JSON.stringify(calls)).not.toContain('203.0.113.0/24')
    expect(JSON.stringify(calls)).not.toContain('sip2.carrier.example')
    expect(put('registration/trunk')?.fields).toMatchObject({
      outbound_auth: 'trunk-auth',
      server_uri: 'sip:sip.carrier.example',
      client_uri: 'sip:acct-1234@sip.carrier.example',
    })
    // No `line`: it is a second way to identify the trunk, outside the header (#3249).
    // And no `endpoint`, which Asterisk refuses on a registration without `line`.
    expect(put('registration/trunk')?.fields).not.toHaveProperty('line')
    expect(put('registration/trunk')?.fields).not.toHaveProperty('endpoint')
    // The password reached the PBX's auth object and nothing else.
    expect(calls.filter((c) => JSON.stringify(c.fields ?? {}).includes(CARRIER_PASSWORD)).map((c) => c.object)).toEqual(['auth/trunk-auth'])
    expect(JSON.stringify(trunk)).not.toContain(CARRIER_PASSWORD)
    expect(trunk).toEqual({
      sipProvider: 'sip.carrier.example',
      sipUsername: 'acct-1234',
      carrierSources: ['203.0.113.0/24', 'sip2.carrier.example'],
    })
  })

  it('treats a missing object as already removed, but stops on any other refusal', async () => {
    statusFor['DELETE registration/trunk'] = 404
    statusFor['DELETE auth/trunk-auth'] = 404
    await expect(asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example' })).resolves.toBeDefined()

    calls = []
    statusFor = { 'DELETE endpoint/trunk': 500 }
    await expect(asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example' })).rejects.toMatchObject({
      // The PBX's 500 is its own verdict: this API answers 502 and keeps the PBX's status for the log
      statusCode: 502,
      upstreamStatus: 500,
      code: 'PROVIDER_UPSTREAM_UNAVAILABLE',
      message: "Asterisk refused to remove the SIP trunk's endpoint",
    })
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('reports which object Asterisk rejected, without the credentials in the message', async () => {
    statusFor['PUT registration/trunk'] = 400
    const err = await asteriskProvider
      .createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example', username: 'acct-1234', password: CARRIER_PASSWORD })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).message).toBe("Asterisk rejected the SIP trunk's registration")
    expect((err as ProviderApiError).toSafeString()).not.toContain(CARRIER_PASSWORD)
  })

  it.each([
    [{ domain: 'sip.carrier.example', username: 'acct-1234' }, 'Set both the carrier username and password'],
    [{ domain: 'sip.carrier.example', password: CARRIER_PASSWORD }, 'Set both the carrier username and password'],
    [{ domain: 'sip:carrier.example' }, 'Carrier SIP host'],
    [{ domain: 'carrier.example\n[evil]' }, 'Carrier SIP host'],
    [{ domain: 'sip.carrier.example', username: 'a b', password: 'x' }, 'Carrier username'],
    [{ domain: 'sip.carrier.example', inboundMatch: [] }, 'Inbound addresses'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['10.0.0.0/8,0.0.0.0/0'] }, 'Inbound addresses'],
    // The edge and the PBX are never the carrier: naming either — the old way to
    // make a trunk work behind the edge — makes everything the edge relays the trunk.
    [{ domain: 'sip.carrier.example', inboundMatch: ['kamailio'] }, 'not the carrier'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['KAMAILIO'] }, 'not the carrier'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['203.0.113.7', 'asterisk'] }, 'not the carrier'],
    // the PBX's own name, as the app reaches it (ARI_REST_URL)
    [{ domain: 'sip.carrier.example', inboundMatch: ['Asterisk'] }, 'not the carrier'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['localhost'] }, 'not the carrier'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['127.0.0.1'] }, 'not the carrier'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['0.0.0.0'] }, 'not the carrier'],
    // a network wide enough to be everyone is not a carrier
    [{ domain: 'sip.carrier.example', inboundMatch: ['0.0.0.0/0'] }, 'not the carrier'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['10.0.0.0/7'] }, 'too wide'],
    // the app is the allowlist's only writer, so what the edge cannot match is refused here
    [{ domain: 'sip.carrier.example', inboundMatch: ['10.0.0.0/33'] }, 'IPv4 CIDR'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['carrier.example/24'] }, 'IPv4 CIDR'],
    [{ domain: 'sip.carrier.example', inboundMatch: ['256.1.1.1'] }, 'IPv4 addresses'],
    // with no list the carrier's SIP host is the allowlist, so it is held to the same rule
    [{ domain: 'kamailio' }, 'not the carrier'],
    [{ domain: '127.0.0.1:5060' }, 'not the carrier'],
    // the edge holds the whole resolved list in a fixed buffer, so it is bounded here
    [{ domain: 'sip.carrier.example', inboundMatch: Array.from({ length: 65 }, (_, i) => `203.0.113.${i}`) }, 'at most 64'],
  ])('refuses %j before touching the PBX', async (request, reason) => {
    const err = await asteriskProvider.createSipTrunk(CREDENTIALS, request).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).statusCode).toBe(400)
    expect((err as ProviderApiError).message).toContain(reason)
    expect(calls).toHaveLength(0)
  })

  it('writes to the PBX the deployment declared, and only to it', async () => {
    await asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example' })
    expect([...origins]).toEqual(['http://asterisk:8088'])
  })

  // Not tenant input, so not an SSRF question: the multi-host Ansible layout puts the PBX on a private address.
  it.each(['http://10.0.0.5:8088/ari', 'http://127.0.0.1:8088/ari'])(
    'provisions on a deployment-declared private host (%s)',
    async (ariRestUrl) => {
      restoreAri()
      restoreAri = declareDeploymentAri({ ARI_REST_URL: ariRestUrl })
      await asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example' })
      expect([...origins]).toEqual([new URL(ariRestUrl).origin])
      expect(put('endpoint/trunk')).toBeDefined()
    },
  )

  it('ignores any ARI endpoint in the credentials a caller passes', async () => {
    await asteriskProvider.createSipTrunk(
      { ariUrl: 'http://attacker.example:8088', ariUsername: 'x', ariPassword: 'y' },
      { domain: 'sip.carrier.example' },
    )
    expect([...origins]).toEqual(['http://asterisk:8088'])
  })

  it.each(['ARI_REST_URL', 'ARI_USERNAME', 'ARI_PASSWORD'] as const)(
    'refuses with 503 and touches nothing when the deployment does not declare %s',
    async (name) => {
      restoreAri()
      restoreAri = declareDeploymentAri({ [name]: undefined })
      const err = await asteriskProvider.createSipTrunk(CREDENTIALS, { domain: 'sip.carrier.example' }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ProviderApiError)
      expect((err as ProviderApiError).statusCode).toBe(503)
      expect((err as ProviderApiError).message).toContain(name)
      expect(calls).toHaveLength(0)
    },
  )
})
