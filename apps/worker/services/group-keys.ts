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
import { and, asc, desc, eq, inArray, lt, ne } from 'drizzle-orm'
import { CryptoError, v2ServerCall, v2ServerSealFor, type HubChainInput } from '@llamenos/crypto/ffi'
import type {
  CurrentEpochGroup,
  DocRef,
  GroupGrant,
  GroupGrantIndex,
  GroupRef,
  HubTier,
  HubValueType,
  MintedGeneration1,
  SealedHeader,
  SealedTier,
  SealedTierName,
  ThreadGeneration,
  ThreadGenerationRecord,
  V2ThreadAssignee,
} from '@protocol/schemas/sealed'
import type { HubChainLink } from '@protocol/schemas/hub-chain'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { ADMINS_GROUP, HUB_VALUE_SCHEMA_VERSION, MEMBERS_GROUP, SEALED_PLAINTEXT_MAX_BYTES, SEALED_TIER_NUMBER, sealedBlobWithin, type StoredSealedTier } from '@protocol/schemas/sealed'
import type { Database } from '../db'
import { groupGrants, hubs, sealedDocumentHeaders, threadKeyGenerations, users } from '../db/schema'
import { allHubLinks, holdHubForKeyWrite, userChainsFor } from './hub-chain'
import { ServiceError } from './service-error'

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
    const { head, groups, pendingRotation, memberless, unheld } = crate(() => v2ServerCall('currentEpochs', { chain, existing }))
    return { chain, existing, head, groups, pendingRotation: new Set(pendingRotation), memberless: new Set(memberless), unheld: new Set(unheld) }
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
      list.push({ tier: r.tier, hk: r.hk, rid: r.rid, epoch: r.epoch, head: { seq: r.headSeq, hash: r.headHash }, enc: r.enc, ct: r.ct })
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
   * Re-wrap: replace one header of one document, compare-and-set on its old
   * epoch (idempotent, resumable). `caller` is the user making the re-wrap: it
   * must be a member of the header's group as the chain derives it. Nothing here
   * can tell whether `to` wraps the same key as the header it replaces, so only
   * someone who reads the group may replace its header — never a role manager
   * outside it, and never on a platform wildcard (`*`), which the chain does not
   * know.
   */
  async replaceHeader(caller: string, doc: DocScope & { doc: string }, from: { tier: number; hk: number; rid: string; epoch: number }, to: SealedHeader): Promise<boolean> {
    const rows = await this.db.transaction(async (tx) => {
      await holdHubForKeyWrite(tx, doc.hub)
      // Judged on the chain as it stands under the hub's key-write lock, so no
      // rotation lands between the check and the write: the new header names
      // its group's current epoch, which is neither memberless nor awaiting a
      // removal rotation — the same refusals every user-initiated seal meets.
      const view = await this.chainView(doc.hub, tx)
      const current = view.groups.find(g => g.group === to.rid)
      if (!current || current.epoch !== to.epoch) {
        throw new V2RejectedError('stale_epoch', "A re-wrap moves a header to its group's current epoch")
      }
      if (!current.members.includes(caller)) {
        throw new ServiceError(403, `Only a member of group ${to.rid} may re-wrap its header`, 'rewrap_not_a_reader')
      }
      if (view.memberless.has(to.rid)) {
        throw new V2RejectedError('epoch_memberless', `Group ${to.rid}'s current epoch was made while it had no members: no header may name it`)
      }
      if (view.unheld.has(to.rid)) {
        throw new V2RejectedError('epoch_unheld', `Group ${to.rid}'s current epoch is unheld (a restore lost its grants): no header may name it until it is rotated`)
      }
      this.refuseRotationPending(view, [to.rid])
      const deleted = await tx
        .delete(sealedDocumentHeaders)
        .where(and(
          docScope(doc),
          eq(sealedDocumentHeaders.docId, doc.doc),
          eq(sealedDocumentHeaders.tier, from.tier),
          eq(sealedDocumentHeaders.hk, from.hk),
          eq(sealedDocumentHeaders.rid, from.rid),
          eq(sealedDocumentHeaders.epoch, from.epoch),
        ))
        .returning({ schemaVersion: sealedDocumentHeaders.schemaVersion })
      if (deleted.length === 0) return 0
      await tx.insert(sealedDocumentHeaders).values({
        hubId: doc.hub, docId: doc.doc, typeRef: doc.typeRef, schemaVersion: deleted[0]!.schemaVersion,
        tier: to.tier, hk: to.hk, rid: to.rid, epoch: to.epoch,
        headSeq: to.head.seq, headHash: to.head.hash, enc: to.enc, ct: to.ct,
      }).onConflictDoNothing()
      return deleted.length
    })
    return rows > 0
  }

  /** Headers at an epoch older than their group's current one: the re-wrap job's queue, each with the document it seals. */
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
      for (const r of rows) {
        out.push({ doc: { hub: r.hubId, typeRef: r.typeRef, doc: r.docId, schemaVersion: r.schemaVersion }, header: { tier: r.tier, hk: r.hk, rid: r.rid, epoch: r.epoch, head: { seq: r.headSeq, hash: r.headHash }, enc: r.enc, ct: r.ct } })
      }
    }
    return out.slice(0, limit)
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
   * the signing device is active and the signer holds a hub permission now
   * (`threadSignerCurrent`, the crate rule a client's freshness check shares).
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
   * confidentiality and costs a caller their reply. Such a message keeps the
   * headers it was sealed with: they are in `messages.headers`, and the re-wrap
   * after the rotation moves only `sealed_document_headers`.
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
    // by that name rather than as a missing declared reader.
    crate(() => v2ServerCall('verifyGeneration', { chain: view.chain, generation }))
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

/** A generation row as its record: the heads are null exactly when the signer is (generation 1). */
function rowToRecord(r: typeof threadKeyGenerations.$inferSelect): ThreadGenerationRecord {
  const head = r.headSeq !== null && r.headHash !== null ? { seq: r.headSeq, hash: r.headHash } : null
  const signerUserHead = r.signerUserHeadSeq !== null && r.signerUserHeadHash !== null
    ? { seq: r.signerUserHeadSeq, hash: r.signerUserHeadHash }
    : null
  return { thread: r.threadId, gen: r.gen, format: r.cryptoFormat, pk: r.pk, signer: r.signer, signerUser: r.signerUser, head, signerUserHead, sig: r.sig }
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
