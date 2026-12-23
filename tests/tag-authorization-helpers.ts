/**
 * The tag-creation refusal (security/tag-create-authorization.feature, #3247).
 *
 * Under reader groups (#2961) a tag is sealed to the hub's `members` group with
 * only the epoch's public key, so holding a key no longer refuses a tag: the
 * `tags:create` permission does, on the server. These are the API halves the
 * backend and desktop step files share — each pool registers its own steps
 * (playwright.config.ts runs them as separate projects with separate step
 * globs), so the logic lives here once.
 */
import { expect, type APIRequestContext } from '@playwright/test'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import { permissionGranted } from '@shared/permissions'
import { apiGet, apiPost, createRoleViaApi, createUserViaApi, listHubRolesViaApi } from './api-helpers'
import { sealHubValueViaApi } from './v2-keyring-helpers'

/** A hub member and the custom role they hold there. */
export interface TagMember {
  pubkey: string
  seedHex: string
  roleId: string
}

/** What the server answered to the member's tag create. */
export interface TagSubmission {
  slug: string
  status: number
  data: unknown
}

/** The tags a GET `/hubs/:hubId/tags` lists, as signed by `seedHex`. */
async function listTags(request: APIRequestContext, hubId: string, seedHex?: string) {
  return apiGet<{ tags: Array<{ id: string; name: string }> }>(request, `/hubs/${hubId}/tags`, seedHex)
}

/**
 * A member of `hubId` whose only role is a custom one carrying `tags:view` and
 * nothing else — a bundle without `tags:create`, chosen by what it grants. The
 * role as the server lists it is checked, so a catalog change that widened it
 * could not turn the refusal into a pass for the wrong reason.
 */
export async function memberWithoutTagCreate(request: APIRequestContext, hubId: string): Promise<TagMember> {
  const role = await createRoleViaApi(request, { hubId, permissions: ['tags:view'] })
  const listed = (await listHubRolesViaApi(request, hubId)).find(r => r.id === role.id)
  if (!listed) throw new Error(`the hub does not list the role it just created (${role.id})`)
  expect(permissionGranted(listed.permissions, 'tags:view'), `role grants tags:view: ${listed.permissions}`).toBe(true)
  expect(permissionGranted(listed.permissions, 'tags:create'), `role must not grant tags:create: ${listed.permissions}`).toBe(false)

  const user = await createUserViaApi(request, { hubId, roleIds: [role.id] })
  return { pubkey: user.pubkey, seedHex: user.seedHex, roleId: role.id }
}

/**
 * The member submits a tag the way a client does: its `{ label, category }`
 * sealed to the members group's current epoch (so the write guard has nothing
 * to refuse), POSTed signed by the member's own key.
 */
export async function submitTagAsMember(
  request: APIRequestContext,
  hubId: string,
  member: TagMember,
  label: string,
): Promise<TagSubmission> {
  const id = crypto.randomUUID()
  const slug = label.toLowerCase()
  const sealed = await sealHubValueViaApi(request, hubId, HUB_VALUE_TYPE.tag, id, { label, category: null })
  const { status, data } = await apiPost(request, `/hubs/${hubId}/tags`, { id, name: slug, color: '#ef4444', sealed }, member.seedHex)
  return { slug, status, data }
}

/** The refusal is the permission guard's, naming `tags:create` — not a membership or validation error. */
export function expectRefusedForTagCreate(submission: TagSubmission): void {
  expect(submission.status, `POST tag answered ${submission.status} ${JSON.stringify(submission.data)}`).toBe(403)
  expect((submission.data as { required?: unknown }).required, 'the refusal names the missing permission').toBe('tags:create')
}

/** Nothing was stored: the hub admin's own read of the hub's tags has no row with `slug`. */
export async function expectNoTagStored(request: APIRequestContext, hubId: string, slug: string): Promise<void> {
  const { status, data } = await listTags(request, hubId)
  expect(status, 'the hub admin lists the hub tags').toBe(200)
  expect(data.tags.map(t => t.name), `no tag named ${slug} may be stored`).not.toContain(slug)
}

/** The member is a real member who reads tags: the refusal was about creating, not about reaching the hub. */
export async function expectMemberListsTags(request: APIRequestContext, hubId: string, member: TagMember): Promise<void> {
  const { status } = await listTags(request, hubId, member.seedHex)
  expect(status, 'the member, who holds tags:view, lists the hub tags').toBe(200)
}
