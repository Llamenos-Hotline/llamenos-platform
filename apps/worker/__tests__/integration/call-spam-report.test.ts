/**
 * Reporting a call as spam must not break the hub's active-call list (#2028) — real PostgreSQL.
 *
 * `reportSpam` used to write `status: 'spam'` onto the `active_calls` row. `GET /calls/active`
 * then threw a ZodError projecting that real row (`'spam'` is not a `callRecordStatusSchema`
 * value) and answered 500 for every client polling the hub. The route unit tests could not
 * see it: their fixtures were shaped by the schema, not written by the service (#1129). This
 * suite drives the real service against the real table and reads the route's answer.
 */
import '../../db/pg-array-patch'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import callsRoutes from '../../routes/calls'
import { CallsService } from '../../services/calls'
import type { AppEnv } from '../../types'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { activeCallsResponseSchema } from '@protocol/schemas/calls'
import { requireDatabaseUrl } from '../helpers/database-url'
import { createSchemaTables } from '../helpers/schema-ddl'

// CallsService seals §2.5 metadata via lib/crypto, which loads the Rust library through
// bun:ffi — unavailable under Vitest's Node runtime. Same mock the other integration suites use.
vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const DATABASE_URL = requireDatabaseUrl()
const TEST_SCHEMA = `test_callspam_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

const JSONB_TYPE = {
  to: 3802,
  from: [3802],
  serialize: (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v)),
  parse: (v: string) => {
    try {
      return JSON.parse(v)
    } catch {
      return v
    }
  },
}

const TIMESTAMPTZ_TYPE = {
  to: 1184,
  from: [1114, 1184],
  serialize: (v: unknown) => (v instanceof Date ? v.toISOString() : String(v)),
  parse: (v: string) => new Date(v),
}

const HUB = 'hub-spam'
const VOLUNTEER = 'a'.repeat(64)
const REPORTER = 'b'.repeat(64)

let adminSql: ReturnType<typeof postgres>
let testSql: ReturnType<typeof postgres>
let calls: CallsService
let app: Hono<AppEnv>

beforeAll(async () => {
  adminSql = postgres(DATABASE_URL, { max: 1 })
  await createSchemaTables(adminSql, TEST_SCHEMA, [schema.activeCalls, schema.callRecords, schema.callTokens])

  testSql = postgres(DATABASE_URL, {
    max: 5,
    connection: { search_path: TEST_SCHEMA },
    types: { jsonb: JSONB_TYPE, timestamptz: TIMESTAMPTZ_TYPE },
  })
  const db = drizzle({ client: testSql, schema }) as unknown as Database
  calls = new CallsService(db)

  app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', VOLUNTEER)
    c.set('permissions', ['calls:read-active'])
    c.set('services', { calls } as unknown as AppEnv['Variables']['services'])
    c.set('allRoles', [])
    c.set('requestId', 'test-req-spam')
    c.set('hubId', HUB)
    await next()
  })
  app.route('/', callsRoutes)
})

afterAll(async () => {
  await adminSql`DROP SCHEMA IF EXISTS ${adminSql(TEST_SCHEMA)} CASCADE`
  await adminSql.end()
  await testSql.end()
})

beforeEach(async () => {
  await testSql`TRUNCATE TABLE active_calls, call_records`
})

async function answeredCall(callId: string) {
  await calls.addCall(HUB, { callId, callerNumberSealed: null })
  await calls.answerCall(HUB, callId, VOLUNTEER)
}

async function getActive() {
  const res = await app.request('/active')
  return { res, raw: await res.text() }
}

describe('GET /active after a call is reported as spam', () => {
  it('still answers 200, with the call still in progress and flagged', async () => {
    await answeredCall('CA-spam-1')
    await answeredCall('CA-other-1')

    await calls.reportSpam(HUB, 'CA-spam-1', REPORTER)

    const { res, raw } = await getActive()
    expect(res.status).toBe(200)
    const body = activeCallsResponseSchema.parse(JSON.parse(raw))
    const byId = new Map(body.calls.map((c) => [c.id, c]))
    expect(byId.get('CA-spam-1')).toMatchObject({ status: 'in-progress', spamReported: true })
    expect(byId.get('CA-other-1')).toMatchObject({ status: 'in-progress', spamReported: false })
    // Who reported it stays on the server.
    expect(raw).not.toContain(REPORTER)
  })

  it('flags a call that is still ringing without hiding it from the list', async () => {
    await calls.addCall(HUB, { callId: 'CA-spam-ring', callerNumberSealed: null })

    await calls.reportSpam(HUB, 'CA-spam-ring', REPORTER)

    const { res, raw } = await getActive()
    expect(res.status).toBe(200)
    expect(activeCallsResponseSchema.parse(JSON.parse(raw)).calls).toEqual([
      expect.objectContaining({ id: 'CA-spam-ring', status: 'ringing', spamReported: true }),
    ])
  })

  it('leaves a reported call hangable-up: ending it archives it as completed', async () => {
    await answeredCall('CA-spam-end')
    await calls.reportSpam(HUB, 'CA-spam-end', REPORTER)

    await calls.endCall(HUB, 'CA-spam-end')

    const history = await calls.listCallHistory(HUB)
    expect(history.calls).toEqual([
      expect.objectContaining({ callId: 'CA-spam-end', status: 'completed' }),
    ])
  })
})
