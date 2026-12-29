/**
 * Every erasure outcome leaves an audit entry that survives the rollback (#3669),
 * against real PostgreSQL.
 *
 * A hub shred and an account erasure each run in one transaction, so a failure
 * takes that transaction's own audit entry with it. The failure is reported
 * AFTER the rollback, on a transaction of its own, by `ErasureService.markFailed`,
 * and the request that failed points at the entry.
 *
 * Every failure here is forced where it happens — a trigger on the table the stage
 * writes, a provider that will not delete — and driven through the REAL
 * erasure-expiry tick, so the assertions are about what the worker leaves, not
 * about a method called by hand:
 *   - the entry exists after the rollback, names the stage and a reason, and says
 *     whether anything was left changed;
 *   - the hub (or account) is exactly as it was when `dataChanged` is false;
 *   - the failed request stores the entry's id;
 *   - a retry names the attempt it queues and the failure it answers, and the
 *     attempt's own outcome — failure or success — carries that attempt number.
 *
 * Requires postgres at DATABASE_URL; creates and drops its own database.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { and, eq, isNull, sql } from 'drizzle-orm'
import * as schema from '../../db/schema'
import { insertHubFounder } from '../helpers/hub-founder'
import { erasureExpiryTick } from '../../lib/erasure-expiry-worker'
import type { ProviderMediaEraser } from '../../services/provider-recordings'
import type { ErasureStage, ErasureFailureReason } from '../../services/erasure-failure'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { freshHubDb } from './hub-shred-helpers'

const fresh = freshHubDb('erasure_outcome_audit')

beforeAll(async () => {
  await fresh.setup()
  fresh.useBlobStorage({ delete: async () => {}, list: async () => ({ objects: [] }) } as never)
}, 180_000)
afterAll(fresh.teardown, 60_000)

const ACTOR = 'f'.repeat(64)
const ENV = [{ pubkey: 'aa'.repeat(32), enc: 'bb', ct: 'cc' }]

let counter = 0
const uid = (prefix: string) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`

async function createHub(): Promise<string> {
  const id = uid('hub')
  await fresh.hubs.createHubWithoutChain({
    id, name: `Hub ${id}`, slug: id, status: 'active', createdBy: 'integration-test',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  return id
}

const hubStatus = async (hubId: string) =>
  (await fresh.db.select().from(schema.hubs).where(eq(schema.hubs.id, hubId)))[0]?.status

const noMedia: ProviderMediaEraser = {
  deleteForCalls: async () => ({ deleted: 0, failed: [] }),
  deleteForHub: async () => ({ deleted: 0, failed: [] }),
  retryPending: async () => ({ deleted: 0, failed: [] }),
}

/** One REAL erasure-expiry tick, over whatever is due. */
async function tick(providerMedia: ProviderMediaEraser = noMedia): Promise<void> {
  await erasureExpiryTick({
    erasureService: fresh.erasure,
    auditService: fresh.audit,
    hubShred: fresh.shred,
    providerMedia,
    incidents: fresh.incidents,
  })
}

/** A hub with a note carrying a live envelope, and a due shred request for it (no override unless asked). */
async function hubWithDueShred(options: { override?: boolean } = {}): Promise<{ hubId: string; requestId: string }> {
  const hubId = await createHub()
  await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x', adminEnvelopes: ENV })
  const request = await fresh.erasure.createHubShredRequest(hubId, ACTOR)
  await fresh.db.update(schema.erasureRequests)
    .set({ executeAt: sql`NOW() - INTERVAL '1 second'`, emergencyOverride: options.override ?? true })
    .where(eq(schema.erasureRequests.id, request.id))
  return { hubId, requestId: request.id }
}

async function requestRow(requestId: string) {
  const [row] = await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.id, requestId))
  return row!
}

async function entry(id: string | null) {
  expect(id, 'the failed request must name its audit entry').not.toBeNull()
  const [row] = await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.id, id!))
  expect(row, 'the entry the request names must exist').toBeDefined()
  return row!
}

/** What a failed request must leave, whatever stopped it. */
async function expectReported(requestId: string, action: string, expected: {
  stage: ErasureStage
  reason: ErasureFailureReason
  dataChanged: boolean
  attempt?: number
}): Promise<Record<string, unknown>> {
  const row = await requestRow(requestId)
  expect(row.status).toBe('failed')
  const logged = await entry(row.failureAuditEntryId)
  expect(logged.action).toBe(action)
  expect(logged.hubId, 'the platform chain, which outlives a shredded hub').toBeNull()
  expect(logged.erasedAt).toBeNull()
  // An admin filtering the log by category must be able to find it (#4205).
  const { entries } = await fresh.audit.list(null, { eventType: 'settings', limit: 200 })
  expect(entries.map((e) => e.id), 'the entry is returned by its category filter').toContain(logged.id)
  expect(logged.details).toMatchObject({
    requestId,
    attempt: expected.attempt ?? 1,
    stage: expected.stage,
    reason: expected.reason,
    dataChanged: expected.dataChanged,
  })
  return logged.details as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Forcing a failure where a stage writes
// ---------------------------------------------------------------------------

const FUNCTIONS = ['erasure_audit_test_raise', 'erasure_audit_test_residue']
let triggers: { table: string; name: string }[] = []
let guardsOff: string[] = []

async function forceFailure(table: string, event: 'INSERT' | 'UPDATE' | 'DELETE', when = 'true', fn = 'erasure_audit_test_raise'): Promise<void> {
  const name = `erasure_audit_test_${triggers.length}`
  const ref = event === 'DELETE' ? 'OLD' : 'NEW'
  await fresh.db.execute(sql.raw(`
    CREATE OR REPLACE FUNCTION erasure_audit_test_raise() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'forced failure for the erasure audit test'; END $$;
    CREATE OR REPLACE FUNCTION erasure_audit_test_residue() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO notes (id, hub_id, author_pubkey, encrypted_content, admin_envelopes)
      VALUES (gen_random_uuid()::text, NEW.id, 'p', 'x', '[{"pubkey":"aa","enc":"bb","ct":"cc"}]'::jsonb);
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when.replaceAll('$REF', ref)}) EXECUTE FUNCTION ${fn}();
  `))
  triggers.push({ table, name })
}

afterEach(async () => {
  for (const { table, name } of triggers) await fresh.db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`))
  triggers = []
  for (const table of guardsOff) await fresh.raw.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${table}_hub_shred_write_guard`)
  guardsOff = []
  await fresh.db.execute(sql`DELETE FROM retention_platform_floors`)
})

afterAll(async () => {
  for (const fn of FUNCTIONS) await fresh.db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`)).catch(() => {})
})

describe('a failed hub shred is reported after the rollback, at the stage that stopped it', () => {
  const stages: {
    stage: ErasureStage
    reason: ErasureFailureReason
    force: (hubId: string) => Promise<void>
  }[] = [
    {
      stage: 'lock-and-collect',
      reason: 'blob-store-unavailable',
      // A file to clear the mirrors of, and a process with no object store, with no override.
      force: async (hubId) => {
        await fresh.db.insert(schema.files).values({ hubId, ownerKind: 'entity_field', uploadedBy: 'p' })
      },
    },
    { stage: 'destroy-keys', reason: 'statement-failed', force: () => forceFailure('notes', 'UPDATE') },
    {
      stage: 'scrub-audit',
      reason: 'statement-failed',
      force: async (hubId) => {
        await fresh.audit.log('settingsUpdated', 'system', {}, hubId)
        await forceFailure('audit_log', 'UPDATE', `$REF.hub_id = '${hubId}'`)
      },
    },
    { stage: 'mark-shredded', reason: 'statement-failed', force: () => forceFailure('hubs', 'UPDATE', `NEW.status = 'shredded'`) },
    {
      stage: 'verify',
      reason: 'residue-remains',
      // A write the shred did not see lands as the hub is marked shredded: the table's
      // own write guard is off, as it was before the guard existed (see hub-shred-write-guard.test.ts).
      force: async () => {
        await fresh.raw.unsafe('ALTER TABLE notes DISABLE TRIGGER notes_hub_shred_write_guard')
        guardsOff.push('notes')
        await forceFailure('hubs', 'UPDATE', `NEW.status = 'shredded'`, 'erasure_audit_test_residue')
      },
    },
    { stage: 'record', reason: 'statement-failed', force: () => forceFailure('audit_log', 'INSERT', `NEW.action = 'hubShredded'`) },
  ]

  it('lookup: a request for a hub that is not there is reported, with nothing changed', async () => {
    const hubId = uid('no-such-hub')
    const [row] = await fresh.db.insert(schema.erasureRequests).values({
      scope: 'hub', hubId, previousStatus: 'active', status: 'pending', requestedBy: ACTOR, emergencyOverride: true,
      executeAt: sql`NOW() - INTERVAL '1 second'` as unknown as Date,
    }).returning()
    await tick()
    const details = await expectReported(row!.id, 'hubShredFailed', { stage: 'lookup', reason: 'hub-not-found', dataChanged: false })
    expect(details.hubId).toBe(hubId)
  })

  for (const { stage, reason, force } of stages) {
    it(`${stage}: the entry exists after the rollback, with the reason, and the hub is as it was`, async () => {
      const { hubId, requestId } = await hubWithDueShred({ override: stage !== 'lock-and-collect' })
      await force(hubId)
      fresh.useBlobStorage(stage === 'lock-and-collect' ? undefined : ({ delete: async () => {}, list: async () => ({ objects: [] }) } as never))

      await tick()

      const details = await expectReported(requestId, 'hubShredFailed', { stage, reason, dataChanged: false })
      expect(details.hubId).toBe(hubId)
      if (stage === 'verify') expect(details.residue).toContain('notes.admin_envelopes')

      // Rolled back: still pending, and the wraps the shred would have cleared are still there.
      expect(await hubStatus(hubId)).toBe('shred_pending')
      const notes = await fresh.db.select().from(schema.notes).where(and(eq(schema.notes.hubId, hubId), sql`${schema.notes.adminEnvelopes}::text != '[]'`))
      expect(notes.length).toBeGreaterThan(0)
      const shredded = await fresh.db.select().from(schema.auditLog).where(and(eq(schema.auditLog.action, 'hubShredded'), sql`${schema.auditLog.details}->>'hubId' = ${hubId}`))
      expect(shredded, 'the shred\'s own entry rolled back with it').toHaveLength(0)
    })
  }
})

describe('a refused hub shred is reported as a refusal, and changes nothing', () => {
  it('retention floor: the entry names the floor, and the hub stays pending', async () => {
    const { hubId, requestId } = await hubWithDueShred({ override: false })
    await fresh.db.insert(schema.retentionPlatformFloors).values({ category: 'notes', minRetentionDays: 30, updatedBy: ACTOR })

    await tick()

    const details = await expectReported(requestId, 'hubShredRefused', { stage: 'retention-floor', reason: 'retention-floor', dataChanged: false })
    expect(details.floor).toBe('notes')
    expect(await hubStatus(hubId)).toBe('shred_pending')
  })

  const held = (deleted: number): ProviderMediaEraser => ({
    ...noMedia,
    deleteForHub: async () => ({ deleted, failed: [{ callId: 'call-1', kind: 'call', error: 'provider answered 503' }] }),
  })

  it('provider media the provider did not delete: refused before any key is destroyed', async () => {
    const { hubId, requestId } = await hubWithDueShred({ override: false })

    await tick(held(0))

    const details = await expectReported(requestId, 'hubShredRefused', { stage: 'provider-media', reason: 'provider-media-held', dataChanged: false })
    expect(details).toMatchObject({ providerRecordingsRemaining: 1, providerRecordingsDeleted: 0 })
    expect(await hubStatus(hubId)).toBe('shred_pending')
  })

  it('…and says so when the provider had already deleted some recordings: that is data changed', async () => {
    const { requestId } = await hubWithDueShred({ override: false })

    await tick(held(2))

    const details = await expectReported(requestId, 'hubShredRefused', { stage: 'provider-media', reason: 'provider-media-held', dataChanged: true })
    expect(details.providerRecordingsDeleted).toBe(2)
  })

  it('a provider that cannot be reached at all may have changed something, and the entry says so', async () => {
    const { requestId } = await hubWithDueShred({ override: false })

    await tick({ ...noMedia, deleteForHub: async () => { throw new Error('connect ECONNREFUSED') } })

    const details = await expectReported(requestId, 'hubShredFailed', { stage: 'provider-media', reason: 'provider-media-unreachable', dataChanged: true })
    expect(String(details.detail)).toContain('ECONNREFUSED')
  })
})

describe('a failed account erasure is reported without naming the person', () => {
  let userCounter = 0
  async function dueErasure(): Promise<{ userId: string; requestId: string; hubId: string }> {
    const hubId = await createHub()
    const userId = `${(++userCounter).toString(16).padStart(4, '0')}${'d'.repeat(60)}`
    await fresh.db.insert(schema.users).values({ pubkey: userId, hubRoles: [{ hubId, roleIds: ['role-volunteer'] }] })
    // A note of theirs, so the erasure queues an envelope-revocation job for the hub.
    await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: userId, encryptedContent: 'x' })
    const [row] = await fresh.db.insert(schema.erasureRequests).values({
      scope: 'user', userId, status: 'pending', requestedBy: userId,
      executeAt: sql`NOW() - INTERVAL '1 second'` as unknown as Date,
    }).returning()
    return { userId, requestId: row!.id, hubId }
  }

  it('a failure inside the erasure transaction: nothing was erased, the entry exists, the subject is not in it', async () => {
    const { userId, requestId } = await dueErasure()
    await forceFailure('envelope_revocation_jobs', 'INSERT')

    await tick()

    const details = await expectReported(requestId, 'userErasureFailed', { stage: 'erase-account', reason: 'statement-failed', dataChanged: false })
    expect(details.scope).toBe('user')
    const logged = await entry((await requestRow(requestId)).failureAuditEntryId)
    expect(JSON.stringify(logged), 'a person\'s erasure names no subject').not.toContain(userId)
    const [user] = await fresh.db.select().from(schema.users).where(eq(schema.users.pubkey, userId))
    expect(user!.hubRoles, 'the account is as it was').not.toEqual([])
  })

  it('a failure AFTER the erasure committed says data changed', async () => {
    const { userId, requestId } = await dueErasure()
    await forceFailure('audit_log', 'INSERT', `NEW.action = 'userErasureExecuted'`)

    await tick()

    await expectReported(requestId, 'userErasureFailed', { stage: 'record', reason: 'statement-failed', dataChanged: true })
    const [user] = await fresh.db.select().from(schema.users).where(eq(schema.users.pubkey, userId))
    expect(user!.hubRoles, 'the erasure did commit').toEqual([])
  })
})

describe('a retry and its result each leave an entry', () => {
  it('names the attempt it queues and the failure it answers; the attempt\'s outcome carries that number', async () => {
    const { hubId, requestId } = await hubWithDueShred()
    await forceFailure('hubs', 'UPDATE', `NEW.status = 'shredded'`)

    await tick()
    const first = await requestRow(requestId)
    await expectReported(requestId, 'hubShredFailed', { stage: 'mark-shredded', reason: 'statement-failed', dataChanged: false, attempt: 1 })

    // The retry: attempt 2, answering the failure above. The request no longer points at a failure that is not its state.
    const retried = await fresh.erasure.retryFailed(requestId, ACTOR, fresh.audit, [null])
    expect(retried.status).toBe('pending')
    expect(retried.failureAuditEntryId).toBeNull()
    const [retryEntry] = await fresh.db.select().from(schema.auditLog).where(and(eq(schema.auditLog.action, 'erasureRetried'), isNull(schema.auditLog.hubId)))
    expect(retryEntry!.details).toMatchObject({ requestId, nextAttempt: 2, previousFailureEntryId: first.failureAuditEntryId })

    // Attempt 2 fails again: a second entry, numbered 2, and the request now names THAT one.
    await tick()
    const second = await requestRow(requestId)
    await expectReported(requestId, 'hubShredFailed', { stage: 'mark-shredded', reason: 'statement-failed', dataChanged: false, attempt: 2 })
    expect(second.failureAuditEntryId).not.toBe(first.failureAuditEntryId)
    expect(await entry(first.failureAuditEntryId), 'the first failure stays in the chain').toBeDefined()

    // Attempt 3 succeeds: the shred's own entry carries the request and the attempt.
    for (const { table, name } of triggers) await fresh.db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`))
    triggers = []
    await fresh.erasure.retryFailed(requestId, ACTOR, fresh.audit, [null])
    await tick()
    expect((await requestRow(requestId)).status).toBe('completed')
    expect(await hubStatus(hubId)).toBe('shredded')
    const shredded = await fresh.db.select().from(schema.auditLog).where(and(eq(schema.auditLog.action, 'hubShredded'), sql`${schema.auditLog.details}->>'hubId' = ${hubId}`))
    expect(shredded).toHaveLength(1)
    expect(shredded[0]!.details).toMatchObject({ hubId, requestId, attempt: 3 })
  })
})
