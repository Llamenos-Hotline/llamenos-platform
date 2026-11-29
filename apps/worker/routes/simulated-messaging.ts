/**
 * Simulated messaging routes — admin-only, hub-scoped, OUTSIDE the dev router.
 *
 * Mounted at /hubs/:hubId/simulated-messaging. The messaging counterpart of
 * simulated-telephony.ts: lets an admin on a test instance inject an inbound message from
 * a fictional sender, so a tester can see it arrive in the conversation list, claim it and
 * reply with no SMS provider, curl or shell.
 *
 * Unlike /test-simulate/* (dev router, 404 unless the dev surface is enabled AND the request
 * carries its shared secret), this is a real authenticated route: the caller needs
 * `settings:manage-messaging`, and the host must be one where `devSurfacesEnabled`
 * (lib/dev-surfaces.ts) holds, which refuses ENVIRONMENT=production before reading any flag.
 * The injection itself is `services/message-simulation.ts`, the same code the dev route runs.
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import {
  simulatedMessagingStatusResponseSchema as statusResponseSchema,
  simulateIncomingMessageBodySchema as simulateMessageBodySchema,
  simulateIncomingMessageResponseSchema as simulateMessageResponseSchema,
} from '@protocol/schemas/simulation'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { requirePermission } from '../middleware/permission-guard'
import { audit } from '../services/audit'
import { authErrors } from '../openapi/helpers'
import { isValidE164 } from '../lib/helpers'
import { devSurfacesEnabled } from '../lib/dev-surfaces'
import { simulateIncomingMessage, randomFictionalSenderNumber } from '../services/message-simulation'

const simulatedMessaging = new Hono<AppEnv>()

// Every route here is admin-only …
simulatedMessaging.use('*', requirePermission('settings:manage-messaging'))

// … and every mutating route additionally requires the host-level guard.
// /status stays reachable so a client can hide the affordance when it is unavailable;
// it reveals only a boolean, never why.
simulatedMessaging.use('*', async (c, next) => {
  if (c.req.path.endsWith('/status')) return next()
  if (!devSurfacesEnabled(c.env)) {
    return c.json({ error: 'Simulated messaging is not available on this host' }, 403)
  }
  return next()
})

simulatedMessaging.get('/status',
  describeRoute({
    tags: ['Simulated Messaging'],
    summary: 'Whether message simulation is available on this host',
    responses: {
      200: { description: 'Status', content: { 'application/json': { schema: resolver(statusResponseSchema) } } },
      ...authErrors,
    },
  }),
  (c) => c.json({ available: devSurfacesEnabled(c.env) }),
)

simulatedMessaging.post('/simulate/incoming-message',
  describeRoute({
    tags: ['Simulated Messaging'],
    summary: 'Simulate an inbound message through the real conversation path',
    description: 'Seals the message for the hub\'s admin readers and files it under the sender\'s thread exactly as the provider webhook does, then publishes message:new to the hub. Claiming and replying then use the ordinary conversation endpoints.',
    responses: {
      200: { description: 'Message stored', content: { 'application/json': { schema: resolver(simulateMessageResponseSchema) } } },
      ...authErrors,
      404: { description: 'Unknown hub' },
      503: { description: 'The hub has no readable admin device to seal the message for' },
    },
  }),
  validator('json', simulateMessageBodySchema),
  async (c) => {
    const { channel, body, senderNumber = randomFictionalSenderNumber() } = c.req.valid('json')
    if (!isValidE164(senderNumber)) return c.json({ error: 'senderNumber must be E.164' }, 400)
    const services = c.get('services')
    const hubId = c.get('hubId') ?? ''

    const result = await simulateIncomingMessage({ env: c.env, services, hubId, senderNumber, body, channel })
    if (!result.ok) return c.json({ error: result.code }, result.status)

    await audit(services.audit, 'messageSimulated', c.get('pubkey'), {
      conversationId: result.conversationId,
      channel: result.channel,
    }, undefined, hubId)
    return c.json({
      ok: true as const,
      conversationId: result.conversationId,
      messageId: result.messageId,
      channel: result.channel,
      isNew: result.isNew,
      senderNumber,
    })
  },
)

export default simulatedMessaging
