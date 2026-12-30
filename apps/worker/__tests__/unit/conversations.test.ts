import { describe, it, expect, vi } from 'vitest'
import { ConversationsService } from '@worker/services/conversations'
import type { GroupKeysService } from '@worker/services/group-keys'
import type { V2ThreadAssignee } from '@protocol/schemas/sealed'
import { createMockDb } from './mock-db'
import { CRYPTO_FORMAT_V1, CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'

describe('ConversationsService', () => {
  /**
   * The thread-key side is the crate's, pinned against the real one in
   * integration-bun/conversation-thread-keys.test.ts; here it is a stub whose
   * chain holds `userGroups` (the members whose app created their user group).
   */
  function setup(userGroups: string[] = ['pk1']) {
    const { db } = createMockDb(['conversations', 'messages', 'files', 'contactIdentifiers'])
    const keys = {
      mintGeneration1: vi.fn().mockResolvedValue({ thread: 'conv-1', gen: 1 }),
      threadAssignee: vi.fn(async (_hubId: string, user: string): Promise<V2ThreadAssignee> => userGroups.includes(user) ? 'ready' : 'no_user_group'),
    }
    const service = new ConversationsService(db as any, 'hmac-secret', keys as unknown as GroupKeysService)
    return { db, service, keys }
  }

  /** The assignee's `users` row, which the claim path reads: an assignee with no row is refused (#3672). */
  const ACTIVE_ACCOUNT = { status: 'active', active: true }

  function makeConv(overrides: Partial<Record<string, any>> = {}) {
    return {
      id: 'conv-1',
      hubId: 'hub-1',
      channelType: 'sms',
      contactIdentifierHash: 'hash1',
      assignedTo: null,
      status: 'waiting',
      metadata: null,
      messageCount: 0,
      lastMessageAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }
  }

  describe('create', () => {
    it('creates a thread born with its generation 1, sealed to the channel\'s responders and admins', async () => {
      const { db, service, keys } = setup()
      db.$setInsertResult([makeConv()])

      const result = await service.create({ hubId: 'hub-1', channelType: 'sms' })
      expect(result.hubId).toBe('hub-1')
      expect(result.status).toBe('waiting')
      expect(keys.mintGeneration1).toHaveBeenCalledWith(expect.anything(), 'hub-1', 'conv-1', [
        { kind: 'purpose', subject: 'perm:conversations:claim-sms' },
        { kind: 'purpose', subject: 'admin' },
      ])
    })

    it('creates a report with no thread key', async () => {
      const { db, service, keys } = setup()
      db.$setInsertResult([makeConv({ metadata: { type: 'report' } })])

      await service.create({ hubId: 'hub-1', channelType: 'web', metadata: { type: 'report' } })
      expect(keys.mintGeneration1).not.toHaveBeenCalled()
    })
  })

  describe('getById', () => {
    it('returns conversation when found', async () => {
      const { db, service } = setup()
      db.$setSelectResult([makeConv()])

      const result = await service.getById('conv-1')
      expect(result.id).toBe('conv-1')
    })

    it('throws 404 when not found', async () => {
      const { db, service } = setup()
      db.$setSelectResult([])

      await expect(service.getById('conv-1')).rejects.toThrow('Conversation not found')
    })
  })

  describe('list', () => {
    it('filters by hubId', async () => {
      const { db, service } = setup()
      db.$setSelectResults([
        [makeConv(), makeConv({ id: 'conv-2' })],
        [{ count: 2 }],
      ])

      const result = await service.list({ hubId: 'hub-1' })
      expect(result.conversations).toHaveLength(2)
      expect(result.total).toBe(2)
    })

    it('filters by status', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[], [{ count: 0 }]])

      const result = await service.list({ hubId: 'hub-1', status: 'active' })
      expect(result.conversations).toEqual([])
    })

    it('excludes reports by default', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[], [{ count: 0 }]])

      await service.list({ hubId: 'hub-1' })
    })
  })

  describe('update', () => {
    it('refuses to change a conversation\'s type: a thread never becomes a report', async () => {
      const { db, service } = setup()
      db.$setSelectResult([makeConv()])

      await expect(service.update('conv-1', { metadata: { type: 'report' } })).rejects.toMatchObject({ status: 400, code: 'conversation_type_immutable' })
    })

    it('refuses a transfer to someone whose app has not created their user group', async () => {
      const { db, service } = setup([])
      db.$setSelectResults([[makeConv()], [ACTIVE_ACCOUNT]])

      await expect(service.update('conv-1', { assignedTo: 'pk1' })).rejects.toMatchObject({ status: 409, code: 'assignee_has_no_user_group' })
    })

    it('updates conversation fields', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[makeConv()], [ACTIVE_ACCOUNT]])
      db.$setUpdateResult([makeConv({ status: 'active', assignedTo: 'pk1' })])

      const result = await service.update('conv-1', { status: 'active', assignedTo: 'pk1' })
      expect(result.status).toBe('active')
      expect(result.assignedTo).toBe('pk1')
    })
  })

  describe('delete', () => {
    it('deletes conversation', async () => {
      const { db, service } = setup()
      db.$setDeleteResult([{ id: 'conv-1' }])

      await expect(service.delete('conv-1')).resolves.toBeUndefined()
    })

    it('throws 404 when not found', async () => {
      const { db, service } = setup()
      db.$setDeleteResult([])

      await expect(service.delete('conv-1')).rejects.toThrow('Conversation not found')
    })
  })

  describe('claim', () => {
    it('assigns volunteer to waiting conversation', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[makeConv({ status: 'waiting' })], [ACTIVE_ACCOUNT]])
      db.$setUpdateResult([makeConv({ status: 'active', assignedTo: 'pk1' })])

      const result = await service.claim('conv-1', 'pk1')
      expect(result.status).toBe('active')
      expect(result.assignedTo).toBe('pk1')
    })

    it('refuses a claimant whose app has not created their user group', async () => {
      const { db, service } = setup([])
      db.$setSelectResults([[makeConv({ status: 'waiting' })], [ACTIVE_ACCOUNT]])

      await expect(service.claim('conv-1', 'pk1')).rejects.toMatchObject({ status: 409, code: 'assignee_has_no_user_group' })
    })

    it('refuses a claimant who is not a member of the hub', async () => {
      const { db, service, keys } = setup()
      keys.threadAssignee.mockResolvedValue('not_member')
      db.$setSelectResults([[makeConv({ status: 'waiting' })], [ACTIVE_ACCOUNT]])

      await expect(service.claim('conv-1', 'pk1')).rejects.toMatchObject({ status: 409, code: 'assignee_not_member' })
    })

    it('refuses a claimant with no user row: an erasure that deleted the account leaves none (#3672)', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[makeConv({ status: 'waiting' })], []])

      await expect(service.claim('conv-1', 'pk1')).rejects.toMatchObject({ status: 409, code: 'assignee_erased' })
    })

    it('refuses an erased claimant, whose user group the chain still names', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[makeConv({ status: 'waiting' })], [{ status: 'erased' }]])

      await expect(service.claim('conv-1', 'pk1')).rejects.toMatchObject({ status: 409, code: 'assignee_erased' })
    })

    it('rejects claiming non-waiting conversation', async () => {
      const { db, service } = setup()
      // The claim's own read of the thread, the claimant's account, then the 404-vs-409 re-read.
      db.$setSelectResults([[makeConv({ status: 'active' })], [{ status: 'active', active: true }], [makeConv({ status: 'active' })]])

      await expect(service.claim('conv-1', 'pk1'))
        .rejects.toThrow('Conversation is not in waiting state')
    })
  })

  describe('addMessage', () => {
    // A message write first reads its conversation's hub and holds that hub
    // against a shred (the hub's status), then locks the conversation's row.
    const heldThen = (conv: ReturnType<typeof makeConv>) => [[{ hubId: conv.hubId }], [{ status: 'active' }], [conv]]

    it('adds a format-1 message to a report', async () => {
      const { db, service } = setup()
      db.$setSelectResults(heldThen(makeConv({ metadata: { type: 'report' } })))
      db.$setInsertResult([{ id: 'msg-1', conversationId: 'conv-1' }])
      db.$setUpdateResult([makeConv({ messageCount: 1 })])

      const result = await service.addMessage({
        conversationId: 'conv-1',
        direction: 'inbound',
        authorPubkey: 'pk1',
        content: { format: CRYPTO_FORMAT_V1, encryptedContent: 'enc', readerEnvelopes: [] },
      })

      expect(result.conversationId).toBe('conv-1')
    })

    it('refuses a message to a shredded hub, before it locks the conversation', async () => {
      const { db, service } = setup()
      db.$setSelectResults([[{ hubId: 'hub-1' }], [{ status: 'shredded' }], [makeConv()]])
      await expect(service.addMessage({
        conversationId: 'conv-1', direction: 'inbound', authorPubkey: 'pk1',
        content: { format: CRYPTO_FORMAT_V2, plaintext: 'after the shred' },
      })).rejects.toMatchObject({ status: 409, code: 'hub_shredded' })
      expect(db.insert).not.toHaveBeenCalled()
    })

    it('refuses format 1 on a thread and format 2 on a report: one writer per type', async () => {
      const thread = setup()
      thread.db.$setSelectResults(heldThen(makeConv()))
      await expect(thread.service.addMessage({
        conversationId: 'conv-1', direction: 'inbound', authorPubkey: 'pk1',
        content: { format: CRYPTO_FORMAT_V1, encryptedContent: 'enc', readerEnvelopes: [] },
      })).rejects.toMatchObject({ status: 400, code: 'format_mismatch' })

      const report = setup()
      report.db.$setSelectResults(heldThen(makeConv({ metadata: { type: 'report' } })))
      await expect(report.service.addMessage({
        conversationId: 'conv-1', direction: 'inbound', authorPubkey: 'pk1',
        content: { format: CRYPTO_FORMAT_V2, plaintext: 'a report is not a thread' },
      })).rejects.toMatchObject({ status: 400, code: 'format_mismatch' })
    })
  })

  describe('listMessages', () => {
    it('returns paginated messages', async () => {
      const { db, service } = setup()
      db.$setSelectResults([
        [{ id: 'msg-1' }, { id: 'msg-2' }],
        [{ count: 2 }],
      ])

      const result = await service.listMessages('conv-1')
      expect(result.messages).toHaveLength(2)
      expect(result.total).toBe(2)
    })
  })

  describe('updateMessageStatus', () => {
    it('updates to delivered', async () => {
      const { db, service } = setup()
      // Atomic conditional UPDATE (#1144): the service no longer SELECTs
      // first to decide whether to write — it issues the guarded UPDATE
      // directly and reads success off `.returning()`. The mock's update
      // result stands in for "the guard passed and the row changed".
      db.$setUpdateResult([{ id: 'msg-1', conversationId: 'conv-1', status: 'delivered', externalId: 'ext-1' }])
      // The conversation's hub: whose the receipt is (#3954).
      db.$setSelectResult([{ hubId: 'hub-a' }])

      const result = await service.updateMessageStatus({ externalId: 'ext-1', status: 'delivered', timestamp: Date.now().toString() })
      expect(result).toEqual({ conversationId: 'conv-1', messageId: 'msg-1', status: 'delivered', hubId: 'hub-a' })
    })

    it('skips downgrade except for failed', async () => {
      const { db, service } = setup()
      // The guarded UPDATE's WHERE excludes this row (status is already
      // past the new status's rank), so `.returning()` affects zero rows
      // and the service falls back to a SELECT to report the current
      // (unchanged) status.
      db.$setUpdateResult([])
      db.$setSelectResults([[{ messageId: 'msg-1', conversationId: 'conv-1', status: 'read' }], [{ hubId: 'hub-a' }]])

      const result = await service.updateMessageStatus({ externalId: 'ext-1', status: 'delivered', timestamp: Date.now().toString() })
      expect(result).toEqual({ conversationId: 'conv-1', messageId: 'msg-1', status: 'read', hubId: 'hub-a' })
    })

    it('returns found:false for missing message', async () => {
      const { db, service } = setup()
      db.$setSelectResult([])

      const result = await service.updateMessageStatus({ externalId: 'missing', status: 'delivered', timestamp: Date.now().toString() })
      expect(result).toEqual({ found: false })
    })
  })

  describe('getStats', () => {
    it('returns conversation stats', async () => {
      const { db, service } = setup()
      db.$setSelectResults([
        [{ status: 'waiting', count: 2 }, { status: 'active', count: 1 }],
        [{ count: 1 }],
        [{ count: 3 }],
      ])

      const result = await service.getStats('hub-1')
      expect(result.waiting).toBe(2)
      expect(result.active).toBe(1)
      expect(result.total).toBe(3)
    })
  })

  describe('getVolunteerLoad', () => {
    it('returns load for volunteer', async () => {
      const { db, service } = setup()
      db.$setSelectResult([{ id: 'conv-1' }, { id: 'conv-2' }])

      const result = await service.getVolunteerLoad('pk1', 'hub-1')
      expect(result.load).toBe(2)
      expect(result.conversationIds).toHaveLength(2)
    })
  })

  describe('getAllVolunteerLoads', () => {
    it('returns loads for all volunteers', async () => {
      const { db, service } = setup()
      db.$setSelectResult([
        { assignedTo: 'pk1', count: 3 },
        { assignedTo: 'pk2', count: 1 },
      ])

      const result = await service.getAllVolunteerLoads('hub-1')
      expect(result['pk1']).toBe(3)
      expect(result['pk2']).toBe(1)
    })
  })

  describe('autoCloseInactive', () => {
    it('closes inactive conversations', async () => {
      const { db, service } = setup()
      db.$setUpdateResult([{ id: 'conv-1', assignedTo: 'pk1' }])

      const result = await service.autoCloseInactive(3600000)
      expect(result).toContain('pk1')
    })
  })

  describe('cleanupStaleFiles', () => {
    it('deletes stale uploading files', async () => {
      const { db, service } = setup()
      db.$setDeleteResult([{ id: 'file-1' }, { id: 'file-2' }])

      const result = await service.cleanupStaleFiles(3600000)
      expect(result).toBe(2)
    })
  })
})
