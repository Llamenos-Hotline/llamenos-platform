/**
 * #2367 — which settings a hub can reach, read from the real route table.
 *
 * `routes/settings.ts` and `routes/entity-schema.ts` used to be ONE router each,
 * mounted at `/api/settings` and again at `/api/hubs/:hubId/settings`. Under the
 * hub mount the caller's permissions are the hub-resolved set, the default hub
 * admin role holds `settings:*`, and the handlers whose service call takes no hub
 * id wrote the deployment row — so a hub admin rewrote every hub's messaging
 * sender credentials, the login policy, the custom-field vocabulary, TTLs and
 * more through their own hub's URL.
 *
 * The fix splits each router by scope and mounts the deployment half only
 * unscoped. This test pins that split against `apps/worker/app.ts` itself (not a
 * hand-built copy of its mounts):
 *
 *   - the settings routes reachable under a hub are EXACTLY the allowlist below.
 *     A new handler that lands on the hub-mounted router fails here until its
 *     author adds it — i.e. decides, visibly, that it writes per-hub state;
 *   - every deployment-wide route is mounted unscoped and NOT under a hub.
 *
 * What the rows actually do when called is pinned against PostgreSQL by
 * `__tests__/integration-bun/settings-scope.test.ts`.
 */
import { describe, it, expect, vi } from 'vitest'

// app.ts imports the Bun-native db driver; only the route TABLE is read here.
vi.mock('@worker/db', () => ({
  createDatabase: vi.fn(),
  getDb: vi.fn(),
  closeDb: vi.fn(),
  schema: {},
}))

import app from '@worker/app'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import entitySchemaRoutes from '@worker/routes/entity-schema'

const HUB = '/api/hubs/:hubId/settings'
const PLATFORM = '/api/settings'

const routes: Set<string> = (() => {
  const seen = new Set<string>()
  for (const r of (app as unknown as { routes: { method: string; path: string }[] }).routes) {
    if (r.method === 'ALL') continue
    seen.add(`${r.method} ${r.path}`)
  }
  return seen
})()

const under = (prefix: string) =>
  [...routes].filter(r => r.split(' ')[1].startsWith(`${prefix}/`)).map(r => r.replace(prefix, '')).sort()

/**
 * Settings a hub has its own value of, layered over a platform default — or,
 * for the CMS, rows keyed by hub. Nothing in this list may write the deployment
 * row when reached through `/hubs/:hubId`.
 */
const HUB_REACHABLE = [
  'DELETE /cms/entity-types/:id',
  'DELETE /cms/relationship-types/:id',
  'DELETE /cms/report-types/:id',
  'DELETE /ivr-audio/:promptType/:language',
  'GET /call',
  'GET /call-history-access',
  'GET /cms/auto-assignment',
  'GET /cms/case-management',
  'GET /cms/entity-types',
  'GET /cms/entity-types/:id',
  'GET /cms/relationship-types',
  'GET /cms/report-types',
  'GET /cms/report-types/:id',
  'GET /cms/templates',
  'GET /cms/templates/:id',
  'GET /cms/templates/updates',
  // A deployment-wide READ every member needs to write a note; a hub-only
  // member has no global role to read it unscoped (iOS NotesViewModel).
  'GET /custom-fields',
  'GET /ivr-audio',
  'GET /ivr-audio/:promptType/:language',
  'GET /ivr-languages',
  'GET /spam',
  'GET /telephony-provider',
  'GET /telephony-provider/recording-posture',
  'PATCH /call',
  'PATCH /call-history-access',
  'PATCH /cms/entity-types/:id',
  'PATCH /cms/entity-types/:id/customize',
  'PATCH /cms/relationship-types/:id',
  'PATCH /cms/report-types/:id',
  'PATCH /ivr-languages',
  'PATCH /spam',
  'PATCH /telephony-provider',
  'POST /cms/case-number',
  'POST /cms/entity-types',
  'POST /cms/relationship-types',
  'POST /cms/report-types',
  'POST /cms/templates/apply',
  'POST /telephony-provider/recording-posture/enforce',
  'POST /telephony-provider/test',
  'PUT /cms/auto-assignment',
  'PUT /cms/case-management',
  'PUT /ivr-audio/:promptType/:language',
].sort()

/**
 * Rows a hub owns outright, with no platform value behind them: the hub's own
 * roles (#2780), names sealed to the hub's `members` group (#2961). Unscoped,
 * the deployment lists only its seeded roles and writes none (#2177): custom
 * roles exist only inside a hub.
 */
const HUB_OWNED = [
  'DELETE /roles/:id',
  'GET /roles',
  'PATCH /roles/:id',
  'POST /roles',
].sort()

/** The hub-owned role writes: under a hub only. */
const HUB_OWNED_WRITES = ['DELETE /roles/:id', 'PATCH /roles/:id', 'POST /roles']

/**
 * Settings that exist ONLY per hub — no platform default to layer over, so not
 * mounted unscoped at all. The volunteer call-history access window (#1342)
 * bounds what a hub's members read of the hub's own calls: the hub's call alone.
 */
const HUB_ONLY = ['GET /call-history-access', 'PATCH /call-history-access']

/** Settings the whole deployment has exactly one of. Unscoped only. */
const DEPLOYMENT_ONLY = [
  'GET /transcription', 'PATCH /transcription',
  'PUT /custom-fields',
  'GET /webauthn', 'PATCH /webauthn',
  'GET /messaging', 'PATCH /messaging',
  'POST /messaging/test', 'POST /messaging/telegram/register-webhook',
  'GET /report-types', 'POST /report-types', 'PATCH /report-types/:id', 'DELETE /report-types/:id',
  'GET /users/:id/effective-permissions',
  'GET /permissions',
  'GET /migrations',
  'GET /ttl', 'PATCH /ttl',
  'GET /cleanup-metrics',
  'GET /geocoding', 'PUT /geocoding', 'GET /geocoding/test',
  'GET /cms/cross-hub', 'PUT /cms/cross-hub',
]

const at = (prefix: string, row: string) => {
  const [method, path] = row.split(' ')
  return `${method} ${prefix}${path}`
}

describe('settings reachable under /api/hubs/:hubId/settings (#2367)', () => {
  it('reads a populated route table', () => {
    // A table that stopped enumerating would make every "not mounted" below pass.
    expect(routes.size).toBeGreaterThan(700)
    expect(under(HUB).length).toBeGreaterThan(20)
  })

  it('are exactly the per-hub settings — a new one is a reviewed decision, not a default', () => {
    expect(under(HUB)).toEqual([...HUB_REACHABLE, ...HUB_OWNED].sort())
  })

  it.each(HUB_OWNED)('%s is mounted under a hub for its own roles', (row) => {
    expect(routes.has(at(HUB, row))).toBe(true)
  })

  it('lists the seeded roles unscoped, and writes no deployment-wide role (#2177)', () => {
    expect(routes.has(at(PLATFORM, 'GET /roles'))).toBe(true)
    for (const row of HUB_OWNED_WRITES) expect(routes.has(at(PLATFORM, row)), row).toBe(false)
    expect(routes.has(at(PLATFORM, 'POST /roles/:id/envelopes'))).toBe(false)
  })

  it('no longer lets the server create a template\'s roles itself (#2780)', () => {
    // It wrote each suggested role's name in the clear; the client seals them now.
    for (const prefix of [HUB, PLATFORM]) {
      expect(routes.has(at(prefix, 'POST /cms/roles/from-template'))).toBe(false)
    }
  })

  it.each(DEPLOYMENT_ONLY)('%s is mounted unscoped and absent under a hub', (row) => {
    expect(routes.has(at(PLATFORM, row))).toBe(true)
    expect(routes.has(at(HUB, row))).toBe(false)
  })

  it('still mounts every per-hub setting unscoped, as the platform default', () => {
    for (const row of HUB_REACHABLE.filter(r => !HUB_ONLY.includes(r))) expect(routes.has(at(PLATFORM, row)), row).toBe(true)
  })

  it.each(HUB_ONLY)('%s exists only under a hub — there is no platform value of it', (row) => {
    expect(routes.has(at(HUB, row))).toBe(true)
    expect(routes.has(at(PLATFORM, row))).toBe(false)
  })
})

/**
 * #3683 — what an UNSCOPED read of a per-hub setting answers.
 *
 * Every GET in HUB_REACHABLE is mounted unscoped as well, and the unscoped mount
 * has no hub in its path. There are exactly three answers, and each read is in
 * exactly one list, so a new read cannot ship without the author deciding:
 *
 *   - ROWS_OF_A_HUB: the rows belong to a hub. With no hub named the request is
 *     REFUSED (400) before any data is read. It used to drop the hub filter and
 *     answer with every hub's rows — one hub's member read the others' case schemas.
 *   - PLATFORM_DEFAULT: one deployment value a hub may override. Unscoped is the
 *     default itself — a single row, so no hub's data — and a hub's own value is
 *     read through the hub path.
 *   - NO_HUB_DATA: bundled content or a lookup by id; nothing is listed from a
 *     hub's rows, and a by-id read is bound to the hub the caller names.
 */
const ROWS_OF_A_HUB = [
  'GET /cms/entity-types',
  'GET /cms/relationship-types',
  'GET /cms/report-types',
]

const PLATFORM_DEFAULT = [
  'GET /call',
  'GET /call-history-access',
  'GET /cms/auto-assignment',
  'GET /cms/case-management',
  'GET /custom-fields',
  'GET /ivr-audio',
  'GET /ivr-languages',
  'GET /spam',
  'GET /telephony-provider',
  'GET /telephony-provider/recording-posture',
]

const NO_HUB_DATA = [
  'GET /cms/entity-types/:id',
  'GET /cms/report-types/:id',
  'GET /cms/templates',
  'GET /cms/templates/:id',
  'GET /cms/templates/updates',
  'GET /ivr-audio/:promptType/:language',
]

describe('an unscoped read of a per-hub setting names its hub or is refused (#3683)', () => {
  it('classifies every per-hub read, each exactly once', () => {
    const gets = HUB_REACHABLE.filter(r => r.startsWith('GET '))
    const classified = [...ROWS_OF_A_HUB, ...PLATFORM_DEFAULT, ...NO_HUB_DATA]
    expect([...classified].sort()).toEqual([...gets].sort())
    expect(new Set(classified).size).toBe(classified.length)
  })

  it.each(ROWS_OF_A_HUB)('%s is mounted unscoped and under a hub', (row) => {
    expect(routes.has(at(PLATFORM, row))).toBe(true)
    expect(routes.has(at(HUB, row))).toBe(true)
  })

  /**
   * The real router, mounted as `app.ts` mounts it unscoped, for a caller who holds every
   * permission. The services are a trap: a handler that reads anything before it has a hub
   * fails the test, so the refusal is proven to come before any row is selected.
   */
  const untouchedServices = new Proxy({}, {
    get: (_t, name) => { throw new Error(`unscoped list reached services.${String(name)}`) },
  })
  const unscopedApp = new Hono<AppEnv>()
  unscopedApp.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('permissions', ['*'])
    c.set('allRoles', [])
    c.set('user', { pubkey: 'a'.repeat(64), roles: ['role-super-admin'], hubRoles: [] } as unknown as AppEnv['Variables']['user'])
    c.set('services', untouchedServices as AppEnv['Variables']['services'])
    await next()
  })
  unscopedApp.route('/api/settings/cms', entitySchemaRoutes)

  it.each(ROWS_OF_A_HUB)('%s with no hub is refused with 400, before any row is read', async (row) => {
    const res = await unscopedApp.request(at(PLATFORM, row).split(' ')[1])
    expect(res.status).toBe(400)
  })
})
