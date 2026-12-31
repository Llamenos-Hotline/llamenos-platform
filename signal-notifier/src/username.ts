import { z } from 'zod'

/**
 * A Signal username: a nickname of 3 to 32 letters, digits and underscores that does not start
 * with a digit, a dot, and at least two digits. Contacts are usernames only, never phone
 * numbers (#4281). Same rule as packages/protocol/schemas/signal-username.ts, which this
 * separately built package cannot import; a test compares the two.
 */
export const SIGNAL_USERNAME_PATTERN = /^@?[A-Za-z_][A-Za-z0-9_]{2,31}\.(?:0[1-9]|[1-9][0-9]{1,9})$/

/** A username in the one spelling it is stored, compared and sent under. */
export const SignalUsername = z
  .string()
  .trim()
  .regex(SIGNAL_USERNAME_PATTERN)
  .transform((username) => username.replace(/^@/, '').toLowerCase())
