/**
 * CallsService — replaces CallRouterDO.
 *
 * Manages active call state and call history records (encrypted).
 * All state is stored in PostgreSQL via Drizzle ORM.
 *
 * Volunteer presence is NOT here. It needs the shift roster and the hub's
 * ringing rules, which this service does not own — it lived here behind an
 * optional `ShiftsService` that production never passed, so presence reported
 * nobody on every deployment. See services/presence.ts.
 */
import { randomBytes } from 'node:crypto'
import { eq, and, desc, sql, gte, lte, count, lt, isNull, isNotNull } from 'drizzle-orm'
import type { Database } from '../db'
import { activeCalls, callHubs, callRecords, callTokens, type CallRingSet } from '../db/schema'
import { encryptCallRecordForStorage, openCallerNumber } from '../lib/crypto'
import { createLogger } from '../lib/logger'
import { ServiceError } from './service-error'
import { recordCallAnswered, recordCallInbound } from '../routes/metrics'
import type { SealedRecordingEraser } from './call-recordings'
import type { TelephonyAdapterForHub } from './provider-recordings'
import type { ProviderCallState } from '../telephony/adapter'
import { DEFAULT_CALL_SETTINGS } from './call-settings'

const logger = createLogger('services.calls')

/**
 * Time a `ringing` call can legitimately spend OUTSIDE the hub's hold limit: the language menu,
 * the CAPTCHA, the greeting and the wait-music poll that notices the limit has passed. The caller
 * is then moved to voicemail, which changes the row's status, so the voicemail window is not part
 * of a ringing call's life.
 */
const RINGING_MARGIN_MS = 2 * 60 * 1000

/**
 * How long a call may stay `ringing` before it is stale: the hub's own hold limit
 * (`queueTimeoutSeconds`, up to 300 s) plus {@link RINGING_MARGIN_MS}. A fixed number reaped a
 * call whose caller was still on hold (#2172). The phone-leg answer token lives exactly as long
 * (see {@link CallsService.answerCallWithToken}), so a token can neither outlive nor expire
 * before the call it answers.
 */
export function ringingTtlMs(queueTimeoutSeconds: number): number {
  return queueTimeoutSeconds * 1000 + RINGING_MARGIN_MS
}

/**
 * In-progress calls older than 2 hours are stale. This is the BACKSTOP, not the
 * mechanism: a call whose provider can be asked is settled long before it, by
 * {@link CallsService.reconcileInProgressCalls}. It is what ends a call on an
 * adapter with no call-status lookup, and a call the lookup could not answer for.
 */
const IN_PROGRESS_TTL_MS = 2 * 60 * 60 * 1000

/**
 * How long `/incoming`'s record of a call's hub is kept (`call_hubs`, #3362). It only has to span
 * the language menu and the CAPTCHA: a call that rings is on `active_calls`, then `call_records`.
 */
const CALL_HUB_TTL_MS = 60 * 60 * 1000

/**
 * How long a call is left to its provider's own callbacks before the provider is
 * asked whether it is still up (#3510). It is a COST knob, not a safety one: a
 * call that is still live is never settled however old it is, because the answer
 * comes from the provider — so a long call costs one status lookup per reaper
 * tick and nothing else. Short enough that a dropped final callback frees the
 * volunteer within minutes, long enough that an ordinary short call never
 * triggers a lookup at all.
 */
export const RECONCILE_AFTER_MS = 5 * 60 * 1000

/** What one {@link CallsService.reconcileInProgressCalls} pass did, call by call. */
export interface ReconcileOutcome {
  /** Calls the provider said had ended: archived, their volunteer free to be rung. */
  settled: number
  /** Calls the provider said are still up: untouched. */
  live: number
  /**
   * Calls left alone because nothing could be asked — the hub's adapter has no
   * `getCallState` (Asterisk, FreeSWITCH), or no adapter resolves. They end on
   * the provider's callback or the 2-hour TTL.
   */
  unsupported: number
  /** Calls left alone because the lookup failed or gave no usable answer. */
  unanswered: number
}

type ActiveCallRow = typeof activeCalls.$inferSelect
type CallRecordRow = typeof callRecords.$inferSelect

/**
 * What a VoIP push says in place of the call's id (#2374): 128 random bits, unrelated to the
 * provider's identifier, so Apple and ntfy learn nothing a telephony provider's records could join.
 */
function newPushRef(): string {
  return randomBytes(16).toString('hex')
}

/**
 * When a call ended, for its record: the provider's own time when it gave one and it is
 * possible (not before the call began, not in the future), otherwise now.
 */
function plausibleEnd(reported: Date | undefined, startedAt: Date): Date {
  const now = new Date()
  if (!reported) return now
  const at = reported.getTime()
  return at >= new Date(startedAt).getTime() && at <= now.getTime() ? reported : now
}

export interface CallsServiceDeps {
  /**
   * Resolve every X25519 recipient of a finished call's §2.5 metadata envelope
   * set, for a call of `hubId` answered by `answeredBy` (null: nobody answered).
   * createServices supplies `IdentityService.listCallRecordRecipients`: the
   * hub's admin and call-history readers, the transitional instance key, and —
   * when they hold `calls:read-own-history` in the hub — the answering
   * volunteer's own devices (#1342). When absent the service cannot seal and
   * stores records without envelopes (unit-test construction only).
   */
  getRecordRecipients?: (hubId: string, answeredBy: string | null) => Promise<string[]>
  /**
   * SERVER_KEK, to open the sealed caller number an active call carries. Without it
   * (unit-test construction only) a finished call's record carries no number.
   */
  serverKek?: string
  /**
   * The hub's hold limit in seconds (`queueTimeoutSeconds`), which sets how long its calls may
   * stay `ringing` (see {@link ringingTtlMs}). createServices supplies it from `CallSettingsService`.
   * When absent (unit-test construction only) the platform default applies.
   */
  getQueueTimeoutSeconds?: (hubId: string) => Promise<number>
}

/**
 * Every call belongs to a hub (#2460): its hub decides who may be rung, who may
 * answer and which admins can read its record, so a call with none has no
 * owner. `/api/telephony/incoming` refuses a call to a number no hub owns; this
 * refuses the write, so no other path can create one. (`active_calls.hub_id` is
 * still nullable in the database — the migration gate admits `SET NOT NULL`
 * only through a column replacement — so the invariant is held here.)
 */
function assertCallHub(hubId: string): void {
  if (!hubId) throw new Error('A call must belong to a hub (#2460)')
}

export class CallsService {
  constructor(
    protected db: Database,
    private readonly deps?: CallsServiceDeps,
  ) {}

  /** How long a ringing call of `hubId` lives: its hold limit plus the margin (see {@link ringingTtlMs}). */
  private async ringingTtlFor(hubId: string | null): Promise<number> {
    const seconds = hubId && this.deps?.getQueueTimeoutSeconds
      ? await this.deps.getQueueTimeoutSeconds(hubId)
      : DEFAULT_CALL_SETTINGS.queueTimeoutSeconds
    return ringingTtlMs(seconds)
  }

  /**
   * Resolve one call's §2.5 envelope recipients, or null when the service was
   * constructed without the sealing dep (unit-test only). Per call, because the
   * set depends on the call's hub and on who answered it.
   */
  private async resolveRecordRecipients(
    call: Pick<ActiveCallRow, 'hubId' | 'answeredBy'>,
  ): Promise<string[] | null> {
    if (!this.deps?.getRecordRecipients) return null
    if (!call.hubId) throw new Error('A call must belong to a hub (#2460)')
    return this.deps.getRecordRecipients(call.hubId, call.answeredBy ?? null)
  }

  /**
   * Seal a finished call's §2.5 metadata for its reader set (the admins, the
   * call-history readers and the answering volunteer, see
   * {@link CallsServiceDeps.getRecordRecipients}). The wire field keeps its
   * name, `adminEnvelopes`; each envelope names the key it is sealed to.
   *
   * The caller's number is opened from the row's KEK-sealed copy and goes only
   * into the envelopes; the row, and with it the sealed copy, is deleted
   * in the same transaction. §2.5 keeps timestamps, duration and flags in
   * plaintext columns. No hash of the number, and no fragment of it, is kept anywhere.
   *
   * Loud-but-stored, matching the inbound-message contract in
   * conversations.ts: with no resolvable admin recipient the record is still
   * written (a dropped call record is the worse outcome), with empty content
   * and an operator-visible error.
   */
  private sealCallMetadata(
    call: Pick<ActiveCallRow, 'callId' | 'answeredBy' | 'callerNumberSealed'>,
    recipients: string[] | null,
  ): { encryptedContent: string; adminEnvelopes: unknown[] } {
    if (!recipients) return { encryptedContent: '', adminEnvelopes: [] }
    if (recipients.length === 0) {
      logger.error(
        'call record stored WITHOUT §2.5 metadata envelopes: no admin HPKE recipient ' +
        'resolvable (configure ADMIN_DECRYPTION_PUBKEY and/or register an admin device). ' +
        'Admins cannot decrypt this record\'s metadata.',
        { callId: call.callId },
      )
      return { encryptedContent: '', adminEnvelopes: [] }
    }
    return encryptCallRecordForStorage(
      { answeredBy: call.answeredBy ?? null, callerNumber: this.callerNumberOf(call) },
      recipients,
    )
  }

  /** The live call's caller number, or '' when it was never recorded or cannot be opened (logged, never thrown: the record is still written). */
  private callerNumberOf(call: Pick<ActiveCallRow, 'callId' | 'callerNumberSealed'>): string {
    if (!call.callerNumberSealed || !this.deps?.serverKek) return ''
    try {
      return openCallerNumber(call.callerNumberSealed, call.callId, this.deps.serverKek)
    } catch (err) {
      logger.error('caller number could not be opened; call record stored without it', err, { callId: call.callId })
      return ''
    }
  }

  // =========================================================================
  // Active Calls
  // =========================================================================

  /**
   * List active calls for a hub, automatically expiring stale entries.
   * - Ringing calls past their hub's hold limit plus margin ({@link ringingTtlMs}) -> status
   *   'unanswered', moved to call_records
   * - In-progress calls > 2 hours old -> status 'completed', moved to call_records
   */
  async getActiveCalls(hubId: string): Promise<ActiveCallRow[]> {
    const rows = await this.db
      .select()
      .from(activeCalls)
      .where(eq(activeCalls.hubId, hubId))

    return this.archiveStaleCalls(rows)
  }

  /**
   * Reap stale call rows across EVERY hub, not only the one a dashboard happens to be
   * polling right now. `getActiveCalls(hubId)` above only expires rows for the hub it
   * is called with — a hub nobody has an open dashboard for (or whose provider stopped
   * sending status callbacks) would otherwise accumulate `active_calls` /
   * `call_tokens` rows indefinitely. Intended to be called from a scheduled worker
   * (lib/stale-call-reaper-worker.ts), not from a request path (#1136).
   *
   * Returns the number of rows reaped.
   */
  async reapStaleCalls(): Promise<number> {
    const rows = await this.db.select().from(activeCalls)
    if (rows.length === 0) return 0
    const active = await this.archiveStaleCalls(rows)
    return rows.length - active.length
  }

  /**
   * Split call rows into still-live and past-TTL ("stale"), archiving the stale ones
   * into call_records in a single transaction. Shared by the hub-scoped lazy reap
   * (getActiveCalls) and the instance-wide scheduled reap (reapStaleCalls) so the two
   * can never apply different staleness rules to the same row (#1136).
   */
  private async archiveStaleCalls(rows: ActiveCallRow[]): Promise<ActiveCallRow[]> {
    const now = Date.now()
    const active: ActiveCallRow[] = []
    const stale: ActiveCallRow[] = []

    // A ringing row's limit is its hub's; resolve it once per hub, and only for a row old enough
    // that any hold limit could have passed (the common poll reads nothing).
    const ringingTtlByHub = new Map<string, number>()
    for (const row of rows) {
      const hubKey = row.hubId ?? ''
      if (row.status !== 'ringing' || ringingTtlByHub.has(hubKey)) continue
      if (now - new Date(row.startedAt).getTime() <= RINGING_MARGIN_MS) continue
      try {
        ringingTtlByHub.set(hubKey, await this.ringingTtlFor(row.hubId))
      } catch (err) {
        // Unknown limit: keep the call. The next pass retries; reaping on a guess is how a held caller was lost.
        logger.error('hold limit unreadable; ringing call kept until it can be read', err, { hubId: row.hubId })
      }
    }

    for (const row of rows) {
      const age = now - new Date(row.startedAt).getTime()
      const ringingTtl = ringingTtlByHub.get(row.hubId ?? '')
      if (
        (row.status === 'ringing' && ringingTtl !== undefined && age > ringingTtl) ||
        // A call parked on voicemail ages out like an in-progress one: the provider normally
        // reports its end but may not (the caller can hang up mid-message with no further callback).
        ((row.status === 'in-progress' || row.status === 'voicemail') && age > IN_PROGRESS_TTL_MS)
      ) {
        stale.push(row)
      } else {
        active.push(row)
      }
    }

    // Move stale calls to call_records atomically
    if (stale.length > 0) {
      const recipientsByCall = new Map<string, string[] | null>()
      for (const call of stale) recipientsByCall.set(call.callId, await this.resolveRecordRecipients(call))
      await this.db.transaction(async (tx) => {
        for (const call of stale) {
          const endedAt = call.endedAt ?? new Date()
          const duration = call.duration ?? Math.floor(
            (new Date(endedAt).getTime() - new Date(call.startedAt).getTime()) / 1000,
          )
          const finalStatus = call.status === 'ringing' || call.status === 'voicemail' ? 'unanswered' : 'completed'
          const sealed = this.sealCallMetadata(call, recipientsByCall.get(call.callId) ?? null)

          await tx.insert(callRecords).values({
            callId: call.callId,
            hubId: call.hubId,
            startedAt: call.startedAt,
            endedAt,
            duration,
            answeredBy: call.answeredBy ?? null,
            answeredAt: call.answeredBy ? call.answeredAt : null,
            status: finalStatus,
            hasTranscription: call.hasTranscription ?? false,
            hasVoicemail: call.hasVoicemail ?? false,
            hasRecording: call.hasRecording ?? false,
            recordingSid: call.recordingSid,
            encryptedContent: sealed.encryptedContent,
            adminEnvelopes: sealed.adminEnvelopes,
          }).onConflictDoNothing()

          await tx
            .delete(activeCalls)
            .where(eq(activeCalls.callId, call.callId))
          await tx.delete(callTokens).where(eq(callTokens.callSid, call.callId))
        }
      })
    }

    return active
  }

  /**
   * Settle in-progress calls whose provider says they are over, though its final
   * status callback never reached us (#3510).
   *
   * Without this, a call whose callback is lost (provider incident, webhook 5xx,
   * network) stays `in-progress` for {@link IN_PROGRESS_TTL_MS}, and its volunteer
   * is `busy` — filtered out of ringing — the whole time. On a small hotline that
   * is nobody rung at all.
   *
   * A call is a candidate once it has been up {@link RECONCILE_AFTER_MS}. It is
   * settled ONLY on the provider's positive statement that it ended (see
   * `TelephonyAdapter.getCallState`). The dangerous mistake is the other one —
   * settling a genuinely long call frees a volunteer who is still talking to a
   * caller — so age alone never settles anything, and every doubt leaves the call
   * as it was: a failed lookup, an unrecognised status, an adapter with no lookup
   * and a hub whose adapter cannot be resolved all count, and the TTL stays the
   * backstop. Settling goes through {@link endCall}, the path the status callback
   * itself takes, so the call's record and the volunteer's availability are
   * exactly what they would have been had the callback arrived.
   */
  async reconcileInProgressCalls(resolveAdapter: TelephonyAdapterForHub): Promise<ReconcileOutcome> {
    const now = Date.now()
    const outcome: ReconcileOutcome = { settled: 0, live: 0, unsupported: 0, unanswered: 0 }

    // `started_at` never follows `answered_at`, so it bounds the candidates from above; the exact
    // test is on the moment the volunteer picked up, which is when the call's own clock starts.
    const rows = await this.db
      .select()
      .from(activeCalls)
      .where(and(
        eq(activeCalls.status, 'in-progress'),
        lte(activeCalls.startedAt, new Date(now - RECONCILE_AFTER_MS)),
      ))
    const candidates = rows.filter(
      (row) => row.hubId && now - new Date(row.answeredAt ?? row.startedAt).getTime() >= RECONCILE_AFTER_MS,
    )

    const adapters = new Map<string, Awaited<ReturnType<TelephonyAdapterForHub>>>()
    for (const row of candidates) {
      const hubId = row.hubId as string
      let adapter = adapters.get(hubId)
      if (adapter === undefined) {
        try {
          adapter = await resolveAdapter(hubId)
        } catch (err) {
          logger.error('telephony adapter unresolvable; in-progress call left as it is', err, { hubId })
          adapter = null
        }
        adapters.set(hubId, adapter)
      }
      if (!adapter?.getCallState) {
        outcome.unsupported++
        continue
      }

      let state: ProviderCallState
      try {
        state = await adapter.getCallState(row.callId)
      } catch (err) {
        // Not an answer: the call stays, and the next pass asks again.
        logger.warn('provider call state unavailable; in-progress call left as it is', {
          hubId,
          error: err instanceof Error ? err.message : String(err),
        })
        outcome.unanswered++
        continue
      }
      if (state.state === 'live') {
        outcome.live++
        continue
      }

      try {
        await this.endCall(hubId, row.callId, state.endedAt)
        outcome.settled++
        logger.warn('in-progress call ended at the provider with no final status callback; settled', { hubId })
      } catch (err) {
        // 404: the callback (or the recording hook) ended it while we were asking.
        if (!(err instanceof ServiceError && err.status === 404)) throw err
      }
    }
    return outcome
  }

  /**
   * Pubkeys of every user who is currently on a live call in ANY hub.
   *
   * A volunteer has one phone and one pair of ears, so "busy" is instance-wide: being
   * `answeredBy` on an in-progress call in hub A makes them unavailable for hub B's calls.
   * In-progress rows past the stale TTL are ignored (they are reaped by getActiveCalls).
   */
  async getBusyPubkeys(): Promise<Set<string>> {
    const rows = await this.db
      .select({ answeredBy: activeCalls.answeredBy })
      .from(activeCalls)
      .where(
        and(
          eq(activeCalls.status, 'in-progress'),
          gte(activeCalls.startedAt, new Date(Date.now() - IN_PROGRESS_TTL_MS)),
        ),
      )
    const busy = new Set<string>()
    for (const row of rows) if (row.answeredBy) busy.add(row.answeredBy)
    return busy
  }

  /** Count calls started today (active + historical) */
  async getTodayCount(hubId: string): Promise<number> {
    const todayStart = new Date()
    todayStart.setUTCHours(0, 0, 0, 0)

    const [activeResult] = await this.db
      .select({ total: count() })
      .from(activeCalls)
      .where(
        and(
          eq(activeCalls.hubId, hubId),
          gte(activeCalls.startedAt, todayStart),
        ),
      )

    const [historyResult] = await this.db
      .select({ total: count() })
      .from(callRecords)
      .where(
        and(
          eq(callRecords.hubId, hubId),
          gte(callRecords.startedAt, todayStart),
        ),
      )

    return (activeResult?.total ?? 0) + (historyResult?.total ?? 0)
  }

  /**
   * Inbound calls to `hubId` that started at or after `since` AND have an
   * outcome, and how many of them a volunteer answered (the `routing/no_answers`
   * check, #2330).
   *
   * Answered-ness is recorded in both tables already: a live call is answered
   * once `answerCall` sets `answered_at`; a finished one is `completed` (an
   * answered call) rather than `unanswered`. A call still ringing or queued has
   * no outcome yet and is not counted either way. Counts only — no id, number
   * or volunteer leaves this method.
   */
  async answerOutcomesSince(
    hubId: string,
    since: Date,
  ): Promise<{ inbound: number; answered: number; oldestUnansweredAt: Date | null }> {
    const [finished] = await this.db
      .select({
        inbound: count(),
        answered: sql<number>`count(*) filter (where ${callRecords.status} = 'completed')`.mapWith(Number),
        oldestUnanswered: sql<Date | null>`min(${callRecords.startedAt}) filter (where ${callRecords.status} <> 'completed')`
          .mapWith((v: string | Date | null) => (v === null ? null : new Date(v))),
      })
      .from(callRecords)
      .where(and(eq(callRecords.hubId, hubId), gte(callRecords.startedAt, since)))

    const [live] = await this.db
      .select({ answered: count() })
      .from(activeCalls)
      .where(
        and(
          eq(activeCalls.hubId, hubId),
          gte(activeCalls.startedAt, since),
          sql`${activeCalls.answeredAt} IS NOT NULL`,
        ),
      )

    const liveAnswered = live?.answered ?? 0
    return {
      inbound: (finished?.inbound ?? 0) + liveAnswered,
      answered: (finished?.answered ?? 0) + liveAnswered,
      oldestUnansweredAt: finished?.oldestUnanswered ?? null,
    }
  }

  // =========================================================================
  // Call Lifecycle
  // =========================================================================

  /**
   * Record the hub an inbound call was accepted for, before it has a call row
   * (#3362). Every mid-call webhook is checked against it. The first hub
   * recorded for a call stands: a redelivered `/incoming` from the same hub
   * changes nothing, and one from a DIFFERENT hub records nothing and returns
   * the hub that holds the call, so the caller can refuse it (#4135) rather
   * than leave that hub's later webhooks to be refused one by one.
   *
   * A call id is the provider's, and `call_hubs` is keyed on it alone, so an
   * empty one would claim a single row for every call that arrives without one:
   * it is refused here, never inserted.
   */
  async recordCallHub(hubId: string, callId: string): Promise<{ recorded: true } | { recorded: false; recordedHub: string }> {
    assertCallHub(hubId)
    if (!callId) throw new Error('A call cannot be recorded for a hub without a call id')
    const inserted = await this.db
      .insert(callHubs)
      .values({ callId, hubId })
      .onConflictDoNothing()
      .returning({ callId: callHubs.callId })
    if (inserted.length > 0) return { recorded: true }
    const [existing] = await this.db.select({ hubId: callHubs.hubId }).from(callHubs).where(eq(callHubs.callId, callId)).limit(1)
    // The row that conflicted was purged between the insert and this read: the
    // call is unclaimed, so it is this hub's.
    if (!existing) return this.recordCallHub(hubId, callId)
    return existing.hubId === hubId ? { recorded: true } : { recorded: false, recordedHub: existing.hubId }
  }

  /** Delete the {@link recordCallHub} rows past {@link CALL_HUB_TTL_MS}. Run by the stale-call reaper. */
  async purgeExpiredCallHubs(): Promise<void> {
    await this.db.delete(callHubs).where(lt(callHubs.createdAt, new Date(Date.now() - CALL_HUB_TTL_MS)))
  }

  /** Add a new active call */
  async addCall(
    hubId: string,
    data: {
      callId: string
      /** The caller's number sealed by `sealCallerNumber` for this call; null when it is not to be held. */
      callerNumberSealed: string | null
      status?: string
    },
  ): Promise<ActiveCallRow & { pushRef: string }> {
    assertCallHub(hubId)
    const pushRef = newPushRef()
    const [row] = await this.db
      .insert(activeCalls)
      .values({
        callId: data.callId,
        pushRef,
        hubId,
        callerNumberSealed: data.callerNumberSealed,
        status: data.status ?? 'ringing',
      })
      .returning()

    // Instance-wide, no hub label: the cross-hub backstop for #2330.
    recordCallInbound()
    return { ...row, pushRef }
  }

  // =========================================================================
  // Ring-leg persistence (#1176 — first-pickup-wins, cross-process)
  // =========================================================================
  // The legs a call rings and the volunteers it rang live ON THE CALL ROW, not
  // in the dialling process's memory: a restart, a deploy, or the second
  // replica the Helm chart runs must not leave the losing legs ringing out
  // with nobody on the other end. The provider dial sits between the two
  // writes, so they cannot share one transaction — the ring set is recorded
  // once eligibility is resolved, the leg SIDs the moment the provider returns
  // them. Each write is a single atomic UPDATE.

  /** Record the volunteers this call rings (post-availability filter). */
  async recordRingSet(callId: string, ringSet: Omit<CallRingSet, 'recordedAt'>): Promise<void> {
    await this.db
      .update(activeCalls)
      .set({ ringSet: { ...ringSet, recordedAt: new Date().toISOString() } })
      .where(eq(activeCalls.callId, callId))
  }

  /**
   * Record the provider call SIDs of the legs just dialled for a call. A call
   * that ended before the dial returned has no row, so the write is a no-op —
   * there is nothing left to cancel.
   */
  async recordRingLegs(callId: string, legSids: string[]): Promise<void> {
    if (legSids.length === 0) return
    await this.db
      .update(activeCalls)
      .set({ ringLegSids: legSids })
      .where(eq(activeCalls.callId, callId))
  }

  /**
   * Atomically read AND clear a call's recorded legs — each call is answered at
   * most once, so its legs are cancelled at most once, and a loser racing the
   * winner's cancellation reads the cleared column and cancels nothing. The
   * FOR UPDATE row lock serialises takers across processes: the second blocks
   * until the first commits, then sees the cleared column and gets nothing.
   * (UPDATE ... RETURNING would hand back the NEW value — the NULL just
   * written — which is why this is a locked read, then the clear.)
   */
  async takeRingLegs(hubId: string, callId: string): Promise<string[]> {
    // Scoped to the hub: a webhook another hub's credentials vouched for must
    // never reach this hub's legs (the caller names the call by its SID).
    const thisCall = and(eq(activeCalls.callId, callId), eq(activeCalls.hubId, hubId))
    return await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ legSids: activeCalls.ringLegSids })
        .from(activeCalls)
        .where(and(thisCall, isNotNull(activeCalls.ringLegSids)))
        .for('update')
      if (!row) return []
      await tx
        .update(activeCalls)
        .set({ ringLegSids: null })
        .where(thisCall)
      return row.legSids ?? []
    })
  }

  /**
   * Mark a call as answered by a volunteer — first pickup wins.
   *
   * The UPDATE is conditional on the call still ringing and unanswered, so of any
   * number of concurrent answers exactly one gets a row back. Everyone else gets
   * 409 (call exists but is already taken/ended) or 404 (no such call).
   */
  async answerCall(hubId: string, callId: string, pubkey: string): Promise<ActiveCallRow> {
    const [row] = await this.db
      .update(activeCalls)
      .set({
        answeredBy: pubkey,
        status: 'in-progress',
        answeredAt: new Date(),
      })
      .where(
        and(
          eq(activeCalls.callId, callId),
          eq(activeCalls.hubId, hubId),
          eq(activeCalls.status, 'ringing'),
          isNull(activeCalls.answeredBy),
        ),
      )
      .returning()

    if (row) {
      recordCallAnswered()
      return row
    }

    const existing = await this.getActiveCallById(hubId, callId)
    if (!existing) throw new ServiceError(404, 'Call not found')
    throw new ServiceError(409, 'Call already answered')
  }

  /**
   * The caller has left the queue for voicemail: nobody can be bridged to them any
   * more, so the call stops being answerable and stops being shown as ringing (#2753).
   *
   * `ringing` → `voicemail` is a single conditional UPDATE, the same shape as the
   * answer claims above, so it and an answer race for the row and exactly one wins:
   * an answer that lands first keeps the call (this returns false); one that lands
   * after finds it no longer `ringing` and is refused. The row stays in
   * `active_calls` until the recording (or the provider's status callback) ends it,
   * and ends as `unanswered`. `voicemail` is internal — it never goes on the wire.
   *
   * Returns whether this call made the transition (false: already answered, already
   * parked, ended, or unknown).
   */
  async markLeftQueue(hubId: string, callId: string): Promise<boolean> {
    const rows = await this.db
      .update(activeCalls)
      .set({ status: 'voicemail' })
      .where(
        and(
          eq(activeCalls.callId, callId),
          eq(activeCalls.hubId, hubId),
          eq(activeCalls.status, 'ringing'),
          isNull(activeCalls.answeredBy),
        ),
      )
      .returning({ callId: activeCalls.callId })
    return rows.length > 0
  }

  /**
   * End an active call: remove from active_calls and insert into call_records.
   * The history record's §2.5 metadata ({ answeredBy, callerNumber }) is sealed
   * for the call's reader set here — callers cannot supply their own. The row's
   * sealed caller number goes with the row.
   *
   * The reader set depends on who answered (#1342) and is resolved from the
   * database, so it is resolved BEFORE the transaction: a root-pool query
   * inside it is refused (`db/pool-gate.ts`, #1208). The delete is then
   * conditional on the answerer the set was resolved for. If a ringing call
   * was answered in between, the delete matches nothing and the set is
   * resolved again for the new answerer; an answer happens at most once, so
   * the second attempt settles it. A call that is gone is 404, as before.
   */
  async endCall(hubId: string, callId: string, reportedEndedAt?: Date): Promise<CallRecordRow> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const live = await this.getActiveCallById(hubId, callId)
      if (!live) throw new ServiceError(404, 'Call not found')
      const recipients = await this.resolveRecordRecipients(live)
      const endedAt = plausibleEnd(reportedEndedAt, live.startedAt)
      const record = await this.archiveEndedCall(hubId, callId, live.answeredBy ?? null, recipients, endedAt)
      if (record) return record
    }
    throw new Error(`endCall: call ${callId} kept changing answerer while ending`)
  }

  /**
   * The transactional half of {@link endCall}: delete the live row — only if it
   * is still answered by `answeredBy` — and write its sealed history record.
   * `null` when the row no longer matches (answered meanwhile, or ended).
   */
  private async archiveEndedCall(
    hubId: string,
    callId: string,
    answeredBy: string | null,
    recipients: string[] | null,
    endedAt: Date,
  ): Promise<CallRecordRow | null> {
    return this.db.transaction(async (tx) => {
      const [call] = await tx
        .delete(activeCalls)
        .where(
          and(
            eq(activeCalls.callId, callId),
            eq(activeCalls.hubId, hubId),
            answeredBy === null ? isNull(activeCalls.answeredBy) : eq(activeCalls.answeredBy, answeredBy),
          ),
        )
        .returning()

      if (!call) return null

      const duration = Math.floor(
        (endedAt.getTime() - new Date(call.startedAt).getTime()) / 1000,
      )
      const finalStatus = call.answeredBy ? 'completed' : 'unanswered'
      const sealed = this.sealCallMetadata(call, recipients)

      const [row] = await tx
        .insert(callRecords)
        .values({
          callId: call.callId,
          hubId: call.hubId,
          startedAt: call.startedAt,
          endedAt,
          duration,
          answeredBy: call.answeredBy ?? null,
          answeredAt: call.answeredBy ? call.answeredAt : null,
          status: finalStatus,
          hasTranscription: call.hasTranscription ?? false,
          hasVoicemail: call.hasVoicemail ?? false,
          hasRecording: call.hasRecording ?? false,
          recordingSid: call.recordingSid,
          encryptedContent: sealed.encryptedContent,
          adminEnvelopes: sealed.adminEnvelopes,
        })
        .returning()

      // The call is over: its volunteer-leg tokens have nothing left to resolve.
      await tx.delete(callTokens).where(eq(callTokens.callSid, call.callId))

      return row
    })
  }

  // =========================================================================
  // Call History
  // =========================================================================

  /**
   * Insert an already-finished call straight into history.
   * Only for seeding the sample dataset — live calls go through addCall → endCall.
   */
  async recordHistoricalCall(
    hubId: string,
    data: {
      callId: string
      startedAt: Date
      durationSeconds: number
      answeredBy: string | null
      status: 'completed' | 'unanswered'
      hasVoicemail?: boolean
      encryptedContent: string
      adminEnvelopes: unknown[]
    },
  ): Promise<CallRecordRow> {
    const endedAt = new Date(data.startedAt.getTime() + data.durationSeconds * 1000)
    const [row] = await this.db
      .insert(callRecords)
      .values({
        callId: data.callId,
        hubId,
        startedAt: data.startedAt,
        endedAt,
        duration: data.durationSeconds,
        answeredBy: data.answeredBy,
        // A sample call is answered the moment it starts.
        answeredAt: data.answeredBy ? data.startedAt : null,
        status: data.status,
        hasVoicemail: data.hasVoicemail ?? false,
        encryptedContent: data.encryptedContent,
        adminEnvelopes: data.adminEnvelopes,
        createdAt: endedAt,
      })
      .returning()
    return row
  }

  /**
   * The finished call `callId`, within `hubId`. A call of another hub reads as
   * missing (`null`), exactly like an unknown id (#2011). There is no lookup by
   * id alone: every caller is on a hub-only router, and a hubless form would
   * hand any hub's call to whoever reached it without a hub (#2461).
   */
  async getCallRecord(
    hubId: string,
    callId: string,
    own?: { answeredBy: string; answeredSince: Date },
  ): Promise<CallRecordRow | null> {
    // With `own`, the same bound as listCallHistory's, in the same query: a
    // call the reader did not answer, or answered before the window, reads as
    // missing (#1342).
    const [row] = await this.db
      .select()
      .from(callRecords)
      .where(and(
        eq(callRecords.callId, callId),
        eq(callRecords.hubId, hubId),
        own ? eq(callRecords.answeredBy, own.answeredBy) : undefined,
        own ? gte(callRecords.answeredAt, own.answeredSince) : undefined,
      ))
      .limit(1)

    return row ?? null
  }

  /**
   * List call history with pagination and optional filters.
   * Supports search by callId, status, and date range filtering. Every filter
   * feeds the same WHERE for the count and the page, so `total` describes the
   * filtered set — a pager built on it is never a lie (#1139).
   *
   * With `own`, only the calls `own.answeredBy` answered at or after
   * `own.answeredSince` (#1342). Both are conditions of the SAME query as the
   * hub and the filters — never a second pass over a hub-wide page — so the
   * count, the page and `hasMore` all describe exactly what the caller may see.
   * `answeredSince` is computed by the caller from the server clock.
   */
  async listCallHistory(
    hubId: string,
    filters?: {
      search?: string
      status?: 'completed' | 'unanswered'
      dateFrom?: string
      dateTo?: string
      page?: number
      limit?: number
    },
    own?: { answeredBy: string; answeredSince: Date },
  ): Promise<{
    calls: CallRecordRow[]
    total: number
    hasMore: boolean
  }> {
    const page = filters?.page ?? 1
    const limit = filters?.limit ?? 50
    const offset = (page - 1) * limit

    // Build WHERE conditions
    const conditions = [eq(callRecords.hubId, hubId)]

    if (own) {
      conditions.push(eq(callRecords.answeredBy, own.answeredBy))
      conditions.push(gte(callRecords.answeredAt, own.answeredSince))
    }

    if (filters?.search) {
      const q = filters.search.toLowerCase()
      conditions.push(sql`LOWER(${callRecords.callId}) LIKE ${'%' + q + '%'}`)
    }

    if (filters?.status) {
      conditions.push(eq(callRecords.status, filters.status))
    }

    if (filters?.dateFrom) {
      conditions.push(gte(callRecords.startedAt, new Date(filters.dateFrom)))
    }

    if (filters?.dateTo) {
      // dateTo is inclusive of the entire day
      const toDate = new Date(filters.dateTo)
      toDate.setUTCHours(23, 59, 59, 999)
      conditions.push(lte(callRecords.startedAt, toDate))
    }

    const where = and(...conditions)

    // Get total count
    const [countResult] = await this.db
      .select({ total: count() })
      .from(callRecords)
      .where(where)

    const total = countResult?.total ?? 0

    // Get page of results
    const calls = await this.db
      .select()
      .from(callRecords)
      .where(where)
      .orderBy(desc(callRecords.startedAt))
      .limit(limit)
      .offset(offset)

    return {
      calls,
      total,
      hasMore: offset + limit < total,
    }
  }

  // =========================================================================
  // Debug & Reset
  // =========================================================================

  /** Dump active calls state for debugging */
  async debug(hubId: string): Promise<{
    activeCount: number
    activeCalls: Array<{
      callId: string
      status: string
      startedAt: Date
      answeredBy: string | null
    }>
  }> {
    const active = await this.db
      .select({
        callId: activeCalls.callId,
        status: activeCalls.status,
        startedAt: activeCalls.startedAt,
        answeredBy: activeCalls.answeredBy,
      })
      .from(activeCalls)
      .where(eq(activeCalls.hubId, hubId))

    return {
      activeCount: active.length,
      activeCalls: active,
    }
  }

  /** Get a single active call by callId */
  async getActiveCallById(hubId: string, callId: string): Promise<ActiveCallRow | null> {
    const [row] = await this.db
      .select()
      .from(activeCalls)
      .where(
        and(
          eq(activeCalls.callId, callId),
          eq(activeCalls.hubId, hubId),
        ),
      )
      .limit(1)

    return row ?? null
  }

  /** Look up an active call by ID without hub filtering — for routes with no hub context. */
  async getActiveCallByCallId(callId: string): Promise<ActiveCallRow | null> {
    const [row] = await this.db
      .select()
      .from(activeCalls)
      .where(eq(activeCalls.callId, callId))
      .limit(1)

    return row ?? null
  }

  /**
   * Mark a call as having a voicemail.
   *
   * The call is normally still in `active_calls`; if the caller's leg already ended and the
   * call moved to `call_records`, the flag is set there instead. A call that exists in
   * neither is a bug upstream (the record must be created before ringing — see
   * `startParallelRinging`), so this throws 404 rather than silently updating zero rows.
   */
  async markVoicemail(hubId: string, callId: string): Promise<{ ok: true }> {
    const updatedActive = await this.db
      .update(activeCalls)
      .set({ hasVoicemail: true })
      .where(
        and(
          eq(activeCalls.callId, callId),
          eq(activeCalls.hubId, hubId),
        ),
      )
      .returning({ callId: activeCalls.callId })

    if (updatedActive.length > 0) return { ok: true }

    const updatedHistory = await this.db
      .update(callRecords)
      .set({ hasVoicemail: true })
      .where(
        and(
          eq(callRecords.callId, callId),
          eq(callRecords.hubId, hubId),
        ),
      )
      .returning({ callId: callRecords.callId })

    if (updatedHistory.length === 0) {
      throw new ServiceError(404, 'Call not found')
    }
    return { ok: true }
  }

  /**
   * Update call metadata (recordingSid, hasRecording, etc.) on whichever row
   * holds the call now. Recording and transcription results usually land after
   * the call ended, so the archived `call_records` row is updated too — before
   * #2309 only `active_calls` was, and those flags were silently lost.
   */
  async updateMetadata(
    hubId: string,
    callId: string,
    data: Partial<Pick<ActiveCallRow, 'recordingSid' | 'hasRecording' | 'hasTranscription'>>,
  ): Promise<{ ok: true }> {
    await this.db
      .update(activeCalls)
      .set(data)
      .where(
        and(
          eq(activeCalls.callId, callId),
          eq(activeCalls.hubId, hubId),
        ),
      )
    await this.db
      .update(callRecords)
      .set(data)
      .where(
        and(
          eq(callRecords.callId, callId),
          eq(callRecords.hubId, hubId),
        ),
      )
    return { ok: true }
  }

  /**
   * Report a call as spam, recording who reported it for audit trail.
   *
   * `reportedBy` IS the flag. The call's `status` is the telephony lifecycle (ringing,
   * in-progress, ...) and stays what it was: a reported call is still the same call, it can
   * still be hung up, and every status the API sends is one of `callRecordStatusSchema`'s —
   * overloading `status` with `'spam'` made `GET /calls/active` throw for the whole hub (#2028).
   */
  async reportSpam(hubId: string, callId: string, pubkey: string): Promise<{ ok: true }> {
    await this.db
      .update(activeCalls)
      .set({ reportedBy: pubkey })
      .where(
        and(
          eq(activeCalls.callId, callId),
          eq(activeCalls.hubId, hubId),
        ),
      )
    return { ok: true }
  }

  // =========================================================================
  // Call Tokens — CRIT-W2: Opaque single-use tokens for telephony callbacks
  // =========================================================================

  /**
   * Create an opaque call token mapping to a volunteer pubkey + hub.
   * The token is embedded in provider callback URLs instead of the raw pubkey.
   *
   * Providers send the SAME token to two routes: the answer URL (`/user-answer`)
   * and the status URL (`/call-status`) — and the status callbacks start
   * (initiated/ringing) BEFORE the volunteer answers and continue until the
   * leg completes. So the token must stay valid for the whole life of the leg:
   *   - `answerCallWithToken` is the ONLY single-use consumer (answering is
   *     claimed atomically on the call row, see below);
   *   - `resolveCallToken` is a read-only lookup used by status callbacks;
   *   - tokens are deleted when the call ends (`endCall` / stale expiry).
   */
  async createCallToken(params: { callSid: string; volunteerPubkey: string; hubId: string }): Promise<string> {
    assertCallHub(params.hubId)
    const token = crypto.randomUUID()
    await this.db.insert(callTokens).values({
      token,
      callSid: params.callSid,
      volunteerPubkey: params.volunteerPubkey,
      hubId: params.hubId,
    })
    return token
  }

  /**
   * Read-only token lookup for status callbacks (never consumes the token).
   * Valid for as long as the call is live; returns null once the call has
   * ended and its tokens have been removed.
   */
  async resolveCallToken(token: string): Promise<{ callSid: string; volunteerPubkey: string; hubId: string } | null> {
    const rows = await this.db
      .select()
      .from(callTokens)
      .where(eq(callTokens.token, token))
      .limit(1)
    if (rows.length === 0) return null
    const row = rows[0]
    return { callSid: row.callSid, volunteerPubkey: row.volunteerPubkey, hubId: row.hubId }
  }

  /**
   * Answer a call via a volunteer-leg token — the single-use path.
   *
   * The token must exist and be younger than its call's ringing life
   * ({@link ringingTtlMs}), and the call must still be `ringing`. The `ringing` → `in-progress` transition is a single
   * conditional UPDATE, so exactly one caller can win it: a replayed answer
   * (same token) or a second volunteer racing for the same call gets null.
   * The token itself is NOT deleted — the answered leg's later status
   * callbacks (notably `completed`) still need it to find their call.
   */
  async answerCallWithToken(
    token: string,
  ): Promise<{ callSid: string; volunteerPubkey: string; hubId: string } | null> {
    const [tokenRow] = await this.db
      .select()
      .from(callTokens)
      .where(eq(callTokens.token, token))
      .limit(1)
    if (!tokenRow) return null
    if (Date.now() - new Date(tokenRow.createdAt).getTime() > (await this.ringingTtlFor(tokenRow.hubId))) return null

    const claimed = await this.db
      .update(activeCalls)
      .set({
        answeredBy: tokenRow.volunteerPubkey,
        status: 'in-progress',
        answeredAt: new Date(),
      })
      .where(
        and(
          eq(activeCalls.callId, tokenRow.callSid),
          eq(activeCalls.hubId, tokenRow.hubId),
          eq(activeCalls.status, 'ringing'),
        ),
      )
      .returning()
    if (claimed.length === 0) return null

    recordCallAnswered()
    return { callSid: tokenRow.callSid, volunteerPubkey: tokenRow.volunteerPubkey, hubId: tokenRow.hubId }
  }

  /**
   * The hub a call is recorded for: from active_calls, then call_records, then
   * what `/incoming` recorded before the call rang ({@link recordCallHub}).
   * Telephony webhooks take or check their hub against this rather than trust a
   * URL parameter (CRIT-W1, #3362).
   */
  async getHubIdForCall(callSid: string): Promise<string | null> {
    if (!callSid) return null
    const rows = await this.db
      .select({ hubId: activeCalls.hubId })
      .from(activeCalls)
      .where(eq(activeCalls.callId, callSid))
      .limit(1)
    if (rows.length > 0) return rows[0].hubId ?? null
    // A recording callback routinely lands after /call-status archived the
    // call; without this the recording would be filed under no hub (#2309).
    const archived = await this.db
      .select({ hubId: callRecords.hubId })
      .from(callRecords)
      .where(eq(callRecords.callId, callSid))
      .limit(1)
    if (archived.length > 0) return archived[0].hubId ?? null
    const accepted = await this.db
      .select({ hubId: callHubs.hubId })
      .from(callHubs)
      .where(eq(callHubs.callId, callSid))
      .limit(1)
    return accepted[0]?.hubId ?? null
  }

  /**
   * Truncate all call data for a hub. The sealed recordings go first: the rows
   * deleted below are what name them, so dropping the rows first would leave
   * the audio in object storage with nothing to find it by (#2338). Throws,
   * with every row intact, if a recording cannot be deleted.
   */
  async reset(hubId: string, recordings: SealedRecordingEraser): Promise<{ ok: true }> {
    await recordings.eraseForHub(hubId)
    await this.db.delete(activeCalls).where(eq(activeCalls.hubId, hubId))
    await this.db.delete(callRecords).where(eq(callRecords.hubId, hubId))
    await this.db.delete(callHubs).where(eq(callHubs.hubId, hubId))
    // Also clean up any expired call tokens (best-effort)
    await this.db.delete(callTokens).where(
      lt(callTokens.createdAt, new Date(Date.now() - 10 * 60 * 1000)),
    )
    return { ok: true }
  }
}
