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

import { isIpInRanges, parseCidr, parseIp, type ParsedCidr } from './ip-cidr'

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

/** The configured trusted-proxy entries, parsed once per distinct value of the variable. */
let trustedProxyCache: { raw: string; ranges: ParsedCidr[] } | undefined

/** The entries of `TRUSTED_PROXY_ADDRESSES` (comma-separated IPs or CIDRs), trimmed, blanks dropped. */
export function trustedProxyEntries(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
}

/** Entries of `TRUSTED_PROXY_ADDRESSES` that are not an IP or CIDR. */
export function invalidTrustedProxyEntries(raw: string | undefined): string[] {
  return trustedProxyEntries(raw).filter((entry) => parseCidr(entry) === null)
}

function trustedProxyRanges(): ParsedCidr[] {
  const raw = process.env.TRUSTED_PROXY_ADDRESSES ?? ''
  if (trustedProxyCache?.raw !== raw) {
    const ranges = trustedProxyEntries(raw).flatMap((entry) => parseCidr(entry) ?? [])
    trustedProxyCache = { raw, ranges }
  }
  return trustedProxyCache.ranges
}

/**
 * Who is the client, and which proxy headers may be believed.
 *
 * Forwarded-for headers are fully client-controlled unless a proxy the
 * operator runs sets or overwrites them. Two settings say so, and BOTH are
 * needed (#4148):
 *
 * - `TRUST_PROXY_HEADERS=true` — a reverse proxy sits in front of the app.
 * - `TRUSTED_PROXY_ADDRESSES` — the addresses (IPs or CIDRs, IPv4 or IPv6) that
 *   proxy connects from. A header is believed only when the TCP peer of THIS
 *   request is in the list. Without it the switch would trust any peer that can
 *   reach the app port, so a host or pod that bypasses the proxy, or a
 *   neighbouring container, could pick its own client address — and with it its
 *   own rate-limit bucket and webhook-allowlist verdict. With the switch on and
 *   no list, nothing is believed (validateConfig refuses that in production).
 *
 * When trusted, the client is the right-most `X-Forwarded-For` entry — the one
 * appended by the nearest trusted hop, not the left-most, which the client
 * controls. When the header is absent or is not an address, the TCP peer is the
 * answer: a trusted proxy that sends no `X-Forwarded-For` has told us nothing
 * about the client, and `X-Real-IP` is never consulted — none of the shipped
 * proxies sets or strips it, so honouring it would let the client choose.
 *
 * `CF-Connecting-IP` is deliberately NOT consulted either (issue #1606).
 * Nothing in this architecture is ever behind Cloudflare or any other CDN: TLS
 * terminates on the origin host with a Let's Encrypt certificate, because the
 * Android client pins ISRG Root X1/X2 and hard-fails on any other chain (see
 * CLAUDE.md and the four places under deploy/ that say so). So the header is
 * never set by a trusted hop here; it only arrives because a client chose to
 * send it.
 *
 * Every shipped deploy option renders both settings from the address of its own
 * proxy: see deploy/docker/tests/client-ip-env.test.ts.
 */

/**
 * True when the proxy headers on `req` (`X-Forwarded-For`, `X-Forwarded-Proto`)
 * may be believed: proxy trust is on AND the TCP peer is a configured trusted
 * proxy. A request with no recorded peer is never trusted.
 */
export function proxyHeadersTrusted(req: Request): boolean {
  if (process.env.TRUST_PROXY_HEADERS !== 'true') return false
  const peer = socketAddresses.get(req)
  if (!peer) return false
  return isIpInRanges(peer, trustedProxyRanges())
}

export function getClientIp(req: Request): string {
  if (proxyHeadersTrusted(req)) {
    const parts = (req.headers.get('X-Forwarded-For') ?? '').split(',').map((p) => p.trim()).filter(Boolean)
    const last = parts[parts.length - 1]
    if (last && parseIp(last)) return last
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
