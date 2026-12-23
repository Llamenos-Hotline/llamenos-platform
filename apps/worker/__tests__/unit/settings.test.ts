import { describe, it, expect } from 'vitest'
import { ServiceError } from '@worker/services/service-error'
import { createSettingsDomain } from '@worker/services/settings-domain'
import { createMockDb } from './mock-db'
import { hubDetailResponseSchema, hubListResponseSchema } from '@protocol/schemas/hubs'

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
    callSettings: {
      queueTimeoutSeconds: 90,
      voicemailMaxSeconds: 120,
    },
    ivrLanguages: ['en'],
    setupCompleted: false,
    hotlineName: null,
    foundingHubId: null,
    reportsEnabled: false,
    messagingConfig: null,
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
    timezone: 'UTC',
    createdBy: 'admin-pubkey',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function setup() {
  const { db } = createMockDb()
  // updateHubSettings (#1144) now reads its merged result back via
  // `.returning()` instead of computing it purely in JS — give it a
  // non-empty default row so tests that don't care about the exact
  // persisted shape don't have to set one up themselves.
  db.$setInsertResult([{ settings: {} }])
  const service = createSettingsDomain(db as any)
  return { db, service }
}

// ---------------------------------------------------------------------------
// ServiceError
// ---------------------------------------------------------------------------

describe('ServiceError', () => {
  it('has status and message', () => {
    const err = new ServiceError(404, 'Not found')
    expect(err.status).toBe(404)
    expect(err.message).toBe('Not found')
    expect(err.name).toBe('ServiceError')
    expect(err).toBeInstanceOf(Error)
  })

  it('is thrown as an Error subclass', () => {
    expect(() => {
      throw new ServiceError(403, 'Forbidden')
    }).toThrow('Forbidden')
  })
})

// ---------------------------------------------------------------------------
// checkRateLimit
// ---------------------------------------------------------------------------

describe('RateLimitService.checkRateLimit', () => {
  it('throws 400 for empty key', async () => {
    const { service } = setup()
    await expect(
      service.rateLimits.checkRateLimit({ key: '', maxPerMinute: 5 }),
    ).rejects.toThrow(ServiceError)
    await expect(
      service.rateLimits.checkRateLimit({ key: '', maxPerMinute: 5 }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 for key with invalid characters', async () => {
    const { service } = setup()
    await expect(
      service.rateLimits.checkRateLimit({ key: 'bad key!', maxPerMinute: 5 }),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid rate limit key' })
  })

  it('throws 400 for key exceeding 256 chars', async () => {
    const { service } = setup()
    const longKey = 'a'.repeat(257)
    await expect(
      service.rateLimits.checkRateLimit({ key: longKey, maxPerMinute: 5 }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 for non-integer maxPerMinute', async () => {
    const { service } = setup()
    await expect(
      service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 1.5 }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('maxPerMinute') })
  })

  it('throws 400 for maxPerMinute < 1', async () => {
    const { service } = setup()
    await expect(
      service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 0 }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 for maxPerMinute > 1000', async () => {
    const { service } = setup()
    await expect(
      service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 1001 }),
    ).rejects.toMatchObject({ status: 400 })
  })

  // The window arithmetic now runs inside a single atomic SQL statement
  // (#1492), so what this layer owns is the verdict boundary applied to the
  // count the statement returns. The counting, window expiry and concurrency
  // behaviour are asserted against real PostgreSQL in
  // __tests__/integration/rate-limit-concurrency.test.ts — a mocked db cannot
  // exhibit the interleaving that made the old read-modify-write undercount.

  it('returns not limited for the first request in a window', async () => {
    const { db, service } = setup()
    db.$setExecuteResult([{ count: 1 }])

    const result = await service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 3 })
    expect(result).toEqual({ limited: false })
  })

  it('returns not limited when the in-window count is within the budget', async () => {
    const { db, service } = setup()
    db.$setExecuteResult([{ count: 3 }])

    const result = await service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 3 })
    expect(result).toEqual({ limited: false })
  })

  it('returns limited once the in-window count exceeds the budget', async () => {
    const { db, service } = setup()
    db.$setExecuteResult([{ count: 4 }])

    const result = await service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 3 })
    expect(result).toEqual({ limited: true })
  })

  it('counts the request through a single statement, not a read-then-write', async () => {
    const { db, service } = setup()
    db.$setExecuteResult([{ count: 1 }])

    await service.rateLimits.checkRateLimit({ key: 'caller:1', maxPerMinute: 3 })

    expect(db.execute).toHaveBeenCalledTimes(1)
    expect(db.select).not.toHaveBeenCalled()
  })

  it('allows alphanumeric keys with colons, underscores, hyphens', async () => {
    const { db, service } = setup()
    db.$setExecuteResult([{ count: 1 }])

    // Should not throw
    await expect(
      service.rateLimits.checkRateLimit({ key: 'hub-1:caller_abc:123', maxPerMinute: 5 }),
    ).resolves.toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// clearRateLimits
// ---------------------------------------------------------------------------

describe('RateLimitService.clearRateLimits', () => {
  it('calls db.delete on the rate limits table', async () => {
    const { db, service } = setup()

    await service.rateLimits.clearRateLimits()

    expect(db.delete).toHaveBeenCalled()
  })

  it('resolves without error', async () => {
    const { service } = setup()
    await expect(service.rateLimits.clearRateLimits()).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// getSpamSettings
// ---------------------------------------------------------------------------

describe('SpamSettingsService.getSpamSettings', () => {
  it('returns spam settings from DB', async () => {
    const { db, service } = setup()
    const spamSettings = {
      voiceCaptchaEnabled: true,
      rateLimitEnabled: true,
      maxCallsPerMinute: 5,
      blockDurationMinutes: 60,
    }
    db.$setSelectResult([makeSettingsRow({ spamSettings })])

    const result = await service.spamSettings.getSpamSettings()
    // A row stored before overLimitAction existed reads as the operator's default (#2179).
    expect(result).toEqual({ ...spamSettings, overLimitAction: 'message' })
  })

  it('returns defaults when spamSettings is null in DB', async () => {
    const { db, service } = setup()
    // First select (getSettings): row with null spam settings
    // Then insert for upsert (getSettings upserts if missing)
    db.$setSelectResult([makeSettingsRow({ spamSettings: null })])

    const result = await service.spamSettings.getSpamSettings()
    expect(result).toMatchObject({
      voiceCaptchaEnabled: false,
      rateLimitEnabled: true,
      maxCallsPerMinute: 3,
      blockDurationMinutes: 30,
      overLimitAction: 'message',
    })
  })
})

// ---------------------------------------------------------------------------
// updateSpamSettings
// ---------------------------------------------------------------------------

describe('SpamSettingsService.updateSpamSettings', () => {
  it('merges partial updates with existing settings', async () => {
    const { db, service } = setup()
    const existing = {
      voiceCaptchaEnabled: false,
      rateLimitEnabled: true,
      maxCallsPerMinute: 3,
      blockDurationMinutes: 30,
    }
    // Two getSettings calls: one for getSpamSettings, one internally
    db.$setSelectResults([
      [makeSettingsRow({ spamSettings: existing })],
      [makeSettingsRow({ spamSettings: existing })],
    ])

    const result = await service.spamSettings.updateSpamSettings({ maxCallsPerMinute: 10 })
    expect(result.maxCallsPerMinute).toBe(10)
    // Other fields should be preserved
    expect(result.voiceCaptchaEnabled).toBe(false)
    expect(result.blockDurationMinutes).toBe(30)
  })

  it('calls db.update to persist changes', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeSettingsRow()])

    await service.spamSettings.updateSpamSettings({ voiceCaptchaEnabled: true })

    expect(db.update).toHaveBeenCalled()
  })
})

describe('SpamSettingsService per-hub spam settings (#1051)', () => {
  it('reads the hub override layered over the platform values', async () => {
    const { db, service } = setup()
    db.$setSelectResults([
      [makeSettingsRow()], // system_settings
      [{ hubId: 'hub-a', settings: { spamSettings: { rateLimitEnabled: false } } }], // hub_settings
    ])
    const result = await service.spamSettings.getSpamSettings('hub-a')
    expect(result.rateLimitEnabled).toBe(false)
    expect(result.maxCallsPerMinute).toBe(3) // inherited from platform
  })

  it('a hub without an override inherits the platform values', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[makeSettingsRow()], []])
    const result = await service.spamSettings.getSpamSettings('hub-b')
    expect(result.rateLimitEnabled).toBe(true)
  })

  it('hub update persists to hub_settings and never to system_settings', async () => {
    const { db, service } = setup()
    // updateHubSettings (#1144) no longer reads the existing blob before
    // writing — it merges atomically in SQL — so only the caller's own
    // read (existing overrides) and the post-update re-read consume
    // SELECTs now.
    db.$setSelectResults([
      [{ hubId: 'hub-a', settings: {} }], // updateSpamSettings -> getHubSettings (existing overrides)
      [makeSettingsRow()], // re-read effective: system_settings
      [{ hubId: 'hub-a', settings: { spamSettings: { rateLimitEnabled: false } } }],
    ])
    await service.spamSettings.updateSpamSettings({ rateLimitEnabled: false }, 'hub-a')
    expect(db.insert).toHaveBeenCalled()
    expect(db.update).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// getHubs
// ---------------------------------------------------------------------------

describe('HubService.getHubs', () => {
  it('returns empty array when no hubs exist', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    const result = await service.hubs.getHubs()
    expect(result.hubs).toEqual([])
  })

  it('maps DB rows to Hub shape with ISO timestamps', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeHub()])

    const result = await service.hubs.getHubs()
    expect(result.hubs).toHaveLength(1)
    expect(result.hubs[0].id).toBe('hub-1')
    expect(result.hubs[0].name).toBe('Test Hub')
    expect(result.hubs[0].slug).toBe('test-hub')
    expect(result.hubs[0].status).toBe('active')
    // Timestamps should be ISO strings
    expect(typeof result.hubs[0].createdAt).toBe('string')
    expect(result.hubs[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('returns multiple hubs', async () => {
    const { db, service } = setup()
    db.$setSelectResult([
      makeHub({ id: 'hub-1', name: 'Hub One', slug: 'hub-one' }),
      makeHub({ id: 'hub-2', name: 'Hub Two', slug: 'hub-two' }),
    ])

    const result = await service.hubs.getHubs()
    expect(result.hubs).toHaveLength(2)
    expect(result.hubs.map((h) => h.id)).toEqual(['hub-1', 'hub-2'])
  })
})

// ---------------------------------------------------------------------------
// getHub
// ---------------------------------------------------------------------------

describe('HubService.getHub', () => {
  it('returns hub when found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([makeHub()])

    const result = await service.hubs.getHub('hub-1')
    expect(result.hub.id).toBe('hub-1')
    expect(result.hub.name).toBe('Test Hub')
  })

  it('throws 404 when hub not found', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    await expect(service.hubs.getHub('nonexistent')).rejects.toMatchObject({
      status: 404,
    })
  })

  it('throws ServiceError not generic Error', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    await expect(service.hubs.getHub('nonexistent')).rejects.toBeInstanceOf(ServiceError)
  })
})

// ---------------------------------------------------------------------------
// createHub
// ---------------------------------------------------------------------------

describe('HubService.createHub', () => {
  const validHub = {
    id: 'hub-new',
    name: 'New Hub',
    slug: 'new-hub',
    description: 'A new hub',
    status: 'active' as const,
    timezone: 'America/New_York',
    createdBy: 'admin-pk',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  const founder = { pubkey: 'admin-pk', roleIds: ['role-hub-admin'] }
  // A hub with no chain gets its founder's roles from the founder row createHub locks and reads.
  const founderRow = { active: true, status: 'active', hubRoles: [] }

  it('throws 409 when slug already exists', async () => {
    const { db, service } = setup()
    // Slug check returns existing hub
    db.$setSelectResult([makeHub({ slug: 'new-hub' })])

    await expect(service.hubs.createHubWithoutChain(validHub, founder)).rejects.toMatchObject({
      status: 409,
      message: 'Hub slug already exists',
    })
  })

  it('creates hub when slug is unique', async () => {
    const { db, service } = setup()
    // Selects in order: slug check (none), the active hubs (none, so no channel is kept, #3954),
    // founder row, role catalog, the platform retention limits, then the read-back (hub row, its numbers)
    db.$setSelectResults([[], [], [founderRow], [], [], [makeHub({ id: 'hub-new' })], []])
    db.$setInsertResult([])

    const result = await service.hubs.createHubWithoutChain(validHub, founder)
    expect(result.hub.id).toBe('hub-new')
    expect(db.insert).toHaveBeenCalled()
  })

  it('creates hub_settings row after creating hub', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[], [], [founderRow], [], [], [makeHub({ id: 'hub-new' })], []])
    db.$setInsertResult([])

    await service.hubs.createHubWithoutChain(validHub, founder)
    // insert is called three times: the hub, its retention rows (one per category, #2186), hub_settings
    expect(db.insert).toHaveBeenCalledTimes(3)
  })

  it('grants the founder their admin role in the same transaction as the hub (#2126)', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[], [], [founderRow], [], [], [makeHub({ id: 'hub-new' })], []])
    db.$setInsertResult([])

    await service.hubs.createHubWithoutChain(validHub, founder)
    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(db.update).toHaveBeenCalledTimes(1)
  })

  it('creates no hub when the founder does not exist', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[], [], []])

    await expect(service.hubs.createHubWithoutChain(validHub, founder)).rejects.toMatchObject({ status: 404 })
    expect(db.insert).not.toHaveBeenCalled()
  })

  it('creates no hub when the founder is deactivated', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[], [], [{ ...founderRow, active: false }]])

    await expect(service.hubs.createHubWithoutChain(validHub, founder)).rejects.toMatchObject({ status: 409 })
    expect(db.insert).not.toHaveBeenCalled()
  })

  it('creates no hub when the founder role confers no admin authority', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[], [], [founderRow], []])

    await expect(service.hubs.createHubWithoutChain(validHub, { pubkey: 'admin-pk', roleIds: ['role-volunteer'] }))
      .rejects.toMatchObject({ status: 400 })
    expect(db.insert).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// updateHub
// ---------------------------------------------------------------------------

describe('HubService.updateHub', () => {
  it('throws 404 when hub does not exist', async () => {
    const { db, service } = setup()
    db.$setSelectResult([])

    await expect(service.hubs.updateHub('nonexistent', { name: 'New Name' })).rejects.toMatchObject({
      status: 404,
    })
  })

  it('calls db.update when hub exists', async () => {
    const { db, service } = setup()
    const hub = makeHub({ name: 'Updated Hub' })
    // updateHub: existence check, then the update, then the read-back (hub row, its numbers)
    db.$setSelectResults([[hub], [hub], []])

    await service.hubs.updateHub('hub-1', { name: 'Updated Hub' })

    expect(db.update).toHaveBeenCalled()
  })

  it('writes no timezone when the update does not name one, and writes it when it does (#1054)', async () => {
    const { db, service } = setup()
    const hub = makeHub({ timezone: 'America/New_York' })
    db.$setSelectResults([[hub], [hub], [], [hub], [hub], []])
    const setArgs = () => db.update.mock.results.map((r) => (r.value as { set: { mock: { calls: unknown[][] } } }).set.mock.calls[0][0])

    await service.hubs.updateHub('hub-1', { name: 'Renamed' })
    expect(setArgs()[0]).not.toHaveProperty('timezone')

    await service.hubs.updateHub('hub-1', { timezone: 'Europe/Berlin' })
    expect(setArgs()[1]).toMatchObject({ timezone: 'Europe/Berlin' })
  })

  it('reports the stored zone on every read of a hub', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[makeHub({ timezone: 'Asia/Kolkata' })], [], [makeHub({ timezone: 'Asia/Kolkata' })], []])
    expect((await service.hubs.getHub('hub-1')).hub.timezone).toBe('Asia/Kolkata')
    expect((await service.hubs.getHubs()).hubs[0].timezone).toBe('Asia/Kolkata')
  })

  it('every read of a hub satisfies the declared response contract, timezone included', async () => {
    const { db, service } = setup()
    db.$setSelectResults([[makeHub()], [], [makeHub()], [], [makeHub()], [makeHub()], []])
    // The route tests mock the service, so this is the check that the REAL row
    // mapping fills every required `Hub` field.
    expect(hubDetailResponseSchema.parse(await service.hubs.getHub('hub-1')).hub.timezone).toBe('UTC')
    expect(hubListResponseSchema.parse(await service.hubs.getHubs()).hubs[0].timezone).toBe('UTC')
    expect(hubDetailResponseSchema.parse(await service.hubs.updateHub('hub-1', { name: 'x' })).hub.timezone).toBe('UTC')
  })
})
