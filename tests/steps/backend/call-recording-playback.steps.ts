/**
 * Backend step definitions for call recording playback
 * (GET /hubs/:hubId/calls/:callId/recording) — gap row 1 of #3871's audit (#3913).
 *
 * The recording is made by the production path: a signed `/call-recording`
 * webhook from the mock provider, which ends the call, tracks the provider copy,
 * fetches it once, seals it into the server's storage, marks the call
 * `hasRecording` and deletes it at the provider. Playback then goes through the
 * ordinary authenticated endpoint as each actor, and the assertions read the
 * bytes and headers the caller actually receives. Runs in the serial
 * backend-bdd-simulated-telephony project. Cross-hub actors and refusal
 * comparisons are shared with call-spam-report.steps.ts.
 */
import { expect, type APIRequestContext } from '@playwright/test'
import { Given, When, Then, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import { setLastResponse } from './shared-state'
import {
  ADMIN_SEED,
  apiGet,
  apiPut,
  authHeaders,
  listAuditLogViaApi,
  verifyAuditChainViaApi,
  type AuditEntry,
} from '../../api-helpers'
import { TestDB } from '../../db-helpers'
import { getCallSpamState, recordRawResponse } from './call-spam-report.steps'
import { deliver } from './signed-call-routing.steps'

const PLAYBACK_KEY = 'callRecordingPlayback'

interface PlaybackState {
  webhookSecret?: string
  recordingSid?: string
  last?: { bytes: Buffer; headers: Record<string, string> }
}

function getPlaybackState(world: Record<string, unknown>): PlaybackState {
  let s = getState<PlaybackState | undefined>(world, PLAYBACK_KEY)
  if (!s) {
    s = {}
    setState(world, PLAYBACK_KEY, s)
  }
  return s
}

/** GET the recording with the given headers and keep exactly what the caller received. */
async function playback(
  request: APIRequestContext,
  world: Record<string, unknown>,
  hubId: string,
  callId: string,
  seedHex: string | null,
): Promise<void> {
  const path = `/api/hubs/${hubId}/calls/${callId}/recording`
  const res = await request.get(path, { headers: seedHex ? authHeaders(seedHex, 'GET', path) : {} })
  const bytes = await res.body()
  const headers = res.headers()
  const data: unknown = headers['content-type']?.includes('application/json') ? JSON.parse(bytes.toString()) : {}
  const outcome = { status: res.status(), data }
  getScenarioState(world).lastApiResponse = outcome
  setLastResponse(world, outcome)
  recordRawResponse(world, { status: res.status(), text: bytes.toString() })
  getCallSpamState(world).lastProbe = { kind: 'recording', hubId, seedHex: seedHex ?? '' }
  getPlaybackState(world).last = { bytes, headers }
}

/** The scenario's call, played back in its own hub. */
async function playbackCall(request: APIRequestContext, world: Record<string, unknown>, seedHex: string | null): Promise<void> {
  const { hubId, callId } = getScenarioState(world)
  expect(callId).toBeTruthy()
  await playback(request, world, hubId, callId!, seedHex)
}

// ── The provider and its recording ────────────────────────────────

Given('the hub uses the mock telephony provider with signed webhooks', async ({ request, world }) => {
  const { hubId } = getScenarioState(world)
  const webhookSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
  const res = await apiPut(request, `/hubs/${hubId}/simulated-telephony/mock`, { enabled: true, webhookSecret })
  expect(res.status, `selecting the signed mock provider failed: ${JSON.stringify(res.data)}`).toBe(200)
  getPlaybackState(world).webhookSecret = webhookSecret
})

Given("the provider's webhook delivers the call's recording", async ({ request, world }) => {
  const { hubId, callId } = getScenarioState(world)
  const state = getPlaybackState(world)
  expect(callId).toBeTruthy()
  state.recordingSid = `mock-audio-${crypto.randomUUID()}`
  const res = await deliver(request, state.webhookSecret!, `/api/telephony/call-recording?parentCallSid=${callId}`, {
    callSid: callId,
    recordingSid: state.recordingSid,
    status: 'completed',
  })
  expect(res.status, `the recording webhook was refused: ${res.body}`).toBe(200)
  // The copy is made in the background after the webhook answers.
  await expect.poll(async () => {
    const call = await apiGet<{ hasRecording?: boolean }>(request, `/hubs/${hubId}/calls/${callId}`)
    return call.data.hasRecording ?? false
  }, { message: `the server never stored its copy of the recording of ${callId}`, timeout: 15_000 }).toBe(true)
})

Given('the recorded call was answered {int} days ago', async ({ world }, days: number) => {
  await TestDB.backdateCallRecord(getScenarioState(world).callId!, days)
})

// ── Playback attempts ─────────────────────────────────────────────

When('volunteer {int} plays back the recording of the call', async ({ request, world }, index: number) => {
  await playbackCall(request, world, getScenarioState(world).volunteers[index].seedHex)
})

When('the admin plays back the recording of the call', async ({ request, world }) => {
  await playbackCall(request, world, ADMIN_SEED)
})

When('the hub admin plays back the recording of the call', async ({ request, world }) => {
  await playbackCall(request, world, getCallSpamState(world).hubAdmin!.seedHex)
})

When('the reviewer plays back the recording of the call', async ({ request, world }) => {
  await playbackCall(request, world, getCallSpamState(world).reviewer!.seedHex)
})

When('someone without credentials plays back the recording of the call', async ({ request, world }) => {
  await playbackCall(request, world, null)
})

When('volunteer {int} plays back the recording of the call via the second hub', async ({ request, world }, index: number) => {
  const { callId, volunteers } = getScenarioState(world)
  await playback(request, world, getCallSpamState(world).secondHubId!, callId!, volunteers[index].seedHex)
})

When('the other-hub volunteer plays back the recording of the call in the first hub', async ({ request, world }) => {
  await playbackCall(request, world, getCallSpamState(world).outsider!.seedHex)
})

When('the other-hub volunteer plays back the recording of a call that does not exist in the first hub', async ({ request, world }) => {
  await playback(request, world, getScenarioState(world).hubId, 'does-not-exist', getCallSpamState(world).outsider!.seedHex)
})

When('volunteer {int} plays back the recording of a call that does not exist', async ({ request, world }, index: number) => {
  const { hubId, volunteers } = getScenarioState(world)
  await playback(request, world, hubId, 'does-not-exist', volunteers[index].seedHex)
})

When("the other hub's admin plays back the recording of the call in the first hub", async ({ request, world }) => {
  await playbackCall(request, world, getCallSpamState(world).otherAdmin!.seedHex)
})

When("the other hub's admin plays back the recording of the call via the second hub", async ({ request, world }) => {
  const s = getCallSpamState(world)
  await playback(request, world, s.secondHubId!, getScenarioState(world).callId!, s.otherAdmin!.seedHex)
})

// ── Assertions ────────────────────────────────────────────────────

Then('the playback should be the audio the provider recorded', async ({ world }) => {
  const { last, recordingSid } = getPlaybackState(world)
  expect(last, 'no playback was attempted').toBeDefined()
  // Exactly this call's audio: what the mock holds under this recording handle.
  expect(last!.bytes.toString()).toBe(`mock audio of ${recordingSid}`)
  expect(last!.headers['content-type']).toBe('audio/wav')
  expect(last!.headers['cache-control']).toBe('private, no-store')
  expect(last!.headers['content-length']).toBe(String(last!.bytes.length))
})

Then('the refusal should not carry audio', async ({ world }) => {
  const { last, recordingSid } = getPlaybackState(world)
  expect(last, 'no playback was attempted').toBeDefined()
  expect(last!.headers['content-type']).toContain('application/json')
  expect(last!.bytes.toString()).not.toContain(recordingSid)
})

// ── The audit trail ───────────────────────────────────────────────

const PLAYED = 'callRecordingPlayed'

/** The scenario hub's audit log, as its admin reads it. */
async function hubAuditEntries(request: APIRequestContext, world: Record<string, unknown>): Promise<AuditEntry[]> {
  const { hubId } = getScenarioState(world)
  const { entries, total } = await listAuditLogViaApi(request, { hubId, limit: 100 })
  expect(total, 'the audit log no longer fits one page').toBeLessThanOrEqual(100)
  return entries
}

/**
 * The reference the audit log knows this call by. A call's id is the provider's
 * id for it, so no entry carries it (#2333); the ref is read from the entry that
 * recorded the simulated call coming in.
 */
function callRefOf(entries: AuditEntry[]): string {
  const ref = entries.find(e => e.action === 'callSimulated')?.details.callIdRef
  expect(ref, 'the simulated call left no audit entry to take its reference from').toMatch(/^pr_[0-9a-f]{16}$/)
  return ref as string
}

Then('the hub audit log should record one playback of this call by volunteer {int} and one by the hub admin', async ({ request, world }, index: number) => {
  const entries = await hubAuditEntries(request, world)
  const callIdRef = callRefOf(entries)
  const played = entries.filter(e => e.action === PLAYED)
  expect(played.map(e => ({ actor: e.actorPubkey, callIdRef: e.details.callIdRef })))
    // Newest first.
    .toEqual([
      { actor: getCallSpamState(world).hubAdmin!.pubkey, callIdRef },
      { actor: getScenarioState(world).volunteers[index].pubkey, callIdRef },
    ])
})

Then("each playback entry should hold only the call's keyed reference, sealed at rest", async ({ request, world }) => {
  const { callId } = getScenarioState(world)
  const entries = await hubAuditEntries(request, world)
  const callIdRef = callRefOf(entries)
  const played = entries.filter(e => e.action === PLAYED)
  expect(played.length).toBeGreaterThan(0)
  for (const entry of played) {
    // Nothing else: no call id, recording handle, number or name.
    expect(entry.details).toEqual({ callIdRef })
    const stored = await TestDB.getRow('audit_log', entry.id)
    expect(Object.keys(stored!.details as Record<string, unknown>)).toEqual(['$encrypted'])
    expect(JSON.stringify(stored)).not.toContain(callId)
  }
})

Then('the hub audit chain should verify', async ({ request, world }) => {
  const result = await verifyAuditChainViaApi(request, { hubId: getScenarioState(world).hubId })
  expect(result.valid, JSON.stringify(result.firstBrokenEntry)).toBe(true)
})

Then('the hub admin should see the playback by volunteer {int} in the hub audit log', async ({ request, world }, index: number) => {
  const { hubId, volunteers } = getScenarioState(world)
  const res = await apiGet<{ entries: AuditEntry[] }>(request, `/hubs/${hubId}/audit?limit=100`, getCallSpamState(world).hubAdmin!.seedHex)
  expect(res.status, JSON.stringify(res.data)).toBe(200)
  expect(res.data.entries.filter(e => e.action === PLAYED).map(e => e.actorPubkey)).toEqual([volunteers[index].pubkey])
})

/** The hub audit log asked for by somebody who may not read it: refused, with nothing from the log. */
async function expectAuditRefused(request: APIRequestContext, world: Record<string, unknown>, seedHex: string): Promise<void> {
  const { hubId } = getScenarioState(world)
  const res = await apiGet<Record<string, unknown>>(request, `/hubs/${hubId}/audit?limit=100`, seedHex)
  expect(res.status, JSON.stringify(res.data)).toBe(403)
  expect(res.data).not.toHaveProperty('entries')
}

Then('volunteer {int} should be refused the hub audit log', async ({ request, world }, index: number) => {
  await expectAuditRefused(request, world, getScenarioState(world).volunteers[index].seedHex)
})

Then("the other hub's admin should be refused the hub audit log", async ({ request, world }) => {
  await expectAuditRefused(request, world, getCallSpamState(world).otherAdmin!.seedHex)
})

Then('the hub audit log should record no recording playback', async ({ request, world }) => {
  const entries = await hubAuditEntries(request, world)
  // Read from a log that did record this call, so an empty result means something.
  expect(entries.map(e => e.action)).toContain('callSimulated')
  expect(entries.filter(e => e.action === PLAYED)).toEqual([])
})
