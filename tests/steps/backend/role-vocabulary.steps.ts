/**
 * Backend BDD steps: a hub's role vocabulary is sealed at rest (#2780, #2961).
 *
 * Every assertion that matters reads the `roles` row straight from PostgreSQL.
 * A role's `{ name, description }` is the `hub` tier of the document
 * `(hub, "hub-role", roleId)`, sealed by the admin's device through the real
 * crate keyring to the hub's `members` group (tests/v2-keyring-helpers.ts),
 * exactly as the desktop, iOS and Android clients seal it. The server holds no
 * epoch secret, so "the stored blob opens to the name with a member's keyring"
 * proves the row holds the sealed value, and "no plaintext column holds it"
 * proves nothing else does.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, getState, setState } from './fixtures'
import { setLastResponse } from './shared-state'
import {
  apiPatch,
  apiPost,
  createHubRoleViaApi,
  createHubViaApi,
  createUserViaApi,
  deleteHubViaApi,
  listHubRolesViaApi,
  listRolesViaApi,
  uniqueName,
  apiGet,
  ADMIN_SEED,
} from '../../api-helpers'
import { signAndAppendViaApi } from '../../hub-chain-helpers'
import { openHubValueViaApi, sealHubValueViaApi } from '../../v2-keyring-helpers'
import { TestDB } from '../../db-helpers'
import { HUB_VALUE_TYPE, MEMBERS_GROUP, type CurrentEpochsResponse } from '@protocol/schemas/sealed'

interface RoleVocabularyState {
  roleId?: string
  name?: string
  description?: string
  secondHubId?: string
}

const STATE_KEY = 'roleVocabulary'

function s(world: Record<string, unknown>): RoleVocabularyState {
  const existing = getState<RoleVocabularyState>(world, STATE_KEY)
  if (existing) return existing
  const fresh: RoleVocabularyState = {}
  setState(world, STATE_KEY, fresh)
  return fresh
}

async function createSealedHubRole(
  request: Parameters<typeof apiPost>[0],
  world: Record<string, unknown>,
  hubId: string,
  name: string,
  description: string | undefined,
  permissions: string[],
): Promise<{ status: number; data: { id?: string } }> {
  const st = s(world)
  const { status, role } = await createHubRoleViaApi(request, hubId, { permissions, name, description: description ?? '' })
  if (status === 201) {
    st.roleId = role.id
    st.name = name
    st.description = description ?? ''
  }
  return { status, data: role }
}

When(
  'the admin creates a hub role named {string} described as {string}, sealed to the hub\'s members',
  async ({ request, world, workerHub }, name: string, description: string) => {
    setLastResponse(world, await createSealedHubRole(request, world, workerHub, name, description, ['calls:answer', 'notes:create']))
  },
)

Given('the admin has created a sealed hub role', async ({ request, world, workerHub }) => {
  const res = await createSealedHubRole(request, world, workerHub, 'Rapid response driver', undefined, ['calls:answer'])
  expect(res.status, JSON.stringify(res.data)).toBe(201)
})

When('the admin creates a sealed hub role granting {string}', async ({ request, world, workerHub }, permission: string) => {
  setLastResponse(world, await createSealedHubRole(request, world, workerHub, 'Instance operator', undefined, [permission]))
})

Then('the stored role has no plaintext name, description or name-derived slug', async ({ world, workerHub }) => {
  const st = s(world)
  expect(st.roleId, 'a hub role must have been created').toBeTruthy()
  const row = await TestDB.getRow('roles', st.roleId!)
  expect(row, `roles row ${st.roleId}`).not.toBeNull()
  expect(row!.name).toBeNull()
  expect(row!.description).toBe('')
  expect(row!.slug).toBe(st.roleId)
  expect(row!.hub_id).toBe(workerHub)
  // No column of the row — whatever is added later — carries the vocabulary.
  const serialised = JSON.stringify(row).toLowerCase()
  for (const plaintext of [st.name!, st.description!]) {
    expect(serialised).not.toContain(plaintext.toLowerCase())
    expect(serialised).not.toContain(plaintext.toLowerCase().replace(/[^a-z0-9]+/g, '-'))
  }
})

Then('the stored role\'s sealed value opens to {string} only for the hub\'s members', async ({ request, world, workerHub }, name: string) => {
  const st = s(world)
  const row = await TestDB.getRow('roles', st.roleId!)
  const blob = row!.sealed_blob as string
  expect(blob, 'the role row carries its sealed value').toBeTruthy()
  const listed = (await listHubRolesViaApi(request, workerHub)).find(r => r.id === st.roleId) as { sealed?: { format: number; blob: string; headers: Array<{ rk: number; rid: string; epoch: number }> } } | undefined
  const sealed = listed?.sealed
  expect(sealed, 'the hub lists the role with its sealed value').toBeDefined()
  expect(sealed!.blob).toBe(blob)
  // Its only readers are the hub's `members` group, at that group's current epoch.
  const epochs = await apiGet<CurrentEpochsResponse>(request, `/hubs/${workerHub}/keys/epochs`)
  const members = epochs.data.groups.find(g => g.kind === MEMBERS_GROUP.kind && g.subject === MEMBERS_GROUP.subject)
  expect(members, 'the hub has a members group').toBeDefined()
  expect(sealed!.headers.map(h => [h.rk, h.rid, h.epoch])).toEqual([[1, members!.group, members!.epoch]])
  // A member's keyring opens the stored blob to the name and description.
  const stored = { format: sealed!.format, blob, headers: sealed!.headers as never }
  expect(await openHubValueViaApi(request, workerHub, HUB_VALUE_TYPE.role, st.roleId!, stored))
    .toEqual({ name, description: st.description })
  // The seal is bound to its document: the same blob read as a tag, or as
  // another role, does not open.
  await expect(openHubValueViaApi(request, workerHub, HUB_VALUE_TYPE.tag, st.roleId!, stored)).rejects.toThrow()
  await expect(openHubValueViaApi(request, workerHub, HUB_VALUE_TYPE.role, `role-${crypto.randomUUID()}`, stored)).rejects.toThrow()
})

When('the admin creates a hub role with the plaintext name {string}', async ({ request, world, workerHub }, name: string) => {
  // A well-formed sealed value with the plaintext `name` beside it. The body is
  // strict, so the clear name alone is what is refused — the control after it
  // posts the same body without the name and is accepted.
  const id = `role-${crypto.randomUUID()}`
  const sealed = await sealHubValueViaApi(request, workerHub, HUB_VALUE_TYPE.role, id, { name, description: '' })
  const body = { id, permissions: ['calls:answer'], sealed }
  setLastResponse(world, await apiPost(request, `/hubs/${workerHub}/settings/roles`, { ...body, name }))
  const control = await apiPost(request, `/hubs/${workerHub}/settings/roles`, body)
  expect(control.status, 'the same body without the clear name is accepted').toBe(201)
})

When('the admin creates a platform role with the plaintext name {string}', async ({ request, world }, name: string) => {
  setLastResponse(world, await apiPost(request, '/settings/roles', {
    name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    description: `${name} role`,
    permissions: ['calls:answer'],
  }))
})

Given('another hub the role does not belong to exists', async ({ request, world }) => {
  const id = await createHubViaApi(request, uniqueName('bdd-role-vocab-b'))
  s(world).secondHubId = id
})

Then('the role is not listed by the second hub or by the deployment', async ({ request, world, workerHub }) => {
  const st = s(world)
  try {
    const own = await listHubRolesViaApi(request, workerHub)
    expect(own.map(r => r.id), 'the owning hub lists its role').toContain(st.roleId)
    const other = await listHubRolesViaApi(request, st.secondHubId!)
    expect(other.map(r => r.id)).not.toContain(st.roleId)
    const deployment = await listRolesViaApi(request)
    expect(deployment.map(r => r.id)).not.toContain(st.roleId)
  } catch (err) {
    await deleteHubViaApi(request, st.secondHubId!)
    throw err
  }
})

When('the admin grants the role to a member of the second hub', async ({ request, world }) => {
  const st = s(world)
  const user = await createUserViaApi(request, { hubId: st.secondHubId! })
  // A grant is a signed role link (#3133). The second hub defines no bundle for
  // another hub's role, so the crate refuses it (chain_unknown_bundle, 400)...
  const res = await signAndAppendViaApi(request, st.secondHubId!, ADMIN_SEED, { type: 'role_grant', user: user.pubkey, bundle: st.roleId! })
  // ...and the server names no such bundle for the hub, so none can be defined.
  const bundles = await apiGet<{ bundles: Array<{ bundle: string }> }>(request, `/hubs/${st.secondHubId}/bundles`)
  expect(bundles.data.bundles.map(b => b.bundle)).not.toContain(st.roleId)
  setLastResponse(world, res)
})

When('the admin grants the role to a user as a global role', async ({ request, world }) => {
  const st = s(world)
  const user = await createUserViaApi(request, { hubId: st.secondHubId! })
  const res = await apiPatch(request, `/users/${user.pubkey}`, { roles: [st.roleId] })
  setLastResponse(world, res)
  await deleteHubViaApi(request, st.secondHubId!)
})

When('the admin asks the server to create roles from a template', async ({ request, world }) => {
  setLastResponse(world, await apiPost(request, '/settings/cms/roles/from-template', {
    roles: [{ name: 'Legal observer', slug: 'legal-observer', description: 'Observes', permissions: ['calls:answer'] }],
  }))
})
