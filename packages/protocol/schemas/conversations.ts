import { z } from 'zod'
import { CRYPTO_FORMAT_V1, CRYPTO_FORMAT_V2 } from '../crypto-format'
import { pubkeySchema, paginationSchema, paginatedMeta, recipientEnvelopeSchema } from './common'
import { sealedHeaderSchema, sealedTierSchema } from './sealed'

// --- Response schemas ---

/**
 * What a conversation's `metadata` may hold. The server writes it (reports,
 * call links) and a PATCH may merge into it, so both the write path and the
 * response are bound to this one shape.
 */
export const conversationMetadataSchema = z.object({
  linkedCallId: z.string().optional(),
  reportId: z.string().optional(),
  type: z.literal('report').optional(),
  reportTitle: z.string().optional(),
  reportCategory: z.string().optional(),
  reportTypeId: z.string().optional(),
  customFieldValues: z.string().optional(),
  conversionStatus: z.enum(['pending', 'in_progress', 'completed']).optional(),
})

export type ConversationMetadata = z.infer<typeof conversationMetadataSchema>

export const conversationResponseSchema = z.object({
  id: z.string(),
  channelType: z.string(),
  contactIdentifierHash: z.string(),
  assignedTo: z.string().optional(),
  status: z.enum(['active', 'waiting', 'closed']).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastMessageAt: z.string().optional(),
  messageCount: z.number(),
  metadata: conversationMetadataSchema.optional(),
})

export type Conversation = z.infer<typeof conversationResponseSchema>

export const messageResponseSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  direction: z.enum(['inbound', 'outbound']).optional(),
  authorPubkey: z.string().optional(),
  /**
   * 2 for a conversation's message: `encryptedContent` is the `message` tier's
   * blob and `headers` open it (a thread-key generation, or the thread's
   * groups; wire §2.7). 1 for a report's message, opened through
   * `readerEnvelopes`, until reports are ported.
   */
  cryptoFormat: z.number().int().min(CRYPTO_FORMAT_V1).max(CRYPTO_FORMAT_V2),
  encryptedContent: z.string(),
  readerEnvelopes: z.array(recipientEnvelopeSchema),
  headers: z.array(sealedHeaderSchema),
  createdAt: z.string(),
  status: z.string().optional(),
  hasAttachments: z.boolean().optional(),
  attachmentIds: z.array(z.string()).optional(),
  deliveredAt: z.string().optional(),
  readAt: z.string().optional(),
  failureReason: z.string().optional(),
  retryCount: z.number().optional(),
  externalId: z.string().optional(),
})

export type ConversationMessage = z.infer<typeof messageResponseSchema>

// --- List/wrapper response schemas ---

/**
 * `GET /hubs/:hubId/conversations` — one page of the conversations the caller
 * may see, for every caller. Permissions decide WHICH rows are visible
 * (`conversations:read-all`: the whole hub; otherwise the caller's own plus the
 * waiting queue on channels they may claim), never the shape: `total` counts
 * that same visible set under the same filters, and `page`/`limit` are the
 * query's own, so `total > page * limit` means there is another page.
 */
export const conversationListResponseSchema = z.object({
  conversations: z.array(conversationResponseSchema),
  ...paginatedMeta,
})

export type ConversationListResponse = z.infer<typeof conversationListResponseSchema>

/** `GET /hubs/:hubId/conversations/:id/messages` — one page, newest first. */
export const messageListResponseSchema = z.object({
  messages: z.array(messageResponseSchema),
  ...paginatedMeta,
})

export type MessageListResponse = z.infer<typeof messageListResponseSchema>

export const conversationStatsResponseSchema = z.object({
  waiting: z.number(),
  active: z.number(),
  closed: z.number(),
  today: z.number(),
  total: z.number(),
})

export const volunteerLoadResponseSchema = z.object({
  loads: z.record(z.string(), z.number()),
})
export type VolunteerLoadResponse = z.infer<typeof volunteerLoadResponseSchema>

// --- Input schemas ---

/**
 * Filters for `GET /hubs/:hubId/conversations`. Omit `status` for every
 * status. Reports are conversation rows too, but this endpoint never lists
 * them — they are read through `/reports`, under the reports permissions.
 */
export const listConversationsQuerySchema = paginationSchema.extend({
  status: z.enum(['waiting', 'active', 'closed']).optional(),
  assignedTo: pubkeySchema.optional(),
  channel: z.enum(['sms', 'whatsapp', 'signal', 'rcs', 'web']).optional(),
  contactHash: z.string().optional(),
})

export const sendMessageBodySchema = z.object({
  /**
   * The message's id, chosen by the client: the `message` tier's content AAD
   * binds it, so a client-sealed message names it before sealing. Required
   * with `sealed`.
   */
  id: z.string().uuid().optional(),
  /**
   * The `message` tier, sealed by the client to the thread's current
   * generation (wire §2.7). Required on the web channel. On an external
   * channel it may be omitted: the server then seals `plaintextForSending`,
   * which it must see to hand to the carrier anyway.
   */
  sealed: sealedTierSchema.optional(),
  /** Plaintext body for external channel dispatch (SMS/WhatsApp/Signal/RCS) — discarded after send */
  plaintextForSending: z.string().max(65536).optional(),
  /** Alias for plaintextForSending — convenience for API consumers */
  body: z.string().max(65536).optional(),
  /** Provider-assigned external message ID (used by simulation/test flows) */
  externalId: z.string().optional(),
})
export type SendMessageBody = z.input<typeof sendMessageBodySchema>

export const updateConversationBodySchema = z.object({
  status: z.enum(['waiting', 'active', 'closed']).optional(),
  assignedTo: pubkeySchema.optional().nullable(),
  /** Merged into the stored metadata, so it is held to the shape the response declares. */
  metadata: conversationMetadataSchema.optional(),
})
export type UpdateConversationBody = z.input<typeof updateConversationBodySchema>

export const claimConversationBodySchema = z.object({
  pubkey: pubkeySchema,
})

export const createConversationBodySchema = z.object({
  channelType: z.enum(['sms', 'whatsapp', 'signal', 'rcs', 'web']).optional().default('web'),
  contactIdentifierHash: z.string().optional().default(''),
  assignedTo: pubkeySchema.optional(),
  status: z.enum(['waiting', 'active', 'closed']).optional().default('waiting'),
  metadata: conversationMetadataSchema.optional(),
})
