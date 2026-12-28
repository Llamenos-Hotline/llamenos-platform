/**
 * Which of some pubkeys belong to an account whose erasure deleted its user row (#3672).
 *
 * A `users` row that is gone proves nothing by itself: a hub-chain member can be granted a
 * role before they register, so "no row" is also "not yet". Only the keyed marker
 * (`erased_actors`) an account-deleting erasure leaves is positive evidence of an erasure.
 */
import { inArray } from 'drizzle-orm'
import type { Database } from '../db'
import { erasedActors } from '../db/schema'
import { erasedActorMarker } from '../lib/crypto'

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
