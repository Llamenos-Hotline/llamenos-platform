import { deviceTimezone } from '../timezone'
import { request } from './client'
import type { ConnectionTestResponse, SetupState, SetupStateResponse, TestSignalBody, TestWhatsAppBody } from '@protocol/schemas'
import type { HubChainLink } from '@protocol/schemas/hub-chain'

export type { SetupState }

// --- Setup State ---

export async function getSetupState() {
  return request<SetupStateResponse>('/setup/state')
}

export async function updateSetupState(data: SetupState) {
  return request<SetupStateResponse>('/setup/state', {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

/**
 * Complete setup. `hub` is the default hub's client-minted id and this
 * device's signed genesis for it (#2963) — required when setup founds the
 * first hub, which the server refuses to do without one.
 */
export async function completeSetup(hub?: { id: string; genesis: HubChainLink }) {
  return request<SetupStateResponse>('/setup/complete', {
    method: 'POST',
    // The default hub is created in the setup admin's own zone.
    body: JSON.stringify({ timezone: deviceTimezone(), ...(hub ? { hub } : {}) }),
  })
}

export async function testSignalBridge(data: TestSignalBody) {
  return request<ConnectionTestResponse>('/setup/test/signal', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function testWhatsAppConnection(data: TestWhatsAppBody) {
  return request<ConnectionTestResponse>('/setup/test/whatsapp', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}
