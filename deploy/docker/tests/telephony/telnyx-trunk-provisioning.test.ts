/**
 * The Telnyx provider's createSipTrunk against a recorded API: a SIP connection
 * that actually holds the operator's PBX address, and no credentials — a
 * connection authenticated by address uses none (#1333).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { telnyxProvider } from '../../../../apps/worker/services/provider-setup/providers/telnyx'
import { ProviderApiError } from '../../../../apps/worker/services/provider-setup/types'
import { recordApi, type RecordedApi } from './recorded-api'

vi.mock('../../../../apps/worker/lib/safe-fetch', () => ({
  safeFetch: (url: string, init?: RequestInit) => fetch(url, init),
}))

const CREDENTIALS = { apiKey: 'KEY-account' }
const API = 'https://api.telnyx.com/v2'

let api: RecordedApi

beforeEach(() => {
  api = recordApi(() => ({ data: { id: 'conn-1' } }))
})

afterEach(() => vi.unstubAllGlobals())

const sent = () => api.calls.map((c) => `${c.method} ${c.url}`)

describe('telnyxProvider.createSipTrunk', () => {
  it('gives a hostname PBX an FQDN connection holding its name and port', async () => {
    const trunk = await telnyxProvider.createSipTrunk(CREDENTIALS, { domain: 'pbx.example.org' })

    expect(sent()).toEqual([`POST ${API}/fqdn_connections`, `POST ${API}/fqdns`])
    expect(api.calls[1].body).toEqual({ connection_id: 'conn-1', fqdn: 'pbx.example.org', port: 5060, dns_record_type: 'a' })
    expect(trunk).toEqual({ sipProvider: 'sip.telnyx.com', connectionId: 'conn-1' })
  })

  it('gives an IPv4 PBX an IP connection holding its address and port', async () => {
    const trunk = await telnyxProvider.createSipTrunk(CREDENTIALS, { domain: '203.0.113.10:5070' })

    expect(sent()).toEqual([`POST ${API}/ip_connections`, `POST ${API}/ips`])
    expect(api.calls[1].body).toEqual({ connection_id: 'conn-1', ip_address: '203.0.113.10', port: 5070 })
    expect(trunk).toEqual({ sipProvider: 'sip.telnyx.com', connectionId: 'conn-1' })
  })

  it('fails when Telnyx refuses the address: a connection without one routes nowhere', async () => {
    api.statusFor[`POST ${API}/fqdns`] = 422
    await expect(telnyxProvider.createSipTrunk(CREDENTIALS, { domain: 'pbx.example.org' })).rejects.toMatchObject({
      message: "Failed to add the PBX's address to the Telnyx SIP connection",
      upstreamStatus: 422,
    })
  })

  it.each([
    [{ domain: 'pbx.example.org', username: 'acct', password: 'secret-1' }, 'username, password'],
    [{ domain: 'pbx.example.org', inboundMatch: ['203.0.113.7'] }, 'inboundMatch'],
    [{ domain: 'pbx.example.org/x' }, 'host name or IPv4 address'],
  ])('refuses %j before creating anything, rather than dropping it', async (request, reason) => {
    const err = await telnyxProvider.createSipTrunk(CREDENTIALS, request).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).statusCode).toBe(400)
    expect((err as ProviderApiError).message).toContain(reason)
    expect(api.calls).toHaveLength(0)
  })
})
