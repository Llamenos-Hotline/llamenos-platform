/**
 * The inbound messaging webhook hands a message to the thread it belongs to,
 * and refuses — visibly and recoverably — one no reader could open (#1034).
 *
 * Who can open what is decided by the hub's chain, not by the router: an
 * inbound message is sealed by `ConversationsService.handleIncoming` to the
 * thread's key generation or reader groups (#2961, wire §2.7), and
 * `conversation-thread-keys.test.ts` opens it with the crate's real client
 * keyring. What the router owns, and what this file pins, is:
 *
 * - it resolves no reader itself — no env key (`ADMIN_DECRYPTION_PUBKEY`,
 *   `ADMIN_PUBKEY`) reaches the seal; the platform operator is not a hub
 *   reader (D1);
 * - a message no group could open is REFUSED with 503 and `Retry-After`, the
 *   replay slot left unclaimed so the provider's redelivery is processed —
 *   never a contentless record behind a 200;
 * - a STOP is honoured even when the message itself is refused;
 * - nothing else acts on a refused message: a subscribe keyword is handled only
 *   once the hub has stored the message (#3247 review), since the provider
 *   redelivers a refused one, and a START lifts an opt-out on the storing
 *   transaction itself, so a failed store leaves both to the retry (#3938).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import type { Services } from '@worker/services'
import type { MessagingAdapter, IncomingMessage } from '@worker/messaging/adapter'
import { InboundUnreadableError } from '@worker/services/conversations'
// The real ffi.ts uses bun:ffi to load a native .so — unavailable in the Vitest environment.
import '@worker/__tests__/mocks/llamenos-crypto-ffi'

vi.mock('@worker/lib/service-factories')
vi.mock('@worker/services/webhook-replay', () => ({
  checkWebhookReplay: vi.fn().mockResolvedValue(true),
  isWebhookReplay: vi.fn().mockResolvedValue(false),
}))
vi.mock('@worker/db', () => ({
  getDb: vi.fn().mockReturnValue({}),
}))
vi.mock('@worker/lib/ws-events', () => ({
  publishEvent: vi.fn(),
}))
import { getMessagingAdapterFromService } from '@worker/lib/service-factories'
import { checkWebhookReplay } from '@worker/services/webhook-replay'
import { fromProxy, trustTestProxy } from '../helpers/trusted-proxy'

const HUB = 'hub-test'

function incomingWith(body: string): IncomingMessage {
  return {
    channelType: 'sms',
    externalId: `SM-${crypto.randomUUID()}`,
    senderIdentifier: '+15551112283',
    body,
    timestamp: '2026-09-29T00:00:00.000Z',
  }
}

function setup(handleIncoming: ReturnType<typeof vi.fn>) {
  const services = {
    audit: { log: vi.fn().mockResolvedValue(undefined) },
    hubs: { getMessagingAssignment: vi.fn().mockResolvedValue({ held: { hubId: HUB }, activeHubIds: [HUB] }) },
    messagingConfig: { getMessagingConfig: vi.fn().mockResolvedValue(null) },
    blasts: {
      handleSubscriberKeyword: vi.fn().mockResolvedValue(undefined),
      getBlastSettings: vi.fn().mockResolvedValue({ subscribeKeyword: 'JOIN' }),
    },
    messagingSuppression: { clear: vi.fn().mockResolvedValue(true), suppress: vi.fn().mockResolvedValue(undefined) },
    signalIdentity: {
      getLinkedIdentifiers: vi.fn().mockResolvedValue([]),
      recordIdentity: vi.fn().mockResolvedValue({ isNew: false, keyChanged: false }),
    },
    firehose: {},
    conversations: {
      isIncomingStored: vi.fn().mockResolvedValue(false),
      handleIncoming,
      getById: vi.fn().mockResolvedValue({ id: 'conv-1', assignedTo: null, channelType: 'sms' }),
    },
  } as unknown as Services
  return services
}

async function createApp(services: Services, env: Record<string, string> = {}) {
  const { default: messaging } = await import('@worker/messaging/router')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    c.env = {
      // Both set, to show neither reaches the seal.
      ADMIN_PUBKEY: 'ad'.repeat(32),
      ADMIN_DECRYPTION_PUBKEY: 'de'.repeat(32),
      HMAC_SECRET: 'b'.repeat(64),
      MESSAGING_HASH_KEY: 'f'.repeat(64),
      ...env,
    } as unknown as AppEnv['Bindings']
    await next()
  })
  app.route('/api/messaging', messaging)
  return app
}

function post(app: Hono<AppEnv>) {
  return app.request(`/api/messaging/sms/webhook?hub=${HUB}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'SM' }),
  })
}

function adapterReturning(incoming: IncomingMessage) {
  vi.mocked(getMessagingAdapterFromService).mockResolvedValue({
    validateWebhook: vi.fn().mockResolvedValue(true),
    deliveryTarget: vi.fn().mockResolvedValue({}),
    parseIncomingMessage: vi.fn().mockResolvedValue(incoming),
  } as unknown as MessagingAdapter)
}

describe('inbound messaging webhook — the thread seals it, the router refuses what nobody could open (#1034, #2961)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('hands the message to its hub\'s thread with no reader list of its own: no env key is ever a reader (D1)', async () => {
    const handleIncoming = vi.fn().mockResolvedValue({ conversationId: 'conv-1', messageId: 'msg-1', isNew: true, status: 'waiting' })
    const app = await createApp(setup(handleIncoming))
    adapterReturning(incomingWith('I need help tonight'))

    const res = await post(app)

    expect(res.status).toBe(200)
    expect(handleIncoming).toHaveBeenCalledTimes(1)
    const args = handleIncoming.mock.calls[0]!
    // The message, its thread hash, its hub, and the claim that commits with it.
    expect(args).toHaveLength(4)
    expect(args[2]).toBe(HUB)
    expect(args[3]).toBeTypeOf('function')
    expect(JSON.stringify(args)).not.toContain('de'.repeat(32))
    expect(JSON.stringify(args)).not.toContain('ad'.repeat(32))
  })

  it('REFUSES with 503 — never a contentless record behind a 200 — when no group of the hub could open it', async () => {
    // Before #1034's fix this answered 200 and stored the message with empty
    // content and no reader: the provider believed it delivered and the text
    // was gone. Now nothing is stored, the provider is told to retry, and the
    // replay slot is never claimed, so that retry is processed, not deduplicated.
    const handleIncoming = vi.fn().mockRejectedValue(new InboundUnreadableError(HUB, 'unknown_group'))
    const app = await createApp(setup(handleIncoming))
    adapterReturning(incomingWith('I need help tonight'))

    const res = await post(app)

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('60')
    expect(await res.json()).toMatchObject({ code: 'inbound_unreadable' })
    // The router claims nothing itself: a slot claimed outside the storing
    // transaction would answer the redelivery as a duplicate 200.
    expect(checkWebhookReplay).not.toHaveBeenCalled()
  })

  it.each([
    ['epoch_memberless', 'admin group has no members', 'reader groups'],
    ['unknown_group', 'creates the hub\'s reader groups', 'admin group has no members'],
    ['epoch_unheld', 'lost in a restore from backup', 'admin group has no members'],
  ])('tells the operator what fixes a refusal for %s', async (reason, says, never) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const app = await createApp(setup(vi.fn().mockRejectedValue(new InboundUnreadableError(HUB, reason))))
      adapterReturning(incomingWith('I need help tonight'))
      expect((await post(app)).status).toBe(503)
      const logged = stderr.mock.calls.map(c => String(c[0])).filter(l => l.includes('REFUSED')).join('')
      expect(logged).toContain(says)
      expect(logged).not.toContain(never)
      if (reason === 'epoch_memberless') expect(logged).toContain('hubs:manage-members')
    } finally {
      stderr.mockRestore()
    }
  })

  it('honours a STOP even when the message itself is refused', async () => {
    const handleIncoming = vi.fn().mockRejectedValue(new InboundUnreadableError(HUB, 'no_hub_chain'))
    const services = setup(handleIncoming)
    const app = await createApp(services)
    adapterReturning(incomingWith('STOP'))

    const res = await post(app)

    expect(res.status).toBe(503)
    expect(services.blasts.handleSubscriberKeyword).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a subscribe keyword', 'JOIN'],
    ['an opt-in', 'START'],
  ])('acts on %s only once the hub has stored the message', async (_, body) => {
    const refusedServices = setup(vi.fn().mockRejectedValue(new InboundUnreadableError(HUB, 'unknown_group')))
    adapterReturning(incomingWith(body))
    expect((await post(await createApp(refusedServices))).status).toBe(503)
    expect(refusedServices.blasts.handleSubscriberKeyword).not.toHaveBeenCalled()
    expect(refusedServices.messagingSuppression.clear).not.toHaveBeenCalled()

    const tx = {}
    const stored = setup(vi.fn(async (_message, _hash, _hub, claimDelivery: (tx: object) => Promise<boolean>) => {
      expect(await claimDelivery(tx)).toBe(true)
      return { conversationId: 'conv-1', messageId: 'msg-1', isNew: false, status: 'active' }
    }))
    adapterReturning(incomingWith(body))
    expect((await post(await createApp(stored))).status).toBe(200)
    expect(vi.mocked(checkWebhookReplay).mock.calls.map(c => c[0])).toEqual([tx])
    if (body === 'JOIN') expect(stored.blasts.handleSubscriberKeyword).toHaveBeenCalledTimes(1)
    else expect(vi.mocked(stored.messagingSuppression.clear).mock.calls).toEqual([['sms', ['+15551112283'], tx]])
  })
})

describe('inbound messaging webhook — IP allowlist refusal', () => {
  // #4141: the address of a refused sender is not written to the log.
  it('refuses a sender outside the allowlist and logs the channel, never the address', async () => {
    const lines: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk))
      return true
    })
    const restore = trustTestProxy()
    try {
      const app = await createApp(setup(vi.fn()), { SMS_WEBHOOK_IPS: '198.51.100.0/24' })
      adapterReturning(incomingWith('hello'))

      const res = await app.request(fromProxy(new Request(`http://localhost/api/messaging/sms/webhook?hub=${HUB}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.7' },
        body: JSON.stringify({ id: 'SM' }),
      })))

      expect(res.status).toBe(403)
      const refusal = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.message === 'Messaging webhook IP not in allowlist for sms')
      expect(Object.keys(refusal ?? {}).sort()).toEqual(['level', 'message', 'namespace', 'timestamp'])
    } finally {
      restore()
      write.mockRestore()
    }
  })
})
