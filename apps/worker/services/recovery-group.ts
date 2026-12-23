import { createHmac } from 'node:crypto'
import { eq, and, gt, lt, sql } from 'drizzle-orm'
import { ed25519Verify, recoveryLivenessVerify } from '@llamenos/crypto/ffi'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@shared/encoding'
import { resolveHubPermissions, type Role } from '@shared/permissions'
import type { Database } from '../db'
import {
  hubRecoveryGroups,
  hubRecoveryGroupShares,
  userRecoveryEnvelopes,
  recoverySessions,
  recoverySessionContributions,
  recoveryLivenessChallenges,
  users,
  userSignalContacts,
} from '../db/schema'
import { createLogger } from '../lib/logger'
import type { AuditService } from './audit'
import { derivePerUserHmacKey, hashSignalIdentifier, normalizeSignalIdentifier } from './signal-contacts'
import { appendValidatedSigchainLink, sigchainLockKey, CryptoKeyError, type SigchainLinkRecord } from './crypto-keys'

const logger = createLogger('service.recovery-group')

const MAX_VERIFICATION_ATTEMPTS = 5
const VERIFICATION_CODE_LENGTH = 6

/**
 * One refusal for a wrong, used, expired or exhausted code and for a session that
 * does not exist: `/initiate` hands an invented session id to a caller who named
 * nobody, and a different answer here would tell them so.
 */
const CODE_REFUSED = 'Invalid or expired verification code'

/**
 * One refusal for every reason a pubkey may not act as a share holder in a hub:
 * not a member of the hub any more, and not an enrolled share holder. Kept
 * identical so neither answer confirms the other.
 */
export const NOT_A_SHARE_HOLDER = 'Not a share holder for this hub'

/** How long an issued liveness challenge stays valid (#2782). */
const LIVENESS_CHALLENGE_TTL_MS = 5 * 60 * 1000

/** One holder's share entry in an enroll/rotate request. */
type ShareEnvelopeInput = {
  holderPubkey: string
  shareEnvelope: string
  /** Hex Ed25519 key derived from this holder's share — the liveness verifier. */
  livenessPublicKey: string
}

/** The member a recovery was started for, and where to reach them on Signal. */
export type RecoveryContact = { userPubkey: string; identifierHash: string }

/** Deliver a recovery code to `contact`; false when it could not be sent. */
export type SignalNotifierFn = (contact: RecoveryContact, code: string) => Promise<boolean>

export class RecoveryGroupError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 500 = 500,
  ) {
    super(message)
    this.name = 'RecoveryGroupError'
  }
}

/**
 * The role definitions membership resolution needs. Structurally typed rather
 * than importing `RolesService`, so a test can pass a two-line stub.
 * `RolesService.getRoles` satisfies it as-is.
 */
export interface RoleDefinitionSource {
  getRoles(): Promise<{ roles: Role[] }>
}

/** The admission rule every hub-scoped path applies; see `assertStillHubMember`. */
function isHubMember(user: { roles: string[]; hubRoles: unknown }, hubId: string, allRoles: Role[]): boolean {
  const hubRoles = (user.hubRoles as { hubId: string; roleIds: string[] }[] | null) ?? []
  return resolveHubPermissions(user.roles, hubRoles, allRoles, hubId).length > 0
}

export class RecoveryGroupService {
  /**
   * `roleSource` is REQUIRED, deliberately: contributing a Shamir share is
   * authorized on current hub membership (see `assertStillHubMember`), and
   * membership cannot be resolved without the role definitions. Making it
   * optional would make a fail-open construction expressible — a service
   * built without it would have to either skip the check or refuse every
   * contribution. Neither is acceptable, so the type system forbids it.
   */
  constructor(
    private readonly db: Database,
    private readonly roleSource: RoleDefinitionSource,
    private readonly audit?: AuditService,
  ) {}

  /**
   * Refuse unless `pubkey` still holds authority in `hubId` — #1620 gap 1.
   *
   * Being enrolled in `hub_recovery_group_shares` is NOT authorization on its
   * own. Nothing on any removal path deletes those rows today (a chain departure's
   * `revokeHubDepartureInTx`,
   * the GDPR cascade in `ErasureService.executeErasure`, and
   * `HubService.purgeHub` all omit the table, and `hub_recovery_groups`
   * has no FK to `hubs.id` for a cascade to travel), so without this check a
   * member removed from a hub stays a valid threshold participant in
   * reconstructing that hub's recovery secret indefinitely — the one capability
   * the hub shred's own target inventory calls out as "not a shred at all" if
   * it is left behind (`services/hub-shred-targets.ts`).
   *
   * "Still a member" is `resolveHubPermissions(...).length > 0` — the exact
   * admission rule `middleware/hub.ts`'s hubContext, `lib/hub-scope.ts`'s
   * `callerHasHubAccess` and ringing's candidate filter already apply. Taking
   * it from that one primitive is the point: "may this pubkey still act in
   * this hub" must not be able to drift from the answer every other path
   * gives. A super-admin qualifies everywhere; a non-super-admin global role
   * qualifies nowhere, because a global role survives removal from a hub
   * (#1037).
   *
   * Fails CLOSED. Membership that cannot be read is not membership: any error
   * from the two reads below refuses the contribution rather than falling
   * through to the enrolled-holder check.
   *
   * Throws the same error as the not-a-holder case in `contributeShare` so a
   * caller cannot distinguish "you were removed from the hub" from "you hold
   * no share here", the same reason `getUserEnvelope` collapses its two
   * refusal reasons into one message.
   */
  private async assertStillHubMember(pubkey: string, hubId: string): Promise<void> {
    let member: boolean
    try {
      const [rows, { roles: allRoles }] = await Promise.all([
        this.db
          .select({ roles: users.roles, hubRoles: users.hubRoles })
          .from(users)
          .where(eq(users.pubkey, pubkey))
          .limit(1),
        this.roleSource.getRoles(),
      ])
      member = rows[0] !== undefined && isHubMember(rows[0], hubId, allRoles)
    } catch (err) {
      logger.error('Hub membership could not be resolved — refusing contribution', {
        err,
        hubId,
      })
      throw new RecoveryGroupError(
        'Could not verify hub membership for this contributor',
        500,
      )
    }

    if (!member) {
      throw new RecoveryGroupError(NOT_A_SHARE_HOLDER, 403)
    }
  }

  async enrollHub(params: {
    hubId: string
    threshold: number
    totalShares: number
    groupPublicKey: string
    shareEnvelopes: ShareEnvelopeInput[]
    shareCommitments: string[]
    duressCommitments?: Array<string | null>
    sigchainLinkHash: string
    delayHours?: number
    emergencyFloorHours?: number
  }): Promise<void> {
    const {
      hubId,
      threshold,
      totalShares,
      groupPublicKey,
      shareEnvelopes,
      shareCommitments,
      duressCommitments,
      sigchainLinkHash,
      delayHours = 24,
      emergencyFloorHours = 4,
    } = params

    if (shareEnvelopes.length !== totalShares) {
      throw new RecoveryGroupError(
        `Expected ${totalShares} share envelopes, got ${shareEnvelopes.length}`,
        400,
      )
    }
    if (shareCommitments.length !== totalShares) {
      throw new RecoveryGroupError(
        `Expected ${totalShares} share commitments, got ${shareCommitments.length}`,
        400,
      )
    }
    if (threshold > totalShares) {
      throw new RecoveryGroupError(
        'Threshold cannot exceed totalShares',
        400,
      )
    }
    if (emergencyFloorHours > delayHours) {
      throw new RecoveryGroupError(
        'Emergency floor cannot exceed delay hours',
        400,
      )
    }

    await this.db.transaction(async (tx) => {
      await tx.delete(hubRecoveryGroups).where(eq(hubRecoveryGroups.hubId, hubId))

      await tx.insert(hubRecoveryGroups).values({
        hubId,
        groupPublicKey,
        threshold,
        totalShares,
        shareCommitments,
        duressCommitments: duressCommitments ?? null,
        sigchainLinkHash,
        delayHours,
        emergencyFloorHours,
        rotatedAt: null,
      })

      if (shareEnvelopes.length > 0) {
        await tx.insert(hubRecoveryGroupShares).values(
          shareEnvelopes.map((se) => ({
            hubId,
            holderPubkey: se.holderPubkey,
            shareEnvelope: se.shareEnvelope,
            livenessPublicKey: se.livenessPublicKey,
          })),
        )
      }
    })

    logger.info('Recovery group enrolled', { hubId, threshold, totalShares })
  }

  /**
   * Atomically rotate a hub's recovery group (D13): replace the group keypair,
   * per-holder share envelopes, AND re-wrap every existing user recovery
   * envelope for the new group public key — all in a single transaction.
   *
   * Zero-knowledge-preserving by construction: unlike a server-side re-wrap
   * (which would require the server to briefly hold the old group's private
   * key), the caller performs the HPKE open/reseal client-side and submits
   * only the resulting ciphertext — the server never sees plaintext PUK
   * seeds or private key material, exactly like `enrollHub`'s share
   * envelopes today.
   *
   * A departed share holder is excluded by simply omitting them from
   * `shareEnvelopes`/`shareCommitments` — after rotation their old share
   * (even if retained) is cryptographically useless: it corresponds to a
   * private key that no longer HPKE-decrypts anything, since every user
   * envelope is re-wrapped under the brand-new group public key in the same
   * transaction.
   *
   * Requires an existing group for the hub — use `enrollHub` for the initial
   * configuration. Requires a re-wrapped envelope for every user who
   * currently has one for this hub; a partial re-wrap would silently strand
   * the omitted user's recovery capability under a now-deleted key.
   */
  async rotateGroup(params: {
    hubId: string
    rotatedBy: string
    threshold: number
    totalShares: number
    groupPublicKey: string
    shareEnvelopes: ShareEnvelopeInput[]
    shareCommitments: string[]
    duressCommitments?: Array<string | null>
    sigchainLinkHash: string
    delayHours?: number
    emergencyFloorHours?: number
    rewrappedUserEnvelopes: Array<{ userPubkey: string; envelope: string }>
  }): Promise<void> {
    const {
      hubId,
      rotatedBy,
      threshold,
      totalShares,
      groupPublicKey,
      shareEnvelopes,
      shareCommitments,
      duressCommitments,
      sigchainLinkHash,
      delayHours = 24,
      emergencyFloorHours = 4,
      rewrappedUserEnvelopes,
    } = params

    if (shareEnvelopes.length !== totalShares) {
      throw new RecoveryGroupError(
        `Expected ${totalShares} share envelopes, got ${shareEnvelopes.length}`,
        400,
      )
    }
    if (shareCommitments.length !== totalShares) {
      throw new RecoveryGroupError(
        `Expected ${totalShares} share commitments, got ${shareCommitments.length}`,
        400,
      )
    }
    if (threshold > totalShares) {
      throw new RecoveryGroupError(
        'Threshold cannot exceed totalShares',
        400,
      )
    }
    if (emergencyFloorHours > delayHours) {
      throw new RecoveryGroupError(
        'Emergency floor cannot exceed delay hours',
        400,
      )
    }

    await this.db.transaction(async (tx) => {
      const existing = await tx
        .select({ hubId: hubRecoveryGroups.hubId })
        .from(hubRecoveryGroups)
        .where(eq(hubRecoveryGroups.hubId, hubId))
        .limit(1)

      if (existing.length === 0) {
        throw new RecoveryGroupError(
          'No recovery group configured for this hub — use enroll for initial setup',
          404,
        )
      }

      // D13 step 3c: every currently-enveloped user must be re-wrapped in
      // this same transaction, or they would be left pointing at ciphertext
      // for a group key the transaction is about to delete.
      const currentEnvelopes = await tx
        .select({ userPubkey: userRecoveryEnvelopes.userPubkey })
        .from(userRecoveryEnvelopes)
        .where(eq(userRecoveryEnvelopes.hubId, hubId))

      const currentUserPubkeys = new Set(currentEnvelopes.map((e) => e.userPubkey))
      const rewrappedUserPubkeys = new Set(rewrappedUserEnvelopes.map((e) => e.userPubkey))

      if (currentUserPubkeys.size !== rewrappedUserPubkeys.size ||
          [...currentUserPubkeys].some((pk) => !rewrappedUserPubkeys.has(pk))) {
        throw new RecoveryGroupError(
          'rewrappedUserEnvelopes must re-wrap exactly the set of users currently enrolled for this hub',
          409,
        )
      }

      // Atomic: delete old group (cascades to old shares), insert new group + shares.
      await tx.delete(hubRecoveryGroups).where(eq(hubRecoveryGroups.hubId, hubId))

      await tx.insert(hubRecoveryGroups).values({
        hubId,
        groupPublicKey,
        threshold,
        totalShares,
        shareCommitments,
        duressCommitments: duressCommitments ?? null,
        sigchainLinkHash,
        delayHours,
        emergencyFloorHours,
        rotatedAt: new Date(),
      })

      if (shareEnvelopes.length > 0) {
        await tx.insert(hubRecoveryGroupShares).values(
          shareEnvelopes.map((se) => ({
            hubId,
            holderPubkey: se.holderPubkey,
            shareEnvelope: se.shareEnvelope,
            livenessPublicKey: se.livenessPublicKey,
          })),
        )
      }

      for (const { userPubkey, envelope } of rewrappedUserEnvelopes) {
        await tx
          .update(userRecoveryEnvelopes)
          .set({ envelope, updatedAt: new Date() })
          .where(
            and(
              eq(userRecoveryEnvelopes.userPubkey, userPubkey),
              eq(userRecoveryEnvelopes.hubId, hubId),
            ),
          )
      }
    })

    if (this.audit) {
      await this.audit.log(
        'recoveryGroupRotated',
        rotatedBy,
        { hubId, threshold, totalShares, rewrappedCount: rewrappedUserEnvelopes.length },
        hubId,
      )
    }

    logger.info('Recovery group rotated', {
      hubId,
      threshold,
      totalShares,
      rewrappedCount: rewrappedUserEnvelopes.length,
    })
  }

  async getGroup(hubId: string) {
    const group = await this.db
      .select()
      .from(hubRecoveryGroups)
      .where(eq(hubRecoveryGroups.hubId, hubId))
      .limit(1)

    if (group.length === 0) {
      throw new RecoveryGroupError('No recovery group configured for this hub', 404)
    }

    const shares = await this.db
      .select({
        holderPubkey: hubRecoveryGroupShares.holderPubkey,
        lastLivenessProof: hubRecoveryGroupShares.lastLivenessProof,
        lastLivenessFailure: hubRecoveryGroupShares.lastLivenessFailure,
        createdAt: hubRecoveryGroupShares.createdAt,
      })
      .from(hubRecoveryGroupShares)
      .where(eq(hubRecoveryGroupShares.hubId, hubId))

    const g = group[0]
    return {
      hubId: g.hubId,
      groupPublicKey: g.groupPublicKey,
      threshold: g.threshold,
      totalShares: g.totalShares,
      shareCommitments: g.shareCommitments as string[],
      duressCommitments: g.duressCommitments as Array<string | null> | null,
      sigchainLinkHash: g.sigchainLinkHash,
      delayHours: g.delayHours,
      emergencyFloorHours: g.emergencyFloorHours,
      createdAt: g.createdAt.toISOString(),
      rotatedAt: g.rotatedAt?.toISOString() ?? null,
      shareHolderLiveness: shares.map((s) => ({
        holderPubkey: s.holderPubkey,
        lastLivenessProof: s.lastLivenessProof?.toISOString() ?? null,
        lastLivenessFailure: s.lastLivenessFailure?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
      })),
    }
  }

  /**
   * Start a recovery and send its code, answering the same way whether or not
   * `userIdentifier` belongs to anyone: `verificationSent` means "if that is a
   * member's contact, a code is on its way".
   *
   * Only the search is awaited, and it does the same work for everyone. What
   * follows a match is neither awaited nor reported: its duration or its failure
   * would tell the caller there was a member to find.
   */
  async initiateRecovery(params: {
    hubId: string
    userIdentifier: string
    newDevicePubkey: string
    signalNotifierFn: SignalNotifierFn
    hmacSecret: string
  }): Promise<{ sessionId: string; verificationSent: boolean }> {
    const { hubId, userIdentifier, newDevicePubkey, signalNotifierFn, hmacSecret } = params
    const sessionId = crypto.randomUUID()

    const [[group], contact] = await Promise.all([
      this.db
        .select({ delayHours: hubRecoveryGroups.delayHours })
        .from(hubRecoveryGroups)
        .where(eq(hubRecoveryGroups.hubId, hubId))
        .limit(1),
      this.findMemberByContact(hubId, userIdentifier, hmacSecret),
    ])

    if (group && contact) {
      const session = { sessionId, hubId, newDevicePubkey, hmacSecret, signalNotifierFn, contact, delayHours: group.delayHours }
      // On a later turn of the event loop, so none of it runs before the answer leaves.
      setImmediate(() => {
        this.startSession(session).catch((err) => logger.error('Recovery could not be started', { err, sessionId }))
      })
    }
    return { sessionId, verificationSent: true }
  }

  private async startSession(params: {
    sessionId: string
    hubId: string
    newDevicePubkey: string
    hmacSecret: string
    signalNotifierFn: SignalNotifierFn
    contact: RecoveryContact
    delayHours: number
  }): Promise<void> {
    const { sessionId, hubId, newDevicePubkey, hmacSecret, signalNotifierFn, contact, delayHours } = params

    const code = generateVerificationCode()
    await this.db.insert(recoverySessions).values({
      sessionId,
      hubId,
      userPubkey: contact.userPubkey,
      newDevicePubkey,
      status: 'pending',
      verificationCodeHash: hashVerificationCode(code, hmacSecret),
      expiresAt: new Date(Date.now() + delayHours * 60 * 60 * 1000),
    })
    logger.info('Recovery session initiated', { sessionId, hubId })

    if (!(await signalNotifierFn(contact, code))) {
      logger.error('Recovery code was not sent', { sessionId })
    }
  }

  /**
   * The active hub member who registered this Signal contact.
   *
   * Contacts are stored hashed under a key derived per user (signal-contacts.ts),
   * so there is no one hash to look up: each member's contact is compared under
   * that member's own key. Every candidate is hashed, matched or not.
   */
  private async findMemberByContact(
    hubId: string,
    userIdentifier: string,
    hmacSecret: string,
  ): Promise<RecoveryContact | undefined> {
    const [contacts, { roles: allRoles }] = await Promise.all([
      this.db
        .select({
          userPubkey: userSignalContacts.userPubkey,
          identifierHash: userSignalContacts.identifierHash,
          identifierType: userSignalContacts.identifierType,
          roles: users.roles,
          hubRoles: users.hubRoles,
        })
        .from(userSignalContacts)
        .innerJoin(users, eq(users.pubkey, userSignalContacts.userPubkey))
        .where(eq(users.active, true)),
      this.roleSource.getRoles(),
    ])
    return contacts
      .filter((c) => isHubMember(c, hubId, allRoles))
      .filter((c) => {
        const normalized = normalizeSignalIdentifier(userIdentifier.trim(), c.identifierType)
        return hashSignalIdentifier(normalized, derivePerUserHmacKey(hmacSecret, c.userPubkey)) === c.identifierHash
      })
      .at(0)
  }

  async verifyInitiation(params: {
    sessionId: string
    verificationCode: string
    hmacSecret: string
  }): Promise<{ ok: boolean; expiresAt: string }> {
    const { sessionId, verificationCode, hmacSecret } = params
    const pending = and(eq(recoverySessions.sessionId, sessionId), eq(recoverySessions.status, 'pending'))

    // Spend an attempt before looking at the code, in one statement: guesses sent
    // at the same moment each cost one, so the cap holds however they arrive.
    const [session] = await this.db
      .update(recoverySessions)
      .set({ verificationAttempts: sql`${recoverySessions.verificationAttempts} + 1` })
      .where(and(
        pending,
        lt(recoverySessions.verificationAttempts, MAX_VERIFICATION_ATTEMPTS),
        gt(recoverySessions.expiresAt, new Date()),
      ))
      .returning()

    if (!session) {
      // Out of attempts or out of time (or not a pending session: no row matches).
      await this.db.update(recoverySessions).set({ status: 'expired' }).where(pending)
      throw new RecoveryGroupError(CODE_REFUSED, 400)
    }

    if (hashVerificationCode(verificationCode, hmacSecret) !== session.verificationCodeHash) {
      throw new RecoveryGroupError(CODE_REFUSED, 400)
    }

    const group = await this.db
      .select({ delayHours: hubRecoveryGroups.delayHours })
      .from(hubRecoveryGroups)
      .where(eq(hubRecoveryGroups.hubId, session.hubId))
      .limit(1)

    const delayMs = (group[0]?.delayHours ?? 24) * 60 * 60 * 1000
    const expiresAt = new Date(Date.now() + delayMs)

    const verified = await this.db
      .update(recoverySessions)
      .set({
        status: 'verified',
        signalVerified: true,
        expiresAt,
      })
      .where(pending)
      .returning({ sessionId: recoverySessions.sessionId })
    // The same code entered twice at once: only one of them verifies the session.
    if (verified.length === 0) throw new RecoveryGroupError(CODE_REFUSED, 400)

    logger.info('Recovery session verified', { sessionId })
    return { ok: true, expiresAt: expiresAt.toISOString() }
  }

  /**
   * Store one holder's share and, once the threshold is met, move a `verified`
   * session to `active`.
   *
   * Contributions to one session take turns on its row lock, so each reads the
   * status and counts only after the one before it committed: shares sent at the
   * same moment cannot each count without the others and leave it short (#3947).
   *
   * Sending a share that is already counted changes nothing and answers with the
   * session as it stands, so a holder whose answer got lost can retry. The first
   * share a holder sent is the one kept.
   */
  async contributeShare(params: {
    sessionId: string
    contributorPubkey: string
    encryptedShare: string
    contributorSignature: string
  }): Promise<{ ok: boolean; status: string; contributionCount: number }> {
    const { sessionId, contributorPubkey, encryptedShare, contributorSignature } = params
    const thisSession = eq(recoverySessions.sessionId, sessionId)

    // Only for the hub, which never changes. Everything that can is read under the lock.
    const [found] = await this.db
      .select({ hubId: recoverySessions.hubId })
      .from(recoverySessions)
      .where(thisSession)
      .limit(1)

    if (!found) {
      throw new RecoveryGroupError('Session not found', 404)
    }

    // Current hub membership first, enrollment second (#1620). Enrollment is
    // evidence that this pubkey was GIVEN a share; it is not evidence that the
    // pubkey may still use it. Ordered this way so a pubkey with no authority
    // in the hub is refused without the enrolled-holder set ever being read.
    await this.assertStillHubMember(contributorPubkey, found.hubId)

    const holders = await this.db
      .select({ holderPubkey: hubRecoveryGroupShares.holderPubkey })
      .from(hubRecoveryGroupShares)
      .where(eq(hubRecoveryGroupShares.hubId, found.hubId))

    if (!holders.some((h) => h.holderPubkey === contributorPubkey)) {
      throw new RecoveryGroupError(NOT_A_SHARE_HOLDER, 403)
    }

    const result = await this.db.transaction(async (tx) => {
      const [session] = await tx
        .select({ status: recoverySessions.status })
        .from(recoverySessions)
        .where(thisSession)
        .for('update')
      if (!session) {
        throw new RecoveryGroupError('Session not found', 404)
      }

      const counted = await tx
        .select({ contributorPubkey: recoverySessionContributions.contributorPubkey })
        .from(recoverySessionContributions)
        .where(eq(recoverySessionContributions.sessionId, sessionId))

      if (counted.some((c) => c.contributorPubkey === contributorPubkey)) {
        return { status: session.status, contributionCount: counted.length }
      }

      if (session.status !== 'verified' && session.status !== 'active') {
        throw new RecoveryGroupError(
          `Session is in '${session.status}' state — contributions only accepted in 'verified' or 'active' state`,
          400,
        )
      }

      await tx.insert(recoverySessionContributions).values({
        sessionId,
        contributorPubkey,
        encryptedShare,
        contributorSignature,
      })
      const contributionCount = counted.length + 1

      const [group] = await tx
        .select({ threshold: hubRecoveryGroups.threshold })
        .from(hubRecoveryGroups)
        .where(eq(hubRecoveryGroups.hubId, found.hubId))
        .limit(1)

      if (session.status === 'verified' && contributionCount >= (group?.threshold ?? 2)) {
        await tx.update(recoverySessions).set({ status: 'active' }).where(thisSession)
        return { status: 'active', contributionCount }
      }
      return { status: session.status, contributionCount }
    })

    logger.info('Share contribution received', { sessionId, contributorPubkey, ...result })

    return { ok: true, ...result }
  }

  async getSession(sessionId: string) {
    const sessions = await this.db
      .select()
      .from(recoverySessions)
      .where(eq(recoverySessions.sessionId, sessionId))
      .limit(1)

    if (sessions.length === 0) {
      throw new RecoveryGroupError('Session not found', 404)
    }

    const session = sessions[0]

    const contributions = await this.db
      .select()
      .from(recoverySessionContributions)
      .where(eq(recoverySessionContributions.sessionId, sessionId))

    const group = await this.db
      .select({ threshold: hubRecoveryGroups.threshold })
      .from(hubRecoveryGroups)
      .where(eq(hubRecoveryGroups.hubId, session.hubId))
      .limit(1)

    const threshold = group[0]?.threshold ?? 2

    const now = Date.now()
    const expiresMs = session.expiresAt.getTime()
    const delayRemainingMs = Math.max(0, expiresMs - now)

    const releaseContributions = delayRemainingMs === 0 &&
      (session.status === 'active' || session.status === 'completed')

    return {
      sessionId: session.sessionId,
      hubId: session.hubId,
      userPubkey: session.userPubkey,
      newDevicePubkey: session.newDevicePubkey,
      status: session.status,
      signalVerified: session.signalVerified,
      contributionCount: contributions.length,
      threshold,
      delayRemainingMs,
      expiresAt: session.expiresAt.toISOString(),
      createdAt: session.createdAt.toISOString(),
      completedAt: session.completedAt?.toISOString() ?? null,
      cancelledAt: session.cancelledAt?.toISOString() ?? null,
      cancelledBy: session.cancelledBy ?? null,
      emergencyOverride: session.emergencyOverride as {
        justification: string
        approverPubkey: string
        approverSignature: string
      } | null,
      contributions: contributions.map((c) => ({
        contributorPubkey: c.contributorPubkey,
        encryptedShare: releaseContributions ? c.encryptedShare : null,
        contributorSignature: releaseContributions ? c.contributorSignature : null,
        contributedAt: c.contributedAt.toISOString(),
      })),
    }
  }

  async listSessions(hubId: string) {
    const sessions = await this.db
      .select()
      .from(recoverySessions)
      .where(eq(recoverySessions.hubId, hubId))
      .orderBy(recoverySessions.createdAt)

    return sessions.map((s) => ({
      sessionId: s.sessionId,
      hubId: s.hubId,
      userPubkey: s.userPubkey,
      newDevicePubkey: s.newDevicePubkey,
      status: s.status,
      signalVerified: s.signalVerified,
      expiresAt: s.expiresAt.toISOString(),
      createdAt: s.createdAt.toISOString(),
      completedAt: s.completedAt?.toISOString() ?? null,
      cancelledAt: s.cancelledAt?.toISOString() ?? null,
      cancelledBy: s.cancelledBy ?? null,
    }))
  }

  async cancelSession(params: {
    sessionId: string
    cancelledBy: string
    callerPubkey: string
    hasManagePermission: boolean
  }): Promise<void> {
    const { sessionId, cancelledBy, callerPubkey, hasManagePermission } = params

    const sessions = await this.db
      .select()
      .from(recoverySessions)
      .where(eq(recoverySessions.sessionId, sessionId))
      .limit(1)

    if (sessions.length === 0) {
      throw new RecoveryGroupError('Session not found', 404)
    }

    const session = sessions[0]

    if (!['pending', 'verified', 'active'].includes(session.status)) {
      throw new RecoveryGroupError(
        `Cannot cancel session in '${session.status}' state`,
        400,
      )
    }

    const isRecoveringUser = callerPubkey === session.userPubkey
    if (!isRecoveringUser && !hasManagePermission) {
      throw new RecoveryGroupError(
        'Only the recovering user or a recovery manager can cancel',
        403,
      )
    }

    await this.db
      .update(recoverySessions)
      .set({
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelledBy,
      })
      .where(eq(recoverySessions.sessionId, sessionId))

    logger.info('Recovery session cancelled', { sessionId, cancelledBy })
  }

  /**
   * Complete a recovery session (Phase 4, spec step 7): append a
   * self-authorizing `recovery-device-add` sigchain link for the recovering
   * user, then transition the session to `completed`.
   *
   * This link type is special: it is NOT verified against the account's
   * (lost) identity key like every other link type — it is signed by the
   * NEW device's own key (`session.newDevicePubkey`), which is the only
   * signing capability the recovering device actually possesses. The link
   * is still appended to the account's existing sigchain (`session.userPubkey`
   * never changes), so `userPubkey` remains the stable identifier used
   * everywhere else in the system. Verifiers accept this self-signed link
   * only because the payload's evidence — the session ID and the set of
   * contributing share holder pubkeys — can be independently checked
   * against `recovery_session_contributions`, and because the server only
   * accepts it once the session already reached `active` (≥ K contributions)
   * and its post-verification delay has elapsed.
   */
  async completeRecovery(params: {
    sessionId: string
    sigchainSeqNo: number
    sigchainPayload: Record<string, unknown>
    signature: string
    /** null for a genesis link (seqNo 1); '' accepted as a legacy alias. */
    prevHash: string | null
    hash: string
    signerDeviceId: string
    timestamp: string
  }): Promise<{ sigchainLink: SigchainLinkRecord }> {
    const { sessionId, sigchainSeqNo, sigchainPayload, signature, prevHash, hash, signerDeviceId, timestamp } = params

    const sessions = await this.db
      .select()
      .from(recoverySessions)
      .where(eq(recoverySessions.sessionId, sessionId))
      .limit(1)

    // Unauthenticated: until its code is verified, a session is answered for like
    // one that does not exist, or the caller learns that `/initiate` found somebody.
    const session = sessions[0]
    if (!session?.signalVerified) {
      throw new RecoveryGroupError('Session not found', 404)
    }

    if (session.status !== 'active') {
      throw new RecoveryGroupError(
        `Cannot complete session in '${session.status}' state`,
        400,
      )
    }

    if (new Date() < session.expiresAt) {
      throw new RecoveryGroupError(
        'Recovery delay period has not elapsed',
        403,
      )
    }

    const contributions = await this.db
      .select({ contributorPubkey: recoverySessionContributions.contributorPubkey })
      .from(recoverySessionContributions)
      .where(eq(recoverySessionContributions.sessionId, sessionId))

    const group = await this.db
      .select({ threshold: hubRecoveryGroups.threshold })
      .from(hubRecoveryGroups)
      .where(eq(hubRecoveryGroups.hubId, session.hubId))
      .limit(1)

    const threshold = group[0]?.threshold ?? 2
    if (contributions.length < threshold) {
      throw new RecoveryGroupError('Threshold contributions not met', 400)
    }
    const contributorPubkeys = new Set(contributions.map((c) => c.contributorPubkey))

    // Bind the self-signed payload to verifiable evidence — the session it
    // claims to complete, and a set of ≥ threshold distinct pubkeys that actually
    // contributed. A client cannot fabricate evidence the server doesn't
    // already have a record of.
    if (sigchainPayload.sessionId !== sessionId) {
      throw new RecoveryGroupError('Sigchain payload sessionId mismatch', 400)
    }
    const evidence = sigchainPayload.contributingHolderPubkeys
    if (
      !Array.isArray(evidence) ||
      new Set(evidence).size < threshold ||
      !evidence.every((pk) => typeof pk === 'string' && contributorPubkeys.has(pk))
    ) {
      throw new RecoveryGroupError(
        'Sigchain payload must list at least `threshold` verified contributing share holders',
        400,
      )
    }

    let insertedLink!: SigchainLinkRecord

    await this.db.transaction(async (tx) => {
      // Take the per-user sigchain advisory lock BEFORE reading the head —
      // see sigchainLockKey's doc comment (services/crypto-keys.ts) for why
      // SELECT...FOR UPDATE on the tip row is not sufficient. Without this,
      // a recovery completion racing a concurrent device_add/device_remove
      // append (or another recovery completion) could read the same chain
      // head as the other writer and fork the chain (#1146).
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sigchainLockKey(session.userPubkey)}))`)

      // appendValidatedSigchainLink is the single source of truth for
      // continuity (seqNo/prevHash against the head just read under the
      // lock above), canonical-hash recomputation, canonical-payload
      // number checks, and signature verification — the same checks every
      // sigchain append path uses (#1146, #1537). Self-authorizing:
      // verified against the NEW device's own key via verifySignatureAgainst,
      // not the account's identity key — the account's identity key is
      // exactly what was lost and is why recovery was needed.
      try {
        insertedLink = await appendValidatedSigchainLink(
          tx,
          session.userPubkey,
          {
            seqNo: sigchainSeqNo,
            linkType: 'recovery-device-add',
            payload: sigchainPayload,
            signature,
            prevHash,
            hash,
            signerDeviceId,
            signerPubkey: session.newDevicePubkey,
            timestamp,
          },
          { verifySignatureAgainst: session.newDevicePubkey },
        )
      } catch (e) {
        if (e instanceof CryptoKeyError) {
          throw new RecoveryGroupError(e.message, e.status)
        }
        throw e
      }

      await tx
        .update(recoverySessions)
        .set({
          status: 'completed',
          completedAt: new Date(),
        })
        .where(eq(recoverySessions.sessionId, sessionId))
    })

    if (this.audit) {
      await this.audit.log(
        'recoveryCompleted',
        session.userPubkey,
        { sessionId, hubId: session.hubId, newDevicePubkey: session.newDevicePubkey },
        session.hubId,
      )
    }

    logger.info('Recovery session completed — device authorized via sigchain', {
      sessionId,
      hubId: session.hubId,
      newDevicePubkey: session.newDevicePubkey,
    })

    return { sigchainLink: insertedLink }
  }

  async putUserEnvelope(params: {
    userPubkey: string
    hubId: string
    envelope: string
  }): Promise<void> {
    const { userPubkey, hubId, envelope } = params

    await this.db
      .insert(userRecoveryEnvelopes)
      .values({
        userPubkey,
        hubId,
        envelope,
      })
      .onConflictDoUpdate({
        target: [userRecoveryEnvelopes.userPubkey, userRecoveryEnvelopes.hubId],
        set: {
          envelope,
          updatedAt: new Date(),
        },
      })

    logger.info('User recovery envelope upserted', { userPubkey, hubId })
  }

  async getUserEnvelope(sessionId: string, hubId: string): Promise<string | null> {
    const sessions = await this.db
      .select()
      .from(recoverySessions)
      .where(eq(recoverySessions.sessionId, sessionId))
      .limit(1)

    // As in completeRecovery: an unverified session does not exist to this caller.
    const session = sessions[0]
    if (!session?.signalVerified) {
      throw new RecoveryGroupError('Session not found', 404)
    }

    // The caller-supplied `hubId` (a public route param — this endpoint is
    // unauthenticated and session-scoped, not hubRoles-scoped) must match
    // the session's own hub. Without this, a caller holding a valid session
    // for hub A could substitute hub B in the path and fetch that same
    // recovering user's hub-B envelope early, before any hub-B session of
    // their own reached this release gate. Same error as the unmet-gate
    // case below so the two are not distinguishable.
    if (session.hubId !== hubId) {
      throw new RecoveryGroupError(
        'Recovery envelope is not yet available for this session',
        403,
      )
    }

    // Same release gate as `getSession`'s contribution ciphertext: the
    // delay must have elapsed and the session must have reached `active`
    // (threshold met) or later. Gating on `completed` alone was backwards —
    // the recovering device needs this envelope's ciphertext to reconstruct
    // the PUK seed and complete the ceremony (which is what transitions the
    // session to `completed` in the first place).
    const delayElapsed = Date.now() >= session.expiresAt.getTime()
    const released = delayElapsed && (session.status === 'active' || session.status === 'completed')
    if (!released) {
      throw new RecoveryGroupError(
        'Recovery envelope is not yet available for this session',
        403,
      )
    }

    const envelope = await this.db
      .select({ envelope: userRecoveryEnvelopes.envelope })
      .from(userRecoveryEnvelopes)
      .where(
        and(
          eq(userRecoveryEnvelopes.userPubkey, session.userPubkey),
          eq(userRecoveryEnvelopes.hubId, hubId),
        ),
      )
      .limit(1)

    return envelope[0]?.envelope ?? null
  }

  /**
   * The share envelope enrolled for `holderPubkey` in `hubId` — and only that
   * one. The holder is the AUTHENTICATED caller's pubkey, supplied by the
   * route from the session, so there is no input with which to name another
   * holder: the WHERE clause is `(hub_id, holder_pubkey)`, the table's primary
   * key, and can match at most the caller's own row.
   *
   * Same gate as `contributeShare` (#1620): current hub membership first, then
   * enrollment. Both refusals are one error with one message, so a response
   * cannot tell "you were removed from the hub" from "you hold no share here"
   * from "this hub has no recovery group" — none of those may be probed.
   */
  async getMyShareEnvelope(params: {
    hubId: string
    holderPubkey: string
  }): Promise<{ hubId: string; shareEnvelope: string }> {
    const { hubId, holderPubkey } = params

    await this.assertStillHubMember(holderPubkey, hubId)

    const rows = await this.db
      .select({ shareEnvelope: hubRecoveryGroupShares.shareEnvelope })
      .from(hubRecoveryGroupShares)
      .where(
        and(
          eq(hubRecoveryGroupShares.hubId, hubId),
          eq(hubRecoveryGroupShares.holderPubkey, holderPubkey),
        ),
      )
      .limit(1)

    if (rows.length === 0) {
      throw new RecoveryGroupError(NOT_A_SHARE_HOLDER, 403)
    }

    return { hubId, shareEnvelope: rows[0].shareEnvelope }
  }

  /**
   * Issue a fresh, single-use liveness challenge for the authenticated holder
   * (#2782). Replaces any challenge still outstanding for (hub, holder), so at
   * most one is live per holder.
   *
   * Same gate as `getMyShareEnvelope`: current hub membership first, then
   * enrollment, refused with one message. A share row enrolled without a
   * liveness key (before #2782) cannot be proven at all, and says so rather
   * than handing out a challenge no proof could satisfy.
   */
  async issueLivenessChallenge(params: {
    hubId: string
    holderPubkey: string
  }): Promise<{ challenge: string; expiresAt: string }> {
    const { hubId, holderPubkey } = params

    await this.assertStillHubMember(holderPubkey, hubId)

    const rows = await this.db
      .select({ livenessPublicKey: hubRecoveryGroupShares.livenessPublicKey })
      .from(hubRecoveryGroupShares)
      .where(
        and(
          eq(hubRecoveryGroupShares.hubId, hubId),
          eq(hubRecoveryGroupShares.holderPubkey, holderPubkey),
        ),
      )
      .limit(1)

    if (rows.length === 0) {
      throw new RecoveryGroupError(NOT_A_SHARE_HOLDER, 403)
    }
    if (!rows[0].livenessPublicKey) {
      throw new RecoveryGroupError(
        'This share was enrolled without a liveness key — rotate the recovery group to enable liveness proofs',
        409,
      )
    }

    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    const challenge = bytesToHex(bytes)
    const expiresAt = new Date(Date.now() + LIVENESS_CHALLENGE_TTL_MS)

    await this.db
      .insert(recoveryLivenessChallenges)
      .values({ hubId, holderPubkey, challenge, expiresAt })
      .onConflictDoUpdate({
        target: [recoveryLivenessChallenges.hubId, recoveryLivenessChallenges.holderPubkey],
        set: { challenge, expiresAt, createdAt: new Date() },
      })

    return { challenge, expiresAt: expiresAt.toISOString() }
  }

  /**
   * Verify a liveness proof and record the outcome (#2782).
   *
   * The proof is an Ed25519 signature, under the key the enrolling client
   * derived from this holder's Shamir share, over (hubId, holderPubkey,
   * challenge) — see `packages/crypto/src/recovery_liveness.rs`. Producing it
   * requires holding the share; the server verifies it with the stored
   * `livenessPublicKey` and never sees the share.
   *
   * The challenge is consumed atomically BEFORE the signature is checked, so it
   * is single-use whatever the outcome. An unknown, expired, already-used or
   * other-hub challenge is refused (409) without touching the holder's
   * liveness — it says nothing about the share. A signature that does not
   * verify against a live challenge IS evidence about the share: it clears
   * `lastLivenessProof` (so the holder stops reading as healthy), stamps
   * `lastLivenessFailure` for admins, and is audit-logged.
   */
  async submitLivenessProof(params: {
    hubId: string
    holderPubkey: string
    challenge: string
    proof: string
  }): Promise<{ verifiedAt: string }> {
    const { hubId, holderPubkey, challenge, proof } = params

    await this.assertStillHubMember(holderPubkey, hubId)

    const shares = await this.db
      .select({ livenessPublicKey: hubRecoveryGroupShares.livenessPublicKey })
      .from(hubRecoveryGroupShares)
      .where(
        and(
          eq(hubRecoveryGroupShares.hubId, hubId),
          eq(hubRecoveryGroupShares.holderPubkey, holderPubkey),
        ),
      )
      .limit(1)

    if (shares.length === 0) {
      throw new RecoveryGroupError(NOT_A_SHARE_HOLDER, 403)
    }

    const consumed = await this.db
      .delete(recoveryLivenessChallenges)
      .where(
        and(
          eq(recoveryLivenessChallenges.hubId, hubId),
          eq(recoveryLivenessChallenges.holderPubkey, holderPubkey),
          eq(recoveryLivenessChallenges.challenge, challenge),
          sql`${recoveryLivenessChallenges.expiresAt} > now()`,
        ),
      )
      .returning({ challenge: recoveryLivenessChallenges.challenge })

    if (consumed.length === 0) {
      throw new RecoveryGroupError(
        'Liveness challenge is unknown, expired or already used — request a new one',
        409,
      )
    }

    const livenessPublicKey = shares[0].livenessPublicKey
    let verified = false
    if (livenessPublicKey) {
      try {
        verified = recoveryLivenessVerify(
          hexToBytes(livenessPublicKey),
          hubId,
          holderPubkey,
          hexToBytes(challenge),
          hexToBytes(proof),
        )
      } catch (err) {
        logger.warn('Liveness proof could not be checked — treating as failed', { err, hubId })
        verified = false
      }
    }

    const now = new Date()
    const holderRow = and(
      eq(hubRecoveryGroupShares.hubId, hubId),
      eq(hubRecoveryGroupShares.holderPubkey, holderPubkey),
    )

    if (!verified) {
      await this.db
        .update(hubRecoveryGroupShares)
        .set({ lastLivenessProof: null, lastLivenessFailure: now })
        .where(holderRow)
      if (this.audit) {
        await this.audit.log('recoveryShareLivenessFailed', holderPubkey, { hubId }, hubId)
      }
      logger.warn('Share liveness proof failed verification', { hubId, holderPubkey })
      throw new RecoveryGroupError('Liveness proof did not verify against this share', 403)
    }

    await this.db
      .update(hubRecoveryGroupShares)
      .set({ lastLivenessProof: now })
      .where(holderRow)
    if (this.audit) {
      await this.audit.log('recoveryShareLivenessProven', holderPubkey, { hubId }, hubId)
    }
    logger.info('Share liveness proof verified', { hubId, holderPubkey })
    return { verifiedAt: now.toISOString() }
  }

  async applyEmergencyOverride(params: {
    sessionId: string
    approverPubkey: string
    justification: string
    signature: string
  }): Promise<void> {
    const { sessionId, approverPubkey, justification, signature } = params

    const sessions = await this.db
      .select()
      .from(recoverySessions)
      .where(eq(recoverySessions.sessionId, sessionId))
      .limit(1)

    if (sessions.length === 0) {
      throw new RecoveryGroupError('Session not found', 404)
    }

    const session = sessions[0]

    if (session.status !== 'verified' && session.status !== 'active') {
      throw new RecoveryGroupError(
        `Cannot apply emergency override to session in '${session.status}' state`,
        400,
      )
    }

    if (approverPubkey === session.userPubkey) {
      throw new RecoveryGroupError('Approver cannot be the recovering user', 403)
    }

    // Verify the approver's Ed25519 signature over the sessionId
    let signatureValid: boolean
    try {
      signatureValid = ed25519Verify(
        hexToBytes(approverPubkey),
        utf8ToBytes(sessionId),
        hexToBytes(signature),
      )
    } catch {
      signatureValid = false
    }
    if (!signatureValid) {
      throw new RecoveryGroupError('Invalid approver signature', 403)
    }

    const group = await this.db
      .select({ emergencyFloorHours: hubRecoveryGroups.emergencyFloorHours })
      .from(hubRecoveryGroups)
      .where(eq(hubRecoveryGroups.hubId, session.hubId))
      .limit(1)

    const emergencyFloorHours = group[0]?.emergencyFloorHours ?? 4
    const expiresAt = new Date(Date.now() + emergencyFloorHours * 60 * 60 * 1000)

    await this.db
      .update(recoverySessions)
      .set({
        status: 'active',
        signalVerified: true,
        expiresAt,
        emergencyOverride: {
          justification,
          approverPubkey,
          approverSignature: signature,
        },
      })
      .where(eq(recoverySessions.sessionId, sessionId))

    logger.info('Emergency override applied', { sessionId, approverPubkey })
  }

  /**
   * TEST-ONLY: directly create a recovery session in an arbitrary status,
   * bypassing the Signal verification ceremony (Phase 1). Exists solely so
   * BDD tests can exercise the contribution/completion flow without a live
   * signal-notifier sidecar or a way to intercept the out-of-band
   * verification code. Only reachable through the ENVIRONMENT=development
   * + X-Test-Secret-gated dev route in routes/dev.ts — never wired to any
   * authenticated or public production route.
   */
  async seedSessionForTesting(params: {
    hubId: string
    userPubkey: string
    newDevicePubkey: string
    status: 'pending' | 'verified' | 'active' | 'completed' | 'expired' | 'cancelled'
    expiresInMs: number
    /** The code a `pending` session was sent, so a test can answer it for real. */
    verification?: { code: string; hmacSecret: string }
  }): Promise<{ sessionId: string }> {
    const { hubId, userPubkey, newDevicePubkey, status, expiresInMs, verification } = params
    const [inserted] = await this.db
      .insert(recoverySessions)
      .values({
        hubId,
        userPubkey,
        newDevicePubkey,
        status,
        signalVerified: status !== 'pending',
        verificationCodeHash: verification ? hashVerificationCode(verification.code, verification.hmacSecret) : null,
        expiresAt: new Date(Date.now() + expiresInMs),
      })
      .returning({ sessionId: recoverySessions.sessionId })

    return { sessionId: inserted.sessionId }
  }
}

/** The only form a verification code is stored in. */
function hashVerificationCode(code: string, hmacSecret: string): string {
  return createHmac('sha256', hmacSecret).update(code).digest('hex')
}

function generateVerificationCode(): string {
  const buf = new Uint8Array(4)
  crypto.getRandomValues(buf)
  const num = ((buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0
  return String(num % 1_000_000).padStart(VERIFICATION_CODE_LENGTH, '0')
}
