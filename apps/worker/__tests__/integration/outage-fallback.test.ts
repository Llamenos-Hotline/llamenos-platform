/**
 * #2170 — while the origin's database is down, a caller still hears the hub's
 * prompt, from a host that holds nothing.
 *
 * Before this, nothing answered a caller when the app could not: the provider
 * fell back to its own generic error. This takes a hub's PostgreSQL away
 * mid-test, on a real database with the real migrations, and asserts both halves:
 *
 *   - the origin's own webhook is dead (`/api/telephony/incoming` → 5xx, the
 *     "application error" a caller would otherwise hear), and
 *   - the document the provider's fallback URL names — exported BEFORE the
 *     outage, served by a host that has no database and no secret — plays the
 *     hub's enabled languages, and is byte-identical to what it was while the
 *     origin was healthy.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database. It
 * only ever takes down the database it created.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import postgres from 'postgres'
import { getPrompt } from '@shared/voice-prompts'
import type { AppEnv } from '../../types'
import type { TelephonyAdapter } from '../../telephony/adapter'
import { insertHubFounder } from '../helpers/hub-founder'
import { requireDatabaseUrl } from '../helpers/database-url'
import { fixtureCredential } from '../helpers/fixture-credential'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
vi.mock('../../lib/service-factories')
vi.mock('../../services/webhook-replay', () => ({ checkWebhookReplay: vi.fn(async () => true) }))
vi.mock('../../db', () => ({ getDb: vi.fn(() => ({})) }))
import { freshHubDb } from './hub-shred-helpers'
import { createServices, type Services } from '../../services'
import { getHubTelephonyFromService, getTelephonyFromService, resolveHubTelephony } from '../../lib/service-factories'
import { registerAllProviders } from '../../services/provider-setup'
import { buildFallbackUrl } from '../../lib/outage-fallback'

const fresh = freshHubDb('outage_fallback')
const HUB = 'hub-outage-2170'
const HOTLINE = '+15552170000'
const TWILIO = { accountSid: fixtureCredential('ACreal'), authToken: fixtureCredential('twilio-token') }

let services: Services
let exportDir: string
let fallbackHost: Server
let fallbackOrigin: string
let dbName: string
/** What the fallback host was asked, to prove it was never given a way back to the origin. */
const fallbackRequests: Array<{ method: string; url: string }> = []

function fakeProvider(): TelephonyAdapter {
  return {
    validateWebhook: vi.fn(async () => true),
    webhookReplayKey: vi.fn(async (request: Request) => `${request.url}\n${await request.clone().text()}`),
    parseIncomingWebhook: vi.fn(async (request: Request) => {
      const form = new URLSearchParams(await request.clone().text())
      return { callSid: form.get('CallSid') ?? '', callerNumber: form.get('From') ?? '', calledNumber: form.get('To') ?? undefined }
    }),
    rejectCall: vi.fn(() => ({ contentType: 'text/xml', body: '<Response><Reject/></Response>' })),
    handleLanguageMenu: vi.fn(async () => ({ contentType: 'text/xml', body: '<Response><Gather/></Response>' })),
    providerAccountId: () => 'fake:account',
  } as unknown as TelephonyAdapter
}

async function originIncoming(): Promise<Response> {
  const adapter = fakeProvider()
  vi.mocked(getTelephonyFromService).mockResolvedValue(adapter)
  vi.mocked(getHubTelephonyFromService).mockResolvedValue(adapter)
  vi.mocked(resolveHubTelephony).mockResolvedValue({ adapter, source: 'hub', provider: 'twilio' })
  const { default: telephony } = await import('../../routes/telephony')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/api/telephony', telephony)
  return app.request('/api/telephony/incoming', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ CallSid: 'CA-outage-1', From: '+15550109999', To: HOTLINE }).toString(),
  }, { ENVIRONMENT: 'test', HMAC_SECRET: 'a'.repeat(64), SERVER_KEK: 'c'.repeat(64), BAN_HASH_KEY: 'b'.repeat(64) })
}

/** The relay's copy of the export directory, served as static files with no logic, no database and no credential. */
async function startFallbackHost(root: string): Promise<{ server: Server; origin: string }> {
  const server = createServer(async (req, res) => {
    fallbackRequests.push({ method: req.method ?? '', url: req.url ?? '' })
    // Any method: providers POST to a fallback URL.
    const path = new URL(req.url ?? '/', 'http://fallback.invalid').pathname
    const body = await readFile(join(root, path), 'utf8').catch(() => null)
    if (body === null || path.includes('..')) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'application/xml', Connection: 'close' }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return { server, origin: `http://127.0.0.1:${port}` }
}

beforeAll(async () => {
  await fresh.setup()
  registerAllProviders()
  exportDir = await mkdtemp(join(tmpdir(), 'outage-2170-'))
  services = createServices(fresh.db, {
    hmacSecret: 'a'.repeat(64),
    serverKek: 'c'.repeat(64),
    env: { ENVIRONMENT: 'test', OUTAGE_EXPORT_DIR: exportDir },
  })
  services.incidents.setNotifier({ async relay() {}, async interrupt() {} })
  dbName = (await fresh.raw`select current_database() as name`)[0]!.name as string
  ;({ server: fallbackHost, origin: fallbackOrigin } = await startFallbackHost(exportDir))
}, 180_000)

afterAll(async () => {
  // The database is brought back first: the client's pool cannot be closed cleanly against one that refuses connections.
  await setDatabaseReachable(true)
  fallbackHost?.close()
  fallbackHost?.closeAllConnections()
  await rm(exportDir, { recursive: true, force: true })
  // Connections the outage killed can leave queries the pool waits on forever; give it a bounded moment, then drop it.
  await fresh.raw.end({ timeout: 5 })
  await fresh.teardown()
}, 60_000)

/**
 * Refuse every connection to the database and drop the ones that exist — what a
 * crashed or restarting database looks like to the app — or let them back in.
 */
async function setDatabaseReachable(reachable: boolean): Promise<void> {
  if (!dbName) return
  const admin = postgres(requireDatabaseUrl(), { max: 1 })
  try {
    await admin.unsafe(`ALTER DATABASE ${dbName} ALLOW_CONNECTIONS ${reachable}`)
    if (!reachable) {
      await admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${dbName} and pid <> pg_backend_pid()`
    }
  } finally {
    await admin.end()
  }
}

describe('a caller during a database outage (#2170)', () => {
  it('hears the hub’s prompt in each enabled language from the fallback host, while the origin answers 5xx', async () => {
    await services.hubs.createHubWithoutChain({
      id: HUB, name: 'Outage hub', slug: HUB, status: 'active', phoneNumber: HOTLINE,
      createdBy: 'integration-test', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as never, await insertHubFounder(fresh.db))
    await services.providerSetup.configure('twilio', TWILIO, HUB, HOTLINE, undefined, 'platform')
    await services.ivrSettings.updateIvrLanguages({ enabledLanguages: ['es', 'en'] }, HUB)

    // Healthy: the origin answers, and the export — written ahead of any outage — is on disk.
    expect((await originIncoming()).status).toBe(200)
    const exported = await services.outageFallback.exportAll()
    expect(exported.written).toContain(HUB)
    const url = buildFallbackUrl(fallbackOrigin, HUB, 'twilio')!
    expect(new URL(url).pathname).toBe(`/outage/${HUB}/answer.xml`)
    const healthy = await (await fetch(url, { method: 'POST', body: new URLSearchParams({ From: '+15550109999' }) })).text()

    await setDatabaseReachable(false)

    // The origin is dead: this is what the provider turns into its own "application error".
    const origin = await originIncoming()
    expect(origin.status).toBeGreaterThanOrEqual(500)
    await expect(services.ivrSettings.getIvrLanguages(HUB)).rejects.toThrow()

    // The fallback host has no database to lose.
    fallbackRequests.length = 0
    const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ From: '+15550109999', To: HOTLINE, CallSid: 'CA-outage-1' }) })
    expect(res.status).toBe(200)
    const doc = await res.text()
    expect(doc).toBe(healthy)

    // Spanish first (the hub's order), then English, then the line is released.
    const es = getPrompt('unavailableMessage', 'es')
    const en = getPrompt('unavailableMessage', 'en')
    expect(doc).toContain(`<Say language="es-MX">${es}</Say><Say language="en-US">${en}</Say><Hangup/>`)
    expect(doc.indexOf(es)).toBeLessThan(doc.indexOf(en))
    // The caller's number went to the host as a POST body, never in the request line it would log.
    expect(fallbackRequests).toEqual([{ method: 'POST', url: `/outage/${HUB}/answer.xml` }])
  })

  it('exports nothing a relay must keep secret: no credential, number, or caller data on disk', async () => {
    const files: string[] = []
    for (const entry of await readdir(join(exportDir, 'outage'), { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(join(entry.parentPath, entry.name))
    }
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const content = await readFile(file, 'utf8')
      for (const secret of [TWILIO.authToken, 'ACreal', HOTLINE, '+15550109999', 'http']) {
        expect(content, file).not.toContain(secret)
      }
    }
  })
})
