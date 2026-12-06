import { z } from 'zod'

// --- Response schemas ---

/**
 * The UNAUTHENTICATED pre-login payload. Every field here is readable by anyone
 * who can reach the host, so the shape is the security boundary — see the
 * contract comment on the route itself (`apps/worker/routes/config.ts`).
 *
 * The hub roster and `defaultHubId` were removed (#1710): hub names, slugs,
 * descriptions and `createdBy` are organisational structure, and the only
 * client that read them pre-login was choosing an active hub from an
 * instance-wide list instead of the user's own memberships (#1708). Hubs are
 * served by the authenticated `GET /api/hubs`, filtered to the caller's
 * memberships.
 */
export const configResponseSchema = z.object({
  hotlineName: z.string(),
  hotlineNumber: z.string(),
  channels: z.record(z.string(), z.boolean()),
  setupCompleted: z.boolean(),
  needsBootstrap: z.boolean(),
  serverPubkey: z.string().optional(),
  apiVersion: z.number(),
  minApiVersion: z.number(),
  sentryDsn: z.string().optional(),
  /**
   * The ISO 3166-1 alpha-2 country a national-format phone number is read in
   * (`DEFAULT_PHONE_COUNTRY`). Absent when the deployment sets none, in which
   * case a phone field refuses national-format input: it takes a number that
   * carries its own country code (`+…`), or a country picked in the field.
   * Clients must take it from here, never from a constant: a US default on a
   * Mexican deployment turns a 10-digit Mexican number into a valid but wrong US one.
   */
  defaultPhoneCountry: z.string().regex(/^[A-Z]{2}$/).optional(),
})

export const configVerifyResponseSchema = z.object({
  version: z.string(),
  commit: z.string(),
  buildTime: z.string(),
  verificationUrl: z.string(),
  trustAnchor: z.string(),
})
