/**
 * Call simulation — drives the MockTelephonyAdapter through the REAL routing path.
 *
 * A real inbound call goes: webhook → ban check → shift / ring-group resolution →
 * `call:ring` to on-shift volunteers → answer → end → note. There is no provider here to
 * originate that webhook, so this injects the call at the same point the webhook flow does
 * (after provider parsing) and reuses the very same services: `records.checkBan`,
 * `startParallelRinging` (shift + fallback-group resolution, call record, `call:ring`,
 * VoIP push, adapter.ringVolunteers). Answer / hang-up / notes are then the ordinary
 * authenticated calls-and-notes endpoints the volunteer client already uses.
 */
import type { Env } from '../types'
import type { Services } from './index'
import { getHubTelephonyFromService } from '../lib/service-factories'
import { MockTelephonyAdapter, MOCK_CALL_SID_PREFIX, holdMockRecordingAudio } from '../telephony/mock'
import { startParallelRinging } from './ringing'
import { callBanLookup } from '../lib/crypto'
import { publishEvent } from '../lib/ws-events'
import { KIND_CALL_UPDATE, KIND_CALL_VOICEMAIL } from '@shared/event-kinds'
import { ServiceError } from './service-error'
import { processVoicemailRecording, type VoicemailRecordingOutcome } from './voicemail'
import { processCallRecording, type CallRecordingOutcome } from './call-recordings'
import { createLogger } from '../lib/logger'

const logger = createLogger('call-simulation')

export type SimulateIncomingCallResult =
  | { ok: true; callId: string; volunteersNotified: number }
  | { ok: false; status: 403 | 409 | 422 | 500; code: 'banned' | 'mock-not-enabled' | 'no-volunteers' | 'ringing-failed' }

/** A fictional NANP-style 555 number — never routable, never a real subscriber. */
export function randomFictionalCallerNumber(): string {
  const digits = new Uint32Array(1)
  crypto.getRandomValues(digits)
  return `+1555${String(digits[0] % 10_000_000).padStart(7, '0')}`
}

export async function simulateIncomingCall(params: {
  env: Env
  services: Services
  hubId: string
  callerNumber: string
  origin: string
}): Promise<SimulateIncomingCallResult> {
  const { env, services, hubId, callerNumber, origin } = params

  // Only a hub that has selected the mock provider may be simulated against —
  // never inject fake calls into a hub wired to a real provider.
  const adapter = await getHubTelephonyFromService(env, services.providerConfig, hubId)
  if (!(adapter instanceof MockTelephonyAdapter)) {
    return { ok: false, status: 409, code: 'mock-not-enabled' }
  }

  // Ban check — same hashed lookup the /incoming webhook performs.
  const banned = await services.records.checkBan(callBanLookup(callerNumber, hubId, env.BAN_HASH_KEY))
  if (banned) return { ok: false, status: 403, code: 'banned' }

  const callId = `${MOCK_CALL_SID_PREFIX}${crypto.randomUUID()}`
  const result = await startParallelRinging(callId, callerNumber, origin, env, services, hubId)
  if (!result.ringing) {
    // The call record is created before ringing is attempted; a simulated caller never
    // leaves a voicemail, so close it out rather than leave a phantom ringing call.
    try {
      await services.calls.endCall(hubId, callId)
    } catch (err) {
      logger.warn('Could not close simulated call after ring failure', { callId, err })
    }
    const noOne = result.reason === 'no-volunteers' || result.reason === 'no-available-volunteers'
    return noOne
      ? { ok: false, status: 422, code: 'no-volunteers' }
      : { ok: false, status: 500, code: 'ringing-failed' }
  }
  return { ok: true, callId, volunteersNotified: result.volunteersNotified }
}

export type SimulateCallerHangupResult =
  | { ok: true; callId: string }
  | { ok: false; status: 404 | 409; code: 'call-not-found' | 'not-a-simulated-call' }

/**
 * The simulated caller hangs up. Mirrors the `/call-status` webhook's `completed` branch
 * (end the call record + publish `call:update`), but only for calls the mock minted.
 */
export async function simulateCallerHangup(params: {
  env: Env
  services: Services
  hubId: string
  callId: string
}): Promise<SimulateCallerHangupResult> {
  const { env, services, hubId, callId } = params
  if (!callId.startsWith(MOCK_CALL_SID_PREFIX)) {
    return { ok: false, status: 409, code: 'not-a-simulated-call' }
  }
  const call = await services.calls.getActiveCallById(hubId, callId)
  if (!call) return { ok: false, status: 404, code: 'call-not-found' }
  await services.calls.endCall(hubId, callId)
  publishEvent(env, KIND_CALL_UPDATE, { type: 'call:update', callId, status: 'completed' }, hubId)
  return { ok: true, callId }
}

export type SimulateVoicemailResult =
  | ({ ok: true; callId: string } & VoicemailRecordingOutcome)
  | { ok: false; status: 404 | 409; code: 'call-not-found' | 'not-a-simulated-call' | 'mock-not-enabled' }

/**
 * The simulated caller leaves a voicemail the provider holds as `recordingSid`.
 * Mirrors the `/voicemail-recording` webhook's `completed` branch — mark the
 * voicemail, close the call, publish `voicemail:new` — and then runs the REAL
 * voicemail processing (fetch, transcribe, delete at the provider) through the
 * hub's mock adapter, awaited so the outcome can be returned.
 */
export async function simulateVoicemail(params: {
  env: Env
  services: Services
  hubId: string
  callId: string
  recordingSid: string
}): Promise<SimulateVoicemailResult> {
  const { env, services, hubId, callId, recordingSid } = params
  if (!callId.startsWith(MOCK_CALL_SID_PREFIX)) {
    return { ok: false, status: 409, code: 'not-a-simulated-call' }
  }
  const adapter = await getHubTelephonyFromService(env, services.providerConfig, hubId)
  if (!(adapter instanceof MockTelephonyAdapter)) {
    return { ok: false, status: 409, code: 'mock-not-enabled' }
  }
  try {
    await services.calls.markVoicemail(hubId, callId)
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return { ok: false, status: 404, code: 'call-not-found' }
    throw err
  }
  try {
    await services.calls.endCall(hubId, callId)
  } catch (err) {
    if (!(err instanceof ServiceError && err.status === 404)) throw err
  }
  publishEvent(env, KIND_CALL_VOICEMAIL, { type: 'voicemail:new', callId }, hubId)

  const outcome = await processVoicemailRecording({ env, services, adapter, hubId, callSid: callId, recordingSid })
  return { ok: true, callId, ...outcome }
}

export type SimulateCallRecordingResult =
  | ({ ok: true; callId: string } & CallRecordingOutcome)
  | { ok: false; status: 404 | 409; code: 'call-not-found' | 'not-a-simulated-call' | 'mock-not-enabled' }

/**
 * The simulated provider finishes a recording of the bridged call and hands it over.
 * The mock now holds audio under `recordingSid`, and the REAL #2309 processing runs:
 * track the provider copy, fetch it once, seal it into the server's own storage, mark
 * the call `hasRecording`, then delete the provider copy through the fail-loud ledger.
 *
 * Unlike the `/call-recording` webhook this does NOT end the call: the webhook's
 * `endCall` is a safety net for a missed `/call-status`, a call-lifecycle concern.
 * Here the recording completes while the bridge is still up, which is the state the
 * playback route's answering-volunteer branch reads (`active_calls.answeredBy`).
 * Ending the call is the ordinary hang-up endpoint's job, as in every other call feature.
 */
export async function simulateCallRecording(params: {
  env: Env
  services: Services
  hubId: string
  callId: string
  recordingSid: string
}): Promise<SimulateCallRecordingResult> {
  const { env, services, hubId, callId, recordingSid } = params
  if (!callId.startsWith(MOCK_CALL_SID_PREFIX)) {
    return { ok: false, status: 409, code: 'not-a-simulated-call' }
  }
  const adapter = await getHubTelephonyFromService(env, services.providerConfig, hubId)
  if (!(adapter instanceof MockTelephonyAdapter)) {
    return { ok: false, status: 409, code: 'mock-not-enabled' }
  }
  const call = await services.calls.getActiveCallById(hubId, callId)
  if (!call) return { ok: false, status: 404, code: 'call-not-found' }
  holdMockRecordingAudio(recordingSid)
  const outcome = await processCallRecording({
    env, services, adapter, hubId, callSid: callId, recordingSid,
    answeredBy: call.answeredBy ?? '',
  })
  return { ok: true, callId, ...outcome }
}
