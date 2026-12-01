/**
 * Hub authority chain storage and append (#2963; wire spec §5.1).
 *
 * The server stores and serves each hub's chain. It validates every link
 * through packages/crypto (`hubChainCall('verify')` over the stored chain plus
 * the candidate) before storing it, which keeps garbage out — but no client
 * trusts that verdict: every client verifies the chain it is served itself.
 *
 * An append is a compare-and-set against the head (`UNIQUE(hub_id, seq)` under
 * a per-hub advisory lock): a link whose `seq`/`prevHash` no longer matches the
 * head loses the race with a 409, and its signer re-reads, re-evaluates its
 * authority against the new head, re-signs and retries.
 *
 * `users.hub_roles` is a CACHE of the chain-derived roles, rewritten from the
 * crate's state on every append that changes them. It serves server-side
 * routing; no client relies on it for an authorisation decision.
 *
 * `cacheChainRoles` is the ONLY writer of a role grant into that cache (#3185):
 * an append, a registration (`cacheChainRolesOfRegistrant`) and hub creation
 * (a genesis is an append) all reach it, and `chainDerivedHubRoles` is the one
 * definition of what the chain says a user holds. Removal-only writes (hub
 * deletion, hub shred, erasure) and the dev fixture are the only other writes;
 * unit/hub-roles-writers.test.ts fails on any other, and the chain-versus-cache
 * check in the integration suite fails on a path that forgets to cache.
 * Nothing reconciles the cache at runtime: drift is for tests to surface.
 */
import { and, asc, desc, eq, gte, inArray, or, sql } from 'drizzle-orm'
import { CryptoError, hubChainCall, type HubChainInput, type SigchainLink } from '@llamenos/crypto/ffi'
import type { ChainHead, HubChainLink, HubChainState, HubChainVerified } from '@protocol/schemas/hub-chain'
import type { HubPendingMember, PendingHub } from '@protocol/schemas/invites'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'
import { hubChainLinkSchema } from '@protocol/schemas/hub-chain'
import type { Database } from '../db'
import { hubChainLinks, hubPendingMembers, hubs, users } from '../db/schema'
import { loadCrateSigchain } from './crypto-keys'
import { revokeHubDepartureInTx } from './identity'
import { ServiceError } from './service-error'
import { hubGrantableRoleIds, listActionablePubkeys, loadRoleCatalog, lockHubAdminSets, replaceHubRole, type HubRoleAssignment, type RoleCatalog } from '../lib/hub-admin'
import { createLogger } from '../lib/logger'

const log = createLogger('services.hub-chain')

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]
type Reader = Pick<Database, 'select'>

/** A link the crate refused, by its closed rejection code. */
export class HubChainRejectedError extends ServiceError {
  constructor(code: string, message: string) {
    super(400, message, code)
  }
}

/** The append lost the compare-and-set: the head moved. */
export class HubChainConflictError extends ServiceError {
  constructor(readonly head: ChainHead | null) {
    super(409, 'The hub chain head moved: re-read it, re-evaluate and re-sign', 'chain_head_moved')
  }
}

/**
 * What an appended link changed for the hub's members, for the route to act on
 * after the transaction commits: who left (their live relay subscription and,
 * when they hold no hub role anywhere, their SIP identity go with them), who
 * joined, and which pending members the chain has now signed in.
 */
export interface AppendEffects {
  head: ChainHead
  /** Users the chain no longer lists as members of the hub. */
  departed: string[]
  /** Users the chain lists who it did not before. */
  joined: string[]
  /** Pending members whose every invited bundle the chain now grants (their row is gone). */
  admitted: string[]
}

/** The permission that authorises role administration (packages/protocol/hub-chain-permissions.json). */
const ROLE_MANAGEMENT = vocabulary.roleManagement

/**
 * Who the chain lets administer roles: every member whose bundles grant role
 * management, and the founder while the chain is in bootstrap (they hold every
 * permission until the first bundle policy link).
 */
function roleManagers(state: HubChainState): string[] {
  const managers = state.members.filter(m => m.permissions.includes(ROLE_MANAGEMENT)).map(m => m.user)
  if (state.bootstrap === 1) managers.push(state.founder)
  return [...new Set(managers)]
}

/**
 * Refuse a link that would strand the hub: after it, no one could sign a role
 * link again. Two conditions, both required of the state after the link:
 *
 *  1. the chain lists a role manager at all;
 *  2. one of them can act — the same predicate the hub-admin invariant counts
 *     with (`listActionablePubkeys`, lib/hub-admin.ts: active, un-erased, no
 *     erasure in flight, signing key not revoked). A chain-listed manager who
 *     was deactivated or erased, or whose key is revoked, signs nothing.
 *
 * The second condition refuses only a link that takes the last actionable
 * manager away. A hub whose every listed manager stopped being able to act
 * OUTSIDE the chain (a deactivation, an erasure) already has none, so a link
 * that leaves it with none takes nothing away — refusing it would wedge every
 * further append, the recovery that could repair the hub included. The same
 * rule as `assertHubsKeepAnAdmin`: an already-broken hub does not wedge
 * unrelated edits. A genesis has no "before", so its founder must be able to act.
 *
 * Runs under the hub's admin lock (taken by `appendInTx`). Deactivating,
 * deleting or erasing a user takes the same lock for every hub their cached
 * `hub_roles` names (`assertHubsKeepAnAdmin`), so a registered manager cannot
 * stop being able to act between this read and the link's commit.
 */
async function assertRoleManagerRemains(tx: Tx, before: HubChainState | null, after: HubChainState): Promise<void> {
  const refuse = (message: string) => new ServiceError(409, message, 'chain_last_admin')
  const managers = roleManagers(after)
  if (managers.length === 0) throw refuse('After this link no member of the hub could manage roles')
  if ((await listActionablePubkeys(tx, managers)).length > 0) return
  const hadOne = before === null || (await listActionablePubkeys(tx, roleManagers(before))).length > 0
  if (hadOne) {
    throw refuse('After this link no member of the hub who can act could manage roles: every remaining role manager is deactivated, erased, mid-erasure or holds a revoked key')
  }
}

export function hubChainLockKey(hubId: string): string {
  return `hub-chain:${hubId}`
}

function rowToLink(row: typeof hubChainLinks.$inferSelect): HubChainLink {
  return hubChainLinkSchema.parse(row.linkJson)
}

/** Every user whose chain a verifier of `links` needs: each signer, and each recovery holder. */
export function usersNamedBy(links: readonly HubChainLink[]): string[] {
  const named = new Set<string>()
  for (const l of links) {
    named.add(l.signerUser)
    if (l.body.type === 'recovery_group' && Array.isArray(l.body.holders)) {
      for (const h of l.body.holders) if (typeof h === 'string') named.add(h)
    }
  }
  return [...named].sort()
}

async function allHubLinks(db: Reader, hubId: string): Promise<HubChainLink[]> {
  const rows = await db
    .select()
    .from(hubChainLinks)
    .where(eq(hubChainLinks.hubId, hubId))
    .orderBy(asc(hubChainLinks.seq))
  return rows.map(rowToLink)
}

async function userChainsFor(db: Reader, links: readonly HubChainLink[]): Promise<SigchainLink[][]> {
  const chains = await Promise.all(usersNamedBy(links).map(u => loadCrateSigchain(db, u)))
  return chains.filter(c => c.length > 0)
}

async function verifyHubLinks(db: Reader, links: HubChainLink[]): Promise<HubChainVerified> {
  const input: HubChainInput = { links, userChains: await userChainsFor(db, links) }
  try {
    return hubChainCall('verify', input)
  } catch (e) {
    if (e instanceof CryptoError) {
      throw new HubChainRejectedError(e.reason ?? 'invalid_input', e.message)
    }
    throw e
  }
}

export class HubChainService {
  constructor(private readonly db: Database) {}

  async head(db: Reader, hubId: string): Promise<ChainHead | null> {
    const [row] = await db
      .select({ seq: hubChainLinks.seq, hash: hubChainLinks.entryHash })
      .from(hubChainLinks)
      .where(eq(hubChainLinks.hubId, hubId))
      .orderBy(desc(hubChainLinks.seq))
      .limit(1)
    return row ? { seq: row.seq, hash: row.hash } : null
  }

  /** Links with `seq >= from`, at most `limit`, ascending — the client's fetch-forward read. */
  async read(hubId: string, from: number, limit: number): Promise<{ links: HubChainLink[]; head: ChainHead | null; hasMore: boolean }> {
    const rows = await this.db
      .select()
      .from(hubChainLinks)
      .where(and(eq(hubChainLinks.hubId, hubId), gte(hubChainLinks.seq, from)))
      .orderBy(asc(hubChainLinks.seq))
      .limit(limit + 1)
    const head = await this.head(this.db, hubId)
    return { links: rows.slice(0, limit).map(rowToLink), head, hasMore: rows.length > limit }
  }

  async allLinks(db: Reader, hubId: string): Promise<HubChainLink[]> {
    return allHubLinks(db, hubId)
  }

  /** The user chains a verifier of `links` needs, from storage. */
  async userChainsFor(db: Reader, links: readonly HubChainLink[]): Promise<SigchainLink[][]> {
    return userChainsFor(db, links)
  }

  /** Verify `links` through the crate with the user chains storage holds. */
  async verify(db: Reader, links: HubChainLink[]): Promise<HubChainVerified> {
    return verifyHubLinks(db, links)
  }

  /** The chain-derived state of a hub's stored chain, or `null` for a hub with none. */
  async state(hubId: string): Promise<HubChainState | null> {
    const links = await this.allLinks(this.db, hubId)
    if (links.length === 0) return null
    return (await this.verify(this.db, links)).state
  }

  /**
   * Append `link` to `hubId`'s chain inside `tx`: compare-and-set against the
   * head under the hub's advisory lock, crate validation of the stored chain
   * plus the link, then the row and the `hub_roles` cache.
   */
  async appendInTx(tx: Tx, hubId: string, link: HubChainLink, opts: { genesis?: boolean } = {}): Promise<AppendEffects> {
    if (link.hub !== hubId) {
      throw new HubChainRejectedError('chain_hub_mismatch', `The link names hub ${link.hub}, not ${hubId}`)
    }
    // A genesis is stored only by hub creation (HubService.createHub), in the
    // transaction that creates the hub. Appending one to an existing hub with
    // no chain would let any member found it as themselves.
    if ((link.seq === 1 || link.body.type === 'genesis') && !opts.genesis) {
      throw new HubChainRejectedError('chain_genesis', "A hub's genesis is stored only when the hub is created")
    }
    // The `hub_roles` cache is what the server's role-definition guards count
    // admins from (lib/hub-admin.ts), and every append may rewrite it — a role
    // link for the users it touches, any link for the pending members it
    // admits — so every append takes the hub's admin lock: a role edit and a
    // chain append serialise instead of each passing on the other's old view.
    // Taken before the chain lock — the order HubService.createHub takes them in.
    await lockHubAdminSets(tx, [hubId])
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${hubChainLockKey(hubId)}))`)
    const head = await this.head(tx, hubId)
    const expectedSeq = (head?.seq ?? 0) + 1
    if (link.seq !== expectedSeq || (link.prevHash ?? null) !== (head?.hash ?? null)) {
      throw new HubChainConflictError(head)
    }
    const stored = head ? await this.allLinks(tx, hubId) : []
    const before = stored.length > 0 ? (await this.verify(tx, stored)).state : null
    const verified = await this.verify(tx, [...stored, link])
    // The crate decides validity; the server refuses only a link that would
    // strand the hub — after it, no member who can act could sign a role link.
    await assertRoleManagerRemains(tx, before, verified.state)
    await tx.insert(hubChainLinks).values({
      hubId,
      seq: link.seq,
      prevHash: link.prevHash,
      entryHash: link.entryHash,
      linkJson: link,
    })
    const admitted = await admitPendingMembers(tx, hubId, verified.state)
    // The cache follows the chain for every user this link touched, and for
    // every pending member it admitted: an admitted member may have been
    // granted before they registered, when there was no row to cache into.
    // A genesis caches the founder's roles through this same derivation: hub
    // creation writes no grant of its own.
    await cacheChainRoles(tx, hubId, verified.state, [...usersTouchedBy(link, verified.state), ...admitted])
    const wasMember = new Set((before?.members ?? []).map(m => m.user))
    const isMember = new Set(verified.state.members.map(m => m.user))
    const departed = [...wasMember].filter(u => !isMember.has(u))
    for (const user of departed) await revokeHubDepartureInTx(tx, hubId, user)
    return {
      head: verified.head,
      departed,
      joined: [...isMember].filter(u => !wasMember.has(u)),
      admitted,
    }
  }

  async append(hubId: string, link: HubChainLink): Promise<AppendEffects> {
    return this.db.transaction(tx => this.appendInTx(tx, hubId, link))
  }

  // --- Pending members (#3133) ---

  /** The pending members of `hubId`, oldest first: the admin-client job's queue. */
  async pendingMembers(hubId: string): Promise<HubPendingMember[]> {
    const rows = await this.db
      .select()
      .from(hubPendingMembers)
      .where(eq(hubPendingMembers.hubId, hubId))
      .orderBy(asc(hubPendingMembers.createdAt))
    return rows.map(r => ({ pubkey: r.pubkey, bundles: r.bundles, invitedBy: r.invitedBy, createdAt: r.createdAt.toISOString() }))
  }

  /** The hubs `pubkey` waits to be signed into. */
  async pendingHubsOf(pubkey: string): Promise<PendingHub[]> {
    const rows = await this.db
      .select({ row: hubPendingMembers, hubName: hubs.name })
      .from(hubPendingMembers)
      .innerJoin(hubs, eq(hubs.id, hubPendingMembers.hubId))
      .where(eq(hubPendingMembers.pubkey, pubkey))
      .orderBy(asc(hubPendingMembers.createdAt))
    return rows.map(({ row, hubName }) => ({
      hubId: row.hubId,
      hubName,
      bundles: row.bundles,
      anchor: { hub: row.hubId, seq: row.anchorSeq, hash: row.anchorHash },
      createdAt: row.createdAt.toISOString(),
    }))
  }

  /** Whether `hubId`'s stored chain holds a link at `seq` whose entry hash is `hash`. */
  async holdsLink(hubId: string, seq: number, hash: string): Promise<boolean> {
    const [row] = await this.db
      .select({ seq: hubChainLinks.seq })
      .from(hubChainLinks)
      .where(and(eq(hubChainLinks.hubId, hubId), eq(hubChainLinks.seq, seq), eq(hubChainLinks.entryHash, hash)))
      .limit(1)
    return row !== undefined
  }

  /** Remove `pubkey`'s pending row in `hubId`; whether there was one. */
  async rejectPending(hubId: string, pubkey: string): Promise<boolean> {
    const deleted = await this.db
      .delete(hubPendingMembers)
      .where(and(eq(hubPendingMembers.hubId, hubId), eq(hubPendingMembers.pubkey, pubkey)))
      .returning({ pubkey: hubPendingMembers.pubkey })
    return deleted.length > 0
  }

  async isPending(hubId: string, pubkey: string): Promise<boolean> {
    const [row] = await this.db
      .select({ pubkey: hubPendingMembers.pubkey })
      .from(hubPendingMembers)
      .where(and(eq(hubPendingMembers.hubId, hubId), eq(hubPendingMembers.pubkey, pubkey)))
      .limit(1)
    return row !== undefined
  }

  /**
   * Whether `target` is a user a verifier of some hub `caller` belongs to needs
   * the user chain of — a signer of a link in that hub's chain, or a recovery
   * holder it names: the {@link usersNamedBy} rule, evaluated in storage.
   * `memberHubIds` are the hubs `caller` is a member of; a hub `caller` is
   * pending in counts too, since a pending member verifies the chain against
   * their invite's anchor before an admin signs them in.
   *
   * Every member device verifies its hub's chain before it seals anything
   * there (wire spec §5.7), and that verification needs each named user's
   * chain, so this is the read the sigchain route grants beyond the caller's
   * own chain. It names nothing outside the caller's hubs.
   */
  async namesUserForVerifier(caller: string, memberHubIds: readonly string[], target: string): Promise<boolean> {
    const pendingHubs = this.db
      .select({ hubId: hubPendingMembers.hubId })
      .from(hubPendingMembers)
      .where(eq(hubPendingMembers.pubkey, caller))
    const inCallersHubs = memberHubIds.length > 0
      ? or(inArray(hubChainLinks.hubId, [...memberHubIds]), inArray(hubChainLinks.hubId, pendingHubs))
      : inArray(hubChainLinks.hubId, pendingHubs)
    const [row] = await this.db
      .select({ seq: hubChainLinks.seq })
      .from(hubChainLinks)
      .where(and(
        inCallersHubs,
        or(
          sql`${hubChainLinks.linkJson}->>'signerUser' = ${target}`,
          and(
            sql`${hubChainLinks.linkJson}->'body'->>'type' = 'recovery_group'`,
            sql`${hubChainLinks.linkJson}->'body'->'holders' @> jsonb_build_array(${target}::text)`,
          ),
        ),
      ))
      .limit(1)
    return row !== undefined
  }
}

/**
 * Remove the pending row of every pending member the chain now lists, holding
 * every invited bundle: the admin device's role grants have signed them in.
 * Being listed is required on its own: an invite naming no bundle invites
 * none, and "every invited bundle" would be vacuously true for it.
 */
async function admitPendingMembers(tx: Tx, hubId: string, state: HubChainState): Promise<string[]> {
  const pending = await tx
    .select({ pubkey: hubPendingMembers.pubkey, bundles: hubPendingMembers.bundles })
    .from(hubPendingMembers)
    .where(eq(hubPendingMembers.hubId, hubId))
    .for('update')
  const held = new Map(state.members.map(m => [m.user, new Set(m.bundles)]))
  const admitted = pending.filter(p => {
    const holds = held.get(p.pubkey)
    return holds !== undefined && holds.size > 0 && p.bundles.every(b => holds.has(b))
  }).map(p => p.pubkey)
  if (admitted.length > 0) {
    await tx.delete(hubPendingMembers).where(and(eq(hubPendingMembers.hubId, hubId), inArray(hubPendingMembers.pubkey, admitted)))
  }
  return admitted
}

/**
 * The users whose cached roles `link` can change: its grantee or revokee, or
 * every member for a policy link and for a genesis (whose members are the
 * founder and the bundles the founder holds from the first link).
 */
function usersTouchedBy(link: HubChainLink, state: HubChainState): string[] {
  if ((link.body.type === 'role_grant' || link.body.type === 'role_revoke') && typeof link.body.user === 'string') {
    return [link.body.user]
  }
  if (link.body.type === 'policy' || link.body.type === 'genesis') return state.members.map(m => m.user)
  return []
}

/**
 * THE derivation of `users.hub_roles` for one hub: each member's chain bundles
 * that the server's catalog can safely resolve in `hubId` (`hubGrantableRoleIds`),
 * keyed by pubkey. A pubkey absent from the result holds nothing in the hub.
 *
 * Every write that grants a role goes through this function
 * ({@link cacheChainRoles}), and the chain-versus-cache invariant check in the
 * integration suite calls it too, so there is one definition of "what the chain
 * says a user holds".
 *
 * While the chain is in bootstrap (no bundle policy yet) the founder holds
 * every permission and the chain declares no bundles, so the founder's genesis
 * bundles are filtered by the catalog alone. Everyone else's bundles must be
 * declared by the chain at least as widely as the catalog role confers.
 */
export function chainDerivedHubRoles(state: HubChainState, catalog: RoleCatalog, hubId: string): Map<string, string[]> {
  const chainPermissions = new Map(state.bundles.map(b => [b.bundle, b.permissions]))
  const derived = new Map<string, string[]>()
  for (const member of state.members) {
    const founderInBootstrap = state.bootstrap === 1 && member.user === state.founder
    const roleIds = hubGrantableRoleIds(member.bundles, catalog, hubId, founderInBootstrap ? undefined : chainPermissions)
    if (roleIds.length > 0) derived.set(member.user, roleIds)
  }
  return derived
}

/** Advisory-lock key serialising writes of one user's `hub_roles` cache. */
export function hubRolesCacheLockKey(pubkey: string): string {
  return `hub-roles-cache:${pubkey}`
}

/**
 * Take the cache locks of `pubkeys`, sorted, held to commit.
 *
 * They close the race between an append and a registration. An append caches
 * only users whose row it can see, and a registration's row is invisible until
 * it commits; a registration derives the cache from the chain it can see, and
 * an append's link is invisible until IT commits. Both take the registrant's
 * lock before reading, so whichever runs second sees the other's commit: the
 * append sees the row, or the registration sees the link.
 */
export async function lockHubRolesCache(tx: Tx, pubkeys: Iterable<string>): Promise<void> {
  for (const pubkey of [...new Set(pubkeys)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${hubRolesCacheLockKey(pubkey)}))`)
  }
}

/**
 * THE writer of a role grant into `users.hub_roles` (#3185): rewrite the cache
 * of `pubkeys` in `hubId` from the verified chain state: a member's hub roles become exactly their chain bundles that
 * `hubGrantableRoleIds` lets the server resolve, and a user the chain does not
 * list loses the hub. Only users with a `users` row are cached — a grant may
 * name a user who has not registered yet, and {@link cacheChainRolesOfRegistrant}
 * derives their cache when they do.
 */
async function cacheChainRoles(tx: Tx, hubId: string, state: HubChainState, pubkeys: readonly string[]): Promise<void> {
  if (pubkeys.length === 0) return
  await lockHubRolesCache(tx, pubkeys)
  const rows = await tx
    .select({ pubkey: users.pubkey, hubRoles: users.hubRoles })
    .from(users)
    .where(inArray(users.pubkey, [...new Set(pubkeys)]))
    .for('update')
  // Only bundles the server's catalog can safely resolve in this hub reach the
  // cache: no instance-level authority, and no broader than the chain declares
  // (chainDerivedHubRoles).
  const derived = chainDerivedHubRoles(state, await loadRoleCatalog(tx), hubId)
  for (const row of rows) {
    const prior = (row.hubRoles as HubRoleAssignment[] | null) ?? []
    const bundles = derived.get(row.pubkey)
    const hubRoles = bundles && bundles.length > 0
      ? replaceHubRole(prior, hubId, bundles)
      : prior.filter(hr => hr.hubId !== hubId)
    await tx.update(users).set({ hubRoles, updatedAt: new Date() }).where(eq(users.pubkey, row.pubkey))
  }
}

/**
 * Derive a just-registered user's `hub_roles` from every hub chain that names
 * them in a `role_grant`, in the transaction that created their row.
 *
 * A chain may grant a pubkey that has no account yet (#1700): the append that
 * stored the grant had no row to cache into. Without this the chain would list
 * them — as an admin, say — while the server's cache, which builds reader sets,
 * member lists and routing, showed nothing, and nothing would ever reconcile
 * the two. The roles come from each hub's chain as the crate verifies it,
 * never from the invite or request that created the account.
 *
 * Takes the role-catalog lock (shared) and the registrant's cache lock, never
 * a hub's admin or chain lock: an append takes those first and the cache lock
 * last, so taking them here, after the cache lock, could deadlock with it.
 */
export async function cacheChainRolesOfRegistrant(tx: Tx, pubkey: string): Promise<void> {
  await lockHubAdminSets(tx, [])
  await lockHubRolesCache(tx, [pubkey])
  const named = await tx
    .selectDistinct({ hubId: hubChainLinks.hubId })
    .from(hubChainLinks)
    .where(and(
      sql`${hubChainLinks.linkJson}->'body'->>'type' = 'role_grant'`,
      sql`${hubChainLinks.linkJson}->'body'->>'user' = ${pubkey}`,
    ))
  for (const hubId of named.map(r => r.hubId).sort()) {
    let state: HubChainState
    try {
      state = (await verifyHubLinks(tx, await allHubLinks(tx, hubId))).state
    } catch (e) {
      // A stored chain the crate no longer accepts wedges that hub — its next
      // append fails the same way — but must not decide whether someone can
      // register for another. Nothing is cached for it, which grants nothing,
      // and the failure is logged where an operator sees it.
      if (!(e instanceof HubChainRejectedError)) throw e
      log.error('Stored hub chain failed verification; no roles cached from it for a registrant', { hubId, code: e.code })
      continue
    }
    await cacheChainRoles(tx, hubId, state, [pubkey])
  }
}
