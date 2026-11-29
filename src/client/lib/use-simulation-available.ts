import { useQuery } from '@tanstack/react-query'
import { useAuth } from '@/lib/auth'
import { getSimulatedTelephonyStatus } from '@/lib/api'
import { useActiveHubId } from '@/lib/hub-owned'

export const SIMULATION_STATUS_QUERY_KEY = 'simulation-status'

/**
 * Whether this host allows call and message simulation — the test-instance gate
 * (`devSurfacesEnabled`) as the server reports it. False while unknown, on any error, and
 * for a user who may not manage telephony (the status route is permission-gated), so the
 * "Test tools" section is never offered on a host that would refuse it.
 */
export function useSimulationAvailable(): boolean {
  const { hasPermission } = useAuth()
  const hubId = useActiveHubId()
  const allowed = hubId !== null && hasPermission('settings:manage-telephony')
  const { data } = useQuery({
    queryKey: [SIMULATION_STATUS_QUERY_KEY, hubId],
    queryFn: getSimulatedTelephonyStatus,
    enabled: allowed,
  })
  return allowed && data?.available === true
}
