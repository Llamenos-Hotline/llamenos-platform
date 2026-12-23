/**
 * TeamsService — hub-scoped team CRUD with sealed names and member management.
 *
 * A team's `{ name, description }` is one `hub`-tier document (type `team`,
 * format 2) sealed by a member's device to the hub's `members` group (#2961);
 * the server never sees plaintext, and every write passes the group-keys write
 * guard. Contact–team assignments are also stored here.
 */
import { eq, and, count, inArray } from 'drizzle-orm'
import type { Database } from '../db'
import { teams, teamMembers, contactTeamAssignments, contacts } from '../db/schema'
import type { HubTier, StoredSealedTier } from '@protocol/schemas/sealed'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import type { GroupKeysService } from './group-keys'
import { ServiceError } from './service-error'

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

type TeamRow = typeof teams.$inferSelect
type TeamMemberRow = typeof teamMembers.$inferSelect
type ContactTeamAssignmentRow = typeof contactTeamAssignments.$inferSelect

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

export interface CreateTeamInput {
  id: string
  hubId: string
  sealed: HubTier
  createdBy: string
}

export interface UpdateTeamInput {
  sealed: HubTier
}

/** A team as the routes return it: the row without its raw blob, its sealed value and its counts. */
export interface TeamWithCounts extends Omit<TeamRow, 'sealedBlob'> {
  sealed: StoredSealedTier
  memberCount: number
  contactCount: number
}

// ---------------------------------------------------------------------------
// TeamsService
// ---------------------------------------------------------------------------

export class TeamsService {
  constructor(protected db: Database, private readonly groupKeys: GroupKeysService) {}

  async createTeam(input: CreateTeamInput): Promise<TeamWithCounts> {
    await this.db.transaction(async (tx) => {
      await tx.insert(teams).values({
        id: input.id,
        hubId: input.hubId,
        sealedBlob: input.sealed.blob,
        createdBy: input.createdBy,
      })
      await this.groupKeys.putHubValue(tx, input.hubId, HUB_VALUE_TYPE.team, input.id, input.sealed)
    })
    return this.getTeam(input.id, input.hubId)
  }

  private async withSealed<T extends { id: string; sealedBlob: string }>(hubId: string, rows: T[]): Promise<(Omit<T, 'sealedBlob'> & { sealed: StoredSealedTier })[]> {
    const sealed = await this.groupKeys.hubValues(hubId, HUB_VALUE_TYPE.team, rows)
    return rows.map(({ sealedBlob: _blob, ...row }) => ({ ...row, sealed: sealed.get(row.id)! }))
  }

  async getTeam(id: string, hubId: string): Promise<TeamWithCounts> {
    const [team] = await this.db
      .select()
      .from(teams)
      .where(and(eq(teams.id, id), eq(teams.hubId, hubId)))

    if (!team) throw new ServiceError(404, 'Team not found')

    const [[{ memberCount }], [{ contactCount }]] = await Promise.all([
      this.db
        .select({ memberCount: count() })
        .from(teamMembers)
        .where(eq(teamMembers.teamId, id)),
      this.db
        .select({ contactCount: count() })
        .from(contactTeamAssignments)
        .where(eq(contactTeamAssignments.teamId, id)),
    ])

    const [withSealed] = await this.withSealed(hubId, [team])
    return {
      ...withSealed!,
      memberCount: Number(memberCount),
      contactCount: Number(contactCount),
    }
  }

  async listTeams(hubId: string): Promise<TeamWithCounts[]> {
    const rows = await this.db
      .select()
      .from(teams)
      .where(eq(teams.hubId, hubId))
      .orderBy(teams.createdAt)

    if (rows.length === 0) return []

    const teamIds = rows.map((t) => t.id)

    // Batch count members and contacts for all teams in one query each
    const [memberCounts, contactCounts] = await Promise.all([
      this.db
        .select({ teamId: teamMembers.teamId, cnt: count() })
        .from(teamMembers)
        .where(inArray(teamMembers.teamId, teamIds))
        .groupBy(teamMembers.teamId),
      this.db
        .select({ teamId: contactTeamAssignments.teamId, cnt: count() })
        .from(contactTeamAssignments)
        .where(inArray(contactTeamAssignments.teamId, teamIds))
        .groupBy(contactTeamAssignments.teamId),
    ])
    const memberCountMap = new Map(memberCounts.map((r) => [r.teamId, Number(r.cnt)]))
    const contactCountMap = new Map(contactCounts.map((r) => [r.teamId, Number(r.cnt)]))

    return (await this.withSealed(hubId, rows)).map((t) => ({
      ...t,
      memberCount: memberCountMap.get(t.id) ?? 0,
      contactCount: contactCountMap.get(t.id) ?? 0,
    }))
  }

  async updateTeam(id: string, hubId: string, input: UpdateTeamInput): Promise<TeamWithCounts> {
    await this.db.transaction(async (tx) => {
      const updated = await tx
        .update(teams)
        .set({ sealedBlob: input.sealed.blob, updatedAt: new Date() })
        .where(and(eq(teams.id, id), eq(teams.hubId, hubId)))
        .returning({ id: teams.id })
      if (updated.length === 0) throw new ServiceError(404, 'Team not found')
      await this.groupKeys.putHubValue(tx, hubId, HUB_VALUE_TYPE.team, id, input.sealed)
    })

    return this.getTeam(id, hubId)
  }

  async deleteTeam(id: string, hubId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const result = await tx
        .delete(teams)
        .where(and(eq(teams.id, id), eq(teams.hubId, hubId)))
        .returning({ id: teams.id })
      if (result.length === 0) throw new ServiceError(404, 'Team not found')
      // No header outlives its document.
      await this.groupKeys.deleteHeaders(tx, { hub: hubId, typeRef: HUB_VALUE_TYPE.team }, [id])
    })
  }

  // -------------------------------------------------------------------------
  // Members
  // -------------------------------------------------------------------------

  async listMembers(teamId: string, hubId: string): Promise<TeamMemberRow[]> {
    // Verify team belongs to hub
    await this.getTeam(teamId, hubId)

    return this.db
      .select()
      .from(teamMembers)
      .where(eq(teamMembers.teamId, teamId))
      .orderBy(teamMembers.createdAt)
  }

  async addMembers(teamId: string, hubId: string, pubkeys: string[], addedBy: string): Promise<void> {
    // Verify team belongs to hub
    await this.getTeam(teamId, hubId)

    if (pubkeys.length === 0) return

    await this.db
      .insert(teamMembers)
      .values(pubkeys.map((pk) => ({ teamId, userPubkey: pk, addedBy })))
      .onConflictDoNothing()
  }

  async removeMember(teamId: string, hubId: string, userPubkey: string): Promise<void> {
    // Verify team belongs to hub
    await this.getTeam(teamId, hubId)

    await this.db
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userPubkey, userPubkey)))
  }

  // -------------------------------------------------------------------------
  // Contact assignments
  // -------------------------------------------------------------------------

  async listContactAssignments(teamId: string, hubId: string): Promise<ContactTeamAssignmentRow[]> {
    await this.getTeam(teamId, hubId)

    return this.db
      .select()
      .from(contactTeamAssignments)
      .where(and(eq(contactTeamAssignments.teamId, teamId), eq(contactTeamAssignments.hubId, hubId)))
      .orderBy(contactTeamAssignments.createdAt)
  }

  async assignContacts(teamId: string, hubId: string, contactIds: string[], assignedBy: string): Promise<void> {
    await this.getTeam(teamId, hubId)

    if (contactIds.length === 0) return

    // Every contact must be this hub's, with the same 404 whether it does not exist or
    // lives in another hub (#3442). The database refuses it too
    // (contact_team_assignments_contact_hub_fk).
    const wanted = [...new Set(contactIds)]
    const found = await this.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(inArray(contacts.id, wanted), eq(contacts.hubId, hubId)))
    if (found.length !== wanted.length) throw new ServiceError(404, 'Contact not found')

    await this.db
      .insert(contactTeamAssignments)
      .values(contactIds.map((cid) => ({ contactId: cid, teamId, hubId, assignedBy })))
      .onConflictDoNothing()
  }

  async unassignContact(teamId: string, hubId: string, contactId: string): Promise<void> {
    await this.getTeam(teamId, hubId)

    await this.db
      .delete(contactTeamAssignments)
      .where(
        and(
          eq(contactTeamAssignments.teamId, teamId),
          eq(contactTeamAssignments.contactId, contactId),
          eq(contactTeamAssignments.hubId, hubId),
        ),
      )
  }

  async listTeamsForContact(contactId: string, hubId: string): Promise<TeamWithCounts[]> {
    const assignments = await this.db
      .select({ teamId: contactTeamAssignments.teamId })
      .from(contactTeamAssignments)
      .where(
        and(
          eq(contactTeamAssignments.contactId, contactId),
          eq(contactTeamAssignments.hubId, hubId),
        ),
      )

    const teamFetches = assignments.map((a) => this.getTeam(a.teamId, hubId))
    return Promise.all(teamFetches)
  }
}
