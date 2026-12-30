/**
 * A sealed tier is bounded (#2961 review of #3247).
 *
 * Before format 2 a message's `encryptedContent` was capped at 65536 characters and a
 * hub role's sealed fields at 4096. The format-2 `sealed` tier replaced both with a
 * blob that had a minimum and no maximum, so anyone who may send in a conversation
 * could store megabytes per message. Every sealed tier is now bounded by the largest
 * document type a write carries, and its header list too.
 */
import { describe, expect, test } from 'vitest'
import { sendMessageBodySchema } from '@protocol/schemas/conversations'
import {
  MAX_SEALED_HEADERS,
  SEALED_PLAINTEXT_MAX_BYTES,
  hubTierSchema,
  isPaddedBlobBytes,
  paddedBucketFor,
  sealedBlobBytesFor,
  sealedBlobWithin,
} from '@protocol/schemas/sealed'

const header = {
  tier: 6, hk: 2, rid: 'bb'.repeat(16), epoch: 2, head: { seq: 3, hash: 'aa'.repeat(32) },
  enc: 'cd'.repeat(1120), ct: 'ef'.repeat(48),
}
const blobOf = (bytes: number) => '00'.repeat(bytes)
const send = (blob: string, headers = [header]) =>
  sendMessageBodySchema.safeParse({ id: crypto.randomUUID(), sealed: { tier: 6, blob, headers } })

describe('the sealed-tier write bound', () => {
  test('buckets follow the crate: 512, then powers of two, with a 4-byte length prefix', () => {
    expect(paddedBucketFor(0)).toBe(512)
    expect(paddedBucketFor(508)).toBe(512)
    expect(paddedBucketFor(509)).toBe(1024)
    expect(sealedBlobBytesFor(32)).toBe(2 + 32 + 12 + 512 + 16)
  })

  test('a blob whose length is not 2 + 32 + 12 + 2^k + 16 (k >= 9) is refused as padding_bucket (#3370)', () => {
    expect(isPaddedBlobBytes(574)).toBe(true)
    expect(isPaddedBlobBytes(2 + 32 + 12 + 4096 + 16)).toBe(true)
    for (const bytes of [542, 573, 575, 2 + 32 + 12 + 256 + 16, 2 + 32 + 12 + 768 + 16]) expect(isPaddedBlobBytes(bytes)).toBe(false)
    expect(send(blobOf(574)).success).toBe(true)
    const short = send(blobOf(573))
    expect(short.success).toBe(false)
    expect(short.error?.issues.map(i => i.message)).toContain('padding_bucket')
    expect(send(blobOf(sealedBlobBytesFor(509) - 1)).success).toBe(false)
  })

  test('a header names its kind hk; one carrying rk is not a header (#3370)', () => {
    const { hk, ...rest } = header
    expect(send(blobOf(574), [{ ...rest, rk: hk } as unknown as typeof header]).success).toBe(false)
  })

  test('a message as large as the longest legitimate text is accepted; one byte-pair larger is refused', () => {
    const largest = sealedBlobBytesFor(SEALED_PLAINTEXT_MAX_BYTES.message)
    expect(send(blobOf(largest)).success).toBe(true)
    expect(send(blobOf(largest + 1)).success).toBe(false)
  })

  test('a many-megabyte message is refused', () => {
    expect(send(blobOf(8 * 1024 * 1024)).success).toBe(false)
  })

  test('the header list is bounded', () => {
    const blob = blobOf(sealedBlobBytesFor(0))
    expect(send(blob, Array(MAX_SEALED_HEADERS).fill(header)).success).toBe(true)
    expect(send(blob, Array(MAX_SEALED_HEADERS + 1).fill(header)).success).toBe(false)
  })

  test('a hub value is bounded by the same schema', () => {
    const hub = { ...header, tier: 4 }
    expect(hubTierSchema.safeParse({ tier: 4, blob: blobOf(4 * 1024 * 1024), headers: [hub] }).success).toBe(false)
  })

  test('each document type holds its own bound: a hub role at 4 KiB, a thread key at one bucket', () => {
    expect(sealedBlobWithin(blobOf(sealedBlobBytesFor(4092)), SEALED_PLAINTEXT_MAX_BYTES['hub-role'])).toBe(true)
    expect(sealedBlobWithin(blobOf(sealedBlobBytesFor(4093)), SEALED_PLAINTEXT_MAX_BYTES['hub-role'])).toBe(false)
    expect(sealedBlobWithin(blobOf(sealedBlobBytesFor(32)), SEALED_PLAINTEXT_MAX_BYTES['thread-key'])).toBe(true)
    expect(sealedBlobWithin(blobOf(sealedBlobBytesFor(600)), SEALED_PLAINTEXT_MAX_BYTES['thread-key'])).toBe(false)
  })
})
