/**
 * Format-2 key material on the server (#2961; wire spec §2.7–§2.9).
 *
 * The server stores and serves grants, headers and thread-key generations, and
 * seals server-written content (`sealFor`) to chain-signed public keys. It
 * holds no epoch or thread secret, and it decides nothing the crate does not:
 *
 * - a grant is stored only if it passes checks 1–3 against the stored chain
 *   (`ffi_v2` `verifyGrant`; #2961 Model 4, A2) — clients still run all four;
 * - a thread-key generation is either generation 1, which the crate mints here
 *   for a new thread, or a client's, stored only if its record verifies and it
 *   is the next generation (`(thread_id, gen)` is the compare-and-set);
 * - a write of a ported type is refused unless, for every declared group,
 *   a header exists at that group's CURRENT epoch per the chain (the write
 *   guard, §2.7: it reads only clear columns). A client-sealed thread message
 *   may instead carry the one header of the thread's current, fresh generation.
 */
import { and, asc, desc, eq, gt, gte, inArray, lt, ne, or, sql } from 'drizzle-orm'
import { CryptoError, v2ServerCall, v2ServerSealFor, type HubChainInput } from '@llamenos/crypto/ffi'
import type {
  CurrentEpochGroup,
  DocRef,
  GroupGrant,
  GroupGrantIndex,
  GroupRef,
  HeaderSource,
  HeaderWorkItem,
  HeaderWorkResponse,
  HubTier,
  HubValueType,
  MintedGeneration1,
  SealedHeader,
  SealedTier,
  SealedTierName,
  ThreadGeneration,
  ThreadGenerationRecord,
  GenerationReaders,
  V2ThreadAssignee,
} from '@protocol/schemas/sealed'
import type { HubChainLink } from '@protocol/schemas/hub-chain'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { ADMINS_GROUP, HUB_VALUE_SCHEMA_VERSION, MEMBERS_GROUP, MESSAGE_DOC_TYPE, SEALED_PLAINTEXT_MAX_BYTES, SEALED_TIER_NUMBER, THREAD_KEY_DOC_TYPE, generationDocRef, messageDocRef, sealedBlobWithin, threadReadersFor, type StoredSealedTier } from '@protocol/schemas/sealed'
import type { Database } from '../db'
import { conversations, groupGrants, hubs, messages, provisionalAdminHeaders, sealedDocumentHeaders, threadKeyGenerations, users } from '../db/schema'
import { allHubLinks, holdHubForKeyWrite, userChainsFor } from './hub-chain'
import { ServiceError } from './service-error'
import { assertNotHeld } from '../lib/restore-hold'

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]
type Reader = Pick<Database, 'select'>
type Writer = Pick<Database, 'insert' | 'delete' | 'select'>

/** A crate refusal, by its closed rejection code: `reason` is also the answer's `code`. */
export class V2RejectedError extends ServiceError {
  constructor(public readonly reason: string, message: string) {
    super(400, message, reason)
    this.name = 'V2RejectedError'
  }
}

function crate<T>(f: () => T): T {
  try {
    return f()
  } catch (e) {
    if (e instanceof CryptoError) throw new V2RejectedError(e.reason ?? 'invalid_input', e.message)
    throw e
  }
}

/** The declared readers of a server-written or guarded tier. */
export interface DeclaredReaders {
  tier: SealedTierName
  groups: GroupRef[]
}

/** The hub and type a document id is unique within. */
export type DocScope = Pick<DocRef, 'hub' | 'typeRef'>

/**
 * The predicate every read, replacement and delete of a named document's headers
 * starts from (the re-wrap queue reads a group's headers, across documents). A
 * document id is unique only within its type in its hub — tag, team and role ids are
 * client-chosen, each unique only in its own table — so a header query keyed
 * by id alone reaches other documents' headers (#2961 review).
 */
function docScope(scope: DocScope) {
  return and(eq(sealedDocumentHeaders.hubId, scope.hub), eq(sealedDocumentHeaders.typeRef, scope.typeRef))
}

export class GroupKeysService {
  constructor(private readonly db: Database) {}

  /** The stored chain and its signers' user chains: the input every check verifies. */
  async chainInput(db: Reader, hubId: string): Promise<HubChainInput> {
    // A shredded hub's key material is destroyed: nothing may be granted,
    // sealed or minted against its chain again (the shred's replay guard).
    const [hub] = await db.select({ status: hubs.status }).from(hubs).where(eq(hubs.id, hubId))
    if (hub?.status === 'shredded') throw new ServiceError(409, 'Hub is shredded — its keys are destroyed', 'hub_shredded')
    const links = await allHubLinks(db, hubId)
    if (links.length === 0) throw new ServiceError(409, 'This hub has no authority chain yet', 'no_hub_chain')
    return { links, userChains: await userChainsFor(db, links) }
  }

  /** Every group's current epoch, per the chain. */
  async currentEpochs(hubId: string, db: Reader = this.db): Promise<{ head: { seq: number; hash: string }; groups: CurrentEpochGroup[] }> {
    const { head, groups } = await this.chainView(hubId, db)
    return { head, groups }
  }

  /**
   * The hub's chain as one operation sees it: the verifier input and what the
   * crate derived from it. An operation that checks headers and then seals
   * reads the stored chain once and hands both the same links, so the check and
   * the seal agree on the epochs. (The crate verifies the links it is given on
   * every call.)
   */
  async chainView(hubId: string, db: Reader = this.db): Promise<ChainView> {
    const chain = await this.chainInput(db, hubId)
    // The grant index, read with the chain: the crate judges from it which
    // current epochs are unheld (#3729 rule 2) — never a mark stored at replay.
    const existing = await this.grantIndex(hubId, db)
    const { head, groups, pendingRotation, memberless, lapsed, unheld } = crate(() => v2ServerCall('currentEpochs', { chain, existing }))
    return { chain, existing, head, groups, pendingRotation: new Set(pendingRotation), memberless: new Set(memberless), lapsed: new Set(lapsed), unheld: new Set(unheld) }
  }

  /** Whether a thread of `hubId` may be assigned to `user`, as the crate reads the chain. */
  async threadAssignee(hubId: string, user: string, db: Reader = this.db): Promise<V2ThreadAssignee> {
    const chain = await this.chainInput(db, hubId)
    return crate(() => v2ServerCall('threadAssignee', { chain, user })).status
  }

  /** {@link threadAssignee} for each of `users`, against one read of the chain. */
  async threadAssignees(hubId: string, users: readonly string[], db: Reader = this.db): Promise<Map<string, V2ThreadAssignee>> {
    const statuses = new Map<string, V2ThreadAssignee>()
    if (users.length === 0) return statuses
    const chain = await this.chainInput(db, hubId)
    for (const user of users) statuses.set(user, crate(() => v2ServerCall('threadAssignee', { chain, user })).status)
    return statuses
  }

  /** The members of the hub's `admins` group, per the chain; none before an admin's app creates it. */
  async adminMembers(hubId: string, db: Reader = this.db): Promise<Set<string>> {
    const { groups } = await this.chainView(hubId, db)
    return new Set(resolveGroup(groups, ADMINS_GROUP)?.members)
  }

  // --- Grants (§2.8) ---

  /**
   * Store grants an admin (or, for a user group, its own) device made. Each
   * passes checks 1–3 against the stored chain or the whole batch is refused.
   * The caller must be the granter: a grant is accountable to who uploaded it.
   * Idempotent: a grant already stored is left as it is. That gives a stored
   * grant its recipient's one place for the epoch, so the crate's `verifyGrant`
   * also requires the granter to manage the group now, at the chain's head.
   *
   * A grant owned by an erased or deactivated account is verified and not
   * stored. Erasure and deactivation are the server's acts, and the chain goes
   * on listing the member until an admin
   * device signs them out ({@link HubChainService.departedAccountMembers}), so until
   * then another device's pending-grant job still offers them their epochs.
   */
  async putGrants(hubId: string, caller: string, grants: GroupGrant[]): Promise<number> {
    return this.db.transaction(tx => this.putGrantsInTx(tx, hubId, caller, grants))
  }

  /**
   * Store a rotation's grants in the transaction appending its `group_epoch`
   * link (#3247): the link and its grants commit together, and the link is
   * REFUSED unless they hold its epoch — an active device of its signer (of a
   * member, for a signer not in the group) and the escrow key whenever the
   * epoch names one (`epoch_unheld`, naming the part missing). An epoch nobody
   * holds therefore cannot be on the chain: the rule is the server's, not a
   * client convention. Each grant is of that link's group and epoch and made
   * by its signer; the checks are {@link putGrants}', against the chain the
   * link has just extended. `HubChainService.appendInTx` runs this for every
   * `group_epoch` it stores.
   */
  async putRotationGrantsInTx(tx: Tx, hubId: string, caller: string, link: HubChainLink, grants: GroupGrant[]): Promise<number> {
    const body = link.body as { type: string; group?: unknown; epoch?: unknown }
    if (body.type !== 'group_epoch') {
      throw new V2RejectedError('grant_wrong_link', 'Only a group_epoch link is appended with grants')
    }
    if (link.signerUser !== caller) throw new ServiceError(403, 'A rotation is appended by its signer')
    if (typeof body.group !== 'string' || typeof body.epoch !== 'number') {
      throw new V2RejectedError('grant_wrong_link', 'A group_epoch link names its group and epoch')
    }
    return this.putGrantsInTx(tx, hubId, caller, grants, { group: body.group, epoch: body.epoch })
  }

  private async putGrantsInTx(tx: Tx, hubId: string, caller: string, grants: GroupGrant[], rotation?: { group: string; epoch: number }): Promise<number> {
    // A removal deletes the leaver's grants, and a shred every grant: an
    // upload racing either commits first and is deleted, or verifies against
    // the chain without them — or, after a shred, is refused.
    await holdHubForKeyWrite(tx, hubId)
    const chain = await this.chainInput(tx, hubId)
    for (const g of grants) {
      if (g.hub !== hubId) throw new V2RejectedError('grant_wrong_hub', 'A grant names another hub')
      if (g.granterUser !== caller) throw new ServiceError(403, 'A grant is uploaded by its granter')
    }
    // One verification of the chain for the batch. A rotation's is checked
    // even when empty: no grants is an epoch nobody holds.
    if (rotation) crate(() => v2ServerCall('verifyRotationGrants', { chain, ...rotation, grants }))
    else if (grants.length > 0) crate(() => v2ServerCall('verifyGrants', { chain, grants }))
    // FOR SHARE: an erasure holds the row from its first statement to its
    // commit, so an upload racing it reads the status it commits, and one
    // that got here first is deleted by the erasure that waits on it.
    const owners = [...new Set(grants.map(g => g.ownerUser).filter(o => o !== ''))]
    const accounts = owners.length === 0
      ? []
      : await tx.select({ pubkey: users.pubkey, status: users.status, active: users.active }).from(users).where(inArray(users.pubkey, owners)).for('share')
    // A deactivated account is held out the same way until its revoke lands:
    // a pending-grant job would otherwise hand it the epoch that rotation made.
    const heldOut = new Set(accounts.filter(a => a.status === 'erased' || !a.active).map(a => a.pubkey))
    const rows = grants.filter(g => !heldOut.has(g.ownerUser)).map(g => ({
      hubId,
      groupId: g.group,
      epoch: g.epoch,
      cryptoFormat: g.format,
      rkind: g.rkind,
      rkeyId: g.rkeyId,
      ownerUser: g.ownerUser,
      pukGeneration: g.pukGeneration,
      enc: g.enc,
      ct: g.ct,
      granterUser: g.granterUser,
      granterDevice: g.granterDevice,
      granterHeadSeq: g.granterHead.seq,
      granterHeadHash: g.granterHead.hash,
      granterUserHeadSeq: g.granterUserHead.seq,
      granterUserHeadHash: g.granterUserHead.hash,
      sig: g.sig,
    }))
    if (rows.length === 0) return 0
    const inserted = await tx.insert(groupGrants).values(rows).onConflictDoNothing().returning({ g: groupGrants.groupId })
    return inserted.length
  }

  /** The grants addressed to `owner` (every device of theirs; the crate picks its own). */
  async grantsFor(hubId: string, owner: string): Promise<GroupGrant[]> {
    const rows = await this.db
      .select()
      .from(groupGrants)
      .where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, owner)))
      .orderBy(asc(groupGrants.groupId), asc(groupGrants.epoch))
    return rows.map(rowToGrant)
  }

  /** Every grant's index — what the pending-grant job diffs against. Reveals no key. */
  async grantIndex(hubId: string, db: Reader = this.db): Promise<GroupGrantIndex[]> {
    const rows = await db
      .select({ group: groupGrants.groupId, epoch: groupGrants.epoch, rkeyId: groupGrants.rkeyId })
      .from(groupGrants)
      .where(eq(groupGrants.hubId, hubId))
    return rows
  }

  // --- Headers and the write guard (§2.7) ---

  /**
   * Refuse a write whose headers do not cover every declared group at its
   * current epoch per the chain — but a group whose current epoch is
   * memberless, which no header may name (`epoch_memberless`). One key id,
   * known from the chain: the guard reads only clear columns.
   */
  async assertHeadersCurrent(hubId: string, tiers: { tier: SealedTierName; headers: SealedHeader[] }[], declared: DeclaredReaders[], db: Reader = this.db): Promise<void> {
    checkHeadersCurrent(await this.chainView(hubId, db), tiers, declared)
  }

  /**
   * {@link assertHeadersCurrent}, and nothing more: exactly one header per
   * declared group, at its current epoch. A tier whose readers are a rule (a
   * thread key) must not carry one more reader, nor an old epoch of one.
   */
  async assertHeadersExactly(hubId: string, tier: SealedTierName, headers: SealedHeader[], groups: GroupRef[], db: Reader = this.db): Promise<void> {
    checkHeadersExactly(await this.chainView(hubId, db), tier, headers, groups)
  }

  /**
   * Store a document's headers, replacing any it had (a write is a fresh DEK,
   * D5). Only ITS headers: a document is `(hub, type, doc)`, never a bare id
   * (see {@link docScope}).
   */
  async putHeaders(db: Writer, doc: DocRef, tiers: SealedTier[]): Promise<void> {
    await db.delete(sealedDocumentHeaders).where(and(docScope(doc), eq(sealedDocumentHeaders.docId, doc.doc)))
    const rows = tiers.flatMap(t => t.headers.map(h => ({
      hubId: doc.hub,
      docId: doc.doc,
      typeRef: doc.typeRef,
      schemaVersion: doc.schemaVersion,
      tier: h.tier,
      hk: h.hk,
      rid: h.rid,
      epoch: h.epoch,
      headSeq: h.head.seq,
      headHash: h.head.hash,
      enc: h.enc,
      ct: h.ct,
    })))
    if (rows.length > 0) await db.insert(sealedDocumentHeaders).values(rows)
  }

  /** The headers of `docIds`, documents of one type in one hub, by document id. */
  async headersOf(scope: DocScope, docIds: readonly string[], db: Reader = this.db): Promise<Map<string, SealedHeader[]>> {
    const out = new Map<string, SealedHeader[]>()
    if (docIds.length === 0) return out
    const rows = await db.select().from(sealedDocumentHeaders).where(and(docScope(scope), inArray(sealedDocumentHeaders.docId, [...docIds])))
    for (const r of rows) {
      const list = out.get(r.docId) ?? []
      list.push(rowToHeader(r))
      out.set(r.docId, list)
    }
    return out
  }

  /**
   * Delete documents' headers with the documents (no header outlives its
   * document) — and no other document's: `docIds` are of one type in one hub.
   */
  async deleteHeaders(db: Writer, scope: DocScope, docIds: readonly string[]): Promise<void> {
    if (docIds.length === 0) return
    await db.delete(sealedDocumentHeaders).where(and(docScope(scope), inArray(sealedDocumentHeaders.docId, [...docIds])))
  }

  /**
   * Re-wrap (#2961 A4, #3716): replace one header of one tier — or, with
   * `from` null, add one for the `admin` group — compare-and-set on the old
   * header (idempotent, resumable). The tier is in one of three places
   * (`source`): the generic table, a message row, or a thread-key generation.
   *
   * Nothing here can tell whether `to` wraps the same key as the tier, so only
   * someone who reads the tier may write its header:
   *
   * - a re-wrap: a member of the header's group as the chain derives it,
   *   holding a grant of the epoch it replaces (never a role manager outside
   *   it, never a platform wildcard `*`, which the chain does not know) —
   *   `rewrap_not_a_reader` for anyone else;
   * - a re-wrap through another header (`via`, #3716 ruling 2, #4035): a role
   *   manager holding the epoch of `via`, another header of a thread tier,
   *   re-wraps a header to its own group's current epoch when that group is
   *   provable — `admin`, or a group the generation's signed reader set names,
   *   as the crate verifies it (`generationReaders`); never on a message
   *   sealed straight to groups but to `admin`;
   * - an add (ruling 4 and its mirror): the `admin` group, to thread content
   *   with no header for it, by a member holding the epoch of one of the
   *   tier's headers; or, by a role manager, a group the generation's signed
   *   reader set names (#4035). Written by a caller without
   *   `hubs:manage-members`, an `admin` header is recorded as provisional
   *   ({@link provisionalAdminHeaders});
   * - a replacement (#4034 review F4): a role manager reading the tier through
   *   another of its headers writes its own `admin` header in a provisional
   *   one's place, at the current `admin` epoch, which clears the record;
   * - never a move to a thread generation (`to.hk = 2`, #3716 ruling 3): it
   *   needs a signed pending window (#4035), and the crate refuses it.
   *
   * A thread's CURRENT generation is never changed in place: re-wrapped or
   * widened, it would look fresh while a removed reader still holds its secret
   * (`thread_generation_current`; the pass mints the next one instead).
   */
  async replaceHeader(caller: string, doc: DocScope & { doc: string; schemaVersion?: number; thread?: string }, from: HeaderRef | null, to: SealedHeader, source: HeaderSource = 'document', { manager = true, via }: { manager?: boolean; via?: HeaderRef } = {}): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await holdHubForKeyWrite(tx, doc.hub)
      // Judged on the chain as it stands under the hub's key-write lock, so no
      // rotation lands between the check and the write.
      const view = await this.chainView(doc.hub, tx)
      const admin = resolveGroup(view.groups, ADMINS_GROUP)
      // A caller who does not manage roles has exactly one write here: adding
      // the `admin` group's header to thread content (the mirror of ruling 4).
      if (!manager && (from !== null || via !== undefined || source === 'document' || to.hk !== 1 || to.rid !== admin?.group)) {
        throw new ServiceError(403, "Without hubs:manage-members a device only adds the admin group's header to thread content", 'rewrap_not_a_reader')
      }
      const tier = await this.loadTier(tx, source, doc, to.tier)
      if (!tier) return false
      const H = tier.headers
      const key = source === 'document' ? null : provisionalKey(doc.hub, source, doc)
      const provisional = key ? await provisionalOf(tx, key) : null
      const replacing = from !== null && provisional !== null && from.hk === 1 && from.rid === provisional.rid && from.epoch === provisional.epoch
      if (from) {
        if (from.tier !== to.tier || from.hk !== to.hk || from.rid !== to.rid || to.epoch < from.epoch || (to.epoch === from.epoch && !replacing)) {
          throw new V2RejectedError('invalid_rewrap', 'A re-wrap keeps the tier and recipient and moves to a later epoch')
        }
        if (!H.some(h => sameHeader(h, from))) return false
      }
      if (to.hk === 1) {
        const current = view.groups.find(g => g.group === to.rid)
        if (!current || current.epoch !== to.epoch) {
          throw new V2RejectedError('stale_epoch', "A re-wrap moves a header to its group's current epoch")
        }
        if (view.memberless.has(to.rid)) {
          throw new V2RejectedError('epoch_memberless', `Group ${to.rid}'s current epoch was made while it had no members: no header may name it`)
        }
        if (view.unheld.has(to.rid)) {
          throw new V2RejectedError('epoch_unheld', `Group ${to.rid}'s current epoch is unheld (a restore lost its grants): no header may name it until it is rotated`)
        }
        this.refuseRotationPending(view, [to.rid])
        const holders = await grantHolders(tx, doc.hub, view)
        const holds = (user: string, h: Pick<SealedHeader, 'hk' | 'rid' | 'epoch'>) => h.hk === 1 && holders.get(epochKey(h.rid, h.epoch))?.has(user) === true
        const threadContent = source !== 'document'
        // A provisional admin header's replacement: opened through another of
        // the tier's headers, so it is the manager's own read of the tier.
        const replaces = replacing && manager && threadContent && to.rid === admin?.group
          && H.some(h => !sameHeader(h, from!) && holds(caller, h))
        // The groups the tier provably reads beyond `admin`: a stored signed
        // generation's reader set, as the crate verifies it (#4035) — never
        // the conversation's channel or assignee.
        const signed = async (): Promise<readonly string[]> => {
          if (!tier.generation) return []
          const [judged] = await this.generationProofs(view, [tier.generation])
          return judged?.adoptable ? judged.readers ?? [] : []
        }
        const provable = async (group: string) => group === admin?.group || (await signed()).includes(group)
        if (from && via) {
          // #3716 ruling 2: opened through another header of a thread tier.
          const opener = H.find(h => sameHeader(h, via))
          if (!threadContent || !opener || (via.hk === from.hk && via.rid === from.rid) || to.epoch === from.epoch) {
            throw new V2RejectedError('invalid_rewrap', 'A re-wrap through another header names another stored header of a thread tier and moves to a later epoch')
          }
          if (!holds(caller, opener)) {
            throw new ServiceError(403, 'Only a role manager holding the epoch of the header it opens the tier through re-wraps another', 'rewrap_not_a_reader')
          }
          if (!(await provable(to.rid))) {
            throw new V2RejectedError('reader_not_declared', `Group ${to.rid} is not provably a reader of this tier: only admin, or a group the generation's signed reader set names (#4035)`)
          }
        } else if (from) {
          if (to.epoch === from.epoch && !replaces) {
            throw new ServiceError(403, 'Only a role manager reading the tier through another of its headers replaces its provisional admin header', 'rewrap_not_a_reader')
          }
          if (!replaces && !holds(caller, from)) {
            throw new ServiceError(403, `Only a member of group ${to.rid} holding the epoch it replaces may re-wrap its header`, 'rewrap_not_a_reader')
          }
        } else {
          const declared = to.rid === admin?.group || (manager && (await signed()).includes(to.rid))
          if (!threadContent || !declared || H.some(h => h.hk === 1 && h.rid === to.rid) || H.some(h => h.hk !== 1)) {
            throw new V2RejectedError('reader_not_declared', `Only the admin group's header, or a group the generation's signed reader set names, is added to thread content sealed to groups that has none for it (#4035), never group ${to.rid}`)
          }
          if (!H.some(h => holds(caller, h))) {
            throw new ServiceError(403, 'Only a member holding the epoch of one of the tier\'s headers may add a reader', 'rewrap_not_a_reader')
          }
        }
        if (key && to.rid === admin?.group) {
          // The record follows the admin header: set by a non-manager's add,
          // carried by a re-wrap of the provisional header (still unchecked),
          // cleared when a manager writes its own in its place.
          if (from === null && !manager) await setProvisional(tx, key, to)
          else if (replaces) await clearProvisional(tx, key)
          else if (replacing) await setProvisional(tx, key, to)
        }
      } else {
        // #3716 ruling 3 (a message moved to a later generation) waits for a
        // signed pending window (#4035): the crate refuses it, and so does this.
        throw new V2RejectedError('invalid_rewrap', 'A header moves only to its own group\'s current epoch: a message is never moved to a later thread generation (#4035)')
      }
      const next = from ? H.map(h => (sameHeader(h, from) ? to : h)) : [...H, to]
      await tier.write(next)
      return true
    })
  }

  /**
   * One stored tier's headers, the thread readers it is judged against, and
   * how to write them back, by source. A message or a generation is locked
   * for the compare-and-set; a thread's current generation is refused.
   */
  private async loadTier(tx: Tx, source: HeaderSource, doc: DocScope & { doc: string; schemaVersion?: number; thread?: string }, tierNumber: number): Promise<StoredTierRef | null> {
    if (source === 'document') {
      const rows = await tx.select().from(sealedDocumentHeaders)
        .where(and(docScope(doc), eq(sealedDocumentHeaders.docId, doc.doc), eq(sealedDocumentHeaders.tier, tierNumber)))
      if (rows.length === 0) return null
      const schemaVersion = rows[0]!.schemaVersion
      return {
        headers: rows.map(rowToHeader),
        readers: [],
        thread: null,
        write: async (headers) => {
          await tx.delete(sealedDocumentHeaders).where(and(docScope(doc), eq(sealedDocumentHeaders.docId, doc.doc), eq(sealedDocumentHeaders.tier, tierNumber)))
          await tx.insert(sealedDocumentHeaders).values(headers.map(h => ({
            hubId: doc.hub, docId: doc.doc, typeRef: doc.typeRef, schemaVersion,
            tier: h.tier, hk: h.hk, rid: h.rid, epoch: h.epoch, headSeq: h.head.seq, headHash: h.head.hash, enc: h.enc, ct: h.ct,
          })))
        },
      }
    }
    if (source === 'message') {
      if (doc.typeRef !== MESSAGE_DOC_TYPE || !doc.thread || tierNumber !== SEALED_TIER_NUMBER.message) {
        throw new V2RejectedError('invalid_rewrap', 'A message header is the message tier of a message of its thread')
      }
      const [row] = await tx.select({ headers: messages.headers, channelType: conversations.channelType, assignedTo: conversations.assignedTo })
        .from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(and(eq(messages.id, doc.doc), eq(messages.conversationId, doc.thread), eq(conversations.hubId, doc.hub), eq(messages.cryptoFormat, CRYPTO_FORMAT_V2)))
        .for('update', { of: messages })
      if (!row) return null
      const thread = doc.thread
      return {
        headers: row.headers as SealedHeader[],
        readers: threadReadersFor(row.channelType, row.assignedTo),
        thread,
        write: async (headers) => { await tx.update(messages).set({ headers }).where(eq(messages.id, doc.doc)) },
      }
    }
    if (doc.typeRef !== THREAD_KEY_DOC_TYPE || doc.schemaVersion === undefined || tierNumber !== SEALED_TIER_NUMBER['thread-key']) {
      throw new V2RejectedError('invalid_rewrap', "A generation's header is the thread-key tier of its generation")
    }
    const gens = await tx.select().from(threadKeyGenerations)
      .where(and(eq(threadKeyGenerations.threadId, doc.doc), eq(threadKeyGenerations.hubId, doc.hub)))
      .orderBy(desc(threadKeyGenerations.gen)).for('update')
    const row = gens.find(g => g.gen === doc.schemaVersion)
    if (!row) return null
    if (row.gen === gens[0]!.gen) {
      throw new V2RejectedError('thread_generation_current', "A thread's current generation is replaced by minting the next, never changed in place")
    }
    const [conv] = await tx.select({ channelType: conversations.channelType, assignedTo: conversations.assignedTo }).from(conversations).where(eq(conversations.id, doc.doc))
    const sealed = row.sealed as SealedTier
    return {
      headers: sealed.headers,
      generation: row.signer === null ? undefined : rowToGeneration(row),
      readers: conv ? threadReadersFor(conv.channelType, conv.assignedTo) : [],
      thread: doc.doc,
      write: async (headers) => {
        await tx.update(threadKeyGenerations).set({ sealed: { ...sealed, headers } })
          .where(and(eq(threadKeyGenerations.threadId, doc.doc), eq(threadKeyGenerations.gen, row.gen)))
      },
    }
  }

  /** Headers at an epoch older than their group's current one in the generic table: the iOS and Android jobs' queue until #3654 moves them to {@link headerWork}. */
  async staleHeaders(hubId: string, limit = 200): Promise<{ doc: DocRef; header: SealedHeader }[]> {
    const { groups, unheld } = await this.chainView(hubId)
    const out: { doc: DocRef; header: SealedHeader }[] = []
    // A group whose current epoch is unheld (#3729) takes no re-wrap until it
    // is rotated: every one would be refused (`epoch_unheld`).
    for (const g of groups.filter(x => !unheld.has(x.group))) {
      const rows = await this.db
        .select()
        .from(sealedDocumentHeaders)
        .where(and(
          eq(sealedDocumentHeaders.hubId, hubId),
          eq(sealedDocumentHeaders.hk, 1),
          eq(sealedDocumentHeaders.rid, g.group),
          ne(sealedDocumentHeaders.tier, SEALED_TIER_NUMBER['thread-key']),
          lt(sealedDocumentHeaders.epoch, g.epoch),
        ))
        .limit(limit)
      for (const r of rows) out.push({ doc: { hub: r.hubId, typeRef: r.typeRef, doc: r.docId, schemaVersion: r.schemaVersion }, header: rowToHeader(r) })
    }
    return out.slice(0, limit)
  }

  /**
   * One page of the re-wrap pass (#3716) for `caller`: the work it can do in
   * the next `limit` documents (with `documents`: a role manager), then
   * threads, after `cursor`. Every header
   * source is walked — the generic table, then each thread's generations and
   * messages — and the cursor, not the work done, advances the pass, so work
   * no device does never blocks what follows it.
   *
   * Ruling 1: a stale header nobody can move — its group's current epoch is
   * memberless, or no current member holds its epoch and no admin can re-wrap
   * it through the tier's `admin` header — is deleted here, while the tier
   * keeps another header. The rule reads only clear columns and the chain.
   *
   * A caller who does not manage roles (`manager` false: a responder) is
   * served exactly one kind of work — adding the `admin` group's header to a
   * thread tier that lacks it (the mirror of ruling 4) — and the pass deletes
   * nothing for them: no generic document, no re-wrap or mint.
   */
  async headerWork(hubId: string, caller: string, cursor?: string, { manager = true, limit = HEADER_WORK_PAGE, messageLimit = HEADER_WORK_MESSAGES }: { manager?: boolean; limit?: number; messageLimit?: number } = {}): Promise<HeaderWorkResponse> {
    return this.db.transaction(async (tx) => {
      await holdHubForKeyWrite(tx, hubId)
      // The restore hold (#3729 rule 7): who holds which epoch is judged from
      // a chain that may still be short, and ruling 1's deletions cannot be
      // undone, so the pass waits for the hold to be lifted.
      await assertNotHeld(tx, hubId, 'The re-wrap pass waits')
      const view = await this.chainView(hubId, tx)
      const ctx: WorkContext = { hubId, caller, view, manager, holders: await grantHolders(tx, hubId, view) }
      if (cursor === undefined || cursor.startsWith('d:')) {
        if (!manager) return this.threadWork(tx, ctx, null, limit, messageLimit)
        return this.documentWork(tx, ctx, cursor ? cursor.slice(2) : null, limit)
      }
      if (cursor.startsWith('t:')) return this.threadWork(tx, ctx, cursor.slice(2) ? { thread: cursor.slice(2), message: null } : null, limit, messageLimit)
      if (cursor.startsWith('m:')) {
        const [thread, message] = cursor.slice(2).split(CURSOR_SEP)
        if (thread && message) return this.threadWork(tx, ctx, { thread, message }, limit, messageLimit)
      }
      throw new ServiceError(400, 'Not a cursor this pass issued', 'invalid_cursor')
    })
  }

  private async documentWork(tx: Tx, ctx: WorkContext, after: string | null, limit: number): Promise<HeaderWorkResponse> {
    // A tier needs the pass when a header is below its group's current epoch,
    // or names a lapsed group, whose header never is but stays pending (F2a).
    const stale = ctx.view.groups.map(g => ctx.view.lapsed.has(g.group)
      ? eq(sealedDocumentHeaders.rid, g.group)
      : and(eq(sealedDocumentHeaders.rid, g.group), lt(sealedDocumentHeaders.epoch, g.epoch)))
    // One key per tier, in a byte order: `typeRef ␟ docId ␟ tier` (US is outside the id profile).
    const key = sql<string>`(${sealedDocumentHeaders.typeRef} || chr(31) || ${sealedDocumentHeaders.docId} || chr(31) || ${sealedDocumentHeaders.tier}::text) COLLATE "C"`
    const tiers = stale.length === 0 ? [] : await tx.selectDistinct({ key, typeRef: sealedDocumentHeaders.typeRef, docId: sealedDocumentHeaders.docId, tier: sealedDocumentHeaders.tier })
      .from(sealedDocumentHeaders)
      .where(and(
        eq(sealedDocumentHeaders.hubId, ctx.hubId),
        eq(sealedDocumentHeaders.hk, 1),
        or(...stale),
        after === null ? undefined : sql`${key} > ${after}`,
      ))
      .orderBy(key)
      .limit(limit)
    const out: HeaderWorkResponse = { items: [], cursor: tiers.length < limit ? 't:' : `d:${tiers.at(-1)!.key}`, deleted: 0, waiting: 0, lapsed: 0 }
    for (const t of tiers) {
      const rows = await tx.select().from(sealedDocumentHeaders).where(and(
        eq(sealedDocumentHeaders.hubId, ctx.hubId), eq(sealedDocumentHeaders.typeRef, t.typeRef), eq(sealedDocumentHeaders.docId, t.docId), eq(sealedDocumentHeaders.tier, t.tier),
      ))
      const doc: DocRef = { hub: ctx.hubId, typeRef: t.typeRef, doc: t.docId, schemaVersion: rows[0]!.schemaVersion }
      const judged = judgeTier(ctx, rows.map(rowToHeader), { source: 'document', readers: [] })
      for (const h of judged.deleted) {
        await tx.delete(sealedDocumentHeaders).where(and(
          eq(sealedDocumentHeaders.hubId, ctx.hubId), eq(sealedDocumentHeaders.typeRef, t.typeRef), eq(sealedDocumentHeaders.docId, t.docId),
          eq(sealedDocumentHeaders.tier, h.tier), eq(sealedDocumentHeaders.hk, h.hk), eq(sealedDocumentHeaders.rid, h.rid),
        ))
      }
      out.deleted += judged.deleted.length
      out.waiting += judged.waiting
      out.lapsed += judged.lapsed
      out.items.push(...judged.items.map(i => ({ ...i, source: 'document' as const, doc, tier: t.tier })))
    }
    return out
  }

  /**
   * Thread pages: up to `limit` threads and `messageLimit` messages a page, so
   * one page's cost is bounded however long a thread is (#4034 review F2). A
   * thread cut short resumes at its next message (`m:` cursor), its
   * generations already judged.
   */
  private async threadWork(tx: Tx, ctx: WorkContext, after: { thread: string; message: string | null } | null, limit: number, messageLimit: number): Promise<HeaderWorkResponse> {
    const resume = after?.message ? after : null
    const threads = await tx.selectDistinct({ id: threadKeyGenerations.threadId, channelType: conversations.channelType, assignedTo: conversations.assignedTo })
      .from(threadKeyGenerations).innerJoin(conversations, eq(conversations.id, threadKeyGenerations.threadId))
      .where(and(
        eq(threadKeyGenerations.hubId, ctx.hubId),
        after === null ? undefined : resume ? gte(threadKeyGenerations.threadId, resume.thread) : gt(threadKeyGenerations.threadId, after.thread),
      ))
      .orderBy(asc(threadKeyGenerations.threadId))
      .limit(limit)
    const out: HeaderWorkResponse = { items: [], cursor: threads.length < limit ? null : `t:${threads.at(-1)!.id}`, deleted: 0, waiting: 0, lapsed: 0 }
    // The page's non-current signed generations, judged by the crate in one
    // call (#4035): whether each adopts, and the signed reader set it proves.
    // The pass takes a target from that set alone.
    const pageGens = threads.length === 0 ? [] : await tx.select().from(threadKeyGenerations)
      .where(inArray(threadKeyGenerations.threadId, threads.map(t => t.id)))
      .orderBy(asc(threadKeyGenerations.threadId), asc(threadKeyGenerations.gen))
    const latest = new Map<string, number>()
    for (const g of pageGens) latest.set(g.threadId, Math.max(latest.get(g.threadId) ?? 0, g.gen))
    const toJudge = pageGens.filter(g => g.signer !== null && g.gen !== latest.get(g.threadId))
    const proofs = await this.generationProofs(ctx.view, toJudge.map(rowToGeneration))
    const proofOf = new Map(toJudge.map((g, i) => [`${g.threadId}:${g.gen}`, proofs[i]!]))
    let budget = messageLimit
    for (const t of threads) {
      const resumed = resume !== null && t.id === resume.thread
      const readers = threadReadersFor(t.channelType, t.assignedTo)
      const thread = { thread: t.id, channelType: t.channelType, assignedTo: t.assignedTo }
      const gens = pageGens.filter(g => g.threadId === t.id)
      const current = gens.at(-1)!
      const fetched = await tx.select({ id: messages.id, headers: messages.headers }).from(messages)
        .where(and(
          eq(messages.conversationId, t.id),
          eq(messages.cryptoFormat, CRYPTO_FORMAT_V2),
          resumed ? gt(messages.id, resume.message!) : undefined,
        ))
        .orderBy(asc(messages.id))
        .limit(budget + 1)
      const more = fetched.length > budget
      const rows = fetched.slice(0, budget)
      budget -= rows.length
      const provisional = await provisionalForThread(tx, ctx.hubId, t.id, rows.map(m => m.id))
      let mint = false
      let currentWaiting = 0
      for (const g of resumed ? [] : gens) {
        const sealed = g.sealed as SealedTier
        // A signed generation adopts on its signed reader set, not its served
        // headers (#4044), so ruling 1 may delete from one the crate finds
        // adoptable — and it proves the targets of rulings 2 and 4 (#4035).
        // One the crate does not find adoptable is left alone.
        const judgedProof = g.signer === null || g.gen === current.gen ? undefined : proofOf.get(`${t.id}:${g.gen}`)
        const proof = judgedProof?.adoptable && judgedProof.readers ? { generation: rowToGeneration(g), signed: judgedProof.readers } : undefined
        const deletable = g.gen === current.gen || g.signer === null || proof !== undefined
        const judged = judgeTier(ctx, sealed.headers, { source: 'generation', readers, provisional: provisional.get(`generation:${t.id}:${g.gen}`), deletable, proof })
        if (g.gen === current.gen) {
          // Never changed in place: any work on it is done by minting the next.
          mint ||= judged.items.length > 0 || judged.unmovable.length > 0 || judged.blocked
          currentWaiting = judged.waiting
          out.lapsed += judged.lapsed
          continue
        }
        if (judged.deleted.length > 0) {
          const gone = new Set(judged.deleted)
          const trimmed = { ...sealed, headers: sealed.headers.filter(h => !gone.has(h)) }
          // A deletion never leaves a signed generation the crate's adoption
          // check refuses: asked again of the generation without them.
          const [after] = proof ? await this.generationProofs(ctx.view, [{ record: rowToRecord(g), sealed: trimmed }]) : [undefined]
          if (after === undefined || after.adoptable) {
            await tx.update(threadKeyGenerations).set({ sealed: trimmed })
              .where(and(eq(threadKeyGenerations.threadId, t.id), eq(threadKeyGenerations.gen, g.gen)))
            out.deleted += judged.deleted.length
          } else {
            out.waiting += judged.deleted.length
          }
        }
        out.waiting += judged.waiting
        out.lapsed += judged.lapsed
        const doc = generationDocRef(ctx.hubId, t.id, g.gen)
        out.items.push(...judged.items.map(i => ({ ...i, source: 'generation' as const, doc, tier: SEALED_TIER_NUMBER['thread-key'] })))
      }
      for (const m of rows) {
        const headers = m.headers as SealedHeader[]
        const doc = messageDocRef(ctx.hubId, t.id, m.id)
        const base = { source: 'message' as const, doc, tier: SEALED_TIER_NUMBER.message }
        // A message sealed to a thread generation is never moved to a later one
        // until the reader set is signed (#3716 ruling 3, #4035). Nor is it
        // counted as pending when its generation is one a removed member held
        // (#4034 review F2b): whether it was sealed after a holder of that
        // generation departed is not in anything the server stores. The
        // generation's headers say nothing once re-wrapped, and the chain's
        // answer at the message's head is a replay of its history the crate
        // does not offer. #4035 closes the window itself.
        if (headers.some(h => h.hk === 2)) continue
        const judged = judgeTier(ctx, headers, { source: 'message', readers, provisional: provisional.get(`message:${m.id}:0`) })
        if (judged.deleted.length > 0) {
          const gone = new Set(judged.deleted)
          await tx.update(messages).set({ headers: headers.filter(h => !gone.has(h)) }).where(eq(messages.id, m.id))
          out.deleted += judged.deleted.length
        }
        out.waiting += judged.waiting
        out.lapsed += judged.lapsed
        out.items.push(...judged.items.map(i => ({ ...i, ...base })))
      }
      if (mint && ctx.manager && holdsAny(ctx, (current.sealed as SealedTier).headers, ctx.caller)) {
        out.items.push({ source: 'generation', kind: 'mint', doc: generationDocRef(ctx.hubId, t.id, current.gen), tier: SEALED_TIER_NUMBER['thread-key'], headers: [], to: thread })
      } else {
        // The current generation's stale headers no device asking can move,
        // and a mint this device cannot make (it reads none of its headers):
        // pending, not silent (#4034 review F3).
        out.waiting += currentWaiting + (mint && ctx.manager ? 1 : 0)
      }
      if (more) {
        out.cursor = `m:${t.id}${CURSOR_SEP}${rows.at(-1)!.id}`
        return out
      }
      if (budget === 0 && t !== threads.at(-1)) {
        out.cursor = `t:${t.id}`
        return out
      }
    }
    return out
  }

  /**
   * The crate's verdict on stored generations (#4035): whether each passes every
   * reader's adoption check over its stored headers, and the signed reader set
   * it proves. The pass and the re-wrap route take a provable target from this
   * alone, never from the conversation's channel or assignee.
   */
  async generationProofs(view: Pick<ChainView, 'chain'>, generations: ThreadGeneration[]): Promise<GenerationReaders[]> {
    if (generations.length === 0) return []
    return crate(() => v2ServerCall('generationReaders', { chain: view.chain, generations })).results
  }

  // --- Hub vocabulary (#2961 "The hub key today, and the move") ---

  /**
   * Store a hub-vocabulary value's headers — a tag, team or hub role, sealed
   * by a member's device to `members` — after the write guard: its one tier is
   * `hub`, and it carries exactly one header, for `members` at that group's
   * current epoch per the chain — no other reader (`reader_not_declared`), no
   * older epoch (`stale_epoch`) — and not while `members` awaits a removal
   * rotation (`rotation_pending`): a departed member still holds its current
   * epoch. The crate's keyring refuses that seal on the device; the server
   * applies the same rule, rather than relying on every client to. Run it in
   * the transaction that writes the row's blob.
   */
  async putHubValue(tx: Tx, hubId: string, type: HubValueType, docId: string, sealed: HubTier): Promise<void> {
    if (sealed.headers.some(h => h.tier !== SEALED_TIER_NUMBER.hub)) {
      throw new V2RejectedError('tier_mismatch', 'Every header of a hub value is at the hub tier')
    }
    if (!sealedBlobWithin(sealed.blob, SEALED_PLAINTEXT_MAX_BYTES[type])) {
      throw new ServiceError(413, `A sealed ${type} is larger than ${SEALED_PLAINTEXT_MAX_BYTES[type]} bytes of plaintext`, 'sealed_too_large')
    }
    await holdHubForKeyWrite(tx, hubId)
    const view = await this.chainView(hubId, tx)
    checkHeadersExactly(view, 'hub', sealed.headers, [MEMBERS_GROUP])
    this.refuseRotationPending(view, sealed.headers.map(h => h.rid))
    await this.putHeaders(tx, { hub: hubId, typeRef: type, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION }, [sealed])
  }

  /** Each hub value's stored tier, by document id, as a read returns it. */
  async hubValues(hubId: string, type: HubValueType, rows: readonly { id: string; sealedBlob: string }[], db: Reader = this.db): Promise<Map<string, StoredSealedTier>> {
    const headers = await this.headersOf({ hub: hubId, typeRef: type }, rows.map(r => r.id), db)
    return new Map(rows.map(r => [r.id, {
      format: CRYPTO_FORMAT_V2,
      tier: SEALED_TIER_NUMBER.hub,
      blob: r.sealedBlob,
      headers: (headers.get(r.id) ?? []).filter(h => h.tier === SEALED_TIER_NUMBER.hub),
    }]))
  }

  // --- sealFor (§2.7 "Server-written headers") ---

  /**
   * Seal server-written content (inbound messages, voicemail, transcription)
   * to the chain-signed current epochs of `groups` and/or the current
   * generation of `threads`. The plaintext never leaves this call except
   * sealed; the server holds no secret that opens the result.
   */
  async sealFor(hubId: string, doc: DocRef, tier: SealedTierName, plaintext: Uint8Array, readers: { groups?: GroupRef[]; threads?: ThreadGenerationRecord[] }, db: Reader = this.db, view?: ChainView, inbound = false): Promise<SealedTier> {
    const chain = view?.chain ?? await this.chainInput(db, hubId)
    // Nothing is sealed to an epoch the grant index leaves unheld (#3729).
    const existing = view?.existing ?? await this.grantIndex(hubId, db)
    // The plaintext crosses the FFI as bytes, never as a hex string (#3247).
    return crate(() => v2ServerSealFor({
      chain,
      existing,
      doc,
      tier,
      groups: readers.groups ?? [],
      threads: readers.threads ?? [],
      inbound,
    }, plaintext))
  }

  // --- Thread keys (§2.7) ---

  /** Every generation of `threadId`, in order. */
  async generations(threadId: string, db: Reader = this.db): Promise<ThreadGeneration[]> {
    const rows = await db.select().from(threadKeyGenerations).where(eq(threadKeyGenerations.threadId, threadId)).orderBy(asc(threadKeyGenerations.gen))
    return rows.map(r => ({
      record: rowToRecord(r),
      sealed: r.sealed as SealedTier,
    }))
  }

  /** The current (latest) generation's record, or `null` for a thread with none. */
  async currentGeneration(threadId: string, db: Reader = this.db): Promise<ThreadGenerationRecord | null> {
    const [r] = await db.select().from(threadKeyGenerations).where(eq(threadKeyGenerations.threadId, threadId)).orderBy(desc(threadKeyGenerations.gen)).limit(1)
    return r ? rowToRecord(r) : null
  }

  /**
   * Whether `threadId`'s current generation still serves its readers: its
   * thread-key tier is sealed to exactly `readers`, each at its current epoch
   * per the chain, and its signer may still have something new sealed to it —
   * the signing device is active, the signer holds a hub permission, and it is
   * a member of one of the generation's signed reader groups now
   * (`threadSignerCurrent`, the crate rule a client's freshness check shares;
   * #4035).
   * A claim changes the readers, a removal rotates a group, and a signer's
   * departure ends what their generation takes; each leaves it stale until a
   * client mints the next, and inbound content meanwhile is sealed to the
   * reader groups (#3247).
   */
  async currentGenerationIfFresh(view: ChainView, threadId: string, readers: GroupRef[], db: Reader = this.db): Promise<ThreadGenerationRecord | null> {
    return (await this.freshGeneration(view, threadId, readers, db))?.record ?? null
  }

  /** {@link currentGenerationIfFresh}, with the groups its secret is sealed to. */
  private async freshGeneration(view: ChainView, threadId: string, readers: GroupRef[], db: Reader): Promise<{ record: ThreadGenerationRecord; groups: string[] } | null> {
    const [r] = await db.select().from(threadKeyGenerations).where(eq(threadKeyGenerations.threadId, threadId)).orderBy(desc(threadKeyGenerations.gen)).limit(1)
    if (!r) return null
    const headers = (r.sealed as SealedTier).headers
    try {
      checkHeadersExactly(view, 'thread-key', headers, readers)
    } catch (err) {
      if (err instanceof V2RejectedError) return null
      throw err
    }
    const record = rowToRecord(r)
    // Generation 1 is the server's own (unsigned), so only a signed one has a
    // signer who can leave.
    if (record.signer !== null && !crate(() => v2ServerCall('threadSignerCurrent', { chain: view.chain, record })).current) return null
    return { record, groups: headers.map(h => h.rid) }
  }

  /**
   * Refuse a user's write that would be readable through any of `groups` while
   * that group awaits a removal rotation (`rotation_pending`): a departed
   * member can still hold its current epoch, and so whatever is sealed to it —
   * directly, or through a thread key whose secret is sealed to it. The same
   * rule a client's keyring applies to a group or thread generation it seals
   * to; the server applies it to content that exists only in the app — every
   * hub vocabulary value ({@link putHubValue}), and a message on a thread no
   * carrier transmits — rather than relying on every client, including one
   * that has not yet seen the removal, to.
   *
   * Content a carrier already sees in clear is sealed regardless (#3247,
   * operator ruling): a caller's inbound message, and a reply the carrier
   * transmits to them. Refusing to seal what the carrier can read buys no
   * confidentiality and costs a caller their reply. The re-wrap pass after the
   * rotation moves such a message to the next generation, or its headers to the
   * new epoch ({@link headerWork}, #3716).
   */
  private refuseRotationPending(view: ChainView, groups: readonly string[]): void {
    const held = groups.find(g => view.pendingRotation.has(g))
    if (held) {
      throw new V2RejectedError('rotation_pending', `Group ${held} awaits rotation after a removal: nothing more is sealed to it until an admin rotates it`)
    }
  }

  /**
   * A client-sealed message straight to the thread's groups (hk 1): exactly the
   * declared readers at their current epochs — and, with `refusePending` (a
   * message no carrier transmits), none awaiting a removal rotation.
   */
  async assertUserSealedToGroups(hubId: string, headers: SealedHeader[], readers: GroupRef[], db: Reader, { refusePending }: PendingRule): Promise<void> {
    const view = await this.chainView(hubId, db)
    checkHeadersExactly(view, 'message', headers, readers)
    if (refusePending) this.refuseRotationPending(view, headers.map(h => h.rid))
  }

  /**
   * Seal server-written content of a thread (an inbound message, the carrier
   * copy of an outbound one): to the thread's current generation while it is
   * fresh, and otherwise straight to `readers` at their current epochs. A
   * stale generation is still held by whoever could read it before — a
   * departed member whose group has since rotated, or the responders of a
   * thread now claimed — so nothing new is sealed to it; the header names the
   * groups instead until a client mints the next generation. With
   * `refusePending` (a user's message no carrier transmits) it is refused like
   * the client's own seal would be while a reader group awaits a removal
   * rotation; what a carrier transmits is sealed regardless. `inbound` (a
   * caller's message) is what the crate still seals while the `admin` group's
   * current epoch is memberless, to the readers that have members (#3725).
   */
  async sealToThread(hubId: string, threadId: string, doc: DocRef, plaintext: Uint8Array, readers: GroupRef[], db: Reader, { refusePending }: PendingRule, inbound = false): Promise<SealedTier> {
    const view = await this.chainView(hubId, db)
    const fresh = await this.freshGeneration(view, threadId, readers, db)
    if (refusePending) {
      this.refuseRotationPending(view, fresh ? fresh.groups : readers.flatMap(r => resolveGroup(view.groups, r)?.group ?? []))
    }
    return this.sealFor(hubId, doc, 'message', plaintext, fresh ? { threads: [fresh.record] } : { groups: readers }, db, view, inbound)
  }

  /**
   * Refuse a client-sealed `message` tier unless its one header is the
   * thread's current generation and that generation is fresh: a client seals
   * only to a generation it can verify (`thread_unsigned_seal` refuses
   * generation 1 in the crate), and never to one its readers have outgrown.
   * With `refusePending` (a message no carrier transmits), not while a reader
   * group awaits a removal rotation either.
   */
  async assertSealedToFreshThread(hubId: string, threadId: string, sealed: SealedTier, readers: GroupRef[], db: Reader, { refusePending }: PendingRule): Promise<void> {
    if (sealed.tier !== SEALED_TIER_NUMBER.message) throw new V2RejectedError('tier_mismatch', 'A message is the message tier')
    const view = await this.chainView(hubId, db)
    const fresh = await this.freshGeneration(view, threadId, readers, db)
    if (!fresh) throw new V2RejectedError('thread_stale', 'The thread has no fresh generation: mint the next one, then seal to it')
    const { rid } = crate(() => v2ServerCall('threadRid', { hub: hubId, thread: threadId }))
    const gen = fresh.record.gen
    const ok = sealed.headers.length === 1 && sealed.headers.every(h => h.hk === 2 && h.rid === rid && h.epoch === gen && h.tier === SEALED_TIER_NUMBER.message)
    if (!ok) throw new V2RejectedError('thread_stale', `A message is sealed to the thread's current generation ${gen} and nothing else`)
    // "Fresh" compares epochs, and between a removal and its rotation the
    // current epoch is still the one the departed member holds.
    if (refusePending) this.refuseRotationPending(view, fresh.groups)
  }

  /**
   * Mint generation 1 for a new thread (rule 1): the crate mints, seals the
   * secret to `readers` and wipes it in one call; only the public key, the
   * record and the sealed tier come back.
   */
  async mintGeneration1(tx: Tx, hubId: string, threadId: string, readers: GroupRef[]): Promise<ThreadGenerationRecord> {
    await holdHubForKeyWrite(tx, hubId)
    const chain = await this.chainInput(tx, hubId)
    const existing = await this.grantIndex(hubId, tx)
    const minted: MintedGeneration1 = crate(() => v2ServerCall('mintThreadGen1', { chain, thread: threadId, readers, existing }))
    await tx.insert(threadKeyGenerations).values({
      hubId,
      threadId,
      gen: 1,
      cryptoFormat: minted.record.format,
      pk: minted.record.pk,
      signer: null,
      signerUser: null,
      headSeq: null,
      headHash: null,
      signerUserHeadSeq: null,
      signerUserHeadHash: null,
      readers: null,
      sig: null,
      sealed: minted.sealed,
    })
    return minted.record
  }

  /**
   * Store a client-minted generation (rules 3, 4): its record verifies against
   * the chain and its signer is entitled now, its thread-key tier is sealed to
   * `admins` (`thread_admins_omitted` — an admin can always read what a user
   * creates), it is the next generation, its signer is the caller, and its
   * thread-key tier is sealed to exactly `readers` at their current epochs.
   * A racing mint loses on `(thread_id, gen)` with a 409; the loser re-reads.
   * Run it in the transaction that holds the thread's row, so the readers
   * cannot change between the check and the write.
   */
  async putGeneration(tx: Tx, hubId: string, caller: string, threadId: string, generation: ThreadGeneration, readers: GroupRef[]): Promise<void> {
    const { record } = generation
    if (record.thread !== threadId) throw new V2RejectedError('thread_mismatch', 'The generation names another thread')
    if (record.signerUser !== caller) throw new ServiceError(403, 'A generation is uploaded by its signer')
    if (!sealedBlobWithin(generation.sealed.blob, SEALED_PLAINTEXT_MAX_BYTES['thread-key'])) {
      throw new ServiceError(413, 'A thread key generation seals one 32-byte secret', 'sealed_too_large')
    }
    if (!readers.some(r => 'kind' in r && r.kind === ADMINS_GROUP.kind && r.subject === ADMINS_GROUP.subject)) {
      throw new V2RejectedError('thread_admins_omitted', 'A thread key is always sealed to admins')
    }
    await holdHubForKeyWrite(tx, hubId)
    const view = await this.chainView(hubId, tx)
    // The crate's guard first, so a generation that omits admins is refused
    // by that name rather than as a missing declared reader. It also refuses
    // a signed reader set other than the thread rule's groups, and a header
    // outside it (`thread_readers_mismatch`, #4035).
    crate(() => v2ServerCall('verifyGeneration', { chain: view.chain, generation, readers }))
    checkHeadersExactly(view, 'thread-key', generation.sealed.headers, readers)
    const signerIsReader = readers.some(ref => resolveGroup(view.groups, ref)?.members.includes(caller))
    if (!signerIsReader) {
      throw new V2RejectedError('thread_mint_not_reader', 'The generation signer is not a current member of any declared reader group')
    }
    const current = await this.currentGeneration(threadId, tx)
    if (record.gen !== (current?.gen ?? 0) + 1) {
      throw new ServiceError(409, `Generation ${record.gen} does not follow ${current?.gen ?? 0}`, 'thread_generation_conflict')
    }
    const inserted = await tx.insert(threadKeyGenerations).values({
      hubId,
      threadId,
      gen: record.gen,
      cryptoFormat: record.format,
      pk: record.pk,
      signer: record.signer,
      signerUser: record.signerUser,
      headSeq: record.head?.seq ?? null,
      headHash: record.head?.hash ?? null,
      signerUserHeadSeq: record.signerUserHead?.seq ?? null,
      signerUserHeadHash: record.signerUserHead?.hash ?? null,
      readers: record.readers,
      sig: record.sig,
      sealed: generation.sealed,
    }).onConflictDoNothing().returning({ g: threadKeyGenerations.gen })
    if (inserted.length === 0) throw new ServiceError(409, `Generation ${record.gen} already exists`, 'thread_generation_conflict')
  }
}

/**
 * Whether a user's write is refused while a group it is sealed to awaits a
 * removal rotation (`rotation_pending`): `true` for content that exists only
 * in the app, `false` for content a carrier already transmits in clear.
 */
export interface PendingRule {
  refusePending: boolean
}

/** A hub's verified chain and its groups' current epochs, as one operation reads them. */
export interface ChainView {
  chain: HubChainInput
  /** The grant index read with the chain: what `unheld` was judged from, and what a seal in the same operation judges again. */
  existing: GroupGrantIndex[]
  head: { seq: number; hash: string }
  groups: CurrentEpochGroup[]
  /** The groups awaiting a rotation (`rotation_pending`), from the same verification. */
  pendingRotation: ReadonlySet<string>
  /** The groups whose current epoch is memberless: no header may name one (`epoch_memberless`), from the same verification. */
  memberless: ReadonlySet<string>
  /** The groups whose subject has left the hub: nobody can rotate them, and nobody current reads them (#4034 review F2a). */
  lapsed: ReadonlySet<string>
  /**
   * The groups whose current epoch the grant index leaves unheld (#3729 rule
   * 2: a restore lost its grants): no header may name one, and a write that
   * declares one as a reader is refused (`epoch_unheld`) until it is rotated.
   */
  unheld: ReadonlySet<string>
}

/**
 * The write guard over a chain view: every declared group has a header at its
 * current epoch, except a group whose current epoch is memberless — the crate
 * seals nothing to one (#2961 ruling on empty groups), so a header naming one
 * is refused (`epoch_memberless`), and so is a tier left with no declared
 * reader at all. While the `admin` group's current epoch is memberless every
 * write is refused (`epoch_memberless`), whichever groups it names: admins
 * read every tier, and the crate seals nothing in such a hub (#3725), so a
 * tier that arrives anyway came from a client that skipped the crate's rule.
 * An unheld current epoch (#3729 rule 2) is refused the same way
 * (`epoch_unheld`) — but a write declaring one as a reader is refused rather
 * than written without its header: the group has members, who would never be
 * given one.
 */
function checkHeadersCurrent(view: Pick<ChainView, 'groups' | 'memberless' | 'unheld'>, tiers: { tier: SealedTierName; headers: SealedHeader[] }[], declared: DeclaredReaders[]): void {
  const admins = resolveGroup(view.groups, ADMINS_GROUP)
  if (admins && view.memberless.has(admins.group)) {
    throw new V2RejectedError('epoch_memberless', `The admin group ${admins.group} has a memberless current epoch: no tier is written until it is rotated`)
  }
  if (admins && view.unheld.has(admins.group)) {
    throw new V2RejectedError('epoch_unheld', `The admin group ${admins.group}'s current epoch is unheld (a restore lost its grants): no tier is written until it is rotated`)
  }
  for (const d of declared) {
    const t = tiers.find(x => x.tier === d.tier)
    if (!t) throw new V2RejectedError('missing_tier', `The write carries no ${d.tier} tier`)
    const memberless = t.headers.find(h => h.hk === 1 && view.memberless.has(h.rid))
    if (memberless) {
      throw new V2RejectedError('epoch_memberless', `The ${d.tier} tier has a header for group ${memberless.rid}, whose current epoch was made while it had no members`)
    }
    const unheld = t.headers.find(h => h.hk === 1 && view.unheld.has(h.rid))
    if (unheld) {
      throw new V2RejectedError('epoch_unheld', `The ${d.tier} tier has a header for group ${unheld.rid}, whose current epoch is unheld`)
    }
    let readers = 0
    for (const ref of d.groups) {
      const g = resolveGroup(view.groups, ref)
      if (!g) throw new V2RejectedError('unknown_group', `The chain declares no group for ${JSON.stringify(ref)}`)
      if (view.unheld.has(g.group)) {
        throw new V2RejectedError('epoch_unheld', `Group ${g.group}'s current epoch is unheld (a restore lost its grants): nothing is written to it until it is rotated`)
      }
      if (view.memberless.has(g.group)) continue
      readers++
      const ok = t.headers.some(h => h.hk === 1 && h.rid === g.group && h.epoch === g.epoch && h.tier === SEALED_TIER_NUMBER[d.tier])
      if (!ok) {
        throw new V2RejectedError('stale_epoch', `The ${d.tier} tier has no header for group ${g.group} at its current epoch ${g.epoch}`)
      }
    }
    if (d.groups.length > 0 && readers === 0) {
      throw new V2RejectedError('epoch_memberless', `Every declared reader of the ${d.tier} tier has a memberless current epoch`)
    }
  }
}

/** {@link checkHeadersCurrent}, and exactly one header per declared group at its current epoch. */
function checkHeadersExactly(view: Pick<ChainView, 'groups' | 'memberless' | 'unheld'>, tier: SealedTierName, headers: SealedHeader[], groups: GroupRef[]): void {
  // A reader outside the set is the graver fault, and named first: a stale
  // epoch is a client one rotation behind; an extra reader is a wider audience.
  // A memberless group's epoch is no reader at all.
  const memberless = headers.find(h => h.hk === 1 && view.memberless.has(h.rid))
  if (memberless) {
    throw new V2RejectedError('epoch_memberless', `The ${tier} tier has a header for group ${memberless.rid}, whose current epoch was made while it had no members`)
  }
  const declared = new Map<string, number>()
  for (const ref of groups) {
    const g = resolveGroup(view.groups, ref)
    if (g && !view.memberless.has(g.group)) declared.set(g.group, g.epoch)
  }
  const extra = headers.find(h => h.hk !== 1 || !declared.has(h.rid) || h.tier !== SEALED_TIER_NUMBER[tier])
  if (extra) throw new V2RejectedError('reader_not_declared', `The ${tier} tier has a header for a reader outside its declared set (hk ${extra.hk}, ${extra.rid})`)
  checkHeadersCurrent(view, [{ tier, headers }], [{ tier, groups }])
  // Exactly one header per declared group, at its current epoch: a second
  // header for the same group at an OLD epoch would open the tier to every
  // member that epoch had — a member since removed among them.
  const stale = headers.find(h => h.epoch !== declared.get(h.rid))
  if (stale) throw new V2RejectedError('stale_epoch', `The ${tier} tier has a header for group ${stale.rid} at epoch ${stale.epoch}, not its current epoch ${declared.get(stale.rid)}`)
  if (new Set(headers.map(h => h.rid)).size !== headers.length) {
    throw new V2RejectedError('reader_not_declared', `The ${tier} tier has more than one header for a group`)
  }
}

function resolveGroup(groups: CurrentEpochGroup[], ref: GroupRef): CurrentEpochGroup | undefined {
  if ('group' in ref) return groups.find(g => g.group === ref.group)
  return groups.find(g => g.kind === ref.kind && g.subject === ref.subject)
}

/** A header as a compare-and-set names it. */
export type HeaderRef = Pick<SealedHeader, 'tier' | 'hk' | 'rid' | 'epoch'>

function sameHeader(h: HeaderRef, ref: HeaderRef): boolean {
  return h.tier === ref.tier && h.hk === ref.hk && h.rid === ref.rid && h.epoch === ref.epoch
}

/** One stored tier, loaded for a compare-and-set ({@link GroupKeysService.replaceHeader}). */
interface StoredTierRef {
  headers: SealedHeader[]
  /** The thread's declared readers; none for a generic document. */
  readers: GroupRef[]
  thread: string | null
  /** A signed generation's own tier: the generation, whose verified signed reader set proves its readers (#4035). */
  generation?: ThreadGeneration
  write(headers: SealedHeader[]): Promise<void>
}

/** A page of the re-wrap pass is at most this many documents, or threads. */
export const HEADER_WORK_PAGE = 100
/** …and at most this many messages, however they fall across its threads (#4034 review F2). */
export const HEADER_WORK_MESSAGES = 500
/** Between a thread id and a message id in an `m:` cursor (US: outside the id profile). */
const CURSOR_SEP = '\u001f'


interface WorkContext {
  hubId: string
  caller: string
  view: ChainView
  /** Whether the caller manages roles: if not, only `admin` adds are its work, and nothing is deleted for it. */
  manager: boolean
  /** `group:epoch` → the current members of the group holding a grant of that epoch. */
  holders: Map<string, Set<string>>
}

const epochKey = (group: string, epoch: number) => `${group}:${epoch}`

/**
 * Who holds each epoch: the current members of its group with a grant of it.
 * A lapsed group (its user left, its connector was revoked) has no current
 * member, whatever the chain lists as its subject (#4034 review F3).
 */
async function grantHolders(db: Reader, hubId: string, view: ChainView): Promise<Map<string, Set<string>>> {
  const rows = await db.select({ group: groupGrants.groupId, epoch: groupGrants.epoch, owner: groupGrants.ownerUser }).from(groupGrants).where(eq(groupGrants.hubId, hubId))
  const members = new Map(view.groups.filter(g => !view.lapsed.has(g.group)).map(g => [g.group, new Set(g.members)]))
  const out = new Map<string, Set<string>>()
  for (const r of rows) {
    if (!members.get(r.group)?.has(r.owner)) continue
    const k = epochKey(r.group, r.epoch)
    const set = out.get(k) ?? new Set<string>()
    set.add(r.owner)
    out.set(k, set)
  }
  return out
}

function holdsAny(ctx: WorkContext, headers: readonly SealedHeader[], user: string): boolean {
  return headers.some(h => h.hk === 1 && ctx.holders.get(epochKey(h.rid, h.epoch))?.has(user) === true)
}

/** One tier's work, as `judgeTier` hands it to the page. */
type JudgedItem = Pick<HeaderWorkItem, 'kind' | 'header' | 'headers' | 'to' | 'replaces' | 'via' | 'generation'>

/**
 * The pass's verdict on one tier's headers: the stale ones nobody can move,
 * deleted while a header a current reader opens stays (ruling 1); the
 * re-wraps, adds and the provisional-admin replacement `ctx.caller` can do;
 * and whether some work waits on a rotation. For a caller who does not manage
 * roles, only the `admin` add, and no deletion.
 *
 * `proof` is a non-current signed generation's own tier, with the signed
 * reader set the crate verified for it (`generationReaders`, #4035). The
 * targets it makes provable — and nothing else the server holds — decide two
 * kinds of work, both re-proven by the device's crate from the generation
 * itself (its signed set, and its secret's commitment to that record) before
 * anything is wrapped:
 *
 * - ruling 2: a stale header no current member of its group holds, its group
 *   in the signed set, is re-wrapped through another header of the tier the
 *   caller holds (`via`), not deleted. The `admin` group is always in the set,
 *   so this is also the same-group replacement of an unheld stale `admin`
 *   header;
 * - ruling 4: a group the signed set names that the tier has no header for —
 *   a responders group memberless when the generation was minted — is added
 *   once its current epoch has members.
 *
 * "Nobody can move it": its group's current epoch is memberless, or no current
 * member holds its epoch and no proof makes it a re-wrap through another
 * header. A generic document's `admin` header is never deleted: a document has
 * no add path, so it is the only way admins read the document again (#4034
 * review F3).
 *
 * `deletable` is false for a signed generation the crate did not find
 * adoptable, and for a caller who does not manage roles. A signed
 * generation's adoption judges its signed set, not its served headers (#4044),
 * so deleting a header leaves it adoptable; the page asks the crate again
 * before writing a deletion to one, and keeps the header if it says otherwise.
 *
 * Ruling 1 deletes only while a header stays that a CURRENT reader opens: one
 * that is not itself being deleted, not provisional, and whose epoch a current
 * member of its group holds (#4034 review F3). A header only a departed member
 * holds, or naming no group of the chain, is not that, so nothing is deleted
 * beside it: deletion is the pass's one irreversible act.
 *
 * A header naming a lapsed group — the user group of someone who left, a
 * revoked connector's — never goes stale (nobody can rotate the group) and
 * nobody current reads it: it is never deleted or served, and is reported in
 * `lapsed`, apart from `waiting`, because nobody can act on it.
 */
function judgeTier(ctx: WorkContext, headers: SealedHeader[], { source, readers, provisional, deletable = true, proof }: { source: HeaderSource; readers: GroupRef[]; provisional?: { rid: string; epoch: number }; deletable?: boolean; proof?: { generation: ThreadGeneration; signed: readonly string[] } }): { deleted: SealedHeader[]; unmovable: SealedHeader[]; items: JudgedItem[]; blocked: boolean; waiting: number; lapsed: number } {
  const { view } = ctx
  const byId = new Map(view.groups.map(g => [g.group, g]))
  const admin = resolveGroup(view.groups, ADMINS_GROUP)
  const anyHolder = (h: SealedHeader) => (ctx.holders.get(epochKey(h.rid, h.epoch))?.size ?? 0) > 0
  const threadContent = source !== 'document'
  const provable = (group: string) => proof?.signed.includes(group) === true
  // A group awaiting a rotation takes no header until it is rotated: one a
  // departed party can still hold (`rotation_pending`), or one whose current
  // epoch the grant index leaves unheld (#3729: `epoch_unheld`, which the
  // `restore` rotation clears). Its work waits, like `staleHeaders` skips it.
  const awaitsRotation = (group: string) => view.pendingRotation.has(group) || view.unheld.has(group)
  const unmovable: SealedHeader[] = []
  const movable: SealedHeader[] = []
  const proven: SealedHeader[] = []
  const stale: SealedHeader[] = []
  const lapsed: SealedHeader[] = []
  let blocked = false
  for (const h of headers) {
    if (h.hk !== 1) continue
    const g = byId.get(h.rid)
    if (!g) continue
    if (view.lapsed.has(g.group)) {
      lapsed.push(h)
      continue
    }
    if (h.epoch >= g.epoch) continue
    stale.push(h)
    // A group awaiting a rotation is judged before ruling 1: a restore that
    // lost its older epochs' grants makes its headers look unmovable, but the
    // devices that hold those epochs may still re-wrap them once the group is
    // rotated, and a deletion cannot be undone (#3729). Its headers wait,
    // blocked and counted — a provable one (ruling 2) included.
    if (awaitsRotation(g.group)) blocked = true
    else if (view.memberless.has(g.group)) {
      if (!threadContent && g.group === admin?.group) continue
      unmovable.push(h)
    } else if (!anyHolder(h) && provable(g.group)) {
      // Ruling 2 (#4035): re-wrapped through another header, never deleted.
      proven.push(h)
    } else if (!anyHolder(h)) {
      if (!threadContent && g.group === admin?.group) continue
      unmovable.push(h)
    } else movable.push(h)
  }
  // #4034 review F4: an `admin` header a non-manager added is provisional —
  // nothing checked that it wraps the tier's key — so it never counts as the
  // reader a deletion leaves behind; a manager who reads the tier through
  // another header writes its own in its place.
  const provisionalHeader = threadContent && provisional
    ? headers.find(h => h.hk === 1 && h.rid === provisional.rid && h.epoch === provisional.epoch && !unmovable.includes(h))
    : undefined
  const candidates = ctx.manager && deletable ? unmovable : []
  const opensForCurrentReader = (h: SealedHeader) => h.hk === 1 && h !== provisionalHeader && !candidates.includes(h) && anyHolder(h)
  const deleted = candidates.length > 0 && headers.some(opensForCurrentReader) ? candidates : []
  const kept = headers.filter(h => !deleted.includes(h))
  const items: JudgedItem[] = []
  const callerHolds = (h: SealedHeader) => ctx.holders.get(epochKey(h.rid, h.epoch))?.has(ctx.caller) === true
  const adminWritable = admin !== undefined && !view.memberless.has(admin.group)
  const replace = ctx.manager && adminWritable && provisionalHeader !== undefined && kept.some(h => h !== provisionalHeader && callerHolds(h))
  for (const h of ctx.manager ? movable : []) {
    if (replace && h === provisionalHeader) continue
    if (callerHolds(h)) items.push({ kind: 'rewrap', header: h, headers: kept, to: { group: h.rid } })
  }
  // Ruling 2: opened through a header the caller holds that is not the
  // provisional one (nothing checked that it wraps the tier's key) — one this
  // page does not re-wrap first, so the opener is still stored when the
  // re-wrap through it is posted.
  const openers = kept.filter(h => h.hk === 1 && h !== provisionalHeader && callerHolds(h))
  const opener = openers.find(h => !movable.includes(h)) ?? openers[0]
  if (ctx.manager && proof && opener) {
    for (const h of proven) items.push({ kind: 'rewrap', header: h, via: opener, headers: kept, to: { group: h.rid }, generation: proof.generation })
  }
  if (replace) {
    if (awaitsRotation(admin!.group)) blocked = true
    else items.push({ kind: 'add', headers: kept.filter(h => h !== provisionalHeader), replaces: provisionalHeader, to: { group: admin!.group } })
  }
  // The mirror of ruling 4: a thread tier with no `admin` header, which every
  // thread's reader rule names.
  if (threadContent && adminWritable && kept.every(h => h.hk === 1) && !kept.some(h => h.rid === admin!.group)
    && readers.some(r => resolveGroup(view.groups, r)?.group === admin!.group)) {
    if (awaitsRotation(admin!.group)) blocked = true
    else if (kept.some(callerHolds)) items.push({ kind: 'add', headers: kept, to: { group: admin!.group } })
  }
  // Ruling 4 (#4035): a group the generation's signed reader set names that
  // its tier has no header for, once its current epoch has members. Served to
  // a role manager reading the tier; pending for anyone else.
  let missing = 0
  for (const group of proof?.signed ?? []) {
    const g = byId.get(group)
    if (!g || group === admin?.group || kept.some(h => h.hk === 1 && h.rid === group)) continue
    if (view.memberless.has(group) || view.lapsed.has(group)) continue
    if (awaitsRotation(group)) blocked = true
    else if (ctx.manager && opener) items.push({ kind: 'add', headers: kept, to: { group }, generation: proof!.generation })
    else missing++
  }
  // #4034 review F3: a stale header this pass neither deletes nor serves to
  // this role manager — a user group's or a responders group's, held only by
  // members who do not manage roles, one waiting on a rotation, one ruling 1
  // keeps (one with no current reader beside it, or a generation the crate
  // keeps it on) — is still stale, so it is counted as pending work rather
  // than left silent, as is a missing signed reader nobody here can add. A
  // header naming a lapsed group (F2a) is reported apart: nobody can act on it.
  const served = new Set(items.flatMap(i => [i.header, i.replaces]).filter((h): h is SealedHeader => h !== undefined))
  const waiting = ctx.manager ? stale.filter(h => !deleted.includes(h) && !served.has(h)).length + missing : 0
  return { deleted, unmovable, items, blocked: ctx.manager && blocked, waiting, lapsed: ctx.manager ? lapsed.length : 0 }
}

/** Which tier a {@link provisionalAdminHeaders} row names: a message, or a generation of a thread. */
interface ProvisionalKey { hubId: string; source: 'message' | 'generation'; docId: string; gen: number; threadId: string; messageId: string | null }

function provisionalKey(hubId: string, source: 'message' | 'generation', doc: { doc: string; schemaVersion?: number; thread?: string }): ProvisionalKey {
  return source === 'generation'
    ? { hubId, source, docId: doc.doc, gen: doc.schemaVersion ?? 0, threadId: doc.doc, messageId: null }
    : { hubId, source, docId: doc.doc, gen: 0, threadId: doc.thread ?? '', messageId: doc.doc }
}

const provisionalWhere = (k: ProvisionalKey) => and(
  eq(provisionalAdminHeaders.hubId, k.hubId), eq(provisionalAdminHeaders.source, k.source),
  eq(provisionalAdminHeaders.docId, k.docId), eq(provisionalAdminHeaders.gen, k.gen),
)

async function provisionalOf(db: Reader, k: ProvisionalKey): Promise<{ rid: string; epoch: number } | null> {
  const [row] = await db.select({ rid: provisionalAdminHeaders.rid, epoch: provisionalAdminHeaders.epoch }).from(provisionalAdminHeaders).where(provisionalWhere(k))
  return row ?? null
}

async function setProvisional(tx: Writer, k: ProvisionalKey, h: Pick<SealedHeader, 'rid' | 'epoch'>): Promise<void> {
  await tx.insert(provisionalAdminHeaders).values({ ...k, rid: h.rid, epoch: h.epoch })
    .onConflictDoUpdate({ target: [provisionalAdminHeaders.hubId, provisionalAdminHeaders.source, provisionalAdminHeaders.docId, provisionalAdminHeaders.gen], set: { rid: h.rid, epoch: h.epoch } })
}

async function clearProvisional(tx: Writer, k: ProvisionalKey): Promise<void> {
  await tx.delete(provisionalAdminHeaders).where(provisionalWhere(k))
}

/** The provisional admin headers of `thread`'s tiers, by `source:docId:gen`. */
async function provisionalForThread(db: Reader, hubId: string, thread: string, messageIds: readonly string[]): Promise<Map<string, { rid: string; epoch: number }>> {
  const rows = await db.select().from(provisionalAdminHeaders).where(and(
    eq(provisionalAdminHeaders.hubId, hubId),
    eq(provisionalAdminHeaders.threadId, thread),
    or(
      eq(provisionalAdminHeaders.source, 'generation'),
      messageIds.length === 0 ? sql`false` : inArray(provisionalAdminHeaders.docId, [...messageIds]),
    ),
  ))
  return new Map(rows.map(r => [`${r.source}:${r.docId}:${r.gen}`, { rid: r.rid, epoch: r.epoch }]))
}

function rowToHeader(r: typeof sealedDocumentHeaders.$inferSelect): SealedHeader {
  return { tier: r.tier, hk: r.hk, rid: r.rid, epoch: r.epoch, head: { seq: r.headSeq, hash: r.headHash }, enc: r.enc, ct: r.ct }
}

/** A generation row as its record: the heads and the reader set are null exactly when the signer is (generation 1). */
function rowToRecord(r: typeof threadKeyGenerations.$inferSelect): ThreadGenerationRecord {
  const head = r.headSeq !== null && r.headHash !== null ? { seq: r.headSeq, hash: r.headHash } : null
  const signerUserHead = r.signerUserHeadSeq !== null && r.signerUserHeadHash !== null
    ? { seq: r.signerUserHeadSeq, hash: r.signerUserHeadHash }
    : null
  return { thread: r.threadId, gen: r.gen, format: r.cryptoFormat, pk: r.pk, signer: r.signer, signerUser: r.signerUser, head, signerUserHead, readers: r.readers ?? null, sig: r.sig }
}

function rowToGeneration(r: typeof threadKeyGenerations.$inferSelect): ThreadGeneration {
  return { record: rowToRecord(r), sealed: r.sealed as SealedTier }
}

function rowToGrant(r: typeof groupGrants.$inferSelect): GroupGrant {
  return {
    hub: r.hubId,
    group: r.groupId,
    epoch: r.epoch,
    format: r.cryptoFormat,
    rkind: r.rkind,
    rkeyId: r.rkeyId,
    ownerUser: r.ownerUser,
    pukGeneration: r.pukGeneration,
    enc: r.enc,
    ct: r.ct,
    granterUser: r.granterUser,
    granterDevice: r.granterDevice,
    granterHead: { seq: r.granterHeadSeq, hash: r.granterHeadHash },
    granterUserHead: { seq: r.granterUserHeadSeq, hash: r.granterUserHeadHash },
    sig: r.sig,
  }
}
