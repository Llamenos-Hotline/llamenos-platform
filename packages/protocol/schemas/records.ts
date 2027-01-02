import { z } from 'zod'
import { recipientEnvelopeSchema, paginationSchema } from './common'
import { forPatch } from './patch'

// --- Record (stored in CaseDO) ---

export const recordSchema = z.object({
  id: z.uuid(),
  hubId: z.string(),
  entityTypeId: z.uuid(),
  caseNumber: z.string().optional(),

  // --- Server-filterable fields ---
  // Status, severity and category are NOT here: they live only in the sealed
  // summary and are filtered on the client (#2779, #3114).
  assignedTo: z.array(z.string()),
  blindIndexes: z.record(z.string(), z.union([z.string(), z.array(z.string())])),

  // --- E2EE 3-tier content ---
  encryptedSummary: z.string(),
  summaryEnvelopes: z.array(recipientEnvelopeSchema).min(1),

  encryptedFields: z.string().optional(),
  fieldEnvelopes: z.array(recipientEnvelopeSchema).optional(),

  encryptedPII: z.string().optional(),
  piiEnvelopes: z.array(recipientEnvelopeSchema).optional(),

  // --- Relationships ---
  contactCount: z.number(),
  interactionCount: z.number(),
  fileCount: z.number(),
  reportCount: z.number(),
  eventIds: z.array(z.string()),
  reportIds: z.array(z.string()),
  parentRecordId: z.uuid().optional(),

  // --- Timestamps ---
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().optional(),
  createdBy: z.string(),
})

export type CaseRecord = z.infer<typeof recordSchema>

// --- Create record body ---

// `.strict()` refuses any key not named here — including the retired plaintext
// index fields a stale client may still send — rather than silently dropping it.
export const createRecordBodySchema = z.object({
  entityTypeId: z.uuid(),
  assignedTo: z.array(z.string()).optional().default([]),
  blindIndexes: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional().default({}),
  encryptedSummary: z.string().min(1),
  summaryEnvelopes: z.array(recipientEnvelopeSchema).min(1),
  encryptedFields: z.string().optional(),
  fieldEnvelopes: z.array(recipientEnvelopeSchema).optional(),
  encryptedPII: z.string().optional(),
  piiEnvelopes: z.array(recipientEnvelopeSchema).optional(),
  parentRecordId: z.uuid().optional(),
  contactLinks: z.array(z.object({
    contactId: z.uuid(),
    role: z.string(),
  })).optional(),
}).strict()

export type CreateRecordBody = z.input<typeof createRecordBodySchema>

// --- Update record body (partial, with optional status change interaction metadata) ---

export const updateRecordBodySchema = forPatch(createRecordBodySchema).extend({
  // Status change interaction metadata (Epic 323) — when the sealed status changes,
  // these fields let the client provide encrypted content for the auto-created
  // status_change interaction in the case timeline.
  statusChangeTypeHash: z.string().optional(),
  statusChangeContent: z.string().optional(),
  statusChangeEnvelopes: z.array(recipientEnvelopeSchema).optional(),
  // Close a record (Epic 326 — screen pop uses closedAt to filter active vs closed)
  closedAt: z.string().optional(),
}).strict()

export type UpdateRecordBody = z.input<typeof updateRecordBodySchema>

// --- List records query (pagination + filters) ---

export const listRecordsQuerySchema = paginationSchema.extend({
  entityTypeId: z.string().optional(),
  assignedTo: z.string().optional(),
  parentRecordId: z.string().optional(),
  crossHub: z.string().optional(), // 'true' | 'false' — string because query params are strings
  blindIndexToken: z.string().optional(),
  blindIndexField: z.string().optional(),
}).strict()

export type ListRecordsQuery = z.infer<typeof listRecordsQuerySchema>

// --- Record-contact join ---

export const recordContactSchema = z.object({
  recordId: z.uuid(),
  contactId: z.uuid(),
  role: z.string(),
  addedAt: z.string(),
  addedBy: z.string(),
})

export type RecordContact = z.infer<typeof recordContactSchema>

// --- Link contact to record ---

export const linkContactBodySchema = z.object({
  contactId: z.uuid(),
  role: z.string(),
})

export type LinkContactBody = z.infer<typeof linkContactBodySchema>

// --- Assign volunteers ---

export const assignBodySchema = z.object({
  pubkeys: z.array(z.string()).min(1),
})

export type AssignBody = z.infer<typeof assignBodySchema>

// --- Unassign volunteer ---

export const unassignBodySchema = z.object({
  pubkey: z.string().min(1),
})

export type UnassignBody = z.infer<typeof unassignBodySchema>

/**
 * What `POST /records/:id/assign` and `/unassign` answer: the record's assignee
 * list as it now stands — never the record. `cases:assign` does not imply read
 * access (a volunteer can unassign themselves out of a record they could only
 * read while assigned), so the mutation discloses only what the caller just set.
 */
export const recordAssigneesResponseSchema = z.object({
  assignedTo: z.array(z.string()),
})

export type RecordAssigneesResponse = z.infer<typeof recordAssigneesResponseSchema>

// --- Encrypted payloads (client-side only, for reference/codegen) ---

/** Summary tier: title, description, status text, severity text, category text */
export const recordSummarySchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  status: z.string(),
  severity: z.string().optional(),
  category: z.string().optional(),
  // An event's own facts (a case carries none). ISO 8601 instants, and a free-text
  // place — implicating data, so they travel only inside the sealed summary.
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  location: z.string().optional(),
})

export type RecordSummary = z.infer<typeof recordSummarySchema>

/** Custom field values tier */
export const recordFieldValuesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
)

export type RecordFieldValues = z.infer<typeof recordFieldValuesSchema>

// --- Response schemas for OpenAPI ---

export const recordListResponseSchema = z.object({
  records: z.array(recordSchema),
  total: z.number(),
  page: z.number(),
  limit: z.number(),
  hasMore: z.boolean(),
})
export type RecordListResponse = z.infer<typeof recordListResponseSchema>

export const recordContactListResponseSchema = z.object({
  contacts: z.array(recordContactSchema),
})
export type RecordContactListResponse = z.infer<typeof recordContactListResponseSchema>

export const envelopeRecipientsResponseSchema = z.object({
  summary: z.array(z.string()),
  fields: z.array(z.string()),
  pii: z.array(z.string()),
})
export type EnvelopeRecipientsResponse = z.infer<typeof envelopeRecipientsResponseSchema>

export const assignmentSuggestionSchema = z.object({
  pubkey: z.string(),
  score: z.number(),
  workloadScore: z.number().optional().default(0),
  languageScore: z.number().optional().default(0),
  specializationScore: z.number().optional().default(0),
  availabilityScore: z.number().optional().default(0),
  reasons: z.array(z.string()),
  activeCaseCount: z.number(),
  maxCases: z.number(),
  matchedSpecializations: z.array(z.string()).optional().default([]),
})

export type AssignmentSuggestion = z.infer<typeof assignmentSuggestionSchema>

export const suggestAssigneesResponseSchema = z.object({
  suggestions: z.array(assignmentSuggestionSchema),
})
export type SuggestAssigneesResponse = z.infer<typeof suggestAssigneesResponseSchema>

export const recordsByContactResponseSchema = z.object({
  records: z.array(recordSchema),
})

// --- Report-to-entity atomic conversion (EP06-A3) ---

export const convertFromReportBodySchema = z.object({
  reportId: z.string().uuid(),
  entityTypeId: z.string().uuid(),
  additionalFields: z.record(z.string(), z.unknown()).optional().default({}),
  // The new case's summary, sealed by the converting client. The server cannot make
  // one, and without it the case holds no summary any client can open (#4323).
  encryptedSummary: z.string().min(1).optional(),
  summaryEnvelopes: z.array(recipientEnvelopeSchema).min(1).optional(),
}).refine(b => (b.encryptedSummary === undefined) === (b.summaryEnvelopes === undefined), {
  message: 'encryptedSummary and summaryEnvelopes are sent together',
  path: ['summaryEnvelopes'],
})

export const convertFromReportResponseSchema = z.object({
  recordId: z.string().uuid(),
  reportId: z.string().uuid(),
  entityTypeId: z.string().uuid(),
  caseNumber: z.string().optional(),
  autoAssigned: z.boolean(),
  assignedTo: z.array(z.string()).optional().default([]),
})

export type ConvertFromReportBody = z.infer<typeof convertFromReportBodySchema>
export type ConvertFromReportResponse = z.infer<typeof convertFromReportResponseSchema>
