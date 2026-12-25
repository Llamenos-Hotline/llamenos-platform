/**
 * Format-2 key routes (#2961; wire spec §2.7–§2.8), mounted at
 * /api/hubs/:hubId/keys behind `hubContext` (members only).
 *
 *   GET  /epochs          every group's current epoch, per the chain
 *   GET  /grants          the grants addressed to the caller's devices
 *   GET  /grants/index    every grant's {group, epoch, rkeyId}: the pending-grant job's diff
 *   POST /grants          grants the caller's device made; each passes checks 1–3
 *   GET  /stale-headers   the generic table's stale headers: the mobile jobs' queue until #3654
 *   POST /header-work     a page of the re-wrap pass over every header source (#3716)
 *   POST /headers/rewrap  replace or add one header, compare-and-set
 *
 * Authority over a grant is the chain's, checked by the crate (`verifyGrant`),
 * at the head the grant names and again at the chain's head when it is uploaded:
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
  HEADER_WORK_PERMISSIONS,
  headerWorkBodySchema,
  headerWorkResponseSchema,
  postGroupGrantsBodySchema,
  postGroupGrantsResponseSchema,
  rewrapHeaderBodySchema,
  rewrapHeaderResponseSchema,
  staleHeadersResponseSchema,
} from '@protocol/schemas/sealed'
import { errorResponseSchema } from '@protocol/schemas/common'
import { checkPermission, requireAnyPermission, requirePermission } from '../middleware/permission-guard'
import { checkRateLimit } from '../lib/helpers'
import { audit } from '../services/audit'
import { hubKeysRelayEventSchema } from '@protocol/schemas/hub-chain'
import { KIND_HUB_KEYS } from '@shared/event-kinds'
import { publishEvent } from '../lib/ws-events'

const routes = new Hono<AppEnv>()

/** A pass of a large hub is many pages; a device walks them back to back, and this bounds how fast. */
const HEADER_WORK_PAGES_PER_MINUTE = 120

const rejected = {
  400: {
    description: 'The crate refused it, by its closed rejection code',
    content: { 'application/json': { schema: resolver(errorResponseSchema) } },
  },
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
    const stored = await services.groupKeys.putGrants(hubId, c.get('pubkey'), grants)
    await audit(services.audit, 'groupGrantsStored', c.get('pubkey'), { count: stored }, undefined, hubId)
    // The devices these grants address adopt them now, not at their next
    // verification. The doorbell names no group, epoch or recipient.
    if (stored > 0) publishEvent(c.env, KIND_HUB_KEYS, hubKeysRelayEventSchema.parse({ change: 'grants' }), hubId)
    return c.json({ stored }, 201)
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

routes.post('/header-work',
  describeRoute({
    tags: ['Hubs'],
    summary: 'The next page of the re-wrap pass: the work this device can do in every header source (#3716)',
    responses: {
      200: { description: 'A page of work and the next cursor', content: { 'application/json': { schema: resolver(headerWorkResponseSchema) } } },
      429: { description: 'Too many pages this minute', content: { 'application/json': { schema: resolver(errorResponseSchema) } } },
      ...authErrors,
    },
  }),
  // Only a device that can do some of the pass's work asks for it: a role
  // manager, or a reader of conversations (who adds the `admin` header). Each
  // page holds the hub's key-write lock while it reads up to
  // HEADER_WORK_PAGE tiers and HEADER_WORK_MESSAGES messages, which delays
  // chain appends queued behind it, so pages are rate limited per device user.
  requireAnyPermission(...HEADER_WORK_PERMISSIONS),
  validator('json', headerWorkBodySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    if (await checkRateLimit(services.rateLimits, `header-work:${hubId}:${c.get('pubkey')}`, HEADER_WORK_PAGES_PER_MINUTE)) {
      c.header('Retry-After', '60')
      return c.json({ error: 'Too many re-wrap pages this minute', code: 'rate_limited' }, 429)
    }
    const { cursor } = c.req.valid('json')
    // A role manager is served the whole pass; any other device only the
    // `admin` add on thread content it reads (the mirror of ruling 4).
    const manager = checkPermission(c.get('permissions'), 'hubs:manage-members')
    const page = await services.groupKeys.headerWork(hubId, c.get('pubkey'), cursor, { manager })
    if (page.deleted > 0) await audit(services.audit, 'sealedHeadersPruned', c.get('pubkey'), { count: page.deleted }, undefined, hubId)
    return c.json(page)
  },
)

routes.post('/headers/rewrap',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Replace one header with its re-wrap, or add one for a declared reader (compare-and-set)',
    responses: { 200: { description: 'Whether the header was written', content: { 'application/json': { schema: resolver(rewrapHeaderResponseSchema) } } }, ...authErrors, ...rejected },
  }),
  validator('json', rewrapHeaderBodySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    const { source, doc, from, via, to } = c.req.valid('json')
    if (doc.hub !== hubId) {
      return c.json({ error: 'A re-wrap names a document of the hub it is posted to', code: 'invalid_rewrap' }, 400)
    }
    // A discard (`to` null, #4035 item 8) is audited as a re-wrap to no epoch.
    const written = to ?? from
    if (!written) {
      return c.json({ error: 'A re-wrap names the header it replaces or the one it adds', code: 'invalid_rewrap' }, 400)
    }
    // Every re-wrap stays a role manager's, as before #3716, but one: a reader
    // of thread content adds the `admin` group's header to a tier that lacks
    // it (the mirror of ruling 4). `replaceHeader` holds anyone else to that.
    const manager = checkPermission(c.get('permissions'), 'hubs:manage-members')
    if (source === 'document' && !manager) {
      return c.json({ error: 'Re-wrapping a document header needs hubs:manage-members', code: 'forbidden' }, 403)
    }
    // Who may write a tier's header is the crate's verdict (`judgeHeaderWrite`,
    // #4035 item 9), asked by `replaceHeader` under the
    // hub's key-write lock (#3716): a member of the header's group holding the
    // epoch it replaces; a member holding one of the tier's epochs adding the
    // `admin` header to thread content; or a role manager reading the tier
    // through another header, replacing a provisional `admin` header or
    // re-wrapping a header to a group the crate proves a reader (`via`, #4035).
    //
    // What no check here can establish: that `to` wraps the SAME DEK as the
    // tier. The server holds no secret that opens either. A wrap of another
    // key cannot forge content (the blob's AEAD binds the DEK, so a wrong DEK
    // only fails to open), but it does make the tier unreadable to that group.
    // So only a reader of the tier writes one, and every write is audited with
    // who made it, so a destructive re-wrap is attributable
    // (docs/protocol/rest/hubs-setup-and-audit.md).
    const replaced = await services.groupKeys.replaceHeader(c.get('pubkey'), { hub: hubId, typeRef: doc.typeRef, doc: doc.doc, schemaVersion: doc.schemaVersion, thread: doc.thread }, from, to, source, { manager, via })
    if (replaced) {
      await audit(services.audit, 'sealedHeaderRewrapped', c.get('pubkey'), {
        source, typeRef: doc.typeRef, doc: doc.doc, tier: written.tier, hk: written.hk, rid: written.rid, fromEpoch: from?.epoch ?? null, toEpoch: to?.epoch ?? null,
      }, undefined, hubId)
    }
    return c.json({ replaced })
  },
)

export default routes
