import { pgTable, text, timestamp, primaryKey, index, unique } from 'drizzle-orm/pg-core'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'
import { hubs } from './settings'

export const ringGroups = pgTable('ring_groups', {
  id: text('id').primaryKey(),
  hubId: text('hub_id').notNull().references(() => hubs.id, { onDelete: 'cascade' }),
  encryptedName: text('encrypted_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [
  cryptoFormatCheck('ring_groups', table.cryptoFormat),
  index('ring_groups_hub_idx').on(table.hubId),
  // The target of shifts' composite (ring_group_id, hub_id) FK (#3442). `id` is the
  // primary key, so the pair is unique by construction.
  unique('ring_groups_id_hub_id_unique').on(table.id, table.hubId),
])

export const ringGroupMembers = pgTable('ring_group_members', {
  ringGroupId: text('ring_group_id').notNull().references(() => ringGroups.id, { onDelete: 'cascade' }),
  userPubkey: text('user_pubkey').notNull(),
  addedBy: text('added_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.ringGroupId, table.userPubkey] }),
  index('ring_group_members_user_idx').on(table.userPubkey),
])
