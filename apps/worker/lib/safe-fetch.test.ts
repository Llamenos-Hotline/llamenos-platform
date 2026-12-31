/**
 * safeFetch's SSRF guard (#2155): it resolves the host, connects to the address
 * it checked, and re-judges every redirect hop. `fetch` and getaddrinfo are the
 * two seams; nothing here touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { safeFetch } from './safe-fetch'

const lookup = vi.fn()
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => lookup(...args) }))

const fetchMock = vi.fn()

/** name -> addresses; anything unlisted does not resolve. */
function dns(table: Record<string, string[]>) {
  lookup.mockImplementation(async (name: string) => {
    const addresses = table[name]
    if (!addresses) throw new Error(`ENOTFOUND ${name}`)
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  })
}

const ok = () => new Response('ok', { status: 200 })
const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } })

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  fetchMock.mockReset()
  lookup.mockReset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('safeFetch — a name that resolves into internal space', () => {
  it('refuses a public hostname that resolves to loopback, and never calls fetch', async () => {
    dns({ 'localtest.me': ['127.0.0.1'] })
    await expect(safeFetch('http://localtest.me/admin')).rejects.toThrow(/SSRF.*internal/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses cloud metadata reached by name', async () => {
    dns({ 'metadata.google.internal': ['169.254.169.254'] })
    await expect(safeFetch('http://metadata.google.internal/computeMetadata/v1/')).rejects.toThrow(/SSRF/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a literal internal address and an unresolvable name (fail-closed)', async () => {
    dns({})
    await expect(safeFetch('http://10.0.0.1/')).rejects.toThrow(/SSRF/)
    await expect(safeFetch('http://nxdomain.example/')).rejects.toThrow(/DNS resolution failed/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('with the guard off, it neither resolves nor pins (the stack\'s own services opt out)', async () => {
    fetchMock.mockResolvedValue(ok())
    await safeFetch('http://localtest.me/health', { ssrfGuard: false })
    expect(lookup).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls[0][0]).toBe('http://localtest.me/health')
  })
})

describe('safeFetch — the deploy-declared sidecar allowlist', () => {
  it('allows a sidecar hostname that resolves to a compose-network address', async () => {
    dns({ 'signal-bridge-filter': ['172.18.0.7'] })
    fetchMock.mockResolvedValue(ok())
    const res = await safeFetch('http://signal-bridge-filter:8080/v1/about')
    expect(res.status).toBe(200)
    expect(fetchMock.mock.calls[0][0]).toBe('http://172.18.0.7:8080/v1/about')
  })

  it('refuses a name that is not on the allowlist even when it resolves to the same address', async () => {
    dns({ 'attacker.example': ['172.18.0.7'] })
    await expect(safeFetch('http://attacker.example:8080/')).rejects.toThrow(/internal/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('safeFetch — the connection uses the address that was checked', () => {
  it('connects to the resolved IP, naming the host in Host', async () => {
    dns({ 'api.example.com': ['93.184.216.34'] })
    fetchMock.mockResolvedValue(ok())
    await safeFetch('http://api.example.com:8081/v1/x?q=1', { headers: { 'X-Key': 'k' } })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://93.184.216.34:8081/v1/x?q=1')
    const headers = new Headers(init.headers)
    expect(headers.get('host')).toBe('api.example.com:8081')
    expect(headers.get('x-key')).toBe('k')
    expect(init.tls).toBeUndefined()
  })

  it('verifies an HTTPS certificate against the name, not the IP', async () => {
    dns({ 'api.example.com': ['93.184.216.34'] })
    fetchMock.mockResolvedValue(ok())
    await safeFetch('https://api.example.com/v1')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://93.184.216.34/v1')
    expect(init.tls).toEqual({ serverName: 'api.example.com' })
    expect(new Headers(init.headers).get('host')).toBe('api.example.com')
  })

  it('brackets an IPv6 address', async () => {
    dns({ 'v6.example.com': ['2606:2800:220:1::1'] })
    fetchMock.mockResolvedValue(ok())
    await safeFetch('http://v6.example.com/')
    expect(fetchMock.mock.calls[0][0]).toBe('http://[2606:2800:220:1::1]/')
  })

  it('does not resolve twice: a rebinding answer after the check cannot change where it connects', async () => {
    lookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    fetchMock.mockResolvedValue(ok())
    await safeFetch('http://rebind.example/')
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('http://93.184.216.34/')
  })

  it('leaves a public IP literal alone', async () => {
    fetchMock.mockResolvedValue(ok())
    await safeFetch('https://93.184.216.34/x')
    expect(fetchMock.mock.calls[0][0]).toBe('https://93.184.216.34/x')
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('safeFetch — redirects are re-checked at each hop', () => {
  it('refuses a redirect from a public host to a name that resolves internally', async () => {
    dns({ 'public.example': ['93.184.216.34'], 'localtest.me': ['127.0.0.1'] })
    fetchMock.mockResolvedValueOnce(redirect('http://localtest.me/secret'))
    await expect(safeFetch('http://public.example/start')).rejects.toThrow(/SSRF.*internal/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses a redirect to a literal internal address', async () => {
    dns({ 'public.example': ['93.184.216.34'] })
    fetchMock.mockResolvedValueOnce(redirect('http://169.254.169.254/latest/meta-data/'))
    await expect(safeFetch('http://public.example/start')).rejects.toThrow(/SSRF/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('follows a redirect to another public host, pinning it too', async () => {
    dns({ 'a.example': ['93.184.216.34'], 'b.example': ['198.51.100.9'] })
    fetchMock.mockResolvedValueOnce(redirect('https://b.example/final')).mockResolvedValueOnce(ok())
    const res = await safeFetch('http://a.example/start')
    expect(res.status).toBe(200)
    expect(fetchMock.mock.calls[1][0]).toBe('https://198.51.100.9/final')
    expect(fetchMock.mock.calls[1][1].tls).toEqual({ serverName: 'b.example' })
  })

  it('hands every hop to fetch as manual, so fetch never follows one unseen', async () => {
    dns({ 'a.example': ['93.184.216.34'] })
    fetchMock.mockResolvedValue(ok())
    await safeFetch('http://a.example/', { redirect: 'follow' })
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
  })

  it('stops after five hops', async () => {
    dns({ 'loop.example': ['93.184.216.34'] })
    fetchMock.mockImplementation(async () => redirect('http://loop.example/again'))
    await expect(safeFetch('http://loop.example/')).rejects.toThrow(/redirects/)
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it('drops credentials when the redirect leaves the origin', async () => {
    dns({ 'a.example': ['93.184.216.34'], 'b.example': ['198.51.100.9'] })
    fetchMock.mockResolvedValueOnce(redirect('http://b.example/')).mockResolvedValueOnce(ok())
    await safeFetch('http://a.example/', { headers: { Authorization: 'Bearer secret' } })
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('authorization')).toBe('Bearer secret')
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('authorization')).toBeNull()
  })

  it('carries only payload-describing headers to another origin, whatever the credential header is called', async () => {
    dns({ 'a.example': ['93.184.216.34'], 'b.example': ['198.51.100.9'] })
    fetchMock.mockResolvedValueOnce(redirect('http://b.example/', 307)).mockResolvedValueOnce(ok())
    await safeFetch('http://a.example/', {
      method: 'POST',
      body: '{}',
      headers: { 'X-Api-Key': 'k', apikey: 'k2', Cookie: 'c=1', 'Content-Type': 'application/json', Accept: 'application/json' },
    })
    const carried = new Headers(fetchMock.mock.calls[1][1].headers)
    carried.delete('host') // the pin's own header for the new hop
    expect([...carried.keys()].sort()).toEqual(['accept', 'content-type'])
  })

  it('keeps every header on a same-origin hop', async () => {
    dns({ 'a.example': ['93.184.216.34'] })
    fetchMock.mockResolvedValueOnce(redirect('/next')).mockResolvedValueOnce(ok())
    await safeFetch('http://a.example/', { headers: { 'X-Api-Key': 'k' } })
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('x-api-key')).toBe('k')
  })

  it('turns a POST into a GET on 302 and drops the body', async () => {
    dns({ 'a.example': ['93.184.216.34'] })
    fetchMock.mockResolvedValueOnce(redirect('/next')).mockResolvedValueOnce(ok())
    await safeFetch('http://a.example/', { method: 'POST', body: 'x=1', headers: { 'Content-Type': 'text/plain' } })
    const second = fetchMock.mock.calls[1][1]
    expect(second.method).toBe('GET')
    expect(second.body).toBeUndefined()
    expect(new Headers(second.headers).get('content-type')).toBeNull()
  })

  it('keeps method and body on 307', async () => {
    dns({ 'a.example': ['93.184.216.34'] })
    fetchMock.mockResolvedValueOnce(redirect('/next', 307)).mockResolvedValueOnce(ok())
    await safeFetch('http://a.example/', { method: 'POST', body: 'x=1' })
    expect(fetchMock.mock.calls[1][1].method).toBe('POST')
    expect(fetchMock.mock.calls[1][1].body).toBe('x=1')
  })

  it('returns a redirect untouched when the caller asked for redirect:manual, and refuses on redirect:error', async () => {
    dns({ 'a.example': ['93.184.216.34'] })
    fetchMock.mockResolvedValue(redirect('http://localtest.me/'))
    const res = await safeFetch('http://a.example/', { redirect: 'manual' })
    expect(res.status).toBe(302)
    await expect(safeFetch('http://a.example/', { redirect: 'error' })).rejects.toThrow(/Redirect/)
  })
})
