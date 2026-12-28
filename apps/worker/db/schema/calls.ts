/**
 * Calls domain tables: the hub each inbound call was accepted for, active calls,
 * encrypted call history records, and single-use call tokens for secure
 * telephony callback resolution.
 */
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { jsonb } from '../bun-jsonb'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'
import { hubs } from './settings'

// ---------------------------------------------------------------------------
// call_hubs
// ---------------------------------------------------------------------------

/**
 * The hub an inbound call was accepted for, written by `/incoming` (#3362).
 *
 * A call has no `active_calls` row until it rings, so the language menu and the
 * CAPTCHA would otherwise have no record to check a webhook's `?hub=` against.
 * Short-lived: once a call rings it is on `active_calls` / `call_records`, and
 * the stale-call reaper deletes these rows. No caller data.
 */
export const callHubs = pgTable(
  'call_hubs',
  {
    callId: text('call_id').primaryKey(),
    hubId: text('hub_id')
      .notNull()
      .references(() => hubs.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('call_hubs_created_at_idx').on(table.createdAt)],
)

// ---------------------------------------------------------------------------
// active_calls
// ---------------------------------------------------------------------------

/** Who a ringing call actually rang (#1176) — recorded so "who was rung for
 * this call" survives the process that computed it. */
export interface CallRingSet {
  volunteers: string[]
  usedFallback: boolean
  recordedAt: string
}

export const activeCalls = pgTable(
  'active_calls',
  {
    callId: text('call_id').primaryKey(),
    // Our own name for this call outside our systems (#2374). `call_id` is the telephony
    // provider's identifier — a key into the provider's CDR, which holds the caller's number —
    // so it must never reach APNs or ntfy. This is random, unrelated to `call_id`, and
    // meaningless anywhere but here: the VoIP push carries it, and an authenticated client
    // resolves it back to the call through the calls API.
    // Nullable so the previous release, which inserts no ref, runs against this schema
    // (expand/contract); a call it created has no push ref and simply cannot be matched to a push.
    pushRef: text('push_ref').unique(),
    hubId: text('hub_id'),
    // The caller's number, sealed with SERVER_KEK and bound to `call_id`, held only so
    // the answering volunteer can ban a live caller without ever seeing the digits.
    // No hash of the number is kept. NULL once the call has ended or been archived.
    callerNumberSealed: text('caller_number_sealed'),
    answeredBy: text('answered_by'),
    status: text('status').notNull().default('ringing'),
    // #1176: the provider call SIDs of the ring legs dialled for this call, and
    // the volunteers it rang. Persisted (not process-local) so a winner on ANY
    // process cancels the losing legs — a restart or a second replica used to
    // empty the in-memory registry and leave the losers ringing out. Both are
    // transient: the row itself is deleted when the call ends. Nullable so the
    // previous release, which writes neither, runs against this schema.
    ringLegSids: text('ring_leg_sids').array(),
    ringSet: jsonb('ring_set').$type<CallRingSet>(),
    hasTranscription: boolean('has_transcription').default(false),
    hasVoicemail: boolean('has_voicemail').default(false),
    hasRecording: boolean('has_recording').default(false),
    recordingSid: text('recording_sid'),
    reportedBy: text('reported_by'),
    startedAt: timestamp('started_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    duration: integer('duration'),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [
    cryptoFormatCheck('active_calls', table.cryptoFormat),
    index('active_calls_hub_id_status_idx').on(table.hubId, table.status),
    index('active_calls_started_at_idx').on(table.startedAt.desc()),
  ],
)

// ---------------------------------------------------------------------------
// call_records
// ---------------------------------------------------------------------------

export const callRecords = pgTable(
  'call_records',
  {
    callId: text('call_id').primaryKey(),
    hubId: text('hub_id'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    duration: integer('duration'),
    answeredBy: text('answered_by'),
    /**
     * When `answered_by` picked up; NULL for a call nobody answered. The
     * volunteer access window (#1342) is measured from here, server-side, in
     * the same query as `answered_by = self`.
     */
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    status: text('status').notNull(),
    hasTranscription: boolean('has_transcription').default(false),
    hasVoicemail: boolean('has_voicemail').default(false),
    hasRecording: boolean('has_recording').default(false),
    recordingSid: text('recording_sid'),
    encryptedContent: text('encrypted_content').notNull(),
    adminEnvelopes: jsonb('admin_envelopes').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [
    cryptoFormatCheck('call_records', table.cryptoFormat),
    index('call_records_hub_id_idx').on(table.hubId),
    index('call_records_started_at_idx').on(table.startedAt.desc()),
    // Own call history (#1342): hub + answerer + answer time, newest first.
    index('call_records_hub_answered_by_answered_at_idx').on(table.hubId, table.answeredBy, table.answeredAt.desc()),
  ],
)

// ---------------------------------------------------------------------------
// call_tokens — CRIT-W2: Opaque single-use tokens replacing pubkey in callback URLs
// ---------------------------------------------------------------------------

export const callTokens = pgTable(
  'call_tokens',
  {
    token: text('token').primaryKey(),
    callSid: text('call_sid').notNull(),
    volunteerPubkey: text('volunteer_pubkey').notNull(),
    hubId: text('hub_id').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('call_tokens_call_sid_idx').on(table.callSid),
    index('call_tokens_created_at_idx').on(table.createdAt),
  ],
)

// ---------------------------------------------------------------------------
// provider_recordings — #2297: caller audio the telephony provider still holds
// ---------------------------------------------------------------------------

/**
 * One row per recording (or call log record, #2309) the provider holds for this
 * server, for as long as
 * the provider may still hold it. A row is deleted ONLY when the provider has
 * confirmed the deletion (`TelephonyAdapter.deleteRecording` resolved) — so the
 * table is the server's record of caller audio sitting outside the E2EE
 * boundary, and a refused deletion stays here, visible and retried, instead of
 * being forgotten.
 *
 * `recording_sid` is the adapter's handle from `parseRecordingWebhook`; it is
 * opaque here and only ever handed back to the same hub's adapter.
 *
 * A NULL `recording_sid` is UNADDRESSABLE residue (#2309 follow-up): the
 * provider reported a completed recording but its webhook carried no handle
 * this server could address a deletion by. The audio is at the provider and
 * nothing here can delete it, so the row is never resolved by a deletion — it
 * fails every one (retention purge keeps the call record, hub shred refuses)
 * and is reported by the recording-posture read-back as `addressable: false`.
 */
export const providerRecordings = pgTable(
  'provider_recordings',
  {
    id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
    hubId: text('hub_id').notNull().default(''),
    callId: text('call_id').notNull(),
    recordingSid: text('recording_sid'),
    /**
     * SHA-256 of the adapter's `providerAccountId()` when the recording was
     * made. Deletion goes only through an adapter for the SAME account — a
     * different account would answer 404 and read as "already deleted".
     */
    providerAccount: text('provider_account').notNull(),
    /**
     * 'voicemail' — deleted as soon as fetched; 'call' — opted-in call recording,
     * deleted once the server holds its own sealed copy (#2309); 'call-log' — the
     * provider's log record of one call leg, deleted once the call has ended.
     */
    kind: text('kind').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deleteAttempts: integer('delete_attempts').notNull().default(0),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (table) => [
    uniqueIndex('provider_recordings_hub_recording_idx').on(table.hubId, table.recordingSid),
    // NULL handles are distinct to the index above, so a redelivered webhook
    // would duplicate residue; one row per (hub, call, kind) is the dedupe key.
    uniqueIndex('provider_recordings_unaddressable_idx')
      .on(table.hubId, table.callId, table.kind)
      .where(sql`${table.recordingSid} IS NULL`),
    index('provider_recordings_call_idx').on(table.callId),
    index('provider_recordings_kind_created_idx').on(table.kind, table.createdAt),
  ],
)
