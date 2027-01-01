/**
 * Backend step definitions for the simulated (mock) telephony provider.
 *
 * Drives /hubs/:hubId/simulated-telephony/* as the admin, then answers / hangs up as a volunteer
 * through the ordinary calls endpoints — the same calls a tester's client makes.
 * Requires a server where the /api/test-* surface is enabled, which is what makes the mock
 * provider selectable (apps/worker/lib/dev-surfaces.ts). Runs in the serial
 * backend-bdd-simulated-telephony project.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, After, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import { setLastResponse } from './shared-state'
import {
  addHubMemberViaApi,
  apiGet,
  apiPatch,
  apiPost,
  apiPut,
  clockInViaApi,
  createHubViaApi,
  createShiftViaApi,
  createVolunteerViaApi,
  deleteHubViaApiIfPresent,
  listAuditLogViaApi,
  setFallbackGroupViaApi,
  uniqueName,
} from '../../api-helpers'
import { ALWAYS_ON_SHIFT } from '@shared/shifts'

interface SimulatedCallResponse {
  ok?: boolean
  callId?: string
  volunteersNotified?: number
}

const SECOND_HUB_KEY = 'simulatedTelephonySecondHub'

function secondHubId(world: Record<string, unknown>): string {
  const id = getState<string | undefined>(world, SECOND_HUB_KEY)
  if (!id) throw new Error('second hub has not been created')
  return id
}

After({ tags: '@simulated-telephony' }, async ({ request, world }) => {
  const id = getState<string | undefined>(world, SECOND_HUB_KEY)
  if (id) await deleteHubViaApiIfPresent(request, id)
})

function simPath(hubId: string, suffix: string): string {
  return `/hubs/${hubId}/simulated-telephony${suffix}`
}

Given('the hub uses the mock telephony provider', async ({ request, world }) => {
  const { hubId } = getScenarioState(world)
  const res = await apiPut(request, simPath(hubId, '/mock'), { enabled: true })
  // Fail loudly when the mock is not selectable here — never pass vacuously.
  expect(res.status, `enabling the mock failed (is DEV_ROUTES_ENABLED set, with a DEV_RESET_SECRET?): ${JSON.stringify(res.data)}`).toBe(200)
})

Given(
  'a second hub with the same {int} volunteers on shift uses the mock telephony provider',
  async ({ request, world }, count: number) => {
    const { volunteers } = getScenarioState(world)
    expect(volunteers.length).toBe(count)
    const hubId = await createHubViaApi(request, `bdd-sim-b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    setState(world, SECOND_HUB_KEY, hubId)
    for (const vol of volunteers) await addHubMemberViaApi(request, hubId, vol.pubkey)
    await createShiftViaApi(request, {
      name: `BDD Shift B ${Date.now()}`,
      ...ALWAYS_ON_SHIFT,
      userPubkeys: volunteers.map(v => v.pubkey),
      hubId,
    })
    // Clock-in is per hub, and ringing requires it alongside the shift, so being
    // clocked into the first hub does not put them on shift in this one.
    for (const vol of volunteers) await clockInViaApi(request, hubId, vol.deviceKey)
    const res = await apiPut(request, simPath(hubId, '/mock'), { enabled: true })
    expect(res.status, `enabling the mock on the second hub failed: ${JSON.stringify(res.data)}`).toBe(200)
  },
)

async function setOnBreak(
  request: Parameters<typeof apiPatch>[0],
  deviceKey: string,
  onBreak: boolean,
) {
  const res = await apiPatch(request, '/auth/me/availability', { onBreak }, deviceKey)
  expect(res.status, `setting onBreak=${onBreak} failed: ${JSON.stringify(res.data)}`).toBe(200)
}

Given('every on-shift volunteer is on break', async ({ request, world }) => {
  const { volunteers } = getScenarioState(world)
  expect(volunteers.length).toBeGreaterThan(0)
  for (const vol of volunteers) await setOnBreak(request, vol.deviceKey, true)
})

When('every on-shift volunteer ends their break', async ({ request, world }) => {
  const { volunteers } = getScenarioState(world)
  expect(volunteers.length).toBeGreaterThan(0)
  for (const vol of volunteers) await setOnBreak(request, vol.deviceKey, false)
})

Given('a volunteer who is not on shift is in the hub fallback group', async ({ request, world }) => {
  const state = getScenarioState(world)
  const fallback = await createVolunteerViaApi(request, { name: `BDD Fallback ${Date.now()}` })
  // Only members who can answer in the hub are rung — a global role alone carries no hub authority (#1037)
  await addHubMemberViaApi(request, state.hubId, fallback.pubkey, ['role-volunteer'])
  await setFallbackGroupViaApi(request, [fallback.pubkey], state.hubId)
  state.volunteers.push(fallback)
})

const extraHubIds: string[] = []

After({ tags: '@simulated-telephony' }, async ({ request }) => {
  for (const hubId of extraHubIds.splice(0)) await deleteHubViaApiIfPresent(request, hubId)
})

When('the admin puts a hub member in the unscoped fallback group', async ({ request, world }) => {
  const state = getScenarioState(world)
  const vol = await createVolunteerViaApi(request, { name: `BDD Instance Fallback ${Date.now()}` })
  // A member of the called hub, so if the write landed anywhere a hub's call
  // reads, the only thing keeping them from ringing would be WHICH group is read.
  await addHubMemberViaApi(request, state.hubId, vol.pubkey, ['role-volunteer'])
  // No hub in the path: the unscoped mount, which used to edit the instance-wide group.
  setLastResponse(world, await apiPut(request, '/shifts/fallback', { userPubkeys: [vol.pubkey] }))
  state.volunteers.push(vol)
})

Given('a volunteer who belongs only to another hub is also in the hub fallback group', async ({ request, world }) => {
  const state = getScenarioState(world)
  const otherHubId = await createHubViaApi(request, uniqueName('BDD Other Hub'))
  extraHubIds.push(otherHubId)
  const outsider = await createVolunteerViaApi(request, { name: `BDD Other-Hub Vol ${Date.now()}` })
  await addHubMemberViaApi(request, otherHubId, outsider.pubkey)
  // Drop the instance-wide role so the only access this user has is the other hub's.
  const res = await apiPatch(request, `/users/${outsider.pubkey}`, { roles: [] })
  expect(res.status, `stripping the global role failed: ${JSON.stringify(res.data)}`).toBe(200)
  const inGroup = state.volunteers.map(v => v.pubkey)
  await setFallbackGroupViaApi(request, [...inGroup, outsider.pubkey], state.hubId)
})

Given('the fallback volunteer is on break', async ({ request, world }) => {
  const { volunteers } = getScenarioState(world)
  await setOnBreak(request, volunteers[volunteers.length - 1].deviceKey, true)
})

async function simulate(
  world: Record<string, unknown>,
  request: Parameters<typeof apiPost>[0],
  body: Record<string, unknown>,
  seedHex?: string,
  hubId?: string,
) {
  const state = getScenarioState(world)
  const res = await apiPost<SimulatedCallResponse>(request, simPath(hubId ?? state.hubId, '/simulate/incoming-call'), body, seedHex)
  state.lastApiResponse = res
  setLastResponse(world, res)
  if (res.status === 200 && res.data.callId) state.callId = res.data.callId
}

When('the admin simulates an incoming call', async ({ request, world }) => {
  await simulate(world, request, {})
})

When('the admin simulates an incoming call in the second hub', async ({ request, world }) => {
  await simulate(world, request, {}, undefined, secondHubId(world))
})

When('the admin simulates an incoming call from {string}', async ({ request, world }, callerNumber: string) => {
  await simulate(world, request, { callerNumber })
})

When('volunteer {int} tries to simulate an incoming call', async ({ request, world }, index: number) => {
  const vol = getScenarioState(world).volunteers[index]
  expect(vol).toBeDefined()
  await simulate(world, request, {}, vol.deviceKey)
})

When('volunteer {int} answers the simulated call', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  const res = await apiPost(request, `/hubs/${state.hubId}/calls/${state.callId}/answer`, {}, state.volunteers[index].deviceKey)
  state.lastApiResponse = res
  setLastResponse(world, res)
  expect(res.status).toBe(200)
})

When('volunteer {int} hangs up the simulated call', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  const res = await apiPost(request, `/hubs/${state.hubId}/calls/${state.callId}/hangup`, {}, state.volunteers[index].deviceKey)
  state.lastApiResponse = res
  setLastResponse(world, res)
  expect(res.status).toBe(200)
})

When('the simulated caller hangs up', async ({ request, world }) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  const res = await apiPost(request, simPath(state.hubId, '/simulate/caller-hangup'), { callId: state.callId! })
  state.lastApiResponse = res
  setLastResponse(world, res)
})

Then('the simulated call should have notified {int} volunteers', async ({ world }, count: number) => {
  const data = getScenarioState(world).lastApiResponse?.data as SimulatedCallResponse
  expect(data.volunteersNotified).toBe(count)
})

Then('the hub audit log should contain a {string} entry', async ({ request, world }, action: string) => {
  const { hubId } = getScenarioState(world)
  const { entries } = await listAuditLogViaApi(request, { hubId, limit: 100 })
  expect(
    entries.some(e => e.action === action),
    `expected a ${action} entry in the hub audit log, got: ${entries.map(e => e.action).join(', ')}`,
  ).toBe(true)
})

Then('the hub audit log should not contain a {string} entry', async ({ request, world }, action: string) => {
  const { hubId } = getScenarioState(world)
  const { entries } = await listAuditLogViaApi(request, { hubId, limit: 100 })
  expect(
    entries.some(e => e.action === action),
    `expected no ${action} entry in the hub audit log, got: ${entries.map(e => e.action).join(', ')}`,
  ).toBe(false)
})

Then('the audit log should record the simulated call', async ({ request, world }) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  const { entries } = await listAuditLogViaApi(request, { hubId: state.hubId, limit: 100 })
  const entry = entries.find(e => e.action === 'callSimulated')
  expect(entry, 'expected a callSimulated audit entry').toBeDefined()
  // A call's id is the provider's id for it, so the audit row names the call by its keyed ref (#2333),
  // never by the id; the test cannot compute the ref (HMAC_SECRET lives only in the server).
  expect(entry!.details.callIdRef).toMatch(/^pr_[0-9a-f]{16}$/)
  expect(JSON.stringify(entry), 'the audit entry must not carry the call id itself').not.toContain(state.callId as string)
})

Then('the hub call history should contain {int} unanswered call', async ({ request, world }, count: number) => {
  const { hubId } = getScenarioState(world)
  const res = await apiGet<{ total: number; calls: Array<{ status: string }> }>(request, `/hubs/${hubId}/calls/history?limit=100`)
  expect(res.status).toBe(200)
  expect(res.data.calls.filter(c => c.status === 'unanswered')).toHaveLength(count)
})
