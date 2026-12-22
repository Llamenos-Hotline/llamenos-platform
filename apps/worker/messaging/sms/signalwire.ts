import { safeFetch } from '../../lib/safe-fetch'
import type { ChannelStatus } from '../adapter'
import { TwilioSMSAdapter } from './twilio'
import { hasValidTwilioSignature } from '../../lib/twilio-signature'

/**
 * SignalWireSMSAdapter -- extends TwilioSMSAdapter since SignalWire is API-compatible.
 * Only the base URL and webhook validation header differ.
 * SignalWire uses a "space" subdomain: https://{space}.signalwire.com
 */
export class SignalWireSMSAdapter extends TwilioSMSAdapter {
  private space: string

  constructor(accountSid: string, authToken: string, phoneNumber: string, space: string, webhookBaseUrl = '') {
    super(accountSid, authToken, phoneNumber, webhookBaseUrl)
    this.space = space
  }

  protected override getApiBaseUrl(): string {
    return `https://${this.space}.signalwire.com/api/laml/2010-04-01/Accounts/${this.accountSid}`
  }

  override async validateWebhook(request: Request): Promise<boolean> {
    // SignalWire may send either X-SignalWire-Signature or X-Twilio-Signature
    const signature = request.headers.get('X-SignalWire-Signature')
      || request.headers.get('X-Twilio-Signature')
    return hasValidTwilioSignature(request, signature, this.authToken, this.webhookBaseUrl)
  }

  override async getChannelStatus(): Promise<ChannelStatus> {
    try {
      const res = await safeFetch(
        `${this.getApiBaseUrl()}.json`,
        {
          method: 'GET',
          headers: {
            'Authorization': 'Basic ' + btoa(`${this.accountSid}:${this.authToken}`),
          },
        }
      )

      if (res.ok) {
        const data = await res.json() as { status?: string; friendly_name?: string }
        return {
          connected: true,
          details: {
            provider: 'signalwire',
            channel: 'sms',
            space: this.space,
            accountStatus: data.status,
            accountName: data.friendly_name,
            phoneNumber: this.phoneNumber,
          },
        }
      }

      return {
        connected: false,
        error: `SignalWire API returned ${res.status}`,
      }
    } catch (err) {
      return {
        connected: false,
        error: err instanceof Error ? err.message : 'Unknown error connecting to SignalWire',
      }
    }
  }
}
