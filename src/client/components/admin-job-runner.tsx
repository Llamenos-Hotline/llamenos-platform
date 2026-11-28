import { useEffect } from 'react'
import { useAuth } from '@/lib/auth'
import { useConfig } from '@/lib/config'
import { runAdminJobs } from '@/lib/admin-jobs'

/** How often the runner looks again for work (a pending member who just redeemed). */
const RUN_INTERVAL_MS = 60_000

/**
 * Runs the admin-client jobs (lib/admin-jobs.ts) for every hub this device's
 * user belongs to, on unlock, whenever the member hubs change, and every
 * minute. Renders nothing; a device whose user manages roles in no hub runs
 * no job.
 */
export function AdminJobRunner() {
  const { isKeyUnlocked, publicKey } = useAuth()
  const { hubs } = useConfig()
  const hubKey = hubs.map(h => h.id).sort().join(',')

  useEffect(() => {
    if (!isKeyUnlocked || !publicKey || hubKey === '') return
    const hubIds = hubKey.split(',')
    let running = false
    const run = () => {
      if (running) return
      running = true
      void runAdminJobs(hubIds, publicKey).finally(() => { running = false })
    }
    run()
    const timer = setInterval(run, RUN_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isKeyUnlocked, publicKey, hubKey])

  return null
}
