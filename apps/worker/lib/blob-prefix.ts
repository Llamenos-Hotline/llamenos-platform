import type { BlobStorage } from '../types'

/**
 * Delete every object under `prefix`, then list it again and keep going until the
 * listing is empty: that listing, not the delete calls, is the proof nothing
 * remains (files spec #3007 §6, #3005). Returns how many objects it deleted.
 */
export async function deleteBlobPrefix(blobs: Pick<BlobStorage, 'delete' | 'list'>, prefix: string): Promise<number> {
  let deleted = 0
  for (;;) {
    const page = await blobs.list(prefix, { limit: 1000 })
    if (page.objects.length === 0) return deleted
    for (const o of page.objects) {
      await blobs.delete(o.key)
      deleted++
    }
  }
}
