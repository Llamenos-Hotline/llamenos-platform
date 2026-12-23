import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, index, unique, foreignKey, check } from 'drizzle-orm/pg-core'
import type { RecipientEnvelope } from '@protocol/schemas/common'
import { jsonb } from '../bun-jsonb'
import { shifts } from './shifts'
import { hubs } from './settings'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'

export const shiftOverrides = pgTable('shift_overrides', {
  id: text('id').primaryKey(),
  hubId: text('hub_id').notNull().references(() => hubs.id, { onDelete: 'cascade' }),
  shiftId: text('shift_id'),
  date: text('date').notNull(),
  type: text('type').notNull(),
  userPubkeys: text('user_pubkeys').array(),
  // The override note, sealed client-side by `shift_record.rs` under
  // LABEL_SHIFT_OVERRIDE_NOTE (#2778): hex ciphertext here, the content key
  // wrapped per reader in note_envelopes. Both set or both NULL.
  encryptedNote: text('encrypted_note'),
  noteEnvelopes: jsonb('note_envelopes').$type<RecipientEnvelope[]>(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [
  cryptoFormatCheck('shift_overrides', table.cryptoFormat),
  // #2820: ciphertext never lands without the envelopes that let anyone open it.
  check(
    'shift_overrides_note_sealed',
    sql`${table.encryptedNote} IS NULL OR ${table.noteEnvelopes} IS NOT NULL`,
  ),
  unique('shift_overrides_hub_shift_date').on(table.hubId, table.shiftId, table.date),
  index('shift_overrides_hub_date_idx').on(table.hubId, table.date),
  // An override's shift is in the override's hub (#3442). hub_id is NOT NULL here, so
  // this alone also refuses an orphan shift_id: no shift row carries a hub the override
  // could match, and a NULL shift_id (an override of no shift) skips the FK as before.
  foreignKey({
    name: 'shift_overrides_shift_hub_fk',
    columns: [table.shiftId, table.hubId],
    foreignColumns: [shifts.id, shifts.hubId],
  }).onDelete('cascade'),
])

