import type { Sql } from 'postgres'

/** Create or update the sidecar's tables. Runs at every startup; safe to repeat. */
export async function migrate(sql: Sql): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS signal_audit_log (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      action TEXT NOT NULL,
      identifier_hash TEXT,
      success TEXT NOT NULL CHECK (success IN ('true', 'false')),
      error_message TEXT,
      metadata TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `
  await sql`
    CREATE INDEX IF NOT EXISTS idx_signal_audit_log_created_at ON signal_audit_log (created_at)
  `
  await sql`
    CREATE INDEX IF NOT EXISTS idx_signal_audit_log_identifier_hash ON signal_audit_log (identifier_hash)
  `
  // Rows written before #2138 may hold bridge reply text (it names the recipient's number)
  // or a client address. Reduce them to what is kept now. Idempotent: a conforming row
  // matches neither predicate.
  await sql`
    UPDATE signal_audit_log SET error_message = 'unclassified'
    WHERE error_message IS NOT NULL
      AND error_message !~ '^(not_found|unclassified|unregistered|rate_limited|untrusted_identity|bridge_unreachable|expiration_failed|http_[0-9]{3})$'
  `
  await sql`
    UPDATE signal_audit_log SET metadata = split_part(metadata, ':', 1)
    WHERE metadata LIKE '%:%'
  `
  // Before `signal_contacts`, contacts were in `signal_identifiers`, keyed by a hash the app server
  // computed, and could compute again for a guessed number (#2137). Neither that table nor those
  // hashes in the audit log are kept: contacts are registered again. `signal_contacts` not existing
  // is what says this has not been done. The old table cannot say it: where the app shares this
  // schema, its own migration may have dropped that table already.
  await sql.begin(async (tx) => {
    const [{ done }] = await tx`SELECT to_regclass('signal_contacts') IS NOT NULL AS done`
    if (done) return
    await tx`UPDATE signal_audit_log SET identifier_hash = NULL WHERE identifier_hash IS NOT NULL`
    await tx`DROP TABLE IF EXISTS signal_identifiers`
    await tx`
      CREATE TABLE signal_contacts (
        identifier_hash TEXT PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        confirmed BOOLEAN NOT NULL DEFAULT false,
        created_at BIGINT NOT NULL
      )
    `
  })
  // Contacts are Signal usernames only (#4281). Rows filed as a phone number are deleted, with the
  // column that said so: it being there is what says this has not been done. A number that was
  // filed as a username is deleted by IdentifierStore.deleteNonUsernames, which can open it.
  await sql.begin(async (tx) => {
    const [{ typed }] = await tx`
      SELECT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = to_regclass('signal_contacts') AND attname = 'type' AND NOT attisdropped
      ) AS typed
    `
    if (!typed) return
    await tx`DELETE FROM signal_contacts WHERE type <> 'username'`
    await tx`ALTER TABLE signal_contacts DROP COLUMN type`
  })
}
