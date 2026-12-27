/**
 * `deleteBlobPrefix` (files spec #3007 §6): the listing, not the delete calls, is
 * the proof nothing remains, and every pass must make progress — a store that
 * acknowledges deletes but keeps listing the objects must stop the loop loudly,
 * not spin the periodic cleanup or a hub shred forever.
 */
import { describe, expect, it } from 'vitest'
import { BlobPrefixStalledError, deleteBlobPrefix } from './blob-prefix'
import type { BlobStorage } from '../types'

type Store = Pick<BlobStorage, 'delete' | 'list'> & { deletes: string[]; lists: number }

/** A bucket over `keys`. `honour` decides whether a delete really removes the object. */
function store(keys: string[], honour: (key: string) => boolean = () => true, pageSize = 1000): Store {
  const held = new Set(keys)
  const s: Store = {
    deletes: [],
    lists: 0,
    async delete(key) {
      s.deletes.push(key)
      if (honour(key)) held.delete(key)
    },
    async list(prefix, opts) {
      s.lists++
      const limit = Math.min(opts?.limit ?? 1000, pageSize)
      const objects = [...held].filter(k => k.startsWith(prefix)).sort().slice(0, limit)
      return { objects: objects.map(key => ({ key, size: 1, lastModified: new Date() })), nextCursor: undefined }
    },
  }
  return s
}

const keysUnder = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}seg-${String(i).padStart(6, '0')}`)

describe('deleteBlobPrefix', () => {
  it('deletes every object under the prefix across pages and stops at an empty listing', async () => {
    const p = 'hubs/h/files/f/'
    const s = store([...keysUnder(p, 5), 'hubs/h/files/other/seg-000000'], undefined, 2)
    expect(await deleteBlobPrefix(s, p)).toBe(5)
    expect(s.deletes).toEqual(keysUnder(p, 5))
    // Three pages of at most two, then the empty listing that proves it.
    expect(s.lists).toBe(4)
    expect((await s.list(p)).objects).toEqual([])
    expect((await s.list('hubs/h/files/other/')).objects).toHaveLength(1)
  })

  it('throws, without spinning, when a store acknowledges deletes but keeps listing the objects', async () => {
    const p = 'hubs/h/files/f/'
    const s = store(keysUnder(p, 3), () => false)
    const err = await deleteBlobPrefix(s, p).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BlobPrefixStalledError)
    expect((err as BlobPrefixStalledError).relisted).toBe(3)
    // One pass that deleted, one that found nothing new: each object was deleted once.
    expect(s.lists).toBe(2)
    expect(s.deletes).toEqual(keysUnder(p, 3))
  })

  it('keeps going while a pass makes progress, and stops once one object is all that is relisted', async () => {
    const p = 'hubs/h/files/f/'
    const stuck = `${p}seg-000001`
    const s = store(keysUnder(p, 4), k => k !== stuck, 2)
    const err = await deleteBlobPrefix(s, p).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BlobPrefixStalledError)
    // Every object was attempted once; only the stuck one is still listed.
    expect([...s.deletes].sort()).toEqual(keysUnder(p, 4))
    expect((await s.list(p)).objects.map(o => o.key)).toEqual([stuck])
  })
})
