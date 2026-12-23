import { and, asc, eq, inArray, notInArray } from 'drizzle-orm'
import type { ChannelIdentity } from '@protocol/schemas/provider-setup'
import type { MessagingChannelType } from '@shared/types'
import type { Database } from '../db'
import { channelAssignments, hubNumbers, hubs, systemSettings, type HubNumberScope, type HubNumberSource } from '../db/schema'
import { isDuplicateKeyError } from '../lib/db-errors'
import { normalizeE164 } from '../lib/phone-number'
import { ServiceError } from './service-error'

/** What a query or write needs: a `Database` or an open transaction on it. */
type Executor = Pick<Database, 'select' | 'insert' | 'update' | 'delete'>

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

function fromRow(row: typeof hubNumbers.$inferSelect): HubNumber {
  return {
    id: row.id,
    hubId: row.hubId,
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
    const list = byHub.get(row.hubId) ?? []
    list.push(fromRow(row))
    byHub.set(row.hubId, list)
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
 * declaring it). A provisioned number is never taken: it was bought.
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
    if (scope === 'platform' && held.source === 'declared' && held.scope === 'hub') {
      await db.delete(hubNumbers).where(eq(hubNumbers.id, held.id))
    } else {
      throw numberTakenError()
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
    if (existing.hubId !== hubId) throw numberTakenError()
    return
  }
  await insertOne(db, hubId, number, 'provisioned', 'hub', providerConfigId)
}

/**
 * The number row a dialled number resolves to, or null. `rawNumber` is
 * normalised first. A `hub`-scope number resolves only for a call delivered
 * through that hub's own provider account (`deliveredByHub`): a call the
 * platform account delivered can reach only numbers instance authority set.
 */
export async function findRoutableNumber(
  db: Executor,
  rawNumber: string,
  deliveredByHub: string | undefined,
): Promise<HubNumber | null> {
  const number = normalizeE164(rawNumber)
  if (!number) return null
  const [row] = await db.select().from(hubNumbers).where(eq(hubNumbers.number, number)).limit(1)
  if (!row) return null
  if (row.scope === 'hub' && row.hubId !== deliveredByHub) return null
  return fromRow(row)
}

/** The hub instance authority assigned `channel` to, if any. */
export async function findAssignedHub(db: Executor, channel: MessagingChannelType): Promise<string | null> {
  const [row] = await db.select().from(channelAssignments).where(eq(channelAssignments.channel, channel)).limit(1)
  return row?.hubId ?? null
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
 * a 409, as for a number: run this in a transaction so a refusal changes nothing.
 * Instance authority only; the caller checks it.
 */
export async function replaceAssignedChannels(
  db: Executor,
  hubId: string,
  channels: readonly MessagingChannelType[],
): Promise<MessagingChannelType[]> {
  const own = eq(channelAssignments.hubId, hubId)
  await db.delete(channelAssignments)
    .where(channels.length > 0 ? and(own, notInArray(channelAssignments.channel, [...channels])) : own)
  for (const channel of channels) {
    await db.insert(channelAssignments).values({ channel, hubId }).onConflictDoNothing()
    if (await findAssignedHub(db, channel) !== hubId) {
      throw new ServiceError(409, `The ${channel} channel is already assigned to another hub`)
    }
  }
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
 * Every configured channel and how its deliveries are bound, and every number a
 * hub holds, for the instance administrator. The status is what
 * `messaging/hub-binding.ts` decides, stated once for the app to show.
 */
export async function loadChannelAssignments(db: Executor): Promise<{
  channels: ChannelIdentity[]
  numbers: Array<{ number: string; hubId: string; source: HubNumberSource }>
  activeHubIds: string[]
}> {
  const [settings] = await db.select({ messagingConfig: systemSettings.messagingConfig }).from(systemSettings).limit(1)
  const activeHubIds = await loadActiveHubIds(db)
  const assigned = new Map((await db.select().from(channelAssignments)).map((r) => [r.channel, r.hubId]))
  const channels = configuredChannels(settings?.messagingConfig).map(({ channel, identity }): ChannelIdentity => {
    // As `bindDeliveryToHub` reads it: a hub that is no longer active can take nothing,
    // and a channel still held by one is refused, not handed to the hub that remains.
    const owner = assigned.get(channel)
    if (owner === undefined) return { channel, identity, hubId: null, status: activeHubIds.length === 1 ? 'only-hub' : 'unassigned' }
    return activeHubIds.includes(owner)
      ? { channel, identity, hubId: owner, status: 'assigned' }
      : { channel, identity, hubId: null, status: 'unassigned' }
  })
  const numberRows = await db.select().from(hubNumbers).orderBy(asc(hubNumbers.createdAt), asc(hubNumbers.number))
  return {
    channels,
    numbers: numberRows.map((r) => ({ number: r.number, hubId: r.hubId, source: r.source as HubNumberSource })),
    activeHubIds,
  }
}

async function requireActiveHub(db: Executor, hubId: string): Promise<void> {
  const [row] = await db.select({ status: hubs.status }).from(hubs).where(eq(hubs.id, hubId)).limit(1)
  if (!row) throw new ServiceError(404, 'No such hub')
  if (row.status !== 'active') throw new ServiceError(409, 'An archived hub cannot be given a channel or a number')
}

/**
 * Give `channel` to `hubId`, taking it from whichever hub held it, or release it
 * (`hubId` null). Instance authority only; the caller checks it.
 */
export async function assignChannel(db: Executor, channel: MessagingChannelType, hubId: string | null): Promise<void> {
  if (hubId === null) {
    await db.delete(channelAssignments).where(eq(channelAssignments.channel, channel))
    return
  }
  await requireActiveHub(db, hubId)
  await db.insert(channelAssignments).values({ channel, hubId }).onConflictDoUpdate({
    target: channelAssignments.channel,
    set: { hubId },
  })
}

/**
 * Give a receiving number to `hubId` with instance authority, taking it from a
 * hub that only declared it, or release it (`hubId` null). A number bought
 * through a provider stays with the hub that bought it: 409.
 */
export async function assignNumber(db: Executor, rawNumber: string, hubId: string | null): Promise<void> {
  const number = requireE164(rawNumber)
  const [held] = await db.select().from(hubNumbers).where(eq(hubNumbers.number, number)).limit(1)
  if (held && held.hubId === hubId) {
    await claim(db, held.hubId, number, 'platform')
    return
  }
  if (held) {
    if (held.source !== 'declared') throw new ServiceError(409, 'That number was bought through a provider for another hub')
    await db.delete(hubNumbers).where(eq(hubNumbers.id, held.id))
  }
  if (hubId === null) return
  await requireActiveHub(db, hubId)
  await insertOne(db, hubId, number, 'declared', 'platform', null)
}

/**
 * What `hubId` held that deliveries were bound by: its channels and every number
 * it answers on. Archiving a hub releases them, because a number it kept would
 * block the number's next hub and a channel it kept would be bound to a hub that
 * can take nothing. Returns what was released.
 */
export async function releaseHubAssignments(
  db: Executor,
  hubId: string,
): Promise<{ hubId: string; channels: MessagingChannelType[]; numbers: string[] }> {
  const channels = await loadAssignedChannels(db, hubId)
  const numbers = ((await loadHubNumbers(db, [hubId])).get(hubId) ?? []).map((n) => n.number)
  await db.delete(channelAssignments).where(eq(channelAssignments.hubId, hubId))
  await db.delete(hubNumbers).where(eq(hubNumbers.hubId, hubId))
  return { hubId, channels, numbers }
}

/**
 * When a second hub is about to exist, make the first hub's implicit channels its
 * own. With one active hub and nothing assigned, every configured channel binds to
 * that hub; the second hub would end that and the channels would be refused until
 * assigned. Returns what was assigned, or null when nothing was (more than one hub
 * is already active, or every configured channel already has a hub).
 */
export async function keepChannelsForSoleHub(
  db: Executor,
): Promise<{ hubId: string; channels: MessagingChannelType[] } | null> {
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
