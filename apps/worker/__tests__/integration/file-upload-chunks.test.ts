/**
 * Chunked upload bookkeeping and message attachments — real PostgreSQL (#3004, #2491).
 *
 * The bookkeeping lives in single conditional UPDATEs, so a mocked `db` proves
 * nothing about it: whether a re-sent chunk is counted twice, whether an index
 * past `total_chunks` is admitted, whether two simultaneous completes both win
 * and whether a message can attach a file it has no right to are all decided by
 * the statements Postgres runs.
 *
 * Requires postgres at DATABASE_URL. Each run uses an isolated schema that is
 * dropped on teardown.
 */

// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'
import '../mocks/llamenos-crypto-ffi'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { ConversationsService } from '../../services/conversations'
import { requireDatabaseUrl } from '../helpers/database-url'
import { createSchemaTables, insertTestHub } from '../helpers/schema-ddl'
import { CRYPTO_FORMAT_V1 } from '@protocol/crypto-format'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const DATABASE_URL = requireDatabaseUrl()
const TEST_SCHEMA = `test_file_chunks_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

const HUB = 'hub-chunks'
const OTHER_HUB = 'hub-chunks-other'
const CONV = 'conv-chunks'
const OTHER_CONV = 'conv-chunks-other'
const ENVELOPE = { pubkey: 'ad'.repeat(32), enc: 'b'.repeat(64), ct: 'c'.repeat(96) }

let adminSql: ReturnType<typeof postgres>
let testSql: ReturnType<typeof postgres>
let service: ConversationsService

beforeAll(async () => {
  adminSql = postgres(DATABASE_URL, { max: 1 })
  await createSchemaTables(adminSql, TEST_SCHEMA, [schema.files, schema.messages])
  // Several connections: the races only exist across distinct connections.
  testSql = postgres(DATABASE_URL, { max: 16, connection: { search_path: TEST_SCHEMA } })
  const db = drizzle({ client: testSql, schema }) as unknown as Database
  await insertTestHub(db, HUB)
  await insertTestHub(db, OTHER_HUB)
  service = new ConversationsService(db)
})

afterAll(async () => {
  await adminSql`DROP SCHEMA IF EXISTS ${adminSql(TEST_SCHEMA)} CASCADE`
  await adminSql.end()
  await testSql.end()
})

beforeEach(async () => {
  await testSql`TRUNCATE TABLE messages, files, conversations CASCADE`
  // Reports: their messages are format 1, so the attachment rules below need no
  // hub chain. A thread's message attaches files through the same statement.
  await testSql`INSERT INTO conversations (id, hub_id, channel_type, status, metadata) VALUES (${CONV}, ${HUB}, 'web', 'active', '{"type":"report"}'::jsonb), (${OTHER_CONV}, ${HUB}, 'web', 'active', '{"type":"report"}'::jsonb)`
})

async function newUpload(id: string, totalChunks: number, conversationId = CONV): Promise<void> {
  await service.createFile({
    id,
    hubId: HUB,
    owner: { kind: 'conversation', conversationId },
    uploadedBy: 'uploader',
    recipientEnvelopes: [ENVELOPE],
    encryptedMetadata: [],
    totalSize: totalChunks,
    totalChunks,
  })
}

async function completeUpload(id: string, totalChunks: number, conversationId = CONV): Promise<void> {
  await newUpload(id, totalChunks, conversationId)
  for (let i = 0; i < totalChunks; i++) await service.recordChunk(id, HUB, i)
  expect(await service.claimFileForAssembly(id, HUB)).toBe(true)
  await service.markFileComplete(id)
}

describe('recordChunk', () => {
  it('counts a re-sent chunk once', async () => {
    await newUpload('u1', 3)
    await service.recordChunk('u1', HUB, 0)
    await service.recordChunk('u1', HUB, 0)
    const row = await service.recordChunk('u1', HUB, 0)
    expect(row?.completedChunks).toBe(1)
    expect(row?.receivedChunks).toEqual([0])
  })

  it('does not reach "all chunks uploaded" with one index missing', async () => {
    await newUpload('u2', 3)
    for (const i of [0, 0, 2, 2]) await service.recordChunk('u2', HUB, i)
    const file = await service.getFileInHub('u2', HUB)
    expect(file.completedChunks).toBe(2)
    expect(file.receivedChunks).toEqual([0, 2])
    expect(await service.claimFileForAssembly('u2', HUB)).toBe(false)
    expect((await service.getFileInHub('u2', HUB)).status).toBe('uploading')
  })

  it('refuses an index at or past total_chunks, and a negative one', async () => {
    await newUpload('u3', 2)
    expect(await service.recordChunk('u3', HUB, 2)).toBeNull()
    expect(await service.recordChunk('u3', HUB, 99)).toBeNull()
    expect(await service.recordChunk('u3', HUB, -1)).toBeNull()
    expect((await service.getFileInHub('u3', HUB)).completedChunks).toBe(0)
  })

  it('is safe under simultaneous re-sends of the same chunk', async () => {
    await newUpload('u4', 4)
    await Promise.all(Array.from({ length: 12 }, (_, n) => service.recordChunk('u4', HUB, n % 3)))
    const file = await service.getFileInHub('u4', HUB)
    expect(file.receivedChunks).toEqual([0, 1, 2])
    expect(file.completedChunks).toBe(3)
  })

  it('refuses a chunk of an upload already claimed, and one named through another hub', async () => {
    await newUpload('u5', 1)
    expect(await service.recordChunk('u5', OTHER_HUB, 0)).toBeNull()
    await service.recordChunk('u5', HUB, 0)
    await service.claimFileForAssembly('u5', HUB)
    expect(await service.recordChunk('u5', HUB, 0)).toBeNull()
  })
})

describe('claimFileForAssembly (#2491)', () => {
  it('lets exactly one of N simultaneous completes win', async () => {
    await newUpload('c1', 2)
    await service.recordChunk('c1', HUB, 0)
    await service.recordChunk('c1', HUB, 1)
    const results = await Promise.all(Array.from({ length: 10 }, () => service.claimFileForAssembly('c1', HUB)))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await service.getFileInHub('c1', HUB)).status).toBe('assembling')
  })

  it('hands the upload back on release, and can then be claimed again', async () => {
    await newUpload('c2', 1)
    await service.recordChunk('c2', HUB, 0)
    expect(await service.claimFileForAssembly('c2', HUB)).toBe(true)
    await service.releaseFileAssembly('c2')
    expect((await service.getFileInHub('c2', HUB)).status).toBe('uploading')
    expect(await service.claimFileForAssembly('c2', HUB)).toBe(true)
  })

  it('does not complete a file that was never claimed', async () => {
    await newUpload('c3', 1)
    await expect(service.markFileComplete('c3')).rejects.toMatchObject({ status: 404 })
  })
})

describe('addMessage attachments (#3004)', () => {
  const add = (attachmentIds: string[], conversationId = CONV) =>
    service.addMessage({
      conversationId,
      direction: 'outbound',
      authorPubkey: 'author',
      content: { format: CRYPTO_FORMAT_V1, encryptedContent: 'x', readerEnvelopes: [ENVELOPE] },
      hasAttachments: attachmentIds.length > 0,
      attachmentIds,
    })

  it('writes files.message_id for the attached files', async () => {
    await completeUpload('f1', 1)
    const msg = await add(['f1'])
    const file = await service.getFileInHub('f1', HUB)
    expect(file.messageId).toBe(msg.id)
  })

  it('rejects an id that names no file, and stores no message', async () => {
    await expect(add(['no-such-file'])).rejects.toMatchObject({ status: 400 })
    const [{ count }] = await testSql`SELECT count(*)::int AS count FROM messages`
    expect(count).toBe(0)
  })

  it('rejects a file of another conversation', async () => {
    await completeUpload('f2', 1, OTHER_CONV)
    await expect(add(['f2'])).rejects.toMatchObject({ status: 400 })
    expect((await service.getFileInHub('f2', HUB)).messageId).toBeNull()
  })

  it('rejects a file that is not complete', async () => {
    await newUpload('f3', 1)
    await expect(add(['f3'])).rejects.toMatchObject({ status: 400 })
  })

  it('rejects a file a message already holds, and leaves no half-attached set', async () => {
    await completeUpload('f4', 1)
    await completeUpload('f5', 1)
    await add(['f4'])
    await expect(add(['f5', 'f4'])).rejects.toMatchObject({ status: 400 })
    expect((await service.getFileInHub('f5', HUB)).messageId).toBeNull()
  })

  it('treats a repeated id as one attachment', async () => {
    await completeUpload('f6', 1)
    const msg = await add(['f6', 'f6'])
    expect(msg.attachmentIds).toEqual(['f6'])
  })
})
