import { eq } from 'drizzle-orm'
import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'vitest'
import { IdentifierStore } from './store'
import { signalIdentifiers } from './db/schema'
import { createTestDb } from './test-helpers'

const TEST_SECRET = 'test-encryption-secret-for-signal-notifier-store'

describe('IdentifierStore (PostgreSQL)', () => {
  let ctx: Awaited<ReturnType<typeof createTestDb>>
  let store: IdentifierStore

  beforeAll(async () => {
    ctx = await createTestDb('store')
    store = new IdentifierStore(ctx.db, TEST_SECRET)
  })

  beforeEach(async () => {
    await ctx.truncateAll()
  })

  afterAll(async () => {
    await ctx.cleanup()
  })

  test('register + lookup roundtrips with encryption', async () => {
    await store.register('hash1', '+15551234567', 'phone')
    const result = await store.lookup('hash1')
    expect(result?.plaintext).toBe('+15551234567')
    expect(result?.type).toBe('phone')
  })

  test('lookup returns null for unknown hash', async () => {
    expect(await store.lookup('missing')).toBeNull()
  })

  test('register replaces existing entry', async () => {
    await store.register('hash1', '+15551111111', 'phone')
    await store.register('hash1', '+15552222222', 'phone')
    expect((await store.lookup('hash1'))?.plaintext).toBe('+15552222222')
  })

  test('remove deletes entry', async () => {
    await store.register('hash1', '+15551111111', 'phone')
    await store.remove('hash1')
    expect(await store.lookup('hash1')).toBeNull()
  })

  test('count returns registered entry total', async () => {
    expect(await store.count()).toBe(0)
    await store.register('hash1', '+15551111111', 'phone')
    await store.register('hash2', '@signal.user', 'username')
    expect(await store.count()).toBe(2)
    await store.remove('hash1')
    expect(await store.count()).toBe(1)
  })

  test('isRegistered returns true for existing hash', async () => {
    await store.register('hash1', '+15551111111', 'phone')
    expect(await store.isRegistered('hash1')).toBe(true)
    expect(await store.isRegistered('hash2')).toBe(false)
  })

  test('plaintext is encrypted at rest — wrong key cannot decrypt', async () => {
    await store.register('hash1', '+15551234567', 'phone')
    const wrongStore = new IdentifierStore(ctx.db, 'wrong-secret')
    const result = await wrongStore.lookup('hash1')
    expect(result).toBeNull()
  })

  describe('at-rest secret rotation (previous/current pair)', () => {
    const OLD = 'old-at-rest-secret-aaaaaaaaaaaaaaaaaaaa'
    const NEW = 'new-at-rest-secret-bbbbbbbbbbbbbbbbbbbb'

    async function rawCiphertext(hash: string): Promise<string> {
      const [row] = await ctx.db.select().from(signalIdentifiers).where(eq(signalIdentifiers.hash, hash))
      return row.ciphertext
    }

    test('rows written under the previous secret stay readable, and a lookup re-encrypts them', async () => {
      await new IdentifierStore(ctx.db, OLD).register('h-old', '+15551230001', 'phone')
      const before = await rawCiphertext('h-old')

      const rotated = new IdentifierStore(ctx.db, NEW, OLD)
      expect((await rotated.lookup('h-old'))?.plaintext).toBe('+15551230001')

      expect(await rawCiphertext('h-old')).not.toBe(before)
      // Now under NEW alone: the previous secret can be dropped.
      expect((await new IdentifierStore(ctx.db, NEW).lookup('h-old'))?.plaintext).toBe('+15551230001')
    })

    test('rotate() re-encrypts every row under the current secret', async () => {
      const oldStore = new IdentifierStore(ctx.db, OLD)
      await oldStore.register('h1', '+15551230001', 'phone')
      await oldStore.register('h2', '@alice.01', 'username')
      await new IdentifierStore(ctx.db, NEW).register('h3', '+15551230003', 'phone')

      const rotated = new IdentifierStore(ctx.db, NEW, OLD)
      expect(await rotated.rotate()).toEqual({ rotated: 2, unreadable: 0 })

      const newOnly = new IdentifierStore(ctx.db, NEW)
      expect((await newOnly.lookup('h1'))?.plaintext).toBe('+15551230001')
      expect((await newOnly.lookup('h2'))?.plaintext).toBe('@alice.01')
      expect((await newOnly.lookup('h3'))?.plaintext).toBe('+15551230003')
      // Idempotent
      expect(await rotated.rotate()).toEqual({ rotated: 0, unreadable: 0 })
    })

    test('rotate() counts rows neither secret opens, without touching them', async () => {
      await new IdentifierStore(ctx.db, 'some-third-secret-cccccccccccccc').register('h-lost', '+15551230009', 'phone')
      const before = await rawCiphertext('h-lost')
      expect(await new IdentifierStore(ctx.db, NEW, OLD).rotate()).toEqual({ rotated: 0, unreadable: 1 })
      expect(await rawCiphertext('h-lost')).toBe(before)
    })

    test('without a previous secret an old row is unreadable (rotation needs the pair)', async () => {
      await new IdentifierStore(ctx.db, OLD).register('h-old', '+15551230001', 'phone')
      expect(await new IdentifierStore(ctx.db, NEW).lookup('h-old')).toBeNull()
    })
  })
})
