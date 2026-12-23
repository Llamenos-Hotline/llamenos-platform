/**
 * TagsService — hub-scoped tag CRUD with sealed labels.
 *
 * A tag's `{ label, category }` is one `hub`-tier document (type `tag`,
 * format 2) sealed by a member's device to the hub's `members` group (#2961):
 * the blob is on the row, its headers in `sealed_document_headers`, and every
 * write passes the group-keys write guard. The `name` field is a plaintext slug
 * (lowercase kebab-case) used for blind-index lookups. Tag–contact
 * associations are stored in contacts.tagHashes as HMAC indexes.
 */
import { eq, and } from 'drizzle-orm'
import type { Database } from '../db'
import { tags } from '../db/schema'
import type { HubTier, StoredSealedTier } from '@protocol/schemas/sealed'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import type { GroupKeysService } from './group-keys'
import { ServiceError } from './service-error'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type TagRow = typeof tags.$inferSelect

/** A tag as the routes return it: the row without its raw blob, and its sealed value. */
export type Tag = Omit<TagRow, 'sealedBlob'> & { sealed: StoredSealedTier }

export interface CreateTagInput {
  id: string
  hubId: string
  name: string
  color?: string
  sealed: HubTier
  createdBy: string
}

export interface UpdateTagInput {
  color?: string
  sealed?: HubTier
}

// ---------------------------------------------------------------------------
// TagsService
// ---------------------------------------------------------------------------

export class TagsService {
  constructor(protected db: Database, private readonly groupKeys: GroupKeysService) {}

  async createTag(input: CreateTagInput): Promise<Tag> {
    await this.db.transaction(async (tx) => {
      await tx.insert(tags).values({
        id: input.id,
        hubId: input.hubId,
        name: input.name,
        color: input.color ?? '#6b7280',
        sealedBlob: input.sealed.blob,
        createdBy: input.createdBy,
      })
      await this.groupKeys.putHubValue(tx, input.hubId, HUB_VALUE_TYPE.tag, input.id, input.sealed)
    })
    return this.getTag(input.id, input.hubId)
  }

  async getTag(id: string, hubId: string): Promise<Tag> {
    const [tag] = await this.db
      .select()
      .from(tags)
      .where(and(eq(tags.id, id), eq(tags.hubId, hubId)))

    if (!tag) throw new ServiceError(404, 'Tag not found')
    return (await this.withSealed(hubId, [tag]))[0]!
  }

  async listTags(hubId: string): Promise<Tag[]> {
    const rows = await this.db
      .select()
      .from(tags)
      .where(eq(tags.hubId, hubId))
      .orderBy(tags.name)
    return this.withSealed(hubId, rows)
  }

  async updateTag(id: string, hubId: string, input: UpdateTagInput): Promise<Tag> {
    await this.db.transaction(async (tx) => {
      const updates: Partial<typeof tags.$inferInsert> = {}
      if (input.color !== undefined) updates.color = input.color
      if (input.sealed !== undefined) updates.sealedBlob = input.sealed.blob
      if (Object.keys(updates).length === 0) return
      const updated = await tx
        .update(tags)
        .set(updates)
        .where(and(eq(tags.id, id), eq(tags.hubId, hubId)))
        .returning({ id: tags.id })
      if (updated.length === 0) throw new ServiceError(404, 'Tag not found')
      if (input.sealed !== undefined) await this.groupKeys.putHubValue(tx, hubId, HUB_VALUE_TYPE.tag, id, input.sealed)
    })
    return this.getTag(id, hubId)
  }

  async deleteTag(id: string, hubId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const result = await tx
        .delete(tags)
        .where(and(eq(tags.id, id), eq(tags.hubId, hubId)))
        .returning({ id: tags.id })
      if (result.length === 0) throw new ServiceError(404, 'Tag not found')
      // No header outlives its document.
      await this.groupKeys.deleteHeaders(tx, { hub: hubId, typeRef: HUB_VALUE_TYPE.tag }, [id])
    })
  }

  private async withSealed(hubId: string, rows: TagRow[]): Promise<Tag[]> {
    const sealed = await this.groupKeys.hubValues(hubId, HUB_VALUE_TYPE.tag, rows)
    return rows.map(({ sealedBlob: _blob, ...row }) => ({ ...row, sealed: sealed.get(row.id)! }))
  }
}
