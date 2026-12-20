/**
 * Hub-isolation helpers shared by route handlers.
 *
 * Hub membership is the isolation boundary (#1037, #1044): inside
 * `/hubs/:hubId/...` the caller's authority is the hub-resolved permission set
 * (see middleware/hub.ts), and nothing a handler reads from the query string or
 * body may widen the request to a different hub.
 */
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../types'
import type { Services } from '../services'
import { ServiceError, serviceErrorBody } from '../services/service-error'
import { CATALOG_VERSION, findRole, grantShortfall, hasAnyHubAccess, hasHubPermission, isSuperAdmin, permissionGranted, resolveHubPermissions, resolveHubRoleIds, resolvePermissions, roleUsableIn, type Role } from '@shared/permissions'

export type TargetHub =
  | { ok: true; hubId: string | undefined }
  | { ok: false; status: 403; error: string }

/**
 * Resolve the hub a request acts on, for handlers that also accept a hub from
 * the query string or body.
 *
 * - Inside `/hubs/:hubId` the path hub is authoritative. A requested hub that
 *   differs from it is refused — honouring it would let an admin of one hub
 *   read or write another hub's data through their own hub's URL.
 * - Outside a hub, a requested hub is honoured only if the caller holds (any
 *   of) `permission` in that hub. `resolveHubPermissions` grants a super-admin
 *   everything and ignores every other global role, so a global role alone
 *   never reaches into a hub.
 * - Nothing requested, no path hub → `undefined` (the handler's global scope).
 */
export function resolveTargetHub(
  c: Context<AppEnv>,
  requested: string | undefined,
  permission: string | readonly string[],
): TargetHub {
  const pathHub = c.get('hubId')
  if (pathHub) {
    if (requested && requested !== pathHub) {
      return { ok: false, status: 403, error: 'Requested hub does not match the hub in the path' }
    }
    return { ok: true, hubId: pathHub }
  }
  if (!requested) return { ok: true, hubId: undefined }

  const user = c.get('user')
  const hubPerms = resolveHubPermissions(user.roles, user.hubRoles ?? [], c.get('allRoles'), requested)
  const anyOf = typeof permission === 'string' ? [permission] : permission
  if (!anyOf.some(p => permissionGranted(hubPerms, p))) {
    return { ok: false, status: 403, error: 'No access to the requested hub' }
  }
  return { ok: true, hubId: requested }
}

/**
 * Privilege-escalation guard for every path that grants roles (user creation,
 * role edits, hub membership): {@link checkRoleGrantIn}, in the scope of the
 * request — inside a hub that is the caller's hub-resolved set, so a hub admin
 * can never mint a super-admin or a role broader than their own.
 */
export async function checkRoleGrant(
  c: Context<AppEnv>,
  roleIds: readonly string[],
): Promise<RoleGrantDenial | null> {
  return checkRoleGrantIn(c, (c.get('hubId') as string | undefined) ?? null, c.get('permissions'), roleIds)
}

export type RoleGrantDenial = { status: 400 | 403; error: string }

/**
 * Whether the caller, holding `callerPermissions` in `hubId` (null: globally),
 * may grant `roleIds` there. They must already hold every permission of every
 * role they grant. Named scope, for a route whose hub is not in its path (an
 * invite names its hub in the body).
 *
 * The granted role's permissions are expanded through the same bounded
 * expansion the caller's own authority was resolved with (`grantShortfall`,
 * #3648), at the hub's catalogue version (the newest outside a hub): a hub
 * admin whose role is bounded to an older version holds the domain's ids
 * rather than a literal `domain:*`, and is asked for exactly those — never for
 * a wildcard their bounded grant cannot spell.
 *
 * Returns `null` when the grant is allowed, otherwise the error response body
 * and status.
 */
export async function checkRoleGrantIn(
  c: Context<AppEnv>,
  hubId: string | null,
  callerPermissions: string[],
  roleIds: readonly string[],
): Promise<RoleGrantDenial | null> {
  const allRoles: Role[] = c.get('allRoles')
  // Scope before authority, so a super-admin's `*` does not skip it: a role a
  // hub owns is granted only inside that hub, never in another and never as a
  // global role that would follow the user everywhere (#2780).
  const scopeDenied = checkRoleScope(allRoles, roleIds, hubId)
  if (scopeDenied) return scopeDenied
  if (permissionGranted(callerPermissions, '*')) return null
  if (roleIds.length === 0) return null
  const version = hubId ? await c.get('services').hubChain.catalogVersion(hubId) : CATALOG_VERSION
  const user = c.get('user')
  const callerDefinition = resolvePermissions(hubId ? resolveHubRoleIds(user.roles, user.hubRoles ?? [], allRoles, hubId) : user.roles, allRoles)
  for (const roleId of roleIds) {
    const role = findRole(roleId, allRoles)
    if (!role) return { status: 400, error: `Unknown role: ${roleId}` }
    const [missing] = grantShortfall(callerPermissions, callerDefinition, resolvePermissions([roleId], allRoles), version)
    if (missing !== undefined) {
      // By id: a custom role's name is sealed and never in an error body.
      return { status: 403, error: `Cannot grant role '${role.name ?? role.id}' — you lack permission '${missing}'` }
    }
  }
  return null
}

/**
 * Refuse any role in `roleIds` that is not grantable in `hubId` (null: as a
 * global role) — a role another hub owns. See {@link roleUsableIn}.
 */
export function checkRoleScope(
  allRoles: readonly Role[],
  roleIds: readonly string[],
  hubId: string | null,
): { status: 400; error: string } | null {
  const foreign = roleIds.find(id => !roleUsableIn(id, allRoles, hubId))
  if (!foreign) return null
  return {
    status: 400,
    error: hubId
      ? `Role ${foreign} belongs to another hub and cannot be granted in this one`
      : `Role ${foreign} belongs to a hub and can only be granted inside it`,
  }
}

/** True when the request carries global super-admin authority (`*`). */
export function callerIsSuperAdmin(c: Context<AppEnv>): boolean {
  return isSuperAdmin(c.get('user').roles, c.get('allRoles'))
}

/**
 * True when the caller holds any role in `hubId` — the same admission rule as
 * hubContext, for handlers that take the hub from a body, query or stored row.
 * A super-admin qualifies everywhere; a global role that is not super-admin
 * never does (having no `hubRoles` is NOT a licence to act in every hub).
 */
export function callerHasHubAccess(c: Context<AppEnv>, hubId: string): boolean {
  const user = c.get('user')
  return resolveHubPermissions(user.roles, user.hubRoles ?? [], c.get('allRoles'), hubId).length > 0
}

/**
 * True when the caller holds `permission` in `hubId` — the hub-resolved set
 * hubContext would give them there (a super-admin holds every permission in
 * every hub; no other global role reaches into a hub).
 *
 * For a router mounted outside `/hubs/:hubId` whose request names its hub in a
 * body, query or stored row — the recovery group (#3292). A global
 * `requirePermission` there would consult only the caller's global roles,
 * which since custom platform roles went (#2961) carry nothing but `*`.
 */
export function callerHasHubPermission(c: Context<AppEnv>, hubId: string, permission: string): boolean {
  const user = c.get('user')
  return hasHubPermission(user.roles, user.hubRoles ?? [], c.get('allRoles'), hubId, permission)
}

/**
 * Route guard for a router mounted outside `/hubs/:hubId` whose rows each
 * belong to a hub: the caller must hold `permission` in at least one hub (a
 * super-admin holds it in all of them). It is only the coarse gate — it says
 * nothing about WHICH hub, so the handler must still check
 * {@link callerHasHubPermission} in the hub the request names, once it knows it.
 * Refusing here keeps a caller who holds the permission nowhere from reaching
 * any lookup, so they learn nothing about which rows exist.
 */
export function requirePermissionInAnyHub(permission: string) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const hubIds = hubsWithPermission(c, permission)
    if (hubIds !== null && hubIds.length === 0) {
      return c.json({ error: 'Forbidden', required: permission }, 403)
    }
    await next()
  })
}

/**
 * True when the caller still holds a role in at least one hub — the same
 * admission rule as hubContext and {@link callerHasHubAccess}, asked across
 * every hub they are assigned to (see `hasAnyHubAccess`).
 *
 * For the account-wide capabilities that are not addressed to one hub but
 * still require membership somewhere: `/api/telephony/sip-token` issues ONE
 * per-volunteer SIP endpoint that rings for every member hub, so the hub it
 * "issues against" is every hub the volunteer belongs to — and a volunteer who
 * belongs to none must not be able to re-provision the endpoint their removal
 * tore down (#1540).
 */
export function callerHasAnyHubAccess(c: Context<AppEnv>): boolean {
  const user = c.get('user')
  return hasAnyHubAccess(user.roles, user.hubRoles ?? [], c.get('allRoles'))
}

/**
 * The hubs in which the caller holds `permission`, for a route mounted outside
 * `/hubs/:hubId` whose rows each belong to a hub: `null` means every hub (a
 * super-admin), otherwise exactly the hubs their own `hubRoles` grant it in —
 * possibly none. Global roles other than super-admin contribute nothing, as
 * they do inside a hub, so an unscoped list or write is bounded to the caller's
 * hubs instead of defaulting to all of them (#1099).
 */
export function hubsWithPermission(c: Context<AppEnv>, permission: string): string[] | null {
  const user = c.get('user')
  const allRoles = c.get('allRoles')
  if (isSuperAdmin(user.roles, allRoles)) return null
  const hubRoles = user.hubRoles ?? []
  return [...new Set(hubRoles.map(hr => hr.hubId))]
    .filter(hubId => hasHubPermission(user.roles, hubRoles, allRoles, hubId, permission))
}

/**
 * Make a router hub-only: every request that did not arrive under
 * `/hubs/:hubId` is a 404, before any handler runs (#2395).
 *
 * A router whose rows belong to a hub has no meaning outside one. Mounted
 * unscoped as well, its handlers see no hub id and the caller's GLOBAL
 * permissions, and a service that adds its hub filter only `if (hubId)` then
 * answers for every hub at once — a non-super-admin global role, which grants
 * nothing inside any hub, would grant its permissions across all of them. That
 * one shape produced #2239, #1137, #2367, #2376, #2381, #2363 and #2395.
 *
 * Registered first on the router, so the property belongs to the router and a
 * stray `authenticated.route(...)` fails closed instead of widening scope.
 * The hub is the PATH hub, set only by `hubContext` after it has proven
 * membership — never one read from a body or query string. `app-mounts.test.ts`
 * enforces the other half: no handler is served both inside and outside a hub
 * unless its mount is in the reviewed ledger there.
 *
 *     router.use('*', hubOnly)
 */
export const hubOnly = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get('hubId')) return c.json({ error: 'Not Found' }, 404)
  return next()
})

/**
 * The path hub of a request on a {@link hubOnly} router. Past that guard it is
 * always set; this narrows the type so handlers never carry a hubless branch.
 */
export function pathHubId(c: Context<AppEnv>): string {
  const hubId = c.get('hubId')
  if (!hubId) throw new ServiceError(404, 'Not Found')
  return hubId
}

/**
 * Refuse a row that belongs to another hub, as a 404.
 *
 * A row of another hub and a row that does not exist must be indistinguishable
 * from outside: a 403 would confirm the id is real and lives in a hub the caller
 * cannot see, which is itself a disclosure. `notFound` is therefore the SAME
 * message the service throws for a missing row. A row with no hub (`null`) is
 * not in any hub, so it is not in this one either.
 */
export function assertInHub<T extends { hubId?: string | null }>(row: T, hubId: string, notFound: string): T {
  if (row.hubId !== hubId) throw new ServiceError(404, notFound)
  return row
}

/**
 * Bind every `/:id` route of a router to the hub in the URL.
 *
 * Routers are mounted twice, unscoped (`/api/<x>`) and under `/api/hubs/:hubId/<x>`,
 * and a handler written for the unscoped case fetches `getById(id)` without ever
 * asking whose row it is. `hubContext` proves the caller belongs to the hub in
 * the URL; it says nothing about the resource. Registering this once on the
 * router, before its handlers, makes the check a property of the router rather
 * than of each handler, so a route added later cannot forget it:
 *
 *     router.use('/:id/*', resourceInPathHub({ param: 'id', load }))
 *
 * (`/:id/*` also matches the bare `/:id`, and being a `use` it covers every
 * HTTP method.)
 *
 * Outside a hub (no path hub) it does nothing: the unscoped mount has no hub to
 * bind to. `skip` lists literal segments that sit where the id would
 * (`/stats`, `/types`) and are not resources.
 *
 * `load` must throw the service's own 404 when the row is missing and
 * {@link assertInHub}'s when it is in another hub — the two share one message.
 */
export function resourceInPathHub(opts: {
  param: string
  skip?: ReadonlySet<string>
  load: (services: Services, id: string, hubId: string) => Promise<unknown>
}) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const hubId = c.get('hubId')
    const id = c.req.param(opts.param)
    if (!hubId || !id || opts.skip?.has(id)) return next()
    try {
      await opts.load(c.get('services'), id, hubId)
    } catch (err) {
      // Answered here rather than left to the app's error handler, so the 404 is
      // the same wherever the router is mounted.
      if (err instanceof ServiceError && err.status === 404) return c.json(serviceErrorBody(err), 404)
      throw err
    }
    return next()
  })
}
