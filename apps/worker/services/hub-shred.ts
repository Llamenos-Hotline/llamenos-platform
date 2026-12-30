/**
 * HubShredService — executes the hub crypto-shred (spec §4 of
 * docs/superpowers/specs/2026-10-03-hub-deletion-crypto-shred-design.md).
 *
 * Shred is a rotation to a key nobody holds: rows and ciphertext stay, and
 * every wrap of every content key is destroyed — format-2 headers (those in
 * `sealed_document_headers` and those on message rows), group grants and
 * thread-key generations, and format-1 envelopes. A shredded hub refuses every
 * new grant, header, message and thread-key generation, so nothing can be
 * re-granted. The shred holds the hub's chain lock exclusively from its first
 * statement, and every such write holds it shared and reads the hub's status
 * after it (`holdHubForKeyWrite`): a write racing the shred either commits
 * before the shred starts deleting, and is deleted with the rest, or waits and
 * is refused `hub_shredded`.
 * No write path has to remember that lock: every table the shred clears or deletes
 * carries a trigger (migration 20261229011658) that takes it shared and then reads
 * the hub's status. A live format-1 envelope is refused on a shredded hub
 * (`hub_shred_write_guard`), so a note, file, call record, case or contact written
 * around the shred is either cleared by it or refused (#3666). A new row of a table
 * the shred deletes is refused while the shred is pending and after it
 * (`hub_shred_row_guard`, #4150), so no credential, recovery path or bearer secret
 * is put back.
 * The statement set is not written here — it is *derived* from
 * HUB_SHRED_TARGETS, whose HubScope type admits exactly two predicate shapes,
 * both of which bind the hub id. Cross-hub reach is unrepresentable, not
 * merely tested against.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { Database } from '../db'
import { activeCalls, callRecords, envelopeRevocationJobs } from '../db/schema'
import {
  HUB_SHRED_TARGETS,
  type EnvelopeClearValue,
  type HubScope,
} from './hub-shred-targets'
import { deleteBlobPrefix } from '../lib/blob-prefix'
import type { BlobStorage } from '../types'
import { hubPrefix } from '@protocol/schemas/sealed-files'
import type { AuditService } from './audit'
import { lockHubChainExclusive } from './hub-chain'
import { holdingRevocationClaim } from './erasure'
import type { ProviderMediaEraser } from './provider-recordings'
import { HubNotFoundError, ServiceError } from './service-error'
import { describeFailure, ErasureStageError, failureDetail, stageFailure, type ErasureStage } from './erasure-failure'
import { createLogger } from '../lib/logger'
import { retryingDeadlocks } from '../lib/retry'

const logger = createLogger('services.hub-shred')

/** What a shred needs of the object store — a subset of Env.BLOB_STORAGE (types/infra.ts). */
export type BlobMirrorStore = Pick<BlobStorage, 'delete' | 'list'>

/**
 * The ONLY predicate a shred may use. Both branches bind the hub id as a
 * parameter, and there is no branch that does not mention it — so no
 * statement this service issues can reach a row belonging to another hub.
 */
function scopePredicate(scope: HubScope, hubId: string) {
  if (scope.via === 'hub-id') {
    return sql`${sql.identifier(scope.column ?? 'hub_id')} = ${hubId}`
  }
  return sql`${sql.identifier(scope.fk)} IN (
    SELECT ${sql.identifier(scope.parentKey ?? 'id')}
    FROM ${sql.identifier(scope.parentTable)}
    WHERE hub_id = ${hubId}
  )`
}

/**
 * The type admits exactly these two literals; this guard makes the runtime
 * agree, so the value injected with sql.raw is never anything else.
 */
function assertClearValue(value: EnvelopeClearValue): void {
  if (value !== "'[]'::jsonb" && value !== 'NULL') {
    throw new ServiceError(500, `Refusing to shred with unrecognised clear value: ${value}`)
  }
}

/** The completeness assertion found rows the shred should have cleared; nothing was changed. */
export class HubShredIncompleteError extends ServiceError {
  constructor(readonly residue: string[]) {
    super(500, `Hub shred incomplete — residue remains: ${residue.join(', ')}`)
    this.name = 'HubShredIncompleteError'
  }
}

export interface ShredOptions {
  /**
   * A co-approved emergency shred destroys the keys even when the provider
   * will not delete its recordings: a third party's outage must not keep a
   * hub readable under the threat the override exists for. What is left at
   * the provider is recorded on the PLATFORM audit chain, which outlives
   * the shred, so it is never silently forgotten.
   */
  emergencyOverride?: boolean
  /**
   * The erasure request this shred executes and which attempt it is, so the
   * shred's own audit entry names them, as a failure's does (#3669).
   */
  request?: { id: string; attempt: number }
}

/** Where a shred has got to, read by `execute` when it stops: what to report and what it left changed. */
interface ShredProgress {
  stage: ErasureStage
  /** Something outside the shred's transaction has changed: provider recordings already deleted. */
  dataChanged: boolean
}

export class HubShredService {
  constructor(
    protected db: Database,
    private readonly blobStorage?: BlobMirrorStore,
  ) {}

  /**
   * Execute the shred for one hub. One transaction for every destructive
   * statement plus the completeness assertion, then the hub's blobs.
   *
   * No file blob is touched before the keys are gone, and nothing the object
   * store does afterwards fails the shred, with or without the emergency
   * override (#4110). Refusing instead would keep the hub readable for as long as the
   * store is down, and protect nothing: what the store holds is ciphertext and
   * wraps, and it holds them just the same after a refusal. Nor may a refused
   * shred, which can be abandoned and its hub thawed, have deleted files of it.
   * (Call recordings are different, and do refuse without the override: no key
   * this shred destroys protects them, neither the provider's plaintext nor our
   * copy sealed under SERVER_KEK, and the provider's credentials go with it.
   * What the override leaves of our copies, the provider-recording sweep deletes.)
   *
   * A store that never answers is a store that fails: every call to it has a
   * deadline (lib/blob-deadline.ts), and one missed deadline ends the recording
   * loop before the transaction, so the keys wait for one and not one per call.
   *
   * What the store still has to lose is recorded by the transaction itself, so
   * a crash or an outage after the commit forgets nothing:
   *  - format-1 envelope mirrors: a queued `scope = 'hub'` row in
   *    `envelope_revocation_jobs`, claimed by this shred, which deletes them next,
   *    and finished by the envelope-revocation worker if it does not;
   *  - format-2 segments: one `sealed_file_tombstones` row per file, written by
   *    the trigger on `sealed_files` and finished by `SealedFilesService.collect`
   *    in the periodic cleanup. It names the blobs without the file or hub row.
   */
  async execute(
    hubId: string,
    executedBy: string,
    audit: AuditService,
    providerMedia: ProviderMediaEraser,
    options: ShredOptions = {},
  ): Promise<{ rowsAffected: number }> {
    const progress: ShredProgress = { stage: 'lookup', dataChanged: false }
    try {
      return await this.run(hubId, executedBy, audit, providerMedia, options, progress)
    } catch (err) {
      logger.error('Hub shred failed', { hubId, stage: progress.stage, dataChanged: progress.dataChanged, error: err })
      throw this.stoppedAt(progress, err)
    }
  }

  /**
   * Say where a shred stopped and what it left. The transaction rolled back, so
   * the hub is exactly as it was unless provider recordings were already
   * deleted; the caller (`ErasureService.markFailed`) writes the report to the
   * platform audit chain, which outlives the hub, on its own transaction, so the
   * rollback cannot take it along (#3669).
   */
  private stoppedAt(progress: ShredProgress, err: unknown): ErasureStageError {
    if (err instanceof ErasureStageError) {
      return new ErasureStageError({ ...err.failure, dataChanged: err.failure.dataChanged || progress.dataChanged }, err.cause)
    }
    const { stage, reason: classified, detail } = describeFailure(err, progress.stage)
    let reason = classified
    let residue: string[] | undefined
    if (stage === 'lookup' && err instanceof HubNotFoundError) {
      reason = 'hub-not-found'
    } else if (err instanceof HubShredIncompleteError) {
      reason = 'residue-remains'
      residue = err.residue
    }
    return new ErasureStageError(stageFailure(stage, reason, detail, { dataChanged: progress.dataChanged, residue }), err)
  }

  private async run(
    hubId: string,
    executedBy: string,
    audit: AuditService,
    providerMedia: ProviderMediaEraser,
    options: ShredOptions,
    progress: ShredProgress,
  ): Promise<{ rowsAffected: number }> {
    progress.stage = 'lookup'
    const [hub] = await this.db.execute(
      sql`SELECT id, status FROM hubs WHERE id = ${hubId}`,
    )
    if (!hub) throw new HubNotFoundError()

    // Caller audio the telephony provider still holds is plaintext on a third
    // party's disk: no key this shred destroys protects it, so it has to be
    // deleted THERE (#2297). It goes first, because the transaction below
    // deletes provider_configs — after which the hub's provider could no longer
    // be asked. A shred that cannot reach that audio is not reported done.
    progress.stage = 'provider-media'
    // A provider that fails part-way has already deleted what it deleted: from
    // here the hub may be unchanged and still not be what it was.
    progress.dataChanged = true
    let media: Awaited<ReturnType<ProviderMediaEraser['deleteForHub']>>
    try {
      media = await providerMedia.deleteForHub(hubId)
    } catch (err) {
      throw new ErasureStageError(
        stageFailure('provider-media', 'provider-media-unreachable', failureDetail(err), { dataChanged: true }),
        err,
      )
    }
    progress.dataChanged = media.deleted > 0
    if (media.failed.length > 0) {
      if (!options.emergencyOverride) {
        const message = `Hub shred refused: the telephony provider still holds ${media.failed.length} recording(s) it did not delete — ${media.failed[0].error}`
        throw new ErasureStageError(
          stageFailure('provider-media', 'provider-media-held', message, {
            dataChanged: media.deleted > 0,
            providerRecordingsRemaining: media.failed.length,
            providerRecordingsDeleted: media.deleted,
          }),
          new ServiceError(502, message),
        )
      }
      logger.error('Emergency hub shred proceeding with caller audio still held at the provider', {
        hubId,
        remaining: media.failed.length,
      })
      await audit.log('hubShredProviderMediaRemaining', executedBy, {
        hubId,
        remaining: media.failed.length,
        calls: media.failed.map(f => ({ callId: f.callId, kind: f.kind, error: f.error.slice(0, 200) })),
      }, undefined)
    }

    let fileIds: string[] = []
    let sealedFileCount = 0
    let rowsAffected = 0
    let mirrorMarkerId: string | null = null
    // postgres-js reports affected-row counts on RowList; other drivers may
    // not — the count is informational, never load-bearing.
    const affected = (result: unknown): number =>
      (result as unknown as { count?: number }).count ?? 0

    await retryingDeadlocks(() => this.db.transaction(async (tx) => {
      // A retried attempt starts from nothing: the one that lost changed nothing.
      fileIds = []
      sealedFileCount = 0
      rowsAffected = 0
      mirrorMarkerId = null
      // From here to commit no key material, header or message of this hub is
      // written: every such write holds this lock shared, and the ones already
      // holding it have committed by the time it is granted.
      progress.stage = 'lock-and-collect'
      await lockHubChainExclusive(tx, hubId)

      // Collect the file ids under the lock: routes/uploads.ts used to mirror every
      // file's envelopes into object storage, and such a mirror outlives the
      // database column.
      const fileRows = await tx.execute<{ id: string }>(sql`
        SELECT f.id FROM files f WHERE f.hub_id = ${hubId}
      `)
      fileIds = fileRows.map(r => r.id)
      if (fileIds.length > 0 && !this.blobStorage && !options.emergencyOverride) {
        // Not an outage: this process has no store at all, so no retry of its
        // own could ever delete the mirrors, and the database column is not the
        // only copy of the wrap. The override still destroys the keys, and
        // leaves the queues for a process that has a store.
        const message = 'Blob storage unavailable — cannot shred file envelope mirrors'
        throw new ErasureStageError(
          stageFailure('lock-and-collect', 'blob-store-unavailable', message, { dataChanged: progress.dataChanged }),
          new ServiceError(500, message),
        )
      }

      // Our copy of a recording may be named only by its provider_recordings row
      // (written, but its call not marked yet), and that row goes below. Mark the
      // call, which stays, so the sweep finds the copy. A mark with no copy behind
      // it costs one delete of a missing object, which clears it.
      progress.stage = 'destroy-keys'
      const recordingsLeft = [...new Set(media.failed.filter(f => f.kind === 'call').map(f => f.callId))]
      if (recordingsLeft.length > 0) {
        for (const table of [activeCalls, callRecords]) {
          await tx.update(table).set({ hasRecording: true }).where(and(eq(table.hubId, hubId), inArray(table.callId, recordingsLeft)))
        }
      }

      for (const target of HUB_SHRED_TARGETS) {
        if (target.kind === 'audit-shred') continue
        const predicate = scopePredicate(target.scope, hubId)
        if (target.kind === 'clear-envelopes') {
          const assignments = Object.entries(target.columns).map(([column, value]) => {
            assertClearValue(value)
            return sql`${sql.identifier(column)} = ${sql.raw(value)}`
          })
          const result = await tx.execute(sql`
            UPDATE ${sql.identifier(target.table)}
            SET ${sql.join(assignments, sql`, `)}
            WHERE ${predicate}
          `)
          rowsAffected += affected(result)
        } else {
          const result = await tx.execute(sql`
            DELETE FROM ${sql.identifier(target.table)}
            WHERE ${predicate}
          `)
          rowsAffected += affected(result)
        }
      }

      // Counted after the deletes above, whose trigger wrote them: every format-2
      // file of the hub whose segments may still be in the store.
      const [tombstones] = await tx.execute<{ cnt: string }>(sql`
        SELECT COUNT(*) AS cnt FROM sealed_file_tombstones WHERE hub_id = ${hubId}
      `)
      sealedFileCount = Number(tombstones.cnt)

      progress.stage = 'scrub-audit'
      // Class E — audit: null the content, keep every hash. Never touch
      // entry_hash or previous_entry_hash: the hash is the commitment.
      await tx.execute(sql`
        UPDATE audit_log
        SET details = NULL, actor_pubkey = '[shredded]', erased_at = NOW()
        WHERE hub_id = ${hubId} AND erased_at IS NULL
      `)

      progress.stage = 'mark-shredded'
      // Terminal status, in the same transaction that deleted the wraps — so
      // the two can never disagree. The status is what makes a replayed grant
      // or header write fail (`GroupKeysService.chainInput`).
      await tx.execute(sql`
        UPDATE hubs
        SET status = 'shredded',
            updated_at = NOW()
        WHERE id = ${hubId}
      `)

      // Remove the hub from every remaining user's hub_roles — the purgeHub
      // step-2 statement verbatim. Unlike purgeHub, shred never deletes a user.
      await tx.execute(sql`
        UPDATE users
        SET hub_roles = (
          SELECT COALESCE(jsonb_agg(hr), '[]'::jsonb)
          FROM jsonb_array_elements(hub_roles) AS hr
          WHERE hr->>'hubId' != ${hubId}
        )
        WHERE EXISTS (
          SELECT 1 FROM jsonb_array_elements(hub_roles) AS hr
          WHERE hr->>'hubId' = ${hubId}
        )
      `)

      // Completeness is checked, not assumed: any residue rolls everything
      // back. A partially shredded hub is never reported as shredded.
      progress.stage = 'verify'
      const verification = await this.verifyShredded(hubId, tx)
      if (!verification.complete) {
        throw new HubShredIncompleteError(verification.residue)
      }

      // Recorded on the PLATFORM chain (no hubId) so the shred itself is
      // auditable even though the hub chain's content is now gone. On this
      // transaction: the entry commits with the shred or not at all, and an
      // append on the root pool from inside it is refused (#1208).
      progress.stage = 'record'
      await audit.log('hubShredded', executedBy, { hubId, ...(options.request ? { requestId: options.request.id, attempt: options.request.attempt } : {}) }, undefined, undefined, tx)

      // Marker for the blob-mirror deletion that must happen after commit.
      // A crash or a store failure after the commit leaves this queued, and the
      // envelope revocation worker's retry path re-derives the file ids and finishes
      // the job rather than losing the mirrors silently. It is inserted claimed, so
      // no worker tick runs the deletion this shred is about to run itself.
      if (fileIds.length > 0) {
        const [marker] = await tx
          .insert(envelopeRevocationJobs)
          .values({ scope: 'hub', userId: null, hubId, status: 'queued', lastAttemptedAt: sql`NOW()`, attempts: 1 })
          .returning({ id: envelopeRevocationJobs.id })
        mirrorMarkerId = marker.id
      }
    }), (attempt) => logger.warn('Hub shred lost a lock cycle; running it again', { hubId, attempt }))

    await this.deleteBlobsAfterCommit(hubId, executedBy, audit, fileIds, mirrorMarkerId, sealedFileCount)

    logger.info('Hub shredded', { hubId, rowsAffected, fileMirrors: fileIds.length })
    return { rowsAffected }
  }

  /**
   * Delete what the object store holds of a hub whose shred has COMMITTED, so
   * this never throws: a failure leaves the rows the transaction queued, which
   * their workers retry (see {@link execute}), and is recorded on the platform
   * audit chain. The mirrors go first — they are wraps, the segments ciphertext —
   * and neither failure skips the other.
   */
  private async deleteBlobsAfterCommit(
    hubId: string,
    executedBy: string,
    audit: AuditService,
    fileIds: string[],
    mirrorMarkerId: string | null,
    sealedFileCount: number,
  ): Promise<void> {
    const errors: string[] = []
    const attempt = async (work: () => Promise<void>): Promise<boolean> => {
      try {
        await work()
        return true
      } catch (err) {
        errors.push((err instanceof Error ? err.message : String(err)).slice(0, 200))
        return false
      }
    }

    const mirrorsGone = mirrorMarkerId === null || await attempt(() =>
      holdingRevocationClaim(this.db, mirrorMarkerId, async () => {
        await this.deleteBlobEnvelopeMirrors(fileIds)
        await this.db.execute(sql`
          UPDATE envelope_revocation_jobs SET status = 'completed', completed_at = NOW()
          WHERE id = ${mirrorMarkerId}
        `)
      }))
    // The tombstones stay even on success: the collector removes each one once
    // it has listed that file's prefix empty.
    const segmentsGone = sealedFileCount === 0 || await attempt(async () => {
      if (!this.blobStorage) throw new ServiceError(500, 'Blob storage unavailable — cannot delete file segments')
      await deleteBlobPrefix(this.blobStorage, hubPrefix(hubId))
    })
    if (errors.length === 0) return

    const remaining = {
      hubId,
      fileMirrors: mirrorsGone ? 0 : fileIds.length,
      sealedFiles: segmentsGone ? 0 : sealedFileCount,
      errors,
    }
    logger.error('Hub shredded, but the object store still holds blobs of it; they are queued for deletion', remaining)
    try {
      await audit.log('hubShredBlobsRemaining', executedBy, remaining)
    } catch (err) {
      logger.error('Could not audit the blobs left by a hub shred', { hubId, error: err })
    }
  }

  /**
   * A store written before #4151 holds a mirror of every file's envelopes (nothing
   * writes or reads them now). Clearing the column alone would leave a fully usable
   * wrap in the object store, so the shred would be a lie.
   */
  async deleteBlobEnvelopeMirrors(fileIds: string[]): Promise<void> {
    if (!this.blobStorage) {
      throw new ServiceError(500, 'Blob storage unavailable — cannot delete envelope mirrors')
    }
    for (const id of fileIds) {
      await this.blobStorage.delete(`files/${id}/envelopes`)
      await this.blobStorage.delete(`files/${id}/metadata`)
    }
  }

  /**
   * Completeness assertion, over HUB_SHRED_TARGETS: no in-scope row of a
   * `delete-rows` target may remain, and no `clear-envelopes` column may hold a
   * value. Returns the surviving tables and table.column entries.
   */
  async verifyShredded(
    hubId: string,
    tx?: Pick<Database, 'execute'>,
  ): Promise<{ complete: true } | { complete: false; residue: string[] }> {
    const db = tx ?? this.db
    const residue: string[] = []
    const remains = async (table: string, predicate: SQL): Promise<boolean> => {
      const [row] = await db.execute<{ cnt: string }>(sql`SELECT COUNT(*) AS cnt FROM ${sql.identifier(table)} WHERE ${predicate}`)
      return Number(row.cnt) > 0
    }

    for (const target of HUB_SHRED_TARGETS) {
      if (target.kind === 'audit-shred') continue
      const predicate = scopePredicate(target.scope, hubId)
      if (target.kind === 'delete-rows') {
        if (await remains(target.table, predicate)) residue.push(target.table)
        continue
      }
      for (const [column, value] of Object.entries(target.columns)) {
        const live = value === 'NULL'
          ? sql`${sql.identifier(column)} IS NOT NULL`
          : sql`${sql.identifier(column)} IS NOT NULL AND ${sql.identifier(column)}::text NOT IN ('[]', 'null')`
        if (await remains(target.table, sql`${predicate} AND ${live}`)) residue.push(`${target.table}.${column}`)
      }
    }

    return residue.length === 0 ? { complete: true } : { complete: false, residue }
  }
}
