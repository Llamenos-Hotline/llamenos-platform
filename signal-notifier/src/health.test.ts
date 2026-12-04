import { describe, expect, test, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { IdentifierStore } from './store'
import { buildHealthRoute } from './health'
import { createTestDb } from './test-helpers'

describe('health endpoint', () => {
  let ctx: Awaited<ReturnType<typeof createTestDb>>

  beforeAll(async () => {
    ctx = await createTestDb('health')
  })

  afterAll(async () => {
    await ctx.cleanup()
  })

  test('returns ok:true when PG is healthy (no operational metrics exposed)', async () => {
    const store = new IdentifierStore(ctx.db, 'health-test-secret')
    await store.register('h1', '+15551234567', 'phone')

    const app = buildHealthRoute(() => store.count())
    const res = await app.fetch(new Request('http://localhost/health'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  test('returns 503 with no error text when PG is down', async () => {
    const badSql = postgres('postgres://llamenos:dev@localhost:59999/nonexist', {
      max: 1,
      connect_timeout: 1,
    })
    const badStore = new IdentifierStore(drizzle(badSql) as never, 'secret')

    const app = buildHealthRoute(() => badStore.count())
    const res = await app.fetch(new Request('http://localhost/health'))
    expect(res.status).toBe(503)
    // The driver's message carries host, port and user; the unauthenticated caller gets none of it.
    expect(await res.json()).toEqual({ ok: false })

    await badSql.end()
  })

  test('a probe error naming a secret is not echoed', async () => {
    const app = buildHealthRoute(async () => {
      throw new Error('password authentication failed for user "llamenos" at db.internal:5432')
    })
    const res = await app.fetch(new Request('http://localhost/health'))
    expect(res.status).toBe(503)
    expect(JSON.stringify(await res.json())).not.toContain('db.internal')
  })
})
