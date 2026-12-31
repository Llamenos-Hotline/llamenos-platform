/**
 * The app's Signal contact rows and the notifier's registrations agree, whatever step fails
 * (#2137) — real PostgreSQL, Bun-native driver, and the notifier's own routes and store.
 *
 * MUST run under `bun test`, NOT vitest (see erasure-residue.test.ts).
 *
 * Two things may never last: a registration the notifier keeps that no app row names, because
 * nothing could then delete the number; and an app row whose registration is gone. Each case
 * breaks one step, then lets the retry pass run with everything working again, and compares
 * the two sides.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { signalContactUnregistrations, userSignalContacts, users } from '../../db/schema'
import { AuditService } from '../../services/audit'
import { ErasureService } from '../../services/erasure'
import { IdentityService } from '../../services/identity'
import { SecurityPrefsService } from '../../services/security-prefs'
import { SignalContactsService, type UpsertSignalContactInput } from '../../services/signal-contacts'
import { UserNotificationsService } from '../../services/user-notifications'
import { requireDatabaseUrl } from '../helpers/database-url'
import { AuditLogger } from '../../../../signal-notifier/src/audit'
import { createConnection } from '../../../../signal-notifier/src/db/connection'
import { migrate } from '../../../../signal-notifier/src/db/migrate'
import { RateLimiter } from '../../../../signal-notifier/src/rate-limiter'
import { buildRoutes } from '../../../../signal-notifier/src/routes'
import { IdentifierStore } from '../../../../signal-notifier/src/store'

const MARKER_SECRET = '1a'.repeat(32)
const BEARER = 'lifecycle-test-bearer'

const db = createDatabase(requireDatabaseUrl())
const audit = new AuditService(db)
const erasure = new ErasureService(db, undefined, MARKER_SECRET)
const identity = new IdentityService(db, undefined, undefined, MARKER_SECRET)
const contacts = new SignalContactsService(db)

// ---------------------------------------------------------------------------
// The notifier: its real routes over its real store, in a schema of its own.
// `fault` stands between it and the app.
// ---------------------------------------------------------------------------

type Fault = (path: string, serve: () => Promise<Response>) => Promise<Response>
const healthy: Fault = (_path, serve) => serve()
let fault: Fault = healthy

const schemaName = `notifier_lifecycle_${Date.now()}`
const notifierUrl = new URL(requireDatabaseUrl())
notifierUrl.searchParams.set('search_path', schemaName)
const notifier = createConnection(notifierUrl.toString())
const store = new IdentifierStore(notifier.db, 'lifecycle-test-at-rest-secret-0123456789')
const unlimited = () => new RateLimiter(1_000_000, 60_000)
const app = new Hono().route('/api', buildRoutes(
  { apiKey: BEARER }, 'token-secret', store,
  { bridgeUrl: 'http://127.0.0.1:1', bridgeApiKey: '', registeredNumber: '' },
  new AuditLogger(notifier.db),
  { confirm: unlimited(), unregister: unlimited() },
))
const server = Bun.serve({
  port: 0,
  fetch: (req) => fault(new URL(req.url).pathname, async () => app.fetch(req)),
})
const down = () => new Response('unavailable', { status: 503 })

const notifications = new UserNotificationsService(contacts, new SecurityPrefsService(db), audit, {
  notifierUrl: `http://127.0.0.1:${server.port}`,
  notifierApiKey: BEARER,
  tokenSecret: 'token-secret',
})

// ---------------------------------------------------------------------------

const createdUsers: string[] = []
let user: string

async function makeUser(): Promise<string> {
  const pubkey = randomBytes(32).toString('hex')
  await db.insert(users).values({ pubkey })
  createdUsers.push(pubkey)
  return pubkey
}

/** What the client does before it calls the app: register with the notifier, and get a hash. */
const issue = () => store.register(`+1555${Math.floor(1_000_000 + Math.random() * 8_999_999)}`, 'phone')

const contact = (userPubkey: string, identifierHash: string): UpsertSignalContactInput => ({
  userPubkey, identifierHash, identifierCiphertext: 'dead', identifierEnvelope: [], identifierType: 'phone',
})
const register = (hash: string, who = user) => notifications.registerContact(contact(who, hash))

const appHashes = async () => (await db.select({ hash: userSignalContacts.identifierHash }).from(userSignalContacts)
  .where(inArray(userSignalContacts.userPubkey, createdUsers))).map((r) => r.hash).sort()
const notifierHashes = async () =>
  (await notifier.sql`SELECT identifier_hash FROM signal_contacts ORDER BY 1`).map((r) => r.identifier_hash as string)
const queued = async () => (await db.select().from(signalContactUnregistrations)).map((r) => r.identifierHash).sort()

/** Everything works again, and enough time has passed for every retry to be due. */
async function settle(): Promise<void> {
  fault = healthy
  await db.update(signalContactUnregistrations).set({ nextAttemptAt: new Date(0) })
  await notifications.retryUnregistrations()
}

async function expectAgreement(expected: string[]): Promise<void> {
  expect(await appHashes()).toEqual([...expected].sort())
  expect(await notifierHashes()).toEqual([...expected].sort())
  expect(await queued()).toEqual([])
}

beforeAll(async () => {
  await notifier.sql`CREATE SCHEMA ${notifier.sql(schemaName)}`
  await migrate(notifier.sql)
})

beforeEach(async () => {
  fault = healthy
  await db.delete(signalContactUnregistrations)
  await db.delete(userSignalContacts).where(inArray(userSignalContacts.userPubkey, createdUsers))
  await notifier.sql`TRUNCATE signal_contacts`
  user = await makeUser()
})

afterEach(() => {
  fault = healthy
})

afterAll(async () => {
  await server.stop(true)
  await notifier.sql`DROP SCHEMA ${notifier.sql(schemaName)} CASCADE`
  await notifier.sql.end()
  await db.delete(signalContactUnregistrations)
  await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

describe('registering', () => {
  it('stores a contact the notifier confirmed, and nothing is left to undo', async () => {
    const hash = await issue()
    expect(await register(hash)).toBe(true)
    await expectAgreement([hash])
  })

  it('replaces a contact, and the notifier forgets the old one at once', async () => {
    const [first, second] = [await issue(), await issue()]
    await register(first)
    expect(await register(second)).toBe(true)
    await expectAgreement([second])
  })

  it('stores nothing for a hash the notifier did not issue, and keeps the old contact', async () => {
    const old = await issue()
    await register(old)
    expect(await register('0'.repeat(64))).toBe(false)
    await expectAgreement([old])
  })

  it('storing the same contact again changes nothing', async () => {
    const hash = await issue()
    await register(hash)
    expect(await register(hash)).toBe(true)
    await settle()
    await expectAgreement([hash])
  })
})

describe('registering, when a step fails', () => {
  let old: string
  let next: string
  beforeEach(async () => {
    old = await issue()
    await register(old)
    next = await issue()
  })

  it('the notifier cannot be asked: the old contact stays', async () => {
    fault = async () => down()
    await expect(register(next)).rejects.toMatchObject({ status: 502 })
    await settle()
    await expectAgreement([old])
  })

  it('the notifier confirms but its answer is lost: the confirmed registration is not orphaned', async () => {
    fault = async (_path, serve) => { await serve(); return down() }
    await expect(register(next)).rejects.toMatchObject({ status: 502 })
    expect(await notifierHashes()).toContain(next)
    await settle()
    await expectAgreement([old])
  })

  it('the contact cannot be stored after it was confirmed: the old one stays, the new one goes', async () => {
    const failing = spyOn(contacts, 'store').mockRejectedValueOnce(new Error('connection terminated'))
    await expect(register(next)).rejects.toThrow('connection terminated')
    failing.mockRestore()
    await settle()
    await expectAgreement([old])
  })

  it('the notifier does not delete the replaced one: the new contact is stored and the old is retried', async () => {
    fault = async (path, serve) => (path.includes('/unregister/') ? down() : serve())
    expect(await register(next)).toBe(true)
    expect(await appHashes()).toEqual([next])
    expect(await queued()).toEqual([old])
    await settle()
    await expectAgreement([next])
  })

  it('the notifier deletes the replaced one but its answer is lost: the retry is harmless', async () => {
    fault = async (path, serve) => { const res = await serve(); return path.includes('/unregister/') ? down() : res }
    expect(await register(next)).toBe(true)
    await settle()
    await expectAgreement([next])
  })

  it('the deletion cannot be recorded as done: the retry is harmless', async () => {
    const failing = spyOn(contacts, 'finishUnregistration').mockRejectedValueOnce(new Error('connection terminated'))
    expect(await register(next)).toBe(true)
    failing.mockRestore()
    expect(await queued()).toEqual([old])
    await settle()
    await expectAgreement([next])
  })
})

describe('registering, at the same time as something else', () => {
  it('two registrations for one user leave exactly one contact, on both sides', async () => {
    for (let round = 0; round < 5; round++) {
      const hashes = await Promise.all([issue(), issue(), issue()])
      await Promise.all(hashes.map((h) => register(h)))
      await settle()
      const kept = await appHashes()
      expect(kept).toHaveLength(1)
      await expectAgreement(kept as string[])
    }
  })

  it('a registration and a removal leave both sides agreeing', async () => {
    for (let round = 0; round < 5; round++) {
      await register(await issue())
      const next = await issue()
      await Promise.all([register(next), notifications.removeContact(user)])
      await settle()
      await expectAgreement((await appHashes()) as string[])
    }
  })

  it.each([
    ['was unregistered', false],
    ['may have been unregistered, the answer being lost', true],
  ])('a registration whose hash %s meanwhile is refused, not stored', async (_what, answerLost) => {
    const hash = await issue()
    fault = async (path, serve) => {
      const res = await serve()
      if (path.includes('/unregister/') && answerLost) return down()
      // The retry pass reaches this hash between its confirmation and its storage.
      if (path.includes('/confirm/')) {
        await db.update(signalContactUnregistrations).set({ nextAttemptAt: new Date(0) })
        await notifications.retryUnregistrations()
      }
      return res
    }
    expect(await register(hash)).toBe(false)
    await settle()
    await expectAgreement([])
  })

  it('an account erased between the confirmation and the storage gets no contact', async () => {
    const hash = await issue()
    fault = async (path, serve) => {
      const res = await serve()
      if (path.includes('/confirm/')) await erasure.executeErasure(user, 'system', 'right to erasure', audit)
      return res
    }
    expect(await register(hash)).toBe(false)
    await settle()
    await expectAgreement([])
  })
})

describe('removing', () => {
  it('removes the contact from both sides', async () => {
    await register(await issue())
    await notifications.removeContact(user)
    await expectAgreement([])
  })

  it('without a contact does nothing', async () => {
    await notifications.removeContact(user)
    await expectAgreement([])
  })

  it('with the notifier down, the server remembers to have the identifier deleted', async () => {
    const hash = await issue()
    await register(hash)
    fault = async () => down()
    await notifications.removeContact(user)
    expect(await appHashes()).toEqual([])
    expect(await queued()).toEqual([hash])
    await settle()
    await expectAgreement([])
  })
})

describe('erasing the account', () => {
  const endings = {
    'an erasure request': (u: string) => erasure.executeErasure(u, 'system', 'right to erasure', audit),
    'an administrator’s delete': (u: string) => erasure.executeErasure(u, 'system', 'admin delete', audit, 'delete'),
    'a bare account removal': (u: string) => identity.deleteUser(u),
  }
  for (const [name, end] of Object.entries(endings)) {
    it(`${name} has the notifier forget the contact, even if it was down at the time`, async () => {
      const hash = await issue()
      await register(hash)
      fault = async () => down()
      await end(user)
      expect(await appHashes()).toEqual([])
      expect(await queued()).toEqual([hash])
      await notifications.retryUnregistrations()
      expect(await notifierHashes()).toEqual([hash])
      await settle()
      await expectAgreement([])
    })
  }

  it('an erasure that rolls back keeps the contact on both sides', async () => {
    const hash = await issue()
    await register(hash)
    await db.transaction(async (tx) => {
      await new SignalContactsService(tx as unknown as typeof db).release(user)
      throw new Error('rolled back')
    }).catch(() => {})
    await settle()
    await expectAgreement([hash])
  })
})

describe('the retry pass', () => {
  it('never unregisters a contact somebody still has', async () => {
    const hash = await issue()
    await register(hash)
    await db.insert(signalContactUnregistrations).values({ identifierHash: hash, nextAttemptAt: new Date(0) })
    await settle()
    await expectAgreement([hash])
  })

  it('waits longer after each failure, and does not give up', async () => {
    const hash = await issue()
    await register(hash)
    fault = async () => down()
    await notifications.removeContact(user)
    const row = async () => (await db.select().from(signalContactUnregistrations)
      .where(eq(signalContactUnregistrations.identifierHash, hash)))[0]!
    const waits: number[] = []
    for (let i = 0; i < 12; i++) {
      await db.update(signalContactUnregistrations).set({ nextAttemptAt: new Date(0) })
      await notifications.retryUnregistrations()
      const [{ wait }] = await db.select({ wait: sql<number>`extract(epoch from ${signalContactUnregistrations.nextAttemptAt} - now())::float` })
        .from(signalContactUnregistrations)
      waits.push(wait)
    }
    expect((await row()).attempts).toBe(13)
    expect(waits[1]).toBeGreaterThan(waits[0]!)
    expect(waits.at(-1)).toBeLessThanOrEqual(3600)
    await settle()
    await expectAgreement([])
  })

  it('leaves a registration that is still under way alone', async () => {
    const hash = await issue()
    await contacts.reserve(hash)
    await notifications.retryUnregistrations()
    expect(await notifierHashes()).toEqual([hash])
    expect(await queued()).toEqual([hash])
  })
})
