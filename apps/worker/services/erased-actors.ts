/**
 * Which of some pubkeys belong to an account whose erasure deleted its user row (#3672).
 *
 * A `users` row that is gone proves nothing by itself: a hub-chain member can be granted a
 * role before they register, so "no row" is also "not yet". Only the keyed marker
 * (`erased_actors`) an account-deleting erasure leaves is positive evidence of an erasure.
 */
import { eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { erasedActors, users } from '../db/schema'
import { erasedActorMarker } from '../lib/crypto'
import { ErasedIdentityError } from './service-error'

/**
 * Advisory-lock key text guarding one identity key: its audit key (creation, appends, shred),
 * and whether the key may be given a user row. Erasure holds it exclusively, so a create that
 * holds it shared sees the erasure either not started or committed, marker included.
 */
export function auditKeyLockKey(userPubkey: string): string {
  return `auditkey:${userPubkey}`
}

export async function lockIdentityForErasure(
  tx: Pick<Database, 'execute'>,
  pubkey: string,
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${auditKeyLockKey(pubkey)}))`)
}

/**
 * Record that the identity behind `pubkey` was erased: the keyed marker the erased check reads
 * once the account is gone, and the one every creation path refuses (#4185). Written in the same
 * transaction as whatever removed or shredded the account, so the account never reads as one
 * that never existed.
 */
export async function markErasedActor(
  tx: Pick<Database, 'insert'>,
  pubkey: string,
  markerSecret: string | undefined,
): Promise<void> {
  if (!markerSecret) {
    throw new Error('An erased account is marked with HMAC_SECRET, and none was given')
  }
  await tx
    .insert(erasedActors)
    .values({ actorHash: erasedActorMarker(pubkey, markerSecret) })
    .onConflictDoNothing({ target: erasedActors.actorHash })
}

/**
 * Refuse to create anything for `pubkey` when its identity was erased (#4185): the marker an
 * account-deleting or account-anonymising erasure leaves, or a user row that is itself erased.
 * Takes the identity's lock shared, held to commit, so it is ordered against an erasure of the
 * same key. Without HMAC_SECRET the marker cannot be looked up, and a missing secret is a refusal,
 * never "not erased".
 */
export async function assertKeyNotErased(
  tx: Pick<Database, 'execute' | 'select'>,
  pubkey: string,
  markerSecret: string | undefined,
  /** The dev sample seeder puts back the erased, unmarked row its own teardown kept for a chain. */
  options: { allowErasedRow?: boolean } = {},
): Promise<void> {
  if (!markerSecret) {
    throw new Error('Whether a key was erased is read with HMAC_SECRET, and none was given')
  }
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${auditKeyLockKey(pubkey)}))`)
  const [row] = await tx.select({ status: users.status }).from(users).where(eq(users.pubkey, pubkey)).limit(1)
  if (row?.status === 'erased' && !options.allowErasedRow) throw new ErasedIdentityError()
  const [marker] = await tx
    .select({ actorHash: erasedActors.actorHash })
    .from(erasedActors)
    .where(eq(erasedActors.actorHash, erasedActorMarker(pubkey, markerSecret)))
    .limit(1)
  if (marker) throw new ErasedIdentityError()
}

/**
 * Forget the markers of `pubkeys`. For the secret-gated dev surface only: it tears down a fixture
 * cast whose keys exist for one process, so the next seed can ask for the same keys. Never reached
 * from a real route.
 */
export async function forgetErasedActors(
  tx: Pick<Database, 'delete'>,
  pubkeys: readonly string[],
  markerSecret: string | undefined,
): Promise<void> {
  if (pubkeys.length === 0) return
  if (!markerSecret) throw new Error('An erased account is marked with HMAC_SECRET, and none was given')
  await tx.delete(erasedActors).where(inArray(erasedActors.actorHash, pubkeys.map(p => erasedActorMarker(p, markerSecret))))
}

export async function erasedActorsAmong(
  tx: Pick<Database, 'select'>,
  pubkeys: readonly string[],
  markerSecret: string | undefined,
): Promise<Set<string>> {
  if (pubkeys.length === 0 || !markerSecret) return new Set()
  const byMarker = new Map(pubkeys.map(p => [erasedActorMarker(p, markerSecret), p]))
  const rows = await tx
    .select({ actorHash: erasedActors.actorHash })
    .from(erasedActors)
    .where(inArray(erasedActors.actorHash, [...byMarker.keys()]))
  return new Set(rows.map(r => byMarker.get(r.actorHash)!))
}
