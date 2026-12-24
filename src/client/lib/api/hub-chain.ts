import { request } from './client'
import type { AppendHubChainLinkBody, GroupGrant } from '@protocol/schemas/sealed'
import type {
  AppendHubChainLinkResponse,
  ChainHead,
  LiftRestoreHoldBody,
  LiftRestoreHoldResponse,
  HubChainLink,
  HubChainResponse,
  HubErasedMembersResponse,
  HubFoundingResponse,
} from '@protocol/schemas/hub-chain'
import type { HubPendingMembersResponse, MyPendingHubsResponse } from '@protocol/schemas/invites'
import type { OkResponse } from '@protocol/schemas/common'

// --- Hub authority chain (#2963; wire spec §5) ---

/** One page of a hub's chain: links with `seq >= from`, in seq order. */
export async function getHubChainPage(hubId: string, from: number) {
  return request<HubChainResponse>(`/hubs/${encodeURIComponent(hubId)}/chain?from=${from}`)
}

/**
 * Lift the hub's restore hold (#3729 rule 7), naming the head this device
 * verified and the anchor it held before that read; the server refuses (409)
 * when it holds another head, or when the anchor is not a link past the
 * restored head that it holds.
 */
export async function liftHubRestoreHold(hubId: string, head: ChainHead, anchor: ChainHead) {
  return request<LiftRestoreHoldResponse>(`/hubs/${encodeURIComponent(hubId)}/chain/hold/lift`, {
    method: 'POST',
    body: JSON.stringify({ head, anchor } satisfies LiftRestoreHoldBody),
  })
}

/** The replay half of an append body: the seq of the head the replaying device holds (#3729 rule 7). */
type HubChainReplay = Required<Pick<AppendHubChainLinkBody, 'heldSeq'>>

/**
 * Append one signed link; a 409 means the head moved (re-read, re-evaluate,
 * re-sign). A `group_epoch` link goes with its epoch's `grants` (`rotateGroup`'s
 * answer): the server stores both or neither. `replay`: a faithful
 * re-submission of a link a server restored from a backup lost (#3729 rule 1),
 * whoever signed it; it carries no grants. Every new link is this device's own.
 */
export async function appendHubChainLink(hubId: string, link: HubChainLink, grants?: GroupGrant[], replay?: HubChainReplay) {
  const body: AppendHubChainLinkBody = replay ? { link, replay: true, heldSeq: replay.heldSeq } : grants && grants.length > 0 ? { link, grants } : { link }
  return request<AppendHubChainLinkResponse>(`/hubs/${encodeURIComponent(hubId)}/chain`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

/** The bundles a new hub's founder signs into its genesis, with their concrete permissions. */
export async function getHubFounding() {
  return request<HubFoundingResponse>('/hubs/founding')
}

/**
 * The bundles a role link in `hubId` may name, with the permissions a bundle
 * policy must declare, expanded at the hub chain's catalogue version — or at `catalogVersion`, to re-sign them under a newer
 * catalogue the device is adopting (#3648).
 */
export async function getHubBundles(hubId: string, catalogVersion?: number) {
  const query = catalogVersion === undefined ? '' : `?catalogVersion=${catalogVersion}`
  return request<HubFoundingResponse>(`/hubs/${encodeURIComponent(hubId)}/bundles${query}`)
}

// --- Erased members (#2961 Model 3) ---

/** The members `hubId`'s chain still lists whose account has been erased. */
export async function getErasedMembers(hubId: string) {
  return request<HubErasedMembersResponse>(`/hubs/${encodeURIComponent(hubId)}/erased-members`)
}

// --- Pending members (#3133) ---

/** The members of `hubId` who redeemed an invite and wait for an admin device to sign them in. */
export async function getPendingMembers(hubId: string) {
  return request<HubPendingMembersResponse>(`/hubs/${encodeURIComponent(hubId)}/pending-members`)
}

/** Turn a pending member away: their invite is void. */
export async function rejectPendingMember(hubId: string, pubkey: string) {
  return request<OkResponse>(`/hubs/${encodeURIComponent(hubId)}/pending-members/${encodeURIComponent(pubkey)}`, { method: 'DELETE' })
}

/** The hubs this user waits to be signed into. */
export async function getMyPendingHubs() {
  return request<MyPendingHubsResponse>('/hubs/pending')
}

/** One page of a hub's chain, as a pending member of it reads it. */
export async function getPendingHubChainPage(hubId: string, from: number) {
  return request<HubChainResponse>(`/hubs/pending/${encodeURIComponent(hubId)}/chain?from=${from}`)
}

