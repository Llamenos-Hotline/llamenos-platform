/**
 * ContactsService — replaces ContactDirectoryDO.
 *
 * E2EE contact directory with blind indexes, relationships, affinity groups,
 * and group members. All state is stored in PostgreSQL via Drizzle ORM.
 *
 * PostgreSQL indexes replace the DO's manual KV indexes:
 * - identifier_hashes GIN index  -> replaces idx:id:{hash}
 * - name_hash B-tree index       -> replaces idx:name:{hash}
 * - trigram_tokens GIN index     -> replaces idx:trigram:{token}:{id}
 * - tag_hashes GIN index         -> replaces idx:tag:{hash}:{id}
 */
import { clearTables } from '../db/reset-tables'
import { eq, and, desc, sql, or, count, inArray } from 'drizzle-orm'
import type { Database } from '../db'
import {
  contacts,
  contactRelationships,
  affinityGroups,
  groupMembers,
  caseContacts,
  caseRecords,
} from '../db/schema'
import { createLogger } from '../lib/logger'

const logger = createLogger('contacts-service')
import type { MergeContactsBody } from '@protocol/schemas/contact-merge'
import type { BulkContactAction, BulkCreateContactBody } from '@protocol/schemas/contact-bulk'
import { ServiceError } from './service-error'
import { destructiveResetRefusal, type DevSurfacesEnv } from '../lib/dev-surfaces'
import type { CreateContactBody, UpdateContactBody } from '@protocol/schemas/contacts-v2'
import type {
  CreateRelationshipBody,
  CreateAffinityGroupBody,
  UpdateAffinityGroupBody,
  AddGroupMemberBody,
  GroupMember,
} from '@protocol/schemas/contact-relationships'

// ---------------------------------------------------------------------------
// Inferred row types from Drizzle schema
// ---------------------------------------------------------------------------

type ContactRow = typeof contacts.$inferSelect
type RelationshipRow = typeof contactRelationships.$inferSelect
type AffinityGroupRow = typeof affinityGroups.$inferSelect
type GroupMemberRow = typeof groupMembers.$inferSelect
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

/**
 * The tables that name a contact with no foreign key to it, so nothing cascades from a
 * contact delete: a hard delete (spec 2026-11-25 §5.2) removes the contact's rows from each,
 * in this order, and then the contact. `contact_team_assignments` is not here because its
 * foreign key cascades.
 *
 * `hardDeleteContacts` deletes exactly these, and so does the migration that turned the
 * soft-deleted rows into hard deletes (20261201114623). `__tests__/unit/contact-hard-delete-coverage.test.ts`
 * derives the set from the schema and fails if a table naming a contact is missing here, or if
 * the migration's deletes drift from this order.
 */
export const CONTACT_DEPENDENT_TABLES = ['contact_relationships', 'group_members', 'case_contacts'] as const

/**
 * Hard-delete contacts that the caller has already verified belong to `hubId`: every row in
 * CONTACT_DEPENDENT_TABLES that names one of them, then the contacts. The counters those rows
 * fed (`affinity_groups.member_count`, `case_records.contact_count`) drop with them, as
 * `removeGroupMember` and `CasesService.unlinkContact` drop them for a single row.
 *
 * Runs inside the caller's transaction, so the contact never outlives what hangs off it or
 * the other way round. Every contact delete goes through here except `purgeHub`, which removes
 * a whole hub and everything in it.
 */
export async function hardDeleteContacts(tx: Tx, hubId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const now = new Date()

  // 1. contact_relationships: either side names the contact.
  await tx.delete(contactRelationships).where(or(
    inArray(contactRelationships.contactIdA, ids),
    inArray(contactRelationships.contactIdB, ids),
  ))

  // 2. group_members, and each group's member count.
  const memberships = await tx.delete(groupMembers)
    .where(inArray(groupMembers.contactId, ids))
    .returning({ groupId: groupMembers.groupId })
  for (const [groupId, removed] of tally(memberships.map((m) => m.groupId))) {
    await tx.update(affinityGroups)
      .set({ memberCount: sql`GREATEST(0, ${affinityGroups.memberCount} - ${removed})`, updatedAt: now })
      .where(eq(affinityGroups.id, groupId))
  }

  // 3. case_contacts, and each case's contact count.
  const links = await tx.delete(caseContacts)
    .where(inArray(caseContacts.contactId, ids))
    .returning({ caseId: caseContacts.caseId })
  for (const [caseId, removed] of tally(links.map((l) => l.caseId))) {
    await tx.update(caseRecords)
      .set({ contactCount: sql`GREATEST(0, ${caseRecords.contactCount} - ${removed})`, updatedAt: now })
      .where(eq(caseRecords.id, caseId))
  }

  // 4. The contacts themselves. Team assignments cascade.
  await tx.delete(contacts).where(and(eq(contacts.hubId, hubId), inArray(contacts.id, ids)))
}

function tally(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1)
  return counts
}

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface ListContactsInput {
  hubId: string
  page?: number
  limit?: number
}

// ---------------------------------------------------------------------------
// ContactsService
// ---------------------------------------------------------------------------

export class ContactsService {
  constructor(protected db: Database) {}

  // =========================================================================
  // Contact CRUD
  // =========================================================================

  async create(input: CreateContactBody): Promise<ContactRow> {
    const now = new Date()
    const [contact] = await this.db
      .insert(contacts)
      .values({
        hubId: input.hubId,
        identifierHashes: input.identifierHashes ?? [],
        nameHash: input.nameHash ?? null,
        trigramTokens: input.trigramTokens ?? [],
        encryptedSummary: input.encryptedSummary,
        summaryEnvelopes: input.summaryEnvelopes,
        encryptedPii: input.encryptedPII ?? null,
        piiEnvelopes: input.piiEnvelopes ?? null,
        tagHashes: input.tagHashes ?? [],
        blindIndexes: input.blindIndexes ?? {},
        caseCount: 0,
        noteCount: 0,
        interactionCount: 0,
        lastInteractionAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    return contact
  }

  async get(id: string): Promise<ContactRow> {
    const rows = await this.db
      .select()
      .from(contacts)
      .where(eq(contacts.id, id))

    if (rows.length === 0) {
      throw new ServiceError(404, 'Contact not found')
    }
    const contact = rows[0]
    if (contact.needsReencryption) {
      logger.warn('SECURITY: Plaintext contact accessed — re-encryption required', {
        contactId: contact.id,
        hubId: contact.hubId,
      })
    }
    return contact
  }

  async update(id: string, input: UpdateContactBody): Promise<ContactRow> {
    // Verify exists
    const existing = await this.db
      .select()
      .from(contacts)
      .where(eq(contacts.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Contact not found')
    }

    const values: Record<string, unknown> = { updatedAt: new Date() }

    if (input.identifierHashes !== undefined) values.identifierHashes = input.identifierHashes
    if (input.nameHash !== undefined) values.nameHash = input.nameHash
    if (input.trigramTokens !== undefined) values.trigramTokens = input.trigramTokens
    if (input.encryptedSummary !== undefined) values.encryptedSummary = input.encryptedSummary
    if (input.summaryEnvelopes !== undefined) values.summaryEnvelopes = input.summaryEnvelopes
    if (input.encryptedPII !== undefined) values.encryptedPii = input.encryptedPII
    if (input.piiEnvelopes !== undefined) values.piiEnvelopes = input.piiEnvelopes
    if (input.tagHashes !== undefined) values.tagHashes = input.tagHashes
    if (input.blindIndexes !== undefined) values.blindIndexes = input.blindIndexes

    const [updated] = await this.db
      .update(contacts)
      .set(values)
      .where(eq(contacts.id, id))
      .returning()

    return updated
  }

  async delete(id: string): Promise<void> {
    const existing = await this.db
      .select({ id: contacts.id, hubId: contacts.hubId })
      .from(contacts)
      .where(eq(contacts.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Contact not found')
    }

    await this.db.transaction((tx) => hardDeleteContacts(tx, existing[0].hubId, [id]))
  }

  async list(input: ListContactsInput): Promise<{
    contacts: ContactRow[]
    total: number
    page: number
    limit: number
    hasMore: boolean
  }> {
    const page = input.page ?? 1
    const limit = Math.min(input.limit ?? 20, 100)
    const offset = (page - 1) * limit

    const conditions = [eq(contacts.hubId, input.hubId)]

    const where = and(...conditions)

    const [totalResult] = await this.db
      .select({ count: count() })
      .from(contacts)
      .where(where)

    const total = totalResult.count

    const rows = await this.db
      .select()
      .from(contacts)
      .where(where)
      // lastInteractionAt is NULL for never-contacted contacts; without a total order
      // their relative order is arbitrary, which makes offset pagination skip or
      // repeat rows between pages. Tie-break newest-first, then by id.
      .orderBy(desc(contacts.lastInteractionAt), desc(contacts.createdAt), desc(contacts.id))
      .limit(limit)
      .offset(offset)

    const plaintextCount = rows.filter((r) => r.needsReencryption).length
    if (plaintextCount > 0) {
      logger.warn('SECURITY: Plaintext contacts returned in list — re-encryption required', {
        hubId: input.hubId,
        plaintextCount,
        page,
      })
    }

    return {
      contacts: rows,
      total,
      page,
      limit,
      hasMore: offset + limit < total,
    }
  }

  // =========================================================================
  // Lookup
  // =========================================================================

  async lookupByIdentifierHash(
    hubId: string,
    identifierHash: string,
  ): Promise<ContactRow | null> {
    const rows = await this.db
      .select()
      .from(contacts)
      .where(
        and(
          eq(contacts.hubId, hubId),
          sql`${contacts.identifierHashes} @> ARRAY[${identifierHash}]::text[]`,
        ),
      )
      .limit(1)

    return rows[0] ?? null
  }

  async lookupByNameHash(
    hubId: string,
    nameHash: string,
  ): Promise<ContactRow | null> {
    const rows = await this.db
      .select()
      .from(contacts)
      .where(
        and(
          eq(contacts.hubId, hubId),
          eq(contacts.nameHash, nameHash),
        ),
      )
      .limit(1)

    return rows[0] ?? null
  }

  // =========================================================================
  // Fuzzy search via trigram tokens (GIN array overlap)
  // =========================================================================

  async searchByTrigramTokens(
    hubId: string,
    tokens: string[],
    limit = 20,
  ): Promise<ContactRow[]> {
    if (tokens.length === 0) return []

    // Array overlap operator: trigram_tokens && ARRAY[tokens]
    // This finds contacts whose trigram_tokens share at least one element
    const tokenArray = sql`ARRAY[${sql.join(
      tokens.map((t) => sql`${t}`),
      sql.raw(','),
    )}]::text[]`

    const rows = await this.db
      .select()
      .from(contacts)
      .where(
        and(
          eq(contacts.hubId, hubId),
          sql`${contacts.trigramTokens} && ${tokenArray}`,
        ),
      )
      .limit(limit)

    return rows
  }

  // =========================================================================
  // Relationships
  // =========================================================================

  async createRelationship(
    contactIdA: string,
    hubId: string,
    createdBy: string,
    input: CreateRelationshipBody,
  ): Promise<RelationshipRow> {
    // Prevent self-relationship
    if (contactIdA === input.contactIdB) {
      throw new ServiceError(400, 'Cannot create a relationship with the same contact')
    }

    // Verify both contacts exist
    const contactA = await this.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.id, contactIdA))
    if (contactA.length === 0) {
      throw new ServiceError(404, 'Contact A not found')
    }

    const contactB = await this.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.id, input.contactIdB))
    if (contactB.length === 0) {
      throw new ServiceError(404, 'Contact B not found')
    }

    // Prevent duplicate relationships (same pair + same type, either direction)
    const existing = await this.db
      .select({ id: contactRelationships.id })
      .from(contactRelationships)
      .where(
        and(
          eq(contactRelationships.relationshipType, input.relationshipType),
          or(
            and(
              eq(contactRelationships.contactIdA, contactIdA),
              eq(contactRelationships.contactIdB, input.contactIdB),
            ),
            and(
              eq(contactRelationships.contactIdA, input.contactIdB),
              eq(contactRelationships.contactIdB, contactIdA),
            ),
          ),
        ),
      )

    if (existing.length > 0) {
      throw new ServiceError(409, 'Relationship already exists')
    }

    const [relationship] = await this.db
      .insert(contactRelationships)
      .values({
        hubId,
        contactIdA,
        contactIdB: input.contactIdB,
        relationshipType: input.relationshipType,
        direction: input.direction ?? 'bidirectional',
        encryptedNotes: input.encryptedNotes ?? null,
        notesEnvelopes: input.notesEnvelopes ?? null,
        createdBy,
      })
      .returning()

    return relationship
  }

  async deleteRelationship(contactId: string, relId: string): Promise<void> {
    // Try forward direction first
    const forward = await this.db
      .select({ id: contactRelationships.id })
      .from(contactRelationships)
      .where(
        and(
          eq(contactRelationships.id, relId),
          or(
            eq(contactRelationships.contactIdA, contactId),
            eq(contactRelationships.contactIdB, contactId),
          ),
        ),
      )

    if (forward.length === 0) {
      throw new ServiceError(404, 'Relationship not found')
    }

    await this.db
      .delete(contactRelationships)
      .where(eq(contactRelationships.id, relId))
  }

  async listRelationships(contactId: string): Promise<RelationshipRow[]> {
    const rows = await this.db
      .select()
      .from(contactRelationships)
      .where(
        or(
          eq(contactRelationships.contactIdA, contactId),
          eq(contactRelationships.contactIdB, contactId),
        ),
      )

    return rows
  }

  // =========================================================================
  // Affinity Groups
  // =========================================================================

  async createGroup(
    hubId: string,
    createdBy: string,
    input: CreateAffinityGroupBody,
  ): Promise<AffinityGroupRow> {
    // Verify all member contacts exist
    for (const member of input.members) {
      const existing = await this.db
        .select({ id: contacts.id })
        .from(contacts)
        .where(eq(contacts.id, member.contactId))
      if (existing.length === 0) {
        throw new ServiceError(404, `Contact ${member.contactId} not found`)
      }
    }

    const [group] = await this.db
      .insert(affinityGroups)
      .values({
        hubId,
        encryptedDetails: input.encryptedDetails,
        detailEnvelopes: input.detailEnvelopes,
        memberCount: input.members.length,
        createdBy,
      })
      .returning()

    // Insert members
    if (input.members.length > 0) {
      await this.db.insert(groupMembers).values(
        input.members.map((m) => ({
          groupId: group.id,
          contactId: m.contactId,
          role: m.role ?? null,
          isPrimary: m.isPrimary ?? false,
        })),
      )
    }

    return group
  }

  async updateGroup(
    id: string,
    input: UpdateAffinityGroupBody,
  ): Promise<AffinityGroupRow> {
    const existing = await this.db
      .select()
      .from(affinityGroups)
      .where(eq(affinityGroups.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Group not found')
    }

    const values: Record<string, unknown> = { updatedAt: new Date() }
    if (input.encryptedDetails !== undefined) values.encryptedDetails = input.encryptedDetails
    if (input.detailEnvelopes !== undefined) values.detailEnvelopes = input.detailEnvelopes

    const [updated] = await this.db
      .update(affinityGroups)
      .set(values)
      .where(eq(affinityGroups.id, id))
      .returning()

    return updated
  }

  async deleteGroup(id: string): Promise<void> {
    const existing = await this.db
      .select({ id: affinityGroups.id })
      .from(affinityGroups)
      .where(eq(affinityGroups.id, id))
    if (existing.length === 0) {
      throw new ServiceError(404, 'Group not found')
    }

    // Delete members first
    await this.db.delete(groupMembers).where(eq(groupMembers.groupId, id))

    // Delete the group
    await this.db.delete(affinityGroups).where(eq(affinityGroups.id, id))
  }

  async listGroups(hubId: string): Promise<AffinityGroupRow[]> {
    return this.db
      .select()
      .from(affinityGroups)
      .where(eq(affinityGroups.hubId, hubId))
  }

  async getGroup(id: string): Promise<AffinityGroupRow> {
    const rows = await this.db
      .select()
      .from(affinityGroups)
      .where(eq(affinityGroups.id, id))
    if (rows.length === 0) {
      throw new ServiceError(404, 'Group not found')
    }
    return rows[0]
  }

  // =========================================================================
  // Group Members
  // =========================================================================

  async addMember(
    groupId: string,
    input: AddGroupMemberBody,
  ): Promise<{ member: GroupMember; memberCount: number }> {
    const group = await this.db
      .select()
      .from(affinityGroups)
      .where(eq(affinityGroups.id, groupId))
    if (group.length === 0) {
      throw new ServiceError(404, 'Group not found')
    }

    // Verify contact exists
    const contact = await this.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.id, input.contactId))
    if (contact.length === 0) {
      throw new ServiceError(404, 'Contact not found')
    }

    // Check if already a member
    const existing = await this.db
      .select()
      .from(groupMembers)
      .where(
        and(
          eq(groupMembers.groupId, groupId),
          eq(groupMembers.contactId, input.contactId),
        ),
      )
    if (existing.length > 0) {
      throw new ServiceError(409, 'Contact is already a member of this group')
    }

    const member: GroupMember = {
      contactId: input.contactId,
      ...(input.role !== undefined ? { role: input.role } : {}),
      isPrimary: input.isPrimary ?? false,
    }
    await this.db.insert(groupMembers).values({
      groupId,
      contactId: member.contactId,
      role: member.role ?? null,
      isPrimary: member.isPrimary,
    })

    const [updated] = await this.db
      .update(affinityGroups)
      .set({
        memberCount: sql`${affinityGroups.memberCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(affinityGroups.id, groupId))
      .returning()

    return { member, memberCount: updated.memberCount }
  }

  async removeMember(
    groupId: string,
    contactId: string,
  ): Promise<{ memberCount: number }> {
    const group = await this.db
      .select()
      .from(affinityGroups)
      .where(eq(affinityGroups.id, groupId))
    if (group.length === 0) {
      throw new ServiceError(404, 'Group not found')
    }

    const member = await this.db
      .select()
      .from(groupMembers)
      .where(
        and(
          eq(groupMembers.groupId, groupId),
          eq(groupMembers.contactId, contactId),
        ),
      )
    if (member.length === 0) {
      throw new ServiceError(404, 'Member not found in group')
    }

    await this.db
      .delete(groupMembers)
      .where(
        and(
          eq(groupMembers.groupId, groupId),
          eq(groupMembers.contactId, contactId),
        ),
      )

    const [updated] = await this.db
      .update(affinityGroups)
      .set({
        memberCount: sql`GREATEST(0, ${affinityGroups.memberCount} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(affinityGroups.id, groupId))
      .returning()

    return { memberCount: updated.memberCount }
  }

  async listMembers(
    groupId: string,
  ): Promise<GroupMemberRow[]> {
    const group = await this.db
      .select({ id: affinityGroups.id })
      .from(affinityGroups)
      .where(eq(affinityGroups.id, groupId))
    if (group.length === 0) {
      throw new ServiceError(404, 'Group not found')
    }

    return this.db
      .select()
      .from(groupMembers)
      .where(eq(groupMembers.groupId, groupId))
  }

  // =========================================================================
  // Reverse lookup: groups for a contact
  // =========================================================================

  async listGroupsForContact(contactId: string): Promise<AffinityGroupRow[]> {
    const memberships = await this.db
      .select({ groupId: groupMembers.groupId })
      .from(groupMembers)
      .where(eq(groupMembers.contactId, contactId))

    if (memberships.length === 0) return []

    const groupIds = memberships.map((m) => m.groupId)
    const rows = await this.db
      .select()
      .from(affinityGroups)
      .where(sql`${affinityGroups.id} = ANY(ARRAY[${sql.join(
        groupIds.map((id) => sql`${id}`),
        sql.raw(','),
      )}]::text[])`)

    return rows
  }

  // =========================================================================
  // Interaction metadata updates
  // =========================================================================

  async incrementNoteCount(id: string): Promise<void> {
    const result = await this.db
      .update(contacts)
      .set({
        noteCount: sql`${contacts.noteCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(contacts.id, id))
      .returning({ id: contacts.id })

    if (result.length === 0) {
      throw new ServiceError(404, 'Contact not found')
    }
  }

  async updateLastInteraction(id: string): Promise<{ interactionCount: number }> {
    const now = new Date()
    const [updated] = await this.db
      .update(contacts)
      .set({
        interactionCount: sql`${contacts.interactionCount} + 1`,
        lastInteractionAt: now,
        updatedAt: now,
      })
      .where(eq(contacts.id, id))
      .returning({ interactionCount: contacts.interactionCount })

    if (!updated) {
      throw new ServiceError(404, 'Contact not found')
    }

    return { interactionCount: updated.interactionCount }
  }

  // =========================================================================
  // Merge contacts (client-side re-encryption)
  // =========================================================================

  async mergeContacts(
    hubId: string,
    body: MergeContactsBody,
  ): Promise<{ primaryId: string; secondaryId: string; mergedAt: string }> {
    const { primaryId, secondaryId, mergedEncryptedSummary, mergedSummaryEnvelopes,
      mergedBlindIndexes, mergedTrigramTokens, mergedNameHash } = body

    // The secondary is deleted: merging a contact into itself would delete the contact.
    if (primaryId === secondaryId) throw new ServiceError(400, 'cannot merge a contact into itself')

    const [primary, secondary] = await Promise.all([
      this.db.select().from(contacts).where(
        and(eq(contacts.id, primaryId), eq(contacts.hubId, hubId))
      ).limit(1),
      this.db.select().from(contacts).where(
        and(eq(contacts.id, secondaryId), eq(contacts.hubId, hubId))
      ).limit(1),
    ])

    if (!primary[0]) throw new ServiceError(404, 'primary contact not found')
    if (!secondary[0]) throw new ServiceError(404, 'secondary contact not found')
    if (secondary[0].hubId !== primary[0].hubId) throw new ServiceError(400, 'cross-hub merge not permitted')

    const mergedAt = new Date()

    await this.db.transaction(async (tx) => {
      // 1. Update primary with merged encrypted data and indexes
      await tx.update(contacts)
        .set({
          encryptedSummary: mergedEncryptedSummary,
          summaryEnvelopes: mergedSummaryEnvelopes,
          identifierHashes: mergedBlindIndexes.identifierHashes ?? [],
          tagHashes: mergedBlindIndexes.tagHashes ?? [],
          trigramTokens: mergedTrigramTokens ?? [],
          nameHash: mergedNameHash ?? null,
          updatedAt: mergedAt,
        })
        .where(eq(contacts.id, primaryId))

      // 2. Relink relationships (contactIdA / contactIdB)
      await tx.update(contactRelationships)
        .set({ contactIdA: primaryId })
        .where(and(
          eq(contactRelationships.contactIdA, secondaryId),
          eq(contactRelationships.hubId, hubId),
        ))
      await tx.update(contactRelationships)
        .set({ contactIdB: primaryId })
        .where(and(
          eq(contactRelationships.contactIdB, secondaryId),
          eq(contactRelationships.hubId, hubId),
        ))

      // 3. Relink group memberships. A group that already has the primary keeps its one
      // membership and counts one member fewer.
      await tx.execute(sql`
        WITH dropped AS (
          DELETE FROM group_members
          WHERE contact_id = ${secondaryId}
            AND group_id IN (SELECT group_id FROM group_members WHERE contact_id = ${primaryId})
          RETURNING group_id
        )
        UPDATE affinity_groups
        SET member_count = GREATEST(0, member_count - 1), updated_at = now()
        WHERE id IN (SELECT group_id FROM dropped)
      `)
      await tx.update(groupMembers)
        .set({ contactId: primaryId })
        .where(eq(groupMembers.contactId, secondaryId))

      // 4. Case links follow the contact: a case that named the secondary names the primary
      // (one that named both keeps its single link).
      // A case that loses its duplicate link counts one contact fewer.
      await tx.execute(sql`
        WITH dropped AS (
          DELETE FROM case_contacts
          WHERE contact_id = ${secondaryId}
            AND case_id IN (SELECT case_id FROM case_contacts WHERE contact_id = ${primaryId})
          RETURNING case_id
        )
        UPDATE case_records
        SET contact_count = GREATEST(0, contact_count - 1), updated_at = now()
        WHERE id IN (SELECT case_id FROM dropped)
      `)
      await tx.execute(sql`UPDATE case_contacts SET contact_id = ${primaryId} WHERE contact_id = ${secondaryId}`)

      // 5. Delete the secondary. A merge is a delete, not a flag: the row, its
      // sealed summary and PII and its index tokens leave the database (spec §5.2).
      // Everything that named it now names the primary, so nothing else goes with it.
      await hardDeleteContacts(tx, hubId, [secondaryId])
    })

    return { primaryId, secondaryId, mergedAt: mergedAt.toISOString() }
  }

  // =========================================================================
  // Bulk contact operations
  // =========================================================================

  async bulkAction(
    hubId: string,
    body: BulkContactAction,
  ): Promise<{ affected: number; action: string }> {
    const { action, contactIds } = body

    // Verify all contacts belong to this hub
    const existing = await this.db.select({ id: contacts.id })
      .from(contacts)
      .where(and(
        inArray(contacts.id, contactIds),
        eq(contacts.hubId, hubId),
      ))
    const validIds = existing.map(r => r.id)

    if (action === 'delete') {
      // A hard delete (spec §5.2), scoped to the hub the ids were verified against.
      if (validIds.length > 0) {
        await this.db.transaction((tx) => hardDeleteContacts(tx, hubId, validIds))
      }
      return { affected: validIds.length, action }
    }

    if (action === 'add-tags' || action === 'remove-tags') {
      const indexes = body.payload.updatedBlindIndexes ?? []
      if (indexes.length > 0) {
        await Promise.all(indexes.map(({ contactId, tagHashes }) =>
          this.db.update(contacts)
            .set({ tagHashes })
            .where(and(eq(contacts.id, contactId), eq(contacts.hubId, hubId)))
        ))
      }
      return { affected: validIds.length, action }
    }

    if (action === 'add-to-group') {
      const { groupId } = body.payload
      const rows = validIds.map(contactId => ({ contactId, groupId }))
      if (rows.length > 0) {
        await this.db.insert(groupMembers).values(rows).onConflictDoNothing()
      }
      return { affected: validIds.length, action }
    }

    if (action === 'remove-from-group') {
      const { groupId } = body.payload
      if (validIds.length > 0) {
        await this.db.delete(groupMembers)
          .where(and(
            inArray(groupMembers.contactId, validIds),
            eq(groupMembers.groupId, groupId),
          ))
      }
      return { affected: validIds.length, action }
    }

    if (action === 'set-risk-level') {
      // riskLevel is stored as a tag-like blind index — we track the hash in blindIndexes
      // This is a no-op at the DB level since risk levels are encrypted in the contact profile.
      // The action is audited for compliance purposes.
      return { affected: validIds.length, action }
    }

    throw new ServiceError(400, `unknown bulk action: ${action}`)
  }

  // =========================================================================
  // Batch create contacts (import)
  // =========================================================================

  async bulkCreate(
    hubId: string,
    batch: BulkCreateContactBody['contacts'],
  ): Promise<{ created: number; contactIds: string[] }> {
    if (batch.length > 100) throw new ServiceError(400, 'batch exceeds maximum of 100')

    const rows = batch.map(c => ({
      id: crypto.randomUUID(),
      hubId,
      encryptedSummary: c.encryptedSummary,
      summaryEnvelopes: c.summaryEnvelopes,
      identifierHashes: c.blindIndexes.identifierHashes ?? [],
      tagHashes: c.blindIndexes.tagHashes ?? [],
      trigramTokens: c.trigramTokens ?? [],
      nameHash: c.nameHash ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }))

    await this.db.insert(contacts).values(rows)

    return { created: rows.length, contactIds: rows.map(r => r.id) }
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

    await clearTables(this.db, [groupMembers, affinityGroups, contactRelationships, contacts])
  }
}
