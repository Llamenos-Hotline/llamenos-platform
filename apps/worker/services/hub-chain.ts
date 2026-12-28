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
import type { ChainHead, HubChainLink, HubChainState, HubChainVerified, SignedHubInvite } from '@protocol/schemas/hub-chain'
import { signedHubInviteSchema } from '@protocol/schemas/hub-chain'
import type { HubPendingMember, PendingHub } from '@protocol/schemas/invites'
import type { GroupGrant } from '@protocol/schemas/sealed'
import { hubChainLinkSchema } from '@protocol/schemas/hub-chain'
import type { Database } from '../db'
import { deviceKeyClaims, hubChainLinks, hubPendingInvites, hubPendingMembers, hubs, users } from '../db/schema'
import { loadCrateSigchain } from './crypto-keys'
import { revokeHubDepartureInTx } from './identity'
import { ServiceError } from './service-error'
import {
  assertAppendKeepsAdminReaders,
  assertChainKeepsRoleManagers,
  effectiveAdminReaders,
  hubGrantableRoleIds,
  loadRoleCatalog,
  lockHubAdminSets,
  replaceHubRole,
  type ChainBundle,
  type HubRoleAssignment,
  type RoleCatalog,
} from '../lib/hub-admin'
import { CATALOG_VERSION, catalogVersionOf } from '@shared/permissions'
import { createLogger } from '../lib/logger'
import { assertNotHeld, liftRestoreHoldInTx, noteRestoreReplay, type RestoreHoldLift } from '../lib/restore-hold'
import { erasedActorsAmong } from './erased-actors'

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
  /**
   * The `departed` whose account is erased (`users.status`): an erasure, not an
   * admin's own decision, is why a device signed them out — the admin-client
   * job `revoke-erased-members` acting on {@link HubChainService.departedAccountMembers}.
   * The route marks their removal so in the audit log (#2961 Model 3).
   */
  departedErased: string[]
  /**
   * The `departed` whose account is deactivated and not erased: a deactivation
   * signs no link either, so the same job signs them out (#2961 review of
   * #3247). The route marks their removal deactivation-driven.
   */
  departedDeactivated: string[]
  /** Users the chain lists who it did not before. */
  joined: string[]
  /** Pending members whose every invited bundle the chain now grants (their row is gone). */
  admitted: string[]
}

export function hubChainLockKey(hubId: string): string {
  return `hub-chain:${hubId}`
}

/**
 * Hold `hubId`'s chain still until `tx` commits: no link is appended meanwhile,
 * so a departure never runs between a check of who is a member and the write
 * that check allowed. Shared, so writers do not serialise each other. Take it
 * before any row lock: an append holds this lock exclusively while it updates
 * rows.
 */
export async function lockHubChainShared(tx: Pick<Database, 'execute'>, hubId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${hubChainLockKey(hubId)}))`)
}

/**
 * Hold `hubId`'s chain exclusively until `tx` commits: every writer that took
 * it shared has committed, and none starts until this transaction ends. A
 * chain append takes it; so does the hub shred, which is what makes a key or
 * header write that races the shred either land before the shred deletes it or
 * be refused by {@link holdHubForKeyWrite}.
 */
export async function lockHubChainExclusive(tx: Pick<Database, 'execute'>, hubId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${hubChainLockKey(hubId)}))`)
}

/**
 * Wait behind any chain append or hub shred that holds or is waiting for
 * `hubId`'s chain, then let go of it. For a transaction that will hold a row the
 * shred deletes while it does something slow, and so must not hold the chain:
 * a row lock is shared past a waiting DELETE, so without this gate new holders
 * would keep a waiting shred waiting. Take it before any row lock.
 */
export async function passHubChainGate(tx: Pick<Database, 'execute'>, hubId: string): Promise<void> {
  const key = hubChainLockKey(hubId)
  // Session-level, so it can be released before the transaction ends.
  await tx.execute(sql`SELECT pg_advisory_lock_shared(hashtext(${key}))`)
  await tx.execute(sql`SELECT pg_advisory_unlock_shared(hashtext(${key}))`)
}

/**
 * The precondition of every write of a hub's key material or of a header — a
 * grant, a thread-key generation, a document's or a message's headers: hold
 * the chain shared to commit, then refuse a shredded hub (`hub_shredded`).
 * The status is read after the lock, so a write that waited behind a shred
 * reads the status the shred committed, and a shred that waited behind the
 * write deletes what it wrote. Take it in the writing transaction, before any
 * row lock (see {@link lockHubChainShared}).
 */
export async function holdHubForKeyWrite(tx: Pick<Database, 'execute' | 'select'>, hubId: string): Promise<void> {
  await lockHubChainShared(tx, hubId)
  const [hub] = await tx.select({ status: hubs.status }).from(hubs).where(eq(hubs.id, hubId))
  if (hub?.status === 'shredded') throw new ServiceError(409, 'Hub is shredded — its keys are destroyed', 'hub_shredded')
}

/**
 * Refuse a shredded hub (`hub_shredded`) without taking its lock: for a step that
 * must store nothing once the hub is gone but is not itself the write the shred
 * races — an upload's chunk, before it is put in the object store (#3666). The
 * write that finishes the work still holds the lock ({@link holdHubForKeyWrite}).
 */
export async function assertHubNotShredded(db: Pick<Database, 'select'>, hubId: string): Promise<void> {
  const [hub] = await db.select({ status: hubs.status }).from(hubs).where(eq(hubs.id, hubId))
  if (hub?.status === 'shredded') throw new ServiceError(409, 'Hub is shredded — its keys are destroyed', 'hub_shredded')
}

function rowToLink(row: typeof hubChainLinks.$inferSelect): HubChainLink {
  return hubChainLinkSchema.parse(row.linkJson)
}

/**
 * Every user whose chain a verifier of `links` needs — each signer, each
 * recovery holder, each user a role link names — as the crate decides it
 * (`usersNamed`). Not restated here: a second copy is how the server and the
 * clients came to fetch different chains.
 */
export function usersNamedBy(links: readonly HubChainLink[]): string[] {
  return hubChainCall('usersNamed', { links: [...links] }).users
}

export async function allHubLinks(db: Reader, hubId: string): Promise<HubChainLink[]> {
  const rows = await db
    .select()
    .from(hubChainLinks)
    .where(eq(hubChainLinks.hubId, hubId))
    .orderBy(asc(hubChainLinks.seq))
  return rows.map(rowToLink)
}

export async function userChainsFor(db: Reader, links: readonly HubChainLink[]): Promise<SigchainLink[][]> {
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

/** {@link HubChainService.catalogVersion}, for a module that holds only a database. */
export async function hubCatalogVersion(db: Reader, hubId: string): Promise<number> {
  const links = await allHubLinks(db, hubId)
  return links.length === 0 ? CATALOG_VERSION : catalogVersionOf((await verifyHubLinks(db, links)).state)
}

/**
 * Where a `group_epoch` link's grants are verified and stored, in the
 * transaction that appends it (`GroupKeysService.putRotationGrantsInTx`). An
 * interface rather than an import: that service reads this module's chain
 * helpers.
 */
export interface RotationGrantStore {
  putRotationGrantsInTx(tx: Tx, hubId: string, caller: string, link: HubChainLink, grants: GroupGrant[]): Promise<number>
}

/** What an append carries beside its link: a `group_epoch`'s grants, and who uploads them. */
export interface AppendOptions {
  /** The uploader; a rotation is appended by its signer. Defaults to the link's signer. */
  caller?: string
  /** A `group_epoch` link's grants — required to hold its epoch (#3247); refused on any other link. */
  grants?: GroupGrant[]
  /**
   * A faithful replay of a link a restore lost (#3729 rule 1): any member may
   * upload it, and a replayed `group_epoch` is stored without grants (they
   * were lost with it) — its epoch is unheld, which `GroupKeysService` and the
   * crate compute from the grant index whenever they seal, never from a mark
   * set here: a replay is indistinguishable from a new grantless link sent this
   * way by its own signer, and computing it at seal time makes the two the same.
   */
  replay?: boolean
  /**
   * With `replay`: the seq of the head the replaying device holds, at least
   * the link's own seq (the body schema refuses less). During a restore hold
   * it is recorded once the crate has verified the replayed link onto the
   * stored chain, and only then (#3729 rule 7).
   */
  heldSeq?: number
}

/** {@link HubChainService.appendInTx}'s options: {@link AppendOptions}, plus what only the service's own callers pass. */
interface AppendInTxOptions extends AppendOptions {
  /** Store a hub's genesis: only hub creation does. */
  genesis?: boolean
  /** Called with the seq a verified replay recorded, before anything after the verification can refuse it. */
  onReplayVerified?: (heldSeq: number) => void
}

export class HubChainService {
  constructor(
    private readonly db: Database,
    private readonly rotationGrants: RotationGrantStore,
    /** HMAC_SECRET: reads the `erased_actors` marker of an account whose erasure deleted its user row (#3672). */
    private readonly markerSecret?: string,
  ) {}

  async head(db: Reader, hubId: string): Promise<ChainHead | null> {
    const [row] = await db
      .select({ seq: hubChainLinks.seq, hash: hubChainLinks.entryHash })
      .from(hubChainLinks)
      .where(eq(hubChainLinks.hubId, hubId))
      .orderBy(desc(hubChainLinks.seq))
      .limit(1)
    return row ? { seq: row.seq, hash: row.hash } : null
  }

  /** The head `hubId`'s stored chain is at now, or `null` for a hub with none. */
  async currentHead(hubId: string): Promise<ChainHead | null> {
    return this.head(this.db, hubId)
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
   * The catalogue version `hubId`'s verified chain is at (#3648): the version
   * its roles' wildcard requirements are bounded to (`boundedShortfall`). A
   * hub with no chain (service-level fixtures only) is at the newest.
   */
  async catalogVersion(hubId: string): Promise<number> {
    return hubCatalogVersion(this.db, hubId)
  }

  /**
   * Append `link` to `hubId`'s chain inside `tx`: compare-and-set against the
   * head under the hub's advisory lock, crate validation of the stored chain
   * plus the link, then the row and the `hub_roles` cache.
   */
  /**
   * `opts.withLink` is work that must commit with the link or not at all — a
   * rotation's grants (#3247) — run after the link is stored, so it sees the
   * chain the link extends. A throw from it refuses the link with it.
   */
  async appendInTx(tx: Tx, hubId: string, link: HubChainLink, opts: AppendInTxOptions = {}): Promise<AppendEffects> {
    if (link.hub !== hubId) {
      throw new HubChainRejectedError('chain_hub_mismatch', `The link names hub ${link.hub}, not ${hubId}`)
    }
    // A genesis is stored only by hub creation (HubService.createHub), in the
    // transaction that creates the hub. Appending one to an existing hub with
    // no chain would let any member found it as themselves.
    if ((link.seq === 1 || link.body.type === 'genesis') && !opts.genesis) {
      throw new HubChainRejectedError('chain_genesis', "A hub's genesis is stored only when the hub is created")
    }
    // A new link is appended by its signer; a link signed by someone else is
    // only ever a replay of one a restore lost (#3729 rule 1).
    if (!opts.replay && opts.caller !== undefined && opts.caller !== link.signerUser) {
      throw new ServiceError(403, 'A new link is appended by its signer; another member may only replay a lost one', 'chain_not_signer')
    }
    // The `hub_roles` cache is what the server's role-definition guards count
    // admins from (lib/hub-admin.ts), and every append may rewrite it — a role
    // link for the users it touches, any link for the pending members it
    // admits — so every append takes the hub's admin lock: a role edit and a
    // chain append serialise instead of each passing on the other's old view.
    // Taken before the chain lock — the order HubService.createHub takes them in.
    await lockHubAdminSets(tx, [hubId])
    await lockHubChainExclusive(tx, hubId)
    // The restore hold (#3729 rule 7): while the restored chain may be short,
    // only a link a device already verified goes on it. A new one — an
    // offline admin device's job, a role change — would take a position other
    // devices hold a different link for. A genesis founds a new hub, which no
    // restore covered.
    if (!opts.replay && !opts.genesis) await assertNotHeld(tx, hubId, 'A new hub link is refused')
    const head = await this.head(tx, hubId)
    const expectedSeq = (head?.seq ?? 0) + 1
    if (link.seq !== expectedSeq || (link.prevHash ?? null) !== (head?.hash ?? null)) {
      throw new HubChainConflictError(head)
    }
    const stored = head ? await this.allLinks(tx, hubId) : []
    const before = stored.length > 0 ? (await this.verify(tx, stored)).state : null
    const verified = await this.verify(tx, [...stored, link])
    // A replay during a restore hold that the crate verified onto the stored
    // chain tells the server it is behind, up to the head its device says it
    // holds: the hold then neither lapses nor lifts until the server holds
    // that much (#3729 rule 7). Only a verified one: an unverified replay —
    // any member can post one — would otherwise keep a hub held until the
    // operator ended it. Recorded here, in the transaction that stores the
    // link, so a lift (which locks the hub row under the chain lock) never
    // sees the link without the record; a refusal after this point records it
    // again on its own (`append`).
    if (opts.replay && link.hub === hubId) {
      const heldSeq = Math.max(link.seq, opts.heldSeq ?? 0)
      await noteRestoreReplay(tx, hubId, heldSeq)
      opts.onReplayVerified?.(heldSeq)
    }
    // The crate decides validity; the server refuses only a link that would
    // strand the hub — after it, no member who can act could sign a role link.
    await assertChainKeepsRoleManagers(tx, before, verified.state)
    await assertEscrowIsNoDeviceKey(tx, link)
    // A grant, or the genesis, only ever adds to the cache: no admin reader is
    // lost, so there is nothing to compare and the extra reads are skipped. Any
    // other link — a revoke, a bundle policy, whatever the vocabulary adds —
    // may take one away, so the default is to check.
    const canReduceReaders = link.body.type !== 'role_grant' && link.body.type !== 'genesis'
    const readersBefore = canReduceReaders ? await effectiveAdminReaders(tx, hubId) : null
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
    // Admin authority is the cache's notion, which only the cache write above
    // changes: a link that revoked the last admin who can open the hub's
    // records is refused here, and the transaction takes the link with it.
    if (readersBefore) assertAppendKeepsAdminReaders(readersBefore, await effectiveAdminReaders(tx, hubId))
    const wasMember = new Set((before?.members ?? []).map(m => m.user))
    const isMember = new Set(verified.state.members.map(m => m.user))
    const departed = [...wasMember].filter(u => !isMember.has(u))
    for (const user of departed) await revokeHubDepartureInTx(tx, hubId, user)
    // Every new `group_epoch` is stored only with grants that hold its epoch,
    // in this transaction (#3247). Grants on any other link are refused. A
    // replay (#3729) brings back a link whose grants the restore lost: it
    // carries none, and its epoch stays unheld until it is rotated.
    if (opts.replay) {
      if ((opts.grants?.length ?? 0) > 0) {
        throw new HubChainRejectedError('grant_wrong_link', 'A replayed link carries no grants: upload grants through POST /keys/grants')
      }
    } else if (link.body.type === 'group_epoch' || (opts.grants?.length ?? 0) > 0) {
      await this.rotationGrants.putRotationGrantsInTx(tx, hubId, opts.caller ?? link.signerUser, link, opts.grants ?? [])
    }
    const departedAccounts = departed.length === 0 ? [] : await tx
      .select({ pubkey: users.pubkey, status: users.status, active: users.active })
      .from(users)
      .where(inArray(users.pubkey, departed))
      .orderBy(asc(users.pubkey))
    // A departed member with no user row is erased only with the marker an account-deleting
    // erasure leaves: a member can be granted before they register, so no row alone is not
    // evidence of an erasure (#3672).
    const deletedAccounts = await erasedActorsAmong(
      tx, departed.filter(u => !departedAccounts.some(a => a.pubkey === u)), this.markerSecret,
    )
    return {
      head: verified.head,
      departed,
      departedErased: [...departedAccounts.filter(a => a.status === 'erased').map(a => a.pubkey), ...deletedAccounts].sort(),
      departedDeactivated: departedAccounts.filter(a => a.status !== 'erased' && !a.active).map(a => a.pubkey),
      joined: [...isMember].filter(u => !wasMember.has(u)),
      admitted,
    }
  }

  async append(hubId: string, link: HubChainLink, opts: AppendOptions = {}): Promise<AppendEffects> {
    // A replay the crate verified but the server then refused — a server
    // check the link fails on the restored state — is a link the server
    // lacks all the same: its record, rolled back with the refusal, is
    // written again on its own, so the hold neither lapses nor lifts while
    // the server is behind it (#3729 rule 7).
    let verifiedReplay: number | null = null
    try {
      return await this.db.transaction(tx => this.appendInTx(tx, hubId, link, { ...opts, onReplayVerified: (seq) => { verifiedReplay = seq } }))
    } catch (err) {
      if (verifiedReplay !== null) await noteRestoreReplay(this.db, hubId, verifiedReplay)
      throw err
    }
  }

  /**
   * Lift `hubId`'s restore hold (#3729 rule 7) for a device that verified the
   * chain at `verified` and held `anchor` before that read. The head read,
   * the checks and the clear are one transaction under the chain lock taken
   * exclusively — the lock every append takes — so no link lands between the
   * check and the clear.
   */
  async liftRestoreHold(hubId: string, verified: ChainHead, anchor: ChainHead): Promise<RestoreHoldLift> {
    return this.db.transaction(async (tx) => {
      await lockHubChainExclusive(tx, hubId)
      return liftRestoreHoldInTx(tx, hubId, await this.head(tx, hubId), verified, anchor)
    })
  }

  // --- Members whose account left (#2961 Model 3) ---

  /**
   * The members the chain still lists whose account has been erased or
   * deactivated: the admin-client job's queue (`revoke-erased-members`).
   * Neither erasure nor deactivation can sign a link, so until an admin device
   * appends their `role_revoke`s no group they read is "rotation pending" and
   * every epoch they hold stays current — a deactivated member would keep a
   * usable key. Once they are off the chain, `maintain-groups` rotates every
   * group they could hold. A reactivated member is a member again only when an
   * admin grants them a role.
   */
  async departedAccountMembers(hubId: string): Promise<string[]> {
    const members = (await this.state(hubId))?.members.map(m => m.user) ?? []
    if (members.length === 0) return []
    const rows = await this.db
      .select({ pubkey: users.pubkey, status: users.status, active: users.active })
      .from(users)
      .where(inArray(users.pubkey, members))
    const hasRow = new Set(rows.map(r => r.pubkey))
    // A member whose erasure deleted their user row is queued too, on the marker that
    // erasure left: their epochs must still be rotated away. A member with no row and no
    // marker may simply not have registered yet, and is left alone (#3672).
    const deletedAccounts = await erasedActorsAmong(this.db, members.filter(m => !hasRow.has(m)), this.markerSecret)
    return [
      ...rows.filter(r => r.status === 'erased' || !r.active).map(r => r.pubkey),
      ...deletedAccounts,
    ].sort()
  }

  // --- Pending members (#3133) ---

  /** The pending members of `hubId`, oldest first: the admin-client job's queue. */
  async pendingMembers(hubId: string): Promise<HubPendingMember[]> {
    const rows = await this.db
      .select()
      .from(hubPendingMembers)
      .where(eq(hubPendingMembers.hubId, hubId))
      .orderBy(asc(hubPendingMembers.createdAt))
    const records = await this.db
      .select({ pubkey: hubPendingInvites.pubkey, record: hubPendingInvites.record })
      .from(hubPendingInvites)
      .where(eq(hubPendingInvites.hubId, hubId))
      .orderBy(asc(hubPendingInvites.createdAt))
    return rows.map(r => ({
      pubkey: r.pubkey,
      bundles: r.bundles,
      invitedBy: r.invitedBy,
      createdAt: r.createdAt.toISOString(),
      invites: records.filter(i => i.pubkey === r.pubkey).map(i => signedHubInviteSchema.parse(i.record)),
    }))
  }

  /**
   * Verify an inviter-signed invite record through the crate against `hubId`'s
   * stored chain (#3142): the signature, the inviter's authority at the anchor
   * and now, and — with `code` — that it names that code. Refusal is a
   * {@link HubChainRejectedError} carrying the crate's closed code.
   */
  async verifyInvite(hubId: string, invite: SignedHubInvite, code: string): Promise<void> {
    const links = await this.allLinks(this.db, hubId)
    if (links.length === 0) throw new HubChainRejectedError('chain_genesis', 'This hub has no authority chain')
    const named = await this.userChainsFor(this.db, links)
    const inviterChain = named.some(c => c[0]?.signerPubkey.toLowerCase() === invite.inviter)
      ? []
      : [await loadCrateSigchain(this.db, invite.inviter)]
    const userChains = [...named, ...inviterChain.filter(c => c.length > 0)]
    try {
      hubChainCall('verifyInvite', { invite, links, userChains, code })
    } catch (e) {
      if (e instanceof CryptoError) throw new HubChainRejectedError(e.reason ?? 'invalid_input', e.message)
      throw e
    }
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
   * the user chain of — a signer of a link in that hub's chain, a recovery
   * holder it names, or a user a role link names (a genesis member, a
   * `role_grant` / `role_revoke` user: format-2 grants go to their devices):
   * the {@link usersNamedBy} rule, evaluated in storage.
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
    // The inviter of a pending invite in one of the caller's hubs: an admin
    // device verifies each invite record against the inviter's user chain
    // (#3142), and an inviter need not have signed any hub link.
    const [inviter] = await this.db
      .select({ hubId: hubPendingInvites.hubId })
      .from(hubPendingInvites)
      .where(and(
        sql`${hubPendingInvites.record}->>'inviter' = ${target}`,
        memberHubIds.length > 0
          ? or(inArray(hubPendingInvites.hubId, [...memberHubIds]), inArray(hubPendingInvites.hubId, pendingHubs))
          : inArray(hubPendingInvites.hubId, pendingHubs),
      ))
      .limit(1)
    if (inviter !== undefined) return true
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
          and(
            sql`${hubChainLinks.linkJson}->'body'->>'type' IN ('role_grant', 'role_revoke')`,
            sql`${hubChainLinks.linkJson}->'body'->>'user' = ${target}`,
          ),
          and(
            sql`${hubChainLinks.linkJson}->'body'->>'type' = 'genesis'`,
            sql`${hubChainLinks.linkJson}->'body'->'members' @> jsonb_build_array(jsonb_build_object('user', ${target}::text))`,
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
 *
 * Each role carries the catalogue version it is bounded to (#3648): the
 * version its chain bundle was signed under — or, for the bootstrap founder,
 * the version the genesis pinned. Growing the catalogue changes neither: a
 * bundle signed under version 1 keeps resolving, to version 1's permissions,
 * until an admin re-signs it after the chain adopts a newer version.
 */
export function chainDerivedHubRoles(state: HubChainState, catalog: RoleCatalog, hubId: string): Map<string, DerivedHubRoles> {
  const chainBundles = new Map<string, ChainBundle>(
    state.bundles.map(b => [b.bundle, { permissions: b.permissions, catalogVersion: catalogVersionOf(b) }]),
  )
  const derived = new Map<string, DerivedHubRoles>()
  for (const member of state.members) {
    const founderInBootstrap = state.bootstrap === 1 && member.user === state.founder
    const roleIds = hubGrantableRoleIds(member.bundles, catalog, hubId, founderInBootstrap ? undefined : chainBundles)
    if (roleIds.length === 0) continue
    const catalogVersions = Object.fromEntries(roleIds.map(id => [
      id,
      founderInBootstrap ? catalogVersionOf(state) : (chainBundles.get(id)?.catalogVersion ?? 1),
    ]))
    derived.set(member.user, { roleIds, catalogVersions })
  }
  return derived
}

/** One member's roles in a hub as its chain grants them, each with the catalogue version it is bounded to. */
export interface DerivedHubRoles {
  roleIds: string[]
  catalogVersions: Record<string, number>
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
 * list loses the hub. An erased account holds nothing, although the chain
 * lists it until an admin device signs it out
 * ({@link HubChainService.departedAccountMembers}). Only users with a `users` row are
 * cached — a grant may name a user who has not registered yet, and
 * {@link cacheChainRolesOfRegistrant} derives their cache when they do.
 */
async function cacheChainRoles(tx: Tx, hubId: string, state: HubChainState, pubkeys: readonly string[]): Promise<void> {
  if (pubkeys.length === 0) return
  await lockHubRolesCache(tx, pubkeys)
  const rows = await tx
    .select({ pubkey: users.pubkey, hubRoles: users.hubRoles, status: users.status })
    .from(users)
    .where(inArray(users.pubkey, [...new Set(pubkeys)]))
    .for('update')
  // Only bundles the server's catalog can safely resolve in this hub reach the
  // cache: no instance-level authority, and no broader than the chain declares
  // (chainDerivedHubRoles).
  const derived = chainDerivedHubRoles(state, await loadRoleCatalog(tx), hubId)
  for (const row of rows) {
    const prior = (row.hubRoles as HubRoleAssignment[] | null) ?? []
    const held = row.status === 'erased' ? undefined : derived.get(row.pubkey)
    const hubRoles = held && held.roleIds.length > 0
      ? replaceHubRole(prior, hubId, held.roleIds, held.catalogVersions)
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

/**
 * An escrow key that is also a device's encryption key is that member's key:
 * every format-2 epoch is granted to the escrow, so they would go on reading
 * every group after they leave the hub (the refusal `setHubEscrowKey` made
 * before the escrow moved onto the chain). Every device key ever registered is
 * claimed in `device_key_claims`, permanently, so one is refused here. The
 * crate cannot tell: a hub chain carries no device's key.
 */
async function assertEscrowIsNoDeviceKey(tx: Tx, link: HubChainLink): Promise<void> {
  if (link.body.type !== 'escrow_set') return
  const pk = (link.body as { pk?: unknown }).pk
  if (typeof pk !== 'string') return
  const [claimed] = await tx.select({ key: deviceKeyClaims.key }).from(deviceKeyClaims).where(eq(deviceKeyClaims.key, pk.toLowerCase())).limit(1)
  if (claimed) {
    throw new HubChainRejectedError('escrow_is_device_key', "The escrow key is a device's encryption key: whoever holds that device would read every group after leaving the hub")
  }
}
