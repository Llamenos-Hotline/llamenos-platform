/**
 * Message simulation — injects an inbound message into a hub through the REAL conversation path.
 *
 * A real inbound message goes: provider webhook → (messaging/router.ts) hub + reader-set check →
 * `ConversationsService.handleIncoming` (seals the plaintext for the hub's admin readers, files it
 * under the sender's hashed thread) → `message:new` on the hub's relay. There is no provider here to
 * originate the webhook, so this injects the message at the point after provider parsing and reuses
 * the very same services. Two callers share it, so they cannot drift: the dev router's
 * `/test-simulate/incoming-message` (secret-gated, for the test harness) and the admin route
 * `/hubs/:hubId/simulated-messaging/simulate/incoming-message` (permission-gated, for a tester in
 * the app).
 */
import type { MessagingChannelType } from '@shared/types'
import { KIND_MESSAGE_NEW } from '@shared/event-kinds'
import type { Env } from '../types'
import type { Services } from './index'
import { messagingContactHash } from '../lib/messaging-contact-hash'
import { publishEvent } from '../lib/ws-events'
import { ServiceError } from './service-error'

export type SimulateIncomingMessageResult =
  | { ok: true; conversationId: string; messageId: string; isNew: boolean; channel: MessagingChannelType }
  | { ok: false; status: 404; code: 'unknown-hub' }

/** A fictional NANP-style 555-01xx number — never routable, never a real subscriber. */
export function randomFictionalSenderNumber(): string {
  const digits = new Uint32Array(1)
  crypto.getRandomValues(digits)
  return `+1555555${String(100 + (digits[0] % 100)).padStart(4, '0')}`
}

export async function simulateIncomingMessage(params: {
  env: Env
  services: Services
  hubId: string
  senderNumber: string
  body: string
  channel?: MessagingChannelType
}): Promise<SimulateIncomingMessageResult> {
  const { env, services, hubId, senderNumber, body } = params
  const channel: MessagingChannelType = params.channel || 'sms'

  // Mirrors the real webhook (messaging/router.ts, #2395): a message that names an unknown
  // hub is refused — never stored as a hubless conversation.
  try {
    await services.hubs.getHub(hubId)
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return { ok: false, status: 404, code: 'unknown-hub' }
    throw err
  }

  const senderHash = messagingContactHash(senderNumber, hubId, env.MESSAGING_HASH_KEY)

  // The same reader set, and the same refusal, as the real webhook (#1034): an empty hub
  // admin reader set surfaces as `InboundUnreadableError` (503).
  const adminReaders = await services.identity.readersFor(hubId, 'admin')
  const result = await services.conversations.handleIncoming({
    channelType: channel,
    externalId: crypto.randomUUID(),
    senderIdentifier: senderNumber,
    body,
    timestamp: new Date().toISOString(),
  }, senderHash, adminReaders, hubId)

  // Publish to the conversation's hub (mirrors the real messaging webhook flow).
  publishEvent(env, KIND_MESSAGE_NEW, {
    type: 'message:new',
    conversationId: result.conversationId,
    messageId: result.messageId,
    channelType: channel,
  }, hubId)

  return { ok: true, conversationId: result.conversationId, messageId: result.messageId, isNew: result.isNew, channel }
}
