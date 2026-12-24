/**
 * Growing the permission catalogue (#3648), on the server: a hub founded
 * before the growth keeps its admin, gains nothing it was not signed, and
 * gains the new permissions once an admin re-signs its bundle after the chain
 * adopted the new version.
 *
 * This file folds everything after version 1 into a version 2, and moves two
 * version-1 ids, and the reader purpose gated by one of them, into it:
 * `shifts:manage-overrides` (the `shift-overrides` purpose — so a new
 * requirement of setting the escrow key, as #3645's purpose is) and
 * `shifts:manage-fallback`. The hub admin role holds `shifts:*`, so both are
 * exactly what a wildcard would silently widen an existing hub's admins to.
 * The crate's side — old links still verify, the upgrade link is required —
 * is pinned in packages/crypto (`hub_chain::tests`, catalogue growth).
 */
import { describe, expect, it, vi } from 'vitest'
import type { HubChainState } from '@protocol/schemas/hub-chain'

const GROWN = ['shifts:manage-fallback', 'shifts:manage-overrides']

vi.mock('../../../../packages/protocol/hub-chain-permissions.json', async importOriginal => {
  const real = (await importOriginal<{ default: { catalogVersions: { version: number; permissions: string[]; readerPurposes: string[] }[] } }>()).default
  const v1 = real.catalogVersions[0]
  // Everything later than version 1, in one version.
  const later = real.catalogVersions.slice(1)
  return {
    default: {
      ...real,
      catalogVersions: [
        { ...v1, permissions: v1.permissions.filter(p => !GROWN.includes(p)), readerPurposes: v1.readerPurposes.filter(p => p !== 'shift-overrides') },
        { version: 2, permissions: [...later.flatMap(v => v.permissions), ...GROWN], readerPurposes: [...later.flatMap(v => v.readerPurposes), 'shift-overrides'] },
      ],
    },
  }
})

const { CATALOG_VERSION, DEFAULT_ROLES, PERMISSION_CATALOG, READER_PURPOSE_PERMISSIONS, boundToCatalog, expandPermissions, permissionGranted, resolveHubPermissions } = await import('@shared/permissions')
const { administersHub, holdsInHub } = await import('../../lib/hub-admin')
const { assertMayManageHubEscrow, hubEscrowManagePermissions } = await import('../../lib/readers')
const { chainDerivedHubRoles } = await import('../../services/hub-chain')

const HUB = 'hub-grown'
const FOUNDER = 'f'.repeat(64)
const MEMBER = 'e'.repeat(64)
const ADMIN = DEFAULT_ROLES.find(r => r.id === 'role-hub-admin')!.permissions
const VOLUNTEER = DEFAULT_ROLES.find(r => r.id === 'role-volunteer')!.permissions
const catalog = DEFAULT_ROLES.map(r => ({ id: r.id, permissions: r.permissions, hubId: null }))
const allRoles = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '', updatedAt: '' }))

/**
 * A hub's verified state: the founder holds the admin bundle, a member the
 * volunteer bundle. `adminAt` is the catalogue version the admin bundle was
 * signed under (absent: a pre-versioning chain), `chainAt` the chain's.
 */
function hubState(opts: { chainAt?: number; adminAt?: number; adminPerms?: string[] } = {}): HubChainState {
  const adminAt = opts.adminAt ?? 1
  return {
    hub: HUB,
    head: { seq: 5, hash: '0'.repeat(64) },
    founder: FOUNDER,
    bootstrap: 0,
    ...(opts.chainAt === undefined ? {} : { catalogVersion: opts.chainAt }),
    bundles: [
      {
        bundle: 'role-hub-admin',
        permissions: opts.adminPerms ?? expandPermissions(ADMIN, adminAt),
        permsHash: '1'.repeat(64),
        ...(opts.adminAt === undefined ? {} : { catalogVersion: adminAt }),
      },
      { bundle: 'role-volunteer', permissions: expandPermissions(VOLUNTEER, 1), permsHash: '2'.repeat(64) },
    ],
    members: [
      { user: FOUNDER, bundles: ['role-hub-admin'], permissions: [] },
      { user: MEMBER, bundles: ['role-volunteer'], permissions: [] },
    ],
    userHeads: [],
    groups: [],
    connectors: [],
    rotations: [],
  }
}

/** The founder as the server sees them once `state` is cached into `users.hub_roles`. */
function founderOf(state: HubChainState) {
  const derived = chainDerivedHubRoles(state, catalog, HUB).get(FOUNDER)
  const hubRoles = derived ? [{ hubId: HUB, roleIds: derived.roleIds, catalogVersions: derived.catalogVersions }] : []
  return { active: true, status: 'active', hubRoles, derived }
}

describe('catalogue growth on the server (#3648)', () => {
  it('the catalogue has grown: version 2 introduces ids the hub admin role reaches by wildcard', () => {
    expect(CATALOG_VERSION).toBe(2)
    for (const p of GROWN) {
      expect(permissionGranted(ADMIN, p)).toBe(true)
      expect(expandPermissions(ADMIN, 1)).not.toContain(p)
      expect(expandPermissions(ADMIN, 2)).toContain(p)
    }
  })

  it('a hub founded before the growth still resolves its admin, who still reads what its members create', () => {
    const state = hubState()
    // The regression this guards: judged against TODAY's catalogue, the old
    // bundle no longer declares everything the admin role confers, and the
    // server would stop resolving the role.
    const declared = new Set(state.bundles[0].permissions)
    expect(expandPermissions(ADMIN, CATALOG_VERSION).every(p => declared.has(p))).toBe(false)

    const founder = founderOf(state)
    expect(founder.derived).toEqual({ roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': 1 } })
    // Still THE admin of the hub (the last-admin guards count them) …
    expect(administersHub(founder, HUB, catalog)).toBe(true)
    // … and still in the admin reader set every member's records are sealed to.
    expect(holdsInHub(founder, HUB, READER_PURPOSE_PERMISSIONS.admin, catalog)).toBe(true)
  })

  it('gains nothing the catalogue added until a bundle is re-signed: no unsigned widening at read time', () => {
    const founder = founderOf(hubState())
    const perms = resolveHubPermissions([], founder.hubRoles, allRoles, HUB)
    // Version-1 ids under the same wildcard still pass …
    expect(permissionGranted(perms, 'shifts:read')).toBe(true)
    // … the ids version 2 introduced do not, though `shifts:*` covers them.
    for (const p of GROWN) expect(permissionGranted(perms, p), p).toBe(false)
    expect(holdsInHub(founder, HUB, READER_PURPOSE_PERMISSIONS['shift-overrides'], catalog)).toBe(false)
  })

  it('the escrow-key route asks what the chain asks, under the chain\'s version', () => {
    const founder = founderOf(hubState())
    expect(hubEscrowManagePermissions(1)).not.toContain('shifts:manage-overrides')
    expect(hubEscrowManagePermissions(2)).toContain('shifts:manage-overrides')
    // A version-1 hub's admin may still rotate its escrow key …
    expect(() => assertMayManageHubEscrow(founder, HUB, catalog, 1)).not.toThrow()
    // … and once the chain adopts version 2, only after re-signing their bundle.
    expect(() => assertMayManageHubEscrow(founder, HUB, catalog, 2)).toThrow(/shifts:manage-overrides/)
  })

  it('after the signed upgrade and re-signed bundle, the admin holds the new permissions', () => {
    const founder = founderOf(hubState({ chainAt: 2, adminAt: 2 }))
    expect(founder.derived).toEqual({ roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': 2 } })
    const perms = resolveHubPermissions([], founder.hubRoles, allRoles, HUB)
    for (const p of GROWN) expect(permissionGranted(perms, p), p).toBe(true)
    expect(() => assertMayManageHubEscrow(founder, HUB, catalog, 2)).not.toThrow()
    // The volunteer bundle nobody re-signed stays bounded to version 1.
    expect(chainDerivedHubRoles(hubState({ chainAt: 2, adminAt: 2 }), catalog, HUB).get(MEMBER)).toEqual({
      roleIds: ['role-volunteer'],
      catalogVersions: { 'role-volunteer': 1 },
    })
  })

  it('a bundle re-signed under version 2 but narrower than the role there is not resolved', () => {
    // Signed at version 2 with only the version-1 ids: the role there confers
    // more than the bundle declares, the rule that predates versioning.
    const state = hubState({ chainAt: 2, adminAt: 2, adminPerms: expandPermissions(ADMIN, 1) })
    expect(founderOf(state).derived).toBeUndefined()
  })

  it('boundToCatalog withholds exactly what a later version introduced', () => {
    expect(boundToCatalog(['shifts:*'], 2)).toEqual(['shifts:*'])
    const atOne = boundToCatalog(['shifts:*'], 1)
    expect(atOne).not.toContain('shifts:*')
    expect(atOne).toContain('shifts:read')
    for (const p of GROWN) expect(atOne).not.toContain(p)
    expect(boundToCatalog(['shifts:manage-fallback', 'calls:answer'], 1)).toEqual(['calls:answer'])
    // A wildcard nothing grew under survives as itself, uncatalogued guards included.
    expect(boundToCatalog(['reports:*'], 1)).toEqual(['reports:*'])
  })

  // boundToCatalog looks a wildcard's ids up in a table built once (#3247);
  // the permission check stays the definition of what a wildcard covers.
  it('boundToCatalog expands every wildcard to exactly the ids permissionGranted says it covers', () => {
    const all = Object.keys(PERMISSION_CATALOG)
    const wildcards = ['*', ...new Set(all.map(p => `${p.split(':')[0]}:*`))]
    // A version before the first has no ids at all, so every wildcard is replaced
    // by its (empty) expansion there and none may survive as itself.
    for (const wildcard of wildcards) expect(boundToCatalog([wildcard], 0), wildcard).toEqual([])
    for (let version = 1; version <= CATALOG_VERSION; version++) {
      const nameable = new Set(all.filter(p => boundToCatalog([p], version).length > 0))
      for (const wildcard of wildcards) {
        const covered = all.filter(p => permissionGranted([wildcard], p))
        const expected = covered.every(p => nameable.has(p)) ? [wildcard] : covered.filter(p => nameable.has(p))
        expect(boundToCatalog([wildcard], version), `${wildcard} at version ${version}`).toEqual(expected)
      }
    }
    // A domain the catalogue does not list: nothing is covered, so it confers nothing (#3949).
    expect(boundToCatalog(['nope:*'], 1)).toEqual([])
  })

  // #3949: an empty expansion confers nothing on every path. A role made only of
  // wildcards over uncatalogued domains expands to no id, so any bundle declares
  // it vacuously and the hub caches it; resolved, it must still grant nothing.
  it('a role whose expansion is empty is cached, and confers nothing', () => {
    const empty = { id: 'role-empty', permissions: ['nope:*'], hubId: HUB }
    const roles = [...catalog, empty]
    expect(expandPermissions(empty.permissions, 1)).toEqual([])
    const state = hubState()
    state.bundles.push({ bundle: empty.id, permissions: [], permsHash: '3'.repeat(64) })
    state.members.push({ user: 'd'.repeat(64), bundles: [empty.id], permissions: [] })
    const derived = chainDerivedHubRoles(state, roles, HUB).get('d'.repeat(64))
    expect(derived?.roleIds).toEqual([empty.id])
    const member = { active: true, status: 'active', hubRoles: [{ hubId: HUB, roleIds: derived!.roleIds, catalogVersions: derived!.catalogVersions }] }
    const allWithEmpty = [...allRoles, { ...empty, name: 'Empty', slug: 'empty', isDefault: false, isSystem: false, description: '', createdAt: '', updatedAt: '' }]
    expect(resolveHubPermissions([], member.hubRoles, allWithEmpty, HUB)).toEqual([])
    expect(holdsInHub(member, HUB, ['nope:anything'], roles)).toBe(false)
  })
})
