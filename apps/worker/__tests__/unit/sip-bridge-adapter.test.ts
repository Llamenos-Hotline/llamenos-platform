import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { AllDialsFailedError } from '@worker/telephony/adapter'
import { SipBridgeAdapter } from '@worker/telephony/sip-bridge-adapter'
import { AsteriskAdapter } from '@worker/telephony/asterisk'
import { FreeSwitchAdapter } from '@worker/telephony/freeswitch'
import { getPrompt, getVoicemailThanks } from '@shared/voice-prompts'
import { fakeSpeech, spoken } from '../helpers/fake-speech'

class TestSipBridgeAdapter extends SipBridgeAdapter {
  getEndpointFormat(phone: string): string {
    return `TEST/${phone}@trunk`
  }
  getPbxType(): string {
    return 'test'
  }
  async handleLanguageMenu(): Promise<ReturnType<typeof this.json>> {
    return this.json([{ action: 'noop' }])
  }
  async handleIncomingCall(): Promise<ReturnType<typeof this.json>> {
    return this.json([{ action: 'noop' }])
  }
  async handleCaptchaResponse(): Promise<ReturnType<typeof this.json>> {
    return this.json([{ action: 'noop' }])
  }
  async handleCallAnswered(): Promise<ReturnType<typeof this.json>> {
    return this.json([{ action: 'noop' }])
  }
  async handleVoicemail(): Promise<ReturnType<typeof this.json>> {
    return this.json([{ action: 'noop' }])
  }
  async handleWaitMusic(): Promise<ReturnType<typeof this.json>> {
    return this.json([{ action: 'noop' }])
  }
  rejectCall() {
    return this.json([{ action: 'hangup' }])
  }
  handleVoicemailComplete() {
    return this.json([{ action: 'hangup' }])
  }
  emptyResponse() {
    return this.json([])
  }
}

async function signBridgePayload(
  body: object,
  secret: string,
  timestamp?: number,
  url = 'https://example.com/webhook',
): Promise<{ signature: string; timestamp: string }> {
  const ts = timestamp ?? Date.now()
  const bodyStr = JSON.stringify(body)
  const payload = `${ts}.${url}.${bodyStr}`
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload))
  const signature = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return { signature, timestamp: ts.toString() }
}

function makeJsonRequest(body: object, headers?: Record<string, string>): Request {
  return new Request('https://example.com/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

describe('SipBridgeAdapter', () => {
  let adapter: TestSipBridgeAdapter
  let fetchMock: ReturnType<typeof vi.fn>
  const bridgeSecret = 'bridge-secret-123'
  const bridgeCallbackUrl = 'https://bridge.example.com'

  beforeEach(() => {
    adapter = new TestSipBridgeAdapter('+15551234567', bridgeCallbackUrl, bridgeSecret)
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('validateWebhook', () => {
    it('accepts valid signature', async () => {
      const body = { event: 'test', callSid: 'CA123' }
      const { signature, timestamp } = await signBridgePayload(body, bridgeSecret)
      const request = makeJsonRequest(body, {
        'X-Bridge-Signature': signature,
        'X-Bridge-Timestamp': timestamp,
      })
      const result = await adapter.validateWebhook(request)
      expect(result).toBe(true)
    })

    it('rejects invalid signature', async () => {
      const body = { event: 'test' }
      const request = makeJsonRequest(body, {
        'X-Bridge-Signature': '0000000000000000000000000000000000000000000000000000000000000000',
        'X-Bridge-Timestamp': Date.now().toString(),
      })
      const result = await adapter.validateWebhook(request)
      expect(result).toBe(false)
    })

    it('rejects missing signature header', async () => {
      const request = makeJsonRequest({ event: 'test' }, {
        'X-Bridge-Timestamp': Date.now().toString(),
      })
      const result = await adapter.validateWebhook(request)
      expect(result).toBe(false)
    })

    it('rejects expired timestamp (>5 minutes old)', async () => {
      const body = { event: 'test' }
      const oldTs = Date.now() - 400_000
      const { signature } = await signBridgePayload(body, bridgeSecret, oldTs)
      const request = makeJsonRequest(body, {
        'X-Bridge-Signature': signature,
        'X-Bridge-Timestamp': oldTs.toString(),
      })
      const result = await adapter.validateWebhook(request)
      expect(result).toBe(false)
    })

    it('rejects timestamp too far in the future', async () => {
      const body = { event: 'test' }
      const futureTs = Date.now() + 400_000
      const { signature } = await signBridgePayload(body, bridgeSecret, futureTs)
      const request = makeJsonRequest(body, {
        'X-Bridge-Signature': signature,
        'X-Bridge-Timestamp': futureTs.toString(),
      })
      const result = await adapter.validateWebhook(request)
      expect(result).toBe(false)
    })

    it('rejects missing timestamp header', async () => {
      const body = { event: 'test' }
      const { signature } = await signBridgePayload(body, bridgeSecret)
      const request = makeJsonRequest(body, {
        'X-Bridge-Signature': signature,
      })
      const result = await adapter.validateWebhook(request)
      expect(result).toBe(false)
    })
  })

  describe('parseIncomingWebhook', () => {
    it('parses channelId and callerNumber', async () => {
      const request = makeJsonRequest({ channelId: 'ch-1', callerNumber: '+15551111111', calledNumber: '+15552222222' })
      const result = await adapter.parseIncomingWebhook(request)
      expect(result.callSid).toBe('ch-1')
      expect(result.callerNumber).toBe('+15551111111')
      expect(result.calledNumber).toBe('+15552222222')
    })

    it('falls back to callSid and from fields', async () => {
      const request = makeJsonRequest({ callSid: 'cs-1', from: '+15553333333', to: '+15554444444' })
      const result = await adapter.parseIncomingWebhook(request)
      expect(result.callSid).toBe('cs-1')
      expect(result.callerNumber).toBe('+15553333333')
      expect(result.calledNumber).toBe('+15554444444')
    })

    it('uses empty strings when fields missing', async () => {
      const request = makeJsonRequest({})
      const result = await adapter.parseIncomingWebhook(request)
      expect(result.callSid).toBe('')
      expect(result.callerNumber).toBe('')
      expect(result.calledNumber).toBeUndefined()
    })

    it('fails when request body already consumed (BUG: no clone)', async () => {
      const request = makeJsonRequest({ channelId: 'ch-1' })
      await request.json()
      await expect(adapter.parseIncomingWebhook(request)).rejects.toThrow()
    })
  })

  describe('parseLanguageWebhook', () => {
    it('parses digits and call info', async () => {
      const request = makeJsonRequest({ channelId: 'ch-1', callerNumber: '+15551111111', digits: '2' })
      const result = await adapter.parseLanguageWebhook(request)
      expect(result.callSid).toBe('ch-1')
      expect(result.callerNumber).toBe('+15551111111')
      expect(result.digits).toBe('2')
    })

    it('fails when body already consumed (BUG: no clone)', async () => {
      const request = makeJsonRequest({ digits: '1' })
      await request.json()
      await expect(adapter.parseLanguageWebhook(request)).rejects.toThrow()
    })
  })

  describe('parseCaptchaWebhook', () => {
    it('parses digits and callerNumber', async () => {
      const request = makeJsonRequest({ digits: '1234', callerNumber: '+15551111111' })
      const result = await adapter.parseCaptchaWebhook(request)
      expect(result.digits).toBe('1234')
      expect(result.callerNumber).toBe('+15551111111')
    })

    it('falls back to from field', async () => {
      const request = makeJsonRequest({ digits: '5678', from: '+15552222222' })
      const result = await adapter.parseCaptchaWebhook(request)
      expect(result.callerNumber).toBe('+15552222222')
    })

    it('fails when body already consumed (BUG: no clone)', async () => {
      const request = makeJsonRequest({ digits: '1' })
      await request.json()
      await expect(adapter.parseCaptchaWebhook(request)).rejects.toThrow()
    })
  })

  describe('parseCallStatusWebhook', () => {
    it('maps bridge statuses correctly', async () => {
      const tests: Array<{ raw: string; expected: string }> = [
        { raw: 'ring', expected: 'ringing' },
        { raw: 'ringing', expected: 'ringing' },
        { raw: 'up', expected: 'answered' },
        { raw: 'answered', expected: 'answered' },
        { raw: 'down', expected: 'completed' },
        { raw: 'hangup', expected: 'completed' },
        { raw: 'completed', expected: 'completed' },
        { raw: 'busy', expected: 'busy' },
        { raw: 'noanswer', expected: 'no-answer' },
        { raw: 'no-answer', expected: 'no-answer' },
        { raw: 'congestion', expected: 'failed' },
        { raw: 'failed', expected: 'failed' },
        { raw: 'unknown', expected: 'initiated' },
      ]

      for (const t of tests) {
        const request = makeJsonRequest({ state: t.raw })
        const result = await adapter.parseCallStatusWebhook(request)
        expect(result.status).toBe(t.expected)
      }
    })

    it('falls back to status field when state absent', async () => {
      const request = makeJsonRequest({ status: 'busy' })
      const result = await adapter.parseCallStatusWebhook(request)
      expect(result.status).toBe('busy')
    })
  })

  describe('parseQueueWaitWebhook', () => {
    it('parses queueTime', async () => {
      const request = makeJsonRequest({ queueTime: 42 })
      const result = await adapter.parseQueueWaitWebhook(request)
      expect(result.queueTime).toBe(42)
    })

    it('defaults to 0 when missing', async () => {
      const request = makeJsonRequest({})
      const result = await adapter.parseQueueWaitWebhook(request)
      expect(result.queueTime).toBe(0)
    })
  })

  describe('parseQueueExitWebhook', () => {
    it('maps queue results correctly', async () => {
      const tests: Array<{ raw: string; expected: string }> = [
        { raw: 'bridged', expected: 'bridged' },
        { raw: 'answered', expected: 'bridged' },
        { raw: 'leave', expected: 'leave' },
        { raw: 'timeout', expected: 'leave' },
        { raw: 'full', expected: 'queue-full' },
        { raw: 'queue-full', expected: 'queue-full' },
        { raw: 'hangup', expected: 'hangup' },
        { raw: 'caller-hangup', expected: 'hangup' },
        { raw: 'unknown', expected: 'error' },
      ]

      for (const t of tests) {
        const request = makeJsonRequest({ result: t.raw })
        const result = await adapter.parseQueueExitWebhook(request)
        expect(result.result).toBe(t.expected)
      }
    })

    it('falls back to reason field', async () => {
      const request = makeJsonRequest({ reason: 'timeout' })
      const result = await adapter.parseQueueExitWebhook(request)
      expect(result.result).toBe('leave')
    })
  })

  describe('parseRecordingWebhook', () => {
    it('parses completed recording', async () => {
      const request = makeJsonRequest({
        recordingStatus: 'done',
        recordingName: 'rec-1',
        channelId: 'ch-1',
      })
      const result = await adapter.parseRecordingWebhook(request)
      expect(result.status).toBe('completed')
      expect(result.recordingSid).toBe('rec-1')
      expect(result.callSid).toBe('ch-1')
    })

    it('parses failed recording', async () => {
      const request = makeJsonRequest({ recordingStatus: 'failed' })
      const result = await adapter.parseRecordingWebhook(request)
      expect(result.status).toBe('failed')
    })

    it('falls back to recordingSid field', async () => {
      const request = makeJsonRequest({ recordingStatus: 'done', recordingSid: 'rec-2' })
      const result = await adapter.parseRecordingWebhook(request)
      expect(result.recordingSid).toBe('rec-2')
    })

    it('falls back to callSid field', async () => {
      const request = makeJsonRequest({ recordingStatus: 'done', callSid: 'cs-1' })
      const result = await adapter.parseRecordingWebhook(request)
      expect(result.callSid).toBe('cs-1')
    })
  })

  describe('hangupCall', () => {
    it('POSTs hangup command to bridge', async () => {
      fetchMock.mockResolvedValue({ ok: true, headers: { get: () => '' } } as unknown as Response)
      await adapter.hangupCall('ch-1')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(`${bridgeCallbackUrl}/hangup`)
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual({ channelId: 'ch-1' })
      expect(init.headers['X-Bridge-Signature']).toBeDefined()
      expect(init.headers['X-Bridge-Timestamp']).toBeDefined()
    })
  })

  describe('ringVolunteers', () => {
    it('POSTs ring command and returns callSids', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ channelIds: ['cs-v1', 'cs-v2'] }),
      } as unknown as Response)

      const sids = await adapter.ringVolunteers({
        callSid: 'cs-parent',
        callerNumber: '+15551111111',
        volunteers: [
          { phone: '+15552222222', callToken: 'token-a' },
          { phone: '+15553333333', callToken: 'token-b' },
        ],
        callbackUrl: 'https://example.com/callback',
        hubId: 'hub-1',
      })

      expect(sids).toEqual(['cs-v1', 'cs-v2'])
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(`${bridgeCallbackUrl}/ring`)
      const body = JSON.parse(init.body)
      expect(body.parentCallSid).toBe('cs-parent')
      // The bridge presents the hotline number on every phone leg and is never handed
      // the caller's number to send outward (#3650) — absent from the whole body.
      expect(body).not.toHaveProperty('callerNumber')
      expect(JSON.stringify(body)).not.toContain('5551111111')
      expect(body.volunteers).toHaveLength(2)
      expect(body.callbackUrl).toBe('https://example.com/callback')
      expect(body.hubId).toBe('hub-1')
    })

    it('forwards the push ref with the in-app legs, and not for a phone-only ring (#1019)', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ channelIds: ['cs-v1'] }),
      } as unknown as Response)

      await adapter.ringVolunteers({
        callSid: 'cs-parent',
        callerNumber: '+15551111111',
        volunteers: [],
        appTargets: [{ sipEndpoint: 'vol_0123456789abcdef_ring', callToken: 'token-app' }],
        pushRef: '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6',
        callbackUrl: 'https://example.com/callback',
      })
      await adapter.ringVolunteers({
        callSid: 'cs-parent',
        callerNumber: '+15551111111',
        volunteers: [{ phone: '+15552222222', callToken: 'token-a' }],
        pushRef: '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6',
        callbackUrl: 'https://example.com/callback',
      })

      expect(JSON.parse(fetchMock.mock.calls[0][1].body).pushRef).toBe('3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6')
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('pushRef')
    })

    // #1136: the bridge answers a total outage (every leg refused by the PBX/trunk) with a
    // machine-readable 502, which must surface as AllDialsFailedError so services/ringing.ts
    // retries, the circuit breaker sees it, and the call reports a telephony failure.
    it('rejects with AllDialsFailedError when the bridge reports every dial failed (total outage, #1136)', async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => ({ ok: false, error: 'all-dials-failed', attempted: 2 }),
      } as unknown as Response)

      const err = await adapter.ringVolunteers({
        callSid: 'cs-parent',
        callerNumber: '+15551111111',
        volunteers: [{ phone: '+15552222222', callToken: 'token-a' }],
        callbackUrl: 'https://example.com/callback',
      }).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(AllDialsFailedError)
      expect((err as AllDialsFailedError).attempted).toBe(2)
    })

    // A caller who hung up before the bridge rang anyone comes back as an empty 200. That
    // is not an outage: it must not be counted as one or trip the breaker (#1136).
    it('returns an empty list when the bridge placed no legs because the caller already left', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, channelIds: [] }),
      } as unknown as Response)

      const sids = await adapter.ringVolunteers({
        callSid: 'cs-parent',
        callerNumber: '+15551111111',
        volunteers: [{ phone: '+15552222222', callToken: 'token-a' }],
        callbackUrl: 'https://example.com/callback',
      })

      expect(sids).toEqual([])
    })

    it('does not mistake any other bridge failure for a total outage', async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({ ok: false, error: 'Command failed' }),
      } as unknown as Response)

      const err = await adapter.ringVolunteers({
        callSid: 'cs-parent',
        callerNumber: '+15551111111',
        volunteers: [{ phone: '+15552222222', callToken: 'token-a' }],
        callbackUrl: 'https://example.com/callback',
      }).catch((e: unknown) => e)

      expect(err).not.toBeInstanceOf(AllDialsFailedError)
      expect((err as Error).message).toBe('test bridge request failed: 500 Internal Server Error')
    })

    it('throws when bridge request fails', async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as Response)

      await expect(
        adapter.ringVolunteers({
          callSid: 'cs-parent',
          callerNumber: '+15551111111',
          volunteers: [{ phone: '+15552222222', callToken: 'token-a' }],
          callbackUrl: 'https://example.com/callback',
        })
      ).rejects.toThrow('test bridge request failed: 500 Internal Server Error')
    })
  })

  describe('cancelRinging', () => {
    it('POSTs cancel-ringing command', async () => {
      fetchMock.mockResolvedValue({ ok: true, headers: { get: () => '' } } as unknown as Response)
      await adapter.cancelRinging(['cs-1', 'cs-2'], 'cs-2')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(`${bridgeCallbackUrl}/cancel-ringing`)
      const body = JSON.parse(init.body)
      expect(body.channelIds).toEqual(['cs-1', 'cs-2'])
      expect(body.exceptId).toBe('cs-2')
    })
  })

  describe('getCallRecording', () => {
    it('fetches recording by callSid and returns ArrayBuffer', async () => {
      const audioBase64 = btoa('fake-audio-data')
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ audio: audioBase64 }),
      } as unknown as Response)

      const result = await adapter.getCallRecording('cs-1')
      expect(result).not.toBeNull()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe(`${bridgeCallbackUrl}/recordings/call/cs-1`)
    })

    it('returns null when bridge returns non-JSON', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'text/plain' },
      } as unknown as Response)

      const result = await adapter.getCallRecording('cs-1')
      expect(result).toBeNull()
    })

    it('returns null on fetch error', async () => {
      fetchMock.mockRejectedValue(new Error('network error'))
      const result = await adapter.getCallRecording('cs-1')
      expect(result).toBeNull()
    })
  })

  describe('getRecordingAudio', () => {
    it('fetches recording by recordingSid', async () => {
      const audioBase64 = btoa('more-fake-audio')
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ audio: audioBase64 }),
      } as unknown as Response)

      const result = await adapter.getRecordingAudio('rec-1')
      expect(result).not.toBeNull()
      const [url] = fetchMock.mock.calls[0]
      expect(url).toBe(`${bridgeCallbackUrl}/recordings/rec-1`)
    })
  })

  // #2297: the PBX's stored file is deleted through the bridge — fail loudly.
  describe('deleteRecording', () => {
    it('sends a signed DELETE for the recording name and resolves on 200', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true }),
      } as unknown as Response)
      await expect(adapter.deleteRecording('voicemail-chan.1')).resolves.toBeUndefined()
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(`${bridgeCallbackUrl}/recordings/voicemail-chan.1`)
      expect((init as RequestInit).method).toBe('DELETE')
      expect((init as RequestInit).headers).toMatchObject({ 'X-Bridge-Signature': expect.any(String) })
    })

    it('rejects when the bridge could not delete', async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({ error: 'Command failed' }),
      } as unknown as Response)
      await expect(adapter.deleteRecording('voicemail-chan.1')).rejects.toThrow(/recording deletion failed/)
    })
  })

  describe('probeRecordingPosture', () => {
    it('reports both unknown: PBX dialplan recording does not pass through the bridge', async () => {
      const posture = await adapter.probeRecordingPosture({ trackedRecordings: async () => new Set() })
      expect(posture.recording).toMatchObject({ state: 'unknown' })
      expect(posture.transcription).toMatchObject({ state: 'unknown' })
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})

describe('AsteriskAdapter', () => {
  let adapter: AsteriskAdapter
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    adapter = new AsteriskAdapter(
      '+15551234567',
      'https://bridge.example.com',
      'bridge-secret',
    )
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('getEndpointFormat', () => {
    it('returns PJSIP endpoint format', () => {
      expect(adapter.getEndpointFormat('+15552222222')).toBe('PJSIP/+15552222222@trunk')
    })
  })

  describe('getPbxType', () => {
    it('returns asterisk', () => {
      expect(adapter.getPbxType()).toBe('asterisk')
    })
  })

  describe('handleLanguageMenu', () => {
    it('returns auto-redirect when only 1 language enabled', async () => {
      const res = await adapter.handleLanguageMenu({
        callSid: 'CA123',
        callerNumber: '+15559876543',
        hotlineName: 'Test Hotline',
        enabledLanguages: ['en'],
        speechUrl: fakeSpeech,
      })
      expect(res.contentType).toBe('application/json')
      const body = JSON.parse(res.body)
      expect(body.commands).toHaveLength(1)
      expect(body.commands[0]).toMatchObject({
        action: 'gather',
        numDigits: 0,
        timeout: 0,
        callbackEvent: 'language_selected',
        metadata: { auto: '1', forceLang: 'en' },
      })
    })

    it('announces each language as generated speech, then gathers the digit', async () => {
      const res = await adapter.handleLanguageMenu({
        callSid: 'CA123',
        callerNumber: '+15559876543',
        hotlineName: 'Test Hotline',
        enabledLanguages: ['en', 'es'],
        speechUrl: fakeSpeech,
      })
      expect(res.contentType).toBe('application/json')
      const body = JSON.parse(res.body)
      expect(body.commands.length).toBeGreaterThanOrEqual(2)
      const gather = body.commands.find((c: { action: string }) => c.action === 'gather')
      expect(gather).toBeDefined()
      expect(gather.numDigits).toBe(1)
      expect(gather.timeout).toBe(8)
      const announced = body.commands.filter((c: { action: string }) => c.action === 'play').map((c: { url: string }) => spoken(c.url))
      expect(announced.map((a: { locale: string }) => a.locale)).toEqual(['en', 'es'])
    })

    it('uses custom audio URLs in incoming call when provided', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: true,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        audioUrls: { 'rateLimited:en': 'https://example.com/rate-limited.mp3' },
      })
      const body = JSON.parse(res.body)
      // The upload plays where it was uploaded; the greeting nobody uploaded is generated.
      const urls = body.commands.filter((c: { action: string }) => c.action === 'play').map((c: { url: string }) => c.url)
      expect(urls).toHaveLength(2)
      expect(spoken(urls[0])?.locale).toBe('en')
      expect(urls[1]).toBe('https://example.com/rate-limited.mp3')
    })
  })

  describe('handleIncomingCall', () => {
    it('returns rate-limited response when rateLimited=true', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: true,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
      })
      const body = JSON.parse(res.body)
      // Greeting, then the rate-limit message, then hang up.
      expect(body.commands).toHaveLength(3)
      expect(body.commands[2]).toEqual({ action: 'hangup' })
    })

    it('returns CAPTCHA gather when voiceCaptchaEnabled and captchaDigits provided', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: true,
        rateLimited: false,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        captchaDigits: '1234',
      })
      const body = JSON.parse(res.body)
      // Greeting, the CAPTCHA prompt, each digit, the star hint, then collect them.
      expect(body.commands).toHaveLength(8)
      expect(body.commands.slice(2, 6).map((c: { url: string }) => spoken(c.url))).toEqual(
        ['1', '2', '3', '4'].map((digit) => ({ locale: 'en', digit })),
      )
      expect(spoken(body.commands[6].url)).toEqual({ locale: 'en', text: getPrompt('captchaRepeatHint', 'en') })
      const gather = body.commands[7]
      expect(gather.action).toBe('gather')
      expect(gather.numDigits).toBe(4)
      expect(gather.timeout).toBe(10)
      expect(gather.callbackEvent).toBe('captcha_response')
      expect(gather.metadata.callSid).toBe('CA123')
    })

    it('returns queue command for normal call', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: false,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
      })
      const body = JSON.parse(res.body)
      const queue = body.commands.find((c: { action: string }) => c.action === 'queue')
      expect(queue).toBeDefined()
      expect(queue.queueName).toBe('CA123')
      expect(queue.waitMusicEvent).toBe('wait_music')
      expect(queue.exitEvent).toBe('queue_exit')
    })

    it("plays the fallback language's upload, not generated speech, to a caller no voice speaks (#1347)", async () => {
      // Tagalog has no offline voice: its prompts fall back to English — and
      // an English recording still beats English generated speech.
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+639170000000',
        voiceCaptchaEnabled: false,
        rateLimited: false,
        callerLanguage: 'tl',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        audioUrls: { 'pleaseHold:en': 'https://example.com/hold-en.wav' },
      })
      const body = JSON.parse(res.body)
      const urls = body.commands.filter((c: { action: string }) => c.action === 'play').map((c: { url: string }) => c.url)
      expect(spoken(urls[0])?.locale).toBe('en')
      expect(urls[1]).toBe('https://example.com/hold-en.wav')
    })

    it("plays the caller's own-language upload over everything else", async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+639170000000',
        voiceCaptchaEnabled: false,
        rateLimited: false,
        callerLanguage: 'tl',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        audioUrls: { 'pleaseHold:tl': 'https://example.com/hold-tl.wav', 'pleaseHold:en': 'https://example.com/hold-en.wav' },
      })
      const body = JSON.parse(res.body)
      const urls = body.commands.filter((c: { action: string }) => c.action === 'play').map((c: { url: string }) => c.url)
      expect(urls[1]).toBe('https://example.com/hold-tl.wav')
    })

    it('uses custom audio URLs when provided', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: false,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        audioUrls: { 'greeting:en': 'https://example.com/greeting.wav', 'pleaseHold:en': 'https://example.com/hold.wav' },
      })
      const body = JSON.parse(res.body)
      const plays = body.commands.filter((c: { action: string }) => c.action === 'play')
      expect(plays.map((p: { url: string }) => p.url)).toEqual(['https://example.com/greeting.wav', 'https://example.com/hold.wav'])
    })
  })

  describe('handleCaptchaResponse', () => {
    it('returns queue on pass', async () => {
      const res = await adapter.handleCaptchaResponse({
        outcome: 'pass', callSid: 'CA123', callerLanguage: 'en', speechUrl: fakeSpeech,
      })
      const body = JSON.parse(res.body)
      const queue = body.commands.find((c: { action: string }) => c.action === 'queue')
      expect(queue).toBeDefined()
      expect(body.commands.some((c: { action: string }) => c.action === 'hangup')).toBe(false)
    })

    it('on retry challenges again: retry prompt first, a gather last, no hangup and no queue', async () => {
      const res = await adapter.handleCaptchaResponse({
        outcome: 'retry', digitsToSpeak: '5678', round: 1, callSid: 'CA123', callerLanguage: 'en', speechUrl: fakeSpeech,
      })
      const body = JSON.parse(res.body)
      expect(spoken(body.commands[0].url)).toEqual({ locale: 'en', text: getPrompt('captchaRetry', 'en') })
      expect(body.commands.at(-1)).toMatchObject({ action: 'gather', numDigits: 4, callbackEvent: 'captcha_response' })
      expect(body.commands.some((c: { action: string }) => c.action === 'hangup')).toBe(false)
      expect(body.commands.some((c: { action: string }) => c.action === 'queue')).toBe(false)
    })
  })

  // #1505 — `record` is the SIP bridge's per-bridge opt-in, not a constant.
  describe('handleCallAnswered', () => {
    const bridgeCommands = async (recordCall: boolean) => {
      const res = await adapter.handleCallAnswered({
        recordCall,
        parentCallSid: 'CA-parent',
        callbackUrl: 'https://example.com',
        userPubkey: 'pk123',
      })
      return JSON.parse(res.body).commands
    }

    it('bridges without recording when recording is off', async () => {
      const commands = await bridgeCommands(false)
      expect(commands).toHaveLength(1)
      expect(commands[0]).toEqual({
        action: 'bridge',
        queueName: 'CA-parent',
        record: false,
      })
    })

    it('bridges with recording when recording is on', async () => {
      const commands = await bridgeCommands(true)
      expect(commands).toHaveLength(1)
      expect(commands[0]).toEqual({
        action: 'bridge',
        queueName: 'CA-parent',
        record: true,
      })
    })
  })

  describe('handleVoicemail', () => {
    it('returns record command with default maxDuration', async () => {
      const res = await adapter.handleVoicemail({
        callSid: 'CA123',
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        callbackUrl: 'https://example.com',
      })
      const body = JSON.parse(res.body)
      const record = body.commands.find((c: { action: string }) => c.action === 'record')
      expect(record).toBeDefined()
      expect(record.maxDuration).toBe(120)
      expect(record.finishOnKey).toBe('#')
      expect(record.callbackEvent).toBe('recording_complete')
    })

    it('uses custom maxRecordingSeconds', async () => {
      const res = await adapter.handleVoicemail({
        callSid: 'CA123',
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        callbackUrl: 'https://example.com',
        maxRecordingSeconds: 300,
      })
      const body = JSON.parse(res.body)
      const record = body.commands.find((c: { action: string }) => c.action === 'record')
      expect(record.maxDuration).toBe(300)
    })
  })

  describe('handleWaitMusic', () => {
    it('returns leave_queue when queueTime exceeds timeout', async () => {
      const res = await adapter.handleWaitMusic('en', undefined, 100, 90, fakeSpeech)
      const body = JSON.parse(res.body)
      expect(body.commands).toEqual([{ action: 'leave_queue' }])
    })

    it('returns hold music when within timeout', async () => {
      const res = await adapter.handleWaitMusic('en', undefined, 30, 90, fakeSpeech)
      const body = JSON.parse(res.body)
      expect(body.commands.length).toBe(1)
      expect(spoken(body.commands[0].url)).toEqual({ locale: 'en', text: getPrompt('waitMessage', 'en') })
    })

    it('uses custom audio URL for the wait message', async () => {
      const res = await adapter.handleWaitMusic('en', { 'waitMessage:en': 'https://example.com/hold.mp3' }, 30, 90, fakeSpeech)
      const body = JSON.parse(res.body)
      expect(body.commands[0].action).toBe('play')
      expect(body.commands[0].url).toBe('https://example.com/hold.mp3')
    })
  })

  describe('rejectCall', () => {
    it('returns hangup with reason', () => {
      const res = adapter.rejectCall()
      const body = JSON.parse(res.body)
      expect(body.commands).toEqual([{ action: 'hangup', reason: 'rejected' }])
    })
  })

  describe('handleVoicemailComplete', () => {
    it('returns thank you and hangup', () => {
      const res = adapter.handleVoicemailComplete('en', fakeSpeech)
      const body = JSON.parse(res.body)
      expect(body.commands).toHaveLength(2)
      expect(spoken(body.commands[0].url)).toEqual({ locale: 'en', text: getVoicemailThanks('en') })
      expect(getVoicemailThanks('en')).not.toBe('')
      expect(body.commands[1]).toEqual({ action: 'hangup' })
    })
  })

  describe('emptyResponse', () => {
    it('returns empty commands array', () => {
      const res = adapter.emptyResponse()
      const body = JSON.parse(res.body)
      expect(body.commands).toEqual([])
    })
  })
})

describe('FreeSwitchAdapter', () => {
  let adapter: FreeSwitchAdapter
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    adapter = new FreeSwitchAdapter(
      '+15551234567',
      'https://bridge.example.com',
      'bridge-secret',
      'https://api.example.com',
    )
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('getEndpointFormat', () => {
    it('returns sofia endpoint format', () => {
      expect(adapter.getEndpointFormat('+15552222222')).toBe('sofia/internal/+15552222222@trunk')
    })
  })

  describe('getPbxType', () => {
    it('returns freeswitch', () => {
      expect(adapter.getPbxType()).toBe('freeswitch')
    })
  })

  describe('handleLanguageMenu', () => {
    it('returns auto-redirect when only 1 language enabled', async () => {
      const res = await adapter.handleLanguageMenu({
        callSid: 'CA123',
        callerNumber: '+15559876543',
        hotlineName: 'Test Hotline',
        enabledLanguages: ['en'],
        speechUrl: fakeSpeech,
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('caller_lang=en')
      expect(res.body).toContain('call_phase=language_selected')
      expect(res.body).toContain('/api/telephony/incoming')
    })

    it('appends hub param when hubId provided', async () => {
      const res = await adapter.handleLanguageMenu({
        callSid: 'CA123',
        callerNumber: '+15559876543',
        hotlineName: 'Test Hotline',
        enabledLanguages: ['en'],
        speechUrl: fakeSpeech,
        hubId: 'hub-123',
      })
      expect(res.body).toContain('hub=hub-123')
    })

    it('forces English instead of a menu for [en, tl] — no offline voice speaks Tagalog (#657, #1347)', async () => {
      const res = await adapter.handleLanguageMenu({
        callSid: 'CA123',
        callerNumber: '+15559876543',
        hotlineName: 'Test Hotline',
        enabledLanguages: ['en', 'tl'],
        speechUrl: fakeSpeech,
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).not.toContain('<bind')
      expect(res.body).not.toContain('<speak')
      expect(res.body).toContain('caller_lang=en')
      expect(res.body).toContain('/api/telephony/incoming')
    })
  })

  describe('handleIncomingCall', () => {
    it('returns rate-limited response when rateLimited=true', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: true,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<hangup/>')
    })

    it('returns CAPTCHA bind when voiceCaptchaEnabled and captchaDigits provided', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: true,
        rateLimited: false,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        captchaDigits: '1234',
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<bind')
      expect(res.body).toContain('/api/telephony/captcha')
      expect(res.body).toContain('value="captcha"')
    })

    it('returns park for normal call', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: false,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<execute application="park"/>')
      expect(res.body).toContain('value="queue"')
      expect(res.body).toContain('value="CA123"')
    })

    it('uses custom audio URLs when provided', async () => {
      const res = await adapter.handleIncomingCall({
        callRecordingEnabled: false,
        callSid: 'CA123',
        callerNumber: '+15559876543',
        voiceCaptchaEnabled: false,
        rateLimited: false,
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        hotlineName: 'Test',
        audioUrls: { 'greeting:en': 'https://example.com/greeting.wav', 'pleaseHold:en': 'https://example.com/hold.wav' },
      })
      expect(res.body).toContain('playback file="https://example.com/greeting.wav"')
      expect(res.body).toContain('playback file="https://example.com/hold.wav"')
    })
  })

  describe('handleCaptchaResponse', () => {
    it('returns park on pass', async () => {
      const res = await adapter.handleCaptchaResponse({
        outcome: 'pass', callSid: 'CA123', callerLanguage: 'en', speechUrl: fakeSpeech,
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<execute application="park"/>')
      expect(res.body).not.toContain('<hangup/>')
    })

    it('on retry binds the answer again and never hangs up or parks', async () => {
      const res = await adapter.handleCaptchaResponse({
        outcome: 'retry', digitsToSpeak: '5678', round: 1, callSid: 'CA123', callerLanguage: 'en', speechUrl: fakeSpeech,
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<bind strip="#">')
      expect(res.body).not.toContain('<hangup/>')
      expect(res.body).not.toContain('<execute application="park"/>')
    })
  })

  describe('handleCallAnswered', () => {
    it('returns intercept command', async () => {
      const res = await adapter.handleCallAnswered({
        recordCall: false,
        parentCallSid: 'CA-parent',
        callbackUrl: 'https://example.com',
        userPubkey: 'pk123',
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<execute application="intercept"')
      expect(res.body).toContain('CA-parent')
    })

    // #1505 — this is the one adapter that never recorded. Pin that: it must not
    // record even when the hub setting is on, so turning the setting on can never
    // start writing audio on a FreeSWITCH deployment by surprise.
    it('never records, even when the hub has recording enabled', async () => {
      for (const recordCall of [false, true]) {
        const res = await adapter.handleCallAnswered({
          recordCall,
          parentCallSid: 'CA-parent',
          callbackUrl: 'https://example.com',
          userPubkey: 'pk123',
        })
        expect(res.body).toContain('<execute application="intercept"')
        expect(res.body).not.toContain('<record')
        expect(res.body).not.toContain('/api/telephony/call-recording')
      }
    })
  })

  describe('handleVoicemail', () => {
    it('returns record command with default limit', async () => {
      const res = await adapter.handleVoicemail({
        callSid: 'CA123',
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        callbackUrl: 'https://example.com',
      })
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<record')
      expect(res.body).toContain('limit="120"')
      expect(res.body).toContain('/api/telephony/voicemail-recording')
    })

    it('uses custom maxRecordingSeconds', async () => {
      const res = await adapter.handleVoicemail({
        callSid: 'CA123',
        callerLanguage: 'en',
        speechUrl: fakeSpeech,
        callbackUrl: 'https://example.com',
        maxRecordingSeconds: 300,
      })
      expect(res.body).toContain('limit="300"')
    })
  })

  describe('handleWaitMusic', () => {
    it('returns transfer to voicemail when queueTime exceeds timeout', async () => {
      const res = await adapter.handleWaitMusic('en', undefined, 100, 90, fakeSpeech)
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<execute application="transfer"')
      expect(res.body).toContain('voicemail')
    })

    it('returns wait message when within timeout', async () => {
      const res = await adapter.handleWaitMusic('en', undefined, 30, 90, fakeSpeech)
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain(`<playback file="${fakeSpeech(getPrompt('waitMessage', 'en'), 'en')}"/>`)
    })

    it('uses custom audio URL for wait music', async () => {
      const res = await adapter.handleWaitMusic('en', { 'waitMessage:en': 'https://example.com/wait.mp3' }, 30, 90, fakeSpeech)
      expect(res.body).toContain('playback file="https://example.com/wait.mp3"')
    })
  })

  describe('rejectCall', () => {
    it('returns hangup with CALL_REJECTED cause', () => {
      const res = adapter.rejectCall()
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('cause="CALL_REJECTED"')
    })
  })

  describe('handleVoicemailComplete', () => {
    it('returns thank you and hangup', () => {
      const res = adapter.handleVoicemailComplete('en', fakeSpeech)
      expect(res.contentType).toBe('text/xml')
      // The voicemail thank-you, not the CAPTCHA "please hold while we connect you".
      expect(res.body).toContain(`<playback file="${fakeSpeech(getVoicemailThanks('en'), 'en')}"/>`)
      expect(res.body).toContain('<hangup/>')
    })
  })

  describe('emptyResponse', () => {
    it('returns empty XML document', () => {
      const res = adapter.emptyResponse()
      expect(res.contentType).toBe('text/xml')
      expect(res.body).toContain('<document type="xml/freeswitch-httapi">')
    })
  })
})
