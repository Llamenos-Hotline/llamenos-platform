/**
 * Periodic cleanup worker — runs IdentityService.cleanup() and
 * TtlCleanupService.runCleanup() on an interval, plus the API rate-limit
 * fixed-window purge.
 *
 * All three were implemented, unit-tested, and documented as "intended to
 * be called from a scheduled worker" — but had no caller. `auth_nonces`
 * gets one row per authenticated API request with a 5-minute TTL that
 * nothing acted on, so the table (and its index) grew without bound on the
 * auth hot path from the moment the server first served a request. See
 * issue #1127.
 */
import type { IdentityService } from '../services/identity'
import type { SealedFilesService } from '../services/sealed-files'
import type { TtlCleanupService } from '../services/ttl-cleanup'
import type { RateLimitService } from '../services/rate-limits'
import type { UserNotificationsService } from '../services/user-notifications'
import { createLogger } from './logger'
import { trackWorkerTick, WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'

const logger = createLogger('lib.periodic-cleanup')

/**
 * Every 5 minutes — matches the shortest TTL being purged (auth nonces,
 * WebAuthn challenges both expire on a 5-minute window).
 */
export const CLEANUP_INTERVAL_MS = WORKER_TICK_INTERVAL_MS['periodic-cleanup']

export interface PeriodicCleanupWorkerOpts {
  identityService: IdentityService
  ttlCleanupService: TtlCleanupService
  rateLimitService: RateLimitService
  /** Collects stale uploads and finishes half-done file deletions (#3245). */
  sealedFilesService: Pick<SealedFilesService, 'collect'>
  /** Has the Signal notifier delete identifiers it could not delete at the time (#2137). */
  userNotifications: Pick<UserNotificationsService, 'retryUnregistrations'>
}

let intervalId: ReturnType<typeof setInterval> | null = null

/**
 * Run one cleanup pass. Each sub-cleanup is independent — a failure in one
 * (already wrapped in its own circuit breaker/retry inside the service)
 * must not skip the others. Exported for tests; the scheduler calls it
 * through the worker below.
 */
export async function runPeriodicCleanup(opts: PeriodicCleanupWorkerOpts): Promise<void> {
  try {
    const result = await opts.identityService.cleanup()
    logger.info('Identity cleanup pass complete', result)
  } catch (err) {
    logger.error('Identity cleanup pass failed', { error: err })
  }

  try {
    const result = await opts.ttlCleanupService.runCleanup()
    logger.info('Settings cleanup pass complete', {
      rateLimitEntriesDeleted: result.rateLimitEntriesDeleted,
      captchaChallengesDeleted: result.captchaChallengesDeleted,
    })
  } catch (err) {
    logger.error('Settings cleanup pass failed', { error: err })
  }

  try {
    const result = await opts.sealedFilesService.collect()
    if (result.stale + result.resumed + result.orphaned > 0) logger.info('Sealed file collection pass complete', result)
  } catch (err) {
    logger.error('Sealed file collection failed', { error: err })
  }

  try {
    const result = await opts.userNotifications.retryUnregistrations()
    if (result.unregistered + result.failed > 0) logger.info('Signal contact unregistration pass complete', result)
  } catch (err) {
    logger.error('Signal contact unregistration pass failed', { error: err })
  }

  try {
    await opts.rateLimitService.clearExpiredApiRateLimits()
  } catch (err) {
    logger.error('API rate limit purge failed', { error: err })
  }
}

export function startPeriodicCleanupWorker(opts: PeriodicCleanupWorkerOpts): void {
  if (intervalId) return

  logger.info('Started periodic cleanup worker')

  const run = () => {
    trackWorkerTick('periodic-cleanup', () => runPeriodicCleanup(opts)).catch((err) => {
      logger.error('Periodic cleanup run failed', { error: err })
    })
  }

  run()
  intervalId = setInterval(run, CLEANUP_INTERVAL_MS)
}

export function stopPeriodicCleanupWorker(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
    logger.info('Stopped periodic cleanup worker')
  }
}
