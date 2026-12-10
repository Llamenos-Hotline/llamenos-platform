/**
 * Permission matrix step definitions.
 *
 * Generic parameterized steps for testing role-based access control
 * across all API endpoints. Creates one user per default role and
 * verifies expected HTTP status codes for each endpoint.
 */
import { sealHubValueViaApi } from '../../v2-keyring-helpers'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { founderHead, inviteFieldsViaChain } from '../../hub-chain-helpers'
import { newHubGenesisMock } from '../../mocks/hub-chain-mock'
import type { HubFoundingResponse } from '@protocol/schemas/hub-chain'
import { expect } from '@playwright/test'
// Status assertions (Then) are in assertions.steps.ts
import { getSharedState, setLastResponse } from './shared-state'
import { getScenarioState } from './common.steps'
import { devSurfaceHeaders } from '../../dev-surface-secret'
import {
  hubOwnedPath,
  apiGet,
  apiPost,
  apiPatch,
  apiPut,
  apiDelete,
  createVolunteerViaApi,
  updateUserViaApi,
  createShiftViaApi,
  createBanViaApi,
  sealBanReasonForTest,
  generateTestKeypair,
  uniquePhone,
  uniqueName,
  ADMIN_SEED,
  encryptForTest,
  validNoteBody,
  uploadFileViaApi,
} from '../../api-helpers'
import { hpkeRecipientForSeed, wrapKeyForRecipient } from '../../crypto-helpers'
import { LABEL_FILE_KEY } from '@shared/crypto-labels'

const BASE_URL = process.env.TEST_HUB_URL || 'http://localhost:3000'

// ── Role-keyed user state ───────────────────────────────────────────

interface RoleUser {
  deviceKey: string
  pubkey: string
  name: string
}

interface PermMatrixState {
  roleUsers: Record<string, RoleUser>
  /** Reusable test resources created by Given steps */
  testVolunteerPubkey?: string
  deletableVolunteerPubkey?: string
  testShiftId?: string
  /** Shift rostering the volunteer plus one other user — see the schedule scenario. */
  sharedRosterShiftId?: string
  sharedRosterOtherPubkey?: string
  deletableShiftId?: string
  testBanHash?: string
  testInviteCode?: string
  testNoteId?: string
}

const PERMISSION_MATRIX_KEY = 'permission_matrix'

function getPermMatrixState(world: Record<string, unknown>): PermMatrixState {
  return getState<PermMatrixState>(world, PERMISSION_MATRIX_KEY)
}


Before({ tags: '@backend' }, async ({ world }) => {
  const pm = { roleUsers: {} }
  setState(world, PERMISSION_MATRIX_KEY, pm)
})

// ── Role slug mapping ───────────────────────────────────────────────

function roleIdFromName(roleName: string): string {
  const map: Record<string, string> = {
    'super-admin': 'role-super-admin',
    'hub-admin': 'role-hub-admin',
    'reviewer': 'role-reviewer',
    'volunteer': 'role-volunteer',
    'reporter': 'role-reporter',
  }
  return map[roleName] ?? `role-${roleName}`
}

// ── Background: create test users ───────────────────────────────────

Given('test users exist for all default roles', async ({ request, world }) => {
  const roles = ['super-admin', 'hub-admin', 'reviewer', 'volunteer', 'reporter']
  // Each role user is a MEMBER of the scenario's hub, which is what makes a role
  // count inside `/hubs/:hubId/*` (`hubContext` 403s before `requirePermission`
  // runs for a non-member). Adding a member writes the grant to `hubRoles` ONLY —
  // the account-wide `roles` column is authority over every hub (#2153) — so the
  // unscoped rows of this matrix, which assert what a GLOBAL role carries, give
  // the same role globally the way an instance operator would: an explicit
  // super-admin edit of the account.
  //
  // Except a role no hub chain may carry: one with instance-level permissions
  // (the super-admin's), which `GET /hubs/:hubId/bundles` does not offer
  // (`hubGrantableRoleIds`, #2963). Its authority reaches every hub through the
  // global role alone (`resolveHubPermissions`), so its holder is no hub member
  // — exactly as a real super-admin is not.
  const hubId = getScenarioState(world).hubId
  const grantable = await apiGet<HubFoundingResponse>(request, `/hubs/${hubId}/bundles`)
  expect(grantable.status, 'the hub names its grantable bundles').toBe(200)
  const inHub = new Set(grantable.data.bundles.map(b => b.bundle))
  for (const role of roles) {
    const roleId = roleIdFromName(role)
    const vol = await createVolunteerViaApi(request, {
      name: `PM ${role} ${Date.now()}`,
      roleIds: [roleId],
      ...(inHub.has(roleId) ? { hubId } : {}),
    })
    await updateUserViaApi(request, vol.pubkey, { roles: [roleIdFromName(role)] })
    getPermMatrixState(world).roleUsers[role] = { deviceKey: vol.deviceKey, pubkey: vol.pubkey, name: vol.name }
  }
})

// ── Resource creation Given steps ───────────────────────────────────

Given('a test volunteer exists', async ({ request, world }) => {
  if (!getPermMatrixState(world).testVolunteerPubkey) {
    const vol = await createVolunteerViaApi(request, { name: `PM Target ${Date.now()}` })
    getPermMatrixState(world).testVolunteerPubkey = vol.pubkey
  }
})

Given('a deletable test volunteer exists', async ({ request, world }) => {
  // Create a fresh volunteer each time (will be deleted by the test)
  const vol = await createVolunteerViaApi(request, { name: `PM Deletable ${Date.now()}` })
  getPermMatrixState(world).deletableVolunteerPubkey = vol.pubkey
})

Given('a test shift exists', async ({ request, world }) => {
  if (!getPermMatrixState(world).testShiftId) {
    const hubId = getScenarioState(world).hubId
    const shift = await createShiftViaApi(request, { name: `PM Shift ${Date.now()}`, hubId })
    getPermMatrixState(world).testShiftId = shift.id
  }
})

// A volunteer may see the schedule without seeing who else is on it: the
// roster the server returns to a `shifts:read-own` caller must contain the
// caller and nobody else. Rostering two people is the whole point — a shift
// with only the volunteer on it would make the assertion vacuous.
Given('a test shift rosters the volunteer alongside another user', async ({ request, world }) => {
  const pm = getPermMatrixState(world)
  const volunteer = pm.roleUsers['volunteer']
  const other = pm.roleUsers['reporter']
  if (!volunteer || !other) throw new Error('role users were not created')
  const hubId = getScenarioState(world).hubId
  const shift = await createShiftViaApi(request, {
    name: `PM Roster ${Date.now()}`,
    hubId,
    userPubkeys: [other.pubkey, volunteer.pubkey],
  })
  pm.sharedRosterShiftId = shift.id
  pm.sharedRosterOtherPubkey = other.pubkey
})

When('the {string} user lists the hub schedule', async ({ request, world }, role: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)
  const hubId = getScenarioState(world).hubId
  getSharedState(world).lastResponse = await apiGet(request, `/hubs/${hubId}/shifts`, user.deviceKey)
})

Then('the schedule shows that shift with only the volunteer on its roster', async ({ world }) => {
  const pm = getPermMatrixState(world)
  const volunteer = pm.roleUsers['volunteer']
  if (!volunteer) throw new Error('role users were not created')
  const body = getSharedState(world).lastResponse?.data as
    { shifts?: Array<{ id: string; userPubkeys: string[] }> } | undefined
  const shifts = body?.shifts ?? []
  const row = shifts.find(s => s.id === pm.sharedRosterShiftId)
  if (!row) {
    throw new Error(`the volunteer could not see shift ${pm.sharedRosterShiftId} in ${JSON.stringify(shifts.map(s => s.id))}`)
  }
  if (row.userPubkeys.length !== 1 || row.userPubkeys[0] !== volunteer.pubkey) {
    throw new Error(`roster leaked: expected only the caller, got ${JSON.stringify(row.userPubkeys)}`)
  }
})

Given('a deletable test shift exists', async ({ request, world }) => {
  const hubId = getScenarioState(world).hubId
  const shift = await createShiftViaApi(request, { name: `PM Del Shift ${Date.now()}`, hubId })
  getPermMatrixState(world).deletableShiftId = shift.id
})

Given('a test ban exists', async ({ request, world }) => {
  // Create a fresh ban each time (will be deleted by the test)
  const hubId = getScenarioState(world).hubId
  const ban = await createBanViaApi(request, { phone: uniquePhone(), reason: 'PM test', hubId })
  getPermMatrixState(world).testBanHash = ban.phoneHash
})

Given('a test invite exists', async ({ request, world, workerHub }) => {
  // Create a fresh invite each time (will be revoked by the test)
  const { data } = await apiPost<{ code: string }>(request, '/invites', {
    hubId: workerHub,
    name: `PM Invite ${Date.now()}`,
    phone: uniquePhone(),
    roleIds: ['role-volunteer'],
    // The inviting admin's verified chain head (#3133).
    ...(await inviteFieldsViaChain(request, workerHub, ADMIN_SEED, ['role-volunteer'])),
  })
  const d = data as Record<string, unknown> | null
  getPermMatrixState(world).testInviteCode = d?.code as string
    ?? (d?.invite as Record<string, unknown>)?.code as string
})

Given('a test note exists', async ({ request, world, workerHub }) => {
  if (!getPermMatrixState(world).testNoteId) {
    // Create a note as admin (super-admin has notes:* via wildcard)
    const { data, status } = await apiPost<{ note?: { id?: string } }>(request, `/hubs/${workerHub}/notes`, await validNoteBody(request, ADMIN_SEED, { hubId: workerHub }))
    if (status === 200 || status === 201) {
      getPermMatrixState(world).testNoteId = data.note?.id
    }
  }
})

// ── Generic request steps ───────────────────────────────────────────

When('the {string} user sends {string} to {string}', async ({ request, world }, role: string, method: string, path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // `:hubId` stands for the scenario's own hub, the way a client addresses it.
  const hubPath = path.replace(':hubId', getScenarioState(world).hubId ?? ':hubId')
  getSharedState(world).lastResponse = await sendRequest(request, method, hubPath, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid volunteer body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  const kp = generateTestKeypair()
  getSharedState(world).lastResponse = await apiPost(request, '/users', {
    pubkey: kp.pubkey,
    name: uniqueName('PM Vol'),
    phone: uniquePhone(),
    roleIds: ['role-volunteer'],
  }, user.deviceKey)
})

When('the {string} user sends {string} to the test volunteer endpoint with update body', async ({ request, world }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, `/users/${getPermMatrixState(world).testVolunteerPubkey}`, {
    name: uniqueName('PM Updated'),
  }, user.deviceKey)
})

When('the {string} user sends {string} to the deletable volunteer endpoint', async ({ request, world }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiDelete(request, `/users/${getPermMatrixState(world).deletableVolunteerPubkey}`, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid shift body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  const hubId = getScenarioState(world).hubId
  getSharedState(world).lastResponse = await apiPost(request, `/hubs/${hubId}/shifts`, {
    id: crypto.randomUUID(),
    encryptedName: uniqueName('PM Shift'),
    startTime: '09:00',
    endTime: '17:00',
    days: [1, 2, 3, 4, 5],
    userPubkeys: [],
  }, user.deviceKey)
})

When('the {string} user sends {string} to the test shift endpoint with shift update body', async ({ request, world }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  const hubId = getScenarioState(world).hubId
  getSharedState(world).lastResponse = await apiPatch(request, `/hubs/${hubId}/shifts/${getPermMatrixState(world).testShiftId}`, {
    encryptedName: uniqueName('PM Shift Updated'),
  }, user.deviceKey)
})

When('the {string} user sends {string} to the deletable shift endpoint', async ({ request, world }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  const hubId = getScenarioState(world).hubId
  getSharedState(world).lastResponse = await apiDelete(request, `/hubs/${hubId}/shifts/${getPermMatrixState(world).deletableShiftId}`, user.deviceKey)
})

When('the {string} user sends {string} to {string} with fallback body', async ({ request, world }, role: string, _method: string, path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // Fallback groups are per hub (#2460): the path names the scenario's hub.
  const hubId = getScenarioState(world).hubId
  if (!hubId) throw new Error('permission matrix: no scenario hub for the fallback group')
  getSharedState(world).lastResponse = await apiPut(request, path.replace(/^\/api/, '').replace(':hubId', hubId), {
    userPubkeys: [],
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid ban body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPost(request, `/hubs/${getScenarioState(world).hubId}/bans`, {
    phone: uniquePhone(),
    encryptedReason: await sealBanReasonForTest('PM test ban'),
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid bulk ban body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPost(request, `/hubs/${getScenarioState(world).hubId}/bans/bulk`, {
    phones: [uniquePhone()],
    encryptedReason: await sealBanReasonForTest('PM bulk test'),
  }, user.deviceKey)
})

When('the {string} user sends {string} to the test ban endpoint', async ({ request, world }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // The ban was made in the scenario's hub, so the unban addresses that hub. The
  // unscoped /bans path is the platform list: it used to answer 200 while lifting
  // nothing, so "has access" passed without any ban being removed. An unban that
  // lifts nothing is now a 404 (#2575).
  getSharedState(world).lastResponse = await apiDelete(
    request,
    hubOwnedPath(`/bans/${getPermMatrixState(world).testBanHash!}`, getScenarioState(world).hubId),
    user.deviceKey,
  )
})

When('the {string} user sends {string} to {string} with valid note body', async ({ request, world, workerHub }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPost(
    request,
    `/hubs/${workerHub}/notes`,
    await validNoteBody(request, user.deviceKey, { hubId: workerHub }),
    user.deviceKey,
  )
})

When('the {string} user sends {string} to the test note reply endpoint with reply body', async ({ request, world, workerHub }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  const { encryptedContent, envelopes } = await encryptForTest('pm-test-reply', [user.deviceKey, ADMIN_SEED])
  getSharedState(world).lastResponse = await apiPost(request, `/hubs/${workerHub}/notes/${getPermMatrixState(world).testNoteId}/replies`, {
    encryptedContent,
    readerEnvelopes: envelopes,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid invite body', async ({ request, world, workerHub }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPost(request, '/invites', {
    hubId: workerHub,
    name: uniqueName('PM Invite'),
    phone: uniquePhone(),
    roleIds: ['role-volunteer'],
    // The invite is signed by the user who makes it (#3133, #3142): the role is
    // one the hub's chain already defines for its members, so nothing is defined here.
    ...(await inviteFieldsViaChain(request, workerHub, user.deviceKey, ['role-volunteer'], { define: false })),
  }, user.deviceKey)
})

When('the {string} user sends {string} to the test invite endpoint', async ({ request, world }, role: string, _method: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiDelete(request, `/invites/${getPermMatrixState(world).testInviteCode}`, user.deviceKey)
})

When('the {string} user sends {string} to {string} with spam settings body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/spam', {
    voiceCaptchaEnabled: false,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with telephony body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/telephony-provider', {
    type: 'twilio',
    accountSid: 'AC' + '0'.repeat(32), // HIGH-W5: AC + 32 hex chars (obviously fake test value)
    authToken: 'test_token',
    phoneNumber: '+15551234567',
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with messaging body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/messaging', {
    smsEnabled: false,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with IVR body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/ivr-languages', {
    enabledLanguages: ['en'],
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with transcription body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/transcription', {
    globalEnabled: false,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with custom fields body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPut(request, '/settings/custom-fields', {
    fields: [],
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with call settings body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/call', {
    queueTimeoutSeconds: 120,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with webauthn body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/webauthn', {
    requireForAdmins: false,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with TTL body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPatch(request, '/settings/ttl', {
    captchaChallenge: 600000,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with report type body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  getSharedState(world).lastResponse = await apiPost(request, '/settings/report-types', {
    name: uniqueName('PM ReportType'),
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid role body', async ({ request, world }, role: string, _method: string, path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // A valid body (#2961): a client-minted id and the role's {name, description}
  // sealed to the hub's members group — never a plaintext name (#2780). Whether
  // it is admitted is then the sender's authority in that hub, and nothing else.
  const id = `role-${crypto.randomUUID()}`
  const hubId = getScenarioState(world).hubId
  const sealed = await sealHubValueViaApi(request, hubId, HUB_VALUE_TYPE.role, id, { name: 'Matrix role', description: '' })
  getSharedState(world).lastResponse = await apiPost(request, path.replace(/^\/api/, '').replaceAll(':hubId', hubId), {
    id,
    permissions: ['notes:read-own'],
    sealed,
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with share body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // A real file of the scenario hub (#2462: files live only under a hub), and a
  // real re-wrap of its key for the role user — the request a sharing admin's
  // client makes. Whether it is admitted is then the role's `files:share` in
  // that hub, and nothing else.
  const hubId = getScenarioState(world).hubId
  const file = await uploadFileViaApi(request, { hubId, owner: { kind: 'entity_field' } })
  const recipient = hpkeRecipientForSeed(user.deviceKey)
  const wrapped = await wrapKeyForRecipient(file.contentKey, recipient.pubkeyHex, recipient.skHex, LABEL_FILE_KEY)
  getSharedState(world).lastResponse = await apiPost(request, `/hubs/${hubId}/files/${file.fileId}/share`, {
    envelope: { pubkey: recipient.pubkeyHex, ...wrapped },
    encryptedMetadata: { pubkey: recipient.pubkeyHex, encryptedContent: 'aa'.repeat(28), ...wrapped },
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid hub body', async ({ request, world }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // A real founder's body: this user's own device signs the genesis (#2963), so
  // a refusal is the permission check's, never a malformed body's.
  const id = crypto.randomUUID()
  const genesis = newHubGenesisMock(id, user.deviceKey, await founderHead(request, user.deviceKey), ['role-hub-admin'])
  getSharedState(world).lastResponse = await apiPost(request, '/hubs', {
    id,
    genesis,
    name: uniqueName('PM Hub'),
    description: 'PM test hub',
  }, user.deviceKey)
})

When('the {string} user sends {string} to {string} with valid report body', async ({ request, world, workerHub }, role: string, _method: string, _path: string) => {
  const user = getPermMatrixState(world).roleUsers[role]
  if (!user) throw new Error(`No test user for role "${role}"`)

  // Sealed to the reporter AND the admin, as the real report form does (#2113).
  const { encryptedContent, envelopes } = await encryptForTest('pm-test-report', [user.deviceKey, ADMIN_SEED])
  getSharedState(world).lastResponse = await apiPost(request, `/hubs/${workerHub}/reports`, {
    title: uniqueName('PM Report'),
    category: 'general',
    encryptedContent,
    readerEnvelopes: envelopes,
  }, user.deviceKey)
})

// ── Unauthenticated request step ────────────────────────────────────

When('an unauthenticated request is sent to {string} {string}', async ({request, world}, method: string, path: string) => {
  const url = `${BASE_URL}${path}`
  // Deliberately NO Authorization header — that is the thing under test. The
  // harness header is unrelated to authentication: some of the paths in the
  // examples table (`/api/invites`) are on the `strict` tier at 5/min per IP,
  // and on a deployed target every scenario shares Caddy's address, so the
  // limiter answered 429 instead of the 401 these scenarios assert (#1625).
  const headers = { 'Content-Type': 'application/json', ...devSurfaceHeaders() }
  let res
  switch (method) {
    case 'GET':
      res = await request.get(url, { headers })
      break
    case 'POST':
      res = await request.post(url, { headers, data: {} })
      break
    case 'PATCH':
      res = await request.patch(url, { headers, data: {} })
      break
    case 'PUT':
      res = await request.put(url, { headers, data: {} })
      break
    case 'DELETE':
      res = await request.delete(url, { headers })
      break
    default:
      throw new Error(`Unknown method: ${method}`)
  }
  setLastResponse(world, { status: res.status(), data: null })
})

// Status assertions are in assertions.steps.ts (shared across all features)

// ── Helper: send generic request ────────────────────────────────────

async function sendRequest(
  request: import('@playwright/test').APIRequestContext,
  method: string,
  path: string,
  deviceKey: string,
): Promise<{ status: number; data: unknown }> {
  // Strip /api prefix if present — api helpers add it
  const apiPath = path.startsWith('/api') ? path.slice(4) : path
  switch (method) {
    case 'GET':
      return apiGet(request, apiPath, deviceKey)
    case 'POST':
      return apiPost(request, apiPath, {}, deviceKey)
    case 'PATCH':
      return apiPatch(request, apiPath, {}, deviceKey)
    case 'PUT':
      return apiPut(request, apiPath, {}, deviceKey)
    case 'DELETE':
      return apiDelete(request, apiPath, deviceKey)
    default:
      throw new Error(`Unknown method: ${method}`)
  }
}
