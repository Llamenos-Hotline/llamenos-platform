import { z } from 'zod'

// --- Retention categories ---
//
// A CLOSED list (spec 2026-11-25-v2-retention-and-deletion R2): every table the
// server holds falls under one of these categories, is bounded by its own TTL,
// or lives and dies with its parent/owner. The `retention-coverage` test
// (apps/worker/__tests__/unit/retention-coverage.test.ts) fails for a table that
// is none of those, so a new table cannot arrive without a lifetime.
//
// Ids that predate the list keep their names (`call_records` is the spec's
// `calls`, `messages` its `conversations`): they are on the wire in every
// shipped client, and renaming them would break each one for no gain.

export const RETENTION_CATEGORIES = [
  'call_records', // calls: call_records, call_tokens, provider recordings
  'notes', // notes + replies
  'messages', // conversations: the whole skeleton, its messages, contact identifiers, files
  'audit_log',
  'records', // case records (and children), events, contacts
  'identities', // signal_identities, subscribers
  'bans',
  'broadcasts', // blast content, after delivery
  'security', // security_events, push_reminders_sent
  'devices', // inactive devices (push tokens)
  'scheduling', // shift_join_requests, user_availability_blocks, past shift overrides
] as const

export const retentionCategorySchema = z.enum(RETENTION_CATEGORIES)

export type RetentionCategory = z.infer<typeof retentionCategorySchema>

/** Longest window any category may be given: ten years. */
export const RETENTION_MAX_DAYS_CEILING = 3650

const retentionDays = z.number().int().min(1).max(RETENTION_MAX_DAYS_CEILING)

// --- Retention setting ---

export const retentionSettingSchema = z.object({
  hubId: z.string(),
  category: retentionCategorySchema,
  retentionDays: z.number().int().min(1).max(RETENTION_MAX_DAYS_CEILING),
  updatedAt: z.string(),
  updatedBy: z.string(),
})

export type RetentionSetting = z.infer<typeof retentionSettingSchema>

// --- Update retention body ---

export const updateRetentionBodySchema = z.object({
  settings: z.array(
    z.object({
      category: retentionCategorySchema,
      retentionDays,
    }),
  ).min(1).max(RETENTION_CATEGORIES.length),
})
export type UpdateRetentionBody = z.input<typeof updateRetentionBodySchema>

// --- Platform limits (floor / default / maximum, per category) ---

export const retentionPlatformFloorSchema = z.object({
  category: retentionCategorySchema,
  minRetentionDays: retentionDays,
  /** What a new hub starts at. Always within [minRetentionDays, maxRetentionDays]. */
  defaultRetentionDays: retentionDays,
  /** The longest a hub may keep this category: the platform maximum. */
  maxRetentionDays: retentionDays,
  updatedAt: z.string(),
  updatedBy: z.string(),
})

export type RetentionPlatformFloor = z.infer<typeof retentionPlatformFloorSchema>

// --- Update platform limits body ---
// Only the limits named are changed; the rest keep their current value. The
// result must satisfy floor <= default <= max or the whole request is refused.

export const updateRetentionFloorsBodySchema = z.object({
  floors: z.array(
    z.object({
      category: retentionCategorySchema,
      minRetentionDays: retentionDays.optional(),
      defaultRetentionDays: retentionDays.optional(),
      maxRetentionDays: retentionDays.optional(),
    }),
  ).min(1).max(RETENTION_CATEGORIES.length),
})
export type UpdateRetentionFloorsBody = z.input<typeof updateRetentionFloorsBodySchema>

// --- Response schemas ---

export const retentionSettingsResponseSchema = z.object({
  settings: z.array(retentionSettingSchema),
})
export type RetentionSettingsResponse = z.infer<typeof retentionSettingsResponseSchema>

export const retentionFloorsResponseSchema = z.object({
  floors: z.array(retentionPlatformFloorSchema),
})
export type RetentionFloorsResponse = z.infer<typeof retentionFloorsResponseSchema>

// --- Orphan report (R8) ---
// Counts and bytes only, never keys. File blobs live in ONE bucket under two
// prefixes, `files/<file id>/` (legacy) and `hubs/<hub>/files/<file id>/`
// (sealed), so the listing is platform-wide and paginated across both, and an
// orphan is a blob whose file the database does not name (docs/api/retention.md).
// It is an operator action: nothing is deleted from a listing alone, and only
// blobs older than 7 days are deleted, after confirmation.

export const orphanReportQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(500),
})

export const orphanReportResponseSchema = z.object({
  /** Blobs scanned this page whose file the database does not name. */
  orphanCount: z.number().int(),
  orphanBytes: z.number().int(),
  /** Of those, how many are old enough (7 days) to be deleted on confirmation. */
  deletableCount: z.number().int(),
  scanned: z.number().int(),
  /** Pass back as `cursor` for the next page; absent when the listing is complete. */
  nextCursor: z.string().optional(),
})
export type OrphanReportResponse = z.infer<typeof orphanReportResponseSchema>

export const confirmOrphanDeleteBodySchema = z.object({
  /** The page the operator saw: same cursor and limit, and the `deletableCount` it showed. A mismatch refuses the delete. */
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(1000).optional().default(500),
  expectedDeletableCount: z.number().int().min(0),
})
export type ConfirmOrphanDeleteBody = z.input<typeof confirmOrphanDeleteBodySchema>

export const confirmOrphanDeleteResponseSchema = z.object({
  deleted: z.number().int(),
  nextCursor: z.string().optional(),
})
