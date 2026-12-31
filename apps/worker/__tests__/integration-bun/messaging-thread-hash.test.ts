/**
 * #2182 (D2): a messaging thread is named by a per-hub keyed hash, and the server
 * keeps no part of the contact's number.
 *
 * Real services against real PostgreSQL, through the real webhook route:
 *
 *  1. A returning contact lands in the same thread; the same contact writing to
 *     another hub opens a thread with an unrelated hash.
 *  2. The stored hash is `messagingContactHash`, the row has no last-4 column, and
 *     a dump of the database holds neither the number nor any hash of it under
 *     `HMAC_SECRET` or the ban key. The reply address still opens.
 *  3. Migration 0064's data step blanks the hash of every messaging thread and
 *     leaves web (report) threads alone.
 *  4. Migration 0065 deletes the subscribers keyed by the old hash, so a returning
 *     subscriber's STOP matches the one row they re-create (#2261).
 *  5. A subscriber created by the bulk importer is keyed by the same hash the router
 *     computes, so their STOP registers (#2261).
 *
 *  6. One person reaches the router under several identifiers (a Signal UUID and
 *     phone number, WhatsApp digits with or without "+"); a subscriber filed under
 *     any one of them is unsubscribed by a STOP carrying another, or by one from a
 *     number their Signal account has shown (#4281).
 *  7. A STOP is recorded against the identifier whether or not a subscriber exists
 *     (#2286): import files a suppressed identifier opted out, every shape of it
 *     reaches the one record, only START/UNSTOP lifts it, and the
 *     outbound backstop refuses a send — a queued blast delivery included.
 *
 * A thread is sealed by the server to its reader groups (#2961, wire §2.7), so
 * every hub here is founded as hubs are, with the groups its admin's app creates
 * (`foundThreadHub`), and the suite runs under `bun test` with the real crate.
 *
 * Needs DATABASE_URL. The suite migrates its own database from it and drops it
 * on teardown: the migration data-step cases rewrite whole tables.
 */
// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'

import { afterAll, afterEach, beforeAll, describe, expect, it, mock, vi } from 'bun:test'
import { spawnSync } from 'node:child_process'
import postgres from 'postgres'
import { Hono } from 'hono'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@shared/encoding'
import { and, eq } from 'drizzle-orm'
import * as schema from '../../db/schema'
import { createServices, type Services } from '../../services'
import { banHash, hashPhone } from '../../lib/crypto'
import { hubScope } from '@shared/owner-scope'
import { messagingContactHash } from '../../lib/messaging-contact-hash'
import type { AppEnv } from '../../types'
import type { MessagingAdapter, IncomingMessage } from '../../messaging/adapter'
import { guardOutbound, SUPPRESSED_SEND_ERROR } from '../../messaging/suppression-guard'
import { processBlastBatch } from '../../lib/blast-delivery-worker'
import { drainSignalQueue } from '../../lib/signal-queue-drain-worker'
import { SignalAdapter } from '../../messaging/signal/adapter'
import { SignalMessageQueue } from '../../messaging/signal/queue'
import { TwilioSMSAdapter } from '../../messaging/sms/twilio'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { foundThreadHub } from '../helpers/hub-founder'
import { assignChannel } from '../../services/hub-numbers'
import { requireDatabaseUrl } from '../helpers/database-url'
import { closeDatabase, createDatabase, databaseOptionsFromEnv, openDatabase, type Database } from '../../db'
import * as serviceFactories from '../../lib/service-factories'
// The webhook's adapter is the one a test hands it; every other caller gets the
// real factory. `mock.module` is process-wide under bun, so the override delegates.
const realAdapterFactory = serviceFactories.getMessagingAdapterFromService
let inboundAdapter: MessagingAdapter | null = null
mock.module('../../lib/service-factories', () => ({
  ...serviceFactories,
  getMessagingAdapterFromService: (...args: Parameters<typeof realAdapterFactory>) =>
    inboundAdapter ? Promise.resolve(inboundAdapter) : realAdapterFactory(...args),
}))

const DATABASE_URL = requireDatabaseUrl()
// The router records webhook replays through the process database (getDb).
createDatabase(DATABASE_URL)

/** This suite's own database, migrated from scratch, and a raw client to it. */
const DB_NAME = `messaging_thread_hash_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const fresh = {
  db: undefined as unknown as Database,
  raw: undefined as unknown as ReturnType<typeof postgres>,
}
function urlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

beforeAll(async () => {
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`)
  } finally {
    await admin.end()
  }
  const migrate = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: join(import.meta.dirname, '../../../..'),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: urlFor(DB_NAME) },
    encoding: 'utf-8',
    timeout: 120_000,
  })
  if (migrate.status !== 0) throw new Error(`migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)
  fresh.db = openDatabase(urlFor(DB_NAME), databaseOptionsFromEnv())
  fresh.raw = postgres(urlFor(DB_NAME), { max: 2 })
  services = createServices(fresh.db, {
    hmacSecret: HMAC_SECRET,
    serverKek: SERVER_KEK,
    messagingHashKey: MESSAGING_HASH_KEY,
    env: { ENVIRONMENT: 'test', SERVER_SECRET: 'ab'.repeat(32) },
  })
  // Every hub the suite writes to, founded with its reader groups up front: each
  // is a signed genesis plus a group per reader, every append verified by the crate.
  for (const hubId of [HUB_A, HUB_B, HUB_X, HUB_Y]) await ensureHub(hubId)
}, 180_000)

afterAll(async () => {
  inboundAdapter = null
  await closeDatabase(fresh.db)
  await fresh.raw.end()
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  } finally {
    await admin.end()
  }
}, 60_000)

const HMAC_SECRET = 'a'.repeat(64)
const SERVER_KEK = 'c'.repeat(64)
const BAN_HASH_KEY = 'e'.repeat(64)
const MESSAGING_HASH_KEY = '7'.repeat(64)
const ADMIN_DECRYPTION_PUBKEY = bytesToHex(x25519.getPublicKey(x25519.utils.randomSecretKey()))

const HUB_A = '9f2c1b64-0000-4000-8000-0000000000aa'
const HUB_B = '9f2c1b64-0000-4000-8000-0000000000bb'
const HUB_X = '9f2c1b64-0000-4000-8000-0000000000d1'
const HUB_Y = '9f2c1b64-0000-4000-8000-0000000000d2'
const SENDER = '+15550100707'
const IMPORTED_SENDER = '+15550100909'

let services: Services

function incoming(body: string, sender: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { channelType: 'sms', externalId: `SM-${crypto.randomUUID()}`, senderIdentifier: sender, body, timestamp: new Date().toISOString(), ...overrides }
}

async function ensureHub(hubId: string): Promise<void> {
  const [existing] = await fresh.db.select({ id: schema.hubs.id }).from(schema.hubs).where(eq(schema.hubs.id, hubId))
  if (existing) return
  const now = new Date().toISOString()
  await foundThreadHub(fresh.db, services.devFixtures, { id: hubId, name: hubId, slug: hubId, status: 'active', createdBy: 'a'.repeat(64), createdAt: now, updatedAt: now } as never)
}

async function webhook(
  hubId: string,
  body: string,
  sender: string = SENDER,
  overrides: Partial<IncomingMessage> = {},
): Promise<{ status: number }> {
  // The message is for `hubId`: a hub founded as every hub is, with the groups its
  // admin's app creates for threads (a hub with no reader group refuses inbound
  // messages, #1034), and given the channel by the instance administrator, which
  // alone says whose a delivery is (#3954).
  await ensureHub(hubId)
  await assignChannel(fresh.db, overrides.channelType ?? 'sms', hubId)
  inboundAdapter = {
    validateWebhook: vi.fn().mockResolvedValue(true),
    deliveryTarget: vi.fn().mockResolvedValue({}),
    parseIncomingMessage: vi.fn().mockResolvedValue(incoming(body, sender, overrides)),
  } as unknown as MessagingAdapter
  const { default: messaging } = await import('../../messaging/router')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', services)
    c.env = {
      ADMIN_DECRYPTION_PUBKEY,
      HMAC_SECRET,
      SERVER_KEK,
      BAN_HASH_KEY,
      MESSAGING_HASH_KEY,
    } as unknown as AppEnv['Bindings']
    await next()
  })
  app.route('/api/messaging', messaging)
  const res = await app.request(`/api/messaging/${overrides.channelType ?? 'sms'}/webhook?hub=${hubId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: crypto.randomUUID() }),
  })
  // Every caller here expects the router to accept the message. Most of them never read the
  // status, so a 500 from the opt-out path used to leave their later assertions passing
  // vacuously (#2447); fail at the call that was refused instead.
  expect(res.status, `${overrides.channelType ?? 'sms'} webhook "${body}" from ${sender}: ${await res.clone().text()}`).toBe(200)
  return { status: res.status }
}

/** Every row of every table, as text — what a dump of the database would show. */
async function dumpDatabase(): Promise<string> {
  const tables = await fresh.raw<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  const parts: string[] = []
  for (const { table_name } of tables) {
    const rows = await fresh.raw.unsafe(`SELECT t::text AS row FROM "${table_name}" t`)
    for (const r of rows) parts.push(String(r.row))
  }
  return parts.join('\n')
}

describe('a thread is named by a per-hub keyed hash', () => {
  it('a returning contact lands in the same thread, and another hub gets an unrelated one', async () => {
    expect((await webhook(HUB_A, 'first message')).status).toBe(200)
    expect((await webhook(HUB_A, 'second message')).status).toBe(200)
    expect((await webhook(HUB_B, 'hello from the same person, another hub')).status).toBe(200)

    const inA = await fresh.db.select().from(schema.conversations).where(eq(schema.conversations.hubId, HUB_A))
    const inB = await fresh.db.select().from(schema.conversations).where(eq(schema.conversations.hubId, HUB_B))
    expect(inA).toHaveLength(1)
    expect(inB).toHaveLength(1)
    expect(inA[0]!.messageCount).toBe(2)

    expect(inA[0]!.contactIdentifierHash).toBe(messagingContactHash(SENDER, HUB_A, MESSAGING_HASH_KEY))
    expect(inB[0]!.contactIdentifierHash).toBe(messagingContactHash(SENDER, HUB_B, MESSAGING_HASH_KEY))
    expect(inA[0]!.contactIdentifierHash).not.toBe(inB[0]!.contactIdentifierHash)
  })

  it('stores no part of the number: no last-4 column, no hash under HMAC_SECRET or the ban key, only the sealed reply address', async () => {
    const columns = await fresh.raw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'conversations'`
    expect(columns.map((c) => c.column_name).filter((n) => /last4|last_4|last_four/i.test(n))).toEqual([])

    const dump = await dumpDatabase()
    expect(dump).not.toContain(SENDER)
    expect(dump).not.toContain(SENDER.slice(1))
    expect(dump).not.toContain(hashPhone(SENDER, HMAC_SECRET))
    expect(dump).not.toContain(banHash(SENDER, hubScope(HUB_A), BAN_HASH_KEY))

    // The reply address is still there, sealed, and still opens.
    const [conv] = await fresh.db.select().from(schema.conversations).where(eq(schema.conversations.hubId, HUB_A))
    expect(await services.conversations.getContactIdentifier(conv!.id)).toBe(SENDER)
  })
})

describe("migration 0064's data step", () => {
  /** The migration's first statement: the UPDATE that blanks the old hashes. */
  function blankingStatement(): string {
    const dir = join(import.meta.dirname, '../../../../drizzle/migrations')
    const file = readdirSync(dir).find((f) => f.startsWith('0064_') && f.endsWith('.sql'))
    expect(file, 'migration 0064 is missing').toBeTruthy()
    const first = readFileSync(join(dir, file!), 'utf8').split('--> statement-breakpoint')[0]!
    return first.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim()
  }

  it('blanks every messaging thread hash, and leaves web (report) and firehose threads alone', async () => {
    const channels = ['sms', 'whatsapp', 'signal', 'rcs', 'telegram', 'web'] as const
    const oldHash = (c: string) => `old-${c}-${hashPhone('+15550100808', HMAC_SECRET)}`
    for (const channelType of channels) {
      await fresh.db.insert(schema.conversations).values({
        hubId: HUB_A,
        channelType,
        contactIdentifierHash: oldHash(channelType),
      })
    }

    await fresh.raw.unsafe(blankingStatement())

    for (const channelType of channels) {
      const rows = await fresh.db.select().from(schema.conversations)
        .where(eq(schema.conversations.contactIdentifierHash, channelType === 'web' ? oldHash(channelType) : ''))
      const mine = rows.filter((r) => r.channelType === channelType && r.hubId === HUB_A)
      expect(mine.length, channelType).toBeGreaterThanOrEqual(1)
    }
    // No messaging thread still carries an HMAC_SECRET-keyed hash.
    const left = await fresh.raw.unsafe(
      `SELECT count(*)::int AS n FROM conversations WHERE channel_type <> 'web' AND contact_identifier_hash LIKE 'old-%'`,
    )
    expect(left[0]!.n).toBe(0)
  })
})

describe("migration 0065's data step (#2261)", () => {
  /** Every executable statement of migration 0065, comments stripped. */
  function statements(): string[] {
    const dir = join(import.meta.dirname, '../../../../drizzle/migrations')
    const file = readdirSync(dir).find((f) => f.startsWith('0065_') && f.endsWith('.sql'))
    expect(file, 'migration 0065 is missing').toBeTruthy()
    return readFileSync(join(dir, file!), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim())
      .filter(Boolean)
  }

  const subscribersOf = (hubId: string) =>
    fresh.db.select().from(schema.subscribers).where(eq(schema.subscribers.hubId, hubId))

  it('STOP from a pre-migration subscriber matches nothing, so the migration discards the row; afterwards STOP works and no duplicate accumulates', async () => {
    // What the code before #2261 left behind: the sender's hash under HMAC_SECRET.
    // One subscribed number, one that had already sent STOP, in two hubs.
    const oldHash = hashPhone(SENDER, HMAC_SECRET)
    await fresh.db.insert(schema.subscribers).values([
      { hubId: HUB_A, identifierHash: oldHash, channels: [{ type: 'sms', verified: true }], status: 'active' },
      { hubId: HUB_B, identifierHash: oldHash, channels: [{ type: 'sms', verified: true }], status: 'unsubscribed' },
    ])

    // The defect: the router hashes under MESSAGING_HASH_KEY, so STOP finds no row
    // and the subscriber stays active.
    expect((await webhook(HUB_A, 'STOP')).status).toBe(200)
    expect((await subscribersOf(HUB_A)).map((s) => s.status)).toEqual(['active'])

    for (const statement of statements()) await fresh.raw.unsafe(statement)

    // Nothing is left that was keyed by HMAC_SECRET, in either hub.
    expect(await fresh.db.select().from(schema.subscribers)).toEqual([])
    expect(await dumpDatabase()).not.toContain(oldHash)

    // The sender subscribes again: one row, under the new hash. STOP now reaches it,
    // and does not leave a second row behind. The STOP above is on record as an
    // opt-out (#2286), so they lift it with START before the hub's JOIN is honoured.
    expect((await webhook(HUB_A, 'START')).status).toBe(200)
    expect((await webhook(HUB_A, 'JOIN')).status).toBe(200)
    const [joined, ...extra] = await subscribersOf(HUB_A)
    expect(extra).toEqual([])
    expect(joined!.identifierHash).toBe(messagingContactHash(SENDER, HUB_A, MESSAGING_HASH_KEY))
    expect(joined!.status).toBe('active')

    expect((await webhook(HUB_A, 'STOP')).status).toBe(200)
    const after = await subscribersOf(HUB_A)
    expect(after.map((s) => s.status)).toEqual(['unsubscribed'])
    expect(after[0]!.id).toBe(joined!.id)
  })
})

describe('a bulk-imported subscriber is matched by their own STOP (#2261)', () => {
  const subscribersOf = (hubId: string) =>
    fresh.db.select().from(schema.subscribers).where(eq(schema.subscribers.hubId, hubId))

  it('importBulk keys the row by the router hash, so STOP unsubscribes it and adds no second row', async () => {
    const result = await services.blasts.importBulk(HUB_B, [{ identifier: IMPORTED_SENDER, channel: 'sms' }])
    expect(result).toMatchObject({ imported: 1, skipped: 0 })

    const [imported] = (await subscribersOf(HUB_B)).filter((s) => s.identifierHash === messagingContactHash(IMPORTED_SENDER, HUB_B, MESSAGING_HASH_KEY))
    expect(imported, 'the import did not write the router hash').toBeDefined()
    expect(imported!.status).toBe('active')

    // Nothing in the database is a hash of the number under HMAC_SECRET, whichever prefix.
    const dump = await dumpDatabase()
    expect(dump).not.toContain(hashPhone(IMPORTED_SENDER, HMAC_SECRET))

    const before = (await subscribersOf(HUB_B)).length
    expect((await webhook(HUB_B, 'STOP', IMPORTED_SENDER)).status).toBe(200)

    const after = await subscribersOf(HUB_B)
    expect(after).toHaveLength(before)
    expect(after.find((s) => s.id === imported!.id)!.status).toBe('unsubscribed')
  })

  it('after the imported subscriber texts STOP, the next blast does not include them (#2262)', async () => {
    const hub = '9f2c1b64-0000-4000-8000-0000000000ee'
    const number = '+15550100911'
    await services.blasts.importBulk(hub, [{ identifier: number, channel: 'sms' }])
    // A subscriber whose channel is verified and double opt-in confirmed: the state a
    // blast targets. Set directly, since the confirmation flow is not what is under test.
    await fresh.db.update(schema.subscribers)
      .set({ channels: [{ type: 'sms', verified: true }], doubleOptInConfirmed: true })
      .where(eq(schema.subscribers.hubId, hub))
    const subscriberId = (await subscribersOf(hub))[0]!.id

    const expandedFor = async (name: string): Promise<string[]> => {
      const blast = await services.blasts.createBlast({
        hubId: hub, name, content: { text: 'hello' }, targetChannels: ['sms'], createdBy: 'test',
      })
      // What `send()` does to it; called directly because send()'s daily-limit query
      // binds a Date that postgres-js under Node refuses (Bun SQL in production does not).
      await fresh.db.update(schema.blasts).set({ status: 'sending', sentAt: new Date() }).where(eq(schema.blasts.id, blast.id))
      await services.blasts.expandBlast(blast.id)
      return (await services.blasts.getDeliveries(blast.id)).deliveries.map((d) => d.subscriberId)
    }

    // Control: before the STOP the imported subscriber is a recipient, so the
    // assertion below is not vacuous.
    expect(await expandedFor('before-stop')).toContain(subscriberId)

    // The STOP goes through the real webhook route, which finds the row by the router's hash.
    expect((await webhook(hub, 'STOP', number)).status).toBe(200)
    expect((await subscribersOf(hub))[0]!.status).toBe('unsubscribed')

    expect(await expandedFor('after-stop')).not.toContain(subscriberId)
  })

  it('the same number imported into another hub is a different row, and starts opted out (#2286)', async () => {
    // Before #2286 this row was 'active': the STOP above was kept only as hub B's
    // row status. But every hub messages from the one deployment-wide sender, so the
    // person told that sender to stop, and hub A's import must not undo it.
    await services.blasts.importBulk(HUB_A, [{ identifier: IMPORTED_SENDER, channel: 'sms' }])
    const inA = (await subscribersOf(HUB_A)).find((s) => s.identifierHash === messagingContactHash(IMPORTED_SENDER, HUB_A, MESSAGING_HASH_KEY))
    expect(inA!.status).toBe('unsubscribed')
    expect(inA!.identifierHash).not.toBe(messagingContactHash(IMPORTED_SENDER, HUB_B, MESSAGING_HASH_KEY))
  })

  it('refuses to import without a messaging hash key, rather than writing a hash STOP can never match', async () => {
    const keyless = createServices(fresh.db, { hmacSecret: HMAC_SECRET, serverKek: SERVER_KEK, env: { ENVIRONMENT: 'test' } })
    await expect(keyless.blasts.importBulk(HUB_B, [{ identifier: '+15550100910', channel: 'sms' }])).rejects.toMatchObject({ status: 500 })
  })
})

describe('a STOP carrying one identifier shape unsubscribes the person filed under another', () => {
  const SIGNAL_UUID = '0b6f2c1e-1111-4222-8333-444455556666'
  const SIGNAL_NUMBER = '+15550100808'
  const WA_NUMBER = '+15550100606'

  const subscribersOf = (hubId: string) =>
    fresh.db.select().from(schema.subscribers).where(eq(schema.subscribers.hubId, hubId))
  const rowFor = async (hubId: string, identifier: string) =>
    (await subscribersOf(hubId)).find((s) => s.identifierHash === messagingContactHash(identifier, hubId, MESSAGING_HASH_KEY))

  it('imported for SMS, STOP arrives from the Signal UUID of someone who shows that number: the number is unsubscribed', async () => {
    await services.blasts.importBulk(HUB_A, [{ identifier: SIGNAL_NUMBER, channel: 'sms' }])
    const imported = await rowFor(HUB_A, SIGNAL_NUMBER)
    expect(imported!.status).toBe('active')

    // The Signal adapter's shape: UUID as the sender, the number as an alias.
    expect((await webhook(HUB_A, 'STOP', SIGNAL_UUID, { channelType: 'signal', aliases: [SIGNAL_NUMBER] })).status).toBe(200)

    expect((await rowFor(HUB_A, SIGNAL_NUMBER))!.status).toBe('unsubscribed')
    // The opt-out is an update of the imported row, not a second record of the person.
    expect(await rowFor(HUB_A, SIGNAL_UUID)).toBeUndefined()
  })

  it('subscribed by messaging the hotline, STOP arrives from the same account: the UUID row is unsubscribed', async () => {
    // Their own ids: the STOP above stands for its sender in every hub, and would refuse a JOIN.
    const uuid = crypto.randomUUID()
    const aliases = ['+15550100809']
    await webhook(HUB_B, 'JOIN', uuid, { channelType: 'signal', aliases })
    expect((await rowFor(HUB_B, uuid))!.status).toBe('active')

    expect((await webhook(HUB_B, 'STOP', uuid, { channelType: 'signal', aliases })).status).toBe(200)

    expect((await rowFor(HUB_B, uuid))!.status).toBe('unsubscribed')
  })

  it('a person filed under both shapes is unsubscribed under both', async () => {
    const hub = '9f2c1b64-0000-4000-8000-0000000000cc'
    const uuid = crypto.randomUUID()
    const number = '+15550100810'
    await webhook(hub, 'JOIN', uuid, { channelType: 'signal' })
    await services.blasts.importBulk(hub, [{ identifier: number, channel: 'sms' }])
    expect((await subscribersOf(hub)).map((s) => s.status)).toEqual(['active', 'active'])

    expect((await webhook(hub, 'STOP', uuid, { channelType: 'signal', aliases: [number] })).status).toBe(200)

    expect((await subscribersOf(hub)).map((s) => s.status)).toEqual(['unsubscribed', 'unsubscribed'])
  })

  it('imported as "+number" in loose formatting, STOP from WhatsApp\'s bare digits: unsubscribed', async () => {
    await services.blasts.importBulk(HUB_A, [{ identifier: '+1 (555) 010-0606', channel: 'whatsapp' }])
    const imported = await rowFor(HUB_A, WA_NUMBER)
    expect(imported!.status).toBe('active')

    expect((await webhook(HUB_A, 'STOP', WA_NUMBER.slice(1), { channelType: 'whatsapp' })).status).toBe(200)

    expect((await rowFor(HUB_A, WA_NUMBER))!.status).toBe('unsubscribed')
  })

  it('does not unsubscribe a different person in the same hub, or the same person in another hub', async () => {
    const other = '+15550100505'
    await services.blasts.importBulk(HUB_A, [{ identifier: other, channel: 'sms' }])
    await services.blasts.importBulk(HUB_B, [{ identifier: other, channel: 'sms' }])

    await webhook(HUB_A, 'STOP', SIGNAL_UUID, { channelType: 'signal', aliases: [SIGNAL_NUMBER] })

    expect((await rowFor(HUB_A, other))!.status).toBe('active')
    expect((await rowFor(HUB_B, other))!.status).toBe('active')
  })
})

describe('a Signal subscriber is never a phone number (#4281)', () => {
  const NUMBER = '+15550100303'
  const newHub = () => crypto.randomUUID()
  const subscribersOf = (hubId: string) =>
    fresh.db.select().from(schema.subscribers).where(eq(schema.subscribers.hubId, hubId))
  const filedUnder = (identifier: string, hubId: string) => messagingContactHash(identifier, hubId, MESSAGING_HASH_KEY)

  /** The identifiers a Signal blast from `hubId` would be sent to. */
  async function blastRecipients(hubId: string): Promise<Array<string | null>> {
    const blast = await services.blasts.createBlast({
      hubId, name: 'signal', content: { text: 'hello' }, targetChannels: ['signal'], createdBy: 'test',
    })
    await fresh.db.update(schema.blasts).set({ status: 'sending', sentAt: new Date() }).where(eq(schema.blasts.id, blast.id))
    await services.blasts.expandBlast(blast.id)
    const { deliveries } = await services.blasts.getDeliveries(blast.id)
    return Promise.all(deliveries.map((d) => services.blasts.resolveSubscriberIdentifier(d.subscriberId)))
  }

  it.each([NUMBER, NUMBER.slice(1), '+1 (555) 010-0303', '0b6f2c1e-1111-4222-8333-444455556666', 'maria'])(
    'an import of %s is refused, and files nobody from the same list',
    async (identifier) => {
      const hub = newHub()
      const entries = [{ identifier: 'maria.42', channel: 'signal' as const }, { identifier, channel: 'signal' as const }]
      await expect(services.blasts.importBulk(hub, entries)).rejects.toMatchObject({ status: 400 })
      expect(await subscribersOf(hub)).toEqual([])
    },
  )

  it('an imported username is one row however it is typed, and gets no blast until the person has confirmed', async () => {
    const hub = newHub()
    await services.blasts.importBulk(hub, [{ identifier: '@Maria.42', channel: 'signal' }])
    await services.blasts.importBulk(hub, [{ identifier: 'maria.42', channel: 'signal' }])

    const rows = await subscribersOf(hub)
    expect(rows.map((r) => r.identifierHash)).toEqual([filedUnder('maria.42', hub)])
    expect(await services.blasts.resolveSubscriberIdentifier(rows[0]!.id)).toBe('maria.42')
    expect(await blastRecipients(hub)).toEqual([])
  })

  it('someone who subscribes by messaging the hotline is reached at their account id, not the number they show', async () => {
    const hub = newHub()
    const uuid = crypto.randomUUID()
    await services.blasts.importBulk(hub, [{ identifier: NUMBER, channel: 'sms' }])

    await webhook(hub, 'JOIN', uuid, { channelType: 'signal', aliases: [NUMBER] })

    const rows = await subscribersOf(hub)
    expect(rows.find((r) => r.identifierHash === filedUnder(NUMBER, hub))!.channels).toEqual([{ type: 'sms', verified: false }])
    expect(rows.find((r) => r.identifierHash === filedUnder(uuid, hub))!.channels).toEqual([{ type: 'signal', verified: true }])
    expect(await blastRecipients(hub)).toEqual([uuid])
  })

  it.each([
    ['sms', '+15550100311', '+15550100311'],
    ['whatsapp', '+15550100312', '15550100312'],
  ] as const)('signed up on Signal showing a number, then STOP by %s from that number: no blast goes to them', async (channelType, number, sender) => {
    const hub = newHub()
    const uuid = crypto.randomUUID()
    await webhook(hub, 'JOIN', uuid, { channelType: 'signal', aliases: [number], metadata: { source: number, sourceUuid: uuid } })
    expect(await blastRecipients(hub)).toEqual([uuid])

    await webhook(hub, 'STOP', sender, { channelType })

    expect(await blastRecipients(hub)).toEqual([])
    expect((await subscribersOf(hub)).map((r) => r.status)).toEqual(['unsubscribed'])
    // One instruction, one record.
    const record = await services.messagingSuppression.getRecord(channelType, [sender])
    expect((await services.messagingSuppression.getRecord('signal', [uuid]))?.id).toBe(record!.id)
  })

  it('signed up on Signal in one hub, then STOP by SMS to another: a queued Signal blast is refused', async () => {
    const uuid = crypto.randomUUID()
    const number = '+15550100313'
    await webhook(HUB_X, 'JOIN', uuid, { channelType: 'signal', aliases: [number], metadata: { source: number, sourceUuid: uuid } })

    await webhook(HUB_Y, 'STOP', number)

    const send = vi.fn().mockResolvedValue({ success: true, externalId: 'sent' })
    const adapter = guardOutbound({ channelType: 'signal', sendMessage: send } as unknown as MessagingAdapter, services.messagingSuppression)
    expect(await adapter.sendMessage({ recipientIdentifier: uuid, body: 'hi', conversationId: 'c' })).toMatchObject({ suppressed: true })
    expect(send).not.toHaveBeenCalled()
  })

  it('STOP by SMS, then a Signal signup showing that number is refused', async () => {
    const hub = newHub()
    const uuid = crypto.randomUUID()
    const number = '+15550100314'
    await webhook(hub, 'STOP', number)

    await webhook(hub, 'JOIN', uuid, { channelType: 'signal', aliases: [number], metadata: { source: number, sourceUuid: uuid } })

    expect(await subscribersOf(hub)).toEqual([])
    expect(await blastRecipients(hub)).toEqual([])
  })

  it('a sender Signal gives only a number for is not subscribed', async () => {
    const hub = newHub()
    await webhook(hub, 'JOIN', NUMBER, { channelType: 'signal' })
    expect(await subscribersOf(hub)).toEqual([])
  })

  it('the migration drops phone contacts and subscriptions, and keeps the rest', async () => {
    const hub = newHub()
    const user = (n: string) => n.repeat(64)
    for (const pubkey of [user('1'), user('2')]) await fresh.db.insert(schema.users).values({ pubkey })
    await fresh.raw`
      INSERT INTO user_signal_contacts (user_pubkey, identifier_hash, notifier_hash, identifier_ciphertext, identifier_envelope, identifier_type)
      VALUES (${user('1')}, 'app-phone', 'notifier-phone', 'c', '[]', 'phone'),
             (${user('2')}, 'app-username', 'notifier-username', 'c', '[]', 'username')`
    const signal = (verified: boolean) => ({ type: 'signal' as const, verified })
    await fresh.db.insert(schema.subscribers).values([
      { hubId: hub, identifierHash: 'by-message', channels: [signal(true)] },
      { hubId: hub, identifierHash: 'imported', channels: [signal(false)] },
      { hubId: hub, identifierHash: 'number-with-sms', channels: [{ type: 'sms', verified: true }, signal(true)] },
      { hubId: hub, identifierHash: 'sms-only', channels: [{ type: 'sms', verified: false }] },
    ])

    const dir = join(import.meta.dirname, '../../../../drizzle/migrations')
    const file = readdirSync(dir).find((f) => f.endsWith('_signal_usernames_only.sql'))
    const statements = readFileSync(join(dir, file!), 'utf8').split('--> statement-breakpoint')
    for (const statement of statements) await fresh.raw.unsafe(statement)

    const contacts = await fresh.raw`SELECT notifier_hash FROM user_signal_contacts WHERE user_pubkey IN (${user('1')}, ${user('2')})`
    expect(contacts.map((r) => r.notifier_hash)).toEqual(['notifier-username'])
    const queued = await fresh.db.select().from(schema.signalContactUnregistrations)
    expect(queued.map((r) => r.identifierHash)).toEqual(['notifier-phone'])
    const left = (await subscribersOf(hub)).map((r) => [r.identifierHash, r.channels] as const)
    expect(left.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['by-message', [signal(true)]],
      ['number-with-sms', [{ type: 'sms', verified: true }]],
      ['sms-only', [{ type: 'sms', verified: false }]],
    ])
  })
})

describe('an opt-out is a fact about the identifier, not a subscriber row (#2286)', () => {
  const SIGNAL_UUID = '6a1d0c3e-2222-4333-8444-555566667777'

  const subscriberFor = async (hubId: string, identifier: string) =>
    (await fresh.db.select().from(schema.subscribers).where(eq(schema.subscribers.hubId, hubId)))
      .find((s) => s.identifierHash === messagingContactHash(identifier, hubId, MESSAGING_HASH_KEY))
  const suppressionCount = async () => (await fresh.db.select().from(schema.messagingSuppressions)).length

  it('STOP from someone with no subscriber row, then an import of that number: the subscriber starts opted out', async () => {
    const number = '+15550101001'
    expect(await subscriberFor(HUB_X, number)).toBeUndefined()

    expect((await webhook(HUB_X, 'STOP', number, { externalId: 'SM-stop-1001' })).status).toBe(200)

    // Nothing to unsubscribe — and yet the instruction is kept.
    expect(await subscriberFor(HUB_X, number)).toBeUndefined()
    const record = await services.messagingSuppression.getRecord('sms', [number])
    expect(record).toMatchObject({ channel: 'sms', sourceHubId: HUB_X, sourceExternalId: 'SM-stop-1001', blockedCount: 0 })
    expect(Date.now() - record!.receivedAt.getTime()).toBeLessThan(60_000)

    // The import that used to resurrect consent, into the hub that got the STOP and into another.
    expect(await services.blasts.importBulk(HUB_X, [{ identifier: number, channel: 'sms' }])).toMatchObject({ imported: 1 })
    await services.blasts.importBulk(HUB_Y, [{ identifier: number, channel: 'sms' }])
    expect((await subscriberFor(HUB_X, number))!.status).toBe('unsubscribed')
    expect((await subscriberFor(HUB_Y, number))!.status).toBe('unsubscribed')

    // Someone else in the same import is not affected.
    await services.blasts.importBulk(HUB_X, [{ identifier: '+15550101009', channel: 'sms' }])
    expect((await subscriberFor(HUB_X, '+15550101009'))!.status).toBe('active')

    // The record holds no readable form of the number.
    const dump = await dumpDatabase()
    expect(dump).not.toContain(number)
    expect(dump).not.toContain(number.slice(1))
  })

  it('re-importing a row that was active before the STOP files it opted out', async () => {
    const number = '+15550101003'
    await services.blasts.importBulk(HUB_X, [{ identifier: number, channel: 'sms' }])
    expect((await subscriberFor(HUB_X, number))!.status).toBe('active')

    // The STOP reaches the shared sender through another hub's webhook.
    await webhook(HUB_Y, 'STOP', number)
    await services.blasts.importBulk(HUB_X, [{ identifier: number, channel: 'sms', tags: ['again'] }])

    expect((await subscriberFor(HUB_X, number))!.status).toBe('unsubscribed')
  })

  it('every identifier shape reaches the one record', async () => {
    const number = '+15550101002'
    const before = await suppressionCount()

    // WhatsApp via Meta: bare digits.
    await webhook(HUB_X, 'STOP', number.slice(1), { channelType: 'whatsapp' })
    expect(await suppressionCount()).toBe(before + 1)
    const id = (await services.messagingSuppression.getRecord('whatsapp', [number.slice(1)]))!.id

    for (const [channel, written] of [
      ['whatsapp', number],
      ['whatsapp', '+1 (555) 010-1002'],
      ['whatsapp', `whatsapp:${number}`],
      ['sms', number],
    ] as const) {
      expect((await services.messagingSuppression.getRecord(channel, [written]))?.id, `${channel} ${written}`).toBe(id)
      const hub = crypto.randomUUID()
      await services.blasts.importBulk(hub, [{ identifier: written, channel }])
      expect((await subscriberFor(hub, number))!.status, `${channel} ${written}`).toBe('unsubscribed')
    }
    // A number a Signal sender shows is the same person too, though none is ever imported there.
    expect((await services.messagingSuppression.getRecord('signal', [number]))?.id).toBe(id)
    // A Telegram id that happens to be the same digits is a different person.
    expect(await services.messagingSuppression.isSuppressed('telegram', [number.slice(1)])).toBe(false)

    // Signal: one STOP carrying a UUID and a number files both under one record...
    const signalNumber = '+15550101004'
    const beforeSignal = await suppressionCount()
    await webhook(HUB_X, 'STOP', SIGNAL_UUID, { channelType: 'signal', aliases: [signalNumber] })
    expect(await suppressionCount()).toBe(beforeSignal + 1)
    const signalId = (await services.messagingSuppression.getRecord('signal', [SIGNAL_UUID]))!.id
    expect((await services.messagingSuppression.getRecord('signal', [signalNumber]))!.id).toBe(signalId)
    // ...a later STOP from the number alone reuses it rather than opening a second...
    await webhook(HUB_Y, 'STOP', signalNumber, { channelType: 'signal' })
    expect(await suppressionCount()).toBe(beforeSignal + 1)
    // ...the number starts opted out when imported, and the account cannot subscribe again.
    await services.blasts.importBulk(HUB_Y, [{ identifier: signalNumber, channel: 'sms' }])
    expect((await subscriberFor(HUB_Y, signalNumber))!.status).toBe('unsubscribed')
    await webhook(HUB_Y, 'JOIN', SIGNAL_UUID, { channelType: 'signal' })
    expect(await subscriberFor(HUB_Y, SIGNAL_UUID)).toBeUndefined()
  })

  it('only START / UNSTOP lifts it: not a reply, not an import, not the hub subscribe keyword', async () => {
    const number = '+15550101005'
    await webhook(HUB_X, 'STOP', number)
    await webhook(HUB_X, 'hello, is anyone there?', number)
    expect(await services.messagingSuppression.isSuppressed('sms', [number])).toBe(true)

    // A subscriber row created by an import is not consent either.
    await services.blasts.importBulk(HUB_X, [{ identifier: number, channel: 'sms' }])
    expect(await services.messagingSuppression.isSuppressed('sms', [number])).toBe(true)

    // The hub's own subscribe keyword is refused while the opt-out stands, so no
    // row claims a consent the send path would refuse.
    expect((await webhook(HUB_X, 'JOIN', number)).status).toBe(200)
    expect(await services.messagingSuppression.isSuppressed('sms', [number])).toBe(true)
    expect((await subscriberFor(HUB_X, number))!.status).toBe('unsubscribed')

    // A hub that picks an everyday word as its subscribe keyword cannot turn an
    // ordinary reply into consent.
    await services.blasts.updateBlastSettings(HUB_Y, { subscribeKeyword: 'HELLO' })
    await webhook(HUB_Y, 'hello', number)
    expect(await services.messagingSuppression.isSuppressed('sms', [number])).toBe(true)

    // START lifts it; after that the hub's JOIN subscribes, and an import is active.
    expect((await webhook(HUB_X, 'start', number)).status).toBe(200)
    expect(await services.messagingSuppression.isSuppressed('sms', [number])).toBe(false)
    expect(await services.messagingSuppression.getRecord('sms', [number])).toBeNull()
    await webhook(HUB_X, 'JOIN', number)
    expect((await subscriberFor(HUB_X, number))!.status).toBe('active')
    await services.blasts.importBulk(HUB_Y, [{ identifier: number, channel: 'sms' }])
    expect((await subscriberFor(HUB_Y, number))!.status).toBe('active')
  })

  it('an opt-in lifts only the identifiers it carries', async () => {
    const uuid = '6a1d0c3e-2222-4333-8444-55556666aaaa'
    const number = '+15550101010'
    await webhook(HUB_X, 'STOP', uuid, { channelType: 'signal', aliases: [number] })

    // UNSTOP from the UUID alone (phone-number privacy hides the number).
    await webhook(HUB_X, 'UNSTOP', uuid, { channelType: 'signal' })
    expect(await services.messagingSuppression.isSuppressed('signal', [uuid])).toBe(false)
    expect(await services.messagingSuppression.isSuppressed('signal', [number])).toBe(true)

    // Once an opt-in carries the number too, the record is gone.
    await webhook(HUB_X, 'START', uuid, { channelType: 'signal', aliases: [number] })
    expect(await services.messagingSuppression.isSuppressed('signal', [number])).toBe(false)
    expect(await services.messagingSuppression.getRecord('signal', [uuid, number])).toBeNull()
  })

  it('the outbound backstop refuses a suppressed recipient, and the refusal is counted', async () => {
    const number = '+15550101006'
    await webhook(HUB_X, 'STOP', number)
    const providerSend = vi.fn().mockResolvedValue({ success: true, externalId: 'SM-out' })
    const adapter = guardOutbound(
      { channelType: 'sms', sendMessage: providerSend } as unknown as MessagingAdapter,
      services.messagingSuppression,
    )

    // However the recipient is written.
    const refused = await adapter.sendMessage({ recipientIdentifier: '1 (555) 010-1006', body: 'hi', conversationId: 'c1' })
    expect(refused).toEqual({ success: false, error: SUPPRESSED_SEND_ERROR, suppressed: true })
    expect(providerSend).not.toHaveBeenCalled()
    const record = await services.messagingSuppression.getRecord('sms', [number])
    expect(record!.blockedCount).toBe(1)
    expect(record!.lastBlockedAt).toBeInstanceOf(Date)

    expect(await adapter.sendMessage({ recipientIdentifier: '+15550101007', body: 'hi', conversationId: 'c2' })).toMatchObject({ success: true })
    expect(providerSend).toHaveBeenCalledTimes(1)
  })

  it('a blast delivery queued before the STOP is not delivered', async () => {
    const number = '+15550101008'
    // A consenting subscriber of hub X (subscribe keyword: active, confirmed, verified channel).
    await webhook(HUB_X, 'JOIN', number)
    expect((await subscriberFor(HUB_X, number))!.status).toBe('active')

    const blast = await services.blasts.createBlast({
      hubId: HUB_X, name: 'weekly', content: { text: 'hello' }, targetChannels: ['sms'], createdBy: 'test',
    })
    // What `send()` does to it; called directly because send()'s daily-limit query
    // binds a Date that postgres-js under Node refuses (Bun SQL in production does not).
    await fresh.db.update(schema.blasts).set({ status: 'sending', sentAt: new Date() }).where(eq(schema.blasts.id, blast.id))
    expect(await services.blasts.expandBlast(blast.id)).toBeGreaterThanOrEqual(1)
    const subscriberId = (await subscriberFor(HUB_X, number))!.id
    const [queued] = (await services.blasts.getDeliveries(blast.id)).deliveries.filter((d) => d.subscriberId === subscriberId)
    expect(queued!.status).toBe('pending')

    // The STOP arrives after the delivery was queued, through hub Y's webhook — the
    // same sender identity. Hub X's subscriber row is untouched, so only the
    // suppression record stands between the queue and the person.
    await webhook(HUB_Y, 'STOP', number)
    expect((await subscriberFor(HUB_X, number))!.status).toBe('active')

    const providerSend = vi.fn().mockResolvedValue({ success: true, externalId: 'SM-blast' })
    await processBlastBatch({
      blastsService: services.blasts,
      messagingConfigService: services.messagingConfig,
      resolveAdapter: async () => guardOutbound(
        { channelType: 'sms', sendMessage: providerSend, sendMediaMessage: providerSend } as unknown as MessagingAdapter,
        services.messagingSuppression,
      ),
      resolveIdentifier: (id) => services.blasts.resolveSubscriberIdentifier(id),
    }, blast.id, HUB_X)

    expect(providerSend).not.toHaveBeenCalled()
    const [after] = (await services.blasts.getDeliveries(blast.id)).deliveries.filter((d) => d.id === queued!.id)
    expect(after).toMatchObject({ status: 'opted_out', error: SUPPRESSED_SEND_ERROR })
  })
})

describe("a provider's response body never reaches storage (#4260)", () => {
  /** Stands for anything a provider might quote back. */
  const MARKER = 'QUOTED-BY-PROVIDER'
  const realFetch = globalThis.fetch
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
  const providerAnswers = (respond: () => Response) => {
    globalThis.fetch = (async () => respond()) as unknown as typeof fetch
  }
  afterEach(() => {
    globalThis.fetch = realFetch
    inboundAdapter = null
  })

  /** A real Twilio adapter whose every send is refused with a body that quotes the marker. */
  const refusingTwilio = () => {
    providerAnswers(() => answer(400, { code: 21211, message: MARKER, more_info: MARKER, status: 400 }))
    return new TwilioSMSAdapter('AC-test', 'token', '+15551234567')
  }

  /** Posts a Twilio status callback to the router, through the real adapter's parser. */
  async function failureReceipt(externalId: string): Promise<void> {
    const adapter = new TwilioSMSAdapter('AC-test', 'token', '+15551234567')
    adapter.validateWebhook = async () => true
    adapter.deliveryTarget = async () => ({})
    inboundAdapter = adapter
    const { default: messaging } = await import('../../messaging/router')
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('services', services)
      c.env = { ADMIN_DECRYPTION_PUBKEY, HMAC_SECRET, SERVER_KEK, BAN_HASH_KEY, MESSAGING_HASH_KEY } as unknown as AppEnv['Bindings']
      await next()
    })
    app.route('/api/messaging', messaging)
    // The router correlates a receipt with blast deliveries after it answers.
    const afterResponse: Promise<unknown>[] = []
    const res = await app.request('/api/messaging/sms/webhook', {
      method: 'POST',
      body: new URLSearchParams({ MessageSid: externalId, MessageStatus: 'undelivered', ErrorCode: '30003', ErrorMessage: MARKER }),
    }, undefined, {
      waitUntil: (task: Promise<unknown>) => { afterResponse.push(task) },
      passThroughOnException: () => {},
      props: {},
    })
    expect(res.status, await res.clone().text()).toBe(200)
    await Promise.all(afterResponse)
  }

  async function sendingBlast(sender: string): Promise<{ blastId: string; deliveryId: string }> {
    await webhook(HUB_X, 'JOIN', sender)
    const blast = await services.blasts.createBlast({
      hubId: HUB_X, name: sender, content: { text: 'hello' }, targetChannels: ['sms'], createdBy: 'test',
    })
    await fresh.db.update(schema.blasts).set({ status: 'sending', sentAt: new Date() }).where(eq(schema.blasts.id, blast.id))
    await services.blasts.expandBlast(blast.id)
    const [subscriber] = await fresh.db.select().from(schema.subscribers).where(and(
      eq(schema.subscribers.hubId, HUB_X),
      eq(schema.subscribers.identifierHash, messagingContactHash(sender, HUB_X, MESSAGING_HASH_KEY)),
    ))
    const delivery = (await services.blasts.getDeliveries(blast.id)).deliveries.find((d) => d.subscriberId === subscriber!.id)!
    return { blastId: blast.id, deliveryId: delivery.id }
  }

  const deliveryRow = async (id: string) =>
    (await fresh.db.select().from(schema.blastDeliveries).where(eq(schema.blastDeliveries.id, id)))[0]!

  it('a refused blast delivery, then a failure receipt for one that was accepted', async () => {
    const refused = await sendingBlast('+15550101111')
    await processBlastBatch({
      blastsService: services.blasts,
      messagingConfigService: services.messagingConfig,
      resolveAdapter: async () => refusingTwilio(),
      resolveIdentifier: (id) => services.blasts.resolveSubscriberIdentifier(id),
    }, refused.blastId, HUB_X)
    expect((await deliveryRow(refused.deliveryId)).error).toBe('provider-rejected:21211')

    // Unique per run: the router remembers a delivery it has seen.
    const sid = `SM-${crypto.randomUUID()}`
    await services.blasts.markDeliverySent(refused.deliveryId, sid)
    await failureReceipt(sid)
    expect((await deliveryRow(refused.deliveryId)).error).toBe('delivery-failed:30003')

    expect(await dumpDatabase()).not.toContain(MARKER)
  })

  it('a failure receipt for a conversation reply', async () => {
    await webhook(HUB_A, 'need help', '+15550101222')
    const [conversation] = await fresh.db.select().from(schema.conversations)
      .where(eq(schema.conversations.contactIdentifierHash, messagingContactHash('+15550101222', HUB_A, MESSAGING_HASH_KEY)))
    const sid = `SM-${crypto.randomUUID()}`
    const message = await services.conversations.addMessage({
      conversationId: conversation!.id,
      direction: 'outbound',
      authorPubkey: 'a'.repeat(64),
      externalId: sid,
      status: 'sent',
      content: { format: CRYPTO_FORMAT_V2, plaintext: 'on my way' },
    })

    await failureReceipt(sid)

    const [row] = await fresh.db.select().from(schema.messages).where(eq(schema.messages.id, message.id))
    expect(row).toMatchObject({ status: 'failed', failureReason: 'delivery-failed:30003' })
    expect(await dumpDatabase()).not.toContain(MARKER)
  })

  it('a refused Signal send in the retry queue', async () => {
    providerAnswers(() => answer(500, { error: MARKER }))
    const queue = new SignalMessageQueue(fresh.db, HMAC_SECRET, SERVER_KEK)
    const id = await queue.enqueue({
      hubId: HUB_A, conversationId: 'conv-4260', recipientIdentifier: '+15550101333', body: 'hello',
    })

    await drainSignalQueue({
      queue,
      resolveSignalAdapter: async () => new SignalAdapter({
        bridgeUrl: 'http://bridge.internal', bridgeApiKey: 'k', webhookSecret: 's', registeredNumber: '+15551234567',
      }),
    })

    const [row] = await fresh.db.select().from(schema.signalMessageQueue).where(eq(schema.signalMessageQueue.id, id))
    expect(row!.lastError).toBe('provider-rejected:500')
    expect(await dumpDatabase()).not.toContain(MARKER)
  })
})
