/**
 * PostgreSQL error detection utilities.
 *
 * Bun's native SQL driver wraps PG errors with `code: 'ERR_POSTGRES_SERVER_ERROR'`
 * instead of the raw `'23505'`. Drizzle then wraps that in a `DrizzleQueryError`.
 * These helpers check both the error message and the `.cause` chain.
 */

/**
 * Detect PostgreSQL unique-constraint / duplicate-key violations across driver layers.
 */
export function isDuplicateKeyError(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  const msg = e.message.toLowerCase()
  if (msg.includes('duplicate key') || msg.includes('unique constraint') || msg.includes('23505')) {
    return true
  }
  // Check .cause (Drizzle wraps the native driver error)
  const cause = (e as { cause?: unknown }).cause
  if (cause instanceof Error) {
    const causeMsg = cause.message.toLowerCase()
    if (causeMsg.includes('duplicate key') || causeMsg.includes('unique constraint') || causeMsg.includes('23505')) {
      return true
    }
    if ((cause as { code?: string }).code === '23505') return true
  }
  // Direct .code check (node-postgres style)
  if ((e as { code?: string }).code === '23505') return true
  return false
}

/**
 * The marker `hub_shred_write_guard` (the trigger on every table that holds a
 * format-1 envelope) puts in the message of the error it raises when a write
 * would leave an envelope on a shredded hub (#3666).
 */
export const HUB_SHREDDED_WRITE_MARKER = 'LLAMENOS_HUB_SHREDDED'

/**
 * Was this error the database refusing a write to a shredded hub? Checks the
 * `.cause` chain, because Drizzle wraps the driver's error and the driver's
 * wrapper does not always carry the server's SQLSTATE.
 */
export function isHubShreddedWriteError(e: unknown): boolean {
  for (let err: unknown = e, depth = 0; err instanceof Error && depth < 5; err = (err as { cause?: unknown }).cause, depth++) {
    if (err.message.includes(HUB_SHREDDED_WRITE_MARKER)) return true
  }
  return false
}

/** PostgreSQL's `deadlock_detected`: the loser of a lock cycle, safe to retry in full. */
export function isDeadlockError(e: unknown): boolean {
  for (let err: unknown = e, depth = 0; err instanceof Error && depth < 5; err = (err as { cause?: unknown }).cause, depth++) {
    if (/deadlock detected/i.test(err.message) || (err as { code?: string; errno?: string }).code === '40P01' || (err as { errno?: string }).errno === '40P01') return true
  }
  return false
}
