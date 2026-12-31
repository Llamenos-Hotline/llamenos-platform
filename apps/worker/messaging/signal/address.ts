import { normalizeSignalUsername } from '@protocol/schemas/signal-username'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The account id Signal sends with every message, whether or not the sender shows a number. */
export function isSignalUuid(identifier: string): boolean {
  return UUID.test(identifier)
}

/**
 * Whether a blast may go to this on Signal: the username an admin imported, or the account id
 * of someone who subscribed by messaging the hotline. Never a phone number (#4281).
 */
export function isSignalBlastRecipient(identifier: string): boolean {
  return isSignalUuid(identifier) || normalizeSignalUsername(identifier) !== null
}
