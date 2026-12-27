/**
 * Simulation endpoint helpers for Desktop Playwright tests.
 *
 * These call the dev-only simulation endpoints in apps/worker/routes/dev.ts
 * to inject fake incoming calls and messages without real Twilio credentials.
 * All endpoints require ENVIRONMENT=development + X-Test-Secret header.
 *
 * The backend base URL defaults to http://localhost:3000 (Docker Compose)
 * and can be overridden via TEST_HUB_URL env var.
 */

import type { APIRequestContext } from '@playwright/test'
import { devSurfaceSecret } from './dev-surface-secret'
import { ADMIN_SIGNING_SEED } from './crypto-helpers'

// Resolved in ONE place for the whole harness — see tests/dev-surface-secret.ts
// for the 404s a second resolution caused.
const TEST_SECRET = devSurfaceSecret()
/**
 * Backend base URL for simulation endpoints.
 * These must hit the backend directly (not the Vite frontend).
 * Defaults to http://localhost:3000 (Docker Compose backend).
 */
const HUB_BASE_URL = process.env.TEST_HUB_URL || 'http://localhost:3000'

function simulationHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Test-Secret': TEST_SECRET,
  }
}

// ── Response Types ──────────────────────────────────────────────────

export interface SimulateIncomingCallResult {
  ok: boolean
  callId: string
  status: 'ringing' | 'no-volunteers'
}

export interface SimulateAnswerCallResult {
  ok: boolean
  callId: string
  status: 'in-progress'
}

export interface SimulateEndCallResult {
  ok: boolean
  callId: string
  status: 'completed'
}

export interface SimulateVoicemailResult {
  ok: boolean
  callId: string
  status: 'unanswered'
}

export interface SimulateIncomingMessageResult {
  ok: boolean
  conversationId: string
  messageId: string
}

export interface SimulateOutboundMessageResult {
  ok: boolean
  conversationId: string
  messageId: string
}

export interface SimulateDeliveryStatusResult {
  ok: boolean
}

// ── Option Types ────────────────────────────────────────────────────

export interface SimulateIncomingCallOptions {
  /** Caller phone number (required). Use a unique number per test. */
  callerNumber: string
  /** Language code (e.g., 'en', 'es'). Optional. */
  language?: string
  /** The hub the call is placed to. Required: every call belongs to a hub (#2460). */
  hubId: string
  /** When true, errors if the call would ring nobody (on shift / fallback group, available, hub access). Optional. */
  checkVolunteers?: boolean
}

export interface SimulateIncomingMessageOptions {
  /** Sender phone number (required). Use a unique number per test. */
  senderNumber: string
  /** Message body text (required). */
  body: string
  /** Channel type: 'sms' | 'whatsapp' | 'signal'. Defaults to 'sms'. */
  channel?: 'sms' | 'whatsapp' | 'signal'
  /**
   * The hub the message is addressed to — required, like the real webhook's
   * `?hub=` (#2395, #2459): there is no hubless conversation.
   */
  hubId: string
  /**
   * `false` sends it to a hub left without the thread's reader groups (no
   * admin's app has opened it): the webhook refuses it, 503 (#1034). By
   * default the hub has them ({@link ensureThreadReaders}).
   */
  readerGroups?: boolean
  /** Who creates the reader groups ({@link ensureThreadReaders}): the hub's admin, the shared test admin by default. */
  adminSeed?: string
}

export interface SimulateOutboundMessageOptions {
  /** A claimed (assigned) conversation. */
  conversationId: string
  /** The reply's text: the server seals it to the thread's readers, as it seals a carrier copy. */
  body: string
}

export interface SimulateDeliveryStatusOptions {
  /** Conversation ID from simulateIncomingMessage result. */
  conversationId: string
  /** Message ID from simulateIncomingMessage result. */
  messageId: string
  /** Delivery status to simulate. */
  status: 'delivered' | 'read' | 'failed'
}

// ── Helper Functions ────────────────────────────────────────────────

/**
 * Post to a simulation endpoint and return the parsed JSON response.
 * Throws with a descriptive error on non-2xx responses.
 */
async function postSimulation<T>(
  request: APIRequestContext,
  endpoint: string,
  body: Record<string, unknown>,
): Promise<T> {
  // Use absolute URL to hit the backend directly, not the Vite frontend.
  // Playwright's request.post() with a relative URL would resolve against
  // the baseURL (Vite at :8788), but simulation endpoints live on the backend.
  const url = `${HUB_BASE_URL}/api/test-simulate/${endpoint}`
  const res = await request.post(url, {
    headers: simulationHeaders(),
    data: body,
  })

  if (!res.ok()) {
    const text = await res.text()
    throw new Error(
      `Simulation endpoint ${endpoint} failed (${res.status()}): ${text}`,
    )
  }

  return res.json() as Promise<T>
}

/** Raw HTTP outcome of a simulation call, for steps that must inspect a refusal. */
export interface SimulationResponse<T> {
  status: number
  ok: boolean
  /** Parsed JSON body: the success payload, or the endpoint's error object. */
  data: Partial<T> & { error?: string; banned?: boolean; status?: string }
}

/** POST to a simulation endpoint and return the raw HTTP outcome instead of throwing. */
async function postSimulationRaw<T>(
  request: APIRequestContext,
  endpoint: string,
  body: Record<string, unknown>,
): Promise<SimulationResponse<T>> {
  const res = await request.post(`${HUB_BASE_URL}/api/test-simulate/${endpoint}`, {
    headers: simulationHeaders(),
    data: body,
  })
  const text = await res.text()
  let data: Record<string, unknown>
  try {
    data = text ? JSON.parse(text) as Record<string, unknown> : {}
  } catch {
    // A non-JSON body is never a routing decision — surface it verbatim so the
    // step's assertion message names what the server actually returned.
    data = { error: text }
  }
  return { status: res.status(), ok: res.ok(), data: data as SimulationResponse<T>['data'] }
}

/**
 * Simulate an incoming call and return the raw HTTP outcome instead of throwing.
 *
 * `simulateIncomingCall` collapses every non-2xx into one thrown Error, which
 * makes "the endpoint refused this caller because they are on the ban list"
 * (403 `{ banned: true }`) indistinguishable from "the endpoint threw". A ban
 * assertion has to tell those apart, so it uses this instead.
 */
export async function simulateIncomingCallResponse(
  request: APIRequestContext,
  options: SimulateIncomingCallOptions,
): Promise<SimulationResponse<SimulateIncomingCallResult>> {
  return postSimulationRaw<SimulateIncomingCallResult>(request, 'incoming-call', {
    callerNumber: options.callerNumber,
    ...(options.language ? { language: options.language } : {}),
    hubId: options.hubId,
    ...(options.checkVolunteers ? { checkVolunteers: true } : {}),
  })
}

/**
 * Simulate an incoming call to the hotline.
 *
 * Creates a call record in CallRouterDO with status "ringing".
 * Returns the generated callId for use with answerCall/endCall/voicemail.
 *
 * @example
 * ```ts
 * const { callId } = await simulateIncomingCall(request, {
 *   callerNumber: `+1212${Date.now().toString().slice(-7)}`,
 * })
 * ```
 */
export async function simulateIncomingCall(
  request: APIRequestContext,
  options: SimulateIncomingCallOptions,
): Promise<SimulateIncomingCallResult> {
  return postSimulation<SimulateIncomingCallResult>(
    request,
    'incoming-call',
    {
      callerNumber: options.callerNumber,
      ...(options.language ? { language: options.language } : {}),
      hubId: options.hubId,
      ...(options.checkVolunteers ? { checkVolunteers: true } : {}),
    },
  )
}

/**
 * Simulate answering a ringing call.
 *
 * Transitions the call from "ringing" to "in-progress" for the given volunteer.
 *
 * @param callId - The call ID returned by simulateIncomingCall.
 * @param pubkey - The volunteer's public key (hex, 64 chars).
 */
export async function simulateAnswerCall(
  request: APIRequestContext,
  callId: string,
  pubkey: string,
): Promise<SimulateAnswerCallResult> {
  return postSimulation<SimulateAnswerCallResult>(
    request,
    'answer-call',
    { callId, pubkey },
  )
}

/**
 * Simulate answering a ringing call and return the raw HTTP outcome instead of
 * throwing — for steps that assert on the losing side of a race (409) or a
 * call that is gone (404).
 */
export async function simulateAnswerCallResponse(
  request: APIRequestContext,
  callId: string,
  pubkey: string,
): Promise<SimulationResponse<SimulateAnswerCallResult>> {
  return postSimulationRaw<SimulateAnswerCallResult>(request, 'answer-call', { callId, pubkey })
}

/**
 * Simulate ending an active call.
 *
 * Transitions the call to "completed" status.
 *
 * @param callId - The call ID returned by simulateIncomingCall.
 */
export async function simulateEndCall(
  request: APIRequestContext,
  callId: string,
): Promise<SimulateEndCallResult> {
  return postSimulation<SimulateEndCallResult>(
    request,
    'end-call',
    { callId },
  )
}

/**
 * Simulate a call going to voicemail (unanswered).
 *
 * Transitions the call to "unanswered" status.
 *
 * @param callId - The call ID returned by simulateIncomingCall.
 */
export async function simulateVoicemail(
  request: APIRequestContext,
  callId: string,
): Promise<SimulateVoicemailResult> {
  return postSimulation<SimulateVoicemailResult>(
    request,
    'voicemail',
    { callId },
  )
}

/**
 * Simulate an incoming text message (SMS, WhatsApp, or Signal).
 *
 * Creates a conversation in ConversationDO with the inbound message.
 * Returns the conversationId and messageId for further interactions.
 *
 * @example
 * ```ts
 * const { conversationId, messageId } = await simulateIncomingMessage(request, {
 *   senderNumber: `+1212${Date.now().toString().slice(-7)}`,
 *   body: 'Help, I need assistance',
 *   channel: 'sms',
 *   hubId,
 * })
 * ```
 */
export async function simulateIncomingMessage(
  request: APIRequestContext,
  options: SimulateIncomingMessageOptions,
): Promise<SimulateIncomingMessageResult> {
  // A thread is sealed to its channel's responders and `admins` (#2961 §2.7):
  // the hub has them once its admin's app has opened it. A scenario about a
  // hub with no reader group at all opts out and gets the webhook's refusal.
  if (options.readerGroups !== false) {
    await ensureThreadReaders(request, { hubId: options.hubId, channels: [options.channel ?? 'sms'], adminSeed: options.adminSeed })
  }
  return postSimulation<SimulateIncomingMessageResult>(
    request,
    'incoming-message',
    {
      senderNumber: options.senderNumber,
      body: options.body,
      ...(options.channel ? { channel: options.channel } : {}),
      hubId: options.hubId,
    },
  )
}

/**
 * Give `hubId` the reader groups a conversation thread is sealed to (#2961,
 * wire §2.7), as the hub admin's and its members' apps create them on first
 * open: `admins`, each of `channels`' responders, and the user group of every
 * seed in `memberSeeds` (a claimant or assignee reads through it). Idempotent.
 * `adminSeed` must hold role management in the hub; the default is the test admin,
 * which is refused for a hub it is not a member of (`refuseSharedAdminOutsideItsHub`).
 */
export async function ensureThreadReaders(
  request: APIRequestContext,
  options: { hubId: string; channels?: string[]; memberSeeds?: string[]; adminSeed?: string },
): Promise<void> {
  // A member's grants are sealed to the X-Wing key of the devices on their
  // user chain. A harness identity with no chain yet gets the one its own app
  // would make — the test device the harness can open grants with
  // (`testDevice`) — never one the fixture invents and nobody holds.
  const { getSigchainViaApi, initializeIdentityViaApi, testDevice } = await import('./identity-helpers')
  const { readChainViaApi, refuseSharedAdminOutsideItsHub } = await import('./hub-chain-helpers')
  const adminSeed = options.adminSeed ?? ADMIN_SIGNING_SEED
  refuseSharedAdminOutsideItsHub(await readChainViaApi(request, options.hubId, adminSeed), options.hubId, adminSeed)
  for (const seed of [adminSeed, ...(options.memberSeeds ?? [])]) {
    const device = testDevice(seed)
    if ((await getSigchainViaApi(request, device.signingPubkeyHex, seed)).length === 0) {
      await initializeIdentityViaApi(request, device.signingPubkeyHex, device)
    }
  }
  await postSimulation<{ ok: true }>(request, 'thread-readers', {
    hubId: options.hubId,
    adminSeed,
    memberSeeds: options.memberSeeds ?? [],
    channels: options.channels ?? ['sms'],
  })
}

/**
 * Simulate a reply the messaging provider has accepted: stored `sent` with the
 * provider's message id, the state delivery receipts advance from.
 *
 * A test instance has no SMS provider, so the real send route stores a `failed`
 * record there — see `POST /test-simulate/outbound-message` for why this exists
 * and what it deliberately does not cover.
 */
export async function simulateOutboundMessage(
  request: APIRequestContext,
  options: SimulateOutboundMessageOptions,
): Promise<SimulateOutboundMessageResult> {
  return postSimulation<SimulateOutboundMessageResult>(
    request,
    'outbound-message',
    {
      conversationId: options.conversationId,
      body: options.body,
    },
  )
}

/**
 * Simulate a delivery status update for an outbound message.
 *
 * Updates the status of a message within a conversation
 * (e.g., "delivered", "read", "failed").
 */
export async function simulateDeliveryStatus(
  request: APIRequestContext,
  options: SimulateDeliveryStatusOptions,
): Promise<SimulateDeliveryStatusResult> {
  return postSimulation<SimulateDeliveryStatusResult>(
    request,
    'delivery-status',
    {
      conversationId: options.conversationId,
      messageId: options.messageId,
      status: options.status,
    },
  )
}

// ── Convenience: unique caller/sender numbers ───────────────────────

/**
 * Generate a unique phone number for simulation tests.
 * Uses Date.now() to avoid collisions between parallel test workers.
 */
export function uniqueCallerNumber(): string {
  const suffix = Date.now().toString().slice(-7)
  return `+1212${suffix}`
}

/**
 * A real ringing call in `hubId`, for a note to hang off.
 *
 * `POST /notes` refuses a `callId` that is not a call of the hub it is written
 * to (#2112), so a fixture can no longer invent one — it files the note under a
 * call the server actually knows. Returns the call id.
 */
export async function simulateCallForNote(
  request: APIRequestContext,
  // Notes exist only inside a hub, and a note may only hang off a call of ITS
  // hub (#2112, #2395), so the call is placed in the hub the note will be filed in.
  hubId: string,
): Promise<string> {
  const { callId } = await simulateIncomingCall(request, {
    callerNumber: uniqueCallerNumber(),
    hubId,
  })
  return callId
}
