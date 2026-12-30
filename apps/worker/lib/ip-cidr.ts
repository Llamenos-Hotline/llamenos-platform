/**
 * IP address and CIDR matching for IPv4 and IPv6 — dependency-free.
 *
 * Two callers need the same answer to "is this address inside that range?":
 * the provider webhook allowlists (`*_WEBHOOK_IPS`, middleware/webhook-ip-allowlist.ts)
 * and the trusted-proxy list (`TRUSTED_PROXY_ADDRESSES`, lib/client-ip.ts). Since
 * the server records the real socket address of every request, an IPv6 peer
 * reaches both; a parser that only knew IPv4 turned such an address into a
 * meaningless number (#4148).
 *
 * Anything that does not parse — a bad address, a bad prefix length — matches
 * nothing. A malformed allowlist entry therefore fails closed.
 */

export interface ParsedIp {
  family: 4 | 6
  value: bigint
}

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function parseV4(text: string): bigint | null {
  const m = V4.exec(text)
  if (!m) return null
  let value = 0n
  for (let i = 1; i <= 4; i++) {
    // No leading zeros: `010` is ambiguous (octal in some parsers), so refuse it.
    if (m[i].length > 1 && m[i].startsWith('0')) return null
    const octet = Number(m[i])
    if (octet > 255) return null
    value = (value << 8n) | BigInt(octet)
  }
  return value
}

function parseV6(input: string): bigint | null {
  // A zone id (`fe80::1%eth0`) is not part of the address.
  const text = input.split('%', 1)[0]
  if (text === '' || !/^[0-9a-fA-F:.]+$/.test(text)) return null

  // An embedded IPv4 tail (`::ffff:203.0.113.7`) stands for the last two groups.
  let head = text
  const lastColon = text.lastIndexOf(':')
  if (text.includes('.')) {
    const tail = parseV4(text.slice(lastColon + 1))
    if (tail === null) return null
    head = `${text.slice(0, lastColon + 1)}${(tail >> 16n).toString(16)}:${(tail & 0xffffn).toString(16)}`
  }

  const halves = head.split('::')
  if (halves.length > 2) return null
  const toGroups = (s: string): string[] | null => {
    if (s === '') return []
    const groups = s.split(':')
    return groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g)) ? groups : null
  }
  const left = toGroups(halves[0])
  const right = halves.length === 2 ? toGroups(halves[1]) : []
  if (left === null || right === null) return null

  let groups: string[]
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length
    // `::` must stand for at least one group.
    if (missing < 1) return null
    groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    if (left.length !== 8) return null
    groups = left
  }
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n)
}

/**
 * Parse an IP address. An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is
 * returned as the IPv4 address it carries, so it compares against IPv4 ranges.
 */
export function parseIp(text: string): ParsedIp | null {
  const trimmed = text.trim()
  const v4 = parseV4(trimmed)
  if (v4 !== null) return { family: 4, value: v4 }
  const v6 = parseV6(trimmed)
  if (v6 === null) return null
  if (v6 >> 32n === 0xffffn) return { family: 4, value: v6 & 0xffffffffn }
  return { family: 6, value: v6 }
}

export interface ParsedCidr extends ParsedIp {
  prefix: number
}

/**
 * Parse `address` or `address/prefix`. A bare address is a single-host range.
 * An IPv4-mapped IPv6 range is read as the IPv4 range it names.
 */
export function parseCidr(text: string): ParsedCidr | null {
  const trimmed = text.trim()
  const slash = trimmed.indexOf('/')
  const addressText = slash === -1 ? trimmed : trimmed.slice(0, slash)
  const ip = parseIp(addressText)
  if (!ip) return null
  const mappedFromV6 = ip.family === 4 && addressText.includes(':')
  const width = ip.family === 4 ? 32 : 128
  if (slash === -1) return { ...ip, prefix: width }
  const prefixText = trimmed.slice(slash + 1)
  if (!/^\d{1,3}$/.test(prefixText)) return null
  let prefix = Number(prefixText)
  // `::ffff:0:0/96` spans the whole IPv4 space; its prefix counts from bit 0 of the 128.
  if (mappedFromV6) prefix -= 96
  if (prefix < 0 || prefix > width) return null
  return { ...ip, prefix }
}

function inRange(ip: ParsedIp, range: ParsedCidr): boolean {
  if (ip.family !== range.family) return false
  const width = ip.family === 4 ? 32n : 128n
  const shift = width - BigInt(range.prefix)
  return ip.value >> shift === range.value >> shift
}

/** True when `ip` is inside `cidr`. A different family, or either side unparseable, is false. */
export function isIpInCidr(ip: string, cidr: string): boolean {
  const address = parseIp(ip)
  const range = parseCidr(cidr)
  return address !== null && range !== null && inRange(address, range)
}

/** True when `ip` is inside any of `ranges`, already parsed (see parseCidr). */
export function isIpInRanges(ip: string, ranges: readonly ParsedCidr[]): boolean {
  const address = parseIp(ip)
  return address !== null && ranges.some((range) => inRange(address, range))
}

export function isIpInCidrs(ip: string, cidrs: readonly string[]): boolean {
  return isIpInRanges(ip, cidrs.flatMap((cidr) => parseCidr(cidr) ?? []))
}
