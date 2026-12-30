import { describe, it, expect, vi, beforeEach } from 'vitest'

// The crate's session is stood in for by a fake with its real contract: the host
// asks how many bytes the next segment takes, hands exactly that many, and gets a
// ciphertext back. The module under test owns the REST protocol and the memory
// bound; what the bytes are is the crate's (`packages/crypto/src/file_client.rs`)
// and is tested there, in the desktop commands and in the mobile handles.
const SEG = 4
const calls: string[] = []
const sealedWith: number[] = []
let next = 0
let stored: Record<number, Uint8Array> = {}
let servedAs: string | undefined
let failPutAt: number | null = null

vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  fileUploadBegin: vi.fn(async (req: { plaintextSize: number; plaintextSha256: string; groups: unknown }) => {
    calls.push(`begin:${req.plaintextSize}:${req.plaintextSha256.slice(0, 8)}`)
    next = 0
    return {
      handle: 'h1',
      init: {
        fileId: (req as unknown as { fileId: string }).fileId,
        cryptoFormat: 2,
        segments: Math.max(1, Math.ceil(req.plaintextSize / SEG)),
        paddedSize: req.plaintextSize,
        prefix: '00'.repeat(7),
        summary: { tier: 1, blob: 'aa', headers: [] },
        file: { tier: 8, blob: 'bb', headers: [] },
        summaryHash: '11'.repeat(32),
      },
    }
  }),
  fileUploadNext: vi.fn(async () => ({ index: next, dataLen: Math.min(SEG, Math.max(0, 10 - next * SEG)) })),
  fileUploadSealNext: vi.fn(async (_h: string, plain: Uint8Array) => {
    sealedWith.push(plain.length)
    next++
    return Uint8Array.from(plain, b => b ^ 0xff)
  }),
  fileUploadFinish: vi.fn(async () => ({ merkleRoot: '22'.repeat(32), signature: '33'.repeat(64) })),
  fileSessionClose: vi.fn(async (h: string) => { calls.push(`close:${h}`) }),
  fileDownloadBegin: vi.fn(async () => ({ handle: 'd1', summary: { name: 'a.bin', mime: 'application/octet-stream', plaintext_size: 10, plaintext_sha256: '', segment_size: SEG, segments: 3, uploader_device: '' }, layout: { plaintextSize: 10, paddedSize: 10, segments: 3 } })),
  fileDownloadOpenNext: vi.fn(async (_h: string, ct: Uint8Array) => Uint8Array.from(ct, b => b ^ 0xff)),
  fileDownloadFinish: vi.fn(async () => { calls.push('download-finish') }),
  fileVerifyBegin: vi.fn(async () => ({ handle: 'v1', summary: {}, layout: { plaintextSize: 10, paddedSize: 10, segments: 3 } })),
  fileVerifyFeed: vi.fn(async () => { calls.push('feed') }),
  fileVerifyFinish: vi.fn(async () => ({ verified: false, failedStep: 'download', steps: [], uploaderKind: 'device', uploaderDevice: '' })),
}))

vi.mock('./api/sealed-files', () => ({
  initSealedFile: vi.fn(async (hub: string, body: { parent: unknown }) => { calls.push(`init:${hub}:${JSON.stringify(body.parent)}`); return {} }),
  putSealedSegment: vi.fn(async (hub: string, _f: string, i: number, ct: Uint8Array) => {
    if (failPutAt === i) throw new Error('network down')
    calls.push(`put:${hub}:${i}`)
    stored[i] = ct
    return { index: i }
  }),
  completeSealedFile: vi.fn(async (hub: string, _f: string, body: { signature: string }) => { calls.push(`complete:${hub}:${body.signature.length}`); return { id: 'f' } }),
  deleteSealedFile: vi.fn(async (hub: string) => { calls.push(`delete:${hub}`) }),
  getSealedFile: vi.fn(async (hub: string, file: string) => ({ id: servedAs ?? file, hubId: hub })),
  getSealedSegment: vi.fn(async (_h: string, _f: string, i: number) => stored[i] ?? new Uint8Array([9, 9])),
}))

import { uploadSealedFile, openSealedFile, verifySealedFile, readSealedFileAsBlob, readersOf, parentOf, sha256OfBlob } from './sealed-file'

beforeEach(() => {
  calls.length = 0
  sealedWith.length = 0
  stored = {}
  failPutAt = null
})

const bytes10 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

describe('uploadSealedFile', () => {
  it('uploads in the parent record’s own hub, one segment at a time, then completes with the signature', async () => {
    const progress: number[] = []
    await uploadSealedFile({
      hubId: 'hub-B',
      parent: { kind: 'case_record', caseRecordId: 'rec-1' },
      file: new Blob([bytes10]),
      name: 'a.bin',
      mime: 'application/octet-stream',
      onProgress: (done) => progress.push(done),
    })
    expect(calls.filter(c => !c.startsWith('begin'))).toEqual([
      'init:hub-B:{"kind":"case_record","caseRecordId":"rec-1"}',
      'put:hub-B:0', 'put:hub-B:1', 'put:hub-B:2',
      'complete:hub-B:128',
    ])
    // Exactly the bytes the crate asked for, never the file whole.
    expect(sealedWith).toEqual([4, 4, 2])
    expect(progress).toEqual([1, 2, 3])
    expect(Array.from(stored[0]!)).toEqual([0xfe, 0xfd, 0xfc, 0xfb])
  })

  it('commits the plaintext hash of the whole source before the first segment', async () => {
    await uploadSealedFile({ hubId: 'h', parent: { kind: 'entity_field' }, file: new Blob([bytes10]), name: 'n', mime: 'x' })
    const want = await sha256OfBlob(new Blob([bytes10]))
    expect(calls[0]).toBe(`begin:10:${want.slice(0, 8)}`)
  })

  it('ends the session and deletes the pending upload when a segment cannot be stored', async () => {
    failPutAt = 1
    await expect(uploadSealedFile({ hubId: 'h', parent: { kind: 'entity_field' }, file: new Blob([bytes10]), name: 'n', mime: 'x' })).rejects.toThrow('network down')
    expect(calls).toContain('close:h1')
    expect(calls).toContain('delete:h')
    expect(calls.some(c => c.startsWith('complete'))).toBe(false)
  })

  it('does not delete a file whose init the server refused (nothing was stored)', async () => {
    const api = await import('./api/sealed-files')
    vi.mocked(api.initSealedFile).mockRejectedValueOnce(new Error('format_not_enabled'))
    await expect(uploadSealedFile({ hubId: 'h', parent: { kind: 'entity_field' }, file: new Blob([bytes10]), name: 'n', mime: 'x' })).rejects.toThrow('format_not_enabled')
    expect(calls).toContain('close:h1')
    expect(calls.some(c => c.startsWith('delete'))).toBe(false)
  })

  it('stops at an abort between segments', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(uploadSealedFile({ hubId: 'h', parent: { kind: 'entity_field' }, file: new Blob([bytes10]), name: 'n', mime: 'x', signal: ac.signal })).rejects.toThrow()
    expect(sealedWith).toEqual([])
  })
})

describe('reading', () => {
  it('refuses a row that is not the file asked for, before any segment is fetched', async () => {
    servedAs = 'f2'
    try {
      await expect(openSealedFile('hub-B', 'f1')).rejects.toThrow('different file')
      await expect(verifySealedFile('hub-B', 'f1')).rejects.toThrow('different file')
    } finally {
      servedAs = undefined
    }
    expect(calls).not.toContain('feed')
  })

  it('opens segments in order and ends the read, which is what checks the plaintext hash', async () => {
    stored = { 0: Uint8Array.from([0xfe, 0xfd, 0xfc, 0xfb]), 1: Uint8Array.from([0xfa, 0xf9, 0xf8, 0xf7]), 2: Uint8Array.from([0xf6, 0xf5]) }
    const opened = await openSealedFile('hub-B', 'f1')
    expect(opened.summary.name).toBe('a.bin')
    const got: number[] = []
    for await (const part of opened.segments()) got.push(...part)
    expect(got).toEqual(Array.from(bytes10))
    expect(calls).toContain('download-finish')
  })

  it('refuses to hold a file over the preview limit, before fetching any segment', async () => {
    await expect(readSealedFileAsBlob('hub-B', 'f1', 5)).rejects.toThrow(RangeError)
    expect(calls).not.toContain('download-finish')
  })

  it('verifies by feeding every stored segment, then asking for the report', async () => {
    const report = await verifySealedFile('hub-B', 'f1')
    expect(calls.filter(c => c === 'feed')).toHaveLength(3)
    expect(report.failedStep).toBe('download')
  })
})

describe('who reads a file', () => {
  it('is its parent’s declared readers: a thread’s channel rule, else the hub’s admins', () => {
    expect(readersOf({ kind: 'case_record', caseRecordId: 'r' })).toEqual([{ kind: 'purpose', subject: 'admin' }])
    expect(readersOf({ kind: 'entity_field' })).toEqual([{ kind: 'purpose', subject: 'admin' }])
    expect(readersOf({ kind: 'conversation', conversationId: 'c', channelType: 'sms', assignedTo: 'user-pk' })[0]).toEqual({ kind: 'user', subject: 'user-pk' })
    expect(parentOf({ kind: 'conversation', conversationId: 'c', channelType: 'sms', assignedTo: null })).toEqual({ kind: 'conversation', conversationId: 'c' })
  })
})
