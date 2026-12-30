import { describe, expect, it } from 'vitest'
import { isIpInCidr, isIpInCidrs, parseCidr, parseIp } from '@worker/lib/ip-cidr'

describe('parseIp', () => {
  it.each(['203.0.113.7', '0.0.0.0', '255.255.255.255', '::', '::1', '2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', 'fe80::1%eth0'])(
    'accepts %s',
    (ip) => expect(parseIp(ip)).not.toBeNull(),
  )

  it.each(['', 'unknown', '256.1.1.1', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1:2:3:4:5:6:7:8:9', '2001:db8::1::2', '12345::', ':::', 'g::1', 'fingerprint:ua:en', '1.2.3.4:80'])(
    'refuses %j',
    (ip) => expect(parseIp(ip)).toBeNull(),
  )

  it('reads an IPv4-mapped IPv6 address as the IPv4 address it carries', () => {
    expect(parseIp('::ffff:203.0.113.7')).toEqual(parseIp('203.0.113.7'))
    expect(parseIp('::ffff:cb00:7107')).toEqual(parseIp('203.0.113.7'))
  })

  it('reads the same IPv6 address however it is written', () => {
    expect(parseIp('2001:DB8::1')).toEqual(parseIp('2001:0db8:0:0:0:0:0:1'))
  })
})

describe('parseCidr', () => {
  it('treats a bare address as a single host', () => {
    expect(parseCidr('203.0.113.7')?.prefix).toBe(32)
    expect(parseCidr('2001:db8::1')?.prefix).toBe(128)
  })

  it.each(['203.0.113.0/33', '2001:db8::/129', '203.0.113.0/', '203.0.113.0/-1', '203.0.113.0/x', 'nope/24', '203.0.113.0/24/1'])(
    'refuses %j',
    (cidr) => expect(parseCidr(cidr)).toBeNull(),
  )
})

describe('isIpInCidr', () => {
  it('matches IPv4 ranges', () => {
    expect(isIpInCidr('203.0.113.7', '203.0.113.0/24')).toBe(true)
    expect(isIpInCidr('203.0.114.7', '203.0.113.0/24')).toBe(false)
    expect(isIpInCidr('203.0.113.7', '203.0.113.7')).toBe(true)
    expect(isIpInCidr('203.0.113.8', '203.0.113.7')).toBe(false)
    expect(isIpInCidr('203.0.113.7', '0.0.0.0/0')).toBe(true)
    expect(isIpInCidr('203.0.113.7', '203.0.113.6/31')).toBe(true)
    expect(isIpInCidr('203.0.113.5', '203.0.113.6/31')).toBe(false)
  })

  it('matches IPv6 ranges', () => {
    expect(isIpInCidr('2001:db8:1::7', '2001:db8:1::/48')).toBe(true)
    expect(isIpInCidr('2001:db8:2::7', '2001:db8:1::/48')).toBe(false)
    expect(isIpInCidr('2001:db8::1', '2001:db8::1')).toBe(true)
    expect(isIpInCidr('2001:db8::2', '2001:db8::1')).toBe(false)
    expect(isIpInCidr('2001:db8::2', '::/0')).toBe(true)
    expect(isIpInCidr('2001:db8:0:1::', '2001:db8::/64')).toBe(false)
  })

  it('never matches across families (an IPv6 peer is not an IPv4 number)', () => {
    // The old IPv4-only parser read 2001:db8::1 as a meaningless number and could
    // match an IPv4 range or a /0 by accident.
    expect(isIpInCidr('2001:db8::1', '203.0.113.0/24')).toBe(false)
    expect(isIpInCidr('2001:db8::1', '0.0.0.0/0')).toBe(false)
    expect(isIpInCidr('203.0.113.7', '2001:db8::/32')).toBe(false)
    expect(isIpInCidr('203.0.113.7', '::/0')).toBe(false)
  })

  it('compares an IPv4-mapped IPv6 peer against IPv4 ranges', () => {
    expect(isIpInCidr('::ffff:203.0.113.7', '203.0.113.0/24')).toBe(true)
    expect(isIpInCidr('203.0.113.7', '::ffff:203.0.113.0/120')).toBe(true)
    expect(isIpInCidr('::ffff:203.0.114.7', '203.0.113.0/24')).toBe(false)
  })

  it('refuses an unparseable address or range — a malformed allowlist entry fails closed', () => {
    expect(isIpInCidr('fingerprint:ua:en', '0.0.0.0/0')).toBe(false)
    expect(isIpInCidr('203.0.113.7', '203.0.113.0/99')).toBe(false)
    expect(isIpInCidr('203.0.113.7', 'garbage')).toBe(false)
  })
})

describe('isIpInCidrs', () => {
  it('is true when any entry matches and ignores malformed ones', () => {
    expect(isIpInCidrs('2001:db8::7', ['garbage', '203.0.113.0/24', '2001:db8::/32'])).toBe(true)
    expect(isIpInCidrs('192.0.2.1', ['garbage', '203.0.113.0/24', '2001:db8::/32'])).toBe(false)
    expect(isIpInCidrs('203.0.113.7', [])).toBe(false)
  })
})
