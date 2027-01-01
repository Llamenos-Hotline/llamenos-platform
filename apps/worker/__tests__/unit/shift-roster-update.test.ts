/**
 * A caller without `shifts:read` is served every roster narrowed to themselves: who is on
 * a shift is not theirs to see, so not theirs to change either (#2206). What a permitted
 * change does to the roster is covered against the database in
 * `__tests__/integration-gated/shift-roster-changes.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import type { Database } from '@worker/db'
import { ShiftsService } from '@worker/services/shifts'

const caller = (permissions: string[]) => ({ callerPubkey: 'a'.repeat(64), permissions })

// The refusal comes before any query, so reaching the database is itself the failure.
const noDatabase = new Proxy({}, {
  get: () => { throw new Error('reached the database') },
}) as Database

describe('changing a shift roster', () => {
  const service = new ShiftsService(noDatabase)
  const other = 'b'.repeat(64)

  it.each([
    ['adding', { addUserPubkeys: [other] }],
    ['removing', { removeUserPubkeys: [other] }],
  ])('%s is refused without shifts:read', async (_case, data) => {
    await expect(
      service.update('hub-1', 's1', data, caller(['shifts:read-own', 'shifts:update'])),
    ).rejects.toMatchObject({ status: 403 })
  })

  it.each([
    ['with shifts:read', { removeUserPubkeys: [other] }, ['shifts:read', 'shifts:update']],
    ['when nobody joins or leaves', { encryptedName: 'Nights', addUserPubkeys: [] }, ['shifts:read-own', 'shifts:update']],
  ])('is not refused %s', async (_case, data, permissions) => {
    await expect(service.update('hub-1', 's1', data, caller(permissions))).rejects.toThrow('reached the database')
  })
})
