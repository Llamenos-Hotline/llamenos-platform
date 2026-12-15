import { request, hubPath } from './client'
import type {
  Conversation,
  ConversationListResponse,
  ConversationMessage,
  MessageListResponse, SendMessageBody, UpdateConversationBody, VolunteerLoadResponse,
} from '@protocol/schemas'
import type { PostThreadGenerationBody, ThreadGenerationsResponse } from '@protocol/schemas/sealed'

export type { Conversation, ConversationMessage }

/** A conversation together with the hub it belongs to (the server rows do not carry it). */
export type HubConversation = Conversation & { hubId: string }

export type MessageDeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'failed'

/** @deprecated Import RecipientEnvelope from @shared/types instead. */
export type { RecipientEnvelope as MessageKeyEnvelope } from '@shared/types'

// --- Conversations ---
// Conversations belong to a specific hub. Every call below that acts on one takes its hub
// explicitly — never the active hub — because the user receives conversations from every
// hub they belong to while browsing only one (multi-hub axiom).

export async function listConversations(hubId: string, params?: {
  status?: string
  channel?: string
  page?: number
  limit?: number
}) {
  const qs = new URLSearchParams()
  if (params?.status) qs.set('status', params.status)
  if (params?.channel) qs.set('channel', params.channel)
  if (params?.page) qs.set('page', String(params.page))
  if (params?.limit) qs.set('limit', String(params.limit))
  const res = await request<ConversationListResponse>(hubPath(hubId, `/conversations?${qs}`))
  return { ...res, conversations: res.conversations.map((c): HubConversation => ({ ...c, hubId })) }
}

export async function getConversationMessages(hubId: string, id: string, params?: { page?: number; limit?: number }) {
  const qs = new URLSearchParams()
  if (params?.page) qs.set('page', String(params.page))
  if (params?.limit) qs.set('limit', String(params.limit))
  return request<MessageListResponse>(hubPath(hubId, `/conversations/${id}/messages?${qs}`))
}

export async function sendConversationMessage(hubId: string, id: string, data: SendMessageBody) {
  return request<ConversationMessage>(hubPath(hubId, `/conversations/${id}/messages`), {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function claimConversation(hubId: string, id: string): Promise<HubConversation> {
  const conversation = await request<Conversation>(hubPath(hubId, `/conversations/${id}/claim`), { method: 'POST' })
  return { ...conversation, hubId }
}

export async function updateConversation(hubId: string, id: string, data: UpdateConversationBody): Promise<HubConversation> {
  const conversation = await request<Conversation>(hubPath(hubId, `/conversations/${id}`), {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
  return { ...conversation, hubId }
}

export async function getUserLoads(hubId: string) {
  return request<VolunteerLoadResponse>(hubPath(hubId, '/conversations/load'))
}

// --- Thread keys (#2961, wire §2.7) ---

/** Every thread-key generation of a conversation, in order. */
export async function getThreadGenerations(hubId: string, conversationId: string) {
  return request<ThreadGenerationsResponse>(hubPath(hubId, `/conversations/${conversationId}/thread-keys`))
}

/** Publish the next generation; a 409 means another client won the race. */
export async function postThreadGeneration(hubId: string, conversationId: string, body: PostThreadGenerationBody) {
  return request<{ ok: true }>(hubPath(hubId, `/conversations/${conversationId}/thread-keys`), {
    method: 'POST',
    body: JSON.stringify(body),
  })
}
