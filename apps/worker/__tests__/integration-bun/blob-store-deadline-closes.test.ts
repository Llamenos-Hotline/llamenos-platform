/**
 * An object-store operation that runs out of time closes its connection (#4110),
 * on Bun, which is what production runs: the real S3 client against a real HTTP
 * server, which watches its own end of the socket.
 *
 * `withinDeadline` releases the caller whether or not the request is cancelled,
 * so a caller being released proves nothing about the store. Here the store
 * sees the close: a write it was still receiving cannot be finished afterwards,
 * and a socket per operation that gave up is not left open.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun run test:worker:integration-bun -- apps/worker/__tests__/integration-bun/blob-store-deadline-closes.test.ts
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BlobStoreTimeoutError, type BlobStoreLimits } from '../../lib/blob-deadline'
import { createBlobStorage } from '../../lib/blob-storage'
import type { BlobStorage } from '../../types'

const QUICK: BlobStoreLimits = { respondMs: 300, minBytesPerSecond: 1024 * 1024 }

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

/**
 * A store that answers the bucket check and hands every other request to
 * `object`. `closed(method)` resolves when the client closes the connection that
 * request came on, before the store has finished answering it.
 */
async function store(object: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ blobs: BlobStorage; arrived(method: string): Promise<void>; closed(method: string): Promise<void> }> {
  const closes = new Map<string, Promise<void>>()
  const arrived = new Map<string, () => void>()
  const server = createServer((req, res) => {
    if (req.method === 'HEAD') {
      req.resume()
      res.end()
      return
    }
    const method = req.method!
    closes.set(method, new Promise<void>((resolve) => {
      req.socket.once('close', () => {
        if (!res.writableFinished) resolve()
      })
    }))
    arrived.get(method)?.()
    object(req, res)
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const blobs = createBlobStorage({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    accessKeyId: 'test', secretAccessKey: 'test', bucket: 'bucket', limits: QUICK,
  })
  const arrival = async (method: string) => {
    if (!closes.has(method)) await new Promise<void>(resolve => arrived.set(method, resolve))
  }
  return {
    blobs,
    arrived: arrival,
    closed: async (method) => {
      await arrival(method)
      await closes.get(method)
    },
  }
}

describe('an operation past its deadline closes its connection', () => {
  it('a PUT the store never answers', async () => {
    const s = await store((req) => { req.resume() })
    const put = s.blobs.put('k', new Uint8Array(1024).fill(1))
    await expect(put).rejects.toBeInstanceOf(BlobStoreTimeoutError)
    await s.closed('PUT')
  })

  it('a PUT whose caller gives up before the store\'s own deadline', async () => {
    const s = await store((req) => { req.resume() })
    const caller = new AbortController()
    const put = s.blobs.put('k', new Uint8Array(1024).fill(1), { signal: caller.signal })
    await s.arrived('PUT')
    caller.abort(new Error('the caller gave up'))
    await expect(put).rejects.toBeDefined()
    await s.closed('PUT')
  })

  it('a GET whose body stops part way', async () => {
    const s = await store((_req, res) => {
      res.writeHead(200, { 'Content-Length': '100000' })
      res.write('only this much of it')
    })
    await expect(s.blobs.get('k')).rejects.toBeInstanceOf(BlobStoreTimeoutError)
    await s.closed('GET')
  })
})
