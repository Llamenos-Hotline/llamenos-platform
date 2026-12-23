/**
 * The `hub_roles` invariant (#3185): `users.hub_roles` is a CACHE of what each
 * hub's verified authority chain grants, so for every hub that has a chain the
 * cache must equal the chain's derivation, for every user — a member the cache
 * misses, a non-member it still lists, and a role it holds that the chain does
 * not grant are all drift.
 *
 * Runner-neutral (bun:test and vitest). Call {@link hubRolesDrift} (or {@link expectHubRolesMatchChain}) after a test
 * that changes membership: invite redemption, admission, a grant, a revoke,
 * account creation, hub creation. Nothing in production runs this — drift is
 * surfaced by tests, never repaired at runtime.
 *
 * The expected side is `chainDerivedHubRoles` over the chain as the crate
 * verifies it, so a hub whose stored chain no longer verifies throws here
 * rather than passing vacuously. A hub with NO chain (service-level test
 * fixtures only — dev-surface and sample hubs have one, #3139) has nothing to
 * compare and is skipped.
 */
import { sql } from 'drizzle-orm'
import type { Database } from '../../db'
import { users } from '../../db/schema'
import { loadRoleCatalog, type HubRoleAssignment } from '../../lib/hub-admin'
import { chainDerivedHubRoles, HubChainService } from '../../services/hub-chain'
import { GroupKeysService } from '../../services/group-keys'
import { assignmentCatalogVersion } from '@shared/permissions'

export interface HubRolesDrift {
  hubId: string
  pubkey: string
  /** What the chain's derivation says the user holds in the hub, as `roleId@catalogVersion`. */
  expected: string[]
  /** What `users.hub_roles` holds for them in the hub, as `roleId@catalogVersion`. */
  cached: string[]
}

/** Every user whose cached roles in a hub differ from the chain's derivation, across `hubIds`. */
export async function hubRolesDrift(db: Database, hubIds: readonly string[]): Promise<HubRolesDrift[]> {
  const chain = new HubChainService(db, new GroupKeysService(db))
  const catalog = await loadRoleCatalog(db)
  const drift: HubRolesDrift[] = []
  for (const hubId of hubIds) {
    const state = await chain.state(hubId)
    if (state === null) continue
    const expected = chainDerivedHubRoles(state, catalog, hubId)
    const rows = await db
      .select({ pubkey: users.pubkey, hubRoles: users.hubRoles })
      .from(users)
      .where(sql`${users.hubRoles} @> jsonb_build_array(jsonb_build_object('hubId', ${hubId}::text))
        OR ${users.pubkey} IN (${sql.join(state.members.map(m => sql`${m.user}`), sql`, `)})`)
    for (const row of rows) {
      // A role and the catalogue version it is bounded to (#3648): a cache
      // holding the right role at the wrong version is drift too.
      const assignment = ((row.hubRoles as HubRoleAssignment[] | null) ?? []).find(hr => hr.hubId === hubId)
      const cached = (assignment?.roleIds ?? []).map(id => `${id}@${assignmentCatalogVersion(assignment ?? {}, id)}`).sort()
      const derived = expected.get(row.pubkey)
      const want = (derived?.roleIds ?? []).map(id => `${id}@${derived?.catalogVersions[id] ?? 1}`).sort()
      if (cached.join('\n') !== want.join('\n')) drift.push({ hubId, pubkey: row.pubkey, expected: want, cached })
    }
  }
  return drift
}

/** Fails, naming every drifted user, unless `hub_roles` equals the verified chain in each of `hubIds`. */
export async function expectHubRolesMatchChain(db: Database, hubIds: readonly string[]): Promise<void> {
  const drift = await hubRolesDrift(db, hubIds)
  if (drift.length > 0) {
    throw new Error(`users.hub_roles drifted from the verified hub chain:\n${JSON.stringify(drift, null, 2)}`)
  }
}
