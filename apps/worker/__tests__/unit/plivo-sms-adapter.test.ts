import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { PlivoSMSAdapter } from '@worker/messaging/sms/plivo'


describe('PlivoSMSAdapter', () => {
  let adapter: PlivoSMSAdapter
  let fetchMock: ReturnType<typeof vi.fn>

  const authId = 'plivo-auth-id'
  const authToken = 'plivo-auth-token'
  const phoneNumber = '+15551234567'

  beforeEach(() => {
    adapter = new PlivoSMSAdapter(authId, authToken, phoneNumber)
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
    it('parses basic SMS form webhook fields', async () => {
      const form = new URLSearchParams({
        MessageUUID: 'PLV-MSG-001',
        From: '+15559876543',
        To: '+15551234567',
        Text: 'Hello from Plivo',
        Type: 'sms',
      })
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: form.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.channelType).toBe('sms')
      expect(result.externalId).toBe('PLV-MSG-001')
      expect(result.senderIdentifier).toBe('+15559876543')
      expect(result).not.toHaveProperty('senderIdentifierHash')
      expect(result.body).toBe('Hello from Plivo')
      expect(result.metadata?.to).toBe('+15551234567')
      expect(result.timestamp).toBeTruthy()
    })

    it('parses MMS with media attachments', async () => {
      const form = new URLSearchParams({
        MessageUUID: 'PLV-MMS-001',
        From: '+15559876543',
        Type: 'mms',
        Media0: 'https://example.com/image.jpg',
        Media1: 'https://example.com/doc.pdf',
      })
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: form.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.externalId).toBe('PLV-MMS-001')
      expect(result.mediaUrls).toEqual([
        'https://example.com/image.jpg',
        'https://example.com/doc.pdf',
      ])
      expect(result.mediaUrls).toHaveLength(2)
    })

    it('handles missing text gracefully', async () => {
      const form = new URLSearchParams({
        MessageUUID: 'PLV-MSG-002',
        From: '+15559876543',
        Type: 'sms',
      })
      const request = new Request('https://example.com/webhook', {
        method: 'POST',
        body: form.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })

      const result = await adapter.parseIncomingMessage(request)
      expect(result.body).toBeUndefined()
      expect(result.mediaUrls).toBeUndefined()
    })

    it('leaves hashing to the router: same same number, same senderIdentifier, no hash', async () => {
      const makeRequest = () =>
        new Request('https://example.com/webhook', {
          method: 'POST',
          body: new URLSearchParams({ MessageUUID: 'PLV-1', From: '+15559876543', Type: 'sms' }).toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        })
      const r1 = await adapter.parseIncomingMessage(makeRequest())
      const r2 = await adapter.parseIncomingMessage(makeRequest())
      expect(r1.senderIdentifier).toBe(r2.senderIdentifier)
      expect(r1).not.toHaveProperty('senderIdentifierHash')
    })
  })

  // --- validateWebhook ---

  describe('validateWebhook', () => {
    // Known answers made with Plivo's Python SDK 4.64.0 (`utils/signature_v3.py`,
    // construct_post_url + get_signature_v3) for the token above and this nonce.
    const NONCE = 'nonce-12345'
    const URL_WITH_QUERY = 'https://hotline.example/api/messaging/sms/webhook?hub=hub-1&b=2'
    const SIGNATURE = 'VCVvngk92oQAsy3JRZfrQUQQS0G640cAd6V0Z3UCRVQ='
    const URL_WITHOUT_QUERY = 'https://hotline.example/api/messaging/sms/webhook'
    const SIGNATURE_WITHOUT_QUERY = 'Zu/xXz1Z06H2imGNWXZ5OzQ1PQBbMDLc+prAKUP1nYo='
    // MCC, MNC, Media0, MessageUUID: code-unit order, which a locale sort gets wrong.
    const BODY = new URLSearchParams({
      From: '15559876543', To: '15551234567', Text: 'Hello & goodbye = now', Type: 'sms',
      MessageUUID: 'uuid-1', MCC: '310', MNC: '260', Media0: 'https://media.example/a.jpg',
    }).toString()

    const delivery = (headers: Record<string, string>, url = URL_WITH_QUERY, body = BODY) => new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Plivo-Signature-V3-Nonce': NONCE, ...headers },
      body,
    })
    const signed = { 'X-Plivo-Signature-V3': SIGNATURE }

    it.each([
      ['the V3 header', signed],
      ['the Ma-V3 header', { 'X-Plivo-Signature-Ma-V3': SIGNATURE }],
      ['a list of signatures, one per token', { 'X-Plivo-Signature-V3': `b3RoZXI=,${SIGNATURE}` }],
    ])('accepts a delivery signed in %s', async (_where, headers) => {
      expect(await adapter.validateWebhook(delivery(headers))).toBe(true)
    })

    it('accepts a delivery to a URL without a query', async () => {
      const request = delivery({ 'X-Plivo-Signature-V3': SIGNATURE_WITHOUT_QUERY }, URL_WITHOUT_QUERY)
      expect(await adapter.validateWebhook(request)).toBe(true)
    })

    it('accepts the same query and params in another order', async () => {
      const reordered = new URLSearchParams([...new URLSearchParams(BODY)].reverse()).toString()
      const url = 'https://hotline.example/api/messaging/sms/webhook?b=2&hub=hub-1'
      expect(await adapter.validateWebhook(delivery(signed, url, reordered))).toBe(true)
    })

    it.each([
      ['a param byte changed', delivery(signed, URL_WITH_QUERY, BODY.replace('uuid-1', 'uuid-2'))],
      ['the hub in the query changed', delivery(signed, URL_WITH_QUERY.replace('hub-1', 'hub-2'))],
      ['the query removed', delivery(signed, URL_WITHOUT_QUERY)],
      ['the path changed', delivery(signed, URL_WITH_QUERY.replace('webhook', 'webhooj'))],
      ['the nonce changed', delivery({ ...signed, 'X-Plivo-Signature-V3-Nonce': 'nonce-12346' })],
      ['the signature changed', delivery({ 'X-Plivo-Signature-V3': `W${SIGNATURE.slice(1)}` })],
      ['no signature', delivery({})],
      ['an empty nonce', delivery({ ...signed, 'X-Plivo-Signature-V3-Nonce': '' })],
      ['only a V2 signature, which covers no params', delivery({
        'X-Plivo-Signature-V2': SIGNATURE, 'X-Plivo-Signature-V2-Nonce': NONCE,
      })],
    ])('refuses a delivery with %s', async (_fault, request) => {
      expect(await adapter.validateWebhook(request)).toBe(false)
    })

    it('keys the replay claim on what the signature covers, however the copy is encoded', async () => {
      const captured = delivery(signed)
      const copy = delivery(
        { 'X-Plivo-Signature-Ma-V3': SIGNATURE },
        'https://hotline.example/api/messaging/sms/webhook?b=2&hub=hub-1',
        new URLSearchParams([...new URLSearchParams(BODY)].reverse()).toString().replaceAll('+', '%20'),
      )
      expect(await copy.clone().text()).not.toBe(await captured.clone().text())
      expect(await adapter.validateWebhook(copy)).toBe(true)
      expect(await adapter.replayKey(copy)).toBe(await adapter.replayKey(captured))
      expect(await adapter.replayKey(delivery(signed, URL_WITH_QUERY, BODY.replace('uuid-1', 'uuid-2'))))
        .not.toBe(await adapter.replayKey(captured))
    })

    it('signs over the configured public base URL, not the host the request arrived on', async () => {
      const behindProxy = new PlivoSMSAdapter(authId, authToken, phoneNumber, 'https://hotline.example')
      const internal = URL_WITH_QUERY.replace('https://hotline.example', 'http://app:3000')
      expect(await behindProxy.validateWebhook(delivery(signed, internal))).toBe(true)
    })
  })

  // --- sendMessage ---

  describe('sendMessage', () => {
    it('sends SMS via Plivo API and returns externalId', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({ message_uuid: ['PLV-OUT-001'] }),
          { status: 202 },
        ),
      )

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test message',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(true)
      expect(result.externalId).toBe('PLV-OUT-001')
      expect(fetchMock).toHaveBeenCalledTimes(1)

      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toContain(`/Account/${authId}/Message/`)
      expect(init?.method).toBe('POST')
      expect(init?.headers?.['Authorization']).toBe('Basic ' + btoa(`${authId}:${authToken}`))

      const sentBody = JSON.parse(init?.body as string)
      expect(sentBody.src).toBe(phoneNumber)
      expect(sentBody.dst).toBe('+15559876543')
      expect(sentBody.text).toBe('Test message')
    })

    it('returns error on API failure', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ error: 'Invalid phone number' }), { status: 400 }),
      )

      const result = await adapter.sendMessage({
        recipientIdentifier: 'invalid',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe('Invalid phone number')
    })

    it('returns error on network failure', async () => {
      fetchMock.mockRejectedValue(new Error('Connection refused'))

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Connection refused')
    })
  })

  // --- sendMediaMessage ---

  describe('sendMediaMessage', () => {
    it('sends MMS via Plivo API with media_urls', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({ message_uuid: ['PLV-MMS-OUT-001'] }),
          { status: 202 },
        ),
      )

      const result = await adapter.sendMediaMessage({
        recipientIdentifier: '+15559876543',
        body: 'Image caption',
        mediaUrl: 'https://example.com/photo.jpg',
        mediaType: 'image/jpeg',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(true)
      expect(result.externalId).toBe('PLV-MMS-OUT-001')

      const [, init] = fetchMock.mock.calls[0]
      const sentBody = JSON.parse(init?.body as string)
      expect(sentBody.media_urls).toEqual(['https://example.com/photo.jpg'])
      expect(sentBody.type).toBe('mms')
    })

    it('returns error when MMS API returns non-ok', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ error: 'Media URL unreachable' }), { status: 400 }),
      )

      const result = await adapter.sendMediaMessage({
        recipientIdentifier: '+15559876543',
        body: '',
        mediaUrl: 'https://bad-url.example.com/photo.jpg',
        mediaType: 'image/jpeg',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe('Media URL unreachable')
    })
  })

  // --- getChannelStatus ---

  describe('getChannelStatus', () => {
    it('returns connected when account API succeeds', async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({ cash_credits: '50.00', account_type: 'prepaid' }),
          { status: 200 },
        ),
      )

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(true)
      expect(status.details?.provider).toBe('plivo')
      expect(status.details?.channel).toBe('sms')
      expect(status.details?.credits).toBe('50.00')
      expect(status.details?.accountType).toBe('prepaid')
      expect(status.details?.phoneNumber).toBe(phoneNumber)
    })

    it('uses Basic auth for account endpoint', async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ cash_credits: '0' }), { status: 200 }),
      )

      await adapter.getChannelStatus()
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toContain(`/Account/${authId}/`)
      expect(init?.headers?.['Authorization']).toBe('Basic ' + btoa(`${authId}:${authToken}`))
    })

    it('returns disconnected when API returns non-ok', async () => {
      fetchMock.mockResolvedValue(new Response('Unauthorized', { status: 401 }))

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(false)
      expect(status.error).toContain('401')
    })

    it('returns disconnected on network error', async () => {
      fetchMock.mockRejectedValue(new Error('Timeout'))

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(false)
      expect(status.error).toBe('Timeout')
    })
  })
})
