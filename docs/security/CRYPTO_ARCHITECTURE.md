# Cryptographic Architecture

**Version:** 1.4
**Date:** 2026-05-18

Authoritative reference for all cryptographic primitives, key hierarchies, and protocols used in Llamenos. All crypto operations are implemented once in `packages/crypto/` (Rust), compiled to native (Tauri desktop), UniFFI (iOS/Android) and a C-ABI `server` cdylib loaded by the Bun backend via `bun:ffi`. There is no WASM build. There is no separate JS crypto implementation for production use.

**Related Documents**:
- [Protocol Specification](../protocol/PROTOCOL.md) — Wire formats and API contracts
- [Threat Model](THREAT_MODEL.md) — Adversary profiles and trust boundaries
- [Data Classification](DATA_CLASSIFICATION.md) — What data is encrypted and how
- [Key Revocation Runbook](KEY_REVOCATION_RUNBOOK.md) — Operational key management
- [Security Gaps and Roadmap](SECURITY_GAPS_AND_ROADMAP.md) — Known gaps and planned improvements

---

## Primitive Inventory

| Primitive | Implementation | Usage |
|-----------|---------------|-------|
| **HPKE** (RFC 9180) | `hpke` crate 0.15 — DHKEM(X25519, HKDF-SHA256) + AES-256-GCM | All key wrapping (notes, messages, files, hub key, PUK, audit keys, recovery shares) |
| **Ed25519** | `ed25519-dalek` v3 | Device signing keys, auth tokens, sigchain signatures, device wipe authorizations |
| **X25519** | `x25519-dalek` v3 | Device encryption keys, HPKE decapsulation |
| **AES-256-GCM** | `aes-gcm` 0.10 | Symmetric encryption (items_key, CLKR chain links, HPKE AEAD, audit log details) |
| **HKDF-SHA256** | `hkdf` 0.12 | Key derivation with domain separation, SAS emoji derivation |
| **Argon2id** | `argon2` crate — 64MB memory, 3 iterations, 4 parallelism | PIN/passphrase-to-KEK derivation for device key storage (replaces PBKDF2) |
| **HMAC-SHA256** | `hmac` 0.12 | Phone/IP hashing, blind index generation, PUK subkey derivation |
| **SHA-256** | `sha2` 0.10 | Hashing, hash-chained audit logs, User-Agent hashing in audit, Shamir share commitments |
| **Shamir Secret Sharing** | `packages/crypto/src/shamir.rs` — GF(2^8) polynomial, AES irreducible polynomial 0x11B | Recovery group key splitting (EP09): splits recovery PUK seed into N shares, K-of-N threshold reconstruct |

### New Modules (EP01–EP09)

| Module | File | Purpose |
|--------|------|---------|
| **Shamir Secret Sharing** | `packages/crypto/src/shamir.rs` | GF(2^8) threshold secret sharing for recovery groups (K-of-N, K∈[2,5], N∈[3,5]). Constraints: `threshold ≤ total`. Random coefficients from OS CSPRNG; evaluation points 1-indexed (x=0 is the secret). SHA-256 commitments for tamper detection. Secret bytes zeroized after splitting. |
| **Audit Key** | `packages/crypto/src/audit_key.rs` | Per-user symmetric key (32 bytes, AES-256-GCM) encrypting the `details` JSONB field in audit log entries. HPKE-wrapped to each admin's X25519 pubkey (`LABEL_AUDIT_USER_KEY_WRAP`). On account erasure, the `audit_user_keys` row is deleted — crypto-shredding renders all associated audit details permanently undecryptable. |
| **SAS Emoji Verification** | `packages/crypto/src/sas.rs` | Ten emoji indices (0-255) derived from two Ed25519 device pubkeys and a session nonce via HKDF-SHA256 (`LABEL_SAS_DERIVE`). Used for out-of-band device identity verification (EP02). Canonical ordering `min(pk_a, pk_b) ∥ max(pk_a, pk_b) ∥ nonce` prevents role-confusion attacks. |
| **Erasure** | `packages/crypto/src/erasure.rs` | Crypto-shredding helpers: wipes key material on account erasure and device wipe. `LABEL_ERASURE_OVERRIDE_SIG` and `LABEL_DEVICE_WIPE_SIG` authenticate emergency override and wipe authorization signatures respectively. |

### Legacy Primitives

Removed. secp256k1 ECIES, PBKDF2 key storage, Schnorr auth tokens and bech32 nsec keys are gone from the crate (`ecies.rs`, `encryption_legacy.rs`, `auth_legacy.rs` and `keys_legacy.rs` no longer exist); there are no legacy fallbacks.

---

## Key Hierarchy

```mermaid
flowchart TD
    DeviceKeys["Device Keys (per-device, generated on first use)"]
    EdSign["Ed25519 Signing Key"]
    X25519Enc["X25519 Encryption Key"]

    DeviceKeys --- EdSign
    DeviceKeys --- X25519Enc

    EdSign -->|used for| AuthTokens["auth tokens, sigchain entries"]
    X25519Enc -->|used for| HpkeDecap["HPKE decapsulation (notes, messages, hub key, PUK seed)"]

    Sigchain["Sigchain (append-only log of device authorizations)"]
    SigchainEntry["Each entry: Ed25519-signed, hash-chained, references device pubkey"]
    Sigchain --- SigchainEntry

    PUK["PUK (Per-User Key) — user-level key hierarchy"]
    PukSeed["PUK Seed (32 bytes, random)"]
    PukSign["PUK Signing Subkey (HMAC derive, LABEL_PUK_SIGN)"]
    PukDh["PUK DH Subkey (HMAC derive, LABEL_PUK_DH)"]
    PukSecretbox["PUK Secretbox Key (HMAC derive, LABEL_PUK_SECRETBOX)"]

    PUK --- PukSeed
    PukSeed --- PukSign
    PukSeed --- PukDh
    PukSeed --- PukSecretbox

    ItemsKey["Items Key (HKDF export from PUK, LABEL_ITEMS_KEY_EXPORT)"]
    NoteEpoch["Per-Note Epoch Key (HKDF derive, LABEL_NOTE_EPOCH_KEY)"]
    PukSeed --- ItemsKey
    ItemsKey --- NoteEpoch

    Clkr["CLKR Chain (Cascading Lazy Key Rotation)"]
    ClkrLink["Each link: AES-256-GCM encrypted previous-gen seed (key: secretbox_key, LABEL_PUK_PREVIOUS_GEN)"]
    PUK --- Clkr
    Clkr --- ClkrLink

    HubKey["Hub Key (per-hub, random 32 bytes; rotated on member departure)"]
    HubWrap["HPKE-wrapped per current member (LABEL_HUB_KEY_WRAP)"]
    HubEvent["Hub Event Key (HKDF from hub key, LABEL_HUB_EVENT) — WebSocket event encryption"]
    HubPtk["Hub PTK (derived via MLS export or HKDF, LABEL_HUB_PTK)"]

    HubKey --- HubWrap
    HubKey --- HubEvent
    HubKey --- HubPtk

    Sframe["SFrame Call Secrets (per-call, LABEL_SFRAME_CALL_SECRET)"]
    SframeBase["SFrame Base Key (LABEL_SFRAME_BASE_KEY)"]
    SframeSend["Per-participant Send Keys (HKDF with participant index)"]

    HubPtk --- Sframe
    Sframe --- SframeBase
    SframeBase --- SframeSend

    RecoveryGroup["Recovery Group (EP09) — K-of-N Shamir threshold"]
    RecoveryShares["N shares of PUK seed, each HPKE-wrapped to a holder (LABEL_RECOVERY_GROUP_SHARE_WRAP)"]
    RecoveryPukWrap["Reconstructed PUK seed HPKE-wrapped to recovering user (LABEL_RECOVERY_PUK_SEED_WRAP)"]
    RecoveryLiveness["Holder liveness proof (Ed25519-signed, LABEL_RECOVERY_LIVENESS_PROOF)"]
    RecoveryContribute["Share contribution in session (Ed25519-signed, LABEL_RECOVERY_SHARE_CONTRIBUTE)"]

    PUK --- RecoveryGroup
    RecoveryGroup --- RecoveryShares
    RecoveryGroup --- RecoveryPukWrap
    RecoveryGroup --- RecoveryLiveness
    RecoveryGroup --- RecoveryContribute

    AuditKey["Audit User Key (per-user, 32 bytes, AES-256-GCM)"]
    AuditKeyWrap["HPKE-wrapped to each admin (LABEL_AUDIT_USER_KEY_WRAP)"]
    AuditDetails["Audit log details JSONB (LABEL_AUDIT_DETAILS) — crypto-shredded on erasure"]

    DeviceKeys --- AuditKey
    AuditKey --- AuditKeyWrap
    AuditKey --- AuditDetails
```

### PIN-Protected Device Key Storage

Device private keys are stored encrypted at rest on each platform:

| Platform | Storage | Encryption |
|----------|---------|------------|
| Desktop (Tauri) | Owner-only 0600 file, written atomically (`apps/desktop/src/vault.rs`) | Argon2id (64MB/3/4) → AES-256-GCM |
| iOS | Keychain (kSecAttrAccessibleWhenUnlockedThisDeviceOnly) | Argon2id → AES-256-GCM + Secure Enclave |
| Android | EncryptedSharedPreferences (Keystore-backed) | Argon2id → AES-256-GCM + Android Keystore |

> **Desktop device-key storage (#3207)**: Stronghold is removed. The desktop keeps the Argon2id passphrase envelope in an owner-only (0600) file in the app data directory, written atomically (`apps/desktop/src/vault.rs`). An attacker holding the disk faces one production-cost Argon2id run per guess; there is no OS-keychain wrap. The failed-unlock counter is persisted beside the envelope.

PIN/passphrase requirements: minimum 8 decimal digits (numeric PIN) or alphanumeric passphrase (8+ characters with at least one letter). Old 6-digit PINs are no longer accepted by `is_valid_credential()` in `packages/crypto/src/device_keys.rs`.

KDF: Argon2id (64MB memory cost, 3 iterations, 4 parallelism) — GPU/ASIC resistant. Stored format:

```json
{
  "v": 2,
  "salt": "<hex, 32 chars>",
  "argon2_m_cost": 65536,
  "argon2_t_cost": 3,
  "argon2_p_cost": 4,
  "nonce": "<hex, 24 chars>",
  "ciphertext": "<hex>",
  "state": {
    "deviceId": "...",
    "signingPubkeyHex": "...",
    "encryptionPubkeyHex": "..."
  }
}
```

The `state` field contains only public values. Private key material is inside the `ciphertext` blob.

---

## HPKE Envelope Format

All key wrapping uses HPKE (RFC 9180) with the following suite:

- **KEM**: DHKEM(X25519, HKDF-SHA256)
- **KDF**: HKDF-SHA256
- **AEAD**: AES-256-GCM

### Wire Format

```json
{
  "enc": "<lowercase hex — 32-byte HPKE encapsulated key>",
  "ct": "<lowercase hex — AEAD ciphertext>"
}
```

- `enc`: HPKE encapsulated shared secret (KEM output)
- `ct`: AES-256-GCM ciphertext with authentication tag

An envelope has no version field and no label identifier. The label and AAD are fixed by the *shape* of what is being sealed or opened (`packages/crypto/src/shape.rs`), so no host chooses them. The full table is in [the protocol specification, §2.2](../protocol/crypto/labels-and-envelopes.md).

### Label Enforcement (Albrecht Defense)

Every HPKE operation is bound to a domain separation label as its HPKE `info`:

1. The receiver names the shape it is opening; the crate supplies the label and AAD
2. HPKE open runs with that label as `info`
3. An envelope sealed under any other label, key or AAD fails the AEAD with the same opaque error

This prevents cross-context key reuse attacks (e.g., using a note key envelope to decrypt a message).

---

## Domain Separation Labels

All domain separation labels are defined in `packages/protocol/crypto-labels.json` (source of truth) and generated to TypeScript, Swift, Kotlin, and Rust via codegen. Labels are registered in `packages/crypto/src/labels.rs` at stable indices: append at the end, never reorder, never reuse a tombstone. The index is a pinned identity used for membership, not a wire field. Index 53 is a tombstone (removed `LABEL_ECIES_V2_SALT`). See the JSON file for the current count.

| Range | Category | Examples |
|-------|----------|----------|
| 0–3 | Key wrapping | `LABEL_NOTE_KEY`, `LABEL_FILE_KEY`, `LABEL_HUB_KEY_WRAP`, `LABEL_FILE_METADATA` |
| 4–7 | Content encryption | `LABEL_MESSAGE`, `LABEL_CALL_META`, `LABEL_TRANSCRIPTION`, `LABEL_SHIFT_SCHEDULE` |
| 8–12 | HKDF/KDF | `HKDF_SALT`, `HKDF_CONTEXT_NOTES`, `HKDF_CONTEXT_DRAFTS`, `HKDF_CONTEXT_EXPORT`, `LABEL_HUB_EVENT` |
| 13 | Key agreement | `LABEL_DEVICE_PROVISION` |
| 14–16 | SAS/Auth | `SAS_SALT`, `SAS_INFO`, `AUTH_PREFIX` |
| 17–21 | HMAC prefixes | `HMAC_PHONE_PREFIX`, `HMAC_IP_PREFIX`, `HMAC_KEYID_PREFIX`, `HMAC_SUBSCRIBER`, `HMAC_PREFERENCE_TOKEN` |
| 22–23 | Recovery/Backup | `RECOVERY_SALT`, `LABEL_BACKUP` |
| 24–25 | Server identity | `LABEL_SERVER_NOSTR_KEY`, `LABEL_SERVER_NOSTR_KEY_INFO` |
| 26–27 | Push notifications | `LABEL_PUSH_WAKE`, `LABEL_PUSH_FULL` |
| 28–34 | CMS | `LABEL_CONTACT_ID`, `LABEL_CASE_FIELDS`, `LABEL_BLIND_INDEX_KEY`, etc. |
| 35–40 | CMS HMAC | `HMAC_CONTACT_NAME`, `HMAC_CASE_STATUS`, etc. |
| 41–45 | PUK | `LABEL_PUK_SIGN`, `LABEL_PUK_DH`, `LABEL_PUK_SECRETBOX`, `LABEL_PUK_WRAP_TO_DEVICE`, `LABEL_PUK_PREVIOUS_GEN` |
| 46 | Device auth | `LABEL_DEVICE_AUTH` |
| 47–48 | Items key/epoch | `LABEL_ITEMS_KEY_EXPORT`, `LABEL_NOTE_EPOCH_KEY` |
| 49 | Hub PTK | `LABEL_HUB_PTK_PREV_GEN` |
| 50–51 | SFrame | `LABEL_SFRAME_CALL_SECRET`, `LABEL_SFRAME_BASE_KEY` |
| 52 | MLS | `LABEL_MLS_PROVISION` |
| 53 | *(tombstone)* | Removed — was `LABEL_ECIES_V2_SALT` |
| 54–56 | Salts/derivation | `LABEL_PROVISIONING_SALT`, `LABEL_BLIND_INDEX_FIELD`, `LABEL_HUB_PTK` |
| 57–68 | Server/hub/misc | `LABEL_WS_CHALLENGE`, `LABEL_SERVER_SIGNING_KEY`, `LABEL_SERVER_EVENT_ENCRYPTION_KEY`, `LABEL_HUB_EVENT_EPOCH`, etc. |
| 69–71 | Audit keys | `LABEL_AUDIT_USER_KEY_WRAP`, `LABEL_ERASURE_OVERRIDE_SIG`, `LABEL_AUDIT_DETAILS` |
| 101 | Audit key server seal | `LABEL_AUDIT_USER_KEY_SERVER_SEAL` (server-held AES-GCM copy of the audit key, AAD binds the user) |
| 72 | Device wipe | `LABEL_DEVICE_WIPE_SIG` |
| 73–76 | Recovery group (EP09) | `LABEL_RECOVERY_GROUP_SHARE_WRAP`, `LABEL_RECOVERY_PUK_SEED_WRAP`, `LABEL_RECOVERY_SHARE_CONTRIBUTE`, `LABEL_RECOVERY_LIVENESS_PROOF` |
| 77–79 | Role/hub/team encryption | `LABEL_PLATFORM_ROLE_NAME_ENCRYPT`, `LABEL_PLATFORM_ROLE_DESC_ENCRYPT`, `LABEL_HUB_ROLE_ENCRYPT` |
| 80 | SAS emoji (EP02) | `LABEL_SAS_DERIVE` |
| 85–87 | Org structure encryption | `LABEL_TEAM_ENCRYPT`, `LABEL_TAG_ENCRYPT`, `LABEL_ENTITY_TYPE_DEFINITION` |

**Rule**: Never use raw string literals for crypto contexts. Always use the generated label constants.

---

## Sigchain (Append-Only Identity Log)

Each user has a sigchain — an append-only, hash-chained log of device authorization records. The sigchain is the authoritative record of which devices are authorized to act on behalf of a user.

### Link Structure

```json
{
  "id": "<uuid>",
  "seq": 0,
  "prevHash": null,
  "entryHash": "<SHA-256 hex, 64 chars>",
  "signerDeviceId": "device-uuid",
  "signerPubkey": "<Ed25519 pubkey hex, 64 chars>",
  "signature": "<Ed25519 signature hex, 128 chars>",
  "timestamp": "2026-05-02T12:00:00Z",
  "payloadJson": "{\"type\":\"add-device\",\"deviceId\":\"...\",\"signingPubkey\":\"...\",\"encryptionPubkey\":\"...\"}"
}
```

### Properties

- **Hash-chained**: Each entry's `entryHash` includes the `prevHash`, creating a tamper-evident chain
- **Ed25519-signed**: Each entry is signed by the device that created it
- **Payload is canonical JSON**: Sorted keys for deterministic hashing
- **Verification**: `verify_sigchain(links)` returns `SigchainVerifiedState` with the set of currently authorized devices

### Sigchain Payloads

| Type | Purpose |
|------|---------|
| `add-device` | Authorize a new device (signing + encryption pubkeys) |
| `remove-device` | Deauthorize a device (revocation) |
| `rotate-puk` | Record PUK generation rotation |

> **Note:** The backend enforces sequence monotonicity, prevHash linkage, **and Ed25519 signature verification** on each sigchain entry before accepting it.

---

## Per-User Key (PUK) and Cascading Lazy Key Rotation (CLKR)

PUK provides a user-level key hierarchy that supports forward secrecy through key rotation without requiring online re-encryption of all historical data.

### PUK Seed and Subkeys

Each PUK generation starts with a random 32-byte seed. Three subkeys are derived:

| Subkey | Derivation | Purpose |
|--------|-----------|---------|
| PUK Signing | `HMAC-SHA256(seed, LABEL_PUK_SIGN)` | Signing PUK-level operations |
| PUK DH | `HMAC-SHA256(seed, LABEL_PUK_DH)` | Key agreement for PUK-level wrapping |
| PUK Secretbox | `HMAC-SHA256(seed, LABEL_PUK_SECRETBOX)` | Symmetric encryption of CLKR chain links |

### CLKR Chain

On PUK rotation (e.g., device removal):

1. Generate new seed for generation N+1
2. Encrypt old seed (gen N) with new secretbox key (gen N+1) → chain link
3. HPKE-wrap new seed for each remaining authorized device
4. Publish sigchain entry recording the rotation

To decrypt historical data encrypted under an older PUK generation, walk the CLKR chain backwards from the current generation to the target generation.

### Items Key

Derived from PUK via HKDF export (`LABEL_ITEMS_KEY_EXPORT`). Used as an intermediate key for per-note encryption — avoids exposing the PUK seed directly in content encryption operations.

---

## E2EE Encryption Flows

### Per-Note Encryption

1. Generate random 32-byte `note_key`
2. Encrypt content with AES-256-GCM using `note_key`
3. HPKE-wrap `note_key` for author's X25519 pubkey (label: `LABEL_NOTE_KEY`)
4. HPKE-wrap `note_key` for each admin reader of the hub (label: `LABEL_NOTE_KEY`) — see "Who 'each admin' is" below
5. Store: `{ encryptedContent, authorEnvelope, adminEnvelopes[], authorPubkey, createdAt }`

**Forward secrecy**: Each note uses a unique random key. Compromising a device key does not reveal note content without also obtaining the per-note HPKE envelopes.

> **Note on 3-tier envelopes:** A 3-tier envelope model (`summary`/`fields`/`pii`) exists in `apps/worker/lib/envelope-recipients.ts` for entity records (cases/contacts), but **notes use the simpler 2-envelope model** (author + admin). See [Security Gaps](SECURITY_GAPS_AND_ROADMAP.md#14-3-tier-envelope-encryption-low).

**Who "each admin" is.** The admin readers of a hub are the registered device X25519 keys of every member of that hub who holds the admin minimum (`settings:manage` + `notes:read-all`), plus the hub's optional escrow key. A client asks the server (`GET /api/hubs/:hubId/readers?purpose=admin`) and the crate decides what to do with the answer (`readers::resolve_admin_readers`: malformed keys dropped, duplicates removed, an empty set refused); see `docs/protocol/crypto/reader-sets-and-rewrap.md`. The instance-wide `ADMIN_DECRYPTION_PUBKEY` is **not** a reader of hub content: a hub admin who is not the platform operator reads every note, message, record and comment of their hub, and the platform operator reads none of it (D1). Sealing to that one env key was the earlier model and a hub whose admin was not the key holder could not read its own notes (#1683); hub content is sealed to the hub's reader set (`readersFor(hub, purpose)`) and the key survives only for instance-level data that has no hub. A write that resolves an empty admin set is refused, never sealed to a substitute key.

### Per-Message Encryption

Same pattern as notes but with label `LABEL_MESSAGE`. Server encrypts inbound webhook messages (SMS/WhatsApp/Signal) immediately on receipt, discards plaintext.

### Sealed Tiers: The DEK Commitment (Format 2)

A format-2 document tier is one content blob under a fresh DEK, plus one HPKE header per reader group wrapping that DEK (wire spec §2). A header re-wrap (a revocation, a new reader) replaces only headers, so whoever re-wraps decides what the next reader's header contains. A header wrapping a different key would leave that reader unable to open the tier.

**The server cannot check this, and is not asked to.** It holds no key. A commitment attached by the re-wrapping client would be that client's own claim, so the server could not use it to tell a good header from a wrong one. **Readers verify** (#3674):

- At seal the crate computes `commit = HKDF-SHA256(salt = LABEL_V2_DEK_COMMIT, ikm = DEK, info = content_aad)`, 32 bytes. `content_aad` names the document and the tier.
- The blob is `u16be(format) ‖ commit ‖ nonce ‖ ct ‖ tag`, and its AES-256-GCM AAD is `content_aad ‖ commit`, so the commitment cannot be swapped.
- Every DEK opened from a header is compared with the blob's commitment in constant time: on open, and in the re-wrap and add-reader operations before they return a header. A mismatch is the closed code `header_key_mismatch`.
- A device that meets it shows a key alert. The server's audit entry for that header's write names who wrote it, and a reader of another header of the tier repairs it with the `via` re-wrap.

The server passes the commitment to the re-wrapping device with its work item, because a re-wrap is given headers, not the blob. A server that passes a wrong one only makes the device refuse to re-wrap; it cannot make a reader accept a key, since every open checks the commitment inside the blob.

**Limits.** The `via` re-wrap the server accepts moves a header to a later epoch of its group, so a bad header posted at the current epoch is repaired after that group's next rotation, and only on a tier with a second header the repairer holds. The commitment shows that a header wraps the blob's key; it says nothing about who the header's recipient is, which the reader rules and write guards decide.

### Hub Key Rotation on Member Departure

The hub key is replaced when someone who held it leaves (PROTOCOL.md §2.7 "Key Rotation"). The departure itself — removal, erasure, a re-distribution that drops a holder — sets `hubs.hub_key_rotation_due` in the transaction that revokes the wrap; a deactivated or deleted member still holding a wrap counts too. A manager's device then generates a fresh random key (never derived from the old one or any identity key), wraps it under `LABEL_HUB_KEY_WRAP` for **exactly** the hub's current members with a device key, re-seals every hub-sealed value (tag labels/categories, team names/descriptions, hub role names/descriptions) under it, and installs all of it with one compare-and-set write (`POST /api/hubs/:hubId/key/rotate`). The server refuses a wrap for a non-member, a set that leaves a member out (so no admin can be orphaned), and a re-seal that misses or misstates any stored value.

Each rotation leaves a two-part statement under `LABEL_HUB_KEY_ROTATION`: `check` = `{hubId, epoch}` sealed under the new key, and `proof` = `{hubId, epoch, check}` sealed under the old key. A member's device adopts a rotated key only if `proof` opens under the key it holds and its new wrap opens to a key that opens `check`. The server never holds a hub key, so it cannot make a device adopt a key it chose. What rotation cannot do is take back what a departed member already copied; it guarantees they cannot open anything stored or sealed after it. Mobile clients load the current key at unlock and do not yet adopt a rotation mid-session (#2831).

### Hub Event Encryption (Server-Published WebSocket Events)

The server publishes WebSocket events encrypted under a key derived from `SERVER_SECRET` (not the hub key directly). The derivation uses epoch-based forward secrecy:

1. Derive `event_key = HKDF-SHA256(ikm=SERVER_SECRET, salt=LABEL_SERVER_EVENT_ENCRYPTION_KEY, info=lp(LABEL_SERVER_EVENT_ENCRYPTION_KEY_INFO) ‖ lp(hubId) ‖ u64be(epoch), 32)` (`packages/crypto/src/events.rs`)
   - Epoch = `floor(unix_timestamp / 86400)` — key changes every 24 hours
   - `hubId` scopes the key per-hub for isolation
2. Pad event JSON to a power-of-2 bucket (minimum 512B): `[4-byte LE length][plaintext][random padding]`
3. Encrypt padded bytes with AES-256-GCM using `event_key`, a random 12-byte nonce and AAD `lp(LABEL_HUB_EVENT_EPOCH) ‖ lp(hubId) ‖ u32be(kind) ‖ u64be(epoch)`, which binds hub, event kind and epoch
4. Wire format: `hex(nonce || ciphertext)`

Clients receive the server event key (current + previous epoch) via `GET /api/auth/me` (`serverEventKeys`: one entry per member hub, current and previous epoch). The key is distinct from the server's event signing key — separate derivation labels enforce cryptographic independence (Albrecht defense, H1/H5 hardening).

**WebSocket authentication**: Clients authenticate to the built-in WebSocket endpoint using the same session token or signed auth token used for REST API requests. Only authenticated clients receive events. The server handles all event publishing — clients cannot inject events.

### Voice E2EE (SFrame)

> **Status (planned, not shipped):** No client encrypts SFrame frames today. SFrame is planned for **app-to-app calls only** (volunteer↔volunteer, volunteer↔admin), keyed **per call** with a call key sealed to the participants' per-hub user groups (#2961). **Hotline calls are hop-by-hop DTLS-SRTP**, because the PBX has to decrypt to transcode, mix, handle DTMF and take voicemail. The MLS-exporter and hub-PTK key sources described below are being replaced by "open the sealed call key". Part of #2973.

The current key schedule in `packages/crypto/src/sframe.rs`:

1. Derive call secret from the hub PTK via `derive_call_secret_from_ptk` (`sframe.rs`) (label: `LABEL_SFRAME_CALL_SECRET`)
2. Derive SFrame base key (label: `LABEL_SFRAME_BASE_KEY`)
3. Derive per-participant send keys using participant index

> **Note:** SFrame key derivation and the frame primitives (`sframe_encrypt` / `sframe_decrypt`, AES-256-GCM in the RFC 9605 wire format) exist in the crate, but **no client encrypts media frames with them yet**. See [Security Gaps](SECURITY_GAPS_AND_ROADMAP.md#13-sframe-voice-e2ee-low).

---

## MLS (RFC 9420) — retired

> **Status:** MLS is retired in favour of the reader-group model (#2961). Its crate code (`packages/crypto/src/mls.rs`, the `mls` feature and the `openmls` dependency) was removed in #3203. The text below is a historical description.

MLS group management was built on OpenMLS 0.9 (`openmls_rust_crypto`), behind a default-off `mls` Cargo feature.

- **Ciphersuite**: `MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519`
- **Operations**: Group creation, key package generation, member add, welcome processing, self-update, epoch secret export
- **Hub PTK derivation**: `derive_hub_ptk(export_secret, hub_id)` for hub-specific symmetric keys
- **SFrame integration**: `derive_call_secret_from_mls` in `sframe.rs` accepts an MLS exporter secret as a call-secret source; this is being replaced by sealed per-call keys (see Voice E2EE above)

> **Note:** MLS is implemented in the crypto crate and backend routes exist, but **client-side MLS integration** (automatic group creation on hub create, key package upload) may not be fully active. See [Security Gaps](SECURITY_GAPS_AND_ROADMAP.md#22-mls-client-side-integration-low).

---

## Payload Padding (Traffic Analysis Mitigation)

All hub event payloads are padded to a power-of-2 bucket before encryption to resist ciphertext-length traffic analysis. Implemented in `packages/crypto/src/padding.rs`, applied by `packages/crypto/src/events.rs` (the worker calls it through FFI from `apps/worker/lib/ws-events.ts`).

### Padding Format

```
[4-byte LE actual-length][plaintext][random padding bytes]
```

### Bucket Sizes

Minimum bucket is 512 bytes. Buckets double: 512, 1024, 2048, 4096, 8192, …

An observer sees only the bucket size (a power of 2), not the actual payload length. For example, a 300-byte payload and a 500-byte payload both appear as 512 bytes on the wire.

### Scope

Padding applies to WebSocket hub events. It does NOT currently apply to note/message/transcription API payloads — those arrive over HTTPS with TLS-layer encryption.

---

## WebSocket Key Separation (Signing vs. Encryption)

The server has two cryptographically independent keys derived from `SERVER_SECRET`:

| Key | Derivation label | Usage |
|-----|-----------------|-------|
| WebSocket signing key | `LABEL_SERVER_NOSTR_KEY` | Signing published WebSocket events (Ed25519) |
| Event encryption key | `LABEL_SERVER_EVENT_ENCRYPTION_KEY` | Encrypting event content (AES-256-GCM) |

Using separate labels means a signing key compromise does not compromise content confidentiality, and vice versa. This separation was introduced as the H1 hardening fix.

---

## Blind Indexing (Server-Side E2EE Search)

**Not in use:** no app or server code calls these functions, and no client sends blind-index tokens (see [Threat Model: Blind indexes](THREAT_MODEL.md#blind-indexes-as-built)).

| Function | Purpose |
|----------|---------|
| `blind_index(hub_key, field_name, value)` | Exact match index (HMAC-SHA256) |
| `date_blind_indexes(hub_key, field_name, iso_date)` | Day/week/month range indexes |
| `name_trigram_indexes(hub_key, field_name, value)` | Fuzzy name search via trigrams |

Values are canonicalized (lowercase + NFKD + strip diacritics) before indexing. Blind index keys are derived per-field from a 32-byte root the caller passes, via `derive_blind_index_key(hub_key, field_name)`. The parameter is named for the hub key, which is retired (#2961); the replacement root is the index key of the encryption v2 wire format (§2.9), which no client creates yet.

---

## Platform Compilation Targets

| Target | Build | Key Storage | Private Key Access |
|--------|-------|-------------|-------------------|
| **Desktop (Tauri)** | Native Rust, linked via `apps/desktop/Cargo.toml` path dep | 0600 vault file (`apps/desktop/src/vault.rs`) | Rust `CryptoState` — never enters webview |
| **iOS** | UniFFI XCFramework via `build-mobile.sh ios` | iOS Keychain | Static `MobileState` in Rust — never crosses to Swift |
| **Android** | UniFFI JNI `.so` via `build-mobile.sh android` | EncryptedSharedPreferences | Static `MobileState` in Rust — never crosses to Kotlin |
| **Server (Bun)** | `cdylib --features server` via `bun:ffi` | n/a | hex `String` returned across FFI (caller owns the copy) |

### Zeroization

- Secret key material is held in `zeroize::Zeroizing<>` (or a `ZeroizeOnDrop` struct), never a bare `[u8; 32]`. A bare array is `Copy`: replacing a map entry, an early `?` return, or a plain drop leaves a duplicate in freed heap/stack, which a swap file, crash dump or hibernation image can capture. The wrapper wipes on **every** exit path; a trailing `key.zeroize()` after a fallible call does not (the wrong-PIN path of `decrypt_with_pin` / `unlock_device_keys` returned before it ran, leaving the Argon2id KEK behind).
- Hex-encoded secrets are decoded through `encryption::secret_from_hex`, which wipes the intermediate `Vec` as well as the result.
- `MobileState` holds hub keys, server-event keys, the ephemeral ECDH secret and the wake key as `Zeroizing`, and clears them on `mobile_lock()`. Replacing a hub key drops, and so wipes, the old one.
- Library state: `aes` is built with its `zeroize` feature (wipes the expanded AES key schedule — a full copy of the key — of every AEAD call) and `argon2` with its `zeroize` feature (wipes the PIN-derived working memory). `tests/zeroize_key_material.rs` fails to compile if either is dropped.
- Not wiped, by construction: `hmac`/`hkdf` internal key pads (no zeroize support in the pinned versions), and any secret returned across the UniFFI / `bun:ffi` boundary as a hex `String` (the caller owns that copy).
- Desktop `CryptoState` zeroizes on session lock

---

## Device Provisioning

New device onboarding uses ephemeral ECDH with SAS (Short Authentication String) verification:

1. New device generates ephemeral keypair, creates provisioning room
2. Primary device scans QR code or enters short code
3. Both devices compute ECDH shared secret
4. SAS: `HKDF(shared_x, salt="llamenos:sas", info="llamenos:provisioning-sas", len=4)` → 6-digit code displayed as "XXX XXX"
5. User visually verifies SAS match on both devices
6. Primary encrypts device secrets with derived symmetric key, sends via provisioning room
7. New device decrypts and stores keys with user-chosen PIN

---

## SAS Emoji Verification (EP02)

Separate from provisioning SAS, the emoji verification flow is used to confirm that two devices are communicating with each other's genuine Ed25519 signing keys — not an impersonator. This is relevant during device linking, admin verification, and recovery group enrollment.

### Protocol

1. Both parties exchange their Ed25519 signing pubkeys and agree on a random session nonce
2. Each party independently computes:
   ```
   key_material = HKDF-SHA256(
     ikm    = min(pk_a, pk_b) ∥ max(pk_a, pk_b) ∥ nonce,
     salt   = <empty>,
     info   = LABEL_SAS_DERIVE,
     length = 10 bytes
   )
   ```
3. Each byte maps directly to an index 0-255, selecting an emoji from the 256-entry table (animals, plants, food, objects, transport, symbols, and more). There is no modular bias: the table is exactly 256 entries
4. Both parties display the same 10-emoji sequence; user visually confirms they match

### Security Properties

- **Canonical ordering**: `min(pk) ∥ max(pk)` prevents role-confusion attacks — both parties produce the same input regardless of which initiated the session
- **256-entry table**: 10 indices from 256 emoji = 80 bits of entropy (256^10 ≈ 1.2 × 10^24 possible sequences)
- **Out-of-band**: Comparison must happen over a trusted channel (in-person, video call) — the protocol cannot verify itself

### Emoji Table

The 256-entry table is defined as a constant in `packages/crypto/src/sas.rs` (`SAS_EMOJI_TABLE`). The table uses unambiguous emoji with distinct appearances (no lookalikes). Generated constants are available in all platforms via codegen.

---

## Auth Token Format (Ed25519)

```json
{
  "pubkey": "<Ed25519 pubkey hex, 64 chars>",
  "timestamp": 1714651200000,
  "token": "<Ed25519 signature hex, 128 chars>"
}
```

Message bound to: `timestamp_ms || method || path`. Validated with 5-minute window. Sent as `Authorization: Bearer <json>`.

---

## Dependency Audit Notes

| Crate | Version | Audit Status |
|-------|---------|-------------|
| `hpke` | 0.15 | RustCrypto ecosystem, widely reviewed |
| `ed25519-dalek` | 3 | Audited, constant-time |
| `x25519-dalek` | 3 | Audited, constant-time |
| `x-wing` | 0.1.1 | Hybrid post-quantum KEM (X25519 + ML-KEM) |
| `argon2` | 0.6 | RustCrypto |
| `aes-gcm` | 0.10 | RustCrypto, AES-NI hardware acceleration |

All dependencies use `Cargo.lock` for reproducible builds. The `packages/crypto/` crate is the single audit target for all cryptographic operations across all platforms.

---

## Revision History

| Date | Version | Changes |
|------|---------|---------|
| 2026-12-29 | 1.5 | Added the format-2 DEK commitment: readers verify that a header wraps the blob's key (`header_key_mismatch`), the server does not (#3674) |
| 2026-05-18 | 1.4 | EP01–EP09 update: added Shamir secret sharing primitive (recovery groups); added audit_key.rs module (per-user AES-256-GCM audit key, crypto-shredding on erasure); added erasure.rs module (LABEL_ERASURE_OVERRIDE_SIG, LABEL_DEVICE_WIPE_SIG); added SAS emoji verification section (EP02, LABEL_SAS_DERIVE, 7 emoji from 64-entry table); updated key hierarchy diagram with recovery group keys and audit keys; updated label count to 87 (JSON source) / 80 active Rust registry (indices 0-80, tombstone at 53); added label rows 69-80 and JSON-only labels to domain separation table |
| 2026-05-12 | 1.3 | All 69 domain separation labels now in Rust registry (was 57); sigchain server-side Ed25519 validation now implemented; updated section headers and notes to reflect PR #288 fixes |
| 2026-05-11 | 1.2 | Updated domain separation label count (69 defined, 57 in Rust registry); added Stronghold/Store clarification; added SFrame completeness note; added 3-tier envelope clarification; added sigchain server-side validation note; added MLS client integration note; added Security Gaps cross-references |
| 2026-05-03 | 1.1 | Post-hardening update: Argon2id (64MB/3/4) replaces PBKDF2 for PIN/passphrase; min 8 digits or alphanumeric passphrase; XChaCha20-Poly1305 for hub events (was misattributed); per-hub epoch-based event key rotation (24h); power-of-2 payload padding section; WebSocket auth + built-in endpoint; WebSocket signing/encryption key separation; MLS always-on (feature flag removed) |
| 2026-05-02 | 1.0 | Initial document — consolidated from protocol spec, crate source, and CLAUDE.md |
