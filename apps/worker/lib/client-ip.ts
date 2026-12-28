/**
 * Client IP extraction — deliberately dependency-free (no FFI, no crypto).
 *
 * Split out of lib/crypto.ts (issue #1127): that module pulls in
 * `@llamenos/crypto/ffi`, which imports `bun:ffi` at module load time.
 * `rate-limit.ts` only needs the IP, not the hashing helpers that live
 * alongside getClientIp in crypto.ts, and middleware is exactly the code
 * that should stay import-light. Keeping getClientIp here — with crypto.ts
 * re-exporting it for the existing `import { getClientIp } from '../lib/crypto'`
 * call sites — means a middleware test running under a Bun-less harness
 * (apps/worker/__tests__/integration/rate-limit-concurrency.test.ts, which
 * runs through vitest rather than `bun run`) does not transitively fail to
 * resolve `bun:ffi` just because it imports the rate-limit middleware.
 *
 * This is the SINGLE place that decides who the client is. Rate limiting,
 * audit-log IP hashing and the webhook IP allowlists all go through it, so
 * that there is exactly one answer to "what address is this request from?"
 * and exactly one set of rules about which headers may influence it.
 */

/**
 * Extract the client IP: the trusted proxy's forwarded address when
 * TRUST_PROXY_HEADERS=true, otherwise the TCP peer address the server
 * recorded for this request (see bindSocketAddress).
 *
 * B-M7: Never returns a constant like 'unknown' — self-hosted instances
 * still get per-client rate limit buckets via X-Forwarded-For, X-Real-IP,
 * or the socket address.
 *
 * Forwarded-for headers are fully client-controlled unless a trusted proxy
 * sets/overwrites them, so they're only honored when TRUST_PROXY_HEADERS=true
 * (operator confirms a reverse proxy sits in front and strips/sets these
 * headers itself — deploy/ansible/roles/llamenos-caddy/templates/caddy.j2
 * does exactly that, and every shipped deploy option sets the variable: see
 * deploy/docker/tests/client-ip-env.test.ts). Otherwise a spoofed header would
 * let an attacker pick their own rate-limit bucket. When trusted, we take the
 * right-most X-Forwarded-For entry — the value appended by the nearest
 * (trusted) hop — not the left-most, which the client fully controls.
 *
 * `CF-Connecting-IP` is deliberately NOT consulted, even when proxy headers
 * are trusted (issue #1606). It used to be preferred over X-Forwarded-For as
 * "most reliable when behind Cloudflare" — but nothing in this architecture
 * is ever behind Cloudflare, or any other CDN. TLS terminates on the origin
 * host with a Let's Encrypt certificate, because the Android client pins
 * ISRG Root X1/X2 and hard-fails on any other chain (see CLAUDE.md and the
 * four places under deploy/ that say so). So the header is never set by a
 * trusted hop here; it only ever arrives because a client chose to send it,
 * and honoring it would let any caller select its own rate-limit bucket and
 * its own webhook-allowlist verdict. It is not gated behind a second
 * opt-in variable either: that would be configuration for a topology this
 * project forbids, and a second way to get this wrong.
 */
/**
 * Prefix of the synthetic value getClientIp() returns when no network address
 * is available at all. Callers that want "the client's address, if we know
 * one" (the audit log) test for it; callers that only need a stable bucket key
 * (rate limiting) do not care.
 *
 * Under Bun.serve a request always has a socket address, so this value only
 * appears for a request that never went through bindSocketAddress (a unit
 * test, or a transport with no peer address such as a unix socket).
 */
export const CLIENT_FINGERPRINT_PREFIX = 'fingerprint:'

/**
 * Where the server says each request came from. `req.requestIP` does not
 * exist: `requestIP` is a method of the Bun server object, which never reaches
 * the Request, so the socket address has to be carried alongside it. Keyed by
 * the Request object so it lives and dies with that request and no client
 * input can write to it.
 */
const socketAddresses = new WeakMap<Request, string>()

/** The part of `Bun.Server` this module needs. */
export interface SocketAddressSource {
  requestIP(req: Request): { address: string } | null
}

/**
 * Record the TCP peer address of `req` as reported by the server. Call it once,
 * from the server's `fetch`, before the request reaches the Hono app.
 * An IPv4-mapped IPv6 peer (`::ffff:203.0.113.7`) is stored as plain IPv4 so
 * that it compares against the IPv4 webhook CIDRs.
 */
export function bindSocketAddress(req: Request, server: SocketAddressSource): void {
  const address = server.requestIP(req)?.address
  if (!address) return
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)
  socketAddresses.set(req, mapped ? mapped[1] : address)
}

export function getClientIp(req: Request): string {
  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    // Reverse proxy (nginx, Caddy, etc.) — right-most entry is the one added
    // by the trusted hop closest to us.
    const xff = req.headers.get('X-Forwarded-For')
    if (xff) {
      const parts = xff.split(',').map(p => p.trim()).filter(Boolean)
      const last = parts[parts.length - 1]
      if (last) return last
    }

    const realIp = req.headers.get('X-Real-IP')
    if (realIp) return realIp
  }

  const socketAddress = socketAddresses.get(req)
  if (socketAddress) return socketAddress

  // No peer address was recorded. Only a request that bypassed the server's
  // fetch reaches here (see CLIENT_FINGERPRINT_PREFIX); the value is built
  // from request headers the client chooses, so it is a bucket key of last
  // resort and never an identity.
  const ua = req.headers.get('User-Agent') || ''
  const accept = req.headers.get('Accept-Language') || ''
  return `${CLIENT_FINGERPRINT_PREFIX}${ua}:${accept}`
}
