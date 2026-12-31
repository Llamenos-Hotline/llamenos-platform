import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { WhatsAppAdapter } from '@worker/messaging/whatsapp/adapter'
import { TwilioWhatsAppClient } from '@worker/messaging/whatsapp/twilio-client'
import type { WhatsAppConfig } from '@shared/types'


// --- Test fixtures ---

const directConfig: WhatsAppConfig = {
  integrationMode: 'direct',
  phoneNumberId: 'phone-id-123',
  businessAccountId: 'biz-acct-456',
  accessToken: 'meta-access-token',
  appSecret: 'meta-app-secret',
}

const twilioConfig: WhatsAppConfig = {
  integrationMode: 'twilio',
}

describe('WhatsAppAdapter', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('channelType', () => {
    it('is whatsapp', () => {
      const adapter = new WhatsAppAdapter(directConfig)
      expect(adapter.channelType).toBe('whatsapp')
    })
  })

  describe('constructor', () => {
    it('throws for twilio mode without factory', () => {
      expect(() => new WhatsAppAdapter(twilioConfig)).toThrow(
        'Twilio WhatsApp mode must be constructed via createWhatsAppAdapter factory',
      )
    })

    it('throws for direct mode missing required fields', () => {
      const badConfig: WhatsAppConfig = {
        integrationMode: 'direct',
        phoneNumberId: 'id',
        // missing businessAccountId, accessToken, appSecret
      }
      expect(() => new WhatsAppAdapter(badConfig)).toThrow(
        'WhatsApp direct mode requires',
      )
    })
  })

  // =============================================================================
  // Direct (Meta Cloud API) mode
  // =============================================================================

  describe('direct mode', () => {
    let adapter: WhatsAppAdapter

    beforeEach(() => {
      adapter = new WhatsAppAdapter(directConfig)
    })

    // --- parseIncomingMessage ---

    describe('parseIncomingMessage', () => {
      it('parses a text message', async () => {
        const payload = {
          entry: [{
            changes: [{
              value: {
                metadata: { phone_number_id: 'phone-id-123' },
                messages: [{
                  id: 'wamid-001',
                  from: '15559876543',
                  type: 'text',
                  timestamp: '1700000000',
                  text: { body: 'Hello from WhatsApp' },
                }],
                contacts: [{
                  wa_id: '15559876543',
                  profile: { name: 'Test User' },
                }],
              },
            }],
          }],
        }
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'Content-Type': 'application/json' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.channelType).toBe('whatsapp')
        expect(result.externalId).toBe('wamid-001')
        expect(result.senderIdentifier).toBe('15559876543')
        expect(result).not.toHaveProperty('senderIdentifierHash')
        expect(result.body).toBe('Hello from WhatsApp')
        expect(result.metadata?.phoneNumberId).toBe('phone-id-123')
      })

      it('parses an image message with caption', async () => {
        const payload = {
          entry: [{
            changes: [{
              value: {
                metadata: { phone_number_id: 'phone-id-123' },
                messages: [{
                  id: 'wamid-002',
                  from: '15559876543',
                  type: 'image',
                  timestamp: '1700000000',
                  image: {
                    id: 'media-id-abc',
                    mime_type: 'image/jpeg',
                    caption: 'Look at this!',
                  },
                }],
              },
            }],
          }],
        }
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'Content-Type': 'application/json' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.body).toBe('Look at this!')
        expect(result.mediaUrls).toEqual(['media-id-abc'])
        expect(result.mediaTypes).toEqual(['image/jpeg'])
      })

      it('parses an audio message without body', async () => {
        const payload = {
          entry: [{
            changes: [{
              value: {
                metadata: { phone_number_id: 'phone-id-123' },
                messages: [{
                  id: 'wamid-003',
                  from: '15559876543',
                  type: 'audio',
                  timestamp: '1700000000',
                  audio: { id: 'audio-file-id', mime_type: 'audio/ogg' },
                }],
              },
            }],
          }],
        }
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'Content-Type': 'application/json' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.body).toBeUndefined()
        expect(result.mediaUrls).toEqual(['audio-file-id'])
        expect(result.mediaTypes).toEqual(['audio/ogg'])
      })

      it('parses a location message', async () => {
        const payload = {
          entry: [{
            changes: [{
              value: {
                metadata: { phone_number_id: 'phone-id-123' },
                messages: [{
                  id: 'wamid-004',
                  from: '15559876543',
                  type: 'location',
                  timestamp: '1700000000',
                  location: {
                    latitude: 40.7128,
                    longitude: -74.0060,
                    name: 'New York City',
                    address: 'New York, NY 10007',
                  },
                }],
              },
            }],
          }],
        }
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'Content-Type': 'application/json' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.body).toContain('40.7128')
        expect(result.body).toContain('-74.006')
        expect(result.body).toContain('New York City')
      })

      // Meta drops `messages[].from` when it cannot share the phone number, and names
      // the sender by their business-scoped user id alone.
      const textFrom = (sender: { from?: string; from_user_id?: string }) => new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: [{
            changes: [{
              value: {
                metadata: { phone_number_id: 'phone-id-123' },
                messages: [{ id: 'wamid-006', type: 'text', timestamp: '1700000000', text: { body: 'hi' }, ...sender }],
              },
            }],
          }],
        }),
      })

      it('identifies a sender with no phone number by their user id', async () => {
        const result = await adapter.parseIncomingMessage(textFrom({ from_user_id: 'US.13491208655302741918' }))

        expect(result.senderIdentifier).toBe('bsuid:US.13491208655302741918')
        expect(result.aliases).toBeUndefined()
      })

      it('keeps the phone number as the identity, with the user id beside it, when it has both', async () => {
        const result = await adapter.parseIncomingMessage(
          textFrom({ from: '15559876543', from_user_id: 'US.13491208655302741918' }),
        )

        expect(result.senderIdentifier).toBe('15559876543')
        expect(result.aliases).toEqual(['bsuid:US.13491208655302741918'])
      })

      // #4227: only the identity fields name the sender; metadata never does.
      it('puts nothing about the sender in metadata', async () => {
        const result = await adapter.parseIncomingMessage(new Request('https://example.com/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            entry: [{ changes: [{ value: {
              metadata: { phone_number_id: 'phone-id-123' },
              contacts: [{ wa_id: '15559876543', user_id: 'US.13491208655302741918', profile: { name: 'Test User', username: 'testuser' } }],
              messages: [{ from: '15559876543', from_user_id: 'US.13491208655302741918', id: 'wamid-007', type: 'text', timestamp: '1700000000', text: { body: 'hi' } }],
            } }] }],
          }),
        }))

        expect(result.metadata).toEqual({ messageType: 'text', phoneNumberId: 'phone-id-123' })
      })

      it('refuses a message that names no sender', async () => {
        await expect(adapter.parseIncomingMessage(textFrom({}))).rejects.toThrow('no sender')
      })

      it('throws when webhook has no messages', async () => {
        const payload = {
          entry: [{
            changes: [{
              value: {
                metadata: { phone_number_id: 'phone-id-123' },
                statuses: [{ id: 'wamid-005', status: 'delivered' }],
              },
            }],
          }],
        }
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'Content-Type': 'application/json' },
        })

        await expect(adapter.parseIncomingMessage(request)).rejects.toThrow(
          'no messages',
        )
      })
    })

    // --- splitDelivery ---

    describe('splitDelivery', () => {
      const metadata = { display_phone_number: '15550001111', phone_number_id: 'phone-id-123' }
      const contact = (waId: string) => ({ wa_id: waId, profile: { name: `Caller ${waId}` } })
      const message = (id: string, from: string) => ({ id, from, type: 'text', timestamp: '1700000000', text: { body: id } })
      const status = (id: string, value: string) => ({ id, status: value, timestamp: '1700000000', recipient_id: '1555' })
      const delivery = (...entries: object[][]) => new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          object: 'whatsapp_business_account',
          entry: entries.map((values) => ({ id: 'ba', changes: values.map((value) => ({ field: 'messages', value })) })),
        }),
      })
      const split = (request: Request) => adapter.splitDelivery(request)

      it('gives one delivery per message, across entries, changes and arrays, in order', async () => {
        const events = await split(delivery(
          [
            { metadata, contacts: [contact('1'), contact('2')], messages: [message('a', '1'), message('b', '2')] },
            { metadata, contacts: [contact('1')], messages: [message('c', '1')] },
          ],
          [{ metadata: { ...metadata, display_phone_number: '15550002222' }, messages: [message('d', '3')] }],
        ))

        const parsed = await Promise.all(events.map((e) => adapter.parseIncomingMessage(e.clone())))
        expect(parsed.map((m) => [m.externalId, m.senderIdentifier, m.body])).toEqual([
          ['a', '1', 'a'], ['b', '2', 'b'], ['c', '1', 'c'], ['d', '3', 'd'],
        ])
        // Each keeps its own receiving number, and no contact card is copied into it.
        for (const event of events) expect(await event.clone().text()).not.toContain('Caller ')
        expect(await adapter.deliveryTarget(events[3]!)).toEqual({ number: '+15550002222' })
      })

      it('keeps senders with no phone number apart', async () => {
        const userMessage = (id: string, userId: string) => ({ id, from_user_id: userId, type: 'text', timestamp: '1700000000', text: { body: id } })
        const events = await split(delivery([{ metadata, messages: [userMessage('a', 'US.1'), userMessage('b', 'US.2')] }]))

        const parsed = await Promise.all(events.map((e) => adapter.parseIncomingMessage(e)))
        expect(parsed.map((m) => m.senderIdentifier)).toEqual(['bsuid:US.1', 'bsuid:US.2'])
      })

      it('gives one delivery per status the server records, and none for the rest', async () => {
        const events = await split(delivery([{ metadata, statuses: [status('x', 'delivered'), status('x', 'deleted'), status('y', 'read')] }]))

        const updates = await Promise.all(events.map((e) => adapter.parseStatusWebhook(e)))
        expect(updates.map((u) => [u?.externalId, u?.status])).toEqual([['x', 'delivered'], ['y', 'read']])
      })

      it('writes a message the same way however it was grouped', async () => {
        const value = (messages: object[], contacts: object[]) => ({ metadata, contacts, messages })
        const [, grouped] = await split(delivery([value([message('a', '1'), message('b', '2')], [contact('1'), contact('2')])]))
        const [alone] = await split(delivery([value([message('b', '2')], [contact('2')])]))

        expect(await grouped!.text()).toBe(await alone!.text())
      })

      it('gives nothing for a notification with no message or status', async () => {
        expect(await split(delivery([{ metadata, errors: [{ code: 130429, title: 't', message: 'm' }] }]))).toEqual([])
      })
    })

    // --- validateWebhook ---

    describe('validateWebhook', () => {
      it('rejects missing X-Hub-Signature-256 header', async () => {
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: '{}',
          headers: { 'Content-Type': 'application/json' },
        })
        expect(await adapter.validateWebhook(request)).toBe(false)
      })

      it('rejects invalid signature', async () => {
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: '{}',
          headers: {
            'Content-Type': 'application/json',
            'X-Hub-Signature-256': 'sha256=deadbeefdeadbeef',
          },
        })
        expect(await adapter.validateWebhook(request)).toBe(false)
      })

      it('accepts valid HMAC-SHA256 signature', async () => {
        const body = JSON.stringify({ entry: [] })
        const encoder = new TextEncoder()
        const key = await crypto.subtle.importKey(
          'raw',
          encoder.encode(directConfig.appSecret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign'],
        )
        const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(body))
        const hexSig = Array.from(new Uint8Array(sig))
          .map(b => b.toString(16).padStart(2, '0'))
          .join('')

        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body,
          headers: {
            'Content-Type': 'application/json',
            'X-Hub-Signature-256': `sha256=${hexSig}`,
          },
        })
        expect(await adapter.validateWebhook(request)).toBe(true)
      })
    })

    // --- sendMessage ---

    describe('sendMessage', () => {
      it('sends text message via Meta Graph API', async () => {
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ messages: [{ id: 'wamid-out-001' }] }), { status: 200 }),
        )

        const result = await adapter.sendMessage({
          recipientIdentifier: '15559876543',
          body: 'Hello there',
          conversationId: 'conv-1',
        })

        expect(result.success).toBe(true)
        expect(result.externalId).toBe('wamid-out-001')
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url] = fetchMock.mock.calls[0]
        expect(url).toContain(`/${directConfig.phoneNumberId}/messages`)
      })

      // https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
      it.each([
        ['a phone number', '15559876543', 'to', '15559876543'],
        ['a user id', 'bsuid:US.13491208655302741918', 'recipient', 'US.13491208655302741918'],
        ['a parent user id', 'bsuid:US.ENT.11815799212886844830', 'recipient', 'US.ENT.11815799212886844830'],
      ])('addresses %s in the "%s" field, for text and media', async (_kind, identifier, field, address) => {
        fetchMock.mockImplementation(async () =>
          new Response(JSON.stringify({ messages: [{ id: 'wamid-out' }] }), { status: 200 }),
        )
        const params = { recipientIdentifier: identifier, body: 'Hello', conversationId: 'conv-1' }

        await adapter.sendMessage(params)
        for (const mediaType of ['image/jpeg', 'video/mp4', 'audio/ogg', 'application/pdf']) {
          await adapter.sendMediaMessage({ ...params, mediaUrl: 'https://example.com/file', mediaType })
        }

        const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>)
        expect(sent).toHaveLength(5)
        for (const payload of sent) {
          expect({ to: payload.to, recipient: payload.recipient }).toEqual({
            to: undefined, recipient: undefined, [field]: address,
          })
        }
      })

      it('returns error on API failure', async () => {
        fetchMock.mockResolvedValue(
          new Response('Bad Request', { status: 400 }),
        )

        const result = await adapter.sendMessage({
          recipientIdentifier: '15559876543',
          body: 'Test',
          conversationId: 'conv-1',
        })

        expect(result.success).toBe(false)
        expect(result.error).toBeTruthy()
      })
    })

    // --- sendMediaMessage ---

    describe('sendMediaMessage', () => {
      it('sends image message via Meta Graph API', async () => {
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ messages: [{ id: 'wamid-media-001' }] }), { status: 200 }),
        )

        const result = await adapter.sendMediaMessage({
          recipientIdentifier: '15559876543',
          body: 'Image caption',
          mediaUrl: 'https://example.com/photo.jpg',
          mediaType: 'image/jpeg',
          conversationId: 'conv-1',
        })

        expect(result.success).toBe(true)
        expect(result.externalId).toBe('wamid-media-001')
      })

      it('returns error for unsupported media type', async () => {
        const result = await adapter.sendMediaMessage({
          recipientIdentifier: '15559876543',
          body: '',
          mediaUrl: 'https://example.com/file.xyz',
          mediaType: 'application/x-unknown',
          conversationId: 'conv-1',
        })

        expect(result.success).toBe(false)
        expect(result.error).toBeTruthy()
      })
    })

    // --- getChannelStatus ---

    describe('getChannelStatus', () => {
      it('returns connected when Meta API is reachable', async () => {
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ id: directConfig.phoneNumberId }), { status: 200 }),
        )

        const status = await adapter.getChannelStatus()
        expect(status.connected).toBe(true)
        expect(status.details?.integrationMode).toBe('direct')
        expect(status.details?.provider).toBe('meta-direct')
      })

      it('returns disconnected when Meta API returns error', async () => {
        fetchMock.mockResolvedValue(
          new Response('Unauthorized', { status: 401 }),
        )

        const status = await adapter.getChannelStatus()
        expect(status.connected).toBe(false)
        expect(status.error).toBeTruthy()
      })
    })

    // --- parseStatusWebhook ---

    describe('parseStatusWebhook (Meta)', () => {
      const makeStatusPayload = (status: string, errors?: unknown[]) => ({
        entry: [{
          changes: [{
            value: {
              statuses: [{
                id: 'wamid-out-001',
                status,
                timestamp: '1700000000',
                ...(errors ? { errors } : {}),
              }],
            },
          }],
        }],
      })

      it('maps sent → sent', async () => {
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: JSON.stringify(makeStatusPayload('sent')),
          headers: { 'Content-Type': 'application/json' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result?.status).toBe('sent')
        expect(result?.externalId).toBe('wamid-out-001')
      })

      it('maps delivered → delivered', async () => {
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: JSON.stringify(makeStatusPayload('delivered')),
          headers: { 'Content-Type': 'application/json' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result?.status).toBe('delivered')
      })

      it('maps read → read', async () => {
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: JSON.stringify(makeStatusPayload('read')),
          headers: { 'Content-Type': 'application/json' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result?.status).toBe('read')
      })

      it('maps failed → failed with error reason', async () => {
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: JSON.stringify(makeStatusPayload('failed', [{ code: 131026, message: 'Message undeliverable', title: 'Error' }])),
          headers: { 'Content-Type': 'application/json' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result?.status).toBe('failed')
        expect(result?.failureReason).toBe('delivery-failed:131026')
      })

      it('returns null for unknown status', async () => {
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: JSON.stringify(makeStatusPayload('unknown_status')),
          headers: { 'Content-Type': 'application/json' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result).toBeNull()
      })
    })
  })

  // =============================================================================
  // Twilio mode via createWithTwilioClient
  // =============================================================================

  describe('twilio mode', () => {
    let adapter: WhatsAppAdapter
    let twilioClient: TwilioWhatsAppClient

    beforeEach(() => {
      twilioClient = new TwilioWhatsAppClient('AC-acct-123', 'auth-token-abc', '+15551234567')
      adapter = WhatsAppAdapter.createWithTwilioClient(twilioConfig, twilioClient)
    })

    it('leaves a delivery whole: Twilio sends one message per request', async () => {
      const request = new Request('https://example.com/webhook', { method: 'POST', body: 'MessageSid=SM1' })
      expect(await adapter.splitDelivery(request)).toEqual([request])
    })

    describe('parseIncomingMessage', () => {
      it('strips whatsapp: prefix from sender', async () => {
        const form = new URLSearchParams({
          MessageSid: 'SM-WA-001',
          AccountSid: 'AC-acct-123',
          From: 'whatsapp:+15559876543',
          To: 'whatsapp:+15551234567',
          Body: 'Hello via Twilio WhatsApp',
          NumMedia: '0',
        })
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: form.toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.channelType).toBe('whatsapp')
        expect(result.externalId).toBe('SM-WA-001')
        expect(result.senderIdentifier).toBe('+15559876543')
        expect(result.body).toBe('Hello via Twilio WhatsApp')
      })

      // https://www.twilio.com/docs/whatsapp/key-concepts: `ExternalUserId` holds the BSUID on every
      // message, and `From` holds it too when there is no phone number.
      const twilioFrom = (From: string) => new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          MessageSid: 'SM-WA-010', AccountSid: 'AC-acct-123', From, ExternalUserId: 'whatsapp:US.13491208655302741918',
          To: 'whatsapp:+15551234567', ProfileName: 'Test User', Body: 'hi', NumMedia: '0',
        }).toString(),
      })

      it('tags a sender with no phone number as a user id', async () => {
        const result = await adapter.parseIncomingMessage(twilioFrom('whatsapp:US.13491208655302741918'))

        expect(result.senderIdentifier).toBe('bsuid:US.13491208655302741918')
        expect(result.aliases).toBeUndefined()
      })

      it('keeps the phone number as the identity, with the user id beside it, and names neither in metadata', async () => {
        const result = await adapter.parseIncomingMessage(twilioFrom('whatsapp:+15559876543'))

        expect(result.senderIdentifier).toBe('+15559876543')
        expect(result.aliases).toEqual(['bsuid:US.13491208655302741918'])
        expect(result.metadata).toEqual({ twilioAccountSid: 'AC-acct-123' })
      })

      it('parses media attachments', async () => {
        const form = new URLSearchParams({
          MessageSid: 'SM-WA-002',
          AccountSid: 'AC-acct-123',
          From: 'whatsapp:+15559876543',
          To: 'whatsapp:+15551234567',
          Body: '',
          NumMedia: '1',
          MediaUrl0: 'https://example.com/photo.jpg',
          MediaContentType0: 'image/jpeg',
        })
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: form.toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.mediaUrls).toEqual(['https://example.com/photo.jpg'])
        expect(result.mediaTypes).toEqual(['image/jpeg'])
      })

      it('parses more than 3 media attachments (Twilio WhatsApp supports up to 10)', async () => {
        const form = new URLSearchParams({
          MessageSid: 'SM-WA-MEDIA-005',
          AccountSid: 'AC-acct-123',
          From: 'whatsapp:+15559876543',
          To: 'whatsapp:+15551234567',
          Body: 'Multiple images',
          NumMedia: '5',
        })
        for (let i = 0; i < 5; i++) {
          form.set(`MediaUrl${i}`, `https://example.com/image${i}.jpg`)
          form.set(`MediaContentType${i}`, 'image/jpeg')
        }
        const request = new Request('https://example.com/webhook', {
          method: 'POST',
          body: form.toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })

        const result = await adapter.parseIncomingMessage(request)
        expect(result.mediaUrls).toHaveLength(5)
        expect(result.mediaTypes).toHaveLength(5)
        expect(result.mediaUrls![4]).toBe('https://example.com/image4.jpg')
      })
    })

    describe('sendMessage', () => {
      it('sends via Twilio Messages API', async () => {
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ sid: 'SM-WA-OUT-001' }), { status: 201 }),
        )

        const result = await adapter.sendMessage({
          recipientIdentifier: '15559876543',
          body: 'Hello via Twilio',
          conversationId: 'conv-1',
        })

        expect(result.success).toBe(true)
        expect(result.externalId).toBe('SM-WA-OUT-001')
        const [url] = fetchMock.mock.calls[0]
        expect(url).toContain('/Messages.json')
      })
    })

    describe('parseStatusWebhook (Twilio)', () => {
      it('maps queued → pending', async () => {
        const form = new URLSearchParams({
          MessageSid: 'SM-WA-001',
          MessageStatus: 'queued',
        })
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: form.toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result?.status).toBe('pending')
      })

      it('maps delivered → delivered', async () => {
        const form = new URLSearchParams({
          MessageSid: 'SM-WA-002',
          MessageStatus: 'delivered',
        })
        const request = new Request('https://example.com/status', {
          method: 'POST',
          body: form.toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })
        const result = await adapter.parseStatusWebhook(request)
        expect(result?.status).toBe('delivered')
      })
    })
  })
})
