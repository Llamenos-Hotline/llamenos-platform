import { and, eq, gt, sql } from 'drizzle-orm'
import { deriveKey, encrypt, decrypt, generateSalt } from './crypto'
import { signalIdentifiers } from './db/schema'
import type { Db } from './db/connection'

export interface StoredIdentifier {
  hash: string
  plaintext: string
  type: 'phone' | 'username'
  createdAt: number
}

/**
 * PostgreSQL-backed store mapping HMAC hashes -> plaintext Signal identifiers.
 *
 * The app server NEVER stores plaintext Signal identifiers -- only HMAC hashes.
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
  private previousKey: Buffer | null

  constructor(db: Db, atRestSecret: string, previousAtRestSecret?: string) {
    this.db = db
    this.key = deriveKey(atRestSecret, generateSalt(atRestSecret))
    this.previousKey = previousAtRestSecret
      ? deriveKey(previousAtRestSecret, generateSalt(previousAtRestSecret))
      : null
  }

  /** Decrypt under the current key, then the previous one. `rotated` is true for the latter. */
  private open(ciphertext: string): { plaintext: string; rotated: boolean } | null {
    const current = decrypt(ciphertext, this.key)
    if (current !== null) return { plaintext: current, rotated: false }
    if (this.previousKey) {
      const previous = decrypt(ciphertext, this.previousKey)
      if (previous !== null) return { plaintext: previous, rotated: true }
    }
    return null
  }

  /** Swap a row's ciphertext only if it has not been rewritten meanwhile (a concurrent register wins). */
  private async reseal(hash: string, oldCiphertext: string, plaintext: string): Promise<boolean> {
    const updated = await this.db
      .update(signalIdentifiers)
      .set({ ciphertext: encrypt(plaintext, this.key) })
      .where(and(eq(signalIdentifiers.hash, hash), eq(signalIdentifiers.ciphertext, oldCiphertext)))
      .returning({ hash: signalIdentifiers.hash })
    return updated.length > 0
  }

  /**
   * Re-encrypt every row still under the previous key to the current key.
   * Rows neither key opens are counted, never read out. Safe to re-run.
   */
  async rotate(): Promise<{ rotated: number; unreadable: number }> {
    let rotated = 0
    let unreadable = 0
    if (!this.previousKey) return { rotated, unreadable }
    const PAGE = 500
    let after = ''
    for (;;) {
      const rows = await this.db
        .select({ hash: signalIdentifiers.hash, ciphertext: signalIdentifiers.ciphertext })
        .from(signalIdentifiers)
        .where(gt(signalIdentifiers.hash, after))
        .orderBy(signalIdentifiers.hash)
        .limit(PAGE)
      if (rows.length === 0) break
      for (const row of rows) {
        const opened = this.open(row.ciphertext)
        if (opened === null) unreadable++
        else if (opened.rotated && (await this.reseal(row.hash, row.ciphertext, opened.plaintext))) rotated++
      }
      after = rows[rows.length - 1].hash
    }
    return { rotated, unreadable }
  }

  async register(hash: string, plaintext: string, type: 'phone' | 'username'): Promise<void> {
    const ciphertext = encrypt(plaintext, this.key)
    await this.db
      .insert(signalIdentifiers)
      .values({ hash, ciphertext, type, createdAt: Date.now() })
      .onConflictDoUpdate({
        target: signalIdentifiers.hash,
        set: { ciphertext, type, createdAt: Date.now() },
      })
  }

  async lookup(hash: string): Promise<StoredIdentifier | null> {
    const rows = await this.db
      .select()
      .from(signalIdentifiers)
      .where(eq(signalIdentifiers.hash, hash))
      .limit(1)

    if (rows.length === 0) return null
    const row = rows[0]
    const opened = this.open(row.ciphertext)
    if (opened === null) return null
    if (opened.rotated) await this.reseal(row.hash, row.ciphertext, opened.plaintext)
    return {
      hash: row.hash,
      plaintext: opened.plaintext,
      type: row.type,
      createdAt: row.createdAt,
    }
  }

  async remove(hash: string): Promise<void> {
    await this.db.delete(signalIdentifiers).where(eq(signalIdentifiers.hash, hash))
  }

  async count(): Promise<number> {
    const result = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(signalIdentifiers)
    return result[0]?.n ?? 0
  }

  async isRegistered(hash: string): Promise<boolean> {
    const result = await this.db
      .select({ hash: signalIdentifiers.hash })
      .from(signalIdentifiers)
      .where(eq(signalIdentifiers.hash, hash))
      .limit(1)
    return result.length > 0
  }
}
