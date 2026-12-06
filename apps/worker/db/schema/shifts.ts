/**
 * Shifts domain tables: shift schedules and push reminder tracking.
 */
import { sql } from 'drizzle-orm'
import {
  foreignKey,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core'
import { ringGroups } from './ring-groups'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'

// ---------------------------------------------------------------------------
// shifts
// ---------------------------------------------------------------------------

export const shifts = pgTable('shifts', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  hubId: text('hub_id'),
  encryptedName: text('encrypted_name').notNull(),
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
  // Days of the week, 0-6. smallint[], never integer[] (#3225): Bun 1.3.5 throws
  // ERR_POSTGRES_INVALID_BINARY_DATA decoding an empty int4[] in a parameterised
  // result, and this column's default IS the empty array — a shift with no days
  // made every read of it by id, and INSERT ... RETURNING, throw. The column was
  // `days integer[]`; the migration gate refuses an in-place retype, so it is
  // `days_of_week` and the old `days` column is forgotten, no longer declared
  // (docs/runbooks/migrations.md). The rule is enforced for every table by
  // __tests__/unit/integer-array-columns.test.ts.
  days: smallint('days_of_week')
    .array()
    .notNull()
    .default(sql`'{}'::smallint[]`),
  ringGroupId: text('ring_group_id').references(() => ringGroups.id, { onDelete: 'restrict' }),
  userPubkeys: text('user_pubkeys')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [
  cryptoFormatCheck('shifts', table.cryptoFormat),
  // The target of shift_overrides, shift_join_requests and push_reminders_sent's
  // composite (shift_id, hub_id) FKs (#3442). `id` is the primary key, so the pair
  // is unique by construction.
  unique('shifts_id_hub_id_unique').on(table.id, table.hubId),
  // A shift's ring group is in the shift's hub (#3442). The plain FK on
  // ring_group_id stays: hub_id is nullable here (#2461), and a composite FK is
  // skipped when any of its columns is NULL, so without the plain one a shift with
  // no hub could name a ring group that does not exist.
  foreignKey({
    name: 'shifts_ring_group_hub_fk',
    columns: [table.ringGroupId, table.hubId],
    foreignColumns: [ringGroups.id, ringGroups.hubId],
  }).onDelete('restrict'),
])

// ---------------------------------------------------------------------------
// push_reminders_sent
// ---------------------------------------------------------------------------

export const pushRemindersSent = pgTable(
  'push_reminders_sent',
  {
    shiftId: text('shift_id')
      .notNull()
      .references(() => shifts.id, { onDelete: 'cascade' }),
    // The shift's hub, written with every row. Nullable because the release this one
    // replaces inserts without it (a NULL hub skips the composite FK below, the plain
    // one on shift_id still holds), and because shifts.hub_id is nullable (#2461).
    hubId: text('hub_id'),
    reminderDate: text('reminder_date').notNull(),
    pubkey: text('pubkey').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.shiftId, table.reminderDate, table.pubkey],
    }),
    // A reminder's hub is its shift's hub (#3442).
    foreignKey({
      name: 'push_reminders_sent_shift_hub_fk',
      columns: [table.shiftId, table.hubId],
      foreignColumns: [shifts.id, shifts.hubId],
    }).onDelete('cascade'),
  ],
)
