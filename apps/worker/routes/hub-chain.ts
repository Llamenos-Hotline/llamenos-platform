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
  liftRestoreHoldBodySchema,
  liftRestoreHoldConflictResponseSchema,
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
    const { link, grants, replay, heldSeq } = c.req.valid('json')
    const actor = c.get('pubkey')
    try {
      // A rotation's grants commit with its link, and a `group_epoch` whose
      // grants would leave its epoch unheld is refused (#3247): the epoch is
      // never on the chain held only by the memory of the device that made it.
      // A replay (#3729 rule 1) is any member's: a link a restore lost, signed
      // by whoever signed it, whose grants the restore lost with it.
      const effects = await services.hubChain.append(hubId, link, { caller: actor, grants, replay, heldSeq })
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

routes.post('/hold/lift',
  describeRoute({
    tags: ['Hubs'],
    summary: "Lift the hub's restore hold",
    description: 'A role manager lifts the restore hold (#3729 rule 7) once the links the restore lost are back. The device names the head it verified, which the server must hold, and its anchor: the head it held BEFORE that read. The anchor must be a link past the head the restore left the chain at, and on the server\'s chain. This is a weak, honest-client check: every verification moves a device\'s anchor to the server\'s head, so it guarantees only that some device has replayed a link past the restored head and the lifter has read it — a device offline since the backup passes it once it has. The anchor is the device\'s word, and a manager set on lifting early can name any link the chain holds. The real guard: while a device has replayed (and the crate verified) a link whose held head the server still lacks, no lift is accepted. A device holding lost links that has not replayed yet is protected only by the hold\'s time. The checks and the clear run in one transaction under the chain lock.',
    responses: {
      200: {
        description: 'The hold is lifted; `wasHeld` says whether it was still in force',
        content: { 'application/json': { schema: resolver(liftRestoreHoldResponseSchema) } },
      },
      ...authErrors,
      409: {
        description: 'The server\'s head is not the one the device verified (`chain_head_moved`: verify again), the device\'s anchor is not a link past the restored head that the server holds (`restore_anchor_not_past`), or a device replayed a link the server still lacks (`restore_chain_behind`)',
        content: { 'application/json': { schema: resolver(liftRestoreHoldConflictResponseSchema) } },
      },
    },
  }),
  requirePermission(vocabulary.roleManagement),
  validator('json', liftRestoreHoldBodySchema),
  async (c) => {
    const hubId = c.get('hubId') as string
    const services = c.get('services')
    const { head: verified, anchor } = c.req.valid('json')
    const lift = await services.hubChain.liftRestoreHold(hubId, verified, anchor)
    switch (lift.kind) {
      case 'head_moved':
        return c.json({ error: 'The hub\'s chain is not at the head your device verified: verify it again', code: 'chain_head_moved' as const, head: lift.head }, 409)
      case 'anchor_not_past':
        return c.json({ error: `Your device held no link past the restored head (seq ${lift.restoredSeq}) that the server now holds: a device that held more must replay first`, code: 'restore_anchor_not_past' as const }, 409)
      case 'chain_behind':
        return c.json({ error: `A device replayed the link at seq ${lift.behindSeq}, which the server still lacks: the hold stays until it is back`, code: 'restore_chain_behind' as const }, 409)
      case 'lifted':
        if (lift.wasHeld) await audit(services.audit, 'hubRestoreHoldLifted', c.get('pubkey'), { seq: lift.head?.seq ?? 0, anchorSeq: anchor.seq }, undefined, hubId)
        return c.json({ wasHeld: lift.wasHeld })
    }
  },
)

export default routes
