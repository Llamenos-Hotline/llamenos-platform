/**
 * Hub authority chain wire schemas (#2963; wire spec
 * docs/superpowers/specs/2026-11-24-encryption-v2-wire-format.md §5).
 *
 * One append-only, hash-linked, signed chain per hub. These schemas describe
 * only what crosses the wire. Every canonicalisation, hash, signature and
 * validity rule lives in packages/crypto `hub_chain` — the server validates
 * each appended link through `ffi_hub_chain`, and every client verifies the
 * chain it is served through its own crate binding. No host re-implements any
 * of it, so a link `body` is deliberately an open object here: the crate is
 * the one place that decides whether a body is valid for its type (§5.6).
 */
import { z } from 'zod'
import type { AppendSigchainLinkBody } from './sigchain'

const hex32Schema = z.string().regex(/^[0-9a-f]{64}$/, 'Must be 32 bytes of lowercase hex')
const ed25519SignatureHexSchema = z.string().regex(/^[0-9a-f]{128}$/, 'Must be a 64-byte Ed25519 signature in lowercase hex')
const lowerHexSchema = z.string().regex(/^[0-9a-f]*$/, 'Must be lowercase hex')

/** `{seq, hash}`: a chain head, and the wire shape of a trusted anchor (§5.7). */
export const chainHeadSchema = z.object({
  seq: z.number().int().min(1),
  hash: hex32Schema,
})
export type ChainHead = z.infer<typeof chainHeadSchema>

/**
 * The eleven link body types (§5.6). `grant_report` (#3609): a member of a
 * purpose group says, with a link its own device signs, that its grant of the
 * group's current epoch — an epoch a mere member signed — does not open; the
 * crate then counts that epoch unheld, and a role manager rotates it.
 */
export const hubChainBodyTypeSchema = z.enum([
  'genesis',
  'role_grant',
  'role_revoke',
  'group_epoch',
  'connector_enroll',
  'connector_revoke',
  'escrow_set',
  'policy',
  'recovery_group',
  'checkpoint',
  'grant_report',
])
export type HubChainBodyType = z.infer<typeof hubChainBodyTypeSchema>

/** A link body: `type` plus the fields of that type, validated by the crate only. */
export const hubChainBodySchema = z.looseObject({ type: hubChainBodyTypeSchema })

/** One signed link as stored and served (§5.1). */
export const hubChainLinkSchema = z.object({
  hub: z.string().min(1).max(64),
  seq: z.number().int().min(1),
  prevHash: hex32Schema.nullable(),
  signerUser: hex32Schema,
  signerDevice: hex32Schema,
  signerUserHead: chainHeadSchema,
  body: hubChainBodySchema,
  entryHash: hex32Schema,
  sig: ed25519SignatureHexSchema,
})
export type HubChainLink = z.infer<typeof hubChainLinkSchema>

/** A link before the crate signs it: no `signerDevice`, `entryHash` or `sig`. */
export const unsignedHubLinkSchema = hubChainLinkSchema.omit({ signerDevice: true, entryHash: true, sig: true })
export type UnsignedHubLink = z.infer<typeof unsignedHubLinkSchema>

// --- Chain-derived state (packages/crypto `hub_chain::HubState`) ---

/**
 * A catalogue version as the crate serialises it (#3648): ABSENT means version
 * 1, the catalogue every chain written before versioning was written under —
 * the crate omits it there so a pre-versioning state hashes as it did. A bare
 * `.optional()`, not `.optional().default(1)`: hosts read the crate's answer
 * with a cast, never a parse, so a default would type a field as present that
 * is not. Read it through `catalogVersionOf` (packages/shared/permissions.ts).
 */
const catalogVersionSchema = z.number().int().min(1).optional()

export const hubChainBundleSchema = z.object({
  bundle: z.string(),
  permissions: z.array(z.string()),
  permsHash: hex32Schema,
  /** The catalogue version in force when this bundle's policy was signed. */
  catalogVersion: catalogVersionSchema,
})

export const hubChainMemberSchema = z.object({
  user: hex32Schema,
  bundles: z.array(z.string()),
  /** The concrete permissions the member's defined bundles grant. */
  permissions: z.array(z.string()),
})

/**
 * A `group_epoch` link's reason (§5.6, #3725). `create` starts a group; the
 * rest name the cause of a rotation, and the crate refuses one that is not the
 * cause the chain derives at the link: `device` (a holder's device removal),
 * `removal` (a departed member or a replaced escrow key), `first_member` (a
 * memberless epoch gained members), or — when nothing on the chain makes it
 * due — `schedule` (a rotation policy's period) or `restore` (an epoch the
 * server reports unheld after a restore, #3729).
 */
export const groupEpochReasonSchema = z.enum(['create', 'device', 'removal', 'first_member', 'schedule', 'restore'])
export type GroupEpochReason = z.infer<typeof groupEpochReasonSchema>

export const hubChainGroupSchema = z.object({
  group: z.string().regex(/^[0-9a-f]{32}$/),
  kind: z.enum(['purpose', 'user', 'connector']),
  subject: z.string(),
  epoch: z.number().int().min(1),
  format: z.number().int(),
  /** The epoch public key of the format's KEM suite, signed into the chain. */
  pk: lowerHexSchema,
  escrow: hex32Schema.optional(),
  reason: groupEpochReasonSchema,
  index: z.object({ version: z.number().int(), commit: hex32Schema }).optional(),
  /** Derived: purpose → the users holding its permissions; user → the subject; connector → the connector. */
  members: z.array(z.string()),
})

export const hubChainStateSchema = z.object({
  hub: z.string(),
  head: z.object({ seq: z.number().int(), hash: z.string() }),
  founder: hex32Schema,
  /** `1` until the first bundle policy link: the founder holds every permission. */
  bootstrap: z.number().int().min(0).max(1),
  /** The catalogue version the chain is evaluated under at its head. */
  catalogVersion: catalogVersionSchema,
  bundles: z.array(hubChainBundleSchema),
  members: z.array(hubChainMemberSchema),
  userHeads: z.array(z.object({ user: hex32Schema, seq: z.number().int(), hash: hex32Schema })),
  groups: z.array(hubChainGroupSchema),
  escrow: z.object({ format: z.number().int(), pk: lowerHexSchema, hash: hex32Schema }).optional(),
  connectors: z.array(z.object({
    connector: z.string(),
    signingPk: hex32Schema,
    format: z.number().int(),
    encryptionPk: lowerHexSchema,
    manifestHash: hex32Schema,
  })),
  rotations: z.array(z.object({ group: z.string(), periodDays: z.number().int() })),
  recoveryGroup: z.object({
    format: z.number().int(),
    groupPk: lowerHexSchema,
    threshold: z.number().int(),
    holders: z.array(hex32Schema),
    commitments: hex32Schema,
    delayHours: z.number().int(),
    emergencyFloorHours: z.number().int(),
  }).optional(),
})
export type HubChainState = z.infer<typeof hubChainStateSchema>

/** An advisory finding on a valid chain (D13): `stale_signer`. */
export const hubChainAlertSchema = z.object({
  kind: z.enum(['stale_signer']),
  seq: z.number().int(),
  user: hex32Schema,
  device: hex32Schema,
})
export type HubChainAlert = z.infer<typeof hubChainAlertSchema>

/** The crate's answer to `verify` (`hub_chain::HubChainVerified`). */
export const hubChainVerifiedSchema = z.object({
  hub: z.string(),
  head: chainHeadSchema,
  state: hubChainStateSchema,
  stateHash: hex32Schema,
  alerts: z.array(hubChainAlertSchema),
})
export type HubChainVerified = z.infer<typeof hubChainVerifiedSchema>

// --- The crate's own shapes, as every host binding passes them ---

/** packages/crypto `sigchain::SigchainLink` — a user-chain link as the crate hashes and signs it. */
export const crateSigchainLinkSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  prevHash: z.string().nullable(),
  entryHash: z.string(),
  signerDeviceId: z.string(),
  signerPubkey: z.string(),
  signature: z.string(),
  timestamp: z.string(),
  payloadJson: z.string(),
})
export type CrateSigchainLink = z.infer<typeof crateSigchainLinkSchema>

/** packages/crypto `sigchain::ActiveDeviceKey`. */
export const activeDeviceKeySchema = z.object({
  devicePubkey: z.string(),
  encryptionPubkey: z.string(),
  format: z.number().int(),
})

/** packages/crypto `sigchain::SigchainVerifiedState`. */
export const sigchainVerifiedStateSchema = z.object({
  userPubkey: z.string(),
  verifiedCount: z.number().int(),
  headSeq: z.number().int(),
  headHash: z.string(),
  activeDevicePubkeys: z.array(z.string()),
  activeDeviceKeys: z.array(activeDeviceKeySchema),
  namedKeys: z.array(z.string()),
})
export type SigchainVerifiedState = z.infer<typeof sigchainVerifiedStateSchema>

/** A trusted anchor for a hub other than the one being verified. */
export const hubAnchorSchema = z.object({ hub: z.string(), head: chainHeadSchema })
export type HubAnchor = z.infer<typeof hubAnchorSchema>

/** packages/crypto `hub_chain::HubChainInput`. */
export const hubChainInputSchema = z.object({
  links: z.array(hubChainLinkSchema),
  userChains: z.array(z.array(crateSigchainLinkSchema)).optional(),
  hubChains: z.array(z.array(hubChainLinkSchema)).optional(),
  anchor: chainHeadSchema.optional(),
  hubAnchors: z.array(hubAnchorSchema).optional(),
})
export type HubChainInput = z.infer<typeof hubChainInputSchema>

/**
 * packages/crypto `hub_chain::HubChainBehindInput` (§5.7 "Server behind"): the
 * served chain, and the chain THIS device verified (`held`, from genesis) — its
 * own record, never the server's — with its trusted anchor.
 */
export const hubChainBehindInputSchema = z.object({
  links: z.array(hubChainLinkSchema),
  held: z.array(hubChainLinkSchema),
  userChains: z.array(z.array(crateSigchainLinkSchema)).optional(),
  hubChains: z.array(z.array(hubChainLinkSchema)).optional(),
  anchor: chainHeadSchema,
  hubAnchors: z.array(hubAnchorSchema).optional(),
})
export type HubChainBehindInput = z.infer<typeof hubChainBehindInputSchema>

/**
 * The crate's answer to `verifyBehind` (`hub_chain::HubChainBehind`): the
 * served chain is a strict prefix of the held one — a restore, not a rewrite.
 * `resubmit` is what the server lost, in order; `verified` is the HELD chain.
 */
export const hubChainBehindSchema = z.object({
  servedHead: chainHeadSchema,
  resubmit: z.array(hubChainLinkSchema),
  verified: hubChainVerifiedSchema,
})
export type HubChainBehind = z.infer<typeof hubChainBehindSchema>

// --- Building links from intent (packages/crypto `hub_chain::LinkIntentRequest`) ---

/**
 * What a client means a link to say (#3133). The crate derives every signed
 * field from it — `seq` and `prevHash` from `prev`, the body, its sorted sets,
 * `permsHash` — so no client builds, parses or hashes a link.
 */
export const linkIntentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('genesis'), bundles: z.array(z.string()) }),
  z.object({ type: z.literal('bundlePolicy'), bundle: z.string(), permissions: z.array(z.string()) }),
  z.object({ type: z.literal('roleGrant'), user: hex32Schema, bundle: z.string() }),
  z.object({ type: z.literal('roleRevoke'), user: hex32Schema, bundle: z.string() }),
  /** `escrow_set {format, pk}`; both absent removes the escrow key. */
  z.object({ type: z.literal('escrowSet'), format: z.number().int().min(2).max(2).optional(), pk: lowerHexSchema.optional() }),
  /** `policy {kind: rotation, group, periodDays}` (#2961 decision 4). */
  z.object({ type: z.literal('rotationPolicy'), group: z.string().regex(/^[0-9a-f]{32}$/), periodDays: z.number().int().min(1) }),
  /** `policy {kind: catalog, version}` (#3648): adopt catalogue `version`. */
  z.object({ type: z.literal('catalogUpgrade'), version: z.number().int().min(2) }),
])
export type LinkIntent = z.infer<typeof linkIntentSchema>

export const linkIntentRequestSchema = z.object({
  hub: z.string(),
  /** The verified head the link extends; `null` only for a genesis. */
  prev: chainHeadSchema.nullable(),
  signerUser: hex32Schema,
  signerUserHead: chainHeadSchema,
  intent: linkIntentSchema,
})
export type LinkIntentRequest = z.infer<typeof linkIntentRequestSchema>

/** `hub_chain::SignedIntent`: the signed link and the head it makes. */
export const signedIntentSchema = z.object({ link: hubChainLinkSchema, head: chainHeadSchema })
export type SignedIntent = z.infer<typeof signedIntentSchema>

/**
 * Content of a `KIND_HUB_KEYS` relay event (#2961): the hub's chain gained a
 * link (`chain`) or new grants were stored (`grants`). `publishEvent` reaches
 * every member device of the hub, so it says only which of the two changed —
 * never a group, an epoch, a recipient or any key material. A device answers it
 * by re-verifying the chain and re-adopting its own grants (a doorbell).
 * `.strict()` so a field added here by mistake fails validation loudly.
 */
export const hubKeysChangeSchema = z.enum(['chain', 'grants'])
export type HubKeysChange = z.infer<typeof hubKeysChangeSchema>

export const hubKeysRelayEventSchema = z
  .object({ change: hubKeysChangeSchema })
  .strict()
export type HubKeysRelayEvent = z.infer<typeof hubKeysRelayEventSchema>

// --- Routes: GET/POST /api/hubs/:hubId/chain ---

/**
 * `GET /hubs/:hubId/bundles` (#3648): the catalogue version to expand the
 * bundles at. Absent: the hub chain's own version. An admin device adopting a
 * newer catalogue asks for that version, to re-sign its bundles under it.
 */
export const hubBundlesQuerySchema = z.object({
  catalogVersion: z.coerce.number().int().min(1).optional(),
})

/** Fetch forward: links with `seq >= from`, at most `limit`, in seq order. */
export const hubChainQuerySchema = z.object({
  from: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
})

export const hubChainResponseSchema = z.object({
  hubId: z.string(),
  links: z.array(hubChainLinkSchema),
  /** The head the server holds, or `null` for a hub with no chain. */
  head: chainHeadSchema.nullable(),
  /** More links follow the last one returned: fetch again from its seq + 1. */
  hasMore: z.boolean(),
  /**
   * When the hub's restore hold lapses (ISO 8601), present only while it is
   * held (#3729 rule 7). While held the server takes hub links only as
   * replays, so no device signs a job for the hub; a role manager lifts it
   * once the lost links are back (`POST /api/hubs/:hubId/chain/hold/lift`).
   * A time in the past means the lapse is waiting: a device replayed a link,
   * verified, naming a head the server still lacks. Its
   * presence is the verdict; no device clock is compared with it.
   */
  restoreHoldUntil: z.string().optional(),
})
export type HubChainResponse = z.infer<typeof hubChainResponseSchema>

/**
 * `POST /api/hubs/:hubId/chain/hold/lift` (#3729 rule 7).
 *
 * - `head`: the head the role manager's device verified the hub at; the server
 *   must hold exactly it.
 * - `anchor`: the head the device held BEFORE that read (its persisted
 *   verified anchor). It must be a link past the head the restore left the
 *   chain at, and on the server's chain. A weak, honest-device check: every
 *   read moves a device's anchor to the server's head, so it holds as soon as
 *   any device has replayed one link past the restored head and this one has
 *   read it. The server's real guard is the held head a verified replay
 *   recorded (`restore_chain_behind`), which covers only devices that have
 *   replayed.
 */
export const liftRestoreHoldBodySchema = z.object({
  head: chainHeadSchema,
  anchor: chainHeadSchema,
})
export type LiftRestoreHoldBody = z.infer<typeof liftRestoreHoldBodySchema>

/**
 * Why `POST /api/hubs/:hubId/chain/hold/lift` refused (409), besides
 * `chain_head_moved`: the device's anchor is not a link past the restored head
 * that the server holds (`restore_anchor_not_past`), or a device replayed a
 * link the server still lacks (`restore_chain_behind`).
 */
export const liftRestoreHoldRefusalCodeSchema = z.enum(['restore_anchor_not_past', 'restore_chain_behind'])
export type LiftRestoreHoldRefusalCode = z.infer<typeof liftRestoreHoldRefusalCodeSchema>

/** The 409 of a lift refused for its anchor or a known-short chain. */
export const liftRestoreHoldRefusedResponseSchema = z.object({
  error: z.string(),
  code: liftRestoreHoldRefusalCodeSchema,
})

/** `POST /api/hubs/:hubId/chain/hold/lift`: whether the restore hold was still in force when lifted. */
export const liftRestoreHoldResponseSchema = z.object({
  wasHeld: z.boolean(),
})
export type LiftRestoreHoldResponse = z.infer<typeof liftRestoreHoldResponseSchema>

/** Append one link. The link's `prevHash` and `seq` are its compare-and-set against the head. */
// `POST /api/hubs/:hubId/chain`'s body is `appendHubChainLinkBodySchema` in
// ./sealed: a `group_epoch` link carries its epoch's grants, and the grant
// schema lives there.

export const appendHubChainLinkResponseSchema = z.object({
  head: chainHeadSchema,
})
export type AppendHubChainLinkResponse = z.infer<typeof appendHubChainLinkResponseSchema>

/**
 * The append lost a race (409): another link took this seq. Re-read the chain,
 * re-evaluate authority against the new head, re-sign and retry (§5.1).
 */
export const hubChainHeadMovedResponseSchema = z.object({
  error: z.string(),
  code: z.literal('chain_head_moved'),
  head: chainHeadSchema.nullable(),
})

/** Every 409 of a lift: the head moved, or the anchor or a known-short chain refused it. */
export const liftRestoreHoldConflictResponseSchema = z.union([hubChainHeadMovedResponseSchema, liftRestoreHoldRefusedResponseSchema])

/**
 * The link is valid but would leave no member able to manage roles (409): the
 * hub could never sign a role link again. Re-signing the same intent cannot
 * succeed; the writer must change what it asks for.
 */
export const hubChainLastAdminResponseSchema = z.object({
  error: z.string(),
  code: z.literal('chain_last_admin'),
})

/** Every 409 an append answers, told apart by `code`. */
export const hubChainConflictResponseSchema = z.discriminatedUnion('code', [
  hubChainHeadMovedResponseSchema,
  hubChainLastAdminResponseSchema,
])
export type HubChainConflictResponse = z.infer<typeof hubChainConflictResponseSchema>

/** A link the crate refused (400), by its closed rejection code. */
export const hubChainRejectedResponseSchema = z.object({
  error: z.string(),
  code: z.string(),
})

/**
 * What a founder signs into a new hub's chain (#2963): the bundles its genesis
 * gives the founder — the catalog's founder role, chosen by permission — each
 * with the concrete permissions its `policy {kind: bundle}` link commits.
 */
export const hubFoundingBundleSchema = z.object({ bundle: z.string(), permissions: z.array(z.string()) })
export type HubFoundingBundle = z.infer<typeof hubFoundingBundleSchema>

export const hubFoundingResponseSchema = z.object({
  bundles: z.array(hubFoundingBundleSchema),
  /**
   * The catalogue version the permissions were expanded at (#3648): for
   * founding, the newest (a genesis the crate builds pins it); for an existing
   * hub, its chain's version unless the request asked for another.
   */
  catalogVersion: z.number().int().min(1),
})
export type HubFoundingResponse = z.infer<typeof hubFoundingResponseSchema>

/**
 * The members a hub's chain still lists whose account has been erased or
 * deactivated (#2961 Model 3): the queue of the admin-client job that signs
 * their `role_revoke`s, after which every group they could hold rotates.
 */
export const hubErasedMembersResponseSchema = z.object({ members: z.array(hex32Schema) })
export type HubErasedMembersResponse = z.infer<typeof hubErasedMembersResponseSchema>

// --- Recovery approvals (D14, §5.8) ---

/** One share holder's approval of a recovery, signed through the crate. */
export const recoveryApprovalSchema = z.object({
  type: z.literal('recovery_approval'),
  hub: z.string(),
  hubHead: chainHeadSchema,
  subjectUser: hex32Schema,
  newSigningPk: hex32Schema,
  newEncryptionPk: lowerHexSchema,
  session: z.string(),
  holderUser: hex32Schema,
  holderDevice: hex32Schema,
  sig: ed25519SignatureHexSchema,
})
export type RecoveryApproval = z.infer<typeof recoveryApprovalSchema>

export const unsignedRecoveryApprovalSchema = recoveryApprovalSchema.omit({ type: true, holderDevice: true, sig: true })
export type UnsignedRecoveryApproval = z.infer<typeof unsignedRecoveryApprovalSchema>

// --- Invite records (#3142, wire spec §5.7) ---

/**
 * What an inviter's device signs when it creates an invite (`hub_chain::HubInviteIntent`):
 * the code (the crate hashes it), the bundles the redeemer is to receive, the
 * inviter's verified head of the hub's chain, and their own user-chain head.
 */
export const hubInviteIntentSchema = z.object({
  hub: z.string().min(1).max(64),
  code: z.uuid(),
  bundles: z.array(z.string().min(1)).min(1),
  anchor: chainHeadSchema,
  inviter: hex32Schema,
  inviterUserHead: chainHeadSchema,
})
export type HubInviteIntent = z.infer<typeof hubInviteIntentSchema>

/**
 * An invite record as the crate signed it and as the server stores and serves
 * it (`hub_chain::SignedHubInvite`). `bundles` is a sorted set and
 * `inviteCodeHash` names the bearer code without disclosing it. An admin device
 * verifies it against the chain (`verifyInvite`) before it signs anyone in.
 */
export const signedHubInviteSchema = z.object({
  hub: z.string().min(1).max(64),
  inviteCodeHash: hex32Schema,
  bundles: z.array(z.string().min(1)).min(1),
  anchor: chainHeadSchema,
  inviter: hex32Schema,
  inviterUserHead: chainHeadSchema,
  inviterDevice: hex32Schema,
  sig: ed25519SignatureHexSchema,
})
export type SignedHubInvite = z.infer<typeof signedHubInviteSchema>

/** What `verifyInvite` is handed (`hub_chain::HubInviteInput`). */
export interface HubInviteInput {
  invite: SignedHubInvite
  links: HubChainLink[]
  userChains: CrateSigchainLink[][]
  /** With a code, the record must name that code's hash (the server, at creation). */
  code?: string
  /** This device's trusted head of the hub's chain: the served chain must contain it. */
  anchor?: ChainHead
}

/** A verified invite record (`hub_chain::HubInviteVerified`): the facts a host may act on. */
export interface HubInviteVerified {
  hub: string
  inviter: string
  inviteCodeHash: string
  bundles: string[]
  anchor: ChainHead
}

/** A user-chain verification request (`hub_chain` `verifySigchain` / `pukAddresses`). */
export interface SigchainVerifyRequest {
  links: CrateSigchainLink[]
  userChains?: CrateSigchainLink[][]
  hubChains?: HubChainLink[][]
  hubAnchors?: HubAnchor[]
}

/**
 * The head of its own user chain a device persisted after it last verified it
 * (`hub_chain::HeldUserHead`; PROTOCOL "The verified head"). The device's own
 * record, never the server's.
 */
export interface HeldUserHead {
  userPubkey: string
  seq: number
  hash: string
}

/**
 * A PUK operation's chain request (create, open, rotate, `pukAddresses`): the
 * user chain as served, and `heldHead`, the head this device persisted for its
 * own chain. The crate refuses a served chain that is not `heldHead` or a
 * strict extension of it as `puk_head_not_extended` (#4042), so a chain cut
 * short before a `device_remove` never re-admits the removed device.
 */
export interface PukChainRequest extends SigchainVerifyRequest {
  heldHead: HeldUserHead
}

/**
 * Where a device's PUK seed is sealed (`puk::PukAddress`): the device ID its
 * user's chain names for it — the ID the envelope's AAD binds and the server
 * addresses it by — and the X25519 key the chain names. Read from the verified
 * chain, never a device's local ID, which differs on a device restored from a
 * backup (#4036).
 */
export interface PukAddress {
  deviceId: string
  devicePubkey: string
  x25519Pubkey: string
}

/**
 * The request and answer of each `hub_chain::call` op — the one JSON entry
 * point every host binding exposes (server `ffi_hub_chain`, desktop
 * `hub_chain_call`, mobile `mobileHubChain`).
 */
export interface HubChainOps {
  verify: { request: HubChainInput; answer: HubChainVerified }
  verifyBehind: { request: HubChainBehindInput; answer: HubChainBehind }
  signingMessage: { request: { unsigned: UnsignedHubLink; signerDevice: string }; answer: { entryHash: string; message: string } }
  assemble: { request: { unsigned: UnsignedHubLink; signerDevice: string; sig: string }; answer: HubChainLink }
  permsHash: { request: { permissions: string[] }; answer: { permsHash: string } }
  verifySigchain: { request: SigchainVerifyRequest; answer: SigchainVerifiedState }
  /**
   * The PUK address of every active device of the verified chain: the
   * recipients of a PUK rotation (the rotation itself resolves them in the
   * crate, from the same chain). An active device with no address (a
   * recovered device) is refused as `puk_no_address`, never left out; two
   * active devices under one device ID as `puk_duplicate_device_id`; a served
   * chain that does not extend `heldHead` as `puk_head_not_extended`.
   */
  pukAddresses: {
    request: PukChainRequest
    answer: { userPubkey: string; headSeq: number; headHash: string; addresses: PukAddress[] }
  }
  /**
   * The `POST /users/:pubkey/sigchain` body re-submitting a held user-chain
   * link with every signed field unchanged (`sigchain::append_body`). A link
   * whose hash or signature is not its own is refused.
   */
  sigchainAppendBody: { request: { link: CrateSigchainLink }; answer: { body: AppendSigchainLinkBody } }
  approvalMessage: { request: { approval: UnsignedRecoveryApproval; holderDevice: string }; answer: { message: string } }
  inviteCodeHash: { request: { code: string }; answer: { inviteCodeHash: string } }
  inviteMessage: { request: { intent: HubInviteIntent; inviterDevice: string }; answer: { message: string } }
  verifyInvite: { request: HubInviteInput; answer: HubInviteVerified }
  build: { request: LinkIntentRequest; answer: UnsignedHubLink }
  usersNamed: { request: { links: HubChainLink[] }; answer: { users: string[] } }
  vocabulary: { request: { catalogVersion?: number }; answer: { roleManagement: string; readerPurposes: Record<string, string[]> } }
}
