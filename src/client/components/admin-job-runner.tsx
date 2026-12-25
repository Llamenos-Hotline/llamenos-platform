import { useEffect, useMemo, useRef } from 'react'
import { KIND_HUB_KEYS } from '@shared/event-kinds'
import { useAuth } from '@/lib/auth'
import { useConfig } from '@/lib/config'
import { startAdminJobScheduler, type AdminJobScheduler } from '@/lib/admin-jobs'
import { useMemberHubIds } from '@/lib/member-hubs'
import { useRelaySubscriptions } from '@/lib/relay/hooks'
import type { HubKeysChangedEvent } from '@/lib/relay/types'

/** How often the runner looks again for work it was not told about. */
const RUN_INTERVAL_MS = 60_000

const HUB_KEYS_KINDS = [KIND_HUB_KEYS]

/**
 * Runs the admin-client jobs (lib/admin-jobs.ts) for every hub this device's
 * user belongs to: all of them on unlock and every minute, a hub the user
 * joins as it appears, and the grant job for a hub whose chain gained a link
 * (the `KIND_HUB_KEYS` doorbell). The scheduler runs one hub and one step at a
 * time and lets the user's own chain work go first (#4069). Renders nothing.
 */
export function AdminJobRunner() {
  const { isKeyUnlocked, publicKey } = useAuth()
  const { hubs } = useConfig()
  const hubKey = hubs.map(h => h.id).sort().join(',')
  // The unlocked session's scheduler; null while locked.
  const scheduler = useRef<AdminJobScheduler | null>(null)
  // The member hubs as of the last request, so a joined hub runs as it
  // appears without re-queueing every hub the run already covers.
  const known = useRef<ReadonlySet<string>>(new Set())
  const ids = useMemo(() => (hubKey === '' ? [] : hubKey.split(',')), [hubKey])
  const hubIds = useRef<readonly string[]>(ids)
  // First, so the effects below read this render's hubs.
  useEffect(() => { hubIds.current = ids }, [ids])

  useEffect(() => {
    if (!isKeyUnlocked || !publicKey) return
    const s = startAdminJobScheduler(publicKey)
    scheduler.current = s
    known.current = new Set(hubIds.current)
    s.request(hubIds.current, 'all')
    const timer = setInterval(() => s.request(hubIds.current, 'all'), RUN_INTERVAL_MS)
    return () => {
      clearInterval(timer)
      s.stop()
      scheduler.current = null
      known.current = new Set()
    }
  }, [isKeyUnlocked, publicKey])

  useEffect(() => {
    const s = scheduler.current
    if (!s) return
    const joined = hubIds.current.filter(h => !known.current.has(h))
    known.current = new Set(hubIds.current)
    if (joined.length > 0) s.request(joined, 'all')
  }, [hubKey])

  // Multi-hub axiom: every member hub's doorbell, whichever hub is on screen.
  // Only a chain change can bring a device that lacks a grant; a grants ring is
  // this job's own output.
  const memberHubIds = useMemberHubIds()
  useRelaySubscriptions(memberHubIds, HUB_KEYS_KINDS, (_kind, content, hubId) => {
    if ((content as HubKeysChangedEvent).change !== 'chain') return
    if (hubIds.current.includes(hubId)) scheduler.current?.request([hubId], 'grants')
  })

  return null
}
