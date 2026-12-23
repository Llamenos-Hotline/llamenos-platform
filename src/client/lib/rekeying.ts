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
 * The closed code a refused write carries while the hub's `admin` group has a
 * memberless current epoch (wire spec §5.6, #3725): admins read every tier, so
 * the crate and the server seal nothing until a member who holds
 * `hubs:manage-members` gives an existing member an admin role and the
 * `first_member` rotation lands.
 */
export const EPOCH_MEMBERLESS_CODE = 'epoch_memberless'

/** Whether `err` carries `code`: the crate's refusal on this device (its message starts with it), or the server's answer. */
function refusedWith(err: unknown, code: string): boolean {
  if (getApiErrorCode(err) === code) return true
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return message.startsWith(`${code}:`)
}

/**
 * Whether `err` is a write refused with `rotation_pending`: the crate's
 * refusal on this device (its message starts with the closed code), or the
 * server's (the answer's `code`).
 */
export function isRekeyingRefusal(err: unknown): boolean {
  return refusedWith(err, ROTATION_PENDING_CODE)
}

/**
 * Whether `err` is a write refused because the hub has no admin
 * ({@link EPOCH_MEMBERLESS_CODE}). Every tier names `admin`, so in a client's
 * write the code means that group is memberless.
 */
export function isAdminMemberlessRefusal(err: unknown): boolean {
  return refusedWith(err, EPOCH_MEMBERLESS_CODE)
}

/**
 * What to tell the user about a write that failed: that the hub is re-keying
 * after a removal ({@link isRekeyingRefusal}), that it has no admin and who can
 * fix that ({@link isAdminMemberlessRefusal}), and `fallback` for anything else.
 */
export function writeFailureMessage(err: unknown, t: (key: string) => string, fallback: string): string {
  if (isRekeyingRefusal(err)) return t('groupKeys.rekeyingRefusal')
  if (isAdminMemberlessRefusal(err)) return t('groupKeys.adminMemberlessRefusal')
  return fallback
}
