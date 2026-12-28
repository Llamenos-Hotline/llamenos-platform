/**
 * v2 files (#3245, files spec #3007): a file is a sealed document of type `file`
 * whose content is a sequence of STREAM-sealed segments in blob storage at
 * `hubs/<hub>/files/<file_id>/seg-<i:06>`. The file's headers (its `summary` and
 * `file` tiers, sealed to the parent's readers) live in `sealed_document_headers`
 * like every other v2 document's; this table holds what the server may see
 * (spec §4.2): ids, the parent reference, the layout, the clear nonce prefix, the
 * sealed blobs, the Merkle root and the uploader's signature. Never a name, a type
 * or the true size.
 */
import { sql } from 'drizzle-orm'
import { bigint, check, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { caseRecords } from './cases'
import { conversations, FILE_OWNER_KINDS } from './conversations'
import { hubs } from './settings'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V2 } from '../crypto-format'

export const SEALED_FILE_STATUSES = ['pending', 'complete', 'deleting'] as const
export type SealedFileStatus = (typeof SEALED_FILE_STATUSES)[number]

/** `uploader_kind`: a device signed the file, or the server sealed it (F8, no signature). */
export const SEALED_FILE_UPLOADER_KINDS = ['device', 'server'] as const

export const sealedFiles = pgTable(
  'sealed_files',
  {
    /** Chosen by the client (16 random bytes, hex) so the AAD binds it before a byte is sent. */
    id: text('id').primaryKey(),
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    ownerKind: text('owner_kind', { enum: FILE_OWNER_KINDS }).notNull(),
    conversationId: text('conversation_id'),
    caseRecordId: text('case_record_id'),
    /** The message that took this file as an attachment. */
    messageId: text('message_id'),
    uploadedBy: text('uploaded_by').notNull(),
    uploaderKind: text('uploader_kind', { enum: SEALED_FILE_UPLOADER_KINDS }).notNull().default('device'),
    /** The signing device's public key, hex; null for a server-sealed file. */
    uploaderDevice: text('uploader_device'),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
    segments: integer('segments').notNull(),
    paddedSize: bigint('padded_size', { mode: 'number' }).notNull(),
    /** The 7-byte nonce prefix, hex. Clear: it is a nonce prefix, not a secret. */
    prefix: text('prefix').notNull(),
    summaryBlob: text('summary_blob').notNull(),
    fileBlob: text('file_blob').notNull(),
    /** SHA-256 of the summary blob's bytes: what the signature commits to. */
    summaryHash: text('summary_hash').notNull(),
    merkleRoot: text('merkle_root'),
    signature: text('signature'),
    status: text('status', { enum: SEALED_FILE_STATUSES }).notNull().default('pending'),
    /**
     * No segment write this server started can reach the store after this time:
     * each segment PUT moves it to at least its own write deadline before it
     * writes, and holds no connection while it writes. The tombstone a delete
     * leaves inherits it, so the collector never confirms a prefix empty while
     * a write in flight could still land in it.
     */
    writesUntil: timestamp('writes_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    cryptoFormatCheck('sealed_files', table.cryptoFormat),
    index('sealed_files_hub_id_idx').on(table.hubId),
    index('sealed_files_conversation_idx').on(table.conversationId),
    index('sealed_files_case_record_idx').on(table.caseRecordId),
    index('sealed_files_pending_idx').on(table.status, table.createdAt),
    uniqueIndex('sealed_files_hub_id_id_idx').on(table.hubId, table.id),
    foreignKey({
      name: 'sealed_files_conversation_hub_fk',
      columns: [table.conversationId, table.hubId],
      foreignColumns: [conversations.id, conversations.hubId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'sealed_files_case_record_hub_fk',
      columns: [table.caseRecordId, table.hubId],
      foreignColumns: [caseRecords.id, caseRecords.hubId],
    }).onDelete('cascade'),
    check(
      'sealed_files_owner_check',
      sql`(owner_kind = 'conversation' AND conversation_id IS NOT NULL AND case_record_id IS NULL)
       OR (owner_kind = 'case_record' AND case_record_id IS NOT NULL AND conversation_id IS NULL)
       OR (owner_kind = 'entity_field' AND conversation_id IS NULL AND case_record_id IS NULL)`,
    ),
    check('sealed_files_segments_positive', sql`segments >= 1`),
    check(
      'sealed_files_complete_has_root',
      sql`status <> 'complete' OR merkle_root IS NOT NULL`,
    ),
    check(
      'sealed_files_device_signature',
      sql`status <> 'complete' OR uploader_kind = 'server' OR (signature IS NOT NULL AND uploader_device IS NOT NULL)`,
    ),
  ],
)

/**
 * The SHA-256 of each segment's ciphertext, one row per index claimed. The set
 * is the primary key, so a re-sent segment is no second row, and the hash is what
 * makes a re-send idempotent (the same bytes) or a conflict (different bytes).
 * The first PUT of an index claims it with its hash before it writes, and the
 * claim is never released while the file exists: a write that timed out may
 * still land, and it can only ever carry these bytes. `stored_at` is set once a
 * write of them has been confirmed; until then the index is not received and the
 * file cannot complete.
 */
export const sealedFileSegments = pgTable(
  'sealed_file_segments',
  {
    fileId: text('file_id')
      .notNull()
      .references(() => sealedFiles.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
    sha256: text('sha256').notNull(),
    size: integer('size').notNull(),
    storedAt: timestamp('stored_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.fileId, table.idx] })],
)

/**
 * The ids of sealed files whose rows were deleted, written by the
 * `sealed_files_tombstone` trigger on EVERY delete of a `sealed_files` row: a
 * file's own delete, a hub shred, and the cascades from a parent's deletion
 * (retention, erasure, a deleted case record or conversation). A row's cascade
 * cannot delete the object-storage blobs it described, so the collector deletes
 * each tombstone's prefix, confirms by listing that it is empty, and only then
 * removes the tombstone. Deliberately no foreign keys: it must outlive the hub.
 * `init` refuses an id with a tombstone, so a collected prefix is never a live file's.
 * The trigger also deletes the file's `sealed_document_headers`, so no cascade can
 * leave key material behind a document that is gone.
 */
export const sealedFileTombstones = pgTable(
  'sealed_file_tombstones',
  {
    fileId: text('file_id').notNull(),
    hubId: text('hub_id').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
    /** The file's `writes_until`: the collector leaves the tombstone until then, so a segment write still in flight is collected too. */
    collectAfter: timestamp('collect_after', { withTimezone: true }),
  },
  // A file id is the client's choice, so it names a file only within its hub: one
  // hub's tombstone must never stand in for, or delete, another hub's.
  (table) => [primaryKey({ columns: [table.hubId, table.fileId] })],
)
