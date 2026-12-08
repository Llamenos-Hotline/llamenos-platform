/**
 * FreeSWITCH offers no trunk provisioning (#1333): a gateway persists only as a
 * file on the FreeSWITCH host, which this server cannot write. It must say so,
 * and send the PBX nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freeswitchProvider } from '../../../../apps/worker/services/provider-setup/providers/freeswitch'
import { ProviderApiError } from '../../../../apps/worker/services/provider-setup/types'
import { recordApi, type RecordedApi } from './recorded-api'

vi.mock('../../../../apps/worker/lib/safe-fetch', () => ({
  safeFetch: (url: string, init?: RequestInit) => fetch(url, init),
}))

let api: RecordedApi

beforeEach(() => {
  api = recordApi(() => ({}))
})

afterEach(() => vi.unstubAllGlobals())

describe('freeswitchProvider.createSipTrunk', () => {
  it('is not a capability the provider claims', () => {
    expect(freeswitchProvider.capabilities).not.toContain('sipTrunks')
  })

  it('refuses, and sends nothing to the PBX', async () => {
    const err = await freeswitchProvider
      .createSipTrunk(
        { eslHost: 'freeswitch.internal', eslPassword: 'esl' },
        { domain: 'sip.carrier.example', username: 'acct', password: 'carrier-secret' },
      )
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderApiError)
    expect((err as ProviderApiError).statusCode).toBe(400)
    expect((err as ProviderApiError).message).toContain('on the FreeSWITCH host')
    expect(api.calls).toHaveLength(0)
  })
})
