/**
 * A shift's roster is changed by who joins and who leaves, applied to the roster as the
 * database holds it (#2885 review). Sending a whole roster lost whatever had changed since
 * the editor read it — another admin's edit, an approved join request — and with it the
 * calls that volunteer should have been rung for.
 *
 * Real PostgreSQL: the row lock is what keeps concurrent changes, and a mocked `db` has none.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ShiftsService } from '../../services/shifts'
import { ShiftRequestsService } from '../../services/shift-requests'
import { insertTestHub } from '../helpers/schema-ddl'
import { freshHubDb } from './hub-shred-helpers'

const fresh = freshHubDb('shift_roster')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const pubkey = (c: string) => c.repeat(64)

let hubId: string
let shiftId: string
let n = 0

beforeEach(async () => {
  hubId = `hub-roster-${++n}`
  await insertTestHub(fresh.db, hubId)
  const shift = await new ShiftsService(fresh.db).create(hubId, {
    encryptedName: 'Night',
    startTime: '22:00',
    endTime: '06:00',
    days: [1],
    userPubkeys: [pubkey('a'), pubkey('b')],
  })
  shiftId = shift.id
})

async function roster(): Promise<string[]> {
  const { shifts } = await new ShiftsService(fresh.db).list(hubId)
  return [...shifts[0].userPubkeys].sort()
}

describe('changing who is on a shift', () => {
  it('adds and removes only the people named', async () => {
    await new ShiftsService(fresh.db).update(hubId, shiftId, {
      addUserPubkeys: [pubkey('c'), pubkey('a')],
      removeUserPubkeys: [pubkey('b')],
    })
    expect(await roster()).toEqual([pubkey('a'), pubkey('c')])
  })

  it('keeps every change when several are made at once', async () => {
    const shifts = new ShiftsService(fresh.db)
    const joiners = ['c', 'd', 'e', 'f', '1', '2'].map(pubkey)
    await Promise.all([
      ...joiners.map(joiner => shifts.update(hubId, shiftId, { addUserPubkeys: [joiner] })),
      shifts.update(hubId, shiftId, { removeUserPubkeys: [pubkey('b')] }),
    ])
    expect(await roster()).toEqual([pubkey('a'), ...joiners].sort())
  })

  it('keeps a join request approved since the editor opened', async () => {
    const requests = new ShiftRequestsService(fresh.db)
    const request = await requests.create(hubId, { shiftId, userPubkey: pubkey('c'), type: 'join' })
    // The editor opened on [a, b]; the approval lands before it saves its removal of b.
    await requests.approve(hubId, request.id, pubkey('9'))
    await new ShiftsService(fresh.db).update(hubId, shiftId, { removeUserPubkeys: [pubkey('b')] })

    expect(await roster()).toEqual([pubkey('a'), pubkey('c')])
  })

  it('leaves the roster alone for a change to anything else', async () => {
    const row = await new ShiftsService(fresh.db).update(hubId, shiftId, { encryptedName: 'Late' })
    expect(row.encryptedName).toBe('Late')
    expect(await roster()).toEqual([pubkey('a'), pubkey('b')])
  })

  it('answers a change from a caller without shifts:read with neither the roster nor a foreign creator', async () => {
    const shifts = new ShiftsService(fresh.db)
    const caller = { callerPubkey: pubkey('a'), permissions: ['shifts:read-own', 'shifts:update', 'shifts:manage'] }
    for (const change of [{ encryptedName: 'Late' }, {}]) {
      const row = await shifts.update(hubId, shiftId, change, caller)
      expect(row.userPubkeys).toEqual([pubkey('a')])
      expect(row.createdBy).toBeNull()
    }
    expect(await roster()).toEqual([pubkey('a'), pubkey('b')])
  })

  it("refuses another hub's shift", async () => {
    await expect(
      new ShiftsService(fresh.db).update('hub-elsewhere', shiftId, { addUserPubkeys: [pubkey('c')] }),
    ).rejects.toMatchObject({ status: 404 })
    expect(await roster()).toEqual([pubkey('a'), pubkey('b')])
  })
})
