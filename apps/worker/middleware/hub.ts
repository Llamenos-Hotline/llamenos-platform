import type { Context, Next } from 'hono'
import type { AppEnv } from '../types'
import { permissionGranted, resolveHubPermissions } from '@shared/permissions'
import { HubNotFoundError, serviceErrorBody } from '../services/service-error'
import { createLogger } from '../lib/logger'
import { RESTORE_HOLD_STATUS, restoreHoldError } from '../lib/restore-hold'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'

const logger = createLogger('middleware.hub')

/**
 * Hub middleware: extracts hubId from URL params, validates the user
 * has access to the hub, and sets hub context on the request.
 */
export async function hubContext(c: Context<AppEnv>, next: Next): Promise<Response | void> {
  const hubId = c.req.param('hubId')
  if (!hubId) {
    return c.json({ error: 'Hub ID required' }, 400)
  }

  const user = c.get('user')
  const allRoles = c.get('allRoles')
  const services = c.get('services')

  // Verify hub exists — distinguish "not found" from database errors
  try {
    await services.hubs.getHub(hubId)
  } catch (err) {
    // The one place a hub-scoped route says the hub is gone, and it says it with
    // the HUB_NOT_FOUND code — the code, not the prose, is what clients act on.
    if (err instanceof HubNotFoundError) {
      return c.json(serviceErrorBody(err), 404)
    }
    throw err // Propagate DB errors as 500
  }

  // Resolve hub-scoped permissions: super-admin globals + this hub's assignment.
  // Non-super-admin global roles grant nothing here (#1037).
  const hubPermissions = resolveHubPermissions(
    user.roles,
    user.hubRoles || [],
    allRoles,
    hubId,
  )

  // Must have at least one permission in this hub (or be super admin)
  if (hubPermissions.length === 0) {
    const diag = {
      pubkey: user.pubkey?.slice(0, 16),
      roles: user.roles,
      hubId,
      allRolesCount: allRoles?.length ?? 0,
      hubRoles: user.hubRoles,
    }
    if (c.env?.ENVIRONMENT === 'development') {
      logger.warn('Access denied', diag)
      return c.json({ error: 'Access denied', debug: diag }, 403)
    }
    return c.json({ error: 'Access denied' }, 403)
  }

  // The restore hold (#3729 rule 7): the restored chain still lists every
  // member removed since the backup until their removal is replayed, so only a
  // role manager — who replays, and lifts the hold — is let into the hub. The
  // chain routes stay open to every member: reading the chain and replaying
  // the links a restore lost is how any member repairs it, and a new link is
  // refused there (`HubChainService.appendInTx`).
  if (!permissionGranted(hubPermissions, vocabulary.roleManagement) && !isChainRoute(c.req.path, hubId)
    && await services.hubs.restoreHoldUntil(hubId) !== null) {
    return c.json(serviceErrorBody(restoreHoldError('Only a hub admin may use this hub')), RESTORE_HOLD_STATUS)
  }

  c.set('hubId', hubId)
  c.set('hubPermissions', hubPermissions)
  // Inside a hub, the hub-resolved set IS the caller's authority. Replacing
  // `permissions` (resolved from global roles by the auth middleware) means every
  // guard and every inline `c.get('permissions')` check downstream is hub-bounded;
  // leaving the global set in place would let a non-super-admin global role
  // authorize actions in a hub the caller is not a member of.
  c.set('permissions', hubPermissions)

  await next()
}

/** Whether `path` is one of `hubId`'s chain routes (`/api/hubs/:hubId/chain`…): open to every member through a restore hold. */
function isChainRoute(path: string, hubId: string): boolean {
  const prefix = `/hubs/${hubId}/chain`
  const at = path.indexOf(prefix)
  if (at < 0) return false
  const rest = path.slice(at + prefix.length)
  return rest === '' || rest.startsWith('/')
}

/**
 * Check if user has a specific permission in the current hub context.
 */
export function checkHubPermission(hubPermissions: string[], required: string): boolean {
  return permissionGranted(hubPermissions, required)
}

/**
 * Middleware that requires the user to have specific permissions in the current hub.
 * Must be used after hubContext middleware.
 */
export function requireHubPermission(...required: string[]) {
  return async (c: Context<AppEnv>, next: Next): Promise<Response | void> => {
    const hubPermissions = c.get('hubPermissions')
    if (!hubPermissions) {
      return c.json({ error: 'Hub context required' }, 400)
    }
    for (const perm of required) {
      if (!permissionGranted(hubPermissions, perm)) {
        return c.json({ error: 'Insufficient permissions' }, 403)
      }
    }
    await next()
  }
}
