import { checkPermission } from '../middleware/permission-guard'
import { getClaimableChannels } from '@shared/permissions'
import { isReport, verifyReportAccess } from './report-access'
import type { AppEnv } from '../types'

/**
 * Who may see which conversation — the ONE place the rule is written (#3726).
 * `GET /conversations` (as a SQL predicate), `GET /conversations/:id`,
 * `/:id/messages` and `/:id/thread-keys` all derive from it, so the three ways
 * into a conversation cannot drift apart. Everything here branches on
 * permissions, never on role names or ids.
 */

/** What a caller is, as far as seeing a conversation goes. */
export interface ConversationCaller {
  pubkey: string
  /** The caller's permissions IN THE REQUEST'S HUB. */
  permissions: string[]
  user: AppEnv['Variables']['user']
}

/** The row fields the rule reads. */
export interface ConversationAccessRow {
  assignedTo?: string | null
  status: string
  channelType: string
  contactIdentifierHash: string
  metadata?: unknown
}

/**
 * The channels whose waiting queue a member without `conversations:read-all`
 * may see: those their hub permissions let them claim, narrowed to their own
 * configured channels when they have set any, and none at all when messaging
 * is off for them. The same three gates `POST /:id/claim` applies, so the list
 * never offers a conversation the claim would refuse. Empty means NO waiting
 * conversation — never "unfiltered".
 */
export function visibleWaitingChannels(permissions: string[], user: ConversationCaller['user']): string[] {
  if (user.messagingEnabled === false) return []
  const claimable = getClaimableChannels(permissions)
  const own = user.supportedMessagingChannels
  return own && own.length > 0 ? claimable.filter(ch => (own as readonly string[]).includes(ch)) : claimable
}

/**
 * The visibility predicate for the conversation list: `undefined` is the whole
 * hub (`conversations:read-all`); otherwise the caller's own conversations plus
 * the waiting queue on `waitingChannels`.
 */
export function conversationVisibility(caller: ConversationCaller): { pubkey: string; waitingChannels: string[] } | undefined {
  if (checkPermission(caller.permissions, 'conversations:read-all')) return undefined
  return { pubkey: caller.pubkey, waitingChannels: visibleWaitingChannels(caller.permissions, caller.user) }
}

/**
 * Whether the caller may read ONE conversation row. A report is a conversation
 * row with `metadata.type = 'report'`, and its access is the report permissions
 * (`reports:read-all`, `reports:read-assigned` when assigned, or its author) —
 * never the channel queue its `web` channel type would otherwise match. Any
 * other conversation: `conversations:read-all`, its assignee, or — while it
 * waits — a responder on its channel. The same set the thread key is sealed to
 * (`threadReadersFor`), so no route serves a thread its own keys would not open.
 * The row-by-row twin of `conversationVisibility`.
 */
export function mayReadConversation(caller: ConversationCaller, conv: ConversationAccessRow): boolean {
  if (isReport(conv)) return verifyReportAccess(conv, caller.pubkey, caller.permissions)
  const visible = conversationVisibility(caller)
  if (!visible) return true
  if (conv.assignedTo === visible.pubkey) return true
  return conv.status === 'waiting' && visible.waitingChannels.includes(conv.channelType)
}
