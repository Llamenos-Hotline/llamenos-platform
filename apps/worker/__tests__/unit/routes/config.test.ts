import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.stubGlobal('__BUILD_VERSION__', '1.0.0-test')
vi.stubGlobal('__BUILD_COMMIT__', 'abc123')
vi.stubGlobal('__BUILD_TIME__', '2024-01-01T00:00:00Z')

import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import configRoute from '@worker/routes/config'
import * as serverIdentity from '@worker/lib/server-identity'

function createTestApp(opts: {
  env?: Record<string, string | undefined>
  services?: Record<string, unknown>
} = {}) {
  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    // @ts-expect-error setting env for tests
    c.env = {
      HOTLINE_NAME: 'Test Hotline',
      TWILIO_PHONE_NUMBER: '+15551234567',
      GLITCHTIP_DSN: 'https://example.com/dsn',
      SERVER_SECRET: 'a'.repeat(64),
      ...opts.env,
    }
    if (opts.services) {
      c.set('services', opts.services as unknown as AppEnv['Variables']['services'])
    }
    await next()
  })

  app.route('/', configRoute)
  return app
}

type MockServiceOverrides = Partial<
  Record<'messagingConfig' | 'providerConfig' | 'setupState' | 'hubs' | 'identity', Record<string, unknown>>
>

function createMockServices(overrides: MockServiceOverrides = {}) {
  return {
    messagingConfig: {
      getEnabledChannels: vi.fn().mockResolvedValue({
        voice: true, sms: true, whatsapp: true, signal: true, rcs: true, telegram: true, reports: true,
      }),
      ...(overrides.messagingConfig || {}),
    },
    providerConfig: {
      getTelephonyProvider: vi.fn().mockResolvedValue({ phoneNumber: '+15559876543' }),
      ...(overrides.providerConfig || {}),
    },
    setupState: {
      getDeployment: vi.fn().mockResolvedValue({ setupCompleted: true }),
      // The deployment's name unless the wizard stored one.
      getHotlineName: vi.fn().mockImplementation(async (deploymentDefault: string) => deploymentDefault),
      ...(overrides.setupState || {}),
    },
    hubs: {
      getHubs: vi.fn().mockResolvedValue({
        hubs: [
          { id: 'hub-1', name: 'Main Hub', status: 'active' as const },
          { id: 'hub-2', name: 'Inactive Hub', status: 'inactive' as const },
        ],
      }),
      ...(overrides.hubs || {}),
    },
    identity: {
      hasAdmin: vi.fn().mockResolvedValue({ hasAdmin: true }),
      ...(overrides.identity || {}),
    },
  }
}

describe('config route', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  describe('GET /', () => {
    it('returns full application config', async () => {
      const services = createMockServices()
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()

      expect(body.hotlineName).toBe('Test Hotline')
      expect(body.hotlineNumber).toBe('+15559876543')
      expect(body.channels.voice).toBe(true)
      expect(body.channels.sms).toBe(true)
      expect(body.setupCompleted).toBe(true)
      expect(body.needsBootstrap).toBe(false)
      expect(body.wsRelayUrl).toBe('/ws')
      expect(body.apiVersion).toBeDefined()
      expect(body.minApiVersion).toBeDefined()
      expect(body.sentryDsn).toBe('https://example.com/dsn')
      expect(body.serverPubkey).toBeDefined()
    })

    it('serves the name the admin gave the hotline in the setup wizard, not the deployment default (#2195)', async () => {
      const getHotlineName = vi.fn().mockResolvedValue('Audit Crisis Line')
      const app = createTestApp({ services: createMockServices({ setupState: { getHotlineName } }) })

      const body = await (await app.request('/')).json()

      expect(body.hotlineName).toBe('Audit Crisis Line')
      expect(getHotlineName).toHaveBeenCalledWith('Test Hotline')
    })

    it('falls back to the deployment name when the stored one cannot be read', async () => {
      const getHotlineName = vi.fn().mockRejectedValue(new Error('db down'))
      const app = createTestApp({ services: createMockServices({ setupState: { getHotlineName } }) })

      const body = await (await app.request('/')).json()

      expect(body.hotlineName).toBe('Test Hotline')
    })

    it('falls back to env phone number when telephony provider fails', async () => {
      const services = createMockServices({
        providerConfig: {
          getTelephonyProvider: vi.fn().mockRejectedValue(new Error('DB error')),
        },
      })
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.hotlineNumber).toBe('+15551234567')
    })

    it('defaults channels to all-disabled when getEnabledChannels fails', async () => {
      const services = createMockServices({
        messagingConfig: {
          getEnabledChannels: vi.fn().mockRejectedValue(new Error('DB error')),
        },
      })
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.channels).toEqual({
        voice: false, sms: false, whatsapp: false, signal: false, rcs: false, telegram: false, reports: false,
      })
    })

    it('defaults setupCompleted to true when getDeployment fails', async () => {
      const services = createMockServices({
        setupState: {
          getDeployment: vi.fn().mockRejectedValue(new Error('DB error')),
        },
      })
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.setupCompleted).toBe(true)
    })

    it('defaults needsBootstrap to false when hasAdmin fails', async () => {
      const services = createMockServices({
        identity: {
          hasAdmin: vi.fn().mockRejectedValue(new Error('DB error')),
        },
      })
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.needsBootstrap).toBe(false)
    })

    // --- Default phone country (#3563) ---------------------------------------
    it('serves the deployment\'s DEFAULT_PHONE_COUNTRY so a phone field reads national input in it', async () => {
      const app = createTestApp({ services: createMockServices(), env: { DEFAULT_PHONE_COUNTRY: 'mx' } })
      const body = await (await app.request('/')).json()
      expect(body.defaultPhoneCountry).toBe('MX')
    })

    it('omits defaultPhoneCountry when none is configured, rather than guessing one', async () => {
      const app = createTestApp({ services: createMockServices() })
      const body = await (await app.request('/')).json() as Record<string, unknown>
      expect(body).not.toHaveProperty('defaultPhoneCountry')
    })

    it('omits defaultPhoneCountry when the configured value is not a country', async () => {
      const app = createTestApp({ services: createMockServices(), env: { DEFAULT_PHONE_COUNTRY: 'ZZ' } })
      const body = await (await app.request('/')).json() as Record<string, unknown>
      expect(body).not.toHaveProperty('defaultPhoneCountry')
    })

    // --- Unauthenticated disclosure (#1710) ---------------------------------
    // This route answers anyone who can reach the host. The assertions below
    // are about the SHAPE, not about any one field: a widening of the
    // anonymous payload has to be a deliberate edit here, not a side effect of
    // adding a key to a c.json() call.

    it('exposes exactly the agreed public key set and nothing else', async () => {
      const services = createMockServices()
      const app = createTestApp({ services, env: { DEFAULT_PHONE_COUNTRY: 'US' } })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, unknown>

      expect(Object.keys(body).sort()).toEqual([
        'apiVersion',
        'channels',
        'defaultPhoneCountry',
        'hotlineName',
        'hotlineNumber',
        'minApiVersion',
        'needsBootstrap',
        'sentryDsn',
        'serverPubkey',
        'setupCompleted',
        'wsRelayUrl',
      ])
    })

    it('does not publish the hub roster to an unauthenticated caller', async () => {
      // Several active hubs with the full field set the leak carried: name,
      // slug, description, createdBy, timestamps.
      const services = createMockServices({
        hubs: {
          getHubs: vi.fn().mockResolvedValue({
            hubs: [
              { id: 'hub-1', name: 'Northern Chapter', slug: 'northern', description: 'secret', status: 'active' as const, createdBy: 'f'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
              { id: 'hub-2', name: 'Partner Org', slug: 'partner', status: 'active' as const, createdBy: 'e'.repeat(64) },
            ],
          }),
        },
      })
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, unknown>

      expect(body.hubs).toBeUndefined()
      expect(body.defaultHubId).toBeUndefined()
      // Nothing hub-shaped may reach an anonymous caller by any other name.
      const raw = JSON.stringify(body)
      expect(raw).not.toContain('Northern Chapter')
      expect(raw).not.toContain('Partner Org')
      expect(raw).not.toContain('hub-1')
      expect(raw).not.toContain('f'.repeat(64))
    })

    it('does not read hubs at all while building the public config', async () => {
      // The hub roster is not merely filtered out of the response — it is never
      // fetched, so there is nothing to leak by a later refactor.
      const getHubs = vi.fn()
      const services = createMockServices({ hubs: { getHubs } })
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      expect(getHubs).not.toHaveBeenCalled()
    })

    it('returns /ws for relay url when server secret is configured', async () => {
      const services = createMockServices()
      const app = createTestApp({ services })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.wsRelayUrl).toBe('/ws')
      expect(body.wsRelayUrl).toBe('/ws') // legacy alias
    })

    it('returns undefined relay url when no server secret configured', async () => {
      const services = createMockServices()
      const app = createTestApp({
        services,
        env: { SERVER_SECRET: undefined },
      })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.wsRelayUrl).toBeUndefined()
      expect(body.wsRelayUrl).toBeUndefined()
    })

    it('omits sentryDsn when GLITCHTIP_DSN not set', async () => {
      const services = createMockServices()
      const app = createTestApp({
        services,
        env: { GLITCHTIP_DSN: undefined },
      })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.sentryDsn).toBeUndefined()
    })

    it('returns undefined serverPubkey when SERVER_SECRET not set', async () => {
      const services = createMockServices()
      const app = createTestApp({
        services,
        env: { SERVER_SECRET: undefined },
      })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.serverPubkey).toBeUndefined()
    })

    it('handles invalid SERVER_SECRET gracefully without crashing', async () => {
      const services = createMockServices()
      const app = createTestApp({
        services,
        env: { SERVER_SECRET: 'not-valid-hex' },
      })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.serverPubkey).toBeUndefined()
    })

    it('derives serverPubkey from valid SERVER_SECRET', async () => {
      const deriveSpy = vi.spyOn(serverIdentity, 'deriveServerKeypair').mockReturnValue({
        secretKey: new Uint8Array(32),
        pubkeyHex: 'testpubkeyhex123',
      })
      const services = createMockServices()
      const app = createTestApp({
        services,
        env: { SERVER_SECRET: 'a'.repeat(64) },
      })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.serverPubkey).toBe('testpubkeyhex123')
      // Legacy alias should also be present
      expect(body.serverPubkey).toBe('testpubkeyhex123')
      deriveSpy.mockRestore()
    })

    // Three scenarios stood here, asserting how `demoMode` was computed from
    // DEMO_MODE, the stored setup-wizard flag and `demoSurfacesEnabled`. #1604
    // removed the field from /api/config along with demo mode. Nothing replaced
    // them: the thing they were about does not exist.
    it('does not report a demoMode field', async () => {
      const services = createMockServices({
        setupState: {
          getDeployment: vi.fn().mockResolvedValue({ setupCompleted: true }),
        },
      })
      const app = createTestApp({ services, env: { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true' } })

      const res = await app.request('/')
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, unknown>
      expect(Object.keys(body)).not.toContain('demoMode')
      expect(Object.keys(body)).not.toContain('demoResetSchedule')
    })
  })

  describe('GET /verify', () => {
    it('returns build verification info', async () => {
      const app = createTestApp()

      const res = await app.request('/verify')
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.version).toBeDefined()
      expect(body.commit).toBeDefined()
      expect(body.buildTime).toBeDefined()
      expect(body.verificationUrl).toContain('github.com')
      expect(body.trustAnchor).toBeDefined()
    })
  })
  // Certificate pins are compiled into each client; the server never hands them
  // out (#2708). A pin set served by the host it protects against is self-defeating.
  describe('GET /pins', () => {
    it('is not served', async () => {
      const app = createTestApp({ env: { SERVER_SECRET: 'a'.repeat(64) } })

      const res = await app.request('/pins')
      expect(res.status).toBe(404)
    })
  })
})
