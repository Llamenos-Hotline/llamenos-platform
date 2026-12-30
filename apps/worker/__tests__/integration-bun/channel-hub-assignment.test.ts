/**
 * What creating, archiving, reactivating and deleting a hub does to the channels and numbers
 * deliveries are bound by (#3954), and what an instance administrator is shown of
 * them. The invariant: a delivery reaches only the hub an instance administrator
 * gave its channel or number to (or the only active hub, when nothing was given),
 * and it is never refused without the channel-assignments view saying so.
 *
 * MUST run under `bun test` (see admin-definition.test.ts). Requires postgres at
 * DATABASE_URL.
 *
 * "Exactly one hub is active" cannot be arranged on a database other suites share,
 * so this suite migrates a database of its own and, before each test, archives every
 * hub the last one made. Nothing is held open across a test.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import postgres from 'postgres'
import { eq } from 'drizzle-orm'
import '../../db/pg-array-patch'
import type { MessagingChannelType } from '@shared/types'
import { closeDatabase, databaseOptionsFromEnv, openDatabase, type Database } from '../../db'
import { channelAssignments, hubNumbers, hubSettings, hubs, systemSettings } from '../../db/schema'
import { bindDeliveryToHub } from '../../messaging/hub-binding'
import { HubService } from '../../services/hubs'
import {
  assignChannel,
  assignNumber,
  loadChannelAssignments,
  recordProvisionedNumber,
  replaceAssignedChannels,
  replaceDeclaredNumbers,
} from '../../services/hub-numbers'
import { requireDatabaseUrl } from '../helpers/database-url'
import { insertHubFounder } from '../helpers/hub-founder'

const DATABASE_URL = requireDatabaseUrl()
const DB_NAME = `channel_hub_assignment_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

function urlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

let db: Database
let service: HubService

beforeAll(async () => {
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`)
  } finally {
    await admin.end()
  }
  const migrate = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: join(import.meta.dirname, '../../../..'),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: urlFor(DB_NAME) },
    encoding: 'utf-8',
    timeout: 120_000,
  })
  if (migrate.status !== 0) throw new Error(`migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)
  db = openDatabase(urlFor(DB_NAME), databaseOptionsFromEnv())
  service = new HubService(db, '1a'.repeat(32))
}, 180_000)

afterAll(async () => {
  await closeDatabase(db)
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  } finally {
    await admin.end()
  }
}, 60_000)

/** No active hub and no assignment: what a test starts from. Hubs it made stay, archived. */
beforeEach(async () => {
  await db.delete(channelAssignments)
  await db.delete(hubNumbers)
  await db.update(hubs).set({ status: 'archived' }).where(eq(hubs.status, 'active'))
  await configure([])
})

/** Configure these channels, deployment-wide, with nothing that names them. */
async function configure(channels: MessagingChannelType[]): Promise<void> {
  const config = Object.fromEntries(channels.map((c) => [c, { enabled: true }]))
  await db.insert(systemSettings).values({ id: 1, messagingConfig: config }).onConflictDoUpdate({
    target: systemSettings.id,
    set: { messagingConfig: config },
  })
}

async function makeHub() {
  const founder = await insertHubFounder(db)
  const id = `h-${crypto.randomUUID().slice(0, 12)}`
  const now = new Date().toISOString()
  const created = await service.createHubWithoutChain(
    { id, name: id, slug: id, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
    { pubkey: founder.pubkey },
  )
  return { id, kept: created.assignments?.kept }
}

const heldBy = async (hubId: string) =>
  (await db.select().from(channelAssignments).where(eq(channelAssignments.hubId, hubId))).map((r) => r.channel).sort()

/** Where a delivery on `channel` (to `number`, if it names one) goes. The URL it arrived at is never an input. */
const deliver = (channel: MessagingChannelType, number?: string) => bindDeliveryToHub({ hubs: service }, channel, { number })

const shown = async (channel: MessagingChannelType) => (await loadChannelAssignments(db)).channels.find((c) => c.channel === channel)
const shownNumber = async (number: string) => (await loadChannelAssignments(db)).numbers.find((n) => n.number === number)

const noSealedRecordings = { eraseForHub: async () => {} }

describe('creating a hub', () => {
  it('the first hub keeps the channels nobody assigned, so the second hub does not stop them', async () => {
    await configure(['telegram', 'rcs', 'signal'])
    const { id: first } = await makeHub()
    // Alone, it takes everything unassigned.
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: first })
    expect((await shown('telegram'))?.status).toBe('only-hub')

    const { id: second } = await makeHub()
    expect(await heldBy(first)).toEqual(['rcs', 'signal', 'telegram'])
    expect(await heldBy(second)).toEqual([])
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: first })
    expect(await shown('telegram')).toMatchObject({ hubId: first, status: 'assigned' })
  })

  it('reports what the first hub kept, and only when something was kept', async () => {
    await configure(['telegram', 'rcs'])
    const { id: first } = await makeHub()
    await assignChannel(db, 'rcs', first)
    const second = await makeHub()
    expect(second.kept).toEqual({ hubId: first, channels: ['telegram'] })

    // A third hub: more than one is already active, so nothing is decided for it.
    expect((await makeHub()).kept).toBeUndefined()
  })

  it('assigns nothing when no channel is configured, or every configured channel already has a hub', async () => {
    const { id: first } = await makeHub()
    await makeHub()
    expect(await heldBy(first)).toEqual([])

    await db.update(hubs).set({ status: 'archived' })
    await configure(['telegram'])
    const { id: alone } = await makeHub()
    await assignChannel(db, 'telegram', alone)
    const { id: next, kept } = await makeHub()
    expect(kept).toBeUndefined()
    expect(await heldBy(alone)).toEqual(['telegram'])
    expect(await heldBy(next)).toEqual([])
  })
})

describe('moving a channel or a number', () => {
  it('sends its next delivery to the hub it was moved to, wherever the provider still sends it', async () => {
    await configure(['telegram', 'signal'])
    const { id: a } = await makeHub()
    const { id: b } = await makeHub()
    await assignNumber(db, '+15550100140', a)
    expect(await deliver('signal', '+15550100140')).toEqual({ status: 'bound', hubId: a })
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: a })

    await assignNumber(db, '+15550100140', b)
    await assignChannel(db, 'telegram', b)
    expect(await deliver('signal', '+15550100140')).toEqual({ status: 'bound', hubId: b })
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: b })
    expect(await shown('telegram')).toMatchObject({ hubId: b, status: 'assigned' })
    expect(await shownNumber('+15550100140')).toMatchObject({ hubId: b, status: 'assigned' })
  })
})

describe('archiving a hub', () => {
  it('keeps what it held, refuses its deliveries, and says so, never handing them to the hub left alone', async () => {
    await configure(['telegram', 'signal', 'rcs'])
    const { id: doomed } = await makeHub()
    const { id: stays } = await makeHub() // the first hub keeps all three on this creation
    await assignChannel(db, 'rcs', stays)
    await assignNumber(db, '+15550100123', doomed)

    const archived = await service.updateHub(doomed, { status: 'archived' })
    expect(archived.assignments).toBeUndefined()
    expect(await heldBy(doomed)).toEqual(['signal', 'telegram'])
    expect((await db.select().from(hubNumbers).where(eq(hubNumbers.hubId, doomed))).map((r) => r.number)).toEqual(['+15550100123'])

    // One hub is left, and it gets none of what the archived one held.
    expect(await deliver('telegram')).toEqual({ status: 'archived-hub', hubId: doomed })
    expect(await deliver('signal', '+15550100123')).toEqual({ status: 'archived-hub', hubId: doomed })
    expect(await deliver('rcs')).toEqual({ status: 'bound', hubId: stays })
    expect(await shown('telegram')).toMatchObject({ hubId: doomed, status: 'archived-hub' })
    expect(await shownNumber('+15550100123')).toMatchObject({ hubId: doomed, status: 'archived-hub' })

    // The instance administrator settles it, and deliveries resume where they say.
    await assignChannel(db, 'telegram', stays)
    await assignNumber(db, '+15550100123', stays)
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: stays })
    expect(await deliver('signal', '+15550100123')).toEqual({ status: 'bound', hubId: stays })
    expect(await shown('telegram')).toMatchObject({ hubId: stays, status: 'assigned' })
  })

  it('refuses a channel to an archived hub, by either route, and a number', async () => {
    await configure(['telegram'])
    const { id: gone } = await makeHub()
    await makeHub()
    await service.updateHub(gone, { status: 'archived' })
    await expect(assignChannel(db, 'telegram', gone)).rejects.toMatchObject({ status: 409 })
    await expect(db.transaction((tx) => replaceAssignedChannels(tx, gone, ['telegram']))).rejects.toMatchObject({ status: 409 })
    await expect(assignNumber(db, '+15550100130', gone)).rejects.toMatchObject({ status: 409 })
    await expect(service.updateHub(gone, { phoneNumbers: ['+15550100125'] })).rejects.toMatchObject({ status: 409 })
    await expect(assignChannel(db, 'telegram', 'no-such-hub')).rejects.toMatchObject({ status: 404 })
    // Releasing what an archived hub holds is still allowed.
    expect(await db.transaction((tx) => replaceAssignedChannels(tx, gone, []))).toEqual([])
  })

  it('in a single-hub deployment, keeps its bought numbers, so calls route again once it is reactivated', async () => {
    const { id: only } = await makeHub()
    await recordProvisionedNumber(db, only, '+15550100150', null)
    expect((await service.getHubByPhone('+15550100150', only)).hub.id).toBe(only)

    await service.updateHub(only, { status: 'archived' })
    await expect(service.getHubByPhone('+15550100150', only)).rejects.toMatchObject({ status: 404 })

    const reactivated = await service.updateHub(only, { status: 'active' })
    expect(reactivated.assignments).toBeUndefined()
    expect((await service.getHubByPhone('+15550100150', only)).hub.id).toBe(only)
  })
})

describe('archiving the only active hub', () => {
  it('keeps the channels nobody assigned, so the next hub does not take them, and reactivating gives them back', async () => {
    await configure(['telegram', 'rcs'])
    const { id: only } = await makeHub()
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: only })

    const archived = await service.updateHub(only, { status: 'archived' })
    expect(archived.assignments).toEqual({ kept: { hubId: only, channels: ['telegram', 'rcs'] } })
    expect(await heldBy(only)).toEqual(['rcs', 'telegram'])
    expect(await deliver('telegram')).toEqual({ status: 'archived-hub', hubId: only })
    expect(await shown('telegram')).toMatchObject({ hubId: only, status: 'archived-hub' })

    // The next hub anyone creates is alone, and takes none of it.
    const { id: next, kept } = await makeHub()
    expect(kept).toBeUndefined()
    expect(await heldBy(next)).toEqual([])
    expect(await deliver('telegram')).toEqual({ status: 'archived-hub', hubId: only })
    expect(await deliver('rcs')).toEqual({ status: 'archived-hub', hubId: only })
    expect(await shown('rcs')).toMatchObject({ hubId: only, status: 'archived-hub' })

    expect((await service.updateHub(only, { status: 'active' })).assignments).toBeUndefined()
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: only })
    expect(await shown('telegram')).toMatchObject({ hubId: only, status: 'assigned' })
  })

  it('keeps nothing when no channel is unassigned, and archiving one of several active hubs decides nothing', async () => {
    await configure(['telegram'])
    const { id: only } = await makeHub()
    await assignChannel(db, 'telegram', only)
    expect((await service.updateHub(only, { status: 'archived' })).assignments).toBeUndefined()

    await db.delete(channelAssignments)
    const { id: a } = await makeHub()
    await makeHub() // `a` keeps telegram on this creation
    await db.delete(channelAssignments)
    expect((await service.updateHub(a, { status: 'archived' })).assignments).toBeUndefined()
    expect(await heldBy(a)).toEqual([])
  })
})

describe('deleting a hub', () => {
  it('releases what it held: refused and listed as unassigned, never handed to the hub left alone', async () => {
    await configure(['telegram', 'signal', 'rcs'])
    const { id: doomed } = await makeHub()
    const { id: stays } = await makeHub() // the first hub keeps all three on this creation
    await assignChannel(db, 'rcs', stays)
    await assignNumber(db, '+15550100170', doomed)

    const { released } = await service.purgeHub(doomed, noSealedRecordings)
    expect(released).toEqual({ channels: ['signal', 'telegram'], numbers: ['+15550100170'] })

    // One hub is left, and it gets none of what the deleted one held.
    expect(await deliver('telegram')).toEqual({ status: 'unassigned' })
    expect(await deliver('signal', '+15550100170')).toEqual({ status: 'unassigned' })
    expect(await deliver('rcs')).toEqual({ status: 'bound', hubId: stays })
    expect(await shown('telegram')).toMatchObject({ hubId: null, status: 'unassigned' })
    expect(await shownNumber('+15550100170')).toMatchObject({ hubId: null, status: 'unassigned' })

    // The instance administrator settles it, and deliveries resume where they say.
    await assignChannel(db, 'telegram', stays)
    await assignNumber(db, '+15550100170', stays)
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: stays })
    expect(await deliver('signal', '+15550100170')).toEqual({ status: 'bound', hubId: stays })
    expect(await shown('telegram')).toMatchObject({ hubId: stays, status: 'assigned' })
    expect(await shownNumber('+15550100170')).toMatchObject({ hubId: stays, status: 'assigned' })
  })

  it('that was the only active hub: the next hub created receives none of its channels', async () => {
    await configure(['telegram', 'rcs'])
    const { id: only } = await makeHub()
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: only })

    const { released } = await service.purgeHub(only, noSealedRecordings)
    expect(released).toEqual({ channels: ['rcs', 'telegram'], numbers: [] })

    const { id: next, kept } = await makeHub()
    expect(kept).toBeUndefined()
    expect(await heldBy(next)).toEqual([])
    expect(await deliver('telegram')).toEqual({ status: 'unassigned' })
    expect(await deliver('rcs')).toEqual({ status: 'unassigned' })
    expect(await shown('rcs')).toMatchObject({ hubId: null, status: 'unassigned' })

    // Nor does a third hub's creation hand a released channel to the one that was alone.
    expect((await makeHub()).kept).toBeUndefined()
    expect(await heldBy(next)).toEqual([])
  })

  it('that was archived: what it kept is released, not passed on', async () => {
    await configure(['telegram'])
    const { id: only } = await makeHub()
    await service.updateHub(only, { status: 'archived' })
    const { id: next } = await makeHub()

    expect((await service.purgeHub(only, noSealedRecordings)).released).toEqual({ channels: ['telegram'], numbers: [] })
    expect(await deliver('telegram')).toEqual({ status: 'unassigned' })
    expect(await heldBy(next)).toEqual([])
  })

  it('that held nothing releases nothing, and leaves the other hub what it had', async () => {
    await configure(['telegram'])
    const { id: stays } = await makeHub()
    const { id: doomed } = await makeHub()
    expect((await service.purgeHub(doomed, noSealedRecordings)).released).toBeUndefined()
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: stays })
  })

  it("drops a number only its own provider account reached: it routed nothing of the deployment's", async () => {
    await configure(['signal'])
    const { id: doomed } = await makeHub()
    const { id: stays } = await makeHub()
    await assignChannel(db, 'signal', stays)
    await replaceDeclaredNumbers(db, doomed, ['+15550100171'], 'hub')

    expect((await service.purgeHub(doomed, noSealedRecordings)).released).toBeUndefined()
    expect(await shownNumber('+15550100171')).toBeUndefined()
    expect(await deliver('signal', '+15550100171')).toEqual({ status: 'bound', hubId: stays })
  })

  it('leaves a released number to the instance administrator alone, and a released channel to instance authority', async () => {
    await configure(['telegram'])
    const { id: doomed } = await makeHub()
    const { id: stays } = await makeHub()
    await assignNumber(db, '+15550100172', doomed)
    await service.purgeHub(doomed, noSealedRecordings)

    // A hub administrator declaring it would not make it the hub's to receive on.
    await expect(replaceDeclaredNumbers(db, stays, ['+15550100172'], 'hub')).rejects.toMatchObject({ status: 409 })
    // Nor would recording it as bought on the hub's own account.
    await expect(recordProvisionedNumber(db, stays, '+15550100172', null)).rejects.toMatchObject({ status: 409 })
    expect(await deliver('telegram', '+15550100172')).toEqual({ status: 'unassigned' })
    // Instance authority takes both, by the hub's own declarations too.
    await db.transaction((tx) => replaceDeclaredNumbers(tx, stays, ['+15550100172'], 'platform'))
    expect(await db.transaction((tx) => replaceAssignedChannels(tx, stays, ['telegram']))).toEqual(['telegram'])
    expect(await deliver('telegram', '+15550100172')).toEqual({ status: 'bound', hubId: stays })
  })
})

describe('reactivating a hub', () => {
  it('while another is the only active hub: that one keeps its implicit channels, and the change is reported', async () => {
    await configure(['telegram', 'rcs'])
    const { id: returning } = await makeHub()
    await assignChannel(db, 'telegram', returning)
    const { id: alone } = await makeHub() // `returning` keeps rcs on this creation
    await assignChannel(db, 'rcs', alone)
    await service.updateHub(returning, { status: 'archived' })
    await db.delete(channelAssignments).where(eq(channelAssignments.channel, 'rcs'))
    expect(await deliver('rcs')).toEqual({ status: 'bound', hubId: alone })
    expect((await shown('rcs'))?.status).toBe('only-hub')

    const reactivated = await service.updateHub(returning, { status: 'active' })
    expect(reactivated.assignments).toEqual({ kept: { hubId: alone, channels: ['rcs'] } })
    // rcs did not stop: it is the hub that had it now by assignment.
    expect(await deliver('rcs')).toEqual({ status: 'bound', hubId: alone })
    expect(await shown('rcs')).toMatchObject({ hubId: alone, status: 'assigned' })
    // What the returning hub held while archived is its own again.
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: returning })
    expect(await shown('telegram')).toMatchObject({ hubId: returning, status: 'assigned' })
  })

  it('with two or more hubs already active: nothing is decided for anyone', async () => {
    await configure(['telegram'])
    const { id: returning } = await makeHub()
    await makeHub()
    await makeHub()
    await service.updateHub(returning, { status: 'archived' })
    await db.delete(channelAssignments)
    expect((await service.updateHub(returning, { status: 'active' })).assignments).toBeUndefined()
    expect(await deliver('telegram')).toEqual({ status: 'unassigned' })
    expect((await shown('telegram'))?.status).toBe('unassigned')
  })
})

/** Record a hub's own channel switches, as `PUT /hubs/:hubId/onboard/channels` does. */
async function switches(hubId: string, channels: Record<string, boolean>): Promise<void> {
  await db.update(hubSettings).set({ settings: { channels } }).where(eq(hubSettings.hubId, hubId))
}

describe('a hub that has switched the channel off', () => {
  it('is listed as switched off, never as assigned, while its switches leave the channel out', async () => {
    await configure(['telegram'])
    await makeHub()
    const { id: b } = await makeHub()
    await assignChannel(db, 'telegram', b)
    // No switch recorded: the deployment-wide answer stands.
    expect(await shown('telegram')).toMatchObject({ hubId: b, status: 'assigned' })

    await switches(b, { sms: true })
    expect(await shown('telegram')).toMatchObject({ hubId: b, status: 'switched-off' })
    await switches(b, { sms: true, telegram: false })
    expect(await shown('telegram')).toMatchObject({ hubId: b, status: 'switched-off' })
    await switches(b, { telegram: true })
    expect(await shown('telegram')).toMatchObject({ hubId: b, status: 'assigned' })
  })

  it('is the only hub: listed as switched off', async () => {
    await configure(['rcs'])
    const { id: only } = await makeHub()
    await switches(only, { sms: true })
    expect(await shown('rcs')).toMatchObject({ hubId: null, status: 'switched-off' })
  })

  it('an archived or unassigned channel is listed as such, whatever any switch says', async () => {
    await configure(['telegram'])
    const { id: a } = await makeHub()
    const { id: b } = await makeHub()
    await db.delete(channelAssignments)
    await switches(a, { sms: true })
    await switches(b, { sms: true })
    expect((await shown('telegram'))?.status).toBe('unassigned')
    await assignChannel(db, 'telegram', a)
    await service.updateHub(a, { status: 'archived' })
    expect(await shown('telegram')).toMatchObject({ hubId: a, status: 'archived-hub' })
  })
})

describe("a number only its own hub's provider account reaches", () => {
  it("is listed as the hub's own account, and routes nothing the deployment delivers, until given to the hub", async () => {
    await configure(['signal', 'telegram'])
    const { id: a } = await makeHub()
    const { id: b } = await makeHub()
    await assignChannel(db, 'signal', b)
    await recordProvisionedNumber(db, a, '+15550100160', null)
    await replaceDeclaredNumbers(db, a, ['+15550100161'], 'hub')

    for (const number of ['+15550100160', '+15550100161']) {
      expect(await shownNumber(number)).toMatchObject({ hubId: a, status: 'hub-account' })
      // A message to it goes where the channel is assigned, as the list now says.
      expect(await deliver('signal', number)).toEqual({ status: 'bound', hubId: b })
    }

    // Given to its hub by the instance administrator: the deployment's, and routed.
    await assignNumber(db, '+15550100160', a)
    expect(await shownNumber('+15550100160')).toMatchObject({ hubId: a, status: 'assigned', source: 'provisioned' })
    expect(await deliver('signal', '+15550100160')).toEqual({ status: 'bound', hubId: a })

    await service.updateHub(a, { status: 'archived' })
    expect(await shownNumber('+15550100161')).toMatchObject({ hubId: a, status: 'archived-hub' })
  })
})

describe('what the instance administrator is shown', () => {
  it('lists each configured channel as assigned, the only hub, or unassigned, as delivery decides it', async () => {
    await configure(['telegram', 'rcs'])
    const { id: only } = await makeHub()
    expect((await loadChannelAssignments(db)).channels.map((c) => c.status)).toEqual(['only-hub', 'only-hub'])

    await makeHub()
    await db.delete(channelAssignments)
    await assignChannel(db, 'rcs', only)
    const listed = await loadChannelAssignments(db)
    expect(listed.channels).toEqual([
      { channel: 'telegram', identity: null, hubId: null, status: 'unassigned' },
      { channel: 'rcs', identity: null, hubId: only, status: 'assigned' },
    ])
    expect(await deliver('telegram')).toEqual({ status: 'unassigned' })
    expect(listed.activeHubIds).toHaveLength(2)
  })

  it('names a channel by what is not a secret', async () => {
    await db.update(systemSettings).set({
      messagingConfig: {
        telegram: { enabled: true, botUsername: 'hotline_bot', botToken: 'never-listed' },
        signal: { registeredNumber: '+15550100199', bridgeApiKey: 'never-listed' },
        rcs: { agentId: 'agent-7' },
      },
    }).where(eq(systemSettings.id, 1))
    const listed = await loadChannelAssignments(db)
    expect(listed.channels.map(({ channel, identity }) => [channel, identity])).toEqual([
      ['signal', '+15550100199'],
      ['telegram', 'hotline_bot'],
      ['rcs', 'agent-7'],
    ])
    expect(JSON.stringify(listed)).not.toContain('never-listed')
  })
})

/**
 * Whether a hub keeps the channels nobody assigned is decided from the set of active
 * hubs, so two changes to that set must never decide from the same reading of it
 * (#4030). Backend BDD creates and deletes hubs in parallel; before the decision was
 * serialised, a creation read a sole hub another request was deleting and failed its
 * insert on the foreign key (a 500), and hubs created together from none all read
 * "no hub yet", so none kept anything and every channel was refused.
 */
describe('concurrent hub changes', () => {
  /** A founder is made first, so what runs concurrently is only the creation. */
  async function hubToCreate() {
    const founder = await insertHubFounder(db)
    const id = `h-${crypto.randomUUID().slice(0, 12)}`
    const now = new Date().toISOString()
    return {
      id,
      create: () => service.createHubWithoutChain(
        { id, name: id, slug: id, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
        { pubkey: founder.pubkey },
      ),
    }
  }

  /** A query error with the database's own reason (drizzle puts it in `cause`). */
  const describeFailure = (e: unknown) =>
    e instanceof Error ? `${e.message}${e.cause instanceof Error ? ` <- ${e.cause.message}` : ''}` : String(e)

  const assignments = async () => (await db.select().from(channelAssignments)).sort((a, b) => a.channel.localeCompare(b.channel))

  it('hubs created together from none: exactly one keeps every unassigned channel, and it is the one created first', async () => {
    await configure(['telegram', 'rcs', 'signal'])
    const pending = await Promise.all(Array.from({ length: 6 }, hubToCreate))
    const created = await Promise.all(pending.map((p) => p.create()))

    const rows = await assignments()
    expect(rows.map((r) => r.channel)).toEqual(['rcs', 'signal', 'telegram'])
    const keepers = new Set(rows.flatMap((r) => r.hubId ?? []))
    expect(keepers.size).toBe(1)
    const [keeper] = keepers
    // The keeper is the first hub committed: the creation that made the second one
    // reported keeping for it, and no other creation reported anything.
    const reports = created.flatMap((c) => c.assignments?.kept ? [c.assignments.kept] : [])
    expect(reports.map((k) => ({ hubId: k.hubId, channels: [...k.channels].sort() })))
      .toEqual([{ hubId: keeper, channels: ['rcs', 'signal', 'telegram'] }])
    const [{ createdAt: firstCreated }] = await db.select({ createdAt: hubs.createdAt }).from(hubs).where(eq(hubs.id, keeper))
    const others = await db.select({ id: hubs.id, createdAt: hubs.createdAt }).from(hubs).where(eq(hubs.status, 'active'))
    expect(others).toHaveLength(6)
    for (const o of others) expect(o.createdAt.getTime()).toBeGreaterThanOrEqual(firstCreated.getTime())
    expect(await deliver('telegram')).toEqual({ status: 'bound', hubId: keeper })
  })

  it('creating hubs while the sole active hub is deleted never fails, and never leaves a channel to a hub that is gone', async () => {
    await configure(['telegram', 'rcs'])
    for (let round = 0; round < 20; round++) {
      await db.delete(channelAssignments)
      await db.update(hubs).set({ status: 'archived' }).where(eq(hubs.status, 'active'))
      const { id: sole } = await makeHub()
      const pending = await Promise.all(Array.from({ length: 4 }, hubToCreate))

      const settled = await Promise.allSettled([
        service.purgeHub(sole, noSealedRecordings),
        // Staggered across the deletion's transaction, so some creations read the
        // sole hub before the deletion commits and write after it.
        ...pending.map((p, i) => Bun.sleep(i * 25 + round * 3).then(p.create)),
      ])
      expect(settled.flatMap((s) => s.status === 'rejected' ? [describeFailure(s.reason)] : [])).toEqual([])

      // Whichever came first, the sole hub held the channels until it was deleted
      // (kept by a creation, or by the deletion itself), so they are released:
      // never held by the deleted hub, never handed to one of the new ones.
      expect(await assignments()).toEqual([
        { channel: 'rcs', hubId: null },
        { channel: 'telegram', hubId: null },
      ])
    }
  }, 60_000)

  it('assigning a channel to a hub while it is deleted is refused as no such hub, never a database error', async () => {
    await configure(['telegram'])
    // The hub deleted each round is not alone, so only the assignment can give it the channel.
    await makeHub()
    await makeHub()
    for (let round = 0; round < 20; round++) {
      const { id: doomed } = await makeHub()
      const settled = await Promise.allSettled([
        service.purgeHub(doomed, noSealedRecordings),
        Bun.sleep(round * 5).then(() => db.transaction((tx) => assignChannel(tx, 'telegram', doomed))),
      ])
      expect(settled[0].status).toBe('fulfilled')
      if (settled[1].status === 'rejected') expect(describeFailure(settled[1].reason)).toBe('No such hub')
      expect((await assignments()).some((r) => r.hubId === doomed)).toBe(false)
    }
  }, 60_000)
})
