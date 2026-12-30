/**
 * Erasure domain tables: erasure requests, erasure config,
 * envelope revocation jobs, audit user keys.
 */
import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'
import { hubs } from './settings'
import { jsonb } from '../bun-jsonb'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'

// ---------------------------------------------------------------------------
// erasure_requests
// ---------------------------------------------------------------------------

export const erasureRequests = pgTable(
  'erasure_requests',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /**
     * 'user' — a person's right to erasure. 'hub' — a hub crypto-shred.
     * Both destroy keys rather than rows, so they share this table and its
     * delay / cancellation / co-approval machinery rather than duplicating it.
     */
    scope: text('scope').notNull().default('user'),
    /** The subject when scope = 'user'. Null for a hub shred. */
    userId: text('user_id'),
    /** The subject when scope = 'hub'. Null for a person's erasure. */
    hubId: text('hub_id'),
    /**
     * The hub's status before the shred was scheduled, so a cancel inside the
     * window restores exactly what was there instead of assuming 'active'.
     * Null for scope = 'user'.
     */
    previousStatus: text('previous_status'),
    status: text('status').notNull().default('pending'),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    executeAt: timestamp('execute_at', { withTimezone: true }).notNull(),
    executedAt: timestamp('executed_at', { withTimezone: true }),
    justification: text('justification'),
    emergencyOverride: boolean('emergency_override').notNull().default(false),
    coApproverPubkey: text('co_approver_pubkey'),
    coApproverSignature: text('co_approver_signature'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    /**
     * Set when an erasure admin gave up on a `failed` request (#2347). The
     * request is then `abandoned`, not `completed`: `executed_at` stays NULL
     * (nothing was erased) and these three columns say who stopped it, when
     * and why — on the row itself, not only in the audit chain.
     */
    abandonedAt: timestamp('abandoned_at', { withTimezone: true }),
    abandonedBy: text('abandoned_by'),
    abandonJustification: text('abandon_justification'),
    /**
     * How many times a worker has claimed this request (`markExecuting`). A
     * retried request is claimed again, so attempt N's outcome entry in the
     * audit chain names N, and a retry's result is told apart from the first
     * attempt's (#3669).
     */
    attempts: integer('attempts').notNull().default(0),
    /**
     * The audit entry (`audit_log.id`) that records why the request is `failed`:
     * written on its own transaction after the attempt rolled back, and set in
     * the same one that marks the request failed, so a failed request names an
     * entry that exists. Cleared when the request is retried (#3669). No foreign
     * key: retention may purge an old entry, and that must not block the purge.
     */
    failureAuditEntryId: text('failure_audit_entry_id'),
  },
  (table) => [
    index('erasure_requests_user_id_idx').on(table.userId),
    index('erasure_requests_hub_id_idx').on(table.hubId),
    index('erasure_requests_status_idx').on(table.status),
    index('erasure_requests_execute_at_idx').on(table.executeAt),
    /**
     * Exactly one subject per request. Without this, `scope` is a label that
     * can disagree with the columns actually set — and a request that names
     * both a person and a hub has no defined meaning.
     */
    check(
      'erasure_requests_scope_subject',
      sql`(scope = 'user' AND user_id IS NOT NULL AND hub_id IS NULL)
       OR (scope = 'hub'  AND hub_id  IS NOT NULL AND user_id IS NULL)`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// erasure_config (per-hub, PK = hubId)
// ---------------------------------------------------------------------------

export const erasureConfig = pgTable('erasure_config', {
  hubId: text('hub_id').primaryKey().references(() => hubs.id, { onDelete: 'cascade' }),
  /** The delay before a person's erasure executes. */
  delayHours: integer('delay_hours').notNull().default(72),
  /**
   * The undo window before a hub crypto-shred executes. Separate from
   * delayHours — a hub is not a person — but subject to the same platform
   * floor and unlocked by the same co-approved emergency override.
   */
  hubShredDelayHours: integer('hub_shred_delay_hours').notNull().default(48),
  emergencyOverrideEnabled: boolean('emergency_override_enabled')
    .notNull()
    .default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedBy: text('updated_by').notNull(),
})

// ---------------------------------------------------------------------------
// envelope_revocation_jobs
//
// Envelope REVOCATION (#1527), never re-sealing. A job removes a departed
// member's wrapped-key entry from the jsonb envelope arrays so the server stops
// serving it. No ciphertext is re-sealed and no content key is rewrapped, so a
// wrap the member already copied stays valid — revocation closes future access
// through the server, it does not invalidate past copies.
// ---------------------------------------------------------------------------

export const envelopeRevocationJobs = pgTable(
  'envelope_revocation_jobs',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** 'user' — strip one departed member's envelopes. 'hub' — shred them all. */
    scope: text('scope').notNull().default('user'),
    /** The departed member when scope = 'user'. Null for a hub shred. */
    userId: text('user_id'),
    hubId: text('hub_id').notNull().references(() => hubs.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('queued'),
    totalEnvelopes: integer('total_envelopes').notNull().default(0),
    processedEnvelopes: integer('processed_envelopes').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * When a worker last picked this job up, and how often. The queue is taken
     * least-recently-attempted first, so a job that keeps failing goes to the
     * back instead of holding a batch slot every tick (#4121). `lastAttemptedAt`
     * is also the claim that keeps other instances off the job (#4207).
     */
    lastAttemptedAt: timestamp('last_attempted_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
  },
  (table) => [
    index('envelope_revocation_jobs_user_id_idx').on(table.userId),
    index('envelope_revocation_jobs_status_idx').on(table.status),
  ],
)

// ---------------------------------------------------------------------------
// audit_user_keys (per-user audit envelope key, HPKE-wrapped)
// ---------------------------------------------------------------------------

export const auditUserKeys = pgTable('audit_user_keys', {
  userPubkey: text('user_pubkey').primaryKey(),
  encryptedKey: text('encrypted_key').notNull(),
  adminEnvelopes: jsonb('admin_envelopes').notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [cryptoFormatCheck('audit_user_keys', table.cryptoFormat)])

// ---------------------------------------------------------------------------
// erased_actors (what outlives a deleted user row)
// ---------------------------------------------------------------------------

/**
 * One row per account whose erasure removed the `users` row (delete mode): the
 * keyed hash of its pubkey (`erasedActorMarker`, HMAC_SECRET), never the pubkey.
 *
 * "Is this actor erased?" used to be answered from the user row alone, so once
 * the row was deleted the person read as one who had never existed, and the next
 * audit append naming their pubkey minted them a new audit key and a new chain
 * of entries (#3672). The marker is what the erased check reads when no row is
 * left, so a missing row is "erased" or "unknown" and never "fine".
 * Written in the erasure's own transaction; never expires and never leaves.
 */
export const erasedActors = pgTable('erased_actors', {
  actorHash: text('actor_hash').primaryKey(),
  erasedAt: timestamp('erased_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('erased_actors_actor_hash_check', sql`${table.actorHash} ~ '^[0-9a-f]{64}$'`),
])
