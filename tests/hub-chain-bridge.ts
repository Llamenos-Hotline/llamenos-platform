/**
 * Node side of the hub-chain bridge (see ./mocks/hub-chain-bridge.ts): carries
 * the Tauri IPC mock's in-process crate calls — `hub_chain_call` and the
 * format-2 keyring's `v2_call` (#2961) — to the dev server's crate routes from
 * Node, so taking the page offline cannot fail a call the packaged app makes
 * in-process.
 */
import type { BrowserContext } from '@playwright/test'
import {
  HUB_CHAIN_BRIDGE_BINDING,
  type HubChainBridgeRequest,
  type HubChainBridgeResponse,
} from './mocks/hub-chain-bridge'

/** Only the crate routes may be reached through the bridge: one per in-process crate call. */
const CRATE_ROUTES: ReadonlySet<string> = new Set(['/api/test-crypto/hub-chain', '/api/test-crypto/v2'])

export async function installHubChainBridge(context: BrowserContext): Promise<void> {
  await context.exposeBinding(
    HUB_CHAIN_BRIDGE_BINDING,
    async (_source, request: HubChainBridgeRequest): Promise<HubChainBridgeResponse> => {
      if (!CRATE_ROUTES.has(new URL(request.url).pathname)) {
        throw new Error(`the hub-chain bridge carries ${[...CRATE_ROUTES].join(' and ')} only, not ${request.url}`)
      }
      const res = await fetch(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
      })
      return { status: res.status, body: await res.text() }
    },
  )
}
