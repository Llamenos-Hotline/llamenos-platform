/**
 * OpenAPI Response Conformance Tests
 *
 * For each route that declares a response schema via describeRoute({ responses: { 200: { schema: resolver(...) } } }),
 * these tests:
 *   1. Call the route via app.request() with mocked services
 *   2. Validate the response body against the declared Zod schema
 *   3. Assert the parse succeeds — a failure means the route returns data clients cannot decode
 *
 * When a test fails it means the route sends a response the mobile/desktop clients will
 * reject, because the same schemas are the source of truth for Swift Codable and Kotlin
 * @Serializable generated types.
 */

// Module-level mocks must be at top level (Vitest hoists vi.mock)
vi.mock('../../db', () => ({
  getDb: () => ({
    execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([]),
  }),
}))

// Mock auth lib: importOriginal to keep all exports, override auth-critical functions
vi.mock('../../lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/auth')>()
  const FIXED_PUBKEY = 'a'.repeat(64)
  return {
    ...actual,
    verifyAuthToken: vi.fn().mockResolvedValue(true),
    authenticateRequest: vi.fn().mockResolvedValue({
      ok: true,
      pubkey: FIXED_PUBKEY,
      user: {
        pubkey: FIXED_PUBKEY,
        name: 'Test User',
        phone: '+15551234567',
        roles: ['role-super-admin'],
        hubRoles: [],
        active: true,
        createdAt: new Date().toISOString(),
        encryptedSecretKey: '',
        transcriptionEnabled: false,
        spokenLanguages: ['en'],
        uiLanguage: 'en',
        profileCompleted: true,
        onBreak: false,
        callPreference: 'phone',
        specializations: [],
      },
    }),
  }
})

import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../../types'
import { assertConformsToSchema } from '../helpers/response-conformance'

// ---- Route imports ----
import healthRoutes from '../../routes/health'
import authRoutes from '../../routes/auth'
import configRoutes from '../../routes/config'
import callsRoutes from '../../routes/calls'
import hubRoutes from '../../routes/hubs'
import notesRoutes from '../../routes/notes'
import bansRoutes from '../../routes/bans'
import invitesRoutes from '../../routes/invites'
import usersRoutes from '../../routes/users'
import shiftsRoutes from '../../routes/shifts'

// ---- Schema imports ----
import { healthResponseSchema, livenessResponseSchema, readinessResponseSchema } from '@protocol/schemas/health'
import { loginResponseSchema, meResponseSchema } from '@protocol/schemas/auth'
import { configResponseSchema } from '@protocol/schemas/config'
import { activeCallsResponseSchema, todayCountResponseSchema, callPresenceResponseSchema } from '@protocol/schemas/calls'
import type { activeCalls, noteReplies } from '../../db/schema'
import type { RingCandidate } from '../../services/identity'
import { hubListResponseSchema, hubDetailResponseSchema, type Hub } from '@protocol/schemas/hubs'
import { noteListResponseSchema, noteStoredResponseSchema, noteReplyStoredResponseSchema, noteRepliesResponseSchema } from '@protocol/schemas/notes'
import { banListResponseSchema } from '@protocol/schemas/bans'
import { inviteValidationResponseSchema, inviteListResponseSchema } from '@protocol/schemas/invites'
import { userListResponseSchema, userAdminResponseSchema } from '@protocol/schemas/users'
import { myStatusResponseSchema } from '@protocol/schemas/shifts'
import { settingsDomainMock } from '../helpers/settings-domain-mock'
import { CRYPTO_FORMAT_CURRENT } from '@protocol/crypto-format'

// ---------------------------------------------------------------------------
// Default env bindings — passed to app.request() as the 3rd argument.
// Hono stores these in c.env, so routes can access c.env.HOTLINE_NAME etc.
// ---------------------------------------------------------------------------

const MOCK_PUBKEY = 'a'.repeat(64)
// Must be valid hex for hashIP (uses hexToBytes internally)
const MOCK_HMAC_SECRET = 'a'.repeat(64)

const DEFAULT_ENV: Record<string, string> = {
  ENVIRONMENT: 'development',
  HOTLINE_NAME: 'Test Hotline',
  TWILIO_PHONE_NUMBER: '+15550000000',
  HMAC_SECRET: MOCK_HMAC_SECRET,
  ADMIN_PUBKEY: MOCK_PUBKEY,
}

// ---------------------------------------------------------------------------
// Test app factory — injects mock services + auth context via middleware.
// Env bindings are passed via app.request(path, init, env) as 3rd argument.
// ---------------------------------------------------------------------------

/**
 * The hub every case is scoped to unless it overrides `hubId`. Named rather
 * than inlined because fixtures have to agree with it: a service mock that
 * grants a user authority in some OTHER hub makes them a non-member here, and
 * hub-scoped routes answer as if they did not exist.
 */
const DEFAULT_HUB_ID = 'hub-test-1'

function buildApp(
  mountPath: string,
  routes: Hono<AppEnv>,
  opts: {
    permissions?: string[]
    hubId?: string
    services?: Record<string, unknown>
    extraEnv?: Record<string, string>
  } = {},
): { app: Hono<AppEnv>; env: Record<string, string> } {
  const {
    permissions = ['*'],
    hubId = DEFAULT_HUB_ID,
    services = {},
    extraEnv = {},
  } = opts

  const mockAudit = { log: vi.fn().mockResolvedValue(undefined) }
  // Methods that SHARED middleware calls on every route, regardless of which
  // domain a case is exercising. A case supplies only the domain methods its
  // own route needs; these are merged underneath it (see the `services` set
  // below) so adding a cross-cutting middleware call does not silently turn
  // every unrelated case into a 500.
  //
  // - getRoles: the auth middleware resolves permissions from role IDs. A
  //   super-admin role with wildcard permission so routes pass permission checks.
  // - checkRateLimit: lib/helpers.ts `checkRateLimit(services.rateLimits, ...)`,
  //   called by routes/auth.ts before login and by routes/invites.ts before
  //   validate/redeem. `{ limited: false }` = never rate-limited under test.
  // - getWebAuthnSettings: middleware/auth.ts reads it on every authenticated
  //   request to decide passkey enforcement. Both flags false = not enforced.
  //
  // The last two were absent, and that is why POST /auth/login and
  // GET /invites returned 500 before their schema was ever checked — two
  // routes that grew a middleware call after this harness was written, caught
  // by nothing because this file has never run in CI (#1167).
  const mockSettingsBase = {
    roles: {
      getRoles: vi.fn().mockResolvedValue({
        roles: [{ id: 'role-super-admin', name: 'Super Admin', slug: 'super-admin', permissions: ['*'], hubPermissions: [] }],
      }),
    },
    rateLimits: { checkRateLimit: vi.fn().mockResolvedValue({ limited: false }) },
  }
  const mockIdentityBase = {
    getWebAuthnSettings: vi.fn().mockResolvedValue({ requireForAdmins: false, requireForUsers: false }),
  }

  const app = new Hono<AppEnv>()

  // Inject context variables normally set by auth + hub middleware.
  // This runs BEFORE the route handlers so auth-gated routes work without
  // a real authentication round-trip.
  app.use('*', async (c, next) => {
    c.set('pubkey', MOCK_PUBKEY)
    c.set('permissions', permissions)
    c.set('allRoles', [])
    c.set('requestId', 'test-req-id')
    c.set('hubId', hubId)
    c.set('user', {
      pubkey: MOCK_PUBKEY,
      name: 'Test User',
      phone: '+15551234567',
      roles: ['role-super-admin'],
      hubRoles: [],
      active: true,
      createdAt: new Date().toISOString(),
      encryptedSecretKey: '',
      transcriptionEnabled: false,
      spokenLanguages: ['en'],
      uiLanguage: 'en',
      profileCompleted: true,
      onBreak: false,
      callPreference: 'phone' as const,
      specializations: [],
    })
    // Merge per-service rather than per-services-object: a case that supplies
    // its own `roles`, `rateLimits` or `identity` mock must still get the shared
    // middleware methods above, not lose them. (The previous spread put
    // `...services` over the shared settings mock wholesale, so any case
    // with its own settings mock silently lost getRoles.)
    const provided = services as Record<string, Record<string, unknown> | undefined>
    c.set('services', {
      audit: mockAudit,
      ...services,
      roles: { ...mockSettingsBase.roles, ...(provided.roles ?? {}) },
      rateLimits: { ...mockSettingsBase.rateLimits, ...(provided.rateLimits ?? {}) },
      identity: { ...mockIdentityBase, ...(provided.identity ?? {}) },
    } as unknown as AppEnv['Variables']['services'])

    await next()
  })

  app.route(mountPath, routes)
  return { app, env: { ...DEFAULT_ENV, ...extraEnv } }
}

// ---------------------------------------------------------------------------
// Health Routes
// ---------------------------------------------------------------------------

describe('Health Routes — response conformance', () => {
  it('GET /live — conforms to livenessResponseSchema', async () => {
    const { app, env } = buildApp('/', healthRoutes)
    const result = await assertConformsToSchema(app, 'GET', '/live', livenessResponseSchema, { env })
    expect(result.parsed.status).toBe('ok')
  })

  it('GET /health — response body conforms to healthResponseSchema (may return 503 when deps unavailable)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }))
    const { app, env } = buildApp('/', healthRoutes, {
      extraEnv: {
        STORAGE_ENDPOINT: 'http://fake-storage:9000',
        // `relay` gates readiness and reports `failing` without it (a missing
        // dependency is a failing check, never an absent one). sipBridge and
        // signalNotifier are optional integrations and do not gate.
        SERVER_SECRET: 'a'.repeat(64),
      },
    })

    // When all deps are reachable (fetch mocked to ok), returns 200
    const result = await assertConformsToSchema(app, 'GET', '/', healthResponseSchema, {
      expectedStatus: 200,
      env,
    })
    expect(result.parsed.status).toBe('ok')
    // checks values must be objects with status field (not raw strings)
    const firstCheck = Object.values(result.parsed.checks)[0]
    expect(firstCheck).toHaveProperty('status')
    vi.unstubAllGlobals()
  })

  it('GET /ready — response body conforms to readinessResponseSchema (may return 503 when deps unavailable)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }))
    const { app, env } = buildApp('/', healthRoutes, {
      extraEnv: {
        STORAGE_ENDPOINT: 'http://fake-storage:9000',
        // `relay` gates readiness and reports `failing` without it (a missing
        // dependency is a failing check, never an absent one). sipBridge and
        // signalNotifier are optional integrations and do not gate.
        SERVER_SECRET: 'a'.repeat(64),
      },
    })

    const result = await assertConformsToSchema(app, 'GET', '/ready', readinessResponseSchema, {
      expectedStatus: 200,
      env,
    })
    expect(result.parsed.status).toBe('ok')
    vi.unstubAllGlobals()
  })
})

// ---------------------------------------------------------------------------
// Auth Routes
// ---------------------------------------------------------------------------

describe('Auth Routes — response conformance', () => {
  it('POST /login — conforms to loginResponseSchema', async () => {
    // Sign-in records the signed request as used before it reads the account,
    // refuses a revoked device's key (#3945) and an account that is not active.
    const mockIdentity = {
      checkAndMarkAuthNonce: vi.fn().mockResolvedValue(true),
      isDeviceKeyRevoked: vi.fn().mockResolvedValue(false),
      getUserInternal: vi.fn().mockResolvedValue({
        pubkey: MOCK_PUBKEY,
        roles: ['role-super-admin'],
        active: true,
      }),
    }

    const { app, env } = buildApp('/auth', authRoutes, {
      services: { identity: mockIdentity },
    })

    const result = await assertConformsToSchema(app, 'POST', '/auth/login', loginResponseSchema, {
      body: { pubkey: MOCK_PUBKEY, timestamp: Date.now(), token: 'test-token' },
      env,
    })
    expect(result.parsed.ok).toBe(true)
    expect(Array.isArray(result.parsed.roles)).toBe(true)
  })

  it('GET /me — conforms to meResponseSchema', async () => {
    const mockIdentity = {
      getWebAuthnCredentials: vi.fn().mockResolvedValue({ credentials: [] }),
      getWebAuthnSettings: vi.fn().mockResolvedValue({ requireForAdmins: false, requireForUsers: false }),
    }

    const { app, env } = buildApp('/auth', authRoutes, {
      services: {
        identity: mockIdentity,
        hubs: { getHubs: vi.fn().mockResolvedValue({ hubs: [{ id: DEFAULT_HUB_ID, status: 'active' }] }) },
      },
      // GET /me hands out the relay-event keys (#2999), derived from SERVER_SECRET.
      extraEnv: { SERVER_SECRET: 'a'.repeat(64) },
    })

    const result = await assertConformsToSchema(app, 'GET', '/auth/me', meResponseSchema, { env })
    expect(Array.isArray(result.parsed.serverEventKeys)).toBe(true)
    expect(result.parsed.pubkey).toBe(MOCK_PUBKEY)
    expect(Array.isArray(result.parsed.roles)).toBe(true)
    expect(Array.isArray(result.parsed.permissions)).toBe(true)
    expect(typeof result.parsed.webauthnRequired).toBe('boolean')
    expect(typeof result.parsed.webauthnRegistered).toBe('boolean')
  })
})

// ---------------------------------------------------------------------------
// Config Routes
// ---------------------------------------------------------------------------

describe('Config Routes — response conformance', () => {
  it('GET /config — conforms to configResponseSchema', async () => {
    const mockSettings = {
      getEnabledChannels: vi.fn().mockResolvedValue({ voice: true, sms: false, whatsapp: false, signal: false, rcs: false, telegram: false, reports: false }),
      getTelephonyProvider: vi.fn().mockResolvedValue(null),
      getDeployment: vi.fn().mockResolvedValue({ setupCompleted: true }),
    }
    const mockIdentity = {
      hasAdmin: vi.fn().mockResolvedValue({ hasAdmin: true }),
    }

    const { app, env } = buildApp('/config', configRoutes, {
      services: { ...settingsDomainMock(mockSettings), identity: mockIdentity },
    })

    const result = await assertConformsToSchema(app, 'GET', '/config', configResponseSchema, { env })
    expect(result.parsed.hotlineName).toBe('Test Hotline')
    expect(typeof result.parsed.setupCompleted).toBe('boolean')
    expect(typeof result.parsed.apiVersion).toBe('number')
    // The unauthenticated payload carries no hub roster (#1710).
    expect(result.parsed).not.toHaveProperty('hubs')
  })
})

// ---------------------------------------------------------------------------
// Calls Routes
// ---------------------------------------------------------------------------

describe('Calls Routes — response conformance', () => {
  // An active_calls row, as the service returns it — the route projects it onto the schema (#1129).
  const mockActiveCalls: (typeof activeCalls.$inferSelect)[] = [
    {
      callId: 'call-1',
      pushRef: 'push-ref-1',
      hubId: 'hub-1',
      callerNumberSealed: 'f'.repeat(64),
      answeredBy: null,
      status: 'ringing',
      hasTranscription: false,
      hasVoicemail: false,
      hasRecording: false,
      recordingSid: null,
      reportedBy: null,
      ringLegSids: null,
      ringSet: null,
      startedAt: new Date(),
      answeredAt: null,
      endedAt: null,
      duration: null,
      cryptoFormat: CRYPTO_FORMAT_CURRENT,
    },
  ]

  it('GET /calls/active — conforms to activeCallsResponseSchema', async () => {
    const mockCalls = {
      getActiveCalls: vi.fn().mockResolvedValue(mockActiveCalls),
    }

    const { app, env } = buildApp('/calls', callsRoutes, {
      services: { calls: mockCalls },
    })

    const result = await assertConformsToSchema(app, 'GET', '/calls/active', activeCallsResponseSchema, { env })
    expect(result.parsed.calls[0].id).toBe('call-1')
    expect(result.parsed.calls[0].callerNumber).toBeUndefined()
  })

  it('GET /calls/today-count — conforms to todayCountResponseSchema', async () => {
    const mockCalls = {
      getTodayCount: vi.fn().mockResolvedValue(7),
    }

    const { app, env } = buildApp('/calls', callsRoutes, {
      services: { calls: mockCalls },
    })

    const result = await assertConformsToSchema(app, 'GET', '/calls/today-count', todayCountResponseSchema, { env })
    expect(typeof result.parsed.count).toBe('number')
    expect(result.parsed.count).toBe(7)
  })

  it('GET /calls/presence — conforms to callPresenceResponseSchema', async () => {
    // Presence is composed in services/presence.ts from the ringing resolver,
    // not read off CallsService, so the route needs the services that resolver
    // reads. Mocking `calls.getPresence` here would have conformed to the
    // schema while production answered `users: []` — the defect this shape
    // change removes.
    const { app, env } = buildApp('/calls', callsRoutes, {
      services: {
        calls: {
          getActiveCalls: vi.fn().mockResolvedValue([]),
          getBusyPubkeys: vi.fn().mockResolvedValue(new Set<string>()),
        },
        shifts: { getCurrentVolunteers: vi.fn().mockResolvedValue([MOCK_PUBKEY]) },
        activeShifts: {
          listActiveByHub: vi.fn().mockResolvedValue({ activeShifts: [{ pubkey: MOCK_PUBKEY, hubId: '' }] }),
          listClockedInPubkeys: vi.fn().mockResolvedValue(new Set([MOCK_PUBKEY])),
        },
        callSettings: {
          getFallbackGroup: vi.fn().mockResolvedValue({ userPubkeys: [] }),
        },
        messagingConfig: {
          isHubChannelEnabled: vi.fn().mockResolvedValue(true),
        },
        roles: {
          getRoles: vi.fn().mockResolvedValue({
            roles: [{ id: 'role-volunteer', name: 'Volunteer', permissions: ['calls:answer'] }],
          }),
        },
        identity: {
          // The ring resolver reads the roster's own rows through
          // `getRingCandidates`, which opens no seal (#2181) — a stub of
          // `getUsers` here is never called, and the route 500s on the
          // missing method.
          getRingCandidates: vi.fn().mockResolvedValue({
            // `hubRoles` carries the hub assignment, and it is load-bearing:
            // the ring resolver drops anyone whose authority in the hub is
            // empty, and a non-super-admin GLOBAL role grants nothing inside a
            // hub (#1037, @shared/permissions#resolveHubRoleIds). A user with
            // `roles: ['role-volunteer']` and no assignment in DEFAULT_HUB_ID is
            // correctly unringable, so presence would answer `users: []` and
            // conform to the schema while proving nothing. This fixture is a
            // real member of the hub the request is scoped to.
            users: [{
              pubkey: MOCK_PUBKEY,
              active: true,
              onBreak: false,
              roles: [],
              hubRoles: [{ hubId: DEFAULT_HUB_ID, roleIds: ['role-volunteer'] }],
              callPreference: 'phone',
              hasPhone: false,
            } satisfies RingCandidate],
          }),
        },
      },
    })

    const result = await assertConformsToSchema(app, 'GET', '/calls/presence', callPresenceResponseSchema, { env })
    expect(Array.isArray(result.parsed.users)).toBe(true)
    expect(result.parsed.users[0].status).toMatch(/^(available|on-call|online)$/)
  })
})

// ---------------------------------------------------------------------------
// Hub Routes
// ---------------------------------------------------------------------------

describe('Hub Routes — response conformance', () => {
  // Typed as the wire `Hub` so a field added to the contract fails to compile here
  // rather than surfacing as a response-shape failure in an unrelated test.
  const mockHub: Hub = {
    id: 'hub-1',
    name: 'Test Hub',
    slug: 'test-hub',
    timezone: 'UTC',
    status: 'active',
    createdBy: MOCK_PUBKEY,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  it('GET /hubs — conforms to hubListResponseSchema', async () => {
    const mockSettings = {
      getHubs: vi.fn().mockResolvedValue({ hubs: [mockHub] }),
    }

    const { app, env } = buildApp('/hubs', hubRoutes, {
      services: { ...settingsDomainMock(mockSettings) },
      permissions: ['*'],
    })

    const result = await assertConformsToSchema(app, 'GET', '/hubs', hubListResponseSchema, { env })
    expect(Array.isArray(result.parsed.hubs)).toBe(true)
    expect(result.parsed.hubs[0].id).toBe('hub-1')
  })

  it('GET /hubs/:hubId — conforms to hubDetailResponseSchema', async () => {
    const mockSettings = {
      // Service returns { hub: ... } wrapper
      getHub: vi.fn().mockResolvedValue({ hub: mockHub }),
    }

    const { app, env } = buildApp('/hubs', hubRoutes, {
      services: { ...settingsDomainMock(mockSettings) },
      permissions: ['*'],  // super-admin bypasses hub membership check
    })

    const result = await assertConformsToSchema(app, 'GET', '/hubs/hub-1', hubDetailResponseSchema, { env })
    expect(result.parsed.hub.id).toBe('hub-1')
    expect(result.parsed.hub.slug).toBe('test-hub')
  })
})

// ---------------------------------------------------------------------------
// Notes Routes
// ---------------------------------------------------------------------------

describe('Notes Routes — response conformance', () => {
  const mockNote = {
    id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    encryptedContent: 'encrypted-data-base64',
    authorPubkey: MOCK_PUBKEY,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  it('GET /notes — conforms to noteListResponseSchema', async () => {
    const mockRecords = {
      listNotes: vi.fn().mockResolvedValue({ notes: [mockNote], total: 1 }),
    }

    const { app, env } = buildApp('/notes', notesRoutes, {
      services: { records: mockRecords },
    })

    const result = await assertConformsToSchema(app, 'GET', '/notes', noteListResponseSchema, { env })
    expect(Array.isArray(result.parsed.notes)).toBe(true)
    expect(typeof result.parsed.total).toBe('number')
    expect(typeof result.parsed.page).toBe('number')
    expect(typeof result.parsed.limit).toBe('number')
  })

  // POST /notes answers `{ note }` — the shape src/client/lib/api/notes.ts and
  // Android's NoteStoredResponse decode — and the route declares exactly that
  // protocol schema, so this asserts against the declaration rather than an
  // inline copy of it.
  it('POST /notes — conforms to noteStoredResponseSchema', async () => {
    const mockRecords = {
      createNote: vi.fn().mockResolvedValue(mockNote),
    }
    const mockCasesService = {
      createInteraction: vi.fn().mockResolvedValue(undefined),
    }

    // The note is filed under a call of THIS hub (#2112) and carries an envelope
    // an admin can open (#2113); the route refuses it otherwise, so the fixtures
    // supply both rather than the case quietly testing a 404/422 instead.
    const adminKey = 'a'.repeat(64)
    const mockCalls = {
      getActiveCallById: vi.fn().mockResolvedValue({ callId: 'call-1', hubId: DEFAULT_HUB_ID }),
      getCallRecord: vi.fn().mockResolvedValue(null),
    }
    const { app, env } = buildApp('/notes', notesRoutes, {
      services: {
        records: mockRecords,
        cases: mockCasesService,
        calls: mockCalls,
        identity: { listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([adminKey]) },
      },
    })

    const result = await assertConformsToSchema(app, 'POST', '/notes', noteStoredResponseSchema, {
      body: {
        callId: 'call-1',
        encryptedContent: 'encrypted-data',
        adminEnvelopes: [{ pubkey: adminKey, enc: 'b'.repeat(64), ct: 'c'.repeat(96) }],
      },
      expectedStatus: 201,
      env,
    })
    expect(result.parsed.note.encryptedContent).toBe('encrypted-data-base64')
    expect(result.parsed.note.authorPubkey).toBe(MOCK_PUBKEY)
  })

  // POST /notes/:id/replies answers `{ reply }` and DECLARED the bare
  // `noteResponseSchema` — so the OpenAPI document and the Swift/Kotlin types
  // generated from it described a body the server has never sent (#1641). Not
  // only the wrapper was wrong: a reply is a `note_replies` row, with no
  // `updatedAt` and `readerEnvelopes` instead of `adminEnvelopes`, so even
  // `{ reply: noteResponseSchema }` fails against the real body. The fixture is
  // therefore the ROW the service returns, not something shaped like the
  // schema (#1362), so a route that leaked or dropped a column would show here.
  // A `note_replies` row exactly as the service returns it (#1362: the fixture
  // is the ROW, so a route that leaked or dropped a column shows here).
  const buildReplyRow = (adminKey: string): typeof noteReplies.$inferSelect => ({
    id: 'b2c3d4e5-f6a7-4890-8bcd-ef1234567890',
    noteId: mockNote.id,
    authorPubkey: MOCK_PUBKEY,
    encryptedContent: 'encrypted-reply-base64',
    readerEnvelopes: [{ pubkey: adminKey, enc: 'b'.repeat(64), ct: 'c'.repeat(96) }],
    createdAt: new Date(),
    cryptoFormat: CRYPTO_FORMAT_CURRENT,
  })

  // GET /notes/:id/replies answers `{ replies: NoteReplyRow[] }` but DECLARED
  // `{ replies: noteResponseSchema[] }` — the note shape, which needs
  // `updatedAt` a reply row has never had. Android decoded it against that
  // declaration, threw MissingFieldException on every real body, and the
  // catch in `loadReplies` hid it (#2300).
  it('GET /notes/:id/replies — conforms to noteRepliesResponseSchema', async () => {
    const adminKey = 'a'.repeat(64)
    const replyRow = buildReplyRow(adminKey)
    const mockRecords = {
      getNote: vi.fn().mockResolvedValue({ ...mockNote, hubId: DEFAULT_HUB_ID }),
      listReplies: vi.fn().mockResolvedValue([replyRow]),
    }
    const { app, env } = buildApp('/notes', notesRoutes, {
      services: { records: mockRecords },
    })

    const result = await assertConformsToSchema(app, 'GET', `/notes/${mockNote.id}/replies`, noteRepliesResponseSchema, { env })
    expect(result.parsed.replies).toHaveLength(1)
    expect(result.parsed.replies[0].id).toBe(replyRow.id)
    expect(result.parsed.replies[0].noteId).toBe(mockNote.id)
    expect(result.parsed.replies[0].readerEnvelopes).toHaveLength(1)
    expect(mockRecords.listReplies).toHaveBeenCalledWith(mockNote.id)
  })

  it('POST /notes/:id/replies — conforms to noteReplyStoredResponseSchema', async () => {
    const adminKey = 'a'.repeat(64)
    const replyRow = buildReplyRow(adminKey)
    const mockRecords = {
      getNote: vi.fn().mockResolvedValue({ ...mockNote, hubId: DEFAULT_HUB_ID }),
      createReply: vi.fn().mockResolvedValue(replyRow),
    }
    const { app, env } = buildApp('/notes', notesRoutes, {
      services: {
        records: mockRecords,
        identity: { listAdminEnvelopeRecipients: vi.fn().mockResolvedValue([adminKey]) },
      },
    })

    const result = await assertConformsToSchema(app, 'POST', `/notes/${mockNote.id}/replies`, noteReplyStoredResponseSchema, {
      body: {
        encryptedContent: 'encrypted-reply',
        readerEnvelopes: [{ pubkey: adminKey, enc: 'b'.repeat(64), ct: 'c'.repeat(96) }],
      },
      expectedStatus: 201,
      env,
    })
    expect(result.parsed.reply.id).toBe(replyRow.id)
    expect(result.parsed.reply.noteId).toBe(mockNote.id)
    expect(result.parsed.reply.readerEnvelopes).toHaveLength(1)
    expect(mockRecords.createReply).toHaveBeenCalledWith(mockNote.id, expect.objectContaining({ authorPubkey: MOCK_PUBKEY }))
  })
})

// ---------------------------------------------------------------------------
// Bans Routes
// ---------------------------------------------------------------------------

/** A hub ban's reason as the server returns it: sealed, never text (#2191). */
const SEALED_REASON = {
  encryptedContent: 'f0'.repeat(40),
  envelopes: [{ pubkey: 'ad'.repeat(32), enc: 'e1'.repeat(32), ct: 'c7'.repeat(48) }],
}

describe('Bans Routes — response conformance', () => {
  it('GET /bans — conforms to banListResponseSchema', async () => {
    const mockBans = [
      {
        phoneHash: 'a'.repeat(64),
        encryptedReason: SEALED_REASON,
        bannedBy: MOCK_PUBKEY,
        bannedAt: new Date().toISOString(),
      },
    ]
    const mockRecords = {
      listBans: vi.fn().mockResolvedValue({ bans: mockBans }),
      // The service returns Dates; the wire shape is what the schema checks (#2829).
      listBanReentries: vi.fn().mockResolvedValue([
        { id: 'r1', encryptedReason: SEALED_REASON, bannedBy: MOCK_PUBKEY, bannedAt: new Date(), cause: 'digest-scheme', retiredAt: new Date() },
      ]),
    }

    const { app, env } = buildApp('/bans', bansRoutes, {
      services: { records: mockRecords },
      permissions: ['bans:read'],
    })

    const result = await assertConformsToSchema(app, 'GET', '/bans', banListResponseSchema, { env })
    expect(Array.isArray(result.parsed.bans)).toBe(true)
    expect(result.parsed.bans[0]).not.toHaveProperty('phone')
    expect(result.parsed.reentries).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Invites Routes
// ---------------------------------------------------------------------------

describe('Invites Routes — response conformance', () => {
  it('GET /invites/validate/:code — conforms to inviteValidationResponseSchema', async () => {
    const mockIdentity = {
      validateInvite: vi.fn().mockResolvedValue({
        valid: true,
        name: 'John Doe',
        roleIds: ['role-volunteer'],
      }),
    }
    const mockSettings = {
      // checkRateLimit is called as settings.checkRateLimit({ key, maxPerMinute })
      // must return { limited: boolean }
      checkRateLimit: vi.fn().mockResolvedValue({ limited: false }),
    }

    const { app, env } = buildApp('/invites', invitesRoutes, {
      services: { identity: mockIdentity, ...settingsDomainMock(mockSettings) },
    })

    const result = await assertConformsToSchema(
      app,
      'GET',
      '/invites/validate/550e8400-e29b-41d4-a716-446655440000',
      inviteValidationResponseSchema,
      { env },
    )
    expect(result.parsed.valid).toBe(true)
  })

  it('GET /invites (list) — conforms to inviteListResponseSchema', async () => {
    const mockInvite = {
      code: '550e8400-e29b-41d4-a716-446655440000',
      name: 'John Doe',
      phone: '+15551234567',
      roleIds: ['role-volunteer'],
      createdBy: MOCK_PUBKEY,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    }
    const mockIdentity = {
      // Entity router uses 'getInvites' as the list method
      getInvites: vi.fn().mockResolvedValue({ invites: [mockInvite] }),
    }

    const { app, env } = buildApp('/invites', invitesRoutes, {
      services: { identity: mockIdentity },
      permissions: ['invites:read'],
    })

    const result = await assertConformsToSchema(app, 'GET', '/invites', inviteListResponseSchema, { env })
    expect(Array.isArray(result.parsed.invites)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Users Routes
// ---------------------------------------------------------------------------

describe('Users Routes — response conformance', () => {
  // What IdentityService returns for a `users:read` caller: the admin shape, phone included
  // (phone numbers are admin-only, and every /users route is gated on `users:read`).
  const mockUser = {
    pubkey: MOCK_PUBKEY,
    name: 'Test User',
    phone: '+15551234567',
    roles: ['role-volunteer'],
    active: true,
    createdAt: new Date().toISOString(),
    transcriptionEnabled: false,
    spokenLanguages: ['en'],
    uiLanguage: 'en',
    profileCompleted: true,
    onBreak: false,
    callPreference: 'phone' as const,
  }

  it('GET /users — conforms to userListResponseSchema', async () => {
    const mockIdentity = {
      getUsers: vi.fn().mockResolvedValue({ users: [mockUser] }),
    }

    const { app, env } = buildApp('/users', usersRoutes, {
      services: { identity: mockIdentity },
      permissions: ['users:read'],
    })

    const result = await assertConformsToSchema(app, 'GET', '/users', userListResponseSchema, { env })
    expect(Array.isArray(result.parsed.users)).toBe(true)
    expect(result.parsed.users[0].pubkey).toBe(MOCK_PUBKEY)
  })

  it('GET /users/:pubkey — conforms to userAdminResponseSchema', async () => {
    const mockIdentity = {
      getUser: vi.fn().mockResolvedValue(mockUser),
    }

    const { app, env } = buildApp('/users', usersRoutes, {
      services: { identity: mockIdentity },
      permissions: ['users:read'],
    })

    const result = await assertConformsToSchema(app, 'GET', `/users/${MOCK_PUBKEY}`, userAdminResponseSchema, { env })
    expect(result.parsed.pubkey).toBe(MOCK_PUBKEY)
    expect(typeof result.parsed.active).toBe('boolean')
  })
})

// ---------------------------------------------------------------------------
// Shifts Routes
// ---------------------------------------------------------------------------

describe('Shifts Routes — response conformance', () => {
  it('GET /shifts/my-status — conforms to myStatusResponseSchema', async () => {
    const mockShifts = {
      getMyStatus: vi.fn().mockResolvedValue({
        onShift: false,
        currentShift: null,
        nextShift: null,  // Required field — nullable but must be present
      }),
    }

    const { app, env } = buildApp('/shifts', shiftsRoutes, {
      services: { shifts: mockShifts, activeShifts: { getActive: vi.fn().mockResolvedValue(null) } },
    })

    const result = await assertConformsToSchema(app, 'GET', '/shifts/my-status', myStatusResponseSchema, { env })
    expect(typeof result.parsed.onShift).toBe('boolean')
    expect(result.parsed.clockedIn).toBe(false)
    expect(result.parsed.nextShift).toBeNull()
  })
})
