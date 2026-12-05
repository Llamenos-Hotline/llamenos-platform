/**
 * Tags domain table: hub-scoped tags with sealed labels and plaintext slugs.
 * Tag-contact associations are stored as HMAC blind indexes in contacts.tagHashes.
 */
import {
  index,
  pgTable,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core'
import { hubs } from './settings'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V2 } from '../crypto-format'

// ---------------------------------------------------------------------------
// tags
// ---------------------------------------------------------------------------

export const tags = pgTable(
  'tags',
  {
    id: text('id').primaryKey(),
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull().default('#6b7280'),
    /**
     * `{ label, category }` as one `hub`-tier document (type `tag`, format 2),
     * sealed to the hub's `members` group (#2961); its headers are in
     * `sealed_document_headers`.
     */
    sealedBlob: text('sealed_blob').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
  },
  (table) => [
    cryptoFormatCheck('tags', table.cryptoFormat),
    unique('tags_hub_name_unique').on(table.hubId, table.name),
    index('tags_hub_idx').on(table.hubId),
  ],
)
