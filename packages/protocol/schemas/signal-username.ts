import { z } from 'zod'

/**
 * A Signal username, as Signal defines it: a nickname of 3 to 32 letters, digits and
 * underscores that does not start with a digit, a dot, and at least two digits that have a
 * leading zero only in 01 to 09. A leading `@` is accepted because people type one.
 *
 * Users and blast subscribers are reached on Signal by username only, never by phone number
 * (#4281). A phone number cannot match: it has no nickname. `signal-notifier/src/username.ts`
 * holds the same rule, because that package is built on its own; a test compares the two.
 */
export const SIGNAL_USERNAME_PATTERN = /^@?[A-Za-z_][A-Za-z0-9_]{2,31}\.(?:0[1-9]|[1-9][0-9]{1,9})$/

export const signalUsernameSchema = z
  .string()
  .regex(SIGNAL_USERNAME_PATTERN, 'Must be a Signal username, such as name.01; phone numbers are not accepted')

/** For an object that names a recipient and its channel: on Signal, the recipient is a username. */
export function namesSignalUserByUsername(target: { identifier: string; channel: string }): boolean {
  return target.channel !== 'signal' || normalizeSignalUsername(target.identifier) !== null
}

export const SIGNAL_RECIPIENT_ISSUE = {
  path: ['identifier'],
  message: 'On Signal, must be a username, such as name.01; phone numbers are not accepted',
}

/** The one spelling a username is stored, compared and sent under, or null when it is not one. */
export function normalizeSignalUsername(raw: string): string | null {
  const trimmed = raw.trim()
  return SIGNAL_USERNAME_PATTERN.test(trimmed) ? trimmed.replace(/^@/, '').toLowerCase() : null
}
