import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../types'
import { authenticateRequest, isAuthUnavailable, parseAuthHeader, parseSessionHeader, validateToken } from '../lib/auth'
import type { AuthSuccess } from '../lib/auth'
import { resolveAccountPermissions, resolvePermissions, permissionGranted } from '@shared/permissions'
import { createLogger } from '../lib/logger'
import { incError } from '../lib/error-counter'
import { AUTH_UNAVAILABLE_CODE, type AuthUnavailableResponse } from '@protocol/schemas/common'

const log = createLogger('auth')

/** Seconds a client should wait before retrying after an auth-backend outage. */
const AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS = 5

/** The retryable answer when the caller's credentials could not be checked at all. */
export function authUnavailable(c: Context<AppEnv>): Response {
  incError('storage')
  c.header('Retry-After', String(AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS))
  const body: AuthUnavailableResponse = { error: 'Service temporarily unavailable', code: AUTH_UNAVAILABLE_CODE }
  return c.json(body, 503)
}

export const auth = createMiddleware<AppEnv>(async (c, next) => {
  const services = c.get('services')
  const requestId = c.get('requestId')
  const reqLog = requestId ? log.child({ requestId }) : log

  const result = await authenticateRequest(c.req.raw, services.identity)
  // Why authentication failed — for the log line below. The client never sees
  // it (uniform 401), so it names the real cause, e.g. `unregistered_pubkey`
  // for a correctly-signed request from a never-enrolled key (#1700).
  const failureReason = result.ok ? undefined : result.reason
  let authResult: AuthSuccess | null = result.ok ? result : null

  // Store session token if session-based auth was used. A renewal rotates the
  // token inside validateSession, so the header's token no longer names a row:
  // route code that revokes or compares "this session" needs the rotated one.
  const authHeader = c.req.header('Authorization') ?? null
  const sessionToken = parseSessionHeader(authHeader)
  if (sessionToken) {
    c.set('sessionToken', authResult?.newSessionToken ?? sessionToken)
  }

  // If the session token was rotated during renewal, tell the client the new token
  // so they can update their stored credential and avoid a forced re-authentication.
  if (authResult?.newSessionToken) {
    c.header('X-New-Session-Token', authResult.newSessionToken)
  }

  // "Could not check" is not "failed the check" (#2173): when the session
  // store, nonce store or user table is unreachable nothing is known about the
  // caller. A 401 here is read by every client as session expiry and signs the
  // volunteer out mid-call, so it is a retryable 503 and counts as a storage
  // fault — never an auth failure, which would also bury real credential
  // stuffing under outage noise in the auth-failure alerts.
  if (!result.ok && isAuthUnavailable(result.reason)) {
    reqLog.error('Auth backend unavailable', {
      reason: result.reason,
      method: c.req.method,
      path: new URL(c.req.url).pathname,
    })
    return authUnavailable(c)
  }

  // Dev-mode signature bypass: explicit opt-in via DEV_AUTH_BYPASS=true env var.
  // Only active when ENVIRONMENT=development AND DEV_AUTH_BYPASS=true.
  // Handles mobile E2E tests where cross-architecture crypto may fail verification.
  // Still validates token format and freshness — only bypasses signature verification.
  // Does NOT auto-register unknown pubkeys — unregistered keys still get 401.
  if (!authResult && c.env.ENVIRONMENT === 'development' && c.env.DEV_AUTH_BYPASS === 'true') {
    const devAuthHeader = c.req.header('Authorization') ?? null
    const authPayload = parseAuthHeader(devAuthHeader)
    if (authPayload?.pubkey && validateToken(authPayload) && !(await services.identity.isDeviceKeyRevoked(authPayload.pubkey))) {
      const user = await services.identity.getUserInternal(authPayload.pubkey)
      if (user && user.active !== false) {
        authResult = { pubkey: authPayload.pubkey, user, devicePubkey: authPayload.pubkey.toLowerCase() }
        reqLog.warn('DEV_AUTH_BYPASS active — signature verification skipped', {
          pubkeyPrefix: authPayload.pubkey.slice(0, 8),
        })
      }
    }
  }

  if (!authResult) {
    // Log auth failure with minimal non-PII info
    const authHeader = c.req.header('Authorization') ?? null
    const authPayload = parseAuthHeader(authHeader)

    const pubkeyPrefix = authPayload?.pubkey?.slice(0, 8) || undefined
    const method = c.req.method
    const path = new URL(c.req.url).pathname

    reqLog.warn('Auth failed', {
      // The reason authenticateRequest computed, never a guess from the shape
      // of the credentials — "payload parsed" used to be logged as
      // `signature_verification_failed` even when the signature verified and
      // the key was simply never enrolled (#1700).
      reason: failureReason ?? 'missing_credentials',
      pubkeyPrefix,
      method,
      path,
    })

    incError('auth')
    return c.json({ error: 'Authentication failed' }, 401)
  }

  // Defensive: if this is the ADMIN_PUBKEY user but their roles have been
  // downgraded (e.g., race in test-add-hub-member recreated them as volunteer),
  // restore role-super-admin before resolving permissions.
  const adminPubkey = c.env?.ADMIN_PUBKEY as string | undefined
  if (adminPubkey && authResult.pubkey === adminPubkey &&
      !authResult.user.roles.includes('role-super-admin')) {
    reqLog.warn('Admin user missing role-super-admin — restoring', {
      pubkeyPrefix: authResult.pubkey.slice(0, 8),
      currentRoles: authResult.user.roles,
    })
    try {
      await services.identity.updateUser(authResult.pubkey, { roles: ['role-super-admin'] }, true)
      authResult.user.roles = ['role-super-admin']
    } catch (e) {
      reqLog.error('Failed to restore admin role', { error: e })
    }
  }

  // Load all roles from RolesService
  const { roles: allRoles } = await services.roles.getRoles()

  // Resolve effective permissions from user's role IDs
  const permissions = resolvePermissions(authResult.user.roles, allRoles)

  c.set('pubkey', authResult.pubkey)
  c.set('devicePubkey', authResult.devicePubkey)
  c.set('user', authResult.user)
  c.set('permissions', permissions)
  c.set('allRoles', allRoles)

  // WebAuthn enforcement: if enabled, require passkey registration.
  // "Admin" means an admin ANYWHERE — a hub admin whose authority is purely
  // hub-scoped must not escape the admin passkey requirement.
  const webauthnSettings = await services.identity.getWebAuthnSettings()
  const isAdmin = permissionGranted(
    resolveAccountPermissions(authResult.user.roles, authResult.user.hubRoles ?? [], allRoles),
    'settings:manage',
  )
  // Strict boolean check: DB may store {}, null values, or undefined fields — only enforce
  // when the setting is explicitly `true`, not merely truthy.
  const webauthnRequired = isAdmin ? webauthnSettings.requireForAdmins === true : webauthnSettings.requireForUsers === true

  if (webauthnRequired) {
    const { credentials } = await services.identity.getWebAuthnCredentials(authResult.pubkey)
    if (credentials.length === 0) {
      // Allow access to: GET /auth/me, WebAuthn routes, logout, and the caller's
      // own identity initialisation (sigchain genesis + PUK envelope), which
      // onboarding performs before the user can register a passkey (#1050).
      // The identity routes are self-only, and a session without a passkey
      // may already register one, so this grants nothing the gate withholds.
      // Block everything else so the user can register a passkey
      const path = new URL(c.req.url).pathname
      const allowedPaths = ['/api/auth/me', '/api/auth/me/logout', '/api/webauthn', '/api/puk/']
      const isAllowed = allowedPaths.some(p => path.startsWith(p))
        || path === `/api/users/${authResult.pubkey}/sigchain`
      if (!isAllowed) {
        return c.json({ error: 'WebAuthn registration required', code: 'WEBAUTHN_REQUIRED' }, 403)
      }
    }
  }

  await next()
})
