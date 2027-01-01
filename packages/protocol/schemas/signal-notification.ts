import { z } from 'zod'
import { signalUsernameSchema } from './signal-username'

// ---------------------------------------------------------------------------
// Security preferences — per-user alert settings
// ---------------------------------------------------------------------------

export const digestCadenceSchema = z.enum(['off', 'daily', 'weekly'])
export type DigestCadence = z.infer<typeof digestCadenceSchema>

export const notificationChannelSchema = z.enum(['web_push', 'signal'])
export type NotificationChannel = z.infer<typeof notificationChannelSchema>

export const securityPrefsSchema = z.object({
  userPubkey: z.string(),
  notificationChannel: notificationChannelSchema,
  disappearingTimerDays: z.number().int().min(0).max(365),
  digestCadence: digestCadenceSchema,
  alertOnNewDevice: z.boolean(),
  alertOnPasskeyChange: z.boolean(),
  alertOnPinChange: z.boolean(),
  updatedAt: z.string().optional(),
})

export type SecurityPrefs = z.infer<typeof securityPrefsSchema>

export const securityPrefsPatchSchema = z.object({
  notificationChannel: notificationChannelSchema.optional(),
  disappearingTimerDays: z.number().int().min(0).max(365).optional(),
  digestCadence: digestCadenceSchema.optional(),
  alertOnNewDevice: z.boolean().optional(),
  alertOnPasskeyChange: z.boolean().optional(),
  alertOnPinChange: z.boolean().optional(),
})

export type SecurityPrefsPatch = z.infer<typeof securityPrefsPatchSchema>

// ---------------------------------------------------------------------------
// Signal contact registration — sent from the desktop client
// ---------------------------------------------------------------------------

export const signalContactRegistrationSchema = z.object({
  /** The opaque hash the signal-notifier issued when the client registered the identifier with it */
  identifierHash: z.string().min(64).max(64),
  /** Encrypted Signal username (ECIES envelope, hex) */
  identifierCiphertext: z.string().min(1),
  /** Per-reader key envelopes wrapping the symmetric key */
  identifierEnvelope: z.array(
    z.object({
      recipientPubkey: z.string(),
      encryptedKey: z.string(),
    })
  ),
})

export type SignalContactRegistration = z.infer<typeof signalContactRegistrationSchema>

// ---------------------------------------------------------------------------
// Notification payload — app server → signal-notifier sidecar
// ---------------------------------------------------------------------------

export const notificationPayloadSchema = z.object({
  identifierHash: z.string().min(64).max(64),
  message: z.string().min(1).max(2000),
  disappearingTimerSeconds: z.number().int().min(0).optional(),
})

export type NotificationPayload = z.infer<typeof notificationPayloadSchema>

// ---------------------------------------------------------------------------
// Sidecar registration — client → signal-notifier
// ---------------------------------------------------------------------------

/**
 * Where the notifier answers on the backend's own origin: the proxy in front sends this one
 * path to the notifier's /api/register-client and never to the app server (#4282). Clients
 * use this path and nothing the app server tells them, so it cannot redirect a username.
 */
export const NOTIFIER_REGISTER_PATH = '/notifier/register-client'

/** GET: the notifier is there and accepts the token. Checked before a username is sent. */
export const notifierPresenceResponseSchema = z.object({
  service: z.literal('signal-notifier'),
})

export const notifierRegisterPayloadSchema = z.object({
  /** From POST /signal-notification/contact/sidecar-token */
  token: z.string().min(1),
  /** A Signal username. The notifier refuses anything else, a phone number included. */
  plaintextIdentifier: signalUsernameSchema,
})

export type NotifierRegisterPayload = z.infer<typeof notifierRegisterPayloadSchema>

/** The notifier hashes under a key only it holds, so the hash comes from its answer. */
export const notifierRegisterResponseSchema = z.object({
  identifierHash: z.string().min(64).max(64),
})

export type NotifierRegisterResponse = z.infer<typeof notifierRegisterResponseSchema>

// ---------------------------------------------------------------------------
// Signal identity record — returned by GET /messaging/signal/identities
// ---------------------------------------------------------------------------

export const signalTrustLevelSchema = z.enum(['UNTRUSTED', 'TRUSTED_UNVERIFIED', 'TRUSTED_VERIFIED'])
export type SignalTrustLevel = z.infer<typeof signalTrustLevelSchema>

export const signalIdentityRecordSchema = z.object({
  id: z.string(),
  hubId: z.string(),
  number: z.string(),
  uuid: z.string(),
  fingerprint: z.string(),
  trustLevel: signalTrustLevelSchema,
  verifiedBy: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  keyChangeCount: z.number(),
})

export type SignalIdentityRecord = z.infer<typeof signalIdentityRecordSchema>

// ---------------------------------------------------------------------------
// Signal queue stats — returned by GET /messaging/signal/queue/stats
// ---------------------------------------------------------------------------

export const signalQueueStatsSchema = z.object({
  pending: z.number(),
  processing: z.number(),
  failed: z.number(),
  dead: z.number(),
  sent: z.number(),
})

export type SignalQueueStats = z.infer<typeof signalQueueStatsSchema>

// ---------------------------------------------------------------------------
// Signal contact record — returned by GET /signal-notification/contact
// ---------------------------------------------------------------------------

export const signalContactRecordSchema = z.object({
  identifierHash: z.string(),
  identifierCiphertext: z.string(),
  identifierEnvelope: z.array(
    z.object({
      recipientPubkey: z.string(),
      encryptedKey: z.string(),
    })
  ),
  verifiedAt: z.string().nullable(),
  updatedAt: z.string(),
})

export type SignalContactRecord = z.infer<typeof signalContactRecordSchema>

// ---------------------------------------------------------------------------
// Sidecar registration token response — returned by POST /contact/sidecar-token
// ---------------------------------------------------------------------------

export const sidecarTokenResponseSchema = z.object({
  token: z.string(),
})

export type SidecarTokenResponse = z.infer<typeof sidecarTokenResponseSchema>

// ---------------------------------------------------------------------------
// Digest run request body — POST /signal-notification/digest/run (admin)
// ---------------------------------------------------------------------------

export const digestRunBodySchema = z.object({
  cadence: z.enum(['daily', 'weekly']).optional(),
})

// ---------------------------------------------------------------------------
// Digest run response — returned by POST /digest/run
// ---------------------------------------------------------------------------

export const digestRunResponseSchema = z.object({
  sent: z.number(),
  skipped: z.number(),
  errors: z.number(),
})

export type DigestRunResponse = z.infer<typeof digestRunResponseSchema>

// ---------------------------------------------------------------------------
// Security prefs response — subset for API responses (includes updatedAt as string)
// ---------------------------------------------------------------------------

export const securityPrefsResponseSchema = z.object({
  notificationChannel: notificationChannelSchema,
  disappearingTimerDays: z.number().int(),
  digestCadence: digestCadenceSchema,
  alertOnNewDevice: z.boolean(),
  alertOnPasskeyChange: z.boolean(),
  alertOnPinChange: z.boolean(),
  updatedAt: z.string(),
})
export type SecurityPrefsResponse = z.infer<typeof securityPrefsResponseSchema>
