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
import { hexBytes, hexBytesBetween, hpkeKeyWrapCtSchema, kemEnc, kemPk } from './common'
import { chainHeadSchema, hubChainLinkSchema, type GroupEpochReason, type HubChainInput, type HubChainLink } from './hub-chain'

const hex16Schema = hexBytes(16)
const hex32Schema = hexBytes(32)
const ed25519SignatureHexSchema = hexBytes(64)
/**
 * Exactly format 2. A bounded integer, not `z.literal(2)`: a numeric literal
 * becomes a numeric enum that the Swift/Kotlin codegen cannot name.
 */
/** The largest chain seq: seqs are stored in PostgreSQL `integer` columns (`hub_chain_links.seq`, `hubs.restore_behind_seq`). */
const MAX_CHAIN_SEQ = 2_147_483_647

const format2Schema = z.number().int().min(2).max(2)
/** The §2.1 identifier profile: a slug or lowercase hex. */
const idSchema = z.string().regex(/^(?:[0-9a-z][0-9a-z-]{0,63}|[0-9a-f]{1,128})$/, 'Outside the identifier profile')

/** The crate's closed tier enum (§2.1), as the client op surface names it. */
export const sealedTierNameSchema = z.enum(['summary', 'fields', 'pii', 'hub', 'thread-key', 'message', 'export', 'file'])
export type SealedTierName = z.infer<typeof sealedTierNameSchema>
/**
 * The tiers the `openTier` op returns to a host. A thread key's secret never
 * leaves the crate: `openTier` refuses `thread-key` (`thread_key_not_host_readable`)
 * and a generation is opened only by `adoptThread`. A `file` tier's plaintext is
 * the file's content key, which never leaves the crate either: `openTier`
 * refuses it (`file_key_not_host_readable`) and a file is opened only by the
 * crate's file operations (#3245).
 */
export type HostOpenableTierName = Exclude<SealedTierName, 'thread-key' | 'file'>
/**
 * The tiers a host seals through `sealTier` (and the server through `sealFor`).
 * A file's content key is drawn inside the crate, never chosen by a host:
 * tier `file` is refused (`file_key_not_host_sealable`, #3245).
 */
export type HostSealableTierName = Exclude<SealedTierName, 'file'>

/** The tier numbers the database and headers carry. */
export const SEALED_TIER_NUMBER = {
  summary: 1,
  fields: 2,
  pii: 3,
  hub: 4,
  'thread-key': 5,
  message: 6,
  export: 7,
  // Spec #3007 calls this "tier 7"; 7 was already `export`, so the file tier is 8 (#3245).
  file: 8,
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

/**
 * One header (§2.7). `hk`, the header kind: 1 = group epoch, 2 = thread key
 * (whose `epoch` is the thread-key generation, §2.1). Not the grant field
 * `rkind` (device, PUK, escrow).
 */
export const sealedHeaderSchema = z.object({
  tier: z.number().int().min(1).max(8),
  hk: z.number().int().min(1).max(2),
  rid: hex16Schema,
  epoch: z.number().int().min(1),
  head: chainHeadSchema,
  enc: kemEnc(2),
  ct: hpkeKeyWrapCtSchema,
})
export type SealedHeader = z.infer<typeof sealedHeaderSchema>

/** The crate's smallest padded bucket (`padding.rs`): every bucket is a power of two from here. */
const MIN_PADDED_BUCKET = 512

/** The padded bucket `plaintextBytes` lands in: `[u32 length ‖ plaintext ‖ padding]`, rounded up to a power of two. */
export function paddedBucketFor(plaintextBytes: number): number {
  let bucket = MIN_PADDED_BUCKET
  while (bucket < 4 + plaintextBytes) bucket *= 2
  return bucket
}

/** The format prefix and the key commitment a sealed blob starts with, in bytes. */
const BLOB_FORMAT_BYTES = 2
const BLOB_COMMIT_BYTES = 32
/** Bytes a blob carries besides its padded plaintext: the format prefix, the key commitment, the nonce and the tag. */
const BLOB_OVERHEAD_BYTES = BLOB_FORMAT_BYTES + BLOB_COMMIT_BYTES + 12 + 16

/** The size of a sealed blob whose plaintext is at most `plaintextBytes`: the padded bucket and the blob's fixed fields. */
export function sealedBlobBytesFor(plaintextBytes: number): number {
  return BLOB_OVERHEAD_BYTES + paddedBucketFor(plaintextBytes)
}

/**
 * The commitment to its DEK that a sealed blob carries (#3674), as hex. The
 * server serves it with a re-wrap work item: the client's crate refuses a
 * header that does not open to that key (`header_key_mismatch`). It reveals
 * nothing about the key.
 */
export function sealedBlobCommit(blobHex: string): string {
  return blobHex.slice(2 * BLOB_FORMAT_BYTES, 2 * (BLOB_FORMAT_BYTES + BLOB_COMMIT_BYTES))
}

/**
 * The largest plaintext each sealed document type may carry, in bytes. A write
 * whose blob is larger than that plaintext's bucket is refused: the server
 * cannot read the blob, so its size is the only thing it can bound.
 *
 * - `message`: a message's text is at most 65536 UTF-16 units (the same cap
 *   `plaintextForSending` carries), which is at most 3 bytes each in UTF-8.
 * - `tag`, `team`: their label/name and category/description were each capped
 *   at 65536 hex characters (32 KiB) before format 2; one document holds both.
 * - `hub-role`: its name and description were each capped at 4096 hex
 *   characters (#2780); one document holds both, so 4 KiB of plaintext.
 * - `thread-key`: a generation's secret is a 32-byte X-Wing seed.
 */
export const SEALED_PLAINTEXT_MAX_BYTES = {
  message: 3 * 65536,
  tag: 65536 - 4,
  team: 65536 - 4,
  'hub-role': 4096 - 4,
  'thread-key': 32,
} as const

/** Whether `blobHex` is no larger than a blob sealing `maxPlaintextBytes` of plaintext. */
export function sealedBlobWithin(blobHex: string, maxPlaintextBytes: number): boolean {
  return blobHex.length <= 2 * sealedBlobBytesFor(maxPlaintextBytes)
}

/**
 * The most headers one sealed tier carries. A header is per reader GROUP, not
 * per device: every document the server accepts names one to three groups (a
 * thread key, a user group and `admins`, `members`), and each write guard then
 * checks them exactly. Sixteen bounds what is parsed before that check.
 */
export const MAX_SEALED_HEADERS = 16

/** The smallest blob any tier has: the smallest bucket. */
const MIN_SEALED_BLOB_BYTES = sealedBlobBytesFor(0)

/**
 * Whether a blob of `bytes` bytes is a padded blob: `2 + 32 + 12 + 2^k + 16` with
 * `k ≥ 9` (§1.3, §2.6). The crate's open refuses any other length as
 * `padding_bucket`, and so does this boundary: the server rejects an unpadded
 * blob from a buggy client instead of storing it, so a stored length never
 * reveals more than the plaintext's bucket.
 */
export function isPaddedBlobBytes(bytes: number): boolean {
  const bucket = bytes - BLOB_OVERHEAD_BYTES
  return Number.isInteger(bucket) && bucket >= MIN_PADDED_BUCKET && (bucket & (bucket - 1)) === 0
}

/** The closed rejection code of a blob whose length is not a padding bucket. */
export const PADDING_BUCKET_CODE = 'padding_bucket'

/**
 * A sealed tier: `hex(u16be(format) ‖ commit ‖ nonce ‖ ct ‖ tag)` and one header per reader.
 *
 * The blob is bounded by the largest document type any write carries (a
 * `message`, {@link SEALED_PLAINTEXT_MAX_BYTES}); each write guard then holds
 * its own type to its own bound ({@link sealedBlobWithin}).
 */
export const sealedTierSchema = z.object({
  tier: z.number().int().min(1).max(8),
  blob: hexBytesBetween(MIN_SEALED_BLOB_BYTES, sealedBlobBytesFor(SEALED_PLAINTEXT_MAX_BYTES.message))
    .refine(blob => isPaddedBlobBytes(blob.length / 2), PADDING_BUCKET_CODE),
  headers: z.array(sealedHeaderSchema).min(1).max(MAX_SEALED_HEADERS),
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

/**
 * The purpose groups a scheduled rotation is declared for when an admin's app
 * creates them, and its period (#2961 decision 4). Every platform's
 * `maintain-groups` job declares exactly this.
 */
export const SCHEDULED_ROTATION = { subjects: ['admin', 'members'], periodDays: 7 } as const

/**
 * The channels with a responders group: exactly those with a
 * `conversations:claim-<channel>` permission to derive its members from.
 * Telegram has none, so nobody but an admin answers a Telegram thread from the
 * waiting list ({@link threadReadersFor}).
 */
export const THREAD_CHANNELS = ['sms', 'whatsapp', 'signal', 'rcs', 'web'] as const
/** The thread channels no carrier transmits: their messages exist only in the app ({@link carrierTransmits}). */
export const CARRIERLESS_CHANNELS = ['web'] as const satisfies ReadonlyArray<(typeof THREAD_CHANNELS)[number]>

/** Whether `channel` has a responders group. On one without, only an admin can read a waiting thread, so only an admin may hold one. */
export function hasRespondersGroup(channel: string): boolean {
  return (THREAD_CHANNELS as readonly string[]).includes(channel)
}

/** Every responders group a hub keeps, one per channel; an admin's app creates them with the reader purposes. */
export const RESPONDER_GROUPS: ReadonlyArray<{ kind: 'purpose'; subject: string }> = THREAD_CHANNELS.map(respondersGroup)

/**
 * Who a conversation's thread key is sealed to (wire §2.7): the channel's
 * responders and `admins` while it waits — responders may read before claim —
 * and the assignee's own user group and `admins` once it is claimed or
 * transferred. A channel without a responders group ({@link THREAD_CHANNELS})
 * waits sealed to `admins` alone: naming a group no chain can carry would refuse
 * every message on it. The server refuses a generation sealed to any other set, and
 * every client checks the set it is asked to seal to against this rule.
 */
export function threadReadersFor(channel: string, assignedTo: string | null | undefined): Array<{ kind: 'purpose' | 'user'; subject: string }> {
  if (assignedTo) return [{ kind: 'user', subject: assignedTo }, ADMINS_GROUP]
  return hasRespondersGroup(channel) ? [respondersGroup(channel), ADMINS_GROUP] : [ADMINS_GROUP]
}

/**
 * Whether a carrier transmits a thread's messages in clear: every channel but
 * `web`, whose messages exist only in the app. What a carrier already reads is
 * sealed even while a reader group awaits a removal rotation; what exists only
 * in the app is refused `rotation_pending` until the group is rotated (#3247).
 */
export function carrierTransmits(channel: string): boolean {
  return !(CARRIERLESS_CHANNELS as readonly string[]).includes(channel)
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
  // A file the user keeps, never a write: nothing parses it with this schema
  // (its inferred type only), so the write bound on `blob` never refuses an
  // export. Parsing one would: an export of many notes outgrows any one document.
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

/**
 * `POST /api/hubs/:hubId/chain`: one signed link. A `group_epoch` link is sent
 * WITH its epoch's grants (`rotateGroup`'s answer), and the server stores both
 * in one transaction: an epoch is never on the chain with nobody able to open
 * it, whatever happens to the signing device after the append (#3247). Each
 * grant is of that link's group and epoch, made by its signer, and verified
 * against the chain the link extends — and the server REFUSES the link
 * (`epoch_unheld`, naming what is missing) unless they reach an active device
 * of its signer (of any member, for a signer the chain does not place in the
 * group) and the escrow key whenever the epoch names one. The grants route's
 * limit applies: a larger rotation sends the signer's own and the escrow
 * grants here (the crate orders them first) and the rest through
 * `POST …/keys/grants`.
 */
export const appendHubChainLinkBodySchema = z.object({
  link: hubChainLinkSchema,
  grants: z.array(groupGrantSchema).max(500).optional(),
  /**
   * A faithful replay of a link a server restored from a backup lost (#3729
   * rule 1): byte-identical to one this device verified, extending the
   * server's head at its own seq. Any hub member may submit one, whoever
   * signed it; the crate still verifies its signature and authority. A
   * replayed `group_epoch` carries no grants (they were lost with it) and is
   * accepted without them: its epoch is then unheld, which the crate computes
   * from the grant index when sealing — nothing is sealed to it, and it is
   * rotated (rules 2 and 3). Every new link is appended by its signer.
   */
  replay: z.boolean().optional(),
  /**
   * With `replay`: the seq of the head of the chain the replaying device holds
   * (#3729 rule 7) — at least the replayed link's own seq, and within the
   * stored seq's range. During a restore hold the server records it once the
   * crate has verified the replayed link onto its chain, and the hold neither
   * lapses nor is lifted while the server's head is below it — so a replay
   * that stops part-way keeps the hold. An unverified replay records nothing.
   * Ignored outside a hold.
   */
  heldSeq: z.number().int().min(1).max(MAX_CHAIN_SEQ).optional(),
}).refine(b => b.heldSeq === undefined || b.heldSeq >= b.link.seq, {
  message: 'heldSeq is the head the replaying device holds: at least the replayed link\'s seq',
  path: ['heldSeq'],
})
export type AppendHubChainLinkBody = z.infer<typeof appendHubChainLinkBodySchema>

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
 * `signerUserHead`, `readers` and `sig` are null only at generation 1. The two
 * heads are where the signer is judged: its permission at `head`, its device at
 * `signerUserHead` — a later removal does not reach back into history.
 * `readers` is the signed reader set (#4035): the group ids the `thread_key`
 * tier is sealed to, sorted ascending. A reader refuses a header to a group
 * outside it, and nothing new is sealed to a generation whose signer is no
 * longer a member of any of them.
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
  readers: z.array(hex16Schema).min(1).max(MAX_SEALED_HEADERS).nullable(),
  sig: ed25519SignatureHexSchema.nullable(),
})
export type ThreadGenerationRecord = z.infer<typeof threadGenerationRecordSchema>

/** A generation: its record and its sealed secret (the `thread_key` tier). */
export const threadGenerationSchema = z.object({
  record: threadGenerationRecordSchema,
  sealed: sealedTierSchema,
})
export type ThreadGeneration = z.infer<typeof threadGenerationSchema>

/**
 * `GET /api/hubs/:hubId/keys/stale-headers`: the generic table's headers below their group's current epoch, with
 * their documents — the iOS and Android jobs' queue until #3654 moves them to `header-work`, which reads every source.
 */
export const staleHeadersResponseSchema = z.object({
  /** `commit`: the commitment of the tier's blob, which the re-wrap is checked against (#3674). */
  stale: z.array(z.object({ doc: docRefSchema, header: sealedHeaderSchema, commit: hex32Schema })),
})
export type StaleHeadersResponse = z.infer<typeof staleHeadersResponseSchema>

/**
 * Where a header is stored (#3716): the generic `sealed_document_headers` table,
 * a message row's `headers`, or a thread-key generation's sealed tier. The
 * re-wrap queue reads all three, so no header escapes it.
 */
export const headerSourceSchema = z.enum(['document', 'message', 'generation'])
export type HeaderSource = z.infer<typeof headerSourceSchema>

/**
 * One piece of the re-wrap pass's work (#3716), for the device that asked:
 *
 * - `rewrap`: `header` is below its group's current epoch; re-wrap it to that
 *   epoch (`to.group` is its own group). Opened through it — only a device
 *   holding that epoch is served it — or, with `via`, through that other
 *   header of the tier (#3716 ruling 2, #4035): no current member of the
 *   header's group holds its epoch, and the crate proves the group a reader
 *   from `generation` (the generation whose `thread_key` tier this is: its
 *   signed reader set, and its secret's commitment to that record), or the
 *   group is `admin`, which reads every thread tier.
 * - `add`: the thread tier has no header for a reader it should have, opened
 *   through `headers`: the `admin` group (the mirror of ruling 4: admins read
 *   every thread), or — with `generation` — a group that generation's signed
 *   reader set names, such as a responders group memberless when it was
 *   minted (ruling 4). With `replaces`, the tier's `admin` header was written
 *   by a device that does not manage roles, which nothing checks; a role
 *   manager reading the tier writes its own in that header's place.
 * - `mint`: the thread's CURRENT generation needs one of the above. Its tier is
 *   never changed in place — a re-wrapped or widened current generation would
 *   look fresh while a removed reader still holds its secret — so the device
 *   mints the next generation, and the old one is worked on the next pass.
 *
 * There is no move of a message to a later generation (#3716 ruling 3): it
 * needs a signed or chain-derived pending window as well as the signed reader
 * sets (#4035), and the crate refuses a `toThread` re-wrap.
 *
 * `doc` is the document the tier is sealed under: a message's carries its
 * thread, a generation's is `generationDocRef`.
 */
/** What a work item writes to: a group (`rewrap`, `add`), or the thread whose next generation the device mints (`mint`). */
export const headerWorkTargetSchema = z.union([
  z.object({ group: hex16Schema }),
  z.object({ thread: idSchema, channelType: z.string(), assignedTo: z.string().nullable() }),
])
export type HeaderWorkTarget = z.infer<typeof headerWorkTargetSchema>

export const headerWorkItemSchema = z.object({
  source: headerSourceSchema,
  kind: z.enum(['rewrap', 'add', 'mint']),
  doc: docRefSchema,
  tier: z.number().int(),
  /**
   * The commitment of the tier's blob ({@link sealedBlobCommit}): the crate re-wraps or adds a header only from
   * one that opens to that key (#3674). A server that lies here only makes the device refuse.
   */
  commit: hex32Schema,
  header: sealedHeaderSchema.optional(),
  headers: z.array(sealedHeaderSchema),
  /**
   * The provisional `admin` header (written without `hubs:manage-members`) this item resolves. `add`: replaced by
   * the role manager's own, opened through another header. `rewrap` (with `generation`, #4035 item 8): re-wrapped
   * through itself, which the crate does only if it opens to the tier's key; refused `header_key_mismatch` (it
   * wraps another key) or `decryption_failed` (it opens to nothing), the device discards it (`to: null`).
   */
  replaces: sealedHeaderSchema.optional(),
  /** `rewrap`: the other header of the tier the device opens it through (#3716 ruling 2). */
  via: sealedHeaderSchema.optional(),
  /** The generation whose `thread_key` tier this is, when the target is proven from its signed reader set (#4035). */
  generation: threadGenerationSchema.optional(),
  to: headerWorkTargetSchema,
})
export type HeaderWorkItem = z.infer<typeof headerWorkItemSchema>

/** `POST /api/hubs/:hubId/keys/header-work`: the next page of the pass, after `cursor`. */
/**
 * Who may ask for `/header-work` (#3716): a role manager (the whole pass), or a
 * reader of conversations (the `admin` add on thread content it reads — an
 * assignee through their user group, a responder through their channel's
 * group). The route and the desktop job that walks it share this one list, so
 * every device the route serves runs the job (#4034 review F4).
 */
export const HEADER_WORK_PERMISSIONS = ['hubs:manage-members', 'conversations:read-assigned', 'conversations:read-all'] as const

export const headerWorkBodySchema = z.object({ cursor: z.string().max(512).optional() })
export type HeaderWorkBody = z.infer<typeof headerWorkBodySchema>

/**
 * A page of the pass: the work this device can do, the cursor of the next page
 * (`null` once every source is walked), how many headers nobody can move
 * the server deleted in it (ruling 1), and how many stale headers it leaves
 * standing that this device is not served (`waiting`, #4034 review F3): held
 * only by members who do not manage roles, waiting on a rotation, or on a mint
 * this device cannot make. Always 0 for a device that does not manage roles.
 * `lapsed` counts, apart from it, the headers naming a lapsed group (the user
 * group of someone who left, a revoked connector's group): nobody can rotate
 * the group or act on the header, so it is reported, never pending work.
 * A device that cannot do an item skips it and walks on: the cursor, not the
 * item, advances the pass.
 */
export const headerWorkResponseSchema = z.object({
  items: z.array(headerWorkItemSchema),
  cursor: z.string().nullable(),
  deleted: z.number().int(),
  waiting: z.number().int(),
  lapsed: z.number().int(),
})
export type HeaderWorkResponse = z.infer<typeof headerWorkResponseSchema>

/** The thread-key tier's document: a generation's secret is sealed under the thread, at its generation. */
export function generationDocRef(hub: string, thread: string, gen: number): DocRef {
  return { hub, typeRef: THREAD_KEY_DOC_TYPE, doc: thread, schemaVersion: gen }
}
export const THREAD_KEY_DOC_TYPE = 'thread-key'

/**
 * `POST /api/hubs/:hubId/keys/headers/rewrap`: one header replaced by its
 * re-wrap (`from` names it, compare-and-set on its epoch) or, with `from`
 * `null`, a header added for a declared reader. The document is named whole —
 * `(hub, typeRef, doc)` — because a document id is unique only within its type
 * in its hub.
 */
export const rewrapHeaderBodySchema = z.object({
  source: headerSourceSchema.optional().default('document'),
  doc: docRefSchema,
  from: z.object({ tier: z.number().int(), hk: z.number().int(), rid: hex16Schema, epoch: z.number().int() }).nullable(),
  /** A re-wrap opened through this other header of the tier (#3716 ruling 2, #4035); the caller holds its epoch. */
  via: z.object({ tier: z.number().int(), hk: z.number().int(), rid: hex16Schema, epoch: z.number().int() }).optional(),
  /**
   * `null`: discard `from`, a provisional `admin` header of a signed generation that the caller's crate refused
   * to re-wrap through itself (`header_key_mismatch` or `decryption_failed`: it does not wrap the tier's key,
   * #4035 item 8, #3674).
   */
  to: sealedHeaderSchema.nullable(),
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
 * The request of `group_keys::server_seal_for` (`ffi_v2_seal_for`): server-written
 * content sealed to chain-signed keys. The plaintext is NOT a field: it crosses the
 * FFI as its own byte buffer, so it never becomes a hex string (#3247).
 */
export interface V2ServerSealForRequest {
  chain: HubChainInput
  doc: DocRef
  tier: HostSealableTierName
  groups?: GroupRef[]
  threads?: ThreadGenerationRecord[]
  /**
   * A caller's message received through a carrier, on its existing thread
   * (`message` tier only). While the `admin` group's current epoch is
   * memberless the crate seals nothing else; this it seals to the readers that
   * have members, because the carrier has already read it (#3247, #3725).
   */
  inbound?: boolean
  /** The server's grant index: nothing is sealed to an epoch it leaves unheld (#3729 rule 2). */
  existing?: GroupGrantIndex[]
}

/**
 * What `generationReaders` says of one generation (#4035). `verifiedWithoutSecret`
 * is every adoption check that needs no secret — NOT "adoption will succeed": a
 * record another member signed over the generation's public key passes them, and
 * only a reader opening the secret refuses it (its commitment, `decryption_failed`).
 */
export interface GenerationReaders {
  verifiedWithoutSecret: boolean
  readers: string[] | null
  code?: string
}

/** One stored tier the re-wrap pass asks the crate to judge (`judgeTiers`, #4035 item 9). */
export type JudgeTier =
  | { source: 'document' | 'message'; headers: SealedHeader[]; readers?: GroupRef[]; provisional?: { rid: string; epoch: number } }
  | { source: 'generation'; generation: ThreadGeneration; current: boolean; readers?: GroupRef[]; provisional?: { rid: string; epoch: number } }

/** A header as a compare-and-set names it. */
export type HeaderRef = Pick<SealedHeader, 'tier' | 'hk' | 'rid' | 'epoch'>

/** One posted header write the crate judges (`judgeHeaderWrite`, #4035 item 9). */
export interface HeaderWrite {
  source: JudgeTier['source']
  tier?: JudgeTier
  from?: HeaderRef
  to?: SealedHeader
  via?: HeaderRef
}

/** The crate's verdict on a posted header write: the headers to store (`null`: the compare-and-set missed) and the provisional `admin` record's fate. */
export interface HeaderWriteVerdict {
  headers: SealedHeader[] | null
  provisional: 'keep' | 'set' | 'clear'
}

/**
 * The crate's verdict on one tier: the indices of its headers to delete, the work
 * served to the caller (a `HeaderWorkItem` without its source, document and tier),
 * what stays pending or can never be acted on, and — for a thread's current
 * generation — whether the caller mints the next.
 */
export interface TierVerdict {
  deleted: number[]
  items: (Pick<HeaderWorkItem, 'kind' | 'header' | 'headers' | 'replaces' | 'via' | 'generation'> & { to: { group: string } })[]
  waiting: number
  lapsed: number
  mint: boolean
}

/**
 * The request and answer of each `group_keys::server_call` op — the server's
 * one format-2 entry point (`ffi_v2`). The server holds no epoch secret.
 */
export interface V2ServerOps {
  verifyGrant: { request: { chain: HubChainInput; grant: GroupGrant }; answer: { ok: true } }
  verifyGrants: { request: { chain: HubChainInput; grants: GroupGrant[] }; answer: { ok: true } }
  /** The grants a `group_epoch` link at the chain's head is appended with: each verified, and together holding its epoch (`epoch_unheld` otherwise). */
  verifyRotationGrants: { request: { chain: HubChainInput; group: string; epoch: number; grants: GroupGrant[] }; answer: { ok: true } }
  /**
   * `pendingRotation`: what `pendingRotationGroups` answers, from the same
   * verification of the chain. `memberless`: the groups whose current epoch
   * the chain gave no member at its link — a tier carries no header for one.
   * `lapsed`: the groups whose subject has left the hub (a user group of
   * someone who holds no role, a revoked connector's group) — nobody can
   * rotate them, and nobody current reads them.
   * `unheld`: the groups whose current epoch the grant index `existing` leaves
   * unheld (#3729 rule 2) — no header may name one (`epoch_unheld`).
   */
  currentEpochs: { request: { chain: HubChainInput; existing?: GroupGrantIndex[] }; answer: CurrentEpochsResponse & { pendingRotation: string[]; memberless: string[]; lapsed: string[]; unheld: string[] } }
  mintThreadGen1: { request: { chain: HubChainInput; thread: string; readers: GroupRef[]; existing?: GroupGrantIndex[] }; answer: MintedGeneration1 }
  /** `readers` is the thread's reader rule: the signed reader set must name exactly its groups (`thread_readers_mismatch`, #4035). */
  verifyGeneration: { request: { chain: HubChainInput; generation: ThreadGeneration; readers: GroupRef[] }; answer: { ok: true } }
  /**
   * Per generation, in order: whether it passes every reader's adoption check over its stored headers, and the
   * signed reader set it proves (`null` for the unsigned generation 1, or with `code` when it does not adopt). The
   * re-wrap pass serves and accepts a target from this set alone, and deletes a header from a generation only
   * while the generation without it still adopts (#4035).
   */
  generationReaders: { request: { chain: HubChainInput; generations: ThreadGeneration[] }; answer: { results: GenerationReaders[] } }
  /**
   * The re-wrap pass's whole verdict over a page of stored tiers (#4035 item 9): the server writes what it
   * returns and decides no rule of its own. `holdings` is the server's grant rows; `manager` whether the caller
   * holds `hubs:manage-members`.
   */
  judgeTiers: { request: { chain: HubChainInput; existing?: GroupGrantIndex[]; holdings: { group: string; epoch: number; owner: string }[]; caller: string; manager: boolean; tiers: JudgeTier[] }; answer: { verdicts: TierVerdict[] } }
  /**
   * The write guard on one posted header (`POST /headers/rewrap`, #4035 item 9): the stored tier (`tier`, as
   * `judgeTiers` takes it; absent when none is stored) and the write — a re-wrap (`from` → `to`), an add (no
   * `from`), one through another header (`via`), or the discard of a provisional `admin` header (no `to`).
   * Answers the headers to store (`null`: the compare-and-set missed) and what becomes of the tier's provisional
   * `admin` record. Refuses `rewrap_not_a_reader` when the caller does not read the tier.
   */
  judgeHeaderWrite: { request: { chain: HubChainInput; existing?: GroupGrantIndex[]; holdings: { group: string; epoch: number; owner: string }[]; caller: string; manager: boolean; write: HeaderWrite }; answer: HeaderWriteVerdict }
  /** `false` once the generation's signing device is removed or its signer holds no hub permission: it takes nothing new. */
  threadSignerCurrent: { request: { chain: HubChainInput; record: ThreadGenerationRecord }; answer: { current: boolean } }
  threadRid: { request: { hub: string; thread: string }; answer: { rid: string } }
  rkeyId: { request: { format: number; rkey: string }; answer: { rkeyId: string } }
  threadAssignee: { request: { chain: HubChainInput; user: string }; answer: { status: V2ThreadAssignee } }
  /** Every group whose current epoch a departed party can still hold: no user's write is sealed to it. */
  pendingRotationGroups: { request: { chain: HubChainInput }; answer: { groups: string[] } }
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
 * A group whose current epoch must not be written to until it is rotated
 * ("rotation pending"): someone who could hold it is no longer entitled to it,
 * or it was made while the group had no members and the chain has since given
 * it one, or the server's grant index leaves it unheld (#3729: a restore lost
 * its grants; reason `restore` when the chain derives no other cause). A
 * `user` group's next epoch is signed by its subject's own device; the rest by
 * anyone who may manage groups.
 */
export interface V2RotationPending {
  group: string
  kind: 'purpose' | 'user' | 'connector'
  subject: string
  epoch: number
  /** Users by key; `''` for an escrow key since replaced or removed. */
  departed: string[]
  /** A post-removal user-chain head pinned this device departure into the hub chain. */
  device?: boolean
  /** The members a memberless epoch has gained since its link: its rotation is what grants them. */
  firstMembers: string[]
  /**
   * The reason its rotation signs: the cause the chain derives (#3725). The
   * verifier refuses any other, so every platform's pending-rotation job sends
   * this and never chooses one itself.
   */
  reason: Exclude<GroupEpochReason, 'create' | 'schedule'>
}

/**
 * A grant a pending-grant job did not write (#1105). `reason` is
 * `no_device_key`, `escrow_rotated` (the epoch names an escrow key since
 * replaced or removed), `epoch_unheld` (the audit of the server's grant index:
 * a current epoch with no grant to an active device of its signer — `user` —
 * or to the escrow key it names — `user` empty; #3247) or the closed code the
 * crate refused that one grant with.
 */
export interface V2Unreachable {
  group: string
  epoch: number
  /** The recipient's user; empty for the escrow key. */
  user: string
  reason: string
}

/**
 * A rotation the crate made (`rotateGroup`): the signed `group_epoch` link and
 * its epoch's grants, signed against the chain the link extends — this user's
 * own devices first, then the escrow key, then every other member device.
 */
export interface V2Rotation {
  link: HubChainLink
  grants: GroupGrant[]
  unreachable: V2Unreachable[]
}

/**
 * `sealTier` on a host (desktop `v2_seal_tier`, mobile `mobileV2SealTier`): the
 * record content is the command's own byte argument, never hex inside this JSON,
 * so no copy of it lives in a string the crate cannot zeroize (#3247). The
 * answer is the {@link SealedTier}. A file tier is refused (`file_key_not_host_sealable`).
 */
export interface V2SealTierRequest { doc: DocRef; tier: HostSealableTierName; groups?: GroupRef[]; threads?: ThreadGenerationRecord[] }

/**
 * `openTier` on a host (desktop `v2_open_tier`, mobile `mobileV2OpenTier`): the
 * answer is the record content as bytes. A thread-key tier is refused
 * (`thread_key_not_host_readable`), and a file tier (`file_key_not_host_readable`).
 */
export interface V2OpenTierRequest { format: number; doc: DocRef; tier: HostOpenableTierName; blob: string; headers: SealedHeader[] }

/**
 * The request and answer of each `group_keys::call` op on a host's JSON entry
 * point (desktop `v2_call`, mobile `mobileV2`). Epoch and thread secrets never
 * leave the crate. Sealing and opening a tier carry record content and are their
 * own byte commands ({@link V2SealTierRequest}, {@link V2OpenTierRequest}).
 */
export interface V2ClientOps {
  loadHub: { request: { chain: HubChainInput }; answer: { head: { seq: number; hash: string } } }
  adoptGrants: { request: { hub: string; grants: GroupGrant[] }; answer: { adopted: { group: string; epoch: number }[]; alerts: V2KeyAlert[] } }
  heldEpochs: { request: { hub: string }; answer: { held: { group: string; epoch: number }[]; forked: boolean } }
  /** The host's own fork verdict on a hub: the keyring seals nothing there until a `loadHub` that extends the trusted head. */
  markForked: { request: { hub: string }; answer: { forked: true } }
  /**
   * With the server's grant index `existing`, the keyring first judges which
   * current epochs it leaves unheld (#3729) and keeps that verdict: each is
   * listed (reason `restore` unless the chain derives a cause) and no seal
   * names it (`epoch_unheld`). Every client's pending-rotation job passes it.
   */
  rotationPending: { request: { hub: string; existing?: GroupGrantIndex[] }; answer: { pending: V2RotationPending[] } }
  /**
   * Re-wrap `header` to its own group's current epoch (`to`), opened through `header`, or with `via` through that
   * other header of a thread tier (#3716 ruling 2): `to` must then be `admin`, or a group the signed reader set of
   * `generation` (the generation whose `thread_key` tier this is) names, with its secret committing to that record
   * (#4035). No message moves to a later thread generation (`toThread`, #3716 ruling 3).
   */
  rewrap: { request: { format: number; doc: DocRef; tier: SealedTierName; commit: string; header: SealedHeader; to: GroupRef; via?: SealedHeader; generation?: ThreadGeneration }; answer: SealedHeader }
  /**
   * Add a header for `to` to a thread tier none of `headers` names it in, opened through the first held of them
   * (#3716 ruling 4 and its mirror): the `admin` group, or a group the signed reader set of `generation` names when
   * the tier is that generation's own (#4035). Any other group is refused `reader_not_declared`.
   */
  addReader: { request: { format: number; doc: DocRef; tier: SealedTierName; commit: string; headers: SealedHeader[]; to: GroupRef; generation?: ThreadGeneration }; answer: SealedHeader }
  rotateGroup: {
    request: { hub: string; signerUserHead: { seq: number; hash: string }; target: Partial<{ group: string; kind: string; subject: string }>; reason: GroupEpochReason }
    /** Append `link` WITH `grants` (`appendHubChainLinkBodySchema`): the epoch is then never held by this keyring alone. */
    answer: V2Rotation
  }
  pendingGrants: { request: { hub: string; existing: GroupGrantIndex[] }; answer: { grants: GroupGrant[]; unreachable: V2Unreachable[] } }
  mintThread: { request: { hub: string; thread: string; gen: number; readers: GroupRef[] }; answer: ThreadGeneration }
  adoptThread: { request: { hub: string; generation: ThreadGeneration }; answer: { gen: number } }
  /** The crate rule the server's freshness check shares: `false` once the signer left. */
  threadSignerCurrent: { request: { hub: string; record: ThreadGenerationRecord }; answer: { current: boolean } }
  threadRid: { request: { hub: string; thread: string }; answer: { rid: string } }
  openIndexKey: { request: { wrap: IndexKeyWrap }; answer: { commitVerified: true; version: number } }
}

/**
 * The crate's step form of the client surface — its own tests, the vectors and
 * the desktop test build's mock (`mockClientCall`) — where a tier's plaintext is
 * carried as `plaintextHex`, as the vectors record it. Never a production host's
 * surface: hosts seal and open through the byte commands.
 */
export interface V2ClientStepOps extends V2ClientOps {
  sealTier: { request: V2SealTierRequest & { plaintextHex: string }; answer: SealedTier }
  openTier: { request: V2OpenTierRequest; answer: { plaintextHex: string } }
}
