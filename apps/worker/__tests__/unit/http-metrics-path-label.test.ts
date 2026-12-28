/**
 * #2375: the `path` label of the HTTP metrics is the ROUTE PATTERN that handled
 * the request, never the concrete path.
 *
 * Read from the real app, with only the database driver stubbed (as
 * app-mounts.test.ts does), so "the pattern" is whatever `app.ts` really
 * registered, including the `/api/hubs/:hubId` prefix of hub-scoped routers.
 * Requests are unauthenticated: the label must be bounded whatever the sender
 * types, and a request nobody authenticated is exactly the one that can type
 * anything.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@worker/db', () => ({
  createDatabase: vi.fn(),
  getDb: vi.fn(),
  closeDb: vi.fn(),
  schema: {},
}))

import { Hono } from 'hono'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'
import realApp from '@worker/app'
import type { AppEnv } from '@worker/types'
import { httpMetrics } from '@worker/middleware/http-metrics'
import { parseSeries, scrapeText } from '../helpers/metrics-scrape'

/**
 * The server bootstrap injects the service registry in front of the app. These
 * requests carry no credentials, so nothing may be read from it: any property
 * access on a service fails the test instead of answering for it.
 */
const services = new Proxy({}, {
  get: (_t, name) => {
    throw new Error(`unauthenticated request reached services.${String(name)}`)
  },
})
const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  c.set('services', services as never)
  await next()
})
app.route('/', realApp)

const ENV = { ENVIRONMENT: 'production', METRICS_SCRAPE_TOKEN: 'scrape-token' } as never

const ASTERISK_ID = '1730000000.42'
const PROVIDER_SID = `RE${'0123456789abcdef'.repeat(2)}`
const SM_SID = `SM${'fedcba9876543210'.repeat(2)}`

async function pathLabels(): Promise<string[]> {
  const res = await app.request('/api/metrics/prometheus', { headers: { Authorization: 'Bearer scrape-token' } }, ENV)
  expect(res.status).toBe(200)
  const labels = new Set<string>()
  for (const key of parseSeries(await res.text()).keys()) {
    const m = /^llamenos_http_request_duration_seconds_count\{.*?path="((?:[^"\\]|\\.)*)"/.exec(key)
    if (m) labels.add(m[1])
  }
  return [...labels]
}

describe('llamenos_http_request_duration_seconds{path}, the real app', () => {
  it('is the route pattern that answered, never a provider id', async () => {
    // Public routes that take an id in the path: the sender chooses every byte of it.
    await app.request(`/api/provision/rooms/${PROVIDER_SID}`, {}, ENV)
    await app.request(`/api/provision/rooms/${ASTERISK_ID}`, {}, ENV)
    // A hub-scoped route, unauthenticated: answered by the auth middleware, so it carries
    // that middleware's pattern, which is a registered one too.
    await app.request(`/api/hubs/${ASTERISK_ID}/calls/${PROVIDER_SID}`, {}, ENV)
    // Nothing registered.
    await app.request(`/api/definitely/not/a/route/${SM_SID}`, {}, ENV)

    const labels = await pathLabels()

    expect(labels).toContain('/api/provision/rooms/:id')
    expect(labels).toContain('/api/*')

    const joined = labels.join('\n')
    expect(joined).not.toContain(ASTERISK_ID)
    expect(joined).not.toContain(PROVIDER_SID)
    expect(joined).not.toContain(SM_SID)
    expect(joined).not.toMatch(/[0-9a-f]{32}/i)
    expect(joined).not.toMatch(/\d{9,}\.\d+/)
  })

  it('an unmatched path is the one fallback pattern, however many distinct paths are tried', async () => {
    await app.request('/api/nothing-here-0', {}, ENV)
    const before = await pathLabels()
    for (let i = 1; i < 25; i++) await app.request(`/api/nothing-here-${i}/${SM_SID}${i}`, {}, ENV)
    expect(await pathLabels()).toEqual(before)
    expect(before).toContain('/api/*')
  })

  it('a generated-speech path (one per CAPTCHA) is its one route pattern, with no special case', async () => {
    await app.request('/api/ivr-speech/some-tag/en/digit-1234', {}, ENV)
    const labels = await pathLabels()
    expect(labels).toContain('/api/ivr-speech/:tag/:locale/:clip')
    expect(labels.join('\n')).not.toContain('digit-1234')
  })

  it('a quote in a path cannot break the exposition', async () => {
    await app.request('/api/x%22%7D%0Ainjected%201', {}, ENV)
    const text = await scrapeText()
    const sample = /^[A-Za-z_:][A-Za-z0-9_:]*(\{([A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*"(,|(?=\})))*\})? (-?\d+(\.\d+)?([eE][+-]?\d+)?|NaN|[+-]Inf)$/
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue
      expect(line).toMatch(sample)
    }
    expect(text).not.toContain('injected')
  })
})

describe('httpMetrics: the mounted pattern of a hub-scoped route', () => {
  // The same mount shape as app.ts: a router mounted under `/hubs/:hubId`, itself mounted
  // under `/api`, with the metrics middleware on the `/api` router. `routePath(c)` read
  // after `next()` must give the FULL pattern of the handler that ran.
  const calls = new Hono<AppEnv>()
  calls.get('/active', (c) => c.json({ which: 'active' }))
  calls.get('/:callId', (c) => c.json({ which: 'by-id' }))
  calls.post('/:callId/answer', (c) => c.json({ ok: true }))
  const hubScoped = new Hono<AppEnv>()
  hubScoped.route('/calls', calls)
  const api = new Hono<AppEnv>()
  api.use('*', httpMetrics)
  api.route('/hubs/:hubId', hubScoped)
  const mini = new Hono<AppEnv>()
  mini.route('/api', api)

  it('carries the /api/hubs/:hubId prefix and the pattern of the handler that answered', async () => {
    await mini.request(`/api/hubs/${ASTERISK_ID}/calls/${PROVIDER_SID}`)
    await mini.request(`/api/hubs/${ASTERISK_ID}/calls/${PROVIDER_SID}/answer`, { method: 'POST' })
    // `/active` is also matched by `/:callId` (registered later); the one that RAN is `/active`.
    await mini.request(`/api/hubs/${ASTERISK_ID}/calls/active`)

    const labels = await pathLabels()
    expect(labels).toContain('/api/hubs/:hubId/calls/:callId')
    expect(labels).toContain('/api/hubs/:hubId/calls/:callId/answer')
    expect(labels).toContain('/api/hubs/:hubId/calls/active')
  })
})
