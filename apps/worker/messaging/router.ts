import { Hono, type Context } from 'hono'
import type { AppEnv, Env } from '../types'
import type { MessagingChannelType, WhatsAppConfig } from '@shared/types'
import type { MessagingAdapter, IncomingMessage } from './adapter'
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
import { checkWebhookReplay, releaseWebhookReplay } from '../services/webhook-replay'
import { InboundUnreadableError } from '../services/conversations'
import { getDb } from '../db'
import { ServiceError } from '../services/service-error'
import { isIpInCidrs } from '../middleware/webhook-ip-allowlist'
import { getClientIp } from '../lib/client-ip'
import { webhookAuth } from '../middleware/webhook-auth'
import { hasHubPermission } from '@shared/permissions'

const logger = createLogger('messaging')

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
 * RCS webhook verification (GET).
 * Google RBM sends a GET request to verify webhook ownership during setup.
 */
messaging.get('/rcs/webhook', async (c) => {
  // Google RBM webhook verification — just return 200
  return c.text('OK', 200)
})

/**
 * Messaging webhook handler.
 * Each channel has its own webhook URL:
 *   /api/messaging/sms/webhook?hub={hubId}
 *   /api/messaging/whatsapp/webhook?hub={hubId}
 *   /api/messaging/signal/webhook?hub={hubId}
 *
 * webhookAuth provides content-type enforcement and IP allowlisting. Each adapter
 * validates its own provider-specific webhook signature, and only an authenticated
 * delivery claims a replay slot.
 */
messaging.post('/:channel/webhook',
  webhookAuth({
    provider: 'messaging',
    // Twilio, SignalWire and Plivo deliver SMS form-encoded (their adapters
    // read `formData()`); JSON alone 415'd every one of those messages at a
    // URL the provider had accepted, so inbound SMS was lost silently (#2068).
    allowedContentTypes: ['application/json', 'application/x-www-form-urlencoded'],
    // Replay is checked below, after the signature: a slot claimed here would
    // be taken by a delivery that was then refused, and the genuine delivery of
    // the same body would be answered as a duplicate and dropped.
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

  // Validate webhook signature
  const isValid = await adapter.validateWebhook(c.req.raw)
  if (!isValid) {
    logger.error(`Webhook signature FAILED for ${channel}`)
    return new Response('Forbidden', { status: 403 })
  }

  // An inbound message belongs to a hub, and only the URL can say which (#2395).
  // The messaging senders are deployment-wide (`messagingConfig`), so unlike a
  // voice call, whose dialled number names its hub, the receiving address does
  // not identify one. A message that named no hub used to be stored as a hubless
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

  // W05-H02: Replay protection — return idempotent 200 for duplicate deliveries
  const bodyText = await c.req.raw.clone().text()
  const isFirst = await checkWebhookReplay(getDb(), channel, bodyText, 300)
  if (!isFirst) {
    logger.info(`Messaging webhook replay detected for ${channel}, returning idempotent 200`)
    return new Response('OK', { status: 200 })
  }

  // Try to parse as status update first (if adapter supports it)
  if (adapter.parseStatusWebhook) {
    try {
      const rawStatusUpdate = await adapter.parseStatusWebhook(c.req.raw)
      // Normalize to array (Signal can batch multiple timestamps per receipt)
      const statusUpdates = rawStatusUpdate
        ? Array.isArray(rawStatusUpdate) ? rawStatusUpdate : [rawStatusUpdate]
        : []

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

        return c.json({ ok: true })
      }
    } catch {
      // Not a status update, continue to parse as message
    }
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
      const refused = await adapter.parseIncomingMessage(c.req.raw)
      if (isOptOut(refused.body)) await recordOptOut(services, refused, hubId, c.env.MESSAGING_HASH_KEY)
    } catch (err) {
      logger.error(`Could not check a refused ${channel} message for an opt-out`, err)
    }
    return c.json({ error: `${channel} is not enabled for this hub` }, 403)
  }

  // Signal-specific: handle reactions and typing indicators
  if (channel === 'signal' && adapter instanceof SignalAdapter) {
    try {
      const signalPayload = await c.req.raw.clone().json() as SignalWebhookPayload

      // Handle typing indicators — broadcast as ephemeral event
      const typing = adapter.parseTypingIndicator(signalPayload)
      if (typing) {
        publishEvent(c.env, KIND_TYPING_INDICATOR, {
          type: 'typing',
          sender: typing.sender,
          isTyping: typing.isTyping,
          channelType: 'signal',
          timestamp: typing.timestamp,
        }, hubId)
        return c.json({ ok: true })
      }

      // Handle reactions — store and broadcast
      const reaction = adapter.parseReaction(signalPayload)
      if (reaction) {
        publishEvent(c.env, KIND_MESSAGE_REACTION, {
          type: 'message:reaction',
          emoji: reaction.emoji,
          targetAuthor: reaction.targetAuthor,
          targetTimestamp: reaction.targetTimestamp,
          isRemove: reaction.isRemove ?? false,
          sender: signalPayload.envelope.sourceUuid ?? signalPayload.envelope.source,
          channelType: 'signal',
        }, hubId)
        return c.json({ ok: true })
      }

      // If this is a receipt-only message (no dataMessage), skip message parsing
      if (!signalPayload.envelope.dataMessage) {
        // Already handled by parseStatusWebhook above, or it's an unknown envelope type
        return c.json({ ok: true })
      }
    } catch {
      // Failed to parse as JSON for Signal-specific handling; fall through to normal parsing
    }
  }

  // Parse the incoming message
  let incoming: IncomingMessage
  try {
    incoming = await adapter.parseIncomingMessage(c.req.raw)
  } catch (err) {
    logger.error(`Failed to parse ${channel} webhook`, err)
    return c.json({ error: 'Failed to parse message' }, 400)
  }

  // The one place a messaging contact is hashed: per-hub keyed, from the same
  // identifier the sealed reply address holds. The hash names the thread and
  // feeds blast keywords, the firehose observer and the audit entry below; no
  // adapter hashes, so there is no second value that could disagree with it.
  const senderHash = messagingContactHash(incoming.senderIdentifier, hubId, c.env.MESSAGING_HASH_KEY)

  // Who can read it, resolved before anything acts on the message (#1034): the
  // hub's own admin readers — its admins' registered devices and its escrow
  // key. With none, the message is refused here, ahead of every side effect,
  // rather than stored where no admin could ever open it. A STOP is still
  // honoured, exactly as on a switched-off channel.
  const adminReaders = await services.identity.readersFor(hubId, 'admin')
  if (adminReaders.length === 0) {
    if (isOptOut(incoming.body)) await recordOptOut(services, incoming, hubId, c.env.MESSAGING_HASH_KEY)
    return refuseUnreadableInbound(c, channel, hubId, bodyText)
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

  // Keyword interception for blast subscribe/unsubscribe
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
  let convResult: Awaited<ReturnType<typeof services.conversations.handleIncoming>>
  try {
    convResult = await services.conversations.handleIncoming(incoming, senderHash, adminReaders, hubId)
  } catch (err) {
    if (err instanceof InboundUnreadableError) return refuseUnreadableInbound(c, channel, hubId, bodyText)
    throw err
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

  // Return 200 to acknowledge webhook (providers expect fast acknowledgment)
  return c.json({ ok: true })
})

/**
 * Refuse an inbound message no admin of its hub could read (#1034,
 * `InboundUnreadableError`), loudly and recoverably: an error-level log naming
 * the hub, the replay slot handed back so a redelivery is processed, and a 503
 * with `Retry-After` so the provider records the failure and keeps the message
 * in its own log. Never a 200 for a message that was not stored.
 */
async function refuseUnreadableInbound(
  c: Context<AppEnv>,
  channel: string,
  hubId: string,
  bodyText: string,
): Promise<Response> {
  logger.error(
    `Inbound ${channel} message REFUSED: hub has no admin reader (no hub admin has a registered device and the hub has no escrow key). ` +
    'A hub admin must sign in on a device, or set the hub escrow key.',
    { hubId, channel },
  )
  try {
    await releaseWebhookReplay(getDb(), channel, bodyText)
  } catch (err) {
    logger.error('Could not release the replay slot of a refused inbound message; a redelivery will be answered as a duplicate', {
      hubId,
      channel,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  c.header('Retry-After', '60')
  return c.json({ error: 'No admin of this hub can read inbound messages yet' }, 503)
}

/** Every identifier this message itself carries for its sender. */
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
