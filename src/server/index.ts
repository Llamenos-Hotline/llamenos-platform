/**
 * Bun server entry point.
 * Runs the Hono worker app as a pure API server using Bun's native HTTP.
 *
 * The frontend is served by Tauri's webview — this server handles
 * only API routes. Real-time events use the WebSocket relay.
 */
import 'reflect-metadata' // Required by @peculiar/x509 → tsyringe (transitive dep of @simplewebauthn/server)
import { Hono } from 'hono'
import { createDatabase, closeDb, getDb, schema } from '../../apps/worker/db'
import { eq, count } from 'drizzle-orm'
import { cleanupExpiredNonces } from '../../apps/worker/services/webhook-replay'
import { createServices, schedulerServiceDeps, type Services } from '../../apps/worker/services'
import { warnOnUnroutableHubs } from '../../apps/worker/services/routing-readiness'
import { IncidentDelivery } from '../../apps/worker/services/incidents-delivery'
import { createBlobStorage } from '../../apps/worker/lib/blob-storage'
import { createTranscriptionService } from '../../apps/worker/lib/transcription-client'
import { validateConfig, readSecretFile } from '../../apps/worker/lib/config'
import { banKeyFingerprint } from '../../apps/worker/lib/crypto'
import { CHANGED_SECRET_CONSEQUENCE, recordServerSecrets } from '../../apps/worker/services/server-secret-checks'
import { getHubTelephonyFromService, getMessagingAdapterFromService } from '../../apps/worker/lib/service-factories'
import { publishEvent, setEventOutbox, drainOutbox, cleanupOutbox } from '../../apps/worker/lib/ws-events'
import {
  initConnectionManager,
  getConnectionManager,
  WS_CLOSE_SERVER_SHUTDOWN,
  WS_CLOSE_REASON_SERVER_SHUTDOWN,
} from '../../apps/worker/lib/ws-manager'
import { EventOutbox } from '../../apps/worker/lib/event-outbox'
import { deriveServerKeypair } from '../../apps/worker/lib/server-identity'
import { createWsHandler, createConnectionData } from '../../apps/worker/routes/ws'
import { activeMemberHubIds } from '../../apps/worker/lib/member-hubs'
import { bindSocketAddress } from '../../apps/worker/lib/client-ip'
import type { WsConnectionData } from '../../apps/worker/routes/ws'
import type { AppEnv } from '../../apps/worker/types/infra'
import { KIND_BLAST_PROGRESS, KIND_BLAST_STATUS } from '../../packages/shared/event-kinds'
import type { MessagingChannelType } from '../../packages/shared/types'
import type { Env } from '../../apps/worker/types/infra'
import fs from 'node:fs'
import { ed25519AuthPubkey, hpkeRecipientPubkey } from '@worker/lib/hpke-recipient'

console.log('[llamenos] Starting Bun server...')

// Validate required env vars before initializing any services.
validateConfig()

// --- Read secrets ---
function readSecret(name: string, envKey?: string): string {
  const filePath = `/run/secrets/${name}`
  try {
    return fs.readFileSync(filePath, 'utf-8').trim()
  } catch {
    const key = envKey || name.toUpperCase().replace(/-/g, '_')
    return process.env[key] || ''
  }
}

// --- Initialize database ---
const databaseUrl = process.env.DATABASE_URL!
const db = createDatabase(databaseUrl)
console.log('[llamenos] Database initialized')

// --- Read secrets ---
// One role per secret (D6): hmacSecret only hashes, serverKek only encrypts data
// the server must read back, and banHashKey / messagingHashKey (file-only —
// validateConfig refuses them in the environment) key the ban-list and the
// messaging-thread hashes, each its own key.
const hmacSecret = readSecret('hmac-secret', 'HMAC_SECRET')
const serverKek = readSecret('server-kek', 'SERVER_KEK')
const banHashKey = readSecretFile('ban-hash-key') ?? ''
const messagingHashKey = readSecretFile('messaging-hash-key') ?? ''
const serverSecret = readSecret('server-secret', 'SERVER_SECRET')
const firehoseSealKey = readSecret('firehose-agent-seal-key', 'FIREHOSE_AGENT_SEAL_KEY') || undefined

// --- Create services ---
// ONE name for the sidecar's address as well (#3395): SIGNAL_NOTIFIER_URL. The old
// NOTIFIER_URL is not read, but a deployment still setting it is told so, because without
// the rename the app would silently have nowhere to send Signal traffic.
const notifierUrl = process.env.SIGNAL_NOTIFIER_URL || ''
if (!notifierUrl && process.env.NOTIFIER_URL) {
  console.warn('[llamenos] NOTIFIER_URL is set but no longer read: rename it to SIGNAL_NOTIFIER_URL')
}
// ONE name for the credential end to end (#3340): the sidecar, both compose files and the
// Ansible worker .env all use SIGNAL_NOTIFIER_BEARER_TOKEN. The old NOTIFIER_API_KEY is not
// read — no fallback, no default — but a deployment still setting it is told so here, once,
// because without the rename its Signal calls would silently send an empty credential.
const notifierBearerToken = readSecret('signal-notifier-bearer-token', 'SIGNAL_NOTIFIER_BEARER_TOKEN')
if (!notifierBearerToken && process.env.NOTIFIER_API_KEY) {
  console.warn('[llamenos] NOTIFIER_API_KEY is set but no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN')
}
// notifierTokenSecret has no fallback to another secret: it is the key the
// sidecar verifies registration tokens with, and it has exactly that one role.
// Unset means no tokens can be issued (UserNotificationsService refuses), never
// tokens signed with another secret or with an empty key.
const notifierTokenSecret = readSecret('notifier-token-secret', 'NOTIFIER_TOKEN_SECRET')
// One object-store binding for both the services and the request env: the hub
// shred deletes file envelope mirrors through it, and call recordings are kept
// in it (#2309) — so the services must hold the same store the routes write to.
const blobStorage = createBlobStorage()
const services: Services = createServices(db, {
  blobStorage,
  hmacSecret,
  serverKek,
  firehoseSealKey,
  messagingHashKey,
  notifierUrl,
  notifierApiKey: notifierBearerToken,
  notifierTokenSecret,
  env: {
    ADMIN_PUBKEY: ed25519AuthPubkey(readSecret('admin-pubkey', 'ADMIN_PUBKEY')),
    ADMIN_DECRYPTION_PUBKEY: hpkeRecipientPubkey(process.env.ADMIN_DECRYPTION_PUBKEY),
    SERVER_SECRET: serverSecret || undefined,
    ENVIRONMENT: process.env.ENVIRONMENT || undefined,
    DOMAIN: process.env.DOMAIN || undefined,
    // The dev-surface factors, for services that decide per request whether a
    // caller is the test harness (services/provider-setup/signal-registration.ts).
    // All three are needed: `devSurfaceRequestAuthorized` wants the environment
    // allowlist, the explicit opt-in AND the configured secret — ENVIRONMENT
    // alone is what #1623 replaced.
    DEV_ROUTES_ENABLED: process.env.DEV_ROUTES_ENABLED || undefined,
    DEV_RESET_SECRET: process.env.DEV_RESET_SECRET || undefined,
    E2E_TEST_SECRET: process.env.E2E_TEST_SECRET || undefined,
    SIGNAL_QUEUE_RETENTION_DAYS: process.env.SIGNAL_QUEUE_RETENTION_DAYS || undefined,
    ACTIVE_SHIFT_STALE_AFTER_MINUTES: process.env.ACTIVE_SHIFT_STALE_AFTER_MINUTES || undefined,
    ACTIVE_SHIFT_REAP_INTERVAL_SECONDS: process.env.ACTIVE_SHIFT_REAP_INTERVAL_SECONDS || undefined,
  },
})
console.log('[llamenos] Services initialized')

// --- Seed defaults and the configured admin before anything serves ---
// Settings first: the roles table must be populated before the admin user
// exists, or a request authenticating in between resolves role-super-admin
// against an empty table and is refused (see the ordering note in
// routes/dev.ts test-reset). Both only fill what is missing — except that the
// seeded roles' permissions are reset to this release's templates, each change
// audited and logged — so they are safe on every boot against an existing database. Mode-specific seeding (the
// sample cast, a pre-completed setup) stays with the dev-surface flows that own it.
// A failure here must stop the boot: a server without roles cannot authorise.
await services.settingsBootstrap.ensureInit()
await services.identity.ensurePlatformAdmin()
// Seal any messaging credential an older release stored in the clear (#3031).
if (await services.messagingConfig.sealStoredSecrets()) {
  console.log('[llamenos] Sealed plaintext messaging credentials at rest')
}
// Drop the provider-WebRTC credentials an admin may have saved before in-app audio moved to the SIP edge (#3441).
{
  const stripped = await services.providerSetup.stripRetiredCredentials()
  if (stripped > 0) console.log(`[llamenos] Removed retired provider-WebRTC credentials from ${stripped} provider config(s)`)
}
// Seal the volunteer, device and invitee details an older release stored in the clear (#2181).
{
  const sealed = await services.identity.sealStoredContactDetails()
  if (sealed.users > 0 || sealed.devices > 0 || sealed.invites > 0) {
    console.log(`[llamenos] Sealed the identity details of ${sealed.users} user(s), ${sealed.devices} device(s) and ${sealed.invites} invite(s) at rest`)
  }
}
console.log('[llamenos] Default settings, roles and platform admin ensured')

// --- Ban list vs ban key (#2829) ---
// Ban digests are keyed by BAN_HASH_KEY and cannot be recomputed from anything the server
// keeps. A replaced key (or a changed digest scheme) therefore makes every stored ban match
// no caller. Refuse to serve on a key that is not the one the bans were made under, unless
// the operator names the new key's fingerprint to say the replacement is deliberate; bans
// that stop enforcing are moved to the re-entry list the admin sees, never left looking live.
{
  const banKey = await services.records.reconcileBanKey(
    banKeyFingerprint(banHashKey),
    process.env.BAN_KEY_REPLACED_ACK?.trim() || undefined,
  )
  if (banKey.outcome === 'retired') {
    console.error(
      `[llamenos] SECURITY: ${banKey.count} stored ban(s) no longer enforce (${banKey.cause}). ` +
        'They were moved to the ban lists\' re-entry section: an admin must ban those numbers again.',
    )
  }
}

// --- Which secrets this database's data is made under (#2176) ---
// Recorded so the disaster recovery drill can prove that a backup of the secrets belongs to a
// backup of the data. A change never stops the boot, but it is reported at every one, and the
// drill fails, until the operator restores the original or names the new value's fingerprint.
{
  const { unacknowledged, acknowledged, restored } = await recordServerSecrets(
    db,
    {
      HMAC_SECRET: hmacSecret,
      SERVER_SECRET: serverSecret,
      SERVER_KEK: serverKek,
      MESSAGING_HASH_KEY: messagingHashKey,
    },
    process.env.SERVER_SECRETS_CHANGED_ACK?.split(/[\s,]+/).filter(Boolean),
  )
  for (const { secret, fingerprint } of unacknowledged) {
    console.error(
      `[llamenos] SECURITY: ${secret} is not the value this database's data was made under. ` +
        `${CHANGED_SECRET_CONSEQUENCE[secret]} Restore the original value. If it was replaced on purpose, ` +
        `boot once with SERVER_SECRETS_CHANGED_ACK=${fingerprint} (docs/security/KEK_ROTATION.md). ` +
        'Until then the recovery drill fails.',
    )
  }
  for (const secret of acknowledged) {
    console.warn(`[llamenos] SECURITY: the replacement of ${secret} was acknowledged. ${CHANGED_SECRET_CONSEQUENCE[secret]}`)
  }
  for (const secret of restored) {
    console.warn(
      `[llamenos] SECURITY: ${secret} is the original value again. ` +
        'What was hashed or sealed while the server ran with the other one does not match or open.',
    )
  }
}

// --- Startup: warn if any plaintext (un-encrypted) contacts exist ---
try {
  const [result] = await db
    .select({ count: count() })
    .from(schema.contacts)
    .where(eq(schema.contacts.needsReencryption, true))
  const plaintextCount = result?.count ?? 0
  if (plaintextCount > 0) {
    console.warn(
      `[llamenos] SECURITY WARNING: ${plaintextCount} contact(s) flagged as plaintext ` +
        '(needs_reencryption=true). These contacts were stored before E2EE was implemented ' +
        'and must be re-encrypted. Clients will be prompted to re-encrypt on next access.',
    )
  }
} catch (err) {
  console.warn('[llamenos] Could not check for plaintext contacts:', err)
}

// --- Startup: warn about any hub that could not route a call to anybody ---
// A hub with no shift and no fallback group rings nobody, which is the correct
// out-of-the-box state (nobody is enrolled into crisis calls implicitly) but is
// invisible: readiness passes, the wizard reports complete, and the first caller
// hears voicemail. Warn while it can still be fixed, not once somebody is on the
// line. A warning only — never a boot failure.
await warnOnUnroutableHubs(services)

const env: Record<string, unknown> = {
  // The only place a raw env string becomes a typed key. Past this point the
  // Ed25519 identity key and the X25519 HPKE recipient are different types and
  // cannot be substituted for one another (apps/worker/lib/hpke-recipient.ts).
  ADMIN_PUBKEY: ed25519AuthPubkey(readSecret('admin-pubkey', 'ADMIN_PUBKEY')),
  ADMIN_DECRYPTION_PUBKEY: hpkeRecipientPubkey(process.env.ADMIN_DECRYPTION_PUBKEY),
  HMAC_SECRET: hmacSecret,
  SERVER_KEK: serverKek,
  BAN_HASH_KEY: banHashKey,
  MESSAGING_HASH_KEY: messagingHashKey,
  HOTLINE_NAME: process.env.HOTLINE_NAME || 'Hotline',
  ENVIRONMENT: process.env.ENVIRONMENT || 'production',
  TWILIO_ACCOUNT_SID: readSecret('twilio-account-sid', 'TWILIO_ACCOUNT_SID'),
  TWILIO_AUTH_TOKEN: readSecret('twilio-auth-token', 'TWILIO_AUTH_TOKEN'),
  TWILIO_PHONE_NUMBER: process.env.TWILIO_PHONE_NUMBER || '',
  AI: createTranscriptionService(),
  BLOB_STORAGE: blobStorage,
  STORAGE_ENDPOINT: process.env.STORAGE_ENDPOINT || undefined,
  SERVER_SECRET: serverSecret || undefined,
  GLITCHTIP_DSN: process.env.GLITCHTIP_DSN || undefined,
  // The invite page's download link — apps/worker/routes/invite-page.ts.
  // validateConfig() has already refused a malformed value.
  APP_DOWNLOAD_URL: process.env.APP_DOWNLOAD_URL || undefined,
  // Served as `defaultPhoneCountry` in GET /api/config (routes/config.ts, #3563).
  DEFAULT_PHONE_COUNTRY: process.env.DEFAULT_PHONE_COUNTRY || undefined,
  DEV_RESET_SECRET: process.env.DEV_RESET_SECRET || undefined,
  E2E_TEST_SECRET: process.env.E2E_TEST_SECRET || undefined,
  DEV_ROUTES_ENABLED: process.env.DEV_ROUTES_ENABLED || undefined,
  DEV_AUTH_BYPASS: process.env.DEV_AUTH_BYPASS || undefined,
  DOMAIN: process.env.DOMAIN || undefined,
  WEBHOOK_BASE_URL: process.env.WEBHOOK_BASE_URL || undefined,
  CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS || undefined,
  METRICS_SCRAPE_TOKEN: process.env.METRICS_SCRAPE_TOKEN || undefined,
  SIP_BRIDGE_URL: process.env.SIP_BRIDGE_URL || undefined,
  SIGNAL_NOTIFIER_URL: notifierUrl || undefined,
  SIGNAL_NOTIFIER_BEARER_TOKEN: notifierBearerToken || undefined,
  NOTIFIER_TOKEN_SECRET: notifierTokenSecret || undefined,
  // Per-volunteer SIP registrar — apps/worker/routes/webrtc.ts (/sip-token
  // issuance against our own Asterisk) and telephony/registrar.ts.
  SIP_REGISTRAR_SECRET: process.env.SIP_REGISTRAR_SECRET || undefined,
  TURN_HOST: process.env.TURN_HOST || undefined,
  TURN_SECRET: process.env.TURN_SECRET || undefined,
  // The SIP edge's public TLS trust anchor, handed to clients by /sip-token so
  // they can verify a self-hosted PBX certificate. Read lazily per issuance
  // (registrar.ts caches on mtime), so the edge may write it after the app
  // starts — which it does on a first boot.
  SIP_TLS_CA_FILE: process.env.SIP_TLS_CA_FILE || undefined,
  SIP_TLS_CA_PEM: process.env.SIP_TLS_CA_PEM || undefined,
  FIREHOSE_AGENT_SEAL_KEY: firehoseSealKey,
  // --- Push delivery ---
  // This object IS the request env: anything absent here is permanently
  // undefined to every route, no matter what the deploy writes into the
  // container. These eight were written by the deploy templates and read by
  // the push code, but never bridged, so both push transports were inert on
  // every deployment. `validateConfig()` could not surface it either — it
  // reads process.env directly, so startup reported push as configured while
  // the routes saw nothing. Keep this literal explicit (no ...process.env
  // spread, which would widen what routes can read) and add a key here
  // whenever a route starts reading a new variable.
  //
  // iOS APNs — apps/worker/lib/voip-push.ts:37,76-78,
  //            apps/worker/lib/push-dispatch.ts:82,209-211
  APNS_KEY_P8: process.env.APNS_KEY_P8 || undefined,
  APNS_KEY_ID: process.env.APNS_KEY_ID || undefined,
  APNS_TEAM_ID: process.env.APNS_TEAM_ID || undefined,
  // Android UnifiedPush/ntfy — apps/worker/lib/voip-push.ts:38,115,
  //   apps/worker/lib/push-dispatch.ts:83,143-144,
  //   apps/worker/lib/ntfy-origin.ts:74-79 (device endpoints are accepted only
  //   on these origins, so without NTFY_PUBLIC_URL every device registered on
  //   the public vhost is rejected).
  NTFY_URL: process.env.NTFY_URL || undefined,
  NTFY_AUTH_TOKEN: process.env.NTFY_AUTH_TOKEN || undefined,
  NTFY_PUBLIC_URL: process.env.NTFY_PUBLIC_URL || undefined,
  NTFY_ALLOWED_ORIGINS: process.env.NTFY_ALLOWED_ORIGINS || undefined,
}

// --- Initialize WebSocket relay ---
if (serverSecret) {
  const keypair = deriveServerKeypair(serverSecret)
  initConnectionManager(keypair.secretKey)
  console.log('[llamenos] WebSocket relay initialized (server pubkey:', keypair.pubkeyHex.slice(0, 8) + '...)')
}

// --- Initialize event outbox (persistent delivery queue) ---
const eventOutbox = new EventOutbox(db)
setEventOutbox(eventOutbox)

// Initial drain after 3s — pick up events from previous process life
setTimeout(() => {
  drainOutbox().catch((err) => {
    console.error('[llamenos] Initial outbox drain failed:', err)
  })
}, 3000)

// Periodic drain every 30s and cleanup every 5 min
const outboxDrainTimer = setInterval(() => {
  drainOutbox().catch((err) => {
    console.error('[llamenos] Outbox drain failed:', err)
  })
}, 30_000)

const outboxCleanupTimer = setInterval(() => {
  cleanupOutbox().catch((err) => {
    console.error('[llamenos] Outbox cleanup failed:', err)
  })
}, 300_000)

console.log('[llamenos] Event outbox initialized (drain: 30s, cleanup: 5m)')

// --- Start scheduled task poller with blast delivery worker ---
// `schedulerServiceDeps` supplies every service the background workers
// need, with a type that is required in every field — so an omission here is a
// compile error, not a worker that never runs. It was three workers, silently:
// retention purge and erasure expiry (#1127) and, with `hubShred` missing, the
// hub crypto-shred executor, which left every hub marked for shred fully
// readable past its deadline while the request reported as scheduled (#1566).
const resolveHubTelephony = (hubId: string) =>
  getHubTelephonyFromService(env as unknown as Env, services.providerConfig, hubId)
services.scheduler.start({
  ...schedulerServiceDeps(services),
  // #2297: provider-held caller audio is deleted through the hub's own adapter.
  providerMedia: services.providerRecordings.eraser(resolveHubTelephony),
  // #3510: the stuck-call reaper asks the hub's own adapter whether an in-progress call is still up.
  resolveTelephony: resolveHubTelephony,
  resolveAdapter: async (channel: MessagingChannelType) => {
    try {
      return await getMessagingAdapterFromService(channel, services, services.messagingSuppression)
    } catch {
      return null
    }
  },
  resolveIdentifier: (subscriberId: string) =>
    services.blasts.resolveSubscriberIdentifier(subscriberId),
  // #2341: incident announcements — relay (every member, detail-free), push and
  // Signal (permission holders only) — need the request env, so they are built here.
  incidentNotifier: new IncidentDelivery({
    env: env as unknown as Env,
    identity: services.identity,
    roles: services.roles,
    shifts: services.shifts,
    userNotifications: services.userNotifications,
  }),
  onBlastProgress: (blastId, hubId, stats) => {
    publishEvent(env as unknown as Env, KIND_BLAST_PROGRESS, {
      type: 'blast:progress',
      blastId,
      ...stats,
    }, hubId)
  },
  onBlastStatusChange: (blastId, hubId, status) => {
    publishEvent(env as unknown as Env, KIND_BLAST_STATUS, {
      type: 'blast:status',
      blastId,
      status,
    }, hubId)
  },
})

// --- Periodic webhook nonce cleanup (every 60s) ---
const nonceCleanupTimer = setInterval(async () => {
  try {
    await cleanupExpiredNonces(getDb())
  } catch (e) {
    console.error('[llamenos] Failed to cleanup webhook nonces:', e)
  }
}, 60_000)

// --- Initialize firehose agents (if seal key is configured) ---
if (services.firehoseAgent) {
  services.firehoseAgent.init().catch((err) => {
    console.error('[llamenos] Firehose agent init failed:', err)
  })
  console.log('[llamenos] Firehose agent service initialized')
}

// --- Build Hono app ---
const { default: workerApp } = await import('../../apps/worker/app')

const app = new Hono<AppEnv>()

// Inject env bindings and services into every request
/* eslint-disable @typescript-eslint/no-explicit-any -- Hono context type bridging across module boundaries */
app.use('*', async (c, next) => {
  // Dev server bootstrap: env is built from process.env, not from Hono bindings
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(c as unknown as { env: Record<string, unknown> }).env = env
  c.set('services', services)
  await next()
})
/* eslint-enable @typescript-eslint/no-explicit-any */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
app.route('/', workerApp as unknown as Hono<AppEnv>)
app.all('*', (c) => c.json({ error: 'Not Found' }, 404))

const port = parseInt(process.env.PORT || '3000')

// --- WebSocket handler ---
const wsHandler = createWsHandler()

/** Look up user hub memberships for WS auth */
async function lookupUserHubs(pubkey: string): Promise<{ hubs: string[] } | null> {
  // The relay authenticates by signing key; a revoked device's key is refused
  // at auth and its socket closed at the next revalidation (#3945).
  if (await services.identity.isDeviceKeyRevoked(pubkey)) return null
  const user = await services.identity.getUserInternal(pubkey)
  if (!user || !user.active) return null
  // The same membership rule GET /api/auth/me hands event keys by (#2999).
  const { hubs } = await services.hubs.getHubs()
  const activeHubIds = activeMemberHubIds(user, hubs)
  // Membership is the isolation boundary for relay subscriptions: every event
  // is published to the hub that owns it, so a user may subscribe only to hubs
  // they belong to. There is no catch-all pseudo-hub.
  return { hubs: activeHubIds }
}

const server = Bun.serve<WsConnectionData>({
  port,
  // Disable idle timeout so long-running dev/test operations (e.g. DB reset) can complete.
  // Default Bun HTTP idle timeout is 10s, which kills test-reset before it finishes.
  idleTimeout: 0,
  fetch(req: Request, server: import('bun').Server<WsConnectionData>): Response | Promise<Response> {
    // Handle WebSocket upgrade requests
    const url = new URL(req.url)
    if (url.pathname === '/ws' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const data = createConnectionData(lookupUserHubs)
      const upgraded = server.upgrade(req, { data })
      if (upgraded) return new Response(null, { status: 101 })
      return new Response('WebSocket upgrade failed', { status: 500 })
    }
    // The socket address is the client IP whenever no trusted proxy supplies one
    // (lib/client-ip.ts). `requestIP` is a method of the server, not of the Request.
    bindSocketAddress(req, server)
    return app.fetch(req, server)
  },
  websocket: wsHandler,
})

console.log(`[llamenos] Server running at http://localhost:${port}`)

// --- OpenAPI snapshot in development ---
if (process.env.ENVIRONMENT === 'development') {
  try {
    const { resolve } = await import('path')
    const snapshotPath = resolve(process.cwd(), 'packages/protocol/openapi-snapshot.json')
    const response = await app.fetch(new Request(`http://localhost:${port}/api/openapi.json`))
    const spec = await response.json()
    await Bun.write(snapshotPath, JSON.stringify(spec, null, 2) + '\n')
    console.log('[llamenos] OpenAPI snapshot written')
  } catch (err) {
    console.warn(`[llamenos] Failed to write OpenAPI snapshot: ${err}`)
  }
}

// --- Graceful shutdown ---
/** Max time to wait for in-flight requests before closing their connections anyway. */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 8_000

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  console.log('[llamenos] Shutting down...')

  // 1. Stop background producers so nothing new is queued while draining.
  clearInterval(outboxDrainTimer)
  clearInterval(outboxCleanupTimer)
  clearInterval(nonceCleanupTimer)
  services.firehoseAgent?.shutdown()
  services.scheduler.stop()

  // 2. Stop accepting new connections and tell WebSocket clients this is a deploy
  //    (1001 Going Away), so they reconnect with backoff instead of treating it as
  //    network loss or an auth failure.
  const draining = server.stop()
  const closed = getConnectionManager()?.closeAll(WS_CLOSE_SERVER_SHUTDOWN, WS_CLOSE_REASON_SERVER_SHUTDOWN) ?? 0
  console.log(`[llamenos] Stopped accepting connections; closed ${closed} WebSocket connection(s)`)

  // 3. Wait (bounded) for in-flight requests; force-close whatever is left.
  let drainTimer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    drainTimer = setTimeout(() => resolve('timeout'), SHUTDOWN_DRAIN_TIMEOUT_MS)
  })
  const outcome = await Promise.race([draining.then(() => 'drained' as const), timedOut])
  clearTimeout(drainTimer)
  if (outcome === 'timeout') {
    console.warn(`[llamenos] Drain timed out after ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms — closing remaining connections`)
    await server.stop(true)
  }

  // 4. Only now that no request can still be running a query, close the database.
  await closeDb()
  console.log('[llamenos] Server stopped')
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
