import { describe, it, expect } from 'vitest'
import { SignalContactsService } from '@worker/services/signal-contacts'
import { createMockDb } from './mock-db'

const TEST_PUBKEY = '0'.repeat(64)

// Its writes are transactions, tested against PostgreSQL in
// integration-bun/signal-contact-lifecycle.test.ts.
describe('SignalContactsService', () => {
  function setup() {
    const { db } = createMockDb(['userSignalContacts'])
    const service = new SignalContactsService(db as any)
    return { db, service }
  }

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
})
