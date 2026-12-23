import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, index, check } from 'drizzle-orm/pg-core'
import type { RecipientEnvelope } from '@protocol/schemas/common'
import { jsonb } from '../bun-jsonb'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'
import { hubs } from './settings'

export const userAvailabilityBlocks = pgTable('user_availability_blocks', {
  id: text('id').primaryKey(),
  hubId: text('hub_id').notNull().references(() => hubs.id, { onDelete: 'cascade' }),
  userPubkey: text('user_pubkey').notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date').notNull(),
  // The volunteer's reason, sealed client-side by `shift_record.rs` under
  // LABEL_AVAILABILITY_REASON (#2777): hex ciphertext here, the content key
  // wrapped per reader in reason_envelopes. Both set or both NULL.
  encryptedReason: text('encrypted_reason'),
  reasonEnvelopes: jsonb('reason_envelopes').$type<RecipientEnvelope[]>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [
  cryptoFormatCheck('user_availability_blocks', table.cryptoFormat),
  // #2820: ciphertext never lands without the envelopes that let anyone open it.
  // A bare encrypted_reason is unreadable and was how plaintext got stored (#2777).
  check(
    'user_availability_blocks_reason_sealed',
    sql`${table.encryptedReason} IS NULL OR ${table.reasonEnvelopes} IS NOT NULL`,
  ),
  index('availability_blocks_hub_user_idx').on(table.hubId, table.userPubkey),
  index('availability_blocks_hub_date_idx').on(table.hubId, table.startDate, table.endDate),
])
