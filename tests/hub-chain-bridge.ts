/**
 * Node side of the hub-chain bridge (see ./mocks/hub-chain-bridge.ts): carries
 * the Tauri IPC mock's `hub_chain_call` to the dev server's crate route from
 * Node, so taking the page offline cannot fail a call the packaged app makes
 * in-process.
 */
import type { BrowserContext } from '@playwright/test'
import {
  HUB_CHAIN_BRIDGE_BINDING,
  type HubChainBridgeRequest,
  type HubChainBridgeResponse,
} from './mocks/hub-chain-bridge'

/** Only the crate route may be reached through the bridge. */
const CRATE_ROUTE = '/api/test-crypto/hub-chain'

export async function installHubChainBridge(context: BrowserContext): Promise<void> {
  await context.exposeBinding(
    HUB_CHAIN_BRIDGE_BINDING,
    async (_source, request: HubChainBridgeRequest): Promise<HubChainBridgeResponse> => {
      if (new URL(request.url).pathname !== CRATE_ROUTE) {
        throw new Error(`the hub-chain bridge carries ${CRATE_ROUTE} only, not ${request.url}`)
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
