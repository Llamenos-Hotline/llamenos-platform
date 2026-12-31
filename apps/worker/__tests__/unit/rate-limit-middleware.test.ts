/**
 * Unit tests for apps/worker/middleware/rate-limit.ts
 *
 * Focus: the `strict`/`webhook` tier identifier used as the rate-limit key
 * must come from the trusted-proxy-aware getClientIp() (apps/worker/lib/client-ip.ts),
 * not a raw, always-trusted client header. Before this fix an unauthenticated
 * caller could vary X-Forwarded-For (and, until #1606, CF-Connecting-IP) freely to both write an
 * unbounded number of api_rate_limits rows and dodge the limit entirely
 * (issue #1127).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types/infra'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'
import { rateLimit, type RateLimitTier } from '@worker/middleware/rate-limit'
import { hashIP } from '@worker/lib/crypto'
import { scrapeValue } from '../helpers/metrics-scrape'
import { fromProxy, trustTestProxy } from '../helpers/trusted-proxy'

function makeApp(
  checkApiRateLimit: ReturnType<typeof vi.fn>,
  env: Record<string, string> = {},
  tier: RateLimitTier = 'strict',
  pubkey?: string,
) {
  const app = new Hono<AppEnv>()
  const services = { rateLimits: { checkApiRateLimit } }

  app.use('*', async (c, next) => {
    c.set('services', services as never)
    if (pubkey) c.set('pubkey', pubkey)
    await next()
  })
  app.use('*', rateLimit(tier))
  app.get('/test', (c) => c.json({ ok: true }))

  return { app, env: { ENVIRONMENT: 'production', HMAC_SECRET: SECRET, ...env } as unknown as Record<string, string> }
}

const SECRET = 'a'.repeat(64)

describe('rate-limit middleware — client IP trust', () => {
  let checkApiRateLimit: ReturnType<typeof vi.fn>

  beforeEach(() => {
    checkApiRateLimit = vi.fn().mockResolvedValue({ limited: false, retryAfterSeconds: 0 })
  })

  it('ignores a client-supplied forwarded-for header when TRUST_PROXY_HEADERS is unset, so varying the header cannot change the rate-limit bucket', async () => {
    const { app, env } = makeApp(checkApiRateLimit)

    await app.request('/test', { headers: { 'X-Forwarded-For': '1.1.1.1' } }, env as never)
    await app.request('/test', { headers: { 'X-Forwarded-For': '2.2.2.2' } }, env as never)

    expect(checkApiRateLimit).toHaveBeenCalledTimes(2)
    const key1 = checkApiRateLimit.mock.calls[0][0] as string
    const key2 = checkApiRateLimit.mock.calls[1][0] as string
    // Both requests bucket on whatever getClientIp() falls back to (the test
    // runner's socket/fingerprint path), not the attacker-controlled header.
    expect(key1).toBe(key2)
  })

  it('honors X-Forwarded-For once TRUST_PROXY_HEADERS=true confirms a trusted reverse proxy sets it', async () => {
    const restore = trustTestProxy()
    try {
      const { app, env } = makeApp(checkApiRateLimit)

      await app.request(fromProxy(new Request('http://localhost/test', { headers: { 'X-Forwarded-For': '9.9.9.9' } })), undefined, env as never)

      const key = checkApiRateLimit.mock.calls[0][0] as string
      expect(key).toBe(`strict:${hashIP('9.9.9.9', SECRET)}`)
    } finally {
      restore()
    }
  })

  // #1606: replaces an assertion that CF-Connecting-IP IS honored under
  // TRUST_PROXY_HEADERS=true. Caddy now strips the header (it is never set by
  // a trusted hop in this architecture), but the app must not depend on that:
  // a caller reaching the app by any other route must still not be able to
  // pick its own bucket.
  it('still refuses CF-Connecting-IP under TRUST_PROXY_HEADERS=true, so a caller cannot move itself to a fresh bucket', async () => {
    const restore = trustTestProxy()
    try {
      const { app, env } = makeApp(checkApiRateLimit)

      await app.request(fromProxy(new Request('http://localhost/test', { headers: { 'X-Forwarded-For': '9.9.9.9', 'CF-Connecting-IP': '1.1.1.1' } })), undefined, env as never)
      await app.request(fromProxy(new Request('http://localhost/test', { headers: { 'X-Forwarded-For': '9.9.9.9', 'CF-Connecting-IP': '2.2.2.2' } })), undefined, env as never)

      const key1 = checkApiRateLimit.mock.calls[0][0] as string
      const key2 = checkApiRateLimit.mock.calls[1][0] as string
      expect(key1).toBe(key2)
      expect(key1).toBe(`strict:${hashIP('9.9.9.9', SECRET)}`)
    } finally {
      restore()
    }
  })

  // #4141: the key is stored in api_rate_limits, so it may not carry the address.
  it.each(['strict', 'webhook', 'poll'] as const)('stores a %s-tier key that is a keyed hash, with no client address in it', async (tier) => {
    const restore = trustTestProxy()
    try {
      const { app, env } = makeApp(checkApiRateLimit, {}, tier)
      const from = (ip: string) => fromProxy(new Request('http://localhost/test', { headers: { 'X-Forwarded-For': ip } }))

      for (const ip of ['203.0.113.7', '2001:db8::1']) await app.request(from(ip), undefined, env as never)
      // The TCP peer itself, and the header-built fingerprint of a request with no peer.
      await app.request(fromProxy(new Request('http://localhost/test'), '198.51.100.9'), undefined, env as never)
      await app.request('/test', { headers: { 'User-Agent': 'agent-under-test' } }, env as never)

      const keys = checkApiRateLimit.mock.calls.map((call) => call[0] as string)
      expect(keys).toHaveLength(4)
      for (const key of keys) expect(key).toMatch(new RegExp(`^${tier}:[0-9a-f]{24}$`))
      expect(new Set(keys).size).toBe(4)
    } finally {
      restore()
    }
  })

  // An IPv6 customer is given at least a /64, so counting single addresses counts nothing.
  it.each(['strict', 'webhook', 'poll'] as const)('counts one IPv6 /64 as one client in the %s tier', async (tier) => {
    const restore = trustTestProxy()
    try {
      const { app, env } = makeApp(checkApiRateLimit, {}, tier)
      const keyOf = async (ip: string) => {
        await app.request(fromProxy(new Request('http://localhost/test', { headers: { 'X-Forwarded-For': ip } })), undefined, env as never)
        return checkApiRateLimit.mock.calls.at(-1)?.[0] as string
      }
      const key = await keyOf('2001:db8:1:2::1')
      expect(await keyOf('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(key)
      expect(await keyOf('2001:db8:1:3::1')).not.toBe(key)
    } finally {
      restore()
    }
  })

  it('skips the rate-limit check entirely in development', async () => {
    const { app, env } = makeApp(checkApiRateLimit, { ENVIRONMENT: 'development' })

    const res = await app.request('/test', {}, env as never)

    expect(res.status).toBe(200)
    expect(checkApiRateLimit).not.toHaveBeenCalled()
  })

  it('returns 429 with Retry-After when the service reports the request is limited', async () => {
    checkApiRateLimit.mockResolvedValue({ limited: true, retryAfterSeconds: 42 })
    const { app, env } = makeApp(checkApiRateLimit)

    const res = await app.request('/test', {}, env as never)

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('42')
  })

  it('fails open when the rate-limit check itself errors: the request is served and the failure is counted', async () => {
    const before = await scrapeValue('llamenos_rate_limit_fail_open_total', '{tier="strict"}')
    checkApiRateLimit.mockRejectedValue(new Error('db down'))
    const { app, env } = makeApp(checkApiRateLimit)

    const res = await app.request('/test', {}, env as never)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true }) // the handler ran, body passed through
    // Asserted on the published series, not a logger spy (#2927).
    expect(await scrapeValue('llamenos_rate_limit_fail_open_total', '{tier="strict"}')).toBe(before + 1)
  })

  it('counts a fail-open under the tier that failed (write, keyed by the authenticated pubkey)', async () => {
    const write = () => scrapeValue('llamenos_rate_limit_fail_open_total', '{tier="write"}')
    const strict = () => scrapeValue('llamenos_rate_limit_fail_open_total', '{tier="strict"}')
    const [writeBefore, strictBefore] = [await write(), await strict()]
    checkApiRateLimit.mockRejectedValue(new Error('db down'))
    const { app, env } = makeApp(checkApiRateLimit, {}, 'write', 'a'.repeat(64))

    const res = await app.request('/test', {}, env as never)

    expect(res.status).toBe(200)
    expect(await write()).toBe(writeBefore + 1)
    expect(await strict()).toBe(strictBefore)
  })

  it('a healthy limiter counts nothing, and a limited request is a 429, not a fail-open', async () => {
    const before = await scrapeValue('llamenos_rate_limit_fail_open_total', '{tier="strict"}')
    const { app, env } = makeApp(checkApiRateLimit)
    await app.request('/test', {}, env as never)
    checkApiRateLimit.mockResolvedValue({ limited: true, retryAfterSeconds: 5 })
    expect((await app.request('/test', {}, env as never)).status).toBe(429)
    expect(await scrapeValue('llamenos_rate_limit_fail_open_total', '{tier="strict"}')).toBe(before)
  })
})
