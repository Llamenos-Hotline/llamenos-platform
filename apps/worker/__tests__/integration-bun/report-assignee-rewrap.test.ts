/**
 * A reviewer assigned to a report can read the report's existing messages
 * (#1512, PROTOCOL.md §2.4.1) — real PostgreSQL, real Rust crypto via bun:ffi.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/report-assignee-rewrap.test.ts
 *
 * Why this tier: the assertion is DECRYPTABILITY, so the HPKE seal/open and the
 * AES-GCM content decrypt below are the production Rust implementation; and
 * `messages.reader_envelopes` is a `bun-jsonb` column, whose write path only
 * matches production under Bun's native SQL driver.
 *
 * Report messages are format 1: each content key is wrapped for the readers
 * known when the message was written (the reporter and the hub's admins) and
 * then discarded. Assigning the report writes nothing, so the assignee holds a
 * report whose content they can never open. The server cannot fix that by
 * itself — it holds no key that opens an envelope — so an admin client opens
 * its own envelope, seals the content key to each of the assignee's device
 * keys, and the server appends those envelopes. Conversation threads are format
 * 2 and are never re-wrapped; the routes refuse them.
 *
 * `adminClientRewrap` below is that client step, done with the same crypto the
 * desktop links. Every assertion that matters is "the assignee's secret key
 * opens the message to the original plaintext" — never an envelope count.
 *
 * Requires postgres at DATABASE_URL with migrations applied. Rows created here
 * are deleted on teardown.
 */
import { describe, it, expect, afterAll, beforeEach } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { x25519 } from '@noble/curves/ed25519.js'
import { contentOpen, contentSeal, shapeOpen, shapeSeal } from '@llamenos/crypto/ffi'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@shared/encoding'
import { mayRewrapHistoryTo } from '@shared/history-rewrap-gate'
import type { RecipientEnvelope } from '@shared/types'
import { CRYPTO_FORMAT_V1 } from '@protocol/crypto-format'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { conversations, deviceVerifications, devices, hubs, messages, users } from '../../db/schema'
import { ConversationsService } from '../../services/conversations'
import { ServiceError } from '../../services/service-error'
import { hpkeRecipientPubkey } from '../../lib/hpke-recipient'
import { requireDatabaseUrl } from '../helpers/database-url'

const DATABASE_URL = requireDatabaseUrl()

const db = createDatabase(DATABASE_URL)
const service = new ConversationsService(db, 'ab'.repeat(32))

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const HUB_ID = `hub-report-rewrap-${suite}`
const OTHER_HUB_ID = `hub-report-rewrap-other-${suite}`
let hubsCreated = false

/** An X25519 keypair held by a client — the server never sees `secret`. */
function makeKeypair() {
  const secret = x25519.utils.randomSecretKey()
  const recipient = hpkeRecipientPubkey(bytesToHex(x25519.getPublicKey(secret)))
  if (!recipient) throw new Error('fixture produced an invalid recipient key')
  return { secret, recipient }
}

const pubkeyFor = (tag: string) => bytesToHex(utf8ToBytes(`${tag}-${suite}`).slice(0, 32)).padEnd(64, '0')

/** The re-wrapping admin: a user whose device holds an envelope on every report message. */
const adminUser = { pubkey: pubkeyFor('adm'), device: makeKeypair() }
const admin = adminUser.device
const reporter = { pubkey: pubkeyFor('rep'), device: makeKeypair() }
const reviewer = { pubkey: pubkeyFor('rev'), devices: [makeKeypair(), makeKeypair()] }
const bystander = { pubkey: pubkeyFor('bys'), device: makeKeypair() }
/** A hub member whose roles grant no report permission. */
const outsider = { pubkey: pubkeyFor('out'), device: makeKeypair() }
const ALL_USERS = [adminUser.pubkey, reporter.pubkey, reviewer.pubkey, bystander.pubkey, outsider.pubkey]

const createdConversations: string[] = []

function unwrapContentKey(envelope: RecipientEnvelope, secret: Uint8Array): Uint8Array {
  return shapeOpen('message-key', secret, [], envelope)
}

/** Seal `plaintext` as a format-1 report message is sealed: to the reporter and the admin. */
function sealReportMessage(plaintext: string): { encryptedContent: string; readerEnvelopes: RecipientEnvelope[] } {
  const { packed, key } = contentSeal('message-key', utf8ToBytes(plaintext))
  return {
    encryptedContent: bytesToHex(packed),
    readerEnvelopes: [reporter.device.recipient, admin.recipient].map((pubkey) => ({
      pubkey,
      ...shapeSeal('message-key', hexToBytes(pubkey), [], key),
    })),
  }
}

/** What a reader's client does to read a stored message. Throws if it holds no envelope. */
async function readAs(messageId: string, keypair: { secret: Uint8Array; recipient: string }): Promise<string> {
  const [row] = await db
    .select({ encryptedContent: messages.encryptedContent, readerEnvelopes: messages.readerEnvelopes })
    .from(messages)
    .where(inArray(messages.id, [messageId]))
  const envelope = (row.readerEnvelopes as RecipientEnvelope[]).find((e) => e.pubkey === keypair.recipient)
  if (!envelope) throw new Error(`no envelope for ${keypair.recipient.slice(0, 8)}`)
  const contentKey = unwrapContentKey(envelope, keypair.secret)
  return new TextDecoder().decode(contentOpen('message-key', contentKey, hexToBytes(row.encryptedContent)))
}

/**
 * The admin client's half of the re-wrap: open its own envelope on each
 * message the server reports as a gap, seal the content key to every missing
 * assignee device the gate allows, submit. Runs until no gap remains.
 */
async function adminClientRewrap(reportId: string, hubId = HUB_ID): Promise<number> {
  let total = 0
  for (let round = 0; ; round++) {
    const gaps = await service.listReportAssigneeEnvelopeGaps(reportId, hubId)
    if (gaps.messages.length === 0) return total
    if (round === 5) throw new Error('re-wrap submitted but the assignee envelope gap did not close')
    const entries = gaps.messages.flatMap((m) => {
      const own = m.readerEnvelopes.find((e) => e.pubkey === admin.recipient)
      if (!own) throw new Error(`admin cannot open message ${m.id}`)
      const contentKey = unwrapContentKey(own, admin.secret)
      const allowed = m.missingRecipients.filter((pk) =>
        mayRewrapHistoryTo(gaps.recipients.find((r) => r.pubkey === pk)!, m.createdAt),
      )
      return allowed.map((recipient) => ({
        messageId: m.id,
        envelope: { pubkey: recipient, ...shapeSeal('message-key', hexToBytes(recipient), [], contentKey) },
      }))
    })
    total += (await service.addReportAssigneeEnvelopes(reportId, hubId, adminUser.pubkey, entries)).added
  }
}

async function ensureHubs(): Promise<void> {
  if (hubsCreated) return
  await db.insert(hubs).values([
    { id: HUB_ID, name: HUB_ID, slug: HUB_ID, createdBy: 'integration-test' },
    { id: OTHER_HUB_ID, name: OTHER_HUB_ID, slug: OTHER_HUB_ID, createdBy: 'integration-test' },
  ])
  hubsCreated = true
}

/** A report in HUB_ID with one format-1 message per entry of `bodies`. */
async function report(...bodies: string[]): Promise<{ reportId: string; messageIds: string[] }> {
  await ensureHubs()
  const conv = await service.create({
    hubId: HUB_ID,
    channelType: 'web',
    contactIdentifierHash: reporter.pubkey,
    status: 'waiting',
    metadata: { type: 'report', reportTitle: `report ${suite}`, conversionStatus: 'pending' },
  })
  createdConversations.push(conv.id)
  const messageIds: string[] = []
  for (const body of bodies) {
    const msg = await service.addMessage({
      conversationId: conv.id,
      direction: 'inbound',
      authorPubkey: reporter.pubkey,
      content: { format: CRYPTO_FORMAT_V1, ...sealReportMessage(body) },
    })
    messageIds.push(msg.id)
  }
  return { reportId: conv.id, messageIds }
}

async function assign(reportId: string, assignee: string): Promise<void> {
  await service.update(reportId, { assignedTo: assignee, status: 'active' })
}

async function expectServiceError(p: Promise<unknown>, status: number): Promise<void> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ServiceError)
    expect((err as ServiceError).status).toBe(status)
    return
  }
  throw new Error(`expected ServiceError ${status}, call resolved`)
}

beforeEach(async () => {
  await db.delete(users).where(inArray(users.pubkey, ALL_USERS))
  const role = (roleId: string) => [{ hubId: HUB_ID, roleIds: [roleId] }]
  await db.insert(users).values([
    { pubkey: adminUser.pubkey, hubRoles: role('role-hub-admin') },
    { pubkey: reporter.pubkey, hubRoles: role('role-reporter') },
    { pubkey: reviewer.pubkey, hubRoles: role('role-reviewer') },
    { pubkey: bystander.pubkey, hubRoles: role('role-reviewer') },
    { pubkey: outsider.pubkey, hubRoles: role('role-reporter') },
  ])
  await db.insert(devices).values([
    { pubkey: adminUser.pubkey, platform: 'desktop', x25519Pubkey: adminUser.device.recipient },
    { pubkey: reporter.pubkey, platform: 'desktop', x25519Pubkey: reporter.device.recipient },
    ...reviewer.devices.map((d) => ({ pubkey: reviewer.pubkey, platform: 'desktop', x25519Pubkey: d.recipient })),
    { pubkey: bystander.pubkey, platform: 'desktop', x25519Pubkey: bystander.device.recipient },
    { pubkey: outsider.pubkey, platform: 'desktop', x25519Pubkey: outsider.device.recipient },
  ])
})

afterAll(async () => {
  if (createdConversations.length > 0) {
    await db.delete(conversations).where(inArray(conversations.id, createdConversations))
  }
  await db.delete(users).where(inArray(users.pubkey, ALL_USERS))
  if (hubsCreated) await db.delete(hubs).where(inArray(hubs.id, [HUB_ID, OTHER_HUB_ID]))
})

describe('report re-wrap: an assigned reviewer can read the report (#1512)', () => {
  it('the report is unreadable to the reviewer until an admin client re-wraps it, then readable on every device', async () => {
    const plaintext = `report body ${suite}`
    const { reportId, messageIds: [messageId] } = await report(plaintext)
    await assign(reportId, reviewer.pubkey)

    for (const device of reviewer.devices) {
      await expect(readAs(messageId, device)).rejects.toThrow('no envelope')
    }

    expect(await adminClientRewrap(reportId)).toBe(reviewer.devices.length)

    for (const device of reviewer.devices) {
      expect(await readAs(messageId, device)).toBe(plaintext)
    }
    // No reader was dropped, and nobody but the assignee was added.
    expect(await readAs(messageId, admin)).toBe(plaintext)
    expect(await readAs(messageId, reporter.device)).toBe(plaintext)
    await expect(readAs(messageId, bystander.device)).rejects.toThrow('no envelope')
    expect((await service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID)).messages).toEqual([])
  })

  it('covers every message in the report', async () => {
    const { reportId, messageIds } = await report(`first ${suite}`, `second ${suite}`)
    await assign(reportId, reviewer.pubkey)
    const gaps = await service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID)
    expect(gaps.messages.map((m) => m.id).sort()).toEqual([...messageIds].sort())

    await adminClientRewrap(reportId)
    expect(await readAs(messageIds[0], reviewer.devices[1])).toBe(`first ${suite}`)
    expect(await readAs(messageIds[1], reviewer.devices[1])).toBe(`second ${suite}`)
  })

  it('a reassignment re-opens the gap for the new assignee only', async () => {
    const plaintext = `reassigned ${suite}`
    const { reportId, messageIds: [messageId] } = await report(plaintext)
    await assign(reportId, reviewer.pubkey)
    await adminClientRewrap(reportId)
    await assign(reportId, bystander.pubkey)

    expect(await adminClientRewrap(reportId)).toBe(1)
    expect(await readAs(messageId, bystander.device)).toBe(plaintext)
  })

  it('refuses an envelope addressed to anyone but the current assignee, and writes nothing', async () => {
    const { reportId, messageIds: [messageId] } = await report(`refuse ${suite}`)
    await assign(reportId, reviewer.pubkey)

    const [row] = await db.select().from(messages).where(inArray(messages.id, [messageId]))
    const own = (row.readerEnvelopes as RecipientEnvelope[]).find((e) => e.pubkey === admin.recipient)!
    const contentKey = unwrapContentKey(own, admin.secret)
    const sealFor = (recipient: string) => ({ pubkey: recipient, ...shapeSeal('message-key', hexToBytes(recipient), [], contentKey) })

    await expectServiceError(
      service.addReportAssigneeEnvelopes(reportId, HUB_ID, adminUser.pubkey, [
        { messageId, envelope: sealFor(reviewer.devices[0].recipient) },
        { messageId, envelope: sealFor(bystander.device.recipient) },
      ]),
      400,
    )
    await expect(readAs(messageId, bystander.device)).rejects.toThrow('no envelope')
    await expect(readAs(messageId, reviewer.devices[0])).rejects.toThrow('no envelope')
  })

  it('is append-only: a later submission cannot replace a working envelope', async () => {
    const plaintext = `append-only ${suite}`
    const { reportId, messageIds: [messageId] } = await report(plaintext)
    await assign(reportId, reviewer.pubkey)
    await adminClientRewrap(reportId)

    const bogus = shapeSeal('message-key', hexToBytes(reviewer.devices[0].recipient), [], new Uint8Array(32).fill(7))
    const result = await service.addReportAssigneeEnvelopes(reportId, HUB_ID, adminUser.pubkey, [{
      messageId,
      envelope: { pubkey: reviewer.devices[0].recipient, ...bogus },
    }])
    expect(result.added).toBe(0)
    expect(await readAs(messageId, reviewer.devices[0])).toBe(plaintext)
  })

  it('rejects an unassigned report, a message from another report, and a report read through another hub', async () => {
    const { reportId: unassigned, messageIds: [unassignedMsg] } = await report(`waiting ${suite}`)
    const envelope = { pubkey: reviewer.devices[0].recipient, enc: '00'.repeat(32), ct: '00'.repeat(48) }
    await expectServiceError(service.addReportAssigneeEnvelopes(unassigned, HUB_ID, adminUser.pubkey, [{ messageId: unassignedMsg, envelope }]), 409)

    const { reportId: assigned } = await report(`assigned ${suite}`)
    await assign(assigned, reviewer.pubkey)
    await expectServiceError(service.addReportAssigneeEnvelopes(assigned, HUB_ID, adminUser.pubkey, [{ messageId: unassignedMsg, envelope }]), 404)

    // Another hub's id for the same report is a missing report, on both routes.
    await expectServiceError(service.listReportAssigneeEnvelopeGaps(assigned, OTHER_HUB_ID), 404)
    await expectServiceError(service.addReportAssigneeEnvelopes(assigned, OTHER_HUB_ID, adminUser.pubkey, [{ messageId: unassignedMsg, envelope }]), 404)
  })

  it('refuses a submitter who is not a reader of the message, and writes nothing', async () => {
    const { reportId, messageIds: [messageId] } = await report(`non-reader ${suite}`)
    await assign(reportId, reviewer.pubkey)
    // The bystander holds no envelope on the message: whatever they submit
    // cannot be a re-wrap of its content key, and must not occupy the slot.
    const bogus = shapeSeal('message-key', hexToBytes(reviewer.devices[0].recipient), [], new Uint8Array(32).fill(9))
    await expectServiceError(
      service.addReportAssigneeEnvelopes(reportId, HUB_ID, bystander.pubkey, [
        { messageId, envelope: { pubkey: reviewer.devices[0].recipient, ...bogus } },
      ]),
      403,
    )
    await expect(readAs(messageId, reviewer.devices[0])).rejects.toThrow('no envelope')
    // The real re-wrap still lands.
    await adminClientRewrap(reportId)
    expect(await readAs(messageId, reviewer.devices[0])).toBe(`non-reader ${suite}`)
  })

  it('re-wraps nothing to an assignee whose roles in the hub cannot read reports', async () => {
    const { reportId, messageIds: [messageId] } = await report(`outsider ${suite}`)
    await assign(reportId, outsider.pubkey)
    await expectServiceError(service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID), 409)

    const [row] = await db.select().from(messages).where(inArray(messages.id, [messageId]))
    const own = (row.readerEnvelopes as RecipientEnvelope[]).find((e) => e.pubkey === admin.recipient)!
    const key = unwrapContentKey(own, admin.secret)
    const recipient = outsider.device.recipient
    await expectServiceError(
      service.addReportAssigneeEnvelopes(reportId, HUB_ID, adminUser.pubkey, [
        { messageId, envelope: { pubkey: recipient, ...shapeSeal('message-key', hexToBytes(recipient), [], key) } },
      ]),
      409,
    )
    await expect(readAs(messageId, outsider.device)).rejects.toThrow('no envelope')
  })

  it('refuses a conversation thread: format-2 records are never re-wrapped to a new reader', async () => {
    await ensureHubs()
    // A thread's metadata names no `type: report`; whatever its messages are, the
    // report routes treat it as missing.
    const [thread] = await db.insert(conversations).values({
      hubId: HUB_ID,
      channelType: 'sms',
      contactIdentifierHash: `thread-${suite}`,
      status: 'active',
      assignedTo: reviewer.pubkey,
    }).returning({ id: conversations.id })
    createdConversations.push(thread.id)
    await expectServiceError(service.listReportAssigneeEnvelopeGaps(thread.id, HUB_ID), 404)
    await expectServiceError(
      service.addReportAssigneeEnvelopes(thread.id, HUB_ID, adminUser.pubkey, [{
        messageId: 'none',
        envelope: { pubkey: reviewer.devices[0].recipient, enc: '00'.repeat(32), ct: '00'.repeat(48) },
      }]),
      404,
    )
  })
})

/**
 * #2143 / #2148 — history is never re-wrapped to an unconfirmed key that is
 * newer than the message. A holder of only a reviewer's session who registers
 * its OWN X25519 key gains nothing from the next admin client's re-wrap.
 */
describe('report re-wrap gate: a key newer than the message needs confirmation (#2143)', () => {
  const HOUR = 3_600_000
  const rand64 = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)))

  async function ageMessage(messageId: string, ms: number): Promise<void> {
    await db.update(messages).set({ createdAt: new Date(Date.now() - ms) }).where(inArray(messages.id, [messageId]))
  }

  async function stampDevice(keypair: { recipient: string }, setAgoMs: number): Promise<{ id: string; ed25519Pubkey: string }> {
    const ed25519Pubkey = rand64()
    const [row] = await db
      .update(devices)
      .set({ x25519SetAt: new Date(Date.now() - setAgoMs), ed25519Pubkey })
      .where(and(eq(devices.pubkey, reviewer.pubkey), eq(devices.x25519Pubkey, keypair.recipient)))
      .returning({ id: devices.id })
    return { id: row.id, ed25519Pubkey }
  }

  async function verify(device: { id: string; ed25519Pubkey: string }, verifierPubkey: string, verifiedAgoMs = 0): Promise<void> {
    await db.insert(deviceVerifications).values({
      verifierPubkey,
      targetDeviceId: device.id,
      targetPubkey: device.ed25519Pubkey,
      signedAuditEntry: `sas-report-${suite}`,
      verifiedAt: new Date(Date.now() - verifiedAgoMs),
    })
  }

  async function assignedAgedReport(tag: string) {
    const plaintext = `gate ${tag} ${suite}`
    const { reportId, messageIds: [messageId] } = await report(plaintext)
    await ageMessage(messageId, HOUR)
    await assign(reportId, reviewer.pubkey)
    const [row] = await db.select().from(messages).where(inArray(messages.id, [messageId]))
    return { plaintext, reportId, messageId, row }
  }

  afterAll(async () => {
    await db.delete(deviceVerifications).where(eq(deviceVerifications.signedAuditEntry, `sas-report-${suite}`))
  })

  it('an unconfirmed key set after the message is not a gap, and a direct submission is refused', async () => {
    const { reportId, messageId, row } = await assignedAgedReport('newer')
    const gaps = await service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID)
    expect(gaps.recipients.map((r) => r.confirmed)).toEqual([false, false])
    expect(gaps.messages).toEqual([])

    const own = (row.readerEnvelopes as RecipientEnvelope[]).find((e) => e.pubkey === admin.recipient)!
    const key = unwrapContentKey(own, admin.secret)
    const recipient = reviewer.devices[0].recipient
    await expectServiceError(
      service.addReportAssigneeEnvelopes(reportId, HUB_ID, adminUser.pubkey, [
        { messageId, envelope: { pubkey: recipient, ...shapeSeal('message-key', hexToBytes(recipient), [], key) } },
      ]),
      400,
    )
    await expect(readAs(messageId, reviewer.devices[0])).rejects.toThrow('no envelope')
  })

  it('a key that predates the message is re-wrapped; a newer one beside it is withheld', async () => {
    const { plaintext, reportId, messageId } = await assignedAgedReport('mixed')
    await stampDevice(reviewer.devices[0], 3 * HOUR)
    await stampDevice(reviewer.devices[1], 0)

    expect(await adminClientRewrap(reportId)).toBe(1)
    expect(await readAs(messageId, reviewer.devices[0])).toBe(plaintext)
    await expect(readAs(messageId, reviewer.devices[1])).rejects.toThrow('no envelope')
  })

  it('a verification by the key owner confirms it, and history is then re-wrapped', async () => {
    const { plaintext, reportId, messageId } = await assignedAgedReport('owner')
    const device = await stampDevice(reviewer.devices[0], 0)
    await stampDevice(reviewer.devices[1], 0)
    await verify(device, reviewer.pubkey)

    await adminClientRewrap(reportId)
    expect(await readAs(messageId, reviewer.devices[0])).toBe(plaintext)
    await expect(readAs(messageId, reviewer.devices[1])).rejects.toThrow('no envelope')
  })

  it('a verification by someone who is neither the owner nor a hub admin confirms nothing', async () => {
    const { reportId, messageId } = await assignedAgedReport('stranger')
    const device = await stampDevice(reviewer.devices[0], 0)
    await stampDevice(reviewer.devices[1], 0)
    await verify(device, bystander.pubkey)

    const gaps = await service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID)
    expect(gaps.recipients.some((r) => r.confirmed)).toBe(false)
    expect(gaps.messages).toEqual([])
    await expect(readAs(messageId, reviewer.devices[0])).rejects.toThrow('no envelope')
  })

  it('verification before an X25519 overwrite authorizes no history until the replacement is verified afresh', async () => {
    const { plaintext, reportId, messageId, row } = await assignedAgedReport('overwrite')
    const original = await stampDevice(reviewer.devices[0], 2 * HOUR)
    await stampDevice(reviewer.devices[1], 0)
    await verify(original, reviewer.pubkey, HOUR)

    const replacement = makeKeypair()
    await db.update(devices).set({ x25519Pubkey: replacement.recipient, x25519SetAt: new Date() })
      .where(eq(devices.id, original.id))

    const gaps = await service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID)
    expect(gaps.recipients.find(r => r.pubkey === replacement.recipient)?.confirmed).toBe(false)
    expect(gaps.messages).toEqual([])
    const own = (row.readerEnvelopes as RecipientEnvelope[]).find(e => e.pubkey === admin.recipient)!
    const key = unwrapContentKey(own, admin.secret)
    await expectServiceError(
      service.addReportAssigneeEnvelopes(reportId, HUB_ID, adminUser.pubkey, [{
        messageId,
        envelope: { pubkey: replacement.recipient, ...shapeSeal('message-key', hexToBytes(replacement.recipient), [], key) },
      }]),
      400,
    )
    await expect(readAs(messageId, replacement)).rejects.toThrow('no envelope')

    await verify(original, reviewer.pubkey)
    expect(await adminClientRewrap(reportId)).toBe(1)
    expect(await readAs(messageId, replacement)).toBe(plaintext)
  })

  it('a current hub admin\'s verification authorizes history re-wrap and decryption', async () => {
    const { plaintext, reportId, messageId } = await assignedAgedReport('hub-admin')
    const device = await stampDevice(reviewer.devices[0], 0)
    await stampDevice(reviewer.devices[1], 0)
    await verify(device, adminUser.pubkey)

    expect((await service.listReportAssigneeEnvelopeGaps(reportId, HUB_ID)).recipients.find(r => r.pubkey === reviewer.devices[0].recipient)?.confirmed).toBe(true)
    expect(await adminClientRewrap(reportId)).toBe(1)
    expect(await readAs(messageId, reviewer.devices[0])).toBe(plaintext)
  })
})
