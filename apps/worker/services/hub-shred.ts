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
 * A format-1 envelope is not written by a service that could forget that lock:
 * the tables holding one carry a trigger (`hub_shred_write_guard`, migration
 * 20261228123013) that takes the same lock shared and refuses a live envelope on
 * a shredded hub, so a note, file, call record, case or contact written around the
 * shred is either cleared by it or refused (#3666).
 * The statement set is not written here — it is *derived* from
 * HUB_SHRED_TARGETS, whose HubScope type admits exactly two predicate shapes,
 * both of which bind the hub id. Cross-hub reach is unrepresentable, not
 * merely tested against.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { activeCalls, callRecords, envelopeRevocationJobs } from '../db/schema'
import {
  HUB_KEY_MATERIAL_TABLES,
  HUB_SHRED_TARGETS,
  type EnvelopeClearValue,
  type HubScope,
} from './hub-shred-targets'
import { deleteBlobPrefix } from '../lib/blob-prefix'
import type { BlobStorage } from '../types'
import { hubPrefix } from '@protocol/schemas/sealed-files'
import type { AuditService } from './audit'
import { lockHubChainExclusive } from './hub-chain'
import type { ProviderMediaEraser } from './provider-recordings'
import { HubNotFoundError, ServiceError } from './service-error'
import { createLogger } from '../lib/logger'
import { isDeadlockError } from '../lib/db-errors'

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

/**
 * How often the shred's transaction runs when PostgreSQL picks it as the loser of
 * a lock cycle. A writer that locked a row before reaching the write guard's
 * lock, and the shred waiting for that row while holding the lock, are such a
 * cycle; the loser either is the writer, whose request fails and is refused on
 * retry, or the shred, which has changed nothing and runs again.
 */
const SHRED_DEADLOCK_ATTEMPTS = 3

export interface ShredOptions {
  /**
   * A co-approved emergency shred destroys the keys even when the provider
   * will not delete its recordings: a third party's outage must not keep a
   * hub readable under the threat the override exists for. What is left at
   * the provider is recorded on the PLATFORM audit chain, which outlives
   * the shred, so it is never silently forgotten.
   */
  emergencyOverride?: boolean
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
   *    `envelope_revocation_jobs`, finished by the envelope-revocation worker;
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
    try {
      return await this.run(hubId, executedBy, audit, providerMedia, options)
    } catch (err) {
      await this.reportFailure(hubId, executedBy, audit, err)
      throw err
    }
  }

  /**
   * A shred that did not complete is reported where the operator looks, whatever
   * stopped it — the completeness assertion above all (#3666). The worker marks the
   * request `failed`, which opens the erasure-failed incident; this adds the reason,
   * and the residue the assertion named, to the platform audit chain, which outlives
   * the hub. The transaction rolled back, so the hub is exactly as it was.
   */
  private async reportFailure(hubId: string, executedBy: string, audit: AuditService, err: unknown): Promise<void> {
    logger.error('Hub shred failed; the hub is unchanged', { hubId, error: err })
    try {
      await audit.log('hubShredFailed', executedBy, {
        hubId,
        reason: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        ...(err instanceof HubShredIncompleteError ? { residue: err.residue } : {}),
      })
    } catch (auditErr) {
      logger.error('Could not audit a failed hub shred', { hubId, error: auditErr })
    }
  }

  private async run(
    hubId: string,
    executedBy: string,
    audit: AuditService,
    providerMedia: ProviderMediaEraser,
    options: ShredOptions,
  ): Promise<{ rowsAffected: number }> {
    const [hub] = await this.db.execute(
      sql`SELECT id, status FROM hubs WHERE id = ${hubId}`,
    )
    if (!hub) throw new HubNotFoundError()

    // Caller audio the telephony provider still holds is plaintext on a third
    // party's disk: no key this shred destroys protects it, so it has to be
    // deleted THERE (#2297). It goes first, because the transaction below
    // deletes provider_configs — after which the hub's provider could no longer
    // be asked. A shred that cannot reach that audio is not reported done.
    const media = await providerMedia.deleteForHub(hubId)
    if (media.failed.length > 0) {
      if (!options.emergencyOverride) {
        throw new ServiceError(
          502,
          `Hub shred refused: the telephony provider still holds ${media.failed.length} recording(s) it did not delete — ${media.failed[0].error}`,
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

    await this.transactionRetryingDeadlocks(hubId, async (tx) => {
      // A retried attempt starts from nothing: the one that lost changed nothing.
      fileIds = []
      sealedFileCount = 0
      rowsAffected = 0
      mirrorMarkerId = null
      // From here to commit no key material, header or message of this hub is
      // written: every such write holds this lock shared, and the ones already
      // holding it have committed by the time it is granted.
      await lockHubChainExclusive(tx, hubId)

      // Collect the file ids under the lock, because routes/uploads.ts mirrors
      // every file's envelopes into object storage and the mirror outlives the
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
        throw new ServiceError(500, 'Blob storage unavailable — cannot shred file envelope mirrors')
      }

      // Our copy of a recording may be named only by its provider_recordings row
      // (written, but its call not marked yet), and that row goes below. Mark the
      // call, which stays, so the sweep finds the copy. A mark with no copy behind
      // it costs one delete of a missing object, which clears it.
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

      // Class E — audit: null the content, keep every hash. Never touch
      // entry_hash or previous_entry_hash: the hash is the commitment.
      await tx.execute(sql`
        UPDATE audit_log
        SET details = NULL, actor_pubkey = '[shredded]', erased_at = NOW()
        WHERE hub_id = ${hubId} AND erased_at IS NULL
      `)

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
      const verification = await this.verifyShredded(hubId, tx)
      if (!verification.complete) {
        throw new HubShredIncompleteError(verification.residue)
      }

      // Recorded on the PLATFORM chain (no hubId) so the shred itself is
      // auditable even though the hub chain's content is now gone. On this
      // transaction: the entry commits with the shred or not at all, and an
      // append on the root pool from inside it is refused (#1208).
      await audit.log('hubShredded', executedBy, { hubId }, undefined, undefined, tx)

      // Marker for the blob-mirror deletion that must happen after commit.
      // A crash or a store failure after the commit leaves this queued, and the
      // envelope revocation worker's retry path re-derives the file ids and finishes
      // the job rather than losing the mirrors silently.
      if (fileIds.length > 0) {
        const [marker] = await tx
          .insert(envelopeRevocationJobs)
          .values({ scope: 'hub', userId: null, hubId, status: 'queued' })
          .returning({ id: envelopeRevocationJobs.id })
        mirrorMarkerId = marker?.id ?? null
      }
    })

    await this.deleteBlobsAfterCommit(hubId, executedBy, audit, fileIds, mirrorMarkerId, sealedFileCount)

    logger.info('Hub shredded', { hubId, rowsAffected, fileMirrors: fileIds.length })
    return { rowsAffected }
  }

  private async transactionRetryingDeadlocks(
    hubId: string,
    work: Parameters<Database['transaction']>[0],
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.db.transaction(work)
        return
      } catch (err) {
        if (attempt >= SHRED_DEADLOCK_ATTEMPTS || !isDeadlockError(err)) throw err
        logger.warn('Hub shred lost a lock cycle; running it again', { hubId, attempt })
      }
    }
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

    const mirrorsGone = fileIds.length === 0 || await attempt(async () => {
      await this.deleteBlobEnvelopeMirrors(fileIds)
      await this.db.execute(sql`
        UPDATE envelope_revocation_jobs SET status = 'completed', completed_at = NOW()
        WHERE id = ${mirrorMarkerId}
      `)
    })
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
   * routes/uploads.ts mirrors every file's envelopes into object storage. The
   * database column is not the only copy: clearing it alone leaves a fully
   * usable wrap in RustFS, so the shred would be a lie.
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
   * Completeness assertion: zero in-scope rows of any `clear-envelopes` target
   * in HUB_SHRED_TARGETS may retain a value, and no row of
   * HUB_KEY_MATERIAL_TABLES may remain for the hub. (The other `delete-rows`
   * targets are not re-counted here.) Returns the surviving tables and
   * table.column entries.
   */
  async verifyShredded(
    hubId: string,
    tx?: Pick<Database, 'execute'>,
  ): Promise<{ complete: true } | { complete: false; residue: string[] }> {
    const db = tx ?? this.db
    const residue: string[] = []

    for (const table of HUB_KEY_MATERIAL_TABLES) {
      const keyRows = await db.execute(sql`
        SELECT COUNT(*) AS cnt FROM ${sql.identifier(table)} WHERE hub_id = ${hubId}
      `)
      if (Number((keyRows[0] as { cnt: string }).cnt) > 0) residue.push(table)
    }

    for (const target of HUB_SHRED_TARGETS) {
      if (target.kind !== 'clear-envelopes') continue
      const predicate = scopePredicate(target.scope, hubId)
      for (const [column, value] of Object.entries(target.columns)) {
        if (value === 'NULL') {
          const rows = await db.execute(sql`
            SELECT COUNT(*) AS cnt FROM ${sql.identifier(target.table)}
            WHERE ${predicate} AND ${sql.identifier(column)} IS NOT NULL
          `)
          if (Number((rows[0] as { cnt: string }).cnt) > 0) {
            residue.push(`${target.table}.${column}`)
          }
        } else {
          const rows = await db.execute(sql`
            SELECT COUNT(*) AS cnt FROM ${sql.identifier(target.table)}
            WHERE ${predicate}
              AND ${sql.identifier(column)} IS NOT NULL
              AND ${sql.identifier(column)}::text NOT IN ('[]', 'null')
          `)
          if (Number((rows[0] as { cnt: string }).cnt) > 0) {
            residue.push(`${target.table}.${column}`)
          }
        }
      }
    }

    return residue.length === 0 ? { complete: true } : { complete: false, residue }
  }
}
