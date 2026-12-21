/**
 * Backend step definitions for reporting a call as spam
 * (POST /hubs/:hubId/calls/:callId/spam) — gap row 13 of #3871's audit (#3913).
 *
 * Every report goes through the real authenticated route as the acting user.
 * Assertions read what the caller can read (the active-call list, the ban list)
 * and what the refusal says — never a status code alone.
 *
 * This file also hosts the cross-hub actors and refusal-comparison steps shared
 * with call-recording-playback.steps.ts (both features prove the same boundary:
 * a call of another hub reads as missing, and a non-member cannot tell it exists).
 */
import { expect, type APIRequestContext } from '@playwright/test'
import { Given, When, Then, After, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import { setLastResponse } from './shared-state'
import {
  ADMIN_SEED,
  apiGet,
  apiPatch,
  apiPost,
  addHubMemberViaApi,
  authHeaders,
  createHubViaApi,
  createVolunteerViaApi,
  deleteHubViaApiIfPresent,
  listBansViaApi,
  uniqueName,
  type CreateUserResult,
} from '../../api-helpers'

const CALL_SPAM_KEY = 'callSpamReport'

/** A response as the caller received it: status plus the body text, for comparison. */
export interface RawRefusal {
  status: number
  text: string
}

export interface CallSpamState {
  secondHubId?: string
  outsider?: CreateUserResult
  reviewer?: CreateUserResult
  /** role-hub-admin in the scenario's hub, and in a second hub only. */
  hubAdmin?: CreateUserResult
  otherAdmin?: CreateUserResult
  /** Ban count read immediately before the most recent report attempt. */
  banCountBefore?: number
  /** The two most recent cross-hub responses, for indistinguishability checks. */
  lastRaw?: RawRefusal
  previousRaw?: RawRefusal
  /** What the last cross-hub refusal probe was, so a Then can repeat it for a missing id. */
  lastProbe?: { kind: 'spam' | 'recording'; hubId: string; seedHex: string }
}

export function getCallSpamState(world: Record<string, unknown>): CallSpamState {
  let s = getState<CallSpamState | undefined>(world, CALL_SPAM_KEY)
  if (!s) {
    s = {}
    setState(world, CALL_SPAM_KEY, s)
  }
  return s
}

/** Record a response as the caller received it, keeping the previous one for comparison. */
export function recordRawResponse(world: Record<string, unknown>, res: RawRefusal): void {
  const s = getCallSpamState(world)
  s.previousRaw = s.lastRaw
  s.lastRaw = res
}

After(async ({ request, world }) => {
  const { secondHubId } = getCallSpamState(world)
  if (secondHubId) await deleteHubViaApiIfPresent(request, secondHubId)
})

// ── Shared actors ─────────────────────────────────────────────────

Given('a volunteer who belongs only to a second hub', async ({ request, world }) => {
  const s = getCallSpamState(world)
  const hubId = await createHubViaApi(request, uniqueName('bdd-spam-other'))
  s.secondHubId = hubId
  const outsider = await createVolunteerViaApi(request, { name: uniqueName('Other-Hub Vol'), hubId, roleIds: ['role-volunteer'] })
  // Drop any global role so the only authority this user holds is the other hub's.
  const res = await apiPatch(request, `/users/${outsider.pubkey}`, { roles: [] })
  expect(res.status, `stripping the global role failed: ${JSON.stringify(res.data)}`).toBe(200)
  s.outsider = outsider
})

Given('a hub admin of this hub', async ({ request, world }) => {
  const { hubId } = getScenarioState(world)
  getCallSpamState(world).hubAdmin = await createVolunteerViaApi(request, {
    name: uniqueName('Hub Admin'),
    hubId,
    roleIds: ['role-hub-admin'],
  })
})

Given('an admin of a second hub only', async ({ request, world }) => {
  const s = getCallSpamState(world)
  const hubId = await createHubViaApi(request, uniqueName('bdd-spam-other-admin'))
  s.secondHubId = hubId
  s.otherAdmin = await createVolunteerViaApi(request, { name: uniqueName('Other-Hub Admin'), hubId, roleIds: ['role-hub-admin'] })
})

Given('a second hub the same volunteers are members of', async ({ request, world }) => {
  const state = getScenarioState(world)
  const s = getCallSpamState(world)
  const hubId = await createHubViaApi(request, uniqueName('bdd-spam-second'))
  s.secondHubId = hubId
  for (const vol of state.volunteers) {
    await addHubMemberViaApi(request, hubId, vol.pubkey, ['role-volunteer'])
  }
})

Given('a hub member with the reviewer role', async ({ request, world }) => {
  const state = getScenarioState(world)
  // The reviewer role holds no calls:report-spam (packages/shared/permissions.ts).
  getCallSpamState(world).reviewer = await createVolunteerViaApi(request, {
    name: uniqueName('Spam Reviewer'),
    hubId: state.hubId,
    roleIds: ['role-reviewer'],
  })
})

// ── Report attempts ───────────────────────────────────────────────

async function reportSpam(
  request: APIRequestContext,
  world: Record<string, unknown>,
  hubId: string,
  callId: string,
  seedHex?: string,
): Promise<void> {
  const s = getCallSpamState(world)
  // The ban list a report must leave alone is read immediately before the attempt.
  s.banCountBefore = (await listBansViaApi(request, getScenarioState(world).hubId)).length
  const res = await apiPost(request, `/hubs/${hubId}/calls/${callId}/spam`, {}, seedHex)
  getScenarioState(world).lastApiResponse = res
  setLastResponse(world, res)
  recordRawResponse(world, { status: res.status, text: JSON.stringify(res.data) })
  s.lastProbe = { kind: 'spam', hubId, seedHex: seedHex ?? '' }
}

When('volunteer {int} reports the call as spam', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  await reportSpam(request, world, state.hubId, state.callId!, state.volunteers[index].deviceKey)
})

When('the admin reports the call as spam', async ({ request, world }) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  await reportSpam(request, world, state.hubId, state.callId!)
})

When('the reviewer reports the call as spam', async ({ request, world }) => {
  const state = getScenarioState(world)
  const reviewer = getCallSpamState(world).reviewer
  expect(reviewer).toBeDefined()
  expect(state.callId).toBeTruthy()
  await reportSpam(request, world, state.hubId, state.callId!, reviewer!.deviceKey)
})

When("the other hub's admin reports the call as spam in the first hub", async ({ request, world }) => {
  const { hubId, callId } = getScenarioState(world)
  await reportSpam(request, world, hubId, callId!, getCallSpamState(world).otherAdmin!.deviceKey)
})

When("the other hub's admin reports the call as spam via the second hub", async ({ request, world }) => {
  const s = getCallSpamState(world)
  await reportSpam(request, world, s.secondHubId!, getScenarioState(world).callId!, s.otherAdmin!.deviceKey)
})

When('someone without credentials reports the call as spam', async ({ request, world }) => {
  const { hubId, callId } = getScenarioState(world)
  const res = await request.post(`/api/hubs/${hubId}/calls/${callId}/spam`, { data: {} })
  const outcome = { status: res.status(), data: await res.json() }
  getScenarioState(world).lastApiResponse = outcome
  setLastResponse(world, outcome)
})

When('volunteer {int} reports the call as spam via the second hub', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  const secondHubId = getCallSpamState(world).secondHubId
  expect(secondHubId).toBeTruthy()
  expect(state.callId).toBeTruthy()
  await reportSpam(request, world, secondHubId!, state.callId!, state.volunteers[index].deviceKey)
})

When('the other-hub volunteer reports the call as spam in the first hub', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { outsider } = getCallSpamState(world)
  expect(outsider).toBeDefined()
  expect(state.callId).toBeTruthy()
  await reportSpam(request, world, state.hubId, state.callId!, outsider!.deviceKey)
})

When('the other-hub volunteer reports a call that does not exist in the first hub', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { outsider } = getCallSpamState(world)
  expect(outsider).toBeDefined()
  await reportSpam(request, world, state.hubId, 'does-not-exist', outsider!.deviceKey)
})

When('volunteer {int} hangs up the call', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  const res = await apiPost(request, `/hubs/${state.hubId}/calls/${state.callId}/hangup`, {}, state.volunteers[index].deviceKey)
  state.lastApiResponse = res
  setLastResponse(world, res)
  expect(res.status, `hangup failed: ${JSON.stringify(res.data)}`).toBe(200)
})

// ── Assertions ────────────────────────────────────────────────────

interface ActiveCallView {
  id: string
  status: string
  spamReported: boolean
  answeredBy: string | null
}

async function activeCalls(request: APIRequestContext, hubId: string): Promise<{ calls: ActiveCallView[]; raw: string }> {
  const res = await apiGet<{ calls: ActiveCallView[] }>(request, `/hubs/${hubId}/calls/active`)
  expect(res.status, `reading the active call list failed: ${JSON.stringify(res.data)}`).toBe(200)
  return { calls: res.data.calls, raw: JSON.stringify(res.data) }
}

Then('the active call list should show the call as spam-reported and still in progress', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { calls } = await activeCalls(request, state.hubId)
  const call = calls.find(c => c.id === state.callId)
  expect(call, 'the reported call must still be in the active list').toBeDefined()
  expect(call!.spamReported).toBe(true)
  // #2028: the flag never overloads the telephony status.
  expect(call!.status).toBe('in-progress')
})

Then('the active call list should show the call as not spam-reported', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { calls } = await activeCalls(request, state.hubId)
  const call = calls.find(c => c.id === state.callId)
  expect(call, 'the call must still be in the active list').toBeDefined()
  expect(call!.spamReported).toBe(false)
})

Then('the active call list should not name who reported it', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { raw } = await activeCalls(request, state.hubId)
  // reportedBy stays on the server; the wire carries only the boolean flag.
  expect(raw).not.toContain('reportedBy')
})

Then('the active call list should not contain the call', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { calls } = await activeCalls(request, state.hubId)
  expect(calls.find(c => c.id === state.callId)).toBeUndefined()
})

Then('the ban list should be unchanged', async ({ request, world }) => {
  const state = getScenarioState(world)
  const before = getCallSpamState(world).banCountBefore
  expect(before, 'no report attempt ran to capture the ban list before it').toBeDefined()
  const bans = await listBansViaApi(request, state.hubId)
  // Reporting spam is not banning: the ban list is a separate, deliberate action.
  expect(bans.length).toBe(before)
})

Then('the refusal should carry the error {string}', async ({ world }, message: string) => {
  const res = getScenarioState(world).lastApiResponse
  expect(res).toBeDefined()
  expect((res!.data as { error?: string }).error).toBe(message)
})

Then('the refusal should name the missing permission {string}', async ({ world }, permission: string) => {
  const res = getScenarioState(world).lastApiResponse
  expect(res).toBeDefined()
  expect((res!.data as { required?: string }).required).toBe(permission)
})

Then('the two refusals should be indistinguishable', async ({ world }) => {
  const { lastRaw, previousRaw } = getCallSpamState(world)
  expect(previousRaw, 'two cross-hub requests must have been made').toBeDefined()
  expect(lastRaw).toBeDefined()
  expect(lastRaw!.status).toBe(previousRaw!.status)
  expect(lastRaw!.text).toBe(previousRaw!.text)
})

Then('the refusal should be identical to a call that does not exist in the second hub', async ({ request, world }) => {
  const s = getCallSpamState(world)
  const probe = s.lastProbe
  expect(probe, 'a cross-hub request must have been made').toBeDefined()
  expect(s.lastRaw).toBeDefined()
  const seedHex = probe!.seedHex || undefined
  let status: number
  let text: string
  if (probe!.kind === 'spam') {
    const res = await apiPost(request, `/hubs/${probe!.hubId}/calls/does-not-exist/spam`, {}, seedHex)
    status = res.status
    text = JSON.stringify(res.data)
  } else {
    const path = `/api/hubs/${probe!.hubId}/calls/does-not-exist/recording`
    const res = await request.get(path, { headers: authHeaders(seedHex ?? ADMIN_SEED, 'GET', path) })
    status = res.status()
    text = await res.text()
  }
  expect(status).toBe(s.lastRaw!.status)
  expect(text).toBe(s.lastRaw!.text)
})
