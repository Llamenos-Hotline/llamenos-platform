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

  /** The database as the previous release leaves it. */
  async function previousRelease() {
    await ctx.sql`DROP TABLE signal_contacts`
    await ctx.sql`TRUNCATE signal_audit_log`
    await ctx.sql`CREATE TABLE signal_identifiers (hash TEXT PRIMARY KEY, ciphertext TEXT NOT NULL)`
    await ctx.sql`INSERT INTO signal_identifiers VALUES ('app-derived', 'sealed')`
    await ctx.sql`INSERT INTO signal_audit_log (action, identifier_hash, success) VALUES ('register', 'app-derived', 'true')`
  }

  test('hashes the app server could recompute are purged, from the store and the audit log (#2137)', async () => {
    await previousRelease()

    await migrate(ctx.sql)

    const [{ legacy }] = await ctx.sql`SELECT to_regclass('signal_identifiers') AS legacy`
    expect(legacy).toBeNull()
    expect(await audited()).toEqual([{ action: 'register', identifier_hash: null }])
  })

  // A notifier that shares the app's schema: the app's migration may drop the old table first.
  test('the audit log is purged when the old table is already gone', async () => {
    await previousRelease()
    await ctx.sql`DROP TABLE signal_identifiers`

    await migrate(ctx.sql)

    expect(await audited()).toEqual([{ action: 'register', identifier_hash: null }])
  })

  test('running again keeps what was written since', async () => {
    await ctx.sql`INSERT INTO signal_contacts (identifier_hash, ciphertext, created_at) VALUES ('issued', 'sealed', 1)`
    await ctx.sql`INSERT INTO signal_audit_log (action, identifier_hash, success) VALUES ('notify', 'issued', 'true')`

    await migrate(ctx.sql)

    expect(await ctx.sql`SELECT identifier_hash FROM signal_contacts`).toHaveLength(1)
    expect((await audited()).at(-1)).toEqual({ action: 'notify', identifier_hash: 'issued' })
  })

  test('contacts registered by phone number are deleted, and usernames kept (#4281)', async () => {
    await ctx.sql`TRUNCATE signal_contacts`
    await ctx.sql`ALTER TABLE signal_contacts ADD COLUMN type TEXT NOT NULL CHECK (type IN ('phone', 'username'))`
    await ctx.sql`
      INSERT INTO signal_contacts (identifier_hash, ciphertext, type, confirmed, created_at)
      VALUES ('by-phone', 'sealed', 'phone', true, 1), ('by-username', 'sealed', 'username', true, 1)
    `

    await migrate(ctx.sql)
    await migrate(ctx.sql)

    expect((await ctx.sql`SELECT * FROM signal_contacts`).map((r) => ({ ...r }))).toEqual([
      { identifier_hash: 'by-username', ciphertext: 'sealed', confirmed: true, created_at: '1' },
    ])
  })
})
