/**
 * The one deletion routine (spec 2026-11-25-v2-retention-and-deletion §5.1,
 * issue #2186).
 *
 * Retention, a user's delete, caller erasure, record shred and hub deletion all
 * delete in ONE order:
 *
 *   1. provider-held media   (while the credentials that reach it still exist)
 *   2. our blobs             (object storage: a blob is found by the row that
 *                             names it, so it goes before the row)
 *   3. headers and tokens
 *   4. rows
 *   5. credentials and keys  (hub deletion only)
 *
 * Each step takes the subjects that survived the steps before it and answers
 * with the ones it could NOT delete. A subject a step fails is carried no
 * further: its rows stay, so the next run finds it again and retries. Nothing
 * is reported deleted while an earlier step is pending for it. A step that
 * fails is recorded in `deletion_pending` (counts only), and one that is still
 * failing after the retry budget raises the provider-media incident (#2353).
 *
 * Why steps return the FAILED ids rather than throw: a purge covers thousands of
 * subjects, and one blob the store will not delete must not hold the rest of a
 * hub's expired data hostage. The failure is loud (logged, recorded, an incident)
 * and exact (the subject keeps all its rows), not silent and not total.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { deletionPending, files, sealedFileTombstones, sealedFiles } from '../db/schema'
import { filePrefix } from '@protocol/schemas/sealed-files'
import type { BlobListPage, BlobStorage } from '../types'
import { BlobStoreTimeoutError } from '../lib/blob-deadline'
import { ServiceError } from './service-error'
import type { SealedRecordingEraser } from './call-recordings'
import type { IncidentService } from './incidents'
import { createLogger } from '../lib/logger'

const logger = createLogger('services.deletion')

export const DELETION_STEPS = ['provider-media', 'blobs', 'headers', 'rows', 'credentials'] as const
export type DeletionStep = (typeof DELETION_STEPS)[number]

/**
 * How many runs a step may stay failed before the incident is raised. The
 * retention purge runs daily, so three runs is three days of a blob or
 * recording the store would not delete.
 */
export const DELETION_RETRY_BUDGET = 3

/** A step: given the subjects still being deleted, answer with the ones it could not delete. */
export interface DeletionStepRunner<Id extends string> {
  step: DeletionStep
  run(ids: readonly Id[]): Promise<readonly Id[]>
}

export interface DeletionOutcome<Id extends string> {
  /** Subjects every step succeeded for. */
  deleted: Id[]
  /** Subjects held at a step, and how many per step. Counts only. */
  held: Partial<Record<DeletionStep, number>>
}

/**
 * The two places file blobs live in the one bucket, which the orphan report walks in this order:
 * `files/<file id>/…` (legacy) and `hubs/<hub>/files/<file id>/…` (sealed v2, `segmentKey`).
 */
const ORPHAN_PREFIXES = { files: 'files/', sealed: 'hubs/' } as const
const SEALED_FILE_KEY = /^hubs\/([^/]+)\/files\/([^/]+)\//

/** An orphan younger than this is left alone: an upload mid-flight has no row yet (spec R8). */
export const ORPHAN_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000

export interface OrphanScan {
  scanned: number
  orphans: BlobObject[]
  orphanBytes: number
  /** Orphans older than {@link ORPHAN_MIN_AGE_MS}. */
  deletable: BlobObject[]
  nextCursor?: string
}

type BlobObject = BlobListPage['objects'][number]

/** A report cursor is `<which prefix>:<the store's cursor within it>`. */
function parseOrphanCursor(cursor?: string): { space: keyof typeof ORPHAN_PREFIXES; after?: string } {
  if (cursor === undefined) return { space: 'files' }
  const [, space, after] = /^(files|sealed):(.*)$/s.exec(cursor) ?? []
  if (space !== 'files' && space !== 'sealed') throw new ServiceError(400, 'Unknown orphan report cursor')
  return { space, after: after || undefined }
}

export interface DeletionServiceDeps {
  /** Object storage. Without it a subject with blobs is held, never reported deleted. */
  blobs?: Pick<BlobStorage, 'delete' | 'list'>
  incidents?: Pick<IncidentService, 'signal' | 'signalPlatform'>
}

export class DeletionService {
  constructor(
    protected db: Database,
    private readonly deps: DeletionServiceDeps = {},
  ) {}

  /**
   * Run `steps` in order over `ids`. `scope` names what asked for the deletion
   * (`retention:messages`, `hub`, `user`, …) and `hubId` the hub it concerns
   * ('' for a platform-wide one).
   */
  async execute<Id extends string>(
    scope: string,
    hubId: string,
    ids: readonly Id[],
    steps: readonly DeletionStepRunner<Id>[],
  ): Promise<DeletionOutcome<Id>> {
    const held: Partial<Record<DeletionStep, number>> = {}
    let surviving: readonly Id[] = ids

    for (const runner of steps) {
      if (surviving.length === 0) {
        // Nothing left to do at this step: a standing failure here is resolved.
        await this.clearPending(scope, hubId, runner.step)
        continue
      }
      let failed: readonly Id[]
      try {
        failed = await runner.run(surviving)
      } catch (err) {
        // A step that throws held every subject it was handed: fail loud, delete nothing further for them.
        logger.error('Deletion step failed', { scope, hubId, step: runner.step, subjects: surviving.length, error: err })
        failed = surviving
      }
      if (failed.length > 0) {
        held[runner.step] = failed.length
        await this.recordPending(scope, hubId, runner.step, failed.length)
        const failedSet = new Set<string>(failed)
        surviving = surviving.filter((id) => !failedSet.has(id))
      } else {
        await this.clearPending(scope, hubId, runner.step)
      }
    }

    return { deleted: [...surviving], held }
  }

  // ---------------------------------------------------------------------------
  // Step 2: our blobs
  // ---------------------------------------------------------------------------

  /**
   * Delete every object a file owns: `files/<id>/…` (the assembled content,
   * the envelope and metadata mirrors, and any chunk an interrupted upload left
   * behind). The objects are found by LISTING the file's prefix, not by a
   * hard-coded key set, so a key a later release adds is still collected.
   * Answers with the file ids it could not clear; the caller keeps their rows.
   */
  async deleteFileBlobs(fileIds: readonly string[]): Promise<string[]> {
    if (fileIds.length === 0) return []
    const blobs = this.deps.blobs
    if (!blobs) {
      logger.error('Object storage is not configured: file blobs cannot be deleted', { files: fileIds.length })
      return [...fileIds]
    }
    const failed: string[] = []
    for (const [i, id] of fileIds.entries()) {
      try {
        await this.deletePrefix(blobs, `files/${id}/`)
      } catch (err) {
        logger.error('Could not delete a file blob', { error: err })
        failed.push(id)
        // A store that stopped answering is not asked once per file.
        if (err instanceof BlobStoreTimeoutError) return [...failed, ...fileIds.slice(i + 1)]
      }
    }
    return failed
  }

  private async deletePrefix(blobs: Pick<BlobStorage, 'delete' | 'list'>, prefix: string): Promise<void> {
    let cursor: string | undefined
    do {
      const page = await blobs.list(prefix, { cursor, limit: 1000 })
      for (const object of page.objects) await blobs.delete(object.key)
      cursor = page.nextCursor
    } while (cursor)
  }

  /**
   * The §5.1 sequence for a set of file rows: blobs, then rows. Used wherever a
   * file is deleted outside a parent's own purge (stale uploads, orphans).
   */
  async deleteFiles(scope: string, hubId: string, fileIds: readonly string[]): Promise<DeletionOutcome<string>> {
    return this.execute(scope, hubId, fileIds, [
      { step: 'blobs', run: (ids) => this.deleteFileBlobs(ids) },
      {
        step: 'rows',
        run: async (ids) => {
          await this.db.delete(files).where(inArray(files.id, [...ids]))
          return []
        },
      },
    ])
  }

  // ---------------------------------------------------------------------------
  // Orphans (R8): blobs no row names
  // ---------------------------------------------------------------------------

  /**
   * One page of the orphan report: the blobs under one of {@link ORPHAN_PREFIXES}
   * whose file the database does not name. Bounded and paginated — the store is
   * listed a page at a time, never whole, and the cursor carries on from the
   * legacy prefix to the sealed one. Reports counts and bytes; it deletes
   * nothing. A blob is `deletable` only once it is older than
   * {@link ORPHAN_MIN_AGE_MS}, so an upload whose row is not yet written is never
   * collected.
   */
  async scanOrphans(opts: { cursor?: string; limit?: number } = {}): Promise<OrphanScan> {
    const blobs = this.deps.blobs
    if (!blobs) throw new ServiceError(503, 'Object storage is not configured')
    const { space, after } = parseOrphanCursor(opts.cursor)
    const page = await blobs.list(ORPHAN_PREFIXES[space], { cursor: after, limit: opts.limit ?? 500 })
    const orphans = space === 'files' ? await this.unnamedLegacy(page.objects) : await this.unnamedSealed(page.objects)
    const youngest = Date.now() - ORPHAN_MIN_AGE_MS
    return {
      scanned: page.objects.length,
      orphans,
      orphanBytes: orphans.reduce((n, o) => n + o.size, 0),
      deletable: orphans.filter((o) => o.lastModified.getTime() < youngest),
      nextCursor: page.nextCursor ? `${space}:${page.nextCursor}` : space === 'files' ? 'sealed:' : undefined,
    }
  }

  /** The legacy blobs whose file id no `files` row names. */
  private async unnamedLegacy(objects: BlobObject[]): Promise<BlobObject[]> {
    const idOf = (o: BlobObject) => o.key.slice(ORPHAN_PREFIXES.files.length).split('/')[0]
    const rows = await this.db.select({ id: files.id }).from(files).where(inArray(files.id, [...new Set(objects.map(idOf))]))
    const known = new Set(rows.map((r) => r.id))
    return objects.filter((o) => !known.has(idOf(o)))
  }

  /**
   * The sealed blobs whose hub and file id neither a `sealed_files` row nor a
   * tombstone names (a tombstoned prefix is the collector's to delete). A key
   * under `hubs/` that is not a file's is never an orphan.
   */
  private async unnamedSealed(objects: BlobObject[]): Promise<BlobObject[]> {
    const fileBlobs = objects.flatMap((object) => {
      const [, hubId, fileId] = SEALED_FILE_KEY.exec(object.key) ?? []
      return hubId && fileId ? [{ object, hubId, fileId }] : []
    })
    const ids = [...new Set(fileBlobs.map((b) => b.fileId))]
    // One statement, so one snapshot: a delete moves a file's name from its row
    // to a tombstone, and two reads could miss it in both.
    const named = await this.db
      .select({ hubId: sealedFiles.hubId, fileId: sealedFiles.id })
      .from(sealedFiles)
      .where(inArray(sealedFiles.id, ids))
      .union(
        this.db
          .select({ hubId: sealedFileTombstones.hubId, fileId: sealedFileTombstones.fileId })
          .from(sealedFileTombstones)
          .where(inArray(sealedFileTombstones.fileId, ids)),
      )
    const known = new Set(named.map((n) => filePrefix(n.hubId, n.fileId)))
    return fileBlobs.filter((b) => !known.has(filePrefix(b.hubId, b.fileId))).map((b) => b.object)
  }

  /**
   * Delete the deletable orphans of the page the operator was shown. The page is
   * re-scanned, and the delete is refused unless it still holds exactly the
   * `expectedDeletable` the operator confirmed: a confirmation is for what was
   * shown, never for whatever is there now.
   */
  async deleteOrphans(opts: { cursor?: string; limit?: number; expectedDeletable: number }): Promise<{ deleted: number; nextCursor?: string }> {
    const blobs = this.deps.blobs
    if (!blobs) throw new ServiceError(503, 'Object storage is not configured')
    const scan = await this.scanOrphans(opts)
    if (scan.deletable.length !== opts.expectedDeletable) {
      throw new ServiceError(
        409,
        `The orphan listing changed since it was reported (${scan.deletable.length} deletable now, ${opts.expectedDeletable} confirmed): run the report again`,
      )
    }
    for (const object of scan.deletable) await blobs.delete(object.key)
    return { deleted: scan.deletable.length, nextCursor: scan.nextCursor }
  }

  // ---------------------------------------------------------------------------
  // deletion_pending
  // ---------------------------------------------------------------------------

  /** What is currently held, for the lifetime report and for tests. Counts only. */
  async listPending(hubId?: string): Promise<(typeof deletionPending.$inferSelect)[]> {
    return hubId === undefined
      ? this.db.select().from(deletionPending)
      : this.db.select().from(deletionPending).where(eq(deletionPending.hubId, hubId))
  }

  private async recordPending(scope: string, hubId: string, step: DeletionStep, count: number): Promise<void> {
    const [row] = await this.db
      .insert(deletionPending)
      .values({ scope, hubId, step, pendingCount: count })
      .onConflictDoUpdate({
        target: [deletionPending.scope, deletionPending.hubId, deletionPending.step],
        set: {
          pendingCount: count,
          attempts: sql`${deletionPending.attempts} + 1`,
          lastAttemptAt: new Date(),
        },
      })
      .returning()
    if (row && row.attempts >= DELETION_RETRY_BUDGET && !row.incidentRaisedAt) {
      await this.raiseIncident(scope, hubId, step)
    }
  }

  private async clearPending(scope: string, hubId: string, step: DeletionStep): Promise<void> {
    await this.db
      .delete(deletionPending)
      .where(and(eq(deletionPending.scope, scope), eq(deletionPending.hubId, hubId), eq(deletionPending.step, step)))
  }

  /**
   * The retry budget is spent: tell the people responsible (#2353). The incident
   * carries the hub, the category and the kind only. Stamped on the row so one
   * stuck deletion raises one incident, not one per run.
   */
  private async raiseIncident(scope: string, hubId: string, step: DeletionStep): Promise<void> {
    const incidents = this.deps.incidents
    if (!incidents) return
    try {
      if (hubId) await incidents.signal(hubId, 'provider-media', 'delete_failed')
      else await incidents.signalPlatform('provider-media', 'delete_failed')
      await this.db
        .update(deletionPending)
        .set({ incidentRaisedAt: new Date() })
        .where(and(eq(deletionPending.scope, scope), eq(deletionPending.hubId, hubId), eq(deletionPending.step, step)))
    } catch (err) {
      logger.error('Could not raise the deletion-pending incident', { scope, hubId, step, error: err })
    }
  }
}

/**
 * Every blob a hub holds, deleted before the rows that name them go (§5.1 step 2,
 * issue #1620 gap 2): the server's sealed call recordings AND the ciphertext of
 * every file. Handed to `HubService.deleteHub` / `purgeHub` as the eraser they
 * already require, so a path that drops a hub cannot omit it.
 *
 * Throws a 502 naming a COUNT, with nothing deleted from the database, when the
 * store will not delete a file: the file rows are what name those blobs, so
 * dropping them first would orphan the ciphertext for good.
 */
export class HubBlobEraser implements SealedRecordingEraser {
  constructor(
    private readonly db: Database,
    private readonly deletion: DeletionService,
    private readonly recordings: SealedRecordingEraser,
  ) {}

  async eraseForHub(hubId: string): Promise<void> {
    await this.recordings.eraseForHub(hubId)
    const rows = await this.db.select({ id: files.id }).from(files).where(eq(files.hubId, hubId))
    const failed = await this.deletion.deleteFileBlobs(rows.map((r) => r.id))
    if (failed.length > 0) {
      throw new ServiceError(
        502,
        `${failed.length} stored file(s) could not be deleted, so nothing was removed — the object store refused or is unavailable`,
      )
    }
  }
}
