/**
 * #1034 / #1035: on a wizard-bootstrapped deployment, the setup admin reads
 * the hub's inbound messages from the first one, and nobody else's key is
 * involved.
 *
 * The deployment here has NO `ADMIN_PUBKEY` and NO `ADMIN_DECRYPTION_PUBKEY`,
 * the state the in-app setup wizard leaves. Before #1034, every inbound message
 * on such a deployment was sealed to the unset env key: stored with no content
 * behind a 200, readable by nobody, while the provider believed it delivered.
 *
 * Since #2961 an inbound message is a thread sealed to the hub's reader groups
 * (wire §2.7): `admins` and the channel's responders. The setup admin's app
 * creates those groups and grants their epochs, which the fixture plays through
 * the crate's own client keyring (`DevFixtureService.ensureReaderGroups`). Every
 * "can read" below is the admin device's own keyring opening the stored message.
 *
 * Real PostgreSQL, the real `/api/setup/complete` and `/api/messaging/:channel/
 * webhook` handlers, the real services, the real replay guard. Only the
 * provider adapter is a stand-in.
 *
 * Needs DATABASE_URL. The suite migrates its own database from it and drops it
 * on teardown, because the wizard reads "the hubs" of the deployment.
 * MUST run under `bun test` (bun:ffi, the crate).
 */
import '../../db/pg-array-patch'
import { afterAll, beforeAll, describe, expect, it, mock, vi } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import postgres from 'postgres'
import { and, eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import { v2ServerCallJson } from '@llamenos/crypto/ffi'
import { ADMINS_GROUP, RESPONDER_GROUPS, messageDocRef } from '@protocol/schemas/sealed'
import type { ChainHead } from '@protocol/schemas/hub-chain'
import type { AppEnv } from '../../types'
import * as schema from '../../db/schema'
import type { MessagingAdapter, IncomingMessage } from '../../messaging/adapter'
import { closeDatabase, createDatabase, databaseOptionsFromEnv, openDatabase, type Database } from '../../db'
import { createServices, type Services } from '../../services'
import { appendValidatedSigchainLink } from '../../services/crypto-keys'
import { assignChannel } from '../../services/hub-numbers'
import * as serviceFactories from '../../lib/service-factories'
import { createSigchainLinkMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'
import { founding } from '../helpers/founder'
import { requireDatabaseUrl } from '../helpers/database-url'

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

// A wizard deployment: no ADMIN_PUBKEY, no ADMIN_DECRYPTION_PUBKEY.
const ENV = {
  ENVIRONMENT: 'test',
  HMAC_SECRET: 'a'.repeat(64),
  SERVER_KEK: 'c'.repeat(64),
  MESSAGING_HASH_KEY: 'f'.repeat(64),
  HOTLINE_NAME: 'Day One',
}

const DB_NAME = `wizard_hub_admin_reader_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
let db: Database
let services: Services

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
  db = openDatabase(urlFor(DB_NAME), databaseOptionsFromEnv())
  services = createServices(db, { hmacSecret: ENV.HMAC_SECRET, serverKek: ENV.SERVER_KEK, messagingHashKey: ENV.MESSAGING_HASH_KEY, env: { ENVIRONMENT: 'test' } })
  services.incidents.setNotifier({ async relay() {}, async interrupt() {} })
}, 180_000)

afterAll(async () => {
  inboundAdapter = null
  await closeDatabase(db)
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  } finally {
    await admin.end()
  }
}, 60_000)

/**
 * A person with one device: an Ed25519 identity (which can found a hub, #2963),
 * the device's X25519 and X-Wing keys on its user chain, and that device's
 * format-2 keyring in the crate.
 */
class Person {
  readonly signingSeed = randomBytes(32)
  readonly encryptionSeed = randomBytes(32)
  readonly kemSeed = randomBytes(32)
  readonly pubkey = bytesToHex(ed25519.getPublicKey(this.signingSeed))
  readonly devicePubkey = bytesToHex(x25519.getPublicKey(this.encryptionSeed))
  head: ChainHead | null = null
  private snapshot: unknown = { hubs: [] }

  get seedHex(): string { return bytesToHex(this.signingSeed) }

  /** The `users` row and the one-device user chain a client uploads (`user_init`). */
  async enrol(name: string, roles: string[] = []): Promise<void> {
    await db.insert(schema.users).values({ pubkey: this.pubkey, roles })
    const payloadJson = userInitPayloadMock(
      this.signingSeed, `${name}-dev`, this.devicePubkey, bytesToHex(ml_kem768_x25519.keygen(this.kemSeed).publicKey),
    )
    const timestamp = new Date().toISOString()
    const link = createSigchainLinkMock(this.signingSeed, crypto.randomUUID(), `${name}-dev`, 1, null, timestamp, payloadJson)
    await db.transaction(tx => appendValidatedSigchainLink(tx, this.pubkey, {
      seqNo: 1, linkType: 'genesis', payload: JSON.parse(payloadJson), signature: link.signature, prevHash: null,
      hash: link.entryHash, signerDeviceId: link.signerDeviceId, signerPubkey: link.signerPubkey, timestamp,
    }))
    this.head = { seq: 1, hash: link.entryHash }
  }

  /** What the desktop does on unlock: register this device's X25519 key. */
  async registerDevice(): Promise<void> {
    await db.insert(schema.devices).values({ pubkey: this.pubkey, platform: 'desktop', x25519Pubkey: this.devicePubkey })
  }

  private call<T>(op: string, request: Record<string, unknown>): T {
    const step = JSON.parse(v2ServerCallJson(JSON.stringify({
      op: 'mockClientCall',
      device: { signingSeed: this.seedHex, encryptionSeed: bytesToHex(this.encryptionSeed), kemSeed: bytesToHex(this.kemSeed) },
      user: this.pubkey,
      snapshot: this.snapshot,
      request: { op, ...request },
    }))) as { answer?: T; error?: string; snapshot: unknown }
    this.snapshot = step.snapshot
    if (step.error !== undefined) throw new Error(step.error)
    return step.answer as T
  }

  /**
   * Open a stored message as this device's app does: load the hub's chain, adopt
   * its grants and the thread's generations, then open the `message` tier.
   * `null` when this device holds nothing that opens it.
   */
  async read(hubId: string, row: { id: string; conversationId: string; cryptoFormat: number; encryptedContent: string; headers: unknown }): Promise<string | null> {
    this.call('loadHub', { chain: await services.groupKeys.chainInput(db, hubId) })
    this.call('adoptGrants', { hub: hubId, grants: await services.groupKeys.grantsFor(hubId, this.pubkey) })
    for (const generation of await services.groupKeys.generations(row.conversationId)) {
      try {
        this.call('adoptThread', { hub: hubId, generation })
      } catch (err) {
        if (!(err instanceof Error) || !err.message.startsWith('no_held_epoch')) throw err
      }
    }
    try {
      const { plaintextHex } = this.call<{ plaintextHex: string }>('openTier', {
        format: row.cryptoFormat, doc: messageDocRef(hubId, row.conversationId, row.id), tier: 'message', blob: row.encryptedContent, headers: row.headers,
      })
      return Buffer.from(plaintextHex, 'hex').toString()
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('no_held_epoch')) return null
      throw err
    }
  }
}

async function completeSetup(admin: Person) {
  // The wizard's device signs the default hub's genesis (#2963), naming the
  // admin's user-chain head.
  const hub = founding({ seedHex: admin.seedHex, pubkey: admin.pubkey }, admin.head!)
  const { default: setup } = await import('../../routes/setup')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', admin.pubkey)
    c.set('permissions', ['settings:manage-setup'])
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/api/setup', setup)
  return app.request('/api/setup/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hub }),
  }, ENV)
}

let messageCounter = 0
async function inboundSms(hubId: string, body: string, externalId = `SM-wizard-${++messageCounter}-${crypto.randomUUID()}`) {
  const incoming: IncomingMessage = {
    channelType: 'sms',
    externalId,
    senderIdentifier: '+15550170000',
    body,
    timestamp: new Date().toISOString(),
  }
  inboundAdapter = {
    validateWebhook: vi.fn(async () => true),
    deliveryTarget: vi.fn(async () => ({})),
    parseIncomingMessage: vi.fn(async () => incoming),
  } as unknown as MessagingAdapter
  const { default: messaging } = await import('../../messaging/router')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/api/messaging', messaging)
  return app.request(`/api/messaging/sms/webhook?hub=${hubId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: externalId }),
  }, ENV)
}

async function inboundRows(hubId: string) {
  const convs = await db.select({ id: schema.conversations.id }).from(schema.conversations)
    .where(eq(schema.conversations.hubId, hubId))
  if (convs.length === 0) return []
  return db.select().from(schema.messages).where(and(
    inArray(schema.messages.conversationId, convs.map(c => c.id)),
    eq(schema.messages.direction, 'inbound'),
  ))
}

describe('the setup wizard provisions a hub admin who reads inbound messages (#1034)', () => {
  const admin = new Person()
  let enrolled = false
  let hubId: string | null = null

  async function enrolAdmin() {
    if (enrolled) return
    await admin.enrol('Setup admin', ['role-super-admin'])
    enrolled = true
  }

  /**
   * The wizard's hub: device registered, setup completed, then the admin's app
   * creates the groups a thread is sealed to and grants their epochs.
   */
  async function wizardHub(): Promise<string> {
    if (hubId) return hubId
    await enrolAdmin()
    await admin.registerDevice()
    expect((await completeSetup(admin)).status).toBe(200)
    const [hub] = (await services.hubs.getHubs()).hubs
    await services.devFixtures.ensureReaderGroups(hub!.id, admin.seedHex, [], [ADMINS_GROUP, ...RESPONDER_GROUPS])
    hubId = hub!.id
    return hubId
  }

  it('refuses to found the hub until the setup admin has registered a device key', async () => {
    await enrolAdmin()

    const refused = await completeSetup(admin)
    expect(refused.status).toBe(409)
    expect((await services.hubs.getHubs()).hubs).toEqual([])

    // What the desktop wizard does before it completes setup.
    await wizardHub()
  }, 30_000)

  it('a texter\'s first message is stored and the hub admin opens it, with no admin key in the env', async () => {
    const hub = await wizardHub()
    const res = await inboundSms(hub, 'I need help tonight')

    expect(res.status).toBe(200)
    const rows = await inboundRows(hub)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.cryptoFormat).toBe(2)
    expect(await admin.read(hub, rows[0]!)).toBe('I need help tonight')
  }, 30_000)

  it('a second admin added later is granted the admins\' epochs, and reads the thread before and after they joined', async () => {
    const hub = await wizardHub()
    const second = new Person()
    await second.enrol('Second admin')
    await second.registerDevice()
    await services.devFixtures.setMemberBundles(hub, admin.seedHex, second.pubkey, ['role-hub-admin'])
    // The admin's app grants the epochs it holds to the new member's device.
    await services.devFixtures.ensureReaderGroups(hub, admin.seedHex, [], [ADMINS_GROUP, ...RESPONDER_GROUPS])

    const res = await inboundSms(hub, 'are you still there')
    expect(res.status).toBe(200)

    const rows = await inboundRows(hub)
    const texts = await Promise.all(rows.map(r => admin.read(hub, r)))
    const before = rows[texts.indexOf('I need help tonight')]
    const after = rows[texts.indexOf('are you still there')]
    expect(before).toBeDefined()
    expect(after).toBeDefined()
    expect(await second.read(hub, after!)).toBe('are you still there')
    // A thread is sealed to the hub's groups, not to the devices of the moment
    // (#2961): joining `admins` grants its epoch, and with it the thread's
    // history. Removal is what takes access away, by rotating the group.
    expect(await second.read(hub, before!)).toBe('I need help tonight')
  }, 30_000)
})

describe('an inbound message nobody in the hub can read is refused, never dropped (#1034)', () => {
  it('answers 503, writes nothing, and leaves the replay slot unclaimed so a redelivery is processed', async () => {
    // A hub founded on a signed chain whose admin's app has created no reader group yet.
    const founder = new Person()
    await founder.enrol('Founder')
    await founder.registerDevice()
    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    await services.devFixtures.foundHub(
      { id, name: id, slug: id, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
      founder.seedHex,
    )
    expect((await services.groupKeys.currentEpochs(id)).groups).toEqual([])
    // With the wizard's hub active too, a delivery reaches this hub only once the
    // instance administrator gives it the channel (#3954).
    await assignChannel(db, 'sms', id)

    const externalId = `SM-no-reader-${crypto.randomUUID()}`
    const res = await inboundSms(id, 'please answer', externalId)

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('60')
    // Not a contentless record behind a 200: no conversation stub, no row.
    expect(await db.select().from(schema.conversations).where(eq(schema.conversations.hubId, id))).toEqual([])
    // The provider's redelivery of the SAME message is processed again, not
    // answered by the replay guard as a duplicate 200.
    const redelivered = await inboundSms(id, 'please answer', externalId)
    expect(redelivered.status).toBe(503)
  }, 30_000)
})
