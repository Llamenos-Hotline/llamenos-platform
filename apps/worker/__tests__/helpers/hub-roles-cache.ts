/**
 * Write a user's cached `users.hub_roles` for a hub directly, for the
 * integration tests of the SERVER-SIDE guards that read that cache (last-admin
 * counting, role-definition edits, user-route authority, reader sets, ring
 * targets). Those tests build service-level hubs with `HubService.createHub`
 * and no genesis, over pseudo-pubkeys that are not Ed25519 keys, so there is no
 * chain to sign into and the guards under test are exactly what is being run
 * over a cache state they set up.
 *
 * It is a TEST HELPER and not in the worker's source tree: no route, dev
 * surface or seeder reaches it (#3139). Anything a client could observe —
 * the `/api/test-*` routes, the sample hub — signs its members into the hub's
 * chain instead (services/dev-fixtures.ts).
 */
import { eq } from 'drizzle-orm'
import type { Database } from '../../db'
import { users } from '../../db/schema'
import { ServiceError } from '../../services/service-error'
import { replaceHubRole, type HubRoleAssignment } from '../../lib/hub-admin'
import { CATALOG_VERSION } from '@shared/permissions'

/**
 * `catalogVersions` bounds each role (#3648); a role it does not name is
 * bounded to the newest catalogue, as a chainless hub's founder is.
 */
export async function seedHubRolesCache(
  db: Database,
  data: { pubkey: string; hubId: string; roleIds: string[]; catalogVersions?: Record<string, number> },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, data.pubkey)).for('update').limit(1)
    if (!row) throw new ServiceError(404, 'User not found')
    const versions = Object.fromEntries(data.roleIds.map(id => [id, data.catalogVersions?.[id] ?? CATALOG_VERSION]))
    const hubRoles = replaceHubRole((row.hubRoles as HubRoleAssignment[] | null) ?? [], data.hubId, data.roleIds, versions)
    await tx.update(users).set({ hubRoles, updatedAt: new Date() }).where(eq(users.pubkey, data.pubkey))
  })
}
