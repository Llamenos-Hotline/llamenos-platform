import { request } from './client'
import type {
  CurrentEpochsResponse,
  GroupGrantIndexResponse,
  GroupGrantsResponse,
  PostGroupGrantsBody,
  PostGroupGrantsResponse,
  RewrapHeaderBody,
  RewrapHeaderResponse,
  HeaderWorkBody,
  HeaderWorkResponse,
} from '@protocol/schemas/sealed'

// --- Format-2 keys (#2961; wire spec §2.7–§2.8) ---

/** Every group's current epoch, per the hub chain. */
export async function getCurrentEpochs(hubId: string) {
  return request<CurrentEpochsResponse>(`/hubs/${encodeURIComponent(hubId)}/keys/epochs`)
}

/** The grants addressed to this user's devices; the crate adopts its own and alerts on the rest. */
export async function getMyGrants(hubId: string) {
  return request<GroupGrantsResponse>(`/hubs/${encodeURIComponent(hubId)}/keys/grants`)
}

/** Every grant's `{group, epoch, rkeyId}`: what the pending-grant job diffs against. */
export async function getGrantIndex(hubId: string) {
  return request<GroupGrantIndexResponse>(`/hubs/${encodeURIComponent(hubId)}/keys/grants/index`)
}

/** Upload grants this device made; the server refuses any that fails checks 1–3. */
export async function postGrants(hubId: string, body: PostGroupGrantsBody) {
  return request<PostGroupGrantsResponse>(`/hubs/${encodeURIComponent(hubId)}/keys/grants`, { method: 'POST', body: JSON.stringify(body) })
}

/** Headers below their group's current epoch: the re-wrap job's queue. */
/** A page of the re-wrap pass over every header source, after `cursor` (#3716). */
export async function postHeaderWork(hubId: string, body: HeaderWorkBody) {
  return request<HeaderWorkResponse>(`/hubs/${encodeURIComponent(hubId)}/keys/header-work`, { method: 'POST', body: JSON.stringify(body) })
}

export async function postRewrap(hubId: string, body: RewrapHeaderBody) {
  return request<RewrapHeaderResponse>(`/hubs/${encodeURIComponent(hubId)}/keys/headers/rewrap`, { method: 'POST', body: JSON.stringify(body) })
}
