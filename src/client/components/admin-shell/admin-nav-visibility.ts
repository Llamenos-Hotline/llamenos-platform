import type { AdminNavGroup, AdminNavItem } from './admin-nav-config.types'

export interface NavAuthContext {
  roles: string[]
  hasPermission: (p: string) => boolean
  /** Whether this host allows call and message simulation. Absent means no. */
  simulationAvailable?: boolean
}

export function canSeeItem(item: AdminNavItem, auth: NavAuthContext): boolean {
  if (item.requiresSimulationHost && !auth.simulationAvailable) return false
  if (item.requiredPermissions.length === 0) return true
  return item.requiredPermissions.every((p) => auth.hasPermission(p))
}

export function canSeeGroup(group: AdminNavGroup, auth: NavAuthContext): boolean {
  return group.items.some((item) => canSeeItem(item, auth))
}

export function getVisibleGroups(groups: AdminNavGroup[], auth: NavAuthContext): AdminNavGroup[] {
  return groups.filter((g) => canSeeGroup(g, auth))
}

export function getFirstAccessibleSlug(groups: AdminNavGroup[], auth: NavAuthContext): string | null {
  for (const group of groups) {
    if (!canSeeGroup(group, auth)) continue
    for (const item of group.items) {
      if (canSeeItem(item, auth)) return item.slug
    }
  }
  return null
}
