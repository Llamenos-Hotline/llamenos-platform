import { createHmac, timingSafeEqual } from 'node:crypto'
import { safeFetch } from '../lib/safe-fetch'
import { createLogger } from '../lib/logger'
import type {
  TelephonyAdapter,
  ProviderCallState,
  IncomingCallParams,
  CaptchaResponseParams,
  CallAnsweredParams,
  LanguageMenuParams,
  RingVolunteersParams,
  VoicemailParams,
  TelephonyResponse,
  AudioUrlMap,
  WebhookCallInfo,
  WebhookDigits,
  WebhookCallStatus,
  WebhookQueueResult,
  WebhookQueueWait,
  WebhookRecordingStatus,
  RecordingPostureContext,
} from './adapter'
import {
  ProviderCallStateError,
  ProviderRecordingDeleteError,
  assertRecordingDeleted,
  parseProviderTime,
  readCallStateBody,
  refuseCallStateResponse,
  collectRingResults,
  combineReadings,
  enforcementFailed,
  inventoryReading,
  unreadable,
} from './adapter'
import type {
  ProviderRecordingPosture,
  ProviderRetentionStatement,
  ProviderSettingEnforcement,
  ProviderSettingReading,
} from '@protocol/schemas/settings'
import { getPrompt, getVoicemailThanks } from '@shared/voice-prompts'
import { IvrVoiceCatalog, buildIvrLanguageMenu } from './ivr-menu'
import { holdMusicUrl } from './hold-music'
import { isMachineAnsweredBy } from './twilio'

const TELNYX_API_BASE = 'https://api.telnyx.com/v2'

/** A recording resource from GET /v2/recordings/{id}. */
interface TelnyxRecording {
  id: string
  created_at?: string
  download_urls?: { mp3?: string; wav?: string }
}

/** A Telnyx TeXML `<Say>` voice: the Polly voice id, plus the locale it speaks. */
interface TelnyxVoice {
  voice: string
  language: string
}

/**
 * Telnyx TTS voices (AWS Polly via Telnyx) — the explicit, ordered list of
 * locales Telnyx has a voice for. Absent locales are never offered in the IVR menu.
 * `voice` is the `<Say voice>` value in Telnyx's direct Polly notation.
 */
export const TELNYX_VOICES = new IvrVoiceCatalog<TelnyxVoice>('telnyx', [
  ['en', { voice: 'AWS.Polly.Joanna-Neural', language: 'en-US' }],
  ['es', { voice: 'AWS.Polly.Lupe-Neural', language: 'es-US' }],
  ['zh', { voice: 'AWS.Polly.Zhiyu-Neural', language: 'cmn-CN' }],
  ['ar', { voice: 'AWS.Polly.Zeina', language: 'arb' }],
  ['fr', { voice: 'AWS.Polly.Lea-Neural', language: 'fr-FR' }],
  ['ko', { voice: 'AWS.Polly.Seoyeon-Neural', language: 'ko-KR' }],
  ['ru', { voice: 'AWS.Polly.Tatyana', language: 'ru-RU' }],
  ['hi', { voice: 'AWS.Polly.Kajal-Neural', language: 'hi-IN' }],
  ['pt', { voice: 'AWS.Polly.Camila-Neural', language: 'pt-BR' }],
  ['de', { voice: 'AWS.Polly.Vicki-Neural', language: 'de-DE' }],
])

/** Escape XML special characters for safe TeXML embedding */
function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** `<Say>` in the locale's Telnyx voice */
function say(lang: string, text: string): string {
  const { voice, language } = TELNYX_VOICES.voiceForPrompt(lang)
  return `<Say voice="${voice}" language="${language}">${escapeXml(text)}</Say>`
}

/** Generate TeXML: `<Play>` if custom audio exists, `<Say>` fallback. Uploaded audio always wins (#1350). */
function sayOrPlay(promptKey: string, lang: string, audioUrls?: AudioUrlMap, text?: string): string {
  const audioUrl = audioUrls?.[`${promptKey}:${lang}`]
  if (audioUrl) return `<Play>${escapeXml(audioUrl)}</Play>`
  return say(lang, text ?? getPrompt(promptKey, lang))
}

/** The query parameter that carries a callback URL's authentication tag. */
const CALLBACK_TAG_PARAM = 'sig'

/** Domain separation for the callback-URL MAC key: nothing else is ever MACed under it. */
const CALLBACK_KEY_CONTEXT = 'llamenos/telnyx-texml-callback-url/v1'

/** A callback's route: the last segment of `/api/telephony/<route>`. */
function routeOf(pathname: string): string {
  return pathname.replace(/\/+$/, '').split('/').pop() ?? ''
}

/**
 * The exact bytes a callback URL's tag covers: the route and EVERY query
 * parameter but the tag itself, as decoded pairs in a fixed order, each side
 * percent-encoded so no value can masquerade as a separator. A repeated
 * parameter is covered too — appending one changes the string.
 */
function callbackTagInput(route: string, params: URLSearchParams): string {
  const pairs = [...params.entries()]
    .filter(([key]) => key !== CALLBACK_TAG_PARAM)
    .sort(([ka, va], [kb, vb]) => (ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  return `${route}\n${pairs.join('&')}`
}

/**
 * Thin wrapper around the Telnyx v2 REST API: the TeXML call-creation endpoint,
 * call hangup, recordings, and the account's webhook-signing public key.
 */
class TelnyxApiClient {
  private apiKey: string
  private cachedPublicKey: string | null = null

  constructor(apiKey: string) {
    this.apiKey = apiKey
  }

  /** End a call leg. A TeXML `CallSid` is the leg's call control id, which this endpoint takes. */
  async hangup(callSid: string): Promise<void> {
    const url = `${TELNYX_API_BASE}/calls/${encodeURIComponent(callSid)}/actions/hangup`
    const res = await safeFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })

    if (!res.ok) {
      const errorText = await res.text().catch(() => 'unknown error')
      throw new Error(`Telnyx API error (hangup): ${res.status} ${errorText}`)
    }
  }

  /**
   * Place an outbound call through the TeXML application (connection-scoped
   * endpoint, so no account id is needed). Telnyx fetches the call's
   * instructions from `Url` once the callee answers — NOT on every call event —
   * and reports progress to `StatusCallback`.
   */
  async createTexmlCall(connectionId: string, params: {
    To: string
    From: string
    Url: string
    StatusCallback: string
    Timeout: number
    MachineDetection: 'Enable'
  }): Promise<string> {
    const res = await safeFetch(`${TELNYX_API_BASE}/texml/calls/${encodeURIComponent(connectionId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...params,
        Method: 'POST',
        StatusCallbackMethod: 'POST',
        StatusCallbackEvent: 'initiated ringing answered completed',
      }),
    })

    if (!res.ok) {
      const errorText = await res.text().catch(() => 'unknown error')
      throw new Error(`Telnyx API error (createTexmlCall): ${res.status} ${errorText}`)
    }

    const data = await res.json() as { call_sid?: string }
    if (!data.call_sid) throw new Error('Telnyx API error (createTexmlCall): the response carried no call_sid')
    return data.call_sid
  }

  async getRecording(url: string): Promise<ArrayBuffer> {
    const res = await safeFetch(url, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      timeoutMs: 60_000,
    })
    if (!res.ok) {
      throw new Error(`Telnyx API error (getRecording): ${res.status}`)
    }
    return res.arrayBuffer()
  }

  /** An authenticated request against the v2 REST API. Network failures reject. */
  async api(method: 'GET' | 'DELETE' | 'PATCH', path: string, body?: unknown): Promise<Response> {
    return safeFetch(`${TELNYX_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  async getPublicKey(): Promise<string> {
    const url = `${TELNYX_API_BASE}/public_key`
    const res = await safeFetch(url, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    })
    if (!res.ok) {
      throw new Error(`Telnyx API error (getPublicKey): ${res.status}`)
    }
    const data = await res.json() as { data: { public_key: string } }
    return data.data.public_key
  }

  async verifyWebhookSignature(signature: string, timestamp: string, rawBody: string): Promise<boolean> {
    if (!this.cachedPublicKey) {
      this.cachedPublicKey = await this.getPublicKey()
    }

    const signingPayload = `${timestamp}|${rawBody}`
    const pubKeyBytes = Uint8Array.from(atob(this.cachedPublicKey), (c) => c.charCodeAt(0))
    const sigBytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0))
    const payloadBytes = new TextEncoder().encode(signingPayload)

    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      pubKeyBytes,
      { name: 'Ed25519' },
      false,
      ['verify'],
    )
    return crypto.subtle.verify('Ed25519', cryptoKey, sigBytes, payloadBytes)
  }
}

/** Telnyx's `CallStatus` / `DialCallStatus` values, normalised. */
const CALL_STATUS_MAP: Record<string, WebhookCallStatus['status']> = {
  initiated: 'initiated',
  queued: 'initiated',
  ringing: 'ringing',
  'in-progress': 'answered',
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no-answer',
  failed: 'failed',
  canceled: 'failed',
}

/** `QueueResult` of an `<Enqueue action>` request, normalised. */
const QUEUE_RESULT_MAP: Record<string, WebhookQueueResult['result']> = {
  leave: 'leave',
  'queue-full': 'queue-full',
  error: 'error',
  bridged: 'bridged',
  hangup: 'hangup',
}

const logger = createLogger('telephony.telnyx')

/**
 * TelnyxAdapter — Telnyx TeXML application implementation.
 *
 * TeXML is Telnyx's TwiML-compatible model: every IVR step is a TeXML document
 * returned from a webhook, and each step names the URL of the next one
 * (`<Gather action>`, `<Redirect>`, `<Enqueue action>`, `<Record action>`). The
 * route a callback reaches therefore says which step it belongs to, which is
 * what the Call Control event model could not do (#2305). REST is used only to
 * place a volunteer's ring leg, to end a leg, and for recordings.
 */
export class TelnyxAdapter implements TelephonyAdapter {
  private client: TelnyxApiClient
  private connectionId: string
  private phoneNumber: string
  private webhookBaseUrl: string
  /** MAC key for the callback URLs this adapter writes — derived from the API key, so it is the account's and never leaves this server. */
  private callbackKey: Buffer

  /**
   * `connectionId` is the TeXML application's id. `webhookBaseUrl` is the
   * public origin Telnyx reaches this server on; callback URLs inside TeXML
   * documents are absolute when it is set.
   */
  constructor(apiKey: string, connectionId: string, phoneNumber: string, webhookBaseUrl = '') {
    this.client = new TelnyxApiClient(apiKey)
    this.callbackKey = createHmac('sha256', apiKey).update(CALLBACK_KEY_CONTEXT).digest()
    this.connectionId = connectionId
    this.phoneNumber = phoneNumber
    this.webhookBaseUrl = webhookBaseUrl.replace(/\/+$/, '')
  }

  private callbackTag(route: string, params: URLSearchParams): string {
    return createHmac('sha256', this.callbackKey).update(callbackTagInput(route, params)).digest('base64url')
  }

  /**
   * The URL of one of this server's telephony webhooks, at `base` (or, with
   * none configured, root-relative), carrying `params` and a tag over them.
   *
   * Telnyx signs the request BODY and nothing else, so everything in this URL —
   * the hub a callback is for, the call it is about, the leg token — arrives
   * outside the signature, and a captured genuine callback could be re-sent with
   * any of it changed. The tag closes that: `validateWebhook` refuses a callback
   * whose route or parameters are not exactly what was written here. Parameters
   * left `undefined` are omitted (and so cannot be added later).
   */
  private callbackUrl(base: string, route: string, params: Record<string, string | number | undefined> = {}): string {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value))
    }
    query.set(CALLBACK_TAG_PARAM, this.callbackTag(route, query))
    return `${base}/api/telephony/${route}?${query.toString()}`
  }

  /** `callbackUrl` at the configured public origin, XML-escaped for a TeXML attribute or text node. */
  private hook(route: string, params: Record<string, string | number | undefined> = {}): string {
    return escapeXml(this.callbackUrl(this.webhookBaseUrl, route, params))
  }

  // --- IVR Methods ---

  async handleLanguageMenu(params: LanguageMenuParams): Promise<TelephonyResponse> {
    const menu = buildIvrLanguageMenu(params.enabledLanguages, TELNYX_VOICES)
    if (menu.kind === 'single') {
      return this.texml(`
        <Response>
          <Redirect method="POST">${this.hook('language-selected', { auto: 1, forceLang: menu.language, hub: params.hubId })}</Redirect>
        </Response>
      `)
    }

    const sayElements = menu.options
      .map(o => `<Say voice="${o.voice.voice}" language="${o.voice.language}">${escapeXml(o.prompt)}</Say>`)
      .join('\n          ')

    return this.texml(`
      <Response>
        <Gather numDigits="1" action="${this.hook('language-selected', { hub: params.hubId })}" timeout="8">
          ${sayElements}
        </Gather>
        <Redirect method="POST">${this.hook('language-selected', { auto: 1, hub: params.hubId })}</Redirect>
      </Response>
    `)
  }

  async handleIncomingCall(params: IncomingCallParams): Promise<TelephonyResponse> {
    const lang = params.callerLanguage
    const greetingText = getPrompt('greeting', lang).replace('{name}', params.hotlineName)
    const greetingTexml = sayOrPlay('greeting', lang, params.audioUrls, greetingText)
    // #1505: disclose provider-side recording before the caller can be connected.
    // Not spoken on the rate-limited path below — that call is hung up, never recorded.
    const noticeTexml = params.callRecordingEnabled
      ? sayOrPlay('recordingNotice', lang, params.audioUrls)
      : ''

    if (params.rateLimited) {
      const rateLimitTexml = sayOrPlay('rateLimited', lang, params.audioUrls)
      return this.texml(`
        <Response>
          ${greetingTexml}
          ${rateLimitTexml}
          <Hangup/>
        </Response>
      `)
    }

    if (params.voiceCaptchaEnabled && params.captchaDigits) {
      const captchaTexml = sayOrPlay('captchaPrompt', lang, params.audioUrls)
      return this.texml(`
        <Response>
          ${this.captchaChallenge(params.callSid, lang, params.hubId, params.captchaDigits, greetingTexml + noticeTexml + captchaTexml, 0)}
        </Response>
      `)
    }

    const holdTexml = sayOrPlay('pleaseHold', lang, params.audioUrls)
    return this.texml(`
      <Response>
        ${greetingTexml}
        ${noticeTexml}
        ${holdTexml}
        ${this.enqueue(params.callSid, lang, params.hubId)}
      </Response>
    `)
  }

  async handleCaptchaResponse(params: CaptchaResponseParams): Promise<TelephonyResponse> {
    const lang = params.callerLanguage

    if (params.outcome === 'pass') {
      return this.texml(`
        <Response>
          ${say(lang, getPrompt('captchaSuccess', lang))}
          ${this.enqueue(params.callSid, lang, params.hubId)}
        </Response>
      `)
    }

    const lead = params.outcome === 'retry'
      ? sayOrPlay('captchaRetry', lang)
      : sayOrPlay('captchaPrompt', lang, params.audioUrls)
    return this.texml(`
      <Response>
        ${this.captchaChallenge(params.callSid, lang, params.hubId, params.digitsToSpeak, lead, params.round)}
      </Response>
    `)
  }

  /**
   * Put the caller in the queue named for their call. Hold music and the wait
   * message come from `/wait-music` (re-requested by Telnyx each time the wait
   * document finishes); `/queue-exit` runs when the caller leaves the queue.
   */
  private enqueue(callSid: string, lang: string, hubId: string | undefined): string {
    return `<Enqueue waitUrl="${this.hook('wait-music', { callSid, lang, hub: hubId })}" waitUrlMethod="POST" action="${this.hook('queue-exit', { callSid, lang, hub: hubId })}" method="POST">${escapeXml(callSid)}</Enqueue>`
  }

  /**
   * One CAPTCHA challenge: `lead`, the digits, the star hint, then a gather for
   * the answer. A gather that hears nothing falls through to the `<Redirect>`
   * to the same route, so the server learns of the timeout as a submission with
   * no digits and counts it.
   */
  private captchaChallenge(callSid: string, lang: string, hubId: string | undefined, digits: string, lead: string, round: number): string {
    const action = this.hook('captcha', { callSid, lang, round, hub: hubId })
    return `
          <Gather numDigits="4" validDigits="0123456789*" action="${action}" timeout="10">
            ${lead}
            ${say(lang, `${digits.split('').join(', ')}.`)}
            ${sayOrPlay('captchaRepeatHint', lang)}
          </Gather>
          <Redirect method="POST">${action}</Redirect>`
  }

  async handleCallAnswered(params: CallAnsweredParams): Promise<TelephonyResponse> {
    // CRIT-W1: Hub and pubkey are resolved from DB in /call-recording — no URL params needed
    // #1505: no recording attributes at all unless this hub opted in. An absent
    // `record` attribute means Telnyx never writes the audio to disk.
    // Telnyx documents `<Dial record>` for the Number and Sip nouns only; a
    // queue bridge is not on that list, so say so each time it is asked for.
    if (params.recordCall) {
      logger.warn('Call recording requested on a <Dial><Queue> bridge, which Telnyx does not list as recordable — the recording may not be made')
    }
    const recordAttrs = params.recordCall
      ? ` record="record-from-answer" recordingStatusCallback="${escapeXml(this.callbackUrl(params.callbackUrl, 'call-recording', { parentCallSid: params.parentCallSid }))}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"`
      : ''
    return this.texml(`
      <Response>
        <Dial${recordAttrs}>
          <Queue>${escapeXml(params.parentCallSid)}</Queue>
        </Dial>
      </Response>
    `)
  }

  async handleVoicemail(params: VoicemailParams): Promise<TelephonyResponse> {
    const lang = params.callerLanguage
    const voicemailTexml = sayOrPlay('voicemailPrompt', lang, params.audioUrls)
    const complete = this.hook('voicemail-complete', { callSid: params.callSid, lang, hub: params.hubId })
    const recordingCallback = escapeXml(this.callbackUrl(params.callbackUrl, 'voicemail-recording', { callSid: params.callSid, hub: params.hubId }))
    return this.texml(`
      <Response>
        ${voicemailTexml}
        <Record maxLength="${params.maxRecordingSeconds ?? 120}" playBeep="true" action="${complete}" method="POST" recordingStatusCallback="${recordingCallback}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"/>
        <Hangup/>
      </Response>
    `)
  }

  async handleWaitMusic(
    lang: string,
    audioUrls?: AudioUrlMap,
    queueTime?: number,
    queueTimeout?: number,
  ): Promise<TelephonyResponse> {
    // After timeout in queue with no answer, leave queue → triggers voicemail
    if (queueTime !== undefined && queueTime >= (queueTimeout ?? 90)) {
      return this.texml('<Response><Leave/></Response>')
    }

    const waitTexml = sayOrPlay('waitMessage', lang, audioUrls)
    const holdMusic = holdMusicUrl(audioUrls)
    return this.texml(`
      <Response>
        ${waitTexml}
        ${holdMusic ? `<Play>${escapeXml(holdMusic)}</Play>` : ''}
      </Response>
    `)
  }

  handleVoicemailComplete(lang: string): TelephonyResponse {
    return this.texml(`
      <Response>
        ${say(lang, getVoicemailThanks(lang))}
        <Hangup/>
      </Response>
    `)
  }

  rejectCall(): TelephonyResponse {
    return this.texml('<Response><Reject reason="rejected"/></Response>')
  }

  hangupResponse(): TelephonyResponse {
    return this.texml('<Response><Hangup/></Response>')
  }

  emptyResponse(): TelephonyResponse {
    return this.texml('<Response/>')
  }

  private texml(xml: string): TelephonyResponse {
    return { contentType: 'text/xml', body: xml.trim() }
  }

  // --- Call Control Methods ---

  async hangupCall(callSid: string): Promise<void> {
    await this.client.hangup(callSid)
  }

  async ringVolunteers(params: RingVolunteersParams): Promise<string[]> {
    const calls = await Promise.allSettled(
      params.volunteers.map((vol) => {
        // CRIT-W2: Use opaque callToken instead of raw pubkey in callback URLs.
        // `Url` is fetched when the volunteer ANSWERS and nothing else; every
        // progress event (initiated, ringing, answered, completed) goes to
        // `StatusCallback`. A single URL for both is what made call.initiated
        // claim the answer before anyone picked up (#1135).
        return this.client.createTexmlCall(this.connectionId, {
          To: vol.phone,
          From: this.phoneNumber,
          Url: this.callbackUrl(params.callbackUrl, 'user-answer', { callToken: vol.callToken, hub: params.hubId }),
          StatusCallback: this.callbackUrl(params.callbackUrl, 'call-status', { callToken: vol.callToken, hub: params.hubId }),
          Timeout: 30,
          MachineDetection: 'Enable',
        })
      }),
    )

    // Throws when EVERY leg failed (total outage) — see AllDialsFailedError. A partial
    // failure returns whatever succeeded (#1136).
    return collectRingResults(calls, 'Telnyx', (msg, err) => logger.error(msg, err))
  }

  /**
   * `GET /calls/{call_control_id}` (#3510) — the same id `hangupCall` already
   * addresses a TeXML `CallSid` by. `is_alive` is the answer. Telnyx documents
   * that a call's status is available for 10 minutes after it ends, so a 404 is
   * ambiguous — a call that ended long ago, or an id that is not a call control
   * id — and is NOT read as ended: only `is_alive: false` is. The reaper asks
   * every tick from five minutes into the call, so a call that ends is normally
   * found well inside that window; one the provider's own outage kept us from
   * asking about for longer is left to the TTL.
   */
  async getCallState(callSid: string): Promise<ProviderCallState> {
    const res = await this.client.api('GET', `/calls/${encodeURIComponent(callSid)}`)
    if (!res.ok) return refuseCallStateResponse(res, 'Telnyx')
    const body = await readCallStateBody(res, 'Telnyx')
    const data = body.data
    if (typeof data !== 'object' || data === null) throw new ProviderCallStateError('Telnyx', 'the response carried no data')
    const { is_alive: isAlive, end_time: endTime } = data as { is_alive?: unknown; end_time?: unknown }
    if (isAlive === true) return { state: 'live' }
    if (isAlive === false) return { state: 'ended', endedAt: parseProviderTime(endTime) }
    throw new ProviderCallStateError('Telnyx', 'the response did not say whether the call is alive')
  }

  async cancelRinging(callSids: string[], exceptSid?: string): Promise<void> {
    await Promise.allSettled(
      callSids
        .filter((sid) => sid !== exceptSid)
        .map((sid) => this.client.hangup(sid)),
    )
  }

  // --- Recording Methods ---

  async getCallRecording(_callSid: string): Promise<ArrayBuffer | null> {
    return null
  }

  /**
   * The recording handle is the `RecordingSid` of the recording-status
   * callback — the id of the recording resource, which `/v2/recordings/{id}`
   * returns with its download URLs and deletes.
   */
  async getRecordingAudio(recordingSid: string): Promise<ArrayBuffer | null> {
    try {
      const res = await this.client.api('GET', `/recordings/${encodeURIComponent(recordingSid)}`)
      if (!res.ok) return null
      const body = await res.json() as { data?: TelnyxRecording }
      const url = body.data?.download_urls?.mp3 ?? body.data?.download_urls?.wav
      if (!url) return null
      return await this.client.getRecording(url)
    } catch {
      return null
    }
  }

  /**
   * The TeXML application (connection) id: not a secret, and a connection
   * belongs to exactly one Telnyx account. Never the API key.
   */
  providerAccountId(): string {
    return `telnyx:${this.connectionId}`
  }

  /** Telnyx fills the form-encoded `ConnectionId` in TeXML requests. Exactly one must be present: a body repeating the field is not one Telnyx wrote. */
  async webhookNamesOwnAccount(request: Request): Promise<boolean> {
    if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return false
    try {
      const ids = new URLSearchParams(await request.clone().text()).getAll('ConnectionId')
      return ids.length === 1 && ids[0] === this.connectionId
    } catch {
      return false
    }
  }

  async deleteRecording(recordingSid: string): Promise<void> {
    let res: Response
    try {
      res = await this.client.api('DELETE', `/recordings/${encodeURIComponent(recordingSid)}`)
    } catch (err) {
      if (err instanceof ProviderRecordingDeleteError) throw err
      throw new ProviderRecordingDeleteError('Telnyx', null, err instanceof Error ? err.message : String(err))
    }
    await assertRecordingDeleted(res, 'Telnyx')
  }

  async probeRecordingPosture(context: RecordingPostureContext): Promise<ProviderRecordingPosture> {
    const [numberSetting, inventory, transcripts] = await Promise.all([
      this.readNumberRecordingSetting(),
      this.readRecordingInventory(context),
      this.readTranscriptionInventory(),
    ])
    return {
      recording: combineReadings([numberSetting, inventory]),
      transcription: transcripts,
    }
  }

  /** Telnyx records every inbound call to a number when its voice settings say so. */
  private async readNumberRecordingSetting(): Promise<ProviderSettingReading> {
    const read = await this.readNumberVoice()
    if ('reading' in read) return read.reading
    return read.enabled
      ? { state: 'on', evidence: `${this.phoneNumber} has inbound call recording enabled` }
      : { state: 'off', evidence: `${this.phoneNumber} has inbound call recording disabled` }
  }

  /** The number's id and its `inbound_call_recording_enabled`, or why they could not be read. */
  private async readNumberVoice(): Promise<{ id: string; enabled: boolean } | { reading: Extract<ProviderSettingReading, { state: 'unknown' }> }> {
    const what = `the voice settings of ${this.phoneNumber}`
    try {
      const listRes = await this.client.api('GET', `/phone_numbers?filter[phone_number]=${encodeURIComponent(this.phoneNumber)}`)
      if (!listRes.ok) return { reading: unreadable('Telnyx', what, listRes) }
      const list = await listRes.json() as { data?: Array<{ id: string }> }
      const id = list.data?.[0]?.id
      if (!id) return { reading: { state: 'unknown', reason: `${this.phoneNumber} is not a number on this Telnyx account` } }
      const voiceRes = await this.client.api('GET', `/phone_numbers/${encodeURIComponent(id)}/voice`)
      if (!voiceRes.ok) return { reading: unreadable('Telnyx', what, voiceRes) }
      const voice = await voiceRes.json() as { data?: { call_recording?: { inbound_call_recording_enabled?: boolean } } }
      const enabled = voice.data?.call_recording?.inbound_call_recording_enabled
      if (enabled === undefined) return { reading: { state: 'unknown', reason: `${what} did not include call_recording` } }
      return { id, enabled }
    } catch (err) {
      return { reading: unreadable('Telnyx', what, err) }
    }
  }

  async enforceRecordingPosture(): Promise<ProviderSettingEnforcement[]> {
    return [
      await this.enforceNumberRecording(),
      {
        setting: 'transcription',
        target: 'account',
        outcome: 'not-settable',
        reason: 'Telnyx documents no account- or number-level transcription switch: a recording transcription exists only when a TeXML verb or command asks for one, which this server never does',
      },
    ]
  }

  /** `PATCH /v2/phone_numbers/{id}/voice` with `call_recording.inbound_call_recording_enabled = false`. */
  private async enforceNumberRecording(): Promise<ProviderSettingEnforcement> {
    const target = `number ${this.phoneNumber}`
    const read = await this.readNumberVoice()
    if ('reading' in read) return { setting: 'recording', target, outcome: 'failed', reason: read.reading.reason }
    if (!read.enabled) {
      return { setting: 'recording', target, outcome: 'already-off', evidence: `${this.phoneNumber} has inbound call recording disabled` }
    }
    let res: Response
    try {
      res = await this.client.api('PATCH', `/phone_numbers/${encodeURIComponent(read.id)}/voice`, {
        call_recording: { inbound_call_recording_enabled: false },
      })
    } catch (err) {
      return enforcementFailed('recording', target, 'Telnyx', err)
    }
    if (!res.ok) return enforcementFailed('recording', target, 'Telnyx', res)
    return { setting: 'recording', target, outcome: 'disabled', evidence: `Telnyx accepted inbound_call_recording_enabled=false for ${this.phoneNumber} (it was enabled)` }
  }

  providerRetention(): ProviderRetentionStatement {
    return {
      removed: [
        {
          what: 'Voicemail and call recordings',
          how: 'DELETE /v2/recordings/{id} once fetched — a call recording after the server holds its own sealed copy. A refusal stays in heldAtProvider and is retried.',
        },
      ],
      retained: [
        {
          what: 'Call detail records of the caller\'s call and of every volunteer ring leg (they name both phone numbers)',
          reason: 'No Telnyx API to delete a call detail record could be found in its documentation.',
        },
        {
          what: 'Messaging detail records, including message text',
          reason: 'Telnyx documents no deletion. Its message redaction blanks text at read time only, only for organisations Telnyx has allowlisted (a PATCH from any other organisation is silently ignored), and never covers records made before it was enabled. This server does not configure it.',
        },
        {
          what: 'Recording transcriptions this server did not request',
          reason: 'Not deleted automatically: they are reported under transcription instead. Telnyx documents DELETE /v2/recording_transcriptions/{id}.',
        },
        {
          what: 'Account usage and billing records',
          reason: 'No Telnyx API to delete them could be found in its documentation.',
        },
      ],
      source: 'Telnyx API documentation (call recordings, phone number voice settings, message redaction), checked 2026-10-29',
    }
  }

  private async readRecordingInventory(context: RecordingPostureContext): Promise<ProviderSettingReading> {
    try {
      const res = await this.client.api('GET', '/recordings?page[size]=50')
      if (!res.ok) return unreadable('Telnyx', 'the account\'s recordings', res)
      const body = await res.json() as { data?: TelnyxRecording[] }
      return inventoryReading({
        provider: 'Telnyx',
        what: 'recordings',
        source: 'the newest Telnyx recordings',
        listed: (body.data ?? []).map(r => ({ handle: r.id, createdAt: r.created_at ? new Date(r.created_at) : null })),
        context,
      })
    } catch (err) {
      return unreadable('Telnyx', 'the account\'s recordings', err)
    }
  }

  /** This server never starts a Telnyx transcription, so any is one it did not request. */
  private async readTranscriptionInventory(): Promise<ProviderSettingReading> {
    try {
      const res = await this.client.api('GET', '/recording_transcriptions')
      if (!res.ok) return unreadable('Telnyx', 'the account\'s recording transcriptions', res)
      const body = await res.json() as { data?: unknown[] }
      const count = body.data?.length ?? 0
      return count > 0
        ? { state: 'on', evidence: `Telnyx holds ${count} recording transcription(s); this server never requests one` }
        : { state: 'off', evidence: 'Telnyx holds no recording transcriptions' }
    } catch (err) {
      return unreadable('Telnyx', 'the account\'s recording transcriptions', err)
    }
  }


  // --- Webhook Validation ---

  /**
   * Telnyx signs the `telnyx-timestamp` header and the raw request body with
   * Ed25519; the verifying key is the account's public key. EVERY inbound
   * request is refused unless that signature verifies — a missing header, a
   * stale timestamp, a key that cannot be fetched, a malformed signature and an
   * empty body all refuse. (An empty body is a GET: the signature would then
   * cover nothing, and every parameter would arrive in the unsigned query.)
   *
   * That signature does not cover the URL, so the URL is authenticated
   * separately (`callbackUrlIsAuthentic`): a genuine callback re-sent with its
   * `hub`, `callSid`, `round`, `lang` or `callToken` altered is refused here,
   * before any route reads them.
   */
  async validateWebhook(request: Request): Promise<boolean> {
    const signature = request.headers.get('telnyx-signature-ed25519')
    const timestamp = request.headers.get('telnyx-timestamp')

    if (!signature || !timestamp) return false
    if (!this.callbackUrlIsAuthentic(request.url)) return false

    const ts = Number.parseInt(timestamp, 10)
    if (Number.isNaN(ts)) return false
    const now = Math.floor(Date.now() / 1000)
    if (Math.abs(now - ts) > 60) return false

    try {
      const rawBody = await request.clone().text()
      if (rawBody === '') return false
      return await this.client.verifyWebhookSignature(signature, timestamp, rawBody)
    } catch {
      return false
    }
  }

  /**
   * Whether the URL a callback arrived on is exactly one this adapter wrote.
   * Telnyx's signature does not cover it, so this is the only thing that does:
   * a tag over the route and every parameter, under a key only this server
   * holds. `/incoming` is the one route Telnyx is configured with by hand, so it
   * carries no tag — and no parameters, so nothing in it can be read.
   */
  private callbackUrlIsAuthentic(requestUrl: string): boolean {
    try {
      const url = new URL(requestUrl)
      const route = routeOf(url.pathname)
      if (route === 'incoming') return url.search === ''
      const tags = url.searchParams.getAll(CALLBACK_TAG_PARAM)
      if (tags.length !== 1) return false
      const given = Buffer.from(tags[0]!, 'base64url')
      const expected = Buffer.from(this.callbackTag(route, url.searchParams), 'base64url')
      return given.length === expected.length && timingSafeEqual(given, expected)
    } catch {
      return false
    }
  }

  /** Telnyx signs the timestamp header and the raw body. */
  async webhookReplayKey(request: Request): Promise<string> {
    return `${request.headers.get('telnyx-timestamp') ?? ''}\n${await request.clone().text()}`
  }

  // --- Webhook Parsing ---

  /** TeXML requests are form-encoded: `CallSid`, `From`, `To`, `Digits`, `CallStatus`, … */
  private async form(request: Request): Promise<URLSearchParams> {
    return new URLSearchParams(await request.clone().text())
  }

  async parseIncomingWebhook(request: Request): Promise<WebhookCallInfo> {
    const form = await this.form(request)
    return {
      callSid: form.get('CallSid') ?? '',
      callerNumber: form.get('From') ?? '',
      calledNumber: form.get('To') || undefined,
      answeredByMachine: isMachineAnsweredBy(form.get('AnsweredBy')),
    }
  }

  async parseLanguageWebhook(request: Request): Promise<WebhookCallInfo & WebhookDigits> {
    const form = await this.form(request)
    return {
      callSid: form.get('CallSid') ?? '',
      callerNumber: form.get('From') ?? '',
      digits: form.get('Digits') ?? '',
    }
  }

  async parseCaptchaWebhook(request: Request): Promise<WebhookDigits & { callerNumber: string }> {
    const form = await this.form(request)
    return {
      digits: form.get('Digits') ?? '',
      callerNumber: form.get('From') ?? '',
    }
  }

  async parseCallStatusWebhook(request: Request): Promise<WebhookCallStatus> {
    const form = await this.form(request)
    const raw = form.get('CallStatus') ?? form.get('DialCallStatus') ?? ''
    return { status: CALL_STATUS_MAP[raw] ?? 'failed' }
  }

  async parseQueueWaitWebhook(request: Request): Promise<WebhookQueueWait> {
    const form = await this.form(request)
    return { queueTime: Number.parseInt(form.get('QueueTime') ?? '0', 10) || 0 }
  }

  async parseQueueExitWebhook(request: Request): Promise<WebhookQueueResult> {
    const form = await this.form(request)
    return { result: QUEUE_RESULT_MAP[form.get('QueueResult') ?? ''] ?? 'error' }
  }

  async parseRecordingWebhook(request: Request): Promise<WebhookRecordingStatus> {
    const form = await this.form(request)
    return {
      status: form.get('RecordingStatus') === 'completed' ? 'completed' : 'failed',
      recordingSid: form.get('RecordingSid') || undefined,
      callSid: form.get('CallSid') || undefined,
    }
  }
}
