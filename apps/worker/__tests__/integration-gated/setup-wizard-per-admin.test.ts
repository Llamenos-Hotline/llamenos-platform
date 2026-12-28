/**
 * #3522 — the setup wizard's progress belongs to the admin who made it.
 *
 * It was one record per deployment: every `Next` wrote the current step to the
 * `system_settings` singleton, so whichever admin clicked last decided what the
 * other saw on their next load, with no conflict and no warning. Progress is now
 * one row per admin, keyed by user id, and the step an admin resumes at is
 * derived from what they and the deployment have actually written — never read
 * back from a stored step.
 *
 * Real PostgreSQL, the real `/api/setup/*` routes and the real services.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../../types'
import * as schema from '../../db/schema'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
vi.mock('../../lib/service-factories')
vi.mock('../../db', () => ({ getDb: vi.fn(() => ({})) }))
vi.mock('../../lib/ws-events', () => ({ publishEvent: vi.fn() }))
import { freshHubDb } from './hub-shred-helpers'
import { createServices, type Services } from '../../services'
import { newFounder } from '../helpers/founder'

const fresh = freshHubDb('setup_wizard_per_admin')
const ENV = { ENVIRONMENT: 'test', HMAC_SECRET: 'a'.repeat(64), SERVER_KEK: 'c'.repeat(64) }

let services: Services
const alice = newFounder()
const bob = newFounder()

beforeAll(async () => {
  await fresh.setup()
  services = createServices(fresh.db, { hmacSecret: ENV.HMAC_SECRET, serverKek: ENV.SERVER_KEK, env: { ENVIRONMENT: 'test' } })
  await fresh.db.insert(schema.users).values([
    { pubkey: alice.pubkey, roles: ['role-super-admin'] },
    { pubkey: bob.pubkey, roles: ['role-super-admin'] },
  ])
}, 180_000)
afterAll(fresh.teardown, 60_000)

/** The setup routes, acting as whichever admin the request names. */
async function setupApp() {
  const { default: setup } = await import('../../routes/setup')
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', c.req.header('x-test-pubkey') ?? '')
    c.set('permissions', ['settings:manage-setup'])
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/api/setup', setup)
  return app
}

const as = (admin: { pubkey: string }, method: 'GET' | 'PUT', body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json', 'x-test-pubkey': admin.pubkey },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

function draftNamed(hotlineName: string, selectedChannels: string[]) {
  return {
    hotlineName,
    organization: `${hotlineName} Org`,
    hubUrl: '',
    language: 'en',
    selectedChannels,
    voiceSettings: { queueTimeout: 60, voicemailMaxDuration: 120 },
    messagingSettings: { autoResponse: '', inactivityTimeout: 60, maxConcurrent: 3 },
    reportCategories: [],
  }
}

interface ProgressBody {
  setupCompleted: boolean
  draft?: { hotlineName: string; selectedChannels: string[] }
  completedSteps: string[]
  nextStep: string
}

async function read(app: Hono<AppEnv>, admin: { pubkey: string }): Promise<ProgressBody> {
  const res = await app.request('/api/setup/state', as(admin, 'GET'), ENV)
  expect(res.status).toBe(200)
  return await res.json() as ProgressBody
}

describe('two admins setting up one deployment (#3522)', () => {
  it('each sees their own progress and never the other\'s', async () => {
    const app = await setupApp()

    // Alice is partway: named the hotline, chose channels that need a provider.
    expect((await app.request('/api/setup/state', as(alice, 'PUT', { draft: draftNamed('Alice Line', ['voice']) }), ENV)).status).toBe(200)

    // Bob has done nothing. He must not be handed Alice's answers or her position.
    const bobBefore = await read(app, bob)
    expect(bobBefore.draft).toBeUndefined()
    expect(bobBefore.completedSteps).toEqual([])
    expect(bobBefore.nextStep).toBe('identity')

    // Bob progresses on his own, differently.
    expect((await app.request('/api/setup/state', as(bob, 'PUT', { draft: draftNamed('Bob Line', ['reports']) }), ENV)).status).toBe(200)

    // Alice's progress is untouched by Bob's save...
    const alice1 = await read(app, alice)
    expect(alice1.draft?.hotlineName).toBe('Alice Line')
    expect(alice1.draft?.selectedChannels).toEqual(['voice'])
    // ...and her position is hers: voice needs a provider that nobody has configured.
    expect(alice1.completedSteps).toEqual(['identity', 'channels'])
    expect(alice1.nextStep).toBe('providers')

    // Bob chose a channel that needs no provider, so his position is further on.
    const bob1 = await read(app, bob)
    expect(bob1.draft?.hotlineName).toBe('Bob Line')
    expect(bob1.draft?.selectedChannels).toEqual(['reports'])
    expect(bob1.completedSteps).toEqual(['identity', 'channels', 'providers'])
    expect(bob1.nextStep).toBe('settings')
  })

  it('a position follows the settings written, not a stored step: configuring a provider moves it', async () => {
    const app = await setupApp()
    expect((await read(app, alice)).nextStep).toBe('providers')

    // Something other than the wizard writes the telephony provider.
    await fresh.db.insert(schema.providerConfigs).values({ id: 'platform-telephony', providerType: 'twilio', status: 'connected' })

    // Alice's saved answers did not change; her position did.
    const alice2 = await read(app, alice)
    expect(alice2.draft?.hotlineName).toBe('Alice Line')
    expect(alice2.completedSteps).toEqual(['identity', 'channels', 'providers'])
    expect(alice2.nextStep).toBe('settings')
  })

  it('stores nothing about progress on the deployment', async () => {
    const [row] = await fresh.db.select().from(schema.systemSettings)
    expect(Object.keys(row ?? {})).not.toContain('setupState')
    const rows = await fresh.db.select().from(schema.setupProgress)
    expect(rows.map(r => r.userPubkey).sort()).toEqual([alice.pubkey, bob.pubkey].sort())
  })
})
