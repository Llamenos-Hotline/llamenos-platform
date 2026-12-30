/**
 * Erasure expiry worker — polls for pending erasure (user-scope) and hub
 * shred (hub-scope) requests that have passed their execute_at deadline and
 * executes them. The deadline is compared with the DATABASE clock, so a
 * worker whose wall clock is ahead can never execute a request early.
 *
 * Failure visibility (#2323) is split across two layers, and neither is
 * evaluated here:
 *  - L2: every tick runs inside `IncidentService.runWorkerTick`, so three
 *    consecutive ticks that throw (the poll itself failing — previously a log
 *    line and nothing else) raise `erasure-deadline` / `worker_failing`.
 *  - L1: requests left unfinished past their deadline are counted by the
 *    `erasure-deadline` check (`erasureDeadlineCheck`, services/erasure.ts),
 *    which the SEPARATE `incident-checks` worker runs. It must never be run
 *    from this module: a check inside the worker it measures cannot report
 *    this worker being stopped (asserted in erasure-deadline.test.ts).
 */
import type { ErasureService } from '../services/erasure'
import type { AuditService } from '../services/audit'
import type { HubShredService } from '../services/hub-shred'
import type { ProviderMediaEraser } from '../services/provider-recordings'
import type { IncidentService } from '../services/incidents'
import { describeFailure, ErasureStageError, failureDetail, stageFailure } from '../services/erasure-failure'
import { getConnectionManager } from './ws-manager'
import { createLogger } from './logger'
import { trackWorkerTick, WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'

const logger = createLogger('lib.erasure-expiry')

/** Check interval: every 5 minutes */
const CHECK_INTERVAL_MS = WORKER_TICK_INTERVAL_MS['erasure-expiry']

let intervalId: ReturnType<typeof setInterval> | null = null

interface ErasureExpiryWorkerOpts {
  erasureService: ErasureService
  auditService: AuditService
  /**
   * Executes hub-scope (crypto-shred) requests. REQUIRED — it was optional,
   * and `src/server/index.ts` never passed it, so every hub marked for shred
   * hit the `if (!opts.hubShred) return` below and stayed readable forever
   * while the request sat pending past its deadline (#1566). There is no
   * caller that wants this worker without a shred executor: a hub-scope
   * request it cannot execute is a privacy promise it cannot keep.
   */
  hubShred: HubShredService
  /**
   * Deletes the hub's provider-held recordings before the shred (#2297): the
   * shred deletes the hub's provider credentials, after which nothing could.
   */
  providerMedia: ProviderMediaEraser
  /**
   * The L2 worker-failure hook only — deliberately not the whole service, so
   * this worker has no way to run the incident checks that measure it.
   */
  incidents: Pick<IncidentService, 'runWorkerTick'>
}

type ExpiredRequest = Awaited<ReturnType<ErasureService['getExpiredPendingRequests']>>[number]

/**
 * Claim and execute one expired request. Throws on execution failure (the
 * caller marks the request failed); returns silently when another worker won
 * the CAS claim.
 */
export async function processExpiredRequest(
  request: ExpiredRequest,
  opts: Omit<ErasureExpiryWorkerOpts, 'incidents'>,
): Promise<void> {
  if (request.scope === 'hub' || request.userId === null) {
    // Hub-scoped requests are crypto-shreds, not person erasures: they have
    // no userId and a different executor.
    if (request.scope !== 'hub' || !request.hubId) return

    // IMP-2: CAS claim — skip if another worker already claimed it
    const claimed = await opts.erasureService.markExecuting(request.id)
    if (!claimed) return

    // A co-approved force override already carries the second pair of eyes;
    // anything else must respect platform retention floors. A refusal throws
    // (marking the request failed, with an audit entry saying which floor) and
    // leaves the hub shred_pending — a refused shred is never reported as shredded.
    if (!request.emergencyOverride) {
      const block = await opts.erasureService.hubShredRetentionBlock(request.hubId)
      if (block) {
        const message = `Hub shred refused by retention floor: ${block}`
        throw new ErasureStageError(stageFailure('retention-floor', 'retention-floor', message, { floor: block }), new Error(message))
      }
    }

    await opts.hubShred.execute(request.hubId, 'system', opts.auditService, opts.providerMedia, {
      emergencyOverride: request.emergencyOverride === true,
      request: { id: request.id, attempt: request.attempts + 1 },
    })
    try {
      await opts.erasureService.markCompleted(request.id)
    } catch (err) {
      // The shred has committed: whatever stops the request being recorded as
      // done, the report must not say the hub is unchanged.
      throw new ErasureStageError(
        stageFailure('record', 'statement-failed', failureDetail(err), { dataChanged: true }),
        err,
      )
    }

    logger.info('Hub shred executed', { requestId: request.id, hubId: request.hubId })
    return
  }

  // IMP-2: CAS claim — skip if another worker already claimed it
  const claimed = await opts.erasureService.markExecuting(request.id)
  if (!claimed) return

  const userId = request.userId

  const { envelopeRevocationJobIds } =
    await opts.erasureService.executeErasure(
      userId,
      'system',
      request.justification ?? 'Self-service erasure delay expired',
      opts.auditService,
      'anonymize',
      { id: request.id, attempt: request.attempts + 1 },
    )

  // The erasure has committed and the request is `completed`: a device that
  // cannot be told to wipe is logged, never allowed to fail the request.
  try {
    const wsManager = getConnectionManager()
    if (wsManager) {
      wsManager.sendSignedWipeToUser(userId, {
        type: 'device:wipe',
        targetUserId: userId,
        reason: 'user-erasure',
        timestamp: new Date().toISOString(),
      })
      wsManager.terminateUser(userId)
    }
  } catch (err) {
    logger.error('Erasure executed, but the account\'s devices could not be told to wipe', { requestId: request.id, error: err })
  }

  logger.info('Erasure executed', {
    requestId: request.id,
    userId: request.userId,
    envelopeRevocationJobs: envelopeRevocationJobIds.length,
  })
}

/**
 * One erasure-expiry tick. Throws when the poll (or marking a request failed)
 * throws, after `runWorkerTick` has counted it; per-request execution failures
 * are caught and marked `failed` without failing the tick.
 */
export function erasureExpiryTick(opts: ErasureExpiryWorkerOpts): Promise<void> {
  return trackWorkerTick('erasure-expiry', () =>
    opts.incidents.runWorkerTick('erasure-expiry', 'erasure-deadline', async () => {
      const expired = await opts.erasureService.getExpiredPendingRequests()
      if (expired.length === 0) return

      logger.info('Processing expired erasure requests', {
        count: expired.length,
      })

      for (const request of expired) {
        try {
          await processExpiredRequest(request, opts)
        } catch (err) {
          logger.error('Erasure execution failed', {
            requestId: request.id,
            error: err,
          })
          // Reported on its own transaction, after the rollback, with the stage
          // and reason; the request links to the entry (#3669).
          await opts.erasureService.markFailed(
            request.id,
            describeFailure(err, request.scope === 'hub' ? 'unknown' : 'erase-account'),
            opts.auditService,
          )
        }
      }
    }),
  )
}

export function startErasureExpiryWorker(opts: ErasureExpiryWorkerOpts): void {
  if (intervalId) return

  logger.info('Started erasure expiry worker')

  const check = () =>
    erasureExpiryTick(opts).catch((err) => {
      logger.error('Erasure expiry check failed', { error: err })
    })

  check()

  intervalId = setInterval(check, CHECK_INTERVAL_MS)
}

export function stopErasureExpiryWorker(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
    logger.info('Stopped erasure expiry worker')
  }
}
