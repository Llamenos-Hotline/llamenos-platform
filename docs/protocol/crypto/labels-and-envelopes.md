# Llamenos Protocol: Cryptographic operations: labels and envelopes

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

## 2. Cryptographic Operations

All cryptographic operations in Llamenos use domain separation constants to prevent cross-context key reuse attacks. These constants are the canonical source of truth.

### 2.1 Domain Separation Constants

Every HPKE operation, HKDF context, HMAC key, and signature binding uses a unique context string from this list. Clients MUST use these exact strings. Using raw string literals instead of these constants is a protocol violation.

> **Note:** The authoritative source of truth for all domain separation constants is `packages/protocol/crypto-labels.json`. The tables below list the most commonly used labels. Refer to the source file for the complete and current count.

#### Label Registry

`LABEL_REGISTRY` (`packages/crypto/src/labels.rs`) lists every label string at a fixed index. **The index is not on the wire:** no envelope, signature or stored record carries it, and an implementation never needs it to interoperate. The crate uses the registry for membership: sealing under a label that is not registered is refused.

The index is the label's pinned identity. A new label is appended at the **end**; an existing index is never reordered, removed or reused, and a retired label leaves a tombstone (index 53 is one). `packages/crypto/label-registry.wire.snapshot` pins every index-to-string pair, and the crate's tests fail on any other change. `crypto-labels.json` is the source of the label **strings** only: its member order does not match the registry.

#### Device Authentication

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_DEVICE_AUTH` | `llamenos:device-auth:v1` | Ed25519 device auth token message prefix (Phase 6) |
| `AUTH_PREFIX` | `llamenos:auth:` | Schnorr auth token message prefix (legacy) |

#### HPKE Key Wrapping Labels

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_NOTE_KEY` | `llamenos:note-key` | Per-note symmetric key wrapping (V2 forward secrecy) |
| `LABEL_FILE_KEY` | `llamenos:file-key` | Per-file symmetric key wrapping |
| `LABEL_FILE_METADATA` | `llamenos:file-metadata` | File metadata wrapping |
| `LABEL_HUB_KEY_WRAP` | `llamenos:hub-key-wrap` | Hub key distribution wrapping |

#### Content Encryption Labels

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_TRANSCRIPTION` | `llamenos:transcription` | Server-side transcription encryption |
| `LABEL_MESSAGE` | `llamenos:message` | E2EE message encryption |
| `LABEL_CALL_META` | `llamenos:call-meta` | Encrypted call record metadata |
| `LABEL_SHIFT_SCHEDULE` | `llamenos:shift-schedule` | Encrypted shift schedule details |

#### HKDF Derivation Labels

| Constant | Value | Purpose |
|----------|-------|---------|
| `HKDF_SALT` | `llamenos:hkdf-salt:v1` | Legacy symmetric key derivation salt |
| `HKDF_CONTEXT_NOTES` | `llamenos:notes` | Legacy V1 note encryption context |
| `HKDF_CONTEXT_DRAFTS` | `llamenos:drafts` | Draft encryption context |
| `HKDF_CONTEXT_EXPORT` | `llamenos:export` | Export encryption context |
| `LABEL_HUB_EVENT` | `llamenos:hub-event` | Hub event HKDF derivation from hub key |

The signal-notifier derives both of its keys from its own at-rest secret, which the app server does not hold: HKDF-SHA256 with `HKDF_SALT` as the salt and one of these as `info`.

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_SIGNAL_NOTIFIER_STORE_KEY` | `llamenos:signal-notifier-store-key:v1` | Key that encrypts Signal identifiers at rest |
| `LABEL_SIGNAL_NOTIFIER_HANDLE_KEY` | `llamenos:signal-notifier-handle-key:v1` | HMAC-SHA256 key for the `identifierHash` issued to the app server, over a fresh 32-byte nonce (not kept) ‖ the normalized identifier |

#### ECDH Key Agreement

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_DEVICE_PROVISION` | `llamenos:device-provision` | Device provisioning ECDH shared key derivation (HKDF info) |

#### SAS Verification

| Constant | Value | Purpose |
|----------|-------|---------|
| `SAS_SALT` | `llamenos:sas` | SAS HKDF salt for provisioning verification |
| `SAS_INFO` | `llamenos:provisioning-sas` | SAS HKDF info parameter |

#### PUK (Per-User Key) Labels

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_PUK_SIGN` | `llamenos:puk:sign:v1` | PUK signing key derivation |
| `LABEL_PUK_DH` | `llamenos:puk:dh:v1` | PUK Diffie-Hellman key derivation |
| `LABEL_PUK_SECRETBOX` | `llamenos:puk:secretbox:v1` | PUK symmetric encryption |
| `LABEL_PUK_WRAP_TO_DEVICE` | `llamenos:puk:wrap:device:v1` | PUK wrapping for device distribution |
| `LABEL_PUK_PREVIOUS_GEN` | `llamenos:puk:prev-gen:v1` | Previous PUK generation chain link |

#### Push Notification Labels

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_PUSH_WAKE` | `llamenos:push-wake` | Push notification wake key encryption |
| `LABEL_PUSH_FULL` | `llamenos:push-full` | Push notification full content encryption |

#### CMS (Case Management) Labels

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_CONTACT_ID` | `llamenos:contact-identifier` | Contact identifier encryption |
| `LABEL_CONTACT_PROFILE` | `llamenos:contact-profile` | Contact profile data encryption |
| `LABEL_CASE_SUMMARY` | `llamenos:case-summary` | Case summary encryption |
| `LABEL_CASE_FIELDS` | `llamenos:case-fields` | Case custom field encryption |
| `LABEL_CASE_COMMENT` | `llamenos:case-comment` | Case comment (timeline interaction) encryption — §2.18 |

#### HMAC Domain Separation

| Constant | Value | Purpose |
|----------|-------|---------|
| `HMAC_PHONE_PREFIX` | `llamenos:phone:` | Phone number hashing prefix |
| `HMAC_IP_PREFIX` | `llamenos:ip:` | IP address hashing prefix |
| `HMAC_BAN_PREFIX` | `llamenos:ban:` | Ban-list hashing prefix (§2.10 Ban Hashing) |
| `HMAC_MESSAGING_CONTACT_PREFIX` | `llamenos:messaging-contact:` | Messaging thread hashing prefix (§2.10 Messaging Thread Hashing) |
| `HMAC_KEYID_PREFIX` | `llamenos:keyid:` | Key identification hashing prefix |
| `HMAC_ERASED_ACTOR_PREFIX` | `llamenos:erased-actor:v1:` | Server's erased-actor marker, `HMAC-SHA256(HMAC_SECRET, prefix ‖ pubkey)` |
| `HMAC_SERVER_SECRET_CHECK_PREFIX` | `llamenos:server-secret-check:v1:` | Fingerprint of a server secret, `HMAC-SHA256(secret, prefix ‖ name)` (§2.10 Server Secret Checks) |
| `HMAC_SUBSCRIBER` | `llamenos:subscriber` | Retired (#2261): subscribers are hashed under `HMAC_MESSAGING_CONTACT_PREFIX`; the slot stays so the registry keeps its indices |
| `HMAC_PREFERENCE_TOKEN` | `llamenos:preference-token` | Preference token HMAC key |

#### Recovery / Backup

| Constant | Value | Purpose |
|----------|-------|---------|
| `RECOVERY_SALT` | `llamenos:recovery` | Recovery key PBKDF2 fallback salt (legacy) |
| `LABEL_BACKUP` | `llamenos:backup` | Generic backup encryption |

#### Server WebSocket Identity

| Constant | Value | Purpose |
|----------|-------|---------|
| `LABEL_SERVER_NOSTR_KEY` | `llamenos:server-nostr-key` | HKDF salt for server WebSocket keypair derivation |
| `LABEL_SERVER_NOSTR_KEY_INFO` | `llamenos:server-nostr-key:v1` | HKDF info parameter (versioned for rotation) |

### 2.2 HPKE Envelope Encryption

HPKE (Hybrid Public Key Encryption, RFC 9180) wraps a symmetric key, or a short payload, for one recipient. The reference implementation is `packages/crypto/src/hpke_envelope.rs` (the envelope) and `packages/crypto/src/shape.rs` (what each envelope is sealed under).

#### Algorithm

```
Mode:      Base (anonymous sender), single-shot
Suite:     DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + AES-256-GCM
KEM ID:    0x0020 (X25519)
KDF ID:    0x0001 (HKDF-SHA256)
AEAD ID:   0x0002 (AES-256-GCM)
info:      UTF-8(label), fixed by the shape
aad:       bytes fixed by the shape, possibly empty
```

#### Wire Format

An envelope has two fields and nothing else:

```json
{
  "enc": "<lowercase hex: HPKE encapsulated key, 32 bytes>",
  "ct":  "<lowercase hex: AEAD ciphertext, 16-byte tag included>"
}
```

There is **no version field and no label identifier**. Nothing in an envelope says which label or AAD it was sealed under: the receiver knows what it is opening and takes both from the shape.

Both fields are lowercase hex and length-checked. `enc` is 64 characters. For a 32-byte key, `ct` is exactly 96 characters (48 bytes). Uppercase, base64url, an odd length or a wrong length is rejected as `invalid_format`, never normalised.

An envelope addressed to one of several readers carries a lookup tag beside the two fields:

```typescript
interface RecipientEnvelope {
  pubkey: string  // 64 hex chars: which reader this wrap is for (a lookup tag only)
  enc: string     // as above
  ct: string      // as above
}
```

`pubkey` is not an input to HPKE: the wrap is always sealed to the reader's X25519 key. Each recipient gets its own encapsulation.

#### Shapes: label, `info` and AAD

A caller names a **shape**. The crate derives the label (the HPKE `info`) and the AAD from it, so no platform chooses either one. In the table, `label` is the shape's own label string.

| Shape | Label (`info`) | HPKE AAD (UTF-8) | Plaintext | Content-layer AAD |
|-------|----------------|------------------|-----------|-------------------|
| `note-key` | `llamenos:note-key` | `label:key-wrap` | 32-byte key | `label` |
| `file-key` | `llamenos:file-key` | `label:key-wrap` | 32-byte key | `label` |
| `file-metadata-key` | `llamenos:file-metadata` | `label:key-wrap` | 32-byte key | `label` |
| `contact-profile-key` | `llamenos:contact-profile` | `label:key-wrap` | 32-byte key | `label` |
| `contact-id-key` | `llamenos:contact-identifier` | `label:key-wrap` | 32-byte key | `label` |
| `hub-key` | `llamenos:hub-key-wrap` | `label:key-wrap` | 32-byte key | none |
| `firehose-window-key` | `llamenos:firehose:buffer-encrypt` | `label:key-wrap` | 32-byte key | `label` |
| `message-key` | `llamenos:message` | empty | 32-byte key | empty |
| `call-meta-key` | `llamenos:call-meta` | empty | 32-byte key | empty |
| `puk-seed` | `llamenos:puk:wrap:device:v1` | `label:{deviceId}` | 32-byte key | none |
| `audit-user-key` | `llamenos:audit-user-key-wrap:v1` | `label:{auditedUserPubkey}` | 32-byte key | none |
| `push-wake` | `llamenos:push-wake` | `label:push` | bytes | none |
| `push-full` | `llamenos:push-full` | `label:push` | bytes | none |
| `platform-role-name` | `llamenos:platform-role-name-encrypt:v1` | `{roleId}:name` | bytes | none |
| `platform-role-description` | `llamenos:platform-role-desc-encrypt:v1` | `{roleId}:description` | bytes | none |
| `recovery-group-share` | `llamenos:recovery-group:share-wrap:v1` | empty | bytes | none |
| `recovery-share-contribution` | `llamenos:recovery-group:share-contribute:v1` | `{sessionId}:{contributorSigningPubkey}` | bytes | none |
| `recovery-puk-seed` | `llamenos:recovery-group:puk-seed-wrap:v1` | empty | 32-byte key | none |

A value in braces is an AAD field the caller supplies. A shape takes exactly the fields shown, and each one must be non-empty and contain no `:`.

The shape name (a Tauri IPC argument) and the shape byte (a server C ABI argument) are arguments to the crate on one host. Neither is part of an envelope.

Case records and comments (§2.18), availability reasons and shift override notes (§2.19) produce the same `{enc, ct}` wraps through their own purpose-typed APIs rather than through a shape; those sections give their labels and AADs.

#### Content Layer

A shape with a content-layer AAD encrypts the content under a symmetric key and wraps that key with HPKE, one envelope per reader:

```
content = nonce(12) || AES-256-GCM(content_key, plaintext, aad = content-layer AAD) || tag(16)
```

The key is fresh for every item, except the firehose buffer window key, which seals every message buffered in its window. An empty content-layer AAD and `none` differ: `none` means the shape has no content layer.

#### Sealing and Opening

```
seal(recipient_x25519_pubkey[32], shape, aad_fields, plaintext):

  1. label, aad = from the shape and aad_fields
  2. enc, ct    = HPKE.SealBase(recipient_x25519_pubkey, info = UTF-8(label), aad, plaintext)
  3. Return { enc: hex(enc), ct: hex(ct) }

open(recipient_x25519_secret[32], shape, aad_fields, envelope):

  1. label, aad = from the shape and aad_fields (the receiver's, never the sender's)
  2. Require lowercase hex and the lengths above
  3. plaintext = HPKE.OpenBase(envelope.enc, recipient_x25519_secret, info = UTF-8(label), aad, envelope.ct)
  4. Return plaintext
```

#### Domain Separation at Decrypt (Albrecht Defense)

The label is bound into the HPKE key schedule as `info`. An envelope sealed as one shape (a note key) and opened as another (a hub key) therefore fails the AEAD, even with the right private key. A wrong label, key or AAD and a tampered ciphertext all return the same opaque `decryption_failed`; there is no separate, earlier label check.

An implementation MUST take the label and AAD from what it is opening, and MUST NOT take either from the envelope or from the server.

#### Conformance Vector

`packages/crypto/tests/fixtures/v2/hpke-wrap.json` holds one envelope for every shape, with the recipient's test key, the AAD fields, the AAD bytes and the plaintext, plus negative cases with the rejection code each must produce. It is generated by `packages/crypto/src/vectors.rs`, and `cargo test` fails if the committed file differs from what the code produces. A conforming implementation MUST open every positive and reject every negative with its code.
