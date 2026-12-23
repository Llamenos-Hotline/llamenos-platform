/**
 * The crisis contract on POST /conversations/:id/messages, under thread keys
 * (#2961, wire §2.7).
 *
 * A reply's stored copy is sealed to the thread's readers — its fresh key
 * generation, or its reader groups — never to a list the route assembles. A
 * thread is born with readers (its server-minted generation 1), so the old
 * "no reader anywhere" case cannot arise; what can is a hub whose chain cannot
 * seal it (shredded, or a reader group gone). The contract:
 *
 * - the carrier copy of an external-channel reply is sealed by the server to
 *   the thread's readers, and no plaintext is stored;
 * - whether the copy can be stored is checked BEFORE the carrier sees the
 *   reply: a reply the hub could not keep readably is refused whole, visibly,
 *   rather than sent and then lost from the thread — the volunteer sees the
 *   failure and the contact receives nothing they cannot see answered.
 *
 * That the readers open what the server sealed is pinned against the real
 * crate in integration-bun/conversation-thread-keys.test.ts.
 */
import { describe, it, expect, vi } from 'vitest'
import conversationsRoutes from '../../routes/conversations'
import { createTestApp, sendJSON, VALID_PUBKEY } from '../helpers/openapi-validation'
import { V2RejectedError } from '../../services/group-keys'

function createSmsServices(checkMessageContent: ReturnType<typeof vi.fn>) {
  // The stored row, as the service returns it (the route serializes it, #2118).
  const addMessage = vi.fn().mockImplementation(async (input: { id?: string; conversationId: string; direction: string; status?: string }) => ({
    id: input.id ?? 'msg-out-1',
    conversationId: input.conversationId,
    direction: input.direction,
    authorPubkey: null,
    externalId: null,
    cryptoFormat: 2,
    encryptedContent: 'aa'.repeat(542),
    readerEnvelopes: [],
    headers: [],
    hasAttachments: false,
    attachmentIds: [],
    status: input.status ?? 'sent',
    deliveredAt: null,
    readAt: null,
    failureReason: null,
    retryCount: 0,
    createdAt: new Date('2026-11-01T12:00:00.000Z'),
  }))
  // The contact-identifier lookup fails the way an unconfigured channel makes
  // it fail. The route stores the reply as `failed` with the reason — `sent`
  // means a provider accepted the message (#2551), and none did here.
  const getContactIdentifier = vi.fn().mockRejectedValue(new Error('sms adapter not configured'))
  const services = {
    conversations: {
      getByIdForHub: vi.fn().mockResolvedValue({
        id: 'conv-sms',
        channelType: 'sms',
        assignedTo: VALID_PUBKEY,
        hubId: 'hub-1',
      }),
      checkMessageContent,
      addMessage,
      getContactIdentifier,
    },
    audit: { log: vi.fn().mockResolvedValue(undefined) },
  }
  return { services: services as never, addMessage, getContactIdentifier }
}

function app(services: never) {
  return createTestApp({
    prefix: '/conversations',
    routes: conversationsRoutes,
    authenticated: true,
    // Conversations are served only inside a hub (#2381).
    hubId: 'hub-1',
    services,
  })
}

describe('POST /conversations/:id/messages — the carrier copy is sealed to the thread', () => {
  it('seals the carrier copy to the thread\'s readers and stores no plaintext; the reply still goes', async () => {
    const checkMessageContent = vi.fn().mockResolvedValue(undefined)
    const { services, addMessage, getContactIdentifier } = createSmsServices(checkMessageContent)

    const res = await sendJSON(app(services), '/conversations/conv-sms/messages', {
      plaintextForSending: 'We hear you. Help is on the way.',
    })

    expect(res.status).toBe(201)
    // Checked before the carrier: the same content addMessage then stores.
    expect(checkMessageContent).toHaveBeenCalledTimes(1)
    const [, checkedId, checked] = checkMessageContent.mock.calls[0]!
    expect(checked).toEqual({ format: 2, plaintext: 'We hear you. Help is on the way.' })
    // The reply was dispatched: the route resolved the contact for the channel send.
    expect(getContactIdentifier).toHaveBeenCalledWith('conv-sms')
    // ...and stored as the server-sealed format-2 content, under the id it checked.
    const stored = addMessage.mock.calls[0]![0] as { id: string; content: unknown; status: string; failureReason: string }
    expect(stored.id).toBe(checkedId)
    expect(stored.content).toEqual({ format: 2, plaintext: 'We hear you. Help is on the way.' })
    // No provider accepted this reply, so it is not `sent` (#2551).
    expect(stored.status).toBe('failed')
    expect(stored.failureReason).toContain('not configured')
  })

  it('refuses a reply the hub could not keep readably before the carrier sees it, and stores nothing', async () => {
    const checkMessageContent = vi.fn().mockRejectedValue(new V2RejectedError('unknown_group', 'The chain declares no group for the assignee'))
    const { services, addMessage, getContactIdentifier } = createSmsServices(checkMessageContent)

    const res = await sendJSON(app(services), '/conversations/conv-sms/messages', {
      plaintextForSending: 'We hear you.',
    })

    expect(res.status).toBe(400)
    expect(getContactIdentifier).not.toHaveBeenCalled()
    expect(addMessage).not.toHaveBeenCalled()
  })
})
