import { describe, it, expect } from 'vitest'
import { SignalContactsService } from '@worker/services/signal-contacts'
import { createMockDb } from './mock-db'

const TEST_PUBKEY = '0'.repeat(64)

describe('SignalContactsService', () => {
  function setup() {
    const { db } = createMockDb(['userSignalContacts'])
    const service = new SignalContactsService(db as any)
    return { db, service }
  }

  describe('upsert', () => {
    it('inserts new contact and returns row', async () => {
      const { db, service } = setup()
      const row = {
        userPubkey: TEST_PUBKEY,
        identifierHash: 'hash123',
        identifierCiphertext: 'cipher123',
        identifierEnvelope: [{ recipientPubkey: TEST_PUBKEY, encryptedKey: 'key123' }],
        identifierType: 'phone' as const,
        verifiedAt: expect.any(Date),
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
      }
      db.$setInsertResult([row])

      const result = await service.upsert({
        userPubkey: TEST_PUBKEY,
        identifierHash: 'hash123',
        identifierCiphertext: 'cipher123',
        identifierEnvelope: [{ recipientPubkey: TEST_PUBKEY, encryptedKey: 'key123' }],
        identifierType: 'phone',
      })

      expect(result.userPubkey).toBe(TEST_PUBKEY)
    })

    it('throws if upsert returns no row', async () => {
      const { db, service } = setup()
      db.$setInsertResult([])

      await expect(service.upsert({
        userPubkey: TEST_PUBKEY,
        identifierHash: 'hash123',
        identifierCiphertext: 'cipher123',
        identifierEnvelope: [],
        identifierType: 'phone',
      })).rejects.toThrow('Failed to upsert signal contact')
    })
  })

  describe('findByUser', () => {
    it('returns contact when found', async () => {
      const { db, service } = setup()
      const row = { userPubkey: TEST_PUBKEY, identifierHash: 'hash123' }
      db.$setSelectResult([row])

      const result = await service.findByUser(TEST_PUBKEY)
      expect(result).toEqual(row)
    })

    it('treats a contact without a sidecar-issued hash as not registered', async () => {
      const { db, service } = setup()
      db.$setSelectResult([{ userPubkey: TEST_PUBKEY, identifierHash: null }])

      expect(await service.findByUser(TEST_PUBKEY)).toBeNull()
    })

    it('returns null when not found', async () => {
      const { db, service } = setup()
      db.$setSelectResult([])

      const result = await service.findByUser(TEST_PUBKEY)
      expect(result).toBeNull()
    })
  })

  describe('deleteByUser', () => {
    it('deletes without error', async () => {
      const { service } = setup()
      await expect(service.deleteByUser(TEST_PUBKEY)).resolves.toBeUndefined()
    })
  })
})
