/**
 * The self-hosted PBX's ARI endpoint is the deployment's (#1332), so the provider-setup
 * service neither accepts one from a hub nor needs a hub to have configured Asterisk before
 * it provisions the one PBX-wide trunk. The only thing it writes to the database is the
 * carrier's addresses, the SIP edge's allowlist.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@worker/db'
import { ProviderSetup, ProviderApiError, registerAllProviders } from '@worker/services/provider-setup'
import { declareDeploymentAri } from '../helpers/deployment-ari'
import { declareDeploymentSipEdge } from '../helpers/deployment-sip-edge'

const allowlistOnly = {
  insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
} as unknown as Database
const setup = () => new ProviderSetup(allowlistOnly, 'k'.repeat(64), 'https://hotline.example.org')

let restoreAri: () => void
let restoreEdge: () => void
let origins: Set<string>

beforeEach(() => {
  registerAllProviders()
  restoreAri = declareDeploymentAri()
  restoreEdge = declareDeploymentSipEdge()
  origins = new Set()
  vi.stubGlobal('fetch', async (input: string | URL) => {
    origins.add(new URL(String(input)).origin)
    return new Response(null, { status: 204 })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreAri()
  restoreEdge()
})

describe('ProviderSetup.configure — asterisk', () => {
  it.each<Record<string, string>>([
    { ariUrl: 'http://attacker.example:8088' },
    { ariUsername: 'llamenos' },
    { ariPassword: 'secret' },
  ])('refuses %j: the ARI endpoint is not a field an admin supplies', async (credentials) => {
    const err = await setup()
      .configure('asterisk', credentials, 'hub-1', '+15551234567', undefined, 'hub')
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).statusCode).toBe(400)
    expect((err as ProviderApiError).message).toContain(Object.keys(credentials)[0])
  })
})

describe('ProviderSetup.createSipTrunk — asterisk', () => {
  it('provisions on the deployment\'s PBX with no hub and no stored provider config', async () => {
    const trunk = await setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example' })
    expect(trunk.sipProvider).toBe('sip.carrier.example')
    expect([...origins]).toEqual(['http://asterisk:8088', 'http://kamailio:5070'])
  })

  it('does not take the hub it is handed as a PBX to provision on', async () => {
    await setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example' }, 'hub-1')
    expect([...origins]).toEqual(['http://asterisk:8088', 'http://kamailio:5070'])
  })

  it('answers 503 when the deployment declares no PBX', async () => {
    restoreAri()
    restoreAri = declareDeploymentAri({ ARI_PASSWORD: undefined })
    const err = await setup().createSipTrunk('asterisk', { domain: 'sip.carrier.example' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).statusCode).toBe(503)
    expect(origins.size).toBe(0)
  })
})
