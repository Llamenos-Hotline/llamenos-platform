/**
 * Regression test for #1140: inbound messages are persisted with `hub_id` NULL.
 *
 * `messaging/router.ts` read the hub from the webhook's `?hub=` query parameter
 * and uses it for the relay event and the push notification — but did not pass
 * it to `conversations.handleIncoming()`, whose `hubId` parameter is the hub the
 * conversation belongs to. Every inbound conversation was therefore created with
 * `hub_id = NULL`, and `GET /hubs/:hubId/conversations` filters on
 * `eq(conversations.hubId, hubId)` — so no hub's list could ever show it. The
 * desktop client only ever calls the hub-scoped path (`src/client/lib/api/client.ts`
 * `hubPath`), so an inbound message was invisible on desktop.
 *
 * CI never caught this because the *dev simulation* route
 * (`apps/worker/routes/dev.ts` `/test-simulate/incoming-message`) accepts a
 * `hubId` in its body and forwards it. Every backend BDD messaging scenario goes
 * through that route and so exercised a hub-scoped conversation that production
 * could not produce: the harness supplied the argument production omitted.
 *
 * This test drives the REAL webhook route. Do not reintroduce a hub-bearing
 * simulation shim here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import type { Services } from '@worker/services'
import type { MessagingAdapter, IncomingMessage } from '@worker/messaging/adapter'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'

vi.mock('@worker/lib/service-factories')
vi.mock('@worker/services/webhook-replay', () => ({
  checkWebhookReplay: vi.fn().mockResolvedValue(true),
  isWebhookReplay: vi.fn().mockResolvedValue(false),
}))
vi.mock('@worker/db', () => ({ getDb: vi.fn().mockReturnValue({}) }))
vi.mock('@worker/lib/ws-events', () => ({ publishEvent: vi.fn() }))
import { getMessagingAdapterFromService } from '@worker/lib/service-factories'
import { publishEvent } from '@worker/lib/ws-events'
import { isWebhookReplay } from '@worker/services/webhook-replay'

const HUB = '9f2c1b64-0000-4000-8000-0000000000aa'

const incoming: IncomingMessage = {
  channelType: 'sms',
  externalId: 'SM-1140',
  senderIdentifier: '+15551110000',
  body: 'hello',
  timestamp: '2026-10-03T00:00:00.000Z',
}

function makeAdapter(): MessagingAdapter {
  return {
    validateWebhook: vi.fn().mockResolvedValue(true),
    deliveryTarget: vi.fn().mockResolvedValue({}),
    parseIncomingMessage: vi.fn().mockResolvedValue(incoming),
  } as unknown as MessagingAdapter
}

function makeServices() {
  return {
    audit: { log: vi.fn().mockResolvedValue(undefined) },
    hubs: {
      getMessagingAssignment: vi.fn().mockResolvedValue({ held: { hubId: HUB }, activeHubIds: [HUB] }),
    },
    messagingConfig: {
      getMessagingConfig: vi.fn().mockResolvedValue(null),
      isHubChannelEnabled: vi.fn().mockResolvedValue(true),
    },
    incidents: { signal: vi.fn().mockResolvedValue(undefined) },
    blasts: {
      handleSubscriberKeyword: vi.fn().mockResolvedValue(undefined),
      getBlastSettings: vi.fn().mockResolvedValue({ subscribeKeyword: 'JOIN' }),
      findDeliveryByExternalId: vi.fn().mockResolvedValue(null),
    },
    messagingSuppression: { suppress: vi.fn().mockResolvedValue('suppression') },
    signalIdentity: { getLinkedIdentifiers: vi.fn().mockResolvedValue([]) },
    conversations: {
      isIncomingStored: vi.fn().mockResolvedValue(false),
      handleIncoming: vi.fn().mockResolvedValue({
        conversationId: 'conv-1140',
        messageId: 'msg-1140',
        isNew: false,
        status: 'active',
      }),
      getById: vi.fn().mockResolvedValue({ id: 'conv-1140', assignedTo: null, channelType: 'sms' }),
    },
  } as unknown as Services
}

async function createApp(services: Services) {
  const { default: messaging } = await import('@worker/messaging/router')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    c.env = {
      ADMIN_PUBKEY: 'a'.repeat(64),
      ADMIN_DECRYPTION_PUBKEY: 'c'.repeat(64),
      HMAC_SECRET: 'b'.repeat(64),
      MESSAGING_HASH_KEY: 'f'.repeat(64),
    } as unknown as AppEnv['Bindings']
    await next()
  })
  app.route('/api/messaging', messaging)
  return app
}

describe('inbound messaging webhook hub scoping — #1140', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getMessagingAdapterFromService).mockResolvedValue(makeAdapter())
  })

  it('passes the hub the delivery was bound to to handleIncoming so the conversation is created in that hub', async () => {
    const services = makeServices()
    const app = await createApp(services)

    const res = await app.request(`/api/messaging/sms/webhook?hub=${HUB}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-1140' }),
    })

    expect(res.status).toBe(200)
    expect(services.conversations.handleIncoming).toHaveBeenCalledTimes(1)
    // Third argument is the hub the conversation belongs to. Omitting it writes
    // hub_id NULL, which no hub-scoped list query can match.
    const [, , hubArg] = vi.mocked(services.conversations.handleIncoming).mock.calls[0]
    expect(hubArg).toBe(HUB)
  })

  // #2395: a hubless conversation is readable through no route (#2381 removed
  // the unscoped one), is never pushed, and is sealed for admins only. #3954: the
  // hub is the one the instance administrator gave the channel, never the URL's.
  it('stores the message under the hub the channel was given to, whatever hub the URL names', async () => {
    const services = makeServices()
    const app = await createApp(services)

    for (const url of ['/api/messaging/sms/webhook', '/api/messaging/sms/webhook?hub=no-such-hub']) {
      const res = await app.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'SM-3954' }),
      })
      expect(res.status).toBe(200)
    }
    expect(vi.mocked(services.conversations.handleIncoming).mock.calls.map(([, , hub]) => hub)).toEqual([HUB, HUB])
  })

  it('refuses a delivery nobody gave a hub with a 503, and stores nothing', async () => {
    const services = makeServices()
    vi.mocked(services.hubs.getMessagingAssignment).mockResolvedValueOnce({ held: null, activeHubIds: [HUB, 'hub-b'] })
    const app = await createApp(services)

    const res = await app.request(`/api/messaging/sms/webhook?hub=${HUB}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-3954-unassigned' }),
    })

    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'channel_unassigned' })
    expect(services.conversations.handleIncoming).not.toHaveBeenCalled()
  })

  it('refuses a delivery whose hub is archived with a 503, and hands it to no other hub', async () => {
    const services = makeServices()
    vi.mocked(services.hubs.getMessagingAssignment).mockResolvedValueOnce({ held: { hubId: 'archived-hub' }, activeHubIds: [HUB] })
    const app = await createApp(services)

    const res = await app.request(`/api/messaging/sms/webhook?hub=${HUB}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-3954-archived' }),
    })

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('300')
    expect(await res.json()).toMatchObject({ code: 'hub_archived' })
    expect(services.conversations.handleIncoming).not.toHaveBeenCalled()
  })

  it("records a STOP it refuses, for the Signal account that has shown the number too (#4281)", async () => {
    const uuid = '0b6f2c1e-1111-4222-8333-444455556666'
    const adapter = makeAdapter()
    vi.mocked(adapter.parseIncomingMessage).mockResolvedValue({ ...incoming, body: 'STOP' })
    vi.mocked(getMessagingAdapterFromService).mockResolvedValue(adapter)
    const services = makeServices()
    vi.mocked(services.hubs.getMessagingAssignment).mockResolvedValueOnce({ held: null, activeHubIds: [HUB, 'other-hub'] } as never)
    vi.mocked(services.signalIdentity.getLinkedIdentifiers).mockResolvedValue([uuid, incoming.senderIdentifier])

    const res = await (await createApp(services)).request('/api/messaging/sms/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-4281-unassigned' }),
    })

    expect(res.status).toBe(503)
    expect(services.messagingSuppression.suppress).toHaveBeenCalledWith({
      channel: 'sms',
      identifiers: [incoming.senderIdentifier, uuid],
      sourceExternalId: incoming.externalId,
    })
  })

  // A receipt for a message sent before its channel moved is the sending hub's. The
  // binding names the hub the channel reaches now; the receipt's event goes to the
  // hub of the message's own conversation, never the new one.
  it("publishes a delivery receipt to the hub of the message's conversation, not the hub the channel moved to", async () => {
    const services = makeServices()
    const OLD_HUB = '9f2c1b64-0000-4000-8000-0000000000bb'
    const adapter = {
      ...makeAdapter(),
      parseStatusWebhook: vi.fn().mockResolvedValue({ externalId: 'SM-sent-by-a', status: 'delivered', timestamp: '2026-12-23T00:00:00.000Z' }),
    } as unknown as MessagingAdapter
    vi.mocked(getMessagingAdapterFromService).mockResolvedValue(adapter)
    const updateMessageStatus = vi.fn().mockResolvedValue({ conversationId: 'conv-a', messageId: 'msg-a', status: 'delivered', hubId: OLD_HUB })
    Object.assign(services.conversations, { updateMessageStatus })
    const app = await createApp(services)

    const res = await app.request('/api/messaging/sms/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-sent-by-a' }),
    })

    expect(res.status).toBe(200)
    expect(updateMessageStatus).toHaveBeenCalledTimes(1)
    expect(vi.mocked(publishEvent).mock.calls.map(([, , content, hub]) => [(content as { type: string }).type, hub])).toEqual([['message:status', OLD_HUB]])
  })

  it('publishes nothing for a receipt whose message is not found', async () => {
    const services = makeServices()
    const adapter = {
      ...makeAdapter(),
      parseStatusWebhook: vi.fn().mockResolvedValue({ externalId: 'SM-unknown', status: 'delivered', timestamp: '2026-12-23T00:00:00.000Z' }),
    } as unknown as MessagingAdapter
    vi.mocked(getMessagingAdapterFromService).mockResolvedValue(adapter)
    Object.assign(services.conversations, { updateMessageStatus: vi.fn().mockResolvedValue({ found: false }) })
    const app = await createApp(services)

    const res = await app.request('/api/messaging/sms/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    expect(publishEvent).not.toHaveBeenCalled()
  })

  // An event already dealt with is acknowledged before anything reads whose it is:
  // its channel moving, or its hub being archived, since then neither refuses the
  // retry nor stores it a second time under another hub.
  it('acknowledges a retry of an event already dealt with even when its hub has since been archived', async () => {
    const services = makeServices()
    vi.mocked(services.hubs.getMessagingAssignment).mockResolvedValue({ held: { hubId: 'archived-hub' }, activeHubIds: [HUB] })
    vi.mocked(isWebhookReplay).mockResolvedValueOnce(true)
    const app = await createApp(services)

    const res = await app.request('/api/messaging/sms/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-already-stored' }),
    })

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OK')
    expect(services.hubs.getMessagingAssignment).not.toHaveBeenCalled()
    expect(services.conversations.handleIncoming).not.toHaveBeenCalled()
  })

  it('reads no assignment before the signature, so the route cannot be used to probe them', async () => {
    const services = makeServices()
    const adapter = makeAdapter()
    vi.mocked(adapter.validateWebhook).mockResolvedValueOnce(false)
    vi.mocked(getMessagingAdapterFromService).mockResolvedValue(adapter)
    const app = await createApp(services)

    const res = await app.request('/api/messaging/sms/webhook?hub=no-such-hub', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'SM-2395-unsigned' }),
    })

    expect(res.status).toBe(403)
    expect(services.hubs.getMessagingAssignment).not.toHaveBeenCalled()
  })
})
