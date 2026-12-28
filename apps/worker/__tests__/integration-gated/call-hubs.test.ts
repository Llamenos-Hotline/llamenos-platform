/**
 * The hub an inbound call was accepted for (#3362) — the real CallsService on
 * the migrated `call_hubs` table. A mid-call webhook is refused unless
 * `getHubIdForCall` agrees with the hub its URL names, so what answers that
 * question before the call has rung is pinned here.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../../db/schema'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { CallsService } from '../../services/calls'
import { insertTestHub } from '../helpers/schema-ddl'
import { freshHubDb } from './hub-shred-helpers'

const fresh = freshHubDb('call_hubs')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

let n = 0
let calls: CallsService
let hubA: string
let hubB: string
let callSid: string

beforeEach(async () => {
  n += 1
  calls = new CallsService(fresh.db)
  hubA = `hub-a-${n}`
  hubB = `hub-b-${n}`
  callSid = `CA-call-hub-${n}`
  await insertTestHub(fresh.db, hubA)
  await insertTestHub(fresh.db, hubB)
})

describe('the hub a call is recorded for (#3362)', () => {
  it('is known from /incoming, before the call has any call row', async () => {
    expect(await calls.getHubIdForCall(callSid)).toBeNull()
    await calls.recordCallHub(hubA, callSid)
    expect(await calls.getHubIdForCall(callSid)).toBe(hubA)
  })

  it('stays with the first hub when the same call id is delivered again', async () => {
    await calls.recordCallHub(hubA, callSid)
    await calls.recordCallHub(hubB, callSid)
    expect(await calls.getHubIdForCall(callSid)).toBe(hubA)
  })

  it('is purged once no call can still be in its language menu, and no sooner', async () => {
    const recent = `${callSid}-recent`
    await calls.recordCallHub(hubA, callSid)
    await calls.recordCallHub(hubA, recent)
    await fresh.db.update(schema.callHubs)
      .set({ createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(schema.callHubs.callId, callSid))

    await calls.purgeExpiredCallHubs()

    expect(await calls.getHubIdForCall(callSid)).toBeNull()
    expect(await calls.getHubIdForCall(recent)).toBe(hubA)
  })

  it('goes with its hub', async () => {
    await calls.recordCallHub(hubA, callSid)
    await fresh.db.delete(schema.hubs).where(eq(schema.hubs.id, hubA))
    expect(await calls.getHubIdForCall(callSid)).toBeNull()
  })
})
