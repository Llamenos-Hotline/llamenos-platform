import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createTestDb } from '../test-helpers'
import { migrate } from './migrate'

describe('migrate', () => {
  let ctx: Awaited<ReturnType<typeof createTestDb>>

  beforeAll(async () => {
    ctx = await createTestDb('migrate')
  })
  afterAll(async () => {
    await ctx.cleanup()
  })

  const audited = async () =>
    (await ctx.sql`SELECT action, identifier_hash FROM signal_audit_log ORDER BY id`).map((r) => ({ ...r }))

  test('hashes the app server could recompute are purged, from the store and the audit log (#2137)', async () => {
    await ctx.sql`CREATE TABLE signal_identifiers (hash TEXT PRIMARY KEY, ciphertext TEXT NOT NULL)`
    await ctx.sql`INSERT INTO signal_identifiers VALUES ('app-derived', 'sealed')`
    await ctx.sql`INSERT INTO signal_audit_log (action, identifier_hash, success) VALUES ('register', 'app-derived', 'true')`

    await migrate(ctx.sql)

    const [{ legacy }] = await ctx.sql`SELECT to_regclass('signal_identifiers') AS legacy`
    expect(legacy).toBeNull()
    expect(await audited()).toEqual([{ action: 'register', identifier_hash: null }])
  })

  test('running again keeps what was written since', async () => {
    await ctx.sql`INSERT INTO signal_contacts (identifier_hash, ciphertext, type, created_at) VALUES ('issued', 'sealed', 'phone', 1)`
    await ctx.sql`INSERT INTO signal_audit_log (action, identifier_hash, success) VALUES ('notify', 'issued', 'true')`

    await migrate(ctx.sql)

    expect(await ctx.sql`SELECT identifier_hash FROM signal_contacts`).toHaveLength(1)
    expect((await audited()).at(-1)).toEqual({ action: 'notify', identifier_hash: 'issued' })
  })
})
