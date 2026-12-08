/**
 * The Asterisk provider's getSipTrunkStatus against a recorded ARI: what it
 * reads back of the trunk, what it never reads, and what it reports.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asteriskProvider } from '../../services/provider-setup/providers/asterisk'
import { ProviderApiError } from '../../services/provider-setup/types'
import { ProviderSetup, registerAllProviders } from '../../services/provider-setup'
import type { Database } from '../../db'
import { declareDeploymentAri } from '../helpers/deployment-ari'

// The PBX is the deployment's, declared in beforeEach — the credentials a hub saved are not
// consulted, so these are an attempt to point the read somewhere else (#1332).
const CREDENTIALS = { ariUrl: 'http://attacker.example:8088', ariUsername: 'hub', ariPassword: 'hub-pass' }

const tuples = (fields: Record<string, string>) =>
  Object.entries(fields).map(([attribute, value]) => ({ attribute, value }))

/** What ARI holds, by path under /ari: absent means 404 */
let ari: Record<string, unknown>
let requested: string[]
let restoreAri: () => void

beforeEach(() => {
  restoreAri = declareDeploymentAri()
  requested = []
  ari = {}
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('http://asterisk:8088')
    expect(init.method ?? 'GET').toBe('GET')
    expect(new Headers(init.headers).get('authorization')).toBe(`Basic ${btoa('llamenos:ari-pass')}`)
    const path = url.pathname.replace(/^\/ari\//, '')
    requested.push(path)
    return path in ari
      ? new Response(JSON.stringify(ari[path]), { status: 200 })
      : new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreAri()
})

const CONFIG = 'asterisk/config/dynamic/res_pjsip'

describe('asteriskProvider.getSipTrunkStatus', () => {
  it('reports no trunk when the PBX holds none', async () => {
    await expect(asteriskProvider.getSipTrunkStatus!(CREDENTIALS)).resolves.toEqual({ provisioned: false })
  })

  it('reads an IP-authenticated trunk and the carrier the PBX can reach', async () => {
    ari[`${CONFIG}/aor/trunk`] = tuples({ contact: 'sip:sip.carrier.example:5080' })
    ari['endpoints/PJSIP/trunk'] = { technology: 'PJSIP', resource: 'trunk', state: 'online' }

    await expect(asteriskProvider.getSipTrunkStatus!(CREDENTIALS)).resolves.toEqual({
      provisioned: true,
      domain: 'sip.carrier.example:5080',
      authentication: 'ip',
      username: undefined,
      carrier: 'reachable',
    })
  })

  it('reads a registration trunk with its username, and an unreachable carrier', async () => {
    ari[`${CONFIG}/aor/trunk`] = tuples({ contact: 'sip:sip.carrier.example' })
    ari[`${CONFIG}/registration/trunk`] = tuples({
      client_uri: 'sip:carrier-user@sip.carrier.example',
      server_uri: 'sip:sip.carrier.example',
    })
    ari['endpoints/PJSIP/trunk'] = { state: 'offline' }

    await expect(asteriskProvider.getSipTrunkStatus!(CREDENTIALS)).resolves.toMatchObject({
      provisioned: true,
      authentication: 'registration',
      username: 'carrier-user',
      carrier: 'unreachable',
    })
  })

  it('says the carrier is unknown when the PBX has not probed it yet', async () => {
    ari[`${CONFIG}/aor/trunk`] = tuples({ contact: 'sip:sip.carrier.example' })
    ari['endpoints/PJSIP/trunk'] = { state: 'unknown' }

    await expect(asteriskProvider.getSipTrunkStatus!(CREDENTIALS)).resolves.toMatchObject({ carrier: 'unknown' })
  })

  it('never reads the auth object, where the carrier password lives', async () => {
    ari[`${CONFIG}/aor/trunk`] = tuples({ contact: 'sip:sip.carrier.example' })
    ari[`${CONFIG}/registration/trunk`] = tuples({ client_uri: 'sip:carrier-user@sip.carrier.example' })
    ari[`${CONFIG}/auth/trunk-auth`] = tuples({ username: 'carrier-user', password: 'carrier-issued-secret' })

    const status = await asteriskProvider.getSipTrunkStatus!(CREDENTIALS)

    expect(requested.some((path) => path.includes('/auth/'))).toBe(false)
    expect(JSON.stringify(status)).not.toContain('carrier-issued-secret')
  })

  it('answers 503 and asks nothing when the deployment declares no PBX', async () => {
    restoreAri()
    restoreAri = declareDeploymentAri({ ARI_PASSWORD: undefined })

    await expect(asteriskProvider.getSipTrunkStatus!(CREDENTIALS)).rejects.toMatchObject({ statusCode: 503 })
    expect(requested).toEqual([])
  })

  it('refuses when the PBX refuses the read, rather than reporting no trunk', async () => {
    vi.stubGlobal('fetch', async () => new Response('denied', { status: 401 }))

    await expect(asteriskProvider.getSipTrunkStatus!(CREDENTIALS)).rejects.toBeInstanceOf(ProviderApiError)
  })
})

describe('ProviderSetup.getSipTrunkStatus — the self-hosted PBX', () => {
  it('is read where it is written: from the PBX, whether or not any provider config was saved', async () => {
    registerAllProviders()
    ari[`${CONFIG}/aor/trunk`] = tuples({ contact: 'sip:sip.carrier.example' })
    // The write needs no saved config, so the read must not look for one: any query throws.
    const service = new ProviderSetup({} as Database, '0'.repeat(64), 'https://hotline.example')

    await expect(service.getSipTrunkStatus('asterisk')).resolves.toMatchObject({
      provisioned: true,
      domain: 'sip.carrier.example',
    })
  })
})
