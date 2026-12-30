/**
 * OpenAPI request validation tests for conversation routes.
 *
 * Validates E2EE message envelopes, conversation status transitions,
 * and channel type enums.
 */
import { describe, it, expect, vi } from 'vitest'
import { messageResponseSchema } from '@protocol/schemas/conversations'
import conversationsRoutes from '../../routes/conversations'
import type { AppEnv } from '../../types'
import {
  createTestApp,
  sendJSON,
  VALID_PUBKEY,
  VALID_ENVELOPE,
} from '../helpers/openapi-validation'

/** Creates a mock services object whose conversations.getByIdForHub returns a web-channel conversation */
function createWebChannelServices(): AppEnv['Variables']['services'] {
  const webConv = {
    id: 'conv-1',
    channelType: 'web',
    assignedTo: VALID_PUBKEY,
    hubId: 'hub-1',
  }
  return new Proxy({} as AppEnv['Variables']['services'], {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined
      if (prop === 'conversations') {
        return {
          getByIdForHub: vi.fn().mockResolvedValue(webConv),
          checkMessageContent: vi.fn().mockResolvedValue(undefined),
          addMessage: vi.fn().mockResolvedValue({ id: 'msg-new' }),
        }
      }
      return new Proxy({}, {
        get(_t, method) {
          if (typeof method === 'symbol') return undefined
          return vi.fn().mockResolvedValue({})
        },
      })
    },
  })
}

function createApp() {
  return createTestApp({
    prefix: '/conversations',
    routes: conversationsRoutes,
    authenticated: true,
    // Conversations are served only inside a hub (#2381).
    hubId: 'hub-1',
    services: createWebChannelServices(),
  })
}

describe('conversation message crypto formats', () => {
  it('accepts only formats 1 and 2', () => {
    const message = {
      id: 'm', conversationId: 'c', cryptoFormat: 1, encryptedContent: '', readerEnvelopes: [], headers: [], createdAt: new Date().toISOString(),
    }
    expect(messageResponseSchema.safeParse(message).success).toBe(true)
    expect(messageResponseSchema.safeParse({ ...message, cryptoFormat: 2 }).success).toBe(true)
    expect(messageResponseSchema.safeParse({ ...message, cryptoFormat: 3 }).success).toBe(false)
  })
})

describe('conversations route validation', () => {
  // -----------------------------------------------------------------------
  // POST /conversations/:id/messages (send message)
  // -----------------------------------------------------------------------
  describe('POST /conversations/:id/messages', () => {
    /** A `message` tier as a client seals it to the thread's generation (#2961 §2.7): shape only. */
    const SEALED = {
      tier: 6,
      blob: '0002' + 'ab'.repeat(32 + 12 + 512 + 16),
      headers: [{ tier: 6, hk: 2, rid: 'cd'.repeat(16), epoch: 2, head: { seq: 7, hash: 'ef'.repeat(32) }, enc: '11'.repeat(1120), ct: '22'.repeat(48) }],
    }
    const VALID_MESSAGE = { id: '6f1f3c2e-8c1d-4b9e-9a51-0e8d3c3b2a10', sealed: SEALED }

    it('refuses (400) an empty body on the web channel: the client seals it', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', {})
      expect(res.status).toBe(400)
    })

    it('rejects a blob shorter than the smallest padded bucket', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', {
        ...VALID_MESSAGE,
        sealed: { ...SEALED, blob: 'deadbeef' },
      })
      expect(res.status).toBe(400)
    })

    it('rejects a sealed tier with no header', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', {
        ...VALID_MESSAGE,
        sealed: { ...SEALED, headers: [] },
      })
      expect(res.status).toBe(400)
    })

    it('rejects a header whose enc is not an X-Wing encapsulation', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', {
        ...VALID_MESSAGE,
        sealed: { ...SEALED, headers: [{ ...SEALED.headers[0]!, enc: VALID_ENVELOPE.enc }] },
      })
      expect(res.status).toBe(400)
    })

    it('rejects an id that is not a UUID', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', { ...VALID_MESSAGE, id: 'not-a-uuid' })
      expect(res.status).toBe(400)
    })

    it('accepts valid message', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', VALID_MESSAGE)
      expect(res.status).not.toBe(400)
    })

    it('accepts message with optional plaintextForSending', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1/messages', {
        ...VALID_MESSAGE,
        plaintextForSending: 'Hello',
      })
      expect(res.status).not.toBe(400)
    })
  })

  // -----------------------------------------------------------------------
  // PATCH /conversations/:id (update conversation)
  // -----------------------------------------------------------------------
  describe('PATCH /conversations/:id', () => {
    it('rejects invalid status enum', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1', {
        status: 'invalid',
      }, 'PATCH')
      expect(res.status).toBe(400)
    })

    it('rejects invalid assignedTo pubkey', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1', {
        assignedTo: 'not-a-pubkey',
      }, 'PATCH')
      expect(res.status).toBe(400)
    })

    it('accepts valid status transition', async () => {
      const app = createApp()
      for (const status of ['waiting', 'active', 'closed']) {
        const res = await sendJSON(app, '/conversations/conv-1', { status }, 'PATCH')
        expect(res.status).not.toBe(400)
      }
    })

    it('accepts null assignedTo (unassign)', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1', {
        assignedTo: null,
      }, 'PATCH')
      expect(res.status).not.toBe(400)
    })

    it('accepts valid pubkey for assignedTo', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1', {
        assignedTo: VALID_PUBKEY,
      }, 'PATCH')
      expect(res.status).not.toBe(400)
    })

    it('accepts empty body', async () => {
      const app = createApp()
      const res = await sendJSON(app, '/conversations/conv-1', {}, 'PATCH')
      expect(res.status).not.toBe(400)
    })
  })
})
