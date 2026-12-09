/**
 * Group key lifecycle step definitions (#2961, format 2).
 *
 * The hub key and its per-member envelopes are gone: hub vocabulary is sealed
 * to the hub's `members` group, whose epochs an admin's device makes and grants
 * per device. These steps play that admin device's jobs and each member's
 * device with the REAL crate keyring (tests/v2-keyring-helpers.ts), so a grant,
 * a rotation or an open here is the code the apps run.
 */
import { expect } from '@playwright/test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { setHubMemberBundlesViaChain, founderHead } from '../../hub-chain-helpers'
import { Given, When, Then, getState, setState } from './fixtures'
import { ADMIN_SEED, apiGet, apiPost, foundHubViaApi, createVolunteerViaApi, uniqueName, addHubMemberViaApi } from '../../api-helpers'
import {
  ensureHubGroupsViaApi,
  grantPendingEpochsViaApi,
  loadHubKeyringViaApi,
  registerLinkedDevice,
  sealHubValueViaApi,
  v2CallViaApi,
} from '../../v2-keyring-helpers'
import { buildSigchainLink, deviceAddPayload, getSigchainViaApi, randomTestDevice, testDevice } from '../../identity-helpers'
import { HUB_VALUE_SCHEMA_VERSION, type CurrentEpochsResponse, type GroupGrantIndexResponse, type GroupGrantsResponse, type HubTier } from '@protocol/schemas/sealed'
import type { HubErasedMembersResponse } from '@protocol/schemas/hub-chain'

// ── Local State ────────────────────────────────────────────────────

interface HubMember {
  seedHex: string
  pubkey: string
  /** A device this member linked later (`device_add` in their user chain). */
  secondDeviceSeedHex?: string
}

interface GroupKeyState {
  hubId?: string
  members: Map<string, HubMember>
  /** The members group's epoch before the latest rotation. */
  previousEpoch?: number
  sealed?: { docId: string; value: string; tier: HubTier }
  /** Every hub value sealed in the scenario, in order. */
  sealedAll: { docId: string; value: string; tier: HubTier }[]
  nonMemberSeedHex?: string
  /** The recipient key ids of the grants an offline member never fetched into a keyring. */
  unadopted?: string[]
  /** The member whose account the scenario erased. */
  erased?: string
  lastStatus?: number
}

const STATE_KEY = 'group_key_lifecycle'
const TAG_TYPE = 'tag'

function st(world: Record<string, unknown>): GroupKeyState {
  const existing = getState<GroupKeyState>(world, STATE_KEY)
  if (existing) return existing
  const fresh: GroupKeyState = { members: new Map(), sealedAll: [] }
  setState(world, STATE_KEY, fresh)
  return fresh
}

function hubIdOf(world: Record<string, unknown>): string {
  const hubId = st(world).hubId
  if (!hubId) throw new Error('no hub in this scenario')
  return hubId
}

function memberOf(world: Record<string, unknown>, name: string): HubMember {
  const member = st(world).members.get(name)
  if (!member) throw new Error(`no member named ${name}`)
  return member
}

async function createHub(request: import('@playwright/test').APIRequestContext, label: string): Promise<string> {
  const slug = uniqueName(label)
  const res = await foundHubViaApi<{ hub: { id: string } }>(request, { name: `Group Key Test ${slug}`, slug })
  expect([200, 201]).toContain(res.status)
  return res.data.hub.id
}

/** A volunteer with an initialised identity — a user chain naming their device's X-Wing key, which grants are sealed to. */
async function addMember(request: import('@playwright/test').APIRequestContext, world: Record<string, unknown>, hubId: string, name: string): Promise<void> {
  const vol = await createVolunteerViaApi(request, { name: `${name} ${Date.now()}` })
  await founderHead(request, vol.seedHex)
  await addHubMemberViaApi(request, hubId, vol.pubkey, ['role-volunteer'])
  st(world).members.set(name, { seedHex: vol.seedHex, pubkey: vol.pubkey })
}

/** The members group as the chain names it now. */
async function membersGroup(request: import('@playwright/test').APIRequestContext, hubId: string): Promise<{ group: string; epoch: number }> {
  const res = await apiGet<CurrentEpochsResponse>(request, `/hubs/${hubId}/keys/epochs`)
  expect(res.status).toBe(200)
  const group = res.data.groups.find(g => g.kind === 'purpose' && g.subject === 'members')
  if (!group) throw new Error(`hub ${hubId} has no members group`)
  return { group: group.group, epoch: group.epoch }
}

/** The epochs `seedHex`'s device holds in `hubId`, from the keyring as last loaded. */
async function heldEpochs(request: import('@playwright/test').APIRequestContext, hubId: string, seedHex: string) {
  return (await v2CallViaApi(request, seedHex, 'heldEpochs', { hub: hubId })).held
}

const tagDoc = (hubId: string, docId: string) => ({ hub: hubId, typeRef: TAG_TYPE, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION })

// ── Given ──────────────────────────────────────────────────────────

Given(
  'a hub with {int} members: {string}, {string}, and {string}',
  async ({ request, world }, _count: number, name1: string, name2: string, name3: string) => {
    const hubId = await createHub(request, 'bdd-group-keys')
    st(world).hubId = hubId
    for (const name of [name1, name2, name3]) await addMember(request, world, hubId, name)
  },
)

Given('a hub exists with a member {string}', async ({ request, world }, name: string) => {
  const hubId = await createHub(request, 'bdd-group-keys-auth')
  st(world).hubId = hubId
  await addMember(request, world, hubId, name)
})

Given('a volunteer {string} who is not a hub member', async ({ request, world }, name: string) => {
  const vol = await createVolunteerViaApi(request, { name: `${name} ${Date.now()}` })
  st(world).nonMemberSeedHex = vol.seedHex
})

Given("the admin's device has granted the hub's epochs", async ({ request, world }) => {
  const hubId = hubIdOf(world)
  await ensureHubGroupsViaApi(request, hubId)
  // Each member's device, online, adopts what it was granted — the keyring a
  // device keeps if its member later leaves.
  for (const member of st(world).members.values()) await loadHubKeyringViaApi(request, hubId, member.seedHex)
})

// ── Distribution ───────────────────────────────────────────────────

When("the admin's device creates the hub's groups and grants their epochs", async ({ request, world }) => {
  await ensureHubGroupsViaApi(request, hubIdOf(world))
})

Then('{string} should hold the members epoch', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const member = memberOf(world, name)
  await loadHubKeyringViaApi(request, hubId, member.seedHex)
  const { group, epoch } = await membersGroup(request, hubId)
  expect(await heldEpochs(request, hubId, member.seedHex)).toContainEqual({ group, epoch })
})

Then('each member should hold a grant of their own', async ({ request, world }) => {
  const hubId = hubIdOf(world)
  const owners = new Set<string>()
  for (const member of st(world).members.values()) {
    const res = await apiGet<GroupGrantsResponse>(request, `/hubs/${hubId}/keys/grants`, member.seedHex)
    expect(res.status).toBe(200)
    expect(res.data.grants.length).toBeGreaterThan(0)
    // The route answers each member with the grants addressed to them, and no one else's.
    for (const grant of res.data.grants) expect(grant.ownerUser).toBe(member.pubkey)
    owners.add(member.pubkey)
  }
  expect(owners.size).toBe(st(world).members.size)
})

// ── Revocation on removal ──────────────────────────────────────────

When('{string} joins the hub', async ({ request, world }, name: string) => {
  await addMember(request, world, hubIdOf(world), name)
})

Then('the members group should be due a rotation naming {string}', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  await loadHubKeyringViaApi(request, hubId)
  const { group } = await membersGroup(request, hubId)
  const { pending } = await v2CallViaApi(request, ADMIN_SEED, 'rotationPending', { hub: hubId })
  expect(pending.find(p => p.group === group)?.departed).toEqual([memberOf(world, name).pubkey])
})

/** Every grant the hub holds, by group, epoch and recipient key. */
async function grantIndex(request: import('@playwright/test').APIRequestContext, hubId: string) {
  const res = await apiGet<GroupGrantIndexResponse>(request, `/hubs/${hubId}/keys/grants/index`)
  expect(res.status).toBe(200)
  return res.data.existing
}

Given('the server holds a grant for {string} that no device of theirs has adopted', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const member = memberOf(world, name)
  // Reading the rows adopts nothing: this scenario never loads their keyring.
  const res = await apiGet<GroupGrantsResponse>(request, `/hubs/${hubId}/keys/grants`, member.seedHex)
  expect(res.status).toBe(200)
  expect(res.data.grants.length).toBeGreaterThan(0)
  st(world).unadopted = res.data.grants.map(g => g.rkeyId)
  expect((await grantIndex(request, hubId)).map(g => g.rkeyId)).toEqual(expect.arrayContaining(st(world).unadopted!))
})

Then("the server should hold no grant addressed to {string}'s devices", async ({ request, world }, _name: string) => {
  const rows = await grantIndex(request, hubIdOf(world))
  // The other members' grants are still there.
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.filter(g => st(world).unadopted!.includes(g.rkeyId))).toEqual([])
})

When('{string} leaves the hub', async ({ request, world }, name: string) => {
  // Leaving is a signed role_revoke of every bundle they hold (#3133).
  await setHubMemberBundlesViaChain(request, hubIdOf(world), ADMIN_SEED, memberOf(world, name).pubkey, [])
})

When('the admin erases {string}\'s account', async ({ request, world }, name: string) => {
  const res = await apiPost(request, `/hubs/${hubIdOf(world)}/erasure/${memberOf(world, name).pubkey}`, { justification: 'the member asked to be erased' })
  expect(res.status, `erasure: ${JSON.stringify(res.data)}`).toBe(200)
  st(world).erased = memberOf(world, name).pubkey
})

// The admin client's `revoke-erased-members` job: revoke every bundle of each
// member the server lists as erased and still on the chain.
When("the admin's device signs the erased members out of the hub", async ({ request, world }) => {
  const hubId = hubIdOf(world)
  const listed = await apiGet<HubErasedMembersResponse>(request, `/hubs/${hubId}/erased-members`)
  expect(listed.status).toBe(200)
  expect(listed.data.members).toEqual([st(world).erased])
  for (const pubkey of listed.data.members) await setHubMemberBundlesViaChain(request, hubId, ADMIN_SEED, pubkey, [])
  expect((await apiGet<HubErasedMembersResponse>(request, `/hubs/${hubId}/erased-members`)).data.members).toEqual([])
})

// Who is erased is the server's word (#2961 Model 3): the removal's audit entry
// says an erasure triggered it, with the audit log's own account-erasure marker,
// and an admin's own removal of a member who is not erased says nothing of it.
type HubAuditPage = { entries: Array<{ action: string; details?: Record<string, unknown> | null }> }

async function removalsOf(request: Parameters<typeof apiGet>[0], hubId: string, pubkey: string) {
  const res = await apiGet<HubAuditPage>(request, `/hubs/${hubId}/audit?limit=100`)
  expect(res.status).toBe(200)
  return res.data.entries.filter(e => e.action === 'userRemoved' && e.details?.target === pubkey)
}

Then('the audit log should mark {string}\'s removal as erasure-driven, naming the signing device', async ({ request, world }, name: string) => {
  const [removal, ...rest] = await removalsOf(request, hubIdOf(world), memberOf(world, name).pubkey)
  expect(rest).toEqual([])
  expect(removal?.details).toMatchObject({
    via: 'chain',
    trigger: '[erased]',
    signerDevice: bytesToHex(ed25519.getPublicKey(hexToBytes(ADMIN_SEED))),
  })
  expect(removal?.details?.signerUser).toMatch(/^[0-9a-f]{64}$/)
})

Then('the audit log should not mark {string}\'s removal as erasure-driven', async ({ request, world }, name: string) => {
  const removals = await removalsOf(request, hubIdOf(world), memberOf(world, name).pubkey)
  expect(removals.length).toBe(1)
  for (const removal of removals) {
    expect(removal.details).not.toHaveProperty('trigger')
    expect(removal.details).not.toHaveProperty('signerDevice')
  }
})

Then('the members group should be due a rotation', async ({ request, world }) => {
  const hubId = hubIdOf(world)
  await loadHubKeyringViaApi(request, hubId)
  const { group } = await membersGroup(request, hubId)
  const { pending } = await v2CallViaApi(request, ADMIN_SEED, 'rotationPending', { hub: hubId })
  expect(pending.map(p => p.group)).toContain(group)
})

When("the admin's device rotates the members group and grants the new epoch", async ({ request, world }) => {
  const hubId = hubIdOf(world)
  await loadHubKeyringViaApi(request, hubId)
  const { group, epoch } = await membersGroup(request, hubId)
  st(world).previousEpoch = epoch
  const { link, grants } = await v2CallViaApi(request, ADMIN_SEED, 'rotateGroup', {
    hub: hubId, signerUserHead: await founderHead(request, ADMIN_SEED), target: { group }, reason: 'removal',
  })
  // The rotation's grants go with its link, as the app appends one (#3247).
  const appended = await apiPost(request, `/hubs/${hubId}/chain`, { link, grants })
  expect(appended.status).toBe(201)
  await loadHubKeyringViaApi(request, hubId)
  await grantPendingEpochsViaApi(request, hubId)
  expect((await membersGroup(request, hubId)).epoch).toBe(epoch + 1)
})

Then('{string} should hold the new members epoch', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const member = memberOf(world, name)
  await loadHubKeyringViaApi(request, hubId, member.seedHex)
  const { group, epoch } = await membersGroup(request, hubId)
  expect(epoch).toBe(st(world).previousEpoch! + 1)
  expect(await heldEpochs(request, hubId, member.seedHex)).toContainEqual({ group, epoch })
})

Then('{string} should not hold the new members epoch', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const member = memberOf(world, name)
  // A departed member is no longer served the hub's grants at all…
  const res = await apiGet<GroupGrantsResponse>(request, `/hubs/${hubId}/keys/grants`, member.seedHex)
  expect(res.status).toBe(403)
  // …and the keyring their device kept from before holds only the old epoch.
  const { group, epoch } = await membersGroup(request, hubId)
  const held = await heldEpochs(request, hubId, member.seedHex)
  expect(held).toContainEqual({ group, epoch: st(world).previousEpoch! })
  expect(held).not.toContainEqual({ group, epoch })
})

async function sealTag(request: import('@playwright/test').APIRequestContext, world: Record<string, unknown>): Promise<void> {
  const hubId = hubIdOf(world)
  const docId = crypto.randomUUID()
  const value = `tag ${docId.slice(0, 8)}`
  const tier = await sealHubValueViaApi(request, hubId, TAG_TYPE, docId, { name: value })
  st(world).sealed = { docId, value, tier }
  st(world).sealedAll.push({ docId, value, tier })
}

When('the admin seals a hub value after the rotation', async ({ request, world }) => {
  await sealTag(request, world)
})

Given('the admin seals a hub value before any rotation', async ({ request, world }) => {
  await sealTag(request, world)
})

Then('{string} should be able to open the hub value', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const member = memberOf(world, name)
  const sealed = st(world).sealed!
  await loadHubKeyringViaApi(request, hubId, member.seedHex)
  const { plaintextHex } = await v2CallViaApi(request, member.seedHex, 'openTier', {
    format: 2, doc: tagDoc(hubId, sealed.docId), tier: 'hub', blob: sealed.tier.blob, headers: sealed.tier.headers,
  })
  expect(JSON.parse(Buffer.from(plaintextHex, 'hex').toString('utf8'))).toEqual({ name: sealed.value })
})

Then('{string} should not be able to open the hub value', async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const member = memberOf(world, name)
  const sealed = st(world).sealed!
  // The departed device's own keyring, as it kept it: every secret it was ever granted.
  await expect(v2CallViaApi(request, member.seedHex, 'openTier', {
    format: 2, doc: tagDoc(hubId, sealed.docId), tier: 'hub', blob: sealed.tier.blob, headers: sealed.tier.headers,
  })).rejects.toThrow()
})

// ── A remaining member's second device ─────────────────────────────

When('{string} links a second device', async ({ request, world }, name: string) => {
  const member = memberOf(world, name)
  // The member's first device signs the new device's device_add, carrying the
  // new device's X-Wing key and its possession signature (spec 2026-11-25 §6).
  const second = randomTestDevice(`second-${crypto.randomUUID()}`)
  const links = await getSigchainViaApi(request, member.pubkey, member.seedHex)
  const head = links.at(-1)
  if (!head) throw new Error(`${name} has no user chain`)
  const res = await apiPost(request, `/users/${member.pubkey}/sigchain`,
    buildSigchainLink(testDevice(member.seedHex), head, 'device_add', deviceAddPayload(second, member.pubkey)), member.seedHex)
  expect(res.status, `device_add: ${JSON.stringify(res.data)}`).toBe(201)
  registerLinkedDevice(second.signingSeedHex, member.pubkey)
  member.secondDeviceSeedHex = second.signingSeedHex
})

When("the admin's device grants the pending epochs", async ({ request, world }) => {
  const hubId = hubIdOf(world)
  // The job reads the user chains afresh, so it sees the device just linked.
  await loadHubKeyringViaApi(request, hubId)
  const grants = await grantPendingEpochsViaApi(request, hubId)
  expect(grants.length).toBeGreaterThan(0)
})

function secondDeviceOf(world: Record<string, unknown>, name: string): { member: HubMember; seedHex: string } {
  const member = memberOf(world, name)
  if (!member.secondDeviceSeedHex) throw new Error(`${name} has linked no second device`)
  return { member, seedHex: member.secondDeviceSeedHex }
}

Then("{string}'s second device should hold every members epoch", async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const { member, seedHex } = secondDeviceOf(world, name)
  await loadHubKeyringViaApi(request, hubId, seedHex, member.seedHex)
  const { group, epoch } = await membersGroup(request, hubId)
  expect(epoch).toBeGreaterThan(1)
  const held = await heldEpochs(request, hubId, seedHex)
  for (let e = 1; e <= epoch; e++) expect(held, `the second device holds members epoch ${e}`).toContainEqual({ group, epoch: e })
})

Then("{string}'s second device should open every hub value sealed in this scenario", async ({ request, world }, name: string) => {
  const hubId = hubIdOf(world)
  const { member, seedHex } = secondDeviceOf(world, name)
  await loadHubKeyringViaApi(request, hubId, seedHex, member.seedHex)
  const all = st(world).sealedAll
  expect(new Set(all.map(s => s.tier.headers[0]?.epoch)).size, 'values sealed at more than one epoch').toBeGreaterThan(1)
  for (const sealed of all) {
    const { plaintextHex } = await v2CallViaApi(request, seedHex, 'openTier', {
      format: 2, doc: tagDoc(hubId, sealed.docId), tier: 'hub', blob: sealed.tier.blob, headers: sealed.tier.headers,
    })
    expect(JSON.parse(Buffer.from(plaintextHex, 'hex').toString('utf8'))).toEqual({ name: sealed.value })
  }
})

// ── Auth guards ────────────────────────────────────────────────────

When("an unauthenticated client requests the hub's grants", async ({ request, world }) => {
  const res = await request.get(`/api/hubs/${hubIdOf(world)}/keys/grants`)
  st(world).lastStatus = res.status()
})

When("{string} requests the hub's grants", async ({ request, world }, _name: string) => {
  const seed = st(world).nonMemberSeedHex
  if (!seed) throw new Error('no non-member in this scenario')
  const res = await apiGet(request, `/hubs/${hubIdOf(world)}/keys/grants`, seed)
  st(world).lastStatus = res.status
})

Then('the grants response status should be {int}', async ({ world }, expected: number) => {
  expect(st(world).lastStatus).toBe(expected)
})
