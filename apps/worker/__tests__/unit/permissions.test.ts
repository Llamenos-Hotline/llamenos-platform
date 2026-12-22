import { describe, it, expect } from 'vitest'
import {
  roleUsableIn,
  resolveHubRoleIds,
  permissionGranted,
  resolvePermissions,
  hasPermission,
  getPrimaryRole,
  getPermissionsByDomain,
  hasHubPermission,
  resolveHubPermissions,
  hasAnyHubAccess,
  getUserHubIds,
  isSuperAdmin,
  HUB_ADMIN_PERMISSIONS,
  canClaimChannel,
  getClaimableChannels,
  PERMISSION_CATALOG,
  DEFAULT_ROLES,
  CHANNEL_CLAIM_PERMISSIONS,
  type Role,
} from '@shared/permissions'
import { ADMINS_GROUP, THREAD_CHANNELS, respondersGroup, threadReadersFor } from '@protocol/schemas/sealed'

// Helper to create a full Role from a partial definition
function makeRole(partial: Omit<Role, 'createdAt' | 'updatedAt'>): Role {
  return { ...partial, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' }
}

const allRoles: Role[] = DEFAULT_ROLES.map(makeRole)

describe('permissionGranted', () => {
  it('returns true for exact match', () => {
    expect(permissionGranted(['calls:answer'], 'calls:answer')).toBe(true)
  })

  it('returns false when permission is not in the list', () => {
    expect(permissionGranted(['calls:answer'], 'notes:create')).toBe(false)
  })

  it('returns true for global wildcard', () => {
    expect(permissionGranted(['*'], 'calls:answer')).toBe(true)
    expect(permissionGranted(['*'], 'system:manage-roles')).toBe(true)
  })

  it('returns true for domain wildcard', () => {
    expect(permissionGranted(['calls:*'], 'calls:answer')).toBe(true)
    expect(permissionGranted(['calls:*'], 'calls:read-active')).toBe(true)
    expect(permissionGranted(['calls:*'], 'calls:read-active-full')).toBe(true)
  })

  it('returns false when domain wildcard does not match', () => {
    expect(permissionGranted(['calls:*'], 'notes:create')).toBe(false)
    expect(permissionGranted(['notes:*'], 'calls:answer')).toBe(false)
  })

  it('returns false for empty permissions array', () => {
    expect(permissionGranted([], 'calls:answer')).toBe(false)
  })

  it('handles multiple permissions in the list', () => {
    const perms = ['calls:answer', 'notes:create', 'shifts:read-own']
    expect(permissionGranted(perms, 'calls:answer')).toBe(true)
    expect(permissionGranted(perms, 'notes:create')).toBe(true)
    expect(permissionGranted(perms, 'shifts:read-own')).toBe(true)
    expect(permissionGranted(perms, 'audit:read')).toBe(false)
  })

  it('domain wildcard does not match other domains', () => {
    expect(permissionGranted(['conversations:*'], 'conversations:claim-sms')).toBe(true)
    expect(permissionGranted(['conversations:*'], 'calls:answer')).toBe(false)
  })
})

describe('resolvePermissions', () => {
  it('resolves permissions from a single role', () => {
    const perms = resolvePermissions(['role-volunteer'], allRoles)
    expect(perms).toContain('calls:answer')
    expect(perms).toContain('notes:create')
    expect(perms).toContain('notes:read-own')
  })

  it('returns empty array for unknown role ID', () => {
    const perms = resolvePermissions(['role-nonexistent'], allRoles)
    expect(perms).toEqual([])
  })

  it('returns wildcard for super-admin', () => {
    const perms = resolvePermissions(['role-super-admin'], allRoles)
    expect(perms).toContain('*')
  })

  it('merges permissions from multiple roles (union)', () => {
    const perms = resolvePermissions(['role-volunteer', 'role-reviewer'], allRoles)
    // Volunteer has calls:answer, reviewer has notes:read-assigned
    expect(perms).toContain('calls:answer')
    expect(perms).toContain('notes:read-assigned')
  })

  it('deduplicates permissions', () => {
    // Both volunteer and reviewer should have shifts:read-own
    const perms = resolvePermissions(['role-volunteer', 'role-reviewer'], allRoles)
    const count = perms.filter(p => p === 'shifts:read-own').length
    expect(count).toBe(1)
  })

  it('ignores unknown roles gracefully', () => {
    const perms = resolvePermissions(['role-volunteer', 'role-unknown'], allRoles)
    expect(perms).toContain('calls:answer')
    expect(perms.length).toBeGreaterThan(0)
  })
})

describe('hasPermission', () => {
  it('returns true when role has the permission', () => {
    expect(hasPermission(['role-volunteer'], allRoles, 'calls:answer')).toBe(true)
  })

  it('returns false when role lacks the permission', () => {
    expect(hasPermission(['role-volunteer'], allRoles, 'audit:read')).toBe(false)
  })

  it('super-admin has all permissions', () => {
    expect(hasPermission(['role-super-admin'], allRoles, 'audit:read')).toBe(true)
    expect(hasPermission(['role-super-admin'], allRoles, 'system:manage-roles')).toBe(true)
    expect(hasPermission(['role-super-admin'], allRoles, 'bans:create')).toBe(true)
  })

  it('hub-admin has domain wildcards', () => {
    expect(hasPermission(['role-hub-admin'], allRoles, 'users:create')).toBe(true)
    expect(hasPermission(['role-hub-admin'], allRoles, 'users:delete')).toBe(true)
    expect(hasPermission(['role-hub-admin'], allRoles, 'shifts:create')).toBe(true)
  })

  it('reporter has minimal permissions', () => {
    expect(hasPermission(['role-reporter'], allRoles, 'reports:create')).toBe(true)
    expect(hasPermission(['role-reporter'], allRoles, 'reports:read-own')).toBe(true)
    expect(hasPermission(['role-reporter'], allRoles, 'calls:answer')).toBe(false)
    expect(hasPermission(['role-reporter'], allRoles, 'audit:read')).toBe(false)
  })
})

describe('getPrimaryRole', () => {
  it('returns super-admin as highest priority', () => {
    const primary = getPrimaryRole(['role-volunteer', 'role-super-admin'], allRoles)
    expect(primary?.slug).toBe('super-admin')
  })

  it('returns hub-admin over volunteer', () => {
    const primary = getPrimaryRole(['role-volunteer', 'role-hub-admin'], allRoles)
    expect(primary?.slug).toBe('hub-admin')
  })

  it('returns reviewer over volunteer', () => {
    const primary = getPrimaryRole(['role-volunteer', 'role-reviewer'], allRoles)
    expect(primary?.slug).toBe('reviewer')
  })

  it('returns volunteer over reporter', () => {
    const primary = getPrimaryRole(['role-reporter', 'role-volunteer'], allRoles)
    expect(primary?.slug).toBe('volunteer')
  })

  it('returns undefined for empty roleIds', () => {
    const primary = getPrimaryRole([], allRoles)
    expect(primary).toBeUndefined()
  })

  it('returns undefined for unknown role IDs', () => {
    const primary = getPrimaryRole(['role-nonexistent'], allRoles)
    expect(primary).toBeUndefined()
  })

  it('handles custom roles with priority 99', () => {
    const customRole = makeRole({
      id: 'role-custom',
      name: 'Custom',
      slug: 'custom',
      permissions: ['calls:answer'],
      isDefault: false,
      isSystem: false,
      description: 'Custom role',
    })
    const rolesWithCustom = [...allRoles, customRole]
    const primary = getPrimaryRole(['role-custom', 'role-volunteer'], rolesWithCustom)
    expect(primary?.slug).toBe('volunteer')
  })
})

describe('getPermissionsByDomain', () => {
  it('groups permissions by domain', () => {
    const grouped = getPermissionsByDomain()
    expect(grouped).toHaveProperty('calls')
    expect(grouped).toHaveProperty('notes')
    expect(grouped).toHaveProperty('users')
    expect(grouped).toHaveProperty('shifts')
    expect(grouped).toHaveProperty('bans')
    expect(grouped).toHaveProperty('settings')
    expect(grouped).toHaveProperty('audit')
    expect(grouped).toHaveProperty('system')
  })

  it('each domain entry has key and label', () => {
    const grouped = getPermissionsByDomain()
    for (const domain of Object.values(grouped)) {
      for (const entry of domain) {
        expect(entry).toHaveProperty('key')
        expect(entry).toHaveProperty('label')
        expect(typeof entry.key).toBe('string')
        expect(typeof entry.label).toBe('string')
        expect(entry.key).toContain(':')
      }
    }
  })

  it('all PERMISSION_CATALOG entries are present', () => {
    const grouped = getPermissionsByDomain()
    const allKeys = Object.values(grouped).flatMap(entries => entries.map(e => e.key))
    for (const key of Object.keys(PERMISSION_CATALOG)) {
      expect(allKeys).toContain(key)
    }
  })
})

describe('hasHubPermission', () => {
  it('super-admin bypasses hub check', () => {
    expect(hasHubPermission(
      ['role-super-admin'],
      [],
      allRoles,
      'hub-123',
      'notes:read-all',
    )).toBe(true)
  })

  it('user with hub-specific role has hub permission', () => {
    expect(hasHubPermission(
      ['role-volunteer'],
      [{ hubId: 'hub-123', roleIds: ['role-hub-admin'] }],
      allRoles,
      'hub-123',
      'audit:read',
    )).toBe(true)
  })

  it('user without hub assignment lacks hub permission', () => {
    expect(hasHubPermission(
      ['role-volunteer'],
      [{ hubId: 'hub-456', roleIds: ['role-hub-admin'] }],
      allRoles,
      'hub-123',
      'audit:read',
    )).toBe(false)
  })

  // #1037: a non-super-admin global role must not reach into a hub the user
  // was never added to — hub membership is the isolation boundary.
  it('non-super-admin global roles grant nothing in a hub', () => {
    expect(hasHubPermission(
      ['role-hub-admin'],
      [],
      allRoles,
      'hub-123',
      'users:create',
    )).toBe(false)
  })

  it('removing the hub assignment removes the hub permission', () => {
    const before = [{ hubId: 'hub-123', roleIds: ['role-volunteer'] }]
    expect(hasHubPermission(['role-volunteer'], before, allRoles, 'hub-123', 'calls:answer')).toBe(true)
    expect(hasHubPermission(['role-volunteer'], [], allRoles, 'hub-123', 'calls:answer')).toBe(false)
  })
})

describe('resolveHubPermissions', () => {
  it('resolves only the roles assigned in that hub for a non-super-admin', () => {
    const perms = resolveHubPermissions(
      ['role-volunteer'],
      [{ hubId: 'hub-123', roleIds: ['role-reviewer'] }],
      allRoles,
      'hub-123',
    )
    // Reviewer permissions (hub assignment)
    expect(perms).toContain('notes:read-assigned')
    expect(perms).toEqual(resolvePermissions(['role-reviewer'], allRoles))
  })

  it('returns no permissions when the user has no assignment in the hub (#1037)', () => {
    const perms = resolveHubPermissions(
      ['role-volunteer'],
      [{ hubId: 'hub-other', roleIds: ['role-hub-admin'] }],
      allRoles,
      'hub-123',
    )
    expect(perms).toEqual([])
  })

  it('super-admin gets the wildcard in every hub without an assignment', () => {
    const perms = resolveHubPermissions(['role-super-admin'], [], allRoles, 'hub-123')
    expect(perms).toContain('*')
  })
})

describe('hasAnyHubAccess', () => {
  it('is true for a user holding a role in any one hub', () => {
    expect(hasAnyHubAccess(['role-volunteer'], [{ hubId: 'hub-123', roleIds: ['role-volunteer'] }], allRoles)).toBe(true)
  })

  it('is false once every hub assignment is gone — the removed-volunteer state', () => {
    expect(hasAnyHubAccess(['role-volunteer'], [], allRoles)).toBe(false)
  })

  it('is false for an assignment that grants nothing', () => {
    expect(hasAnyHubAccess(['role-volunteer'], [{ hubId: 'hub-123', roleIds: [] }], allRoles)).toBe(false)
  })

  it('a global role that is not super-admin is not hub membership (#1037)', () => {
    expect(hasAnyHubAccess(['role-hub-admin'], [], allRoles)).toBe(false)
  })

  it('a super-admin holds every hub without an assignment', () => {
    expect(hasAnyHubAccess(['role-super-admin'], [], allRoles)).toBe(true)
  })

  it('agrees with resolveHubPermissions, hub by hub — one rule, not two', () => {
    const hubRoles = [
      { hubId: 'hub-a', roleIds: [] },
      { hubId: 'hub-b', roleIds: ['role-reviewer'] },
    ]
    expect(resolveHubPermissions(['role-volunteer'], hubRoles, allRoles, 'hub-a')).toEqual([])
    expect(resolveHubPermissions(['role-volunteer'], hubRoles, allRoles, 'hub-b').length).toBeGreaterThan(0)
    expect(hasAnyHubAccess(['role-volunteer'], hubRoles, allRoles)).toBe(true)
  })
})

describe('isSuperAdmin', () => {
  it('is true only for a global role granting the wildcard', () => {
    expect(isSuperAdmin(['role-super-admin'], allRoles)).toBe(true)
    expect(isSuperAdmin(['role-hub-admin'], allRoles)).toBe(false)
    expect(isSuperAdmin(['role-volunteer'], allRoles)).toBe(false)
    expect(isSuperAdmin([], allRoles)).toBe(false)
  })
})

describe('getUserHubIds', () => {
  it('returns null for super-admin (all hubs)', () => {
    const ids = getUserHubIds(['role-super-admin'], [], allRoles)
    expect(ids).toBeNull()
  })

  it('returns hub IDs from hub role assignments', () => {
    const ids = getUserHubIds(
      ['role-volunteer'],
      [
        { hubId: 'hub-1', roleIds: ['role-volunteer'] },
        { hubId: 'hub-2', roleIds: ['role-reviewer'] },
      ],
      allRoles,
    )
    expect(ids).toEqual(['hub-1', 'hub-2'])
  })

  it('returns empty array when no hub assignments', () => {
    const ids = getUserHubIds(['role-volunteer'], [], allRoles)
    expect(ids).toEqual([])
  })
})

describe('channel claim permissions and responders groups', () => {
  // A responders group is derived from the channel's claim permission. A channel in one
  // list and not the other is sealed to a group no chain can carry, and refuses every message.
  it('a channel has a responders group exactly when it has a claim permission', () => {
    expect([...THREAD_CHANNELS].sort()).toEqual(Object.keys(CHANNEL_CLAIM_PERMISSIONS).sort())
    for (const channel of THREAD_CHANNELS) {
      expect(respondersGroup(channel).subject).toBe(`perm:${CHANNEL_CLAIM_PERMISSIONS[channel]}`)
      expect(threadReadersFor(channel, null)).toEqual([respondersGroup(channel), ADMINS_GROUP])
    }
  })

  it('a channel without one waits sealed to admins alone', () => {
    expect(threadReadersFor('telegram', null)).toEqual([ADMINS_GROUP])
    expect(threadReadersFor('telegram', 'ab'.repeat(32))).toEqual([{ kind: 'user', subject: 'ab'.repeat(32) }, ADMINS_GROUP])
  })
})

describe('canClaimChannel', () => {
  it('claim-any grants all channels', () => {
    expect(canClaimChannel(['conversations:claim-any'], 'sms')).toBe(true)
    expect(canClaimChannel(['conversations:claim-any'], 'whatsapp')).toBe(true)
    expect(canClaimChannel(['conversations:claim-any'], 'signal')).toBe(true)
    expect(canClaimChannel(['conversations:claim-any'], 'rcs')).toBe(true)
  })

  it('specific channel permission grants only that channel', () => {
    expect(canClaimChannel(['conversations:claim-sms'], 'sms')).toBe(true)
    expect(canClaimChannel(['conversations:claim-sms'], 'whatsapp')).toBe(false)
  })

  it('wildcard conversations:* grants all channels', () => {
    expect(canClaimChannel(['conversations:*'], 'sms')).toBe(true)
    expect(canClaimChannel(['conversations:*'], 'signal')).toBe(true)
  })

  it('global wildcard grants all channels', () => {
    expect(canClaimChannel(['*'], 'rcs')).toBe(true)
  })

  it('returns false for unknown channel type', () => {
    expect(canClaimChannel(['conversations:claim-sms'], 'telegram')).toBe(false)
  })

  // Telegram has no claim permission, so no responders group: a waiting thread is
  // sealed to admins alone (#2961), and whoever claimed it otherwise could not read it.
  it('on a channel with no claim permission, claim-any is enough only for an admin', () => {
    expect(canClaimChannel(['conversations:claim-any'], 'telegram')).toBe(false)
    expect(canClaimChannel(['conversations:*'], 'telegram')).toBe(false)
    expect(canClaimChannel(['conversations:claim-any', ...HUB_ADMIN_PERMISSIONS], 'telegram')).toBe(true)
    expect(canClaimChannel([...HUB_ADMIN_PERMISSIONS], 'telegram')).toBe(false)
    expect(canClaimChannel(['*'], 'telegram')).toBe(true)
  })

  it('returns false when no matching permissions', () => {
    expect(canClaimChannel(['calls:answer'], 'sms')).toBe(false)
  })
})

describe('getClaimableChannels', () => {
  it('returns all channels for claim-any', () => {
    const channels = getClaimableChannels(['conversations:claim-any'])
    expect(channels).toContain('sms')
    expect(channels).toContain('whatsapp')
    expect(channels).toContain('signal')
    expect(channels).toContain('rcs')
    expect(channels.length).toBe(Object.keys(CHANNEL_CLAIM_PERMISSIONS).length)
  })

  it('returns specific channels for specific permissions', () => {
    const channels = getClaimableChannels(['conversations:claim-sms', 'conversations:claim-whatsapp'])
    expect(channels).toContain('sms')
    expect(channels).toContain('whatsapp')
    expect(channels).not.toContain('signal')
    expect(channels).not.toContain('rcs')
  })

  it('returns empty array when no claim permissions', () => {
    const channels = getClaimableChannels(['calls:answer', 'notes:create'])
    expect(channels).toEqual([])
  })

  it('returns all channels for global wildcard', () => {
    const channels = getClaimableChannels(['*'])
    expect(channels.length).toBe(Object.keys(CHANNEL_CLAIM_PERMISSIONS).length)
  })
})

describe('DEFAULT_ROLES', () => {
  it('has 5 default roles', () => {
    expect(DEFAULT_ROLES.length).toBe(5)
  })

  it('super-admin is system role with wildcard', () => {
    const superAdmin = DEFAULT_ROLES.find(r => r.slug === 'super-admin')
    expect(superAdmin).toBeDefined()
    expect(superAdmin!.isSystem).toBe(true)
    expect(superAdmin!.permissions).toEqual(['*'])
  })

  it('all default roles have isDefault true', () => {
    for (const role of DEFAULT_ROLES) {
      expect(role.isDefault).toBe(true)
    }
  })

  it('only super-admin is a system role', () => {
    const systemRoles = DEFAULT_ROLES.filter(r => r.isSystem)
    expect(systemRoles.length).toBe(1)
    expect(systemRoles[0].slug).toBe('super-admin')
  })

  it('volunteer role has correct core permissions', () => {
    const vol = DEFAULT_ROLES.find(r => r.slug === 'volunteer')
    expect(vol!.permissions).toContain('calls:answer')
    expect(vol!.permissions).toContain('notes:create')
    expect(vol!.permissions).toContain('notes:read-own')
    expect(vol!.permissions).toContain('shifts:read-own')
    expect(vol!.permissions).toContain('bans:report')
  })
})

describe('PERMISSION_CATALOG', () => {
  it('has descriptions for all permissions', () => {
    for (const [key, desc] of Object.entries(PERMISSION_CATALOG)) {
      expect(key).toContain(':')
      expect(typeof desc).toBe('string')
      expect(desc.length).toBeGreaterThan(0)
    }
  })

  it('contains expected domains', () => {
    const domains = new Set(Object.keys(PERMISSION_CATALOG).map(k => k.split(':')[0]))
    expect(domains.has('calls')).toBe(true)
    expect(domains.has('notes')).toBe(true)
    expect(domains.has('conversations')).toBe(true)
    expect(domains.has('users')).toBe(true)
    expect(domains.has('shifts')).toBe(true)
    expect(domains.has('bans')).toBe(true)
    expect(domains.has('settings')).toBe(true)
    expect(domains.has('audit')).toBe(true)
    expect(domains.has('system')).toBe(true)
    expect(domains.has('files')).toBe(true)
  })
})

// A role a hub owns (#2780) is usable only in that hub: its name is sealed under
// that hub's key, and as a global role it would follow its holder everywhere.
describe('hub-owned roles', () => {
  const now = new Date().toISOString()
  const owned: Role = {
    id: 'role-a-coordinator', name: null, hubId: 'hub-a', slug: 'role-a-coordinator',
    permissions: ['notes:read-all'], isDefault: false, isSystem: false, description: '',
    createdAt: now, updatedAt: now,
  }
  const shared: Role = { ...owned, id: 'role-shared', slug: 'role-shared', hubId: null, permissions: ['calls:answer'] }
  const catalog = [owned, shared]

  it('is usable in its own hub only, and never as a global role', () => {
    expect(roleUsableIn('role-a-coordinator', catalog, 'hub-a')).toBe(true)
    expect(roleUsableIn('role-a-coordinator', catalog, 'hub-b')).toBe(false)
    expect(roleUsableIn('role-a-coordinator', catalog, null)).toBe(false)
    expect(roleUsableIn('role-shared', catalog, 'hub-b')).toBe(true)
    expect(roleUsableIn('role-shared', catalog, null)).toBe(true)
  })

  it('confers nothing in another hub even if an assignment names it there', () => {
    const hubRoles = [{ hubId: 'hub-b', roleIds: ['role-a-coordinator', 'role-shared'] }]
    expect(resolveHubRoleIds([], hubRoles, catalog, 'hub-b')).toEqual(['role-shared'])
    expect(resolveHubPermissions([], hubRoles, catalog, 'hub-b')).toEqual(['calls:answer'])
    expect(resolveHubRoleIds([], [{ hubId: 'hub-a', roleIds: ['role-a-coordinator'] }], catalog, 'hub-a'))
      .toEqual(['role-a-coordinator'])
  })
})
