/**
 * S3-compatible blob storage adapter for RustFS.
 * Implements the BlobStorage interface using @aws-sdk/client-s3.
 */
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CreateBucketCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3'
import type { BlobListPage, BlobStorage } from '../types'
import { DEFAULT_BLOB_STORE_LIMITS, transferMs, withinDeadline, type BlobStoreLimits } from './blob-deadline'

/** The time a body gets when the store states no length: that of the largest object the server writes (a 100 MiB upload). */
const UNSTATED_LENGTH_BYTES = 100 * 1024 * 1024

export function createBlobStorage(opts?: {
  endpoint?: string
  accessKeyId?: string
  secretAccessKey?: string
  bucket?: string
  region?: string
  /** How long an operation may take before it fails with `BlobStoreTimeoutError`. */
  limits?: BlobStoreLimits
}): BlobStorage {
  const limits = opts?.limits ?? DEFAULT_BLOB_STORE_LIMITS
  const endpoint = opts?.endpoint || process.env.STORAGE_ENDPOINT || 'http://localhost:9000'
  const accessKeyId = opts?.accessKeyId || process.env.STORAGE_ACCESS_KEY
  const secretAccessKey = opts?.secretAccessKey || process.env.STORAGE_SECRET_KEY
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Storage credentials required: set STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY environment variables')
  }
  const bucket = opts?.bucket || process.env.STORAGE_BUCKET || 'llamenos-files'
  const region = opts?.region || 'us-east-1'

  // The SDK sets no timeout of its own: `requestTimeout`, `connectionTimeout` and
  // `socketTimeout` all default to 0, and `requestTimeout` only logs a warning
  // unless `throwOnRequestTimeout` is set. Every operation below therefore runs
  // under one deadline that covers all of its requests and the SDK's retries.
  const client = new S3Client({
    endpoint,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, // Required for S3-compatible storage (RustFS)
  })

  // Ensure bucket exists (runs once, idempotent)
  let bucketChecked = false
  async function ensureBucket(abortSignal: AbortSignal): Promise<void> {
    if (bucketChecked) return
    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal })
    } catch {
      try {
        await client.send(new CreateBucketCommand({ Bucket: bucket }), { abortSignal })
      } catch {
        // Bucket may have been created concurrently
      }
    }
    // A store that never answered has not been checked.
    abortSignal.throwIfAborted()
    bucketChecked = true
  }

  return {
    async put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array | string, putOpts?: { signal?: AbortSignal }): Promise<void> {
      let bodyBytes: Uint8Array | string
      if (body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(body)
      } else if (body instanceof Uint8Array) {
        bodyBytes = body
      } else if (typeof body === 'string') {
        bodyBytes = body
      } else {
        // ReadableStream — collect into buffer
        const reader = body.getReader()
        const chunks: Uint8Array[] = []
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
        }
        const total = chunks.reduce((s, c) => s + c.length, 0)
        bodyBytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bodyBytes.set(chunk, offset)
          offset += chunk.length
        }
      }

      const size = typeof bodyBytes === 'string' ? Buffer.byteLength(bodyBytes) : bodyBytes.byteLength
      await withinDeadline('put', transferMs(limits, size), async (deadline) => {
        // The caller's deadline, when it has one, ends the request as this one does.
        const abortSignal = putOpts?.signal ? AbortSignal.any([deadline, putOpts.signal]) : deadline
        await ensureBucket(abortSignal)
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: bodyBytes,
        }), { abortSignal })
      })
    },

    async get(key: string): Promise<{ body: ReadableStream; size: number; arrayBuffer(): Promise<ArrayBuffer> } | null> {
      try {
        const object = await withinDeadline('get', limits.respondMs, async (abortSignal, restart) => {
          const result = await client.send(new GetObjectCommand({
            Bucket: bucket,
            Key: key,
          }), { abortSignal })
          if (!result.Body) return null
          // The store has answered: the body gets the time its size needs.
          restart(transferMs(limits, result.ContentLength ?? UNSTATED_LENGTH_BYTES))
          return { size: result.ContentLength ?? 0, bodyBytes: await result.Body.transformToByteArray() }
        })
        if (!object) return null

        // Convert the SDK stream to a web ReadableStream
        const { size, bodyBytes } = object

        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(bodyBytes)
              controller.close()
            },
          }),
          size,
          async arrayBuffer() {
            return bodyBytes.buffer.slice(
              bodyBytes.byteOffset,
              bodyBytes.byteOffset + bodyBytes.byteLength,
            ) as ArrayBuffer
          },
        }
      } catch (err: unknown) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null
        throw err
      }
    },

    async delete(key: string): Promise<void> {
      await withinDeadline('delete', limits.respondMs, abortSignal => client.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }), { abortSignal }))
    },

    async list(prefix: string, listOpts?: { cursor?: string; limit?: number }): Promise<BlobListPage> {
      const result = await withinDeadline('list', limits.respondMs, async (abortSignal) => {
        await ensureBucket(abortSignal)
        return client.send(new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: listOpts?.cursor,
          MaxKeys: Math.min(listOpts?.limit ?? 1000, 1000),
        }), { abortSignal })
      })
      return {
        objects: (result.Contents ?? []).flatMap((o) =>
          o.Key ? [{ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? new Date(0) }] : [],
        ),
        nextCursor: result.IsTruncated ? result.NextContinuationToken : undefined,
      }
    },
  }
}
