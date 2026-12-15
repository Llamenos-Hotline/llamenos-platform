import { z } from 'zod'
import { hubTierSchema, storedSealedTierSchema } from './sealed'

// --- Response schemas ---

export const tagResponseSchema = z.object({
  id: z.string(),
  hubId: z.string(),
  name: z.string(),
  color: z.string(),
  /**
   * `{ label, category }` as one `hub`-tier document (type `tag`), sealed to
   * the hub's `members` group (#2961). The server reads none of it.
   */
  sealed: storedSealedTierSchema,
  createdBy: z.string(),
  createdAt: z.string(),
})

export type TagResponse = z.infer<typeof tagResponseSchema>

export const tagListResponseSchema = z.object({
  tags: z.array(tagResponseSchema),
})
export type TagListResponse = z.infer<typeof tagListResponseSchema>

export const tagDeleteResponseSchema = z.object({
  removedFromContacts: z.number(),
})
export type TagDeleteResponse = z.infer<typeof tagDeleteResponseSchema>

// --- Input schemas ---

export const createTagBodySchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(100).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().default('#6b7280'),
  /** `{ label, category }`, sealed to `members` at its current epoch (the write guard checks). */
  sealed: hubTierSchema,
})

export type CreateTagBody = z.input<typeof createTagBodySchema>

export const updateTagBodySchema = z.object({
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /** The whole `{ label, category }` value, re-sealed under a fresh DEK (D5). */
  sealed: hubTierSchema.optional(),
})

export type UpdateTagBody = z.infer<typeof updateTagBodySchema>
