/**
 * The member key fingerprint (#3971), mirrored from `packages/crypto/src/member_fingerprint.rs`
 * for the Playwright IPC mock (`member_key_fingerprint`), which never loads the crate.
 *
 * Refuses what the crate refuses (`invalid_format`): anything but 64 lower-case hex
 * characters, a non-point, and a small-order point.
 * `SHA-256(LABEL_MEMBER_KEY_FINGERPRINT || pubkey)`; the first 30 bytes as six big-endian
 * 40-bit groups, each mod 100000, written as five digits and joined with spaces.
 * `src/client/lib/member-fingerprint.test.ts` pins this to
 * `packages/crypto/tests/fixtures/member-fingerprint.json`, the vector the crate, iOS and
 * Android assert, so the mock cannot drift from the function the packaged app calls.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { LABEL_MEMBER_KEY_FINGERPRINT } from '../../packages/shared/crypto-labels'

/** The crate's closed rejection code for anything that is not an Ed25519 key. */
const INVALID_FORMAT = 'invalid_format'

export function memberKeyFingerprintMock(signingPubkeyHex: string): string {
  // Lower-case hex only, as the crate's `decode_key_hex`: one key has one spelling.
  if (!/^[0-9a-f]{64}$/.test(signingPubkeyHex)) throw new Error(INVALID_FORMAT)
  const pubkey = Uint8Array.from(signingPubkeyHex.match(/../g)!.map(b => parseInt(b, 16)))
  let point: ReturnType<typeof ed25519.Point.fromBytes>
  try {
    point = ed25519.Point.fromBytes(pubkey)
  } catch {
    throw new Error(INVALID_FORMAT)
  }
  // A small-order point, as the crate's `is_weak`: no honest device holds one.
  if (point.isSmallOrder()) throw new Error(INVALID_FORMAT)
  const label = utf8ToBytes(LABEL_MEMBER_KEY_FINGERPRINT)
  const input = new Uint8Array(label.length + pubkey.length)
  input.set(label)
  input.set(pubkey, label.length)
  const digest = sha256(input)
  const groups: string[] = []
  for (let g = 0; g < 6; g++) {
    let value = 0n
    for (const b of digest.subarray(g * 5, g * 5 + 5)) value = (value << 8n) | BigInt(b)
    groups.push((value % 100_000n).toString().padStart(5, '0'))
  }
  return groups.join(' ')
}
