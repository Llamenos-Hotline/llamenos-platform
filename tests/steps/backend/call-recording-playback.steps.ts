/**
 * Backend step definitions for call recording playback
 * (GET /hubs/:hubId/calls/:callId/recording) — gap row 1 of #3871's audit (#3913).
 *
 * The recording is made by the REAL #2309 processing path: the
 * simulate/call-recording affordance gives the mock provider audio to hand over
 * and runs the same processCallRecording the /call-recording webhook runs
 * (track → fetch once → seal into the server's storage → mark hasRecording →
 * delete at the provider). Playback then goes through the ordinary authenticated
 * endpoint as each actor, and the assertions read the bytes and headers the
 * caller actually receives. Runs in the serial backend-bdd-simulated-telephony
 * project. Cross-hub actors and refusal comparisons are shared with
 * call-spam-report.steps.ts.
 */
import { expect, type APIRequestContext } from '@playwright/test'
import { When, Then, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import { setLastResponse } from './shared-state'
import { ADMIN_SEED, apiPost, authHeaders } from '../../api-helpers'
import { getCallSpamState, recordRawResponse } from './call-spam-report.steps'

const PLAYBACK_KEY = 'callRecordingPlayback'

interface PlaybackResponse {
  status: number
  bytes: Uint8Array
  contentType: string
  cacheControl: string
  contentLength: string
  hubId: string
  callId: string
  seedHex: string
}

interface PlaybackState {
  recordingSid?: string
  last?: PlaybackResponse
}

function getPlaybackState(world: Record<string, unknown>): PlaybackState {
  let s = getState<PlaybackState | undefined>(world, PLAYBACK_KEY)
  if (!s) {
    s = {}
    setState(world, PLAYBACK_KEY, s)
  }
  return s
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** GET the recording as the given actor and keep exactly what the caller received. */
async function playback(
  request: APIRequestContext,
  world: Record<string, unknown>,
  hubId: string,
  callId: string,
  seedHex: string = ADMIN_SEED,
): Promise<void> {
  const path = `/api/hubs/${hubId}/calls/${callId}/recording`
  const res = await request.get(path, { headers: authHeaders(seedHex, 'GET', path) })
  const bytes = new Uint8Array(await res.body())
  const headers = res.headers()
  const contentType = headers['content-type'] ?? ''
  const text = decode(bytes)
  let data: unknown = {}
  if (contentType.includes('application/json')) {
    try { data = JSON.parse(text) } catch { data = { error: text } }
  }
  const outcome = { status: res.status(), data }
  getScenarioState(world).lastApiResponse = outcome
  setLastResponse(world, outcome)
  recordRawResponse(world, { status: res.status(), text })
  getCallSpamState(world).lastProbe = { kind: 'recording', hubId, seedHex }
  getPlaybackState(world).last = {
    status: res.status(),
    bytes,
    contentType,
    cacheControl: headers['cache-control'] ?? '',
    contentLength: headers['content-length'] ?? '',
    hubId,
    callId,
    seedHex,
  }
}

// ── The recording itself ──────────────────────────────────────────

When('the simulated provider delivers a completed call recording', async ({ request, world }) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  const recordingSid = `mock-rec-call-${crypto.randomUUID()}`
  const res = await apiPost<{ providerCopy?: string; error?: string }>(
    request,
    `/hubs/${state.hubId}/simulated-telephony/simulate/call-recording`,
    { callId: state.callId!, recordingSid },
  )
  expect(res.status, `the recording processing failed: ${JSON.stringify(res.data)}`).toBe(200)
  // The server made its own sealed copy, so the provider's copy was deleted (#2309).
  expect(res.data.providerCopy).toBe('deleted')
  getPlaybackState(world).recordingSid = recordingSid
  state.lastApiResponse = res
  setLastResponse(world, res)
})

// ── Playback attempts ─────────────────────────────────────────────

When('volunteer {int} plays back the recording of the simulated call', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  await playback(request, world, state.hubId, state.callId!, state.volunteers[index].deviceKey)
})

When('the admin plays back the recording of the simulated call', async ({ request, world }) => {
  const state = getScenarioState(world)
  expect(state.callId).toBeTruthy()
  await playback(request, world, state.hubId, state.callId!)
})

When('volunteer {int} plays back the recording of the simulated call via the second hub', async ({ request, world }, index: number) => {
  const state = getScenarioState(world)
  const secondHubId = getCallSpamState(world).secondHubId
  expect(secondHubId).toBeTruthy()
  expect(state.callId).toBeTruthy()
  await playback(request, world, secondHubId!, state.callId!, state.volunteers[index].deviceKey)
})

When('the other-hub volunteer plays back the recording of the simulated call in the first hub', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { outsider } = getCallSpamState(world)
  expect(outsider).toBeDefined()
  expect(state.callId).toBeTruthy()
  await playback(request, world, state.hubId, state.callId!, outsider!.deviceKey)
})

When('the other-hub volunteer plays back the recording of a call that does not exist in the first hub', async ({ request, world }) => {
  const state = getScenarioState(world)
  const { outsider } = getCallSpamState(world)
  expect(outsider).toBeDefined()
  await playback(request, world, state.hubId, 'does-not-exist', outsider!.deviceKey)
})

// ── Assertions ────────────────────────────────────────────────────

Then('the playback should be the audio the provider recorded', async ({ request, world }) => {
  const p = getPlaybackState(world).last
  expect(p, 'no playback was attempted').toBeDefined()
  // A WAV the provider actually recorded: RIFF/WAVE container, non-empty payload.
  expect(p!.bytes.length).toBeGreaterThan(44)
  expect(decode(p!.bytes.slice(0, 4))).toBe('RIFF')
  expect(decode(p!.bytes.slice(8, 12))).toBe('WAVE')
  expect(p!.contentType).toBe('audio/wav')
  expect(p!.cacheControl).toBe('private, no-store')
  expect(p!.contentLength).toBe(String(p!.bytes.length))
  // Playback reads the server's kept copy: a second read returns the same audio.
  const path = `/api/hubs/${p!.hubId}/calls/${p!.callId}/recording`
  const res = await request.get(path, { headers: authHeaders(p!.seedHex, 'GET', path) })
  expect(res.status()).toBe(200)
  const again = new Uint8Array(await res.body())
  expect(Buffer.from(again).equals(Buffer.from(p!.bytes)), 'the second playback returned different audio').toBe(true)
})

Then('the refusal should not carry audio', async ({ world }) => {
  const p = getPlaybackState(world).last
  expect(p, 'no playback was attempted').toBeDefined()
  expect(p!.contentType.startsWith('application/json')).toBe(true)
  const body = JSON.parse(decode(p!.bytes)) as { error?: string }
  expect(body.error, 'a refusal must say why').toBeTruthy()
  expect(decode(p!.bytes.slice(0, 4))).not.toBe('RIFF')
})
