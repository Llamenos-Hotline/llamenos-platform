/**
 * VoIP push outcomes are counted, and classified into the one distinction an
 * operator can act on (#2330): `credentials` means OUR APNs key / ntfy token was
 * refused, so no in-app volunteer is woken; `device` means that one device's
 * token is gone (an uninstalled app), which is ordinary and never pages.
 *
 * The APNs error is the real `ApnsError` class from `@fivesheepco/cloudflare-apns2`
 * (statusCode + response.reason), and the ntfy error is the client's own
 * `NtfyPublishError`, so the classifier is checked against the shapes the
 * libraries actually throw rather than a hand-written look-alike.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApnsError } from '@fivesheepco/cloudflare-apns2'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'
import type { Env } from '@worker/types/infra'
import { NtfyPublishError } from '@worker/lib/ntfy-client'
import { scrapeValue } from '../helpers/metrics-scrape'

const apnsSend = vi.hoisted(() => vi.fn())
const ntfySend = vi.hoisted(() => vi.fn())
const loggedErrors = vi.hoisted(() => vi.fn())

vi.mock('@fivesheepco/cloudflare-apns2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fivesheepco/cloudflare-apns2')>()),
  ApnsClient: vi.fn().mockImplementation(function () { return { send: apnsSend } }),
}))

vi.mock('@worker/lib/ntfy-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@worker/lib/ntfy-client')>()),
  NtfyClient: vi.fn().mockImplementation(function () { return { send: ntfySend } }),
}))

vi.mock('@worker/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@worker/lib/logger')>()
  return {
    ...actual,
    createLogger: (ns: string) => (ns === 'voip-push' ? { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: loggedErrors } : actual.createLogger(ns)),
  }
})

import { classifyApnsFailure, classifyNtfyFailure, dispatchVoipPushFromService } from '@worker/lib/voip-push'

// Deliberately readable prose, not hex: the token is opaque to the dispatch
// path (the APNs client is mocked), and a placeholder cannot be mistaken for
// real key material by secret scanning.
const DEVICE_TOKEN = 'synthetic-apns-device-token-not-a-real-secret'
const NTFY_ENDPOINT = 'https://ntfy.example.test/up-secrettopic123'

const env = {
  APNS_KEY_P8: 'key',
  APNS_KEY_ID: 'kid',
  APNS_TEAM_ID: 'team',
  NTFY_URL: 'https://ntfy.example.test',
} as Env

function apnsError(statusCode: number, reason: string): ApnsError {
  return new ApnsError({
    statusCode,
    notification: {} as never,
    response: { reason, timestamp: 0 },
  })
}

const sent = (transport: string) => scrapeValue('llamenos_voip_push_sent_total', `{transport="${transport}"}`)
const failed = (transport: string, reason: string) =>
  scrapeValue('llamenos_voip_push_failed_total', `{transport="${transport}",reason="${reason}"}`)

async function dispatch(platform: 'ios' | 'android', token: string): Promise<void> {
  const identity = { getVoipTokens: vi.fn().mockResolvedValue({ devices: [{ platform, voipToken: token }] }) }
  await dispatchVoipPushFromService(['pk-1'], 'push-ref-1', 'hub-1', env, identity as never)
}

describe('VoIP push outcome counters', () => {
  beforeEach(() => {
    apnsSend.mockReset().mockResolvedValue(undefined)
    ntfySend.mockReset().mockResolvedValue(true)
    loggedErrors.mockClear()
  })

  it('every series is published at 0 before the first push', async () => {
    // (Zero-initialisation of the whole registry is asserted in metrics-exposition-guard.)
    expect(await sent('apns')).not.toBeNaN()
    expect(await failed('apns', 'credentials')).not.toBeNaN()
    expect(await failed('ntfy', 'credentials')).not.toBeNaN()
  })

  it('counts a successful APNs push as sent', async () => {
    const [sentBefore, failedBefore] = [await sent('apns'), await failed('apns', 'credentials')]
    await dispatch('ios', DEVICE_TOKEN)
    expect(await sent('apns')).toBe(sentBefore + 1)
    expect(await failed('apns', 'credentials')).toBe(failedBefore)
  })

  it('an expired APNs provider token is a credentials failure', async () => {
    const before = await failed('apns', 'credentials')
    apnsSend.mockRejectedValue(apnsError(403, 'ExpiredProviderToken'))
    await dispatch('ios', DEVICE_TOKEN)
    expect(await failed('apns', 'credentials')).toBe(before + 1)
  })

  it('an invalid APNs signing key is a credentials failure', async () => {
    const [credBefore, otherBefore] = [await failed('apns', 'credentials'), await failed('apns', 'other')]
    // Verified against the installed APNs/JWT libraries: WebCrypto throws this
    // before fetch when the configured string cannot be used as an ECDSA key.
    apnsSend.mockRejectedValue(new DOMException('Unsupported key usage for an ECDSA key', 'SyntaxError'))
    await dispatch('ios', DEVICE_TOKEN)
    expect(await failed('apns', 'credentials')).toBe(credBefore + 1)
    expect(await failed('apns', 'other')).toBe(otherBefore)
  })

  it('a BadDeviceToken is a device failure, never a credentials one', async () => {
    const [deviceBefore, credBefore] = [await failed('apns', 'device'), await failed('apns', 'credentials')]
    apnsSend.mockRejectedValue(apnsError(400, 'BadDeviceToken'))
    await dispatch('ios', DEVICE_TOKEN)
    expect(await failed('apns', 'device')).toBe(deviceBefore + 1)
    expect(await failed('apns', 'credentials')).toBe(credBefore)
  })

  it('counts a successful ntfy push as sent', async () => {
    const before = await sent('ntfy')
    await dispatch('android', NTFY_ENDPOINT)
    expect(await sent('ntfy')).toBe(before + 1)
  })

  it('an ntfy 401 is a credentials failure and a 410 is a device failure', async () => {
    const [credBefore, deviceBefore] = [await failed('ntfy', 'credentials'), await failed('ntfy', 'device')]
    ntfySend.mockRejectedValueOnce(new NtfyPublishError(401, true))
    await dispatch('android', NTFY_ENDPOINT)
    expect(await failed('ntfy', 'credentials')).toBe(credBefore + 1)

    // NtfyClient.send returns false (rather than throwing) for a 404/410 endpoint.
    ntfySend.mockResolvedValueOnce(false)
    await dispatch('android', NTFY_ENDPOINT)
    expect(await failed('ntfy', 'device')).toBe(deviceBefore + 1)
    expect(await failed('ntfy', 'credentials')).toBe(credBefore + 1)
  })

  it('an ntfy refusal when no authorization was sent is other, never our credentials', async () => {
    const [credBefore, otherBefore] = [await failed('ntfy', 'credentials'), await failed('ntfy', 'other')]
    ntfySend.mockRejectedValueOnce(new NtfyPublishError(403, false))
    await dispatch('android', NTFY_ENDPOINT)
    expect(await failed('ntfy', 'other')).toBe(otherBefore + 1)
    expect(await failed('ntfy', 'credentials')).toBe(credBefore)
  })

  it('classifies anything else as other', async () => {
    const before = await failed('apns', 'other')
    apnsSend.mockRejectedValue(new Error('socket hang up'))
    await dispatch('ios', DEVICE_TOKEN)
    expect(await failed('apns', 'other')).toBe(before + 1)
    expect(classifyNtfyFailure(new NtfyPublishError(500))).toBe('other')
    expect(classifyNtfyFailure(new TypeError('fetch failed'))).toBe('other')
  })

  it('logs no part of the device token or the push endpoint', async () => {
    apnsSend.mockRejectedValue(apnsError(400, 'BadDeviceToken'))
    ntfySend.mockRejectedValue(new NtfyPublishError(500))
    await dispatch('ios', DEVICE_TOKEN)
    await dispatch('android', NTFY_ENDPOINT)

    expect(loggedErrors).toHaveBeenCalledTimes(2)
    const everything = JSON.stringify(loggedErrors.mock.calls)
    expect(everything).not.toContain(DEVICE_TOKEN.slice(0, 8))
    expect(everything).not.toContain('secrettopic123')
  })
})

describe('classifyApnsFailure', () => {
  it.each([
    [403, 'InvalidProviderToken', 'credentials'],
    [403, 'ExpiredProviderToken', 'credentials'],
    [403, 'MissingProviderToken', 'credentials'],
    [403, 'Forbidden', 'credentials'],
    [400, 'BadDeviceToken', 'device'],
    [410, 'Unregistered', 'device'],
    [400, 'DeviceTokenNotForTopic', 'device'],
    [429, 'TooManyRequests', 'other'],
    [500, 'InternalServerError', 'other'],
  ])('%i %s -> %s', (status, reason, expected) => {
    expect(classifyApnsFailure(apnsError(status, reason))).toBe(expected)
  })
})
