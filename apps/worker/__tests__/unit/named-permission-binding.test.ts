/**
 * What a hub role confers is what its signed bundle declares (#2821, #3648).
 *
 * Two functions read a role definition at a catalogue version: `expandPermissions`
 * makes the set an admin is offered to sign, and `boundToCatalog` makes the
 * authority the server resolves. A permission the role NAMES must be in both or
 * in neither. If only the second has it, the server confers something no
 * signature covers, and nobody was shown it.
 *
 * `shifts:manage` and `shifts:read-availability` are where the two parted: they
 * are version-2 ids that a version-1 bundle may also commit
 * (`v1CompatibilityPermissions`). A wildcard is a separate, decided case: a
 * version-1 `shifts:*` keeps both without its bundle listing them.
 */
import { describe, expect, it } from 'vitest'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import { CATALOG_VERSION, DEFAULT_ROLES, boundToCatalog, expandPermissions, grantShortfall, isInstanceLevel, permissionGranted, resolveHubPermissions, type Role } from '@shared/permissions'
import vocabulary from '../../../../packages/protocol/hub-chain-permissions.json'
import { hubGrantableRoleIds } from '../../lib/hub-admin'
import { chainDerivedHubRoles } from '../../services/hub-chain'

const HUB = 'hub-named'
const MEMBER = 'e'.repeat(64)
const COMPAT = ['shifts:manage', 'shifts:read-availability']
const NAMED = ['shifts:read', ...COMPAT]
const VERSIONS = Array.from({ length: CATALOG_VERSION }, (_, i) => i + 1)

const role = (id: string, permissions: string[], hubId: string | null = null): Role => ({
  id, name: null, slug: id, permissions, hubId, isDefault: false, isSystem: false, description: '', createdAt: '', updatedAt: '',
})
const isWildcard = (p: string) => p === '*' || p.endsWith(':*')

/** What a member holding `def` resolves to when its bundle, signed under `version`, declares `signed`. */
function resolved(def: Role, version: number, signed: readonly string[]): { roleIds: string[]; permissions: string[] } {
  const versioned = version === 1 ? {} : { catalogVersion: version }
  const state: HubChainState = {
    hub: HUB,
    head: { seq: 5, hash: '0'.repeat(64) },
    founder: 'f'.repeat(64),
    bootstrap: 0,
    ...versioned,
    bundles: [{ bundle: def.id, permissions: [...signed], permsHash: '1'.repeat(64), ...versioned }],
    members: [{ user: MEMBER, bundles: [def.id], permissions: [] }],
    userHeads: [],
    groups: [],
    connectors: [],
    rotations: [],
  }
  const derived = chainDerivedHubRoles(state, [def], HUB).get(MEMBER)
  const hubRoles = derived ? [{ hubId: HUB, roleIds: derived.roleIds, catalogVersions: derived.catalogVersions }] : []
  return { roleIds: derived?.roleIds ?? [], permissions: resolveHubPermissions([], hubRoles, [def], HUB) }
}

const ROLES: Role[] = [
  ...DEFAULT_ROLES.filter(r => !r.permissions.some(isInstanceLevel)).map(r => ({ ...r, createdAt: '', updatedAt: '' })),
  role('role-wildcard', ['shifts:*']),
  role('role-wildcard-and-named', ['shifts:*', 'shifts:manage']),
  role('role-custom-hub', NAMED, HUB),
  role('role-platform', NAMED),
  role('role-manage-only', ['shifts:manage']),
  role('role-availability-only', ['shifts:read-availability'], HUB),
]
const CASES = ROLES.flatMap(def => VERSIONS.map(version => ({ id: def.id, version, def })))

describe('the known answer: a version-1 role naming shifts:read and both compatibility ids', () => {
  it('is offered for signing with all three', () => {
    expect(expandPermissions(NAMED, 1)).toEqual(['shifts:manage', 'shifts:read', 'shifts:read-availability'])
  })

  it('resolves to all three when the bundle declares all three', () => {
    expect(resolved(role('r', NAMED), 1, expandPermissions(NAMED, 1)).permissions.sort()).toEqual([...NAMED].sort())
  })

  it.each(NAMED)('is dropped whole when the bundle omits %s', omitted => {
    const signed = NAMED.filter(p => p !== omitted)
    expect(resolved(role('r', NAMED), 1, signed)).toEqual({ roleIds: [], permissions: [] })
  })
})

describe('every role, at every catalogue version', () => {
  it.each(CASES)('$id at $version: every id it names is resolved only if it is offered for signing', ({ def, version }) => {
    const offered = expandPermissions(def.permissions, version)
    const named = def.permissions.filter(p => !isWildcard(p))
    expect(boundToCatalog(named, version).filter(p => !offered.includes(p))).toEqual([])
    expect(offered.filter(p => named.includes(p)).sort()).toEqual(boundToCatalog(named, version).sort())
  })

  it.each(CASES)('$id at $version: signing what is offered confers all of it', ({ def, version }) => {
    const offered = expandPermissions(def.permissions, version)
    const { roleIds, permissions } = resolved(def, version, offered)
    expect(roleIds).toEqual([def.id])
    expect(offered.filter(p => !permissionGranted(permissions, p))).toEqual([])
  })

  it.each(CASES)('$id at $version: a bundle that omits any offered id drops the role', ({ def, version }) => {
    const offered = expandPermissions(def.permissions, version)
    expect(offered.length).toBeGreaterThan(0)
    for (const omitted of offered) {
      expect(resolved(def, version, offered.filter(p => p !== omitted)), omitted).toEqual({ roleIds: [], permissions: [] })
    }
  })

  it.each(CASES)('$id at $version: an empty signed bundle confers nothing', ({ def, version }) => {
    expect(resolved(def, version, []).permissions).toEqual([])
  })
})

describe('wildcards keep their decided version-1 behaviour', () => {
  it('shifts:* at version 1 is offered without the compatibility ids, and still confers them', () => {
    const offered = expandPermissions(['shifts:*'], 1)
    expect(offered.filter(p => COMPAT.includes(p))).toEqual([])
    const { permissions } = resolved(role('r', ['shifts:*']), 1, offered)
    for (const p of COMPAT) expect(permissionGranted(permissions, p), p).toBe(true)
  })

  it('naming an id beside the wildcard makes it one the bundle must declare', () => {
    const def = role('r', ['shifts:*', 'shifts:manage'])
    const wildcardOnly = expandPermissions(['shifts:*'], 1)
    expect(expandPermissions(def.permissions, 1)).toEqual([...wildcardOnly, 'shifts:manage'].sort())
    expect(resolved(def, 1, wildcardOnly).permissions).toEqual([])
  })

  it('shifts:* at version 2 is offered with them, and dropped without them', () => {
    const offered = expandPermissions(['shifts:*'], 2)
    expect(offered).toEqual(expect.arrayContaining(COMPAT))
    expect(resolved(role('r', ['shifts:*']), 2, expandPermissions(['shifts:*'], 1)).permissions).toEqual([])
  })

  it('* is offered like any wildcard, and never reaches a hub through a bundle', () => {
    expect(expandPermissions(['*'], 1).filter(p => COMPAT.includes(p))).toEqual([])
    expect(expandPermissions(['*'], 2)).toEqual(expect.arrayContaining(COMPAT))
    for (const version of VERSIONS) {
      expect(resolved(role('r', ['*']), version, expandPermissions(['*'], version))).toEqual({ roleIds: [], permissions: [] })
    }
  })
})

describe('the other questions asked at a catalogue version', () => {
  it('an id no catalogue version lists is never resolved: no bundle offer could show it', () => {
    for (const version of VERSIONS) {
      expect(expandPermissions(['shifts:made-up'], version)).toEqual([])
      expect(resolved(role('r', ['shifts:made-up']), version, []).permissions).toEqual([])
    }
  })

  it('the grant ceiling asks for a compatibility id at version 1, because a bundle there can confer it', () => {
    // The waiver is for ids that confer nothing until the chain adopts them.
    for (const p of COMPAT) {
      expect(grantShortfall(['shifts:read'], [p], [p], 1), p).toEqual([p])
      expect(grantShortfall([p], [p], [p], 1), p).toEqual([])
    }
  })

  it('the compatibility list is exactly these two ids, and version 2 introduces both', () => {
    expect([...vocabulary.v1CompatibilityPermissions].sort()).toEqual(COMPAT)
    expect([...vocabulary.catalogVersions[1].permissions].sort()).toEqual(COMPAT)
  })

  it.each([1, 2])('growing the shipped hub admin role neither drops an admin signed at version %i nor hands them what it gained', version => {
    const admin = ROLES.find(r => r.id === 'role-hub-admin')!
    const recovery = admin.permissions.filter(p => p.startsWith('recovery:'))
    expect(recovery.length).toBeGreaterThan(0)
    // What was signed before the role named any `recovery:*`.
    const signed = expandPermissions(admin.permissions.filter(p => !recovery.includes(p)), version)
    const { roleIds, permissions } = resolved(admin, version, signed)
    expect(roleIds).toEqual(['role-hub-admin'])
    expect(recovery.filter(p => permissionGranted(permissions, p))).toEqual([])
  })

  it('another hub\'s role stays unusable whatever its bundle declares', () => {
    const foreign = role('role-foreign', NAMED, 'hub-other')
    const bundles = new Map([[foreign.id, { permissions: NAMED, catalogVersion: 1 }]])
    expect(hubGrantableRoleIds([foreign.id], [foreign], HUB, bundles)).toEqual([])
  })
})
