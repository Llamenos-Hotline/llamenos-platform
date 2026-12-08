/**
 * When the SIP edge last pulled the carrier allowlist (#3240), for an
 * out-of-process observer. An edge that cannot pull keeps its last good list and
 * a new one admits no carrier, so the symptom is silent from inside the app; the
 * `SipEdgeNotPullingCarriers` alert rule decides from this gauge.
 *
 * It starts at process start, so an edge that has never pulled ages into the
 * alert instead of being a series that does not exist. Published only on a
 * deployment that declares an edge.
 */
import { sipEdgeToken } from '../lib/deployment-sip-edge'

let lastPullSeconds = Math.floor(Date.now() / 1000)

export function recordSipEdgePull(): void {
  lastPullSeconds = Math.floor(Date.now() / 1000)
}

export function renderSipEdgeMetrics(): string[] {
  if (!sipEdgeToken()) return []
  return [
    '# HELP llamenos_sip_edge_last_pull_timestamp_seconds When the SIP edge last pulled the carrier allowlist (process start until then)',
    '# TYPE llamenos_sip_edge_last_pull_timestamp_seconds gauge',
    `llamenos_sip_edge_last_pull_timestamp_seconds ${lastPullSeconds}`,
  ]
}
