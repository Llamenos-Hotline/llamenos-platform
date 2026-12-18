import { deviceTimezone } from '../timezone'
import { request } from './client'
import type { ConnectionTestResponse, SetupCompleteBody, SetupDraft, SetupStateResponse, TestSignalBody, TestWhatsAppBody } from '@protocol/schemas'

// --- Setup State ---

/** The calling admin's own wizard progress: their saved answers and where they are. */
export async function getSetupState() {
  return request<SetupStateResponse>('/setup/state')
}

/** Save the calling admin's answers; the server answers with where those put them. */
export async function saveSetupDraft(draft: SetupDraft) {
  return request<SetupStateResponse>('/setup/state', {
    method: 'PUT',
    body: JSON.stringify({ draft }),
  })
}

/**
 * Complete setup. `hub` is the default hub's client-minted id and this
 * device's signed genesis for it (#2963) — required when setup founds the
 * first hub, which the server refuses to do without one. `hotlineName` names
 * that hub and the instance, and `settings` are the wizard's quick settings
 * (#2195): the server puts them in force as part of completing.
 */
export async function completeSetup(
  answers: Pick<SetupCompleteBody, 'hub' | 'hotlineName' | 'settings' | 'channels'>,
) {
  // The default hub is created in the setup admin's own zone.
  const body: SetupCompleteBody = { timezone: deviceTimezone(), ...answers }
  return request<SetupStateResponse>('/setup/complete', {
    method: 'POST',
    body: JSON.stringify(body),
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
