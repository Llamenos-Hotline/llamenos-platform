/**
 * User sigchain + PUK (Per-User Key) wire schemas.
 *
 * The sigchain is the append-only, hash-chained, Ed25519-signed log that
 * authorises a user's devices. The PUK is a random per-user seed, sealed
 * (HPKE, `LABEL_PUK_WRAP_TO_DEVICE`) to every device the sigchain authorises.
 *
 * Every client produces the same state when a user is created
 * (docs/protocol/PROTOCOL.md §2.11 "Identity initialisation"):
 *
 *   seq 1  genesis    payload sigchainGenesisPayload   (signed by the first device;
 *                      names its X25519 and X-Wing keys + possession signature)
 *          PUK gen 1 envelope sealed to that device    (POST /api/puk/envelopes)
 *   seq 2  puk_epoch  payload sigchainPukEpochPayload  (binds the PUK public keys)
 *
 * The link hash / signature primitives live in packages/crypto
 * (`sigchain::create_sigchain_link`, `sigchain::verify_sigchain`,
 * `puk::create_initial_puk`); these schemas only describe what goes over the wire.
 */
import { z } from 'zod'
import { keyEnvelopeSchema } from './common'

const ed25519HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Must be a 32-byte Ed25519 public key in lowercase hex')
const x25519HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Must be a 32-byte X25519 public key in lowercase hex')
/**
 * Byte length of an X-Wing encapsulation key — the KEM suite of crypto_format 2
 * (wire spec D16; packages/crypto `device_keys::XWING_PUBLIC_KEY_LEN`).
 */
export const XWING_PUBLIC_KEY_BYTES = 1216
const xwingHexSchema = z
  .string()
  .regex(new RegExp(`^[0-9a-f]{${XWING_PUBLIC_KEY_BYTES * 2}}$`), 'Must be a 1216-byte X-Wing public key in lowercase hex')
const ed25519SignatureHexSchema = z.string().regex(/^[0-9a-f]{128}$/, 'Must be a 64-byte Ed25519 signature in lowercase hex')
/** The crypto_format a device's X-Wing key belongs to (D16). Named by `user_init` and `device_add`. */
export const DEVICE_KEM_FORMAT = 2
/**
 * Exactly `DEVICE_KEM_FORMAT`. A bounded integer, not `z.literal(2)`: a numeric
 * literal becomes a numeric enum that the Swift/Kotlin codegen cannot name.
 */
const deviceKeyFormatSchema = z.number().int().min(DEVICE_KEM_FORMAT).max(DEVICE_KEM_FORMAT)

/**
 * Sequence number of the genesis link. Matches packages/crypto
 * `verify_sigchain`, which requires the first link to have `seq == 1`.
 */
export const SIGCHAIN_GENESIS_SEQ = 1

/** Link types the generic append route accepts (recovery links use their own route). */
export const sigchainLinkTypeSchema = z.enum(['genesis', 'device_add', 'device_remove', 'key_rotate', 'puk_epoch'])
export type SigchainLinkType = z.infer<typeof sigchainLinkTypeSchema>

/**
 * `payload.type` each link type must carry. The Rust verifier keys its device-set
 * semantics off `payload.type`, so the server's `linkType` column must agree with it.
 */
export const SIGCHAIN_PAYLOAD_TYPE_FOR_LINK: Record<SigchainLinkType, string> = {
  genesis: 'user_init',
  device_add: 'device_add',
  device_remove: 'device_remove',
  key_rotate: 'key_rotate',
  puk_epoch: 'puk_epoch',
}

// --- Link payloads (hashed + signed; see packages/crypto/src/sigchain.rs) ---

/**
 * Genesis (seq 1): the user's first device, self-signed. It names the device's
 * X-Wing key with `format: 2` and the possession signature — the same fields and
 * the same `L_DEVICE_POP` construction as `device_add` — because no `device_add`
 * can name the first device (spec 2026-11-25-v2-device-linking-and-recovery §5
 * as revised 2026-11-26; wire spec §1.4). Built in Rust (`sigchain::user_init_payload`).
 */
export const sigchainGenesisPayloadSchema = z.object({
  type: z.literal('user_init'),
  /** Client-generated device ID (DeviceKeyState.deviceId) — also the PUK envelope address. */
  deviceId: z.string().min(1),
  /** The device's Ed25519 signing key — equals the link's signerPubkey and the user's pubkey. */
  devicePubkey: ed25519HexSchema,
  /** The device's X25519 key — the HPKE recipient for this device's PUK envelope (format-1 data). */
  deviceEncryptionPubkey: x25519HexSchema,
  /** The device's X-Wing key: what format-2 grants and headers are sealed to. Fixed for the device's life. */
  encryptionPubkey: xwingHexSchema,
  format: deviceKeyFormatSchema,
  /** Ed25519 by `devicePubkey` over L_DEVICE_POP ‖ 0x00 ‖ H(lp(user) ‖ lp(devicePubkey) ‖ lp(encryptionPubkey) ‖ u16be(format)). */
  pop: ed25519SignatureHexSchema,
})
export type SigchainGenesisPayload = z.infer<typeof sigchainGenesisPayloadSchema>

/**
 * device_add: an already-authorised device authorises a new one. Carries the new
 * device's X-Wing key and its possession signature `pop`, made by the NEW device
 * (spec 2026-11-25-v2-device-linking-and-recovery §6; `sigchain::sign_device_pop`).
 * A device is added once: re-adding an active or removed device is refused. A
 * device's keys are fixed for its life — rotating one is remove-and-relink (L6).
 */
export const sigchainDeviceAddPayloadSchema = z.object({
  type: z.literal('device_add'),
  deviceId: z.string().min(1),
  devicePubkey: ed25519HexSchema,
  /** The device's X25519 key, kept for format-1 data until the wire cutover (§3.5). */
  deviceEncryptionPubkey: x25519HexSchema,
  /** The device's X-Wing key: what format-2 grants and headers are sealed to. */
  encryptionPubkey: xwingHexSchema,
  format: deviceKeyFormatSchema,
  /** Ed25519 by `devicePubkey` over L_DEVICE_POP ‖ 0x00 ‖ H(lp(user) ‖ lp(devicePubkey) ‖ lp(encryptionPubkey) ‖ u16be(format)). */
  pop: ed25519SignatureHexSchema,
})
export type SigchainDeviceAddPayload = z.infer<typeof sigchainDeviceAddPayloadSchema>

/** device_remove: de-authorise a device (triggers PUK rotation). */
export const sigchainDeviceRemovePayloadSchema = z.object({
  type: z.literal('device_remove'),
  deviceId: z.string().min(1),
  devicePubkey: ed25519HexSchema,
})
export type SigchainDeviceRemovePayload = z.infer<typeof sigchainDeviceRemovePayloadSchema>

/**
 * puk_epoch: binds a PUK generation's public keys into the signed chain, so any
 * verifier can check a PUK seed it unwrapped (or a key it wraps to the PUK)
 * against keys the user's device actually signed.
 */
export const sigchainPukEpochPayloadSchema = z.object({
  type: z.literal('puk_epoch'),
  generation: z.number().int().min(1),
  /** Ed25519 public key derived from the PUK seed (LABEL_PUK_SIGN). */
  signPubkey: ed25519HexSchema,
  /** X25519 public key derived from the PUK seed (LABEL_PUK_DH). */
  dhPubkey: x25519HexSchema,
})
export type SigchainPukEpochPayload = z.infer<typeof sigchainPukEpochPayloadSchema>

// --- Routes: /api/users/:targetPubkey/sigchain ---

export const appendSigchainLinkBodySchema = z.object({
  seqNo: z.number().int().min(SIGCHAIN_GENESIS_SEQ),
  linkType: sigchainLinkTypeSchema,
  /** The payload object whose canonical JSON was hashed (see PROTOCOL.md §2.11). */
  payload: z.record(z.string(), z.unknown()),
  /** Ed25519 signature over the entry hash, hex. */
  signature: z.string().regex(/^[0-9a-f]{128}$/i, 'Must be 64-byte Ed25519 signature in hex'),
  /**
   * Entry hash of the previous link (hex). `null` for the genesis link (the
   * crate verifier requires `prevHash == null` on the first link); `''` is
   * accepted as a legacy alias for null. An absent key IS null: both generated
   * clients omit a nil optional when they encode (Swift's synthesised Codable,
   * Kotlin's `explicitNulls = false`), so a required-but-null key refused every
   * genesis they sent with a 400.
   */
  prevHash: z
    .string()
    .regex(/^([0-9a-f]{64}|)$/i, 'Must be SHA-256 hex, empty string, or null')
    .nullable()
    .optional()
    .default(null),
  /** SHA-256 entry hash of this link's canonical form (hex). Server recomputes and verifies. */
  hash: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be SHA-256 hex'),
  /** Device ID of the signing device. */
  signerDeviceId: z.string().min(1),
  /** Ed25519 pubkey of the signing device (hex). */
  signerPubkey: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be 32-byte Ed25519 pubkey in hex'),
  /** ISO-8601 timestamp of link creation — part of the hashed canonical form. */
  timestamp: z.string().min(1),
  /**
   * A faithful replay of a link of ANOTHER user's chain that a server restored
   * from a backup lost (#3729): a member of a hub whose chain names that user
   * may re-submit it, and the server verifies it exactly as it verifies a new
   * link — continuity, entry hash, the user's signature. A user's own device
   * appends its own links without it; nobody else appends a new one.
   */
  replay: z.boolean().optional(),
})
export type AppendSigchainLinkBody = z.infer<typeof appendSigchainLinkBodySchema>

export const sigchainLinkRecordSchema = z.object({
  id: z.string(),
  userPubkey: z.string(),
  seqNo: z.number().int(),
  linkType: z.string(),
  payload: z.unknown(),
  signature: z.string(),
  /** null for the genesis link (seqNo 1); stored as '' in the DB. */
  prevHash: z.string().nullable(),
  hash: z.string(),
  signerDeviceId: z.string(),
  signerPubkey: z.string(),
  /** Client-supplied link timestamp — needed to recompute the entry hash. */
  timestamp: z.string(),
  createdAt: z.string(),
})
export type SigchainLinkRecord = z.infer<typeof sigchainLinkRecordSchema>

export const sigchainResponseSchema = z.object({
  links: z.array(sigchainLinkRecordSchema),
  /**
   * Set when the chain's prevHash linkage is broken (a fork, a seqNo gap, or
   * tampering) rather than silently returning the forked chain as if it were
   * valid (#1146). Readers verifying the chain MUST check this before
   * trusting `links`.
   */
  integrityBreak: z
    .object({
      seqNo: z.number().int(),
      reason: z.string(),
    })
    .nullable(),
})
export type SigchainResponse = z.infer<typeof sigchainResponseSchema>

// --- Routes: /api/puk/envelopes ---


export const pukEnvelopeItemSchema = z.object({
  /** Sigchain device ID (genesis `deviceId` / device_add `deviceId`) the envelope is sealed to. */
  deviceId: z.string().min(1),
  generation: z.number().int().min(1),
  /** The PUK seed sealed to `deviceId` — the crate's `puk-seed` shape, bound to the device id. */
  envelope: keyEnvelopeSchema,
  /**
   * The X25519 public key (LABEL_PUK_DH) of the seed `envelope` seals: the
   * `dhPubkey` the generation's `puk_epoch` link claims, or will (#4083). The
   * server cannot open the envelope; this is what lets it refuse an envelope
   * of a seed the chain does not claim, and a claim while a stored envelope
   * of its generation seals another seed.
   */
  dhPubkey: x25519HexSchema,
})
export type PukEnvelopeItem = z.infer<typeof pukEnvelopeItemSchema>

export const distributePukEnvelopesBodySchema = z.object({
  envelopes: z.array(pukEnvelopeItemSchema).min(1, 'At least one envelope required'),
})
export type DistributePukEnvelopesBody = z.infer<typeof distributePukEnvelopesBodySchema>

export const pukEnvelopeResponseSchema = z.object({
  id: z.string(),
  userPubkey: z.string(),
  deviceId: z.string(),
  generation: z.number().int(),
  /** The PUK seed sealed to `deviceId` — the crate's `puk-seed` shape, bound to the device id. */
  envelope: keyEnvelopeSchema,
  createdAt: z.string(),
})
export type PukEnvelopeResponse = z.infer<typeof pukEnvelopeResponseSchema>

export const distributePukEnvelopesResponseSchema = z.object({
  distributed: z.number().int(),
  envelopes: z.array(pukEnvelopeResponseSchema),
})
export type DistributePukEnvelopesResponse = z.infer<typeof distributePukEnvelopesResponseSchema>
