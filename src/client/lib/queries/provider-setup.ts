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

/** Provision the trunk, then read back what the PBX now holds. */
export function useProvisionSipTrunk() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: createSipTrunk,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: providerSetupKeys.sipTrunk() }),
  })
}
