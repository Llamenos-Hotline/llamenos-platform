/**
 * Invite lifecycle step definitions.
 * Tests invite creation, validation, redemption, revocation, and rate limiting.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { setLastResponse, getSharedState } from './shared-state'
import {
  apiGet,
  apiPost,
  apiDelete,
  createHubViaApi,
  createRoleViaApi,
  createScenarioHubAdminViaApi,
  createUserViaApi,
  generateTestKeypair,
  redeemInviteViaApi,
  seedHexToPubkey,
  simulatedClientIp,
  uniqueName,
  ADMIN_SEED,
} from '../../api-helpers'
import { founderHead, inviteAnchorViaChain, inviteFieldsViaChain, readChainViaApi, setHubMemberBundlesViaChain } from '../../hub-chain-helpers'
import { admitPendingMemberViaChain, ensureHubGroupsViaApi, rotateDepartedGroupsViaApi, loadHubKeyringViaApi, v2CallViaApi, type FirstMemberRotation } from '../../v2-keyring-helpers'
import { signHubInviteMock } from '../../mocks/hub-chain-mock'
import type { GroupGrantIndexResponse } from '@protocol/schemas/sealed'
import { harnessClientHeaders } from '../../dev-surface-secret'

// ── State ──────────────────────────────────────────────────────────���

interface InviteTestState {
  inviteCode?: string
  rateLimitResponses: number[]
  /** Body of the last page fetched from /onboarding. */
  pageHtml?: string
  /** Where the page's Open in app link redirected to. */
  deepLink?: string
  volunteerDeviceKey?: string
  /** Seed of the user who redeemed an invite earlier in the scenario. */
  redeemerSeedHex?: string
  /**
   * Unique per-scenario client address. Invite validation AND redemption are
   * rate limited per client; without this every scenario in every Playwright
   * worker shares one bucket and the suite 429s itself (#1480). Presented
   * through `harnessClientHeaders`, so it also survives the proxy on a
   * deployed target (#1625).
   */
  scenarioIp: string
  /** A hub of the scenario's own admin, with a custodian role whose group loses its only member. */
  ownHub?: { hubId: string; adminSeed: string; roleId: string; group: string; inviterPubkey: string }
  /** The first-member rotations the hub admin's sign-in made. */
  rotations?: FirstMemberRotation[]
}

/**
 * A hub permission that role-hub-admin does not confer, and no default role
 * does: a group of its holders (`perm:<permission>`) has no member until a
 * user holding it joins.
 */
const UNHELD_PERMISSION = 'recovery:hold-share'

const STATE_KEY = 'invite_test'

function getS(world: Record<string, unknown>): InviteTestState {
  return getState<InviteTestState>(world, STATE_KEY)
}

const BASE_URL = process.env.TEST_HUB_URL || 'http://localhost:3000'

Before(async ({ world }) => {
  // Assign a unique client address per scenario so validation and redemption
  // calls each use an isolated rate limit bucket instead of the shared one for
  // the real remote address (which fills up across scenarios and answers 429
  // to scenarios that are not about rate limiting). The limiter still enforces
  // its production threshold inside this scenario's bucket — nothing is exempt.
  setState<InviteTestState>(world, STATE_KEY, {
    rateLimitResponses: [],
    scenarioIp: simulatedClientIp(),
  })
})
// ── Helpers ─────────────────────────────────────────────────────────

// ── Given ───────────────────────────────────��───────────────────────

Given('an invite exists for {string} with phone {string}', async ({ request, world, workerHub }, name: string, phone: string) => {
  const s = getS(world)
  const res = await apiPost<{ invite: { code: string } }>(request, '/invites', {
    hubId: workerHub,
    name, phone, roleIds: ['role-volunteer'],
    // The inviting admin's verified chain head (#3133).
    ...(await inviteFieldsViaChain(request, workerHub, ADMIN_SEED, ['role-volunteer'])),
  }, ADMIN_SEED)
  expect(res.status).toBe(201)
  s.inviteCode = res.data.invite.code
})

Given('the invite has been redeemed by a user', async ({ request, world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  const kp = generateTestKeypair()
  const res = await redeemInviteViaApi(request, s.inviteCode!, kp.seedHex, s.scenarioIp)
  expect(res.status).toBe(200)
  s.redeemerSeedHex = kp.seedHex
})

Given('a registered volunteer user', async ({ request, world }) => {
  const vol = await createUserViaApi(request, { name: `Invite Vol ${Date.now()}` })
  getS(world).volunteerDeviceKey = vol.deviceKey
})

// ── When ────────────────────────────────────────────────────────────

When('the admin creates an invite for {string} with phone {string}', async ({ request, world, workerHub }, name: string, phone: string) => {
  const s = getS(world)
  const res = await apiPost<{ invite: { code: string } }>(request, '/invites', {
    hubId: workerHub,
    name, phone, roleIds: ['role-volunteer'],
    // The inviting admin's verified chain head (#3133).
    ...(await inviteFieldsViaChain(request, workerHub, ADMIN_SEED, ['role-volunteer'])),
  }, ADMIN_SEED)
  setLastResponse(world, res)
  if (res.status === 201 && (res.data as Record<string, unknown>)?.invite) {
    s.inviteCode = (res.data as { invite: { code: string } }).invite.code
  }
})

When('the invite code is validated', async ({ request, world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  const res = await request.get(`${BASE_URL}/api/invites/validate/${s.inviteCode}`, {
    headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(s.scenarioIp) },
  })
  const data = res.ok() ? await res.json().catch(() => null) : null
  setLastResponse(world, { status: res.status(), data })
})

When('a random UUID is validated as an invite', async ({ request, world }) => {
  const s = getS(world)
  const res = await request.get(`${BASE_URL}/api/invites/validate/${crypto.randomUUID()}`, {
    headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(s.scenarioIp) },
  })
  const data = res.ok() ? await res.json().catch(() => null) : null
  setLastResponse(world, { status: res.status(), data })
})

const INVITE_LINK = (code: string) => `${BASE_URL}/onboarding?code=${code}`

async function fetchInvitePage(
  request: Parameters<typeof apiGet>[0],
  s: InviteTestState,
  code: string,
  headers: Record<string, string> = {},
) {
  const res = await request.get(INVITE_LINK(code), { headers: { ...headers, ...harnessClientHeaders(s.scenarioIp) } })
  s.pageHtml = await res.text()
  return res
}

When('the invite link is opened in a browser', async ({ request, world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  const res = await fetchInvitePage(request, s, s.inviteCode!)
  setLastResponse(world, { status: res.status(), data: null })
})

When('the Open in app link on the page is followed', async ({ request, world }) => {
  const s = getS(world)
  const href = /href="(\/onboarding\/open\?code=[^"]+)"/.exec(s.pageHtml ?? '')?.[1]
  expect(href, 'the page has an Open in app link').toBeDefined()
  // A browser hands a custom-scheme redirect to the OS rather than following it.
  const res = await request.get(`${BASE_URL}${href}`, { maxRedirects: 0, headers: harnessClientHeaders(s.scenarioIp) })
  expect(res.status()).toBe(302)
  s.deepLink = res.headers()['location']
})

When('a new user redeems the invite from that deep link', async ({ request, world }) => {
  const s = getS(world)
  // What the app does with the link: read the code out of it, nothing else.
  const code = new URL(s.deepLink!).searchParams.get('code')
  expect(code).toBe(s.inviteCode)
  setLastResponse(world, await redeemInviteViaApi(request, code!, generateTestKeypair().seedHex, s.scenarioIp))
})

When('a client opens {int} invite links in a browser', async ({ request, world }, count: number) => {
  const s = getS(world)
  const shared = getSharedState(world)
  shared.floodResponses = []
  for (let i = 0; i < count; i++) {
    const res = await fetchInvitePage(request, s, crypto.randomUUID())
    s.rateLimitResponses.push(res.status())
    shared.floodResponses.push(res.status())
  }
  setLastResponse(world, { status: s.rateLimitResponses[s.rateLimitResponses.length - 1], data: null })
})

When('a new user redeems the invite', async ({ request, world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  const kp = generateTestKeypair()
  setLastResponse(world, await redeemInviteViaApi(request, s.inviteCode!, kp.seedHex, s.scenarioIp))
})

When('the same user redeems the invite', async ({ request, world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  expect(s.redeemerSeedHex).toBeDefined()
  // The same person, so deliberately the same client address.
  setLastResponse(world, await redeemInviteViaApi(request, s.inviteCode!, s.redeemerSeedHex!, s.scenarioIp))
})

When('the admin lists invites', async ({ request, world }) => {
  setLastResponse(world, await apiGet(request, '/invites', ADMIN_SEED))
})

When('the admin revokes the invite', async ({ request, world }) => {
  const s = getS(world)
  const crudState = getState<{ inviteCode?: string }>(world, 'crud')
  const inviteCode = s.inviteCode ?? crudState?.inviteCode
  expect(inviteCode).toBeDefined()
  setLastResponse(world, await apiDelete(request, `/invites/${inviteCode}`))
})

When('a client floods invite validation {int} times', async ({ request, world }, count: number) => {
  // One client address for the whole flood — this scenario's own, distinct from
  // every other worker's — so the 5/min invite-validate limiter fires on THIS
  // flood and not on whatever a parallel scenario was doing.
  const s = getS(world)
  const shared = getSharedState(world)
  shared.floodResponses = []
  for (let i = 0; i < count; i++) {
    const res = await request.get(`${BASE_URL}/api/invites/validate/${crypto.randomUUID()}`, {
      headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(s.scenarioIp) },
    })
    s.rateLimitResponses.push(res.status())
    shared.floodResponses.push(res.status())
  }
  setLastResponse(world, { status: s.rateLimitResponses[s.rateLimitResponses.length - 1], data: null })
})

When('the volunteer tries to create an invite', async ({ request, world, workerHub }) => {
  const s = getS(world)
  expect(s.volunteerDeviceKey).toBeDefined()
  setLastResponse(world, await apiPost(request, '/invites', {
    hubId: workerHub,
    name: 'Unauthorized Invite', phone: '+15559999999', roleIds: ['role-volunteer'],
    // A well-formed body — the inviting admin's verified chain head (#3133) —
    // so the refusal is the permission check's, never a malformed body's.
    ...(await inviteFieldsViaChain(request, workerHub, ADMIN_SEED, ['role-volunteer'])),
  }, s.volunteerDeviceKey!))
})

// ── Then ─────────────────��──────────────────────────────────────────

/**
 * The list the operator actually sees — GET /api/hubs/:hubId/users, which the
 * shift editor and the ring-group picker populate from. A redeemed volunteer
 * missing from it cannot be scheduled and can never be rung (#1037).
 */
Then('the redeemed user is pending in the hub, holding no role there', async ({ request, world, workerHub }) => {
  const s = getS(world)
  expect(s.redeemerSeedHex, 'no user redeemed an invite in this scenario').toBeDefined()
  const pubkey = seedHexToPubkey(s.redeemerSeedHex!)
  const pending = await apiGet<{ members: Array<{ pubkey: string; bundles: string[] }> }>(request, `/hubs/${workerHub}/pending-members`, ADMIN_SEED)
  expect(pending.status).toBe(200)
  expect(pending.data.members.find(m => m.pubkey === pubkey)?.bundles).toEqual(['role-volunteer'])
  const { data } = await apiGet<{ users: Array<{ pubkey: string }> }>(request, `/hubs/${workerHub}/users`, ADMIN_SEED)
  expect((data.users ?? []).map(u => u.pubkey), 'a pending member is no member yet').not.toContain(pubkey)
  // The redeemer sees the hub they wait in.
  const mine = await apiGet<{ pending: Array<{ hubId: string }> }>(request, '/hubs/pending', s.redeemerSeedHex!)
  expect(mine.data.pending.map(p => p.hubId)).toContain(workerHub)
})

Then("the redeemed user's pending record is signed by the admin for the volunteer bundle", async ({ request, world, workerHub }) => {
  const s = getS(world)
  const pubkey = seedHexToPubkey(s.redeemerSeedHex!)
  const pending = await apiGet<{ members: Array<{ pubkey: string; invites: Array<{ inviter: string; bundles: string[]; hub: string; inviterDevice: string }> }> }>(request, `/hubs/${workerHub}/pending-members`, ADMIN_SEED)
  expect(pending.status).toBe(200)
  const records = pending.data.members.find(m => m.pubkey === pubkey)?.invites ?? []
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({ hub: workerHub, inviter: seedHexToPubkey(ADMIN_SEED), bundles: ['role-volunteer'] })
})

/** An invite body whose fields are the admin's own, then `change`d. */
async function inviteBody<Changed extends Record<string, unknown>>(
  request: Parameters<typeof apiGet>[0],
  hubId: string,
  change: (fields: Awaited<ReturnType<typeof inviteFieldsViaChain>>) => Changed,
) {
  const fields = await inviteFieldsViaChain(request, hubId, ADMIN_SEED, ['role-volunteer'])
  return { hubId, name: 'Refused', phone: '+15551234599', roleIds: ['role-volunteer'], ...change(fields) }
}

When('the admin creates an invite carrying no inviter signature', async ({ request, world, workerHub }) => {
  const body = await inviteBody(request, workerHub, ({ anchor, code }) => ({ anchor, code }))
  setLastResponse(world, await apiPost(request, '/invites', body, ADMIN_SEED))
})

When('the admin creates an invite for the hub-admin role signed for the volunteer role', async ({ request, world, workerHub }) => {
  // The server resolves the roles itself; the inviter's signature covers the volunteer bundle only.
  const body = await inviteBody(request, workerHub, f => ({ ...f, roleIds: ['role-hub-admin'] }))
  setLastResponse(world, await apiPost(request, '/invites', body, ADMIN_SEED))
})

When('the admin creates an invite signed by another key', async ({ request, world, workerHub }) => {
  const other = generateTestKeypair()
  const body = await inviteBody(request, workerHub, ({ anchor, code }) => {
    // A record that names the admin as the inviter, signed by a device the admin's chain never authorised.
    return { anchor, code }
  })
  const head = await founderHead(request, ADMIN_SEED)
  const forged = signHubInviteMock({
    hub: workerHub, code: body.code, bundles: ['role-volunteer'],
    anchor: { seq: body.anchor.seq, hash: body.anchor.hash },
    inviter: seedHexToPubkey(ADMIN_SEED), inviterUserHead: head,
  }, other.seedHex)
  setLastResponse(world, await apiPost(request, '/invites', {
    ...body,
    inviterSignature: { inviterDevice: forged.inviterDevice, inviterUserHead: forged.inviterUserHead, sig: forged.sig },
  }, ADMIN_SEED))
})

Then('the refusal names the code {string}', async ({ world }, code: string) => {
  expect((getSharedState(world).lastResponse?.data as { code?: string } | undefined)?.code).toBe(code)
})

Given('a hub of its own admin, with a custodian role whose only holder invites a user to it', async ({ request, world }) => {
  const s = getS(world)
  // Not the shared admin: a super-admin's bundle confers every permission, so
  // no group of a hub it founds is ever memberless.
  const admin = await createScenarioHubAdminViaApi(request)
  const hubId = await createHubViaApi(request, uniqueName('first-member'), undefined, admin.seedHex)
  const custodian = await createRoleViaApi(request, { hubId, permissions: [UNHELD_PERMISSION], seedHex: admin.seedHex })
  const inviterRole = await createRoleViaApi(request, { hubId, permissions: [UNHELD_PERMISSION, 'invites:create'], seedHex: admin.seedHex })
  const inviter = await createUserViaApi(request, { hubId, roleIds: [inviterRole.id], hubAdminSeed: admin.seedHex })
  const subject = `perm:${UNHELD_PERMISSION}`
  await ensureHubGroupsViaApi(request, hubId, admin.seedHex, [{ kind: 'purpose', subject }])
  const epochs = await apiGet<{ groups: Array<{ kind: string; subject: string; group: string }> }>(request, `/hubs/${hubId}/keys/epochs`, admin.seedHex)
  expect(epochs.status).toBe(200)
  const group = epochs.data.groups.find(g => g.kind === 'purpose' && g.subject === subject)?.group
  if (!group) throw new Error(`hub ${hubId} has no ${subject} group`)
  s.ownHub = { hubId, adminSeed: admin.seedHex, roleId: custodian.id, group, inviterPubkey: inviter.pubkey }
  // The admin defines the custodian bundle on the chain; the inviter, who may
  // not sign policy links, then only anchors to it.
  await inviteAnchorViaChain(request, hubId, admin.seedHex, [custodian.id])
  const res = await apiPost<{ invite: { code: string } }>(request, '/invites', {
    hubId, name: 'First Member', phone: '+15551234593', roleIds: [custodian.id],
    ...(await inviteFieldsViaChain(request, hubId, inviter.seedHex, [custodian.id])),
  }, inviter.seedHex)
  expect(res.status, JSON.stringify(res.data)).toBe(201)
  s.inviteCode = res.data.invite.code
})

Given('the inviter leaves the hub, so the custodian group has no member', async ({ request, world }) => {
  const { hubId, adminSeed, inviterPubkey } = getS(world).ownHub!
  await setHubMemberBundlesViaChain(request, hubId, adminSeed, inviterPubkey, [])
  // The admin client's removal rotation: the group's next epoch has no member.
  await rotateDepartedGroupsViaApi(request, hubId, adminSeed)
})

When('the hub admin\'s device signs the pending member in', async ({ request, world }) => {
  const s = getS(world)
  const { hubId, adminSeed } = s.ownHub!
  s.rotations = await admitPendingMemberViaChain(request, hubId, adminSeed, seedHexToPubkey(s.redeemerSeedHex!))
})

Then('the sign-in rotated the custodian group for its first member', async ({ world }) => {
  const s = getS(world)
  // `appended`: nobody else is an admin of this hub, so no client's backstop
  // could have rotated it first.
  expect(s.rotations).toEqual([{ group: s.ownHub!.group, reason: 'first_member', outcome: 'appended' }])
})

Then('no reader group of the hub is due a rotation', async ({ request, world }) => {
  const { hubId, adminSeed } = getS(world).ownHub!
  await loadHubKeyringViaApi(request, hubId, adminSeed)
  // With the grant index, as the client and `admitPendingMemberViaChain` ask:
  // the keyring then also judges which current epochs the server leaves
  // unheld (#3729), so a rotation due for that reason is not missed here.
  const index = await apiGet<GroupGrantIndexResponse>(request, `/hubs/${hubId}/keys/grants/index`, adminSeed)
  expect(index.status).toBe(200)
  const { pending } = await v2CallViaApi(request, adminSeed, 'rotationPending', { hub: hubId, existing: index.data.existing })
  expect(pending.filter(p => p.kind !== 'user')).toEqual([])
})

When('the admin\'s device signs the pending member in', async ({ request, world, workerHub }) => {
  const s = getS(world)
  await admitPendingMemberViaChain(request, workerHub, ADMIN_SEED, seedHexToPubkey(s.redeemerSeedHex!))
})

/**
 * Every user a verifier of the hub's chain needs, read as the admin: each
 * signer and each recovery holder (the crate's `usersNamed` rule).
 */
async function namedByHubChain(request: Parameters<typeof apiGet>[0], hubId: string): Promise<string[]> {
  const { links } = await readChainViaApi(request, hubId, ADMIN_SEED)
  const named = new Set<string>()
  for (const l of links) {
    named.add(l.signerUser)
    const body = l.body as { type: string; holders?: unknown }
    if (body.type === 'recovery_group' && Array.isArray(body.holders)) for (const h of body.holders) named.add(String(h))
  }
  return [...named]
}

Then('the redeemed user can read the user chain of everyone the hub\'s chain names', async ({ request, world, workerHub }) => {
  const s = getS(world)
  expect(s.redeemerSeedHex, 'no user redeemed an invite in this scenario').toBeDefined()
  const named = await namedByHubChain(request, workerHub)
  expect(named.length, 'the hub chain names no signer').toBeGreaterThan(0)
  for (const user of named) {
    const res = await apiGet<{ links: unknown[] }>(request, `/users/${user}/sigchain`, s.redeemerSeedHex!)
    expect(res.status, `the user chain of ${user.slice(0, 12)}…, which the hub chain names`).toBe(200)
    expect(res.data.links.length, `${user.slice(0, 12)}… signed a hub link, so has a user chain`).toBeGreaterThan(0)
  }
})

Then('the redeemed user cannot read the user chain of a user no hub of theirs names', async ({ request, world }) => {
  const s = getS(world)
  expect(s.redeemerSeedHex, 'no user redeemed an invite in this scenario').toBeDefined()
  const stranger = await createUserViaApi(request, { name: 'Unnamed Stranger', roleIds: ['role-volunteer'] })
  const res = await apiGet(request, `/users/${stranger.pubkey}/sigchain`, s.redeemerSeedHex!)
  expect(res.status).toBe(403)
})

Then('the redeemed user is a member of the hub', async ({ request, world, workerHub }) => {
  const s = getS(world)
  expect(s.redeemerSeedHex, 'no user redeemed an invite in this scenario').toBeDefined()
  const pubkey = seedHexToPubkey(s.redeemerSeedHex!)
  const { status, data } = await apiGet<{ users: Array<{ pubkey: string }> }>(
    request, `/hubs/${workerHub}/users`, ADMIN_SEED,
  )
  expect(status).toBe(200)
  expect(
    (data.users ?? []).map(u => u.pubkey),
    'the redeemed volunteer is absent from the hub the invite named',
  ).toContain(pubkey)
})

Then('the invite has a valid UUID code', async ({ world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  expect(s.inviteCode).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
})

Then('the invite has an expiration date', async ({ world }) => {
  const resp = getSharedState(world).lastResponse
  expect(resp).toBeDefined()
  const data = resp!.data as { invite: { expiresAt: string } }
  expect(data.invite.expiresAt).toBeDefined()
  expect(new Date(data.invite.expiresAt).getTime()).toBeGreaterThan(Date.now())
})

/** Words that would name the service or its product; the per-scenario names are added where known. */
const PRODUCT_NAMES = [/llamenos/i, /llámenos/i, /hotline/i, /crisis/i]

Then('the page offers to open the app', async ({ world }) => {
  const html = getS(world).pageHtml ?? ''
  expect(html).toContain('/onboarding/open?code=')
  expect(html).toContain('<svg')
})

Then('the page says the link cannot be used', async ({ world }) => {
  const html = getS(world).pageHtml ?? ''
  expect(html).toContain('This link cannot be used')
  expect(html).not.toContain('/onboarding/open')
})

Then('the page names no organisation, hub, invitee or product', async ({ request, world, workerHub }) => {
  const html = getS(world).pageHtml ?? ''
  expect(html.length).toBeGreaterThan(0)
  const hub = await apiGet<{ hub?: { name: string }; name?: string }>(request, `/hubs/${workerHub}`, ADMIN_SEED)
  const hubName = hub.data.hub?.name ?? hub.data.name
  expect(hubName, 'the test hub has a name to look for').toBeTruthy()
  for (const needle of [hubName!, 'Browser Visitor', 'Used Visitor', 'Deep Link']) expect(html).not.toContain(needle)
  for (const pattern of PRODUCT_NAMES) expect(html).not.toMatch(pattern)
  // No link-preview metadata and no deep-link scheme in the document itself.
  expect(html).not.toMatch(/<meta[^>]+(property|name)="(og:|twitter:|description)/i)
  expect(html).not.toContain('hub-invite')
})

Then('a link that was never issued renders exactly the same page', async ({ request, world }) => {
  const s = getS(world)
  const issued = s.pageHtml
  const res = await fetchInvitePage(request, s, crypto.randomUUID())
  expect(res.status()).toBe(404)
  expect(s.pageHtml).toBe(issued)
})

Then('the browser is sent to the app deep link for the invite', async ({ world }) => {
  const s = getS(world)
  expect(s.deepLink).toBe(`llamenos://hub-invite?code=${s.inviteCode}`)
})

Then('the invite is valid', async ({ world }) => {
  const resp = getSharedState(world).lastResponse
  expect(resp).toBeDefined()
  expect((resp!.data as { valid: boolean }).valid).toBe(true)
})

Then('the invite is not valid with error {string}', async ({ world }, error: string) => {
  const resp = getSharedState(world).lastResponse
  expect(resp).toBeDefined()
  const data = resp!.data as { valid: boolean; error?: string }
  expect(data.valid).toBe(false)
  expect(data.error).toBe(error)
})

Then('the invite list is not empty', async ({ world }) => {
  const resp = getSharedState(world).lastResponse
  expect(resp).toBeDefined()
  expect((resp!.data as { invites: unknown[] }).invites.length).toBeGreaterThan(0)
})

Then('the invite code is no longer valid', async ({ request, world }) => {
  const s = getS(world)
  expect(s.inviteCode).toBeDefined()
  const res = await request.get(`${BASE_URL}/api/invites/validate/${s.inviteCode}`, {
    headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(s.scenarioIp) },
  })
  const data = await res.json().catch(() => null)
  expect(data?.valid).toBe(false)
})
