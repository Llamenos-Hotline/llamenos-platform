/**
 * Extended unit tests for the settings-domain services covering methods not tested in settings.test.ts.
 * Targets: ensureInit, transcription, call settings, IVR, fallback group, custom fields,
 * messaging config, setup state, enabled channels, report types, telephony provider,
 * IVR audio, roles CRUD, captcha, TTL overrides, cleanup metrics, archiveHub, deleteHub.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanupMetricsSchema } from '@protocol/schemas/settings'
import { invalidateRolesCache } from '@worker/services/roles'
import { createSettingsDomain } from '@worker/services/settings-domain'
import { GroupKeysService } from '@worker/services/group-keys'
import { SealedRecordingDeleteError } from '@worker/services/call-recordings'
import { createMockDb } from './mock-db'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSettingsRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    spamSettings: {
      voiceCaptchaEnabled: false,
      rateLimitEnabled: true,
      maxCallsPerMinute: 3,
      blockDurationMinutes: 30,
    },
    callSettings: { queueTimeoutSeconds: 90, voicemailMaxSeconds: 120 },
    ivrLanguages: ['en'],
    setupCompleted: false,
    hotlineName: null,
    foundingHubId: null,
    reportsEnabled: false,
    messagingConfig: null,
    reportCategories: null,
    reportTypes: null,
    ttlOverrides: null,
    cleanupMetrics: null,
    transcriptionEnabled: true,
    allowUserTranscriptionOptOut: false,
    webauthnSettings: null,
    ...overrides,
  }
}

function makeHub(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  return {
    id: 'hub-1',
    name: 'Test Hub',
    slug: 'test-hub',
    description: 'A test hub',
    status: 'active',
    phoneNumber: null,
    createdBy: 'admin-pubkey',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeRole(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  return {
    id: 'role-1',
    name: 'Volunteer',
    slug: 'volunteer',
    permissions: ['calls.answer'],
    isDefault: false,
    isSystem: false,
    description: 'Volunteer role',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

// SERVER_KEK stand-in: messaging credentials are sealed under it at rest (#3031).
const SERVER_KEK = 'ab'.repeat(32)

function setup() {
  const { db } = createMockDb()
  // updateHubSettings (#1144) now reads its merged result back via
  // `.returning()` instead of computing it purely in JS — give it a
  // non-empty default row so tests that don't care about the exact
  // persisted shape don't have to set one up themselves.
  db.$setInsertResult([{ settings: {} }])
  const service = createSettingsDomain(db as any, SERVER_KEK)
  return { db, service }
}

// ---------------------------------------------------------------------------
// ensureInit
// ---------------------------------------------------------------------------

describe('SettingsBootstrapService.ensureInit', () => {
  it('seeds spam settings when row has empty spamSettings', async () => {
    const { db, service } = setup()
    // First select: returns row with empty spamSettings
    // Second select: roles check (empty)
    db.$setSelectResults([
      [makeSettingsRow({ spamSettings: {} })],
      [], // roles empty → seed defaults
    ])
    await service.settingsBootstrap.ensureInit()
    expect(db.update).toHaveBeenCalled()
  })

  it('seeds default roles when no roles exist', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({})],
      [], // no roles
    ])
    await service.settingsBootstrap.ensureInit()
    expect(db.insert).toHaveBeenCalled()
  })

  it('skips role seeding when roles already exist', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({})],
      [makeRole()], // roles exist
    ])
    await service.settingsBootstrap.ensureInit()
    // insert should NOT be called for roles (update may be called for spam settings)
    const insertCalls = (db.insert as ReturnType<typeof vi.fn>).mock.calls.length
    expect(insertCalls).toBe(0)
  })

  it('marks setup complete in development mode when not already completed', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({ setupState: null, messagingConfig: null })],
      [makeRole()],
    ])
    await service.settingsBootstrap.ensureInit({ ENVIRONMENT: 'development' })
    expect(db.update).toHaveBeenCalled()
  })

  it('skips seeding on second call (idempotent via initialized flag)', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow()],
      [makeRole()],
    ])
    await service.settingsBootstrap.ensureInit()
    const firstInsertCount = (db.insert as ReturnType<typeof vi.fn>).mock.calls.length
    await service.settingsBootstrap.ensureInit() // second call — initialized flag is set
    const secondInsertCount = (db.insert as ReturnType<typeof vi.fn>).mock.calls.length
    expect(secondInsertCount).toBe(firstInsertCount) // no additional calls
  })

  it('still applies development seeding after a default-mode init (server boot, then a dev-mode call)', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow()],
      [makeRole()],
      [makeSettingsRow({ setupState: null, messagingConfig: null })],
      [makeRole()],
    ])
    await service.settingsBootstrap.ensureInit() // boot
    const updatesAfterBoot = (db.update as ReturnType<typeof vi.fn>).mock.calls.length
    await service.settingsBootstrap.ensureInit({ ENVIRONMENT: 'development' })
    expect((db.update as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(updatesAfterBoot)
  })
})

// ---------------------------------------------------------------------------
// getTranscriptionSettings
// ---------------------------------------------------------------------------

describe('CallSettingsService.getTranscriptionSettings', () => {
  it('returns transcription settings from DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ transcriptionEnabled: false, allowUserTranscriptionOptOut: true })])

    const result = await service.callSettings.getTranscriptionSettings()
    expect(result.globalEnabled).toBe(false)
    expect(result.allowUserOptOut).toBe(true)
  })

  it('returns defaults when fields are null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ transcriptionEnabled: null, allowUserTranscriptionOptOut: null })])

    const result = await service.callSettings.getTranscriptionSettings()
    expect(result.globalEnabled).toBe(true) // default true
    expect(result.allowUserOptOut).toBe(false) // default false
  })
})

describe('CallSettingsService.updateTranscriptionSettings', () => {
  it('updates globalEnabled', async () => {
    const { db, service } = setup()
    // updateTranscriptionSettings calls getSettings() once at the end (in getTranscriptionSettings())
    // Set up the mock to return the post-update state on that read
    db.$setSelectResult([makeSettingsRow({ transcriptionEnabled: false, allowUserTranscriptionOptOut: false })])

    const result = await service.callSettings.updateTranscriptionSettings({ globalEnabled: false })
    expect(db.update).toHaveBeenCalled()
    expect(result.globalEnabled).toBe(false)
  })

  it('updates allowUserOptOut', async () => {
    const { db, service } = setup()
    // Return post-update state for the single getSettings() call
    db.$setSelectResult([makeSettingsRow({ transcriptionEnabled: true, allowUserTranscriptionOptOut: true })])

    const result = await service.callSettings.updateTranscriptionSettings({ allowUserOptOut: true })
    expect(result.allowUserOptOut).toBe(true)
  })

  it('does not call update when no fields provided', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow()])

    await service.callSettings.updateTranscriptionSettings({})
    expect(db.update).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// getCallSettings / updateCallSettings
// ---------------------------------------------------------------------------

describe('CallSettingsService.getCallSettings', () => {
  it('returns call settings from DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ callSettings: { queueTimeoutSeconds: 60, voicemailMaxSeconds: 90 } })])

    const result = await service.callSettings.getCallSettings()
    expect(result.queueTimeoutSeconds).toBe(60)
    expect(result.voicemailMaxSeconds).toBe(90)
  })

  it('returns defaults when callSettings is null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ callSettings: null })])

    const result = await service.callSettings.getCallSettings()
    expect(result.queueTimeoutSeconds).toBe(90)
    expect(result.voicemailMaxSeconds).toBe(120)
  })

  // #1505 — a crisis call must not be written to a third party's disk unless a
  // hub deliberately opted in, so the default has to be off.
  it('defaults recordCalls to false when callSettings is null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ callSettings: null })])

    expect((await service.callSettings.getCallSettings()).recordCalls).toBe(false)
  })

  it('defaults recordCalls to false for settings that predate the field', async () => {
    const { db, service } = setup()
    // The shape every existing hub has today: call settings, no recordCalls.
    db.$setSelectResult([makeSettingsRow({ callSettings: { queueTimeoutSeconds: 60, voicemailMaxSeconds: 90 } })])

    expect((await service.callSettings.getCallSettings()).recordCalls).toBe(false)
  })

  it('a hub that opted in reads back recordCalls true, and its neighbour does not', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({ callSettings: { queueTimeoutSeconds: 90 } })],
      [{ hubId: 'hub-a', settings: { callSettings: { recordCalls: true } } }],
    ])
    expect((await service.callSettings.getCallSettings('hub-a')).recordCalls).toBe(true)

    const second = setup()
    second.db.$setSelectResults([
      [makeSettingsRow({ callSettings: { queueTimeoutSeconds: 90 } })],
      [{ hubId: 'hub-b', settings: { callSettings: {} } }],
    ])
    expect((await second.service.callSettings.getCallSettings('hub-b')).recordCalls).toBe(false)
  })
})

describe('CallSettingsService.updateCallSettings', () => {
  it('clamps queueTimeoutSeconds to min 30', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow()])

    const result = await service.callSettings.updateCallSettings({ queueTimeoutSeconds: 5 })
    expect(result.queueTimeoutSeconds).toBe(30)
  })

  it('clamps queueTimeoutSeconds to max 300', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow()])

    const result = await service.callSettings.updateCallSettings({ queueTimeoutSeconds: 9999 })
    expect(result.queueTimeoutSeconds).toBe(300)
  })

  it('accepts value within valid range', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow()])

    const result = await service.callSettings.updateCallSettings({ queueTimeoutSeconds: 120 })
    expect(result.queueTimeoutSeconds).toBe(120)
  })

  it('preserves existing value when field is not in update', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ callSettings: { queueTimeoutSeconds: 60, voicemailMaxSeconds: 90 } })])

    const result = await service.callSettings.updateCallSettings({ voicemailMaxSeconds: 60 })
    expect(result.queueTimeoutSeconds).toBe(60) // preserved
    expect(result.voicemailMaxSeconds).toBe(60) // updated
  })

  it('persists changes to database', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow()])

    await service.callSettings.updateCallSettings({ queueTimeoutSeconds: 100 })
    expect(db.update).toHaveBeenCalled()
  })

  // #1505 — updateCallSettings copies fields explicitly and silently drops any it
  // does not know, so an unhandled recordCalls would be unsettable (and, worse,
  // un-unsettable once on).
  it('round-trips recordCalls on and back off again', async () => {
    const on = setup()
    on.db.$setSelectResult([makeSettingsRow()])
    expect((await on.service.callSettings.updateCallSettings({ recordCalls: true })).recordCalls).toBe(true)

    const off = setup()
    off.db.$setSelectResult([makeSettingsRow({ callSettings: { recordCalls: true } })])
    expect((await off.service.callSettings.updateCallSettings({ recordCalls: false })).recordCalls).toBe(false)
  })

  it('leaves recordCalls alone when an unrelated field is updated', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ callSettings: { recordCalls: true, queueTimeoutSeconds: 60 } })])

    const result = await service.callSettings.updateCallSettings({ queueTimeoutSeconds: 120 })
    expect(result.recordCalls).toBe(true)
    expect(result.queueTimeoutSeconds).toBe(120)
  })
})

describe('CallSettingsService per-hub call settings (#1051)', () => {
  it('reads the hub override layered over the platform values', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow()],
      [{ hubId: 'hub-a', settings: { callSettings: { queueTimeoutSeconds: 45 } } }],
    ])
    const result = await service.callSettings.getCallSettings('hub-a')
    expect(result.queueTimeoutSeconds).toBe(45)
    expect(result.voicemailMaxSeconds).toBe(120)
  })

  it('hub update clamps, persists to hub_settings and never touches system_settings', async () => {
    const { db, service } = setup()
    // updateHubSettings (#1144) no longer reads the existing blob before
    // writing — it merges atomically in SQL — so only the caller's own
    // read (existing overrides) and the post-update re-read consume
    // SELECTs now.
    db.$setSelectResults([
      [{ hubId: 'hub-a', settings: {} }], // updateCallSettings -> getHubSettings (existing overrides)
      [makeSettingsRow()], // re-read effective: system_settings
      [{ hubId: 'hub-a', settings: { callSettings: { queueTimeoutSeconds: 30 } } }],
    ])
    await service.callSettings.updateCallSettings({ queueTimeoutSeconds: 5 }, 'hub-a')
    expect(db.insert).toHaveBeenCalled()
    expect(db.update).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// getIvrLanguages / updateIvrLanguages
// ---------------------------------------------------------------------------

describe('IvrSettingsService.getIvrLanguages', () => {
  it('returns IVR languages from DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ ivrLanguages: ['en', 'es'] })])

    const result = await service.ivrSettings.getIvrLanguages()
    expect(result.enabledLanguages).toEqual(['en', 'es'])
  })

  it('returns all IVR languages as defaults when null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ ivrLanguages: null })])

    const result = await service.ivrSettings.getIvrLanguages()
    expect(result.enabledLanguages.length).toBeGreaterThan(0)
    expect(result.enabledLanguages).toContain('en')
  })
})

describe('IvrSettingsService.updateIvrLanguages', () => {
  it('throws 400 for empty array', async () => {
    const { service } = setup()
    await expect(
      service.ivrSettings.updateIvrLanguages({ enabledLanguages: [] }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 for invalid language codes', async () => {
    const { service } = setup()
    await expect(
      service.ivrSettings.updateIvrLanguages({ enabledLanguages: ['klingon', 'elvish'] }),
    ).rejects.toMatchObject({ status: 400, message: 'No valid IVR language codes provided' })
  })

  it('filters out invalid codes, saves only valid ones', async () => {
    const { db, service } = setup()

    const result = await service.ivrSettings.updateIvrLanguages({ enabledLanguages: ['en', 'invalid_xyz'] })
    expect(result.enabledLanguages).toEqual(['en'])
    expect(db.update).toHaveBeenCalled()
  })

  it('accepts valid language codes', async () => {
    const { service } = setup()

    const result = await service.ivrSettings.updateIvrLanguages({ enabledLanguages: ['en', 'es'] })
    expect(result.enabledLanguages).toContain('en')
    expect(result.enabledLanguages).toContain('es')
  })

  it('fills the keypad exactly: ten languages are accepted in the order given', async () => {
    const { service } = setup()
    const ten = ['es', 'en', 'zh', 'tl', 'vi', 'ar', 'fr', 'ht', 'ko', 'ru']

    const result = await service.ivrSettings.updateIvrLanguages({ enabledLanguages: ten })
    expect(result.enabledLanguages).toEqual(ten)
  })

  it('refuses an 11th language rather than saving a menu with an unreachable entry', async () => {
    const { db, service } = setup()
    const eleven = ['es', 'en', 'zh', 'tl', 'vi', 'ar', 'fr', 'ht', 'ko', 'ru', 'hi']

    await expect(
      service.ivrSettings.updateIvrLanguages({ enabledLanguages: eleven }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('at most 10 languages') })
    expect(db.update).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Per-hub IVR language override (#732)
// ---------------------------------------------------------------------------

describe('IvrSettingsService.getHubIvrLanguages (per-hub override cascade)', () => {
  it('returns the hub override when hub_settings.settings.ivrLanguages is set', async () => {
    const { service } = setup()
    vi.spyOn(service.hubSettings, 'getHubSettings').mockResolvedValue({ ivrLanguages: ['fr', 'de'] })

    const result = await service.ivrSettings.getHubIvrLanguages('hub-1')
    expect(result).toEqual(['fr', 'de'])
  })

  it('falls back to the instance-wide list when the hub has no override', async () => {
    const { db, service } = setup()
    vi.spyOn(service.hubSettings, 'getHubSettings').mockResolvedValue({})
    db.$setSelectResult([makeSettingsRow({ ivrLanguages: ['en', 'es'] })])

    const result = await service.ivrSettings.getHubIvrLanguages('hub-1')
    expect(result).toEqual(['en', 'es'])
  })

  it('falls back to the IVR_LANGUAGES constant when neither hub nor instance has a list', async () => {
    const { db, service } = setup()
    vi.spyOn(service.hubSettings, 'getHubSettings').mockResolvedValue({})
    db.$setSelectResult([makeSettingsRow({ ivrLanguages: null })])

    const result = await service.ivrSettings.getHubIvrLanguages('hub-1')
    expect(result.length).toBeGreaterThan(0)
    expect(result).toContain('en')
  })
})

describe('IvrSettingsService.updateIvrLanguages — provider speakability (#732)', () => {
  it('rejects a hub override naming a language the hub-specific provider cannot speak', async () => {
    const { service } = setup()
    vi.spyOn(service.providerConfig, 'getHubTelephonyProvider').mockResolvedValue({
      type: 'vonage',
      phoneNumber: '+15551234567',
    } as any)

    // Vonage's catalog has no entry for 'ht' (Haitian Creole) — see vonage.ts.
    await expect(
      service.ivrSettings.updateIvrLanguages({ enabledLanguages: ['en', 'ht'] }, 'hub-1'),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('tells a self-hosted operator what callers in a language with no offline voice get instead (#1347)', async () => {
    const { service } = setup()
    vi.spyOn(service.providerConfig, 'getHubTelephonyProvider').mockResolvedValue({
      type: 'asterisk',
      phoneNumber: '+15551234567',
    } as any)

    // Generated speech has no Tagalog or Mixtec voice (ivr-speech/voices.ts).
    const refused = service.ivrSettings.updateIvrLanguages({ enabledLanguages: ['en', 'tl', 'mix'] }, 'hub-1')
    await expect(refused).rejects.toMatchObject({ status: 400 })
    await expect(refused).rejects.toThrow(/cannot speak: tl, mix\. No offline voice exists for them, so callers .* served in the hub's first speakable language instead/)
  })

  it('accepts a hub override where every language is in the provider catalog', async () => {
    const { service } = setup()
    vi.spyOn(service.providerConfig, 'getHubTelephonyProvider').mockResolvedValue({
      type: 'vonage',
      phoneNumber: '+15551234567',
    } as any)

    const result = await service.ivrSettings.updateIvrLanguages(
      { enabledLanguages: ['en', 'es'] },
      'hub-1',
    )
    expect(result.enabledLanguages).toEqual(['en', 'es'])
  })

  it('falls back to the global provider when the hub has none configured', async () => {
    const { service } = setup()
    vi.spyOn(service.providerConfig, 'getHubTelephonyProvider').mockResolvedValue(null)
    vi.spyOn(service.providerConfig, 'getTelephonyProvider').mockResolvedValue({
      type: 'vonage',
      phoneNumber: '+15551234567',
    } as any)

    await expect(
      service.ivrSettings.updateIvrLanguages({ enabledLanguages: ['en', 'ht'] }, 'hub-1'),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('does not constrain by provider speakability when no provider is configured yet', async () => {
    const { service } = setup()
    vi.spyOn(service.providerConfig, 'getHubTelephonyProvider').mockResolvedValue(null)
    vi.spyOn(service.providerConfig, 'getTelephonyProvider').mockResolvedValue(null)

    const result = await service.ivrSettings.updateIvrLanguages(
      { enabledLanguages: ['en', 'ht'] },
      'hub-1',
    )
    expect(result.enabledLanguages).toEqual(['en', 'ht'])
  })
})

// ---------------------------------------------------------------------------
// getFallbackGroup / setFallbackGroup
// ---------------------------------------------------------------------------

describe('CallSettingsService.getFallbackGroup', () => {
  // Per hub only: there is no instance-wide group (#2460).
  it("returns the hub's fallback group", async () => {
    const { service } = setup()
    const read = vi.spyOn(service.hubSettings, 'getHubSettings').mockResolvedValue({ fallbackGroup: ['pk1', 'pk2'] } as Awaited<ReturnType<typeof service.hubSettings.getHubSettings>>)

    const result = await service.callSettings.getFallbackGroup('hub-1')
    expect(result.userPubkeys).toEqual(['pk1', 'pk2'])
    expect(read).toHaveBeenCalledWith('hub-1')
  })

  it('returns an empty group when the hub has none', async () => {
    const { service } = setup()
    vi.spyOn(service.hubSettings, 'getHubSettings').mockResolvedValue({} as Awaited<ReturnType<typeof service.hubSettings.getHubSettings>>)

    const result = await service.callSettings.getFallbackGroup('hub-1')
    expect(result.userPubkeys).toEqual([])
  })
})

describe('CallSettingsService.setFallbackGroup', () => {
  it("writes the hub's fallback group", async () => {
    const { service } = setup()
    const write = vi.spyOn(service.hubSettings, 'updateHubSettings').mockResolvedValue({} as Awaited<ReturnType<typeof service.hubSettings.updateHubSettings>>)
    vi.spyOn(service.hubSettings, 'getHubSettings').mockResolvedValue({ fallbackGroup: ['pk1', 'pk2'] } as Awaited<ReturnType<typeof service.hubSettings.getHubSettings>>)

    const result = await service.callSettings.setFallbackGroup({ userPubkeys: ['pk1', 'pk2'] }, 'hub-1')
    expect(result).toEqual({ userPubkeys: ['pk1', 'pk2'] })
    expect(write).toHaveBeenCalledWith('hub-1', { fallbackGroup: ['pk1', 'pk2'] })
  })
})

// ---------------------------------------------------------------------------
// getCustomFields / updateCustomFields
// ---------------------------------------------------------------------------

describe('CustomFieldsService.getCustomFields', () => {
  it('returns all fields for admin role', async () => {
    const now = new Date()
    const { db, service } = setup()
    db.$setSelectResult([
      {
        id: 'field-1',
        name: 'notes_category',
        label: 'Category',
        fieldType: 'select',
        required: false,
        options: ['A', 'B'],
        validation: null,
        visibleToUsers: false,
        editableByUsers: true,
        context: 'call-notes',
        maxFileSize: null,
        allowedMimeTypes: null,
        maxFiles: 1,
        sortOrder: 0,
        createdAt: now,
      },
    ])

    const result = await service.customFields.getCustomFields('admin')
    expect(result.fields).toHaveLength(1)
    expect(result.fields[0].name).toBe('notes_category')
  })

  it('filters out non-visible fields for non-admin role', async () => {
    const now = new Date()
    const { db, service } = setup()
    db.$setSelectResult([
      {
        id: 'field-1',
        name: 'admin_only',
        label: 'Admin Only',
        fieldType: 'text',
        required: false,
        options: null,
        validation: null,
        visibleToUsers: false, // hidden from users
        editableByUsers: false,
        context: 'all',
        maxFileSize: null,
        allowedMimeTypes: null,
        maxFiles: 1,
        sortOrder: 0,
        createdAt: now,
      },
    ])

    const result = await service.customFields.getCustomFields('volunteer')
    expect(result.fields).toHaveLength(0)
  })
})

describe('CustomFieldsService.updateCustomFields', () => {
  const validField = {
    id: 'field-1',
    name: 'severity',
    label: 'Severity',
    type: 'select' as const,
    required: false,
    options: ['low', 'medium', 'high'],
    visibleToUsers: true,
    editableByUsers: true,
    context: 'all' as const,
    order: 0,
    createdAt: new Date().toISOString(),
  }

  it('throws 400 when fields is not an array', async () => {
    const { service } = setup()
    await expect(
      service.customFields.updateCustomFields({ fields: null as any }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 when field name is invalid (special characters)', async () => {
    const { service } = setup()
    await expect(
      service.customFields.updateCustomFields({
        fields: [{ ...validField, name: 'bad-name!' }],
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 for duplicate field names', async () => {
    const { service } = setup()
    await expect(
      service.customFields.updateCustomFields({
        fields: [
          { ...validField, name: 'duplicate' },
          { ...validField, id: 'field-2', name: 'duplicate' },
        ],
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Duplicate') })
  })

  it('throws 400 for select field without options', async () => {
    const { service } = setup()
    await expect(
      service.customFields.updateCustomFields({
        fields: [{ ...validField, type: 'select' as const, options: [] }],
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 for invalid field type', async () => {
    const { service } = setup()
    await expect(
      service.customFields.updateCustomFields({
        fields: [{ ...validField, type: 'audio' as any }],
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('saves valid fields in a transaction, taking the replace lock before deleting', async () => {
    const { db, service } = setup()
    const tx = {
      execute: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockResolvedValue([]),
      }),
    }
    ;(db as any).transaction = vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx))
    // The answer is the stored definitions read back, not the request echoed.
    db.$setSelectResult([{
      id: 'field-1', name: 'severity', label: 'Severity', fieldType: 'select', required: false,
      options: ['low', 'medium', 'high'], validation: null, visibleToUsers: true, editableByUsers: true,
      context: 'all', maxFileSize: null, allowedMimeTypes: null, maxFiles: 1, sortOrder: 0, createdAt: new Date(),
    }])

    const result = await service.customFields.updateCustomFields({ fields: [validField] })
    expect((db as any).transaction).toHaveBeenCalled()
    expect(result.fields).toHaveLength(1)
    expect(result.fields[0]).toMatchObject({ id: 'field-1', name: 'severity', createdAt: expect.any(String) })
    // Concurrency itself is covered against real PostgreSQL in
    // __tests__/integration/custom-fields-concurrency.test.ts (#686).
    expect(tx.execute).toHaveBeenCalledTimes(1)
    expect(tx.execute.mock.invocationCallOrder[0]).toBeLessThan(
      tx.delete.mock.invocationCallOrder[0],
    )
  })

  it('normalizes "both" context to "all"', async () => {
    const { db, service } = setup()
    const values = vi.fn().mockResolvedValue([])
    const tx = {
      execute: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      insert: vi.fn().mockReturnValue({ values }),
    }
    ;(db as any).transaction = vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx))

    await service.customFields.updateCustomFields({
      fields: [{ ...validField, context: 'both' as any }],
    })
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ context: 'all' }))
  })
})

// ---------------------------------------------------------------------------
// getMessagingConfig / updateMessagingConfig
// ---------------------------------------------------------------------------

describe('MessagingConfigService.getMessagingConfig', () => {
  it('returns messaging config from DB', async () => {
    const { db, service } = setup()
    const config = {
      inactivityTimeout: 60,
      maxConcurrentPerUser: 5,
      enabledChannels: ['sms', 'signal'],
      requireAssignment: false,
    }
    db.$setSelectResult([makeSettingsRow({ messagingConfig: config })])

    const result = await service.messagingConfig.getMessagingConfig()
    expect(result.inactivityTimeout).toBe(60)
    expect(result.enabledChannels).toContain('sms')
  })

  it('returns defaults when messagingConfig is null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ messagingConfig: null })])

    const result = await service.messagingConfig.getMessagingConfig()
    expect(result).toBeDefined()
    expect(typeof result.inactivityTimeout).toBe('number')
  })
})

describe('MessagingConfigService.updateMessagingConfig', () => {
  it('throws 400 when inactivityTimeout is out of range', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({
      messagingConfig: { inactivityTimeout: 60, maxConcurrentPerUser: 5, enabledChannels: [], requireAssignment: false },
    })])

    await expect(
      service.messagingConfig.updateMessagingConfig({ inactivityTimeout: 3 }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 when maxConcurrentPerUser is out of range', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({
      messagingConfig: { inactivityTimeout: 60, maxConcurrentPerUser: 5, enabledChannels: [], requireAssignment: false },
    })])

    await expect(
      service.messagingConfig.updateMessagingConfig({ maxConcurrentPerUser: 25 }),
    ).rejects.toMatchObject({ status: 400 })
  })

  const savedConfig = { inactivityTimeout: 60, maxConcurrentPerUser: 5, enabledChannels: [], requireAssignment: false }

  it('refuses an enabled Telegram channel without a webhook secret (#2154)', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ messagingConfig: savedConfig })])

    await expect(
      service.messagingConfig.updateMessagingConfig({ telegram: { enabled: true, botToken: '1:abc' } as never }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Telegram webhook secret is required') })
    expect(db.update).not.toHaveBeenCalled()
  })

  it('refuses an RCS channel without a webhook secret (#2154)', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ messagingConfig: savedConfig })])

    await expect(
      service.messagingConfig.updateMessagingConfig({ rcs: { agentId: 'a', serviceAccountKey: '{}', fallbackToSms: false } as never }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('RCS webhook secret is required') })
    expect(db.update).not.toHaveBeenCalled()
  })

  it('saves Telegram and RCS once they carry a webhook secret', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ messagingConfig: savedConfig })])

    const result = await service.messagingConfig.updateMessagingConfig({
      telegram: { enabled: true, botToken: '1:abc', webhookSecret: 'tg-secret' },
      rcs: { agentId: 'a', serviceAccountKey: '{}', webhookSecret: 'rcs-secret', fallbackToSms: false },
    })
    expect(result.enabledChannels).toEqual(expect.arrayContaining(['telegram', 'rcs']))
    expect(db.update).toHaveBeenCalled()
  })

  it('does not let a stored config without a secret block an unrelated edit', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({
      messagingConfig: { ...savedConfig, telegram: { enabled: true, botToken: '1:abc' } },
    })])

    const result = await service.messagingConfig.updateMessagingConfig({ inactivityTimeout: 30 })
    expect(result.inactivityTimeout).toBe(30)
  })

  it('merges partial update and persists', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({
      messagingConfig: { inactivityTimeout: 60, maxConcurrentPerUser: 5, enabledChannels: ['sms'], requireAssignment: false },
    })])

    const result = await service.messagingConfig.updateMessagingConfig({ inactivityTimeout: 30 })
    expect(result.inactivityTimeout).toBe(30)
    expect(result.maxConcurrentPerUser).toBe(5) // preserved
    expect(db.update).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// SetupStateService: the deployment's own facts (progress is per admin, #3522)
// ---------------------------------------------------------------------------

describe('SetupStateService.getDeployment', () => {
  it('reads the deployment\'s setup facts from the singleton\'s columns', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ setupCompleted: true, hotlineName: 'Night Line', foundingHubId: 'hub-1' })])

    expect(await service.setupState.getDeployment()).toEqual({
      setupCompleted: true,
      hotlineName: 'Night Line',
      foundingHubId: 'hub-1',
    })
  })

  it('reports a fresh install as not set up, with no name and no founded hub', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({})])

    expect(await service.setupState.getDeployment()).toEqual({ setupCompleted: false })
  })

  it('names the instance what the admin named it, else the deployment default, else Hotline', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ hotlineName: 'Night Line' })])
    expect(await service.setupState.getHotlineName('Env Name')).toBe('Night Line')

    db.$setSelectResult([makeSettingsRow({})])
    expect(await service.setupState.getHotlineName('Env Name')).toBe('Env Name')

    db.$setSelectResult([makeSettingsRow({})])
    expect(await service.setupState.getHotlineName(undefined)).toBe('Hotline')
  })
})

// ---------------------------------------------------------------------------
// getEnabledChannels
// ---------------------------------------------------------------------------

describe('MessagingConfigService.getEnabledChannels', () => {
  it('returns voice enabled when telephony provider configured', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({
        messagingConfig: { enabledChannels: ['sms'], inactivityTimeout: 60, maxConcurrentPerUser: 5, requireAssignment: false },
        reportsEnabled: true,
      })],
      [{ id: 'pc-1', hubId: '', providerType: 'twilio', credentials: JSON.stringify({ type: 'twilio', accountSid: 'AC123', authToken: 'tok', phoneNumber: '+15551234567' }), status: 'connected', capabilities: [], phoneNumbers: ['+15551234567'] }],
    ])

    const result = await service.messagingConfig.getEnabledChannels({})
    expect(result.voice).toBe(true)
    expect(result.sms).toBe(true)
    expect(result.reports).toBe(true)
    expect(result.signal).toBe(false)
  })

  it('returns voice enabled via env vars when no provider configured', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({ messagingConfig: null })],
      [],
    ])

    const result = await service.messagingConfig.getEnabledChannels({
      TWILIO_ACCOUNT_SID: 'AC123',
      TWILIO_AUTH_TOKEN: 'tok',
      TWILIO_PHONE_NUMBER: '+15551234567',
    })
    expect(result.voice).toBe(true)
  })

  it('returns voice disabled when neither provider nor env vars present', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({})],
      [],
    ])

    const result = await service.messagingConfig.getEnabledChannels({})
    expect(result.voice).toBe(false)
  })

  /**
   * A fresh install stores `{}` for `messaging_config` until a channel is
   * configured. A channel that is persisted must still read as enabled, and the
   * reports channel must stay off until setup records that it was chosen.
   */
  it('reads channels on a fresh install, with reports off until setup chooses them', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({
        messagingConfig: { enabledChannels: ['signal'], inactivityTimeout: 60, maxConcurrentPerUser: 5, requireAssignment: false },
      })],
      [],
    ])

    const result = await service.messagingConfig.getEnabledChannels({})
    expect(result.signal).toBe(true)
    expect(result.reports).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// getReportCategories / updateReportCategories
// ---------------------------------------------------------------------------

describe('ReportTypesService.getReportCategories', () => {
  it('returns categories from DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ reportCategories: ['Incident', 'Observation'] })])

    const result = await service.reportTypes.getReportCategories()
    expect(result.categories).toEqual(['Incident', 'Observation'])
  })

  it('returns default categories when null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ reportCategories: null })])

    const result = await service.reportTypes.getReportCategories()
    expect(result.categories).toContain('Incident Report')
  })
})

describe('ReportTypesService.updateReportCategories', () => {
  it('throws 400 when categories is not an array', async () => {
    const { service } = setup()
    await expect(
      service.reportTypes.updateReportCategories({ categories: 'wrong' as any }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('truncates to 50 categories and saves', async () => {
    const { db, service } = setup()
    const categories = Array.from({ length: 60 }, (_, i) => `Category ${i}`)

    const result = await service.reportTypes.updateReportCategories({ categories })
    expect(result.categories).toHaveLength(50)
    expect(db.update).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// getReportTypes / createReportType / updateReportType / archiveReportType
// ---------------------------------------------------------------------------

describe('ReportTypesService.getReportTypes', () => {
  it('returns report types from DB', async () => {
    const { db, service } = setup()
    const types = [{ id: 'rt-1', name: 'Incident', description: '', fields: [], isDefault: true, isArchived: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]
    db.$setSelectResult([makeSettingsRow({ reportTypes: types })])

    const result = await service.reportTypes.getReportTypes()
    expect(result.reportTypes).toHaveLength(1)
    expect(result.reportTypes[0].name).toBe('Incident')
  })

  it('seeds default report types when null', async () => {
    const { db, service } = setup()
    // First: getSettings returns row with null reportTypes
    // After update, second getSettings in the same call doesn't happen (method returns directly)
    db.$setSelectResult([makeSettingsRow({ reportTypes: null })])

    const result = await service.reportTypes.getReportTypes()
    expect(result.reportTypes.length).toBeGreaterThan(0)
    expect(db.update).toHaveBeenCalled()
  })
})

describe('ReportTypesService.createReportType', () => {
  it('throws 400 when name is missing', async () => {
    const { service } = setup()
    await expect(
      service.reportTypes.createReportType({ description: 'No name' }),
    ).rejects.toMatchObject({ status: 400, message: 'Name is required' })
  })

  it('throws 400 when name is empty string', async () => {
    const { service } = setup()
    await expect(
      service.reportTypes.createReportType({ name: '   ' }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('creates a report type and returns it', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ reportTypes: [] })])

    const result = await service.reportTypes.createReportType({ name: 'New Report', description: 'Test' })
    expect(result.name).toBe('New Report')
    expect(result.id).toBeDefined()
    expect(result.isArchived).toBe(false)
    expect(db.update).toHaveBeenCalled()
  })

  it('clears other isDefault flags when isDefault is true', async () => {
    const { db, service } = setup()
    const existing = [{ id: 'rt-0', name: 'Old', description: '', fields: [], isDefault: true, isArchived: false, createdAt: '', updatedAt: '' }]
    db.$setSelectResult([makeSettingsRow({ reportTypes: existing })])

    await service.reportTypes.createReportType({ name: 'New Default', isDefault: true })
    expect(db.update).toHaveBeenCalled()
  })
})

describe('ReportTypesService.updateReportType', () => {
  it('throws 404 when report type not found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ reportTypes: [] })])

    await expect(
      service.reportTypes.updateReportType('nonexistent', { name: 'Updated' }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('throws 400 when updating name to empty string', async () => {
    const { db, service } = setup()
    const types = [{ id: 'rt-1', name: 'Incident', description: '', fields: [], isDefault: true, isArchived: false, createdAt: '', updatedAt: '' }]
    db.$setSelectResult([makeSettingsRow({ reportTypes: types })])

    await expect(
      service.reportTypes.updateReportType('rt-1', { name: '' }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('updates name and returns updated type', async () => {
    const { db, service } = setup()
    const types = [{ id: 'rt-1', name: 'Old Name', description: '', fields: [], isDefault: false, isArchived: false, createdAt: '', updatedAt: '' }]
    db.$setSelectResult([makeSettingsRow({ reportTypes: types })])

    const result = await service.reportTypes.updateReportType('rt-1', { name: 'New Name' })
    expect(result.name).toBe('New Name')
    expect(db.update).toHaveBeenCalled()
  })
})

describe('ReportTypesService.archiveReportType', () => {
  it('throws 404 when report type not found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ reportTypes: [] })])

    await expect(service.reportTypes.archiveReportType('nonexistent')).rejects.toMatchObject({ status: 404 })
  })

  it('throws 400 when archiving the last active type', async () => {
    const { db, service } = setup()
    const types = [{ id: 'rt-1', name: 'Only Type', description: '', fields: [], isDefault: true, isArchived: false, createdAt: '', updatedAt: '' }]
    db.$setSelectResult([makeSettingsRow({ reportTypes: types })])

    await expect(service.reportTypes.archiveReportType('rt-1')).rejects.toMatchObject({ status: 400 })
  })

  it('archives a type and promotes another to default', async () => {
    const { db, service } = setup()
    const types = [
      { id: 'rt-1', name: 'Default Type', description: '', fields: [], isDefault: true, isArchived: false, createdAt: '', updatedAt: '' },
      { id: 'rt-2', name: 'Other Type', description: '', fields: [], isDefault: false, isArchived: false, createdAt: '', updatedAt: '' },
    ]
    db.$setSelectResult([makeSettingsRow({ reportTypes: types })])

    const result = await service.reportTypes.archiveReportType('rt-1')
    expect(result).toEqual({ ok: true })
    expect(db.update).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// getTelephonyProvider / updateTelephonyProvider
// ---------------------------------------------------------------------------

describe('ProviderConfigService.getTelephonyProvider', () => {
  it('returns provider from DB', async () => {
    const { db, service } = setup()
    const provider = { type: 'twilio', accountSid: 'AC123', authToken: 'tok', phoneNumber: '+15551234567' }
    db.$setSelectResult([{
      id: 'pc-1',
      hubId: '',
      providerType: 'twilio',
      credentials: JSON.stringify(provider),
      status: 'connected',
      capabilities: [],
      phoneNumbers: ['+15551234567'],
    }])

    const result = await service.providerConfig.getTelephonyProvider()
    expect(result?.type).toBe('twilio')
  })

  it('returns null when no provider configured', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    const result = await service.providerConfig.getTelephonyProvider()
    expect(result).toBeNull()
  })
})

describe('ProviderConfigService.updateTelephonyProvider', () => {
  it('throws deprecation error for any input', async () => {
    const { service } = setup()
    await expect(
      service.providerConfig.updateTelephonyProvider({ type: 'twilio' } as never),
    ).rejects.toThrow(/deprecated.*POST \/provider-setup\/configure/i)
  })

  it('throws deprecation error regardless of provider type', async () => {
    const { service } = setup()
    await expect(
      service.providerConfig.updateTelephonyProvider({ type: 'invalidpbx' } as never),
    ).rejects.toThrow(/deprecated/)
  })

  it('throws deprecation error regardless of phone format', async () => {
    const { service } = setup()
    await expect(
      service.providerConfig.updateTelephonyProvider({ type: 'twilio', phoneNumber: '+15551234567' } as never),
    ).rejects.toThrow(/deprecated/)
  })
})

// ---------------------------------------------------------------------------
// IVR Audio
// ---------------------------------------------------------------------------

describe('IvrSettingsService.getIvrAudioList', () => {
  it('returns empty list when no audio', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    const result = await service.ivrSettings.getIvrAudioList(undefined)
    expect(result.recordings).toEqual([])
  })

  it('maps DB rows to recordings shape', async () => {
    const { db, service } = setup()
    const now = new Date()
    db.$setSelectResult([
      { promptType: 'greeting', language: 'en', size: 4096, uploadedAt: now },
    ])

    const result = await service.ivrSettings.getIvrAudioList(undefined)
    expect(result.recordings).toHaveLength(1)
    expect(result.recordings[0].promptType).toBe('greeting')
    expect(typeof result.recordings[0].uploadedAt).toBe('string')
  })
})

describe('IvrSettingsService.uploadIvrAudio', () => {
  it('throws 400 for invalid prompt type', async () => {
    const { service } = setup()
    await expect(
      service.ivrSettings.uploadIvrAudio(undefined, 'invalid_type', 'en', 'base64data', 100),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid prompt type' })
  })

  it('throws 400 for empty file (size = 0)', async () => {
    const { service } = setup()
    await expect(
      service.ivrSettings.uploadIvrAudio(undefined, 'greeting', 'en', 'base64data', 0),
    ).rejects.toMatchObject({ status: 400, message: 'Empty file' })
  })

  it('throws 400 for file exceeding 1MB', async () => {
    const { service } = setup()
    await expect(
      service.ivrSettings.uploadIvrAudio(undefined, 'greeting', 'en', 'base64data', 2_000_000),
    ).rejects.toMatchObject({ status: 400, message: 'File too large (max 1MB)' })
  })

  it('upserts valid audio and returns metadata', async () => {
    const { db, service } = setup()

    const result = await service.ivrSettings.uploadIvrAudio(undefined, 'greeting', 'en', 'base64data', 1024)
    expect(result.ok).toBe(true)
    expect(result.promptType).toBe('greeting')
    expect(result.language).toBe('en')
    expect(result.size).toBe(1024)
    expect(db.insert).toHaveBeenCalled()
  })
})

describe('IvrSettingsService.getIvrAudio', () => {
  it('returns null when not found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    const result = await service.ivrSettings.getIvrAudio(undefined, 'greeting', 'en')
    expect(result).toBeNull()
  })

  it('returns audio data when found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([{ promptType: 'greeting', language: 'en', audio: 'base64data', size: 1024, uploadedAt: new Date() }])

    const result = await service.ivrSettings.getIvrAudio(undefined, 'greeting', 'en')
    expect(result?.audio).toBe('base64data')
    expect(result?.size).toBe(1024)
  })
})

describe('IvrSettingsService.deleteIvrAudio', () => {
  it('deletes and returns ok', async () => {
    const { db, service } = setup()

    const result = await service.ivrSettings.deleteIvrAudio(undefined, 'greeting', 'en')
    expect(result).toEqual({ ok: true })
    expect(db.delete).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Roles CRUD
// ---------------------------------------------------------------------------

describe('RolesService.getRoles', () => {
  beforeEach(() => {
    invalidateRolesCache()
  })

  it('returns roles from DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeRole()])

    const result = await service.roles.getRoles()
    expect(result.roles).toHaveLength(1)
    expect(result.roles[0].slug).toBe('volunteer')
  })

  it('caches roles on second call', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeRole()])

    await service.roles.getRoles()
    await service.roles.getRoles()

    // DB is queried 2 times on the first call (roles, user counts; a seeded
    // role has no sealed value to read headers for), then 0 times on the
    // cached second call — total = 2
    expect(db.select).toHaveBeenCalledTimes(2)
  })

  it('returns empty roles list when no roles in DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    const result = await service.roles.getRoles()
    expect(result.roles).toEqual([])
  })
})

/** A `hub`-tier value as a hub role's write carries it; the group-keys write guard is stubbed below. */
const SEALED = { tier: 4, blob: 'ab'.repeat(542), headers: [] }

/** The write guard and header store run against the chain in the integration tier; here they are stubbed. */
function stubGroupKeys() {
  return {
    putHubValue: vi.spyOn(GroupKeysService.prototype, 'putHubValue').mockResolvedValue(),
    deleteHeaders: vi.spyOn(GroupKeysService.prototype, 'deleteHeaders').mockResolvedValue(),
    hubValues: vi.spyOn(GroupKeysService.prototype, 'hubValues').mockResolvedValue(new Map()),
  }
}

describe('RolesService.createHubRole', () => {
  beforeEach(() => { vi.restoreAllMocks() })

  it('throws 409 when the id already exists', async () => {
    const { db, service } = setup()
    const stubs = stubGroupKeys()
    // The id's unique index swallowed the insert (ON CONFLICT DO NOTHING
    // returned no row) — this is also what the loser of a concurrent
    // same-id create sees, so it must be a 409, never a 500.
    db.$setInsertResult([])

    await expect(
      service.roles.createHubRole('hub-a', { id: 'role-00000000-0000-4000-8000-000000000001', permissions: ['calls:answer'], sealed: SEALED }),
    ).rejects.toMatchObject({ status: 409 })
    expect(stubs.putHubValue).not.toHaveBeenCalled()
  })

  it('stores the sealed value and the hub as owner, never a plaintext name (#2780, #2961)', async () => {
    const { db, service } = setup()
    const stubs = stubGroupKeys()
    const id = 'role-00000000-0000-4000-8000-000000000002'
    db.$setInsertResult([{ id }])
    db.$setSelectResult([makeRole({ id, name: null, slug: id, description: '', hubId: 'hub-a', sealedBlob: SEALED.blob })])

    await service.roles.createHubRole('hub-a', { id, permissions: ['calls:answer'], sealed: SEALED })
    const values = (db.insert as ReturnType<typeof vi.fn>).mock.results[0]!.value.values.mock.calls[0]![0]
    expect(values).toMatchObject({ id, name: null, slug: id, description: '', hubId: 'hub-a', sealedBlob: SEALED.blob })
    // ...and its headers pass the write guard as a `hub-role` document of that hub.
    expect(stubs.putHubValue).toHaveBeenCalledWith(expect.anything(), 'hub-a', 'hub-role', id, SEALED)
  })

  it('refuses a permission the catalogue does not define', async () => {
    const { service } = setup()
    stubGroupKeys()
    await expect(
      service.roles.createHubRole('hub-a', { id: 'role-00000000-0000-4000-8000-000000000003', permissions: ['calls:answer', 'not:a-permission'], sealed: SEALED }),
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe('RolesService.updateHubRole', () => {
  beforeEach(() => { vi.restoreAllMocks() })

  it('throws 404 when role not found', async () => {
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([])

    await expect(service.roles.updateHubRole('hub-a', 'nonexistent', { permissions: [] })).rejects.toMatchObject({ status: 404 })
  })

  it('throws 403 when updating a system role', async () => {
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([makeRole({ isSystem: true, hubId: 'hub-a' })])

    await expect(service.roles.updateHubRole('hub-a', 'role-1', { permissions: ['calls:answer'] })).rejects.toMatchObject({ status: 403 })
  })

  it('does not reach another hub\'s role', async () => {
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([makeRole({ hubId: 'hub-b' })])

    await expect(service.roles.updateHubRole('hub-a', 'role-1', { sealed: SEALED }))
      .rejects.toMatchObject({ status: 404 })
  })

  it('refuses a deployment-wide role with 403 and writes nothing', async () => {
    const { db, service } = setup()
    const stubs = stubGroupKeys()
    db.$setSelectResult([makeRole({ hubId: null })])

    await expect(service.roles.updateHubRole('hub-a', 'role-1', { sealed: SEALED }))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('deployment-wide') })
    expect(db.update).not.toHaveBeenCalled()
    expect(stubs.putHubValue).not.toHaveBeenCalled()
  })

  it('writes the row, re-guards the new sealed value, and returns it read back', async () => {
    // The permission path runs the hub-admin invariant, covered against real
    // PostgreSQL in the integration tier; this pins the read-back.
    const { db, service } = setup()
    const stubs = stubGroupKeys()
    db.$setSelectResults([[makeRole({ hubId: 'hub-a' })], [makeRole({ hubId: 'hub-a', updatedAt: new Date() })]])

    const result = await service.roles.updateHubRole('hub-a', 'role-1', { sealed: SEALED })
    expect(result.id).toBe('role-1')
    expect(db.update).toHaveBeenCalled()
    expect(stubs.putHubValue).toHaveBeenCalledWith(expect.anything(), 'hub-a', 'hub-role', 'role-1', SEALED)
  })
})

describe('RolesService.deleteHubRole', () => {
  beforeEach(() => { vi.restoreAllMocks() })

  it('throws 404 when role not found', async () => {
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([])

    await expect(service.roles.deleteHubRole('hub-a', 'nonexistent')).rejects.toMatchObject({ status: 404 })
  })

  it('does not reach another hub\'s role', async () => {
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([makeRole({ hubId: 'hub-b' })])

    await expect(service.roles.deleteHubRole('hub-a', 'role-1')).rejects.toMatchObject({ status: 404 })
    expect(db.delete).not.toHaveBeenCalled()
  })

  it('refuses a deployment-wide role with 403 and deletes nothing', async () => {
    // Not a default role: the refusal is about who owns it, not its flags.
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([makeRole({ isDefault: false, hubId: null })])

    await expect(service.roles.deleteHubRole('hub-a', 'role-1'))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('deployment-wide') })
    expect(db.delete).not.toHaveBeenCalled()
  })

  it('throws 403 when deleting a default role', async () => {
    const { db, service } = setup()
    stubGroupKeys()
    db.$setSelectResult([makeRole({ isDefault: true, hubId: 'hub-a' })])

    await expect(service.roles.deleteHubRole('hub-a', 'role-1')).rejects.toMatchObject({ status: 403 })
  })

  it('deletes a non-default role and its headers with it', async () => {
    const { db, service } = setup()
    const stubs = stubGroupKeys()
    db.$setSelectResult([makeRole({ isDefault: false, hubId: 'hub-a' })])

    const result = await service.roles.deleteHubRole('hub-a', 'role-1')
    expect(result).toEqual({ ok: true })
    expect(db.delete).toHaveBeenCalled()
    expect(stubs.deleteHeaders).toHaveBeenCalledWith(expect.anything(), { hub: 'hub-a', typeRef: 'hub-role' }, ['role-1'])
  })
})

// ---------------------------------------------------------------------------
// CAPTCHA
// ---------------------------------------------------------------------------

describe('CaptchaService.storeCaptcha', () => {
  it('stores captcha and returns ok', async () => {
    const { db, service } = setup()

    const result = await service.captcha.storeCaptcha({ callSid: 'CA123', expected: '1234' })
    expect(result).toEqual({ ok: true })
    expect(db.insert).toHaveBeenCalled()
  })
})

// submitCaptcha keeps the challenge across attempts and locks its row: it is
// covered against real PostgreSQL in integration/captcha-challenge.test.ts, and
// its classifier in unit/captcha-outcome.test.ts.

// ---------------------------------------------------------------------------
// TTL Overrides
// ---------------------------------------------------------------------------

describe('TtlCleanupService.getTTLOverrides', () => {
  it('returns empty overrides when null', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ ttlOverrides: null })])

    const result = await service.ttlCleanup.getTTLOverrides()
    expect(result.overrides).toEqual({})
  })

  it('returns stored overrides', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ ttlOverrides: { sessions: 86400 } })])

    const result = await service.ttlCleanup.getTTLOverrides()
    expect(result.overrides).toHaveProperty('sessions')
  })
})

describe('TtlCleanupService.updateTTLOverrides', () => {
  it('throws 400 for invalid TTL values', async () => {
    const { service } = setup()
    await expect(
      service.ttlCleanup.updateTTLOverrides({ sessions: -100 }),
    ).rejects.toMatchObject({ status: 400 })
  })
})

// ---------------------------------------------------------------------------
// getCleanupMetrics
// ---------------------------------------------------------------------------

describe('TtlCleanupService.getCleanupMetrics', () => {
  it('returns empty metrics when null in DB', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ cleanupMetrics: null })])

    const result = await service.ttlCleanup.getCleanupMetrics()
    expect(result).toBeDefined()
  })

  it('returns a schema-valid body for the fresh-row {} (#3144)', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow({ cleanupMetrics: {} })])

    const result = await service.ttlCleanup.getCleanupMetrics()
    expect(cleanupMetricsSchema.parse(result)).toEqual(result)
  })

  it('returns stored metrics', async () => {
    const { db, service } = setup()
    const metrics = { lastRunAt: new Date().toISOString(), deletedSessions: 5, deletedChallenges: 2 }
    db.$setSelectResult([makeSettingsRow({ cleanupMetrics: metrics })])

    const result = await service.ttlCleanup.getCleanupMetrics()
    expect(result).toMatchObject(metrics)
  })
})

// ---------------------------------------------------------------------------
// archiveHub
// ---------------------------------------------------------------------------

describe('HubService.archiveHub', () => {
  it('throws 404 when hub not found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    await expect(service.hubs.archiveHub('nonexistent')).rejects.toMatchObject({ status: 404 })
  })

  it('updates hub status to archived', async () => {
    const { db, service } = setup()
    // The hub; the active hubs (two, so none is the only one and nothing is kept);
    // then the hub and its numbers read back. Archiving moves none of what it holds (#3954).
    db.$setSelectResults([[makeHub()], [{ id: 'hub-1' }, { id: 'hub-2' }], [makeHub({ status: 'archived' })], []])

    const result = await service.hubs.archiveHub('hub-1')
    expect(result).toEqual({ ok: true })
    expect(db.update).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// deleteHub
// ---------------------------------------------------------------------------

describe('HubService.deleteHub', () => {
  const noProviderMedia = {
    deleteForCalls: async () => ({ deleted: 0, failed: [] }),
    deleteForHub: async () => ({ deleted: 0, failed: [] }),
    retryPending: async () => ({ deleted: 0, failed: [] }),
  }

  it('throws 404 when hub not found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    await expect(service.hubs.deleteHub('nonexistent', { eraseForHub: vi.fn() }, noProviderMedia)).rejects.toMatchObject({ status: 404 })
  })

  it('executes transaction to delete hub and cascade data', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeHub()])

    // deleteHub transaction uses execute, select, update and delete — mock all
    const tx = {
      execute: vi.fn().mockResolvedValue([]),
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), { for: vi.fn().mockResolvedValue([]) })),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
        }),
      }),
      delete: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }
    ;(db as any).transaction = vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx))

    const eraseForHub = vi.fn().mockResolvedValue(undefined)
    const result = await service.hubs.deleteHub('hub-1', { eraseForHub }, noProviderMedia)
    expect(result).toEqual({ ok: true })
    expect(eraseForHub).toHaveBeenCalledWith('hub-1')
    expect(eraseForHub.mock.invocationCallOrder[0], 'sealed recordings go before the rows that name them')
      .toBeLessThan((db as any).transaction.mock.invocationCallOrder[0])
  })

  it('drops nothing when a sealed recording cannot be deleted (#2338)', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeHub()])
    ;(db as any).transaction = vi.fn()
    const refusal = new SealedRecordingDeleteError('hub-1', [{ callId: 'c1', error: 'store down' }])

    await expect(service.hubs.deleteHub('hub-1', { eraseForHub: vi.fn().mockRejectedValue(refusal) }, noProviderMedia))
      .rejects.toMatchObject({ status: 502 })
    expect((db as any).transaction, 'the rows that name the blobs must survive the refusal').not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// runCleanup
// ---------------------------------------------------------------------------

describe('TtlCleanupService.runCleanup', () => {
  // The rate-limit trim+delete now runs as a single SQL CTE (issue #1127 —
  // `select().from(rateLimits)` with no limit used to pull every distinct
  // rate-limit key in the table into Node memory on every tick), so what
  // this layer owns is the metrics bookkeeping around the row count the
  // statement returns. db.$setExecuteResult represents the deleted-key rows
  // the CTE's RETURNING clause produces.

  it('deletes expired rate limit entries and returns metrics', async () => {
    const { db, service } = setup()

    // Select sequence: getSettings only — rate limits are no longer
    // selected into app memory.
    db.$setSelectResults([
      [makeSettingsRow({ ttlOverrides: null, cleanupMetrics: null })],
    ])
    db.$setExecuteResult([{ key: 'stale-key' }])
    db.$setDeleteResult([])

    const metrics = await service.ttlCleanup.runCleanup()

    expect(metrics.rateLimitEntriesDeleted).toBe(1)
    expect(db.execute).toHaveBeenCalled()
    // getSettings() is the only select — the rate_limits table is no
    // longer pulled into app memory, only trimmed/deleted via the execute
    // CTE above.
    expect(db.select).toHaveBeenCalledTimes(1)
  })

  it('deletes expired CAPTCHA challenges', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({ ttlOverrides: null, cleanupMetrics: null })],
    ])
    db.$setExecuteResult([])
    db.$setDeleteResult([{ id: 'cap-1' }, { id: 'cap-2' }])

    const metrics = await service.ttlCleanup.runCleanup()

    expect(metrics.captchaChallengesDeleted).toBe(2)
  })

  it('preserves existing accumulated metrics from DB', async () => {
    const { db, service } = setup()
    const existing = {
      rateLimitEntriesDeleted: 10,
      captchaChallengesDeleted: 5,
      lastCleanupAt: '2024-01-01T00:00:00.000Z',
    }
    db.$setSelectResults([
      [makeSettingsRow({ cleanupMetrics: existing })],
    ])
    db.$setExecuteResult([])
    db.$setDeleteResult([{ id: 'cap-1' }])

    const metrics = await service.ttlCleanup.runCleanup()

    // Accumulated from existing + new
    expect(metrics.captchaChallengesDeleted).toBe(6)
    expect(metrics.rateLimitEntriesDeleted).toBe(10)
  })

  it('returns all counters as numbers when cleanup_metrics is the fresh-row {} (#3144)', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[makeSettingsRow({ ttlOverrides: null, cleanupMetrics: {} })]])
    db.$setExecuteResult([{ key: 'rl-1' }, { key: 'rl-2' }])
    db.$setDeleteResult([{ id: 'cap-1' }])

    const metrics = await service.ttlCleanup.runCleanup()

    expect(cleanupMetricsSchema.parse(metrics)).toEqual(metrics)
    expect(metrics.rateLimitEntriesDeleted).toBe(2)
    expect(metrics.captchaChallengesDeleted).toBe(1)
    expect(metrics.expiredSessionsDeleted).toBe(0)
    expect(metrics.completedBlastQueuesDeleted).toBe(0)
  })

  it('fills counters missing from a partial stored row', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[makeSettingsRow({ cleanupMetrics: { rateLimitEntriesDeleted: 3 } })]])
    db.$setExecuteResult([])
    db.$setDeleteResult([])

    const metrics = await service.ttlCleanup.runCleanup()

    expect(cleanupMetricsSchema.parse(metrics)).toEqual(metrics)
    expect(metrics.rateLimitEntriesDeleted).toBe(3)
  })

  it('sets lastCleanupAt to a current ISO timestamp', async () => {
    const { db, service } = setup()
    const before = new Date().toISOString()
    db.$setSelectResults([
      [makeSettingsRow({ ttlOverrides: null, cleanupMetrics: null })],
    ])
    db.$setExecuteResult([])
    db.$setDeleteResult([])

    const metrics = await service.ttlCleanup.runCleanup()

    expect(metrics.lastCleanupAt).toBeDefined()
    expect(metrics.lastCleanupAt! >= before).toBe(true)
  })

  it('updates systemSettings with new metrics', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow({ ttlOverrides: null, cleanupMetrics: null })],
    ])
    db.$setExecuteResult([])
    db.$setDeleteResult([])

    await service.ttlCleanup.runCleanup()

    expect(db.update).toHaveBeenCalled()
  })

  it('rethrows database errors', async () => {
    const { db, service } = setup()
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockRejectedValue(new Error('DB connection failed')),
      }),
    })

    await expect(service.ttlCleanup.runCleanup()).rejects.toThrow('DB connection failed')
  })
})

// ---------------------------------------------------------------------------
// clearExpiredApiRateLimits
// ---------------------------------------------------------------------------

describe('RateLimitService.clearExpiredApiRateLimits', () => {
  it('deletes api_rate_limits rows older than the expiry window', async () => {
    const { db, service } = setup()
    db.$setDeleteResult([{ key: 'strict:1.2.3.4' }])

    await service.rateLimits.clearExpiredApiRateLimits()

    expect(db.delete).toHaveBeenCalled()
  })
})
