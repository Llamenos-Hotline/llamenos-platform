/**
 * ConversationsService.claim atomicity — real PostgreSQL (#1144).
 *
 * `claim` used to read the conversation, check `status !== 'waiting'` in
 * JS, then do an UNCONDITIONAL UPDATE. Two concurrent claimants (two
 * volunteers clicking "claim" on the same waiting conversation, or manual
 * claim racing auto-assign) both passed the check and both got a 200; the
 * later writer's UPDATE won and silently displaced the earlier volunteer
 * mid-reply.
 *
 * A sequential test cannot catch this: claiming, then claiming again,
 * correctly fails both before and after the fix. Only genuinely
 * simultaneous claims on distinct connections (the pool, PG_POOL_SIZE)
 * expose the race, which is why this needs real PostgreSQL rather than a
 * mocked `db`.
 *
 * A claimed SMS conversation is a thread, sealed to its claimant's user group
 * (#2961, wire §2.7), so `claim` first checks the claimant can hold it. Each
 * claimant here is a real volunteer of a hub founded on a signed chain, with
 * the user group its app creates (`DevFixtureService.ensureReaderGroups`
 * plays the apps' group jobs through the crate's own keyring).
 *
 * Needs DATABASE_URL (a per-run database, #2912). MUST run under `bun test`
 * (bun:ffi, the crate).
 */
import '../../db/pg-array-patch'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import { createDatabase } from '../../db'
import { conversations, hubs, sigchainLinks, users } from '../../db/schema'
import { createServices } from '../../services'
import { ADMINS_GROUP, respondersGroup } from '@protocol/schemas/sealed'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const services = createServices(db, {
  hmacSecret: 'cd'.repeat(32),
  serverKek: 'ef'.repeat(32),
  messagingHashKey: 'ab'.repeat(32),
  env: { ENVIRONMENT: 'development' },
})
const service = services.conversations

const N = 10
const HUB_ID = crypto.randomUUID()
const createdUsers: string[] = []
let claimants: string[] = []

async function identity(name: string): Promise<{ seedHex: string; pubkey: string }> {
  const seed = randomBytes(32)
  const pubkey = bytesToHex(ed25519.getPublicKey(seed))
  await db.insert(users).values({ pubkey, displayName: name })
  createdUsers.push(pubkey)
  return { seedHex: bytesToHex(seed), pubkey }
}

beforeAll(async () => {
  const admin = await identity('claim-admin')
  const now = new Date().toISOString()
  await services.devFixtures.foundHub(
    { id: HUB_ID, name: `claim ${HUB_ID}`, slug: `claim-${HUB_ID}`, status: 'active', timezone: 'UTC', createdBy: admin.pubkey, createdAt: now, updatedAt: now },
    admin.seedHex,
  )
  const volunteers = await Promise.all(Array.from({ length: N }, (_, i) => identity(`claimant-${i}`)))
  for (const v of volunteers) await services.devFixtures.setMemberBundles(HUB_ID, admin.seedHex, v.pubkey, ['role-volunteer'])
  await services.devFixtures.ensureReaderGroups(HUB_ID, admin.seedHex, volunteers.map(v => v.seedHex), [ADMINS_GROUP, respondersGroup('sms')])
  claimants = volunteers.map(v => v.pubkey)
}, 60_000)

afterAll(async () => {
  await db.delete(hubs).where(eq(hubs.id, HUB_ID))
  await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
  await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

beforeEach(async () => {
  await db.delete(conversations).where(eq(conversations.hubId, HUB_ID))
})

async function makeWaitingConversation(): Promise<string> {
  const id = crypto.randomUUID()
  await db.insert(conversations).values({ id, hubId: HUB_ID, channelType: 'sms', status: 'waiting', contactIdentifierHash: bytesToHex(randomBytes(32)) })
  return id
}

describe('ConversationsService.claim under concurrency (#1144)', () => {
  it('exactly one of N simultaneous claimants wins; the rest see 409', async () => {
    const conversationId = await makeWaitingConversation()

    const results = await Promise.allSettled(
      claimants.map((pk) => service.claim(conversationId, pk)),
    )

    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<
      Awaited<ReturnType<typeof service.claim>>
    >[]
    const rejected = results.filter((r) => r.status === 'rejected')

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(N - 1)
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409 })
    }

    // The persisted winner matches whichever claim actually fulfilled —
    // never a different pubkey than the one the caller got back, and
    // never left at 'waiting'.
    const [row] = await db.select({ assignedTo: conversations.assignedTo, status: conversations.status }).from(conversations).where(eq(conversations.id, conversationId))
    expect(row!.status).toBe('active')
    expect(row!.assignedTo).toBe(fulfilled[0]!.value.assignedTo)
  }, 30_000)

  it('claiming an already-active conversation is rejected with 409, not a silent reassignment', async () => {
    const conversationId = await makeWaitingConversation()
    const [first, second] = claimants
    await service.claim(conversationId, first!)

    await expect(service.claim(conversationId, second!)).rejects.toMatchObject({ status: 409 })

    const [row] = await db.select({ assignedTo: conversations.assignedTo }).from(conversations).where(eq(conversations.id, conversationId))
    expect(row!.assignedTo).toBe(first)
  }, 30_000)
})
