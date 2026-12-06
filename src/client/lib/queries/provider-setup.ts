import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createSipTrunk, getSipTrunkStatus, getWebhookUrls } from '@/lib/api/provider-setup'
import { getActiveHub } from '@/lib/api/client'

export const providerSetupKeys = {
  all: ['provider-setup'] as const,
  webhookUrls: (hubId: string | null) => [...providerSetupKeys.all, 'webhook-urls', hubId] as const,
  sipTrunk: (hubId: string | null) => [...providerSetupKeys.all, 'sip-trunk', hubId] as const,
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
 * The SIP trunk the PBX holds for the hub being browsed, and whether it can
 * reach the carrier (#1330). Only meaningful once the provider is saved: the
 * server reads the trunk through the provider's saved credentials.
 */
export function useSipTrunkStatus(enabled: boolean) {
  return useQuery({
    queryKey: providerSetupKeys.sipTrunk(getActiveHub()),
    queryFn: () => getSipTrunkStatus('asterisk'),
    enabled,
    refetchOnWindowFocus: false,
  })
}

/** Provision the trunk, then read back what the PBX now holds. */
export function useProvisionSipTrunk() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: createSipTrunk,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: providerSetupKeys.sipTrunk(getActiveHub()) }),
  })
}
