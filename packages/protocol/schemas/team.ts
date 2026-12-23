import { z } from 'zod'
import { hubTierSchema, storedSealedTierSchema } from './sealed'

// --- Response schemas ---

export const teamResponseSchema = z.object({
  id: z.string(),
  hubId: z.string(),
  /** `{ name, description }` as one `hub`-tier document (type `team`), sealed to `members` (#2961). */
  sealed: storedSealedTierSchema,
  createdBy: z.string(),
  memberCount: z.number(),
  contactCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export type TeamResponse = z.infer<typeof teamResponseSchema>

export const teamListResponseSchema = z.object({
  teams: z.array(teamResponseSchema),
})
export type TeamListResponse = z.infer<typeof teamListResponseSchema>

export const teamMemberResponseSchema = z.object({
  teamId: z.string(),
  userPubkey: z.string(),
  addedBy: z.string(),
  createdAt: z.string(),
})

export type TeamMemberResponse = z.infer<typeof teamMemberResponseSchema>

export const teamMemberListResponseSchema = z.object({
  members: z.array(teamMemberResponseSchema),
})
export type TeamMemberListResponse = z.infer<typeof teamMemberListResponseSchema>

export const contactTeamAssignmentResponseSchema = z.object({
  id: z.string(),
  contactId: z.string(),
  teamId: z.string(),
  hubId: z.string(),
  assignedBy: z.string(),
  createdAt: z.string(),
})

export type ContactTeamAssignmentResponse = z.infer<typeof contactTeamAssignmentResponseSchema>

export const contactTeamAssignmentListResponseSchema = z.object({
  assignments: z.array(contactTeamAssignmentResponseSchema),
})
export type ContactTeamAssignmentListResponse = z.infer<typeof contactTeamAssignmentListResponseSchema>

// --- Input schemas ---

export const createTeamBodySchema = z.object({
  id: z.string().uuid(),
  /** `{ name, description }`, sealed to `members` at its current epoch (the write guard checks). */
  sealed: hubTierSchema,
})

export type CreateTeamBody = z.infer<typeof createTeamBodySchema>

export const updateTeamBodySchema = z.object({
  /** The whole `{ name, description }` value, re-sealed under a fresh DEK (D5). */
  sealed: hubTierSchema,
})

export type UpdateTeamBody = z.infer<typeof updateTeamBodySchema>

export const addTeamMembersBodySchema = z.object({
  pubkeys: z.array(z.string()).min(1),
})

export const assignTeamContactsBodySchema = z.object({
  contactIds: z.array(z.string()).min(1),
})
