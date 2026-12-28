/**
 * v2 files (#3245, files spec #3007): the upload protocol, access, deletion and
 * collection of STREAM-sealed files.
 *
 * - **The switch** ({@link SealedFilesOpts.format2Files}) is off by default: init,
 *   the only place a file row is created, refuses `format_not_enabled` before it
 *   reads or stores anything. Reads, deletion and collection do not depend on it.
 * - **Init** takes the file's two tiers, sealed by the client to the parent's
 *   declared readers (F1); the write guard is the one every v2 document has
 *   (`GroupKeysService.assertHeadersExactly`, or the fresh thread generation).
 *   The server stores the row `pending`, with the quota check (F5).
 * - **Segments** are stored once each under `hubs/<hub>/files/<file>/seg-<i>`.
 *   An index is claimed with its hash (the `sealed_file_segments` primary key)
 *   before the write, and received once the write is confirmed; a re-send of the
 *   same bytes is a no-op, different bytes at one index a 409. No connection is
 *   held while the store is written to ({@link SealedFilesService.putSegment}).
 * - **Complete** is a compare-and-set on `status = 'pending'`: every index is
 *   stored, the crate computes the Merkle root from the stored hashes and
 *   verifies the uploader's signature, and the row becomes `complete`.
 * - **Delete** removes blobs first and the row after, the row `deleting` until a
 *   listing of the file's prefix is empty. Hub erasure and parent deletion call
 *   the same path ({@link SealedFilesService.deleteHubFiles}). The tombstone a
 *   row's delete leaves is collected once no segment write can still land.
 */
import { and, count, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { fileServerCall } from '@llamenos/crypto/ffi'
import { CryptoError } from '@llamenos/crypto/ffi'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { SEALED_TIER_NUMBER, ADMINS_GROUP, threadReadersFor, type SealedHeader, type SealedTier } from '@protocol/schemas/sealed'
import {
  DEFAULT_HUB_FILE_QUOTA_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  FORMAT_NOT_ENABLED_CODE,
  MAX_SEGMENT_CIPHERTEXT_BYTES,
  PENDING_UPLOAD_TTL_MS,
  filePrefix,
  hubPrefix,
  segmentKey,
  type InitSealedFileBody,
  type SealedFileParent,
  type SealedFileResponse,
} from '@protocol/schemas/sealed-files'
import type { Database } from '../db'
import { caseRecords, conversations, hubSettings, sealedFileSegments, sealedFileTombstones, sealedFiles } from '../db/schema'
import type { SealedFileStatus } from '../db/schema/sealed-files'
import type { BlobStorage } from '../types'
import { createLogger } from '../lib/logger'
import { BlobStoreTimeoutError, DEFAULT_BLOB_STORE_LIMITS, transferMs, withinDeadline, type BlobStoreLimits } from '../lib/blob-deadline'
import { deleteBlobPrefix } from '../lib/blob-prefix'
import { GroupKeysService, V2RejectedError } from './group-keys'
import { isThread } from './conversations'
import { holdHubForKeyWrite, passHubChainGate } from './hub-chain'
import { ServiceError } from './service-error'

const logger = createLogger('services.sealed-files')

type FileRow = typeof sealedFiles.$inferSelect
type GroupRef = Parameters<GroupKeysService['assertHeadersExactly']>[3][number]

export interface FileLimits {
  maxFileBytes: number
  hubQuotaBytes: number
}

/** The per-hub file policy (F5): `hub_settings.settings.files`, with the defaults. */
function limitsOf(settings: unknown): FileLimits {
  const files = (settings as { files?: { maxFileBytes?: unknown; hubQuotaBytes?: unknown } } | null)?.files
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d)
  return {
    maxFileBytes: num(files?.maxFileBytes, DEFAULT_MAX_FILE_BYTES),
    hubQuotaBytes: num(files?.hubQuotaBytes, DEFAULT_HUB_FILE_QUOTA_BYTES),
  }
}

function crate<T>(f: () => T): T {
  try {
    return f()
  } catch (e) {
    if (e instanceof CryptoError) throw new V2RejectedError(e.reason ?? 'invalid_input', e.message)
    throw e
  }
}

function hex(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return Array.from(u, b => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}

/** A file row as stored: every header of its tiers, and the segment indices held. Served only through {@link SealedFilesService.responseFor}, which narrows the headers to the caller's. */
export interface StoredFile {
  row: FileRow
  headers: SealedHeader[]
  received: number[]
}

export interface SealedFilesOpts {
  /**
   * Whether init accepts format-2 files. Off unless the server's own code turns
   * it on: no client opens format 2 yet, and a client must never list a file it
   * cannot open. It is not a deployment setting. The client stage of #3245 turns
   * it on in the change that ships the readers and deletes the format-1 writers.
   */
  format2Files?: boolean
  /**
   * The deadline a segment write gets, which the file's `writes_until` covers.
   * The store's own (lib/blob-storage.ts) when not given.
   */
  storeLimits?: BlobStoreLimits
}

/**
 * How long after its deadline a write that was aborted may still land: a store
 * that had the whole body when the request was cut off can finish it. The
 * collector waits this much longer before it confirms a file's prefix empty.
 */
const WRITE_LANDS_WITHIN_MS = 60_000

export class SealedFilesService {
  constructor(
    private readonly db: Database,
    private readonly keys: GroupKeysService,
    private readonly blobs?: BlobStorage,
    private readonly opts: SealedFilesOpts = {},
  ) {}

  private blobStore(): BlobStorage {
    if (!this.blobs) throw new ServiceError(500, 'Blob storage unavailable')
    return this.blobs
  }

  // --- Parents (F1) ---

  /**
   * The readers a parent declares: what a file attached to it is sealed to, and
   * who may read it. A thread's are its channel's rule; a case record's and an
   * entity field's are the hub's `admin` group until D-A's tier declarations
   * name them (#2947). Reports are format 1 until they are ported, so no file
   * is attached to one.
   */
  async parentReaders(hubId: string, parent: SealedFileParent, db: Pick<Database, 'select'> = this.db): Promise<{ readers: GroupRef[]; threadId?: string }> {
    if (parent.kind === 'conversation') {
      const [conv] = await db.select().from(conversations).where(and(eq(conversations.id, parent.conversationId), eq(conversations.hubId, hubId)))
      if (!conv) throw new ServiceError(404, 'Conversation not found')
      if (!isThread(conv)) throw new ServiceError(400, "A report's attachments are format 1 until reports are ported", 'format_mismatch')
      return { readers: threadReadersFor(conv.channelType, conv.assignedTo), threadId: conv.id }
    }
    if (parent.kind === 'case_record') {
      const [rec] = await db.select({ id: caseRecords.id }).from(caseRecords).where(and(eq(caseRecords.id, parent.caseRecordId), eq(caseRecords.hubId, hubId)))
      if (!rec) throw new ServiceError(404, 'Case record not found')
    }
    return { readers: [ADMINS_GROUP] }
  }

  private parentOf(row: FileRow): SealedFileParent {
    if (row.ownerKind === 'conversation' && row.conversationId) return { kind: 'conversation', conversationId: row.conversationId }
    if (row.ownerKind === 'case_record' && row.caseRecordId) return { kind: 'case_record', caseRecordId: row.caseRecordId }
    return { kind: 'entity_field' }
  }

  // --- Init ---

  async limits(hubId: string): Promise<FileLimits> {
    const [row] = await this.db.select({ settings: hubSettings.settings }).from(hubSettings).where(eq(hubSettings.hubId, hubId))
    return limitsOf(row?.settings)
  }

  async init(hubId: string, caller: string, body: InitSealedFileBody): Promise<StoredFile> {
    if (this.opts.format2Files !== true) {
      throw new ServiceError(400, 'This server does not accept format-2 files yet', FORMAT_NOT_ENABLED_CODE)
    }
    if (body.summary.tier !== SEALED_TIER_NUMBER.summary) throw new V2RejectedError('tier_mismatch', 'The summary is the summary tier')
    if (body.file.tier !== SEALED_TIER_NUMBER.file) throw new V2RejectedError('tier_mismatch', 'The content key is the file tier')
    // The layout is the crate's: a padded size that is not a Padmé length, or a
    // segment count that does not cover it, is refused before anything is stored.
    crate(() => fileServerCall('layout', { paddedSize: body.paddedSize, segments: body.segments }))
    const limits = await this.limits(hubId)
    if (body.paddedSize > limits.maxFileBytes) {
      throw new ServiceError(413, `A file is at most ${limits.maxFileBytes} bytes in this hub`, 'file_too_large')
    }
    crate(() => {
      const { summaryHash } = fileServerCall('summaryBlobHash', { summaryBlob: body.summary.blob })
      if (summaryHash !== body.summaryHash) throw new V2RejectedError('summary_hash_mismatch', 'summaryHash is not the SHA-256 of the summary blob')
    })

    const parent = body.parent
    return this.db.transaction(async (tx) => {
      // The key-write precondition first (chain shared, hub not shredded), then
      // the parent's readers and the epoch the headers are checked against, all
      // under it: a shred or a rotation racing this init either commits first
      // and is seen here, or waits for this commit and deletes what it wrote.
      await holdHubForKeyWrite(tx, hubId)
      const { readers, threadId } = await this.parentReaders(hubId, body.parent, tx)
      for (const tier of [body.summary, body.file] as SealedTier[]) await this.assertSealedToReaders(hubId, tier, readers, threadId, tx)
      // One quota decision at a time per hub: the sum is read under the same lock
      // every init takes, so two inits cannot each see room for both.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sealed-files-quota:${hubId}`}, 0))`)
      const [{ used }] = await tx
        .select({ used: sql<number>`COALESCE(SUM(${sealedFiles.paddedSize}), 0)::double precision` })
        .from(sealedFiles)
        .where(eq(sealedFiles.hubId, hubId))
      // A file id whose blobs are still being collected is not reusable: the
      // collector would delete the new file's prefix.
      const [tomb] = await tx.select({ id: sealedFileTombstones.fileId }).from(sealedFileTombstones).where(and(eq(sealedFileTombstones.hubId, hubId), eq(sealedFileTombstones.fileId, body.fileId)))
      if (tomb) throw new ServiceError(409, 'A file with this id exists', 'file_exists')
      if (Number(used) + body.paddedSize > limits.hubQuotaBytes) {
        throw new ServiceError(413, "This hub's file storage is full", 'quota_exceeded')
      }
      const [row] = await tx
        .insert(sealedFiles)
        .values({
          id: body.fileId,
          hubId,
          ownerKind: parent.kind,
          conversationId: parent.kind === 'conversation' ? parent.conversationId : null,
          caseRecordId: parent.kind === 'case_record' ? parent.caseRecordId : null,
          uploadedBy: caller,
          uploaderKind: 'device',
          cryptoFormat: CRYPTO_FORMAT_V2,
          segments: body.segments,
          paddedSize: body.paddedSize,
          prefix: body.prefix,
          summaryBlob: body.summary.blob,
          fileBlob: body.file.blob,
          summaryHash: body.summaryHash,
        })
        .onConflictDoNothing()
        .returning()
      if (!row) throw new ServiceError(409, 'A file with this id exists', 'file_exists')
      await this.keys.putHeaders(tx, { hub: hubId, typeRef: 'file', doc: body.fileId, schemaVersion: 1 }, [body.summary, body.file])
      return { row, headers: [...body.summary.headers, ...body.file.headers], received: [] }
    })
  }

  private async assertSealedToReaders(hubId: string, tier: SealedTier, readers: GroupRef[], threadId: string | undefined, db: Pick<Database, 'select' | 'execute'>): Promise<void> {
    const name = tier.tier === SEALED_TIER_NUMBER.summary ? 'summary' : 'file'
    if (tier.headers.every(h => h.hk === 1)) {
      await this.keys.assertHeadersExactly(hubId, name, tier.headers, readers, db)
      return
    }
    if (!threadId) throw new V2RejectedError('reader_not_declared', 'Only a thread has a key generation to seal a file to')
    await this.keys.assertSealedToFreshThread(hubId, threadId, tier, readers, db, { refusePending: false }, name)
  }

  // --- Reads ---

  async find(hubId: string, fileId: string): Promise<StoredFile> {
    const [row] = await this.db.select().from(sealedFiles).where(and(eq(sealedFiles.id, fileId), eq(sealedFiles.hubId, hubId)))
    if (!row || row.status === 'deleting') throw new ServiceError(404, 'File not found')
    const [headers, received] = await Promise.all([
      this.keys.headersOf({ hub: hubId, typeRef: 'file' }, [fileId]),
      this.db.select({ idx: sealedFileSegments.idx }).from(sealedFileSegments).where(and(eq(sealedFileSegments.fileId, fileId), isNotNull(sealedFileSegments.storedAt))).orderBy(sealedFileSegments.idx),
    ])
    return { row, headers: headers.get(fileId) ?? [], received: received.map(r => r.idx) }
  }

  /**
   * Whether `caller` reads this file: a member of a group the parent declares
   * (F1), or the uploader while the file is still pending. Never by membership
   * of an envelope list.
   */
  async callerReads(row: FileRow, caller: string): Promise<boolean> {
    if (row.uploadedBy === caller && row.status === 'pending') return true
    const { readers } = await this.parentReaders(row.hubId, this.parentOf(row))
    return this.keys.isReader(row.hubId, caller, readers)
  }

  /**
   * What `caller` reads of a file: the clear columns and the caller's own
   * headers only — a group header (`hk` 1) naming a group the caller is a
   * member of per the chain, and a thread header (`hk` 2), which names the
   * thread the caller reads as a reader of the parent. Another group's header is
   * never served: the crate opens a tier through any one header its device holds
   * a secret for, so the others are of no use to this caller. An uploader who is
   * not a reader has none, and gets tiers with no header at all.
   */
  async responseFor(stored: StoredFile, caller: string): Promise<SealedFileResponse> {
    const mine = await this.keys.memberGroupIds(stored.row.hubId, caller)
    return this.toResponse({ ...stored, headers: stored.headers.filter(h => h.hk !== 1 || mine.has(h.rid)) })
  }

  private toResponse(stored: StoredFile): SealedFileResponse {
    const { row, headers } = stored
    const tierOf = (tier: number, blob: string): SealedTier => ({ tier, blob, headers: headers.filter(h => h.tier === tier) })
    return {
      id: row.id,
      hubId: row.hubId,
      parent: this.parentOf(row),
      messageId: row.messageId,
      status: row.status,
      cryptoFormat: 2,
      segments: row.segments,
      paddedSize: row.paddedSize,
      prefix: row.prefix,
      uploadedBy: row.uploadedBy,
      uploaderKind: row.uploaderKind,
      uploaderDevice: row.uploaderDevice,
      summary: tierOf(SEALED_TIER_NUMBER.summary, row.summaryBlob),
      file: tierOf(SEALED_TIER_NUMBER.file, row.fileBlob),
      summaryHash: row.summaryHash,
      merkleRoot: row.merkleRoot,
      signature: row.signature,
      received: stored.received,
      createdAt: row.createdAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null,
    }
  }

  async readSegment(hubId: string, fileId: string, index: number): Promise<{ body: ReadableStream; size: number }> {
    const { row } = await this.find(hubId, fileId)
    if (row.status !== 'complete') throw new ServiceError(409, 'The upload is not complete', 'upload_incomplete')
    if (index >= row.segments) throw new ServiceError(404, 'No such segment')
    const obj = await this.blobStore().get(segmentKey(hubId, fileId, index))
    if (!obj) throw new ServiceError(404, 'Segment not found')
    return obj
  }

  // --- Segments ---

  /**
   * Store segment `index`. Idempotent for the same bytes; a 409 for different
   * bytes at an index already claimed.
   *
   * No database connection is held while the store is written to, so uploads
   * waiting on a slow store can never take the connections a hub shred or any
   * other request needs. Three steps:
   *
   * 1. **Claim**, one short transaction: past the chain gate (a PUT that starts
   *    after a shred waits for it, then finds the row gone), the file row locked
   *    and still `pending`, then the index claimed with this segment's hash. The
   *    first claim of an index wins and is never released while the file exists,
   *    so every write to the index carries the same bytes, including one that
   *    timed out and lands later. Different bytes are `segment_conflict`. The
   *    claim also moves the file's `writes_until` past this write's deadline.
   * 2. **Write**, no connection held, under that deadline; the request is
   *    aborted when it passes. An index already stored is not written again.
   * 3. **Mark stored**, one statement: only now is the index received, and
   *    `complete` needs every index stored. A file that stopped being `pending`
   *    meanwhile is not marked.
   *
   * A delete does not wait for writes in flight. The tombstone it leaves carries
   * the file's `writes_until`, and the collector only deletes the prefix and
   * then the tombstone after that time, so no segment is left that nothing
   * names or collects.
   */
  async putSegment(hubId: string, fileId: string, caller: string, index: number, bytes: Uint8Array): Promise<{ sha256: string; duplicate: boolean; received: number; segments: number }> {
    const { row } = await this.find(hubId, fileId)
    if (row.uploadedBy !== caller) throw new ServiceError(403, 'Only the uploader adds segments')
    if (row.status !== 'pending') throw new ServiceError(409, 'The upload is not pending', 'upload_not_pending')
    if (!Number.isInteger(index) || index < 0 || index >= row.segments) throw new ServiceError(400, 'Segment index out of range', 'segment_out_of_range')
    // The segment's length is a function of the layout alone: a wrong length is
    // refused without a key (the last segment is the remainder, the rest 1 MiB).
    const { ciphertextLens } = crate(() => fileServerCall('layout', { paddedSize: row.paddedSize, segments: row.segments }))
    const want = index === row.segments - 1 ? ciphertextLens[1] : ciphertextLens[0]
    if (bytes.length !== want || bytes.length > MAX_SEGMENT_CIPHERTEXT_BYTES) {
      throw new ServiceError(400, `Segment ${index} is ${want} bytes`, 'segment_length')
    }
    const sha256 = await sha256Hex(bytes)
    const writeMs = transferMs(this.opts.storeLimits ?? DEFAULT_BLOB_STORE_LIMITS, bytes.length)
    const segment = and(eq(sealedFileSegments.fileId, fileId), eq(sealedFileSegments.idx, index))

    const alreadyStored = await this.db.transaction(async (tx) => {
      await passHubChainGate(tx, hubId)
      const [fresh] = await tx.select({ status: sealedFiles.status }).from(sealedFiles)
        .where(and(eq(sealedFiles.id, fileId), eq(sealedFiles.hubId, hubId)))
        .for('no key update')
      if (!fresh) throw new ServiceError(404, 'File not found')
      if (fresh.status !== 'pending') throw new ServiceError(409, 'The upload is not pending', 'upload_not_pending')
      // The claim, or the index's existing claim unchanged: either way the row held.
      const [held] = await tx.insert(sealedFileSegments)
        .values({ fileId, idx: index, sha256, size: bytes.length })
        .onConflictDoUpdate({ target: [sealedFileSegments.fileId, sealedFileSegments.idx], set: { sha256: sql`${sealedFileSegments.sha256}` } })
        .returning({ sha256: sealedFileSegments.sha256, storedAt: sealedFileSegments.storedAt })
      if (held?.sha256 !== sha256) throw new ServiceError(409, 'A different segment is already stored at this index', 'segment_conflict')
      if (held.storedAt) return true
      await tx.update(sealedFiles)
        .set({ writesUntil: sql`GREATEST(${sealedFiles.writesUntil}, now() + make_interval(secs => ${(writeMs + WRITE_LANDS_WITHIN_MS) / 1000}))` })
        .where(eq(sealedFiles.id, fileId))
      return false
    })
    if (alreadyStored) return { sha256, duplicate: true, ...(await this.progress(row)) }

    const key = segmentKey(hubId, fileId, index)
    await withinDeadline('put', writeMs, signal => this.blobStore().put(key, bytes, { signal }))

    const marked = await this.db.update(sealedFileSegments)
      .set({ storedAt: sql`now()` })
      .where(and(
        segment,
        eq(sealedFileSegments.sha256, sha256),
        isNull(sealedFileSegments.storedAt),
        sql`EXISTS (SELECT 1 FROM ${sealedFiles} WHERE ${sealedFiles.id} = ${fileId} AND ${sealedFiles.hubId} = ${hubId} AND ${sealedFiles.status} = 'pending')`,
      ))
      .returning({ idx: sealedFileSegments.idx })
    if (marked.length === 0) {
      // A concurrent PUT of the same bytes marked it first, or the file is no
      // longer pending (completed by that PUT's client, deleted, or shredded).
      const [held] = await this.db.select({ storedAt: sealedFileSegments.storedAt }).from(sealedFileSegments).where(segment)
      if (!held) throw new ServiceError(404, 'File not found')
      if (!held.storedAt) throw new ServiceError(409, 'The upload is not pending', 'upload_not_pending')
    }
    return { sha256, duplicate: false, ...(await this.progress(row)) }
  }

  private async progress(row: FileRow): Promise<{ received: number; segments: number }> {
    const [{ n }] = await this.db.select({ n: count() }).from(sealedFileSegments).where(and(eq(sealedFileSegments.fileId, row.id), isNotNull(sealedFileSegments.storedAt)))
    return { received: n, segments: row.segments }
  }

  // --- Complete ---

  async complete(hubId: string, fileId: string, caller: string, callerDevice: string, signature: string): Promise<StoredFile> {
    const { row } = await this.find(hubId, fileId)
    if (row.uploadedBy !== caller) throw new ServiceError(403, 'Only the uploader completes an upload')
    if (row.status === 'complete') return this.find(hubId, fileId)
    if (row.status !== 'pending') throw new ServiceError(409, 'The upload is not pending', 'upload_not_pending')
    // Only stored segments count: a claimed index whose write was never confirmed
    // may not be in the store, and its hash is what the root is computed from.
    const segs = await this.db.select().from(sealedFileSegments).where(and(eq(sealedFileSegments.fileId, fileId), isNotNull(sealedFileSegments.storedAt))).orderBy(sealedFileSegments.idx)
    if (segs.length !== row.segments || segs.some((s, i) => s.idx !== i)) {
      throw new ServiceError(409, 'Every segment must be uploaded before the file completes', 'upload_incomplete')
    }
    const { root } = crate(() => fileServerCall('merkleRoot', { segmentHashes: segs.map(s => s.sha256) }))
    // The request's own device key (the session's) signs; a revoked device has no session.
    crate(() => fileServerCall('verifySignature', {
      pubkey: callerDevice,
      hub: hubId,
      file: fileId,
      root,
      summaryHash: row.summaryHash,
      signature,
    }))
    // Compare-and-set: of two racing completes exactly one transitions the row.
    const updated = await this.db
      .update(sealedFiles)
      .set({ status: 'complete', merkleRoot: root, signature, uploaderDevice: callerDevice, completedAt: new Date() })
      .where(and(eq(sealedFiles.id, fileId), eq(sealedFiles.hubId, hubId), eq(sealedFiles.status, 'pending')))
      .returning({ id: sealedFiles.id })
    if (updated.length === 0) {
      const now = await this.find(hubId, fileId)
      if (now.row.status === 'complete') return now
      throw new ServiceError(409, 'The upload is not pending', 'upload_not_pending')
    }
    return this.find(hubId, fileId)
  }

  // --- Deletion and collection (F7) ---

  /** Delete every object under `prefix`, verified by listing it empty. */
  deletePrefix(prefix: string): Promise<number> {
    return deleteBlobPrefix(this.blobStore(), prefix)
  }

  /**
   * Delete one file: mark it `deleting` (it stops being served at once), delete
   * its blobs, confirm by listing that none remain, then its headers and row.
   * A failure leaves the row `deleting`, which {@link collect} retries.
   *
   * `from` is the status the caller decided on, and the move to `deleting` is a
   * compare-and-set on it, as `complete` is on `pending`: an uploader's DELETE or
   * the stale-upload collector judged a `pending` row, and a `complete` that
   * lands in between must win, never lose the finished file. Returns `false`,
   * deleting nothing, when the row no longer has that status or is gone. Without
   * `from` (a files manager, a parent's deletion) the row goes whatever its status.
   */
  async deleteFile(hubId: string, fileId: string, from?: SealedFileStatus): Promise<boolean> {
    const marked = await this.db
      .update(sealedFiles)
      .set({ status: 'deleting' })
      .where(and(eq(sealedFiles.id, fileId), eq(sealedFiles.hubId, hubId), from ? eq(sealedFiles.status, from) : undefined))
      .returning({ id: sealedFiles.id })
    if (marked.length === 0) return false
    await this.deletePrefix(filePrefix(hubId, fileId))
    await this.db.transaction(async (tx) => {
      await this.keys.deleteHeaders(tx, { hub: hubId, typeRef: 'file' }, [fileId])
      await tx.delete(sealedFiles).where(and(eq(sealedFiles.id, fileId), eq(sealedFiles.hubId, hubId)))
    })
    return true
  }

  /** Delete the files attached to `parent`. A parent's deletion calls this BEFORE its own row goes, because the row's cascade removes file rows but not blobs. */
  async deleteParentFiles(hubId: string, parent: { conversationId: string } | { caseRecordId: string }): Promise<number> {
    const where = 'conversationId' in parent
      ? and(eq(sealedFiles.hubId, hubId), eq(sealedFiles.conversationId, parent.conversationId))
      : and(eq(sealedFiles.hubId, hubId), eq(sealedFiles.caseRecordId, parent.caseRecordId))
    const rows = await this.db.select({ id: sealedFiles.id }).from(sealedFiles).where(where)
    for (const r of rows) await this.deleteFile(hubId, r.id)
    return rows.length
  }

  /** Hub erasure: every file's blobs by the hub's prefix, then headers and rows. */
  async deleteHubFiles(hubId: string): Promise<void> {
    await this.db.update(sealedFiles).set({ status: 'deleting' }).where(eq(sealedFiles.hubId, hubId))
    await this.deletePrefix(hubPrefix(hubId))
    const rows = await this.db.select({ id: sealedFiles.id }).from(sealedFiles).where(eq(sealedFiles.hubId, hubId))
    await this.db.transaction(async (tx) => {
      if (rows.length > 0) await this.keys.deleteHeaders(tx, { hub: hubId, typeRef: 'file' }, rows.map(r => r.id))
      await tx.delete(sealedFiles).where(eq(sealedFiles.hubId, hubId))
    })
  }

  /**
   * The scheduled job: finish deletions that stopped half way, and delete
   * `pending` files older than 24 hours, blobs included (F7). Returns what it did.
   * One file's failure does not stop the rest, except a store that stopped
   * answering: that ends the run, or the cleanup would wait once per file.
   */
  async collect(now: Date = new Date()): Promise<{ stale: number; resumed: number; orphaned: number }> {
    const cutoff = new Date(now.getTime() - PENDING_UPLOAD_TTL_MS)
    const resumed = await this.db.select({ id: sealedFiles.id, hubId: sealedFiles.hubId }).from(sealedFiles).where(eq(sealedFiles.status, 'deleting'))
    const stale = await this.db
      .select({ id: sealedFiles.id, hubId: sealedFiles.hubId })
      .from(sealedFiles)
      .where(and(eq(sealedFiles.status, 'pending'), lt(sealedFiles.createdAt, cutoff)))
    // Each row is deleted only if it still has the status it was selected by: a
    // stale upload that completed after the select is kept.
    let staleDeleted = 0
    for (const [rows, from] of [[resumed, 'deleting'], [stale, 'pending']] as const) {
      for (const r of rows) {
        try {
          if ((await this.deleteFile(r.hubId, r.id, from)) && from === 'pending') staleDeleted++
        } catch (e) {
          logger.error('file deletion failed; it stays deleting and is retried', { fileId: r.id, error: e instanceof Error ? e.message : String(e) })
          if (e instanceof BlobStoreTimeoutError) throw e
        }
      }
    }
    // Files whose rows went with a parent, a hub or a shred: the trigger left a
    // tombstone, and the blobs are deleted and the prefix listed empty before it goes.
    // Not before its `collect_after`: a segment write in flight could still land.
    const tombstones = await this.db.select().from(sealedFileTombstones)
      .where(or(isNull(sealedFileTombstones.collectAfter), lte(sealedFileTombstones.collectAfter, sql`now()`)))
      .limit(500)
    for (const t of tombstones) {
      try {
        await this.deletePrefix(filePrefix(t.hubId, t.fileId))
        await this.db.delete(sealedFileTombstones).where(and(eq(sealedFileTombstones.hubId, t.hubId), eq(sealedFileTombstones.fileId, t.fileId)))
      } catch (e) {
        logger.error('tombstone collection failed; it is retried', { fileId: t.fileId, error: e instanceof Error ? e.message : String(e) })
        if (e instanceof BlobStoreTimeoutError) throw e
      }
    }
    return { stale: staleDeleted, resumed: resumed.length, orphaned: tombstones.length }
  }

  /** Mark attachments taken by a message (the parent claims them). */
  async attachToMessage(hubId: string, conversationId: string, messageId: string, fileIds: string[]): Promise<number> {
    if (fileIds.length === 0) return 0
    const attached = await this.db
      .update(sealedFiles)
      .set({ messageId })
      .where(and(
        inArray(sealedFiles.id, fileIds),
        eq(sealedFiles.hubId, hubId),
        eq(sealedFiles.ownerKind, 'conversation'),
        eq(sealedFiles.conversationId, conversationId),
        eq(sealedFiles.status, 'complete'),
        sql`${sealedFiles.messageId} IS NULL`,
      ))
      .returning({ id: sealedFiles.id })
    return attached.length
  }
}
