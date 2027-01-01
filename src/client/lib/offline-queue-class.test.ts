import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  OfflineQueue,
  OfflineQueueStorageError,
  offlineQueueStorageKey,
  classifyOperation,
  isQueueableMethod,
  isNetworkError,
  type OfflineQueueSealer,
} from './offline-queue'

const OWNER = 'owner-pubkey-a'
const STORAGE_KEY = offlineQueueStorageKey(OWNER)

/**
 * A reversible stand-in for the device-local seal, so these tests exercise the
 * queue's own persistence logic. The real seal (platform.ts → Tauri IPC → the
 * crate) is exercised end to end, across a restart, in
 * offline-queue-restart.test.ts.
 */
function fakeSealer(): OfflineQueueSealer & { failSeal: boolean; failOpen: boolean } {
  return {
    failSeal: false,
    failOpen: false,
    async seal(json) {
      if (this.failSeal) throw new Error('Device key is locked. Enter PIN to unlock.')
      return `sealed:${btoa(json)}`
    },
    async open(sealed) {
      if (this.failOpen || !sealed.startsWith('sealed:')) throw new Error('Decryption failed')
      return atob(sealed.slice('sealed:'.length))
    },
  }
}

describe('OfflineQueue', () => {
  let queue: OfflineQueue
  let sealer: ReturnType<typeof fakeSealer>

  beforeEach(() => {
    localStorage.clear()
    sealer = fakeSealer()
    queue = new OfflineQueue({ sealer, identity: () => OWNER })
  })

  afterEach(() => {
    queue.destroy()
  })

  describe('enqueue', () => {
    it('adds operations to the queue', async () => {
      const id = await queue.enqueue('/notes', 'POST', '{"text":"hello"}')
      expect(queue.pendingCount).toBe(1)
      expect(queue.getQueue()[0].type).toBe('note:create')
      expect(queue.getQueue()[0].id).toBe(id)
    })

    it('assigns unique IDs to each operation', async () => {
      const id1 = await queue.enqueue('/notes', 'POST', '{}')
      const id2 = await queue.enqueue('/notes', 'POST', '{}')
      expect(id1).not.toBe(id2)
    })

    it('sets attempts to 0 and lastError to null on enqueue', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const op = queue.getQueue()[0]
      expect(op.attempts).toBe(0)
      expect(op.lastError).toBeNull()
    })

    it('stores ISO timestamp on enqueue', async () => {
      const before = new Date().toISOString()
      await queue.enqueue('/notes', 'POST', '{}')
      const after = new Date().toISOString()
      const op = queue.getQueue()[0]
      expect(op.queuedAt >= before).toBe(true)
      expect(op.queuedAt <= after).toBe(true)
    })

    it('allows null body', async () => {
      await queue.enqueue('/notes', 'POST', null)
      expect(queue.getQueue()[0].body).toBeNull()
    })
  })

  describe('remove', () => {
    it('removes an operation by ID', async () => {
      const id = await queue.enqueue('/notes', 'POST', '{}')
      await queue.remove(id)
      expect(queue.pendingCount).toBe(0)
    })

    it('ignores unknown IDs', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      await queue.remove('nonexistent')
      expect(queue.pendingCount).toBe(1)
    })

    it('removes only the matching operation', async () => {
      const id1 = await queue.enqueue('/notes', 'POST', '{}')
      await queue.enqueue('/messages', 'POST', '{}')
      await queue.remove(id1)
      expect(queue.pendingCount).toBe(1)
      expect(queue.getQueue()[0].type).toBe('message:send')
    })
  })

  describe('clear', () => {
    it('removes all operations', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      await queue.enqueue('/messages', 'POST', '{}')
      await queue.clear()
      expect(queue.pendingCount).toBe(0)
    })

    it('works on empty queue', async () => {
      await queue.clear()
      expect(queue.pendingCount).toBe(0)
    })
  })

  describe('subscribe', () => {
    it('calls listener immediately with current queue', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const listener = vi.fn()
      queue.subscribe(listener)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith(queue.getQueue())
    })

    it('notifies on enqueue', async () => {
      const listener = vi.fn()
      queue.subscribe(listener)
      listener.mockClear()
      await queue.enqueue('/notes', 'POST', '{}')
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('notifies on remove', async () => {
      const id = await queue.enqueue('/notes', 'POST', '{}')
      const listener = vi.fn()
      queue.subscribe(listener)
      listener.mockClear()
      await queue.remove(id)
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('notifies on clear', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const listener = vi.fn()
      queue.subscribe(listener)
      listener.mockClear()
      await queue.clear()
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('returns unsubscribe function', async () => {
      const listener = vi.fn()
      const unsub = queue.subscribe(listener)
      unsub()
      await queue.enqueue('/notes', 'POST', '{}')
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('passes a copy of the queue, not the original', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      let captured: unknown
      queue.subscribe((q) => { captured = q })
      expect(captured).not.toBe(queue.getQueue())
    })

    it('survives listener exceptions', async () => {
      const badListener = vi.fn(() => { throw new Error('boom') })
      const goodListener = vi.fn()
      expect(() => queue.subscribe(badListener)).toThrow('boom')
      queue.subscribe(goodListener)
      await queue.enqueue('/notes', 'POST', '{}')
      expect(goodListener).toHaveBeenCalledTimes(2)
    })
  })

  describe('replay', () => {
    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn())
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('returns zeros when queue is empty', async () => {
      const result = await queue.replay(async () => ({}))
      expect(result).toEqual({ succeeded: 0, failed: 0, remaining: 0 })
    })

    it('prevents concurrent replays', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(new Response(null, { status: 200 })), 100)))

      const p1 = queue.replay(async () => ({}))
      const p2 = queue.replay(async () => ({}))

      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.succeeded + r2.succeeded).toBe(1)
      expect(queue.isReplaying).toBe(false)
    })

    it('succeeds on 200 and removes from queue', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response(null, { status: 200 }))

      const result = await queue.replay(async () => ({}))
      expect(result.succeeded).toBe(1)
      expect(result.remaining).toBe(0)
    })

    it.each([400, 403, 404, 409, 410, 422])('keeps a write refused with %i, and does not send it again', async (status) => {
      const body = '{"encryptedContent":"keep-me"}'
      const id = await queue.enqueue('/notes', 'POST', body)
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockImplementation(async () => new Response('{"error":"SERVER ENGLISH","code":"note_conflict"}', { status }))

      expect(await queue.replay(async () => ({}))).toEqual({ succeeded: 0, failed: 1, remaining: 0 })
      for (let i = 0; i < 12; i++) await queue.replay(async () => ({}))

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(queue.pendingCount).toBe(0)
      expect(queue.getQueue()).toMatchObject([{ id, body, attempts: 1, refusal: { status, code: 'note_conflict' } }])
      expect(JSON.stringify(queue.getQueue())).not.toContain('SERVER ENGLISH')

      // The author has not seen it yet: it outlives the app.
      const relaunched = new OfflineQueue({ sealer, identity: () => OWNER })
      await relaunched.hydrate()
      expect(relaunched.getQueue()).toEqual(queue.getQueue())
      relaunched.destroy()
    })

    it('names a refusal without a code by its status alone', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      vi.mocked(globalThis.fetch).mockResolvedValue(new Response('Conflict', { status: 409 }))
      await queue.replay(async () => ({}))
      expect(queue.getQueue()[0].refusal).toEqual({ status: 409 })
    })

    it.each([401, 408, 426, 429, 500, 503])('keeps a write answered with %i waiting, and sends it again', async (status) => {
      vi.useFakeTimers()
      try {
        await queue.enqueue('/notes', 'POST', '{}')
        const fetchMock = vi.mocked(globalThis.fetch)
        fetchMock.mockResolvedValueOnce(new Response(null, { status }))

        const first = queue.replay(async () => ({}))
        await vi.runAllTimersAsync()
        expect(await first).toEqual({ succeeded: 0, failed: 1, remaining: 1 })
        expect(queue.getQueue()[0].refusal).toBeUndefined()

        fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }))
        expect(await queue.replay(async () => ({}))).toEqual({ succeeded: 1, failed: 0, remaining: 0 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('sends a refused write again with the same content when its author retries it', async () => {
      const body = '{"encryptedContent":"keep-me"}'
      const id = await queue.enqueue('/notes', 'POST', body)
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }))
      await queue.replay(async () => ({}))

      await queue.retryRefused(id)
      expect(queue.pendingCount).toBe(1)
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }))
      expect(await queue.replay(async () => ({}))).toEqual({ succeeded: 1, failed: 0, remaining: 0 })
      expect((fetchMock.mock.calls[1][1] as RequestInit).body).toBe(body)
      expect(queue.getQueue()).toEqual([])
    })

    it('saves each applied write as gone before it sends the next', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const second = await queue.enqueue('/messages', 'POST', '{}')
      const savedAtSend: string[][] = []
      vi.mocked(globalThis.fetch).mockImplementation(async () => {
        // What the app would find on disk if it died during this request.
        const saved = JSON.parse(await sealer.open(localStorage.getItem(STORAGE_KEY)!)) as Array<{ id: string }>
        savedAtSend.push(saved.map(op => op.id))
        return new Response(null, { status: 200 })
      })

      await queue.replay(async () => ({}))
      expect(savedAtSend).toHaveLength(2)
      expect(savedAtSend[1]).toEqual([second])
    })

    it('does not bring back a write cleared while its request was out', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      vi.mocked(globalThis.fetch).mockImplementation(async () => {
        await queue.clear()
        return new Response(null, { status: 409 })
      })
      await queue.replay(async () => ({}))
      expect(queue.getQueue()).toEqual([])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('increments attempts on 500 and keeps in queue', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('Server Error', { status: 500 }))

      const result = await queue.replay(async () => ({}))
      expect(result.failed).toBe(1)
      expect(result.remaining).toBe(1)
      expect(queue.getQueue()[0].attempts).toBe(1)
      expect(queue.getQueue()[0].lastError).toBe('HTTP 500')
    })

    it('increments attempts on 401 and keeps in queue', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('Unauthorized', { status: 401 }))

      const result = await queue.replay(async () => ({}))
      expect(result.failed).toBe(1)
      expect(result.remaining).toBe(1)
      expect(queue.getQueue()[0].attempts).toBe(1)
    })

    it('increments attempts on 429 and keeps in queue', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('Too Many Requests', { status: 429 }))

      const result = await queue.replay(async () => ({}))
      expect(result.failed).toBe(1)
      expect(result.remaining).toBe(1)
    })

    it('keeps in queue on 401 (auth error, retryable)', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('Unauthorized', { status: 401 }))

      const result = await queue.replay(async () => ({}))
      expect(result.remaining).toBe(1)
    })

    it('stops replay on network error and keeps remaining items', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      await queue.enqueue('/messages', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

      const result = await queue.replay(async () => ({}))
      expect(result.failed).toBe(1)
      expect(result.remaining).toBe(2)
    })

    it('breaks on going offline during replay', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      await queue.enqueue('/messages', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockImplementation(() => {
        Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })
        return Promise.resolve(new Response(null, { status: 200 }))
      })

      const result = await queue.replay(async () => ({}))
      expect(result.succeeded).toBe(1)
      expect(result.remaining).toBe(1)

      Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
    })

    it('includes auth headers from callback', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response(null, { status: 200 }))

      await queue.replay(async () => ({ 'X-Auth': 'token123' }))

      expect(fetchMock).toHaveBeenCalledWith(
        '/api/notes',
        expect.objectContaining({
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'X-Auth': 'token123',
          }),
        })
      )
    })

    it('does not include body for null body', async () => {
      await queue.enqueue('/notes', 'POST', null)
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response(null, { status: 200 }))

      await queue.replay(async () => ({}))

      const call = fetchMock.mock.calls[0]
      const init = call[1] as RequestInit
      expect(init.body).toBeUndefined()
    })

    it('applies exponential backoff on retryable failures', async () => {
      vi.useFakeTimers()
      await queue.enqueue('/notes', 'POST', '{}')
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('Error', { status: 500 }))

      const replayPromise = queue.replay(async () => ({}))
      await vi.advanceTimersByTimeAsync(60_000)
      await replayPromise

      expect(queue.getQueue()[0].attempts).toBe(1)
      vi.useRealTimers()
    })
  })

  describe('online status', () => {
    it('reflects navigator.onLine initially', async () => {
      expect(queue.online).toBe(navigator.onLine)
    })

    it('updates on online event', async () => {
      const event = new Event('online')
      window.dispatchEvent(event)
      expect(queue.online).toBe(true)
    })

    it('updates on offline event', async () => {
      const event = new Event('offline')
      window.dispatchEvent(event)
      expect(queue.online).toBe(false)
    })
  })

  describe('persistence', () => {
    it('persists every enqueue sealed, never as plaintext', async () => {
      await queue.enqueue('/notes', 'POST', '{"encryptedContent":"secret-body"}')
      const stored = localStorage.getItem(STORAGE_KEY)
      expect(stored).not.toBeNull()
      expect(stored).not.toContain('secret-body')
      expect(stored?.startsWith('sealed:')).toBe(true)
    })

    it('reads the queue back after a restart once hydrated', async () => {
      const id1 = await queue.enqueue('/notes', 'POST', '{}')
      const id2 = await queue.enqueue('/reports', 'POST', '{}')
      queue.destroy()

      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      // Sealed until the device key opens it.
      expect(restarted.hydrated).toBe(false)
      expect(restarted.pendingCount).toBe(0)
      await restarted.hydrate()
      expect(restarted.hydrated).toBe(true)
      expect(restarted.getQueue().map(op => op.id)).toEqual([id1, id2])
      restarted.destroy()
    })

    it('merges the persisted queue ahead of an enqueue made before hydration', async () => {
      const persistedId = await queue.enqueue('/notes', 'POST', '{}')
      queue.destroy()

      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      const newId = await restarted.enqueue('/messages', 'POST', '{}')
      expect(restarted.getQueue().map(op => op.id)).toEqual([persistedId, newId])

      const third = new OfflineQueue({ sealer, identity: () => OWNER })
      await third.hydrate()
      expect(third.getQueue().map(op => op.id)).toEqual([persistedId, newId])
      restarted.destroy()
      third.destroy()
    })

    it('rejects an enqueue it cannot seal and does not keep the operation', async () => {
      sealer.failSeal = true
      await expect(queue.enqueue('/notes', 'POST', '{}')).rejects.toBeInstanceOf(OfflineQueueStorageError)
      expect(queue.pendingCount).toBe(0)
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('surfaces a persisted queue that will not open and leaves it in storage', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      const stored = localStorage.getItem(STORAGE_KEY)
      queue.destroy()

      sealer.failOpen = true
      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      await expect(restarted.hydrate()).rejects.toBeInstanceOf(OfflineQueueStorageError)
      // A later write must not overwrite operations it has not read.
      await expect(restarted.enqueue('/messages', 'POST', '{}')).rejects.toBeInstanceOf(OfflineQueueStorageError)
      expect(localStorage.getItem(STORAGE_KEY)).toBe(stored)
      restarted.destroy()
    })

    it('reports a persisted queue that will not open as unreadable, until it is discarded', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      queue.destroy()

      sealer.failOpen = true
      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      const seen: Array<OfflineQueueStorageError | null> = []
      restarted.subscribeUnreadable(error => seen.push(error))
      expect(seen).toEqual([null])
      await expect(restarted.hydrate()).rejects.toBeInstanceOf(OfflineQueueStorageError)
      expect(restarted.unreadable).toBeInstanceOf(OfflineQueueStorageError)
      expect(seen).toHaveLength(2)

      // Discarding is the explicit recovery: the queue is usable again.
      sealer.failOpen = false
      await restarted.clear()
      expect(restarted.unreadable).toBeNull()
      expect(seen.at(-1)).toBeNull()
      await restarted.enqueue('/messages', 'POST', '{}')
      expect(restarted.pendingCount).toBe(1)
      restarted.destroy()
    })

    it('rejects a persisted value that is not a sealed queue', async () => {
      localStorage.setItem(STORAGE_KEY, 'not-a-sealed-queue')
      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      await expect(restarted.hydrate()).rejects.toBeInstanceOf(OfflineQueueStorageError)
      restarted.destroy()
    })

    it('rejects an opened queue whose contents are not queued operations', async () => {
      localStorage.setItem(STORAGE_KEY, await sealer.seal('[{"id":1}]'))
      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      await expect(restarted.hydrate()).rejects.toBeInstanceOf(OfflineQueueStorageError)
      restarted.destroy()
    })

    it('clear discards the persisted queue too, even unopened', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      queue.destroy()
      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      await restarted.clear()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      expect(restarted.hydrated).toBe(true)
      restarted.destroy()
    })

    describe('queue persisted before storage was scoped to an identity', () => {
      const LEGACY_KEY = 'llamenos-offline-queue'
      const legacyOp = {
        id: 'legacy-op', type: 'note:create', path: '/notes', method: 'POST',
        body: '{"encryptedContent":"unsent"}', queuedAt: '2026-11-01T00:00:00.000Z', attempts: 0, lastError: null,
      }

      it('adopts a legacy queue that opens under the current identity, and stops reading the legacy key', async () => {
        localStorage.setItem(LEGACY_KEY, await sealer.seal(JSON.stringify([legacyOp])))
        const upgraded = new OfflineQueue({ sealer, identity: () => OWNER })
        expect(upgraded.hydrated).toBe(false)
        await upgraded.hydrate()
        expect(upgraded.getQueue().map(op => op.id)).toEqual(['legacy-op'])
        expect(upgraded.unreadable).toBeNull()
        // Moved, not copied: the identity's own key holds it, the legacy key is gone.
        expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
        expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull()
        upgraded.destroy()

        // A later launch reads only the scoped key, and still finds the operation.
        const relaunched = new OfflineQueue({ sealer, identity: () => OWNER })
        await relaunched.hydrate()
        expect(relaunched.getQueue().map(op => op.id)).toEqual(['legacy-op'])
        relaunched.destroy()
      })

      it('replays an adopted legacy operation', async () => {
        localStorage.setItem(LEGACY_KEY, await sealer.seal(JSON.stringify([legacyOp])))
        const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
        vi.stubGlobal('fetch', fetchMock)
        const upgraded = new OfflineQueue({ sealer, identity: () => OWNER })
        expect(await upgraded.replay(async () => ({}))).toEqual({ succeeded: 1, failed: 0, remaining: 0 })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
        expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
        vi.unstubAllGlobals()
        upgraded.destroy()
      })

      it('merges ahead of what is enqueued before the legacy queue has been opened', async () => {
        localStorage.setItem(LEGACY_KEY, await sealer.seal(JSON.stringify([legacyOp])))
        const upgraded = new OfflineQueue({ sealer, identity: () => OWNER })
        const newId = await upgraded.enqueue('/messages', 'POST', '{}')
        expect(upgraded.getQueue().map(op => op.id)).toEqual(['legacy-op', newId])
        expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
        upgraded.destroy()
      })

      it('reports a legacy blob that does not authenticate as unreadable, and keeps it', async () => {
        const blob = await sealer.seal(JSON.stringify([legacyOp]))
        localStorage.setItem(LEGACY_KEY, blob)
        sealer.failOpen = true // another identity sealed it: the tag fails under this key
        const other = new OfflineQueue({ sealer, identity: () => OWNER })
        await expect(other.hydrate()).rejects.toBeInstanceOf(OfflineQueueStorageError)
        expect(other.unreadable).toBeInstanceOf(OfflineQueueStorageError)
        expect(other.getQueue()).toEqual([])
        // Neither adopted nor dropped.
        expect(localStorage.getItem(LEGACY_KEY)).toBe(blob)
        expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
        // Nothing can be queued over it until the user decides.
        await expect(other.enqueue('/messages', 'POST', '{}')).rejects.toBeInstanceOf(OfflineQueueStorageError)
        expect(localStorage.getItem(LEGACY_KEY)).toBe(blob)
        other.destroy()
      })

      it('discarding an unreadable legacy blob removes it', async () => {
        localStorage.setItem(LEGACY_KEY, await sealer.seal(JSON.stringify([legacyOp])))
        sealer.failOpen = true
        const other = new OfflineQueue({ sealer, identity: () => OWNER })
        await expect(other.hydrate()).rejects.toBeInstanceOf(OfflineQueueStorageError)
        await other.clear()
        expect(other.unreadable).toBeNull()
        expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
        sealer.failOpen = false
        await other.enqueue('/messages', 'POST', '{}')
        expect(other.pendingCount).toBe(1)
        other.destroy()
      })

      it('leaves the legacy blob alone when the identity already has a queue of its own', async () => {
        await queue.enqueue('/notes', 'POST', '{}')
        queue.destroy()
        const blob = await sealer.seal(JSON.stringify([legacyOp]))
        localStorage.setItem(LEGACY_KEY, blob)
        const relaunched = new OfflineQueue({ sealer, identity: () => OWNER })
        await relaunched.hydrate()
        expect(relaunched.pendingCount).toBe(1)
        expect(relaunched.getQueue().map(op => op.id)).not.toContain('legacy-op')
        expect(localStorage.getItem(LEGACY_KEY)).toBe(blob)
        relaunched.destroy()
      })
    })

    it('does not write one identity\'s queue, or delete its blob, when another unlocks mid-write', async () => {
      let owner = 'owner-pubkey-a'
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const slow: OfflineQueueSealer = {
        ...sealer,
        open: async blob => { await gate; return sealer.open(blob) },
      }
      const shared = new OfflineQueue({ sealer: slow, identity: () => owner })
      const keyA = offlineQueueStorageKey('owner-pubkey-a')
      const keyB = offlineQueueStorageKey('owner-pubkey-b')
      const aBlob = await sealer.seal(JSON.stringify([{
        id: 'a-earlier-op', type: 'note:create', path: '/notes', method: 'POST', body: null,
        queuedAt: '2026-11-01T00:00:00.000Z', attempts: 0, lastError: null,
      }]))
      localStorage.setItem(keyA, aBlob)

      // A's write is still opening A's earlier blob when B unlocks.
      const aWrite = shared.enqueue('/notes', 'POST', '{}').catch((err: unknown) => err)
      await vi.waitFor(() => expect(shared.pendingCount).toBe(1))
      owner = 'owner-pubkey-b'
      expect(shared.unreadable).toBeNull() // reading it rebinds the queue to B
      release()
      expect(await aWrite).toBeInstanceOf(OfflineQueueStorageError)

      // B's queue is its own, and A's persisted blob is exactly as it was.
      expect(shared.getQueue()).toEqual([])
      expect(localStorage.getItem(keyA)).toBe(aBlob)
      expect(localStorage.getItem(keyB)).toBeNull()
      shared.destroy()
    })

    it('removes storage once the last operation is replayed', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })))
      await queue.enqueue('/notes', 'POST', '{}')
      await queue.replay(async () => ({}))
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
      vi.unstubAllGlobals()
    })

    it('replay opens the persisted queue first, so a restart replays it', async () => {
      await queue.enqueue('/notes', 'POST', '{}')
      queue.destroy()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })))
      const restarted = new OfflineQueue({ sealer, identity: () => OWNER })
      const result = await restarted.replay(async () => ({}))
      expect(result).toEqual({ succeeded: 1, failed: 0, remaining: 0 })
      vi.unstubAllGlobals()
      restarted.destroy()
    })

    it('keeps each device identity\'s queue under its own storage key', async () => {
      let owner = 'owner-pubkey-a'
      const shared = new OfflineQueue({ sealer, identity: () => owner })
      const aId = await shared.enqueue('/notes', 'POST', '{}')
      expect(shared.getQueue().map(op => op.id)).toEqual([aId])

      // Another identity unlocks in the same webview: A's operations are not
      // carried over, and A's blob is never opened under B's key.
      owner = 'owner-pubkey-b'
      sealer.failOpen = true // opening A's blob would fail, as it does under B's key
      await shared.hydrate()
      expect(shared.getQueue()).toEqual([])
      expect(shared.unreadable).toBeNull()
      const bId = await shared.enqueue('/notes', 'POST', '{}')
      expect(shared.getQueue().map(op => op.id)).toEqual([bId])
      sealer.failOpen = false

      owner = 'owner-pubkey-a'
      await shared.hydrate()
      expect(shared.getQueue().map(op => op.id)).toEqual([aId])
      shared.destroy()
    })

    describe('a write belongs to the identity that made it (#4296)', () => {
      const A = 'owner-pubkey-a'
      const B = 'owner-pubkey-b'
      let unlocked: string | null
      let shared: OfflineQueue
      const fetchMock = vi.fn<typeof fetch>()

      beforeEach(() => {
        unlocked = A
        shared = new OfflineQueue({ sealer, identity: () => unlocked })
        fetchMock.mockReset().mockImplementation(async () => new Response(null, { status: 200 }))
        vi.stubGlobal('fetch', fetchMock)
      })

      afterEach(() => {
        shared.destroy()
        vi.unstubAllGlobals()
      })

      const savedFor = async (owner: string) => {
        const blob = localStorage.getItem(offlineQueueStorageKey(owner))
        return blob === null ? null : (JSON.parse(await sealer.open(blob)) as Array<{ id: string }>).map(op => op.id)
      }

      it('is not queued for another identity that unlocked before it failed', async () => {
        const author = shared.author()
        unlocked = B
        await expect(shared.enqueue('/notes', 'POST', '{}', author)).rejects.toBeInstanceOf(OfflineQueueStorageError)
        expect(shared.getQueue()).toEqual([])
        expect(await savedFor(A)).toBeNull()
        expect(await savedFor(B)).toBeNull()
      })

      it('is not queued if nobody had unlocked when it was sent', async () => {
        unlocked = null
        const author = shared.author()
        unlocked = A
        await expect(shared.enqueue('/notes', 'POST', '{}', author)).rejects.toBeInstanceOf(OfflineQueueStorageError)
        expect(shared.pendingCount).toBe(0)
      })

      it('is signed for its author', async () => {
        await shared.enqueue('/notes', 'POST', '{}')
        const sign = vi.fn(async () => ({}))
        await shared.replay(sign)
        expect(sign).toHaveBeenCalledWith('POST', '/notes', A)
      })

      it.each([['another identity unlocks', B], ['the key locks', null]])('is not sent when %s while it is being signed', async (_what, next) => {
        const id = await shared.enqueue('/notes', 'POST', '{}')
        await shared.replay(async () => { unlocked = next; return {} })
        expect(fetchMock).not.toHaveBeenCalled()
        expect(await savedFor(A)).toEqual([id])
        expect(await savedFor(B)).toBeNull()
      })

      it('is not sent when another identity unlocks during the pass, and neither queue is mixed into the other', async () => {
        await shared.enqueue('/notes', 'POST', '{}')
        const second = await shared.enqueue('/messages', 'POST', '{}')
        fetchMock.mockImplementationOnce(async () => new Response(null, { status: 200 }))
        fetchMock.mockImplementationOnce(async () => { unlocked = B; return new Response(null, { status: 409 }) })
        await shared.enqueue('/reports', 'POST', '{}')

        await shared.replay(async () => ({}))

        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(shared.getQueue()).toEqual([])
        expect(await savedFor(B)).toBeNull()
        expect(await savedFor(A)).toHaveLength(2)
        expect((await savedFor(A))![0]).toBe(second)
      })

      it('is not sent while the key is locked', async () => {
        await shared.enqueue('/notes', 'POST', '{}')
        unlocked = null
        expect(await shared.replay(async () => ({}))).toEqual({ succeeded: 0, failed: 0, remaining: 1 })
        expect(fetchMock).not.toHaveBeenCalled()
      })

      it('is not sealed under the key of an identity that unlocked while it was being saved', async () => {
        const slow = new OfflineQueue({
          sealer: { ...sealer, seal: async json => { const blob = await sealer.seal(json); unlocked = B; return blob } },
          identity: () => unlocked,
        })
        await expect(slow.enqueue('/notes', 'POST', '{}')).rejects.toBeInstanceOf(OfflineQueueStorageError)
        expect(await savedFor(A)).toBeNull()
        slow.destroy()
      })
    })

    it('refuses to queue a write while no device identity has unlocked', async () => {
      const locked = new OfflineQueue({ sealer, identity: () => null })
      await expect(locked.enqueue('/notes', 'POST', '{}')).rejects.toThrow(/seal the offline queue/)
      expect(locked.pendingCount).toBe(0)
      locked.destroy()
    })

    it('handles empty localStorage', async () => {
      const q2 = new OfflineQueue({ sealer, identity: () => OWNER })
      expect(q2.hydrated).toBe(true)
      expect(q2.pendingCount).toBe(0)
      q2.destroy()
    })
  })
})

describe('classifyOperation', () => {
  it('classifies note:create', async () => {
    expect(classifyOperation('/notes', 'POST')).toBe('note:create')
  })

  it('classifies note:update', async () => {
    expect(classifyOperation('/notes/123', 'PATCH')).toBe('note:update')
  })

  it('classifies message:send', async () => {
    expect(classifyOperation('/messages', 'POST')).toBe('message:send')
  })

  it('classifies shift:toggle from shifts path', async () => {
    expect(classifyOperation('/shifts/my-status', 'PATCH')).toBe('shift:toggle')
  })

  it('classifies shift:toggle from availability path', async () => {
    expect(classifyOperation('/availability', 'PATCH')).toBe('shift:toggle')
  })

  it('classifies availability:update', async () => {
    expect(classifyOperation('/availability', 'PATCH')).toBe('shift:toggle')
  })

  it('classifies conversation:claim', async () => {
    expect(classifyOperation('/claim', 'POST')).toBe('conversation:claim')
  })

  it('classifies conversation:update', async () => {
    expect(classifyOperation('/conversations/123', 'PATCH')).toBe('conversation:update')
  })

  it('classifies report:create', async () => {
    expect(classifyOperation('/reports', 'POST')).toBe('report:create')
  })

  it('classifies report:message', async () => {
    expect(classifyOperation('/reports/123/messages', 'POST')).toBe('report:message')
  })

  it('classifies ban:add', async () => {
    expect(classifyOperation('/bans', 'POST')).toBe('ban:add')
  })

  it('classifies ban:remove', async () => {
    expect(classifyOperation('/bans/123', 'DELETE')).toBe('ban:remove')
  })

  it('falls back to generic:write', async () => {
    expect(classifyOperation('/unknown', 'POST')).toBe('generic:write')
  })

  it('does not classify report:create for report messages path', async () => {
    expect(classifyOperation('/reports/123/messages', 'POST')).toBe('report:message')
  })
})

describe('isQueueableMethod', () => {
  it('returns true for POST', async () => {
    expect(isQueueableMethod('POST')).toBe(true)
  })

  it('returns true for PUT', async () => {
    expect(isQueueableMethod('PUT')).toBe(true)
  })

  it('returns true for PATCH', async () => {
    expect(isQueueableMethod('PATCH')).toBe(true)
  })

  it('returns true for DELETE', async () => {
    expect(isQueueableMethod('DELETE')).toBe(true)
  })

  it('returns false for GET', async () => {
    expect(isQueueableMethod('GET')).toBe(false)
  })

  it('returns false for HEAD', async () => {
    expect(isQueueableMethod('HEAD')).toBe(false)
  })

  it('is case-insensitive', async () => {
    expect(isQueueableMethod('post')).toBe(true)
    expect(isQueueableMethod('get')).toBe(false)
  })
})

describe('isNetworkError', () => {
  it('returns true for TypeError with fetch message', async () => {
    expect(isNetworkError(new TypeError('fetch failed'))).toBe(true)
  })

  it('returns true for TypeError with network message', async () => {
    expect(isNetworkError(new TypeError('network error'))).toBe(true)
  })

  it('returns true for TypeError with Failed to fetch', async () => {
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true)
  })

  it('returns false for AbortError', async () => {
    expect(isNetworkError(new DOMException('Aborted', 'AbortError'))).toBe(false)
  })

  it('returns true when navigator is offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })
    expect(isNetworkError(new Error('something'))).toBe(true)
    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('returns false for random errors when online', async () => {
    expect(isNetworkError(new Error('random'))).toBe(false)
  })

  it('returns false for non-Error objects when online', async () => {
    expect(isNetworkError('string error')).toBe(false)
    expect(isNetworkError(42)).toBe(false)
    expect(isNetworkError(null)).toBe(false)
  })
})
