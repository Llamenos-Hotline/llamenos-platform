/**
 * Unit tests for SSRF protection utilities.
 *
 * Covers isInternalAddress and validateExternalUrl.
 */

import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  isInternalAddress,
  resolveExternalTarget,
  sidecarHostAllowlist,
  validateExternalUrl,
  validateExternalUrlWithDns,
} from './ssrf-guard'

// getaddrinfo is the resolver under test; no real network calls. Each test says
// what a name resolves to (or that resolution fails).
const lookup = vi.fn()
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookup(...args) }))

function resolvesTo(...addresses: string[]) {
  lookup.mockResolvedValue(addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })))
}

afterEach(() => {
  lookup.mockReset()
  vi.unstubAllEnvs()
})

// ---------------------------------------------------------------------------
// isInternalAddress
// ---------------------------------------------------------------------------

describe('isInternalAddress', () => {
  // Loopback
  it('blocks 127.0.0.1', () => expect(isInternalAddress('127.0.0.1')).toBe(true))
  it('blocks 127.0.0.0/8 range', () => expect(isInternalAddress('127.255.255.255')).toBe(true))
  it('blocks ::1 (IPv6 loopback)', () => expect(isInternalAddress('::1')).toBe(true))

  // localhost
  it('blocks "localhost"', () => expect(isInternalAddress('localhost')).toBe(true))
  it('blocks "*.localhost"', () => expect(isInternalAddress('test.localhost')).toBe(true))

  // Private ranges
  it('blocks 10.0.0.0/8', () => expect(isInternalAddress('10.0.0.1')).toBe(true))
  it('blocks 10.255.255.255', () => expect(isInternalAddress('10.255.255.255')).toBe(true))
  it('blocks 172.16.0.0/12 lower', () => expect(isInternalAddress('172.16.0.1')).toBe(true))
  it('blocks 172.31.255.255', () => expect(isInternalAddress('172.31.255.255')).toBe(true))
  it('allows 172.15.0.1 (not in range)', () => expect(isInternalAddress('172.15.0.1')).toBe(false))
  it('allows 172.32.0.1 (not in range)', () => expect(isInternalAddress('172.32.0.1')).toBe(false))
  it('blocks 192.168.0.0/16', () => expect(isInternalAddress('192.168.1.100')).toBe(true))

  // Link-local
  it('blocks 169.254.x.x (link-local)', () => expect(isInternalAddress('169.254.0.1')).toBe(true))
  it('blocks fe80:: (IPv6 link-local)', () => expect(isInternalAddress('fe80::1')).toBe(true))

  // CGNAT
  it('blocks 100.64.0.0/10 (CGNAT)', () => expect(isInternalAddress('100.64.0.1')).toBe(true))
  it('blocks 100.127.255.255', () => expect(isInternalAddress('100.127.255.255')).toBe(true))
  it('allows 100.63.255.255 (not in CGNAT range)', () => expect(isInternalAddress('100.63.255.255')).toBe(false))
  it('allows 100.128.0.0 (not in CGNAT range)', () => expect(isInternalAddress('100.128.0.0')).toBe(false))

  // Reserved
  it('blocks 0.0.0.0', () => expect(isInternalAddress('0.0.0.0')).toBe(true))
  it('blocks 240.0.0.1 (reserved/experimental)', () => expect(isInternalAddress('240.0.0.1')).toBe(true))

  // IPv6 unique local
  it('blocks fc00::/7 (fc)', () => expect(isInternalAddress('fc00::1')).toBe(true))
  it('blocks fd00::/7 (fd)', () => expect(isInternalAddress('fd00::dead:beef')).toBe(true))

  // IPv4-mapped IPv6
  it('blocks ::ffff:127.0.0.1 (IPv4-mapped loopback)', () =>
    expect(isInternalAddress('::ffff:127.0.0.1')).toBe(true))
  it('blocks ::ffff:10.0.0.1 (IPv4-mapped private)', () =>
    expect(isInternalAddress('::ffff:10.0.0.1')).toBe(true))

  // Public addresses (should NOT be blocked)
  it('allows 8.8.8.8 (Google DNS)', () => expect(isInternalAddress('8.8.8.8')).toBe(false))
  it('allows 1.1.1.1 (Cloudflare DNS)', () => expect(isInternalAddress('1.1.1.1')).toBe(false))
  it('allows 93.184.216.34 (example.com)', () => expect(isInternalAddress('93.184.216.34')).toBe(false))
  it('allows 2001:db8::1 (documentation prefix, public)', () =>
    expect(isInternalAddress('2001:db8::1')).toBe(false))

  // IPv6 unspecified
  it('blocks :: (unspecified)', () => expect(isInternalAddress('::')).toBe(true))
})

// ---------------------------------------------------------------------------
// validateExternalUrl
// ---------------------------------------------------------------------------

describe('validateExternalUrl', () => {
  it('returns null for valid public HTTPS URLs', () => {
    expect(validateExternalUrl('https://example.com/path')).toBeNull()
    expect(validateExternalUrl('https://api.stripe.com/v1/charges')).toBeNull()
  })

  it('returns null for valid public HTTP URLs', () => {
    expect(validateExternalUrl('http://example.com')).toBeNull()
  })

  it('returns error for internal hostnames', () => {
    expect(validateExternalUrl('https://localhost/api')).not.toBeNull()
    expect(validateExternalUrl('http://192.168.1.1/admin')).not.toBeNull()
    expect(validateExternalUrl('https://10.0.0.1/secret')).not.toBeNull()
  })

  it('returns error for non-HTTP(S) protocols', () => {
    expect(validateExternalUrl('ftp://example.com')).not.toBeNull()
    expect(validateExternalUrl('file:///etc/passwd')).not.toBeNull()
    expect(validateExternalUrl('javascript:alert(1)')).not.toBeNull()
  })

  it('returns error for malformed URL', () => {
    expect(validateExternalUrl('not-a-url')).not.toBeNull()
    expect(validateExternalUrl('')).not.toBeNull()
  })

  it('error message includes label', () => {
    const result = validateExternalUrl('not-valid', 'webhook URL')
    expect(result).toContain('webhook URL')
  })

  it('uses "URL" as default label', () => {
    const result = validateExternalUrl('not-valid')
    expect(result).toContain('URL')
  })

  it('blocks localhost SSRF via HTTPS', () => {
    expect(validateExternalUrl('https://localhost:8080/api')).not.toBeNull()
  })

  it('blocks 127.0.0.1', () => {
    expect(validateExternalUrl('http://127.0.0.1:9200/')).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// isInternalAddress — IPv6 forms the URL parser and getaddrinfo produce
// ---------------------------------------------------------------------------

describe('isInternalAddress — IPv6 forms', () => {
  it('blocks the hex form of an IPv4-mapped loopback (what new URL() normalises ::ffff:127.0.0.1 to)', () => {
    expect(new URL('http://[::ffff:127.0.0.1]/').hostname).toBe('[::ffff:7f00:1]')
    expect(isInternalAddress('[::ffff:7f00:1]')).toBe(true)
    expect(isInternalAddress('::ffff:a9fe:a9fe')).toBe(true) // 169.254.169.254
  })

  it('judges a mapped public address by the IPv4 inside', () => {
    expect(isInternalAddress('::ffff:808:808')).toBe(false) // 8.8.8.8
  })

  it('blocks the whole fe80::/10 link-local range and fec0::/10', () => {
    expect(isInternalAddress('fe90::1')).toBe(true)
    expect(isInternalAddress('febf::1')).toBe(true)
    expect(isInternalAddress('fec0::1')).toBe(true)
  })

  it('blocks fully expanded loopback and NAT64 of a private address', () => {
    expect(isInternalAddress('0:0:0:0:0:0:0:1')).toBe(true)
    expect(isInternalAddress('64:ff9b::7f00:1')).toBe(true)
    expect(isInternalAddress('64:ff9b::808:808')).toBe(false)
  })

  it('judges fc00::/7 by its bits, not by the letters fc/fd', () => {
    expect(isInternalAddress('fcff:1::1')).toBe(true) // fc00::/7 covers fc00-fdff
    expect(isInternalAddress('2a00:fc00::1')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// sidecarHostAllowlist — declared by the deploy, never by an admin
// ---------------------------------------------------------------------------

describe('sidecarHostAllowlist', () => {
  it('defaults to the compose service names of the stack\'s own sidecars', () => {
    const hosts = sidecarHostAllowlist({})
    expect([...hosts].sort()).toEqual(['asterisk', 'signal-bridge-filter', 'signal-notifier', 'sip-bridge'])
  })

  it('adds the hosts of the sidecar URLs the deploy already hands the app', () => {
    const hosts = sidecarHostAllowlist({
      SIGNAL_NOTIFIER_URL: 'http://notifier.internal.example:3100',
      SIP_BRIDGE_URL: 'http://Bridge.Local:3000',
    })
    expect(hosts.has('notifier.internal.example')).toBe(true)
    expect(hosts.has('bridge.local')).toBe(true)
  })

  it('SSRF_SIDECAR_HOSTS replaces the defaults wholesale', () => {
    const hosts = sidecarHostAllowlist({ SSRF_SIDECAR_HOSTS: ' Ari.Edge , signal.edge ' })
    expect([...hosts].sort()).toEqual(['ari.edge', 'signal.edge'])
  })

  it('never lets an IP literal or localhost onto the list', () => {
    const hosts = sidecarHostAllowlist({ SSRF_SIDECAR_HOSTS: '127.0.0.1,localhost,::1,asterisk' })
    expect([...hosts]).toEqual(['asterisk'])
  })

  it('ignores a malformed sidecar URL', () => {
    expect(() => sidecarHostAllowlist({ SIP_BRIDGE_URL: 'not a url' })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// validateExternalUrlWithDns / resolveExternalTarget
// ---------------------------------------------------------------------------

describe('validateExternalUrlWithDns — DNS failure behavior (H07)', () => {
  it('blocks request when the lookup fails (fail-closed)', async () => {
    lookup.mockRejectedValue(new Error('ENOTFOUND test.invalid'))
    const result = await validateExternalUrlWithDns('https://nonexistent.example.invalid/path')
    expect(result).not.toBeNull()
    expect(result).toContain('DNS')
  })

  it('blocks a name that resolves to nothing (fail-closed)', async () => {
    resolvesTo()
    expect(await validateExternalUrlWithDns('https://empty.example/')).toContain('DNS')
  })
})

describe('validateExternalUrlWithDns — a name that resolves into internal space (#2155)', () => {
  it('refuses a public-looking hostname that resolves to loopback', async () => {
    resolvesTo('127.0.0.1')
    expect(validateExternalUrl('http://localtest.me/')).toBeNull() // the lexical check cannot see it
    expect(await validateExternalUrlWithDns('http://localtest.me/')).toContain('resolves to internal address')
  })

  it('refuses cloud metadata reached by name', async () => {
    resolvesTo('169.254.169.254')
    expect(await validateExternalUrlWithDns('http://metadata.google.internal/')).toContain('internal')
  })

  it('refuses a name when ANY of its addresses is internal', async () => {
    resolvesTo('93.184.216.34', '10.0.0.5')
    expect(await validateExternalUrlWithDns('https://mixed.example/')).toContain('internal')
  })

  it('refuses a name that resolves to an IPv6 loopback or mapped address', async () => {
    resolvesTo('::1')
    expect(await validateExternalUrlWithDns('https://v6.example/')).toContain('internal')
    resolvesTo('::ffff:127.0.0.1')
    expect(await validateExternalUrlWithDns('https://mapped.example/')).toContain('internal')
  })

  it('allows a name whose every address is public', async () => {
    resolvesTo('93.184.216.34', '2606:2800:220:1::1')
    expect(await validateExternalUrlWithDns('https://example.com/')).toBeNull()
  })

  it('still refuses a literal internal address without resolving', async () => {
    expect(await validateExternalUrlWithDns('http://169.254.169.254/')).toContain('internal')
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('validateExternalUrlWithDns — the deploy-declared sidecar allowlist', () => {
  it('allows a sidecar hostname that resolves to a compose-network address', async () => {
    resolvesTo('172.18.0.7')
    expect(await validateExternalUrlWithDns('http://signal-bridge-filter:8080/')).toBeNull()
    expect(await validateExternalUrlWithDns('http://asterisk:8088/')).toBeNull()
  })

  it('does not extend to a look-alike or a sub/parent domain of a sidecar name', async () => {
    resolvesTo('172.18.0.7')
    expect(await validateExternalUrlWithDns('http://signal-bridge-filter.evil.example/')).toContain('internal')
    expect(await validateExternalUrlWithDns('http://evil-asterisk/')).toContain('internal')
  })

  it('does not let a literal address stand in for a sidecar name', async () => {
    expect(await validateExternalUrlWithDns('http://172.18.0.7:8080/')).toContain('internal')
  })

  it('an allowlisted name is still refused when it does not resolve (fail-closed)', async () => {
    lookup.mockRejectedValue(new Error('ENOTFOUND'))
    expect(await validateExternalUrlWithDns('http://signal-bridge-filter:8080/')).toContain('DNS')
  })

  it('SSRF_SIDECAR_HOSTS retires a default name', async () => {
    vi.stubEnv('SSRF_SIDECAR_HOSTS', 'ari.edge')
    resolvesTo('172.18.0.7')
    expect(await validateExternalUrlWithDns('http://signal-bridge-filter:8080/')).toContain('internal')
    expect(await validateExternalUrlWithDns('http://ari.edge:8088/')).toBeNull()
  })
})

describe('resolveExternalTarget', () => {
  it('returns the address that was checked, for the caller to connect to', async () => {
    resolvesTo('93.184.216.34', '2606:2800:220:1::1')
    const { target } = await resolveExternalTarget('https://Example.COM/x')
    expect(target).toEqual({ hostname: 'example.com', address: '93.184.216.34', literal: false, sidecar: false })
  })

  it('marks a public IP literal as a literal (nothing to pin)', async () => {
    const { target } = await resolveExternalTarget('http://[2606:2800:220:1::1]/')
    expect(target?.literal).toBe(true)
    expect(target?.address).toBe('2606:2800:220:1::1')
  })

  it('refuses a non-HTTP(S) scheme and an unparseable URL', async () => {
    expect((await resolveExternalTarget('ftp://example.com')).error).toContain('HTTP')
    expect((await resolveExternalTarget('nope', 'Bridge URL')).error).toBe('Invalid Bridge URL')
  })
})
