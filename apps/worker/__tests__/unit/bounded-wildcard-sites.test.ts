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
 * Creating an invite (routes/invites.ts) is the fourth such site: it had its own
 * copy of the grant ceiling, still testing a role's raw `domain:*`, so a hub
 * admin could not invite another. It now asks the one ceiling every role grant
 * asks (`checkRoleGrantIn`), and is driven here through the route itself.
 *
 * This file grows the catalogue two ways. Under `cases:*`: `cases:import` and
 * `cases:export` move into a version 2, because `cases` is the domain the
 * entity-type bypass asks about. And by a WHOLE domain the hub admin role
 * names, `firehose:*`: at version 1 that wildcard expands to nothing, which
 * must neither be met by a caller who holds nothing nor stop an admin granting
 * their own role.
 */
import { describe, expect, it, vi } from 'vitest'
import { Hono, type Context } from 'hono'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import type { AppEnv } from '@worker/types'

const GROWN = ['cases:export', 'cases:import']
/** A domain version 1 has nothing of. */
const isNewDomain = (p: string) => p.startsWith('firehose:')

vi.mock('../../../../packages/protocol/hub-chain-permissions.json', async importOriginal => {
  const real = (await importOriginal<{ default: { catalogVersions: { version: number; permissions: string[]; readerPurposes: string[] }[] } }>()).default
  const v1 = real.catalogVersions[0]
  // Everything later than version 1, in one version.
  const later = real.catalogVersions.slice(1)
  return {
    default: {
      ...real,
      catalogVersions: [
        { ...v1, permissions: v1.permissions.filter(p => !GROWN.includes(p) && !isNewDomain(p)) },
        { version: 2, permissions: [...later.flatMap(v => v.permissions), ...GROWN, ...v1.permissions.filter(isNewDomain)], readerPurposes: later.flatMap(v => v.readerPurposes) },
      ],
    },
  }
})

// The invite route's other collaborators; what is under test is its grant ceiling.
vi.mock('@worker/middleware/auth', () => ({ auth: async (_c: unknown, next: () => Promise<void>) => next() }))
vi.mock('@worker/services/audit', () => ({ audit: vi.fn(async () => undefined) }))
vi.mock('@llamenos/crypto/ffi', async importOriginal => ({
  ...(await importOriginal<typeof import('@llamenos/crypto/ffi')>()),
  hubChainCall: (op: string) => {
    if (op === 'inviteCodeHash') return { inviteCodeHash: '7'.repeat(64) }
    throw new Error(`unexpected hub-chain crate call ${op}`)
  },
}))

const { CATALOG_VERSION, DEFAULT_ROLES, boundToCatalog, expandPermissions, grantShortfall, boundedShortfall, permissionGranted, resolveAccountPermissions, resolveHubPermissions } = await import('@shared/permissions')
const { chainDerivedHubRoles } = await import('../../services/hub-chain')
const { requireEntityTypeAccess } = await import('../../middleware/permission-guard')
const { checkRoleGrant } = await import('../../lib/hub-scope')
const { default: invitesRoutes } = await import('../../routes/invites')

const HUB = 'hub-bounded'
const ADMIN_USER = 'a'.repeat(64)
const VOLUNTEER_USER = 'b'.repeat(64)
const roleOf = (id: string) => DEFAULT_ROLES.find(r => r.id === id)!.permissions
const ADMIN = roleOf('role-hub-admin')
const VOLUNTEER = roleOf('role-volunteer')
const catalog = DEFAULT_ROLES.map(r => ({ id: r.id, permissions: r.permissions, hubId: null }))
const allRoles = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '', updatedAt: '' }))

/** An invite into the hub admin role, as an inviter's device sends it. */
const INVITE = {
  name: 'New admin',
  phone: '+15555550100',
  roleIds: ['role-hub-admin'],
  hubId: HUB,
  anchor: { hub: HUB, seq: 5, hash: '0'.repeat(64) },
  code: '0b8f4d0e-6c1e-4a52-9d77-2d4a3f0c9a11',
  inviterSignature: { inviterDevice: 'd'.repeat(64), inviterUserHead: { seq: 1, hash: 'e'.repeat(64) }, sig: 'f'.repeat(128) },
}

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
 * The four sites' answers for `user` in a hub whose chain is at `chainAt`:
 *  - `resolved`: their resolved authority (site 1, resolveHubPermissions)
 *    holds every `cases` id, and every id of the hub admin role, that exist at
 *    the hub's version — read off the resolved set id by id, with no wildcard;
 *  - `bypass`: the entity-type guard lets them past a role restriction (site 2);
 *  - `mayGrant`: the grant ceiling lets them grant the hub admin role (site 3);
 *  - `mayInvite`: `POST /invites` lets them invite someone into it (site 4).
 */
async function answers(state: HubChainState, user: string) {
  const derived = chainDerivedHubRoles(state, catalog, HUB).get(user)
  const hubRoles = derived ? [{ hubId: HUB, roleIds: derived.roleIds, catalogVersions: derived.catalogVersions }] : []
  const chainAt = state.catalogVersion ?? 1
  const permissions = resolveHubPermissions([], hubRoles, allRoles, HUB)
  const services = {
    hubChain: { catalogVersion: vi.fn(async () => chainAt), verifyInvite: vi.fn(async () => undefined) },
    hubs: { getHub: vi.fn(async () => ({ id: HUB, status: 'active' })) },
    identity: { createInvite: vi.fn(async () => ({ code: INVITE.code })) },
    entitySchema: { getEntityTypeById: vi.fn(async () => ({ accessRoles: ['legal-observer'], editRoles: ['legal-observer'] })) },
  }
  const vars: Record<string, unknown> = { permissions, hubId: HUB, user: { roles: [], hubRoles }, allRoles, services }

  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    for (const [k, v] of Object.entries(vars)) c.set(k as never, v as never)
    await next()
  })
  app.route('/invites', invitesRoutes)
  app.get('/entity/:entityTypeId', requireEntityTypeAccess('read'), c => c.json({ ok: true }))
  const bypass = (await app.request('/entity/et-1')).status === 200

  const ctx = { get: (k: string) => vars[k] } as unknown as Context<AppEnv>
  const mayGrant = (await checkRoleGrant(ctx, ['role-hub-admin'])) === null

  const invited = await app.request('/invites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(INVITE) })
  const mayInvite = invited.status === 201
  // Refused means refused for authority, never for a malformed request.
  if (!mayInvite) expect(invited.status).toBe(403)

  const holdsAll = (ids: string[]) => ids.every(p => permissionGranted(permissions, p))
  const resolved = holdsAll(expandPermissions(['cases:*'], chainAt)) && holdsAll(expandPermissions(ADMIN, chainAt))
  return { resolved, bypass, mayGrant, mayInvite }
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
    expect(await answers(hubState(1, 1), ADMIN_USER)).toEqual({ resolved: true, bypass: true, mayGrant: true, mayInvite: true })
  })

  it('after the hub adopted version 2 and the admin bundle was re-signed under it, still the same yes everywhere', async () => {
    expect(await answers(hubState(2, 2), ADMIN_USER)).toEqual({ resolved: true, bypass: true, mayGrant: true, mayInvite: true })
  })

  it('an admin whose bundle is behind the hub\'s version lacks the new ids, and every site says so', async () => {
    expect(await answers(hubState(2, 1), ADMIN_USER)).toEqual({ resolved: false, bypass: false, mayGrant: false, mayInvite: false })
  })

  it('a volunteer holds none of it, and every site says so', async () => {
    expect(await answers(hubState(1, 1), VOLUNTEER_USER)).toEqual({ resolved: false, bypass: false, mayGrant: false, mayInvite: false })
  })

  it('a role naming a later version\'s id explicitly is beyond an authority bounded below it', async () => {
    const held = boundToCatalog(ADMIN, 1)
    expect(boundedShortfall(held, ['cases:*'], 1)).toEqual([])
    expect(boundedShortfall(held, ['cases:import'], 1)).toEqual(['cases:import'])
  })

  it('a wildcard over a domain the hub\'s version has nothing of is never met by holding nothing', () => {
    // It expands to no ids at version 1; an empty requirement is not a met one.
    expect(boundToCatalog(['firehose:*'], 1)).toEqual([])
    expect(boundedShortfall([], ['firehose:*'], 1)).toEqual(['firehose:*'])
    expect(boundedShortfall(['calls:answer'], ['calls:answer', 'firehose:*'], 1)).toEqual(['firehose:*'])
    // At version 2 the domain exists and is asked for id by id.
    expect(boundedShortfall(boundToCatalog(ADMIN, 2), ['firehose:*'], 2)).toEqual([])
    expect(boundedShortfall(boundToCatalog(ADMIN, 1), ['firehose:*'], 2)).toEqual(['firehose:*'])
  })

  it('only a caller whose own role names the new domain may grant a role naming it before the hub adopts it', () => {
    const held = boundToCatalog(ADMIN, 1)
    expect(grantShortfall(held, ADMIN, ADMIN, 1)).toEqual([])
    expect(grantShortfall(VOLUNTEER, VOLUNTEER, ['firehose:*'], 1)).toEqual(['firehose:*'])
    expect(grantShortfall(VOLUNTEER, VOLUNTEER, ['cases:import'], 1)).toEqual(['cases:import'])
    // Once the hub is at version 2, naming it is not holding it.
    expect(grantShortfall(held, ADMIN, ['firehose:*', 'cases:import'], 2)).toEqual(['firehose:*', 'cases:import'])
  })

  it('the account is described with what its hub roles confer at their bundles\' versions, and no more', () => {
    const at = (version: number) => resolveAccountPermissions([], [{ hubId: HUB, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': version } }], allRoles)
    expect(permissionGranted(at(1), 'cases:read-all')).toBe(true)
    for (const p of [...GROWN, 'firehose:read']) {
      expect(permissionGranted(at(1), p), p).toBe(false)
      expect(permissionGranted(at(2), p), p).toBe(true)
    }
    // Global roles are the deployment's, bounded by no hub's chain.
    expect(resolveAccountPermissions(['role-super-admin'], [], allRoles)).toEqual(['*'])
  })
})
