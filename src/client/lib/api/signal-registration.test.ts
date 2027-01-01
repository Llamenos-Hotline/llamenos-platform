/**
 * Signal contact registration — the zero-knowledge boundary and its atomicity.
 *
 * Commit 4b099de2e removed the app-server route that accepted a plaintext Signal
 * identifier, so that the app server could never read one. Nothing guarded that
 * property on the client: the old client still tried to send plaintext there, and
 * only the missing route stopped it. These tests record every request the client
 * makes and assert, over the whole flow:
 *
 *  1. the plaintext identifier never appears in anything sent to the app server;
 *  2. it goes to the sidecar, with the sidecar token and without the app's
 *     session credentials;
 *  3. the app server is given the hash the sidecar issued, and nothing at all when
 *     the sidecar issued none.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NotifierUnavailableError, registerSignalContactEverywhere } from './signal'
import { ApiError } from './client'

const PLAINTEXT = 'maria_k.42'
const APP_ORIGIN = ''

const ISSUED_HASH = 'a'.repeat(64)

const CONTACT = {
  identifierCiphertext: 'ciphertext-not-the-plaintext',
  identifierEnvelope: [{ recipientPubkey: 'b'.repeat(64), encryptedKey: 'wrapped-key' }],
}

interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

let sent: Recorded[]
let sidecarStatus: number

const NOTIFIER_PATH = '/notifier/register-client'

/** The proxy in front sends this one path to the sidecar, and everything else to the app server. */
function isSidecarUrl(url: string): boolean {
  return new URL(url, 'http://app.invalid').pathname === NOTIFIER_PATH
}

function appRequests(): Recorded[] {
  return sent.filter((r) => !isSidecarUrl(r.url))
}

function sidecarRequests(): Recorded[] {
  return sent.filter((r) => isSidecarUrl(r.url))
}

beforeEach(() => {
  sent = []
  sidecarStatus = 200
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = String(input)
      sent.push({
        url,
        method: (init.method ?? 'GET').toUpperCase(),
        headers: Object.fromEntries(
          Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
        ),
        body: typeof init.body === 'string' ? init.body : '',
      })
      if (isSidecarUrl(url)) {
        if (sidecarStatus === 200 && init.method !== 'POST') return new Response('{"service":"signal-notifier"}')
        return new Response(sidecarStatus === 200 ? JSON.stringify({ ok: true, identifierHash: ISSUED_HASH }) : '{"error":"nope"}', { status: sidecarStatus })
      }
      if (url.endsWith('/signal-notification/contact/sidecar-token')) {
        return new Response(JSON.stringify({ token: 'sidecar-token', sidecarUrl: 'https://elsewhere.example.test' }), { status: 200 })
      }
      return new Response('{"ok":true}', { status: 200 })
    }),
  )
  // Give request() a session credential so a leak onto the sidecar would be visible.
  sessionStorage.setItem('llamenos-session-token', 'app-session-secret')
})

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

describe('registerSignalContactEverywhere', () => {
  it('never sends the plaintext identifier to the app server', async () => {
    await registerSignalContactEverywhere(CONTACT, PLAINTEXT)

    const toApp = appRequests()
    expect(toApp.length).toBeGreaterThan(0)
    for (const r of toApp) {
      expect(r.url).not.toContain(PLAINTEXT)
      expect(r.url).not.toContain(encodeURIComponent(PLAINTEXT))
      expect(r.body).not.toContain(PLAINTEXT)
      expect(r.body).not.toContain('plaintextIdentifier')
    }
  })

  it('registers with the sidecar first, then stores the hash it issued', async () => {
    await registerSignalContactEverywhere(CONTACT, PLAINTEXT)

    expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual([
      `POST ${APP_ORIGIN}/api/signal-notification/contact/sidecar-token`,
      `GET ${APP_ORIGIN}${NOTIFIER_PATH}`,
      `POST ${APP_ORIGIN}${NOTIFIER_PATH}`,
      `PUT ${APP_ORIGIN}/api/signal-notification/contact`,
    ])
    expect(JSON.parse(sidecarRequests()[1].body)).toEqual({
      token: 'sidecar-token',
      plaintextIdentifier: PLAINTEXT,
    })
    expect(JSON.parse(sent[3].body)).toEqual({ ...CONTACT, identifierHash: ISSUED_HASH })
  })

  it('goes nowhere the app server says: an address in its answer is ignored', async () => {
    await registerSignalContactEverywhere(CONTACT, PLAINTEXT)

    expect(sent.map((r) => r.url).filter((url) => url.includes('elsewhere.example.test'))).toEqual([])
  })

  // A proxy with no route to the sidecar passes its path to the app server, or answers itself.
  it.each([
    ['the app server, refusing the path', () => new Response('{"error":"Not Found"}', { status: 404 })],
    ['the app server, with its download page', () => new Response('<!doctype html>', { status: 200 })],
    ['the app server, with some JSON', () => new Response('{"ok":true}', { status: 200 })],
    ['a proxy whose sidecar is not running', () => new Response('', { status: 502 })],
  ])('sends no username when what answers is %s', async (_who, answer) => {
    const fetchMock = vi.mocked(fetch)
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => {
      const res = await base(input, init)
      return isSidecarUrl(String(input)) ? answer() : res
    })

    await expect(registerSignalContactEverywhere(CONTACT, PLAINTEXT)).rejects.toBeInstanceOf(NotifierUnavailableError)

    expect(JSON.stringify(sent)).not.toContain(PLAINTEXT)
    expect(stored()).toHaveLength(0)
  })

  it('does not forward the app session credentials to the sidecar', async () => {
    await registerSignalContactEverywhere(CONTACT, PLAINTEXT)

    expect(appRequests()[0].headers.authorization).toBe('Session app-session-secret')
    expect(sidecarRequests().map((r) => r.headers.authorization)).toEqual(['Bearer sidecar-token', undefined])
    for (const r of sidecarRequests()) {
      expect(JSON.stringify(r)).not.toContain('app-session-secret')
      expect(r.headers).not.toHaveProperty('x-api-version')
    }
  })

  const stored = () => sent.filter((r) => r.method === 'PUT')

  it('stores nothing when the sidecar refuses the registration', async () => {
    sidecarStatus = 401

    await expect(registerSignalContactEverywhere(CONTACT, PLAINTEXT)).rejects.toBeInstanceOf(ApiError)

    expect(JSON.stringify(sent)).not.toContain(PLAINTEXT)
    expect(stored()).toHaveLength(0)
  })

  it('stores nothing when the sidecar cannot be reached at all', async () => {
    const fetchMock = vi.mocked(fetch)
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => {
      if (isSidecarUrl(String(input))) throw new TypeError('refused: not the configured origin')
      return base(input, init)
    })

    await expect(registerSignalContactEverywhere(CONTACT, PLAINTEXT)).rejects.toBeInstanceOf(TypeError)

    expect(stored()).toHaveLength(0)
  })

  it('stores nothing when the sidecar answers without a hash', async () => {
    const fetchMock = vi.mocked(fetch)
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) =>
      isSidecarUrl(String(input)) && init?.method === 'POST' ? new Response('{"ok":true}', { status: 200 }) : base(input, init))

    await expect(registerSignalContactEverywhere(CONTACT, PLAINTEXT)).rejects.toThrow()

    expect(stored()).toHaveLength(0)
  })
})
