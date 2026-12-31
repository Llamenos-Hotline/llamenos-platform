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
import { parseIp } from './ip-cidr'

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

/**
 * The hash a rate limiter counts a client under. An IPv6 subscriber holds at least a /64, so
 * the /64 is the client; an IPv4-mapped address is the IPv4 client it names. The audit log
 * hashes the address itself (`hashIP`).
 */
export function hashRateLimitClient(ip: string, secret: string): string {
  const parsed = parseIp(ip)
  if (parsed === null) return hashIP(ip, secret)
  if (parsed.family === 6) return hashIP(`${(parsed.value >> 64n).toString(16)}/64`, secret)
  const v4 = [24n, 16n, 8n, 0n].map((shift) => (parsed.value >> shift) & 0xffn).join('.')
  return hashIP(v4, secret)
}
