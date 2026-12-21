/**
 * Test-instance simulation — the request and response shapes of
 * `/hubs/:hubId/simulated-telephony/*` and `/hubs/:hubId/simulated-messaging/*`.
 *
 * Shared by the worker routes (which validate with them) and the desktop "Test tools" admin
 * section (which types its calls from them), so the two cannot drift. A simulation touches no
 * wire format or ciphertext: it injects a fictional call or message at the point after provider
 * parsing and the rest is the real path.
 */
import { z } from 'zod'
import { messagingChannelTypeSchema } from './settings'

/** An E.164 number. Simulated callers and senders use the reserved fictional 555-01xx range. */
const e164Schema = z.string().regex(/^\+\d{7,15}$/)

// --- Telephony ---

export const simulatedTelephonyStatusResponseSchema = z.object({
  available: z.boolean(),
  enabled: z.boolean(),
})
export type SimulatedTelephonyStatusResponse = z.infer<typeof simulatedTelephonyStatusResponseSchema>

export const toggleSimulatedTelephonyBodySchema = z.object({
  enabled: z.boolean(),
  phoneNumber: e164Schema.optional(),
  /**
   * Accept inbound webhooks signed with this secret (X-Mock-Signature, HMAC-SHA256
   * over the signed URL and body), so a tester can act as the provider and drive the
   * real webhook chain. Omitted: the mock accepts no webhooks at all.
   */
  webhookSecret: z.string().min(32).max(256).optional(),
})
export type ToggleSimulatedTelephonyBody = z.infer<typeof toggleSimulatedTelephonyBodySchema>

export const simulateIncomingCallBodySchema = z.object({
  callerNumber: e164Schema.optional(),
})
export type SimulateIncomingCallBody = z.infer<typeof simulateIncomingCallBodySchema>

export const simulateIncomingCallResponseSchema = z.object({
  ok: z.literal(true),
  callId: z.string(),
  status: z.literal('ringing'),
  volunteersNotified: z.number(),
  /** The fictional number the call came from. */
  callerNumber: e164Schema,
})
export type SimulateIncomingCallResponse = z.infer<typeof simulateIncomingCallResponseSchema>

export const simulateCallerHangupBodySchema = z.object({ callId: z.string().min(1) })
export type SimulateCallerHangupBody = z.infer<typeof simulateCallerHangupBodySchema>

export const simulateCallerHangupResponseSchema = z.object({
  ok: z.literal(true),
  callId: z.string(),
  status: z.literal('completed'),
})
export type SimulateCallerHangupResponse = z.infer<typeof simulateCallerHangupResponseSchema>

export const simulateVoicemailBodySchema = z.object({
  callId: z.string().min(1),
  /** The handle the (mock) provider holds the recording under. */
  recordingSid: z.string().min(1).max(200),
})
export type SimulateVoicemailBody = z.infer<typeof simulateVoicemailBodySchema>

export const simulateVoicemailResponseSchema = z.object({
  ok: z.literal(true),
  callId: z.string(),
  /** Whether the provider confirmed deleting its copy (#2297). */
  recordingDeletion: z.enum(['deleted', 'failed']),
  error: z.string().optional(),
})
export type SimulateVoicemailResponse = z.infer<typeof simulateVoicemailResponseSchema>

export const simulateCallRecordingBodySchema = z.object({
  callId: z.string().min(1),
  /** The handle the (mock) provider holds the completed call recording under. */
  recordingSid: z.string().min(1).max(200),
})
export type SimulateCallRecordingBody = z.infer<typeof simulateCallRecordingBodySchema>

export const simulateCallRecordingResponseSchema = z.object({
  ok: z.literal(true),
  callId: z.string(),
  /** Whether the provider confirmed deleting its copy once the server held its own sealed one (#2309). */
  providerCopy: z.enum(['deleted', 'kept']),
  error: z.string().optional(),
})
export type SimulateCallRecordingResponse = z.infer<typeof simulateCallRecordingResponseSchema>

export const simulateProviderRecoversBodySchema = z.object({ recordingSid: z.string().min(1).max(200) })
export const simulateProviderRecoversResponseSchema = z.object({ ok: z.literal(true) })

export const simulatedProviderTraceResponseSchema = z.object({
  callId: z.string(),
  /** The legs the provider was asked to dial, with the callback URLs it would fetch for each. */
  legs: z.array(z.object({
    legSid: z.string(),
    to: z.string(),
    answerUrl: z.string(),
    statusUrl: z.string(),
  })),
  /** Leg SIDs the server told the provider to stop ringing. */
  cancelledLegSids: z.array(z.string()),
  /** Whether the server told the provider to hang the call up. */
  hungUp: z.boolean(),
})

// --- Messaging ---

export const simulatedMessagingStatusResponseSchema = z.object({ available: z.boolean() })
export type SimulatedMessagingStatusResponse = z.infer<typeof simulatedMessagingStatusResponseSchema>

export const simulateIncomingMessageBodySchema = z.object({
  channel: messagingChannelTypeSchema.optional(),
  senderNumber: e164Schema.optional(),
  body: z.string().min(1).max(2000),
})
export type SimulateIncomingMessageBody = z.infer<typeof simulateIncomingMessageBodySchema>

export const simulateIncomingMessageResponseSchema = z.object({
  ok: z.literal(true),
  conversationId: z.string(),
  messageId: z.string(),
  channel: messagingChannelTypeSchema,
  /** True when the message opened a new conversation, false when it joined the sender's open thread. */
  isNew: z.boolean(),
  /** The fictional number the message came from. */
  senderNumber: e164Schema,
})
export type SimulateIncomingMessageResponse = z.infer<typeof simulateIncomingMessageResponseSchema>
