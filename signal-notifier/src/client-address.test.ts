import { describe, expect, test } from 'vitest'
import { Hono } from 'hono'
import { clientKey, parseAddress, parseForwardedHeader, TrustedProxies, UNKNOWN_PEER, parseTrustedProxies } from './client-address'

/** Run clientKey for a request from `peer` (undefined = no transport address available). */
async function keyFor(peer: string | undefined, headers: Record<string, string>, trusted: TrustedProxies) {
  let key = ''
  const app = new Hono()
  app.get('/', (c) => {
    key = clientKey(c, trusted)
    return c.text('ok')
  })
  const env = peer ? { requestIP: () => ({ address: peer }) } : undefined
  await app.fetch(new Request('http://localhost/', { headers }), env)
  return key
}

describe('clientKey', () => {
  const none = new TrustedProxies()

  test('keys on the peer address and ignores forwarded headers by default', async () => {
    const headers = { 'x-forwarded-for': '198.51.100.9', 'x-real-ip': '198.51.100.10' }
    expect(await keyFor('203.0.113.5', headers, none)).toBe('203.0.113.5')
  })

  test('varying the forwarded header does not change the key', async () => {
    const a = await keyFor('203.0.113.5', { 'x-forwarded-for': '1.1.1.1' }, none)
    const b = await keyFor('203.0.113.5', { 'x-forwarded-for': '2.2.2.2' }, none)
    expect(a).toBe(b)
  })

  test('no transport address is one shared key, never a header value', async () => {
    expect(await keyFor(undefined, { 'x-forwarded-for': '1.1.1.1' }, none)).toBe(UNKNOWN_PEER)
  })

  test('IPv4-mapped IPv6 peers are the same client as their IPv4 form', async () => {
    expect(await keyFor('::ffff:203.0.113.5', {}, none)).toBe('203.0.113.5')
  })

  test('a trusted proxy peer: the nearest untrusted X-Forwarded-For hop is the client', async () => {
    const trusted = new TrustedProxies(['10.0.0.0/8'], 'x-forwarded-for')
    // Client-prepended junk on the left is never reached.
    const headers = { 'x-forwarded-for': '9.9.9.9, 198.51.100.9, 10.1.2.3' }
    expect(await keyFor('10.0.0.2', headers, trusted)).toBe('198.51.100.9')
  })

  test('a trusted proxy peer with no usable header falls back to the peer', async () => {
    const trusted = new TrustedProxies(['10.0.0.2'], 'x-forwarded-for')
    expect(await keyFor('10.0.0.2', {}, trusted)).toBe('10.0.0.2')
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': 'not-an-ip' }, trusted)).toBe('10.0.0.2')
    // A chain of nothing but trusted proxies names no client.
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': '10.0.0.2' }, trusted)).toBe('10.0.0.2')
  })

  test('a malformed hop falls back to the peer, not to the header the proxy does not set', async () => {
    const forwarded = new TrustedProxies(['10.0.0.2'], 'x-forwarded-for')
    // X-Real-IP is client-controlled here: reading it would let the caller pick its bucket.
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': 'garbage', 'x-real-ip': '1.2.3.4' }, forwarded)).toBe('10.0.0.2')
    expect(await keyFor('10.0.0.2', { 'x-real-ip': '1.2.3.4' }, forwarded)).toBe('10.0.0.2')
  })

  test('X-Real-IP configured: it is the client, and X-Forwarded-For is never read', async () => {
    const trusted = new TrustedProxies(['10.0.0.2'], 'x-real-ip')
    expect(await keyFor('10.0.0.2', { 'x-real-ip': '198.51.100.9', 'x-forwarded-for': '1.1.1.1' }, trusted)).toBe('198.51.100.9')
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': '1.1.1.1' }, trusted)).toBe('10.0.0.2')
    expect(await keyFor('10.0.0.2', { 'x-real-ip': 'garbage', 'x-forwarded-for': '1.1.1.1' }, trusted)).toBe('10.0.0.2')
  })

  test('forwarded addresses carry ports and brackets, and an IPv6 client is keyed by its /64', async () => {
    const xff = new TrustedProxies(['10.0.0.2'], 'x-forwarded-for')
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': '198.51.100.9:5678' }, xff)).toBe('198.51.100.9')
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': '[2001:db8:1:2:3:4:5:6]:443' }, xff)).toBe('2001:db8:1:2::/64')
    const real = new TrustedProxies(['10.0.0.2'], 'x-real-ip')
    expect(await keyFor('10.0.0.2', { 'x-real-ip': '[2001:db8::1]' }, real)).toBe('2001:db8:0:0::/64')
  })

  test('a trusted proxy is recognised however its address is written', async () => {
    const trusted = new TrustedProxies(['10.0.0.2', '2001:db8:ffff::1'], 'x-forwarded-for')
    // Hops are walked past a proxy named with a port, in mapped or in uppercase/expanded IPv6 form.
    const headers = { 'x-forwarded-for': '198.51.100.9, 10.0.0.2:8080, ::FFFF:0a00:0002, 2001:0DB8:FFFF:0000:0000:0000:0000:0001' }
    expect(await keyFor('10.0.0.2', headers, trusted)).toBe('198.51.100.9')
  })

  test('IPv6 peers are keyed by /64: one subnet is one client', async () => {
    const a = await keyFor('2001:db8:aaaa:bbbb::1', {}, none)
    const b = await keyFor('2001:db8:aaaa:bbbb:ffff:ffff:ffff:ffff', {}, none)
    const c = await keyFor('2001:db8:aaaa:bbbc::1', {}, none)
    expect(a).toBe('2001:db8:aaaa:bbbb::/64')
    expect(b).toBe(a)
    expect(c).not.toBe(a)
  })

  test('an untrusted peer cannot borrow a trusted proxy’s privilege', async () => {
    const trusted = new TrustedProxies(['10.0.0.2'], 'x-forwarded-for')
    expect(await keyFor('203.0.113.5', { 'x-forwarded-for': '10.0.0.2' }, trusted)).toBe('203.0.113.5')
  })
})

describe('TrustedProxies', () => {
  test('matches addresses and CIDR ranges, IPv4 and IPv6', () => {
    const t = new TrustedProxies(['192.0.2.1', '10.0.0.0/8', '2001:db8::/32'], 'x-real-ip')
    expect(t.has('192.0.2.1')).toBe(true)
    expect(t.has('10.200.1.1')).toBe(true)
    expect(t.has('2001:db8::1')).toBe(true)
    expect(t.has('192.0.2.2')).toBe(false)
    expect(t.has('not-an-ip')).toBe(false)
  })

  test.each(['nope', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/8/8', '2001:db8::/129', ''])('rejects %j', (entry) => {
    expect(() => new TrustedProxies([entry], 'x-real-ip')).toThrow(/not an IP address or CIDR/)
  })

  test('a proxy list with no header named is refused', () => {
    expect(() => new TrustedProxies(['10.0.0.2'])).toThrow(/header to read is required/)
    expect(new TrustedProxies().header).toBeUndefined()
  })

  test('parseForwardedHeader accepts the two names, any case, and nothing else', () => {
    expect(parseForwardedHeader(' X-Forwarded-For ')).toBe('x-forwarded-for')
    expect(parseForwardedHeader('x-real-ip')).toBe('x-real-ip')
    expect(parseForwardedHeader('')).toBeUndefined()
    expect(parseForwardedHeader(undefined)).toBeUndefined()
    expect(() => parseForwardedHeader('forwarded')).toThrow(/not one of x-forwarded-for, x-real-ip/)
  })

  test('parseTrustedProxies splits on commas and drops blanks', () => {
    expect(parseTrustedProxies(' 10.0.0.1 , ,10.0.0.0/8,')).toEqual(['10.0.0.1', '10.0.0.0/8'])
    expect(parseTrustedProxies(undefined)).toEqual([])
  })
})

describe('parseAddress', () => {
  test.each([
    ['203.0.113.7', '203.0.113.7'],
    ['203.0.113.7:5678', '203.0.113.7'],
    [' 203.0.113.7 ', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['::FFFF:CB00:7107', '203.0.113.7'],
    ['[::ffff:203.0.113.7]:443', '203.0.113.7'],
    ['2001:db8::1', '2001:db8:0:0:0:0:0:1'],
    ['[2001:db8::1]:443', '2001:db8:0:0:0:0:0:1'],
    ['[2001:db8::1]', '2001:db8:0:0:0:0:0:1'],
    ['2001:0DB8:0000:0000:0000:0000:0000:0001', '2001:db8:0:0:0:0:0:1'],
    ['::1', '0:0:0:0:0:0:0:1'],
    ['::', '0:0:0:0:0:0:0:0'],
    ['2001:db8::192.0.2.1', '2001:db8:0:0:0:0:c000:201'],
    ['fe80::1%eth0', 'fe80:0:0:0:0:0:0:1'],
  ])('%j is %j', (raw, text) => {
    expect(parseAddress(raw)?.text).toBe(text)
  })

  test.each(['', 'nope', '1.2.3.4:', '1.2.3.4:99999x', '[1.2.3.4', '1.2.3', '2001:db8::1::2', '12345::1', '[2001:db8::1]:x'])(
    '%j is not an address',
    (raw) => {
      expect(parseAddress(raw)).toBeUndefined()
    },
  )

  test('every spelling of one IPv6 client has one key', () => {
    const keys = ['2001:db8::1', '2001:DB8:0:0::1', '[2001:db8:0:0:0:0:0:1]:80', '2001:db8::2'].map((a) => parseAddress(a)?.key)
    expect(new Set(keys).size).toBe(1)
  })
})
