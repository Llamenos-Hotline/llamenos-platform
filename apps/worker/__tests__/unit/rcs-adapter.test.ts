import { createHmac } from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { RCSAdapter } from '@worker/messaging/rcs/adapter'
import { RBMClient } from '@worker/messaging/rcs/rbm-client'
import type { RCSConfig } from '@shared/types'


// Minimal valid-looking service account key (for JSON.parse — never used for real signing)
const FAKE_SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  project_id: 'test-project',
  private_key_id: 'key-id',
  private_key: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n', // gitleaks:allow
  client_email: 'test@test-project.iam.gserviceaccount.com',
  client_id: '123456789',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
})

const rcsConfig: RCSConfig = {
  agentId: 'test-agent',
  serviceAccountKey: FAKE_SERVICE_ACCOUNT,
  webhookSecret: 'rcs-webhook-secret',
  fallbackToSms: false,
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://example.com/webhook', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  })

const userMessage = {
  senderPhoneNumber: '+15559876543',
  messageId: 'MxTestMessage0001',
  sendTime: '2026-01-01T12:00:00Z',
  agentId: 'test-agent@rbm.goog',
}

/** A delivery as Google posts it: a Pub/Sub push whose `data` is the base64 event. */
const delivery = (event: object, headers: Record<string, string> = {}) =>
  post({ message: { data: Buffer.from(JSON.stringify(event)).toString('base64') } }, headers)

/**
 * A known answer computed outside this code base (Python's hmac module) with the
 * algorithm in Google's webhook guide: base64 HMAC-SHA512, keyed by the client
 * token, of the base64-decoded `message.data`.
 */
const VECTOR = {
  data: 'eyJzZW5kZXJQaG9uZU51bWJlciI6IisxNTU1OTg3NjU0MyIsIm1lc3NhZ2VJZCI6Ik14VGVzdE1lc3NhZ2UwMDAxIiwic2VuZFRpbWUiOiIyMDI2LTAxLTAxVDEyOjAwOjAwWiIsImFnZW50SWQiOiJ0ZXN0LWFnZW50QHJibS5nb29nIiwidGV4dCI6IkhlbGxvIHZpYSBSQ1MifQ==',
  signature: 'VxQ/7PYToQ2gb1xKZnshuqheNNISebWsNtbMR8ty31dKZeT1DH8Kx6zBMwHBEcN26U60li6Fh0WU+D18EccOTg==',
}

// Mock RBMClient to avoid real JWT/OAuth calls
vi.mock('@worker/messaging/rcs/rbm-client', () => {
  const RBMClientMock = vi.fn()
  RBMClientMock.prototype.sendMessage = vi.fn()
  RBMClientMock.prototype.checkStatus = vi.fn()
  return { RBMClient: RBMClientMock }
})

describe('RCSAdapter', () => {
  let adapter: RCSAdapter
  let rbmClientMock: {
    sendMessage: ReturnType<typeof vi.fn>
    checkStatus: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    adapter = new RCSAdapter(rcsConfig)
    // Get the mocked instance
    const MockedRBMClient = vi.mocked(RBMClient)
    rbmClientMock = MockedRBMClient.mock.instances[0] as unknown as typeof rbmClientMock
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('channelType', () => {
    it('is rcs', () => {
      expect(adapter.channelType).toBe('rcs')
    })
  })

  // --- parseIncomingMessage ---

  describe('parseIncomingMessage', () => {
    it('parses a text message', async () => {
      const result = await adapter.parseIncomingMessage(post({ ...userMessage, text: 'Hello via RCS' }))
      expect(result.channelType).toBe('rcs')
      expect(result.externalId).toBe('MxTestMessage0001')
      expect(result.senderIdentifier).toBe('+15559876543')
      expect(result).not.toHaveProperty('senderIdentifierHash')
      expect(result.body).toBe('Hello via RCS')
      expect(result.timestamp).toBe('2026-01-01T12:00:00Z')
      expect(result.metadata?.agentId).toBe('test-agent@rbm.goog')
    })

    it('parses a message with media file', async () => {
      const result = await adapter.parseIncomingMessage(post({
        ...userMessage,
        userFile: { payload: { fileUri: 'https://storage.googleapis.com/file.jpg', mimeType: 'image/jpeg' } },
      }))
      expect(result.mediaUrls).toEqual(['https://storage.googleapis.com/file.jpg'])
      expect(result.mediaTypes).toEqual(['image/jpeg'])
    })

    it('parses a suggestion response', async () => {
      const result = await adapter.parseIncomingMessage(post({
        ...userMessage,
        suggestionResponse: { text: 'Yes', postbackData: 'confirm_yes', type: 'REPLY' },
      }))
      expect(result.body).toBe('Yes')
      expect(result.metadata?.postbackData).toBe('confirm_yes')
      expect(result.metadata?.suggestionType).toBe('REPLY')
    })

    it('parses a location message', async () => {
      const result = await adapter.parseIncomingMessage(post({
        ...userMessage,
        location: { latitude: 40.7128, longitude: -74.006 },
      }))
      expect(result.metadata?.locationLat).toBe('40.7128')
      expect(result.metadata?.locationLng).toBe('-74.006')
    })

    it('throws when webhook has no message content', async () => {
      const receipt = post({ senderPhoneNumber: '+15559876543', eventType: 'DELIVERED', eventId: 'evt-1' })
      await expect(adapter.parseIncomingMessage(receipt)).rejects.toThrow('RCS webhook has no message content')
    })
  })

  // --- validateWebhook ---

  describe('validateWebhook', () => {
    const signed = (data: string, signature: string) =>
      post({ message: { data } }, { 'X-Goog-Signature': signature })

    it('accepts the known answer for Google\'s signature', async () => {
      expect(await adapter.validateWebhook(signed(VECTOR.data, VECTOR.signature))).toBe(true)
    })

    it('rejects the known answer with one byte of the data changed', async () => {
      const bytes = Buffer.from(VECTOR.data, 'base64')
      bytes[bytes.length - 3] ^= 1
      expect(await adapter.validateWebhook(signed(bytes.toString('base64'), VECTOR.signature))).toBe(false)
    })

    it('rejects the known answer with one character of the signature changed', async () => {
      expect(await adapter.validateWebhook(signed(VECTOR.data, `W${VECTOR.signature.slice(1)}`))).toBe(false)
    })

    it('rejects a signature over the base64 text instead of the decoded data', async () => {
      const overText = createHmac('sha512', 'rcs-webhook-secret').update(VECTOR.data).digest('base64')
      expect(await adapter.validateWebhook(signed(VECTOR.data, overText))).toBe(false)
    })

    it('rejects a delivery with no signature, and the client token sent as a bearer secret', async () => {
      expect(await adapter.validateWebhook(post({ message: { data: VECTOR.data } }))).toBe(false)
      expect(await adapter.validateWebhook(
        post({ message: { data: VECTOR.data } }, { Authorization: 'Bearer rcs-webhook-secret' }),
      )).toBe(false)
    })

    it.each(['not json', '{}', '{"message":{}}', '{"message":{"data":""}}'])(
      'rejects a body with no data to check: %s',
      async (body) => {
        expect(await adapter.validateWebhook(post(body, { 'X-Goog-Signature': VECTOR.signature }))).toBe(false)
      },
    )

    it.each([undefined, '', '   '])('fails closed when webhookSecret is %j', async (secret) => {
      const adapterNoSecret = new RCSAdapter({ ...rcsConfig, webhookSecret: secret as unknown as string })
      // A forger who guesses the empty secret must not get in either.
      const forged = createHmac('sha512', secret ?? '').update(Buffer.from(VECTOR.data, 'base64')).digest('base64')
      expect(await adapterNoSecret.validateWebhook(signed(VECTOR.data, forged))).toBe(false)
    })

    /** An event signed with the client token, as Google signs whatever the agent's webhook receives. */
    const signedEvent = (event: string) => {
      const data = Buffer.from(event)
      return signed(data.toString('base64'), createHmac('sha512', 'rcs-webhook-secret').update(data).digest('base64'))
    }

    it.each([
      ['the agent configured by its full id', 'test-agent@rbm.goog', 'test-agent@rbm.goog'],
      ['the agent configured without the RBM domain', 'test-agent', 'test-agent@rbm.goog'],
      ['the agent named as it is configured', 'test-agent', 'test-agent'],
    ])('accepts an event for %s', async (_case, configured, agentId) => {
      const configuredAdapter = new RCSAdapter({ ...rcsConfig, agentId: configured })
      expect(await configuredAdapter.validateWebhook(signedEvent(JSON.stringify({ ...userMessage, agentId })))).toBe(true)
    })

    it.each([
      ['another agent', JSON.stringify({ ...userMessage, agentId: 'other-agent@rbm.goog' })],
      ['an agent whose id only starts with ours', JSON.stringify({ ...userMessage, agentId: 'test-agent-2@rbm.goog' })],
      ['our name under another domain', JSON.stringify({ ...userMessage, agentId: 'test-agent@example.com' })],
      ['no agent', JSON.stringify({ ...userMessage, agentId: undefined })],
      ['a receipt for another agent', JSON.stringify({ eventType: 'READ', messageId: 'm1', agentId: 'other-agent@rbm.goog' })],
      ['data that is not JSON', 'test-agent@rbm.goog'],
      ['data that is not an object', 'null'],
    ])('refuses a rightly signed event for %s', async (_case, event) => {
      expect(await adapter.validateWebhook(signedEvent(event))).toBe(false)
    })

    it('reports the missing secret in channel status instead of probing RBM', async () => {
      const adapterNoSecret = new RCSAdapter(
        { ...rcsConfig, webhookSecret: '' },
      )
      const status = await adapterNoSecret.getChannelStatus()
      expect(status.connected).toBe(false)
      expect(status.error).toContain('webhook secret is required')
    })
  })

  // --- answerSetupRequest ---

  describe('answerSetupRequest', () => {
    it('returns the secret when the client token is the configured one', async () => {
      const answer = await adapter.answerSetupRequest(post({ clientToken: 'rcs-webhook-secret', secret: 'echo-me' }))
      expect(answer?.status).toBe(200)
      expect(await answer?.text()).toBe('echo-me')
    })

    it('refuses a wrong client token without echoing the secret', async () => {
      const answer = await adapter.answerSetupRequest(post({ clientToken: 'rcs-webhook-secreT', secret: 'echo-me' }))
      expect(answer?.status).toBe(403)
      expect(await answer?.text()).not.toContain('echo-me')
    })

    it('refuses every client token when no secret is configured', async () => {
      const adapterNoSecret = new RCSAdapter({ ...rcsConfig, webhookSecret: '' })
      const answer = await adapterNoSecret.answerSetupRequest(post({ clientToken: '', secret: 'echo-me' }))
      expect(answer?.status).toBe(403)
    })

    it('leaves a delivery for signature checking', async () => {
      expect(await adapter.answerSetupRequest(delivery(userMessage))).toBeNull()
      expect(await adapter.answerSetupRequest(post('not json'))).toBeNull()
    })
  })

  // --- splitDelivery ---

  describe('splitDelivery', () => {
    it('hands on the decoded event and nothing from the unsigned envelope', async () => {
      const events = await adapter.splitDelivery(post({
        message: { data: VECTOR.data, attributes: { senderPhoneNumber: '+15550000000' } },
        text: 'unsigned',
      }))
      expect(events).toHaveLength(1)
      expect(await events[0].json()).toEqual({ ...userMessage, text: 'Hello via RCS' })
    })

    it.each(['DELIVERED', 'READ'])('hands on a %s receipt', async (eventType) => {
      const events = await adapter.splitDelivery(delivery({ ...userMessage, eventType, eventId: 'evt-1' }))
      expect(events).toHaveLength(1)
    })

    it.each([
      ['a typing notification', { senderPhoneNumber: '+15559876543', eventType: 'IS_TYPING', eventId: 'evt-1' }],
      ['an agent event', { agentId: 'test-agent@rbm.goog', agentLaunchEvent: {} }],
      ['a receipt that names no message', { senderPhoneNumber: '+15559876543', eventType: 'READ', eventId: 'evt-1' }],
    ])('has nothing to do for %s', async (_label, event) => {
      expect(await adapter.splitDelivery(delivery(event))).toEqual([])
    })
  })

  // --- sendMessage ---

  describe('sendMessage', () => {
    it('sends text message via RBM API', async () => {
      rbmClientMock.sendMessage.mockResolvedValue({
        name: 'phones/15559876543/agentMessages/RCS-OUT-001',
      })

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Hello via RCS',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(true)
      // The id alone: the resource name holds the recipient's number.
      expect(result.externalId).toBe('RCS-OUT-001')
      expect(rbmClientMock.sendMessage).toHaveBeenCalledWith('+15559876543', { text: 'Hello via RCS' })
    })

    it('returns error when RBM API returns error', async () => {
      rbmClientMock.sendMessage.mockResolvedValue({
        error: { message: 'Phone number not RCS capable', code: 400 },
      })

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe('Phone number not RCS capable')
    })

    it('returns error on network failure', async () => {
      rbmClientMock.sendMessage.mockRejectedValue(new Error('OAuth token fetch failed'))

      const result = await adapter.sendMessage({
        recipientIdentifier: '+15559876543',
        body: 'Test',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('OAuth token fetch failed')
    })
  })

  // --- sendMediaMessage ---

  describe('sendMediaMessage', () => {
    it('sends media message with contentInfo', async () => {
      rbmClientMock.sendMessage.mockResolvedValue({
        name: 'phones/15559876543/agentMessages/RCS-MEDIA-001',
      })

      const result = await adapter.sendMediaMessage({
        recipientIdentifier: '+15559876543',
        body: 'Image caption',
        mediaUrl: 'https://example.com/photo.jpg',
        mediaType: 'image/jpeg',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(true)
      expect(result.externalId).toBe('RCS-MEDIA-001')
      expect(rbmClientMock.sendMessage).toHaveBeenCalledWith(
        '+15559876543',
        expect.objectContaining({
          contentInfo: expect.objectContaining({ fileUrl: 'https://example.com/photo.jpg' }),
        }),
      )
    })

    it('returns error when media API returns error', async () => {
      rbmClientMock.sendMessage.mockResolvedValue({
        error: { message: 'Media URL not accessible', code: 400 },
      })

      const result = await adapter.sendMediaMessage({
        recipientIdentifier: '+15559876543',
        body: '',
        mediaUrl: 'https://bad.example.com/photo.jpg',
        mediaType: 'image/jpeg',
        conversationId: 'conv-1',
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe('Media URL not accessible')
    })
  })

  // --- getChannelStatus ---

  describe('getChannelStatus', () => {
    it('returns connected when RBM agent is reachable', async () => {
      rbmClientMock.checkStatus.mockResolvedValue({
        connected: true,
        details: { agentId: 'test-agent' },
      })

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(true)
      expect(status.details?.agentId).toBe('test-agent')
    })

    it('returns disconnected on auth failure', async () => {
      rbmClientMock.checkStatus.mockResolvedValue({
        connected: false,
        error: 'Invalid service account credentials',
      })

      const status = await adapter.getChannelStatus()
      expect(status.connected).toBe(false)
      expect(status.error).toBe('Invalid service account credentials')
    })
  })

  // --- parseStatusWebhook ---

  describe('parseStatusWebhook', () => {
    const receipt = (eventType: string) =>
      post({ ...userMessage, eventType, eventId: 'EVT-001' })

    it.each([['DELIVERED', 'delivered'], ['READ', 'read']])(
      'maps %s to %s, naming the message rather than the event',
      async (eventType, status) => {
        expect(await adapter.parseStatusWebhook(receipt(eventType))).toEqual({
          externalId: 'MxTestMessage0001',
          status,
          timestamp: '2026-01-01T12:00:00Z',
        })
      },
    )

    it('returns null for any other event type', async () => {
      expect(await adapter.parseStatusWebhook(receipt('IS_TYPING'))).toBeNull()
    })

    it('returns null for a message from a user', async () => {
      expect(await adapter.parseStatusWebhook(post({ ...userMessage, text: 'hello' }))).toBeNull()
    })
  })
})
