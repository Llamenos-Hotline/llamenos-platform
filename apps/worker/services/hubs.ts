import {
  eq,
  and,
  sql,
  inArray,
  ne,
  or,
} from 'drizzle-orm'
import type { Database } from '../db'
import type { HubChainLink } from '@protocol/schemas/hub-chain'
import { hubIdSchema } from '@protocol/schemas/hubs'
import type { HubNumberScope } from '../db/schema'
import type { HubKeptChannels } from '@protocol/schemas/provider-setup'
import { GroupKeysService } from './group-keys'
import { HubChainService, lockHubRolesCache } from './hub-chain'
import { removeUserRow } from './erasure-user-references'
import { lockIdentityForErasure } from './erased-actors'
import {
  hubs as hubsTable,
  hubSettings as hubSettingsTable,
  hubStorageSettings,
  hubStorageCredentials,
  entityTypeDefinitions,
  relationshipTypeDefinitions,
  reportTypeDefinitions,
  ivrAudio,
  caseNumberSequences,
  notes,
  noteReplies,
  bans,
  banReentries,
  contactMetadata,
  auditChainHeads,
  auditLog,
  shifts,
  activeCalls,
  callRecords,
  conversations,
  contacts,
  contactRelationships,
  affinityGroups,
  groupMembers,
  blasts,
  subscribers,
  blastSettings,
  caseRecords,
  caseContacts,
  caseEvents,
  caseInteractions,
  evidence,
  custodyEntries,
  reportEvents,
  reportCases,
  events as hubCaseEvents,
  hubPendingMembers,
  users,
} from '../db/schema'
import type { Hub, MessagingChannelType } from '@shared/types'
import { CATALOG_VERSION } from '@shared/permissions'
import type { SealedRecordingEraser } from './call-recordings'
import type { ProviderMediaEraser } from './provider-recordings'
import {
  hubFounderRoleIds,
  hubGrantableRoleIds,
  loadRoleCatalog,
  lockHubAdminSets,
  replaceHubRole,
  rolesConferHubAdmin,
  type HubRoleAssignment,
} from '../lib/hub-admin'
import { HubNotFoundError, ServiceError } from './service-error'
import { insertDefaultRetentionRows } from './retention-limits'
import { lockAuditChain } from './audit'
import { heldHubIds, restoreHoldUntil } from '../lib/restore-hold'
import {
  findChannelHolding,
  findRoutableNumber,
  keepChannelsForSoleHub,
  releaseHubHoldings,
  type Holding,
  type ReleasedHoldings,
  lockActiveHubSet,
  loadActiveHubIds,
  loadHubNumbers,
  replaceDeclaredNumbers,
  setPrimaryDeclaredNumber,
  type HubNumber,
} from './hub-numbers'

/** What a hub write returns: the hub, and the channels the hub that was alone kept (see `hubWriteResponseSchema`). */
export interface HubWrite {
  hub: Hub
  assignments?: { kept?: HubKeptChannels }
}

function hubFromRow(row: typeof hubsTable.$inferSelect, numbers: readonly HubNumber[]): Hub {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description ?? '',
    status: row.status as Hub['status'],
    phoneNumber: numbers[0]?.number,
    phoneNumbers: numbers.map((n) => n.number),
    timezone: row.timezone,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/**
 * The bundles a genesis gives its founder, after checking it is a genesis for
 * THIS hub by THIS founder. The crate checks everything else when the link is
 * appended (signature, the founder's user chain, migration 0, the profile).
 */
function genesisFounderBundles(genesis: HubChainLink, hubId: string, founderPubkey: string): string[] {
  const body = genesis.body
  if (genesis.seq !== 1 || body.type !== 'genesis' || genesis.hub !== hubId) {
    throw new ServiceError(400, 'The genesis must be the first link of this hub\'s chain', 'chain_genesis')
  }
  if (body.founder !== founderPubkey || genesis.signerUser !== founderPubkey) {
    throw new ServiceError(403, 'A hub\'s genesis is signed by its founder', 'chain_genesis')
  }
  const members = Array.isArray(body.members) ? body.members : []
  const first = members[0] as { bundles?: unknown } | undefined
  const bundles = Array.isArray(first?.bundles) ? first.bundles.filter((b): b is string => typeof b === 'string') : []
  if (bundles.length === 0) throw new ServiceError(400, 'The genesis names the founder\'s bundles', 'chain_genesis')
  return bundles
}

/**
 * Hub-scoped tables that carry a plain `hub_id` with no foreign key to `hubs`, and
 * that `purgeHub` does not delete by name above: the cascade from the hub row cannot
 * reach them, so they are deleted here, children first. `hub-purge-coverage.test.ts`
 * fails for a table that has a `hub_id` and is neither cascaded from `hubs`, deleted by
 * name in `purgeHub`, nor listed here — the way the original list went stale (#1620).
 *
 * The list shrinks as a table gains the foreign key: the seventeen NOT NULL tables of
 * referential-integrity Wave 3a (#2510: `active_shifts`, `ring_groups`, `recovery_sessions`,
 * `hub_recovery_groups`, `firehose_connections`, `retention_settings`, `erasure_config`,
 * `user_availability_blocks`, `mls_pending_messages`, `envelope_revocation_jobs` and the
 * rest) now cascade from `hubs` and no longer need an entry. What is left is nullable or
 * defaults to the `''` sentinel, so a foreign key waits on the platform-scope ruling and
 * the producer issue named for it (#2464).
 */
export const PURGE_HUB_NO_FK_TABLES = [
  'call_tokens',
  'invite_codes',
  'provider_recordings',
  'erasure_requests',
  'deletion_pending',
] as const

/**
 * Hub-scoped tables whose rows MUST outlive the hub row, so `purgeHub` leaves them
 * for the worker that drains them — the opposite of {@link PURGE_HUB_NO_FK_TABLES},
 * and the reason `hub-purge-coverage.test.ts` accepts them uncovered.
 *
 * `sealed_file_tombstones` (#3245, F7) is the queue the `sealed_files_tombstone`
 * trigger writes on every delete of a `sealed_files` row, the hub row's cascade
 * among them. A cascade cannot delete the object-storage prefix the row described,
 * so the tombstone is what still names it after the hub is gone:
 * `SealedFilesService.collect` deletes that prefix, lists it empty and only then
 * removes the tombstone. Deleting it here would leave blobs nothing names.
 *
 * Every entry must declare a `ttl` lifetime in `retention-lifetimes.ts` naming its
 * drainer, which the coverage test checks — an entry is a promise that something
 * else empties the table, not an exemption from having an answer.
 */
export const PURGE_HUB_OUTLIVES_HUB_TABLES = ['sealed_file_tombstones'] as const

/**
 * Instance routing records `purgeHub` releases instead of removing: their rows stay,
 * held by no hub, so what the deleted hub held passes to no other (#4013,
 * `releaseHubHoldings`).
 */
export const PURGE_HUB_RELEASED_TABLES = ['channel_assignments', 'hub_numbers'] as const

/** A hub deletion's outcome: what the hub held that no hub holds now. */
export interface HubDeletion {
  ok: true
  released?: ReleasedHoldings
}

/**
 * The hub registry (`hubs`): listing, creation with its first admin, lifecycle (archive, delete,
 * purge) and lookup by phone number.
 */
export class HubService {
  constructor(
    protected db: Database,
    /**
     * HMAC_SECRET: keys the erased-actor marker `purgeHub` leaves for every user it deletes
     * (#4185). A purge that would delete one without it throws rather than leave the user
     * reading as one who never existed.
     */
    private readonly markerSecret?: string,
  ) {}

  /** When `hubId`'s restore hold lapses, or `null` when it is not held now (#3729 rule 7). */
  async restoreHoldUntil(hubId: string): Promise<Date | null> {
    return restoreHoldUntil(this.db, hubId)
  }

  /** Which of `hubIds` are on a restore hold now. */
  async heldHubIds(hubIds: readonly string[]): Promise<Set<string>> {
    return heldHubIds(this.db, hubIds)
  }

  async getHubs(): Promise<{ hubs: Hub[] }> {
    const rows = await this.db.select().from(hubsTable)
    const numbers = await loadHubNumbers(this.db, rows.map((r) => r.id))
    return { hubs: rows.map((r) => hubFromRow(r, numbers.get(r.id) ?? [])) }
  }

  /**
   * Create a hub together with its first admin, atomically (#2126).
   *
   * A hub is never observable without an admin: the founder's admin assignment
   * is written in the same transaction as the hub row, and the transaction
   * fails — leaving no hub behind — if the founder does not exist, cannot act,
   * or the roles named would not make them an admin. The previous shape created
   * the hub and then granted the creator's role in a separate step whose
   * failure was only logged, which left a hub nobody could administer.
   *
   * The founder's roles ARE the bundles of their signed genesis, which is the
   * hub chain's first link (#2963, wire spec §5.6): the `genesis` is REQUIRED,
   * so a call site that forgets it does not compile, and a hub is never founded
   * on an authority the chain did not give. A hub with no chain is a different
   * act with a different entry point, {@link createHubWithoutChain}.
   */
  async createHub(
    hub: Hub,
    founder: { pubkey: string; genesis: HubChainLink; numberScope?: HubNumberScope },
  ): Promise<HubWrite> {
    return this.insertHubWithFounder(hub, founder)
  }

  /**
   * Create a hub together with its first admin and NO hub chain: the founder's
   * roles are written straight to `users.hub_roles`, the one grant of that
   * column outside the chain's derivation (pinned by exact text in
   * unit/hub-roles-writers.test.ts, #3185).
   *
   * FOR SERVICE-LEVEL TEST FIXTURES ONLY, which create hubs over pseudo-pubkeys
   * with no key to sign a genesis with. No production source may call this:
   * unit/hub-founder-entry-points.test.ts scans apps/worker and src/server and
   * fails on any reference outside this declaration (#3237).
   *
   * `founder.roleIds` names the roles to grant; omitted, the founder gets the
   * role the live catalog designates for it BY PERMISSION ({@link hubFounderRoleIds}),
   * resolved inside the transaction so a concurrent role edit cannot change it
   * between the choice and the grant.
   *
   * `founder.numberScope` is as for {@link createHub}: the hub's numbers are the
   * platform account's only when the fixture says instance authority named them
   * (`'platform'`); omitted, they are `'hub'` scope, as a self-serve creator's.
   */
  async createHubWithoutChain(
    hub: Hub,
    founder: { pubkey: string; roleIds?: readonly string[]; numberScope?: HubNumberScope },
  ): Promise<HubWrite> {
    return this.insertHubWithFounder(hub, founder)
  }

  /**
   * The one insert of a hub row, shared by the two entry points above. Private
   * on purpose: its optional `genesis` is what the public signatures refuse to
   * expose, so the chainless branch is reachable only through
   * {@link createHubWithoutChain}.
   */
  private async insertHubWithFounder(
    hub: Hub,
    founder: { pubkey: string; roleIds?: readonly string[]; genesis?: HubChainLink; numberScope?: HubNumberScope },
  ): Promise<HubWrite> {
    // The identifier profile (wire spec §2.1, `hub-id-profile`): a hub id
    // enters AADs and hub-chain links, and the crate refuses one outside it.
    // This is the one place a hub row is inserted, so it is where the profile
    // is guaranteed; the database CHECK follows in the next release (#3136).
    if (!hubIdSchema.safeParse(hub.id).success) {
      throw new ServiceError(400, 'A hub id must be inside the identifier profile (wire spec §2.1)', 'invalid_hub_id')
    }
    const genesisBundles = founder.genesis ? genesisFounderBundles(founder.genesis, hub.id, founder.pubkey) : undefined
    let kept: HubKeptChannels | undefined
    await this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: hubsTable.id })
        .from(hubsTable)
        .where(eq(hubsTable.slug, hub.slug))
      if (existing) {
        throw new ServiceError(409, 'Hub slug already exists')
      }

      // With one hub, the channels nobody assigned bind to it; with two they would
      // be refused. The first hub keeps them, in the same transaction that makes
      // the second one, so delivery has no gap (#3954).
      if ((hub.status ?? 'active') === 'active') kept = (await keepChannelsForSoleHub(tx)) ?? undefined

      // Lock order, as on every append: the hub's admin lock, then the founder's
      // cache lock (a chain append's `cacheChainRoles` takes it before the row
      // lock), then the founder's row.
      await lockHubAdminSets(tx, [hub.id])
      await lockHubRolesCache(tx, [founder.pubkey])
      const [founderRow] = await tx
        .select({ active: users.active, status: users.status, hubRoles: users.hubRoles })
        .from(users)
        .where(eq(users.pubkey, founder.pubkey))
        .for('update')
        .limit(1)
      if (!founderRow) throw new ServiceError(404, 'Hub founder not found')
      if (!founderRow.active || founderRow.status !== 'active') {
        throw new ServiceError(409, 'Hub founder is not an active user')
      }
      // The admin lock (above) is held before the catalog is read: a role edit
      // that strips the founder's role must either finish first (and fail this
      // check) or wait until the hub's admin is committed (and be counted by
      // its own guard).
      const catalog = await loadRoleCatalog(tx)
      if (genesisBundles && hubGrantableRoleIds(genesisBundles, catalog, hub.id).length !== genesisBundles.length) {
        throw new ServiceError(400, 'Every bundle a genesis gives its founder must be a hub role with no instance-level authority', 'chain_genesis')
      }
      const founderRoleIds = genesisBundles ?? founder.roleIds ?? hubFounderRoleIds(catalog)
      if (!rolesConferHubAdmin(founderRoleIds, catalog)) {
        throw new ServiceError(400, 'A hub must be created with an admin role for its founder')
      }

      const now = new Date()
      await tx.insert(hubsTable).values({
        id: hub.id,
        name: hub.name,
        slug: hub.slug,
        description: hub.description,
        status: hub.status ?? 'active',
        timezone: hub.timezone,
        createdBy: hub.createdBy,
        createdAt: now,
        updatedAt: now,
      })

      // Create hub_settings row
      await tx
        .insert(hubSettingsTable)
        .values({ hubId: hub.id, settings: {} })
        .onConflictDoNothing()

      // One retention row per category, at the platform default, before anything
      // else can write to the hub: a hub is never without a lifetime (#2186).
      await insertDefaultRetentionRows(tx, hub.id, hub.createdBy ?? 'system')

      // The numbers it answers on — in the same transaction, so a number another
      // hub holds fails the whole creation rather than leaving a hub with none.
      const declared = hub.phoneNumbers ?? (hub.phoneNumber ? [hub.phoneNumber] : [])
      // A number is the platform account's only when instance authority declared it
      // (`numberScope: 'platform'`); otherwise it reaches the hub through its own
      // provider account, and a self-serve creator cannot claim the deployment's
      // number and with it whose messages are delivered there (#3954).
      if (declared.length > 0) await replaceDeclaredNumbers(tx, hub.id, declared, founder.numberScope ?? 'hub')

      if (founder.genesis) {
        // The founder's roles are written by the chain's derivation, from the
        // genesis the crate just verified (#3185) — this method grants none of
        // its own. The pre-check above bounds what the genesis may name; the
        // derivation is the only writer, so check what it cached.
        await new HubChainService(this.db, new GroupKeysService(this.db)).appendInTx(tx, hub.id, founder.genesis, { genesis: true })
        const [cached] = await tx.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, founder.pubkey)).limit(1)
        const held = ((cached?.hubRoles as HubRoleAssignment[] | null) ?? []).find(hr => hr.hubId === hub.id)?.roleIds ?? []
        if (!rolesConferHubAdmin(held, catalog)) {
          throw new ServiceError(400, 'The genesis must make its founder an admin of the hub', 'chain_genesis')
        }
      } else {
        // A hub with no chain has nothing to derive from. Only
        // `createHubWithoutChain` gets here — `createHub` requires a genesis in
        // its type — and nothing in production source calls that (#3237). This
        // is the one grant of hub_roles outside the chain's derivation, pinned
        // by its exact text in unit/hub-roles-writers.test.ts (#3185). With no
        // chain to pin a catalogue version, the founder's roles are bounded to
        // the catalogue the hub is founded under: the current one (#3648). The
        // bound is written inline so the pinned text fixes it too.
        await tx
          .update(users)
          .set({ hubRoles: replaceHubRole((founderRow.hubRoles as HubRoleAssignment[] | null) ?? [], hub.id, founderRoleIds, Object.fromEntries(founderRoleIds.map(id => [id, CATALOG_VERSION]))), updatedAt: now })
          .where(eq(users.pubkey, founder.pubkey))
      }
    })

    // What was stored, not what was typed: numbers come back in E.164.
    return { ...(await this.getHub(hub.id)), ...(kept ? { assignments: { kept } } : {}) }
  }

  async getHub(id: string): Promise<{ hub: Hub }> {
    const [row] = await this.db
      .select()
      .from(hubsTable)
      .where(eq(hubsTable.id, id))
    if (!row) {
      throw new HubNotFoundError()
    }
    const numbers = await loadHubNumbers(this.db, [id])
    return { hub: hubFromRow(row, numbers.get(id) ?? []) }
  }

  async updateHub(
    id: string,
    data: Partial<Hub>,
  ): Promise<HubWrite> {
    const [existing] = await this.db
      .select()
      .from(hubsTable)
      .where(eq(hubsTable.id, id))
    if (!existing) {
      throw new HubNotFoundError()
    }

    const now = new Date()
    const updates: Record<string, unknown> = { updatedAt: now }
    if (data.name !== undefined) updates.name = data.name
    if (data.slug !== undefined) updates.slug = data.slug
    if (data.description !== undefined) updates.description = data.description
    if (data.status !== undefined) updates.status = data.status
    if (data.timezone !== undefined) updates.timezone = data.timezone

    // Numbers and the hub row change together: a number another hub holds
    // refuses the whole update, never half of it.
    //
    // Archiving moves nothing: the hub keeps its channels and numbers, whose
    // deliveries are refused (and shown as held by an archived hub) until an
    // instance administrator gives them to another hub, or the hub is reactivated.
    // Releasing them would hand them to whichever hub is left alone, and delete the
    // numbers its provider account bought (#3954).
    let kept: HubKeptChannels | undefined
    await this.db.transaction(async (tx) => {
      // Whenever the set of active hubs changes, the channels nobody assigned are
      // made the one active hub's own first, while it is still the only one, so
      // they never pass to another hub by default. The caller reports and audits it.
      // - Reactivating a hub while exactly one other is active: that one keeps them,
      //   as when a second hub is created, so delivery has no gap.
      // - Archiving the only active hub: it keeps them, so they stay with it (refused,
      //   and listed as held by an archived hub) rather than reaching whichever hub
      //   is created or reactivated next. `keepChannelsForSoleHub` gives them to the
      //   one active hub, which here is this one; with others active it does nothing.
      const activating = data.status === 'active' && existing.status !== 'active'
      const deactivating = data.status !== undefined && data.status !== 'active' && existing.status === 'active'
      if (activating || deactivating) kept = (await keepChannelsForSoleHub(tx)) ?? undefined
      await tx
        .update(hubsTable)
        .set(updates)
        .where(eq(hubsTable.id, id))
      const requested = data.phoneNumbers ?? (data.phoneNumber ? [data.phoneNumber] : [])
      if ((data.status ?? existing.status) !== 'active' && requested.some((n) => n.trim() !== '')) {
        throw new ServiceError(409, 'A hub that is not active cannot be given a number')
      }
      if ((data.status ?? existing.status) !== 'active') return
      if (data.phoneNumbers !== undefined) {
        await replaceDeclaredNumbers(tx, id, data.phoneNumbers, 'platform')
      } else if (data.phoneNumber !== undefined) {
        await setPrimaryDeclaredNumber(tx, id, data.phoneNumber, 'platform')
      }
    })

    return { ...(await this.getHub(id)), ...(kept ? { assignments: { kept } } : {}) }
  }

  async archiveHub(id: string): Promise<{ ok: true }> {
    await this.updateHub(id, { status: 'archived' })
    return { ok: true }
  }

  /**
   * Permanently delete a hub. Caller audio the telephony provider still holds
   * for it is deleted AT the provider first (#2364): the hub row's cascade drops
   * `provider_configs`, the only way to reach that provider again, so audio left
   * there when the credentials go is unrecoverable. A recording the provider
   * will not delete — or one with no handle to delete it by (#2322) — refuses the
   * deletion with a 502 before anything is dropped; `deleteHeld` has already
   * kept the ledger row and raised the `provider-media` incident. A sealed copy
   * the object store will not delete refuses it first, as `SealedRecordingDeleteError`.
   * `providerMedia` is required so a caller cannot omit the step (the #1127 / #1566 failure class).
   *
   * `beforeDrop` runs once the provider has confirmed and before any hub row is
   * dropped, for teardown that is also irreversible (object-storage buckets): it
   * must not run for a deletion that is about to be refused.
   */
  async deleteHub(
    id: string,
    recordings: SealedRecordingEraser,
    providerMedia: ProviderMediaEraser,
    options: { beforeDrop?: () => Promise<void> } = {},
  ): Promise<HubDeletion> {
    const [existing] = await this.db
      .select()
      .from(hubsTable)
      .where(eq(hubsTable.id, id))
    if (!existing) {
      throw new HubNotFoundError()
    }

    // The server's own sealed copies first, so a blob the object store will not
    // delete surfaces as the typed `SealedRecordingDeleteError` (what callers
    // report on) rather than as an anonymous entry in the provider step's
    // `failed` list below — `providerMedia` erases those copies too, but folds
    // a refusal into a 502.
    await recordings.eraseForHub(id)

    const media = await providerMedia.deleteForHub(id)
    if (media.failed.length > 0) {
      throw new ServiceError(
        502,
        `Hub deletion refused: caller audio is still held for ${media.failed.length} recording(s) that could not be deleted — ${media.failed[0].error}`,
      )
    }

    await options.beforeDrop?.()
    return this.purgeHub(id, recordings)
  }

  /**
   * Delete a hub and every hub-scoped row, without requiring the hub row to
   * exist — so orphaned data (hub row already gone) can still be cleared.
   *
   * The hub's sealed call recordings are deleted from object storage BEFORE the
   * transaction: the call rows it drops are what name those blobs, so after
   * them the audio could never be found again (#2338). If a recording cannot be
   * deleted this throws and nothing has been removed.
   */
  async purgeHub(
    id: string,
    recordings: SealedRecordingEraser,
    options: {
      /**
       * Accounts that are NOT deleted although they belonged only to this hub. For a caller that
       * replaces the hub's contents and puts the same accounts back (the sample seeder): a
       * deleted user is marked erased, and an erased key is never created again (#4185).
       */
      keepUsers?: readonly string[]
    } = {},
  ): Promise<HubDeletion> {
    await recordings.eraseForHub(id)
    let released: ReleasedHoldings | null = null
    await this.db.transaction(async (tx) => {
      // 0. Removing a hub changes the set of active hubs: wait for any creation,
      // archive or reactivation deciding which hub keeps the unassigned channels
      // from that set, so none of them writes for this hub after it is gone (#4030).
      // First, before any row lock, as on every holder.
      await lockActiveHubSet(tx)

      // 0b. What the hub held passes to no other hub (#4013). Alone, it first keeps
      // the channels nobody assigned, as on archive; then everything it holds is
      // released. The row is locked so nothing can be given to it from here on.
      const [hubRow] = await tx.select({ status: hubsTable.status }).from(hubsTable).where(eq(hubsTable.id, id)).for('no key update')
      if (hubRow?.status === 'active') await keepChannelsForSoleHub(tx)
      released = await releaseHubHoldings(tx, id)

      // 1. An account ends only when this hub was its last place: no other membership,
      // pending membership or global role. The candidate read is re-checked below under
      // the identity, role-cache and row locks, so a concurrent grant cannot be missed.
      // A user with a sigchain is not deleted but shredded to a pubkey-only row: the chain is
      // never removed (#3278), so every other hub's links they signed stay verifiable.
      const candidates = await tx.execute(sql`
        SELECT pubkey FROM users
        WHERE EXISTS (
          SELECT 1 FROM jsonb_array_elements(hub_roles) AS hr
          WHERE hr->>'hubId' = ${id}
        )
        ORDER BY pubkey
      `) as unknown as { pubkey: string }[]
      // In pubkey order, so overlapping purges take their identity locks in one order.
      // The identity lock comes before the cache and row locks everywhere, so an invite
      // redemption cannot form a lock cycle with this purge or an erasure.
      const kept = new Set(options.keepUsers ?? [])
      for (const { pubkey } of candidates) {
        if (kept.has(pubkey)) continue
        await lockIdentityForErasure(tx, pubkey)
        await lockHubRolesCache(tx, [pubkey])
        const [current] = await tx
          .select({ roles: users.roles, hubRoles: users.hubRoles })
          .from(users)
          .where(eq(users.pubkey, pubkey))
          .for('update')
          .limit(1)
        if (!current) continue
        const [pendingElsewhere] = await tx
          .select({ hubId: hubPendingMembers.hubId })
          .from(hubPendingMembers)
          .where(and(eq(hubPendingMembers.pubkey, pubkey), ne(hubPendingMembers.hubId, id)))
          .limit(1)
        const memberElsewhere = ((current.hubRoles as HubRoleAssignment[] | null) ?? [])
          .some(assignment => assignment.hubId !== id)
        if (current.roles.length > 0 || memberElsewhere || pendingElsewhere) continue
        await removeUserRow(tx, pubkey, this.markerSecret)
      }

      // 2. Remove this hub from remaining users' hubRoles
      await tx.execute(sql`
        UPDATE users
        SET hub_roles = (
          SELECT COALESCE(jsonb_agg(hr), '[]'::jsonb)
          FROM jsonb_array_elements(hub_roles) AS hr
          WHERE hr->>'hubId' != ${id}
        )
        WHERE EXISTS (
          SELECT 1 FROM jsonb_array_elements(hub_roles) AS hr
          WHERE hr->>'hubId' = ${id}
        )
      `)

      // 3. Notes (noteReplies cascade from notes via FK)
      const hubNoteIds = await tx
        .select({ id: notes.id })
        .from(notes)
        .where(eq(notes.hubId, id))
      if (hubNoteIds.length > 0) {
        await tx.delete(noteReplies).where(
          inArray(noteReplies.noteId, hubNoteIds.map(n => n.id))
        )
      }
      await tx.delete(notes).where(eq(notes.hubId, id))

      // 4. Bans, contact metadata, audit log
      await tx.delete(bans).where(eq(bans.hubId, id))
      await tx.delete(banReentries).where(eq(banReentries.hubId, id))
      await tx.delete(contactMetadata).where(eq(contactMetadata.hubId, id))
      await lockAuditChain(tx, id)
      await tx.delete(auditLog).where(eq(auditLog.hubId, id))
      await tx.delete(auditChainHeads).where(eq(auditChainHeads.chainKey, id))

      // 5. Case-related tables (join tables reference caseId, not hubId)
      const hubCaseIds = await tx
        .select({ id: caseRecords.id })
        .from(caseRecords)
        .where(eq(caseRecords.hubId, id))
      if (hubCaseIds.length > 0) {
        const ids = hubCaseIds.map(c => c.id)
        // Delete custody entries (grandchildren of evidence)
        const hubEvidenceIds = await tx
          .select({ id: evidence.id })
          .from(evidence)
          .where(inArray(evidence.caseId, ids))
        if (hubEvidenceIds.length > 0) {
          await tx.delete(custodyEntries).where(
            inArray(custodyEntries.evidenceId, hubEvidenceIds.map(e => e.id))
          )
        }
        await tx.delete(evidence).where(inArray(evidence.caseId, ids))
        await tx.delete(caseInteractions).where(inArray(caseInteractions.caseId, ids))
        await tx.delete(caseContacts).where(inArray(caseContacts.caseId, ids))
        await tx.delete(caseEvents).where(inArray(caseEvents.caseId, ids))
        await tx.delete(reportEvents).where(inArray(reportEvents.reportId, ids))
        // reportCases joins reports to cases — delete where either side is from this hub
        await tx.delete(reportCases).where(
          or(inArray(reportCases.reportId, ids), inArray(reportCases.caseId, ids))
        )
      }
      await tx.delete(caseRecords).where(eq(caseRecords.hubId, id))
      await tx.delete(hubCaseEvents).where(eq(hubCaseEvents.hubId, id))

      // 6. Conversations (messages, files, contactIdentifiers cascade via FK)
      await tx.delete(conversations).where(eq(conversations.hubId, id))

      // 7. Contacts
      await tx.delete(contactRelationships).where(eq(contactRelationships.hubId, id))
      const hubGroupIds = await tx
        .select({ id: affinityGroups.id })
        .from(affinityGroups)
        .where(eq(affinityGroups.hubId, id))
      if (hubGroupIds.length > 0) {
        await tx.delete(groupMembers).where(
          inArray(groupMembers.groupId, hubGroupIds.map(g => g.id))
        )
      }
      await tx.delete(affinityGroups).where(eq(affinityGroups.hubId, id))
      await tx.delete(contacts).where(eq(contacts.hubId, id))

      // 8. Shifts
      await tx.delete(shifts).where(eq(shifts.hubId, id))

      // 9. Calls
      await tx.delete(activeCalls).where(eq(activeCalls.hubId, id))
      await tx.delete(callRecords).where(eq(callRecords.hubId, id))

      // 10. Blasts
      await tx.delete(blasts).where(eq(blasts.hubId, id))
      await tx.delete(subscribers).where(eq(subscribers.hubId, id))
      await tx.delete(blastSettings).where(eq(blastSettings.hubId, id))

      // 11. IVR recordings the hub uploaded (the platform defaults stay)
      await tx.delete(ivrAudio).where(eq(ivrAudio.hubId, id))

      // 11b. CMS definitions
      await tx.delete(entityTypeDefinitions).where(eq(entityTypeDefinitions.hubId, id))
      await tx.delete(relationshipTypeDefinitions).where(eq(relationshipTypeDefinitions.hubId, id))
      await tx.delete(reportTypeDefinitions).where(eq(reportTypeDefinitions.hubId, id))
      await tx.delete(caseNumberSequences).where(eq(caseNumberSequences.hubId, id))

      // 12. Storage credentials and settings
      await tx.delete(hubStorageCredentials).where(eq(hubStorageCredentials.hubId, id))
      await tx.delete(hubStorageSettings).where(eq(hubStorageSettings.hubId, id))

      // 12b. Hub-scoped tables with no foreign key to `hubs`: the hub row's cascade
      // never reaches them, and the hub shred does (#1620 gap 2). Children first.
      for (const table of PURGE_HUB_NO_FK_TABLES) {
        await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE hub_id = ${id}`)
      }

      // 13. Delete hub (hub_settings and group_grants cascade via FK)
      await tx.delete(hubsTable).where(eq(hubsTable.id, id))
    })

    return { ok: true, ...(released ? { released } : {}) }
  }

  /**
   * What instance authority has said about whose an inbound message is, for
   * `messaging/hub-binding.ts`: what it holds for the receiving `number`, else for
   * `channel`, and the active hubs. Numbers only a hub's own
   * administrator declared are not read.
   */
  async getMessagingAssignment(
    channel: MessagingChannelType,
    number?: string,
  ): Promise<{ held: Holding | null; activeHubIds: string[] }> {
    const byNumber = number ? await findRoutableNumber(this.db, number, undefined) : null
    return {
      held: byNumber ?? await findChannelHolding(this.db, channel),
      activeHubIds: await loadActiveHubIds(this.db),
    }
  }

  /**
   * The active hub that answers on `phone`. `phone` is whatever the provider put
   * in the webhook — `+15551234567`, `15551234567`, `0015551234567`, a national
   * format — and is normalised to E.164 here, the one place a dialled number is
   * read, before the exact match against `hub_numbers` (#1331). A value that
   * cannot be read as a number matches no hub.
   *
   * `deliveredByHub` is the hub whose own provider account delivered the call
   * (its webhook URL's `?hub=`), undefined for the platform account. It decides
   * which numbers can match: see `hub_numbers.scope`.
   */
  async getHubByPhone(
    phone: string,
    deliveredByHub?: string,
  ): Promise<{ hub: Hub }> {
    const routed = await findRoutableNumber(this.db, phone, deliveredByHub)
    const [row] = routed?.hubId
      ? await this.db
        .select()
        .from(hubsTable)
        .where(and(eq(hubsTable.id, routed.hubId), eq(hubsTable.status, 'active')))
      : []
    if (!row) {
      throw new ServiceError(404, 'No hub for this number')
    }
    const numbers = await loadHubNumbers(this.db, [row.id])
    return { hub: hubFromRow(row, numbers.get(row.id) ?? []) }
  }
}
