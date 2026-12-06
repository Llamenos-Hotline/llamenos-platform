import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { AuditLogger, AUDIT_RETENTION_MS } from './audit'
import { signalAuditLog } from './db/schema'
import { createTestDb } from './test-helpers'

describe('AuditLogger', () => {
  let ctx: Awaited<ReturnType<typeof createTestDb>>
  let audit: AuditLogger

  beforeAll(async () => {
    ctx = await createTestDb('audit')
    audit = new AuditLogger(ctx.db)
  })
  beforeEach(async () => {
    await ctx.truncateAll()
  })
  afterAll(async () => {
    await ctx.cleanup()
  })

  test('a free-text code is not stored, only an unclassified marker', async () => {
    await audit.log({
      action: 'notify_failed',
      success: false,
      errorCode: 'Bridge 400: Unregistered user +15551234567' as never,
    })
    const [row] = await ctx.db.select().from(signalAuditLog)
    expect(row.errorMessage).toBe('unclassified')
  })

  test('sweepExpired deletes rows older than the retention window and keeps newer ones', async () => {
    const now = new Date('2026-12-04T12:00:00Z')
    const at = (ms: number) => new Date(now.getTime() - ms)
    await ctx.db.insert(signalAuditLog).values([
      { action: 'notify', success: 'true', createdAt: at(AUDIT_RETENTION_MS + 60_000) },
      { action: 'notify', success: 'true', createdAt: at(AUDIT_RETENTION_MS * 3) },
      { action: 'notify', success: 'true', createdAt: at(AUDIT_RETENTION_MS - 60_000) },
      { action: 'notify', success: 'true', createdAt: at(0) },
    ])

    expect(await audit.sweepExpired(now)).toBe(2)
    const left = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(signalAuditLog)
    expect(left[0].n).toBe(2)
    // Nothing further to remove
    expect(await audit.sweepExpired(now)).toBe(0)
  })

  test('startSweep sweeps immediately and returns a stop function', async () => {
    await ctx.db.insert(signalAuditLog).values({
      action: 'notify',
      success: 'true',
      createdAt: new Date(Date.now() - AUDIT_RETENTION_MS - 3_600_000),
    })
    const stop = audit.startSweep(3_600_000)
    try {
      await expect
        .poll(async () => (await ctx.db.select().from(signalAuditLog)).length, { timeout: 5_000 })
        .toBe(0)
    } finally {
      stop()
    }
  })
})
