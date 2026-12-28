import { describe, expect, test } from 'vitest'
import { Hono } from 'hono'
import { clientKey, TrustedProxies, UNKNOWN_PEER, parseTrustedProxies } from './client-address'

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
    const trusted = new TrustedProxies(['10.0.0.0/8'])
    // Client-prepended junk on the left is never reached.
    const headers = { 'x-forwarded-for': '9.9.9.9, 198.51.100.9, 10.1.2.3' }
    expect(await keyFor('10.0.0.2', headers, trusted)).toBe('198.51.100.9')
  })

  test('a trusted proxy peer with no usable header falls back to the peer', async () => {
    const trusted = new TrustedProxies(['10.0.0.2'])
    expect(await keyFor('10.0.0.2', {}, trusted)).toBe('10.0.0.2')
    expect(await keyFor('10.0.0.2', { 'x-forwarded-for': 'not-an-ip' }, trusted)).toBe('10.0.0.2')
  })

  test('a trusted proxy peer: X-Real-IP is used when X-Forwarded-For is absent', async () => {
    const trusted = new TrustedProxies(['10.0.0.2'])
    expect(await keyFor('10.0.0.2', { 'x-real-ip': '198.51.100.9' }, trusted)).toBe('198.51.100.9')
  })

  test('an untrusted peer cannot borrow a trusted proxy’s privilege', async () => {
    const trusted = new TrustedProxies(['10.0.0.2'])
    expect(await keyFor('203.0.113.5', { 'x-forwarded-for': '10.0.0.2' }, trusted)).toBe('203.0.113.5')
  })
})

describe('TrustedProxies', () => {
  test('matches addresses and CIDR ranges, IPv4 and IPv6', () => {
    const t = new TrustedProxies(['192.0.2.1', '10.0.0.0/8', '2001:db8::/32'])
    expect(t.has('192.0.2.1')).toBe(true)
    expect(t.has('10.200.1.1')).toBe(true)
    expect(t.has('2001:db8::1')).toBe(true)
    expect(t.has('192.0.2.2')).toBe(false)
    expect(t.has('not-an-ip')).toBe(false)
  })

  test.each(['nope', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/8/8', '2001:db8::/129', ''])('rejects %j', (entry) => {
    expect(() => new TrustedProxies([entry])).toThrow(/not an IP address or CIDR/)
  })

  test('parseTrustedProxies splits on commas and drops blanks', () => {
    expect(parseTrustedProxies(' 10.0.0.1 , ,10.0.0.0/8,')).toEqual(['10.0.0.1', '10.0.0.0/8'])
    expect(parseTrustedProxies(undefined)).toEqual([])
  })
})
