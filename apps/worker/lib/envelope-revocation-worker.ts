/**
 * Envelope revocation worker — processes queued envelope revocation jobs.
 *
 * Each job removes a departed user's HPKE-wrapped key entries from
 * note/reply/message envelope arrays. Nothing is re-sealed or rewrapped: this
 * revokes future access through the server and cannot invalidate a wrap the
 * user already copied.
 */
import { ENVELOPE_REVOCATION_BATCH, type ErasureService } from '../services/erasure'
import { createLogger } from './logger'
import { trackWorkerTick, WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'

const logger = createLogger('lib.envelope-revocation')

/** Check interval: every 60 seconds */
const CHECK_INTERVAL_MS = WORKER_TICK_INTERVAL_MS['envelope-revocation']

let intervalId: ReturnType<typeof setInterval> | null = null

interface EnvelopeRevocationWorkerOpts {
  erasureService: Pick<ErasureService, 'claimEnvelopeRevocationJob' | 'processEnvelopeRevocationJob'>
}

/**
 * One tick: up to a batch of queued jobs, each claimed immediately before it runs
 * (`claimEnvelopeRevocationJob`), so another instance's tick takes different jobs
 * and a claim only has to outlast the one job it covers (#4207).
 */
export function envelopeRevocationTick(opts: EnvelopeRevocationWorkerOpts): Promise<void> {
  return trackWorkerTick('envelope-revocation', async () => {
    for (let taken = 0; taken < ENVELOPE_REVOCATION_BATCH; taken++) {
      const job = await opts.erasureService.claimEnvelopeRevocationJob()
      if (!job) return

      try {
        await opts.erasureService.processEnvelopeRevocationJob(job.id)
        logger.info('Envelope revocation job complete', {
          jobId: job.id,
          userId: job.userId,
          hubId: job.hubId,
        })
      } catch (err) {
        logger.error('Envelope revocation job failed', {
          jobId: job.id,
          attempts: job.attempts,
          error: err,
        })
      }
    }
  })
}

export function startEnvelopeRevocationWorker(opts: EnvelopeRevocationWorkerOpts): void {
  if (intervalId) return

  logger.info('Started envelope revocation worker')

  const check = () =>
    envelopeRevocationTick(opts).catch((err) => {
      logger.error('Envelope revocation worker check failed', { error: err })
    })

  check()

  intervalId = setInterval(check, CHECK_INTERVAL_MS)
}

export function stopEnvelopeRevocationWorker(): void {
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
    logger.info('Stopped envelope revocation worker')
  }
}
