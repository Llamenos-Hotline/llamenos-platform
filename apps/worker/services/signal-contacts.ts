/**
 * SignalContactsService — which Signal contact each user registered.
 *
 * The app server holds an opaque hash the signal-notifier sidecar issued, and a ciphertext
 * it cannot open. The hash is made with a key only the sidecar holds, so nothing here can
 * compute one or test a guessed number against one (#2137). Resolving a hash to a number,
 * and a typed number to a hash, are both the sidecar's to do.
 *
 * The row and the sidecar's registration live in two databases, so no transaction covers both.
 * What keeps them together is `signal_contact_unregistrations`: every hash the sidecar might
 * hold without a row here is in it, and is retried until the sidecar has deleted it.
 */
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm'
import type { Database } from '../db'
import {
  signalContactUnregistrations,
  userSignalContacts,
  type RegisteredSignalContact,
} from '../db/schema/signal-notifications'
import { users } from '../db/schema/users'

export interface UpsertSignalContactInput {
  userPubkey: string
  identifierHash: string
  identifierCiphertext: string
  identifierEnvelope: { recipientPubkey: string; encryptedKey: string }[]
  identifierType: 'phone' | 'username'
}

/** How long a registration has to be stored before the sidecar is asked to delete it. */
const RESERVATION = sql`now() + interval '15 minutes'`

/** Two minutes after the first failure, doubling, and at most an hour. It never gives up. */
const NEXT_ATTEMPT = sql`now() + least(interval '1 hour', interval '1 minute' * power(2, least(${signalContactUnregistrations.attempts}, 10) + 1))`

/** Have the sidecar delete these, from now on. */
async function queueUnregistrations(tx: Pick<Database, 'insert'>, hashes: (string | null)[]): Promise<void> {
  const rows = hashes.flatMap((identifierHash) => (identifierHash === null ? [] : [{ identifierHash }]))
  if (rows.length === 0) return
  await tx.insert(signalContactUnregistrations).values(rows).onConflictDoUpdate({
    target: signalContactUnregistrations.identifierHash,
    set: { nextAttemptAt: sql`now()` },
  })
}

/**
 * Delete a user's contact and queue its hash, in the caller's transaction. Every path that
 * removes the row goes through here: once the row is gone nothing else knows the hash.
 */
export async function releaseSignalContact(
  tx: Pick<Database, 'delete' | 'insert'>,
  userPubkey: string,
): Promise<string | null> {
  const [released] = await tx
    .delete(userSignalContacts)
    .where(eq(userSignalContacts.userPubkey, userPubkey))
    .returning({ identifierHash: userSignalContacts.identifierHash })
  const hash = released?.identifierHash ?? null
  await queueUnregistrations(tx, [hash])
  return hash
}

export class SignalContactsService {
  constructor(private db: Database) {}

  /**
   * Queue a hash before the sidecar is asked to keep it. If nothing stores it within the
   * reservation, the retry pass has the sidecar delete it.
   */
  async reserve(identifierHash: string): Promise<void> {
    await this.db
      .insert(signalContactUnregistrations)
      .values({ identifierHash, nextAttemptAt: RESERVATION })
      .onConflictDoNothing()
  }

  /**
   * Store a reserved and confirmed contact, and queue the one it replaces. One transaction,
   * serialized per user by a lock on their row, which an erasure takes too.
   *
   * `stored` is false when the registration can no longer be relied on: the retry pass got to
   * its hash first, or the account was erased meanwhile.
   */
  async store(input: UpsertSignalContactInput): Promise<{ stored: boolean; replaced: string | null }> {
    const { userPubkey, identifierHash, ...sealed } = input
    return this.db.transaction(async (tx) => {
      const [owner] = await tx.select({ status: users.status }).from(users).where(eq(users.pubkey, userPubkey)).for('update')
      if (!owner || owner.status === 'erased') return { stored: false, replaced: null }

      const [current] = await tx
        .select({ identifierHash: userSignalContacts.identifierHash })
        .from(userSignalContacts)
        .where(eq(userSignalContacts.userPubkey, userPubkey))
      const reserved = await tx
        .delete(signalContactUnregistrations)
        .where(and(eq(signalContactUnregistrations.identifierHash, identifierHash), eq(signalContactUnregistrations.attempts, 0)))
        .returning({ identifierHash: signalContactUnregistrations.identifierHash })
      const already = current?.identifierHash === identifierHash
      if (reserved.length === 0 && !already) return { stored: false, replaced: null }

      const now = new Date()
      const values = { identifierHash, ...sealed, verifiedAt: now }
      await tx
        .insert(userSignalContacts)
        .values({ userPubkey, ...values })
        .onConflictDoUpdate({ target: userSignalContacts.userPubkey, set: { ...values, updatedAt: now } })

      const replaced = already ? null : (current?.identifierHash ?? null)
      await queueUnregistrations(tx, [replaced])
      return { stored: true, replaced }
    })
  }

  /** Remove the user's contact and queue its hash. Returns the hash, or null when they had none. */
  async release(userPubkey: string): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      await tx.select({ pubkey: users.pubkey }).from(users).where(eq(users.pubkey, userPubkey)).for('update')
      return releaseSignalContact(tx, userPubkey)
    })
  }

  /**
   * Take up to `limit` hashes that are due, or `only` that one if it is, and set when each is
   * tried again. Counting the attempt BEFORE the sidecar is asked is what lets `store` tell a
   * registration that is intact from one that may just have been deleted.
   */
  async claimUnregistrations(limit: number, only?: string): Promise<string[]> {
    // A hash somebody's contact still names is not the sidecar's to delete.
    await this.db.delete(signalContactUnregistrations).where(inArray(
      signalContactUnregistrations.identifierHash,
      this.db.select({ hash: sql<string>`${userSignalContacts.identifierHash}` }).from(userSignalContacts).where(isNotNull(userSignalContacts.identifierHash)),
    ))
    const due = this.db
      .select({ identifierHash: signalContactUnregistrations.identifierHash })
      .from(signalContactUnregistrations)
      .where(and(
        lte(signalContactUnregistrations.nextAttemptAt, sql`now()`),
        only === undefined ? undefined : eq(signalContactUnregistrations.identifierHash, only),
      ))
      .orderBy(asc(signalContactUnregistrations.nextAttemptAt))
      .limit(limit)
      .for('update', { skipLocked: true })
    const claimed = await this.db
      .update(signalContactUnregistrations)
      .set({ attempts: sql`${signalContactUnregistrations.attempts} + 1`, nextAttemptAt: NEXT_ATTEMPT })
      .where(inArray(signalContactUnregistrations.identifierHash, due))
      .returning({ identifierHash: signalContactUnregistrations.identifierHash })
    return claimed.map((row) => row.identifierHash)
  }

  /** The sidecar holds nothing behind this hash any more. */
  async finishUnregistration(identifierHash: string): Promise<void> {
    await this.db.delete(signalContactUnregistrations).where(eq(signalContactUnregistrations.identifierHash, identifierHash))
  }

  /** The user's contact, or null when they have none the sidecar can resolve. */
  async findByUser(userPubkey: string): Promise<RegisteredSignalContact | null> {
    const rows = await this.db
      .select()
      .from(userSignalContacts)
      .where(eq(userSignalContacts.userPubkey, userPubkey))
      .limit(1)
    const row = rows[0]
    if (!row || row.identifierHash === null) return null
    return { ...row, identifierHash: row.identifierHash }
  }
}
