import { describe, expect, it } from 'vitest'
import { hubShredWriteRefusal, isDeadlockError } from '../../lib/db-errors'

/** What Drizzle throws: its own message, with the query's parameters, and the driver's error as the cause. */
const drizzleError = (driverMessage: string, extra: object = {}, params = '') =>
  Object.assign(new Error(`Failed query: insert into "notes" ...\nparams: ${params}`), { cause: Object.assign(new Error(driverMessage), extra) })

describe('hubShredWriteRefusal', () => {
  it.each([
    ['LH409', 'hub_shredded'],
    ['LH423', 'hub_shred_pending'],
  ])('reads SQLSTATE %s, however the driver carries it, through the Drizzle wrapper', (state, refusal) => {
    expect(hubShredWriteRefusal(drizzleError('refused', { errno: state }))).toBe(refusal)
    expect(hubShredWriteRefusal(drizzleError('refused', { code: state }))).toBe(refusal)
  })

  it('does not take the text of a failed query, which carries what the caller sent, for a refusal', () => {
    expect(hubShredWriteRefusal(drizzleError('duplicate key value violates unique constraint', { errno: '23505' }, 'LLAMENOS_HUB_SHREDDED,LH409'))).toBeNull()
    expect(hubShredWriteRefusal(new Error('LLAMENOS_HUB_SHREDDED'))).toBeNull()
    expect(hubShredWriteRefusal('LH409')).toBeNull()
    expect(hubShredWriteRefusal(undefined)).toBeNull()
  })
})

describe('isDeadlockError', () => {
  it('recognises a lock-cycle loser by SQLSTATE, through the wrapper', () => {
    expect(isDeadlockError(drizzleError('deadlock detected', { errno: '40P01' }))).toBe(true)
    expect(isDeadlockError(drizzleError('x', { code: '40P01' }))).toBe(true)
  })

  it('does not take a lock timeout, a plain failure or a parameter saying so for one', () => {
    expect(isDeadlockError(drizzleError('canceling statement due to lock timeout', { errno: '55P03' }))).toBe(false)
    expect(isDeadlockError(drizzleError('x', {}, 'deadlock detected'))).toBe(false)
    expect(isDeadlockError(new Error('boom'))).toBe(false)
  })
})
