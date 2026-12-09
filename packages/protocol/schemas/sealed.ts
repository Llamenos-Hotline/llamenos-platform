/**
 * Format-2 wire shapes (#2961; wire spec
 * docs/superpowers/specs/2026-11-24-encryption-v2-wire-format.md §2.7–§2.9).
 *
 * These describe only what crosses the wire. Every AAD, label, tier and check
 * lives in packages/crypto (`sealed`, `grants`, `index_key`, `thread_key`,
 * `group_keys`): the server validates grants and generation records through
 * `ffi_v2` before storing them, and every client opens them through its own
 * crate binding. Every byte string is lowercase hex, length-checked per the
 * format-2 suite (X-Wing, D16); no `enc` or `ct` here is a bare string.
 */
import { z } from 'zod'
import { hexBytes, hexBytesMin, hpkeKeyWrapCtSchema, kemEnc, kemPk } from './common'
import { chainHeadSchema, type HubChainInput, type HubChainLink } from './hub-chain'

const hex16Schema = hexBytes(16)
const hex32Schema = hexBytes(32)
const ed25519SignatureHexSchema = hexBytes(64)
/**
 * Exactly format 2. A bounded integer, not `z.literal(2)`: a numeric literal
 * becomes a numeric enum that the Swift/Kotlin codegen cannot name.
 */
const format2Schema = z.number().int().min(2).max(2)
/** The §2.1 identifier profile: a slug or lowercase hex. */
const idSchema = z.string().regex(/^(?:[0-9a-z][0-9a-z-]{0,63}|[0-9a-f]{1,128})$/, 'Outside the identifier profile')

/** The crate's closed tier enum (§2.1), as the client op surface names it. */
export const sealedTierNameSchema = z.enum(['summary', 'fields', 'pii', 'hub', 'thread-key', 'message', 'export'])
export type SealedTierName = z.infer<typeof sealedTierNameSchema>
/**
 * The tiers the `openTier` op returns to a host. A thread key's secret never
 * leaves the crate: `openTier` refuses `thread-key` (`thread_key_not_host_readable`)
 * and a generation is opened only by `adoptThread`.
 */
export type HostOpenableTierName = Exclude<SealedTierName, 'thread-key'>

/** The tier numbers the database and headers carry. */
export const SEALED_TIER_NUMBER = {
  summary: 1,
  fields: 2,
  pii: 3,
  hub: 4,
  'thread-key': 5,
  message: 6,
  export: 7,
} as const satisfies Record<SealedTierName, number>

/** `(hub, typeRef, doc, schemaVersion)`: what a content AAD binds besides the tier. */
export const docRefSchema = z.object({
  hub: idSchema,
  typeRef: idSchema,
  doc: idSchema,
  schemaVersion: z.number().int().min(0),
  /** The thread a `message` tier belongs to, and only that tier: the content AAD binds it (§2.7). */
  thread: idSchema.optional(),
})
export type DocRef = z.infer<typeof docRefSchema>

/** One header (§2.7). `rk` 1 = group epoch, 2 = thread key. */
export const sealedHeaderSchema = z.object({
  tier: z.number().int().min(1).max(7),
  rk: z.number().int().min(1).max(2),
  rid: hex16Schema,
  epoch: z.number().int().min(1),
  head: chainHeadSchema,
  enc: kemEnc(2),
  ct: hpkeKeyWrapCtSchema,
})
export type SealedHeader = z.infer<typeof sealedHeaderSchema>

/** A sealed tier: `hex(u16be(format) ‖ nonce ‖ ct ‖ tag)` and one header per reader. */
export const sealedTierSchema = z.object({
  tier: z.number().int().min(1).max(7),
  /** Format prefix 2 + nonce 12 + the smallest padded bucket (512) + tag 16. */
  blob: hexBytesMin(2 + 12 + 512 + 16),
  headers: z.array(sealedHeaderSchema).min(1),
})
export type SealedTier = z.infer<typeof sealedTierSchema>

/**
 * A `hub`-tier document as a write carries it (#2961 "The hub key today, and
 * the move"): hub vocabulary — a tag, team, hub role or shift name — sealed
 * to the `members` group's current epoch. The server's write guard refuses it
 * unless a header exists for `members` at that epoch per the chain.
 */
export const hubTierSchema = sealedTierSchema.extend({ tier: z.number().int().min(4).max(4) })
export type HubTier = z.infer<typeof hubTierSchema>

/** A sealed document as a read returns it: its format, its blob and every header it holds. */
export const storedSealedTierSchema = sealedTierSchema.extend({ format: format2Schema })
export type StoredSealedTier = z.infer<typeof storedSealedTierSchema>

/** The document type of each hub-vocabulary value: what its content AAD binds as `typeRef`. */
export const HUB_VALUE_TYPE = {
  tag: 'tag',
  team: 'team',
  role: 'hub-role',
} as const
export type HubValueType = (typeof HUB_VALUE_TYPE)[keyof typeof HUB_VALUE_TYPE]

/** The definition version hub-vocabulary documents are written under (a re-wrap rebuilds the AAD from it). */
export const HUB_VALUE_SCHEMA_VERSION = 1

/** The `members` group (#2961 decision 1): every user holding a role grant in the hub. */
export const MEMBERS_GROUP = { kind: 'purpose', subject: 'members' } as const
/** The `admins` group: the `admin` reader purpose. */
export const ADMINS_GROUP = { kind: 'purpose', subject: 'admin' } as const

/** The type and definition version a thread's `message` documents are sealed under (the content AAD binds both). */
export const MESSAGE_DOC_TYPE = 'message'
export const MESSAGE_SCHEMA_VERSION = 1

/**
 * The `message` document `messageId` of `thread` in `hub`. The thread is bound
 * in the content AAD, so a message opens under its own thread only.
 */
export function messageDocRef(hub: string, thread: string, messageId: string): DocRef {
  return { hub, typeRef: MESSAGE_DOC_TYPE, doc: messageId, schemaVersion: MESSAGE_SCHEMA_VERSION, thread }
}

/**
 * The responders of a channel (#2961 decision 1): the holders of
 * `conversations:claim-<channel>` in the hub, as a `perm:` purpose group.
 */
export function respondersGroup(channel: string): { kind: 'purpose'; subject: string } {
  return { kind: 'purpose', subject: `perm:conversations:claim-${channel}` }
}

/** The channels a conversation thread runs on: each has its own responders group. */
export const THREAD_CHANNELS = ['sms', 'whatsapp', 'signal', 'rcs', 'web'] as const

/** Every responders group a hub keeps, one per channel; an admin's app creates them with the reader purposes. */
export const RESPONDER_GROUPS: ReadonlyArray<{ kind: 'purpose'; subject: string }> = THREAD_CHANNELS.map(respondersGroup)

/**
 * Who a conversation's thread key is sealed to (wire §2.7): the channel's
 * responders and `admins` while it waits — responders may read before claim —
 * and the assignee's own user group and `admins` once it is claimed or
 * transferred. The server refuses a generation sealed to any other set, and
 * every client checks the set it is asked to seal to against this rule.
 */
export function threadReadersFor(channel: string, assignedTo: string | null | undefined): Array<{ kind: 'purpose' | 'user'; subject: string }> {
  return assignedTo
    ? [{ kind: 'user', subject: assignedTo }, ADMINS_GROUP]
    : [respondersGroup(channel), ADMINS_GROUP]
}

/** The document type of a notes export (#2961 decision 2): a personal artifact. */
export const NOTES_EXPORT_TYPE = 'notes-export'

/**
 * A notes export file: the `export` tier sealed to the exporting user's own
 * per-hub user group (#2961 decision 2), and the document it binds — what
 * opening it again needs. Nothing in it is readable without that user's epoch.
 */
export const notesExportFileSchema = z.object({
  doc: docRefSchema,
  sealed: storedSealedTierSchema,
})
export type NotesExportFile = z.infer<typeof notesExportFileSchema>

/** A grant row (§2.8). */
export const groupGrantSchema = z.object({
  hub: idSchema,
  group: hex16Schema,
  epoch: z.number().int().min(1),
  format: format2Schema,
  rkind: z.number().int().min(1).max(3),
  rkeyId: hex32Schema,
  /** Empty for an escrow grant. */
  ownerUser: z.union([hex32Schema, z.literal('')]),
  pukGeneration: z.number().int().min(0),
  enc: kemEnc(2),
  ct: hpkeKeyWrapCtSchema,
  granterUser: hex32Schema,
  granterDevice: hex32Schema,
  granterHead: chainHeadSchema,
  /** The granter's user-chain head at signing: check 3 judges its device there (§2.8). */
  granterUserHead: chainHeadSchema,
  sig: ed25519SignatureHexSchema,
})
export type GroupGrant = z.infer<typeof groupGrantSchema>

/** `POST /api/hubs/:hubId/grants`: grants an admin device made. */
export const postGroupGrantsBodySchema = z.object({ grants: z.array(groupGrantSchema).min(1).max(500) })
export type PostGroupGrantsBody = z.infer<typeof postGroupGrantsBodySchema>

/** `GET /api/hubs/:hubId/grants`: the grants addressed to the caller's devices, or (`all=1`, group managers) every grant's index. */
export const groupGrantsResponseSchema = z.object({ grants: z.array(groupGrantSchema) })
export type GroupGrantsResponse = z.infer<typeof groupGrantsResponseSchema>

/** `POST /api/hubs/:hubId/keys/grants`: how many of the grants were new. */
export const postGroupGrantsResponseSchema = z.object({ stored: z.number().int().min(0) })
export type PostGroupGrantsResponse = z.infer<typeof postGroupGrantsResponseSchema>

/** One group as the chain's current state names it. */
export const currentEpochGroupSchema = z.object({
  group: hex16Schema,
  kind: z.enum(['purpose', 'user', 'connector']),
  subject: z.string(),
  epoch: z.number().int().min(1),
  format: z.number().int(),
  members: z.array(z.string()),
})
export type CurrentEpochGroup = z.infer<typeof currentEpochGroupSchema>

/** `GET /api/hubs/:hubId/keys/epochs`: every group's current epoch, per the chain. */
export const currentEpochsResponseSchema = z.object({ head: chainHeadSchema, groups: z.array(currentEpochGroupSchema) })
export type CurrentEpochsResponse = z.infer<typeof currentEpochsResponseSchema>

/** One existing grant, as the pending-grant job needs it. */
export const groupGrantIndexSchema = z.object({ group: hex16Schema, epoch: z.number().int().min(1), rkeyId: hex32Schema })
export type GroupGrantIndex = z.infer<typeof groupGrantIndexSchema>

export const groupGrantIndexResponseSchema = z.object({ existing: z.array(groupGrantIndexSchema) })
export type GroupGrantIndexResponse = z.infer<typeof groupGrantIndexResponseSchema>

/** An index-key wrap row (§2.9). */
export const indexKeyWrapSchema = z.object({
  hub: idSchema,
  group: hex16Schema,
  version: z.number().int().min(1),
  epoch: z.number().int().min(1),
  enc: kemEnc(2),
  ct: hpkeKeyWrapCtSchema,
})
export type IndexKeyWrap = z.infer<typeof indexKeyWrapSchema>

/**
 * A thread-key generation record (§2.7). `signer`, `signerUser`, `head`,
 * `signerUserHead` and `sig` are null only at generation 1. The two heads are
 * where the signer is judged: its permission at `head`, its device at
 * `signerUserHead` — a later removal does not reach back into history.
 */
export const threadGenerationRecordSchema = z.object({
  thread: idSchema,
  gen: z.number().int().min(1),
  format: format2Schema,
  pk: kemPk(2),
  signer: hex32Schema.nullable(),
  signerUser: hex32Schema.nullable(),
  head: chainHeadSchema.nullable(),
  signerUserHead: chainHeadSchema.nullable(),
  sig: ed25519SignatureHexSchema.nullable(),
})
export type ThreadGenerationRecord = z.infer<typeof threadGenerationRecordSchema>

/** A generation: its record and its sealed secret (the `thread_key` tier). */
export const threadGenerationSchema = z.object({
  record: threadGenerationRecordSchema,
  sealed: sealedTierSchema,
})
export type ThreadGeneration = z.infer<typeof threadGenerationSchema>

/** `GET /api/hubs/:hubId/keys/stale-headers`: headers below their group's current epoch, with their documents. */
export const staleHeadersResponseSchema = z.object({ stale: z.array(z.object({ doc: docRefSchema, header: sealedHeaderSchema })) })
export type StaleHeadersResponse = z.infer<typeof staleHeadersResponseSchema>

/**
 * `POST /api/hubs/:hubId/keys/headers/rewrap`: one header moved to its group's
 * current epoch. The document is named whole — `(hub, typeRef, doc)` — because
 * a document id is unique only within its type in its hub.
 */
export const rewrapHeaderBodySchema = z.object({
  doc: docRefSchema,
  from: z.object({ tier: z.number().int(), rk: z.number().int(), rid: hex16Schema, epoch: z.number().int() }),
  to: sealedHeaderSchema,
})
export type RewrapHeaderBody = z.infer<typeof rewrapHeaderBodySchema>

export const rewrapHeaderResponseSchema = z.object({ replaced: z.boolean() })
export type RewrapHeaderResponse = z.infer<typeof rewrapHeaderResponseSchema>

/** `GET /api/conversations/:id/thread-keys`: every generation, in order. */
export const threadGenerationsResponseSchema = z.object({ generations: z.array(threadGenerationSchema) })
export type ThreadGenerationsResponse = z.infer<typeof threadGenerationsResponseSchema>

/** `POST /api/conversations/:id/thread-keys`: a client-minted generation. 409 if another won the race. */
export const postThreadGenerationBodySchema = z.object({ generation: threadGenerationSchema })
export type PostThreadGenerationBody = z.infer<typeof postThreadGenerationBodySchema>

/** A group a writer names: by id, or by kind and subject. */
export const groupRefSchema = z.union([
  z.object({ group: hex16Schema }),
  z.object({ kind: z.enum(['purpose', 'user']), subject: z.string() }),
])
export type GroupRef = z.infer<typeof groupRefSchema>

/** The server-written thread-key generation 1: public material only (§2.7 rule 1). */
export interface MintedGeneration1 {
  pk: string
  record: ThreadGenerationRecord
  sealed: SealedTier
}

/**
 * The request and answer of each `group_keys::server_call` op — the server's
 * one format-2 entry point (`ffi_v2`). The server holds no epoch secret.
 */
export interface V2ServerOps {
  verifyGrant: { request: { chain: HubChainInput; grant: GroupGrant }; answer: { ok: true } }
  currentEpochs: { request: { chain: HubChainInput }; answer: CurrentEpochsResponse }
  sealFor: {
    request: {
      chain: HubChainInput
      doc: DocRef
      tier: SealedTierName
      plaintextHex: string
      groups?: GroupRef[]
      threads?: ThreadGenerationRecord[]
    }
    answer: SealedTier
  }
  mintThreadGen1: { request: { chain: HubChainInput; thread: string; readers: GroupRef[] }; answer: MintedGeneration1 }
  verifyGeneration: { request: { chain: HubChainInput; generation: ThreadGeneration }; answer: { ok: true } }
  threadRid: { request: { hub: string; thread: string }; answer: { rid: string } }
  rkeyId: { request: { format: number; rkey: string }; answer: { rkeyId: string } }
  threadAssignee: { request: { chain: HubChainInput; user: string }; answer: { status: V2ThreadAssignee } }
}

/**
 * Whether a thread may be assigned to a user, who reads it through their own
 * user group (wire §2.7). `awaiting_epoch`: they left the hub since that
 * group's current epoch, whose grants went with them.
 */
export type V2ThreadAssignee = 'ready' | 'not_member' | 'no_user_group' | 'awaiting_epoch'

/** An alert from adopting a grant or generation: the closed code, shown to the user (#2961 A2). */
export interface V2KeyAlert {
  hub: string
  group: string
  epoch: number
  code: string
  detail: string
}

/**
 * A group whose current epoch someone who could hold it is no longer entitled
 * to ("rotation pending"). A `user` group's next epoch is signed by its
 * subject's own device; the rest by anyone who may manage groups.
 */
export interface V2RotationPending {
  group: string
  kind: 'purpose' | 'user' | 'connector'
  subject: string
  epoch: number
  /** Users by key; `''` for an escrow key since replaced or removed. */
  departed: string[]
}

/**
 * A grant a pending-grant job did not write (#1105). `reason` is
 * `no_device_key`, `escrow_rotated` (the epoch names an escrow key since
 * replaced or removed) or the closed code the crate refused that one grant with.
 */
export interface V2Unreachable {
  group: string
  epoch: number
  /** The recipient's user; empty for the escrow key. */
  user: string
  reason: string
}

/**
 * The request and answer of each `group_keys::call` op — the client's one
 * format-2 entry point (desktop `v2_call`, mobile `mobileV2`). Epoch and
 * thread secrets never leave the crate.
 */
export interface V2ClientOps {
  loadHub: { request: { chain: HubChainInput }; answer: { head: { seq: number; hash: string } } }
  adoptGrants: { request: { hub: string; grants: GroupGrant[] }; answer: { adopted: { group: string; epoch: number }[]; alerts: V2KeyAlert[] } }
  heldEpochs: { request: { hub: string }; answer: { held: { group: string; epoch: number }[]; forked: boolean } }
  rotationPending: { request: { hub: string }; answer: { pending: V2RotationPending[] } }
  sealTier: {
    request: { doc: DocRef; tier: SealedTierName; plaintextHex: string; groups?: GroupRef[]; threads?: ThreadGenerationRecord[] }
    answer: SealedTier
  }
  openTier: { request: { format: number; doc: DocRef; tier: HostOpenableTierName; blob: string; headers: SealedHeader[] }; answer: { plaintextHex: string } }
  rewrap: { request: { format: number; doc: DocRef; tier: SealedTierName; header: SealedHeader; to: GroupRef }; answer: SealedHeader }
  rotateGroup: {
    request: { hub: string; signerUserHead: { seq: number; hash: string }; target: Partial<{ group: string; kind: string; subject: string }>; reason: 'create' | 'removal' | 'schedule' | 'device' }
    answer: HubChainLink
  }
  pendingGrants: { request: { hub: string; existing: GroupGrantIndex[] }; answer: { grants: GroupGrant[]; unreachable: V2Unreachable[] } }
  mintThread: { request: { hub: string; thread: string; gen: number; readers: GroupRef[] }; answer: ThreadGeneration }
  adoptThread: { request: { hub: string; generation: ThreadGeneration }; answer: { gen: number } }
  threadRid: { request: { hub: string; thread: string }; answer: { rid: string } }
  openIndexKey: { request: { wrap: IndexKeyWrap }; answer: { commitVerified: true; version: number } }
}
