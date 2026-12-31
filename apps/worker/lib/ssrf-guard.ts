/**
 * Comprehensive SSRF protection for user-supplied URLs.
 *
 * Blocks internal, loopback, link-local, CGNAT, and reserved addresses
 * including IPv4-mapped IPv6 variants.
 */

import { lookup } from 'node:dns/promises'
import { isIPv4, isIPv6 } from 'node:net'

/**
 * Expand an IPv6 literal into its eight 16-bit groups, or null when it is not
 * one. Handles `::` compression and an embedded dotted-quad tail.
 */
function ipv6Groups(address: string): number[] | null {
  let h = address.toLowerCase()
  const zone = h.indexOf('%')
  if (zone !== -1) h = h.slice(0, zone)
  if (!isIPv6(h)) return null

  // An embedded IPv4 tail (::ffff:1.2.3.4) is two groups.
  const tail = h.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number)
    h = h.slice(0, h.length - tail[0].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }

  const [head, rest, ...extra] = h.split('::')
  if (extra.length > 0) return null
  const left = head ? head.split(':') : []
  const right = rest === undefined ? [] : rest ? rest.split(':') : []
  const fill = rest === undefined ? 0 : 8 - left.length - right.length
  if (fill < 0 || (rest === undefined && left.length !== 8)) return null
  const groups = [...left, ...Array<string>(fill).fill('0'), ...right].map((g) => parseInt(g, 16))
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null
}

function isInternalIPv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const v4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`

  // ::  (unspecified) and ::1 (loopback)
  if (groups.slice(0, 7).every((g) => g === 0) && (g7 === 0 || g7 === 1)) return true
  // ::ffff:0:0/96 IPv4-mapped, and ::/96 IPv4-compatible — judged by the IPv4 inside.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) return isInternalIPv4(v4)
  // 64:ff9b::/96 NAT64 — the IPv4 it translates to.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isInternalIPv4(v4)
  // fe80::/10 link-local, fec0::/10 site-local (deprecated, still routable inside a site)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true
  // fc00::/7 unique local
  if ((g0 & 0xfe00) === 0xfc00) return true
  return false
}

/**
 * Returns true if the address (or literal host) is an internal/reserved one
 * that should not be fetched from server-side code. A bare DNS name is never
 * internal HERE — it has to be resolved, and every address it resolves to
 * judged (see {@link resolveExternalTarget}).
 */
export function isInternalAddress(hostname: string): boolean {
  // Normalize: strip IPv6 brackets
  const h = hostname.replace(/^\[|\]$/g, '')

  // --- IPv6 checks ---
  if (h.includes(':')) {
    const groups = ipv6Groups(h)
    // Not a parseable IPv6 literal — nothing on the wire can be addressed by it.
    return groups ? isInternalIPv6(groups) : false
  }

  // --- Hostname checks ---
  const lower = h.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true
  if (lower === '0.0.0.0') return true

  // --- IPv4 checks ---
  return isInternalIPv4(h)
}

function isInternalIPv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false

  const octets = parts.map(Number)
  if (octets.some(o => isNaN(o) || o < 0 || o > 255)) return false

  const [a, b] = octets

  // Loopback: 127.0.0.0/8
  if (a === 127) return true

  // Private: 10.0.0.0/8
  if (a === 10) return true

  // Private: 172.16.0.0/12 (172.16.x.x - 172.31.x.x)
  if (a === 172 && b >= 16 && b <= 31) return true

  // Private: 192.168.0.0/16
  if (a === 192 && b === 168) return true

  // Link-local: 169.254.0.0/16
  if (a === 169 && b === 254) return true

  // CGNAT (Carrier-Grade NAT): 100.64.0.0/10 (100.64.x.x - 100.127.x.x)
  if (a === 100 && b >= 64 && b <= 127) return true

  // Reserved/experimental: 240.0.0.0/4
  if (a >= 240) return true

  // Broadcast
  if (a === 255 && b === 255) return true

  // Current network: 0.0.0.0/8
  if (a === 0) return true

  return false
}

/**
 * Hostnames of the stack's own sidecars. They resolve to private (compose
 * network) addresses by design, so the resolving guard has to be told they are
 * the deployment's own — the one exception to "never connect to internal space".
 *
 * Declared by the DEPLOY, never by an admin: these defaults are the
 * docker-compose service names, `SSRF_SIDECAR_HOSTS` (comma-separated
 * hostnames) replaces them wholesale, and the hosts of the sidecar URLs the
 * deploy already hands the app (`SIGNAL_NOTIFIER_URL`, `SIP_BRIDGE_URL`,
 * `SIGNAL_BRIDGE_URL`) are added. No request body, settings row or admin
 * route feeds this list. The Signal bridge itself is not on it: the app reaches
 * the bridge through `signal-bridge-filter` only (#4281).
 */
const DEFAULT_SIDECAR_HOSTS = ['signal-bridge-filter', 'signal-notifier', 'sip-bridge', 'asterisk'] as const

const SIDECAR_URL_ENV_VARS = ['SIGNAL_NOTIFIER_URL', 'SIP_BRIDGE_URL', 'SIGNAL_BRIDGE_URL'] as const

export function sidecarHostAllowlist(env: Record<string, string | undefined> = process.env): ReadonlySet<string> {
  const declared = env.SSRF_SIDECAR_HOSTS?.trim()
  const hosts = new Set<string>(
    declared
      ? declared.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
      : DEFAULT_SIDECAR_HOSTS,
  )
  for (const name of SIDECAR_URL_ENV_VARS) {
    const value = env[name]
    if (!value) continue
    try {
      hosts.add(new URL(value).hostname.toLowerCase())
    } catch {
      // A malformed deploy value declares nothing.
    }
  }
  // An IP literal is never a sidecar name: the allowlist exists so a NAME can
  // reach the compose network, and a literal would let any address through.
  for (const h of hosts) if (h.includes(':') || isIPv4(h) || h === 'localhost') hosts.delete(h)
  return hosts
}

/** Every address a hostname resolves to, via getaddrinfo (what `fetch` itself consults). */
async function resolveHost(hostname: string): Promise<string[]> {
  const results = await lookup(hostname, { all: true, verbatim: true })
  return results.map((r) => r.address)
}

/** Where a guarded request is allowed to connect, and the address it must connect to. */
export interface ExternalTarget {
  /** Hostname as written in the URL (lower-cased, IPv6 brackets stripped). */
  hostname: string
  /** The address that was checked — the connection has to use exactly this one. */
  address: string
  /** True when `hostname` is a literal address (nothing to pin). */
  literal: boolean
  /** True when the host is on the deploy-declared sidecar allowlist. */
  sidecar: boolean
}

/**
 * Judge a URL's destination: resolve its host and refuse internal space unless
 * the host is a deploy-declared sidecar. Fail-closed on any DNS failure.
 */
export async function resolveExternalTarget(
  url: string,
  label = 'URL',
): Promise<{ target: ExternalTarget; error: null } | { target: null; error: string }> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { target: null, error: `Invalid ${label}` }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { target: null, error: `${label} must use HTTP or HTTPS` }
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const literal = hostname.includes(':') || isIPv4(hostname)
  const internalMessage = `${label} must not point to internal/loopback addresses`

  if (literal) {
    return isInternalAddress(hostname)
      ? { target: null, error: internalMessage }
      : { target: { hostname, address: hostname, literal, sidecar: false }, error: null }
  }

  const sidecar = sidecarHostAllowlist().has(hostname)
  if (!sidecar && isInternalAddress(hostname)) return { target: null, error: internalMessage }

  let addresses: string[]
  try {
    addresses = await resolveHost(hostname)
  } catch {
    // H07: fail-closed — unknown is untrusted.
    return { target: null, error: `${label} DNS resolution failed — cannot verify address safety` }
  }
  if (addresses.length === 0) {
    return { target: null, error: `${label} DNS resolution failed — cannot verify address safety` }
  }
  if (!sidecar && addresses.some((a) => isInternalAddress(a))) {
    return { target: null, error: `${label} resolves to internal address (DNS rebinding protection)` }
  }
  return { target: { hostname, address: addresses[0], literal, sidecar }, error: null }
}

/**
 * Validate a user-supplied URL for SSRF safety, without resolving DNS.
 * Returns null if safe, or an error message if blocked.
 *
 * This is lexical only: a hostname that RESOLVES to internal space passes.
 * Anything that goes on to connect must use {@link validateExternalUrlWithDns}
 * or `safeFetch` with its guard on.
 */
export function validateExternalUrl(url: string, label = 'URL'): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return `Invalid ${label}`
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return `${label} must use HTTP or HTTPS`
  }

  if (isInternalAddress(parsed.hostname)) {
    return `${label} must not point to internal/loopback addresses`
  }

  return null
}

/**
 * Resolve DNS and validate that no resolved address is internal (the
 * deploy-declared sidecar hosts excepted). Returns null if safe, or an error
 * message if blocked.
 */
export async function validateExternalUrlWithDns(url: string, label = 'URL'): Promise<string | null> {
  return (await resolveExternalTarget(url, label)).error
}
