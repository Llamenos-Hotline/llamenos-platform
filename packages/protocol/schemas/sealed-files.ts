/**
 * v2 files (#3245, files spec #3007 §4): the upload protocol's wire shapes.
 *
 * `POST /hubs/:hubId/files` (init), `PUT …/:fileId/segments/:i` (the raw
 * ciphertext, no JSON), `POST …/:fileId/complete`, `GET …/:fileId` and
 * `GET …/:fileId/segments/:i`. The layout, nonce prefix, Merkle root and
 * signature are the crate's (`packages/crypto/src/file.rs`); the server sees
 * only what spec §4.2 lists, never a name, a type or the true size.
 */
import { z } from 'zod'
import { CRYPTO_FORMAT_V2 } from '../crypto-format'
import { MAX_SEALED_HEADERS, sealedHeaderSchema, sealedTierSchema } from './sealed'

/** A client-chosen file id: 16 random bytes, lowercase hex. */
export const fileIdSchema = z.string().regex(/^[0-9a-f]{32}$/, 'A file id is 16 random bytes as lowercase hex')

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** The thing a file is attached to; its declared readers are the file's readers (F1). */
export const sealedFileParentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('conversation'), conversationId: z.string().min(1).max(128) }),
  z.object({ kind: z.literal('case_record'), caseRecordId: z.string().min(1).max(128) }),
  /** An entity `file` field: its parent is the hub; readers are the hub's admin group until tier declarations land (D-A). */
  z.object({ kind: z.literal('entity_field') }),
])
export type SealedFileParent = z.infer<typeof sealedFileParentSchema>

/**
 * The `code` of the init refusal (HTTP 400) by a server whose format-2 switch is
 * off, which is the default: files are format 1 (`/uploads`) until every client
 * can open format 2, so that no client lists a file it cannot open. Nothing is
 * stored when an init is refused, and a retry of it is refused the same way.
 */
export const FORMAT_NOT_ENABLED_CODE = 'format_not_enabled' as const

export const initSealedFileBodySchema = z.object({
  fileId: fileIdSchema,
  parent: sealedFileParentSchema,
  cryptoFormat: z.number().int().min(CRYPTO_FORMAT_V2).max(CRYPTO_FORMAT_V2),
  segments: z.number().int().min(1).max(2 ** 20),
  /** The Padmé length of the plaintext, including padding (the true size is sealed). */
  paddedSize: z.number().int().min(0),
  /** The 7-byte nonce prefix, hex. */
  prefix: z.string().regex(/^[0-9a-f]{14}$/),
  /** The sealed metadata: `{name, mime, plaintext_size, plaintext_sha256, …}` (the `summary` tier). */
  summary: sealedTierSchema,
  /** The content DEK, sealed to the parent's readers (the `file` tier). */
  file: sealedTierSchema,
  /** SHA-256 of the summary blob's bytes, which the uploader's signature commits to. */
  summaryHash: sha256HexSchema,
})
export type InitSealedFileBody = z.infer<typeof initSealedFileBodySchema>

export const completeSealedFileBodySchema = z.object({
  /** Ed25519 over `file_sig_message` (crate), by the request's own device key. */
  signature: z.string().regex(/^[0-9a-f]{128}$/),
})
export type CompleteSealedFileBody = z.infer<typeof completeSealedFileBodySchema>

/**
 * A file's tier as a response carries it: `headers` holds only the caller's own,
 * so it is empty for a caller who is in none of the groups the tier is sealed to
 * — an uploader who may attach the file but not read it. Only a response is
 * narrowed: a submitted or stored tier ({@link sealedTierSchema}) always names a reader.
 */
const servedFileTierSchema = sealedTierSchema.extend({ headers: z.array(sealedHeaderSchema).max(MAX_SEALED_HEADERS) })

/**
 * What a caller reads of a file row: the clear columns and the caller's own
 * headers — a group header for each group the caller is a member of, and any
 * thread header — never another group's.
 */
export const sealedFileResponseSchema = z.object({
  id: fileIdSchema,
  hubId: z.string(),
  parent: sealedFileParentSchema,
  messageId: z.string().nullable(),
  status: z.enum(['pending', 'complete', 'deleting']),
  cryptoFormat: z.number().int().min(CRYPTO_FORMAT_V2).max(CRYPTO_FORMAT_V2),
  segments: z.number().int(),
  paddedSize: z.number().int(),
  prefix: z.string(),
  uploadedBy: z.string(),
  uploaderKind: z.enum(['device', 'server']),
  uploaderDevice: z.string().nullable(),
  summary: servedFileTierSchema,
  file: servedFileTierSchema,
  summaryHash: sha256HexSchema,
  merkleRoot: sha256HexSchema.nullable(),
  signature: z.string().nullable(),
  /** The segment indices the server holds (a pending upload's progress). */
  received: z.array(z.number().int()),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
})
export type SealedFileResponse = z.infer<typeof sealedFileResponseSchema>

export const putSegmentResponseSchema = z.object({
  index: z.number().int(),
  sha256: sha256HexSchema,
  /** `true` when the same bytes were already stored (an idempotent re-send). */
  duplicate: z.boolean(),
  received: z.number().int(),
  segments: z.number().int(),
})
export type PutSegmentResponse = z.infer<typeof putSegmentResponseSchema>

/** The ciphertext of one segment is at most 1 MiB + 16 bytes (`file::SEGMENT_SIZE` + the GCM tag). */
export const MAX_SEGMENT_CIPHERTEXT_BYTES = (1 << 20) + 16

/** Per-file maximum (hub policy `files.maxFileBytes`) when a hub sets none: 100 MB (F5). */
export const DEFAULT_MAX_FILE_BYTES = 100 * 1000 * 1000
/** Per-hub byte quota (hub policy `files.hubQuotaBytes`) when a hub sets none: 10 GiB (F5). */
export const DEFAULT_HUB_FILE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024
/** A pending upload older than this is collected, blobs included (F7). */
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000

/** The blob key of one segment: `hubs/<hub>/files/<file>/seg-<i:06>`. One prefix per file and one per hub, so deleting by prefix is complete (F7). */
export function segmentKey(hubId: string, fileId: string, index: number): string {
  return `${filePrefix(hubId, fileId)}seg-${String(index).padStart(6, '0')}`
}
export function filePrefix(hubId: string, fileId: string): string {
  return `${hubPrefix(hubId)}${fileId}/`
}
export function hubPrefix(hubId: string): string {
  return `hubs/${hubId}/files/`
}
