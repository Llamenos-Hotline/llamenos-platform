import { describe, it, expect, vi } from 'vitest'
import {
  cleanupSignalQueue,
  drainSignalQueue,
  startSignalQueueDrainWorker,
  stopSignalQueueDrainWorker,
} from '../../lib/signal-queue-drain-worker'
import {
  parseSignalQueueRetentionDays,
  SIGNAL_QUEUE_CLEANUP_INTERVAL_MS,
} from '../../messaging/signal/queue'
import type { SignalMessageQueue } from '../../messaging/signal/queue'
import type { MessagingAdapter, SendResult } from '../../messaging/adapter'
import { SUPPRESSED_SEND_ERROR } from '../../messaging/suppression-guard'

interface FakeRow {
  id: string
  hubId: string
  conversationId: string
  recipientIdentifier: string
  body: string
  mediaUrl: string | null
  mediaType: string | null
  retryCount: number
  status: 'pending' | 'processing' | 'sent' | 'failed' | 'dead'
  lastError: string | null
}

/**
 * In-memory stand-in for SignalMessageQueue, replicating just the state
 * machine drainSignalQueue depends on (claim -> markSent/markFailed, with
 * markFailed's own retry-count-driven dead-letter transition) without a
 * real Postgres connection — mirrors how routes/signal.ts's own tests mock
 * the whole class (signal-route.test.ts).
 */
function createFakeQueue(maxRetries: number) {
  const rows = new Map<string, FakeRow>()

  function seedPending(row: Omit<FakeRow, 'status' | 'lastError'>) {
    rows.set(row.id, { ...row, status: 'pending', lastError: null })
  }

  const queue = {
    claimBatch: vi.fn(async (batchSize: number) => {
      const claimed: FakeRow[] = []
      for (const row of rows.values()) {
        if (row.status !== 'pending') continue
        row.status = 'processing'
        claimed.push(row)
        if (claimed.length >= batchSize) break
      }
      return claimed.map(({ id, hubId, conversationId, recipientIdentifier, body, mediaUrl, mediaType, retryCount }) => ({
        id,
        hubId,
        conversationId,
        recipientIdentifier,
        body,
        mediaUrl,
        mediaType,
        retryCount,
      }))
    }),
    markSent: vi.fn(async (id: string, externalId?: string) => {
      const row = rows.get(id)!
      row.status = 'sent'
      void externalId
    }),
    markFailed: vi.fn(async (id: string, error: string, currentRetryCount: number) => {
      const row = rows.get(id)!
      const nextRetryCount = currentRetryCount + 1
      row.retryCount = nextRetryCount
      row.lastError = error
      row.status = nextRetryCount >= maxRetries ? 'dead' : 'pending'
    }),
    markDead: vi.fn(async (id: string, error: string) => {
      const row = rows.get(id)!
      row.lastError = error
      row.status = 'dead'
    }),
    isRateLimited: vi.fn(async () => false),
  }

  return { queue, rows, seedPending }
}

function fakeAdapter(sendMessage: () => Promise<SendResult>): MessagingAdapter {
  return {
    channelType: 'signal',
    sendMessage,
    sendMediaMessage: vi.fn(async () => ({ success: true })),
    getChannelStatus: vi.fn(async () => ({ connected: true })),
  } as unknown as MessagingAdapter
}

describe('drainSignalQueue', () => {
  it('uses the documented queue retention default and rejects invalid configuration', () => {
    expect(parseSignalQueueRetentionDays()).toBe(30)
    expect(parseSignalQueueRetentionDays('14')).toBe(14)
    expect(() => parseSignalQueueRetentionDays('0')).toThrow(/SIGNAL_QUEUE_RETENTION_DAYS/)
    expect(() => parseSignalQueueRetentionDays('not-a-number')).toThrow(/SIGNAL_QUEUE_RETENTION_DAYS/)
  })

  it('returns 0 and does not resolve an adapter when the queue is empty', async () => {
    const { queue } = createFakeQueue(5)
    const resolveSignalAdapter = vi.fn(async () => fakeAdapter(async () => ({ success: true })))

    const claimed = await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter })

    expect(claimed).toBe(0)
    expect(resolveSignalAdapter).not.toHaveBeenCalled()
  })

  it('marks a successfully delivered message as sent', async () => {
    const { queue, rows, seedPending } = createFakeQueue(5)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: null, mediaType: null, retryCount: 0,
    })
    const adapter = fakeAdapter(async () => ({ success: true, externalId: 'ext-1' }))

    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter: async () => adapter })

    expect(rows.get('m1')!.status).toBe('sent')
    expect(queue.markSent).toHaveBeenCalledWith('m1', 'ext-1')
  })

  it('dead-letters a message the opt-out backstop refused, at once and without a retry (#2286)', async () => {
    const { queue, rows, seedPending } = createFakeQueue(5)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: null, mediaType: null, retryCount: 0,
    })
    const adapter = fakeAdapter(async () => ({ success: false, error: SUPPRESSED_SEND_ERROR, suppressed: true }))

    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter: async () => adapter })

    expect(rows.get('m1')!.status).toBe('dead')
    expect(rows.get('m1')!.lastError).toBe(SUPPRESSED_SEND_ERROR)
    expect(rows.get('m1')!.retryCount).toBe(0)
    expect(queue.markFailed).not.toHaveBeenCalled()
  })

  it('puts every claimed message back on the retry clock when no adapter is configured, without burning a real send', async () => {
    const { queue, rows, seedPending } = createFakeQueue(5)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: null, mediaType: null, retryCount: 0,
    })

    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter: async () => null })

    expect(rows.get('m1')!.status).toBe('pending')
    expect(rows.get('m1')!.retryCount).toBe(1)
  })

  /**
   * This is the issue's own acceptance criterion: "A drain loop calls
   * claimBatch() on a schedule, with the dead-letter transition the admin
   * UI already expects; a test asserts a pending row is retried and
   * eventually dead-lettered."
   */
  it('retries a transiently-failing message across multiple drain passes, then dead-letters it once retries are exhausted', async () => {
    const maxRetries = 3
    const { queue, rows, seedPending } = createFakeQueue(maxRetries)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: null, mediaType: null, retryCount: 0,
    })
    const adapter = fakeAdapter(async () => ({ success: false, error: 'provider-unreachable' }))
    const resolveSignalAdapter = async () => adapter

    // Pass 1: still pending, retried once.
    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter })
    expect(rows.get('m1')!.status).toBe('pending')
    expect(rows.get('m1')!.retryCount).toBe(1)

    // Pass 2: still pending, retried twice.
    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter })
    expect(rows.get('m1')!.status).toBe('pending')
    expect(rows.get('m1')!.retryCount).toBe(2)

    // Pass 3: retries exhausted — dead-lettered, exactly where the admin
    // dead-letter UI (routes/signal.ts) looks.
    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter })
    expect(rows.get('m1')!.status).toBe('dead')
    expect(rows.get('m1')!.retryCount).toBe(maxRetries)
    expect(rows.get('m1')!.lastError).toBe('provider-unreachable')
  })

  it('dead-letters a message that throws instead of returning a result', async () => {
    const { queue, rows, seedPending } = createFakeQueue(1)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: null, mediaType: null, retryCount: 0,
    })
    const adapter = fakeAdapter(async () => { throw new Error('network error') })

    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter: async () => adapter })

    expect(rows.get('m1')!.status).toBe('dead')
    expect(rows.get('m1')!.lastError).toBe('send-failed')
  })

  it('skips sending and reschedules when the recipient is rate limited', async () => {
    const { queue, rows, seedPending } = createFakeQueue(5)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: null, mediaType: null, retryCount: 0,
    })
    queue.isRateLimited.mockResolvedValueOnce(true)
    const sendMessage = vi.fn(async () => ({ success: true }) as SendResult)
    const adapter = fakeAdapter(sendMessage)

    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter: async () => adapter })

    expect(sendMessage).not.toHaveBeenCalled()
    expect(rows.get('m1')!.status).toBe('pending')
  })

  it('sends media messages via sendMediaMessage when mediaUrl is present', async () => {
    const { queue, rows, seedPending } = createFakeQueue(5)
    seedPending({
      id: 'm1', hubId: 'hub-1', conversationId: 'conv-1',
      recipientIdentifier: '+15550001', body: 'hi', mediaUrl: 'https://example.test/img.jpg', mediaType: 'image/jpeg', retryCount: 0,
    })
    const sendMediaMessage = vi.fn(async () => ({ success: true, externalId: 'ext-2' }))
    const adapter = {
      channelType: 'signal',
      sendMessage: vi.fn(async () => ({ success: true })),
      sendMediaMessage,
      getChannelStatus: vi.fn(async () => ({ connected: true })),
    } as unknown as MessagingAdapter

    await drainSignalQueue({ queue: queue as unknown as SignalMessageQueue, resolveSignalAdapter: async () => adapter })

    expect(sendMediaMessage).toHaveBeenCalledWith(expect.objectContaining({
      mediaUrl: 'https://example.test/img.jpg',
      mediaType: 'image/jpeg',
    }))
    expect(rows.get('m1')!.status).toBe('sent')
    expect(queue.markSent).toHaveBeenCalledWith('m1', 'ext-2')
  })

  it('runs the configured retention cleanup on its daily timer', async () => {
    vi.useFakeTimers()
    const queue = {
      claimBatch: vi.fn(async () => []),
      cleanup: vi.fn(async () => 0),
    }
    const opts = {
      queue: queue as unknown as SignalMessageQueue,
      resolveSignalAdapter: async () => null,
      retentionDays: 12,
    }

    try {
      startSignalQueueDrainWorker(opts)
      expect(queue.cleanup).toHaveBeenCalledWith(12)

      await vi.advanceTimersByTimeAsync(SIGNAL_QUEUE_CLEANUP_INTERVAL_MS)
      expect(queue.cleanup).toHaveBeenCalledTimes(2)
    } finally {
      stopSignalQueueDrainWorker()
      vi.useRealTimers()
    }
  })

  it('passes the configured retention period to cleanup', async () => {
    const cleanup = vi.fn(async () => 2)
    const queue = { cleanup } as unknown as SignalMessageQueue

    await expect(cleanupSignalQueue({
      queue,
      resolveSignalAdapter: async () => null,
      retentionDays: 18,
    })).resolves.toBe(2)
    expect(cleanup).toHaveBeenCalledWith(18)
  })
})
