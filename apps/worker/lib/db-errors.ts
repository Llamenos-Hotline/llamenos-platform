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

/** Does the error, or a cause of it, carry this SQLSTATE? Bun puts it on `errno`, postgres-js on `code`. */
function hasSqlState(e: unknown, state: string): boolean {
  for (let err: unknown = e, depth = 0; err instanceof Error && depth < 5; err = (err as { cause?: unknown }).cause, depth++) {
    const { code, errno } = err as { code?: unknown; errno?: unknown }
    if (code === state || errno === state) return true
  }
  return false
}

/**
 * The SQLSTATEs `hub_shred_refuse` raises (the function behind the triggers that
 * guard every table a hub shred clears or deletes), and the error code of each.
 */
const HUB_SHRED_REFUSALS = [
  ['LH409', 'hub_shredded'],
  ['LH423', 'hub_shred_pending'],
] as const

/**
 * Was this error the database refusing a write because of a hub shred, and which
 * refusal? Matched by SQLSTATE only: Drizzle's message carries the query's
 * parameters, so matching text would let what a caller sent choose the answer.
 */
export function hubShredWriteRefusal(e: unknown): (typeof HUB_SHRED_REFUSALS)[number][1] | null {
  return HUB_SHRED_REFUSALS.find(([state]) => hasSqlState(e, state))?.[1] ?? null
}

/** PostgreSQL's `deadlock_detected`: the loser of a lock cycle, safe to retry in full. */
export function isDeadlockError(e: unknown): boolean {
  return hasSqlState(e, '40P01')
}
