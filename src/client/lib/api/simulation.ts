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

export async function getSimulatedTelephonyStatus() {
  return request<SimulatedTelephonyStatusResponse>(activeHubPath('/simulated-telephony/status'))
}

export async function setSimulatedTelephony(body: ToggleSimulatedTelephonyBody) {
  return request<SimulatedTelephonyStatusResponse>(activeHubPath('/simulated-telephony/mock'), { method: 'PUT', body: JSON.stringify(body) })
}

export async function simulateIncomingCall(body: SimulateIncomingCallBody = {}) {
  return request<SimulateIncomingCallResponse>(activeHubPath('/simulated-telephony/simulate/incoming-call'), { method: 'POST', body: JSON.stringify(body) })
}

export async function simulateCallerHangup(body: SimulateCallerHangupBody) {
  return request<SimulateCallerHangupResponse>(activeHubPath('/simulated-telephony/simulate/caller-hangup'), { method: 'POST', body: JSON.stringify(body) })
}

export async function simulateVoicemail(body: SimulateVoicemailBody) {
  return request<SimulateVoicemailResponse>(activeHubPath('/simulated-telephony/simulate/voicemail'), { method: 'POST', body: JSON.stringify(body) })
}

export async function getSimulatedMessagingStatus() {
  return request<SimulatedMessagingStatusResponse>(activeHubPath('/simulated-messaging/status'))
}

export async function simulateIncomingMessage(body: SimulateIncomingMessageBody) {
  return request<SimulateIncomingMessageResponse>(activeHubPath('/simulated-messaging/simulate/incoming-message'), { method: 'POST', body: JSON.stringify(body) })
}
