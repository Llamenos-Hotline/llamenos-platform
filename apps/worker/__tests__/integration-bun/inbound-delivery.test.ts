/**
 * An inbound message is stored exactly once, in the hub its channel or receiving
 * number was given to (#3938, #3954), whichever hub's webhook URL it arrives at.
 *
 * MUST run under `bun test` (see admin-definition.test.ts). Requires postgres at
 * DATABASE_URL with migrations applied and the Rust crypto library.
 *
 * Everything is real except where the channel settings are read from: the
 * messaging router, the channel adapters and their signature checks, the
 * services, and PostgreSQL. A store that fails is made to fail by the database
 * itself (a trigger), so the test holds whichever statement the code runs last.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import '../../db/pg-array-patch'
import { threadReadersFor, type GroupRef } from '@protocol/schemas/sealed'
import { HMAC_MESSAGING_CONTACT_PREFIX, LABEL_MESSAGING_CONTACT_HUB_KEY } from '@shared/crypto-labels'
import type { MessagingChannelType, MessagingConfig, TelephonyProviderConfig } from '@shared/types'
import type { AppEnv } from '../../types'
import { createDatabase } from '../../db'
import { channelAssignments, conversations, hubs, messages, messagingSuppressionIdentifiers, messagingSuppressions, sigchainLinks, users, webhookNonces } from '../../db/schema'
import messaging from '../../messaging/router'
import { createServices } from '../../services'
import { assignChannel, assignNumber, replaceAssignedChannels, replaceDeclaredNumbers } from '../../services/hub-numbers'
import { requireDatabaseUrl } from '../helpers/database-url'
import { foundThreadHub, insertHubFounder } from '../helpers/hub-founder'
import { allTables, tablesHolding } from '../helpers/tables-holding'

const db = createDatabase(requireDatabaseUrl())
const services = createServices(db, {
  hmacSecret: 'a'.repeat(64),
  serverKek: 'b'.repeat(64),
  messagingHashKey: 'f'.repeat(64),
  env: { ENVIRONMENT: 'test' },
})

const SECRET = 'inbound-delivery-secret'
const BASE = 'https://hotline.example'
const suite = randomBytes(5).toString('hex')
const FAIL_TRIGGER = `fail_store_${suite}`
const HOLD_TRIGGER = `hold_store_${suite}`
/** The advisory lock a held store waits on; the suite id is 40 bits, and a lock key is 64. */
const HOLD_LOCK = Number.parseInt(suite, 16)

/** The deployment's channel settings, held here instead of in the shared settings row. */
let provider: TelephonyProviderConfig
const messagingConfig = {
  enabledChannels: ['sms', 'whatsapp', 'signal', 'telegram', 'rcs'],
  sms: { enabled: true },
  whatsapp: {
    integrationMode: 'direct', phoneNumberId: 'pn-1', businessAccountId: 'ba-1', accessToken: 't', appSecret: SECRET, verifyToken: 'v',
  },
  signal: { bridgeUrl: 'http://127.0.0.1:1', bridgeApiKey: 'k', webhookSecret: SECRET, registeredNumber: '+15550000000' },
  telegram: { enabled: true, botToken: '1:t', webhookSecret: SECRET },
  rcs: { agentId: 'agent', serviceAccountKey: '{}', webhookSecret: SECRET, fallbackToSms: false },
} as unknown as MessagingConfig
services.messagingConfig.getMessagingConfig = async () => messagingConfig
services.providerConfig.getPlatformTelephonyCredentials = async () => provider

const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  c.set('services', services)
  c.env = { MESSAGING_HASH_KEY: 'f'.repeat(64), HMAC_SECRET: 'a'.repeat(64), WEBHOOK_BASE_URL: BASE } as unknown as AppEnv['Bindings']
  await next()
})
app.route('/api/messaging', messaging)

// ── Hubs ────────────────────────────────────────────────────────────

const createdHubs: string[] = []
const createdUsers: string[] = []
let counter = 0

/**
 * A hub with the reader groups a thread is sealed to, or without them (`readers: false`),
 * given `numbers` on the deployment's provider account as the instance administrator gives them.
 */
async function makeHub(options: { numbers?: string[]; channels?: Record<string, boolean>; readers?: boolean; groups?: readonly GroupRef[] } = {}): Promise<string> {
  const id = `hub-3938-${suite}-${counter++}`
  const at = new Date().toISOString()
  const hub = { id, name: id, slug: id, status: 'active' as const, timezone: 'UTC', createdBy: 'a'.repeat(64), createdAt: at, updatedAt: at }
  if (options.readers === false) {
    const founder = await insertHubFounder(db)
    createdUsers.push(founder.pubkey)
    await services.hubs.createHubWithoutChain(hub, founder)
  } else {
    createdUsers.push((await foundThreadHub(db, services.devFixtures, hub, options.groups)).pubkey)
  }
  createdHubs.push(id)
  if (options.numbers) await replaceDeclaredNumbers(db, id, options.numbers, 'platform')
  if (options.channels) await services.hubSettings.updateHubSettings(id, { channels: options.channels })
  return id
}

const removeHubs = async (): Promise<void> => {
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs.splice(0)))
}

// ── Deliveries, as each adapter authenticates them today (#3935) ────

type Transport = 'twilio' | 'plivo' | 'vonage' | 'whatsapp' | 'signal' | 'telegram' | 'rcs'
const CHANNEL: Record<Transport, MessagingChannelType> = {
  twilio: 'sms', plivo: 'sms', vonage: 'sms', whatsapp: 'whatsapp', signal: 'signal', telegram: 'telegram', rcs: 'rcs',
}

interface Delivery {
  transport: Transport
  headers: Record<string, string>
  body: string
}

interface MessageFields {
  /** The hub whose webhook URL the provider was told, which Twilio and Plivo sign. */
  hubId: string
  /** The address the message was sent to. */
  to: string
  id?: string
  from?: string
  text?: string
}

const JSON_TYPE = { 'Content-Type': 'application/json' }
const FORM_TYPE = { 'Content-Type': 'application/x-www-form-urlencoded' }
const hookPath = (transport: Transport, hubId: string) => `/api/messaging/${CHANNEL[transport]}/webhook?hub=${hubId}`
const randomDigits = (n: number) => Array.from(randomBytes(n), (b) => String(b % 10)).join('')

function delivery(transport: Transport, { hubId, to, id = randomDigits(9), from = `1555${randomDigits(7)}`, text = 'I need help' }: MessageFields): Delivery {
  const now = Date.now()
  const formData = (params: URLSearchParams) => [...params.entries()].sort().map(([k, v]) => k + v).join('')
  switch (transport) {
    case 'twilio': {
      const params = new URLSearchParams({ MessageSid: `SM${id}`, From: `+${from}`, To: to, Body: text, NumMedia: '0' })
      const signature = createHmac('sha1', SECRET).update(BASE + hookPath(transport, hubId) + formData(params)).digest('base64')
      return { transport, body: params.toString(), headers: { ...FORM_TYPE, 'X-Twilio-Signature': signature } }
    }
    case 'plivo': {
      // Plivo writes numbers without a leading "+".
      const params = new URLSearchParams({ MessageUUID: id, From: from, To: to.slice(1), Text: text, Type: 'sms' })
      // V3: the URL with its query, `.`, the sorted POST params, `.`, the nonce.
      const signature = createHmac('sha256', SECRET).update(`${BASE}${hookPath(transport, hubId)}.${formData(params)}.nonce`).digest('base64')
      return { transport, body: params.toString(), headers: { ...FORM_TYPE, 'X-Plivo-Signature-V3': signature, 'X-Plivo-Signature-V3-Nonce': 'nonce' } }
    }
    case 'vonage': {
      // SMS API: `sig` over the other params, sorted, as `&name=value` with `&` and `=` in values replaced.
      const params: Record<string, string> = {
        msisdn: from, to: to.slice(1), text, messageId: id, type: 'text',
        timestamp: String(Math.floor(now / 1000)), nonce: randomDigits(12),
      }
      const canonical = Object.keys(params).sort().map((name) => `&${name}=${params[name].replace(/[&=]/g, '_')}`).join('')
      return { transport, headers: JSON_TYPE, body: JSON.stringify({ ...params, sig: createHmac('sha256', SECRET).update(canonical).digest('hex') }) }
    }
    case 'whatsapp': {
      const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ id: 'ba-1', changes: [{ field: 'messages', value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: to.slice(1), phone_number_id: 'pn-1' },
          messages: [{ from, id: `wamid.${id}`, timestamp: String(Math.floor(now / 1000)), type: 'text', text: { body: text } }],
        } }] }],
      })
      return { transport, body, headers: { ...JSON_TYPE, 'X-Hub-Signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` } }
    }
    case 'signal':
      // signal-cli-rest-api posts signal-cli's JSON-RPC line; the secret is the password in its webhook URL.
      return {
        transport,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: {
          account: to,
          envelope: { source: `+${from}`, sourceNumber: `+${from}`, timestamp: Number(id), dataMessage: { timestamp: Number(id), message: text } },
        } }),
        headers: { ...JSON_TYPE, Authorization: `Basic ${Buffer.from(`signal:${SECRET}`).toString('base64')}` },
      }
    case 'telegram':
      return {
        transport,
        body: JSON.stringify({
          update_id: Number(randomDigits(9)),
          message: { message_id: Number(id), from: { id: Number(from), is_bot: false, first_name: 'C' }, chat: { id: Number(from), type: 'private' }, date: Math.floor(now / 1000), text },
        }),
        headers: { ...JSON_TYPE, 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      }
    case 'rcs': {
      // Google RBM: a Pub/Sub push, signed over the decoded data with the webhook's client token.
      const event = JSON.stringify({ senderPhoneNumber: `+${from}`, agentId: 'agent', messageId: id, text, sendTime: new Date(now).toISOString() })
      return {
        transport,
        body: JSON.stringify({ message: { data: Buffer.from(event).toString('base64') } }),
        headers: { ...JSON_TYPE, 'X-Goog-Signature': createHmac('sha512', SECRET).update(event).digest('base64') },
      }
    }
  }
}

function send({ transport, headers, body }: Delivery, hubId: string): Promise<Response> {
  if (transport === 'plivo') provider = { type: 'plivo', authId: 'MA', authToken: SECRET, phoneNumber: '+15550009999' }
  else if (transport === 'vonage') provider = { type: 'vonage', apiKey: 'k', apiSecret: 'api-secret', signatureSecret: SECRET, phoneNumber: '+15550009999' }
  else provider = { type: 'twilio', accountSid: 'AC', authToken: SECRET, phoneNumber: '+15550009999' }
  return Promise.resolve(app.request(hookPath(transport, hubId), { method: 'POST', headers, body }))
}

// ── What is stored ──────────────────────────────────────────────────

const conversationsOf = (hubId: string) => db.select().from(conversations).where(eq(conversations.hubId, hubId))
const messagesOf = (hubId: string) =>
  db.select({ id: messages.id }).from(messages).innerJoin(conversations, eq(messages.conversationId, conversations.id)).where(eq(conversations.hubId, hubId))

async function dropHold(): Promise<void> {
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${HOLD_TRIGGER} ON messages`))
  await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${HOLD_TRIGGER}()`))
}

/** Make PostgreSQL refuse the next messages of `hubId`, or stop refusing them. */
async function failStore(hubId: string | null): Promise<void> {
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${FAIL_TRIGGER} ON messages`))
  await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${FAIL_TRIGGER}()`))
  if (hubId === null) return
  await db.execute(sql.raw(`CREATE FUNCTION ${FAIL_TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND hub_id = '${hubId}') THEN
      RAISE EXCEPTION 'injected store failure';
    END IF;
    RETURN NEW;
  END $$`))
  await db.execute(sql.raw(`CREATE TRIGGER ${FAIL_TRIGGER} BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION ${FAIL_TRIGGER}()`))
}

/**
 * Make a message of `hubId` wait, as it is stored, for an advisory lock the test holds — and hold it
 * until `release()`. The delivery being stored has claimed its replay slot by then and has not committed.
 */
async function holdStore(hubId: string): Promise<{ release: () => Promise<void> }> {
  await db.execute(sql.raw(`CREATE FUNCTION ${HOLD_TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND hub_id = '${hubId}') THEN
      PERFORM pg_advisory_xact_lock(${HOLD_LOCK});
    END IF;
    RETURN NEW;
  END $$`))
  await db.execute(sql.raw(`CREATE TRIGGER ${HOLD_TRIGGER} BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION ${HOLD_TRIGGER}()`))
  let held!: () => void
  let letGo!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const release = new Promise<void>((resolve) => { letGo = resolve })
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${HOLD_LOCK})`)
    held()
    await release
  })
  await holding
  return { release: async () => { letGo(); await holder } }
}

/**
 * Return once a backend of this database waits on a lock of `kind`: an `advisory` lock, or a
 * `transactionid` (another transaction's commit, which is what a duplicate claim waits for). A round trip
 * to PostgreSQL per look and no pause between them; the bound only stops a test whose wait never comes
 * from spinning on after it has failed.
 */
async function untilWaitingOn(kind: 'advisory' | 'transactionid'): Promise<void> {
  for (let looks = 0; looks < 50_000; looks++) {
    const [row] = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = ${kind}`)
    if (row!.n > 0) return
  }
  throw new Error(`nothing came to wait on a ${kind} lock`)
}

const TRANSPORTS = Object.keys(CHANNEL) as Transport[]
/** The groups a message on this transport's channel is sealed to: all a hub that stores it needs founded. */
const readersOf = (transport: Transport) => threadReadersFor(CHANNEL[transport], null)
const uniqueNumber = () => `+1555${randomDigits(7)}`

/** A Telegram bot and an RCS agent have no number, so the channel itself is assigned to a hub. */
const numberless = (channel: MessagingChannelType) => channel === 'telegram' || channel === 'rcs'

/**
 * A hub an instance administrator gave everything: the receiving number, and the channels that have none.
 * It keeps every reader group, or only `groups` for a test whose messages are all on one channel.
 */
async function owningHub(groups?: readonly GroupRef[]): Promise<{ hubId: string; number: string }> {
  const number = uniqueNumber()
  const hubId = await makeHub({ numbers: [number], channels: { sms: true, whatsapp: true, signal: true, telegram: true, rcs: true }, groups })
  await replaceAssignedChannels(db, hubId, ['telegram', 'rcs'])
  return { hubId, number }
}

beforeEach(async () => {
  await failStore(null)
  await dropHold()
  await db.delete(channelAssignments)
})
afterAll(async () => {
  await failStore(null)
  await dropHold()
  await removeHubs()
  // The founders' signed user chains go before their accounts, which they reference.
  await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
  await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

describe('a message whose store fails', () => {
  it.each(TRANSPORTS)('%s: is stored exactly once when the provider retries', async (transport) => {
    const { hubId, number } = await owningHub()
    const message = delivery(transport, { hubId, to: number })

    await failStore(hubId)
    expect((await send(message, hubId)).status).toBe(500)
    expect(await conversationsOf(hubId)).toEqual([])

    await failStore(null)
    const retry = await send(message, hubId)
    expect(retry.status).toBe(200)
    expect(await retry.text()).toBe('{"ok":true}')
    expect(await messagesOf(hubId)).toHaveLength(1)

    expect(await (await send(message, hubId)).text()).toBe('OK')
    expect(await messagesOf(hubId)).toHaveLength(1)
    await removeHubs()
  })
})

describe('a START', () => {
  /** A sender of `hubId` who has opted out, and their START. */
  async function optedOut(hubId: string, number: string) {
    const from = `1555${randomDigits(7)}`
    await services.messagingSuppression.suppress({ channel: 'whatsapp', identifiers: [from] })
    return { start: delivery('whatsapp', { hubId, to: number, from, text: 'START' }), suppressed: () => services.messagingSuppression.isSuppressed('whatsapp', [from]) }
  }

  it('whose store fails lifts nothing, and the retry lifts the opt-out', async () => {
    const { hubId, number } = await owningHub()
    const { start, suppressed } = await optedOut(hubId, number)

    await failStore(hubId)
    expect((await send(start, hubId)).status).toBe(500)
    expect(await suppressed()).toBe(true)

    await failStore(null)
    expect((await send(start, hubId)).status).toBe(200)
    expect(await suppressed()).toBe(false)
    await removeHubs()
  })

  it('no reader of the hub can open is refused, lifts nothing, and is processed again when redelivered (#1034)', async () => {
    const number = uniqueNumber()
    const hubId = await makeHub({ numbers: [number], channels: { whatsapp: true }, readers: false })
    const { start, suppressed } = await optedOut(hubId, number)

    for (const attempt of ['first', 'redelivered']) {
      expect((await send(start, hubId)).status, attempt).toBe(503)
      expect(await suppressed(), attempt).toBe(true)
    }
    expect(await conversationsOf(hubId)).toEqual([])
    await removeHubs()
  })
})

describe('identical deliveries', () => {
  // Founding the hub is the dearest step of these tests, and it is the part that grows with a busy
  // machine; a delivery itself takes tens of milliseconds. A hub with the groups this channel's
  // messages are sealed to is all they need.
  it.each(TRANSPORTS)('%s: at the same moment store one message', async (transport) => {
    const { hubId, number } = await owningHub(readersOf(transport))
    const message = delivery(transport, { hubId, to: number })

    const answers = await Promise.all(Array.from({ length: 4 }, () => send(message, hubId)))
    const bodies = (await Promise.all(answers.map((a) => a.text()))).sort()

    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200])
    expect(bodies).toEqual(['OK', 'OK', 'OK', '{"ok":true}'])
    expect(await conversationsOf(hubId)).toHaveLength(1)
    expect(await messagesOf(hubId)).toHaveLength(1)
    await removeHubs()
  })

  // The first of two identical deliveries is held while it stores, and the second reaches its claim
  // meanwhile. The second has nothing to do but wait for the first's commit: it must answer once the first
  // has committed, not before (it would store a copy) and not after some timeout of its own. Nothing
  // here waits on the clock — PostgreSQL says when the second is waiting, and the test says when the
  // first may go on.
  it.each(TRANSPORTS)('%s: a copy that arrives while the first is being stored answers when the first commits', async (transport) => {
    const { hubId, number } = await owningHub(readersOf(transport))
    const message = delivery(transport, { hubId, to: number })
    const hold = await holdStore(hubId)

    const first = send(message, hubId)
    // The first is in its store: it is the one waiting on the lock the test holds, so it has claimed the slot.
    await untilWaitingOn('advisory')
    const second = send(message, hubId)
    await untilWaitingOn('transactionid')
    expect(await messagesOf(hubId)).toEqual([])

    await hold.release()
    const answers = await Promise.all([first, second])

    expect(answers.map((a) => a.status)).toEqual([200, 200])
    expect((await Promise.all(answers.map((a) => a.text()))).sort()).toEqual(['OK', '{"ok":true}'])
    expect(await conversationsOf(hubId)).toHaveLength(1)
    expect(await messagesOf(hubId)).toHaveLength(1)
    await dropHold()
    await removeHubs()
  })

  it('after the replay window: change nothing, and do not reopen a closed conversation', async () => {
    const { hubId, number } = await owningHub()
    const message = delivery('whatsapp', { hubId, to: number })
    expect((await send(message, hubId)).status).toBe(200)
    const [stored] = await conversationsOf(hubId)
    await db.update(conversations).set({ status: 'closed' }).where(eq(conversations.id, stored!.id))
    await db.delete(webhookNonces).where(eq(webhookNonces.provider, 'whatsapp'))

    const again = await send(message, hubId)

    expect(again.status).toBe(200)
    expect(await again.text()).toBe('OK')
    const [after, ...others] = await conversationsOf(hubId)
    expect(others).toEqual([])
    expect(after).toMatchObject({ id: stored!.id, status: 'closed', messageCount: 1 })
    expect(await messagesOf(hubId)).toHaveLength(1)
    await removeHubs()
  })

  /** The same delivery written another way, which its signature still covers. */
  const reencoded = ({ transport, headers, body }: Delivery): Delivery => ({
    transport,
    headers,
    body: transport === 'vonage'
      ? JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(body) as Record<string, string>).reverse()), null, 2)
      : new URLSearchParams([...new URLSearchParams(body)].reverse()).toString().replaceAll('+', '%20'),
  })

  // With the message gone, only the replay claim can still know the delivery.
  it.each(['twilio', 'plivo', 'vonage'] as const)('%s: a re-encoded copy is a replay', async (transport) => {
    const { hubId, number } = await owningHub()
    const message = delivery(transport, { hubId, to: number })
    const copy = reencoded(message)
    expect(copy.body).not.toBe(message.body)
    expect((await send(message, hubId)).status).toBe(200)
    const [stored] = await conversationsOf(hubId)
    await db.delete(messages).where(eq(messages.conversationId, stored!.id))

    expect(await (await send(copy, hubId)).text()).toBe('OK')

    expect(await messagesOf(hubId)).toEqual([])
    await removeHubs()
  })

  it('a replay claim outlives the span in which its delivery is accepted', async () => {
    const { hubId, number } = await owningHub()
    await db.delete(webhookNonces).where(eq(webhookNonces.provider, 'sms'))

    expect((await send(delivery('vonage', { hubId, to: number }), hubId)).status).toBe(200)

    const [claim] = await db.select().from(webhookNonces).where(eq(webhookNonces.provider, 'sms'))
    // 300 seconds of age, and 60 of clock skew on each side. A second less for the insert itself.
    expect(claim!.expiresAt.getTime() - claim!.receivedAt.getTime()).toBeGreaterThanOrEqual(419_000)
    await removeHubs()
  })

  it('a replayed START does not lift an opt-out sent after it', async () => {
    const { hubId, number } = await owningHub()
    const from = `1555${randomDigits(7)}`
    const start = delivery('whatsapp', { hubId, to: number, from, text: 'START' })
    expect((await send(start, hubId)).status).toBe(200)
    expect((await send(delivery('whatsapp', { hubId, to: number, from, text: 'STOP' }), hubId)).status).toBe(200)
    expect(await services.messagingSuppression.isSuppressed('whatsapp', [from])).toBe(true)
    await db.delete(webhookNonces).where(eq(webhookNonces.provider, 'whatsapp'))

    expect(await (await send(start, hubId)).text()).toBe('OK')

    expect(await services.messagingSuppression.isSuppressed('whatsapp', [from])).toBe(true)
    await removeHubs()
  })
})

describe('a delivery that batches several messages', () => {
  const sender = () => `1555${randomDigits(7)}`

  /** One signed Meta webhook holding these messages, as the signed single-message one holds one. */
  function batch(hubId: string, to: string, fields: Array<{ from: string; text: string }>): Delivery {
    const singles = fields.map((f) => JSON.parse(delivery('whatsapp', { hubId, to, ...f }).body) as {
      entry: [{ changes: [{ value: { messages: object[] } }] }]
    })
    const [first, ...rest] = singles
    for (const other of rest) first!.entry[0].changes[0].value.messages.push(...other.entry[0].changes[0].value.messages)
    const body = JSON.stringify(first)
    return { transport: 'whatsapp', body, headers: { ...JSON_TYPE, 'X-Hub-Signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` } }
  }

  it('at the same moment as identical copies: stores each message once', async () => {
    const { hubId, number } = await owningHub(threadReadersFor('whatsapp', null))
    const message = batch(hubId, number, [{ from: sender(), text: 'one' }, { from: sender(), text: 'two' }, { from: sender(), text: 'three' }])

    const answers = await Promise.all(Array.from({ length: 4 }, () => send(message, hubId)))

    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200])
    expect(await conversationsOf(hubId)).toHaveLength(3)
    expect(await messagesOf(hubId)).toHaveLength(3)
    await removeHubs()
  })

  it('files an opt-out that is not its first message', async () => {
    const { hubId, number } = await owningHub()
    const stopper = sender()

    expect((await send(batch(hubId, number, [{ from: sender(), text: 'hello' }, { from: stopper, text: 'STOP' }]), hubId)).status).toBe(200)

    expect(await services.messagingSuppression.isSuppressed('whatsapp', [stopper])).toBe(true)
    await removeHubs()
  })

  it('files an opt-out that is not its first message, even while no hub has the channel', async () => {
    const hubId = await makeHub()
    await makeHub()
    const stopper = sender()

    expect((await send(batch(hubId, uniqueNumber(), [{ from: sender(), text: 'hello' }, { from: stopper, text: 'STOP' }]), hubId)).status).toBe(503)

    expect(await services.messagingSuppression.isSuppressed('whatsapp', [stopper])).toBe(true)
    await db.delete(messagingSuppressions).where(eq(messagingSuppressions.channel, 'whatsapp'))
    await removeHubs()
  })
})

describe('different messages that share a provider id', () => {
  // Telegram numbers messages per chat and Signal by millisecond, so two people's
  // messages can carry the same id. Neither is a duplicate of the other.
  it.each(['telegram', 'signal'] as const)('%s: two senders are both stored', async (transport) => {
    const { hubId, number } = await owningHub()
    const id = randomDigits(9)
    for (const text of ['first person', 'second person']) {
      expect((await send(delivery(transport, { hubId, to: number, id, text }), hubId)).status).toBe(200)
    }
    expect(await conversationsOf(hubId)).toHaveLength(2)
    expect(await messagesOf(hubId)).toHaveLength(2)
    await removeHubs()
  })

  it('telegram: an edited message is stored beside the original', async () => {
    const { hubId, number } = await owningHub()
    const original = delivery('telegram', { hubId, to: number })
    const { message, update_id } = JSON.parse(original.body) as { update_id: number; message: { text: string } }
    const edited = { ...original, body: JSON.stringify({ update_id: update_id + 1, edited_message: { ...message, text: 'I moved, new address' } }) }
    expect((await send(original, hubId)).status).toBe(200)
    expect((await send(edited, hubId)).status).toBe(200)
    expect(await conversationsOf(hubId)).toHaveLength(1)
    expect(await messagesOf(hubId)).toHaveLength(2)
    await removeHubs()
  })

  it('telegram: messages without an id of their own are all stored, once each', async () => {
    const { hubId, number } = await owningHub()
    const template = delivery('telegram', { hubId, to: number })
    const { message, update_id } = JSON.parse(template.body) as { update_id: number; message: object }
    const unnumbered = (n: number) => ({ ...template, body: JSON.stringify({ update_id: update_id + n, message: { ...message, message_id: 0, text: `message ${n}` } }) })
    expect((await send(unnumbered(1), hubId)).status).toBe(200)
    expect((await send(unnumbered(2), hubId)).status).toBe(200)
    expect(await (await send(unnumbered(2), hubId)).text()).toBe('OK')
    expect(await messagesOf(hubId)).toHaveLength(2)
    await removeHubs()
  })
})

describe('a delivery that arrives at another hub\'s webhook', () => {
  // The provider was told the other hub's URL, and Twilio and Plivo sign that URL.
  // Neither says whose the message is: the receiving number or the channel does.
  it.each(TRANSPORTS)('%s: is stored in the hub it was given to, once, and nothing in the other', async (transport) => {
    const { hubId, number } = await owningHub(readersOf(transport))
    const otherHub = await makeHub({ groups: readersOf(transport) })
    const message = delivery(transport, { hubId: otherHub, to: number })

    const answer = await send(message, otherHub)
    expect(answer.status).toBe(200)
    expect(await answer.text()).toBe('{"ok":true}')
    expect(await messagesOf(hubId)).toHaveLength(1)
    expect(await conversationsOf(otherHub)).toEqual([])

    expect(await (await send(message, otherHub)).text()).toBe('OK')
    expect(await messagesOf(hubId)).toHaveLength(1)
    expect(await conversationsOf(otherHub)).toEqual([])
    await removeHubs()
  })

  it.each(['plivo', 'vonage', 'whatsapp', 'signal'] as const)(
    '%s: the receiving number decides, whatever the other hub has switched on',
    async (transport) => {
      const { hubId, number } = await owningHub(readersOf(transport))
      const otherHub = await makeHub({ channels: { sms: true, whatsapp: true, signal: true }, groups: readersOf(transport) })
      expect((await send(delivery(transport, { hubId: otherHub, to: number }), otherHub)).status).toBe(200)
      expect(await messagesOf(hubId)).toHaveLength(1)
      expect(await conversationsOf(otherHub)).toEqual([])
      await removeHubs()
    },
  )

  it("a number only the other hub's own administrator declared does not claim the delivery", async () => {
    const number = uniqueNumber()
    const hubId = await makeHub()
    const otherHub = await makeHub()
    await replaceAssignedChannels(db, hubId, ['whatsapp'])
    // Declared for the other hub's own provider account, which claims nothing on the deployment's.
    await replaceDeclaredNumbers(db, otherHub, [number], 'hub')
    expect((await send(delivery('whatsapp', { hubId: otherHub, to: number }), otherHub)).status).toBe(200)
    expect(await messagesOf(hubId)).toHaveLength(1)
    expect(await conversationsOf(otherHub)).toEqual([])
    await removeHubs()
  })
})

describe('a channel or number the instance administrator moves (#3954)', () => {
  /** Give what delivers `transport`'s messages to `hubId`: the number, or the channel itself. */
  async function move(transport: Transport, number: string, hubId: string): Promise<void> {
    const channel = CHANNEL[transport]
    if (numberless(channel)) await assignChannel(db, channel, hubId)
    else await assignNumber(db, number, hubId)
  }

  // The provider still has the first hub's URL, signed (Twilio, Plivo) or not.
  it.each(TRANSPORTS)('%s: its deliveries reach the hub it was moved to, at the old URL', async (transport) => {
    const { hubId, number } = await owningHub(readersOf(transport))
    const otherHub = await makeHub({ channels: { [CHANNEL[transport]]: true }, groups: readersOf(transport) })
    await move(transport, number, otherHub)

    expect((await send(delivery(transport, { hubId, to: number }), hubId)).status).toBe(200)
    expect(await messagesOf(otherHub)).toHaveLength(1)
    expect(await conversationsOf(hubId)).toEqual([])
    await removeHubs()
  })

  it.each(TRANSPORTS)('%s: held by an archived hub, is refused visibly and stored nowhere until it is moved', async (transport) => {
    const { hubId, number } = await owningHub(readersOf(transport))
    const otherHub = await makeHub({ channels: { [CHANNEL[transport]]: true }, groups: readersOf(transport) })
    await services.hubs.archiveHub(hubId)
    const message = delivery(transport, { hubId, to: number })

    const refused = await send(message, hubId)
    expect(refused.status).toBe(503)
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(await refused.json()).toMatchObject({ code: 'hub_archived' })
    expect(await conversationsOf(hubId)).toEqual([])
    expect(await conversationsOf(otherHub)).toEqual([])

    await move(transport, number, otherHub)
    expect((await send(message, hubId)).status).toBe(200)
    expect(await messagesOf(otherHub)).toHaveLength(1)
    await removeHubs()
  })
})

describe("what a hub's own administrator switches", () => {
  // The four ways a hub is established without a signature over the URL.
  const transports: Transport[] = ['telegram', 'rcs', 'signal', 'vonage']

  /** Every change `hubs:configure` can make to one hub's switches. */
  async function throughEverySwitch(hubId: string, channel: MessagingChannelType, check: () => Promise<void>): Promise<void> {
    await check()
    await services.hubOnboard.enableChannel(hubId, channel)
    await check()
    await services.hubOnboard.disableChannel(hubId, channel)
    await check()
  }

  it.each(transports)("%s: another hub's switches never stop a hub's deliveries, or take them", async (transport) => {
    const channel = CHANNEL[transport]
    const number = uniqueNumber()
    // The assigned hub has recorded no switches at all.
    const hubId = await makeHub({ numbers: numberless(channel) ? [] : [number], groups: readersOf(transport) })
    const otherHub = await makeHub({ groups: readersOf(transport) })
    if (numberless(channel)) await replaceAssignedChannels(db, hubId, [channel])

    await throughEverySwitch(otherHub, channel, async () => {
      expect((await send(delivery(transport, { hubId, to: number }), hubId)).status).toBe(200)
      expect((await send(delivery(transport, { hubId: otherHub, to: number }), otherHub)).status).toBe(200)
    })
    expect(await messagesOf(hubId)).toHaveLength(6)
    expect(await conversationsOf(otherHub)).toEqual([])
    await removeHubs()
  })

  it.each(transports)('%s: nor do they decide anything while nothing is assigned', async (transport) => {
    const channel = CHANNEL[transport]
    const hubId = await makeHub({ channels: { [channel]: true }, groups: readersOf(transport) })
    const otherHub = await makeHub({ groups: readersOf(transport) })
    const message = delivery(transport, { hubId, to: uniqueNumber() })

    await throughEverySwitch(otherHub, channel, async () => {
      expect((await send(message, hubId)).status).toBe(503)
    })
    await removeHubs()
  })
})

describe('a channel no instance administrator has assigned, with several hubs', () => {
  // Twilio included: its signature covers the URL, which says where Twilio was told
  // to send, not whose the message is.
  it.each(TRANSPORTS)('%s: is refused until it is, and then stored once', async (transport) => {
    const channel = CHANNEL[transport]
    const hubId = await makeHub({ groups: readersOf(transport) })
    const otherHub = await makeHub({ groups: readersOf(transport) })
    const message = delivery(transport, { hubId, to: uniqueNumber() })

    const refused = await send(message, hubId)
    expect(refused.status).toBe(503)
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(await conversationsOf(hubId)).toEqual([])
    expect(await conversationsOf(otherHub)).toEqual([])

    await replaceAssignedChannels(db, hubId, [channel])
    expect((await send(message, hubId)).status).toBe(200)
    expect(await messagesOf(hubId)).toHaveLength(1)
    await removeHubs()
  })

  it('still records a STOP, for the deployment-wide sender it was sent to', async () => {
    const hubId = await makeHub({ channels: { telegram: true } })
    await makeHub()
    const from = randomDigits(9).replace(/^0/, '1')
    expect((await send(delivery('telegram', { hubId, to: '', from, text: 'STOP' }), hubId)).status).toBe(503)
    expect(await services.messagingSuppression.isSuppressed('telegram', [from])).toBe(true)
    expect(await conversationsOf(hubId)).toEqual([])
    await db.delete(messagingSuppressions).where(eq(messagingSuppressions.channel, 'telegram'))
    await removeHubs()
  })
})

describe('assigning a channel', () => {
  it('to a second hub is refused, and changes nothing', async () => {
    const hubId = await makeHub()
    const otherHub = await makeHub()
    await services.providerSetup.assignChannels(hubId, ['telegram'])

    await expect(services.providerSetup.assignChannels(otherHub, ['rcs', 'telegram'])).rejects.toMatchObject({ status: 409 })

    expect(await services.providerSetup.hubChannels(otherHub)).toEqual([])
    expect(await services.providerSetup.hubChannels(hubId)).toEqual(['telegram'])
    await removeHubs()
  })

  it('replaces the set the hub had', async () => {
    const hubId = await makeHub()
    expect(await services.providerSetup.assignChannels(hubId, ['telegram', 'rcs'])).toEqual(['rcs', 'telegram'])
    expect(await services.providerSetup.assignChannels(hubId, ['signal', 'rcs'])).toEqual(['rcs', 'signal'])
    expect(await services.providerSetup.assignChannels(hubId, [])).toEqual([])
    await removeHubs()
  })
})

describe('what names a WhatsApp or Telegram sender (#4227)', () => {
  /** The keyed hash of `input` in `scope`, computed without the server's own helper. */
  const contactHash = (input: string, scope: string) => {
    const key = hkdfSync('sha256', Buffer.from('f'.repeat(64), 'hex'), new Uint8Array(0), `${LABEL_MESSAGING_CONTACT_HUB_KEY}:${scope}`, 32)
    return createHmac('sha256', Buffer.from(key)).update(`${HMAC_MESSAGING_CONTACT_PREFIX}${input}`).digest('hex')
  }
  const optOutsUnder = async (input: string) =>
    (await db.select().from(messagingSuppressionIdentifiers)
      .where(eq(messagingSuppressionIdentifiers.identifierHash, contactHash(input, 'suppression')))).length

  /** A delivery from a WhatsApp sender whose phone number Meta does not share. */
  function fromUserId(userId: string, to: string, text: string): Delivery {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'ba-1', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: to.slice(1), phone_number_id: 'pn-1' },
        contacts: [{ user_id: userId, profile: { name: 'Caller' } }],
        messages: [{ from_user_id: userId, id: `wamid.${randomDigits(12)}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
      } }] }],
    })
    return { transport: 'whatsapp', body, headers: { ...JSON_TYPE, 'X-Hub-Signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` } }
  }

  it('a STOP with only a user id is an opt-out under the `bsuid:` namespace, and a reply is refused', async () => {
    const { hubId, number } = await owningHub(readersOf('whatsapp'))
    const userId = `US.${randomDigits(20)}`

    expect((await send(fromUserId(userId, number, 'STOP'), hubId)).status).toBe(200)

    expect(await optOutsUnder(`bsuid:${userId}`)).toBe(1)
    expect(await optOutsUnder(userId)).toBe(0)
    const [thread] = await conversationsOf(hubId)
    expect(thread!.contactIdentifierHash).toBe(contactHash(`bsuid:${userId}`, hubId))
    // The reply address the thread keeps is hashed the same way the opt-out was.
    const address = await services.conversations.getContactIdentifier(thread!.id)
    expect(await services.messagingSuppression.blocksOutbound('whatsapp', address)).toBe(true)

    expect((await send(fromUserId(userId, number, 'START'), hubId)).status).toBe(200)
    expect(await optOutsUnder(`bsuid:${userId}`)).toBe(0)
    await removeHubs()
  })

  // Every column of every table, so a new sink is covered as soon as it exists.
  it.each(['whatsapp', 'telegram'] as const)('%s: a delivery leaves the sender\'s id in no column of any table', async (transport) => {
    const { hubId, number } = await owningHub(readersOf(transport))
    const from = `1555${randomDigits(7)}`
    expect((await send(delivery(transport, { hubId, to: number, from }), hubId)).status).toBe(200)
    expect(await messagesOf(hubId)).toHaveLength(1)

    expect(await tablesHolding(db, from, await allTables(db))).toEqual([])
    await removeHubs()
  })
})
