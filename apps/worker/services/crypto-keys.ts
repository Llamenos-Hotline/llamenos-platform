/**
 * CryptoKeysService — Phase 6 key management operations.
 *
 * Owns three domains introduced in Phase 6:
 *   - Sigchain: per-user hash-chained device/key event log
 *   - PUK envelopes: HPKE-encrypted PUK seed distribution
 *   - MLS messages: pending handshake message delivery
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { sigchainLinks, pukEnvelopes, mlsPendingMessages } from '../db/schema'
import { claimDeviceKeys, deviceKeysNamedBy, DeviceKeyReusedError, DEVICE_ADDING_LINKS, namesDevice } from '../lib/device-key-claims'
import { CryptoError, ed25519Verify, sigchainVerify, type SigchainLink } from '@llamenos/crypto/ffi'
import { hexToBytes, bytesToHex } from '@shared/encoding'
import { sha256 } from '@noble/hashes/sha2.js'
import { timingSafeCompare } from '../lib/timing-safe'
import {
  SIGCHAIN_GENESIS_SEQ,
  SIGCHAIN_PAYLOAD_TYPE_FOR_LINK,
  sigchainDeviceAddPayloadSchema,
  sigchainDeviceRemovePayloadSchema,
  sigchainGenesisPayloadSchema,
  sigchainPukEpochPayloadSchema,
  type AppendSigchainLinkBody,
  type PukEnvelopeItem,
  type PukEnvelopeResponse,
  type SigchainLinkRecord,
} from '@protocol/schemas/sigchain'

export type { SigchainLinkRecord }

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MlsMessageRecord {
  id: string
  hubId: string
  recipientDeviceId: string
  messageType: string
  payload: unknown
  createdAt: string
}

// ---------------------------------------------------------------------------
// Canonical JSON — matches packages/crypto/src/sigchain.rs compute_entry_hash
// ---------------------------------------------------------------------------

/**
 * Recursively sort all object keys alphabetically. This matches
 * serde_json's default BTreeMap-backed serialization used by the Rust
 * sigchain crate. Arrays preserve element order; only object keys are
 * sorted.
 *
 * Algorithm: RFC 8785 (JCS) key-sort subset — lexicographic key ordering
 * with standard JSON.stringify() serialization (no whitespace).
 */
function canonicalizeJson(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

/**
 * Recompute the canonical SHA-256 entry hash for a sigchain link.
 *
 * Canonical form matches packages/crypto/src/sigchain.rs:compute_entry_hash:
 * ```
 * SHA-256(JSON.stringify({
 *   payload, prevHash, seq, signerDeviceId, signerPubkey, timestamp
 * }, keys sorted lexicographically, no whitespace))
 * ```
 *
 * - `payload` is recursively key-sorted (matches serde_json BTreeMap).
 * - `payload` numbers must be canonical integers (see assertCanonicalSigchainPayload);
 *   within that domain JS and serde_json serialize numbers identically.
 * - `prevHash` is `null` (not `""`) for genesis links (matches Rust Option<String>).
 * - `seq` is a number (matches Rust u64; genesis seq is 1).
 */
/**
 * Exported for reuse by services that append specialized sigchain link types
 * outside the generic `appendSigchainLink` path (e.g. `recovery-group.ts`'s
 * self-authorizing `recovery-device-add` link, which is verified against the
 * recovering device's own key rather than the account's identity key and
 * must be appended atomically alongside other recovery-session state).
 */
export function computeEntryHash(
  seq: number,
  prevHash: string | null,
  timestamp: string,
  signerDeviceId: string,
  signerPubkey: string,
  payload: unknown,
): string {
  const canonical = canonicalizeJson({
    payload,
    prevHash,
    seq,
    signerDeviceId,
    signerPubkey,
    timestamp,
  })
  const canonicalStr = JSON.stringify(canonical)
  return bytesToHex(sha256(new TextEncoder().encode(canonicalStr)))
}

/**
 * Reject a sigchain payload whose numbers are not canonical integers.
 *
 * The cross-platform canonicalization spec (packages/crypto/src/sigchain.rs,
 * `compute_entry_hash` rule 5) fixes integer formatting (`"seq":1`, never
 * `"seq":1.0` or `"seq":1e0`), and the #1029 resolution restricts payload
 * numbers to plain integers ≤ 2^53. JS `JSON.parse` collapses `1.0` → `1`
 * and silently rounds integers beyond 2^53, so safe integers are the only
 * number domain where `JSON.stringify` and serde_json produce identical
 * bytes. A payload outside that domain is rejected (400) rather than hashed
 * into canonical bytes no client verifier could reproduce.
 */
export function assertCanonicalSigchainPayload(payload: unknown): void {
  const badPath = findNonCanonicalNumber(payload, 'payload')
  if (badPath !== null) {
    throw new CryptoKeyError(
      `sigchain payload has non-canonical number at ${badPath}: payload numbers must be integers ≤ 2^53`,
      400,
    )
  }
}

function findNonCanonicalNumber(value: unknown, path: string): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? null : path
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = findNonCanonicalNumber(value[i], `${path}[${i}]`)
      if (bad !== null) return bad
    }
    return null
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const bad = findNonCanonicalNumber(nested, `${path}.${key}`)
      if (bad !== null) return bad
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Concurrency: advisory lock + shared validated-append (#1146)
// ---------------------------------------------------------------------------

/**
 * Constant-time equality for chain hashes. `null` appears only for the
 * genesis link's prevHash (crate verifier contract); null-vs-null is a match,
 * null-vs-hash is not. Non-null hashes are compared with timingSafeCompare so
 * an attacker probing the chain head or a claimed hash learns nothing from
 * response timing (B-M15).
 */
export function chainHashesEqual(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b
  return timingSafeCompare(a, b)
}

/**
 * Transaction type accepted by functions that must run inside a caller-owned
 * transaction (so the advisory lock below is scoped to, and released by, that
 * same transaction's commit/rollback).
 */
type SigchainTx = Parameters<Database['transaction']>[0] extends
  (tx: infer Tx, ...rest: never[]) => unknown ? Tx : never

/**
 * Advisory-lock key for one user's sigchain. Every append path — the public
 * POST /sigchain route, device revocation, recovery-group completion — must
 * take this lock (via `appendValidatedSigchainLink` or directly) BEFORE
 * reading the chain head. `SELECT ... FOR UPDATE` on the tip row is not
 * enough: under READ COMMITTED a waiter re-reads the row it locked, not the
 * newer tip the winner inserted, so both appends chain from the same
 * predecessor (a fork), and an empty chain has no row to lock at all. This
 * mirrors `lockAuditChain` in services/audit.ts, which solved the identical
 * problem for the hash-chained audit log.
 */
export function sigchainLockKey(userPubkey: string): string {
  return `sigchain:${userPubkey}`
}

function mapSigchainRow(row: typeof sigchainLinks.$inferSelect): SigchainLinkRecord {
  return {
    id: row.id,
    userPubkey: row.userPubkey,
    seqNo: row.seqNo,
    linkType: row.linkType,
    payload: row.payload,
    signature: row.signature,
    // Genesis rows store '' (DB column is NOT NULL); the wire contract is
    // JSON null — every client verifier (crate `verify_sigchain`) requires
    // the first link to have prevHash == null.
    prevHash: row.prevHash === '' ? null : row.prevHash,
    hash: row.hash,
    signerDeviceId: row.signerDeviceId,
    signerPubkey: row.signerPubkey,
    // Part of the hashed canonical form — without it no client can recompute
    // (and so verify) the entry hash from a read-back chain.
    timestamp: row.linkTimestamp,
    createdAt: row.createdAt.toISOString(),
  }
}

function toPukEnvelopeRecord(r: typeof pukEnvelopes.$inferSelect): PukEnvelopeResponse {
  return {
    id: r.id,
    userPubkey: r.userPubkey,
    deviceId: r.deviceId,
    generation: r.generation,
    envelope: r.envelope,
    createdAt: r.createdAt.toISOString(),
  }
}

/** A stored or candidate link in the crate's `SigchainLink` shape. */
function toCrateLink(link: {
  id: string
  seqNo: number
  prevHash: string | null
  hash: string
  signerDeviceId: string
  signerPubkey: string
  signature: string
  timestamp: string
  payload: unknown
}): SigchainLink {
  return {
    id: link.id,
    seq: link.seqNo,
    prevHash: link.prevHash === '' ? null : link.prevHash,
    entryHash: link.hash,
    signerDeviceId: link.signerDeviceId,
    signerPubkey: link.signerPubkey,
    signature: link.signature,
    timestamp: link.timestamp,
    payloadJson: JSON.stringify(link.payload),
  }
}

/**
 * A user's stored sigchain in the crate's `SigchainLink` shape, ascending — the
 * form every crate verifier (`sigchainVerify`, `hubChainCall`) takes.
 */
export async function loadCrateSigchain(db: Pick<Database, 'select'>, userPubkey: string): Promise<SigchainLink[]> {
  const rows = await db
    .select()
    .from(sigchainLinks)
    .where(eq(sigchainLinks.userPubkey, userPubkey))
    .orderBy(asc(sigchainLinks.seqNo))
  return rows.map(r => toCrateLink(mapSigchainRow(r)))
}

/**
 * Link types whose acceptance needs the crate verifier: each names a device's
 * X-Wing key with a possession signature (`pop`) — the genesis for the first
 * device, a device_add for every later one — and device_add adds the device-set
 * rules (a device is added once). The server runs the crate's `verify_sigchain`
 * over stored chain + candidate, so it accepts exactly what every client
 * verifier accepts (#2496).
 */
const CHAIN_VERIFIED_LINK_TYPES = new Set(['genesis', 'device_add'])

/**
 * Validate hash-chain continuity and signature, then insert a sigchain link.
 * MUST be called with a transaction (`tx`) already holding the advisory lock
 * for `userPubkey` — see `sigchainLockKey`. This is the one place that reads
 * the chain head and inserts; every append path funnels through it so a
 * second code path can never again skip the continuity check the way
 * `identity.revokeDevice` used to (#1146).
 *
 * The server verifies:
 *   1. seqNo === expected (last seqNo + 1, or 1 for genesis — the crate
 *      verifier requires the first link to have seq=1) — against the head
 *      read INSIDE this transaction, never a value the caller computed
 *      earlier or trusted from the client.
 *   2. prevHash matches the hash of the current chain head (null for genesis —
 *      the crate verifier requires prevHash=null on the first link; '' is
 *      accepted on the wire as a legacy alias for null).
 *   3. The claimed `hash` is the canonical hash of the payload + metadata
 *      (prevents a correctly-signed hash from being paired with tampered
 *      content).
 *   4. Payload numbers are canonical integers ≤ 2^53.
 *   5. Ed25519 `signature` over the entry hash is valid for the verification
 *      key (`userPubkey` by default; `options.verifySignatureAgainst` for
 *      self-authorizing link types like recovery-device-add, whose signer is
 *      the new device's own key, not the account's).
 *
 * `signerDeviceId`/`signerPubkey`/`timestamp` default to `''` to match the
 * sigchain_links column defaults — the only convention any caller has ever
 * used for these fields, since no wire contract carries them for every link
 * type yet (see identity.ts's revokeDevice caller).
 */
export async function appendValidatedSigchainLink(
  tx: SigchainTx,
  userPubkey: string,
  link: {
    seqNo: number
    linkType: string
    payload: unknown
    signature: string
    /** null for a genesis link (seqNo 1); '' accepted as a legacy alias. */
    prevHash: string | null
    hash: string
    signerDeviceId?: string
    signerPubkey?: string
    timestamp?: string
  },
  options: { verifySignatureAgainst?: string } = {},
): Promise<SigchainLinkRecord> {
  // Fetch the chain tail (highest seqNo) in one query, under the advisory
  // lock the caller is required to already hold.
  const [currentHead] = await tx
    .select({
      seqNo: sigchainLinks.seqNo,
      hash: sigchainLinks.hash,
    })
    .from(sigchainLinks)
    .where(eq(sigchainLinks.userPubkey, userPubkey))
    .orderBy(desc(sigchainLinks.seqNo))
    .limit(1)
  const expectedSeqNo = currentHead === undefined ? SIGCHAIN_GENESIS_SEQ : currentHead.seqNo + 1
  const expectedPrevHash = currentHead?.hash ?? null
  // '' on the wire is a legacy alias for JSON null (genesis only).
  const normalizedPrevHash = link.prevHash === '' ? null : link.prevHash

  if (link.seqNo !== expectedSeqNo) {
    throw new CryptoKeyError(
      `sigchain sequence mismatch: expected ${expectedSeqNo}, got ${link.seqNo}`,
      409,
    )
  }
  if (!chainHashesEqual(normalizedPrevHash, expectedPrevHash)) {
    throw new CryptoKeyError(
      'sigchain prevHash mismatch: does not match current chain head',
      409,
    )
  }

  // Reject numbers JS and serde_json would serialize differently (floats,
  // exponents, integers beyond 2^53) before hashing — see
  // assertCanonicalSigchainPayload.
  assertCanonicalSigchainPayload(link.payload)

  const signerDeviceId = link.signerDeviceId ?? ''
  const signerPubkey = link.signerPubkey ?? ''
  const timestamp = link.timestamp ?? ''

  // Recompute entry hash from canonical form and verify it matches the
  // claimed hash BEFORE checking the signature. This prevents a malicious
  // client from submitting an arbitrary payload with a correctly-signed
  // hash that doesn't actually bind to the payload content.
  //
  // Canonical form matches packages/crypto/src/sigchain.rs:compute_entry_hash.
  // prevHash: empty string → null (Rust Option<String> serialization).
  const recomputedHash = computeEntryHash(
    link.seqNo,
    normalizedPrevHash,
    timestamp,
    signerDeviceId,
    signerPubkey,
    link.payload,
  )
  if (!timingSafeCompare(recomputedHash, link.hash.toLowerCase())) {
    throw new CryptoKeyError(
      'sigchain hash mismatch: recomputed hash does not match claimed hash — payload may have been tampered',
      400,
    )
  }

  // Verify Ed25519 signature over the entry hash
  try {
    const hashBytes = hexToBytes(link.hash)
    const sigBytes = hexToBytes(link.signature)
    const pubkeyBytes = hexToBytes(options.verifySignatureAgainst ?? userPubkey)
    const valid = ed25519Verify(pubkeyBytes, hashBytes, sigBytes)
    if (!valid) {
      throw new CryptoKeyError(
        'sigchain signature verification failed',
        403,
      )
    }
  } catch (e) {
    if (e instanceof CryptoKeyError) throw e
    throw new CryptoKeyError(
      'sigchain signature verification failed: invalid format',
      400,
    )
  }

  if (CHAIN_VERIFIED_LINK_TYPES.has(link.linkType)) {
    // A genesis is the whole chain: the continuity check above found no head.
    const stored = link.linkType === 'genesis'
      ? []
      : await tx
        .select()
        .from(sigchainLinks)
        .where(eq(sigchainLinks.userPubkey, userPubkey))
        .orderBy(asc(sigchainLinks.seqNo))
    const chain = [
      ...stored.map(r => toCrateLink(mapSigchainRow(r))),
      toCrateLink({ id: 'candidate', ...link, prevHash: normalizedPrevHash, signerDeviceId, signerPubkey, timestamp }),
    ]
    try {
      sigchainVerify(chain)
    } catch (e) {
      if (e instanceof CryptoError) {
        throw new CryptoKeyError(`sigchain ${link.linkType} refused: ${e.message}`, 400, e.reason ?? undefined)
      }
      throw e
    }
  }

  if (link.linkType === 'puk_epoch') await assertPukEnvelopesSealClaimedSeed(tx, userPubkey, link.payload)

  try {
    // A device_remove may name a device that is already revoked; every other
    // link naming a revoked device's key is refused (#3945).
    const removing = link.linkType === 'device_remove' ? deviceKeysNamedBy({ payload: link.payload }).map(k => k.key) : []
    await claimDeviceKeys(tx, userPubkey, deviceKeysNamedBy({ signerPubkey, payload: link.payload }), removing)
  } catch (e) {
    if (e instanceof DeviceKeyReusedError) throw new CryptoKeyError(e.message, 409, 'key_reused')
    throw e
  }

  const [inserted] = await tx
    .insert(sigchainLinks)
    .values({
      userPubkey,
      seqNo: link.seqNo,
      linkType: link.linkType,
      payload: link.payload,
      // DB column is NOT NULL; genesis (null) is stored as ''.
      prevHash: normalizedPrevHash ?? '',
      // The canonical (lowercase) hash and signature, never the uploader's
      // spelling of them: hex case is not signed, and a link a member replays
      // for another user (#3729) must store exactly what that user's own
      // device would have.
      hash: recomputedHash,
      signature: link.signature.toLowerCase(),
      signerDeviceId,
      signerPubkey,
      linkTimestamp: timestamp,
    })
    .returning()

  return mapSigchainRow(inserted)
}

/**
 * Walk a sigchain (ordered by seqNo ascending, as returned by `getSigchain`)
 * and report the first point where the hash-chain linkage breaks: a seqNo
 * gap/duplicate, or a `prevHash` that doesn't match the previous link's
 * `hash`. Returns `null` for an intact chain.
 *
 * A forked chain (#1146) — two links landing at the same seqNo before the
 * unique index existed, or any future bug that bypasses
 * `appendValidatedSigchainLink` — must never be reported to a caller as if
 * it were a normal, valid chain.
 */
export function findSigchainBreak(
  links: Pick<SigchainLinkRecord, 'seqNo' | 'prevHash' | 'hash'>[],
): { seqNo: number; reason: string } | null {
  // Genesis is seq 1 with prevHash null (crate verifier contract, #1537).
  let expectedSeqNo = 1
  let expectedPrevHash: string | null = null
  for (const link of links) {
    if (link.seqNo !== expectedSeqNo) {
      return { seqNo: link.seqNo, reason: `expected seqNo ${expectedSeqNo}, found ${link.seqNo}` }
    }
    if (!chainHashesEqual(link.prevHash, expectedPrevHash)) {
      return { seqNo: link.seqNo, reason: 'prevHash does not match the previous link\'s hash — chain is forked or tampered' }
    }
    expectedSeqNo = link.seqNo + 1
    expectedPrevHash = link.hash
  }
  return null
}

// ---------------------------------------------------------------------------
// Link semantics (generic append route)
// ---------------------------------------------------------------------------

type AppendLink = Pick<AppendSigchainLinkBody, 'seqNo' | 'linkType' | 'payload' | 'signerDeviceId' | 'signerPubkey'>

/**
 * Validate a link's payload against its declared link type and position.
 *
 * - The genesis link is the only link at `SIGCHAIN_GENESIS_SEQ`, and only there.
 * - `payload.type` must match the link type (the Rust verifier keys device-set
 *   semantics off `payload.type`; a divergent `linkType` column would let the
 *   server's view of the chain disagree with every client's).
 * - Genesis is self-signed by the user's first device: its payload names that
 *   device, and the signer is the user's identity key.
 */
function validateLinkSemantics(userPubkey: string, link: AppendLink): void {
  const isGenesisPosition = link.seqNo === SIGCHAIN_GENESIS_SEQ
  if (isGenesisPosition !== (link.linkType === 'genesis')) {
    throw new CryptoKeyError(
      isGenesisPosition
        ? `the first sigchain link (seq ${SIGCHAIN_GENESIS_SEQ}) must be a genesis link`
        : 'a genesis link is only valid as the first sigchain link',
      400,
    )
  }

  // The route's schema already refuses an unknown type; the service refuses it
  // too rather than comparing payload.type against `undefined`.
  if (!Object.hasOwn(SIGCHAIN_PAYLOAD_TYPE_FOR_LINK, link.linkType)) {
    throw new CryptoKeyError(`unknown sigchain link type "${link.linkType}"`, 400)
  }
  const expectedType = SIGCHAIN_PAYLOAD_TYPE_FOR_LINK[link.linkType]
  if (link.payload.type !== expectedType) {
    throw new CryptoKeyError(`sigchain payload.type must be "${expectedType}" for a ${link.linkType} link`, 400)
  }

  // Every generic link is verified against the user's identity key, so a
  // signerPubkey naming any other key would record a link the Rust verifier
  // (which checks against signerPubkey) could never accept.
  if (link.signerPubkey.toLowerCase() !== userPubkey.toLowerCase()) {
    throw new CryptoKeyError('sigchain signerPubkey must be the user\'s identity key', 400)
  }

  const payloadSchema = {
    genesis: sigchainGenesisPayloadSchema,
    device_add: sigchainDeviceAddPayloadSchema,
    device_remove: sigchainDeviceRemovePayloadSchema,
    puk_epoch: sigchainPukEpochPayloadSchema,
    key_rotate: null,
  }[link.linkType]
  if (payloadSchema) {
    const parsed = payloadSchema.safeParse(link.payload)
    if (!parsed.success) {
      throw new CryptoKeyError(`invalid ${link.linkType} payload: ${parsed.error.issues[0]?.message ?? 'malformed'}`, 400)
    }
  }

  if (link.linkType === 'genesis') {
    const payload = sigchainGenesisPayloadSchema.parse(link.payload)
    if (payload.deviceId !== link.signerDeviceId || payload.devicePubkey !== link.signerPubkey.toLowerCase()) {
      throw new CryptoKeyError('genesis payload must name the signing device', 400)
    }
  }
}

type SigchainRow = typeof sigchainLinks.$inferSelect

/**
 * The devices the user's sigchain currently authorises, as sigchain device ID →
 * device signing pubkey — the only valid addresses for a PUK envelope.
 * Mirrors the device-set walk in packages/crypto `verify_sigchain` (genesis /
 * device_add add, device_remove removes). Addresses are device IDs because
 * that is what the PUK envelope's HPKE AAD binds
 * (`<LABEL_PUK_WRAP_TO_DEVICE>:<deviceId>`).
 *
 * A `device_remove` removes by device ID OR by `devicePubkey`: the Rust verifier
 * removes by pubkey, and the revoke path (identity.revokeDevice) names the
 * push-registry row ID in `deviceId`, so matching on the ID alone would leave a
 * revoked device authorised for new envelopes.
 */
function authorizedDevices(links: SigchainRow[]): Map<string, string> {
  const devices = new Map<string, string>()
  for (const link of links) {
    const payload = link.payload as { deviceId?: unknown; devicePubkey?: unknown } | null
    const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId : undefined
    const devicePubkey = typeof payload?.devicePubkey === 'string' ? payload.devicePubkey : undefined
    if (DEVICE_ADDING_LINKS.has(link.linkType)) {
      if (deviceId !== undefined) devices.set(deviceId, devicePubkey ?? '')
    } else if (link.linkType === 'device_remove') {
      for (const [id, pubkey] of [...devices]) {
        if (id === deviceId || (devicePubkey !== undefined && pubkey.toLowerCase() === devicePubkey.toLowerCase())) devices.delete(id)
      }
    }
  }
  return devices
}

/** The PUK generation and seed key a `puk_epoch` payload claims, or null for any other payload. */
function pukEpochClaim(payload: unknown): { generation: number; dhPubkey: string } | null {
  const claim = payload as { generation?: unknown; dhPubkey?: unknown } | null
  if (typeof claim?.generation !== 'number' || typeof claim.dhPubkey !== 'string') return null
  return { generation: claim.generation, dhPubkey: claim.dhPubkey }
}

/** Each PUK generation a `puk_epoch` link of `links` claims, to the seed key it claims. */
function claimedPukSeeds(links: SigchainRow[]): Map<number, string> {
  const seeds = new Map<number, string>()
  for (const link of links) {
    if (link.linkType !== 'puk_epoch') continue
    const claim = pukEpochClaim(link.payload)
    if (claim !== null) seeds.set(claim.generation, claim.dhPubkey)
  }
  return seeds
}

/**
 * Whether two HPKE envelopes are the same bytes (hex compared
 * case-insensitively, in constant time: one side is a stored ciphertext).
 */
function sameEnvelope(a: { enc: string; ct: string }, b: { enc: string; ct: string }): boolean {
  const enc = timingSafeCompare(a.enc.toLowerCase(), b.enc.toLowerCase())
  const ct = timingSafeCompare(a.ct.toLowerCase(), b.ct.toLowerCase())
  return enc && ct
}

/**
 * Refuse a `puk_epoch` claim while any envelope stored for its generation seals
 * a seed other than the one it claims (#4083). The client stores the envelope
 * first and claims second, and a late copy of an abandoned attempt's envelope
 * can land between the two: claimed anyway, the chain would name a seed no
 * stored envelope opens to. Refused, the claim is retried by a fresh attempt
 * whose envelope supersedes the stray one. Caller holds the sigchain lock.
 */
async function assertPukEnvelopesSealClaimedSeed(tx: SigchainTx, userPubkey: string, payload: unknown): Promise<void> {
  const claim = pukEpochClaim(payload)
  if (claim === null) return
  const strays = await tx
    .select({ deviceId: pukEnvelopes.deviceId })
    .from(pukEnvelopes)
    .where(and(
      eq(pukEnvelopes.userPubkey, userPubkey),
      eq(pukEnvelopes.generation, claim.generation),
      sql`${pukEnvelopes.pukDhPubkey} IS DISTINCT FROM ${claim.dhPubkey}`,
    ))
  if (strays.length > 0) {
    throw new CryptoKeyError(
      `puk_epoch refused: an envelope stored for generation ${claim.generation} seals another seed (${strays.map(r => r.deviceId).join(', ')}); store this seed's envelopes first`,
      409,
      'puk_envelope_seed_mismatch',
    )
  }
}

async function loadSigchainRows(db: Pick<Database, 'select'>, userPubkey: string): Promise<SigchainRow[]> {
  return db
    .select()
    .from(sigchainLinks)
    .where(eq(sigchainLinks.userPubkey, userPubkey))
    .orderBy(asc(sigchainLinks.seqNo))
}

/**
 * Delete the PUK envelopes sealed to every sigchain device whose signing key is
 * `devicePubkey` and that the chain no longer authorises. The revoke path calls
 * this AFTER the `device_remove` link is stored, whether it appended the link
 * itself or the client had already posted it, so the ids come from the links
 * that added the device, not from the authorised set it has just left. A device
 * the chain still authorises keeps its envelopes. PUK envelopes do not reference
 * the push registry, so deleting the registry row does not cascade to them.
 */
export async function deletePukEnvelopesForDevicePubkey(
  tx: SigchainTx,
  userPubkey: string,
  devicePubkey: string,
): Promise<void> {
  const links = await loadSigchainRows(tx, userPubkey)
  const authorized = authorizedDevices(links)
  const deviceIds = links
    .filter(link => DEVICE_ADDING_LINKS.has(link.linkType) && namesDevice(link.payload, devicePubkey))
    .map(link => (link.payload as { deviceId?: unknown }).deviceId)
    .filter((id): id is string => typeof id === 'string' && !authorized.has(id))
  if (deviceIds.length === 0) return
  await tx
    .delete(pukEnvelopes)
    .where(and(eq(pukEnvelopes.userPubkey, userPubkey), inArray(pukEnvelopes.deviceId, deviceIds)))
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class CryptoKeysService {
  constructor(private readonly db: Database) {}

  // -------------------------------------------------------------------------
  // Sigchain
  // -------------------------------------------------------------------------

  /**
   * Fetch the full sigchain for a user, ordered by seqNo ascending.
   */
  async getSigchain(userPubkey: string): Promise<SigchainLinkRecord[]> {
    const rows = await this.db
      .select()
      .from(sigchainLinks)
      .where(eq(sigchainLinks.userPubkey, userPubkey))
      .orderBy(asc(sigchainLinks.seqNo))

    // GET /users/:pubkey/sigchain previously omitted signerDeviceId/signerPubkey
    // even though appendSigchainLink's own POST response includes them (and the
    // DB column defaults to '', so every pre-existing row still round-trips
    // fine). Verifiers need signerPubkey to check self-authorizing link
    // types like recovery-device-add, whose signature is NOT verifiable
    // against userPubkey the way every other link type's is.
    return rows.map(mapSigchainRow)
  }

  /**
   * Append a new sigchain link, validating hash-chain continuity and signature.
   *
   * Link semantics are validated first (genesis only at seq 1, payload.type
   * matches linkType, payload shape, signer is the user's identity key).
   *
   * Runs inside a transaction holding the per-user advisory lock (see
   * `sigchainLockKey`) so a concurrent append can never read the same chain
   * head and fork the chain. The server verifies:
   *   1. seqNo === expected (last seqNo + 1, or 1 for genesis — the crate
   *      verifier requires the first link to have seq=1)
   *   2. prevHash matches the hash of the current chain head (null for
   *      genesis — the crate verifier requires prevHash=null on the first
   *      link; '' is accepted on the wire as a legacy alias for null)
   *   3. The canonical entry hash recomputes to the claimed hash
   *   4. Payload numbers are canonical integers ≤ 2^53
   *   5. Ed25519 signature over the entry hash is valid for userPubkey
   *
   * See `appendValidatedSigchainLink` for the full validation this performs.
   *
   * Returns the persisted link on success (genesis prevHash returned as null).
   */
  async appendSigchainLink(userPubkey: string, link: AppendSigchainLinkBody): Promise<SigchainLinkRecord> {
    validateLinkSemantics(userPubkey, link)
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sigchainLockKey(userPubkey)}))`)
      return appendValidatedSigchainLink(tx, userPubkey, link)
    })
  }

  // -------------------------------------------------------------------------
  // PUK Envelopes
  // -------------------------------------------------------------------------

  /**
   * Store PUK seed envelopes for devices the user's sigchain authorises.
   *
   * Envelopes are addressed by sigchain device ID — the ID the envelope's HPKE
   * AAD binds — and every address must be a device the caller's own sigchain
   * currently authorises; anything else is rejected before any write.
   *
   * Runs under the per-user sigchain lock, so the chain it judges by is the one
   * every append is serialised against: a `device_remove` or a `puk_epoch`
   * cannot land between the checks below and the write.
   *
   * Each envelope names the seed it seals by that seed's X25519 public key
   * (`dhPubkey`, the key a `puk_epoch` claims), because a client seals the
   * envelope BEFORE the chain claims the PUK and a retry of an interrupted setup
   * draws a new seed (#4083). An earlier attempt's envelope can still be in
   * flight — waiting on this lock — after its client gave up and retried, so:
   *
   *  - A generation no `puk_epoch` claims yet belongs to the newest seed
   *    written for it: an envelope of another seed than the stored ones
   *    supersedes every envelope of that generation. If the late copy is the
   *    one that lands last, the claim of the newer seed is refused
   *    (`assertPukEnvelopesSealClaimedSeed`) and the client's next attempt
   *    supersedes it in turn.
   *  - A generation a `puk_epoch` claims is fixed: an envelope of any seed but
   *    the claimed one is refused, and a stored envelope may be re-sent byte for
   *    byte (a retry), never replaced. A device with none may be given one.
   */
  async distributePukEnvelopes(
    userPubkey: string,
    envelopes: PukEnvelopeItem[],
  ): Promise<PukEnvelopeResponse[]> {
    if (envelopes.length === 0) return []

    const seedOf = new Map<number, string>()
    for (const e of envelopes) {
      const seed = seedOf.get(e.generation)
      if (seed !== undefined && seed !== e.dhPubkey) {
        throw new CryptoKeyError(`PUK envelopes for generation ${e.generation} seal more than one seed`, 400)
      }
      seedOf.set(e.generation, e.dhPubkey)
    }

    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sigchainLockKey(userPubkey)}))`)
      const links = await loadSigchainRows(tx, userPubkey)

      const authorized = authorizedDevices(links)
      const unknown = envelopes.filter(e => !authorized.has(e.deviceId))
      if (unknown.length > 0) {
        throw new CryptoKeyError(
          `PUK envelope addressed to a device the user's sigchain does not authorise: ${unknown.map(e => e.deviceId).join(', ')}`,
          400,
        )
      }

      const claimed = claimedPukSeeds(links)
      const unclaimedSeed = envelopes.filter(e => claimed.has(e.generation) && claimed.get(e.generation) !== e.dhPubkey)
      if (unclaimedSeed.length > 0) {
        throw new CryptoKeyError(
          `PUK envelope seals a seed other than the one the user's sigchain claims for its generation: ${unclaimedSeed.map(e => `${e.deviceId}@${e.generation}`).join(', ')}`,
          409,
          'puk_seed_not_claimed',
        )
      }

      const atClaimed = envelopes.filter(e => claimed.has(e.generation))
      if (atClaimed.length > 0) {
        const stored = await tx
          .select()
          .from(pukEnvelopes)
          .where(and(
            eq(pukEnvelopes.userPubkey, userPubkey),
            inArray(pukEnvelopes.generation, [...new Set(atClaimed.map(e => e.generation))]),
            inArray(pukEnvelopes.deviceId, [...new Set(atClaimed.map(e => e.deviceId))]),
          ))
        const replaced = atClaimed.filter(e => {
          const row = stored.find(r => r.deviceId === e.deviceId && r.generation === e.generation)
          return row !== undefined && !sameEnvelope(row.envelope, e.envelope)
        })
        if (replaced.length > 0) {
          throw new CryptoKeyError(
            `PUK generation already claimed by the user's sigchain; its stored envelope is not replaced: ${replaced.map(e => `${e.deviceId}@${e.generation}`).join(', ')}`,
            409,
          )
        }
      }

      // A generation not yet claimed belongs to the newest seed written for it:
      // every stored envelope of another seed is superseded.
      for (const [generation, dhPubkey] of seedOf) {
        if (claimed.has(generation)) continue
        await tx
          .delete(pukEnvelopes)
          .where(and(
            eq(pukEnvelopes.userPubkey, userPubkey),
            eq(pukEnvelopes.generation, generation),
            sql`${pukEnvelopes.pukDhPubkey} IS DISTINCT FROM ${dhPubkey}`,
          ))
      }

      // H09: upsert so two clients retrying the same (device, generation) are
      // idempotent. The conflict target includes userPubkey, so one user can
      // never overwrite another user's envelope.
      const inserted = await tx
        .insert(pukEnvelopes)
        .values(envelopes.map(e => ({
          userPubkey,
          deviceId: e.deviceId,
          generation: e.generation,
          envelope: e.envelope,
          pukDhPubkey: e.dhPubkey,
        })))
        .onConflictDoUpdate({
          target: [pukEnvelopes.userPubkey, pukEnvelopes.deviceId, pukEnvelopes.generation],
          set: {
            envelope: sql`excluded.envelope`,
            pukDhPubkey: sql`excluded.puk_dh_pubkey`,
            createdAt: sql`excluded.created_at`,
          },
        })
        .returning()

      return inserted.map(toPukEnvelopeRecord)
    })
  }

  /**
   * Fetch the latest PUK envelope for a specific device.
   * Returns null if no envelope exists.
   */
  async getPukEnvelopeForDevice(
    userPubkey: string,
    deviceId: string,
  ): Promise<PukEnvelopeResponse | null> {
    // RACE-07: Single query — ORDER BY generation DESC LIMIT 1 replaces the
    // two-query MAX(generation) + SELECT pattern. A PUK rotation between the
    // old two queries could return stale data; this is immune.
    const [row] = await this.db
      .select()
      .from(pukEnvelopes)
      .where(
        and(
          eq(pukEnvelopes.userPubkey, userPubkey),
          eq(pukEnvelopes.deviceId, deviceId),
        ),
      )
      .orderBy(desc(pukEnvelopes.generation))
      .limit(1)

    return row ? toPukEnvelopeRecord(row) : null
  }

  // -------------------------------------------------------------------------
  // MLS Messages
  // -------------------------------------------------------------------------

  /**
   * Enqueue MLS messages for delivery to a set of recipient devices.
   */
  async enqueueMlsMessages(
    hubId: string,
    messages: Array<{
      recipientDeviceId: string
      messageType: string
      payload: unknown
    }>,
  ): Promise<void> {
    if (messages.length === 0) return

    await this.db.insert(mlsPendingMessages).values(
      messages.map(m => ({
        hubId,
        recipientDeviceId: m.recipientDeviceId,
        messageType: m.messageType,
        payload: m.payload,
      })),
    )
  }

  /**
   * Fetch pending MLS messages for a specific device in a hub, then delete them.
   * The server uses a fetch-and-delete pattern — messages are delivered once.
   */
  async fetchAndClearMlsMessages(
    hubId: string,
    deviceId: string,
  ): Promise<MlsMessageRecord[]> {
    // RACE-02: Atomic fetch-and-delete — DELETE...RETURNING guarantees each
    // message is consumed by exactly one caller.
    const rows = await this.db
      .delete(mlsPendingMessages)
      .where(
        and(
          eq(mlsPendingMessages.hubId, hubId),
          eq(mlsPendingMessages.recipientDeviceId, deviceId),
        ),
      )
      .returning()

    return rows.map(r => ({
      id: r.id,
      hubId: r.hubId,
      recipientDeviceId: r.recipientDeviceId,
      messageType: r.messageType,
      payload: r.payload,
      createdAt: r.createdAt.toISOString(),
    }))
  }

  /**
   * Store a MLS KeyPackage uploaded by a device.
   * KeyPackages are stored as pending messages of type 'key_package' addressed
   * to the hub's group so any member can fetch them during a Welcome.
   */
  async uploadKeyPackage(
    hubId: string,
    deviceId: string,
    payload: unknown,
  ): Promise<void> {
    await this.db.insert(mlsPendingMessages).values({
      hubId,
      recipientDeviceId: deviceId,
      messageType: 'key_package',
      payload,
    })
  }
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class CryptoKeyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 500 = 500,
    /** The crate's closed rejection code, when packages/crypto refused the link. */
    readonly code?: string,
  ) {
    super(message)
    this.name = 'CryptoKeyError'
  }
}
