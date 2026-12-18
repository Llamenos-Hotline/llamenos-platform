/**
 * #2195 — what the admin enters in the first-run setup wizard is what comes
 * into force: the hotline's name (the default hub's, the instance's), the quick
 * settings, and the wizard's progress.
 *
 * Real PostgreSQL, the real `/api/setup/*` routes and the real services. The
 * deployment's HOTLINE_NAME is deliberately different from what the admin
 * types, so a route that still reads the environment cannot pass.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { x25519 } from '@noble/curves/ed25519.js'
import type { AppEnv } from '../../types'
import * as schema from '../../db/schema'
import { bytesToHex } from '@shared/encoding'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
vi.mock('../../lib/service-factories')
vi.mock('../../db', () => ({ getDb: vi.fn(() => ({})) }))
vi.mock('../../lib/ws-events', () => ({ publishEvent: vi.fn() }))
import { freshHubDb } from './hub-shred-helpers'
import { createServices, type Services } from '../../services'
import { founding, newFounder, storeUserChain } from '../helpers/founder'

const fresh = freshHubDb('setup_wizard_answers')
const ENV = {
  ENVIRONMENT: 'test',
  HMAC_SECRET: 'a'.repeat(64),
  SERVER_KEK: 'c'.repeat(64),
  HOTLINE_NAME: 'Audit Product',
}
const TYPED_NAME = 'Audit Crisis Line'

let services: Services
const identity = newFounder()
const deviceSecret = x25519.utils.randomSecretKey()

beforeAll(async () => {
  await fresh.setup()
  services = createServices(fresh.db, { hmacSecret: ENV.HMAC_SECRET, serverKek: ENV.SERVER_KEK, env: { ENVIRONMENT: 'test' } })
  await fresh.db.insert(schema.users).values({ pubkey: identity.pubkey, roles: ['role-super-admin'] })
  await fresh.db.insert(schema.devices).values({
    pubkey: identity.pubkey, platform: 'desktop', x25519Pubkey: bytesToHex(x25519.getPublicKey(deviceSecret)),
  })
}, 180_000)
afterAll(fresh.teardown, 60_000)

async function setupApp() {
  const { default: setup } = await import('../../routes/setup')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', identity.pubkey)
    c.set('permissions', ['settings:manage-setup'])
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/api/setup', setup)
  return app
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

describe('the setup wizard puts the admin\'s answers in force (#2195)', () => {
  it('keeps the admin\'s answers and hands them back, then clears them on completion', async () => {
    const app = await setupApp()
    const draft = {
      hotlineName: TYPED_NAME,
      organization: 'Audit Org',
      hubUrl: '',
      language: 'es',
      selectedChannels: ['voice', 'sms'],
      voiceSettings: { queueTimeout: 60, voicemailMaxDuration: 100 },
      messagingSettings: { autoResponse: 'hi', inactivityTimeout: 45, maxConcurrent: 4 },
      reportCategories: ['Incident'],
    }

    const saved = await app.request('/api/setup/state', { ...json({ draft }), method: 'PUT' }, ENV)
    expect(saved.status).toBe(200)

    // A fresh read — the wizard relaunching — gets back exactly what was saved,
    // and the position derived from it: voice and SMS need a provider none has set up.
    const read = await (await app.request('/api/setup/state', {}, ENV)).json() as Record<string, unknown>
    expect(read.setupCompleted).toBe(false)
    expect(read.draft).toEqual(draft)
    expect(read.completedSteps).toEqual(['identity', 'channels'])
    expect(read.nextStep).toBe('providers')
  })

  it('names the hub, the instance and the greeting what the admin typed, and applies the quick settings', async () => {
    const app = await setupApp()
    const head = await storeUserChain(fresh.db, identity)
    const hub = founding(identity, head)

    const res = await app.request('/api/setup/complete', json({
      hotlineName: TYPED_NAME,
      hub,
      settings: {
        queueTimeoutSeconds: 60,
        voicemailMaxSeconds: 100,
        inactivityTimeout: 45,
        maxConcurrentPerUser: 4,
        reportCategories: ['Incident', 'Other'],
      },
      channels: ['voice', 'reports'],
    }), ENV)
    expect(res.status).toBe(200)

    // The hub — what a caller to it hears — carries the typed name, not HOTLINE_NAME.
    const { hubs } = await services.hubs.getHubs()
    expect(hubs).toHaveLength(1)
    expect(hubs[0].name).toBe(TYPED_NAME)
    expect(hubs[0].slug).toBe('audit-crisis-line')
    expect((await services.hubs.getHub(hubs[0].id)).hub.name).toBe(TYPED_NAME)

    // The instance — what the sign-in screen reads.
    expect(await services.setupState.getHotlineName(ENV.HOTLINE_NAME)).toBe(TYPED_NAME)

    // The quick settings are the ones in force, not the defaults (queue 90, voicemail 120).
    expect(await services.callSettings.getCallSettings(hubs[0].id)).toMatchObject({
      queueTimeoutSeconds: 60,
      voicemailMaxSeconds: 100,
    })
    expect(await services.messagingConfig.getMessagingConfig()).toMatchObject({
      inactivityTimeout: 45,
      maxConcurrentPerUser: 4,
    })
    expect((await services.reportTypes.getReportCategories()).categories).toEqual(['Incident', 'Other'])

    // And the answers are gone: this is no longer progress to resume.
    expect((await services.setupState.getDeployment()).setupCompleted).toBe(true)
    expect(await services.setupState.getDraft(identity.pubkey)).toBeUndefined()
    expect(await fresh.db.select().from(schema.setupProgress)).toEqual([])
    // Choosing the reports channel turned it on for the deployment.
    expect((await services.messagingConfig.getEnabledChannels({})).reports).toBe(true)
  })

  it('refuses to rename the hotline through a completed setup', async () => {
    const app = await setupApp()

    const res = await app.request('/api/setup/complete', json({ hotlineName: 'Hijacked' }), ENV)

    expect(res.status).toBe(409)
    expect(await services.setupState.getHotlineName(ENV.HOTLINE_NAME)).toBe(TYPED_NAME)
    const [hub] = await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.name, TYPED_NAME))
    expect(hub).toBeDefined()
  })
})
