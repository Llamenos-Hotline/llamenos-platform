/**
 * `/api/test-reset*` clears a database that holds evidence (#3150) — real
 * PostgreSQL migrated by the real migrations, Bun-native driver, the real
 * `routes/dev.ts` over the real `createServices` registry.
 *
 * MUST run under `bun test`, NOT vitest (bun-jsonb columns):
 *   bun test apps/worker/__tests__/integration-bun/test-reset-evidence.test.ts
 *
 * `evidence.file_id` is NOT NULL REFERENCES files(id) with no ON DELETE: it is
 * what makes an evidence entry name a file that exists (#2462), and it must
 * stay that way. The reset used to delete `files` (ConversationsService.reset)
 * before `evidence` (CasesService.reset), so as soon as one evidence row
 * existed every reset variant answered 500, and the next scenario started on
 * a half-cleared database.
 *
 * The reset runs on its own database so wiping it cannot touch another suite's
 * rows, and each variant is asserted to leave the evidence AND its file gone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Hono } from 'hono'
import postgres from 'postgres'
import { sql } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { openDatabase, closeDatabase, type Database } from '../../db'
import * as schema from '../../db/schema'
import { createServices } from '../../services'
import dev from '../../routes/dev'
import type { AppEnv } from '../../types'
import { requireDatabaseUrl } from '../helpers/database-url'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const DATABASE_URL = requireDatabaseUrl()
const DB_NAME = `test_reset_evidence_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

const SECRET = 'test-reset-evidence-secret'
const ENV = { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true', DEV_RESET_SECRET: SECRET }

function urlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

let db: Database
let app: Hono<AppEnv>

beforeAll(async () => {
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`)
  } finally {
    await admin.end()
  }
  const migrate = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: urlFor(DB_NAME) },
    encoding: 'utf-8',
    timeout: 120_000,
  })
  if (migrate.status !== 0) throw new Error(`migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)

  db = openDatabase(urlFor(DB_NAME), { name: 'test-reset-evidence', max: 4, idleTimeout: 0, acquireTimeoutMs: 10_000 })
  const services = createServices(db, { env: ENV })
  app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', services)
    await next()
  })
  app.route('/', dev)
}, 180_000)

afterAll(async () => {
  await closeDatabase(db)
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  } finally {
    await admin.end()
  }
}, 60_000)

const HUB = 'hub-reset-evidence'

/** A hub, a case record, the file it owns, and an evidence entry naming that file. */
async function seedEvidence(): Promise<void> {
  await db.insert(schema.hubs).values({ id: HUB, name: HUB, slug: HUB, createdBy: 'test-fixture' }).onConflictDoNothing()
  const [record] = await db
    .insert(schema.caseRecords)
    // Status is sealed inside the record's encrypted fields since #2779; the
    // retired status_hash column is never written. The reset needs no status.
    .values({ hubId: HUB, createdBy: 'test-fixture' })
    .returning({ id: schema.caseRecords.id })
  const [file] = await db
    .insert(schema.files)
    .values({ hubId: HUB, ownerKind: 'entity_field', uploadedBy: 'test-fixture' })
    .returning({ id: schema.files.id })
  await db.insert(schema.evidence).values({
    caseId: record!.id,
    fileId: file!.id,
    filename: 'photo.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 1,
    classification: 'sealed',
    integrityHash: 'a'.repeat(64),
    uploadedBy: 'test-fixture',
  })
}

async function rows(table: 'evidence' | 'files' | 'case_records'): Promise<number> {
  const result = await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`)
  return Number((result as unknown as Array<{ n: number }>)[0]!.n)
}

beforeEach(seedEvidence)

describe('/api/test-reset* with an evidence row present', () => {
  it.each(['/test-reset', '/test-reset-no-admin', '/test-reset-records'])(
    '%s answers 200 and leaves no evidence, file or case record',
    async (route) => {
      expect(await rows('evidence')).toBe(1)
      expect(await rows('files')).toBe(1)

      const res = await app.request(route, { method: 'POST', headers: { 'X-Test-Secret': SECRET } }, ENV)

      expect(await res.text()).toContain('"ok":true')
      expect(res.status).toBe(200)
      expect(await rows('evidence')).toBe(0)
      expect(await rows('files')).toBe(0)
      expect(await rows('case_records')).toBe(0)
    },
  )
})
