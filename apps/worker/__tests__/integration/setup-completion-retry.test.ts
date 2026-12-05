/**
 * #2195 — a retried setup completion keeps the admin's call settings.
 *
 * The real client sequence: the first completion founds the default hub and
 * then fails (one of its settings cannot be stored), and the admin presses
 * "Launch Hotline" again. The retry carries a hub id of its own — a client that
 * reloaded between the attempts mints a fresh one — so the server must find the
 * hub setup founded without trusting the id the retry names, and put the
 * admin's queue timeout and voicemail length in force on it.
 *
 * Real PostgreSQL, the real `/api/setup/*` routes and the real services; only
 * the first attempt's call-settings write is made to fail.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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

const fresh = freshHubDb('setup_completion_retry')
const ENV = {
  ENVIRONMENT: 'test',
  HMAC_SECRET: 'a'.repeat(64),
  SERVER_KEK: 'c'.repeat(64),
  HOTLINE_NAME: 'Audit Product',
}

let services: Services
const identity = newFounder()
const deviceSecret = x25519.utils.randomSecretKey()

beforeAll(async () => {
  await fresh.setup()
  services = createServices(fresh.db, { hmacSecret: ENV.HMAC_SECRET, serverKek: ENV.SERVER_KEK, env: { ENVIRONMENT: 'test' } })
  await fresh.db.insert(schema.users).values({ pubkey: identity.pubkey, displayName: 'Setup admin', roles: ['role-super-admin'] })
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

describe('a retried setup completion keeps the admin\'s call settings (#2195)', () => {
  it('puts the call settings in force on the hub the failed attempt founded, though the retry names another id', async () => {
    const app = await setupApp()
    const head = await storeUserChain(fresh.db, identity)
    const settings = { queueTimeoutSeconds: 45, voicemailMaxSeconds: 200 }

    // Attempt 1: founds the hub, then its call settings cannot be stored.
    const firstFounding = founding(identity, head)
    const failOnce = vi.spyOn(services.callSettings, 'updateCallSettings').mockRejectedValueOnce(new Error('db down'))
    const first = await app.request('/api/setup/complete', json({ hotlineName: 'Retry Line', hub: firstFounding, settings }), ENV)
    expect(first.status).toBe(500)
    expect(failOnce).toHaveBeenCalledTimes(1)
    const afterFirst = await services.hubs.getHubs()
    expect(afterFirst.hubs.map(h => h.id)).toEqual([firstFounding.id])
    expect((await services.setupState.getSetupState()).setupCompleted).toBe(false)

    // Attempt 2: a fresh hub id, as a reloaded client sends.
    const retryFounding = founding(identity, head)
    expect(retryFounding.id).not.toBe(firstFounding.id)
    const retry = await app.request('/api/setup/complete', json({ hotlineName: 'Retry Line', hub: retryFounding, settings }), ENV)
    expect(retry.status).toBe(200)

    // No second hub was founded, and the founded one carries the admin's
    // settings, not the defaults (queue 90, voicemail 120).
    const { hubs } = await services.hubs.getHubs()
    expect(hubs.map(h => h.id)).toEqual([firstFounding.id])
    expect(await services.callSettings.getCallSettings(firstFounding.id)).toMatchObject(settings)
    expect((await services.setupState.getSetupState()).setupCompleted).toBe(true)
  })
})
