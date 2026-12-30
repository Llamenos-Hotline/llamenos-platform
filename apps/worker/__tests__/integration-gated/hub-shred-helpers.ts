/**
 * Shared decrypt-path helpers for the hub-shred integration suites.
 *
 * Tasks 4-7 of docs/superpowers/plans/2026-10-04-hub-deletion-crypto-shred.md
 * all need to prove readability with REAL crypto — a mocked unwrap cannot
 * tell "envelope destroyed" from "envelope returned garbage". Written once
 * here so a second copy cannot assert the wrong thing in a second place.
 *
 * Requires postgres at DATABASE_URL. Each consumer gets its own database,
 * created with the real migrations and dropped on teardown.
 *
 * `db` is built by the app's own factory (`openDatabase`, db/index.ts) on the
 * Bun SQL driver, behind the pool gate — the handle production runs on, so the
 * re-entry guard (#1208) fires here exactly as it does there. This tier runs
 * under Bun (vitest.integration.config.ts, project `worker-integration-gated`).
 * A handle built any other way — a different driver wrapped in drizzle and cast
 * to `Database` — has no gate, and a nested transaction on it just takes a second
 * connection and commits: that is how an isolation suite's audit-entry assertion
 * passed on every run while every production shred aborted (#3665). The guard
 * test `unit/gated-test-database.test.ts` refuses that construction.
 *
 * `raw` is a separate connection to the same database, the test's own SQL
 * console for seeding and inspection. It is never handed to the code under test.
 */

// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { expect, vi } from 'vitest'
import postgres from 'postgres'
import { eq } from 'drizzle-orm'
import { x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import { contentOpen, shapeOpen, type Shape } from '@llamenos/crypto/ffi'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { encryptMessageForStorage } from '../../lib/crypto'
import { createSettingsDomain, type SettingsDomainServices } from '../../services/settings-domain'
import { IdentityService } from '../../services/identity'
import { AuditService } from '../../services/audit'
import { ErasureService } from '../../services/erasure'
import { HubShredService, type BlobMirrorStore } from '../../services/hub-shred'
import { ProviderRecordingsService, type ProviderMediaEraser } from '../../services/provider-recordings'
import { CallRecordingsService } from '../../services/call-recordings'
import { IncidentService } from '../../services/incidents'
import type { BlobStorage } from '../../types'
import type { TelephonyAdapter } from '../../telephony/adapter'
import { notes } from '../../db/schema'
import { requireDatabaseUrl } from '../helpers/database-url'

/**
 * The app's own database factory, loaded past any `vi.mock('../../db')` a suite
 * installs. Seven suites replace the module with a bare `getDb` stub so the
 * service factories they exercise resolve without a server database; the handle
 * under test must still come from the real factory, so it is loaded as
 * `importActual` rather than imported.
 */
/** HMAC_SECRET of the services `freshHubDb` builds: the key of every erased-actor marker they write (#4185). */
export const HMAC_SECRET = '1a'.repeat(32)

const database = () => vi.importActual<typeof import('../../db')>('../../db')

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const DATABASE_URL = requireDatabaseUrl()

/** Stored records seal with no AAD; the label is bound as the HPKE info. */

/**
 * Temporal columns read as the text PostgreSQL prints, not as `Date`.
 *
 * `raw` used to be the very connection drizzle-orm/postgres-js wrapped, and drizzle
 * installs pass-through parsers on its client, so a raw read returned `timestamptz`
 * as full-precision text (microseconds). The suites' plaintext scans and
 * microsecond-precision assertions read it that way; a plain postgres.js connection
 * rounds to a millisecond `Date`.
 */
const temporalAsText = {
  to: 0,
  from: [1082, 1083, 1114, 1184],
  serialize: (value: unknown) => String(value),
  parse: (value: string) => value,
}

function urlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

/** A real X25519 keypair — the same primitive the Rust DHKEM uses. */
export function reader(): { secret: Uint8Array; pubkey: string } {
  const secret = new Uint8Array(32)
  crypto.getRandomValues(secret)
  return { secret, pubkey: bytesToHex(x25519.getPublicKey(secret)) }
}

/**
 * The real decrypt path: unwrap the content key out of an HPKE envelope,
 * exactly as a reader opens a stored record (apps/worker/lib/crypto.ts):
 * HPKE info = label, no AAD — client-sealed and server-sealed records share
 * the format and carry no format marker.
 */
export function openEnvelope(
  secret: Uint8Array,
  env: { enc: string; ct: string },
  shape: Extract<Shape, 'message-key' | 'call-meta-key'> = 'message-key',
): Uint8Array {
  return shapeOpen(shape, secret, [], { enc: env.enc, ct: env.ct })
}

/** Unwrap AND open, returning the plaintext. Throws if either step fails. */
export function readSealed(
  secret: Uint8Array,
  env: { enc: string; ct: string },
  encryptedContent: string,
  shape: Extract<Shape, 'message-key' | 'call-meta-key'> = 'message-key',
): string {
  const key = openEnvelope(secret, env, shape)
  return new TextDecoder().decode(contentOpen(shape, key, hexToBytes(encryptedContent)))
}

/**
 * Seed a note whose author and an admin can both genuinely decrypt it.
 * The plaintext is distinctive so tests can prove byte-level recovery.
 */
export async function seedReadableNote(
  db: Database,
  hubId: string,
  author: ReturnType<typeof reader> = reader(),
  plaintext = 'caller disclosed an address',
): Promise<{
  note: typeof notes.$inferSelect
  author: ReturnType<typeof reader>
  admin: ReturnType<typeof reader>
  plaintext: string
}> {
  const admin = reader()
  const sealed = encryptMessageForStorage(plaintext, [author.pubkey, admin.pubkey])
  const [note] = await db
    .insert(schema.notes)
    .values({
      hubId,
      authorPubkey: author.pubkey,
      encryptedContent: sealed.encryptedContent,
      authorEnvelope: sealed.readerEnvelopes[0],
      adminEnvelopes: [sealed.readerEnvelopes[1]],
    })
    .returning()
  return { note: note!, author, admin, plaintext }
}

/** Re-read a note and unwrap its author envelope, proving it is still readable. */
export async function expectNoteReadable(
  db: Database,
  noteId: string,
  secret: Uint8Array,
  expectedPlaintext: string,
): Promise<void> {
  const [row] = await db.select().from(schema.notes).where(eq(schema.notes.id, noteId))
  const key = openEnvelope(secret, row!.authorEnvelope as { enc: string; ct: string })
  const plain = new TextDecoder().decode(
    contentOpen('message-key', key, hexToBytes(row!.encryptedContent)),
  )
  expect(plain).toBe(expectedPlaintext)
}

export interface FreshHubDb extends SettingsDomainServices {
  db: Database
  raw: ReturnType<typeof postgres>
  identity: IdentityService
  audit: AuditService
  erasure: ErasureService
  shred: HubShredService
  /** The provider-recording ledger (#2297), on this database. */
  recordings: ProviderRecordingsService
  /** Hub incidents (#2341); the provider-recording ledger signals them on a failed deletion. */
  incidents: IncidentService
  /** The server's sealed call-recording copies (#2309), kept in an in-memory object store. */
  callRecordings: CallRecordingsService
  /** What `HubShredService.execute` deletes provider-held audio through; resolves the adapter set by useTelephonyAdapter. */
  providerMedia: ProviderMediaEraser
  /** Attach a blob store after construction, before use. */
  useBlobStorage(blob: BlobMirrorStore | undefined): void
  /** The adapter every hub's provider-held recordings are deleted through (default: none configured). */
  useTelephonyAdapter(adapter: Pick<TelephonyAdapter, 'deleteRecording' | 'providerAccountId'> | null): void
  setup(): Promise<void>
  teardown(): Promise<void>
}

/**
 * beforeAll/afterAll pair: own database, real migrations, dropped on teardown.
 * Caller wires `beforeAll(fresh.setup, 180_000)` / `afterAll(fresh.teardown, 60_000)`.
 */
export function freshHubDb(name: string): FreshHubDb {
  const DB_NAME = `${name}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let sql: ReturnType<typeof postgres> | undefined
  let blobStorage: BlobMirrorStore | undefined
  let telephonyAdapter: Pick<TelephonyAdapter, 'deleteRecording' | 'providerAccountId'> | null = null
  // The server's sealed call-recording copies (#2309) live in an in-memory
  // store; a deletion is also forwarded to whatever store a test attached, so
  // a test observing deletions sees these keys too.
  const recordingBlobs = new Map<string, Uint8Array>()
  const recordingStore: Pick<BlobStorage, 'put' | 'get' | 'delete'> = {
    async put(key, body) {
      if (!(body instanceof Uint8Array)) throw new Error('test recording store accepts Uint8Array bodies only')
      recordingBlobs.set(key, body)
    },
    async get(key) {
      const bytes = recordingBlobs.get(key)
      if (!bytes) return null
      return { body: new Blob([new Uint8Array(bytes)]).stream(), size: bytes.byteLength, arrayBuffer: async () => new Uint8Array(bytes).buffer }
    },
    async delete(key) {
      await blobStorage?.delete(key)
      recordingBlobs.delete(key)
    },
  }

  const dbRef: FreshHubDb = {
    db: undefined as unknown as Database,
    raw: undefined as unknown as ReturnType<typeof postgres>,
    ...({} as SettingsDomainServices),
    identity: undefined as unknown as IdentityService,
    audit: undefined as unknown as AuditService,
    erasure: undefined as unknown as ErasureService,
    shred: undefined as unknown as HubShredService,
    recordings: undefined as unknown as ProviderRecordingsService,
    incidents: undefined as unknown as IncidentService,
    callRecordings: undefined as unknown as CallRecordingsService,
    providerMedia: undefined as unknown as ProviderMediaEraser,
    useBlobStorage(blob) {
      blobStorage = blob
    },
    useTelephonyAdapter(adapter) {
      telephonyAdapter = adapter
    },
    async setup() {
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
      if (migrate.status !== 0) {
        throw new Error(`migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)
      }

      sql = postgres(urlFor(DB_NAME), { max: 2, types: { temporalAsText } })
      const { openDatabase } = await database()
      const db = openDatabase(urlFor(DB_NAME), { name: `shred-test:${name}`, max: 4, idleTimeout: 0, acquireTimeoutMs: 10_000 })
      const identity = new IdentityService(db, undefined, 'a'.repeat(64), HMAC_SECRET)
      const audit = new AuditService(db)
      const erasure = new ErasureService(db, {
        deleteEnvelopeMirrors: (fileIds) =>
          new HubShredService(db, blobStorage).deleteBlobEnvelopeMirrors(fileIds),
      }, HMAC_SECRET)
      dbRef.db = db
      dbRef.raw = sql
      Object.assign(dbRef, createSettingsDomain(db, undefined, HMAC_SECRET))
      dbRef.identity = identity
      dbRef.audit = audit
      dbRef.erasure = erasure
      dbRef.callRecordings = new CallRecordingsService(db, recordingStore, 'ab'.repeat(32))
      dbRef.incidents = new IncidentService(db, audit)
      dbRef.recordings = new ProviderRecordingsService(db, audit, dbRef.callRecordings, dbRef.incidents)
      dbRef.providerMedia = dbRef.recordings.eraser(async () => telephonyAdapter as TelephonyAdapter | null)
    },
    async teardown() {
      if (dbRef.db) await (await database()).closeDatabase(dbRef.db)
      await sql?.end()
      const admin = postgres(DATABASE_URL, { max: 1 })
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
      } finally {
        await admin.end()
      }
    },
  }
  // `shred` resolves the blob store at access time so a test can attach a fake
  // store after setup; the service is stateless, so a fresh instance per use
  // is equivalent.
  Object.defineProperty(dbRef, 'shred', {
    enumerable: true,
    get: () => new HubShredService(dbRef.db, blobStorage),
  })
  return dbRef
}
