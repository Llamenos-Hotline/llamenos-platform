/**
 * A write refused because the hub is re-keying after a removal (#3247).
 *
 * Until a removal's re-key lands, the crate refuses to seal to any group the
 * removed member could read (`rotation_pending`), and so does the server for a
 * tier it seals. That is the system working as designed — nothing new reaches
 * the removed member — so the UI says the hub is re-keying, never a generic
 * send failure: an admin told "failed" would retry, escalate, or conclude the
 * app is broken.
 *
 * Kept apart from `group-keys.ts`, which stays free of the API client.
 */
import { getApiErrorCode } from './api/client'

/** The closed code a refused write carries while a group awaits its removal rotation. */
export const ROTATION_PENDING_CODE = 'rotation_pending'

/**
 * Whether `err` is a write refused with `rotation_pending`: the crate's
 * refusal on this device (its message starts with the closed code), or the
 * server's (the answer's `code`).
 */
export function isRekeyingRefusal(err: unknown): boolean {
  if (getApiErrorCode(err) === ROTATION_PENDING_CODE) return true
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return message.startsWith(`${ROTATION_PENDING_CODE}:`)
}

/**
 * What to tell the user about a write that failed: that the hub is re-keying
 * after a removal, for a {@link isRekeyingRefusal} refusal, and `fallback` for
 * anything else.
 */
export function writeFailureMessage(err: unknown, t: (key: string) => string, fallback: string): string {
  return isRekeyingRefusal(err) ? t('groupKeys.rekeyingRefusal') : fallback
}
