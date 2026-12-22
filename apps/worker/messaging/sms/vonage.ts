import { safeFetch } from '../../lib/safe-fetch'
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
import { receivingNumber } from '../hub-binding'
import { hasValidVonageJwt, hasValidVonageSmsSignature, vonageSmsSignedString } from './vonage-signature'
import type { MessageDeliveryStatus } from '../../types'
import type { MessagingChannelType } from '@shared/types'

/** SMS API webhook: an inbound message, or a delivery receipt (which has `status`). */
interface VonageSmsApiWebhook {
  msisdn: string       // the other party's number (no + prefix)
  to: string           // inbound: our number. Receipt: the sender ID we sent from
  messageId: string
  text?: string
  type?: string
  status?: string
  'err-code'?: string
  'message-timestamp'?: string
  timestamp?: string
}

/** Messages API webhook: an inbound message, or a message status (which has `status`). */
interface VonageMessagesWebhook {
  message_uuid: string
  to: string
  from: string
  message_type?: string
  text?: string
  image?: { url: string }
  audio?: { url: string }
  video?: { url: string }
  file?: { url: string }
  status?: string
  error?: { title?: string; detail?: string }
  timestamp?: string
  'message-timestamp'?: never
}

type VonageWebhook = VonageSmsApiWebhook | VonageMessagesWebhook

const isMessagesApi = (data: VonageWebhook): data is VonageMessagesWebhook => 'message_uuid' in data

/** The Messages API's token; absent on an SMS API delivery, which carries `sig`. */
const bearerToken = (request: Request): string | undefined =>
  /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1]

/** The statuses of both APIs. */
const DELIVERY_STATUSES: Record<string, MessageDeliveryStatus> = {
  // Messages API
  submitted: 'sent',
  delivered: 'delivered',
  read: 'read',
  rejected: 'failed',
  undeliverable: 'failed',
  // SMS API delivery receipts
  accepted: 'sent',
  buffered: 'sent',
  unknown: 'sent',
  failed: 'failed',
  expired: 'failed',
}

/**
 * VonageSMSAdapter -- Vonage (formerly Nexmo) SMS implementation of MessagingAdapter.
 * Vonage posts JSON webhooks, from its SMS API or its Messages API depending on
 * how the number is set up; both are authenticated with the account's signature
 * secret (vonage-signature.ts).
 */
export class VonageSMSAdapter implements MessagingAdapter {
  readonly channelType: MessagingChannelType = 'sms' as const

  private apiKey: string
  private apiSecret: string
  private phoneNumber: string
  private signatureSecret: string | undefined

  constructor(apiKey: string, apiSecret: string, phoneNumber: string, signatureSecret?: string) {
    this.apiKey = apiKey
    this.apiSecret = apiSecret
    this.phoneNumber = phoneNumber
    this.signatureSecret = signatureSecret
  }

  async parseIncomingMessage(request: Request): Promise<IncomingMessage> {
    const data = await request.clone().json() as VonageWebhook
    if (data.status !== undefined) throw new Error('A Vonage status callback is not a message')

    const sender = isMessagesApi(data) ? data.from : data.msisdn
    const externalId = isMessagesApi(data) ? data.message_uuid : data.messageId
    // Without the provider's id a redelivery could not be told from a new message.
    if (!sender || !externalId) throw new Error('A Vonage message names no sender or message id')
    const media = isMessagesApi(data) ? (data.image ?? data.audio ?? data.video ?? data.file) : undefined

    return {
      channelType: this.channelType,
      externalId,
      // Vonage writes numbers without a + prefix -- normalize to E.164
      senderIdentifier: sender.startsWith('+') ? sender : `+${sender}`,
      body: data.text || undefined,
      mediaUrls: media ? [media.url] : undefined,
      timestamp: data['message-timestamp'] || data.timestamp || new Date().toISOString(),
      metadata: {
        to: data.to,
        type: (isMessagesApi(data) ? data.message_type : data.type) ?? 'text',
      },
    }
  }

  async parseStatusWebhook(request: Request): Promise<MessageStatusUpdate | null> {
    const data = await request.clone().json() as VonageWebhook
    const status = data.status === undefined ? undefined : DELIVERY_STATUSES[data.status]
    if (!status) return null

    const failureReason = isMessagesApi(data)
      ? data.error?.detail ?? data.error?.title
      : data['err-code'] && `Vonage error ${data['err-code']}`
    return {
      externalId: isMessagesApi(data) ? data.message_uuid : data.messageId,
      status,
      timestamp: data['message-timestamp'] || data.timestamp || new Date().toISOString(),
      ...(status === 'failed' && { failureReason }),
    }
  }

  async validateWebhook(request: Request): Promise<boolean> {
    if (!this.signatureSecret) return false
    const token = bearerToken(request)
    if (token) {
      return hasValidVonageJwt(token, new Uint8Array(await request.clone().arrayBuffer()), this.signatureSecret)
    }
    const params: unknown = await request.clone().json().catch(() => null)
    return hasValidVonageSmsSignature(params, this.signatureSecret)
  }

  /** The token hashes the body's bytes; `sig` covers the params, however they are written. */
  async replayKey(request: Request): Promise<string> {
    const signed = bearerToken(request) ? null : vonageSmsSignedString(await request.clone().json())
    return signed ?? request.clone().text()
  }

  /**
   * Neither signature covers the URL; the body names our number. On a status it
   * is the Messages API's `from`, and the SMS API's `to`.
   */
  async deliveryTarget(request: Request): Promise<DeliveryTarget> {
    const data = await request.clone().json() as VonageWebhook
    const ours = isMessagesApi(data) && data.status !== undefined ? data.from : data.to
    return { proof: 'receiving-address', number: receivingNumber(ours) }
  }

  async sendMessage(params: SendMessageParams): Promise<SendResult> {
    // Vonage SMS API: POST to rest.nexmo.com/sms/json
    const body = {
      api_key: this.apiKey,
      api_secret: this.apiSecret,
      to: stripPlusPrefix(params.recipientIdentifier),
      from: stripPlusPrefix(this.phoneNumber),
      text: params.body,
    }

    try {
      const res = await safeFetch('https://rest.nexmo.com/sms/json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      if (res.ok) {
        const data = await res.json() as VonageSMSResponse
        const message = data.messages?.[0]
        if (message && message.status === '0') {
          return { success: true, externalId: message['message-id'] }
        }
        return {
          success: false,
          error: message?.['error-text'] ?? 'Vonage SMS send failed',
        }
      }

      return {
        success: false,
        error: `Vonage SMS API returned ${res.status}`,
      }
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error sending Vonage SMS',
      }
    }
  }

  async sendMediaMessage(params: SendMediaParams): Promise<SendResult> {
    // Vonage Messages API (v1): POST to api.nexmo.com/v1/messages
    // Uses JWT auth (Basic auth with api_key:api_secret as fallback)
    const body = {
      channel: 'sms',
      message_type: 'image',
      to: stripPlusPrefix(params.recipientIdentifier),
      from: stripPlusPrefix(this.phoneNumber),
      image: {
        url: params.mediaUrl,
        caption: params.body,
      },
    }

    try {
      const res = await safeFetch('https://api.nexmo.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Basic ' + btoa(`${this.apiKey}:${this.apiSecret}`),
        },
        body: JSON.stringify(body),
      })

      if (res.ok) {
        const data = await res.json() as { message_uuid?: string }
        return { success: true, externalId: data.message_uuid }
      }

      const errorData = await res.json().catch(() => null) as { title?: string; detail?: string } | null
      return {
        success: false,
        error: errorData?.detail ?? errorData?.title ?? `Vonage Messages API returned ${res.status}`,
      }
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error sending Vonage media message',
      }
    }
  }

  async getChannelStatus(): Promise<ChannelStatus> {
    if (!this.signatureSecret) {
      return { connected: false, error: 'Vonage signature secret is not set, so inbound SMS is refused' }
    }
    try {
      // Check account balance as a health indicator
      const res = await safeFetch(
        `https://rest.nexmo.com/account/get-balance?api_key=${this.apiKey}&api_secret=${this.apiSecret}`,
        { method: 'GET' }
      )

      if (res.ok) {
        const data = await res.json() as { value?: number; autoReload?: boolean }
        return {
          connected: true,
          details: {
            provider: 'vonage',
            channel: 'sms',
            balance: data.value,
            autoReload: data.autoReload,
            phoneNumber: this.phoneNumber,
          },
        }
      }

      return {
        connected: false,
        error: `Vonage API returned ${res.status}`,
      }
    } catch (err) {
      return {
        connected: false,
        error: err instanceof Error ? err.message : 'Unknown error connecting to Vonage',
      }
    }
  }
}

// --- Helper types ---

interface VonageSMSResponse {
  messages?: Array<{
    status: string
    'message-id'?: string
    'error-text'?: string
  }>
}

/**
 * Strip the leading '+' from a phone number.
 * Vonage APIs expect numbers without the + prefix.
 */
function stripPlusPrefix(phone: string): string {
  return phone.startsWith('+') ? phone.slice(1) : phone
}
