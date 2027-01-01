/**
 * Records domain tables: notes, note replies, bans,
 * contact metadata, and audit log.
 */
import { sql } from 'drizzle-orm'
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { jsonb } from '../bun-jsonb'
import { hubs } from './settings'
import type { RecipientEnvelope } from '@protocol/schemas/common'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'

// ---------------------------------------------------------------------------
// notes
// ---------------------------------------------------------------------------

export const notes = pgTable(
  'notes',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // Every note belongs to a hub (#2459): its admins are its readers, so a
    // hubless note would be one no hub admin could ever see.
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    authorPubkey: text('author_pubkey').notNull(),
    callId: text('call_id'),
    conversationId: text('conversation_id'),
    contactHash: text('contact_hash'),
    encryptedContent: text('encrypted_content').notNull(),
    // NULL when the client sent none: the protocol says absent, never `{}`.
    authorEnvelope: jsonb('author_envelope'),
    adminEnvelopes: jsonb('admin_envelopes').notNull().default([]),
    encryptedFields: text('encrypted_fields'),
    fieldEnvelopes: jsonb('field_envelopes'),
    replyCount: integer('reply_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [
    cryptoFormatCheck('notes', table.cryptoFormat),
    index('notes_hub_id_idx').on(table.hubId),
    index('notes_author_pubkey_idx').on(table.authorPubkey),
    index('notes_contact_hash_idx').on(table.contactHash),
    index('notes_created_at_idx').on(table.createdAt.desc()),
  ],
)

// ---------------------------------------------------------------------------
// note_replies
// ---------------------------------------------------------------------------

export const noteReplies = pgTable(
  'note_replies',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    noteId: text('note_id')
      .notNull()
      .references(() => notes.id, { onDelete: 'cascade' }),
    authorPubkey: text('author_pubkey').notNull(),
    encryptedContent: text('encrypted_content').notNull(),
    readerEnvelopes: jsonb('reader_envelopes').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [cryptoFormatCheck('note_replies', table.cryptoFormat), index('note_replies_note_id_idx').on(table.noteId)],
)

// ---------------------------------------------------------------------------
// bans
// ---------------------------------------------------------------------------

export const bans = pgTable(
  'bans',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    hubId: text('hub_id'),
    // The number's ban digest under its scope's key: RFC 9497 OPRF keyed by
    // DeriveKeyPair(BAN_HASH_KEY, hubId | 'platform') — see `banHash` (#2759). Rows exist
    // only for banned numbers; no digits of the number are stored beside it.
    phone: text('phone_hash').notNull(),
    // The admin's free-text note about the caller, sealed on the client to the hub's admin
    // readers (#2191): the ciphertext and the envelopes that open it, written and cleared
    // together. There is no plaintext `reason` column. A platform-wide ban (`hub_id IS NULL`)
    // has no reader set and carries no free text, so both stay NULL there.
    encryptedReason: text('encrypted_reason'),
    reasonEnvelopes: jsonb('reason_envelopes').$type<RecipientEnvelope[]>(),
    bannedBy: text('banned_by'),
    bannedAt: timestamp('banned_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [
    cryptoFormatCheck('bans', table.cryptoFormat),
    check('bans_reason_is_sealed', sql`(${table.encryptedReason} IS NULL) = (${table.reasonEnvelopes} IS NULL)`),
    check('bans_platform_has_no_reason', sql`${table.hubId} IS NOT NULL OR ${table.encryptedReason} IS NULL`),
    uniqueIndex('bans_hub_id_phone_hash_idx').on(table.hubId, table.phone),
    // Closes the dedup gap for platform-wide bans (#1144): in Postgres
    // NULL <> NULL for uniqueness purposes, so the composite index above
    // never fires for hub_id IS NULL rows — two platform-wide bans for the
    // same phone were never deduped at all. This partial index gives
    // platform bans their own uniqueness guarantee.
    uniqueIndex('bans_platform_phone_hash_idx')
      .on(table.phone)
      .where(sql`hub_id IS NULL`),
  ],
)

// ---------------------------------------------------------------------------
// ban_reentries
// ---------------------------------------------------------------------------

/**
 * A ban that no longer enforces and has to be entered again (#2829).
 *
 * A ban's digest is an OPRF output under a key only the server holds, and the server
 * never holds the number it digested, so when the digest scheme changes or the key is
 * replaced the old digests cannot be recomputed: nobody can carry the ban across. The row
 * is therefore MOVED here from `bans` — never left in `bans` as something that reads as
 * enforced and matches nothing — and the admin's ban list shows it until they re-enter the
 * number and dismiss it.
 *
 * Only the non-identifying context survives: when, by whom, the admin's note. The old
 * digest is dropped with the key it was made under (it is enumerable if the scheme was the
 * keyed-HMAC one), so this table can say nothing about which number the ban was for.
 * Scope is the same `hub_id` | NULL (platform) split as `bans`.
 */
export const banReentries = pgTable(
  'ban_reentries',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    hubId: text('hub_id'),
    // Still sealed to the hub's admin readers, exactly as it was on the ban (#2191).
    encryptedReason: text('encrypted_reason'),
    reasonEnvelopes: jsonb('reason_envelopes').$type<RecipientEnvelope[]>(),
    bannedBy: text('banned_by'),
    bannedAt: timestamp('banned_at', { withTimezone: true }).notNull(),
    // Why the ban stopped enforcing: 'digest-scheme' (the digest function changed) or
    // 'key-replaced' (BAN_HASH_KEY is not the key the ban was digested under).
    cause: text('cause').notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The format of the ban's sealed reason, carried over from the ban as it retires.
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [
    cryptoFormatCheck('ban_reentries', table.cryptoFormat),
    index('ban_reentries_hub_id_idx').on(table.hubId),
    check('ban_reentries_reason_is_sealed', sql`(${table.encryptedReason} IS NULL) = (${table.reasonEnvelopes} IS NULL)`),
    check('ban_reentries_platform_has_no_reason', sql`${table.hubId} IS NOT NULL OR ${table.encryptedReason} IS NULL`),
  ],
)

// ---------------------------------------------------------------------------
// ban_key_check
// ---------------------------------------------------------------------------

/**
 * The fingerprint of the BAN_HASH_KEY the stored ban digests were made under (#2829).
 * One row (`id = 'ban'`). The server compares it with the key it was handed at every boot,
 * so a key that was lost and regenerated, or restored from the wrong backup, is caught
 * instead of quietly matching no ban. The fingerprint is a public OPRF output of a fixed
 * string under a key derived for this one purpose; it reveals nothing about the key or any
 * ban.
 */
export const banKeyCheck = pgTable('ban_key_check', {
  id: text('id').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
})

// ---------------------------------------------------------------------------
// server_secret_checks
// ---------------------------------------------------------------------------

/**
 * A fingerprint of each server secret this database's data was made under (#2176), one row per
 * secret (`secret` is its variable name), written at boot by `recordServerSecrets`. The disaster
 * recovery drill compares the backed-up secrets with it: without a record, a config backup
 * holding the wrong HMAC_SECRET is only found out in a real disaster.
 *
 * `fingerprint` is replaced only when the operator acknowledges the change. Until then
 * `unacknowledged_fingerprint` holds the one the server last ran with, and the drill fails.
 */
export const serverSecretChecks = pgTable('server_secret_checks', {
  secret: text('secret').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  unacknowledgedFingerprint: text('unacknowledged_fingerprint'),
  recordedAt: timestamp('recorded_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
})

// ---------------------------------------------------------------------------
// contact_metadata
// ---------------------------------------------------------------------------

export const contactMetadata = pgTable(
  'contact_metadata',
  {
    contactHash: text('contact_hash').notNull(),
    // The hub of the notes this row counts (#2459) — the contact hash is
    // per-hub, so a row without one counts nobody's notes.
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    firstSeen: timestamp('first_seen', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeen: timestamp('last_seen', { withTimezone: true })
      .notNull()
      .defaultNow(),
    noteCount: integer('note_count').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.contactHash, table.hubId] }),
  ],
)

// ---------------------------------------------------------------------------
// audit_log
// ---------------------------------------------------------------------------

export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    hubId: text('hub_id'),
    // Append order within a chain (#1175), assigned by AuditService.log() as
    // the locked tip's seq + 1 under the per-chain advisory lock — the lock's
    // output, not a second source of truth. created_at no longer carries
    // ordering, so it records when the event happened and nothing else. The
    // DEFAULT exists only so a previous release's INSERT (which does not name
    // seq) still succeeds against this schema during a rolling upgrade: it
    // issues values far above any per-chain counter, so such a row can
    // neither collide with nor sort before a real append; once a chain's tip
    // is in that space, log() draws from the same sequence (#2634), so the
    // two writers never issue the same value.
    seq: bigint('seq', { mode: 'number' })
      .notNull()
      .default(sql`nextval('audit_log_seq_default_seq')`),
    action: text('action').notNull(),
    actorPubkey: text('actor_pubkey').notNull(),
    details: jsonb('details'),
    previousEntryHash: text('previous_entry_hash'),
    entryHash: text('entry_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
  },
  (table) => [
    index('audit_log_hub_id_created_at_idx').on(
      table.hubId,
      table.createdAt.desc(),
    ),
    index('audit_log_action_idx').on(table.action),
    // seq is unique per chain. As with bans below, Postgres treats NULL hub_id
    // as distinct in the composite index, so the platform chain gets its own
    // partial index.
    uniqueIndex('audit_log_hub_id_seq_idx').on(table.hubId, table.seq),
    uniqueIndex('audit_log_platform_seq_idx')
      .on(table.seq)
      .where(sql`hub_id IS NULL`),
  ],
)

// ---------------------------------------------------------------------------
// audit_chain_heads
// ---------------------------------------------------------------------------

/**
 * The newest entry each audit chain has ever had, written in the same
 * transaction that appends it (and under the same per-chain lock).
 *
 * `audit_log` alone cannot say that a chain once had entries: an emptied chain
 * is indistinguishable from a new one, and the next append would start again at
 * seq 1 with no predecessor (#3363). This row is that memory. `log()` refuses
 * to append to a chain that is empty, or whose tip is older than this head,
 * where this row says otherwise. Retention never deletes the tip, so for a
 * running system the two never disagree; only tampering or a lost tip does.
 *
 * `chain_key` is the hub id, or ':platform' for the hub-less chain. The leading
 * colon cannot occur in a client-minted hub id.
 */
export const auditChainHeads = pgTable('audit_chain_heads', {
  chainKey: text('chain_key').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  entryHash: text('entry_hash').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
