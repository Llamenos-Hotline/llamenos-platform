import { createHash, createHmac } from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { VonageSMSAdapter } from '@worker/messaging/sms/vonage'


describe('VonageSMSAdapter', () => {
  let adapter: VonageSMSAdapter
  let fetchMock: ReturnType<typeof vi.fn>

  const apiKey = 'vonage-api-key'
  const apiSecret = 'vonage-api-secret'
  const phoneNumber = '+15551234567'
  const signatureSecret = 'vonage-signature-secret-of-32-bytes!'

  beforeEach(() => {
    adapter = new VonageSMSAdapter(apiKey, apiSecret, phoneNumber, signatureSecret)
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('channelType', () => {
    it('is sms', () => {
      expect(adapter.channelType).toBe('sms')
    })
  })

  // --- parseIncomingMessage ---

  describe('parseIncomingMessage', () => {
    it('parses basic SMS JSON webhook fields', async () => {
      const payload = {
        msisdn: '15559876543',
        to: '15551234567',
        text: 'Hello from Vonage',
        messageId: 'VON-MSG-001',
        type: 'text',
        'message-timestamp': '2024-01-01 12:00:00',
      }
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.channelType).toBe('sms')
      expect(result.externalId).toBe('VON-MSG-001')
      expect(result.senderIdentifier).toBe('+15559876543')
      expect(result).not.toHaveProperty('senderIdentifierHash')
      expect(result.body).toBe('Hello from Vonage')
      expect(result.metadata?.to).toBe('15551234567')
      expect(result.timestamp).toBe('2024-01-01 12:00:00')
    })

    it('normalizes msisdn without + prefix to E.164', async () => {
      const payload = {
        msisdn: '447700900123',
        to: '15551234567',
        messageId: 'VON-MSG-002',
        type: 'text',
        text: 'UK message',
      }
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.senderIdentifier).toBe('+447700900123')
    })

    it('preserves + prefix if already present', async () => {
      const payload = {
        msisdn: '+15559876543',
        to: '15551234567',
        messageId: 'VON-MSG-003',
        type: 'text',
      }
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.senderIdentifier).toBe('+15559876543')
    })

    it('handles missing text gracefully', async () => {
      const payload = {
        msisdn: '15559876543',
        messageId: 'VON-MSG-004',
        type: 'text',
      }
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.body).toBeUndefined()
    })

    it('leaves hashing to the router: same same number, same senderIdentifier, no hash', async () => {
      const makeRequest = () =>
        new Request('https://example.com/webhook', {
          method: 'POST',
          body: JSON.stringify({ msisdn: '15559876543', messageId: 'VON-1', type: 'text' }),
          headers: { 'Content-Type': 'application/json' },
        })
      const r1 = await adapter.parseIncomingMessage(makeRequest())
      const r2 = await adapter.parseIncomingMessage(makeRequest())
      expect(r1.senderIdentifier).toBe(r2.senderIdentifier)
      expect(r1).not.toHaveProperty('senderIdentifierHash')
    })
  })

  // --- validateWebhook ---

  const json = (body: string, authorization?: string) => new Request('https://example.com/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authorization && { Authorization: authorization }) },
    body,
  })

  /** When the known-answer vectors below were signed: 2024-01-01T12:00:00Z. */
  const SIGNED_AT = 1704110400
  const at = (seconds: number) => vi.setSystemTime(seconds * 1000)

  /** Ages, in seconds, at both edges of the accepted span: 5 minutes, and 60 seconds of clock skew either way. */
  const WITHIN_WINDOW = [0, 300, 360, -60]
  const OUTSIDE_WINDOW = [361, -61, 86_400]

  describe('validateWebhook: SMS API `sig`', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      at(SIGNED_AT)
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    // Signatures over these params that @vonage/sms 1.26.0 `verifySignature` accepts.
    const params = {
      msisdn: '15559876543', to: '15551234567', messageId: 'VON-MSG-001', text: 'tea & biscuits = fine', type: 'text',
      keyword: 'TEA', 'message-timestamp': '2024-01-01 12:00:00', timestamp: '1704110400', nonce: 'aaaa', Zed: '1',
    }
    const SHA256 = '4698699aef2452069b72ab5467aab12cd5bfe3f9d2f73d17bc9224e36f68ad03'
    const SHA512 = '8d3716d3d1aaae0090855384c4eb7781895537cedf491d751d8ffd931cdd01254927be23d31234764331e88de4e70a83ae4d677a5a294723e7c9c182a8fa1ea1'
    const sms = () => new VonageSMSAdapter(apiKey, apiSecret, phoneNumber, 'vonage-signature-secret')
    const signed = (changes: Record<string, unknown> = {}) => json(JSON.stringify({ ...params, sig: SHA256, ...changes }))

    it.each([
      ['SHA-256 HMAC', SHA256],
      ['SHA-512 HMAC', SHA512],
      ['SHA-256 HMAC in upper case', SHA256.toUpperCase()],
    ])('accepts %s', async (_method, sig) => {
      expect(await sms().validateWebhook(signed({ sig }))).toBe(true)
    })

    it.each([
      ['one byte of the text changed', signed({ text: 'tea & biscuits = fin3' })],
      ['the receiving number changed', signed({ to: '15551234568' })],
      ['a param added', signed({ extra: '1' })],
      ['a param that is not a plain value', signed({ extra: { nested: true } })],
      ['the signature changed', signed({ sig: `5${SHA256.slice(1)}` })],
      ['an MD5-length signature', signed({ sig: 'a'.repeat(32) })],
      ['no signature', signed({ sig: undefined })],
      ['a body that is not JSON', json('msisdn=1')],
      ['a body that is not an object', json('[]')],
    ])('refuses %s', async (_fault, request) => {
      expect(await sms().validateWebhook(request)).toBe(false)
    })

    it('refuses a signed message reshaped so that a name swallows the next param', async () => {
      // `&keyword=TEA&message-timestamp=…` reads the same with the two folded into one name.
      const { keyword, 'message-timestamp': sentAt, ...rest } = params
      const folded = json(JSON.stringify({ ...rest, [`keyword=${keyword}&message-timestamp`]: sentAt, sig: SHA256 }))
      expect(await sms().validateWebhook(folded)).toBe(false)
    })

    /** `changes` applied to the vector's params and signed afresh, as Vonage's SDK signs them. */
    const resigned = (changes: Record<string, string | undefined>) => {
      const body = JSON.parse(JSON.stringify({ ...params, ...changes })) as Record<string, string>
      const canonical = Object.keys(body).sort().map((name) => `&${name}=${body[name].replace(/[&=]/g, '_')}`).join('')
      return json(JSON.stringify({ ...body, sig: createHmac('sha256', 'vonage-signature-secret').update(canonical).digest('hex') }))
    }

    it.each(WITHIN_WINDOW)('accepts a delivery signed %i seconds ago', async (age) => {
      at(SIGNED_AT + age)
      expect(await sms().validateWebhook(signed())).toBe(true)
    })

    it.each(OUTSIDE_WINDOW)('refuses a delivery signed %i seconds ago', async (age) => {
      at(SIGNED_AT + age)
      expect(await sms().validateWebhook(signed())).toBe(false)
    })

    it.each([
      ['no timestamp', { timestamp: undefined }],
      ['an empty timestamp', { timestamp: '' }],
      ['a timestamp that is not a number of seconds', { timestamp: '2024-01-01 12:00:00' }],
    ])('refuses a rightly signed delivery with %s', async (_fault, changes) => {
      expect(await sms().validateWebhook(resigned(changes))).toBe(false)
    })

    // Signing adds `timestamp`. Vonage documents `nonce` for inbound messages only, so a receipt may have none.
    it('accepts a delivery receipt that carries no nonce', async () => {
      expect(await sms().validateWebhook(resigned({ nonce: undefined, status: 'delivered' }))).toBe(true)
    })

    it('accepts a timestamp sent as a number', async () => {
      expect(await sms().validateWebhook(signed({ timestamp: SIGNED_AT }))).toBe(true)
    })

    it('keys the replay claim on what the signature covers, however the copy is encoded', async () => {
      const reversed = Object.fromEntries(Object.entries({ ...params, sig: SHA256 }).reverse())
      const copies = [
        signed({ sig: SHA256.toUpperCase() }),
        signed({ sig: SHA512 }),
        signed({ timestamp: SIGNED_AT }),
        // Vonage's canonical form reads `&` and `=` in a value as `_`.
        signed({ text: 'tea _ biscuits _ fine' }),
        json(JSON.stringify(reversed, null, 2)),
      ]
      const key = await sms().replayKey(signed())
      for (const copy of copies) {
        expect(await sms().validateWebhook(copy)).toBe(true)
        expect(await sms().replayKey(copy)).toBe(key)
      }
      expect(await sms().replayKey(resigned({ messageId: 'VON-MSG-002' }))).not.toBe(key)
    })

    it('refuses the API secret used as the signature secret', async () => {
      expect(await new VonageSMSAdapter(apiKey, apiSecret, phoneNumber, apiSecret).validateWebhook(signed())).toBe(false)
    })
  })

  describe('validateWebhook: Messages API JWT', () => {
    // A known answer from PyJWT, which Vonage's Python SDK verifies with: HS256 over these claims.
    // The token is put together here so that no whole JWT sits in the source.
    const BODY = '{"channel":"sms","message_uuid":"aaaaaaaa-bbbb-cccc-dddd-0123456789ab","to":"15551234567","from":"15559876543","message_type":"text","text":"Hello from Vonage","timestamp":"2024-01-01T12:00:00Z"}'
    const VONAGE_CLAIMS = {
      iat: 1704110400,
      jti: 'c5ba8f24-1a14-4c10-bfdf-3fbe8ce511b5',
      iss: 'Vonage',
      payload_hash: '9aea8cb2f6e8f0b81c358a306de88b25e26ea0663c2617b1f0033e443d2bff38',
      api_key: 'vonage-api-key',
      application_id: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
    }
    const PYJWT_SIGNATURE = 'xfy-OUYmFQMZaev2mOBJ-LKDEisO6p--yncmMkMIWJs'

    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const HS256 = { alg: 'HS256', typ: 'JWT' }
    const TOKEN = `${part(HS256)}.${part(VONAGE_CLAIMS)}.${PYJWT_SIGNATURE}`

    /** A token signed with the signature secret, but saying what Vonage does not. */
    const issue = (header: object, claims: object) => {
      const signed = `${part(header)}.${part(claims)}`
      return `Bearer ${signed}.${createHmac('sha256', signatureSecret).update(signed).digest('base64url')}`
    }
    const claims = {
      iat: SIGNED_AT, jti: VONAGE_CLAIMS.jti, iss: 'Vonage',
      payload_hash: createHash('sha256').update(BODY).digest('hex'),
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      at(SIGNED_AT)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it.each(WITHIN_WINDOW)('accepts a token issued %i seconds ago', async (age) => {
      at(SIGNED_AT + age)
      expect(await adapter.validateWebhook(json(BODY, `Bearer ${TOKEN}`))).toBe(true)
    })

    it.each(OUTSIDE_WINDOW)('refuses a token issued %i seconds ago', async (age) => {
      at(SIGNED_AT + age)
      expect(await adapter.validateWebhook(json(BODY, `Bearer ${TOKEN}`))).toBe(false)
    })

    it.each([
      ['no iat', { iat: undefined }],
      ['an iat that is not a number', { iat: String(SIGNED_AT) }],
      ['no jti', { jti: undefined }],
      ['an empty jti', { jti: '' }],
    ])('refuses a rightly signed token with %s', async (_fault, changes) => {
      expect(await adapter.validateWebhook(json(BODY, issue(HS256, { ...claims, ...changes })))).toBe(false)
    })

    it('keys the replay claim on the body, which the token hashes, whichever token carries it', async () => {
      const retried = json(BODY, issue(HS256, { ...claims, jti: 'another-token' }))
      expect(await adapter.validateWebhook(retried)).toBe(true)
      expect(await adapter.replayKey(retried)).toBe(BODY)
    })

    it('accepts the delivery', async () => {
      expect(await adapter.validateWebhook(json(BODY, `Bearer ${TOKEN}`))).toBe(true)
    })

    it.each([
      ['one byte of the body changed', json(BODY.replace('Hello', 'Hellp'), `Bearer ${TOKEN}`)],
      ['the token signature changed', json(BODY, `Bearer ${TOKEN.slice(0, -2)}Jt`)],
      ['a claim changed', json(BODY, `Bearer ${TOKEN.replace('.eyJpYXQ', '.eyJpYXR')}`)],
      ['no payload_hash', json(BODY, issue(HS256, { ...claims, payload_hash: undefined }))],
      ['another issuer', json(BODY, issue(HS256, { ...claims, iss: 'Someone' }))],
      ['another algorithm named', json(BODY, issue({ alg: 'none' }, claims))],
      ['an expired token', json(BODY, issue(HS256, { ...claims, exp: 1704110400 }))],
      ['a token in two parts', json(BODY, `Bearer ${TOKEN.split('.').slice(0, 2).join('.')}`)],
      ['no Authorization header', json(BODY)],
    ])('refuses %s', async (_fault, request) => {
      expect(await adapter.validateWebhook(request)).toBe(false)
    })

    it('refuses every delivery when no signature secret is configured', async () => {
      const unset = new VonageSMSAdapter(apiKey, apiSecret, phoneNumber)
      expect(await unset.validateWebhook(json(BODY, `Bearer ${TOKEN}`))).toBe(false)
      expect(await unset.getChannelStatus()).toMatchObject({ connected: false })
    })
  })

  describe('Messages API and delivery statuses', () => {
    const messages = { channel: 'sms', message_uuid: 'uuid-1', timestamp: '2024-01-01T12:00:00Z' }

    it('reads an inbound message, addressed to our number', async () => {
      const inbound = JSON.stringify({ ...messages, to: '15551234567', from: '15559876543', message_type: 'text', text: 'Hi' })
      expect(await adapter.parseIncomingMessage(json(inbound))).toMatchObject({
        externalId: 'uuid-1', senderIdentifier: '+15559876543', body: 'Hi',
      })
      expect(await adapter.parseStatusWebhook(json(inbound))).toBeNull()
      expect(await adapter.deliveryTarget(json(inbound))).toEqual({ proof: 'receiving-address', number: phoneNumber })
    })

    it.each([
      ['submitted', 'sent'], ['delivered', 'delivered'], ['read', 'read'], ['rejected', 'failed'], ['undeliverable', 'failed'],
    ])('reads a Messages status of %s, sent from our number', async (status, expected) => {
      const body = JSON.stringify({ ...messages, status, to: '15559876543', from: '15551234567' })
      expect(await adapter.parseStatusWebhook(json(body))).toMatchObject({ externalId: 'uuid-1', status: expected })
      expect(await adapter.deliveryTarget(json(body))).toEqual({ proof: 'receiving-address', number: phoneNumber })
      await expect(adapter.parseIncomingMessage(json(body))).rejects.toThrow()
    })

    it('takes no message that lacks the provider\'s id', async () => {
      const unnamed = JSON.stringify({ msisdn: '15559876543', to: '15551234567', text: 'Hi', type: 'text' })
      await expect(adapter.parseIncomingMessage(json(unnamed))).rejects.toThrow('no sender or message id')
    })

    it('reads an SMS API delivery receipt, whose `to` is the sender ID we used', async () => {
      const receipt = JSON.stringify({
        msisdn: '15559876543', to: '15551234567', messageId: 'VON-OUT-001', status: 'expired', 'err-code': '5',
        'message-timestamp': '2024-01-01 12:00:00',
      })
      expect(await adapter.parseStatusWebhook(json(receipt))).toMatchObject({
        externalId: 'VON-OUT-001', status: 'failed', failureReason: 'Vonage error 5',
      })
      expect(await adapter.deliveryTarget(json(receipt))).toEqual({ proof: 'receiving-address', number: phoneNumber })
    })
  })

  // --- sendMessage ---

  describe('sendMessage', () => {
    it('sends SMS via Vonage REST API and returns externalId', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            messages: [{ status: '0', 'message-id': 'VON-OUT-001' }],
          }),
          { status: 200 },
        ),
      )

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Hello from tests',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(true)
      expect(result.externalId).toBe('VON-OUT-001')
      expect(fetchMock).toHaveBeenCalledTimes(1)

      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('https://rest.nexmo.com/sms/json')
      expect(init?.method).toBe('POST')

      const sentBody = JSON.parse(init?.body as string)
      expect(sentBody.api_key).toBe(apiKey)
      expect(sentBody.api_secret).toBe(apiSecret)
      expect(sentBody.to).toBe('15559876543') // stripped + prefix
      expect(sentBody.text).toBe('Hello from tests')
    })

    it('returns error when Vonage message status is non-zero', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            messages: [{ status: '6', 'error-text': 'The message was invalid' }],
          }),
          { status: 200 },
        ),
      )

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe('The message was invalid')
    })

    it('returns error when API returns non-ok status', async () => {
      fetchMock.mockResolvedValue(
        new Response('Internal Server Error', { status: 500 }),
      )

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('500')
    })

    it('returns error on network failure', async () => {
      fetchMock.mockRejectedValue(new Error('Network unreachable'))

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Network unreachable')
    })
  })

  // --- sendMediaMessage ---

  describe('sendMediaMessage', () => {
    it('sends media via Vonage Messages API with Basic auth', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ message_uuid: 'MMS-UUID-001' }), { status: 202 }),
      )

      const result = await adapter.sendMediaMessage({
        recipientIdentifier: '+15559876543',
        body: 'Check this image',
        mediaUrl: 'https://example.com/photo.jpg',
        mediaType: 'image/jpeg',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(true)
      expect(result.externalId).toBe('MMS-UUID-001')

      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('https://api.nexmo.com/v1/messages')
      expect(init?.headers?.['Authorization']).toBe('Basic ' + btoa(`${apiKey}:${apiSecret}`))
    })

    it('returns error when media API returns non-ok', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({ title: 'Unprocessable Entity', detail: 'Invalid media URL' }),
          { status: 422 },
        ),
      )

      const result = await adapter.sendMediaMessage({
        recipientIdentifier: '+15559876543',
        body: '',
        mediaUrl: 'https://example.com/invalid.jpg',
        mediaType: 'image/jpeg',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe('Invalid media URL')
    })
  })

  // --- getChannelStatus ---

  describe('getChannelStatus', () => {
    it('returns connected when balance API succeeds', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({ value: 10.25, autoReload: false }),
          { status: 200 },
        ),
      )

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(true)
      expect(status.details?.provider).toBe('vonage')
      expect(status.details?.channel).toBe('sms')
      expect(status.details?.balance).toBe(10.25)
      expect(status.details?.autoReload).toBe(false)
      expect(status.details?.phoneNumber).toBe(phoneNumber)
    })

    it('passes api_key and api_secret as query params', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ value: 5.0 }), { status: 200 }),
      )

      await adapter.getChannelStatus()
      const [url] = fetchMock.mock.calls[0]
      expect(url).toContain(`api_key=${apiKey}`)
      expect(url).toContain(`api_secret=${apiSecret}`)
    })

    it('returns disconnected when API returns non-ok', async () => {
      fetchMock.mockResolvedValue(new Response('Unauthorized', { status: 401 }))

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(false)
      expect(status.error).toContain('401')
    })

    it('returns disconnected on network error', async () => {
      fetchMock.mockRejectedValue(new Error('DNS lookup failed'))

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(false)
      expect(status.error).toBe('DNS lookup failed')
    })
  })
})
