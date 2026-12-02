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

export function createBlobStorage(opts?: {
  endpoint?: string
  accessKeyId?: string
  secretAccessKey?: string
  bucket?: string
  region?: string
}): BlobStorage {
  const endpoint = opts?.endpoint || process.env.STORAGE_ENDPOINT || 'http://localhost:9000'
  const accessKeyId = opts?.accessKeyId || process.env.STORAGE_ACCESS_KEY
  const secretAccessKey = opts?.secretAccessKey || process.env.STORAGE_SECRET_KEY
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Storage credentials required: set STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY environment variables')
  }
  const bucket = opts?.bucket || process.env.STORAGE_BUCKET || 'llamenos-files'
  const region = opts?.region || 'us-east-1'

  const client = new S3Client({
    endpoint,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, // Required for S3-compatible storage (RustFS)
  })

  // Ensure bucket exists (runs once, idempotent)
  let bucketChecked = false
  async function ensureBucket(): Promise<void> {
    if (bucketChecked) return
    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }))
    } catch {
      try {
        await client.send(new CreateBucketCommand({ Bucket: bucket }))
      } catch {
        // Bucket may have been created concurrently
      }
    }
    bucketChecked = true
  }

  return {
    async put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array | string): Promise<void> {
      await ensureBucket()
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

      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bodyBytes,
      }))
    },

    async get(key: string): Promise<{ body: ReadableStream; size: number; arrayBuffer(): Promise<ArrayBuffer> } | null> {
      try {
        const result = await client.send(new GetObjectCommand({
          Bucket: bucket,
          Key: key,
        }))

        if (!result.Body) return null

        const size = result.ContentLength ?? 0
        // Convert the SDK stream to a web ReadableStream
        const bodyBytes = await result.Body.transformToByteArray()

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
      await client.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }))
    },

    async list(prefix: string, listOpts?: { cursor?: string; limit?: number }): Promise<BlobListPage> {
      await ensureBucket()
      const result = await client.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: listOpts?.cursor,
        MaxKeys: Math.min(listOpts?.limit ?? 1000, 1000),
      }))
      return {
        objects: (result.Contents ?? []).flatMap((o) =>
          o.Key ? [{ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? new Date(0) }] : [],
        ),
        nextCursor: result.IsTruncated ? result.NextContinuationToken : undefined,
      }
    },
  }
}
