import {
  contentSeal,
  shapeSeal,
  type Shape,
  serverSeal,
  serverOpen,
  auditDetailsSeal,
  auditDetailsOpen,
  type ServerSealPurpose,
  hmacSha256,
  sha256,
  randomBytes,
  banDigestEvaluate,
  banDigestBlindEvaluate,
} from '@llamenos/crypto/ffi'
import { hexToBytes, bytesToHex, utf8ToBytes } from '@shared/encoding'
import { HMAC_PHONE_PREFIX, HMAC_ERASED_ACTOR_PREFIX, HMAC_SERVER_SECRET_CHECK_PREFIX, LABEL_BAN_KEY_FINGERPRINT } from '@shared/crypto-labels'
import type { RecipientEnvelope } from '@shared/types'
import { assertNeverScope, hubScope, PLATFORM_SCOPE, type OwnerScope } from '@shared/owner-scope'
import { secretToKey } from './ip-hash'

// getClientIp lives in ./client-ip — it has no crypto/FFI dependency and
// needs to stay importable from contexts (like the rate-limit middleware)
// that must not pull in `bun:ffi` via this module. Re-exported here so
// existing `import { getClientIp } from '../lib/crypto'` call sites keep
// working unchanged.
export { getClientIp } from './client-ip'
// hashIP lives in ./ip-hash for the same reason.
export { hashIP } from './ip-hash'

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
 * The key-derivation suffix of a scope's ban key. A hub's suffix is its hub id. The
 * platform's is `:platform`, which hubIdSchema refuses, so no hub shares its key (#4141).
 * M2's organization scope needs such a suffix too (e.g. `org:<id>`), and must be added here.
 */
function banKeyScope(scope: OwnerScope): string {
  switch (scope.kind) {
    case 'hub':
      return scope.hubId
    case 'platform':
      return ':platform'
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

/** The server secrets a database records a fingerprint of. BAN_HASH_KEY has its own, above. */
export const CHECKED_SERVER_SECRETS = ['HMAC_SECRET', 'SERVER_SECRET', 'SERVER_KEK', 'MESSAGING_HASH_KEY'] as const
export type CheckedServerSecret = (typeof CHECKED_SERVER_SECRETS)[number]

/**
 * A fingerprint of a server secret, recorded beside the data made under it (#2176):
 * HMAC-SHA256(secret, HMAC_SERVER_SECRET_CHECK_PREFIX || name). The secret is 32 random bytes,
 * so this says nothing about it; the name keeps two secrets' fingerprints unrelated.
 */
export function serverSecretFingerprint(name: CheckedServerSecret, secretHex: string): string {
  return bytesToHex(hmacSha256(hexToBytes(secretHex), utf8ToBytes(`${HMAC_SERVER_SECRET_CHECK_PREFIX}${name}`)))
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

// Server-readable values (credentials, push endpoints, contact identifiers) are
// sealed by the crate's server seal under SERVER_KEK or SERVER_SECRET. The crate
// owns the label, the key derivation and the AAD; a caller names a closed
// purpose and the id of the record the value belongs to (required), so a
// ciphertext copied onto another record's row fails to open.

/** Seal a UTF-8 string and hex-encode it. */
function sealText(purpose: ServerSealPurpose, recordId: string, text: string, serverKek: string): string {
  return bytesToHex(serverSeal(purpose, recordId, hexToBytes(serverKek), utf8ToBytes(text)))
}

/** Open a value sealed by {@link sealText}. */
function openText(purpose: ServerSealPurpose, recordId: string, sealedHex: string, serverKek: string): string {
  return new TextDecoder().decode(serverOpen(purpose, recordId, hexToBytes(serverKek), hexToBytes(sealedHex)))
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
//   details  : the crate's audit-details seal, bound to the user and the entry,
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
  return auditDetailsSeal(auditKey, userPubkey, entryId, utf8ToBytes(detailsJson))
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
  return new TextDecoder().decode(auditDetailsOpen(auditKey, userPubkey, entryId, encrypted))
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
  return bytesToHex(serverSeal('audit-user-key', userPubkey, serverSecret, auditKey))
}

/** Open a key sealed by sealAuditKeyForServer. Throws on a wrong secret, wrong user, or tampered row. */
export function openServerSealedAuditKey(encryptedKey: string, userPubkey: string, serverSecret: Uint8Array): Uint8Array {
  return serverOpen('audit-user-key', userPubkey, serverSecret, hexToBytes(encryptedKey))
}


// --- Contact Identifier Encryption ---
//
// Server-readable data (a reply address the server must be able to use later,
// a storage IAM secret) is sealed under SERVER_KEK, never under HMAC_SECRET:
// HMAC_SECRET is only a hashing key, so rotating or leaking it must not touch
// anything the server has to decrypt (#2171, D6).
//
// Every contact identifier is bound to the row it sits on, under the purpose of
// the table that holds it: a value copied onto another conversation's or
// subscriber's row, or into the other table, fails to open (#3620). Rows sealed
// before #3620 carried no record binding and do not open. There is no real data
// before M2 (#3263), so this is a format change without a migration.

/** The prefix a sealed contact identifier is stored with; a value without it was never sealed. */
export const SEALED_IDENTIFIER_PREFIX = 'enc:'

function sealIdentifier(purpose: ServerSealPurpose, recordId: string, identifier: string, serverKek: string): string {
  return SEALED_IDENTIFIER_PREFIX + sealText(purpose, recordId, identifier, serverKek)
}

function openIdentifier(purpose: ServerSealPurpose, recordId: string, stored: string, serverKek: string): string {
  if (!stored.startsWith(SEALED_IDENTIFIER_PREFIX)) {
    throw new Error('Contact identifier is not sealed (missing "enc:" prefix)')
  }
  return openText(purpose, recordId, stored.slice(SEALED_IDENTIFIER_PREFIX.length), serverKek)
}

/** Seal a conversation's sender identifier, bound to the conversation. Stored with an "enc:" prefix. */
export function sealConversationContact(identifier: string, conversationId: string, serverKek: string): string {
  return sealIdentifier('conversation-contact', conversationId, identifier, serverKek)
}

/** Open a value sealed by sealConversationContact. Throws on a value without the "enc:" prefix, a wrong key or conversation, or a tampered value. */
export function openConversationContact(stored: string, conversationId: string, serverKek: string): string {
  return openIdentifier('conversation-contact', conversationId, stored, serverKek)
}

/** Seal a blast subscriber's identifier, bound to the subscriber row. Stored with an "enc:" prefix. */
export function sealBlastSubscriber(identifier: string, subscriberId: string, serverKek: string): string {
  return sealIdentifier('blast-subscriber', subscriberId, identifier, serverKek)
}

/** Open a value sealed by sealBlastSubscriber. Throws on a value without the "enc:" prefix, a wrong key or subscriber, or a tampered value. */
export function openBlastSubscriber(stored: string, subscriberId: string, serverKek: string): string {
  return openIdentifier('blast-subscriber', subscriberId, stored, serverKek)
}

// --- Live-Call Caller Number ---

/**
 * Seal a live caller's number for the life of one call. SERVER_KEK, under its own
 * label and bound to the call id: a value copied onto another call's row fails to
 * open, and the key is not the one that opens contact identifiers.
 */
export function sealCallerNumber(phone: string, callId: string, serverKek: string): string {
  return sealText('caller-number', callId, phone, serverKek)
}

/** Open a number sealed by sealCallerNumber. Throws on a wrong key, wrong call, or tampered value. */
export function openCallerNumber(sealed: string, callId: string, serverKek: string): string {
  return openText('caller-number', callId, sealed, serverKek)
}

// --- Volunteer Phone and Device Push Tokens (#2181, D3) ---

/**
 * Seal a volunteer's personal phone number for the `users` row. The server must
 * read it to dial the PSTN ring leg, so it is sealed to the server (SERVER_KEK,
 * its own label) rather than to a reader, and bound to the user's pubkey: a value
 * copied onto another user's row fails to open.
 */
export function sealUserPhone(phone: string, userPubkey: string, serverKek: string): string {
  return sealText('user-phone', userPubkey, phone, serverKek)
}

/** Open a number sealed by sealUserPhone. Throws on a wrong key, wrong user, or tampered value. */
export function openUserPhone(sealed: string, userPubkey: string, serverKek: string): string {
  return openText('user-phone', userPubkey, sealed, serverKek)
}

/**
 * Seal a device's push or VoIP token (an FCM/APNs registration token, or a
 * UnifiedPush endpoint URL) for the `devices` row: SERVER_KEK, its own label,
 * bound to the device id. Both token columns share the label and the id, so a
 * token copied onto another device's row fails to open.
 */
export function sealPushToken(token: string, deviceId: string, serverKek: string): string {
  return sealText('device-push-token', deviceId, token, serverKek)
}

/** Open a token sealed by sealPushToken. Throws on a wrong key, wrong device, or tampered value. */
export function openPushToken(sealed: string, deviceId: string, serverKek: string): string {
  return openText('device-push-token', deviceId, sealed, serverKek)
}

/**
 * Seal a volunteer's display name for the `users` row: SERVER_KEK, its own label,
 * bound to the user's pubkey (#2181). The server never needs the name, so this is
 * at-rest protection only — the API still opens it for the clients that show it.
 * The end state is a name sealed to the hub's admin readers (D3/A11).
 */
export function sealUserName(name: string, userPubkey: string, serverKek: string): string {
  return sealText('user-name', userPubkey, name, serverKek)
}

/** Open a name sealed by sealUserName. Throws on a wrong key, wrong user, or tampered value. */
export function openUserName(sealed: string, userPubkey: string, serverKek: string): string {
  return openText('user-name', userPubkey, sealed, serverKek)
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
  return sealText('invite-contact', code, plaintext, serverKek)
}

/** Open details sealed by sealInviteContact. Throws on a wrong key, wrong invite, tampered or malformed value. */
export function openInviteContact(sealed: string, code: string, serverKek: string): InviteContact {
  const parsed: unknown = JSON.parse(openText('invite-contact', code, sealed, serverKek))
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
  return sealText('device-name', deviceId, name, serverKek)
}

/** Open a name sealed by sealDeviceName. Throws on a wrong key, wrong device, or tampered value. */
export function openDeviceName(sealed: string, deviceId: string, serverKek: string): string {
  return openText('device-name', deviceId, sealed, serverKek)
}

// --- Stored Call Recording ---

/**
 * Seal a call recording for the server's own object storage (#2309). The
 * provider's copy is deleted once this copy exists, so this is the only copy:
 * SERVER_KEK under its own label, bound to the hub and call, so a blob copied
 * onto another call's key fails to open rather than playing the wrong audio.
 */
export function sealCallRecording(audio: Uint8Array, hubId: string, callId: string, serverKek: string): Uint8Array {
  return serverSeal('call-recording', `${hubId}:${callId}`, hexToBytes(serverKek), audio)
}

/** Open a recording sealed by sealCallRecording. Throws on a wrong key, wrong hub or call, or tampered blob. */
export function openCallRecording(sealed: Uint8Array, hubId: string, callId: string, serverKek: string): Uint8Array {
  return serverOpen('call-recording', `${hubId}:${callId}`, hexToBytes(serverKek), sealed)
}

// --- Storage Credential Encryption ---

/**
 * Seal a hub's storage IAM secret key for at-rest protection, bound to the hub.
 * Uses the crate's server seal under SERVER_KEK.
 */
export function encryptStorageCredential(secretKey: string, hubId: string, serverKek: string): string {
  return sealText('storage-credential', hubId, secretKey, serverKek)
}

/**
 * Open a hub's storage IAM secret key from at-rest storage. Throws on a wrong
 * key, a different hub, or a tampered value.
 */
export function decryptStorageCredential(encrypted: string, hubId: string, serverKek: string): string {
  return openText('storage-credential', hubId, encrypted, serverKek)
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
