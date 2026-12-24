/**
 * Hub authority chain routes (#2963; wire spec §5.1), mounted at
 * /api/hubs/:hubId/chain behind `hubContext` (members only).
 *
 *   GET  /   fetch forward from `from`, paginated
 *   POST /   append one signed link: compare-and-set against the head
 *
 * Any member may ask to append: authority is decided by the chain itself,
 * through the crate (`HubChainService.appendInTx`), never by a server role
 * check — a server check would only ever be a weaker copy of the crate's.
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { authErrors } from '../openapi/helpers'
import { appendHubChainLinkBodySchema } from '@protocol/schemas/sealed'
import {
  appendHubChainLinkResponseSchema,
  hubChainConflictResponseSchema,
  hubChainQuerySchema,
  hubChainRejectedResponseSchema,
  hubChainResponseSchema,
  hubKeysRelayEventSchema,
  liftRestoreHoldResponseSchema,
  type HubChainLink,
} from '@protocol/schemas/hub-chain'
import { KIND_HUB_KEYS } from '@shared/event-kinds'
import { publishEvent } from '../lib/ws-events'
import { HubChainConflictError, HubChainRejectedError } from '../services/hub-chain'
import { audit, ERASED_ACTOR } from '../services/audit'
import { ServiceError } from '../services/service-error'
import { getConnectionManager } from '../lib/ws-manager'
import { revokeSipIdentityIfRoleless } from '../telephony/registrar'
import { restoreHoldResponseSchema } from '@protocol/schemas/common'
import { requirePermission } from '../middleware/permission-guard'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'

const routes = new Hono<AppEnv>()

/**
 * What a removal's audit entry adds when the removed member's account is erased
 * (#2961 Model 3): the account-erasure marker the audit log already uses
 * (`ERASED_ACTOR`) as the trigger, and the user and device that signed the
 * link. Who is erased is this server's word, and an admin's device signs the
 * revoke on it (`revoke-erased-members`); marking the entry is what lets an
 * admin reading the log tell an erasure-driven removal from their own. The
 * half a server cannot suppress is the notice on the signing device itself.
 */
function erasureTrigger(link: HubChainLink): { trigger: typeof ERASED_ACTOR; signerUser: string; signerDevice: string } {
  return { trigger: ERASED_ACTOR, signerUser: link.signerUser, signerDevice: link.signerDevice }
}

/** The `trigger` of a removal whose member's account is deactivated: the same job signed it, on the same word. */
export const DEACTIVATED_TRIGGER = '[deactivated]'

function deactivationTrigger(link: HubChainLink): { trigger: typeof DEACTIVATED_TRIGGER; signerUser: string; signerDevice: string } {
  return { trigger: DEACTIVATED_TRIGGER, signerUser: link.signerUser, signerDevice: link.signerDevice }
}

routes.get('/',
  describeRoute({
    tags: ['Hubs'],
    summary: "Read the hub's authority chain forward from a seq",
    responses: {
      200: {
        description: 'Links with seq >= from, in seq order',
        content: { 'application/json': { schema: resolver(hubChainResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('query', hubChainQuerySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const { from, limit } = c.req.valid('query')
    const services = c.get('services')
    const page = await services.hubChain.read(hubId, from, limit)
    const held = await services.hubs.restoreHoldUntil(hubId)
    return c.json({ hubId, ...page, ...(held ? { restoreHoldUntil: held.toISOString() } : {}) })
  },
)

routes.post('/',
  describeRoute({
    tags: ['Hubs'],
    summary: "Append one signed link to the hub's authority chain",
    responses: {
      201: {
        description: 'Appended; the new head',
        content: { 'application/json': { schema: resolver(appendHubChainLinkResponseSchema) } },
      },
      ...authErrors,
      400: {
        description: 'The crate refused the link, or a grant appended with it, by its closed rejection code',
        content: { 'application/json': { schema: resolver(hubChainRejectedResponseSchema) } },
      },
      409: {
        description: 'The head moved (re-read, re-evaluate authority, re-sign and retry), or the link would leave no member able to manage roles (`chain_last_admin`)',
        content: { 'application/json': { schema: resolver(hubChainConflictResponseSchema) } },
      },
      423: {
        description: 'The hub is on a restore hold (#3729 rule 7): only a replay (`replay: true`) is taken until a role manager lifts it',
        content: { 'application/json': { schema: resolver(restoreHoldResponseSchema) } },
      },
    },
  }),
  validator('json', appendHubChainLinkBodySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    const { link, grants, replay } = c.req.valid('json')
    const actor = c.get('pubkey')
    try {
      // A rotation's grants commit with its link, and a `group_epoch` whose
      // grants would leave its epoch unheld is refused (#3247): the epoch is
      // never on the chain held only by the memory of the device that made it.
      // A replay (#3729 rule 1) is any member's: a link a restore lost, signed
      // by whoever signed it, whose grants the restore lost with it.
      const effects = await services.hubChain.append(hubId, link, { caller: actor, grants, replay })
      await audit(services.audit, 'hubChainLinkAppended', actor, {
        seq: link.seq,
        type: link.body.type,
        signerUser: link.signerUser,
        ...(replay ? { replay: true } : {}),
      }, undefined, hubId)
      // Membership is the chain's: a role link is the only way in or out of a
      // hub (#3133), so what the removed member routes did on the way out
      // happens here, for whoever the chain stopped listing.
      for (const user of effects.joined) {
        await audit(services.audit, 'userAdded', actor, { target: user, via: 'chain', seq: link.seq }, undefined, hubId)
      }
      const erased = new Set(effects.departedErased)
      const deactivated = new Set(effects.departedDeactivated)
      for (const user of effects.departed) {
        // Their live relay subscription for this hub goes now, not at the next
        // periodic membership revalidation (#1655).
        getConnectionManager()?.evictMember(user, hubId)
        // A member who holds no hub role anywhere loses their SIP identity on
        // our own PBX with it (#1540).
        await revokeSipIdentityIfRoleless(services, c.env.SERVER_KEK, user, c.get('allRoles'))
        await audit(services.audit, 'userRemoved', actor, {
          target: user,
          via: 'chain',
          seq: link.seq,
          ...(erased.has(user) ? erasureTrigger(link) : deactivated.has(user) ? deactivationTrigger(link) : {}),
        }, undefined, hubId)
      }
      // Every remaining member device re-verifies and re-adopts its grants
      // now: a new epoch (a rotation, a new group) is held mid-session, on
      // the event, not at the next unlock (#2831). After the evictions above,
      // so a departed member's subscription no longer hears it.
      publishEvent(c.env, KIND_HUB_KEYS, hubKeysRelayEventSchema.parse({ change: 'chain' }), hubId)
      return c.json({ head: effects.head }, 201)
    } catch (err) {
      if (err instanceof HubChainConflictError) {
        return c.json({ error: err.message, code: 'chain_head_moved' as const, head: err.head }, 409)
      }
      if (err instanceof HubChainRejectedError) {
        return c.json({ error: err.message, code: err.code ?? 'invalid_input' }, 400)
      }
      if (err instanceof ServiceError && err.code === 'chain_last_admin') {
        return c.json({ error: err.message, code: 'chain_last_admin' as const }, 409)
      }
      throw err
    }
  },
)

routes.delete('/hold',
  describeRoute({
    tags: ['Hubs'],
    summary: "Lift the hub's restore hold",
    description: 'A role manager lifts the restore hold (#3729 rule 7) once their device reports the hub current: every link the restore lost is back on the server. The server cannot check that; the device that asks says so.',
    responses: {
      200: {
        description: 'The hold is lifted; `wasHeld` says whether it was still in force',
        content: { 'application/json': { schema: resolver(liftRestoreHoldResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  requirePermission(vocabulary.roleManagement),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    const wasHeld = await services.hubs.clearRestoreHold(hubId)
    if (wasHeld) await audit(services.audit, 'hubRestoreHoldLifted', c.get('pubkey'), {}, undefined, hubId)
    return c.json({ wasHeld })
  },
)

export default routes
