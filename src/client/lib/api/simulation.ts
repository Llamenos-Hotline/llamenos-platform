import { request, activeHubPath } from './client'
import type {
  SimulatedTelephonyStatusResponse,
  ToggleSimulatedTelephonyBody,
  SimulateIncomingCallBody,
  SimulateIncomingCallResponse,
  SimulateCallerHangupBody,
  SimulateCallerHangupResponse,
  SimulateVoicemailBody,
  SimulateVoicemailResponse,
  SimulatedMessagingStatusResponse,
  SimulateIncomingMessageBody,
  SimulateIncomingMessageResponse,
} from '@protocol/schemas'

// --- Test tools: simulated calls and messages (test instances only) ---
//
// Both routers answer 403 on a host that is not a test target
// (`devSurfacesEnabled`); `/status` stays reachable so the UI can hide itself.

const telephony = (path: string) => activeHubPath(`/simulated-telephony${path}`)
const messaging = (path: string) => activeHubPath(`/simulated-messaging${path}`)

export async function getSimulatedTelephonyStatus() {
  return request<SimulatedTelephonyStatusResponse>(telephony('/status'))
}

export async function setSimulatedTelephony(body: ToggleSimulatedTelephonyBody) {
  return request<SimulatedTelephonyStatusResponse>(telephony('/mock'), { method: 'PUT', body: JSON.stringify(body) })
}

export async function simulateIncomingCall(body: SimulateIncomingCallBody = {}) {
  return request<SimulateIncomingCallResponse>(telephony('/simulate/incoming-call'), { method: 'POST', body: JSON.stringify(body) })
}

export async function simulateCallerHangup(body: SimulateCallerHangupBody) {
  return request<SimulateCallerHangupResponse>(telephony('/simulate/caller-hangup'), { method: 'POST', body: JSON.stringify(body) })
}

export async function simulateVoicemail(body: SimulateVoicemailBody) {
  return request<SimulateVoicemailResponse>(telephony('/simulate/voicemail'), { method: 'POST', body: JSON.stringify(body) })
}

export async function getSimulatedMessagingStatus() {
  return request<SimulatedMessagingStatusResponse>(messaging('/status'))
}

export async function simulateIncomingMessage(body: SimulateIncomingMessageBody) {
  return request<SimulateIncomingMessageResponse>(messaging('/simulate/incoming-message'), { method: 'POST', body: JSON.stringify(body) })
}
