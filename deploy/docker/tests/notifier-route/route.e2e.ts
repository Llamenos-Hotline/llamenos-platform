/**
 * Registering a Signal contact from a packaged desktop build, end to end (#4282).
 *
 * The client's own code, through the IPC mock that mirrors the egress allowlist in
 * apps/desktop/src/net.rs, over TLS, to a running default Docker Compose deployment: the
 * shipped Caddyfile, the production app image and the notifier. Only the Rust process is
 * stood in for; its allowlist has its own tests in net.rs. run.sh points this at the stack.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request } from 'node:https'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ADMIN_SIGNING_SEED } from '../../../../tests/crypto-helpers'

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set: run deploy/docker/tests/notifier-route/run.sh`)
  return value
}
const ORIGIN = required('NOTIFIER_ROUTE_ORIGIN')
const CA = readFileSync(required('NOTIFIER_ROUTE_CA'))
const APP = required('NOTIFIER_ROUTE_APP_CONTAINER')
const NOTIFIER = required('NOTIFIER_ROUTE_NOTIFIER_CONTAINER')
const ROUTE = '/notifier/register-client'
const USERNAME = `route_test_${Date.now() % 1_000_000}.42`

interface Sent { method: string; url: string; body: string }
const sent: Sent[] = []

/** What reqwest does for the packaged build: one request, no redirect, no CORS, this CA. `path` is sent as it is. */
function send(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { hostname, port } = new URL(ORIGIN)
  return new Promise<{ status: number; body: string; headers: Record<string, string> }>((done, fail) => {
    const req = request({ hostname, port, path, method: init.method ?? 'GET', headers: init.headers, ca: CA }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => done({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString(),
        headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])),
      }))
    })
    req.on('error', fail)
    req.end(init.body)
  })
}

const client = async () => ({
  ...(await import('@/lib/api/signal')),
  ...(await import('@/lib/api-config')),
  ...(await import('@/lib/key-manager')),
})

beforeAll(async () => {
  vi.stubEnv('PLAYWRIGHT_TEST', 'true')
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    if (url.origin !== ORIGIN) throw new TypeError(`refused: ${url.origin}`)
    const body = init.body ? new TextDecoder().decode(init.body as Uint8Array) : ''
    const method = init.method ?? 'GET'
    sent.push({ method, url: url.pathname, body })
    const res = await send(url.pathname, {
      method,
      headers: { ...(init.headers as Record<string, string>), 'content-length': String(Buffer.byteLength(body)) },
      body,
    })
    return new Response([204, 304].includes(res.status) ? null : res.body, { status: res.status, headers: res.headers })
  })
  const { setApiBase, importKey } = await client()
  await setApiBase(ORIGIN)
  await importKey(ADMIN_SIGNING_SEED, '12345678')
})

afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const CONTACT = { identifierCiphertext: 'sealed-elsewhere', identifierEnvelope: [] }

describe('a packaged build against a default deployment', () => {
  it('registers a contact, which the app server stores without being sent the username', async () => {
    const { registerSignalContactEverywhere, getSignalContact } = await client()
    const before = (await getSignalContact())?.identifierHash
    sent.length = 0

    await registerSignalContactEverywhere(CONTACT, USERNAME)

    expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /api/signal-notification/contact/sidecar-token',
      `GET ${ROUTE}`,
      `POST ${ROUTE}`,
      'PUT /api/signal-notification/contact',
    ])
    expect(sent.filter((r) => r.body.includes(USERNAME)).map((r) => r.url)).toEqual([ROUTE])
    // The app server confirmed the hash with the notifier, so the notifier holds this contact.
    const after = (await getSignalContact())?.identifierHash
    expect(after).toMatch(/^[0-9a-f]{64}$/)
    expect(after).not.toBe(before)
  })
})

describe('what the proxy exposes of the notifier', () => {
  it('nothing without a registration token', async () => {
    expect(await send(ROUTE)).toMatchObject({ status: 401, body: '{"error":"Invalid or expired registration token"}' })
    const body = JSON.stringify({ token: 'e30.00', plaintextIdentifier: USERNAME })
    expect((await send(ROUTE, { method: 'POST', body, headers: { 'content-type': 'application/json' } })).status).toBe(401)
  })

  // The notifier answers any other method with its app-server credential check, which is not
  // rate limited. HEAD is a GET to it.
  it.each(['HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('no %s of the one path', async (method) => {
    expect(await send(ROUTE, { method })).toMatchObject({ status: 404, body: '' })
  })

  it.each([
    '/notifier', '/notifier/', '/notifier/health', '/notifier/match', '/notifier/api/match', '/notifier/notify',
    `${ROUTE}/`, `${ROUTE}/../match`, '/Notifier/match', '//notifier/match', '/%6eotifier/match',
  ])('not %s, which the app server does not get either', async (path) => {
    const res = await send(path, { method: 'POST', body: '{}' })
    expect(res).toMatchObject({ status: 404, body: '' })
  })

  it('not by climbing out of the route: that is the app server, as if asked for the path directly', async () => {
    const direct = await send('/api/match', { method: 'POST', body: '{}' })
    const climbed = await send('/notifier/%2e%2e/api/match', { method: 'POST', body: '{}' })
    // The app's own refusal. The notifier's is {"error":"Unauthorized"}.
    expect(direct).toMatchObject({ status: 401, body: '{"error":"Authentication failed"}' })
    expect(climbed).toMatchObject({ status: direct.status, body: direct.body })
  })
})

describe('the allowance at the notifier', () => {
  /** Asks from inside the app container, so from another address than this process. */
  const fromElsewhere = () => execFileSync('docker', ['exec', APP, 'bun', '-e', `
    const r = await fetch('https://caddy${ROUTE}', { headers: { host: 'localhost' }, tls: { rejectUnauthorized: false, serverName: 'localhost' } })
    console.log(r.status)`], { encoding: 'utf8' }).trim()

  it('is one per client, which a forged forwarded address does not renew and another client does not share', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 25; i++) {
      statuses.push((await send(ROUTE, { headers: { 'x-forwarded-for': `203.0.113.${i}`, 'x-real-ip': `203.0.113.${i}` } })).status)
    }
    expect(statuses.at(-1)).toBe(429)
    expect(fromElsewhere()).toBe('401')
  })
})

describe('with the notifier down', () => {
  beforeAll(() => { execFileSync('docker', ['stop', '-t', '2', NOTIFIER], { stdio: 'ignore' }) })
  afterAll(() => { execFileSync('docker', ['start', NOTIFIER], { stdio: 'ignore' }) })

  it('the client sends no username, and the proxy does not fall back to the app server', async () => {
    const { registerSignalContactEverywhere, NotifierUnavailableError } = await client()
    sent.length = 0

    await expect(registerSignalContactEverywhere(CONTACT, USERNAME)).rejects.toBeInstanceOf(NotifierUnavailableError)

    expect(JSON.stringify(sent)).not.toContain(USERNAME)
    expect((await send(ROUTE)).status).toBe(502)
  })
})
