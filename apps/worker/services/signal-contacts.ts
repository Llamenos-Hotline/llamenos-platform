/**
 * SignalContactsService — which Signal contact each user registered.
 *
 * The app server holds an opaque hash the signal-notifier sidecar issued, and a ciphertext
 * it cannot open. The hash is made with a key only the sidecar holds, so nothing here can
 * compute one or test a guessed number against one (#2137). Resolving a hash to a number,
 * and a typed number to a hash, are both the sidecar's to do.
 */
import { eq } from 'drizzle-orm'
import type { Database } from '../db'
import { userSignalContacts, type RegisteredSignalContact, type UserSignalContactRow } from '../db/schema/signal-notifications'

export interface UpsertSignalContactInput {
  userPubkey: string
  identifierHash: string
  identifierCiphertext: string
  identifierEnvelope: { recipientPubkey: string; encryptedKey: string }[]
  identifierType: 'phone' | 'username'
}

export class SignalContactsService {
  constructor(private db: Database) {}

  async upsert(input: UpsertSignalContactInput): Promise<UserSignalContactRow> {
    const now = new Date()
    const rows = await this.db
      .insert(userSignalContacts)
      .values({
        userPubkey: input.userPubkey,
        identifierHash: input.identifierHash,
        identifierCiphertext: input.identifierCiphertext,
        identifierEnvelope: input.identifierEnvelope,
        identifierType: input.identifierType,
        verifiedAt: now,
      })
      .onConflictDoUpdate({
        target: userSignalContacts.userPubkey,
        set: {
          identifierHash: input.identifierHash,
          identifierCiphertext: input.identifierCiphertext,
          identifierEnvelope: input.identifierEnvelope,
          identifierType: input.identifierType,
          updatedAt: now,
          verifiedAt: now,
        },
      })
      .returning()
    const row = rows[0]
    if (!row) throw new Error('Failed to upsert signal contact')
    return row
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

  async deleteByUser(userPubkey: string): Promise<void> {
    await this.db
      .delete(userSignalContacts)
      .where(eq(userSignalContacts.userPubkey, userPubkey))
  }
}
