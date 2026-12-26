/**
 * Hub membership isolation step definitions (#1044, #1037).
 *
 * Every actor is created the way production creates them: Vera through a real
 * hub invite + signed redemption, Hugo through hub-scoped user creation, and
 * Gloria through the unscoped (global-role) path. Assertions go through the real
 * authenticated API as each actor.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, Before, After, getState, setState } from './fixtures'
import { setLastResponse } from './shared-state'
import {
  apiGet,
  apiPost,
  createHubViaApi,
  deleteHubViaApi,
  createUserViaApi,
  generateTestKeypair,
  redeemInviteViaApi,
  seedHexToPubkey,
  uniquePhone,
  ADMIN_SEED,
} from '../../api-helpers'
import { founderHead, inviteFieldsViaChain, readChainViaApi, setHubMemberBundlesViaChain, signAndAppendViaApi } from '../../hub-chain-helpers'
import { admitPendingMemberViaChain } from '../../v2-keyring-helpers'
import { signHubLinkMock } from '../../mocks/hub-chain-mock'
import { CATALOG_VERSION, type HubRoleAssignment } from '@shared/permissions'

interface Actor {
  pubkey: string
  seedHex: string
  phone: string
}

interface HubIsolationState {
  /** Feature label → hub id */
  hubs: Record<string, string>
  /** Hubs this file created and must delete */
  ownedHubs: string[]
  actors: Record<string, Actor>
  /** Invitee name → invite code */
  invites: Record<string, string>
  lastUsers?: Array<{ pubkey: string; phone?: string; hubRoles?: Array<{ hubId: string }> }>
  /** Who produced `lastUsers` — a member of the listed hub */
  lastLister?: string
  lastInvites?: Array<{ code: string; name: string }>
  /** A hub only the admin can manage roles in, and its chain length before the refused link (#3133) */
  soleAdminHub?: { id: string; links: number }
  /** A pubkey granted a role without ever registering, and the hub (#1700, #3133) */
  unregistered?: string
  unregisteredHub?: string
  /** Isolated rate-limit bucket for invite redemption */
  ip: string
}

const STATE_KEY = 'hub_membership_isolation'

function getS(world: Record<string, unknown>): HubIsolationState {
  return getState<HubIsolationState>(world, STATE_KEY)
}

function hub(world: Record<string, unknown>, label: string): string {
  const id = getS(world).hubs[label]
  expect(id, `hub "${label}" not set up`).toBeTruthy()
  return id
}

function actor(world: Record<string, unknown>, name: string): Actor {
  const a = getS(world).actors[name]
  expect(a, `actor "${name}" not set up`).toBeTruthy()
  return a
}

Before(async ({ world }) => {
  const ip = `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
  setState<HubIsolationState>(world, STATE_KEY, { hubs: {}, ownedHubs: [], actors: {}, invites: {}, ip })
})

After(async ({ request, world }) => {
  const s = getS(world)
  for (const hubId of s?.ownedHubs ?? []) {
    await deleteHubViaApi(request, hubId)
  }
})

/** Redeem an invite through the shared helper: a canonical signed redeem request. */
async function redeemInvite(
  request: import('@playwright/test').APIRequestContext,
  code: string,
  seedHex: string,
  ip: string,
): Promise<number> {
  const { status } = await redeemInviteViaApi(request, code, seedHex, ip)
  return status
}

async function createHubInvite(
  request: import('@playwright/test').APIRequestContext,
  hubId: string,
  name: string,
  phone: string,
): Promise<string> {
  // Every invite names its hub in the body (#1037); invites are created on the
  // unscoped /invites route, not per-hub.
  // ...carrying the inviting admin's verified chain head (#3133).
  const fields = await inviteFieldsViaChain(request, hubId, ADMIN_SEED, ['role-volunteer'])
  const res = await apiPost<{ invite: { code: string } }>(request, '/invites', {
    name, phone, roleIds: ['role-volunteer'], hubId, ...fields,
  }, ADMIN_SEED)
  expect(res.status, `creating an invite in hub ${hubId}`).toBe(201)
  return res.data.invite.code
}

const HUB_DATA_PATHS = ['/notes', '/calls/active', '/conversations', '/records']

// ── Given ───────────────────────────────────────────────────────────

Given('hub {string} and hub {string} exist', async ({ request, world, workerHub }, a: string, b: string) => {
  const s = getS(world)
  s.hubs[a] = workerHub
  const other = await createHubViaApi(request, `bdd-iso-${b}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  s.hubs[b] = other
  s.ownedHubs.push(other)
})

Given('{string} is a volunteer invited to and registered in hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const s = getS(world)
  const phone = uniquePhone()
  const code = await createHubInvite(request, hub(world, hubLabel), name, phone)
  const kp = generateTestKeypair()
  expect(await redeemInvite(request, code, kp.seedHex, s.ip), 'redeeming the invite').toBe(200)
  // A pending member until the admin's device signs them in (#3133), as the
  // admin-client job does.
  await admitPendingMemberViaChain(request, hub(world, hubLabel), ADMIN_SEED, kp.pubkey)
  s.actors[name] = { pubkey: kp.pubkey, seedHex: kp.seedHex, phone }
})

Given('{string} is an admin of hub {string} only', async ({ request, world }, name: string, hubLabel: string) => {
  const user = await createUserViaApi(request, { name, roleIds: ['role-hub-admin'], hubId: hub(world, hubLabel) })
  getS(world).actors[name] = { pubkey: user.pubkey, seedHex: user.seedHex, phone: user.phone }
})

Given('hub {string} has an outstanding invite for {string}', async ({ request, world }, hubLabel: string, name: string) => {
  getS(world).invites[name] = await createHubInvite(request, hub(world, hubLabel), name, uniquePhone())
})

Given('{string} holds the global hub-admin role and no hub membership', async ({ request, world }, name: string) => {
  const user = await createUserViaApi(request, { name, roleIds: ['role-hub-admin'] })
  getS(world).actors[name] = { pubkey: user.pubkey, seedHex: user.seedHex, phone: user.phone }
})

// ── When ────────────────────────────────────────────────────────────

When('{string} lists the members of hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const res = await apiGet<{ users: HubIsolationState['lastUsers'] }>(request, `/hubs/${hub(world, hubLabel)}/users`, actor(world, name).seedHex)
  setLastResponse(world, res)
  getS(world).lastUsers = res.data?.users
  getS(world).lastLister = name
})

When('{string} fetches {string} through hub {string}', async ({ request, world }, viewer: string, target: string, hubLabel: string) => {
  // Control: the same route returns a member of the hub — the viewer — so the
  // 404 asserted for the target is isolation, not a route that 404s everyone.
  const self = await apiGet(request, `/hubs/${hub(world, hubLabel)}/users/${actor(world, viewer).pubkey}`, actor(world, viewer).seedHex)
  expect(self.status, `${viewer} fetching themself through hub ${hubLabel}`).toBe(200)
  setLastResponse(world, await apiGet(
    request,
    `/hubs/${hub(world, hubLabel)}/users/${actor(world, target).pubkey}`,
    actor(world, viewer).seedHex,
  ))
})

When('the admin removes {string} from hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  // A signed role_revoke of every bundle they hold (#3133).
  await setHubMemberBundlesViaChain(request, hub(world, hubLabel), ADMIN_SEED, actor(world, name).pubkey, [])
})

When('the admin creates a volunteer invite without a hub', async ({ request, world }) => {
  // A well-formed body (anchor included, #3133) that names no hub: the refusal
  // must be for the missing hub, not for a missing field.
  const fields = await inviteFieldsViaChain(request, hub(world, 'A'), ADMIN_SEED, ['role-volunteer'])
  setLastResponse(world, await apiPost(request, '/invites', {
    name: 'Hubless Volunteer', phone: uniquePhone(), roleIds: ['role-volunteer'], ...fields,
  }, ADMIN_SEED))
})

// A freshly generated keypair that has never been enrolled (#1700). A role
// link may name a user who has not registered yet — the chain holds identities,
// not accounts — and the hub_roles cache holds nothing for them.
When('the admin grants a role in hub {string} to a never-registered pubkey', async ({ request, world }, hubLabel: string) => {
  const kp = generateTestKeypair()
  getS(world).unregistered = kp.pubkey
  getS(world).unregisteredHub = hub(world, hubLabel)
  setLastResponse(world, await signAndAppendViaApi(request, hub(world, hubLabel), ADMIN_SEED, { type: 'role_grant', user: kp.pubkey, bundle: 'role-hub-admin' }))
})

When('the admin revokes it again', async ({ request, world }) => {
  const s = getS(world)
  setLastResponse(world, await signAndAppendViaApi(request, s.unregisteredHub!, ADMIN_SEED, { type: 'role_revoke', user: s.unregistered!, bundle: 'role-hub-admin' }))
})

When('the only admin of a hub of their own revokes their role there', async ({ request, world }) => {
  const s = getS(world)
  const id = await createHubViaApi(request, `bdd-sole-admin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  s.ownedHubs.push(id)
  const view = await readChainViaApi(request, id, ADMIN_SEED)
  // Precondition, not an assumption: the founder is the hub's only member and
  // holds exactly one bundle, so revoking it strands the hub.
  expect([...view.held.keys()], 'the founder is the only member').toEqual([seedHexToPubkey(ADMIN_SEED)])
  const bundles = [...(view.held.get(seedHexToPubkey(ADMIN_SEED)) ?? [])]
  expect(bundles, 'the founder holds one bundle').toHaveLength(1)
  s.soleAdminHub = { id, links: view.links.length }
  setLastResponse(world, await signAndAppendViaApi(request, id, ADMIN_SEED, { type: 'role_revoke', user: seedHexToPubkey(ADMIN_SEED), bundle: bundles[0] }))
})

Then("that hub's chain is unchanged", async ({ request, world }) => {
  const hub = getS(world).soleAdminHub
  expect(hub, 'a hub from the revoking step').toBeDefined()
  const { links } = await readChainViaApi(request, hub!.id, ADMIN_SEED)
  expect(links).toHaveLength(hub!.links)
})

Then('no account exists for the never-registered pubkey', async ({ request, world }) => {
  const res = await apiGet(request, `/users/${getS(world).unregistered}`, ADMIN_SEED)
  expect(res.status).toBe(404)
})

// A pubkey the chain grants before any account exists for it (#1700, #3133).
Given('{string} holds a key pair and no account', async ({ request, world }, name: string) => {
  const kp = generateTestKeypair()
  expect((await apiGet(request, `/users/${kp.pubkey}`, ADMIN_SEED)).status, `${name} has no account`).toBe(404)
  getS(world).actors[name] = { pubkey: kp.pubkey, seedHex: kp.seedHex, phone: uniquePhone() }
})

Given('the admin grants {string} the hub-admin role in hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const res = await signAndAppendViaApi(request, hub(world, hubLabel), ADMIN_SEED, { type: 'role_grant', user: actor(world, name).pubkey, bundle: 'role-hub-admin' })
  expect(res.status, `granting ${name} the hub-admin role`).toBe(201)
  // Precondition: the grant is on the chain, and no account exists to cache it into.
  expect((await apiGet(request, `/users/${actor(world, name).pubkey}`, ADMIN_SEED)).status).toBe(404)
})

When('{string} redeems a hub-admin invite to hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const hubId = hub(world, hubLabel)
  const fields = await inviteFieldsViaChain(request, hubId, ADMIN_SEED, ['role-hub-admin'])
  const res = await apiPost<{ invite: { code: string } }>(request, '/invites', {
    name, phone: actor(world, name).phone, roleIds: ['role-hub-admin'], hubId, ...fields,
  }, ADMIN_SEED)
  expect(res.status, `creating ${name}'s invite`).toBe(201)
  expect(await redeemInvite(request, res.data.invite.code, actor(world, name).seedHex, getS(world).ip), `${name} redeeming`).toBe(200)
})

When('the admin creates an account for {string} in hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const a = actor(world, name)
  // The account only: the hub role is the grant the chain already holds.
  const res = await apiPost(request, `/hubs/${hub(world, hubLabel)}/users`, { name, phone: a.phone, roleIds: [], pubkey: a.pubkey }, ADMIN_SEED)
  expect(res.status, `creating ${name}'s account`).toBe(201)
})

Then('the member list of hub {string} shows {string} holding the hub-admin role', async ({ request, world }, hubLabel: string, name: string) => {
  const hubId = hub(world, hubLabel)
  const res = await apiGet<{ users: Array<{ pubkey: string; hubRoles?: HubRoleAssignment[] }> }>(request, `/hubs/${hubId}/users`, ADMIN_SEED)
  expect(res.status).toBe(200)
  const listed = res.data.users.find(u => u.pubkey === actor(world, name).pubkey)
  expect(listed, `${name} in hub ${hubLabel}'s member list`).toBeDefined()
  // The role is bounded to the catalogue version it was granted under (#3648).
  expect(listed!.hubRoles).toContainEqual({ hubId, roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': CATALOG_VERSION } })
})

// ── Then ────────────────────────────────────────────────────────────

Then('the user list does not include {string}', async ({ world }, name: string) => {
  const users = getS(world).lastUsers
  expect(users, 'a user list').toBeDefined()
  // Control: the list is the hub's members — it contains whoever listed it —
  // so "does not include" cannot pass on an empty list.
  expect(users!.map(u => u.pubkey), 'the lister, a member of the listed hub').toContain(actor(world, getS(world).lastLister!).pubkey)
  const target = actor(world, name)
  expect(users!.map(u => u.pubkey)).not.toContain(target.pubkey)
  // Nor their phone number, anywhere in the response
  expect(JSON.stringify(users)).not.toContain(target.phone)
})

Then('no listed user carries a role assignment for hub {string}', async ({ world }, hubLabel: string) => {
  const foreignHub = hub(world, hubLabel)
  for (const user of getS(world).lastUsers ?? []) {
    expect((user.hubRoles ?? []).map(hr => hr.hubId), `hubRoles of ${user.pubkey}`).not.toContain(foreignHub)
  }
})

Then('{string} holds a role assignment for hub {string} only', async ({ request, world }, name: string, hubLabel: string) => {
  // Read the account as the super-admin, through the unscoped (server-wide) route
  const res = await apiGet<{ roles: string[]; hubRoles: HubRoleAssignment[] }>(
    request, `/users/${actor(world, name).pubkey}`, ADMIN_SEED,
  )
  expect(res.status).toBe(200)
  // The membership grant is the point of redemption (#1037): the assignment
  // is exactly this hub's — no other hub's roles ride along — and its role is
  // bounded to the catalogue version it was granted under (#3648).
  expect(res.data.hubRoles).toEqual([{ hubId: hub(world, hubLabel), roleIds: ['role-volunteer'], catalogVersions: { 'role-volunteer': CATALOG_VERSION } }])
})

Then('{string} can list the notes of hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const res = await apiGet(request, `/hubs/${hub(world, hubLabel)}/notes`, actor(world, name).seedHex)
  expect(res.status, `${name} listing hub ${hubLabel} notes`).toBe(200)
})

Then('{string} is refused the notes, active calls, conversations and records of hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const hubId = hub(world, hubLabel)
  for (const path of HUB_DATA_PATHS) {
    const res = await apiGet(request, `/hubs/${hubId}${path}`, actor(world, name).seedHex)
    expect(res.status, `${name} GET /hubs/${hubLabel}${path}`).toBe(403)
  }
})

Then('{string} is refused the users of hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const res = await apiGet(request, `/hubs/${hub(world, hubLabel)}/users`, actor(world, name).seedHex)
  expect(res.status).toBe(403)
})

Then('{string} cannot add herself to hub {string}', async ({ request, world }, name: string, hubLabel: string) => {
  const self = actor(world, name)
  const hubId = hub(world, hubLabel)
  // She cannot even read the hub's chain to build on it...
  expect((await apiGet(request, `/hubs/${hubId}/chain`, self.seedHex)).status).toBe(403)
  // ...and a role_grant she signs on the head (read here as the admin) is refused at the door.
  const { links } = await readChainViaApi(request, hubId, ADMIN_SEED)
  const prev = links[links.length - 1]
  const link = signHubLinkMock({
    hub: hubId, seq: prev.seq + 1, prevHash: prev.entryHash, signerUser: self.pubkey,
    signerUserHead: await founderHead(request, self.seedHex),
    body: { type: 'role_grant', user: self.pubkey, bundle: 'role-hub-admin' },
  }, self.seedHex)
  expect((await apiPost(request, `/hubs/${hubId}/chain`, { link }, self.seedHex)).status).toBe(403)
  const account = await apiGet<{ hubRoles: unknown[] }>(request, `/users/${self.pubkey}`, ADMIN_SEED)
  expect(account.data.hubRoles).toEqual([])
})
