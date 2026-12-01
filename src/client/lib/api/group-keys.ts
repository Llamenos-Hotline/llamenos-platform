import { request } from './client'
import type {
  CurrentEpochsResponse,
  GroupGrant,
  GroupGrantIndexResponse,
  GroupGrantsResponse,
  PostGroupGrantsBody,
  PostGroupGrantsResponse,
  RewrapHeaderBody,
  RewrapHeaderResponse,
  StaleHeadersResponse,
} from '@protocol/schemas/sealed'

// --- Format-2 keys (#2961; wire spec §2.7–§2.8) ---

const keys = (hubId: string, path: string) => `/hubs/${encodeURIComponent(hubId)}/keys${path}`

/** Every group's current epoch, per the hub chain. */
export async function getCurrentEpochs(hubId: string) {
  return request<CurrentEpochsResponse>(keys(hubId, '/epochs'))
}

/** The grants addressed to this user's devices; the crate adopts its own and alerts on the rest. */
export async function getMyGrants(hubId: string) {
  return request<GroupGrantsResponse>(keys(hubId, '/grants'))
}

/** Every grant's `{group, epoch, rkeyId}`: what the pending-grant job diffs against. */
export async function getGrantIndex(hubId: string) {
  return request<GroupGrantIndexResponse>(keys(hubId, '/grants/index'))
}

/** Upload grants this device made; the server refuses any that fails checks 1–3. */
export async function postGrants(hubId: string, grants: GroupGrant[]) {
  const body: PostGroupGrantsBody = { grants }
  return request<PostGroupGrantsResponse>(keys(hubId, '/grants'), { method: 'POST', body: JSON.stringify(body) })
}

/** Headers below their group's current epoch: the re-wrap job's queue. */
export async function getStaleHeaders(hubId: string) {
  return request<StaleHeadersResponse>(keys(hubId, '/stale-headers'))
}

/** Replace one header with its re-wrap to the current epoch (compare-and-set on the old epoch). */
export async function postRewrap(hubId: string, body: RewrapHeaderBody) {
  return request<RewrapHeaderResponse>(keys(hubId, '/headers/rewrap'), { method: 'POST', body: JSON.stringify(body) })
}
