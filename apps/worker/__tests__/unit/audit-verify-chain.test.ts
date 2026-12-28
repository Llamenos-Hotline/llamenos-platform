import { describe, it, expect } from 'vitest'
import { AuditService } from '../../services/audit'
import { hashAuditEntry } from '../../lib/crypto'
import { auditChainHeads } from '../../db/schema'
import { createMockDb } from './mock-db'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a mock db for AuditService.verifyChain().
 *
 * verifyChain() reads two tables: the chain head (`audit_chain_heads`) and
 * the log itself. The head select is answered from its own per-table queue,
 * so the log queue only carries the log reads, in order:
 *  1. count query → [{ total: N }]
 *  2. tip query (when a head exists) → [{ id, seq, entryHash }]
 *  3. (if offset > 0) predecessor query → [{ entryHash: '...' }]
 *  4. entries query → rows[]
 *
 * `chain` derives the head and the tip from the chain as stored: these tests
 * exercise the walk, so the head agrees with the tip and the walk is what
 * finds (or does not find) a break. The head-fault paths have their own
 * describe block below. `headReads` is one per verifyChain() call —
 * verifyFullChain() re-reads the head on every page.
 */
function setupVerifyDb(chain?: StoredEntry[], headReads = 1) {
  const { db } = createMockDb(['auditLog'])
  if (chain) {
    db.$setTableSelectResults(
      auditChainHeads,
      Array.from({ length: headReads }, () => [headOf(chain)]),
    )
  }
  return { db }
}

/** The head row `log()` would have written for this chain as stored. */
function headOf(chain: StoredEntry[]) {
  const tip = chain[chain.length - 1]
  return { seq: chain.length, entryHash: tip.entryHash }
}

/** The tip query's answer: the chain's last entry, as the head remembers it. */
function tipResult(chain: StoredEntry[]) {
  const tip = chain[chain.length - 1]
  return [{ id: tip.id, seq: chain.length, entryHash: tip.entryHash }]
}

/** Build an audit entry with a valid hash, optionally chained to a previous hash. */
function makeChainEntry(
  id: string,
  action: string,
  createdAt: string,
  previousEntryHash: string | null,
  details: Record<string, unknown> = {},
) {
  const entryHash = hashAuditEntry({
    id,
    action,
    actorPubkey: 'a'.repeat(64),
    createdAt,
    details,
    previousEntryHash: previousEntryHash ?? undefined,
  })
  return {
    id,
    hubId: 'hub-1',
    action,
    actorPubkey: 'a'.repeat(64),
    createdAt: new Date(createdAt),
    details,
    previousEntryHash,
    entryHash,
  }
}

/** The stored row as the database returns it: erasure leaves `details` NULL, which the builder's type excludes. */
type StoredEntry = Omit<ReturnType<typeof makeChainEntry>, 'details'> & {
  details: Record<string, unknown> | null
  erasedAt?: Date | null
}

/** Build a valid 3-entry chain. */
function buildValidChain(): StoredEntry[] {
  const e1 = makeChainEntry('e1', 'login', '2026-01-01T00:00:00.000Z', null)
  const e2 = makeChainEntry('e2', 'noteCreated', '2026-01-01T00:01:00.000Z', e1.entryHash, { note: 'test' })
  const e3 = makeChainEntry('e3', 'logout', '2026-01-01T00:02:00.000Z', e2.entryHash)
  return [e1, e2, e3]
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AuditService.verifyChain', () => {
  it('returns valid for an empty chain', async () => {
    const { db } = setupVerifyDb()
    const service = new AuditService(db as any)

    // No head: a chain that never had entries. count returns 0.
    db.$setTableSelectResults(auditChainHeads, [[]])
    db.$setSelectResults([[{ total: 0 }]])

    const result = await service.verifyChain('hub-1')
    expect(result).toEqual({ valid: true, totalEntries: 0, checkedEntries: 0 })
  })

  it('returns valid for a correct single-entry chain', async () => {
    const chain = buildValidChain().slice(0, 1)
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    // 1. count, 2. tip, 3. entries
    db.$setSelectResults([[{ total: 1 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result).toEqual({ valid: true, totalEntries: 1, checkedEntries: 1 })
  })

  it('returns valid for a correct 3-entry chain', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result).toEqual({ valid: true, totalEntries: 3, checkedEntries: 3 })
  })

  it('detects a tampered entryHash', async () => {
    const chain = buildValidChain()
    // Tamper with e2's stored entryHash
    chain[1] = { ...chain[1], entryHash: 'tampered'.padEnd(64, '0') }
    // Fix e3's previousEntryHash to still point to the tampered hash
    // so that the linkage check passes but the hash check fails on e2
    chain[2] = { ...chain[2], previousEntryHash: chain[1].entryHash }

    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.checkedEntries).toBe(1) // failed at index 1 (e2)
    expect(result.firstBrokenEntry).toBeDefined()
    expect(result.firstBrokenEntry!.id).toBe('e2')
    expect(result.firstBrokenEntry!.seqIndex).toBe(1)
    expect(result.firstBrokenEntry!.reason).toBe('entryHash mismatch')
  })

  it('accepts a GDPR-erased entry in the shape erasure leaves, but still checks its linkage', async () => {
    const chain = buildValidChain()
    // Erasure rewrites actorPubkey to a tombstone, NULLs details and stamps erasedAt; the hash can no longer be recomputed.
    chain[1] = { ...chain[1], actorPubkey: '[erased]', details: null, erasedAt: new Date() }
    const { db } = setupVerifyDb(chain, 3)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])
    expect(await service.verifyChain('hub-1')).toEqual({ valid: true, totalEntries: 3, checkedEntries: 3 })

    // A hub crypto-shred leaves the same shape under its own tombstone.
    const shredded = buildValidChain()
    shredded[1] = { ...shredded[1], actorPubkey: '[shredded]', details: null, erasedAt: new Date() }
    db.$setSelectResults([[{ total: 3 }], tipResult(shredded), shredded])
    expect((await service.verifyChain('hub-1')).valid).toBe(true)

    // ...but breaking the linkage of an erased entry is still caught.
    const broken = buildValidChain()
    broken[1] = { ...broken[1], previousEntryHash: 'x'.repeat(64), actorPubkey: '[erased]', details: null, erasedAt: new Date() }
    db.$setSelectResults([[{ total: 3 }], tipResult(broken), broken])
    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry!.reason).toBe('previousEntryHash mismatch')
  })

  it('does not let a stamped erasedAt excuse an entry that still carries rewritten details', async () => {
    // The bypass: stamp erased_at on a live entry, then rewrite its content.
    const chain = buildValidChain()
    chain[1] = { ...chain[1], actorPubkey: '[erased]', details: { note: 'forged' }, erasedAt: new Date() }
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry!.id).toBe('e2')
    expect(result.firstBrokenEntry!.reason).toBe('erasedAt set on an entry that still carries details')
  })

  it('does not let a stamped erasedAt excuse an entry that still names a real actor', async () => {
    const chain = buildValidChain()
    chain[1] = { ...chain[1], actorPubkey: 'f'.repeat(64), details: null, erasedAt: new Date() }
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry!.id).toBe('e2')
    expect(result.firstBrokenEntry!.reason).toBe('erasedAt set on an entry that still names its actor')
  })

  it('does not accept a tampered entry merely because erasedAt is null', async () => {
    const chain = buildValidChain()
    chain[1] = { ...chain[1], actorPubkey: 'f'.repeat(64), erasedAt: null }
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry!.reason).toBe('entryHash mismatch')
  })

  it('detects a broken previousEntryHash linkage', async () => {
    const chain = buildValidChain()
    // Break e2's previousEntryHash — point it to wrong hash
    const brokenE2 = makeChainEntry(
      'e2', 'noteCreated', '2026-01-01T00:01:00.000Z',
      'wrong-previous-hash'.padEnd(64, '0'),
      { note: 'test' },
    )
    chain[1] = brokenE2

    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry).toBeDefined()
    expect(result.firstBrokenEntry!.id).toBe('e2')
    expect(result.firstBrokenEntry!.seqIndex).toBe(1)
    expect(result.firstBrokenEntry!.reason).toBe('previousEntryHash mismatch')
  })

  it('detects when first entry has a non-null previousEntryHash', async () => {
    // First entry with a previousEntryHash (should be null)
    const chain = [makeChainEntry('e1', 'login', '2026-01-01T00:00:00.000Z', 'should-be-null')]
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    db.$setSelectResults([[{ total: 1 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry!.id).toBe('e1')
    expect(result.firstBrokenEntry!.seqIndex).toBe(0)
    expect(result.firstBrokenEntry!.reason).toBe('previousEntryHash mismatch')
  })

  it('supports limit parameter for batch verification', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    // Only verify first 2 entries; the tip query still reads the whole chain's tip.
    db.$setSelectResults([[{ total: 3 }], tipResult(chain), [chain[0], chain[1]]])

    const result = await service.verifyChain('hub-1', { limit: 2 })
    expect(result).toEqual({ valid: true, totalEntries: 3, checkedEntries: 2 })
  })

  it('supports offset parameter with predecessor lookup', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb(chain)
    const service = new AuditService(db as any)

    // With offset=1: count, tip, predecessor (e1), entries (e2, e3)
    db.$setSelectResults([
      [{ total: 3 }],
      tipResult(chain),
      [{ entryHash: chain[0].entryHash }],
      [chain[1], chain[2]],
    ])

    const result = await service.verifyChain('hub-1', { offset: 1 })
    expect(result).toEqual({ valid: true, totalEntries: 3, checkedEntries: 2 })
  })
})

describe('AuditService.verifyChain head consistency (#3363)', () => {
  it('refuses a chain that is empty but has had entries', async () => {
    const { db } = setupVerifyDb()
    const service = new AuditService(db as any)

    const head = { seq: 3, entryHash: 'a'.repeat(64) }
    db.$setTableSelectResults(auditChainHeads, [[head]])
    // count 0; the tip query finds nothing.
    db.$setSelectResults([[{ total: 0 }], []])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.checkedEntries).toBe(0)
    expect(result.firstBrokenEntry).toMatchObject({
      id: '',
      expected: head.entryHash,
      actual: null,
      reason: 'chain is empty but has had entries',
    })
  })

  it('refuses a chain whose tip is older than the head', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb()
    const service = new AuditService(db as any)

    // The head remembers 5 appends; only 3 entries remain.
    db.$setTableSelectResults(auditChainHeads, [[{ seq: 5, entryHash: 'a'.repeat(64) }]])
    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.checkedEntries).toBe(0)
    expect(result.firstBrokenEntry!.reason).toBe('chain tip is older than the last entry ever appended')
  })

  it('refuses a chain whose tip was replaced at the head seq', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb()
    const service = new AuditService(db as any)

    // Same seq as the tip, another hash: the end was rewritten, not truncated.
    db.$setTableSelectResults(auditChainHeads, [[{ seq: 3, entryHash: 'a'.repeat(64) }]])
    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.checkedEntries).toBe(0)
    expect(result.firstBrokenEntry).toMatchObject({
      id: 'e3',
      expected: 'a'.repeat(64),
      actual: chain[2].entryHash,
      reason: 'chain tip was replaced',
    })
  })

  it('refuses a chain that has entries but no head row', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb()
    const service = new AuditService(db as any)

    db.$setTableSelectResults(auditChainHeads, [[]])
    db.$setSelectResults([[{ total: 3 }], tipResult(chain)])

    const result = await service.verifyChain('hub-1')
    expect(result.valid).toBe(false)
    expect(result.checkedEntries).toBe(0)
    expect(result.firstBrokenEntry).toMatchObject({
      id: 'e3',
      expected: null,
      actual: chain[2].entryHash,
      reason: 'chain has entries but no head',
    })
  })

  it('accepts a tip newer than the head — a previous release appended without writing it', async () => {
    const chain = buildValidChain()
    const { db } = setupVerifyDb()
    const service = new AuditService(db as any)

    // The head names e1; the chain has grown past it legitimately.
    db.$setTableSelectResults(auditChainHeads, [[{ seq: 1, entryHash: chain[0].entryHash }]])
    db.$setSelectResults([[{ total: 3 }], tipResult(chain), chain])

    const result = await service.verifyChain('hub-1')
    expect(result).toEqual({ valid: true, totalEntries: 3, checkedEntries: 3 })
  })
})

describe('AuditService.verifyFullChain', () => {
  it('verifies a chain across several pages, linking each page to its predecessor', async () => {
    const chain = buildValidChain()
    const [e1, e2, e3] = chain
    const { db } = setupVerifyDb(chain, 2)
    const service = new AuditService(db as any)

    db.$setSelectResults([
      [{ total: 3 }], tipResult(chain), [e1, e2], // page 1
      [{ total: 3 }], tipResult(chain), [{ entryHash: e2.entryHash }], [e3], // page 2: count, tip, predecessor, entries
    ])

    expect(await service.verifyFullChain('hub-1', 2)).toEqual({ valid: true, totalEntries: 3, checkedEntries: 3 })
  })

  it('reports a break found on a later page at its absolute position', async () => {
    const [e1, e2] = buildValidChain()
    const forked = makeChainEntry('e3', 'logout', '2026-01-01T00:02:00.000Z', e1.entryHash) // chains from e1, not e2
    const chain = [e1, e2, forked]
    const { db } = setupVerifyDb(chain, 2)
    const service = new AuditService(db as any)

    db.$setSelectResults([
      [{ total: 3 }], tipResult(chain), [e1, e2],
      [{ total: 3 }], tipResult(chain), [{ entryHash: e2.entryHash }], [forked],
    ])

    const result = await service.verifyFullChain('hub-1', 2)
    expect(result.valid).toBe(false)
    expect(result.firstBrokenEntry).toMatchObject({ id: 'e3', seqIndex: 2, reason: 'previousEntryHash mismatch' })
    expect(result.checkedEntries).toBe(2)
  })
})
