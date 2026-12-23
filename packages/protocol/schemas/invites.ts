import { z } from 'zod'
import { dialablePhoneSchema, pubkeySchema } from './common'
import { signedHubInviteSchema } from './hub-chain'

/**
 * A trusted hub-chain anchor `{hub, seq, hash}` (wire spec §5.7): the inviter's
 * own verified head of the invite's hub, recorded with the invite and carried
 * in the invite link (#3133).
 */
export const inviteAnchorSchema = z.object({
  hub: z.string().min(1),
  seq: z.number().int().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
})
export type InviteAnchor = z.infer<typeof inviteAnchorSchema>

// --- Response schemas ---

export const inviteResponseSchema = z.object({
  code: z.uuid(),
  name: z.string(),
  phone: z.string(),
  roleIds: z.array(z.string()),
  /**
   * The hub the invite admits the redeemer into. Redemption writes a
   * `hubRoles` entry for it, which is what makes the redeemed volunteer
   * visible to the operator and selectable in the shift and ring-group
   * pickers (#1037). Null only on invites minted before every invite had to
   * name a hub (#2194); redemption refuses those.
   */
  hubId: z.string().nullable().optional(),
  /** The inviter's verified hub-chain head when the invite was made (#3133); null on an invite a previous release minted. */
  anchor: inviteAnchorSchema.nullable().optional(),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().nullable().optional(),
  usedBy: z.string().nullable().optional(),
})

export type InviteCode = z.infer<typeof inviteResponseSchema>

/** `POST /invites` answers with the invite it minted, wrapped — every client reads `invite`. */
export const createInviteResponseSchema = z.object({
  invite: inviteResponseSchema,
})

export type CreateInviteResponse = z.infer<typeof createInviteResponseSchema>

export const inviteValidationResponseSchema = z.object({
  valid: z.boolean(),
  error: z.enum(['not_found', 'already_used', 'expired']).optional(),
  name: z.string().optional(),
  roleIds: z.array(z.string()).optional(),
  /**
   * The hub a valid invite admits its redeemer into (#3975). A client whose
   * invite link carries an anchor refuses the link before pinning anything
   * when the anchor names another hub (wire spec §5.7). Absent on an invalid
   * invite, and on one minted before every invite named a hub (#2194), which
   * redemption refuses.
   */
  hubId: z.string().optional(),
})
export type InviteValidationResponse = z.infer<typeof inviteValidationResponseSchema>

// --- List/wrapper response schemas ---

export const inviteListResponseSchema = z.object({
  invites: z.array(inviteResponseSchema),
})
export type InviteListResponse = z.infer<typeof inviteListResponseSchema>

/** `GET /invites/default-roles?hubId=`: what an invite names when its inviter chooses no role. */
export const inviteDefaultRolesQuerySchema = z.object({ hubId: z.string().min(1) })
export const inviteDefaultRolesResponseSchema = z.object({ roleIds: z.array(z.string()) })
export type InviteDefaultRolesResponse = z.infer<typeof inviteDefaultRolesResponseSchema>

// --- Input schemas ---

export const redeemInviteBodySchema = z.object({
  code: z.uuid(),
  pubkey: pubkeySchema,
  timestamp: z.number(),
  token: z.string().min(1),
  /** Random nonce the client signed into the auth message (Rust `create_auth_token` always signs one). */
  nonce: z.string().optional(),
})

/**
 * What the inviter's device adds to a signed invite (#3142): the device, the
 * user-chain head it signed under, and the signature. The server rebuilds the
 * rest of the record from the body — hub, `code`, `roleIds`, `anchor` and the
 * authenticated creator — and refuses the invite unless the crate verifies the
 * whole record against the hub chain.
 */
export const inviterSignatureSchema = signedHubInviteSchema.pick({ inviterDevice: true, inviterUserHead: true, sig: true })
export type InviterSignature = z.infer<typeof inviterSignatureSchema>

export const createInviteBodySchema = z.object({
  name: z.string().min(1).max(200),
  phone: dialablePhoneSchema,
  /**
   * Roles the redeemer receives in the invite's hub. Omitted or empty means
   * "whatever the hub's template designates for a new member" — see
   * `resolveTemplateDefaultMemberRoles`. When the template names none either,
   * the invite is refused (400): an invite names the role it grants (#2194),
   * and a member silently acquiring one is what #1446 forbids.
   *
   * The roles the invite finally names must be exactly the bundles
   * `inviterSignature` signs (#3142), so a client always sends them.
   */
  roleIds: z.array(z.string()).optional().default([]),
  /**
   * The hub to admit the redeemer into. Omitted means the server resolves it:
   * the sole active hub, else the creator's sole hub membership, else 400.
   * A server with no hub at all refuses every invite (409, #2194).
   */
  hubId: z.string().min(1).optional(),
  /**
   * The inviter's own verified head of the invite's hub chain (#3133, wire
   * spec §5.7). Required: the redeemer is a pending member who verifies the
   * chain against it, and `anchor.hub` must be the invite's hub.
   */
  anchor: inviteAnchorSchema,
  /**
   * The invite code, chosen by the inviter's device because it signs the code's
   * hash (#3142): a UUID, as the server used to mint. A code already in use is 409.
   */
  code: z.uuid(),
  /** The inviter's device signature over the invite record (#3142). */
  inviterSignature: inviterSignatureSchema,
})

/**
 * The request body as a CLIENT writes it — `z.input`, so the fields the schema
 * defaults (`roleIds`) stay optional. Clients import this rather than
 * hand-writing the shape, which is how client and server drift apart.
 */
export type CreateInviteBody = z.input<typeof createInviteBodySchema>

/**
 * `POST /invites/redeem`: the redeemer is now a PENDING member of `hubId`
 * (#3133). They hold no permission there until an admin device signs their
 * role grants.
 */
export const redeemInviteResponseSchema = z.object({
  ok: z.boolean(),
  hubId: z.string(),
  /** Always true: redemption admits no one directly (#3133). */
  pending: z.boolean(),
})
export type RedeemInviteResponse = z.infer<typeof redeemInviteResponseSchema>

// --- Pending members (#3133) ---

/** One hub this user redeemed an invite into and is waiting to be signed into. */
export const pendingHubSchema = z.object({
  hubId: z.string(),
  hubName: z.string(),
  bundles: z.array(z.string()),
  /** The anchor the server recorded with the invite — untrusted; the invite link's copy is the trusted one. */
  anchor: inviteAnchorSchema,
  createdAt: z.string(),
})
export type PendingHub = z.infer<typeof pendingHubSchema>

export const myPendingHubsResponseSchema = z.object({ pending: z.array(pendingHubSchema) })
export type MyPendingHubsResponse = z.infer<typeof myPendingHubsResponseSchema>

/** One pending member of a hub, as the admin-client job that signs them sees it. */
export const hubPendingMemberSchema = z.object({
  pubkey: pubkeySchema,
  bundles: z.array(z.string()),
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
  /**
   * The inviter-signed records behind `bundles` (#3142): one per invite this
   * member redeemed into the hub. `bundles` is the server's own union and is
   * advisory; an admin device signs only what a record it verified names.
   */
  invites: z.array(signedHubInviteSchema),
})
export type HubPendingMember = z.infer<typeof hubPendingMemberSchema>

export const hubPendingMembersResponseSchema = z.object({ members: z.array(hubPendingMemberSchema) })
export type HubPendingMembersResponse = z.infer<typeof hubPendingMembersResponseSchema>
