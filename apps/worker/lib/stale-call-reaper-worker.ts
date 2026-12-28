/**
 * Stale call reaper — periodically archives `active_calls` rows that have passed
 * their staleness TTL (ringing > 3 min, in-progress > 2 hours) into `call_records`,
 * across EVERY hub, regardless of whether any hub's dashboard has been opened
 * recently. It also settles in-progress calls whose provider says they have ended
 * although the final status callback never arrived, so their volunteers are
 * ringable again within minutes rather than at the TTL (#3510).
 *
 * `CallsService.getActiveCalls(hubId)` already does this lazily, as a side effect of
 * being called for a specific hub. A hub nobody has an open dashboard for — or whose
 * telephony provider stopped sending status callbacks — would otherwise accumulate
 * `active_calls` and `call_tokens` rows indefinitely. Routing itself does not get stuck
 * on these rows (`CallsService.getBusyPubkeys` applies its own TTL filter at query
 * time), but the operator-facing presence view for that hub is only ever as fresh as
 * its last read, and the rows themselves are a real resource leak. This worker runs
 * the same archive on a fixed schedule so it never depends on a read happening (#1136).
 */
import type { CallsService } from '../services/calls'
import type { TelephonyAdapterForHub } from '../services/provider-recordings'
import { createLogger } from './logger'
import { trackWorkerTick, WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'

const logger = createLogger('lib.stale-call-reaper')

/**
 * Check interval: every 2 minutes — tighter than the 3-minute ringing TTL so a
 * ringing call that nobody answered is reaped within one interval of going stale.
 */
const CHECK_INTERVAL_MS = WORKER_TICK_INTERVAL_MS['stale-call-reaper']

let intervalId: ReturnType<typeof setInterval> | null = null

export function startStaleCallReaperWorker(
  callsService: CallsService,
  resolveTelephony: TelephonyAdapterForHub,
): void {
  if (intervalId) return

  logger.info('Started stale call reaper worker')

  const check = () =>
    trackWorkerTick('stale-call-reaper', async () => {
      const reaped = await callsService.reapStaleCalls()
      if (reaped > 0) {
        logger.info('Reaped stale call(s)', { count: reaped })
      }
      await callsService.purgeExpiredCallHubs()
      // After the reap, so a call past the TTL is archived without a provider lookup.
      const reconciled = await callsService.reconcileInProgressCalls(resolveTelephony)
      if (reconciled.settled > 0) {
        logger.info('Settled in-progress call(s) the provider reports ended', { ...reconciled })
      }
    }).catch((err) => {
      logger.error('Stale call reap failed', { error: err })
    })

  check()

  intervalId = setInterval(check, CHECK_INTERVAL_MS)
}

export function stopStaleCallReaperWorker(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
    logger.info('Stopped stale call reaper worker')
  }
}
