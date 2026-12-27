/**
 * The object-store client's deadline (#4110), with the real AWS SDK against a real
 * HTTP server: the SDK has no timeout of its own, so a mocked `send` could not show
 * that a store which never answers is given up on, nor that a slow one is not.
 */
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { BlobStoreTimeoutError, DEFAULT_BLOB_STORE_LIMITS, transferMs, type BlobStoreLimits } from './blob-deadline'
import { createBlobStorage } from './blob-storage'
import { DeletionService } from '../services/deletion'
import type { BlobStorage } from '../types'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

async function storeAnswering(listener: RequestListener, limits?: BlobStoreLimits): Promise<BlobStorage> {
  const server = createServer(listener)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return createBlobStorage({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    accessKeyId: 'test', secretAccessKey: 'test', bucket: 'bucket', limits,
  })
}

const QUICK: BlobStoreLimits = { respondMs: 200, minBytesPerSecond: 1024 * 1024 }

describe('a store that never answers', () => {
  it.each([
    ['delete', (s: BlobStorage) => s.delete('k')],
    ['list', (s: BlobStorage) => s.list('p/')],
    ['get', (s: BlobStorage) => s.get('k')],
    ['put', (s: BlobStorage) => s.put('k', new Uint8Array([1, 2, 3]))],
  ] as const)('%s fails with a timeout', async (operation, run) => {
    const store = await storeAnswering((req, res) => {
      req.resume()
      if (req.method === 'HEAD') res.end()
    }, QUICK)
    await expect(run(store)).rejects.toMatchObject({ name: 'BlobStoreTimeoutError', operation })
  })

  it('covers the bucket check with the same deadline, and checks the bucket again next time', async () => {
    let answering = false
    const seen: string[] = []
    const store = await storeAnswering((req, res) => {
      seen.push(req.method!)
      req.resume()
      if (answering) req.on('end', () => res.end())
    }, QUICK)
    await expect(store.put('k', 'x')).rejects.toBeInstanceOf(BlobStoreTimeoutError)
    expect(seen).toEqual(['HEAD'])
    answering = true
    await store.put('k', 'x')
    expect(seen).toEqual(['HEAD', 'HEAD', 'PUT'])
  })

  it('fails a read whose body stops part way', async () => {
    const store = await storeAnswering((_req, res) => {
      res.writeHead(200, { 'Content-Length': '1000' })
      res.write('only this')
    }, QUICK)
    await expect(store.get('k')).rejects.toBeInstanceOf(BlobStoreTimeoutError)
  })

  it('is asked once by a deletion of many files, and every file is reported as left', async () => {
    const asked: string[] = []
    const store = await storeAnswering((req, res) => {
      if (req.method === 'HEAD') res.end()
      else asked.push(req.url!)
    }, QUICK)
    const deletion = new DeletionService(undefined as never, { blobs: store })
    expect(await deletion.deleteFileBlobs(['a', 'b', 'c'])).toEqual(['a', 'b', 'c'])
    expect(asked).toHaveLength(1)
  })
})

describe('a store that is slow but working', () => {
  // The object needs far longer than `respondMs`; its size is what allows it.
  const slow: BlobStoreLimits = { respondMs: 400, minBytesPerSecond: 10 }
  const body = new Uint8Array(100).fill(7)

  it('finishes an upload that takes longer than an answer may', async () => {
    const store = await storeAnswering((req, res) => {
      req.resume()
      if (req.method === 'HEAD') res.end()
      else setTimeout(() => res.end(), slow.respondMs * 2)
    }, slow)
    await expect(store.put('k', body)).resolves.toBeUndefined()
  })

  it('finishes a download that takes longer than an answer may', async () => {
    const store = await storeAnswering((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(body.length) })
      res.write(body.subarray(0, 50))
      setTimeout(() => res.end(body.subarray(50)), slow.respondMs * 2)
    }, slow)
    const object = await store.get('k')
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(body)
  })
})

describe('the default limits', () => {
  it('give the largest object the server writes minutes, and hold a shred for seconds', () => {
    const MIB = 1024 * 1024
    expect(transferMs(DEFAULT_BLOB_STORE_LIMITS, 100 * MIB)).toBe(415_000)
    expect(transferMs(DEFAULT_BLOB_STORE_LIMITS, 10 * MIB)).toBe(55_000)
    expect(transferMs(DEFAULT_BLOB_STORE_LIMITS, MIB)).toBe(19_000)
  })
})
