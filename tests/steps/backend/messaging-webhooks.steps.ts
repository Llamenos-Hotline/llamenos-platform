/**
 * Inbound messaging webhooks, driven as the providers drive them: a POST to
 * `/api/messaging/:channel/webhook?hub=` authenticated the way the route checks
 * each channel. Nothing here uses a dev or test route to produce a message. The
 * server does not read the hub the URL names: the instance administrator's
 * assignments say whose a message is (#3954).
 *
 * The channel config is deployment-wide, so these are @global-setting
 * scenarios; see ./global-messaging-config.ts.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import { ADMINS_GROUP, THREAD_CHANNELS, type ThreadGenerationsResponse } from '@protocol/schemas/sealed'
import type { MessagingChannelType } from '@shared/types'
import type { MessagingConfig } from '@protocol/schemas/settings'
import type { ChannelAssignmentsResponse, HubWriteResponse } from '@protocol/schemas/provider-setup'
import { Given, When, Then, After, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import { writeGlobalMessagingConfig } from './global-messaging-config'
import {
  ADMIN_SEED,
  apiGet,
  apiPatch,
  apiPost,
  apiPut,
  createHubViaApi,
  createUserViaApi,
  createVolunteerViaApi,
  deleteHubViaApi,
  foundHubViaApi,
  uniqueName,
} from '../../api-helpers'
import { TestDB } from '../../db-helpers'
import { ensureThreadReaders, simulateOutboundMessage, uniqueCallerNumber } from '../../simulation-helpers'
import { loadHubKeyringViaApi, openThreadMessageViaApi, v2CallViaApi } from '../../v2-keyring-helpers'

const BASE_URL = process.env.TEST_HUB_URL || 'http://localhost:3000'
const STATE_KEY = 'messaging_webhooks'

// ── State ───────────────────────────────────────────────────────────

/** The deployment's secrets for the channel under test, new in every scenario. */
interface ChannelSecrets {
  /** HMAC key (SMS, WhatsApp), shared secret (Signal, Telegram) or client token (RCS). */
  signing: string
  whatsappVerifyToken: string
  twilioAccountSid: string
}

interface Sender {
  phone: string
  uuid: string
  telegramId: number
}

/** One webhook request exactly as sent, so it can be sent again byte for byte. */
interface Delivery {
  hubId: string
  headers: Record<string, string>
  body: string
}

interface WebhookAnswer {
  status: number
  headers: Record<string, string>
  body: string
}

interface Actor {
  seedHex: string
  pubkey: string
}

/** One message of a batched WhatsApp delivery, as Meta writes it. */
interface WhatsAppMessage {
  /** Absent when Meta cannot share the sender's phone number. */
  from?: string
  from_user_id?: string
  id: string
  timestamp: string
  type: 'text'
  text: { body: string }
}

/** A reply the provider accepted, which its delivery statuses name. */
interface Reply {
  conversationId: string
  messageId: string
  externalId: string
}

interface State {
  channel: MessagingChannelType
  /** SMS is delivered by the deployment's telephony provider: Twilio signs the URL, Vonage only the body. */
  smsProvider: 'twilio' | 'vonage' | 'vonage-messages'
  secrets: ChannelSecrets
  sender: Sender
  /** Appended to every message text, so a plaintext search cannot match another scenario's rows. */
  ref: string
  /** The number, new in every scenario, that messages on this channel are sent to. */
  receivingNumber: string
  /** The hub the channel or receiving number was given to; the webhook URL names it too. */
  hubId: string
  admin?: Actor
  second?: { hubId: string; admin: Actor }
  delivery?: Delivery
  answer?: WebhookAnswer
  /** Text of the delivery a fault was applied to, for the correctly signed retry. */
  faultedText?: string
  /** Answers to copies of one delivery sent at the same moment. */
  answers?: WebhookAnswer[]
  createdHubs: string[]
  /** The messages of the batch delivered last. */
  batch?: WhatsAppMessage[]
  replies?: Reply[]
  wroteGlobalProvider: boolean
  storeFails: boolean
  /** What the instance administrator was last shown of the channel and number assignments. */
  assignments?: ChannelAssignmentsResponse
  /** The answer to archiving the hub. */
  archived?: HubWriteResponse
  /** The hub the scenario archived. */
  archivedHubId?: string
  /** The status of the assignment the scenario last tried. */
  assignmentStatus?: number
}

function getWebhooks(world: Record<string, unknown>): State {
  const state = getState<State | undefined>(world, STATE_KEY)
  if (!state) throw new Error('No messaging channel was configured for this scenario')
  return state
}

After(async ({ request, world }) => {
  const state = getState<State | undefined>(world, STATE_KEY)
  if (!state) return
  // What reaches every other scenario goes first, and one failed cleanup never
  // skips the rest: a leaked provider config changes which provider they all use.
  const cleanups = [
    ...(state.wroteGlobalProvider ? [() => TestDB.deleteGlobalProviderConfigs()] : []),
    ...(state.storeFails ? [() => TestDB.restoreMessageStore()] : []),
    () => TestDB.deleteChannelAssignments(),
    ...state.createdHubs.map((hubId) => () => deleteHubViaApi(request, hubId)),
  ]
  const errors: unknown[] = []
  for (const cleanup of cleanups) await cleanup().catch((err: unknown) => errors.push(err))
  if (errors.length > 0) throw new AggregateError(errors, `Cleanup failed: ${errors.map(String).join('; ')}`)
})

// ── Provider request formats ────────────────────────────────────────

/** The SMS providers a scenario can name in place of a channel: both of Vonage's APIs. */
const VONAGE_CHANNELS: Record<string, State['smsProvider']> = { 'vonage sms': 'vonage', 'vonage messages': 'vonage-messages' }

/** The channel a scenario names: "vonage sms" is the SMS channel, delivered by Vonage. */
const channelNamed = (name: string) => (name in VONAGE_CHANNELS ? 'sms' : name) as MessagingChannelType

/** Twilio: base64(HMAC-SHA1(authToken, url + POST params sorted case-sensitively by name)). */
function twilioSignature(authToken: string, url: string, body: string): string {
  const params = Object.fromEntries(new URLSearchParams(body))
  const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url)
  return createHmac('sha1', authToken).update(data).digest('base64')
}

/** Meta: `sha256=` + hex(HMAC-SHA256(appSecret, raw body)). */
function metaSignature(appSecret: string, body: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`
}

function webhookPath(channel: MessagingChannelType, hubId: string): string {
  return `/api/messaging/${channel}/webhook?hub=${hubId}`
}

/** The body the channel's provider sends for one new text message. */
function messageBody(state: State, text: string): string {
  const { channel, sender } = state
  const id = randomBytes(16).toString('hex')
  const now = Date.now()
  switch (channel) {
    case 'sms':
      if (state.smsProvider === 'vonage') {
        // Vonage writes numbers without a leading "+".
        return JSON.stringify({
          msisdn: sender.phone.slice(1), to: state.receivingNumber.slice(1), text, messageId: id, type: 'text',
          timestamp: String(Math.floor(now / 1000)), nonce: id,
        })
      }
      if (state.smsProvider === 'vonage-messages') {
        return JSON.stringify({
          channel: 'sms', message_uuid: id, from: sender.phone.slice(1), to: state.receivingNumber.slice(1),
          message_type: 'text', text, timestamp: new Date(now).toISOString(),
        })
      }
      return new URLSearchParams({
        MessageSid: `SM${id}`,
        SmsSid: `SM${id}`,
        AccountSid: state.secrets.twilioAccountSid,
        ApiVersion: '2010-04-01',
        From: sender.phone,
        To: state.receivingNumber,
        Body: text,
        NumMedia: '0',
        NumSegments: '1',
      }).toString()
    case 'whatsapp': {
      const waId = sender.phone.slice(1)
      return JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{
          id: 'bdd-business-account',
          changes: [{
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: state.receivingNumber.slice(1), phone_number_id: 'bdd-phone-number-id' },
              contacts: [{ profile: { name: 'Caller' }, wa_id: waId }],
              messages: [{ from: waId, id: `wamid.${id}`, timestamp: String(Math.floor(now / 1000)), type: 'text', text: { body: text } }],
            },
          }],
        }],
      })
    }
    case 'signal':
      return signalNotification(state, now, { dataMessage: { timestamp: now, message: text } })
    case 'telegram':
      return JSON.stringify({
        update_id: now,
        message: {
          message_id: now % 2_000_000_000,
          from: { id: sender.telegramId, is_bot: false, first_name: 'Caller' },
          chat: { id: sender.telegramId, type: 'private' },
          date: Math.floor(now / 1000),
          text,
        },
      })
    case 'rcs':
      return rbmPush(JSON.stringify({
        senderPhoneNumber: sender.phone,
        agentId: 'bdd-agent',
        messageId: id,
        text,
        sendTime: new Date(now).toISOString(),
      }))
  }
}

/** What Google RBM posts: a Pub/Sub push whose `data` is the base64 of the event. */
function rbmPush(event: string): string {
  return JSON.stringify({ message: { data: Buffer.from(event).toString('base64') } })
}

/** The event in an RBM push, which is all of it that Google signs. */
function rbmEvent(push: string): string {
  return Buffer.from((JSON.parse(push) as { message: { data: string } }).message.data, 'base64').toString('utf8')
}

/** What signal-cli-rest-api posts: the line of signal-cli's JSON-RPC stream for one received envelope. */
function signalNotification(state: State, timestamp: number, content: object): string {
  const { phone, uuid } = state.sender
  return JSON.stringify({
    jsonrpc: '2.0',
    method: 'receive',
    params: {
      account: state.receivingNumber,
      envelope: { source: phone, sourceNumber: phone, sourceUuid: uuid, sourceDevice: 1, timestamp, ...content },
    },
  })
}

/** A supergroup of the scenario's own, numbered as Telegram numbers them. */
const telegramGroupId = (state: State): number => -(1_000_000_000_000 + state.sender.telegramId)

// ── WhatsApp batches ────────────────────────────────────────────────

/** The names a step lists as one string: "First, Second". */
const listed = (names: string) => names.split(',').map((name) => name.trim())

/** The business-scoped user id of the scenario's sender, or of the `nth` person after them. */
const whatsAppUserId = (state: State, nth = 0): string => `US.${BigInt(state.sender.phone.slice(1)) + BigInt(nth)}`

/** A text message from the scenario's sender, or from the `nth` person after them. */
function whatsAppMessage(state: State, text: string, nth = 0): WhatsAppMessage {
  return {
    from: String(BigInt(state.sender.phone.slice(1)) + BigInt(nth)),
    id: `wamid.${randomBytes(16).toString('hex')}`,
    timestamp: String(Math.floor(Date.now() / 1000)),
    type: 'text',
    text: { body: `${text} ${state.ref}` },
  }
}

/** A text message as Meta writes it when it cannot share the sender's phone number. */
function whatsAppMessageWithoutNumber(state: State, text: string, nth = 0): WhatsAppMessage {
  const { from: _phoneNumber, ...message } = whatsAppMessage(state, text, nth)
  return { ...message, from_user_id: whatsAppUserId(state, nth) }
}

/** One `changes[]` item: what arrived on, or happened to, one business number. */
function whatsAppChange(
  number: string,
  { messages, statuses }: { messages?: WhatsAppMessage[]; statuses?: object[] },
): object {
  return {
    field: 'messages',
    value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: number.slice(1), phone_number_id: 'bdd-phone-number-id' },
      // An absent identifier is left out of the JSON, as Meta leaves it out.
      ...(messages && {
        contacts: messages.map((m) => ({ profile: { name: 'Caller' }, wa_id: m.from, user_id: m.from_user_id })),
        messages,
      }),
      ...(statuses && { statuses }),
    },
  }
}

/** One webhook, each list of changes under its own `entry[]` item. */
function whatsAppDelivery(state: State, ...entries: object[][]): Delivery {
  return signedDelivery(state, JSON.stringify({
    object: 'whatsapp_business_account',
    entry: entries.map((changes) => ({ id: 'bdd-business-account', changes })),
  }))
}

/** Vonage's SMS API signature: the params sorted by name as `&name=value`, `&` and `=` in values replaced. */
function vonageSmsSigned(body: string, secret: string): string {
  const params = JSON.parse(body) as Record<string, string>
  const canonical = Object.keys(params).sort().map((name) => `&${name}=${params[name].replace(/[&=]/g, '_')}`).join('')
  return JSON.stringify({ ...params, sig: createHmac('sha256', secret).update(canonical).digest('hex') })
}

/** Vonage's Messages API: an HS256 token whose `payload_hash` is the SHA-256 of the body. */
function vonageBearer(body: string, secret: string, issuedAt: number | undefined): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const claims = { iat: issuedAt, jti: randomBytes(16).toString('hex'), iss: 'Vonage', payload_hash: createHash('sha256').update(body).digest('hex') }
  const signed = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`
  return `Bearer ${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`
}

/** `body` as the provider sends it, authenticated with `secret`; unauthenticated when `secret` is null. */
function providerDelivery(state: State, hubId: string, body: string, secret: string | null): Delivery {
  const headers: Record<string, string> = {
    'Content-Type': state.channel === 'sms' && state.smsProvider === 'twilio' ? 'application/x-www-form-urlencoded' : 'application/json',
  }
  if (secret === null) return { hubId, body, headers }
  switch (state.channel) {
    case 'sms': {
      if (state.smsProvider === 'vonage') return { hubId, headers, body: vonageSmsSigned(body, secret) }
      if (state.smsProvider === 'vonage-messages') {
        headers['Authorization'] = vonageBearer(body, secret, Math.floor(Date.now() / 1000))
        break
      }
      // The server signs over WEBHOOK_BASE_URL when configured, else the request's own origin.
      const origin = process.env.WEBHOOK_BASE_URL ? new URL(process.env.WEBHOOK_BASE_URL).origin : BASE_URL
      headers['X-Twilio-Signature'] = twilioSignature(secret, origin + webhookPath('sms', hubId), body)
      break
    }
    case 'whatsapp':
      headers['X-Hub-Signature-256'] = metaSignature(secret, body)
      break
    case 'telegram':
      headers['X-Telegram-Bot-Api-Secret-Token'] = secret
      break
    case 'signal':
      // signal-cli-rest-api sends the credentials in its RECEIVE_WEBHOOK_URL as Basic auth.
      headers['Authorization'] = `Basic ${Buffer.from(`signal:${secret}`).toString('base64')}`
      break
    case 'rcs':
      headers['X-Goog-Signature'] = createHmac('sha512', secret).update(rbmEvent(body)).digest('base64')
      break
  }
  return { hubId, body, headers }
}

function signedDelivery(state: State, body: string): Delivery {
  return providerDelivery(state, state.hubId, body, state.secrets.signing)
}

async function post(request: APIRequestContext, state: State, delivery: Delivery): Promise<WebhookAnswer> {
  const res = await request.post(`${BASE_URL}${webhookPath(state.channel, delivery.hubId)}`, {
    headers: delivery.headers,
    data: Buffer.from(delivery.body),
  })
  return { status: res.status(), headers: res.headers(), body: await res.text() }
}

async function send(request: APIRequestContext, state: State, delivery: Delivery): Promise<void> {
  state.answer = await post(request, state, delivery)
}

/** Switch the scenario's channel on or off for a hub, as its admin does in the app. */
async function switchChannel(
  request: APIRequestContext, state: State, hubId: string, enabled: boolean, seedHex?: string,
): Promise<void> {
  const { status } = await apiPut(request, `/hubs/${hubId}/onboard/channels`, { channel: state.channel, enabled }, seedHex)
  expect(status).toBe(200)
}

/** Declare the numbers a hub answers on, as the instance operator does. */
async function declareNumbers(request: APIRequestContext, hubId: string, phoneNumbers: string[]): Promise<void> {
  const { status } = await apiPatch(request, `/hubs/${hubId}`, { phoneNumbers })
  expect(status).toBe(200)
}

/** A Telegram bot and an RCS agent have no number, so the channel itself is assigned to a hub. */
const isNumberless = (channel: MessagingChannelType) => channel === 'telegram' || channel === 'rcs'

/** As the instance administrator: give this channel's deliveries to `hubId`, or take them away again. */
async function setInstanceAssignment(request: APIRequestContext, state: State, hubId: string, assigned: boolean): Promise<void> {
  if (!isNumberless(state.channel)) {
    await declareNumbers(request, hubId, assigned ? [state.receivingNumber] : [])
    return
  }
  const { status } = await apiPut(request, '/provider-setup/numbers', { hubId, channels: assigned ? [state.channel] : [] })
  expect(status).toBe(200)
}

/** Make `hubId` the hub this channel's messages are for, with the channel switched on there. */
async function giveChannelTo(request: APIRequestContext, state: State, hubId: string): Promise<void> {
  if (hubId !== state.hubId) {
    await setInstanceAssignment(request, state, state.hubId, false)
    await switchChannel(request, state, state.hubId, false)
  }
  state.hubId = hubId
  await setInstanceAssignment(request, state, hubId, true)
  await switchChannel(request, state, hubId, true)
}

// ── Reading back what was stored ────────────────────────────────────

interface StoredConversation {
  id: string
  channelType: string
}

type StoredMessage = Parameters<typeof openThreadMessageViaApi>[2] & { id: string; externalId?: string; status?: string; direction: string }

async function listConversations(request: APIRequestContext, hubId: string, reader: Actor): Promise<StoredConversation[]> {
  const { status, data } = await apiGet<{ conversations: StoredConversation[] }>(
    request, `/hubs/${hubId}/conversations`, reader.seedHex,
  )
  expect(status).toBe(200)
  return data.conversations
}

async function onlyConversationMessages(request: APIRequestContext, hubId: string, reader: Actor): Promise<{ id: string; messages: StoredMessage[] }> {
  const conversations = await listConversations(request, hubId, reader)
  expect(conversations).toHaveLength(1)
  const { id } = conversations[0]
  const { status, data } = await apiGet<{ messages: StoredMessage[] }>(
    request, `/hubs/${hubId}/conversations/${id}/messages`, reader.seedHex,
  )
  expect(status).toBe(200)
  return { id, messages: data.messages }
}

/** The texts of a hub's messages, opened with `reader`'s own device keyring. */
async function readTexts(request: APIRequestContext, hubId: string, messages: StoredMessage[], reader: Actor): Promise<string[]> {
  const texts: string[] = []
  for (const message of messages) texts.push(await openThreadMessageViaApi(request, hubId, message, reader.seedHex))
  return texts
}

/** Every conversation of the hub, each with its messages. */
async function hubThreads(request: APIRequestContext, hubId: string, reader: Actor): Promise<Array<{ id: string; messages: StoredMessage[] }>> {
  const conversations = await listConversations(request, hubId, reader)
  return Promise.all(conversations.map(async ({ id }) => {
    const { status, data } = await apiGet<{ messages: StoredMessage[] }>(
      request, `/hubs/${hubId}/conversations/${id}/messages`, reader.seedHex,
    )
    expect(status).toBe(200)
    return { id, messages: data.messages }
  }))
}

/**
 * Create the groups a thread on this channel is sealed to, as the app of
 * `adminSeed` does on first open, and grant them to `members`' devices. A
 * channel with no responders (Telegram) is sealed to the hub's admins alone.
 */
async function createThreadReaders(
  request: APIRequestContext, state: State, hubId: string, adminSeed: string, members: Actor[] = [],
): Promise<void> {
  const channels = (THREAD_CHANNELS as readonly string[]).includes(state.channel) ? [state.channel] : []
  await ensureThreadReaders(request, { hubId, channels, adminSeed, memberSeeds: members.map((m) => m.seedHex) })
}

/** A hub admin who joined the hub the test admin founded, whose device holds its reader groups. */
async function createHubAdmin(request: APIRequestContext, state: State, hubId: string): Promise<Actor> {
  const { seedHex, pubkey } = await createVolunteerViaApi(request, { hubId, roleIds: ['role-hub-admin'] })
  const admin = { seedHex, pubkey }
  await createThreadReaders(request, state, hubId, ADMIN_SEED, [admin])
  return admin
}

function requireAdmin(state: State): Actor {
  if (!state.admin) throw new Error('No hub admin was set up for this scenario')
  return state.admin
}

function requireDelivery(state: State): Delivery {
  if (!state.delivery) throw new Error('Nothing has been delivered yet')
  return state.delivery
}

// ── Given ───────────────────────────────────────────────────────────

Given('inbound {string} messaging is configured for the deployment', async ({ request, world, $tags }, channelName: string) => {
  const smsProvider = VONAGE_CHANNELS[channelName] ?? 'twilio'
  const channel = channelNamed(channelName)
  const secrets: ChannelSecrets = {
    signing: randomBytes(24).toString('hex'),
    whatsappVerifyToken: randomBytes(16).toString('hex'),
    twilioAccountSid: `AC${randomBytes(16).toString('hex')}`,
  }
  const state: State = {
    channel,
    smsProvider,
    secrets,
    sender: {
      phone: uniqueCallerNumber(),
      uuid: crypto.randomUUID(),
      telegramId: 100_000_000 + randomBytes(4).readUInt32BE() % 900_000_000,
    },
    ref: randomBytes(6).toString('hex'),
    receivingNumber: uniqueCallerNumber(),
    hubId: getScenarioState(world).hubId,
    createdHubs: [],
    wroteGlobalProvider: false,
    storeFails: false,
  }
  setState(world, STATE_KEY, state)
  await TestDB.deleteChannelAssignments()

  const channelConfig: Record<MessagingChannelType, MessagingConfig> = {
    sms: { sms: { enabled: true } },
    whatsapp: {
      whatsapp: {
        integrationMode: 'direct',
        phoneNumberId: 'bdd-phone-number-id',
        businessAccountId: 'bdd-business-account',
        accessToken: 'bdd-access-token',
        appSecret: secrets.signing,
        verifyToken: secrets.whatsappVerifyToken,
      },
    },
    signal: {
      signal: {
        bridgeUrl: 'http://127.0.0.1:1',
        bridgeApiKey: 'bdd-bridge-key',
        webhookSecret: secrets.signing,
        registeredNumber: state.receivingNumber,
      },
    },
    telegram: { telegram: { enabled: true, botToken: '1:bdd-bot-token', webhookSecret: secrets.signing } },
    rcs: {
      rcs: { agentId: 'bdd-agent', serviceAccountKey: '{}', webhookSecret: secrets.signing, fallbackToSms: false },
    },
  }
  await writeGlobalMessagingConfig(request, world, $tags, { ...channelConfig[channel], enabledChannels: [channel] })

  // SMS has no credentials of its own: it is the deployment's telephony provider's.
  if (channel === 'sms') {
    state.wroteGlobalProvider = true
    const { status } = await apiPost(request, '/provider-setup/configure', {
      provider: smsProvider === 'twilio' ? 'twilio' : 'vonage',
      credentials: smsProvider !== 'twilio'
        ? { apiKey: 'bdd-api-key', apiSecret: randomBytes(8).toString('hex'), signatureSecret: secrets.signing }
        : { accountSid: secrets.twilioAccountSid, authToken: secrets.signing },
      phoneNumber: state.receivingNumber,
    })
    expect(status).toBe(200)
  }
  await giveChannelTo(request, state, state.hubId)
})

Given('the hub has an admin who can read its messages', async ({ request, world }) => {
  const state = getWebhooks(world)
  state.admin = await createHubAdmin(request, state, state.hubId)
})

Given('a second hub has its own admin', async ({ request, world }) => {
  const state = getWebhooks(world)
  const hubId = await createHubViaApi(request, uniqueName('bdd-second-hub'))
  state.createdHubs.push(hubId)
  state.second = { hubId, admin: await createHubAdmin(request, state, hubId) }
  await TestDB.deleteChannelAssignmentsNotHeldBy(state.hubId)
})

Given('the message is for a hub whose reader groups do not exist yet', async ({ request, world }) => {
  const state = getWebhooks(world)
  // The founder of a hub is its admin; this one has not opened the app since.
  const founder = await createUserViaApi(request, { roleIds: ['role-super-admin'] })
  const { status, data } = await foundHubViaApi(request, { name: uniqueName('bdd-unread-hub') }, founder.seedHex)
  expect(status).toBe(201)
  const hubId = data.hub!.id
  state.createdHubs.push(hubId)
  await giveChannelTo(request, state, hubId)
  state.admin = { seedHex: founder.seedHex, pubkey: founder.pubkey }

  const epochs = await apiGet<{ groups: Array<{ kind: string; subject: string }> }>(request, `/hubs/${hubId}/keys/epochs`, founder.seedHex)
  expect(epochs.status).toBe(200)
  expect(epochs.data.groups.filter((g) => g.kind === ADMINS_GROUP.kind && g.subject === ADMINS_GROUP.subject)).toEqual([])
})

Given('the channel is given to a hub made for this scenario', async ({ request, world }) => {
  const state = getWebhooks(world)
  const hubId = await createHubViaApi(request, uniqueName('bdd-own-hub'))
  state.createdHubs.push(hubId)
  await giveChannelTo(request, state, hubId)
  await TestDB.deleteChannelAssignmentsNotHeldBy(hubId)
})

Given('no hub has been given the channel', async ({ request, world }) => {
  const state = getWebhooks(world)
  await setInstanceAssignment(request, state, state.hubId, false)
  // A number's channel can still be held by the hub that was alone when another was made (#3954).
  await TestDB.deleteChannelAssignments()
})

// ── When ────────────────────────────────────────────────────────────

const deliverSigned = async (
  { request, world }: { request: APIRequestContext; world: Record<string, unknown> },
  text: string,
): Promise<void> => {
  const state = getWebhooks(world)
  state.delivery = signedDelivery(state, messageBody(state, `${text} ${state.ref}`))
  await send(request, state, state.delivery)
}

When('the provider delivers a signed message {string}', deliverSigned)
When('the same sender delivers a signed message {string}', deliverSigned)

When('a delivery of {string} arrives with {}', async ({ request, world }, text: string, fault: string) => {
  const state = getWebhooks(world)
  const body = messageBody(state, `${text} ${state.ref}`)
  state.faultedText = body
  /** Signed correctly by Vonage, but for a moment `seconds` away from now, or for none. */
  const vonageDated = (seconds: number | undefined): Delivery => {
    const genuine = signedDelivery(state, body)
    const signedAt = seconds === undefined ? undefined : Math.floor(Date.now() / 1000) + seconds
    if (state.smsProvider === 'vonage') {
      const params = { ...(JSON.parse(body) as Record<string, string>), timestamp: signedAt?.toString() }
      return { ...genuine, body: vonageSmsSigned(JSON.stringify(params), state.secrets.signing) }
    }
    return { ...genuine, headers: { ...genuine.headers, Authorization: vonageBearer(body, state.secrets.signing, signedAt) } }
  }
  const faulted: Record<string, () => Delivery> = {
    'no signature': () => providerDelivery(state, state.hubId, body, null),
    'the wrong secret': () => providerDelivery(state, state.hubId, body, randomBytes(24).toString('hex')),
    // Signed correctly, then changed in transit.
    'an altered body': () => {
      const signed = signedDelivery(state, body)
      const alter = (text: string) => text.replace(state.ref, `${state.ref}-altered`)
      return { ...signed, body: state.channel === 'rcs' ? rbmPush(alter(rbmEvent(signed.body))) : alter(signed.body) }
    },
    'a signing time ten minutes old': () => vonageDated(-600),
    'a signing time five minutes ahead': () => vonageDated(300),
    'no signing time': () => vonageDated(undefined),
    // Signed correctly with this agent's client token, naming another agent.
    'an agent other than the configured one': () => {
      const event = { ...(JSON.parse(rbmEvent(body)) as object), agentId: 'another-agent@rbm.goog' }
      return signedDelivery(state, rbmPush(JSON.stringify(event)))
    },
  }
  const build = faulted[fault]
  if (!build) throw new Error(`Unknown fault: ${fault}`)
  state.delivery = build()
  await send(request, state, state.delivery)
})

When('the provider delivers that message correctly signed', async ({ request, world }) => {
  const state = getWebhooks(world)
  if (!state.faultedText) throw new Error('No faulted delivery to retry')
  state.delivery = signedDelivery(state, state.faultedText)
  await send(request, state, state.delivery)
})

When('the Signal bridge delivers an envelope that carries no message', async ({ request, world }) => {
  const state = getWebhooks(world)
  // A message this account sent from a linked device, synced back to the bridge.
  state.delivery = signedDelivery(state, signalNotification(state, Date.now(), { syncMessage: {} }))
  await send(request, state, state.delivery)
})

const redeliver = async (
  { request, world }: { request: APIRequestContext; world: Record<string, unknown> },
): Promise<void> => {
  const state = getWebhooks(world)
  await send(request, state, requireDelivery(state))
}

When('that exact delivery is replayed', redeliver)
When('the provider redelivers that exact message', redeliver)

// The provider was told the second hub's webhook URL (and Twilio signs that URL), but
// the message is to the channel or number given to the hub.
When("a signed message {string} made for the hub arrives at the second hub's webhook", async ({ request, world }, text: string) => {
  const state = getWebhooks(world)
  state.delivery = providerDelivery(state, state.second!.hubId, messageBody(state, `${text} ${state.ref}`), state.secrets.signing)
  await send(request, state, state.delivery)
})

When('the provider delivers one signed message {string} {int} times at the same moment', async ({ request, world }, text: string, copies: number) => {
  const state = getWebhooks(world)
  const delivery = signedDelivery(state, messageBody(state, `${text} ${state.ref}`))
  state.delivery = delivery
  state.answers = await Promise.all(Array.from({ length: copies }, () => post(request, state, delivery)))
})

When("the hub's messages cannot be stored", async ({ world }) => {
  const state = getWebhooks(world)
  state.storeFails = true
  await TestDB.failMessageStore(state.hubId)
})

When("the hub's messages can be stored again", async () => {
  await TestDB.restoreMessageStore()
})

When("the second hub's admin switches the channel {word}", async ({ request, world }, position: string) => {
  const state = getWebhooks(world)
  const { hubId, admin } = state.second!
  await switchChannel(request, state, hubId, position === 'on', admin.seedHex)
})

// A hub's administrator may declare a number for their own provider account, which
// claims nothing on the deployment's. Assigning a channel is not theirs at all.
When("the second hub's admin claims the channel for their own hub", async ({ request, world }) => {
  const state = getWebhooks(world)
  const { hubId, admin } = state.second!
  const [claim, expected] = isNumberless(state.channel)
    ? [{ channels: [state.channel] }, 403]
    : [{ numbers: [state.receivingNumber] }, 200]
  const { status } = await apiPut(request, `/hubs/${hubId}/provider-setup/numbers`, claim, admin.seedHex)
  expect(status).toBe(expected)
})

// ── Assigning channels and numbers from the app (#3954) ─────────────

/** The instance administrator's view of every channel and number. */
async function readAssignments(request: APIRequestContext, state: State): Promise<ChannelAssignmentsResponse> {
  const { status, data } = await apiGet<ChannelAssignmentsResponse>(request, '/provider-setup/channel-assignments')
  expect(status).toBe(200)
  state.assignments = data
  return data
}

/** Give the scenario's channel to `hubId` as the app does, and keep the answer: the channel list after the change. */
async function assignChannelTo(request: APIRequestContext, state: State, hubId: string, seedHex?: string): Promise<void> {
  const { status, data } = await apiPut<ChannelAssignmentsResponse>(request, '/provider-setup/channel-assignments', { channel: state.channel, hubId }, seedHex)
  state.assignmentStatus = status
  if (status === 200) state.assignments = data
}

async function assignNumberTo(request: APIRequestContext, state: State, hubId: string | null): Promise<void> {
  const { status, data } = await apiPut<ChannelAssignmentsResponse>(request, '/provider-setup/number-assignments', { number: state.receivingNumber, hubId })
  expect(status, JSON.stringify(data)).toBe(200)
  state.assignments = data
}

const listedChannel = (state: State) => {
  const entry = state.assignments?.channels.find((c) => c.channel === state.channel)
  if (!entry) throw new Error(`The channel list does not show ${state.channel}: ${JSON.stringify(state.assignments)}`)
  return entry
}

const numberHub = (state: State) => state.assignments?.numbers.find((n) => n.number === state.receivingNumber)?.hubId

When('the instance administrator lists the channel assignments', async ({ request, world }) => {
  await readAssignments(request, getWebhooks(world))
})

When('the instance administrator assigns the channel to the hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  await assignChannelTo(request, state, state.hubId)
})

When('the instance administrator assigns the channel to the second hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  await assignChannelTo(request, state, state.second!.hubId)
})

When("the second hub's admin tries to assign the channel to their hub", async ({ request, world }) => {
  const state = getWebhooks(world)
  const { hubId, admin } = state.second!
  await assignChannelTo(request, state, hubId, admin.seedHex)
})

When('the instance administrator gives the receiving number to the hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  await assignNumberTo(request, state, state.hubId)
})

When('the instance administrator gives the receiving number to the second hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  await assignNumberTo(request, state, state.second!.hubId)
})

When('the instance administrator releases the receiving number', async ({ request, world }) => {
  await assignNumberTo(request, getWebhooks(world), null)
})

When('the instance administrator archives the hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  const { status, data } = await apiPatch<HubWriteResponse>(request, `/hubs/${state.hubId}`, { status: 'archived' })
  expect(status).toBe(200)
  state.archived = data
  state.archivedHubId = state.hubId
})

When('the instance administrator reactivates the hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  const { status, data } = await apiPatch<HubWriteResponse>(request, `/hubs/${state.hubId}`, { status: 'active' })
  expect(status, JSON.stringify(data)).toBe(200)
  expect(data.hub.status).toBe('active')
})

When('the instance administrator deletes the hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  await deleteHubViaApi(request, state.hubId)
  state.createdHubs = state.createdHubs.filter((id) => id !== state.hubId)
})

// As the app does it: the channel itself for a Telegram bot or an RCS agent, otherwise its receiving number.
When('the instance administrator moves the channel to the second hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  const second = state.second!.hubId
  if (isNumberless(state.channel)) {
    await assignChannelTo(request, state, second)
    expect(state.assignmentStatus).toBe(200)
  } else {
    await assignNumberTo(request, state, second)
  }
})

/**
 * What the list shows as refused must be refused: a new signed message on the channel
 * is answered 503 with a retry time, never accepted into some hub. Sent apart from
 * the scenario's own delivery, which a later step may redeliver.
 */
async function expectDeliveriesRefused(request: APIRequestContext, state: State, code: 'channel_unassigned' | 'hub_archived'): Promise<void> {
  const answer = await post(request, state, signedDelivery(state, messageBody(state, `Probe ${randomBytes(4).toString('hex')} ${state.ref}`)))
  expect(answer.status, answer.body).toBe(503)
  expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0)
  expect(JSON.parse(answer.body)).toMatchObject({ code })
}

Then('the channel is listed as unassigned', async ({ request, world }) => {
  const state = getWebhooks(world)
  expect(listedChannel(state)).toMatchObject({ hubId: null, status: 'unassigned' })
  await expectDeliveriesRefused(request, state, 'channel_unassigned')
})

/** The listing of what the scenario's channel is delivered by: the channel itself, or its receiving number. */
const listedHolding = (state: State) => {
  if (isNumberless(state.channel)) return listedChannel(state)
  const entry = state.assignments?.numbers.find((n) => n.number === state.receivingNumber)
  if (!entry) throw new Error(`The number list does not show ${state.receivingNumber}: ${JSON.stringify(state.assignments)}`)
  return entry
}

Then('what the hub held is listed as held by an archived hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  expect(listedHolding(state)).toMatchObject({ hubId: state.archivedHubId, status: 'archived-hub' })
  await expectDeliveriesRefused(request, state, 'hub_archived')
})

Then('what the hub held is listed as released', async ({ request, world }) => {
  const state = getWebhooks(world)
  expect(listedHolding(state)).toMatchObject({ hubId: null, status: 'unassigned' })
  await expectDeliveriesRefused(request, state, 'channel_unassigned')
})

Then("what the hub held is listed as the hub's again", ({ world }) => {
  const state = getWebhooks(world)
  expect(listedHolding(state)).toMatchObject({ hubId: state.hubId, status: 'assigned' })
})

Then('the archive moves nothing', ({ world }) => {
  const state = getWebhooks(world)
  expect(state.archived?.hub.status).toBe('archived')
  expect(state.archived?.assignments).toBeUndefined()
})

Then('the channel is listed as assigned to the hub', ({ world }) => {
  const state = getWebhooks(world)
  expect(listedChannel(state)).toMatchObject({ hubId: state.hubId, status: 'assigned' })
})

Then('the channel is listed as switched off by the second hub', ({ world }) => {
  const state = getWebhooks(world)
  expect(listedChannel(state)).toMatchObject({ hubId: state.second!.hubId, status: 'switched-off' })
})

Then('the channel is listed as assigned to the second hub', ({ world }) => {
  const state = getWebhooks(world)
  expect(listedChannel(state)).toMatchObject({ hubId: state.second!.hubId, status: 'assigned' })
})

Then('the receiving number is listed under the hub', ({ world }) => {
  const state = getWebhooks(world)
  expect(numberHub(state)).toBe(state.hubId)
})

Then('the receiving number is listed under the second hub', ({ world }) => {
  const state = getWebhooks(world)
  expect(numberHub(state)).toBe(state.second!.hubId)
})

Then('the receiving number is listed under no hub', ({ world }) => {
  expect(numberHub(getWebhooks(world))).toBeUndefined()
})

Then('the assignment is refused as forbidden', ({ world }) => {
  expect(getWebhooks(world).assignmentStatus).toBe(403)
})

Then('the assignment is refused as a conflict', ({ world }) => {
  expect(getWebhooks(world).assignmentStatus).toBe(409)
})

When('the instance administrator gives the channel to the hub', async ({ request, world }) => {
  const state = getWebhooks(world)
  await setInstanceAssignment(request, state, state.hubId, true)
})

When('the server no longer remembers that delivery', async ({ world }) => {
  await TestDB.forgetWebhookDeliveries(getWebhooks(world).channel)
})

When('another person sends {string} under the same message id', async ({ request, world }, text: string) => {
  const state = getWebhooks(world)
  const { message } = JSON.parse(requireDelivery(state).body) as { message: { message_id: number } }
  const other: State = { ...state, sender: { ...state.sender, telegramId: state.sender.telegramId + 1 } }
  const update = JSON.parse(messageBody(other, `${text} ${state.ref}`)) as { message: { message_id: number } }
  update.message.message_id = message.message_id
  state.delivery = signedDelivery(state, JSON.stringify(update))
  await send(request, state, state.delivery)
})

When("that exact delivery is sent to the second hub's webhook", async ({ request, world }) => {
  const state = getWebhooks(world)
  await send(request, state, { ...requireDelivery(state), hubId: state.second!.hubId })
})

When("the hub admin's app creates the hub's reader groups", async ({ request, world }) => {
  const state = getWebhooks(world)
  await createThreadReaders(request, state, state.hubId, requireAdmin(state).seedHex)
})

const verifyWhatsApp = async (request: APIRequestContext, state: State, token: string): Promise<void> => {
  const query = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': state.ref })
  const res = await request.get(`${BASE_URL}/api/messaging/whatsapp/webhook?${query}`)
  state.answer = { status: res.status(), headers: res.headers(), body: await res.text() }
}

When('Meta verifies the WhatsApp webhook with the configured token', async ({ request, world }) => {
  const state = getWebhooks(world)
  await verifyWhatsApp(request, state, state.secrets.whatsappVerifyToken)
})

When('Meta verifies the WhatsApp webhook with a wrong token', async ({ request, world }) => {
  await verifyWhatsApp(request, getWebhooks(world), randomBytes(16).toString('hex'))
})

/** The request Google makes when the webhook URL is saved in its console. */
const verifyRcs = async (request: APIRequestContext, state: State, clientToken: string): Promise<void> => {
  const res = await request.post(`${BASE_URL}${webhookPath('rcs', state.hubId)}`, {
    headers: { 'Content-Type': 'application/json', 'X-Goog-Webhook-Type': 'verification' },
    data: JSON.stringify({ clientToken, secret: state.ref }),
  })
  state.answer = { status: res.status(), headers: res.headers(), body: await res.text() }
}

When('Google verifies the RCS webhook with the configured client token', async ({ request, world }) => {
  const state = getWebhooks(world)
  await verifyRcs(request, state, state.secrets.signing)
})

When('Google verifies the RCS webhook with a wrong client token', async ({ request, world }) => {
  await verifyRcs(request, getWebhooks(world), randomBytes(16).toString('hex'))
})

When('the RCS webhook address is read with a GET', async ({ request, world }) => {
  const state = getWebhooks(world)
  const res = await request.get(`${BASE_URL}${webhookPath('rcs', state.hubId)}`)
  state.answer = { status: res.status(), headers: res.headers(), body: await res.text() }
})

When('Meta delivers one webhook batching the messages {string}', async ({ request, world }, texts: string) => {
  const state = getWebhooks(world)
  // Two people, and the last message under an entry of its own.
  state.batch = listed(texts).map((text, i) => whatsAppMessage(state, text, i % 2))
  const change = (messages: WhatsAppMessage[]) => whatsAppChange(state.receivingNumber, { messages })
  state.delivery = whatsAppDelivery(state, [change(state.batch.slice(0, -1))], [change(state.batch.slice(-1))])
  await send(request, state, state.delivery)
})

When('Meta redelivers only the message {string} from that batch', async ({ request, world }, text: string) => {
  const state = getWebhooks(world)
  const message = state.batch?.find((m) => m.text.body === `${text} ${state.ref}`)
  if (!message) throw new Error(`No batched message says ${text}`)
  await send(request, state, whatsAppDelivery(state, [whatsAppChange(state.receivingNumber, { messages: [message] })]))
})

When('the second message the hub stores cannot be written', async ({ world }) => {
  const state = getWebhooks(world)
  state.storeFails = true
  await TestDB.failMessageStore(state.hubId, { only: 2 })
})

When('the provider accepts a reply to {string} and a reply to {string}', async ({ request, world }, first: string, second: string) => {
  const state = getWebhooks(world)
  const admin = requireAdmin(state)
  const replies: Reply[] = []
  for (const text of [first, second]) {
    const threads = await hubThreads(request, state.hubId, admin)
    let threadId: string | undefined
    for (const { id, messages } of threads) {
      for (const message of messages) {
        if ((await readTexts(request, state.hubId, [message], admin)).includes(`${text} ${state.ref}`)) threadId = id
      }
    }
    if (!threadId) throw new Error(`No conversation holds ${text}`)
    const claimed = await apiPost(request, `/hubs/${state.hubId}/conversations/${threadId}/claim`, {}, admin.seedHex)
    expect(claimed.status).toBe(200)
    const { messageId } = await simulateOutboundMessage(request, { conversationId: threadId, body: `Reply to ${text}` })
    const stored = (await hubThreads(request, state.hubId, admin)).flatMap((t) => t.messages).find((m) => m.id === messageId)
    replies.push({ conversationId: threadId, messageId, externalId: stored!.externalId! })
  }
  state.replies = replies
})

When('Meta reports the first reply delivered and the second read, batched with the message {string}', async ({ request, world }, text: string) => {
  const state = getWebhooks(world)
  const [first, second] = state.replies!
  const status = (reply: Reply, value: string) => ({
    id: reply.externalId, status: value, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: state.sender.phone.slice(1),
  })
  state.delivery = whatsAppDelivery(
    state,
    // The last one is a status the server does not record; it must not refuse the batch.
    [whatsAppChange(state.receivingNumber, { statuses: [status(first, 'delivered'), status(second, 'read'), status(second, 'deleted')] })],
    [whatsAppChange(state.receivingNumber, { messages: [whatsAppMessage(state, text)] })],
  )
  await send(request, state, state.delivery)
})

When("Meta delivers one webhook batching {string} for the hub and {string} for the second hub's number", async ({ request, world }, ours: string, theirs: string) => {
  const state = getWebhooks(world)
  const otherNumber = uniqueCallerNumber()
  await declareNumbers(request, state.second!.hubId, [otherNumber])
  state.delivery = whatsAppDelivery(state, [
    whatsAppChange(state.receivingNumber, { messages: [whatsAppMessage(state, ours)] }),
    whatsAppChange(otherNumber, { messages: [whatsAppMessage(state, theirs, 1)] }),
  ])
  await send(request, state, state.delivery)
})

When("the hub admin's reply in each chat is sent as Telegram message {int}", async ({ request, world, $tags }, messageId: number) => {
  const state = getWebhooks(world)
  const admin = requireAdmin(state)
  const telegram = { botToken: '1:bdd-bot-token', webhookSecret: state.secrets.signing }
  // With the channel off, a development server's simulated provider takes the send,
  // and the id given here stands for the one Telegram answers with. Nothing leaves the server.
  await writeGlobalMessagingConfig(request, world, $tags, { telegram: { ...telegram, enabled: false } })
  for (const { id } of await listConversations(request, state.hubId, admin)) {
    const { status, data } = await apiPost(
      request, `/hubs/${state.hubId}/conversations/${id}/messages`,
      { plaintextForSending: 'We are here', externalId: String(messageId) }, admin.seedHex,
    )
    expect(status, JSON.stringify(data)).toBe(201)
  }
  await writeGlobalMessagingConfig(request, world, $tags, { telegram: { ...telegram, enabled: true } })
})

When('the same sender delivers {string} as Telegram message {int}', async ({ request, world }, text: string, messageId: number) => {
  const state = getWebhooks(world)
  const update = JSON.parse(messageBody(state, `${text} ${state.ref}`)) as { message: { message_id: number } }
  update.message.message_id = messageId
  state.delivery = signedDelivery(state, JSON.stringify(update))
  await send(request, state, state.delivery)
})

When('the same sender delivers {string} as message {int} of a Telegram group', async ({ request, world }, text: string, messageId: number) => {
  const state = getWebhooks(world)
  const update = JSON.parse(messageBody(state, `${text} ${state.ref}`)) as {
    update_id: number
    message: { message_id: number; chat: { id: number; type: string } }
  }
  update.update_id += 1
  update.message.message_id = messageId
  update.message.chat = { id: telegramGroupId(state), type: 'supergroup' }
  state.delivery = signedDelivery(state, JSON.stringify(update))
  await send(request, state, state.delivery)
})

When('Meta delivers the message {string} with a user id and no phone number', async ({ request, world }, text: string) => {
  const state = getWebhooks(world)
  const message = whatsAppMessageWithoutNumber(state, text)
  state.delivery = whatsAppDelivery(state, [whatsAppChange(state.receivingNumber, { messages: [message] })])
  await send(request, state, state.delivery)
})

When('Meta delivers one webhook batching {string} and {string} from two user ids with no phone numbers', async ({ request, world }, first: string, second: string) => {
  const state = getWebhooks(world)
  const messages = [first, second].map((text, nth) => whatsAppMessageWithoutNumber(state, text, nth))
  state.delivery = whatsAppDelivery(state, [whatsAppChange(state.receivingNumber, { messages })])
  await send(request, state, state.delivery)
})

// ── Then ────────────────────────────────────────────────────────────

Then('the hub holds exactly the inbound messages {string}', async ({ request, world }, texts: string) => {
  const state = getWebhooks(world)
  const admin = requireAdmin(state)
  const threads = await hubThreads(request, state.hubId, admin)
  const inbound = threads.flatMap((t) => t.messages).filter((m) => m.direction === 'inbound')
  expect(inbound).toHaveLength(listed(texts).length)
  expect((await readTexts(request, state.hubId, inbound, admin)).sort()).toEqual(listed(texts).map((t) => `${t} ${state.ref}`).sort())
})

Then('the replies show as {string} and {string}', async ({ request, world }, first: string, second: string) => {
  const state = getWebhooks(world)
  const messages = (await hubThreads(request, state.hubId, requireAdmin(state))).flatMap((t) => t.messages)
  expect(state.replies!.map((reply) => messages.find((m) => m.id === reply.messageId)?.status)).toEqual([first, second])
})

Then('each of the {int} conversations holds the reply', async ({ request, world }, count: number) => {
  const state = getWebhooks(world)
  const threads = await hubThreads(request, state.hubId, requireAdmin(state))
  expect(threads.map((t) => t.messages.map((m) => m.direction).sort())).toEqual(
    Array.from({ length: count }, () => ['inbound', 'outbound']),
  )
})

Then('one conversation holds 2 inbound messages and the reply', async ({ request, world }) => {
  const state = getWebhooks(world)
  const threads = await hubThreads(request, state.hubId, requireAdmin(state))
  expect(threads.map((t) => t.messages.map((m) => m.direction).sort().join()).sort()).toEqual(
    ['inbound,inbound,outbound', 'inbound,outbound'],
  )
})

Then('the webhook accepts the message', async ({ world }) => {
  const answer = getWebhooks(world).answer!
  expect(answer.status, answer.body).toBe(200)
  // Not the bare "OK" a delivery already seen is answered with.
  expect(JSON.parse(answer.body)).toEqual({ ok: true })
})

Then('the webhook refuses it with status {int}', async ({ world }, status: number) => {
  const answer = getWebhooks(world).answer!
  expect(answer.status, answer.body).toBe(status)
})

Then('the refusal tells the provider when to retry', async ({ world }) => {
  expect(Number(getWebhooks(world).answer!.headers['retry-after'])).toBeGreaterThan(0)
})

Then('the replay is acknowledged without being processed', async ({ world }) => {
  const answer = getWebhooks(world).answer!
  expect(answer.status).toBe(200)
  expect(answer.body).toBe('OK')
})

Then('exactly one copy is processed and the others are acknowledged', async ({ world }) => {
  const answers = getWebhooks(world).answers!
  expect(answers.map((a) => a.status)).toEqual(answers.map(() => 200))
  expect(answers.map((a) => a.body).sort()).toEqual([...answers.slice(1).map(() => 'OK'), JSON.stringify({ ok: true })])
})

Then('the hub has {int} conversations with one message each', async ({ request, world }, count: number) => {
  const state = getWebhooks(world)
  const admin = requireAdmin(state)
  const conversations = await listConversations(request, state.hubId, admin)
  expect(conversations).toHaveLength(count)
  for (const { id } of conversations) {
    const { data } = await apiGet<{ messages: StoredMessage[] }>(
      request, `/hubs/${state.hubId}/conversations/${id}/messages`, admin.seedHex,
    )
    expect(data.messages).toHaveLength(1)
  }
})

Then('the hub has one {string} conversation', async ({ request, world }, channel: string) => {
  const state = getWebhooks(world)
  const conversations = await listConversations(request, state.hubId, requireAdmin(state))
  expect(conversations.map((c) => c.channelType)).toEqual([channelNamed(channel)])
})

Then('the hub admin can decrypt the message {string}', async ({ request, world }, text: string) => {
  const state = getWebhooks(world)
  const admin = requireAdmin(state)
  const { messages } = await onlyConversationMessages(request, state.hubId, admin)
  expect(await readTexts(request, state.hubId, messages, admin)).toContain(`${text} ${state.ref}`)
})

Then("the second hub's admin can decrypt the message {string}", async ({ request, world }, text: string) => {
  const { hubId, admin } = getWebhooks(world).second!
  const { messages } = await onlyConversationMessages(request, hubId, admin)
  expect(await readTexts(request, hubId, messages, admin)).toContain(`${text} ${getWebhooks(world).ref}`)
})

Then('the conversation holds {int} inbound messages', async ({ request, world }, count: number) => {
  const state = getWebhooks(world)
  const { messages } = await onlyConversationMessages(request, state.hubId, requireAdmin(state))
  expect(messages.map((m) => m.direction)).toEqual(Array<string>(count).fill('inbound'))
})

Then('the hub has no conversation', async ({ request, world }) => {
  const state = getWebhooks(world)
  expect(await TestDB.countRows('conversations', 'hub_id', state.hubId)).toBe(0)
  if (state.admin) expect(await listConversations(request, state.hubId, state.admin)).toEqual([])
})

Then('the second hub has no conversation', async ({ request, world }) => {
  const { hubId, admin } = getWebhooks(world).second!
  expect(await TestDB.countRows('conversations', 'hub_id', hubId)).toBe(0)
  expect(await listConversations(request, hubId, admin)).toEqual([])
})

Then('the second hub has no conversation and its admin cannot open the message', async ({ request, world }) => {
  const state = getWebhooks(world)
  const second = state.second!
  expect(await listConversations(request, second.hubId, second.admin)).toEqual([])

  const admin = requireAdmin(state)
  const { id } = await onlyConversationMessages(request, state.hubId, admin)
  // Even handed everything the server stores for the thread, their device opens
  // none of its keys: it holds no epoch of the groups they are sealed to.
  await loadHubKeyringViaApi(request, state.hubId, second.admin.seedHex, admin.seedHex)
  const threadKeys = await apiGet<ThreadGenerationsResponse>(request, `/hubs/${state.hubId}/conversations/${id}/thread-keys`, admin.seedHex)
  expect(threadKeys.status).toBe(200)
  expect(threadKeys.data.generations.length).toBeGreaterThan(0)
  for (const generation of threadKeys.data.generations) {
    await expect(v2CallViaApi(request, second.admin.seedHex, 'adoptThread', { hub: state.hubId, generation }))
      .rejects.toThrow(/^no_held_epoch/)
  }
  const throughOwnHub = await apiGet(request, `/hubs/${second.hubId}/conversations/${id}/messages`, second.admin.seedHex)
  expect(throughOwnHub.status).toBe(404)
  const throughFirstHub = await apiGet(request, `/hubs/${state.hubId}/conversations/${id}/messages`, second.admin.seedHex)
  expect(throughFirstHub.status).toBe(403)
})

Then('no table stores the text {string}', async ({ world }, text: string) => {
  expect(await TestDB.tablesContaining(`${text} ${getWebhooks(world).ref}`)).toEqual([])
})

Then("no table stores the sender's user id", async ({ world }) => {
  expect(await TestDB.tablesContaining(whatsAppUserId(getWebhooks(world)))).toEqual([])
})

Then("no table stores the Telegram group's id", async ({ world }) => {
  expect(await TestDB.tablesContaining(String(telegramGroupId(getWebhooks(world))))).toEqual([])
})

Then('the verification answers with the challenge', async ({ world }) => {
  const state = getWebhooks(world)
  expect(state.answer!.status).toBe(200)
  expect(state.answer!.body).toBe(state.ref)
})

Then('the verification is refused without echoing the challenge', async ({ world }) => {
  const state = getWebhooks(world)
  expect(state.answer!.status).toBe(403)
  expect(state.answer!.body).not.toContain(state.ref)
})

// No public route answers it, so it meets the authentication every other API request does.
Then('the GET is turned away as unauthenticated', async ({ world }) => {
  expect(getWebhooks(world).answer!.status).toBe(401)
})
