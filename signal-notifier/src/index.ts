import { Hono } from 'hono'
import { IdentifierStore } from './store'
import { buildRoutes, type AuthConfig } from './routes'
import { AuditLogger } from './audit'
import { createConnection } from './db/connection'
import { migrate } from './db/migrate'
import { signalContacts } from './db/schema'
import type { BridgeConfig } from './signal-client'
import { TrustedProxies } from './client-address'
import { buildHealthRoute } from './health'
import { legacyNamesNotice, legacyNamesSet, loadConfig, type NotifierConfig } from './config'
import { sql } from 'drizzle-orm'

// A legacy name is reported whether or not the main token is set (#3514). Warn, do not
// refuse: a boot failure mid-upgrade takes every notification down to flag one stale
// rotation slot, and the restart loop that follows hides the message under noise.
const legacyNames = legacyNamesSet(process.env)
if (legacyNames.length > 0) {
  console.warn(`[signal-notifier] WARNING: ${legacyNamesNotice(legacyNames)}`)
}
let config: NotifierConfig
try {
  config = loadConfig(process.env)
} catch (err) {
  console.error(`[signal-notifier] ${err instanceof Error ? err.message : 'invalid configuration'}`)
  process.exit(1)
}
const { port, apiKey, tokenSecret, databaseUrl, bridgeUrl, bridgeApiKey, registeredNumber } = config

if (!registeredNumber) {
  console.warn('[signal-notifier] SIGNAL_REGISTERED_NUMBER not set — notifications will fail')
}

const { sql: pgClient, db } = createConnection(databaseUrl)

const store = new IdentifierStore(db, config.atRestSecret, config.atRestSecretPrevious)
const audit = new AuditLogger(db)

const authConfig: AuthConfig = { apiKey, apiKeyPrevious: config.apiKeyPrevious }
const bridgeCfg: BridgeConfig = { bridgeUrl, bridgeApiKey, registeredNumber }

const app = new Hono()

// Health check — verifies PostgreSQL connectivity; does not expose operational metrics or error text
app.route('/', buildHealthRoute(() => db.select({ n: sql<number>`1` }).from(signalContacts).limit(0)))

// Notifier endpoints
const notifierRoutes = buildRoutes(authConfig, tokenSecret, store, bridgeCfg, audit, undefined, new TrustedProxies(config.trustedProxies, config.trustedProxyHeader))
app.route('/api', notifierRoutes)

/** Max time to wait for in-flight requests before closing their connections anyway. */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000

/**
 * Graceful shutdown: stop accepting, let in-flight requests (e.g. a Signal send)
 * finish within a bound, then close the PostgreSQL pool. Without this, SIGTERM
 * from a deploy hard-kills requests mid-send.
 */
let stopSweeps: Array<() => void> = []

function registerShutdownHandlers(server: ReturnType<typeof Bun.serve>): void {
  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[signal-notifier] ${signal} received — draining...`)

    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<'timeout'>((resolve) => {
      drainTimer = setTimeout(() => resolve('timeout'), SHUTDOWN_DRAIN_TIMEOUT_MS)
    })
    const outcome = await Promise.race([server.stop().then(() => 'drained' as const), timedOut])
    clearTimeout(drainTimer)
    if (outcome === 'timeout') {
      console.warn('[signal-notifier] Drain timed out — closing remaining connections')
      await server.stop(true)
    }

    for (const stop of stopSweeps) stop()
    try {
      await pgClient.end({ timeout: 5 })
    } catch (err) {
      console.error('[signal-notifier] Error closing database pool:', err)
    }
    console.log('[signal-notifier] stopped')
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

// Run migration first, then start server — prevents health check from querying
// tables that don't exist yet (race condition if server started before migration).
migrate(pgClient)
  .then(async () => {
    await store.assertReadable()
    const deleted = await store.deleteNonUsernames()
    if (deleted > 0) console.log(`[signal-notifier] deleted ${deleted} contact(s) that were not a Signal username`)
    if (config.atRestSecretPrevious) {
      const { rotated, unreadable } = await store.rotate()
      console.log(`[signal-notifier] at-rest rotation: ${rotated} re-encrypted, ${unreadable} unreadable`)
    }
    stopSweeps = [audit.startSweep(), store.startSweep()]
    console.log(`[signal-notifier] tables ready, starting on port ${port}`)
    const server = Bun.serve({ port, fetch: app.fetch })
    console.log(`[signal-notifier] listening on port ${port}`)
    registerShutdownHandlers(server)
  })
  .catch((err) => {
    console.error('[signal-notifier] startup failed:', err)
    process.exit(1)
  })
