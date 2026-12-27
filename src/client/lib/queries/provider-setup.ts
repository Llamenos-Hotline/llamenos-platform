import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createSipTrunk, getSipTrunkStatus, getWebhookUrls } from '@/lib/api/provider-setup'
import { getActiveHub } from '@/lib/api/client'

export const providerSetupKeys = {
  all: ['provider-setup'] as const,
  webhookUrls: (hubId: string | null) => [...providerSetupKeys.all, 'webhook-urls', hubId] as const,
  sipTrunk: () => [...providerSetupKeys.all, 'sip-trunk'] as const,
}

/**
 * The server-built webhook URLs for the hub being browsed (#2068). Keyed by hub
 * because the messaging URLs carry it.
 */
export function useWebhookUrls(enabled = true) {
  const hubId = getActiveHub()
  return useQuery({
    queryKey: providerSetupKeys.webhookUrls(hubId),
    queryFn: getWebhookUrls,
    enabled,
    staleTime: Infinity,
  })
}

/**
 * The PBX's one SIP trunk, and whether it can reach the carrier (#1330). It
 * belongs to no hub, so it is not keyed by one; the server answers only the
 * instance operator (#3580). `enabled` once the provider is saved.
 */
export function useSipTrunkStatus(enabled: boolean) {
  return useQuery({
    queryKey: providerSetupKeys.sipTrunk(),
    queryFn: getSipTrunkStatus,
    enabled,
    refetchOnWindowFocus: false,
  })
}

/**
 * Provision the trunk, then read back what the PBX now holds. A status read still in
 * flight began before the write, so its answer is the old one: cancel it first. An
 * invalidation alone would join that read instead of starting a new one whenever the
 * query has no data yet, and the page would keep showing "no trunk" for a trunk the PBX has.
 */
export function useProvisionSipTrunk() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: createSipTrunk,
    onSuccess: async () => {
      const queryKey = providerSetupKeys.sipTrunk()
      await queryClient.cancelQueries({ queryKey })
      await queryClient.invalidateQueries({ queryKey })
    },
  })
}
