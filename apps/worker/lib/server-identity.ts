/**
 * Server identity — Ed25519 keypair derived deterministically from SERVER_SECRET.
 *
 * The crate derives a 32-byte
 * Ed25519 signing seed (HKDF-SHA256 under registered domain separation labels). The server pubkey is the identity that clients verify
 * server-signed messages against.
 */
import { serverSigningSeed, ed25519PubkeyFromSeed } from '@llamenos/crypto/ffi'
import { hexToBytes, bytesToHex } from '@shared/encoding'

export interface ServerKeypair {
  secretKey: Uint8Array
  pubkeyHex: string
}

/**
 * Derive the server's Ed25519 signing keypair from the SERVER_SECRET env var.
 *
 * The secret is deterministic given the same SERVER_SECRET, allowing multiple
 * server instances to derive the same identity without key distribution.
 */
export function deriveServerKeypair(serverSecret: string): ServerKeypair {
  const secretKey = serverSigningSeed(hexToBytes(serverSecret))
  const pubkey = ed25519PubkeyFromSeed(secretKey)

  return {
    secretKey,
    pubkeyHex: bytesToHex(pubkey),
  }
}
