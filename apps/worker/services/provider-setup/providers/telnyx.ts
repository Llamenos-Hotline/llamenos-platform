import { isIPv4 } from 'node:net'
import type {
  OwnedNumber,
  AvailableNumber,
  NumberSearchQuery,
  NumberProvisionRequest,
} from '@protocol/schemas/provider-setup'
import type { ProviderCapabilityImpl, ConnectionTestResult, SipTrunkConfig, SipTrunkRequest, WebhookUrls } from '../types'
import { ProviderApiError, ProviderUpstreamError } from '../types'
import { nowISO, parseOriginationTarget } from '../utils'
import { safeFetch } from '../../../lib/safe-fetch'

export const telnyxProvider: ProviderCapabilityImpl = {
  providerType: 'telnyx',
  capabilities: ['oauth', 'listNumbers', 'provisionNumbers', 'autoWebhooks', 'sipTrunks'],

  async testConnection(credentials: Record<string, unknown>): Promise<ConnectionTestResult> {
    const apiKey = String(credentials.apiKey ?? credentials.accessToken ?? '')
    const start = Date.now()
    try {
      const res = await safeFetch('https://api.telnyx.com/v2/phone_numbers?page[size]=1', {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
      if (!res.ok) {
        await res.text()
        return {
          connected: false,
          latencyMs: Date.now() - start,
          error: `Telnyx API error: ${res.status}`,
          errorType: res.status === 401 ? 'invalid_credentials' : 'unknown',
        } as ConnectionTestResult
      }
      return { connected: true, latencyMs: Date.now() - start }
    } catch (err) {
      return {
        connected: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : 'Network error',
        errorType: 'network_error',
      }
    }
  },

  async listOwnedNumbers(credentials: Record<string, unknown>): Promise<OwnedNumber[]> {
    const apiKey = String(credentials.apiKey ?? credentials.accessToken ?? '')
    const res = await safeFetch('https://api.telnyx.com/v2/phone_numbers?page[size]=250', {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (!res.ok) {
      const text = await res.text()
      throw new ProviderUpstreamError('Failed to list Telnyx numbers', res.status, text)
    }
    const data = (await res.json()) as {
      data: Array<{
        id: string
        phone_number: string
        connection_name: string
        status: string
      }>
    }
    return data.data.map((n) => ({
      id: n.id,
      phoneNumber: n.phone_number,
      providerType: 'telnyx',
      friendlyName: n.connection_name || n.phone_number,
      capabilities: ['voice', 'sms', 'mms'],
      createdAt: nowISO(),
      updatedAt: nowISO(),
    }))
  },

  async searchAvailableNumbers(
    credentials: Record<string, unknown>,
    query: NumberSearchQuery,
  ): Promise<AvailableNumber[]> {
    const apiKey = String(credentials.apiKey ?? credentials.accessToken ?? '')
    const params = new URLSearchParams({ 'filter[limit]': String(Math.min(query.limit ?? 20, 50)) })
    if (query.areaCode) params.set('filter[national_destination_code]', query.areaCode)

    const res = await safeFetch(
      `https://api.telnyx.com/v2/available_phone_numbers?${params.toString()}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    )
    if (!res.ok) {
      const text = await res.text()
      throw new ProviderUpstreamError('Failed to search Telnyx numbers', res.status, text)
    }
    const data = (await res.json()) as {
      data: Array<{
        phone_number: string
        locality?: string
        region?: string
        monthly_price?: string
      }>
    }
    return data.data.map((n) => ({
      phoneNumber: n.phone_number,
      providerType: 'telnyx',
      capabilities: ['voice', 'sms', 'mms'],
      locality: n.locality,
      region: n.region,
      monthlyPrice: n.monthly_price,
    }))
  },

  async provisionNumber(
    credentials: Record<string, unknown>,
    request: NumberProvisionRequest,
  ): Promise<OwnedNumber> {
    const apiKey = String(credentials.apiKey ?? credentials.accessToken ?? '')
    const searchParams = new URLSearchParams({ 'filter[limit]': '1' })
    if (request.phoneNumber) {
      searchParams.set('filter[phone_number][starts_with]', request.phoneNumber)
    }

    const searchRes = await safeFetch(
      `https://api.telnyx.com/v2/available_phone_numbers?${searchParams.toString()}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    )
    if (!searchRes.ok) {
      const text = await searchRes.text()
      throw new ProviderUpstreamError('Failed to search Telnyx numbers', searchRes.status, text)
    }
    const searchData = (await searchRes.json()) as {
      data: Array<{ phone_number: string }>
    }
    if (searchData.data.length === 0) {
      throw new ProviderApiError('No available numbers found', 404, 'No numbers available')
    }
    const phoneNumber = searchData.data[0].phone_number

    const orderRes = await safeFetch('https://api.telnyx.com/v2/number_orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone_numbers: [{ phone_number: phoneNumber }] }),
    })
    if (!orderRes.ok) {
      const text = await orderRes.text()
      throw new ProviderUpstreamError('Failed to provision Telnyx number', orderRes.status, text)
    }
    const orderData = (await orderRes.json()) as {
      data: { id: string; phone_numbers: Array<{ phone_number: string }> }
    }
    return {
      id: orderData.data.id,
      phoneNumber: orderData.data.phone_numbers[0]?.phone_number || phoneNumber,
      providerType: 'telnyx',
      capabilities: ['voice', 'sms', 'mms'],
      createdAt: nowISO(),
      updatedAt: nowISO(),
    }
  },

  async configureWebhooks(
    credentials: Record<string, unknown>,
    numberId: string,
    urls: WebhookUrls,
  ): Promise<void> {
    const apiKey = String(credentials.apiKey ?? credentials.accessToken ?? '')
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    }

    // A TeXML application: Telnyx fetches the call's instructions from voice_url
    // and every later step names its own URL, so a callback's route says which
    // step it belongs to. (A Call Control application posts every event to one
    // webhook URL, which is why a caller could never get past the language menu.)
    // voice_method is post: the signature covers the request body, which a GET
    // does not have.
    const appBody: Record<string, unknown> = {
      friendly_name: `Llamenos - ${urls.voiceIncoming}`,
      voice_url: urls.voiceIncoming,
      voice_method: 'post',
      active: true,
    }
    // Telnyx has one method for voice_url and voice_fallback_url: POST, which is also what keeps the caller's number out of the fallback host's access log.
    if (urls.voiceFallback) appBody.voice_fallback_url = urls.voiceFallback

    const appRes = await safeFetch('https://api.telnyx.com/v2/texml_applications', {
      method: 'POST',
      headers,
      body: JSON.stringify(appBody),
    })
    if (!appRes.ok) {
      const text = await appRes.text()
      throw new ProviderUpstreamError('Failed to create Telnyx TeXML application', appRes.status, text)
    }
    const appData = (await appRes.json()) as { data: { id: string } }

    const patchRes = await safeFetch(`https://api.telnyx.com/v2/phone_numbers/${numberId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ connection_id: appData.data.id }),
    })
    if (!patchRes.ok) {
      const text = await patchRes.text()
      throw new ProviderUpstreamError(
        'Failed to associate Telnyx number with application',
        patchRes.status,
        text,
      )
    }
  },

  /**
   * Point a Telnyx SIP connection at the operator's PBX.
   *
   * Telnyx holds the address on a record of its own, and the connection type
   * follows the address: an IP connection takes IPv4 records, an FQDN connection
   * host names. A connection without one routes nowhere.
   *
   * No SIP credentials are made: a connection authenticated by address uses none.
   */
  async createSipTrunk(
    credentials: Record<string, unknown>,
    request: SipTrunkRequest,
  ): Promise<SipTrunkConfig> {
    const { address, host, port = 5060 } = parseOriginationTarget(request)
    const apiKey = String(credentials.apiKey ?? credentials.accessToken ?? '')
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    }
    const kind = isIPv4(host)
      ? { connections: 'ip_connections', records: 'ips', record: { ip_address: host, port } }
      : { connections: 'fqdn_connections', records: 'fqdns', record: { fqdn: host, port, dns_record_type: 'a' } }

    const res = await safeFetch(`https://api.telnyx.com/v2/${kind.connections}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        connection_name: `Llamenos SIP - ${address}`,
        active: true,
        transport_protocol: 'UDP',
        default_on_hold_comfort_noise_enabled: true,
      }),
    })
    if (!res.ok) {
      const text = await res.text()
      throw new ProviderUpstreamError('Failed to create Telnyx SIP connection', res.status, text)
    }
    const data = (await res.json()) as { data: { id: string } }

    const recordRes = await safeFetch(`https://api.telnyx.com/v2/${kind.records}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ connection_id: data.data.id, ...kind.record }),
    })
    if (!recordRes.ok) {
      const text = await recordRes.text()
      throw new ProviderUpstreamError(
        "Failed to add the PBX's address to the Telnyx SIP connection",
        recordRes.status,
        text,
      )
    }

    return { sipProvider: 'sip.telnyx.com', connectionId: data.data.id }
  },
}
