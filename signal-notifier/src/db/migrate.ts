import type { Sql } from 'postgres'

/** Create or update the sidecar's tables. Runs at every startup; safe to repeat. */
export async function migrate(sql: Sql): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS signal_contacts (
      identifier_hash TEXT PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('phone', 'username')),
      confirmed BOOLEAN NOT NULL DEFAULT false,
      created_at BIGINT NOT NULL
    )
  `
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
  // `signal_identifiers` was keyed by a hash the app server computed, and could compute again
  // for a guessed number (#2137). Neither it nor its trace in the audit log is kept: contacts
  // are registered again. The old table's presence is what says this has not been done yet.
  await sql.begin(async (tx) => {
    const [{ legacy }] = await tx`SELECT to_regclass('signal_identifiers') IS NOT NULL AS legacy`
    if (!legacy) return
    await tx`UPDATE signal_audit_log SET identifier_hash = NULL WHERE identifier_hash IS NOT NULL`
    await tx`DROP TABLE signal_identifiers`
  })
}
