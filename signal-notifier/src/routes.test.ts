import { describe, expect, test, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { buildRoutes, type AuthConfig, type RateLimiters } from './routes'
import { IdentifierStore, PENDING_TTL_MS } from './store'
import { AuditLogger } from './audit'
import { RateLimiter } from './rate-limiter'
import { TrustedProxies } from './client-address'
import { createTestDb } from './test-helpers'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { signalAuditLog } from './db/schema'

const TEST_SECRET = 'test-secret-for-routes'
const API_KEY = 'test-api-key'
const TOKEN_SECRET = 'test-token-secret'

function makeRegistrationToken(expiresAt = Date.now() + 60_000): string {
  const payload = Buffer.from(JSON.stringify({ expiresAt })).toString('base64url')
  const sig = createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
  return `${payload}.${sig}`
}

describe('notifier routes (PostgreSQL)', () => {
  let ctx: Awaited<ReturnType<typeof createTestDb>>
  let store: IdentifierStore
  let audit: AuditLogger
  let auth: AuthConfig

  beforeAll(async () => {
    ctx = await createTestDb('routes')
    store = new IdentifierStore(ctx.db, TEST_SECRET)
    audit = new AuditLogger(ctx.db)
    auth = { apiKey: API_KEY }
  })

  beforeEach(async () => {
    await ctx.truncateAll()
  })

  afterAll(async () => {
    await ctx.cleanup()
  })

  function createApp(authOverride?: AuthConfig, limiter?: Partial<RateLimiters>) {
    return buildRoutes(
      authOverride ?? auth,
      TOKEN_SECRET,
      store,
      { bridgeUrl: 'http://signal-bridge:8080', bridgeApiKey: 'bridge-key', registeredNumber: '+15550000000' },
      audit,
      limiter
    )
  }

  test('GET /check/:hash returns registered=true for known hash', async () => {
    const hash = await store.register('alice.42')
    const app = createApp()
    const res = await app.fetch(new Request(`http://localhost/check/${hash}`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    }))
    expect(res.status).toBe(200)
    expect((await res.json()).registered).toBe(true)
  })

  test('GET /check/:hash returns registered=false for unknown hash', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/check/unknown', {
      headers: { authorization: `Bearer ${API_KEY}` },
    }))
    expect(res.status).toBe(200)
    expect((await res.json()).registered).toBe(false)
  })

  test('GET /check/:hash requires bearer auth', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/check/hash123'))
    expect(res.status).toBe(401)
  })

  test('bearer token rotation — accepts previous key', async () => {
    const rotatedAuth: AuthConfig = { apiKey: 'new-key', apiKeyPrevious: API_KEY }
    const app = createApp(rotatedAuth)
    const res = await app.fetch(new Request('http://localhost/check/hash123', {
      headers: { authorization: `Bearer ${API_KEY}` },
    }))
    expect(res.status).toBe(200)
  })

  test('bearer token rotation — accepts new key', async () => {
    const rotatedAuth: AuthConfig = { apiKey: 'new-key', apiKeyPrevious: API_KEY }
    const app = createApp(rotatedAuth)
    const res = await app.fetch(new Request('http://localhost/check/hash123', {
      headers: { authorization: `Bearer new-key` },
    }))
    expect(res.status).toBe(200)
  })

  test('bearer token rotation — rejects unknown key', async () => {
    const rotatedAuth: AuthConfig = { apiKey: 'new-key', apiKeyPrevious: API_KEY }
    const app = createApp(rotatedAuth)
    const res = await app.fetch(new Request('http://localhost/check/hash123', {
      headers: { authorization: `Bearer wrong-key` },
    }))
    expect(res.status).toBe(401)
  })

  test('POST /register-client validates request body with Zod', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/register-client', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: makeRegistrationToken(), plaintextIdentifier: '' }),
    }))
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toBe('Invalid request body')
  })

  test('POST /register-client succeeds with valid token', async () => {
    const token = makeRegistrationToken()
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/register-client', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, plaintextIdentifier: 'mallory.99' }),
    }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ ok: true, identifierHash: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect((await store.lookup(body.identifierHash))?.plaintext).toBe('mallory.99')
  })

  const post = (path: string, body?: unknown, key = API_KEY) =>
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  test('POST /confirm/:hash keeps a registration, and refuses a hash the notifier never issued', async () => {
    const app = createApp()
    const hash = await store.register('alice.42')
    expect((await app.fetch(post(`/confirm/${hash}`))).status).toBe(200)
    expect(await store.sweepPending(new Date(Date.now() + PENDING_TTL_MS * 2))).toBe(0)
    expect((await app.fetch(post(`/confirm/${'0'.repeat(64)}`))).status).toBe(404)
    expect((await app.fetch(post(`/confirm/${hash}`, undefined, 'wrong'))).status).toBe(401)
  })

  describe('what a request may carry', () => {
    const register = (plaintextIdentifier: string) =>
      post('/register-client', { token: makeRegistrationToken(), plaintextIdentifier })

    test('a username is stored in one spelling, however it is typed', async () => {
      const res = await createApp().fetch(register(' @Alice.42 '))
      expect(res.status).toBe(200)
      expect((await store.lookup((await res.json()).identifierHash))?.plaintext).toBe('alice.42')
    })

    test.each(['+15551234567', '15551234567', '+1 (555) 123-4567', '555.1234567', 'alice', 'alice.1'])(
      '%s is not a username: neither registered nor matched (#4281)',
      async (identifier) => {
        expect((await createApp().fetch(register(identifier))).status).toBe(400)
        expect((await createApp().fetch(post('/match', { identifier, candidates: ['0'.repeat(64)] }))).status).toBe(400)
        expect(await store.count()).toBe(0)
      },
    )

    test('a body over the limit is a 413 before it is parsed, with or without a declared length', async () => {
      const big = JSON.stringify({ token: 'x'.repeat(40_000) })
      const streamed = () => new Request('http://localhost/register-client', {
        method: 'POST',
        body: new Blob([big]).stream(),
        duplex: 'half',
      } as RequestInit)
      expect((await createApp().fetch(new Request('http://localhost/register-client', {
        method: 'POST', body: big, headers: { 'content-length': String(big.length) },
      }))).status).toBe(413)
      expect((await createApp().fetch(streamed())).status).toBe(413)
      expect((await createApp().fetch(post('/notify', { message: big }))).status).toBe(413)
    })

    test('the longest message and the largest set of candidates the routes accept still fit', async () => {
      const hash = await store.register('alice.42')
      const candidates = [hash, ...Array.from({ length: 9_999 }, (_, i) => i.toString(16).padStart(64, '0'))]
      const matched = await createApp().fetch(post('/match', { identifier: 'alice.42', candidates }))
      expect(await matched.json()).toEqual({ identifierHash: hash })
      const notified = await createApp().fetch(post('/notify', { identifierHash: 'f'.repeat(64), message: '\u0001'.repeat(4096) }))
      expect(notified.status).toBe(404)
    })
  })

  describe('POST /match', () => {
    test('answers which candidate was registered under the identifier', async () => {
      const app = createApp()
      const hash = await store.register('alice.42')
      const ask = async (identifier: string, candidates: string[]) => {
        const res = await app.fetch(post('/match', { identifier, candidates }))
        return { status: res.status, body: await res.json() }
      }
      expect(await ask(' @Alice.42', [hash])).toEqual({ status: 200, body: { identifierHash: hash } })
      expect(await ask('mallory.99', [hash])).toEqual({ status: 200, body: { identifierHash: null } })
    })

    test('requires the bearer token and a well-formed body', async () => {
      const app = createApp()
      expect((await app.fetch(post('/match', { identifier: '+1', candidates: ['h'] }, 'wrong'))).status).toBe(401)
      expect((await app.fetch(post('/match', { identifier: '+1', candidates: [] }))).status).toBe(400)
    })

    test('has one budget for everybody, so guesses cannot be spread over addresses', async () => {
      const app = buildRoutes(
        auth, TOKEN_SECRET, store,
        { bridgeUrl: 'http://signal-bridge:8080', bridgeApiKey: '', registeredNumber: '+15550000000' },
        audit, { match: new RateLimiter(1, 60_000) }
      )
      const from = (address: string) =>
        app.fetch(post('/match', { identifier: 'mallory.99', candidates: ['h'] }), { requestIP: () => ({ address }) })
      expect((await from('203.0.113.5')).status).toBe(200)
      expect((await from('203.0.113.6')).status).toBe(429)
    })

    test('is not used up by a handful of addresses starting recoveries', async () => {
      const app = createApp()
      const statuses = await Promise.all(
        Array.from({ length: 40 }, () => app.fetch(post('/match', { identifier: 'mallory.99', candidates: ['h'] })))
      )
      expect(statuses.filter((res) => res.status !== 200)).toHaveLength(0)
    })

    test('cannot send so many recovery codes that no security alert gets through', async () => {
      const app = createApp()
      const statusesOf = async (count: number, path: string, body: object) =>
        (await Promise.all(Array.from({ length: count }, () => app.fetch(post(path, body))))).map((res) => res.status)
      const alert = { identifierHash: 'unknown', message: 'alert' }

      const matched = (await statusesOf(200, '/match', { identifier: 'mallory.99', candidates: ['h'] }))
        .filter((status) => status === 200).length
      expect(matched).toBeLessThan(200)
      await statusesOf(matched, '/notify', alert)
      expect(await statusesOf(30, '/notify', alert)).toEqual(Array(30).fill(404))
    })

    test('is audited without the identifier', async () => {
      const app = createApp()
      const hash = await store.register('alice.42')
      await app.fetch(post('/match', { identifier: 'alice.42', candidates: [hash] }))
      await app.fetch(post('/match', { identifier: 'mallory.99', candidates: [hash] }))
      const rows = (await ctx.db.select().from(signalAuditLog)).filter((r) => r.action === 'match')
      expect(rows.map((r) => [r.success, r.identifierHash])).toEqual([['true', hash], ['false', null]])
      expect(JSON.stringify(rows)).not.toMatch(/5551234567|5559999999/)
    })
  })

  test('POST /register-client rejects expired token', async () => {
    const token = makeRegistrationToken(Date.now() - 1000)
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/register-client', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, plaintextIdentifier: 'mallory.99' }),
    }))
    expect(res.status).toBe(401)
  })

  test('POST /notify validates request body', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/notify', {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ identifierHash: '', message: 'hello' }),
    }))
    expect(res.status).toBe(400)
  })

  test('POST /notify returns 404 for unregistered hash', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/notify', {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ identifierHash: 'unknown-hash', message: 'hello' }),
    }))
    expect(res.status).toBe(404)
  })

  test('DELETE /unregister/:hash removes entry', async () => {
    const hash = await store.register('bob.11')
    const app = createApp()
    const res = await app.fetch(new Request(`http://localhost/unregister/${hash}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${API_KEY}` },
    }))
    expect(res.status).toBe(200)
    expect(await store.isRegistered(hash)).toBe(false)
  })

  test('rate limiting on /register-client', async () => {
    const limiter = { register: new RateLimiter(2, 60_000), notify: new RateLimiter(30, 60_000) }
    const app = createApp(undefined, limiter)
    const token = makeRegistrationToken()
    const makeReq = () => new Request('http://localhost/register-client', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, plaintextIdentifier: 'bob.11' }),
    })

    const r1 = await app.fetch(makeReq())
    expect(r1.status).toBe(200)
    const r2 = await app.fetch(makeReq())
    expect(r2.status).toBe(200)
    const r3 = await app.fetch(makeReq())
    expect(r3.status).toBe(429)
  })

  describe('GET /register-client: a client finds the notifier before it sends a username', () => {
    const ask = (app: ReturnType<typeof createApp>, token?: string) =>
      app.fetch(new Request('http://localhost/register-client', { headers: token ? { authorization: `Bearer ${token}` } : {} }))

    test('says who it is to a holder of a registration token', async () => {
      const res = await ask(createApp(), makeRegistrationToken())
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ service: 'signal-notifier' })
    })

    test.each([
      ['no token', () => undefined],
      ['an expired token', () => makeRegistrationToken(Date.now() - 1)],
      ['a forged token', () => `${makeRegistrationToken().split('.')[0]}.${'0'.repeat(64)}`],
      ["the app server's own credential", () => API_KEY],
    ])('refuses %s', async (_name, token) => {
      const res = await ask(createApp(), token())
      expect(res.status).toBe(401)
      expect(await res.text()).not.toContain('signal-notifier')
    })

    test('shares one allowance with the registration itself', async () => {
      const app = createApp(undefined, { register: new RateLimiter(2, 60_000), notify: new RateLimiter(30, 60_000) })
      const token = makeRegistrationToken()
      expect((await ask(app, token)).status).toBe(200)
      expect((await ask(app, token)).status).toBe(200)
      expect((await app.fetch(new Request('http://localhost/register-client', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, plaintextIdentifier: 'bob.11' }),
      }))).status).toBe(429)
    })
  })

  test('requests without a valid token, from any number of addresses, do not use up a token holder’s allowance', async () => {
    // Two keys fill each limiter; every later address shares its overflow bucket.
    const app = createApp(undefined, {
      register: new RateLimiter(1, 60_000, 2),
      unauthenticated: new RateLimiter(1, 60_000, 2),
    })
    const send = (address: string, init: RequestInit) =>
      app.fetch(new Request('http://localhost/register-client', init), { requestIP: () => ({ address }) })
    const post = (token: string): RequestInit => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, plaintextIdentifier: 'bob.11' }),
    })
    const statuses: number[] = []
    for (let i = 1; i <= 8; i++) {
      statuses.push((await send(`203.0.113.${i}`, i % 2 ? {} : post(i % 4 ? 'e30.00' : makeRegistrationToken(Date.now() - 1)))).status)
    }
    expect(statuses).toEqual([401, 401, 401, 429, 429, 429, 429, 429])

    const token = makeRegistrationToken()
    expect((await send('198.51.100.1', { headers: { authorization: `Bearer ${token}` } })).status).toBe(200)
    expect((await send('198.51.100.2', post(token))).status).toBe(200)
  })

  test('a flood at /register-client, which anyone can reach, does not fill the audit log', async () => {
    const app = createApp(undefined, { unauthenticated: new RateLimiter(1, 60_000) })
    const flood = await Promise.all(Array.from({ length: 50 }, () => app.fetch(new Request('http://localhost/register-client', { method: 'POST', body: '{}' }))))
    expect(flood.filter((r) => r.status === 429)).toHaveLength(49)
    const rows = await ctx.db.select().from(signalAuditLog)
    expect(rows.filter((r) => r.action === 'rate_limited')).toHaveLength(10)
  })

  test('rate limiting on /notify', async () => {
    const hash = await store.register('alice.42')
    const limiter = { register: new RateLimiter(10, 60_000), notify: new RateLimiter(1, 60_000) }
    const app = createApp(undefined, limiter)
    const makeReq = () => new Request('http://localhost/notify', {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ identifierHash: hash, message: 'test' }),
    })

    // First request will get 502 (bridge not available) but not 429
    const r1 = await app.fetch(makeReq())
    expect(r1.status).not.toBe(429)
    // Second request should be rate-limited
    const r2 = await app.fetch(makeReq())
    expect(r2.status).toBe(429)
  })

  test('rate limiting on /check/:hash', async () => {
    const limiter = { check: new RateLimiter(2, 60_000) }
    const app = createApp(undefined, limiter as any)
    const makeReq = () => new Request('http://localhost/check/any-hash', {
      headers: { authorization: `Bearer ${API_KEY}` },
    })

    expect((await app.fetch(makeReq())).status).toBe(200)
    expect((await app.fetch(makeReq())).status).toBe(200)
    expect((await app.fetch(makeReq())).status).toBe(429)
  })

  describe('rate-limit key (#3555, #4147)', () => {
    const peerEnv = (address: string) => ({ requestIP: () => ({ address }) })
    const bridge = { bridgeUrl: 'http://signal-bridge:8080', bridgeApiKey: 'bridge-key', registeredNumber: '+15550000000' }
    const bearer = { authorization: `Bearer ${API_KEY}` }

    /**
     * Every rate limiter, each with a request that reaches it. An allowed request here is a
     * 200, 400, 401 or 404, never 429.
     */
    const registration = JSON.stringify({ token: makeRegistrationToken(Date.now() + 3_600_000), plaintextIdentifier: 'bob.11' })
    const ROUTES = [
      { name: 'register', method: 'POST', path: '/register-client', headers: { 'content-type': 'application/json' }, body: registration },
      { name: 'unauthenticated', method: 'POST', path: '/register-client', headers: { 'content-type': 'application/json' }, body: '{}' },
      { name: 'notify', method: 'POST', path: '/notify', headers: { ...bearer, 'content-type': 'application/json' }, body: '{}' },
      { name: 'check', method: 'GET', path: '/check/any-hash', headers: bearer, body: undefined },
      { name: 'unregister', method: 'DELETE', path: '/unregister/any-hash', headers: bearer, body: undefined },
      { name: 'confirm', method: 'POST', path: '/confirm/any-hash', headers: bearer, body: undefined },
    ] as const

    function appFor(route: (typeof ROUTES)[number], max: number, trusted?: TrustedProxies) {
      return buildRoutes(auth, TOKEN_SECRET, store, bridge, audit, { [route.name]: new RateLimiter(max, 60_000) }, trusted)
    }
    const from = (
      app: ReturnType<typeof buildRoutes>,
      route: (typeof ROUTES)[number],
      address: string,
      headers: Record<string, string> = {},
    ) =>
      app.fetch(
        new Request(`http://localhost${route.path}`, {
          method: route.method,
          headers: { ...route.headers, ...headers },
          body: route.body,
        }),
        peerEnv(address),
      )
    const status = async (res: Response | Promise<Response>) => (await res).status

    describe.each(ROUTES)('$method $path', (route) => {
      test('varying X-Forwarded-For / X-Real-IP does not buy a fresh bucket', async () => {
        const app = appFor(route, 2)
        expect(await status(from(app, route, '203.0.113.5', { 'x-forwarded-for': '1.1.1.1' }))).not.toBe(429)
        expect(await status(from(app, route, '203.0.113.5', { 'x-forwarded-for': '2.2.2.2', 'x-real-ip': '3.3.3.3' }))).not.toBe(429)
        expect(await status(from(app, route, '203.0.113.5', { 'x-forwarded-for': '4.4.4.4' }))).toBe(429)
      })

      test('different peers still have independent buckets', async () => {
        const app = appFor(route, 1)
        expect(await status(from(app, route, '203.0.113.5'))).not.toBe(429)
        expect(await status(from(app, route, '203.0.113.6'))).not.toBe(429)
        expect(await status(from(app, route, '203.0.113.5'))).toBe(429)
      })

      test('an IPv6 peer is one bucket per /64, however its host bits vary', async () => {
        const app = appFor(route, 1)
        expect(await status(from(app, route, '2001:db8:aaaa:bbbb::1'))).not.toBe(429)
        expect(await status(from(app, route, '2001:db8:aaaa:bbbb:1234:5678:9abc:def0'))).toBe(429)
        expect(await status(from(app, route, '2001:db8:aaaa:bbbc::1'))).not.toBe(429)
      })

      test('a configured trusted proxy’s forwarded client address is the key', async () => {
        const app = appFor(route, 1, new TrustedProxies(['10.0.0.2'], 'x-forwarded-for'))
        const via = (client: string) => from(app, route, '10.0.0.2', { 'x-forwarded-for': client })
        expect(await status(via('198.51.100.1'))).not.toBe(429)
        expect(await status(via('198.51.100.2'))).not.toBe(429)
        expect(await status(via('198.51.100.1'))).toBe(429)
      })

      test('the header the proxy does not set is never read: varying it does not buy a fresh bucket', async () => {
        const forwarded = appFor(route, 1, new TrustedProxies(['10.0.0.2'], 'x-forwarded-for'))
        const viaReal = (client: string) => from(forwarded, route, '10.0.0.2', { 'x-forwarded-for': 'garbage', 'x-real-ip': client })
        expect(await status(viaReal('198.51.100.1'))).not.toBe(429)
        expect(await status(viaReal('198.51.100.2'))).toBe(429)

        const real = appFor(route, 1, new TrustedProxies(['10.0.0.2'], 'x-real-ip'))
        const viaForwarded = (client: string) => from(real, route, '10.0.0.2', { 'x-real-ip': 'garbage', 'x-forwarded-for': client })
        expect(await status(viaForwarded('198.51.100.1'))).not.toBe(429)
        expect(await status(viaForwarded('198.51.100.2'))).toBe(429)
      })
    })
  })

  test('rate limiting on /unregister/:hash', async () => {
    const limiter = { unregister: new RateLimiter(1, 60_000) }
    const app = createApp(undefined, limiter as any)
    const makeReq = () => new Request('http://localhost/unregister/any-hash', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${API_KEY}` },
    })

    expect((await app.fetch(makeReq())).status).toBe(200)
    expect((await app.fetch(makeReq())).status).toBe(429)
  })

  test('POST /register-client 400 does not include Zod details', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/register-client', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: makeRegistrationToken(), plaintextIdentifier: '' }),
    }))
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toBe('Invalid request body')
    expect(data.details).toBeUndefined()
  })

  test('POST /notify 502 does not expose bridge error text', async () => {
    const hash = await store.register('alice.42')
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/notify', {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ identifierHash: hash, message: 'hello' }),
    }))
    expect(res.status).toBe(502)
    const data = await res.json()
    // Generic message only — must not contain the username or raw bridge text
    expect(data.error).toBe('Notification delivery failed')
    expect(data.error).not.toMatch(/\+1/)
    expect(data.error).not.toMatch(/Bridge/)
  })

  test('bearer auth: wrong key is rejected with generic 401', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/check/hash123', {
      headers: { authorization: 'Bearer totally-wrong-key' },
    }))
    expect(res.status).toBe(401)
    const data = await res.json()
    // Must not leak whether key format vs value is wrong
    expect(data.error).toBe('Unauthorized')
    expect(Object.keys(data)).toEqual(['error'])
  })

  test('POST /notify 400 does not include Zod details', async () => {
    const app = createApp()
    const res = await app.fetch(new Request('http://localhost/notify', {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ identifierHash: '', message: 'hello' }),
    }))
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toBe('Invalid request body')
    expect(data.details).toBeUndefined()
  })
  describe('audit rows never hold usernames, bridge text or client addresses (#2138)', () => {
    const USERNAME = 'alice.42'
    let bridge: Server
    let bridgeUrl: string
    let reply = { status: 400, body: '' }

    beforeAll(async () => {
      bridge = createServer((_req, res) => {
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(reply.body)
      })
      await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve))
      bridgeUrl = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`
    })

    afterAll(async () => {
      await new Promise((resolve) => bridge.close(resolve))
    })

    function appWithBridge() {
      return buildRoutes(
        auth,
        TOKEN_SECRET,
        store,
        { bridgeUrl, bridgeApiKey: '', registeredNumber: '+15550000000' },
        audit
      )
    }

    async function notifyAndReadAudit() {
      const hash = await store.register(USERNAME)
      const res = await appWithBridge().fetch(new Request('http://localhost/notify', {
        method: 'POST',
        headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ identifierHash: hash, message: 'hello' }),
      }))
      expect(res.status).toBe(502)
      const rows = await ctx.db.select().from(signalAuditLog)
      return rows.filter((r) => r.action === 'notify_failed')
    }

    test.each([
      [400, `{"error":"Unregistered user ${USERNAME}"}`, 'unregistered'],
      [429, `{"error":"Rate Limit Exceeded: ${USERNAME}"}`, 'rate_limited'],
      [400, `{"error":"Failed to send message due to untrusted identity of ${USERNAME}"}`, 'untrusted_identity'],
      [500, `{"error":"something odd happened to ${USERNAME}"}`, 'http_500'],
    ])('bridge %i reply naming the recipient is stored as the code %s', async (status, body, code) => {
      reply = { status, body }
      const failed = await notifyAndReadAudit()
      expect(failed).toHaveLength(1)
      expect(failed[0].errorMessage).toBe(code)
      const everything = JSON.stringify(await ctx.db.select().from(signalAuditLog))
      expect(everything).not.toContain('alice.42')
    })

    describe('the disappearing timer is set on the conversation, not sent on the message (#3508)', () => {
      interface Seen {
        method: string
        url: string
        body: Record<string, unknown>
      }
      let seen: Seen[]
      let putReply: { status: number; body: string }
      let timerBridge: Server
      let timerBridgeUrl: string

      beforeAll(async () => {
        timerBridge = createServer((req, res) => {
          const chunks: Buffer[] = []
          req.on('data', (d: Buffer) => chunks.push(d))
          req.on('end', () => {
            seen.push({
              method: req.method ?? '',
              url: req.url ?? '',
              body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
            })
            const r = req.method === 'PUT' ? putReply : { status: 201, body: '{"timestamp":1}' }
            res.writeHead(r.status, { 'content-type': 'application/json' })
            res.end(r.body)
          })
        })
        await new Promise<void>((resolve) => timerBridge.listen(0, '127.0.0.1', resolve))
        timerBridgeUrl = `http://127.0.0.1:${(timerBridge.address() as AddressInfo).port}`
      })

      afterAll(async () => {
        await new Promise((resolve) => timerBridge.close(resolve))
      })

      beforeEach(() => {
        seen = []
        putReply = { status: 204, body: '' }
      })

      function notify(app: ReturnType<typeof buildRoutes>, hash: string, timer?: number) {
        return app.fetch(new Request('http://localhost/notify', {
          method: 'POST',
          headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ identifierHash: hash, message: 'hello', disappearingTimerSeconds: timer }),
        }))
      }

      function app() {
        return buildRoutes(
          auth, TOKEN_SECRET, store,
          { bridgeUrl: timerBridgeUrl, bridgeApiKey: '', registeredNumber: '+15550000000' },
          audit
        )
      }

      test('the contacts call precedes the send and the send has no message_timer', async () => {
        const hash = await store.register(USERNAME)
        const res = await notify(app(), hash, 86400)
        expect(res.status).toBe(200)
        expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
          `PUT /v1/contacts/${encodeURIComponent('+15550000000')}`,
          'POST /v2/send',
        ])
        expect(seen[0].body).toEqual({ recipient: `u:${USERNAME}`, expiration_in_seconds: 86400 })
        expect(Object.keys(seen[1].body)).not.toContain('message_timer')
      })

      test('the timer is set once per recipient and again when the configured value changes', async () => {
        const hash = await store.register(USERNAME)
        const a = app()
        for (const timer of [3600, 3600, 3600, 7200, 7200]) expect((await notify(a, hash, timer)).status).toBe(200)
        expect(seen.filter((r) => r.method === 'PUT').map((r) => r.body.expiration_in_seconds)).toEqual([3600, 7200])
        expect(seen.filter((r) => r.method === 'POST')).toHaveLength(5)
      })

      test('0 turns the timer off', async () => {
        const hash = await store.register(USERNAME)
        expect((await notify(app(), hash, 0)).status).toBe(200)
        expect(seen[0].body).toEqual({ recipient: `u:${USERNAME}`, expiration_in_seconds: 0 })
      })

      test('no configured timer leaves the conversation alone', async () => {
        const hash = await store.register(USERNAME)
        expect((await notify(app(), hash)).status).toBe(200)
        expect(seen.map((r) => r.method)).toEqual(['POST'])
      })

      test('a timer that could not be set is an audited failure and the message is not sent', async () => {
        const hash = await store.register(USERNAME)
        putReply = { status: 400, body: `{"error":"Unregistered user ${USERNAME}"}` }
        const errors: string[] = []
        const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errors.push(a.join(' ')))
        let res: Response
        try {
          res = await notify(app(), hash, 86400)
        } finally {
          spy.mockRestore()
        }
        expect(res.status).toBe(502)
        expect(seen.map((r) => r.method)).toEqual(['PUT'])
        const failed = (await ctx.db.select().from(signalAuditLog)).filter((r) => r.action === 'notify_failed')
        expect(failed).toHaveLength(1)
        expect(failed[0].errorMessage).toBe('expiration_failed')
        expect(errors.join('\n')).toContain('unregistered')
        expect(errors.join('\n')).not.toContain('alice.42')
        expect(JSON.stringify(await ctx.db.select().from(signalAuditLog))).not.toContain('alice.42')
      })

      test('a failed timer set is retried by the next message', async () => {
        const hash = await store.register(USERNAME)
        const a = app()
        putReply = { status: 500, body: '' }
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        try {
          expect((await notify(a, hash, 3600)).status).toBe(502)
        } finally {
          spy.mockRestore()
        }
        putReply = { status: 204, body: '' }
        expect((await notify(a, hash, 3600)).status).toBe(200)
        expect(seen.map((r) => r.method)).toEqual(['PUT', 'PUT', 'POST'])
      })
    })

    test('rotating the bearer token leaves stored identifiers readable', async () => {
      reply = { status: 200, body: '{}' }
      const hash = await store.register(USERNAME)
      // The store is keyed by the at-rest secret, so a new bearer token (old one kept as previous)
      // changes nothing about which rows can be opened.
      const rotated = buildRoutes(
        { apiKey: 'brand-new-bearer', apiKeyPrevious: API_KEY },
        TOKEN_SECRET,
        store,
        { bridgeUrl, bridgeApiKey: '', registeredNumber: '+15550000000' },
        audit
      )
      for (const key of ['brand-new-bearer', API_KEY]) {
        const res = await rotated.fetch(new Request('http://localhost/notify', {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ identifierHash: hash, message: 'hello' }),
        }))
        expect(res.status).toBe(200)
      }
    })

    test('an unreachable bridge is stored as a code, not the network error text', async () => {
      const app = buildRoutes(
        auth, TOKEN_SECRET, store,
        { bridgeUrl: 'http://127.0.0.1:1', bridgeApiKey: '', registeredNumber: '+15550000000' },
        audit
      )
      const hash = await store.register(USERNAME)
      const res = await app.fetch(new Request('http://localhost/notify', {
        method: 'POST',
        headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ identifierHash: hash, message: 'hello' }),
      }))
      expect(res.status).toBe(502)
      const [row] = (await ctx.db.select().from(signalAuditLog)).filter((r) => r.action === 'notify_failed')
      expect(row.errorMessage).toBe('bridge_unreachable')
    })

    test('rate_limited audit rows name the route only — no client address', async () => {
      const limiter = {
        unauthenticated: new RateLimiter(1, 60_000),
        notify: new RateLimiter(1, 60_000),
        check: new RateLimiter(1, 60_000),
        unregister: new RateLimiter(1, 60_000),
        confirm: new RateLimiter(1, 60_000),
        match: new RateLimiter(1, 60_000),
      }
      const app = buildRoutes(
        auth, TOKEN_SECRET, store,
        { bridgeUrl, bridgeApiKey: '', registeredNumber: '+15550000000' },
        audit, limiter
      )
      const headers = { authorization: `Bearer ${API_KEY}`, 'x-forwarded-for': '203.0.113.77' }
      const calls: Array<[string, RequestInit]> = [
        ['http://localhost/register-client', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.77', 'content-type': 'application/json' }, body: '{}' }],
        ['http://localhost/check/h', { headers }],
        ['http://localhost/unregister/h', { method: 'DELETE', headers }],
        ['http://localhost/notify', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' }],
        ['http://localhost/confirm/h', { method: 'POST', headers }],
        ['http://localhost/match', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' }],
      ]
      for (const [url, init] of calls) {
        await app.fetch(new Request(url, init))
        expect((await app.fetch(new Request(url, init))).status).toBe(429)
      }
      const rows = (await ctx.db.select().from(signalAuditLog)).filter((r) => r.action === 'rate_limited')
      expect(rows.map((r) => r.metadata).sort()).toEqual(['check', 'confirm', 'match', 'notify', 'register', 'unregister'])
      expect(JSON.stringify(rows)).not.toContain('203.0.113.77')
    })
  })
})
