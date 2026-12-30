/**
 * Direct PostgreSQL query helpers for BDD step definitions (Epic 365).
 *
 * Bypasses the API to verify persisted state directly in the database.
 * Uses postgres.js (works in both Node.js/Playwright and Bun contexts).
 *
 * Column names use snake_case (matching PostgreSQL conventions).
 *
 * The connection is verified against the server under test on first use: these
 * helpers only mean anything if they query the SAME database the server writes
 * to. See assertSharedDatabase() below, and the rail in
 * tests/db-helpers-identity-rail.spec.ts.
 */
import { createDecipheriv, hkdfSync } from 'node:crypto'
import postgres from 'postgres'
import { assertSameDatabase } from './db-identity'
import { hexToBytes } from '@shared/encoding'
import { LABEL_AUDIT_DETAILS, LABEL_AUDIT_USER_KEY_SERVER_SEAL } from '@shared/crypto-labels'

/**
 * Resolve the test database URL.
 *
 * There is deliberately NO fallback. A default silently connected TestDB to the
 * shared dev database whenever DATABASE_URL was unset, while the server under
 * test could be pointed somewhere else entirely — both sides then "worked" and
 * asserted against different data. It was also redundant: scripts/dev-bun.sh
 * already exports DATABASE_URL with its own default, so the fallback never
 * helped local dev; it only fired when something had already gone wrong.
 */
function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error(
      '[db-helpers] DATABASE_URL is required.\n' +
        'TestDB bypasses the API to assert persisted state, so it MUST query the same\n' +
        'database the server under test writes to. There is no default on purpose: a\n' +
        'fallback would connect TestDB to the shared dev database while the server used\n' +
        'another, and every direct-DB assertion would then pass or fail for reasons\n' +
        'unrelated to the code under test.\n' +
        'Export DATABASE_URL pointing at the server\'s database and re-run\n' +
        '(scripts/dev-bun.sh exports one for local dev).',
    )
  }
  return url
}

// Lazy: the URL is read at FIRST USE, not at import. Creating the client at
// import time froze whatever DATABASE_URL happened to be set the moment any
// step file imported this module, so a harness that sets it later (e.g. a
// Playwright global setup) was silently ignored.
let client: postgres.Sql | null = null

function rawSql(): postgres.Sql {
  if (!client) {
    client = postgres(requireDatabaseUrl(), {
      connect_timeout: 10,
      // Every test process holds this pool for its whole run, on the ONE dev
      // PostgreSQL every worktree shares (max_connections=100). Idle connections go
      // back after 30s instead of never (#3251) — the same default the dev server's
      // pool takes (DEV_IDLE_TIMEOUT_SECONDS in apps/worker/db/index.ts).
      idle_timeout: 30,
      onnotice: () => {},
    })
  }
  return client
}

let identityCheck: Promise<void> | null = null

/**
 * Verify — once, on first query — that TestDB and the server under test are
 * looking at the same PostgreSQL database.
 *
 * The comparison itself lives in `tests/db-identity.ts`, shared with
 * `scripts/check-db-identity.ts` so the runner can make the SAME assertion as
 * its own pipeline step before a single scenario runs. One implementation, two
 * callers: a second copy is how the invariant drifts.
 *
 * An unreachable server is a HARD failure, not a skip: a check that quietly
 * passes when its dependency is down is exactly the false signal this replaces.
 */
function assertSharedDatabase(): Promise<void> {
  identityCheck ??= assertSameDatabase(rawSql()).then(() => undefined)
  return identityCheck
}

/** The verified connection. Every query path goes through here. */
async function sql(): Promise<postgres.Sql> {
  await assertSharedDatabase()
  return rawSql()
}

/** Validate a SQL identifier (table/column name) to prevent injection. */
function validateIdentifier(name: string): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`)
  }
}

/**
 * AES-256-GCM open for the worker's `symmetricEncrypt` layout
 * (iv(12) || ciphertext || tag(16)). Deliberately NOT the worker's own
 * `lib/crypto.ts`: that is `bun:ffi` and cannot load under Playwright's Node,
 * and re-deriving it from node:crypto makes this verifier an independent
 * reader of the on-disk format rather than a call back into the code under test.
 */
function aesGcmOpen(key: Uint8Array, sealed: Uint8Array, aad: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(sealed.subarray(sealed.length - 16))
  return Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()])
}

/** SERVER_SECRET as the worker reads it (hex bytes). Must equal the server under test's value. */
function requireServerSecret(): Uint8Array {
  const secret = process.env.SERVER_SECRET
  if (!secret) {
    throw new Error(
      '[db-helpers] SERVER_SECRET is required to verify an audit chain whose details are sealed\n' +
        'at rest. Export the same value the server under test runs with.',
    )
  }
  return hexToBytes(secret)
}

/**
 * Open the per-user audit key (audit_user_keys.encrypted_key): sealed under
 * LABEL_AUDIT_USER_KEY_SERVER_SEAL, key = HKDF(SERVER_SECRET, info = label),
 * AAD = `label:userPubkey`.
 */
function openStoredAuditKey(encryptedKey: string, userPubkey: string, serverSecret: Uint8Array): Uint8Array {
  const sealKey = new Uint8Array(
    hkdfSync('sha256', serverSecret, new Uint8Array(0), LABEL_AUDIT_USER_KEY_SERVER_SEAL, 32),
  )
  return aesGcmOpen(sealKey, hexToBytes(encryptedKey), `${LABEL_AUDIT_USER_KEY_SERVER_SEAL}:${userPubkey}`)
}

/** Marker key of server-sealed details — ENCRYPTED_DETAILS_KEY in apps/worker/services/audit.ts. */
const SEALED_DETAILS_KEY = '$encrypted'

/** The platform-wide settings columns, as jsonb text — see {@link TestDB.snapshotPlatformSettings}. */
export interface PlatformSettingsSnapshot {
  spam: string
  call: string
  messaging: string
}

/** What {@link TestDB.forgetAdmins} took away. */
export interface AdminRecord {
  pubkeys: string[]
  claimedAt: string | null
}

export class TestDB {
  /**
   * Get a raw row by id from any table.
   * Returns null if no row found.
   */
  static async getRow(table: string, id: string): Promise<Record<string, unknown> | null> {
    validateIdentifier(table)
    const rows = await (await sql()).unsafe(
      `SELECT * FROM ${table} WHERE id = $1 LIMIT 1`,
      [id],
    )
    return rows.length > 0 ? (rows[0] as Record<string, unknown>) : null
  }

  /**
   * Check if a JSONB column value is a proper object (not double-serialized string).
   *
   * Uses PostgreSQL's `jsonb_typeof()` to detect the actual storage type.
   * Double-serialization stores `"{"key":"val"}"` as a JSON string instead of
   * a JSON object — this helper detects that.
   */
  static async assertJsonbField(
    table: string,
    idColumn: string,
    id: string,
    jsonbColumn: string,
  ): Promise<{
    value: unknown
    pgType: string
    isDoubleStringified: boolean
  }> {
    for (const name of [table, idColumn, jsonbColumn]) {
      validateIdentifier(name)
    }

    const rows = await (await sql()).unsafe(
      `SELECT jsonb_typeof(${jsonbColumn}) as pg_type, ${jsonbColumn} as val FROM ${table} WHERE ${idColumn} = $1 LIMIT 1`,
      [id],
    )

    if (rows.length === 0) {
      throw new Error(`No row found in ${table} where ${idColumn} = '${id}'`)
    }

    const row = rows[0] as unknown as { pg_type: string; val: unknown }
    const pgType = row.pg_type
    const value = row.val

    // Double-stringified check: if pgType is 'string' and the string parses as
    // an object/array, the value was double-serialized
    let isDoubleStringified = false
    if (pgType === 'string' && typeof value === 'string') {
      try {
        const parsed = JSON.parse(value)
        if (typeof parsed === 'object' && parsed !== null) {
          isDoubleStringified = true
        }
      } catch {
        // Not parseable — it's a genuine string value
      }
    }

    return { value, pgType, isDoubleStringified }
  }

  /**
   * Get conversation metadata directly from DB.
   */
  static async getConversationMetadata(id: string): Promise<unknown> {
    const rows = await (await sql())`SELECT * FROM conversations WHERE id = ${id} LIMIT 1`
    return rows.length > 0 ? rows[0] : null
  }

  /**
   * Verify the SHA-256 hash chain in the audit_log table, reading the database
   * directly rather than through the API.
   *
   * User-actor details are sealed at rest under a per-user audit key, and the
   * chain commits to the PLAINTEXT details. So an entry whose stored details
   * are `{ "$encrypted": "nonce:ciphertext" }` is opened with the key in
   * audit_user_keys (itself sealed to SERVER_SECRET) before it is re-hashed.
   * A sealed entry that cannot be opened is a broken chain, never a skipped one.
   *
   * `sealed` counts the entries that were opened this way, so a caller can
   * assert that details really are encrypted at rest.
   *
   * NOTE: The server computes `createdAt` via `new Date().toISOString()` but the
   * DB column uses `defaultNow()`, so there may be timestamp drift. This helper
   * verifies chain links (previousEntryHash matches prior entryHash) but may
   * not be able to recompute hashes exactly due to this mismatch.
   */
  static async verifyAuditChain(hubId?: string, limit?: number): Promise<{
    valid: boolean
    entries: number
    sealed: number
    brokenAt?: number
  }> {
    // Filter by hub_id to verify a single chain in isolation.
    // Different hubs have independent chains; verifying across hubs would
    // interleave entries from separate chains and always fail.
    let rows
    if (hubId) {
      rows = limit !== undefined
        ? await (await sql())`
            SELECT id, action, actor_pubkey, details, previous_entry_hash, entry_hash,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
            FROM audit_log WHERE hub_id = ${hubId} ORDER BY seq ASC LIMIT ${limit}`
        : await (await sql())`
            SELECT id, action, actor_pubkey, details, previous_entry_hash, entry_hash,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
            FROM audit_log WHERE hub_id = ${hubId} ORDER BY seq ASC`
    } else {
      rows = limit !== undefined
        ? await (await sql())`
            SELECT id, action, actor_pubkey, details, previous_entry_hash, entry_hash,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
            FROM audit_log WHERE hub_id IS NULL ORDER BY seq ASC LIMIT ${limit}`
        : await (await sql())`
            SELECT id, action, actor_pubkey, details, previous_entry_hash, entry_hash,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
            FROM audit_log WHERE hub_id IS NULL ORDER BY seq ASC`
    }

    if (rows.length === 0) {
      return { valid: true, entries: 0, sealed: 0 }
    }

    const { computeAuditEntryHash } = await import('./integrity-helpers')

    let previousHash: string | null = null
    let sealed = 0
    const auditKeys = new Map<string, Uint8Array | null>()
    const auditKeyFor = async (userPubkey: string): Promise<Uint8Array | null> => {
      if (!auditKeys.has(userPubkey)) {
        const [keyRow] = await (await sql())`
          SELECT encrypted_key FROM audit_user_keys WHERE user_pubkey = ${userPubkey}`
        auditKeys.set(
          userPubkey,
          keyRow ? openStoredAuditKey(keyRow.encrypted_key as string, userPubkey, requireServerSecret()) : null,
        )
      }
      return auditKeys.get(userPubkey) ?? null
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] as {
        id: string
        action: string
        actor_pubkey: string
        details: Record<string, unknown> | null
        previous_entry_hash: string | null
        entry_hash: string
        created_at: string
      }

      // Check chain link
      if (row.previous_entry_hash !== previousHash) {
        return { valid: false, entries: rows.length, sealed, brokenAt: i }
      }

      let details: Record<string, unknown> | null = row.details
      const sealedValue = details?.[SEALED_DETAILS_KEY]
      if (typeof sealedValue === 'string') {
        const auditKey = await auditKeyFor(row.actor_pubkey)
        if (!auditKey) return { valid: false, entries: rows.length, sealed, brokenAt: i }
        const [nonceHex, ctHex] = sealedValue.split(':')
        try {
          details = JSON.parse(
            aesGcmOpen(
              auditKey,
              hexToBytes(nonceHex + ctHex),
              `${LABEL_AUDIT_DETAILS}:${row.actor_pubkey}:${row.id}`,
            ).toString('utf8'),
          )
        } catch {
          return { valid: false, entries: rows.length, sealed, brokenAt: i }
        }
        sealed++
      }

      // Recompute hash and verify
      const computed = computeAuditEntryHash({
        id: row.id,
        action: row.action,
        actorPubkey: row.actor_pubkey,
        createdAt: row.created_at,
        details: details ?? {},
        previousEntryHash: row.previous_entry_hash,
      })

      if (computed !== row.entry_hash) {
        return { valid: false, entries: rows.length, sealed, brokenAt: i }
      }

      previousHash = row.entry_hash
    }

    return { valid: true, entries: rows.length, sealed }
  }

  /**
   * How many rows of `table` hold `value` in `column`. For asserting that a refused
   * write stored nothing — a response status alone cannot show that (#2461).
   */
  static async countRows(table: string, column: string, value: string): Promise<number> {
    validateIdentifier(table)
    validateIdentifier(column)
    const rows = await (await sql()).unsafe(
      `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`,
      [value],
    )
    return Number((rows[0] as Record<string, unknown>).n)
  }

  /**
   * Every table with a row that holds `probe` anywhere, as written or as the hex
   * of its UTF-8 bytes (how a `bytea` column prints). Empty means the value is
   * stored nowhere — for asserting that a plaintext was never persisted.
   */
  static async tablesContaining(probe: string): Promise<string[]> {
    const db = await sql()
    const tables = await db<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
    const hex = Buffer.from(probe, 'utf8').toString('hex')
    const found: string[] = []
    for (const { table_name: table } of tables) {
      const rows = await db`
        SELECT 1 FROM ${db(table)} t
        WHERE strpos(t::text, ${probe}) > 0 OR strpos(t::text, ${hex}) > 0 LIMIT 1`
      if (rows.length > 0) found.push(table)
    }
    return found
  }

  /**
   * The routing state the server persisted on a live call (#1176): who the ringing
   * service decided to ring (`ringSet`, null until it has decided) and the provider
   * legs it dialled (`ringLegSids`, null until the dial returned, and cleared again
   * once a winner has cancelled the losers). Null once the call has ended — the
   * active row is deleted then. No API exposes the ring set, and it is what
   * "which volunteers were rung" means, so routing assertions read it here.
   */
  static async getActiveCallRouting(callId: string): Promise<{
    hubId: string | null
    status: string
    answeredBy: string | null
    ringSet: { volunteers: string[]; usedFallback: boolean } | null
    ringLegSids: string[] | null
  } | null> {
    const rows = await (await sql())`
      SELECT hub_id, status, answered_by, ring_set, ring_leg_sids
      FROM active_calls WHERE call_id = ${callId} LIMIT 1`
    if (rows.length === 0) return null
    const row = rows[0] as Record<string, unknown>
    return {
      hubId: (row.hub_id as string | null) ?? null,
      status: row.status as string,
      answeredBy: (row.answered_by as string | null) ?? null,
      ringSet: (row.ring_set as { volunteers: string[]; usedFallback: boolean } | null) ?? null,
      ringLegSids: (row.ring_leg_sids as string[] | null) ?? null,
    }
  }

  /**
   * Move a finished call's answer (and start/end) `days` into the past (#1342).
   * The volunteer access window is measured from `call_records.answered_at` on
   * the server clock, and no API can make a call older, so a scenario that needs
   * a call past the window ages one here.
   */
  static async backdateCallRecord(callId: string, days: number): Promise<void> {
    const rows = await (await sql())`
      UPDATE call_records
         SET answered_at = answered_at - make_interval(days => ${days}),
             started_at  = started_at  - make_interval(days => ${days}),
             ended_at    = ended_at    - make_interval(days => ${days})
       WHERE call_id = ${callId}
      RETURNING call_id`
    if (rows.length !== 1) throw new Error(`backdateCallRecord: no call record ${callId}`)
  }

  /**
   * Update a single column on a row identified by id.
   */
  static async updateColumn(table: string, id: string, column: string, value: postgres.Serializable): Promise<void> {
    validateIdentifier(table)
    validateIdentifier(column)
    await (await sql()).unsafe(
      `UPDATE ${table} SET ${column} = $1 WHERE id = $2`,
      [value, id],
    )
  }

  /**
   * Set a jsonb column to a JSON value. {@link updateColumn} cannot: its parameter is
   * `postgres.Serializable`, which has no JSON-object member, so a jsonb write through it
   * either fails to type-check or needs a cast that hides exactly that mismatch.
   *
   * The value goes through `sql.json`, never as pre-stringified text: postgres.js serializes
   * whatever it binds to a jsonb parameter, so a JSON string would be stored as a jsonb
   * STRING (`"{\"a\":1}"`), not the object — and a server that spreads that value then
   * reads it back as an array of characters.
   */
  static async updateJsonbColumn(table: string, id: string, column: string, value: postgres.JSONValue): Promise<void> {
    validateIdentifier(table)
    validateIdentifier(column)
    const db = await sql()
    await db.unsafe(
      `UPDATE ${table} SET ${column} = $1 WHERE id = $2`,
      [db.json(value), id],
    )
  }

  /**
   * Link a contact to a case record WITHOUT the API's hub check. The API refuses a contact of
   * another hub (#2605), so the one shape that check makes unreachable through it — a record
   * linked to a contact of a different hub — can only be put in place here. It is how a scenario
   * proves a read path still filters by hub when the stored data holds that shape anyway
   * (rows from before the check, or written around it).
   */
  static async linkContactToRecordUnchecked(caseId: string, contactId: string, addedBy: string, role: string): Promise<void> {
    await (await sql())`
      INSERT INTO case_contacts (case_id, contact_id, role, added_by)
      VALUES (${caseId}, ${contactId}, ${role}, ${addedBy})`
  }

  /**
   * Delete the instance-wide telephony provider config (the `provider_configs` row with
   * no hub). There is no API that removes one, so the @global-setting scenarios that
   * create it reset it here: every hub without its own provider falls back to this
   * config, so a leaked one would change which provider every other call scenario
   * reaches.
   */
  static async deleteGlobalProviderConfigs(): Promise<void> {
    await (await sql()).unsafe('DELETE FROM provider_configs WHERE hub_id IS NULL')
  }

  /**
   * Make PostgreSQL refuse every new message of one hub, so a scenario can show what
   * a failed store leaves behind. With `only`, refuse just that one of the inserts
   * that follow (1 is the next). Undo with {@link restoreMessageStore}. For
   * @global-setting scenarios only: there is one such fault at a time.
   */
  static async failMessageStore(hubId: string, { only }: { only?: number } = {}): Promise<void> {
    if (!/^[0-9a-z-]+$/i.test(hubId)) throw new Error(`failMessageStore: not a hub id: ${hubId}`)
    if (only !== undefined && !Number.isSafeInteger(only)) throw new Error(`failMessageStore: not an insert number: ${only}`)
    await TestDB.restoreMessageStore()
    // A sequence, because it keeps its count through the rollback the fault causes.
    const applies = only === undefined ? 'true' : `nextval('bdd_fail_message_store_count') = ${only}`
    await (await sql()).unsafe(`
      CREATE SEQUENCE bdd_fail_message_store_count;
      CREATE FUNCTION bdd_fail_message_store() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND hub_id = '${hubId}') THEN
          IF ${applies} THEN
            RAISE EXCEPTION 'injected message store failure';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER bdd_fail_message_store BEFORE INSERT ON messages
        FOR EACH ROW EXECUTE FUNCTION bdd_fail_message_store()`)
  }

  /** Let messages be stored again after {@link failMessageStore}. */
  static async restoreMessageStore(): Promise<void> {
    await (await sql()).unsafe(`
      DROP FUNCTION IF EXISTS bdd_fail_message_store() CASCADE;
      DROP SEQUENCE IF EXISTS bdd_fail_message_store_count`)
  }

  /**
   * Remove every channel-to-hub assignment. Assignments are deployment-wide, one
   * per channel, so a @global-setting scenario clears what another left behind.
   */
  static async deleteChannelAssignments(): Promise<void> {
    await (await sql())`DELETE FROM channel_assignments`
  }

  /**
   * Remove the channel assignments no scenario made. Creating a hub while exactly one
   * is active assigns the configured channels to that one (#3954), so a scenario that
   * makes a hub can find its channels held by whichever hub was alone before, or
   * released by a hub deleted since (#4013). What `hubId` holds stays.
   */
  static async deleteChannelAssignmentsNotHeldBy(hubId: string): Promise<void> {
    await (await sql())`DELETE FROM channel_assignments WHERE hub_id IS DISTINCT FROM ${hubId}`
  }

  /**
   * Forget the webhook deliveries of one provider that were already seen, as the
   * server does itself once the replay window has passed.
   */
  static async forgetWebhookDeliveries(provider: string): Promise<void> {
    await (await sql())`DELETE FROM webhook_nonces WHERE provider = ${provider}`
  }

  /**
   * Remove saved setup-wizard answers: one admin's, or every admin's. There is no
   * API that does so short of completing setup, which also marks it complete; a
   * scenario that needs a genuine first run (nobody has started the wizard) clears
   * them here.
   */
  static async clearSetupProgress(userPubkey?: string): Promise<void> {
    const db = await sql()
    if (userPubkey === undefined) await db.unsafe('DELETE FROM setup_progress')
    else await db.unsafe('DELETE FROM setup_progress WHERE user_pubkey = $1', [userPubkey])
  }

  /**
   * The instance-wide messaging config (the `system_settings` singleton's
   * `messaging_config`) as the jsonb text Postgres stores, or `'{}'` while the
   * singleton row does not exist yet. Opaque on purpose: it is only ever handed
   * back to {@link restoreGlobalMessagingConfig}, so whatever shape the column
   * holds round-trips unchanged.
   */
  static async snapshotGlobalMessagingConfig(): Promise<string> {
    const rows = await (await sql()).unsafe(`SELECT messaging_config::text AS cfg FROM system_settings WHERE id = 1`)
    return (rows[0]?.cfg as string | undefined) ?? '{}'
  }

  /**
   * Put the instance-wide messaging config back to a {@link snapshotGlobalMessagingConfig}.
   * The API has no unset, so the @global-setting scenarios that write one undo
   * exactly what they wrote here: a leaked channel config would change which
   * provider every other messaging scenario reaches. Restoring the snapshot
   * rather than clearing the column leaves anything a scenario did not write alone.
   *
   * The snapshot is jsonb TEXT, so it is cast `::text::jsonb`: a bare `$1::jsonb`
   * makes the driver type the parameter as jsonb and JSON-encode the string, which
   * stores a jsonb string scalar (a double-serialized value) instead of the object.
   */
  static async restoreGlobalMessagingConfig(snapshot: string): Promise<void> {
    await (await sql()).unsafe(`UPDATE system_settings SET messaging_config = $1::text::jsonb WHERE id = 1`, [snapshot])
  }

  /**
   * The instance-wide spam, call and messaging settings (the `system_settings`
   * singleton's `spam_settings`, `call_settings` and `messaging_config`) as the
   * jsonb text Postgres stores, or `'{}'` while the singleton row does not exist
   * yet. Opaque on purpose: it is only ever handed back to
   * {@link restorePlatformSettings}, so whatever shape the columns hold
   * round-trips unchanged.
   */
  static async snapshotPlatformSettings(): Promise<PlatformSettingsSnapshot> {
    const rows = await (await sql()).unsafe(
      `SELECT spam_settings::text AS spam, call_settings::text AS call, messaging_config::text AS messaging
         FROM system_settings WHERE id = 1`,
    )
    const row = rows[0] as { spam?: string; call?: string; messaging?: string } | undefined
    return { spam: row?.spam ?? '{}', call: row?.call ?? '{}', messaging: row?.messaging ?? '{}' }
  }

  /**
   * Put the instance-wide spam, call and messaging settings back to a
   * {@link snapshotPlatformSettings}. Every hub without an override of its own
   * inherits these, so a scenario that writes them must undo exactly what it wrote.
   */
  static async restorePlatformSettings(snapshot: PlatformSettingsSnapshot): Promise<void> {
    await (await sql()).unsafe(
      `UPDATE system_settings
          SET spam_settings = $1::text::jsonb, call_settings = $2::text::jsonb, messaging_config = $3::text::jsonb
        WHERE id = 1`,
      [snapshot.spam, snapshot.call, snapshot.messaging],
    )
  }

  /**
   * Move a WebAuthn challenge's issue time `minutes` into the past. Its lifetime is
   * measured from `webauthn_challenges.created_at` on the server clock, and no API
   * can make a challenge older.
   */
  static async backdateWebAuthnChallenge(challengeId: string, minutes: number): Promise<void> {
    const rows = await (await sql())`
      UPDATE webauthn_challenges
         SET created_at = created_at - make_interval(mins => ${minutes})
       WHERE challenge_id = ${challengeId}
      RETURNING challenge_id`
    if (rows.length !== 1) throw new Error(`backdateWebAuthnChallenge: no challenge ${challengeId}`)
  }

  static async clearWebAuthnUserHandle(pubkey: string): Promise<void> {
    const rows = await (await sql())`
      UPDATE users SET webauthn_user_handle = NULL
       WHERE pubkey = ${pubkey}
      RETURNING pubkey`
    if (rows.length !== 1) throw new Error(`clearWebAuthnUserHandle: no member ${pubkey}`)
  }

  /** Pubkeys of the super-admins who can act. */
  static async activeSuperAdmins(): Promise<string[]> {
    const rows = await (await sql())<{ pubkey: string }[]>`
      SELECT pubkey FROM users WHERE active AND roles @> ARRAY['role-super-admin']::text[]`
    return rows.map(r => r.pubkey)
  }

  /**
   * Make the instance one that has never had an admin: no account holds
   * `role-super-admin` and no admin is on record. Unlike `/test-reset-no-admin`
   * it wipes nothing, and {@link restoreAdmins} undoes it.
   */
  static async forgetAdmins(): Promise<AdminRecord> {
    const db = await sql()
    const admins = await db<{ pubkey: string }[]>`
      UPDATE users SET roles = array_remove(roles, 'role-super-admin')
       WHERE roles @> ARRAY['role-super-admin']::text[]
      RETURNING pubkey`
    const [settings] = await db<{ claimed_at: string | null }[]>`
      SELECT first_admin_claimed_at::text AS claimed_at FROM system_settings WHERE id = 1`
    await db`UPDATE system_settings SET first_admin_claimed_at = NULL WHERE id = 1`
    return { pubkeys: admins.map(r => r.pubkey), claimedAt: settings?.claimed_at ?? null }
  }

  /** Put back exactly the admins and the record {@link forgetAdmins} took. */
  static async restoreAdmins({ pubkeys, claimedAt }: AdminRecord): Promise<void> {
    const db = await sql()
    await db`
      UPDATE users SET roles = array_remove(roles, 'role-super-admin')
       WHERE roles @> ARRAY['role-super-admin']::text[]`
    await db`UPDATE users SET roles = array_append(roles, 'role-super-admin') WHERE pubkey = ANY(${pubkeys})`
    await db`UPDATE system_settings SET first_admin_claimed_at = ${claimedAt}::timestamptz WHERE id = 1`
  }

  /** Remove a user's row outright, as an erasure or an operator with database access could. */
  static async removeUser(pubkey: string): Promise<void> {
    const rows = await (await sql())`DELETE FROM users WHERE pubkey = ${pubkey} RETURNING pubkey`
    if (rows.length !== 1) throw new Error(`removeUser: no user ${pubkey}`)
  }

  /** Activate or deactivate exactly these users. */
  static async setUsersActive(pubkeys: string[], active: boolean): Promise<void> {
    await (await sql())`UPDATE users SET active = ${active} WHERE pubkey = ANY(${pubkeys})`
  }

  /** Close the database connection pool. */
  static async close(): Promise<void> {
    // Deliberately does NOT go through sql(): closing a connection that was
    // never opened must not trigger the identity check (and must not fail).
    if (!client) return
    const open = client
    client = null
    identityCheck = null
    await open.end()
  }
}
