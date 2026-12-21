/**
 * Simulated telephony routes — admin-only, hub-scoped, OUTSIDE the dev router.
 *
 * Mounted at /hubs/:hubId/simulated-telephony. Lets an admin on a test instance select the
 * MockTelephonyAdapter for the hub and simulate an incoming call, so a tester can trigger,
 * answer and take a note on a call with no PSTN number, curl or shell.
 *
 * Unlike /test-* (dev router, 404 unless the dev surface is enabled AND the request carries
 * its shared secret), these are real authenticated routes: the caller needs
 * `settings:manage-telephony`, and the host must be one where the mock provider is selectable
 * at all — `isMockTelephonyAllowed`, i.e. `devSurfacesEnabled` (lib/dev-surfaces.ts), which
 * refuses ENVIRONMENT=production before reading any flag. The gate used to be DEMO_MODE=true +
 * DEMO_MODE_CONFIRM; demo mode was removed in #1604 and this is a test affordance, not a
 * product mode, so it moved onto the predicate that says "this host is a test target".
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import {
  simulatedTelephonyStatusResponseSchema as statusResponseSchema,
  toggleSimulatedTelephonyBodySchema as toggleBodySchema,
  simulateIncomingCallBodySchema as simulateCallBodySchema,
  simulateIncomingCallResponseSchema as simulateCallResponseSchema,
  simulateCallerHangupBodySchema as hangupBodySchema,
  simulateCallerHangupResponseSchema as hangupResponseSchema,
  simulateVoicemailBodySchema,
  simulateVoicemailResponseSchema,
  simulateCallRecordingBodySchema,
  simulateCallRecordingResponseSchema,
  simulateProviderRecoversBodySchema as providerRecoversBodySchema,
  simulateProviderRecoversResponseSchema as providerRecoversResponseSchema,
  simulatedProviderTraceResponseSchema as providerTraceResponseSchema,
} from '@protocol/schemas/simulation'
import type { AppEnv } from '../types'
import { requirePermission } from '../middleware/permission-guard'
import { audit } from '../services/audit'
import { authErrors } from '../openapi/helpers'
import { isValidE164 } from '../lib/helpers'
import { isMockTelephonyAllowed, recoverMockRecording, mockCallTrace } from '../telephony/mock'
import { simulateIncomingCall, simulateCallerHangup, simulateVoicemail, simulateCallRecording, randomFictionalCallerNumber } from '../services/call-simulation'
import { ServiceError, serviceErrorBody } from '../services/service-error'

/** Fictional hotline number the mock answers for (555-01xx is reserved for fiction). */
const DEFAULT_MOCK_HOTLINE_NUMBER = '+15555550100'

const simulatedTelephony = new Hono<AppEnv>()

// Every route here is admin-only …
simulatedTelephony.use('*', requirePermission('settings:manage-telephony'))

// … and every mutating route additionally requires the host-level guard.
// /status stays reachable so a client can hide the affordance when it is unavailable;
// it reveals only a boolean, never why.
simulatedTelephony.use('*', async (c, next) => {
  if (c.req.path.endsWith('/status')) return next()
  if (!isMockTelephonyAllowed(c.env)) {
    return c.json({ error: 'Simulated telephony is not available on this host' }, 403)
  }
  return next()
})

simulatedTelephony.get('/status',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Whether the mock telephony provider is available and enabled for this hub',
    responses: {
      200: { description: 'Status', content: { 'application/json': { schema: resolver(statusResponseSchema) } } },
      ...authErrors,
    },
  }),
  async (c) => {
    const hubId = c.get('hubId') ?? ''
    const available = isMockTelephonyAllowed(c.env)
    const enabled = available && await c.get('services').providerConfig.isHubMockTelephonyEnabled(hubId)
    return c.json({ available, enabled })
  },
)

simulatedTelephony.put('/mock',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Select (or deselect) the mock telephony provider for this hub',
    responses: {
      200: { description: 'Updated', content: { 'application/json': { schema: resolver(statusResponseSchema) } } },
      ...authErrors,
      409: { description: 'Hub already has a real telephony provider' },
    },
  }),
  validator('json', toggleBodySchema),
  async (c) => {
    const { enabled, phoneNumber, webhookSecret } = c.req.valid('json')
    const services = c.get('services')
    const hubId = c.get('hubId') ?? ''
    try {
      if (enabled) {
        await services.providerConfig.enableHubMockTelephony(hubId, phoneNumber ?? DEFAULT_MOCK_HOTLINE_NUMBER, {
          webhookSecret,
          serverKek: c.env.SERVER_KEK,
        })
      } else {
        await services.providerConfig.disableHubMockTelephony(hubId)
      }
    } catch (err) {
      if (err instanceof ServiceError) return c.json(serviceErrorBody(err), err.status as 409)
      throw err
    }
    await audit(services.audit, 'mockTelephonyToggled', c.get('pubkey'), { enabled }, undefined, hubId)
    return c.json({ available: true, enabled })
  },
)

simulatedTelephony.post('/simulate/incoming-call',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Simulate an incoming call through the real routing path',
    description: 'Runs ban check, shift/ring-group resolution and call:ring for an on-shift volunteer. Answer, hang up and notes then use the ordinary calls/notes endpoints.',
    responses: {
      200: { description: 'Call is ringing', content: { 'application/json': { schema: resolver(simulateCallResponseSchema) } } },
      ...authErrors,
      409: { description: 'Mock telephony is not enabled for this hub' },
      422: { description: 'No volunteers on shift or in the fallback group' },
    },
  }),
  validator('json', simulateCallBodySchema),
  async (c) => {
    const { callerNumber = randomFictionalCallerNumber() } = c.req.valid('json')
    if (!isValidE164(callerNumber)) return c.json({ error: 'callerNumber must be E.164' }, 400)
    const services = c.get('services')
    const hubId = c.get('hubId') ?? ''

    const result = await simulateIncomingCall({
      env: c.env,
      services,
      hubId,
      callerNumber,
      origin: new URL(c.req.url).origin,
    })
    if (!result.ok) return c.json({ error: result.code }, result.status)

    await audit(services.audit, 'callSimulated', c.get('pubkey'), {
      callId: result.callId,
      volunteersNotified: result.volunteersNotified,
    }, undefined, hubId)
    return c.json({
      ok: true as const,
      callId: result.callId,
      status: 'ringing' as const,
      volunteersNotified: result.volunteersNotified,
      callerNumber,
    })
  },
)

simulatedTelephony.post('/simulate/caller-hangup',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Simulate the caller hanging up a simulated call',
    responses: {
      200: { description: 'Call ended', content: { 'application/json': { schema: resolver(hangupResponseSchema) } } },
      ...authErrors,
      404: { description: 'Call not found or already ended' },
      409: { description: 'Not a simulated call' },
    },
  }),
  validator('json', hangupBodySchema),
  async (c) => {
    const { callId } = c.req.valid('json')
    const services = c.get('services')
    const hubId = c.get('hubId') ?? ''
    const result = await simulateCallerHangup({ env: c.env, services, hubId, callId })
    if (!result.ok) return c.json({ error: result.code }, result.status)
    await audit(services.audit, 'simulatedCallerHungUp', c.get('pubkey'), { callId }, undefined, hubId)
    return c.json({ ok: true as const, callId, status: 'completed' as const })
  },
)

simulatedTelephony.post('/simulate/voicemail',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Simulate the caller leaving a voicemail on a simulated call',
    description: 'Runs the real voicemail processing: the recording is tracked, transcribed if enabled, and deleted at the provider. A recording id starting "mock-undeletable-" makes the mock refuse the deletion.',
    responses: {
      200: { description: 'Voicemail recorded; recordingDeletion says whether the provider confirmed deleting it', content: { 'application/json': { schema: resolver(simulateVoicemailResponseSchema) } } },
      ...authErrors,
      404: { description: 'Call not found' },
      409: { description: 'Not a simulated call, or mock telephony is not enabled for this hub' },
    },
  }),
  validator('json', simulateVoicemailBodySchema),
  async (c) => {
    const { callId, recordingSid } = c.req.valid('json')
    const services = c.get('services')
    const hubId = c.get('hubId') ?? ''
    const result = await simulateVoicemail({ env: c.env, services, hubId, callId, recordingSid })
    if (!result.ok) return c.json({ error: result.code }, result.status)
    await audit(services.audit, 'voicemailReceived', c.get('pubkey'), { callSid: callId }, undefined, hubId)
    return c.json(result)
  },
)

simulatedTelephony.post('/simulate/call-recording',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Simulate the provider completing a recording of a simulated call',
    description: 'The mock provider holds audio under the recording handle, then the real #2309 processing runs: the recording is tracked, fetched once, sealed into the server\'s own storage, the call marked hasRecording, and the provider copy deleted. The call is NOT ended — the recording completes while the bridge is still up; hang-up stays the ordinary calls endpoint. Playback then uses GET /hubs/:hubId/calls/:callId/recording.',
    responses: {
      200: { description: 'Recording processed; providerCopy says whether the provider confirmed deleting its copy', content: { 'application/json': { schema: resolver(simulateCallRecordingResponseSchema) } } },
      ...authErrors,
      404: { description: 'Call not found' },
      409: { description: 'Not a simulated call, or mock telephony is not enabled for this hub' },
    },
  }),
  validator('json', simulateCallRecordingBodySchema),
  async (c) => {
    const { callId, recordingSid } = c.req.valid('json')
    const services = c.get('services')
    const hubId = c.get('hubId') ?? ''
    const result = await simulateCallRecording({ env: c.env, services, hubId, callId, recordingSid })
    if (!result.ok) return c.json({ error: result.code }, result.status)
    return c.json(result)
  },
)

simulatedTelephony.get('/calls/:callId/provider-trace',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'What the mock provider was asked to do for a call',
    description: 'The legs the ringing service dialled through the mock (with the answer and status URLs a real provider would fetch for each), the legs it was told to cancel, and whether it was told to hang up. The provider-side half of first-pickup-wins, which no server table records.',
    responses: {
      200: { description: 'Provider trace', content: { 'application/json': { schema: resolver(providerTraceResponseSchema) } } },
      ...authErrors,
      404: { description: 'The mock provider was asked nothing for this call in this hub' },
    },
  }),
  async (c) => {
    const hubId = c.get('hubId') ?? ''
    const callId = c.req.param('callId') ?? ''
    const trace = mockCallTrace(callId)
    if (!trace || trace.hubId !== hubId) return c.json({ error: 'call-not-found' }, 404)
    return c.json({
      callId,
      legs: trace.legs,
      cancelledLegSids: trace.cancelledLegSids,
      hungUp: trace.hungUp,
    })
  },
)

simulatedTelephony.post('/simulate/provider-recovers',
  describeRoute({
    tags: ['Simulated Telephony'],
    summary: 'Simulate the provider recovering from refusing to delete a recording',
    description: 'A "mock-undeletable-" recording is refused for as long as the provider is down. Once it recovers, the hotline\'s next deletion attempt (a retry sweep, or deleting the hub) succeeds. The recording stays tracked until that attempt confirms it.',
    responses: {
      200: { description: 'The provider will accept the next deletion', content: { 'application/json': { schema: resolver(providerRecoversResponseSchema) } } },
      ...authErrors,
      409: { description: 'Mock telephony is not enabled for this hub' },
    },
  }),
  validator('json', providerRecoversBodySchema),
  async (c) => {
    const hubId = c.get('hubId') ?? ''
    if (!await c.get('services').providerConfig.isHubMockTelephonyEnabled(hubId)) {
      return c.json({ error: 'mock-not-enabled' }, 409)
    }
    recoverMockRecording(c.req.valid('json').recordingSid)
    return c.json({ ok: true as const })
  },
)

export default simulatedTelephony
