/**
 * The carrier allowlist as the SIP edge consumes it (#3240).
 *
 * The app stores what the operator wrote with the trunk: addresses, CIDRs and
 * hostnames. The edge matches CIDRs, so names are resolved here, on each pull.
 */
import { lookup } from 'node:dns/promises'
import { isIPv4 } from 'node:net'
import { sipEdgeToken, requireDeploymentSipEdge } from './deployment-sip-edge'
import { createLogger } from './logger'
import { safeFetch } from './safe-fetch'

const logger = createLogger('lib.sip-edge')

/** A hostname's IPv4 addresses */
type Lookup4 = (host: string) => Promise<string[]>

const systemLookup: Lookup4 = async (host) =>
  (await lookup(host, { all: true, family: 4 })).map((found) => found.address)

/** Loopback and "this network": never a carrier, whatever a name answers with */
const NEVER_A_CARRIER = /^(0|127)\./

/**
 * A resolver that remembers each hostname's last answer: a DNS failure must not
 * take a working carrier off the edge. A name that never resolved is left out —
 * the edge admits fewer sources, never more.
 */
export function createCarrierResolver(resolve: Lookup4 = systemLookup) {
  const lastKnown = new Map<string, string[]>()

  async function addresses(host: string): Promise<string[]> {
    try {
      const found = (await resolve(host)).filter((address) => !NEVER_A_CARRIER.test(address))
      lastKnown.set(host, found)
      return found
    } catch (err) {
      const kept = lastKnown.get(host) ?? []
      logger.warn('Carrier hostname did not resolve', {
        host,
        keptAddresses: kept.length,
        error: err instanceof Error ? err.message : String(err),
      })
      return kept
    }
  }

  return async function cidrs(entries: readonly string[]): Promise<string[]> {
    const resolved = await Promise.all(
      entries.map(async (entry) => {
        if (entry.includes('/')) return [entry]
        const hosts = isIPv4(entry) ? [entry] : await addresses(entry)
        return hosts.map((address) => `${address}/32`)
      }),
    )
    return [...new Set(resolved.flat())]
  }
}

/** The edge's reload endpoint, on its internal control listener (kamailio.cfg) */
const RELOAD_PATH = '/carriers/reload'

/**
 * Ask the edge to pull the allowlist now. Best-effort: the edge pulls on its own
 * timer as well, so a failure here delays a change and does not lose it.
 */
export async function reloadSipEdge(): Promise<void> {
  if (!sipEdgeToken()) return
  const edge = requireDeploymentSipEdge()
  if (!edge.controlUrl) return
  try {
    const res = await safeFetch(`${edge.controlUrl}${RELOAD_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${edge.token}`, 'Content-Type': 'application/json' },
      // Kamailio finds the end of an HTTP request from its Content-Length.
      body: '{}',
      timeoutMs: 5000,
      ssrfGuard: false,
    })
    await res.body?.cancel()
    if (!res.ok) logger.warn('The SIP edge refused to reload its carrier list', { status: res.status })
  } catch (err) {
    logger.warn('The SIP edge could not be asked to reload its carrier list', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
