import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { KIND_HUB_KEYS } from '@shared/event-kinds'
import { useConfig } from '@/lib/config'
import { onGroupKeysChange } from '@/lib/group-keys'
import { reloadHubChain } from '@/lib/hub-chain'
import { useMemberHubIds } from '@/lib/member-hubs'
import { tagKeys } from '@/lib/queries/tags'
import { teamKeys } from '@/lib/queries/teams'
import { useRelaySubscriptions } from '@/lib/relay/hooks'

const HUB_KEYS_KINDS = [KIND_HUB_KEYS]

/**
 * Keeps this device's format-2 keyring current mid-session (#2961, #2831).
 *
 * - `KIND_HUB_KEYS` is a doorbell: a hub's chain gained a link (a rotation, a
 *   new group, a member leaving) or grants were stored for it. Each ring
 *   re-verifies THAT hub's chain, and the verification re-adopts this device's
 *   grants (`syncKeyring`), so a new epoch is held on the event — never at the
 *   next unlock.
 * - Multi-hub axiom: subscribed for every member hub, whichever is on screen.
 *   Nothing here reads or changes the active hub to decide what to verify.
 * - When the active hub's keyring changes, the hub vocabulary it renders (tags,
 *   teams) is re-read, so a value sealed to an epoch adopted just now opens
 *   instead of staying unreadable until its cache expires.
 */
export function HubKeysDoorbell() {
  const memberHubIds = useMemberHubIds()
  const { currentHubId } = useConfig()
  const queryClient = useQueryClient()

  useRelaySubscriptions(memberHubIds, HUB_KEYS_KINDS, (_kind, _doorbell, hubId) => {
    reloadHubChain(hubId).catch((err: unknown) => {
      // "Could not check" is not a verdict; the next ring, the banner's retry
      // or the sealing gate verifies again.
      console.warn(`[hub-keys] hub ${hubId}: could not re-verify after a key change`, err)
    })
  })

  useEffect(() => onGroupKeysChange((hubId) => {
    if (hubId !== currentHubId) return
    void queryClient.invalidateQueries({ queryKey: tagKeys.all })
    void queryClient.invalidateQueries({ queryKey: teamKeys.all })
  }), [currentHubId, queryClient])

  return null
}
