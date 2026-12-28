import { and, asc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm'
import type {
  AssignedNumber,
  ChannelAssignmentStatus,
  ChannelAssignmentsResponse,
  ChannelIdentity,
  HubKeptChannels,
} from '@protocol/schemas/provider-setup'
import type { MessagingChannelType } from '@shared/types'
import type { Database } from '../db'
import { channelAssignments, hubNumbers, hubSettings, hubs, systemSettings, type HubNumberScope, type HubNumberSource } from '../db/schema'
import { isDuplicateKeyError } from '../lib/db-errors'
import { normalizeE164 } from '../lib/phone-number'
import { hubChannelSwitchedOn } from './messaging-config'
import { ServiceError } from './service-error'

/** What a query or write needs: a `Database` or an open transaction on it. */
type Executor = Pick<Database, 'select' | 'insert' | 'update' | 'delete' | 'execute'>

export interface HubNumber {
  id: string
  hubId: string
  /** E.164. */
  number: string
  source: HubNumberSource
  /** Who vouched for it — see `hub_numbers.scope`. */
  scope: HubNumberScope
  providerConfigId: string | null
}

/**
 * Who instance authority's row says a channel or a number belongs to. A null
 * `hubId` is a released one: the hub that held it was deleted, and no hub takes it
 * until an instance administrator says which ({@link releaseHubHoldings}). No
 * row at all is different: nobody has said anything.
 */
export interface Holding {
  hubId: string | null
}

function fromRow(row: typeof hubNumbers.$inferSelect, hubId: string): HubNumber {
  return {
    id: row.id,
    hubId,
    number: row.number,
    source: row.source as HubNumberSource,
    scope: row.scope as HubNumberScope,
    providerConfigId: row.providerConfigId,
  }
}

/**
 * Read a number an operator or a provider hands over and return its E.164 form,
 * or refuse with a 400 naming it. The declaring endpoints use this so a typo is
 * an error at entry, not a hotline that silently routes nowhere.
 */
export function requireE164(raw: string): string {
  const number = normalizeE164(raw)
  if (!number) {
    throw new ServiceError(
      400,
      `"${raw}" is not a telephone number this server can read. Enter it in E.164 form (+15551234567), or set DEFAULT_PHONE_COUNTRY to accept national formats.`,
    )
  }
  return number
}

function numberTakenError(): ServiceError {
  return new ServiceError(409, 'That number already belongs to another hub')
}

function numberReleasedError(): ServiceError {
  return new ServiceError(409, 'That number belonged to a deleted hub. An instance administrator must give it to a hub.')
}

/**
 * The numbers a hub answers on, oldest first. The first is the hub's primary
 * number (`Hub.phoneNumber`).
 */
export async function loadHubNumbers(db: Executor, hubIds: readonly string[]): Promise<Map<string, HubNumber[]>> {
  const byHub = new Map<string, HubNumber[]>()
  if (hubIds.length === 0) return byHub
  const rows = await db
    .select()
    .from(hubNumbers)
    .where(inArray(hubNumbers.hubId, [...hubIds]))
    .orderBy(asc(hubNumbers.createdAt), asc(hubNumbers.number))
  for (const row of rows) {
    const { hubId } = row
    if (hubId === null) continue // never: a released number matches no hub id
    const list = byHub.get(hubId) ?? []
    list.push(fromRow(row, hubId))
    byHub.set(hubId, list)
  }
  return byHub
}

/** Can a writer with `scope` authority remove or replace this row? Hub authority cannot touch what instance authority set. */
function mayReplace(scope: HubNumberScope, row: Pick<HubNumber, 'source' | 'scope'>): boolean {
  return row.source === 'declared' && (scope === 'platform' || row.scope === 'hub')
}

/**
 * Make `number` one of the hub's, with `scope` authority behind it.
 *
 * Already the hub's: kept, and raised to `platform` when instance authority
 * vouches for it now. Another hub's: a 409 — one dialled number routes to one
 * hub — unless instance authority is claiming a number that only another hub's
 * own administrator declared, which it outranks (otherwise a hub administrator
 * could squat an instance's number and block its rightful hub from ever
 * declaring it). A provisioned number is never taken: it was bought. A number
 * released by a deleted hub is instance authority's alone to give.
 */
async function claim(
  db: Executor,
  hubId: string,
  number: string,
  scope: HubNumberScope,
  createdAt?: Date,
): Promise<void> {
  const [held] = await db.select().from(hubNumbers).where(eq(hubNumbers.number, number)).limit(1)
  if (held) {
    if (held.hubId === hubId) {
      if (scope === 'platform' && held.scope === 'hub') {
        await db.update(hubNumbers).set({ scope: 'platform' }).where(eq(hubNumbers.id, held.id))
      }
      return
    }
    if (scope === 'platform' && (held.hubId === null || (held.source === 'declared' && held.scope === 'hub'))) {
      await db.delete(hubNumbers).where(eq(hubNumbers.id, held.id))
    } else {
      throw held.hubId === null ? numberReleasedError() : numberTakenError()
    }
  }
  await insertOne(db, hubId, number, 'declared', scope, null, createdAt)
}

/**
 * Make `numbers` the whole set of numbers an operator has declared for a hub:
 * absent ones are added, ones no longer listed are removed. Numbers bought
 * through a provider (`source = 'provisioned'`) are never touched — an operator
 * editing their DID list does not release a number they paid for. Nor can a
 * `hub`-scope writer remove a number instance authority set.
 *
 * A number already held by another hub is a 409 (see {@link claim}).
 */
export async function replaceDeclaredNumbers(
  db: Executor,
  hubId: string,
  numbers: readonly string[],
  scope: HubNumberScope,
): Promise<HubNumber[]> {
  const wanted = [...new Set(numbers.map(requireE164))]
  const wantedSet = new Set(wanted)
  const current = (await loadHubNumbers(db, [hubId])).get(hubId) ?? []

  const stale = current.filter((n) => mayReplace(scope, n) && !wantedSet.has(n.number))
  if (stale.length > 0) {
    await db.delete(hubNumbers).where(inArray(hubNumbers.id, stale.map((n) => n.id)))
  }

  // One transaction stamps every row with the same `now()`, so the order the
  // operator listed them in is written into `created_at` explicitly.
  const base = Date.now()
  let offset = 0
  for (const number of wanted) {
    await claim(db, hubId, number, scope, new Date(base + offset++))
  }
  return (await loadHubNumbers(db, [hubId])).get(hubId) ?? []
}

/**
 * Replace the hub's primary declared number with `primary`, leaving every other
 * number alone. This is what the single-number `phoneNumber` field of the hub
 * forms means: "this is the hotline number", not "these are all of them" — a
 * client that shows one number must not, by saving an unrelated edit, drop the
 * hub's other DIDs. An empty value removes the primary. A number the hub
 * already holds is a no-op.
 *
 * The replacement takes the replaced row's `created_at`, so it keeps its place
 * in the order `loadHubNumbers` returns.
 */
export async function setPrimaryDeclaredNumber(
  db: Executor,
  hubId: string,
  primary: string,
  scope: HubNumberScope,
): Promise<HubNumber[]> {
  const all = (await loadHubNumbers(db, [hubId])).get(hubId) ?? []
  const replaceable = all.find((n) => mayReplace(scope, n))
  const wanted = primary.trim() === '' ? null : requireE164(primary)

  if (wanted !== null && all.some((n) => n.number === wanted)) {
    await claim(db, hubId, wanted, scope)
    return (await loadHubNumbers(db, [hubId])).get(hubId) ?? []
  }
  if (replaceable) {
    const [row] = await db.select().from(hubNumbers).where(eq(hubNumbers.id, replaceable.id)).limit(1)
    await db.delete(hubNumbers).where(eq(hubNumbers.id, replaceable.id))
    if (wanted !== null) await claim(db, hubId, wanted, scope, row?.createdAt)
  } else if (wanted !== null) {
    await claim(db, hubId, wanted, scope)
  }
  return (await loadHubNumbers(db, [hubId])).get(hubId) ?? []
}

async function insertOne(
  db: Executor,
  hubId: string,
  number: string,
  source: HubNumberSource,
  scope: HubNumberScope,
  providerConfigId: string | null,
  createdAt?: Date,
): Promise<void> {
  try {
    await db.insert(hubNumbers).values({ id: crypto.randomUUID(), hubId, number, source, scope, providerConfigId, createdAt })
  } catch (err) {
    if (isDuplicateKeyError(err)) throw numberTakenError()
    throw err
  }
}

/**
 * Record a number bought through a provider's number API for a hub. It reaches
 * the instance through that hub's own provider account, so it carries `hub`
 * scope. Idempotent for the hub that already holds it (a retried provision); a
 * number held by a different hub is a 409.
 */
export async function recordProvisionedNumber(
  db: Executor,
  hubId: string,
  rawNumber: string,
  providerConfigId: string | null,
): Promise<void> {
  const number = requireE164(rawNumber)
  const [existing] = await db.select().from(hubNumbers).where(eq(hubNumbers.number, number)).limit(1)
  if (existing) {
    if (existing.hubId === hubId) return
    if (existing.hubId !== null) throw numberTakenError()
    // Released by a deleted hub, and since bought again on this hub's own account.
    await db.delete(hubNumbers).where(eq(hubNumbers.id, existing.id))
  }
  await insertOne(db, hubId, number, 'provisioned', 'hub', providerConfigId)
}

/**
 * Who a dialled number resolves to, or null when it resolves by no row. `rawNumber`
 * is normalised first. A released number resolves to no hub (`hubId` null). A `hub`-scope number resolves only for a call delivered
 * through that hub's own provider account (`deliveredByHub`): a call the
 * platform account delivered can reach only numbers instance authority set.
 */
export async function findRoutableNumber(
  db: Executor,
  rawNumber: string,
  deliveredByHub: string | undefined,
): Promise<Holding | null> {
  const number = normalizeE164(rawNumber)
  if (!number) return null
  const [row] = await db.select().from(hubNumbers).where(eq(hubNumbers.number, number)).limit(1)
  if (!row) return null
  if (row.scope === 'hub' && row.hubId !== deliveredByHub) return null
  return { hubId: row.hubId }
}

/** What instance authority's assignment of `channel` says, or null when there is none. */
export async function findChannelHolding(db: Executor, channel: MessagingChannelType): Promise<Holding | null> {
  const [row] = await db.select().from(channelAssignments).where(eq(channelAssignments.channel, channel)).limit(1)
  return row ? { hubId: row.hubId } : null
}

/** The channels assigned to a hub. */
export async function loadAssignedChannels(db: Executor, hubId: string): Promise<MessagingChannelType[]> {
  const rows = await db
    .select()
    .from(channelAssignments)
    .where(eq(channelAssignments.hubId, hubId))
    .orderBy(asc(channelAssignments.channel))
  return rows.map((r) => r.channel)
}

/**
 * Make `channels` the whole set assigned to a hub. A channel another hub holds is
 * a 409, as for a number, and an archived hub can be given none (`assignChannel`):
 * run this in a transaction so a refusal changes nothing. Instance authority only;
 * the caller checks it.
 */
export async function replaceAssignedChannels(
  db: Executor,
  hubId: string,
  channels: readonly MessagingChannelType[],
): Promise<MessagingChannelType[]> {
  const own = eq(channelAssignments.hubId, hubId)
  await db.delete(channelAssignments)
    .where(channels.length > 0 ? and(own, notInArray(channelAssignments.channel, [...channels])) : own)
  for (const channel of channels) await assignChannel(db, channel, hubId, { takeOver: false })
  return loadAssignedChannels(db, hubId)
}

/** The channels the messaging settings can configure, in the order a client lists them. */
const MESSAGING_CHANNELS: readonly MessagingChannelType[] = ['sms', 'whatsapp', 'signal', 'telegram', 'rcs']

function channelRecord(stored: unknown, channel: MessagingChannelType): Record<string, unknown> | null {
  if (typeof stored !== 'object' || stored === null) return null
  const entry = (stored as Record<string, unknown>)[channel]
  return typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null
}

/** What tells one configured channel from another: never a credential. */
function identityOf(channel: MessagingChannelType, entry: Record<string, unknown>): string | null {
  const field = { sms: null, whatsapp: 'phoneNumberId', signal: 'registeredNumber', telegram: 'botUsername', rcs: 'agentId' }[channel]
  const value = field ? entry[field] : null
  return typeof value === 'string' && value !== '' ? value : null
}

/** The channels the stored messaging settings configure, with what identifies each. */
export function configuredChannels(stored: unknown): Array<Pick<ChannelIdentity, 'channel' | 'identity'>> {
  return MESSAGING_CHANNELS.flatMap((channel) => {
    const entry = channelRecord(stored, channel)
    return entry ? [{ channel, identity: identityOf(channel, entry) }] : []
  })
}

/** The hubs that can take a delivery. */
export async function loadActiveHubIds(db: Executor): Promise<string[]> {
  const rows = await db.select({ id: hubs.id }).from(hubs).where(eq(hubs.status, 'active')).orderBy(asc(hubs.createdAt), asc(hubs.id))
  return rows.map((r) => r.id)
}

/**
 * Whose deliveries on a channel or to a number are, from what instance authority
 * holds for it (`held`, null when nothing) and the active hubs. This is the one
 * rule: `messaging/hub-binding.ts` delivers by it and the instance administrator is
 * shown it, so the screen never says a channel works while its deliveries are
 * refused. A hub that is archived keeps what it held, a deleted one releases it,
 * and neither is handed to another hub; with nothing held, the only active hub
 * takes it.
 */
export type DeliveryBinding = Extract<ChannelAssignmentStatus, 'assigned' | 'only-hub' | 'archived-hub' | 'unassigned'>

export function deliveryStatus(held: Holding | null, activeHubIds: readonly string[]): DeliveryBinding {
  if (held === null) return activeHubIds.length === 1 ? 'only-hub' : 'unassigned'
  if (held.hubId === null) return 'unassigned'
  return activeHubIds.includes(held.hubId) ? 'assigned' : 'archived-hub'
}

/**
 * Every configured channel and how its deliveries are bound, and every number a
 * hub holds, for the instance administrator. It applies every rule a delivery
 * meets before it reaches a hub, so nothing is listed as reaching a hub that
 * refuses it:
 * - whose it is (`deliveryStatus`, as `messaging/hub-binding.ts` decides);
 * - for a channel, the switch of the hub it reaches (`hubChannelSwitchedOn`, as the
 *   webhook's `refuseIfChannelDisabled` decides): `switched-off`;
 * - for a number, routing's scope rule (`findRoutableNumber` with no delivering hub,
 *   as `getMessagingAssignment` reads it): a `hub`-scope number routes nothing the
 *   deployment's account delivers, `hub-account`.
 */
export async function loadChannelAssignments(db: Executor): Promise<ChannelAssignmentsResponse> {
  const [settings] = await db.select({ messagingConfig: systemSettings.messagingConfig }).from(systemSettings).limit(1)
  const activeHubIds = await loadActiveHubIds(db)
  const assigned = new Map((await db.select().from(channelAssignments)).map((r) => [r.channel, r]))
  const switches = new Map(
    activeHubIds.length === 0
      ? []
      : (await db.select().from(hubSettings).where(inArray(hubSettings.hubId, activeHubIds)))
        .map((r) => [r.hubId, (r.settings as Record<string, unknown> | null)?.channels]),
  )
  const channels = configuredChannels(settings?.messagingConfig).map(({ channel, identity }): ChannelIdentity => {
    const held = assigned.get(channel) ?? null
    const hubId = held?.hubId ?? null
    const bound = deliveryStatus(held, activeHubIds)
    // The hub its deliveries reach, when they reach one.
    const reaches = bound === 'assigned' ? hubId : bound === 'only-hub' ? activeHubIds[0] : null
    const status = reaches && !hubChannelSwitchedOn(switches.get(reaches), channel) ? 'switched-off' : bound
    return { channel, identity, hubId, status }
  })
  const numberRows = await db.select().from(hubNumbers).orderBy(asc(hubNumbers.createdAt), asc(hubNumbers.number))
  return {
    channels,
    numbers: numberRows.map((r): AssignedNumber => {
      const bound = deliveryStatus(r, activeHubIds)
      return {
        number: r.number,
        hubId: r.hubId,
        source: r.source as HubNumberSource,
        status: bound === 'assigned' && r.scope === 'hub' ? 'hub-account' : bound,
      }
    }),
    activeHubIds,
  }
}

/**
 * Refuse a hub that does not exist or is not active, and hold it so until the
 * caller's transaction ends: the row is read `FOR SHARE`, so a deletion or an
 * archive of it waits for what the caller writes for it, and one already under way
 * is waited for and then seen (404 or 409) — never a write for a hub that is gone,
 * failing on the foreign key as a 500 (#4030). Call it inside the transaction that
 * writes for the hub.
 */
async function requireActiveHub(db: Executor, hubId: string): Promise<void> {
  const [row] = await db.select({ status: hubs.status }).from(hubs).where(eq(hubs.id, hubId)).for('share').limit(1)
  if (!row) throw new ServiceError(404, 'No such hub')
  if (row.status !== 'active') throw new ServiceError(409, 'An archived hub cannot be given a channel or a number')
}

/**
 * Give `channel` to `hubId`, or release it (`hubId` null). Whichever hub held it
 * loses it, archived or not, unless `takeOver` is false: then a channel another
 * hub holds is a 409. Only an active hub can be given one. Instance authority
 * only; the caller checks it.
 */
export async function assignChannel(
  db: Executor,
  channel: MessagingChannelType,
  hubId: string | null,
  { takeOver = true }: { takeOver?: boolean } = {},
): Promise<void> {
  if (hubId === null) {
    await db.delete(channelAssignments).where(eq(channelAssignments.channel, channel))
    return
  }
  await requireActiveHub(db, hubId)
  // Without `takeOver`, only a released channel's row is taken: it is held by no hub.
  await db.insert(channelAssignments).values({ channel, hubId }).onConflictDoUpdate({
    target: channelAssignments.channel,
    set: { hubId },
    setWhere: takeOver ? undefined : isNull(channelAssignments.hubId),
  })
  if (!takeOver && (await findChannelHolding(db, channel))?.hubId !== hubId) {
    throw new ServiceError(409, `The ${channel} channel is already assigned to another hub`)
  }
}

/**
 * Give a receiving number to `hubId` with instance authority, taking it from a
 * hub that only declared it, or release it (`hubId` null). A number bought
 * through a provider stays with the hub that bought it: 409.
 */
export async function assignNumber(db: Executor, rawNumber: string, hubId: string | null): Promise<void> {
  const number = requireE164(rawNumber)
  const [held] = await db.select().from(hubNumbers).where(eq(hubNumbers.number, number)).limit(1)
  if (held && hubId !== null && held.hubId === hubId) {
    await claim(db, hubId, number, 'platform')
    return
  }
  if (held) {
    if (held.hubId !== null && held.source !== 'declared') throw new ServiceError(409, 'That number was bought through a provider for another hub')
    await db.delete(hubNumbers).where(eq(hubNumbers.id, held.id))
  }
  if (hubId === null) return
  await requireActiveHub(db, hubId)
  await insertOne(db, hubId, number, 'declared', 'platform', null)
}

/**
 * Serialise every change to the set of active hubs, until the caller's transaction
 * ends (#4030). Whether a hub keeps the channels nobody assigned is decided from
 * that set ({@link keepChannelsForSoleHub}), so the decision and the change it is
 * made for must be one step: two creations that both read "no active hub" would
 * both keep nothing, and a creation that read a sole hub another transaction was
 * deleting would write for a hub that is gone. Taken first in the transaction,
 * before any row lock, by every write that adds a hub to the set, removes one, or
 * deletes a hub. Under READ COMMITTED each statement after it sees what the
 * previous holder committed.
 */
export async function lockActiveHubSet(db: Executor): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext('hubs:active-set'))`)
}

/**
 * Make the one active hub's implicit channels its own, before the set of active
 * hubs changes. With one active hub and nothing assigned, every configured channel
 * reaches that hub (`only-hub`). Run it in the same transaction, before:
 * - a second hub becomes active (created, or reactivated): the channels would
 *   otherwise be refused until assigned;
 * - that one hub is archived: the channels would otherwise pass, with nobody
 *   choosing it, to whichever hub is next the only active one, and its contacts'
 *   messages would be sealed to that hub's readers. Kept, they stay with the
 *   archived hub (`archived-hub`) until reassigned or the hub is reactivated.
 * It takes {@link lockActiveHubSet} itself, so the set it reads cannot change
 * before the caller's change commits; call it first in the transaction.
 * Returns what was assigned, or null when nothing was (not exactly one hub is
 * active, or every configured channel already has a hub).
 */
export async function keepChannelsForSoleHub(db: Executor): Promise<HubKeptChannels | null> {
  await lockActiveHubSet(db)
  const active = await loadActiveHubIds(db)
  if (active.length !== 1) return null
  const [hubId] = active
  const [settings] = await db.select({ messagingConfig: systemSettings.messagingConfig }).from(systemSettings).limit(1)
  const held = new Set((await db.select().from(channelAssignments)).map((r) => r.channel))
  const channels = configuredChannels(settings?.messagingConfig).map((c) => c.channel).filter((c) => !held.has(c))
  if (channels.length === 0) return null
  await db.insert(channelAssignments).values(channels.map((channel) => ({ channel, hubId }))).onConflictDoNothing()
  return { hubId, channels }
}

/** What a deleted hub released: held by no hub, refused until assigned. */
export interface ReleasedHoldings {
  channels: MessagingChannelType[]
  numbers: string[]
}

/**
 * Release what a hub holds, before it is deleted (#4013): its channels, and the
 * numbers instance authority gave it, stay as rows held by no hub, so none of them
 * passes to another hub by default. A number only the hub's own provider account
 * reached (`hub` scope) is removed: it never routed what the deployment delivers,
 * and the account goes with the hub. Returns what was released, or null when
 * nothing was. Run it in the deletion's transaction.
 */
export async function releaseHubHoldings(db: Executor, hubId: string): Promise<ReleasedHoldings | null> {
  const channels = await db.update(channelAssignments).set({ hubId: null })
    .where(eq(channelAssignments.hubId, hubId))
    .returning({ channel: channelAssignments.channel })
  await db.delete(hubNumbers).where(and(eq(hubNumbers.hubId, hubId), eq(hubNumbers.scope, 'hub')))
  const numbers = await db.update(hubNumbers).set({ hubId: null })
    .where(eq(hubNumbers.hubId, hubId))
    .returning({ number: hubNumbers.number })
  if (channels.length === 0 && numbers.length === 0) return null
  return { channels: channels.map((r) => r.channel).sort(), numbers: numbers.map((r) => r.number).sort() }
}
