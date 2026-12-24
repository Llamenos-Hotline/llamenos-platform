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
 * (deploy/ansible/playbooks/restore.yml), and while it is in the future:
 *
 *  - a hub link is taken only through the replay path (`replay: true`), never a
 *    new one (`HubChainService.appendInTx`);
 *  - only a member who manages roles is let into the hub, beyond its chain
 *    routes, which every member keeps so any member can replay
 *    (`hubContext`): a member removed since the backup is listed again until
 *    their removal is replayed, and is kept out meanwhile;
 *  - a sign-in is refused to a user every one of whose hubs is held and who
 *    manages roles in none of them (`/auth/login`, `/webauthn/login/verify`);
 *  - the re-wrap pass runs nowhere: who holds what is judged from the short
 *    chain, and its deletions are irreversible (`GroupKeysService.headerWork`).
 *
 * Reads of the chain, inbound calls and messages, and replies to callers go on
 * (rule 8: a carrier reply falls back to the server seal). A role manager clears
 * the hold once their device reports the hub current (`DELETE
 * /hubs/:hubId/chain/hold`), or it lapses at its time. Each refusal carries
 * {@link RESTORE_HOLD_CODE}.
 *
 * The hold is the server's word, and costs only availability if it lies: a
 * server can refuse a link or a sign-in without it.
 */
import { and, eq, gt, inArray, isNotNull } from 'drizzle-orm'
import { hubs } from '../db/schema/settings'
import { RESTORE_HOLD_CODE } from '@protocol/schemas/common'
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

/** When `hubId`'s restore hold lapses, or `null` when the hub is not held now. */
export async function restoreHoldUntil(db: Reader, hubId: string, now: Date = new Date()): Promise<Date | null> {
  const [row] = await db.select({ until: hubs.restoreHoldUntil }).from(hubs).where(eq(hubs.id, hubId))
  const until = row?.until ?? null
  return until !== null && until > now ? until : null
}

/** Which of `hubIds` are held now. */
export async function heldHubIds(db: Reader, hubIds: readonly string[], now: Date = new Date()): Promise<Set<string>> {
  if (hubIds.length === 0) return new Set()
  const rows = await db.select({ id: hubs.id }).from(hubs)
    .where(and(inArray(hubs.id, [...hubIds]), isNotNull(hubs.restoreHoldUntil), gt(hubs.restoreHoldUntil, now)))
  return new Set(rows.map(r => r.id))
}

/** Clear `hubId`'s hold. Answers whether it was held. */
export async function clearRestoreHold(db: Writer, hubId: string, now: Date = new Date()): Promise<boolean> {
  const held = await restoreHoldUntil(db, hubId, now)
  await db.update(hubs).set({ restoreHoldUntil: null }).where(eq(hubs.id, hubId))
  return held !== null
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
 * to lift the hold, and a user with a hub that is not held signs in to use it
 * (`hubContext` still keeps them out of the held ones).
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
