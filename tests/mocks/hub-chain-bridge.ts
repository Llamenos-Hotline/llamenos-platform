/**
 * The contract between the Playwright Tauri IPC mock's crate calls —
 * `hub_chain_call` (#3133) and the format-2 keyring's `v2_call` (#2961) — and
 * the Node-side bridge that carries them to the crate.
 *
 * The packaged app runs both in-process: it has no network to lose. The test
 * build has no crate in the page, so the mock forwards each call to the dev
 * server's `/api/test-crypto/hub-chain` or `/api/test-crypto/v2`. Sent from the page,
 * that request shares the page's network, and a test that takes the browser
 * offline (`context.setOffline(true)`) cut the stand-in off — producing an IPC
 * failure the packaged app can never have, which the app then (correctly)
 * logged as an error. The bridge sends it from Node instead, where the page's
 * network emulation does not reach, so the stand-in is as network-independent
 * as the call it stands in for.
 *
 * Pure module: no `window`, no Node imports — loaded by both sides.
 */

/** The binding `installHubChainBridge` exposes on `window`. */
export const HUB_CHAIN_BRIDGE_BINDING = '__llamenosHubChainCall'

export interface HubChainBridgeRequest {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: string
}

export interface HubChainBridgeResponse {
  readonly status: number
  readonly body: string
}

export type HubChainBridge = (request: HubChainBridgeRequest) => Promise<HubChainBridgeResponse>
