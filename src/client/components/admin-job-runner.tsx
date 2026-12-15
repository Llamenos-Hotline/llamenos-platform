import { useEffect, useRef } from 'react'
import { KIND_HUB_KEYS } from '@shared/event-kinds'
import { useAuth } from '@/lib/auth'
import { useConfig } from '@/lib/config'
import { ADMIN_JOBS, grantPendingEpochsJob, runAdminJobs, type AdminJob } from '@/lib/admin-jobs'
import { useMemberHubIds } from '@/lib/member-hubs'
import { useRelaySubscriptions } from '@/lib/relay/hooks'
import type { HubKeysChangedEvent } from '@/lib/relay/types'

/** How often the runner looks again for work it was not told about. */
const RUN_INTERVAL_MS = 60_000

const HUB_KEYS_KINDS = [KIND_HUB_KEYS]

/**
 * What a chain doorbell runs: the grants alone. A member who just signed in
 * creates their own user group — a chain link — and an online admin's device
 * grants them the epochs they lack on that ring, not a minute later. The jobs
 * that APPEND links stay on unlock and the timer: every admin client of the hub
 * hears the same ring, and all of them appending at once only loses head races.
 */
const DOORBELL_JOBS: readonly AdminJob[] = [grantPendingEpochsJob]

/**
 * Runs the admin-client jobs (lib/admin-jobs.ts) for every hub this device's
 * user belongs to: all of them on unlock, whenever the member hubs change and
 * every minute; the grant job for a hub whose chain gained a link (the
 * `KIND_HUB_KEYS` doorbell). One run at a time: a request made while one is in
 * flight runs when it ends, never dropped to the timer. Renders nothing.
 */
export function AdminJobRunner() {
  const { isKeyUnlocked, publicKey } = useAuth()
  const { hubs } = useConfig()
  const hubKey = hubs.map(h => h.id).sort().join(',')
  // The current session's "grant in this hub", for the doorbell below; a
  // no-op while locked.
  const ring = useRef<(hubId: string) => void>(() => {})

  useEffect(() => {
    if (!isKeyUnlocked || !publicKey || hubKey === '') return
    const hubIds = hubKey.split(',')
    let running = false
    // Hubs asked for while a run was in flight. A full run includes the grants,
    // so a hub queued for both runs once, in full.
    const queued = { all: new Set<string>(), grants: new Set<string>() }
    const start = (targets: readonly string[], jobs: readonly AdminJob[]) => {
      running = true
      void runAdminJobs(targets, publicKey, jobs).finally(() => {
        running = false
        if (queued.all.size > 0) {
          const next = [...queued.all]
          queued.all.clear()
          for (const h of next) queued.grants.delete(h)
          start(next, ADMIN_JOBS)
        } else if (queued.grants.size > 0) {
          const next = [...queued.grants]
          queued.grants.clear()
          start(next, DOORBELL_JOBS)
        }
      })
    }
    const schedule = (targets: readonly string[], kind: 'all' | 'grants') => {
      if (running) {
        for (const h of targets) queued[kind].add(h)
        return
      }
      start(targets, kind === 'all' ? ADMIN_JOBS : DOORBELL_JOBS)
    }
    ring.current = (hubId) => { if (hubIds.includes(hubId)) schedule([hubId], 'grants') }
    schedule(hubIds, 'all')
    const timer = setInterval(() => schedule(hubIds, 'all'), RUN_INTERVAL_MS)
    return () => {
      clearInterval(timer)
      ring.current = () => {}
    }
  }, [isKeyUnlocked, publicKey, hubKey])

  // Multi-hub axiom: every member hub's doorbell, whichever hub is on screen.
  // Only a chain change can bring a device that lacks a grant; a grants ring is
  // this job's own output.
  const memberHubIds = useMemberHubIds()
  useRelaySubscriptions(memberHubIds, HUB_KEYS_KINDS, (_kind, content, hubId) => {
    if ((content as HubKeysChangedEvent).change === 'chain') ring.current(hubId)
  })

  return null
}
