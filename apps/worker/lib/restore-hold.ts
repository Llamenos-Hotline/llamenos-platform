/**
 * The restore hold (#3729 rule 7).
 *
 * A restore from a backup puts every hub's authority chain back to the moment
 * the backup was taken. Until the links written after it are replayed from
 * members' devices, the server's chain is short: it lists members removed since
 * the backup, and an admin device that was offline since then sees it as
 * current and would sign its jobs onto it — a link at a position every other
 * device already holds a different link for, which forks the hub for them.
 *
 * So the restore procedure sets `hubs.restore_hold_until` on every hub
 * (deploy/ansible/playbooks/restore.yml), and while it is in force:
 *
 *  - a hub link is taken only through the replay path (`replay: true`), never a
 *    new one (`HubChainService.appendInTx`);
 *  - a sign-in (`/auth/login`, `/webauthn/login/verify`) is refused to a user
 *    every one of whose hubs is held and who manages roles in none of them: a
 *    member removed since the backup is listed again until their removal is
 *    replayed, and the app they open is kept out meanwhile;
 *  - the re-wrap pass runs nowhere: who holds what is judged from the short
 *    chain, and its deletions are irreversible (`GroupKeysService.headerWork`).
 *
 * Everything else goes on for whoever is signed in: reads, inbound calls and
 * messages, and replies to callers (rule 8: a carrier reply falls back to the
 * server seal, and a hold that kept responders out would stall every caller
 * through a restore).
 *
 * How it ends:
 *
 *  - **A lift** (`POST /hubs/:hubId/chain/hold/lift`) by a role manager whose
 *    device verified the chain at the server's head AND whose anchor — the
 *    head it held before the read it lifts from (#4027's held chains) — is a
 *    link past the head the restore left the chain at (`restore_head_seq`,
 *    recorded by the playbook with the hold) that the server now holds. Both
 *    checks and the clear run in one transaction under the chain lock, so no
 *    append lands between them ({@link liftRestoreHoldInTx}).
 *  - **The lapse** at `restore_hold_until`, which waits while the server is
 *    known to be behind: every replay during the hold that the crate verifies
 *    onto the stored chain records the head its device says it holds
 *    (`heldSeq`, at least the link's own seq) as `restore_behind_seq` —
 *    stored or, when a later server check refuses it, not — and while the
 *    chain's head is below it a device holds a link the server lacks: a
 *    replay that stopped part-way. Then the hold stays, and no lift is
 *    accepted either: releasing the short chain would let new links take
 *    positions that device already holds others for. Ending it is the
 *    operator's deliberate decision (docs/operations/backup-restore.md).
 *
 * `restore_behind_seq` is the real guard, and it covers only devices that
 * have replayed. The anchor check is weaker than it reads: every verification
 * moves a device's anchor up to the server's head (and admin jobs verify every
 * member hub, held or not), so once ANY device has replayed one link past the
 * restored head, a device offline since the backup that has read it holds an
 * anchor that passes. What the check does guarantee is that a lift needs at
 * least one replay past the restored head, and that the lifter's device has
 * read it. A device that holds lost links and has not come online yet is
 * protected by neither — only by the hold's time, which is why the guide
 * asks admins to wait for their devices to replay before they lift.
 *
 * If nobody held a link past the backup, no lift is possible and the hold
 * lapses at its time: a device that saw nothing newer is not told apart from
 * one that saw nothing at all.
 *
 * Every refusal carries {@link RESTORE_HOLD_CODE}.
 *
 * Membership itself is the chain's: once a removal is replayed the server
 * stops listing the member, whatever the hold says. The sign-in refusal covers
 * the window before that for the app; a device that never signs in and sends
 * signed requests straight to the hub is outside it, so the guide asks admins
 * to replay first.
 *
 * A replay is the uploading device's word: the server cannot tell it from a
 * new link its own signer sends down the replay path (#3729 rule 10), so the
 * hold stops honest devices — an offline admin's jobs, a role change made too
 * early — not a member set on forking the hub, who can sign links anyway.
 *
 * The lift's checks are of the same kind: an honest device's anchor is the
 * bar (the hold protects availability and honest devices). A role manager
 * set on lifting early can name any anchor the chain holds. A replay the
 * crate refuses records nothing, so a bogus link keeps no hold; but `heldSeq`
 * itself is the device's word (the server cannot see the links it has not
 * been sent), so a member who holds a genuine lost link can replay it
 * claiming a head far past it and keep the hold from lapsing — which costs
 * only availability, until the operator ends it.
 *
 * The hold is the server's word, and costs only availability if it lies: a
 * server can refuse a link or a sign-in without it.
 */
import { and, eq, gt, inArray, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { hubs } from '../db/schema/settings'
import { hubChainLinks } from '../db/schema/hub-chain'
import { RESTORE_HOLD_CODE } from '@protocol/schemas/common'
import type { ChainHead } from '@protocol/schemas/hub-chain'
import { ServiceError } from '../services/service-error'
import type { Database } from '../db'
import { permissionGranted, resolveHubPermissions } from '@shared/permissions'
import type { Role } from '@shared/permissions'
import type { User } from '../types'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'

export { RESTORE_HOLD_CODE }

type Reader = Pick<Database, 'select'>
type Writer = Pick<Database, 'select' | 'update'>

/** HTTP status of every restore-hold refusal: the hub is locked, not forbidden. */
export const RESTORE_HOLD_STATUS = 423

/** The seq of the hub row's stored chain head, 0 for none — a correlated subquery over `hubs`. */
const chainHeadSeq = sql<number>`coalesce((select max(${hubChainLinks.seq}) from ${hubChainLinks} where ${hubChainLinks.hubId} = ${hubs.id}), 0)`

/**
 * A hub is held while its hold has not lapsed, or has lapsed but the server is
 * known to lack a link a device replayed (its head is below `restore_behind_seq`).
 */
function heldAt(now: Date): SQL {
  return and(
    isNotNull(hubs.restoreHoldUntil),
    or(
      gt(hubs.restoreHoldUntil, now),
      and(isNotNull(hubs.restoreBehindSeq), lt(chainHeadSeq, hubs.restoreBehindSeq)),
    ),
  ) as SQL
}

/**
 * When `hubId`'s restore hold lapses, or `null` when the hub is not held now.
 * A time in the past means the lapse is waiting: the server is behind a replay.
 */
export async function restoreHoldUntil(db: Reader, hubId: string, now: Date = new Date()): Promise<Date | null> {
  const [row] = await db.select({ until: hubs.restoreHoldUntil }).from(hubs).where(and(eq(hubs.id, hubId), heldAt(now)))
  return row?.until ?? null
}

/** Which of `hubIds` are held now. */
export async function heldHubIds(db: Reader, hubIds: readonly string[], now: Date = new Date()): Promise<Set<string>> {
  if (hubIds.length === 0) return new Set()
  const rows = await db.select({ id: hubs.id }).from(hubs).where(and(inArray(hubs.id, [...hubIds]), heldAt(now)))
  return new Set(rows.map(r => r.id))
}

/**
 * Record that a device replaying a link holds `hubId`'s chain up to
 * `heldSeq` (the larger of the link's seq and the head it says it holds)
 * while `hubId` is held. Run only for a replay the crate verified onto the
 * stored chain: in the append's transaction, and again on its own when a
 * later server check refuses it (`HubChainService.append`).
 */
export async function noteRestoreReplay(db: Pick<Database, 'update'>, hubId: string, heldSeq: number, now: Date = new Date()): Promise<void> {
  // Only a hold still in force: a replay after the hold lapsed puts no hub
  // back on hold.
  await db.update(hubs)
    .set({ restoreBehindSeq: sql`greatest(coalesce(${hubs.restoreBehindSeq}, 0), ${heldSeq})` })
    .where(and(eq(hubs.id, hubId), heldAt(now)))
}

/** What a lift of the restore hold came to ({@link liftRestoreHoldInTx}). */
export type RestoreHoldLift =
  /** Cleared; `wasHeld` false when it had already lapsed or been lifted. */
  | { kind: 'lifted'; wasHeld: boolean; head: ChainHead | null }
  /** The server's head is not the one the device verified. */
  | { kind: 'head_moved'; head: ChainHead | null }
  /** The device's anchor is not a link past the restored head that the server holds. */
  | { kind: 'anchor_not_past'; restoredSeq: number }
  /** A device replayed a link the server still lacks: the chain is known to be short. */
  | { kind: 'chain_behind'; behindSeq: number; head: ChainHead | null }

/**
 * Lift `hubId`'s restore hold for a device that verified the chain at
 * `verified` and held `anchor` before that read. `tx` must already hold the
 * hub's chain lock exclusively and `head` be the head read under it: the
 * checks and the clear are then one step no append can come between.
 */
export async function liftRestoreHoldInTx(
  tx: Writer,
  hubId: string,
  head: ChainHead | null,
  verified: ChainHead,
  anchor: ChainHead,
  now: Date = new Date(),
): Promise<RestoreHoldLift> {
  if (!head || head.seq !== verified.seq || head.hash !== verified.hash) return { kind: 'head_moved', head }
  const [row] = await tx
    .select({ until: hubs.restoreHoldUntil, restoredSeq: hubs.restoreHeadSeq, behindSeq: hubs.restoreBehindSeq })
    .from(hubs)
    .where(eq(hubs.id, hubId))
    // A refused verified replay's note (noteRestoreReplay) is written outside
    // the chain lock; the row lock makes one in flight wait for this lift, and
    // one committed first is read here.
    .for('update')
  if (!row || row.until === null) return { kind: 'lifted', wasHeld: false, head }
  const behind = row.behindSeq !== null && head.seq < row.behindSeq
  if (behind) return { kind: 'chain_behind', behindSeq: row.behindSeq as number, head }
  if (row.until > now) {
    const restoredSeq = row.restoredSeq ?? 0
    if (anchor.seq <= restoredSeq || anchor.seq > head.seq) return { kind: 'anchor_not_past', restoredSeq }
    const [onChain] = await tx.select({ seq: hubChainLinks.seq }).from(hubChainLinks)
      .where(and(eq(hubChainLinks.hubId, hubId), eq(hubChainLinks.seq, anchor.seq), eq(hubChainLinks.entryHash, anchor.hash)))
    if (!onChain) return { kind: 'anchor_not_past', restoredSeq }
  }
  await tx.update(hubs)
    .set({ restoreHoldUntil: null, restoreHeadSeq: null, restoreBehindSeq: null })
    .where(eq(hubs.id, hubId))
  return { kind: 'lifted', wasHeld: row.until > now, head }
}

/** The refusal every held surface answers with. */
export function restoreHoldError(what: string): ServiceError {
  return new ServiceError(
    RESTORE_HOLD_STATUS,
    `${what}: this hub is on a restore hold until its lost authority links are replayed and a hub admin lifts it`,
    RESTORE_HOLD_CODE,
  )
}

/** Throw {@link restoreHoldError} when `hubId` is held. */
export async function assertNotHeld(db: Reader, hubId: string, what: string): Promise<void> {
  if (await restoreHoldUntil(db, hubId) !== null) throw restoreHoldError(what)
}

/**
 * Whether a sign-in by `user` is refused by the restore hold: every hub they
 * belong to is held, and they manage roles in none of them. A member removed
 * from a hub since the backup is listed in it again until the removal is
 * replayed, so the hold keeps them out; a role manager signs in to replay and
 * to lift the hold, and a user with a hub that is not held signs in to use it.
 */
export async function restoreHoldRefusesSignIn(
  services: { hubs: { heldHubIds(hubIds: readonly string[]): Promise<Set<string>> }; roles: { getRoles(): Promise<{ roles: Role[] }> } },
  user: Pick<User, 'roles' | 'hubRoles'>,
): Promise<boolean> {
  const member = [...new Set((user.hubRoles ?? []).map(hr => hr.hubId))]
  if (member.length === 0) return false
  const held = await services.hubs.heldHubIds(member)
  if (held.size < member.length) return false
  const { roles: allRoles } = await services.roles.getRoles()
  return ![...held].some(hubId =>
    permissionGranted(resolveHubPermissions(user.roles, user.hubRoles ?? [], allRoles, hubId), vocabulary.roleManagement))
}
