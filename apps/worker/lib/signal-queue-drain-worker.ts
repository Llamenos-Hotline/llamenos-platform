/**
 * Signal retry queue drain worker.
 *
 * SignalMessageQueue.claimBatch() (apps/worker/messaging/signal/queue.ts)
 * claims a batch of pending messages for delivery, but nothing ever called
 * it — a repo-wide grep returned only the definition. Messages enqueued
 * after a transient send failure sat at status='pending' forever: never
 * retried, never dead-lettered, never surfaced in the admin dead-letter UI
 * (which only shows rows already transitioned to 'dead'). See issue #1127.
 *
 * This worker drains the queue on an interval: claim a batch, resolve the
 * Signal adapter, attempt delivery, and record the outcome via the queue's
 * own markSent/markFailed — markFailed already implements the exponential
 * backoff + dead-letter transition after maxRetries, this worker only has
 * to call it.
 */
import type { Database } from '../db'
import type { MessagingAdapter } from '../messaging/adapter'
import {
  DEFAULT_SIGNAL_QUEUE_RETENTION_DAYS,
  SIGNAL_QUEUE_CLEANUP_INTERVAL_MS,
  SignalMessageQueue,
} from '../messaging/signal/queue'
import { createLogger } from './logger'
import { trackWorkerTick, WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'

const logger = createLogger('lib.signal-queue-drain')

/** Drain every 30 seconds — matches the queue's base retry backoff. */
export const DRAIN_INTERVAL_MS = WORKER_TICK_INTERVAL_MS['signal-queue-drain']

const BATCH_SIZE = 10

/** Resolves the currently configured Signal adapter, or null if unconfigured. */
export type SignalAdapterResolver = () => Promise<MessagingAdapter | null>

export interface SignalQueueDrainWorkerOpts {
  queue: SignalMessageQueue
  resolveSignalAdapter: SignalAdapterResolver
  retentionDays?: number
}

/** Convenience for the scheduler — builds the queue from a Database handle. */
export function createSignalQueueDrainOpts(
  db: Database,
  resolveSignalAdapter: SignalAdapterResolver,
  hmacSecret: string,
  serverKek: string,
  retentionDays: number = DEFAULT_SIGNAL_QUEUE_RETENTION_DAYS,
): SignalQueueDrainWorkerOpts {
  return { queue: new SignalMessageQueue(db, hmacSecret, serverKek), resolveSignalAdapter, retentionDays }
}

let intervalId: ReturnType<typeof setInterval> | null = null
let cleanupIntervalId: ReturnType<typeof setInterval> | null = null

/**
 * Drain one batch. Returns the number of messages claimed. Exported for
 * tests; the scheduler calls it through the worker below.
 */
export async function drainSignalQueue(opts: SignalQueueDrainWorkerOpts): Promise<number> {
  const batch = await opts.queue.claimBatch(BATCH_SIZE)
  if (batch.length === 0) return 0

  const adapter = await opts.resolveSignalAdapter()
  if (!adapter) {
    // No Signal provider configured right now — put every claimed message
    // back on the retry clock rather than burning a retry attempt against a
    // send that was never going to happen.
    logger.warn('Signal queue has pending messages but no adapter is configured', {
      count: batch.length,
    })
    for (const message of batch) {
      await opts.queue.markFailed(message.id, 'not-configured', message.retryCount)
    }
    return batch.length
  }

  for (const message of batch) {
    try {
      if (await opts.queue.isRateLimited(message.recipientIdentifier)) {
        await opts.queue.markFailed(message.id, 'rate-limited', message.retryCount)
        continue
      }

      const result = message.mediaUrl
        ? await adapter.sendMediaMessage({
            recipientIdentifier: message.recipientIdentifier,
            body: message.body,
            conversationId: message.conversationId,
            mediaUrl: message.mediaUrl,
            mediaType: message.mediaType ?? 'application/octet-stream',
          })
        : await adapter.sendMessage({
            recipientIdentifier: message.recipientIdentifier,
            body: message.body,
            conversationId: message.conversationId,
          })

      if (result.success) {
        await opts.queue.markSent(message.id, result.externalId)
      } else if (result.suppressed) {
        // The recipient opted out after this was queued: dead-letter it now
        // rather than retrying a send the backstop will refuse every time.
        await opts.queue.markDead(message.id, result.error ?? 'recipient-suppressed')
      } else {
        await opts.queue.markFailed(message.id, result.error ?? 'send-failed', message.retryCount)
      }
    } catch (err) {
      // Adapters answer a provider failure themselves; this is one of ours.
      logger.error('Signal queue send threw', { messageId: message.id, error: err instanceof Error ? err.name : typeof err })
      await opts.queue.markFailed(message.id, 'send-failed', message.retryCount)
    }
  }

  return batch.length
}

/** Remove completed/dead-letter rows beyond the configured retention window. */
export async function cleanupSignalQueue(opts: SignalQueueDrainWorkerOpts): Promise<number> {
  return opts.queue.cleanup(opts.retentionDays ?? DEFAULT_SIGNAL_QUEUE_RETENTION_DAYS)
}

export function startSignalQueueDrainWorker(opts: SignalQueueDrainWorkerOpts): void {
  if (intervalId) return

  logger.info('Started Signal queue drain worker')

  const run = () => {
    trackWorkerTick('signal-queue-drain', () => drainSignalQueue(opts)).catch((err) => {
      logger.error('Signal queue drain run failed', { error: err })
    })
  }

  const runCleanup = () => {
    cleanupSignalQueue(opts).catch((err) => {
      logger.error('Signal queue cleanup run failed', { error: err })
    })
  }

  run()
  intervalId = setInterval(run, DRAIN_INTERVAL_MS)
  runCleanup()
  cleanupIntervalId = setInterval(runCleanup, SIGNAL_QUEUE_CLEANUP_INTERVAL_MS)
}

export function stopSignalQueueDrainWorker(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
    logger.info('Stopped Signal queue drain worker')
  }
  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId)
    cleanupIntervalId = null
  }
}
