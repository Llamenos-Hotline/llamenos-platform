/**
 * CasesService — replaces CaseDO.
 *
 * E2EE case/record/event storage with contact linking, interactions,
 * evidence chain-of-custody, report linking, and event management.
 * All state is stored in PostgreSQL via Drizzle ORM.
 *
 * PostgreSQL indexes replace the DO's manual KV indexes:
 * - case_records: hub_id, entity_type_id, case_number (unique), assigned_to (GIN)
 * - events: hub_id, parent_event_id
 *
 * Status, severity and category are NOT server-visible: they live in the sealed
 * summary and are filtered by the client (#2779).
 * - case_contacts: composite PK (case_id, contact_id)
 * - case_events: composite PK (case_id, event_id)
 * - report_events: composite PK (report_id, event_id)
 * - report_cases: composite PK (report_id, case_id)
 * - case_interactions: case_id+created_at, source_id, case_id+interaction_type
 * - evidence: case_id
 * - custody_entries: evidence_id+timestamp
 */
import { clearTables } from '../db/reset-tables'
import { eq, and, desc, asc, sql, count, isNull, inArray, type SQL } from 'drizzle-orm'
import type { Database } from '../db'
import {
  caseRecords,
  events,
  caseContacts,
  caseEvents,
  reportEvents,
  reportCases,
  caseInteractions,
  evidence,
  custodyEntries,
  entityTypeDefinitions,
  contacts,
  sealedFiles,
} from '../db/schema'
import { conversations, files } from '../db/schema/conversations'
import type { DeletionService } from './deletion'
import type { SealedFilesService } from './sealed-files'
import { createLogger } from '../lib/logger'
import type { ConvertFromReportResponse } from '@protocol/schemas/records'
import { ServiceError } from './service-error'
import { isCrossHubSharingEnabled } from './system-settings-row'
import { destructiveResetRefusal, type DevSurfacesEnv } from '../lib/dev-surfaces'
import type { CreateRecordBody, RecordContact } from '@protocol/schemas/records'
import type { MergeRecordsResponse } from '@protocol/schemas/entity-merge'
import type { CaseEvent, CreateEventBody } from '@protocol/schemas/events'
import type { CaseInteraction, CreateInteractionBody } from '@protocol/schemas/interactions'
import type { RecipientEnvelope } from '@protocol/schemas/common'


// ---------------------------------------------------------------------------
// Inferred row types from Drizzle schema
// ---------------------------------------------------------------------------

type CaseRecordRow = typeof caseRecords.$inferSelect
type EventRow = typeof events.$inferSelect
type CaseContactRow = typeof caseContacts.$inferSelect
type CaseEventRow = typeof caseEvents.$inferSelect
type ReportEventRow = typeof reportEvents.$inferSelect
type ReportCaseRow = typeof reportCases.$inferSelect
type InteractionRow = typeof caseInteractions.$inferSelect
type EvidenceRow = typeof evidence.$inferSelect
type CustodyEntryRow = typeof custodyEntries.$inferSelect

// The join tables key the record as `case_id`; the protocol names it `recordId`.
// A link row is never a response on its own — these are its wire shapes.

export function toRecordContact(row: CaseContactRow): RecordContact {
  return {
    recordId: row.caseId,
    contactId: row.contactId,
    role: row.role ?? '',
    addedAt: row.addedAt.toISOString(),
    addedBy: row.addedBy,
  }
}

export function toCaseEvent(row: CaseEventRow): CaseEvent {
  return {
    recordId: row.caseId,
    eventId: row.eventId,
    linkedAt: row.linkedAt.toISOString(),
    linkedBy: row.linkedBy,
  }
}

/**
 * A timeline entry in its wire shape: a column the entry does not use is absent, never null.
 */
export function toCaseInteraction(row: InteractionRow): CaseInteraction {
  return {
    id: row.id,
    caseId: row.caseId,
    interactionType: row.interactionType,
    authorPubkey: row.authorPubkey,
    interactionTypeHash: row.interactionTypeHash,
    createdAt: row.createdAt.toISOString(),
    ...(row.sourceId !== null && { sourceId: row.sourceId }),
    ...(row.encryptedContent !== null && { encryptedContent: row.encryptedContent }),
    ...(row.contentEnvelopes !== null && { contentEnvelopes: row.contentEnvelopes }),
  }
}

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface ListCasesInput {
  hubId: string
  page?: number
  limit?: number
  assignedTo?: string
  entityTypeId?: string
  parentRecordId?: string
  /**
   * Widen the list past `hubId` to other hubs. The caller's authority over each
   * of those hubs is decided by the route, not here: `hubIds` is the set of
   * hubs in which they hold `cases:read-cross-hub` (`null` = every hub, a
   * super-admin), and a row is returned only if it is in that set AND sealed
   * to `requestingPubkey`. An envelope alone is never the entitlement: a
   * removed member's pubkey stays in old envelopes until they are rewrapped.
   */
  crossHub?: { hubIds: string[] | null; requestingPubkey: string }
  blindIndexToken?: string
  blindIndexField?: string
}

export interface ListEventsInput {
  hubId: string
  page?: number
  limit?: number
  eventTypeHash?: string
  parentEventId?: string
  startAfter?: string
  startBefore?: string
}

export interface ListInteractionsInput {
  caseId: string
  page?: number
  limit?: number
  interactionTypeHash?: string
  after?: string
  before?: string
}

// ---------------------------------------------------------------------------
// CasesService
// ---------------------------------------------------------------------------

const logger = createLogger('services.cases')

/** What deleting a case needs to erase the files attached to it. */
export interface CasesServiceDeps {
  /** The one deletion routine: blobs before rows, a failure holds the subject (#2186). */
  deletion: Pick<DeletionService, 'execute' | 'deleteFileBlobs'>
  /** The sealed (v2) files of a case, blobs and rows. */
  sealedFiles: Pick<SealedFilesService, 'deleteParentFiles'>
}

export class CasesService {
  constructor(
    protected db: Database,
    private readonly deps: CasesServiceDeps,
  ) {}

  // =========================================================================
  // Hub binding of body-supplied ids (#2605)
  // =========================================================================
  //
  // Nothing in the schema ties these ids to a hub (no FK), so a record's
  // references are bound HERE, by the hub of the record being written — which
  // the caller takes from the authenticated path, never from the body. An id
  // that names another hub's row and an id that names nothing are the same
  // answer: 404, with the same text.

  private async assertEntityTypeInHub(hubId: string, entityTypeId: string): Promise<void> {
    const rows = await this.db
      .select({ id: entityTypeDefinitions.id })
      .from(entityTypeDefinitions)
      .where(and(eq(entityTypeDefinitions.id, entityTypeId), eq(entityTypeDefinitions.hubId, hubId)))
      .limit(1)
    if (rows.length === 0) throw new ServiceError(404, 'Entity type not found')
  }

  private async assertParentRecordInHub(hubId: string, parentRecordId: string): Promise<void> {
    const rows = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(and(eq(caseRecords.id, parentRecordId), eq(caseRecords.hubId, hubId)))
      .limit(1)
    if (rows.length === 0) throw new ServiceError(404, 'Parent record not found')
  }

  private async assertContactsInHub(hubId: string, contactIds: string[]): Promise<void> {
    const wanted = [...new Set(contactIds)]
    if (wanted.length === 0) return
    const rows = await this.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(inArray(contacts.id, wanted), eq(contacts.hubId, hubId)))
    if (rows.length !== wanted.length) throw new ServiceError(404, 'Contact not found')
  }

  private async assertReportInHub(hubId: string, reportId: string): Promise<void> {
    const rows = await this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.id, reportId), eq(conversations.hubId, hubId)))
      .limit(1)
    if (rows.length === 0) throw new ServiceError(404, 'Report not found')
  }

  // =========================================================================
  // Case Record CRUD
  // =========================================================================

  async create(
    input: CreateRecordBody & {
      hubId: string
      createdBy: string
      caseNumber?: string
    },
  ): Promise<CaseRecordRow> {
    // Every reference is checked against the record's hub BEFORE anything is
    // written, so a refused request leaves no half-built record behind.
    await this.assertEntityTypeInHub(input.hubId, input.entityTypeId)
    if (input.parentRecordId) {
      await this.assertParentRecordInHub(input.hubId, input.parentRecordId)
    }
    await this.assertContactsInHub(input.hubId, (input.contactLinks ?? []).map((l) => l.contactId))

    const [record] = await this.db
      .insert(caseRecords)
      .values({
        hubId: input.hubId,
        entityTypeId: input.entityTypeId,
        caseNumber: input.caseNumber ?? null,
        assignedTo: input.assignedTo ?? [],
        blindIndexes: input.blindIndexes ?? {},
        encryptedSummary: input.encryptedSummary,
        summaryEnvelopes: input.summaryEnvelopes,
        encryptedFields: input.encryptedFields ?? null,
        fieldEnvelopes: input.fieldEnvelopes ?? null,
        encryptedPii: input.encryptedPII ?? null,
        piiEnvelopes: input.piiEnvelopes ?? null,
        contactCount: 0,
        interactionCount: 0,
        fileCount: 0,
        reportCount: 0,
        eventIds: [],
        reportIds: [],
        parentRecordId: input.parentRecordId ?? null,
        createdBy: input.createdBy,
      })
      .returning()

    // Create initial contact links atomically
    if (input.contactLinks && input.contactLinks.length > 0) {
      const now = new Date()
      await this.db.insert(caseContacts).values(
        input.contactLinks.map((link) => ({
          caseId: record.id,
          contactId: link.contactId,
          role: link.role,
          addedAt: now,
          addedBy: input.createdBy,
        })),
      )

      // Update contact count
      await this.db
        .update(caseRecords)
        .set({ contactCount: input.contactLinks.length })
        .where(eq(caseRecords.id, record.id))

      record.contactCount = input.contactLinks.length
    }

    return record
  }

  async get(id: string): Promise<CaseRecordRow> {
    const rows = await this.db
      .select()
      .from(caseRecords)
      .where(eq(caseRecords.id, id))

    if (rows.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }
    return rows[0]
  }

  async update(
    id: string,
    input: Partial<CreateRecordBody> & {
      statusChangeTypeHash?: string
      statusChangeContent?: string
      statusChangeEnvelopes?: RecipientEnvelope[]
      closedAt?: string
      authorPubkey?: string
    },
  ): Promise<CaseRecordRow> {
    const existing = await this.db
      .select()
      .from(caseRecords)
      .where(eq(caseRecords.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }
    const now = new Date()

    const values: Record<string, unknown> = { updatedAt: now }

    if (input.assignedTo !== undefined) values.assignedTo = input.assignedTo
    if (input.blindIndexes !== undefined) values.blindIndexes = input.blindIndexes
    if (input.encryptedSummary !== undefined) values.encryptedSummary = input.encryptedSummary
    if (input.summaryEnvelopes !== undefined) values.summaryEnvelopes = input.summaryEnvelopes
    if (input.encryptedFields !== undefined) values.encryptedFields = input.encryptedFields
    if (input.fieldEnvelopes !== undefined) values.fieldEnvelopes = input.fieldEnvelopes
    if (input.encryptedPII !== undefined) values.encryptedPii = input.encryptedPII
    if (input.piiEnvelopes !== undefined) values.piiEnvelopes = input.piiEnvelopes
    if (input.parentRecordId !== undefined) values.parentRecordId = input.parentRecordId
    if (input.closedAt !== undefined) values.closedAt = new Date(input.closedAt)

    // The server cannot see the status, so it cannot tell that one changed: the
    // client that re-sealed the summary says so by sending the interaction's
    // type token, and the timeline entry carries no status (#2779).
    if (input.statusChangeTypeHash !== undefined) {
      const isoNow = now.toISOString()
      await this.db.insert(caseInteractions).values({
        caseId: id,
        interactionType: 'status_change',
        authorPubkey: input.authorPubkey ?? '',
        interactionTypeHash: input.statusChangeTypeHash,
        encryptedContent: input.statusChangeContent ?? null,
        contentEnvelopes: input.statusChangeEnvelopes ?? null,
        createdAt: new Date(isoNow),
      })

      values.interactionCount = sql`${caseRecords.interactionCount} + 1`
    }

    const [updated] = await this.db
      .update(caseRecords)
      .set(values)
      .where(eq(caseRecords.id, id))
      .returning()

    return updated
  }

  /**
   * Delete a case and everything attached to it, through the one deletion
   * routine (§5.1): the case's files' blobs first, then its rows. A file's blob
   * is found by the row that names it, so the rows go last; if the store will
   * not delete a blob the case is kept whole and the delete answers 502, so the
   * caller can retry rather than leave ciphertext no row names (#3364).
   */
  async delete(id: string): Promise<void> {
    const [existing] = await this.db
      .select({ id: caseRecords.id, hubId: caseRecords.hubId })
      .from(caseRecords)
      .where(eq(caseRecords.id, id))
    if (!existing) {
      throw new ServiceError(404, 'Record not found')
    }
    const hubId = existing.hubId

    const outcome = await this.deps.deletion.execute('user:case', hubId, [id], [
      {
        step: 'blobs',
        run: async (ids) => {
          const failed: string[] = []
          for (const caseId of ids) {
            try {
              // Legacy (v1) file rows: their blobs are named by the row, so
              // they go before the cascade removes it.
              const legacy = await this.db
                .select({ id: files.id })
                .from(files)
                .where(eq(files.caseRecordId, caseId))
              const stuck = await this.deps.deletion.deleteFileBlobs(legacy.map((f) => f.id))
              if (stuck.length > 0) {
                failed.push(caseId)
                continue
              }
              // Sealed (v2) files delete blobs, headers and rows themselves.
              await this.deps.sealedFiles.deleteParentFiles(hubId, { caseRecordId: caseId })
            } catch (err) {
              logger.error('Could not delete the files of a case', { caseId, error: err })
              failed.push(caseId)
            }
          }
          return failed
        },
      },
      {
        step: 'rows',
        run: async (ids) => {
          for (const caseId of ids) await this.deleteCaseRows(caseId)
          return []
        },
      },
    ])
    if (outcome.deleted.length === 0) {
      throw new ServiceError(
        502,
        'Some files attached to this record could not be deleted, so the record was kept — the object store refused or is unavailable; retry the delete',
      )
    }
  }

  private async deleteCaseRows(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Clean up case-event links and decrement event caseCount
      const eventLinks = await tx
        .select({ eventId: caseEvents.eventId })
        .from(caseEvents)
        .where(eq(caseEvents.caseId, id))
      for (const { eventId } of eventLinks) {
        await tx
          .update(events)
          .set({
            caseCount: sql`GREATEST(0, ${events.caseCount} - 1)`,
            updatedAt: new Date(),
          })
          .where(eq(events.id, eventId))
      }

      await tx.delete(caseContacts).where(eq(caseContacts.caseId, id))
      await tx.delete(caseEvents).where(eq(caseEvents.caseId, id))
      await tx.delete(reportCases).where(eq(reportCases.caseId, id))
      await tx.delete(caseInteractions).where(eq(caseInteractions.caseId, id))

      const evidenceRows = await tx
        .select({ id: evidence.id })
        .from(evidence)
        .where(eq(evidence.caseId, id))
      for (const { id: evidenceId } of evidenceRows) {
        await tx.delete(custodyEntries).where(eq(custodyEntries.evidenceId, evidenceId))
      }
      await tx.delete(evidence).where(eq(evidence.caseId, id))

      // The file rows go with the record (files_case_record_hub_fk ON DELETE
      // CASCADE); their blobs were deleted above.
      await tx.delete(caseRecords).where(eq(caseRecords.id, id))
    })
  }

  // =========================================================================
  // Merge records (server-side relinking)
  // =========================================================================

  async mergeRecords(
    hubId: string,
    primaryId: string,
    secondaryId: string,
  ): Promise<MergeRecordsResponse> {
    const [primary, secondary] = await Promise.all([
      this.db.select().from(caseRecords).where(
        and(eq(caseRecords.id, primaryId), eq(caseRecords.hubId, hubId))
      ).limit(1),
      this.db.select().from(caseRecords).where(
        and(eq(caseRecords.id, secondaryId), eq(caseRecords.hubId, hubId))
      ).limit(1),
    ])

    if (!primary[0]) throw new ServiceError(404, 'primary record not found')
    if (!secondary[0]) throw new ServiceError(404, 'secondary record not found')
    if (secondary[0].hubId !== primary[0].hubId) throw new ServiceError(400, 'cross-hub merge not permitted')

    const mergedAt = new Date()
    let relinkedContacts = 0
    let relinkedInteractions = 0
    let relinkedEvidence = 0

    await this.db.transaction(async (tx) => {
      // Relink contacts
      const contactRows = await tx.select({ id: caseContacts.contactId })
        .from(caseContacts)
        .where(eq(caseContacts.caseId, secondaryId))
      relinkedContacts = contactRows.length
      if (relinkedContacts > 0) {
        await tx.update(caseContacts)
          .set({ caseId: primaryId })
          .where(eq(caseContacts.caseId, secondaryId))
      }

      // Relink interactions
      const interactionRows = await tx.select({ id: caseInteractions.id })
        .from(caseInteractions)
        .where(eq(caseInteractions.caseId, secondaryId))
      relinkedInteractions = interactionRows.length
      if (relinkedInteractions > 0) {
        await tx.update(caseInteractions)
          .set({ caseId: primaryId })
          .where(eq(caseInteractions.caseId, secondaryId))
      }

      // Relink evidence
      const evidenceRows = await tx.select({ id: evidence.id })
        .from(evidence)
        .where(eq(evidence.caseId, secondaryId))
      relinkedEvidence = evidenceRows.length
      if (relinkedEvidence > 0) {
        await tx.update(evidence)
          .set({ caseId: primaryId })
          .where(eq(evidence.caseId, secondaryId))
      }

      // The files follow their evidence to the primary. A file stays owned by
      // the record it was uploaded to, and evidence may only name a file of its
      // own record (#2462): left on the secondary, they would be deleted with it
      // — blobs and all — under evidence that still refers to them (#3364).
      await tx.update(files)
        .set({ caseRecordId: primaryId })
        .where(and(eq(files.caseRecordId, secondaryId), eq(files.hubId, hubId)))
      await tx.update(sealedFiles)
        .set({ caseRecordId: primaryId })
        .where(and(eq(sealedFiles.caseRecordId, secondaryId), eq(sealedFiles.hubId, hubId)))

      // Relink report links
      await tx.update(reportCases)
        .set({ caseId: primaryId })
        .where(eq(reportCases.caseId, secondaryId))

      // Soft-delete secondary with merge pointer
      await tx.update(caseRecords)
        .set({ mergedIntoId: primaryId, closedAt: mergedAt })
        .where(eq(caseRecords.id, secondaryId))

      // Update primary contact count
      await tx.update(caseRecords)
        .set({
          contactCount: sql`${caseRecords.contactCount} + ${relinkedContacts}`,
          interactionCount: sql`${caseRecords.interactionCount} + ${relinkedInteractions}`,
          fileCount: sql`${caseRecords.fileCount} + ${relinkedEvidence}`,
          updatedAt: mergedAt,
        })
        .where(eq(caseRecords.id, primaryId))
    })

    return {
      primaryId,
      secondaryId,
      mergedAt: mergedAt.toISOString(),
      relinkedContacts,
      relinkedInteractions,
      relinkedEvidence,
    }
  }

  async list(input: ListCasesInput): Promise<{
    records: CaseRecordRow[]
    total: number
    page: number
    limit: number
    hasMore: boolean
  }> {
    const page = input.page ?? 1
    const limit = Math.min(input.limit ?? 20, 100)
    const offset = (page - 1) * limit

    // Cross-hub listing is the deployment's opt-in. It is decided here, in the
    // service, so no caller can widen a listing past its hub while sharing is
    // off (#2605).
    if (input.crossHub && !(await isCrossHubSharingEnabled(this.db))) {
      throw new ServiceError(403, 'Cross-hub sharing is disabled')
    }

    const conditions: SQL[] = []
    if (input.crossHub) {
      const { hubIds, requestingPubkey } = input.crossHub
      conditions.push(sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements(${caseRecords.summaryEnvelopes}) AS el
        WHERE el->>'pubkey' = ${requestingPubkey}
      )`)
      if (hubIds !== null) {
        // inArray() with no values is not valid SQL, and "no hub" must match no row.
        conditions.push(hubIds.length > 0 ? inArray(caseRecords.hubId, hubIds) : sql`false`)
      }
    } else {
      conditions.push(eq(caseRecords.hubId, input.hubId))
    }

    if (input.assignedTo) {
      conditions.push(
        sql`${caseRecords.assignedTo} @> ARRAY[${input.assignedTo}]::text[]`,
      )
    }
    if (input.entityTypeId) {
      conditions.push(eq(caseRecords.entityTypeId, input.entityTypeId))
    }
    if (input.parentRecordId !== undefined) {
      if (input.parentRecordId === null) {
        conditions.push(isNull(caseRecords.parentRecordId))
      } else {
        conditions.push(eq(caseRecords.parentRecordId, input.parentRecordId))
      }
    }
    if (input.blindIndexToken && input.blindIndexField) {
      conditions.push(
        sql`${caseRecords.blindIndexes}->${input.blindIndexField} @> to_jsonb(${input.blindIndexToken}::text)`,
      )
    }

    const where = and(...conditions)

    const [totalResult] = await this.db
      .select({ count: count() })
      .from(caseRecords)
      .where(where)

    const total = totalResult.count

    const rows = await this.db
      .select()
      .from(caseRecords)
      .where(where)
      .orderBy(desc(caseRecords.updatedAt))
      .limit(limit)
      .offset(offset)

    return {
      records: rows,
      total,
      page,
      limit,
      hasMore: offset + limit < total,
    }
  }

  // =========================================================================
  // Get by case number
  // =========================================================================

  /**
   * Case numbers are unique per hub, not globally (`case_records_hub_id_case_number_idx`),
   * so the hub is part of the key: looked up by number alone, a number two hubs
   * both use would answer with whichever row Postgres returned first.
   */
  async getByNumber(hubId: string, caseNumber: string): Promise<CaseRecordRow> {
    const rows = await this.db
      .select()
      .from(caseRecords)
      .where(and(eq(caseRecords.hubId, hubId), eq(caseRecords.caseNumber, caseNumber)))

    if (rows.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }
    return rows[0]
  }

  // =========================================================================
  // Get by contact (screen pop — active cases only)
  // =========================================================================

  async listByContact(contactId: string, hubId: string): Promise<{
    records: CaseRecordRow[]
    total: number
  }> {
    const links = await this.db
      .select({ caseId: caseContacts.caseId })
      .from(caseContacts)
      .where(eq(caseContacts.contactId, contactId))

    if (links.length === 0) return { records: [], total: 0 }

    const caseIds = links.map((l) => l.caseId)

    const rows = await this.db
      .select()
      .from(caseRecords)
      .where(
        and(
          sql`${caseRecords.id} = ANY(ARRAY[${sql.join(
            caseIds.map((id) => sql`${id}`),
            sql.raw(','),
          )}]::text[])`,
          isNull(caseRecords.closedAt),
          // IDOR fix: only return records from the caller's hub
          eq(caseRecords.hubId, hubId),
        ),
      )
      .orderBy(desc(caseRecords.updatedAt))

    return { records: rows, total: rows.length }
  }

  /**
   * Every record linked to a contact, with the link's role — hub-scoped so a
   * contact can never surface records that belong to another hub. Unlike
   * listByContact this includes closed records: the contact profile's Cases
   * tab is a history, not a to-do list.
   */
  async listLinksForContact(contactId: string, hubId: string): Promise<Array<{
    recordId: string
    caseNumber: string | null
    entityTypeId: string | null
    role: string | null
    createdAt: Date
  }>> {
    return this.db
      .select({
        recordId: caseRecords.id,
        caseNumber: caseRecords.caseNumber,
        entityTypeId: caseRecords.entityTypeId,
        role: caseContacts.role,
        createdAt: caseContacts.addedAt,
      })
      .from(caseContacts)
      .innerJoin(caseRecords, eq(caseRecords.id, caseContacts.caseId))
      .where(and(eq(caseContacts.contactId, contactId), eq(caseRecords.hubId, hubId)))
      .orderBy(desc(caseContacts.addedAt))
  }

  // =========================================================================
  // Assignment
  // =========================================================================

  async assign(
    caseId: string,
    pubkeys: string[],
  ): Promise<{ assignedTo: string[] }> {
    // Dedupe the input itself (pure JS, no race) before touching the DB.
    const requested = [...new Set(pubkeys)]
    if (requested.length === 0) {
      const [existing] = await this.db
        .select({ assignedTo: caseRecords.assignedTo })
        .from(caseRecords)
        .where(eq(caseRecords.id, caseId))
      if (!existing) throw new ServiceError(404, 'Record not found')
      return { assignedTo: existing.assignedTo }
    }

    // Atomic dedup against the stored row (#1144). The previous
    // implementation computed "which of these pubkeys are new" from a
    // SELECT taken before the UPDATE — two concurrent assign() calls both
    // compute "new" against the same stale read, and both array_cat the
    // same pubkey in, producing a duplicate. The subquery below recomputes
    // "which requested pubkeys are not already present" against the row
    // this UPDATE just locked, so it's correct regardless of what another
    // concurrent assign() already committed.
    const [updated] = await this.db
      .update(caseRecords)
      .set({
        assignedTo: sql`array_cat(${caseRecords.assignedTo}, COALESCE((
          SELECT array_agg(pk) FROM unnest(ARRAY[${sql.join(
            requested.map((pk) => sql`${pk}`),
            sql.raw(','),
          )}]::text[]) AS pk
          WHERE pk <> ALL(${caseRecords.assignedTo})
        ), ARRAY[]::text[]))`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))
      .returning({ assignedTo: caseRecords.assignedTo })

    if (!updated) throw new ServiceError(404, 'Record not found')

    return { assignedTo: updated.assignedTo }
  }

  async unassign(
    caseId: string,
    pubkey: string,
  ): Promise<{ assignedTo: string[] }> {
    const existing = await this.db
      .select()
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }
    const record = existing[0]

    if (!record.assignedTo.includes(pubkey)) {
      throw new ServiceError(404, 'Pubkey not assigned')
    }

    const [updated] = await this.db
      .update(caseRecords)
      .set({
        assignedTo: sql`array_remove(${caseRecords.assignedTo}, ${pubkey})`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))
      .returning({ assignedTo: caseRecords.assignedTo })

    return { assignedTo: updated.assignedTo }
  }

  async countByAssignment(pubkey: string): Promise<{ pubkey: string; count: number }> {
    const [result] = await this.db
      .select({ count: count() })
      .from(caseRecords)
      .where(sql`${caseRecords.assignedTo} @> ARRAY[${pubkey}]::text[]`)

    return { pubkey, count: result.count }
  }

  // =========================================================================
  // Contact Linking
  // =========================================================================

  async linkContact(
    caseId: string,
    contactId: string,
    role: string,
    addedBy: string,
  ): Promise<CaseContactRow> {
    const record = await this.db
      .select({ id: caseRecords.id, hubId: caseRecords.hubId })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }
    await this.assertContactsInHub(record[0].hubId ?? '', [contactId])

    const [link] = await this.db
      .insert(caseContacts)
      .values({
        caseId,
        contactId,
        role,
        addedBy,
      })
      .returning()

    // Increment contact count
    await this.db
      .update(caseRecords)
      .set({
        contactCount: sql`${caseRecords.contactCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))

    return link
  }

  async unlinkContact(caseId: string, contactId: string): Promise<void> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const existing = await this.db
      .select()
      .from(caseContacts)
      .where(
        and(eq(caseContacts.caseId, caseId), eq(caseContacts.contactId, contactId)),
      )
    if (existing.length === 0) {
      throw new ServiceError(404, 'Contact link not found')
    }

    await this.db
      .delete(caseContacts)
      .where(
        and(eq(caseContacts.caseId, caseId), eq(caseContacts.contactId, contactId)),
      )

    // Decrement contact count
    await this.db
      .update(caseRecords)
      .set({
        contactCount: sql`GREATEST(0, ${caseRecords.contactCount} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))
  }

  async listContacts(caseId: string): Promise<CaseContactRow[]> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    return this.db
      .select()
      .from(caseContacts)
      .where(eq(caseContacts.caseId, caseId))
  }

  // =========================================================================
  // Event CRUD
  // =========================================================================

  async createEvent(
    input: CreateEventBody & {
      hubId: string
      createdBy: string
      caseNumber?: string
    },
  ): Promise<EventRow> {
    const [event] = await this.db
      .insert(events)
      .values({
        hubId: input.hubId,
        entityTypeId: input.entityTypeId,
        caseNumber: input.caseNumber ?? null,
        startDate: input.startDate,
        endDate: input.endDate ?? null,
        parentEventId: input.parentEventId ?? null,
        locationPrecision: input.locationPrecision ?? 'neighborhood',
        locationApproximate: input.locationApproximate ?? null,
        eventTypeHash: input.eventTypeHash,
        blindIndexes: input.blindIndexes ?? {},
        encryptedDetails: input.encryptedDetails,
        detailEnvelopes: input.detailEnvelopes,
        caseCount: 0,
        reportCount: 0,
        subEventCount: 0,
        createdBy: input.createdBy,
      })
      .returning()

    // Increment parent's subEventCount
    if (input.parentEventId) {
      await this.db
        .update(events)
        .set({
          subEventCount: sql`${events.subEventCount} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, input.parentEventId))
    }

    return event
  }

  async getEvent(id: string): Promise<EventRow> {
    const rows = await this.db
      .select()
      .from(events)
      .where(eq(events.id, id))

    if (rows.length === 0) {
      throw new ServiceError(404, 'Event not found')
    }
    return rows[0]
  }

  async updateEvent(
    id: string,
    input: Partial<CreateEventBody>,
  ): Promise<EventRow> {
    const existing = await this.db
      .select()
      .from(events)
      .where(eq(events.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Event not found')
    }
    const event = existing[0]
    const now = new Date()

    const values: Record<string, unknown> = { updatedAt: now }

    if (input.startDate !== undefined) values.startDate = input.startDate
    if (input.endDate !== undefined) values.endDate = input.endDate
    if (input.locationPrecision !== undefined) values.locationPrecision = input.locationPrecision
    if (input.locationApproximate !== undefined) values.locationApproximate = input.locationApproximate
    if (input.eventTypeHash !== undefined) values.eventTypeHash = input.eventTypeHash
    if (input.blindIndexes !== undefined) values.blindIndexes = input.blindIndexes
    if (input.encryptedDetails !== undefined) values.encryptedDetails = input.encryptedDetails
    if (input.detailEnvelopes !== undefined) values.detailEnvelopes = input.detailEnvelopes

    // Handle parent event change
    if (input.parentEventId !== undefined && input.parentEventId !== event.parentEventId) {
      values.parentEventId = input.parentEventId ?? null

      // Decrement old parent's subEventCount
      if (event.parentEventId) {
        await this.db
          .update(events)
          .set({
            subEventCount: sql`GREATEST(0, ${events.subEventCount} - 1)`,
            updatedAt: now,
          })
          .where(eq(events.id, event.parentEventId))
      }
      // Increment new parent's subEventCount
      if (input.parentEventId) {
        await this.db
          .update(events)
          .set({
            subEventCount: sql`${events.subEventCount} + 1`,
            updatedAt: now,
          })
          .where(eq(events.id, input.parentEventId))
      }
    }

    const [updated] = await this.db
      .update(events)
      .set(values)
      .where(eq(events.id, id))
      .returning()

    return updated
  }

  async deleteEvent(id: string): Promise<void> {
    const existing = await this.db
      .select()
      .from(events)
      .where(eq(events.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Event not found')
    }
    const event = existing[0]
    const now = new Date()

    // Decrement parent's subEventCount
    if (event.parentEventId) {
      await this.db
        .update(events)
        .set({
          subEventCount: sql`GREATEST(0, ${events.subEventCount} - 1)`,
          updatedAt: now,
        })
        .where(eq(events.id, event.parentEventId))
    }

    // Remove case-event links and update records' eventIds
    const caseLinks = await this.db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.eventId, id))
    for (const link of caseLinks) {
      await this.db
        .update(caseRecords)
        .set({
          eventIds: sql`array_remove(${caseRecords.eventIds}, ${id})`,
          updatedAt: now,
        })
        .where(eq(caseRecords.id, link.caseId))
    }
    await this.db.delete(caseEvents).where(eq(caseEvents.eventId, id))

    // Remove report-event links
    await this.db.delete(reportEvents).where(eq(reportEvents.eventId, id))

    // Clear parentEventId on sub-events (preserve them, just orphan)
    await this.db
      .update(events)
      .set({ parentEventId: null, updatedAt: now })
      .where(eq(events.parentEventId, id))

    // Delete the event
    await this.db.delete(events).where(eq(events.id, id))
  }

  async listEvents(input: ListEventsInput): Promise<{
    events: EventRow[]
    total: number
    page: number
    limit: number
    hasMore: boolean
  }> {
    const page = input.page ?? 1
    const limit = Math.min(input.limit ?? 20, 100)
    const offset = (page - 1) * limit

    const conditions = [eq(events.hubId, input.hubId)]

    if (input.eventTypeHash) {
      conditions.push(eq(events.eventTypeHash, input.eventTypeHash))
    }
    if (input.parentEventId) {
      conditions.push(eq(events.parentEventId, input.parentEventId))
    }
    if (input.startAfter) {
      conditions.push(sql`${events.startDate} >= ${input.startAfter}`)
    }
    if (input.startBefore) {
      conditions.push(sql`${events.startDate} <= ${input.startBefore}`)
    }

    const where = and(...conditions)

    const [totalResult] = await this.db
      .select({ count: count() })
      .from(events)
      .where(where)

    const total = totalResult.count

    const rows = await this.db
      .select()
      .from(events)
      .where(where)
      .orderBy(desc(events.startDate))
      .limit(limit)
      .offset(offset)

    return {
      events: rows,
      total,
      page,
      limit,
      hasMore: offset + limit < total,
    }
  }

  // =========================================================================
  // Event resolution (shared by case-event and report-event linking)
  // =========================================================================

  /**
   * Resolve the target of an event link within a hub.
   *
   * Events are entity types with `category: 'event'`, so the events shown in
   * the UI are case records. The legacy `events` table is still honoured for
   * rows created through `POST /events`. Either kind is scoped to the caller's
   * hub — an id from another hub is indistinguishable from a missing one.
   */
  async resolveEventTarget(
    eventId: string,
    hubId: string,
  ): Promise<'legacy' | 'record'> {
    const legacy = await this.db
      .select({ id: events.id, hubId: events.hubId })
      .from(events)
      .where(eq(events.id, eventId))
    if (legacy.length > 0 && (legacy[0].hubId ?? '') === hubId) {
      return 'legacy'
    }

    const recordEvent = await this.db
      .select({
        id: caseRecords.id,
        hubId: caseRecords.hubId,
        category: entityTypeDefinitions.category,
      })
      .from(caseRecords)
      .leftJoin(
        entityTypeDefinitions,
        eq(caseRecords.entityTypeId, entityTypeDefinitions.id),
      )
      .where(eq(caseRecords.id, eventId))
    if (
      recordEvent.length > 0 &&
      recordEvent[0].category === 'event' &&
      (recordEvent[0].hubId ?? '') === hubId
    ) {
      return 'record'
    }

    throw new ServiceError(404, 'Event not found')
  }

  /** Adjust the denormalised linked-report counter on whichever row backs the event. */
  private async adjustEventReportCount(
    target: 'legacy' | 'record',
    eventId: string,
    delta: 1 | -1,
  ): Promise<void> {
    if (target === 'legacy') {
      await this.db
        .update(events)
        .set({
          reportCount:
            delta === 1
              ? sql`${events.reportCount} + 1`
              : sql`GREATEST(0, ${events.reportCount} - 1)`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId))
      return
    }
    await this.db
      .update(caseRecords)
      .set({
        reportCount:
          delta === 1
            ? sql`${caseRecords.reportCount} + 1`
            : sql`GREATEST(0, ${caseRecords.reportCount} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, eventId))
  }

  // =========================================================================
  // Case-Event Linking
  // =========================================================================

  async linkEvent(
    caseId: string,
    eventId: string,
    linkedBy: string,
    hubId: string,
  ): Promise<CaseEventRow> {
    // Verify both exist and belong to the caller's hub
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(and(eq(caseRecords.id, caseId), eq(caseRecords.hubId, hubId)))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const target = await this.resolveEventTarget(eventId, hubId)

    // Check for existing link
    const existing = await this.db
      .select()
      .from(caseEvents)
      .where(and(eq(caseEvents.caseId, caseId), eq(caseEvents.eventId, eventId)))
    if (existing.length > 0) {
      throw new ServiceError(409, 'Already linked')
    }

    const [link] = await this.db
      .insert(caseEvents)
      .values({ caseId, eventId, linkedBy })
      .returning()

    // Legacy events carry a denormalised case count; record-backed events
    // derive theirs from the case_events rows.
    if (target === 'legacy') {
      await this.db
        .update(events)
        .set({
          caseCount: sql`${events.caseCount} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId))
    }

    // Update record eventIds
    await this.db
      .update(caseRecords)
      .set({
        eventIds: sql`array_append(${caseRecords.eventIds}, ${eventId})`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))

    return link
  }

  async unlinkEvent(
    caseId: string,
    eventId: string,
    hubId: string,
  ): Promise<void> {
    const target = await this.resolveEventTarget(eventId, hubId)

    const existing = await this.db
      .select()
      .from(caseEvents)
      .where(and(eq(caseEvents.caseId, caseId), eq(caseEvents.eventId, eventId)))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Link not found')
    }

    await this.db
      .delete(caseEvents)
      .where(and(eq(caseEvents.caseId, caseId), eq(caseEvents.eventId, eventId)))

    if (target === 'legacy') {
      await this.db
        .update(events)
        .set({
          caseCount: sql`GREATEST(0, ${events.caseCount} - 1)`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId))
    }

    // Update record eventIds
    await this.db
      .update(caseRecords)
      .set({
        eventIds: sql`array_remove(${caseRecords.eventIds}, ${eventId})`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))
  }

  async listCaseEvents(caseId: string): Promise<CaseEventRow[]> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    return this.db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.caseId, caseId))
  }

  /**
   * List records linked to an event (inverse of listCaseEvents).
   *
   * For a record-backed event, the records nested under it (`parentRecordId`,
   * which is how the desktop Events page attaches cases) count as linked too;
   * they are reported as links so both attachment styles read back the same.
   */
  async listEventRecords(eventId: string, hubId: string): Promise<CaseEventRow[]> {
    const target = await this.resolveEventTarget(eventId, hubId)

    const links = await this.db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.eventId, eventId))
    if (target === 'legacy') return links

    const children = await this.db
      .select({
        id: caseRecords.id,
        createdBy: caseRecords.createdBy,
        createdAt: caseRecords.createdAt,
      })
      .from(caseRecords)
      .where(
        and(eq(caseRecords.parentRecordId, eventId), eq(caseRecords.hubId, hubId)),
      )
    const linked = new Set(links.map((l) => l.caseId))
    return [
      ...links,
      ...children
        .filter((c) => !linked.has(c.id))
        .map((c) => ({
          caseId: c.id,
          eventId,
          linkedAt: c.createdAt,
          linkedBy: c.createdBy,
        })),
    ]
  }

  // =========================================================================
  // Report-Event Linking
  // =========================================================================

  async linkReportEvent(
    reportId: string,
    eventId: string,
    linkedBy: string,
    hubId: string,
  ): Promise<ReportEventRow> {
    const target = await this.resolveEventTarget(eventId, hubId)

    // Check for existing link
    const existing = await this.db
      .select()
      .from(reportEvents)
      .where(
        and(eq(reportEvents.reportId, reportId), eq(reportEvents.eventId, eventId)),
      )
    if (existing.length > 0) {
      throw new ServiceError(409, 'Already linked')
    }

    const [link] = await this.db
      .insert(reportEvents)
      .values({ reportId, eventId, linkedBy })
      .returning()

    await this.adjustEventReportCount(target, eventId, 1)

    return link
  }

  async unlinkReportEvent(
    reportId: string,
    eventId: string,
    hubId: string,
  ): Promise<void> {
    const target = await this.resolveEventTarget(eventId, hubId)

    const existing = await this.db
      .select()
      .from(reportEvents)
      .where(
        and(eq(reportEvents.reportId, reportId), eq(reportEvents.eventId, eventId)),
      )
    if (existing.length === 0) {
      throw new ServiceError(404, 'Link not found')
    }

    await this.db
      .delete(reportEvents)
      .where(
        and(eq(reportEvents.reportId, reportId), eq(reportEvents.eventId, eventId)),
      )

    await this.adjustEventReportCount(target, eventId, -1)
  }

  async listEventReports(eventId: string, hubId: string): Promise<ReportEventRow[]> {
    await this.resolveEventTarget(eventId, hubId)

    return this.db
      .select()
      .from(reportEvents)
      .where(eq(reportEvents.eventId, eventId))
  }

  // =========================================================================
  // Report-Case Linking
  // =========================================================================

  async linkReportCase(
    caseId: string,
    reportId: string,
    linkedBy: string,
    encryptedNotes?: string,
    notesEnvelopes?: unknown,
  ): Promise<ReportCaseRow> {
    const record = await this.db
      .select({ id: caseRecords.id, hubId: caseRecords.hubId })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }
    await this.assertReportInHub(record[0].hubId ?? '', reportId)

    // Check for duplicate link
    const existing = await this.db
      .select()
      .from(reportCases)
      .where(
        and(eq(reportCases.reportId, reportId), eq(reportCases.caseId, caseId)),
      )
    if (existing.length > 0) {
      throw new ServiceError(409, 'Report already linked to this case')
    }

    const [link] = await this.db
      .insert(reportCases)
      .values({
        reportId,
        caseId,
        linkedBy,
        encryptedNotes: encryptedNotes ?? null,
        notesEnvelopes: notesEnvelopes ?? null,
      })
      .returning()

    // Update record reportCount and reportIds
    await this.db
      .update(caseRecords)
      .set({
        reportCount: sql`${caseRecords.reportCount} + 1`,
        reportIds: sql`array_append(${caseRecords.reportIds}, ${reportId})`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))

    return link
  }

  async unlinkReportCase(caseId: string, reportId: string): Promise<void> {
    const existing = await this.db
      .select()
      .from(reportCases)
      .where(
        and(eq(reportCases.reportId, reportId), eq(reportCases.caseId, caseId)),
      )
    if (existing.length === 0) {
      throw new ServiceError(404, 'Link not found')
    }

    await this.db
      .delete(reportCases)
      .where(
        and(eq(reportCases.reportId, reportId), eq(reportCases.caseId, caseId)),
      )

    // Update record reportCount and reportIds
    await this.db
      .update(caseRecords)
      .set({
        reportCount: sql`GREATEST(0, ${caseRecords.reportCount} - 1)`,
        reportIds: sql`array_remove(${caseRecords.reportIds}, ${reportId})`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))
  }

  async listCaseReports(caseId: string): Promise<{
    reports: ReportCaseRow[]
    total: number
  }> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const rows = await this.db
      .select()
      .from(reportCases)
      .where(eq(reportCases.caseId, caseId))
      .orderBy(desc(reportCases.linkedAt))

    return { reports: rows, total: rows.length }
  }

  async listReportCases(reportId: string): Promise<{
    records: ReportCaseRow[]
    total: number
  }> {
    const rows = await this.db
      .select()
      .from(reportCases)
      .where(eq(reportCases.reportId, reportId))
      .orderBy(desc(reportCases.linkedAt))

    return { records: rows, total: rows.length }
  }

  // =========================================================================
  // Interactions
  // =========================================================================

  async createInteraction(
    caseId: string,
    authorPubkey: string,
    input: CreateInteractionBody,
    /** Explicit creation time — only for seeding the historical sample dataset. */
    opts?: { createdAt?: Date },
  ): Promise<CaseInteraction> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const [interaction] = await this.db
      .insert(caseInteractions)
      .values({
        caseId,
        interactionType: input.interactionType,
        sourceId: input.sourceId ?? null,
        encryptedContent: input.encryptedContent ?? null,
        contentEnvelopes: input.contentEnvelopes ?? null,
        authorPubkey,
        interactionTypeHash: input.interactionTypeHash,
        ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
      })
      .returning()

    // Increment record interaction count
    await this.db
      .update(caseRecords)
      .set({
        interactionCount: sql`${caseRecords.interactionCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))

    return toCaseInteraction(interaction)
  }

  async deleteInteraction(caseId: string, interactionId: string): Promise<void> {
    const existing = await this.db
      .select({ id: caseInteractions.id })
      .from(caseInteractions)
      .where(
        and(
          eq(caseInteractions.id, interactionId),
          eq(caseInteractions.caseId, caseId),
        ),
      )
    if (existing.length === 0) {
      throw new ServiceError(404, 'Interaction not found')
    }

    await this.db
      .delete(caseInteractions)
      .where(eq(caseInteractions.id, interactionId))

    // Decrement record interaction count
    await this.db
      .update(caseRecords)
      .set({
        interactionCount: sql`GREATEST(0, ${caseRecords.interactionCount} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))
  }

  async listInteractions(input: ListInteractionsInput): Promise<{
    interactions: CaseInteraction[]
    total: number
    page: number
    limit: number
    hasMore: boolean
  }> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, input.caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const page = input.page ?? 1
    const limit = Math.min(input.limit ?? 50, 100)
    const offset = (page - 1) * limit

    const conditions = [eq(caseInteractions.caseId, input.caseId)]

    if (input.interactionTypeHash) {
      conditions.push(
        eq(caseInteractions.interactionTypeHash, input.interactionTypeHash),
      )
    }
    if (input.after) {
      conditions.push(sql`${caseInteractions.createdAt} > ${input.after}`)
    }
    if (input.before) {
      conditions.push(sql`${caseInteractions.createdAt} < ${input.before}`)
    }

    const where = and(...conditions)

    const [totalResult] = await this.db
      .select({ count: count() })
      .from(caseInteractions)
      .where(where)

    const total = totalResult.count

    const rows = await this.db
      .select()
      .from(caseInteractions)
      .where(where)
      .orderBy(asc(caseInteractions.createdAt))
      .limit(limit)
      .offset(offset)

    return {
      interactions: rows.map(toCaseInteraction),
      total,
      page,
      limit,
      hasMore: offset + limit < total,
    }
  }

  /**
   * Is `sourceId` linked to a case of `hubId`? A link to another hub's case is
   * reported as not linked: answering with that case's id would disclose it.
   */
  async getBySource(hubId: string, sourceId: string): Promise<{
    linked: boolean
    caseId?: string
    interactionId?: string
  }> {
    const rows = await this.db
      .select({
        id: caseInteractions.id,
        caseId: caseInteractions.caseId,
      })
      .from(caseInteractions)
      .innerJoin(caseRecords, eq(caseRecords.id, caseInteractions.caseId))
      .where(and(eq(caseInteractions.sourceId, sourceId), eq(caseRecords.hubId, hubId)))
      .limit(1)

    if (rows.length === 0) {
      return { linked: false }
    }

    return {
      linked: true,
      caseId: rows[0].caseId,
      interactionId: rows[0].id,
    }
  }

  // =========================================================================
  // Evidence
  // =========================================================================

  async createEvidence(
    caseId: string,
    uploadedBy: string,
    input: {
      fileId: string
      filename: string
      mimeType: string
      sizeBytes: number
      classification: string
      integrityHash: string
      source?: string
      sourceDescription?: string
      encryptedDescription?: string
      descriptionEnvelopes?: unknown
    },
  ): Promise<EvidenceRow> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const [ev] = await this.db
      .insert(evidence)
      .values({
        caseId,
        fileId: input.fileId,
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        classification: input.classification,
        integrityHash: input.integrityHash,
        source: input.source ?? null,
        sourceDescription: input.sourceDescription ?? null,
        encryptedDescription: input.encryptedDescription ?? null,
        descriptionEnvelopes: input.descriptionEnvelopes ?? null,
        uploadedBy,
        custodyEntryCount: 1, // Initial "uploaded" entry
      })
      .returning()

    // Create initial custody entry
    await this.db.insert(custodyEntries).values({
      evidenceId: ev.id,
      action: 'uploaded',
      actorPubkey: uploadedBy,
      integrityHash: input.integrityHash,
    })

    // Increment record file count
    await this.db
      .update(caseRecords)
      .set({
        fileCount: sql`${caseRecords.fileCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(caseRecords.id, caseId))

    return ev
  }

  async getEvidence(id: string): Promise<EvidenceRow> {
    const rows = await this.db
      .select()
      .from(evidence)
      .where(eq(evidence.id, id))

    if (rows.length === 0) {
      throw new ServiceError(404, 'Evidence not found')
    }
    return rows[0]
  }

  async listEvidence(
    caseId: string,
    options?: { page?: number; limit?: number; classification?: string },
  ): Promise<{
    evidence: EvidenceRow[]
    total: number
    page: number
    limit: number
    hasMore: boolean
  }> {
    const record = await this.db
      .select({ id: caseRecords.id })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))
    if (record.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    const page = options?.page ?? 1
    const limit = Math.min(options?.limit ?? 20, 100)
    const offset = (page - 1) * limit

    const conditions = [eq(evidence.caseId, caseId)]
    if (options?.classification) {
      conditions.push(eq(evidence.classification, options.classification))
    }

    const where = and(...conditions)

    const [totalResult] = await this.db
      .select({ count: count() })
      .from(evidence)
      .where(where)

    const total = totalResult.count

    const rows = await this.db
      .select()
      .from(evidence)
      .where(where)
      .orderBy(desc(evidence.uploadedAt))
      .limit(limit)
      .offset(offset)

    return {
      evidence: rows,
      total,
      page,
      limit,
      hasMore: offset + limit < total,
    }
  }

  async verifyEvidence(
    evidenceId: string,
    currentHash: string,
    actorPubkey: string,
  ): Promise<{ valid: boolean; originalHash: string; currentHash: string }> {
    const rows = await this.db
      .select()
      .from(evidence)
      .where(eq(evidence.id, evidenceId))
    if (rows.length === 0) {
      throw new ServiceError(404, 'Evidence not found')
    }

    const ev = rows[0]
    const isValid = currentHash === ev.integrityHash

    // Log the verification as a custody entry
    await this.db.insert(custodyEntries).values({
      evidenceId,
      action: 'integrity_verified',
      actorPubkey,
      integrityHash: currentHash,
      notes: isValid
        ? 'Integrity verified: hash matches'
        : 'INTEGRITY MISMATCH: hash does not match original',
    })

    // Update custody entry count
    await this.db
      .update(evidence)
      .set({
        custodyEntryCount: sql`${evidence.custodyEntryCount} + 1`,
      })
      .where(eq(evidence.id, evidenceId))

    return {
      valid: isValid,
      originalHash: ev.integrityHash,
      currentHash,
    }
  }

  // =========================================================================
  // Custody Entries
  // =========================================================================

  async createCustodyEntry(
    evidenceId: string,
    actorPubkey: string,
    input: {
      action: string
      integrityHash: string
      ipHash?: string
      userAgent?: string
      notes?: string
    },
  ): Promise<CustodyEntryRow> {
    const [entry] = await this.db
      .insert(custodyEntries)
      .values({
        evidenceId,
        action: input.action,
        actorPubkey,
        integrityHash: input.integrityHash,
        ipHash: input.ipHash ?? null,
        userAgent: input.userAgent ?? null,
        notes: input.notes ?? null,
      })
      .returning()

    // Update custody entry count on evidence
    await this.db
      .update(evidence)
      .set({
        custodyEntryCount: sql`${evidence.custodyEntryCount} + 1`,
      })
      .where(eq(evidence.id, evidenceId))

    return entry
  }

  async listCustodyEntries(evidenceId: string): Promise<{
    custodyChain: CustodyEntryRow[]
    total: number
  }> {
    const rows = await this.db
      .select()
      .from(custodyEntries)
      .where(eq(custodyEntries.evidenceId, evidenceId))
      .orderBy(asc(custodyEntries.timestamp))

    return { custodyChain: rows, total: rows.length }
  }

  // =========================================================================
  // Suggest Assignees (data only — business logic in route)
  // =========================================================================

  async getAssigneeSuggestions(caseId: string): Promise<{
    currentAssignees: string[]
    entityTypeId: string | null
    hubId: string | null
  }> {
    const rows = await this.db
      .select({
        assignedTo: caseRecords.assignedTo,
        entityTypeId: caseRecords.entityTypeId,
        hubId: caseRecords.hubId,
      })
      .from(caseRecords)
      .where(eq(caseRecords.id, caseId))

    if (rows.length === 0) {
      throw new ServiceError(404, 'Record not found')
    }

    return {
      currentAssignees: rows[0].assignedTo,
      entityTypeId: rows[0].entityTypeId,
      hubId: rows[0].hubId,
    }
  }

  // =========================================================================
  // Report-to-Entity Atomic Conversion (EP06-A3)
  // =========================================================================

  /**
   * Atomically convert a triage report into a full entity record.
   *
   * All operations run in a single DB transaction:
   * 1. Validate report exists
   * 2. Create entity record (with empty encrypted content — client updates separately)
   * 3. Link report to entity in report_cases
   * 4. Update report conversionStatus to 'completed'
   * 5. Create a caseInteraction linking the source report
   */
  async convertFromReport(params: {
    reportId: string
    entityTypeId: string
    additionalFields: Record<string, unknown>
    encryptedSummary?: string
    summaryEnvelopes?: CreateRecordBody['summaryEnvelopes']
    hubId: string
    createdBy: string
    caseNumber?: string
  }): Promise<ConvertFromReportResponse> {
    const { reportId, entityTypeId, hubId, createdBy, caseNumber } = params

    await this.assertEntityTypeInHub(hubId, entityTypeId)

    return await this.db.transaction(async (tx) => {
      // 1. Fetch report — validates existence, in this hub. A report of another
      // hub is a missing one: converting it would create a case here from a
      // report this hub does not own and rewrite that report's conversion status.
      const reportRows = await tx
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, reportId), eq(conversations.hubId, hubId)))
        .limit(1)
      if (reportRows.length === 0) {
        throw new ServiceError(404, `Report not found: ${reportId}`)
      }
      const report = reportRows[0]

      // 2. Create the entity record with the summary the client sealed
      const [newRecord] = await tx
        .insert(caseRecords)
        .values({
          hubId,
          entityTypeId,
          caseNumber: caseNumber ?? null,
          assignedTo: [],
          blindIndexes: {},
          encryptedSummary: params.encryptedSummary,
          summaryEnvelopes: params.summaryEnvelopes ?? [],
          contactCount: 0,
          interactionCount: 0,
          fileCount: 0,
          reportCount: 1,
          eventIds: [],
          reportIds: [reportId],
          createdBy,
        })
        .returning()

      // 3. Link report to entity
      await tx.insert(reportCases).values({
        reportId,
        caseId: newRecord.id,
        linkedBy: createdBy,
      })

      // 4. Update report conversionStatus to 'completed'
      const existingMeta = (report.metadata as Record<string, unknown>) ?? {}
      await tx
        .update(conversations)
        .set({
          metadata: { ...existingMeta, conversionStatus: 'completed' },
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, reportId))

      // 5. Create a caseInteraction linking the source report
      await tx.insert(caseInteractions).values({
        caseId: newRecord.id,
        interactionType: 'report_conversion',
        sourceId: reportId,
        authorPubkey: createdBy,
        interactionTypeHash: `report_conversion:${reportId}`,
      })

      return {
        recordId: newRecord.id,
        reportId,
        entityTypeId,
        caseNumber: caseNumber,
        autoAssigned: false,
        assignedTo: [],
      }
    })
  }

  // =========================================================================
  // Events Migration (EP06-A1)
  // =========================================================================

  async getEventsMigrationCount(hubId: string): Promise<number> {
    const result = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(events)
      .where(and(
        eq(events.hubId, hubId),
        isNull(events.deprecatedAt),
      ))
    return Number(result[0]?.count ?? 0)
  }

  async migrateEvents(hubId: string): Promise<number> {
    const result = await this.db
      .update(events)
      .set({ deprecatedAt: new Date() })
      .where(and(
        eq(events.hubId, hubId),
        isNull(events.deprecatedAt),
      ))
      .returning({ id: events.id })
    return result.length
  }

  // =========================================================================
  // Reset (the secret-gated dev surface only)
  // =========================================================================

  /**
   * Gated by `destructiveResetRefusal` (lib/dev-surfaces.ts) — see
   * `IdentityService.reset` for why that predicate and not the demo flags this
   * used to read.
   */
  async reset(env: DevSurfacesEnv, presentedSecret?: string): Promise<void> {
    const refusal = destructiveResetRefusal(env, presentedSecret)
    if (refusal) throw new ServiceError(403, refusal)

    await clearTables(this.db, [
      custodyEntries,
      evidence,
      caseInteractions,
      reportCases,
      reportEvents,
      caseEvents,
      caseContacts,
      events,
      caseRecords,
    ])
  }
}
