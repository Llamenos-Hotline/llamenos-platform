/**
 * Platform abstraction layer — v3 crypto API (Ed25519 / X25519 / HPKE).
 *
 * In Tauri desktop: all crypto operations route through native Rust via IPC.
 * In browser/test: WASM or JS mock implementations.
 *
 * Device key material (Ed25519 signing seed + X25519 encryption seed) never
 * enters JavaScript — it lives in Rust memory (native process or WASM).
 *
 * This module is the single entry point for all platform-specific behavior.
 * Import from here instead of directly from @tauri-apps/*.
 */

import { HKDF_CONTEXT_DRAFTS, LABEL_OFFLINE_QUEUE } from '@shared/crypto-labels'
import type { Shape } from '@shared/crypto-shapes'
import { bytesToHex, bytesToUtf8, hexToBytes, utf8ToBytes } from '@shared/encoding'
import type { AdminHpkeRecipient } from './admin-recipient'
import type {
  CrateSigchainLink,
  HubChainLink,
  HubChainOps,
  HubInviteIntent,
  LinkIntentRequest,
  SignedHubInvite,
  SignedIntent,
  RecoveryApproval,
  SigchainVerifiedState,
  PukChainRequest,
  UnsignedRecoveryApproval,
} from '@protocol/schemas/hub-chain'
import type { GroupGrant, GroupRef, SealedTier, V2ClientOps, V2OpenTierRequest, V2SealTierRequest } from '@protocol/schemas/sealed'
import type { InitSealedFileBody, SealedFileResponse } from '@protocol/schemas/sealed-files'
import type { KeyEnvelope, PukEnvelopeResponse, RelayEventKey } from '@protocol/schemas'

export type { KeyEnvelope, RelayEventKey, Shape }

// ── Backend detection ────────────────────────────────────────────────

const useTauri = typeof window !== 'undefined' &&
  ('__TAURI_INTERNALS__' in window || !!import.meta.env.PLAYWRIGHT_TEST)

// Eagerly load the Tauri IPC mock in test builds so that
// window[Symbol.for('llamenos_test_invoke')] is available immediately.
if (import.meta.env.PLAYWRIGHT_TEST) {
  import('@tauri-apps/api/core')
}

// ── Tauri IPC wrapper (desktop only) ─────────────────────────────────

/**
 * Every `#[tauri::command]` registered in `apps/desktop/src/lib.rs`'s
 * `generate_handler![...]` list, by exact (snake_case) command name.
 *
 * This is the single TS-side source of truth for the IPC surface. Typing
 * `tauriInvoke`'s `cmd` param against it means a command rename on the Rust
 * side that isn't mirrored here fails typecheck at the call site instead of
 * surfacing as a runtime "Unknown Tauri command" — and the same type is
 * imported by `tests/mocks/tauri-core.ts` to keep its dispatch table
 * exhaustive against this list (missing or stale mock entries fail to
 * compile rather than silently mocking the wrong thing).
 *
 * Keep in sync with `apps/desktop/src/lib.rs`'s `generate_handler![...]`.
 */
export type TauriIpcCommand =
  | 'capture_protection_status'
  | 'device_generate_and_load'
  | 'unlock_with_pin'
  | 'secure_store_get'
  | 'secure_store_set'
  | 'secure_store_delete'
  | 'lock_crypto'
  | 'is_crypto_unlocked'
  | 'get_device_pubkeys'
  | 'create_auth_token_from_state'
  | 'create_nonceless_auth_token_from_state'
  | 'sign_ws_challenge_from_state'
  | 'ed25519_verify'
  | 'shape_seal'
  | 'shape_open_from_state'
  | 'shape_content_aad'
  | 'seal_case_from_state'
  | 'open_case_from_state'
  | 'seal_ban_reason_from_state'
  | 'open_ban_reason_from_state'
  | 'puk_create_from_state'
  | 'puk_rotate_from_state'
  | 'puk_unwrap_seed_from_state'
  | 'puk_owed_envelope_from_state'
  | 'puk_check_envelope_from_state'
  | 'sigchain_create_link_from_state'
  | 'sigchain_verify'
  | 'sigchain_verify_users'
  | 'user_init_payload_from_state'
  | 'sigchain_verify_link'
  | 'hub_chain_call'
  | 'hub_chain_sign_from_state'
  | 'v2_call'
  | 'v2_seal_tier'
  | 'v2_open_tier'
  | 'file_upload_begin'
  | 'file_upload_next'
  | 'file_upload_seal_next'
  | 'file_upload_finish'
  | 'file_download_begin'
  | 'file_download_open_next'
  | 'file_download_open_at'
  | 'file_download_finish'
  | 'file_verify_begin'
  | 'file_verify_feed'
  | 'file_verify_finish'
  | 'file_session_close'
  | 'recovery_approval_sign_from_state'
  | 'hub_invite_sign_from_state'
  | 'sframe_derive_key'
  | 'set_server_event_keys'
  | 'open_server_event'
  | 'seal_device_local_from_state'
  | 'open_device_local_from_state'
  | 'derive_sas'
  | 'member_key_fingerprint'
  | 'shamir_commit'
  | 'shamir_verify'
  | 'ban_digest_blind'
  | 'ban_digest_finalize'
  | 'recovery_group_create'
  | 'recovery_share_contribute_from_state'
  | 'recovery_share_liveness_proof_from_state'
  | 'recovery_group_reconstruct_from_shares'
  | 'recovery_group_load_puk_seed'
  | 'device_import_and_load'
  | 'generate_backup_from_state'
  | 'generate_recovery_key'
  | 'save_backup_file'
  | 'clipboard_copy_sensitive'
  | 'backup_verify_credential'
  | 'restore_backup_and_load'
  | 'wipe_keys'
  | 'wipe_device'
  | 'provision_create_session'
  | 'provision_compute_sas'
  | 'provision_decrypt_and_import'
  | 'api_config_get'
  | 'api_config_set'
  | 'api_config_request_clear'
  | 'api_config_clear'
  | 'net_fetch'
  | 'net_probe_health'
  | 'net_ws_connect'
  | 'net_ws_send'
  | 'net_ws_close'
  | 'take_pending_invite'
  | 'voice_sync_registrations'
  | 'voice_unregister_all'
  | 'voice_answer'
  | 'voice_decline'
  | 'voice_hangup'
  | 'voice_set_muted'
  | 'voice_list_audio_devices'
  | 'voice_select_audio_device'

// Resolved once per webview and kept: every command this module sends goes to
// the same IPC bridge. Loaded lazily so nothing pulls in @tauri-apps until the
// first call.
let tauriCore: Promise<typeof import('@tauri-apps/api/core')> | null = null

async function tauriInvoke<T>(cmd: TauriIpcCommand, args?: Record<string, unknown>): Promise<T> {
  tauriCore ??= import('@tauri-apps/api/core')
  const { invoke } = await tauriCore
  return invoke<T>(cmd, args)
}

// ── Crypto types (v3) ───────────────────────────────────────────────

/** Device key state — public info only, no secrets. */
export interface DeviceKeyState {
  deviceId: string
  signingPubkeyHex: string      // Ed25519 (64 hex chars)
  encryptionPubkeyHex: string   // X25519 (64 hex chars) — format-1 data, until the v2 cutover
  /**
   * X-Wing (2432 hex chars) — the device's crypto_format 2 key (wire spec D16),
   * created once with the device, named in its `user_init` or `device_add`, and
   * never redrawn.
   */
  kemPubkeyHex: string
}

/** PIN-encrypted device key blob for persistent storage. */
export interface EncryptedDeviceKeys {
  salt: string
  iterations: number
  nonce: string
  ciphertext: string
  state: DeviceKeyState
}

/** Ed25519 auth token. */
export interface AuthToken {
  pubkey: string     // Ed25519 (64 hex chars)
  timestamp: number  // Unix timestamp ms
  token: string      // Ed25519 signature (128 hex chars)
}

/** PUK state — per-user key public info. */
export interface PukState {
  generation: number
  signPubkeyHex: string  // Ed25519 (64 hex chars)
  dhPubkeyHex: string    // X25519 (64 hex chars)
}

/**
 * PUK creation result. Seed stays in Rust CryptoState — never exposed to JS.
 * `envelope` is the seed sealed to this device as the crate's `puk-seed` shape,
 * bound to `deviceId`: the ID the user's chain names for this device's keys
 * (packages/crypto puk.rs `PukAddress`), which is where the envelope is stored.
 * On a device restored from a backup it is not the local device ID (#4036).
 */
export interface PukCreateResult {
  pukState: PukState
  envelope: KeyEnvelope
  deviceId: string
}

/**
 * The PUK envelope this device is owed under its chain's current `puk_epoch`
 * claim (packages/crypto puk.rs `OwedPukEnvelope`): fetched at `deviceId`.
 */
export interface OwedPukEnvelope {
  deviceId: string
  generation: number
}

/** PUK rotation result. */
export interface PukRotateResult {
  state: PukState
  deviceEnvelopes: Array<{ deviceId: string; envelope: KeyEnvelope }>
  clkrChainLinkHex: string
}

/** Sigchain link — append-only identity log entry (packages/crypto `SigchainLink`). */
export type SigchainLink = CrateSigchainLink
/** An active device's X-Wing key, as its `user_init` / `device_add` link names it. */
export type ActiveDeviceKey = SigchainVerifiedState['activeDeviceKeys'][number]
export type { SigchainVerifiedState }

// ── Device key management ───────────────────────────────────────────

/**
 * Generate a new device keypair, encrypt with PIN, and load into CryptoState.
 * Returns the encrypted key blob — secrets NEVER enter JS.
 */
export async function deviceGenerateAndLoad(
  pin: string,
  deviceId: string,
): Promise<EncryptedDeviceKeys> {
  if (useTauri) {
    return tauriInvoke<EncryptedDeviceKeys>('device_generate_and_load', { pin, deviceId })
  }
  throw new Error('WASM device key generation not yet implemented')
}

/**
 * Import a known Ed25519 signing seed as device keys.
 * Encryption seed is derived via HKDF from the signing seed.
 * Used in tests to import known key material.
 */
export async function deviceImportAndLoad(
  signingSecretHex: string,
  pin: string,
  deviceId: string,
): Promise<EncryptedDeviceKeys> {
  if (useTauri) {
    return tauriInvoke<EncryptedDeviceKeys>('device_import_and_load', { signingSecretHex, pin, deviceId })
  }
  throw new Error('WASM device import not yet implemented')
}

/**
 * Decrypt the stored device keys with the passphrase and load them into
 * CryptoState. Rust reads the encrypted blob from the vault itself — the
 * webview never supplies the key it is unlocking.
 * Returns only the device state (public keys) — secrets NEVER leave Rust.
 * Throws on lockout or key wipe. Returns null only for a wrong passphrase.
 */
export async function unlockWithPin(pin: string): Promise<DeviceKeyState | null> {
  if (useTauri) {
    try {
      return await tauriInvoke<DeviceKeyState>('unlock_with_pin', { pin })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Rust counted the tenth failure and deleted the vault (the device-key
      // file and the lockout record) before answering; nothing is left for the
      // webview to clear.
      if (msg.includes('Keys wiped') || msg.includes('Locked out')) {
        throw new Error(msg)
      }
      return null
    }
  }
  throw new Error('WASM unlock not yet implemented')
}

/** Lock the crypto state — zeroizes device secrets. */
export async function lockCrypto(): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('lock_crypto')
    return
  }
  throw new Error('WASM lock not yet implemented')
}

/** Check if the crypto state is unlocked. */
export async function isCryptoUnlocked(): Promise<boolean> {
  if (useTauri) {
    return tauriInvoke<boolean>('is_crypto_unlocked')
  }
  return false
}

/** Get the device public keys from CryptoState. */
export async function getDevicePubkeys(): Promise<DeviceKeyState | null> {
  if (useTauri) {
    try {
      return await tauriInvoke<DeviceKeyState>('get_device_pubkeys')
    } catch {
      return null
    }
  }
  return null
}

// ── Auth tokens (Ed25519) ───────────────────────────────────────────

/**
 * Create an Ed25519 auth token using the device signing key in CryptoState.
 *
 * Rust generates the nonce and signs it into the message, so the returned JSON
 * carries a `nonce` field that MUST be forwarded to the server alongside
 * `timestamp` and `token` — dropping it means verifying a message that was
 * never signed, which is a hard 401 (#1389). There is no nonce parameter:
 * callers cannot supply one, and cannot ask for it to be left out.
 */
export async function createAuthToken(
  timestamp: number,
  method: string,
  path: string,
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('create_auth_token_from_state', {
      timestamp,
      method,
      path,
    })
  }
  throw new Error('WASM auth token not yet implemented')
}

/**
 * Create an Ed25519 auth token with NO nonce.
 *
 * Only for routes whose wire schema has no `nonce` field — today just
 * `POST /api/invites/redeem`. The message is signed under a separate
 * domain-separation label (`LABEL_DEVICE_AUTH_NO_NONCE`) that the server
 * accepts on that route alone, so the token is useless elsewhere. Use
 * `createAuthToken` for everything else.
 */
export async function createNoncelessAuthToken(
  timestamp: number,
  method: string,
  path: string,
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('create_nonceless_auth_token_from_state', {
      timestamp,
      method,
      path,
    })
  }
  throw new Error('WASM auth token not yet implemented')
}

// ── Ed25519 signing/verification ────────────────────────────────────

/**
 * Sign the relay WebSocket auth challenge with the device's Ed25519 key.
 *
 * Purpose-bound: Rust builds the signed message (`LABEL_WS_CHALLENGE:pubkey:nonce:ts`)
 * itself, so the webview cannot get the device key to sign anything else. There is
 * deliberately no generic "sign these bytes" wrapper — it would be the key, exported.
 */
export async function signWsChallenge(nonce: string, ts: number): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('sign_ws_challenge_from_state', { nonce, ts })
  }
  throw new Error('WASM ws challenge sign not yet implemented')
}

/** Verify an Ed25519 signature (stateless — no secrets needed). */
export async function ed25519Verify(
  messageHex: string,
  signatureHex: string,
  pubkeyHex: string,
): Promise<boolean> {
  if (useTauri) {
    try {
      return await tauriInvoke<boolean>('ed25519_verify', {
        messageHex,
        signatureHex,
        pubkeyHex,
      })
    } catch {
      return false
    }
  }
  return false
}

// ── HPKE envelopes, by shape (spec D1) ──────────────────────────────
//
// The webview names a SHAPE — a closed enum (`@shared/crypto-shapes`) — and
// never a label, a `labelId` or an AAD: Rust maps the shape to all three
// (`packages/crypto/src/shape.rs`). Envelopes are `{enc, ct}`, lowercase hex.

/**
 * Seal `plaintextHex` as `shape` to a recipient's X25519 pubkey (stateless).
 * `aadFields` are the per-record values the shape binds (most shapes bind none).
 */
export async function shapeSeal(
  shape: Shape,
  recipientPubkeyHex: string,
  plaintextHex: string,
  aadFields: readonly string[] = [],
): Promise<KeyEnvelope> {
  if (useTauri) {
    return tauriInvoke<KeyEnvelope>('shape_seal', {
      shape,
      recipientPubkeyHex,
      aadFields,
      plaintextHex,
    })
  }
  throw new Error('shape_seal requires the Tauri runtime')
}

/**
 * Open an envelope of `shape` with the device's X25519 key from CryptoState and
 * return the plaintext (hex). Rust opens only the per-item content-key and
 * platform-role shapes for the webview; the hub key, PUK seed and recovery
 * shares are refused (they have Rust-only commands).
 */
export async function shapeOpenFromState(
  shape: Shape,
  envelope: KeyEnvelope,
  aadFields: readonly string[] = [],
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('shape_open_from_state', { shape, aadFields, envelope: { enc: envelope.enc, ct: envelope.ct } })
  }
  throw new Error('shape_open_from_state requires the Tauri runtime')
}

const contentAadCache = new Map<Shape, Promise<string>>()

/**
 * The content-layer AAD of `shape` (hex), from Rust. The webview runs AES-GCM
 * over item bytes with WebCrypto (#3003) and takes the AAD from here; it never
 * builds one. Cached: it is a constant per shape.
 */
export function shapeContentAadHex(shape: Shape): Promise<string> {
  let aad = contentAadCache.get(shape)
  if (!aad) {
    if (!useTauri) throw new Error('shape_content_aad requires the Tauri runtime')
    aad = tauriInvoke<string>('shape_content_aad', { shape })
    contentAadCache.set(shape, aad)
    aad.catch(() => contentAadCache.delete(shape))
  }
  return aad
}

// ── PUK (Per-User Key) ─────────────────────────────────────────────
//
// The PUK seed never enters JavaScript (#4041): create and open load it into
// Rust CryptoState, rotate takes it from there. Every call takes a
// `PukChainRequest` — the user chain as served and `heldHead`, the head this
// device persisted (`user-identity.ts` `pukChainRequest`) — and Rust refuses a
// served chain that does not extend it (`puk_head_not_extended`, #4042).

/**
 * Create the initial PUK (generation 1), sealed to this device's X25519 key at
 * the address its user's chain (`chain`, verified in Rust) names for its keys.
 */
export async function pukCreateFromState(chain: PukChainRequest): Promise<PukCreateResult> {
  if (useTauri) {
    return tauriInvoke<PukCreateResult>('puk_create_from_state', { chain })
  }
  throw new Error('WASM puk create not yet implemented')
}

/**
 * Rotate the PUK to a new generation using the seed stored in CryptoState,
 * sealed to every active device of the user chain `chain` at the address that
 * chain names for it. Rust picks the recipients from the verified chain — the
 * webview never names them — and refuses unless this device is an active
 * device of that chain.
 */
export async function pukRotateFromState(oldGen: number, chain: PukChainRequest): Promise<PukRotateResult> {
  if (useTauri) {
    return tauriInvoke<PukRotateResult>('puk_rotate_from_state', { oldGen, chain })
  }
  throw new Error('WASM puk rotate not yet implemented')
}

/**
 * Unwrap a PUK seed from an HPKE envelope and store it in CryptoState: it goes
 * from HPKE decryption straight to state.
 */
export async function pukUnwrapSeedFromState(envelope: KeyEnvelope, chain: PukChainRequest): Promise<void> {
  if (useTauri) {
    // The puk-seed shape binds the ID the user's chain names for this device;
    // Rust verifies `chain` and reads it from there, never the local id (#4036).
    await tauriInvoke<void>('puk_unwrap_seed_from_state', { envelope: { enc: envelope.enc, ct: envelope.ct }, chain })
    return
  }
  throw new Error('WASM puk unwrap seed not yet implemented')
}

/**
 * The PUK envelope this device is owed under the current `puk_epoch` claim of
 * its chain, or `null` when it is owed none (no claim yet, or a claim sealed
 * before the chain added this device). Rust resolves the address from the
 * verified chain (`hub_chain::owed_puk_envelope_in`).
 */
export async function pukOwedEnvelopeFromState(chain: PukChainRequest): Promise<OwedPukEnvelope | null> {
  return tauriInvoke<OwedPukEnvelope | null>('puk_owed_envelope_from_state', { chain })
}

/**
 * The device's own check of the PUK envelope it is served (#4086): `served`
 * (`null` when the server has none for this device) must open with this
 * device's key to the keys the chain's current `puk_epoch` claims. Rust opens
 * it and drops the seed: nothing is stored, nothing returned but the envelope
 * it checked (`null` when none is owed). A mismatch rejects with a message
 * starting `puk_envelope_mismatch`.
 */
export async function pukCheckEnvelopeFromState(
  chain: PukChainRequest,
  served: PukEnvelopeResponse | null,
): Promise<OwedPukEnvelope | null> {
  return tauriInvoke<OwedPukEnvelope | null>('puk_check_envelope_from_state', { chain, served })
}

// ── Sigchain ────────────────────────────────────────────────────────

/** Sign a new sigchain link using the device's Ed25519 key from CryptoState. */
export async function sigchainCreateLinkFromState(
  id: string,
  seq: number,
  prevHash: string | null,
  timestamp: string,
  payloadJson: string,
): Promise<SigchainLink> {
  if (useTauri) {
    return tauriInvoke<SigchainLink>('sigchain_create_link_from_state', {
      id,
      seq,
      prevHash,
      timestamp,
      payloadJson,
    })
  }
  throw new Error('WASM sigchain create link not yet implemented')
}

/** Verify a sigchain (stateless). */
export async function sigchainVerify(
  links: SigchainLink[],
): Promise<SigchainVerifiedState> {
  if (useTauri) {
    return tauriInvoke<SigchainVerifiedState>('sigchain_verify', {
      linksJson: JSON.stringify(links),
    })
  }
  throw new Error('WASM sigchain verify not yet implemented')
}

/**
 * This device's genesis `user_init` payload JSON (spec 2026-11-25 §5 as revised
 * 2026-11-26): its Ed25519, X25519 and X-Wing keys, `format: 2` and the
 * possession signature, made in Rust. Sign the link carrying it with
 * `sigchainCreateLinkFromState`.
 */
export async function userInitPayloadFromState(): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('user_init_payload_from_state')
  }
  throw new Error('WASM user_init payload not yet implemented')
}

/** Verify several users' chains together, refusing cross-user key reuse (stateless). */
export async function sigchainVerifyUsers(chains: SigchainLink[][]): Promise<SigchainVerifiedState[]> {
  if (useTauri) {
    return tauriInvoke<SigchainVerifiedState[]>('sigchain_verify_users', { chainsJson: JSON.stringify(chains) })
  }
  throw new Error('WASM sigchain verify not yet implemented')
}

// ── Hub authority chain (#2963; wire spec §5) ───────────────────────

/**
 * One stateless hub-chain operation in Rust (`hub_chain::call`). The webview
 * verifies every hub chain it is served through this and never canonicalises,
 * hashes or checks a link itself. A refusal rejects with an Error whose message
 * starts with the crate's closed rejection code (`chain_fork: …`).
 */
export async function hubChainCall<Op extends keyof HubChainOps>(
  op: Op,
  request: HubChainOps[Op]['request'],
): Promise<HubChainOps[Op]['answer']> {
  const answer = await tauriInvoke<string>('hub_chain_call', { requestJson: JSON.stringify({ op, ...request }) })
  return JSON.parse(answer) as HubChainOps[Op]['answer']
}

/**
 * Build and sign one hub-chain link from an intent with this device's key,
 * held in Rust. The crate derives every signed field; the answer is the link
 * and the head it makes (#3133).
 */
export async function hubChainSign(request: LinkIntentRequest): Promise<SignedIntent> {
  const signed = await tauriInvoke<string>('hub_chain_sign_from_state', { requestJson: JSON.stringify(request) })
  return JSON.parse(signed) as SignedIntent
}

/**
 * Sign an invite record with this device's key, held in Rust (#3142). The crate
 * hashes the code and builds every signed field; the answer is the record the
 * server stores with the invite.
 */
export async function hubInviteSign(intent: HubInviteIntent): Promise<SignedHubInvite> {
  const signed = await tauriInvoke<string>('hub_invite_sign_from_state', { intentJson: JSON.stringify(intent) })
  return JSON.parse(signed) as SignedHubInvite
}

// ── Format 2: group keys, sealed documents, thread keys (#2961) ──────

/**
 * One format-2 operation on this device's keyring in Rust (`group_keys::call`):
 * load and verify a hub's chain, adopt grants, seal and open tiers, rotate
 * groups, make pending grants, mint and adopt thread keys. Epoch and thread
 * secrets never enter the webview. A refusal rejects with an Error whose
 * message starts with the crate's closed rejection code (`grant_pk_mismatch: …`).
 */
export async function v2Call<Op extends keyof V2ClientOps>(
  user: string,
  op: Op,
  request: V2ClientOps[Op]['request'],
): Promise<V2ClientOps[Op]['answer']> {
  const answer = await tauriInvoke<string>('v2_call', { user, requestJson: JSON.stringify({ op, ...request }) })
  return JSON.parse(answer) as V2ClientOps[Op]['answer']
}

/**
 * Seal one tier of a document with this device's keyring (`v2_seal_tier`). The
 * record content crosses as bytes, never hex inside the JSON (#3247).
 */
export async function v2SealTier(request: V2SealTierRequest, plaintext: Uint8Array): Promise<SealedTier> {
  const answer = await tauriInvoke<string>('v2_seal_tier', { requestJson: JSON.stringify(request), plaintext: Array.from(plaintext) })
  return JSON.parse(answer) as SealedTier
}

/** Open one tier of a document with this device's keyring (`v2_open_tier`): the record content, as bytes. */
export async function v2OpenTier(request: V2OpenTierRequest): Promise<Uint8Array> {
  return Uint8Array.from(await tauriInvoke<number[]>('v2_open_tier', { requestJson: JSON.stringify(request) }))
}

// ── v2 files: streaming through a Rust-side session (#3245) ──────────
//
// A file is never held whole here, and nothing here composes a key, nonce, AAD,
// summary or signature message: Rust owns a session per file (named by a
// handle) and the webview moves one segment of bytes at a time. Segment bytes
// cross as raw IPC bodies; the handle and index ride in headers.

/** The sealed metadata of a file (the `summary` tier). */
export interface FileSummary {
  name: string
  mime: string
  plaintext_size: number
  /** SHA-256 of the plaintext, lowercase hex. */
  plaintext_sha256: string
  segment_size: number
  segments: number
  /** The uploader's device signing key, lowercase hex. */
  uploader_device: string
  caption?: string
}

export interface FileLayout {
  plaintextSize: number
  paddedSize: number
  segments: number
}

export interface FileUploadRequest {
  hub: string
  /** 16 random bytes, lowercase hex. */
  fileId: string
  name: string
  mime: string
  caption?: string
  plaintextSize: number
  /** SHA-256 of the whole source, lowercase hex: the first pass over it. */
  plaintextSha256: string
  /** The parent's declared reader groups (F1). */
  groups: GroupRef[]
}

/** `POST /hubs/:hubId/files`, but for `parent`, which the caller owns. */
export type FileUploadInit = Omit<InitSealedFileBody, 'parent'>

/** One of the five steps of evidence verification (files spec §5), in order. */
export type FileVerifyStepName = 'download' | 'merkle_root' | 'signature' | 'aead' | 'plaintext_hash'

export interface FileVerifyReport {
  /** `true` only when every step passes; a server-sealed file is never "verified". */
  verified: boolean
  /** The first step that failed, in the order of §5. */
  failedStep: FileVerifyStepName | null
  steps: Array<{ step: FileVerifyStepName; status: 'pass' | 'fail' | 'skipped'; code?: string }>
  uploaderKind: 'device' | 'server'
  /** The device key the signature was checked against. Whether it was an active device of the uploader's chain when it signed is a sigchain question this report does not answer. */
  uploaderDevice: string
}

async function tauriInvokeRaw<T>(cmd: TauriIpcCommand, body: Uint8Array, headers: Record<string, string>): Promise<T> {
  tauriCore ??= import('@tauri-apps/api/core')
  const { invoke } = await tauriCore
  return invoke<T>(cmd, body, { headers })
}

/** Start an upload session: mints the file and answers the init body. The content key never leaves Rust. */
export async function fileUploadBegin(request: FileUploadRequest): Promise<{ handle: string; init: FileUploadInit }> {
  return JSON.parse(await tauriInvoke<string>('file_upload_begin', { requestJson: JSON.stringify(request) }))
}

/** The next segment's index and how many plaintext bytes it takes. */
export async function fileUploadNext(handle: string): Promise<{ index: number; dataLen: number }> {
  return JSON.parse(await tauriInvoke<string>('file_upload_next', { handle }))
}

/** Seal exactly `dataLen` plaintext bytes as the next segment; the answer is the ciphertext to `PUT`. */
export async function fileUploadSealNext(handle: string, plaintext: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await tauriInvokeRaw<ArrayBuffer>('file_upload_seal_next', plaintext, { 'x-file-handle': handle }))
}

/** Sign the finished file: the `…/complete` body. */
export async function fileUploadFinish(handle: string): Promise<{ merkleRoot: string; signature: string }> {
  return JSON.parse(await tauriInvoke<string>('file_upload_finish', { handle }))
}

/** Open a served file (`GET /hubs/:hubId/files/:fileId`, whole). */
export async function fileDownloadBegin(file: SealedFileResponse): Promise<{ handle: string; summary: FileSummary; layout: FileLayout }> {
  return JSON.parse(await tauriInvoke<string>('file_download_begin', { fileJson: JSON.stringify(file) }))
}

/** Open the next segment of an in-order read: the data, without padding. */
export async function fileDownloadOpenNext(handle: string, ciphertext: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await tauriInvokeRaw<ArrayBuffer>('file_download_open_next', ciphertext, { 'x-file-handle': handle }))
}

/** Open segment `index` on its own (a range read). */
export async function fileDownloadOpenAt(handle: string, index: number, ciphertext: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await tauriInvokeRaw<ArrayBuffer>('file_download_open_at', ciphertext, { 'x-file-handle': handle, 'x-file-index': String(index) }))
}

/** End an in-order read: refuses a stream that stopped early or whose plaintext is not the summary's hash. */
export async function fileDownloadFinish(handle: string): Promise<void> {
  await tauriInvoke<void>('file_download_finish', { handle })
}

/** Start verifying a served file as evidence. */
export async function fileVerifyBegin(file: SealedFileResponse): Promise<{ handle: string; summary: FileSummary; layout: FileLayout }> {
  return JSON.parse(await tauriInvoke<string>('file_verify_begin', { fileJson: JSON.stringify(file) }))
}

/** Feed the next stored segment, in order. */
export async function fileVerifyFeed(handle: string, ciphertext: Uint8Array): Promise<void> {
  await tauriInvokeRaw<void>('file_verify_feed', ciphertext, { 'x-file-handle': handle })
}

export async function fileVerifyFinish(handle: string): Promise<FileVerifyReport> {
  return JSON.parse(await tauriInvoke<string>('file_verify_finish', { handle }))
}

/** Drop a session that will not be finished (a cancelled upload, a closed viewer). */
export async function fileSessionClose(handle: string): Promise<void> {
  await tauriInvoke<void>('file_session_close', { handle })
}

/** Sign a recovery approval with this holder device's key, held in Rust (D14). */
export async function recoveryApprovalSign(approval: UnsignedRecoveryApproval): Promise<RecoveryApproval> {
  const signed = await tauriInvoke<string>('recovery_approval_sign_from_state', { approvalJson: JSON.stringify(approval) })
  return JSON.parse(signed) as RecoveryApproval
}

/** Verify a single sigchain link (stateless). */
export async function sigchainVerifyLink(
  link: SigchainLink,
  expectedSignerPubkey: string,
): Promise<boolean> {
  if (useTauri) {
    return tauriInvoke<boolean>('sigchain_verify_link', {
      linkJson: JSON.stringify(link),
      expectedSignerPubkey,
    })
  }
  return false
}

// ── Hub event decryption (H2 hardening) ────────────────────────────

/**
 * Replace the relay-event keys held in Rust CryptoState with the server's list —
 * one per (hub, epoch) for the hubs this user belongs to (`GET /api/auth/me`,
 * #2999). The keys never come back to JavaScript.
 */
export async function setServerEventKeys(keys: readonly RelayEventKey[]): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('set_server_event_keys', { keys })
    return
  }
  throw new Error('set_server_event_keys requires the Tauri runtime')
}

/**
 * Open one relay frame with the key Rust CryptoState holds for its hub and epoch
 * (spec D9). The frame's hub, kind and epoch are bound in its AAD, so a frame
 * moved between hubs or kinds does not open.
 */
export async function openServerEvent(
  hubId: string,
  kind: number,
  epoch: number,
  payloadHex: string,
): Promise<string | null> {
  if (useTauri) {
    try {
      return await tauriInvoke<string>('open_server_event', { hubId, kind, epoch, payloadHex })
    } catch (err) {
      // A frame for an epoch whose key this client no longer holds is routine
      // around rotation; anything else is a defect. Either way it must leave a
      // trace: a silent null here once hid that NO relay event decoded on
      // desktop (#2046), because REST polling papered over every one.
      console.warn(`[relay] event (hub ${hubId}, kind ${kind}, epoch ${epoch}) did not open — ${ipcErrorMessage(err)}`)
      return null
    }
  }
  throw new Error('open_server_event requires the Tauri runtime')
}

// ── SFrame key derivation ───────────────────────────────────────────

/** Derive an SFrame key for a call participant (stateless). */
export async function sframeDeriveKey(
  exporterSecretHex: string,
  callId: string,
  participantIndex: number,
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('sframe_derive_key', {
      exporterSecretHex,
      callId,
      participantIndex,
    })
  }
  throw new Error('WASM sframe derive key not yet implemented')
}

// ── SAS emoji verification ──────────────────────────────────────────

/** SAS derivation result — 7 emoji indices and their display strings. */
export interface SasResult {
  indices: number[]
  emojis: string[]
}

/**
 * Derive 7 SAS emoji indices from two Ed25519 public keys and a random nonce.
 * Both parties compute the same result regardless of argument order (canonical pubkey ordering).
 * Uses HKDF-SHA256 with LABEL_SAS_DERIVE for domain separation.
 */
export async function deriveSas(
  pubkeyAHex: string,
  pubkeyBHex: string,
  nonceHex: string,
): Promise<SasResult> {
  if (useTauri) {
    return tauriInvoke<SasResult>('derive_sas', {
      pubkeyAHex,
      pubkeyBHex,
      nonceHex,
    })
  }
  throw new Error('WASM deriveSas not yet implemented')
}

/**
 * The fingerprint of a member's Ed25519 signing key (#3971): six five-digit groups an
 * admin and the member read to each other before the admin signs the member's role
 * grants. Derived in the crate (`member_fingerprint.rs`), the same on iOS and Android.
 */
export async function memberKeyFingerprint(signingPubkeyHex: string): Promise<string> {
  return tauriInvoke<string>('member_key_fingerprint', { signingPubkeyHex })
}

// ── Key persistence ─────────────────────────────────────────────────

const STORE_KEY = 'llamenos-encrypted-device-keys'

/**
 * The vault for the device key and the chain heads this device has verified.
 *
 * Rust keeps the records as one owner-only (0600) file in the app data
 * directory, written atomically (`apps/desktop/src/vault.rs`). The device key
 * record is the Argon2id passphrase envelope: an attacker holding a copy of the
 * disk faces one production-cost Argon2id run per guess (#3207). Records are
 * JSON; Rust refuses any name outside its short allowlist.
 */
async function getSecureStore() {
  if (useTauri) {
    return {
      async get<T>(key: string): Promise<T | null> {
        return (await tauriInvoke<T | null>('secure_store_get', { name: key })) ?? null
      },
      async set(key: string, value: unknown): Promise<void> {
        await tauriInvoke<void>('secure_store_set', { name: key, value })
      },
      async delete(key: string): Promise<void> {
        await tauriInvoke<void>('secure_store_delete', { name: key })
      },
    }
  }
  // H21: no localStorage fallback — the Tauri vault is required for device key storage.
  // Test builds have __TAURI_INTERNALS__ registered so useTauri is true.
  throw new Error('Secure storage unavailable — the Tauri vault is required for device key storage')
}

/**
 * Persist encrypted device keys to store and unlock.
 * Used during onboarding after device_generate_and_load.
 */
export async function persistAndUnlockDeviceKeys(
  encrypted: EncryptedDeviceKeys,
  pin: string,
): Promise<DeviceKeyState | null> {
  try {
    const store = await getSecureStore()
    // A head recorded for ANOTHER identity is not this one's; a restore or import
    // of the same identity keeps it, so its rollback guard survives.
    const head = await store.get<StoredVerifiedSigchainHead>(SIGCHAIN_HEAD_KEY)
    if (head && head.userPubkey !== encrypted.state.signingPubkeyHex) await store.delete(SIGCHAIN_HEAD_KEY)
    await store.set(STORE_KEY, encrypted)
  } catch (err) {
    // The key was generated, imported or restored into CryptoState before it was
    // stored. A key that could not be stored is refused, not kept live in
    // memory with nothing on disk behind it.
    await lockCrypto().catch(() => undefined)
    throw err
  }
  return unlockWithPin(pin)
}

/**
 * Load encrypted device keys from store and unlock with PIN.
 * Returns null for wrong PIN, throws on lockout/wipe.
 */
export async function unlockStoredKeys(pin: string): Promise<DeviceKeyState | null> {
  if (!(await hasStoredKey())) return null
  return unlockWithPin(pin)
}

const SIGCHAIN_HEAD_KEY = 'llamenos-verified-sigchain-head'

/**
 * The user-sigchain head this device last verified, and the links of that
 * chain from genesis to it (#3729): a server restored from a backup serves a
 * strict prefix of them, and this device re-submits what it lost instead of
 * reading the restore as a rollback.
 */
export interface VerifiedSigchainHead {
  userPubkey: string
  seq: number
  hash: string
  links: SigchainLink[]
}

/**
 * A {@link VerifiedSigchainHead} as the vault may hold it: a record a build
 * before #3729 wrote is `{userPubkey, seq, hash}` alone. It holds no links,
 * and the next verification records them.
 */
export type StoredVerifiedSigchainHead = Omit<VerifiedSigchainHead, 'links'> & Partial<Pick<VerifiedSigchainHead, 'links'>>

/**
 * The last user-sigchain head this device verified (#2496), kept in the secure
 * store with the device keys. A chain the server later serves that does not
 * extend it — empty, shorter, or another hash at that seq — is a rollback or a
 * fork, and is refused rather than re-initialised.
 */
export async function getVerifiedSigchainHead(): Promise<StoredVerifiedSigchainHead | null> {
  const store = await getSecureStore()
  return (await store.get<StoredVerifiedSigchainHead>(SIGCHAIN_HEAD_KEY)) ?? null
}

export async function setVerifiedSigchainHead(head: VerifiedSigchainHead): Promise<void> {
  const store = await getSecureStore()
  await store.set(SIGCHAIN_HEAD_KEY, head)
}

const HUB_CHAIN_ANCHORS_KEY = 'llamenos-verified-hub-chain-anchors'

/**
 * The trusted `{hub, seq, hash}` this device holds per hub (#2963, wire spec
 * §5.7): set from a trusted device (the founder's own genesis, provisioning,
 * an invite) and advanced only by this device's own successful verification —
 * never taken from the server. A chain the server later serves that does not
 * contain it is a fork, and the hub stops sealing.
 */
export function getHubChainAnchor(hubId: string): Promise<{ seq: number; hash: string } | null> {
  return getPerHubRecord<{ seq: number; hash: string }>(HUB_CHAIN_ANCHORS_KEY, hubId)
}

/**
 * The vault records keyed by hub (the anchors, the held chains) are each one
 * JSON map, so a write is a read-modify-write of the whole record. Every such
 * write runs one at a time, across both records: two hubs' writes racing would
 * otherwise drop one hub's entry — and a hub with no anchor verifies by
 * trust-on-first-use again.
 */
let perHubRecordWrites: Promise<unknown> = Promise.resolve()

function setPerHubRecord<T>(name: string, hubId: string, value: T): Promise<void> {
  const write = perHubRecordWrites.then(async () => {
    const store = await getSecureStore()
    const entries = (await store.get<Record<string, T>>(name)) ?? {}
    await store.set(name, { ...entries, [hubId]: value })
  })
  perHubRecordWrites = write.catch(() => undefined)
  return write
}

async function getPerHubRecord<T>(name: string, hubId: string): Promise<T | null> {
  const store = await getSecureStore()
  const entries = (await store.get<Record<string, T>>(name)) ?? {}
  return Object.hasOwn(entries, hubId) ? entries[hubId] : null
}

/**
 * Store `head` as `hubId`'s anchor. Raw storage: the monotonic rule (never a
 * lower seq, never a different hash at the same seq) is the caller's —
 * `advanceHubAnchor` in hub-chain.ts — because only it knows the verdict.
 */
export function setHubChainAnchor(hubId: string, head: { seq: number; hash: string }): Promise<void> {
  return setPerHubRecord(HUB_CHAIN_ANCHORS_KEY, hubId, head)
}

/**
 * The vault record holding every hub's held chain, keyed by hub id. One fixed
 * name, because the Rust vault keeps only the names on its allowlist
 * (`ALLOWED_RECORDS` in apps/desktop/src/vault.rs) and is not a key/value
 * store a renderer can add records to.
 */
const HUB_CHAINS_HELD_KEY = 'llamenos-verified-hub-chain-links'

/**
 * The links of a hub's chain as this device last verified them, from genesis,
 * and the head they end at — as the crate named it (a verification's head, or
 * the head of a link this device signed), so whether a link extends them is
 * decided without reading a link field.
 */
export interface HeldHubChain {
  head: { seq: number; hash: string }
  links: HubChainLink[]
  /**
   * The user chains `links` were verified with (#3729): a `behind` verdict is
   * proved from these, never from a fresh fetch — the server serves only the
   * users its own, shorter chain names, so a signer whose first link was lost
   * could not be fetched at all.
   */
  userChains: SigchainLink[][]
}

/**
 * A {@link HeldHubChain} as the vault may hold it: a record a build before
 * #3729 wrote carries no `userChains`. It holds none, and the next
 * verification records them.
 */
export type StoredHeldHubChain = Omit<HeldHubChain, 'userChains'> & Partial<Pick<HeldHubChain, 'userChains'>>

/**
 * `hubId`'s held chain (#3717, wire spec §5.7 "Server behind"): this device's
 * own record, kept beside the anchor. A server restored from a backup serves a
 * strict prefix of it; with these links this device can prove that, and
 * re-submit what the server lost, instead of reading the restore as a fork.
 * Raw storage: which links may be held is the caller's (hub-chain.ts) — only
 * verified ones. The links name members and their roles, so the record is
 * removed with the anchors ({@link clearStoredKey}) and by every vault wipe.
 */
export function getHubChainHeld(hubId: string): Promise<StoredHeldHubChain | null> {
  return getPerHubRecord<StoredHeldHubChain>(HUB_CHAINS_HELD_KEY, hubId)
}

export function setHubChainHeld(hubId: string, held: HeldHubChain): Promise<void> {
  return setPerHubRecord(HUB_CHAINS_HELD_KEY, hubId, held)
}

const GRANT_OUTBOX_KEY = 'llamenos-group-key-grant-outbox'

/** Grant-outbox writes are one read-modify-write of one record, so they run one at a time. */
let outboxWrites: Promise<unknown> = Promise.resolve()

/**
 * This user's own grants in `hubId` that the server has not confirmed storing
 * (#2961): the durable copy of a fresh epoch's secret, which otherwise lives
 * only in the Rust keyring (cleared on lock) until its grants upload. Each is
 * HPKE-sealed to a device key — what the server would store anyway.
 */
export async function getGrantOutbox(hubId: string): Promise<GroupGrant[]> {
  await outboxWrites
  const store = await getSecureStore()
  return (await store.get<Record<string, GroupGrant[]>>(GRANT_OUTBOX_KEY))?.[hubId] ?? []
}

/** Replace `hubId`'s outbox with `change` of it, serialised; returns what was stored. */
export function updateGrantOutbox(hubId: string, change: (prev: GroupGrant[]) => GroupGrant[]): Promise<GroupGrant[]> {
  const write = outboxWrites.then(async () => {
    const store = await getSecureStore()
    const all = (await store.get<Record<string, GroupGrant[]>>(GRANT_OUTBOX_KEY)) ?? {}
    const next = change(all[hubId] ?? [])
    const { [hubId]: _dropped, ...rest } = all
    await store.set(GRANT_OUTBOX_KEY, next.length > 0 ? { ...rest, [hubId]: next } : rest)
    return next
  })
  outboxWrites = write.catch(() => undefined)
  return write
}

const ERASURE_NOTICES_KEY = 'llamenos-erasure-revoked'

/** Per hub, the members an admin's device signed out on the server's report of their erasure. */
export type ErasureNotices = Record<string, string[]>

/** Erasure-notice writes are one read-modify-write of one record, so they run one at a time. */
let erasureNoticeWrites: Promise<unknown> = Promise.resolve()

/**
 * The erasure-revoke notices the admin `by` has not dismissed (#2961 Model 3,
 * #3247), from the secure store: the notice is the record of a server-driven
 * revoke a server cannot suppress, so it outlives a lock and a restart.
 */
export async function getErasureNotices(by: string): Promise<ErasureNotices> {
  await erasureNoticeWrites
  const store = await getSecureStore()
  return (await store.get<Record<string, ErasureNotices>>(ERASURE_NOTICES_KEY))?.[by] ?? {}
}

/** Replace `by`'s erasure-revoke notices with `change` of them, serialised; returns what was stored. */
export function updateErasureNotices(by: string, change: (prev: ErasureNotices) => ErasureNotices): Promise<ErasureNotices> {
  const write = erasureNoticeWrites.then(async () => {
    const store = await getSecureStore()
    const all = (await store.get<Record<string, ErasureNotices>>(ERASURE_NOTICES_KEY)) ?? {}
    const next = change(all[by] ?? {})
    const { [by]: _dropped, ...rest } = all
    await store.set(ERASURE_NOTICES_KEY, Object.keys(next).length > 0 ? { ...rest, [by]: next } : rest)
    return next
  })
  erasureNoticeWrites = write.catch(() => undefined)
  return write
}

/** Check if encrypted device keys exist in store. */
export async function hasStoredKey(): Promise<boolean> {
  const store = await getSecureStore()
  const data = await store.get(STORE_KEY)
  return data !== null && data !== undefined
}

/** Clear encrypted keys from store and lock CryptoState. */
export async function clearStoredKey(): Promise<void> {
  const store = await getSecureStore()
  await store.delete(STORE_KEY)
  await store.delete(SIGCHAIN_HEAD_KEY)
  await store.delete(HUB_CHAIN_ANCHORS_KEY)
  // The held chains name every member of each hub and their roles: they go
  // with the anchors, never left behind by a reset.
  await store.delete(HUB_CHAINS_HELD_KEY)
  // Sealed to this device's keys, which are gone: nothing could open them.
  await store.delete(GRANT_OUTBOX_KEY)
  await lockCrypto()
}

/**
 * H17: Delete the vault from disk — the device-key file and the lockout
 * record — and zeroize all CryptoState.
 */
export async function wipeVaultFile(): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('wipe_keys')
    return
  }
  throw new Error('Vault wipe unavailable — Tauri required')
}

/**
 * The panic wipe (#2199): everything `wipeVaultFile` destroys, plus the
 * configured server address and its certificate pins — a wiped device must not
 * name the organisation it belonged to. Deliberately not behind the native
 * confirmation `clearConfiguredApiBase` needs: it is the emergency path, and
 * whoever can call it can already destroy the identity (see `wipe_device`).
 * It ends by restarting the app, so the promise never settles on a packaged build.
 */
export async function wipeDevice(): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('wipe_device')
    return
  }
  throw new Error('Device wipe unavailable — Tauri required')
}

// ══════════════════════════════════════════════════════════════════════
// Convenience types and wrappers for callers that need wire-format
// KeyEnvelope (hex-encoded enc/ct) rather than raw KeyEnvelope.
// ══════════════════════════════════════════════════════════════════════

// --- Wire-format type re-exports ---

import type {
  RecipientEnvelope as _RecipientEnvelope,
  RecipientKeyEnvelope as _RecipientKeyEnvelope,
} from '@shared/types'

/** A key envelope addressed to one reader: `{pubkey, enc, ct}`. */
export type RecipientEnvelope = _RecipientEnvelope
/** @deprecated Use RecipientEnvelope instead. */
export type RecipientKeyEnvelope = _RecipientKeyEnvelope

/** @deprecated Use EncryptedDeviceKeys instead. */
export interface EncryptedKeyData {
  salt: string
  iterations: number
  nonce: string
  ciphertext: string
  pubkey: string
}

/** @deprecated Use DeviceKeyState instead. */
export interface PublicKeyPair {
  publicKey: string
  npub: string
}

/** @deprecated Use EncryptedDeviceKeys instead. */
export interface GenerateAndLoadResult extends PublicKeyPair {
  encryptedKeyData: EncryptedKeyData
}

/** @deprecated High-level encryption results. */
export interface EncryptedNoteResult {
  encryptedContent: string
  authorEnvelope: KeyEnvelope
  adminEnvelopes: RecipientEnvelope[]
}

/** @deprecated High-level encryption results. */
export interface EncryptedMessageResult {
  encryptedContent: string
  readerEnvelopes: RecipientEnvelope[]
}


// --- Legacy function wrappers ---

/** @deprecated Use deviceGenerateAndLoad + persistAndUnlockDeviceKeys instead. */
export async function generateKeypairAndLoad(pin: string): Promise<GenerateAndLoadResult> {
  const deviceId = crypto.randomUUID()
  const encrypted = await deviceGenerateAndLoad(pin, deviceId)
  // Persist to store so the key survives page reloads
  await persistAndUnlockDeviceKeys(encrypted, pin)
  // Map v3 result to v2 shape for callers
  return {
    publicKey: encrypted.state.signingPubkeyHex,
    npub: '', // No more npub in v3
    encryptedKeyData: {
      salt: encrypted.salt,
      iterations: encrypted.iterations,
      nonce: encrypted.nonce,
      ciphertext: encrypted.ciphertext,
      pubkey: encrypted.state.signingPubkeyHex,
    },
  }
}

/** @deprecated Use unlockStoredKeys instead. */
export async function decryptWithPin(pin: string): Promise<string | null> {
  const state = await unlockStoredKeys(pin)
  return state?.signingPubkeyHex ?? null
}

/**
 * Validate a hex-encoded Ed25519 seed (64 hex chars = 32 bytes).
 */
export function isValidSeedHex(seedHex: string): boolean {
  return /^[0-9a-f]{64}$/i.test(seedHex)
}

// ── AES-256-GCM content encryption (WebCrypto) ─────────────────────

/**
 * WebCrypto AES-GCM parameters, binding `aadHex` as `additionalData`.
 *
 * `aadHex` is required at every call site rather than defaulted: the
 * canonical-AAD envelopes (notes, files, contacts) bind a non-empty AAD from
 * `@shared/envelope-aad`, while stored records (messages, call metadata) bind
 * none at all — main's #1393 format, empty AAD with the label as HPKE `info`.
 * An explicit `''` is a deliberate statement that this ciphertext carries no
 * AAD, not a forgotten one.
 */
function aesGcmParams(iv: Uint8Array<ArrayBuffer>, aadHex: string): AesGcmParams {
  const params: AesGcmParams = { name: 'AES-GCM', iv }
  if (aadHex.length > 0) {
    const pairs = aadHex.match(/.{2}/g) ?? []
    const aad = new Uint8Array(pairs.length)
    pairs.forEach((b, i) => { aad[i] = parseInt(b, 16) })
    params.additionalData = aad
  }
  return params
}

/**
 * AES-256-GCM over RAW BYTES: returns `nonce_12 || ciphertext || tag_16`.
 *
 * This is the primitive every other form here is a thin wrapper over, and the
 * only one a binary payload may use. The crate's mobile entry points
 * (`mobile_symmetric_encrypt` / `mobile_symmetric_decrypt`) take their payload
 * as hex and decode it to bytes BEFORE sealing, so "hex" is a transport
 * encoding there and the sealed plaintext is the bytes themselves. Sealing the
 * hex TEXT instead — which is what `aesGcmEncrypt(bytesToHex(file))` did —
 * produces a ciphertext of 2n+28 bytes that opens to ASCII on every other
 * client (#3003), and caps a file at half the size the upload limit allows.
 */
export async function aesGcmSealBytes(plaintext: Uint8Array, keyHex: string, aadHex: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cryptoKey = await crypto.subtle.importKey('raw', hexToBytes(keyHex) as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt'])
  const ct = new Uint8Array(await crypto.subtle.encrypt(aesGcmParams(iv, aadHex), cryptoKey, plaintext as Uint8Array<ArrayBuffer>))
  const packed = new Uint8Array(iv.length + ct.length)
  packed.set(iv)
  packed.set(ct, iv.length)
  return packed
}

/** Open `nonce_12 || ciphertext || tag_16` to the raw bytes {@link aesGcmSealBytes} sealed. */
export async function aesGcmOpenBytes(packed: Uint8Array, keyHex: string, aadHex: string): Promise<Uint8Array> {
  const iv = packed.slice(0, 12)
  const ct = packed.slice(12)
  const cryptoKey = await crypto.subtle.importKey('raw', hexToBytes(keyHex) as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['decrypt'])
  return new Uint8Array(await crypto.subtle.decrypt(aesGcmParams(iv, aadHex), cryptoKey, ct))
}

/** AES-256-GCM over UTF-8 text; the ciphertext is hex of `nonce_12 || ciphertext || tag_16`. */
export async function aesGcmEncrypt(plaintext: string, keyHex: string, aadHex: string): Promise<string> {
  return bytesToHex(await aesGcmSealBytes(utf8ToBytes(plaintext), keyHex, aadHex))
}

export async function aesGcmDecrypt(ciphertextHex: string, keyHex: string, aadHex: string): Promise<string> {
  return bytesToUtf8(await aesGcmOpenBytes(hexToBytes(ciphertextHex), keyHex, aadHex))
}

/**
 * Resolve the encryption pubkey for a recipient.
 *
 * If the pubkey matches the current device's signing pubkey, returns the
 * device's X25519 encryption pubkey (they differ in v3). Otherwise returns
 * the pubkey as-is (assumes it's already an encryption pubkey from the server).
 */
export async function resolveEncryptionPubkey(signingOrEncPubkey: string): Promise<string> {
  const deviceState = await getDevicePubkeys()
  if (deviceState && signingOrEncPubkey === deviceState.signingPubkeyHex) {
    return deviceState.encryptionPubkeyHex
  }
  return signingOrEncPubkey
}

/**
 * Wrap a symmetric key for a recipient as `shape` (the key-wrap layer of a
 * note, file, contact or message). Resolves this device's signing pubkey to its
 * encryption pubkey when needed. Returns `{enc, ct}`, lowercase hex.
 */
export async function hpkeWrapKey(
  keyHex: string,
  recipientPubkey: string,
  shape: Shape,
): Promise<KeyEnvelope> {
  return shapeSeal(shape, await resolveEncryptionPubkey(recipientPubkey), keyHex)
}

/** A fresh 32-byte content key, hex. */
function freshContentKeyHex(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * Log an envelope that was addressed to this device and still would not open.
 *
 * The callers return `null` so one unreadable row cannot blank a whole screen,
 * but the failure must leave a trace: a crypto mismatch that produces no
 * console output is indistinguishable from "you are not a reader of this", and
 * that is how the server/desktop AAD disagreement survived undetected.
 */
function reportEnvelopeOpenFailure(kind: string, err: unknown): void {
  const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  console.error(`[crypto] ${kind} envelope addressed to this device failed to open — ${reason}`)
}

/**
 * Encrypt a note payload with per-note forward secrecy.
 * Generates a random AES-256-GCM key, encrypts content, then HPKE-wraps
 * the key for the author and each admin.
 *
 * `adminPubkeys` is branded (`AdminHpkeRecipient`, see `./admin-recipient`)
 * because five call sites used to pass `adminDecryptionPubkey || authorPub`,
 * which type-checked and silently produced notes no admin could read (#1468).
 * A bare string — the author's own key above all — can no longer be passed
 * here. Callers with no admin recipient must refuse to write the note.
 *
 * Both layers carry the canonical envelope AAD (`contentAad` / `keyWrapAad`
 * for LABEL_NOTE_KEY) — the same convention Rust's `encrypt_note` binds, so a
 * note sealed here opens there and vice versa. The previous empty AAD made the
 * two implementations mutually unreadable.
 */
export async function encryptNote(
  payloadJson: string,
  authorPubkey: string,
  adminPubkeys: AdminHpkeRecipient[],
): Promise<EncryptedNoteResult> {
  const keyHex = freshContentKeyHex()
  const encryptedContent = await aesGcmEncrypt(payloadJson, keyHex, await shapeContentAadHex('note-key'))
  const authorEnvelope = await hpkeWrapKey(keyHex, authorPubkey, 'note-key')
  const adminEnvelopes: RecipientEnvelope[] = await Promise.all(
    adminPubkeys.map(async (pubkey) => ({ pubkey, ...await hpkeWrapKey(keyHex, pubkey, 'note-key') })),
  )

  return { encryptedContent, authorEnvelope, adminEnvelopes }
}

/**
 * The envelope of `note` that THIS device can open: the admin envelope
 * addressed to one of its keys, else the author envelope when this device's
 * user wrote the note. `null` when it holds neither.
 *
 * A note carries one admin envelope per admin of its hub (#1035), so the reader
 * must find its own. Picking by the user's Ed25519 identity key and falling
 * back to `adminEnvelopes[0]` — what the notes and contacts pages did — handed
 * every admin but the first someone else's envelope, and a second admin could
 * open nothing.
 */
export async function noteEnvelopeForThisDevice(note: NoteEnvelopes): Promise<KeyEnvelope | null> {
  const deviceState = await getDevicePubkeys()
  return deviceState ? pickNoteEnvelope(note, deviceState) : null
}

/** The envelopes a stored note carries, as `noteEnvelopeForThisDevice` reads them. */
export interface NoteEnvelopes {
  authorPubkey: string
  authorEnvelope?: KeyEnvelope
  adminEnvelopes?: readonly RecipientEnvelope[]
}

/** {@link noteEnvelopeForThisDevice} for a known device: pure, so it is testable without IPC. */
export function pickNoteEnvelope(
  note: NoteEnvelopes,
  device: Pick<DeviceKeyState, 'signingPubkeyHex' | 'encryptionPubkeyHex'>,
): KeyEnvelope | null {
  const own = note.adminEnvelopes?.find(e =>
    e.pubkey === device.signingPubkeyHex || e.pubkey === device.encryptionPubkeyHex,
  )
  if (own) return own
  if (note.authorEnvelope && note.authorPubkey === device.signingPubkeyHex) return note.authorEnvelope
  return null
}

/**
 * Decrypt a note by HPKE-opening the key envelope and AES-GCM decrypting content.
 */
export async function decryptNote(
  encryptedContent: string,
  envelope: KeyEnvelope,
): Promise<string | null> {
  try {
    const keyHex = await shapeOpenFromState('note-key', envelope)
    return await aesGcmDecrypt(encryptedContent, keyHex, await shapeContentAadHex('note-key'))
  } catch (err) {
    reportEnvelopeOpenFailure('note', err)
    return null
  }
}

/** @deprecated No more legacy note format. */
export async function decryptLegacyNote(
  packed: string,
): Promise<import('@shared/types').NotePayload | null> {
  void packed
  return null
}

// ── Case records + case comments (sealed per purpose, #2499) ──────────

/**
 * What a case ciphertext is: a record's `summary`, its custom-field `fields`,
 * or a timeline `comment`. It is the only choice the webview makes — the
 * label, the AAD, the envelope addressing and the reader set's wire form are
 * decided in `packages/crypto/src/case_record.rs` (the Tauri command
 * deserialises this string into that crate's `CasePurpose`).
 */
export type CasePurpose = 'summary' | 'fields' | 'comment'

/**
 * Seal a case ciphertext as this device, for this device plus
 * `readerPubkeys` (X25519). Passing this device's own Ed25519 account key is
 * harmless: the crate recognises it as this device, which is always a reader.
 *
 * The desktop used to seal case records and comments with {@link encryptMessage}
 * — `LABEL_MESSAGE`, no AAD — which iOS (and, for comments, nothing at all)
 * could open. Now the webview cannot choose a label or AAD for a case
 * ciphertext, because neither is an argument.
 */
export async function sealCase(
  purpose: CasePurpose,
  plaintext: string,
  readerPubkeys: readonly string[],
): Promise<EncryptedMessageResult> {
  return tauriInvoke<EncryptedMessageResult>('seal_case_from_state', {
    purpose,
    plaintext,
    readerPubkeys: [...readerPubkeys],
  })
}

/**
 * Open a case ciphertext as this device; Rust picks the envelope addressed to
 * this device's X25519 key. Returns `null` when no envelope is addressed to
 * this device (it is not a reader). An envelope that IS addressed to this
 * device but does not open is reported, then `null` — it means the writer
 * used another format, which is a defect to surface, not a permission boundary.
 */
export async function openCase(
  purpose: CasePurpose,
  encryptedContent: string,
  readerEnvelopes: readonly RecipientEnvelope[],
): Promise<string | null> {
  const deviceState = await getDevicePubkeys()
  if (!deviceState || !readerEnvelopes.some(e => e.pubkey === deviceState.encryptionPubkeyHex)) return null
  try {
    return await tauriInvoke<string>('open_case_from_state', {
      purpose,
      encryptedContent,
      envelopes: readerEnvelopes,
    })
  } catch (err) {
    reportEnvelopeOpenFailure(`case ${purpose}`, err)
    return null
  }
}

// ── A hub ban's free-text reason (sealed, #2191) ──────────────────────

/**
 * Seal a hub ban's reason as this device, for this device plus `readerPubkeys`
 * (the hub's admin reader set, X25519). The label and AAD are fixed by
 * `packages/crypto/src/ban_reason.rs`: the webview names neither. The result is
 * the create-ban body's `encryptedReason` once `readerEnvelopes` is renamed
 * `envelopes` (`sealBanReason` in `./ban-reason` does that).
 */
export async function sealBanReasonText(
  plaintext: string,
  readerPubkeys: readonly string[],
): Promise<EncryptedMessageResult> {
  return tauriInvoke<EncryptedMessageResult>('seal_ban_reason_from_state', {
    plaintext,
    readerPubkeys: [...readerPubkeys],
  })
}

/**
 * Open a hub ban's reason as this device; Rust picks the envelope addressed to
 * this device's X25519 key. Returns `null` when this device is not a reader. An
 * envelope addressed to this device that does not open is reported, then `null`.
 */
export async function openBanReasonText(
  encryptedContent: string,
  readerEnvelopes: readonly RecipientEnvelope[],
): Promise<string | null> {
  const deviceState = await getDevicePubkeys()
  if (!deviceState || !readerEnvelopes.some(e => e.pubkey === deviceState.encryptionPubkeyHex)) return null
  try {
    return await tauriInvoke<string>('open_ban_reason_from_state', {
      encryptedContent,
      envelopes: readerEnvelopes,
    })
  } catch (err) {
    reportEnvelopeOpenFailure('ban reason', err)
    return null
  }
}

/**
 * Encrypt a message for multiple readers.
 * Random AES-256-GCM key, HPKE-wrapped per reader.
 *
 * Stored records (messages, call metadata) carry NO AAD on either layer — the
 * label is bound as the HPKE `info` only. Client-sealed and server-sealed
 * messages share a conversation with no format marker, so a reader cannot know
 * which AAD to supply; main's #1393 adjudicated the format as empty AAD
 * everywhere (worker `NO_AAD`, Rust `open_record_for_reader`, mobile
 * `mobile_decrypt_message`). Sealing with the canonical `contentAad`/
 * `keyWrapAad` here would make desktop-written messages unreadable on every
 * other platform. Canonical AAD is for notes/files/contacts only.
 */
export async function encryptMessage(
  plaintext: string,
  readerPubkeys: string[],
): Promise<EncryptedMessageResult> {
  const keyHex = freshContentKeyHex()
  const encryptedContent = await aesGcmEncrypt(plaintext, keyHex, await shapeContentAadHex('message-key'))
  const readerEnvelopes: RecipientEnvelope[] = await Promise.all(
    readerPubkeys.map(async (pubkey) => ({ pubkey, ...await hpkeWrapKey(keyHex, pubkey, 'message-key') })),
  )

  return { encryptedContent, readerEnvelopes }
}

/** The envelope among `readerEnvelopes` addressed to this device, if any. */
async function findOwnMessageEnvelope(
  readerEnvelopes: readonly RecipientEnvelope[],
): Promise<RecipientEnvelope | null> {
  const deviceState = await getDevicePubkeys()
  if (!deviceState) return null
  return readerEnvelopes.find(e =>
    e.pubkey === deviceState.signingPubkeyHex || e.pubkey === deviceState.encryptionPubkeyHex,
  ) ?? null
}

/** Open a stored message's content key from this device's own envelope. */
async function openMessageKey(envelope: RecipientEnvelope): Promise<string> {
  return shapeOpenFromState('message-key', envelope)
}

/**
 * Re-wrap a format-1 report message's content key for its assignee (#1512,
 * #2046; PROTOCOL.md §2.4.1).
 *
 * Opens this device's own envelope on the message and seals the same content
 * key to each of `recipients` — the X25519 device keys of a newly assigned
 * reviewer, as listed by `GET /reports/:id/assignee-envelopes`. The result is
 * in the exact stored-record format of §2.4: HPKE under `LABEL_MESSAGE`, empty
 * AAD, hex `enc`/`ct`. The ciphertext is not touched, so the message stays
 * readable by every existing reader. Format-2 records are never re-wrapped to
 * a new reader; this is for format-1 report messages only.
 *
 * Returns `null` when this device holds no envelope on the message: it is not
 * a reader, so it has nothing to re-wrap. Throws when an envelope addressed to
 * this device does not open — that is a defect, not a permission boundary.
 *
 * The device private key never leaves Rust; the content key crosses the IPC
 * boundary only as `decryptMessage` already does, and it opens nothing this
 * device cannot already read. Nothing here goes to the server but the new
 * envelopes.
 */
export async function rewrapMessageKey(
  readerEnvelopes: readonly RecipientEnvelope[],
  recipients: readonly string[],
): Promise<RecipientEnvelope[] | null> {
  const myEnvelope = await findOwnMessageEnvelope(readerEnvelopes)
  if (!myEnvelope) return null

  const keyHex = await openMessageKey(myEnvelope)
  return Promise.all(recipients.map(async (pubkey) => {
    return { pubkey, ...await shapeSeal('message-key', pubkey, keyHex) }
  }))
}

/**
 * Decrypt a message by finding our envelope and HPKE-opening the key.
 */
export async function decryptMessage(
  encryptedContent: string,
  readerEnvelopes: RecipientEnvelope[],
): Promise<string | null> {
  const myEnvelope = await findOwnMessageEnvelope(readerEnvelopes)
  if (!myEnvelope) return null

  try {
    const keyHex = await openMessageKey(myEnvelope)
    return await aesGcmDecrypt(encryptedContent, keyHex, await shapeContentAadHex('message-key'))
  } catch (err) {
    // An envelope addressed to this device that will not open is a defect, not
    // a permission boundary: either the writer sealed to the wrong key or the
    // two sides disagree on the AAD. Returning a bare null made both look like
    // "not a reader" and rendered as `[Encrypted]` with nothing in the console.
    reportEnvelopeOpenFailure('message', err)
    return null
  }
}

/**
 * Decrypt a call record by finding our admin envelope and decrypting.
 * Uses LABEL_CALL_META for key unwrapping (distinct from message label).
 *
 * Call records are stored records: empty AAD on both layers, label as HPKE
 * `info` only — the same convention the server's
 * `encryptCallRecordForStorage` and Rust `open_record_for_reader` bind.
 */
export async function decryptCallRecord(
  encryptedContent: string,
  adminEnvelopes: RecipientEnvelope[],
): Promise<{ answeredBy: string | null; callerNumber: string } | null> {
  const deviceState = await getDevicePubkeys()
  if (!deviceState) return null

  const myEnvelope = adminEnvelopes.find(e =>
    e.pubkey === deviceState.signingPubkeyHex || e.pubkey === deviceState.encryptionPubkeyHex,
  )
  if (!myEnvelope) return null

  try {
    const keyHex = await shapeOpenFromState('call-meta-key', myEnvelope)
    const plaintext = await aesGcmDecrypt(encryptedContent, keyHex, await shapeContentAadHex('call-meta-key'))
    return JSON.parse(plaintext)
  } catch (err) {
    reportEnvelopeOpenFailure('call-record', err)
    return null
  }
}

/**
 * Decrypt a transcription note — these are encrypted as messages (LABEL_MESSAGE)
 * with reader envelopes in adminEnvelopes. Find our envelope and decrypt.
 */
export async function decryptTranscription(
  encryptedContent: string,
  adminEnvelopes: RecipientEnvelope[],
): Promise<string | null> {
  return decryptMessage(encryptedContent, adminEnvelopes)
}

// ── Device-local sealing (drafts, offline write queue) ──────────────
//
// Per-device data is sealed under a key the crate derives from this device's own
// X25519 seed (`seal_device_local` in packages/crypto) — never under the hub key.
// It must stay sealable with no hub key loaded; sealing it under the hub key
// dropped every queued offline write on restart (no client loads a hub key).

/** The closed set of purposes the Rust side accepts (`DEVICE_LOCAL_PURPOSES`). */
export type DeviceLocalPurpose = typeof HKDF_CONTEXT_DRAFTS | typeof LABEL_OFFLINE_QUEUE

/**
 * Seal per-device data. Throws when the device key is locked or the seal fails —
 * a caller must not treat a failed seal as "saved".
 */
export async function sealDeviceLocal(plaintext: string, purpose: DeviceLocalPurpose): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('seal_device_local_from_state', { plaintext, purpose })
  }
  throw new Error('seal_device_local_from_state requires the Tauri runtime')
}

/**
 * Open data sealed by `sealDeviceLocal` for the same purpose. Throws when the
 * device key is locked, or the ciphertext is not this device's / this purpose's.
 */
export async function openDeviceLocal(ciphertextHex: string, purpose: DeviceLocalPurpose): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('open_device_local_from_state', { ciphertextHex, purpose })
  }
  throw new Error('open_device_local_from_state requires the Tauri runtime')
}

/** Seal a note draft (local auto-save) for this device. */
export async function encryptDraft(plaintext: string): Promise<string> {
  return sealDeviceLocal(plaintext, HKDF_CONTEXT_DRAFTS)
}

/** Open a draft sealed by `encryptDraft`; null if it does not open. */
export async function decryptDraft(ciphertextHex: string): Promise<string | null> {
  try {
    return await openDeviceLocal(ciphertextHex, HKDF_CONTEXT_DRAFTS)
  } catch {
    return null
  }
}

/** Seal the serialized offline write queue for this device. Throws on failure. */
export async function sealOfflineQueue(json: string): Promise<string> {
  return sealDeviceLocal(json, LABEL_OFFLINE_QUEUE)
}

/** Open the offline write queue sealed by `sealOfflineQueue`. Throws on failure. */
export async function openOfflineQueue(ciphertextHex: string): Promise<string> {
  return openDeviceLocal(ciphertextHex, LABEL_OFFLINE_QUEUE)
}




/**
 * Open a stored file's content key from the envelope addressed to this device.
 * The key is per file and unlocks that file's ciphertext only.
 */
export async function unwrapFileKey(envelope: KeyEnvelope): Promise<string> {
  return shapeOpenFromState('file-key', envelope)
}

/**
 * Open one of a file's metadata entries (the one addressed to this device):
 * HPKE-open its per-entry key, then AES-GCM-open the JSON under the canonical
 * `LABEL_FILE_METADATA` content AAD. Returns the metadata JSON text.
 */
export async function decryptFileMetadata(entry: {
  encryptedContent: string
  enc: string
  ct: string
}): Promise<string> {
  const keyHex = await shapeOpenFromState('file-metadata-key', entry)
  return aesGcmDecrypt(entry.encryptedContent, keyHex, await shapeContentAadHex('file-metadata-key'))
}

/**
 * Re-wrap a file's content key for another reader: open it with this device's
 * key and seal it to `newRecipientPubkeyHex`, so the key is never held anywhere
 * but the webview's memory for the length of the call.
 */
export async function rewrapFileKey(
  envelope: KeyEnvelope,
  newRecipientPubkeyHex: string,
): Promise<KeyEnvelope> {
  const keyHex = await unwrapFileKey(envelope)
  return hpkeWrapKey(keyHex, newRecipientPubkeyHex, 'file-key')
}


/**
 * Generate a fresh recovery key to display to the user.
 *
 * Base32, dash-grouped. The same string is handed straight back to
 * `generateBackupFromState` — Rust owns both halves so there is no encoding to
 * disagree about (#1709).
 */
export async function generateRecoveryKey(): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('generate_recovery_key')
  }
  throw new Error('WASM recovery key generation not yet implemented')
}

/**
 * Generate an encrypted backup of the loaded device key, as a JSON string.
 *
 * `pin` and `recoveryKey` each independently protect the signing seed. Format
 * and KDFs: `packages/crypto/src/backup.rs`.
 */
export async function generateBackupFromState(
  pin: string,
  recoveryKey: string,
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('generate_backup_from_state', { pin, recoveryKey })
  }
  throw new Error('WASM backup generation not yet implemented')
}

/**
 * Save an encrypted backup (the JSON `generateBackupFromState` returned) to disk.
 *
 * Rust shows a native save dialog, so the user chooses where it goes, and writes
 * the file itself — the webview has no filesystem grant. Resolves to the absolute
 * path written, or `null` if the user dismissed the dialog (nothing was written).
 * Only a non-null result means the backup exists; callers must not treat a
 * dismissed dialog as saved (#2111).
 */
export async function saveBackupFile(backupJson: string): Promise<string | null> {
  if (useTauri) {
    return tauriInvoke<string | null>('save_backup_file', { contents: backupJson })
  }
  throw new Error('WASM backup saving not yet implemented')
}

/**
 * What Rust did with a clip (#3169): how long until it is cleared, and whether this
 * OS could be asked to keep it out of clipboard history and cloud sync.
 */
export interface ClipboardCopyReceipt {
  expiresInSecs: number
  /** `marked`: the OS was asked not to sync or record the clip. `none`: this OS has no such marker. */
  protection: 'marked' | 'none'
}

/**
 * Put text on the system clipboard as a sensitive, expiring clip.
 *
 * Rust writes it with the platform's "do not sync / do not record" markers and
 * clears it after `expiresInSecs` if it is still our clip. This is the only way
 * the app writes the clipboard — use `useSensitiveCopy`, never the webview's own
 * clipboard API (guarded by `clipboard-boundary.test.ts`).
 */
export async function copySensitiveText(text: string): Promise<ClipboardCopyReceipt> {
  if (useTauri) {
    return tauriInvoke<ClipboardCopyReceipt>('clipboard_copy_sensitive', { text })
  }
  throw new Error('WASM clipboard not yet implemented')
}

/**
 * Check that a recovery key or PIN opens a backup, without restoring it.
 * Rejects with the Rust error when it does not.
 */
export async function verifyBackupCredential(
  backupJson: string,
  credential: string,
  isRecoveryKey: boolean,
): Promise<void> {
  if (useTauri) {
    return tauriInvoke<void>('backup_verify_credential', { backupJson, credential, isRecoveryKey })
  }
  throw new Error('WASM backup verification not yet implemented')
}

/**
 * Restore a device key from a backup and load it into CryptoState under a new PIN.
 * The recovered seed never enters the webview — only the re-encrypted blob comes back.
 */
export async function restoreBackupAndLoad(
  backupJson: string,
  credential: string,
  isRecoveryKey: boolean,
  newPin: string,
  deviceId: string,
): Promise<EncryptedDeviceKeys> {
  if (useTauri) {
    return tauriInvoke<EncryptedDeviceKeys>('restore_backup_and_load', {
      backupJson, credential, isRecoveryKey, newPin, deviceId,
    })
  }
  throw new Error('WASM backup restore not yet implemented')
}

// ── Device provisioning (device key NEVER enters the webview) ────────────

/**
 * New device: generate an ephemeral X25519 keypair for provisioning.
 * The secret is stored in Rust CryptoState — only the pubkey is returned.
 */
export async function provisionCreateSession(): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('provision_create_session')
  }
  throw new Error('WASM provision_create_session not yet implemented')
}

/**
 * New device: verify the primary's signed claim and compute the provisioning SAS.
 * `claimHex` is the 129-byte claim the primary published for this room
 * (PROTOCOL.md §6.3, #1865) — NOT a public key. Rust checks its signature covers
 * this device's own ephemeral key before deriving anything, using the ephemeral
 * secret stored in CryptoState.
 */
export async function provisionComputeSas(
  claimHex: string,
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('provision_compute_sas', { claimHex })
  }
  throw new Error('WASM provision_compute_sas not yet implemented')
}

/** Result of provisioning decrypt+import — the encrypted device keys for storage. */
export type ProvisioningImportResult = EncryptedDeviceKeys

/**
 * New device: decrypt the provisioned signing seed and import as device keys.
 * The decrypted signing seed NEVER enters JavaScript — it goes directly from
 * decryption into CryptoState, encrypted with the user's PIN.
 * Returns the encrypted device key blob for persistence in the vault.
 */
export async function provisionDecryptAndImport(
  encryptedHex: string,
  claimHex: string,
  pin: string,
  deviceId: string,
): Promise<ProvisioningImportResult> {
  if (useTauri) {
    return tauriInvoke<ProvisioningImportResult>('provision_decrypt_and_import', {
      encryptedHex,
      claimHex,
      pin,
      deviceId,
    })
  }
  throw new Error('WASM provision_decrypt_and_import not yet implemented')
}

// ── Recovery group crypto ─────────────────────────────────────────────

/** A Shamir secret share: x-index and y-value as hex. */
// shamirSplit and shamirCombine removed — secret material must not pass through the JS bridge.
// Use recoveryGroupCreate (split) and recoveryGroupReconstructFromShares (combine) instead,
// which keep all secret material in Rust CryptoState.

/** Compute SHA-256 commitment for a Shamir share. */
export async function shamirCommit(x: number, yHex: string): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('shamir_commit', { x, yHex })
  }
  throw new Error('WASM shamir commit not yet implemented')
}

/** Verify a Shamir share against its SHA-256 commitment. */
export async function shamirVerify(x: number, yHex: string, commitmentHex: string): Promise<boolean> {
  if (useTauri) {
    return tauriInvoke<boolean>('shamir_verify', { x, yHex, commitmentHex })
  }
  throw new Error('WASM shamir verify not yet implemented')
}

/** The client half of one blinded ban-digest evaluation (#2759). Keep `blindHex`; send the element. */
export interface BanDigestBlind {
  blindHex: string
  blindedElementHex: string
}

/**
 * Blind an E.164 number for a ban digest, in Rust (`packages/crypto/src/ban_digest.rs`).
 * Rejects anything that is not E.164 — a number with spaces would digest to something no
 * inbound call can match.
 */
export async function banDigestBlind(phone: string): Promise<BanDigestBlind> {
  return tauriInvoke<BanDigestBlind>('ban_digest_blind', { phone })
}

/** Finalize the server's evaluation of a blinded number into its ban digest (128 hex chars). */
export async function banDigestFinalize(phone: string, blindHex: string, evaluatedElementHex: string): Promise<string> {
  return tauriInvoke<string>('ban_digest_finalize', { phone, blindHex, evaluatedElementHex })
}

// ── H16: Recovery group key isolation (combine+decrypt stays in Rust) ──

/** Result of recovery_group_create — neither the private key nor a plaintext share leaves Rust. */
export interface RecoveryGroupCreateResult {
  publicKeyHex: string
  /** One HPKE envelope per holder, in `holderEncryptionPubkeys` order. */
  shareEnvelopes: KeyEnvelope[]
  commitments: string[]
  /** One liveness verifying key per share, same order — sent to the server as each holder's `livenessPublicKey` (#2782). */
  livenessPublicKeys: string[]
}

/**
 * Generate an X25519 recovery group keypair, Shamir-split it, and seal each share
 * to its holder's encryption pubkey — all inside Rust. Neither the private key nor
 * any plaintext share enters JavaScript.
 */
export async function recoveryGroupCreate(
  total: number,
  threshold: number,
  holderEncryptionPubkeys: string[],
): Promise<RecoveryGroupCreateResult> {
  if (useTauri) {
    return tauriInvoke<RecoveryGroupCreateResult>('recovery_group_create', {
      total,
      threshold,
      holderEncryptionPubkeys,
    })
  }
  throw new Error('WASM recovery group create not yet implemented')
}

/** The error `recovery_share_contribute_from_state` raises when the share fails its commitment (mirrors crypto.rs). */
export const RECOVERY_SHARE_COMMITMENT_MISMATCH = 'Share does not match its commitment'

/** A share contribution ready to submit: the sealed share and the contributor's signature. */
export interface RecoveryShareContribution {
  /** Serialized HPKE envelope — submit verbatim; the signature covers these exact bytes. */
  encryptedShare: string
  signature: string
}

/**
 * Approve a recovery session: Rust opens this device's share, checks it against its
 * commitment, seals it to the recovering user's new device and signs the result.
 * The plaintext share never enters JavaScript.
 *
 * The recipient is deliberately NOT a parameter: Rust fetches the session from the
 * backend itself and seals to the `newDevicePubkey` the server holds for it, so a
 * compromised webview cannot choose the key a share is sealed to.
 */
export async function recoveryShareContribute(
  envelope: KeyEnvelope,
  commitmentHex: string,
  sessionId: string,
): Promise<RecoveryShareContribution> {
  if (useTauri) {
    return tauriInvoke<RecoveryShareContribution>('recovery_share_contribute_from_state', {
      envelope,
      commitmentHex,
      sessionId,
    })
  }
  throw new Error('WASM recovery share contribute not yet implemented')
}

/**
 * Prove this device still holds its recovery share (#2782): Rust opens the share,
 * derives its liveness key and signs the server's challenge, bound to `hubId` and
 * to this device's own signing pubkey. Returns the proof (hex) for
 * `POST /recovery-group/shares/liveness`. Neither the share nor the derived key
 * enters JavaScript.
 */
export async function recoveryShareLivenessProof(
  envelope: KeyEnvelope,
  hubId: string,
  challengeHex: string,
): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('recovery_share_liveness_proof_from_state', {
      envelope,
      hubId,
      challengeHex,
    })
  }
  throw new Error('WASM recovery share liveness proof not yet implemented')
}

/** A contributed share for recovery group reconstruction. */
export interface EncryptedShareEnvelope {
  envelope: KeyEnvelope
  /** The contributing holder's signing pubkey — bound in the contribution's AAD. */
  contributorPubkey: string
}

/**
 * Decrypt HPKE-encrypted share envelopes and combine via Shamir in Rust.
 * The reconstructed key is stored in CryptoState — it NEVER enters JavaScript.
 */
export async function recoveryGroupReconstructFromShares(
  envelopes: EncryptedShareEnvelope[],
  sessionId: string,
): Promise<{ success: boolean }> {
  if (useTauri) {
    return tauriInvoke<{ success: boolean }>('recovery_group_reconstruct_from_shares', {
      envelopesJson: JSON.stringify(envelopes),
      sessionId,
    })
  }
  throw new Error('WASM recovery group reconstruct not yet implemented')
}

/**
 * Load the PUK seed sealed to the recovery group (an HPKE envelope as JSON)
 * into CryptoState, opened with the recovery group key reconstructed from
 * shares. The key is one-shot, and the seed never enters JS (#4041): Rust holds
 * it for `pukRotateFromState`.
 */
export async function recoveryGroupLoadPukSeed(envelopeJson: string): Promise<void> {
  if (useTauri) {
    return tauriInvoke<void>('recovery_group_load_puk_seed', { envelopeJson })
  }
  throw new Error('WASM recovery group PUK seed load not yet implemented')
}

// ── Updater platform support ─────────────────────────────────────────

/**
 * Listen for a Tauri event emitted by the native side (e.g. tray menu items).
 * Returns an unlisten function. Registers in-process in test builds.
 */
export async function platformListen(
  event: string,
  handler: () => void,
): Promise<() => void> {
  if (import.meta.env.PLAYWRIGHT_TEST) {
    const win = window as unknown as Record<string, unknown>
    if (!win.__TAURI_EVENT_LISTENERS__) win.__TAURI_EVENT_LISTENERS__ = {}
    const map = win.__TAURI_EVENT_LISTENERS__ as Record<string, Array<() => void>>
    if (!map[event]) map[event] = []
    map[event].push(handler)
    return () => {
      map[event] = (map[event] ?? []).filter(h => h !== handler)
    }
  }
  if (useTauri) {
    const { listen } = await import('@tauri-apps/api/event')
    return listen(event, handler)
  }
  return () => {}
}

/**
 * Relaunch the application (used after update installation).
 * Sets window.__RELAUNCH_CALLED__ = true in test builds for assertion.
 */
export async function platformRelaunch(): Promise<void> {
  if (import.meta.env.PLAYWRIGHT_TEST) {
    ;(window as unknown as Record<string, unknown>).__RELAUNCH_CALLED__ = true
    return
  }
  if (useTauri) {
    const { relaunch } = await import('@tauri-apps/plugin-process')
    await relaunch()
    return
  }
  throw new Error('platformRelaunch: not in Tauri context')
}

// ── Backend address + network egress (#738, #739) ────────────────────
//
// A packaged build's CSP `connect-src` is `ipc:` only, so every request to the
// configured backend is proxied through Rust (apps/desktop/src/net.rs), and the
// backend address itself is persisted and validated in Rust
// (apps/desktop/src/api_config.rs) — the webview holds no store-plugin grant for
// it. `api-config.ts` and `net.ts` build on these; nothing else should call them.

/** A Rust-proxied HTTP response — body is base64 so binary payloads survive IPC. */
export interface NetResponse {
  status: number
  headers: Record<string, string>
  bodyBase64: string
}

export interface NetRequest {
  method: string
  url: string
  headers: Record<string, string>
  bodyBase64: string | null
}

/** Frame events the Rust WebSocket proxy emits on `net-ws:<id>`. */
export type NetWsPayload =
  | { type: 'open' }
  | { type: 'message'; data: string }
  | { type: 'close'; code: number; reason: string }
  | { type: 'error'; message: string }

/**
 * Tauri rejects a failed command with the Rust `Err(String)` itself, not an
 * `Error` — normalise so callers never lose the message.
 */
export function ipcErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err
  if (err instanceof Error) return err.message
  return String(err)
}

// ── Invite deep links (#1128) ───────────────────────────────────────

/**
 * Subscribe to the native event raised when a `llamenos://hub-invite` link
 * reaches the app (apps/desktop/src/deep_link.rs). It carries nothing: the
 * invite is fetched with `takePendingInvite()`. Returns an unlisten function.
 */
export function onInviteDeepLink(handler: () => void): Promise<() => void> {
  return platformListen('invite-deep-link', handler)
}

/**
 * An invite a deep link delivered (`InviteLink` in deep_link.rs): the canonical
 * code and the inviter's hub-chain anchor the link carried, if any (#3975,
 * wire spec §5.7). Rust refuses a link whose anchor is malformed or repeated.
 */
export interface PendingInvite {
  code: string
  anchor: string | null
}

/**
 * The invite a deep link delivered, or `null`. Rust parsed and canonicalised it
 * and hands it over once, so a second call returns `null`.
 */
export async function takePendingInvite(): Promise<PendingInvite | null> {
  if (useTauri) {
    return tauriInvoke<PendingInvite | null>('take_pending_invite')
  }
  throw new Error('takePendingInvite: not in Tauri context')
}

/**
 * Whether the OS excludes this app's windows from screenshots, screen
 * recording, mirroring and sharing (#3167). Every window is content-protected
 * (`tauri.conf.json`), but Linux has no such primitive, so there it is `false`
 * and the app must say so rather than imply protection it cannot give.
 */
export async function getCaptureProtectionStatus(): Promise<{ enforced: boolean }> {
  if (useTauri) {
    return tauriInvoke<{ enforced: boolean }>('capture_protection_status')
  }
  throw new Error('getCaptureProtectionStatus: not in Tauri context')
}

/** The configured backend origin, or `null` on first run. */
export async function getConfiguredApiBase(): Promise<string | null> {
  if (useTauri) {
    return tauriInvoke<string | null>('api_config_get')
  }
  throw new Error('getConfiguredApiBase: not in Tauri context')
}

/**
 * Persist the backend origin. Rust re-validates it (https-only outside debug
 * builds) and refuses while another address is configured; returns the
 * canonical origin actually stored.
 */
export async function persistApiBase(origin: string): Promise<string> {
  if (useTauri) {
    return tauriInvoke<string>('api_config_set', { url: origin })
  }
  throw new Error('persistApiBase: not in Tauri context')
}

/**
 * Forget the backend address — the app returns to first-run configuration.
 *
 * Rust-owned confirmation gate (#788): `api_config_clear` refuses to run
 * without a one-time token, and the only way to obtain one is
 * `api_config_request_clear`, which blocks in Rust on a native OS dialog
 * rendered outside the webview's DOM/JS sandbox. A compromised renderer (or a
 * stray click handler wired to the wrong callback) that calls this function —
 * or calls `api_config_clear` directly, skipping this function entirely —
 * still cannot clear the configured address without a real person clicking a
 * real system dialog. The token is single-use and short-lived (see
 * `apps/desktop/src/api_config.rs::CLEAR_TOKEN_TTL`), so it can't be
 * intercepted here and replayed later.
 *
 * This function is the ONLY place that chains the two IPC calls — callers
 * (e.g. `api-config.ts::resetApiBase`) see one awaitable operation and never
 * get a chance to call `api_config_clear` without going through the dialog.
 */
export async function clearConfiguredApiBase(): Promise<void> {
  if (useTauri) {
    const token = await tauriInvoke<string>('api_config_request_clear')
    await tauriInvoke<void>('api_config_clear', { token })
    return
  }
  throw new Error('clearConfiguredApiBase: not in Tauri context')
}

/** Proxy a request to the configured backend (exact-origin allowlist, redirects not followed). */
export async function netFetchViaRust(request: NetRequest): Promise<NetResponse> {
  if (useTauri) {
    return tauriInvoke<NetResponse>('net_fetch', { ...request })
  }
  throw new Error('netFetchViaRust: not in Tauri context')
}

/**
 * First-run only: whether `<candidate origin>/api/health` answers 2xx. Rust
 * refuses once a backend is configured, and rate-limits to one probe per second.
 * Rust judges the server's certificate the way `api_config_set` will (SPKI
 * pinning, not OS-root chain validation), so a self-signed or private-CA
 * backend probes healthy exactly when it can be configured.
 */
export async function netProbeHealth(candidate: string): Promise<boolean> {
  if (useTauri) {
    return tauriInvoke<boolean>('net_probe_health', { url: candidate })
  }
  throw new Error('netProbeHealth: not in Tauri context')
}

export async function netWsConnect(id: string, url: string): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('net_ws_connect', { id, url })
    return
  }
  throw new Error('netWsConnect: not in Tauri context')
}

export async function netWsSend(id: string, data: string): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('net_ws_send', { id, data })
    return
  }
  throw new Error('netWsSend: not in Tauri context')
}

export async function netWsClose(id: string): Promise<void> {
  if (useTauri) {
    await tauriInvoke<void>('net_ws_close', { id })
    return
  }
  throw new Error('netWsClose: not in Tauri context')
}

/**
 * Subscribe to a Rust-proxied WebSocket's frame events. Playwright builds use
 * an in-page registry that tests/mocks/tauri-core.ts's `net_ws_*` handlers emit
 * into, mirroring `platformListen`.
 */
export async function listenNetWs(
  id: string,
  handler: (payload: NetWsPayload) => void,
): Promise<() => void> {
  const channel = `net-ws:${id}`
  if (import.meta.env.PLAYWRIGHT_TEST) {
    const win = window as unknown as Record<string, unknown>
    if (!win.__NET_WS_LISTENERS__) win.__NET_WS_LISTENERS__ = {}
    const map = win.__NET_WS_LISTENERS__ as Record<string, Array<(p: NetWsPayload) => void>>
    ;(map[channel] ??= []).push(handler)
    return () => {
      map[channel] = (map[channel] ?? []).filter(h => h !== handler)
    }
  }
  if (useTauri) {
    const { listen } = await import('@tauri-apps/api/event')
    return listen<NetWsPayload>(channel, event => handler(event.payload))
  }
  throw new Error('listenNetWs: not in Tauri context')
}

// ── In-app audio (#1770) ────────────────────────────────────────────────
//
// The SIP stack and the media live in the Rust shell (apps/desktop/src/voice.rs,
// apps/desktop/voice/). Across this boundary go ONLY call ids, the desired
// state, and device choices toward the shell, and registration state and call
// snapshots back — never the SIP or TURN credential, the TLS anchor, audio, or
// key material (spec §1.4). The payload shapes are the serde shapes of
// `llamenos_voice::{RegistrationEvent, CallEvent}` (apps/desktop/voice/src/events.rs).

export type VoiceRegistrationState =
  | 'registering'
  | 'registered'
  | 'unregistered'
  | 'failed'
  | 'unavailable'
  | 'credential-revoked'

export interface VoiceRegistrationPayload {
  state: VoiceRegistrationState
  /** Never the credential (spec §1.4). */
  reason?: string
}

export type VoiceCallState = 'incoming' | 'connecting' | 'active' | 'ended' | 'error'

export interface VoiceCallPayload {
  /** The shell's handle for the SIP dialog — what every voice_* call command takes. */
  callId: string
  /** The app's call id (relay `call:ring`), when the INVITE named it. */
  appCallId?: string
  state: VoiceCallState
  muted: boolean
  mediaPath?: 'host' | 'reflexive' | 'relay'
  reason?: string
}

export interface VoiceErrorPayload {
  message: string
}

export interface VoiceAudioDevice {
  id: string
  name: string
  selected: boolean
}

export interface VoiceAudioDevices {
  input: VoiceAudioDevice[]
  output: VoiceAudioDevice[]
}

export type VoiceDeviceKind = 'input' | 'output'

export type VoiceEventChannel = 'voice:registration' | 'voice:call' | 'voice:error'

interface VoiceEventPayloads {
  'voice:registration': VoiceRegistrationPayload
  'voice:call': VoiceCallPayload
  'voice:error': VoiceErrorPayload
}

/** Desired state changed (clock-in/out, shift status loaded); the shell owns the fetch. */
export async function voiceSyncRegistrations(onShift: boolean): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_sync_registrations', { onShift })
  throw new Error('voiceSyncRegistrations: not in Tauri context')
}

export async function voiceUnregisterAll(): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_unregister_all')
  throw new Error('voiceUnregisterAll: not in Tauri context')
}

export async function voiceAnswer(callId: string): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_answer', { callId })
  throw new Error('voiceAnswer: not in Tauri context')
}

export async function voiceDecline(callId: string): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_decline', { callId })
  throw new Error('voiceDecline: not in Tauri context')
}

export async function voiceHangup(callId: string): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_hangup', { callId })
  throw new Error('voiceHangup: not in Tauri context')
}

export async function voiceSetMuted(callId: string, muted: boolean): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_set_muted', { callId, muted })
  throw new Error('voiceSetMuted: not in Tauri context')
}

export async function voiceListAudioDevices(): Promise<VoiceAudioDevices> {
  if (useTauri) return tauriInvoke<VoiceAudioDevices>('voice_list_audio_devices')
  throw new Error('voiceListAudioDevices: not in Tauri context')
}

export async function voiceSelectAudioDevice(kind: VoiceDeviceKind, id: string): Promise<void> {
  if (useTauri) return tauriInvoke<void>('voice_select_audio_device', { kind, id })
  throw new Error('voiceSelectAudioDevice: not in Tauri context')
}

/**
 * Subscribe to one `voice:*` channel. Mirrors `listenNetWs`, including the
 * Playwright branch: under the IPC mock, listeners register on
 * `window.__VOICE_LISTENERS__` and `tests/mocks/tauri-core.ts` emits to them.
 */
async function listenVoice<C extends VoiceEventChannel>(
  channel: C,
  handler: (payload: VoiceEventPayloads[C]) => void,
): Promise<() => void> {
  if (import.meta.env.PLAYWRIGHT_TEST) {
    const win = window as unknown as Record<string, unknown>
    if (!win.__VOICE_LISTENERS__) win.__VOICE_LISTENERS__ = {}
    const map = win.__VOICE_LISTENERS__ as Record<string, Array<(p: unknown) => void>>
    const registered = handler as (p: unknown) => void
    ;(map[channel] ??= []).push(registered)
    return () => {
      map[channel] = (map[channel] ?? []).filter(h => h !== registered)
    }
  }
  if (useTauri) {
    const { listen } = await import('@tauri-apps/api/event')
    return listen<VoiceEventPayloads[C]>(channel, event => handler(event.payload))
  }
  throw new Error(`listen ${channel}: not in Tauri context`)
}

export function listenVoiceRegistration(handler: (p: VoiceRegistrationPayload) => void): Promise<() => void> {
  return listenVoice('voice:registration', handler)
}

export function listenVoiceCall(handler: (p: VoiceCallPayload) => void): Promise<() => void> {
  return listenVoice('voice:call', handler)
}

export function listenVoiceError(handler: (p: VoiceErrorPayload) => void): Promise<() => void> {
  return listenVoice('voice:error', handler)
}
