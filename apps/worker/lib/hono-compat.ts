import type { Context } from 'hono'
import { createLogger } from './logger'
import { recordBackgroundTaskFailure } from '../routes/metrics'

const logger = createLogger('background-task')

/**
 * Fire-and-forget a background task.
 *
 * Uses `c.executionCtx.waitUntil()` when available (Cloudflare Workers)
 * and falls back to a detached promise on Bun/Node.
 *
 * The caller has already answered by the time the task runs, so a rejection has
 * nobody to throw to. It is logged at error level and counted
 * (`llamenos_background_task_failures_total`, read by `BackgroundTaskFailing`) on
 * BOTH paths: a throw inside the ring task, call-recording processing or voicemail
 * processing must not vanish.
 */
export function backgroundTask(c: Context, task: Promise<unknown>): void {
  const guarded = task.catch((err: unknown) => {
    logger.error('Background task failed', err)
    recordBackgroundTaskFailure()
  })
  try {
    c.executionCtx.waitUntil(guarded)
  } catch {
    // Bun/Node — no ExecutionContext. `guarded` already handles its own
    // rejection, so the detached promise cannot become an unhandled one.
  }
}
