/**
 * Test double for "a request that came through the operator's reverse proxy".
 *
 * `getClientIp` believes `X-Forwarded-For` only when proxy trust is on AND the TCP
 * peer is in `TRUSTED_PROXY_ADDRESSES` (lib/client-ip.ts, #4148). A test that
 * sends a forwarded-for header therefore has to say which peer the request came
 * from: `trustTestProxy()` turns trust on for that peer, and `fromProxy()`
 * records the peer on a Request the way the server's fetch does.
 */
import { bindSocketAddress } from '@worker/lib/client-ip'

export const TEST_PROXY_PEER = '10.0.0.5'

/** Record `peer` as the TCP peer of `req`, as `bindSocketAddress` does in the server's fetch. */
export function fromProxy(req: Request, peer: string = TEST_PROXY_PEER): Request {
  bindSocketAddress(req, { requestIP: () => ({ address: peer }) })
  return req
}

/** Turn proxy trust on for `TEST_PROXY_PEER` (or `peer`). Returns the function that restores the environment. */
export function trustTestProxy(peer: string = TEST_PROXY_PEER): () => void {
  const previous = {
    TRUST_PROXY_HEADERS: process.env.TRUST_PROXY_HEADERS,
    TRUSTED_PROXY_ADDRESSES: process.env.TRUSTED_PROXY_ADDRESSES,
  }
  process.env.TRUST_PROXY_HEADERS = 'true'
  process.env.TRUSTED_PROXY_ADDRESSES = peer
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
