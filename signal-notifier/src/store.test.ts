import { createHmac, hkdfSync } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'vitest'
import { IdentifierStore, PENDING_TTL_MS } from './store'
import { signalContacts } from './db/schema'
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
    const hash = await store.register('+15551234567', 'phone')
    const result = await store.lookup(hash)
    expect(result?.plaintext).toBe('+15551234567')
    expect(result?.type).toBe('phone')
    const [row] = await ctx.db.select().from(signalContacts)
    expect(JSON.stringify(row)).not.toContain('5551234567')
  })

  test('identifiers are normalized before they are stored', async () => {
    expect((await store.lookup(await store.register('+1 (555) 123-4567', 'phone')))?.plaintext).toBe('+15551234567')
    expect((await store.lookup(await store.register('@Alice.01', 'username')))?.plaintext).toBe('alice.01')
  })

  test('lookup returns null for unknown hash', async () => {
    expect(await store.lookup('missing')).toBeNull()
  })

  test('remove deletes entry', async () => {
    const hash = await store.register('+15551111111', 'phone')
    await store.remove(hash)
    expect(await store.lookup(hash)).toBeNull()
  })

  test('count returns registered entry total', async () => {
    expect(await store.count()).toBe(0)
    const hash = await store.register('+15551111111', 'phone')
    await store.register('@signal.user', 'username')
    expect(await store.count()).toBe(2)
    await store.remove(hash)
    expect(await store.count()).toBe(1)
  })

  test('isRegistered returns true for existing hash', async () => {
    const hash = await store.register('+15551111111', 'phone')
    expect(await store.isRegistered(hash)).toBe(true)
    expect(await store.isRegistered('hash2')).toBe(false)
  })

  test('plaintext is encrypted at rest — wrong key cannot decrypt', async () => {
    const hash = await store.register('+15551234567', 'phone')
    expect(await new IdentifierStore(ctx.db, 'wrong-secret').lookup(hash)).toBeNull()
  })

  describe('the hash cannot be recomputed by whoever stores it (#2137)', () => {
    const NUMBER = '+15551234567'
    const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest('hex')

    test('nothing the app server holds, plus the right number, reproduces it', async () => {
      const hash = await store.register(NUMBER, 'phone')
      expect(hash).toMatch(/^[0-9a-f]{64}$/)

      const pubkey = '11'.repeat(32)
      const appSecrets = ['ab'.repeat(32), 'the-bearer-token', 'the-registration-token-secret']
      for (const secret of appSecrets) {
        const perUser = Buffer.from(hkdfSync('sha256', Buffer.from(secret), pubkey, 'signal-contact', 32)).toString('hex')
        for (const key of [secret, perUser]) {
          expect(hmac(key, NUMBER)).not.toBe(hash)
        }
      }
    })

    test('registering a guess does not confirm it: the same number never hashes the same twice', async () => {
      const hashes = await Promise.all([1, 2, 3].map(() => store.register(NUMBER, 'phone')))
      expect(new Set(hashes).size).toBe(3)
    })
  })

  test('a ciphertext moved to another row does not open there', async () => {
    const mine = await store.register('+15551234567', 'phone')
    const other = await store.register('+15550000001', 'phone')
    const [{ ciphertext }] = await ctx.db.select().from(signalContacts).where(eq(signalContacts.identifierHash, other))
    await ctx.db.update(signalContacts).set({ ciphertext }).where(eq(signalContacts.identifierHash, mine))
    expect(await store.lookup(mine)).toBeNull()
    expect(await store.match('+15550000001', [mine, other])).toBe(other)
  })

  describe('assertReadable: the at-rest secret is the one the rows were written with', () => {
    const SECRET_NAME = /SIGNAL_NOTIFIER_AT_REST_SECRET/

    test('passes on an empty store and on rows it can open', async () => {
      await store.assertReadable()
      await store.register('+15551234567', 'phone')
      await store.assertReadable()
    })

    test('refuses when it opens none of them, and names no identifier', async () => {
      await store.register('+15551234567', 'phone')
      const wrong = new IdentifierStore(ctx.db, 'wrong-secret')
      await expect(wrong.assertReadable()).rejects.toThrow(SECRET_NAME)
      await expect(wrong.assertReadable()).rejects.not.toThrow(/5551234567/)
    })

    test('passes when the previous secret opens them', async () => {
      await store.register('+15551234567', 'phone')
      await new IdentifierStore(ctx.db, 'the-new-secret', TEST_SECRET).assertReadable()
    })

    test('one damaged row does not stop the notifier', async () => {
      const damaged = await store.register('+15551234567', 'phone')
      await store.register('+15550000001', 'phone')
      await ctx.db.update(signalContacts).set({ ciphertext: 'damaged' }).where(eq(signalContacts.identifierHash, damaged))
      await store.assertReadable()
    })
  })

  describe('match', () => {
    test('finds the candidate registered under that identifier, however it is typed', async () => {
      const other = await store.register('+15550000001', 'phone')
      const phone = await store.register('+15551234567', 'phone')
      const username = await store.register('alice.01', 'username')
      const all = [other, phone, username]
      expect(await store.match(' +1 (555) 123-4567 ', all)).toBe(phone)
      expect(await store.match('@Alice.01', all)).toBe(username)
      expect(await store.match('+15559999999', all)).toBeNull()
    })

    test('looks only among the candidates', async () => {
      const inHub = await store.register('+15550000001', 'phone')
      await store.register('+15551234567', 'phone')
      expect(await store.match('+15551234567', [inHub])).toBeNull()
    })
  })

  describe('a registration nobody confirmed is not kept', () => {
    const later = () => new Date(Date.now() + PENDING_TTL_MS + 60_000)

    test('sweepPending deletes it once its window has passed, and not before', async () => {
      const hash = await store.register('+15551234567', 'phone')
      expect(await store.sweepPending()).toBe(0)
      expect(await store.isRegistered(hash)).toBe(true)
      expect(await store.sweepPending(later())).toBe(1)
      expect(await store.isRegistered(hash)).toBe(false)
    })

    test('a confirmed one stays, and confirming twice is harmless', async () => {
      const hash = await store.register('+15551234567', 'phone')
      expect(await store.confirm(hash)).toBe(true)
      expect(await store.confirm(hash)).toBe(true)
      expect(await store.sweepPending(later())).toBe(0)
      expect((await store.lookup(hash))?.plaintext).toBe('+15551234567')
    })

    test('a hash the notifier never issued cannot be confirmed', async () => {
      expect(await store.confirm('0'.repeat(64))).toBe(false)
    })
  })

  describe('at-rest secret rotation (previous/current pair)', () => {
    const OLD = 'old-at-rest-secret-aaaaaaaaaaaaaaaaaaaa'
    const NEW = 'new-at-rest-secret-bbbbbbbbbbbbbbbbbbbb'

    async function rawCiphertext(hash: string): Promise<string> {
      const [row] = await ctx.db.select().from(signalContacts).where(eq(signalContacts.identifierHash, hash))
      return row.ciphertext
    }

    test('rows written under the previous secret stay readable, and a lookup re-encrypts them', async () => {
      const old = await new IdentifierStore(ctx.db, OLD).register('+15551230001', 'phone')
      const before = await rawCiphertext(old)

      const rotated = new IdentifierStore(ctx.db, NEW, OLD)
      expect((await rotated.lookup(old))?.plaintext).toBe('+15551230001')

      expect(await rawCiphertext(old)).not.toBe(before)
      // Now under NEW alone: the previous secret can be dropped.
      expect((await new IdentifierStore(ctx.db, NEW).lookup(old))?.plaintext).toBe('+15551230001')
    })

    test('rotate() re-encrypts every row under the current secret', async () => {
      const oldStore = new IdentifierStore(ctx.db, OLD)
      const h1 = await oldStore.register('+15551230001', 'phone')
      const h2 = await oldStore.register('@alice.01', 'username')
      const h3 = await new IdentifierStore(ctx.db, NEW).register('+15551230003', 'phone')

      const rotated = new IdentifierStore(ctx.db, NEW, OLD)
      expect(await rotated.rotate()).toEqual({ rotated: 2, unreadable: 0 })

      const newOnly = new IdentifierStore(ctx.db, NEW)
      expect((await newOnly.lookup(h1))?.plaintext).toBe('+15551230001')
      expect((await newOnly.lookup(h2))?.plaintext).toBe('alice.01')
      expect((await newOnly.lookup(h3))?.plaintext).toBe('+15551230003')
      // Idempotent
      expect(await rotated.rotate()).toEqual({ rotated: 0, unreadable: 0 })
    })

    test('rotate() counts rows neither secret opens, without touching them', async () => {
      const lost = await new IdentifierStore(ctx.db, 'some-third-secret-cccccccccccccc').register('+15551230009', 'phone')
      const before = await rawCiphertext(lost)
      expect(await new IdentifierStore(ctx.db, NEW, OLD).rotate()).toEqual({ rotated: 0, unreadable: 1 })
      expect(await rawCiphertext(lost)).toBe(before)
    })

    test('without a previous secret an old row is unreadable (rotation needs the pair)', async () => {
      const old = await new IdentifierStore(ctx.db, OLD).register('+15551230001', 'phone')
      expect(await new IdentifierStore(ctx.db, NEW).lookup(old)).toBeNull()
    })
  })
})
