/**
 * Shifts domain tables: shift schedules and push reminder tracking.
 */
import { sql } from 'drizzle-orm'
import {
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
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
}, (table) => [cryptoFormatCheck('shifts', table.cryptoFormat)])

// ---------------------------------------------------------------------------
// push_reminders_sent
// ---------------------------------------------------------------------------

export const pushRemindersSent = pgTable(
  'push_reminders_sent',
  {
    shiftId: text('shift_id').notNull(),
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
  ],
)
