import { Hono, type Context } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import { z } from 'zod'
import type { AppEnv } from '../types'
import { hangUpCallerLeg } from '../services/call-hangup'

import { audit } from '../services/audit'
import { banHash, openCallerNumber } from '../lib/crypto'
import { hubScope } from '@shared/owner-scope'
import { ServiceError } from '../services/service-error'
import { resolveRingableVolunteers, canAnswerInApp, cancelLosingLegs } from '../services/ringing'
import { getHubPresence } from '../services/presence'
import { currentRingDecision } from '../services/routing-readiness'
import { publishEvent } from '../lib/ws-events'
import { KIND_CALL_UPDATE, KIND_PRESENCE_UPDATE } from '@shared/event-kinds'
import { requirePermission, requireAnyPermission, checkPermission } from '../middleware/permission-guard'
import { callHistoryQuerySchema, callPresenceResponseSchema, banCallerBodySchema, activeCallsResponseSchema, todayCountResponseSchema, callerIdentifyResponseSchema, callActionResponseSchema, banCallResponseSchema, callHistoryResponseSchema, callRecordResponseSchema, callRecordStatusSchema, type CallRecord, type CallHistoryAccess } from '@protocol/schemas/calls'
import { okResponseSchema } from '@protocol/schemas/common'
import type { activeCalls, callRecords } from '../db/schema'
import { authErrors, notFoundError } from '../openapi/helpers'
import { hubOnly, pathHubId } from '../lib/hub-scope'
import { assertAdminCanRead } from '../lib/admin-envelopes'

const calls = new Hono<AppEnv>()

// A call belongs to the hub whose number was dialled, so this router is served
// only under /hubs/:hubId (#2461). Registered first: a stray unscoped mount
// answers 404 before any handler runs. Every lookup below is therefore bounded
// to the path hub — a call of another hub reads as missing, exactly like an
// unknown id (#2011) — and never degrades to a lookup by id alone. Past a
// lookup, `pathHubId(c)` IS the call's hub: the subject handlers audit with.
calls.use('*', hubOnly)

// Every call a route returns is projected onto `callRecordResponseSchema`, never
// passed through as a row. An active_calls row carries the caller's number sealed
// under SERVER_KEK (`callerNumberSealed`), who reported the call as spam, and the
// provider's recording handle. Bans open the sealed number server-side, so no
// client needs it.

type ActiveCallRow = typeof activeCalls.$inferSelect
type CallRecordRow = typeof callRecords.$inferSelect

function toActiveCallResponse(row: ActiveCallRow): CallRecord {
  return callRecordResponseSchema.parse({
    id: row.callId,
    pushRef: row.pushRef ?? undefined,
    hubId: row.hubId ?? undefined,
    answeredBy: row.answeredBy,
    startedAt: row.startedAt.toISOString(),
    // `voicemail` is internal: a call whose caller left the queue for voicemail (#2753)
    // is told to clients as `unanswered`, the terminal status its `call:update` carried.
    status: callRecordStatusSchema.parse(row.status === 'voicemail' ? 'unanswered' : row.status),
    spamReported: row.reportedBy !== null,
    hasTranscription: row.hasTranscription ?? false,
    hasVoicemail: row.hasVoicemail ?? false,
    hasRecording: row.hasRecording ?? false,
  })
}

function toCallRecordResponse(row: CallRecordRow): CallRecord {
  return callRecordResponseSchema.parse({
    id: row.callId,
    hubId: row.hubId ?? undefined,
    answeredBy: row.answeredBy,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString(),
    duration: row.duration ?? undefined,
    status: callRecordStatusSchema.parse(row.status),
    hasTranscription: row.hasTranscription ?? false,
    hasVoicemail: row.hasVoicemail ?? false,
    hasRecording: row.hasRecording ?? false,
    recordingSid: row.recordingSid ?? undefined,
    encryptedContent: row.encryptedContent || undefined,
    adminEnvelopes: row.adminEnvelopes,
  })
}

calls.get('/active',
  describeRoute({
    tags: ['Calls'],
    summary: 'List active calls',
    responses: {
      200: {
        description: 'Active calls',
        content: {
          'application/json': {
            schema: resolver(activeCallsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('calls:read-active'),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const rows = await services.calls.getActiveCalls(hubId)
    // A call whose caller has left the queue for voicemail (#2753) is not a call a
    // volunteer can take or is on, and `voicemail` is not a wire status.
    return c.json({ calls: rows.filter(row => row.status !== 'voicemail').map(toActiveCallResponse) })
  },
)

calls.get('/today-count',
  describeRoute({
    tags: ['Calls'],
    summary: 'Get today\'s call count',
    responses: {
      200: {
        description: 'Today\'s call count',
        content: {
          'application/json': {
            schema: resolver(todayCountResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('calls:read-active'),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const count = await services.calls.getTodayCount(hubId)
    return c.json({ count })
  },
)

calls.get('/presence',
  describeRoute({
    tags: ['Calls'],
    summary: 'Get call presence status',
    responses: {
      200: {
        description: 'Presence status',
        content: {
          'application/json': {
            schema: resolver(callPresenceResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('calls:read-presence'),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const result = await getHubPresence(services, hubId)
    return c.json(result)
  },
)

/**
 * Would a call arriving right now ring anybody?
 *
 * The ring decision used to be unmeasurable on a deployment. Nothing reported
 * what `resolveRingableVolunteers` resolves to, and its only non-provider caller
 * is `POST /hubs/:id/simulated-telephony/simulate/incoming-call`, which only a
 * host with the dev surface enabled may serve — so on a VM without it the live
 * suite's ring-eligibility checks skipped, and R1's "that volunteer clocks in,
 * receives a call" could only be verified on a test instance. This is the
 * read-only oracle for it, and the answer an operator needs before a caller
 * finds out.
 *
 * Read-only by construction: it resolves, it does not ring. No provider call, no
 * call record, no host-level gate.
 *
 * Two tiers, following `/active`'s `calls:read-active` + `calls:read-active-full`
 * precedent rather than a new rule. The gate is `calls:read-active`, which the
 * default volunteer role holds: somebody who can answer a call may ask whether a
 * call would reach anyone. `volunteers` is identity-bearing, so it is added only
 * for a caller who already holds `calls:read-presence` — hub-admin and
 * super-admin in the shipped roles. Everyone else gets the verdict and counts,
 * which is what the question actually needs and names nobody.
 */
const ringDecisionResponseSchema = z.object({
  wouldRing: z.boolean(),
  volunteerCount: z.number(),
  usingFallbackGroup: z.boolean(),
  scheduledNow: z.number(),
  clockedIn: z.number(),
  volunteers: z.array(z.object({ pubkey: z.string() })).optional(),
})

calls.get('/routing',
  describeRoute({
    tags: ['Calls'],
    summary: 'Whether a call arriving now would ring anybody, and who',
    responses: {
      200: {
        description: 'The current ring decision for this hub',
        content: {
          'application/json': {
            schema: resolver(ringDecisionResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('calls:read-active'),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const decision = await currentRingDecision(services, hubId)

    const body: z.infer<typeof ringDecisionResponseSchema> = {
      wouldRing: decision.wouldRing,
      volunteerCount: decision.volunteerCount,
      usingFallbackGroup: decision.usingFallbackGroup,
      scheduledNow: decision.scheduledNow,
      clockedIn: decision.clockedIn,
    }
    if (checkPermission(c.get('permissions'), 'calls:read-presence')) {
      body.volunteers = decision.pubkeys.map(pubkey => ({ pubkey }))
    }
    return c.json(body)
  },
)

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * What of this hub's finished calls the caller may read (#1342):
 *
 * - `calls:read-history`: all of them (`{ scope: 'all' }`).
 * - otherwise `calls:read-own-history`: the calls they answered whose answer
 *   time is inside the hub's volunteer access window, measured on the SERVER
 *   clock. `own` is the bound the service applies in the same query as the hub
 *   (never a second pass), and `access` is what the response tells the client,
 *   so it can say "calls older than N days are no longer available to you"
 *   instead of showing a short list that reads as lost data.
 * - neither: `null`.
 *
 * Branches on permissions only — never a role.
 */
async function historyReadScope(c: Context<AppEnv>): Promise<
  | { access: CallHistoryAccess; own?: { answeredBy: string; answeredSince: Date } }
  | null
> {
  const permissions = c.get('permissions')
  if (checkPermission(permissions, 'calls:read-history')) return { access: { scope: 'all' } }
  if (!checkPermission(permissions, 'calls:read-own-history')) return null
  const { volunteerAccessDays } = await c.get('services').callSettings.getCallHistoryAccess(pathHubId(c))
  const answeredSince = new Date(Date.now() - volunteerAccessDays * DAY_MS)
  return {
    access: { scope: 'own', windowDays: volunteerAccessDays, availableSince: answeredSince.toISOString() },
    own: { answeredBy: c.get('pubkey'), answeredSince },
  }
}

calls.get('/history',
  describeRoute({
    tags: ['Calls'],
    summary: 'Paginated call history — every call of the hub, or only the caller\'s own inside the access window',
    responses: {
      200: {
        description: 'Paginated call records, and which part of the history they were drawn from',
        content: {
          'application/json': {
            schema: resolver(callHistoryResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requireAnyPermission('calls:read-history', 'calls:read-own-history'),
  validator('query', callHistoryQuerySchema),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const query = c.req.valid('query')
    const scope = await historyReadScope(c)
    if (!scope) return c.json({ error: 'Forbidden', required: ['calls:read-history', 'calls:read-own-history'] }, 403)
    const result = await services.calls.listCallHistory(hubId, {
      search: query.search,
      status: query.status,
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      page: query.page,
      limit: query.limit,
    }, scope.own)
    return c.json(callHistoryResponseSchema.parse({
      calls: result.calls.map(toCallRecordResponse),
      total: result.total,
      page: query.page,
      limit: query.limit,
      access: scope.access,
    }))
  },
)

// --- Caller Identification (Epic 326 — screen pop) ---

calls.get('/identify/:identifierHash',
  describeRoute({
    tags: ['Calls'],
    summary: 'Identify a caller by identifier hash and return matching contact with active cases',
    responses: {
      200: {
        description: 'Contact identification result',
        content: {
          'application/json': {
            schema: resolver(callerIdentifyResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('calls:identify-caller'),
  async (c) => {
    const identifierHash = c.req.param('identifierHash')
    const services = c.get('services')
    const hubId = pathHubId(c)

    // Look up contact in ContactsService
    const contact = await services.contacts.lookupByIdentifierHash(hubId, identifierHash)

    if (!contact) {
      return c.json({ contact: null, activeCaseCount: 0, recentCases: [] })
    }

    // Increment interaction count on identification
    try {
      await services.contacts.updateLastInteraction(contact.id)
      contact.interactionCount = (contact.interactionCount ?? 0) + 1
    } catch {
      // best-effort — don't fail the lookup if increment fails
    }

    // Fetch active cases linked to this contact
    let activeCaseCount = 0
    let recentCases: Array<{ id: string; caseNumber?: string }> = []

    try {
      const casesResult = await services.cases.listByContact(contact.id, hubId)
      activeCaseCount = casesResult.total
      recentCases = casesResult.records.slice(0, 5).map(r => ({
        id: r.id,
        caseNumber: r.caseNumber ?? undefined,
      }))
    } catch {
      // Non-fatal
    }

    return c.json({ contact, activeCaseCount, recentCases })
  },
)

// Diagnostic endpoint (must be before /:callId to avoid param capture)
calls.get('/debug',
  describeRoute({
    tags: ['Calls'],
    summary: 'Debug call routing state',
    responses: {
      200: {
        description: 'Debug information',
        content: {
          'application/json': {
            schema: resolver(z.record(z.string(), z.unknown())),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('calls:debug'),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const result = await services.calls.debug(hubId)
    return c.json(result)
  },
)

// --- Get single call by ID ---

calls.get('/:callId',
  describeRoute({
    tags: ['Calls'],
    summary: 'Get a single call by ID (active or historical)',
    responses: {
      200: {
        description: 'Call record',
        content: {
          'application/json': {
            schema: resolver(callRecordResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('calls:read-active'),
  async (c) => {
    const callId = c.req.param('callId')
    const services = c.get('services')
    const hubId = pathHubId(c)

    // Try active calls first (hub-scoped if available, then global), fall back to history
    const activeCall = await services.calls.getActiveCallById(hubId, callId)
    if (activeCall) return c.json(toActiveCallResponse(activeCall))

    // A FINISHED call is history: served only to a reader of it, under the
    // same bound as GET /history (#1342) — every call to a holder of
    // calls:read-history, only their own inside the access window to a holder
    // of calls:read-own-history. Anything else reads as missing, so this route
    // cannot be used to step past the window one id at a time.
    const scope = await historyReadScope(c)
    const historyRecord = scope ? await services.calls.getCallRecord(hubId, callId, scope.own) : null
    if (historyRecord) return c.json(toCallRecordResponse(historyRecord))

    return c.json({ error: 'Call not found' }, 404)
  },
)

// --- Call Actions (REST endpoints for WS→Nostr migration) ---

// Answer a ringing call (volunteer)
calls.post('/:callId/answer',
  describeRoute({
    tags: ['Calls'],
    summary: 'Answer a ringing call',
    responses: {
      200: {
        description: 'Call answered',
        content: {
          'application/json': {
            schema: resolver(callActionResponseSchema),
          },
        },
      },
      422: { description: 'The hub has no in-app leg for this volunteer — answer on the phone' },
      ...authErrors,
    },
  }),
  requirePermission('calls:answer'),
  async (c) => {
    const callId = c.req.param('callId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const hubId = pathHubId(c)

    const existing = await services.calls.getActiveCallById(hubId, callId)
    if (!existing) return c.json({ error: 'Call not found' }, 404)
    if (existing.status !== 'ringing' || existing.answeredBy) {
      return c.json({ error: 'Call already answered' }, 409)
    }

    // Only a volunteer who was actually rung for this call may answer it.
    const ringable = await resolveRingableVolunteers(services, hubId)
    const volunteer = ringable?.available.find(v => v.pubkey === pubkey)
    if (!volunteer) {
      return c.json({ error: 'Not rung for this call' }, 403)
    }

    // This route is a database write that bridges nobody. Without an in-app leg
    // for this volunteer it would mark the call answered, hang up every phone
    // still ringing and leave the caller on hold music until voicemail. Refuse
    // it; the volunteer answers on their phone, whose leg
    // /api/telephony/user-answer bridges.
    if (!await canAnswerInApp(c.env, services, hubId, volunteer)) {
      return c.json({ error: 'This hub cannot connect you to the call in the app — answer on your phone' }, 422)
    }

    let result
    try {
      result = await services.calls.answerCall(hubId, callId, pubkey)
    } catch (err) {
      if (err instanceof ServiceError && err.status === 409) {
        return c.json({ error: 'Call already answered' }, 409)
      }
      if (err instanceof ServiceError && err.status === 404) {
        return c.json({ error: 'Call not found' }, 404)
      }
      return c.json({ error: 'Failed to answer call' }, 500)
    }

    await audit(services.audit, 'callAnswered', pubkey, {}, undefined, hubId)

    publishEvent(c.env, KIND_CALL_UPDATE, {
      type: 'call:update',
      callId,
      status: 'in-progress',
    }, hubId)
    publishEvent(c.env, KIND_PRESENCE_UPDATE, {
      type: 'presence:summary',
      callId,
    }, hubId)

    // First pickup wins: stop every phone that is still ringing.
    await cancelLosingLegs(c.env, services, hubId, callId)

    return c.json({ call: toActiveCallResponse(result) })
  },
)

// Hang up an active call (volunteer who answered it)
calls.post('/:callId/hangup',
  describeRoute({
    tags: ['Calls'],
    summary: 'Hang up an active call',
    responses: {
      200: {
        description: 'Call hung up',
        content: {
          'application/json': {
            schema: resolver(callActionResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('calls:hangup'),
  async (c) => {
    const callId = c.req.param('callId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const hubId = pathHubId(c)

    // Verify the volunteer answered this call
    const call = await services.calls.getActiveCallById(hubId, callId)
    if (!call) return c.json({ error: 'Call not found' }, 404)
    if (call.answeredBy !== pubkey) return c.json({ error: 'Not your call' }, 403)

    // Drop the caller at the provider FIRST. Ending only the DB row leaves the
    // caller connected while the volunteer shows as available. If the provider
    // could not disconnect the caller, leave the call active so the volunteer
    // can retry instead of recording a call that is still live as ended.
    const outcome = await hangUpCallerLeg(c.env, services, call)
    if (outcome === 'failed') {
      return c.json({ error: 'Failed to disconnect the caller' }, 502)
    }

    try {
      const result = await services.calls.endCall(hubId, callId)
      return c.json({ call: toCallRecordResponse(result) })
    } catch (err) {
      // The provider's status callback can end the record between our disconnect and
      // this write. The caller is disconnected either way — return the finished record.
      if (err instanceof ServiceError && err.status === 404) {
        const record = await services.calls.getCallRecord(hubId, callId)
        if (record) return c.json({ call: toCallRecordResponse(record) })
      }
      return c.json({ error: 'Failed to hang up call' }, 500)
    }
  },
)

// Report a call as spam (volunteer who answered it)
calls.post('/:callId/spam',
  describeRoute({
    tags: ['Calls'],
    summary: 'Report a call as spam',
    responses: {
      200: {
        description: 'Call reported as spam',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('calls:report-spam'),
  async (c) => {
    const callId = c.req.param('callId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const hubId = pathHubId(c)

    // Verify the volunteer answered this call
    const call = await services.calls.getActiveCallById(hubId, callId)
    if (!call) return c.json({ error: 'Call not found' }, 404)
    if (call.answeredBy !== pubkey) return c.json({ error: 'Not your call' }, 403)

    try {
      const result = await services.calls.reportSpam(hubId, callId, pubkey)
      return c.json(result)
    } catch {
      return c.json({ error: 'Failed to report spam' }, 500)
    }
  },
)

// Ban caller and hang up — server resolves phone number (volunteer never sees it)
calls.post('/:callId/ban',
  describeRoute({
    tags: ['Calls'],
    summary: 'Ban the caller and hang up',
    responses: {
      200: {
        description: 'Caller banned and call ended',
        content: {
          'application/json': {
            schema: resolver(banCallResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('bans:report'),
  validator('json', banCallerBodySchema),
  async (c) => {
    const callId = c.req.param('callId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const hubId = pathHubId(c)

    const call = await services.calls.getActiveCallById(hubId, callId)
    if (!call) return c.json({ error: 'Call not found' }, 404)

    if (call.answeredBy !== pubkey) {
      return c.json({ error: 'Not your call' }, 403)
    }

    const body = c.req.valid('json')

    // The volunteer's reason is sealed to the hub's admins (#2191). A reason no admin can read is
    // refused before anything happens, and it stays refused: the server never stores one nobody
    // could open. A client that cannot resolve the readers to seal to therefore never sends a
    // reason; it bans and hangs up without one, keeps the volunteer's text, and says the reason
    // can be added later (#3697). Banning and hanging up never wait on the record-keeping.
    if (body.encryptedReason) {
      await assertAdminCanRead(services, c.env, hubId, body.encryptedReason.envelopes, 'A ban reason', { authorPubkey: pubkey })
    }

    // Ban the caller (server resolves phone number — volunteer never sees it). The number is
    // opened from the call's KEK-sealed copy and hashed under the hub's ban key; the call
    // holds no hash of it. A call without a sealed number cannot be banned.
    //
    // The ban goes on the CALL's own hub's list. A call whose row names no hub (`''`, #2460)
    // has no list to ban on, and is not banned: before #2463 it fell through to the platform
    // list, so a `bans:report` holder could ban a caller deployment-wide, which takes
    // `bans:create-platform` and a deliberate request to /admin/bans. `hubScope('')` throws.
    let banned = false
    try {
      if (!call.callerNumberSealed) throw new Error('call holds no caller number')
      if (!call.hubId) throw new Error('call belongs to no hub')
      const scope = hubScope(call.hubId)
      const number = openCallerNumber(call.callerNumberSealed, callId, c.env.SERVER_KEK)
      await services.records.addBan({
        scope,
        phoneHash: banHash(number, scope, c.env.BAN_HASH_KEY),
        reason: body.encryptedReason ?? null,
        bannedBy: pubkey,
      })
      banned = true
    } catch {
      // Ban failed
    }

    // Hang up the call: disconnect the caller at the provider first, then end the
    // record. If the provider could not disconnect the caller, keep the call
    // active (it is still live) and report hungUp:false so the volunteer can retry.
    const outcome = await hangUpCallerLeg(c.env, services, call)
    if (outcome !== 'failed') {
      try {
        await services.calls.endCall(hubId, callId)
      } catch {
        // Record already ended (e.g. the provider's status callback got there first)
      }
    }

    if (banned) {
      await audit(services.audit, 'numberBanned', pubkey, { callId }, undefined, hubId)
    }

    return c.json({ banned, hungUp: outcome !== 'failed' })
  },
)

// Recording playback — calls:read-recording or the answering volunteer; every playback is audited
calls.get('/:callId/recording',
  describeRoute({
    tags: ['Calls'],
    summary: 'Get call recording audio',
    responses: {
      200: { description: 'Audio WAV file' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('calls:read-active'),
  async (c) => {
    const callId = c.req.param('callId')
    const services = c.get('services')
    const permissions = c.get('permissions')
    const pubkey = c.get('pubkey')

    const hubId = pathHubId(c)
    const activeCall = await services.calls.getActiveCallById(hubId, callId)
    const historyRecord = activeCall ? null : await services.calls.getCallRecord(hubId, callId)

    // Who may listen — a holder of calls:read-recording, or the volunteer who
    // answered — is settled before anything is said about the recording: one
    // refusal, whether there is a recording, no recording or no such call.
    if (!checkPermission(permissions, 'calls:read-recording')) {
      // The recording webhook ends the call, so the answerer is normally asking about
      // history: they hear it while their own history still reaches it (#1342).
      let answeredBy = activeCall?.answeredBy
      if (!activeCall) {
        const scope = await historyReadScope(c)
        answeredBy = scope ? (await services.calls.getCallRecord(hubId, callId, scope.own))?.answeredBy : null
      }
      if (answeredBy !== pubkey) return c.json({ error: 'Forbidden' }, 403)
    }

    if (!(activeCall?.hasRecording ?? historyRecord?.hasRecording)) {
      return c.json({ error: 'No recording available for this call' }, 404)
    }

    // #2309: played back from the server's own sealed copy. The provider's
    // copy was deleted once this one existed; the provider is never asked.
    // Read under the REQUEST's hub, never one taken from the row: the copy is
    // sealed to its hub, so a call of another hub cannot open here.
    const audio = await services.callRecordings.read(hubId, callId)
    if (!audio) return c.json({ error: 'Recording not available' }, 404)

    // Written before the audio leaves: a playback that cannot be recorded is not served.
    await audit(services.audit, 'callRecordingPlayed', pubkey, { callId }, undefined, hubId)

    return new Response(audio, {
      headers: {
        'Content-Type': 'audio/wav',
        'Content-Length': String(audio.byteLength),
        'Cache-Control': 'private, no-store',
      },
    })
  },
)

export default calls
