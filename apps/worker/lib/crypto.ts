import {
  contentSeal,
  shapeSeal,
  type Shape,
  symmetricEncrypt,
  symmetricDecrypt,
  hkdfSha256,
  hmacSha256,
  sha256,
  randomBytes,
  banDigestEvaluate,
  banDigestBlindEvaluate,
} from '@llamenos/crypto/ffi'
import { hexToBytes, bytesToHex, utf8ToBytes } from '@shared/encoding'
import { LABEL_CONTACT_ID, LABEL_STORAGE_CREDENTIAL_WRAP, LABEL_AUDIT_USER_KEY_SERVER_SEAL, LABEL_AUDIT_DETAILS, HMAC_PHONE_PREFIX, HMAC_IP_PREFIX, HMAC_ERASED_ACTOR_PREFIX, LABEL_CALLER_NUMBER_SEAL, LABEL_CALL_RECORDING_SEAL, LABEL_USER_PHONE_SEAL, LABEL_DEVICE_PUSH_TOKEN_SEAL, LABEL_USER_NAME_SEAL, LABEL_INVITE_CONTACT_SEAL, LABEL_DEVICE_NAME_SEAL, LABEL_BAN_KEY_FINGERPRINT } from '@shared/crypto-labels'
import type { RecipientEnvelope } from '@shared/types'
import { assertNeverScope, hubScope, PLATFORM_SCOPE, type OwnerScope } from '@shared/owner-scope'

// getClientIp lives in ./client-ip — it has no crypto/FFI dependency and
// needs to stay importable from contexts (like the rate-limit middleware)
// that must not pull in `bun:ffi` via this module. Re-exported here so
// existing `import { getClientIp } from '../lib/crypto'` call sites keep
// working unchanged.
export { getClientIp } from './client-ip'

/** Decode a secret string as hex bytes if valid hex, else as UTF-8 bytes. */
function secretToKey(secret: string): Uint8Array {
  try {
    return hexToBytes(secret)
  } catch {
    return utf8ToBytes(secret)
  }
}

/**
 * Hash a phone number for storage (one-way — compare by re-hashing).
 * Uses HMAC-SHA256 with a server secret to prevent precomputation attacks.
 */
export function hashPhone(phone: string, secret: string): string {
  const key = secretToKey(secret)
  const input = utf8ToBytes(`${HMAC_PHONE_PREFIX}${phone}`)
  return bytesToHex(hmacSha256(key, input))
}

/**
 * The key-derivation suffix of a scope's ban key. A hub's suffix is its hub id and the
 * platform's is the literal `platform`. M2's organization scope needs a suffix no hub id
 * can equal (e.g. `org:<id>`), and must be added here.
 */
function banKeyScope(scope: OwnerScope): string {
  switch (scope.kind) {
    case 'hub':
      return scope.hubId
    case 'platform':
      return 'platform'
    default:
      return assertNeverScope(scope)
  }
}

/**
 * The ban digest of a caller identifier under one scope's key (#2759) — RFC 9497 OPRF
 * (ristretto255-SHA512) `Evaluate`, keyed by `DeriveKeyPair(BAN_HASH_KEY, LABEL_BAN_KEY_DERIVE:scope)`,
 * over `HMAC_BAN_PREFIX || identifier`. The construction lives in `packages/crypto/src/ban_digest.rs`.
 *
 * Two parties compute the same value:
 * - the server, here, from a number it already holds — an inbound caller, or a call's
 *   sealed number when a volunteer bans from the call;
 * - an admin's client, for a number the admin types, by blinding it and asking the server to
 *   `banBlindEvaluate` it. The server never sees that number, and no client holds the key —
 *   so a phone-number space, small as it is, cannot be enumerated offline by anyone who has
 *   the stored column but not BAN_HASH_KEY.
 *
 * Only numbers that were banned are ever stored this way. A caller who has not been banned is
 * digested transiently to be compared against the ban list and the digest is dropped. The
 * per-scope key means a hub's digests cannot be compared with another hub's or the platform's.
 * BAN_HASH_KEY is a file-only secret (never in the DB, `.env` or a config backup).
 */
export function banHash(identifier: string, scope: OwnerScope, banHashKey: string): string {
  return bytesToHex(banDigestEvaluate(hexToBytes(banHashKey), banKeyScope(scope), identifier))
}

/**
 * Evaluate a client's blinded number (hex, 32 bytes) under one scope's ban key — the server half
 * of the oblivious ban digest. Returns the evaluated element (hex). Throws on a malformed element.
 */
export function banBlindEvaluate(blindedElementHex: string, scope: OwnerScope, banHashKey: string): string {
  return bytesToHex(banDigestBlindEvaluate(hexToBytes(banHashKey), banKeyScope(scope), hexToBytes(blindedElementHex)))
}

/**
 * A fingerprint of BAN_HASH_KEY, stored beside the ban digests so a boot can tell the key it
 * was handed is the key they were made under (#2829). It is the digest of a fixed public
 * string under a key derived for this purpose alone — a scope no hub id or ban uses — so it
 * says nothing about the key or about any ban, and it is not a digest of any number.
 */
export function banKeyFingerprint(banHashKey: string): string {
  return bytesToHex(banDigestEvaluate(hexToBytes(banHashKey), 'ban-key-fingerprint', LABEL_BAN_KEY_FINGERPRINT))
}

/** One ban-list lookup: a number hashed under one scope's key, matched only against that scope's rows. */
export interface ScopedBanHash {
  scope: OwnerScope
  phoneHash: string
}

/** The lookups for one number across the given scopes, each under its own scope's key. */
export function banLookup(phone: string, scopes: readonly OwnerScope[], banHashKey: string): ScopedBanHash[] {
  return scopes.map((scope) => ({ scope, phoneHash: banHash(phone, scope, banHashKey) }))
}

/**
 * The ban lists an inbound call is checked against: its hub's, and the platform's.
 *
 * `hubId` is required: a call to a number no hub owns is refused before any ban
 * check (#2460), so there is no hubless call to check against the platform list alone.
 */
export function callBanLookup(phone: string, hubId: string, banHashKey: string): ScopedBanHash[] {
  return banLookup(phone, [hubScope(hubId), PLATFORM_SCOPE], banHashKey)
}

const CALLER_RATE_KEY_EPOCH_MS = 60_000
let callerRateKey: { epoch: number; key: Uint8Array } | null = null

/**
 * Digest that tells the per-caller rate limiter two calls came from one number,
 * and only within one rate-limit window. The key is random, lives in this
 * process's memory only and is replaced every window, so the digests left in
 * `rate_limits` cannot be linked to a number, to each other past the window, or
 * to a later call, even by someone holding every server secret. The cost is that
 * the limit is counted per process and restarts at each window boundary.
 */
export function callerRateLimitDigest(phone: string, now: number = Date.now()): string {
  const epoch = Math.floor(now / CALLER_RATE_KEY_EPOCH_MS)
  if (callerRateKey?.epoch !== epoch) {
    callerRateKey?.key.fill(0)
    callerRateKey = { epoch, key: randomBytes(32) }
  }
  return bytesToHex(hmacSha256(callerRateKey.key, utf8ToBytes(`${HMAC_PHONE_PREFIX}${phone}`))).slice(0, 32)
}

/**
 * Hash an IP address for storage in audit logs.
 * Uses HMAC-SHA256 with a server secret, truncated to 96 bits.
 */
export function hashIP(ip: string, secret: string): string {
  const key = secretToKey(secret)
  const input = utf8ToBytes(`${HMAC_IP_PREFIX}${ip}`)
  return bytesToHex(hmacSha256(key, input)).slice(0, 24)
}

/**
 * The durable marker an erased account leaves in `erased_actors` once its user row
 * is gone (#3672): HMAC-SHA256(HMAC_SECRET, HMAC_ERASED_ACTOR_PREFIX || pubkey), full 256 bits.
 * Keyed, so the table holds nothing from which the pubkey the erasure removed can be
 * recovered or a guess confirmed without the secret; deterministic, so the erased check
 * can look it up. Rotating HMAC_SECRET orphans existing markers.
 */
export function erasedActorMarker(pubkey: string, secret: string): string {
  return bytesToHex(hmacSha256(secretToKey(secret), utf8ToBytes(`${HMAC_ERASED_ACTOR_PREFIX}${pubkey}`)))
}

// --- Server-Side Symmetric Encryption (Tier 1) ---

/**
 * AAD for the server-side seal: the label alone, or `label:context` when the
 * ciphertext must also be bound to one record (e.g. a user), so a row copied
 * onto another record's slot fails to open.
 */
function serverSealAad(label: string, context?: string): Uint8Array {
  return utf8ToBytes(context === undefined ? label : `${label}:${context}`)
}

/**
 * Encrypt data with a server-derived key (HKDF + AES-256-GCM via FFI).
 * Used for data the server must read at runtime (credentials, push endpoints).
 * `context` is optional extra AAD binding the ciphertext to one record.
 */
export function serverEncrypt(plaintext: Uint8Array, label: string, serverSecret: Uint8Array, context?: string): Uint8Array {
  const key = hkdfSha256(serverSecret, new Uint8Array(0), utf8ToBytes(label), 32)
  try {
    return symmetricEncrypt(key, plaintext, serverSealAad(label, context))
  } finally {
    key.fill(0)
  }
}

/**
 * Decrypt server-encrypted data (HKDF + AES-256-GCM via FFI). `context` must
 * match the one given to serverEncrypt.
 */
export function serverDecrypt(ciphertext: Uint8Array, label: string, serverSecret: Uint8Array, context?: string): Uint8Array {
  const key = hkdfSha256(serverSecret, new Uint8Array(0), utf8ToBytes(label), 32)
  try {
    return symmetricDecrypt(key, ciphertext, serverSealAad(label, context))
  } finally {
    // A decrypt that throws is exactly when the key is most likely to be left behind.
    key.fill(0)
  }
}

// --- Envelope-Pattern Encryption (Tier 3: E2EE) ---
//
// Server-sealed records use the stored-record format every reader opens
// (`open_record_for_reader` in packages/crypto/src/encryption.rs). The crate's
// shape API decides the label and AAD of both layers ('message-key' and
// 'call-meta-key' carry none — client- and server-sealed messages share a
// conversation with no format marker); nothing here names either.

function sealForPubkeys(
  plaintext: string,
  pubkeys: string[],
  shape: Extract<Shape, 'message-key' | 'call-meta-key'>,
): { encryptedContent: string; envelopes: RecipientEnvelope[] } {
  const { packed, key } = contentSeal(shape, utf8ToBytes(plaintext))
  const envelopes = pubkeys.map((pk): RecipientEnvelope => ({
    pubkey: pk,
    ...shapeSeal(shape, hexToBytes(pk), [], key),
  }))
  key.fill(0)
  const encryptedContent = bytesToHex(packed)
  return { encryptedContent, envelopes }
}

/**
 * Encrypt a message for storage using the HPKE envelope pattern.
 * Generates a random per-message symmetric key, encrypts the plaintext with AES-256-GCM,
 * then wraps the key for each reader via HPKE.
 *
 * Each pubkey is both the envelope address and the X25519 key the wrap is sealed
 * to, so callers must pass X25519 encryption keys.
 *
 * The plaintext is discarded after encryption — the server cannot read
 * stored messages after this function returns.
 */
export function encryptMessageForStorage(
  plaintext: string,
  readerPubkeys: string[],
): { encryptedContent: string; readerEnvelopes: RecipientEnvelope[] } {
  // A record with no envelopes is ciphertext nobody will ever open — the same
  // unreadable-forever outcome as sealing to an Ed25519 key (#1021/#1283), just
  // arrived at by a different route. Refuse loudly rather than persist it: the
  // content is equally lost either way, and a thrown error is recoverable
  // operator feedback where a silent write is not.
  if (readerPubkeys.length === 0) {
    throw new Error(
      'encryptMessageForStorage: refusing to encrypt with an empty reader list — ' +
      'the result would be undecryptable by everyone. Ensure ADMIN_DECRYPTION_PUBKEY ' +
      'is configured and/or the reader has a registered X25519 device key.'
    )
  }

  const { encryptedContent, envelopes } = sealForPubkeys(plaintext, readerPubkeys, 'message-key')
  return { encryptedContent, readerEnvelopes: envelopes }
}

/**
 * Encrypt call record metadata for history storage.
 * Same format as messages, as the 'call-meta-key' shape: a random per-record key
 * wrapped via HPKE for each admin's X25519 pubkey.
 */
export function encryptCallRecordForStorage(
  metadata: Record<string, unknown>,
  adminPubkeys: string[],
): { encryptedContent: string; adminEnvelopes: RecipientEnvelope[] } {
  // Same refusal as encryptMessageForStorage: a call record sealed to nobody
  // is ciphertext no admin will ever open — persist nothing rather than mint
  // an unreadable row and call it encrypted (#1684).
  if (adminPubkeys.length === 0) {
    throw new Error(
      'encryptCallRecordForStorage: refusing to encrypt with an empty reader list — ' +
      'the result would be undecryptable by everyone. Ensure ADMIN_DECRYPTION_PUBKEY ' +
      'is configured and/or an admin has a registered X25519 device key.'
    )
  }
  const { encryptedContent, envelopes } = sealForPubkeys(JSON.stringify(metadata), adminPubkeys, 'call-meta-key')
  return { encryptedContent, adminEnvelopes: envelopes }
}

// --- Per-User Audit Keys (CRYPTO_ARCHITECTURE.md → packages/crypto/src/audit_key.rs) ---
//
// Byte-compatible with audit_key.rs so a future client binding can unwrap and
// decrypt what the server wrote:
//   key wrap : the crate's 'audit-user-key' shape, bound to the user's pubkey
//   details  : AES-256-GCM, aad = `${LABEL_AUDIT_DETAILS}:${userPubkey}:${entryId}`,
//              stored as "nonce_hex:ciphertext_hex"

/**
 * Wrap a per-user audit key for each admin recipient. Throws on an empty
 * recipient list, matching wrap_audit_key_to_admins — a key wrapped to nobody
 * can never be recovered by an admin.
 */
export function wrapAuditKeyForAdmins(
  auditKey: Uint8Array,
  adminPubkeys: string[],
  userPubkey: string,
): RecipientEnvelope[] {
  if (adminPubkeys.length === 0) {
    throw new Error('wrapAuditKeyForAdmins: at least one admin pubkey required')
  }
  return adminPubkeys.map((pk): RecipientEnvelope => ({
    pubkey: pk,
    ...shapeSeal('audit-user-key', hexToBytes(pk), [userPubkey], auditKey),
  }))
}

/** Encrypt audit entry details with the user's audit key. Returns "nonce_hex:ciphertext_hex". */
export function encryptAuditDetails(
  auditKey: Uint8Array,
  detailsJson: string,
  userPubkey: string,
  entryId: string,
): string {
  const aad = utf8ToBytes(`${LABEL_AUDIT_DETAILS}:${userPubkey}:${entryId}`)
  const sealed = symmetricEncrypt(auditKey, utf8ToBytes(detailsJson), aad)
  // symmetricEncrypt output is iv(12) || ciphertext || tag — split the nonce
  // out to match audit_key.rs's nonce_hex:ciphertext_hex storage format.
  return `${bytesToHex(sealed.subarray(0, 12))}:${bytesToHex(sealed.subarray(12))}`
}

/** Decrypt audit entry details produced by encryptAuditDetails. Throws on wrong key/user/entry. */
export function decryptAuditDetails(
  auditKey: Uint8Array,
  encrypted: string,
  userPubkey: string,
  entryId: string,
): string {
  const [nonceHex, ctHex] = encrypted.split(':')
  if (!nonceHex || !ctHex) {
    throw new Error('decryptAuditDetails: expected nonce_hex:ciphertext_hex format')
  }
  const data = new Uint8Array([...hexToBytes(nonceHex), ...hexToBytes(ctHex)])
  const aad = utf8ToBytes(`${LABEL_AUDIT_DETAILS}:${userPubkey}:${entryId}`)
  return new TextDecoder().decode(symmetricDecrypt(auditKey, data, aad))
}

/**
 * Seal a per-user audit key for the server-held copy
 * (audit_user_keys.encrypted_key), which lets the server decrypt details for
 * admin reads. Hex-encoded. Sealed under LABEL_AUDIT_USER_KEY_SERVER_SEAL — not
 * the admin HPKE wrap ('audit-user-key' shape), which names a different
 * construction — with the user's pubkey bound as AAD (`label:userPubkey`), so a
 * row copied onto another user's slot fails to open.
 */
export function sealAuditKeyForServer(auditKey: Uint8Array, userPubkey: string, serverSecret: Uint8Array): string {
  return bytesToHex(serverEncrypt(auditKey, LABEL_AUDIT_USER_KEY_SERVER_SEAL, serverSecret, userPubkey))
}

/** Open a key sealed by sealAuditKeyForServer. Throws on a wrong secret, wrong user, or tampered row. */
export function openServerSealedAuditKey(encryptedKey: string, userPubkey: string, serverSecret: Uint8Array): Uint8Array {
  return serverDecrypt(hexToBytes(encryptedKey), LABEL_AUDIT_USER_KEY_SERVER_SEAL, serverSecret, userPubkey)
}


// --- Contact Identifier Encryption ---
//
// Server-readable data (a reply address the server must be able to use later,
// a storage IAM secret) is sealed under SERVER_KEK, never under HMAC_SECRET:
// HMAC_SECRET is only a hashing key, so rotating or leaking it must not touch
// anything the server has to decrypt (#2171, D6).

/**
 * Encrypt a contact identifier for at-rest storage.
 * Uses HKDF(SERVER_KEK) → AES-256-GCM via FFI.
 * Stored with an "enc:" prefix so a value that was never sealed is rejected on
 * read rather than returned as if it were plaintext.
 */
export function encryptContactIdentifier(identifier: string, serverKek: string): string {
  const ct = serverEncrypt(utf8ToBytes(identifier), LABEL_CONTACT_ID, hexToBytes(serverKek))
  return 'enc:' + bytesToHex(ct)
}

/**
 * Decrypt a contact identifier from storage. Throws on a value without the
 * "enc:" prefix, a wrong key, or a tampered ciphertext.
 */
export function decryptContactIdentifier(stored: string, serverKek: string): string {
  if (!stored.startsWith('enc:')) {
    throw new Error('Contact identifier is not sealed (missing "enc:" prefix)')
  }
  const ct = hexToBytes(stored.slice(4))
  return new TextDecoder().decode(serverDecrypt(ct, LABEL_CONTACT_ID, hexToBytes(serverKek)))
}

// --- Live-Call Caller Number ---

/**
 * Seal a live caller's number for the life of one call. SERVER_KEK, under its own
 * label and bound to the call id: a value copied onto another call's row fails to
 * open, and the key is not the one that opens contact identifiers.
 */
export function sealCallerNumber(phone: string, callId: string, serverKek: string): string {
  return bytesToHex(serverEncrypt(utf8ToBytes(phone), LABEL_CALLER_NUMBER_SEAL, hexToBytes(serverKek), callId))
}

/** Open a number sealed by sealCallerNumber. Throws on a wrong key, wrong call, or tampered value. */
export function openCallerNumber(sealed: string, callId: string, serverKek: string): string {
  return new TextDecoder().decode(serverDecrypt(hexToBytes(sealed), LABEL_CALLER_NUMBER_SEAL, hexToBytes(serverKek), callId))
}

// --- Volunteer Phone and Device Push Tokens (#2181, D3) ---

/**
 * Seal a volunteer's personal phone number for the `users` row. The server must
 * read it to dial the PSTN ring leg, so it is sealed to the server (SERVER_KEK,
 * its own label) rather than to a reader, and bound to the user's pubkey: a value
 * copied onto another user's row fails to open.
 */
export function sealUserPhone(phone: string, userPubkey: string, serverKek: string): string {
  return bytesToHex(serverEncrypt(utf8ToBytes(phone), LABEL_USER_PHONE_SEAL, hexToBytes(serverKek), userPubkey))
}

/** Open a number sealed by sealUserPhone. Throws on a wrong key, wrong user, or tampered value. */
export function openUserPhone(sealed: string, userPubkey: string, serverKek: string): string {
  return new TextDecoder().decode(serverDecrypt(hexToBytes(sealed), LABEL_USER_PHONE_SEAL, hexToBytes(serverKek), userPubkey))
}

/**
 * Seal a device's push or VoIP token (an FCM/APNs registration token, or a
 * UnifiedPush endpoint URL) for the `devices` row: SERVER_KEK, its own label,
 * bound to the device id. Both token columns share the label and the id, so a
 * token copied onto another device's row fails to open.
 */
export function sealPushToken(token: string, deviceId: string, serverKek: string): string {
  return bytesToHex(serverEncrypt(utf8ToBytes(token), LABEL_DEVICE_PUSH_TOKEN_SEAL, hexToBytes(serverKek), deviceId))
}

/** Open a token sealed by sealPushToken. Throws on a wrong key, wrong device, or tampered value. */
export function openPushToken(sealed: string, deviceId: string, serverKek: string): string {
  return new TextDecoder().decode(serverDecrypt(hexToBytes(sealed), LABEL_DEVICE_PUSH_TOKEN_SEAL, hexToBytes(serverKek), deviceId))
}

/**
 * Seal a volunteer's display name for the `users` row: SERVER_KEK, its own label,
 * bound to the user's pubkey (#2181). The server never needs the name, so this is
 * at-rest protection only — the API still opens it for the clients that show it.
 * The end state is a name sealed to the hub's admin readers (D3/A11).
 */
export function sealUserName(name: string, userPubkey: string, serverKek: string): string {
  return bytesToHex(serverEncrypt(utf8ToBytes(name), LABEL_USER_NAME_SEAL, hexToBytes(serverKek), userPubkey))
}

/** Open a name sealed by sealUserName. Throws on a wrong key, wrong user, or tampered value. */
export function openUserName(sealed: string, userPubkey: string, serverKek: string): string {
  return new TextDecoder().decode(serverDecrypt(hexToBytes(sealed), LABEL_USER_NAME_SEAL, hexToBytes(serverKek), userPubkey))
}

/** The invitee's details an invite carries until it is redeemed. */
export interface InviteContact {
  name: string
  phone: string
}

/**
 * Seal the invitee's name and phone on an invite: SERVER_KEK, its own label, bound
 * to the invite code (#2181). Redemption opens it and re-seals each value under the
 * new user's own labels.
 */
export function sealInviteContact(contact: InviteContact, code: string, serverKek: string): string {
  const plaintext = JSON.stringify({ name: contact.name, phone: contact.phone })
  return bytesToHex(serverEncrypt(utf8ToBytes(plaintext), LABEL_INVITE_CONTACT_SEAL, hexToBytes(serverKek), code))
}

/** Open details sealed by sealInviteContact. Throws on a wrong key, wrong invite, tampered or malformed value. */
export function openInviteContact(sealed: string, code: string, serverKek: string): InviteContact {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(serverDecrypt(hexToBytes(sealed), LABEL_INVITE_CONTACT_SEAL, hexToBytes(serverKek), code)))
  if (
    typeof parsed !== 'object' || parsed === null
    || typeof (parsed as Record<string, unknown>).name !== 'string'
    || typeof (parsed as Record<string, unknown>).phone !== 'string'
  ) {
    throw new Error('Sealed invite contact is not { name, phone }')
  }
  const { name, phone } = parsed as InviteContact
  return { name, phone }
}

/** Seal a device's name for the `devices` row: SERVER_KEK, its own label, bound to the device id (#2181). */
export function sealDeviceName(name: string, deviceId: string, serverKek: string): string {
  return bytesToHex(serverEncrypt(utf8ToBytes(name), LABEL_DEVICE_NAME_SEAL, hexToBytes(serverKek), deviceId))
}

/** Open a name sealed by sealDeviceName. Throws on a wrong key, wrong device, or tampered value. */
export function openDeviceName(sealed: string, deviceId: string, serverKek: string): string {
  return new TextDecoder().decode(serverDecrypt(hexToBytes(sealed), LABEL_DEVICE_NAME_SEAL, hexToBytes(serverKek), deviceId))
}

// --- Stored Call Recording ---

/**
 * Seal a call recording for the server's own object storage (#2309). The
 * provider's copy is deleted once this copy exists, so this is the only copy:
 * SERVER_KEK under its own label, bound to the hub and call, so a blob copied
 * onto another call's key fails to open rather than playing the wrong audio.
 */
export function sealCallRecording(audio: Uint8Array, hubId: string, callId: string, serverKek: string): Uint8Array {
  return serverEncrypt(audio, LABEL_CALL_RECORDING_SEAL, hexToBytes(serverKek), `${hubId}:${callId}`)
}

/** Open a recording sealed by sealCallRecording. Throws on a wrong key, wrong hub or call, or tampered blob. */
export function openCallRecording(sealed: Uint8Array, hubId: string, callId: string, serverKek: string): Uint8Array {
  return serverDecrypt(sealed, LABEL_CALL_RECORDING_SEAL, hexToBytes(serverKek), `${hubId}:${callId}`)
}

// --- Storage Credential Encryption ---

/**
 * Encrypt a storage IAM secret key for at-rest protection.
 * Uses HKDF(SERVER_KEK) → AES-256-GCM via FFI.
 */
export function encryptStorageCredential(secretKey: string, serverKek: string): string {
  const ct = serverEncrypt(utf8ToBytes(secretKey), LABEL_STORAGE_CREDENTIAL_WRAP, hexToBytes(serverKek))
  return bytesToHex(ct)
}

/**
 * Decrypt a storage IAM secret key from at-rest storage.
 */
export function decryptStorageCredential(encrypted: string, serverKek: string): string {
  const ct = hexToBytes(encrypted)
  return new TextDecoder().decode(serverDecrypt(ct, LABEL_STORAGE_CREDENTIAL_WRAP, hexToBytes(serverKek)))
}

// --- Audit Entry Hashing ---

/**
 * Deterministic JSON serialization with sorted keys.
 */
export function stableJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      return Object.fromEntries(
        Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      )
    }
    return val
  })
}

/**
 * Compute SHA-256 hash of an audit entry's core content for chain linking.
 */
export function hashAuditEntry(entry: {
  id: string
  action: string
  actorPubkey: string
  details: Record<string, unknown>
  createdAt: string
  previousEntryHash?: string
}): string {
  const content = `${entry.id}:${entry.action}:${entry.actorPubkey}:${entry.createdAt}:${stableJsonStringify(entry.details ?? {})}:${entry.previousEntryHash || ''}`
  return bytesToHex(sha256(utf8ToBytes(content)))
}
