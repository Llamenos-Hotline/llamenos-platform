import { Hono, type Context } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv, EncryptedMessage } from '../types'
import type { MessagingChannelType } from '@shared/types'
import { routeOutboundMessage } from '../messaging/delivery-router'
import { checkPermission, requirePermission } from '../middleware/permission-guard'
import { listConversationsQuerySchema, sendMessageBodySchema, updateConversationBodySchema, conversationResponseSchema, messageResponseSchema, conversationListResponseSchema, messageListResponseSchema, conversationStatsResponseSchema, volunteerLoadResponseSchema, type ConversationListResponse, type MessageListResponse } from '@protocol/schemas/conversations'
import { postThreadGenerationBodySchema, threadGenerationsResponseSchema, type ThreadGenerationsResponse } from '@protocol/schemas/sealed'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { paginationSchema } from '@protocol/schemas/common'
import { authErrors, notFoundError } from '../openapi/helpers'
import { audit } from '../services/audit'
import { canClaimChannel, getClaimableChannels } from '@shared/permissions'
import { KIND_MESSAGE_NEW, KIND_CONVERSATION_ASSIGNED } from '@shared/event-kinds'
import { createPushDispatcherFromService } from '../lib/push-dispatch'
import type { WakePayload, FullPushPayload } from '../types'
import { publishEvent } from '../lib/ws-events'
import { withRetry, isRetryableError } from '../lib/retry'
import { getCircuitBreaker, CircuitOpenError } from '../lib/circuit-breaker'
import { incCounter } from './metrics'
import type { Services } from '../services'
import { createLogger } from '../lib/logger'
import { resourceInPathHub } from '../lib/hub-scope'
import { devSurfacesEnabled } from '../lib/dev-surfaces'
import { ServiceError } from '../services/service-error'
import { V2RejectedError } from '../services/group-keys'
import { toConversationResponse, toMessageResponse, type MessageContent } from '../services/conversations'

const logger = createLogger('routes.conversations')

const conversations = new Hono<AppEnv>()

// Conversations exist only inside a hub, and so does this router (#2381). It is
// mounted solely under /hubs/:hubId, where hubContext has proven membership and
// replaced `permissions` with the caller's set IN THAT HUB. Outside a hub the
// handlers would see no hub filter and the caller's global permissions — every
// hub's waiting queue, served to anyone with a session. Refused here rather than
// trusted to the mount table, so a stray unscoped mount fails closed.
conversations.use('*', async (c, next) => {
  if (!c.get('hubId')) return c.json({ error: 'Conversations are hub-scoped: use /hubs/:hubId/conversations' }, 404)
  return next()
})

/** The request's hub. Always set past the guard above; the check narrows the type. */
function requireHubId(c: Context<AppEnv>): string {
  const hubId = c.get('hubId')
  if (!hubId) throw new ServiceError(404, 'Conversations are hub-scoped: use /hubs/:hubId/conversations')
  return hubId
}

// Inside /hubs/:hubId every /:id route may only touch a conversation of that
// hub (#2011). Registered before the handlers so no route can opt out; a
// conversation of another hub is a 404, the same as a missing one.
const conversationInPathHub = resourceInPathHub({
  param: 'id',
  skip: new Set(['stats', 'load']),
  load: (services, id, hubId) => services.conversations.getByIdForHub(id, hubId),
})
conversations.use('/:id/*', conversationInPathHub)

/** Dispatch push notification to a specific user (Epic 86) */
function dispatchPushToUser(
  env: AppEnv['Bindings'],
  services: Services,
  userPubkey: string,
  wake: WakePayload,
  full: FullPushPayload,
): void {
  try {
    const dispatcher = createPushDispatcherFromService(env, services.identity, services.shifts)
    dispatcher.sendToVolunteer(userPubkey, wake, full).catch((e) => {
      logger.error('Push dispatch to user failed', e)
    })
  } catch (e) {
    logger.error('Push dispatch setup failed', e)
  }
}

/**
 * The channels whose waiting queue a member without `conversations:read-all`
 * may see: those their hub permissions let them claim, narrowed to their own
 * configured channels when they have set any, and none at all when messaging
 * is off for them. The same three gates `POST /:id/claim` applies, so the list
 * never offers a conversation the claim would refuse. Empty means NO waiting
 * conversation — never "unfiltered".
 */
function visibleWaitingChannels(permissions: string[], user: AppEnv['Variables']['user']): string[] {
  if (user.messagingEnabled === false) return []
  const claimable = getClaimableChannels(permissions)
  const own = user.supportedMessagingChannels
  return own && own.length > 0 ? claimable.filter(ch => (own as readonly string[]).includes(ch)) : claimable
}

/**
 * GET /conversations — one page of this hub's conversations the caller may see.
 *
 * One shape for every caller (`conversationListResponseSchema`); permissions
 * choose the rows, not the payload. With `conversations:read-all` that is the
 * whole hub. Without it, it is the caller's own conversations plus the waiting
 * queue on the channels they may claim — one predicate in one query, so the
 * filters, `total` and the page all describe the same set.
 */
conversations.get('/',
  describeRoute({
    tags: ['Conversations'],
    summary: 'List conversations',
    responses: {
      200: {
        description: 'One page of the conversations visible to the caller',
        content: {
          'application/json': {
            schema: resolver(conversationListResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('query', listConversationsQuerySchema),
  async (c) => {
    const services = c.get('services')
    const permissions = c.get('permissions')
    const query = c.req.valid('query')

    const result = await services.conversations.list({
      hubId: requireHubId(c),
      status: query.status,
      channelType: query.channel,
      assignedTo: query.assignedTo,
      // Never reports: those are listed by /reports under the reports permissions.
      type: 'conversation',
      contactHash: query.contactHash,
      visibleTo: checkPermission(permissions, 'conversations:read-all')
        ? undefined
        : { pubkey: c.get('pubkey'), waitingChannels: visibleWaitingChannels(permissions, c.get('user')) },
      limit: query.limit,
      offset: (query.page - 1) * query.limit,
    })

    return c.json({
      conversations: result.conversations.map(toConversationResponse),
      total: result.total,
      page: query.page,
      limit: query.limit,
    } satisfies ConversationListResponse)
  },
)

/**
 * GET /conversations/stats — conversation metrics
 */
conversations.get('/stats',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Get conversation statistics',
    responses: {
      200: {
        description: 'Conversation metrics',
        content: { 'application/json': { schema: resolver(conversationStatsResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  requirePermission('conversations:read-assigned'),
  async (c) => {
    const services = c.get('services')
    const stats = await services.conversations.getStats(requireHubId(c))
    return c.json(stats)
  },
)

/**
 * GET /conversations/load — get volunteer load counts (active conversations per volunteer)
 * Admin only — used for reassignment UI
 */
conversations.get('/load',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Get volunteer conversation load counts',
    responses: {
      200: {
        description: 'Volunteer load counts',
        content: { 'application/json': { schema: resolver(volunteerLoadResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const permissions = c.get('permissions')
    const canReadAll = checkPermission(permissions, 'conversations:read-all')
    if (!canReadAll) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    const services = c.get('services')
    const loads = await services.conversations.getAllVolunteerLoads(requireHubId(c))
    return c.json({ loads })
  },
)

/**
 * GET /conversations/:id — get single conversation
 */
conversations.get('/:id',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Get a single conversation',
    responses: {
      200: {
        description: 'Conversation details',
        content: {
          'application/json': {
            schema: resolver(conversationResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const canReadAll = checkPermission(permissions, 'conversations:read-all')

    const conv = await services.conversations.getByIdForHub(id, requireHubId(c))

    // Non-admins can only view their assigned or waiting conversations
    if (!canReadAll && conv.assignedTo !== pubkey && conv.status !== 'waiting') {
      return c.json({ error: 'Forbidden' }, 403)
    }

    return c.json(toConversationResponse(conv))
  },
)

/**
 * Whether the caller may read a conversation: `conversations:read-all`, its
 * assignee, or — while it waits — a responder on its channel. The same set the
 * thread key is sealed to (`threadReadersFor`), so the route never serves a
 * thread its own keys would not open for the caller.
 */
function mayReadConversation(c: Context<AppEnv>, conv: { assignedTo: string | null; status: string; channelType: string }): boolean {
  const permissions = c.get('permissions')
  if (checkPermission(permissions, 'conversations:read-all')) return true
  if (conv.assignedTo === c.get('pubkey')) return true
  return conv.status === 'waiting' && visibleWaitingChannels(permissions, c.get('user')).includes(conv.channelType)
}

/**
 * GET /conversations/:id/thread-keys — every thread-key generation (wire §2.7).
 * A client adopts each one its groups open, and mints the next when the
 * current one no longer serves the thread's readers.
 */
conversations.get('/:id/thread-keys',
  describeRoute({
    tags: ['Conversations'],
    summary: 'List a conversation\'s thread-key generations',
    responses: {
      200: { description: 'Every generation, in order', content: { 'application/json': { schema: resolver(threadGenerationsResponseSchema) } } },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const conv = await services.conversations.getByIdForHub(id, requireHubId(c))
    if (!mayReadConversation(c, conv)) return c.json({ error: 'Forbidden' }, 403)
    return c.json({ generations: await services.conversations.threadGenerations(id) } satisfies ThreadGenerationsResponse)
  },
)

/**
 * POST /conversations/:id/thread-keys — a client-minted generation (rules 3, 4):
 * the first opening client's generation 2, or the next one after a claim,
 * a transfer or a rotation of a reader group. 409 if another client won the
 * race; the loser re-reads and adopts the winner's.
 */
conversations.post('/:id/thread-keys',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Publish the next thread-key generation',
    responses: {
      201: { description: 'Stored (a 400 names the crate\'s or the reader rule\'s closed refusal code)' },
      409: { description: 'Another generation won the race (code thread_generation_conflict)' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('json', postThreadGenerationBodySchema),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const conv = await services.conversations.getByIdForHub(id, requireHubId(c))
    if (!mayReadConversation(c, conv)) return c.json({ error: 'Forbidden' }, 403)
    const { generation } = c.req.valid('json')
    await services.conversations.putThreadGeneration(id, c.get('pubkey'), generation)
    // Open threads re-read their keys now, not on their next refresh. The
    // event names the thread and generation only — never key material.
    publishEvent(c.env, KIND_CONVERSATION_ASSIGNED, {
      type: 'conversation:thread-key',
      conversationId: id,
      gen: generation.record.gen,
    }, conv.hubId)
    return c.json({ ok: true }, 201)
  },
)

/**
 * GET /conversations/:id/messages — paginated messages
 */
conversations.get('/:id/messages',
  describeRoute({
    tags: ['Conversations'],
    summary: 'List messages in a conversation',
    responses: {
      200: {
        description: 'Paginated messages',
        content: {
          'application/json': {
            schema: resolver(messageListResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('query', paginationSchema),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const query = c.req.valid('query')

    // Verify access
    const conv = await services.conversations.getByIdForHub(id, requireHubId(c))
    if (!mayReadConversation(c, conv)) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    const result = await services.conversations.listMessages(id, {
      limit: query.limit,
      offset: (query.page - 1) * query.limit,
    })

    return c.json({
      messages: result.messages.map(toMessageResponse),
      total: result.total,
      page: query.page,
      limit: query.limit,
    } satisfies MessageListResponse)
  },
)

/**
 * POST /conversations/:id/messages — send outbound message
 * Body: { id, sealed, plaintextForSending }
 * On an external channel (SMS/WhatsApp/Signal/RCS) `plaintextForSending` is REQUIRED:
 * it is what the carrier transmits, and the server keeps no plaintext to rebuild it
 * from. It is handed to the messaging adapter and then discarded — never stored or
 * logged. A request without it is refused 422 before anything is written (#2500).
 */
conversations.post('/:id/messages',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Send an outbound message',
    responses: {
      201: {
        description: 'Message created',
        content: {
          'application/json': {
            schema: resolver(messageResponseSchema),
          },
        },
      },
      422: { description: 'Refused: an external-channel send needs plaintextForSending (code plaintext_for_sending_required), or a client-sealed message names no admin reader. Nothing is stored.' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('json', sendMessageBodySchema),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const canSendAny = checkPermission(permissions, 'conversations:send-any')

    // Verify access
    const conv = await services.conversations.getByIdForHub(id, requireHubId(c))
    if (!canSendAny && conv.assignedTo !== pubkey) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    const body = c.req.valid('json')

    // Normalize: `body` field is an alias for `plaintextForSending`
    const plaintextForSending = body.plaintextForSending ?? body.body

    // An outbound message on an external channel carries TWO things: the sealed
    // copy for the hub's readers, and the plaintext the carrier transmits. The
    // server keeps no plaintext, so it cannot rebuild the second from the first.
    // A request without it used to be stored as `pending` and never handed to any
    // provider — the volunteer saw a reply that went nowhere (#2500). Refuse it
    // here, before anything is sealed, sent or stored, so no client — present or
    // future — can regress into that silently. The refusal is counted and logged:
    // a defence nobody can see is a defence nobody can trust (rule V).
    if (conv.channelType !== 'web' && !plaintextForSending?.trim()) {
      incCounter('llamenos_outbound_message_refused_total', { reason: 'no_plaintext', channel: conv.channelType })
      logger.warn('outbound message REFUSED: external-channel send carries no plaintextForSending, so no carrier could transmit it', {
        conversationId: id,
        channel: conv.channelType,
        hadSealedCopy: Boolean(body.sealed),
      })
      return c.json({
        error: 'plaintextForSending is required to send on an external channel: the sealed copy is for the hub\'s readers, the carrier transmits the plaintext',
        code: 'plaintext_for_sending_required',
      }, 422)
    }

    // What the hub's readers keep (#2961 §2.7). A client-sealed message is
    // the `message` tier, sealed to the thread's current generation; the
    // server checks it reaches exactly the thread's readers. Without one, the
    // server seals the plaintext it must hand the carrier anyway, to the same
    // readers, and discards it. Plaintext is never stored.
    if (conv.channelType === 'web' && !body.sealed) {
      return c.json({ error: 'A web-channel message is sealed by the client: sealed is required', code: 'sealed_required' }, 400)
    }
    if (body.sealed && !body.id) {
      return c.json({ error: 'A client-sealed message names its id: the content AAD binds it', code: 'id_required' }, 400)
    }
    const content: MessageContent = body.sealed
      ? { format: CRYPTO_FORMAT_V2, sealed: body.sealed }
      : { format: CRYPTO_FORMAT_V2, plaintext: plaintextForSending ?? '' }
    const messageId = body.id ?? crypto.randomUUID()
    // Checked before the carrier sees anything: a reply the hub could not
    // store readably is refused whole, not sent and then lost. `addMessage`
    // checks again under the row lock.
    await services.conversations.checkMessageContent(id, messageId, content)

    // Build the message with initial pending status
    let status: EncryptedMessage['status'] = 'pending'
    let externalId: string | undefined
    let failureReason: string | undefined

    // The carrier is handed the plaintext on every external channel: from here on
    // the reply may reach the contact, so it must also reach the hub's record.
    const handedToCarrier = Boolean(plaintextForSending) && conv.channelType !== 'web'
    if (handedToCarrier) {
      try {
        const identifier = await services.conversations.getContactIdentifier(id)

        const messagingBreaker = getCircuitBreaker({
          name: `messaging:${conv.channelType}`,
          failureThreshold: 5,
          resetTimeoutMs: 30_000,
        })

        const { result } = await messagingBreaker.execute(() =>
          withRetry(
            () => routeOutboundMessage(
              {
                messagingConfig: services.messagingConfig,
                providerConfig: services.providerConfig,
                suppression: services.messagingSuppression,
                notifierUrl: c.env.SIGNAL_NOTIFIER_URL,
                notifierApiKey: c.env.SIGNAL_NOTIFIER_BEARER_TOKEN,
                env: c.env,
              },
              {
                channelType: conv.channelType as 'sms' | 'whatsapp' | 'signal',
                recipientIdentifier: identifier,
                identifierHash: conv.contactIdentifierHash,
                body: plaintextForSending!,
                conversationId: id,
              }
            ),
            {
              maxAttempts: 3,
              baseDelayMs: 300,
              maxDelayMs: 3000,
              isRetryable: (error) => {
                if (typeof error === 'object' && error !== null && 'success' in error) return false
                // Configuration errors are permanent — never retry
                if (error instanceof Error) {
                  const msg = error.message
                  if (msg.includes('not configured') || msg.includes('not enabled')) return false
                }
                return isRetryableError(error)
              },
              onRetry: (attempt, error) => {
                logger.warn(`sendMessage retry ${attempt} via ${conv.channelType}`, { error })
                incCounter('llamenos_retry_attempts_total', { service: 'messaging', operation: 'sendMessage' })
              },
            },
          )
        )

        if (result.success && result.externalId) {
          externalId = result.externalId
          status = 'sent'
        } else if (!result.success) {
          // `sent` means a provider accepted the message (#2551). A send the
          // provider never accepted — bridge unreachable, handset off, carrier
          // rejection — is `failed` with the reason, visible to the volunteer,
          // never a quiet "stored as sent": the caller receives nothing either
          // way, and only the honest state lets the volunteer know to retry.
          status = 'failed'
          failureReason = result.error
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Unknown error'
        const isNotConfigured = errMsg.includes('not configured') || errMsg.includes('not enabled')
            || err instanceof CircuitOpenError
        if (isNotConfigured) {
          // Same invariant as above: no provider accepted this message. On a
          // dev-surface host the delivery router substitutes the simulated
          // provider and this branch is never reached; anywhere else an
          // unconfigured channel or an open circuit is an honest failure.
          logger.error(`${conv.channelType} send failed — ${errMsg}`, { conversationId: id })
          status = 'failed'
          failureReason = errMsg
        } else {
          logger.error(`Failed to send outbound message via ${conv.channelType}`, err)
          status = 'failed'
          failureReason = errMsg
        }
      }
    } else if (conv.channelType === 'web') {
      status = 'delivered'
    }

    // Simulation/test flows may pin the provider id the message is stored with
    // (the delivery-receipt simulations match on it). On a dev-surface host the
    // pin wins even over the simulated provider's minted id; elsewhere it is
    // only ever a fallback for a send that produced no provider id at all.
    if (body.externalId && (devSurfacesEnabled(c.env) || !externalId)) {
      externalId = body.externalId
    }

    // Store the message via service
    const record = {
      id: messageId,
      conversationId: id,
      direction: 'outbound' as const,
      authorPubkey: pubkey,
      externalId,
      status,
      failureReason,
    }
    let msg: Awaited<ReturnType<typeof services.conversations.addMessage>>
    try {
      msg = await services.conversations.addMessage({ ...record, content })
    } catch (err) {
      // `checkMessageContent` ran before the send without the row lock; a claim,
      // transfer or rotation landing since can make the client's seal stale
      // (`thread_stale`, `stale_epoch`) once the carrier has already been handed
      // the reply. Refusing it now would leave the contact holding a reply the
      // thread never records, and the client's retry would send it twice. The
      // route still holds the plaintext the carrier transmitted, so the server
      // seals that to the thread's readers instead, as it does for any carrier
      // reply sent without a client seal. A web reply was never transmitted, so
      // its refusal stands and nothing is stored.
      if (!(err instanceof V2RejectedError) || !('sealed' in content) || !handedToCarrier || !plaintextForSending) throw err
      incCounter('llamenos_outbound_reply_server_sealed_total', { reason: err.reason, channel: conv.channelType })
      logger.warn('outbound reply: the client seal went stale after the carrier send; stored under the server seal', {
        conversationId: id,
        channel: conv.channelType,
        reason: err.reason,
      })
      msg = await services.conversations.addMessage({ ...record, content: { format: CRYPTO_FORMAT_V2, plaintext: plaintextForSending } })
    }

    // Publish new message event to the conversation's hub — clients subscribe per hub
    publishEvent(c.env, KIND_MESSAGE_NEW, {
      type: 'message:new',
      conversationId: id,
      channelType: 'outbound',
    }, conv.hubId)

    audit(c.get('services').audit, 'messageSent', pubkey, {
      conversationId: id,
      channel: conv.channelType,
    }, undefined, conv.hubId)

    return c.json(toMessageResponse(msg), 201)
  },
)

/**
 * PATCH /conversations/:id — update conversation (assign, close, reopen)
 */
conversations.patch('/:id',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Update a conversation (assign, close, reopen)',
    responses: {
      200: {
        description: 'Conversation updated',
        content: {
          'application/json': {
            schema: resolver(conversationResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('json', updateConversationBodySchema),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const canUpdate = checkPermission(permissions, 'conversations:update')
    const body = c.req.valid('json')

    // Only users with update permission or assigned volunteer can update
    const conv = await services.conversations.getByIdForHub(id, requireHubId(c))
    if (!canUpdate && conv.assignedTo !== pubkey) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    const updated = await services.conversations.update(id, body)

    // Publish status change to the conversation's hub — clients subscribe per hub
    const convEventType = body.status === 'closed' ? 'conversation:closed' : 'conversation:assigned'
    publishEvent(c.env, KIND_CONVERSATION_ASSIGNED, {
      type: convEventType,
      conversationId: id,
      assignedTo: body.assignedTo,
    }, conv.hubId)

    audit(c.get('services').audit, body.status === 'closed' ? 'conversationClosed' : 'conversationUpdated', pubkey, {
      conversationId: id,
    }, undefined, conv.hubId)

    return c.json(toConversationResponse(updated))
  },
)

/**
 * POST /conversations/:id/claim — volunteer claims a waiting conversation
 * Channel-specific permission check: volunteer must have claim permission for the conversation's channel
 */
conversations.post('/:id/claim',
  describeRoute({
    tags: ['Conversations'],
    summary: 'Claim a waiting conversation',
    responses: {
      200: {
        description: 'Conversation claimed',
        content: {
          'application/json': {
            schema: resolver(conversationResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const user = c.get('user')
    const hubId = requireHubId(c)

    // Fetch conversation to check channel type
    const conv = await services.conversations.getByIdForHub(id, hubId)

    // Check channel-specific claim permission
    if (!canClaimChannel(permissions, conv.channelType)) {
      return c.json({
        error: 'No permission to claim this channel type',
        channelType: conv.channelType,
        allowedChannels: getClaimableChannels(permissions),
      }, 403)
    }

    // Check user's supported messaging channels (if defined)
    if (user.supportedMessagingChannels && user.supportedMessagingChannels.length > 0) {
      if (!user.supportedMessagingChannels.includes(conv.channelType as MessagingChannelType)) {
        return c.json({
          error: 'User not configured for this channel',
          channelType: conv.channelType,
          supportedChannels: user.supportedMessagingChannels,
        }, 403)
      }
    }

    // Check if user has messaging enabled (defaults to true for backwards compatibility)
    if (user.messagingEnabled === false) {
      return c.json({ error: 'Messaging not enabled for this user' }, 403)
    }

    const claimed = await services.conversations.claim(id, pubkey)

    // Publish assignment to the conversation's hub — clients subscribe per hub
    publishEvent(c.env, KIND_CONVERSATION_ASSIGNED, {
      type: 'conversation:assigned',
      conversationId: id,
      assignedTo: pubkey,
    }, conv.hubId)

    // Push notification to assigned user (Epic 86)
    dispatchPushToUser(c.env, services, pubkey, {
      hubId,
      type: 'assignment',
      conversationId: id,
      channelType: conv.channelType,
    }, {
      hubId,
      type: 'assignment',
      conversationId: id,
      channelType: conv.channelType,
    })

    audit(c.get('services').audit, 'conversationClaimed', pubkey, {
      conversationId: id,
      channelType: conv.channelType,
    }, undefined, conv.hubId)

    return c.json(toConversationResponse(claimed))
  },
)

export default conversations
