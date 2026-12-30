import { Hono, type Context, type Next } from 'hono'
import { describeRoute } from 'hono-openapi'
import type { AppEnv } from '../types'
import { getTelephonyFromService, getHubTelephonyFromService, resolveHubTelephony } from '../lib/service-factories'
import type { SpeechUrlBuilder, TelephonyAdapter, TelephonyResponse } from '../telephony/adapter'
import { SipBridgeAdapter } from '../telephony/sip-bridge-adapter'
import type { Services } from '../services'
import type { Env } from '../types'
import { buildAudioUrlMap, telephonyResponse } from '../lib/helpers'
import { holdMusicEntry } from '../telephony/hold-music'
import { resolveCallerLanguage } from '../telephony/ivr-menu'
import { callBanLookup, callerRateLimitDigest, getClientIp, sealCallerNumber } from '../lib/crypto'
import { detectLanguageFromPhone, languageFromDigit, DEFAULT_LANGUAGE } from '@shared/languages'
import { audit } from '../services/audit'
import { ServiceError } from '../services/service-error'
import { startParallelRinging, cancelLosingLegs } from '../services/ringing'
import { processCallRecording } from '../services/call-recordings'
import { processVoicemailRecording } from '../services/voicemail'
import { publishEvent } from '../lib/ws-events'
import { KIND_CALL_UPDATE, KIND_CALL_VOICEMAIL, KIND_PRESENCE_UPDATE } from '@shared/event-kinds'
import { createLogger } from '../lib/logger'
import { incCounter, recordRateLimitFailOpen, recordTelephonyWebhookError } from './metrics'
import { backgroundTask } from '../lib/hono-compat'
import { checkWebhookReplay } from '../services/webhook-replay'
import { getDb } from '../db'
import { isIpInCidrs } from '../lib/ip-cidr'
import { webhookAuth } from '../middleware/webhook-auth'
import type { IncidentKind } from '../services/incidents-categories'
import type { OverLimitAction } from '@protocol/schemas/settings'
import { recordTelephonyWebhookRejection } from '../telephony/webhook-rejection'
import { bodyWithinLimit, providerAuthMonitor } from '../services/provider-auth'
import { refuseIfChannelDisabled } from '../messaging/channel-guard'

const logger = createLogger('telephony')

/**
 * What a provider fetches during this call, from the origin it reached us on:
 * operator-uploaded prompts as signed URLs, plus the worker's own hold track
 * (#2298) — so no adapter ever has to name a media host.
 */
async function audioUrlsFor(c: Context<AppEnv>, hubId: string) {
  const origin = new URL(c.req.url).origin
  return {
    ...(await buildAudioUrlMap(c.get('services').ivrSettings, origin, c.env.HMAC_SECRET, hubId)),
    ...holdMusicEntry(origin),
  }
}

/**
 * The name a caller hears: the hub they dialled (#2195). Every hub is its own
 * hotline with its own name, so the instance-wide HOTLINE_NAME (a deployment
 * default) would have every hub's callers hear the same one.
 */
async function hubGreetingName(services: Services, hubId: string): Promise<string> {
  return (await services.hubs.getHub(hubId)).hub.name
}

/**
 * Generated speech, for a provider with no speech engine of its own (the
 * self-hosted PBXs); cloud providers speak prompts themselves.
 */
async function speechUrlFor(c: Context<AppEnv>, adapter: TelephonyAdapter): Promise<SpeechUrlBuilder | undefined> {
  if (!(adapter instanceof SipBridgeAdapter)) return undefined
  return c.get('services').ivrSpeech.urlBuilder(new URL(c.req.url).origin)
}

/**
 * Where a caller who failed or timed out of the voice CAPTCHA goes: voicemail,
 * never a silent drop (#2302, operator ruling). It goes through the same
 * switch as an over-limit caller, so changing it is this one line.
 */
const CAPTCHA_FAILED_ACTION: OverLimitAction = 'voicemail'

/** The `spam` incident kind each over-limit action is counted under. */
const OVER_LIMIT_INCIDENT_KIND = {
  reject: 'reject',
  message: 'over_limit_message',
  voicemail: 'over_limit_voicemail',
} as const satisfies Record<OverLimitAction, IncidentKind<'spam'>>

/**
 * Tell the hub's `settings:manage-spam` holders that an automatic defence
 * acted (rule V: a refusal nobody can see is a silent drop). Counts only — the
 * signal carries a hub and a kind, never the caller's number or the call SID.
 *
 * A failure here must not cost the caller their response, so it is logged
 * loudly rather than thrown.
 */
async function signalSpam(services: Services, hubId: string, kind: IncidentKind<'spam'>): Promise<void> {
  try {
    await services.incidents.signal(hubId, 'spam', kind)
  } catch (err) {
    logger.error('Spam incident signal failed — this defence is not visible to the hub', { hubId, kind, err })
  }
}

interface RefusedCall {
  callSid: string
  callerNumber: string
  callerLanguage: string
  hubId: string
}

/**
 * The one code path for a caller the spam defences will not put through to a
 * volunteer: over the per-number limit (the hub's `overLimitAction`), or out
 * of CAPTCHA attempts (`CAPTCHA_FAILED_ACTION`).
 *
 * - `reject`: refuse the call unanswered.
 * - `message`: the greeting and the `rateLimited` prompt — the hub's upload
 *   when there is one, else spoken — then hang up. Nothing is recorded.
 * - `voicemail`: offer voicemail. The call is registered first, exactly as
 *   ringing registers a call that may time out into voicemail, because the
 *   voicemail callback attaches the message to that record.
 */
async function refuseLiveCall(
  c: Context<AppEnv>,
  adapter: TelephonyAdapter,
  action: OverLimitAction,
  call: RefusedCall,
): Promise<TelephonyResponse> {
  const services = c.get('services')
  switch (action) {
    case 'reject':
      return adapter.rejectCall()
    case 'message':
      return adapter.handleIncomingCall({
        callSid: call.callSid,
        callerNumber: call.callerNumber,
        voiceCaptchaEnabled: false,
        rateLimited: true,
        callerLanguage: call.callerLanguage,
        hotlineName: await hubGreetingName(services, call.hubId),
        // Hung up before anyone could answer, so never recorded.
        callRecordingEnabled: false,
        audioUrls: await audioUrlsFor(c, call.hubId),
        speechUrl: await speechUrlFor(c, adapter),
        hubId: call.hubId,
      })
    case 'voicemail': {
      await services.calls.addCall(call.hubId, {
        callId: call.callSid,
        callerNumberSealed: sealCallerNumber(call.callerNumber, call.callSid, c.env.SERVER_KEK),
        status: 'ringing',
      })
      const callSettings = await services.callSettings.getCallSettings(call.hubId)
      return adapter.handleVoicemail({
        callSid: call.callSid,
        callerLanguage: call.callerLanguage,
        callbackUrl: new URL(c.req.url).origin,
        audioUrls: await audioUrlsFor(c, call.hubId),
        speechUrl: await speechUrlFor(c, adapter),
        maxRecordingSeconds: callSettings.voicemailMaxSeconds,
        hubId: call.hubId,
      })
    }
  }
}

const telephony = new Hono<AppEnv>()

// Apply webhook auth middleware to all telephony webhook routes:
// - Content-Type enforcement (form-encoded or JSON depending on provider)
// The IP allowlist (TELEPHONY_WEBHOOK_IPS) is NOT applied here: validateWebhook
// applies it, because a refused source's signature is still evaluated to
// classify the refusal (#2330) — every route below goes through it.
// Replay protection is deliberately skipped here: it runs exactly once, in
// validateWebhook, AFTER the provider signature check. Running it in both
// places inserted the same nonce twice, so every webhook looked like a replay
// of itself and was swallowed with a 200 "OK" (#1036). Running it before the
// signature check would also let unsigned requests burn nonces.
telephony.use('*', webhookAuth({
  provider: 'telephony',
  allowedContentTypes: ['application/x-www-form-urlencoded', 'application/json'],
  skipReplay: true,
  skipIpAllowlist: true,
}))

/**
 * Resolve hub-scoped services and telephony adapter from a hub query param.
 */
async function getHubAdapter(env: Env, services: Services, hubId: string | undefined): Promise<TelephonyAdapter | null> {
  if (hubId) {
    return getHubTelephonyFromService(env, services.providerConfig, hubId)
  }
  return getTelephonyFromService(env, services.providerConfig)
}

/**
 * The hub whose OWN provider account delivered this call, or undefined when the
 * platform's did. `?hub=` is only a label on the URL; what makes it trustworthy
 * is that the webhook's signature was checked against that hub's own account. A
 * hub with no account of its own is served by the platform's, so naming it
 * proves nothing: such a call is the platform account's, and may reach only the
 * numbers instance authority set (`hub_numbers.scope`).
 */
async function hubOwnAccountDelivering(c: Context<AppEnv>, services: Services, namedHubId: string | undefined): Promise<string | undefined> {
  if (!namedHubId) return undefined
  const resolved = await resolveHubTelephony(c.env, services.providerConfig, namedHubId)
  return resolved?.source === 'hub' ? namedHubId : undefined
}

/**
 * The active hub that owns the number a call was placed to, or null when none
 * does. Only "no such hub" is null; any other failure is thrown, so a database
 * error is never mistaken for an unrouted number.
 */
async function hubForCalledNumber(services: Services, calledNumber: string | undefined, deliveredByHub: string | undefined): Promise<string | null> {
  if (!calledNumber) return null
  try {
    const { hub } = await services.hubs.getHubByPhone(calledNumber, deliveredByHub)
    return hub.id
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return null
    throw err
  }
}

/**
 * A call to a number no active hub owns is refused (#2460), the way a
 * messaging webhook that names no hub is (#2395). A call that belongs to no hub
 * has no one entitled to answer it, no admin who can read its record, and no
 * hub in which to file a note on it — accepting it is deciding all of that
 * silently. Refusing it is loud instead (rule V): an error log, a counter, and
 * a PLATFORM-scope `routing/unrouted_number` incident for the instance's
 * operators, since there is no hub to raise it in. Neither the caller's
 * number nor the dialled number is kept.
 */
async function signalUnroutedCall(services: Services, calledNumberPresent: boolean): Promise<void> {
  logger.error('Incoming call to a number no active hub owns — refused. Declare the number the provider delivers for the hub (PUT /api/provider-setup/numbers) (#2460, #1331)', {
    calledNumberPresent,
  })
  incCounter('llamenos_call_unrouted_total', { called_number: calledNumberPresent ? 'unmatched' : 'absent' })
  try {
    await services.incidents.signalPlatform('routing', 'unrouted_number')
  } catch (err) {
    logger.error('Could not record the unrouted-call incident — this refusal is visible in the log and metric only', { error: err })
  }
}

/** Why a mid-call webhook was refused. Metric and log only — the response never says. */
type CallHubRefusal = 'no_hub' | 'unknown_call' | 'other_hub' | 'no_call_id'

/**
 * The one door into every mid-call webhook route: the hub and the call it may
 * act on, or the refusal to return (#3362). `?hub=` is served only when it is
 * the hub the call is recorded for. The provider's signature over the URL is
 * not enough on its own: hubs sharing one provider account verify under the
 * same key, so a validly signed callback can name either.
 *
 * The call is the URL's `callSid`, or else the one the body names; a handler
 * acts on the `callSid` returned here and reads no other. Plivo's and
 * Bandwidth's authentication leaves the query out (#2627), so a body naming a
 * DIFFERENT call that the server knows is refused too. (A body id the server
 * does not know is another namespace — Vonage's recording callback names the
 * conversation, not the call leg.)
 *
 * A refusal is logged, counted, and raised as a `provider-auth` incident on the
 * call's recorded hub, or on the platform when nothing records the call. A call
 * leg is hung up; the recording status callback, which is no leg, gets a 403.
 */
async function webhookHub(
  c: Context<AppEnv>,
  route: string,
): Promise<{ hubId: string; callSid: string; adapter: TelephonyAdapter } | { refused: Response }> {
  const services = c.get('services')
  const url = new URL(c.req.url)
  const hubId = url.searchParams.get('hub') || undefined
  // The adapter validateWebhook checked the signature with.
  const adapter = (await getHubAdapter(c.env, services, hubId))!
  const inUrl = url.searchParams.get('callSid') || undefined
  // A body that does not parse names no call: with none in the URL either, the
  // call is unknown and the webhook is refused.
  const inBody = c.req.method === 'POST'
    ? await adapter.parseIncomingWebhook(c.req.raw.clone()).then((info) => info.callSid || undefined, () => undefined)
    : undefined
  const callSid = inUrl ?? inBody ?? ''
  const recordedHub = await services.calls.getHubIdForCall(callSid)
  // A body naming another recorded call contradicts the URL's.
  const bodyHub = inBody && inBody !== callSid ? await services.calls.getHubIdForCall(inBody) : null
  if (hubId && recordedHub === hubId && !bodyHub) return { hubId, callSid, adapter }

  // The call is unknown only when no call the request names is recorded: a
  // query a provider leaves unsigned must not turn a real call into an unknown
  // one (#2627).
  const knownHub = recordedHub ?? bodyHub
  const reason: CallHubRefusal = !hubId ? 'no_hub' : !knownHub ? 'unknown_call' : 'other_hub'
  logger.error(`Telephony webhook ${route} does not match the hub its call is recorded for — refused (#3362)`, { reason, callSid })
  incCounter('llamenos_telephony_call_hub_refused_total', { route, reason })
  await signalCallHubMismatch(services, knownHub)

  if (route !== '/voicemail-recording') return { refused: telephonyResponse(adapter.hangupResponse()) }
  // Audio of a call nobody accepted has no hub to be tracked in: it is not left
  // at the provider. A recorded call's audio is left to that hub's own callback.
  if (!knownHub) await deleteOrphanRecording(c, adapter, callSid)
  return { refused: forbidden(c) }
}

/** Never throws: the webhook is refused whether or not this is recorded. */
async function signalCallHubMismatch(services: Services, recordedHub: string | null): Promise<void> {
  try {
    const n = providerAuthMonitor.admitSignal(recordedHub ?? '', 'call_hub_mismatch')
    if (n === 0) return
    if (recordedHub) await services.incidents.signal(recordedHub, 'provider-auth', 'call_hub_mismatch', n)
    else await services.incidents.signalPlatform('provider-auth', 'call_hub_mismatch', n)
  } catch (err) {
    logger.error('Could not record a provider-auth incident', { kind: 'call_hub_mismatch', error: err })
  }
}

/** Every refusal reads the same — never reveal which check refused, or whether telephony is set up. */
function forbidden(c: Context<AppEnv>) {
  return c.json({ error: 'Forbidden' }, 403)
}

/** How a refused webhook is classified; each is a `provider-auth` incident kind. */
type ProviderAuthRejection =
  | 'ip_rejected'
  | 'signature_invalid'
  | 'own_account_signature_invalid'
  | 'provider_allowlist_stale'

/** Rejections an outsider can produce at will: `record`, escalated only by the traffic discriminator. */
const UNATTRIBUTED_REJECTIONS: ReadonlySet<ProviderAuthRejection> = new Set(['ip_rejected', 'signature_invalid'])

/**
 * The hub a refused webhook is about, determined before authentication: the
 * one its URL names (`?hub=`, or the call `/call-recording` refers to), or —
 * for `/incoming`, whose URL names none — the hub owning the number it was
 * placed to. Only a body already known to be within the limit is parsed.
 * Undefined when nothing resolves to an existing hub: that refusal is then the
 * instance-level counter's to report, and no hub is invented for it.
 */
async function rejectionHub(
  c: Context<AppEnv>,
  adapter: TelephonyAdapter,
  hubId: string | undefined,
  bodyBounded: boolean,
): Promise<string | undefined> {
  const services = c.get('services')
  try {
    if (hubId) {
      const { hub } = await services.hubs.getHub(hubId)
      return hub.id
    }
    if (!bodyBounded || !new URL(c.req.url).pathname.endsWith('/incoming')) return undefined
    const { calledNumber } = await adapter.parseIncomingWebhook(c.req.raw)
    if (!calledNumber) return undefined
    const { hub } = await services.hubs.getHubByPhone(calledNumber)
    return hub.id
  } catch {
    return undefined
  }
}

/**
 * Make a refused webhook visible to the hub's `provider-auth` holders (#2330,
 * rule V). The incident carries the kind and a count — never the source
 * address, the number or the provider's call id. An unattributed refusal
 * while the hub's accepted traffic has stopped also signals `traffic_stopped`.
 * Never throws: the request is refused whether or not this is recorded.
 */
async function signalProviderAuthRejection(
  c: Context<AppEnv>,
  adapter: TelephonyAdapter,
  hubId: string | undefined,
  kind: ProviderAuthRejection,
  bodyBounded: boolean,
): Promise<void> {
  try {
    const target = await rejectionHub(c, adapter, hubId, bodyBounded)
    if (!target) return
    const incidents = c.get('services').incidents
    const n = providerAuthMonitor.admitSignal(target, kind)
    if (n > 0) await incidents.signal(target, 'provider-auth', kind, n)
    if (UNATTRIBUTED_REJECTIONS.has(kind) && providerAuthMonitor.trafficStopped(target)) {
      const stopped = providerAuthMonitor.admitSignal(target, 'traffic_stopped')
      if (stopped > 0) await incidents.signal(target, 'provider-auth', 'traffic_stopped', stopped)
    }
  } catch (err) {
    logger.error('Could not record a provider-auth incident', { kind, error: err })
  }
}

/**
 * The hub whose provider credentials must vouch for a webhook — so a hub with
 * its own provider account has its webhooks checked against THAT account. The
 * same hub the route's handler then acts for, never a different one:
 *
 *  - `/call-recording`, `/user-answer` and `/call-status` carry no `?hub=`
 *    (CRIT-W1): their handlers resolve the hub from the call — through the
 *    leg's opaque call token (`/user-answer`, `/call-status`), or, for
 *    `/call-recording` alone, the parent call SID. Validation resolves it
 *    the same way. A `?hub=` on them is ignored, never preferred: the handler
 *    acts with the call's hub's adapter, so validating with any other hub's
 *    credentials would let one hub's account vouch for another hub's call
 *    (#2309). Before #1052 the token routes were validated with the PLATFORM
 *    adapter, so on a hub with its own account every answered leg and every
 *    status callback was refused — no call could be picked up.
 *  - every other route names its hub in `?hub=`. `/incoming` does when the
 *    hub's provider setup registered it (`buildProviderWebhookUrls`); without
 *    one it is validated with the platform account, which is what a number on
 *    the platform account is delivered through.
 *
 * Resolving the token is a read: it never consumes or claims it.
 */
/**
 * Query parameters that are safe to write to a log. An ALLOWLIST: a parameter
 * is shown by value only when named here, and every other is shown by name
 * alone — so `callToken` (a bearer credential for the leg's callbacks), the
 * `sig` tag and any parameter added later never reach the log (#2627).
 */
const LOGGABLE_QUERY_PARAMS = new Set(['hub', 'lang', 'forceLang', 'auto', 'round'])

/** The query as `name=value` for allowlisted names, `name=[redacted]` for the rest. */
function redactedQuery(params: URLSearchParams): string {
  return Array.from(params.entries())
    .map(([name, value]) => `${name}=${LOGGABLE_QUERY_PARAMS.has(name) ? value : '[redacted]'}`)
    .join('&')
}

async function validatingHub(services: Services, url: URL): Promise<string | undefined> {
  const path = url.pathname
  const fromCall = async (callSid: string | null) =>
    (callSid ? await services.calls.getHubIdForCall(callSid) : null) || undefined
  if (path.endsWith('/call-recording')) return fromCall(url.searchParams.get('parentCallSid'))
  if (path.endsWith('/user-answer') || path.endsWith('/call-status')) {
    // Exactly the handlers' resolution: the token's hub, and nothing else. A
    // leg with no usable token has no hub — never one guessed from a call SID
    // in the query string (#2627).
    const callToken = url.searchParams.get('callToken')
    const tokenData = callToken ? await services.calls.resolveCallToken(callToken) : null
    return tokenData?.hubId || undefined
  }
  return url.searchParams.get('hub') || undefined
}

/**
 * Webhook validation middleware — applied per-route to actual webhook endpoints.
 * NOT a wildcard `use('*')` because authenticated webrtcRoutes are mounted at the
 * same `/telephony` prefix and must not be intercepted by webhook signature checks.
 *
 * W05: Enforces signature validation, IP allowlist (opt-in), and replay protection.
 *
 * #2330: every refusal is classified and, when its hub resolves, made visible
 * as a `provider-auth` incident (services/provider-auth.ts explains the
 * attribution rules). The pre-auth work is bounded: a body over
 * WEBHOOK_BODY_LIMIT_BYTES is refused unread and unhashed, and a source the
 * allowlist refuses is hashed at most once a minute per /24 or /48.
 */
async function validateWebhook(c: Context<AppEnv>, next: Next) {
  const url = new URL(c.req.url)
  logger.debug('Webhook received', { method: c.req.method, path: url.pathname, query: redactedQuery(url.searchParams) })
  const env = c.env
  const services = c.get('services')

  const hubId = await validatingHub(services, url)
  const adapter = await getHubAdapter(env, services, hubId)

  // If no telephony provider is configured, reject with 403 — same as
  // signature validation failure. Never reveal whether telephony is set up.
  if (!adapter) {
    recordTelephonyWebhookRejection(c.req.raw, { reason: 'no_provider', providerAddressVerified: false })
    return forbidden(c)
  }

  // W05-H03: IP allowlist (opt-in via TELEPHONY_WEBHOOK_IPS env var).
  // `null` = no allowlist configured: there is no provider-IP evidence, so no
  // refusal can be attributed to our provider by IP (#2330 amendment 2).
  const cidrs = (env as unknown as Record<string, string | undefined>).TELEPHONY_WEBHOOK_IPS
  const cidrList = cidrs ? cidrs.split(',').map(s => s.trim()).filter(Boolean) : []
  const sourceIp = getClientIp(c.req.raw)
  const ipAllowed = cidrList.length > 0 ? !!sourceIp && isIpInCidrs(sourceIp, cidrList) : null

  if (ipAllowed === false) {
    // Refused whatever happens next. The signature is evaluated only to name
    // the cause — a VALID one means the allowlist is stale — and never changes
    // the answer. A source already refused this minute is refused unread.
    logger.warn('Telephony webhook IP not in allowlist')
    // The instance counter damps itself per source prefix and reads no body.
    recordTelephonyWebhookRejection(c.req.raw, { reason: 'ip_not_allowed', providerAddressVerified: false })
    if (!providerAuthMonitor.admit(sourceIp, 'ip')) return forbidden(c)
    const bounded = await bodyWithinLimit(c.req.raw)
    const signedByUs = bounded && await adapter.validateWebhook(c.req.raw)
    await signalProviderAuthRejection(c, adapter, hubId, signedByUs ? 'provider_allowlist_stale' : 'ip_rejected', bounded)
    return forbidden(c)
  }

  // From here the source is allowed (or no allowlist is configured) and the
  // signature IS the authentication — damping can gate only the counting.
  if (!(await bodyWithinLimit(c.req.raw))) {
    logger.warn(`Webhook body over the limit for ${url.pathname}`)
    // Refused unread, so its account id is unknown: unattributed.
    recordTelephonyWebhookRejection(c.req.raw, { reason: 'signature_invalid', providerAddressVerified: ipAllowed === true })
    if (providerAuthMonitor.admit(sourceIp, 'signature_invalid')) {
      await signalProviderAuthRejection(c, adapter, hubId, 'signature_invalid', false)
    }
    return forbidden(c)
  }

  // H05: Always validate webhook signatures — no localhost bypass
  const isValid = await adapter.validateWebhook(c.req.raw)
  if (!isValid) {
    logger.error(`Webhook signature FAILED for ${url.pathname}`)
    // Notify-level only as a conjunction: provider egress IP (allowlisted)
    // AND our account id (provider-populated) AND the bad signature. Read once,
    // for the hub's incident and the instance counter alike; classifying is
    // observability and must never turn this 403 into a 500.
    const providerAddressVerified = ipAllowed === true
    const ownAccount = providerAddressVerified &&
      (await adapter.webhookNamesOwnAccount?.(c.req.raw).catch(() => false)) === true
    recordTelephonyWebhookRejection(c.req.raw, { reason: 'signature_invalid', providerAddressVerified, namesOwnAccount: ownAccount })
    const kind = ownAccount ? 'own_account_signature_invalid' : 'signature_invalid'
    if (providerAuthMonitor.admit(sourceIp, kind)) {
      await signalProviderAuthRejection(c, adapter, hubId, kind, true)
    }
    return forbidden(c)
  }
  if (hubId) providerAuthMonitor.recordAccepted(hubId)

  // W05-H02: Replay protection — hash body to detect duplicate deliveries.
  // Returns idempotent 200 for replays (provider retries stop on 2xx).
  // Keyed on exactly what the provider's signature authenticates, never more:
  // Twilio and Plivo send byte-identical bodies for two genuinely separate
  // events on one call (two CAPTCHA timeouts, the same wrong answer twice),
  // told apart by Twilio's signed URL (its `round`) and Plivo's signed nonce.
  // Anything unsigned in the key would let a captured request be replayed with
  // that part changed.
  //
  // Everything from the replay claim onward is post-authentication. A thrown
  // replay/database error and a 5xx returned by the handler are therefore the
  // same operational signal, and each request must increment it exactly once.
  try {
    const isFirst = await checkWebhookReplay(getDb(), 'telephony', await adapter.webhookReplayKey(c.req.raw), 300)
    if (!isFirst) {
      logger.info('Telephony webhook replay detected, returning idempotent 200')
      return c.text('OK', 200)
    }

    await next()

    // A handler error that Hono has already turned into a response is counted here;
    // one that propagates is counted by the catch and rethrown for Hono to answer.
    if (c.res.status >= 500) recordTelephonyWebhookError()
  } catch (err) {
    recordTelephonyWebhookError()
    throw err
  }

  // The request is authenticated inside the block above (the provider's signature
  // checked out), so a 5xx is OUR fault answered to OUR provider: the provider
  // retries, then gives up. Counted here rather than from a router-wide wrapper so
  // that nothing an anonymous sender can do (every refusal above is 403/413) can
  // raise it. `HighErrorRate` cannot see this: it is instance-wide, and webhook
  // volume is dwarfed by admin traffic.
}

// --- Step 1: Incoming call -> hub lookup -> ban check -> language menu ---
telephony.post('/incoming',
  validateWebhook,
  describeRoute({
    tags: ['Telephony Webhooks'],
    summary: 'Incoming call — provider webhook (step 1)',
    description: 'Receives incoming call from telephony provider, resolves hub, checks ban list, returns TwiML language menu.',
    responses: {
      200: { description: 'TwiML response (application/xml)' },
      403: { description: 'Webhook signature invalid' },
    },
  }),
  async (c) => {
  const services = c.get('services')
  // The account that delivered (and, in validateWebhook, signed) this call: the
  // hub's own when its provider setup registered `?hub=`, else the platform's.
  const namedHubId = new URL(c.req.url).searchParams.get('hub') || undefined
  const deliveringAdapter = (await getHubAdapter(c.env, services, namedHubId))!
  const { callSid, callerNumber, calledNumber } = await deliveringAdapter.parseIncomingWebhook(c.req.raw)
  logger.info('Incoming call', { callSid })

  // A call with no id cannot be recorded for a hub, nor any later webhook
  // checked against one: it is refused unanswered, as an unrouted call is (#4135).
  if (!callSid) {
    logger.error('Incoming call names no call id — refused (#4135)')
    incCounter('llamenos_telephony_call_hub_refused_total', { route: '/incoming', reason: 'no_call_id' })
    return telephonyResponse(deliveringAdapter.rejectCall())
  }

  // The call belongs to the hub that owns the number it was placed to — and a
  // number no active hub owns is refused, unanswered and uncharged (#2460).
  // Nothing about the call is recorded: it has no hub to belong to.
  const hubId = await hubForCalledNumber(services, calledNumber, await hubOwnAccountDelivering(c, services, namedHubId))
  if (!hubId) {
    await signalUnroutedCall(services, !!calledNumber)
    return telephonyResponse(deliveringAdapter.rejectCall())
  }
  // A hub's account vouches for calls to that hub's number and to no other: one
  // hub's credentials must never deliver a call into another hub.
  if (namedHubId && namedHubId !== hubId) {
    logger.error('Incoming call names one hub but was placed to another hub\'s number — refused', { callSid })
    incCounter('llamenos_call_unrouted_total', { called_number: 'other_hub' })
    return telephonyResponse(deliveringAdapter.rejectCall())
  }
  logger.info('Resolved hub for incoming call', { hubId })
  // `/incoming` names no hub in its URL, so its accepted traffic is
  // attributed here (the provider-auth traffic discriminator, #2330).
  providerAuthMonitor.recordAccepted(hubId)

  // Use hub-scoped adapter for all subsequent operations
  const adapter = (await getHubTelephonyFromService(c.env, services.providerConfig, hubId)) ?? deliveringAdapter

  // #2309: the provider now keeps a log record of this call, naming the
  // caller's number. Where its API can delete one, it is tracked from the first
  // webhook — banned calls included — and deleted once the call has ended.
  if (adapter.deleteCallLog) {
    await services.providerRecordings.track({ hubId, callId: callSid, recordingSid: callSid, kind: 'call-log', adapter })
  }

  // The hub's own voice switch (#2384). Refused before anything rings or is
  // greeted; the caller's network is told the call was rejected (no answer, no
  // charge), and the refusal is signalled to the hub's incident panel. Calls
  // already in progress are not touched: only this first webhook decides.
  if (await refuseIfChannelDisabled(services, hubId, 'voice')) {
    return telephonyResponse(adapter.rejectCall())
  }

  const banned = await services.records.checkBan(callBanLookup(callerNumber, hubId, c.env.BAN_HASH_KEY))
  if (banned) {
    await signalSpam(services, hubId, 'ban_match')
    return telephonyResponse(adapter.rejectCall())
  }

  // The call is accepted for this hub: every later webhook about it must name
  // this hub (#3362). Recorded before the caller is given anything to answer.
  // A call id another hub already holds is never moved to this one: the
  // webhooks that follow are checked against the first hub, so this delivery is
  // refused here, and raised on the hub that holds the call (#4135).
  const accepted = await services.calls.recordCallHub(hubId, callSid)
  if (!accepted.recorded) {
    logger.error('Incoming call id is already recorded for another hub — refused (#4135)', { callSid })
    incCounter('llamenos_telephony_call_hub_refused_total', { route: '/incoming', reason: 'other_hub' })
    await signalCallHubMismatch(services, accepted.recordedHub)
    return telephonyResponse(adapter.rejectCall())
  }

  const { enabledLanguages } = await services.ivrSettings.getIvrLanguages(hubId)

  const response = await adapter.handleLanguageMenu({
    callSid,
    callerNumber,
    hotlineName: await hubGreetingName(services, hubId),
    enabledLanguages,
    hubId,
    speechUrl: await speechUrlFor(c, adapter),
  })
  return telephonyResponse(response)
})

// --- Step 2: Language selected -> spam check -> greeting + hold/captcha ---
telephony.post('/language-selected',
  validateWebhook,
  describeRoute({
    tags: ['Telephony Webhooks'],
    summary: 'Language digit collected — provider webhook (step 2)',
    description: 'Receives DTMF digit from language menu gather. Applies spam/captcha checks and returns TwiML greeting or hold.',
    responses: {
      200: { description: 'TwiML response (application/xml)' },
      403: { description: 'Webhook signature invalid' },
    },
  }),
  async (c) => {
  const url = new URL(c.req.url)
  const resolved = await webhookHub(c, '/language-selected')
  if ('refused' in resolved) return resolved.refused
  const { hubId, callSid, adapter } = resolved
  const services = c.get('services')
  const { callerNumber, digits } = await adapter.parseLanguageWebhook(c.req.raw)
  const isAuto = url.searchParams.get('auto') === '1'

  // Bans are enforced when the call is answered (/incoming), but a ban can be added
  // while the caller is still in the language menu. Re-check before greeting or
  // queueing so a newly banned caller never reaches a volunteer.
  if (await services.records.checkBan(callBanLookup(callerNumber, hubId, c.env.BAN_HASH_KEY))) {
    await signalSpam(services, hubId, 'ban_match')
    return telephonyResponse(adapter.rejectCall())
  }

  // Get hub's ordered language list for digit-to-language mapping
  const { enabledLanguages: hubLanguages } = await services.ivrSettings.getIvrLanguages(hubId)

  // Every source of the caller's language — forced, phone-prefix, digit —
  // resolves against what the provider answering this hub can actually speak
  // (#679). An unconfigured/unsupported provider has no catalog to check; the
  // sources are then taken in priority order as before.
  const forceLang = url.searchParams.get('forceLang')
  const digitLanguage = forceLang || isAuto ? undefined : languageFromDigit(digits, hubLanguages)
  const detectedLanguage = detectLanguageFromPhone(callerNumber)
  const candidates = forceLang ? [forceLang] : [digitLanguage, detectedLanguage]
  const catalogResolution = await services.ivrSettings.resolveIvrVoiceCatalog(hubId)
  if (catalogResolution.state === 'unsupported') {
    logger.warn('No IVR voice catalog for the configured telephony provider — caller language is not checked against what it can speak (#679)', {
      providerType: catalogResolution.providerType,
    })
  }
  const callerLanguage = catalogResolution.state === 'resolved'
    ? resolveCallerLanguage(candidates, hubLanguages, catalogResolution.catalog)
    : forceLang || (digitLanguage ?? detectedLanguage)

  // Spam settings and the per-caller rate-limit window are per hub: a caller
  // dialling hub A must not consume hub B's budget, and each hub's toggles
  // apply only to its own calls.
  const spamSettings = await services.spamSettings.getSpamSettings(hubId)

  let rateLimited = false
  if (spamSettings.rateLimitEnabled) {
    // Fails OPEN, like the tier middleware: the per-caller limit is spam
    // mitigation, and a rate-limit store that throws must not turn into a 500 that
    // drops a caller who may be in crisis. The failure is counted and alerted on
    // (`RateLimitFailingOpen`), never swallowed silently (#3511).
    try {
      const rlResult = await services.rateLimits.checkRateLimit({
        key: `phone:${hubId}:${callerRateLimitDigest(callerNumber)}`,
        maxPerMinute: spamSettings.maxCallsPerMinute,
      })
      rateLimited = rlResult.limited
    } catch (err) {
      logger.error('Per-caller rate limit check failed, admitting the caller', err, { callSid, hubId })
      recordRateLimitFailOpen('webhook')
    }
  }

  // Over the per-number limit: the hub's over-limit action, and an incident
  // so the people responsible see it happening. The per-minute verdict comes
  // from the rotating in-memory digest key above; nothing per-number is kept.
  if (rateLimited) {
    const action = spamSettings.overLimitAction
    incCounter('llamenos_call_over_limit_total', { action })
    await signalSpam(services, hubId, OVER_LIMIT_INCIDENT_KIND[action])
    return telephonyResponse(await refuseLiveCall(c, adapter, action, { callSid, callerNumber, callerLanguage, hubId }))
  }

  // Generate CAPTCHA digits server-side with CSPRNG and store them
  let captchaDigits: string | undefined
  if (spamSettings.voiceCaptchaEnabled) {
    const buf = new Uint8Array(2)
    crypto.getRandomValues(buf)
    captchaDigits = String(1000 + (((buf[0] << 8) | buf[1]) % 9000))
    // Store expected digits server-side (not in callback URL)
    await services.captcha.storeCaptcha({ callSid, expected: captchaDigits })
  }

  // #1505: whether this hub records answered calls. Read here so the greeting can
  // disclose it to the caller BEFORE they are connected — the same setting is read
  // again at /user-answer to decide whether to actually record, so a caller can
  // never be recorded on a call where they were not told.
  const { recordCalls } = await services.callSettings.getCallSettings(hubId)

  const audioUrls = await audioUrlsFor(c, hubId)
  const response = await adapter.handleIncomingCall({
    callSid,
    callerNumber,
    voiceCaptchaEnabled: spamSettings.voiceCaptchaEnabled,
    rateLimited: false,
    callerLanguage,
    hotlineName: await hubGreetingName(services, hubId),
    callRecordingEnabled: recordCalls === true,
    audioUrls,
    speechUrl: await speechUrlFor(c, adapter),
    captchaDigits,
    hubId,
  })

  if (!spamSettings.voiceCaptchaEnabled) {
    const origin = new URL(c.req.url).origin
    logger.info('Starting parallel ringing', { callSid, origin, hubId })
    backgroundTask(c, startParallelRinging(callSid, callerNumber, origin, c.env, services, hubId))
  }

  return telephonyResponse(response)
})

// --- Step 3: CAPTCHA response ---
telephony.post('/captcha',
  validateWebhook,
  describeRoute({
    tags: ['Telephony Webhooks'],
    summary: 'CAPTCHA digit response — provider webhook (step 3)',
    description: 'Receives the digits (none on a timeout) from the voice CAPTCHA gather. Classifies them against the server-stored challenge as pass, retry, repeat (star), fail or timeout; a pass is queued for a volunteer, retry and repeat challenge again, fail and timeout go to voicemail.',
    responses: {
      200: { description: 'TwiML response (application/xml)' },
      403: { description: 'Webhook signature invalid' },
    },
  }),
  async (c) => {
  const url = new URL(c.req.url)
  const resolved = await webhookHub(c, '/captcha')
  if ('refused' in resolved) return resolved.refused
  const { hubId, callSid, adapter } = resolved
  const services = c.get('services')
  const { digits, callerNumber } = await adapter.parseCaptchaWebhook(c.req.raw)
  const callerLang = url.searchParams.get('lang') || DEFAULT_LANGUAGE

  // A ban added while the caller was in the menu / CAPTCHA must still take effect.
  if (await services.records.checkBan(callBanLookup(callerNumber, hubId, c.env.BAN_HASH_KEY))) {
    await signalSpam(services, hubId, 'ban_match')
    return telephonyResponse(adapter.rejectCall())
  }

  // Classified server-side against the stored challenge (constant-time); the
  // adapter only renders the outcome. No digits = the gather timed out.
  const result = await services.captcha.submitCaptcha({ callSid, digits })
  incCounter('llamenos_voice_captcha_total', { outcome: result.outcome })
  const speechUrl = await speechUrlFor(c, adapter)

  switch (result.outcome) {
    case 'pass': {
      // Ringing starts on a pass and on nothing else.
      const origin = new URL(c.req.url).origin
      backgroundTask(c, startParallelRinging(callSid, callerNumber, origin, c.env, services, hubId))
      return telephonyResponse(await adapter.handleCaptchaResponse({
        outcome: 'pass', callSid, callerLanguage: callerLang, hubId, audioUrls: await audioUrlsFor(c, hubId), speechUrl,
      }))
    }
    case 'retry':
    case 'repeat':
      return telephonyResponse(await adapter.handleCaptchaResponse({
        outcome: result.outcome,
        digitsToSpeak: result.digitsToSpeak,
        round: result.round,
        callSid,
        callerLanguage: callerLang,
        hubId,
        audioUrls: await audioUrlsFor(c, hubId),
        speechUrl,
      }))
    case 'fail':
    case 'timeout':
      await signalSpam(services, hubId, result.outcome)
      return telephonyResponse(await refuseLiveCall(c, adapter, CAPTCHA_FAILED_ACTION, {
        callSid, callerNumber, callerLanguage: callerLang, hubId,
      }))
  }
})

// --- Step 4: User answered -> bridge via queue ---
telephony.post('/user-answer',
  validateWebhook,
  describeRoute({
    tags: ['Telephony Webhooks'],
    summary: 'Volunteer answered — provider webhook (step 4)',
    description: 'Provider calls this when a volunteer picks up. Resolves opaque call token, bridges caller ↔ volunteer, returns TwiML. A leg that did not win the call — machine-answered, lost the race, bad or expired token — gets TwiML that hangs it up.',
    responses: {
      200: { description: 'TwiML response (application/xml): the bridge, or a hang-up for a leg that did not win' },
    },
  }),
  async (c) => {
  const url = new URL(c.req.url)
  const services = c.get('services')

  // CRIT-W1: Hub resolved from the DB call record via the opaque token, not
  // from a URL param. This lookup is read-only: it only picks the adapter for
  // the hub. The answer is claimed below, and only for a leg that earned it.
  const callToken = url.searchParams.get('callToken') || ''
  const legToken = callToken ? await services.calls.resolveCallToken(callToken) : null
  const adapter = (await getHubAdapter(c.env, services, legToken?.hubId))!

  // Whoever picks up this leg is a live phone call, not an API client: every
  // refusal below answers with TwiML that ends the leg, never a JSON error the
  // provider would read out to them as "an application error has occurred".
  const refuseLeg = () => telephonyResponse(adapter.hangupResponse())

  const legInfo = await adapter.parseIncomingWebhook(c.req.raw.clone()).catch(() => undefined)

  // A carrier voicemail greeting, an answering machine or a fax "answers" a leg
  // just as a person does — and is usually the first to, when a volunteer's
  // phone is off or out of coverage. It must never claim the call: bridging the
  // caller into it records them on a mailbox outside E2EE, retention and
  // erasure, and cancels every volunteer who really is ringing. End this leg
  // and leave the call ringing for the others.
  if (legInfo?.answeredByMachine) {
    logger.warn('user-answer: leg answered by a machine — not claiming the call', {
      legSid: legInfo.callSid,
      parentCallSid: legToken?.callSid,
    })
    incCounter('llamenos_ring_leg_machine_answer_total')
    return refuseLeg()
  }

  // CRIT-W2: Claim the answer. Single-use is enforced by the atomic
  // ringing → in-progress transition on the call row, NOT by deleting the
  // token: the provider also sends this token to /call-status, and the
  // answered leg's later status callbacks (completed) still need it to find
  // their call.
  const tokenData = callToken ? await services.calls.answerCallWithToken(callToken) : null
  if (!tokenData) {
    // Invalid or expired token, another volunteer already won, or the caller is gone.
    logger.warn('user-answer: invalid, expired or already-used call token — hanging up the leg')
    return refuseLeg()
  }
  const { callSid: parentCallSid, volunteerPubkey: pubkey, hubId } = tokenData

  // Stop every other phone still ringing for this call. The winner's own leg
  // SID is needed so it is not cancelled with the losers; if the provider's
  // webhook does not yield one we cancel nothing (losers then ring out, but can
  // no longer win).
  const winnerLegSid = legInfo?.callSid
  if (winnerLegSid) {
    await cancelLosingLegs(c.env, services, hubId, parentCallSid, winnerLegSid)
  } else {
    logger.warn('user-answer: winner leg SID not in webhook — not cancelling other legs', { parentCallSid })
  }

  // Publish call answered event + presence update
  publishEvent(c.env, KIND_CALL_UPDATE, {
    type: 'call:update',
    callId: parentCallSid,
    status: 'in-progress',
  }, hubId)

  publishEvent(c.env, KIND_PRESENCE_UPDATE, {
    type: 'presence:summary',
    callId: parentCallSid,
  }, hubId)

  const origin = new URL(c.req.url).origin
  // #1505: provider-side recording is opt-in per hub and OFF by default. The
  // caller was told in the greeting (/language-selected reads the same setting),
  // so recording here without disclosure is not reachable.
  const { recordCalls } = await services.callSettings.getCallSettings(hubId)
  const response = await adapter.handleCallAnswered({
    parentCallSid,
    callbackUrl: origin,
    userPubkey: pubkey,
    hubId,
    recordCall: recordCalls === true,
  })

  // The audit log is the accountability record: it says a volunteer answered
  // only once the bridge instruction exists, never before it. Anything above
  // that throws leaves the call un-audited instead of audited-but-unbridged.
  await audit(services.audit, 'callAnswered', pubkey, {}, undefined, hubId)

  return telephonyResponse(response)
})

// --- Step 5: Call status callback ---
telephony.post('/call-status',
  validateWebhook,
  describeRoute({
    tags: ['Telephony Webhooks'],
    summary: 'Call status callback — provider webhook (step 5)',
    description: 'Receives call status updates (completed, no-answer, busy, failed) from telephony provider. Updates call records and publishes Nostr events.',
    responses: {
      200: { description: 'OK — status recorded' },
      403: { description: 'Webhook signature invalid' },
    },
  }),
  async (c) => {
  const url = new URL(c.req.url)
  const services = c.get('services')

  // CRIT-W2: Resolve volunteer pubkey from opaque call token. Read-only — the
  // provider sends pre-answer status events (initiated/ringing) to this route
  // with the same token /user-answer needs, so a status callback must never
  // consume it. The token lives until the call ends.
  // CRIT-W1 / #2627: the call, its hub and the leg's volunteer come from the
  // token, and from nothing else. A `parentCallSid` in the query is not read:
  // Plivo's signature leaves the query out and Bandwidth's Basic auth binds no
  // part of the request, so on those providers any query parameter is the
  // caller's to choose — and hubs sharing one provider account verify under
  // the same key, so a valid signature never says whose call this is.
  const callToken = url.searchParams.get('callToken') || ''
  const tokenData = callToken ? await services.calls.resolveCallToken(callToken) : null
  if (!tokenData) {
    // No usable token: the call has ended (its tokens are deleted with it), or
    // this was never a leg of ours. Either way there is no call to update, and
    // none is looked up from the URL. Answered 200 so the provider stops
    // retrying; nothing is read, written or published.
    logger.warn('Call status without a usable call token — ignored')
    return telephonyResponse((await getTelephonyFromService(c.env, services.providerConfig))!.emptyResponse())
  }
  const { callSid: parentCallSid, volunteerPubkey: pubkey, hubId } = tokenData
  const adapter = (await getHubAdapter(c.env, services, hubId))!
  const { status: callStatus } = await adapter.parseCallStatusWebhook(c.req.raw)

  logger.info('Call status update', { status: callStatus, parentCallSid, hubId })

  if (callStatus === 'completed' || callStatus === 'busy' || callStatus === 'no-answer' || callStatus === 'failed') {
    if (callStatus === 'completed') {
      const preCalls = await services.calls.getActiveCalls(hubId)
      const preCall = preCalls.find(call => call.callId === parentCallSid)
      logger.debug('Ending call', { parentCallSid, foundInActive: !!preCall })

      // A leg's `completed` only ends the call when that leg is the one that
      // answered it. Other volunteers' legs (cancelled once someone picked up)
      // carry the same call SID but must not end the bridged call.
      if (preCall && preCall.answeredBy !== pubkey) {
        logger.debug('Ignoring completed status from a leg that did not answer the call', { parentCallSid })
        return telephonyResponse(adapter.emptyResponse())
      }

      try {
        await services.calls.endCall(hubId, parentCallSid)
        logger.debug('Call end result', { parentCallSid, status: 200 })

        // Publish call completed event
        publishEvent(c.env, KIND_CALL_UPDATE, {
          type: 'call:update',
          callId: parentCallSid,
          status: 'completed',
        }, hubId)

        const duration = preCall
          ? Math.floor((Date.now() - new Date(preCall.startedAt).getTime()) / 1000)
          : undefined
        await audit(services.audit, 'callEnded', pubkey, {
          duration,
        }, undefined, hubId)
      } catch {
        logger.debug('Call end result', { parentCallSid, status: 404 })
        // Already ended by /call-recording
      }
    }
  }

  return telephonyResponse(adapter.emptyResponse())
})

// --- Step 6: Wait music for queued callers ---
telephony.all('/wait-music', validateWebhook, async (c) => {
  const url = new URL(c.req.url)
  const resolved = await webhookHub(c, '/wait-music')
  if ('refused' in resolved) return resolved.refused
  const { hubId, callSid, adapter } = resolved
  const services = c.get('services')
  const lang = url.searchParams.get('lang') || DEFAULT_LANGUAGE
  const queueTime = c.req.method === 'POST'
    ? (await adapter.parseQueueWaitWebhook(c.req.raw)).queueTime
    : 0
  const audioUrls = await audioUrlsFor(c, hubId)
  const callSettings = await services.callSettings.getCallSettings(hubId)
  const response = await adapter.handleWaitMusic(
    lang,
    audioUrls,
    queueTime,
    callSettings.queueTimeoutSeconds,
    await speechUrlFor(c, adapter),
    { callSid, hubId },
  )
  return telephonyResponse(response)
})

// --- Step 7: Queue exit -> voicemail if no one answered ---
telephony.post('/queue-exit', validateWebhook, async (c) => {
  const url = new URL(c.req.url)
  const resolved = await webhookHub(c, '/queue-exit')
  if ('refused' in resolved) return resolved.refused
  const { hubId, callSid, adapter } = resolved
  const services = c.get('services')
  const { result: queueResult } = await adapter.parseQueueExitWebhook(c.req.raw)
  const lang = url.searchParams.get('lang') || DEFAULT_LANGUAGE

  // The caller has left the queue — hung up, or is being sent to voicemail — so
  // nobody can be bridged to them any more. Stop every volunteer leg still
  // ringing for them (#1052): left alone, each rang out its full timeout for a
  // caller who was gone, and a volunteer who picked one up claimed a call with
  // no one on it. Read before the call ends, which deletes the recorded legs.
  // ('bridged' means a volunteer answered, and that answer already cancelled the others.)
  //
  // A caller sent to voicemail also stops being answerable (#2753): the call row
  // leaves `ringing` BEFORE the legs are cancelled, so a pickup racing the cancel —
  // a phone leg already answered, or an in-app answer, which no cancel can stop —
  // finds nothing to claim. Clients are told it stopped ringing with the terminal
  // `unanswered` status; the recording's own `voicemail:new` follows later.
  if (queueResult === 'leave' || queueResult === 'queue-full' || queueResult === 'error') {
    if (await services.calls.markLeftQueue(hubId, callSid)) {
      publishEvent(c.env, KIND_CALL_UPDATE, {
        type: 'call:update',
        callId: callSid,
        status: 'unanswered',
      }, hubId)
    }
  }
  if (queueResult !== 'bridged') await cancelLosingLegs(c.env, services, hubId, callSid)

  if (queueResult === 'hangup') {
    // Caller hung up while in queue — end the call as unanswered
    try {
      await services.calls.endCall(hubId, callSid)
    } catch (err) {
      // 404 = already ended. Anything else is a real failure and must not be swallowed.
      if (err instanceof ServiceError && err.status === 404) {
        logger.warn('Queue hangup for a call with no active record', { callSid, hubId })
      } else {
        throw err
      }
    }
    await audit(services.audit, 'callMissed', 'system', { callSid }, undefined, hubId)
    return telephonyResponse(adapter.emptyResponse())
  }

  if (queueResult === 'leave' || queueResult === 'queue-full' || queueResult === 'error') {
    const audioUrls = await audioUrlsFor(c, hubId)
    const origin = new URL(c.req.url).origin
    const callSettings = await services.callSettings.getCallSettings(hubId)
    const response = await adapter.handleVoicemail({
      callSid,
      callerLanguage: lang,
      callbackUrl: origin,
      audioUrls,
      speechUrl: await speechUrlFor(c, adapter),
      maxRecordingSeconds: callSettings.voicemailMaxSeconds,
      hubId,
    })
    return telephonyResponse(response)
  }

  return telephonyResponse(adapter.emptyResponse())
})

// --- Step 8: Voicemail recording complete ---
telephony.post('/voicemail-complete', validateWebhook, async (c) => {
  const url = new URL(c.req.url)
  const resolved = await webhookHub(c, '/voicemail-complete')
  if ('refused' in resolved) return resolved.refused
  const { adapter } = resolved
  const lang = url.searchParams.get('lang') || DEFAULT_LANGUAGE
  return telephonyResponse(adapter.handleVoicemailComplete(lang, await speechUrlFor(c, adapter)))
})

/**
 * A recording callback for a call we have no record of. Every call we accept
 * belongs to a hub and is recorded at /incoming (#2460, #3362), so this is
 * not one of ours — but the provider may still hold its audio, and with no
 * hub there is no ledger to track it on. It is deleted at the provider now,
 * and the outcome is logged and counted either way: caller audio is never
 * left behind silently.
 */
async function deleteOrphanRecording(c: Context<AppEnv>, adapter: TelephonyAdapter, callSid: string): Promise<void> {
  const { status, recordingSid } = await adapter.parseRecordingWebhook(c.req.raw)
  logger.error('Call recording for a call with no record — it belongs to no hub (#2460)', { callSid, status })
  if (status !== 'completed') return
  if (!recordingSid) {
    incCounter('llamenos_orphan_call_recording_total', { outcome: 'unaddressable' })
    logger.error('Orphan call recording carries no handle — it cannot be deleted at the provider', { callSid })
    return
  }
  try {
    await adapter.deleteRecording(recordingSid)
    incCounter('llamenos_orphan_call_recording_total', { outcome: 'deleted' })
  } catch (err) {
    incCounter('llamenos_orphan_call_recording_total', { outcome: 'kept' })
    logger.error('Orphan call recording could not be deleted at the provider', { callSid, error: err })
  }
}

// --- Step 9: Call recording status callback (bridged call recording) ---
telephony.post('/call-recording', validateWebhook, async (c) => {
  const url = new URL(c.req.url)
  const services = c.get('services')

  // CRIT-W1: Hub resolved from DB call record, not from URL param
  // CRIT-W2: Pubkey resolved from active call record (answeredBy), not URL param
  const parentCallSid = url.searchParams.get('parentCallSid') || ''
  const hubId = await services.calls.getHubIdForCall(parentCallSid)
  if (!hubId) {
    const platform = (await getTelephonyFromService(c.env, services.providerConfig))!
    await deleteOrphanRecording(c, platform, parentCallSid)
    return telephonyResponse(platform.emptyResponse())
  }
  const adapter = (await getHubAdapter(c.env, services, hubId))!
  const { status: recordingStatus, recordingSid, callSid: webhookCallSid } = await adapter.parseRecordingWebhook(c.req.raw)

  if (recordingStatus === 'completed') {
    // #2297/#2309: the provider now holds this call's audio. It is tracked
    // until the provider confirms deleting it — once our own sealed copy is
    // made (below), or by the call record's retention purge or a hub shred —
    // tracked first, before anything below can throw. Without a handle it is tracked
    // as unaddressable residue: the audio exists either way, and an untracked
    // recording is indistinguishable from one that was never made.
    const callId = parentCallSid || webhookCallSid || ''
    if (recordingSid) {
      await services.providerRecordings.track({ hubId, callId, recordingSid, kind: 'call', adapter })
    } else {
      await services.providerRecordings.trackUnaddressable({ hubId, callId, kind: 'call', adapter })
    }
  }

  if (recordingStatus === 'completed' && parentCallSid) {
    // Get call info before ending (for audit); also resolves pubkey via answeredBy
    const activeCallsList = await services.calls.getActiveCalls(hubId)
    const callRecord = activeCallsList.find(call => call.callId === parentCallSid)
    const pubkey = callRecord?.answeredBy ?? ''

    // Recording completed means the bridge ended — end the call
    // (safety net in case /call-status doesn't fire)
    try {
      await services.calls.endCall(hubId, parentCallSid)
      logger.info('Call recording completed', { parentCallSid, endStatus: 200 })

      if (pubkey) {
        await audit(services.audit, 'callEnded', pubkey, {}, undefined, hubId)
      }
    } catch {
      logger.info('Call recording completed', { parentCallSid, endStatus: 404 })
    }

    if (recordingSid) {
      // #2309: tracked above, before anything could throw. Now copied into our
      // own sealed storage (the playback source), deleted at the provider, and
      // transcribed from our copy. A copy or deletion failure is kept on the
      // ledger and retried by the sweep.
      backgroundTask(c, processCallRecording({
        env: c.env,
        services,
        adapter,
        hubId,
        callSid: parentCallSid,
        recordingSid,
        answeredBy: pubkey,
      }).then((outcome) => {
        if (outcome.providerCopy === 'kept') {
          logger.error('Call recording left at the provider: will be retried', { parentCallSid, error: outcome.error })
        }
      }))
    }
  }

  return telephonyResponse(adapter.emptyResponse())
})

// --- Step 10: Voicemail recording status callback ---
telephony.post('/voicemail-recording', validateWebhook, async (c) => {
  const resolved = await webhookHub(c, '/voicemail-recording')
  if ('refused' in resolved) return resolved.refused
  const { hubId, callSid, adapter } = resolved
  const services = c.get('services')
  const { status: recordingStatus, recordingSid } = await adapter.parseRecordingWebhook(c.req.raw)

  if (recordingStatus === 'completed') {
    // #2297: tracked before anything else — markVoicemail below throws for an
    // unknown call, and the provider holds the audio regardless. Tracked
    // synchronously so the handle survives even if the background task does
    // not; the sweep worker finishes a deletion that failed here. Without a
    // handle the recording cannot be fetched or deleted, so it is tracked as
    // unaddressable residue rather than lost.
    if (recordingSid) {
      await services.providerRecordings.track({ hubId, callId: callSid, recordingSid, kind: 'voicemail', adapter })
    } else {
      await services.providerRecordings.trackUnaddressable({ hubId, callId: callSid, kind: 'voicemail', adapter })
    }

    // Throws 404 if there is no call record at all — that would mean a message was left
    // for a call the hotline never recorded, which must be loud, not silent (#1043).
    await services.calls.markVoicemail(hubId, callSid)

    // The caller has left a message and is done: close the call so it lands in history as
    // `unanswered` with hasVoicemail=true. (No-op if the caller's leg already ended it.)
    try {
      await services.calls.endCall(hubId, callSid)
    } catch (err) {
      if (!(err instanceof ServiceError && err.status === 404)) throw err
    }

    // Publish voicemail event
    publishEvent(c.env, KIND_CALL_VOICEMAIL, {
      type: 'voicemail:new',
      callId: callSid,
    }, hubId)

    await audit(services.audit, 'voicemailReceived', 'system', { callSid }, { request: c.req.raw, hmacSecret: c.env.HMAC_SECRET }, hubId)

    if (recordingSid) {
      // #2297: fetch, transcribe if enabled, then delete the provider's copy.
      backgroundTask(c, processVoicemailRecording({
        env: c.env,
        services,
        adapter,
        hubId,
        callSid,
        recordingSid,
      }).then((outcome) => {
        if (outcome.recordingDeletion === 'failed') {
          logger.error('Voicemail left at the provider: deletion failed, will be retried', { callSid, error: outcome.error })
        }
      }))
    }
  }

  return telephonyResponse(adapter.emptyResponse())
})

export default telephony
