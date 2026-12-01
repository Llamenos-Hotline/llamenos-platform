import { request, activeHubPath, hubPath } from './client'
import type {
  CreateHubRoleBody,
  PermissionsCatalogResponse,
  RoleDefinition,
  RoleListResponse,
  UpdateHubRoleBody,
  OkResponse,
} from '@protocol/schemas'

export type { RoleDefinition }

// --- Roles (PBAC) ---
//
// Two scopes (#2780). The deployment-wide roles — only the seeded ones, whose
// names are public constants (#2177) — are listed at `/settings/roles`. A hub's
// own roles live under that hub at `/hubs/:hubId/settings/roles`, their names
// sealed to the hub's `members` group (#2961); that listing also carries the
// deployment-wide roles, so it is the one a hub screen reads. No call here
// ever sends a role name in the clear.

/** The deployment-wide roles only. */
export async function listRoles() {
  return request<RoleListResponse>('/settings/roles')
}

/**
 * The roles a hub offers: the deployment-wide roles and its own. `hubId`
 * defaults to the active hub; there is no unscoped fallback.
 */
export async function listHubRoles(hubId?: string) {
  const path = hubId ? hubPath(hubId, '/settings/roles') : activeHubPath('/settings/roles')
  return request<RoleListResponse>(path)
}

/**
 * Create a role `hubId` owns. Seal its value to that same hub's `members`
 * first — see `sealHubRoleValue` — so the hub named here is the one that can
 * read it.
 */
export async function createHubRole(hubId: string, data: CreateHubRoleBody) {
  return request<RoleDefinition>(hubPath(hubId, '/settings/roles'), {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function updateHubRole(hubId: string, id: string, data: UpdateHubRoleBody) {
  return request<RoleDefinition>(hubPath(hubId, `/settings/roles/${id}`), {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function deleteHubRole(id: string) {
  return request<OkResponse>(activeHubPath(`/settings/roles/${id}`), { method: 'DELETE' })
}

export async function getPermissionsCatalog() {
  return request<PermissionsCatalogResponse>('/settings/permissions')
}
