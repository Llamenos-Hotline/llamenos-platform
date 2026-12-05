import { request, hp } from './client'
import type { TelephonyProviderConfig } from '@shared/types'
import type { OkResponse, TelephonyProvider, TelephonyStatusResponse } from '@protocol/schemas'

export type { TelephonyProviderConfig, TelephonyProviderType } from '@shared/types'

// --- Telephony Provider Settings ---

export async function getTelephonyProvider() {
  return request<TelephonyProviderConfig | null>(hp('/settings/telephony-provider'))
}

export async function updateTelephonyProvider(config: TelephonyProviderConfig) {
  // Extract credentials from config — everything except 'type' and 'phoneNumber'
  const { type, phoneNumber, ...rest } = config as unknown as Record<string, unknown>
  const credentials: Record<string, string> = {}
  for (const [k, v] of Object.entries(rest)) {
    if (v != null && v !== '') credentials[k] = String(v)
  }

  await request<OkResponse>(hp('/provider-setup/configure'), {
    method: 'POST',
    body: JSON.stringify({
      provider: type,
      credentials,
      phoneNumber,
    }),
  })

  // Return the config as-is since the caller uses it for UI state
  return config
}

export async function testTelephonyProvider(config: TelephonyProvider) {
  return request<OkResponse>(hp('/settings/telephony-provider/test'), {
    method: 'POST',
    body: JSON.stringify(config),
  })
}

// --- In-app audio (SIP edge) ---

/** Whether in-app audio is on offer for the caller: `GET /api/telephony/sip-status`. */
export async function getSipStatus() {
  return request<TelephonyStatusResponse>('/telephony/sip-status')
}
