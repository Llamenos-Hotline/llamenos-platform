/**
 * An inviter-signed invite record for tests that drive `identity.createInvite`
 * directly (#3142). That service stores a record the route has already had the
 * crate verify, so a test that bypasses the route supplies one that is
 * well-formed — not one that verifies. Tests that need the crate's verdict go
 * through `POST /invites` with `signHubInviteMock`.
 */
import { randomBytes, bytesToHex } from '@noble/hashes/utils.js'
import { inviteCodeHashMock } from '../../../../tests/mocks/hub-chain-mock'
import type { SignedHubInvite } from '@protocol/schemas/hub-chain'

export function storedInvite(
  hubId: string,
  bundles: readonly string[],
  anchor: { seq: number; hash: string },
  inviter: string,
  code: string = crypto.randomUUID(),
): { code: string; signedInvite: SignedHubInvite } {
  return {
    code,
    signedInvite: {
      hub: hubId,
      inviteCodeHash: inviteCodeHashMock(code),
      bundles: [...new Set(bundles)].sort(),
      anchor,
      inviter: /^[0-9a-f]{64}$/.test(inviter) ? inviter : bytesToHex(randomBytes(32)),
      inviterUserHead: { seq: 1, hash: bytesToHex(randomBytes(32)) },
      inviterDevice: bytesToHex(randomBytes(32)),
      sig: bytesToHex(randomBytes(64)),
    },
  }
}
