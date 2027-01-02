import * as keyManager from '../key-manager'
import { createAuthToken } from '../platform'
import { APP_API_VERSION, emitUpdateRequired } from '../version'
import { offlineQueue, isQueueableMethod, isQueueablePath, isNetworkError as isOfflineNetworkError } from '../offline-queue'
import { getApiUrl, getApiPath, needsServerAddress } from '../api-config'
import { netFetch } from '../net'
import { AUTH_UNAVAILABLE_CODE, HUB_NOT_FOUND_CODE } from '@protocol/schemas/common'

// Auth expiry callback — set by AuthProvider to handle 401s reactively
let onAuthExpired: (() => void) | null = null
export function setOnAuthExpired(cb: (() => void) | null) { onAuthExpired = cb }

/**
 * Invoke the registered auth-expiry callback. Exported so domain modules that
 * perform their own raw `netFetch` (uploads/downloads that need streaming
 * bodies, not JSON) can react to a 401 the same way `request()` does.
 */
export function notifyAuthExpired(): void { onAuthExpired?.() }

// Hub-gone callback — set by ConfigProvider so a hub the server says does not
// exist leaves the membership snapshot at once, instead of being polled until
// the next slow membership refresh.
let onHubGone: ((hubId: string) => void) | null = null
export function setOnHubGone(cb: ((hubId: string) => void) | null) { onHubGone = cb }

/** Invoke the registered hub-gone callback — see `notifyAuthExpired` for why this is exported. */
export function notifyHubGone(hubId: string): void { onHubGone?.(hubId) }

// Monotonic timestamp: ensures each auth token gets a unique timestamp even when
// multiple requests fire within the same millisecond. The server's nonce replay
// protection rejects duplicate Ed25519 signatures (which are deterministic), so
// two requests with identical timestamp+method+path would produce the same sig
// and the second would be rejected as a replay.
let lastAuthTimestamp = 0
function monotoneNow(): number {
  const now = Date.now()
  lastAuthTimestamp = now > lastAuthTimestamp ? now : lastAuthTimestamp + 1
  return lastAuthTimestamp
}

const SESSION_TOKEN_KEY = 'llamenos-session-token'

/**
 * Whether this device holds a session it could authenticate with right now: a
 * server to hold it with, and a session token or an unlocked device key. A session
 * belongs to a server, so with the first-run screen up (no address configured)
 * there is none even if a token is still in sessionStorage — whatever left it
 * there has not finished tearing it down (`endServerSession`).
 */
export function holdsSession(): boolean {
  if (needsServerAddress()) return false
  return sessionStorage.getItem(SESSION_TOKEN_KEY) !== null || keyManager.isUnlocked()
}

export async function getAuthHeaders(method: string, apiPath: string): Promise<Record<string, string>> {
  // Prefer session token if available (WebAuthn-based sessions)
  const sessionToken = sessionStorage.getItem(SESSION_TOKEN_KEY)
  if (sessionToken) {
    return { 'Authorization': `Session ${sessionToken}` }
  }
  // Use CryptoState for Schnorr auth if unlocked
  if (keyManager.isUnlocked()) {
    try {
      // No nonce argument: Rust generates and signs its own, and returns it
      // inside the token JSON that travels in the Bearer header.
      const token = await createAuthToken(monotoneNow(), method, getApiPath(apiPath))
      return { 'Authorization': `Bearer ${token}` }
    } catch {
      return {}
    }
  }
  return {}
}

/**
 * Auth headers for a write the offline queue replays: signed by `author`'s device
 * key, or none at all. A session token is never used, because it does not say
 * whose session it is. Throws while the key is locked, and if the key that signed
 * is another identity's.
 */
export async function getAuthHeadersForReplay(method: string, path: string, author: string): Promise<Record<string, string>> {
  if (!keyManager.isUnlocked()) throw new NoSessionError(path)
  const token = await createAuthToken(monotoneNow(), method, getApiPath(path.split('?')[0]))
  if (JSON.parse(token).pubkey !== author) throw new Error(`The device key no longer belongs to the author of ${method} ${path}`)
  return { 'Authorization': `Bearer ${token}` }
}

// Activity tracking callback — set by AuthProvider
let onApiActivity: (() => void) | null = null
export function setOnApiActivity(cb: (() => void) | null) { onApiActivity = cb }

/** Invoke the registered activity callback — see `notifyAuthExpired` for why this is exported. */
export function notifyApiActivity(): void { onApiActivity?.() }

export const REQUEST_TIMEOUT_MS = 15_000
export const MAX_RETRIES = 3
const BASE_RETRY_DELAY = 500

/**
 * The longest a server's `Retry-After` is honoured for, per attempt. The wait is
 * the server's to ask for and the user's to bound: a volunteer mid-call cannot be
 * held behind an unbounded wait, and a hostile or misconfigured proxy must not be
 * able to park the client for an hour. With `MAX_RETRIES` attempts the worst case
 * for one request is `MAX_RETRIES * MAX_RETRY_AFTER_MS`, after which the error
 * reaches the caller.
 */
export const MAX_RETRY_AFTER_MS = 10_000

export function isRetryable(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || status === 429
}

/**
 * The wait a response's `Retry-After` asks for, in ms, capped at
 * `MAX_RETRY_AFTER_MS`. Accepts delta-seconds and an HTTP-date (RFC 9110 §10.2.3);
 * `undefined` when absent or unusable, in which case the caller backs off on its own.
 */
export function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get('Retry-After')?.trim()
  if (!raw) return undefined
  // An HTTP-date names a weekday and month; a bare signed number is not one, whatever Date.parse makes of it.
  const seconds = /^\d+$/.test(raw) ? Number(raw) : /^[A-Za-z]{3},/.test(raw) ? (Date.parse(raw) - Date.now()) / 1000 : NaN
  if (!Number.isFinite(seconds)) return undefined
  return Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_AFTER_MS)
}

/**
 * How long to wait before retry number `attempt` (1-based): what the server asked
 * for if it said, else exponential backoff. Jittered either way so that every
 * client the same outage released does not return in the same instant.
 */
export function retryDelayMs(attempt: number, serverHintMs?: number): number {
  const base = serverHintMs ?? BASE_RETRY_DELAY * Math.pow(2, attempt - 1)
  return base + Math.random() * 200
}

/**
 * Whether a response is the server refusing a request before any handler ran
 * because it could not check the caller's credentials (#2173) — a `503` carrying
 * `AUTH_UNAVAILABLE_CODE`. Nothing was done, so retrying is safe for every method,
 * writes included; that is what separates it from a plain 503, which a handler can
 * return part-way through and which is retried only for idempotent methods.
 *
 * This is never a verdict on the session: only a 401 ends one.
 */
export function isAuthUnavailableAnswer(status: number, body: string): boolean {
  if (status !== 503) return false
  try {
    return (JSON.parse(body) as { code?: unknown }).code === AUTH_UNAVAILABLE_CODE
  } catch {
    return false
  }
}

/** Check response headers for version mismatch and emit update-required if needed. */
function checkVersionHeaders(res: Response): void {
  const minVersion = res.headers.get('X-Min-Version')
  const currentVersion = res.headers.get('X-Current-Version')
  if (minVersion && parseInt(minVersion, 10) > APP_API_VERSION) {
    emitUpdateRequired({
      minVersion: parseInt(minVersion, 10),
      currentVersion: currentVersion ? parseInt(currentVersion, 10) : parseInt(minVersion, 10),
    })
  }
}

/**
 * Options of `request` beyond `RequestInit`.
 *
 * `queueOffline: false` says this write is background work that re-derives
 * itself from a fresh read once the network is back, so a copy replayed later
 * would only be stale: when the network is down it fails with a
 * `NetworkError` instead of joining the offline queue. A write the user made
 * and expects to arrive (a note, a message) keeps the default.
 */
export type RequestOptions = RequestInit & { retries?: number; queueOffline?: boolean }

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { queueOffline = true, ...init } = options
  const method = ((options.method as string) || 'GET').toUpperCase()
  const isIdempotent = method === 'GET' || method === 'HEAD'
  const maxRetries = options.retries ?? (isIdempotent ? MAX_RETRIES : 0)
  // A request the server refused before running (`isAuthUnavailableAnswer`) is safe
  // to repeat whatever its method, so a write — answering a call — rides out an
  // outage of the auth backend instead of failing on it.
  const maxRefusedRetries = options.retries ?? MAX_RETRIES

  // Whose write this is, read before it is signed: by the time it fails, another
  // identity may have unlocked, and it must not be queued for them.
  const author = offlineQueue.author()

  // Strip query params from path for auth token signing (server uses url.pathname)
  const pathOnly = path.split('?')[0]

  let lastError: Error | null = null
  // The wait the last retryable answer asked for (`Retry-After`), spent before the next attempt.
  let serverHintMs: number | undefined
  for (let attempt = 0; attempt <= Math.max(maxRetries, maxRefusedRetries); attempt++) {
    if (attempt > 0) {
      await new Promise(r => setTimeout(r, retryDelayMs(attempt, serverHintMs)))
      serverHintMs = undefined
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

    try {
      // A hub's routes answer only to a signed-in caller. Without a session the
      // answer is a certain 401 (the server authenticates before it looks for the
      // hub), and a console error with it — so the request is not made. The check
      // is "do we hold a session", never "is this the active hub": a member hub the
      // UI is not showing is still asked (multi-hub axiom).
      if (isHubScopedPath(pathOnly) && !holdsSession()) throw new NoSessionError(path)
      const authHeaders = await getAuthHeaders(method, pathOnly)
      if (isHubScopedPath(pathOnly) && !('Authorization' in authHeaders)) throw new NoSessionError(path)
      const headers = {
        'Content-Type': 'application/json',
        'X-API-Version': String(APP_API_VERSION),
        ...authHeaders,
        ...options.headers,
      }
      const res = await netFetch(getApiUrl(path), {
        ...init,
        headers,
        signal: controller.signal,
      })

      // Check version headers on every response (even errors)
      checkVersionHeaders(res)

      if (!res.ok) {
        if (res.status === 426) {
          // Server requires a newer client — update-required already emitted via checkVersionHeaders
          const body = await res.text()
          throw new ApiError(res.status, body)
        }
        const body = await res.text()
        // Only trigger session expiry when the request actually carried credentials
        // AND the server has rejected us on the FINAL attempt. Nonce replay (deterministic
        // Ed25519 sigs hitting the server's replay window) can cause transient 401s that
        // succeed on retry with a fresh timestamp, so we always retry once before declaring
        // the session expired.
        if (res.status === 401 && !path.startsWith('/auth/') && 'Authorization' in headers) {
          if (attempt < Math.max(maxRetries, 1)) {
            lastError = new ApiError(res.status, body)
            continue
          }
          onAuthExpired?.()
        }
        const err = new ApiError(res.status, body)
        if (isHubNotFound(err)) {
          const goneHubId = hubIdOfPath(pathOnly)
          if (goneHubId) notifyHubGone(goneHubId)
        }
        // A 5xx is the server failing, never the session ending: it reaches neither
        // `onAuthExpired` above nor the caller as anything but this error once the
        // bounded retries are spent.
        const retriesAllowed = isAuthUnavailableAnswer(res.status, body) ? maxRefusedRetries : isRetryable(res.status) ? maxRetries : 0
        if (attempt < retriesAllowed) {
          lastError = err
          serverHintMs = retryAfterMs(res)
          continue
        }
        throw err
      }

      onApiActivity?.()

      // On successful request, attempt to replay any queued offline operations
      if (offlineQueue.pendingCount > 0 && navigator.onLine) {
        // Fire-and-forget replay — don't block the current request. Replay
        // handles network and HTTP failures per operation; it rejects only when
        // the queue cannot be read or written, which is a defect to report.
        offlineQueue.replay(getAuthHeadersForReplay).catch((replayErr: unknown) => {
          console.error('[offline-queue] replay could not persist the queue', replayErr)
        })
      }

      // 204 No Content (and 205) carry no body, and several routes use them —
      // `/devices/register`, `/devices/voip-token`, `DELETE /sessions/:id`.
      // `res.json()` on an empty body throws a SyntaxError, which surfaced as
      // "device encryption key registration failed" on a registration the
      // server had already accepted.
      if (res.status === 204 || res.status === 205) return undefined as T
      const text = await res.text()
      return (text ? JSON.parse(text) : undefined) as T
    } catch (err) {
      if (err instanceof ApiError) throw err
      if (err instanceof OfflineQueuedError) throw err
      if (err instanceof NoSessionError) throw err
      // Network error or timeout — retry if idempotent
      lastError = err instanceof Error ? err : new Error(String(err))
      if (attempt < maxRetries) continue
      // If this is a network error and the operation is queueable, add to offline queue
      if (queueOffline && isOfflineNetworkError(lastError) && isQueueableMethod(method) && isQueueablePath(path)) {
        const body = options.body ? (typeof options.body === 'string' ? options.body : null) : null
        // Rejects (and the operation is not queued) if it cannot be persisted —
        // that error reaches the caller instead of a false "queued".
        await offlineQueue.enqueue(path, method, body, author)
        throw new OfflineQueuedError(path, method)
      }
      throw new NetworkError(lastError.message, lastError)
    } finally {
      clearTimeout(timeout)
    }
  }

  throw lastError ?? new Error('Request failed')
}

export class ApiError extends Error {
  constructor(public status: number, public body: string) {
    super(`API error ${status}: ${body}`)
    this.name = 'ApiError'
  }
}

/**
 * Whether `err` is the server saying the hub itself does not exist — as opposed
 * to a 404 for a resource inside it (a hub key this user has no wrap of, say), a
 * 403, or an update that matched nothing.
 *
 * Decided by the typed `code` of the error body (`hubNotFoundResponseSchema`,
 * `@protocol/schemas`), never by its English `error` prose: the message may be
 * reworded or translated, the code may not. Both the 404 status and the code are
 * required, so no permission-shaped answer can make a client forget a hub.
 */
export function isHubNotFound(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && getApiErrorCode(err) === HUB_NOT_FOUND_CODE
}

/**
 * Extract the machine-readable `code` from an ApiError's JSON body, if present.
 * Server error responses follow `errorResponseSchema` (`@protocol/schemas`):
 * `{ error: string, code?: string, ... }`. Returns undefined for non-ApiErrors,
 * unparseable bodies, or bodies without a `code` field — callers should always
 * fall back to a generic error message in that case.
 */
export function getApiErrorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined
  try {
    const parsed = JSON.parse(err.body) as { code?: string }
    return parsed.code
  } catch {
    return undefined
  }
}

/**
 * A hub-scoped request was asked for while this device holds no session: signed
 * out, locked, or the first-run screen has taken over. Nothing was sent. Work that
 * started under a session and outlived it (a hub-key sync, a poll) ends on this
 * rather than reporting a failure — the next session starts it again.
 */
export class NoSessionError extends Error {
  constructor(public path: string) {
    super(`No session for ${path}`)
    this.name = 'NoSessionError'
  }
}

/** The hub id in a `/hubs/:id/…` path, if it is one. */
function hubIdOfPath(pathOnly: string): string | undefined {
  return /^\/hubs\/([^/]+)/.exec(pathOnly)?.[1]
}

/** Every route under `/hubs` sits behind the server's authentication. */
function isHubScopedPath(pathOnly: string): boolean {
  return pathOnly.startsWith('/hubs/')
}

export class NetworkError extends Error {
  constructor(message: string, public cause?: Error) {
    super(message)
    this.name = 'NetworkError'
  }
}

/** Returns true if the error is a network/connectivity issue (not a server-side error). */
export function isNetworkError(err: unknown): err is NetworkError {
  return err instanceof NetworkError
}

/**
 * Whether a write that failed with `err` may have been done all the same: its
 * answer was lost, or is the server's own failure rather than a refusal.
 */
export function isOutcomeUnknown(err: unknown): boolean {
  return isNetworkError(err) || (err instanceof ApiError && (err.status === 408 || err.status >= 500))
}

/**
 * Whether `err` says only that a request was never answered: the server could
 * not be reached (offline, a dropped connection) or no session holds. Background
 * work that retries on its own treats this as a deferral, not a failure — it
 * says nothing about the server's state, and while the app is offline it is the
 * expected outcome of every request. A server's answer (any `ApiError`) or a
 * local failure is never a deferral.
 */
export function isDeferredRequest(err: unknown): boolean {
  return isNetworkError(err) || err instanceof NoSessionError
}

/**
 * Thrown when a write operation is queued for offline replay instead of failing.
 * Callers can check for this to show "saved for later" UI instead of an error.
 */
export class OfflineQueuedError extends Error {
  constructor(public path: string, public method: string) {
    super(`Operation queued for offline replay: ${method} ${path}`)
    this.name = 'OfflineQueuedError'
  }
}

// --- Hub context for hub-scoped API calls ---

let activeHubId: string | null = null
const activeHubListeners = new Set<() => void>()
export function setActiveHub(id: string | null) {
  if (activeHubId === id) return
  activeHubId = id
  for (const listener of activeHubListeners) listener()
}
export function getActiveHub(): string | null { return activeHubId }

/**
 * Be told when the active hub changes — including when it is cleared without the
 * React hub context noticing (`endServerSession()`). `useHubOwned` subscribes so
 * that rows loaded in one hub can never stay on screen once that hub is not active.
 */
export function subscribeActiveHub(listener: () => void): () => void {
  activeHubListeners.add(listener)
  return () => { activeHubListeners.delete(listener) }
}

/** Prefix a path with the active hub scope. No-op when no hub is active. */
export function hp(path: string): string {
  return activeHubId ? `/hubs/${activeHubId}${path}` : path
}

/** A hub-owned resource was asked for with no hub to ask it in (#2395). */
export class NoActiveHubError extends Error {
  constructor(public path: string) {
    super(`No hub selected for ${path}`)
    this.name = 'NoActiveHubError'
  }
}

/**
 * Prefix a hub-owned path with the active hub. Notes, reports, contacts and the
 * audit log have no unscoped route (#2395): unlike `hp()`, this never falls back
 * to the bare path — the server refuses it, and a request with no hub in it
 * would be a request for every hub's rows. Throws `NoActiveHubError` instead.
 */
export function activeHubPath(path: string): string {
  if (!activeHubId) throw new NoActiveHubError(path)
  return hubPath(activeHubId, path)
}

/**
 * Prefix a path with an explicit hub scope, independent of the active hub.
 * Use this for anything that belongs to a specific hub regardless of what the
 * user is browsing — incoming calls, conversations, notifications (multi-hub axiom).
 */
export function hubPath(hubId: string, path: string): string {
  return `/hubs/${hubId}${path}`
}

// --- Public config (no auth) ---

/**
 * The UNAUTHENTICATED pre-login config. It carries no hub roster and no
 * `defaultHubId` (#1710) — hubs come from the authenticated `listHubs()`,
 * filtered by the server to the caller's memberships.
 */
export async function getConfig() {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await netFetch(getApiUrl('/config'), {
      headers: { 'X-API-Version': String(APP_API_VERSION), 'Cache-Control': 'no-cache' },
      signal: controller.signal,
    })
    if (!res.ok) return { hotlineName: 'Hotline', hotlineNumber: '', channels: undefined, setupCompleted: undefined }
    checkVersionHeaders(res)
    return res.json() as Promise<{
      hotlineName: string
      hotlineNumber: string
      channels?: import('@shared/types').EnabledChannels
      setupCompleted?: boolean
      adminPubkey?: string
      needsBootstrap?: boolean
      serverPubkey?: string
      wsRelayUrl?: string
      apiVersion?: number
      minApiVersion?: number
      sentryDsn?: string
      defaultPhoneCountry?: string
    }>
  } catch {
    return { hotlineName: 'Hotline', hotlineNumber: '', channels: undefined, setupCompleted: undefined }
  } finally {
    clearTimeout(timeout)
  }
}
