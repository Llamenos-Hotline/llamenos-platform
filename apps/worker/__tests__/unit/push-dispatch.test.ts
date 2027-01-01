/**
 * Unit tests for apps/worker/lib/push-dispatch.ts
 *
 * Tests push dispatcher factory, NoopPushDispatcher, RecordingPushDispatcher,
 * and test push log management.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createPushDispatcherFromService,
  recordTestPushPayload,
  getTestPushLog,
  clearTestPushLog,
} from '@worker/lib/push-dispatch'
import type { PushNotificationType, WakePayload, FullPushPayload, Env } from '@worker/types/infra'
import en from '../../../../packages/i18n/locales/en.json'

// What would go to Apple: the real payload builder, with only the network send replaced.
const apnsSent = vi.hoisted(() => [] as Array<{ aps: Record<string, unknown>; [key: string]: unknown }>)
vi.mock('@fivesheepco/cloudflare-apns2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fivesheepco/cloudflare-apns2')>()
  class ApnsClient {
    async send(notification: InstanceType<typeof actual.Notification>) {
      apnsSent.push(notification.buildApnsOptions())
      return notification
    }
  }
  return { ...actual, ApnsClient }
})

// Mock push-encryption (not needed for unit tests)
vi.mock('@worker/lib/push-encryption', () => ({
  encryptWakePayload: () => 'encrypted-wake',
  encryptFullPayload: () => 'encrypted-full',
}))

vi.mock('@worker/lib/ntfy-client', () => {
  const NtfyClient = vi.fn()
  NtfyClient.prototype.send = vi.fn().mockResolvedValue(true)
  NtfyClient.prototype.publishToTopic = vi.fn().mockResolvedValue(true)
  return { NtfyClient }
})

// ---------------------------------------------------------------------------
// Test push log
// ---------------------------------------------------------------------------

describe('test push log', () => {
  beforeEach(() => clearTestPushLog())

  it('records and retrieves push payloads', () => {
    const payload: WakePayload = { hubId: 'h1', type: 'message' }
    recordTestPushPayload(payload, 'pk-1')

    const log = getTestPushLog()
    expect(log).toHaveLength(1)
    expect(log[0].wakePayload.hubId).toBe('h1')
    expect(log[0].recipientPubkey).toBe('pk-1')
    expect(log[0].recordedAt).toBeDefined()
  })

  it('returns a copy (not the internal array)', () => {
    recordTestPushPayload({ hubId: 'h1', type: 'message' }, 'pk-1')
    const log1 = getTestPushLog()
    const log2 = getTestPushLog()
    expect(log1).not.toBe(log2)
    expect(log1).toEqual(log2)
  })

  it('clears the log', () => {
    recordTestPushPayload({ hubId: 'h1', type: 'message' }, 'pk-1')
    clearTestPushLog()
    expect(getTestPushLog()).toHaveLength(0)
  })

  it('caps at 50 entries', () => {
    for (let i = 0; i < 60; i++) {
      recordTestPushPayload({ hubId: `h${i}`, type: 'message' }, `pk-${i}`)
    }
    const log = getTestPushLog()
    expect(log.length).toBe(50)
    // Should retain the most recent entries
    expect(log[49].wakePayload.hubId).toBe('h59')
  })
})

// ---------------------------------------------------------------------------
// createPushDispatcherFromService
// ---------------------------------------------------------------------------

describe('createPushDispatcherFromService', () => {
  const mockIdentityService = {
    getDevices: vi.fn().mockResolvedValue({ devices: [] }),
    cleanupDevices: vi.fn(),
  } as never

  const mockShiftsService = {
    getCurrentVolunteers: vi.fn().mockResolvedValue([]),
  } as never

  it('returns NoopPushDispatcher when no push credentials in production', () => {
    const env = { ENVIRONMENT: 'production' } as Env
    const dispatcher = createPushDispatcherFromService(env, mockIdentityService, mockShiftsService)
    // Should be a noop — calling methods should not throw
    expect(dispatcher.sendToVolunteer('pk', {} as WakePayload, {} as FullPushPayload)).resolves.toBeUndefined()
    expect(dispatcher.sendToAllOnShift({} as WakePayload, {} as FullPushPayload)).resolves.toBeUndefined()
  })

  it('returns a recording dispatcher on a dev-surface host without credentials', () => {
    clearTestPushLog()
    const env = { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true' } as Env
    const dispatcher = createPushDispatcherFromService(env, mockIdentityService, mockShiftsService)

    // The dev-surface wrapper records to the test push log
    const payload: WakePayload = { hubId: 'h1', type: 'message' }
    dispatcher.sendToVolunteer('test-pk', payload, {} as FullPushPayload)

    // The logging dispatcher should record the payload
    const log = getTestPushLog()
    expect(log.length).toBeGreaterThanOrEqual(1)
  })

  it('returns ServicePushDispatcher when APNs credentials are present', () => {
    const env = {
      ENVIRONMENT: 'production',
      APNS_KEY_P8: 'key',
      APNS_KEY_ID: 'kid',
      APNS_TEAM_ID: 'team',
    } as Env
    const dispatcher = createPushDispatcherFromService(env, mockIdentityService, mockShiftsService)
    // Should be the real dispatcher, not noop
    expect(dispatcher).toBeDefined()
    expect(typeof dispatcher.sendToVolunteer).toBe('function')
  })

  it('returns ServicePushDispatcher when ntfy URL is configured', () => {
    const env = {
      ENVIRONMENT: 'production',
      NTFY_URL: 'http://ntfy:80',
    } as Env
    const dispatcher = createPushDispatcherFromService(env, mockIdentityService, mockShiftsService)
    expect(dispatcher).toBeDefined()
  })

  // Regression guard: the test push log used to be written only by a dev-only
  // dispatcher that was selected exclusively when BOTH transports were
  // unconfigured. Setting a single transport variable therefore emptied the log
  // permanently and silently — the hubId contract went unobserved in every
  // configuration that ships. On a dev-surface host the payload must be
  // recorded whichever transport is configured.
  it.each([
    ['ntfy configured', {
      ENVIRONMENT: 'development',
      DEV_ROUTES_ENABLED: 'true',
      NTFY_URL: 'http://ntfy:80',
    }],
    ['APNs configured', {
      ENVIRONMENT: 'development',
      DEV_ROUTES_ENABLED: 'true',
      APNS_KEY_P8: 'key',
      APNS_KEY_ID: 'kid',
      APNS_TEAM_ID: 'team',
    }],
    ['no transport configured', { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true' }],
  ])('records the wake payload on a dev-surface host with %s', async (_label, envFields) => {
    clearTestPushLog()
    const dispatcher = createPushDispatcherFromService(
      envFields as Env,
      mockIdentityService,
      mockShiftsService,
    )

    const payload: WakePayload = { hubId: 'hub-xyz', type: 'message' }
    await dispatcher.sendToVolunteer('recipient-pk', payload, {} as FullPushPayload)

    const log = getTestPushLog()
    expect(log).toHaveLength(1)
    expect(log[0].wakePayload.hubId).toBe('hub-xyz')
    expect(log[0].recipientPubkey).toBe('recipient-pk')
  })

  it('does not record on a host without the dev surface, even with no transport configured', async () => {
    clearTestPushLog()
    const dispatcher = createPushDispatcherFromService(
      { ENVIRONMENT: 'production' } as Env,
      mockIdentityService,
      mockShiftsService,
    )
    await dispatcher.sendToVolunteer('pk', { hubId: 'h', type: 'message' }, {} as FullPushPayload)
    expect(getTestPushLog()).toHaveLength(0)
  })

  it('records one entry per on-shift volunteer on a dev-surface host with a transport configured', async () => {
    clearTestPushLog()
    const shifts = {
      getCurrentVolunteers: vi.fn().mockResolvedValue(['pk-1', 'pk-2']),
    } as never
    const dispatcher = createPushDispatcherFromService(
      { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true', NTFY_URL: 'http://ntfy:80' } as Env,
      mockIdentityService,
      shifts,
    )

    await dispatcher.sendToAllOnShift({ hubId: 'hub-multi', type: 'assignment' }, {} as FullPushPayload)

    const log = getTestPushLog()
    expect(log.map(l => l.recipientPubkey)).toEqual(['pk-1', 'pk-2'])
    expect(log.every(l => l.wakePayload.hubId === 'hub-multi')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Mixed device sets — desktop registrations without push tokens (#1548)
// ---------------------------------------------------------------------------

describe('ServicePushDispatcher with desktop devices in the device list', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const wake: WakePayload = { hubId: 'hub-1', type: 'message' }

  function mixedDeviceIdentity() {
    const identity = {
      getDevices: vi.fn().mockResolvedValue({
        devices: [
          {
            platform: 'android',
            pushToken: 'https://ntfy.example.com/up-android',
            wakeKeyPublic: 'wake-android',
            registeredAt: '2026-01-01T00:00:00Z',
            lastSeenAt: '2026-01-01T00:00:00Z',
          },
          {
            // Desktop device: registered without a push token or wake key.
            platform: 'desktop',
            pushToken: '',
            wakeKeyPublic: '',
            registeredAt: '2026-01-02T00:00:00Z',
            lastSeenAt: '2026-01-02T00:00:00Z',
          },
        ],
      }),
      cleanupDevices: vi.fn().mockResolvedValue(undefined),
    }
    return { identity: identity as never, cleanupDevices: identity.cleanupDevices }
  }

  it('skips tokenless desktop devices without error and never marks them stale', async () => {
    const { identity, cleanupDevices } = mixedDeviceIdentity()
    const shifts = { getCurrentVolunteers: vi.fn().mockResolvedValue([]) } as never
    const dispatcher = createPushDispatcherFromService(
      { ENVIRONMENT: 'production', NTFY_URL: 'http://ntfy:80' } as Env,
      identity,
      shifts,
    )

    await expect(
      dispatcher.sendToVolunteer('user-pk', wake, {} as FullPushPayload),
    ).resolves.toBeUndefined()

    const { NtfyClient } = await import('@worker/lib/ntfy-client')
    expect(NtfyClient.prototype.send).toHaveBeenCalledTimes(1)
    // The desktop device must not end up in the stale-token cleanup sweep.
    expect(cleanupDevices).not.toHaveBeenCalled()
  })

  it('treats a desktop-only device list as nothing to push (no cleanup, no throw)', async () => {
    const cleanupDevices = vi.fn().mockResolvedValue(undefined)
    const identity = {
      getDevices: vi.fn().mockResolvedValue({
        devices: [
          {
            platform: 'desktop',
            pushToken: '',
            wakeKeyPublic: '',
            registeredAt: '2026-01-02T00:00:00Z',
            lastSeenAt: '2026-01-02T00:00:00Z',
          },
        ],
      }),
      cleanupDevices,
    } as never
    const shifts = { getCurrentVolunteers: vi.fn().mockResolvedValue([]) } as never
    const dispatcher = createPushDispatcherFromService(
      { ENVIRONMENT: 'production', NTFY_URL: 'http://ntfy:80' } as Env,
      identity,
      shifts,
    )

    await expect(
      dispatcher.sendToVolunteer('user-pk', wake, {} as FullPushPayload),
    ).resolves.toBeUndefined()

    const { NtfyClient } = await import('@worker/lib/ntfy-client')
    expect(NtfyClient.prototype.send).not.toHaveBeenCalled()
    expect(cleanupDevices).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// The APNs payload (#4300)
// ---------------------------------------------------------------------------

describe('APNs push', () => {
  beforeEach(() => {
    apnsSent.length = 0
  })

  // Keyed by the type, so a new push type does not compile until it is listed.
  const types: Record<PushNotificationType, true> = {
    message: true,
    voicemail: true,
    shift_reminder: true,
    assignment: true,
    incident: true,
  }

  /** The iOS string keys the catalogue generates: `notification.newActivity` → `notification_new_activity`. */
  const iosStringKeys = new Set(
    Object.entries(en).flatMap(([namespace, strings]) =>
      Object.keys(strings).map((key) =>
        `${namespace}_${key}`.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(),
      ),
    ),
  )

  async function send(type: PushNotificationType) {
    const identity = {
      getDevices: vi.fn().mockResolvedValue({
        devices: [{ platform: 'ios', pushToken: 'apns-token', wakeKeyPublic: 'wake', x25519Pubkey: 'x' }],
      }),
      cleanupDevices: vi.fn(),
    } as never
    const dispatcher = createPushDispatcherFromService(
      { ENVIRONMENT: 'production', APNS_KEY_P8: 'key', APNS_KEY_ID: 'kid', APNS_TEAM_ID: 'team' } as Env,
      identity,
      { getCurrentVolunteers: vi.fn() } as never,
    )
    const wake: WakePayload = { hubId: 'hub-secret', type, conversationId: 'conversation-secret' }
    await dispatcher.sendToVolunteer('user-pk', wake, { ...wake, previewText: 'preview-secret' })
    expect(apnsSent).toHaveLength(1)
    return apnsSent[0]
  }

  // iOS runs the notification service extension only for a push that carries an alert.
  it.each(Object.keys(types) as PushNotificationType[])(
    'sends a %s push as a generic alert the extension may replace',
    async (type) => {
      const payload = await send(type)

      expect(payload.aps['mutable-content']).toBe(1)
      expect(payload.aps.alert).toEqual({ 'title-loc-key': 'app_name', 'loc-key': 'notification_new_activity' })
      // Nothing outside the sealed tiers, and nothing of the push in what Apple can read.
      expect(Object.keys(payload).sort()).toEqual(['aps', 'encrypted', 'encryptedFull'])
      expect(JSON.stringify(payload.aps)).not.toMatch(/secret|message|voicemail|shift|assignment|incident/)
    },
  )

  it('names alert strings the app has, so the fallback is never a raw key', () => {
    expect(iosStringKeys).toContain('app_name')
    expect(iosStringKeys).toContain('notification_new_activity')
  })
})
