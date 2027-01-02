/**
 * Reading and writing a role's name — the one place the client does either.
 *
 * A role vocabulary ("Jail support coordinator", "Legal observer") describes
 * what an organisation does and who does it, so it is never sent to the server
 * in the clear (#2780). There are two kinds of role (#2177), and each keeps its
 * name somewhere different:
 *
 * - **Seeded roles**: public constants shipped in `packages/shared/permissions.ts`
 *   and read from there, by id. They are the only deployment-wide roles.
 * - **Hub-owned roles** (`hubId` set): `{ name, description }` is one `hub`-tier
 *   document (type `hub-role`) sealed to the hub's `members` group (#2961), so
 *   exactly the hub's members can read them.
 *
 * A plaintext name in a listing is never shown (#4311): the name labels a role
 * this device signs, so it must say which one that is. A role this device cannot
 * open shows its id — never a guess, and never an empty string that would read as
 * "unnamed".
 */
import { getActiveHub, listHubRoles, listRoles, type RoleDefinition } from '@/lib/api'
import { HUB_VALUE_TYPE, type HubTier } from '@protocol/schemas/sealed'
import { DEFAULT_ROLES } from '@shared/permissions'
import { openHubValueOrNull, sealHubValue } from '@/lib/group-keys'

/** A role with its name and description resolved for this device. */
export interface ReadableRole extends RoleDefinition {
  displayName: string
  displayDescription: string
  /** False when this device holds no epoch that opens the role's name. */
  readable: boolean
}

/** A hub role's sealed value. */
interface HubRoleValue {
  name: string
  description: string
}

/**
 * Seal a hub role's `{ name, description }` to `hubId`'s `members` group — the
 * hub that will own the role. The role id is bound into the seal, so mint it
 * first (`role-<uuid>`). There is no plaintext fallback.
 */
export function sealHubRoleValue(hubId: string, roleId: string, name: string, description: string): Promise<HubTier> {
  const value: HubRoleValue = { name, description }
  return sealHubValue(hubId, HUB_VALUE_TYPE.role, roleId, value)
}

/** A fresh hub-role id: the seal binds it, so the client mints it. */
export function newHubRoleId(): string {
  return `role-${crypto.randomUUID()}`
}

async function openHubRole(hubId: string, role: RoleDefinition): Promise<HubRoleValue | null> {
  if (!role.sealed) return null
  return openHubValueOrNull<HubRoleValue>(hubId, HUB_VALUE_TYPE.role, role.id, role.sealed)
}

/** Resolve every role's name and description for display on this device. */
export async function readableRoles(roles: readonly RoleDefinition[]): Promise<ReadableRole[]> {
  return Promise.all(roles.map(async (role): Promise<ReadableRole> => {
    const shipped = DEFAULT_ROLES.find(r => r.id === role.id)
    if (shipped) {
      return { ...role, displayName: shipped.name ?? shipped.id, displayDescription: shipped.description, readable: true }
    }
    const opened = role.hubId ? await openHubRole(role.hubId, role) : null
    return opened
      ? { ...role, displayName: opened.name, displayDescription: opened.description, readable: true }
      : { ...role, displayName: role.id, displayDescription: '', readable: false }
  }))
}

/**
 * The roles a screen may offer, opened for display: `hubId`'s (or the active
 * hub's) roles — the deployment-wide ones and the hub's own — or, outside any
 * hub, the deployment-wide roles alone. Never another hub's roles.
 */
export async function loadReadableRoles(hubId?: string | null): Promise<ReadableRole[]> {
  const scope = hubId ?? getActiveHub()
  const { roles } = scope ? await listHubRoles(scope) : await listRoles()
  return readableRoles(roles)
}
