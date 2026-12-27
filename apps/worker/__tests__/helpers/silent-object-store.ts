/**
 * An object store that accepts a connection, reads the request and never answers
 * it (#4110): what a wedged store looks like to the real S3 client. A bucket
 * check (HEAD) is answered, so that the operation under test is the one that hangs.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createBlobStorage } from '../../lib/blob-storage'
import type { BlobStoreLimits } from '../../lib/blob-deadline'
import type { BlobStorage } from '../../types'

export interface SilentObjectStore {
  /** The production client, pointed at the server. */
  blobs: BlobStorage
  /** Every object request received, as `METHOD /path?query`. */
  requests: string[]
  /** Resolves once a request with this method has been received. */
  received(method: string): Promise<void>
  close(): Promise<void>
}

export async function silentObjectStore(limits: BlobStoreLimits): Promise<SilentObjectStore> {
  const requests: string[] = []
  const waiting: { method: string; resolve: () => void }[] = []
  const server = createServer((req, res) => {
    req.resume()
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    requests.push(`${req.method} ${req.url}`)
    for (const w of waiting) if (w.method === req.method) w.resolve()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    blobs: createBlobStorage({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      accessKeyId: 'test',
      secretAccessKey: 'test',
      bucket: 'bucket',
      limits,
    }),
    requests,
    received: method => requests.some(r => r.startsWith(`${method} `))
      ? Promise.resolve()
      : new Promise(resolve => waiting.push({ method, resolve })),
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
