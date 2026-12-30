/**
 * Format-2 key material (#2961; wire spec 2026-11-24-encryption-v2-wire-format
 * §2.7–§2.9). The server stores and serves these rows; it can read none of
 * them, and every client verifies them through packages/crypto.
 *
 * - `group_grants` (§2.8): an epoch secret wrapped to one recipient key. The
 *   grant route refuses a grant that fails checks 1–3 against the hub chain
 *   (`ffi_v2` `verifyGrant`); clients run all four.
 * - `sealed_document_headers` (§2.7): one header per (document, tier,
 *   recipient). The write guard reads only its clear columns. No header
 *   outlives its document: every document delete removes them, and hub
 *   shredding removes them with the hub.
 * - `index_key_wraps` (§2.9): an index key wrapped once per epoch.
 * - `thread_key_generations` (§2.7): a conversation's thread-key generation
 *   records with their sealed secrets; `(thread_id, gen)` is the
 *   compare-and-set a racing mint loses with a 409.
 */
import { sql } from 'drizzle-orm'
import { bigint, check, index, integer, pgTable, primaryKey, smallint, text, timestamp } from 'drizzle-orm/pg-core'
import { jsonb } from '../bun-jsonb'
import { CRYPTO_FORMAT_V2, cryptoFormatCheck, cryptoFormatColumn } from '../crypto-format'
import { conversations, messages } from './conversations'
import { hubs } from './settings'

export const groupGrants = pgTable(
  'group_grants',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    /** 16 bytes, lowercase hex: the chain's `group_epoch.group`. */
    groupId: text('group_id').notNull(),
    epoch: integer('epoch').notNull(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
    /** 1 device, 2 PUK, 3 escrow. */
    rkind: smallint('rkind').notNull(),
    /** `hex(H(rkey))`; the key itself is resolved from the chain. */
    rkeyId: text('rkey_id').notNull(),
    /** The recipient's user pubkey; empty for an escrow grant. */
    ownerUser: text('owner_user').notNull(),
    pukGeneration: integer('puk_generation').notNull().default(0),
    enc: text('enc').notNull(),
    ct: text('ct').notNull(),
    granterUser: text('granter_user').notNull(),
    granterDevice: text('granter_device').notNull(),
    granterHeadSeq: integer('granter_head_seq').notNull(),
    granterHeadHash: text('granter_head_hash').notNull(),
    /** The granter's user-chain head at signing (§2.8 check 3 judges the device there). */
    granterUserHeadSeq: integer('granter_user_head_seq').notNull(),
    granterUserHeadHash: text('granter_user_head_hash').notNull(),
    sig: text('sig').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.hubId, table.groupId, table.epoch, table.rkeyId] }),
    cryptoFormatCheck('group_grants', table.cryptoFormat),
    check('group_grants_rkind_known', sql`${table.rkind} IN (1, 2, 3)`),
    check('group_grants_epoch_positive', sql`${table.epoch} >= 1`),
    index('group_grants_owner_idx').on(table.hubId, table.ownerUser),
  ],
)

export const sealedDocumentHeaders = pgTable(
  'sealed_document_headers',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    docId: text('doc_id').notNull(),
    /** The document's type and definition version: with `doc_id` and the hub, what the content AAD binds — a re-wrap rebuilds the header AAD from them. */
    typeRef: text('type_ref').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    /** The crate's closed tier enum (summary 1 … export 7). */
    tier: smallint('tier').notNull(),
    /** 1 group epoch, 2 thread key. */
    hk: smallint('hk').notNull(),
    /** 16 bytes hex: a group id or a thread rid. */
    rid: text('rid').notNull(),
    epoch: integer('epoch').notNull(),
    headSeq: bigint('head_seq', { mode: 'number' }).notNull(),
    headHash: text('head_hash').notNull(),
    enc: text('enc').notNull(),
    ct: text('ct').notNull(),
    /**
     * The commitment of the tier's blob (#3674), which the blob's own table holds: served with a re-wrap work
     * item, so the device's crate refuses a header that wraps another key. The same on every header of a tier.
     */
    dekCommit: text('dek_commit').notNull(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
  },
  (table) => [
    /**
     * A document is `(hub, type, doc)`, the same triple its content AAD binds.
     * A bare `doc_id` is not unique: tag, team and role ids are client-chosen
     * and each is unique only in its own table, so a header keyed by id alone
     * let one document's write replace — and its delete destroy — another
     * document's headers, leaving that document's blob unopenable for good.
     */
    primaryKey({ columns: [table.hubId, table.typeRef, table.docId, table.tier, table.hk, table.rid] }),
    cryptoFormatCheck('sealed_document_headers', table.cryptoFormat),
    check('sealed_document_headers_hk_known', sql`${table.hk} IN (1, 2)`),
    check('sealed_document_headers_tier_known', sql`${table.tier} BETWEEN 1 AND 8`),
    /** The re-wrap job walks every header of a (group, epoch). */
    index('sealed_document_headers_recipient_idx').on(table.hubId, table.rid, table.epoch),
  ],
)

export const indexKeyWraps = pgTable(
  'index_key_wraps',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    groupId: text('group_id').notNull(),
    version: integer('version').notNull(),
    epoch: integer('epoch').notNull(),
    enc: text('enc').notNull(),
    ct: text('ct').notNull(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
  },
  (table) => [
    primaryKey({ columns: [table.hubId, table.groupId, table.version, table.epoch] }),
    cryptoFormatCheck('index_key_wraps', table.cryptoFormat),
  ],
)

export const threadKeyGenerations = pgTable(
  'thread_key_generations',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    /** The conversation (or call) document id. */
    threadId: text('thread_id').notNull(),
    gen: integer('gen').notNull(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V2),
    pk: text('pk').notNull(),
    /** `null` only for the server-minted generation 1 — as are the heads and `sig`. */
    signer: text('signer'),
    signerUser: text('signer_user'),
    /** The hub-chain head the signer minted at: its permission is judged there. */
    headSeq: integer('head_seq'),
    headHash: text('head_hash'),
    /** The signer's user-chain head at signing: its device is judged there. */
    signerUserHeadSeq: integer('signer_user_head_seq'),
    signerUserHeadHash: text('signer_user_head_hash'),
    /**
     * The signed reader set (#4035): the group ids the `thread_key` tier is
     * sealed to, sorted ascending, inside the signature. `null` only for
     * generation 1.
     */
    readers: jsonb('readers').$type<string[]>(),
    sig: text('sig'),
    /** The `thread_key` tier: its blob and headers, as the crate seals them. */
    sealed: jsonb('sealed').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.gen] }),
    cryptoFormatCheck('thread_key_generations', table.cryptoFormat),
    check('thread_key_generations_gen_positive', sql`${table.gen} >= 1`),
    check(
      'thread_key_generations_signed_after_1',
      sql`(${table.gen} = 1) OR (${table.signer} IS NOT NULL AND ${table.signerUser} IS NOT NULL AND ${table.sig} IS NOT NULL AND ${table.headSeq} IS NOT NULL AND ${table.headHash} IS NOT NULL AND ${table.signerUserHeadSeq} IS NOT NULL AND ${table.signerUserHeadHash} IS NOT NULL AND ${table.readers} IS NOT NULL)`,
    ),
    index('thread_key_generations_hub_idx').on(table.hubId),
  ],
)

/**
 * A thread tier's `admin` header written by a device without
 * `hubs:manage-members` (the mirror of ruling 4, #3716). The server cannot
 * tell whether such a header wraps the tier's DEK, so it stays provisional
 * until a role manager reading the tier writes its own in its place; while
 * it stands, it never blocks that repair (#4034 review F4). One per tier:
 * a tier has one `admin` header. Ids and an epoch only, no content.
 */
export const provisionalAdminHeaders = pgTable(
  'provisional_admin_headers',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    /** `message` or `generation` (the header source). */
    source: text('source').notNull(),
    /** The message id, or the thread id for a generation. */
    docId: text('doc_id').notNull(),
    /** A generation's number; 0 for a message. */
    gen: integer('gen').notNull(),
    rid: text('rid').notNull(),
    epoch: integer('epoch').notNull(),
    /** The thread the tier belongs to: the row goes with its conversation (retention, deletion). */
    threadId: text('thread_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    /** A message tier's message: the row goes with it. */
    messageId: text('message_id').references(() => messages.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.hubId, table.source, table.docId, table.gen] }),
    check('provisional_admin_headers_source_known', sql`${table.source} IN ('message', 'generation')`),
    check('provisional_admin_headers_message_named', sql`(${table.source} = 'message') = (${table.messageId} IS NOT NULL)`),
    index('provisional_admin_headers_thread_idx').on(table.threadId),
  ],
)
