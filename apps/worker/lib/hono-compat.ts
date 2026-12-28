import type { Context } from 'hono'
import { createLogger } from './logger'
import { recordBackgroundTaskFailure } from '../routes/metrics'

const logger = createLogger('background-task')

/**
 * What may be logged about a failed task. The task is arbitrary (call recording,
 * voicemail, ringing), so its error can be a database error whose message embeds the
 * query's `params:` (sealed call content, numbers). Only the error class and the
 * message up to any `params:` marker, bounded, are kept.
 */
function safeFailure(err: unknown): { errorName: string; errorMessage: string } {
  if (!(err instanceof Error)) return { errorName: 'NonError', errorMessage: '' }
  return { errorName: err.name, errorMessage: err.message.split(/\bparams:/)[0].slice(0, 300) }
}

/**
 * Fire-and-forget a background task.
 *
 * Uses `c.executionCtx.waitUntil()` when available (Cloudflare Workers)
 * and falls back to a detached promise on Bun/Node.
 *
 * The caller has already answered by the time the task runs, so a rejection has
 * nobody to throw to. It is logged at error level and counted
 * (`llamenos_background_task_failures_total`, read by `BackgroundTaskFailing`) on
 * BOTH paths: a rejection escaping call-recording or voicemail processing must not
 * vanish. The ring task handles its own faults and records `ring-error` instead.
 */
export function backgroundTask(c: Context, task: Promise<unknown>): void {
  const guarded = task.catch((err: unknown) => {
    logger.error('Background task failed', safeFailure(err))
    recordBackgroundTaskFailure()
  })
  try {
    c.executionCtx.waitUntil(guarded)
  } catch {
    // Bun/Node — no ExecutionContext. `guarded` already handles its own
    // rejection, so the detached promise cannot become an unhandled one.
  }
}
