/**
 * The lifetime of every table the server holds (spec 2026-11-25-v2-retention-and-
 * deletion R2, issue #2186).
 *
 * Retention used to be a list of four tables a hub's admin had to opt into, and
 * everything not on it was kept until a hub was shredded. This module is the
 * inverse: a table has no place in the schema until it says how long it lives.
 * `apps/worker/__tests__/unit/retention-coverage.test.ts` enumerates the Drizzle
 * schema and fails for any table missing here, so a new table cannot arrive
 * without a lifetime (#2186's "this is how a new table stops arriving without
 * one").
 *
 * A table's lifetime is exactly one of:
 *   - `category`: purged by the daily retention job at the hub's chosen window,
 *     inside the platform's [floor, maximum] (retention-limits.ts). The purge
 *     handler for that category must name the table (`RETENTION_PURGE_TABLES`),
 *     and the coverage test checks that it does.
 *   - `child`:    has no clock of its own. Deleted with the parent row it names,
 *     by foreign-key cascade or by the parent's purge step. A child never
 *     outlives its parent.
 *   - `ttl`:      bounded by its own sweeper or expiry. `by` names where.
 *   - `owned`:    configuration or key material that lives exactly as long as
 *     the hub, user or platform that owns it, and is removed by that owner's
 *     deletion (spec §5.1: the hub shred / purge, the user erasure cascade).
 *     It holds no caller metadata that accumulates with time.
 */
import type { RetentionCategory } from '@protocol/schemas/retention'

export type Lifetime =
  | { kind: 'category'; category: RetentionCategory }
  | { kind: 'child'; of: string | readonly string[] }
  | { kind: 'ttl'; by: string }
  | { kind: 'owned'; by: 'hub' | 'user' | 'platform' }

const category = (c: RetentionCategory): Lifetime => ({ kind: 'category', category: c })
const child = (...of: [string, ...string[]]): Lifetime => ({ kind: 'child', of })
const ttl = (by: string): Lifetime => ({ kind: 'ttl', by })
const owned = (by: 'hub' | 'user' | 'platform'): Lifetime => ({ kind: 'owned', by })

export const TABLE_LIFETIMES: Record<string, Lifetime> = {
  // --- calls ---------------------------------------------------------------
  call_records: category('call_records'),
  call_tokens: category('call_records'),
  provider_recordings: child('call_records'),
  active_calls: ttl('calls service: deleted when the call ends or is answered'),

  // --- notes ---------------------------------------------------------------
  notes: category('notes'),
  note_replies: child('notes'),

  // --- conversations (the whole skeleton goes together) ---------------------
  conversations: category('messages'),
  messages: child('conversations'),
  contact_identifiers: child('conversations'),
  files: child('conversations', 'case_records'),
  // v2 files (#3245): the row goes with the parent it names — an entity-field
  // file has no parent row and goes with the hub, whose cascade reaches it —
  // and the segment hashes go with the row. A `pending` upload is also collected
  // 24h after it was started (SealedFilesService.collect), which shortens this
  // lifetime, never extends it.
  sealed_files: child('conversations', 'case_records'),
  sealed_file_segments: child('sealed_files'),
  signal_message_queue: ttl('signal queue drain: expires undelivered messages (#1845)'),
  // No foreign key to its conversation: `ConversationsService.delete` and the
  // messages purge delete them by name; a hub purge cascades them from `hubs`.
  thread_key_generations: child('conversations'),
  provisional_admin_headers: child('conversations'),

  // --- audit ---------------------------------------------------------------
  audit_log: category('audit_log'),
  // One row per chain naming the tip it last had (#3363). Not a clock of its own: the
  // purge never deletes the tip, so the head it holds stays true as the chain is purged.
  audit_chain_heads: child('audit_log'),
  audit_user_keys: owned('user'),
  // The keyed hash an account-deleting erasure leaves in place of the user row, so the
  // erased check still answers "erased" (#3672). Never purged: forgetting it re-opens the hole.
  erased_actors: owned('platform'),

  // --- records -------------------------------------------------------------
  case_records: category('records'),
  events: category('records'),
  contacts: category('records'),
  case_contacts: child('case_records', 'contacts'),
  case_events: child('case_records', 'events'),
  case_interactions: child('case_records'),
  evidence: child('case_records'),
  custody_entries: child('evidence'),
  report_cases: child('case_records'),
  report_events: child('case_records'),
  contact_relationships: child('contacts'),
  contact_team_assignments: child('contacts'),
  group_members: child('contacts', 'affinity_groups'),
  affinity_groups: owned('hub'),
  contact_metadata: owned('hub'),

  // --- identities ----------------------------------------------------------
  signal_identities: category('identities'),
  subscribers: category('identities'),
  blast_deliveries: child('blasts', 'subscribers'),
  user_signal_contacts: owned('user'),
  // An opaque hash the notifier still has to delete, for a contact row that is already gone (#2137).
  signal_contact_unregistrations: ttl('periodic cleanup: deleted once the notifier has deleted the identifier'),
  messaging_suppressions: owned('platform'),
  messaging_suppression_identifiers: child('messaging_suppressions'),

  // --- bans ----------------------------------------------------------------
  bans: category('bans'),
  ban_reentries: child('bans'),
  ban_key_check: owned('platform'),

  // --- server secrets ------------------------------------------------------
  server_secret_checks: owned('platform'),

  // --- broadcasts ----------------------------------------------------------
  blasts: category('broadcasts'),
  blast_settings: owned('hub'),

  // --- security ------------------------------------------------------------
  security_events: category('security'),
  push_reminders_sent: category('security'),

  // --- devices -------------------------------------------------------------
  devices: category('devices'),
  device_verifications: owned('user'),
  device_key_claims: owned('user'),

  // --- scheduling ----------------------------------------------------------
  shift_join_requests: category('scheduling'),
  user_availability_blocks: category('scheduling'),
  shift_overrides: category('scheduling'),
  shifts: owned('hub'),
  active_shifts: ttl('active-shift reaper worker: closes a shift whose heartbeat stopped'),
  ring_groups: owned('hub'),
  ring_group_members: child('ring_groups'),

  // --- bounded by their own expiry -----------------------------------------
  sessions: ttl('identity service: expires_at; deleted on logout and by the auth-expiry sweep'),
  webauthn_challenges: ttl('identity service: single-use; deleted on use and by the auth-expiry sweep'),
  provision_rooms: ttl('identity service: deleted on use and by the auth-expiry sweep'),
  invite_codes: ttl('identity service: 24h after use, 7 days to expiry'),
  auth_nonces: ttl('identity service: auth-nonce expiry sweep'),
  webhook_nonces: ttl('webhook replay guard: expires_at'),
  oauth_states: ttl('provider-setup: single-use, expires_at'),
  rate_limits: ttl('ttl-cleanup service: rate-limit window'),
  api_rate_limits: ttl('rate-limits service: window expiry'),
  captchas: ttl('ttl-cleanup service: captcha challenge TTL'),
  call_hubs: ttl('stale-call reaper worker: CallsService.purgeExpiredCallHubs'),
  firehose_message_buffer: ttl('firehose service: buffer_ttl_days (default 7)'),
  event_outbox: ttl('event outbox: published rows are pruned (lib/event-outbox.ts)'),
  mls_pending_messages: ttl('crypto-keys service: fetch-and-delete on delivery'),
  recovery_liveness_challenges: ttl('recovery-group service: challenge expiry'),
  // Written by the `sealed_files_tombstone` trigger on EVERY delete of a file
  // row, the hub row's cascade included: it names the object-storage prefix a
  // cascade cannot delete. It has no foreign key on purpose — it outlives the
  // hub until the collector has deleted the prefix and listed it empty (F7).
  sealed_file_tombstones: ttl('sealed-files collector (SealedFilesService.collect): deletes the tombstoned prefix, lists it empty, then removes the row'),

  // --- owned: configuration and key material --------------------------------
  hubs: owned('hub'),
  hub_settings: owned('hub'),
  // Format-2 key material (#2961): every row is hub-scoped and cascades from `hubs`. A grant
  // is also deleted when its recipient is erased (erasure.ts). A document's headers go with
  // the document where its service deletes it (tags, teams, hub roles); the rest go with
  // the hub.
  group_grants: owned('hub'),
  index_key_wraps: owned('hub'),
  sealed_document_headers: owned('hub'),
  hub_chain_links: owned('hub'),
  hub_incidents: owned('hub'),
  // Instance routing records: a deleted hub releases them, unassigned, rather than
  // taking them with it (#4013).
  hub_numbers: owned('platform'),
  channel_assignments: owned('platform'),
  hub_onboarding_state: owned('hub'),
  hub_pending_members: owned('hub'),
  // The inviter-signed records behind a pending member (#3142): FK-cascaded from
  // hub_pending_members, so they go when the member is signed in, the user is
  // deleted, or the hub is purged.
  hub_pending_invites: child('hub_pending_members'),
  hub_recovery_groups: owned('hub'),
  hub_recovery_group_shares: child('hub_recovery_groups'),
  hub_storage_credentials: owned('hub'),
  hub_storage_settings: owned('hub'),
  recovery_sessions: owned('hub'),
  recovery_session_contributions: child('recovery_sessions'),
  user_recovery_envelopes: owned('hub'),
  roles: owned('hub'),
  tags: owned('hub'),
  teams: owned('hub'),
  team_members: child('teams'),
  a2p_registrations: owned('hub'),
  provider_configs: owned('hub'),
  signal_registrations: owned('hub'),
  firehose_connections: owned('hub'),
  firehose_notification_optouts: child('firehose_connections'),
  firehose_window_keys: child('firehose_connections'),
  ivr_audio: owned('hub'),
  case_number_sequences: owned('hub'),
  custom_field_definitions: owned('hub'),
  entity_type_definitions: owned('hub'),
  relationship_type_definitions: owned('hub'),
  report_type_definitions: owned('hub'),
  entity_type_templates: owned('platform'),
  erasure_config: owned('hub'),
  erasure_requests: owned('hub'),
  envelope_revocation_jobs: owned('hub'),
  retention_settings: owned('hub'),
  deletion_pending: owned('platform'),
  users: owned('user'),
  webauthn_credentials: owned('user'),
  puk_envelopes: owned('user'),
  sigchain_links: owned('user'),
  user_security_prefs: owned('user'),
  setup_progress: owned('user'),
  user_role_envelopes: owned('user'),
  system_settings: owned('platform'),
  retention_platform_floors: owned('platform'),
  provider_templates: owned('platform'),
  scheduled_tasks: owned('platform'),
}
