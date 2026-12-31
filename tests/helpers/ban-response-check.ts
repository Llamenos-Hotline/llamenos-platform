/**
 * The "a ban holds no digits of the number" check (HIGH-W3), for the backend BDD steps.
 *
 * The response cannot be searched for "1234": the digest and the sealed reason are random hex,
 * which holds such a run by chance. So every value the caller can predict is compared exactly —
 * a number, or any part of one, put in it is a mismatch — and only the digest, which it cannot
 * predict, is checked by shape. The whole national number is also searched for everywhere, the
 * digest included: ten digits do not turn up by chance.
 */
import { expect } from '@playwright/test'
import type { SealedBanReasonBody } from '../api-helpers'

export interface SentBan {
  /** E.164, North American: the last ten digits are the national number. */
  phones: string[]
  bannedBy: string
  encryptedReason: SealedBanReasonBody
}

export function expectBanCarriesNoNumber(ban: unknown, sent: SentBan): void {
  // `toEqual` also refuses any field not listed here.
  expect(ban).toEqual({
    phoneHash: expect.stringMatching(/^[0-9a-f]{128}$/),
    bannedBy: sent.bannedBy,
    encryptedReason: sent.encryptedReason,
    // The year is pinned to 20xx, so no four-digit part of a number can stand in for it.
    bannedAt: expect.stringMatching(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
  })
  for (const phone of sent.phones) expect(JSON.stringify(ban)).not.toContain(phone.slice(-10))
}
