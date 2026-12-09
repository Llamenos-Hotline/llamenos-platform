/**
 * One admin, one answer (#3648): every place the server asks a question of a
 * hub authority in wildcard form gets the answer the authority's own
 * resolution gives.
 *
 * The defect this pins: `boundToCatalog` replaces a `domain:*` by the ids a
 * role's version had once a later version added under that domain, and two
 * callers still tested the literal wildcard — the entity-type bypass in
 * middleware/permission-guard.ts (`cases:*`) and the grant ceiling in
 * lib/hub-scope.ts (a role's raw `domain:*`). A hub admin whose role is bounded
 * to the version their bundle was signed under then held every `cases` id of
 * that version yet was refused both, with a 403 for authority the grant says
 * they hold. All three now go through the one bounded expansion
 * (`boundToCatalog`, via `boundedShortfall`), at the hub's catalogue version.
 *
 * This file grows the catalogue under `cases:*` — `cases:import` and
 * `cases:export` move into a version 2 — because `cases` is the domain the
 * entity-type bypass asks about.
 */
import { describe, expect, it, vi } from 'vitest'
import { Hono, type Context } from 'hono'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import type { AppEnv } from '@worker/types'

const GROWN = ['cases:export', 'cases:import']

vi.mock('../../../../packages/protocol/hub-chain-permissions.json', async importOriginal => {
  const real = (await importOriginal<{ default: { catalogVersions: { version: number; permissions: string[]; readerPurposes: string[] }[] } }>()).default
  const v1 = real.catalogVersions[0]
  return {
    default: {
      ...real,
      catalogVersions: [
        { ...v1, permissions: v1.permissions.filter(p => !GROWN.includes(p)) },
        { version: 2, permissions: GROWN, readerPurposes: [] },
      ],
    },
  }
})

const { CATALOG_VERSION, DEFAULT_ROLES, boundToCatalog, expandPermissions, permissionGranted, resolveHubPermissions } = await import('@shared/permissions')
const { chainDerivedHubRoles } = await import('../../services/hub-chain')
const { requireEntityTypeAccess } = await import('../../middleware/permission-guard')
const { checkRoleGrant } = await import('../../lib/hub-scope')

const HUB = 'hub-bounded'
const ADMIN_USER = 'a'.repeat(64)
const VOLUNTEER_USER = 'b'.repeat(64)
const roleOf = (id: string) => DEFAULT_ROLES.find(r => r.id === id)!.permissions
const ADMIN = roleOf('role-hub-admin')
const VOLUNTEER = roleOf('role-volunteer')
const catalog = DEFAULT_ROLES.map(r => ({ id: r.id, permissions: r.permissions, hubId: null }))
const allRoles = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '', updatedAt: '' }))

/** A hub's verified state at `chainAt`, its admin bundle signed under `adminAt`. */
function hubState(chainAt: number, adminAt: number): HubChainState {
  return {
    hub: HUB,
    head: { seq: 5, hash: '0'.repeat(64) },
    founder: ADMIN_USER,
    bootstrap: 0,
    ...(chainAt === 1 ? {} : { catalogVersion: chainAt }),
    bundles: [
      { bundle: 'role-hub-admin', permissions: expandPermissions(ADMIN, adminAt), permsHash: '1'.repeat(64), ...(adminAt === 1 ? {} : { catalogVersion: adminAt }) },
      { bundle: 'role-volunteer', permissions: expandPermissions(VOLUNTEER, 1), permsHash: '2'.repeat(64) },
    ],
    members: [
      { user: ADMIN_USER, bundles: ['role-hub-admin'], permissions: [] },
      { user: VOLUNTEER_USER, bundles: ['role-volunteer'], permissions: [] },
    ],
    userHeads: [],
    groups: [],
    connectors: [],
    rotations: [],
  }
}

/**
 * The three sites' answers for `user` in a hub whose chain is at `chainAt`:
 *  - `resolved`: their resolved authority (site 1, resolveHubPermissions)
 *    holds every `cases` id, and every id of the hub admin role, that exist at
 *    the hub's version — read off the resolved set id by id, with no wildcard;
 *  - `bypass`: the entity-type guard lets them past a role restriction (site 2);
 *  - `mayGrant`: the grant ceiling lets them grant the hub admin role (site 3).
 */
async function answers(state: HubChainState, user: string) {
  const derived = chainDerivedHubRoles(state, catalog, HUB).get(user)
  const hubRoles = derived ? [{ hubId: HUB, roleIds: derived.roleIds, catalogVersions: derived.catalogVersions }] : []
  const chainAt = state.catalogVersion ?? 1
  const permissions = resolveHubPermissions([], hubRoles, allRoles, HUB)
  const services = {
    hubChain: { catalogVersion: vi.fn(async () => chainAt) },
    entitySchema: { getEntityTypeById: vi.fn(async () => ({ accessRoles: ['legal-observer'], editRoles: ['legal-observer'] })) },
  }
  const vars: Record<string, unknown> = { permissions, hubId: HUB, user: { roles: [], hubRoles }, allRoles, services }

  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    for (const [k, v] of Object.entries(vars)) c.set(k as never, v as never)
    await next()
  })
  app.get('/entity/:entityTypeId', requireEntityTypeAccess('read'), c => c.json({ ok: true }))
  const bypass = (await app.request('/entity/et-1')).status === 200

  const ctx = { get: (k: string) => vars[k] } as unknown as Context<AppEnv>
  const mayGrant = (await checkRoleGrant(ctx, ['role-hub-admin'])) === null

  const holdsAll = (ids: string[]) => ids.every(p => permissionGranted(permissions, p))
  const resolved = holdsAll(expandPermissions(['cases:*'], chainAt)) && holdsAll(expandPermissions(ADMIN, chainAt))
  return { resolved, bypass, mayGrant }
}

describe('a wildcard question gets the same answer at every site (#3648)', () => {
  it('the catalogue grew under cases:*, so a version-1 admin role is bounded to ids, not the wildcard', () => {
    expect(CATALOG_VERSION).toBe(2)
    const atOne = boundToCatalog(ADMIN, 1)
    expect(atOne).not.toContain('cases:*')
    expect(atOne).toContain('cases:read-all')
    for (const p of GROWN) expect(atOne).not.toContain(p)
  })

  it('a hub admin bounded to the version their hub is at is let past the entity-type guard and may grant their own role', async () => {
    // The regression: their resolved set has every version-1 `cases` id but
    // no literal `cases:*`, which both guards used to test for.
    expect(await answers(hubState(1, 1), ADMIN_USER)).toEqual({ resolved: true, bypass: true, mayGrant: true })
  })

  it('after the hub adopted version 2 and the admin bundle was re-signed under it, still the same yes everywhere', async () => {
    expect(await answers(hubState(2, 2), ADMIN_USER)).toEqual({ resolved: true, bypass: true, mayGrant: true })
  })

  it('an admin whose bundle is behind the hub\'s version lacks the new ids, and every site says so', async () => {
    expect(await answers(hubState(2, 1), ADMIN_USER)).toEqual({ resolved: false, bypass: false, mayGrant: false })
  })

  it('a volunteer holds none of it, and every site says so', async () => {
    expect(await answers(hubState(1, 1), VOLUNTEER_USER)).toEqual({ resolved: false, bypass: false, mayGrant: false })
  })

  it('a role naming a later version\'s id explicitly is beyond an authority bounded below it', async () => {
    const { boundedShortfall } = await import('@shared/permissions')
    const held = boundToCatalog(ADMIN, 1)
    expect(boundedShortfall(held, ['cases:*'], 1)).toEqual([])
    expect(boundedShortfall(held, ['cases:import'], 1)).toEqual(['cases:import'])
  })
})
