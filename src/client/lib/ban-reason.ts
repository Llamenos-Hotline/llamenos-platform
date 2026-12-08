/**
 * A hub ban's free-text reason, sealed on this device (#2191).
 *
 * The reason is the admin's note about a caller. It is sealed in Rust
 * (`packages/crypto/src/ban_reason.rs`, via `platform.ts`) to this device and to the hub's
 * admin reader set, so the server and a seized database hold ciphertext only. The webview names
 * neither the label nor the AAD.
 */
import type { SealedBanReason } from '@protocol/schemas/bans'
import { hubAdminReaders } from './admin-recipient'
import { openBanReasonText, sealBanReasonText } from './platform'

/**
 * Seal `text` for the admins of `hubId` — the hub the ban lands in.
 *
 * Returns `undefined` for a blank reason, so the request carries no `encryptedReason` at all.
 * Throws `NoAdminReaderError` when the hub has no admin able to read it: the caller refuses the
 * write and keeps the text in the form, because a reason nobody can open cannot be repaired.
 */
export async function sealBanReason(text: string, hubId: string | null): Promise<SealedBanReason | undefined> {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const admins = await hubAdminReaders(hubId)
  const sealed = await sealBanReasonText(trimmed, admins)
  return { encryptedContent: sealed.encryptedContent, envelopes: sealed.readerEnvelopes }
}

/** The reason in clear, or `null` when there is none or this device is not one of its readers. */
export async function openBanReason(sealed: SealedBanReason | null | undefined): Promise<string | null> {
  if (!sealed) return null
  return openBanReasonText(sealed.encryptedContent, sealed.envelopes)
}
