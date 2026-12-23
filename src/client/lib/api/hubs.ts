import { request } from './client'
import type {
  Hub,
  ServiceStatus,
  SystemHealth, CreateHubBody, HubDetailResponse, HubListResponse, OkResponse, UpdateHubBody,
} from '@protocol/schemas'
import type { HubReadersResponse, ReaderPurpose } from '@protocol/schemas/hubs'
import type { HubWriteResponse } from '@protocol/schemas/provider-setup'

export type { Hub }
export type { ServiceStatus, SystemHealth }

// --- Hub Management ---

export async function listHubs() {
  return request<HubListResponse>('/hubs')
}

/** Create a hub with the client-minted id its founder's signed genesis names (#2963). Use `foundHub` (lib/hub-chain). */
export async function createHub(data: CreateHubBody) {
  return request<HubWriteResponse>('/hubs', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function getHub(hubId: string) {
  return request<HubDetailResponse>(`/hubs/${hubId}`)
}

export async function updateHub(hubId: string, data: UpdateHubBody) {
  return request<HubWriteResponse>(`/hubs/${hubId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function deleteHub(hubId: string) {
  return request<OkResponse>(`/hubs/${hubId}`, {
    method: 'DELETE',
  })
}

// Membership is a signed role_grant / role_revoke on the hub chain (#3133):
// see lib/hub-chain.ts `setMemberBundles`. There is no unsigned member write.

// --- Reader sets (PROTOCOL §2.4.2) ---

/**
 * The keys a purpose's content must be sealed to in `hubId`: the device X25519
 * keys of every member holding that purpose's permissions in the hub, plus the
 * hub's escrow key. Any member may ask. Use `hubAdminReaders()` for the admin
 * set — it validates the keys and refuses an empty one.
 */
export async function getHubReaders(hubId: string, purpose: ReaderPurpose) {
  return request<HubReadersResponse>(`/hubs/${hubId}/readers?purpose=${encodeURIComponent(purpose)}`)
}

// --- System Health (admin only) ---

export async function fetchSystemHealth() {
  return request<SystemHealth>('/system/health')
}
