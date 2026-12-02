/**
 * Hub authority chain storage (#2963; wire spec §5.1).
 *
 * One append-only chain per hub. The server stores and serves links; it can
 * never forge one, because every client verifies the chain itself through
 * packages/crypto `hub_chain`. Every link is validated through `ffi_hub_chain`
 * before it is stored, which keeps garbage out but is never trusted by a client.
 *
 * `link_json` holds the whole link as served (`hubChainLinkSchema`). The
 * verifier re-canonicalises from the parsed value (D10), so jsonb's key
 * reordering and whitespace normalisation do not change any hash.
 */
import { sql } from 'drizzle-orm'
import { check, foreignKey, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { jsonb } from '../bun-jsonb'
import { hubs } from './settings'
import { users } from './users'

export const hubChainLinks = pgTable(
  'hub_chain_links',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    /** 1-based; the primary key is the UNIQUE(hub_id, seq) the append's compare-and-set relies on. */
    seq: integer('seq').notNull(),
    /** `null` only at seq 1. */
    prevHash: text('prev_hash'),
    entryHash: text('entry_hash').notNull(),
    linkJson: jsonb('link_json').notNull(),
    appendedAt: timestamp('appended_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.hubId, table.seq] }),
    check('hub_chain_links_seq_positive', sql`${table.seq} >= 1`),
    check(
      'hub_chain_links_prev_hash_at_genesis',
      sql`(${table.seq} = 1) = (${table.prevHash} IS NULL)`,
    ),
  ],
)

/**
 * Members who redeemed an invite and wait for an admin device to sign their
 * `role_grant`s (#3133, wire spec §5.7 "The invite anchor"). A pending member
 * holds no chain-derived permission and no `hub_roles` entry; they may read
 * the hub chain and verify it against `anchor`, the inviter's verified head
 * recorded with the invite. The row is removed once the chain grants them
 * every bundle in `bundles`.
 */
export const hubPendingMembers = pgTable(
  'hub_pending_members',
  {
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    pubkey: text('pubkey')
      .notNull()
      .references(() => users.pubkey, { onDelete: 'cascade' }),
    /** The bundles the inviter chose: the role_grants an admin device signs. */
    bundles: text('bundles').array().notNull(),
    invitedBy: text('invited_by'),
    anchorSeq: integer('anchor_seq').notNull(),
    anchorHash: text('anchor_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.hubId, table.pubkey] })],
)


/**
 * The inviter-signed records behind a pending member (#3142, wire spec §5.7):
 * one per invite they redeemed into the hub. An admin device verifies each
 * against the chain and signs a member in only for the bundles a valid record
 * names, so a server can neither fabricate a pending member nor widen one's
 * bundles. The server's `hub_pending_members.bundles` is its own union of
 * these and advisory.
 */
export const hubPendingInvites = pgTable(
  'hub_pending_invites',
  {
    hubId: text('hub_id').notNull(),
    pubkey: text('pubkey').notNull(),
    /** `SignedHubInvite.inviteCodeHash`: names the invite without disclosing its bearer code. */
    inviteCodeHash: text('invite_code_hash').notNull(),
    /** The record as the inviter's device signed it (`signedHubInviteSchema`). */
    record: jsonb('record').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.hubId, table.inviteCodeHash] }),
    foreignKey({
      columns: [table.hubId, table.pubkey],
      foreignColumns: [hubPendingMembers.hubId, hubPendingMembers.pubkey],
    }).onDelete('cascade'),
  ],
)
