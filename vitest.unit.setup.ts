/**
 * Vitest unit test setup — polyfills for the Node/Bun test environment.
 *
 * WebSocket: The global WebSocket API was not consistently available in Bun
 * before 1.3.7. We polyfill it from the `ws` npm package so that
 * WebSocket publisher and RelayManager tests work in all CI environments.
 */

import { vi } from 'vitest'
import { WebSocket } from 'ws'

if (typeof globalThis.WebSocket === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket
}

/**
 * DNS: unit tests never touch the network. `safeFetch`'s guard resolves every
 * host it connects to (#2155), so the default resolver answers each name with
 * itself — a public, non-internal "address" whose pin is the URL the test wrote,
 * which keeps every `fetch` URL assertion meaningful. A test that is about the
 * resolver (lib/ssrf-guard.test.ts, lib/safe-fetch.test.ts) mocks
 * `node:dns/promises` itself and sees real addresses.
 */
vi.mock('node:dns/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:dns/promises')>()
  return {
    ...original,
    default: original,
    lookup: async (hostname: string) => [{ address: hostname, family: 4 }],
  }
})
