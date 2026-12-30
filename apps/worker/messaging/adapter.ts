import type { SendFailure } from './send-failure'
import type { MessagingChannelType } from '@shared/types'
import type { MessageDeliveryStatus } from '../types'

/**
 * MessagingAdapter — abstract interface for messaging channel providers.
 * Each channel (SMS, WhatsApp, Signal) implements this interface.
 * Deliberately simpler than TelephonyAdapter (no IVR, queues, DTMF).
 */
export interface MessagingAdapter {
  readonly channelType: MessagingChannelType

  /**
   * For a provider that puts several messages and statuses in one delivery: one
   * request for each, shaped as a delivery of its own, in the provider's order.
   * The router calls it after the signature check, and the methods below then
   * read one of them. Absent: a delivery is one message or event.
   */
  splitDelivery?(request: Request): Promise<Request[]>

  /**
   * For a provider that proves a webhook URL with a request of its own (Google
   * RBM): the answer to it, or null when `request` is a delivery. The request
   * carries no delivery signature, so the adapter authenticates it here.
   */
  answerSetupRequest?(request: Request): Promise<Response | null>

  // Inbound: parse provider-specific webhook into normalized message
  parseIncomingMessage(request: Request): Promise<IncomingMessage>

  // Validate webhook signature (each provider has its own scheme)
  validateWebhook(request: Request): Promise<boolean>

  /**
   * What the signature covers, in the one form shared by every copy of a delivery
   * that passes {@link validateWebhook}: the replay claim is keyed on it. Absent:
   * the signature covers the body's bytes, or the provider signs nothing.
   */
  replayKey?(request: Request): Promise<string>

  // What an authenticated delivery proves about the hub it is for (see hub-binding.ts)
  deliveryTarget(request: Request): Promise<DeliveryTarget>

  // Outbound: send a text message
  sendMessage(params: SendMessageParams): Promise<SendResult>

  // Outbound: send a message with media attachment
  sendMediaMessage(params: SendMediaParams): Promise<SendResult>

  // Check if the channel is properly configured and reachable
  getChannelStatus(): Promise<ChannelStatus>

  // Parse status webhook callback (delivery receipts, read receipts)
  // May return a single update, an array (Signal batches), or null
  parseStatusWebhook?(request: Request): Promise<MessageStatusUpdate | MessageStatusUpdate[] | null>
}

/**
 * The address an authenticated delivery was sent to, which with the instance
 * administrator's assignments decides whose it is (`hub-binding.ts`). `number` is
 * our receiving number in E.164 form when the delivery names one; a bot or an
 * agent has none. The webhook URL is never part of it, signed or not.
 */
export interface DeliveryTarget {
  number?: string
}

export interface IncomingMessage {
  channelType: MessagingChannelType
  externalId: string              // provider's message ID
  senderIdentifier: string        // phone number, WhatsApp user ID, Signal UUID
  /**
   * For a provider that numbers messages per chat (Telegram): the chat `externalId`
   * is numbered in. The router hashes it into the stored id; it is never stored itself.
   */
  chatIdentifier?: string
  /** Other identifiers the provider gave for the same sender (Signal: the phone number beside the UUID). */
  aliases?: string[]
  body?: string                   // text content (plaintext from transport)
  mediaUrls?: string[]            // attachment URLs from provider
  mediaTypes?: string[]           // MIME types of attachments
  timestamp: string
  /**
   * What else the router needs of a delivery; not stored. WhatsApp and Telegram put
   * no id, handle or name of the sender here: the identity fields above carry it.
   */
  metadata?: Record<string, string>
}

export interface SendMessageParams {
  recipientIdentifier: string
  body: string
  conversationId: string
}

export interface SendMediaParams extends SendMessageParams {
  mediaUrl: string
  mediaType: string
}

export interface SendResult {
  success: boolean
  externalId?: string
  error?: SendFailure
  /**
   * Set when the send was refused because the recipient opted out (see
   * `messaging/suppression-guard.ts`). Terminal: retrying cannot succeed and must
   * not be attempted.
   */
  suppressed?: true
}

export interface ChannelStatus {
  connected: boolean
  details?: Record<string, unknown>
  error?: string
}

/**
 * Normalized status update from messaging provider.
 * Used to update message delivery status in ConversationDO.
 */
export interface MessageStatusUpdate {
  externalId: string           // provider's message ID
  status: MessageDeliveryStatus
  timestamp: string
  failureReason?: SendFailure  // why, when status is 'failed'
}
