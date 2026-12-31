/**
 * ConversationsService — replaces ConversationDO.
 *
 * Manages messaging conversations, messages (individual rows, not arrays),
 * file records, contact identifiers, volunteer load, and contact summaries.
 * All state is stored in PostgreSQL via Drizzle ORM.
 */
import { clearTables } from '../db/reset-tables'
import { eq, and, or, desc, sql, count, isNotNull, isNull, ne, inArray } from 'drizzle-orm'
import type { Database } from '../db'
import {
  caseRecords,
  conversations,
  messages,
  files,
  contactIdentifiers,
  threadKeyGenerations,
  users,
  devices,
  deviceVerifications,
} from '../db/schema'
import type { ConversationStatus, MessageDeliveryStatus } from '../types'
import type { IncomingMessage, MessageStatusUpdate } from '../messaging/adapter'
import type { MessagingChannelType, FileKeyEnvelope, FileOwner } from '@shared/types'
import type { RecipientEnvelope } from '@shared/types'
import { sealConversationContact, openConversationContact } from '../lib/crypto'
import { GroupKeysService, V2RejectedError } from './group-keys'
import { assertHubNotShredded, holdHubForKeyWrite, lockHubChainShared } from './hub-chain'
import { ServiceError } from './service-error'
import type { HpkeRecipientPubkey } from '../lib/hpke-recipient'
import { hpkeRecipientPubkey } from '../lib/hpke-recipient'
import { listAdminPubkeys, listHolderPubkeys } from '../lib/hub-admin'
import { mayRewrapHistoryTo } from '@shared/history-rewrap-gate'
import {
  messageDocRef,
  carrierTransmits,
  hasRespondersGroup,
  threadReadersFor,
  type SealedHeader,
  type SealedTier,
  type ThreadGeneration,
} from '@protocol/schemas/sealed'
import { CRYPTO_FORMAT_V1, CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { createLogger } from '../lib/logger'
import {
  conversationMetadataSchema,
  type Conversation,
  type ConversationMessage,
  type ConversationMetadata,
} from '@protocol/schemas/conversations'
import type { SendFailure } from '../messaging/send-failure'

const logger = createLogger('services.conversations')

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One X25519 device key of a report's assignee, as the re-wrap gate sees it (#2143). */
export interface AssigneeRecipientState {
  pubkey: HpkeRecipientPubkey
  /** When the key took its current value (ISO 8601). */
  keySetAt: string
  /** A verification by the key's owner or a hub admin covers the key as it stands. */
  confirmed: boolean
}

/**
 * What a re-wrapping client needs to make a format-1 report's existing
 * messages readable by its current assignee (PROTOCOL.md §2.4.1). See
 * `ConversationsService.listReportAssigneeEnvelopeGaps`.
 */
export interface AssigneeEnvelopeGaps {
  assignedTo: string | null
  /** Every X25519 device key of the assignee, with what the re-wrap gate needs to judge it. */
  recipients: AssigneeRecipientState[]
  messages: Array<{
    id: string
    /** When the message was written — the age `recipients[].keySetAt` is judged against. */
    createdAt: string
    /** The message's existing envelopes, so the re-wrapper can open its own. */
    readerEnvelopes: RecipientEnvelope[]
    missingRecipients: HpkeRecipientPubkey[]
  }>
}

/**
 * An inbound message no reader could open: the hub's chain does not yet carry
 * the groups a new thread is sealed to — the channel's responders
 * (`perm:conversations:claim-<channel>`) and `admins` — or the hub has no
 * chain at all. An admin's app creates them (`maintain-groups`, #2961).
 *
 * The decision (#1034): REFUSE, visibly — never accept-and-drop. Zero readers
 * is an invariant violation: refuse and alert, no fallback (A8). Queueing it
 * instead would mean holding the text server-readable until a reader appeared,
 * which the server must never do (it discards inbound plaintext on receipt).
 *
 * Status 503: a refused message never claims a replay slot, so the provider's
 * redelivery is processed rather than answered as a duplicate, and the
 * provider's own delivery log keeps the message and shows the failure. The
 * refusal it reports is raised inside the transaction that would have written
 * the message (`handleIncoming` names it once that has rolled back), so a
 * refused message leaves no empty conversation behind.
 */
export class InboundUnreadableError extends ServiceError {
  constructor(readonly hubId: string, readonly reason: string) {
    super(503, `Inbound message refused: no reader of this hub could open it yet (${reason}). ${inboundUnreadableRemedy(reason)}`)
    this.name = 'InboundUnreadableError'
  }
}

/**
 * What an operator must do about an {@link InboundUnreadableError}, by its
 * reason. `epoch_memberless` is the `admin` group's current epoch having no
 * member (wire spec §5.6): the crate then seals nothing but a caller's message
 * on an existing thread, so a first message from a new sender is refused until
 * a holder of `hubs:manage-members` grants an existing member an admin bundle
 * and the `first_member` rotation lands. `epoch_unheld` is a reader group whose
 * current epoch's grants a restore from backup lost (#3729): an admin's app
 * rotates it (`restore`) the next time it runs. Any other reason is a hub whose
 * chain carries no reader group yet, which an admin's app creates.
 */
export function inboundUnreadableRemedy(reason: string): string {
  if (reason === 'epoch_memberless') {
    return 'The hub\'s admin group has no members: a member who holds hubs:manage-members must grant an existing member a role carrying the admin permissions; a role manager\'s app then rotates the admin group (first_member), and sealing resumes.'
  }
  if (reason === 'epoch_unheld') {
    return 'A reader group\'s current key was lost in a restore from backup: a hub admin must open the app, which rotates the group (restore), and sealing resumes.'
  }
  return 'A hub admin must open the app so it creates the hub\'s reader groups.'
}

/**
 * This inbound message is already stored, or an identical delivery of it is.
 * Thrown inside the storing transaction, so the duplicate leaves nothing behind:
 * no conversation, no reopened thread, no count.
 */
export class DuplicateInboundError extends Error {
  constructor() {
    super('Inbound message is already stored')
    this.name = 'DuplicateInboundError'
  }
}

/** Claims a delivery on the transaction that stores its message; false when it was already taken. */
type ClaimDelivery = (tx: Pick<Database, 'insert' | 'transaction'>) => Promise<boolean>

/** Where an inbound message was stored. */
export interface StoredInbound {
  conversationId: string
  messageId: string
  isNew: boolean
  status: string
}

/**
 * The `external_id` an inbound message is stored under. That column is unique
 * across the deployment and a provider's own id need not be: Telegram numbers
 * messages per chat and Signal uses a millisecond timestamp, so two people's
 * messages can carry the same one. With the sender's per-hub hash in front, a
 * collision always means the same message, never somebody else's. For Telegram,
 * one sender's messages in two chats collide too, so the router has already put
 * the chat's hash in `externalId` (`IncomingMessage.chatIdentifier`).
 *
 * A message the provider gave no id has none here either: nothing can tell it
 * from another, so it is never taken for a duplicate.
 */
function inboundExternalId(contactHash: string, externalId: string): string | undefined {
  return externalId ? `${contactHash}:${externalId}` : undefined
}

/**
 * The `external_id` a message we sent is stored under. Telegram numbers messages
 * per chat, so its id alone names a different message in every chat. The chat is
 * the contact's, named by the same per-hub hash as their inbound ids — never by
 * the chat id, which is their Telegram user id. `out:` keeps a reply's id apart
 * from their inbound ones, which name a chat in that place.
 */
function sentExternalId(
  conversation: { channelType: string; contactIdentifierHash: string },
  externalId: string | undefined,
): string | undefined {
  return conversation.channelType === 'telegram' && externalId
    ? `${conversation.contactIdentifierHash}:out:${externalId}`
    : externalId
}

export interface ConversationFilters {
  hubId: string
  status?: ConversationStatus
  assignedTo?: string
  channelType?: MessagingChannelType | 'web'
  type?: 'report' | 'conversation'
  contactHash?: string
  authorPubkey?: string
  /**
   * Restrict the list to what one member may see without
   * `conversations:read-all`: their own conversations, plus the waiting queue
   * on the channels in `waitingChannels`. An empty `waitingChannels` means no
   * waiting conversation at all — never "every channel". Applied in the same
   * WHERE as every other filter, so `total` and the page agree.
   */
  visibleTo?: { pubkey: string; waitingChannels: readonly string[] }
  limit?: number
  offset?: number
}

export interface CreateConversationInput {
  hubId: string
  channelType?: MessagingChannelType | 'web'
  contactIdentifierHash?: string
  assignedTo?: string
  status?: ConversationStatus
  metadata?: Record<string, unknown>
}

export interface UpdateConversationInput {
  status?: ConversationStatus
  assignedTo?: string | null
  metadata?: Record<string, unknown>
}

/**
 * What a message stores, one shape per conversation type:
 *
 * - a thread (every messaging conversation) is format 2 (#2961 §2.7): either
 *   `sealed` by a client, to the thread's current generation or straight to
 *   its reader groups, or `plaintext` the server itself received or transmits (an inbound message, the carrier
 *   copy of a reply), sealed here inside the transaction that holds the
 *   thread's row — so a claim cannot land between the seal and the write;
 * - a report is format 1 (`message-key` envelopes) until reports are ported.
 *
 * A thread refuses format 1 and a report refuses format 2: there is one
 * writer per type.
 */
export type MessageContent =
  | { format: typeof CRYPTO_FORMAT_V2; sealed: SealedTier }
  | { format: typeof CRYPTO_FORMAT_V2; plaintext: string }
  | { format: typeof CRYPTO_FORMAT_V1; encryptedContent: string; readerEnvelopes: RecipientEnvelope[] }

export interface AddMessageInput {
  /** Required for a client-sealed message: its content AAD binds the id. */
  id?: string
  conversationId: string
  direction: 'inbound' | 'outbound'
  authorPubkey: string
  content: MessageContent
  hasAttachments?: boolean
  attachmentIds?: string[]
  externalId?: string
  status?: MessageDeliveryStatus
  failureReason?: SendFailure
}

export interface MessagePagination {
  limit?: number
  offset?: number
}

export interface CreateFileInput {
  id: string
  /** The path hub of the upload — the file's hub. */
  hubId: string
  /** The file's parent inside `hubId` (#2462). */
  owner: FileOwner
  uploadedBy: string
  recipientEnvelopes: FileKeyEnvelope[]
  encryptedMetadata: Array<{
    pubkey: string
    encryptedContent: string
    enc: string
    ct: string
  }>
  totalSize: number
  totalChunks: number
}

export interface ConversationStats {
  waiting: number
  active: number
  closed: number
  today: number
  total: number
}

export interface VolunteerLoadResult {
  pubkey: string
  load: number
  conversationIds: string[]
}

export interface ContactSummary {
  contactHash: string
  conversationCount: number
  reportCount: number
  firstSeen: Date
  lastSeen: Date
}

// Infer row types from the schema
type ConversationRow = typeof conversations.$inferSelect
type MessageRow = typeof messages.$inferSelect
type FileRow = typeof files.$inferSelect

// ---------------------------------------------------------------------------
// Wire serialization (#2118)
// ---------------------------------------------------------------------------
//
// A row is not a response. Postgres hands back `null` for every unset column
// and `Date` for timestamps; `conversationResponseSchema` and
// `messageResponseSchema` declare optional fields as ABSENT and timestamps as
// ISO strings. Returning the row let the server emit a shape its own schema
// rejects (`assignedTo: null` on every waiting conversation), so every
// conversation and message leaves the server through these two functions,
// whose return types ARE the schemas.

const CONVERSATION_STATUSES = ['active', 'waiting', 'closed'] as const satisfies readonly NonNullable<Conversation['status']>[]
const MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const satisfies readonly NonNullable<ConversationMessage['direction']>[]

function isOneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value)
}

/**
 * Stored metadata, as the schema declares it. Bun's SQL driver can hand a
 * jsonb object back as its JSON text (see `list`), so the string form is
 * parsed first.
 *
 * Every write path is bound to `conversationMetadataSchema`, but a row written
 * before it was (PATCH used to accept any record) may not satisfy it. Such a
 * row is served WITHOUT its metadata and logged as an error naming the row —
 * never thrown: one bad row must not take the whole list down for every
 * member of the hub, which is what a throw here would do.
 */
function metadataResponse(rowId: string, stored: unknown): ConversationMetadata | undefined {
  if (stored === null || stored === undefined) return undefined
  let value: unknown = stored
  if (typeof stored === 'string') {
    try {
      value = JSON.parse(stored)
    } catch {
      logger.error('Conversation metadata is not JSON — served without it', { conversationId: rowId })
      return undefined
    }
  }
  const parsed = conversationMetadataSchema.safeParse(value)
  if (parsed.success) return parsed.data
  logger.error('Conversation metadata does not satisfy conversationMetadataSchema — served without it', {
    conversationId: rowId,
    issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })),
  })
  return undefined
}

export function toConversationResponse(row: ConversationRow): Conversation {
  if (!isOneOf(CONVERSATION_STATUSES, row.status)) {
    throw new Error(`conversation ${row.id} has unknown status "${row.status}"`)
  }
  const metadata = metadataResponse(row.id, row.metadata)
  return {
    id: row.id,
    channelType: row.channelType,
    contactIdentifierHash: row.contactIdentifierHash,
    ...(row.assignedTo !== null && { assignedTo: row.assignedTo }),
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.lastMessageAt !== null && { lastMessageAt: row.lastMessageAt.toISOString() }),
    messageCount: row.messageCount,
    ...(metadata !== undefined && { metadata }),
  }
}

export function toMessageResponse(row: MessageRow): ConversationMessage {
  if (!isOneOf(MESSAGE_DIRECTIONS, row.direction)) {
    throw new Error(`message ${row.id} has unknown direction "${row.direction}"`)
  }
  if (row.cryptoFormat !== CRYPTO_FORMAT_V1 && row.cryptoFormat !== CRYPTO_FORMAT_V2) {
    throw new Error(`message ${row.id} has unknown crypto format "${row.cryptoFormat}"`)
  }
  return {
    id: row.id,
    conversationId: row.conversationId,
    direction: row.direction,
    ...(row.authorPubkey !== null && { authorPubkey: row.authorPubkey }),
    cryptoFormat: row.cryptoFormat,
    encryptedContent: row.encryptedContent,
    readerEnvelopes: row.readerEnvelopes as RecipientEnvelope[],
    headers: row.headers as SealedHeader[],
    createdAt: row.createdAt.toISOString(),
    ...(row.status !== null && { status: row.status }),
    ...(row.hasAttachments !== null && { hasAttachments: row.hasAttachments }),
    attachmentIds: row.attachmentIds,
    ...(row.deliveredAt !== null && { deliveredAt: row.deliveredAt.toISOString() }),
    ...(row.readAt !== null && { readAt: row.readAt.toISOString() }),
    ...(row.failureReason !== null && { failureReason: row.failureReason }),
    ...(row.retryCount !== null && { retryCount: row.retryCount }),
    ...(row.externalId !== null && { externalId: row.externalId }),
  }
}

/**
 * SQL: the row is a report. Drizzle's bun-sql driver can store a jsonb object
 * as its JSON text (`jsonb_typeof = 'string'`), so both encodings are read —
 * one predicate for every query that tells reports from threads.
 */
function isReportSql() {
  return sql`(COALESCE(
    ${conversations.metadata}->>'type',
    CASE WHEN jsonb_typeof(${conversations.metadata}) = 'string'
      THEN (${conversations.metadata} #>> '{}')::jsonb->>'type'
      ELSE NULL
    END
  ) IS NOT DISTINCT FROM 'report')`
}

/**
 * The stored metadata's `type`, read exactly as `isReportSql` reads it: the
 * `type` member alone, from either jsonb encoding. Nothing else in the object
 * is validated, so a row whose other metadata is malformed is classified the
 * same way here as by every SQL filter.
 */
function storedMetadataType(stored: unknown): unknown {
  let value: unknown = stored
  if (typeof stored === 'string') {
    try {
      value = JSON.parse(stored)
    } catch {
      return undefined
    }
  }
  return typeof value === 'object' && value !== null ? (value as { type?: unknown }).type : undefined
}

/**
 * Whether a conversation is a thread — every messaging conversation — rather
 * than a report, whose messages stay format 1 until reports are ported. The
 * same rule as `isReportSql`, so a row is never a report to one path and a
 * thread to the other.
 */
export function isThread(row: Pick<ConversationRow, 'id' | 'metadata'>): boolean {
  return storedMetadataType(row.metadata) !== 'report'
}

/**
 * A file row read through its hub. `hub_id` / `owner_kind` are nullable in the
 * database for one expand/contract release only (the previous release never
 * names them); a row read by hub has both by construction.
 */
export type HubFileRow = FileRow & { hubId: string; ownerKind: NonNullable<FileRow['ownerKind']> }

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class ConversationsService {
  constructor(
    protected db: Database,
    protected serverKek?: string,
    protected keys: GroupKeysService = new GroupKeysService(db),
  ) {}

  // --- Conversation CRUD ---

  /**
   * Create a conversation. A thread (anything but a report) is born with its
   * server-minted generation 1 (wire §2.7 rule 1), in the same transaction:
   * a thread nobody could read is never created.
   */
  async create(input: CreateConversationInput): Promise<ConversationRow> {
    return this.db.transaction(async (tx) => {
      await holdHubForKeyWrite(tx, input.hubId)
      const [row] = await tx
        .insert(conversations)
        .values({
          hubId: input.hubId,
          channelType: input.channelType ?? 'web',
          contactIdentifierHash: input.contactIdentifierHash ?? '',
          assignedTo: input.assignedTo,
          status: input.status ?? 'waiting',
          metadata: input.metadata ?? null,
          lastMessageAt: new Date(),
        })
        .returning()
      if (isThread(row)) {
        if (row.assignedTo) await this.assertAssigneeCanHoldThread(row, row.assignedTo, tx)
        await this.keys.mintGeneration1(tx, row.hubId, row.id, threadReadersFor(row.channelType, row.assignedTo))
      }
      return row
    })
  }

  // --- Thread keys (wire §2.7) ---

  /**
   * An assignee reads a claimed thread through their own user group (wire
   * §2.7), so a claim or transfer is refused, naming why, to someone who is not
   * a member of the hub, or whose user group's current epoch their devices
   * cannot have: not yet created, or from before they last left. Their app
   * makes it when they next open it.
   *
   * A channel with no responders group (Telegram) is sealed to `admins` alone
   * while it waits, so its opening messages are unreadable to anyone else: only
   * a member of `admins`, per the chain, may be assigned one. No thread there
   * is held by someone who cannot read it.
   *
   * Run it before the caller's transaction locks an existing conversation's row:
   * the chain is held still to commit, so a removal either is seen here or runs
   * afterwards and releases what this assignment wrote.
   */
  private async assertAssigneeCanHoldThread({ hubId, channelType }: Pick<ConversationRow, 'hubId' | 'channelType'>, assignee: string, db: Pick<Database, 'select' | 'execute'>): Promise<void> {
    await lockHubChainShared(db, hubId)
    // An erased account's user group stays on the chain, and its device kept
    // the secret: nothing may be sealed to it again. FOR SHARE, held by the
    // caller's transaction to commit: an assignment racing an erasure either
    // reads the status it commits, or is released by the erasure that waits.
    const [account] = await db.select({ status: users.status, active: users.active }).from(users).where(eq(users.pubkey, assignee)).for('share')
    // No row is not "fine": an erasure that deleted the account leaves none (#3672).
    if (!account || account.status === 'erased') {
      throw new ServiceError(409, 'The assignee\'s account has been erased', 'assignee_erased')
    }
    if (!account.active) {
      throw new ServiceError(409, 'The assignee\'s account is deactivated', 'assignee_deactivated')
    }
    const status = await this.keys.threadAssignee(hubId, assignee, db)
    if (status === 'not_member') {
      throw new ServiceError(409, 'The assignee is not a member of this hub', 'assignee_not_member')
    }
    if (status !== 'ready') {
      throw new ServiceError(409, 'The assignee has no current user group in this hub: they must open the app once before a conversation can be assigned to them', 'assignee_has_no_user_group')
    }
    if (!hasRespondersGroup(channelType) && !(await this.keys.adminMembers(hubId, db)).has(assignee)) {
      throw new ServiceError(409, 'Only an admin of this hub can read a conversation on this channel, so it can be assigned to nobody else', 'assignee_cannot_read_channel')
    }
  }

  /**
   * Which of `candidates` a `channelType` thread of `hubId` may be assigned to now: the same
   * rule {@link assertAssigneeCanHoldThread} refuses a claim by (a member whose
   * user group's current epoch their devices can have, not erased, and an admin
   * where only admins can read the channel), read
   * once for the whole roster. Auto-assignment picks only among these, so a
   * claim it makes is one the claim path accepts.
   */
  async threadHolders(hubId: string, channelType: string, candidates: readonly string[]): Promise<string[]> {
    if (candidates.length === 0) return []
    // A candidate with no user row is unavailable too: an account deleted by an erasure has none (#3672).
    const available = new Set(
      (await this.db.select({ pubkey: users.pubkey }).from(users)
        .where(and(inArray(users.pubkey, [...candidates]), ne(users.status, 'erased'), eq(users.active, true))))
        .map(r => r.pubkey),
    )
    const unavailable = new Set(candidates.filter(c => !available.has(c)))
    const statuses = await this.keys.threadAssignees(hubId, candidates.filter(c => !unavailable.has(c)))
    const ready = candidates.filter(c => statuses.get(c) === 'ready')
    if (hasRespondersGroup(channelType) || ready.length === 0) return ready
    const admins = await this.keys.adminMembers(hubId)
    return ready.filter(c => admins.has(c))
  }

  /** Every thread-key generation of a conversation, in order. */
  async threadGenerations(conversationId: string): Promise<ThreadGeneration[]> {
    return this.keys.generations(conversationId)
  }

  /**
   * Store a client-minted generation of a thread (rules 3, 4): sealed to
   * exactly the readers the conversation's current assignment names, at their
   * current epochs. The row lock holds the assignment still while it is
   * checked and written; a claim or transfer racing it makes one of the two
   * stale, and the next writer mints again.
   */
  async putThreadGeneration(conversationId: string, caller: string, generation: ThreadGeneration): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.holdConversationHub(tx, conversationId)
      const [conv] = await tx.select().from(conversations).where(eq(conversations.id, conversationId)).for('update')
      if (!conv) throw new ServiceError(404, 'Conversation not found')
      if (!isThread(conv)) throw new ServiceError(409, 'A report has no thread key')
      await this.keys.putGeneration(tx, conv.hubId, caller, conv.id, generation, threadReadersFor(conv.channelType, conv.assignedTo))
    })
  }

  async getById(id: string): Promise<ConversationRow> {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(eq(conversations.id, id))
      .limit(1)

    if (!row) throw new ServiceError(404, 'Conversation not found')
    return row
  }

  /**
   * The conversation `id`, only if it belongs to `hubId`.
   *
   * A conversation of another hub is reported exactly as a missing one — one
   * query, one error — so a hub-scoped route cannot be used to learn whether an
   * id exists in a hub the caller is not a member of (#2011). Hub-scoped
   * handlers fetch through here; `getById` is for callers that already hold
   * authority over every hub (webhooks, the cleanup jobs).
   */
  async getByIdForHub(id: string, hubId: string): Promise<ConversationRow> {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.hubId, hubId)))
      .limit(1)

    if (!row) throw new ServiceError(404, 'Conversation not found')
    return row
  }

  async list(filters: ConversationFilters): Promise<{ conversations: ConversationRow[]; total: number }> {
    const conditions = [eq(conversations.hubId, filters.hubId)]

    if (filters.status) {
      conditions.push(eq(conversations.status, filters.status))
    }
    if (filters.assignedTo) {
      conditions.push(eq(conversations.assignedTo, filters.assignedTo))
    }
    if (filters.channelType) {
      conditions.push(eq(conversations.channelType, filters.channelType))
    }
    if (filters.contactHash) {
      conditions.push(eq(conversations.contactIdentifierHash, filters.contactHash))
    }
    if (filters.authorPubkey) {
      conditions.push(eq(conversations.contactIdentifierHash, filters.authorPubkey))
    }
    if (filters.visibleTo) {
      const own = eq(conversations.assignedTo, filters.visibleTo.pubkey)
      const { waitingChannels } = filters.visibleTo
      conditions.push(
        waitingChannels.length === 0
          ? own
          : or(own, and(eq(conversations.status, 'waiting'), inArray(conversations.channelType, [...waitingChannels])))!,
      )
    }

    // Filter by type using metadata JSONB.
    // Drizzle bun-sql double-serializes JSONB objects in insert .values(), storing
    // them as JSON strings instead of JSONB objects (jsonb_typeof = 'string').
    // Use a helper that handles both forms: try ->>'type' first (proper JSONB),
    // then fall back to parsing the string value (double-serialized).
    if (filters.type === 'report') {
      conditions.push(isReportSql())
    } else {
      // `type: 'conversation'` and the default both exclude reports
      conditions.push(sql`NOT ${isReportSql()}`)
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined

    const limit = filters.limit ?? 50
    const offset = filters.offset ?? 0

    const [rows, [totalRow]] = await Promise.all([
      this.db
        .select()
        .from(conversations)
        .where(where)
        .orderBy(desc(conversations.lastMessageAt))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(conversations)
        .where(where),
    ])

    return { conversations: rows, total: totalRow.count }
  }

  async update(id: string, input: UpdateConversationInput): Promise<ConversationRow> {
    const current = await this.getById(id) // throws 404 if not found
    // A conversation's type is fixed when it is created: a thread made a
    // "report" would take format-1 writes to readers its author names, and the
    // thread key's reader rule would no longer apply to it.
    if (input.metadata?.type !== undefined) {
      throw new ServiceError(400, 'A conversation\'s type is fixed at creation', 'conversation_type_immutable')
    }
    const updates: Record<string, unknown> = {
      updatedAt: new Date(),
    }
    if (input.status !== undefined) updates.status = input.status
    if (input.assignedTo !== undefined) updates.assignedTo = input.assignedTo
    // Handing a WAITING conversation to someone ends the wait, exactly as their own claim
    // does (`claim` below). Left `waiting`, it was assigned yet absent from the assignee's
    // Active list, and still offered to everyone else as unclaimed (#1705). An explicit
    // status wins: "return to queue" sends `status: 'waiting'` itself.
    if (input.status === undefined && input.assignedTo && current.status === 'waiting') {
      updates.status = 'active'
    }
    if (input.metadata) {
      // Encoded by the column, never JSON.stringify'd — see the comment on
      // HubSettingsService.updateHubSettings for both halves of why.
      updates.metadata = sql`COALESCE(${conversations.metadata}, '{}'::jsonb) || ${conversations.metadata.mapToDriverValue(input.metadata)}::jsonb`
    }

    const [row] = await this.db.transaction(async (tx) => {
      // Whenever an assignee is named, even the one `current` shows: that row
      // was read outside this transaction and an erasure may have released it.
      if (input.assignedTo && isThread(current)) {
        await this.assertAssigneeCanHoldThread(current, input.assignedTo, tx)
      }
      return tx
        .update(conversations)
        .set(updates)
        .where(eq(conversations.id, id))
        .returning()
    })

    if (!row) throw new ServiceError(404, 'Conversation not found')
    return row
  }

  async delete(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const result = await tx
        .delete(conversations)
        .where(eq(conversations.id, id))
        .returning({ id: conversations.id })

      if (result.length === 0) throw new ServiceError(404, 'Conversation not found')
      // No key outlives its thread: the generations go with the conversation.
      await tx.delete(threadKeyGenerations).where(eq(threadKeyGenerations.threadId, id))
    })
  }

  // --- Claim (assign to volunteer) ---

  /**
   * Atomic claim (#1144). The previous implementation read the conversation,
   * checked `status !== 'waiting'` in JS, then did an UNCONDITIONAL UPDATE —
   * two concurrent claimants (two volunteers clicking "claim", or manual
   * claim racing auto-assign) both passed the check and both got a 200; the
   * later writer's UPDATE won and silently displaced the earlier volunteer
   * mid-reply. The `AND status = 'waiting'` predicate on the UPDATE itself
   * is what actually serialises this: Postgres's row lock means only one
   * concurrent claimant's UPDATE can match it, and the loser gets zero rows
   * back and a 409 instead of a false 200.
   */
  async claim(id: string, pubkey: string): Promise<ConversationRow> {
    const target = await this.getById(id)
    const [row] = await this.db.transaction(async (tx) => {
      if (isThread(target)) await this.assertAssigneeCanHoldThread(target, pubkey, tx)
      return tx
        .update(conversations)
        .set({
          assignedTo: pubkey,
          status: 'active',
          updatedAt: new Date(),
        })
        .where(and(eq(conversations.id, id), eq(conversations.status, 'waiting')))
        .returning()
    })

    if (!row) {
      // Distinguish "doesn't exist" (404) from "already claimed" (409) by
      // re-reading — this read is informational only, not a race guard.
      await this.getById(id)
      throw new ServiceError(409, 'Conversation is not in waiting state')
    }

    return row
  }

  /**
   * {@link holdHubForKeyWrite} for the hub a conversation belongs to, taken
   * before the transaction locks the conversation's row (a conversation never
   * changes hub). A missing conversation is left to the caller's 404.
   */
  private async holdConversationHub(tx: Pick<Database, 'select' | 'execute'>, conversationId: string): Promise<void> {
    const [scope] = await tx.select({ hubId: conversations.hubId }).from(conversations).where(eq(conversations.id, conversationId))
    if (scope) await holdHubForKeyWrite(tx, scope.hubId)
  }

  // --- Report assignee re-wrap (format 1; PROTOCOL.md §2.4.1) ---
  //
  // Report messages are format 1 until reports are ported: each content key is
  // wrapped for the readers known when it was written (the reporter and the
  // hub's admins), and the server holds nothing that opens it. So assigning a
  // report cannot by itself make its history readable by the assignee. A client
  // that CAN open the messages — an admin's — re-wraps each content key for the
  // assignee's devices on its own machine and appends the envelopes here.
  // Conversation threads are format 2 and are never re-wrapped (§2.7): these
  // methods refuse anything that is not a report, and touch only format-1 rows.

  /** Most messages a single gap listing returns; the client loops until empty. */
  static readonly ASSIGNEE_GAP_PAGE = 200

  /** The report `id` in `hubId`, refused as missing when it is not a report. */
  private async getReportRowForHub(
    q: Pick<Database, 'select'>,
    id: string,
    hubId: string,
    lock: boolean,
  ): Promise<ConversationRow> {
    const query = q
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.hubId, hubId), isReportSql()))
    const [row] = lock ? await query.for('update') : await query
    if (!row) throw new ServiceError(404, 'Report not found')
    return row
  }

  /**
   * Refuse to seal a report's content to an assignee the report routes would
   * not serve it to: someone who can act in the report's hub (active, not
   * erased or being erased, signing key unrevoked) and whose roles there grant
   * `reports:read-assigned` or `reports:read-all`. The assign route does not
   * judge this, so the boundary is here, where content keys would be sealed.
   */
  private async assertAssigneeMayReadReport(q: Pick<Database, 'select' | 'execute'>, hubId: string, assignee: string): Promise<void> {
    for (const permission of ['reports:read-assigned', 'reports:read-all']) {
      if ((await listHolderPubkeys(q, hubId, [permission])).includes(assignee)) return
    }
    throw new ServiceError(409, 'The report\'s assignee cannot read reports in this hub; nothing is re-wrapped to them')
  }

  /**
   * The X25519 device keys `caller` has registered. The re-wrapper must be a
   * reader of every message it submits envelopes for: a holder of the route's
   * permissions who is not one has no content key, and could only submit
   * envelopes that open nothing — and, first write winning, keep them there.
   */
  private async callerDeviceKeys(q: Pick<Database, 'select'>, caller: string): Promise<Set<string>> {
    const rows = await q
      .select({ x25519Pubkey: devices.x25519Pubkey })
      .from(devices)
      .where(and(eq(devices.pubkey, caller), isNotNull(devices.x25519Pubkey)))
    return new Set(rows.flatMap((r) => (r.x25519Pubkey ? [r.x25519Pubkey] : [])))
  }

  /**
   * The assignee's X25519 device keys, each with the facts the re-wrap gate
   * needs: when the key last took its current value, and whether a device
   * verification covers it as it stands (#2143, PROTOCOL.md §2.4.1 "Trust").
   *
   * "Confirmed" means a `device_verifications` row for that device, recorded
   * by the key's owner or by an admin of the report's hub (operator decision
   * A13), at or after the moment the key took its current value and against
   * the device's current signing key. A verification that predates a key
   * overwrite says nothing about the new key, so it does not count.
   *
   * Two devices carrying the same key collapse to one entry, judged by the
   * stricter of the two: the newer `keySetAt`, and confirmed only if both are.
   */
  private async loadAssigneeRecipients(
    assignedTo: string,
    hubId: string,
    /** The transaction to read in when the caller holds one — never the root pool from inside it (#1208). */
    q: Pick<Database, 'select' | 'execute'> = this.db,
  ): Promise<AssigneeRecipientState[]> {
    const rows = await q
      .select({
        id: devices.id,
        ed25519Pubkey: devices.ed25519Pubkey,
        x25519Pubkey: devices.x25519Pubkey,
        x25519SetAt: devices.x25519SetAt,
      })
      .from(devices)
      .where(and(eq(devices.pubkey, assignedTo), isNotNull(devices.x25519Pubkey)))
    if (rows.length === 0) return []

    const verifiers = new Set<string>([assignedTo, ...await listAdminPubkeys(q, hubId)])
    const verifications = await q
      .select({
        targetDeviceId: deviceVerifications.targetDeviceId,
        targetPubkey: deviceVerifications.targetPubkey,
        verifierPubkey: deviceVerifications.verifierPubkey,
        verifiedAt: deviceVerifications.verifiedAt,
      })
      .from(deviceVerifications)
      .where(inArray(deviceVerifications.targetDeviceId, rows.map((r) => r.id)))

    const byKey = new Map<HpkeRecipientPubkey, { keySetAt: Date; confirmed: boolean }>()
    for (const row of rows) {
      const pubkey = hpkeRecipientPubkey(row.x25519Pubkey)
      if (!pubkey) continue
      const confirmed =
        row.ed25519Pubkey !== null &&
        verifications.some(
          (v) =>
            v.targetDeviceId === row.id &&
            v.targetPubkey === row.ed25519Pubkey &&
            verifiers.has(v.verifierPubkey) &&
            v.verifiedAt.getTime() >= row.x25519SetAt.getTime(),
        )
      const seen = byKey.get(pubkey)
      byKey.set(
        pubkey,
        seen
          ? {
              keySetAt: seen.keySetAt.getTime() >= row.x25519SetAt.getTime() ? seen.keySetAt : row.x25519SetAt,
              confirmed: seen.confirmed && confirmed,
            }
          : { keySetAt: row.x25519SetAt, confirmed },
      )
    }
    return [...byKey].map(([pubkey, { keySetAt, confirmed }]) => ({
      pubkey,
      keySetAt: keySetAt.toISOString(),
      confirmed,
    }))
  }

  /**
   * Format-1 messages in the report that lack an envelope for at least one of
   * the current assignee's registered device keys AND may be re-wrapped to it,
   * oldest first, plus the assignee's device keys with the gate's inputs.
   *
   * A key set after a message was written, and not confirmed, is not a gap for
   * that message (`mayRewrapHistoryTo`; #2143). It is still listed in the
   * message's `missingRecipients` when the message has some other permitted
   * gap, so the re-wrapping client sees it and applies the gate itself. A
   * message whose every missing key is withheld is left out of the page
   * entirely: oldest-first paging would otherwise fill with messages the client
   * must skip, and never reach the newer ones it may re-wrap.
   *
   * Messages with NO envelopes are excluded: no client holds a key that could
   * re-wrap them.
   */
  async listReportAssigneeEnvelopeGaps(reportId: string, hubId: string): Promise<AssigneeEnvelopeGaps> {
    const report = await this.getReportRowForHub(this.db, reportId, hubId, false)
    if (!report.assignedTo) return { assignedTo: null, recipients: [], messages: [] }
    await this.assertAssigneeMayReadReport(this.db, hubId, report.assignedTo)

    const recipients = await this.loadAssigneeRecipients(report.assignedTo, report.hubId)
    if (recipients.length === 0) return { assignedTo: report.assignedTo, recipients, messages: [] }

    const rows = await this.db
      .select({ id: messages.id, createdAt: messages.createdAt, readerEnvelopes: messages.readerEnvelopes })
      .from(messages)
      .where(and(eq(messages.conversationId, reportId), eq(messages.cryptoFormat, CRYPTO_FORMAT_V1)))
      .orderBy(messages.createdAt, messages.id)

    const gaps: AssigneeEnvelopeGaps['messages'] = []
    for (const row of rows) {
      const readerEnvelopes = row.readerEnvelopes as RecipientEnvelope[]
      if (readerEnvelopes.length === 0) continue
      const present = new Set(readerEnvelopes.map((e) => e.pubkey))
      const missing = recipients.filter((r) => !present.has(r.pubkey))
      if (!missing.some((r) => mayRewrapHistoryTo(r, row.createdAt))) continue
      gaps.push({
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        readerEnvelopes,
        missingRecipients: missing.map((r) => r.pubkey),
      })
      if (gaps.length >= ConversationsService.ASSIGNEE_GAP_PAGE) break
    }

    return { assignedTo: report.assignedTo, recipients, messages: gaps }
  }

  /**
   * Append client-produced envelopes that make a report's existing format-1
   * messages readable by its current assignee. Append-only: an envelope whose
   * recipient already has one on that message is ignored, and no existing
   * reader is ever replaced or dropped.
   *
   * Every envelope must name one of the CURRENT assignee's registered X25519
   * device keys, and must not name a key set after its message was written
   * unless that key is confirmed (#2143). The client already withholds those
   * (`mayRewrapHistoryTo`); refusing them here too is defence in depth against
   * a session that submits envelopes directly, and it is no more than that:
   * the timestamps and confirmations are the server's own claims. The report
   * row is locked for the duration, so a reassignment cannot land between the
   * recipient check and the write and leave the previous assignee holding
   * envelopes on messages they no longer own. Rejecting the whole batch on one
   * bad entry is deliberate: a partial write would leave the client unable to
   * tell which half landed.
   *
   * First write wins, on purpose. The server cannot open an envelope, so it
   * cannot tell a correct re-wrap from a wrong one; letting a later submission
   * replace an earlier one would let any holder of this authority overwrite a
   * working envelope with garbage. A wrong envelope therefore stays wrong for
   * that device key; the recovery is a new device key, which reopens the gap.
   * Only a reader of a message may submit for it (`callerDeviceKeys`), and the
   * assignee must be someone the report routes serve the report to.
   */
  async addReportAssigneeEnvelopes(
    reportId: string,
    hubId: string,
    /** The submitting user: they must hold an envelope on every message named. */
    caller: string,
    entries: ReadonlyArray<{ messageId: string; envelope: RecipientEnvelope }>,
  ): Promise<{ added: number; assignedTo: string }> {
    return this.db.transaction(async (tx) => {
      await holdHubForKeyWrite(tx, hubId)
      const report = await this.getReportRowForHub(tx, reportId, hubId, true)
      if (!report.assignedTo) throw new ServiceError(409, 'Report has no assignee')
      const assignedTo = report.assignedTo
      await this.assertAssigneeMayReadReport(tx, hubId, assignedTo)

      const recipients = new Map(
        (await this.loadAssigneeRecipients(assignedTo, hubId, tx)).map((r) => [r.pubkey as string, r]),
      )
      for (const { envelope } of entries) {
        if (!recipients.has(envelope.pubkey)) {
          throw new ServiceError(400, 'Envelope recipient is not a registered device key of the report assignee')
        }
      }

      const messageIds = [...new Set(entries.map((e) => e.messageId))]
      const rows = await tx
        .select({
          id: messages.id,
          createdAt: messages.createdAt,
          readerEnvelopes: messages.readerEnvelopes,
          cryptoFormat: messages.cryptoFormat,
        })
        .from(messages)
        .where(and(eq(messages.conversationId, reportId), inArray(messages.id, messageIds)))
        .for('update')
      if (rows.length !== messageIds.length) {
        throw new ServiceError(404, 'Message not found in report')
      }

      const createdAtById = new Map(rows.map((r) => [r.id, r.createdAt]))
      for (const { messageId, envelope } of entries) {
        const recipient = recipients.get(envelope.pubkey)
        const createdAt = createdAtById.get(messageId)
        // Both lookups succeed here — membership and message existence were
        // checked above — and a miss would mean the gate cannot be evaluated,
        // which refuses rather than writes.
        if (!recipient || !createdAt || !mayRewrapHistoryTo(recipient, createdAt)) {
          throw new ServiceError(
            400,
            `Envelope recipient key was set after message ${messageId} was written and has not been confirmed`,
          )
        }
      }

      const byId = new Map(rows.map((r) => [r.id, [...(r.readerEnvelopes as RecipientEnvelope[])]]))
      const callerKeys = await this.callerDeviceKeys(tx, caller)
      for (const row of rows) {
        if (!byId.get(row.id)!.some((e) => callerKeys.has(e.pubkey))) {
          throw new ServiceError(403, `Message ${row.id}: the submitter is not one of its readers, so holds no content key to re-wrap`)
        }
        if (row.cryptoFormat !== CRYPTO_FORMAT_V1) {
          throw new ServiceError(409, `Message ${row.id} is not format 1; a format-2 record is never re-wrapped`, 'format_mismatch')
        }
        if (byId.get(row.id)!.length === 0) {
          throw new ServiceError(409, `Message ${row.id} has no readers; there is no content key to re-wrap`)
        }
      }

      const changed = new Set<string>()
      let added = 0
      for (const { messageId, envelope } of entries) {
        const envelopes = byId.get(messageId)!
        if (envelopes.some((e) => e.pubkey === envelope.pubkey)) continue
        envelopes.push({ pubkey: envelope.pubkey, enc: envelope.enc, ct: envelope.ct })
        changed.add(messageId)
        added++
      }

      for (const id of changed) {
        await tx
          .update(messages)
          .set({ readerEnvelopes: byId.get(id)! })
          .where(and(eq(messages.id, id), eq(messages.conversationId, reportId)))
      }

      return { added, assignedTo }
    })
  }

  // --- Messages ---

  async addMessage(input: AddMessageInput): Promise<MessageRow> {
    const attachmentIds = [...new Set(input.attachmentIds ?? [])]

    // Atomic pair (#1144): the increment itself (`messageCount + 1`) is
    // SQL-atomic, but the insert-then-update pair was not — a failure
    // between the two statements left messageCount permanently drifted
    // from the actual row count. Wrapping both in one transaction makes
    // the pair all-or-nothing. The conversation row is locked first, so the
    // readers a format-2 message is checked or sealed against are the ones
    // its thread has when it is written.
    const [msg] = await this.db.transaction(async (tx) => {
      await this.holdConversationHub(tx, input.conversationId)
      const [conversation] = await tx.select().from(conversations).where(eq(conversations.id, input.conversationId)).for('update')
      if (!conversation) throw new ServiceError(404, 'Conversation not found')
      const id = input.id ?? crypto.randomUUID()
      const stored = await this.messageColumns(tx, conversation, id, input.content, input.direction)
      const [inserted] = await tx
        .insert(messages)
        .values({
          id,
          conversationId: input.conversationId,
          direction: input.direction,
          authorPubkey: input.authorPubkey,
          ...stored,
          hasAttachments: input.hasAttachments ?? false,
          attachmentIds,
          externalId: input.direction === 'outbound' ? sentExternalId(conversation, input.externalId) : input.externalId,
          status: input.direction === 'outbound' ? (input.status ?? 'pending') : (input.status ?? 'sent'),
          failureReason: input.failureReason,
        })
        .returning()

      // Attach the files the message names (#3004). Each must be a finished
      // upload to THIS conversation that no other message has taken: the claim
      // is one conditional UPDATE, so a file of another conversation or hub, an
      // unfinished or already-attached one, and a made-up id all match nothing —
      // and the count mismatch rolls the message back with them.
      if (attachmentIds.length > 0) {
        const attached = await tx
          .update(files)
          .set({ messageId: inserted.id })
          .where(and(
            inArray(files.id, attachmentIds),
            eq(files.ownerKind, 'conversation'),
            eq(files.conversationId, input.conversationId),
            eq(files.hubId, conversation.hubId),
            eq(files.status, 'complete'),
            isNull(files.messageId),
          ))
          .returning({ id: files.id })
        if (attached.length !== attachmentIds.length) {
          throw new ServiceError(400, 'Every attachment must be a completed file of this conversation that is not already attached to a message')
        }
      }

      // Update conversation timestamps and count
      await tx
        .update(conversations)
        .set({
          lastMessageAt: new Date(),
          updatedAt: new Date(),
          messageCount: sql`${conversations.messageCount} + 1`,
        })
        .where(eq(conversations.id, input.conversationId))

      return [inserted]
    })

    return msg
  }

  /**
   * Refuse, before anything is sent or written, content `addMessage` would
   * refuse: the outbound route checks here before the carrier sees the reply.
   */
  async checkMessageContent(conversationId: string, id: string, content: MessageContent): Promise<void> {
    const conversation = await this.getById(conversationId)
    await this.messageColumns(this.db, conversation, id, content, 'outbound')
  }

  /**
   * The stored columns of one message, by its conversation's type. A thread's
   * content is format 2: a client's seal must reach exactly the thread's
   * readers (through a fresh generation, or straight to the groups), and
   * server-held plaintext is sealed here, to the fresh generation or the
   * groups ({@link GroupKeysService.sealToThread}). A report's is format 1.
   *
   * While a reader group awaits a removal rotation, a user's message is
   * refused (`rotation_pending`) only on a thread no carrier transmits: a
   * reply the carrier sends the caller is sealed to the current epoch and
   * stored, exactly like the caller's inbound message ({@link carrierTransmits}).
   */
  private async messageColumns(
    tx: Pick<Database, 'select'>,
    conversation: ConversationRow,
    id: string,
    content: MessageContent,
    direction: 'inbound' | 'outbound',
  ): Promise<{ cryptoFormat: number; encryptedContent: string; readerEnvelopes: RecipientEnvelope[]; headers: SealedHeader[] }> {
    if (!isThread(conversation)) {
      if (content.format !== CRYPTO_FORMAT_V1) throw new ServiceError(400, 'A report\'s messages are format 1 until reports are ported', 'format_mismatch')
      return { cryptoFormat: CRYPTO_FORMAT_V1, encryptedContent: content.encryptedContent, readerEnvelopes: content.readerEnvelopes, headers: [] }
    }
    if (content.format !== CRYPTO_FORMAT_V2) throw new ServiceError(400, 'A conversation\'s messages are sealed to its thread key (format 2)', 'format_mismatch')
    const readers = threadReadersFor(conversation.channelType, conversation.assignedTo)
    const doc = messageDocRef(conversation.hubId, conversation.id, id)
    const pending = { refusePending: direction === 'outbound' && !carrierTransmits(conversation.channelType) }
    let sealed: SealedTier
    if ('sealed' in content) {
      sealed = content.sealed
      if (sealed.headers.every(h => h.hk === 1)) {
        await this.keys.assertUserSealedToGroups(conversation.hubId, sealed.headers, readers, tx, pending)
      } else {
        await this.keys.assertSealedToFreshThread(conversation.hubId, conversation.id, sealed, readers, tx, pending)
      }
    } else {
      const plaintext = new TextEncoder().encode(content.plaintext)
      try {
        sealed = await this.keys.sealToThread(conversation.hubId, conversation.id, doc, plaintext, readers, tx, pending, direction === 'inbound')
      } finally {
        plaintext.fill(0)
      }
    }
    return { cryptoFormat: CRYPTO_FORMAT_V2, encryptedContent: sealed.blob, readerEnvelopes: [], headers: sealed.headers }
  }

  async listMessages(
    conversationId: string,
    pagination: MessagePagination = {},
  ): Promise<{ messages: MessageRow[]; total: number }> {
    const limit = pagination.limit ?? 50
    const offset = pagination.offset ?? 0

    const [rows, [totalRow]] = await Promise.all([
      this.db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(desc(messages.createdAt))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(messages)
        .where(eq(messages.conversationId, conversationId)),
    ])

    return { messages: rows, total: totalRow.count }
  }

  /**
   * Record a delivery receipt for a message we sent, found by the provider's id
   * wherever it is. Returns the hub of the message's conversation (`hubId`), which
   * is whose the receipt is: never the hub the receipt was delivered for, which a
   * channel moved since may have changed (#3954).
   */
  async updateMessageStatus(
    update: MessageStatusUpdate,
  ): Promise<{ conversationId: string; messageId: string; status: string; hubId: string } | { found: false }> {
    // Status rank, used to guard against moving status backwards.
    const statusOrder: Record<string, number> = {
      pending: 0,
      sent: 1,
      delivered: 2,
      read: 3,
      failed: 3,
    }
    const newOrder = statusOrder[update.status]

    const updateFields: Record<string, unknown> = {
      status: update.status,
    }

    if (update.status === 'delivered') {
      updateFields.deliveredAt = new Date(update.timestamp)
    } else if (update.status === 'read') {
      updateFields.readAt = new Date(update.timestamp)
      // Backfill from the row's CURRENT value via COALESCE, not a value
      // read earlier in JS — only fills deliveredAt in if it's still unset.
      updateFields.deliveredAt = sql`COALESCE(${messages.deliveredAt}, ${new Date(update.timestamp)})`
    } else if (update.status === 'failed') {
      updateFields.failureReason = update.failureReason
    }

    // Atomic status-advance guard (#1144). The previous implementation
    // read the message, computed `newOrder <= currentOrder` in JS, then
    // did an UNCONDITIONAL UPDATE. Two delivery-receipt callbacks
    // (`delivered` and `read`) racing on the same message both read
    // `status = 'sent'`, both pass the check, and whichever UPDATE commits
    // last wins — so a message can end up at `delivered` after it was
    // already `read`. The CASE expression below is evaluated against the
    // row this UPDATE just locked, so the loser of the race affects zero
    // rows instead of regressing the status.
    const rankGuard = update.status === 'failed'
      ? sql`true`
      : sql`(CASE ${messages.status}
          WHEN 'pending' THEN 0
          WHEN 'sent' THEN 1
          WHEN 'delivered' THEN 2
          WHEN 'read' THEN 3
          WHEN 'failed' THEN 3
          ELSE 0
        END) < ${newOrder}`

    const [row] = await this.db
      .update(messages)
      .set(updateFields)
      .where(and(eq(messages.externalId, update.externalId), rankGuard))
      .returning()

    // Either the message doesn't exist, or the status didn't advance.
    // Both need the current row to answer correctly.
    const [current] = row
      ? [{ conversationId: row.conversationId, messageId: row.id, status: row.status ?? update.status }]
      : await this.db
        .select({ conversationId: messages.conversationId, messageId: messages.id, status: messages.status })
        .from(messages)
        .where(eq(messages.externalId, update.externalId))
        .limit(1)
    if (!current) return { found: false }

    const [conversation] = await this.db
      .select({ hubId: conversations.hubId })
      .from(conversations)
      .where(eq(conversations.id, current.conversationId))
      .limit(1)
    if (!conversation) return { found: false }
    return { ...current, status: current.status ?? 'pending', hubId: conversation.hubId }
  }

  // --- External ID lookup ---

  async getByExternalId(
    externalId: string,
  ): Promise<{ conversationId: string; messageId: string } | null> {
    const [msg] = await this.db
      .select({
        conversationId: messages.conversationId,
        messageId: messages.id,
      })
      .from(messages)
      .where(eq(messages.externalId, externalId))
      .limit(1)

    return msg ?? null
  }

  // --- Inbound message processing ---

  /**
   * Store an inbound message, all or nothing: the conversation it opens or
   * reopens, the reply address, the message and the count commit together.
   *
   * Throws {@link DuplicateInboundError} when the message is already stored.
   */
  async handleIncoming(
    incoming: IncomingMessage,
    /**
     * The thread identity of `incoming.senderIdentifier`: `messagingContactHash`,
     * computed once by the caller (the messaging router, or the dev simulation)
     * with the same hub id passed below. No adapter hashes, so a message can
     * never be filed under a hash its own hub's key did not produce.
     */
    contactHash: string,
    /** The hub the delivery was bound to; the router refuses a message that names none (#2395). */
    hubId: string,
    /**
     * Claims the delivery's replay slot; false means it was already taken. Runs in
     * the storing transaction, so the slot is held exactly when the message is
     * stored: a failure or a crash between the two cannot lose the message (#3938).
     * A refusal for want of a reader rolls it back too.
     */
    claimDelivery?: ClaimDelivery,
  ): Promise<StoredInbound> {
    if (!this.serverKek) {
      throw new ServiceError(500, 'Server KEK not configured')
    }
    try {
      return await this.receiveIncoming(incoming, contactHash, hubId, this.serverKek, claimDelivery)
    } catch (err) {
      // Nothing was written: the thread, its generation 1, the contact
      // identifier and the message share one transaction. See
      // `InboundUnreadableError`.
      if (err instanceof V2RejectedError) throw new InboundUnreadableError(hubId, err.reason)
      if (err instanceof ServiceError && (err.code === 'no_hub_chain' || err.code === 'hub_shredded')) throw new InboundUnreadableError(hubId, err.code)
      throw err
    }
  }

  /** Has this inbound message already been stored for this sender? */
  async isIncomingStored(contactHash: string, externalId: string, db: Pick<Database, 'select'> = this.db): Promise<boolean> {
    const stored = inboundExternalId(contactHash, externalId)
    if (stored === undefined) return false
    const rows = await db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.externalId, stored))
      .limit(1)
    return rows.length > 0
  }

  private async receiveIncoming(
    incoming: IncomingMessage,
    contactHash: string,
    hubId: string,
    serverKek: string,
    claimDelivery?: ClaimDelivery,
  ): Promise<StoredInbound> {
    return this.db.transaction(async (tx) => {
      // A message's headers and envelopes are what a hub shred clears: held
      // before any row lock, so a message racing a shred lands before it or is
      // refused (`hub_shredded`).
      await holdHubForKeyWrite(tx, hubId)
      if (claimDelivery && !(await claimDelivery(tx))) throw new DuplicateInboundError()
      // Two first messages from one sender would otherwise each open a conversation.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inbound:${hubId}:${incoming.channelType}:${contactHash}`}))`)
      if (await this.isIncomingStored(contactHash, incoming.externalId, tx)) throw new DuplicateInboundError()
      // Find this sender's existing conversation on this channel, in this
      // hub, and hold its row: the readers the message is sealed to are the
      // thread's readers at the moment it is written.
      const [existingConv] = await tx
        .select()
        .from(conversations)
        .where(and(
          eq(conversations.hubId, hubId),
          eq(conversations.channelType, incoming.channelType),
          eq(conversations.contactIdentifierHash, contactHash),
          sql`${conversations.status} IN ('active', 'waiting', 'closed')`,
          // A report is never a carrier thread: inbound content is never filed in one.
          sql`NOT ${isReportSql()}`,
        ))
        .orderBy(desc(conversations.updatedAt))
        .limit(1)
        .for('update')

      let conv: ConversationRow
      let isNew = false

      if (existingConv) {
        conv = existingConv
        // Reopen closed conversations when a new message arrives
        if (conv.status === 'closed') {
          const [updated] = await tx
            .update(conversations)
            .set({ status: 'waiting', updatedAt: new Date(), lastMessageAt: new Date() })
            .where(eq(conversations.id, conv.id))
            .returning()
          conv = updated
        }
      } else {
        // A new thread, born with its server-minted generation 1 (wire §2.7
        // rule 1): sealed to the channel's responders and `admins`.
        const [created] = await tx
          .insert(conversations)
          .values({
            hubId,
            channelType: incoming.channelType,
            contactIdentifierHash: contactHash,
            status: 'waiting',
            lastMessageAt: new Date(),
          })
          .returning()
        conv = created
        isNew = true
        await this.keys.mintGeneration1(tx, hubId, conv.id, threadReadersFor(conv.channelType, conv.assignedTo))

        // Store encrypted contact identifier for outbound sends
        await tx.insert(contactIdentifiers).values({
          conversationId: conv.id,
          encryptedIdentifier: sealConversationContact(incoming.senderIdentifier, conv.id, serverKek),
        })
      }

      // Sealed by the server to the thread's readers (the fresh generation,
      // or the groups themselves while it is stale), then the plaintext is
      // discarded. The server holds no secret that opens what it wrote.
      const id = crypto.randomUUID()
      const stored = await this.messageColumns(tx, conv, id, { format: CRYPTO_FORMAT_V2, plaintext: incoming.body ?? '' }, 'inbound')
      const [msg] = await tx
        .insert(messages)
        .values({
          id,
          conversationId: conv.id,
          direction: 'inbound',
          authorPubkey: 'system:inbound',
          ...stored,
          hasAttachments: !!(incoming.mediaUrls && incoming.mediaUrls.length > 0),
          attachmentIds: [],
          externalId: inboundExternalId(contactHash, incoming.externalId),
          status: 'sent',
        })
        .returning()
      await tx
        .update(conversations)
        .set({ lastMessageAt: new Date(), updatedAt: new Date(), messageCount: sql`${conversations.messageCount} + 1` })
        .where(eq(conversations.id, conv.id))

      return {
        conversationId: conv.id,
        messageId: msg.id,
        isNew,
        status: conv.status,
      }
    })
  }

  // --- Contact identifier ---

  async setContactIdentifier(conversationId: string, encrypted: string): Promise<void> {
    await this.db
      .insert(contactIdentifiers)
      .values({
        conversationId,
        encryptedIdentifier: encrypted,
      })
      .onConflictDoUpdate({
        target: contactIdentifiers.conversationId,
        set: { encryptedIdentifier: encrypted },
      })
  }

  async getContactIdentifier(conversationId: string): Promise<string> {
    if (!this.serverKek) {
      throw new ServiceError(500, 'Server KEK not configured')
    }

    const [row] = await this.db
      .select()
      .from(contactIdentifiers)
      .where(eq(contactIdentifiers.conversationId, conversationId))
      .limit(1)

    if (!row) throw new ServiceError(404, 'No contact identifier stored')

    const identifier = openConversationContact(row.encryptedIdentifier, conversationId, this.serverKek)

    return identifier
  }

  // --- File management ---

  /**
   * Record a new upload. The owner must exist inside `input.hubId`: the
   * composite (parent id, hub_id) foreign keys refuse anything else, and this
   * check turns that refusal into the same 404 a missing parent gets, so a
   * parent of another hub is indistinguishable from one that does not exist.
   */
  async createFile(input: CreateFileInput): Promise<HubFileRow> {
    const { owner, hubId } = input
    if (owner.kind === 'conversation') {
      const [parent] = await this.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.id, owner.conversationId), eq(conversations.hubId, hubId)))
        .limit(1)
      if (!parent) throw new ServiceError(404, 'Conversation not found')
    } else if (owner.kind === 'case_record') {
      const [parent] = await this.db
        .select({ id: caseRecords.id })
        .from(caseRecords)
        .where(and(eq(caseRecords.id, owner.caseRecordId), eq(caseRecords.hubId, hubId)))
        .limit(1)
      if (!parent) throw new ServiceError(404, 'Case record not found')
    }

    const [row] = await this.db
      .insert(files)
      .values({
        id: input.id,
        hubId,
        ownerKind: owner.kind,
        conversationId: owner.kind === 'conversation' ? owner.conversationId : null,
        caseRecordId: owner.kind === 'case_record' ? owner.caseRecordId : null,
        uploadedBy: input.uploadedBy,
        recipientEnvelopes: input.recipientEnvelopes,
        encryptedMetadata: input.encryptedMetadata,
        totalSize: input.totalSize,
        totalChunks: input.totalChunks,
        completedChunks: 0,
        status: 'uploading',
      })
      .returning()

    return inHub(row, hubId)
  }

  /**
   * A file of `hubId`. A file of another hub — or one with no hub — answers
   * exactly like a missing one, so nothing outside the hub learns it exists.
   */
  async getFileInHub(id: string, hubId: string): Promise<HubFileRow> {
    const [row] = await this.db
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.hubId, hubId)))
      .limit(1)

    if (!row) throw new ServiceError(404, 'File not found')
    return inHub(row, hubId)
  }

  /**
   * The file a case record's evidence entry names: it must have been uploaded
   * TO that case record (#2462). Its hub is the record's hub — the composite
   * (case_record_id, hub_id) foreign key admits nothing else.
   */
  async getCaseRecordFile(id: string, caseRecordId: string): Promise<HubFileRow> {
    const [row] = await this.db
      .select()
      .from(files)
      .where(and(
        eq(files.id, id),
        eq(files.ownerKind, 'case_record'),
        eq(files.caseRecordId, caseRecordId),
      ))
      .limit(1)

    if (!row || row.hubId === null) throw new ServiceError(404, 'File not found')
    return inHub(row, row.hubId)
  }

  /**
   * Record that chunk `chunkIndex` of an upload has arrived. The received
   * indices are a set, so a re-sent chunk changes nothing — `completed_chunks`
   * is the set's size, never a counter that a retry can run past the real
   * total (#3004). One conditional UPDATE: an index outside `[0, total_chunks)`
   * or an upload that is no longer `uploading` matches no row and is refused.
   * Returns the row, or null when nothing matched.
   */
  async recordChunk(id: string, hubId: string, chunkIndex: number): Promise<FileRow | null> {
    const [row] = await this.db
      .update(files)
      .set({
        // The index is appended as an integer and only the resulting set is
        // narrowed to the column's smallint[]: the WHERE below has already
        // bounded it by total_chunks, so the narrowing cannot overflow, and a
        // stray index never reaches a smallint cast of its own.
        receivedChunks: sql`(
          SELECT coalesce(array_agg(DISTINCT i ORDER BY i), '{}'::integer[])::smallint[]
          FROM unnest(array_append(${files.receivedChunks}::integer[], ${chunkIndex}::integer)) AS i
        )`,
        completedChunks: sql`cardinality((
          SELECT array_agg(DISTINCT i)
          FROM unnest(array_append(${files.receivedChunks}::integer[], ${chunkIndex}::integer)) AS i
        ))`,
      })
      .where(and(
        eq(files.id, id),
        eq(files.hubId, hubId),
        eq(files.status, 'uploading'),
        sql`${chunkIndex}::integer >= 0`,
        sql`${chunkIndex}::integer < ${files.totalChunks}`,
      ))
      .returning()

    return row ?? null
  }

  /**
   * Claim an upload for assembly: `uploading` -> `assembling`, atomically, only
   * when every chunk index has arrived. Of two concurrent completes exactly one
   * gets the row (#2491); the other matches nothing and is told so, rather than
   * re-assembling the same blob beside the winner. Returns whether it won.
   */
  async claimFileForAssembly(id: string, hubId: string): Promise<boolean> {
    const rows = await this.db
      .update(files)
      .set({ status: 'assembling' })
      .where(and(
        eq(files.id, id),
        eq(files.hubId, hubId),
        eq(files.status, 'uploading'),
        sql`cardinality(${files.receivedChunks}) = ${files.totalChunks}`,
      ))
      .returning({ id: files.id })
    return rows.length > 0
  }

  /** Give an upload back after a failed assembly, so the client can retry the complete. */
  async releaseFileAssembly(id: string): Promise<void> {
    await this.db
      .update(files)
      .set({ status: 'uploading' })
      .where(and(eq(files.id, id), eq(files.status, 'assembling')))
  }

  /**
   * Refuse an upload step on a shredded hub (`hub_shredded`) before it stores
   * anything (#3666). Not a lock: {@link markFileComplete} is the step the shred races.
   */
  async assertHubAcceptsUploads(hubId: string): Promise<void> {
    await assertHubNotShredded(this.db, hubId)
  }

  /**
   * Mark an upload complete; returns the completion time it recorded. Takes the
   * hub's lock first and refuses a shredded hub (`hub_shredded`), so a file whose
   * mirror was written while a shred ran is either complete before the shred
   * starts, and cleared by it, or refused here — and the route deletes what it
   * stored (#3666).
   */
  async markFileComplete(id: string): Promise<Date> {
    const completedAt = new Date()
    return this.db.transaction(async (tx) => {
      const [file] = await tx.select({ hubId: files.hubId }).from(files).where(eq(files.id, id))
      if (file?.hubId) await holdHubForKeyWrite(tx, file.hubId)
      const [row] = await tx
        .update(files)
        .set({ status: 'complete', completedAt })
        .where(and(eq(files.id, id), eq(files.status, 'assembling')))
        .returning({ id: files.id })

      if (!row) throw new ServiceError(404, 'File not found')
      return completedAt
    })
  }

  async addFileRecipient(
    id: string,
    envelope: FileKeyEnvelope,
    encryptedMetadata: { pubkey: string; encryptedContent: string; enc: string; ct: string },
  ): Promise<FileRow> {
    // Use JSONB append to add envelope and metadata atomically.
    //
    // The JSON payloads go through `(...)::text::jsonb`, not `...::jsonb`.
    // Binding a JS *string* straight to a jsonb parameter position reaches
    // Postgres double-encoded — a jsonb *string scalar* — so the append wrote
    // a quoted string into the array instead of an object. The `elem->>'pubkey'`
    // dedupe guard right above could then never see it (a string element has no
    // keys), so grants duplicated, and the granted user could not find their own
    // envelope. Casting the parameter to text first makes Postgres parse it.
    // See the same warning in identity.ts and erasure.ts.
    const [row] = await this.db
      .update(files)
      .set({
        recipientEnvelopes: sql`(
          CASE
            WHEN NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(${files.recipientEnvelopes}) elem
              WHERE elem->>'pubkey' = ${envelope.pubkey}
            )
            THEN ${files.recipientEnvelopes} || (${JSON.stringify(envelope)})::text::jsonb
            ELSE ${files.recipientEnvelopes}
          END
        )`,
        encryptedMetadata: sql`(
          CASE
            WHEN NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(${files.encryptedMetadata}) elem
              WHERE elem->>'pubkey' = ${encryptedMetadata.pubkey}
            )
            THEN ${files.encryptedMetadata} || (${JSON.stringify(encryptedMetadata)})::text::jsonb
            ELSE ${files.encryptedMetadata}
          END
        )`,
      })
      .where(eq(files.id, id))
      .returning()

    if (!row) throw new ServiceError(404, 'File not found')
    return row
  }

  /** The completed attachments of one conversation of `hubId`. */
  async listConversationFiles(conversationId: string, hubId: string): Promise<HubFileRow[]> {
    const rows = await this.db
      .select()
      .from(files)
      .where(and(
        eq(files.status, 'complete'),
        eq(files.hubId, hubId),
        eq(files.ownerKind, 'conversation'),
        eq(files.conversationId, conversationId),
      ))
      .orderBy(desc(files.createdAt))
    return rows.map(row => inHub(row, hubId))
  }

  // --- Volunteer load ---

  async getVolunteerLoad(pubkey: string, hubId?: string): Promise<VolunteerLoadResult> {
    const conditions = [
      eq(conversations.assignedTo, pubkey),
      ne(conversations.status, 'closed'),
    ]
    if (hubId) {
      conditions.push(eq(conversations.hubId, hubId))
    }

    const rows = await this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(...conditions))

    return {
      pubkey,
      load: rows.length,
      conversationIds: rows.map((r) => r.id),
    }
  }

  async getAllVolunteerLoads(hubId?: string): Promise<Record<string, number>> {
    const conditions = [
      isNotNull(conversations.assignedTo),
      ne(conversations.status, 'closed'),
    ]
    if (hubId) {
      conditions.push(eq(conversations.hubId, hubId))
    }

    const rows = await this.db
      .select({
        assignedTo: conversations.assignedTo,
        count: count(),
      })
      .from(conversations)
      .where(and(...conditions))
      .groupBy(conversations.assignedTo)

    const loads: Record<string, number> = {}
    for (const row of rows) {
      if (row.assignedTo) {
        loads[row.assignedTo] = row.count
      }
    }
    return loads
  }

  // --- Stats ---

  /** One hub's conversation counts. There is no deployment-wide variant (#2381). */
  async getStats(hubId: string): Promise<ConversationStats> {
    const baseCondition = sql`(${conversations.metadata} IS NULL OR ${conversations.metadata}->>'type' IS NULL OR ${conversations.metadata}->>'type' != 'report')`
    const hubCondition = and(baseCondition, eq(conversations.hubId, hubId))

    const todayStart = new Date()
    todayStart.setUTCHours(0, 0, 0, 0)

    const [statusCounts, [todayRow], [totalRow]] = await Promise.all([
      this.db
        .select({
          status: conversations.status,
          count: count(),
        })
        .from(conversations)
        .where(hubCondition)
        .groupBy(conversations.status),
      this.db
        .select({ count: count() })
        .from(conversations)
        .where(and(hubCondition, sql`${conversations.createdAt} >= ${todayStart}`)),
      this.db
        .select({ count: count() })
        .from(conversations)
        .where(hubCondition),
    ])

    const byStatus: Record<string, number> = {}
    for (const row of statusCounts) {
      byStatus[row.status] = row.count
    }

    return {
      waiting: byStatus.waiting ?? 0,
      active: byStatus.active ?? 0,
      closed: byStatus.closed ?? 0,
      today: todayRow.count,
      total: totalRow.count,
    }
  }

  // --- Contacts ---

  async getContactSummaries(hubId: string): Promise<ContactSummary[]> {
    const conditions = [
      eq(conversations.hubId, hubId),
      ne(conversations.contactIdentifierHash, ''),
    ]

    const rows = await this.db
      .select({
        contactHash: conversations.contactIdentifierHash,
        conversationCount: sql<number>`COUNT(*) FILTER (WHERE ${conversations.metadata} IS NULL OR ${conversations.metadata}->>'type' IS NULL OR ${conversations.metadata}->>'type' != 'report')`,
        reportCount: sql<number>`COUNT(*) FILTER (WHERE ${conversations.metadata}->>'type' = 'report')`,
        firstSeen: sql<Date>`MIN(${conversations.createdAt})`,
        lastSeen: sql<Date>`MAX(COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt}))`,
      })
      .from(conversations)
      .where(and(...conditions))
      .groupBy(conversations.contactIdentifierHash)
      .orderBy(sql`MAX(COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt})) DESC`)

    return rows.map((r) => ({
      contactHash: r.contactHash,
      conversationCount: Number(r.conversationCount),
      reportCount: Number(r.reportCount),
      firstSeen: r.firstSeen,
      lastSeen: r.lastSeen,
    }))
  }

  /**
   * Every conversation with `contactHash`, within `hubId`. The hash is a blind
   * index, equal across hubs for the same caller, so an unbounded lookup would
   * stitch one caller's contact history together across hubs that must not know
   * of each other — there is no hubless form (#2395, #2459).
   */
  async getContactConversations(contactHash: string, hubId: string): Promise<ConversationRow[]> {
    return this.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.contactIdentifierHash, contactHash), eq(conversations.hubId, hubId)))
      .orderBy(desc(conversations.lastMessageAt))
  }

  // --- Auto-close inactive conversations ---

  async autoCloseInactive(timeoutMs: number = 60 * 60 * 1000): Promise<string[]> {
    const cutoff = new Date(Date.now() - timeoutMs)

    const closed = await this.db
      .update(conversations)
      .set({
        status: 'closed',
        updatedAt: new Date(),
      })
      .where(
        and(
          sql`${conversations.status} IN ('active', 'waiting')`,
          sql`${conversations.lastMessageAt} < ${cutoff}`,
        ),
      )
      .returning({ id: conversations.id, assignedTo: conversations.assignedTo })

    return closed.filter((r) => r.assignedTo).map((r) => r.assignedTo!)
  }

  // --- Cleanup stale file uploads ---

  async cleanupStaleFiles(staleTTLMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - staleTTLMs)

    const deleted = await this.db
      .delete(files)
      .where(
        and(
          inArray(files.status, ['uploading', 'assembling']),
          sql`${files.createdAt} < ${cutoff}`,
        ),
      )
      .returning({ id: files.id })

    return deleted.length
  }

  // --- Reset (the secret-gated dev surface only) ---

  async reset(): Promise<void> {
    await clearTables(this.db, [contactIdentifiers, files, messages, conversations])
  }
}

/** Narrow a row the query already bound to `hubId`; anything else is a server bug. */
function inHub(row: FileRow | undefined, hubId: string): HubFileRow {
  if (!row || row.hubId !== hubId || row.ownerKind === null) {
    throw new ServiceError(500, 'File row is not bound to its hub')
  }
  return { ...row, hubId: row.hubId, ownerKind: row.ownerKind }
}
