import type { Database } from '../db'
import { serverSecretChecks } from '../db/schema'
import { CHECKED_SERVER_SECRETS, serverSecretFingerprint, type CheckedServerSecret } from '../lib/crypto'

/**
 * Record a fingerprint of each server secret this process runs with (#2176), at every boot.
 *
 * The disaster recovery drill compares the backed-up secrets with these rows
 * (`services/backup-key-verification.ts`). Returns the secrets whose fingerprint differs from
 * the recorded one: rotated on purpose, or lost and regenerated. The server cannot tell which,
 * so the caller reports it.
 */
export async function recordServerSecrets(
  db: Database,
  secrets: Readonly<Record<CheckedServerSecret, string>>,
): Promise<CheckedServerSecret[]> {
  const stored = new Map((await db.select().from(serverSecretChecks)).map((row) => [row.secret, row.fingerprint]))
  const changed: CheckedServerSecret[] = []
  for (const secret of CHECKED_SERVER_SECRETS) {
    const fingerprint = serverSecretFingerprint(secret, secrets[secret])
    const recorded = stored.get(secret)
    if (recorded === fingerprint) continue
    if (recorded !== undefined) changed.push(secret)
    await db
      .insert(serverSecretChecks)
      .values({ secret, fingerprint })
      .onConflictDoUpdate({ target: serverSecretChecks.secret, set: { fingerprint, recordedAt: new Date() } })
  }
  return changed
}
