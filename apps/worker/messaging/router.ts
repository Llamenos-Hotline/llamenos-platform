import { Hono, type Context } from 'hono'
import type { AppEnv, Env } from '../types'
import type { MessagingChannelType, WhatsAppConfig } from '@shared/types'
import type { DeliveryTarget, MessagingAdapter, IncomingMessage, MessageStatusUpdate } from './adapter'
import { getMessagingAdapterFromService } from '../lib/service-factories'
import { audit } from '../services/audit'
import { KIND_MESSAGE_NEW, KIND_CONVERSATION_ASSIGNED, KIND_MESSAGE_REACTION, KIND_TYPING_INDICATOR } from '@shared/event-kinds'
import { publishEvent } from '../lib/ws-events'
import { createPushDispatcherFromService } from '../lib/push-dispatch'
import { createLogger } from '../lib/logger'
import { messagingContactHash, subscriberHashes } from '../lib/messaging-contact-hash'
import { backgroundTask } from '../lib/hono-compat'
import type { Services } from '../services'
import { SignalAdapter } from './signal/adapter'
import type { SignalWebhookPayload } from './signal/types'
import { OPT_IN_KEYWORDS } from '../services/messaging-suppression'
import { observeFirehoseMessage } from './firehose-observer'
import { refuseIfChannelDisabled } from './channel-guard'
import { checkWebhookReplay, isWebhookReplay } from '../services/webhook-replay'
import { DuplicateInboundError, InboundUnreadableError, type StoredInbound } from '../services/conversations'
import { bindDeliveryToHub } from './hub-binding'
import { getDb } from '../db'
import { ServiceError } from '../services/service-error'
import { isIpInCidrs } from '../middleware/webhook-ip-allowlist'
import { getClientIp } from '../lib/client-ip'
import { webhookAuth } from '../middleware/webhook-auth'
import { WEBHOOK_ACCEPTANCE_SPAN_S } from '../lib/webhook-freshness'
import { hasHubPermission } from '@shared/permissions'

const logger = createLogger('messaging')

/**
 * How long an event's replay slot is kept: at least as long as a dated delivery
 * stays acceptable. A stored message stays a duplicate after that by its provider id.
 */
const REPLAY_WINDOW_S = WEBHOOK_ACCEPTANCE_SPAN_S

const messaging = new Hono<AppEnv>()

/**
 * WhatsApp webhook verification (GET).
 * Meta's Cloud API sends a GET request with hub.mode, hub.verify_token, hub.challenge
 * to verify webhook ownership during setup.
 */
messaging.get('/whatsapp/webhook', async (c) => {
  const mode = c.req.query('hub.mode')
  const token = c.req.query('hub.verify_token')
  const challenge = c.req.query('hub.challenge')

  if (mode !== 'subscribe' || !token || !challenge) {
    return c.text('Bad request', 400)
  }

  // Read WhatsApp config to check verify token
  const services = c.get('services')
  try {
    const config = await services.messagingConfig.getMessagingConfig()
    const waConfig = config?.whatsapp as WhatsAppConfig | null
    if (waConfig?.verifyToken && token === waConfig.verifyToken) {
      return c.text(challenge)
    }
  } catch { /* fall through */ }

  return c.text('Forbidden', 403)
})

/**
 * Messaging webhook handler.
 * Each channel has its own webhook URL:
 *   /api/messaging/sms/webhook?hub={hubId}
 *   /api/messaging/whatsapp/webhook?hub={hubId}
 *   /api/messaging/signal/webhook?hub={hubId}
 *
 * webhookAuth provides content-type enforcement and IP allowlisting. Each adapter
 * validates its own provider-specific webhook signature.
 *
 * Each message or event of a delivery claims its own replay slot, and only once it
 * has been dealt with. For a message that is the transaction that stores it, so any
 * answer other than 200 leaves the provider's retry to do what is left (#3938, #3950).
 */
messaging.post('/:channel/webhook',
  webhookAuth({
    provider: 'messaging',
    // Twilio, SignalWire and Plivo deliver SMS form-encoded (their adapters
    // read `formData()`); JSON alone 415'd every one of those messages at a
    // URL the provider had accepted, so inbound SMS was lost silently (#2068).
    allowedContentTypes: ['application/json', 'application/x-www-form-urlencoded'],
    // Replay is handled below: a slot claimed here would be taken by a delivery
    // that was then refused or failed, and the provider's retry of the same body
    // would be answered as a duplicate and dropped.
    skipReplay: true,
  }),
  async (c) => {
  const channel = c.req.param('channel') as MessagingChannelType
  const validChannels: MessagingChannelType[] = ['sms', 'whatsapp', 'signal', 'rcs', 'telegram']
  if (!validChannels.includes(channel)) {
    return c.json({ error: 'Unknown channel' }, 404)
  }

  // The hub is named by the webhook URL (`?hub=`); see the check after the signature.
  const url = new URL(c.req.url)
  const hubId = url.searchParams.get('hub') || undefined
  const services = c.get('services')

  let adapter: MessagingAdapter
  try {
    adapter = await getMessagingAdapterFromService(channel, services, services.messagingSuppression, c.env.WEBHOOK_BASE_URL ?? '')
  } catch {
    return c.json({ error: `${channel} channel is not configured` }, 404)
  }

  // W05-H03: IP allowlist (opt-in via <CHANNEL>_WEBHOOK_IPS env var)
  const cidrKey = `${channel.toUpperCase()}_WEBHOOK_IPS`
  const cidrs = (c.env as unknown as Record<string, string | undefined>)[cidrKey]
  if (cidrs) {
    const cidrList = cidrs.split(',').map(s => s.trim()).filter(Boolean)
    const clientIp = getClientIp(c.req.raw)
    if (!clientIp || !isIpInCidrs(clientIp, cidrList)) {
      logger.warn(`Messaging webhook IP not in allowlist for ${channel}`, { clientIp })
      return new Response('Forbidden', { status: 403 })
    }
  }

  // A provider's setup handshake arrives at the same URL, ahead of any delivery.
  const setupAnswer = await adapter.answerSetupRequest?.(c.req.raw)
  if (setupAnswer) return setupAnswer

  // Validate webhook signature
  const isValid = await adapter.validateWebhook(c.req.raw)
  if (!isValid) {
    logger.error(`Webhook signature FAILED for ${channel}`)
    return new Response('Forbidden', { status: 403 })
  }

  // An inbound message belongs to a hub, and the URL has to name it (#2395).
  // The messaging senders are deployment-wide (`messagingConfig`), so the receiving
  // address does not always identify one. A message that named no hub used to be stored as a hubless
  // conversation: never pushed, sealed for admins only, and since #2381 readable
  // through no route at all. It is refused instead — loudly, here and in the
  // provider's delivery log — and the URLs we hand out always carry `?hub=`.
  // Checked after the signature, so an unauthenticated caller cannot use it to
  // probe which hub ids exist.
  if (!hubId) {
    logger.error(`Messaging webhook for ${channel} names no hub — refused; configure the provider with the hub's webhook URL (?hub=)`)
    return c.json({ error: 'Webhook URL names no hub (?hub=)' }, 400)
  }
  try {
    await services.hubs.getHub(hubId)
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) {
      logger.error(`Messaging webhook for ${channel} names an unknown hub — refused`, { hubId })
      return c.json({ error: 'Unknown hub' }, 404)
    }
    throw err
  }

  // One delivery can carry several messages and statuses (Meta batches them). Each
  // is bound, claimed and stored on its own: one that fails leaves the others
  // stored, and the provider's retry of the whole delivery adds only what is missing.
  let events: Request[]
  try {
    events = adapter.splitDelivery ? await adapter.splitDelivery(c.req.raw) : [c.req.raw]
  } catch (err) {
    logger.error(`Failed to parse ${channel} webhook`, err)
    return c.json({ error: 'Failed to parse message' }, 400)
  }

  const answers: Array<Response | null> = []
  let failure: { error: unknown } | undefined
  for (const event of events) {
    try {
      answers.push(await handleEvent(c, { adapter, channel, hubId, services }, event))
    } catch (error) {
      // The name only: the first is rethrown below, and a query error carries its parameters.
      logger.error(`Failed to process a ${channel} webhook event`, { hubId, error: error instanceof Error ? error.name : typeof error })
      failure ??= { error }
    }
  }
  // Anything but a 200 has the provider send the delivery again.
  if (failure) throw failure.error
  const refused = answers.find((answer) => answer !== null && !answer.ok)
  if (refused) return refused

  if (answers.length > 0 && answers.every((answer) => answer === null)) {
    logger.info(`Messaging webhook replay detected for ${channel}, returning idempotent 200`)
    return new Response('OK', { status: 200 })
  }
  // Return 200 to acknowledge webhook (providers expect fast acknowledgment)
  return c.json({ ok: true })
})

/**
 * Deal with one message or event of an authenticated delivery, as `request`.
 * Returns the answer it calls for, or null when it was already dealt with.
 */
async function handleEvent(
  c: Context<AppEnv>,
  { adapter, channel, hubId, services }: {
    adapter: MessagingAdapter
    channel: MessagingChannelType
    hubId: string
    services: Services
  },
  request: Request,
): Promise<Response | null> {
  // The URL's word is not enough where the provider does not sign it: the same
  // delivery would pass at every hub's URL. Confirm the hub before anything acts on it.
  let target: DeliveryTarget
  try {
    target = await adapter.deliveryTarget(request)
  } catch (err) {
    logger.error(`Failed to parse ${channel} webhook`, err)
    return c.json({ error: 'Failed to parse message' }, 400)
  }
  const binding = await bindDeliveryToHub(services, hubId, channel, target)
  if (binding === 'other-hub') {
    logger.error(`Messaging webhook for ${channel} was delivered to a hub it does not belong to — refused; check the webhook URL set at the provider`, { hubId })
    return c.json({ error: 'This delivery does not belong to the hub its URL names' }, 403)
  }
  if (binding === 'unassigned') return refuseUnassigned(c, services, adapter, request, channel, hubId)

  // W05-H02: Replay protection — an event already dealt with is acknowledged.
  // Only read here. The slot is claimed once the event has been dealt with.
  // Keyed on what the signature covers, so a re-encoded copy is the same event.
  const signed = adapter.replayKey ? await adapter.replayKey(request) : await request.clone().text()
  const eventKey = `${hubId}\n${signed}`
  if (await isWebhookReplay(getDb(), channel, eventKey)) return null
  /** Acknowledge an event that stores no message (a receipt, a reaction, a typing indicator). */
  const acknowledge = async () => {
    await checkWebhookReplay(getDb(), channel, eventKey, REPLAY_WINDOW_S)
    return c.json({ ok: true })
  }

  // Try to parse as status update first (if adapter supports it). Only parsing may
  // fail quietly; a receipt that could not be recorded is an error the provider retries.
  let statusUpdates: MessageStatusUpdate[] = []
  if (adapter.parseStatusWebhook) {
    try {
      // Normalize to array (Signal can batch multiple timestamps per receipt)
      statusUpdates = [await adapter.parseStatusWebhook(request) ?? []].flat()
    } catch {
      // Not a status update, continue to parse as message
    }
  }
  if (statusUpdates.length > 0) {
    for (const statusUpdate of statusUpdates) {
      const result = await services.conversations.updateMessageStatus(statusUpdate)

      if ('conversationId' in result && result.conversationId && 'messageId' in result && result.messageId) {
        // Publish status update to WebSocket relay
        publishEvent(c.env, KIND_MESSAGE_NEW, {
          type: 'message:status',
          conversationId: result.conversationId,
          messageId: result.messageId,
          status: statusUpdate.status,
          timestamp: statusUpdate.timestamp,
        }, hubId)
      }

      // Also correlate with blast deliveries (non-blocking)
      if (statusUpdate.externalId) {
        backgroundTask(c,
          correlateBlastDeliveryStatus(services, statusUpdate.externalId, statusUpdate.status, statusUpdate.failureReason)
        )
      }
    }
    return acknowledge()
  }

  // The hub's own switch for this channel (#2384). Everything below is inbound
  // contact — a message, a reaction, a typing indicator — and a hub that has
  // turned the channel off must not process any of it. Delivery receipts for
  // messages we already sent were reconciled above and are not contact. The
  // refusal is signalled to the hub (record-severity incident), never silent.
  //
  // One exception: a STOP is still recorded as an opt-out. STOP is always
  // honoured (TCPA compliance), and outbound blasts do not consult the switch,
  // so a STOP dropped while the channel is paused would let the hub message
  // somebody who asked it to stop. Nothing else about the message is kept.
  if (await refuseIfChannelDisabled(services, hubId, channel)) {
    try {
      const refused = await adapter.parseIncomingMessage(request)
      if (isOptOut(refused.body)) await recordOptOut(services, refused, hubId, c.env.MESSAGING_HASH_KEY)
    } catch (err) {
      logger.error(`Could not check a refused ${channel} message for an opt-out`, err)
    }
    return c.json({ error: `${channel} is not enabled for this hub` }, 403)
  }

  // Signal-specific: handle reactions and typing indicators
  if (channel === 'signal' && adapter instanceof SignalAdapter) {
    const event = await parseSignalEvent(adapter, request)

    // Typing indicators — broadcast as ephemeral event
    if (event?.typing) {
      const { typing } = event
      publishEvent(c.env, KIND_TYPING_INDICATOR, {
        type: 'typing',
        sender: typing.sender,
        isTyping: typing.isTyping,
        channelType: 'signal',
        timestamp: typing.timestamp,
      }, hubId)
      return acknowledge()
    }

    if (event?.reaction) {
      const { reaction, envelope } = event
      publishEvent(c.env, KIND_MESSAGE_REACTION, {
        type: 'message:reaction',
        emoji: reaction.emoji,
        targetAuthor: reaction.targetAuthor,
        targetTimestamp: reaction.targetTimestamp,
        isRemove: reaction.isRemove ?? false,
        sender: envelope.sourceUuid ?? envelope.source,
        channelType: 'signal',
      }, hubId)
      return acknowledge()
    }

    // No dataMessage: a receipt handled by parseStatusWebhook above, or an unknown envelope type
    if (event && !event.envelope.dataMessage) return acknowledge()
  }

  // Parse the incoming message
  let incoming: IncomingMessage
  try {
    incoming = await adapter.parseIncomingMessage(request)
  } catch (err) {
    logger.error(`Failed to parse ${channel} webhook`, err)
    return c.json({ error: 'Failed to parse message' }, 400)
  }

  // The one place a messaging contact is hashed: per-hub keyed, from the same
  // identifier the sealed reply address holds. The hash names the thread and
  // feeds blast keywords, the firehose observer and the audit entry below; no
  // adapter hashes, so there is no second value that could disagree with it.
  const senderHash = messagingContactHash(incoming.senderIdentifier, hubId, c.env.MESSAGING_HASH_KEY)

  // Telegram numbers messages per chat, so one person's private and group messages
  // can share an id. The stored id names the chat too, hashed as a contact is: in
  // a private chat, the chat id is their Telegram user id.
  const toStore = incoming.chatIdentifier
    ? {
        ...incoming,
        externalId: `${messagingContactHash(incoming.chatIdentifier, hubId, c.env.MESSAGING_HASH_KEY)}:${incoming.externalId}`,
      }
    : incoming

  // Already stored, though its replay slot has expired: nothing below may run again.
  // A replayed START would otherwise lift an opt-out the person sent after it.
  if (await services.conversations.isIncomingStored(senderHash, toStore.externalId)) return null

  // Who can read it, resolved before anything acts on the message (#1034): the
  // hub's own admin readers — its admins' registered devices and its escrow
  // key. With none, the message is refused here, ahead of every side effect,
  // rather than stored where no admin could ever open it. A STOP is still
  // honoured, exactly as on a switched-off channel.
  const adminReaders = await services.identity.readersFor(hubId, 'admin')
  if (adminReaders.length === 0) {
    if (isOptOut(incoming.body)) await recordOptOut(services, incoming, hubId, c.env.MESSAGING_HASH_KEY)
    return refuseUnreadableInbound(c, channel, hubId)
  }

  // Keyword interception for blast subscribe/unsubscribe. Before the store, so a
  // STOP is recorded even when the message is not; a retry only repeats it.
  if (incoming.body) {
    const normalizedBody = incoming.body.trim().toUpperCase()
    // STOP is always recognized (TCPA compliance) — on a switched-off channel too, above
    if (isOptOut(incoming.body)) {
      await recordOptOut(services, incoming, hubId, c.env.MESSAGING_HASH_KEY)
      // Still forward to conversation for logging
    } else {
      // START / UNSTOP: the one message that lifts an opt-out, for exactly the
      // identifiers it carries (never a number merely recorded for the sender).
      if (OPT_IN_KEYWORDS.has(normalizedBody)) {
        await services.messagingSuppression.clear(incoming.channelType, carriedIdentifiers(incoming))
      }
      // Check if it matches the subscribe keyword
      try {
        const settings = await services.blasts.getBlastSettings(hubId)
        if (normalizedBody === settings.subscribeKeyword.toUpperCase()) {
          await services.blasts.handleSubscriberKeyword(hubId, {
            identifier: incoming.senderIdentifier,
            ...await subscriberHashesFor(services, incoming, hubId, c.env.MESSAGING_HASH_KEY, { includeRecorded: false }),
            externalId: incoming.externalId,
            keyword: normalizedBody,
            channel: incoming.channelType,
          })
        }
      } catch { /* blast settings not configured — ignore */ }
    }
  }

  // Forward to ConversationsService for processing.
  //
  // #1140: `hubId` must be forwarded. It is read from `?hub=` above and used for
  // the relay event and the push below, but was omitted here — so every inbound
  // conversation was created with `hub_id = NULL`, and
  // `GET /hubs/:hubId/conversations` filters on `eq(conversations.hubId, hubId)`.
  //
  // The reader set re-checked inside `handleIncoming` can only be empty here if
  // the hub's last readable admin lost their device between the check above and
  // this call; it is refused the same way.
  let convResult: StoredInbound
  try {
    convResult = await services.conversations.handleIncoming(toStore, senderHash, adminReaders, hubId, (tx) =>
      checkWebhookReplay(tx, channel, eventKey, REPLAY_WINDOW_S))
  } catch (err) {
    if (err instanceof DuplicateInboundError) return null
    if (err instanceof InboundUnreadableError) return refuseUnreadableInbound(c, channel, hubId)
    throw err
  }

  // Identity trust tracking: record/refresh the sender's Signal identity on
  // first (and every subsequent) contact. SignalIdentityService.recordIdentity
  // already existed with full trust-level logic (TOFU/auto/manual) and a
  // unit-test suite but had no caller anywhere in the app — this is the
  // missing wire-up. No per-message identity-key fingerprint is available
  // from the signal-cli-rest-api webhook payload (only from its separate
  // /v1/identities polling endpoint, not yet integrated), so fingerprint is
  // omitted here; this call only ever takes the "new identity" branch, never
  // the "key changed" branch, until that polling integration exists.
  if (channel === 'signal') {
    const sourceNumber = incoming.metadata?.source
    const sourceUuid = incoming.metadata?.sourceUuid
    if (sourceNumber && sourceUuid) {
      backgroundTask(c,
        services.messagingConfig.getMessagingConfig()
          .then(config => services.signalIdentity.recordIdentity({
            hubId,
            number: sourceNumber,
            uuid: sourceUuid,
            // Honor the admin's configured trust policy (e.g. 'manual' review
            // for new contacts) instead of silently defaulting to 'tofu'.
            trustMode: config.signal?.trustMode,
          }))
          .then(() => undefined)
      )
    }
  }

  // Firehose observer: buffer Signal group messages for inference agents
  if (channel === 'signal' && incoming.metadata?.groupId && incoming.body) {
    backgroundTask(c,
      observeFirehoseMessage(services.firehose, {
        signalGroupId: incoming.metadata.groupId,
        senderIdentifier: incoming.senderIdentifier,
        senderIdentifierHash: senderHash,
        senderUsername: incoming.metadata?.sourceName ?? senderHash.slice(0, 8),
        content: incoming.body,
        timestamp: new Date(incoming.timestamp),
        hubId,
      })
    )
  }

  // Publish new inbound message event to the webhook's hub — clients subscribe per hub
  publishEvent(c.env, KIND_MESSAGE_NEW, {
    type: 'message:new',
    conversationId: convResult.conversationId,
    channelType: channel,
  }, hubId)

  // Auto-assignment for new conversations
  if (convResult.isNew && convResult.status === 'waiting') {
    backgroundTask(c,
      tryAutoAssign(services, c.env, convResult.conversationId, channel, hubId)
    )
  }

  // Push notification to assigned volunteer for new messages (Epic 86)
  if (convResult.conversationId) {
    backgroundTask(c,(async () => {
      try {
        // Fetch the conversation to get the assigned volunteer
        const conv = await services.conversations.getById(convResult.conversationId)
        if (conv.assignedTo) {
          const dispatcher = createPushDispatcherFromService(c.env, services.identity, services.shifts)
          await dispatcher.sendToVolunteer(conv.assignedTo, {
            hubId,
            type: 'message',
            conversationId: convResult.conversationId,
            channelType: conv.channelType,
          }, {
            hubId,
            type: 'message',
            conversationId: convResult.conversationId,
            channelType: conv.channelType,
          })
        }
      } catch (e) {
        logger.error('Push dispatch failed for conversation', { conversationId: convResult.conversationId, error: e })
      }
    })())
  }

  // Audit the incoming message (no PII — only hashed identifier)
  backgroundTask(c,
    audit(services.audit, 'messageReceived', 'system', {
      channel,
      senderHash,
    }, undefined, hubId)
  )

  return c.json({ ok: true })
}

/**
 * Refuse an inbound message no admin of its hub could read (#1034,
 * `InboundUnreadableError`), loudly and recoverably: an error-level log naming
 * the hub, and a 503 with `Retry-After` so the provider records the failure and
 * keeps the message in its own log. Its replay slot was never claimed, so the
 * redelivery is processed. Never a 200 for a message that was not stored.
 */
function refuseUnreadableInbound(c: Context<AppEnv>, channel: string, hubId: string): Response {
  logger.error(
    `Inbound ${channel} message REFUSED: hub has no admin reader (no hub admin has a registered device and the hub has no escrow key). ` +
    'A hub admin must sign in on a device, or set the hub escrow key.',
    { hubId, channel },
  )
  c.header('Retry-After', '60')
  return c.json({ error: 'No admin of this hub can read inbound messages yet' }, 503)
}

/**
 * Refuse a delivery no instance administrator has given a hub, on a deployment
 * with several (`hub-binding.ts`): stored under the wrong hub, it would be read by
 * people it was not sent to. 503, so the provider retries until it is assigned.
 *
 * A STOP is still recorded. It was sent to the deployment's one sender on this
 * channel, and the opt-out record is deployment-wide, so it needs no hub.
 */
async function refuseUnassigned(
  c: Context<AppEnv>,
  services: Services,
  adapter: MessagingAdapter,
  request: Request,
  channel: MessagingChannelType,
  hubId: string,
): Promise<Response> {
  logger.error(
    `Inbound ${channel} delivery REFUSED: there are several hubs and nothing says which this channel's messages are for. ` +
    "An instance administrator adds the channel's receiving number to its hub's phone numbers, " +
    'or assigns the channel: PUT /api/provider-setup/numbers {"hubId": "...", "channels": ["..."]}.',
    { hubId, channel },
  )
  let refused: IncomingMessage | null = null
  try {
    refused = await adapter.parseIncomingMessage(request.clone())
  } catch {
    // A receipt or another event: there is no message to look for a STOP in.
  }
  if (refused && isOptOut(refused.body)) {
    await services.messagingSuppression.suppress({
      channel,
      identifiers: carriedIdentifiers(refused),
      sourceExternalId: refused.externalId,
    })
  }
  c.header('Retry-After', '300')
  return c.json({ error: 'No hub has been assigned this channel, and the delivery does not say which it is for' }, 503)
}

/** The Signal envelope and what it carries besides a message, or null when the body is not one. */
async function parseSignalEvent(adapter: SignalAdapter, request: Request) {
  try {
    const payload = await request.clone().json() as SignalWebhookPayload
    return {
      envelope: payload.envelope,
      typing: adapter.parseTypingIndicator(payload),
      reaction: adapter.parseReaction(payload),
    }
  } catch {
    return null
  }
}

/** Is this message an opt-out (STOP)? */
function isOptOut(body: string | undefined): boolean {
  return body?.trim().toUpperCase() === 'STOP'
}

/** File the sender's STOP: unsubscribe them from blasts and suppress every identifier recorded for them. */
async function recordOptOut(
  services: Services,
  incoming: IncomingMessage,
  hubId: string,
  messagingHashKey: string,
): Promise<void> {
  await services.blasts.handleSubscriberKeyword(hubId, {
    identifier: incoming.senderIdentifier,
    ...await subscriberHashesFor(services, incoming, hubId, messagingHashKey, { includeRecorded: true }),
    externalId: incoming.externalId,
    keyword: 'STOP',
    channel: incoming.channelType,
  })
}

/** Every identifier this message itself carries for its sender. */
function carriedIdentifiers(incoming: IncomingMessage): string[] {
  return [incoming.senderIdentifier, ...(incoming.aliases ?? [])]
}

/**
 * The hashes a blast subscriber is filed and found under for this sender, and the
 * identifiers they came from (the suppression record is filed, or cleared, under
 * the same ones). Every identifier the webhook carried counts: Signal's UUID and
 * phone number, and, when the envelope hides the number (phone-number privacy),
 * the number a previous message from this UUID recorded. A STOP matched on one
 * shape alone would leave the same person subscribed under the other.
 *
 * The recorded number is server-linked, not carried by this message, so only an
 * opt-out may use it: widening a re-subscribe through it could grant consent to a
 * row the sender never named.
 */
async function subscriberHashesFor(
  services: Services,
  incoming: IncomingMessage,
  hubId: string,
  messagingHashKey: string,
  { includeRecorded }: { includeRecorded: boolean },
) {
  const identifiers = carriedIdentifiers(incoming)
  if (includeRecorded && incoming.channelType === 'signal' && identifiers.length === 1) {
    const known = await services.signalIdentity.getIdentityByUuid(hubId, incoming.senderIdentifier)
    if (known?.number) identifiers.push(known.number)
  }
  return { identifiers, ...subscriberHashes(incoming.channelType, identifiers, hubId, messagingHashKey) }
}

/**
 * Try to auto-assign a new conversation to an available volunteer.
 * This runs in background via backgroundTask() to not delay webhook response.
 */
async function tryAutoAssign(
  services: Services,
  env: Env,
  conversationId: string,
  channelType: MessagingChannelType,
  hubId: string,
): Promise<void> {
  try {
    // 1. Check if auto-assign is enabled
    const messagingConfig = await services.messagingConfig.getMessagingConfig()
    if (!messagingConfig?.autoAssign) return

    const maxConcurrent = messagingConfig.maxConcurrentPerUser || 3

    // 2. Get the conversation's hub's on-shift volunteers
    const onShiftPubkeys = await services.shifts.getCurrentVolunteers(hubId)
    if (onShiftPubkeys.length === 0) return

    // 3. Get user details to filter by channel capability. No seal is opened to
    // choose an assignee (#2181): a row whose name or number will not open
    // cannot stop this conversation being assigned.
    const { users: allUsers } = await services.identity.listUserFacts()
    const { roles: roleDefs } = await services.roles.getRoles()
    // The assignee must be able to claim conversations in the conversation's
    // hub — a volunteer removed from the hub may linger in its shift roster (#1037).
    const canClaimHere = (v: (typeof allUsers)[number]) =>
      hasHubPermission(v.roles, v.hubRoles ?? [], roleDefs, hubId, 'conversations:claim')
    const onShiftVolunteers = allUsers.filter(v =>
      onShiftPubkeys.includes(v.pubkey) &&
      v.active &&
      !v.onBreak &&
      v.messagingEnabled !== false &&
      canClaimHere(v)
    )

    // Filter by channel capability
    const eligibleVolunteers = onShiftVolunteers.filter(v => {
      // If no channels specified, volunteer can handle all
      if (!v.supportedMessagingChannels || v.supportedMessagingChannels.length === 0) {
        return true
      }
      return v.supportedMessagingChannels.includes(channelType)
    })

    if (eligibleVolunteers.length === 0) return

    // 4. Load is counted per PERSON, across every hub they belong to — on purpose.
    // `maxConcurrentPerUser` lives on the deployment-wide messaging config and caps
    // how many conversations one volunteer is holding at once, which is a limit on
    // that person's attention, not on one hub's queue: a volunteer at the cap in
    // hub A has no spare capacity for hub B. Only the count leaves the service, so
    // no other hub's conversation is disclosed here (#2395).
    const loads = await services.conversations.getAllVolunteerLoads()

    // 5. Find least-loaded volunteer under max capacity
    let bestCandidate: string | null = null
    let lowestLoad = Infinity

    for (const vol of eligibleVolunteers) {
      const currentLoad = loads[vol.pubkey] || 0
      if (currentLoad < maxConcurrent && currentLoad < lowestLoad) {
        lowestLoad = currentLoad
        bestCandidate = vol.pubkey
      }
    }

    if (!bestCandidate) return // All volunteers at capacity

    // 6. Auto-assign the conversation via service
    await services.conversations.claim(conversationId, bestCandidate)

    // Publish assignment to the conversation's hub — clients subscribe per hub
    publishEvent(env, KIND_CONVERSATION_ASSIGNED, {
      type: 'conversation:assigned',
      conversationId,
      assignedTo: bestCandidate,
      autoAssigned: true,
    }, hubId)

    logger.info('Auto-assigned conversation', { conversationId, assignedTo: bestCandidate.slice(0, 8) })
  } catch (err) {
    logger.error('Auto-assignment failed', err)
  }
}

/**
 * Correlate a messaging provider delivery status with blast deliveries.
 * If the externalId matches a blast delivery, update its status accordingly.
 */
async function correlateBlastDeliveryStatus(
  services: Services,
  externalId: string,
  status: import('../types').MessageDeliveryStatus,
  failureReason?: string,
): Promise<void> {
  try {
    const delivery = await services.blasts.findDeliveryByExternalId(externalId)
    if (!delivery) return // Not a blast delivery

    switch (status) {
      case 'delivered':
      case 'read':
        await services.blasts.markDeliveryDelivered(delivery.id)
        break
      case 'failed':
        await services.blasts.markDeliveryFailed(
          delivery.id,
          failureReason ?? 'Delivery failed (provider)',
          delivery.attempts,
        )
        break
      // 'sent' and 'pending' are already tracked at send time
    }

    // Sync blast stats (non-blocking)
    await services.blasts.syncBlastStats(delivery.blastId)
  } catch (err) {
    logger.error('Blast delivery correlation failed', err)
  }
}

export default messaging
