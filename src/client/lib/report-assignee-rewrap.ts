/**
 * Client half of the format-1 report assignee re-wrap (#1512, #2046;
 * PROTOCOL.md §2.4.1).
 *
 * Report messages are format 1 until reports are ported to format 2. Each
 * message's content key is wrapped for the readers known when it was written —
 * the reporter and the hub's admins — and the server discards the key. So when
 * a reviewer is assigned to a report, its existing messages stay sealed away
 * from them; the server holds nothing that could add the new assignee.
 *
 * An admin client CAN open those messages. This module runs on such a client:
 * it asks the server which report messages the assignee's devices cannot open
 * (`GET /reports/:id/assignee-envelopes`), opens each content key from its own
 * envelope, seals it to the missing device keys (`platform.rewrapMessageKey`),
 * and posts the envelopes back. Plaintext and content keys never reach the
 * server, and no existing reader loses access: the ciphertext is untouched and
 * the server only ever appends envelopes.
 *
 * Conversation threads are format 2 and are never re-wrapped to a new reader
 * (§2.7): their thread keys decide who reads. This module only ever names
 * reports, and the server refuses anything else.
 *
 * Triggers:
 *  - the `conversation:assigned` event `POST /reports/:id/assign` publishes,
 *    and the `message:new` event `POST /reports/:id/messages` publishes, both
 *    with `report: true`, from EVERY member hub (multi-hub axiom — never the
 *    active hub). A report message is sealed to its author and admins only,
 *    so each new one needs the re-wrap too;
 *  - a sweep of each member hub's active reports whenever the relay
 *    (re)connects, so an assignment made while no admin client was online is
 *    closed by the first admin client to come online.
 *
 * If no admin client is online at all the gap stays open until one is. That is
 * inherent to a zero-knowledge re-wrap, not a defect to engineer around.
 */
import { useEffect } from 'react'
import { KIND_CONVERSATION_ASSIGNED, KIND_MESSAGE_NEW } from '@shared/event-kinds'
import { mayRewrapHistoryTo } from '@shared/history-rewrap-gate'
import type { AssigneeEnvelopeEntry, AssigneeEnvelopeGapsResponse } from '@protocol/schemas'
import {
  addReportAssigneeEnvelopes,
  getReportAssigneeEnvelopeGaps,
  listReportsInHub,
} from './api/reports'
import { ApiError, NetworkError, NoSessionError, OfflineQueuedError } from './api/client'
import { rewrapMessageKey } from './platform'
import { useAuth } from './auth'
import { useMemberHubIds } from './member-hubs'
import { useRelaySubscriptions } from './relay/hooks'
import { useRelayState } from './relay/context'
import type { ConversationAssignedEvent, MessageNewEvent } from './relay/types'

/** `addAssigneeEnvelopesBodySchema` accepts at most this many per request. */
const MAX_ENVELOPES_PER_POST = 1000

/** Page size for the catch-up sweep (`paginationSchema` maximum). */
const SWEEP_PAGE_SIZE = 200

const REWRAP_KINDS = [KIND_CONVERSATION_ASSIGNED, KIND_MESSAGE_NEW]

/** The permissions both report assignee-envelope routes require. */
export const REWRAP_PERMISSIONS = ['reports:read-all', 'reports:assign'] as const

/**
 * Make every format-1 message in report `reportId` that this device can open
 * readable by the report's current assignee. Returns the number of envelopes
 * added.
 *
 * Loops until the server reports no gaps, or until a round makes no progress —
 * which happens when the remaining gaps are on messages this device holds no
 * envelope for (it is not one of their readers), so another reader must close
 * them.
 */
export async function rewrapReportForAssignee(hubId: string, reportId: string): Promise<number> {
  let total = 0
  for (;;) {
    const gaps = await getReportAssigneeEnvelopeGaps(hubId, reportId)
    if (gaps.messages.length === 0) return total
    assertCoherentGaps(reportId, gaps)

    const recipientByKey = new Map(gaps.recipients.map(r => [r.pubkey, r]))
    const entries: AssigneeEnvelopeEntry[] = []
    for (const gap of gaps.messages) {
      const allowed = gap.missingRecipients.filter(key => {
        // A key the answer does not describe cannot pass the gate.
        const recipient = recipientByKey.get(key)
        if (recipient && mayRewrapHistoryTo(recipient, gap.createdAt)) return true
        reportWithheldKey(reportId, key)
        return false
      })
      if (allowed.length === 0) continue
      let sealed
      try {
        sealed = await rewrapMessageKey(gap.readerEnvelopes, allowed)
      } catch (err) {
        // An envelope addressed to this device that does not open is a defect
        // (wrong key or AAD at write time). Report it and re-wrap the rest:
        // one bad record must not keep the assignee out of every other one.
        console.error(
          `[report-assignee-rewrap] message ${gap.id} in report ${reportId}: ` +
          `envelope addressed to this device failed to open — ${describe(err)}`,
        )
        continue
      }
      if (!sealed) continue
      for (const envelope of sealed) entries.push({ messageId: gap.id, envelope })
    }
    if (entries.length === 0) return total

    let added = 0
    for (let i = 0; i < entries.length; i += MAX_ENVELOPES_PER_POST) {
      const batch = entries.slice(i, i + MAX_ENVELOPES_PER_POST)
      added += (await addReportAssigneeEnvelopes(hubId, reportId, { envelopes: batch })).added
    }
    total += added
    // Zero means another re-wrapper got there first (first write wins
    // server-side). It is making the progress; asking again would only race it.
    if (added === 0) return total
  }
}

const X25519_HEX = /^[0-9a-f]{64}$/

const reportedWithheld = new Set<string>()

/**
 * Say, once per report and key, that history is being withheld from an
 * unconfirmed key. Once, because the sweep revisits every report on each
 * relay reconnect and would otherwise repeat the line for as long as the key
 * stays unconfirmed.
 */
function reportWithheldKey(reportId: string, key: string): void {
  const id = `${reportId}/${key}`
  if (reportedWithheld.has(id)) return
  reportedWithheld.add(id)
  console.warn(
    `[report-assignee-rewrap] report ${reportId}: not re-wrapping history to device key ` +
    `${key.slice(0, 8)}… — it was set after those messages were written and is not confirmed`,
  )
}

/**
 * Refuse a gap list that is not internally consistent before sealing anything.
 *
 * The keys to seal to come from the server's device registry — the same
 * registry every message write path already trusts to name a user's readers
 * (PROTOCOL.md §2.4.1, "Trust"). Nothing on the client can yet verify them
 * independently; that needs the user sigchain. `mayRewrapHistoryTo` narrows
 * what a stolen session can reach, but it reads the registry's own timestamps.
 * What CAN be checked here is that the
 * answer names an assignee, and that every key a message is to be sealed to is
 * one of that assignee's listed device keys and a well-formed X25519 key. A
 * response that fails either is not an answer this protocol produces, so the
 * re-wrap stops rather than sealing content keys to it.
 */
function assertCoherentGaps(reportId: string, gaps: AssigneeEnvelopeGapsResponse): void {
  if (!gaps.assignedTo) {
    throw new Error(`assignee-envelope gaps for ${reportId} name messages but no assignee`)
  }
  const recipients = new Set(gaps.recipients.map(r => r.pubkey))
  for (const key of recipients) {
    if (!X25519_HEX.test(key)) {
      throw new Error(`assignee-envelope gaps for ${reportId} list a malformed recipient key`)
    }
  }
  for (const gap of gaps.messages) {
    if (gap.missingRecipients.some(key => !recipients.has(key))) {
      throw new Error(
        `assignee-envelope gaps for ${reportId}: message ${gap.id} names a recipient ` +
        'that is not one of the assignee\'s listed device keys',
      )
    }
  }
}

const inFlight = new Map<string, Promise<void>>()
const rerunRequested = new Set<string>()

/**
 * Run `rewrapReportForAssignee` for one report, at most once at a time. A trigger that lands mid-run (a second reassignment, a reconnect
 * sweep) queues exactly one more pass, because the assignee — and so the set
 * of keys to seal to — may have changed since the running pass asked.
 */
export function scheduleReportAssigneeRewrap(hubId: string, reportId: string): Promise<void> {
  const key = `${hubId}/${reportId}`
  const running = inFlight.get(key)
  if (running) {
    rerunRequested.add(key)
    return running
  }

  const run = (async () => {
    try {
      do {
        rerunRequested.delete(key)
        await rewrapReportForAssignee(hubId, reportId)
      } while (rerunRequested.has(key))
    } catch (err) {
      reportRewrapFailure(hubId, reportId, err)
    } finally {
      inFlight.delete(key)
      rerunRequested.delete(key)
    }
  })()
  inFlight.set(key, run)
  return run
}

/**
 * Re-wrap every active report in `hubId` that has an assignee. Reports are
 * visited one at a time: this is background work and must not compete with
 * the user's own requests.
 */
async function sweepHub(hubId: string, cancelled: () => boolean): Promise<void> {
  for (let page = 1; !cancelled(); page++) {
    const { conversations } = await listReportsInHub(hubId, { status: 'active', page, limit: SWEEP_PAGE_SIZE })
    for (const report of conversations) {
      if (cancelled()) return
      if (report.assignedTo) await scheduleReportAssigneeRewrap(hubId, report.id)
    }
    if (conversations.length < SWEEP_PAGE_SIZE) return
  }
}

/**
 * Classify a failure. Each status below is an answer the server legitimately
 * gives a re-wrapper, so none is an error to raise; anything else is.
 */
function reportRewrapFailure(hubId: string, reportId: string | null, err: unknown): void {
  const where = reportId ? `report ${reportId} in hub ${hubId}` : `hub ${hubId}`
  if (err instanceof ApiError) {
    // 403: this user's role in THIS hub lacks reports:read-all/assign. The client's
    // permission set is account-wide, so a multi-hub user meets this in the
    // hubs where they are not an admin. It is the boundary working.
    if (err.status === 403) {
      console.debug(`[report-assignee-rewrap] no re-wrap authority for ${where}`)
      return
    }
    // 404: the report is gone. 409: it has no assignee any more. Both
    // are races with another client's write, and leave nothing to re-wrap.
    if (err.status === 404 || err.status === 409) {
      console.warn(`[report-assignee-rewrap] ${where} no longer needs a re-wrap (${err.status})`)
      return
    }
  }
  // The session ended under a sweep already under way (sign-out, a server
  // switch): no request was sent, and the next session's sweep starts afresh.
  if (err instanceof NoSessionError) {
    console.debug(`[report-assignee-rewrap] ${where} stopped: the session ended`)
    return
  }
  // Offline: the next relay reconnect sweeps again, from a fresh GET.
  if (err instanceof NetworkError || err instanceof OfflineQueuedError) {
    console.warn(`[report-assignee-rewrap] ${where} deferred until reconnect — ${describe(err)}`)
    return
  }
  console.error(`[report-assignee-rewrap] ${where} failed — ${describe(err)}`)
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err)
}

/**
 * Keep every assigned format-1 report readable by its assignee, from this
 * client.
 *
 * Mounted once, in the authenticated layout. Inert unless the user holds both
 * permissions the routes require; whether this DEVICE can open a given message
 * is decided per message by `rewrapMessageKey`.
 */
export function useReportAssigneeRewrap(): void {
  // Account-wide, not the active hub's set (#1101): this listens on EVERY
  // member hub and re-wraps in the hub the assignment happened in, so gating
  // it on the hub being browsed would silently stop re-wraps elsewhere
  // (multi-hub axiom). The server enforces per-hub authority on the write.
  const { hasAccountPermission } = useAuth()
  const memberHubIds = useMemberHubIds()
  const relayConnected = useRelayState() === 'connected'
  const canRewrap = REWRAP_PERMISSIONS.every(p => hasAccountPermission(p))

  useRelaySubscriptions(memberHubIds, REWRAP_KINDS, (_kind, content, hubId) => {
    // A report's assignment, or a new message in a report: both leave the
    // assignee without an envelope. A thread's are served by its thread key,
    // never by a re-wrap, and carry no `report` flag.
    if (content.type !== 'conversation:assigned' && content.type !== 'message:new') return
    const { conversationId, report } = content as ConversationAssignedEvent | MessageNewEvent
    if (report === true && conversationId) void scheduleReportAssigneeRewrap(hubId, conversationId)
  }, canRewrap)

  // Catch-up on every relay (re)connect: an assignment published while this
  // client was offline produced an event nobody here received.
  const hubKey = memberHubIds.join(',')
  useEffect(() => {
    if (!canRewrap || !relayConnected || !hubKey) return
    let cancelled = false
    void (async () => {
      for (const hubId of hubKey.split(',')) {
        if (cancelled) return
        try {
          await sweepHub(hubId, () => cancelled)
        } catch (err) {
          reportRewrapFailure(hubId, null, err)
        }
      }
    })()
    return () => { cancelled = true }
  }, [canRewrap, relayConnected, hubKey])
}
