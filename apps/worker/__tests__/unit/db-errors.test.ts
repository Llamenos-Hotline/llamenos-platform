import { describe, expect, it } from 'vitest'
import { HUB_SHREDDED_WRITE_MARKER, isDeadlockError, isHubShreddedWriteError } from '../../lib/db-errors'

/** What Drizzle throws: its own message, with the driver's error as the cause. */
const drizzleError = (driverMessage: string, extra: object = {}) =>
  Object.assign(new Error('Failed query: insert into "notes" ...'), { cause: Object.assign(new Error(driverMessage), extra) })

describe('isHubShreddedWriteError', () => {
  it('recognises the guard trigger\'s refusal through the Drizzle wrapper', () => {
    expect(isHubShreddedWriteError(drizzleError(`${HUB_SHREDDED_WRITE_MARKER}: hub h1 is shredded, so notes may not be written with an envelope`))).toBe(true)
  })

  it('does not take another database error, or a non-error, for it', () => {
    expect(isHubShreddedWriteError(drizzleError('duplicate key value violates unique constraint'))).toBe(false)
    expect(isHubShreddedWriteError(new Error('hub_shredded'))).toBe(false)
    expect(isHubShreddedWriteError('LLAMENOS_HUB_SHREDDED')).toBe(false)
    expect(isHubShreddedWriteError(undefined)).toBe(false)
  })
})

describe('isDeadlockError', () => {
  it('recognises a lock-cycle loser by message or by SQLSTATE, through the wrapper', () => {
    expect(isDeadlockError(drizzleError('deadlock detected'))).toBe(true)
    expect(isDeadlockError(drizzleError('x', { errno: '40P01' }))).toBe(true)
    expect(isDeadlockError(drizzleError('x', { code: '40P01' }))).toBe(true)
  })

  it('does not take a lock timeout or a plain failure for one', () => {
    expect(isDeadlockError(drizzleError('canceling statement due to lock timeout'))).toBe(false)
    expect(isDeadlockError(new Error('boom'))).toBe(false)
  })
})
