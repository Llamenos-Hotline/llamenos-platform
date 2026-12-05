/**
 * Retention domain tables: per-hub retention settings, the platform's limits
 * per category (floor, default, maximum), and the record of deletions that
 * stopped part-way (`deletion_pending`, counts only).
 */
import {
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'
import { hubs } from './settings'

// ---------------------------------------------------------------------------
// retention_settings (composite PK: hub_id + category)
// ---------------------------------------------------------------------------

export const retentionSettings = pgTable(
  'retention_settings',
  {
    hubId: text('hub_id').notNull().references(() => hubs.id, { onDelete: 'cascade' }),
    category: text('category').notNull(),
    retentionDays: integer('retention_days').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedBy: text('updated_by').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.hubId, table.category] }),
  ],
)

// ---------------------------------------------------------------------------
// retention_platform_floors (PK: category)
// ---------------------------------------------------------------------------

// The table kept its name when it grew `default_days` and `max_days` beside the
// floor (R3): renaming it would be churn across every consumer for no gain. A
// NULL limit means "the platform's starting value" (retention-limits.ts), so a
// row written by an older release that set only the floor still resolves.

export const retentionPlatformFloors = pgTable('retention_platform_floors', {
  category: text('category').primaryKey(),
  minRetentionDays: integer('min_retention_days').notNull(),
  defaultRetentionDays: integer('default_retention_days'),
  maxRetentionDays: integer('max_retention_days'),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedBy: text('updated_by').notNull(),
})

// ---------------------------------------------------------------------------
// deletion_pending (spec §5.1): a deletion that stopped at a failed step
// ---------------------------------------------------------------------------
//
// One row per (scope, subject, step) that failed. COUNTS ONLY: never an id, a
// path or an error body (operator decision B6), because this table outlives the
// data it counts. The retention purge retries every row it finds before it does
// anything else; a row past its retry budget raises the provider-media incident
// (#2353) once, and stays until the step succeeds. "Deleted" is never reported
// for a subject while a row for it exists.

export const deletionPending = pgTable(
  'deletion_pending',
  {
    /** `retention:<category>` | `hub` | `user` | `record` | `caller` — what asked for the deletion. */
    scope: text('scope').notNull(),
    /** The hub the deletion belongs to, or '' for a platform-wide one. */
    hubId: text('hub_id').notNull().default(''),
    /** The §5.1 step that stopped: provider-media | blobs | headers | rows | credentials. */
    step: text('step').notNull(),
    /** How many items the step could not delete on its last attempt. */
    pendingCount: integer('pending_count').notNull(),
    attempts: integer('attempts').notNull().default(1),
    firstFailedAt: timestamp('first_failed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Set once the retry budget ran out and the incident was raised. */
    incidentRaisedAt: timestamp('incident_raised_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.scope, table.hubId, table.step] })],
)
