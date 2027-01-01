/**
 * BlastsService — replaces BlastDO.
 *
 * Manages subscriber lists, broadcast messaging, blast settings,
 * keyword handling, and delivery lifecycle.
 * All state is stored in PostgreSQL via Drizzle ORM, unifying the
 * previously duplicated data stores from ConversationDO and BlastDO.
 */
import { clearTables } from '../db/reset-tables'
import { eq, and, desc, sql, count, inArray } from 'drizzle-orm'
import type { Database } from '../db'
import {
  subscribers,
  blasts,
  blastDeliveries,
  blastSettings as blastSettingsTable,
} from '../db/schema'
import type {
  MessagingChannelType,
  Subscriber,
  BlastSettings,
  BlastContent,
  MultiBlastContent,
  BlastDeliveryStatus,
  BlastStats,
  SubscriberChannel,
} from '@shared/types'
import { DEFAULT_BLAST_SETTINGS } from '@shared/types'
import { computeRetryDecision } from '../lib/blast-delivery'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { utf8ToBytes } from '@noble/ciphers/utils.js'
import { HMAC_PREFERENCE_TOKEN } from '@shared/crypto-labels'
import { sealBlastSubscriber } from '../lib/crypto'
import { messagingContactHash, canonicalSubscriberIdentifier } from '../lib/messaging-contact-hash'
import { ServiceError } from './service-error'
import { blastErrorCodeSchema } from '@protocol/schemas/blasts'
import { MessagingSuppressionService } from './messaging-suppression'
import type { SendFailure } from '../messaging/send-failure'
import { normalizeSignalUsername } from '@protocol/schemas/signal-username'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SubscriberFilters {
  hubId?: string
  tag?: string
  channel?: MessagingChannelType
  status?: Subscriber['status']
  limit?: number
  offset?: number
}

export interface CreateBlastInput {
  hubId?: string
  name: string
  content: BlastContent | MultiBlastContent
  defaultLanguage?: string
  targetChannels: MessagingChannelType[]
  targetTags?: string[]
  targetLanguages?: string[]
  createdBy: string
  /** Create it already scheduled. A time that is not in the future creates nothing. */
  scheduledAt?: string
}

/** Who a blast is addressed to. */
export interface BlastTarget {
  targetChannels: MessagingChannelType[]
  targetTags?: string[]
  targetLanguages?: string[]
}

export interface UpdateBlastInput {
  name?: string
  content?: BlastContent | MultiBlastContent
  defaultLanguage?: string
  targetChannels?: MessagingChannelType[]
  targetTags?: string[]
  targetLanguages?: string[]
}

export interface ImportSubscriberEntry {
  identifier: string
  channel: MessagingChannelType
  tags?: string[]
  language?: string
}

export interface SubscriberStats {
  total: number
  byChannel: Record<string, number>
  byStatus: Record<string, number>
}

// Infer row types from the schema
type SubscriberRow = typeof subscribers.$inferSelect
type BlastRow = typeof blasts.$inferSelect
type BlastDeliveryRow = typeof blastDeliveries.$inferSelect

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class BlastsService {
  constructor(
    protected db: Database,
    protected hmacSecret?: string,
    protected serverKek?: string,
    protected messagingHashKey?: string,
    /** The opt-out record: STOP writes it; import and the subscribe keyword consult it. */
    protected suppression: MessagingSuppressionService = new MessagingSuppressionService(db, messagingHashKey),
  ) {}

  /** Seal a subscriber identifier under SERVER_KEK, bound to the subscriber's row; the server needs it back to send. */
  private sealIdentifier(identifier: string, subscriberId: string): string {
    if (!this.serverKek) {
      throw new ServiceError(500, 'Server KEK not configured')
    }
    return sealBlastSubscriber(identifier, subscriberId, this.serverKek)
  }

  // --- Preference token generation ---

  private generatePreferenceToken(identifierHash: string): string {
    if (!this.hmacSecret) {
      throw new ServiceError(500, 'HMAC secret not configured')
    }
    const key = hexToBytes(this.hmacSecret)
    const input = utf8ToBytes(`${HMAC_PREFERENCE_TOKEN}${identifierHash}`)
    return bytesToHex(hmac(sha256, key, input))
  }

  /**
   * The subscriber's identity in a hub: the messaging contact hash, the same value
   * the webhook router computes for a sender and looks the row up by. Every writer
   * of `subscribers.identifier_hash` goes through here or takes the router's value,
   * so a STOP always finds the row an import created (#2261). A phone number is
   * filed in its canonical `+digits` spelling, which the router's lookup always tries.
   */
  private hashIdentifier(identifier: string, channel: MessagingChannelType, hubId: string): string {
    if (!this.messagingHashKey) {
      throw new ServiceError(500, 'Messaging hash key not configured')
    }
    return messagingContactHash(canonicalSubscriberIdentifier(channel, identifier), hubId, this.messagingHashKey)
  }

  // --- Blast settings ---

  async getBlastSettings(hubId: string): Promise<BlastSettings> {
    const [row] = await this.db
      .select()
      .from(blastSettingsTable)
      .where(eq(blastSettingsTable.hubId, hubId))
      .limit(1)

    if (!row) return DEFAULT_BLAST_SETTINGS
    return (row.settings ?? DEFAULT_BLAST_SETTINGS) as BlastSettings
  }

  async updateBlastSettings(hubId: string, data: Partial<BlastSettings>): Promise<BlastSettings> {
    const current = await this.getBlastSettings(hubId)
    const updated: BlastSettings = { ...current, ...data }

    await this.db
      .insert(blastSettingsTable)
      .values({
        hubId,
        settings: updated,
      })
      .onConflictDoUpdate({
        target: blastSettingsTable.hubId,
        set: { settings: updated },
      })

    return updated
  }

  // --- Subscriber CRUD ---

  async getSubscriberByIdentifierHash(
    identifierHash: string,
    hubId?: string,
  ): Promise<SubscriberRow | null> {
    const conditions = [eq(subscribers.identifierHash, identifierHash)]
    if (hubId) conditions.push(eq(subscribers.hubId, hubId))

    const [row] = await this.db
      .select()
      .from(subscribers)
      .where(and(...conditions))
      .limit(1)

    return row ?? null
  }

  /** Every subscriber of the hub filed under any of these hashes — one person can sit under several identifier shapes. */
  async getSubscribersByIdentifierHashes(
    identifierHashes: string[],
    hubId: string,
  ): Promise<SubscriberRow[]> {
    if (identifierHashes.length === 0) return []
    return this.db
      .select()
      .from(subscribers)
      .where(and(eq(subscribers.hubId, hubId), inArray(subscribers.identifierHash, identifierHashes)))
  }

  async getSubscriberById(id: string): Promise<SubscriberRow | null> {
    const [row] = await this.db
      .select()
      .from(subscribers)
      .where(eq(subscribers.id, id))
      .limit(1)
    return row ?? null
  }

  async listSubscribers(
    filters: SubscriberFilters = {},
  ): Promise<{ subscribers: SubscriberRow[]; total: number }> {
    const conditions = []

    if (filters.hubId) {
      conditions.push(eq(subscribers.hubId, filters.hubId))
    }
    if (filters.status) {
      conditions.push(eq(subscribers.status, filters.status))
    }
    if (filters.tag) {
      conditions.push(sql`${filters.tag} = ANY(${subscribers.tags})`)
    }
    if (filters.channel) {
      conditions.push(
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${subscribers.channels}) elem WHERE elem->>'type' = ${filters.channel})`,
      )
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined
    const limit = filters.limit ?? 50
    const offset = filters.offset ?? 0

    const [rows, [totalRow]] = await Promise.all([
      this.db
        .select()
        .from(subscribers)
        .where(where)
        .orderBy(desc(subscribers.subscribedAt))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(subscribers)
        .where(where),
    ])

    return { subscribers: rows, total: totalRow.count }
  }

  async deleteSubscriber(id: string): Promise<void> {
    const result = await this.db
      .delete(subscribers)
      .where(eq(subscribers.id, id))
      .returning({ id: subscribers.id })

    if (result.length === 0) throw new ServiceError(404, 'Subscriber not found')
  }

  /**
   * File subscribers an admin typed in. A Signal one is a username, never a phone number (#4281).
   *
   * An import is not consent, so every row starts unverified and no blast goes to it. On Signal it
   * must stay that way until the person's account id is known too: Signal delivers a STOP under
   * that id and never names the username, so nothing would connect the two.
   */
  async importBulk(
    hubId: string,
    entries: ImportSubscriberEntry[],
  ): Promise<{ imported: number; skipped: number; total: number }> {
    let imported = 0
    let skipped = 0
    const subscribed = entries.map((entry) => {
      if (entry.channel !== 'signal') return entry
      const identifier = normalizeSignalUsername(entry.identifier)
      if (identifier === null) throw new ServiceError(400, 'A Signal subscriber is imported by username, such as name.01')
      return { ...entry, identifier }
    })

    // RACE-09 + RACE-13: INSERT...ON CONFLICT DO UPDATE replaces the
    // SELECT→check→INSERT/UPDATE pattern. Concurrent imports with overlapping
    // identifiers are handled atomically at the database level. Channel merge
    // uses SQL-level jsonb_agg to avoid read-modify-write races.
    for (const entry of subscribed) {
      // An identifier that sent STOP is imported opted out, whether or not it was
      // ever a subscriber here: importing never grants consent. A re-import of an
      // existing row is unsubscribed for the same reason; one that is not
      // suppressed keeps whatever status the row already had.
      const suppressed = await this.suppression.isSuppressed(entry.channel, [entry.identifier])
      const identifierHash = this.hashIdentifier(entry.identifier, entry.channel, hubId)
      const preferenceToken = this.generatePreferenceToken(identifierHash)
      const subscriberId = crypto.randomUUID()
      const encrypted = this.sealIdentifier(entry.identifier, subscriberId)
      const newChannels = [{ type: entry.channel, verified: false }]
      const entryTags = entry.tags ?? []

      const [result] = await this.db
        .insert(subscribers)
        .values({
          id: subscriberId,
          hubId,
          identifierHash,
          encryptedIdentifier: encrypted,
          channels: newChannels,
          tags: entryTags,
          language: entry.language ?? 'en',
          status: suppressed ? 'unsubscribed' : 'active',
          doubleOptInConfirmed: false,
          preferenceToken,
        })
        .onConflictDoUpdate({
          target: [subscribers.hubId, subscribers.identifierHash],
          set: {
            // Merge channels atomically at the SQL level
            channels: sql`(
              SELECT jsonb_agg(DISTINCT elem)
              FROM (
                SELECT elem FROM jsonb_array_elements(${subscribers.channels}) elem
                UNION ALL
                SELECT elem FROM jsonb_array_elements(EXCLUDED."channels") elem
              ) combined
            )`,
            // Merge tags atomically at the SQL level
            tags: entryTags.length > 0
              ? sql`(
                  SELECT COALESCE(array_agg(DISTINCT t), '{}')
                  FROM unnest(${subscribers.tags} || ARRAY[${sql.join(entryTags.map(t => sql`${t}`), sql`,`)}]::text[]) t
                )`
              : subscribers.tags,
            ...(suppressed ? { status: 'unsubscribed' } : {}),
          },
        })
        .returning({ id: subscribers.id, inserted: sql<boolean>`(xmax = 0)` })

      // xmax = 0 on the returned row means a fresh insert; non-zero means the
      // conflict branch updated an existing row. Decided in SQL: the driver's
      // representation of an `xid` is not the same under Bun SQL and postgres-js.
      if (result.inserted) {
        imported++
      } else {
        skipped++
      }
    }

    return { imported, skipped, total: imported + skipped }
  }

  // --- Preference token operations ---

  async validatePreferenceToken(
    token: string,
  ): Promise<{
    id: string
    channels: SubscriberChannel[]
    tags: string[]
    language: string
    status: string
  }> {
    const [row] = await this.db
      .select()
      .from(subscribers)
      .where(eq(subscribers.preferenceToken, token))
      .limit(1)

    if (!row) throw new ServiceError(404, 'Invalid token')

    return {
      id: row.id,
      channels: (row.channels ?? []) as SubscriberChannel[],
      tags: row.tags ?? [],
      language: row.language,
      status: row.status,
    }
  }

  async getByPreferenceToken(token: string): Promise<SubscriberRow> {
    const [row] = await this.db
      .select()
      .from(subscribers)
      .where(eq(subscribers.preferenceToken, token))
      .limit(1)

    if (!row) throw new ServiceError(404, 'Invalid token')
    return row
  }

  async updatePreferences(
    token: string,
    data: { language?: string; status?: 'active' | 'paused' | 'unsubscribed'; tags?: string[] },
  ): Promise<{
    id: string
    channels: SubscriberChannel[]
    tags: string[]
    language: string
    status: string
  }> {
    const sub = await this.getByPreferenceToken(token)

    const updates: Record<string, unknown> = {}
    if (data.language) updates.language = data.language
    if (data.status) updates.status = data.status
    if (data.tags) updates.tags = data.tags

    const [updated] = await this.db
      .update(subscribers)
      .set(updates)
      .where(eq(subscribers.id, sub.id))
      .returning()

    return {
      id: updated.id,
      channels: (updated.channels ?? []) as SubscriberChannel[],
      tags: updated.tags ?? [],
      language: updated.language,
      status: updated.status,
    }
  }

  // --- Keyword handling ---

  async handleSubscriberKeyword(
    hubId: string,
    data: {
      identifier: string
      /** Where a new subscriber is filed. */
      identifierHash: string
      /** Every hash an existing row for this sender may sit under (`identifierHash` included). */
      lookupHashes: string[]
      /**
       * Every identifier of the sender the keyword applies to: a STOP files the
       * opt-out under each; the subscribe keyword is refused while any is suppressed.
       */
      identifiers: string[]
      /** Provider message id of the inbound keyword message. */
      externalId?: string
      keyword: string
      channel: MessagingChannelType
    },
  ): Promise<{ action: string; message: string; subscriberId?: string }> {
    const settings = await this.getBlastSettings(hubId)
    const normalizedKeyword = data.keyword.toUpperCase()

    // --- Unsubscribe ---
    if (
      normalizedKeyword === settings.unsubscribeKeyword.toUpperCase() ||
      normalizedKeyword === 'STOP'
    ) {
      // The opt-out is recorded against the identifier first, subscriber or not:
      // a STOP from someone we hold no row for must still stop a later import, or
      // any other send, from reaching them.
      await this.suppression.suppress({
        channel: data.channel,
        identifiers: data.identifiers,
        sourceHubId: hubId || undefined,
        sourceExternalId: data.externalId,
      })
      // Every row the sender sits under, not the first: an opt-out must hold for
      // each identifier shape the same person is subscribed by.
      const existing = await this.getSubscribersByIdentifierHashes(data.lookupHashes, hubId)
      if (existing.length > 0) {
        await this.db
          .update(subscribers)
          .set({ status: 'unsubscribed' })
          .where(inArray(subscribers.id, existing.map((row) => row.id)))
      }
      return { action: 'unsubscribed', message: settings.unsubscribeMessage }
    }

    // --- Subscribe ---
    if (normalizedKeyword === settings.subscribeKeyword.toUpperCase()) {
      // The hub's subscribe keyword is not the deployment-wide opt-in: a sender
      // who sent STOP must send START first (the router clears the opt-out on
      // OPT_IN_KEYWORDS). Until then nothing is subscribed, so no row claims
      // consent the send path would refuse anyway.
      if (await this.suppression.isSuppressed(data.channel, data.identifiers)) {
        return { action: 'suppressed', message: '' }
      }
      const [existing] = await this.getSubscribersByIdentifierHashes(data.lookupHashes, hubId)
      if (existing) {
        // RACE-13: Atomic channel merge at the SQL level to avoid read-modify-write race.
        // Uses jsonb_agg(DISTINCT elem) to merge existing channels with the new one.
        //
        // The payload goes through `(...)::text::jsonb`, not `...::jsonb`:
        // binding a JS *string* straight to a jsonb parameter position reaches
        // Postgres double-encoded — a jsonb *string scalar* — so the merged
        // array gained a quoted string instead of a channel object. Every
        // consumer reads channels with `elem->>'type'`, which is NULL for a
        // string element, so the re-subscribed channel was invisible to the
        // subscriber filter and to blast recipient selection. Same warning as
        // identity.ts and erasure.ts.
        const newChannel = JSON.stringify({ type: data.channel, verified: true })
        await this.db
          .update(subscribers)
          .set({
            status: 'active',
            channels: sql`(
              SELECT jsonb_agg(DISTINCT elem)
              FROM (
                SELECT elem FROM jsonb_array_elements(${subscribers.channels}) elem
                UNION ALL
                SELECT (${newChannel})::text::jsonb
              ) combined
            )`,
          })
          .where(eq(subscribers.id, existing.id))
        return { action: 'resubscribed', message: settings.confirmationMessage }
      }

      // Create new subscriber
      const preferenceToken = this.generatePreferenceToken(data.identifierHash)
      const subscriberId = crypto.randomUUID()
      const encrypted = this.sealIdentifier(data.identifier, subscriberId)
      const [created] = await this.db
        .insert(subscribers)
        .values({
          id: subscriberId,
          hubId,
          identifierHash: data.identifierHash,
          encryptedIdentifier: encrypted,
          channels: [{ type: data.channel, verified: true }],
          tags: [],
          language: 'en',
          status: settings.doubleOptIn ? 'paused' : 'active',
          doubleOptInConfirmed: !settings.doubleOptIn,
          preferenceToken,
        })
        .returning()

      return {
        action: 'subscribed',
        message: settings.confirmationMessage,
        subscriberId: created.id,
      }
    }

    return { action: 'ignored', message: '' }
  }

  // --- Subscriber stats ---

  async getSubscriberStats(hubId?: string): Promise<SubscriberStats> {
    const conditions = hubId ? [eq(subscribers.hubId, hubId)] : []
    const where = conditions.length > 0 ? and(...conditions) : undefined

    const [statusRows, allRows] = await Promise.all([
      this.db
        .select({
          status: subscribers.status,
          count: count(),
        })
        .from(subscribers)
        .where(where)
        .groupBy(subscribers.status),
      this.db
        .select({
          channels: subscribers.channels,
        })
        .from(subscribers)
        .where(where),
    ])

    const byStatus: Record<string, number> = { active: 0, paused: 0, unsubscribed: 0 }
    let total = 0
    for (const row of statusRows) {
      byStatus[row.status] = row.count
      total += row.count
    }

    // Count by channel (requires iterating JSONB channels)
    const byChannel: Record<string, number> = {}
    for (const row of allRows) {
      const channels = (row.channels ?? []) as SubscriberChannel[]
      for (const ch of channels) {
        byChannel[ch.type] = (byChannel[ch.type] ?? 0) + 1
      }
    }

    return { total, byChannel, byStatus }
  }

  // --- Blast CRUD ---

  async createBlast(input: CreateBlastInput): Promise<BlastRow> {
    // Refused before the insert, so a refused create leaves no draft behind to be sent by mistake.
    const scheduledAt = input.scheduledAt === undefined ? undefined : this.futureDate(input.scheduledAt)
    const [row] = await this.db
      .insert(blasts)
      .values({
        hubId: input.hubId,
        name: input.name,
        content: input.content,
        defaultLanguage: input.defaultLanguage ?? 'en',
        status: scheduledAt ? 'scheduled' : 'draft',
        scheduledAt,
        targetChannels: input.targetChannels,
        targetTags: input.targetTags ?? [],
        targetLanguages: input.targetLanguages ?? [],
        createdBy: input.createdBy,
        stats: { totalRecipients: 0, sent: 0, delivered: 0, failed: 0, optedOut: 0 },
      })
      .returning()

    return row
  }

  async getBlast(id: string): Promise<BlastRow> {
    const [row] = await this.db
      .select()
      .from(blasts)
      .where(eq(blasts.id, id))
      .limit(1)

    if (!row) throw new ServiceError(404, 'Blast not found')
    return row
  }

  async listBlasts(hubId?: string): Promise<BlastRow[]> {
    const conditions = hubId ? [eq(blasts.hubId, hubId)] : []
    const where = conditions.length > 0 ? and(...conditions) : undefined

    return this.db
      .select()
      .from(blasts)
      .where(where)
      .orderBy(desc(blasts.createdAt))
  }

  async updateBlast(id: string, input: UpdateBlastInput): Promise<BlastRow> {
    const existing = await this.getBlast(id)
    if (existing.status !== 'draft') {
      throw new ServiceError(400, 'Can only edit draft blasts')
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() }
    if (input.name !== undefined) updates.name = input.name
    if (input.content !== undefined) updates.content = input.content
    if (input.defaultLanguage !== undefined) updates.defaultLanguage = input.defaultLanguage
    if (input.targetChannels !== undefined) updates.targetChannels = input.targetChannels
    if (input.targetTags !== undefined) updates.targetTags = input.targetTags
    if (input.targetLanguages !== undefined) updates.targetLanguages = input.targetLanguages

    const [row] = await this.db
      .update(blasts)
      .set(updates)
      .where(eq(blasts.id, id))
      .returning()

    if (!row) throw new ServiceError(404, 'Blast not found')
    return row
  }

  async deleteBlast(id: string): Promise<void> {
    const existing = await this.getBlast(id)
    if (existing.status !== 'draft') {
      throw new ServiceError(400, 'Can only delete draft blasts')
    }

    await this.db
      .delete(blasts)
      .where(eq(blasts.id, id))
  }

  // --- Blast lifecycle ---

  async send(id: string, hubId?: string): Promise<BlastRow> {
    // RACE-04 Part A: Rate limit check still reads the blast for hubId context
    const blast = await this.getBlast(id)
    const effectiveHubId = hubId ?? blast.hubId ?? ''
    const settings = await this.getBlastSettings(effectiveHubId)
    const today = new Date()
    today.setUTCHours(0, 0, 0, 0)

    const [sentTodayRow] = await this.db
      .select({ count: count() })
      .from(blasts)
      .where(
        and(
          sql`${blasts.status} IN ('sent', 'sending')`,
          sql`${blasts.sentAt} >= ${today}`,
          hubId ? eq(blasts.hubId, hubId) : undefined,
        ),
      )

    if (sentTodayRow.count >= (settings.maxBlastsPerDay ?? 10)) {
      throw new ServiceError(429, 'Daily blast limit reached', blastErrorCodeSchema.enum.blast_daily_limit)
    }

    // RACE-04: Atomic status transition — WHERE clause ensures only draft/scheduled
    // blasts can be sent. Two concurrent send() calls: only one matches.
    const [row] = await this.db
      .update(blasts)
      .set({
        status: 'sending',
        sentAt: new Date(),
        updatedAt: new Date(),
        stats: {
          totalRecipients: 0,
          sent: 0,
          delivered: 0,
          failed: 0,
          optedOut: 0,
        },
      })
      .where(
        and(
          eq(blasts.id, id),
          sql`${blasts.status} IN ('draft', 'scheduled')`,
        ),
      )
      .returning()

    if (!row) throw new ServiceError(400, 'Blast is not in a sendable state (may already be sending)')
    return row
  }

  async schedule(id: string, scheduledAt: string): Promise<BlastRow> {
    const blast = await this.getBlast(id)
    if (blast.status !== 'draft') {
      throw new ServiceError(400, 'Can only schedule draft blasts')
    }

    const when = this.futureDate(scheduledAt)
    const [row] = await this.db
      .update(blasts)
      .set({
        status: 'scheduled',
        scheduledAt: when,
        updatedAt: new Date(),
      })
      .where(eq(blasts.id, id))
      .returning()

    return row
  }

  async cancel(id: string): Promise<BlastRow> {
    const blast = await this.getBlast(id)
    if (blast.status !== 'scheduled' && blast.status !== 'sending') {
      throw new ServiceError(400, 'Can only cancel scheduled or sending blasts')
    }

    // Cancel all pending/sending delivery rows
    await this.db.execute(
      sql`UPDATE blast_deliveries SET status = 'cancelled' WHERE blast_id = ${id} AND status IN ('pending', 'sending')`,
    )

    const [row] = await this.db
      .update(blasts)
      .set({
        status: 'cancelled',
        cancelledAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(blasts.id, id))
      .returning()

    return row
  }

  // --- Blast delivery processing ---

  /** `scheduledAt` as a date, refused unless it is still to come. */
  private futureDate(scheduledAt: string): Date {
    const when = new Date(scheduledAt)
    if (isNaN(when.getTime()) || when.getTime() <= Date.now()) {
      throw new ServiceError(400, 'scheduledAt must be a future date', blastErrorCodeSchema.enum.blast_schedule_past)
    }
    return when
  }

  /**
   * The subscribers a blast reaches: active, confirmed, and verified on one of
   * its channels, narrowed by its tags and languages. The one definition behind
   * both the expansion into deliveries and the count shown before sending.
   */
  private audienceConditions(target: BlastTarget, hubId: string | null | undefined) {
    const conditions = [
      eq(subscribers.status, 'active'),
      eq(subscribers.doubleOptInConfirmed, true),
    ]
    if (hubId) conditions.push(eq(subscribers.hubId, hubId))

    const onChannel = target.targetChannels.map(
      (ch) =>
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${subscribers.channels}) elem WHERE elem->>'type' = ${ch} AND (elem->>'verified')::boolean = true)`,
    )
    if (onChannel.length > 0) conditions.push(sql`(${sql.join(onChannel, sql` OR `)})`)

    const tags = target.targetTags ?? []
    if (tags.length > 0) {
      conditions.push(sql`${subscribers.tags} && ${sql`ARRAY[${sql.join(tags.map(t => sql`${t}`), sql`,`)}]::text[]`}`)
    }

    const languages = target.targetLanguages ?? []
    if (languages.length > 0) {
      conditions.push(inArray(subscribers.language, languages))
    }

    return and(...conditions)
  }

  /** How many of a hub's subscribers a blast with this target would reach now. */
  async countAudience(hubId: string, target: BlastTarget): Promise<number> {
    const [result] = await this.db
      .select({ count: count() })
      .from(subscribers)
      .where(this.audienceConditions(target, hubId))

    return result.count
  }

  // --- Blast expansion: enumerate subscribers into delivery rows ---

  /**
   * Expand a blast into individual delivery rows.
   * Called after `send()` transitions a blast to 'sending'.
   * Creates one delivery row per subscriber-channel pair.
   * Returns the number of deliveries created.
   */
  async expandBlast(blastId: string): Promise<number> {
    const blast = await this.getBlast(blastId)
    if (blast.status !== 'sending') {
      throw new ServiceError(400, 'Can only expand blasts in sending state')
    }

    const targetChannels = (blast.targetChannels ?? []) as MessagingChannelType[]
    if (targetChannels.length === 0) {
      throw new ServiceError(400, 'Blast has no target channels')
    }

    // Fetch matching subscribers
    const matchingSubscribers = await this.db
      .select()
      .from(subscribers)
      .where(this.audienceConditions({
        targetChannels,
        targetTags: (blast.targetTags ?? []) as string[],
        targetLanguages: (blast.targetLanguages ?? []) as string[],
      }, blast.hubId))

    // Create delivery rows — one per subscriber per matching verified channel
    let deliveryCount = 0
    const deliveryValues: (typeof blastDeliveries.$inferInsert)[] = []

    for (const sub of matchingSubscribers) {
      const subChannels = (sub.channels ?? []) as SubscriberChannel[]
      for (const targetChannel of targetChannels) {
        const hasVerifiedChannel = subChannels.some(
          (ch) => ch.type === targetChannel && ch.verified,
        )
        if (hasVerifiedChannel) {
          deliveryValues.push({
            blastId,
            hubId: blast.hubId,
            subscriberId: sub.id,
            channel: targetChannel,
            status: 'pending',
            attempts: 0,
          })
          deliveryCount++
        }
      }
    }

    // RACE-04 Part B: Batch insert with ON CONFLICT DO NOTHING — retries
    // or concurrent expansions cannot create duplicate delivery rows.
    const BATCH_SIZE = 500
    for (let i = 0; i < deliveryValues.length; i += BATCH_SIZE) {
      const batch = deliveryValues.slice(i, i + BATCH_SIZE)
      await this.db.insert(blastDeliveries).values(batch).onConflictDoNothing()
    }

    // Update blast stats with actual delivery count
    await this.db
      .update(blasts)
      .set({
        stats: {
          totalRecipients: deliveryCount,
          sent: 0,
          delivered: 0,
          failed: 0,
          optedOut: 0,
        },
        updatedAt: new Date(),
      })
      .where(eq(blasts.id, blastId))

    return deliveryCount
  }

  // --- Delivery draining: fetch pending deliveries for processing ---

  /**
   * Drain a batch of deliveries ready to send.
   * Returns pending deliveries that are either:
   *   - Never attempted (pending, no nextRetryAt)
   *   - Due for retry (pending, nextRetryAt <= now)
   * Also checks subscriber hasn't opted out mid-flight.
   */
  async drainDeliveryBatch(blastId: string, batchSize: number): Promise<BlastDeliveryRow[]> {
    // FOR UPDATE SKIP LOCKED keeps concurrent pollers from double-sending.
    //
    // The claim goes through the query builder's RETURNING, not `db.execute`:
    // raw rows come back with the database's snake_case keys, so a cast to
    // BlastDeliveryRow left `subscriberId` and `attempts` undefined on every
    // delivery — the opt-out check looked up no subscriber and the retry count
    // was lost (#2286).
    const claimed = sql`SELECT id FROM blast_deliveries
      WHERE blast_id = ${blastId}
        AND status = 'pending'
        AND (next_retry_at IS NULL OR next_retry_at <= NOW())
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED`
    return this.db
      .update(blastDeliveries)
      .set({ status: 'sending' })
      .where(sql`${blastDeliveries.id} IN (${claimed})`)
      .returning()
  }

  /**
   * Check if a subscriber has opted out (mid-flight opt-out check).
   */
  async isSubscriberActive(subscriberId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ status: subscribers.status, doubleOptInConfirmed: subscribers.doubleOptInConfirmed })
      .from(subscribers)
      .where(eq(subscribers.id, subscriberId))
      .limit(1)

    return row?.status === 'active' && row.doubleOptInConfirmed === true
  }

  /**
   * Mark a delivery as sent (message accepted by provider).
   */
  async markDeliverySent(deliveryId: string, externalId?: string): Promise<void> {
    await this.db
      .update(blastDeliveries)
      .set({
        status: 'sent',
        externalId: externalId ?? null,
        lastAttemptAt: new Date(),
        attempts: sql`${blastDeliveries.attempts} + 1`,
      })
      .where(eq(blastDeliveries.id, deliveryId))
  }

  /**
   * Mark a delivery as delivered (confirmed by provider webhook).
   */
  async markDeliveryDelivered(deliveryId: string): Promise<void> {
    await this.db
      .update(blastDeliveries)
      .set({
        status: 'delivered',
        deliveredAt: new Date(),
      })
      .where(eq(blastDeliveries.id, deliveryId))
  }

  /**
   * Mark a delivery as failed with retry scheduling.
   * If max retries exceeded, marks as permanently failed.
   */
  async markDeliveryFailed(deliveryId: string, error: SendFailure, currentAttempts: number): Promise<void> {
    const decision = computeRetryDecision(currentAttempts)

    if (decision.permanentlyFailed) {
      await this.db
        .update(blastDeliveries)
        .set({
          status: 'failed',
          error,
          failedAt: new Date(),
          lastAttemptAt: new Date(),
          attempts: decision.newAttempts,
        })
        .where(eq(blastDeliveries.id, deliveryId))
    } else {
      await this.db
        .update(blastDeliveries)
        .set({
          status: 'pending',
          error,
          lastAttemptAt: new Date(),
          nextRetryAt: decision.nextRetryAt,
          attempts: decision.newAttempts,
        })
        .where(eq(blastDeliveries.id, deliveryId))
    }
  }

  /**
   * Mark a delivery as opted out (subscriber unsubscribed mid-flight).
   */
  async markDeliveryOptedOut(deliveryId: string, reason?: SendFailure): Promise<void> {
    await this.db
      .update(blastDeliveries)
      .set({
        status: 'opted_out',
        lastAttemptAt: new Date(),
        // Why it was not sent: absent for a subscriber who unsubscribed, the
        // suppression error when the outbound backstop refused the send.
        error: reason ?? null,
      })
      .where(eq(blastDeliveries.id, deliveryId))
  }

  // --- Blast stats from delivery rows ---

  /**
   * Compute live stats for a blast from its delivery rows.
   */
  async computeBlastStats(blastId: string): Promise<BlastStats> {
    const rows = await this.db
      .select({
        status: blastDeliveries.status,
        count: count(),
      })
      .from(blastDeliveries)
      .where(eq(blastDeliveries.blastId, blastId))
      .groupBy(blastDeliveries.status)

    const stats: BlastStats = {
      totalRecipients: 0,
      sent: 0,
      delivered: 0,
      failed: 0,
      optedOut: 0,
    }

    for (const row of rows) {
      stats.totalRecipients += row.count
      switch (row.status) {
        case 'sent':
          stats.sent += row.count
          break
        case 'delivered':
          stats.delivered += row.count
          break
        case 'failed':
          stats.failed += row.count
          break
        case 'opted_out':
          stats.optedOut += row.count
          break
        case 'skipped':
          stats.optedOut += row.count
          break
        // 'pending' is implicitly tracked via totalRecipients - others
      }
    }

    return stats
  }

  /**
   * Sync blast stats and check if blast is complete.
   * Transitions blast to 'sent' when all deliveries are terminal.
   */
  async syncBlastStats(blastId: string): Promise<{ stats: BlastStats; completed: boolean }> {
    const stats = await this.computeBlastStats(blastId)
    const blast = await this.getBlast(blastId)

    // Check if any deliveries are still pending
    const pendingCount = stats.totalRecipients - stats.sent - stats.delivered - stats.failed - stats.optedOut
    const completed = pendingCount <= 0

    // Update blast stats
    const updates: Record<string, unknown> = {
      stats,
      updatedAt: new Date(),
    }

    // Only transition to 'sent' from 'sending' — never overwrite 'cancelled'
    if (completed && blast.status === 'sending') {
      updates.status = 'sent'
      updates.completedAt = new Date()
    }

    await this.db
      .update(blasts)
      .set(updates)
      .where(eq(blasts.id, blastId))

    return { stats, completed: completed && blast.status === 'sending' }
  }

  /**
   * Get delivery details for a blast (paginated).
   */
  async getDeliveries(
    blastId: string,
    opts: { status?: BlastDeliveryStatus; limit?: number; offset?: number } = {},
  ): Promise<{ deliveries: BlastDeliveryRow[]; total: number }> {
    const conditions = [eq(blastDeliveries.blastId, blastId)]
    if (opts.status) {
      conditions.push(eq(blastDeliveries.status, opts.status))
    }

    const where = and(...conditions)
    const limit = opts.limit ?? 50
    const offset = opts.offset ?? 0

    const [rows, [totalRow]] = await Promise.all([
      this.db
        .select()
        .from(blastDeliveries)
        .where(where)
        .orderBy(blastDeliveries.createdAt)
        .limit(limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(blastDeliveries)
        .where(where),
    ])

    return { deliveries: rows, total: totalRow.count }
  }

  /**
   * Find a delivery by external ID (for webhook correlation).
   */
  async findDeliveryByExternalId(externalId: string): Promise<BlastDeliveryRow | null> {
    const [row] = await this.db
      .select()
      .from(blastDeliveries)
      .where(eq(blastDeliveries.externalId, externalId))
      .limit(1)

    return row ?? null
  }

  /**
   * Retry a single failed delivery.
   * Guards: delivery must be 'failed', blast must be 'sending' or 'sent'.
   * Resets status to 'pending', increments attempts, clears error, sets nextRetryAt to now.
   */
  async retryDelivery(blastId: string, deliveryId: string): Promise<BlastDeliveryRow> {
    const blast = await this.getBlast(blastId)
    if (blast.status !== 'sending' && blast.status !== 'sent') {
      throw new ServiceError(400, 'Blast must be in sending or sent state to retry')
    }

    const [delivery] = await this.db
      .select()
      .from(blastDeliveries)
      .where(and(eq(blastDeliveries.id, deliveryId), eq(blastDeliveries.blastId, blastId)))
      .limit(1)

    if (!delivery) throw new ServiceError(404, 'Delivery not found')
    if (delivery.status !== 'failed') {
      throw new ServiceError(400, 'Only failed deliveries can be retried')
    }

    const [updated] = await this.db
      .update(blastDeliveries)
      .set({
        status: 'pending',
        attempts: delivery.attempts + 1,
        error: null,
        nextRetryAt: new Date(),
      })
      .where(eq(blastDeliveries.id, deliveryId))
      .returning()

    // If blast was 'sent' (completed), transition back to 'sending' so worker picks it up
    if (blast.status === 'sent') {
      await this.db
        .update(blasts)
        .set({ status: 'sending', completedAt: null, updatedAt: new Date() })
        .where(eq(blasts.id, blastId))
    }

    return updated
  }

  /**
   * Retry all failed deliveries for a blast.
   * Guards: blast must be 'sending' or 'sent'.
   * Returns the number of deliveries reset.
   */
  async retryFailedDeliveries(blastId: string): Promise<number> {
    const blast = await this.getBlast(blastId)
    if (blast.status !== 'sending' && blast.status !== 'sent') {
      throw new ServiceError(400, 'Blast must be in sending or sent state to retry')
    }

    const result = await this.db
      .update(blastDeliveries)
      .set({
        status: 'pending',
        attempts: sql`${blastDeliveries.attempts} + 1`,
        error: null,
        nextRetryAt: new Date(),
      })
      .where(
        and(
          eq(blastDeliveries.blastId, blastId),
          eq(blastDeliveries.status, 'failed'),
        ),
      )
      .returning({ id: blastDeliveries.id })

    // If blast was 'sent' (completed), transition back to 'sending' so worker picks it up
    if (blast.status === 'sent' && result.length > 0) {
      await this.db
        .update(blasts)
        .set({ status: 'sending', completedAt: null, updatedAt: new Date() })
        .where(eq(blasts.id, blastId))
    }

    return result.length
  }

  /**
   * Get all blasts currently in 'sending' state.
   */
  async getSendingBlasts(): Promise<BlastRow[]> {
    return this.db
      .select()
      .from(blasts)
      .where(eq(blasts.status, 'sending'))
  }

  /**
   * Get scheduled blasts that are now due for sending.
   */
  async getDueScheduledBlasts(): Promise<BlastRow[]> {
    return this.db
      .select()
      .from(blasts)
      .where(
        and(
          eq(blasts.status, 'scheduled'),
          sql`${blasts.scheduledAt} <= NOW()`,
        ),
      )
  }

  // --- Subscriber identifier resolution ---

  /**
   * Resolve a subscriber's plaintext identifier from their encryptedIdentifier column.
   * Returns null if the subscriber doesn't exist or has no encrypted identifier.
   */
  async resolveSubscriberIdentifier(subscriberId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ encryptedIdentifier: subscribers.encryptedIdentifier })
      .from(subscribers)
      .where(eq(subscribers.id, subscriberId))
      .limit(1)

    if (!row?.encryptedIdentifier) return null

    // Delegate to crypto utility for decryption
    const { openBlastSubscriber } = await import('../lib/crypto')
    if (!this.serverKek) {
      throw new ServiceError(500, 'Server KEK not configured')
    }
    return openBlastSubscriber(row.encryptedIdentifier, subscriberId, this.serverKek)
  }

  async resolveSubscriberIdentifierHash(subscriberId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ identifierHash: subscribers.identifierHash })
      .from(subscribers)
      .where(eq(subscribers.id, subscriberId))
      .limit(1)

    return row?.identifierHash ?? null
  }

  // --- Reset (the secret-gated dev surface only) ---

  async reset(): Promise<void> {
    await clearTables(this.db, [blastDeliveries, blastSettingsTable, blasts, subscribers])
    await this.suppression.reset()
  }
}
