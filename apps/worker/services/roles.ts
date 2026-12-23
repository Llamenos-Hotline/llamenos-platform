import { eq, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { roles as rolesTable, users } from '../db/schema'
import type { HubRoleAssignment, Role } from '@shared/permissions'
import { isValidPermission } from '@shared/permissions'
import { HUB_VALUE_TYPE, type HubTier, type StoredSealedTier } from '@protocol/schemas/sealed'
import { assertRoleChangeKeepsAdmins, isInstanceLevel } from '../lib/hub-admin'
import type { GroupKeysService } from './group-keys'
import { ServiceError } from './service-error'

export let _rolesCache: { roles: Role[]; expiresAt: number } | null = null

const ROLES_CACHE_TTL_MS = 30_000

/**
 * Bumped by every invalidation. A read that began before a write it did not
 * see must not cache what it read: a role created while `getRoles` was
 * reading would otherwise be missing from the catalogue for the whole TTL,
 * and every route that resolves against it (the grantable bundles, a role
 * grant, a permission check) would refuse it.
 */
let _rolesCacheGeneration = 0

export function invalidateRolesCache(): void {
  _rolesCache = null
  _rolesCacheGeneration++
}

/** A `roles` row as the shared `Role` shape, with its sealed value (null for a seeded role) and no counts. */
function roleFromRow(r: typeof rolesTable.$inferSelect, sealed: StoredSealedTier | null): Role {
  return {
    id: r.id,
    name: r.name,
    hubId: r.hubId,
    slug: r.slug,
    permissions: r.permissions,
    isDefault: r.isDefault ?? false,
    isSystem: r.isSystem ?? false,
    description: r.description,
    sealed,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }
}

/**
 * Refuse a permission the catalogue does not define. A hub role is the only
 * path a template's suggested roles take into the database now that the
 * server no longer creates them itself, so the check that path made moves here.
 */
function assertCatalogPermissions(permissions: readonly string[]): void {
  const invalid = permissions.filter(p => !isValidPermission(p))
  if (invalid.length > 0) {
    throw new ServiceError(400, `Invalid permissions: ${invalid.join(', ')}`)
  }
}

/**
 * A hub's own role describes authority inside that hub, so it may not carry a
 * permission whose reach is the deployment (`*`, `system:manage-*`): a hub must
 * never be able to define a role that acts beyond it.
 */
function assertHubPermissions(permissions: readonly string[]): void {
  assertCatalogPermissions(permissions)
  const instance = permissions.filter(isInstanceLevel)
  if (instance.length > 0) {
    throw new ServiceError(400, `A hub role cannot carry instance-level permissions: ${instance.join(', ')}`)
  }
}

/**
 * The role catalogue (`roles`): the seeded deployment-wide roles and each
 * hub's own roles, the 30s roles cache, and a user's effective permissions.
 * Custom roles exist only inside a hub (#2177): the deployment offers only
 * its seeded roles, whose names are public constants.
 */
export class RolesService {
  constructor(protected db: Database, private readonly groupKeys: GroupKeysService) {}

  /** Each row as a `Role`, a hub role with its sealed value. */
  private async rolesFromRows(rows: (typeof rolesTable.$inferSelect)[]): Promise<Role[]> {
    // A sealed role is a hub role, and its headers are scoped by its hub.
    const byHub = new Map<string, { id: string; sealedBlob: string }[]>()
    for (const r of rows) {
      if (!r.sealedBlob || r.hubId === null) continue
      const list = byHub.get(r.hubId) ?? []
      list.push({ id: r.id, sealedBlob: r.sealedBlob })
      byHub.set(r.hubId, list)
    }
    const sealed = new Map<string, StoredSealedTier>()
    for (const [hubId, hubRows] of byHub) {
      for (const [id, tier] of await this.groupKeys.hubValues(hubId, HUB_VALUE_TYPE.role, hubRows, this.db)) sealed.set(id, tier)
    }
    return rows.map(r => roleFromRow(r, sealed.get(r.id) ?? null))
  }

  /**
   * Every role definition — deployment-wide and hub-owned alike. This is the
   * catalogue authorisation resolves against; it is never a listing a client
   * sees whole (see {@link listRoles}), because it holds every hub's roles.
   */
  async getRoles(): Promise<{ roles: Role[] }> {
    const now = Date.now()
    if (_rolesCache && _rolesCache.expiresAt > now) {
      return { roles: _rolesCache.roles }
    }
    const generation = _rolesCacheGeneration
    const rows = await this.db.select().from(rolesTable)
    const userCounts = await this.db
      .select({ roleId: sql<string>`unnest(${users.roles})`, count: sql<number>`count(*)` })
      .from(users)
      .groupBy(sql`unnest(${users.roles})`)
    const countByRole = new Map<string, number>()
    for (const uc of userCounts) {
      countByRole.set(uc.roleId, Number(uc.count))
    }
    const rolesList: Role[] = (await this.rolesFromRows(rows)).map((r) => ({
      ...r,
      assignedUserCount: countByRole.get(r.id) ?? 0,
    }))
    // Don't cache empty results — they indicate a race with reset/ensureInit —
    // nor a read a role write overlapped: it may predate that write.
    if (rolesList.length > 0 && generation === _rolesCacheGeneration) {
      _rolesCache = { roles: rolesList, expiresAt: now + ROLES_CACHE_TTL_MS }
    }
    return { roles: rolesList }
  }

  /**
   * The roles a scope offers: with `hubId` null, the deployment-wide roles
   * only; with a hub, those plus the roles that hub owns. One hub's roles are
   * never listed to another — their names are sealed under a key the other
   * hub's members do not hold, and even their permission sets describe the
   * organisation that defined them (#2780).
   */
  async listRoles(hubId: string | null): Promise<{ roles: Role[] }> {
    const { roles } = await this.getRoles()
    return { roles: roles.filter(r => (r.hubId ?? null) === null || r.hubId === hubId) }
  }

  /**
   * Create a role owned by `hubId`. Its `{ name, description }` arrives sealed
   * to the hub's `members` group and passes the write guard; the server holds
   * no key that opens it (#2780, #2961). The client mints the id, because the
   * sealed value binds it.
   */
  async createHubRole(hubId: string, data: {
    id: string
    permissions: string[]
    sealed: HubTier
  }): Promise<Role> {
    assertHubPermissions(data.permissions)
    const { id } = data
    const now = new Date()
    await this.db.transaction(async (tx) => {
      // The id is the slug, so the unique index on either refuses a replayed id.
      const inserted = await tx.insert(rolesTable).values({
        id,
        name: null,
        hubId,
        slug: id,
        permissions: data.permissions,
        isDefault: false,
        isSystem: false,
        description: '',
        sealedBlob: data.sealed.blob,
        createdAt: now,
        updatedAt: now,
      })
        .onConflictDoNothing()
        .returning({ id: rolesTable.id })
      if (inserted.length === 0) throw new ServiceError(409, `Role "${id}" already exists`)
      await this.groupKeys.putHubValue(tx, hubId, HUB_VALUE_TYPE.role, id, data.sealed)
    })
    invalidateRolesCache()
    return this.requireRole(id, hubId)
  }

  /** Edit a role `hubId` owns: its sealed name/description and its permissions. */
  async updateHubRole(hubId: string, id: string, data: {
    permissions?: string[]
    sealed?: HubTier
  }): Promise<Role> {
    const existing = await this.requireOwnedRole(hubId, id)
    if (data.permissions) assertHubPermissions(data.permissions)
    await this.writeRoleUpdate(existing, data.permissions, data.sealed ? { hubId, sealed: data.sealed } : null)
    return this.requireRole(id, hubId)
  }

  /** Delete a role `hubId` owns. */
  async deleteHubRole(hubId: string, id: string): Promise<{ ok: true }> {
    await this.writeRoleDelete(await this.requireOwnedRole(hubId, id))
    return { ok: true }
  }

  /**
   * One role as `scope` sees it: a deployment-wide role from any scope, a
   * hub-owned role only from its own hub (`scope` null sees every role — the
   * deployment router has already refused what it must). 404 otherwise.
   */
  private async requireRole(id: string, scope: string | null): Promise<Role> {
    const [row] = await this.db.select().from(rolesTable).where(eq(rolesTable.id, id))
    if (!row || (scope !== null && row.hubId !== null && row.hubId !== scope)) {
      throw new ServiceError(404, 'Role not found')
    }
    return (await this.rolesFromRows([row]))[0]!
  }

  /**
   * A role `hubId` owns, for a write. A deployment-wide role is one the hub
   * lists but does not own, so it is refused with 403. Another hub's role is
   * not listed to it and stays 404 (from {@link requireRole}), so the answer
   * never says it exists.
   */
  private async requireOwnedRole(hubId: string, id: string): Promise<Role> {
    const role = await this.requireRole(id, hubId)
    if (role.hubId !== hubId) {
      throw new ServiceError(403, 'A hub cannot modify or delete a deployment-wide role, only its own roles')
    }
    return role
  }

  private async writeRoleUpdate(
    existing: Role,
    permissions: string[] | undefined,
    sealed: { hubId: string; sealed: HubTier } | null,
  ): Promise<void> {
    if (existing.isSystem) {
      throw new ServiceError(403, 'Cannot modify system roles')
    }
    const updates: Partial<typeof rolesTable.$inferInsert> = { updatedAt: new Date() }
    if (permissions) updates.permissions = permissions
    if (sealed) updates.sealedBlob = sealed.sealed.blob

    await this.db.transaction(async (tx) => {
      // A deployment-wide role is shared: an edit can strip admin authority
      // from every hub that assigns it, so it runs under the hub-admin
      // invariant (#2126). A hub role is held to the same rule in its hub.
      if (permissions) await assertRoleChangeKeepsAdmins(tx, existing.id, permissions)
      await tx
        .update(rolesTable)
        .set(updates)
        .where(eq(rolesTable.id, existing.id))
      if (sealed) await this.groupKeys.putHubValue(tx, sealed.hubId, HUB_VALUE_TYPE.role, existing.id, sealed.sealed)
    })

    // Invalidate the roles cache so subsequent requests pick up the updated
    // permissions immediately. Without this, the 30-second cache TTL serves the
    // old permissions to the very next request after an admin edits a role.
    invalidateRolesCache()
  }

  private async writeRoleDelete(existing: Role): Promise<void> {
    if (existing.isDefault) {
      throw new ServiceError(403, 'Cannot delete default roles')
    }
    await this.db.transaction(async (tx) => {
      await assertRoleChangeKeepsAdmins(tx, existing.id, null)
      await tx.delete(rolesTable).where(eq(rolesTable.id, existing.id))
      // No header outlives its document.
      if (existing.hubId) await this.groupKeys.deleteHeaders(tx, { hub: existing.hubId, typeRef: HUB_VALUE_TYPE.role }, [existing.id])
    })
    invalidateRolesCache()
  }

  async getEffectivePermissions(userId: string, hubId?: string): Promise<{ userId: string; permissions: string[] }> {
    const [user] = await this.db
      .select()
      .from(users)
      .where(eq(users.pubkey, userId))
    if (!user) {
      throw new ServiceError(404, 'User not found')
    }

    const { resolveAccountPermissions, resolveHubPermissions } = await import('@shared/permissions')
    const allRoles = await this.getRoles()
    const hubRoles = Array.isArray(user.hubRoles) ? user.hubRoles as HubRoleAssignment[] : []

    const permissions = hubId
      // Resolve for a specific hub (that hub's roles; super-admin globals)
      ? resolveHubPermissions(user.roles ?? [], hubRoles, allRoles.roles, hubId)
      // Union of global permissions and every hub's permissions
      : resolveAccountPermissions(user.roles ?? [], hubRoles, allRoles.roles)
    return { userId, permissions }
  }
}
