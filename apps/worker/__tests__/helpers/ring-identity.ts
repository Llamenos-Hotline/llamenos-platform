/**
 * The identity side of the call-ring resolver, for unit tests that have no database.
 *
 * Ringing reads volunteers through two IdentityService methods (#2181):
 * `getRingCandidates`, which opens no seal, and `openRingPhones`, which opens the
 * numbers of the volunteers whose phones are dialled, one row at a time. A fixture
 * names a volunteer's `phone` in the clear, as the ring tests always have. This stub
 * reports it as `hasPhone` to the resolver and hands it back from `openRingPhones`,
 * so a test sees what the real service returns for a row whose seal opens.
 *
 * `unopenable` lists volunteers whose stored number does not open. The stub reports
 * them the way the real service does: in `unopenable`, and absent from `phones`.
 */
import { vi } from 'vitest'
import type { RingCandidate, RingPhones } from '../../services/identity'

export interface RingFixtureUser {
  pubkey: string
  phone?: string | null
  [field: string]: unknown
}

export function ringIdentityStub(users: readonly RingFixtureUser[], unopenable: readonly string[] = []) {
  return {
    getRingCandidates: vi.fn(async (pubkeys: readonly string[]): Promise<{ users: RingCandidate[] }> => ({
      users: users
        .filter(u => pubkeys.includes(u.pubkey))
        .map(({ phone, ...rest }) => ({ ...rest, hasPhone: Boolean(phone) }) as unknown as RingCandidate),
    })),
    openRingPhones: vi.fn(async (pubkeys: readonly string[]): Promise<RingPhones> => {
      const phones = new Map<string, string>()
      const failed: string[] = []
      for (const u of users) {
        if (!pubkeys.includes(u.pubkey) || !u.phone) continue
        if (unopenable.includes(u.pubkey)) failed.push(u.pubkey)
        else phones.set(u.pubkey, u.phone)
      }
      return { phones, unopenable: failed }
    }),
  }
}
