/**
 * TaskScheduler — periodic background task runner.
 *
 * Manages the blast delivery worker and scheduled blast poller.
 * Started at server boot; stopped on graceful shutdown.
 */
import type { Database } from '../db'
import type { BlastsService } from './blasts'
import type { SealedFilesService } from './sealed-files'
import type { TtlCleanupService } from './ttl-cleanup'
import type { RateLimitService } from './rate-limits'
import type { PlatformSettingsService } from './platform-settings'
import type { MessagingConfigService } from './messaging-config'
import {
  startBlastWorker,
  stopBlastWorker,
  type AdapterResolver,
  type BlastProgressCallback,
  type BlastStatusCallback,
} from '../lib/blast-delivery-worker'
import {
  startScheduledBlastPoller,
  stopScheduledBlastPoller,
} from '../lib/blast-scheduled-poller'
import {
  startRetentionPurgeWorker,
  stopRetentionPurgeWorker,
} from '../lib/retention-purge-worker'
import {
  startErasureExpiryWorker,
  stopErasureExpiryWorker,
} from '../lib/erasure-expiry-worker'
import {
  startEnvelopeRevocationWorker,
  stopEnvelopeRevocationWorker,
} from '../lib/envelope-revocation-worker'
import {
  startAuditChainVerifyWorker,
  stopAuditChainVerifyWorker,
} from '../lib/audit-chain-verify-worker'
import {
  startPeriodicCleanupWorker,
  stopPeriodicCleanupWorker,
} from '../lib/periodic-cleanup-worker'
import {
  startSignalQueueDrainWorker,
  stopSignalQueueDrainWorker,
  createSignalQueueDrainOpts,
} from '../lib/signal-queue-drain-worker'
import { DEFAULT_SIGNAL_QUEUE_RETENTION_DAYS } from '../messaging/signal/queue'
import {
  startStaleCallReaperWorker,
  stopStaleCallReaperWorker,
} from '../lib/stale-call-reaper-worker'
import {
  startProviderRecordingSweepWorker,
  stopProviderRecordingSweepWorker,
} from '../lib/provider-recording-sweep-worker'
import {
  startIncidentChecksWorker,
  stopIncidentChecksWorker,
} from '../lib/incident-checks-worker'
import {
  startIncidentCloserWorker,
  stopIncidentCloserWorker,
} from '../lib/incident-closer-worker'
import {
  startActiveShiftReaperWorker,
  stopActiveShiftReaperWorker,
} from '../lib/active-shift-reaper-worker'
import type { ProviderMediaEraser, TelephonyAdapterForHub } from './provider-recordings'
import type { IncidentNotifier, IncidentService } from './incidents'
import type { RetentionService } from './retention'
import type { ErasureService } from './erasure'
import type { AuditService } from './audit'
import type { IdentityService } from './identity'
import type { HubShredService } from './hub-shred'
import type { CallsService } from './calls'
import type { ActiveShiftsService } from './active-shifts'
import type { UserNotificationsService } from './user-notifications'
import { createLogger } from '../lib/logger'

const logger = createLogger('services.scheduler')

/**
 * Every background worker the scheduler is responsible for starting.
 * `start()` asserts it started all of these before returning — see the
 * assertion at the bottom of `start()`. Add a new worker here FIRST, then
 * wire it in `start()`/`stop()`: the assertion will fail loudly instead of
 * silently never starting it, which is exactly how the retention, erasure,
 * identity-cleanup and Signal-drain workers went unnoticed (issue #1127).
 */
export const SCHEDULER_WORKER_NAMES = [
  'blast-delivery',
  'scheduled-blast-poller',
  'retention-purge',
  'audit-chain-verify',
  'erasure-expiry',
  'envelope-revocation',
  'periodic-cleanup',
  'signal-queue-drain',
  'stale-call-reaper',
  'provider-recording-sweep',
  'incident-checks',
  'incident-closer',
  'active-shift-reaper',
] as const

export type SchedulerWorkerName = (typeof SCHEDULER_WORKER_NAMES)[number]

/**
 * The service-registry half of the scheduler's dependencies.
 *
 * Every field is REQUIRED, and `schedulerServiceDeps()` (services/index.ts) is
 * the only thing that builds it. That is deliberate: these fields used to be
 * optional and each worker was gated on `if (deps.x)`, so the entrypoint could
 * omit one and nothing — not tsc, not a test, not a log line — would say so.
 * Three workers were dead on every deployment for that reason (#1127, #1566).
 * An omission here is now a compile error at the call site.
 */
export type TaskSchedulerServiceDeps = {
  blastsService: BlastsService
  ttlCleanupService: TtlCleanupService
  sealedFilesService: SealedFilesService
  rateLimitService: RateLimitService
  platformSettingsService: PlatformSettingsService
  messagingConfigService: MessagingConfigService
  retentionService: RetentionService
  auditService: AuditService
  erasureService: ErasureService
  identityService: IdentityService
  hubShred: HubShredService
  callsService: CallsService
  activeShiftsService: ActiveShiftsService
  userNotifications: UserNotificationsService
  incidents: IncidentService
}

export interface TaskSchedulerDeps extends TaskSchedulerServiceDeps {
  resolveAdapter: AdapterResolver
  /**
   * A hub's telephony adapter — what the stuck-call reaper asks whether an
   * in-progress call is still up (#3510). Built by the entrypoint, which alone
   * can resolve a hub's adapter.
   */
  resolveTelephony: TelephonyAdapterForHub
  /**
   * Deletes provider-held caller audio through each hub's TelephonyAdapter
   * (#2297) — for the retention purge, the hub shred and the voicemail sweep.
   * Built by the entrypoint, which alone can resolve a hub's adapter.
   */
  providerMedia: ProviderMediaEraser
  resolveIdentifier: (subscriberId: string) => Promise<string | null>
  /**
   * Delivers incident announcements (relay, push, Signal) — built by the
   * entrypoint, which alone holds the request env. Required, and bound before
   * any worker starts, so an incident can never be recorded with nobody told
   * because the channel was not wired (#2341).
   */
  incidentNotifier: IncidentNotifier
  onBlastProgress?: BlastProgressCallback
  onBlastStatusChange?: BlastStatusCallback
}

export class TaskScheduler {
  private started = false
  private startedWorkers: SchedulerWorkerName[] = []

  constructor(
    protected db: Database,
    private readonly hmacSecret: string = '',
    private readonly serverKek: string = '',
    private readonly signalQueueRetentionDays: number = DEFAULT_SIGNAL_QUEUE_RETENTION_DAYS,
  ) {}

  /**
   * Names of workers started by the most recent `start()` call. Empty
   * before the first `start()` or after `stop()`. Exists so a test (and,
   * at boot, a human reading logs) can assert every worker the scheduler
   * knows about actually started — see SCHEDULER_WORKER_NAMES.
   */
  getStartedWorkers(): readonly SchedulerWorkerName[] {
    return this.startedWorkers
  }

  /**
   * Start all background task workers.
   * Call this after all services are initialized.
   */
  start(deps: TaskSchedulerDeps): void {
    if (this.started) return
    this.started = true

    const started: SchedulerWorkerName[] = []

    deps.incidents.setNotifier(deps.incidentNotifier)

    // No `if (deps.x)` gates: every dependency is required, so a worker that
    // is listed here always runs. A missing one cannot reach this method.
    startBlastWorker({
      blastsService: deps.blastsService,
      messagingConfigService: deps.messagingConfigService,
      resolveAdapter: deps.resolveAdapter,
      resolveIdentifier: deps.resolveIdentifier,
      onProgress: deps.onBlastProgress,
      onStatusChange: deps.onBlastStatusChange,
    })
    started.push('blast-delivery')

    startScheduledBlastPoller(deps.blastsService)
    started.push('scheduled-blast-poller')

    startRetentionPurgeWorker({
      retentionService: deps.retentionService,
      auditService: deps.auditService,
      platformSettingsService: deps.platformSettingsService,
      providerMedia: deps.providerMedia,
    })
    started.push('retention-purge')

    startAuditChainVerifyWorker({
      auditService: deps.auditService,
      identityService: deps.identityService,
    })
    started.push('audit-chain-verify')

    startErasureExpiryWorker({
      erasureService: deps.erasureService,
      auditService: deps.auditService,
      hubShred: deps.hubShred,
      providerMedia: deps.providerMedia,
      incidents: deps.incidents,
    })
    started.push('erasure-expiry')

    startEnvelopeRevocationWorker({
      erasureService: deps.erasureService,
    })
    started.push('envelope-revocation')

    // Periodic cleanup: IdentityService.cleanup() (sessions, WebAuthn
    // challenges, provision rooms, invite codes, auth nonces) and
    // TtlCleanupService.runCleanup() (rate limits, CAPTCHA challenges) plus
    // the API rate-limit fixed-window purge, and the Signal contacts the notifier
    // still has to delete. See issue #1127 — auth_nonces
    // gained one row per authenticated request with nothing ever deleting
    // expired ones until this worker existed.
    startPeriodicCleanupWorker({
      identityService: deps.identityService,
      ttlCleanupService: deps.ttlCleanupService,
      rateLimitService: deps.rateLimitService,
      sealedFilesService: deps.sealedFilesService,
      userNotifications: deps.userNotifications,
    })
    started.push('periodic-cleanup')

    // Signal retry queue drain: claims pending signal_message_queue rows
    // and attempts delivery, letting markFailed's own backoff/dead-letter
    // logic run. See issue #1127 — claimBatch() had no caller at all.
    startSignalQueueDrainWorker(
      createSignalQueueDrainOpts(
        this.db,
        () => deps.resolveAdapter('signal'),
        this.hmacSecret,
        this.serverKek,
        this.signalQueueRetentionDays,
      ),
    )
    started.push('signal-queue-drain')

    // Stuck-call reaper: archives stale `active_calls` rows for EVERY hub on a
    // fixed schedule. Previously this only happened lazily, as a side effect of
    // `CallsService.getActiveCalls(hubId)` — so a hub with no open dashboard
    // leaked `active_calls`/`call_tokens` rows indefinitely (#1136).
    startStaleCallReaperWorker(deps.callsService, deps.resolveTelephony)
    started.push('stale-call-reaper')

    // Voicemail recordings whose provider-side deletion failed are retried
    // until the provider confirms (#2297).
    startProviderRecordingSweepWorker(deps.providerMedia)
    started.push('provider-recording-sweep')

    // Incident checks run in their OWN worker, never inside the worker whose
    // backlog they measure (#2323, #2341).
    startIncidentChecksWorker(deps.incidents)
    started.push('incident-checks')

    startIncidentCloserWorker(deps.incidents)
    started.push('incident-closer')

    // Stale clock-in reaper: a clock-in whose heartbeat stopped is removed from
    // the roster instead of living in `active_shifts` forever (#1142).
    startActiveShiftReaperWorker({
      activeShifts: deps.activeShiftsService,
      auditService: deps.auditService,
    })
    started.push('active-shift-reaper')

    this.startedWorkers = started

    const missing = SCHEDULER_WORKER_NAMES.filter((name) => !started.includes(name))
    if (missing.length > 0) {
      // Should be unreachable — every name above is pushed unconditionally.
      // Guards against a future edit that reintroduces a conditional start
      // without updating this list, which is the exact failure class this
      // scheduler shipped with for retention/erasure/cleanup/signal-drain.
      throw new Error(`TaskScheduler.start() did not start: ${missing.join(', ')}`)
    }

    logger.info('Started', { workers: this.startedWorkers })
  }

  /**
   * Stop all background task workers.
   */
  stop(): void {
    if (!this.started) return
    this.started = false
    this.startedWorkers = []

    stopBlastWorker()
    stopScheduledBlastPoller()
    stopRetentionPurgeWorker()
    stopAuditChainVerifyWorker()
    stopErasureExpiryWorker()
    stopEnvelopeRevocationWorker()
    stopPeriodicCleanupWorker()
    stopSignalQueueDrainWorker()
    stopStaleCallReaperWorker()
    stopProviderRecordingSweepWorker()
    stopIncidentChecksWorker()
    stopIncidentCloserWorker()
    stopActiveShiftReaperWorker()

    logger.info('Stopped')
  }
}
