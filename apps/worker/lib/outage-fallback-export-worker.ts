/**
 * Outage-fallback export worker — keeps the static documents a provider plays
 * while the app is down in step with each hub's enabled IVR languages (#2170).
 *
 * The documents are read by a host that does not run this app, so they have to
 * be written ahead of any outage and kept current. See `OutageFallbackService`.
 */
import type { OutageFallbackService } from '../services/outage-fallback'
import { createLogger } from './logger'
import { trackWorkerTick, WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'

const logger = createLogger('lib.outage-fallback-export')

const INTERVAL_MS = WORKER_TICK_INTERVAL_MS['outage-fallback-export']

let intervalId: ReturnType<typeof setInterval> | null = null

export async function runOutageFallbackExport(service: OutageFallbackService): Promise<void> {
  const result = await service.exportAll()
  if (result.written.length > 0 || result.removed.length > 0) {
    logger.info('Outage fallback documents exported', {
      written: result.written.length,
      removed: result.removed.length,
      unchanged: result.unchanged.length,
    })
  }
}

export function startOutageFallbackExportWorker(service: OutageFallbackService): void {
  if (intervalId) return

  if (!service.enabled) {
    logger.warn(
      'OUTAGE_EXPORT_DIR is not set — no outage fallback documents are exported, so a caller hears the provider\'s ' +
      'generic error while this server is down',
    )
  }
  logger.info('Started outage fallback export worker')

  const run = () =>
    trackWorkerTick('outage-fallback-export', () => runOutageFallbackExport(service)).catch((err) => {
      logger.error('Outage fallback export failed', { error: err })
    })

  run()
  intervalId = setInterval(run, INTERVAL_MS)
}

export function stopOutageFallbackExportWorker(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
    logger.info('Stopped outage fallback export worker')
  }
}
