/**
 * The complete shred set for a hub — spec §4 of
 * docs/superpowers/specs/2026-10-03-hub-deletion-crypto-shred-design.md.
 *
 * Declaration only: no statement is built here. Every entry is confined to one
 * hub by construction, because `HubScope` admits exactly two shapes and the
 * executor can build nothing else from it. That is what makes "a shred of hub A
 * cannot reach hub B" a property of the data rather than a reviewer's
 * attention: a user belongs to many hubs and their PUK is shared across all of
 * them, so a single statement that forgets its hub predicate would lock that
 * user out of every other hub they serve.
 */

/** How a table's rows are attributed to one hub. There is no third shape. */
export type HubScope =
  /** The table has its own hub column. */
  | { via: 'hub-id'; column?: string }
  /** The table is reached through a parent that has one. */
  | { via: 'parent'; fk: string; parentTable: string; parentKey?: string }

/** The two values that destroy an envelope column, and nothing else. */
export type EnvelopeClearValue = "'[]'::jsonb" | 'NULL'

export type HubShredTarget =
  /**
   * Destroy the wraps, keep the row and its ciphertext. The content key becomes
   * unrecoverable by anyone, us included, while the row stays available to the
   * audit chain and to anything that counts records.
   */
  | {
      kind: 'clear-envelopes'
      table: string
      /** column → the value that destroys it. */
      columns: Record<string, EnvelopeClearValue>
      scope: HubScope
    }
  /** The sealing key is global, or the row *is* the key material: delete it. */
  | { kind: 'delete-rows'; table: string; scope: HubScope }
  /** audit_log: null the content, keep every hash. Handled specially. */
  | { kind: 'audit-shred' }

const BY_HUB: HubScope = { via: 'hub-id' }
const VIA_CONVERSATION: HubScope = { via: 'parent', fk: 'conversation_id', parentTable: 'conversations' }
const VIA_CASE: HubScope = { via: 'parent', fk: 'case_id', parentTable: 'case_records' }

/**
 * User- and platform-scoped tables. A hub shred must never name one.
 *
 * `roles` holds the deployment-wide roles every hub assigns, beside the roles a
 * hub owns (`hub_id`, #2780). A hub's own roles need no target: their names are
 * sealed to the hub's `members` group, so Class A leaves them unreadable, and
 * deleting the hub row cascades them away. The deployment-wide rows a shred
 * must not touch.
 *
 * `puk_envelopes` is keyed (user_pubkey, device_id) and `user_role_envelopes`
 * (user_pubkey, role_id) with `role_id` usually a deployment-wide role — neither has a hub column, so
 * deleting either to shred hub A would lock the same user out of hub B. They
 * are correctly destroyed by *user* erasure, which is a different scope with a
 * different subject. `entity_type_templates` is excluded for a different
 * reason: it is documented as hub-key-sealed but has no hub_id, so which hub's
 * key wrapped it cannot be determined from the schema.
 *
 * `messaging_suppression_identifiers` belongs to the deployment-wide opt-out
 * record: a person who sent STOP to the shared sender identity stays opted out of
 * every hub, so shredding the hub whose webhook happened to receive the STOP must
 * not delete it — that would hand consent back to someone who withdrew it. It
 * holds keyed hashes only. Its parent, `messaging_suppressions`, is a shred target
 * for its hub provenance only (see below), never deleted.
 */
export const CROSS_HUB_TABLES = [
  'audit_user_keys',
  'devices',
  'entity_type_templates',
  'erased_actors',
  'messaging_suppression_identifiers',
  'provision_rooms',
  'puk_envelopes',
  'roles',
  'sessions',
  'sigchain_links',
  'user_role_envelopes',
  'user_signal_contacts',
  'users',
  'webauthn_credentials',
] as const

/** The hub's format-2 key material: Class A, which no shred may leave a row of. */
export const HUB_KEY_MATERIAL_TABLES = [
  'sealed_document_headers',
  'group_grants',
  'index_key_wraps',
  'thread_key_generations',
] as const

/**
 * Order matters for deletes: children before parents, so no statement is
 * refused by a foreign key that a later statement would have cleared.
 *
 * Every target also takes a guard trigger in a migration, so a write that races
 * the shred cannot undo it; `hub-shred-write-guard.test.ts` fails without one.
 */
export const HUB_SHRED_TARGETS: readonly HubShredTarget[] = [
  // --- Class A: the hub's format-2 key material (#2961) -------------------
  // Every format-2 document's DEK is wrapped only in its headers, and the
  // server holds an epoch or thread secret only as a wrap, in a grant or a
  // thread-key generation. Destroying them is the shred — each sealed blob
  // stays, with nothing stored that opens it. Messages keep their headers on
  // their own rows, so those are cleared with Class B below. The hub's chain
  // stays (public keys and signatures only), and a request that reaches a
  // shredded hub is refused any new grant, header or generation
  // (`GroupKeysService.chainInput`), so nothing can be re-granted.
  //
  // Class A is what covers the hub vocabulary sealed to `members` (tags,
  // teams, hub-owned roles): their blobs stay on their rows, unreadable once
  // their headers are gone. ring_groups.encrypted_name and
  // shifts.encrypted_name are NOT covered this way today — they hold raw
  // plaintext (#1506) and survive a shred legibly. When they are sealed to
  // `members`, Class A covers them with no change to this list; until then
  // their names remain readable after a shred, and any "what does a shred
  // destroy" analysis must say so.
  ...HUB_KEY_MATERIAL_TABLES.map(table => ({ kind: 'delete-rows' as const, table, scope: BY_HUB })),
  // Which thread tiers' admin headers are unchecked (#3716): ids and an epoch
  // only, gone with the headers they describe.
  { kind: 'delete-rows', table: 'provisional_admin_headers', scope: BY_HUB },

  // --- Class B: per-row recipient envelopes -------------------------------
  // There is no items_key table: each row's content key is HPKE-wrapped
  // directly to each reader's pubkey. These columns ARE the shred — destroying
  // the hub key alone leaves every note readable.
  {
    kind: 'clear-envelopes', table: 'notes', scope: BY_HUB,
    columns: {
      author_envelope: 'NULL',
      admin_envelopes: "'[]'::jsonb",
      field_envelopes: 'NULL',
    },
  },
  {
    kind: 'clear-envelopes', table: 'note_replies',
    scope: { via: 'parent', fk: 'note_id', parentTable: 'notes' },
    columns: { reader_envelopes: "'[]'::jsonb" },
  },
  // Call recordings and voicemail metadata; transcripts are stored as notes.
  {
    kind: 'clear-envelopes', table: 'call_records', scope: BY_HUB,
    columns: { admin_envelopes: "'[]'::jsonb" },
  },
  // A report's wraps are its envelopes (format 1); a thread message's are the
  // headers on its own row (format 2), which Class A's tables do not hold.
  {
    kind: 'clear-envelopes', table: 'messages', scope: VIA_CONVERSATION,
    columns: { reader_envelopes: "'[]'::jsonb", headers: "'[]'::jsonb" },
  },
  // The executor also deletes files/<id>/envelopes and files/<id>/metadata
  // from blob storage: stores written before #4151 hold a copy of these columns
  // there, so clearing the database alone would leave a fully usable wrap.
  //
  // BY_HUB, not via a parent: a file's own hub_id names its hub whatever its
  // parent is (#2462). Reached through conversations, the shred missed every
  // case-record and entity-field file.
  {
    kind: 'clear-envelopes', table: 'files', scope: BY_HUB,
    columns: { recipient_envelopes: "'[]'::jsonb", encrypted_metadata: "'[]'::jsonb" },
  },
  // v2 files (#3245): the row, and through its cascade the segment hashes. The
  // segment BLOBS are not rows: deleting the row leaves a tombstone naming them,
  // and once the shred has committed the executor deletes everything under
  // `hubs/<hub>/files/`, or leaves it to the tombstones' collector (F7). The
  // file's headers are in `sealed_document_headers`, a key-material table above.
  { kind: 'delete-rows', table: 'sealed_files', scope: BY_HUB },
  {
    kind: 'clear-envelopes', table: 'case_records', scope: BY_HUB,
    columns: {
      summary_envelopes: "'[]'::jsonb",
      field_envelopes: "'[]'::jsonb",
      pii_envelopes: "'[]'::jsonb",
    },
  },
  {
    kind: 'clear-envelopes', table: 'case_interactions', scope: VIA_CASE,
    columns: { content_envelopes: "'[]'::jsonb" },
  },
  {
    kind: 'clear-envelopes', table: 'evidence', scope: VIA_CASE,
    columns: { description_envelopes: "'[]'::jsonb" },
  },
  {
    kind: 'clear-envelopes', table: 'report_cases', scope: VIA_CASE,
    columns: { notes_envelopes: "'[]'::jsonb" },
  },
  {
    kind: 'clear-envelopes', table: 'events', scope: BY_HUB,
    columns: { detail_envelopes: "'[]'::jsonb" },
  },
  {
    kind: 'clear-envelopes', table: 'contacts', scope: BY_HUB,
    columns: { summary_envelopes: "'[]'::jsonb", pii_envelopes: "'[]'::jsonb" },
  },
  {
    kind: 'clear-envelopes', table: 'contact_relationships', scope: BY_HUB,
    columns: { notes_envelopes: "'[]'::jsonb" },
  },
  {
    kind: 'clear-envelopes', table: 'affinity_groups', scope: BY_HUB,
    columns: { detail_envelopes: "'[]'::jsonb" },
  },

  // --- Class C: server-sealed hub data ------------------------------------
  // The sealing key is the server's, shared across every hub, so destroying a
  // key cannot help: the row itself must go.
  // The reply address of a thread, sealed under the server's KEK rather than to a
  // reader. The column is NOT NULL, so clearing it was refused by the database on
  // every hub that had a conversation (#3666): the row goes.
  { kind: 'delete-rows', table: 'contact_identifiers', scope: VIA_CONVERSATION },
  { kind: 'delete-rows', table: 'hub_storage_credentials', scope: BY_HUB },
  { kind: 'delete-rows', table: 'provider_configs', scope: BY_HUB },
  { kind: 'delete-rows', table: 'signal_registrations', scope: BY_HUB },
  { kind: 'delete-rows', table: 'a2p_registrations', scope: BY_HUB },
  // The firehose agent's sealed key is the root above every per-window content
  // key, which in turn decrypts the message buffer. Children first.
  {
    kind: 'delete-rows', table: 'firehose_message_buffer',
    scope: { via: 'parent', fk: 'connection_id', parentTable: 'firehose_connections' },
  },
  {
    kind: 'delete-rows', table: 'firehose_window_keys',
    scope: { via: 'parent', fk: 'connection_id', parentTable: 'firehose_connections' },
  },
  { kind: 'delete-rows', table: 'firehose_connections', scope: BY_HUB },
  {
    kind: 'clear-envelopes', table: 'subscribers', scope: BY_HUB,
    columns: { encrypted_identifier: 'NULL' },
  },
  // An opt-out outlives the hub that received it (#2286): the row stays, so the
  // person stays unreachable from every other hub, but what ties it to this hub
  // — the hub id and the provider id of the STOP message — is cleared.
  {
    kind: 'clear-envelopes', table: 'messaging_suppressions',
    scope: { via: 'hub-id', column: 'source_hub_id' },
    columns: { source_hub_id: 'NULL', source_external_id: 'NULL' },
  },

  // --- Class D: key-recovery paths ----------------------------------------
  // Destroying Class A while leaving these behind is not a shred at all: a
  // threshold of share holders reconstructs the hub recovery secret.
  // Outstanding liveness challenges (#2782) — would cascade from the share rows,
  // listed so the inventory names every hub-scoped recovery table itself.
  { kind: 'delete-rows', table: 'recovery_liveness_challenges', scope: BY_HUB },
  { kind: 'delete-rows', table: 'hub_recovery_group_shares', scope: BY_HUB },
  { kind: 'delete-rows', table: 'hub_recovery_groups', scope: BY_HUB },
  { kind: 'delete-rows', table: 'user_recovery_envelopes', scope: BY_HUB },
  {
    kind: 'delete-rows', table: 'recovery_session_contributions',
    scope: { via: 'parent', fk: 'session_id', parentTable: 'recovery_sessions', parentKey: 'session_id' },
  },
  { kind: 'delete-rows', table: 'recovery_sessions', scope: BY_HUB },
  // MLS KeyPackages and Welcomes: epoch secrets derive the SFrame media keys
  // that encrypt voice. No SFrame key is stored, so this is the precursor.
  { kind: 'delete-rows', table: 'mls_pending_messages', scope: BY_HUB },

  // --- Class E: audit -----------------------------------------------------
  // Null the content, keep every hash. Never delete a row.
  { kind: 'audit-shred' },

  // --- Class F: hub bearer tokens -----------------------------------------
  { kind: 'delete-rows', table: 'call_tokens', scope: BY_HUB },
  // Handles of provider-held caller audio. The executor deletes the audio at
  // the provider BEFORE this transaction and refuses to shred if it cannot, so
  // by here every row is one the provider confirmed — this is the backstop.
  { kind: 'delete-rows', table: 'provider_recordings', scope: BY_HUB },
  { kind: 'delete-rows', table: 'invite_codes', scope: BY_HUB },
] as const
