/**
 * The server's leg of the v2 file pin (#3245) — real Rust crypto via bun:ffi.
 *
 * MUST run under `bun test`, NOT vitest (vitest aliases `@llamenos/crypto/ffi`
 * to a pure-TS stand-in whose bytes are not the wire format):
 *   bun test apps/worker/__tests__/integration-bun/file-vectors.test.ts
 *
 * `packages/crypto/tests/fixtures/v2/file.json` is the crate's own vector file.
 * The server holds no file key, so the vectors it can replay are the ones that
 * need none: the layout, the Merkle root over the segment hashes, the summary
 * commitment and the uploader's signature, and every negative of those kinds
 * under its named code. The `open` negatives need the content key; they are
 * replayed by the crate itself and by each client against its own binding.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CryptoError, fileServerCall } from '@llamenos/crypto/ffi'

interface FileVector {
  hub: string
  file: string
  layout: { paddedSize: number; segments: number }
  merkleRoot: string
  segmentHashes: string[]
  signature: string
  signerPubkey: string
  summaryBlob: string
  summaryHash: string
}

interface Negative {
  name: string
  kind: 'open' | 'checkRoot' | 'verify'
  code: string
  file: string
  layout?: { paddedSize: number; segments: number }
  dropSegment?: string
  verifyAs?: Partial<{ file: string; hub: string; root: string; summaryHash: string; pubkey: string }>
}

const fixture = JSON.parse(
  readFileSync(resolve(import.meta.dir, '../../../../packages/crypto/tests/fixtures/v2/file.json'), 'utf-8'),
) as { files: Record<string, FileVector>; negatives: Negative[]; segmentSize: number }

/** The code a refused call carries: the crate's closed `reason`. */
function refusedWith(f: () => unknown): string {
  try {
    f()
  } catch (e) {
    if (e instanceof CryptoError) return e.reason ?? e.message
    throw e
  }
  return 'accepted'
}

const verify = (v: FileVector, over: Negative['verifyAs'] = {}) => fileServerCall('verifySignature', {
  pubkey: v.signerPubkey,
  hub: v.hub,
  file: v.file,
  root: v.merkleRoot,
  summaryHash: v.summaryHash,
  signature: v.signature,
  ...over,
})

describe('v2 file vectors through the server binding', () => {
  for (const [name, v] of Object.entries(fixture.files)) {
    it(`${name}: the layout is the crate's`, () => {
      const { ciphertextLens, segmentSize } = fileServerCall('layout', v.layout)
      expect(segmentSize).toBe(fixture.segmentSize)
      expect(ciphertextLens.length).toBe(2)
    })

    it(`${name}: the Merkle root over the stored segment hashes is the vector's`, () => {
      expect(fileServerCall('merkleRoot', { segmentHashes: v.segmentHashes }).root).toBe(v.merkleRoot)
    })

    it(`${name}: the summary commitment is the SHA-256 of the sealed summary blob`, () => {
      expect(fileServerCall('summaryBlobHash', { summaryBlob: v.summaryBlob }).summaryHash).toBe(v.summaryHash)
    })

    it(`${name}: the uploader's signature verifies`, () => {
      expect(verify(v)).toEqual({ ok: true })
    })
  }

  const serverSide = fixture.negatives.filter(n => n.kind !== 'open')
  it('replays at least one negative of each kind the server can decide', () => {
    expect(new Set(serverSide.map(n => n.kind))).toEqual(new Set(['checkRoot', 'verify']))
  })

  for (const n of serverSide) {
    it(`${n.name} fails with ${n.code}`, () => {
      const v = fixture.files[n.file]
      if (!v) throw new Error(`the vector names no file ${n.file}`)
      if (n.kind === 'verify') {
        expect(refusedWith(() => verify(v, n.verifyAs))).toBe(n.code)
        return
      }
      // checkRoot: a root over the segments minus the dropped one is not the vector's.
      const kept = v.segmentHashes.filter((_, i) => i !== Number(n.dropSegment))
      expect(kept.length).toBe(v.segmentHashes.length - 1)
      expect(fileServerCall('merkleRoot', { segmentHashes: kept }).root).not.toBe(v.merkleRoot)
      expect(n.code).toBe('root_mismatch')
    })
  }

  for (const n of fixture.negatives.filter(x => x.kind === 'open' && x.layout && x.code === 'layout_mismatch')) {
    it(`${n.name} fails with ${n.code} before any key is needed`, () => {
      expect(refusedWith(() => fileServerCall('layout', n.layout!))).toBe(n.code)
    })
  }
})
