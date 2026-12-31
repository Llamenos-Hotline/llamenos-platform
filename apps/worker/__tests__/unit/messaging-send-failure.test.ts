/**
 * A failed send or delivery receipt reports a fixed code and the provider's
 * number, never the provider's words (#4260).
 *
 * What a provider says about a refusal is free text it controls: it can quote
 * the recipient, the message or the media URL. `SendResult.error` and
 * `MessageStatusUpdate.failureReason` are what the callers store, so every
 * adapter is driven with a response that carries a marker everywhere such text
 * can sit.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { safeFetch } from '@worker/lib/safe-fetch'
import type { MessagingAdapter, SendResult } from '@worker/messaging/adapter'
import { sendFailure } from '@worker/messaging/send-failure'
import { TwilioSMSAdapter } from '@worker/messaging/sms/twilio'
import { SignalWireSMSAdapter } from '@worker/messaging/sms/signalwire'
import { VonageSMSAdapter } from '@worker/messaging/sms/vonage'
import { PlivoSMSAdapter } from '@worker/messaging/sms/plivo'
import { AsteriskSMSAdapter } from '@worker/messaging/sms/asterisk'
import { WhatsAppAdapter } from '@worker/messaging/whatsapp/adapter'
import { TwilioWhatsAppClient } from '@worker/messaging/whatsapp/twilio-client'
import { TelegramAdapter } from '@worker/messaging/telegram/adapter'
import { SignalAdapter } from '@worker/messaging/signal/adapter'
import { RCSAdapter } from '@worker/messaging/rcs/adapter'

vi.mock('@worker/lib/safe-fetch', () => ({ safeFetch: vi.fn() }))

const fetchMock = vi.mocked(safeFetch)

/** Stands for anything a provider might quote back. */
const MARKER = 'QUOTED-BY-PROVIDER-+15550100999'

const PHONE = '+15551234567'
const text = { recipientIdentifier: '+15559876543', body: 'hi', conversationId: 'conv-1' }
const media = { ...text, mediaUrl: `https://media.example/${MARKER}`, mediaType: 'image/jpeg' }
const telegramText = { ...text, recipientIdentifier: '4242' }
const telegramMedia = { ...media, recipientIdentifier: '4242' }

const answer = (status: number, body: unknown): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

const twilio = () => new TwilioSMSAdapter('AC-test', 'token', PHONE)
const signalwire = () => new SignalWireSMSAdapter('AC-test', 'token', PHONE, 'space')
const vonage = () => new VonageSMSAdapter('key', 'secret', PHONE, 'sig')
const plivo = () => new PlivoSMSAdapter('auth-id', 'token', PHONE)
const whatsappMeta = () => new WhatsAppAdapter({
  integrationMode: 'direct', phoneNumberId: '1', businessAccountId: '2', accessToken: 't', appSecret: 's',
})
const whatsappTwilio = () => WhatsAppAdapter.createWithTwilioClient(
  { integrationMode: 'twilio' },
  new TwilioWhatsAppClient('AC-test', 'token', PHONE, ''),
)
const telegram = () => new TelegramAdapter({ enabled: true, botToken: 'bot', webhookSecret: 'secret' })
const signal = () => new SignalAdapter({
  bridgeUrl: 'http://bridge.internal', bridgeApiKey: 'k', webhookSecret: 's', registeredNumber: PHONE,
})

/** The RCS client signs a real JWT before it sends; the test answers the token exchange too. */
async function rcs(): Promise<RCSAdapter> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
  return new RCSAdapter({
    agentId: 'agent',
    serviceAccountKey: JSON.stringify({
      client_email: 'a@b.example',
      private_key: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n`,
    }),
    webhookSecret: 'secret',
    fallbackToSms: false,
  })
}

interface Refusal {
  name: string
  adapter: () => MessagingAdapter | Promise<MessagingAdapter>
  media?: true
  telegram?: true
  answers: () => Response
  expected: string
}

const twilioError = () => answer(400, { code: 21211, message: MARKER, more_info: MARKER, status: 400 })
const plivoError = () => answer(401, { api_id: 'x', error: MARKER })
const metaError = () => answer(400, { error: { message: MARKER, type: 'OAuthException', code: 131026, error_data: { details: MARKER } } })
const telegramError = () => answer(403, { ok: false, error_code: 403, description: MARKER })
const signalError = () => answer(500, { error: MARKER })
const rbmError = () => answer(404, { error: { code: 404, message: MARKER, status: 'NOT_FOUND' } })

const REFUSALS: Refusal[] = [
  { name: 'Twilio SMS', adapter: twilio, answers: twilioError, expected: 'provider-rejected:21211' },
  { name: 'Twilio MMS', adapter: twilio, media: true, answers: twilioError, expected: 'provider-rejected:21211' },
  { name: 'SignalWire SMS', adapter: signalwire, answers: twilioError, expected: 'provider-rejected:21211' },
  {
    name: 'Vonage SMS',
    adapter: vonage,
    answers: () => answer(200, { messages: [{ status: '6', 'error-text': MARKER }] }),
    expected: 'provider-rejected:6',
  },
  { name: 'Vonage SMS, HTTP error', adapter: vonage, answers: () => answer(500, MARKER), expected: 'provider-rejected:500' },
  {
    name: 'Vonage media',
    adapter: vonage,
    media: true,
    answers: () => answer(422, { type: MARKER, title: 1150, detail: MARKER, instance: MARKER }),
    expected: 'provider-rejected:1150',
  },
  { name: 'Plivo SMS', adapter: plivo, answers: plivoError, expected: 'provider-rejected:401' },
  { name: 'Plivo MMS', adapter: plivo, media: true, answers: plivoError, expected: 'provider-rejected:401' },
  { name: 'Asterisk (delegated SMS)', adapter: () => new AsteriskSMSAdapter(twilio()), answers: twilioError, expected: 'provider-rejected:21211' },
  { name: 'WhatsApp (Meta) text', adapter: whatsappMeta, answers: metaError, expected: 'provider-rejected:131026' },
  { name: 'WhatsApp (Meta) media', adapter: whatsappMeta, media: true, answers: metaError, expected: 'provider-rejected:131026' },
  { name: 'WhatsApp (Twilio) text', adapter: whatsappTwilio, answers: twilioError, expected: 'provider-rejected:21211' },
  { name: 'WhatsApp (Twilio) media', adapter: whatsappTwilio, media: true, answers: twilioError, expected: 'provider-rejected:21211' },
  { name: 'Telegram text', adapter: telegram, telegram: true, answers: telegramError, expected: 'provider-rejected:403' },
  { name: 'Telegram media', adapter: telegram, telegram: true, media: true, answers: telegramError, expected: 'provider-rejected:403' },
  { name: 'Signal text', adapter: signal, answers: signalError, expected: 'provider-rejected:500' },
  { name: 'RCS text', adapter: rcs, answers: rbmError, expected: 'provider-rejected:404' },
  { name: 'RCS media', adapter: rcs, media: true, answers: rbmError, expected: 'provider-rejected:404' },
]

/** Answers the send with `respond`; Google's token exchange, which precedes an RCS send, succeeds. */
function providerAnswers(respond: () => Response): void {
  fetchMock.mockImplementation(async (url) =>
    String(url).startsWith('https://oauth2.googleapis.com/')
      ? answer(200, { access_token: 'token', expires_in: 3600 })
      : respond(),
  )
}

const send = (adapter: MessagingAdapter, c: { media?: true; telegram?: true }): Promise<SendResult> =>
  c.media
    ? adapter.sendMediaMessage(c.telegram ? telegramMedia : media)
    : adapter.sendMessage(c.telegram ? telegramText : text)

function expectFailure(result: unknown, expected: string): void {
  expect(result).toMatchObject({ success: false, error: expected })
  expect(JSON.stringify(result)).not.toContain('QUOTED-BY-PROVIDER')
}

beforeEach(() => {
  fetchMock.mockReset()
})

describe('a send the provider refuses', () => {
  it.each(REFUSALS)('$name reports $expected', async (c) => {
    providerAnswers(c.answers)
    expectFailure(await send(await c.adapter(), c), c.expected)
  })
})

describe('a send that gets no answer', () => {
  it.each(REFUSALS)('$name reports provider-unreachable', async (c) => {
    fetchMock.mockRejectedValue(new Error(`connect ECONNREFUSED ${MARKER}`))
    expectFailure(await send(await c.adapter(), c), 'provider-unreachable')
  })
})

describe('the Signal adapter', () => {
  it('names a media download failure without the media URL', async () => {
    providerAnswers(() => answer(404, MARKER))
    expectFailure(await signal().sendMediaMessage(media), 'media-unavailable:404')
  })

  it.each([
    ['a reaction', () => signal().sendReaction({ recipientIdentifier: PHONE, targetAuthor: PHONE, targetTimestamp: 1, emoji: 'x' })],
    ['a receipt', () => signal().sendReceipt({ recipientIdentifier: PHONE, targetTimestamps: [1] })],
  ])('reports the status of a refused %s', async (_what, act) => {
    providerAnswers(signalError)
    expectFailure(await act(), 'provider-rejected:500')
  })
})

describe('the RCS rich sends', () => {
  const card = { title: 'title' }
  const suggestions = [{ reply: { text: 'ok', postbackData: 'ok' } }]

  it.each([
    ['rich card', (a: RCSAdapter) => a.sendRichCard({ ...text, card })],
    ['carousel', (a: RCSAdapter) => a.sendCarousel({ ...text, cards: [card, card], cardWidth: 'SMALL' })],
    ['suggestions', (a: RCSAdapter) => a.sendMessageWithSuggestions({ ...text, suggestions })],
  ])('report a refused %s by number', async (_what, act) => {
    providerAnswers(rbmError)
    expectFailure(await act(await rcs()), 'provider-rejected:404')
  })
})

describe('a Telegram send to something that is not a chat id', () => {
  it('reports invalid-recipient', async () => {
    const recipientIdentifier = 'not-a-chat-id'
    expectFailure(await telegram().sendMessage({ ...text, recipientIdentifier }), 'invalid-recipient')
    expectFailure(await telegram().sendMediaMessage({ ...media, recipientIdentifier }), 'invalid-recipient')
  })
})

describe('a delivery receipt reporting failure', () => {
  const form = (fields: Record<string, string>) =>
    new Request('https://example.com/webhook', { method: 'POST', body: new URLSearchParams(fields) })
  const json = (body: unknown) =>
    new Request('https://example.com/webhook', { method: 'POST', body: JSON.stringify(body) })
  const twilioReceipt = () => form({ MessageSid: 'SM1', MessageStatus: 'undelivered', ErrorCode: '30003', ErrorMessage: MARKER })
  const metaReceipt = (errors: unknown[]) => json({
    entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.1', status: 'failed', timestamp: '1700000000', errors }] } }] }],
  })

  it.each([
    ['Twilio', twilio, twilioReceipt(), 'delivery-failed:30003'],
    ['SignalWire', signalwire, twilioReceipt(), 'delivery-failed:30003'],
    ['Twilio, no detail', twilio, form({ MessageSid: 'SM1', MessageStatus: 'failed' }), 'delivery-failed'],
    ['Twilio, a code that is not a number', twilio, form({ MessageSid: 'SM1', MessageStatus: 'failed', ErrorCode: MARKER }), 'delivery-failed'],
    [
      'Vonage SMS API', vonage,
      json({ msisdn: '1', to: '2', messageId: 'v1', status: 'failed', 'err-code': '5' }),
      'delivery-failed:5',
    ],
    [
      'Vonage Messages API', vonage,
      json({ message_uuid: 'u1', to: '1', from: '2', status: 'rejected', error: { type: MARKER, title: '1260', detail: MARKER } }),
      'delivery-failed:1260',
    ],
    [
      'Vonage Messages API, a title in words', vonage,
      json({ message_uuid: 'u1', to: '1', from: '2', status: 'rejected', error: { title: MARKER, detail: MARKER } }),
      'delivery-failed',
    ],
    ['WhatsApp (Meta)', whatsappMeta, metaReceipt([{ code: 131050, title: MARKER, message: MARKER }]), 'delivery-failed:131050'],
    ['WhatsApp (Meta), no errors', whatsappMeta, metaReceipt([]), 'delivery-failed'],
    ['WhatsApp (Twilio)', whatsappTwilio, twilioReceipt(), 'delivery-failed:30003'],
  ])('%s reports %s', async (_name, adapter, request, expected) => {
    const update = await adapter().parseStatusWebhook(request)
    expect(update).toMatchObject({ status: 'failed', failureReason: expected })
    expect(JSON.stringify(update)).not.toContain('QUOTED-BY-PROVIDER')
  })

  it.each([
    ['Twilio', twilio, form({ MessageSid: 'SM1', MessageStatus: 'delivered' })],
    ['Vonage', vonage, json({ msisdn: '1', to: '2', messageId: 'v1', status: 'delivered', 'err-code': '0' })],
  ])('%s gives a delivered message no failure reason', async (_name, adapter, request) => {
    const update = await adapter().parseStatusWebhook(request)
    expect(update).toMatchObject({ status: 'delivered' })
    expect(update).not.toHaveProperty('failureReason', expect.anything())
  })
})

describe('sendFailure', () => {
  it('takes the first candidate that is a provider error number', () => {
    expect(sendFailure('provider-rejected', undefined, 'ERR', 500)).toBe('provider-rejected:500')
    expect(sendFailure('provider-rejected', '30003', 400)).toBe('provider-rejected:30003')
  })

  it('takes nothing long enough to be a telephone number, and no words', () => {
    expect(sendFailure('delivery-failed', 15550100999, '15550100999', -1, 1.5, '12 34', MARKER)).toBe('delivery-failed')
  })
})
