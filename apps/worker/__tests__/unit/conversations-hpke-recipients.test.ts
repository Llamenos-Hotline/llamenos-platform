/**
 * A format-1 `message-key` envelope must never be sealed to an Ed25519
 * *identity* key (#1283).
 *
 * DHKEM(X25519) accepts any 32 bytes as a recipient public key, so sealing to an
 * Ed25519 signing key produces a well-formed envelope that no secret key on
 * earth can open — silently. `apps/worker/lib/hpke-recipient.ts` exists to make
 * that a compile error for every caller of `encryptMessageForStorage` that
 * remains (voicemail and transcription notes, until #1597; reports).
 *
 * Conversation messages are no longer sealed to device keys at all: they are
 * sealed to the thread's key generation or reader groups, public keys the hub
 * chain signs (#2961, wire §2.7). That their readers open them — and that an
 * inbound message no group could open is refused before anything is written
 * (#1034) — is pinned against the real crate in
 * `integration-bun/conversation-thread-keys.test.ts`.
 *
 * This test uses the real @noble crypto (see the FFI mock), so the
 * unopenability below is demonstrated, not asserted by comment.
 */
import { describe, it, expect } from 'vitest'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { encryptMessageForStorage } from '@worker/lib/crypto'
import { contentOpen, shapeOpen } from '@llamenos/crypto/ffi'
import { bytesToHex, hexToBytes, utf8ToBytes, bytesToUtf8 } from '@shared/encoding'
import { LABEL_DEVICE_ENCRYPTION_SEED } from '@shared/crypto-labels'

/** A volunteer's two keys, derived the way a real device derives them. */
function volunteerKeys(seedHex: string) {
  const seed = hexToBytes(seedHex)
  const encSeed = hkdf(sha256, seed, undefined, utf8ToBytes(LABEL_DEVICE_ENCRYPTION_SEED), 32)
  return {
    /** signs auth tokens; stored in `conversations.assigned_to` */
    identityPubkey: bytesToHex(ed25519.getPublicKey(seed)),
    /** the only key an HPKE envelope can be opened with */
    encryptionPubkey: bytesToHex(x25519.getPublicKey(encSeed)),
    encryptionSecret: encSeed,
  }
}

const VOL = volunteerKeys('11'.repeat(32))

// Stored-record format (#1393): the label is HPKE info, and there is no AAD.

function openWith(secret: Uint8Array, encryptedContent: string, env: { enc: string; ct: string }): string {
  const key = shapeOpen('message-key', secret, [], env)
  return bytesToUtf8(contentOpen('message-key', key, hexToBytes(encryptedContent)))
}

describe('Ed25519 identity keys are not HPKE recipients', () => {
  it('demonstration: an envelope sealed to an Ed25519 identity key cannot be opened', () => {
    const { encryptedContent, readerEnvelopes } = encryptMessageForStorage('secret', [VOL.identityPubkey])
    expect(readerEnvelopes).toHaveLength(1)
    // The envelope is well-formed and sealed to 32 valid bytes — and is garbage.
    expect(() => openWith(VOL.encryptionSecret, encryptedContent, readerEnvelopes[0])).toThrow()

    // The same plaintext sealed to the volunteer's X25519 key opens correctly,
    // so the failure above is the key type, not the harness.
    const good = encryptMessageForStorage('secret', [VOL.encryptionPubkey])
    expect(openWith(VOL.encryptionSecret, good.encryptedContent, good.readerEnvelopes[0])).toBe('secret')
  })
})
