/**
 * Format-2 key routes (#2961; wire spec §2.7–§2.8), mounted at
 * /api/hubs/:hubId/keys behind `hubContext` (members only).
 *
 *   GET  /epochs          every group's current epoch, per the chain
 *   GET  /grants          the grants addressed to the caller's devices
 *   GET  /grants/index    every grant's {group, epoch, rkeyId}: the pending-grant job's diff
 *   POST /grants          grants the caller's device made; each passes checks 1–3
 *   GET  /stale-headers   headers below their group's current epoch: the re-wrap job's queue
 *   POST /headers/rewrap  replace one header, compare-and-set on its old epoch
 *
 * Authority over a grant is the chain's, checked by the crate (`verifyGrant`):
 * the server refuses what fails checks 1–3, and every client still runs all
 * four before it adopts a grant.
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { authErrors } from '../openapi/helpers'
import {
  currentEpochsResponseSchema,
  groupGrantIndexResponseSchema,
  groupGrantsResponseSchema,
  postGroupGrantsBodySchema,
  postGroupGrantsResponseSchema,
  rewrapHeaderBodySchema,
  rewrapHeaderResponseSchema,
  staleHeadersResponseSchema,
} from '@protocol/schemas/sealed'
import { errorResponseSchema } from '@protocol/schemas/common'
import { requirePermission } from '../middleware/permission-guard'
import { V2RejectedError } from '../services/group-keys'
import { ServiceError } from '../services/service-error'
import { audit } from '../services/audit'
import { hubKeysRelayEventSchema } from '@protocol/schemas/hub-chain'
import { KIND_HUB_KEYS } from '@shared/event-kinds'
import { publishEvent } from '../lib/ws-events'

const routes = new Hono<AppEnv>()

const rejected = {
  400: {
    description: 'The crate refused it, by its closed rejection code',
    content: { 'application/json': { schema: resolver(errorResponseSchema) } },
  },
}

function refusal(err: unknown) {
  if (err instanceof V2RejectedError) return { body: { error: err.message, code: err.reason }, status: 400 as const }
  return null
}

routes.get('/epochs',
  describeRoute({
    tags: ['Hubs'],
    summary: "Every group's current epoch, per the hub chain",
    responses: { 200: { description: 'The head and each group', content: { 'application/json': { schema: resolver(currentEpochsResponseSchema) } } }, ...authErrors },
  }),
  async (c) => {
    const hubId = c.get('hubId') as string
    return c.json(await c.get('services').groupKeys.currentEpochs(hubId))
  },
)

routes.get('/grants',
  describeRoute({
    tags: ['Hubs'],
    summary: "The grants addressed to the caller's devices",
    responses: {
      200: { description: 'Grants', content: { 'application/json': { schema: resolver(groupGrantsResponseSchema) } } },
      ...authErrors,
    },
  }),
  async (c) => {
    const hubId = c.get('hubId') as string
    return c.json({ grants: await c.get('services').groupKeys.grantsFor(hubId, c.get('pubkey')) })
  },
)

routes.get('/grants/index',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Every grant of the hub, by group, epoch and recipient key id',
    responses: {
      200: { description: 'The index', content: { 'application/json': { schema: resolver(groupGrantIndexResponseSchema) } } },
      ...authErrors,
    },
  }),
  async (c) => {
    const hubId = c.get('hubId') as string
    return c.json({ existing: await c.get('services').groupKeys.grantIndex(hubId) })
  },
)

routes.post('/grants',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Store grants this device made (each passes checks 1–3 against the chain)',
    responses: {
      201: { description: 'Stored; how many were new', content: { 'application/json': { schema: resolver(postGroupGrantsResponseSchema) } } },
      ...authErrors,
      ...rejected,
    },
  }),
  validator('json', postGroupGrantsBodySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    const { grants } = c.req.valid('json')
    try {
      const stored = await services.groupKeys.putGrants(hubId, c.get('pubkey'), grants)
      await audit(services.audit, 'groupGrantsStored', c.get('pubkey'), { count: stored }, undefined, hubId)
      // The devices these grants address adopt them now, not at their next
      // verification. The doorbell names no group, epoch or recipient.
      if (stored > 0) publishEvent(c.env, KIND_HUB_KEYS, hubKeysRelayEventSchema.parse({ change: 'grants' }), hubId)
      return c.json({ stored }, 201)
    } catch (err) {
      const r = refusal(err)
      if (r) return c.json(r.body, r.status)
      throw err
    }
  },
)

routes.get('/stale-headers',
  describeRoute({
    tags: ['Hubs'],
    summary: "Headers below their group's current epoch: the re-wrap job's queue",
    responses: { 200: { description: 'Stale headers', content: { 'application/json': { schema: resolver(staleHeadersResponseSchema) } } }, ...authErrors },
  }),
  requirePermission('hubs:manage-members'),
  async (c) => {
    const hubId = c.get('hubId') as string
    return c.json({ stale: await c.get('services').groupKeys.staleHeaders(hubId) })
  },
)

routes.post('/headers/rewrap',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Replace one header with its re-wrap to the current epoch (compare-and-set)',
    responses: { 200: { description: 'Whether the header was replaced', content: { 'application/json': { schema: resolver(rewrapHeaderResponseSchema) } } }, ...authErrors, ...rejected },
  }),
  requirePermission('hubs:manage-members'),
  validator('json', rewrapHeaderBodySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    const { doc, from, to } = c.req.valid('json')
    if (doc.hub !== hubId) {
      return c.json({ error: 'A re-wrap names a document of the hub it is posted to', code: 'invalid_rewrap' }, 400)
    }
    if (to.tier !== from.tier || to.rk !== from.rk || to.rid !== from.rid || to.epoch <= from.epoch) {
      return c.json({ error: 'A re-wrap keeps the tier and recipient and moves to a later epoch', code: 'invalid_rewrap' }, 400)
    }
    // Thread-key headers never move by re-wrap: a claim or transfer mints a
    // new generation (§2.7). Only group headers are re-wrapped.
    if (to.rk !== 1) {
      return c.json({ error: 'Only group-epoch headers are re-wrapped; a thread moves by a new generation', code: 'invalid_rewrap' }, 400)
    }
    try {
      // A re-wrap moves a header to its group's CURRENT epoch, never anywhere else.
      // The server cannot open a header, so it cannot tell a faithful re-wrap
      // from a wrap of another key: a wrong DEK only fails to open (the blob's
      // AEAD binds the DEK), it never forges content, and the route is a role
      // manager's alone.
      const { groups } = await services.groupKeys.currentEpochs(hubId)
      const g = groups.find(x => x.group === to.rid)
      if (!g || g.epoch !== to.epoch) {
        return c.json({ error: "A re-wrap moves a header to its group's current epoch", code: 'stale_epoch' }, 400)
      }
      const replaced = await services.groupKeys.replaceHeader({ hub: hubId, typeRef: doc.typeRef, doc: doc.doc }, from, to)
      return c.json({ replaced })
    } catch (err) {
      const r = refusal(err)
      if (r) return c.json(r.body, r.status)
      if (err instanceof ServiceError) return c.json({ error: err.message }, err.status as 409)
      throw err
    }
  },
)

export default routes
