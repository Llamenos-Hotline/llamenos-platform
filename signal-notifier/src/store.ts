import { and, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import { deriveKey, encrypt, decrypt, hashIdentifier } from './crypto'
import labels from './crypto-labels.json'
import { signalContacts } from './db/schema'
import { startSweep } from './sweep'
import { SignalUsername } from './username'
import type { Db } from './db/connection'

export interface StoredIdentifier {
  hash: string
  plaintext: string
  createdAt: number
}

/**
 * How long a registration waits for the app server to confirm it. The app server confirms
 * when the client hands it the hash, seconds later. One that is never confirmed is deleted by
 * the first sweep after this; sweeps are this far apart too, so it is gone within twice this.
 */
export const PENDING_TTL_MS = 15 * 60 * 1000

/** How many of the newest rows the startup check tries to open. */
const READABLE_SAMPLE = 20

/**
 * PostgreSQL-backed store mapping hashes -> plaintext Signal identifiers.
 *
 * The app server stores only the hash, which this sidecar issues under a key of its own
 * (see hashIdentifier): the app server cannot compute one, or test a guess against one.
 * This sidecar is the only place plaintext is held, in an isolated PostgreSQL table.
 * Sensitive columns (plaintext identifiers) are encrypted at rest using AES-256-GCM
 * with a key derived from a dedicated at-rest secret via HKDF-SHA256. That secret is
 * independent of the bearer token (#2138): rotating the token never touches stored rows.
 *
 * Rotating the at-rest secret is a previous/current pair, like the bearer token: set the
 * new value as current and the old one as previous, and every row is readable throughout.
 * Rows read under the previous key are re-encrypted under the current one, lazily on
 * lookup and in bulk with rotate().
 */
export class IdentifierStore {
  private db: Db
  private key: Buffer
  private hashKey: Buffer
  private previousKey: Buffer | null

  constructor(db: Db, atRestSecret: string, previousAtRestSecret?: string) {
    this.db = db
    this.key = deriveKey(atRestSecret, labels.LABEL_SIGNAL_NOTIFIER_STORE_KEY)
    this.hashKey = deriveKey(atRestSecret, labels.LABEL_SIGNAL_NOTIFIER_HANDLE_KEY)
    this.previousKey = previousAtRestSecret
      ? deriveKey(previousAtRestSecret, labels.LABEL_SIGNAL_NOTIFIER_STORE_KEY)
      : null
  }

  /** Decrypt a row under the current key, then the previous one. `rotated` is true for the latter. */
  private open(hash: string, ciphertext: string): { plaintext: string; rotated: boolean } | null {
    const current = decrypt(ciphertext, this.key, hash)
    if (current !== null) return { plaintext: current, rotated: false }
    if (this.previousKey) {
      const previous = decrypt(ciphertext, this.previousKey, hash)
      if (previous !== null) return { plaintext: previous, rotated: true }
    }
    return null
  }

  /** Swap a row's ciphertext only if it has not been rewritten meanwhile (a concurrent register wins). */
  private async reseal(hash: string, oldCiphertext: string, plaintext: string): Promise<boolean> {
    const updated = await this.db
      .update(signalContacts)
      .set({ ciphertext: encrypt(plaintext, this.key, hash) })
      .where(and(eq(signalContacts.identifierHash, hash), eq(signalContacts.ciphertext, oldCiphertext)))
      .returning({ hash: signalContacts.identifierHash })
    return updated.length > 0
  }

  /** Every row, a page at a time. */
  private async *pages(): AsyncGenerator<Array<{ hash: string; ciphertext: string }>> {
    const PAGE = 500
    let after = ''
    for (;;) {
      const rows = await this.db
        .select({ hash: signalContacts.identifierHash, ciphertext: signalContacts.ciphertext })
        .from(signalContacts)
        .where(gt(signalContacts.identifierHash, after))
        .orderBy(signalContacts.identifierHash)
        .limit(PAGE)
      if (rows.length === 0) return
      yield rows
      after = rows[rows.length - 1].hash
    }
  }

  /**
   * Re-encrypt every row still under the previous key to the current key.
   * Rows neither key opens are counted, never read out. Safe to re-run.
   */
  async rotate(): Promise<{ rotated: number; unreadable: number }> {
    let rotated = 0
    let unreadable = 0
    if (!this.previousKey) return { rotated, unreadable }
    for await (const rows of this.pages()) {
      for (const row of rows) {
        const opened = this.open(row.hash, row.ciphertext)
        if (opened === null) unreadable++
        else if (opened.rotated && (await this.reseal(row.hash, row.ciphertext, opened.plaintext))) rotated++
      }
    }
    return { rotated, unreadable }
  }

  /**
   * Delete every contact that is not a Signal username (#4281), and return how many went. Before,
   * a contact was filed as whatever the client called it, so a phone number could be stored as a
   * username: only the value itself says. A row neither key opens is left, and nothing can be
   * sent to it. Runs at every startup, before anything is served.
   */
  async deleteNonUsernames(): Promise<number> {
    let deleted = 0
    for await (const rows of this.pages()) {
      const refused = rows.flatMap((row) => {
        const opened = this.open(row.hash, row.ciphertext)
        return opened === null || SignalUsername.safeParse(opened.plaintext).data === opened.plaintext ? [] : [row.hash]
      })
      if (refused.length === 0) continue
      await this.db.delete(signalContacts).where(inArray(signalContacts.identifierHash, refused))
      deleted += refused.length
    }
    return deleted
  }

  /**
   * Throw when the at-rest secret opens none of the newest rows. A wrong secret otherwise looks
   * like every contact being unknown: notifications stop, and rows are written under a second
   * key. One row that does not open is damage, not a wrong secret, and stops nothing.
   */
  async assertReadable(): Promise<void> {
    const rows = await this.db
      .select({ hash: signalContacts.identifierHash, ciphertext: signalContacts.ciphertext })
      .from(signalContacts)
      .orderBy(desc(signalContacts.createdAt))
      .limit(READABLE_SAMPLE)
    if (rows.length === 0 || rows.some((row) => this.open(row.hash, row.ciphertext) !== null)) return
    throw new Error(
      'stored contacts do not open with SIGNAL_NOTIFIER_AT_REST_SECRET. Restore the value they were stored with, ' +
        'or set it as SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS if it was rotated',
    )
  }

  /** Store a username (parsed by SignalUsername) and issue its hash. It is swept unless confirm() follows. */
  async register(username: string): Promise<string> {
    const identifierHash = hashIdentifier(username, this.hashKey)
    await this.db
      .insert(signalContacts)
      .values({ identifierHash, ciphertext: encrypt(username, this.key, identifierHash), createdAt: Date.now() })
    return identifierHash
  }

  /** Keep a registration. False when there is none under that hash. */
  async confirm(hash: string): Promise<boolean> {
    const rows = await this.db
      .update(signalContacts)
      .set({ confirmed: true })
      .where(eq(signalContacts.identifierHash, hash))
      .returning({ hash: signalContacts.identifierHash })
    return rows.length > 0
  }

  /** Delete registrations nobody confirmed in time. Returns how many went. */
  async sweepPending(now: Date = new Date()): Promise<number> {
    const rows = await this.db
      .delete(signalContacts)
      .where(and(eq(signalContacts.confirmed, false), lt(signalContacts.createdAt, now.getTime() - PENDING_TTL_MS)))
      .returning({ hash: signalContacts.identifierHash })
    return rows.length
  }

  startSweep(intervalMs: number = PENDING_TTL_MS): () => void {
    return startSweep('unconfirmed registration', () => this.sweepPending(), intervalMs)
  }

  /** Which of `candidates` was registered under this username, or null. Opens every one, matched or not. */
  async match(username: string, candidates: string[]): Promise<string | null> {
    const rows = await this.db.select().from(signalContacts).where(inArray(signalContacts.identifierHash, candidates))
    const matches = rows.filter((row) => this.open(row.identifierHash, row.ciphertext)?.plaintext === username)
    return matches[0]?.identifierHash ?? null
  }

  async lookup(hash: string): Promise<StoredIdentifier | null> {
    const rows = await this.db
      .select()
      .from(signalContacts)
      .where(eq(signalContacts.identifierHash, hash))
      .limit(1)

    if (rows.length === 0) return null
    const row = rows[0]
    const opened = this.open(row.identifierHash, row.ciphertext)
    if (opened === null) return null
    if (opened.rotated) await this.reseal(row.identifierHash, row.ciphertext, opened.plaintext)
    return {
      hash: row.identifierHash,
      plaintext: opened.plaintext,
      createdAt: row.createdAt,
    }
  }

  async remove(hash: string): Promise<void> {
    await this.db.delete(signalContacts).where(eq(signalContacts.identifierHash, hash))
  }

  async count(): Promise<number> {
    const result = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(signalContacts)
    return result[0]?.n ?? 0
  }

  async isRegistered(hash: string): Promise<boolean> {
    const result = await this.db
      .select({ hash: signalContacts.identifierHash })
      .from(signalContacts)
      .where(eq(signalContacts.identifierHash, hash))
      .limit(1)
    return result.length > 0
  }
}
