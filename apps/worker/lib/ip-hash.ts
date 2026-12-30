/**
 * The keyed hash a client address is stored under: audit-log entries and
 * rate-limit keys.
 *
 * Apart from lib/crypto.ts, and on `node:crypto`, so that the rate-limit
 * middleware can hash an address without importing the `bun:ffi` crypto module
 * (see lib/client-ip.ts). lib/crypto.ts re-exports `hashIP`; its test pins the
 * output.
 */

import { createHmac } from 'node:crypto'
import { HMAC_IP_PREFIX } from '@shared/crypto-labels'
import { hexToBytes, utf8ToBytes } from '@shared/encoding'

/** Decode a secret string as hex bytes if valid hex, else as UTF-8 bytes. */
export function secretToKey(secret: string): Uint8Array {
  try {
    return hexToBytes(secret)
  } catch {
    return utf8ToBytes(secret)
  }
}

/** HMAC-SHA256 of an IP address under a server secret, truncated to 96 bits. */
export function hashIP(ip: string, secret: string): string {
  return createHmac('sha256', secretToKey(secret)).update(`${HMAC_IP_PREFIX}${ip}`).digest('hex').slice(0, 24)
}
