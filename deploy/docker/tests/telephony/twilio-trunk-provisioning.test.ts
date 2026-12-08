/**
 * The Twilio provider's createSipTrunk against a recorded API: an Elastic SIP
 * trunk whose origination URI is the operator's PBX, and no credentials — none
 * would authenticate anything (#1333).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { twilioProvider } from '../../../../apps/worker/services/provider-setup/providers/twilio'
import { ProviderApiError } from '../../../../apps/worker/services/provider-setup/types'
import { recordApi, type RecordedApi } from './recorded-api'

vi.mock('../../../../apps/worker/lib/safe-fetch', () => ({
  safeFetch: (url: string, init?: RequestInit) => fetch(url, init),
}))

const CREDENTIALS = { accountSid: 'AC-account', authToken: 'account-token' }
const TRUNKS = 'https://trunking.twilio.com/v1/Trunks'

let api: RecordedApi

beforeEach(() => {
  api = recordApi(() => ({ sid: 'TK123' }))
})

afterEach(() => vi.unstubAllGlobals())

describe('twilioProvider.createSipTrunk', () => {
  it('creates a trunk and points its origination URI at the PBX — and nothing else', async () => {
    const trunk = await twilioProvider.createSipTrunk(CREDENTIALS, { domain: 'pbx.example.org:5070' })

    expect(api.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${TRUNKS}`, `POST ${TRUNKS}/TK123/OriginationUrls`])
    expect(api.calls[1].body).toMatchObject({ SipUrl: 'sip:pbx.example.org:5070', Enabled: 'true' })
    // No username or password: no credential list exists for them to belong to.
    expect(trunk).toEqual({ sipProvider: 'sip.twilio.com', trunkSid: 'TK123' })
  })

  it('answers the same shape for test credentials, without calling Twilio', async () => {
    const trunk = await twilioProvider.createSipTrunk(
      { accountSid: 'AC00000000000000000000000000000000' },
      { domain: 'pbx.example.org' },
    )
    expect(trunk).toEqual({ sipProvider: 'sip.twilio.com', trunkSid: 'TK_test_mock' })
    expect(api.calls).toHaveLength(0)
  })

  it.each([
    [{ domain: 'pbx.example.org', username: 'acct', password: 'secret-1' }, 'username, password'],
    [{ domain: 'pbx.example.org', password: 'secret-1' }, 'password'],
    [{ domain: 'pbx.example.org', inboundMatch: ['203.0.113.7'] }, 'inboundMatch'],
    [{ domain: 'sip:pbx.example.org' }, 'host name or IPv4 address'],
    [{ domain: 'pbx.example.org:70000' }, 'host name or IPv4 address'],
  ])('refuses %j before creating anything, rather than dropping it', async (request, reason) => {
    const err = await twilioProvider.createSipTrunk(CREDENTIALS, request).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).statusCode).toBe(400)
    expect((err as ProviderApiError).message).toContain(reason)
    expect((err as ProviderApiError).message).not.toContain('secret-1')
    expect(api.calls).toHaveLength(0)
  })

  it('reports a refused origination URI', async () => {
    api.statusFor[`POST ${TRUNKS}/TK123/OriginationUrls`] = 400
    await expect(twilioProvider.createSipTrunk(CREDENTIALS, { domain: 'pbx.example.org' })).rejects.toMatchObject({
      message: 'Failed to configure SIP trunk origination',
      upstreamStatus: 400,
    })
  })
})
