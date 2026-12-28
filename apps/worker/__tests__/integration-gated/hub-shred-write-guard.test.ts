/**
 * A write racing a hub shred, against real PostgreSQL (#3666).
 *
 * Rows sealed in the original per-row envelope format (format 1) are written by
 * about fifteen services, and none of them took the lock the shred holds. A write
 * that landed between the shred's clear and its assertion made the shred fail
 * without a word; one that landed after it kept its envelopes on a shredded hub.
 * The precondition now sits on the tables (migration 20261228123013): a trigger
 * on every table a `clear-envelopes` target names takes the shred's lock shared
 * and refuses a live envelope once the hub reads `shredded`.
 *
 * Every race here is held by the database, never timed: the shred is parked at
 * the statement that marks the hub shredded by a lock this test holds on the hub's
 * row, and a writer is waited for in `pg_stat_activity` until PostgreSQL itself
 * reports it blocked. The tables come from HUB_SHRED_TARGETS, so a target added
 * there without a write and a trigger here fails the inventory test.
 */
import { and, eq, isNull, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'
import type { Database } from '../../db'
import { HUB_SHRED_TARGETS } from '../../services/hub-shred-targets'
import { HubShredIncompleteError } from '../../services/hub-shred'
import { ConversationsService } from '../../services/conversations'
import { RecordsService } from '../../services/records'
import { processExpiredRequest } from '../../lib/erasure-expiry-worker'
import { isDeadlockError, isHubShreddedWriteError } from '../../lib/db-errors'
import { ServiceError } from '../../services/service-error'

// The native FFI cannot load under vitest; the mock matches the Rust wire format.
vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

import { freshHubDb } from './hub-shred-helpers'

const fresh = freshHubDb('hub_shred_write_guard')

beforeAll(async () => {
  await fresh.setup()
  // A hub with files is shredded with a store to delete their mirrors from.
  fresh.useBlobStorage({ delete: async () => {}, list: async () => ({ objects: [] }) } as never)
}, 180_000)
afterAll(fresh.teardown, 60_000)

const EXECUTOR = 'ab'.repeat(32)
/** A live wrap: anything that is not `[]`, `null` or SQL NULL. */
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

/** Resolve once PostgreSQL reports `waiters` backends blocked on a lock, or `settled()` says the work finished. */
async function untilBlockedOr(settled: () => boolean, waiters = 1): Promise<void> {
  for (;;) {
    const waiting = await fresh.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`)
    if (settled() || waiting[0]!.n >= waiters) return
    await new Promise(r => setImmediate(r))
  }
}

// ---------------------------------------------------------------------------
// One write of a live envelope per table a shred clears
// ---------------------------------------------------------------------------

type Tx = Pick<Database, 'insert' | 'update'>

interface WritePath {
  /** Rows the write needs that carry no envelope, made before the shred. */
  prepare?: (hubId: string) => Promise<Record<string, string>>
  /** The write: it leaves a live envelope on a row of the hub. */
  write: (db: Tx, hubId: string, ctx: Record<string, string>) => Promise<unknown>
  /** What the shred leaves of that row's envelope columns. */
  read: (hubId: string) => Promise<unknown[]>
}

const conversation = async (hubId: string) =>
  (await fresh.db.insert(schema.conversations).values({ hubId }).returning())[0]!.id
const caseRecord = async (hubId: string) =>
  (await fresh.db.insert(schema.caseRecords).values({ hubId, createdBy: 'p' }).returning())[0]!.id
const file = async (hubId: string) =>
  (await fresh.db.insert(schema.files).values({ hubId, ownerKind: 'entity_field', uploadedBy: 'p' }).returning())[0]!.id

const WRITE_PATHS: Record<string, WritePath> = {
  notes: {
    write: (db, hubId) => db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x', authorEnvelope: ENV[0], adminEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.notes).where(eq(schema.notes.hubId, hubId)),
  },
  note_replies: {
    prepare: async (hubId) => ({
      noteId: (await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x' }).returning())[0]!.id,
    }),
    write: (db, _hubId, ctx) => db.insert(schema.noteReplies).values({ noteId: ctx.noteId!, authorPubkey: 'p', encryptedContent: 'x', readerEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.noteReplies).where(sql`${schema.noteReplies.noteId} IN (SELECT id FROM notes WHERE hub_id = ${hubId})`),
  },
  call_records: {
    write: (db, hubId) => db.insert(schema.callRecords).values({ callId: uid('call'), hubId, startedAt: new Date(), status: 'completed', encryptedContent: 'x', adminEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.callRecords).where(eq(schema.callRecords.hubId, hubId)),
  },
  messages: {
    prepare: async (hubId) => ({ conversationId: await conversation(hubId) }),
    write: (db, _hubId, ctx) => db.insert(schema.messages).values({ conversationId: ctx.conversationId!, direction: 'inbound', encryptedContent: 'x', readerEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.messages).where(sql`${schema.messages.conversationId} IN (SELECT id FROM conversations WHERE hub_id = ${hubId})`),
  },
  files: {
    write: (db, hubId) => db.insert(schema.files).values({ hubId, ownerKind: 'entity_field', uploadedBy: 'p', recipientEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.files).where(eq(schema.files.hubId, hubId)),
  },
  contact_identifiers: {
    prepare: async (hubId) => ({ conversationId: await conversation(hubId) }),
    write: (db, _hubId, ctx) => db.insert(schema.contactIdentifiers).values({ conversationId: ctx.conversationId!, encryptedIdentifier: 'sealed' }),
    read: (hubId) => fresh.db.select().from(schema.contactIdentifiers).where(sql`${schema.contactIdentifiers.conversationId} IN (SELECT id FROM conversations WHERE hub_id = ${hubId})`),
  },
  case_records: {
    write: (db, hubId) => db.insert(schema.caseRecords).values({ hubId, createdBy: 'p', summaryEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.caseRecords).where(eq(schema.caseRecords.hubId, hubId)),
  },
  case_interactions: {
    prepare: async (hubId) => ({ caseId: await caseRecord(hubId) }),
    write: (db, _hubId, ctx) => db.insert(schema.caseInteractions).values({ caseId: ctx.caseId!, interactionType: 'note', authorPubkey: 'p', interactionTypeHash: 'h', contentEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.caseInteractions).where(sql`${schema.caseInteractions.caseId} IN (SELECT id FROM case_records WHERE hub_id = ${hubId})`),
  },
  evidence: {
    prepare: async (hubId) => ({ caseId: await caseRecord(hubId), fileId: await file(hubId) }),
    write: (db, _hubId, ctx) => db.insert(schema.evidence).values({
      caseId: ctx.caseId!, fileId: ctx.fileId!, filename: 'f', mimeType: 'text/plain', sizeBytes: 1, classification: 'x', integrityHash: 'h', uploadedBy: 'p', descriptionEnvelopes: ENV,
    }),
    read: (hubId) => fresh.db.select().from(schema.evidence).where(sql`${schema.evidence.caseId} IN (SELECT id FROM case_records WHERE hub_id = ${hubId})`),
  },
  report_cases: {
    prepare: async (hubId) => ({ caseId: await caseRecord(hubId), reportId: await conversation(hubId) }),
    write: (db, _hubId, ctx) => db.insert(schema.reportCases).values({ reportId: ctx.reportId!, caseId: ctx.caseId!, linkedBy: 'p', notesEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.reportCases).where(sql`${schema.reportCases.caseId} IN (SELECT id FROM case_records WHERE hub_id = ${hubId})`),
  },
  events: {
    write: (db, hubId) => db.insert(schema.events).values({ hubId, eventTypeHash: 'h', createdBy: 'p', detailEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.events).where(eq(schema.events.hubId, hubId)),
  },
  contacts: {
    write: (db, hubId) => db.insert(schema.contacts).values({ hubId, encryptedSummary: 'x', summaryEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.contacts).where(eq(schema.contacts.hubId, hubId)),
  },
  contact_relationships: {
    prepare: async (hubId) => {
      const [a, b] = await fresh.db.insert(schema.contacts).values([{ hubId, encryptedSummary: 'x' }, { hubId, encryptedSummary: 'y' }]).returning()
      return { a: a!.id, b: b!.id }
    },
    write: (db, hubId, ctx) => db.insert(schema.contactRelationships).values({ hubId, contactIdA: ctx.a!, contactIdB: ctx.b!, relationshipType: 'x', createdBy: 'p', notesEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.contactRelationships).where(eq(schema.contactRelationships.hubId, hubId)),
  },
  affinity_groups: {
    write: (db, hubId) => db.insert(schema.affinityGroups).values({ hubId, encryptedDetails: 'x', createdBy: 'p', detailEnvelopes: ENV }),
    read: (hubId) => fresh.db.select().from(schema.affinityGroups).where(eq(schema.affinityGroups.hubId, hubId)),
  },
  subscribers: {
    write: (db, hubId) => db.insert(schema.subscribers).values({ hubId, identifierHash: uid('sub'), encryptedIdentifier: 'sealed' }),
    read: (hubId) => fresh.db.select().from(schema.subscribers).where(eq(schema.subscribers.hubId, hubId)),
  },
}

/**
 * The tables a shred clears or deletes that a late write would leave sealed content in,
 * from the target list itself — the inventory, from code.
 */
const GUARDED = HUB_SHRED_TARGETS.flatMap((t) => {
  if (t.kind === 'clear-envelopes' && t.table !== 'messaging_suppressions') {
    return [{ table: t.table, scope: t.scope, columns: Object.keys(t.columns) }]
  }
  // Deleted, not cleared, because its column is NOT NULL; sealed under the server's key.
  if (t.kind === 'delete-rows' && t.table === 'contact_identifiers') {
    return [{ table: t.table, scope: t.scope, columns: ['encrypted_identifier'] }]
  }
  return []
})
const TABLES = GUARDED.map(t => t.table)

const camel = (column: string) => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())

/** True when none of the columns the shred clears on `table` holds a value in any of `rows`. */
function hasNoLiveEnvelope(table: string, rows: unknown[]): boolean {
  const columns = GUARDED.find(t => t.table === table)!.columns.map(camel)
  return rows.every(row => columns.every((column) => {
    const value = (row as Record<string, unknown>)[column]
    return value == null || (Array.isArray(value) && value.length === 0)
  }))
}

/** A shred parked at the statement that marks the hub shredded, with its transaction open. */
async function parkedShred(hubId: string) {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const holding = fresh.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM hubs WHERE id = ${hubId} FOR NO KEY UPDATE`)
    held.resolve()
    await release.promise
  })
  await Promise.race([held.promise, holding])
  let settled = false
  const shredding = fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    .then(() => null, (error: unknown) => error)
    .finally(() => { settled = true })
  await untilBlockedOr(() => settled)
  return {
    isSettled: () => settled,
    /** Let the shred finish; resolves to its error, or null. */
    async finish() {
      release.resolve()
      await holding
      return shredding
    },
  }
}

describe('the inventory is the shred target list', () => {
  it('has a write and a read for every table a shred clears, and no other', () => {
    expect(Object.keys(WRITE_PATHS).sort()).toEqual([...TABLES].sort())
  })

  it('the shred can run its own statements: no column it clears is NOT NULL', async () => {
    for (const target of HUB_SHRED_TARGETS) {
      if (target.kind !== 'clear-envelopes') continue
      for (const [column, value] of Object.entries(target.columns)) {
        if (value !== 'NULL') continue
        const [info] = await fresh.raw<{ is_nullable: string }[]>`
          SELECT is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ${target.table} AND column_name = ${column}`
        expect(info!.is_nullable, `${target.table}.${column} is cleared to NULL but is NOT NULL`).toBe('YES')
      }
    }
  })

  it('has a guard trigger on every one of them, over exactly the columns the shred clears', async () => {
    const rows = await fresh.raw<{ table: string; columns: string[]; args: string }[]>`
      SELECT c.relname AS table,
             array(SELECT a.attname::text FROM unnest(t.tgattr) k JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k ORDER BY 1) AS columns,
             encode(t.tgargs, 'escape') AS args
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname LIKE '%\\_hub\\_shred\\_write\\_guard' AND NOT t.tgisinternal`
    const byTable = new Map(rows.map(r => [r.table, r]))
    expect([...byTable.keys()].sort()).toEqual([...TABLES].sort())
    for (const target of GUARDED) {
      const columns = target.columns
      const trigger = byTable.get(target.table)!
      expect(trigger.columns, target.table).toEqual([...columns].sort())
      const scope = target.scope.via === 'hub-id'
        ? ['hub', target.scope.column ?? 'hub_id']
        : [target.scope.parentTable, target.scope.fk]
      // A parent the trigger function cannot resolve is refused when it runs; the
      // writes below prove each of these, so this pins the arguments themselves.
      expect(trigger.args.replace(/\\000$/, '').split('\\000'), target.table).toEqual([...scope, ...columns])
    }
  })
})

describe('a write that starts while the shred runs', () => {
  it.each(TABLES)('%s: is refused hub_shredded, and nothing of the hub survives', async (table) => {
    const path = WRITE_PATHS[table]!
    const hubId = await createHub()
    const ctx = await path.prepare?.(hubId) ?? {}
    const shred = await parkedShred(hubId)

    // The shred has cleared everything and waits to mark the hub shredded: a write
    // now must not survive it, and must not fail it either.
    let writeSettled = false
    const writing = path.write(fresh.db, hubId, ctx)
      .then(() => null, (error: unknown) => error)
      .finally(() => { writeSettled = true })
    await untilBlockedOr(() => writeSettled || shred.isSettled(), 2)
    expect(writeSettled, 'the write waits for the shred').toBe(false)

    expect(await shred.finish(), 'the shred completes').toBeNull()
    const refused = await writing
    expect(isHubShreddedWriteError(refused), String(refused)).toBe(true)
    expect(hasNoLiveEnvelope(table, await path.read(hubId))).toBe(true)
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
    expect(await hubStatus(hubId)).toBe('shredded')
  })
})

describe('a write already under way when the shred starts', () => {
  it.each(TABLES)('%s: commits first, and the shred clears or deletes it', async (table) => {
    const path = WRITE_PATHS[table]!
    const hubId = await createHub()
    const ctx = await path.prepare?.(hubId) ?? {}

    const written = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const writing = fresh.db.transaction(async (tx) => {
      await path.write(tx, hubId, ctx)
      written.resolve()
      await commit.promise
    })
    await Promise.race([written.promise, writing])
    expect(hasNoLiveEnvelope(table, await path.read(hubId)), 'uncommitted, so invisible to the shred').toBe(true)

    let settled = false
    const shredding = fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
      .then(() => null, (error: unknown) => error)
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled)
    expect(settled, 'the shred waits for the write').toBe(false)

    commit.resolve()
    await writing
    expect(await shredding, 'the shred completes').toBeNull()
    expect(hasNoLiveEnvelope(table, await path.read(hubId))).toBe(true)
    // A table the shred clears keeps its rows, without their wraps; the one it deletes keeps none.
    const rows = (await path.read(hubId)).length
    if (table === 'contact_identifiers') expect(rows, 'the reply address is deleted').toBe(0)
    else expect(rows, 'the row is kept, its wraps are not').toBeGreaterThan(0)
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })
})

describe('a write after the shred', () => {
  it.each(TABLES)('%s: is refused hub_shredded', async (table) => {
    const path = WRITE_PATHS[table]!
    const hubId = await createHub()
    const ctx = await path.prepare?.(hubId) ?? {}
    expect(await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)).toBeDefined()

    const refused = await path.write(fresh.db, hubId, ctx).then(() => null, (error: unknown) => error)
    expect(isHubShreddedWriteError(refused), String(refused)).toBe(true)
    expect(hasNoLiveEnvelope(table, await path.read(hubId))).toBe(true)
  })

  it('does not refuse a write that stores no envelope, nor one that removes envelopes', async () => {
    const hubId = await createHub()
    const [note] = await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x', adminEnvelopes: ENV }).returning()
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x' })
    await fresh.db.update(schema.notes).set({ adminEnvelopes: [] }).where(eq(schema.notes.id, note!.id))
  })

  it('is refused through the service a route calls, with the named error the app answers', async () => {
    const hubId = await createHub()
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    const records = new RecordsService(fresh.db, fresh.audit)
    const refused = await records.createNote({
      hubId, authorPubkey: 'p', encryptedContent: 'x', authorEnvelope: ENV[0], adminEnvelopes: ENV,
    } as Parameters<RecordsService['createNote']>[0]).then(() => null, (error: unknown) => error)
    expect(isHubShreddedWriteError(refused)).toBe(true)
  })

  it('records an opt-out received through the hub without the hub it came through', async () => {
    const hubId = await createHub()
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    const [row] = await fresh.db.insert(schema.messagingSuppressions)
      .values({ channel: 'sms', sourceHubId: hubId, sourceExternalId: 'SM1' }).returning()
    expect([row!.sourceHubId, row!.sourceExternalId]).toEqual([null, null])
  })

  it('records an opt-out that arrives during the shred without making the shred fail', async () => {
    const hubId = await createHub()
    const shred = await parkedShred(hubId)
    let settled = false
    const writing = fresh.db.insert(schema.messagingSuppressions)
      .values({ channel: 'sms', sourceHubId: hubId, sourceExternalId: 'SM2' }).returning()
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled || shred.isSettled(), 2)
    expect(await shred.finish()).toBeNull()
    const [row] = await writing
    expect([row!.sourceHubId, row!.sourceExternalId]).toEqual([null, null])
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })
})

describe('a file uploaded around the shred', () => {
  /** A file mid-assembly, as the complete route holds it when it has written the mirror. */
  async function assemblingFile(hubId: string) {
    const [row] = await fresh.db.insert(schema.files).values({
      hubId, ownerKind: 'entity_field', uploadedBy: 'p', status: 'assembling', recipientEnvelopes: ENV,
    }).returning()
    return row!.id
  }
  const conversations = () => new ConversationsService(fresh.db)

  it('completes before the shred and is cleared by it', async () => {
    const hubId = await createHub()
    const id = await assemblingFile(hubId)
    await conversations().markFileComplete(id)
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    const [after] = await fresh.db.select().from(schema.files).where(eq(schema.files.id, id))
    expect([after!.status, after!.recipientEnvelopes]).toEqual(['complete', []])
  })

  it('is refused hub_shredded when the shred wins the race, and stays assembling', async () => {
    const hubId = await createHub()
    const id = await assemblingFile(hubId)
    const shred = await parkedShred(hubId)
    let settled = false
    const completing = conversations().markFileComplete(id)
      .then(() => null, (error: unknown) => error)
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled || shred.isSettled(), 2)
    expect(await shred.finish()).toBeNull()
    const refused = await completing
    expect(refused).toBeInstanceOf(ServiceError)
    expect((refused as ServiceError).code).toBe('hub_shredded')
    const [after] = await fresh.db.select().from(schema.files).where(eq(schema.files.id, id))
    expect([after!.status, after!.recipientEnvelopes]).toEqual(['assembling', []])
  })

  it('is refused hub_shredded at every step once the hub is shredded, before storing anything', async () => {
    const hubId = await createHub()
    await conversations().assertHubAcceptsUploads(hubId)
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    const refused = await conversations().assertHubAcceptsUploads(hubId).then(() => null, (error: unknown) => error)
    expect((refused as ServiceError).code).toBe('hub_shredded')
  })
})

describe('a shred that does not complete', () => {
  /**
   * The old failure, made on purpose: the guard is off, so a write lands between the
   * shred's clear and its assertion exactly as it did before the guard existed.
   */
  async function withGuardOff<T>(table: string, work: () => Promise<T>): Promise<T> {
    await fresh.raw.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER ${table}_hub_shred_write_guard`)
    try {
      return await work()
    } finally {
      await fresh.raw.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${table}_hub_shred_write_guard`)
    }
  }

  it('is reported: the hub is unchanged, the platform audit chain names the residue, and the request is failed', async () => {
    const hubId = await createHub()
    await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x', adminEnvelopes: ENV })
    await fresh.erasure.createHubShredRequest(hubId, EXECUTOR)
    await fresh.db.execute(sql`UPDATE erasure_requests SET execute_at = NOW() - INTERVAL '1 second' WHERE hub_id = ${hubId}`)

    await withGuardOff('notes', async () => {
      // Park the shred, let a write through the open door, then let the shred verify.
      const held = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const holding = fresh.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM hubs WHERE id = ${hubId} FOR NO KEY UPDATE`)
        held.resolve()
        await release.promise
      })
      await Promise.race([held.promise, holding])
      const [request] = await fresh.erasure.getExpiredPendingRequests()
      let settled = false
      const processing = processExpiredRequest(request!, {
        erasureService: fresh.erasure, auditService: fresh.audit, hubShred: fresh.shred, providerMedia: fresh.providerMedia,
      }).then(() => null, (error: unknown) => error).finally(() => { settled = true })
      await untilBlockedOr(() => settled)
      await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'late', adminEnvelopes: ENV })
      release.resolve()
      await holding
      const failure = await processing
      expect(failure).toBeInstanceOf(HubShredIncompleteError)
      expect((failure as HubShredIncompleteError).residue).toContain('notes.admin_envelopes')
      // What the worker does with a throw: the job is visibly failed.
      await fresh.erasure.markFailed(request!.id)
    })

    expect(await hubStatus(hubId)).toBe('shred_pending')
    const entries = await fresh.db.select().from(schema.auditLog).where(and(
      isNull(schema.auditLog.hubId), eq(schema.auditLog.action, 'hubShredFailed'), sql`${schema.auditLog.details}->>'hubId' = ${hubId}`,
    ))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.details).toMatchObject({ hubId, residue: ['notes.admin_envelopes'] })
    const [request] = await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.hubId, hubId))
    expect(request!.status).toBe('failed')
  })

  it('is reported when it fails for any other reason', async () => {
    const missing = uid('no-such-hub')
    const refused = await fresh.shred.execute(missing, EXECUTOR, fresh.audit, fresh.providerMedia).then(() => null, (error: unknown) => error)
    expect((refused as ServiceError).status).toBe(404)
    const entries = await fresh.db.select().from(schema.auditLog).where(and(
      isNull(schema.auditLog.hubId), eq(schema.auditLog.action, 'hubShredFailed'), sql`${schema.auditLog.details}->>'hubId' = ${missing}`,
    ))
    expect(entries).toHaveLength(1)
  })
})

describe('a writer holding a row the shred needs', () => {
  it('does not stop the shred: whichever PostgreSQL ends, the shred completes with nothing left', async () => {
    const hubId = await createHub()
    const [note] = await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x' }).returning()

    // The writer locks the note, as a service that reads before it writes does ...
    const locked = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const writer = fresh.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM notes WHERE id = ${note!.id} FOR UPDATE`)
      locked.resolve()
      await proceed.promise
      await tx.update(schema.notes).set({ adminEnvelopes: ENV }).where(eq(schema.notes.id, note!.id))
    }).then(() => null, (error: unknown) => error)
    await locked.promise

    // ... the shred takes the hub's lock and waits for that row ...
    let settled = false
    const shredding = fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
      .then(() => null, (error: unknown) => error)
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled)

    // ... and the writer's write then waits for the hub's lock: a cycle only PostgreSQL can break.
    proceed.resolve()
    expect(await shredding, 'the shred completes').toBeNull()
    const outcome = await writer
    if (outcome !== null) expect(isDeadlockError(outcome) || isHubShreddedWriteError(outcome), String(outcome)).toBe(true)
    expect(hasNoLiveEnvelope('notes', await WRITE_PATHS.notes!.read(hubId))).toBe(true)
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })
})
