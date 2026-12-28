/**
 * Constant-time string comparison to prevent timing attacks (B-M15).
 *
 * Uses crypto.timingSafeEqual under the hood. Safe for comparing
 * session tokens, HMAC digests, and other secret values.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

export function timingSafeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) {
    // Still do a constant-time comparison to avoid leaking length info
    const dummy = Buffer.from(a)
    timingSafeEqual(dummy, dummy)
    return false
  }
  return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/**
 * Constant-time comparison that also hides the secret's LENGTH.
 *
 * `timingSafeCompare` returns early on a length mismatch, which tells a prober
 * how long the secret is. Digesting both sides first makes the compared buffers
 * always 32 bytes, so neither content nor length leaks. Use it for a bearer
 * token an anonymous caller can guess at (e.g. the metrics scrape token).
 */
export function timingSafeCompareDigest(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest()
  const db = createHash('sha256').update(b).digest()
  return timingSafeEqual(da, db)
}
