/**
 * Retention with no admin action (#2186), against real PostgreSQL and a store
 * that can be LISTED.
 *
 * Every deletion assertion is on storage — the object store's listing — and not
 * on rows alone (spec R10): a row-only test passes against every defect in
 * #2364 and #3005.
 */
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { freshHubDb } from './hub-shred-helpers'
import { RETENTION_CATEGORIES } from '@protocol/schemas/retention'
import { segmentKey } from '@protocol/schemas/sealed-files'
import { RetentionService } from '../../services/retention'
import { DeletionService, HubBlobEraser, DELETION_RETRY_BUDGET, ORPHAN_MIN_AGE_MS } from '../../services/deletion'
import { ContactsService } from '../../services/contacts'
import { messagingContactHash } from '../../lib/messaging-contact-hash'
import { IdentityService } from '../../services/identity'
import { SIP_REVOCATION_EVENT } from '../../telephony/registrar'
import { RETENTION_STARTING_LIMITS } from '../../services/retention-limits'
import type { BlobListPage, BlobStorage } from '../../types'
import type { ProviderMediaEraser } from '../../services/provider-recordings'

const fresh = freshHubDb('retention_lifetimes')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const MESSAGING_HASH_KEY = '7'.repeat(64)
const DAY = 24 * 60 * 60 * 1000
const ago = (days: number) => new Date(Date.now() - days * DAY)

/** An object store that can be listed, with controllable age and refusals. */
class ListableStore implements Pick<BlobStorage, 'put' | 'get' | 'delete' | 'list'> {
  objects = new Map<string, { size: number; lastModified: Date }>()
  refuseDeleteOf: string | null = null
  async put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array | string) {
    const size = typeof body === 'string' ? body.length : body instanceof ReadableStream ? 0 : body.byteLength
    this.objects.set(key, { size, lastModified: new Date() })
  }
  async get() { return null }
  async delete(key: string) {
    if (this.refuseDeleteOf && key.startsWith(this.refuseDeleteOf)) throw new Error('store refused the delete')
    this.objects.delete(key)
  }
  async list(prefix: string, opts?: { cursor?: string; limit?: number }): Promise<BlobListPage> {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort()
    const start = opts?.cursor ? keys.findIndex((k) => k > opts.cursor!) : 0
    if (start < 0) return { objects: [] }
    const limit = opts?.limit ?? 1000
    const page = keys.slice(start, start + limit)
    return {
      objects: page.map((key) => ({ key, ...this.objects.get(key)! })),
      nextCursor: start + limit < keys.length ? page[page.length - 1] : undefined,
    }
  }
  keysUnder(prefix: string) { return [...this.objects.keys()].filter((k) => k.startsWith(prefix)) }
  age(key: string, ms: number) { this.objects.get(key)!.lastModified = new Date(Date.now() - ms) }
}

const noProviderMedia: ProviderMediaEraser = {
  deleteForCalls: async () => ({ deleted: 0, failed: [] }),
  deleteForHub: async () => ({ deleted: 0, failed: [] }),
} as unknown as ProviderMediaEraser

let hubCounter = 0
async function createHub(): Promise<string> {
  const id = `hub-ret-${++hubCounter}-${Math.random().toString(36).slice(2, 8)}`
  await fresh.hubs.createHubWithoutChain({
    id, name: id, slug: id, status: 'active', createdBy: 'integration-test',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  return id
}

function build(store: ListableStore, incidents?: { signal: ReturnType<typeof vi.fn>; signalPlatform: ReturnType<typeof vi.fn> }) {
  const deletion = new DeletionService(fresh.db, {
    blobs: store,
    incidents: (incidents ?? { signal: vi.fn(), signalPlatform: vi.fn() }) as never,
  })
  return { deletion, retention: new RetentionService(fresh.db, deletion, MESSAGING_HASH_KEY) }
}

async function setWindow(hubId: string, category: string, days: number) {
  await fresh.db.update(schema.retentionSettings)
    .set({ retentionDays: days })
    .where(sql`${schema.retentionSettings.hubId} = ${hubId} AND ${schema.retentionSettings.category} = ${category}`)
}

/** A conversation with a message, a contact identifier, a thread-key generation and one file whose blobs are in `store`. */
async function seedConversation(store: ListableStore, hubId: string, lastActivity: Date) {
  const [conv] = await fresh.db.insert(schema.conversations).values({
    hubId, createdAt: lastActivity, lastMessageAt: lastActivity, messageCount: 1,
  }).returning()
  await fresh.db.insert(schema.messages).values({
    conversationId: conv.id, direction: 'inbound', encryptedContent: 'ciphertext', createdAt: lastActivity,
  })
  await fresh.db.insert(schema.contactIdentifiers).values({ conversationId: conv.id, encryptedIdentifier: 'sealed-number' })
  await fresh.db.insert(schema.threadKeyGenerations).values({ hubId, threadId: conv.id, gen: 1, pk: 'p', sealed: {} })
  const [file] = await fresh.db.insert(schema.files).values({
    hubId, ownerKind: 'conversation', conversationId: conv.id, uploadedBy: 'x', status: 'complete',
  }).returning()
  for (const part of ['content', 'envelopes', 'metadata', 'chunk-000000']) await store.put(`files/${file.id}/${part}`, 'x'.repeat(10))
  return { convId: conv.id, fileId: file.id }
}

async function rowCount(table: string, where: string): Promise<number> {
  const rows = await fresh.raw.unsafe(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${where}`)
  return (rows[0] as unknown as { n: number }).n
}

describe('a new hub has a lifetime for every category (the stage-1 gate)', () => {
  it('inserts one retention_settings row per category, at the platform default', async () => {
    const hubId = await createHub()
    const rows = await fresh.db.select().from(schema.retentionSettings).where(eq(schema.retentionSettings.hubId, hubId))
    expect(rows.map((r) => r.category).sort()).toEqual([...RETENTION_CATEGORIES].sort())
    for (const row of rows) {
      expect(row.retentionDays).toBe(RETENTION_STARTING_LIMITS[row.category as keyof typeof RETENTION_STARTING_LIMITS].defaultDays)
    }
  })

  it('the purge gives a hub that predates the defaults its rows, so none is ever missed', async () => {
    const hubId = await createHub()
    await fresh.db.delete(schema.retentionSettings).where(eq(schema.retentionSettings.hubId, hubId))
    const { retention } = build(new ListableStore())
    await retention.executePurge(fresh.audit, noProviderMedia)
    expect(await rowCount('retention_settings', `hub_id = '${hubId}'`)).toBe(RETENTION_CATEGORIES.length)
  })

  it('an operator default is what a new hub starts at', async () => {
    const { retention } = build(new ListableStore())
    await retention.upsertLimits([{ category: 'bans', defaultRetentionDays: 400 }], 'operator')
    const hubId = await createHub()
    const [row] = await fresh.db.select().from(schema.retentionSettings)
      .where(sql`${schema.retentionSettings.hubId} = ${hubId} AND ${schema.retentionSettings.category} = 'bans'`)
    expect(row.retentionDays).toBe(400)
    await retention.upsertLimits([{ category: 'bans', defaultRetentionDays: RETENTION_STARTING_LIMITS.bans.defaultDays }], 'operator')
  })
})

describe('the conversation skeleton goes together, blobs included', () => {
  it('purges an expired conversation, its messages, identifier, thread keys and files, and leaves no blob', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { retention } = build(store)
    const old = await seedConversation(store, hubId, ago(400))
    const recent = await seedConversation(store, hubId, ago(2))

    await retention.executePurge(fresh.audit, noProviderMedia)

    // Rows: the whole skeleton of the old conversation is gone, the recent one is intact.
    expect(await rowCount('conversations', `id = '${old.convId}'`)).toBe(0)
    expect(await rowCount('messages', `conversation_id = '${old.convId}'`)).toBe(0)
    expect(await rowCount('contact_identifiers', `conversation_id = '${old.convId}'`)).toBe(0)
    expect(await rowCount('files', `id = '${old.fileId}'`)).toBe(0)
    expect(await rowCount('thread_key_generations', `thread_id = '${old.convId}'`)).toBe(0)
    expect(await rowCount('conversations', `id = '${recent.convId}'`)).toBe(1)
    expect(await rowCount('thread_key_generations', `thread_id = '${recent.convId}'`)).toBe(1)
    // Storage: the bucket listing holds nothing of the old file, and all of the recent one.
    expect(store.keysUnder(`files/${old.fileId}/`)).toEqual([])
    expect(store.keysUnder(`files/${recent.fileId}/`)).toHaveLength(4)
  })

  it('a message past the window goes from a live conversation, with its attachment blobs', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { retention } = build(store)
    const live = await seedConversation(store, hubId, ago(1))
    const [attachment] = await fresh.db.insert(schema.files).values({
      hubId, ownerKind: 'conversation', conversationId: live.convId, uploadedBy: 'x', status: 'complete',
    }).returning()
    await store.put(`files/${attachment.id}/content`, 'x')
    await fresh.db.insert(schema.messages).values({
      conversationId: live.convId, direction: 'inbound', encryptedContent: 'old', createdAt: ago(400),
      hasAttachments: true, attachmentIds: [attachment.id],
    })

    await retention.executePurge(fresh.audit, noProviderMedia)

    expect(await rowCount('messages', `conversation_id = '${live.convId}' AND encrypted_content = 'old'`)).toBe(0)
    expect(await rowCount('files', `id = '${attachment.id}'`)).toBe(0)
    expect(store.keysUnder(`files/${attachment.id}/`)).toEqual([])
    expect(await rowCount('conversations', `id = '${live.convId}'`)).toBe(1)
    expect(await rowCount('files', `id = '${live.fileId}'`)).toBe(1)
  })

  it('never deletes the blobs of a file another hub owns, even when a message names it', async () => {
    const hubId = await createHub()
    const otherHub = await createHub()
    const store = new ListableStore()
    const { retention } = build(store)
    const live = await seedConversation(store, hubId, ago(1))
    const foreign = await seedConversation(store, otherHub, ago(1))
    await fresh.db.insert(schema.messages).values({
      conversationId: live.convId, direction: 'inbound', encryptedContent: 'old', createdAt: ago(400),
      hasAttachments: true, attachmentIds: [foreign.fileId],
    })

    await retention.executePurge(fresh.audit, noProviderMedia)

    expect(await rowCount('messages', `conversation_id = '${live.convId}' AND encrypted_content = 'old'`)).toBe(0)
    expect(await rowCount('files', `id = '${foreign.fileId}'`)).toBe(1)
    expect(store.keysUnder(`files/${foreign.fileId}/`)).toHaveLength(4)
  })

  it('holds a conversation whose blob the store will not delete, records it, and finishes on the next run', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const incidents = { signal: vi.fn(), signalPlatform: vi.fn() }
    const { retention, deletion } = build(store, incidents)
    const stuck = await seedConversation(store, hubId, ago(400))
    store.refuseDeleteOf = `files/${stuck.fileId}/`

    const first = await retention.executePurge(fresh.audit, noProviderMedia)

    // Nothing of it is reported deleted, nothing of it was removed, and the failure is on record as a count.
    expect(await rowCount('conversations', `id = '${stuck.convId}'`)).toBe(1)
    expect(first.find((r) => r.hubId === hubId && r.category === 'messages')?.keptCount).toBeGreaterThanOrEqual(1)
    const pending = await deletion.listPending(hubId)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ scope: 'retention:messages', step: 'blobs', pendingCount: 1, attempts: 1 })
    expect(JSON.stringify(pending)).not.toContain(stuck.convId)
    expect(incidents.signal).not.toHaveBeenCalled()

    // The retry budget: one incident, not one per run.
    for (let run = 1; run < DELETION_RETRY_BUDGET + 2; run++) await retention.executePurge(fresh.audit, noProviderMedia)
    expect(incidents.signal).toHaveBeenCalledTimes(1)
    expect(incidents.signal).toHaveBeenCalledWith(hubId, 'provider-media', 'delete_failed')

    // The store recovers: the subject is deleted, its blobs are gone, the pending record clears.
    store.refuseDeleteOf = null
    await retention.executePurge(fresh.audit, noProviderMedia)
    expect(await rowCount('conversations', `id = '${stuck.convId}'`)).toBe(0)
    expect(store.keysUnder(`files/${stuck.fileId}/`)).toEqual([])
    expect(await deletion.listPending(hubId)).toEqual([])
  })

  it('refuses to report a file deleted when there is no object store', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const seeded = await seedConversation(store, hubId, ago(400))
    const deletion = new DeletionService(fresh.db, {})
    const retention = new RetentionService(fresh.db, deletion, MESSAGING_HASH_KEY)
    await retention.executePurge(fresh.audit, noProviderMedia)
    expect(await rowCount('conversations', `id = '${seeded.convId}'`)).toBe(1)
  })
})

describe('the rest of the table list', () => {
  it('purges expired bans, identities, broadcast text, scheduling rows and records, and keeps the fresh ones', async () => {
    const hubId = await createHub()
    const { retention } = build(new ListableStore())
    await setWindow(hubId, 'bans', 30)
    await setWindow(hubId, 'identities', 30)
    await setWindow(hubId, 'broadcasts', 30)
    await setWindow(hubId, 'scheduling', 30)
    await setWindow(hubId, 'records', 30)

    await fresh.db.insert(schema.bans).values([
      { hubId, phone: 'old-hash', bannedAt: ago(90) },
      { hubId, phone: 'new-hash', bannedAt: ago(1) },
    ])
    await fresh.db.insert(schema.signalIdentities).values([
      { hubId, number: '+15550000001', uuid: crypto.randomUUID(), firstSeenAt: ago(90), lastSeenAt: ago(90) },
      { hubId, number: '+15550000002', uuid: crypto.randomUUID(), firstSeenAt: ago(90), lastSeenAt: ago(1) },
    ])
    const [sent] = await fresh.db.insert(schema.blasts).values({
      hubId, name: 'sent', status: 'sent', content: { en: { text: 'plaintext broadcast' } }, completedAt: ago(90),
    }).returning()
    const [scheduled] = await fresh.db.insert(schema.blasts).values({
      hubId, name: 'scheduled', status: 'scheduled', content: { en: { text: 'later' } },
    }).returning()
    await fresh.db.execute(sql`UPDATE blasts SET updated_at = ${ago(90).toISOString()}::timestamptz WHERE id = ${scheduled.id}`)
    await fresh.db.insert(schema.userAvailabilityBlocks).values([
      { id: 'blk-old', hubId, userPubkey: 'u', startDate: ago(100).toISOString().slice(0, 10), endDate: ago(95).toISOString().slice(0, 10) },
      { id: 'blk-new', hubId, userPubkey: 'u', startDate: ago(1).toISOString().slice(0, 10), endDate: new Date(Date.now() + DAY).toISOString().slice(0, 10) },
    ])
    const [closed] = await fresh.db.insert(schema.caseRecords).values({
      hubId, createdBy: 'x', encryptedSummary: 's', closedAt: ago(90),
    } as never).returning()
    const [open] = await fresh.db.insert(schema.caseRecords).values({
      hubId, createdBy: 'x', encryptedSummary: 's',
    } as never).returning()

    await retention.executePurge(fresh.audit, noProviderMedia)

    expect(await rowCount('bans', `hub_id = '${hubId}' AND phone_hash = 'old-hash'`)).toBe(0)
    expect(await rowCount('bans', `hub_id = '${hubId}' AND phone_hash = 'new-hash'`)).toBe(1)
    expect(await rowCount('signal_identities', `hub_id = '${hubId}'`)).toBe(1)
    const [clearedBlast] = await fresh.db.select().from(schema.blasts).where(eq(schema.blasts.id, sent.id))
    expect(clearedBlast.content).toEqual({})
    const [keptBlast] = await fresh.db.select().from(schema.blasts).where(eq(schema.blasts.id, scheduled.id))
    expect(keptBlast.content).toEqual({ en: { text: 'later' } })
    expect(await rowCount('user_availability_blocks', `hub_id = '${hubId}'`)).toBe(1)
    expect(await rowCount('case_records', `id = '${closed.id}'`)).toBe(0)
    expect(await rowCount('case_records', `id = '${open.id}'`)).toBe(1)
  })

  it("keeps the number a Signal account has shown while that account is still subscribed, so the number's STOP finds it (#4281)", async () => {
    const hubId = await createHub()
    const { retention } = build(new ListableStore())
    await setWindow(hubId, 'identities', 30)
    const [subscribed, unsubscribed, never] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    await fresh.db.insert(schema.signalIdentities).values(
      [subscribed, unsubscribed, never].map((uuid, i) => ({ hubId, number: `+1555000001${i}`, uuid, firstSeenAt: ago(90), lastSeenAt: ago(90) })),
    )
    const channels = [{ type: 'signal' as const, verified: true }]
    await fresh.db.insert(schema.subscribers).values([
      { hubId, identifierHash: messagingContactHash(subscribed, hubId, MESSAGING_HASH_KEY), channels, status: 'active', subscribedAt: ago(1) },
      { hubId, identifierHash: messagingContactHash(unsubscribed, hubId, MESSAGING_HASH_KEY), channels, status: 'unsubscribed', subscribedAt: ago(1) },
    ])

    await retention.executePurge(fresh.audit, noProviderMedia)

    const left = await fresh.db.select({ uuid: schema.signalIdentities.uuid }).from(schema.signalIdentities).where(eq(schema.signalIdentities.hubId, hubId))
    expect(left).toEqual([{ uuid: subscribed }])
  })

  it('applies the platform window to hub-less rows, and a hub cannot move it', async () => {
    const hubId = await createHub()
    const { retention } = build(new ListableStore())
    await fresh.db.insert(schema.securityEvents).values([
      { eventType: 'login', createdAt: ago(500) },
      { eventType: 'login', createdAt: ago(1) },
    ])
    // The hub's own row for the category is advisory only: writing it is refused…
    await expect(retention.upsertSettings(hubId, [{ category: 'security', retentionDays: 30 }], 'admin'))
      .rejects.toMatchObject({ status: 400 })
    // …and a row forced in anyway does not decide when other hubs' rows go.
    await fresh.db.update(schema.retentionSettings).set({ retentionDays: 30 })
      .where(sql`${schema.retentionSettings.hubId} = ${hubId} AND ${schema.retentionSettings.category} = 'security'`)

    await retention.executePurge(fresh.audit, noProviderMedia)
    expect(await rowCount('security_events', `created_at < NOW() - INTERVAL '300 days'`)).toBe(0)
    expect(await rowCount('security_events', `created_at > NOW() - INTERVAL '10 days'`)).toBeGreaterThanOrEqual(1)
  })

  it('never rewinds a volunteer SIP credential epoch: revocations outlive the security window', async () => {
    const { retention } = build(new ListableStore())
    const identity = new IdentityService(fresh.db, undefined, 'a'.repeat(64))
    const pubkey = `sip-epoch-${Math.random().toString(36).slice(2, 10)}`
    await fresh.db.insert(schema.securityEvents).values([
      // Two revocations far older than the window, after the user row is gone (user_pubkey NULL).
      { eventType: SIP_REVOCATION_EVENT, userPubkey: null, deviceId: 'dev-1', ipHash: 'iphash',
        metadata: { pubkey, username: 'vol_x' }, createdAt: ago(500) },
      { eventType: SIP_REVOCATION_EVENT, userPubkey: null, metadata: { pubkey, username: 'vol_x' }, createdAt: ago(400) },
      // Ordinary old events still age out.
      { eventType: 'login', userPubkey: null, metadata: { pubkey }, createdAt: ago(500) },
    ])
    expect(await identity.countSecurityEvents(pubkey, SIP_REVOCATION_EVENT)).toBe(2)

    await retention.executePurge(fresh.audit, noProviderMedia)
    await retention.executePurge(fresh.audit, noProviderMedia) // idempotent

    expect(await identity.countSecurityEvents(pubkey, SIP_REVOCATION_EVENT)).toBe(2)
    expect(await identity.countSecurityEvents(pubkey, 'login')).toBe(0)
    // What ages out of a revocation is everything but the fact of it.
    const kept = await fresh.db.select().from(schema.securityEvents)
      .where(sql`${schema.securityEvents.metadata}->>'pubkey' = ${pubkey}`)
    expect(kept).toHaveLength(2)
    for (const row of kept) {
      expect(row.deviceId).toBeNull()
      expect(row.ipHash).toBeNull()
      expect(row.metadata).toEqual({ pubkey })
    }
  })

  it('scrubs an inactive device of its push identifiers and keeps its key', async () => {
    const founder = await insertHubFounder(fresh.db)
    const { retention } = build(new ListableStore())
    const [device] = await fresh.db.insert(schema.devices).values({
      pubkey: founder.pubkey, platform: 'ios', pushTokenSealed: 'apns-token', voipTokenSealed: 'voip-token',
      lastIpHash: 'iphash', x25519Pubkey: 'ab'.repeat(32), lastSeenAt: ago(900),
    }).returning()
    await retention.executePurge(fresh.audit, noProviderMedia)
    const [after] = await fresh.db.select().from(schema.devices).where(eq(schema.devices.id, device.id))
    expect(after).toMatchObject({ pushTokenSealed: null, voipTokenSealed: null, lastIpHash: null, x25519Pubkey: 'ab'.repeat(32) })
  })
})

describe('the platform maximum', () => {
  it('refuses a hub window above the maximum and clamps hubs when a maximum is lowered', async () => {
    const hubId = await createHub()
    const { retention } = build(new ListableStore())
    const max = RETENTION_STARTING_LIMITS.broadcasts.maxDays
    await expect(retention.upsertSettings(hubId, [{ category: 'broadcasts', retentionDays: max + 1 }], 'admin'))
      .rejects.toMatchObject({ status: 400 })

    await retention.upsertSettings(hubId, [{ category: 'broadcasts', retentionDays: 150 }], 'admin')
    const clamped = await retention.upsertLimits([{ category: 'broadcasts', maxRetentionDays: 60 }], 'operator')
    expect(clamped).toContainEqual({ hubId, category: 'broadcasts', from: 150, to: 60 })
    const [row] = await fresh.db.select().from(schema.retentionSettings)
      .where(sql`${schema.retentionSettings.hubId} = ${hubId} AND ${schema.retentionSettings.category} = 'broadcasts'`)
    expect(row.retentionDays).toBe(60)
    await retention.upsertLimits([{ category: 'broadcasts', maxRetentionDays: max }], 'operator')
  })

  it('refuses limits that are out of order', async () => {
    const { retention } = build(new ListableStore())
    await expect(retention.upsertLimits([{ category: 'bans', defaultRetentionDays: 10, minRetentionDays: 30 }], 'operator'))
      .rejects.toMatchObject({ status: 400 })
  })

  it('purges at the maximum even when a hub row sits above it', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { retention } = build(store)
    await fresh.db.update(schema.retentionSettings).set({ retentionDays: 3650 })
      .where(sql`${schema.retentionSettings.hubId} = ${hubId} AND ${schema.retentionSettings.category} = 'messages'`)
    const seeded = await seedConversation(store, hubId, ago(RETENTION_STARTING_LIMITS.messages.maxDays + 30))
    await retention.executePurge(fresh.audit, noProviderMedia)
    expect(await rowCount('conversations', `id = '${seeded.convId}'`)).toBe(0)
    expect(store.keysUnder(`files/${seeded.fileId}/`)).toEqual([])
  })
})

describe('no soft deletes: a deleted contact leaves no row', () => {
  async function seedContact(hubId: string) {
    const [c] = await fresh.db.insert(schema.contacts).values({
      hubId, encryptedSummary: 'sealed', summaryEnvelopes: [], identifierHashes: ['h'], lastInteractionAt: new Date(),
    }).returning()
    return c.id
  }

  /** A contact with a relationship, a group membership and a case link, each with a live neighbour. */
  async function seedContactWithDependents(hubId: string) {
    const a = await seedContact(hubId)
    const b = await seedContact(hubId)
    const [rel] = await fresh.db.insert(schema.contactRelationships).values({
      hubId, contactIdA: a, contactIdB: b, relationshipType: 'family', createdBy: 'x',
    } as never).returning()
    const [group] = await fresh.db.insert(schema.affinityGroups).values({
      hubId, encryptedDetails: 'sealed', memberCount: 2, createdBy: 'x',
    }).returning()
    await fresh.db.insert(schema.groupMembers).values([{ groupId: group.id, contactId: a }, { groupId: group.id, contactId: b }])
    const [kase] = await fresh.db.insert(schema.caseRecords).values({
      hubId, encryptedSummary: 'sealed', summaryEnvelopes: [], contactCount: 2, createdBy: 'x',
    } as never).returning()
    await fresh.db.insert(schema.caseContacts).values([
      { caseId: kase.id, contactId: a, addedBy: 'x' },
      { caseId: kase.id, contactId: b, addedBy: 'x' },
    ])
    return { a, b, relId: rel.id, groupId: group.id, caseId: kase.id }
  }

  /** Nothing names `a` any more; `b` and what it hangs off are untouched, and the counters agree. */
  async function expectHardDeleted(s: Awaited<ReturnType<typeof seedContactWithDependents>>) {
    expect(await rowCount('contacts', `id = '${s.a}'`)).toBe(0)
    expect(await rowCount('contacts', `id = '${s.b}'`)).toBe(1)
    expect(await rowCount('contact_relationships', `id = '${s.relId}'`)).toBe(0)
    expect(await rowCount('group_members', `contact_id = '${s.a}'`)).toBe(0)
    expect(await rowCount('group_members', `contact_id = '${s.b}'`)).toBe(1)
    expect(await rowCount('case_contacts', `contact_id = '${s.a}'`)).toBe(0)
    expect(await rowCount('case_contacts', `contact_id = '${s.b}'`)).toBe(1)
    const [group] = await fresh.db.select().from(schema.affinityGroups).where(eq(schema.affinityGroups.id, s.groupId))
    expect(group.memberCount).toBe(1)
    const [kase] = await fresh.db.select().from(schema.caseRecords).where(eq(schema.caseRecords.id, s.caseId))
    expect(kase.contactCount).toBe(1)
  }

  it('bulk delete removes the row, its relationships, its group memberships and its case links', async () => {
    const hubId = await createHub()
    const seeded = await seedContactWithDependents(hubId)
    const result = await new ContactsService(fresh.db).bulkAction(hubId, { action: 'delete', contactIds: [seeded.a] } as never)
    expect(result.affected).toBe(1)
    await expectHardDeleted(seeded)
  })

  it('a single delete removes exactly what a bulk delete does', async () => {
    const hubId = await createHub()
    const seeded = await seedContactWithDependents(hubId)
    await new ContactsService(fresh.db).delete(seeded.a)
    await expectHardDeleted(seeded)
  })

  it('the records purge deletes a stale contact with its relationships and group memberships', async () => {
    const hubId = await createHub()
    const stale = (await fresh.db.insert(schema.contacts).values({
      hubId, encryptedSummary: 'sealed', summaryEnvelopes: [], identifierHashes: ['h'],
      lastInteractionAt: ago(RETENTION_STARTING_LIMITS.records.maxDays + 30),
    }).returning())[0].id
    const live = await seedContact(hubId)
    const [rel] = await fresh.db.insert(schema.contactRelationships).values({
      hubId, contactIdA: live, contactIdB: stale, relationshipType: 'family', createdBy: 'x',
    } as never).returning()
    const [group] = await fresh.db.insert(schema.affinityGroups).values({
      hubId, encryptedDetails: 'sealed', memberCount: 2, createdBy: 'x',
    }).returning()
    await fresh.db.insert(schema.groupMembers).values([{ groupId: group.id, contactId: stale }, { groupId: group.id, contactId: live }])

    await build(new ListableStore()).retention.executePurge(fresh.audit, noProviderMedia)

    expect(await rowCount('contacts', `id = '${stale}'`)).toBe(0)
    expect(await rowCount('contacts', `id = '${live}'`)).toBe(1)
    expect(await rowCount('contact_relationships', `id = '${rel.id}'`)).toBe(0)
    expect(await rowCount('group_members', `group_id = '${group.id}'`)).toBe(1)
    const [after] = await fresh.db.select().from(schema.affinityGroups).where(eq(schema.affinityGroups.id, group.id))
    expect(after.memberCount).toBe(1)
  })

  it('refuses to merge a contact into itself, which would delete it', async () => {
    const hubId = await createHub()
    const seeded = await seedContactWithDependents(hubId)
    await expect(new ContactsService(fresh.db).mergeContacts(hubId, {
      primaryId: seeded.a, secondaryId: seeded.a, mergedEncryptedSummary: 'sealed', mergedSummaryEnvelopes: [],
      mergedBlindIndexes: { identifierHashes: [], tagHashes: [] }, mergedTrigramTokens: [],
    })).rejects.toMatchObject({ status: 400 })
    expect(await rowCount('contacts', `id = '${seeded.a}'`)).toBe(1)
    expect(await rowCount('case_contacts', `contact_id = '${seeded.a}'`)).toBe(1)
  })

  it('a merge deletes the secondary, and a case or group that named both keeps one link and counts one', async () => {
    const hubId = await createHub()
    const seeded = await seedContactWithDependents(hubId)
    await new ContactsService(fresh.db).mergeContacts(hubId, {
      primaryId: seeded.b, secondaryId: seeded.a, mergedEncryptedSummary: 'sealed', mergedSummaryEnvelopes: [],
      mergedBlindIndexes: { identifierHashes: [], tagHashes: [] }, mergedTrigramTokens: [],
    })
    expect(await rowCount('contacts', `id = '${seeded.a}'`)).toBe(0)
    expect(await rowCount('case_contacts', `case_id = '${seeded.caseId}'`)).toBe(1)
    const [kase] = await fresh.db.select().from(schema.caseRecords).where(eq(schema.caseRecords.id, seeded.caseId))
    expect(kase.contactCount).toBe(1)
    expect(await rowCount('group_members', `group_id = '${seeded.groupId}'`)).toBe(1)
    const [group] = await fresh.db.select().from(schema.affinityGroups).where(eq(schema.affinityGroups.id, seeded.groupId))
    expect(group.memberCount).toBe(1)
  })
})

/** A v2 file row, as init leaves it; only what names its blobs matters here. */
async function insertSealedFile(hubId: string): Promise<string> {
  const id = crypto.randomUUID().replaceAll('-', '')
  await fresh.db.insert(schema.sealedFiles).values({
    id, hubId, ownerKind: 'entity_field', uploadedBy: 'x', segments: 1, paddedSize: 10,
    prefix: '00000000000000', summaryBlob: 'sealed', fileBlob: 'sealed', summaryHash: 'h',
  })
  return id
}

describe('the orphan report (R8)', () => {
  it('reports counts, deletes only confirmed blobs older than 7 days, and never an in-flight upload', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { deletion } = build(store)
    const [live] = await fresh.db.insert(schema.files).values({ hubId, ownerKind: 'entity_field', uploadedBy: 'x', status: 'uploading' }).returning()
    await store.put(`files/${live.id}/chunk-000000`, 'live')
    await store.put('files/orphan-old/content', 'x'.repeat(100))
    await store.put('files/orphan-new/content', 'y'.repeat(50))
    store.age('files/orphan-old/content', ORPHAN_MIN_AGE_MS + DAY)

    const scan = await deletion.scanOrphans({})
    expect(scan.orphans.map((o) => o.key).sort()).toEqual(['files/orphan-new/content', 'files/orphan-old/content'])
    expect(scan.orphanBytes).toBe(150)
    expect(scan.deletable.map((o) => o.key)).toEqual(['files/orphan-old/content'])
    // Reporting deletes nothing.
    expect(store.objects.size).toBe(3)

    // A confirmation for a different count is refused; the right one deletes exactly the old orphan.
    await expect(deletion.deleteOrphans({ expectedDeletable: 5 })).rejects.toMatchObject({ status: 409 })
    expect(store.objects.size).toBe(3)
    const result = await deletion.deleteOrphans({ expectedDeletable: 1 })
    expect(result.deleted).toBe(1)
    expect(store.keysUnder('files/').sort()).toEqual([`files/${live.id}/chunk-000000`, 'files/orphan-new/content'].sort())
  })

  it('reports and deletes a sealed blob that neither a row nor a tombstone names', async () => {
    const hubId = await createHub()
    const otherHubId = await createHub()
    const store = new ListableStore()
    const { deletion } = build(store)
    const live = await insertSealedFile(hubId)
    const deleted = await insertSealedFile(hubId)
    await fresh.db.delete(schema.sealedFiles).where(eq(schema.sealedFiles.id, deleted)) // the trigger leaves the tombstone
    const orphanOld = segmentKey(hubId, 'orphan-old', 0)
    const orphanYoung = segmentKey(hubId, 'orphan-young', 0)
    // A file id names a file only within its hub: another hub's row or tombstone does not name these.
    const liveIdElsewhere = segmentKey(otherHubId, live, 0)
    const deletedIdElsewhere = segmentKey(otherHubId, deleted, 0)
    // Not a file's key, so never the report's to delete.
    const notAFile = `hubs/${hubId}/something-else`
    const kept = [segmentKey(hubId, live, 0), segmentKey(hubId, deleted, 0), notAFile]
    const old = [orphanOld, liveIdElsewhere, deletedIdElsewhere, ...kept]
    for (const key of [...old, orphanYoung]) await store.put(key, 'x'.repeat(10))
    for (const key of old) store.age(key, ORPHAN_MIN_AGE_MS + DAY)

    const legacy = await deletion.scanOrphans({})
    expect(legacy.scanned).toBe(0)
    const sealed = await deletion.scanOrphans({ cursor: legacy.nextCursor })
    expect(sealed.scanned).toBe(7)
    expect(sealed.orphans.map((o) => o.key).sort()).toEqual([orphanOld, orphanYoung, liveIdElsewhere, deletedIdElsewhere].sort())
    expect(sealed.orphanBytes).toBe(40)
    expect(sealed.deletable.map((o) => o.key).sort()).toEqual([orphanOld, liveIdElsewhere, deletedIdElsewhere].sort())
    expect(sealed.nextCursor).toBeUndefined()

    await expect(deletion.deleteOrphans({ cursor: legacy.nextCursor, expectedDeletable: 4 })).rejects.toMatchObject({ status: 409 })
    expect(store.objects.size).toBe(7)
    expect((await deletion.deleteOrphans({ cursor: legacy.nextCursor, expectedDeletable: 3 })).deleted).toBe(3)
    expect(store.keysUnder('hubs/').sort()).toEqual([...kept, orphanYoung].sort())
  })

  it('pages both prefixes, legacy first, and refuses a cursor that names neither', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { deletion } = build(store)
    const keys = [0, 1, 2].flatMap((i) => [`files/page-orphan-${i}/content`, segmentKey(hubId, `page-orphan-${i}`, 0)])
    for (const key of keys) await store.put(key, 'z')

    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await deletion.scanOrphans({ limit: 2, cursor })
      expect(page.scanned).toBeLessThanOrEqual(2)
      seen.push(...page.orphans.map((o) => o.key))
      cursor = page.nextCursor
      pages++
    } while (cursor && pages < 10)
    expect(pages).toBe(4)
    expect(seen).toEqual([...keys].sort())

    await expect(deletion.scanOrphans({ cursor: 'files/page-orphan-0/content' })).rejects.toMatchObject({ status: 400 })
  })
})

describe('purgeHub leaves what the hub shred leaves: nothing (#1620 gap 2)', () => {
  it('removes the hub-scoped rows its cascade cannot reach, and the ciphertext of every file', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { deletion } = build(store)
    const seeded = await seedConversation(store, hubId, new Date())
    await fresh.db.insert(schema.callTokens).values({ token: `tok-${hubId}`, callSid: 'CA1', volunteerPubkey: 'v', hubId })
    await fresh.db.insert(schema.inviteCodes).values({
      code: `inv-${hubId}`, name: 'n', phone: 'p', roleIds: ['role-volunteer'], createdBy: 'x', hubId,
      anchorSeq: 0, anchorHash: 'h', expiresAt: new Date(Date.now() + DAY),
    } as never)
    await fresh.db.insert(schema.ringGroups).values({ id: `rg-${hubId}`, hubId, encryptedName: 'sealed' } as never)
    expect(await rowCount('retention_settings', `hub_id = '${hubId}'`)).toBe(RETENTION_CATEGORIES.length)

    const blobs = new HubBlobEraser(fresh.db, deletion, fresh.callRecordings)
    await fresh.hubs.purgeHub(hubId, blobs)

    for (const table of ['call_tokens', 'invite_codes', 'ring_groups', 'retention_settings', 'conversations', 'files']) {
      expect(await rowCount(table, `hub_id = '${hubId}'`), table).toBe(0)
    }
    // And the ciphertext the file rows named: the bucket listing is empty of it.
    expect(store.keysUnder(`files/${seeded.fileId}/`)).toEqual([])
  })

  it('refuses, with every row intact, when the store will not delete a file', async () => {
    const hubId = await createHub()
    const store = new ListableStore()
    const { deletion } = build(store)
    const seeded = await seedConversation(store, hubId, new Date())
    store.refuseDeleteOf = `files/${seeded.fileId}/`
    const blobs = new HubBlobEraser(fresh.db, deletion, fresh.callRecordings)
    await expect(fresh.hubs.purgeHub(hubId, blobs)).rejects.toMatchObject({ status: 502 })
    expect(await rowCount('files', `id = '${seeded.fileId}'`)).toBe(1)
    expect(await rowCount('hubs', `id = '${hubId}'`)).toBe(1)
  })
})

describe('an administrator deleting a user runs the erasure cascade (#1620 gap 3)', () => {
  it('removes the group-epoch grants (which have no foreign key to users), the audit key and the row, and queues the revocation', async () => {
    const hubId = await createHub()
    const pubkey = crypto.randomUUID().replace(/-/g, '').padEnd(64, '0')
    await fresh.db.insert(schema.users).values({
      pubkey, hubRoles: [{ hubId, roleIds: ['role-volunteer'] }],
    } as never)
    await fresh.db.insert(schema.groupGrants).values({
      hubId, groupId: '00'.repeat(16), epoch: 1, rkind: 1, rkeyId: '11'.repeat(32), ownerUser: pubkey,
      enc: 'enc', ct: 'ct', granterUser: pubkey, granterDevice: '22'.repeat(32), granterHeadSeq: 1,
      granterHeadHash: '33'.repeat(32), granterUserHeadSeq: 1, granterUserHeadHash: '35'.repeat(32), sig: '44'.repeat(64),
    })

    await fresh.erasure.executeErasure(pubkey, 'ab'.repeat(32), 'account deleted by an administrator', fresh.audit, 'delete')

    expect(await rowCount('users', `pubkey = '${pubkey}'`)).toBe(0)
    // The bare `DELETE FROM users` left this behind: a grant addressed to a pubkey with no row.
    expect(await rowCount('group_grants', `owner_user = '${pubkey}'`)).toBe(0)
    expect(await rowCount('envelope_revocation_jobs', `user_id = '${pubkey}' AND hub_id = '${hubId}'`)).toBe(1)
  })

  it('refuses, deleting nothing, when the user is the only admin of a hub', async () => {
    const hubId = await createHub()
    const [admin] = await fresh.db.select({ pubkey: schema.users.pubkey }).from(schema.users)
      .where(sql`${schema.users.hubRoles}::text LIKE ${'%' + hubId + '%'}`)
    await expect(fresh.erasure.executeErasure(admin.pubkey, 'ab'.repeat(32), 'x', fresh.audit, 'delete'))
      .rejects.toMatchObject({ status: 409 })
    expect(await rowCount('users', `pubkey = '${admin.pubkey}'`)).toBe(1)
  })
})

beforeEach(() => { vi.clearAllMocks() })
