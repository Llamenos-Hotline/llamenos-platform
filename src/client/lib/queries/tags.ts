import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  listTags,
  createTag,
  updateTag,
  deleteTag,
} from '@/lib/api'
import type { TagResponse } from '@protocol/schemas'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import { getActiveHub, NoActiveHubError } from '@/lib/api/client'
import { openHubValueOrNull, sealHubValue } from '@/lib/group-keys'

export const tagKeys = {
  all: ['tags'] as const,
  list: () => [...tagKeys.all, 'list'] as const,
  detail: (id: string) => [...tagKeys.all, 'detail', id] as const,
}

// ---------------------------------------------------------------------------
// Decrypted types
// ---------------------------------------------------------------------------

/** A tag's sealed value: one `hub`-tier document sealed to `members` (#2961). */
interface TagValue {
  label: string
  category: string | null
}

export interface DecryptedTag extends Omit<TagResponse, 'sealed'> {
  label: string
  category: string | null
  /**
   * False when this device holds no epoch that opens the tag yet ("waiting for
   * an admin to finish setup") — `label` is then the plaintext slug.
   */
  readable: boolean
}

async function decryptTag(tag: TagResponse): Promise<DecryptedTag> {
  const { sealed, ...rest } = tag
  const value = await openHubValueOrNull<TagValue>(tag.hubId, HUB_VALUE_TYPE.tag, tag.id, sealed)
  return {
    ...rest,
    label: value?.label ?? tag.name,
    category: value?.category ?? null,
    readable: value !== null,
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function useTags() {
  return useQuery({
    queryKey: tagKeys.list(),
    queryFn: async () => {
      const { tags } = await listTags()
      return Promise.all(tags.map(decryptTag))
    },
    staleTime: 5 * 60 * 1000,
  })
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function useCreateTag() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      name,
      label,
      color,
      category,
    }: {
      name: string
      label: string
      color?: string
      category?: string
    }) => {
      // Sealed under the hub the request is about to be scoped to (`hp()`).
      const hubId = getActiveHub()
      if (!hubId) throw new NoActiveHubError('/tags')
      const id = crypto.randomUUID()
      const value: TagValue = { label, category: category ?? null }
      return createTag({
        id,
        name: name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, ''),
        color,
        sealed: await sealHubValue(hubId, HUB_VALUE_TYPE.tag, id, value),
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: tagKeys.list() })
    },
  })
}

export function useUpdateTag() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      id,
      label,
      color,
      category,
    }: {
      id: string
      label: string
      color?: string
      category: string | null
    }) => {
      const hubId = getActiveHub()
      if (!hubId) throw new NoActiveHubError(`/tags/${id}`)
      // The whole value, under a fresh DEK (D5): a tier is never patched.
      const value: TagValue = { label, category }
      return updateTag(id, { color, sealed: await sealHubValue(hubId, HUB_VALUE_TYPE.tag, id, value) })
    },
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: tagKeys.list() })
      queryClient.invalidateQueries({ queryKey: tagKeys.detail(id) })
    },
  })
}

export function useDeleteTag() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteTag,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: tagKeys.all })
    },
  })
}
