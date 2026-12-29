import { VALID_HUB_FOUNDING } from '../../helpers/hub-genesis'
/**
 * Unit tests for routes/setup.ts
 *
 * Tests: permission enforcement, setup state get/update/complete,
 * Signal connection testing, Signal registration flow,
 * WhatsApp connection testing, SSRF guard on bridge URLs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import setupRoutes from '@worker/routes/setup'
import { validateExternalUrlWithDns } from '@worker/lib/ssrf-guard'
import * as signalRegistration from '@worker/messaging/signal/registration'
import { settingsDomainMock } from '../../helpers/settings-domain-mock'

// Mock Signal registration functions
vi.mock('@worker/messaging/signal/registration', () => ({
  startRegistration: vi.fn(),
  verifyRegistration: vi.fn(),
  unregisterNumber: vi.fn(),
  getAccountInfo: vi.fn(),
}))

// The routes judge a bridge URL with the resolving check (#2155). Everything
// else in the guard stays real; only that verdict is the test's to set.
vi.mock('@worker/lib/ssrf-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@worker/lib/ssrf-guard')>()),
  validateExternalUrlWithDns: vi.fn().mockResolvedValue(null), // null = valid URL
}))

// ---------------------------------------------------------------------------
// Test app factory
// ---------------------------------------------------------------------------

function makeApp(opts: {
  permissions?: string[]
  pubkey?: string
  env?: Record<string, string>
  services?: Record<string, unknown>
} = {}) {
  const {
    permissions = ['settings:manage-setup'],
    pubkey = 'a'.repeat(64),
    env = {},
    services = {},
  } = opts

  const auditLog = vi.fn().mockResolvedValue(undefined)

  const mockSettings = {
    getDeployment: vi.fn().mockResolvedValue({ setupCompleted: false }),
    recordFoundingHub: vi.fn().mockResolvedValue(undefined),
    completeSetup: vi.fn().mockResolvedValue(undefined),
    getDraft: vi.fn().mockResolvedValue(undefined),
    saveDraft: vi.fn().mockResolvedValue(undefined),
    getHubs: vi.fn().mockResolvedValue({ hubs: [] }),
    createHub: vi.fn().mockResolvedValue(undefined),
    // No platform provider configured in the database unless a test says so.
    getTelephonyProvider: vi.fn().mockResolvedValue(null),
    getMessagingConfig: vi.fn().mockResolvedValue({}),
    updateCallSettings: vi.fn().mockResolvedValue({}),
    updateMessagingConfig: vi.fn().mockResolvedValue({}),
    updateReportCategories: vi.fn().mockResolvedValue({ categories: [] }),
  }

  const mockIdentity = {
    setHubRole: vi.fn().mockResolvedValue(undefined),
    // The setup admin has registered this device's X25519 key, as the desktop
    // wizard does before it completes setup (#1034).
    getHpkeRecipients: vi.fn().mockResolvedValue(['f'.repeat(64)]),
  }

  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('services', {
      audit: { log: auditLog },
      ...settingsDomainMock(mockSettings),
      identity: mockIdentity,
      ...(services as Record<string, unknown>),
    } as unknown as AppEnv['Variables']['services'])
    c.set('user', {
      pubkey,
      name: 'Test Admin',
      phone: '+1555000000',
      roles: ['role-super-admin'],
      active: true,
      createdAt: new Date().toISOString(),
      encryptedSecretKey: '',
      transcriptionEnabled: false,
      spokenLanguages: ['en'],
      uiLanguage: 'en',
      profileCompleted: true,
      onBreak: false,
      callPreference: 'phone',
    })
    c.set('requestId', 'test-req')
    c.env = env as unknown as AppEnv['Bindings']
    await next()
  })
  app.route('/', setupRoutes)

  return { app, auditLog, mockSettings, mockIdentity }
}

// ---------------------------------------------------------------------------
// GET /state
// ---------------------------------------------------------------------------

const DRAFT = {
  hotlineName: 'Night Line',
  organization: 'Night Org',
  hubUrl: '',
  language: 'en',
  selectedChannels: ['voice'] as string[],
  voiceSettings: { queueTimeout: 60, voicemailMaxDuration: 120 },
  messagingSettings: { autoResponse: '', inactivityTimeout: 60, maxConcurrent: 3 },
  reportCategories: [] as string[],
}

describe('GET /setup/state', () => {
  it('returns the calling admin\'s own progress, read by their user id', async () => {
    const { app, mockSettings } = makeApp({ pubkey: 'b'.repeat(64) })
    mockSettings.getDraft.mockResolvedValue(DRAFT)

    const res = await app.request('/state')
    expect(res.status).toBe(200)
    const json = await res.json() as Record<string, unknown>
    expect(json.setupCompleted).toBe(false)
    expect(json.draft).toEqual(DRAFT)
    // Voice needs a provider and none is configured: the position is derived, not stored.
    expect(json.completedSteps).toEqual(['identity', 'channels'])
    expect(json.nextStep).toBe('providers')
    expect(mockSettings.getDraft).toHaveBeenCalledWith('b'.repeat(64))
  })

  it('moves the position on when the provider is configured, with the saved answers unchanged', async () => {
    const { app, mockSettings } = makeApp()
    mockSettings.getDraft.mockResolvedValue(DRAFT)
    mockSettings.getTelephonyProvider.mockResolvedValue({ type: 'twilio', phoneNumber: '' })

    const json = await (await app.request('/state')).json() as Record<string, unknown>
    expect(json.completedSteps).toEqual(['identity', 'channels', 'providers'])
    expect(json.nextStep).toBe('settings')
  })

  it('starts an admin with nothing saved at the first step', async () => {
    const { app } = makeApp()

    const json = await (await app.request('/state')).json() as Record<string, unknown>
    expect(json.draft).toBeUndefined()
    expect(json.completedSteps).toEqual([])
    expect(json.nextStep).toBe('identity')
  })

  it('reports every step done once setup is complete and has founded a hub', async () => {
    const { app, mockSettings } = makeApp()
    mockSettings.getDeployment.mockResolvedValue({ setupCompleted: true })
    mockSettings.getHubs.mockResolvedValue({ hubs: [{ id: 'hub-1' }] })

    const json = await (await app.request('/state')).json() as Record<string, unknown>
    expect(json.setupCompleted).toBe(true)
    expect(json.completedSteps).toEqual(['identity', 'channels', 'providers', 'settings'])
    expect(mockSettings.getDraft).not.toHaveBeenCalled()
  })

  it('returns 403 without settings:manage-setup', async () => {
    const { app } = makeApp({ permissions: ['audit:read'] })

    const res = await app.request('/state')
    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// PUT /state
// ---------------------------------------------------------------------------

describe('PUT /setup/state', () => {
  const put = (app: ReturnType<typeof makeApp>['app'], body: unknown) =>
    app.request('/state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('saves the answers under the calling admin\'s own user id and audits', async () => {
    const { app, mockSettings, auditLog } = makeApp({ pubkey: 'c'.repeat(64) })

    const res = await put(app, { draft: DRAFT })

    expect(res.status).toBe(200)
    expect(mockSettings.saveDraft).toHaveBeenCalledWith('c'.repeat(64), DRAFT)
    expect(auditLog).toHaveBeenCalledOnce()
  })

  it('refuses a body that carries a step or a completed flag instead of answers', async () => {
    const { app, mockSettings } = makeApp()

    expect((await put(app, { step: 'telephony' })).status).toBe(400)
    expect((await put(app, { setupCompleted: true })).status).toBe(400)
    expect(mockSettings.saveDraft).not.toHaveBeenCalled()
  })

  it('refuses to keep progress once setup is over', async () => {
    const { app, mockSettings } = makeApp()
    mockSettings.getDeployment.mockResolvedValue({ setupCompleted: true })
    mockSettings.getHubs.mockResolvedValue({ hubs: [{ id: 'hub-1' }] })

    const res = await put(app, { draft: DRAFT })

    expect(res.status).toBe(409)
    expect(mockSettings.saveDraft).not.toHaveBeenCalled()
  })

  it('returns 403 without settings:manage-setup', async () => {
    const { app, mockSettings } = makeApp({ permissions: ['notes:read-own'] })

    const res = await put(app, { draft: DRAFT })

    expect(res.status).toBe(403)
    expect(mockSettings.saveDraft).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// POST /complete
// ---------------------------------------------------------------------------

describe('POST /setup/complete', () => {
  it('completes setup and creates default hub when none exists', async () => {
    const { app, mockSettings, mockIdentity, auditLog } = makeApp({
      env: { HOTLINE_NAME: 'Test Hotline', TWILIO_PHONE_NUMBER: '+15550001234' },
    })
    mockSettings.getHubs.mockResolvedValue({ hubs: [] })

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(res.status).toBe(200)
    // The setup admin founds the hub as part of creating it (#2126) — there is
    // no second step that could fail and leave the hub without an admin.
    expect(mockSettings.createHub).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Test Hotline', phoneNumber: '+15550001234' }),
      // No role id: the founder gets the role the catalog designates by
      // permission (`hubFounderRoleIds`), never a hardcoded one (#1034).
      { pubkey: 'a'.repeat(64), genesis: VALID_HUB_FOUNDING.genesis, numberScope: 'platform' },
    )
    expect(mockIdentity.setHubRole).not.toHaveBeenCalled()
    expect(auditLog).toHaveBeenCalledOnce()
  })

  // #2460: routing matches an incoming call against `hubs.phone_number`. The
  // wizard's provider step stores the hotline number on the platform provider
  // configuration, so that is where the default hub's number comes from — the
  // same precedence the platform adapter is built from (database, then env).
  it("gives the default hub the wizard-configured provider's number", async () => {
    const { app, mockSettings } = makeApp({ env: {} })
    mockSettings.getHubs.mockResolvedValue({ hubs: [] })
    mockSettings.getTelephonyProvider.mockResolvedValue({ type: 'twilio', phoneNumber: '+15557770001' })

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(res.status).toBe(200)
    expect(mockSettings.createHub).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumber: '+15557770001' }),
      { pubkey: 'a'.repeat(64), genesis: VALID_HUB_FOUNDING.genesis, numberScope: 'platform' },
    )
  })

  it('prefers the configured provider to TWILIO_PHONE_NUMBER, as the platform adapter does', async () => {
    const { app, mockSettings } = makeApp({ env: { TWILIO_PHONE_NUMBER: '+15550001234' } })
    mockSettings.getHubs.mockResolvedValue({ hubs: [] })
    mockSettings.getTelephonyProvider.mockResolvedValue({ type: 'telnyx', phoneNumber: '+15557770002' })

    await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(mockSettings.createHub).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumber: '+15557770002' }),
      expect.anything(),
    )
  })

  // #1034: the hub's first admin is its first READER. A founder with no
  // registered device key would found a hub whose admin reader set is empty,
  // and every inbound message to it would be refused.
  it('refuses to found the hub until the setup admin has a registered device key', async () => {
    const { app, mockSettings, mockIdentity } = makeApp()
    mockSettings.getHubs.mockResolvedValue({ hubs: [] })
    mockIdentity.getHpkeRecipients.mockResolvedValue([])

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(res.status).toBe(409)
    expect(mockIdentity.getHpkeRecipients).toHaveBeenCalledWith('a'.repeat(64))
    expect(mockSettings.createHub).not.toHaveBeenCalled()
    expect(mockSettings.completeSetup).not.toHaveBeenCalled()
    expect(mockSettings.recordFoundingHub).not.toHaveBeenCalled()
  })

  // #2963: no hub is founded without its founder's signed genesis.
  it('refuses to found the first hub without the setup admin\'s genesis, and never marks setup complete', async () => {
    const { app, mockSettings } = makeApp()

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('chain_genesis')
    expect(mockSettings.createHub).not.toHaveBeenCalled()
    expect(mockSettings.completeSetup).not.toHaveBeenCalled()
    expect(mockSettings.recordFoundingHub).not.toHaveBeenCalled()
  })

  it('does not create hub when one already exists', async () => {
    const { app, mockSettings } = makeApp()
    mockSettings.getHubs.mockResolvedValue({ hubs: [{ id: 'hub-existing' }] })

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(res.status).toBe(200)
    expect(mockSettings.createHub).not.toHaveBeenCalled()
  })

  it('fails the request when default-hub creation fails, and never marks setup complete', async () => {
    const { app, mockSettings } = makeApp()
    mockSettings.getHubs.mockResolvedValue({ hubs: [] })
    mockSettings.createHub.mockRejectedValue(new Error('DB error'))

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(res.status).toBe(500)
    // The one write is the founding record made before the hub is created; none marks setup complete.
    expect(mockSettings.recordFoundingHub).toHaveBeenCalledTimes(1)
    expect(mockSettings.completeSetup).not.toHaveBeenCalled()
    expect(mockSettings.recordFoundingHub).toHaveBeenCalledWith(VALID_HUB_FOUNDING.id)
  })

  it('uses Hotline as default name when HOTLINE_NAME not set', async () => {
    const { app, mockSettings } = makeApp({ env: {} })
    mockSettings.getHubs.mockResolvedValue({ hubs: [] })

    await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(mockSettings.createHub).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Hotline', slug: 'hotline' }),
      { pubkey: 'a'.repeat(64), genesis: VALID_HUB_FOUNDING.genesis, numberScope: 'platform' },
    )
  })

  // #2195: what the admin typed in the wizard is what comes into force.
  describe('the wizard\'s answers (#2195)', () => {
    const post = (app: ReturnType<typeof makeApp>['app'], body: Record<string, unknown>) =>
      app.request('/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hub: VALID_HUB_FOUNDING, ...body }),
      })

    it('names the default hub, and the instance, what the admin typed — not HOTLINE_NAME', async () => {
      const { app, mockSettings } = makeApp({ env: { HOTLINE_NAME: 'Audit Product' } })
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      const res = await post(app, { hotlineName: '  Audit Crisis Line ' })

      expect(res.status).toBe(200)
      expect(mockSettings.createHub).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Audit Crisis Line', slug: 'audit-crisis-line' }),
        expect.anything(),
      )
      expect(mockSettings.completeSetup).toHaveBeenCalledWith(
        expect.objectContaining({ hotlineName: 'Audit Crisis Line' }),
      )
    })

    it('gives a name with no latin letters a usable slug', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      await post(app, { hotlineName: 'خط الأزمات' })

      expect(mockSettings.createHub).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'خط الأزمات', slug: 'hotline' }),
        expect.anything(),
      )
    })

    it('refuses an empty hotline name and completes nothing', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      const res = await post(app, { hotlineName: '   ' })

      expect(res.status).toBe(400)
      expect(mockSettings.createHub).not.toHaveBeenCalled()
      expect(mockSettings.completeSetup).not.toHaveBeenCalled()
    expect(mockSettings.recordFoundingHub).not.toHaveBeenCalled()
    })

    it('puts the quick settings in force: the hub\'s call settings, the messaging limits and the report categories', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })
      mockSettings.getMessagingConfig.mockResolvedValue({
        sms: { enabled: true }, whatsapp: null, signal: null, rcs: null, telegram: null,
      })

      const res = await post(app, {
        settings: {
          queueTimeoutSeconds: 60,
          voicemailMaxSeconds: 45,
          inactivityTimeout: 30,
          maxConcurrentPerUser: 5,
          autoResponse: 'We got your message',
          reportCategories: ['Incident', 'Other'],
        },
      })

      expect(res.status).toBe(200)
      expect(mockSettings.updateCallSettings).toHaveBeenCalledWith(
        { queueTimeoutSeconds: 60, voicemailMaxSeconds: 45 },
        VALID_HUB_FOUNDING.id,
      )
      expect(mockSettings.updateMessagingConfig).toHaveBeenCalledWith({
        inactivityTimeout: 30,
        maxConcurrentPerUser: 5,
        sms: { enabled: true, autoResponse: 'We got your message' },
      })
      expect(mockSettings.updateReportCategories).toHaveBeenCalledWith({ categories: ['Incident', 'Other'] })
    })

    it('audits the quick settings as the routes that normally write them do, with the same redaction', async () => {
      const { app, mockSettings, auditLog } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })
      mockSettings.getMessagingConfig.mockResolvedValue({
        sms: { enabled: true }, telegram: { enabled: true, botToken: 'bot-secret', webhookSecret: 'hook-secret' },
      })

      const res = await post(app, {
        settings: { queueTimeoutSeconds: 60, inactivityTimeout: 30, autoResponse: 'We got your message' },
      })

      expect(res.status).toBe(200)
      expect(auditLog).toHaveBeenCalledWith('callSettingsUpdated', 'a'.repeat(64), { queueTimeoutSeconds: 60 }, VALID_HUB_FOUNDING.id)
      expect(auditLog).toHaveBeenCalledWith(
        'messagingConfigUpdated',
        'a'.repeat(64),
        {
          inactivityTimeout: 30,
          sms: { enabled: true, autoResponse: 'We got your message' },
          telegram: {
            enabled: true, autoResponse: 'We got your message', botTokenSet: true, webhookSecretSet: true,
          },
        },
        null,
      )
      expect(JSON.stringify(auditLog.mock.calls)).not.toContain('bot-secret')
      expect(JSON.stringify(auditLog.mock.calls)).not.toContain('hook-secret')
    })

    it('audits no settings event for a group the wizard did not ask about', async () => {
      const { app, mockSettings, auditLog } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      await post(app, { settings: { reportCategories: ['Incident'] } })

      const events = auditLog.mock.calls.map((call) => call[0])
      expect(events).toEqual(['setupCompleted'])
    })

    it('leaves alone a group of settings the wizard did not ask about', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      await post(app, { settings: { queueTimeoutSeconds: 60 } })

      expect(mockSettings.updateCallSettings).toHaveBeenCalledWith({ queueTimeoutSeconds: 60, voicemailMaxSeconds: undefined }, VALID_HUB_FOUNDING.id)
      expect(mockSettings.updateMessagingConfig).not.toHaveBeenCalled()
      expect(mockSettings.updateReportCategories).not.toHaveBeenCalled()
    })

    it('refuses a setting outside its range rather than clamping it to something the admin did not choose', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      const res = await post(app, { settings: { queueTimeoutSeconds: 10 } })

      expect(res.status).toBe(400)
      expect(mockSettings.createHub).not.toHaveBeenCalled()
      expect(mockSettings.updateCallSettings).not.toHaveBeenCalled()
    })

    it('puts the call settings in force on the founded hub when a retry arrives with a different hub id', async () => {
      // The real client sequence. Attempt 1 founds the hub and fails after it
      // (its call settings cannot be stored); the retry carries a hub id of its
      // own, as a client that reloaded mints a fresh one. The state is shared
      // across both requests, as the database is.
      const { app, mockSettings } = makeApp()
      const hubs: { id: string }[] = []
      const state: Record<string, unknown> = { setupCompleted: false }
      mockSettings.getHubs.mockImplementation(async () => ({ hubs: [...hubs] }))
      mockSettings.createHub.mockImplementation(async (hub: { id: string }) => { hubs.push({ id: hub.id }) })
      mockSettings.getDeployment.mockImplementation(async () => state)
      mockSettings.recordFoundingHub.mockImplementation(async (id: string) => { state.foundingHubId = id })
      mockSettings.completeSetup.mockImplementation(async () => { state.setupCompleted = true })
      mockSettings.updateCallSettings.mockRejectedValueOnce(new Error('db down'))
      const settings = { queueTimeoutSeconds: 60, voicemailMaxSeconds: 45 }

      const first = await post(app, { settings })
      expect(first.status).toBe(500)
      expect(hubs).toEqual([{ id: VALID_HUB_FOUNDING.id }])
      expect(state.setupCompleted).toBe(false)

      const retryHubId = '7d1c2f4e-0b7a-4e44-9a51-3c2b8e6f0d19'
      expect(retryHubId).not.toBe(VALID_HUB_FOUNDING.id)
      const retry = await post(app, { hub: { ...VALID_HUB_FOUNDING, id: retryHubId }, settings })

      expect(retry.status).toBe(200)
      expect(mockSettings.createHub).toHaveBeenCalledTimes(1)
      expect(mockSettings.updateCallSettings).toHaveBeenCalledTimes(2)
      expect(mockSettings.updateCallSettings).toHaveBeenLastCalledWith(settings, VALID_HUB_FOUNDING.id)
      expect(state.setupCompleted).toBe(true)
    })

    it('applies no call settings to a hub that setup did not found', async () => {
      // A request may name an existing hub's id; only the hub setup founded takes the settings.
      const { app, mockSettings } = makeApp()
      mockSettings.getDeployment.mockResolvedValue({ setupCompleted: false })
      mockSettings.getHubs.mockResolvedValue({ hubs: [{ id: VALID_HUB_FOUNDING.id }] })

      const res = await post(app, { settings: { queueTimeoutSeconds: 60 } })

      expect(res.status).toBe(200)
      expect(mockSettings.createHub).not.toHaveBeenCalled()
      expect(mockSettings.updateCallSettings).not.toHaveBeenCalled()
    })

    it('refuses to rename the hotline or change settings once setup is complete — those belong to their own permissions', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getDeployment.mockResolvedValue({ setupCompleted: true })
      mockSettings.getHubs.mockResolvedValue({ hubs: [{ id: VALID_HUB_FOUNDING.id }] })

      for (const extra of [{ hotlineName: 'Renamed' }, { settings: { queueTimeoutSeconds: 60 } }, { channels: ['reports'] }]) {
        const res = await post(app, extra)
        expect(res.status).toBe(409)
      }

      expect(mockSettings.createHub).not.toHaveBeenCalled()
      expect(mockSettings.updateCallSettings).not.toHaveBeenCalled()
      expect(mockSettings.updateMessagingConfig).not.toHaveBeenCalled()
      expect(mockSettings.updateReportCategories).not.toHaveBeenCalled()
      expect(mockSettings.completeSetup).not.toHaveBeenCalled()
    expect(mockSettings.recordFoundingHub).not.toHaveBeenCalled()
    })

    it('still lets a deployment that starts out marked complete but has no hub name its first hub', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getDeployment.mockResolvedValue({ setupCompleted: true })
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })

      const res = await post(app, { hotlineName: 'First Line' })

      expect(res.status).toBe(200)
      expect(mockSettings.createHub).toHaveBeenCalledWith(expect.objectContaining({ name: 'First Line' }), expect.anything())
    })

    it('does not mark setup complete when a setting cannot be applied', async () => {
      const { app, mockSettings } = makeApp()
      mockSettings.getHubs.mockResolvedValue({ hubs: [] })
      mockSettings.updateCallSettings.mockRejectedValue(new Error('db down'))

      const res = await post(app, { settings: { queueTimeoutSeconds: 60 } })

      expect(res.status).toBe(500)
      // Only the founded hub's record was written, never completion.
      expect(mockSettings.recordFoundingHub).toHaveBeenCalledTimes(1)
    expect(mockSettings.completeSetup).not.toHaveBeenCalled()
      expect(mockSettings.recordFoundingHub).toHaveBeenCalledWith(VALID_HUB_FOUNDING.id)
    })
  })

  it('returns 403 without settings:manage-setup', async () => {
    const { app } = makeApp({ permissions: ['notes:read-own'] })

    const res = await app.request('/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hub: VALID_HUB_FOUNDING }),
    })

    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// POST /test/signal
// ---------------------------------------------------------------------------

describe('POST /setup/test/signal', () => {
  beforeEach(() => {
    vi.mocked(validateExternalUrlWithDns).mockResolvedValue(null)
  })

  it('rejects SSRF-risky URLs', async () => {
    vi.mocked(validateExternalUrlWithDns).mockResolvedValueOnce('SSRF not allowed: private IP range')

    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    const res = await app.request('/test/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl: 'http://192.168.1.1' }),
    })

    expect(res.status).toBe(400)
    const json = await res.json() as Record<string, unknown>
    expect(json.ok).toBe(false)
    expect(typeof json.error).toBe('string')
  })

  it('returns ok:true when bridge responds with 200', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 }) as unknown as typeof fetch

    const res = await app.request('/test/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl: 'https://bridge.example.com' }),
    })

    expect(res.status).toBe(200)
    const json = await res.json() as Record<string, unknown>
    expect(json.ok).toBe(true)
  })

  it('returns ok:false when bridge returns non-200', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 }) as unknown as typeof fetch

    const res = await app.request('/test/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl: 'https://bridge.example.com' }),
    })

    expect(res.status).toBe(400)
    const json = await res.json() as Record<string, unknown>
    expect(json.ok).toBe(false)
  })

  it('returns ok:false when fetch throws (network error)', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    global.fetch = vi.fn().mockRejectedValue(new Error('Connection refused')) as unknown as typeof fetch

    const res = await app.request('/test/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl: 'https://bridge.example.com' }),
    })

    expect(res.status).toBe(400)
    const json = await res.json() as Record<string, unknown>
    expect(json.ok).toBe(false)
    expect(json.error).toBe('Connection refused')
  })

  it('returns 403 without settings:manage-messaging', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-setup'] })

    const res = await app.request('/test/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl: 'https://bridge.example.com' }),
    })

    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// POST /test/whatsapp
// ---------------------------------------------------------------------------

describe('POST /setup/test/whatsapp', () => {
  it('returns ok:true when WhatsApp API responds 200', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 }) as unknown as typeof fetch

    const res = await app.request('/test/whatsapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumberId: '12345', accessToken: 'tok-abc' }),
    })

    expect(res.status).toBe(200)
    const json = await res.json() as Record<string, unknown>
    expect(json.ok).toBe(true)
  })

  it('returns ok:false when WhatsApp API returns error', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401 }) as unknown as typeof fetch

    const res = await app.request('/test/whatsapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumberId: '12345', accessToken: 'bad-token' }),
    })

    expect(res.status).toBe(400)
    const json = await res.json() as Record<string, unknown>
    expect(json.ok).toBe(false)
  })

  it('returns 403 without settings:manage-messaging', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-setup'] })

    const res = await app.request('/test/whatsapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumberId: '12345', accessToken: 'tok-abc' }),
    })

    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// POST /signal/register
// ---------------------------------------------------------------------------

describe('POST /setup/signal/register', () => {
  it('starts registration and audits', async () => {
    vi.mocked(signalRegistration.startRegistration).mockResolvedValue({ step: 'verify_code' } as never)

    const { app, auditLog } = makeApp({ permissions: ['settings:manage-messaging'] })

    const res = await app.request('/signal/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bridgeUrl: 'https://bridge.example.com',
        bridgeApiKey: 'api-key-test',
        phoneNumber: '+15550001234',
        useVoice: false,
      }),
    })

    expect(res.status).toBe(200)
    const json = await res.json() as Record<string, unknown>
    expect(json.step).toBe('verify_code')
    expect(auditLog).toHaveBeenCalledOnce()
  })

  it('returns 400 on SSRF-risky bridge URL', async () => {
    vi.mocked(validateExternalUrlWithDns).mockResolvedValueOnce('Not allowed')

    const { app } = makeApp({ permissions: ['settings:manage-messaging'] })

    const res = await app.request('/signal/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bridgeUrl: 'http://10.0.0.1',
        bridgeApiKey: 'api-key-test',
        phoneNumber: '+15550001234',
      }),
    })

    expect(res.status).toBe(400)
    const json = await res.json() as Record<string, unknown>
    expect(json.step).toBe('failed')
  })

  it('returns 403 without settings:manage-messaging', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-setup'] })

    const res = await app.request('/signal/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeUrl: 'https://bridge.example.com', bridgeApiKey: 'api-key-test', phoneNumber: '+15550001234' }),
    })

    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// GET /signal/account
// ---------------------------------------------------------------------------

describe('GET /setup/signal/account', () => {
  it('returns not-configured when no Signal config', async () => {
    const { app, mockSettings } = makeApp({ permissions: ['settings:manage-messaging'] })
    mockSettings.getMessagingConfig.mockResolvedValue(null)

    const res = await app.request('/signal/account')
    expect(res.status).toBe(200)
    const json = await res.json() as Record<string, unknown>
    expect(json.registered).toBe(false)
    expect(json.error).toContain('not configured')
  })

  it('returns account info when Signal is configured', async () => {
    vi.mocked(signalRegistration.getAccountInfo).mockResolvedValue({ registered: true, number: '+15550001234', devices: [] } as never)

    const { app, mockSettings } = makeApp({ permissions: ['settings:manage-messaging'] })
    mockSettings.getMessagingConfig.mockResolvedValue({
      signal: { bridgeUrl: 'https://bridge.example.com' },
    })

    const res = await app.request('/signal/account')
    expect(res.status).toBe(200)
    const json = await res.json() as Record<string, unknown>
    expect(json.registered).toBe(true)
    expect(json.number).toBe('+15550001234')
  })

  it('returns 403 without settings:manage-messaging', async () => {
    const { app } = makeApp({ permissions: ['settings:manage-setup'] })
    const res = await app.request('/signal/account')
    expect(res.status).toBe(403)
  })
})
