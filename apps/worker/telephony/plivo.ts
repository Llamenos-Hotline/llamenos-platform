import { safeFetch } from '../lib/safe-fetch'
import { buildWebhookUrl } from '../lib/webhook-url'
import { createLogger } from '../lib/logger'
import {
  assertHangupResponse,
  ProviderCallStateError,
  parseProviderTime,
  readCallStateBody,
  refuseCallStateResponse,
  assertRecordingDeleted,
  collectRingResults,
  combineReadings,
  inventoryReading,
  unreadable,
} from './adapter'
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
import type {
  ProviderRecordingPosture,
  ProviderRetentionStatement,
  ProviderSettingEnforcement,
  ProviderSettingReading,
} from '@protocol/schemas/settings'
import { getPrompt, getVoicemailThanks } from '@shared/voice-prompts'
import { IvrVoiceCatalog, buildIvrLanguageMenu } from './ivr-menu'
import { holdMusicUrl } from './hold-music'

/**
 * Plivo `<Speak language>` codes (Polly voices) — the explicit, ordered list of
 * locales Plivo has a voice for. Absent locales are never offered in the IVR menu.
 */
export const PLIVO_VOICES = new IvrVoiceCatalog<string>('plivo', [
  ['en', 'en-US'],
  ['es', 'es-MX'],
  ['zh', 'cmn-CN'],
  ['vi', 'vi-VN'],
  ['ar', 'ar-XA'],
  ['fr', 'fr-FR'],
  ['ko', 'ko-KR'],
  ['ru', 'ru-RU'],
  ['hi', 'hi-IN'],
  ['pt', 'pt-BR'],
  ['de', 'de-DE'],
])

function getPlivoVoice(lang: string): string {
  return PLIVO_VOICES.voiceForPrompt(lang)
}

/** Build a <Speak> element */
function speak(text: string, lang: string): string {
  const voice = getPlivoVoice(lang)
  return `<Speak language="${voice}">${escapeXml(text)}</Speak>`
}

/** Build a <Play> element */
function play(url: string): string {
  return `<Play>${escapeXml(url)}</Play>`
}

/** Build Speak or Play based on custom audio availability */
function sayOrPlay(promptKey: string, lang: string, audioUrls?: AudioUrlMap, textOverride?: string): string {
  const audioUrl = audioUrls?.[`${promptKey}:${lang}`]
  if (audioUrl) return play(audioUrl)
  const text = textOverride ?? getPrompt(promptKey, lang)
  return speak(text, lang)
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** Build XML-escaped hub query param suffix for Plivo XML callback URLs */
function hubXmlParam(hubId?: string): string {
  return hubId ? `&amp;hub=${escapeXml(encodeURIComponent(hubId))}` : ''
}

/** Build hub query param suffix for non-XML URLs */
function _hubQueryParam(hubId?: string): string {
  return hubId ? `&hub=${encodeURIComponent(hubId)}` : ''
}

/**
 * PlivoAdapter — Plivo implementation of TelephonyAdapter.
 * Uses Plivo XML format (similar to TwiML but with different tag names).
 *
 * Key differences from TwiML:
 * - <Speak> instead of <Say>
 * - <GetDigits> instead of <Gather>
 * - <Dial><Number> for outbound calls
 * - <Conference> for call queuing/bridging
 * - <Record> with different attributes
 * - <Hangup/> and <Wait length="N"/>
 * - REST API: POST /v1/Account/{auth_id}/Call/
 * - Webhooks use form data with CallUUID, From, To, Digits, CallStatus
 */
const logger = createLogger('telephony.plivo')

export class PlivoAdapter implements TelephonyAdapter {
  private authId: string
  private authToken: string
  private phoneNumber: string
  private webhookBaseUrl: string

  constructor(authId: string, authToken: string, phoneNumber: string, webhookBaseUrl = '') {
    this.authId = authId
    this.authToken = authToken
    this.phoneNumber = phoneNumber
    this.webhookBaseUrl = webhookBaseUrl
  }

  private plivoXml(xml: string): TelephonyResponse {
    return {
      contentType: 'application/xml',
      body: `<Response>${xml}</Response>`.trim(),
    }
  }

  private async plivoApi(path: string, init: RequestInit): Promise<Response> {
    return safeFetch(`https://api.plivo.com/v1/Account/${this.authId}${path}`, {
      ...init,
      headers: {
        'Authorization': 'Basic ' + btoa(`${this.authId}:${this.authToken}`),
        'Content-Type': 'application/json',
        ...init.headers,
      },
    })
  }

  async handleLanguageMenu(params: LanguageMenuParams): Promise<TelephonyResponse> {
    const menu = buildIvrLanguageMenu(params.enabledLanguages, PLIVO_VOICES)
    const hp = hubXmlParam(params.hubId)

    if (menu.kind === 'single') {
      return this.plivoXml(`
        <Redirect method="POST">/api/telephony/language-selected?auto=1&amp;forceLang=${menu.language}${hp}</Redirect>
      `)
    }

    const hubParam = params.hubId ? `?hub=${escapeXml(encodeURIComponent(params.hubId))}` : ''
    const speakElements = menu.options
      .map(o => `<Speak language="${o.voice}">${escapeXml(o.prompt)}</Speak>`)
      .join('\n        ')

    return this.plivoXml(`
      <GetDigits numDigits="1" action="/api/telephony/language-selected${hubParam}" method="POST" timeout="8" redirect="true">
        ${speakElements}
      </GetDigits>
      <Redirect method="POST">/api/telephony/language-selected?auto=1${hp}</Redirect>
    `)
  }

  async handleIncomingCall(params: IncomingCallParams): Promise<TelephonyResponse> {
    const lang = params.callerLanguage
    const hp = hubXmlParam(params.hubId)
    const greetingText = getPrompt('greeting', lang).replace('{name}', params.hotlineName)
    const greetingXml = sayOrPlay('greeting', lang, params.audioUrls, greetingText)
    // #1505: disclose provider-side recording before the caller can be connected.
    const noticeXml = params.callRecordingEnabled
      ? sayOrPlay('recordingNotice', lang, params.audioUrls)
      : ''

    if (params.rateLimited) {
      const rateLimitXml = sayOrPlay('rateLimited', lang, params.audioUrls)
      return this.plivoXml(`
        ${greetingXml}
        ${rateLimitXml}
        <Hangup/>
      `)
    }

    if (params.voiceCaptchaEnabled && params.captchaDigits) {
      const captchaXml = sayOrPlay('captchaPrompt', lang, params.audioUrls)
      return this.plivoXml(
        this.captchaChallenge(params.callSid, lang, params.hubId, params.captchaDigits, greetingXml + noticeXml + captchaXml, 0),
      )
    }

    const holdXml = sayOrPlay('pleaseHold', lang, params.audioUrls)
    return this.plivoXml(`
      ${greetingXml}
      ${noticeXml}
      ${holdXml}
      <Conference waitSound="/api/telephony/wait-music?lang=${lang}${hp}" action="/api/telephony/queue-exit?callSid=${params.callSid}&amp;lang=${lang}${hp}" method="POST" startConferenceOnEnter="false" endConferenceOnExit="false" stayAlone="true">${params.callSid}</Conference>
    `)
  }

  async handleCaptchaResponse(params: CaptchaResponseParams): Promise<TelephonyResponse> {
    const lang = params.callerLanguage
    const hp = hubXmlParam(params.hubId)

    if (params.outcome === 'pass') {
      return this.plivoXml(`
        ${speak(getPrompt('captchaSuccess', lang), lang)}
        <Conference waitSound="/api/telephony/wait-music?lang=${lang}${hp}" action="/api/telephony/queue-exit?callSid=${params.callSid}&amp;lang=${lang}${hp}" method="POST" startConferenceOnEnter="false" endConferenceOnExit="false" stayAlone="true">${params.callSid}</Conference>
      `)
    }

    const lead = params.outcome === 'retry'
      ? sayOrPlay('captchaRetry', lang)
      : sayOrPlay('captchaPrompt', lang, params.audioUrls)
    return this.plivoXml(
      this.captchaChallenge(params.callSid, lang, params.hubId, params.digitsToSpeak, lead, params.round),
    )
  }

  /**
   * One CAPTCHA challenge: `lead`, the digits, the star hint, then GetDigits.
   *
   * - `validDigits` defaults to `1234567890*#` and `finishOnKey` to `#`, so a
   *   `*` is collected and arrives in `Digits` (the server reads it as "say
   *   them again"); a lone `*` is submitted once `digitTimeout` elapses.
   * - With no digits Plivo continues to the next element rather than calling
   *   `action`, so a `<Redirect>` to the same route follows: the server learns
   *   of the timeout as a submission with no digits.
   */
  private captchaChallenge(callSid: string, lang: string, hubId: string | undefined, digits: string, lead: string, round: number): string {
    const action = `/api/telephony/captcha?callSid=${callSid}&amp;lang=${lang}&amp;round=${round}${hubXmlParam(hubId)}`
    return `
        <GetDigits numDigits="4" action="${action}" method="POST" timeout="10" redirect="true">
          ${lead}
          ${speak(digits.split('').join(', ') + '.', lang)}
          ${sayOrPlay('captchaRepeatHint', lang)}
        </GetDigits>
        <Redirect method="POST">${action}</Redirect>
      `
  }

  async handleCallAnswered(params: CallAnsweredParams): Promise<TelephonyResponse> {
    // CRIT-W1: Hub and pubkey resolved from DB in /call-recording — no URL params needed
    // #1505: leave `record` off entirely unless this hub opted in, so Plivo
    // never writes the mixed audio to disk.
    const recordAttrs = params.recordCall
      ? ` record="true" recordFileFormat="mp3" callbackUrl="${escapeXml(params.callbackUrl)}/api/telephony/call-recording?parentCallSid=${params.parentCallSid}" callbackMethod="POST"`
      : ''
    return this.plivoXml(`
      <Conference${recordAttrs} startConferenceOnEnter="true" endConferenceOnExit="true">${params.parentCallSid}</Conference>
    `)
  }

  async handleWaitMusic(lang: string, audioUrls?: AudioUrlMap, queueTime?: number, queueTimeout?: number): Promise<TelephonyResponse> {
    if (queueTime !== undefined && queueTime >= (queueTimeout ?? 90)) {
      // End the wait — caller will be redirected to voicemail
      return this.plivoXml(`<Hangup/>`)
    }

    const waitXml = sayOrPlay('waitMessage', lang, audioUrls)
    const holdMusic = holdMusicUrl(audioUrls)
    return this.plivoXml(`
      ${waitXml}
      ${holdMusic ? play(holdMusic) : ''}
    `)
  }

  async handleVoicemail(params: VoicemailParams): Promise<TelephonyResponse> {
    const lang = params.callerLanguage
    const hp = hubXmlParam(params.hubId)
    const voicemailXml = sayOrPlay('voicemailPrompt', lang, params.audioUrls)
    return this.plivoXml(`
      ${voicemailXml}
      <Record maxLength="${params.maxRecordingSeconds ?? 120}" action="/api/telephony/voicemail-complete?callSid=${params.callSid}&amp;lang=${lang}${hp}" method="POST" callbackUrl="${escapeXml(params.callbackUrl)}/api/telephony/voicemail-recording?callSid=${params.callSid}${hp}" callbackMethod="POST" finishOnKey="#" />
      <Hangup/>
    `)
  }

  rejectCall(): TelephonyResponse {
    return this.plivoXml(`<Hangup reason="rejected"/>`)
  }

  hangupResponse(): TelephonyResponse {
    return this.plivoXml('<Hangup/>')
  }

  async hangupCall(callSid: string): Promise<void> {
    const res = await this.plivoApi(`/Call/${callSid}/`, {
      method: 'DELETE',
    })
    await assertHangupResponse(res, 'Plivo')
  }

  async ringVolunteers(params: RingVolunteersParams): Promise<string[]> {
    const calls = await Promise.allSettled(
      params.volunteers.map(async (vol) => {
        // CRIT-W2: Use opaque callToken instead of raw pubkey in callback URLs
        // CRIT-W1: No ?hub= param — hub resolved from DB server-side
        const body = {
          from: this.phoneNumber,
          to: vol.phone,
          answer_url: `${params.callbackUrl}/api/telephony/user-answer?callToken=${encodeURIComponent(vol.callToken)}`,
          answer_method: 'POST',
          hangup_url: `${params.callbackUrl}/api/telephony/call-status?callToken=${encodeURIComponent(vol.callToken)}`,
          hangup_method: 'POST',
          ring_url: `${params.callbackUrl}/api/telephony/call-status?callToken=${encodeURIComponent(vol.callToken)}`,
          ring_method: 'POST',
          ring_timeout: 30,
          machine_detection: 'hangup',
        }

        const res = await this.plivoApi('/Call/', {
          method: 'POST',
          body: JSON.stringify(body),
        })

        if (res.ok) {
          const data = await res.json() as { request_uuid: string }
          return data.request_uuid
        }
        throw new Error(`Failed to call volunteer: ${res.status}`)
      })
    )

    // Throws when EVERY leg failed (total outage) — see AllDialsFailedError. A partial
    // failure returns whatever succeeded (#1136).
    return collectRingResults(calls, 'Plivo', (msg, err) => logger.error(msg, err))
  }

  /**
   * `GET /Call/{uuid}/?status=live` answers 200 while the call is up. When it
   * does not, the call's CDR (`GET /Call/{uuid}/`) is what proves it ended: a
   * lookup that finds neither has told us nothing — the CDR can lag the hangup
   * — so it rejects rather than being read as "ended" (#3510).
   */
  async getCallState(callSid: string): Promise<ProviderCallState> {
    const id = encodeURIComponent(callSid)
    const live = await this.plivoApi(`/Call/${id}/?status=live`, { method: 'GET' })
    if (live.ok) return { state: 'live' }
    if (live.status !== 404) return refuseCallStateResponse(live, 'Plivo')

    const cdr = await this.plivoApi(`/Call/${id}/`, { method: 'GET' })
    if (!cdr.ok) return refuseCallStateResponse(cdr, 'Plivo')
    const body = await readCallStateBody(cdr, 'Plivo')
    // A CDR is written once the call has hung up; one that names no end is not proof of one.
    const endedAt = parseProviderTime(body.end_time)
    if (!endedAt && typeof body.hangup_cause_name !== 'string') {
      throw new ProviderCallStateError('Plivo', 'the call detail record carries no end')
    }
    return { state: 'ended', endedAt }
  }

  async cancelRinging(callSids: string[], exceptSid?: string): Promise<void> {
    await Promise.allSettled(
      callSids
        .filter(sid => sid !== exceptSid)
        .map(sid =>
          this.plivoApi(`/Call/${sid}/`, { method: 'DELETE' })
        )
    )
  }

  async validateWebhook(request: Request): Promise<boolean> {
    // Plivo V3 signature validation:
    // 1. Build string: URL (without query) + sorted POST params + nonce
    // 2. HMAC-SHA256 with auth token
    // 3. Compare with X-Plivo-Signature-V3 header
    const signature = request.headers.get('X-Plivo-Signature-V3')
    if (!signature || !request.headers.get('X-Plivo-Signature-V3-Nonce')) return false

    const dataString = await this.signingInput(request)

    const encoder = new TextEncoder()
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(this.authToken),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(dataString))
    const expected = btoa(String.fromCharCode(...new Uint8Array(sig)))

    // Constant-time comparison
    if (signature.length !== expected.length) return false
    const aBuf = encoder.encode(signature)
    const bBuf = encoder.encode(expected)
    let result = 0
    for (let i = 0; i < aBuf.length; i++) {
      result |= aBuf[i] ^ bBuf[i]
    }
    return result === 0
  }

  /**
   * The canonical string Plivo V3 signs: the URL WITHOUT its query, the POST
   * params sorted by name and decoded, then the per-request nonce. Shared by
   * `validateWebhook` and `webhookReplayKey`: the nonce tells two identical
   * bodies apart, and the unsigned query can never vary the key.
   */
  private async signingInput(request: Request): Promise<string> {
    const url = buildWebhookUrl(request, this.webhookBaseUrl)
    const params = new URLSearchParams(await request.clone().text())
    let dataString = url.origin + url.pathname
    const sortedEntries = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b))
    for (const [key, value] of sortedEntries) {
      dataString += key + value
    }
    return dataString + '.' + (request.headers.get('X-Plivo-Signature-V3-Nonce') ?? '')
  }

  async webhookReplayKey(request: Request): Promise<string> {
    return this.signingInput(request)
  }

  async getCallRecording(callSid: string): Promise<ArrayBuffer | null> {
    // Plivo recording lookup by call UUID
    const res = await this.plivoApi(`/Recording/?call_uuid=${callSid}`, { method: 'GET' })
    if (!res.ok) return null

    const data = await res.json() as { objects?: Array<{ recording_url: string }> }
    if (!data.objects?.length) return null

    const recordingUrl = data.objects[0].recording_url
    const audioRes = await safeFetch(recordingUrl, {
      headers: {
        'Authorization': 'Basic ' + btoa(`${this.authId}:${this.authToken}`),
      },
      timeoutMs: 60_000,
    })
    if (!audioRes.ok) return null
    return audioRes.arrayBuffer()
  }

  /**
   * The handle is the `RecordingID` Plivo's record callback sends (see
   * parseRecordingWebhook) — the id its Recording resource is addressed by,
   * for the audio and for the deletion alike.
   */
  async getRecordingAudio(recordingSid: string): Promise<ArrayBuffer | null> {
    const res = await this.plivoApi(`/Recording/${encodeURIComponent(recordingSid)}/`, { method: 'GET' })
    if (!res.ok) return null
    const data = await res.json() as { recording_url?: string }
    if (!data.recording_url) return null
    const audioRes = await safeFetch(data.recording_url, {
      headers: {
        'Authorization': 'Basic ' + btoa(`${this.authId}:${this.authToken}`),
      },
      timeoutMs: 60_000,
    })
    if (!audioRes.ok) return null
    return audioRes.arrayBuffer()
  }

  providerAccountId(): string {
    return `plivo:${this.authId}`
  }

  async deleteRecording(recordingSid: string): Promise<void> {
    const res = await this.plivoApi(`/Recording/${encodeURIComponent(recordingSid)}/`, { method: 'DELETE' })
    await assertRecordingDeleted(res, 'Plivo')
  }

  async probeRecordingPosture(context: RecordingPostureContext): Promise<ProviderRecordingPosture> {
    return {
      recording: combineReadings([await this.readRecordingInventory(context)]),
      // Plivo transcription is requested per <Record> (transcriptionType),
      // which this server never sets — but Plivo publishes no API that lists
      // transcriptions or an account-level transcription setting, so whether
      // anything else requested one cannot be read.
      transcription: {
        state: 'unknown',
        reason: 'Plivo publishes no API listing transcriptions or an account-level transcription setting',
      },
    }
  }

  /** Nothing is writable: Plivo has no account-level recording or transcription switch. */
  async enforceRecordingPosture(): Promise<ProviderSettingEnforcement[]> {
    return [
      { setting: 'recording', target: 'account', outcome: 'not-settable', reason: 'Plivo has no account-level recording switch; a call is recorded only when its XML asks, and this server\'s XML asks only for voicemail and opted-in calls' },
      { setting: 'transcription', target: 'account', outcome: 'not-settable', reason: 'Plivo transcription is requested per <Record> (transcriptionType), which this server never sets; no account-level switch exists' },
    ]
  }

  providerRetention(): ProviderRetentionStatement {
    return {
      removed: [
        {
          what: 'Voicemail and call recordings',
          how: 'DELETE /Recording/{id}/ once fetched — a call recording after the server holds its own sealed copy. A refusal stays in heldAtProvider and is retried.',
        },
      ],
      retained: [
        {
          what: 'Call detail records of the caller\'s call and of every volunteer ring leg (they name both phone numbers)',
          reason: 'No Plivo API to delete a call detail record could be found in its documentation.',
        },
        {
          what: 'SMS message records, including content',
          reason: 'Plivo redacts content only when a message is sent with log=false (outbound) or the application sets log_incoming_messages=false (inbound), and documents no deletion afterwards. This server sets neither.',
        },
        {
          what: 'Transcriptions this server did not request',
          reason: 'Plivo publishes no API that lists or deletes them.',
        },
      ],
      source: 'Plivo API documentation (Recording, SMS data redaction), checked 2026-10-29',
    }
  }

  private async readRecordingInventory(context: RecordingPostureContext): Promise<ProviderSettingReading> {
    const what = 'the account\'s recordings'
    let res: Response
    try {
      res = await this.plivoApi('/Recording/?limit=20', { method: 'GET' })
    } catch (err) {
      return unreadable('Plivo', what, err)
    }
    if (!res.ok) return unreadable('Plivo', what, res)
    const data = await res.json() as { objects?: Array<{ recording_id: string; add_time?: string | null }> }
    return inventoryReading({
      provider: 'Plivo',
      what: 'recordings',
      source: 'the newest Plivo recordings',
      listed: (data.objects ?? []).map(r => ({ handle: r.recording_id, createdAt: plivoTime(r.add_time) })),
      context,
    })
  }

  // --- Webhook parsing ---
  // Plivo sends webhooks as form-encoded data

  async parseIncomingWebhook(request: Request): Promise<WebhookCallInfo> {
    const form = await request.clone().formData()
    return {
      callSid: (form.get('CallUUID') as string) || '',
      callerNumber: (form.get('From') as string) || '',
      calledNumber: (form.get('To') as string) || undefined,
    }
  }

  async parseLanguageWebhook(request: Request): Promise<WebhookCallInfo & WebhookDigits> {
    const form = await request.clone().formData()
    return {
      callSid: (form.get('CallUUID') as string) || '',
      callerNumber: (form.get('From') as string) || '',
      digits: (form.get('Digits') as string) || '',
    }
  }

  async parseCaptchaWebhook(request: Request): Promise<WebhookDigits & { callerNumber: string }> {
    const form = await request.clone().formData()
    return {
      digits: (form.get('Digits') as string) || '',
      callerNumber: (form.get('From') as string) || '',
    }
  }

  async parseCallStatusWebhook(request: Request): Promise<WebhookCallStatus> {
    const form = await request.clone().formData()
    const raw = (form.get('CallStatus') as string) || ''
    const STATUS_MAP: Record<string, WebhookCallStatus['status']> = {
      ringing: 'ringing',
      'in-progress': 'answered',
      completed: 'completed',
      busy: 'busy',
      'no-answer': 'no-answer',
      failed: 'failed',
      cancel: 'failed',
      hangup: 'completed',
    }
    return { status: STATUS_MAP[raw] ?? 'failed' }
  }

  async parseQueueWaitWebhook(request: Request): Promise<WebhookQueueWait> {
    const form = await request.clone().formData()
    return {
      queueTime: parseInt((form.get('ConferenceDuration') as string) || '0', 10),
    }
  }

  async parseQueueExitWebhook(request: Request): Promise<WebhookQueueResult> {
    const form = await request.clone().formData()
    const status = (form.get('ConferenceAction') as string) || ''
    if (status === 'enter') return { result: 'bridged' }
    if (status === 'exit') return { result: 'hangup' }
    return { result: 'error' }
  }

  async parseRecordingWebhook(request: Request): Promise<WebhookRecordingStatus> {
    const form = await request.clone().formData()
    const recordUrl = form.get('RecordUrl') as string
    return {
      status: recordUrl ? 'completed' : 'failed',
      // RecordUrl ends in the same id; a callback missing RecordingID still
      // names the recording, and an unaddressed recording cannot be deleted.
      recordingSid: (form.get('RecordingID') as string) || plivoRecordingIdFromUrl(recordUrl) || undefined,
      callSid: (form.get('CallUUID') as string) || undefined,
    }
  }

  handleVoicemailComplete(lang: string): TelephonyResponse {
    return this.plivoXml(`
      ${speak(getVoicemailThanks(lang), lang)}
      <Hangup/>
    `)
  }

  emptyResponse(): TelephonyResponse {
    return this.plivoXml('')
  }
}

/** The id at the end of a `RecordUrl` (`…/Account/{auth_id}/Recording/{id}.mp3`). */
export function plivoRecordingIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return null
  }
  return /\/Recording\/([A-Za-z0-9-]+)(?:\.[a-z0-9]+)?$/.exec(path)?.[1] ?? null
}

/** Plivo timestamps look like `2023-04-03 17:08:45.583463+05:30`. */
function plivoTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const parsed = new Date(value.replace(' ', 'T'))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
