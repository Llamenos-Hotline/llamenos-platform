import { describe, it, expect, beforeEach } from 'vitest'
import { SignalAdapter } from '../../messaging/signal/adapter'
import type { SignalWebhookPayload } from '../../messaging/signal/types'

describe('SignalAdapter', () => {
  let adapter: SignalAdapter

  beforeEach(() => {
    adapter = new SignalAdapter(
      {
        bridgeUrl: 'http://localhost:8080',
        bridgeApiKey: 'test-api-key',
        webhookSecret: 'test-webhook-secret',
        registeredNumber: '+15551234567',
      },
    )
  })

  describe('parseStatusWebhook', () => {
    it('parses delivery receipts', async () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          sourceUuid: 'uuid-abc-123',
          timestamp: 1700000000000,
          receiptMessage: {
            when: 1700000000000,
            isDelivery: true,
            isRead: false,
            isViewed: false,
            timestamps: [1699999990000],
          },
        },
      }

      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseStatusWebhook(request)
      expect(result).toHaveLength(1)
      expect(result[0].externalId).toBe('1699999990000')
      expect(result[0].status).toBe('delivered')
      expect(result[0].timestamp).toBeTruthy()
    })

    it('parses read receipts with multiple timestamps', async () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          receiptMessage: {
            when: 1700000000000,
            isDelivery: false,
            isRead: true,
            isViewed: false,
            timestamps: [1699999990000, 1699999995000],
          },
        },
      }

      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseStatusWebhook(request)
      expect(result).toHaveLength(2)
      expect(result[0].status).toBe('read')
      expect(result[0].externalId).toBe('1699999990000')
      expect(result[1].externalId).toBe('1699999995000')
    })

    it('returns empty array for unknown receipt types', async () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          receiptMessage: {
            when: 1700000000000,
            isDelivery: false,
            isRead: false,
            isViewed: false,
            timestamps: [1699999990000],
          },
        },
      }

      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseStatusWebhook(request)
      expect(result).toHaveLength(0)
    })

    it('returns empty array for non-receipt webhooks', async () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          dataMessage: {
            message: 'Hello',
            timestamp: 1700000000000,
          },
        },
      }

      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseStatusWebhook(request)
      expect(result).toHaveLength(0)
    })

    it('returns empty array for empty timestamps', async () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          receiptMessage: {
            when: 1700000000000,
            isDelivery: true,
            isRead: false,
            isViewed: false,
            timestamps: [],
          },
        },
      }

      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      })

      const result = await adapter.parseStatusWebhook(request)
      expect(result).toHaveLength(0)
    })
  })

  describe('parseReaction', () => {
    it('parses emoji reactions', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          sourceUuid: 'uuid-abc-123',
          timestamp: 1700000000000,
          dataMessage: {
            timestamp: 1700000000000,
            reaction: {
              emoji: '\u{1F44D}',
              targetAuthor: '+15551234567',
              targetSentTimestamp: 1699999990000,
              isRemove: false,
            },
          },
        },
      }

      const result = adapter.parseReaction(payload)
      expect(result).not.toBeNull()
      expect(result!.emoji).toBe('\u{1F44D}')
      expect(result!.targetAuthor).toBe('+15551234567')
      expect(result!.targetTimestamp).toBe(1699999990000)
      expect(result!.isRemove).toBe(false)
    })

    it('returns null for non-reaction messages', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          dataMessage: {
            message: 'Hello',
            timestamp: 1700000000000,
          },
        },
      }

      const result = adapter.parseReaction(payload)
      expect(result).toBeNull()
    })

    it('returns null for receipt messages', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          receiptMessage: {
            when: 1700000000000,
            isDelivery: true,
            isRead: false,
            isViewed: false,
            timestamps: [1699999990000],
          },
        },
      }

      const result = adapter.parseReaction(payload)
      expect(result).toBeNull()
    })

    it('detects reaction removal', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          dataMessage: {
            timestamp: 1700000000000,
            reaction: {
              emoji: '\u{1F44D}',
              targetAuthor: '+15551234567',
              targetSentTimestamp: 1699999990000,
              isRemove: true,
            },
          },
        },
      }

      const result = adapter.parseReaction(payload)
      expect(result).not.toBeNull()
      expect(result!.isRemove).toBe(true)
    })
  })

  describe('parseTypingIndicator', () => {
    it('parses typing started', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          sourceUuid: 'uuid-abc-123',
          timestamp: 1700000000000,
          typingMessage: {
            action: 'STARTED',
            timestamp: 1700000000000,
          },
        },
      }

      const result = adapter.parseTypingIndicator(payload)
      expect(result).not.toBeNull()
      expect(result!.sender).toBe('uuid-abc-123')
      expect(result!.isTyping).toBe(true)
    })

    it('parses typing stopped', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          sourceUuid: 'uuid-abc-123',
          timestamp: 1700000000000,
          typingMessage: {
            action: 'STOPPED',
            timestamp: 1700000000000,
          },
        },
      }

      const result = adapter.parseTypingIndicator(payload)
      expect(result).not.toBeNull()
      expect(result!.isTyping).toBe(false)
    })

    it('falls back to phone number when no UUID', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          typingMessage: {
            action: 'STARTED',
            timestamp: 1700000000000,
          },
        },
      }

      const result = adapter.parseTypingIndicator(payload)
      expect(result).not.toBeNull()
      expect(result!.sender).toBe('+15559876543')
    })

    it('returns null for non-typing messages', () => {
      const payload: SignalWebhookPayload = {
        envelope: {
          source: '+15559876543',
          timestamp: 1700000000000,
          dataMessage: {
            message: 'Hello',
            timestamp: 1700000000000,
          },
        },
      }

      const result = adapter.parseTypingIndicator(payload)
      expect(result).toBeNull()
    })
  })

  // The request signal-cli-rest-api makes: its `RECEIVE_WEBHOOK_URL` is
  // `http://<user>:<secret>@host/...`, which Go's HTTP client sends as Basic auth.
  const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`
  const delivery = (authorization: string | undefined, body = '{}') => new Request('http://localhost/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authorization !== undefined && { Authorization: authorization }) },
    body,
  })

  describe('validateWebhook', () => {
    it.each(['signal:test-webhook-secret', 'any-user:test-webhook-secret', ':test-webhook-secret'])(
      'accepts the secret as the password of %s', async (credentials) => {
        expect(await adapter.validateWebhook(delivery(basic(credentials)))).toBe(true)
      })

    it.each([
      ['no Authorization header', undefined],
      ['a password one byte off', basic('signal:test-webhook-secreu')],
      ['the secret as the user name', basic('test-webhook-secret:')],
      ['credentials with no password', basic('test-webhook-secret')],
      ['the secret as a bearer token', 'Bearer test-webhook-secret'],
      ['unencoded credentials', 'Basic signal:test-webhook-secret'],
    ])('refuses %s', async (_fault, authorization) => {
      expect(await adapter.validateWebhook(delivery(authorization))).toBe(false)
    })
  })

  describe('splitDelivery', () => {
    // What the bridge posts: one line of signal-cli's JSON-RPC stream (signal-cli
    // JsonReceiveMessageHandler + JsonMessageEnvelope).
    const params: SignalWebhookPayload = {
      account: '+15551234567',
      envelope: {
        source: '+15559876543',
        sourceNumber: '+15559876543',
        sourceUuid: 'uuid-abc-123',
        sourceName: 'C',
        sourceDevice: 1,
        timestamp: 1700000000000,
        dataMessage: { timestamp: 1700000000000, message: 'Hello' },
      },
    }
    const notification = (value: unknown) => delivery(basic('signal:test-webhook-secret'), `${JSON.stringify(value)}\n`)

    it('reads the message out of the receive notification', async () => {
      const events = await adapter.splitDelivery(notification({ jsonrpc: '2.0', method: 'receive', params }))
      expect(events).toHaveLength(1)
      expect(await adapter.parseIncomingMessage(events[0].clone())).toMatchObject({
        externalId: '1700000000000', senderIdentifier: 'uuid-abc-123', aliases: ['+15559876543'], body: 'Hello',
      })
      expect(await adapter.deliveryTarget(events[0])).toEqual({ proof: 'receiving-address', number: '+15551234567' })
    })

    it('takes no phone number from a sender who hides it', async () => {
      const hidden = { ...params, envelope: { ...params.envelope, source: 'uuid-abc-123', sourceNumber: null } }
      const [event] = await adapter.splitDelivery(notification({ jsonrpc: '2.0', method: 'receive', params: hidden }))
      const message = await adapter.parseIncomingMessage(event)
      expect(message.aliases).toBeUndefined()
      expect(message.metadata?.source).toBeUndefined()
    })

    it('has nothing to deal with in a notification that carries no envelope', async () => {
      const error = { jsonrpc: '2.0', method: 'receive', params: { account: '+15551234567' } }
      expect(await adapter.splitDelivery(notification(error))).toEqual([])
    })

    it.each([
      ['a bare envelope', params],
      ['another JSON-RPC method', { jsonrpc: '2.0', method: 'send', params }],
    ])('refuses %s', async (_name, body) => {
      await expect(adapter.splitDelivery(notification(body))).rejects.toThrow('Not a signal-cli receive notification')
    })
  })
})
