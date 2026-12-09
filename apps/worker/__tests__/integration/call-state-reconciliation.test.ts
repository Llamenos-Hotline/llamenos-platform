/**
 * A call whose provider never sent the final status callback (#3510) — real PostgreSQL.
 *
 * A call stays `in-progress` until the provider's final callback arrives, and while it is its
 * answering volunteer is `busy`: `resolveRingableVolunteers` filters them out of ringing
 * (`getBusyPubkeys`). Lose the callback and, until the 2-hour TTL, nobody on a small hotline is
 * rung at all. `reconcileInProgressCalls` asks the provider whether such a call is still up.
 *
 * The two properties that matter, and they pull opposite ways:
 *
 *   1. a call whose provider says it ended is settled within the reconciliation window, and its
 *      volunteer is ringable again;
 *   2. a call whose provider says it is STILL UP is never settled, however long it has run —
 *      settling a live call frees a volunteer who is talking to a caller in crisis.
 *
 * The clock is driven, never slept on: only `Date` is faked (`vi.setSystemTime`), so Postgres'
 * own timers are untouched, and each pass runs the instant the clock has been moved. The
 * "provider" is a stub adapter whose answer the test sets per call — the real adapters' reading
 * of each provider's response is pinned in `unit/provider-call-state.test.ts`.
 *
 * Each run uses an isolated schema that is dropped on teardown.
 */
import '../../db/pg-array-patch'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { CallsService, RECONCILE_AFTER_MS } from '../../services/calls'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import type { ProviderCallState, TelephonyAdapter } from '../../telephony/adapter'
import { requireDatabaseUrl } from '../helpers/database-url'
import { createSchemaTables } from '../helpers/schema-ddl'

// CallsService seals §2.5 metadata via lib/crypto, which loads the Rust library through bun:ffi —
// unavailable under Vitest's Node runtime. Same mock the other integration suites use.
vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const DATABASE_URL = requireDatabaseUrl()

const TEST_SCHEMA = `test_callstate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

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

let adminSql: ReturnType<typeof postgres>
let testSql: ReturnType<typeof postgres>
let calls: CallsService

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
})

afterAll(async () => {
  await adminSql`DROP SCHEMA IF EXISTS ${adminSql(TEST_SCHEMA)} CASCADE`
  await adminSql.end()
  await testSql.end()
})

// Only `Date` is faked: the postgres driver's own timers must keep running.
const T0 = new Date('2026-12-09T09:00:00.000Z')
const MIN = 60 * 1000

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  await testSql`TRUNCATE TABLE active_calls, call_records, call_tokens`
})

afterEach(() => {
  vi.useRealTimers()
})

/** Move the (faked) clock to `minutes` after the test began. */
const clockAt = (minutes: number) => vi.setSystemTime(new Date(T0.getTime() + minutes * MIN))

const HUB = 'hub-state'
const VOLUNTEER = 'a'.repeat(64)
const OTHER_VOLUNTEER = 'b'.repeat(64)

/**
 * A telephony provider the test controls: what it says about each call, and every lookup made.
 * `answers[callId]` is the provider's state, or an Error for a lookup that fails.
 */
function provider(answers: Record<string, ProviderCallState | Error>) {
  const asked: string[] = []
  const adapter = {
    async getCallState(callSid: string): Promise<ProviderCallState> {
      asked.push(callSid)
      const answer = answers[callSid]
      if (answer === undefined) throw new Error(`no answer scripted for ${callSid}`)
      if (answer instanceof Error) throw answer
      return answer
    },
  } as unknown as TelephonyAdapter
  return { adapter, asked, answers }
}

/** An answered, in-progress call at the current (faked) time, as the answer route leaves it. */
async function answeredCall(callId: string, volunteer = VOLUNTEER, hubId = HUB) {
  await calls.addCall(hubId, { callId, callerNumberSealed: null })
  // The row's own timestamps come from the database clock; pin them to the faked one.
  await testSql`UPDATE active_calls SET started_at = ${new Date().toISOString()}::timestamptz WHERE call_id = ${callId}`
  await calls.answerCall(hubId, callId, volunteer)
  await testSql`UPDATE active_calls SET answered_at = ${new Date().toISOString()}::timestamptz WHERE call_id = ${callId}`
}

const activeIds = async () =>
  (await testSql<{ call_id: string }[]>`SELECT call_id FROM active_calls ORDER BY call_id`).map((r) => r.call_id)
const record = async (callId: string) =>
  (await testSql<{ status: string; answered_by: string | null; ended_at: Date | string; duration: number }[]>`
    SELECT status, answered_by, ended_at, duration FROM call_records WHERE call_id = ${callId}`)[0]

describe('a call whose final status callback never arrived (#3510)', () => {
  it('is settled within the reconciliation window, and its volunteer is ringable again', async () => {
    await answeredCall('CA-dropped')
    expect(await calls.getBusyPubkeys()).toEqual(new Set([VOLUNTEER]))

    // The call ended 2 minutes in; the provider says so, but the callback never reached us.
    const providerSaysEndedAt = new Date(T0.getTime() + 2 * MIN)
    const { adapter, asked } = provider({ 'CA-dropped': { state: 'ended', endedAt: providerSaysEndedAt } })

    // Inside the window nothing is asked, so nothing can be settled yet: the volunteer is still busy.
    clockAt(RECONCILE_AFTER_MS / MIN - 1)
    expect(await calls.reconcileInProgressCalls(async () => adapter)).toEqual({ settled: 0, live: 0, unsupported: 0, unanswered: 0 })
    expect(asked).toEqual([])
    expect(await calls.getBusyPubkeys()).toEqual(new Set([VOLUNTEER]))

    // One reaper tick after the window opens, the call is settled.
    clockAt(RECONCILE_AFTER_MS / MIN + 2)
    expect(await calls.reconcileInProgressCalls(async () => adapter)).toEqual({ settled: 1, live: 0, unsupported: 0, unanswered: 0 })

    // What ringing consults: the volunteer is no longer busy, and the live row is gone.
    expect(await calls.getBusyPubkeys()).toEqual(new Set())
    expect(await activeIds()).toEqual([])

    // And the record is what the callback would have left: completed, by that volunteer, to the
    // provider's own end time rather than to whenever we noticed.
    const settled = await record('CA-dropped')
    expect(settled).toMatchObject({ status: 'completed', answered_by: VOLUNTEER, duration: 2 * 60 })
    expect(new Date(settled.ended_at).toISOString()).toBe(providerSaysEndedAt.toISOString())
  })

  it('is NEVER settled early while it is a genuinely long call: the provider says it is up, so it stays', async () => {
    await answeredCall('CA-long')
    const { adapter, asked } = provider({ 'CA-long': { state: 'live' } })

    // Across the whole life of the call — well past the window, and up to the TTL — every pass
    // asks, and every pass leaves the call and its volunteer exactly as they were.
    for (const minute of [6, 8, 30, 61, 90, 118]) {
      clockAt(minute)
      expect(await calls.reconcileInProgressCalls(async () => adapter)).toEqual({ settled: 0, live: 1, unsupported: 0, unanswered: 0 })
      expect(await activeIds()).toEqual(['CA-long'])
      expect(await calls.getBusyPubkeys()).toEqual(new Set([VOLUNTEER]))
      expect(await record('CA-long')).toBeUndefined()
    }
    expect(asked).toHaveLength(6)
  })

  it('is not asked about at all before it has been up for the window — a short call never costs a lookup', async () => {
    await answeredCall('CA-short')
    const { adapter, asked } = provider({ 'CA-short': { state: 'ended' } })
    clockAt(RECONCILE_AFTER_MS / MIN - 0.5)
    await calls.reconcileInProgressCalls(async () => adapter)
    expect(asked).toEqual([])
    expect(await activeIds()).toEqual(['CA-short'])
  })

  it('counts the window from the answer, not from the moment the caller dialled in', async () => {
    // Rang for 4 minutes before it was picked up: 3 minutes into the conversation at minute 7.
    await calls.addCall(HUB, { callId: 'CA-late-answer', callerNumberSealed: null })
    await testSql`UPDATE active_calls SET started_at = ${T0.toISOString()}::timestamptz WHERE call_id = 'CA-late-answer'`
    clockAt(4)
    await calls.answerCall(HUB, 'CA-late-answer', VOLUNTEER)
    await testSql`UPDATE active_calls SET answered_at = ${new Date().toISOString()}::timestamptz WHERE call_id = 'CA-late-answer'`

    const { adapter, asked } = provider({ 'CA-late-answer': { state: 'ended' } })
    clockAt(7)
    await calls.reconcileInProgressCalls(async () => adapter)
    expect(asked).toEqual([])
    clockAt(4 + RECONCILE_AFTER_MS / MIN + 1)
    expect(await calls.reconcileInProgressCalls(async () => adapter)).toMatchObject({ settled: 1 })
  })

  it('only ever asks about in-progress calls: a ringing or voicemail call is left to its own rules', async () => {
    await calls.addCall(HUB, { callId: 'CA-ringing', callerNumberSealed: null })
    await calls.addCall(HUB, { callId: 'CA-voicemail', callerNumberSealed: null })
    await calls.markLeftQueue(HUB, 'CA-voicemail')
    const { adapter, asked } = provider({})
    clockAt(60)
    expect(await calls.reconcileInProgressCalls(async () => adapter)).toEqual({ settled: 0, live: 0, unsupported: 0, unanswered: 0 })
    expect(asked).toEqual([])
  })

  describe('whenever the provider cannot vouch for the call being over, the call is left alone', () => {
    it('a lookup that fails is not an answer — the call stays, and the next pass asks again', async () => {
      await answeredCall('CA-flaky')
      const { adapter, asked, answers } = provider({ 'CA-flaky': new Error('Twilio call state unavailable: 503') })
      clockAt(10)
      expect(await calls.reconcileInProgressCalls(async () => adapter)).toEqual({ settled: 0, live: 0, unsupported: 0, unanswered: 1 })
      expect(await activeIds()).toEqual(['CA-flaky'])
      expect(await calls.getBusyPubkeys()).toEqual(new Set([VOLUNTEER]))

      answers['CA-flaky'] = { state: 'ended' }
      clockAt(12)
      expect(await calls.reconcileInProgressCalls(async () => adapter)).toMatchObject({ settled: 1 })
      expect(asked).toEqual(['CA-flaky', 'CA-flaky'])
    })

    it('an adapter with no status lookup (Asterisk, FreeSWITCH) is not reconciled: the TTL stays its backstop', async () => {
      await answeredCall('CA-sip')
      const noLookup = {} as unknown as TelephonyAdapter
      clockAt(110)
      expect(await calls.reconcileInProgressCalls(async () => noLookup)).toEqual({ settled: 0, live: 0, unsupported: 1, unanswered: 0 })
      expect(await calls.getBusyPubkeys()).toEqual(new Set([VOLUNTEER]))

      // …and the existing backstop still ends it, at the TTL, for every adapter alike.
      clockAt(121)
      expect(await calls.getBusyPubkeys()).toEqual(new Set())
      expect(await calls.reapStaleCalls()).toBe(1)
      expect(await record('CA-sip')).toMatchObject({ status: 'completed' })
    })

    it('a hub with no resolvable adapter is left alone, and never stops the pass', async () => {
      await answeredCall('CA-unresolved', VOLUNTEER, 'hub-unresolved')
      await answeredCall('CA-resolved', OTHER_VOLUNTEER)
      const { adapter } = provider({ 'CA-resolved': { state: 'ended' } })
      clockAt(10)
      const outcome = await calls.reconcileInProgressCalls(async (hubId) => {
        if (hubId === 'hub-unresolved') throw new Error('provider config unreadable')
        return adapter
      })
      expect(outcome).toEqual({ settled: 1, live: 0, unsupported: 1, unanswered: 0 })
      expect(await activeIds()).toEqual(['CA-unresolved'])

      expect(await calls.reconcileInProgressCalls(async (hubId) => (hubId === 'hub-unresolved' ? null : adapter)))
        .toEqual({ settled: 0, live: 0, unsupported: 1, unanswered: 0 })
    })
  })

  it('settles only the call the provider says is over, and each against its own hub\'s adapter', async () => {
    await answeredCall('CA-over', VOLUNTEER, 'hub-1')
    await answeredCall('CA-up', OTHER_VOLUNTEER, 'hub-2')
    const hub1 = provider({ 'CA-over': { state: 'ended' } })
    const hub2 = provider({ 'CA-up': { state: 'live' } })
    clockAt(20)
    const outcome = await calls.reconcileInProgressCalls(async (hubId) => (hubId === 'hub-1' ? hub1.adapter : hub2.adapter))
    expect(outcome).toEqual({ settled: 1, live: 1, unsupported: 0, unanswered: 0 })
    expect(hub1.asked).toEqual(['CA-over'])
    expect(hub2.asked).toEqual(['CA-up'])
    expect(await activeIds()).toEqual(['CA-up'])
    expect(await calls.getBusyPubkeys()).toEqual(new Set([OTHER_VOLUNTEER]))
  })

  it('does not fail when the real callback ends the call while the provider is being asked', async () => {
    await answeredCall('CA-race')
    const adapter = {
      async getCallState() {
        await calls.endCall(HUB, 'CA-race') // the late callback lands mid-lookup
        return { state: 'ended' } as const
      },
    } as unknown as TelephonyAdapter
    clockAt(10)
    expect(await calls.reconcileInProgressCalls(async () => adapter)).toEqual({ settled: 0, live: 0, unsupported: 0, unanswered: 0 })
    expect(await record('CA-race')).toMatchObject({ status: 'completed' })
  })

  describe('the end time the provider reports is believed only when it is possible', () => {
    it.each([
      ['in the future', 500],
      ['before the call began', -30],
    ])('a time %s falls back to when it was noticed', async (_label, offsetMinutes) => {
      await answeredCall('CA-odd-time')
      const { adapter } = provider({ 'CA-odd-time': { state: 'ended', endedAt: new Date(T0.getTime() + offsetMinutes * MIN) } })
      clockAt(10)
      await calls.reconcileInProgressCalls(async () => adapter)
      const settled = await record('CA-odd-time')
      expect(new Date(settled.ended_at).toISOString()).toBe(new Date(T0.getTime() + 10 * MIN).toISOString())
      expect(settled.duration).toBe(10 * 60)
    })
  })
})
