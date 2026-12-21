import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import calls from '@worker/routes/calls'
import { banHash, sealCallerNumber } from '@worker/lib/crypto'
import { hubScope } from '@shared/owner-scope'
import type { AppEnv } from '@worker/types'
import type { activeCalls, callRecords } from '@worker/db/schema'
import { ServiceError } from '@worker/services/service-error'
import { cancelLosingLegs, canAnswerInApp } from '@worker/services/ringing'
import { ringIdentityStub } from '@worker/__tests__/helpers/ring-identity'
import { DEFAULT_ROLES } from '@shared/permissions'
import type { Role } from '@shared/permissions'
import { CRYPTO_FORMAT_CURRENT } from '@protocol/crypto-format'

// Ring-leg cancellation and the in-app-leg check talk to the telephony provider and the
// PBX — both covered in ringing-service.test.ts. Here we only assert the answer route
// invokes them (cancellation only after winning, the claim only when an in-app leg exists).
vi.mock('@worker/services/ringing', async (orig) => ({
  ...(await orig<typeof import('@worker/services/ringing')>()),
  cancelLosingLegs: vi.fn().mockResolvedValue(undefined),
  canAnswerInApp: vi.fn().mockResolvedValue(true),
}))
vi.mock('@worker/lib/ws-events', () => ({ publishEvent: vi.fn() }))

const TEST_KEK = 'a'.repeat(64) // gitleaks:allow
const TEST_BAN_HASH_KEY = 'b'.repeat(64) // gitleaks:allow

/** An `active_calls` row as the service returns it — `callerNumberSealed` is the caller's number sealed under SERVER_KEK. */
function activeCallRow(overrides: Partial<typeof activeCalls.$inferSelect> = {}): typeof activeCalls.$inferSelect {
  return {
    callId: 'call-1',
    pushRef: 'push-ref-1',
    hubId: 'hub-1',
    callerNumberSealed: sealCallerNumber('+15551234567', 'call-1', TEST_KEK),
    answeredBy: null,
    status: 'ringing',
    hasTranscription: false,
    hasVoicemail: false,
    hasRecording: false,
    recordingSid: null,
    reportedBy: null,
    ringLegSids: null,
    ringSet: null,
    startedAt: new Date('2026-09-30T10:00:00.000Z'),
    answeredAt: null,
    endedAt: null,
    duration: null,
    cryptoFormat: CRYPTO_FORMAT_CURRENT,
    ...overrides,
  }
}

/** A `call_records` row as the service returns it. */
function callRecordRow(overrides: Partial<typeof callRecords.$inferSelect> = {}): typeof callRecords.$inferSelect {
  return {
    callId: 'call-1',
    hubId: 'hub-1',
    startedAt: new Date('2026-09-30T10:00:00.000Z'),
    endedAt: new Date('2026-09-30T10:05:00.000Z'),
    duration: 300,
    answeredBy: 'a'.repeat(64),
    answeredAt: new Date('2026-09-30T10:00:05.000Z'),
    status: 'completed',
    hasTranscription: false,
    hasVoicemail: false,
    hasRecording: false,
    recordingSid: null,
    encryptedContent: '',
    adminEnvelopes: [],
    createdAt: new Date('2026-09-30T10:05:00.000Z'),
    cryptoFormat: CRYPTO_FORMAT_CURRENT,
    ...overrides,
  }
}

function createTestApp(opts: {
  permissions?: string[]
  hubId?: string
  pubkey?: string
  services?: Record<string, unknown>
  env?: AppEnv['Bindings']
} = {}) {
  const {
    permissions = ['*'],
    hubId = 'hub-1',
    pubkey = 'a'.repeat(64),
    services = {},
    env = {} as AppEnv['Bindings'],
  } = opts

  const app = new Hono<AppEnv>()
  // As apps/worker/app.ts: a ServiceError is its own status.
  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ error: err.message }, err.status as 400 | 422 | 503)
    throw err
  })

  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('permissions', permissions)
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    c.set('allRoles', [])
    c.set('requestId', 'test-req-1')
    c.set('user', {
      pubkey,
      name: 'Test User',
      phone: '+1555000000',
      roles: ['role-volunteer'],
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
    c.set('hubId', hubId)
    c.env = env
    await next()
  })

  app.route('/', calls)

  return { app, services }
}

function makeMockCallsService() {
  return {
    getActiveCalls: vi.fn().mockResolvedValue([]),
    getTodayCount: vi.fn().mockResolvedValue(5),
    listCallHistory: vi.fn().mockResolvedValue({ calls: [], total: 0, hasMore: false }),
    getActiveCallById: vi.fn().mockResolvedValue(null),
    getActiveCallByCallId: vi.fn().mockResolvedValue(null),
    getCallRecord: vi.fn().mockResolvedValue(null),
    answerCall: vi.fn().mockResolvedValue(activeCallRow({ status: 'in-progress', answeredBy: 'a'.repeat(64) })),
    getBusyPubkeys: vi.fn().mockResolvedValue(new Set<string>()),
    endCall: vi.fn().mockResolvedValue(callRecordRow()),
    reportSpam: vi.fn().mockResolvedValue({ ok: true }),
    debug: vi.fn().mockResolvedValue({ activeCount: 0, activeCalls: [] }),
  }
}

function makeMockContactsService() {
  return {
    lookupByIdentifierHash: vi.fn().mockResolvedValue(null),
    updateLastInteraction: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockCasesService() {
  return {
    listByContact: vi.fn().mockResolvedValue({ total: 0, records: [] }),
  }
}

function makeMockRecordsService() {
  return {
    addBan: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockAuditService() {
  return {
    log: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockSettingsDomain() {
  return {
    providerConfig: { getTelephonyProvider: vi.fn().mockResolvedValue(null) },
    callSettings: {
      getFallbackGroup: vi.fn().mockResolvedValue({ userPubkeys: [] }),
      getCallHistoryAccess: vi.fn().mockResolvedValue({ volunteerAccessDays: 7 }),
    },
    messagingConfig: { isHubChannelEnabled: vi.fn().mockResolvedValue(true) },
    roles: { getRoles: vi.fn().mockResolvedValue({ roles: DEFAULT_ROLES as unknown as Role[] }) },
  }
}

/** Every roster user is a volunteer member of the hub the tests answer in. */
const HUB_MEMBER = { roles: [] as string[], hubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }] }

/**
 * Volunteers a call would ring: scheduled, clocked in, active, not on break,
 * members of hub-1.
 */
function makeRingRoster(onShift: string[], users = onShift) {
  return {
    shifts: { getCurrentVolunteers: vi.fn().mockResolvedValue(onShift) },
    // Both reads of `active_shifts` the roster serves, from one source, so a
    // test overriding `activeShifts` cannot silently drop one of them: the
    // resolver needs `listClockedInPubkeys` (ringing requires a clock-in) and
    // the /routing diagnostic needs `listActiveByHub` for its `clockedIn`
    // count. These scenarios are about the availability filters, not consent,
    // so everyone scheduled has also clocked in.
    activeShifts: {
      listClockedInPubkeys: vi.fn().mockResolvedValue(new Set(onShift)),
      listActiveByHub: vi.fn().mockResolvedValue({
        activeShifts: onShift.map(pubkey => ({ pubkey, hubId: 'hub-1' })),
      }),
    },
    identity: ringIdentityStub(
      users.map(pubkey => ({ pubkey, active: true, onBreak: false, callPreference: 'phone', phone: '+1555', ...HUB_MEMBER })),
    ),
  }
}

/** An admin reader of hub-1: a sealed ban reason must name it (#2191). */
const ADMIN_RECIPIENT = 'ad'.repeat(32)
const sealedReason = (readers: string[]) => ({
  encryptedContent: 'f0'.repeat(40),
  envelopes: readers.map((pubkey) => ({ pubkey, enc: 'e1'.repeat(32), ct: 'c7'.repeat(48) })),
})

function makeServices(overrides: Record<string, unknown> = {}) {
  const roster = makeRingRoster(['a'.repeat(64)])
  return {
    calls: makeMockCallsService(),
    contacts: makeMockContactsService(),
    cases: makeMockCasesService(),
    records: makeMockRecordsService(),
    audit: makeMockAuditService(),
    ...makeMockSettingsDomain(),
    ...roster,
    identity: { ...roster.identity, listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([ADMIN_RECIPIENT]) },
    ...overrides,
  }
}

describe('Calls Routes', () => {
  describe('GET /active', () => {
    it('never sends the caller-number HMAC, even with calls:read-active-full', async () => {
      const callsSvc = makeMockCallsService()
      const row = activeCallRow()
      callsSvc.getActiveCalls.mockResolvedValue([row])

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-active-full'],
        services,
      })

      const res = await app.request('/active')
      expect(res.status).toBe(200)
      const raw = await res.text()
      expect(raw).not.toContain(row.callerNumberSealed!)
      const body = JSON.parse(raw)
      expect(body.calls).toHaveLength(1)
      expect(body.calls[0].id).toBe('call-1')
      expect(Object.keys(body.calls[0]).filter((k) => /last4/i.test(k))).toEqual([])
      expect(body.calls[0]).not.toHaveProperty('callerNumber')
      expect(body.calls[0]).not.toHaveProperty('callId')
      expect(callsSvc.getActiveCalls).toHaveBeenCalledWith('hub-1')
    })

    it('never sends the sealed caller number, or a redaction placeholder, without calls:read-active-full', async () => {
      const callsSvc = makeMockCallsService()
      const row = activeCallRow()
      callsSvc.getActiveCalls.mockResolvedValue([row])

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-active'],
        services,
      })

      const res = await app.request('/active')
      expect(res.status).toBe(200)
      const raw = await res.text()
      expect(raw).not.toContain(row.callerNumberSealed!)
      const body = JSON.parse(raw)
      expect(body.calls[0].id).toBe('call-1')
      expect(body.calls[0]).not.toHaveProperty('callerNumber')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: ['other:perm'] })
      const res = await app.request('/active')
      expect(res.status).toBe(403)
    })
  })

  describe('GET /today-count', () => {
    it('returns today\'s call count', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getTodayCount.mockResolvedValue(12)

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-active'],
        services,
      })

      const res = await app.request('/today-count')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.count).toBe(12)
      expect(callsSvc.getTodayCount).toHaveBeenCalledWith('hub-1')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/today-count')
      expect(res.status).toBe(403)
    })
  })

  describe('GET /presence', () => {
    /**
     * The route composes presence from the ringing resolver (services/presence.ts)
     * rather than reading a `calls.getPresence` the production factory never
     * wired. So this drives the roster and the active-call list, not a canned
     * presence object: mocking the answer is how the defect survived.
     */
    it('reports the on-shift roster, labelling whoever is on a live call', async () => {
      const onShift = ['a'.repeat(64), 'b'.repeat(64)]
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCalls.mockResolvedValue([
        { callId: 'call-1', status: 'in-progress', answeredBy: onShift[0] },
      ])
      callsSvc.getBusyPubkeys.mockResolvedValue(new Set([onShift[0]]))

      const services = makeServices({ calls: callsSvc, ...makeRingRoster(onShift) })
      const { app } = createTestApp({
        permissions: ['calls:read-presence'],
        services,
      })

      const res = await app.request('/presence')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.activeCalls).toBe(1)
      expect(body.availableVolunteers).toBe(1)
      expect(body.users).toEqual(expect.arrayContaining([
        { pubkey: onShift[0], status: 'on-call' },
        { pubkey: onShift[1], status: 'available' },
      ]))
      expect(callsSvc.getActiveCalls).toHaveBeenCalledWith('hub-1')
      expect(services.shifts.getCurrentVolunteers).toHaveBeenCalledWith('hub-1')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: ['calls:read-active'] })
      const res = await app.request('/presence')
      expect(res.status).toBe(403)
    })
  })

  describe('GET /routing', () => {
    /** The read-only oracle for "would a call arriving now ring anybody?". */
    it('answers the verdict, the counts, and who — for a caller who may see presence', async () => {
      const onShift = ['a'.repeat(64), 'b'.repeat(64)]
      const services = makeServices(makeRingRoster(onShift))
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-presence'],
        services,
      })

      const res = await app.request('/routing')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.wouldRing).toBe(true)
      expect(body.volunteerCount).toBe(2)
      expect(body.usingFallbackGroup).toBe(false)
      expect(body.scheduledNow).toBe(2)
      expect(body.clockedIn).toBe(2)
      expect(body.volunteers.map((v: { pubkey: string }) => v.pubkey).sort()).toEqual([...onShift].sort())
    })

    /**
     * A volunteer may ask whether a call would reach anyone; they may not learn
     * WHO. Personal information is admin-only in this product, and a pubkey
     * identifies a person.
     */
    it('withholds the volunteer list from a caller without calls:read-presence', async () => {
      const onShift = ['a'.repeat(64)]
      const services = makeServices(makeRingRoster(onShift))
      const { app } = createTestApp({ permissions: ['calls:read-active'], services })

      const res = await app.request('/routing')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.wouldRing).toBe(true)
      expect(body.volunteerCount).toBe(1)
      expect(body.volunteers).toBeUndefined()
      expect(JSON.stringify(body)).not.toContain(onShift[0])
    })

    it('reports a hub that would ring nobody, with the counts that diagnose why', async () => {
      const services = makeServices(makeRingRoster([]))
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-presence'],
        services,
      })

      const res = await app.request('/routing')
      const body = await res.json()
      expect(body).toMatchObject({
        wouldRing: false,
        volunteerCount: 0,
        scheduledNow: 0,
        clockedIn: 0,
      })
      expect(body.volunteers).toEqual([])
    })

    it('returns 403 without calls:read-active', async () => {
      const { app } = createTestApp({ permissions: ['calls:read-presence'] })
      const res = await app.request('/routing')
      expect(res.status).toBe(403)
    })
  })

  describe('GET /history', () => {
    it('returns paginated call history', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.listCallHistory.mockResolvedValue({
        calls: [callRecordRow({ callId: 'c1' })],
        total: 1,
        hasMore: false,
      })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-history'],
        services,
      })

      const res = await app.request('/history?page=1&limit=10')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.calls).toHaveLength(1)
      expect(body.calls[0].id).toBe('c1')
      expect(body.calls[0]).not.toHaveProperty('callId')
      expect(body).toMatchObject({ total: 1, page: 1, limit: 10 })
      expect(callsSvc.listCallHistory).toHaveBeenCalledWith('hub-1', {
        search: undefined,
        status: undefined,
        dateFrom: undefined,
        dateTo: undefined,
        page: 1,
        limit: 10,
      }, undefined)
      expect(body.access).toEqual({ scope: 'all' })
    })

    it('forwards the status filter the clients send (#1139)', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.listCallHistory.mockResolvedValue({ calls: [], total: 0, hasMore: false })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-history'],
        services,
      })

      const res = await app.request('/history?status=unanswered')
      expect(res.status).toBe(200)
      expect(callsSvc.listCallHistory).toHaveBeenCalledWith('hub-1', {
        search: undefined,
        status: 'unanswered',
        dateFrom: undefined,
        dateTo: undefined,
        page: 1,
        limit: 50,
      }, undefined)
    })

    it('rejects a status outside completed/unanswered — active-call states are not history (#1139)', async () => {
      const callsSvc = makeMockCallsService()
      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-history'],
        services,
      })

      for (const bogus of ['ringing', 'in-progress', 'spam', 'Completed', '']) {
        const res = await app.request(`/history?status=${bogus}`)
        expect(res.status).toBe(400)
      }
      expect(callsSvc.listCallHistory).not.toHaveBeenCalled()
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/history')
      expect(res.status).toBe(403)
    })

    // #1342: calls:read-own-history alone — the caller's own calls inside the hub's
    // access window, bounded IN the service query, and the window said out loud.
    describe('with calls:read-own-history only', () => {
      const SELF = 'f'.repeat(64)

      it('asks the service for the caller\'s own calls since the window opened, on the server clock', async () => {
        const callsSvc = makeMockCallsService()
        callsSvc.listCallHistory.mockResolvedValue({ calls: [callRecordRow({ callId: 'mine', answeredBy: SELF })], total: 1, hasMore: false })
        const settings = makeMockSettingsDomain()
        settings.callSettings.getCallHistoryAccess.mockResolvedValue({ volunteerAccessDays: 3 })
        const services = makeServices({ calls: callsSvc, ...settings })
        const { app } = createTestApp({ permissions: ['calls:read-own-history'], pubkey: SELF, services })

        const before = Date.now()
        const res = await app.request('/history?limit=10')
        const after = Date.now()
        expect(res.status).toBe(200)
        expect(settings.callSettings.getCallHistoryAccess).toHaveBeenCalledWith('hub-1')

        const [hubArg, , own] = callsSvc.listCallHistory.mock.calls[0] as [string, unknown, { answeredBy: string; answeredSince: Date }]
        expect(hubArg).toBe('hub-1')
        expect(own.answeredBy).toBe(SELF)
        const threeDays = 3 * 24 * 60 * 60 * 1000
        expect(own.answeredSince.getTime()).toBeGreaterThanOrEqual(before - threeDays)
        expect(own.answeredSince.getTime()).toBeLessThanOrEqual(after - threeDays)

        const body = await res.json()
        expect(body.access).toEqual({ scope: 'own', windowDays: 3, availableSince: own.answeredSince.toISOString() })
        expect(body.calls.map((c: { id: string }) => c.id)).toEqual(['mine'])
      })

      it('says the window even when nothing is inside it, so an empty page never reads as lost data', async () => {
        const services = makeServices()
        const { app } = createTestApp({ permissions: ['calls:read-own-history'], pubkey: SELF, services })
        const res = await app.request('/history')
        expect(res.status).toBe(200)
        const body = await res.json()
        expect(body.calls).toEqual([])
        expect(body.access).toMatchObject({ scope: 'own', windowDays: 7 })
      })

      it('calls:read-history wins over calls:read-own-history: no window, no answeredBy bound', async () => {
        const callsSvc = makeMockCallsService()
        const services = makeServices({ calls: callsSvc })
        const { app } = createTestApp({ permissions: ['calls:read-history', 'calls:read-own-history'], services })
        const res = await app.request('/history')
        expect(res.status).toBe(200)
        expect(callsSvc.listCallHistory.mock.calls[0][2]).toBeUndefined()
        expect((await res.json()).access).toEqual({ scope: 'all' })
      })
    })
  })

  describe('GET /:callId — a finished call is history (#1342)', () => {
    const SELF = 'f'.repeat(64)

    it('calls:read-active alone never reaches the history record', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getCallRecord.mockResolvedValue(callRecordRow())
      const { app } = createTestApp({ permissions: ['calls:read-active'], services: makeServices({ calls: callsSvc }) })
      const res = await app.request('/call-1')
      expect(res.status).toBe(404)
      expect(callsSvc.getCallRecord).not.toHaveBeenCalled()
    })

    it('calls:read-own-history looks the record up under the same own-and-window bound as the list', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getCallRecord.mockResolvedValue(callRecordRow({ answeredBy: SELF }))
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-own-history'],
        pubkey: SELF,
        services: makeServices({ calls: callsSvc }),
      })
      const res = await app.request('/call-1')
      expect(res.status).toBe(200)
      const [hubArg, callArg, own] = callsSvc.getCallRecord.mock.calls[0] as [string, string, { answeredBy: string; answeredSince: Date }]
      expect([hubArg, callArg, own.answeredBy]).toEqual(['hub-1', 'call-1', SELF])
      expect(own.answeredSince).toBeInstanceOf(Date)
    })

    it('a record outside the bound reads as missing', async () => {
      const callsSvc = makeMockCallsService() // getCallRecord → null: not theirs, or past the window
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-own-history'],
        pubkey: SELF,
        services: makeServices({ calls: callsSvc }),
      })
      const res = await app.request('/call-1')
      expect(res.status).toBe(404)
    })
  })

  describe('GET /identify/:identifierHash', () => {
    it('returns contact and cases when found', async () => {
      const contactsSvc = makeMockContactsService()
      contactsSvc.lookupByIdentifierHash.mockResolvedValue({
        id: 'contact-1',
        interactionCount: 3,
      })

      const casesSvc = makeMockCasesService()
      casesSvc.listByContact.mockResolvedValue({
        total: 2,
        records: [
          { id: 'case-1', caseNumber: 'C001' },
          { id: 'case-2', caseNumber: 'C002' },
        ],
      })

      const services = makeServices({ contacts: contactsSvc, cases: casesSvc })
      const { app } = createTestApp({
        permissions: ['calls:identify-caller'],
        services,
      })

      const res = await app.request('/identify/abc123')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.contact.id).toBe('contact-1')
      expect(body.activeCaseCount).toBe(2)
      // A case's status is sealed in its summary, so the screen-pop names none.
      expect(body.recentCases).toEqual([
        { id: 'case-1', caseNumber: 'C001' },
        { id: 'case-2', caseNumber: 'C002' },
      ])
      expect(contactsSvc.lookupByIdentifierHash).toHaveBeenCalledWith('hub-1', 'abc123')
    })

    it('returns empty result when contact not found', async () => {
      const contactsSvc = makeMockContactsService()
      contactsSvc.lookupByIdentifierHash.mockResolvedValue(null)

      const services = makeServices({ contacts: contactsSvc })
      const { app } = createTestApp({
        permissions: ['calls:identify-caller'],
        services,
      })

      const res = await app.request('/identify/unknown')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.contact).toBeNull()
      expect(body.activeCaseCount).toBe(0)
      expect(body.recentCases).toEqual([])
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/identify/abc123')
      expect(res.status).toBe(403)
    })
  })

  describe('POST /:callId/answer', () => {
    const ME = 'a'.repeat(64)
    const ringingCall = { callId: 'call-1', hubId: 'hub-1', status: 'ringing', answeredBy: null }

    function answerApp(callsSvc = makeMockCallsService(), extra: Record<string, unknown> = {}) {
      callsSvc.getActiveCallById.mockResolvedValue(ringingCall)
      const services = makeServices({ calls: callsSvc, ...extra })
      const { app } = createTestApp({ permissions: ['calls:answer'], services })
      return { app, services, callsSvc }
    }

    beforeEach(() => {
      vi.mocked(cancelLosingLegs).mockClear()
      vi.mocked(canAnswerInApp).mockClear().mockResolvedValue(true)
    })

    it('answers a call, audits it, and cancels the other ringing legs', async () => {
      const callsSvc = makeMockCallsService()
      const row = activeCallRow({ status: 'in-progress', answeredBy: ME })
      callsSvc.answerCall.mockResolvedValue(row)
      const { app, services } = answerApp(callsSvc)

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(200)
      // The response is the projected protocol shape, never the raw row: the
      // sealed caller number must not appear anywhere in the body.
      const raw = await res.text()
      expect(raw).not.toContain(row.callerNumberSealed!)
      const body = JSON.parse(raw)
      expect(body.call).toMatchObject({ id: 'call-1', status: 'in-progress' })
      expect(body.call).not.toHaveProperty('callerNumber')
      expect(callsSvc.answerCall).toHaveBeenCalledWith('hub-1', 'call-1', ME)
      expect((services.audit as ReturnType<typeof makeMockAuditService>).log).toHaveBeenCalled()
      // In-app answer: no winning phone leg, so every phone leg is a loser.
      expect(cancelLosingLegs).toHaveBeenCalledWith(expect.anything(), services, 'hub-1', 'call-1')
    })

    it('refuses with 422 and touches nothing when the volunteer has no in-app leg to be bridged to', async () => {
      // A database write that connects nobody: answering would hang up every ringing
      // phone, leave the caller on hold music and put a callAnswered entry in the log.
      vi.mocked(canAnswerInApp).mockResolvedValue(false)
      const callsSvc = makeMockCallsService()
      const { app, services } = answerApp(callsSvc)

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(422)
      expect(callsSvc.answerCall).not.toHaveBeenCalled()
      expect(cancelLosingLegs).not.toHaveBeenCalled()
      expect((services.audit as ReturnType<typeof makeMockAuditService>).log).not.toHaveBeenCalled()
    })

    it('returns 404 when the call does not exist', async () => {
      const callsSvc = makeMockCallsService()
      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({ permissions: ['calls:answer'], services })

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(404)
      expect(callsSvc.answerCall).not.toHaveBeenCalled()
    })

    it('returns 409 without answering when the call is already in progress', async () => {
      const callsSvc = makeMockCallsService()
      const { app } = answerApp(callsSvc)
      callsSvc.getActiveCallById.mockResolvedValue({ ...ringingCall, status: 'in-progress', answeredBy: 'b'.repeat(64) })

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(409)
      expect((await res.json()).error).toBe('Call already answered')
      expect(callsSvc.answerCall).not.toHaveBeenCalled()
      expect(cancelLosingLegs).not.toHaveBeenCalled()
    })

    it('returns 409 and does no side effects when another answer wins the race', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.answerCall.mockRejectedValue(new ServiceError(409, 'Call already answered'))
      const { app, services } = answerApp(callsSvc)

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(409)
      expect((await res.json()).error).toBe('Call already answered')
      expect((services.audit as ReturnType<typeof makeMockAuditService>).log).not.toHaveBeenCalled()
      expect(cancelLosingLegs).not.toHaveBeenCalled()
    })

    it('returns 403 when the volunteer was not rung for this call', async () => {
      const callsSvc = makeMockCallsService()
      // Someone else is on shift; the caller is not.
      const { app } = answerApp(callsSvc, makeRingRoster(['b'.repeat(64)]))

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(403)
      expect(callsSvc.answerCall).not.toHaveBeenCalled()
    })

    it('returns 403 when the volunteer is on shift but on break (not rung)', async () => {
      const callsSvc = makeMockCallsService()
      const roster = makeRingRoster([ME])
      roster.identity = ringIdentityStub([
        { pubkey: ME, active: true, onBreak: true, callPreference: 'phone', phone: '+1555', ...HUB_MEMBER },
      ])
      const { app } = answerApp(callsSvc, roster)

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(403)
      expect(callsSvc.answerCall).not.toHaveBeenCalled()
    })

    it('returns 403 when the volunteer is on shift but already on a live call (not rung)', async () => {
      const callsSvc = makeMockCallsService()
      // Answering an in-progress call in another hub — ringing skipped them, so
      // the answer route must refuse them too.
      callsSvc.getBusyPubkeys.mockResolvedValue(new Set([ME]))
      const { app } = answerApp(callsSvc, makeRingRoster([ME]))

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(403)
      expect(callsSvc.answerCall).not.toHaveBeenCalled()
    })

    it('returns 500 on generic answer failure', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.answerCall.mockRejectedValue(new Error('DB failure'))
      const { app } = answerApp(callsSvc)

      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toBe('Failed to answer call')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/call-1/answer', { method: 'POST' })
      expect(res.status).toBe(403)
    })
  })

  describe('POST /:callId/hangup', () => {
    it('hangs up a call when user is the one who answered', async () => {
      const callsSvc = makeMockCallsService()
      const pubkey = 'a'.repeat(64)
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: pubkey,
        status: 'in-progress',
      })
      callsSvc.endCall.mockResolvedValue(callRecordRow())

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:hangup'],
        pubkey,
        services,
      })

      const res = await app.request('/call-1/hangup', { method: 'POST' })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.call).toMatchObject({ id: 'call-1', status: 'completed', duration: 300 })
      expect(callsSvc.getActiveCallById).toHaveBeenCalledWith('hub-1', 'call-1')
      expect(callsSvc.endCall).toHaveBeenCalledWith('hub-1', 'call-1')
    })

    it('returns 404 when call not found', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue(null)

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:hangup'],
        services,
      })

      const res = await app.request('/call-1/hangup', { method: 'POST' })
      expect(res.status).toBe(404)
      const body = await res.json()
      expect(body.error).toBe('Call not found')
    })

    it('returns 403 when user did not answer the call', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: 'b'.repeat(64),
        status: 'in-progress',
      })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:hangup'],
        pubkey: 'a'.repeat(64),
        services,
      })

      const res = await app.request('/call-1/hangup', { method: 'POST' })
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.error).toBe('Not your call')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/call-1/hangup', { method: 'POST' })
      expect(res.status).toBe(403)
    })
  })

  describe('POST /:callId/spam', () => {
    it('reports spam when user answered the call', async () => {
      const callsSvc = makeMockCallsService()
      const pubkey = 'a'.repeat(64)
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: pubkey,
        status: 'in-progress',
      })
      callsSvc.reportSpam.mockResolvedValue({ ok: true })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:report-spam'],
        pubkey,
        services,
      })

      const res = await app.request('/call-1/spam', { method: 'POST' })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.ok).toBe(true)
      expect(callsSvc.reportSpam).toHaveBeenCalledWith('hub-1', 'call-1', pubkey)
    })

    it('returns 404 when call not found', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue(null)

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:report-spam'],
        services,
      })

      const res = await app.request('/call-1/spam', { method: 'POST' })
      expect(res.status).toBe(404)
    })

    it('returns 403 when user did not answer the call', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: 'b'.repeat(64),
        status: 'in-progress',
      })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:report-spam'],
        pubkey: 'a'.repeat(64),
        services,
      })

      const res = await app.request('/call-1/spam', { method: 'POST' })
      expect(res.status).toBe(403)
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/call-1/spam', { method: 'POST' })
      expect(res.status).toBe(403)
    })
  })

  describe('POST /:callId/ban', () => {
    it('bans caller and hangs up when user answered the call', async () => {
      const callsSvc = makeMockCallsService()
      const recordsSvc = makeMockRecordsService()
      const auditSvc = makeMockAuditService()
      const pubkey = 'a'.repeat(64)

      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: pubkey,
        callerNumberSealed: sealCallerNumber('+15551234567', 'call-1', TEST_KEK),
        hubId: 'hub-1',
      })
      callsSvc.endCall.mockResolvedValue(callRecordRow())

      const services = makeServices({
        calls: callsSvc,
        records: recordsSvc,
        audit: auditSvc,
      })
      const { app } = createTestApp({
        permissions: ['bans:report'],
        pubkey,
        services,
        env: { SERVER_KEK: TEST_KEK, BAN_HASH_KEY: TEST_BAN_HASH_KEY } as AppEnv['Bindings'],
      })

      const res = await app.request('/call-1/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ encryptedReason: sealedReason([ADMIN_RECIPIENT]) }),
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.banned).toBe(true)
      expect(body.hungUp).toBe(true)
      // The ban is stored as the hub-keyed hash of the number opened from the call's
      // sealed copy, with no digits of it beside the hash.
      expect(recordsSvc.addBan).toHaveBeenCalledWith({
        scope: hubScope('hub-1'),
        phoneHash: banHash('+15551234567', hubScope('hub-1'), TEST_BAN_HASH_KEY),
        reason: sealedReason([ADMIN_RECIPIENT]),
        bannedBy: pubkey,
      })
      expect(callsSvc.endCall).toHaveBeenCalledWith('hub-1', 'call-1')
    })

    it('never bans the caller of a call with no hub onto the platform list (#2463)', async () => {
      // A call to a number no hub owns (#2460) is stored in hub ''. Before #2463 its ban
      // fell through to the platform list, so `bans:report` banned deployment-wide.
      const callsSvc = makeMockCallsService()
      const recordsSvc = makeMockRecordsService()
      const pubkey = 'a'.repeat(64)

      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: pubkey,
        callerNumberSealed: sealCallerNumber('+15551234567', 'call-1', TEST_KEK),
        hubId: '',
      })
      callsSvc.endCall.mockResolvedValue(callRecordRow())

      const services = makeServices({ calls: callsSvc, records: recordsSvc })
      const { app } = createTestApp({
        permissions: ['bans:report'],
        pubkey,
        services,
        env: { SERVER_KEK: TEST_KEK, BAN_HASH_KEY: TEST_BAN_HASH_KEY } as AppEnv['Bindings'],
      })

      const res = await app.request('/call-1/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ encryptedReason: sealedReason([ADMIN_RECIPIENT]) }),
      })
      expect(res.status).toBe(200)
      expect((await res.json()).banned).toBe(false)
      expect(recordsSvc.addBan).not.toHaveBeenCalled()
    })

    it('stores no reason when the volunteer gave none: no plaintext default is written (#2191)', async () => {
      const callsSvc = makeMockCallsService()
      const recordsSvc = makeMockRecordsService()
      const pubkey = 'a'.repeat(64)

      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: pubkey,
        callerNumberSealed: sealCallerNumber('+15551234567', 'call-1', TEST_KEK),
        hubId: 'hub-1',
      })

      const services = makeServices({ calls: callsSvc, records: recordsSvc })
      const { app } = createTestApp({
        permissions: ['bans:report'],
        pubkey,
        services,
        env: { SERVER_KEK: TEST_KEK, BAN_HASH_KEY: TEST_BAN_HASH_KEY } as AppEnv['Bindings'],
      })

      const res = await app.request('/call-1/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(200)
      expect(recordsSvc.addBan).toHaveBeenCalledWith(expect.objectContaining({ reason: null }))
    })

    it('refuses a plaintext reason, and a sealed one no admin of the hub can open, before banning or hanging up', async () => {
      const pubkey = 'a'.repeat(64)
      for (const [body, status] of [
        [{ reason: 'Harassment' }, 400],
        [{ encryptedReason: sealedReason(['be'.repeat(32)]) }, 422],
      ] as const) {
        const callsSvc = makeMockCallsService()
        const recordsSvc = makeMockRecordsService()
        callsSvc.getActiveCallById.mockResolvedValue({
          callId: 'call-1',
          answeredBy: pubkey,
          callerNumberSealed: sealCallerNumber('+15551234567', 'call-1', TEST_KEK),
          hubId: 'hub-1',
        })
        const { app } = createTestApp({
          permissions: ['bans:report'],
          pubkey,
          services: makeServices({ calls: callsSvc, records: recordsSvc }),
          env: { SERVER_KEK: TEST_KEK, BAN_HASH_KEY: TEST_BAN_HASH_KEY } as AppEnv['Bindings'],
        })
        const res = await app.request('/call-1/ban', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(status)
        expect(recordsSvc.addBan).not.toHaveBeenCalled()
        expect(callsSvc.endCall).not.toHaveBeenCalled()
      }
    })

    it('returns 404 when call not found', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue(null)

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['bans:report'],
        services,
      })

      const res = await app.request('/call-1/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(404)
      const body = await res.json()
      expect(body.error).toBe('Call not found')
    })

    it('returns 403 when user did not answer the call', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        answeredBy: 'b'.repeat(64),
        callerNumber: '+15551234567',
        hubId: 'hub-1',
      })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['bans:report'],
        pubkey: 'a'.repeat(64),
        services,
      })

      const res = await app.request('/call-1/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.error).toBe('Not your call')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/call-1/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(403)
    })
  })

  describe('GET /:callId/recording', () => {
    it('returns 404 when no recording is available', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        recordingSid: null,
        hasRecording: false,
        answeredBy: 'a'.repeat(64),
      })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-recording'],
        pubkey: 'a'.repeat(64),
        services,
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(404)
      const body = await res.json()
      expect(body.error).toBe('No recording available for this call')
    })

    it('returns 403 when user is neither admin nor answering volunteer', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        recordingSid: 'REC123',
        hasRecording: true,
        answeredBy: 'b'.repeat(64),
      })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:read-active'],
        pubkey: 'a'.repeat(64),
        services,
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.error).toBe('Forbidden')
    })

    it('allows answering volunteer without admin permission', async () => {
      const callsSvc = makeMockCallsService()
      const pubkey = 'a'.repeat(64)
      callsSvc.getActiveCallById.mockResolvedValue({
        callId: 'call-1',
        recordingSid: 'REC123',
        hasRecording: true,
        answeredBy: pubkey,
      })

      const callRecordings = { read: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])) }
      const services = makeServices({ calls: callsSvc, callRecordings })
      const { app } = createTestApp({
        permissions: ['calls:read-active'],
        pubkey,
        services,
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(200)
      expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3])
      expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    })

    it('allows the answerer of an ended call, read under their own-history bound (#1342)', async () => {
      const callsSvc = makeMockCallsService()
      const pubkey = 'a'.repeat(64)
      callsSvc.getActiveCallById.mockResolvedValue(null)
      callsSvc.getCallRecord.mockResolvedValue({ callId: 'call-1', hasRecording: true, answeredBy: pubkey })
      const callRecordings = { read: vi.fn().mockResolvedValue(new Uint8Array([7])) }
      const callSettings = { getCallHistoryAccess: vi.fn().mockResolvedValue({ volunteerAccessDays: 7 }) }
      const services = makeServices({ calls: callsSvc, callRecordings, callSettings })
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-own-history'],
        pubkey,
        services,
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(200)
      expect(callsSvc.getCallRecord).toHaveBeenLastCalledWith('hub-1', 'call-1', { answeredBy: pubkey, answeredSince: expect.any(Date) })
    })

    it('refuses the answerer of an ended call who holds no history permission', async () => {
      const callsSvc = makeMockCallsService()
      const pubkey = 'a'.repeat(64)
      callsSvc.getActiveCallById.mockResolvedValue(null)
      callsSvc.getCallRecord.mockResolvedValue({ callId: 'call-1', hasRecording: true, answeredBy: pubkey })
      const { app } = createTestApp({
        permissions: ['calls:read-active'],
        pubkey,
        services: makeServices({ calls: callsSvc }),
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(403)
    })

    it('plays back from the server\'s own copy, read under the request\'s hub — never the provider (#2309)', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue(null)
      // Even a row naming another hub is read under the request's hub, where
      // its sealed copy cannot open.
      callsSvc.getCallRecord.mockResolvedValue({ callId: 'call-1', hubId: 'hub-other', hasRecording: true })
      const callRecordings = { read: vi.fn().mockResolvedValue(new Uint8Array([9])) }
      const services = makeServices({ calls: callsSvc, callRecordings })
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-recording'],
        services,
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(200)
      expect(callRecordings.read).toHaveBeenCalledWith('hub-1', 'call-1')
    })

    it('returns 404 when the call is marked recorded but the server holds no copy', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({ callId: 'call-1', hasRecording: true, answeredBy: null })
      const callRecordings = { read: vi.fn().mockResolvedValue(null) }
      const services = makeServices({ calls: callsSvc, callRecordings })
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-recording'],
        services,
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(404)
      expect((await res.json()).error).toBe('Recording not available')
    })
  
    it('serves no audio when the playback cannot be written to the audit log', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.getActiveCallById.mockResolvedValue({ callId: 'call-1', hasRecording: true, answeredBy: null })
      const callRecordings = { read: vi.fn().mockResolvedValue(new Uint8Array([4, 2])) }
      const audit = makeMockAuditService()
      audit.log.mockRejectedValue(new ServiceError(503, 'audit log unavailable'))
      const { app } = createTestApp({
        permissions: ['calls:read-active', 'calls:read-recording'],
        services: makeServices({ calls: callsSvc, callRecordings, audit }),
      })

      const res = await app.request('/call-1/recording')
      expect(res.status).toBe(503)
      expect(res.headers.get('Content-Type')).toContain('application/json')
    })
  })

  describe('GET /debug', () => {
    it('returns debug info', async () => {
      const callsSvc = makeMockCallsService()
      callsSvc.debug.mockResolvedValue({ activeCount: 3, activeCalls: [] })

      const services = makeServices({ calls: callsSvc })
      const { app } = createTestApp({
        permissions: ['calls:debug'],
        services,
      })

      const res = await app.request('/debug')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.activeCount).toBe(3)
      expect(callsSvc.debug).toHaveBeenCalledWith('hub-1')
    })

    it('returns 403 when permission is missing', async () => {
      const { app } = createTestApp({ permissions: [] })
      const res = await app.request('/debug')
      expect(res.status).toBe(403)
    })
  })
})
