/**
 * Every place that checks a Twilio-style signature, against a delivery that
 * repeats a parameter name.
 */
import { describe, expect, it } from 'vitest'
import { TwilioSMSAdapter } from '@worker/messaging/sms/twilio'
import { SignalWireSMSAdapter } from '@worker/messaging/sms/signalwire'
import { AsteriskSMSAdapter } from '@worker/messaging/sms/asterisk'
import { TwilioWhatsAppClient } from '@worker/messaging/whatsapp/twilio-client'
import { WhatsAppAdapter } from '@worker/messaging/whatsapp/adapter'
import { TwilioAdapter } from '@worker/telephony/twilio'
import { SignalWireAdapter } from '@worker/telephony/signalwire'

const TOKEN = 'twilio-auth-token'
const URL_SIGNED = 'https://hotline.example/api/messaging/sms/webhook?hub=hub-1'
/**
 * Twilio's Node SDK 6.4.1 `getExpectedTwilioSignature` over these params, with
 * `Body` as `['b', 'a', 'B', 'a']`: names in code-unit order, a repeated name's
 * distinct values in that order too.
 */
const SIGNATURE = 'Y4M/rEA2klLwnW3UTZSCpQuhVzg='
const BODY = 'MessageSid=SM1&From=%2B15559876543&To=%2B15551234567&Body=b&Body=a&Body=B&Body=a&abc=1&Zed=2'

const delivery = (body = BODY, signature = SIGNATURE) => new Request(URL_SIGNED, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
  body,
})

const sms = new TwilioSMSAdapter('AC1', TOKEN, '+15551234567')
const whatsApp = WhatsAppAdapter.createWithTwilioClient(
  { integrationMode: 'twilio', autoReplies: {}, templates: [] } as never,
  new TwilioWhatsAppClient('AC1', TOKEN, '+15551234567'),
)

const validators = {
  'Twilio SMS': sms,
  'SignalWire SMS': new SignalWireSMSAdapter('AC1', TOKEN, '+15551234567', 'space'),
  'Asterisk SMS through Twilio': new AsteriskSMSAdapter(sms),
  'Twilio WhatsApp': whatsApp,
  'Twilio voice': new TwilioAdapter('AC1', TOKEN, '+15551234567'),
  'SignalWire voice': new SignalWireAdapter('AC1', TOKEN, '+15551234567', 'space'),
}

describe.each(Object.entries(validators))('%s signature', (_name, adapter) => {
  it('accepts a repeated name signed as Twilio\'s SDK signs it', async () => {
    expect(await adapter.validateWebhook(delivery())).toBe(true)
  })

  it('refuses the delivery with one of the repeated values changed', async () => {
    expect(await adapter.validateWebhook(delivery(BODY.replace('Body=B', 'Body=C')))).toBe(false)
  })
})

describe('the replay claim of a Twilio-signed messaging delivery', () => {
  const reordered = 'Zed=2&abc=1&Body=a&Body=B&Body=b&To=%2b15551234567&From=%2B15559876543&Message%53id=SM1'

  it.each(Object.entries(validators).filter(([name]) => name.includes('SMS') || name.includes('WhatsApp')))(
    '%s: is the same for a copy re-encoded and reordered',
    async (_name, adapter) => {
      const messaging = adapter as typeof sms
      expect(await messaging.validateWebhook(delivery(reordered))).toBe(true)
      expect(await messaging.replayKey(delivery(reordered))).toBe(await messaging.replayKey(delivery()))
    },
  )
})
