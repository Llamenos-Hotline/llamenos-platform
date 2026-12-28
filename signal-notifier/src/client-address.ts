import { BlockList, isIP } from 'node:net'
import type { Context } from 'hono'

/**
 * Who a request came from, for rate limiting (#3555).
 *
 * The key is the transport-level peer address: the one value the caller cannot choose.
 * `X-Forwarded-For` / `X-Real-IP` are consulted ONLY when that peer is a configured
 * trusted proxy (SIGNAL_NOTIFIER_TRUSTED_PROXIES) — a header is believable only as far
 * as the hop that set it, and the supported deployments put no proxy in front of this
 * sidecar (it sits on the internal network; the app server and clients reach it
 * directly). Without the setting, a forwarded header is never read, so a caller cannot
 * pick its own bucket by varying it.
 */

/** Shared bucket for a request whose peer address is unavailable (never a caller choice). */
export const UNKNOWN_PEER = 'unknown'

export class TrustedProxies {
  private readonly list = new BlockList()
  readonly size: number

  /** Entries are IPv4/IPv6 addresses or CIDR ranges. Throws on anything else. */
  constructor(entries: readonly string[] = []) {
    for (const entry of entries) {
      const [addr, prefix, extra] = entry.split('/')
      const family = isIP(addr) === 6 ? 'ipv6' : 'ipv4'
      const bits = prefix === undefined ? undefined : Number(prefix)
      const max = family === 'ipv6' ? 128 : 32
      if (
        !isIP(addr) ||
        extra !== undefined ||
        (bits !== undefined && (!/^\d+$/.test(prefix ?? '') || bits > max))
      ) {
        throw new Error(`'${entry}' is not an IP address or CIDR range`)
      }
      if (bits === undefined) this.list.addAddress(addr, family)
      else this.list.addSubnet(addr, bits, family)
    }
    this.size = entries.length
  }

  has(address: string): boolean {
    const normal = normalizeAddress(address)
    const family = isIP(normal)
    return family !== 0 && this.list.check(normal, family === 6 ? 'ipv6' : 'ipv4')
  }
}

/** `::ffff:203.0.113.7` and `203.0.113.7` are one client. */
function normalizeAddress(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)
  return mapped ? mapped[1] : address
}

/** Parse SIGNAL_NOTIFIER_TRUSTED_PROXIES: comma-separated, blanks ignored. */
export function parseTrustedProxies(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

function peerAddress(c: Context): string | undefined {
  // Bun passes its server as the second argument of fetch(), which Hono exposes as c.env.
  const env = c.env as { requestIP?: (req: Request) => { address: string } | null } | undefined
  const address = env?.requestIP?.(c.req.raw)?.address
  return address ? normalizeAddress(address) : undefined
}

/**
 * The rate-limit key for a request: the peer address, or — when the peer is a trusted
 * proxy — the nearest address in `X-Forwarded-For` that is not itself a trusted proxy
 * (walking right to left, so entries the client prepended are never reached), else
 * `X-Real-IP`. A header value that is not an IP address is ignored.
 */
export function clientKey(c: Context, trusted: TrustedProxies): string {
  const peer = peerAddress(c)
  if (!peer) return UNKNOWN_PEER
  if (!trusted.has(peer)) return peer

  const forwarded = (c.req.header('x-forwarded-for') ?? '').split(',').map((s) => normalizeAddress(s.trim()))
  for (let i = forwarded.length - 1; i >= 0; i--) {
    const hop = forwarded[i]
    if (!isIP(hop)) break
    if (!trusted.has(hop)) return hop
  }
  const real = normalizeAddress((c.req.header('x-real-ip') ?? '').trim())
  return isIP(real) ? real : peer
}
