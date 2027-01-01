import type { DeletionConfirmed } from '@/lib/admin-deletion'
import { useMemo } from 'react'
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query'
import type { UpdateShiftBody } from '@protocol/schemas/shifts'
import type { CreateShiftOverrideBody } from '@protocol/schemas/shift-override'
import type { CreateAvailabilityBlockBody } from '@protocol/schemas/shift-availability'
import {
  listShifts,
  createShift,
  updateShift,
  deleteShift,
  getFallbackGroup,
  setFallbackGroup,
  listRingGroups,
  getRingGroup,
  createRingGroup,
  updateRingGroup,
  deleteRingGroup,
  addRingGroupMembers,
  removeRingGroupMembers,
  clockIn,
  clockOut,
  listActiveShifts,
  listShiftOverrides,
  createShiftOverride,
  deleteShiftOverride,
  listMyAvailabilityBlocks,
  createAvailabilityBlock,
  deleteAvailabilityBlock,
  listShiftRequests,
  createShiftRequest,
  approveShiftRequest,
  rejectShiftRequest,
  getMyShiftStatus,
  getMyShiftStatusIn,
  getActiveHub,
  type Shift,
  type ShiftStatus,
} from '@/lib/api'
import { z } from 'zod'
import { useHubQuery } from '@/lib/hub-owned'
import { createShiftBodySchema } from '@protocol/schemas/shifts'

// ---------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------

export const shiftKeys = {
  all: ['shifts'] as const,
  list: () => [...shiftKeys.all, 'list'] as const,
  fallback: () => [...shiftKeys.all, 'fallback'] as const,
  /** Prefix of every hub's my-status entry — what clock-in/out invalidate. */
  myStatus: () => [...shiftKeys.all, 'my-status'] as const,
  active: () => [...shiftKeys.all, 'active'] as const,
  ringGroups: {
    all: ['ring-groups'] as const,
    list: () => [...shiftKeys.ringGroups.all, 'list'] as const,
    detail: (id: string) => [...shiftKeys.ringGroups.all, 'detail', id] as const,
  },
  overrides: (from: string, to: string) => [...shiftKeys.all, 'overrides', from, to] as const,
  myAvailability: () => [...shiftKeys.all, 'availability', 'my'] as const,
  requests: () => [...shiftKeys.all, 'requests'] as const,
}

// ---------------------------------------------------------------------------
// Queries
//
// Every one of these is hub-owned (#2461): `useHubQuery` appends the active hub
// to the key, so the cache never hands one hub's rows to another or to no hub.
// The keys above are prefixes — invalidating one covers every hub's entry.
// ---------------------------------------------------------------------------

export function useShifts() {
  return useHubQuery({
    queryKey: shiftKeys.list(),
    queryFn: async () => {
      const { shifts } = await listShifts()
      return shifts
    },
    staleTime: 2 * 60 * 1000,
  })
}

export function useFallbackGroup() {
  return useHubQuery({
    queryKey: shiftKeys.fallback(),
    queryFn: async () => {
      const { userPubkeys } = await getFallbackGroup()
      return userPubkeys
    },
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * The current user's shift state in the ACTIVE hub: scheduled now, clocked in,
 * next shift. Keyed on the hub so a hub switch never shows another hub's state, and
 * disabled until a hub has resolved (the first poll used to win the race against hub
 * resolution and report an on-shift volunteer as "Off Shift" — #1708).
 */
export function useMyShiftStatus() {
  return useHubQuery({
    queryKey: shiftKeys.myStatus(),
    queryFn: getMyShiftStatus,
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
  })
}

/**
 * Every hub in `hubIds` the user is clocked into right now, as the server judges it
 * (a stale clock-in is not one). A clock-in is per hub, so each member hub is read,
 * not just the active one. Each entry is `[...myStatus, hubId]` — the very key
 * `useMyShiftStatus` fills for the active hub — so the two share a cache and
 * clock-in/out invalidate them together. The result keeps its identity while the
 * set is unchanged, so an effect keyed on it does not churn.
 */
export function useClockedInHubIds(hubIds: readonly string[], enabled: boolean): string[] {
  const results = useQueries({
    queries: hubIds.map(hubId => ({
      queryKey: [...shiftKeys.myStatus(), hubId] as const,
      queryFn: () => getMyShiftStatusIn(hubId),
      enabled,
      staleTime: 30 * 1000,
      refetchInterval: 60 * 1000,
    })),
  })
  const key = hubIds.filter((_, i) => results[i]?.data?.clockedIn === true).join(',')
  return useMemo(() => (key ? key.split(',') : []), [key])
}

export function useActiveShifts() {
  return useHubQuery({
    queryKey: shiftKeys.active(),
    queryFn: async () => {
      const { activeShifts } = await listActiveShifts()
      return activeShifts
    },
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
  })
}

export function useRingGroups() {
  return useHubQuery({
    queryKey: shiftKeys.ringGroups.list(),
    queryFn: async () => {
      const { ringGroups } = await listRingGroups()
      return ringGroups
    },
    staleTime: 5 * 60 * 1000,
  })
}

export function useRingGroupDetail(id: string) {
  return useHubQuery({
    queryKey: shiftKeys.ringGroups.detail(id),
    queryFn: () => getRingGroup(id),
    enabled: !!id,
    staleTime: 2 * 60 * 1000,
  })
}

export function useShiftOverrides(from: string, to: string) {
  return useHubQuery({
    queryKey: shiftKeys.overrides(from, to),
    queryFn: async () => {
      const { overrides } = await listShiftOverrides(from, to)
      return overrides
    },
    staleTime: 2 * 60 * 1000,
  })
}

export function useMyAvailabilityBlocks() {
  return useHubQuery({
    queryKey: shiftKeys.myAvailability(),
    queryFn: async () => {
      const { blocks } = await listMyAvailabilityBlocks()
      return blocks
    },
    staleTime: 5 * 60 * 1000,
  })
}

export function useShiftRequests() {
  return useHubQuery({
    queryKey: shiftKeys.requests(),
    queryFn: async () => {
      const { requests } = await listShiftRequests()
      return requests
    },
    staleTime: 30 * 1000,
  })
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function useCreateShift() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: z.infer<typeof createShiftBodySchema>) => createShift(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.list() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.myStatus() })
    },
  })
}

export function useUpdateShift() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateShiftBody }) => updateShift(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.list() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.myStatus() })
    },
  })
}

export function useDeleteShift() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, confirmed }: { id: string; confirmed: DeletionConfirmed }) => deleteShift(id, confirmed),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.list() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.myStatus() })
    },
  })
}

export function useSetFallbackGroup() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (pubkeys: string[]) => setFallbackGroup(pubkeys),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.fallback() })
    },
  })
}

export function useCreateRingGroup() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: { id: string; encryptedName: string }) => createRingGroup(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.list() })
    },
  })
}

export function useUpdateRingGroup() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: { encryptedName: string } }) =>
      updateRingGroup(id, data),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.list() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.detail(id) })
    },
  })
}

export function useDeleteRingGroup() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, confirmed }: { id: string; confirmed: DeletionConfirmed }) => deleteRingGroup(id, confirmed),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.all })
    },
  })
}

export function useAddRingGroupMembers() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, pubkeys }: { id: string; pubkeys: string[] }) =>
      addRingGroupMembers(id, pubkeys),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.detail(id) })
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.list() })
    },
  })
}

export function useRemoveRingGroupMembers() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, pubkeys }: { id: string; pubkeys: string[] }) =>
      removeRingGroupMembers(id, pubkeys),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.detail(id) })
      queryClient.invalidateQueries({ queryKey: shiftKeys.ringGroups.list() })
    },
  })
}

export function useClockIn() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: clockIn,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.myStatus() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.active() })
    },
  })
}

export function useClockOut() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: clockOut,
    // The server deletes the clock-in before this client learns of it, and the
    // heartbeat loop beats every hub the cache says is clocked in. Mark the
    // active hub clocked out now so no beat can go out in the gap and be refused
    // (a 404 the browser logs as a console error) for a clock-in that is ending.
    onMutate: async () => {
      const hubId = getActiveHub()
      if (!hubId) return undefined
      const key = [...shiftKeys.myStatus(), hubId]
      await queryClient.cancelQueries({ queryKey: key })
      const previous = queryClient.getQueryData<ShiftStatus>(key)
      if (previous) queryClient.setQueryData<ShiftStatus>(key, { ...previous, clockedIn: false })
      return { key, previous }
    },
    onError: (_err, _vars, ctx) => {
      // A clock-out that failed leaves the user clocked in: put that back.
      if (ctx?.previous) queryClient.setQueryData(ctx.key, ctx.previous)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.myStatus() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.active() })
    },
  })
}

export function useCreateShiftOverride() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: CreateShiftOverrideBody) =>
      createShiftOverride(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.all })
    },
  })
}

export function useDeleteShiftOverride() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, confirmed }: { id: string; confirmed: DeletionConfirmed }) => deleteShiftOverride(id, confirmed),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.all })
    },
  })
}

export function useCreateAvailabilityBlock() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: CreateAvailabilityBlockBody) =>
      createAvailabilityBlock(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.myAvailability() })
    },
  })
}

export function useDeleteAvailabilityBlock() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => deleteAvailabilityBlock(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.myAvailability() })
    },
  })
}

export function useCreateShiftRequest() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: { shiftId: string; type: 'join' | 'leave' }) => createShiftRequest(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.requests() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.list() })
    },
  })
}

export function useApproveShiftRequest() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => approveShiftRequest(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.requests() })
      queryClient.invalidateQueries({ queryKey: shiftKeys.list() })
    },
  })
}

export function useRejectShiftRequest() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => rejectShiftRequest(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: shiftKeys.requests() })
    },
  })
}
