import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  listTeams,
  createTeam,
  updateTeam,
  deleteTeam,
  listTeamMembers,
  addTeamMembers,
  removeTeamMember,
  listTeamContacts,
  assignTeamContacts,
  unassignTeamContact,
} from '@/lib/api'
import type { TeamResponse, TeamMemberResponse, ContactTeamAssignmentResponse } from '@protocol/schemas'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import { getActiveHub, NoActiveHubError } from '@/lib/api/client'
import { openHubValueOrNull, sealHubValue } from '@/lib/group-keys'

export const teamKeys = {
  all: ['teams'] as const,
  list: () => [...teamKeys.all, 'list'] as const,
  detail: (id: string) => [...teamKeys.all, 'detail', id] as const,
  members: (teamId: string) => [...teamKeys.all, 'members', teamId] as const,
  contacts: (teamId: string) => [...teamKeys.all, 'contacts', teamId] as const,
}

// ---------------------------------------------------------------------------
// Decrypted types
// ---------------------------------------------------------------------------

/** A team's sealed value: one `hub`-tier document sealed to `members` (#2961). */
interface TeamValue {
  name: string
  description: string | null
}

export interface DecryptedTeam extends Omit<TeamResponse, 'sealed'> {
  name: string
  description: string | null
  /** False when this device holds no epoch that opens the team yet ("waiting for an admin to finish setup"). */
  readable: boolean
}

async function decryptTeam(team: TeamResponse): Promise<DecryptedTeam> {
  const { sealed, ...rest } = team
  const value = await openHubValueOrNull<TeamValue>(team.hubId, HUB_VALUE_TYPE.team, team.id, sealed)
  return {
    ...rest,
    name: value?.name ?? '',
    description: value?.description ?? null,
    readable: value !== null,
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function useTeams() {
  return useQuery({
    queryKey: teamKeys.list(),
    queryFn: async () => {
      const { teams } = await listTeams()
      return Promise.all(teams.map(decryptTeam))
    },
    staleTime: 5 * 60 * 1000,
  })
}

export function useTeamMembers(teamId: string) {
  return useQuery({
    queryKey: teamKeys.members(teamId),
    queryFn: async (): Promise<TeamMemberResponse[]> => {
      const { members } = await listTeamMembers(teamId)
      return members
    },
    enabled: !!teamId,
    staleTime: 5 * 60 * 1000,
  })
}

export function useTeamContacts(teamId: string) {
  return useQuery({
    queryKey: teamKeys.contacts(teamId),
    queryFn: async (): Promise<ContactTeamAssignmentResponse[]> => {
      const { assignments } = await listTeamContacts(teamId)
      return assignments
    },
    enabled: !!teamId,
    staleTime: 5 * 60 * 1000,
  })
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function useCreateTeam() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ name, description }: { name: string; description?: string }) => {
      // Sealed under the hub the request is about to be scoped to.
      const hubId = getActiveHub()
      if (!hubId) throw new NoActiveHubError('/teams')
      const id = crypto.randomUUID()
      const value: TeamValue = { name, description: description ?? null }
      return createTeam({ id, sealed: await sealHubValue(hubId, HUB_VALUE_TYPE.team, id, value) })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: teamKeys.list() })
    },
  })
}

export function useUpdateTeam() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      id,
      name,
      description,
    }: {
      id: string
      name: string
      description: string | null
    }) => {
      const hubId = getActiveHub()
      if (!hubId) throw new NoActiveHubError(`/teams/${id}`)
      // The whole value, under a fresh DEK (D5): a tier is never patched.
      const value: TeamValue = { name, description }
      return updateTeam(id, { sealed: await sealHubValue(hubId, HUB_VALUE_TYPE.team, id, value) })
    },
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: teamKeys.list() })
      queryClient.invalidateQueries({ queryKey: teamKeys.detail(id) })
    },
  })
}

export function useDeleteTeam() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteTeam,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: teamKeys.all })
    },
  })
}

export function useAddTeamMembers() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ teamId, pubkeys }: { teamId: string; pubkeys: string[] }) =>
      addTeamMembers(teamId, pubkeys),
    onSuccess: (_data, { teamId }) => {
      queryClient.invalidateQueries({ queryKey: teamKeys.members(teamId) })
      queryClient.invalidateQueries({ queryKey: teamKeys.list() })
    },
  })
}

export function useRemoveTeamMember() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ teamId, userPubkey }: { teamId: string; userPubkey: string }) =>
      removeTeamMember(teamId, userPubkey),
    onSuccess: (_data, { teamId }) => {
      queryClient.invalidateQueries({ queryKey: teamKeys.members(teamId) })
      queryClient.invalidateQueries({ queryKey: teamKeys.list() })
    },
  })
}

export function useAssignTeamContacts() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ teamId, contactIds }: { teamId: string; contactIds: string[] }) =>
      assignTeamContacts(teamId, contactIds),
    onSuccess: (_data, { teamId }) => {
      queryClient.invalidateQueries({ queryKey: teamKeys.contacts(teamId) })
      queryClient.invalidateQueries({ queryKey: teamKeys.list() })
    },
  })
}

export function useUnassignTeamContact() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ teamId, contactId }: { teamId: string; contactId: string }) =>
      unassignTeamContact(teamId, contactId),
    onSuccess: (_data, { teamId }) => {
      queryClient.invalidateQueries({ queryKey: teamKeys.contacts(teamId) })
      queryClient.invalidateQueries({ queryKey: teamKeys.list() })
    },
  })
}
