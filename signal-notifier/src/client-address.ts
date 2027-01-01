import { BlockList, isIP } from 'node:net'
import type { Context } from 'hono'

/**
 * Who a request came from, for rate limiting (#3555).
 *
 * The key is the transport-level peer address: the one value the caller cannot choose.
 * A forwarded header is consulted ONLY when that peer is a configured trusted proxy
 * (SIGNAL_NOTIFIER_TRUSTED_PROXIES), and then ONLY the one header the operator named
 * (SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER) — a proxy that overwrites one of
 * `X-Forwarded-For` / `X-Real-IP` leaves the other under the client's control, so the
 * other is never read, not even as a fallback (#4147). Docker Compose trusts the one
 * network that only its Caddy shares with this sidecar, which forwards clients'
 * /register-client (#4282); the app server reaches it on another network and is not believed.
 * Without the setting, a forwarded header is never read, so a caller cannot pick its own
 * bucket by varying it.
 */

/** Shared bucket for a request whose peer address is unavailable (never a caller choice). */
export const UNKNOWN_PEER = 'unknown'

/** The header a trusted proxy is configured to overwrite with the client's address. */
export const FORWARDED_HEADERS = ['x-forwarded-for', 'x-real-ip'] as const
export type ForwardedHeader = (typeof FORWARDED_HEADERS)[number]

/** Parse SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER. Throws on anything but a supported header name. */
export function parseForwardedHeader(value: string | undefined): ForwardedHeader | undefined {
  const name = (value ?? '').trim().toLowerCase()
  if (!name) return undefined
  const header = FORWARDED_HEADERS.find((h) => h === name)
  if (!header) throw new Error(`'${value?.trim()}' is not one of ${FORWARDED_HEADERS.join(', ')}`)
  return header
}

/** A parsed IP address: `text` is canonical (IPv6 fully expanded), `key` is what a limiter buckets on. */
interface ParsedAddress {
  family: 'ipv4' | 'ipv6'
  text: string
  key: string
}

const hex = (n: number) => n.toString(16)

/**
 * Parse an address as it appears in a transport peer or a forwarded header: an optional
 * `:port` and `[brackets]` are dropped, an IPv6 zone id is dropped, IPv6 is put in one
 * canonical form, and an IPv4-mapped IPv6 address (`::ffff:203.0.113.7`, or its hex form
 * `::ffff:cb00:7107`) is the IPv4 client it names. An IPv6 client is keyed by its /64:
 * one subscriber holds a whole /64, so keying each address separately would let one
 * client fill the limiter's key table. Returns undefined for anything that is not an IP.
 */
export function parseAddress(raw: string): ParsedAddress | undefined {
  let s = raw.trim()
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s)
  if (bracketed) s = bracketed[1]
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(s)) s = s.slice(0, s.lastIndexOf(':'))
  const zone = s.indexOf('%')
  if (zone !== -1) s = s.slice(0, zone)

  const family = isIP(s)
  if (family === 4) return { family: 'ipv4', text: s, key: s }
  if (family !== 6) return undefined

  const groups = expandIPv6(s)
  if (!groups) return undefined
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff
  if (mapped) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    return { family: 'ipv4', text: v4, key: v4 }
  }
  return {
    family: 'ipv6',
    text: groups.map(hex).join(':'),
    key: `${groups.slice(0, 4).map(hex).join(':')}::/64`,
  }
}

/** The eight 16-bit groups of a valid IPv6 address (`isIP(s) === 6`), or undefined. */
function expandIPv6(s: string): number[] | undefined {
  let text = s
  // An embedded dotted-quad tail is two groups.
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (dotted) {
    const [, head, a, b, c, d] = dotted
    text = `${head}${hex((Number(a) << 8) | Number(b))}:${hex((Number(c) << 8) | Number(d))}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const toGroups = (part: string) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)))
  const head = toGroups(halves[0])
  const tail = halves.length === 2 ? toGroups(halves[1]) : []
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 ? fill !== 0 : fill < 0) return undefined
  const groups = [...head, ...new Array<number>(halves.length === 2 ? fill : 0).fill(0), ...tail]
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined
}

export class TrustedProxies {
  private readonly list = new BlockList()
  readonly size: number
  /** The one forwarded header a listed proxy is configured to overwrite; undefined with no proxies. */
  readonly header: ForwardedHeader | undefined

  /**
   * Entries are IPv4/IPv6 addresses or CIDR ranges. Throws on anything else, and on a
   * non-empty list with no header named: which header the proxy overwrites is the
   * operator's fact, and guessing it would believe one a client can still set.
   */
  constructor(entries: readonly string[] = [], header?: ForwardedHeader) {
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
    if (entries.length > 0 && !header) {
      throw new Error(`a header to read is required: set it to one of ${FORWARDED_HEADERS.join(', ')}`)
    }
    this.size = entries.length
    this.header = entries.length > 0 ? header : undefined
  }

  has(address: string): boolean {
    const parsed = parseAddress(address)
    return parsed !== undefined && this.list.check(parsed.text, parsed.family)
  }
}

/** Parse SIGNAL_NOTIFIER_TRUSTED_PROXIES: comma-separated, blanks ignored. */
export function parseTrustedProxies(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

function peerAddress(c: Context): ParsedAddress | undefined {
  // Bun passes its server as the second argument of fetch(), which Hono exposes as c.env.
  const env = c.env as { requestIP?: (req: Request) => { address: string } | null } | undefined
  const address = env?.requestIP?.(c.req.raw)?.address
  return address ? parseAddress(address) : undefined
}

/**
 * The rate-limit key for a request: the peer address, or — when the peer is a trusted
 * proxy — the client address that proxy reports in the ONE header it is configured to
 * overwrite. For `X-Forwarded-For` that is the nearest address that is not itself a
 * trusted proxy (walking right to left, so entries the client prepended are never
 * reached); for `X-Real-IP` it is the value. A value that is not an IP address, or a
 * chain of nothing but trusted proxies, falls back to the peer — never to the other header.
 */
export function clientKey(c: Context, trusted: TrustedProxies): string {
  const peer = peerAddress(c)
  if (!peer) return UNKNOWN_PEER
  if (!trusted.header || !trusted.has(peer.text)) return peer.key

  const value = c.req.header(trusted.header) ?? ''
  if (trusted.header === 'x-real-ip') return parseAddress(value)?.key ?? peer.key

  const hops = value.split(',')
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = parseAddress(hops[i])
    if (!hop) return peer.key
    if (!trusted.has(hop.text)) return hop.key
  }
  return peer.key
}
