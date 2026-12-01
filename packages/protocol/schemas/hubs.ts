import { z } from 'zod'
import { hubChainLinkSchema } from './hub-chain'
import { DEFAULT_HUB_TIMEZONE, ianaTimezoneSchema, pubkeySchema } from './common'

// --- Response schemas ---

export const hubResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().optional(),
  /**
   * The hub's primary hotline number (E.164): the first of `phoneNumbers`.
   * Kept for clients that show a single number.
   */
  phoneNumber: z.string().optional(),
  /**
   * Every number the hub answers on (E.164), primary first — the one set inbound
   * routing resolves a call's hub from (`hub_numbers`, #1331). Empty when the
   * hub answers no calls.
   */
  phoneNumbers: z.array(z.string()).optional(),
  /**
   * IANA zone the hub's shift schedules are written in. A shift's `startTime`,
   * `endTime` and `days` are wall-clock values in THIS zone, and the roster is
   * evaluated in it (DST included). Every hub has one; a hub that never chose is `UTC`.
   */
  timezone: ianaTimezoneSchema,
  status: z.enum(['active', 'suspended', 'archived']),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export type Hub = z.infer<typeof hubResponseSchema>

export const hubMemberResponseSchema = z.object({
  pubkey: pubkeySchema,
  name: z.string(),
  roles: z.array(z.string()),
  joinedAt: z.string().optional(),
})

// --- List/wrapper response schemas ---

export const hubListResponseSchema = z.object({
  hubs: z.array(hubResponseSchema),
})
export type HubListResponse = z.infer<typeof hubListResponseSchema>

export const hubDetailResponseSchema = z.object({
  hub: hubResponseSchema,
})
export type HubDetailResponse = z.infer<typeof hubDetailResponseSchema>

/**
 * The caller's own permissions IN one hub — what the server authorises with
 * inside it (`hubContext`: that hub's role assignment, plus a super-admin's
 * globals). `/auth/me` carries only the account-wide union, which describes no
 * single hub; this is the per-hub answer a client gates its UI on (#1101).
 */
export const hubPermissionsResponseSchema = z.object({
  hubId: z.string(),
  permissions: z.array(z.string()),
})
export type HubPermissionsResponse = z.infer<typeof hubPermissionsResponseSchema>

// --- Input schemas ---

/**
 * A hub id under the identifier profile (wire spec §2.1): lowercase, 1–64
 * characters, `[0-9a-z-]`, not starting with `-`. The client mints it (a
 * lowercase UUID) because the founder's genesis names it before the hub exists.
 */
export const hubIdSchema = z.string().regex(/^[0-9a-z][0-9a-z-]{0,63}$/, 'Must be a lowercase id of 1-64 characters [0-9a-z-]')

export const createHubBodySchema = z.object({
  /** Minted by the creating client; the genesis names it (#2963). */
  id: hubIdSchema,
  /** The founder's signed new-hub genesis: the hub chain's first link (#2963, wire spec §5.6). */
  genesis: hubChainLinkSchema,
  name: z.string().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).optional(),
  description: z.string().max(500).optional(),
  /** The hub's hotline number — shorthand for `phoneNumbers: [phoneNumber]`. */
  phoneNumber: z.string().max(20).optional(),
  /** Every number the hub answers on; E.164, or national format when the server has a default country. */
  phoneNumbers: z.array(z.string().max(20)).max(50).optional(),
  /** Defaults from the creating admin's device on the client; `UTC` when a client sends none. */
  timezone: ianaTimezoneSchema.optional().default(DEFAULT_HUB_TIMEZONE),
})
export type CreateHubBody = z.input<typeof createHubBodySchema>

/**
 * PATCH body. Declared field by field and deliberately carrying NO `.default()`:
 * a default here would materialise on every request that omits the key, and a
 * PATCH omitting `timezone` would silently reset the hub to UTC — moving its
 * whole shift roster by hours (#1643's failure class). Never derive this from
 * `createHubBodySchema.partial()`; `.partial()` keeps the inner default.
 */
export const updateHubBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).optional(),
  description: z.string().max(500).optional(),
  /**
   * Set the hub's PRIMARY number: replaces the current primary, keeps the hub's
   * other numbers. An empty string removes the primary. Use `phoneNumbers` to
   * replace the whole declared set.
   */
  phoneNumber: z.string().max(20).optional(),
  /** Replace the whole set of numbers the operator has declared for the hub. Numbers bought through a provider are not affected. */
  phoneNumbers: z.array(z.string().max(20)).max(50).optional(),
  timezone: ianaTimezoneSchema.optional(),
  status: z.enum(['active', 'archived']).optional(),
})
export type UpdateHubBody = z.input<typeof updateHubBodySchema>



// --- Reader sets (PROTOCOL §2.4.2; operator decisions D1, D2, A7) ---

/**
 * Why a client is sealing, mapped server-side to a fixed set of permissions
 * (`READER_PURPOSE_PERMISSIONS` in packages/shared/permissions.ts). A closed
 * enum, never a free permission string: the client names a purpose, and the
 * server alone decides which permissions make someone a reader of it.
 *
 * - `admin`: holders, in the hub, of the admin minimum (D1).
 * - `call-history`: holders, in the hub, of `calls:read-history` (D2).
 * - `shift-overrides`: holders, in the hub, of `shifts:manage-overrides` — the
 *   permission that reads override notes (#2778). Clients seal a note to this
 *   set AND the `admin` set, so an admin can always read it.
 * - `members`: every user holding a role grant in the hub (#2961 stage 2). It
 *   needs no permission; its format-2 group carries the hub vocabulary (tags,
 *   teams, role bundles, shift names) that the hub key used to.
 */
export const readerPurposeSchema = z.enum(['admin', 'call-history', 'shift-overrides', 'members'])

export type ReaderPurpose = z.infer<typeof readerPurposeSchema>

/**
 * Purposes whose reader is the record's own SUBJECT (PROTOCOL §2.4.2, "Subject
 * readers"), mapped to permissions in `SUBJECT_READER_PURPOSE_PERMISSIONS`
 * (packages/shared/permissions.ts). Server-internal: never accepted by
 * `GET /hubs/:hubId/readers`, whose answer is every holder — for these purposes
 * that would be every member's device, not the one subject's.
 *
 * - `call-history-own`: the volunteer who answered a call, when they hold
 *   `calls:read-own-history` in the call's hub (#1342, D3).
 */
export const subjectReaderPurposeSchema = z.enum(['call-history-own'])

export type SubjectReaderPurpose = z.infer<typeof subjectReaderPurposeSchema>

/** `GET /api/hubs/:hubId/readers?purpose=` query. */
export const hubReadersQuerySchema = z.object({
  purpose: readerPurposeSchema,
})

/**
 * The hub's reader set for one purpose: every X25519 recipient key a client
 * must seal that purpose's content to. Device keys of every holder of the
 * purpose's permissions in this hub (from the hub's own role assignments only;
 * a global super-admin is never a member of it), plus the hub's escrow key
 * when one is set. Never an Ed25519 identity key.
 */
export const hubReadersResponseSchema = z.object({
  hubId: z.string(),
  purpose: readerPurposeSchema,
  recipients: z.array(pubkeySchema),
})

export type HubReadersResponse = z.infer<typeof hubReadersResponseSchema>

/**
 * The hub's optional escrow (recovery) key: an X25519 public key whose secret
 * the hub's admins hold offline. A member of every purpose's reader set (A7).
 * Absent when the hub has none.
 */
export const hubEscrowKeyResponseSchema = z.object({
  escrowPubkey: pubkeySchema.optional(),
})

/** `PUT /api/hubs/:hubId/escrow-key` body: install or rotate the escrow key. */
export const setHubEscrowKeyBodySchema = z.object({
  escrowPubkey: pubkeySchema,
})
