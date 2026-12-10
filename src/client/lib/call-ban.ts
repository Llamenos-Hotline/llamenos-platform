/**
 * Ban a live caller and hang up (#3697).
 *
 * The volunteer's reason is the record-keeping; the ban and the hang-up are the safety action. The
 * second must never depend on the first. The reason is sealed to the call's hub's admins before it
 * leaves this device, and that can fail for reasons outside the volunteer's hands — the hub's
 * authority chain is unverified, the reader list does not load, or the hub has no admin reader.
 * Whatever the cause, the caller is banned and hung up WITHOUT the reason, and the outcome says so,
 * so the form can keep the text and tell the volunteer. The server still refuses a reason no admin
 * could read (`POST /calls/:id/ban`); that refusal stays, which is why the client sends no reason
 * rather than one it could not seal.
 */
import { banAndHangup } from './api'
import { sealBanReason } from './ban-reason'

export interface CallBanOutcome {
  /**
   * Whether the reason the volunteer typed went with the ban. `true` when none was typed. `false`
   * means the caller is banned and hung up, but the reason was NOT stored and the form must keep
   * the text.
   */
  reasonSaved: boolean
}

/**
 * Ban the caller of `call` and hang up, carrying `reason` only if it can be sealed.
 *
 * Rejects only when the ban request itself fails — never because the reason could not be sealed.
 * Nothing about the failed seal is logged or returned beyond `reasonSaved`: the error may name a
 * hub, and the text is about a caller.
 */
export async function banCallerAndHangUp(
  call: { id: string; hubId: string },
  reason: string,
): Promise<CallBanOutcome> {
  let encryptedReason: Awaited<ReturnType<typeof sealBanReason>>
  let reasonSaved = true
  try {
    // Sealed to the CALL's hub's admins — the hub the ban lands in (#2191).
    encryptedReason = await sealBanReason(reason, call.hubId)
  } catch {
    encryptedReason = undefined
    reasonSaved = false
  }
  await banAndHangup(call.id, call.hubId, encryptedReason)
  return { reasonSaved }
}
