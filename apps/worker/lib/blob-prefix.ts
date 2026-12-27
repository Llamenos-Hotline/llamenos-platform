import type { BlobStorage } from '../types'

/** A prefix delete that stopped because a pass deleted nothing new: the store acknowledged deletes it did not perform. */
export class BlobPrefixStalledError extends Error {
  constructor(readonly prefix: string, readonly relisted: number) {
    super(`blob store still lists ${relisted} object(s) under ${prefix} that it acknowledged deleting; stopping, the caller retries later`)
    this.name = 'BlobPrefixStalledError'
  }
}

/**
 * Delete every object under `prefix`, then list it again and keep going until the
 * listing is empty: that listing, not the delete calls, is the proof nothing
 * remains (files spec #3007 §6, #3005). Returns how many objects it deleted.
 *
 * Every pass must make progress: a listing made up entirely of keys this call has
 * already deleted means the store acknowledged deletes it did not perform, and
 * another pass would only repeat them forever. That throws
 * {@link BlobPrefixStalledError}, so the caller keeps its row or tombstone and a
 * later run retries, instead of spinning the periodic cleanup or a hub shred.
 */
export async function deleteBlobPrefix(blobs: Pick<BlobStorage, 'delete' | 'list'>, prefix: string): Promise<number> {
  const deleted = new Set<string>()
  for (;;) {
    const page = await blobs.list(prefix, { limit: 1000 })
    if (page.objects.length === 0) return deleted.size
    const fresh = page.objects.filter(o => !deleted.has(o.key))
    if (fresh.length === 0) throw new BlobPrefixStalledError(prefix, page.objects.length)
    for (const o of fresh) {
      await blobs.delete(o.key)
      deleted.add(o.key)
    }
  }
}
