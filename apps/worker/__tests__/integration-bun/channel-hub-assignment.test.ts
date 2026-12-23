/**
 * What creating and archiving a hub does to the channels and numbers deliveries are
 * bound by (#3954), and what an instance administrator is shown of them.
 *
 * MUST run under `bun test` (see admin-definition.test.ts). Requires postgres at
 * DATABASE_URL with migrations applied.
 *
 * "Exactly one hub is active" cannot be arranged on a database other suites share, so
 * every test runs inside one transaction that archives the hubs already there and is
 * rolled back at the end: nothing it does is visible outside, or left behind.
 */
import { describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import '../../db/pg-array-patch'
import type { MessagingChannelType } from '@shared/types'
import { createDatabase, type Database } from '../../db'
import { channelAssignments, hubNumbers, hubs, systemSettings } from '../../db/schema'
import type { DeliveryTarget } from '../../messaging/adapter'
import { bindDeliveryToHub } from '../../messaging/hub-binding'
import { HubService } from '../../services/hubs'
import { assignChannel, assignNumber, loadChannelAssignments } from '../../services/hub-numbers'
import { requireDatabaseUrl } from '../helpers/database-url'
import { insertHubFounder } from '../helpers/hub-founder'

const db = createDatabase(requireDatabaseUrl())

class Rollback extends Error {}

/** A delivery the hub is not named by, as a Telegram bot's or an RCS agent's. */
const SECRET_DELIVERY: DeliveryTarget = { proof: 'receiving-address' }

/** Run `body` against a deployment with no active hub and these channels configured, then undo everything. */
async function inEmptyDeployment(
  channels: MessagingChannelType[],
  body: (service: HubService, tx: Database, makeHub: () => Promise<string>) => Promise<void>,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const scoped = tx as unknown as Database
      await scoped.update(hubs).set({ status: 'archived' }).where(eq(hubs.status, 'active'))
      await scoped.delete(channelAssignments)
      const config = Object.fromEntries(channels.map((c) => [c, { enabled: true }]))
      await scoped.insert(systemSettings).values({ id: 1, messagingConfig: config }).onConflictDoUpdate({
        target: systemSettings.id,
        set: { messagingConfig: config },
      })
      const service = new HubService(scoped)
      const makeHub = async () => {
        const founder = await insertHubFounder(scoped)
        const id = `h-${crypto.randomUUID().slice(0, 12)}`
        const now = new Date().toISOString()
        await service.createHubWithoutChain(
          { id, name: id, slug: id, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
          { pubkey: founder.pubkey },
        )
        return id
      }
      await body(service, scoped, makeHub)
      throw new Rollback()
    })
  } catch (err) {
    if (!(err instanceof Rollback)) throw err
  }
}

const heldBy = async (tx: Database, hubId: string) =>
  (await tx.select().from(channelAssignments).where(eq(channelAssignments.hubId, hubId))).map((r) => r.channel).sort()

describe('creating a hub', () => {
  it('the first hub keeps the channels nobody assigned, so the second hub does not stop them', async () => {
    await inEmptyDeployment(['telegram', 'rcs', 'signal'], async (service, tx, makeHub) => {
      const first = await makeHub()
      // Alone, it takes everything unassigned.
      expect(await bindDeliveryToHub({ hubs: service }, first, 'telegram', SECRET_DELIVERY)).toBe('bound')

      const second = await makeHub()
      expect(await heldBy(tx, first)).toEqual(['rcs', 'signal', 'telegram'])
      expect(await heldBy(tx, second)).toEqual([])
      // The same delivery, with a second hub active: still the first hub's, the second's is refused.
      expect(await bindDeliveryToHub({ hubs: service }, first, 'telegram', SECRET_DELIVERY)).toBe('bound')
      expect(await bindDeliveryToHub({ hubs: service }, second, 'telegram', SECRET_DELIVERY)).toBe('other-hub')
    })
  })

  it('reports what the first hub kept, and only when something was kept', async () => {
    await inEmptyDeployment(['telegram', 'rcs'], async (service, tx, makeHub) => {
      const first = await makeHub()
      await assignChannel(tx, 'rcs', first)
      const founder = await insertHubFounder(tx)
      const id = `h-${crypto.randomUUID().slice(0, 12)}`
      const now = new Date().toISOString()
      const created = await service.createHubWithoutChain(
        { id, name: id, slug: id, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
        { pubkey: founder.pubkey },
      )
      expect(created.assignments).toEqual({ kept: { hubId: first, channels: ['telegram'] } })

      // A third hub: more than one is already active, so nothing is decided for it.
      const third = await service.createHubWithoutChain(
        { id: `${id}x`, name: id, slug: `${id}x`, status: 'active', timezone: 'UTC', createdBy: founder.pubkey, createdAt: now, updatedAt: now },
        { pubkey: founder.pubkey },
      )
      expect(third.assignments).toBeUndefined()
    })
  })

  it('assigns nothing when no channel is configured, or every configured channel already has a hub', async () => {
    await inEmptyDeployment([], async (_service, tx, makeHub) => {
      const first = await makeHub()
      await makeHub()
      expect(await heldBy(tx, first)).toEqual([])
    })
    await inEmptyDeployment(['telegram'], async (_service, tx, makeHub) => {
      const first = await makeHub()
      await assignChannel(tx, 'telegram', first)
      const second = await makeHub()
      expect(await heldBy(tx, first)).toEqual(['telegram'])
      expect(await heldBy(tx, second)).toEqual([])
    })
  })
})

describe('archiving a hub', () => {
  it('releases its channels and numbers and reports them', async () => {
    await inEmptyDeployment(['telegram', 'signal'], async (service, tx, makeHub) => {
      const doomed = await makeHub()
      await makeHub() // the first hub keeps signal and telegram on its creation
      await assignNumber(tx, '+15550100123', doomed)

      const archived = await service.updateHub(doomed, { status: 'archived' })
      expect(archived.assignments).toEqual({ released: { hubId: doomed, channels: ['signal', 'telegram'], numbers: ['+15550100123'] } })
      expect(await heldBy(tx, doomed)).toEqual([])
      expect(await tx.select().from(hubNumbers).where(eq(hubNumbers.hubId, doomed))).toEqual([])
    })
  })

  it('reports nothing when the hub held nothing, and again nothing when it is archived twice', async () => {
    await inEmptyDeployment([], async (service, _tx, makeHub) => {
      const hub = await makeHub()
      expect((await service.updateHub(hub, { status: 'archived' })).assignments).toBeUndefined()
      expect((await service.updateHub(hub, { status: 'archived' })).assignments).toBeUndefined()
    })
  })

  it('frees a number for the next hub, and refuses to give an archived hub another', async () => {
    await inEmptyDeployment([], async (service, tx, makeHub) => {
      const doomed = await makeHub()
      const next = await makeHub()
      await assignNumber(tx, '+15550100124', doomed)
      await service.updateHub(doomed, { status: 'archived' })
      await assignNumber(tx, '+15550100124', next)
      expect((await tx.select().from(hubNumbers).where(eq(hubNumbers.hubId, next))).map((r) => r.number)).toEqual(['+15550100124'])

      await expect(service.updateHub(doomed, { phoneNumbers: ['+15550100125'] })).rejects.toMatchObject({ status: 409 })
    })
  })

  it('leaves the channel refused, not handed over, while two or more hubs remain', async () => {
    await inEmptyDeployment(['telegram'], async (service, tx, makeHub) => {
      const doomed = await makeHub()
      const stays = await makeHub()
      const alsoStays = await makeHub()
      await assignChannel(tx, 'telegram', doomed)
      await service.updateHub(doomed, { status: 'archived' })

      const target = SECRET_DELIVERY
      expect(await bindDeliveryToHub({ hubs: service }, stays, 'telegram', target)).toBe('unassigned')
      expect(await bindDeliveryToHub({ hubs: service }, alsoStays, 'telegram', target)).toBe('unassigned')
      expect(await bindDeliveryToHub({ hubs: service }, doomed, 'telegram', target)).toBe('other-hub')

      // The instance administrator is shown it as unassigned, then settles it.
      expect((await loadChannelAssignments(tx)).channels).toEqual([{ channel: 'telegram', identity: null, hubId: null, status: 'unassigned' }])
      await assignChannel(tx, 'telegram', stays)
      expect(await bindDeliveryToHub({ hubs: service }, stays, 'telegram', target)).toBe('bound')
      expect(await bindDeliveryToHub({ hubs: service }, alsoStays, 'telegram', target)).toBe('other-hub')
    })
  })
})

describe('what the instance administrator is shown', () => {
  it('lists each configured channel as assigned, the only hub, or unassigned', async () => {
    await inEmptyDeployment(['telegram', 'rcs'], async (_service, tx, makeHub) => {
      const only = await makeHub()
      expect((await loadChannelAssignments(tx)).channels.map((c) => c.status)).toEqual(['only-hub', 'only-hub'])

      await makeHub()
      await tx.delete(channelAssignments)
      await assignChannel(tx, 'rcs', only)
      const listed = await loadChannelAssignments(tx)
      expect(listed.channels).toEqual([
        { channel: 'telegram', identity: null, hubId: null, status: 'unassigned' },
        { channel: 'rcs', identity: null, hubId: only, status: 'assigned' },
      ])
      expect(listed.activeHubIds).toHaveLength(2)
    })
  })

  it('names a channel by what is not a secret', async () => {
    await inEmptyDeployment([], async (_service, tx) => {
      await tx.update(systemSettings).set({
        messagingConfig: {
          telegram: { enabled: true, botUsername: 'hotline_bot', botToken: 'never-listed' },
          signal: { registeredNumber: '+15550100199', bridgeApiKey: 'never-listed' },
          rcs: { agentId: 'agent-7' },
        },
      }).where(eq(systemSettings.id, 1))
      const listed = await loadChannelAssignments(tx)
      expect(listed.channels.map(({ channel, identity }) => [channel, identity])).toEqual([
        ['signal', '+15550100199'],
        ['telegram', 'hotline_bot'],
        ['rcs', 'agent-7'],
      ])
      expect(JSON.stringify(listed)).not.toContain('never-listed')
    })
  })

  it('refuses to give a channel to an archived hub, and gives a number only to an active one', async () => {
    await inEmptyDeployment(['telegram'], async (service, tx, makeHub) => {
      const gone = await makeHub()
      await makeHub()
      await service.updateHub(gone, { status: 'archived' })
      await expect(assignChannel(tx, 'telegram', gone)).rejects.toMatchObject({ status: 409 })
      await expect(assignNumber(tx, '+15550100130', gone)).rejects.toMatchObject({ status: 409 })
      await expect(assignChannel(tx, 'telegram', 'no-such-hub')).rejects.toMatchObject({ status: 404 })
    })
  })
})
