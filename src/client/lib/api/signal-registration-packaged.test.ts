/**
 * Signal contact registration as a packaged desktop build makes it (#4282).
 *
 * A packaged build reaches exactly one origin, the configured backend: every request goes
 * through `net_fetch`, which refuses any other scheme, host or port. So the notifier has to
 * answer on that origin, and an address the app server hands out is of no use. These run the
 * real client code through the IPC mock, which mirrors the allowlist in apps/desktop/src/net.rs.
 *
 * The same route through the shipped proxy and a running notifier is
 * deploy/docker/tests/notifier-route/.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const BACKEND = 'https://api.hotline.test'
const HASH = 'a'.repeat(64)
const CONTACT = { identifierCiphertext: 'ciphertext', identifierEnvelope: [] }

let sent: string[]

beforeEach(async () => {
  vi.stubEnv('PLAYWRIGHT_TEST', 'true')
  vi.resetModules()
  // The same aliases vite.config.ts applies to a Playwright build.
  vi.doMock('@tauri-apps/api/core', async () => await import('../../../../tests/mocks/tauri-core'))
  vi.doMock('@tauri-apps/plugin-store', async () => await import('../../../../tests/mocks/tauri-store'))
  sent = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    sent.push(`${method} ${url.href}`)
    const json = (body: object) => new Response(JSON.stringify(body), { status: 200 })
    if (url.pathname === '/api/signal-notification/contact/sidecar-token') {
      // What a default Docker Compose deployment answered before #4282.
      return json({ token: 'registration-token', sidecarUrl: 'http://signal-notifier:3100' })
    }
    if (url.pathname === '/notifier/register-client') {
      return json(method === 'GET' ? { service: 'signal-notifier' } : { ok: true, identifierHash: HASH })
    }
    return json({ ok: true })
  }))
  sessionStorage.setItem('llamenos-session-token', 'app-session')
  await import('@tauri-apps/api/core')
})

afterEach(() => {
  vi.doUnmock('@tauri-apps/api/core')
  vi.doUnmock('@tauri-apps/plugin-store')
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  sessionStorage.clear()
  localStorage.clear()
})

describe('registering a Signal contact from a packaged build', () => {
  it('reaches the notifier on the backend origin, which is the only one the build may reach', async () => {
    const { setApiBase } = await import('../api-config')
    const { registerSignalContactEverywhere } = await import('./signal')
    await setApiBase(BACKEND)

    await registerSignalContactEverywhere(CONTACT, 'maria_k.42')

    expect(sent).toEqual([
      `POST ${BACKEND}/api/signal-notification/contact/sidecar-token`,
      `GET ${BACKEND}/notifier/register-client`,
      `POST ${BACKEND}/notifier/register-client`,
      `PUT ${BACKEND}/api/signal-notification/contact`,
    ])
  })
})
