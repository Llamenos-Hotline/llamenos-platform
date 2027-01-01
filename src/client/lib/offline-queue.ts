/**
 * Offline resilience queue for Llamenos.
 *
 * Persists write operations (note create/edit, message send, shift toggle)
 * in localStorage when the network is unavailable. Replays them in FIFO order
 * on reconnect with exponential backoff.
 *
 * The queue does NOT store read operations — only mutating requests (POST, PUT, PATCH, DELETE).
 *
 * At rest the queue is sealed for THIS device (`sealOfflineQueue` in platform.ts:
 * a key the crate derives from the device's own X25519 seed under
 * `LABEL_OFFLINE_QUEUE`). It is per-device data, so it never depends on a hub
 * key. Persisting is part of enqueueing: if the queue cannot be sealed, the
 * enqueue rejects and the operation is NOT queued — a write is never reported
 * as queued while it lives only in memory.
 *
 * The seal key belongs to ONE device identity, so the stored blob is scoped to
 * it: each identity's queue lives under its own storage key
 * (`llamenos-offline-queue:<signing pubkey>`). A webview whose device key is
 * replaced (re-import, restore, a different user on a shared machine) never
 * presents one identity's blob to another's key — that cannot authenticate (an
 * AES-GCM tag failure) and, were it replayed, would send one user's writes
 * under another's session. A blob that is its own identity's and still will
 * not open is a genuine defect: it is kept, reported as `unreadable`, and left
 * for the user to discard explicitly.
 *
 * Before queues were scoped, every identity shared one key
 * (`llamenos-offline-queue`). A device that updates with writes still unsent
 * keeps them: while an identity has no queue of its own, the legacy blob is
 * tried under that identity's key. The AEAD tag is the proof of ownership — a
 * blob sealed by another identity cannot authenticate, so no key comparison is
 * needed. If it opens it is adopted (written under the identity's own key, the
 * legacy key removed in the same synchronous step); if it does not, it is
 * reported as `unreadable` exactly like an unopenable queue of one's own, and
 * stays in storage until the user discards it — in the meantime it remains
 * available to the identity that did seal it.
 *
 * A write belongs to the identity that made it (#4296): one whose request fails
 * after another identity has unlocked is not queued, and a replay sends each
 * write signed by its author or not at all.
 *
 * A write leaves the queue when the server applied it, or when its author
 * discards one the server refused (#4353). A refusal is any 4xx but 401, 408,
 * 426 and 429, the same rule as on iOS and Android: it is kept with its content,
 * never resent on its own, and shown until the author retries or dismisses it.
 */

import { getApiUrl } from './api-config'
import { netFetch } from './net'
import { onUnlock, isUnlocked, getPublicKeyHex } from './key-manager'
import * as platform from './platform'

/**
 * Routes no platform's offline queue may ever hold (#4083): identity, sigchain,
 * PUK, device, session, provisioning, recovery and lockdown writes, and every
 * write of key material — hub keys (grants and re-wraps), the hub chain (its
 * signed links, role grants and group epochs; a hub's creation carries its
 * genesis), conversation thread keys (minted, rekeyed, or re-wrapped by a
 * claim), report assignee envelopes, file shares and MLS messages. Each is a step of a protocol whose next step reads the server's state
 * right after it — a sigchain link is signed over the head it extends, a PUK
 * envelope is stored before the chain claims its seed, a key write is
 * compare-and-set on a generation read moments earlier. A copy replayed later
 * runs out of order with the steps after it: at best it is refused, at worst it
 * overwrites what a retry has since written (a second seed under the generation
 * the chain names). Such a request fails instead, and the step that sent it is
 * retried from the server's current state.
 *
 * Each entry is matched segment by segment against the start of the route, with
 * `/api` and a `/hubs/<id>` scope in front of a route below it removed; `*`
 * matches any one segment, and a trailing `$` holds back the route itself but
 * nothing below it. So `/hubs` holds back the hub writes themselves
 * (`POST /hubs` carries the hub chain's genesis) while everything under a hub
 * is judged by its route below the scope, and `/chain` is a hub's chain.
 *
 * This list and the two below are mirrored, entry for entry, in iOS and Android
 * `OfflineQueue`; `tests/offline-queue-identity-paths.test.ts` fails when the
 * three clients drift.
 */
export const NEVER_QUEUED_IDENTITY_PATHS: readonly string[] = [
  '/auth',
  '/webauthn',
  '/invites/redeem',
  '/provision',
  '/users/*/sigchain',
  '/puk',
  '/devices',
  '/admin/devices',
  '/sessions',
  '/recovery-group',
  '/keys',
  '/hubs',
  '/chain',
  '/conversations/*/thread-keys',
  '/conversations/*/claim',
  '/reports/*/assignee-envelopes',
  '/files/*/share',
  '/mls',
  '/account/lockdown',
]

/**
 * The segments of `path`'s route: no query, no `/api` prefix, and no
 * `/hubs/<id>` scope in front of a route below it (`/hubs/<id>` alone is the
 * hub itself, and stays).
 */
function routeSegments(path: string): string[] {
  let route = path.split('?')[0]
  if (route === '/api' || route.startsWith('/api/')) route = route.slice('/api'.length)
  const segments = route.split('/').filter(Boolean)
  return segments.length >= 3 && segments[0] === 'hubs' ? segments.slice(2) : segments
}

/**
 * Real-time actions, which mean something only at the moment they are made
 * (#4297): everything on a live call (answer, hang up, ban, report spam),
 * clocking in and out, and the heartbeat that says "still here, now". Replayed
 * after a reconnect, a clock-in would ring a volunteer who has left, and a
 * clock-out would end a shift started since. Setup steps and file uploads are
 * here too: each is a sequence that resumes from the server's state.
 */
export const NEVER_QUEUED_REALTIME_PATHS: readonly string[] = [
  '/calls',
  '/telephony',
  '/shifts/clock-in',
  '/shifts/clock-out',
  '/shifts/heartbeat',
  '/setup',
  '/uploads',
  '/files',
]

/**
 * Writes that cannot be taken back (#4247). Each was reported to its author as
 * failed, so they may have decided against it, or done it again, by the time a
 * copy is replayed:
 * - account erasure, its configuration, and wiping a device (`/erasure`);
 * - account writes: deleting one runs the same erasure, and an edit sets the
 *   account's roles (`/users`, `/volunteers`);
 * - retention: a late copy would put a shorter window back, and the next purge
 *   would delete what the hub was told it keeps (#3507);
 * - merging records or contacts, and emptying a firehose buffer;
 * - anything that sends to people outside the hub, who get it whenever it runs: every blast
 *   write (creating one with a date schedules it), retrying a Signal message, notifying a
 *   record's contacts;
 * - who may do or see what: roles, team members, invites, pending members, and who a record,
 *   report or conversation is assigned to. An old copy would give back access that was taken away
 *   since. `/conversations/*$` is the update that reassigns, releases, closes or reopens a thread;
 *   the messages below it stay queueable;
 * - setting up a provider or a hub's channels (`/provider-setup`, `/onboard`): it buys phone
 *   numbers, registers with carriers and Signal, and creates a sub-account each time it runs.
 */
export const NEVER_QUEUED_IRREVERSIBLE_PATHS: readonly string[] = [
  '/erasure',
  '/users',
  '/volunteers',
  '/retention',
  '/records/merge',
  '/directory/merge',
  '/firehose/*/buffer',
  '/blasts',
  '/messaging/signal/queue/retry',
  '/records/*/notify-contacts',
  '/settings/roles',
  '/teams/*/members',
  '/invites',
  '/pending-members',
  '/records/*/assign',
  '/records/*/unassign',
  '/reports/*/assign',
  '/conversations/*$',
  '/provider-setup',
  '/onboard',
]

/** Whether `path`'s route starts with one of `patterns` (or is it, for one ending in `$`), matched segment by segment. */
function matchesAny(path: string, patterns: readonly string[]): boolean {
  const segments = routeSegments(path)
  return patterns.some(pattern => {
    const exact = pattern.endsWith('$')
    const want = (exact ? pattern.slice(0, -1) : pattern).split('/').filter(Boolean)
    return (exact ? want.length === segments.length : want.length <= segments.length) && want.every((part, i) => part === '*' || part === segments[i])
  })
}

/** Whether `path` is an identity-class route ({@link NEVER_QUEUED_IDENTITY_PATHS}). */
export function isIdentityPath(path: string): boolean {
  return matchesAny(path, NEVER_QUEUED_IDENTITY_PATHS)
}

/** Whether a write to `path` may be queued for replay: it is on none of the three never-queue lists. */
export function isQueueablePath(path: string): boolean {
  return !isIdentityPath(path)
    && !matchesAny(path, NEVER_QUEUED_REALTIME_PATHS)
    && !matchesAny(path, NEVER_QUEUED_IRREVERSIBLE_PATHS)
}

/** {@link OfflineQueue.enqueue} was handed a write that must never be queued ({@link isQueueablePath}). */
export class NotQueueableError extends Error {
  constructor(public path: string, public method: string) {
    super(`Never queued for offline replay: ${method} ${path}`)
    this.name = 'NotQueueableError'
  }
}

/** Types of operations that can be queued */
export type QueuedOperationType =
  | 'note:create'
  | 'note:update'
  | 'message:send'
  | 'shift:toggle'
  | 'availability:update'
  | 'conversation:claim'
  | 'conversation:update'
  | 'report:create'
  | 'report:message'
  | 'ban:add'
  | 'ban:remove'
  | 'generic:write'

/**
 * The server's answer to a queued write it will not accept. Only the status and
 * the error code are kept: the body's message is English prose, never shown.
 */
export interface Refusal {
  status: number
  code?: string
}

export interface QueuedOperation {
  id: string
  type: QueuedOperationType
  /** API path (e.g., '/notes') */
  path: string
  /** HTTP method */
  method: string
  /** JSON-serializable request body */
  body: string | null
  /** ISO timestamp when the operation was queued */
  queuedAt: string
  /** Number of replay attempts so far */
  attempts: number
  /** Last error message from a failed replay attempt */
  lastError: string | null
  /** Set once the server refuses the write: it is then kept, and not resent until its author asks */
  refusal?: Refusal
}

/** Signs a replayed request as `author`, and rejects if it cannot. */
export type ReplayHeaders = (method: string, path: string, author: string) => Record<string, string> | Promise<Record<string, string>>

type QueueChangeListener = (queue: QueuedOperation[]) => void
type UnreadableListener = (error: OfflineQueueStorageError | null) => void

/** Seals the serialized queue for at-rest storage on this device. */
export interface OfflineQueueSealer {
  seal(json: string): Promise<string>
  open(sealed: string): Promise<string>
}

/** The queue could not be sealed to, or opened from, device storage. */
export class OfflineQueueStorageError extends Error {
  constructor(message: string, cause: unknown) {
    super(`${message}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'OfflineQueueStorageError'
  }
}

// Imported statically, never with `import()`: the queue is written exactly when
// the network is down, and a lazily fetched chunk would fail to load right then.
const platformSealer: OfflineQueueSealer = {
  seal: json => platform.sealOfflineQueue(json),
  open: sealed => platform.openOfflineQueue(sealed),
}

const OPERATION_TYPES: ReadonlySet<string> = new Set<QueuedOperationType>([
  'note:create', 'note:update', 'message:send', 'shift:toggle', 'availability:update',
  'conversation:claim', 'conversation:update', 'report:create', 'report:message',
  'ban:add', 'ban:remove', 'generic:write',
])

function isQueuedOperation(value: unknown): value is QueuedOperation {
  if (typeof value !== 'object' || value === null) return false
  const op = value as Record<string, unknown>
  return typeof op.id === 'string'
    && typeof op.type === 'string' && OPERATION_TYPES.has(op.type)
    && typeof op.path === 'string'
    && typeof op.method === 'string'
    && (op.body === null || typeof op.body === 'string')
    && typeof op.queuedAt === 'string'
    && typeof op.attempts === 'number'
    && (op.lastError === null || typeof op.lastError === 'string')
    && (op.refusal === undefined || isRefusal(op.refusal))
}

function isRefusal(value: unknown): value is Refusal {
  if (typeof value !== 'object' || value === null) return false
  const refusal = value as Record<string, unknown>
  return typeof refusal.status === 'number' && (refusal.code === undefined || typeof refusal.code === 'string')
}

/** 4xx answers that say nothing about the write: sign in again, wait, or update the app; then resend. */
const RETRYABLE_CLIENT_ERRORS: ReadonlySet<number> = new Set([401, 408, 426, 429])

/** Whether the server refused the write for good. A 409 is a refusal too: the write was not applied. */
function isPermanentRefusal(status: number): boolean {
  return status >= 400 && status < 500 && !RETRYABLE_CLIENT_ERRORS.has(status)
}

/** The refusal in an error answer: its status, and the `code` of its JSON body if it has one. */
async function readRefusal(res: Response): Promise<Refusal> {
  try {
    const { code } = JSON.parse(await res.text()) as { code?: unknown }
    if (typeof code === 'string') return { status: res.status, code }
  } catch {
    // No body, or not JSON: the status alone names it.
  }
  return { status: res.status }
}

/** Parse an opened queue; throws if it is not a list of queued operations. */
function parseQueue(json: string): QueuedOperation[] {
  const parsed: unknown = JSON.parse(json)
  if (!Array.isArray(parsed) || !parsed.every(isQueuedOperation)) {
    throw new Error('opened offline queue is not a list of queued operations')
  }
  return parsed
}

const STORAGE_KEY_PREFIX = 'llamenos-offline-queue'

/** The key every identity shared before queues were scoped; only ever migrated from. */
const LEGACY_STORAGE_KEY = STORAGE_KEY_PREFIX

/** The storage key of one device identity's queue. */
export function offlineQueueStorageKey(owner: string): string {
  return `${STORAGE_KEY_PREFIX}:${owner}`
}

const BASE_RETRY_DELAY = 1_000
const MAX_RETRY_DELAY = 60_000

/** Classify an API path + method into a queue operation type */
export function classifyOperation(path: string, method: string): QueuedOperationType {
  if (path.includes('/notes') && method === 'POST') return 'note:create'
  if (path.includes('/notes/') && method === 'PATCH') return 'note:update'
  if (path.includes('/reports/') && path.includes('/messages') && method === 'POST') return 'report:message'
  if (path.includes('/messages') && method === 'POST') return 'message:send'
  if (path.includes('/shifts/my-status') || path.includes('/availability')) return 'shift:toggle'
  if (path.includes('/availability') && method === 'PATCH') return 'availability:update'
  if (path.includes('/claim') && method === 'POST') return 'conversation:claim'
  if (path.includes('/conversations/') && method === 'PATCH') return 'conversation:update'
  if (path.includes('/reports') && method === 'POST' && !path.includes('/messages')) return 'report:create'
  if (path.includes('/bans') && method === 'POST') return 'ban:add'
  if (path.includes('/bans/') && method === 'DELETE') return 'ban:remove'
  return 'generic:write'
}

export class OfflineQueue {
  private queue: QueuedOperation[] = []
  private listeners = new Set<QueueChangeListener>()
  private replaying = false
  private isOnline = navigator.onLine
  /** The device identity the in-memory queue belongs to; null until one has unlocked. */
  private owner: string | null = null
  /**
   * `owner`'s persisted, still-sealed queue from a previous session, until it
   * has been opened into memory. While it is set, nothing may be written: a
   * write would overwrite operations this session has not read yet.
   */
  private sealed: string | null = null
  /** Whether `sealed` was read from the pre-scoping shared key rather than `owner`'s own. */
  private sealedIsLegacy = false
  /** The legacy blob has been adopted or discarded; remove it once `owner`'s own key is written. */
  private legacyResolved = false
  /** Why `owner`'s persisted queue could not be opened, while that is so. */
  private unreadableError: OfflineQueueStorageError | null = null
  private unreadableListeners = new Set<UnreadableListener>()
  /** Serialises storage writes so an older snapshot never lands after a newer one. */
  private writes: Promise<void> = Promise.resolve()
  private readonly sealer: OfflineQueueSealer
  private readonly storage: Storage
  /** The identity unlocked now, or null while the device key is locked. */
  private readonly identity: () => string | null

  constructor(options: { sealer?: OfflineQueueSealer; storage?: Storage; identity?: () => string | null } = {}) {
    this.sealer = options.sealer ?? platformSealer
    this.storage = options.storage ?? localStorage
    this.identity = options.identity ?? (() => (isUnlocked() ? getPublicKeyHex() : null))
    window.addEventListener('online', this.handleOnline)
    window.addEventListener('offline', this.handleOffline)
  }

  /** Whether the current identity's persisted queue has been opened into memory (or there was none). */
  get hydrated(): boolean {
    return this.bind() !== null && this.sealed === null
  }

  /**
   * Set while the current identity's own persisted queue exists but cannot be
   * opened (corrupt, or sealed under a device key this device no longer holds).
   * Nothing can be queued meanwhile; `clear()` discards it and recovers.
   */
  get unreadable(): OfflineQueueStorageError | null {
    this.bind()
    return this.unreadableError
  }

  /** Be told when the persisted queue becomes unreadable, and when that ends. */
  subscribeUnreadable(listener: UnreadableListener): () => void {
    this.unreadableListeners.add(listener)
    listener(this.unreadableError)
    return () => {
      this.unreadableListeners.delete(listener)
    }
  }

  /** Add a listener for queue changes (for UI pending count) */
  subscribe(listener: QueueChangeListener): () => void {
    this.listeners.add(listener)
    // Immediately call with current state
    listener([...this.queue])
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Current queue snapshot */
  getQueue(): QueuedOperation[] {
    return [...this.queue]
  }

  /** Number of operations waiting to be sent; the refused ones are not */
  get pendingCount(): number {
    return this.queue.filter(op => !op.refusal).length
  }

  /**
   * Who a request made now is made as: read it before the request is sent, and
   * hand it to `enqueue` if the request fails. Null while the key is locked.
   */
  author(): string | null {
    return this.identity()
  }

  /** Whether the device is currently online */
  get online(): boolean {
    return this.isOnline
  }

  /**
   * Enqueue a write operation for later replay, and persist it.
   * Resolves with the queued operation ID once the operation is sealed to
   * storage. Rejects with an `OfflineQueueStorageError` — and leaves the
   * operation out of the queue — if it could not be persisted, or if `author`
   * (who the request was made as) is not the identity the queue belongs to now.
   */
  async enqueue(path: string, method: string, body: string | null, author: string | null = this.author()): Promise<string> {
    // The queue itself refuses, whoever the caller: no route on a never-queue
    // list is ever held for a later replay (#4083, #4247, #4297).
    if (!isQueueablePath(path)) throw new NotQueueableError(path, method)
    const owner = this.bind()
    if (owner === null || author === null) {
      // No device identity had unlocked, so the write has no author and no key to seal it under.
      throw new OfflineQueueStorageError('Could not seal the offline queue', new Error('the device key is locked'))
    }
    if (owner !== author) {
      throw new OfflineQueueStorageError('Could not seal the offline queue', new Error('another identity has unlocked since the write was made'))
    }
    const op: QueuedOperation = {
      id: crypto.randomUUID(),
      type: classifyOperation(path, method),
      path,
      method,
      body,
      queuedAt: new Date().toISOString(),
      attempts: 0,
      lastError: null,
    }
    this.queue.push(op)
    this.notifyListeners()
    try {
      await this.persist()
    } catch (err) {
      this.queue = this.queue.filter(o => o.id !== op.id)
      this.notifyListeners()
      throw err
    }
    return op.id
  }

  /**
   * Remove an operation from the queue (e.g., after successful replay or manual cancel).
   */
  async remove(id: string): Promise<void> {
    await this.hydrate()
    this.queue = this.queue.filter(op => op.id !== id)
    this.notifyListeners()
    await this.persist()
  }

  /**
   * Put a refused operation back at the end of the queue, for an author who
   * expects the refusal to have been fixed (a permission granted, a record
   * restored). The next `replay` sends it.
   */
  async retryRefused(id: string): Promise<void> {
    await this.hydrate()
    const op = this.queue.find(o => o.id === id && o.refusal)
    if (!op) return
    const { refusal: _refusal, ...rest } = op
    this.queue = [...this.queue.filter(o => o.id !== id), { ...rest, attempts: 0, lastError: null }]
    this.notifyListeners()
    await this.persist()
  }

  /**
   * Discard every queued operation of the current identity — in memory and at
   * rest, including a persisted queue that has not been opened yet or cannot be.
   */
  async clear(): Promise<void> {
    const owner = this.bind()
    this.queue = []
    if (this.sealedIsLegacy) this.legacyResolved = true
    this.sealed = null
    this.sealedIsLegacy = false
    this.setUnreadable(null)
    this.notifyListeners()
    // No identity has unlocked: nothing is persisted under one to discard.
    if (owner !== null) await this.persist()
  }

  /**
   * Open the queue persisted by a previous session and merge it ahead of
   * anything queued since. Needs the device key unlocked; called on unlock.
   * Rejects with an `OfflineQueueStorageError` if the persisted queue cannot
   * be opened — it is left in storage untouched, never silently dropped.
   */
  async hydrate(): Promise<void> {
    const owner = this.bind()
    if (owner === null || this.sealed === null) return
    await this.serialized(async () => {
      // A legacy queue is moved to the identity's own key as soon as it opens,
      // not on the next write, so the migration does not wait for new traffic.
      const migrating = this.sealedIsLegacy
      await this.openSealed()
      if (migrating && this.sealed === null) await this.write(owner)
    })
  }

  /**
   * Attempt to replay the pending operations in FIFO order.
   *
   * - Applied (2xx): removed.
   * - Refused (`isPermanentRefusal`): kept with its `refusal`, not resent.
   * - Anything that says nothing about the write (401, 408, 426, 429, 5xx):
   *   stays pending, after an exponential backoff. A network error ends the pass.
   *
   * Each result is saved before the next request, so an app that dies mid-pass
   * does not send an applied write again. Sent only while the identity that
   * queued them is unlocked; `getHeaders` must sign as the author it is given.
   */
  async replay(getHeaders: ReplayHeaders): Promise<{
    succeeded: number
    failed: number
    remaining: number
  }> {
    if (this.replaying) {
      return { succeeded: 0, failed: 0, remaining: this.pendingCount }
    }
    // Claimed before the first await, so a concurrent call cannot also start.
    this.replaying = true
    try {
      // A restart's persisted operations replay too, not only this session's.
      await this.hydrate()
      return await this.replayHydrated(getHeaders)
    } finally {
      this.replaying = false
    }
  }

  private async replayHydrated(getHeaders: ReplayHeaders): Promise<{
    succeeded: number
    failed: number
    remaining: number
  }> {
    let succeeded = 0
    let failed = 0
    const author = this.bind()
    const tried = new Set<string>()
    // Everything in the queue is `author`'s only while that identity is the one unlocked.
    const ownerIsUnlocked = () => this.identity() === author && this.bind() === author

    while (author !== null && navigator.onLine && ownerIsUnlocked()) {
      // Read afresh each time: an operation can be removed while another is in flight.
      const op = this.queue.find(o => !o.refusal && !tried.has(o.id))
      if (!op) break
      tried.add(op.id)
      // A never-queued write stored by an earlier build is dropped, never sent:
      // its author was told it failed, and its moment has passed.
      if (!isQueueablePath(op.path)) {
        console.warn(`[offline-queue] dropped a stored ${op.method} ${op.path}: it is never replayed`)
        await this.settle(op.id, null)
        continue
      }

      let res: Response
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          ...await getHeaders(op.method, op.path, author),
        }
        // Signing takes a moment, in which the key can lock or change hands.
        if (!ownerIsUnlocked()) break

        const init: RequestInit = {
          method: op.method,
          headers,
        }
        if (op.body) {
          init.body = op.body
        }

        res = await netFetch(getApiUrl(op.path), init)
      } catch (err) {
        // Network error, or nothing could sign as the author — stop processing,
        // will retry when online and unlocked again
        failed++
        if (this.bind() === author) {
          await this.settle(op.id, { ...op, attempts: op.attempts + 1, lastError: err instanceof Error ? err.message : 'Network error' })
        }
        break
      }

      const refusal = isPermanentRefusal(res.status) ? await readRefusal(res) : undefined
      if (res.ok) succeeded++
      else failed++
      // Another identity unlocked while the request was out: the queue in memory is
      // theirs, and nothing can be written to the author's without the author's key.
      if (this.bind() !== author) break
      const attempts = op.attempts + 1
      await this.settle(op.id, res.ok ? null : { ...op, attempts, lastError: `HTTP ${res.status}`, refusal })

      if (!res.ok && !refusal) {
        // Apply exponential backoff before next attempt
        const delay = Math.min(
          BASE_RETRY_DELAY * Math.pow(2, attempts),
          MAX_RETRY_DELAY,
        )
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }

    return { succeeded, failed, remaining: this.pendingCount }
  }

  /**
   * Save what a replay did to an operation: gone (`null`), or its new state. One
   * removed or cleared while its request was in flight stays removed.
   */
  private async settle(id: string, result: QueuedOperation | null): Promise<void> {
    this.queue = this.queue.flatMap(op => (op.id !== id ? [op] : result ? [result] : []))
    this.notifyListeners()
    await this.persist()
  }

  /** Whether we're currently replaying */
  get isReplaying(): boolean {
    return this.replaying
  }

  /** Clean up event listeners */
  destroy(): void {
    window.removeEventListener('online', this.handleOnline)
    window.removeEventListener('offline', this.handleOffline)
    this.listeners.clear()
  }

  private handleOnline = (): void => {
    this.isOnline = true
    this.notifyListeners()
  }

  private handleOffline = (): void => {
    this.isOnline = false
    this.notifyListeners()
  }

  /** Run `task` after every earlier storage operation, whether or not it failed. */
  private serialized(task: () => Promise<void>): Promise<void> {
    const run = this.writes.then(task)
    this.writes = run.catch(() => {})
    return run
  }

  /**
   * Point the in-memory queue at the identity that is unlocked now. Another
   * identity's operations are never carried over: they were persisted under
   * their owner's key when queued, and replaying them here would send them
   * under this identity's session. Returns the identity, or null while none
   * has unlocked.
   */
  private bind(): string | null {
    const owner = this.identity()
    if (owner === null || owner === this.owner) return this.owner
    const droppedOperations = this.queue.length > 0
    this.owner = owner
    this.queue = []
    this.legacyResolved = false
    this.sealed = this.storage.getItem(offlineQueueStorageKey(owner))
    this.sealedIsLegacy = false
    if (this.sealed === null) {
      // No queue of its own yet: a pre-scoping blob may be this identity's.
      this.sealed = this.storage.getItem(LEGACY_STORAGE_KEY)
      this.sealedIsLegacy = this.sealed !== null
    }
    this.setUnreadable(null)
    if (droppedOperations) this.notifyListeners()
    return owner
  }

  private setUnreadable(error: OfflineQueueStorageError | null): void {
    if (this.unreadableError === error) return
    this.unreadableError = error
    for (const listener of this.unreadableListeners) {
      try {
        listener(error)
      } catch {
        // Ignore listener errors
      }
    }
  }

  /** Write the current queue to storage, sealed. Rejects if it could not be. */
  private persist(): Promise<void> {
    const owner = this.owner
    return this.serialized(() => this.write(owner))
  }

  /**
   * Seal the queue under `owner`'s own key. Runs inside the serialised chain.
   * The identity is re-checked after every await: `bind()` may have moved on to
   * another identity meanwhile, and the in-memory queue is then theirs — writing
   * it under `owner`'s key would corrupt `owner`'s blob.
   */
  private async write(owner: string | null): Promise<void> {
    const changed = () => new OfflineQueueStorageError(
      'Could not seal the offline queue',
      new Error('the device identity changed before the queue was saved'),
    )
    // The seal uses whichever key is loaded, so it must be `owner`'s and not only
    // `owner`'s queue: another identity may have unlocked without `bind()` running yet.
    const isOwners = () => owner !== null && owner === this.owner && [owner, null].includes(this.identity())
    if (owner === null || !isOwners()) throw changed()
    // A persisted queue not yet read must be merged first, or this write
    // would replace operations from the previous session.
    await this.openSealed()
    if (!isOwners()) throw changed()
    const storageKey = offlineQueueStorageKey(owner)
    if (this.queue.length === 0) {
      this.storage.removeItem(storageKey)
      this.dropResolvedLegacy()
      return
    }
    let sealed: string
    try {
      sealed = await this.sealer.seal(JSON.stringify(this.queue))
    } catch (cause) {
      throw new OfflineQueueStorageError('Could not seal the offline queue', cause)
    }
    if (!isOwners()) throw changed()
    this.storage.setItem(storageKey, sealed)
    this.dropResolvedLegacy()
  }

  /** Remove the legacy blob once its content lives under (or was discarded from) an identity's own key. */
  private dropResolvedLegacy(): void {
    if (!this.legacyResolved) return
    this.storage.removeItem(LEGACY_STORAGE_KEY)
    this.legacyResolved = false
  }

  private async openSealed(): Promise<void> {
    const sealed = this.sealed
    const owner = this.owner
    if (sealed === null) return
    let persisted: QueuedOperation[]
    try {
      persisted = parseQueue(await this.sealer.open(sealed))
    } catch (cause) {
      const error = new OfflineQueueStorageError('Could not open the persisted offline queue', cause)
      // The blob is this identity's own, so this is not a stale key from
      // someone else: report it where the user can act on it.
      if (this.owner === owner) this.setUnreadable(error)
      throw error
    }
    // The identity changed while the open was in flight: `persisted` is another
    // identity's queue and must not be merged into this one.
    if (this.owner !== owner) return
    const persistedIds = new Set(persisted.map(op => op.id))
    this.queue = [...persisted, ...this.queue.filter(op => !persistedIds.has(op.id))]
    if (this.sealedIsLegacy) this.legacyResolved = true
    this.sealed = null
    this.sealedIsLegacy = false
    this.setUnreadable(null)
    this.notifyListeners()
  }

  private notifyListeners(): void {
    const snapshot = [...this.queue]
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Ignore listener errors
      }
    }
  }
}

/** Singleton offline queue instance */
export const offlineQueue = new OfflineQueue()

// The persisted queue opens with the device key, so it is read on unlock (and
// at once if the key is already unlocked). A queue that will not open is a
// defect — it is reported, not discarded.
function hydrateOnUnlock(): void {
  offlineQueue.hydrate().catch((err: unknown) => {
    console.error('[offline-queue] persisted queue could not be opened', err)
  })
}
onUnlock(hydrateOnUnlock)
if (isUnlocked()) hydrateOnUnlock()

/**
 * Determine if a failed fetch should be queued for offline replay.
 * Only write operations (POST, PUT, PATCH, DELETE) are eligible.
 */
export function isQueueableMethod(method: string): boolean {
  const upper = method.toUpperCase()
  return upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE'
}

/**
 * Determine if an error is a network connectivity error (offline).
 */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof TypeError && err.message.includes('fetch')) return true
  if (err instanceof TypeError && err.message.includes('network')) return true
  if (err instanceof TypeError && err.message.includes('Failed to fetch')) return true
  if (err instanceof DOMException && err.name === 'AbortError') return false // Intentional abort
  if (!navigator.onLine) return true
  return false
}
