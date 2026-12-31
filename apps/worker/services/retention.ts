/**
 * RetentionService — per-hub retention windows, the platform's limits on them,
 * and the daily purge that enforces both (spec 2026-11-25-v2-retention-and-
 * deletion R2/R3/R4, issue #2186).
 *
 * Nothing is opt-in. Every hub has one `retention_settings` row per category
 * from the moment it exists (hub creation inserts them; the purge inserts any a
 * hub predates), each inside the platform's [floor, maximum]. The purge reads
 * the EFFECTIVE window — the hub's choice clamped into the platform's range — so
 * lowering a maximum takes effect on the next run even before the clamp lands.
 *
 * A category is a closed list (RETENTION_CATEGORIES). Every table the server
 * holds is either one of a category's, a child of one, bounded by its own TTL, or
 * config that lives with its owner: `retention-lifetimes.ts` says which, and a
 * test fails for a table that says nothing.
 *
 * Deletion goes through DeletionService (§5.1): provider media, then our blobs,
 * then rows. A subject a step cannot delete keeps all its rows, is counted, and
 * is retried on the next run.
 */
import { eq, and, sql, lt, ne, inArray, count } from 'drizzle-orm'
import type { Database } from '../db'
import {
  retentionSettings,
  retentionPlatformFloors,
  callRecords,
  callTokens,
  notes,
  signalIdentities,
  subscribers as subscribersTable,
} from '../db/schema'
import { messagingContactHash } from '../lib/messaging-contact-hash'
import { ServiceError } from './service-error'
import { lockAuditChain, readAuditChainTip, type AuditService } from './audit'
import type { ProviderMediaEraser } from './provider-recordings'
import type { DeletionService } from './deletion'
import { hardDeleteContacts } from './contacts'
import { SIP_REVOCATION_EVENT } from '../telephony/registrar'
import {
  RETENTION_CATEGORIES,
  retentionCategorySchema,
  type RetentionCategory,
} from '@protocol/schemas/retention'
import {
  clampToLimits,
  limitsAreOrdered,
  RETENTION_HARD_FLOORS,
  resolveAllLimits,
  type RetentionLimits,
  insertDefaultRetentionRows,
} from './retention-limits'
import { createLogger } from '../lib/logger'
import { recordRetentionAuditFailure } from '../routes/metrics'

const logger = createLogger('services.retention')

const DAY_MS = 24 * 60 * 60 * 1000

/** Rows of one SQL `IN (...)` / parameter list, to stay far inside the driver's parameter limit. */
const BATCH = 1000

function isValidCategory(cat: string): cat is RetentionCategory {
  return retentionCategorySchema.safeParse(cat).success
}

function* batches<T>(items: readonly T[], size = BATCH): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size)
}

/** A SQL list of text params: `a, b, c`. Callers batch with {@link batches}. */
const list = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `)

/**
 * The tables each category's purge deletes from or clears, children included.
 * `retention-coverage.test.ts` checks every table `TABLE_LIFETIMES` assigns to a
 * category appears here, so a declared lifetime cannot name a purge that does
 * not exist. Hub-less categories (`security`, `devices`) are marked below.
 */
export const RETENTION_PURGE_TABLES: Record<RetentionCategory, readonly string[]> = {
  call_records: ['call_records', 'call_tokens', 'provider_recordings'],
  notes: ['notes', 'note_replies'],
  messages: ['conversations', 'messages', 'contact_identifiers', 'files', 'signal_message_queue', 'thread_key_generations'],
  audit_log: ['audit_log'],
  records: [
    'case_records', 'events', 'contacts', 'case_contacts', 'case_events', 'case_interactions',
    'evidence', 'custody_entries', 'report_cases', 'report_events', 'contact_relationships',
    'contact_team_assignments', 'group_members', 'files',
  ],
  identities: ['signal_identities', 'subscribers', 'blast_deliveries'],
  bans: ['bans', 'ban_reentries'],
  broadcasts: ['blasts'],
  security: ['security_events', 'push_reminders_sent'],
  devices: ['devices'],
  scheduling: ['shift_join_requests', 'user_availability_blocks', 'shift_overrides'],
}

/**
 * Categories whose rows carry no hub (a security event, a device belong to a
 * user, who may sit in several hubs). No hub owns them, so no hub chooses their
 * window: they are purged ONCE per run, at the platform's own default for the
 * category, which only the platform operator sets. A hub admin's setting must
 * never decide when another hub's members' rows are deleted, so a hub cannot
 * write these categories (`upsertSettings` refuses) and the purge ignores the
 * per-hub rows the hub was given for them.
 */
const HUBLESS_CATEGORIES: ReadonlySet<RetentionCategory> = new Set(['security', 'devices'])

/**
 * One category's purge in one hub. `keptCount` and `providerRecordingsRemaining`
 * are what the purge left behind on purpose — expired subjects whose deletion
 * stopped at a failed step (their blobs, or the provider still holds their
 * audio). Counts only, never ids (operator decision B6).
 */
export interface RetentionPurgeResult {
  hubId: string
  category: string
  deletedCount: number
  keptCount: number
  providerRecordingsDeleted: number
  providerRecordingsRemaining: number
}

interface PurgeOutcome {
  deleted: number
  kept: number
  providerRecordingsDeleted?: number
  providerRecordingsRemaining?: number
}

interface PurgeContext {
  /** '' for a hub-less category. */
  hubId: string
  cutoff: Date
  providerMedia: ProviderMediaEraser
}

export interface LimitsChange {
  category: string
  minRetentionDays?: number
  defaultRetentionDays?: number
  maxRetentionDays?: number
}

/** A hub's choice the platform moved: what it was and what it is now. */
export interface ClampedSetting {
  hubId: string
  category: string
  from: number
  to: number
}

export class RetentionService {
  constructor(
    protected db: Database,
    private readonly deletion: DeletionService,
    private readonly messagingHashKey?: string,
  ) {}

  // ---------------------------------------------------------------------------
  // Hub retention settings
  // ---------------------------------------------------------------------------

  async getSettings(hubId: string): Promise<(typeof retentionSettings.$inferSelect)[]> {
    return this.db
      .select()
      .from(retentionSettings)
      .where(eq(retentionSettings.hubId, hubId))
  }

  async upsertSettings(
    hubId: string,
    settings: { category: string; retentionDays: number }[],
    updatedBy: string,
  ): Promise<void> {
    for (const s of settings) {
      if (!isValidCategory(s.category)) {
        throw new ServiceError(400, `Invalid retention category: ${s.category}`)
      }
    }

    const limits = await this.getLimits()
    for (const s of settings) {
      if (HUBLESS_CATEGORIES.has(s.category as RetentionCategory)) {
        throw new ServiceError(
          400,
          `Retention for ${s.category} applies to every hub's members at once, so only the platform operator sets it`,
        )
      }
      const l = limits[s.category as RetentionCategory]
      if (s.retentionDays < l.floorDays) {
        throw new ServiceError(
          400,
          `Retention for ${s.category} cannot be less than platform floor (${l.floorDays} days)`,
        )
      }
      if (s.retentionDays > l.maxDays) {
        throw new ServiceError(
          400,
          `Retention for ${s.category} cannot be more than the platform maximum (${l.maxDays} days)`,
        )
      }
    }

    for (const s of settings) {
      await this.db
        .insert(retentionSettings)
        .values({
          hubId,
          category: s.category,
          retentionDays: s.retentionDays,
          updatedAt: new Date(),
          updatedBy,
        })
        .onConflictDoUpdate({
          target: [retentionSettings.hubId, retentionSettings.category],
          set: {
            retentionDays: s.retentionDays,
            updatedAt: new Date(),
            updatedBy,
          },
        })
    }
  }

  // ---------------------------------------------------------------------------
  // Platform limits (floor / default / maximum)
  // ---------------------------------------------------------------------------

  /** The platform's rows as stored: only the categories an operator has set a limit for. */
  async getFloors(): Promise<(typeof retentionPlatformFloors.$inferSelect)[]> {
    return this.db.select().from(retentionPlatformFloors)
  }

  /** Every category's effective limits: the operator's row where set, the starting value elsewhere. */
  async getLimits(): Promise<Record<RetentionCategory, RetentionLimits>> {
    return resolveAllLimits(await this.getFloors())
  }

  /**
   * Change the platform's limits for one or more categories. Only the limits
   * named change; the result must stay ordered (floor <= default <= max) or
   * the whole request is refused.
   *
   * A hub's choice that the new range no longer contains is CLAMPED into it at
   * once: lowering a maximum below what a hub chose shortens that hub's window,
   * raising a floor above it lengthens it. The caller audits each clamp in the
   * hub it happened in, which is where that hub's admins are told (their audit
   * log is theirs to read).
   */
  async upsertLimits(changes: LimitsChange[], updatedBy: string): Promise<ClampedSetting[]> {
    for (const c of changes) {
      if (!isValidCategory(c.category)) {
        throw new ServiceError(400, `Invalid retention category: ${c.category}`)
      }
      const hardFloor = RETENTION_HARD_FLOORS[c.category]
      if (hardFloor !== undefined && c.minRetentionDays !== undefined && c.minRetentionDays < hardFloor) {
        throw new ServiceError(
          400,
          `The ${c.category} floor cannot be below ${hardFloor} days: it must outlast the records it describes`,
        )
      }
    }
    return this.db.transaction(async (tx) => {
      const current = resolveAllLimits(await tx.select().from(retentionPlatformFloors))
      const clamped: ClampedSetting[] = []
      for (const c of changes) {
        const category = c.category as RetentionCategory
        const before = current[category]
        const next: RetentionLimits = {
          floorDays: c.minRetentionDays ?? before.floorDays,
          defaultDays: c.defaultRetentionDays ?? before.defaultDays,
          maxDays: c.maxRetentionDays ?? before.maxDays,
        }
        if (!limitsAreOrdered(next)) {
          throw new ServiceError(
            400,
            `Retention limits for ${category} must satisfy floor (${next.floorDays}) <= default (${next.defaultDays}) <= maximum (${next.maxDays})`,
          )
        }
        await tx
          .insert(retentionPlatformFloors)
          .values({
            category,
            minRetentionDays: next.floorDays,
            defaultRetentionDays: next.defaultDays,
            maxRetentionDays: next.maxDays,
            updatedAt: new Date(),
            updatedBy,
          })
          .onConflictDoUpdate({
            target: retentionPlatformFloors.category,
            set: {
              minRetentionDays: next.floorDays,
              defaultRetentionDays: next.defaultDays,
              maxRetentionDays: next.maxDays,
              updatedAt: new Date(),
              updatedBy,
            },
          })

        const outside = await tx
          .select()
          .from(retentionSettings)
          .where(
            and(
              eq(retentionSettings.category, category),
              sql`(${retentionSettings.retentionDays} > ${next.maxDays} OR ${retentionSettings.retentionDays} < ${next.floorDays})`,
            ),
          )
        for (const row of outside) {
          const to = clampToLimits(row.retentionDays, next)
          await tx
            .update(retentionSettings)
            .set({ retentionDays: to, updatedAt: new Date(), updatedBy })
            .where(and(eq(retentionSettings.hubId, row.hubId), eq(retentionSettings.category, category)))
          clamped.push({ hubId: row.hubId, category, from: row.retentionDays, to })
        }
      }
      return clamped
    })
  }

  // ---------------------------------------------------------------------------
  // Purge execution
  // ---------------------------------------------------------------------------

  /**
   * Give every hub that lacks one a row per category, at the platform default.
   * New hubs get theirs at creation; this covers a hub that predates that and
   * any row an operator-driven reset removed, so "nothing is ever purged" cannot
   * come back through a hub that was missed.
   */
  async ensureDefaultSettings(): Promise<number> {
    const hubRows = await this.db.execute<{ id: string }>(sql`SELECT id FROM hubs`)
    let hubsFilled = 0
    for (const hub of hubRows as unknown as { id: string }[]) {
      const [{ n }] = await this.db
        .select({ n: count() })
        .from(retentionSettings)
        .where(eq(retentionSettings.hubId, hub.id))
      if (n < RETENTION_CATEGORIES.length) {
        await insertDefaultRetentionRows(this.db, hub.id, 'system')
        hubsFilled++
      }
    }
    return hubsFilled
  }

  /**
   * @param providerMedia deletes, at the telephony provider, the recordings of
   *   purged call records (#2297). Required: purging the row that holds a
   *   recording's handle without deleting the recording would leave the caller
   *   audio at the provider with nothing left to find it by.
   */
  async executePurge(
    auditService: AuditService,
    providerMedia: ProviderMediaEraser,
  ): Promise<RetentionPurgeResult[]> {
    await this.ensureDefaultSettings()

    const limits = await this.getLimits()
    const allSettings = await this.db.select().from(retentionSettings)
    const results: RetentionPurgeResult[] = []

    /** What a run of one category in one hub (or, for a hub-less one, the platform) resolved to. */
    const jobs: { hubId: string; category: RetentionCategory; days: number }[] = []
    for (const setting of allSettings) {
      if (!isValidCategory(setting.category) || HUBLESS_CATEGORIES.has(setting.category)) continue
      // The effective window: the hub's choice, inside the platform's range.
      jobs.push({
        hubId: setting.hubId,
        category: setting.category,
        days: clampToLimits(setting.retentionDays, limits[setting.category]),
      })
    }
    for (const category of HUBLESS_CATEGORIES) {
      jobs.push({ hubId: '', category, days: limits[category].defaultDays })
    }

    for (const job of jobs) {
      const ctx: PurgeContext = {
        hubId: job.hubId,
        cutoff: new Date(Date.now() - job.days * DAY_MS),
        providerMedia,
      }
      let outcome: PurgeOutcome
      try {
        outcome = await this.purgeCategory(job.category, ctx)
      } catch (err) {
        // One category failing must not stop the others: that would turn one
        // stuck table into every table's retention stopping.
        logger.error('Retention purge failed for a category', { hubId: job.hubId, category: job.category, error: err })
        continue
      }

      // A run that only KEPT records is still reported: an audit that showed
      // nothing would read as "nothing expired" while caller audio sat at the
      // provider and its records outlived their retention period.
      if (
        outcome.deleted > 0 || outcome.kept > 0 ||
        (outcome.providerRecordingsDeleted ?? 0) > 0 || (outcome.providerRecordingsRemaining ?? 0) > 0
      ) {
        const result: RetentionPurgeResult = {
          hubId: job.hubId,
          category: job.category,
          deletedCount: outcome.deleted,
          keptCount: outcome.kept,
          providerRecordingsDeleted: outcome.providerRecordingsDeleted ?? 0,
          providerRecordingsRemaining: outcome.providerRecordingsRemaining ?? 0,
        }
        results.push(result)

        const details = { ...result, retentionDays: job.days }
        try {
          await auditService.log('retentionPurgeExecuted', 'system', details, job.hubId || undefined)
        } catch (err) {
          // The deletion stands; only its audit record failed. Keep every later
          // job running, and surface the refused append to the instance operator.
          // This line is then the only record of what was deleted.
          logger.error('Retention purge audit append failed', { ...details, error: err })
          recordRetentionAuditFailure()
        }
      }
    }

    logger.info('Retention purge complete', {
      jobs: jobs.length,
      totalDeleted: results.reduce((sum, r) => sum + r.deletedCount, 0),
      totalKept: results.reduce((sum, r) => sum + r.keptCount, 0),
      providerRecordingsRemaining: results.reduce((sum, r) => sum + r.providerRecordingsRemaining, 0),
    })

    return results
  }

  private purgeCategory(category: RetentionCategory, ctx: PurgeContext): Promise<PurgeOutcome> {
    switch (category) {
      case 'call_records': return this.purgeCallRecords(ctx)
      case 'notes': return this.purgeNotes(ctx)
      case 'messages': return this.purgeConversations(ctx)
      case 'audit_log': return this.purgeAuditLog(ctx)
      case 'records': return this.purgeRecords(ctx)
      case 'identities': return this.purgeIdentities(ctx)
      case 'bans': return this.purgeBans(ctx)
      case 'broadcasts': return this.purgeBroadcasts(ctx)
      case 'security': return this.purgeSecurity(ctx)
      case 'devices': return this.purgeDevices(ctx)
      case 'scheduling': return this.purgeScheduling(ctx)
    }
  }

  // --- calls ----------------------------------------------------------------

  private async purgeCallRecords({ hubId, cutoff, providerMedia }: PurgeContext): Promise<PurgeOutcome> {
    // Only purge terminal-state records — never delete active/ringing calls
    const TERMINAL_STATUSES = ['ended', 'missed', 'no-answer', 'rejected']
    const candidates = await this.db
      .select({ callId: callRecords.callId })
      .from(callRecords)
      .where(and(
        eq(callRecords.hubId, hubId),
        lt(callRecords.createdAt, cutoff),
        inArray(callRecords.status, TERMINAL_STATUSES),
      ))

    let providerDeleted = 0
    let providerRemaining = 0
    const outcome = await this.deletion.execute('retention:call_records', hubId, candidates.map((r) => r.callId), [
      {
        // The provider's copies go first. A call whose recording the provider
        // would not delete keeps its record — and with it the handle — so the
        // next purge retries instead of orphaning the audio.
        step: 'provider-media',
        run: async (ids) => {
          const media = await providerMedia.deleteForCalls(hubId, [...ids])
          providerDeleted += media.deleted
          providerRemaining += media.failed.length
          return [...new Set(media.failed.map((f) => f.callId))]
        },
      },
      {
        step: 'rows',
        run: async (ids) => {
          for (const batch of batches(ids)) {
            await this.db.delete(callRecords).where(and(eq(callRecords.hubId, hubId), inArray(callRecords.callId, batch)))
          }
          return []
        },
      },
    ])
    if (outcome.held['provider-media']) {
      logger.error('Retention purge kept call records whose provider recordings could not be deleted', {
        hubId,
        kept: outcome.held['provider-media'],
      })
    }

    // A call token is single-call dispatch state: nothing outlives its call by a retention window.
    await this.db.delete(callTokens).where(and(eq(callTokens.hubId, hubId), lt(callTokens.createdAt, cutoff)))

    return {
      deleted: outcome.deleted.length,
      kept: Object.values(outcome.held).reduce((a, b) => a + b, 0),
      providerRecordingsDeleted: providerDeleted,
      providerRecordingsRemaining: providerRemaining,
    }
  }

  // --- notes ----------------------------------------------------------------

  private async purgeNotes({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const result = await this.db
      .delete(notes)
      .where(and(eq(notes.hubId, hubId), lt(notes.createdAt, cutoff)))
      .returning({ id: notes.id })
    return { deleted: result.length, kept: 0 }
  }

  // --- conversations: the whole skeleton goes together ------------------------

  /**
   * A conversation is its skeleton: the row (who, when, how often), its messages,
   * its contact identifiers, its files and its thread-key generations (which name
   * who minted each). They go TOGETHER, on the conversation's
   * last activity. The messages purge used to delete message rows and leave the
   * conversation, which kept exactly the "who texted, when, how often" record the
   * purge was meant to remove (#2186).
   *
   * A conversation still active keeps its recent messages; its messages older
   * than the window go on their own, with the files they carry.
   */
  private async purgeConversations({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const expired = await this.db.execute<{ id: string }>(sql`
      SELECT id FROM conversations
      WHERE hub_id = ${hubId} AND COALESCE(last_message_at, created_at) < ${cutoff.toISOString()}::timestamptz
    `)
    const convIds = (expired as unknown as { id: string }[]).map((r) => r.id)

    const whole = await this.deletion.execute('retention:messages', hubId, convIds, [
      {
        step: 'blobs',
        run: async (ids) => {
          const failedConvs = new Set<string>()
          for (const batch of batches(ids)) {
            const fileRows = (await this.db.execute<{ id: string; conversation_id: string }>(sql`
              SELECT id, conversation_id FROM files
              WHERE hub_id = ${hubId} AND conversation_id IN (${list(batch)})
            `)) as unknown as { id: string; conversation_id: string }[]
            const failedFiles = new Set(await this.deletion.deleteFileBlobs(fileRows.map((f) => f.id)))
            for (const f of fileRows) if (failedFiles.has(f.id)) failedConvs.add(f.conversation_id)
          }
          return [...failedConvs]
        },
      },
      {
        step: 'rows',
        run: async (ids) => {
          for (const batch of batches(ids)) {
            // One transaction: once its conversation row is gone no later run
            // would find a row left behind.
            await this.db.transaction(async (tx) => {
              // The Signal queue and the thread-key generations name their
              // conversation without a foreign key.
              await tx.execute(sql`
                DELETE FROM signal_message_queue WHERE hub_id = ${hubId} AND conversation_id IN (${list(batch)})
              `)
              await tx.execute(sql`
                DELETE FROM thread_key_generations WHERE hub_id = ${hubId} AND thread_id IN (${list(batch)})
              `)
              // messages, contact_identifiers and files follow by foreign-key cascade.
              await tx.execute(sql`DELETE FROM conversations WHERE hub_id = ${hubId} AND id IN (${list(batch)})`)
            })
          }
          return []
        },
      },
    ])

    const oldMessages = await this.purgeOldMessages(hubId, cutoff)

    return {
      deleted: whole.deleted.length + oldMessages.deleted,
      kept: Object.values(whole.held).reduce((a, b) => a + b, 0) + oldMessages.kept,
    }
  }

  /** Messages older than the window in a conversation that is still live, and the files they carry. */
  private async purgeOldMessages(hubId: string, cutoff: Date): Promise<PurgeOutcome> {
    const old = (await this.db.execute<{ id: string; conversation_id: string; attachment_ids: string[] | null }>(sql`
      SELECT m.id, m.conversation_id, m.attachment_ids
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.hub_id = ${hubId} AND m.created_at < ${cutoff.toISOString()}::timestamptz
    `)) as unknown as { id: string; conversation_id: string; attachment_ids: string[] | null }[]
    const byId = new Map(old.map((m) => [m.id, m]))

    const outcome = await this.deletion.execute('retention:messages:aged-messages', hubId, old.map((m) => m.id), [
      {
        step: 'blobs',
        run: async (ids) => {
          const fileToMessage = new Map<string, string>()
          for (const id of ids) for (const f of byId.get(id)?.attachment_ids ?? []) fileToMessage.set(f, id)
          // A message names its attachments by id, and nothing proves they are this hub's:
          // only files the hub owns are deleted (the row delete below is scoped the same way).
          const named = [...fileToMessage.keys()]
          const owned = new Set<string>()
          for (const batch of batches(named)) {
            const rows = (await this.db.execute<{ id: string }>(sql`
              SELECT id FROM files WHERE hub_id = ${hubId} AND id IN (${list(batch)})
            `)) as unknown as { id: string }[]
            for (const r of rows) owned.add(r.id)
          }
          const failedFiles = await this.deletion.deleteFileBlobs(named.filter((f) => owned.has(f)))
          return [...new Set(failedFiles.map((f) => fileToMessage.get(f)!))]
        },
      },
      {
        step: 'rows',
        run: async (ids) => {
          const touched = new Set<string>()
          for (const batch of batches(ids)) {
            const attachments = batch.flatMap((id) => byId.get(id)?.attachment_ids ?? [])
            for (const fileBatch of batches(attachments)) {
              await this.db.execute(sql`DELETE FROM files WHERE hub_id = ${hubId} AND id IN (${list(fileBatch)})`)
            }
            await this.db.execute(sql`DELETE FROM messages WHERE id IN (${list(batch)})`)
            for (const id of batch) touched.add(byId.get(id)!.conversation_id)
          }
          for (const batch of batches([...touched])) {
            await this.db.execute(sql`
              UPDATE conversations c
              SET message_count = (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id)
              WHERE c.id IN (${list(batch)})
            `)
          }
          return []
        },
      },
    ])
    return { deleted: outcome.deleted.length, kept: Object.values(outcome.held).reduce((a, b) => a + b, 0) }
  }

  // --- audit ----------------------------------------------------------------

  /**
   * Delete the oldest entries of a hub's chain, never the tip.
   *
   * The chain is a linked list: what stays has to remain a contiguous run from
   * some entry to the tip, so an append can still chain to it and `seq` keeps
   * counting from it. So this deletes a PREFIX in append order, not "every row
   * older than the cutoff": created_at is when the event happened and is not
   * monotonic in `seq` (an entry may be stamped earlier than its predecessor),
   * and removing only the old rows would leave a survivor chained to a hash that
   * is gone. The prefix ends before the first entry still inside the window, and
   * at the tip when none is: a hub quiet for longer than its retention period
   * keeps its last entry, which the purge's own record of itself then chains to
   * (#3363).
   *
   * Under the same per-chain lock as `AuditService.log`, so an append cannot read
   * a tip that this delete is about to remove.
   *
   * A chain `log()` would refuse to append to is not trimmed at all: its rows are
   * the evidence its recovery needs.
   */
  private async purgeAuditLog({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    return await this.db.transaction(async (tx) => {
      await lockAuditChain(tx, hubId)
      const { fault } = await readAuditChainTip(tx, hubId)
      if (fault) {
        logger.error('Retention purge skipped a faulted audit chain', { hubId, fault })
        recordRetentionAuditFailure()
        return { deleted: 0, kept: 0 }
      }
      const deleted = await tx.execute<{ id: string }>(sql`
        DELETE FROM audit_log
        WHERE hub_id = ${hubId}
          AND seq < (
            SELECT COALESCE(MIN(seq) FILTER (WHERE created_at >= ${cutoff.toISOString()}::timestamptz), MAX(seq))
            FROM audit_log WHERE hub_id = ${hubId}
          )
        RETURNING id
      `)
      return { deleted: deleted.length, kept: 0 }
    })
  }

  // --- records ----------------------------------------------------------------

  /**
   * Case records are kept for the window AFTER they close; an open one is never
   * purged. Events and contacts follow their last activity, and only once no case
   * still refers to them. A purged case takes its children and its files (blobs
   * first) with it.
   */
  private async purgeRecords({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const at = cutoff.toISOString()
    const cases = (await this.db.execute<{ id: string }>(sql`
      SELECT id FROM case_records WHERE hub_id = ${hubId} AND closed_at IS NOT NULL AND closed_at < ${at}::timestamptz
    `)) as unknown as { id: string }[]

    const caseOutcome = await this.deletion.execute('retention:records', hubId, cases.map((c) => c.id), [
      {
        step: 'blobs',
        run: async (ids) => {
          const failedCases = new Set<string>()
          for (const batch of batches(ids)) {
            const fileRows = (await this.db.execute<{ id: string; case_record_id: string }>(sql`
              SELECT id, case_record_id FROM files WHERE hub_id = ${hubId} AND case_record_id IN (${list(batch)})
            `)) as unknown as { id: string; case_record_id: string }[]
            const failedFiles = new Set(await this.deletion.deleteFileBlobs(fileRows.map((f) => f.id)))
            for (const f of fileRows) if (failedFiles.has(f.id)) failedCases.add(f.case_record_id)
          }
          return [...failedCases]
        },
      },
      {
        step: 'rows',
        run: async (ids) => {
          for (const batch of batches(ids)) {
            const ids_ = list(batch)
            // Contacts that lose a case link recount it below.
            const linked = (await this.db.execute<{ contact_id: string }>(sql`
              SELECT DISTINCT contact_id FROM case_contacts WHERE case_id IN (${ids_})
            `)) as unknown as { contact_id: string }[]
            await this.db.execute(sql`DELETE FROM custody_entries WHERE evidence_id IN (SELECT id FROM evidence WHERE case_id IN (${ids_}))`)
            await this.db.execute(sql`DELETE FROM evidence WHERE case_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM case_interactions WHERE case_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM case_contacts WHERE case_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM case_events WHERE case_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM report_events WHERE report_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM report_cases WHERE report_id IN (${ids_}) OR case_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM files WHERE hub_id = ${hubId} AND case_record_id IN (${ids_})`)
            await this.db.execute(sql`DELETE FROM case_records WHERE hub_id = ${hubId} AND id IN (${ids_})`)
            for (const contacts of batches(linked.map((l) => l.contact_id))) {
              await this.db.execute(sql`
                UPDATE contacts c
                SET case_count = (SELECT COUNT(*) FROM case_contacts cc WHERE cc.contact_id = c.id)
                WHERE c.id IN (${list(contacts)})
              `)
            }
          }
          return []
        },
      },
    ])

    // Events: untouched for the window, linked to no case or report, and with no sub-event still alive.
    const events = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM events e
      WHERE e.hub_id = ${hubId} AND e.updated_at < ${at}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM case_events ce WHERE ce.event_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM report_events re WHERE re.event_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM events sub WHERE sub.parent_event_id = e.id)
      RETURNING e.id
    `)) as unknown as { id: string }[]

    // Contacts: no interaction for the window and no case that still names them.
    const contactRows = (await this.db.execute<{ id: string }>(sql`
      SELECT c.id FROM contacts c
      WHERE c.hub_id = ${hubId} AND COALESCE(c.last_interaction_at, c.updated_at) < ${at}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM case_contacts cc WHERE cc.contact_id = c.id)
    `)) as unknown as { id: string }[]
    for (const batch of batches(contactRows.map((c) => c.id))) {
      await this.db.transaction((tx) => hardDeleteContacts(tx, hubId, batch))
    }

    return {
      deleted: caseOutcome.deleted.length + events.length + contactRows.length,
      kept: Object.values(caseOutcome.held).reduce((a, b) => a + b, 0),
    }
  }

  // --- identities -------------------------------------------------------------

  private async purgeIdentities({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const at = cutoff.toISOString()
    // A subscriber's last activity is the later of subscribing and their latest delivery (blast_deliveries cascade).
    const subscribers = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM subscribers s
      WHERE s.hub_id = ${hubId}
        AND GREATEST(
          s.subscribed_at,
          COALESCE((SELECT MAX(d.created_at) FROM blast_deliveries d WHERE d.subscriber_id = s.id), s.subscribed_at)
        ) < ${at}::timestamptz
      RETURNING s.id
    `)) as unknown as { id: string }[]
    // The number an account has shown is what lets a STOP from that number stop its Signal blasts
    // (#4281), so it is kept while the account is subscribed: their subscription is activity too.
    const expired = await this.db
      .select({ id: signalIdentities.id, uuid: signalIdentities.uuid })
      .from(signalIdentities)
      .where(and(eq(signalIdentities.hubId, hubId), lt(signalIdentities.lastSeenAt, cutoff)))
    let deletedIdentities = 0
    for (const batch of batches(expired)) {
      const key = this.messagingHashKey
      if (!key) throw new ServiceError(500, 'Messaging hash key missing: cannot tell which Signal accounts are subscribed')
      const hashOf = new Map(batch.map(({ id, uuid }) => [id, messagingContactHash(uuid, hubId, key)]))
      const active = await this.db
        .select({ hash: subscribersTable.identifierHash })
        .from(subscribersTable)
        .where(and(
          eq(subscribersTable.hubId, hubId),
          ne(subscribersTable.status, 'unsubscribed'),
          inArray(subscribersTable.identifierHash, [...hashOf.values()]),
        ))
      const subscribed = new Set(active.map((row) => row.hash))
      const unused = batch.filter(({ id }) => !subscribed.has(hashOf.get(id)!)).map(({ id }) => id)
      if (unused.length === 0) continue
      const gone = await this.db
        .delete(signalIdentities)
        .where(and(inArray(signalIdentities.id, unused), lt(signalIdentities.lastSeenAt, cutoff)))
        .returning({ id: signalIdentities.id })
      deletedIdentities += gone.length
    }
    return { deleted: deletedIdentities + subscribers.length, kept: 0 }
  }

  // --- bans -------------------------------------------------------------------

  /** A ban lapses unless renewed (spec §4): a digest and a free-text reason, kept for the window and no longer. */
  private async purgeBans({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const at = cutoff.toISOString()
    const bans = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM bans WHERE hub_id = ${hubId} AND banned_at < ${at}::timestamptz RETURNING id
    `)) as unknown as { id: string }[]
    const reentries = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM ban_reentries WHERE hub_id = ${hubId} AND banned_at < ${at}::timestamptz RETURNING id
    `)) as unknown as { id: string }[]
    return { deleted: bans.length + reentries.length, kept: 0 }
  }

  // --- broadcasts ---------------------------------------------------------------

  /**
   * The plaintext of a broadcast is cleared once it has been delivered and the
   * window has passed; the delivery counts stay. A draft nobody finished is
   * cleared on its last edit. A scheduled or sending blast is never touched.
   */
  private async purgeBroadcasts({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const at = cutoff.toISOString()
    const cleared = (await this.db.execute<{ id: string }>(sql`
      UPDATE blasts
      SET content = '{}'::jsonb, updated_at = NOW()
      WHERE hub_id = ${hubId} AND content <> '{}'::jsonb
        AND (
          (status IN ('sent', 'failed', 'cancelled')
            AND COALESCE(completed_at, sent_at, cancelled_at, updated_at) < ${at}::timestamptz)
          OR (status = 'draft' AND updated_at < ${at}::timestamptz)
        )
      RETURNING id
    `)) as unknown as { id: string }[]
    return { deleted: cleared.length, kept: 0 }
  }

  // --- security (hub-less) --------------------------------------------------------

  /**
   * Every security event ages out EXCEPT `sipIdentityRevoked`. A volunteer's SIP
   * credential epoch is the COUNT of those rows (`sipCredentialEpoch`), so deleting
   * one rewinds the epoch and makes a deliberately revoked credential valid again.
   * `ErasureService.scrubSecurityEvents` keeps them for the same reason. What ages
   * out of a revocation is everything but the fact of it: the device and the IP hash
   * go, the pubkey stays — it is the key the count is read by.
   */
  private async purgeSecurity({ cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const at = cutoff.toISOString()
    const events = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM security_events
      WHERE created_at < ${at}::timestamptz AND event_type <> ${SIP_REVOCATION_EVENT}
      RETURNING id
    `)) as unknown as { id: string }[]
    await this.db.execute(sql`
      UPDATE security_events
      SET device_id = NULL, ip_hash = NULL,
          metadata = CASE WHEN metadata->>'pubkey' IS NULL THEN '{}'::jsonb
                          ELSE jsonb_build_object('pubkey', metadata->>'pubkey') END
      WHERE created_at < ${at}::timestamptz AND event_type = ${SIP_REVOCATION_EVENT}
        AND (device_id IS NOT NULL OR ip_hash IS NOT NULL
             OR metadata IS DISTINCT FROM
                (CASE WHEN metadata->>'pubkey' IS NULL THEN '{}'::jsonb
                      ELSE jsonb_build_object('pubkey', metadata->>'pubkey') END))
    `)
    const [revocations] = (await this.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM security_events
      WHERE created_at < ${at}::timestamptz AND event_type = ${SIP_REVOCATION_EVENT}
    `)) as unknown as { n: number }[]
    const reminders = (await this.db.execute<{ shift_id: string }>(sql`
      DELETE FROM push_reminders_sent WHERE sent_at < ${at}::timestamptz RETURNING shift_id
    `)) as unknown as { shift_id: string }[]
    return { deleted: events.length + reminders.length, kept: revocations?.n ?? 0 }
  }

  // --- devices (hub-less) ------------------------------------------------------------

  /**
   * An inactive device keeps its row — it is the authorised key a member's
   * envelopes are sealed to — but loses everything that reaches or fingerprints
   * the person behind it: the push and VoIP tokens, the wake key and the IP hash.
   */
  private async purgeDevices({ cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const scrubbed = (await this.db.execute<{ id: string }>(sql`
      UPDATE devices
      SET push_token_sealed = NULL, voip_token_sealed = NULL, wake_key_public = NULL, last_ip_hash = NULL
      WHERE COALESCE(last_seen_at, registered_at) < ${cutoff.toISOString()}::timestamptz
        AND (push_token_sealed IS NOT NULL OR voip_token_sealed IS NOT NULL OR wake_key_public IS NOT NULL OR last_ip_hash IS NOT NULL)
      RETURNING id
    `)) as unknown as { id: string }[]
    return { deleted: scrubbed.length, kept: 0 }
  }

  // --- scheduling ----------------------------------------------------------------------

  private async purgeScheduling({ hubId, cutoff }: PurgeContext): Promise<PurgeOutcome> {
    const at = cutoff.toISOString()
    // Blocks and overrides carry a plain `YYYY-MM-DD` date, compared as text.
    const day = at.slice(0, 10)
    const requests = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM shift_join_requests WHERE hub_id = ${hubId} AND created_at < ${at}::timestamptz RETURNING id
    `)) as unknown as { id: string }[]
    const blocks = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM user_availability_blocks WHERE hub_id = ${hubId} AND end_date < ${day} RETURNING id
    `)) as unknown as { id: string }[]
    const overrides = (await this.db.execute<{ id: string }>(sql`
      DELETE FROM shift_overrides WHERE hub_id = ${hubId} AND date < ${day} RETURNING id
    `)) as unknown as { id: string }[]
    return { deleted: requests.length + blocks.length + overrides.length, kept: 0 }
  }
}
