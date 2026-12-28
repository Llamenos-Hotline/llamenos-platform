import type { RelayKindGroup } from '../routes/metrics'

/**
 * The rate-limited kind group of a relay event kind, or null for an ephemeral kind
 * that is not rate limited. The same closed set labels `llamenos_relay_events_dropped_total`.
 */
export function kindGroup(kind: number): Exclude<RelayKindGroup, 'unknown'> | null {
  if (kind >= 1000 && kind <= 1002) return 'calls'
  if (kind >= 1010 && kind <= 1012) return 'messages'
  if (kind >= 1020 && kind <= 1023) return 'records'
  if (kind >= 1030 && kind <= 1032) return 'blast'
  return null // ephemeral events — no rate limit
}
