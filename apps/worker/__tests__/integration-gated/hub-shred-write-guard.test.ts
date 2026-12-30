/**
 * A write racing a hub shred, against real PostgreSQL (#3666, #4150).
 *
 * The precondition sits on the tables, so no write path can forget it:
 *  - a `clear-envelopes` target carries `hub_shred_write_guard`: a row with a live
 *    envelope is refused once the hub reads `shredded`;
 *  - a `delete-rows` target carries `hub_shred_row_guard`: a new row is refused once
 *    the hub reads `shred_pending` or `shredded`.
 * Both take the shred's lock shared and read the hub's status after it.
 *
 * Every race here is held by the database, never timed: the shred is parked at
 * the statement that marks the hub shredded by a lock this test holds on the hub's
 * row, and a writer is waited for in `pg_stat_activity` until PostgreSQL itself
 * reports it blocked. The tables come from HUB_SHRED_TARGETS, so a target added
 * there without a write and a trigger here fails the inventory test.
 */
import { and, eq, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'
import type { Database } from '../../db'
import type { AppEnv } from '../../types'
import { HUB_SHRED_TARGETS } from '../../services/hub-shred-targets'
import { HubShredIncompleteError } from '../../services/hub-shred'
import { ErasureStageError } from '../../services/erasure-failure'
import { ConversationsService } from '../../services/conversations'
import { RecordsService } from '../../services/records'
import { processExpiredRequest } from '../../lib/erasure-expiry-worker'
import { hubShredWriteRefusal, isDeadlockError } from '../../lib/db-errors'
import { MessagingSuppressionService } from '../../services/messaging-suppression'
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

/** The tables a shred clears, from the target list itself — the inventory, from code. */
const GUARDED = HUB_SHRED_TARGETS.flatMap(t =>
  t.kind === 'clear-envelopes' && t.table !== 'messaging_suppressions'
    ? [{ table: t.table, scope: t.scope, columns: Object.keys(t.columns) }]
    : [])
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

// ---------------------------------------------------------------------------
// One new row per table a shred deletes
// ---------------------------------------------------------------------------

type Ctx = Record<string, string>

interface RowPath {
  /** Parent rows the write needs, made before the shred is scheduled. */
  prepare?: (hubId: string) => Promise<Ctx>
  write: (db: Tx, hubId: string, ctx: Ctx) => Promise<unknown>
  /** The column and value that pick out this hub's rows. */
  owned: (hubId: string, ctx: Ctx) => [string, string]
  /**
   * The shred deletes the parent too, so a write after it finds no hub to ask and
   * is refused by the foreign key instead. (One that starts while the shred runs
   * still sees the parent, waits for the shred and is refused by the guard.)
   */
  parentDeleted?: true
}

const byHub = (hubId: string): [string, string] => ['hub_id', hubId]
const later = () => new Date(Date.now() + 3_600_000)

const firehoseConnection = async (hubId: string) => ({
  connectionId: (await fresh.db.insert(schema.firehoseConnections).values({
    id: uid('fh'), hubId, reportTypeId: 'r', agentPubkey: 'p', sealedAgentKey: 'k',
  }).returning())[0]!.id,
})

const recoveryGroup = async (hubId: string) => {
  await fresh.db.insert(schema.hubRecoveryGroups).values({
    hubId, groupPublicKey: 'g', threshold: 2, totalShares: 3, shareCommitments: [], sigchainLinkHash: 'h',
  })
  return {}
}

const ROW_PATHS: Record<string, RowPath> = {
  sealed_document_headers: {
    write: (db, hubId) => db.insert(schema.sealedDocumentHeaders).values({
      hubId, docId: uid('doc'), typeRef: 'file', schemaVersion: 1, tier: 1, hk: 1, rid: 'r', epoch: 1, headSeq: 0, headHash: 'h', enc: 'e', ct: 'c', dekCommit: 'd',
    }),
    owned: byHub,
  },
  group_grants: {
    write: (db, hubId) => db.insert(schema.groupGrants).values({
      hubId, groupId: uid('group'), epoch: 1, rkind: 1, rkeyId: 'k', ownerUser: 'u', enc: 'e', ct: 'c',
      granterUser: 'u', granterDevice: 'd', granterHeadSeq: 0, granterHeadHash: 'h', granterUserHeadSeq: 0, granterUserHeadHash: 'h', sig: 's',
    }),
    owned: byHub,
  },
  index_key_wraps: {
    write: (db, hubId) => db.insert(schema.indexKeyWraps).values({ hubId, groupId: uid('group'), version: 1, epoch: 1, enc: 'e', ct: 'c' }),
    owned: byHub,
  },
  thread_key_generations: {
    write: (db, hubId) => db.insert(schema.threadKeyGenerations).values({ hubId, threadId: uid('thread'), gen: 1, pk: 'p', sealed: {} }),
    owned: byHub,
  },
  provisional_admin_headers: {
    prepare: async (hubId) => ({ threadId: await conversation(hubId) }),
    write: (db, hubId, ctx) => db.insert(schema.provisionalAdminHeaders).values({
      hubId, source: 'generation', docId: uid('doc'), gen: 1, rid: 'r', epoch: 1, threadId: ctx.threadId!,
    }),
    owned: byHub,
  },
  sealed_files: {
    write: (db, hubId) => db.insert(schema.sealedFiles).values({
      id: uid('sealed'), hubId, ownerKind: 'entity_field', uploadedBy: 'p', segments: 1, paddedSize: 1, prefix: 'p', summaryBlob: 's', fileBlob: 'f', summaryHash: 'h',
    }),
    owned: byHub,
  },
  contact_identifiers: {
    prepare: async (hubId) => ({ conversationId: await conversation(hubId) }),
    write: (db, _hubId, ctx) => db.insert(schema.contactIdentifiers).values({ conversationId: ctx.conversationId!, encryptedIdentifier: 'sealed' }),
    owned: (_hubId, ctx) => ['conversation_id', ctx.conversationId!],
  },
  hub_storage_credentials: {
    write: (db, hubId) => db.insert(schema.hubStorageCredentials).values({ hubId, accessKeyId: 'a', encryptedSecretKey: 's', policyName: 'p', userName: 'u' }),
    owned: byHub,
  },
  provider_configs: {
    write: (db, hubId) => db.insert(schema.providerConfigs).values({ id: uid('provider'), hubId, providerType: 'twilio' }),
    owned: byHub,
  },
  signal_registrations: {
    write: (db, hubId) => db.insert(schema.signalRegistrations).values({ id: uid('signal'), hubId, phoneNumber: '+15550100', method: 'sms', expiresAt: later() }),
    owned: byHub,
  },
  a2p_registrations: {
    write: (db, hubId) => db.insert(schema.a2pRegistrations).values({ id: uid('a2p'), hubId, providerType: 'twilio' }),
    owned: byHub,
  },
  firehose_connections: {
    write: (db, hubId) => db.insert(schema.firehoseConnections).values({ id: uid('fh'), hubId, reportTypeId: 'r', agentPubkey: 'p', sealedAgentKey: 'k' }),
    owned: byHub,
  },
  firehose_message_buffer: {
    prepare: firehoseConnection,
    write: (db, _hubId, ctx) => db.insert(schema.firehoseMessageBuffer).values({
      id: uid('msg'), connectionId: ctx.connectionId!, signalTimestamp: new Date(), encryptedContent: 'c', encryptedSenderInfo: 's', expiresAt: later(),
    }),
    owned: (_hubId, ctx) => ['connection_id', ctx.connectionId!],
    parentDeleted: true,
  },
  firehose_window_keys: {
    prepare: firehoseConnection,
    write: (db, _hubId, ctx) => db.insert(schema.firehoseWindowKeys).values({
      id: uid('window'), connectionId: ctx.connectionId!, sealedKey: 'k', windowStart: new Date(), windowEnd: later(),
    }),
    owned: (_hubId, ctx) => ['connection_id', ctx.connectionId!],
    parentDeleted: true,
  },
  recovery_liveness_challenges: {
    prepare: async (hubId) => {
      await recoveryGroup(hubId)
      await fresh.db.insert(schema.hubRecoveryGroupShares).values({ hubId, holderPubkey: 'holder', shareEnvelope: 'e' })
      return {}
    },
    write: (db, hubId) => db.insert(schema.recoveryLivenessChallenges).values({ hubId, holderPubkey: 'holder', challenge: 'c', expiresAt: later() }),
    owned: byHub,
  },
  hub_recovery_group_shares: {
    prepare: recoveryGroup,
    write: (db, hubId) => db.insert(schema.hubRecoveryGroupShares).values({ hubId, holderPubkey: uid('holder'), shareEnvelope: 'e' }),
    owned: byHub,
  },
  hub_recovery_groups: {
    write: (db, hubId) => db.insert(schema.hubRecoveryGroups).values({
      hubId, groupPublicKey: 'g', threshold: 2, totalShares: 3, shareCommitments: [], sigchainLinkHash: 'h',
    }),
    owned: byHub,
  },
  user_recovery_envelopes: {
    write: (db, hubId) => db.insert(schema.userRecoveryEnvelopes).values({ userPubkey: uid('user'), hubId, envelope: 'e' }),
    owned: byHub,
  },
  recovery_session_contributions: {
    prepare: async (hubId) => ({
      sessionId: (await fresh.db.insert(schema.recoverySessions).values({ hubId, userPubkey: 'u', newDevicePubkey: 'd', expiresAt: later() }).returning())[0]!.sessionId,
    }),
    write: (db, _hubId, ctx) => db.insert(schema.recoverySessionContributions).values({
      sessionId: ctx.sessionId!, contributorPubkey: 'p', encryptedShare: 'e', contributorSignature: 's',
    }),
    owned: (_hubId, ctx) => ['session_id', ctx.sessionId!],
    parentDeleted: true,
  },
  recovery_sessions: {
    write: (db, hubId) => db.insert(schema.recoverySessions).values({ hubId, userPubkey: 'u', newDevicePubkey: 'd', expiresAt: later() }),
    owned: byHub,
  },
  mls_pending_messages: {
    write: (db, hubId) => db.insert(schema.mlsPendingMessages).values({ hubId, recipientDeviceId: 'd', messageType: 'welcome', payload: {} }),
    owned: byHub,
  },
  call_tokens: {
    write: (db, hubId) => db.insert(schema.callTokens).values({ token: uid('token'), callSid: 'c', volunteerPubkey: 'p', hubId }),
    owned: byHub,
  },
  invite_codes: {
    write: (db, hubId) => db.insert(schema.inviteCodes).values({ code: uid('invite'), hubId, expiresAt: later() }),
    owned: byHub,
  },
}

/**
 * The one delete-rows target that is not refused. A row is the only handle this
 * server has on caller audio a telephony provider still holds, and no key material
 * or secret: refusing it would leave that audio at the provider with nothing left
 * to delete it by.
 */
const UNGUARDED = ['provider_recordings']

const DELETED = HUB_SHRED_TARGETS.flatMap(t => (t.kind === 'delete-rows' ? [t] : []))
const ROW_TABLES = DELETED.map(t => t.table).filter(table => !UNGUARDED.includes(table))

async function rowCount(table: string, [column, value]: [string, string]): Promise<number> {
  const [row] = await fresh.raw.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [value])
  return row!.n
}

const failureOf = (work: PromiseLike<unknown>) => Promise.resolve(work).then(() => null, (error: unknown) => error)

/** Every message on the way down an error's cause chain. */
function causes(error: unknown): string {
  const messages: string[] = []
  for (let e = error; e instanceof Error; e = e.cause) messages.push(e.message)
  return messages.join(' | ')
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

  it('has a guard trigger on every one of them, over the columns the shred clears and the one naming the hub', async () => {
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
      const scope = target.scope.via === 'hub-id'
        ? ['hub', target.scope.column ?? 'hub_id']
        : [target.scope.parentTable, target.scope.fk]
      expect(trigger.columns, target.table).toEqual([scope[1]!, ...columns].sort())
      // A parent the trigger function cannot resolve is refused when it runs; the
      // writes below prove each of these, so this pins the arguments themselves.
      expect(trigger.args.replace(/\\000$/, '').split('\\000'), target.table).toEqual([...scope, ...columns])
    }
  })

  it('has a new row for every table a shred deletes, bar the ones named unguarded', () => {
    expect([...Object.keys(ROW_PATHS), ...UNGUARDED].sort()).toEqual(DELETED.map(t => t.table).sort())
  })

  it('has an enabled row guard on every one of them, over the column that names its hub', async () => {
    const rows = await fresh.raw<{ table: string; columns: string[]; args: string; enabled: string }[]>`
      SELECT c.relname AS table, t.tgenabled AS enabled,
             array(SELECT a.attname::text FROM unnest(t.tgattr) k JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k ORDER BY 1) AS columns,
             encode(t.tgargs, 'escape') AS args
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname LIKE '%\\_hub\\_shred\\_row\\_guard' AND NOT t.tgisinternal`
    const byTable = new Map(rows.map(r => [r.table, r]))
    expect([...byTable.keys()].sort()).toEqual([...ROW_TABLES].sort())
    for (const target of DELETED.filter(t => ROW_TABLES.includes(t.table))) {
      const trigger = byTable.get(target.table)!
      const scope = target.scope.via === 'hub-id'
        ? ['hub', target.scope.column ?? 'hub_id']
        : [target.scope.parentTable, target.scope.fk]
      expect([trigger.enabled, trigger.columns], target.table).toEqual(['O', [scope[1]]])
      expect(trigger.args.replace(/\\000$/, '').split('\\000'), target.table).toEqual(scope)
    }
  })
  it('pins the search path of every guard function, so a caller\'s path cannot redirect what they read', async () => {
    const rows = await fresh.raw<{ name: string; config: string[] | null }[]>`
      SELECT p.proname AS name, p.proconfig AS config
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND (p.proname LIKE '%hub\_shred\_%'
             OR p.oid IN (SELECT tgfoid FROM pg_trigger WHERE tgname LIKE '%\_hub\_shred\_%' AND NOT tgisinternal))`
    expect(rows.map(r => r.name).sort()).toEqual([
      'hub_shred_refuse', 'hub_shred_row_guard', 'hub_shred_row_hub', 'hub_shred_write_guard', 'messaging_suppression_hub_shred_scrub',
    ])
    for (const row of rows) expect(row.config, row.name).toEqual(['search_path=pg_catalog, public, pg_temp'])
  })

  it('has a trigger on a change of the hub of every table the guards reach a row through', async () => {
    const parents = new Set(HUB_SHRED_TARGETS.flatMap(t =>
      t.kind !== 'audit-shred' && t.scope.via === 'parent' ? [t.scope.parentTable] : []))
    expect([...parents].sort()).toEqual(['case_records', 'conversations', 'firehose_connections', 'notes', 'recovery_sessions'])
    const rows = await fresh.raw<{ table: string; args: string }[]>`
      SELECT c.relname AS table, encode(t.tgargs, 'escape') AS args
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
        AND t.tgfoid = 'hub_shred_row_guard'::regproc
        AND (t.tgtype & 16) = 16
        AND EXISTS (SELECT 1 FROM unnest(t.tgattr) k JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k WHERE a.attname = 'hub_id')`
    const guarded = new Map(rows.map(r => [r.table, r.args]))
    for (const parent of parents) {
      expect(guarded.get(parent)?.replace(/\\000$/, '').split('\\000'), `${parent} has no trigger on a change of its hub_id`).toEqual(['hub', 'hub_id'])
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
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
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
    expect((await path.read(hubId)).length, 'the row is kept, its wraps are not').toBeGreaterThan(0)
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
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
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
    expect(hubShredWriteRefusal(refused)).toBe('hub_shredded')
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
      expect(failure).toBeInstanceOf(ErasureStageError)
      expect((failure as ErasureStageError).cause).toBeInstanceOf(HubShredIncompleteError)
      expect((failure as ErasureStageError).failure).toMatchObject({ stage: 'verify', reason: 'residue-remains', dataChanged: false })
      expect((failure as ErasureStageError).failure.residue).toContain('notes.admin_envelopes')
      // What the worker does with a throw: the job is visibly failed, with the report.
      await fresh.erasure.markFailed(request!.id, (failure as ErasureStageError).failure, fresh.audit)
    })

    expect(await hubStatus(hubId)).toBe('shred_pending')
    const entries = await fresh.db.select().from(schema.auditLog).where(and(
      isNull(schema.auditLog.hubId), eq(schema.auditLog.action, 'hubShredFailed'), sql`${schema.auditLog.details}->>'hubId' = ${hubId}`,
    ))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.details).toMatchObject({ hubId, stage: 'verify', reason: 'residue-remains', dataChanged: false, residue: ['notes.admin_envelopes'] })
    const [request] = await fresh.db.select().from(schema.erasureRequests).where(eq(schema.erasureRequests.hubId, hubId))
    expect(request!.status).toBe('failed')
  })

  it('names the stage and reason when it fails for any other reason', async () => {
    const missing = uid('no-such-hub')
    const refused = await fresh.shred.execute(missing, EXECUTOR, fresh.audit, fresh.providerMedia).then(() => null, (error: unknown) => error)
    expect((refused as ServiceError).status).toBe(404)
    expect((refused as ErasureStageError).failure).toMatchObject({ stage: 'lookup', reason: 'hub-not-found', dataChanged: false, refused: false })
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
    if (outcome !== null) expect(isDeadlockError(outcome) || hubShredWriteRefusal(outcome) === 'hub_shredded', causes(outcome)).toBe(true)
    expect(hasNoLiveEnvelope('notes', await WRITE_PATHS.notes!.read(hubId))).toBe(true)
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })
})

describe('a new row of a table the shred deletes', () => {
  const start = async (table: string) => {
    const path = ROW_PATHS[table]!
    const hubId = await createHub()
    const ctx = await path.prepare?.(hubId) ?? {}
    return { path, hubId, ctx, count: () => rowCount(table, path.owned(hubId, ctx)) }
  }

  it.each(ROW_TABLES)('%s: written while the shred runs, is refused hub_shredded', async (table) => {
    const { path, hubId, ctx, count } = await start(table)
    const shred = await parkedShred(hubId)

    let writeSettled = false
    const writing = failureOf(path.write(fresh.db, hubId, ctx)).finally(() => { writeSettled = true })
    await untilBlockedOr(() => writeSettled || shred.isSettled(), 2)
    expect(writeSettled, 'the write waits for the shred').toBe(false)

    expect(await shred.finish(), 'the shred completes').toBeNull()
    const refused = await writing
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
    expect(await count()).toBe(0)
  })

  it.each(ROW_TABLES)('%s: already under way when the shred starts, commits first and is deleted', async (table) => {
    const { path, hubId, ctx, count } = await start(table)

    const written = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const writing = fresh.db.transaction(async (tx) => {
      await path.write(tx, hubId, ctx)
      written.resolve()
      await commit.promise
    })
    await Promise.race([written.promise, writing])

    let settled = false
    const shredding = failureOf(fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia))
      .finally(() => { settled = true })
    await untilBlockedOr(() => settled)
    expect(settled, 'the shred waits for the write').toBe(false)

    commit.resolve()
    await writing
    expect(await shredding, 'the shred completes').toBeNull()
    expect(await count()).toBe(0)
    expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: true })
  })

  it.each(ROW_TABLES)('%s: written after the shred, is refused', async (table) => {
    const { path, hubId, ctx, count } = await start(table)
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)

    const refused = await failureOf(path.write(fresh.db, hubId, ctx))
    if (path.parentDeleted) expect(causes(refused)).toContain('violates foreign key constraint')
    else expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
    expect(await count()).toBe(0)
  })

  it.each(ROW_TABLES)('%s: is refused while a shred is pending, and written once it is cancelled', async (table) => {
    const { path, hubId, ctx, count } = await start(table)
    const before = await count()
    await fresh.erasure.createHubShredRequest(hubId, EXECUTOR)

    const refused = await failureOf(path.write(fresh.db, hubId, ctx))
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shred_pending')
    expect(await count()).toBe(before)

    await fresh.erasure.cancelHubShredRequest(hubId)
    await path.write(fresh.db, hubId, ctx)
    expect(await count()).toBe(before + 1)
  })

  it('keeps taking the handle of provider-held audio, which the shred then deletes', async () => {
    const hubId = await createHub()
    await fresh.erasure.createHubShredRequest(hubId, EXECUTOR)
    await fresh.db.insert(schema.providerRecordings).values({ hubId, callId: uid('call'), providerAccount: 'a', kind: 'call' })
    expect(await rowCount('provider_recordings', byHub(hubId))).toBe(1)
  })

  it('that names no hub is not refused', async () => {
    await fresh.db.insert(schema.inviteCodes).values({ code: uid('invite'), expiresAt: later() })
    await fresh.db.insert(schema.providerConfigs).values({ id: uid('provider'), providerType: 'twilio' })
  })

  it.each(['invite_codes', 'contact_identifiers'])('%s: left behind is named by the completeness assertion', async (table) => {
    const { path, hubId, ctx } = await start(table)
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    await fresh.raw.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER ${table}_hub_shred_row_guard`)
    try {
      await path.write(fresh.db, hubId, ctx)
      expect(await fresh.shred.verifyShredded(hubId)).toEqual({ complete: false, residue: [table] })
    } finally {
      await fresh.raw.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${table}_hub_shred_row_guard`)
    }
  })
})

describe('a row moved into a shredded hub', () => {
  async function shreddedHub() {
    const hubId = await createHub()
    const [note] = await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x' }).returning()
    await fresh.shred.execute(hubId, EXECUTOR, fresh.audit, fresh.providerMedia)
    return { hubId, noteId: note!.id }
  }

  it('with a live envelope is refused, by its hub column', async () => {
    const target = await shreddedHub()
    const [note] = await fresh.db.insert(schema.notes).values({ hubId: await createHub(), authorPubkey: 'p', encryptedContent: 'x', adminEnvelopes: ENV }).returning()
    const refused = await failureOf(fresh.db.update(schema.notes).set({ hubId: target.hubId }).where(eq(schema.notes.id, note!.id)))
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
  })

  it('with a live envelope is refused, by its parent', async () => {
    const target = await shreddedHub()
    const [note] = await fresh.db.insert(schema.notes).values({ hubId: await createHub(), authorPubkey: 'p', encryptedContent: 'x' }).returning()
    const [reply] = await fresh.db.insert(schema.noteReplies).values({ noteId: note!.id, authorPubkey: 'p', encryptedContent: 'x', readerEnvelopes: ENV }).returning()
    const refused = await failureOf(fresh.db.update(schema.noteReplies).set({ noteId: target.noteId }).where(eq(schema.noteReplies.id, reply!.id)))
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
  })

  it('that the shred would have deleted is refused', async () => {
    const target = await shreddedHub()
    const code = uid('invite')
    await fresh.db.insert(schema.inviteCodes).values({ code, hubId: await createHub(), expiresAt: later() })
    const refused = await failureOf(fresh.db.update(schema.inviteCodes).set({ hubId: target.hubId }).where(eq(schema.inviteCodes.code, code)))
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe('hub_shredded')
  })
})

describe('the guards under another isolation level', () => {
  /** A repeatable-read writer that waited for the shred would still read the old status. */
  const repeatableRead = (work: (tx: Tx) => Promise<unknown>) => failureOf(fresh.db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`)
    await work(tx)
  }))

  it.each([
    ['notes', WRITE_PATHS.notes!.write],
    ['invite_codes', (tx: Tx, hubId: string) => ROW_PATHS.invite_codes!.write(tx, hubId, {})],
  ] as const)('%s: refuses the write rather than trust a stale status', async (_table, write) => {
    const hubId = await createHub()
    const refused = await repeatableRead(tx => write(tx, hubId, {}))
    expect(causes(refused)).toContain('READ COMMITTED')
  })

  it('records an opt-out without the hub rather than refuse it', async () => {
    const hubId = await createHub()
    expect(await repeatableRead(tx => tx.insert(schema.messagingSuppressions)
      .values({ channel: 'sms', sourceHubId: hubId, sourceExternalId: 'SM3' }))).toBeNull()
    expect(await rowCount('messaging_suppressions', ['source_external_id', 'SM3'])).toBe(0)
  })
})

describe('an opt-out that loses a lock cycle', () => {
  it('is recorded on the retry, so a STOP is never answered with a failure', async () => {
    // The first insert is ended by PostgreSQL's own deadlock code, once.
    await fresh.raw.unsafe(`
      CREATE SEQUENCE lose_once;
      CREATE FUNCTION lose_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('lose_once') = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER lose_once BEFORE INSERT ON messaging_suppressions FOR EACH ROW EXECUTE FUNCTION lose_once();`)
    try {
      const suppression = new MessagingSuppressionService(fresh.db, 'cd'.repeat(32))
      await suppression.suppress({ channel: 'sms', identifiers: ['+15550123'] })
      expect(await suppression.isSuppressed('sms', ['+15550123'])).toBe(true)
    } finally {
      await fresh.raw.unsafe('DROP TRIGGER lose_once ON messaging_suppressions; DROP FUNCTION lose_once(); DROP SEQUENCE lose_once')
    }
  })
})

describe('the answer the app gives a refused write', () => {
  it.each([
    ['shredded', 'hub_shredded'],
    ['shred_pending', 'hub_shred_pending'],
  ])('is 409 for a %s hub, from the database error itself', async (status, code) => {
    const hubId = await createHub()
    await fresh.db.update(schema.hubs).set({ status }).where(eq(schema.hubs.id, hubId))
    const { default: workerApp } = await import('../../app')
    const app = new Hono<AppEnv>()
    // A public route whose service writes a guarded table and lets the error through.
    app.use('*', async (c, next) => {
      c.set('services', {
        blasts: { validatePreferenceToken: () => fresh.db.insert(schema.inviteCodes).values({ code: uid('invite'), hubId, expiresAt: later() }) },
      } as unknown as AppEnv['Variables']['services'])
      await next()
    })
    app.route('/', workerApp as unknown as Hono<AppEnv>)

    const response = await app.request('/api/messaging/preferences?token=t', {}, { ENVIRONMENT: 'development' })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code })
  })
})

describe('a parent moved into a hub that may not take it', () => {
  interface Parent {
    /** A row of the parent in `hubId` that holds no envelope itself, with a child that holds a live one. */
    make: (hubId: string) => Promise<string>
    idColumn: string
  }
  const PARENTS: Record<string, Parent> = {
    notes: {
      idColumn: 'id',
      make: async (hubId) => {
        const [note] = await fresh.db.insert(schema.notes).values({ hubId, authorPubkey: 'p', encryptedContent: 'x' }).returning()
        await fresh.db.insert(schema.noteReplies).values({ noteId: note!.id, authorPubkey: 'p', encryptedContent: 'x', readerEnvelopes: ENV })
        return note!.id
      },
    },
    conversations: {
      idColumn: 'id',
      make: async (hubId) => {
        const id = await conversation(hubId)
        await fresh.db.insert(schema.messages).values({ conversationId: id, direction: 'inbound', encryptedContent: 'x', readerEnvelopes: ENV })
        await fresh.db.insert(schema.contactIdentifiers).values({ conversationId: id, encryptedIdentifier: 'sealed' })
        return id
      },
    },
    case_records: {
      idColumn: 'id',
      make: async (hubId) => {
        const id = await caseRecord(hubId)
        await fresh.db.insert(schema.caseInteractions).values({ caseId: id, interactionType: 'note', authorPubkey: 'p', interactionTypeHash: 'h', contentEnvelopes: ENV })
        return id
      },
    },
    firehose_connections: {
      idColumn: 'id',
      make: async (hubId) => (await firehoseConnection(hubId)).connectionId,
    },
    recovery_sessions: {
      idColumn: 'session_id',
      make: async (hubId) =>
        (await fresh.db.insert(schema.recoverySessions).values({ hubId, userPubkey: 'u', newDevicePubkey: 'd', expiresAt: later() }).returning())[0]!.sessionId,
    },
  }

  const move = (table: string, id: string, hubId: string) =>
    failureOf(fresh.db.execute(sql`UPDATE ${sql.raw(table)} SET hub_id = ${hubId} WHERE ${sql.raw(PARENTS[table]!.idColumn)} = ${id}`))
  const hubOf = async (table: string, id: string) =>
    (await fresh.raw.unsafe<{ hub_id: string }[]>(`SELECT hub_id FROM ${table} WHERE ${PARENTS[table]!.idColumn} = $1`, [id]))[0]!.hub_id

  it('covers every table the guards reach a row through', () => {
    const parents = HUB_SHRED_TARGETS.flatMap(t => (t.kind !== 'audit-shred' && t.scope.via === 'parent' ? [t.scope.parentTable] : []))
    expect(Object.keys(PARENTS).sort()).toEqual([...new Set(parents)].sort())
  })

  it.each(Object.keys(PARENTS).flatMap(table => [
    [table, 'shredded', 'hub_shredded'],
    [table, 'shred_pending', 'hub_shred_pending'],
  ]))('%s: is refused into a %s hub, whatever the parent itself holds, and stays where it was', async (table, status, code) => {
    const from = await createHub()
    const to = await createHub()
    await fresh.db.update(schema.hubs).set({ status }).where(eq(schema.hubs.id, to))
    const id = await PARENTS[table]!.make(from)
    const refused = await move(table, id, to)
    expect(hubShredWriteRefusal(refused), causes(refused)).toBe(code)
    expect(await hubOf(table, id)).toBe(from)
  })

  it.each(Object.keys(PARENTS))('%s: still moves between hubs that may take it', async (table) => {
    const from = await createHub()
    const to = await createHub()
    const id = await PARENTS[table]!.make(from)
    expect(await move(table, id, to)).toBeNull()
    expect(await hubOf(table, id)).toBe(to)
  })

  // The move guard of these three fires on a change of hub, not on every statement that
  // names the column: the envelope guard they already carry judges the rest.
  it.each(['notes', 'conversations', 'case_records'])('%s: is not refused for an update that leaves its hub as it was', async (table) => {
    const hubId = await createHub()
    const id = await PARENTS[table]!.make(hubId)
    await fresh.db.update(schema.hubs).set({ status: 'shredded' }).where(eq(schema.hubs.id, hubId))
    expect(await move(table, id, hubId)).toBeNull()
  })
})

describe('the guards under a caller whose search path puts another schema first', () => {
  const failureCode = (error: unknown) => (error as { code?: string } | null)?.code ?? null

  beforeAll(async () => {
    // A `hubs` table that calls every hub active, and a `hashtext` that is another lock.
    await fresh.raw.unsafe(`
      CREATE SCHEMA shadow;
      CREATE TABLE shadow.hubs (id text PRIMARY KEY, status text NOT NULL);
      CREATE FUNCTION shadow.hashtext(text) RETURNS integer LANGUAGE sql AS 'SELECT 0';`)
  })
  afterAll(async () => { await fresh.raw.unsafe('DROP SCHEMA shadow CASCADE') })

  /** `work` on one connection, in a transaction whose search path puts `shadow` first, as a session or role default would. */
  const shadowed = (hubId: string, work: (sql: typeof fresh.raw) => Promise<unknown>) =>
    failureOf(fresh.raw.begin(async (tx) => {
      await tx.unsafe('INSERT INTO shadow.hubs (id, status) VALUES ($1, \'active\') ON CONFLICT (id) DO NOTHING', [hubId])
      await tx.unsafe('SET LOCAL search_path = shadow, pg_catalog, public')
      await work(tx as unknown as typeof fresh.raw)
    }))

  it('refuses an envelope write to a shredded hub, as the envelope guard does under the default path', async () => {
    const hubId = await createHub()
    await fresh.db.update(schema.hubs).set({ status: 'shredded' }).where(eq(schema.hubs.id, hubId))
    const refused = await shadowed(hubId, tx => tx.unsafe(
      'INSERT INTO public.notes (hub_id, author_pubkey, encrypted_content, admin_envelopes) VALUES ($1, \'p\', \'x\', $2::jsonb)', [hubId, JSON.stringify(ENV)]))
    expect(failureCode(refused), causes(refused)).toBe('LH409')
  })

  it('refuses a write whose session has made a temporary `hubs` and `conversations`, which an unnamed pg_temp would search first', async () => {
    const hubId = await createHub()
    const from = await createHub()
    const id = await conversation(from)
    await fresh.db.update(schema.hubs).set({ status: 'shredded' }).where(eq(schema.hubs.id, hubId))
    const refused = await failureOf(fresh.raw.begin(async (tx) => {
      await tx.unsafe('CREATE TEMP TABLE hubs (id text, status text) ON COMMIT DROP')
      await tx.unsafe('INSERT INTO pg_temp.hubs VALUES ($1, \'active\')', [hubId])
      await tx.unsafe('INSERT INTO public.invite_codes (code, hub_id, expires_at) VALUES ($1, $2, now() + interval \'1 hour\')', [uid('invite'), hubId])
    }))
    expect(failureCode(refused), causes(refused)).toBe('LH409')
    const moved = await failureOf(fresh.raw.begin(async (tx) => {
      await tx.unsafe('CREATE TEMP TABLE conversations (id text, hub_id text) ON COMMIT DROP')
      await tx.unsafe('INSERT INTO pg_temp.conversations VALUES ($1, $2)', [id, 'a-hub-that-takes-anything'])
      await tx.unsafe('INSERT INTO public.contact_identifiers (conversation_id, encrypted_identifier) VALUES ($1, \'sealed\')', [id])
      await tx.unsafe('UPDATE public.conversations SET hub_id = $1 WHERE id = $2', [hubId, id])
    }))
    expect(failureCode(moved), causes(moved)).toBe('LH409')
  })

  it('refuses a new row of a table the shred deletes, shredded or pending', async () => {
    for (const [status, code] of [['shredded', 'LH409'], ['shred_pending', 'LH423']] as const) {
      const hubId = await createHub()
      await fresh.db.update(schema.hubs).set({ status }).where(eq(schema.hubs.id, hubId))
      const refused = await shadowed(hubId, tx => tx.unsafe(
        'INSERT INTO public.invite_codes (code, hub_id, expires_at) VALUES ($1, $2, now() + interval \'1 hour\')', [uid('invite'), hubId]))
      expect(failureCode(refused), `${status}: ${causes(refused)}`).toBe(code)
    }
  })

  it('refuses a conversation moved into a shredded hub, and a child of one', async () => {
    const hubId = await createHub()
    const from = await createHub()
    const id = await conversation(from)
    await fresh.db.update(schema.hubs).set({ status: 'shredded' }).where(eq(schema.hubs.id, hubId))
    const refused = await shadowed(hubId, tx => tx.unsafe('UPDATE public.conversations SET hub_id = $1 WHERE id = $2', [hubId, id]))
    expect(failureCode(refused), causes(refused)).toBe('LH409')
    const child = await shadowed(hubId, tx => tx.unsafe(
      'INSERT INTO public.contact_identifiers (conversation_id, encrypted_identifier) VALUES ($1, \'sealed\')', [id]))
    expect(child, 'a child of a conversation in an active hub is not refused').toBeNull()
  })

  it('records an opt-out received through a shredded hub without the hub', async () => {
    const hubId = await createHub()
    await fresh.db.update(schema.hubs).set({ status: 'shredded' }).where(eq(schema.hubs.id, hubId))
    let row: { source_hub_id: string | null } | undefined
    const failed = await shadowed(hubId, async (tx) => {
      ;[row] = await tx.unsafe('INSERT INTO public.messaging_suppressions (id, channel, source_hub_id, source_external_id) VALUES ($1, \'sms\', $2, \'SM9\') RETURNING source_hub_id', [uid('supp'), hubId]) as unknown as { source_hub_id: string | null }[]
    })
    expect(failed).toBeNull()
    expect(row!.source_hub_id).toBeNull()
  })
})
