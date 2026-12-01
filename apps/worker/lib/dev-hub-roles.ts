/**
 * TEST FIXTURE: write a user's `hub_roles` for a hub directly, bypassing the
 * hub authority chain.
 *
 * Production has no such write (#3133): a hub role is a signed `role_grant`
 * on the chain and `hub_roles` is written only from the crate's state_after.
 * This exists for the `/api/test-*` dev surface and the sample seeder, which
 * build hubs from fixtures that hold no member's device key and whose hubs
 * have no chain to sign into. Its callers are gated by `devRouteDenied` /
 * `devSurfacesEnabled`, and a member it writes is not a member to any client
 * that verifies the chain: the clients read permissions from the chain.
 * Replacing it with chain-signed fixtures is #3139.
 */
import { eq } from 'drizzle-orm'
import type { Database } from '../db'
import { users } from '../db/schema'
import { ServiceError } from '../services/service-error'
import { replaceHubRole, type HubRoleAssignment } from './hub-admin'

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

/** {@link devFixtureSetHubRoles} inside the caller's transaction. */
export async function devFixtureSetHubRolesInTx(tx: Tx, data: { pubkey: string; hubId: string; roleIds: string[] }): Promise<void> {
  const [row] = await tx.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, data.pubkey)).for('update').limit(1)
  if (!row) throw new ServiceError(404, 'User not found')
  const hubRoles = replaceHubRole((row.hubRoles as HubRoleAssignment[] | null) ?? [], data.hubId, data.roleIds)
  await tx.update(users).set({ hubRoles, updatedAt: new Date() }).where(eq(users.pubkey, data.pubkey))
}

export async function devFixtureSetHubRoles(db: Database, data: { pubkey: string; hubId: string; roleIds: string[] }): Promise<void> {
  await db.transaction(tx => devFixtureSetHubRolesInTx(tx, data))
}
