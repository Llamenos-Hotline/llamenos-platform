/**
 * How long one object-store operation may take (#4110).
 *
 * A store that accepts a connection and never answers does not fail, it waits,
 * and so does everything behind it: a hub shred that is deleting the hub's
 * recordings, or a segment upload that holds its file row while it writes. Past
 * the deadline the operation is a failure like any other the store reports.
 */
export interface BlobStoreLimits {
  /** For the store to answer a request that carries no object: delete, list, and the start of a read. */
  respondMs: number
  /** Added for the bytes an operation moves, at the slowest transfer still taken for a working one. */
  minBytesPerSecond: number
}

/**
 * 15 s to answer, plus the object at 256 KiB/s (2 Mbit/s): 19 s for a 1 MiB file
 * segment, 55 s for a 10 MiB chunk, 415 s for a 100 MiB file, the largest object
 * the server writes.
 */
export const DEFAULT_BLOB_STORE_LIMITS: BlobStoreLimits = { respondMs: 15_000, minBytesPerSecond: 256 * 1024 }

/** The deadline of an operation that moves `bytes`. */
export function transferMs(limits: BlobStoreLimits, bytes: number): number {
  return limits.respondMs + Math.ceil((bytes / limits.minBytesPerSecond) * 1000)
}

/**
 * The store did not finish in time. Whether it performed the operation is
 * unknown. A loop over many objects stops at the first of these: a store that
 * did not answer once would cost the same wait again for every object left.
 */
export class BlobStoreTimeoutError extends Error {
  constructor(readonly operation: string, readonly afterMs: number) {
    super(`object store timeout: ${operation} did not finish within ${afterMs} ms`)
    this.name = 'BlobStoreTimeoutError'
  }
}

/**
 * Run `work`, failing with {@link BlobStoreTimeoutError} once `ms` have passed
 * without it settling. The signal aborts the request, which frees its socket;
 * the caller is released even if the client ignores it. `restart` gives the
 * work a new deadline from now.
 */
export async function withinDeadline<T>(
  operation: string,
  ms: number,
  work: (signal: AbortSignal, restart: (ms: number) => void) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      const restart = (nextMs: number) => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          const error = new BlobStoreTimeoutError(operation, nextMs)
          reject(error)
          controller.abort(error)
        }, nextMs)
      }
      restart(ms)
      work(controller.signal, restart).then(resolve, reject)
    })
  } finally {
    clearTimeout(timer)
  }
}
