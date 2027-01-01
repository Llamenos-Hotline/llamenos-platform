/**
 * A caller without `shifts:read` is served every roster narrowed to themselves, so a
 * roster they PATCH back would silently remove everyone else from the shift — and with
 * them from the calls it rings (#2206).
 */
import { describe, it, expect } from 'vitest'
import type { Database } from '@worker/db'
import { ShiftsService } from '@worker/services/shifts'

const caller = (permissions: string[]) => ({ callerPubkey: 'a'.repeat(64), permissions })

// The refusal comes before any query, so reaching the database is itself the failure.
const noDatabase = new Proxy({}, {
  get: () => { throw new Error('reached the database') },
}) as Database

describe('replacing a shift roster', () => {
  const service = new ShiftsService(noDatabase)

  it('is refused without shifts:read', async () => {
    await expect(
      service.update('hub-1', 's1', { userPubkeys: ['a'.repeat(64)] }, caller(['shifts:read-own', 'shifts:update'])),
    ).rejects.toMatchObject({ status: 403 })
  })

  it.each([
    ['with shifts:read', { userPubkeys: [] }, ['shifts:read', 'shifts:update']],
    ['when the roster is not being changed', { encryptedName: 'Nights' }, ['shifts:read-own', 'shifts:update']],
  ])('is not refused %s', async (_case, data, permissions) => {
    await expect(service.update('hub-1', 's1', data, caller(permissions))).rejects.toThrow('reached the database')
  })
})
