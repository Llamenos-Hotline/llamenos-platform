/**
 * What erasure does about every table that holds a foreign key to `users.pubkey`
 * (#3261).
 *
 * `executeErasure` runs in one of two `ErasureMode`s. In `anonymize` (a person's
 * own erasure request) the `users` row is shredded in place and never deleted:
 * the pubkey is the anchor an append-only sigchain, the audit trail and other
 * users' rows hang off. A foreign key's `ON DELETE CASCADE` only fires on a
 * DELETE, so for that erasure it is decoration — a reader sees `onDelete:
 * 'cascade'`, concludes the data goes away, and the erasure service never
 * mentions the table. Every row guarded only by such a cascade survived.
 *
 * In `delete` (an administrator deleting an account, #3259) the same cascade
 * runs and the row is then removed, so each foreign key's own `ON DELETE`
 * action fires on whatever the steps below left behind.
 *
 * This is the one place those tables are decided, for both modes:
 *  - `delete` entries are what the erasure executes (`deleteErasedUserRows`) in
 *    either mode — declaring one IS implementing it, so a decision cannot drift
 *    from the code. Nothing is left for the row removal's cascade to reach.
 *  - `scrub` entries are handled by a dedicated step in `executeErasure`, named
 *    in the reason; `whenRowDeleted` is what the row removal then does to the
 *    rows that step kept.
 *  - `keep` entries name why a row survives an erasure in EITHER mode;
 *    `whenRowDeleted` is what a DELETE of the users row would do to it.
 * `whenRowDeleted` must equal the foreign key's declared `ON DELETE` action,
 * and the test checks that it does. A `restrict` is only sound because
 * `removeUserRow` never issues that DELETE while such a row exists.
 *
 * `erasure-user-references.test.ts` reads the live drizzle schema and fails when
 * a foreign key to `users` has no entry here, so adding a table with
 * `references(() => users.pubkey, …)` forces this decision in the same diff.
 */
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'
import type { Database } from '../db'
import { lockIdentityForErasure, markErasedActor } from './erased-actors'
import { ERASED_ACTOR } from './audit'
import { releaseSignalContact } from './signal-contacts'
import {
  conversations,
  devices,
  hubPendingMembers,
  inviteCodes,
  pukEnvelopes,
  securityEvents,
  sessions,
  setupProgress,
  sigchainLinks,
  teamMembers,
  userRoleEnvelopes,
  userSecurityPrefs,
  userSignalContacts,
  users,
  webauthnCredentials,
} from '../db/schema'

interface Decided {
  /** The table holding the foreign key. */
  table: PgTable
  /** The column that references `users.pubkey`. */
  column: PgColumn
}

/** The `ON DELETE` actions a row an erasure leaves behind may carry. */
export type RowDeletedAction = 'cascade' | 'set null' | 'restrict'

export type UserReferenceDecision =
  | (Decided & {
      /** Deleted by `deleteErasedUserRows`, in both modes. */
      decision: 'delete'
      /** What the row is, and why an erased user's copy must not survive. */
      reason: string
    })
  | (Decided & {
      /** Handled by its own step in `executeErasure` (named in `reason`) rather than a plain delete. */
      decision: 'scrub'
      reason: string
      /** What an administrator's delete then does to the rows the scrub kept. */
      whenRowDeleted: RowDeletedAction
    })
  | (Decided & {
      /** Survives an anonymising erasure. */
      decision: 'keep'
      /** Why the row survives erasure — it must hold no personal data of its own. */
      reason: string
      /** What an administrator's delete does to it. */
      whenRowDeleted: RowDeletedAction
    })

export const USER_REFERENCE_DECISIONS: readonly UserReferenceDecision[] = [
  {
    table: sessions,
    column: sessions.pubkey,
    decision: 'delete',
    reason: 'A live bearer credential for the erased account.',
  },
  {
    table: webauthnCredentials,
    column: webauthnCredentials.pubkey,
    decision: 'delete',
    reason: 'A passkey: a stable hardware-bound identifier for the person.',
  },
  {
    table: devices,
    column: devices.pubkey,
    decision: 'delete',
    reason: 'Push and wake tokens that locate the person’s physical devices.',
  },
  {
    table: pukEnvelopes,
    column: pukEnvelopes.userPubkey,
    decision: 'delete',
    reason: 'Key material sealed for the erased user; nobody is left to open it.',
  },
  {
    table: userRoleEnvelopes,
    column: userRoleEnvelopes.userPubkey,
    decision: 'delete',
    reason: 'The permissions sealed for the erased user: what role they held, in ciphertext only they could open.',
  },
  {
    table: userSignalContacts,
    column: userSignalContacts.userPubkey,
    decision: 'delete',
    reason:
      'A sealed phone number or Signal username — a person’s identifier. `releaseSignalContact` deletes it, ' +
      'because the notifier holds the identifier too and can only be asked to delete it by the hash in this row.',
  },
  {
    table: setupProgress,
    column: setupProgress.userPubkey,
    decision: 'delete',
    reason: 'The setup wizard answers this admin had saved (#3522): their own work in progress, kept only for them to resume.',
  },
  {
    table: userSecurityPrefs,
    column: userSecurityPrefs.userPubkey,
    decision: 'delete',
    reason: 'Per-person alert preferences; they describe how this person wanted to be reached.',
  },
  {
    table: teamMembers,
    column: teamMembers.userPubkey,
    decision: 'delete',
    reason: 'Which teams the person belonged to, a membership list that names the erased pubkey.',
  },
  {
    table: hubPendingMembers,
    column: hubPendingMembers.pubkey,
    decision: 'delete',
    reason:
      'The erased pubkey, the hub they were joining, the inviter and the anchor they were invited under: ' +
      'joined together that is who invited whom into where. Its invited_by is also scrubbed for the OTHER side.',
  },
  {
    table: securityEvents,
    column: securityEvents.userPubkey,
    decision: 'scrub',
    reason:
      'ON DELETE SET NULL would never fire either. ErasureService.scrubSecurityEvents deletes the events ' +
      'attributed to the user and those naming them in metadata, and keeps only sipIdentityRevoked, whose ' +
      'COUNT is the SIP credential epoch. An administrator’s delete then sets their user_pubkey to NULL; ' +
      'the count still finds them by the pubkey the scrub leaves in metadata.',
    whenRowDeleted: 'set null',
  },
  {
    table: sigchainLinks,
    column: sigchainLinks.userPubkey,
    decision: 'keep',
    reason:
      'The sigchain is append-only and hash-linked, and every client verifies hub-chain links by walking it: ' +
      'deleting a link breaks verification of everything the erased user’s devices ever signed, for every ' +
      'member. A link carries device and signing PUBLIC keys and ids, no name, phone or role (sigchain payload ' +
      'schemas), and device_key_claims keeps those keys claimed permanently by design. The chain is never ' +
      'deleted, in either mode (#3278): the foreign key is RESTRICT, and `removeUserRow` — the one way a ' +
      'users row is removed — keeps the pubkey-only row of anyone who has a chain, shredded exactly as an ' +
      'anonymising erasure leaves it.',
    whenRowDeleted: 'restrict',
  },
]

/**
 * Delete every row the decisions above name for `userPubkey`. Runs inside the
 * erasure transaction, in both modes, before the users row is touched.
 */
export async function deleteErasedUserRows(
  tx: Pick<Database, 'delete' | 'insert'>,
  userPubkey: string,
): Promise<void> {
  await releaseSignalContact(tx, userPubkey)
  for (const entry of USER_REFERENCE_DECISIONS) {
    if (entry.decision !== 'delete') continue
    const where: SQL = eq(entry.column, userPubkey)
    await tx.delete(entry.table).where(where)
  }
}

/**
 * Rows that name an erased user WITHOUT a foreign key, so neither a cascade nor
 * the list above would ever reach them. Two kinds:
 *
 *  - rows belonging to the erased user alone (an invite they redeemed carries
 *    the name and phone the inviter typed for them) — deleted;
 *  - rows that belong to ANOTHER user but record a relationship to the erased
 *    one (`hub_pending_members.invited_by`, `team_members.added_by`, an invite
 *    they minted for someone else) — the other user's row stays, the erased
 *    pubkey is taken out of it.
 *
 * Runs inside the erasure transaction.
 */
export async function scrubErasedUserFromOtherRows(
  tx: Pick<Database, 'delete' | 'update'>,
  userPubkey: string,
): Promise<void> {
  // Redeemed by the erased user: the invite holds the name and phone the inviter entered for them.
  await tx.delete(inviteCodes).where(eq(inviteCodes.usedBy, userPubkey))
  // Minted by the erased user and never redeemed: a live bearer code issued by an account that no longer exists.
  await tx.delete(inviteCodes).where(and(eq(inviteCodes.createdBy, userPubkey), isNull(inviteCodes.usedAt)))
  // Minted by them and redeemed by someone else: that redemption stays; who issued it does not.
  await tx.update(inviteCodes).set({ createdBy: null }).where(eq(inviteCodes.createdBy, userPubkey))

  await tx.update(hubPendingMembers).set({ invitedBy: null }).where(eq(hubPendingMembers.invitedBy, userPubkey))
  // `added_by` is NOT NULL; the sentinel audit entries already use says "a removed account".
  await tx.update(teamMembers).set({ addedBy: ERASED_ACTOR }).where(eq(teamMembers.addedBy, userPubkey))

  await releaseAssignedConversations(tx, userPubkey)
}

/**
 * Release every conversation assigned to `userPubkey`: in one hub when they are
 * removed from it, in every hub when they are erased.
 *
 * A claimed thread is sealed to its assignee's own user group (wire §2.7),
 * whose epochs only the assignee's device may sign: left assigned, everything
 * that arrives would stay readable with a key they hold. Released, its readers
 * are the channel's responders and `admins` again, and an active one waits for
 * a claim.
 */
export async function releaseAssignedConversations(
  tx: Pick<Database, 'update'>,
  userPubkey: string,
  hubId?: string,
): Promise<void> {
  const theirs = eq(conversations.assignedTo, userPubkey)
  await tx
    .update(conversations)
    .set({
      assignedTo: null,
      status: sql`CASE WHEN ${conversations.status} = 'active' THEN 'waiting' ELSE ${conversations.status} END`,
      updatedAt: new Date(),
    })
    .where(hubId === undefined ? theirs : and(theirs, eq(conversations.hubId, hubId)))
}

/**
 * Shred the `users` row in place: the pubkey stays (it is the primary key the
 * chain, the audit trail and other users' rows hang off), and everything that
 * would let it be read as a person — name, phone, roles, hub membership,
 * languages and preferences — goes. Without this the erased pubkey stays a
 * stable, richly described pseudonym (#2187).
 */
export async function anonymiseUserRow(tx: Pick<Database, 'update'>, userPubkey: string): Promise<void> {
  await tx
    .update(users)
    .set({
      status: 'erased',
      nameSealed: null,
      phoneSealed: null,
      webauthnUserHandle: null,
      active: false,
      encryptedSecretKey: '',
      availability: 'unavailable',
      roles: [],
      hubRoles: [],
      spokenLanguages: [],
      callPreference: null,
      uiLanguage: null,
      specializations: [],
      supportedMessagingChannels: [],
      teamId: null,
      supervisorPubkey: null,
      updatedAt: new Date(),
    })
    .where(eq(users.pubkey, userPubkey))
}

/**
 * THE way a `users` row is removed (#3278). A user's sigchain is never deleted:
 * it holds public keys and signatures only, it is append-only, and hub-chain
 * verification takes it as input — dropping it would make every hub link the
 * user's devices signed unverifiable for every member, and a pending member's
 * signed invite that names them as inviter unverifiable on approval.
 *
 * So a user with no chain is deleted, and a user with one keeps a minimal
 * identity row — the pubkey, shredded by {@link anonymiseUserRow} — after the
 * rows their foreign-key cascades would have removed are deleted by hand.
 * Nothing is written into the chain and no link is re-anchored or re-signed.
 *
 * Whichever way the row ends, the identity behind it is gone, so the keyed erased-actor marker
 * is written in the same transaction (#4185): the row was the only record that this key had
 * ever existed, and every path that creates a user refuses a marked key. The marker takes the
 * secret as a required argument, so a caller cannot remove a user without leaving it.
 *
 * Returns whether the row went (`deleted`) or was kept for the chain (`kept`).
 */
export async function removeUserRow(
  tx: Pick<Database, 'select' | 'delete' | 'update' | 'insert' | 'execute'>,
  userPubkey: string,
  markerSecret: string | undefined,
): Promise<'deleted' | 'kept'> {
  // Exclusive, held to commit: a creation of this key (`assertKeyNotErased`, shared) either
  // commits first, and finds its row removed here, or waits and finds the marker.
  await lockIdentityForErasure(tx, userPubkey)
  await markErasedActor(tx, userPubkey, markerSecret)
  const [link] = await tx
    .select({ id: sigchainLinks.id })
    .from(sigchainLinks)
    .where(eq(sigchainLinks.userPubkey, userPubkey))
    .limit(1)
  if (!link) {
    // The cascade would delete this row too, and with it the only hash the notifier knows it by.
    await releaseSignalContact(tx, userPubkey)
    await tx.delete(users).where(eq(users.pubkey, userPubkey))
    return 'deleted'
  }
  await deleteErasedUserRows(tx, userPubkey)
  // What `security_events.user_pubkey`'s ON DELETE SET NULL would have done to the events the
  // erasure scrub keeps (and to every event, for a caller that ran no scrub): they stop naming
  // a row that no longer says who it was.
  await tx.update(securityEvents).set({ userPubkey: null }).where(eq(securityEvents.userPubkey, userPubkey))
  await anonymiseUserRow(tx, userPubkey)
  return 'kept'
}
