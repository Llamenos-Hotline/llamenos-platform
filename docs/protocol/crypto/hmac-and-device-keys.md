# Llamenos Protocol: Cryptographic operations: HMAC, device keys and audit chain

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 2.10 HMAC Operations

#### Phone Number Hashing

```
hashPhone(phone_e164, hmac_secret_hex):
  key = hex_to_bytes(hmac_secret_hex)
  input = UTF-8("llamenos:phone:" + phone_e164)
  return hex(HMAC-SHA256(key, input))
```

#### IP Address Hashing

```
hashIP(ip_string, hmac_secret_hex):
  key = hex_to_bytes(hmac_secret_hex)
  input = UTF-8("llamenos:ip:" + ip_string)
  return hex(HMAC-SHA256(key, input))[0..24]
  // Truncated to 96 bits (24 hex chars)
```

#### Ban Hashing

The server stores a digest of a number **only if that number is banned**. A caller who is not banned is digested transiently to be compared with the ban lists and the digest is dropped. `BAN_HASH_KEY` is a file-only secret (never in the database, `.env` or a config backup).

The digest is an oblivious PRF (RFC 9497, mode `0x00` OPRF, suite `ristretto255-SHA512`), implemented once in `packages/crypto/src/ban_digest.rs` (#2759). Two parties compute it:

- **The server**, from a caller identifier it already holds (an inbound call; a call's sealed number when a volunteer bans from the call), with `Evaluate`.
- **An admin's client**, for a number the admin types, without the server ever receiving it: the client `Blind`s the number, the server `BlindEvaluate`s the blinded element (§4.47 `/evaluate`, `/search/evaluate`), and the client `Finalize`s the answer. No client holds the key, so nobody with the stored digests but not `BAN_HASH_KEY` can enumerate the (small) phone-number space offline; the evaluate endpoints are the only oracle, and they are permission-checked, rate-limited and audited.

```
banDigest(identifier, scope, ban_hash_key_hex):
  // scope = the hub id, or ":platform" for the platform (not a valid hub id)
  sk_scope = OPRF.DeriveKeyPair(seed = hex_to_bytes(ban_hash_key_hex),
                                info = UTF-8(LABEL_BAN_KEY_DERIVE + ":" + scope)).skS
  input    = UTF-8(HMAC_BAN_PREFIX + identifier)
  return hex(OPRF.Evaluate(sk_scope, input))        // 64 bytes -> 128 hex chars

client, for a typed number (refused unless E.164 `^\+\d{7,15}$`; never normalised):
  (blind, blindedElement) = OPRF.Blind(input)       // send hex(blindedElement), 32 bytes
  evaluatedElement        = <server: OPRF.BlindEvaluate(sk_scope, blindedElement)>
  phoneHash               = hex(OPRF.Finalize(input, blind, evaluatedElement))
```

`phoneHash` is the one name of this value on every platform and in every body and response. A hub's digest cannot be re-keyed to another scope: promoting a hub ban to the platform needs the number again, digested under both scopes (§4.47). Neither the ban store nor any ban request or response carries digits of the number.

**Key continuity and re-entry (#2829).** A stored digest is valid only under the `BAN_HASH_KEY` it was made with, and it can never be recomputed: the server did not keep the number, and that is the point of the OPRF. Two things therefore end a ban's enforcement, and neither may happen silently:

- the digest scheme changed (the HMAC → OPRF switch), or
- `BAN_HASH_KEY` is not the key the stored digests were made under (a key file lost and regenerated, or restored wrongly).

The server records `banKeyFingerprint(key) = hex(OPRF.Evaluate(DeriveKeyPair(seed, "LABEL_BAN_KEY_DERIVE:ban-key-fingerprint"), LABEL_BAN_KEY_FINGERPRINT))` (`"llamenos:ban-key-fingerprint:v1"`) in `ban_key_check` and compares it at every boot (`RecordsService.reconcileBanKey`). A different key makes the server **refuse to boot**, naming the operator's way out: restore the original key, or — when the replacement is deliberate — boot once with `BAN_KEY_REPLACED_ACK=<the new key's fingerprint>`. A first boot with no recorded fingerprint and bans already stored is the scheme change. In both acknowledged cases every ban is **moved** from `bans` to `ban_reentries` in one transaction: its digest is dropped, and only the non-identifying context (when, by whom, the admin's note, the cause) is kept. No migration re-digests a ban and no row is left in `bans` that reads as enforced and matches nothing; keeping the old HMAC column to match on either is not an option, as it is the enumerable value the OPRF replaces.

**Exception (#4141): the platform scope suffix.** Changing the platform's suffix from `platform` to `:platform` ends the enforcement of every platform-wide ban stored before the change, and the server does not detect it. `banKeyFingerprint` has a scope of its own, so the fingerprint is unchanged, the server boots and no row is moved to `ban_reentries`. Those rows stay in `bans` and are still listed, but match no call. The only notice is the upgrade note in `docs/OPERATOR_HANDBOOK.md`: remove the old platform-wide bans and add the numbers again. Hub bans are unaffected.

The retired bans reach the admin through the list they already read: `GET /hubs/:hubId/bans` and `GET /admin/bans` carry `reentries[]` (`banReentryResponseSchema`: `id`, `encryptedReason` (the hub ban's sealed reason, §2.20; always `null` for a platform row), `bannedBy`, `bannedAt`, `cause` = `digest-scheme` | `key-replaced`, `retiredAt`), and `DELETE …/bans/reentries/:id` (`bans:delete` / `bans:delete-platform`, audited `banReentryDismissed`) removes one once its number is banned again.

#### Server Secret Checks

The server records which of its secrets the stored data was made under, so a backup of the secrets can be proved to belong to a backup of the data (the disaster recovery drill, #2176). At its first boot it writes one row per secret to `server_secret_checks`, and it compares them at every later one:

```
serverSecretFingerprint(name, secret_hex):
  // name = "HMAC_SECRET" | "SERVER_SECRET" | "SERVER_KEK" | "MESSAGING_HASH_KEY"
  return hex(HMAC-SHA256(hex_to_bytes(secret_hex), UTF-8(HMAC_SERVER_SECRET_CHECK_PREFIX + name)))
```

Each secret is 32 random bytes, so its fingerprint reveals nothing about it, and the name in the input keeps two secrets' fingerprints unrelated. `BAN_HASH_KEY` keeps its own check (`ban_key_check`, above). Unlike that one, a changed secret here does not stop the boot, because rotating these is supported. The recorded `fingerprint` is kept, the new one is stored beside it (`unacknowledged_fingerprint`), and the server logs the change at every boot. The new fingerprint replaces the recorded one only when the operator names it in `SERVER_SECRETS_CHANGED_ACK`; booting on the original value clears it. The drill fails while one is unacknowledged. The first boot records whatever it is given, so it cannot show that a hash-only secret had already been replaced.

#### Messaging Thread Hashing

A messaging conversation is identified by a per-hub keyed hash of the sender's identifier (`conversations.contact_identifier_hash`). `MESSAGING_HASH_KEY` is a file-only secret (`/run/secrets/messaging-hash-key`; never in the database, `.env` or a config backup) and is a key of its own: the only other value hashed under it is the blast subscriber's `identifier_hash` (below), which is the same hash by design. No ban or audit hash of the same number can be compared with a thread hash.

```
messagingContactHash(identifier, hub_id | null, messaging_hash_key_hex):
  // scope = the hub id, or the literal "global" when none is given (the inbound webhook always gives one, #2395)
  scope_key = HKDF-SHA256(ikm  = hex_to_bytes(messaging_hash_key_hex),
                          salt = "",
                          info = UTF-8(LABEL_MESSAGING_CONTACT_HUB_KEY + ":" + scope),
                          len  = 32)
  input = UTF-8(HMAC_MESSAGING_CONTACT_PREFIX + identifier)
  return hex(HMAC-SHA256(scope_key, input))
```

A blast subscriber is identified by the same hash (`subscribers.identifier_hash`, per hub), whichever way the row was created: the webhook keyword handler stores the router's value, and the bulk importer (`POST /api/blasts/subscribers/import`) calls the same function with the hub it imports into. A single prefix, `HMAC_MESSAGING_CONTACT_PREFIX`, is used for both, so a subscriber's STOP matches the row an import created. Signal is the exception: an import files a username, in lower case without its `@`, and a STOP carries the sender's UUID instead (#4281). `HMAC_SUBSCRIBER` is retired: nothing hashes under it any more, and its registry slot stays (the registry is append-only).

`identifier` is `IncomingMessage.senderIdentifier`, the same value the sealed reply address holds (the Signal UUID when present, otherwise the number). It is computed once, by the messaging router after the adapter has parsed the webhook; adapters do not hash. The same contact in two hubs has two unrelated hashes. The reply address (`contact_identifiers`) stays sealed under `SERVER_KEK`, now as a server seal of purpose `conversation-contact` bound to the conversation id (see Server seals, below).

No part of the contact's number is stored or displayed: the conversation has no `contactLast4`, and `ContactTimelineSummary` has no `last4`. A client names a thread by a short prefix of `contactIdentifierHash`, or "Unknown" when it is empty, and searches by that prefix.

### 2.11 Per-Device Key Storage (Current)

The current key model uses per-device keypairs — replacing the legacy single nsec-per-user scheme (Section 2.6). Each device generates two independent keypairs on first launch:

```
Device Key Generation:
  1. signing_seed = random(32)
     ed25519_signing_key = Ed25519.from_seed(signing_seed)
     ed25519_pubkey = ed25519_signing_key.public_key()
     // Used for: auth tokens, sigchain entries, MLS leaf credentials

  2. encryption_seed = random(32)
     x25519_encryption_key = X25519.from(encryption_seed)
     x25519_pubkey = x25519_encryption_key.public_key()
     // Used for: HPKE decapsulation, PUK envelope decryption
```

Device private keys are stored encrypted with the user's PIN using AES-256-GCM:

```
PIN Encryption (Phase 6):
  KDF:    Argon2id
    Memory:      65,536 KiB (64 MB)
    Iterations:  3
    Parallelism: 4 lanes
    Version:     V0x13 (0x13)
    Output:      32 bytes
  AEAD:   AES-256-GCM (12-byte nonce, 16-byte tag)
```

> **Note on KDF choice:** Argon2id replaces the legacy PBKDF2-SHA256 (600,000 iterations) used in the pre-v2 single-nsec model. Argon2id is a memory-hard KDF that provides strictly superior resistance to PIN brute-force attacks on GPUs and ASICs compared to PBKDF2. The 64 MB memory cost forces attackers to use memory-bounded hardware, while the 3 iterations keep unlock latency low on client devices.

#### Platform Storage

| Platform | Storage | Access Control |
|----------|---------|----------------|
| Desktop (Tauri) | Argon2id passphrase envelope in an owner-only (0600) file, written atomically (`apps/desktop/src/vault.rs`); failed-unlock counter persisted beside it | Rust `CryptoState`; keys never enter webview |
| iOS | Keychain Services | `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` |
| Android | EncryptedSharedPreferences | AndroidKeyStore-backed |

#### Device Authorization (Sigchain)

New devices are authorized via an append-only hash-chained sigchain. Each sigchain entry is Ed25519-signed by an existing authorized device and contains the new device's Ed25519 + X25519 public keys. The PUK (Per-User Key) is wrapped for each authorized device via `LABEL_PUK_WRAP_TO_DEVICE`.

Link hashing, signing and verification are implemented once in `packages/crypto` (`sigchain::create_sigchain_link`, `sigchain::verify_sigchain`):

```
entryHash = hex(SHA-256(compact JSON of
  { payload, prevHash, seq, signerDeviceId, signerPubkey, timestamp }
  with object keys sorted by UTF-8 bytes at every level;
  prevHash = null for the first link)))
signature = hex(Ed25519.sign(signing_key, bytes(entryHash)))
```

`verify_sigchain` requires the first link to be `seq = 1`, `prevHash = null`, `payload.type = "user_init"` and self-signed; its signer is the first authorized device. Each later link must be `seq = prev + 1`, chain to the previous `entryHash` and be signed by a device in the authorized set; `device_add` / `device_remove` payloads add / remove `payload.devicePubkey`. Pinned test vectors: `packages/crypto/tests/identity_init.rs`.

Wire payloads (Zod: `packages/protocol/schemas/sigchain.ts`):

| `linkType` | `payload.type` | Payload fields |
|------------|----------------|----------------|
| `genesis` | `user_init` | `deviceId`, `devicePubkey` (Ed25519 hex), `deviceEncryptionPubkey` (X25519 hex) |
| `device_add` | `device_add` | `deviceId`, `devicePubkey`, `deviceEncryptionPubkey` |
| `device_remove` | `device_remove` | `deviceId`, `devicePubkey` |
| `puk_epoch` | `puk_epoch` | `generation` (≥ 1), `signPubkey` (Ed25519 hex, `LABEL_PUK_SIGN`), `dhPubkey` (X25519 hex, `LABEL_PUK_DH`) |
| `key_rotate` | `key_rotate` | — |

#### Identity Initialisation

Every user is created with the same sigchain and PUK state, produced by the device that creates the user (invite onboarding, or admin bootstrap) once the user exists server-side and before the client commits its logged-in session (requests are signed with the device key):

```
1. POST /api/users/:self/sigchain   seq 1, linkType "genesis"
     payload { type: "user_init", deviceId, devicePubkey, deviceEncryptionPubkey }
     signed by the new device (devicePubkey = signerPubkey = the user's pubkey)

2. (pukState, seed, envelope) = puk::create_initial_puk(deviceEncryptionPubkey, deviceId)
     seed: random 32 bytes, kept in CryptoState — never exposed to the UI layer
     envelope: HPKE {enc, ct} of seed (§2.2, shape puk-seed): label LABEL_PUK_WRAP_TO_DEVICE,
               AAD = UTF-8("<LABEL_PUK_WRAP_TO_DEVICE>:<deviceId>")
   POST /api/puk/envelopes { envelopes: [{ deviceId, generation: 1, envelope }] }

3. POST /api/users/:self/sigchain   seq 2, linkType "puk_epoch"
     payload { type: "puk_epoch", generation: 1, signPubkey, dhPubkey }

4. GET /api/users/:self/sigchain → verify_sigchain → must authorise the device
```

The envelope is stored before the chain names the PUK, so a chain never binds a PUK whose seed was lost. Each step is keyed off the server's current chain, so a retry after a partial failure resumes where it stopped. Until step 4 succeeds the client does not proceed. The server accepts the identity-initialisation routes from a session that has not yet registered a passkey (they are self-only).

#### The verified head: rollback, and a server behind (#2496, #3051, #3729)

After each successful verification of its own user's chain, a client records the verified head `{userPubkey, seq, hash}` and, beside it, the links it verified from genesis to that head (the *held* chain). The held chain is the client's own record; it never comes from the server, never moves backwards (a later write must extend it), and is deleted together with the head whenever the client stores a different identity's keys.

The rule the head enforces: **a client never adopts, verifies as current, signs over or initialises a chain that does not extend the head it verified.** An empty, shorter or forked served chain must never get a second genesis, a new `puk_epoch` or any other newly signed link. Before acting on its own chain (identity start, identity initialisation, a device removal, signing a hub link that pins its head), a client applies it as follows:

1. **Behind, re-submitted.** If the served chain is a *strict prefix* of the held chain — every served link identical, by `seq` and entry hash, to the held link at its position, and fewer of them; an **empty** chain counts — the server is behind (a restore from a backup), not rolled back. The client re-submits the held links above the served head, in order, through the ordinary append (`POST /api/users/:self/sigchain`), each **byte for byte as it verified it**: the same `seqNo`, `linkType`, `payload`, `prevHash`, `hash`, `signature`, `signerDeviceId`, `signerPubkey` and `timestamp`. Nothing is newly signed and the head does not move. The server checks each one exactly as it checks a new link.
2. **The guard runs on the re-fetched chain.** The client then reads its chain again and requires it to extend the recorded head. A server that answered the re-submission but kept none of it, or only part of it, still serves a chain behind the head: that is refused (at identity start, desktop and Android: `does not extend the head this device verified`, iOS: `IdentityError.chainRolledBack`; before signing a hub link, Android and iOS: `OwnUserChain` `NotExtended`), with the head unchanged and nothing signed, and identity setup does not complete. A re-submission is never taken as proof the server holds the links.
3. **Anything else is refused, never re-submitted over.** A served chain that differs from the held one at any position — shorter *and* different, or the same length with another link — is a rollback or a rewrite: it is refused and no link is sent.

A head recorded without its links (by a build before #3729) proves nothing lost: a server behind it is refused under rule 2's guard, and the next successful verification records the links.

PUK envelopes are addressed by the **sigchain** `deviceId` (the ID the envelope's AAD binds), not by the push-registry device ID, and the server rejects any address the user's sigchain does not currently authorise.

**A device's PUK address comes from its verified chain, never from its local state (#4036).** A backup carries no device ID, so a same-identity restore loads the backed-up keys under a new local device ID, while the user's chain still names the original ID for those keys. The restored device is the device the chain names: it holds all three of its keys. Every client therefore lets the crate resolve the address: the stateful PUK create and open (desktop `puk_create_from_state` / `puk_unwrap_seed_from_state`, mobile `mobile_puk_create` / `mobile_puk_unwrap_seed`) take the PUK chain request (below), verify it, and seal or open at the `deviceId` the link that added the device with this device's Ed25519 key names. That link must also name the X25519 key the device holds. Creation returns that `deviceId`, and the client stores the envelope under it. A rotation's recipients are the `{deviceId, devicePubkey, x25519Pubkey}` of every active device of the verified chain (what `hub_chain::call` `pukAddresses` returns), and the crate resolves them itself: the rotation (desktop `puk_rotate_from_state`, mobile `mobile_puk_rotate`, both `hub_chain::rotate_puk_in`) takes the user chain, never a recipient list, so a device the chain removed or never authorised receives no envelope whatever the client believes. The rotating device must itself be an active device of that chain with its own address, as for create and open, so a client cannot rotate one user's PUK to another chain's devices. An active device the chain names without a `deviceId` or `deviceEncryptionPubkey` is refused as `puk_no_address`, never left out of a rotation. Two active devices under one `deviceId` are refused as `puk_duplicate_device_id`, by the rotation, by `pukAddresses`, and by either device resolving its own address: the server keeps one envelope per (user, `deviceId`, generation), so the second would silently replace the first. A recovered device (`recovery_device_add` names neither field) has no PUK address yet (#4039). A genesis is the device's own by its keys, never by its local ID, so a restored device resumes a genesis-only chain and stores the generation-1 envelope at the genesis's `deviceId`.

**Every PUK operation is bound to the head the device holds (#4042).** The chain the server serves verifies on its own even when it is cut short: a chain served without its last `device_remove` still names the removed device as active. So no PUK operation runs on the served chain alone. Create, open, rotate and `pukAddresses` all take the **PUK chain request**: the `verifySigchain` request plus `heldHead`, the `{userPubkey, seq, hash}` this device recorded for its own chain (desktop: the vault head `user-identity.ts` `pukChainRequest` reads; Android: `KEY_SIGCHAIN_HEAD`, `DeviceRegistrationManager.pukChainRequestJson`; iOS: `KeychainKey.sigchainHead`, `DeviceIdentityService.pukChainRequestJson`). `heldHead` is required. The crate refuses a served chain that is not that head or a strict extension of it (the same rollback rule as above) as `puk_head_not_extended`: the chain must be the same user's, and its link at `heldHead.seq` must carry `heldHead.hash`. The chain is hash-linked and verified, so that one link fixes every link below it (`hub_chain::extends_held_head`). A client records the chain it has just verified before it creates the first PUK, so the generation-1 envelope is bound to that head. Recording is monotonic: every chain a client records, including one it re-fetches after its own append, must carry the held head at its seq, or nothing is recorded (desktop `assertExtendsVerifiedHead`, Android and iOS `recordHead`). A client with no head for the user builds no PUK request.

**Every device checks the PUK envelope it is served against its chain's claim (#4086).** On every identity verification the client asks the crate which envelope the current `puk_epoch` claim owes this device, fetches it, and has the crate open it with the device key and derive the claimed generation's subkeys: they must be the claim's `signPubkey` and `dhPubkey`, or the check fails as `puk_envelope_mismatch` (wire contract and bindings: `docs/protocol/rest/sigchain-puk-mls.md` §4.38). It is a key check, not a comparison with bytes the client remembers, so it needs no state from the attempt that sealed the envelope.

**The PUK seed never leaves the crate (#4041).** Create and open load the seed into the Rust session: the desktop `CryptoState` (as `Zeroizing`, never copied out), or the mobile session in `ffi_v3.rs`. Rotate takes it from there and clears it. No binding takes a seed or returns one. Create answers `{pukState, envelope, deviceId}`, open answers nothing, and rotate answers the new public state, the envelopes and the CLKR link. The seed shapes are `puk-seed` and `recovery-puk-seed` (`Shape::holds_puk_seed`), and every generic open refuses them: mobile `mobile_shape_open` and `mobile_open_sealed_content`, the server's C-ABI `ffi_shape_open` (the server never holds a PUK seed), and the desktop webview's allow-list. The desktop opens the recovery group's PUK seed with `recovery_group_load_puk_seed`, which loads it into `CryptoState` and answers nothing. `packages/crypto/tests/envelope_aad_cross_platform/puk_seed_boundary.rs` reads every PUK export, Tauri command and tracked binding, and every exported function in those files that opens an envelope by shape, whatever its name, and fails if one takes a seed, names one in its answer, or opens a caller-chosen shape without refusing the seed shapes.

#### Relationship to WebSocket Identity

WebSocket events are signed by the server's derived event keypair. Clients verify the server signature on all WebSocket events. Device Ed25519 keys handle application-level auth and sigchain. Device X25519 keys handle HPKE encryption. These are NOT derived from the server event key.

#### Server seals: closed purposes, required record id (#3620)

Every value the server must read back at runtime is sealed by one crate API, `server_seal` (`packages/crypto/src/server_seal.rs`), and the host binding exports nothing lower: no raw HKDF, no raw AEAD. The host names a **purpose** from a closed enum and the **record id** of the row the value belongs to; the crate owns the label, the key derivation and the AAD:

```
key  = HKDF-SHA256(ikm = SERVER_KEK, salt = none, info = utf8(label(purpose)), 32)
aad  = utf8(label(purpose)) || ":" || utf8(record_id)
seal = nonce(12) || AES-256-GCM(key, nonce, plaintext, aad) || tag(16)
```

The record id is required and non-empty, so a value copied onto another row, or opened under another purpose, fails (`decryption_failed`). Each purpose has its own label.

| Purpose | Label | Record id |
|---|---|---|
| `caller-number` | `LABEL_CALLER_NUMBER_SEAL` | call id |
| `user-phone`, `user-name` | `LABEL_USER_PHONE_SEAL`, `LABEL_USER_NAME_SEAL` | user pubkey |
| `device-push-token`, `device-name` | `LABEL_DEVICE_PUSH_TOKEN_SEAL`, `LABEL_DEVICE_NAME_SEAL` | device id |
| `invite-contact` | `LABEL_INVITE_CONTACT_SEAL` | invite code |
| `call-recording` | `LABEL_CALL_RECORDING_SEAL` | `{hubId}:{callId}` |
| `audit-user-key` | `LABEL_AUDIT_USER_KEY_SERVER_SEAL` (key: `SERVER_SECRET`) | user pubkey |
| `conversation-contact` | `LABEL_CONVERSATION_CONTACT_SEAL` | conversation id |
| `blast-subscriber` | `LABEL_BLAST_SUBSCRIBER_SEAL` | subscriber id |
| `signal-queue-recipient`, `signal-queue-body` | `LABEL_SIGNAL_QUEUE_RECIPIENT_SEAL`, `LABEL_SIGNAL_QUEUE_BODY_SEAL` | queue row id |
| `storage-credential` | `LABEL_STORAGE_CREDENTIAL_WRAP` | hub id |
| `provider-credential` | `LABEL_PROVIDER_CREDENTIAL_SEAL` | hub id, or `platform` |
| `messaging-secrets` | `LABEL_MESSAGING_SECRETS_SEAL` | `deployment` (one row per deployment) |
| `provider-registration` | `LABEL_PROVIDER_REGISTRATION_SEAL` | registration id, or `{hubId}:brand` / `{hubId}:campaign` |

The same module derives the server's Ed25519 signing seed from `SERVER_SECRET` and the scoped messaging-contact hash, and `audit_key` seals audit details; the C-ABI exports each, so the host composes no `info`, salt or AAD of its own.

**Format change, no migration.** Rows of the contact and credential families (`conversation-contact`, `blast-subscriber`, `signal-queue-*`, `provider-credential`, `messaging-secrets`, `provider-registration`) were sealed before #3620 under shared labels (`LABEL_CONTACT_ID`, `LABEL_MESSAGE`, `LABEL_STORAGE_CREDENTIAL_WRAP`) with no record binding. They do not open under the new purposes. There is no production data before M2 (#3263), so nothing is migrated. The purposes that already bound a record (caller number, user and device values, invite, recording, audit key) keep the bytes they always had.

#### Server-sealed volunteer identity (#2181)

The server must read a volunteer's personal phone number to dial the PSTN ring leg, and a device's push or VoIP token to send to it. It never needs a display name, a device name or an invitee's details, but those are server-sealed too, so that no identity column is stored in the clear (the end state for names is below). Each is sealed to the server under `SERVER_KEK` (D3; D6: `HMAC_SECRET` only hashes, `SERVER_KEK` only seals):

| Value | Column | Label (`crypto-labels.json`, `LABEL_REGISTRY` index) | AAD |
|---|---|---|---|
| Volunteer phone (E.164) | `users.phone_sealed` | `LABEL_USER_PHONE_SEAL` = `llamenos:user-phone-seal:v1` (117) | `label:userPubkey` |
| Push token / UnifiedPush endpoint | `devices.push_token_sealed` | `LABEL_DEVICE_PUSH_TOKEN_SEAL` = `llamenos:device-push-token-seal:v1` (118) | `label:deviceId` |
| VoIP token | `devices.voip_token_sealed` | `LABEL_DEVICE_PUSH_TOKEN_SEAL` (118) | `label:deviceId` |
| Volunteer display name | `users.name_sealed` | `LABEL_USER_NAME_SEAL` = `llamenos:user-name-seal:v1` (119) | `label:userPubkey` |
| Invitee name and phone (one JSON value `{ name, phone }`) | `invite_codes.contact_sealed` | `LABEL_INVITE_CONTACT_SEAL` = `llamenos:invite-contact-seal:v1` (120) | `label:inviteCode` |
| Device name | `devices.device_name_sealed` | `LABEL_DEVICE_NAME_SEAL` = `llamenos:device-name-seal:v1` (121) | `label:deviceId` |

Each is `hex(AES-256-GCM(HKDF-SHA256(SERVER_KEK, info = label), AAD = label:id))`, the same construction as the live caller number (§2.5). The AAD binds a value to its row: a value copied onto another user's, device's or invite's row fails to open. Redemption opens an invite's details and re-seals each value under the new user's own labels. Each label has its own derived key, so neither opens as a caller number, a contact identifier or the other.

- **No blind index.** Nothing looks a user up by phone or a device up by token. A push provider's "stale token" report is matched by opening the user's own (at most five) device rows; the response shapes are unchanged.
- **Kept only while needed.** The phone is stored only while `callPreference` is `phone` or `both`; moving to `browser` clears it, and a number sent to a browser-only user is not stored.
- **Fail closed.** A row that does not open (wrong key, a copied value, tampering) is an error naming the user or device. It is never read as an empty phone, which would silently drop a volunteer from PSTN ringing.
- **Existing rows are re-sealed, not dropped.** The migration adds the sealed columns; the server seals every plaintext row into them at boot, before it takes a request, and clears the old column in the same statement. Triggers on the legacy columns refuse a new plaintext write from a previous-release pod rather than store it.
- **Names are server-sealed, not yet reader-sealed.** The server can still open a display name, a device name or an invitee's details. The end state (D3/A11) seals a name to the hub's admin readers and the user's own devices, which needs every client to open names and the reader groups of #2961. `roles`, `hub_roles`, `team_id`, `supervisor_pubkey`, `spoken_languages` and `specializations` stay server-readable: the server authorises and routes calls on them. An invite's phone is sealed until invites stop carrying one (A12). `device_model`, `os_version` and `app_version` stay plaintext: they describe a class of device, not a person.
- **The provider can still resolve a push token.** Sealing keeps tokens out of dumps, backups and replicas; it cannot stop Google or Apple resolving a token they issued, and the server must hand the provider the token to send.

### 2.12 Audit Log Hash Chain

Each audit log entry contains a SHA-256 hash linking it to the previous entry, forming a tamper-evident chain:

```
hashAuditEntry(entry):
  content = entry.id + ":" +
            entry.event + ":" +
            entry.actorPubkey + ":" +
            entry.createdAt + ":" +
            JSON.stringify(entry.details) + ":" +
            (entry.previousEntryHash || "")

  return hex(SHA-256(UTF-8(content)))
```

Each entry stores:
- `previousEntryHash`: SHA-256 of the prior entry (empty string for the first entry)
- `entryHash`: SHA-256 of this entry's content

