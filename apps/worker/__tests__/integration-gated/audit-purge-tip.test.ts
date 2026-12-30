/**
 * Issue #3363: the audit retention purge keeps the chain tip, takes the chain
 * lock, and a chain that lost its end is refused rather than restarted at seq 1.
 * Against real PostgreSQL and the real migrations.
 */
import { eq, asc, sql } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import { scrapeValue } from '../helpers/metrics-scrape'
import * as schema from '../../db/schema'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { freshHubDb } from './hub-shred-helpers'
import { RetentionService } from '../../services/retention'
import { DeletionService } from '../../services/deletion'
import { RETENTION_STARTING_LIMITS, resolveLimits } from '../../services/retention-limits'
import type { ProviderMediaEraser } from '../../services/provider-recordings'

const fresh = freshHubDb('audit_purge_tip')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const DAY = 24 * 60 * 60 * 1000
const ago = (days: number) => new Date(Date.now() - days * DAY)
const ACTOR = 'ab'.repeat(32)
const AUDIT_FLOOR = 730

const noProviderMedia = {
  deleteForCalls: async () => ({ deleted: 0, failed: [] }),
  deleteForHub: async () => ({ deleted: 0, failed: [] }),
} as unknown as ProviderMediaEraser

let hubCounter = 0
async function createHub(requestedId?: string): Promise<string> {
  const id = requestedId ?? `hub-audpurge-${++hubCounter}-${Math.random().toString(36).slice(2, 8)}`
  await fresh.hubs.createHubWithoutChain({
    id, name: id, slug: id, status: 'active', createdBy: 'integration-test',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  // Drop whatever the hub's creation appended: each test seeds its own chain.
  await fresh.db.delete(schema.auditLog).where(eq(schema.auditLog.hubId, id))
  await fresh.db.delete(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, id))
  return id
}

function retentionService() {
  const deletion = new DeletionService(fresh.db, {
    blobs: { delete: async () => {}, list: async () => ({ objects: [] }) },
    incidents: { signal: vi.fn(), signalPlatform: vi.fn() } as never,
  })
  return new RetentionService(fresh.db, deletion)
}

/** The audit step alone, so a test names the cutoff instead of waiting out a window. */
function purgeAudit(svc: RetentionService, hubId: string, cutoff: Date): Promise<{ deleted: number; kept: number }> {
  return (svc as unknown as {
    purgeAuditLog(ctx: { hubId: string; cutoff: Date }): Promise<{ deleted: number; kept: number }>
  }).purgeAuditLog({ hubId, cutoff })
}

async function chainOf(hubId: string) {
  return await fresh.db.select().from(schema.auditLog)
    .where(eq(schema.auditLog.hubId, hubId)).orderBy(asc(schema.auditLog.seq))
}

/** Every survivor after the first is chained to the survivor right before it. */
function expectContiguous(rows: Awaited<ReturnType<typeof chainOf>>) {
  for (let i = 1; i < rows.length; i++) {
    expect(rows[i].seq, `seq gap before ${rows[i].id}`).toBe(rows[i - 1].seq + 1)
    expect(rows[i].previousEntryHash, `entry ${rows[i].seq} chains to a hash that is not its predecessor's`)
      .toBe(rows[i - 1].entryHash)
  }
}

describe('the audit purge never deletes the chain tip (#3363)', () => {
  it('a hub quiet for longer than its window keeps its tip, and the next append continues from it', async () => {
    const hubId = await createHub()
    for (let i = 0; i < 4; i++) await fresh.audit.log('shiftCreated', ACTOR, { i }, hubId, ago(900 - i))
    const before = await chainOf(hubId)
    const tip = before[before.length - 1]

    const { deleted } = await purgeAudit(retentionService(), hubId, ago(AUDIT_FLOOR))

    expect(deleted).toBe(3)
    const after = await chainOf(hubId)
    expect(after.map((r) => r.id)).toEqual([tip.id])

    const next = await fresh.audit.log('retentionPurgeExecuted', 'system', {}, hubId)
    expect(next.seq).toBe(tip.seq + 1)
    expect(next.previousEntryHash).toBe(tip.entryHash)
  })

  it('through executePurge, the purge\'s own record chains to the surviving tip', async () => {
    const hubId = await createHub()
    for (let i = 0; i < 3; i++) await fresh.audit.log('shiftCreated', ACTOR, { i }, hubId, ago(1000 - i))
    const tip = (await chainOf(hubId)).at(-1)!

    await retentionService().executePurge(fresh.audit, noProviderMedia)

    const rows = await chainOf(hubId)
    const own = rows.find((r) => r.action === 'retentionPurgeExecuted' && (r.details as { category?: string })?.category === 'audit_log')
    expect(own, 'the purge records itself').toBeDefined()
    expect(rows[0].id).toBe(tip.id)
    expect(own!.seq).toBeGreaterThan(tip.seq)
    expectContiguous(rows)
  })

  it('deletes a prefix in append order: an old-stamped entry behind a newer one is not left as a hole', async () => {
    const hubId = await createHub()
    await fresh.audit.log('noteCreated', ACTOR, {}, hubId, ago(900))
    await fresh.audit.log('noteEdited', ACTOR, {}, hubId, ago(10)) // inside the window
    await fresh.audit.log('callAnswered', ACTOR, {}, hubId, ago(900)) // stamped old, appended after noteEdited
    await fresh.audit.log('callEnded', ACTOR, {}, hubId, ago(5))

    await purgeAudit(retentionService(), hubId, ago(AUDIT_FLOOR))

    const rows = await chainOf(hubId)
    expect(rows.map((r) => r.action)).toEqual(['noteEdited', 'callAnswered', 'callEnded'])
    expectContiguous(rows)
  })

  it('waits for the chain lock an append holds, and deletes nothing until it is released', async () => {
    const hubId = await createHub()
    for (let i = 0; i < 3; i++) await fresh.audit.log('shiftClockIn', ACTOR, { i }, hubId, ago(900 - i))

    let purge!: Promise<{ deleted: number; kept: number }>
    await fresh.raw.begin(async (holder) => {
      // The lock `log()` takes, held by a separate connection as an append in flight would.
      await holder`SELECT pg_advisory_xact_lock(hashtext(${`audit:${hubId}`}))`
      purge = purgeAudit(retentionService(), hubId, ago(AUDIT_FLOOR))
      // Event-based: the purge is a waiter on an advisory lock, not a timer.
      await vi.waitFor(async () => {
        const [{ n }] = await holder`
          SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND objid = hashtext(${`audit:${hubId}`})
        `
        expect(n).toBe(1)
      }, { timeout: 15_000 })
      expect(await holder`SELECT 1 FROM audit_log WHERE hub_id = ${hubId}`).toHaveLength(3)
    })

    expect((await purge).deleted).toBe(2)
  })

  it('an append racing the purge is never chained to a deleted hash', async () => {
    for (let round = 0; round < 5; round++) {
      const hubId = await createHub()
      for (let i = 0; i < 3; i++) await fresh.audit.log('shiftClockIn', ACTOR, { i }, hubId, ago(900 - i))
      const svc = retentionService()
      const purge = () => purgeAudit(svc, hubId, ago(AUDIT_FLOOR))

      await Promise.all([
        ...Array.from({ length: 6 }, (_, i) => fresh.audit.log('shiftClockOut', ACTOR, { i }, hubId, ago(1))),
        purge(),
        purge(),
      ])

      const rows = await chainOf(hubId)
      // 6 live entries, plus the old tip when the purge ran before any of them.
      expect(rows.length).toBeGreaterThanOrEqual(6)
      expectContiguous(rows)
      expect(rows.filter((r) => r.action === 'shiftClockOut')).toHaveLength(6)
    }
  })
  it('a faulted chain neither receives an audit entry nor stops another hub\'s purge', async () => {
    const faulted = await createHub()
    const healthy = await createHub()
    await fresh.audit.log('shiftClockIn', ACTOR, {}, faulted)
    await fresh.raw`DELETE FROM audit_log WHERE hub_id = ${faulted}`
    for (const hubId of [faulted, healthy]) {
      await fresh.db.insert(schema.notes).values({
        hubId, authorPubkey: ACTOR, encryptedContent: 'sealed', createdAt: ago(800),
      })
    }
    const before = await scrapeValue('llamenos_retention_audit_failures_total')
    const stderr = vi.spyOn(process.stderr, 'write')

    const results = await retentionService().executePurge(fresh.audit, noProviderMedia)

    expect(results).toContainEqual(expect.objectContaining({ hubId: faulted, category: 'notes', deletedCount: 1 }))
    expect(results).toContainEqual(expect.objectContaining({ hubId: healthy, category: 'notes', deletedCount: 1 }))
    expect(await fresh.db.select().from(schema.notes).where(eq(schema.notes.hubId, healthy))).toHaveLength(0)
    expect(await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.hubId, faulted))).toHaveLength(0)
    // The refused append, and the emptied chain's skipped audit purge.
    expect(await scrapeValue('llamenos_retention_audit_failures_total')).toBe(before + 2)
    // The refused append's log line is the only record of what the job deleted.
    const logged = stderr.mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes('Retention purge audit append failed'))
      .map((line) => JSON.parse(line))
    stderr.mockRestore()
    expect(logged).toEqual([expect.objectContaining({
      hubId: faulted, category: 'notes', deletedCount: 1, keptCount: 0, retentionDays: expect.any(Number),
    })])
  })

  it.each([
    ['its tip removed', (tip: string) => fresh.raw`DELETE FROM audit_log WHERE id = ${tip}`],
    ['its tip replaced', (tip: string) => fresh.raw`UPDATE audit_log SET entry_hash = ${'0'.repeat(64)} WHERE id = ${tip}`],
  ])('deletes no audit row of a chain with %s, and counts a failure', async (_label, damage) => {
    // No chain an earlier test left faulted, so the failure counted is this one's.
    await fresh.db.delete(schema.auditChainHeads)
    await fresh.db.delete(schema.auditLog)
    const hubId = await createHub()
    for (let i = 0; i < 3; i++) await fresh.audit.log('shiftCreated', ACTOR, { i }, hubId, ago(900 - i))
    await damage((await chainOf(hubId)).at(-1)!.id)
    const before = await chainOf(hubId)
    const failures = await scrapeValue('llamenos_retention_audit_failures_total')

    const results = await retentionService().executePurge(fresh.audit, noProviderMedia)

    expect(await chainOf(hubId)).toEqual(before)
    expect(results.filter((r) => r.hubId === hubId && r.category === 'audit_log')).toEqual([])
    expect(await scrapeValue('llamenos_retention_audit_failures_total')).toBe(failures + 1)
  })

  it('keeps the platform and platform-named hub chains separate, including hub deletion', async () => {
    const hubId = await createHub('platform')
    const platformFirst = await fresh.audit.log('settingsUpdated', 'system')
    const hubFirst = await fresh.audit.log('settingsUpdated', 'system', {}, hubId)
    const platformSecond = await fresh.audit.log('settingsUpdated', 'system')
    const hubSecond = await fresh.audit.log('settingsUpdated', 'system', {}, hubId)

    expect(platformSecond.previousEntryHash).toBe(platformFirst.entryHash)
    expect(hubSecond.previousEntryHash).toBe(hubFirst.entryHash)
    expect((await fresh.audit.verifyChain(undefined)).valid).toBe(true)
    expect((await fresh.audit.verifyChain(hubId)).valid).toBe(true)
    const listed = await fresh.audit.listChainHubIds()
    expect(listed).toContain(null)
    expect(listed).toContain(hubId)
    expect(await fresh.db.select().from(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, ':platform'))).toHaveLength(1)
    expect(await fresh.db.select().from(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, hubId))).toHaveLength(1)

    await fresh.hubs.purgeHub(hubId, { eraseForHub: async () => {} } as never)

    const [platformHead] = await fresh.db.select().from(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, ':platform'))
    expect(platformHead).toMatchObject({ seq: platformSecond.seq, entryHash: platformSecond.entryHash })
    expect(await fresh.db.select().from(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, hubId))).toHaveLength(0)
    const listedAfterPurge = await fresh.audit.listChainHubIds()
    expect(listedAfterPurge).toContain(null)
    expect(listedAfterPurge).not.toContain(hubId)
    const platformThird = await fresh.audit.log('settingsUpdated', 'system')
    expect(platformThird.previousEntryHash).toBe(platformSecond.entryHash)
    expect((await fresh.audit.verifyChain(undefined)).valid).toBe(true)
  })
})

describe('a chain that lost its end is refused, never restarted at seq 1 (#3363)', () => {
  it('refuses to append to an emptied chain that once had entries', async () => {
    const hubId = await createHub()
    await fresh.audit.log('shiftCreated', ACTOR, {}, hubId)
    await fresh.raw`DELETE FROM audit_log WHERE hub_id = ${hubId}`

    await expect(fresh.audit.log('shiftCreated', ACTOR, {}, hubId)).rejects.toMatchObject({ status: 500 })
    expect(await chainOf(hubId)).toHaveLength(0)
  })

  it('refuses to append when the tip was removed and older entries remain', async () => {
    const hubId = await createHub()
    await fresh.audit.log('userAdded', ACTOR, {}, hubId)
    const two = await fresh.audit.log('userRemoved', ACTOR, {}, hubId)
    await fresh.raw`DELETE FROM audit_log WHERE id = ${two.id}`

    await expect(fresh.audit.log('userAdded', ACTOR, {}, hubId)).rejects.toMatchObject({ status: 500 })
  })

  it('refuses to append when the tip was replaced by an entry with another hash', async () => {
    const hubId = await createHub()
    await fresh.audit.log('userAdded', ACTOR, {}, hubId)
    const two = await fresh.audit.log('userRemoved', ACTOR, {}, hubId)
    await fresh.raw`UPDATE audit_log SET entry_hash = ${'0'.repeat(64)} WHERE id = ${two.id}`

    await expect(fresh.audit.log('userAdded', ACTOR, {}, hubId)).rejects.toMatchObject({ status: 500 })
    expect((await fresh.audit.verifyChain(hubId)).valid).toBe(false)
  })

  it('verifyChain reports a chain whose tip is gone, including an empty one', async () => {
    const hubId = await createHub()
    await fresh.audit.log('userAdded', ACTOR, {}, hubId)
    const two = await fresh.audit.log('userRemoved', ACTOR, {}, hubId)
    expect((await fresh.audit.verifyChain(hubId)).valid).toBe(true)

    await fresh.raw`DELETE FROM audit_log WHERE id = ${two.id}`
    expect((await fresh.audit.verifyChain(hubId)).valid).toBe(false)

    await fresh.raw`DELETE FROM audit_log WHERE hub_id = ${hubId}`
    expect((await fresh.audit.verifyChain(hubId)).valid).toBe(false)
    expect(await fresh.audit.listChainHubIds()).toContain(hubId)
  })

  it('a purged hub takes its head with it', async () => {
    const hubId = await createHub()
    await fresh.audit.log('userAdded', ACTOR, {}, hubId)
    expect(await fresh.db.select().from(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, hubId))).toHaveLength(1)

    await fresh.hubs.purgeHub(hubId, { eraseForHub: async () => {} } as never)

    expect(await fresh.db.select().from(schema.auditChainHeads).where(eq(schema.auditChainHeads.chainKey, hubId))).toHaveLength(0)
    expect(await chainOf(hubId)).toHaveLength(0)
  })

  it('runs the migration file\'s backfill, with distinct platform and platform-named hub heads', async () => {
    await fresh.db.delete(schema.auditChainHeads)
    await fresh.db.delete(schema.auditLog)
    const hubId = await createHub('platform')
    await fresh.audit.log('userAdded', ACTOR, {}, hubId)
    const hubTip = await fresh.audit.log('userRemoved', ACTOR, {}, hubId)
    const platformTip = await fresh.audit.log('settingsUpdated', 'system')
    await fresh.db.delete(schema.auditChainHeads)

    const migration = readFileSync(
      new URL('../../../../drizzle/migrations/20261228095740_audit_chain_heads.sql', import.meta.url),
      'utf8',
    )
    const backfill = migration.split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .find((statement) => statement.includes('INSERT INTO "audit_chain_heads"'))
    if (!backfill) throw new Error('audit head backfill missing from migration')
    await fresh.raw.unsafe(backfill)

    const heads = await fresh.db.select().from(schema.auditChainHeads)
    expect(heads).toHaveLength(2)
    expect(heads.find((head) => head.chainKey === hubId)).toMatchObject({ seq: hubTip.seq, entryHash: hubTip.entryHash })
    expect(heads.find((head) => head.chainKey === ':platform')).toMatchObject({ seq: platformTip.seq, entryHash: platformTip.entryHash })
  })
})

describe('the audit category has its own floor (#3363)', () => {
  it('starts at 730 days, above the general 30-day floor', () => {
    expect(RETENTION_STARTING_LIMITS.audit_log.floorDays).toBe(AUDIT_FLOOR)
    expect(RETENTION_STARTING_LIMITS.notes.floorDays).toBe(30)
  })

  it('refuses a platform floor for the audit log below 730 days', async () => {
    await expect(retentionService().upsertLimits([{ category: 'audit_log', minRetentionDays: 90 }], 'operator'))
      .rejects.toMatchObject({ status: 400 })
    expect((await retentionService().getLimits()).audit_log.floorDays).toBe(AUDIT_FLOOR)
  })

  it('refuses a hub setting for the audit log below 730 days', async () => {
    const hubId = await createHub()
    await expect(retentionService().upsertSettings(hubId, [{ category: 'audit_log', retentionDays: 365 }], 'admin'))
      .rejects.toMatchObject({ status: 400 })
    await retentionService().upsertSettings(hubId, [{ category: 'audit_log', retentionDays: AUDIT_FLOOR }], 'admin')
  })

  it('a stored operator row below the floor still resolves to it, with the range ordered', () => {
    const l = resolveLimits('audit_log', { category: 'audit_log', minRetentionDays: 30, defaultRetentionDays: 90, maxRetentionDays: 365 })
    expect(l).toEqual({ floorDays: AUDIT_FLOOR, defaultDays: AUDIT_FLOOR, maxDays: AUDIT_FLOOR })
  })

  it('the purge honours the floor over a hub setting stored below it', async () => {
    const hubId = await createHub()
    await fresh.db.update(schema.retentionSettings).set({ retentionDays: 30 })
      .where(sql`${schema.retentionSettings.hubId} = ${hubId} AND ${schema.retentionSettings.category} = 'audit_log'`)
    await fresh.audit.log('callMissed', ACTOR, {}, hubId, ago(200))
    await fresh.audit.log('callAnswered', ACTOR, {}, hubId, ago(1))

    await retentionService().executePurge(fresh.audit, noProviderMedia)

    expect((await chainOf(hubId)).map((r) => r.action)).toContain('callMissed')
  })
})
