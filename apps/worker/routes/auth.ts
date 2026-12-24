import { Hono } from 'hono'
import { RESTORE_HOLD_STATUS, restoreHoldError, restoreHoldRefusesSignIn } from '../lib/restore-hold'
import { serviceErrorBody } from '../services/service-error'
import { restoreHoldResponseSchema } from '@protocol/schemas/common'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { routeRateLimitClient } from '../lib/route-rate-limit'
import { checkRateLimit } from '../lib/helpers'
import { consumeAuthToken, verifyAuthToken } from '../lib/auth'
import { auth as authMiddleware, authUnavailable } from '../middleware/auth'
import { checkPermission } from '../middleware/permission-guard'
import { loginBodySchema, bootstrapBodySchema, profileUpdateBodySchema, availabilityBodySchema, transcriptionToggleBodySchema } from '@protocol/schemas/auth'
import { loginResponseSchema, meResponseSchema } from '@protocol/schemas/auth'
import { okResponseSchema } from '@protocol/schemas/common'
import { publicErrors, authErrors } from '../openapi/helpers'
import { audit } from '../services/audit'
import { getConnectionManager } from '../lib/ws-manager'
import { getPrimaryRole, resolveAccountPermissions, resolveAllRoleIds } from '@shared/permissions'
import { serverEventKey } from '@llamenos/crypto/ffi'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import { currentEpoch as currentEventEpoch, EVENT_EPOCH_SECONDS } from '../lib/ws-events'
import { activeMemberHubIds } from '../lib/member-hubs'
import { transitionalInstanceRecipient } from '../lib/hpke-recipient'

const auth = new Hono<AppEnv>()

// --- Login (no auth) ---
auth.post('/login',
  describeRoute({
    tags: ['Auth'],
    summary: 'Authenticate with Schnorr signature',
    responses: {
      200: {
        description: 'Login successful',
        content: {
          'application/json': {
            schema: resolver(loginResponseSchema),
          },
        },
      },
      ...publicErrors,
      423: {
        description: 'Every hub of the user is on a restore hold and they manage roles in none (#3729 rule 7)',
        content: { 'application/json': { schema: resolver(restoreHoldResponseSchema) } },
      },
    },
  }),
  validator('json', loginBodySchema),
  async (c) => {
    const services = c.get('services')

    // Rate limit login attempts by client — always enforced (security audit
    // Epic A), and never exempt for anybody: `routeRateLimitClient` lets the
    // end-to-end harness say WHICH client it is, so each scenario gets its own
    // bucket, but the 5/min inside that bucket still binds.
    const ipKey = `auth-login:${routeRateLimitClient(c)}`
    const limited = await checkRateLimit(services.rateLimits, ipKey, 5)
    if (limited) {
      return c.json({ error: 'Too many login attempts. Try again later.' }, 429)
    }

    const body = c.req.valid('json')

    // Per-pubkey failed attempt tracking — prevents targeted brute force
    const pubkeyKey = `auth-login-pk:${body.pubkey.slice(0, 16)}`
    const pubkeyLimited = await checkRateLimit(services.rateLimits, pubkeyKey, 5)
    if (pubkeyLimited) {
      return c.json({ error: 'Too many login attempts. Try again later.' }, 429)
    }

    // Verify Ed25519 auth token signature before returning any user information
    const url = new URL(c.req.url)
    const authPayload = { pubkey: body.pubkey, timestamp: body.timestamp, token: body.token, nonce: body.nonce }
    const isValid = await verifyAuthToken(authPayload, c.req.method, url.pathname)
    if (!isValid) return c.json({ error: 'Authentication failed' }, 401)

    // A signed request is single-use here as on every authenticated route, so a
    // captured sign-in cannot be sent again while its timestamp is still fresh.
    const consumed = await consumeAuthToken(authPayload, services.identity)
    if (consumed === 'nonce_store_unavailable') return authUnavailable(c)
    if (consumed !== 'consumed') return c.json({ error: 'Authentication failed' }, 401)

    try {
      // The same refusal as every other failure (#3945): a revoked device's key,
      // a published sample key and a key nobody holds all resolve to no user,
      // and the answer reveals nothing about which it was.
      if (await services.identity.isDeviceKeyRevoked(body.pubkey)) return c.json({ error: 'Authentication failed' }, 401)
      const volunteer = await services.identity.getUserInternal(body.pubkey)

      // A deactivated account gets the same answer as an unknown key, before the
      // role restore below can touch it.
      if (!volunteer || !volunteer.active) return c.json({ error: 'Authentication failed' }, 401)

      // The restore hold (#3729 rule 7): a member removed since the backup is
      // listed again until their removal is replayed. Said after the signature
      // checked out, so it tells only the key's holder that the hub is held.
      if (await restoreHoldRefusesSignIn(services, volunteer)) {
        return c.json(serviceErrorBody(restoreHoldError('Sign-in is paused')), RESTORE_HOLD_STATUS)
      }

      // Defensive: if this pubkey matches ADMIN_PUBKEY but has lost its admin role
      // (e.g., due to a race condition during test-reset), restore it immediately.
      // This prevents the admin from being locked out with volunteer-level access.
      if (c.env.ADMIN_PUBKEY && body.pubkey === c.env.ADMIN_PUBKEY &&
          !volunteer.roles.includes('role-super-admin')) {
        await services.identity.updateUser(body.pubkey, { roles: ['role-super-admin'] }, true)
        return c.json({ ok: true, roles: ['role-super-admin'] })
      }

      // Account-wide, like /auth/me — never used to authorise.
      return c.json({ ok: true, roles: resolveAllRoleIds(volunteer.roles, volunteer.hubRoles ?? []) })
    } catch {
      return c.json({ error: 'Authentication failed' }, 401)
    }
  },
)

// --- Bootstrap (no auth — one-shot admin registration) ---
auth.post('/bootstrap',
  describeRoute({
    tags: ['Auth'],
    summary: 'One-shot admin bootstrap registration',
    responses: {
      200: {
        description: 'Bootstrap successful',
        content: {
          'application/json': {
            schema: resolver(loginResponseSchema),
          },
        },
      },
      ...publicErrors,
    },
  }),
  validator('json', bootstrapBodySchema),
  async (c) => {
    const services = c.get('services')

    // Rate limit bootstrap by client — always enforced (security audit Epic A)
    const limited = await checkRateLimit(services.rateLimits, `auth-bootstrap:${routeRateLimitClient(c)}`, 3)
    if (limited) {
      return c.json({ error: 'Too many attempts. Try again later.' }, 429)
    }

    const body = c.req.valid('json')

    // Verify Ed25519 auth token signature — proves caller owns the private key
    const bootstrapUrl = new URL(c.req.url)
    const isValid = await verifyAuthToken({ pubkey: body.pubkey, timestamp: body.timestamp, token: body.token, nonce: body.nonce }, c.req.method, bootstrapUrl.pathname)
    if (!isValid) return c.json({ error: 'Authentication failed' }, 401)
    // Every route that acts on an Ed25519 signature refuses a revoked device key (#3945).
    if (await services.identity.isDeviceKeyRevoked(body.pubkey)) return c.json({ error: 'Authentication failed' }, 401)

    // Check if admin already exists
    const { hasAdmin } = await services.identity.hasAdmin()
    if (hasAdmin) {
      return c.json({ error: 'Admin already exists' }, 403)
    }

    // Create the admin
    await services.identity.bootstrapAdmin(body.pubkey)

    return c.json({ ok: true, roles: ['role-super-admin'] })
  },
)

// --- Authenticated routes ---
// Hono's use('/me') is a prefix match — covers /me and all sub-paths (/me/logout, etc.)
// Registering both '/me' and '/me/*' causes double-invocation on /me (replay false-positive)
auth.use('/me/*', authMiddleware)

auth.get('/me',
  describeRoute({
    tags: ['Auth'],
    summary: 'Get current user profile and permissions',
    responses: {
      200: {
        description: 'Current user profile',
        content: {
          'application/json': {
            schema: resolver(meResponseSchema),
          },
        },
      },
      ...authErrors,
      423: {
        description: 'Every hub of the user is on a restore hold and they manage roles in none (#3729 rule 7)',
        content: { 'application/json': { schema: resolver(restoreHoldResponseSchema) } },
      },
    },
  }),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    const user = c.get('user')
    const allRoles = c.get('allRoles')

    // The restore hold (#3729 rule 7): every app reads its profile here when
    // it is unlocked, so this is the sign-in of a device that already holds
    // its keys, as /auth/login is for one importing them. A member already
    // signed in keeps working; their next sign-in waits for the hold.
    if (await restoreHoldRefusesSignIn(services, user)) {
      return c.json(serviceErrorBody(restoreHoldError('Sign-in is paused')), RESTORE_HOLD_STATUS)
    }

    // Describes the account for client UI gating: everything the user holds,
    // globally or in any hub. A member whose roles are all hub-scoped (hub
    // invites, hub user creation — #1037) would otherwise look role-less.
    // The server never authorises from this set: inside a hub the hub's own
    // assignment applies (middleware/hub.ts), outside one the global roles.
    const accountRoleIds = resolveAllRoleIds(user.roles, user.hubRoles ?? [])
    const permissions = resolveAccountPermissions(user.roles, user.hubRoles ?? [], allRoles)

    const { credentials: webauthnCreds } = await services.identity.getWebAuthnCredentials(pubkey)
    const webauthnSettings = await services.identity.getWebAuthnSettings()

    const isAdmin = checkPermission(permissions, 'settings:manage')
    const webauthnRequired = isAdmin ? webauthnSettings.requireForAdmins : webauthnSettings.requireForUsers

    const primaryRole = getPrimaryRole(accountRoleIds, allRoles)

    // Relay-event keys (spec D9, #2999): one per (hub, epoch), for the current
    // and previous epoch of every active hub this user belongs to — the same
    // membership the relay checks at subscribe. A member of hub A is never
    // handed hub B's key, so it cannot open hub B's frames.
    const eventKeyEpoch = currentEventEpoch()
    const serverSecret = c.env.SERVER_SECRET
    if (!serverSecret) {
      return c.json({ error: 'Server event keys are not configured' }, 500)
    }
    const secret = hexToBytes(serverSecret)
    const memberHubs = activeMemberHubIds(user, (await services.hubs.getHubs()).hubs)
    const serverEventKeys = memberHubs.flatMap(hubId =>
      [eventKeyEpoch, eventKeyEpoch - 1].map(epoch => ({
        hubId,
        epoch,
        keyHex: bytesToHex(serverEventKey(secret, hubId, epoch)),
      })),
    )

    return c.json({
      pubkey: user.pubkey,
      // Same account-wide set as `permissions` and `primaryRole`: a member
      // whose only roles are hub-scoped must not look role-less — clients
      // treat an empty role list as "no account" and sign the user out.
      roles: accountRoleIds,
      permissions,
      primaryRole: primaryRole ? { id: primaryRole.id, name: primaryRole.name, slug: primaryRole.slug } : null,
      name: user.name,
      phone: user.phone ?? '',
      transcriptionEnabled: user.transcriptionEnabled,
      spokenLanguages: user.spokenLanguages || ['en'],
      uiLanguage: user.uiLanguage || 'en',
      profileCompleted: user.profileCompleted ?? true,
      onBreak: user.onBreak ?? false,
      callPreference: user.callPreference ?? 'phone',
      webauthnRequired,
      webauthnRegistered: webauthnCreds.length > 0,
      // H17: Removed adminPubkey (signing key identity) — only decryption pubkey needed.
      // #1283: and never ADMIN_PUBKEY as a stand-in for it. This value tells every
      // client which key to seal its admin envelopes to; handing out the Ed25519
      // signing key made every note written against it undecryptable forever.
      // Absent when the deployment has no env-configured platform admin, which the
      // clients already handle by omitting the admin envelope.
      adminDecryptionPubkey: transitionalInstanceRecipient(c.env),
      serverEventKeys,
      eventKeyEpoch,
      eventKeyEpochDuration: EVENT_EPOCH_SECONDS,
    })
  },
)

auth.post('/me/logout',
  describeRoute({
    tags: ['Auth'],
    summary: 'Logout and revoke session token',
    responses: {
      200: {
        description: 'Logged out',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    // Revoke the session token if using session-based auth. The middleware's
    // token, not the header's: a renewal on this very request rotates it.
    const sessionToken = c.get('sessionToken')
    if (sessionToken) {
      await services.identity.revokeSession(sessionToken)
    }
    // Only the LAST live session leaving takes the user off shift. Logging out
    // of a phone must not silence the desktop that is still signed in; but once
    // nothing can answer, a call routed to them rings a person who is not there
    // and spends the ring (#2205). Counted after the revoke, with the same
    // liveness test the auth middleware applies, so an expired or revoked
    // session is not "another device". Clocking out never ends a session.
    const clockedOutOf = (await services.identity.countLiveSessions(pubkey)) === 0
      ? await services.activeShifts.clockOutEverywhere(pubkey)
      : []
    // Close this key's live relay sockets and drop their subscriptions. A
    // WebSocket authenticates with an Ed25519 challenge, not the session token,
    // so revoking the session leaves an open socket receiving every hub this
    // user belongs to — and periodic revalidation would not notice, because the
    // account is still active (#1655).
    getConnectionManager()?.terminateUser(pubkey, 'logged_out')
    await audit(services.audit, 'logout', pubkey, {}, undefined, null)
    for (const hubId of clockedOutOf) {
      await audit(services.audit, 'shiftClockOut', pubkey, { reason: 'last_session_logout' }, undefined, hubId)
    }
    return c.json({ ok: true })
  },
)

auth.patch('/me/profile',
  describeRoute({
    tags: ['Auth'],
    summary: 'Update own profile',
    responses: {
      200: {
        description: 'Profile updated',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', profileUpdateBodySchema),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    const body = c.req.valid('json')
    await services.identity.updateUser(pubkey, body, false)
    return c.json({ ok: true })
  },
)

auth.patch('/me/availability',
  describeRoute({
    tags: ['Auth'],
    summary: 'Update availability (on break / available)',
    responses: {
      200: {
        description: 'Availability updated',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', availabilityBodySchema),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    const body = c.req.valid('json')
    await services.identity.updateUser(pubkey, { onBreak: body.onBreak }, false)
    await audit(services.audit, body.onBreak ? 'volunteerOnBreak' : 'volunteerAvailable', pubkey, {}, undefined, null)
    return c.json({ ok: true })
  },
)

auth.patch('/me/transcription',
  describeRoute({
    tags: ['Auth'],
    summary: 'Toggle transcription preference',
    responses: {
      200: {
        description: 'Transcription preference updated',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', transcriptionToggleBodySchema),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const body = c.req.valid('json')
    // If volunteer is trying to disable, check if admin allows opt-out
    if (!body.enabled && !checkPermission(permissions, 'settings:manage-transcription')) {
      const transSettings = await services.callSettings.getTranscriptionSettings()
      if (!transSettings.allowUserOptOut) {
        return c.json({ error: 'Transcription opt-out is not allowed' }, 403)
      }
    }
    await services.identity.updateUser(pubkey, { transcriptionEnabled: body.enabled }, false)
    await audit(services.audit, 'transcriptionToggled', pubkey, { enabled: body.enabled }, undefined, null)
    return c.json({ ok: true })
  },
)

export default auth
