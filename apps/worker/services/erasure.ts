/**
 * ErasureService — manages account erasure lifecycle.
 *
 * Handles self-service erasure requests (with configurable delay),
 * admin immediate erasure, cryptographic cascade execution,
 * and envelope revocation job queuing.
 */
import { eq, and, or, ne, sql, asc, desc, count, inArray, isNull, type SQL } from 'drizzle-orm'
import type { Database } from '../db'
import {
  erasureRequests,
  erasureConfig,
  envelopeRevocationJobs,
  auditUserKeys,
  erasedActors,
  firehoseConnections,
  users,
  auditLog,
  provisionRooms,
  groupGrants,
  hubs,
  retentionPlatformFloors,
  securityEvents,
} from '../db/schema'
import { auditKeyLockKey, forgetErasedActors, lockIdentityForErasure, markErasedActor } from './erased-actors'
import { anonymiseUserRow, deleteErasedUserRows, removeUserRow, scrubErasedUserFromOtherRows } from './erasure-user-references'
import { HubNotFoundError, ServiceError, UnknownAuditActorError } from './service-error'
import { adminStateOf, assertHubsKeepEffectiveAuthority, assertInstanceKeepsSuperAdmin, listAdminPubkeys, type HubRoleAssignment } from '../lib/hub-admin'
import { createLogger } from '../lib/logger'
import { erasedActorMarker } from '../lib/crypto'
import { ERASED_ACTOR, type AuditService } from './audit'
import { SIP_REVOCATION_EVENT } from '../telephony/registrar'
import { ed25519Verify } from '@llamenos/crypto/ffi'
import { hexToBytes, utf8ToBytes } from '@shared/encoding'
import { LABEL_ERASURE_OVERRIDE_SIG } from '@shared/crypto-labels'
import { WORKER_TICK_INTERVAL_MS } from '../metrics/worker-liveness'
import type { IncidentCheck, IncidentCheckResult } from './incidents'
import { ErasureStageError, failureDetail, stageFailure, type ErasureFailureRecord } from './erasure-failure'

const logger = createLogger('services.erasure')

// Emergency override minimum floor — hard-coded, not configurable
const EMERGENCY_MIN_HOURS = 4

// Per-hub erasure config defaults, applied until an admin saves a config row
export const DEFAULT_ERASURE_DELAY_HOURS = 72
export const DEFAULT_EMERGENCY_OVERRIDE_ENABLED = true
/** The undo window before a hub crypto-shred executes, when no config row exists. */
export const DEFAULT_HUB_SHRED_DELAY_HOURS = 48

/**
 * How long a request may sit past `execute_at` before it is OVERDUE (#2323).
 * Three `erasure-expiry` ticks: a healthy worker claims a due request within
 * one, so a request still unclaimed after three is not "about to run" — the
 * worker is stopped, wedged or failing.
 */
export const ERASURE_DEADLINE_GRACE_MS = 3 * WORKER_TICK_INTERVAL_MS['erasure-expiry']

type StalledRow = { count: number | string; oldest_age_seconds: number | string | null }

function stalledResult(rows: StalledRow[]): IncidentCheckResult {
  const row = rows[0]
  if (!row) throw new Error('revocation_stalled check: aggregate query returned no row')
  const n = Number(row.count)
  if (n === 0) return { count: 0, oldestAgeSeconds: null }
  if (row.oldest_age_seconds === null) throw new Error('revocation_stalled check: matching jobs with no oldest age')
  return { count: n, oldestAgeSeconds: Number(row.oldest_age_seconds) }
}

/** Jobs one envelope-revocation tick claims at most. */
export const ENVELOPE_REVOCATION_BATCH = 10

/**
 * How long a claim on an envelope-revocation job holds without being renewed. A
 * worker renews it for as long as the job runs ({@link holdingRevocationClaim});
 * one still unfinished this long after the last renewal (its attempt failed, or
 * its worker died) is claimed again. Short enough that a failing job is retried
 * several times before it counts as stalled.
 */
export const ENVELOPE_REVOCATION_CLAIM_MS = 10 * 60_000

/** How often a running job's claim is renewed: several renewals may fail before it lapses. */
const ENVELOPE_REVOCATION_CLAIM_RENEW_MS = ENVELOPE_REVOCATION_CLAIM_MS / 5

/**
 * How long an envelope-revocation job may stay unfinished before the
 * `revocation_stalled` check raises it. A healthy worker finishes a job within a
 * tick or a few, so a job still unfinished after an hour is failing, not waiting.
 */
export const ENVELOPE_REVOCATION_STALL_MS = 60 * 60_000

/**
 * The statuses that mean "the deadline is a promise not yet kept": still
 * waiting (`pending`), or claimed by a worker that never finished it
 * (`executing` — a process that died between the CAS claim and
 * `markCompleted`/`markFailed` strands the request there, and
 * `getExpiredPendingRequests` never offers it again).
 */
const UNFINISHED_ERASURE_STATUSES = ['pending', 'executing'] as const

/** `failed` is terminal for the worker: only an operator's retry or abandon moves it (#2347). */
const FAILED_ERASURE_STATUSES = ['failed'] as const

/**
 * SQL predicate over `erasure_requests er`: the request concerns `hubId` — a
 * hub-scope shred of it, or a person's erasure whose subject is a member of it.
 */
function concernsHub(hubId: string): SQL {
  return sql`(
    (er.scope = 'hub' AND er.hub_id = ${hubId})
    OR (er.scope = 'user' AND EXISTS (
      SELECT 1 FROM users u, jsonb_array_elements(u.hub_roles) AS hr
      WHERE u.pubkey = er.user_id AND hr->>'hubId' = ${hubId}
    ))
  )`
}

/**
 * SQL predicate over `erasure_requests er`: the request concerns NO hub that
 * exists — a person who belongs to none (or whose row is gone), or a shred of a
 * hub that is no longer there. The per-hub checks enumerate the `hubs` table,
 * so these are the requests every per-hub count misses (#2347).
 */
function concernsNoHub(): SQL {
  return sql`(
    (er.scope = 'hub' AND NOT EXISTS (SELECT 1 FROM hubs h WHERE h.id = er.hub_id))
    OR (er.scope = 'user' AND NOT EXISTS (
      SELECT 1 FROM users u, jsonb_array_elements(u.hub_roles) AS hr, hubs h
      WHERE u.pubkey = er.user_id AND h.id = hr->>'hubId'
    ))
  )`
}

/**
 * Whose erasure requests a listing may show (#2363). Required, never defaulted:
 * an unfiltered list is a roster of every organisation's callers who asked to
 * be forgotten, and the omission of a filter is exactly how one leaked.
 *  - `hub`: the requests that concern this hub — what an `erasure:admin` holder
 *    inside it may read;
 *  - `platform`: only the requests that concern no hub, which have no hub admin
 *    to read them. Never the requests of a hub.
 */
export type ErasureAudience = { kind: 'hub'; hubId: string } | { kind: 'platform' }

/**
 * SQL predicate: `column` (a jsonb array of HPKE envelopes) holds an envelope
 * addressed to `pubkey`.
 *
 * Compares the pubkey as a text parameter, read out of each array element with
 * `->>`. The obvious-looking `column @> ${JSON.stringify([{ pubkey }])}::jsonb`
 * does NOT work: binding a JS *string* to a jsonb parameter position reaches
 * Postgres double-encoded — a jsonb *string scalar*, not an array — so the
 * containment matched nothing. Here that meant the gating COUNT came back 0 and
 * all three envelope-stripping UPDATEs touched 0 rows, so a removed or erased
 * user kept every envelope (and so the ability to decrypt the content) while
 * the job reported success. `identity.ts` carries the same warning for the same
 * reason; this is the corrected form.
 */
function hasEnvelopeFor(column: SQL, pubkey: string): SQL {
  return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${column}) AS envelope WHERE envelope->>'pubkey' = ${pubkey})`
}

/**
 * Blob-envelope-mirror deletion, injected by the service registry. The hub
 * shred leaves queued scope='hub' marker jobs in envelope_revocation_jobs when a
 * crash or a store failure follows the database commit; the
 * retry path here finishes those rather than losing the mirrors silently.
 */
export interface BlobMirrorDeleter {
  deleteEnvelopeMirrors(fileIds: string[]): Promise<void>
}

/**
 * Run `work` on an envelope-revocation job, renewing its claim until it settles,
 * so no other worker takes the job however long it runs (#4221).
 */
export async function holdingRevocationClaim<T>(
  db: Database,
  jobId: string,
  work: () => Promise<T>,
  renewMs: number = ENVELOPE_REVOCATION_CLAIM_RENEW_MS,
): Promise<T> {
  const renewal = setInterval(() => {
    db.update(envelopeRevocationJobs)
      .set({ lastAttemptedAt: sql`NOW()` })
      .where(eq(envelopeRevocationJobs.id, jobId))
      .catch((err) => logger.error('Could not renew an envelope revocation claim', { jobId, error: err }))
  }, renewMs)
  try {
    return await work()
  } finally {
    clearInterval(renewal)
  }
}

/**
 * What the server can say about the actor of an audit append.
 *
 *  - `active`:   a user row that is not erased.
 *  - `erased`:   a user row that is erased, or no row but the durable marker an
 *                account-deleting erasure leaves (`erased_actors`).
 *  - `non-user`: a registered actor that is not a person: the pubkey of a firehose
 *                agent connection. Erasure never applies to it.
 *  - `unknown`:  no row, no marker, not registered. NOT "fine": a missing row is no
 *                evidence the actor never existed (#3672), so the append is refused.
 *
 * `'system'` is not here: it is no pubkey, and the audit service never asks.
 */
export type AuditActorStanding = 'active' | 'erased' | 'non-user' | 'unknown'

/**
 * How the cascade ends. `anonymize` keeps the pubkey as an anonymised row other
 * rows reference (a person's own erasure request). `delete` removes the row too
 * (an administrator deleting an account) — except for a user who has a sigchain,
 * whose pubkey-only row stays for the chain's sake (#3278, `removeUserRow`).
 */
export type ErasureMode = 'anonymize' | 'delete'

export class ErasureService {
  constructor(
    protected db: Database,
    private readonly blobMirrors?: BlobMirrorDeleter,
    /**
     * HMAC_SECRET: keys the `erased_actors` marker. Needed to delete an account and to
     * decide the standing of an actor that has no user row; absent, those throw rather
     * than guess.
     */
    private readonly markerSecret?: string,
    private readonly claimRenewMs?: number,
  ) {}

  /**
   * Forget the erased-actor markers of fixture accounts. For the secret-gated dev surface only: its
   * teardown removes a sample cast whose keys live for one process, so the next seed can ask for
   * the same keys. Nothing a real route reaches calls it.
   */
  async forgetFixtureMarkers(pubkeys: readonly string[]): Promise<void> {
    await forgetErasedActors(this.db, pubkeys, this.markerSecret)
  }

  private markerOf(pubkey: string): string {
    if (!this.markerSecret) {
      throw new Error('ErasureService needs HMAC_SECRET to mark or look up an erased account')
    }
    return erasedActorMarker(pubkey, this.markerSecret)
  }

  /**
   * Who `pubkey` is to the audit log, read on `tx`. A user row decides first; with none
   * left, the erasure marker; then the registered non-user actors. Anything else is
   * `unknown`, which callers refuse.
   */
  async auditActorStanding(
    tx: Pick<Database, 'select'>,
    pubkey: string,
  ): Promise<AuditActorStanding> {
    const [row] = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.pubkey, pubkey))
      .limit(1)
    if (row) return row.status === 'erased' ? 'erased' : 'active'

    const [marker] = await tx
      .select({ actorHash: erasedActors.actorHash })
      .from(erasedActors)
      .where(eq(erasedActors.actorHash, this.markerOf(pubkey)))
      .limit(1)
    if (marker) return 'erased'

    const [agent] = await tx
      .select({ id: firehoseConnections.id })
      .from(firehoseConnections)
      .where(eq(firehoseConnections.agentPubkey, pubkey))
      .limit(1)
    return agent ? 'non-user' : 'unknown'
  }

  // ---------------------------------------------------------------------------
  // Erasure Config (per-hub)
  // ---------------------------------------------------------------------------

  async getConfig(hubId: string): Promise<{
    hubId: string
    delayHours: number
    hubShredDelayHours: number
    emergencyOverrideEnabled: boolean
    updatedAt: Date
    updatedBy: string
  } | null> {
    const [row] = await this.db
      .select()
      .from(erasureConfig)
      .where(eq(erasureConfig.hubId, hubId))
      .limit(1)
    return row ?? null
  }

  /**
   * The config that is actually in force for a hub: the saved row, or the
   * defaults when no admin has saved one yet (updatedAt/updatedBy null).
   */
  async getEffectiveConfig(hubId: string): Promise<{
    hubId: string
    delayHours: number
    hubShredDelayHours: number
    emergencyOverrideEnabled: boolean
    updatedAt: Date | null
    updatedBy: string | null
  }> {
    const row = await this.getConfig(hubId)
    return row ?? {
      hubId,
      delayHours: DEFAULT_ERASURE_DELAY_HOURS,
      hubShredDelayHours: DEFAULT_HUB_SHRED_DELAY_HOURS,
      emergencyOverrideEnabled: DEFAULT_EMERGENCY_OVERRIDE_ENABLED,
      updatedAt: null,
      updatedBy: null,
    }
  }

  async upsertConfig(
    hubId: string,
    updates: { delayHours?: number; emergencyOverrideEnabled?: boolean },
    updatedBy: string,
    platformMinDelayHours: number,
  ): Promise<void> {
    if (updates.delayHours !== undefined) {
      if (updates.delayHours < 24 || updates.delayHours > 168) {
        throw new ServiceError(400, 'delayHours must be between 24 and 168')
      }
      if (updates.delayHours < platformMinDelayHours) {
        throw new ServiceError(
          400,
          `delayHours cannot be less than platform floor (${platformMinDelayHours}h)`,
        )
      }
    }

    const existing = await this.getConfig(hubId)
    if (existing) {
      await this.db
        .update(erasureConfig)
        .set({
          ...(updates.delayHours !== undefined && {
            delayHours: updates.delayHours,
          }),
          ...(updates.emergencyOverrideEnabled !== undefined && {
            emergencyOverrideEnabled: updates.emergencyOverrideEnabled,
          }),
          updatedAt: new Date(),
          updatedBy,
        })
        .where(eq(erasureConfig.hubId, hubId))
    } else {
      await this.db.insert(erasureConfig).values({
        hubId,
        delayHours: updates.delayHours ?? DEFAULT_ERASURE_DELAY_HOURS,
        emergencyOverrideEnabled: updates.emergencyOverrideEnabled ?? DEFAULT_EMERGENCY_OVERRIDE_ENABLED,
        updatedAt: new Date(),
        updatedBy,
      })
    }
  }

  // ---------------------------------------------------------------------------
  // Erasure Request Lifecycle
  // ---------------------------------------------------------------------------

  async getMyRequest(userId: string): Promise<typeof erasureRequests.$inferSelect | null> {
    const [row] = await this.db
      .select()
      .from(erasureRequests)
      .where(
        and(
          eq(erasureRequests.userId, userId),
          eq(erasureRequests.status, 'pending'),
        ),
      )
      .limit(1)
    return row ?? null
  }

  async createSelfRequest(
    userId: string,
    hubId: string,
    justification?: string,
    emergency?: {
      coApproverPubkey: string
      coApproverSignature: string
      timestamp: string
    },
  ): Promise<typeof erasureRequests.$inferSelect> {
    // Check for existing pending request
    const existing = await this.getMyRequest(userId)
    if (existing) {
      throw new ServiceError(409, 'Erasure request already pending')
    }

    // Get hub config for delay
    const config = await this.getConfig(hubId)
    const delayHours = config?.delayHours ?? DEFAULT_ERASURE_DELAY_HOURS

    let effectiveDelayHours = delayHours
    let isEmergency = false

    if (emergency) {
      await this.verifyCoApproval(userId, userId, await this.hubsInScopeOfSelfErasure(userId, hubId), emergency, config)
      effectiveDelayHours = EMERGENCY_MIN_HOURS
      isEmergency = true
    }

    const executeAt = new Date(Date.now() + effectiveDelayHours * 60 * 60 * 1000)

    // Erasure of a hub's only admin is refused until a handover (#2126). Checked
    // here so the person is told when they ask rather than 72 hours later, and
    // under the hub's admin-set lock so a peer cannot be removed between the
    // check and the insert — once the request exists, the requester no longer
    // counts as an admin, which is what protects the hub from then on.
    return this.db.transaction(async (tx) => {
      await this.assertErasureKeepsHubAdmins(tx, userId)

      const [row] = await tx
        .insert(erasureRequests)
        .values({
          userId,
          status: 'pending',
          requestedBy: userId,
          requestedAt: new Date(),
          executeAt,
          justification: justification ?? null,
          emergencyOverride: isEmergency,
          coApproverPubkey: emergency?.coApproverPubkey ?? null,
          coApproverSignature: emergency?.coApproverSignature ?? null,
        })
        .returning()

      return row
    })
  }

  /**
   * Erasing an account removes it from every hub it administers, so the hub-admin
   * invariant (#2126) applies: if the user is the only admin of any hub the
   * erasure is refused with a 409 naming the hub, and succeeds once another
   * active admin exists there. Erasure is deferred, not denied — the subject
   * (or an operator) makes someone else an admin, or deletes the hub, and
   * retries. The refusal says so, because erasure is a legal obligation and a
   * bare "no" would leave the person with no route to it.
   *
   * The subject is never counted as their own replacement: `assertHubsKeepEffectiveAuthority`
   * counts the hub's admins excluding them, and its candidate filter (the one
   * `listAdminPubkeys` uses) already drops anyone with an erasure in flight.
   *
   * The instance's last super-admin is refused on the same terms (#3947).
   */
  private async assertErasureKeepsHubAdmins(
    tx: Pick<Database, 'select' | 'execute'>,
    userId: string,
    mode: ErasureMode = 'anonymize',
  ): Promise<boolean> {
    // Row lock, as on every other guarded path: the guard locks the hubs named in
    // this row, so it must not be a snapshot a concurrent grant can outdate.
    const [current] = await tx.select().from(users).where(eq(users.pubkey, userId)).for('update').limit(1)
    if (!current) return false
    await assertInstanceKeepsSuperAdmin(tx, userId, mode === 'delete' ? 'delete this user' : 'erase this account')
    try {
      await assertHubsKeepEffectiveAuthority(
        tx,
        userId,
        adminStateOf(current),
        { active: false, status: 'erased', hubRoles: [] },
        mode === 'delete' ? 'delete this user' : 'erase this account',
      )
    } catch (err) {
      if (mode === 'anonymize' && err instanceof ServiceError && err.status === 409) {
        throw new ServiceError(
          409,
          `${err.message} Erasure is not denied: once that hub has another admin, request it again.`,
        )
      }
      throw err
    }
    return true
  }

  /**
   * The hubs whose admin may co-approve a person's erasure: the hub the request
   * was made in, or — on the hub-less route — every hub the person belongs to,
   * since their data lives in each of them.
   */
  private async hubsInScopeOfSelfErasure(userId: string, hubId: string): Promise<string[]> {
    if (hubId) return [hubId]
    const [row] = await this.db.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, userId)).limit(1)
    return [...new Set(((row?.hubRoles as HubRoleAssignment[] | null) ?? []).map(hr => hr.hubId))]
  }

  async cancelSelfRequest(userId: string): Promise<void> {
    const existing = await this.getMyRequest(userId)
    if (!existing) {
      throw new ServiceError(404, 'No pending erasure request found')
    }

    await this.db
      .update(erasureRequests)
      .set({
        status: 'cancelled',
        cancelledAt: new Date(),
      })
      .where(eq(erasureRequests.id, existing.id))
  }

  /**
   * One implementation of co-approval verification, two callers: a person's
   * erasure and a hub crypto-shred. The force override skips the WAIT, never
   * the second pair of eyes (spec §14.1). `signSubject` is what the signature
   * covers (the user id, or the hub id for a shred); `requester` is who asked
   * — the co-approver must never be the same party.
   *
   * The second pair of eyes must be an admin of a hub whose data is being
   * erased — `hubIds`, the hubs in scope — by the one admin predicate in
   * `lib/hub-admin.ts` (roles held IN that hub that confer `HUB_ADMIN_PERMISSIONS`,
   * resolved against the live role definitions). No role id or name is matched
   * and global roles are not consulted: a hub that renames or splits its admin
   * role keeps working, and authority in one hub is none in another (D1, #2232).
   */
  private async verifyCoApproval(
    signSubject: string,
    requester: string,
    hubIds: readonly string[],
    emergency: {
      coApproverPubkey: string
      coApproverSignature: string
      timestamp: string
    },
    config: { emergencyOverrideEnabled: boolean } | null,
  ): Promise<void> {
    if (config && !config.emergencyOverrideEnabled) {
      throw new ServiceError(403, 'Emergency override is disabled for this hub')
    }
    if (emergency.coApproverPubkey === requester) {
      throw new ServiceError(400, 'Co-approver cannot be the same user as the requester')
    }

    // Verify co-approver Ed25519 signature over canonical message
    // Message: LABEL:signSubject:timestamp
    const sigMessage = utf8ToBytes(
      `${LABEL_ERASURE_OVERRIDE_SIG}:${signSubject}:${emergency.timestamp}`,
    )
    let sigValid = false
    try {
      sigValid = ed25519Verify(
        hexToBytes(emergency.coApproverPubkey),
        sigMessage,
        hexToBytes(emergency.coApproverSignature),
      )
    } catch {
      // invalid hex or malformed key — treat as verification failure
    }
    if (!sigValid) {
      throw new ServiceError(400, 'Co-approver signature verification failed')
    }

    // H01: the co-approver must be an admin of the hub being erased
    for (const hubId of hubIds) {
      if ((await listAdminPubkeys(this.db, hubId)).includes(emergency.coApproverPubkey)) return
    }
    throw new ServiceError(403, 'Co-approver must be a registered admin device')
  }

  // ---------------------------------------------------------------------------
  // Hub shred request lifecycle
  // ---------------------------------------------------------------------------

  async getPendingHubShred(
    hubId: string,
  ): Promise<typeof erasureRequests.$inferSelect | null> {
    const [row] = await this.db
      .select()
      .from(erasureRequests)
      .where(
        and(
          eq(erasureRequests.scope, 'hub'),
          eq(erasureRequests.hubId, hubId),
          eq(erasureRequests.status, 'pending'),
        ),
      )
      .limit(1)
    return row ?? null
  }

  /**
   * Schedule a hub crypto-shred. `executeAt` is written in SQL so the DATABASE
   * clock decides when the window has elapsed — never setTimeout, never a
   * faked Date on the app side. A verified emergency override executes
   * immediately (NOW()), skipping the wait but not the second approver.
   */
  async createHubShredRequest(
    hubId: string,
    requestedBy: string,
    justification?: string,
    emergency?: {
      coApproverPubkey: string
      coApproverSignature: string
      timestamp: string
    },
  ): Promise<typeof erasureRequests.$inferSelect> {
    const [hub] = await this.db.select().from(hubs).where(eq(hubs.id, hubId))
    if (!hub) {
      throw new HubNotFoundError()
    }
    const existing = await this.getPendingHubShred(hubId)
    if (existing) {
      throw new ServiceError(409, 'A shred request is already pending for this hub')
    }

    const config = await this.getConfig(hubId)
    let isEmergency = false
    if (emergency) {
      await this.verifyCoApproval(hubId, requestedBy, [hubId], emergency, config)
      isEmergency = true
    }

    const hours = config?.hubShredDelayHours ?? DEFAULT_HUB_SHRED_DELAY_HOURS
    const executeAt = isEmergency
      ? sql`NOW()`
      : sql`NOW() + (${hours} || ' hours')::interval`

    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(erasureRequests)
        .values({
          scope: 'hub',
          hubId,
          userId: null,
          previousStatus: hub.status,
          status: 'pending',
          requestedBy,
          requestedAt: new Date(),
          executeAt,
          justification: justification ?? null,
          emergencyOverride: isEmergency,
          coApproverPubkey: emergency?.coApproverPubkey ?? null,
          coApproverSignature: emergency?.coApproverSignature ?? null,
        })
        .returning()

      // The hub is frozen for writes the moment the shred is scheduled. The
      // prior status is recorded on the request so a cancel inside the window
      // restores exactly what was there rather than guessing 'active'.
      await tx
        .update(hubs)
        .set({ status: 'shred_pending', updatedAt: new Date() })
        .where(eq(hubs.id, hubId))

      return row!
    })
  }

  async cancelHubShredRequest(hubId: string): Promise<void> {
    const existing = await this.getPendingHubShred(hubId)
    if (!existing) {
      throw new ServiceError(404, 'No pending shred request for this hub')
    }

    await this.db.transaction(async (tx) => {
      await tx
        .update(erasureRequests)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(erasureRequests.id, existing.id))
      await tx
        .update(hubs)
        .set({
          status: existing.previousStatus ?? 'active',
          updatedAt: new Date(),
        })
        .where(eq(hubs.id, hubId))
    })
  }

  /**
   * A hub shred may not destroy rows a platform retention floor still covers.
   * Returns the first blocking category, or null when the shred may proceed.
   * audit_log is exempt: a shred never deletes an audit row.
   */
  async hubShredRetentionBlock(hubId: string): Promise<string | null> {
    const floors = await this.db.select().from(retentionPlatformFloors)
    for (const floor of floors) {
      let count: number
      if (floor.category === 'call_records') {
        const rows = await this.db.execute<{ cnt: string }>(sql`
          SELECT COUNT(*) AS cnt FROM call_records
          WHERE hub_id = ${hubId}
            AND started_at > NOW() - (${floor.minRetentionDays} || ' days')::interval
        `)
        count = Number(rows[0]!.cnt)
      } else if (floor.category === 'notes') {
        const rows = await this.db.execute<{ cnt: string }>(sql`
          SELECT COUNT(*) AS cnt FROM notes
          WHERE hub_id = ${hubId}
            AND created_at > NOW() - (${floor.minRetentionDays} || ' days')::interval
        `)
        count = Number(rows[0]!.cnt)
      } else if (floor.category === 'messages') {
        const rows = await this.db.execute<{ cnt: string }>(sql`
          SELECT COUNT(*) AS cnt FROM messages m
          JOIN conversations c ON m.conversation_id = c.id
          WHERE c.hub_id = ${hubId}
            AND m.created_at > NOW() - (${floor.minRetentionDays} || ' days')::interval
        `)
        count = Number(rows[0]!.cnt)
      } else {
        continue // audit_log rows survive a shred — a floor cannot block it
      }
      if (count > 0) return floor.category
    }
    return null
  }

  async listRequests(
    audience: ErasureAudience,
    filters: { status?: string; limit?: number; offset?: number } = {},
  ): Promise<{
    requests: (typeof erasureRequests.$inferSelect)[]
    total: number
  }> {
    const { status, limit = 50, offset = 0 } = filters
    const attribution = audience.kind === 'hub' ? concernsHub(audience.hubId) : concernsNoHub()
    const conditions: SQL[] = [
      sql`${erasureRequests.id} IN (SELECT er.id FROM erasure_requests er WHERE ${attribution})`,
    ]
    if (status) conditions.push(eq(erasureRequests.status, status))
    const where = and(...conditions)

    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select()
        .from(erasureRequests)
        .where(where)
        .orderBy(desc(erasureRequests.requestedAt))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ total: count() })
        .from(erasureRequests)
        .where(where),
    ])

    return { requests: rows, total: Number(total) }
  }

  /**
   * Every existing hub an erasure of `userId` reaches: where they hold a role,
   * and — the same sources `executeErasure` cascades through — where they hold
   * a group-epoch grant or have authored a note. A former member's residue in a hub
   * counts: that hub's admin must have a say before it is destroyed.
   */
  async hubsOfUser(userId: string): Promise<string[]> {
    const rows = (await this.db.execute(sql`
      SELECT h.id FROM hubs h WHERE h.id IN (
        SELECT hr->>'hubId' FROM users u, jsonb_array_elements(u.hub_roles) AS hr WHERE u.pubkey = ${userId}
        UNION
        SELECT hub_id FROM group_grants WHERE owner_user = ${userId}
        UNION
        SELECT hub_id FROM notes WHERE author_pubkey = ${userId}
      )
    `)) as unknown as { id: string }[]
    return rows.map((r) => r.id)
  }

  // ---------------------------------------------------------------------------
  // Erasure Execution
  // ---------------------------------------------------------------------------

  /**
   * Execute the full cryptographic cascade for a user erasure.
   *
   * Phase 1 (revocation) and Phase 3 (crypto-shredding) happen here.
   * Phase 2 (server-side cleanup) is also transactional.
   * Phase 4 (envelope revocation) is queued as a background job.
   */
  async executeErasure(
    userId: string,
    executedBy: string,
    justification: string,
    auditService: AuditService,
    mode: ErasureMode = 'anonymize',
    /** The request this erasure executes and which attempt it is: the outcome entry names both (#3669). */
    request?: { id: string; attempt: number },
  ): Promise<{ envelopeRevocationJobIds: string[] }> {
    // CRIT-5: Fetch hub memberships BEFORE the transaction so we still have
    // the grant rows available. They are deleted inside the transaction.
    const hubMembershipsRows = await this.db.execute(sql`
      SELECT DISTINCT hub_id FROM group_grants WHERE owner_user = ${userId}
      UNION
      SELECT DISTINCT hub_id FROM notes WHERE author_pubkey = ${userId}
    `)

    const envelopeRevocationJobIds: string[] = []

    await this.db.transaction(async (tx) => {
      // Exclusive per-user audit-key lock, held to commit and taken before the
      // user row, matching invite redemption and deletion. Key creation
      // (ensureAuditUserKey) and every audit append for this user
      // (lockAuditActor) take the same lock, so neither can interleave with
      // the shred below: a write that wins the lock commits first and is
      // rewritten by the Phase 3 UPDATE; one that loses it sees the committed
      // `status = 'erased'` and never mints a new key.
      await lockIdentityForErasure(tx, userId)

      // If this account is the only admin of a hub, nothing below runs and
      // nothing is half-erased (#2126). A key that never had an account is a
      // 404, not an erasure: no marker may bar it from a later registration.
      // A real executing request is the exception because its subject may have
      // been purged after the request was queued.
      const accountExists = await this.assertErasureKeepsHubAdmins(tx, userId, mode)
      if (!accountExists) {
        const queued = await tx
          .select({ id: erasureRequests.id })
          .from(erasureRequests)
          .where(and(
            eq(erasureRequests.userId, userId),
            eq(erasureRequests.scope, 'user'),
            or(eq(erasureRequests.status, 'pending'), eq(erasureRequests.status, 'executing')),
          ))
          .limit(1)
        if (queued.length === 0) throw new ServiceError(404, 'User not found')
      }

      // Phase 2: Server-side cleanup

      // Every table that holds a foreign key to users.pubkey. An anonymising
      // erasure shreds this row in place and never deletes it, so no ON DELETE
      // CASCADE fires: each such table is decided in USER_REFERENCE_DECISIONS
      // and deleted from here, in both modes (#3261) — sessions, passkeys,
      // devices, PUK and role envelopes, Signal contact and prefs, team
      // memberships and pending hub memberships.
      await deleteErasedUserRows(tx, userId)
      // And the rows that name this user with no foreign key at all.
      await scrubErasedUserFromOtherRows(tx, userId)

      // Delete provision rooms where user is a participant
      await tx.delete(provisionRooms).where(eq(provisionRooms.primaryPubkey, userId))

      // Remove user from shift schedules (text[] — remove the departed user)
      await tx.execute(sql`
        UPDATE shifts
        SET user_pubkeys = array_remove(user_pubkeys, ${userId})
        WHERE ${userId} = ANY(user_pubkeys)
      `)

      // Delete the group-epoch grants addressed to the user's devices. The
      // epochs they held stay known to them, so each group they read must
      // rotate — and this transaction cannot make that happen: membership is
      // the hub chain's, which only a device signs, so the chain still lists
      // them. The admin-client job `revoke-erased-members` signs their
      // `role_revoke`s (`HubChainService.departedAccountMembers` is its queue), which
      // makes the groups "rotation pending" (#2961 Model 3). Until an admin's
      // device runs it, those epochs stay current.
      await tx.delete(groupGrants).where(eq(groupGrants.ownerUser, userId))

      if (mode === 'anonymize') {
        // The pubkey stays (it is the primary key other rows reference); everything that
        // would let it be read as a person goes. The guard above already proved no hub
        // depends on this account as an admin, so emptying hub_roles cannot orphan one.
        await anonymiseUserRow(tx, userId)
        // The row stays, but the identity is erased: leave the marker every creation path refuses,
        // as removing the row does, so an erased key reads the same whichever way it ended (#4185).
        await markErasedActor(tx, userId, this.markerSecret)
      }

      await this.scrubSecurityEvents(tx, userId)

      if (mode === 'delete') {
        // An administrator's delete is this same cascade followed by removing the row (#1620
        // gap 3). It used to be a bare `DELETE FROM users`, which skipped the hub-key wraps
        // (no foreign key to users), the audit-key destruction and the envelope revocation,
        // and left the account's wraps addressed to a pubkey with no row.
        //
        // Removed only after scrubSecurityEvents: security_events.user_pubkey is ON DELETE
        // SET NULL, so deleting the row first detaches every event from the pubkey the
        // scrub matches on, and the user's login and device events survive unattributed.
        // What else this DELETE's cascades reach is decided per foreign key in
        // USER_REFERENCE_DECISIONS (`whenRowDeleted`).
        //
        // A user who has a sigchain is NOT deleted (#3278): the chain is append-only and
        // hub-chain verification takes it as input, so the row stays as the shredded,
        // pubkey-only identity an anonymising erasure leaves. Only a user with no chain goes.
        //
        // `removeUserRow` leaves the keyed marker the erased check reads, in this transaction
        // (#3672): once the row is gone it is the only record that this pubkey was erased.
        await removeUserRow(tx, userId, this.markerSecret)
      }

      // Phase 3: Crypto-shredding

      // Destroy per-user audit envelope key
      await this.destroyAuditUserKey(userId, tx)

      // Replace actorPubkey with [erased] on audit entries and mark erasedAt
      await tx
        .update(auditLog)
        .set({
          actorPubkey: ERASED_ACTOR,
          erasedAt: new Date(),
        })
        .where(eq(auditLog.actorPubkey, userId))

      // Scrub plaintext details on pre-EP08 audit entries
      await tx.execute(sql`
        UPDATE audit_log
        SET details = NULL, erased_at = NOW()
        WHERE actor_pubkey = ${ERASED_ACTOR}
        AND erased_at IS NOT NULL
        AND details IS NOT NULL
        AND jsonb_typeof(details) != 'null'
      `)

      // RACE-10: Phase 4 — envelope revocation job inserts INSIDE transaction.
      // If the process crashes after Phase 2+3 but before Phase 4, jobs would
      // be lost. Moving them inside ensures atomicity.
      for (const row of hubMembershipsRows as { hub_id: string }[]) {
        if (!row.hub_id) continue
        const [job] = await tx
          .insert(envelopeRevocationJobs)
          .values({
            userId,
            hubId: row.hub_id,
            status: 'queued',
          })
          .returning()
        envelopeRevocationJobIds.push(job.id)
      }

      // Update erasure request status INSIDE transaction
      await tx
        .update(erasureRequests)
        .set({
          status: 'completed',
          executedAt: new Date(),
        })
        .where(
          and(
            eq(erasureRequests.userId, userId),
            eq(erasureRequests.status, 'executing'),
          ),
        )
    })

    // CRIT-1: recorded only once the erasure has committed. AuditService.log
    // writes on its own connection, so calling it inside the callback above
    // never made it part of the erasure transaction — and it would deadlock
    // an admin erasing their own account: the append waits for the audit-key
    // lock this transaction holds until the callback returns. After commit,
    // that self-erasure entry is written with the actor anonymised.
    try {
      // Names the erased account only by its keyed marker (#4206): the entry stays in an
      // append-only chain for good, and neither the account id nor the pubkey may be
      // readable from it. The request id and the marker let an operator tie the two together.
      await auditService.log('userErasureExecuted', executedBy, {
        erasedActor: this.markerOf(userId),
        justification,
        ...(request ? { requestId: request.id, attempt: request.attempt } : {}),
      })
    } catch (err) {
      // The account IS erased: this is the one failure that must not read as "nothing happened".
      throw new ErasureStageError(
        stageFailure('record', 'statement-failed', failureDetail(err), { dataChanged: true }),
        err,
      )
    }

    return { envelopeRevocationJobIds }
  }

  /**
   * Remove what the security-event log holds about an erased user: events
   * attributed to them and events that name them in metadata (device ids,
   * `ip_hash`, free-form detail).
   *
   * The one exception is `sipIdentityRevoked`. The SIP registrar derives a
   * volunteer's credential epoch from the COUNT of those events
   * (`IdentityService.countSecurityEvents`), so deleting them would rewind the
   * epoch and make a credential that was deliberately revoked valid again.
   * Those rows stay but are reduced to the single fact the count needs — the
   * pubkey in metadata — with device and IP dropped.
   */
  private async scrubSecurityEvents(tx: Pick<Database, 'delete' | 'update'>, userId: string): Promise<void> {
    const aboutUser = or(
      eq(securityEvents.userPubkey, userId),
      sql`${securityEvents.metadata}->>'pubkey' = ${userId}`,
    )
    await tx
      .delete(securityEvents)
      .where(and(aboutUser, ne(securityEvents.eventType, SIP_REVOCATION_EVENT)))
    await tx
      .update(securityEvents)
      .set({ deviceId: null, ipHash: null, metadata: { pubkey: userId } })
      .where(and(aboutUser, eq(securityEvents.eventType, SIP_REVOCATION_EVENT)))
  }

  // ---------------------------------------------------------------------------
  // Pending erasure execution (called by scheduler)
  // ---------------------------------------------------------------------------

  async getExpiredPendingRequests(): Promise<(typeof erasureRequests.$inferSelect)[]> {
    return this.db
      .select()
      .from(erasureRequests)
      .where(
        and(
          eq(erasureRequests.status, 'pending'),
          // The database clock decides — both scopes — so a worker whose wall
          // clock is ahead can never execute a request a second early.
          sql`execute_at < NOW()`,
        ),
      )
  }

  /**
   * The L1 `erasure-deadline` check's query (#2323): how many erasure
   * requests concerning `hubId` are unfinished more than `graceMs` after
   * their deadline, and how far past it the oldest is — as of `asOf`.
   *
   * "Concerning a hub": a hub-scope shred of that hub, or a person's erasure
   * whose subject is a member of it (a person's request carries no hub; their
   * data lives in every hub they belong to, so each of those hubs' erasure
   * admins is responsible for it). Members are read from `users.hub_roles`,
   * which the request leaves untouched until it executes.
   *
   * Counts only — never an id, never a subject. An empty result is
   * `{count: 0, oldestAgeSeconds: null}`; a query that fails THROWS, so the
   * incident-checks runner counts the failure instead of reading it as zero.
   *
   * Read by the `incident-checks` worker through `erasureDeadlineCheck`, NEVER
   * by `erasure-expiry`: a check inside the worker it measures cannot report
   * that worker being down.
   */
  async countOverdueForHub(
    hubId: string,
    asOf: Date,
    graceMs: number = ERASURE_DEADLINE_GRACE_MS,
  ): Promise<IncidentCheckResult> {
    return this.countRequests(UNFINISHED_ERASURE_STATUSES, concernsHub(hubId), asOf, graceMs)
  }

  /**
   * {@link countOverdueForHub} for requests whose subject belongs to NO hub
   * (see {@link concernsNoHub}). The per-hub check enumerates hubs, so these
   * are counted by nobody unless asked for here — the platform scope's
   * incident (#2347).
   */
  async countOverdueWithoutHub(asOf: Date, graceMs: number = ERASURE_DEADLINE_GRACE_MS): Promise<IncidentCheckResult> {
    return this.countRequests(UNFINISHED_ERASURE_STATUSES, concernsNoHub(), asOf, graceMs)
  }

  /**
   * How many requests concerning `hubId` are `failed` right now, and how long
   * ago the oldest one's deadline passed (#2347). A `failed` request is not
   * overdue by the definition above (it is no longer `pending`), so without
   * this it reaches nobody and nothing ever picks it up again. A LEVEL, not an
   * event count: retrying or abandoning a request takes it out of the count,
   * which is how the incident ends.
   */
  async countFailedForHub(hubId: string, asOf: Date): Promise<IncidentCheckResult> {
    return this.countRequests(FAILED_ERASURE_STATUSES, concernsHub(hubId), asOf, 0)
  }

  /** {@link countFailedForHub} for requests whose subject belongs to no hub. */
  async countFailedWithoutHub(asOf: Date): Promise<IncidentCheckResult> {
    return this.countRequests(FAILED_ERASURE_STATUSES, concernsNoHub(), asOf, 0)
  }

  /**
   * Aggregate over requests in `statuses` that matched `attribution` and whose
   * `execute_at` is more than `graceMs` before `asOf`. Counts only.
   */
  private async countRequests(
    statusList: readonly string[],
    attribution: SQL,
    asOf: Date,
    graceMs: number,
  ): Promise<IncidentCheckResult> {
    const asOfIso = asOf.toISOString()
    const cutoffIso = new Date(asOf.getTime() - graceMs).toISOString()
    const statuses = sql.join(statusList.map((s) => sql`${s}`), sql`, `)
    const rows = (await this.db.execute(sql`
      SELECT
        COUNT(*)::int AS count,
        FLOOR(EXTRACT(EPOCH FROM (${asOfIso}::timestamptz - MIN(er.execute_at))))::int AS oldest_age_seconds
      FROM erasure_requests er
      WHERE er.status IN (${statuses})
        AND er.execute_at < ${cutoffIso}::timestamptz
        AND ${attribution}
    `)) as unknown as { count: number | string; oldest_age_seconds: number | string | null }[]
    const row = rows[0]
    if (!row) throw new Error('erasure-deadline check: aggregate query returned no row')
    const n = Number(row.count)
    if (n === 0) return { count: 0, oldestAgeSeconds: null }
    if (row.oldest_age_seconds === null) {
      throw new Error('erasure-deadline check: matching requests with no oldest age')
    }
    return { count: n, oldestAgeSeconds: Number(row.oldest_age_seconds) }
  }

  async getRequest(requestId: string): Promise<typeof erasureRequests.$inferSelect | null> {
    const [row] = await this.db.select().from(erasureRequests).where(eq(erasureRequests.id, requestId)).limit(1)
    return row ?? null
  }

  /**
   * The hubs a request concerns — the same attribution the incident checks
   * use, as ids: the hub of a shred, or the hubs a person belongs to. Empty
   * when the subject belongs to no hub, which is exactly the platform scope.
   */
  async hubsConcerning(request: Pick<typeof erasureRequests.$inferSelect, 'scope' | 'hubId' | 'userId'>): Promise<string[]> {
    if (request.scope === 'hub') {
      if (!request.hubId) return []
      const rows = await this.db.select({ id: hubs.id }).from(hubs).where(eq(hubs.id, request.hubId))
      return rows.map((r) => r.id)
    }
    if (!request.userId) return []
    const rows = (await this.db.execute(sql`
      SELECT DISTINCT h.id
      FROM users u, jsonb_array_elements(u.hub_roles) AS hr, hubs h
      WHERE u.pubkey = ${request.userId} AND h.id = hr->>'hubId'
    `)) as unknown as { id: string }[]
    return rows.map((r) => r.id)
  }

  /**
   * Atomically claim a pending request for execution.
   * Returns true if this caller won the race; false if already claimed by another worker.
   */
  async markExecuting(requestId: string): Promise<boolean> {
    const rows = await this.db
      .update(erasureRequests)
      .set({ status: 'executing', attempts: sql`${erasureRequests.attempts} + 1` })
      .where(and(eq(erasureRequests.id, requestId), eq(erasureRequests.status, 'pending')))
      .returning({ id: erasureRequests.id })
    return rows.length > 0
  }

  /**
   * Mark a request `failed` and say why in the audit chain (#3669). The attempt
   * rolled back, and its own audit entry with it, so the report is written here,
   * on a transaction of its own, to the platform chain — which outlives a shredded
   * hub — and the request is marked failed in that same transaction with the
   * entry's id. A `failed` request therefore names an entry that exists.
   *
   * The entry carries the request id, the attempt, the stage, a named reason and
   * whether anything was left changed; for a person's erasure it names the subject
   * only by a neutral keyed marker, not by an account id or an "erased" outcome.
   * If the entry cannot be written the request is
   * still marked failed, without a link, and the error is logged: a request left
   * `executing` would be one nobody looks at again.
   */
  async markFailed(
    requestId: string,
    failure: ErasureFailureRecord,
    audit: Pick<AuditService, 'log'>,
  ): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const [request] = await tx.select().from(erasureRequests).where(eq(erasureRequests.id, requestId)).for('update').limit(1)
        if (!request) throw new ServiceError(404, 'Erasure request not found')
        const subject = request.scope === 'hub' ? 'hubShred' : 'userErasure'
        const entry = await audit.log(
          `${subject}${failure.refused ? 'Refused' : 'Failed'}`,
          'system',
          {
            requestId,
            scope: request.scope,
            ...(request.scope === 'hub' ? { hubId: request.hubId } : {}),
            attempt: request.attempts,
            stage: failure.stage,
            reason: failure.reason,
            dataChanged: failure.dataChanged,
            // A failed or refused erasure has not erased its subject, so its keyed
            // marker is neutral (#4206); the error's message stays out of the entry.
            ...(request.scope === 'hub' ? { detail: failure.detail } : request.userId ? { subjectMarker: this.markerOf(request.userId) } : {}),
            ...(failure.residue ? { residue: failure.residue } : {}),
            ...(failure.providerRecordingsRemaining !== undefined ? { providerRecordingsRemaining: failure.providerRecordingsRemaining } : {}),
            ...(failure.providerRecordingsDeleted !== undefined ? { providerRecordingsDeleted: failure.providerRecordingsDeleted } : {}),
            ...(failure.floor ? { floor: failure.floor } : {}),
          },
          null,
          undefined,
          tx,
        )
        await tx
          .update(erasureRequests)
          .set({ status: 'failed', failureAuditEntryId: entry.id })
          .where(eq(erasureRequests.id, requestId))
      })
    } catch (err) {
      logger.error('Could not audit a failed erasure request; marking it failed without an entry', { requestId, error: err })
      await this.db.update(erasureRequests).set({ status: 'failed' }).where(eq(erasureRequests.id, requestId))
    }
  }

  async markCompleted(requestId: string): Promise<void> {
    await this.db
      .update(erasureRequests)
      .set({ status: 'completed', executedAt: new Date() })
      .where(eq(erasureRequests.id, requestId))
  }

  /**
   * Put a `failed` request back in the queue (#2347). Its `execute_at` is long
   * past, so the next `erasure-expiry` tick claims it again. Refused unless the
   * request is `failed`, and refused while another request for the same
   * subject is already in flight — retrying must not produce two.
   *
   * `auditHubIds` are the audit chains the entry lands on (a hub, or null for
   * the platform chain); the entry carries the request's own id, no subject.
   */
  async retryFailed(
    requestId: string,
    actorPubkey: string,
    auditService: Pick<AuditService, 'log'>,
    auditHubIds: readonly (string | null)[],
  ): Promise<typeof erasureRequests.$inferSelect> {
    const queued = await this.db.transaction(async (tx) => {
      const [request] = await tx.select().from(erasureRequests).where(eq(erasureRequests.id, requestId)).for('update').limit(1)
      if (!request) throw new ServiceError(404, 'Erasure request not found')
      if (request.status !== 'failed') {
        throw new ServiceError(409, `Only a failed erasure request can be retried (this one is ${request.status})`)
      }
      const subject =
        request.scope === 'hub'
          ? and(eq(erasureRequests.scope, 'hub'), eq(erasureRequests.hubId, request.hubId ?? ''))
          : and(eq(erasureRequests.scope, 'user'), eq(erasureRequests.userId, request.userId ?? ''))
      const [inFlight] = await tx
        .select({ id: erasureRequests.id })
        .from(erasureRequests)
        .where(and(subject, ne(erasureRequests.id, request.id), sql`${erasureRequests.status} IN ('pending', 'executing')`))
        .limit(1)
      if (inFlight) {
        throw new ServiceError(409, 'Another erasure request for this subject is already in flight')
      }
      const [updated] = await tx
        .update(erasureRequests)
        .set({ status: 'pending', failureAuditEntryId: null })
        .where(and(eq(erasureRequests.id, request.id), eq(erasureRequests.status, 'failed')))
        .returning()
      return { updated: updated!, previousFailureEntryId: request.failureAuditEntryId }
    })
    const row = queued.updated
    // The retry names the attempt it queues and the failure it answers; that
    // attempt's own outcome entry carries the same number, so the two read as
    // one story in the chain (#3669).
    for (const hubId of auditHubIds) {
      await auditService.log(
        'erasureRetried',
        actorPubkey,
        {
          requestId: row.id,
          scope: row.scope,
          nextAttempt: row.attempts + 1,
          ...(queued.previousFailureEntryId ? { previousFailureEntryId: queued.previousFailureEntryId } : {}),
        },
        hubId,
      )
    }
    return row
  }

  /**
   * Give up on a `failed` request — explicitly, with who and why recorded on
   * the row (`abandoned_*`) and in the audit chain. `abandoned` is not
   * `completed`: `executed_at` stays NULL because nothing was erased, so the
   * two can never be confused. A hub shred that abandons also thaws the hub
   * (restoring its pre-shred status) — otherwise it would sit `shred_pending`
   * forever behind a request that will never run — unless another shred for
   * the hub is still pending or executing, which keeps the hub frozen.
   */
  async abandonFailed(
    requestId: string,
    actorPubkey: string,
    justification: string,
    auditService: Pick<AuditService, 'log'>,
    auditHubIds: readonly (string | null)[],
  ): Promise<typeof erasureRequests.$inferSelect> {
    const row = await this.db.transaction(async (tx) => {
      const [request] = await tx.select().from(erasureRequests).where(eq(erasureRequests.id, requestId)).for('update').limit(1)
      if (!request) throw new ServiceError(404, 'Erasure request not found')
      if (request.status !== 'failed') {
        throw new ServiceError(409, `Only a failed erasure request can be abandoned (this one is ${request.status})`)
      }
      const [updated] = await tx
        .update(erasureRequests)
        .set({
          status: 'abandoned',
          abandonedAt: new Date(),
          abandonedBy: actorPubkey,
          abandonJustification: justification,
        })
        .where(and(eq(erasureRequests.id, request.id), eq(erasureRequests.status, 'failed')))
        .returning()
      if (request.scope === 'hub' && request.hubId) {
        // Not while another shred for this hub is in flight: a failed request is
        // not `pending`, so a second one can be scheduled behind it, and that
        // one depends on the freeze this would lift.
        const [inFlight] = await tx
          .select({ id: erasureRequests.id })
          .from(erasureRequests)
          .where(
            and(
              eq(erasureRequests.scope, 'hub'),
              eq(erasureRequests.hubId, request.hubId),
              ne(erasureRequests.id, request.id),
              sql`${erasureRequests.status} IN ('pending', 'executing')`,
            ),
          )
          .limit(1)
        if (!inFlight) {
          await tx
            .update(hubs)
            .set({ status: request.previousStatus ?? 'active', updatedAt: new Date() })
            .where(and(eq(hubs.id, request.hubId), eq(hubs.status, 'shred_pending')))
        }
      }
      return updated!
    })
    for (const hubId of auditHubIds) {
      await auditService.log(
        'erasureAbandoned',
        actorPubkey,
        { requestId: row.id, scope: row.scope, justification },
        hubId,
      )
    }
    return row
  }

  // ---------------------------------------------------------------------------
  // Envelope revocation jobs
  // ---------------------------------------------------------------------------

  async listEnvelopeRevocationJobs(
    hubId: string,
    userId?: string,
  ): Promise<(typeof envelopeRevocationJobs.$inferSelect)[]> {
    return this.db
      .select()
      .from(envelopeRevocationJobs)
      .where(and(eq(envelopeRevocationJobs.hubId, hubId), userId ? eq(envelopeRevocationJobs.userId, userId) : undefined))
      .orderBy(desc(envelopeRevocationJobs.createdAt))
  }

  /**
   * Take the next unfinished job for this worker, or `null` when none is free. One
   * statement selects and stamps it, so two instances never take the same job:
   * `SKIP LOCKED` covers claims in flight, and the stamp keeps the job theirs for
   * {@link ENVELOPE_REVOCATION_CLAIM_MS}. The stamp is taken before the job runs,
   * so one that throws — or takes the process down — is behind the rest next time.
   * A job left `running` by such a worker is unfinished too, and taken again once
   * its claim lapses: every step of it is safe to repeat.
   *
   * Least recently attempted first (never attempted before any), then oldest: with
   * Q queued jobs and B claimed per tick, every one is attempted within
   * ceil(Q / B) ticks (#4121). The order is total (`id` last).
   */
  async claimEnvelopeRevocationJob(): Promise<typeof envelopeRevocationJobs.$inferSelect | null> {
    const next = this.db
      .select({ id: envelopeRevocationJobs.id })
      .from(envelopeRevocationJobs)
      .where(and(
        inArray(envelopeRevocationJobs.status, ['queued', 'running']),
        or(
          isNull(envelopeRevocationJobs.lastAttemptedAt),
          sql`${envelopeRevocationJobs.lastAttemptedAt} < NOW() - make_interval(secs => ${ENVELOPE_REVOCATION_CLAIM_MS / 1000})`,
        ),
      ))
      .orderBy(
        sql`${envelopeRevocationJobs.lastAttemptedAt} ASC NULLS FIRST`,
        asc(envelopeRevocationJobs.createdAt),
        asc(envelopeRevocationJobs.id),
      )
      .limit(1)
      .for('update', { skipLocked: true })
    // `= (subquery)`, not `IN`: a scalar subquery runs once, so the LIMIT holds.
    const [job] = await this.db
      .update(envelopeRevocationJobs)
      .set({ lastAttemptedAt: sql`NOW()`, attempts: sql`${envelopeRevocationJobs.attempts} + 1` })
      .where(eq(envelopeRevocationJobs.id, next))
      .returning()
    return job ?? null
  }

  /**
   * The L1 `erasure-deadline` / `revocation_stalled` check's query (#4121): jobs
   * of `hubId` that are not finished more than `graceMs` after they were queued.
   * `running` counts as well as `queued`: a job that failed part-way is left
   * `running` while it is retried.
   * Counts only — never a job id or a subject.
   */
  async countStalledEnvelopeRevocationForHub(
    hubId: string,
    asOf: Date,
    graceMs: number = ENVELOPE_REVOCATION_STALL_MS,
  ): Promise<IncidentCheckResult> {
    const cutoffIso = new Date(asOf.getTime() - graceMs).toISOString()
    const rows = (await this.db.execute(sql`
      SELECT
        COUNT(*)::int AS count,
        FLOOR(EXTRACT(EPOCH FROM (${asOf.toISOString()}::timestamptz - MIN(created_at))))::int AS oldest_age_seconds
      FROM envelope_revocation_jobs
      WHERE hub_id = ${hubId}
        AND status IN ('queued', 'running')
        AND created_at < ${cutoffIso}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM hubs h WHERE h.id = envelope_revocation_jobs.hub_id AND h.status = 'shredded')
    `)) as unknown as StalledRow[]
    return stalledResult(rows)
  }

  /**
   * {@link countStalledEnvelopeRevocationForHub} for the hubs nobody can be
   * reached in: a shredded hub has no members left, and its mirror-deletion job
   * is the one record that wraps may remain in the object store. The platform
   * scope's incident, so the jobs stay visible to someone (#4121).
   */
  async countStalledEnvelopeRevocationForShreddedHubs(
    asOf: Date,
    graceMs: number = ENVELOPE_REVOCATION_STALL_MS,
  ): Promise<IncidentCheckResult> {
    const cutoffIso = new Date(asOf.getTime() - graceMs).toISOString()
    const rows = (await this.db.execute(sql`
      SELECT
        COUNT(*)::int AS count,
        FLOOR(EXTRACT(EPOCH FROM (${asOf.toISOString()}::timestamptz - MIN(j.created_at))))::int AS oldest_age_seconds
      FROM envelope_revocation_jobs j
      JOIN hubs h ON h.id = j.hub_id AND h.status = 'shredded'
      WHERE j.status IN ('queued', 'running')
        AND j.created_at < ${cutoffIso}::timestamptz
    `)) as unknown as StalledRow[]
    return stalledResult(rows)
  }

  async updateEnvelopeRevocationJobProgress(
    jobId: string,
    processedEnvelopes: number,
    totalEnvelopes: number,
  ): Promise<void> {
    await this.db
      .update(envelopeRevocationJobs)
      .set({
        processedEnvelopes,
        totalEnvelopes,
        status: processedEnvelopes >= totalEnvelopes ? 'completed' : 'running',
        startedAt: sql`COALESCE(started_at, NOW())`,
        completedAt:
          processedEnvelopes >= totalEnvelopes ? new Date() : undefined,
      })
      .where(eq(envelopeRevocationJobs.id, jobId))
  }

  /**
   * Process a single envelope revocation job: remove the departed user's
   * envelope entries from the jsonb arrays. This revokes future access through
   * the server; it does NOT re-encrypt anything, so a wrap the user already
   * copied still opens its content key (#1527).
   */
  async processEnvelopeRevocationJob(jobId: string): Promise<void> {
    const [job] = await this.db
      .select()
      .from(envelopeRevocationJobs)
      .where(eq(envelopeRevocationJobs.id, jobId))
      .limit(1)

    if (!job || job.status === 'completed') return
    await holdingRevocationClaim(this.db, job.id, () => this.runEnvelopeRevocationJob(job), this.claimRenewMs)
  }

  private async runEnvelopeRevocationJob(job: typeof envelopeRevocationJobs.$inferSelect): Promise<void> {
    const jobId = job.id

    // Scope='hub' rows are blob-envelope-mirror markers left by the hub shred,
    // not per-user envelope strips. The file rows survive a shred (only their
    // envelopes go), so the ids are re-derivable here and a crash or a store
    // failure between the shred commit and the mirror deletion is retried, not lost.
    if (job.scope === 'hub') {
      // Throwing leaves the job queued: it is the only record that the mirrors
      // remain, so it is completed only once they are deleted.
      if (!this.blobMirrors) {
        throw new ServiceError(500, 'Hub mirror marker queued but no blob mirror deleter injected')
      }
      const fileRows = await this.db.execute<{ id: string }>(sql`
        SELECT f.id FROM files f WHERE f.hub_id = ${job.hubId}
      `)
      const fileIds = fileRows.map(r => r.id)
      if (fileIds.length > 0) {
        await this.blobMirrors.deleteEnvelopeMirrors(fileIds)
      }
      await this.db
        .update(envelopeRevocationJobs)
        .set({ status: 'completed', completedAt: new Date() })
        .where(eq(envelopeRevocationJobs.id, jobId))
      return
    }

    // A user-scope job whose hub has been shredded has nothing left to strip:
    // the shred already destroyed every envelope. Complete, never stall.
    const [hub] = await this.db.execute<{ status: string }>(
      sql`SELECT status FROM hubs WHERE id = ${job.hubId}`,
    )
    if (hub?.status === 'shredded') {
      await this.db
        .update(envelopeRevocationJobs)
        .set({ status: 'completed', completedAt: new Date() })
        .where(eq(envelopeRevocationJobs.id, jobId))
      return
    }

    // A user-scope job with no user is unprocessable: every predicate below
    // would compare against NULL, match nothing, and the job would report
    // completion having stripped no envelopes — the exact silent success this
    // whole path is being fixed for. Fail it: it stays queued, and counts as stalled.
    if (job.userId === null) {
      throw new ServiceError(500, `User-scope envelope revocation job of hub ${job.hubId} has no user`)
    }

    const userPubkey = job.userId
    const hubId = job.hubId

    const noteCount = await this.db.execute(sql`
      SELECT COUNT(*) as cnt FROM notes
      WHERE hub_id = ${hubId}
      AND (
        ${hasEnvelopeFor(sql`admin_envelopes`, userPubkey)}
        OR author_envelope->>'pubkey' = ${userPubkey}
      )
    `)

    const replyCount = await this.db.execute(sql`
      SELECT COUNT(*) as cnt FROM note_replies nr
      JOIN notes n ON nr.note_id = n.id
      WHERE n.hub_id = ${hubId}
      AND ${hasEnvelopeFor(sql`nr.reader_envelopes`, userPubkey)}
    `)

    const messageCount = await this.db.execute(sql`
      SELECT COUNT(*) as cnt FROM messages m
      JOIN conversations c ON m.conversation_id = c.id
      WHERE c.hub_id = ${hubId}
      AND ${hasEnvelopeFor(sql`m.reader_envelopes`, userPubkey)}
    `)

    const total =
      Number((noteCount[0] as { cnt: string }).cnt) +
      Number((replyCount[0] as { cnt: string }).cnt) +
      Number((messageCount[0] as { cnt: string }).cnt)

    await this.updateEnvelopeRevocationJobProgress(jobId, 0, total)

    if (total === 0) {
      return
    }

    let processed = 0

    await this.db.execute(sql`
      UPDATE notes
      SET admin_envelopes = (
        SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
        FROM jsonb_array_elements(admin_envelopes) elem
        WHERE elem->>'pubkey' != ${userPubkey}
      )
      WHERE hub_id = ${hubId}
      AND ${hasEnvelopeFor(sql`admin_envelopes`, userPubkey)}
    `)
    processed += Number((noteCount[0] as { cnt: string }).cnt)
    await this.updateEnvelopeRevocationJobProgress(jobId, processed, total)

    await this.db.execute(sql`
      UPDATE note_replies
      SET reader_envelopes = (
        SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
        FROM jsonb_array_elements(reader_envelopes) elem
        WHERE elem->>'pubkey' != ${userPubkey}
      )
      WHERE note_id IN (SELECT id FROM notes WHERE hub_id = ${hubId})
      AND ${hasEnvelopeFor(sql`reader_envelopes`, userPubkey)}
    `)
    processed += Number((replyCount[0] as { cnt: string }).cnt)
    await this.updateEnvelopeRevocationJobProgress(jobId, processed, total)

    await this.db.execute(sql`
      UPDATE messages
      SET reader_envelopes = (
        SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
        FROM jsonb_array_elements(reader_envelopes) elem
        WHERE elem->>'pubkey' != ${userPubkey}
      )
      WHERE conversation_id IN (
        SELECT id FROM conversations WHERE hub_id = ${hubId}
      )
      AND ${hasEnvelopeFor(sql`reader_envelopes`, userPubkey)}
    `)
    processed += Number((messageCount[0] as { cnt: string }).cnt)
    await this.updateEnvelopeRevocationJobProgress(jobId, processed, total)
  }

  // ---------------------------------------------------------------------------
  // Audit user key management
  // ---------------------------------------------------------------------------

  /**
   * `db` is the caller's transaction when the read belongs to it (an audit
   * append inside a caller's transaction, AuditService.log `within`): the root
   * pool refuses a query from inside an open transaction (#1208, #3668).
   */
  async getAuditUserKey(
    userPubkey: string,
    db: Pick<Database, 'select'> = this.db,
  ): Promise<typeof auditUserKeys.$inferSelect | null> {
    const [row] = await db
      .select()
      .from(auditUserKeys)
      .where(eq(auditUserKeys.userPubkey, userPubkey))
      .limit(1)
    return row ?? null
  }

  async upsertAuditUserKey(
    userPubkey: string,
    encryptedKey: string,
    adminEnvelopes: unknown[],
  ): Promise<void> {
    await this.db
      .insert(auditUserKeys)
      .values({
        userPubkey,
        encryptedKey,
        adminEnvelopes,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: auditUserKeys.userPubkey,
        set: {
          encryptedKey,
          adminEnvelopes,
        },
      })
  }

  /**
   * Get-or-create the user's audit key row.
   *
   * Two first-entry writers racing on different hub chains must not each
   * store a key and overwrite each other — entries sealed with the losing key
   * would be undecryptable by everyone. The insert never overwrites: the
   * second writer's insert waits on the first's row, finds it, and re-reads
   * it, so the row actually stored is always the one returned and every
   * caller encrypts with the key the database holds.
   *
   * `create` produces the key material (caller owns the crypto); it runs at
   * most once per call. A writer that loses the race discards what it made.
   *
   * On `db`, the caller's transaction when there is one (AuditService.log
   * `within`, #3668): the creation is then a savepoint of it and commits or
   * rolls back with the entry. The per-user lock is therefore held until the
   * caller's transaction ends, so it is taken SHARED — the mode
   * `lockAuditActor` holds for every append. An exclusive hold to commit
   * deadlocks against an append that holds a chain lock and waits for the
   * shared one, which a savepoint does not release.
   */
  async ensureAuditUserKey(
    userPubkey: string,
    create: () => Promise<{ encryptedKey: string; adminEnvelopes: unknown[] }>,
    db: Pick<Database, 'select' | 'transaction'> = this.db,
  ): Promise<typeof auditUserKeys.$inferSelect | null> {
    const existing = await this.getAuditUserKey(userPubkey, db)
    if (existing) return existing

    return await db.transaction(async (tx) => {
      // Never re-mint a shredded key. executeErasure holds this lock
      // EXCLUSIVELY while it marks the user erased and deletes the row, so
      // under the shared lock a missing row for an erased user means
      // "destroyed", not "not yet made" — and a row made here before the
      // erasure took the lock is committed by then, and deleted by it.
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${auditKeyLockKey(userPubkey)}))`)
      const standing = await this.auditActorStanding(tx, userPubkey)
      if (standing === 'erased') return null
      if (standing === 'unknown') throw new UnknownAuditActorError()

      const value = await create()
      const [inserted] = await tx
        .insert(auditUserKeys)
        .values({
          userPubkey,
          encryptedKey: value.encryptedKey,
          adminEnvelopes: value.adminEnvelopes,
          createdAt: new Date(),
        })
        .onConflictDoNothing({ target: auditUserKeys.userPubkey })
        .returning()
      if (inserted) return inserted

      // Another writer's row: committed by the time the insert stopped
      // waiting on it, so this statement sees it (READ COMMITTED).
      const [stored] = await tx
        .select()
        .from(auditUserKeys)
        .where(eq(auditUserKeys.userPubkey, userPubkey))
        .limit(1)
      if (!stored) {
        throw new ServiceError(500, 'audit user key insert conflicted, yet no row is stored')
      }
      return stored
    })
  }

  /**
   * Attach admin envelopes to a key row that was stored without any (no admin
   * recipient was resolvable at first use). Compare-and-set on the empty set:
   * the row is never rewritten once it has envelopes, and a row destroyed by
   * erasure in the meantime is simply not found. Returns whether it applied.
   */
  async backfillAuditUserKeyEnvelopes(
    userPubkey: string,
    adminEnvelopes: unknown[],
    db: Pick<Database, 'update'> = this.db,
  ): Promise<boolean> {
    const updated = await db
      .update(auditUserKeys)
      .set({ adminEnvelopes })
      .where(and(
        eq(auditUserKeys.userPubkey, userPubkey),
        sql`jsonb_array_length(${auditUserKeys.adminEnvelopes}) = 0`,
      ))
      .returning({ userPubkey: auditUserKeys.userPubkey })
    return updated.length > 0
  }

  /**
   * Hold the user's audit-key lock (shared) for the rest of `tx` and report
   * the actor's standing. AuditService.log calls this inside its append
   * transaction: shared holders run concurrently, but executeErasure's
   * exclusive hold cannot interleave — an append either commits before the
   * erasure (and is anonymised by it) or observes the erased standing after.
   */
  async lockAuditActor(
    userPubkey: string,
    tx: Pick<Database, 'execute' | 'select'>,
  ): Promise<{ standing: AuditActorStanding }> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${auditKeyLockKey(userPubkey)}))`)
    return { standing: await this.auditActorStanding(tx, userPubkey) }
  }

  /**
   * Destroy a user's audit key — the crypto-shredding half of account erasure.
   * Once the row is gone the key is unrecoverable and every audit entry whose
   * details were encrypted with it is permanently unreadable, including in
   * backups and replicas taken before the erasure.
   */
  async destroyAuditUserKey(
    userPubkey: string,
    tx?: Pick<Database, 'delete'>,
  ): Promise<void> {
    await (tx ?? this.db).delete(auditUserKeys).where(eq(auditUserKeys.userPubkey, userPubkey))
  }
}

/**
 * The L1 `erasure-deadline` incident check (#2323). Registered with
 * `IncidentService.registerCheck` by the service registry and evaluated, per
 * hub, by the `incident-checks` scheduler worker — independently of
 * `erasure-expiry`, so a stopped or failing erasure worker is itself what
 * opens the incident. Reach (`erasure:admin`) and severity are the category's
 * (services/incidents-categories.ts). Its `platform` variant covers requests
 * whose subject belongs to no hub.
 */
export function erasureDeadlineCheck(
  erasure: Pick<ErasureService, 'countOverdueForHub' | 'countOverdueWithoutHub'>,
): IncidentCheck {
  return {
    category: 'erasure-deadline',
    kind: 'overdue',
    name: 'erasure-deadline',
    check: (hubId, now) => erasure.countOverdueForHub(hubId, now),
    platform: (now) => erasure.countOverdueWithoutHub(now),
  }
}

/**
 * The L1 `erasure-deadline` / `failed` check (#2347): requests the worker gave
 * up on. `erasureDeadlineCheck` cannot see them — a `failed` request is no
 * longer `pending` — and nothing else ever re-reads one, so without this a
 * caller's erasure request silently stops existing. Same category, so it reaches
 * the same `erasure:admin` holders; a subject with no hub reaches the platform
 * scope instead. Cleared by retrying or abandoning the request.
 */
export function erasureFailedCheck(
  erasure: Pick<ErasureService, 'countFailedForHub' | 'countFailedWithoutHub'>,
): IncidentCheck {
  return {
    category: 'erasure-deadline',
    kind: 'failed',
    name: 'erasure-failed',
    check: (hubId, now) => erasure.countFailedForHub(hubId, now),
    platform: (now) => erasure.countFailedWithoutHub(now),
  }
}

/**
 * The L1 `erasure-deadline` / `revocation_stalled` check (#4121): envelope-revocation
 * jobs that stay unfinished. The worker retries every queued job in turn, so a job
 * that is still here an hour on is one that keeps failing — which, with the
 * departed member's wraps still served, is a promise not kept. Same category, so
 * it reaches the `erasure:admin` holders of the job's hub. A shredded hub has no
 * holders left, so its jobs (the mirror-deletion marker) are counted in the
 * platform scope instead.
 */
export function envelopeRevocationStalledCheck(
  erasure: Pick<ErasureService, 'countStalledEnvelopeRevocationForHub' | 'countStalledEnvelopeRevocationForShreddedHubs'>,
): IncidentCheck {
  return {
    category: 'erasure-deadline',
    kind: 'revocation_stalled',
    name: 'envelope-revocation-stalled',
    check: (hubId, now) => erasure.countStalledEnvelopeRevocationForHub(hubId, now),
    platform: (now) => erasure.countStalledEnvelopeRevocationForShreddedHubs(now),
  }
}
