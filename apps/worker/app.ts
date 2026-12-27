import { Hono } from 'hono'
import type { AppEnv } from './types'
import { cors } from './middleware/cors'
import { apiVersion } from './middleware/api-version'
import { auth } from './middleware/auth'
import { rateLimit } from './middleware/rate-limit'
import { createMiddleware } from 'hono/factory'
import configRoutes from './routes/config'
import devRoutes from './routes/dev'
import authRoutes from './routes/auth'
import webauthnRoutes from './routes/webauthn'
import usersRoutes from './routes/users'
import identityRoutes from './routes/identity'
import invitesRoutes from './routes/invites'
import invitePageRoutes from './routes/invite-page'
import sipEdgeRoutes from './routes/sip-edge'
import shiftsRoutes from './routes/shifts'
import bansRoutes from './routes/bans'
import notesRoutes from './routes/notes'
import callsRoutes from './routes/calls'
import auditRoutes, { platformAuditRoutes } from './routes/audit'
import settingsRoutes, { hubSettingsRoutes } from './routes/settings'
import telephonyRoutes from './routes/telephony'
import ivrMediaRoutes from './routes/ivr-media'
import webrtcRoutes from './routes/webrtc'
import messagingRoutes from './messaging/router'
import conversationsRoutes from './routes/conversations'
import uploadsRoutes from './routes/uploads'
import filesRoutes from './routes/files'
import sealedFilesRoutes from './routes/sealed-files'
import reportsRoutes from './routes/reports'
import setupRoutes from './routes/setup'
import provisioningRoutes from './routes/provisioning'
import hubRoutes from './routes/hubs'
import hubChainRoutes from './routes/hub-chain'
import groupKeysRoutes from './routes/group-keys'
import incidentsRoutes from './routes/incidents'
import platformIncidentsRoutes from './routes/platform-incidents'
import incidentsDevRoutes from './routes/incidents-dev'
import blastsRoutes from './routes/blasts'
import devicesRoutes from './routes/devices'
import sessionRoutes from './routes/sessions'
import securityEventsRoutes, { adminSecurityEventsRoutes, publicSecurityEventsRoutes } from './routes/security-events'
import accountRoutes from './routes/account'
import adminDevicesRoutes from './routes/admin/devices'
import contactsRoutes from './routes/contacts'
import contactsV2Routes from './routes/contacts-v2'
import recordsRoutes from './routes/records'
import eventsRoutes, { eventsAdminRouter } from './routes/events'
import healthRoutes from './routes/health'
import metricsRoutes from './routes/metrics'
import systemRoutes from './routes/system'
import entitySchemaRoutes, { hubEntitySchemaRoutes } from './routes/entity-schema'
import evidenceRoutes from './routes/evidence'
import geocodingRoutes from './routes/geocoding'
import analyticsRoutes from './routes/analytics'
import sigchainRoutes from './routes/sigchain'
import pukRoutes from './routes/puk'
import mlsRoutes from './routes/mls'
import signalRoutes from './routes/signal'
import firehoseRoutes from './routes/firehose'
import signalNotificationRoutes from './routes/signal-notification'
import providerSetupRoutes from './routes/provider-setup'
import providerTemplatesRoutes from './routes/provider-templates'
import hubOnboardRoutes from './routes/hub-onboard'
import erasureRoutes from './routes/erasure'
import retentionRoutes from './routes/retention'
import platformBansRoutes from './routes/platform-bans'
import platformSettingsRoutes from './routes/platform-settings'
import ringGroupsRoutes from './routes/ring-groups'
import simulatedTelephonyRoutes from './routes/simulated-telephony'
import simulatedMessagingRoutes from './routes/simulated-messaging'
import recoveryGroupRoutes from './routes/recovery-group'
import teamsRoutes from './routes/teams'
import tagsRoutes from './routes/tags'
import { hubContext } from './middleware/hub'
import { requestId } from './middleware/request-id'
import { requestLogger } from './middleware/request-logger'
import { recordHttpRequest } from './routes/metrics'
import { openAPIRouteHandler } from 'hono-openapi'
import { Scalar } from '@scalar/hono-api-reference'
import { openAPIConfig } from './openapi/config'
import { enforceDeclaredResponses, registerDeclaredResponses } from './openapi/declared-responses'
import { ServiceError, serviceErrorBody } from './services/service-error'
import { createLogger } from './lib/logger'
import { devSurfacesEnabled } from './lib/dev-surfaces'

const logger = createLogger('app')

const app = new Hono<AppEnv>()

// --- Global error handler ---
app.onError((err, c) => {
  if (err instanceof ServiceError) {
    return c.json(serviceErrorBody(err), err.status as 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429 | 500)
  }
  // Log full error server-side — NEVER expose internals to clients.
  // Route through the logger's Error-unwrapping path so stack inclusion
  // respects the stripStacks/LOG_STACKS control instead of bypassing it
  // via an explicit `stack` extra field.
  logger.error('Unhandled error', err, { path: c.req.path })
  return c.json({ error: 'Internal server error' }, 500)
})

// --- API routes: CORS on all /api/* ---
const api = new Hono<AppEnv>()

// Request ID middleware — first in chain for full correlation coverage
api.use('*', requestId)
api.use('*', requestLogger)
// Every response is checked against the schema its route declared (#2118) —
// the schema the mobile clients are generated from. See openapi/declared-responses.ts.
api.use('*', enforceDeclaredResponses())

// HTTP metrics middleware — records request duration and counts for Prometheus
api.use('*', async (c, next) => {
  const t0 = performance.now()
  await next()
  const durationSec = (performance.now() - t0) / 1000
  const method = c.req.method
  // Normalize path: strip query params and collapse IDs for cardinality control
  // A generated-speech path names its own text (one per CAPTCHA), so it is one route.
  const path = c.req.path
    .replace(/\/ivr-speech\/.*$/, '/ivr-speech/:clip')
    .replace(/\/[0-9a-f-]{8,}(\/|$)/gi, '/:id$1')
  recordHttpRequest(method, path, c.res.status, durationSec)
})

// Health check — before CORS middleware (internal probes only, no external access needed)
api.route('/health', healthRoutes)
api.route('/metrics', metricsRoutes)

api.use('*', cors)

// Security headers — defense-in-depth for all API responses
api.use('*', async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('Cross-Origin-Opener-Policy', 'same-origin')
})

api.use('*', apiVersion)

// Dev route guard — see lib/dev-surfaces.ts for the three factors that must all
// hold (environment allowlist, DEV_ROUTES_ENABLED, and a strong shared secret
// on anything but a developer's own machine). H04.
const devGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (!devSurfacesEnabled(c.env)) {
    return c.json({ error: 'Not Found' }, 404)
  }
  return next()
})
api.use('/test-*', devGuard)
// The dev surface can now be reached on a staging target, so the shared secret
// is guessable in principle. Throttle the GUESSING, not the harness: a caller
// that already presents the right secret is the test runner and makes hundreds
// of /test-* calls per run, so a cap on those would make the suite unrunnable —
// which is how a security control becomes a reason to turn the control off.
//
// Plain `rateLimit('webhook')` is enough to say both of those things, because
// the exemption for a secret-carrying request now lives INSIDE the middleware
// (middleware/rate-limit.ts, via devSurfaceRequestAuthorized) — the suite's
// ordinary API calls need it too, not just its /test-* calls. This used to be a
// wrapper here that short-circuited on the secret before delegating; that line
// would now be an exact duplicate of the middleware's own check, so the wrapper
// is gone rather than kept as a second copy that can drift. The behaviour it
// specified is pinned by tests, not by its existence:
// `__tests__/unit/dev-surface-rate-limit-bypass.test.ts` asserts that a
// secret-less and a wrong-secret /test-* request are still counted, and that a
// correct-secret one is not.
//
// `webhook` (300/min per IP) rather than `strict` (5/min) for the probes: the
// suite itself asserts the refusal path, calling /test-reset with no secret and
// with a wrong one (packages/test-specs/features/security/*.feature), and a
// 5/min bucket turns those deliberate 404s into 429s on exactly the deployed
// target this change exists to enable. 300/min against a secret of at least
// MIN_DEPLOYED_SECRET_LENGTH characters — `openssl rand -hex 32`, 128 bits — is
// no weaker in any practical sense; the length minimum, enforced both at
// startup (lib/config.ts) and at the gate (lib/dev-surfaces.ts), is the control
// that actually bounds guessing.
api.use('/test-*', rateLimit('webhook'))

// --- Rate limiting (H03) — applied per-tier before route handlers ---
// Strict tier: auth endpoints (by IP, 5 req/min). Provisioning is deliberately
// NOT mounted here: its routes carry their own tiers (create: strict, poll:
// poll, payload: write) because a link flow's two devices usually share one
// NAT IP, and a second strict mount here also double-counted every provision
// request against the same `strict:<ip>` bucket as the route-level limiter
// (#1789).
api.use('/auth/*', rateLimit('strict'))
api.use('/webauthn/*', rateLimit('strict'))
api.use('/invites/*', rateLimit('strict'))
api.use('/recovery-group/*', rateLimit('strict'))

// Webhook tier: provider callbacks (by IP, 300 req/min)
api.use('/telephony/*', rateLimit('webhook'))
api.use('/messaging/*', rateLimit('webhook'))

// Public routes (no auth)
api.route('/config', configRoutes)
api.route('/', devRoutes)
api.route('/', incidentsDevRoutes)
api.route('/auth', authRoutes)
api.route('/webauthn', webauthnRoutes)
api.route('/invites', invitesRoutes)

// Device provisioning (mixed auth — room creation is public, payload submission is authenticated)
api.route('/provision', provisioningRoutes)

// Recovery group — unauthenticated endpoints (initiate + verify)
api.route('/recovery-group', recoveryGroupRoutes.public)

// Telephony webhooks (validated by Twilio signature, not our auth)
api.route('/telephony', telephonyRoutes)

// Messaging webhooks (each adapter validates its own signature)
api.route('/messaging', messagingRoutes)

// Public preferences endpoint (no auth, token-validated)
api.get('/messaging/preferences', async (c) => {
  const token = c.req.query('token')
  if (!token) return c.json({ error: 'Token required' }, 400)
  const services = c.get('services')
  const result = await services.blasts.validatePreferenceToken(token)
  return c.json(result)
})

api.patch('/messaging/preferences', async (c) => {
  const token = c.req.query('token')
  if (!token) return c.json({ error: 'Token required' }, 400)
  const services = c.get('services')
  let body: Record<string, unknown>
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const result = await services.blasts.updatePreferences(token, body as { language?: string; status?: 'active' | 'paused' | 'unsubscribed'; tags?: string[] })
  return c.json(result)
})

// Client-reported security events (unauthenticated — cert pin failures precede login).
// Only POST is registered here; GET /security-events falls through to the authenticated router.
api.route('/security-events', publicSecurityEventsRoutes)

// Public IVR media: what a telephony provider fetches during a call —
// operator-uploaded prompts and generated speech — through signed URLs only.
api.use('/ivr-audio/*', rateLimit('webhook'))
api.use('/ivr-speech/*', rateLimit('webhook'))
api.route('/', ivrMediaRoutes)

// Authenticated routes
//
// A router whose rows belong to a hub is mounted ONLY under /hubs/:hubId, and
// guards itself with `hubOnly` (lib/hub-scope.ts) so a stray unscoped mount
// fails closed. Mounting one router both here and on `hubScoped` makes "no hub
// id" mean "every hub" to its services, and lets a global role grant across
// every hub what it grants inside none (#2395). `__tests__/unit/app-mounts.test.ts`
// fails on any handler served both inside and outside a hub that is not in its
// reviewed ledger.
const authenticated = new Hono<AppEnv>()
authenticated.use('*', auth)
// Default rate limiting: GET/HEAD/OPTIONS → read tier, mutations → write tier (H03)
authenticated.use('*', async (c, next) => {
  const method = c.req.method
  const tier = (method === 'GET' || method === 'HEAD' || method === 'OPTIONS')
    ? 'read' as const : 'write' as const
  return rateLimit(tier)(c, next)
})
authenticated.route('/users', usersRoutes)
authenticated.route('/volunteers', usersRoutes)
authenticated.route('/identity', identityRoutes)
// No unscoped /bans: a hub's ban list is only under /hubs/:hubId/bans, and the
// platform list is /admin/bans. A missing hub never meant "platform" (#2463).
authenticated.route('/settings/cms', entitySchemaRoutes)
authenticated.route('/settings', settingsRoutes)
authenticated.route('/telephony', webrtcRoutes)
// No unscoped /conversations: a conversation belongs to a hub, and the router
// refuses requests outside /hubs/:hubId (#2381).
authenticated.route('/setup', setupRoutes)
authenticated.route('/hubs', hubRoutes)
authenticated.route('/blasts', blastsRoutes)
authenticated.route('/devices', devicesRoutes)
authenticated.route('/sessions', sessionRoutes)
authenticated.route('/security-events', securityEventsRoutes)
authenticated.route('/admin/security-events', adminSecurityEventsRoutes)
// The platform audit chain. A hub's chain is only under /hubs/:hubId/audit (#2395).
authenticated.route('/admin/audit', platformAuditRoutes)
authenticated.route('/account', accountRoutes)
authenticated.route('/admin/devices', adminDevicesRoutes)
authenticated.route('/directory', contactsV2Routes)
authenticated.route('/admin/events', eventsAdminRouter)
authenticated.route('/system', systemRoutes)
authenticated.route('/geocoding', geocodingRoutes)
authenticated.route('/analytics', analyticsRoutes)
// Phase 6: per-user sigchain (mounted at /users/:targetPubkey/sigchain via nested router)
authenticated.route('/users/:targetPubkey/sigchain', sigchainRoutes)
// Phase 6: PUK envelope distribution and retrieval
authenticated.route('/puk', pukRoutes)
authenticated.route('/messaging/signal', signalRoutes)
authenticated.route('/firehose', firehoseRoutes)
authenticated.route('/signal-notification', signalNotificationRoutes)
authenticated.route('/provider-setup', providerSetupRoutes)
authenticated.route('/provider-templates', providerTemplatesRoutes)
authenticated.route('/erasure', erasureRoutes)
// Incidents that belong to no hub. Under /admin, not /incidents: a hub's incidents are only
// under /hubs/:hubId/incidents, and an unscoped /incidents/* mount is the #2395 shape.
authenticated.route('/admin/incidents', platformIncidentsRoutes)
authenticated.route('/admin/bans', platformBansRoutes)
authenticated.route('/retention', retentionRoutes)
authenticated.route('/settings/platform', platformSettingsRoutes)
authenticated.route('/recovery-group', recoveryGroupRoutes.authenticated)

// Hub-scoped authenticated routes
const hubScoped = new Hono<AppEnv>()
hubScoped.use('*', hubContext)
hubScoped.route('/users', usersRoutes)
hubScoped.route('/volunteers', usersRoutes)
hubScoped.route('/identity', identityRoutes)
// Hub authority chain (#2963): read forward, append one signed link
hubScoped.route('/chain', hubChainRoutes)
// Format-2 grants, epochs and header re-wrap (#2961)
hubScoped.route('/keys', groupKeysRoutes)
hubScoped.route('/shifts', shiftsRoutes)
hubScoped.route('/bans', bansRoutes)
hubScoped.route('/notes', notesRoutes)
hubScoped.route('/calls', callsRoutes)
hubScoped.route('/audit', auditRoutes)
hubScoped.route('/conversations', conversationsRoutes)
hubScoped.route('/uploads', uploadsRoutes)
hubScoped.route('/files', sealedFilesRoutes)
hubScoped.route('/files', filesRoutes)
hubScoped.route('/reports', reportsRoutes)
hubScoped.route('/blasts', blastsRoutes)
hubScoped.route('/contacts', contactsRoutes)
hubScoped.route('/directory', contactsV2Routes)
hubScoped.route('/records', recordsRoutes)
hubScoped.route('/events', eventsRoutes)
// The hub-mounted settings routers carry only what a hub has its own value of;
// deployment-wide settings exist solely on the unscoped mount above (#2367).
hubScoped.route('/settings/cms', hubEntitySchemaRoutes)
hubScoped.route('/settings', hubSettingsRoutes)
hubScoped.route('/analytics', analyticsRoutes)
hubScoped.route('/messaging/signal', signalRoutes)
hubScoped.route('/provider-setup', providerSetupRoutes)
hubScoped.route('/retention', retentionRoutes)
hubScoped.route('/erasure', erasureRoutes)
hubScoped.route('/', evidenceRoutes)
// Phase 6: MLS handshake message routing (hub-scoped)
hubScoped.route('/mls', mlsRoutes)
hubScoped.route('/firehose', firehoseRoutes)
hubScoped.route('/onboard', hubOnboardRoutes)
hubScoped.route('/ring-groups', ringGroupsRoutes)
hubScoped.route('/teams', teamsRoutes)
hubScoped.route('/tags', tagsRoutes)
hubScoped.route('/incidents', incidentsRoutes)
hubScoped.route('/simulated-telephony', simulatedTelephonyRoutes)
hubScoped.route('/simulated-messaging', simulatedMessagingRoutes)

authenticated.route('/hubs/:hubId', hubScoped)

// OpenAPI spec + Scalar interactive docs — restricted to non-production (L3)
const openAPIGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (c.env.ENVIRONMENT === 'production') {
    return c.json({ error: 'Not Found' }, 404)
  }
  return next()
})
api.get('/openapi.json', openAPIGuard, openAPIRouteHandler(api, openAPIConfig))
api.get('/docs', openAPIGuard, Scalar({ url: '/api/openapi.json' }))

api.route('/', authenticated)

// Mount API under /api
app.route('/api', api)

// The page an https invite link opens in a browser (#2385). Mounted before the
// catch-all, outside /api: it is unbranded and carries no API middleware.
app.route('/onboarding', invitePageRoutes)

// What the SIP edge pulls from the app (#3240): internal network only. Outside
// /api, so no public API path reaches it and the reverse proxy can refuse the
// whole prefix; it carries its own bearer token and no API middleware.
app.route('/internal/sip-edge', sipEdgeRoutes)

// Catch-all — no web frontend served here (Tauri desktop embeds its own)
app.all('*', (c) => c.json({ error: 'Not Found' }, 404))

// Capture every route's declared response schemas now, while the spec still
// holds them: generating /api/openapi.json replaces them in place (#2118).
registerDeclaredResponses(app)

export default app
