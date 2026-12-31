import { eq, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { serverSecretChecks } from '../db/schema'
import { CHECKED_SERVER_SECRETS, serverSecretFingerprint, type CheckedServerSecret } from '../lib/crypto'

/** Serialises the boot-time check across the pods Helm starts together. Never changes. */
const SERVER_SECRETS_LOCK = 7_742_010_914_553

/** What stops working when the data was made under another value, for the operator reading the log. */
export const CHANGED_SECRET_CONSEQUENCE: Readonly<Record<CheckedServerSecret, string>> = {
  HMAC_SECRET: 'Erased accounts are no longer recognised as erased.',
  MESSAGING_HASH_KEY: 'People who opted out (STOP) are no longer recognised and can be messaged again.',
  SERVER_KEK: 'Provider credentials, names and phone numbers already stored do not open.',
  SERVER_SECRET: 'Audit log details already stored do not open, and clients see a new server identity.',
}

export interface ServerSecretChanges {
  /** Not the value the data was made under, and nobody has said that is deliberate. */
  unacknowledged: { secret: CheckedServerSecret; fingerprint: string }[]
  /** Acknowledged at this boot: the new value is now the recorded one. */
  acknowledged: CheckedServerSecret[]
  /** The original value is back after the server had run with another one. */
  restored: CheckedServerSecret[]
}

/**
 * Compare the server secrets this process runs with to the ones this database's data was made
 * under (#2176), at every boot. The first boot records them.
 *
 * A recorded fingerprint is replaced only when `acknowledgements` names the new value's. For
 * HMAC_SECRET and MESSAGING_HASH_KEY it is the only evidence that a key was lost and
 * regenerated: no stored hash can be recomputed, so once it is overwritten a backup of the wrong
 * key verifies against itself. Until then the new fingerprint is kept beside the original, and
 * the recovery drill fails (`services/backup-key-verification.ts`).
 *
 * Never refuses the boot, unlike a replaced ban key: rotating these is supported, and a hotline
 * that does not answer is worse than one whose operator is told what no longer matches.
 */
export async function recordServerSecrets(
  db: Database,
  secrets: Readonly<Record<CheckedServerSecret, string>>,
  acknowledgements: readonly string[] = [],
): Promise<ServerSecretChanges> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SERVER_SECRETS_LOCK})`)
    const recorded = new Map((await tx.select().from(serverSecretChecks)).map((row) => [row.secret, row]))
    const changes: ServerSecretChanges = { unacknowledged: [], acknowledged: [], restored: [] }
    for (const secret of CHECKED_SERVER_SECRETS) {
      const fingerprint = serverSecretFingerprint(secret, secrets[secret])
      const row = recorded.get(secret)
      const update = (values: Partial<typeof serverSecretChecks.$inferInsert>) =>
        tx.update(serverSecretChecks).set(values).where(eq(serverSecretChecks.secret, secret))
      if (!row) {
        await tx.insert(serverSecretChecks).values({ secret, fingerprint })
      } else if (row.fingerprint === fingerprint) {
        if (row.unacknowledgedFingerprint === null) continue
        await update({ unacknowledgedFingerprint: null })
        changes.restored.push(secret)
      } else if (acknowledgements.includes(fingerprint)) {
        await update({ fingerprint, unacknowledgedFingerprint: null, recordedAt: new Date() })
        changes.acknowledged.push(secret)
      } else {
        await update({ unacknowledgedFingerprint: fingerprint })
        changes.unacknowledged.push({ secret, fingerprint })
      }
    }
    return changes
  })
}
