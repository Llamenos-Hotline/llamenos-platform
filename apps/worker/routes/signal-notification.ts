/**
 * Signal notification API routes.
 *
 * GET    /api/signal-notification/contact         — get own contact (ciphertext + envelope)
 * PUT    /api/signal-notification/contact         — register / update contact
 * DELETE /api/signal-notification/contact         — unregister contact
 * POST   /api/signal-notification/contact/sidecar-token — authorize one registration with the sidecar
 * GET    /api/signal-notification/security-prefs  — get security prefs
 * PATCH  /api/signal-notification/security-prefs  — update security prefs
 * POST   /api/signal-notification/digest/run      — trigger digest (admin only)
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { authErrors } from '../openapi/helpers'
import { okResponseSchema } from '@protocol/schemas/common'
import {
  signalContactRegistrationSchema,
  signalContactRecordSchema,
  securityPrefsPatchSchema,
  digestRunBodySchema,
  securityPrefsResponseSchema,
  sidecarTokenResponseSchema,
  digestRunResponseSchema,
} from '@protocol/schemas/signal-notification'
const signalNotificationRoutes = new Hono<AppEnv>()

// ---------------------------------------------------------------------------
// GET /contact — retrieve own Signal contact record (encrypted)
// ---------------------------------------------------------------------------

signalNotificationRoutes.get('/contact',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Get own Signal contact registration',
    responses: {
      200: {
        description: 'Signal contact record (ciphertext + envelopes)',
        content: { 'application/json': { schema: resolver(signalContactRecordSchema) } },
      },
      404: { description: 'No Signal contact registered' },
      ...authErrors,
    },
  }),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    const contact = await services.signalContacts.findByUser(pubkey)
    if (!contact) return c.json({ error: 'No Signal contact registered' }, 404)

    return c.json({
      identifierHash: contact.identifierHash,
      identifierCiphertext: contact.identifierCiphertext,
      identifierEnvelope: contact.identifierEnvelope,
      identifierType: contact.identifierType,
      verifiedAt: contact.verifiedAt?.toISOString() ?? null,
      updatedAt: contact.updatedAt.toISOString(),
    })
  }
)

// ---------------------------------------------------------------------------
// PUT /contact — register or update Signal contact
// ---------------------------------------------------------------------------

signalNotificationRoutes.put('/contact',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Register or update Signal contact',
    description:
      'The client registers the identifier with the sidecar first (POST /contact/sidecar-token, ' +
      'then POST {sidecarUrl}/api/register-client), and sends here the hash the sidecar issued ' +
      'and the encrypted identifier. The app server never sees the plaintext, and cannot ' +
      'compute the hash. A contact this one replaces is unregistered from the sidecar.',
    responses: {
      200: {
        description: 'Contact registered',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      409: { description: 'The sidecar did not issue this hash, or its registration expired' },
      502: { description: 'The sidecar could not be reached, or did not delete the replaced contact' },
      ...authErrors,
    },
  }),
  validator('json', signalContactRegistrationSchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const replaced = await services.signalContacts.findByUser(pubkey)
    if (!(await services.userNotifications.confirmWithSidecar(body.identifierHash))) {
      return c.json({ error: 'Signal contact is not registered with the notifier' }, 409)
    }

    // Whichever of the two contacts is not kept, the sidecar must not keep its number. The old
    // one goes first: once its hash is overwritten, nothing could ask for it to be deleted.
    const isNew = replaced?.identifierHash !== body.identifierHash
    try {
      if (replaced && isNew) await services.userNotifications.unregisterFromSidecar(replaced.identifierHash)
      await services.signalContacts.upsert({
        userPubkey: pubkey,
        identifierHash: body.identifierHash,
        identifierCiphertext: body.identifierCiphertext,
        identifierEnvelope: body.identifierEnvelope,
        identifierType: body.identifierType,
      })
    } catch (err) {
      // The service logs a failure here; what the caller needs to see is the first error.
      if (isNew) await services.userNotifications.unregisterFromSidecar(body.identifierHash).catch(() => {})
      throw err
    }

    return c.json({ ok: true })
  }
)

// ---------------------------------------------------------------------------
// POST /contact/sidecar-token — issue a short-lived registration token
// The client uses this token to register the plaintext identifier directly
// with the sidecar, so the app server never sees the plaintext.
// ---------------------------------------------------------------------------

signalNotificationRoutes.post('/contact/sidecar-token',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Issue a sidecar registration token for direct client→sidecar registration',
    description:
      'Returns a short-lived HMAC-signed token (5 min) and the sidecar URL. ' +
      'The client calls POST {sidecarUrl}/api/register-client directly with the token ' +
      'and plaintext identifier, and stores the hash it answers with through PUT /contact. ' +
      'The app server never sees the plaintext.',
    responses: {
      200: {
        description: 'Token issued',
        content: { 'application/json': { schema: resolver(sidecarTokenResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const services = c.get('services')

    const token = services.userNotifications.issueRegistrationToken()
    const sidecarUrl = services.userNotifications.getSidecarUrl()

    return c.json({ token, sidecarUrl })
  }
)

// ---------------------------------------------------------------------------
// DELETE /contact — unregister Signal contact
// ---------------------------------------------------------------------------

signalNotificationRoutes.delete('/contact',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Unregister Signal contact',
    responses: {
      204: { description: 'Contact removed' },
      502: { description: 'The sidecar did not delete the identifier; the contact is kept so it can be removed again' },
      ...authErrors,
    },
  }),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    // The row holds the only hash the identifier can be deleted by, so it goes last.
    const contact = await services.signalContacts.findByUser(pubkey)
    if (contact) {
      await services.userNotifications.unregisterFromSidecar(contact.identifierHash)
    }

    await services.signalContacts.deleteByUser(pubkey)
    return c.body(null, 204)
  }
)

// ---------------------------------------------------------------------------
// GET /security-prefs — get security preferences
// ---------------------------------------------------------------------------

signalNotificationRoutes.get('/security-prefs',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Get security notification preferences',
    responses: {
      200: {
        description: 'Security preferences',
        content: { 'application/json': { schema: resolver(securityPrefsResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    const prefs = await services.securityPrefs.get(pubkey)
    return c.json({
      notificationChannel: prefs.notificationChannel,
      disappearingTimerDays: prefs.disappearingTimerDays,
      digestCadence: prefs.digestCadence,
      alertOnNewDevice: prefs.alertOnNewDevice,
      alertOnPasskeyChange: prefs.alertOnPasskeyChange,
      alertOnPinChange: prefs.alertOnPinChange,
      updatedAt: prefs.updatedAt.toISOString(),
    })
  }
)

// ---------------------------------------------------------------------------
// PATCH /security-prefs — update security preferences
// ---------------------------------------------------------------------------

signalNotificationRoutes.patch('/security-prefs',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Update security notification preferences',
    responses: {
      200: {
        description: 'Updated preferences',
        content: { 'application/json': { schema: resolver(securityPrefsResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', securityPrefsPatchSchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const prefs = await services.securityPrefs.update(pubkey, body)
    return c.json({
      notificationChannel: prefs.notificationChannel,
      disappearingTimerDays: prefs.disappearingTimerDays,
      digestCadence: prefs.digestCadence,
      alertOnNewDevice: prefs.alertOnNewDevice,
      alertOnPasskeyChange: prefs.alertOnPasskeyChange,
      alertOnPinChange: prefs.alertOnPinChange,
      updatedAt: prefs.updatedAt.toISOString(),
    })
  }
)

// ---------------------------------------------------------------------------
// POST /digest/run — trigger a digest run (admin only)
// ---------------------------------------------------------------------------

signalNotificationRoutes.post('/digest/run',
  describeRoute({
    tags: ['Signal Notifications'],
    summary: 'Trigger a digest run (admin only)',
    responses: {
      200: {
        description: 'Digest results',
        content: { 'application/json': { schema: resolver(digestRunResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', digestRunBodySchema),
  async (c) => {
    const permissions = c.get('permissions')
    if (!permissions.includes('system:admin')) {
      return c.json({ error: 'Admin access required' }, 403)
    }

    const services = c.get('services')
    const body = c.req.valid('json')

    const cadence = body.cadence === 'daily' ? 'daily' : 'weekly'
    const result = await services.digestCron.runDigests(cadence)
    return c.json(result)
  }
)

export default signalNotificationRoutes
