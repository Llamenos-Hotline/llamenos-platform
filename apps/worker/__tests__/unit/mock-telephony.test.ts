import { describe, it, expect } from 'vitest'
import {
  MockTelephonyAdapter,
  MockTelephonyRefusedError,
  isMockTelephonyAllowed,
  mockTelephonyRefusalReason,
  assertMockTelephonyAllowed,
  recoverMockRecording,
  mockCallTrace,
  mockWebhookSignature,
  MOCK_SIGNATURE_HEADER,
} from '@worker/telephony/mock'
import { getTelephonyFromService, getHubTelephonyFromService } from '@worker/lib/service-factories'
import type { Env } from '@worker/types'
import type { TelephonyProviderConfig } from '@shared/types'

/**
 * The configuration in which the mock provider is constructible, as of #1604:
 * `devSurfacesEnabled` (apps/worker/lib/dev-surfaces.ts) — an ENVIRONMENT on the
 * ['development', 'staging'] allowlist, the explicit flag, and a >= 32-char
 * secret on anything but `development`. It used to be
 * `{ ENVIRONMENT: 'demo', DEMO_MODE: 'true', DEMO_MODE_CONFIRM: 'DESTROY_ALL_DATA' }`.
 */
const ALLOWED = {
  ENVIRONMENT: 'development',
  DEV_ROUTES_ENABLED: 'true',
  DEV_RESET_SECRET: 'a'.repeat(32),
}

describe('mock telephony environment guard', () => {
  it.each(['development', 'staging'])('is allowed in %s with the flag and a strong secret', (environment) => {
    expect(isMockTelephonyAllowed({ ...ALLOWED, ENVIRONMENT: environment })).toBe(true)
    expect(() => assertMockTelephonyAllowed({ ...ALLOWED, ENVIRONMENT: environment })).not.toThrow()
  })

  it('refuses in production even with every other flag set', () => {
    for (const environment of ['production', 'Production', ' production ']) {
      const env = { ...ALLOWED, ENVIRONMENT: environment }
      expect(isMockTelephonyAllowed(env)).toBe(false)
      expect(mockTelephonyRefusalReason(env)).toBe('ENVIRONMENT=production never serves /api/test-*')
      expect(() => new MockTelephonyAdapter(env, '+15555550100')).toThrow(MockTelephonyRefusedError)
    }
  })

  it('refuses when ENVIRONMENT is unset or unrecognised (fail closed)', () => {
    expect(isMockTelephonyAllowed({ ...ALLOWED, ENVIRONMENT: undefined })).toBe(false)
    expect(isMockTelephonyAllowed({ ...ALLOWED, ENVIRONMENT: 'prod' })).toBe(false)
    expect(isMockTelephonyAllowed({ ...ALLOWED, ENVIRONMENT: '' })).toBe(false)
  })

  // #1604 moved this gate from DEMO_MODE + DEMO_MODE_CONFIRM onto
  // `devSurfacesEnabled` — the same declaration that opens `/api/test-*`. These
  // assert the three factors that predicate requires, in place of the two demo
  // flags that used to stand here.
  it('refuses without DEV_ROUTES_ENABLED=true', () => {
    expect(isMockTelephonyAllowed({ ...ALLOWED, DEV_ROUTES_ENABLED: undefined })).toBe(false)
    expect(isMockTelephonyAllowed({ ...ALLOWED, DEV_ROUTES_ENABLED: 'false' })).toBe(false)
    expect(isMockTelephonyAllowed({ ...ALLOWED, DEV_ROUTES_ENABLED: '1' })).toBe(false)
  })

  it('refuses on a reachable environment without a strong secret', () => {
    const staging = { ...ALLOWED, ENVIRONMENT: 'staging' }
    expect(isMockTelephonyAllowed({ ...staging, DEV_RESET_SECRET: undefined })).toBe(false)
    expect(isMockTelephonyAllowed({ ...staging, DEV_RESET_SECRET: 'short' })).toBe(false)
    expect(isMockTelephonyAllowed({ ...staging, DEV_RESET_SECRET: 'a'.repeat(32) })).toBe(true)
  })

  it('refuses the demo environment name the old gate allowed', () => {
    // The removed gate accepted ENVIRONMENT=demo; the dev-surface allowlist is
    // ['development', 'staging'] only, so this is now strictly narrower.
    expect(isMockTelephonyAllowed({ ...ALLOWED, ENVIRONMENT: 'demo' })).toBe(false)
  })
})

describe('MockTelephonyAdapter', () => {
  const adapter = new MockTelephonyAdapter(ALLOWED, '+15555550100')

  it('never validates an inbound webhook when no signing secret was configured', async () => {
    const url = 'http://x/api/telephony/incoming'
    const body = '{"callSid":"c1"}'
    expect(await adapter.validateWebhook(new Request(url, { method: 'POST', body }))).toBe(false)
    // Not even one "signed" with an empty secret.
    const headers = { [MOCK_SIGNATURE_HEADER]: mockWebhookSignature('', url, body) }
    expect(await adapter.validateWebhook(new Request(url, { method: 'POST', body, headers }))).toBe(false)
  })

  describe('with a webhook signing secret (#1052)', () => {
    const secret = 's'.repeat(32)
    const signed = new MockTelephonyAdapter(ALLOWED, '+15555550100', secret)
    const url = 'http://x/api/telephony/language-selected?hub=h1'
    const body = '{"callSid":"c1","digits":"1"}'
    const post = (sig: string | undefined, u = url, b = body) =>
      new Request(u, { method: 'POST', body: b, headers: sig ? { [MOCK_SIGNATURE_HEADER]: sig } : {} })

    it('accepts a webhook signed over its URL and body', async () => {
      expect(await signed.validateWebhook(post(mockWebhookSignature(secret, url, body)))).toBe(true)
    })

    it('refuses an unsigned webhook, a wrong secret, and a signature moved to another URL or body', async () => {
      expect(await signed.validateWebhook(post(undefined))).toBe(false)
      expect(await signed.validateWebhook(post(mockWebhookSignature('t'.repeat(32), url, body)))).toBe(false)
      const sig = mockWebhookSignature(secret, url, body)
      expect(await signed.validateWebhook(post(sig, 'http://x/api/telephony/language-selected?hub=h2'))).toBe(false)
      expect(await signed.validateWebhook(post(sig, url, '{"callSid":"c1","digits":"2"}'))).toBe(false)
    })

    it('verifies over WEBHOOK_BASE_URL, as the real providers do', async () => {
      const behindProxy = new MockTelephonyAdapter(ALLOWED, '+15555550100', secret, 'https://public.example')
      const publicUrl = 'https://public.example/api/telephony/language-selected?hub=h1'
      expect(await behindProxy.validateWebhook(post(mockWebhookSignature(secret, publicUrl, body)))).toBe(true)
      expect(await behindProxy.validateWebhook(post(mockWebhookSignature(secret, url, body)))).toBe(false)
    })

    it('keys replay on exactly what is signed', async () => {
      const a = await signed.webhookReplayKey(post(undefined))
      expect(await signed.webhookReplayKey(post(undefined))).toBe(a)
      expect(await signed.webhookReplayKey(post(undefined, url.replace('h1', 'h2')))).not.toBe(a)
    })
  })

  it('traces what it was asked to dial, cancel and hang up, per call', async () => {
    const callSid = `mock-call-trace-${crypto.randomUUID()}`
    const legs = await adapter.ringVolunteers({
      callSid,
      callerNumber: '+15550001111',
      volunteers: [{ phone: '+15550002222', callToken: 'tok/1' }, { phone: '+15550003333', callToken: 'tok2' }],
      callbackUrl: 'http://x',
      hubId: 'hub-1',
    })
    const trace = mockCallTrace(callSid)!
    expect(trace).toMatchObject({ hubId: 'hub-1', callSid, cancelledLegSids: [], hungUp: false })
    expect(trace.legs.map(l => l.legSid)).toEqual(legs)
    expect(trace.legs[0]).toMatchObject({
      to: '+15550002222',
      answerUrl: 'http://x/api/telephony/user-answer?callToken=tok%2F1',
      statusUrl: 'http://x/api/telephony/call-status?callToken=tok%2F1',
    })
    await adapter.cancelRinging(legs, legs[1])
    await adapter.hangupCall(callSid)
    expect(mockCallTrace(callSid)).toMatchObject({ cancelledLegSids: [legs[0]], hungUp: true })
  })

  it('rings volunteers without any network call and records the action', async () => {
    const legs = await adapter.ringVolunteers({
      callSid: 'mock-call-1',
      callerNumber: '+15550001111',
      volunteers: [{ phone: '+15550002222', callToken: 't1' }, { phone: '+15550003333', callToken: 't2' }],
      callbackUrl: 'http://x',
    })
    expect(legs).toHaveLength(2)
    expect(adapter.actions).toContainEqual({ type: 'ring', callSid: 'mock-call-1', legs: 2 })
  })

  it('records hangup and cancel-ringing', async () => {
    await adapter.hangupCall('mock-call-1')
    await adapter.cancelRinging(['a', 'b'], 'a')
    expect(adapter.actions).toContainEqual({ type: 'hangup', callSid: 'mock-call-1' })
    expect(adapter.actions).toContainEqual({ type: 'cancel-ringing', callSids: ['a', 'b'], exceptSid: 'a' })
  })

  it('parses JSON webhook payloads and defaults the called number to its hotline', async () => {
    const req = new Request('http://x', { method: 'POST', body: JSON.stringify({ callSid: 'c1', callerNumber: '+15550001111' }) })
    expect(await adapter.parseIncomingWebhook(req)).toEqual({ callSid: 'c1', callerNumber: '+15550001111', calledNumber: '+15555550100' })
  })

  it('deletes a recording, and refuses the undeletable ones loudly (#2297)', async () => {
    await adapter.deleteRecording('mock-rec-1')
    expect(adapter.actions).toContainEqual({ type: 'delete-recording', recordingSid: 'mock-rec-1' })
    await expect(adapter.deleteRecording('mock-undeletable-1')).rejects.toThrow(/refuses to delete/)
  })

  it('stops refusing an undeletable handle only once the provider has recovered, and only once', async () => {
    await expect(adapter.deleteRecording('mock-undeletable-2')).rejects.toThrow(/refuses to delete/)
    recoverMockRecording('mock-undeletable-2')
    await expect(adapter.deleteRecording('mock-undeletable-2')).resolves.toBeUndefined()
    expect(adapter.actions).toContainEqual({ type: 'delete-recording', recordingSid: 'mock-undeletable-2' })
    await expect(adapter.deleteRecording('mock-undeletable-3')).rejects.toThrow(/refuses to delete/)
  })

  it('hands over audio only for an audible handle', async () => {
    expect(new TextDecoder().decode((await adapter.getRecordingAudio('mock-audio-1'))!)).toBe('mock audio of mock-audio-1')
    expect(await adapter.getRecordingAudio('mock-rec-1')).toBeNull()
  })

  it('reports its recording posture with evidence, never a bare off', async () => {
    const posture = await adapter.probeRecordingPosture({ trackedRecordings: async () => new Set() })
    expect(posture.recording).toMatchObject({ state: 'off', evidence: expect.any(String) })
    expect(posture.transcription).toMatchObject({ state: 'off', evidence: expect.any(String) })
  })

  it('returns non-Twilio, JSON mock responses', () => {
    expect(adapter.rejectCall().contentType).toBe('application/json')
    expect(JSON.parse(adapter.emptyResponse().body)).toMatchObject({ mock: true })
  })
})

describe('adapter factory selects the mock per hub, and refuses it where the dev surface is closed', () => {
  const mockConfig = { type: 'mock', phoneNumber: '+15555550100' } as unknown as TelephonyProviderConfig
  const settings = (hubConfig: TelephonyProviderConfig | null) => ({
    getHubTelephonyProvider: async () => hubConfig,
    getTelephonyProvider: async () => null,
  })
  const env = (over: Record<string, string>) => ({ ...over }) as unknown as Env

  it('returns a MockTelephonyAdapter for a hub configured with type mock on a test instance', async () => {
    const adapter = await getHubTelephonyFromService(env(ALLOWED), settings(mockConfig), 'hub-1')
    expect(adapter).toBeInstanceOf(MockTelephonyAdapter)
  })

  it('returns null (never a real provider fallback) in production with every other flag set', async () => {
    const withTwilioEnv = env({
      ...ALLOWED,
      ENVIRONMENT: 'production',
      TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
      TWILIO_AUTH_TOKEN: 'tok',
      TWILIO_PHONE_NUMBER: '+15550009999',
    })
    expect(await getHubTelephonyFromService(withTwilioEnv, settings(mockConfig), 'hub-1')).toBeNull()
    expect(await getTelephonyFromService(withTwilioEnv, { getTelephonyProvider: async () => mockConfig })).toBeNull()
  })

  it('returns null without DEV_ROUTES_ENABLED', async () => {
    expect(await getHubTelephonyFromService(env({ ...ALLOWED, DEV_ROUTES_ENABLED: '' }), settings(mockConfig), 'hub-1')).toBeNull()
  })
})
