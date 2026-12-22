/**
 * RCSAdapter — implements MessagingAdapter for Google RCS Business Messaging.
 *
 * Uses Google RBM API for rich messaging features:
 * - Rich cards and carousels
 * - Suggested replies and actions
 * - Delivery and read receipts
 * - Media attachments
 */

import { createHmac } from 'node:crypto'
import type { RCSConfig } from '@shared/types'
import type {
  MessagingAdapter,
  DeliveryTarget,
  IncomingMessage,
  SendMessageParams,
  SendMediaParams,
  SendResult,
  ChannelStatus,
  MessageStatusUpdate,
} from '../adapter'
import type { MessageDeliveryStatus } from '../../types'
import { constantTimeEqual, hasWebhookSecret, missingWebhookSecretMessage } from '../webhook-secret'
import { RBMClient } from './rbm-client'
import { createLogger } from '../../lib/logger'
import type {
  RBMDelivery,
  RBMSetupRequest,
  RBMUserMessage,
  RBMUserEvent,
  GoogleServiceAccountKey,
  RBMSuggestion,
  RBMCardContent,
} from './types'

const logger = createLogger('messaging:rcs')

const RECEIPT_STATUSES: Partial<Record<RBMUserEvent['eventType'], MessageDeliveryStatus>> = {
  DELIVERED: 'delivered',
  READ: 'read',
}

/**
 * The message id in an agent message's resource name
 * (`phones/{msisdn}/agentMessages/{id}`), which is what a receipt names. The rest
 * is the recipient's number.
 */
const agentMessageId = (name: string | undefined): string | undefined => name?.split('/').pop()

export class RCSAdapter implements MessagingAdapter {
  readonly channelType = 'rcs' as const
  private client: RBMClient
  private config: RCSConfig

  constructor(config: RCSConfig) {
    this.config = config

    const serviceAccountKey = JSON.parse(config.serviceAccountKey) as GoogleServiceAccountKey

    this.client = new RBMClient(config.agentId, serviceAccountKey)
  }

  /**
   * Answer the request Google makes when the webhook URL is saved: confirm the
   * client token, then return `secret` as the body.
   */
  async answerSetupRequest(request: Request): Promise<Response | null> {
    const body = await request.clone().json().catch(() => null) as Partial<RBMSetupRequest> | null
    const { clientToken, secret } = body ?? {}
    if (typeof clientToken !== 'string' || typeof secret !== 'string') return null
    if (!hasWebhookSecret(this.config.webhookSecret) || !constantTimeEqual(clientToken, this.config.webhookSecret)) {
      return new Response('Forbidden', { status: 403 })
    }
    return new Response(secret, { headers: { 'Content-Type': 'text/plain' } })
  }

  /** The signed part of a delivery, or null when `request` is not a delivery. */
  private async signedData(request: Request): Promise<Buffer | null> {
    const body = await request.clone().json().catch(() => null) as Partial<RBMDelivery> | null
    const data = body?.message?.data
    return typeof data === 'string' && data ? Buffer.from(data, 'base64') : null
  }

  /**
   * Is `data` an event of the configured agent? Events name it `<id>@rbm.goog`,
   * and it may be configured with or without the domain.
   */
  private isForThisAgent(data: Buffer): boolean {
    let event: unknown
    try {
      event = JSON.parse(data.toString('utf8'))
    } catch {
      return false
    }
    const agentId = typeof event === 'object' && event !== null && 'agentId' in event ? event.agentId : undefined
    return agentId === this.config.agentId || agentId === `${this.config.agentId}@rbm.goog`
  }

  /**
   * `X-Goog-Signature` is the base64 HMAC-SHA512, keyed by the client token, of
   * the decoded `message.data`, and the event has to be the configured agent's.
   * Fails closed: with no webhookSecret configured nothing can be authenticated,
   * so nothing is accepted.
   */
  async validateWebhook(request: Request): Promise<boolean> {
    if (!hasWebhookSecret(this.config.webhookSecret)) return false
    const signature = request.headers.get('X-Goog-Signature')
    const data = await this.signedData(request)
    if (!signature || !data) return false
    if (!constantTimeEqual(signature, createHmac('sha512', this.config.webhookSecret).update(data).digest('base64'))) return false
    if (this.isForThisAgent(data)) return true
    logger.warn('A signed RBM event names another agent, or none — refused; check the configured agent ID')
    return false
  }

  /**
   * Only `message.data` is signed, so it alone is read from here on. A user's
   * message and a delivery or read receipt are dealt with; anything else (typing,
   * agent events) is acknowledged, since Google redelivers whatever is not.
   */
  async splitDelivery(request: Request): Promise<Request[]> {
    const data = await this.signedData(request)
    if (!data) throw new Error('Not an RBM delivery')
    const text = data.toString('utf8')
    const { eventType, messageId, senderPhoneNumber } = JSON.parse(text) as Partial<RBMUserEvent>
    const isReceipt = !!eventType && eventType in RECEIPT_STATUSES && !!messageId
    const isMessage = eventType === undefined && !!messageId && !!senderPhoneNumber
    if (!isReceipt && !isMessage) return []
    return [new Request(request.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text })]
  }

  /**
   * Parse a UserMessage into a normalized IncomingMessage: text, media files,
   * location sharing, and suggested replies.
   */
  async parseIncomingMessage(request: Request): Promise<IncomingMessage> {
    const message = await request.json() as RBMUserMessage

    if (!message.messageId || !message.senderPhoneNumber) {
      throw new Error('RCS webhook has no message content')
    }

    const file = message.userFile?.payload
    const metadata: Record<string, string> = {
      agentId: message.agentId,
    }

    if (message.suggestionResponse) {
      metadata.postbackData = message.suggestionResponse.postbackData
      metadata.suggestionType = message.suggestionResponse.type
    }

    if (message.location) {
      metadata.locationLat = String(message.location.latitude)
      metadata.locationLng = String(message.location.longitude)
    }

    return {
      channelType: 'rcs',
      externalId: message.messageId,
      senderIdentifier: message.senderPhoneNumber,
      body: message.text || message.suggestionResponse?.text,
      mediaUrls: file ? [file.fileUri] : undefined,
      mediaTypes: file ? [file.mimeType] : undefined,
      timestamp: message.sendTime,
      metadata,
    }
  }

  /** The signature says nothing about the URL, and an RCS agent has no telephone number. */
  async deliveryTarget(): Promise<DeliveryTarget> {
    return { proof: 'receiving-address' }
  }

  /**
   * Send a text message via RBM API.
   */
  async sendMessage(params: SendMessageParams): Promise<SendResult> {
    try {
      const response = await this.client.sendMessage(params.recipientIdentifier, {
        text: params.body,
      })

      if (response.error) {
        return { success: false, error: response.error.message }
      }

      return { success: true, externalId: agentMessageId(response.name) }
    } catch (err) {
      return {
        success: false,
        error: `RCS send failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * Send a media message via RBM API.
   */
  async sendMediaMessage(params: SendMediaParams): Promise<SendResult> {
    try {
      const response = await this.client.sendMessage(params.recipientIdentifier, {
        text: params.body || undefined,
        contentInfo: {
          fileUrl: params.mediaUrl,
          forceRefresh: true,
        },
      })

      if (response.error) {
        return { success: false, error: response.error.message }
      }

      return { success: true, externalId: agentMessageId(response.name) }
    } catch (err) {
      return {
        success: false,
        error: `RCS media send failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * Send a rich card message with optional suggestions.
   */
  async sendRichCard(params: {
    recipientIdentifier: string
    card: RBMCardContent
    conversationId: string
  }): Promise<SendResult> {
    try {
      const response = await this.client.sendMessage(params.recipientIdentifier, {
        richCard: {
          standaloneCard: {
            cardOrientation: 'VERTICAL',
            cardContent: params.card,
          },
        },
      })

      if (response.error) {
        return { success: false, error: response.error.message }
      }

      return { success: true, externalId: agentMessageId(response.name) }
    } catch (err) {
      return {
        success: false,
        error: `RCS rich card send failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * Send a carousel of rich cards.
   */
  async sendCarousel(params: {
    recipientIdentifier: string
    cards: RBMCardContent[]
    cardWidth: 'SMALL' | 'MEDIUM'
    conversationId: string
  }): Promise<SendResult> {
    try {
      const response = await this.client.sendMessage(params.recipientIdentifier, {
        richCard: {
          carouselCard: {
            cardWidth: params.cardWidth,
            cardContents: params.cards,
          },
        },
      })

      if (response.error) {
        return { success: false, error: response.error.message }
      }

      return { success: true, externalId: agentMessageId(response.name) }
    } catch (err) {
      return {
        success: false,
        error: `RCS carousel send failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * Send a message with suggested replies or actions.
   */
  async sendMessageWithSuggestions(params: {
    recipientIdentifier: string
    body: string
    suggestions: RBMSuggestion[]
    conversationId: string
  }): Promise<SendResult> {
    try {
      const response = await this.client.sendMessage(params.recipientIdentifier, {
        text: params.body,
        suggestions: params.suggestions,
      })

      if (response.error) {
        return { success: false, error: response.error.message }
      }

      return { success: true, externalId: agentMessageId(response.name) }
    } catch (err) {
      return {
        success: false,
        error: `RCS suggestions send failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * Check RBM agent status by attempting to get an access token.
   */
  async getChannelStatus(): Promise<ChannelStatus> {
    if (!hasWebhookSecret(this.config.webhookSecret)) {
      return { connected: false, error: missingWebhookSecretMessage('rcs') }
    }
    const result = await this.client.checkStatus()
    return {
      connected: result.connected,
      details: result.details,
      error: result.error,
    }
  }

  /**
   * Parse RBM delivery and read receipts into normalized status updates.
   */
  async parseStatusWebhook(request: Request): Promise<MessageStatusUpdate | null> {
    const event = await request.clone().json() as Partial<RBMUserEvent>
    const status = event.eventType ? RECEIPT_STATUSES[event.eventType] : undefined
    if (!status || !event.messageId || !event.sendTime) return null
    return { externalId: event.messageId, status, timestamp: event.sendTime }
  }
}
