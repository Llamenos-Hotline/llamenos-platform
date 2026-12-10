import { z } from 'zod'
import { pubkeySchema, paginationSchema, recipientEnvelopeSchema } from './common'
import { conversationResponseSchema, conversationMetadataSchema } from './conversations'
import { fileRecordSchema } from './files'

// --- Response schemas ---

export const reportResponseSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string().optional(),
  reportTypeId: z.string().optional(),
  status: z.enum(['waiting', 'active', 'closed']),
  encryptedContent: z.string(),
  readerEnvelopes: z.array(recipientEnvelopeSchema),
  createdBy: z.string(),
  assignedTo: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  messageCount: z.number().optional(),
})

export const reportMessageResponseSchema = z.object({
  id: z.string(),
  reportId: z.string(),
  encryptedContent: z.string(),
  readerEnvelopes: z.array(recipientEnvelopeSchema),
  authorPubkey: z.string(),
  attachmentIds: z.array(z.string()).optional(),
  createdAt: z.string(),
})

export const conversionStatusEnum = z.enum(['pending', 'in_progress', 'completed'])

// --- List/wrapper response schemas ---

/**
 * A report is a conversation whose metadata is stamped `type: 'report'`; every
 * `/reports` route 404s a conversation that is not one, so on this surface
 * `metadata` is never absent.
 */
export const reportConversationSchema = conversationResponseSchema.extend({
  metadata: conversationMetadataSchema.extend({ type: z.literal('report') }),
})
export type Report = z.infer<typeof reportConversationSchema>

export const reportListResponseSchema = z.object({
  // The route returns full conversation rows (services.conversations.list) —
  // the reports list IS the report-type conversation list.
  conversations: z.array(reportConversationSchema),
  total: z.number(),
})
export type ReportListResponse = z.infer<typeof reportListResponseSchema>

export const reportCategoriesResponseSchema = z.object({
  categories: z.array(z.string()),
})
export type ReportCategoriesResponse = z.infer<typeof reportCategoriesResponseSchema>

/** A report's completed attachments — the file rows themselves (names stay encrypted). */
export const reportFilesResponseSchema = z.object({
  files: z.array(fileRecordSchema),
})
export type ReportFilesResponse = z.infer<typeof reportFilesResponseSchema>

export const reportLinkedCasesResponseSchema = z.object({
  records: z.array(z.object({
    reportId: z.string(),
    caseId: z.string(),
    linkedAt: z.string(),
    linkedBy: z.string(),
    encryptedNotes: z.string().optional(),
  })),
  total: z.number(),
})
export type ReportLinkedCasesResponse = z.infer<typeof reportLinkedCasesResponseSchema>

// --- Input schemas ---

export const listReportsQuerySchema = paginationSchema.extend({
  status: z.string().optional(),
  category: z.string().optional(),
  conversionEnabled: z.coerce.boolean().optional(),
  conversionStatus: conversionStatusEnum.optional(),
})

export const createReportBodySchema = z.object({
  title: z.string().min(1).max(500),
  category: z.string().optional(),
  reportTypeId: z.string().optional(),
  encryptedContent: z.string().min(1, 'Report content is required').max(131072),
  readerEnvelopes: z.array(recipientEnvelopeSchema).min(1, 'At least one reader envelope required'),
})
export type CreateReportBody = z.input<typeof createReportBodySchema>

export const reportMessageBodySchema = z.object({
  encryptedContent: z.string().min(1, 'encryptedContent is required').max(65536),
  readerEnvelopes: z.array(recipientEnvelopeSchema).min(1, 'At least one reader envelope required'),
  // File ids are server-issued UUIDs (POST /uploads/init); the service checks
  // each names a completed file of this report.
  attachmentIds: z.array(z.uuid()).max(32).optional(),
})
export type ReportMessageBody = z.input<typeof reportMessageBodySchema>

export const assignReportBodySchema = z.object({
  assignedTo: pubkeySchema,
})

export const updateReportBodySchema = z.object({
  status: z.enum(['waiting', 'active', 'closed']).optional(),
  conversionStatus: conversionStatusEnum.optional(),
})
export type UpdateReportBody = z.input<typeof updateReportBodySchema>

// --- Report assignee re-wrap (#1512, #2046; PROTOCOL.md §2.4.1) ---
//
// The client-mediated exchange that makes a format-1 report's existing
// messages readable by its newly assigned reviewer. Report messages stay
// format 1 until reports are ported; conversation threads are format 2 and are
// never re-wrapped. The server never sees a content key or plaintext on this
// path: a client that can already open a message unwraps its content key
// locally and seals it to the assignee's device keys.

/**
 * One X25519 device key of the assignee, with what the re-wrap gate needs to
 * decide whether history may be sealed to it (PROTOCOL.md §2.4.1 "Trust").
 */
export const assigneeRecipientSchema = z.object({
  pubkey: pubkeySchema,
  /** When the key last took its current value (ISO 8601). Not `registeredAt`. */
  keySetAt: z.string(),
  /**
   * True when a device verification (SAS) by the key's owner or a hub admin
   * covers the key as it stands now.
   */
  confirmed: z.boolean(),
})

export type AssigneeRecipient = z.infer<typeof assigneeRecipientSchema>

/** One format-1 report message the current assignee cannot yet open. */
export const assigneeEnvelopeGapSchema = z.object({
  id: z.string(),
  /** When the message was written (ISO 8601): the age the recipient keys are judged against. */
  createdAt: z.string(),
  /** The message's existing envelopes, so the re-wrapper can open its own. */
  readerEnvelopes: z.array(recipientEnvelopeSchema),
  /** The assignee's X25519 device keys this message has no envelope for. */
  missingRecipients: z.array(pubkeySchema),
})

export type AssigneeEnvelopeGap = z.infer<typeof assigneeEnvelopeGapSchema>

/**
 * `GET /reports/:id/assignee-envelopes` — at most 200 gaps, oldest
 * first. The re-wrapper posts envelopes and asks again until `messages` is
 * empty.
 */
export const assigneeEnvelopeGapsResponseSchema = z.object({
  assignedTo: pubkeySchema.nullable(),
  /** Every X25519 device key of the assignee — the keys that may be sealed to, subject to the gate. */
  recipients: z.array(assigneeRecipientSchema),
  messages: z.array(assigneeEnvelopeGapSchema),
})

export type AssigneeEnvelopeGapsResponse = z.infer<typeof assigneeEnvelopeGapsResponseSchema>

/** One client-sealed envelope addressed to one of the assignee's device keys. */
export const assigneeEnvelopeEntrySchema = z.object({
  messageId: z.string().min(1).max(64),
  envelope: recipientEnvelopeSchema,
})

export type AssigneeEnvelopeEntry = z.infer<typeof assigneeEnvelopeEntrySchema>

/**
 * `POST /reports/:id/assignee-envelopes` — append-only, all-or-nothing.
 * Every envelope must name a registered X25519 device key of the CURRENT
 * assignee, and none may name a key set after its message was written unless
 * that key is confirmed (the same rule the re-wrapping client applies).
 */
export const addAssigneeEnvelopesBodySchema = z.object({
  envelopes: z.array(assigneeEnvelopeEntrySchema).min(1).max(1000),
})

export type AddAssigneeEnvelopesBody = z.infer<typeof addAssigneeEnvelopesBodySchema>

export const addAssigneeEnvelopesResponseSchema = z.object({
  /** Envelopes actually written; a recipient that already had one is skipped. */
  added: z.number().int().nonnegative(),
})

export type AddAssigneeEnvelopesResponse = z.infer<typeof addAssigneeEnvelopesResponseSchema>
