import { safeFetch } from '../../lib/safe-fetch'
import { hasValidTwilioSignature, twilioSignedString } from '../../lib/twilio-signature'
import type { TwilioSendMessageResponse } from './types'
import { taggedUserId } from './identifier'
import { ProviderSendError, sendFailure } from '../send-failure'

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01/Accounts'

/** https://www.twilio.com/docs/whatsapp/key-concepts — a user id is addressed with no `+`. */
function addressee(identifier: string): string {
  const userId = taggedUserId(identifier)
  return userId === null ? `whatsapp:+${identifier.replace(/^\+/, '')}` : `whatsapp:${userId}`
}

/**
 * TwilioWhatsAppClient -- sends WhatsApp messages via Twilio's Messaging API.
 *
 * Twilio handles WhatsApp by prefixing phone numbers with "whatsapp:"
 * and routing through the same Messaging API used for SMS.
 */
export class TwilioWhatsAppClient {
  private readonly accountSid: string
  private readonly authToken: string
  private readonly whatsappNumber: string
  private readonly webhookBaseUrl: string

  constructor(accountSid: string, authToken: string, whatsappNumber: string, webhookBaseUrl = '') {
    this.accountSid = accountSid
    this.authToken = authToken
    this.whatsappNumber = whatsappNumber
    this.webhookBaseUrl = webhookBaseUrl
  }

  /**
   * Send a plain text message via Twilio WhatsApp.
   */
  async sendTextMessage(
    to: string,
    body: string,
  ): Promise<TwilioSendMessageResponse> {
    const params = new URLSearchParams({
      From: `whatsapp:+${this.whatsappNumber.replace(/^\+/, '')}`,
      To: addressee(to),
      Body: body,
    })

    return this.postMessage(params)
  }

  /**
   * Send a media message via Twilio WhatsApp.
   * Twilio accepts a MediaUrl parameter alongside the body.
   */
  async sendMediaMessage(
    to: string,
    mediaUrl: string,
    _mediaType: string,
    caption?: string,
  ): Promise<TwilioSendMessageResponse> {
    const params = new URLSearchParams({
      From: `whatsapp:+${this.whatsappNumber.replace(/^\+/, '')}`,
      To: addressee(to),
      MediaUrl: mediaUrl,
    })
    if (caption) {
      params.set('Body', caption)
    }

    return this.postMessage(params)
  }

  /** Validate an incoming Twilio webhook signature (lib/twilio-signature.ts). */
  async validateSignature(request: Request): Promise<boolean> {
    return hasValidTwilioSignature(request, request.headers.get('X-Twilio-Signature'), this.authToken, this.webhookBaseUrl)
  }

  /** What that signature covers. */
  async signedString(request: Request): Promise<string> {
    return twilioSignedString(request, this.webhookBaseUrl)
  }

  /**
   * Check if the Twilio API is reachable with valid credentials.
   */
  async checkHealth(): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await safeFetch(
        `${TWILIO_API_BASE}/${this.accountSid}.json`,
        {
          headers: {
            Authorization: 'Basic ' + btoa(`${this.accountSid}:${this.authToken}`),
          },
        },
      )
      if (res.ok) {
        return { ok: true }
      }
      const body = await res.text()
      return { ok: false, error: `Twilio API returned ${res.status}: ${body}` }
    } catch (err) {
      return { ok: false, error: `Twilio API unreachable: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  // --- Private helpers ---

  private async postMessage(
    params: URLSearchParams,
  ): Promise<TwilioSendMessageResponse> {
    const res = await safeFetch(
      `${TWILIO_API_BASE}/${this.accountSid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + btoa(`${this.accountSid}:${this.authToken}`),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params,
      },
    )

    if (!res.ok) {
      const body = await res.json().catch(() => null) as { code?: unknown } | null
      throw new ProviderSendError(sendFailure('provider-rejected', body?.code, res.status))
    }

    return res.json() as Promise<TwilioSendMessageResponse>
  }
}
