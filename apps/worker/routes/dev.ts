import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../types'
import type { Hub, MessagingChannelType } from '@shared/types'
import { ALWAYS_ON_SHIFT } from '@shared/shifts'
import { DEFAULT_HUB_TIMEZONE } from '@protocol/schemas/common'
import { callBanLookup, sealCallerNumber } from '../lib/crypto'
import { publishEvent } from '../lib/ws-events'
import { KIND_CALL_RING, KIND_CALL_UPDATE, KIND_CALL_VOICEMAIL, KIND_MESSAGE_NEW, KIND_PRESENCE_UPDATE } from '@shared/event-kinds'
import { getTestPushLog, clearTestPushLog } from '../lib/push-dispatch'
import { getApnsBundleId, getApnsVoipTopic } from '../lib/apns-topic'
import { seedSampleDataset } from '../services/sample-seeder'
import { ServiceError } from '../services/service-error'
import { audit } from '../services/audit'
import { simulateIncomingMessage } from '../services/message-simulation'
import { resolveRingableVolunteers } from '../services/ringing'
import { SAMPLE_HUB } from '../lib/sample-dataset'
import { sampleIdentities } from '../lib/sample-identities'
import { getDb } from '../db'
import { sql as rawSql, eq } from 'drizzle-orm'
import { caseSeal } from '@llamenos/crypto/ffi'
import { signalMessageQueue } from '../db/schema'
import { SignalIdentityService } from '../messaging/signal/identity'
import { SignalMessageQueue } from '../messaging/signal/queue'
import { SignalAdapter } from '../messaging/signal/adapter'
import type { SignalWebhookPayload } from '../messaging/signal/types'
import {
  setActiveTarget,
  getFailoverState,
  resetFailoverState,
  runHealthCheck,
  getActiveSignalConfig,
  type FailoverConfig,
} from '../messaging/signal/failover'
import type { SignalConfig } from '@shared/types'
import type { BridgeHealthStatus } from '../messaging/signal/health'
import { SeedOutcome, type SeedResultBody } from '../lib/test-seed-result'
import { devSurfacesEnabled, devSurfaceSecretPresented, type DevSurfacesEnv } from '../lib/dev-surfaces'
import { CryptoError, ed25519PubkeyFromSeed, hubChainCallJson, v2ServerCallJson } from '@llamenos/crypto/ffi'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { ADMINS_GROUP, HUB_VALUE_TYPE, MEMBERS_GROUP, THREAD_CHANNELS, respondersGroup, storedSealedTierSchema, type HubValueType } from '@protocol/schemas/sealed'

/**
 * Decode a pubkey (hex only — npub1 bech32 encoding is no longer supported).
 * Returns the hex pubkey string.
 */
function decodePubkey(input: string): string {
  if (input.startsWith('npub1')) {
    throw new Error('npub1 encoding is no longer supported — use raw hex pubkey')
  }
  return input
}

const dev = new Hono<AppEnv>()

/**
 * Per-request half of the dev-surface guard: does this CALLER present the
 * shared secret? (`lib/dev-surfaces.ts` decides whether this SERVER may serve
 * `/api/test-*` at all.) Both halves answer 404 — never 401/403 — so a probe
 * cannot tell a gated route from an absent one.
 */
function checkResetSecret(c: { env: DevSurfacesEnv; req: { header(name: string): string | undefined } }): boolean {
  return devSurfaceSecretPresented(c.env, c.req.header('X-Test-Secret'))
}

/**
 * The guard every `/api/test-*` handler runs: this server may serve the dev
 * surface, AND this caller presented the shared secret. Returns the 404 to
 * send, or `null` to proceed.
 *
 * One helper rather than an inlined `ENVIRONMENT !== 'development'` per route:
 * there were 18 copies of that condition, and the one in `/test-reset-records`
 * had already drifted (a `staging` arm that `devGuard` made unreachable, plus a
 * 403 that disclosed the route's existence). A single predicate cannot drift.
 */
function devRouteDenied(c: {
  env: DevSurfacesEnv
  req: { header(name: string): string | undefined }
  json(obj: unknown, status: 404): Response
}): Response | null {
  if (!devSurfacesEnabled(c.env)) return c.json({ error: 'Not Found' }, 404)
  if (!checkResetSecret(c)) return c.json({ error: 'Not Found' }, 404)
  return null
}

// Intentionally undefended (no ENVIRONMENT/checkResetSecret check) — every other
// /test-* route carries its own inner guard, which means the outer devGuard
// (app.ts `api.use('/test-*', devGuard)`) could silently stop matching and
// nothing would notice (issue #1277). This route exists solely so a test can
// assert devGuard alone 404s it when devSurfacesEnabled(env) is false.
dev.get('/test-devguard-canary', (c) => c.json({ ok: true }))

// The crate's stateless hub-chain operations, for the Playwright Tauri IPC
// mock (#2963): the desktop test build runs in a plain browser where the crate
// cannot load, and a JS re-implementation of the verifier would be a second
// verifier the suite could pass against while the real one differs (#2104).
// The mock forwards `hub_chain_call` here, so desktop E2E exercises the same
// `hub_chain::call` the packaged app reaches through Tauri. Compute only: it
// reads and writes nothing.
dev.post('/test-crypto/hub-chain', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const request = await c.req.text()
  try {
    return c.json(JSON.parse(hubChainCallJson(request)))
  } catch (e) {
    if (e instanceof CryptoError) return c.json({ error: e.message, code: e.reason ?? 'invalid_input' }, 400)
    throw e
  }
})

// The crate's format-2 operations for the same mock (#2961): the desktop
// keyring's `v2_call` runs the real `group_keys::call` here (`mockClientCall`,
// with the mock device's own seeds and the keyring snapshot it carries). Only
// that op is forwarded; compute only, it reads and writes nothing.
dev.post('/test-crypto/v2', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const request = await c.req.text()
  const op = (JSON.parse(request) as { op?: unknown }).op
  if (op !== 'mockClientCall') return c.json({ error: 'only mockClientCall is forwarded', code: 'invalid_input' }, 400)
  try {
    return c.json(JSON.parse(v2ServerCallJson(request)))
  } catch (e) {
    if (e instanceof CryptoError) return c.json({ error: e.message, code: e.reason ?? 'invalid_input' }, 400)
    throw e
  }
})

dev.post('/test-reset', async (c) => {
  // Full reset. Available wherever the dev surface is (development, or a
  // staging target that opted in — see lib/dev-surfaces.ts). Deliberately not
  // held back from staging while /test-reset-no-admin below is allowed there:
  // that one is strictly MORE destructive (it also removes the admin), so a
  // split would be incoherent rather than cautious.
  const denied = devRouteDenied(c)
  if (denied) return denied
  const services = c.get('services')
  // `devRouteDenied` above has already proved both halves; the services re-check
  // the same predicate (lib/dev-surfaces.ts `destructiveResetRefusal`) with these.
  const env: DevSurfacesEnv = c.env
  const secret = c.req.header('X-Test-Secret')
  const adminPubkey = c.env.ADMIN_PUBKEY
  await services.audit.reset()
  await services.identity.reset(env, secret)
  // Reset settings (including roles table and hubs) BEFORE re-seeding admin.
  // The old order was: identity.reset → identity.ensureInit → settings.reset.
  // That created a window where the admin existed but the roles table was empty,
  // causing resolvePermissions('role-super-admin', []) → [] → 403 on hub routes.
  // By resetting settings first, the roles table is re-seeded before the admin
  // user is created and before concurrent requests can authenticate.
  await services.settingsBootstrap.reset(env, secret)
  await services.settingsBootstrap.ensureInit()
  // Re-seed admin immediately — minimizes the window where hasAdmin()=false
  // (concurrent browser requests between reset() and the later ensureInit() would
  // see needsBootstrap=true, causing flaky AdminBootstrap to appear in E2E tests)
  if (adminPubkey) {
    await services.identity.ensureInit(adminPubkey)
  }
  await services.records.reset()
  await services.shifts.reset('')
  await services.calls.reset('', services.callRecordings)
  await services.conversations.reset()
  await services.blasts.reset()
  await services.contacts.reset(env, secret)
  await services.cases.reset(env, secret)
  await services.providerSetup.reset()
  // Final safety net: verify the admin user has role-super-admin after all
  // resets complete. A race condition between reset() and ensureInit() or
  // concurrent requests during the reset window can leave the admin with
  // role-volunteer. This explicit check-and-fix runs last, after all other
  // services are fully reset and re-initialized.
  if (adminPubkey) {
    const adminUser = await services.identity.getUserInternal(adminPubkey)
    if (adminUser && !adminUser.roles.includes('role-super-admin')) {
      await services.identity.updateUser(adminPubkey, { roles: ['role-super-admin'] }, true)
    }
  }
  return c.json({ ok: true })
})

// Reset to a truly fresh state — no admin, no ADMIN_PUBKEY effect
// Used for testing in-browser admin bootstrap
dev.post('/test-reset-no-admin', async (c) => {
  // Full reset without an admin — the first call the end-to-end suite's
  // api-bootstrap step makes, including against a deployed staging target.
  const denied = devRouteDenied(c)
  if (denied) return denied
  const services = c.get('services')
  // `devRouteDenied` above has already proved both halves; the services re-check
  // the same predicate (lib/dev-surfaces.ts `destructiveResetRefusal`) with these.
  const env: DevSurfacesEnv = c.env
  const secret = c.req.header('X-Test-Secret')
  // Reset all services
  await services.audit.reset()
  await services.identity.reset(env, secret)
  await services.settingsBootstrap.reset(env, secret)
  await services.records.reset()
  await services.shifts.reset('')
  await services.calls.reset('', services.callRecordings)
  await services.conversations.reset()
  await services.blasts.reset()
  await services.contacts.reset(env, secret)
  await services.cases.reset(env, secret)
  // Tell IdentityService to skip admin re-creation from ADMIN_PUBKEY on next ensureInit().
  await services.identity.testSkipAdminSeed()
  // Delete the admin volunteer that the reset's ensureInit() already created
  if (c.env.ADMIN_PUBKEY) {
    await services.identity.deleteUser(c.env.ADMIN_PUBKEY).catch(() => {})
    // Removing a user leaves the marker every creation path refuses (#4185); this is the reset's
    // own admin, which the next reset puts back, not a person who was erased.
    await services.erasure.forgetFixtureMarkers([c.env.ADMIN_PUBKEY])
  }
  return c.json({ ok: true })
})

// Light reset: only clears records, calls, conversations, and shifts
// Preserves identity (admin account) and settings (setup state)
// Used by live telephony E2E tests against staging
dev.post('/test-reset-records', async (c) => {
  // History: this route once carried its own `staging` arm, which `devGuard`
  // made unreachable — the guard ran first and demanded
  // ENVIRONMENT=development, so the arm was dead code advertising a mode that
  // did not exist, and it was removed (#1423). The fix was never "special-case
  // one handler": it is the root predicate in lib/dev-surfaces.ts, which now
  // admits a staging target that opted in on all three factors. This handler
  // asks that one predicate like every other, and no longer answers 403 on a
  // bad secret — 403 disclosed that the route exists.
  const denied = devRouteDenied(c)
  if (denied) return denied
  const services = c.get('services')
  // `devRouteDenied` above has already proved both halves; the services re-check
  // the same predicate (lib/dev-surfaces.ts `destructiveResetRefusal`) with these.
  const env: DevSurfacesEnv = c.env
  const secret = c.req.header('X-Test-Secret')
  await services.records.reset()
  await services.shifts.reset('')
  await services.calls.reset('', services.callRecordings)
  await services.conversations.reset()
  await services.contacts.reset(env, secret)
  await services.cases.reset(env, secret)
  return c.json({ ok: true })
})

// ─── A2P Brand Approve (BDD test helper) ──────────────────────────────────────
// Directly transitions an A2P brand to "approved" state — no real provider poll.
// Used by BDD fixtures that need an approved brand to test campaign submission.

dev.post('/test-a2p-approve-brand', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { registrationId?: string }
  if (!body.registrationId) {
    return c.json({ error: 'registrationId is required' }, 400)
  }
  const services = c.get('services')
  await services.a2pRegistration.testApproveBrand(body.registrationId)
  return c.json({ ok: true })
})

// ─── WebAuthn Credential Seeding (BDD test helper, #676) ───────────────────
// Inserts a WebAuthn credential row directly, bypassing the real attestation
// ceremony (which needs a real hardware authenticator/private key). Used by
// BDD scenarios that need an admin WITH a registered passkey — e.g. the
// requireForAdmins=true success branch of PATCH /settings/webauthn — without
// simulating WebAuthn crypto end to end.

dev.post('/test-add-webauthn-credential', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { pubkey?: string }
  if (!body.pubkey) {
    return c.json({ error: 'pubkey is required' }, 400)
  }
  let pubkey: string
  try {
    pubkey = decodePubkey(body.pubkey)
  } catch (e) {
    return c.json({ error: `Invalid pubkey: ${e instanceof Error ? e.message : String(e)}` }, 400)
  }
  const services = c.get('services')
  const credentialId = crypto.randomUUID()
  await services.identity.addWebAuthnCredential(pubkey, {
    id: credentialId,
    publicKey: 'test-fake-public-key',
    counter: 0,
    transports: ['internal'],
    backedUp: false,
    label: 'Test Passkey (BDD)',
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  }, pubkey)
  return c.json({ ok: true, credentialId })
})

// ─── Session Seeding (BDD test helper — #1191) ──────────────────────────────
// Mints a real server session (the same services.identity.createSession() the
// WebAuthn login route calls) for an arbitrary pubkey, bypassing the WebAuthn
// authenticator ceremony. There is no way to simulate a real platform
// authenticator's signature from a black-box BDD test, so scenarios that need
// to distinguish "authenticated with a session token" from "authenticated with
// a fresh Ed25519 signature" (e.g. requireFreshAuth / ELEVATED_AUTH_REQUIRED)
// have no other route to a genuine, server-validated session token.
dev.post('/test-create-session', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  // `devicePubkey` names the device the session belongs to (#3945); by default
  // the user's own key, the device that signs as them.
  const body = await c.req.json().catch(() => ({})) as { pubkey?: string; devicePubkey?: string }
  if (!body.pubkey) {
    return c.json({ error: 'pubkey is required' }, 400)
  }
  const services = c.get('services')
  const session = await services.identity.createSession(body.pubkey, body.devicePubkey ?? body.pubkey)
  return c.json({ token: session.token, pubkey: session.pubkey })
})

// ─── Recovery Session Seeding (BDD test helper — EP09) ──────────────────────
// Directly creates a recovery_sessions row in an arbitrary status, bypassing
// the Signal verification ceremony (Phase 1). There is no way to intercept
// the out-of-band verification code from a black-box BDD test, and no
// signal-notifier sidecar runs in the test environment — this lets tests
// start from `verified` and exercise real contribution/completion routes.

dev.post('/test-recovery-seed-session', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as {
    hubId?: string
    userPubkey?: string
    newDevicePubkey?: string
    status?: 'pending' | 'verified' | 'active' | 'completed' | 'expired' | 'cancelled'
    expiresInMs?: number
    /** The code to answer at POST /recovery-group/initiate/verify; hashed here, never stored. */
    verificationCode?: string
  }
  if (!body.hubId || !body.userPubkey || !body.newDevicePubkey) {
    return c.json({ error: 'hubId, userPubkey, and newDevicePubkey are required' }, 400)
  }
  const services = c.get('services')
  const result = await services.recoveryGroup.seedSessionForTesting({
    hubId: body.hubId,
    userPubkey: body.userPubkey,
    newDevicePubkey: body.newDevicePubkey,
    status: body.status ?? 'verified',
    // Default: already-elapsed delay, so tests don't need to wait out a real timer.
    expiresInMs: body.expiresInMs ?? -1000,
    ...(body.verificationCode ? { verification: { code: body.verificationCode, hmacSecret: c.env.HMAC_SECRET } } : {}),
  })
  return c.json(result)
})

// ─── Rate Limit Reset (BDD test helper) ─────────────────────────────────────
// Clears rate limit counters — prevents cross-scenario bleed in BDD tests.
// Accepts optional ?prefix= query param to clear only matching keys (safer for parallel tests).

dev.delete('/test-rate-limits', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const prefix = c.req.query('prefix')
  const services = c.get('services')
  await services.rateLimits.clearRateLimits(prefix || undefined)
  await services.rateLimits.clearApiRateLimits(prefix || undefined)
  return c.json({ ok: true })
})

// ─── Trigger Unhandled Error (BDD test helper — Epic I error disclosure) ─────
// Intentionally throws an unhandled error so tests can verify that the global
// error handler returns a generic 500 without leaking stack traces.

dev.get('/test-trigger-error', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  // Intentionally throw to exercise the global error handler
  throw new Error('Intentional test error for error disclosure verification')
})

// ─── Identity Promotion (E2E test helpers) ──────────────────────────────────
// Promotes a test identity to admin role so mobile E2E tests can access all features.

dev.post('/test-promote-admin', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { pubkey?: string }
  if (!body.pubkey) {
    return c.json({ error: 'pubkey is required' }, 400)
  }
  let pubkey: string
  try {
    pubkey = decodePubkey(body.pubkey)
  } catch (e) {
    return c.json({ error: `Invalid pubkey: ${e instanceof Error ? e.message : String(e)}` }, 400)
  }
  const services = c.get('services')
  // Use ensureInit which does INSERT ... ON CONFLICT DO UPDATE SET roles = ['role-super-admin'].
  // This is atomic and race-safe — unlike the old updateUser/createUser pattern which could
  // fail if the user was created by a concurrent request between the two calls.
  await services.identity.ensureInit(pubkey)
  return c.json({ ok: true, pubkey })
})

// ─── Shift Creation (E2E test helpers) ──────────────────────────────────────
// Creates a shift covering the current time with a specific volunteer on it.
// Active call simulation requires on-shift volunteers for call routing.

dev.post('/test-create-shift', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { pubkey?: string; hubId?: string }
  if (!body.pubkey) {
    return c.json({ error: 'pubkey is required' }, 400)
  }
  // A shift belongs to a hub; a hubless one would roster someone for calls
  // that belong to no hub, which cannot exist (#2460).
  if (!body.hubId) {
    return c.json({ error: 'hubId is required' }, 400)
  }
  const services = c.get('services')
  const hubId = body.hubId
  try {
    // Always on: a window that closes at 23:59 fails once a day (#2693).
    await services.shifts.create(hubId, {
      encryptedName: btoa('BDD Test Shift'),
      ...ALWAYS_ON_SHIFT,
      userPubkeys: [body.pubkey],
    })
    return c.json({ ok: true })
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Failed to create shift'
    return c.json({ error: msg }, 400)
  }
})

// ─── Declarative Test Seeding (cross-platform E2E helper) ─────────────────
// Single endpoint that creates all test data from a declarative spec.
// Replaces per-platform reimplementations (TestApiClient.kt, etc.)

const seedEntityTypeSchema = z.object({
  template: z.enum(['arrest_case', 'protest_event']),
  records: z.number().int().min(0).max(50).optional().default(0),
  assignTo: z.array(z.string()).optional().default([]),
})

const seedReportTypeSchema = z.object({
  template: z.enum(['general_report']),
  triageReports: z.number().int().min(0).max(50).optional().default(0),
})

const seedShiftSchema = z.object({
  pubkey: z.string().min(64).max(64),
})

const seedMemberSchema = z.object({
  pubkey: z.string().min(64).max(64),
  roleIds: z.array(z.string()).optional().default(['role-volunteer']),
})

const seedContactSchema = z.object({
  displayName: z.string().min(1),
  contactType: z.string().optional().default('person'),
})

const seedSpecSchema = z.object({
  hubId: z.string().uuid(),
  adminSeed: z.string().length(64).regex(/^[0-9a-f]+$/),
  // Hub-scoped switches only. There is deliberately no option that edits a
  // deployment-wide role: roles without a hubId are shared by every hub on the
  // server, so a seed that rewrote one (the old `grantVolunteerCms`, which
  // replaced `role-volunteer`'s permissions with a stale hand-written list)
  // outlived its scenario and silently stripped every later volunteer of
  // `calls:hangup`, `calls:read-own-history` and `shifts:set-availability`
  // (#3082, #3083). `.strict()` so a caller still sending that flag is refused,
  // not quietly ignored.
  permissions: z.object({
    enableCaseManagement: z.boolean().optional().default(false),
  }).strict().optional().default({ enableCaseManagement: false }),
  entityTypes: z.array(seedEntityTypeSchema).optional().default([]),
  reportTypes: z.array(seedReportTypeSchema).optional().default([]),
  shifts: z.array(seedShiftSchema).optional().default([]),
  members: z.array(seedMemberSchema).optional().default([]),
  contacts: z.array(seedContactSchema).optional().default([]),
})

function entityTypeTemplate(name: 'arrest_case' | 'protest_event') {
  if (name === 'arrest_case') {
    return {
      id: crypto.randomUUID(),
      name: 'arrest_case',
      label: 'Arrest Case',
      labelPlural: 'Arrest Cases',
      description: 'BDD test entity type',
      category: 'case' as const,
      color: '#ef4444',
      statuses: [
        { value: 'reported', label: 'Reported', color: '#f59e0b', order: 1 },
        { value: 'confirmed', label: 'Confirmed', color: '#3b82f6', order: 2 },
        { value: 'in_custody', label: 'In Custody', color: '#ef4444', order: 3 },
        { value: 'released', label: 'Released', color: '#22c55e', order: 4 },
        { value: 'case_closed', label: 'Case Closed', color: '#6b7280', order: 5, isClosed: true },
      ],
      defaultStatus: 'reported',
      closedStatuses: ['case_closed'],
      fields: [
        { id: crypto.randomUUID(), name: 'arrest_datetime', label: 'Arrest Date/Time', type: 'date', required: true, order: 1, accessLevel: 'all', indexable: false, indexType: 'none', visibleToUsers: true, editableByUsers: true, hubEditable: true },
        { id: crypto.randomUUID(), name: 'location', label: 'Location', type: 'text', required: false, order: 2, accessLevel: 'all', indexable: false, indexType: 'none', visibleToUsers: true, editableByUsers: true, hubEditable: true },
        { id: crypto.randomUUID(), name: 'charges', label: 'Charges', type: 'textarea', required: false, order: 3, accessLevel: 'all', indexable: false, indexType: 'none', visibleToUsers: true, editableByUsers: true, hubEditable: true },
      ],
      numberPrefix: 'JS',
      numberingEnabled: true,
    }
  }
  return {
    id: crypto.randomUUID(),
    name: 'protest_event',
    label: 'Protest Event',
    labelPlural: 'Protest Events',
    description: 'BDD test event entity type',
    category: 'event' as const,
    color: '#3b82f6',
    statuses: [
      { value: 'planned', label: 'Planned', color: '#f59e0b', order: 1 },
      { value: 'active', label: 'Active', color: '#22c55e', order: 2 },
      { value: 'completed', label: 'Completed', color: '#6b7280', order: 3, isClosed: true },
    ],
    defaultStatus: 'planned',
    closedStatuses: ['completed'],
    fields: [
      { id: crypto.randomUUID(), name: 'event_date', label: 'Event Date', type: 'date', required: true, order: 1, accessLevel: 'all', indexable: false, indexType: 'none', visibleToUsers: true, editableByUsers: true, hubEditable: true },
      { id: crypto.randomUUID(), name: 'location', label: 'Location', type: 'text', required: false, order: 2, accessLevel: 'all', indexable: false, indexType: 'none', visibleToUsers: true, editableByUsers: true, hubEditable: true },
    ],
    numberPrefix: 'EVT',
    numberingEnabled: true,
  }
}

dev.post('/test-seed', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied

  const rawBody = await c.req.json().catch(() => ({}))
  const parsed = seedSpecSchema.safeParse(rawBody)
  if (!parsed.success) {
    return c.json({ error: 'Invalid seed spec', details: parsed.error.issues }, 400)
  }
  const spec = parsed.data
  const { hubId, adminSeed } = spec
  const services = c.get('services')
  // Every requested step is recorded; `ok` is false when any of them did not
  // happen (#3088). See lib/test-seed-result.ts.
  const outcome = new SeedOutcome()

  // Ensure default roles/settings exist (CI fresh database)
  await services.settingsBootstrap.ensureInit({ ENVIRONMENT: c.env.ENVIRONMENT })

  // ── Permissions ──────────────────────────────────────────────────────────
  if (spec.permissions.enableCaseManagement) {
    await outcome.run('setCaseManagementEnabled', () =>
      services.hubSettings.setCaseManagementEnabled({ enabled: true }, hubId))
  }

  // ── Members ──────────────────────────────────────────────────────────────
  const memberIds: Array<{ pubkey: string }> = []
  for (const m of spec.members) {
    const assigned = await outcome.run(`member ${m.pubkey.slice(0, 8)}...`, async () => {
      await services.devFixtures.setMemberBundles(hubId, adminSeed, m.pubkey, m.roleIds)
      return true
    })
    if (assigned) memberIds.push({ pubkey: m.pubkey })
  }

  // ── Entity Types + Records ───────────────────────────────────────────────
  const entityTypeIds: Array<{ id: string; name: string; category: string }> = []
  const recordIds: Array<{ id: string; entityTypeId: string; caseNumber?: string }> = []

  for (const etSpec of spec.entityTypes) {
    const tmpl = entityTypeTemplate(etSpec.template)
    const etStep = `entityType ${tmpl.name}`

    const entityTypeId = await outcome.run(etStep, async () => {
      try {
        return (await services.entitySchema.createEntityType({ ...tmpl, hubId })).id
      } catch (e) {
        // Already seeded for this hub (409): reuse it, and say so.
        if (!(e instanceof Error && e.message.includes('already exists'))) throw e
        const { entityTypes } = await services.entitySchema.getEntityTypes(hubId)
        const existing = entityTypes.find(et => et.name === tmpl.name)
        if (!existing) throw new Error('already exists but not found on lookup')
        outcome.warn(`${etStep}: already existed, reused ${existing.id}`)
        return existing.id
      }
    })
    if (entityTypeId === undefined) continue

    entityTypeIds.push({ id: entityTypeId, name: tmpl.name, category: tmpl.category })

    // Create records for this entity type.
    //
    // The summary is sealed to the devices the server can actually address: the
    // registered X25519 keys of the users in `assignTo`. A client opens it, and a
    // client that changes the status can only do so by opening the summary and
    // re-sealing it — the server holds no status (#2779) — so a summary nobody can
    // open makes every status-changing scenario fail. A record with no resolvable
    // reader (the pre-launch seed, before any device has registered) keeps a dummy
    // envelope so the app's list still finds a record addressed to it; its summary
    // is not a ciphertext and no client can open it. The lookup is part of each
    // record's step: a lookup that fails is a record that did not happen (#3088),
    // never one created with a summary its assignees cannot open.
    const dummyEnvelope = { pubkey: adminSeed, ct: 'a'.repeat(64), enc: adminSeed }
    for (let i = 0; i < etSpec.records; i++) {
      const isEvent = tmpl.category === 'event'
      const record = await outcome.run(`record ${tmpl.name}[${i}]`, async () => {
        const readerPubkeys = await services.identity.buildReaderPubkeys(undefined, etSpec.assignTo)
        const title = `Test ${isEvent ? 'Event' : 'Case'} ${i + 1}`
        const sealed = readerPubkeys.length > 0
          ? caseSeal('summary', JSON.stringify({ title, description: `Seeded ${isEvent ? 'event' : 'case'}`, status: tmpl.defaultStatus }), readerPubkeys)
          : undefined
        return services.cases.create({
          entityTypeId,
          assignedTo: etSpec.assignTo,
          blindIndexes: {},
          encryptedSummary: sealed?.encryptedContent ?? btoa(JSON.stringify({ title, summary: `Seeded ${isEvent ? 'event' : 'case'}` })),
          summaryEnvelopes: sealed?.readerEnvelopes ?? [dummyEnvelope],
          createdBy: adminSeed,
          hubId,
        })
      })
      if (record) recordIds.push({ id: record.id, entityTypeId, caseNumber: record.caseNumber ?? undefined })
    }
  }

  // ── Report Types + Triage Reports ────────────────────────────────────────
  const reportTypeIds: Array<{ id: string; name: string }> = []
  const triageReportIds: Array<{ id: string }> = []

  for (const rtSpec of spec.reportTypes) {
    const reportTypeName = rtSpec.template === 'general_report' ? 'General Report' : rtSpec.template
    const reportType = await outcome.run(`reportType ${rtSpec.template}`, () =>
      services.reportTypes.createCmsReportType({
        hubId,
        name: reportTypeName,
        label: reportTypeName,
        description: 'BDD test report type',
        allowCaseConversion: true,
        fields: [],
        statuses: [],
        defaultStatus: '',
        closedStatuses: [],
      }))
    if (!reportType) continue
    reportTypeIds.push({ id: reportType.id, name: reportType.name })

    // Create triage reports as conversations with report metadata
    for (let i = 0; i < rtSpec.triageReports; i++) {
      const report = await outcome.run(`triageReport[${i}]`, () =>
        services.conversations.create({
          hubId,
          channelType: 'web',
          status: 'waiting',
          metadata: {
            type: 'report',
            reportTitle: `Test Triage Report ${i + 1}`,
            reportCategory: 'general',
            reportTypeId: reportType.id,
            conversionStatus: 'pending',
          },
        }))
      if (report) triageReportIds.push({ id: report.id })
    }
  }

  // ── Shifts ───────────────────────────────────────────────────────────────
  const shiftIds: Array<{ id: string }> = []

  for (const shiftSpec of spec.shifts) {
    const shift = await outcome.run(`shift ${shiftSpec.pubkey.slice(0, 8)}...`, () =>
      services.shifts.create(hubId, {
        encryptedName: btoa('Seeded Shift'),
        ...ALWAYS_ON_SHIFT,
        userPubkeys: [shiftSpec.pubkey],
      }))
    if (shift) shiftIds.push({ id: shift.id })
  }

  // ── Contacts ─────────────────────────────────────────────────────────────
  const contactIds: Array<{ id: string }> = []
  const dummyEnvelope = { pubkey: adminSeed, ct: 'a'.repeat(64), enc: adminSeed }

  for (const contactSpec of spec.contacts) {
    const contact = await outcome.run(`contact ${contactSpec.displayName}`, () =>
      services.contacts.create({
        hubId,
        identifierHashes: [],
        encryptedSummary: btoa(JSON.stringify({ displayName: contactSpec.displayName })),
        summaryEnvelopes: [dummyEnvelope],
      }))
    if (contact) contactIds.push({ id: contact.id })
  }

  const body: SeedResultBody = {
    ok: outcome.ok,
    hubId,
    entityTypes: entityTypeIds,
    records: recordIds,
    reportTypes: reportTypeIds,
    triageReports: triageReportIds,
    shifts: shiftIds,
    members: memberIds,
    contacts: contactIds,
    steps: outcome.steps,
    failures: outcome.failures,
    warnings: outcome.warnings,
  }
  return c.json(body)
})


// ─── Sample dataset (test helper) ─────────────────────────────────────────────
// Seeds the fixed fictional dataset (lib/sample-dataset.ts) into one hub without
// the destructive global wipe, so a scenario can exercise it against a shared
// server. Creates the sample accounts if they are missing; DELETE removes the
// sample hub and accounts again.
//
// Until #1604 these three carried a SECOND, narrower guard pinned to
// ENVIRONMENT=development, because the same per-process seeds were also handed
// to an unauthenticated login picker. That picker went with demo mode, so these
// ask `devRouteDenied` like every other /test-* route — which is what makes the
// sample dataset reachable on a deployed staging target at all (#1625).

dev.post('/test-seed-sample', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const services = c.get('services')
  await services.identity.ensureSampleAccounts(sampleIdentities(c.env))
  const summary = await seedSampleDataset(services, c.env)
  return c.json({ ok: true, summary })
})

// The sample accounts' signing keys are generated per server process and never
// committed, so a test signs in as one by asking the process that holds them.
dev.get('/test-sample-identities', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const identities = sampleIdentities(c.env).map(({ name, pubkey, seedHex }) => ({ name, pubkey, seedHex }))
  return c.json({ identities })
})

dev.delete('/test-seed-sample', async (c) => {
  const denied = devRouteDenied(c)
  if (denied) return denied
  const services = c.get('services')
  const cast = sampleIdentities(c.env).map(account => account.pubkey)
  await services.hubs.purgeHub(SAMPLE_HUB.id, services.hubBlobs, { keepUsers: cast })
  for (const pubkey of cast) {
    await services.identity.deleteUser(pubkey).catch(() => {})
  }
  // Removing a user leaves the marker every creation path refuses (#4185). The cast's keys live
  // for this process only and are meant to be seeded again; forgetting their markers is
  // teardown of the fixtures, not a way back for an erased person.
  await services.erasure.forgetFixtureMarkers(cast)
  return c.json({ ok: true })
})

// ─── Simulation Endpoints (E2E test helpers) ───────────────────────────────
// These bypass TelephonyAdapter entirely — they proxy directly to service calls.
// Gated by ENVIRONMENT=development + DEV_RESET_SECRET / E2E_TEST_SECRET.

/** Request/response types for simulation endpoints */
interface SimulateIncomingCallBody {
  callerNumber: string
  language?: string
  /** The hub the call is placed to. Required: a call belongs to a hub (#2460). */
  hubId: string
  /** When true, returns 422 if the call would ring nobody (same ring set as real telephony routing) */
  checkVolunteers?: boolean
}

interface SimulateAnswerCallBody {
  callId: string
  pubkey: string
}

interface SimulateEndCallBody {
  callId: string
}

interface SimulateVoicemailBody {
  callId: string
}

interface SimulateIncomingMessageBody {
  senderNumber: string
  body: string
  channel?: MessagingChannelType
  /** The hub the message is addressed to — the webhook's `?hub=`. Required, as there. */
  hubId: string
}

interface SimulateOutboundMessageBody {
  conversationId: string
  /** The reply's text, sealed by the server to the thread's readers exactly as the send route seals a carrier copy. */
  body: string
}

interface SimulateDeliveryStatusBody {
  conversationId: string
  messageId: string
  status: 'delivered' | 'read' | 'failed'
}

/**
 * Guard: require ENVIRONMENT=development + valid test secret.
 * Returns an error Response if denied, or null if allowed.
 */
function simulationGuard(c: {
  env: DevSurfacesEnv
  req: { header(name: string): string | undefined }
}): Response | null {
  if (!devSurfacesEnabled(c.env)) {
    return Response.json({ error: 'Not Found' }, { status: 404 })
  }
  if (!checkResetSecret(c)) {
    return Response.json({ error: 'Not Found' }, { status: 404 })
  }
  return null
}

// 1. Simulate incoming call
dev.post('/test-simulate/incoming-call', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateIncomingCallBody
  if (!body.callerNumber) {
    return c.json({ error: 'callerNumber is required' }, 400)
  }

  // Real telephony refuses a call that resolves to no hub (#2460); a simulated
  // one that could have none would let a test exercise a call no producer can
  // create. It names an existing hub, or it is refused.
  if (!body.hubId) {
    return c.json({ error: 'hubId is required' }, 400)
  }
  const callId = crypto.randomUUID()
  const services = c.get('services')
  const hubId = body.hubId
  try {
    await services.hubs.getHub(hubId)
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return c.json({ error: 'Unknown hub' }, 404)
    throw err
  }

  // Check if the caller is banned (hash before lookup — mirrors real telephony flow)
  const banned = await services.records.checkBan(callBanLookup(body.callerNumber, hubId, c.env.BAN_HASH_KEY))
  if (banned) {
    return c.json({ error: 'Caller is banned', banned: true }, 403)
  }

  // Optionally refuse the call when nobody would be rung — the same ring set
  // (on shift → fallback group; active, not on break, not on a live call, hub
  // access) that real telephony routing rings and that the answer route
  // accepts. Real routing never registers a ringing call nobody can answer;
  // this makes a test that forgot to put anyone in the ring set fail here, not
  // later as a 403 on answer.
  if (body.checkVolunteers) {
    const ringable = await resolveRingableVolunteers(services, hubId)
    if (!ringable || ringable.available.length === 0) {
      return c.json({ error: 'No volunteers available', status: 'no-volunteers' }, 422)
    }
  }

  await services.calls.addCall(hubId, {
    callId,
    callerNumberSealed: sealCallerNumber(body.callerNumber, callId, c.env.SERVER_KEK),
  })

  // Publish call ring event (mirrors real telephony flow)
  // Await to ensure event is in relay before returning — prevents race conditions in E2E tests
  publishEvent(c.env, KIND_CALL_RING, {
    type: 'call:ring',
    callId,
  }, hubId)

  return c.json({ ok: true, callId, status: 'ringing' })
})

// 2. Simulate answering a call
dev.post('/test-simulate/answer-call', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateAnswerCallBody
  if (!body.callId || !body.pubkey) {
    return c.json({ error: 'callId and pubkey are required' }, 400)
  }

  const services = c.get('services')
  const call = await services.calls.getActiveCallByCallId(body.callId)
  // Every call is created in a hub (#2460); a row without one is not a call.
  if (!call?.hubId) return c.json({ error: 'Call not found' }, 404)
  // The pickup is audited under the volunteer who made it, and the audit log vouches
  // only for a user or a registered non-user actor (#3672): a pubkey that is neither
  // would be refused AFTER the call was marked answered, leaving a call answered by
  // nobody. Refuse it first, as real routing never rings a call for an unknown user.
  if (!(await services.identity.getUserInternal(body.pubkey))) {
    return c.json({ error: 'No user has this pubkey' }, 404)
  }
  try {
    await services.calls.answerCall(call.hubId, body.callId, body.pubkey)
  } catch (err) {
    if (err instanceof ServiceError && (err.status === 404 || err.status === 409)) {
      return c.json({ error: err.message }, err.status)
    }
    throw err
  }

  // The simulated pickup stands in for a volunteer's phone leg being bridged
  // (/api/telephony/user-answer), which is where the real flow writes this entry.
  // The REST answer route no longer does for a leg it cannot bridge.
  await audit(services.audit, 'callAnswered', body.pubkey, {}, undefined, call.hubId)

  // Publish call update event (mirrors real telephony flow)
  // Await to ensure event is in relay before returning — prevents race conditions in E2E tests
  publishEvent(c.env, KIND_CALL_UPDATE, {
    type: 'call:update',
    callId: body.callId,
    status: 'in-progress',
  }, call.hubId)

  // Publish presence update (mirrors real telephony flow)
  publishEvent(c.env, KIND_PRESENCE_UPDATE, {
    type: 'presence:summary',
    callId: body.callId,
  }, call.hubId)

  return c.json({ ok: true, callId: body.callId, status: 'in-progress' })
})

// 3. Simulate ending a call
dev.post('/test-simulate/end-call', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateEndCallBody
  if (!body.callId) {
    return c.json({ error: 'callId is required' }, 400)
  }

  const services = c.get('services')
  const call = await services.calls.getActiveCallByCallId(body.callId)
  // Every call is created in a hub (#2460); a row without one is not a call.
  if (!call?.hubId) return c.json({ error: 'Call not found' }, 404)
  await services.calls.endCall(call.hubId, body.callId)

  // Publish call update event (mirrors real telephony flow)
  publishEvent(c.env, KIND_CALL_UPDATE, {
    type: 'call:update',
    callId: body.callId,
    status: 'completed',
  }, call.hubId)

  return c.json({ ok: true, callId: body.callId, status: 'completed' })
})

// 4. Simulate voicemail
dev.post('/test-simulate/voicemail', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateVoicemailBody
  if (!body.callId) {
    return c.json({ error: 'callId is required' }, 400)
  }

  const services = c.get('services')
  const call = await services.calls.getActiveCallByCallId(body.callId)
  // Every call is created in a hub (#2460); a row without one is not a call.
  if (!call?.hubId) return c.json({ error: 'Call not found' }, 404)
  // Voicemail = call ends without being answered → status becomes 'unanswered'
  await services.calls.endCall(call.hubId, body.callId)

  // Publish voicemail event (mirrors real telephony flow)
  publishEvent(c.env, KIND_CALL_VOICEMAIL, {
    type: 'voicemail:new',
    callId: body.callId,
  }, call.hubId)

  return c.json({ ok: true, callId: body.callId, status: 'unanswered' })
})

// 5. Simulate incoming message
dev.post('/test-simulate/incoming-message', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateIncomingMessageBody
  if (!body.senderNumber || !body.body) {
    return c.json({ error: 'senderNumber and body are required' }, 400)
  }
  // Mirrors the real webhook (messaging/router.ts, #2395): a message that names
  // no hub, or an unknown one, is refused — never stored as a hubless conversation.
  if (!body.hubId) {
    return c.json({ error: 'hubId is required' }, 400)
  }
  const result = await simulateIncomingMessage({
    env: c.env,
    services: c.get('services'),
    hubId: body.hubId,
    senderNumber: body.senderNumber,
    body: body.body,
    channel: body.channel,
  })
  if (!result.ok) return c.json({ error: 'Unknown hub' }, result.status)

  return c.json({ ok: true, conversationId: result.conversationId, messageId: result.messageId })
})

// 5a. The reader groups a thread is sealed to (#2961, wire §2.7)
//
// A hub can seal a conversation only once its chain carries the thread's
// reader groups — `admins`, the channel's responders, and an assignee's own
// user group — which the admin's and each member's apps create on first open
// (src/client/lib/group-keys.ts). A simulation has no app open, so this plays
// those jobs through the crate's own client keyring
// (DevFixtureService.ensureReaderGroups), with the seeds the harness holds.
// Idempotent: an existing group is left as it is. Never called by the
// simulated webhook itself, so a hub without them is still refused (#1034).
dev.post('/test-simulate/thread-readers', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { hubId?: unknown; adminSeed?: unknown; memberSeeds?: unknown; channels?: unknown }
  const seedRe = /^[0-9a-f]{64}$/
  if (typeof body.hubId !== 'string' || typeof body.adminSeed !== 'string' || !seedRe.test(body.adminSeed)) {
    return c.json({ error: 'hubId and adminSeed (64 hex) are required' }, 400)
  }
  const memberSeeds = Array.isArray(body.memberSeeds) ? body.memberSeeds : []
  const channels = Array.isArray(body.channels) ? body.channels : []
  if (!memberSeeds.every((x): x is string => typeof x === 'string' && seedRe.test(x))) {
    return c.json({ error: 'memberSeeds are 64-hex seeds' }, 400)
  }
  if (!channels.every((x): x is string => typeof x === 'string' && (THREAD_CHANNELS as readonly string[]).includes(x))) {
    return c.json({ error: `channels are among ${THREAD_CHANNELS.join(', ')}` }, 400)
  }
  await c.get('services').devFixtures.ensureReaderGroups(body.hubId, body.adminSeed, memberSeeds, [ADMINS_GROUP, ...channels.map(respondersGroup)])
  return c.json({ ok: true })
})

// 5a+. The reader groups founding a hub creates (#4000)
//
// The founder's app finishes a founding by creating every purpose group the
// hub's chain is at the catalogue version for (`completeFounding`,
// src/client/lib/hub-chain.ts). A harness that founds hubs without the crate's
// keyring in-process — the iOS UI tests (`TestAdminHubChain.foundHub`) — has
// the founder's keyring here make them, the same keyring `thread-readers` and
// `hub-value` use, so the harness can grant and open what they seal. Idempotent.
dev.post('/test-simulate/hub-founding-groups', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { hubId?: unknown; founderSeed?: unknown }
  if (typeof body.hubId !== 'string' || typeof body.founderSeed !== 'string' || !/^[0-9a-f]{64}$/.test(body.founderSeed)) {
    return c.json({ error: 'hubId and founderSeed (64 hex) are required' }, 400)
  }
  await c.get('services').devFixtures.createFoundingGroups(body.hubId, body.founderSeed)
  return c.json({ ok: true })
})

// 5a'. A hub-vocabulary value sealed and opened by the hub admin's app (#2961)
//
// A tag, team or hub role is sealed to the hub's `members` group, which the
// admin's app creates and grants to every member device (src/client/lib/
// group-keys.ts). A harness that cannot run the crate in-process — the iOS UI
// tests — plays that app here, through the same crate client keyring
// (DevFixtureService), with the admin seed it holds:
//   `op: 'seal'` ensures the `members` group (granting it to every member
//     device, a just-launched app's included) and returns `value` sealed as the
//     `hub` tier of `(hubId, typeRef, docId)` — for the harness to store
//     through the real route, as the app does;
//   `op: 'open'` opens a stored tier the way another member would, so a test
//     can read back what an app under test sealed.
// `op: 'readers'` only ensures the group and its grants.
dev.post('/test-simulate/hub-value', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { hubId?: unknown; adminSeed?: unknown; op?: unknown; typeRef?: unknown; docId?: unknown; value?: unknown; sealed?: unknown }
  if (typeof body.hubId !== 'string' || typeof body.adminSeed !== 'string' || !/^[0-9a-f]{64}$/.test(body.adminSeed)) {
    return c.json({ error: 'hubId and adminSeed (64 hex) are required' }, 400)
  }
  const fixtures = c.get('services').devFixtures
  if (body.op === 'readers') {
    await fixtures.ensureReaderGroups(body.hubId, body.adminSeed, [], [MEMBERS_GROUP])
    return c.json({ ok: true })
  }
  const typeRefs: readonly string[] = Object.values(HUB_VALUE_TYPE)
  if (typeof body.typeRef !== 'string' || !typeRefs.includes(body.typeRef) || typeof body.docId !== 'string' || body.docId.length === 0) {
    return c.json({ error: `typeRef (one of ${typeRefs.join(', ')}) and docId are required` }, 400)
  }
  const typeRef = body.typeRef as HubValueType
  if (body.op === 'seal') {
    if (body.value === undefined) return c.json({ error: 'value is required' }, 400)
    return c.json({ sealed: await fixtures.sealHubValue(body.hubId, body.adminSeed, typeRef, body.docId, body.value) })
  }
  if (body.op === 'open') {
    const sealed = storedSealedTierSchema.safeParse(body.sealed)
    if (!sealed.success) return c.json({ error: 'sealed is not a stored sealed tier' }, 400)
    return c.json({ value: await fixtures.openHubValue(body.hubId, body.adminSeed, typeRef, body.docId, sealed.data) })
  }
  return c.json({ error: "op is one of 'readers', 'seal', 'open'" }, 400)
})

// 5b. Simulate a provider-accepted outbound message
//
// The state a real reply is in once the carrier has taken it: stored `sent`,
// with the provider's message id — the id delivery receipts are matched on. The
// real send route (`POST /conversations/:id/messages`) produces this only when a
// provider accepts the dispatch, and a test instance has no SMS provider, so it
// stores a `failed` record there (honestly — nothing was transmitted), and a
// `delivered` receipt can never advance a `failed` message. A scenario about what
// happens AFTER the provider accepted a send needs that state; this is the only
// way to reach it without a carrier. It does not exercise the send route — the
// sealed-reply and plaintext requirements are pinned by
// `messaging-outbound-delivery.feature` and the route's unit tests (#2500).
dev.post('/test-simulate/outbound-message', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateOutboundMessageBody
  if (!body.conversationId || typeof body.body !== 'string' || body.body.length === 0) {
    return c.json({ error: 'conversationId and body are required' }, 400)
  }

  const services = c.get('services')
  const conversation = await services.conversations.getById(body.conversationId)
  // A reply is written by whoever holds the conversation; an unclaimed one has no author.
  if (!conversation.assignedTo) {
    return c.json({ error: 'Conversation is unassigned — claim it before simulating a reply' }, 409)
  }

  const msg = await services.conversations.addMessage({
    conversationId: conversation.id,
    direction: 'outbound',
    authorPubkey: conversation.assignedTo,
    content: { format: CRYPTO_FORMAT_V2, plaintext: body.body },
    externalId: `sim-${crypto.randomUUID()}`,
    status: 'sent',
  })

  publishEvent(c.env, KIND_MESSAGE_NEW, {
    type: 'message:new',
    conversationId: conversation.id,
    channelType: 'outbound',
  }, conversation.hubId)

  return c.json({ ok: true, conversationId: conversation.id, messageId: msg.id })
})

// 6. Simulate delivery status update
dev.post('/test-simulate/delivery-status', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json() as SimulateDeliveryStatusBody
  if (!body.conversationId || !body.messageId || !body.status) {
    return c.json({ error: 'conversationId, messageId, and status are required' }, 400)
  }

  const services = c.get('services')

  // Delivery status updates use the external ID mapping in ConversationsService.
  // For simulation, we fetch the message to find its externalId, then call the status endpoint.
  const { messages } = await services.conversations.listMessages(body.conversationId, { limit: 200 })

  const message = messages.find(m => m.id === body.messageId)
  if (!message) {
    return c.json({ error: 'Message not found in conversation' }, 404)
  }

  if (!message.externalId) {
    return c.json({ error: 'Message has no externalId — only outbound messages with provider IDs support delivery status' }, 400)
  }

  await services.conversations.updateMessageStatus({
    externalId: message.externalId,
    status: body.status,
    timestamp: new Date().toISOString(),
    failureReason: body.status === 'failed' ? 'Simulated failure' : undefined,
  })

  return c.json({ ok: true })
})

// 7a. Simulate Signal delivery receipt
// Accepts { conversationId, timestamp, receiptType } and updates the outbound
// message whose externalId matches the timestamp to "delivered" / "read".
dev.post('/test-simulate/signal-receipt', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as {
    conversationId?: string
    timestamp?: string
    receiptType?: string
  }
  if (!body.conversationId || !body.timestamp) {
    return c.json({ error: 'conversationId and timestamp are required' }, 400)
  }

  const services = c.get('services')
  const { messages } = await services.conversations.listMessages(body.conversationId, { limit: 200 })
  const message = messages.find(m => m.externalId === body.timestamp)
  if (!message) {
    return c.json({ error: 'No outbound message found with that externalId/timestamp' }, 404)
  }

  const newStatus = body.receiptType === 'read' ? 'read' : 'delivered'
  await services.conversations.updateMessageStatus({
    externalId: message.externalId!,
    status: newStatus,
    timestamp: new Date().toISOString(),
  })

  return c.json({ ok: true, messageId: message.id, status: newStatus })
})

// 7b. Simulate Signal reaction webhook
// Returns the eventType/payload that the backend would publish over Nostr
// so BDD tests can assert MESSAGE_REACTION events are dispatched.
dev.post('/test-simulate/signal-reaction', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as {
    conversationId?: string
    emoji?: string
    targetTimestamp?: string
  }
  if (!body.conversationId || !body.emoji) {
    return c.json({ error: 'conversationId and emoji are required' }, 400)
  }

  // Signal reactions are published as Nostr MESSAGE_REACTION events.
  // In simulation we record the intent and return the expected event shape.
  const payload = {
    conversationId: body.conversationId,
    emoji: body.emoji,
    targetTimestamp: body.targetTimestamp,
    simulatedAt: new Date().toISOString(),
  }

  return c.json({ ok: true, eventType: 'MESSAGE_REACTION', payload })
})

// 7c. Simulate Signal typing indicator webhook
// Returns the eventType/payload that the backend would publish over Nostr
// so BDD tests can assert TYPING_INDICATOR events are dispatched.
dev.post('/test-simulate/signal-typing', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as {
    conversationId?: string
    action?: string
  }
  if (!body.conversationId) {
    return c.json({ error: 'conversationId is required' }, 400)
  }

  const payload = {
    conversationId: body.conversationId,
    action: body.action ?? 'STARTED',
    simulatedAt: new Date().toISOString(),
  }

  return c.json({ ok: true, eventType: 'TYPING_INDICATOR', payload })
})

// 7d. Simulate an "unknown envelope" Signal webhook — exercises the real
// SignalAdapter.parseReaction/parseTypingIndicator methods (not a hand-rolled
// copy of the dispatch logic in messaging/router.ts) against a payload with no
// dataMessage/receiptMessage/typingMessage. The real webhook route 404s
// without a bridge actually registered, and no reachable signal-cli bridge
// exists in CI/local (see core/signal-channel.feature, and the @fixme on
// core/signal-integration.feature's "Unrecognised envelope type" — #1196).
const TEST_SIGNAL_CONFIG: SignalConfig = {
  bridgeUrl: 'https://signal-test.invalid',
  bridgeApiKey: 'test-api-key',
  webhookSecret: 'test-webhook-secret',
  registeredNumber: '+15550001111',
}

dev.post('/test-simulate/signal-unknown-envelope', (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const adapter = new SignalAdapter(TEST_SIGNAL_CONFIG)
  const payload: SignalWebhookPayload = {
    envelope: {
      source: '+15559876543',
      sourceUuid: 'test-uuid-unknown',
      timestamp: Date.now(),
      // Intentionally no dataMessage / receiptMessage / typingMessage
    },
  }

  // Mirrors messaging/router.ts's real dispatch order for Signal webhooks:
  // typing, then reaction, then "no dataMessage" acknowledgment.
  if (adapter.parseTypingIndicator(payload)) return c.json({ ok: true })
  if (adapter.parseReaction(payload)) return c.json({ ok: true })
  if (!payload.envelope.dataMessage) return c.json({ ok: true })
  return c.json({ ok: false }, 400)
})

// 7e. Directly exercise SignalIdentityService.recordIdentity — the real
// service method the production webhook handler now calls too
// (messaging/router.ts). Needed because CI/local has no registered Signal
// bridge, so inbound messages can't flow through the real webhook route.
dev.post('/test-simulate/signal-identity', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as {
    hubId?: string
    number?: string
    uuid?: string
    fingerprint?: string
    trustMode?: 'auto' | 'tofu' | 'manual'
  }
  if (!body.hubId || !body.number || !body.uuid) {
    return c.json({ error: 'hubId, number, and uuid are required' }, 400)
  }

  const identityService = new SignalIdentityService(getDb())
  const result = await identityService.recordIdentity({
    hubId: body.hubId,
    number: body.number,
    uuid: body.uuid,
    fingerprint: body.fingerprint,
    trustMode: body.trustMode,
  })
  const identity = await identityService.getIdentityByUuid(body.hubId, body.uuid)
  return c.json({ ...result, identity })
})

// 7f. Signal retry queue test endpoints — thin pass-throughs to the real
// SignalMessageQueue service (messaging/signal/queue.ts), which has no HTTP
// route for enqueue/fail/mark-sent since those happen internally during a
// real send attempt. The admin-facing routes (queue/stats, queue/dead-letters,
// queue/retry/:id in routes/signal.ts) are untouched by this.
dev.post('/test-simulate/signal-queue/enqueue', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as {
    hubId?: string
    conversationId?: string
    recipientIdentifier?: string
    body?: string
  }
  if (!body.hubId || !body.conversationId || !body.recipientIdentifier || !body.body) {
    return c.json({ error: 'hubId, conversationId, recipientIdentifier, and body are required' }, 400)
  }

  const queue = new SignalMessageQueue(getDb(), c.env.HMAC_SECRET, c.env.SERVER_KEK)
  const id = await queue.enqueue({
    hubId: body.hubId,
    conversationId: body.conversationId,
    recipientIdentifier: body.recipientIdentifier,
    body: body.body,
  })
  const [row] = await getDb().select().from(signalMessageQueue).where(eq(signalMessageQueue.id, id))
  return c.json({ id, status: row?.status, retryCount: row?.retryCount })
})

dev.post('/test-simulate/signal-queue/mark-failed', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as { messageId?: string; error?: string }
  if (!body.messageId) {
    return c.json({ error: 'messageId is required' }, 400)
  }

  const queue = new SignalMessageQueue(getDb(), c.env.HMAC_SECRET, c.env.SERVER_KEK)
  const [before] = await getDb().select().from(signalMessageQueue).where(eq(signalMessageQueue.id, body.messageId))
  if (!before) {
    return c.json({ error: 'Message not found' }, 404)
  }

  await queue.markFailed(body.messageId, body.error ?? 'Simulated send failure', before.retryCount)

  const [after] = await getDb().select().from(signalMessageQueue).where(eq(signalMessageQueue.id, body.messageId))
  return c.json({
    status: after?.status,
    retryCount: after?.retryCount,
    nextRetryAt: after?.nextRetryAt?.toISOString() ?? null,
    lastError: after?.lastError ?? null,
  })
})

dev.post('/test-simulate/signal-queue/mark-sent', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as { messageId?: string; externalId?: string }
  if (!body.messageId) {
    return c.json({ error: 'messageId is required' }, 400)
  }

  const queue = new SignalMessageQueue(getDb(), c.env.HMAC_SECRET, c.env.SERVER_KEK)
  await queue.markSent(body.messageId, body.externalId)
  return c.json({ ok: true })
})

dev.get('/test-simulate/signal-queue/message', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const id = c.req.query('id')
  if (!id) {
    return c.json({ error: 'id query param is required' }, 400)
  }

  const [row] = await getDb().select().from(signalMessageQueue).where(eq(signalMessageQueue.id, id))
  if (!row) {
    return c.json({ error: 'Message not found' }, 404)
  }
  return c.json({
    id: row.id,
    status: row.status,
    retryCount: row.retryCount,
    nextRetryAt: row.nextRetryAt?.toISOString() ?? null,
    lastError: row.lastError,
  })
})

dev.get('/test-simulate/signal-queue/rate-limited', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const recipientIdentifier = c.req.query('recipientIdentifier')
  if (!recipientIdentifier) {
    return c.json({ error: 'recipientIdentifier query param is required' }, 400)
  }

  const queue = new SignalMessageQueue(getDb(), c.env.HMAC_SECRET, c.env.SERVER_KEK)
  const rateLimited = await queue.isRateLimited(recipientIdentifier)
  return c.json({ rateLimited })
})

// 7g. Signal failover test endpoints — thin pass-throughs to the real
// pure-function state machine in messaging/signal/failover.ts, which has no
// HTTP route or admin UI (not yet a shipped feature — see the comment on
// core/signal-channel.feature's Number Failover section). The `*Healthy`
// flags stand in for a real bridge health check via runHealthCheck's
// injectable checker, since no reachable bridge exists here either.
dev.post('/test-simulate/signal-failover/reset', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as { key?: string }
  resetFailoverState(body.key)
  return c.json({ ok: true })
})

dev.post('/test-simulate/signal-failover/set-target', (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  return (async () => {
    const body = await c.req.json().catch(() => ({})) as { key?: string; target?: 'primary' | 'backup' }
    if (!body.key || !body.target) {
      return c.json({ error: 'key and target are required' }, 400)
    }
    setActiveTarget(body.key, body.target)
    return c.json(getFailoverState(body.key))
  })()
})

dev.get('/test-simulate/signal-failover/state', (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const key = c.req.query('key')
  if (!key) {
    return c.json({ error: 'key query param is required' }, 400)
  }
  return c.json(getFailoverState(key))
})

function buildTestFailoverConfigs(key: string, overrides?: Partial<FailoverConfig>): {
  primaryConfig: SignalConfig
  failoverConfig: FailoverConfig
} {
  const primaryConfig: SignalConfig = {
    bridgeUrl: 'https://primary-bridge.invalid',
    bridgeApiKey: 'primary-key',
    webhookSecret: 'primary-secret',
    registeredNumber: key,
  }
  const failoverConfig: FailoverConfig = {
    enabled: true,
    backupBridgeUrl: 'https://backup-bridge.invalid',
    backupBridgeApiKey: 'backup-key',
    backupRegisteredNumber: `${key}-backup`,
    backupWebhookSecret: 'backup-secret',
    failoverThreshold: 3,
    healthCheckIntervalSec: 60,
    autoRecover: true,
    ...overrides,
  }
  return { primaryConfig, failoverConfig }
}

dev.post('/test-simulate/signal-failover/health-check', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as {
    key?: string
    failoverConfig?: Partial<FailoverConfig>
    primaryHealthy?: boolean
    backupHealthy?: boolean
  }
  if (!body.key) {
    return c.json({ error: 'key is required' }, 400)
  }

  const { primaryConfig, failoverConfig } = buildTestFailoverConfigs(body.key, body.failoverConfig)

  const fakeHealthCheck = async (config: SignalConfig): Promise<BridgeHealthStatus> => {
    const isBackup = config.registeredNumber === failoverConfig.backupRegisteredNumber
    const healthy = isBackup ? (body.backupHealthy ?? false) : (body.primaryHealthy ?? false)
    return healthy
      ? { connected: true, lastChecked: new Date().toISOString() }
      : { connected: false, error: 'Simulated bridge down', lastChecked: new Date().toISOString() }
  }

  const state = await runHealthCheck(primaryConfig, failoverConfig, fakeHealthCheck)
  return c.json(state)
})

dev.post('/test-simulate/signal-failover/active-config', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied
  const body = await c.req.json().catch(() => ({})) as {
    key?: string
    failoverConfig?: Partial<FailoverConfig>
  }
  if (!body.key) {
    return c.json({ error: 'key is required' }, 400)
  }

  const { primaryConfig, failoverConfig } = buildTestFailoverConfigs(body.key, body.failoverConfig)
  const activeConfig = getActiveSignalConfig(primaryConfig, failoverConfig)
  return c.json(activeConfig)
})

// ─── Test Push Log (dev/test BDD helper) ──────────────────────────────────
// Returns or clears the in-memory push payload log recorded by push-dispatch.ts.
// Used by backend BDD tests to verify that push payloads carry hubId without
// real APNs/FCM credentials being configured.

dev.get('/test-push-log', (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  return c.json({ entries: getTestPushLog() })
})

dev.delete('/test-push-log', (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  clearTestPushLog()
  return c.json({ ok: true })
})

// Returns the APNs topic (bundle id) and VoIP topic that a real push dispatch
// would set as the outgoing `apns-topic` header, derived the same way
// push-dispatch.ts and voip-push.ts derive it (see lib/apns-topic.ts).
// Lets BDD tests assert the header value without real APNs credentials
// configured in the test environment (Issue #724).
dev.get('/test-apns-topic', (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  return c.json({
    topic: getApnsBundleId(c.env),
    voipTopic: getApnsVoipTopic(c.env),
  })
})

// 7. Simulate push dispatch — directly invokes createPushDispatcherFromService with
//    a synthetic WakePayload to verify that hubId is present in the dispatched payload.
//    Useful for BDD scenarios that need to assert push payload structure without
//    requiring a full telephony or messaging flow.

interface SimulatePushDispatchBody {
  hubId: string
  type: 'message' | 'voicemail' | 'shift_reminder' | 'assignment'
  recipientPubkey: string
  conversationId?: string
  channelType?: string
  callId?: string
}

dev.post('/test-simulate/push-dispatch', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => ({})) as SimulatePushDispatchBody
  if (!body.hubId || !body.type || !body.recipientPubkey) {
    return c.json({ error: 'hubId, type, and recipientPubkey are required' }, 400)
  }

  const services = c.get('services')
  const { createPushDispatcherFromService } = await import('../lib/push-dispatch')

  const wake = {
    hubId: body.hubId,
    type: body.type,
    conversationId: body.conversationId,
    channelType: body.channelType,
    callId: body.callId,
  }

  const dispatcher = createPushDispatcherFromService(c.env, services.identity, services.shifts)
  await dispatcher.sendToVolunteer(body.recipientPubkey, wake, { ...wake })

  return c.json({ ok: true, wake })
})

// ─── Test Hub Creation (dev/test isolation helper) ──────────────────────────
// Creates an isolated hub for a single test run.
// Gated by ENVIRONMENT=development + DEV_RESET_SECRET / E2E_TEST_SECRET.

dev.post('/test-create-hub', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  // Seed default roles/settings if this is the first request to a fresh database.
  const services = c.get('services')
  await services.settingsBootstrap.ensureInit({ ENVIRONMENT: c.env.ENVIRONMENT })

  const rawBody = await c.req.json().catch(() => ({}))
  const hubName = typeof rawBody === 'object' && rawBody !== null && 'name' in rawBody && typeof rawBody.name === 'string'
    ? rawBody.name
    : `test-hub-${Date.now()}`
  const name = hubName.trim()
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

  const hub: Hub = {
    id: crypto.randomUUID(),
    name,
    slug,
    status: 'active',
    // UTC: the seeding helpers below build shifts from the UTC clock.
    timezone: DEFAULT_HUB_TIMEZONE,
    createdBy: 'test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  // The admin founds the hub with a signed genesis, as its device does through
  // `POST /api/hubs` (#2963, #3139): a hub with no chain has no members any
  // client would recognise, and a hub is never created without an admin
  // (#2126). The route holds the admin's SEED because the genesis must be
  // signed; a bare pubkey cannot found anything.
  const adminSeed = typeof rawBody === 'object' && rawBody !== null && 'adminSeed' in rawBody && typeof rawBody.adminSeed === 'string'
    ? rawBody.adminSeed : undefined
  if (!adminSeed || !/^[0-9a-f]{64}$/.test(adminSeed)) {
    return c.json({ error: 'adminSeed is required: a hub is founded by its admin\'s signed genesis' }, 400)
  }
  const adminPubkey = bytesToHex(ed25519PubkeyFromSeed(hexToBytes(adminSeed)))

  // Retry up to 3 times — during parallel test startup test-create-hub can race
  // with test-reset/ensureInit, so the admin row may not exist yet or may
  // briefly vanish. ensureInit uses onConflictDoUpdate so it is safe to call
  // concurrently (idempotent, always sets role-super-admin), and createHub is
  // atomic, so a failed attempt leaves nothing behind to collide with the retry.
  let lastError = 'Failed to create hub'
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await services.identity.ensureInit(adminPubkey)
      await services.devFixtures.foundHub(hub, adminSeed)
      return c.json({ id: hub.id, name: hub.name })
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      console.warn(`[test-create-hub] attempt ${attempt + 1}/3 failed: ${lastError}`)
      if (err instanceof ServiceError && err.status === 409 && lastError.includes('slug')) break
      if (attempt < 2) await new Promise(r => setTimeout(r, 500))
    }
  }
  return c.json({ error: lastError }, 500)
})

// ─── Database identity (test-harness cross-check) ─────────────────────────
// Proves that a direct-DB test client (tests/db-helpers.ts) is querying the
// SAME database this server writes to.
//
// Why this exists: TestDB bypasses the API to assert persisted state. If it
// connects to a different database than the server — which used to happen
// silently, because db-helpers.ts fell back to a hardcoded dev URL — then every
// direct-DB assertion passes or fails for reasons unrelated to the code under
// test. That produced three scenarios that looked like regressions and nearly
// caused a correct fix to be abandoned. This endpoint makes the shared-database
// invariant checkable instead of assumed.
//
// Identity is `current_database()` + the postmaster start time, because that
// pair is stable no matter which network path a client takes to reach the
// instance (host vs container, localhost vs 127.0.0.1 vs a service alias).
// `inet_server_addr()`/`inet_server_port()` and the host/port this server
// resolved from its own DATABASE_URL are returned as diagnostics only — they
// legitimately differ between the server and a test runner on the host.
//
// Exposes NO credentials: a database name, host and port. Never the connection
// URL, the user, or the password.

/** Extract host/port from a connection URL, discarding user and password. */
function describeDbTarget(databaseUrl: string | undefined): { host: string | null; port: number | null } {
  if (!databaseUrl) return { host: null, port: null }
  try {
    const parsed = new URL(databaseUrl)
    return {
      host: parsed.hostname || null,
      port: parsed.port ? Number(parsed.port) : 5432,
    }
  } catch {
    // Never echo the unparseable value back — it may contain a password.
    return { host: null, port: null }
  }
}

dev.get('/test-db-identity', async (c) => {
  const denied = simulationGuard(c)
  if (denied) return denied

  const rows = await getDb().execute(rawSql`
    SELECT
      current_database() AS database,
      extract(epoch from pg_postmaster_start_time())::text AS instance_id,
      inet_server_addr()::text AS server_addr,
      inet_server_port() AS server_port
  `)
  const row = rows[0] as {
    database: string
    instance_id: string
    server_addr: string | null
    server_port: number | null
  }

  // DATABASE_URL is read from the process env at startup (src/server/index.ts),
  // not carried on the Hono env — read it from the same place the server did.
  const target = describeDbTarget(process.env.DATABASE_URL)

  return c.json({
    database: row.database,
    instanceId: row.instance_id,
    serverAddr: row.server_addr,
    serverPort: row.server_port === null ? null : Number(row.server_port),
    resolvedHost: target.host,
    resolvedPort: target.port,
  })
})

export default dev
