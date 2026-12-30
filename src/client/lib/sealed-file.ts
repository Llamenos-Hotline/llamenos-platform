/**
 * v2 files on the desktop (#3245, files spec #3007): stream a file to and from
 * the server one segment at a time through a Rust-side session.
 *
 * This module moves bytes and speaks the REST protocol. It composes no key,
 * nonce, AAD, summary or signature message (the crate does, through the
 * `file_*` commands in `platform.ts`) and never holds a file whole: an upload
 * reads one segment (at most 1 MiB) from the `File`, a download hands one
 * segment at a time to its consumer.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import {
  ADMINS_GROUP,
  threadReadersFor,
  type GroupRef,
} from '@protocol/schemas/sealed'
import type { SealedFileParent, SealedFileResponse } from '@protocol/schemas/sealed-files'
import {
  completeSealedFile,
  deleteSealedFile,
  getSealedFile,
  getSealedSegment,
  initSealedFile,
  putSealedSegment,
} from './api/sealed-files'
import {
  fileDownloadBegin,
  fileDownloadFinish,
  fileSessionClose,
  fileUploadBegin,
  fileUploadFinish,
  fileUploadNext,
  fileUploadSealNext,
  fileVerifyBegin,
  fileVerifyFeed,
  fileVerifyFinish,
  fileDownloadOpenNext,
  type FileSummary,
  type FileVerifyReport,
} from './platform'

/** What a file's parent says about who reads it (F1): the groups its tiers are sealed to. */
export type FileParentFacts =
  | { kind: 'conversation'; conversationId: string; channelType: string; assignedTo: string | null | undefined }
  | { kind: 'case_record'; caseRecordId: string }
  | { kind: 'entity_field' }

/** The parent a file names on the wire. */
export function parentOf(facts: FileParentFacts): SealedFileParent {
  if (facts.kind === 'conversation') return { kind: 'conversation', conversationId: facts.conversationId }
  if (facts.kind === 'case_record') return { kind: 'case_record', caseRecordId: facts.caseRecordId }
  return { kind: 'entity_field' }
}

/**
 * The groups a file's tiers are sealed to: its parent's declared readers. A
 * thread's are its channel's rule (the rule every client and the server share);
 * a case record's and an entity field's are the hub's admins until tier
 * declarations land.
 */
export function readersOf(facts: FileParentFacts): GroupRef[] {
  if (facts.kind === 'conversation') return threadReadersFor(facts.channelType, facts.assignedTo)
  return [ADMINS_GROUP]
}

/** A client-chosen file id: 16 random bytes, lowercase hex. */
export function newFileId(): string {
  return bytesToHex(randomBytes(16))
}

/** The plaintext length of a segment's `slice`, as the crate asks for it. */
const SEGMENT_READ_CHUNK = 1 << 20

/** SHA-256 of a blob, read a segment at a time (WebCrypto has no incremental digest). */
export async function sha256OfBlob(blob: Blob, onChunk?: () => void): Promise<string> {
  const h = sha256.create()
  for (let off = 0; off < blob.size; off += SEGMENT_READ_CHUNK) {
    h.update(new Uint8Array(await blob.slice(off, Math.min(off + SEGMENT_READ_CHUNK, blob.size)).arrayBuffer()))
    onChunk?.()
  }
  return bytesToHex(h.digest())
}

export interface UploadSealedFileOptions {
  /** The hub of the parent record: every request of the upload uses it (#3008). */
  hubId: string
  parent: FileParentFacts
  file: Blob
  name: string
  mime: string
  caption?: string
  signal?: AbortSignal
  /** Called after each segment is stored. */
  onProgress?: (completed: number, total: number) => void
}

/**
 * Upload a file: hash it (pass one), mint it in Rust, then seal and `PUT` one
 * segment at a time, and complete it with the uploader's signature. A failure
 * or cancel ends the Rust session and deletes the pending upload on the server
 * (the collector would, after a day).
 */
export async function uploadSealedFile(opts: UploadSealedFileOptions): Promise<SealedFileResponse> {
  const { hubId, file } = opts
  const fileId = newFileId()
  const plaintextSha256 = await sha256OfBlob(file)
  const { handle, init } = await fileUploadBegin({
    hub: hubId,
    fileId,
    name: opts.name,
    mime: opts.mime,
    caption: opts.caption,
    plaintextSize: file.size,
    plaintextSha256,
    groups: readersOf(opts.parent),
  })
  let created = false
  try {
    await initSealedFile(hubId, { ...init, parent: parentOf(opts.parent) })
    created = true
    let offset = 0
    for (;;) {
      opts.signal?.throwIfAborted()
      const { index, dataLen } = await fileUploadNext(handle)
      if (index >= init.segments) break
      const plain = new Uint8Array(await file.slice(offset, offset + dataLen).arrayBuffer())
      offset += dataLen
      const ciphertext = await fileUploadSealNext(handle, plain)
      plain.fill(0)
      // A retried request re-sends this same ciphertext; the server accepts it idempotently.
      await putSealedSegment(hubId, fileId, index, ciphertext)
      opts.onProgress?.(index + 1, init.segments)
    }
    const { signature } = await fileUploadFinish(handle)
    return await completeSealedFile(hubId, fileId, { signature })
  } catch (err) {
    await fileSessionClose(handle).catch(() => {})
    if (created) await deleteSealedFile(hubId, fileId).catch(() => {})
    throw err
  }
}

export interface OpenedSealedFile {
  summary: FileSummary
  /** The plaintext, one segment at a time, in order; ends the read when exhausted. */
  segments(signal?: AbortSignal): AsyncGenerator<Uint8Array, void, undefined>
}

/**
 * Open a stored file for reading. The consumer pulls segments; none is kept.
 * The generator's end checks that the stream was complete and that its
 * plaintext is the one the summary's hash commits to, so a consumer that
 * reads to the end has read exactly what was uploaded.
 */
export async function openSealedFile(hubId: string, fileId: string): Promise<OpenedSealedFile> {
  return openServedFile(hubId, await getSealedFile(hubId, fileId), fileId)
}

/**
 * A row the server answers with must be the one asked for. The sealed tiers bind
 * the hub and file id they carry, so a genuine row of ANOTHER file the reader
 * can open would otherwise open cleanly and be shown as this one.
 */
function requireRowFor(hubId: string, fileId: string | undefined, row: SealedFileResponse): void {
  if (row.hubId !== hubId || (fileId !== undefined && row.id !== fileId)) {
    throw new Error('The server answered with a different file than the one requested')
  }
}

export async function openServedFile(hubId: string, row: SealedFileResponse, fileId?: string): Promise<OpenedSealedFile> {
  requireRowFor(hubId, fileId, row)
  const { handle, summary, layout } = await fileDownloadBegin(row)
  return {
    summary,
    async *segments(signal) {
      try {
        for (let i = 0; i < layout.segments; i++) {
          signal?.throwIfAborted()
          const ciphertext = await getSealedSegment(hubId, row.id, i)
          yield await fileDownloadOpenNext(handle, ciphertext)
        }
        await fileDownloadFinish(handle)
      } catch (err) {
        await fileSessionClose(handle).catch(() => {})
        throw err
      }
    },
  }
}

/** The default largest file read into memory for a preview. */
export const PREVIEW_MAX_BYTES = 25 * 1024 * 1024

/**
 * Read a stored file into a `Blob` for a preview or a save. The size is the
 * sealed true size, checked before any segment is fetched: a file over `maxBytes`
 * is refused rather than held.
 */
export async function readSealedFileAsBlob(hubId: string, fileId: string, maxBytes = PREVIEW_MAX_BYTES, signal?: AbortSignal): Promise<{ blob: Blob; summary: FileSummary }> {
  const opened = await openSealedFile(hubId, fileId)
  if (opened.summary.plaintext_size > maxBytes) {
    throw new RangeError(`This file is ${opened.summary.plaintext_size} bytes; a preview holds at most ${maxBytes}`)
  }
  const parts: Uint8Array<ArrayBuffer>[] = []
  for await (const part of opened.segments(signal)) parts.push(part as Uint8Array<ArrayBuffer>)
  return { blob: new Blob(parts, { type: opened.summary.mime }), summary: opened.summary }
}

/**
 * Verify a stored file as evidence (§5): download every segment, recompute the
 * Merkle root, check the uploader's signature, open every segment, and compare
 * the plaintext hash. The report names the first step that failed.
 */
export async function verifySealedFile(hubId: string, fileId: string, signal?: AbortSignal): Promise<FileVerifyReport> {
  const row = await getSealedFile(hubId, fileId)
  requireRowFor(hubId, fileId, row)
  const { handle, layout } = await fileVerifyBegin(row)
  try {
    for (let i = 0; i < layout.segments; i++) {
      signal?.throwIfAborted()
      // A segment the server will not serve is a download failure the report names.
      let ciphertext: Uint8Array
      try {
        ciphertext = await getSealedSegment(hubId, fileId, i)
      } catch {
        break
      }
      await fileVerifyFeed(handle, ciphertext)
    }
    return await fileVerifyFinish(handle)
  } catch (err) {
    await fileSessionClose(handle).catch(() => {})
    throw err
  }
}
