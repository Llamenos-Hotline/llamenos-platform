import { describe, it, expect, vi } from 'vitest'
import { TagsService } from '../../services/tags'
import { ServiceError } from '../../services/service-error'
import type { HubTier, StoredSealedTier } from '@protocol/schemas/sealed'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTagRow(overrides: Partial<{
  id: string
  hubId: string
  name: string
  color: string
  sealedBlob: string
  createdBy: string
  createdAt: Date
}> = {}) {
  return {
    id: 'tag-1',
    hubId: 'hub-1',
    name: 'urgent',
    color: '#6b7280',
    sealedBlob: 'ab'.repeat(542),
    createdBy: 'pk-admin',
    createdAt: new Date('2026-01-01'),
    cryptoFormat: 2,
    ...overrides,
  }
}

/** A `hub`-tier value as a write carries it; the write guard is the fake's. */
const SEALED: HubTier = { tier: 4, blob: 'cd'.repeat(542), headers: [] }

/**
 * The group-keys service as TagsService uses it: the write guard and header
 * store (exercised against the chain in the integration tier), and the read
 * of each row's stored tier.
 */
function fakeGroupKeys() {
  return {
    putHubValue: vi.fn().mockResolvedValue(undefined),
    deleteHeaders: vi.fn().mockResolvedValue(undefined),
    hubValues: vi.fn(async (_hubId: string, _type: string, rows: { id: string; sealedBlob: string }[]) =>
      new Map<string, StoredSealedTier>(rows.map(r => [r.id, { format: 2, tier: 4, blob: r.sealedBlob, headers: [] }]))),
  }
}

/** A select chain that resolves `rows` whether or not it is ordered. */
function selectReturning(rows: unknown[]) {
  const where = Object.assign(Promise.resolve(rows), { orderBy: vi.fn().mockResolvedValue(rows) })
  return vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue(where) }) })
}

function makeDb(opts: { selectRows?: unknown[]; updateReturns?: unknown[]; deleteReturns?: unknown[] } = {}) {
  const insertValues = vi.fn().mockResolvedValue(undefined)
  const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(opts.updateReturns ?? []) }) })
  const db = {
    insert: vi.fn().mockReturnValue({ values: insertValues }),
    select: selectReturning(opts.selectRows ?? []),
    update: vi.fn().mockReturnValue({ set }),
    delete: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(opts.deleteReturns ?? []) }) }),
    transaction: vi.fn(),
  }
  db.transaction.mockImplementation((cb: (tx: typeof db) => Promise<unknown>) => cb(db))
  return { db, insertValues, set }
}

// ---------------------------------------------------------------------------
// createTag
// ---------------------------------------------------------------------------

describe('TagsService — createTag', () => {
  it('inserts the row with its blob, guards the headers, and returns it with its sealed value', async () => {
    const { db, insertValues } = makeDb({ selectRows: [makeTagRow({ id: 'tag-new', sealedBlob: SEALED.blob })] })
    const keys = fakeGroupKeys()

    const svc = new TagsService(db as never, keys as never)
    const result = await svc.createTag({ id: 'tag-new', hubId: 'hub-1', name: 'urgent', sealed: SEALED, createdBy: 'pk-admin' })

    expect(insertValues.mock.calls[0]![0]).toMatchObject({ id: 'tag-new', hubId: 'hub-1', name: 'urgent', sealedBlob: SEALED.blob })
    // The write guard runs in the same transaction, as a `tag` document of that hub.
    expect(keys.putHubValue).toHaveBeenCalledWith(db, 'hub-1', 'tag', 'tag-new', SEALED)
    expect(result.id).toBe('tag-new')
    expect(result.sealed).toEqual({ format: 2, tier: 4, blob: SEALED.blob, headers: [] })
    expect(result).not.toHaveProperty('sealedBlob')
  })

  it('uses default color when none provided', async () => {
    const { db, insertValues } = makeDb({ selectRows: [makeTagRow()] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    await svc.createTag({ id: 'tag-1', hubId: 'hub-1', name: 'urgent', sealed: SEALED, createdBy: 'pk-admin' })

    expect((insertValues.mock.calls[0]![0] as { color: string }).color).toBe('#6b7280')
  })

  it('uses provided color', async () => {
    const { db, insertValues } = makeDb({ selectRows: [makeTagRow({ color: '#ff0000' })] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    await svc.createTag({ id: 'tag-1', hubId: 'hub-1', name: 'hot', color: '#ff0000', sealed: SEALED, createdBy: 'pk-admin' })

    expect((insertValues.mock.calls[0]![0] as { color: string }).color).toBe('#ff0000')
  })

  it('surfaces a write-guard refusal', async () => {
    const { db } = makeDb()
    const keys = fakeGroupKeys()
    keys.putHubValue.mockRejectedValue(new ServiceError(400, 'stale epoch'))
    const svc = new TagsService(db as never, keys as never)

    await expect(svc.createTag({ id: 'tag-1', hubId: 'hub-1', name: 'x', sealed: SEALED, createdBy: 'pk-admin' }))
      .rejects.toMatchObject({ status: 400 })
  })
})

// ---------------------------------------------------------------------------
// getTag / listTags
// ---------------------------------------------------------------------------

describe('TagsService — getTag', () => {
  it('returns the tag with its sealed value', async () => {
    const { db } = makeDb({ selectRows: [makeTagRow()] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    const result = await svc.getTag('tag-1', 'hub-1')
    expect(result.id).toBe('tag-1')
    expect(result.sealed.blob).toBe(makeTagRow().sealedBlob)
  })

  it('throws 404 when tag not found', async () => {
    const { db } = makeDb({ selectRows: [] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    await expect(svc.getTag('nonexistent', 'hub-1')).rejects.toThrow(ServiceError)
    await expect(svc.getTag('nonexistent', 'hub-1')).rejects.toMatchObject({ status: 404 })
  })
})

describe('TagsService — listTags', () => {
  it('returns tags ordered by name', async () => {
    const { db } = makeDb({ selectRows: [makeTagRow({ id: 'tag-1', name: 'a' }), makeTagRow({ id: 'tag-2', name: 'b' })] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    const result = await svc.listTags('hub-1')
    expect(result).toHaveLength(2)
    expect(result[0]!.name).toBe('a')
    expect(result[1]!.sealed.blob).toBe(makeTagRow().sealedBlob)
  })

  it('returns empty array when no tags', async () => {
    const { db } = makeDb({ selectRows: [] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    expect(await svc.listTags('hub-1')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// updateTag
// ---------------------------------------------------------------------------

describe('TagsService — updateTag', () => {
  it('returns existing tag when no updates provided', async () => {
    const { db } = makeDb({ selectRows: [makeTagRow()] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    const result = await svc.updateTag('tag-1', 'hub-1', {})
    expect(result.id).toBe('tag-1')
    expect(db.update).not.toHaveBeenCalled()
  })

  it('replaces the sealed value and guards its new headers', async () => {
    const { db, set } = makeDb({ selectRows: [makeTagRow({ sealedBlob: SEALED.blob })], updateReturns: [{ id: 'tag-1' }] })
    const keys = fakeGroupKeys()
    const svc = new TagsService(db as never, keys as never)
    const result = await svc.updateTag('tag-1', 'hub-1', { sealed: SEALED })
    expect(set.mock.calls[0]![0]).toEqual({ sealedBlob: SEALED.blob })
    expect(keys.putHubValue).toHaveBeenCalledWith(db, 'hub-1', 'tag', 'tag-1', SEALED)
    expect(result.sealed.blob).toBe(SEALED.blob)
  })

  it('updates color without touching the sealed value', async () => {
    const { db, set } = makeDb({ selectRows: [makeTagRow({ color: '#abc123' })], updateReturns: [{ id: 'tag-1' }] })
    const keys = fakeGroupKeys()
    const svc = new TagsService(db as never, keys as never)
    const result = await svc.updateTag('tag-1', 'hub-1', { color: '#abc123' })
    expect(set.mock.calls[0]![0]).toEqual({ color: '#abc123' })
    expect(keys.putHubValue).not.toHaveBeenCalled()
    expect(result.color).toBe('#abc123')
  })

  it('throws 404 when tag not found on update', async () => {
    const { db } = makeDb({ updateReturns: [] })
    const svc = new TagsService(db as never, fakeGroupKeys() as never)
    await expect(svc.updateTag('nonexistent', 'hub-1', { color: '#000' })).rejects.toThrow(ServiceError)
  })
})

// ---------------------------------------------------------------------------
// deleteTag
// ---------------------------------------------------------------------------

describe('TagsService — deleteTag', () => {
  it('deletes the tag and its headers', async () => {
    const { db } = makeDb({ deleteReturns: [{ id: 'tag-1' }] })
    const keys = fakeGroupKeys()
    const svc = new TagsService(db as never, keys as never)
    await expect(svc.deleteTag('tag-1', 'hub-1')).resolves.toBeUndefined()
    expect(keys.deleteHeaders).toHaveBeenCalledWith(db, { hub: 'hub-1', typeRef: 'tag' }, ['tag-1'])
  })

  it('throws 404 when tag not found on delete', async () => {
    const { db } = makeDb({ deleteReturns: [] })
    const keys = fakeGroupKeys()
    const svc = new TagsService(db as never, keys as never)
    await expect(svc.deleteTag('nonexistent', 'hub-1')).rejects.toThrow(ServiceError)
    expect(keys.deleteHeaders).not.toHaveBeenCalled()
  })
})
