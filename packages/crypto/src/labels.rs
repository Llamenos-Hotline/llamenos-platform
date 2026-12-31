//! Authoritative domain separation constants for all cryptographic operations.
//!
//! Every HPKE envelope, HKDF context, HMAC key, and Ed25519 signature binding
//! uses a unique context string from this module. This prevents cross-context key
//! reuse attacks where a ciphertext from one domain could be valid in another.
//!
//! RULES:
//! 1. NEVER use raw string literals for crypto contexts — use constants from here
//! 2. New crypto operations MUST add a new constant before implementation
//! 3. All constants are prefixed with "llamenos:" for collision avoidance
//! 4. These MUST match `packages/protocol/crypto-labels.json`
//!
//! ## Label Registry
//!
//! The `LABEL_REGISTRY` array lists every label string at a fixed index. The
//! crate uses it for membership: sealing under an unregistered label is refused.
//! The index is the label's pinned identity and is NOT on the wire — an HPKE
//! envelope is `{enc, ct}` (`crate::hpke_envelope`).
//! Indices are stable — never reorder or reuse indices.

// --- HPKE Key Wrapping ---

/// Per-note symmetric key wrapping
pub const LABEL_NOTE_KEY: &str = "llamenos:note-key";

/// Per-file symmetric key wrapping
pub const LABEL_FILE_KEY: &str = "llamenos:file-key";

/// File metadata encryption
pub const LABEL_FILE_METADATA: &str = "llamenos:file-metadata";

/// Hub key distribution wrapping
pub const LABEL_HUB_KEY_WRAP: &str = "llamenos:hub-key-wrap";

// --- Content Encryption ---

/// Server-side transcription encryption
pub const LABEL_TRANSCRIPTION: &str = "llamenos:transcription";

/// E2EE message encryption
pub const LABEL_MESSAGE: &str = "llamenos:message";

/// Encrypted call record metadata
pub const LABEL_CALL_META: &str = "llamenos:call-meta";

/// Encrypted shift schedule details
pub const LABEL_SHIFT_SCHEDULE: &str = "llamenos:shift-schedule";

// --- HKDF Derivation ---

/// HKDF salt for legacy symmetric key derivation
pub const HKDF_SALT: &str = "llamenos:hkdf-salt:v1";

/// HKDF context: legacy V1 note encryption
pub const HKDF_CONTEXT_NOTES: &str = "llamenos:notes";

/// HKDF context: draft encryption
pub const HKDF_CONTEXT_DRAFTS: &str = "llamenos:drafts";

/// HKDF context: export encryption
pub const HKDF_CONTEXT_EXPORT: &str = "llamenos:export";

/// Hub event HKDF derivation from hub key
pub const LABEL_HUB_EVENT: &str = "llamenos:hub-event";

// --- Key Agreement ---

/// Device provisioning shared key derivation
pub const LABEL_DEVICE_PROVISION: &str = "llamenos:device-provision";

/// HKDF salt for provisioning key derivation
pub const LABEL_PROVISIONING_SALT: &str = "llamenos:provisioning:v1";

/// AEAD associated data for the device provisioning key bundle.
///
/// Distinct from `LABEL_DEVICE_PROVISION` (which keys the AEAD) so that a
/// payload from one provisioning bundle format can never authenticate under
/// another: changing the bundle format means minting a new label, and an
/// old-format payload simply fails the GCM tag check.
pub const LABEL_DEVICE_PROVISION_BUNDLE: &str = "llamenos:device-provision-bundle:v1";

/// Ed25519 signature context for a device provisioning claim.
///
/// The primary device's long-term signing key signs its fresh per-room X25519
/// ephemeral public key, together with the new device's ephemeral public key,
/// under this label. The long-term key authenticates the exchange; it is never
/// an ECDH input (PROTOCOL.md §6.3, #1865).
pub const LABEL_DEVICE_PROVISION_CLAIM: &str = "llamenos:device-provision-claim:v1";

// --- SAS Verification ---

/// SAS HKDF salt for provisioning verification
pub const SAS_SALT: &str = "llamenos:sas";

/// SAS HKDF info parameter
pub const SAS_INFO: &str = "llamenos:provisioning-sas";

// --- Auth Token ---

/// Auth token message prefix (Ed25519)
pub const AUTH_PREFIX: &str = "llamenos:auth:";

// --- HMAC Domain Separation ---

/// Phone number hashing prefix
pub const HMAC_PHONE_PREFIX: &str = "llamenos:phone:";

/// Ban-digest input prefix — the RFC 9497 OPRF input is `prefix || identifier` (`ban_digest`).
/// Distinct from `HMAC_PHONE_PREFIX` so a ban digest can never equal a contact/thread hash.
pub const HMAC_BAN_PREFIX: &str = "llamenos:ban:";

/// Messaging-thread hashing prefix — message prefix of
/// HMAC(HKDF(MESSAGING_HASH_KEY, hub), prefix || identifier). Distinct from
/// `HMAC_PHONE_PREFIX` and `HMAC_BAN_PREFIX` so a thread hash can never equal either.
pub const HMAC_MESSAGING_CONTACT_PREFIX: &str = "llamenos:messaging-contact:";

/// IP address hashing prefix
pub const HMAC_IP_PREFIX: &str = "llamenos:ip:";

/// Key identification hashing prefix
pub const HMAC_KEYID_PREFIX: &str = "llamenos:keyid:";

/// Subscriber identifier HMAC key
pub const HMAC_SUBSCRIBER: &str = "llamenos:subscriber";

/// Preference token HMAC key
pub const HMAC_PREFERENCE_TOKEN: &str = "llamenos:preference-token";

/// Erased-actor marker (#4186): message prefix of HMAC(HMAC_SECRET, prefix || pubkey),
/// kept so an erased key still reads as erased. `HMAC_KEYID_PREFIX` is the key fingerprint's alone.
pub const HMAC_ERASED_ACTOR_PREFIX: &str = "llamenos:erased-actor:v1:";

/// Server secret check (#2176): message prefix of HMAC(secret, prefix || NAME), the
/// fingerprint of each server secret a database records, so a backup of the secrets can be
/// proved to belong to a backup of the data. BAN_HASH_KEY has its own (`LABEL_BAN_KEY_FINGERPRINT`).
pub const HMAC_SERVER_SECRET_CHECK_PREFIX: &str = "llamenos:server-secret-check:v1:";

// --- Recovery / Backup ---

/// Recovery key PBKDF2 fallback salt (legacy)
pub const RECOVERY_SALT: &str = "llamenos:recovery";

/// Generic backup encryption
pub const LABEL_BACKUP: &str = "llamenos:backup";

// --- Server Identity ---

/// HKDF derivation for server keypair from SERVER_NOSTR_SECRET
pub const LABEL_SERVER_NOSTR_KEY: &str = "llamenos:server-nostr-key";

/// HKDF info parameter for server key (versioned for rotation)
pub const LABEL_SERVER_NOSTR_KEY_INFO: &str = "llamenos:server-nostr-key:v1";

// --- Push Notification Encryption ---

/// Wake-tier push payload — decryptable without PIN (minimal metadata only)
pub const LABEL_PUSH_WAKE: &str = "llamenos:push-wake";

/// Full-tier push payload — decryptable only with user's key
pub const LABEL_PUSH_FULL: &str = "llamenos:push-full";

// --- Contact / CMS Encryption ---

/// HKDF context for encrypting contact identifiers at rest
pub const LABEL_CONTACT_ID: &str = "llamenos:contact-identifier";

/// Contact profile encryption
pub const LABEL_CONTACT_PROFILE: &str = "llamenos:contact-profile";

/// Case summary encryption
pub const LABEL_CASE_SUMMARY: &str = "llamenos:case-summary";

/// Case fields encryption
pub const LABEL_CASE_FIELDS: &str = "llamenos:case-fields";

/// Event details encryption
pub const LABEL_EVENT_DETAILS: &str = "llamenos:event-details";

/// Blind index key derivation (HKDF salt)
pub const LABEL_BLIND_INDEX_KEY: &str = "llamenos:blind-index-key";

/// Blind index field-level HKDF info prefix
pub const LABEL_BLIND_INDEX_FIELD: &str = "llamenos:blind-idx:";

/// Cross-hub share encryption
pub const LABEL_CROSS_HUB_SHARE: &str = "llamenos:cross-hub-share";

// --- HMAC: CMS Blind Index ---

pub const HMAC_CONTACT_NAME: &str = "llamenos:contact-name";
pub const HMAC_CONTACT_TAG: &str = "llamenos:contact-tag";
pub const HMAC_CASE_STATUS: &str = "llamenos:case-status";
pub const HMAC_CASE_SEVERITY: &str = "llamenos:case-severity";
pub const HMAC_CASE_CATEGORY: &str = "llamenos:case-category";
pub const HMAC_EVENT_TYPE: &str = "llamenos:event-type";

// --- NEW: PUK (Per-User Key) ---

/// PUK signing subkey derivation
pub const LABEL_PUK_SIGN: &str = "llamenos:puk:sign:v1";

/// PUK DH (encryption) subkey derivation
pub const LABEL_PUK_DH: &str = "llamenos:puk:dh:v1";

/// PUK secretbox (CLKR chain) subkey derivation
pub const LABEL_PUK_SECRETBOX: &str = "llamenos:puk:secretbox:v1";

/// PUK seed wrapped to a device's X25519 key
pub const LABEL_PUK_WRAP_TO_DEVICE: &str = "llamenos:puk:wrap:device:v1";

/// PUK previous generation wrap (CLKR chain link)
pub const LABEL_PUK_PREVIOUS_GEN: &str = "llamenos:puk:prev-gen:v1";

// --- NEW: Device Auth (Ed25519) ---

/// Ed25519 device authentication token label (message carries a nonce).
pub const LABEL_DEVICE_AUTH: &str = "llamenos:device-auth:v1";

/// Ed25519 device authentication token label for the nonce-less message shape.
///
/// A handful of routes carry their auth fields in the request body and have no
/// `nonce` field in their wire schema (`POST /api/invites/redeem`). Those
/// signatures cover a five-field message instead of six. Reusing
/// `LABEL_DEVICE_AUTH` for both shapes would let one layout be reinterpreted as
/// the other — a URL path may legally contain `:`, so
/// `…:POST:/x:deadbeef` is simultaneously a nonce-less message for path
/// `/x:deadbeef` and a nonce-bearing message for path `/x` with nonce
/// `deadbeef`. Giving the nonce-less shape its own domain-separation label makes
/// the two cryptographically disjoint: a nonce-less token can never be replayed
/// as a nonce-bearing request, and stripping the nonce from a nonce-bearing
/// token can never downgrade it — both fail signature verification.
pub const LABEL_DEVICE_AUTH_NO_NONCE: &str = "llamenos:device-auth-no-nonce:v1";

// --- Per-volunteer SIP registrar (#1556) ---

/// Domain separation for the per-volunteer SIP registrar secret the worker
/// derives from the telephony master secret
/// (`base64url(HMAC-SHA256(master, "<label>:<pubkey>"))`). Each volunteer
/// endpoint on the self-hosted Asterisk gets its own credential, so a leak of
/// one endpoint's secret reveals nothing about any other volunteer's.
pub const HMAC_SIP_VOLUNTEER_SECRET: &str = "llamenos:sip-volunteer-secret:v1";

// --- NEW: Items Key / Note Epoch ---

/// Items key export from MLS epoch secret
pub const LABEL_ITEMS_KEY_EXPORT: &str = "llamenos:items-key-export:v1";

/// Note epoch key derivation
pub const LABEL_NOTE_EPOCH_KEY: &str = "llamenos:note-epoch-key:v1";

// --- NEW: Hub PTK ---

/// Hub PTK derivation from MLS export secret
pub const LABEL_HUB_PTK: &str = "llamenos:hub-ptk:v1";

/// Hub PTK previous generation wrap
pub const LABEL_HUB_PTK_PREV_GEN: &str = "llamenos:hub-ptk:prev-gen:v1";

// --- NEW: SFrame ---

/// SFrame call secret derivation from MLS exporter
pub const LABEL_SFRAME_CALL_SECRET: &str = "llamenos:sframe-call-secret:v1";

/// SFrame per-participant base key
pub const LABEL_SFRAME_BASE_KEY: &str = "llamenos:sframe-base-key:v1";

// --- NEW: MLS ---

/// MLS key package provisioning
pub const LABEL_MLS_PROVISION: &str = "llamenos:mls-provision:v1";

// --- Nostr ---

/// Nostr event tag type used to identify Llamenos hub events
pub const NOSTR_EVENT_TAG: &str = "llamenos:event";

/// Prefix for per-room Nostr event tags used in device provisioning flows
pub const LABEL_PROVISION_PREFIX: &str = "llamenos:provision-";

/// PBKDF2 salt for Tauri Stronghold key derivation (desktop only)
pub const LABEL_STRONGHOLD: &str = "llamenos:stronghold:v1";

/// Storage credential wrapping (encrypted key material at rest)
pub const LABEL_STORAGE_CREDENTIAL_WRAP: &str = "llamenos:storage-credential-wrap";

// --- Server Nostr Signing ---

/// HKDF derivation for server Nostr signing key
pub const LABEL_SERVER_NOSTR_SIGNING_KEY: &str = "llamenos:server-nostr-signing:v1";

/// HKDF info for server Nostr signing key
pub const LABEL_SERVER_NOSTR_SIGNING_KEY_INFO: &str = "llamenos:server-nostr-signing-info:v1";

// --- Server Event Encryption ---

/// HKDF derivation for server event encryption key
pub const LABEL_SERVER_EVENT_ENCRYPTION_KEY: &str = "llamenos:server-event-encryption:v1";

/// HKDF info for server event encryption key
pub const LABEL_SERVER_EVENT_ENCRYPTION_KEY_INFO: &str = "llamenos:server-event-encryption-info:v1";

// --- Hub Event Epoch ---

/// Hub event epoch key derivation
pub const LABEL_HUB_EVENT_EPOCH: &str = "llamenos:hub-event-epoch:v1";

// --- Server Signing ---

/// Server signing key derivation
pub const LABEL_SERVER_SIGNING_KEY: &str = "llamenos:server-signing-key:v1";

/// Server signing key HKDF info
pub const LABEL_SERVER_SIGNING_INFO: &str = "llamenos:server-signing-key-info:v1";

// --- WebSocket Auth ---

/// WebSocket authentication challenge label
pub const LABEL_WS_CHALLENGE: &str = "llamenos:ws-auth:v1";

// --- EP08: Account Lifecycle ---

/// Audit user key wrapping — per-user symmetric key HPKE-wrapped to admin pubkeys
pub const LABEL_AUDIT_USER_KEY_WRAP: &str = "llamenos:audit-user-key-wrap:v1";

/// Server-held copy of a per-user audit key — AES-256-GCM under a key HKDF-derived
/// from SERVER_SECRET (HKDF info = this label, AAD = `label:userPubkey`). Distinct
/// from `LABEL_AUDIT_USER_KEY_WRAP`, which is the HPKE wrap to admin pubkeys: one
/// label must never name two constructions. TS-only today (`audit_user_keys.
/// encrypted_key`); registered so the label set stays closed across platforms.
pub const LABEL_AUDIT_USER_KEY_SERVER_SEAL: &str = "llamenos:audit-user-key-server-seal:v1";

/// Per-scope ban-key derivation — OPRF `DeriveKeyPair` info = `label:scope`, where scope is a
/// hub id or `platform` (`ban_digest`). Derives the OPRF key behind a ban digest from the
/// file-only BAN_HASH_KEY, so a hub's digests cannot be compared with another hub's or the platform's.
pub const LABEL_BAN_KEY_DERIVE: &str = "llamenos:ban-key-derive:v1";

/// The fixed public input whose ban digest fingerprints BAN_HASH_KEY (#2829) — OPRF `Evaluate`
/// under the `ban-key-fingerprint` scope's key (`LABEL_BAN_KEY_DERIVE:ban-key-fingerprint`).
/// The server stores the result beside the ban digests so a boot can tell the key it was handed
/// is the key they were made under; it is not a digest of any number (#3965).
pub const LABEL_BAN_KEY_FINGERPRINT: &str = "llamenos:ban-key-fingerprint:v1";

/// The member key fingerprint (#3971): SHA-256 prefix over a member's Ed25519 signing key,
/// shown as six five-digit groups that an admin and the member compare before the admin signs
/// the member's role grants (`member_fingerprint`). Displayed only, never sent or stored.
pub const LABEL_MEMBER_KEY_FINGERPRINT: &str = "llamenos:member-key-fingerprint:v1";

/// The per-file segment key (#3245, files spec §3.1) — HKDF-SHA256 salt. Derives the AES-256-GCM
/// key every segment of one file is sealed under from the file's DEK, with
/// `info = lp(hub_id) ‖ lp(file_id)`, so the key is bound to its hub and file (`file`).
pub const LABEL_V2_FILE_SEGMENT_KEY: &str = "llamenos:v2-file-segment-key:v1";

/// One sealed file segment (#3245, files spec §3.1) — the first field of the segment AAD, which
/// binds `(format, hub, file, index, last, segments)` so a segment opens only as itself (`file`).
pub const LABEL_V2_FILE_SEGMENT: &str = "llamenos:v2-file-segment:v1";

/// The uploader's signature over a file (#3245, files spec §5) — the signed message begins with
/// this label, then `0x00`, `lp(hub)`, `lp(file)`, the ciphertext Merkle root and the summary hash.
pub const LABEL_V2_FILE_SIG: &str = "llamenos:v2-file-sig:v1";

/// Server seal of a conversation's sender identifier (#3620).
pub const LABEL_CONVERSATION_CONTACT_SEAL: &str = "llamenos:conversation-contact-seal:v1";
/// Server seal of a blast subscriber's identifier (#3620).
pub const LABEL_BLAST_SUBSCRIBER_SEAL: &str = "llamenos:blast-subscriber-seal:v1";
/// Server seal of a queued Signal message's recipient (#3620).
pub const LABEL_SIGNAL_QUEUE_RECIPIENT_SEAL: &str = "llamenos:signal-queue-recipient-seal:v1";
/// Server seal of a queued Signal message's body (#3620).
pub const LABEL_SIGNAL_QUEUE_BODY_SEAL: &str = "llamenos:signal-queue-body-seal:v1";
/// Server seal of a telephony provider's credentials (#3620).
pub const LABEL_PROVIDER_CREDENTIAL_SEAL: &str = "llamenos:provider-credential-seal:v1";
/// Server seal of the messaging channels' credentials (#3620).
pub const LABEL_MESSAGING_SECRETS_SEAL: &str = "llamenos:messaging-secrets-seal:v1";
/// Server seal of a Signal/A2P registration's stored value (#3620).
pub const LABEL_PROVIDER_REGISTRATION_SEAL: &str = "llamenos:provider-registration-seal:v1";

/// HKDF info of the AES-256-GCM key the signal-notifier stores Signal identifiers under (#2137).
/// Derived from the notifier's own at-rest secret, which the app server never holds.
pub const LABEL_SIGNAL_NOTIFIER_STORE_KEY: &str = "llamenos:signal-notifier-store-key:v1";
/// HKDF info of the HMAC key the signal-notifier hashes Signal identifiers with (#2137), from the
/// same secret. The app server stores the hash and holds nothing it could be recomputed from.
pub const LABEL_SIGNAL_NOTIFIER_HANDLE_KEY: &str = "llamenos:signal-notifier-handle-key:v1";

/// Per-hub messaging-thread key derivation — HKDF info = `label:hubId` (or `label:global` for
/// the hub-less webhook path). Derives the HMAC key behind a conversation's contact hash from
/// the file-only MESSAGING_HASH_KEY, so one hub's thread hashes cannot be compared with another's.
pub const LABEL_MESSAGING_CONTACT_HUB_KEY: &str = "llamenos:messaging-contact-hub-key:v1";

/// Live-call caller number — AES-256-GCM under a key HKDF-derived from SERVER_KEK
/// (HKDF info = this label, AAD = `label:callId`). Held on `active_calls` for the
/// life of one call so a volunteer can ban the caller without seeing the digits.
/// Its own label, so the derived key is not the one that opens contact identifiers.
pub const LABEL_CALLER_NUMBER_SEAL: &str = "llamenos:caller-number-seal:v1";

/// Stored call recording — AES-256-GCM under a key HKDF-derived from SERVER_KEK
/// (HKDF info = this label, AAD = `label:hubId:callId`). The server's own copy of
/// an opted-in call recording, fetched from the telephony provider before the
/// provider's copy is deleted (#2309). Its own label, so the derived key opens
/// nothing else the server seals.
pub const LABEL_CALL_RECORDING_SEAL: &str = "llamenos:call-recording-seal:v1";

/// Provider-identifier reference — HMAC key HKDF-derived from HMAC_SECRET (HKDF
/// info = this label). The worker logs and audits `HMAC(key, providerId)` instead of
/// a provider's call/recording/message identifier, which joins to the provider's CDR
/// (#2333). Its own label, so the key hashes nothing else the server hashes.
pub const LABEL_PROVIDER_REF_KEY: &str = "llamenos:provider-ref-key:v1";

/// Case comment — a comment interaction on a case record's timeline, sealed by
/// a client for several readers with the canonical AAD (#2499). Its own label,
/// not `LABEL_CASE_SUMMARY`: a comment and a summary have the same readers, so
/// under one label a server could move a comment into a record's summary column
/// and every reader would open it as the summary. Reached only through
/// `case_record::{seal,open}_case_comment` — no platform supplies it.
pub const LABEL_CASE_COMMENT: &str = "llamenos:case-comment";

/// Erasure override co-approver signature — Ed25519 sig over (targetUserId || timestamp || justification)
pub const LABEL_ERASURE_OVERRIDE_SIG: &str = "llamenos:erasure-override-sig:v1";

/// Audit entry details content encryption (AES-256-GCM AAD prefix)
pub const LABEL_AUDIT_DETAILS: &str = "llamenos:audit-details:v1";

/// Device wipe command signature — Ed25519 sig over (targetDevicePubkey || timestamp || reason)
pub const LABEL_DEVICE_WIPE_SIG: &str = "llamenos:device-wipe-sig:v1";

// --- Recovery Group ---

/// HPKE wrapping each share holder's Shamir share at rest
pub const LABEL_RECOVERY_GROUP_SHARE_WRAP: &str = "llamenos:recovery-group:share-wrap:v1";

/// HPKE wrapping user's PUK seed under recovery group pubkey
pub const LABEL_RECOVERY_PUK_SEED_WRAP: &str = "llamenos:recovery-group:puk-seed-wrap:v1";

/// HPKE wrapping share contribution to user's new device during ceremony
pub const LABEL_RECOVERY_SHARE_CONTRIBUTE: &str = "llamenos:recovery-group:share-contribute:v1";

/// Domain separation for share liveness proofs
pub const LABEL_RECOVERY_LIVENESS_PROOF: &str = "llamenos:recovery-group:liveness-proof:v1";

// --- Role Encryption ---

/// Platform role name encryption (per-admin HPKE envelope)
pub const LABEL_PLATFORM_ROLE_NAME_ENCRYPT: &str = "llamenos:platform-role-name-encrypt:v1";

/// Platform role description encryption (per-admin HPKE envelope)
pub const LABEL_PLATFORM_ROLE_DESC_ENCRYPT: &str = "llamenos:platform-role-desc-encrypt:v1";

/// Hub role encryption (hub key symmetric encryption)
pub const LABEL_HUB_ROLE_ENCRYPT: &str = "llamenos:hub-role-encrypt:v1";

// --- Shift/Availability Encryption (EP07) ---

/// Availability reason encryption
pub const LABEL_AVAILABILITY_REASON: &str = "llamenos:availability-reason";

/// Ring group name encryption
pub const LABEL_RING_GROUP_NAME: &str = "llamenos:ring-group-name";

/// Shift name encryption
pub const LABEL_SHIFT_NAME: &str = "llamenos:shift-name";

/// Shift override note encryption
pub const LABEL_SHIFT_OVERRIDE_NOTE: &str = "llamenos:shift-override-note";

// --- Team/Tag Encryption (EP03) ---

/// Team field encryption (hub key symmetric encryption)
pub const LABEL_TEAM_ENCRYPT: &str = "llamenos:team-field:v1";

/// Tag field encryption (hub key symmetric encryption)
pub const LABEL_TAG_ENCRYPT: &str = "llamenos:tag-field:v1";

// --- Entity Type (EP06) ---

/// Entity type definition encryption
pub const LABEL_ENTITY_TYPE_DEFINITION: &str = "llamenos:entity-type-def:v1";

// --- SFrame Nonce (Epic B) ---

/// SFrame nonce derivation (replaces raw `b"sframe nonce"`)
pub const LABEL_SFRAME_NONCE: &str = "llamenos:sframe-nonce:v1";

// --- Shamir Commitment (Epic B) ---

/// Shamir share commitment domain prefix
pub const LABEL_SHAMIR_COMMIT: &str = "llamenos:shamir-commit:v1";

// --- Desktop Key Management (Security Audit) ---

/// HKDF info for backup key derivation from recovery key (versioned)
pub const LABEL_BACKUP_HKDF_INFO: &str = "llamenos:backup:v1";

/// HKDF info for deriving X25519 encryption seed from Ed25519 signing seed
pub const LABEL_DEVICE_ENCRYPTION_SEED: &str = "llamenos:device-encryption-seed:v1";

/// Account lockdown intent binding (prevents replay of lockdown commands)
pub const LABEL_LOCKDOWN_INTENT: &str = "llamenos:lockdown-intent:v1";

// --- Firehose Agent (EP-Firehose) ---

/// Firehose agent payload seal (HPKE envelope)
pub const LABEL_FIREHOSE_AGENT_SEAL: &str = "llamenos:firehose:agent-seal";

/// Firehose buffer content encryption
pub const LABEL_FIREHOSE_BUFFER_ENCRYPT: &str = "llamenos:firehose:buffer-encrypt";

/// Firehose report wrapping (admin HPKE envelope)
pub const LABEL_FIREHOSE_REPORT_WRAP: &str = "llamenos:firehose:report-wrap";

// --- IVR media URLs (#1325, #1347) ---

/// HMAC over the path of an IVR audio URL the worker hands a telephony
/// provider (an operator-uploaded prompt or generated speech), so the public
/// media routes serve only URLs the worker minted.
pub const HMAC_IVR_MEDIA_URL: &str = "llamenos:ivr-media-url:v1";

// --- SAS Derivation (EP02) ---

/// Domain separation for SAS emoji derivation (device verification ceremony)
pub const LABEL_SAS_DERIVE: &str = "llamenos:sas-derive:v1";

// --- Device-local storage ---

/// Offline write queue, sealed at rest under a key derived from THIS device's
/// own X25519 seed (`encryption::seal_device_local`). Per-device data: never
/// hub-shared, never leaves the device.
pub const LABEL_OFFLINE_QUEUE: &str = "llamenos:offline-queue:v1";

// --- Hub key rotation ---

/// A hub-key rotation statement (PROTOCOL.md §2.7 "Key Rotation"), sealed with
/// `encryption::encrypt_hub_field`: the outer statement under the PREVIOUS hub
/// key, its check value under the NEW one. A member's device adopts a rotated
/// key only once the statement opens under the key it already holds.
pub const LABEL_HUB_KEY_ROTATION: &str = "llamenos:hub-key-rotation:v1";

// --- Device key binding (#2496) ---

/// Possession signature on a user-sigchain `user_init` or `device_add` link
/// (spec 2026-11-25-v2-device-linking-and-recovery §6): the device's own
/// Ed25519 key signs `L_DEVICE_POP ‖ 0x00 ‖ H(lp(utf8(user)) ‖ lp(signingPk) ‖
/// lp(encryptionPk) ‖ u16be(format))`, binding its encryption key to it and to
/// the user (`sigchain::device_pop_message`).
pub const LABEL_DEVICE_POP: &str = "llamenos:device-pop:v1";

// --- Hub authority chain (#2963; wire spec §5, §7) ---

/// Hub-chain link signature (wire spec §5.3, D11): the signer device's Ed25519
/// key signs `L_HUB_CHAIN_SIG ‖ 0x00 ‖ entryHash`, so a hub link can never be
/// confused with a user-sigchain link, which signs the raw `entryHash`.
pub const LABEL_HUB_CHAIN_SIG: &str = "llamenos:hub-chain-sig:v1";

/// Bundle permission commitment (wire spec §5.5, D12):
/// `permsHash = H(lp(L_HUB_BUNDLE_PERMS) ‖ lp(p_1) ‖ … ‖ lp(p_k))`.
pub const LABEL_HUB_BUNDLE_PERMS: &str = "llamenos:hub-bundle-perms:v1";

/// Recovery approval signature (wire spec §5.8, D14): a share holder's device
/// signs `L_RECOVERY_APPROVAL ‖ 0x00 ‖ H(canonical(approval without sig))`.
pub const LABEL_RECOVERY_APPROVAL: &str = "llamenos:recovery-approval:v1";

/// Hub invite record signature (wire spec §5.7, #3142): the inviter's device
/// signs `L_HUB_INVITE_SIG ‖ 0x00 ‖ H(canonical(invite record without sig))`.
/// The same label opens `H(lp(L_HUB_INVITE_SIG) ‖ lp(code))`, the invite code
/// hash the record names.
pub const LABEL_HUB_INVITE_SIG: &str = "llamenos:hub-invite-sig:v1";

/// A volunteer's personal phone number at rest (#2181, D3) — AES-256-GCM under a
/// key HKDF-derived from SERVER_KEK (HKDF info = this label, AAD = the user's
/// pubkey). The server must read the number to dial the PSTN ring leg, so it is
/// sealed to the server rather than to a reader; the AAD makes a value copied onto
/// another user's row fail to open. Its own label, so the derived key is not the
/// one that opens caller numbers or contact identifiers.
pub const LABEL_USER_PHONE_SEAL: &str = "llamenos:user-phone-seal:v1";

/// A device's push and VoIP tokens at rest (#2181, D3) — SERVER_KEK under its own
/// label, AAD = the device id. FCM/APNs registration tokens resolve to a device
/// and account at Google or Apple, so a dumped `devices` table must not hold them.
pub const LABEL_DEVICE_PUSH_TOKEN_SEAL: &str = "llamenos:device-push-token-seal:v1";

/// A volunteer's display name at rest (#2181) — SERVER_KEK under its own label,
/// AAD = the user's pubkey. The server never needs the name; this seal closes the
/// at-rest disclosure (dump, backup, replica) while every client still reads the
/// name from the API. The end state is a name sealed to the hub's admin readers
/// and the user's own devices (D3/A11), which needs every client to open it.
pub const LABEL_USER_NAME_SEAL: &str = "llamenos:user-name-seal:v1";

/// The invitee's name and phone on an unredeemed invite at rest (#2181) —
/// SERVER_KEK under its own label, AAD = the invite code. Redemption opens it and
/// re-seals each value under the user's own labels for the new user's row.
pub const LABEL_INVITE_CONTACT_SEAL: &str = "llamenos:invite-contact-seal:v1";

/// A device's user-chosen name at rest (#2181) — SERVER_KEK under its own label,
/// AAD = the device id. OS-assigned device names routinely carry the owner's name.
pub const LABEL_DEVICE_NAME_SEAL: &str = "llamenos:device-name-seal:v1";

/// A hub ban's free-text reason (#2191): the admin's note about a caller, sealed
/// per reader. The content AAD is `UTF-8(label)` and the key-wrap AAD is
/// `label:key-wrap` (`crate::ban_reason`). Never used on a platform-wide ban,
/// which carries no free text.
pub const LABEL_BAN_REASON: &str = "llamenos:ban-reason:v1";

// --- Encryption v2 (#2961; wire spec §2, §7) ---

/// First field of every format-2 content AAD (wire spec §2.4, D4).
pub const LABEL_V2_CONTENT: &str = "llamenos:v2-content:v1";

/// First field of every format-2 header AAD (wire spec §2.4, D4).
pub const LABEL_V2_HEADER: &str = "llamenos:v2-header:v1";

/// HPKE `info` of a format-2 header: a tier's DEK wrapped to a group epoch or thread key (wire spec §2.7).
pub const LABEL_V2_DEK_WRAP: &str = "llamenos:v2-dek-wrap:v1";

/// Thread-key `rid` derivation: the first 16 bytes of `H(lp(L) ‖ lp(hub) ‖ lp(doc))` (wire spec §2.7).
pub const LABEL_V2_THREAD_ID: &str = "llamenos:v2-thread-id:v1";

/// Thread-key generation record signature (wire spec §2.7).
pub const LABEL_V2_THREAD_KEY_SIG: &str = "llamenos:v2-thread-key-sig:v1";

/// HPKE `info` and AAD prefix of a grant: an epoch secret wrapped to a recipient (wire spec §2.8).
pub const LABEL_V2_GROUP_GRANT: &str = "llamenos:v2-group-grant:v1";

/// Grant signature by the granter device (wire spec §2.8).
pub const LABEL_V2_GRANT_SIG: &str = "llamenos:v2-grant-sig:v1";

/// Index-key commitment carried in a `group_epoch` link (wire spec §2.9, D7).
pub const LABEL_V2_INDEX_COMMIT: &str = "llamenos:v2-index-commit:v1";

/// Index-key wrap to an epoch public key: HPKE `info` and AAD prefix (wire spec §2.9, D7).
pub const LABEL_V2_INDEX_WRAP: &str = "llamenos:v2-index-wrap:v1";

// =============================================================================
// LABEL REGISTRY — every label string at a fixed index (u8).
//
// The index is NOT on the wire: no envelope, signature or stored record carries
// it. The crate uses the registry for membership, and the index is each label's
// pinned identity.
// Indices are stable and MUST NEVER be reordered or reused. This is ENFORCED:
// `label_registry_indices_are_append_only` pins every index -> label-string
// pair against `packages/crypto/label-registry.wire.snapshot` (#1646). Append
// at the END only, then regenerate that snapshot.
//
// `packages/protocol/crypto-labels.json` is NOT the authority for these numbers.
// It is a JSON object (unordered members), it is the source of truth for the
// label STRINGS and for codegen, and its member order does not match this array
// — they diverge from index 7 onward. Never derive an index from it.
//
// The sections of the array are commented where they are declared. Index 53 is
// a TOMBSTONE (was LABEL_ECIES_V2_SALT — ECIES removed, index reserved).
// =============================================================================

pub const LABEL_REGISTRY: &[&str] = &[
    // 0-3: Key wrapping
    LABEL_NOTE_KEY,      // 0
    LABEL_FILE_KEY,      // 1
    LABEL_FILE_METADATA, // 2
    LABEL_HUB_KEY_WRAP,  // 3
    // 4-7: Content encryption
    LABEL_TRANSCRIPTION,  // 4
    LABEL_MESSAGE,        // 5
    LABEL_CALL_META,      // 6
    LABEL_SHIFT_SCHEDULE, // 7
    // 8-12: HKDF contexts
    HKDF_SALT,           // 8
    HKDF_CONTEXT_NOTES,  // 9
    HKDF_CONTEXT_DRAFTS, // 10
    HKDF_CONTEXT_EXPORT, // 11
    LABEL_HUB_EVENT,     // 12
    // 13: Key agreement
    LABEL_DEVICE_PROVISION, // 13
    // 14-15: SAS
    SAS_SALT, // 14
    SAS_INFO, // 15
    // 16: Auth
    AUTH_PREFIX, // 16
    // 17-21: HMAC prefixes
    HMAC_PHONE_PREFIX,     // 17
    HMAC_IP_PREFIX,        // 18
    HMAC_KEYID_PREFIX,     // 19
    HMAC_SUBSCRIBER,       // 20
    HMAC_PREFERENCE_TOKEN, // 21
    // 22-23: Recovery/backup
    RECOVERY_SALT, // 22
    LABEL_BACKUP,  // 23
    // 24-25: Server identity
    LABEL_SERVER_NOSTR_KEY,      // 24
    LABEL_SERVER_NOSTR_KEY_INFO, // 25
    // 26-27: Push
    LABEL_PUSH_WAKE, // 26
    LABEL_PUSH_FULL, // 27
    // 28-34: CMS
    LABEL_CONTACT_ID,      // 28
    LABEL_CONTACT_PROFILE, // 29
    LABEL_CASE_SUMMARY,    // 30
    LABEL_CASE_FIELDS,     // 31
    LABEL_EVENT_DETAILS,   // 32
    LABEL_BLIND_INDEX_KEY, // 33
    LABEL_CROSS_HUB_SHARE, // 34
    // 35-40: CMS HMAC
    HMAC_CONTACT_NAME,  // 35
    HMAC_CONTACT_TAG,   // 36
    HMAC_CASE_STATUS,   // 37
    HMAC_CASE_SEVERITY, // 38
    HMAC_CASE_CATEGORY, // 39
    HMAC_EVENT_TYPE,    // 40
    // 41-45: PUK
    LABEL_PUK_SIGN,           // 41
    LABEL_PUK_DH,             // 42
    LABEL_PUK_SECRETBOX,      // 43
    LABEL_PUK_WRAP_TO_DEVICE, // 44
    LABEL_PUK_PREVIOUS_GEN,   // 45
    // 46: Device auth
    LABEL_DEVICE_AUTH, // 46
    // 47-48: Items key / note epoch
    LABEL_ITEMS_KEY_EXPORT, // 47
    LABEL_NOTE_EPOCH_KEY,   // 48
    // 49: Hub PTK
    LABEL_HUB_PTK_PREV_GEN, // 49
    // 50-51: SFrame
    LABEL_SFRAME_CALL_SECRET, // 50
    LABEL_SFRAME_BASE_KEY,    // 51
    // 52: MLS
    LABEL_MLS_PROVISION, // 52
    // 53-56: Salt/derivation labels
    "",                      // 53 — TOMBSTONE (was LABEL_ECIES_V2_SALT, ECIES removed)
    LABEL_PROVISIONING_SALT, // 54
    LABEL_BLIND_INDEX_FIELD, // 55
    LABEL_HUB_PTK,           // 56
    // 57-68: New labels (synced from crypto-labels.json)
    NOSTR_EVENT_TAG,                        // 57
    LABEL_PROVISION_PREFIX,                 // 58
    LABEL_STRONGHOLD,                       // 59
    LABEL_STORAGE_CREDENTIAL_WRAP,          // 60
    LABEL_SERVER_NOSTR_SIGNING_KEY,         // 61
    LABEL_SERVER_NOSTR_SIGNING_KEY_INFO,    // 62
    LABEL_SERVER_EVENT_ENCRYPTION_KEY,      // 63
    LABEL_SERVER_EVENT_ENCRYPTION_KEY_INFO, // 64
    LABEL_HUB_EVENT_EPOCH,                  // 65
    LABEL_SERVER_SIGNING_KEY,               // 66
    LABEL_SERVER_SIGNING_INFO,              // 67
    LABEL_WS_CHALLENGE,                     // 68
    // 69-72: EP08 Account Lifecycle
    LABEL_AUDIT_USER_KEY_WRAP,  // 69
    LABEL_ERASURE_OVERRIDE_SIG, // 70
    LABEL_AUDIT_DETAILS,        // 71
    LABEL_DEVICE_WIPE_SIG,      // 72
    // 73-76: Recovery Group (EP09-P1)
    LABEL_RECOVERY_GROUP_SHARE_WRAP, // 73
    LABEL_RECOVERY_PUK_SEED_WRAP,    // 74
    LABEL_RECOVERY_SHARE_CONTRIBUTE, // 75
    LABEL_RECOVERY_LIVENESS_PROOF,   // 76
    // 77-79: Role Encryption (EP01)
    LABEL_PLATFORM_ROLE_NAME_ENCRYPT, // 77
    LABEL_PLATFORM_ROLE_DESC_ENCRYPT, // 78
    LABEL_HUB_ROLE_ENCRYPT,           // 79
    // 80: EP02 Device Identity
    LABEL_SAS_DERIVE, // 80
    // 81-84: Shift/Availability (EP07)
    LABEL_AVAILABILITY_REASON, // 81
    LABEL_RING_GROUP_NAME,     // 82
    LABEL_SHIFT_NAME,          // 83
    LABEL_SHIFT_OVERRIDE_NOTE, // 84
    // 85-86: Teams/Tags (EP03)
    LABEL_TEAM_ENCRYPT, // 85
    LABEL_TAG_ENCRYPT,  // 86
    // 87: Entity Type (EP06)
    LABEL_ENTITY_TYPE_DEFINITION, // 87
    // 88-89: Epic B Crypto Fixes
    LABEL_SFRAME_NONCE,  // 88
    LABEL_SHAMIR_COMMIT, // 89
    // 90-91: Desktop Key Management (Security Audit)
    LABEL_BACKUP_HKDF_INFO,       // 90
    LABEL_DEVICE_ENCRYPTION_SEED, // 91
    // 92: Account Lockdown
    LABEL_LOCKDOWN_INTENT, // 92
    // 93-95: Firehose Agent (EP-Firehose)
    LABEL_FIREHOSE_AGENT_SEAL,     // 93
    LABEL_FIREHOSE_BUFFER_ENCRYPT, // 94
    LABEL_FIREHOSE_REPORT_WRAP,    // 95
    // 96: IVR media URL signing (#1325, #1347)
    HMAC_IVR_MEDIA_URL, // 96
    // 97: nonce-less device auth message shape (#1389)
    LABEL_DEVICE_AUTH_NO_NONCE, // 97
    // 98: per-volunteer SIP registrar (#1556)
    HMAC_SIP_VOLUNTEER_SECRET, // 98
    // 99: Device provisioning key bundle
    LABEL_DEVICE_PROVISION_BUNDLE, // 99
    // 100: Device provisioning claim signature (#1865)
    LABEL_DEVICE_PROVISION_CLAIM, // 100
    // 101: Server seal of the per-user audit key (#2054)
    LABEL_AUDIT_USER_KEY_SERVER_SEAL, // 101
    // 102-104: Ban-list hashing and the live-call caller number seal (#2182)
    HMAC_BAN_PREFIX,          // 102
    LABEL_BAN_KEY_DERIVE,     // 103
    LABEL_CALLER_NUMBER_SEAL, // 104
    // 105-106: Messaging-thread hashing prefix and per-hub key derivation (#2182)
    HMAC_MESSAGING_CONTACT_PREFIX,   // 105
    LABEL_MESSAGING_CONTACT_HUB_KEY, // 106
    // 107: Server seal of a stored call recording (#2309)
    LABEL_CALL_RECORDING_SEAL, // 107
    // 108: Keyed reference to a provider identifier for logs and audit rows (#2333)
    LABEL_PROVIDER_REF_KEY, // 108
    // 109: Case comment, sealed per purpose by `case_record` (#2499)
    LABEL_CASE_COMMENT, // 109
    // 110: Device-local offline write queue, sealed by `encryption::seal_device_local`
    LABEL_OFFLINE_QUEUE, // 110
    // 111: Hub key rotation statement (PROTOCOL.md §2.7)
    LABEL_HUB_KEY_ROTATION, // 111
    // 112: Device possession signature on user_init / device_add (#2496)
    LABEL_DEVICE_POP, // 112
    // 113: Hub-chain link signature (#2963, wire spec §5.3)
    LABEL_HUB_CHAIN_SIG, // 113
    // 114: Bundle permission commitment (#2963, wire spec §5.5)
    LABEL_HUB_BUNDLE_PERMS, // 114
    // 115: Recovery approval signature (#2963, wire spec §5.8)
    LABEL_RECOVERY_APPROVAL, // 115
    // 116: Hub invite record signature (#3142, wire spec §5.7)
    LABEL_HUB_INVITE_SIG, // 116
    // 117: Server seal of a volunteer's phone number (#2181)
    LABEL_USER_PHONE_SEAL, // 117
    // 118: Server seal of a device's push / VoIP tokens (#2181)
    LABEL_DEVICE_PUSH_TOKEN_SEAL, // 118
    // 119: Server seal of a volunteer's display name (#2181)
    LABEL_USER_NAME_SEAL, // 119
    // 120: Server seal of an invitee's name and phone on an invite (#2181)
    LABEL_INVITE_CONTACT_SEAL, // 120
    // 121: Server seal of a device's name (#2181)
    LABEL_DEVICE_NAME_SEAL, // 121
    // 122: A hub ban's sealed free-text reason (#2191)
    LABEL_BAN_REASON, // 122
    // 123: wire spec §7 (#2961)
    LABEL_V2_CONTENT, // 123
    // 124: wire spec §7 (#2961)
    LABEL_V2_HEADER, // 124
    // 125: wire spec §7 (#2961)
    LABEL_V2_DEK_WRAP, // 125
    // 126: wire spec §7 (#2961)
    LABEL_V2_THREAD_ID, // 126
    // 127: wire spec §7 (#2961)
    LABEL_V2_THREAD_KEY_SIG, // 127
    // 128: wire spec §7 (#2961)
    LABEL_V2_GROUP_GRANT, // 128
    // 129: wire spec §7 (#2961)
    LABEL_V2_GRANT_SIG, // 129
    // 130: wire spec §7 (#2961)
    LABEL_V2_INDEX_COMMIT, // 130
    // 131: wire spec §7 (#2961)
    LABEL_V2_INDEX_WRAP, // 131
    // 132: Fixed input of the BAN_HASH_KEY fingerprint (#2829, #3965)
    LABEL_BAN_KEY_FINGERPRINT, // 132
    // 133: Member key fingerprint an admin compares before approving (#3971)
    LABEL_MEMBER_KEY_FINGERPRINT, // 133
    // 134: Per-file segment key derivation (#3245, files spec §3.1)
    LABEL_V2_FILE_SEGMENT_KEY, // 134
    // 135: One sealed file segment's AAD (#3245, files spec §3.1)
    LABEL_V2_FILE_SEGMENT, // 135
    // 136: Uploader signature over a file (#3245, files spec §5)
    LABEL_V2_FILE_SIG, // 136
    // 137: Erased-actor marker (#4186)
    HMAC_ERASED_ACTOR_PREFIX, // 137
    // 138: Server seal of a conversation's sender identifier (#3620)
    LABEL_CONVERSATION_CONTACT_SEAL, // 138
    // 139: Server seal of a blast subscriber's identifier (#3620)
    LABEL_BLAST_SUBSCRIBER_SEAL, // 139
    // 140: Server seal of a queued Signal message's recipient (#3620)
    LABEL_SIGNAL_QUEUE_RECIPIENT_SEAL, // 140
    // 141: Server seal of a queued Signal message's body (#3620)
    LABEL_SIGNAL_QUEUE_BODY_SEAL, // 141
    // 142: Server seal of a telephony provider's credentials (#3620)
    LABEL_PROVIDER_CREDENTIAL_SEAL, // 142
    // 143: Server seal of the messaging channels' credentials (#3620)
    LABEL_MESSAGING_SECRETS_SEAL, // 143
    // 144: Server seal of a Signal/A2P registration's stored value (#3620)
    LABEL_PROVIDER_REGISTRATION_SEAL, // 144
    // 145: Signal-notifier identifier store encryption key (#2137)
    LABEL_SIGNAL_NOTIFIER_STORE_KEY, // 145
    // 146: Signal-notifier identifier hash key (#2137)
    LABEL_SIGNAL_NOTIFIER_HANDLE_KEY, // 146
    // 147: Fingerprint of a server secret, recorded beside the data (#2176)
    HMAC_SERVER_SECRET_CHECK_PREFIX, // 147
];

/// Look up a label string by its registry index.
///
/// Returns `None` for out-of-range indices and for tombstoned ones (empty strings).
pub fn id_to_label(id: u8) -> Option<&'static str> {
    LABEL_REGISTRY
        .get(id as usize)
        .copied()
        .filter(|s| !s.is_empty())
}

use std::collections::HashMap;
use std::sync::LazyLock;

static LABEL_MAP: LazyLock<HashMap<&'static str, u8>> = LazyLock::new(|| {
    let mut map = HashMap::with_capacity(LABEL_REGISTRY.len());
    for (i, &label) in LABEL_REGISTRY.iter().enumerate() {
        if !label.is_empty() {
            map.insert(label, i as u8);
        }
    }
    map
});

/// Look up the registry index of a label string; `None` means unregistered.
///
/// Empty strings (tombstoned indices) are never matched.
pub fn label_to_id(label: &str) -> Option<u8> {
    if label.is_empty() {
        return None;
    }
    LABEL_MAP.get(label).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ensure all label constants match the TypeScript originals exactly.
    #[test]
    fn labels_match_expected_values() {
        assert_eq!(LABEL_NOTE_KEY, "llamenos:note-key");
        assert_eq!(LABEL_FILE_KEY, "llamenos:file-key");
        assert_eq!(LABEL_FILE_METADATA, "llamenos:file-metadata");
        assert_eq!(LABEL_HUB_KEY_WRAP, "llamenos:hub-key-wrap");
        assert_eq!(LABEL_TRANSCRIPTION, "llamenos:transcription");
        assert_eq!(LABEL_MESSAGE, "llamenos:message");
        assert_eq!(LABEL_CALL_META, "llamenos:call-meta");
        assert_eq!(LABEL_SHIFT_SCHEDULE, "llamenos:shift-schedule");
        assert_eq!(HKDF_SALT, "llamenos:hkdf-salt:v1");
        assert_eq!(HKDF_CONTEXT_NOTES, "llamenos:notes");
        assert_eq!(HKDF_CONTEXT_DRAFTS, "llamenos:drafts");
        assert_eq!(HKDF_CONTEXT_EXPORT, "llamenos:export");
        assert_eq!(LABEL_HUB_EVENT, "llamenos:hub-event");
        assert_eq!(LABEL_DEVICE_PROVISION, "llamenos:device-provision");
        assert_eq!(SAS_SALT, "llamenos:sas");
        assert_eq!(SAS_INFO, "llamenos:provisioning-sas");
        assert_eq!(AUTH_PREFIX, "llamenos:auth:");
        assert_eq!(HMAC_PHONE_PREFIX, "llamenos:phone:");
        assert_eq!(HMAC_IP_PREFIX, "llamenos:ip:");
        assert_eq!(HMAC_KEYID_PREFIX, "llamenos:keyid:");
        assert_eq!(HMAC_SUBSCRIBER, "llamenos:subscriber");
        assert_eq!(HMAC_PREFERENCE_TOKEN, "llamenos:preference-token");
        assert_eq!(HMAC_ERASED_ACTOR_PREFIX, "llamenos:erased-actor:v1:");
        assert_eq!(
            HMAC_SERVER_SECRET_CHECK_PREFIX,
            "llamenos:server-secret-check:v1:"
        );
        assert_eq!(RECOVERY_SALT, "llamenos:recovery");
        assert_eq!(LABEL_BACKUP, "llamenos:backup");
        assert_eq!(LABEL_SERVER_NOSTR_KEY, "llamenos:server-nostr-key");
        assert_eq!(LABEL_SERVER_NOSTR_KEY_INFO, "llamenos:server-nostr-key:v1");
        assert_eq!(LABEL_PUSH_WAKE, "llamenos:push-wake");
        assert_eq!(LABEL_PUSH_FULL, "llamenos:push-full");
        assert_eq!(LABEL_CONTACT_ID, "llamenos:contact-identifier");
    }

    /// Verify new v3 labels are present.
    #[test]
    fn new_v3_labels() {
        assert_eq!(LABEL_PUK_SIGN, "llamenos:puk:sign:v1");
        assert_eq!(LABEL_PUK_DH, "llamenos:puk:dh:v1");
        assert_eq!(LABEL_PUK_SECRETBOX, "llamenos:puk:secretbox:v1");
        assert_eq!(LABEL_PUK_WRAP_TO_DEVICE, "llamenos:puk:wrap:device:v1");
        assert_eq!(LABEL_PUK_PREVIOUS_GEN, "llamenos:puk:prev-gen:v1");
        assert_eq!(LABEL_DEVICE_AUTH, "llamenos:device-auth:v1");
        assert_eq!(
            LABEL_DEVICE_AUTH_NO_NONCE,
            "llamenos:device-auth-no-nonce:v1"
        );
        assert_eq!(LABEL_ITEMS_KEY_EXPORT, "llamenos:items-key-export:v1");
        assert_eq!(LABEL_NOTE_EPOCH_KEY, "llamenos:note-epoch-key:v1");
        assert_eq!(LABEL_HUB_PTK_PREV_GEN, "llamenos:hub-ptk:prev-gen:v1");
        assert_eq!(LABEL_SFRAME_CALL_SECRET, "llamenos:sframe-call-secret:v1");
        assert_eq!(LABEL_SFRAME_BASE_KEY, "llamenos:sframe-base-key:v1");
        assert_eq!(LABEL_MLS_PROVISION, "llamenos:mls-provision:v1");
        assert_eq!(LABEL_PROVISIONING_SALT, "llamenos:provisioning:v1");
        assert_eq!(LABEL_BLIND_INDEX_FIELD, "llamenos:blind-idx:");
        assert_eq!(LABEL_HUB_PTK, "llamenos:hub-ptk:v1");
        assert_eq!(
            LABEL_STORAGE_CREDENTIAL_WRAP,
            "llamenos:storage-credential-wrap"
        );
        assert_eq!(
            LABEL_SERVER_NOSTR_SIGNING_KEY,
            "llamenos:server-nostr-signing:v1"
        );
        assert_eq!(
            LABEL_SERVER_NOSTR_SIGNING_KEY_INFO,
            "llamenos:server-nostr-signing-info:v1"
        );
        assert_eq!(
            LABEL_SERVER_EVENT_ENCRYPTION_KEY,
            "llamenos:server-event-encryption:v1"
        );
        assert_eq!(
            LABEL_SERVER_EVENT_ENCRYPTION_KEY_INFO,
            "llamenos:server-event-encryption-info:v1"
        );
        assert_eq!(LABEL_HUB_EVENT_EPOCH, "llamenos:hub-event-epoch:v1");
        assert_eq!(LABEL_SERVER_SIGNING_KEY, "llamenos:server-signing-key:v1");
        assert_eq!(
            LABEL_SERVER_SIGNING_INFO,
            "llamenos:server-signing-key-info:v1"
        );
        assert_eq!(LABEL_WS_CHALLENGE, "llamenos:ws-auth:v1");
        assert_eq!(LABEL_AUDIT_USER_KEY_WRAP, "llamenos:audit-user-key-wrap:v1");
        assert_eq!(
            LABEL_ERASURE_OVERRIDE_SIG,
            "llamenos:erasure-override-sig:v1"
        );
        assert_eq!(LABEL_AUDIT_DETAILS, "llamenos:audit-details:v1");
        assert_eq!(LABEL_DEVICE_WIPE_SIG, "llamenos:device-wipe-sig:v1");
        assert_eq!(
            LABEL_RECOVERY_GROUP_SHARE_WRAP,
            "llamenos:recovery-group:share-wrap:v1"
        );
        assert_eq!(
            LABEL_RECOVERY_PUK_SEED_WRAP,
            "llamenos:recovery-group:puk-seed-wrap:v1"
        );
        assert_eq!(
            LABEL_RECOVERY_SHARE_CONTRIBUTE,
            "llamenos:recovery-group:share-contribute:v1"
        );
        assert_eq!(
            LABEL_RECOVERY_LIVENESS_PROOF,
            "llamenos:recovery-group:liveness-proof:v1"
        );
        assert_eq!(
            LABEL_PLATFORM_ROLE_NAME_ENCRYPT,
            "llamenos:platform-role-name-encrypt:v1"
        );
        assert_eq!(
            LABEL_PLATFORM_ROLE_DESC_ENCRYPT,
            "llamenos:platform-role-desc-encrypt:v1"
        );
        assert_eq!(LABEL_HUB_ROLE_ENCRYPT, "llamenos:hub-role-encrypt:v1");
        assert_eq!(LABEL_SAS_DERIVE, "llamenos:sas-derive:v1");
        assert_eq!(LABEL_AVAILABILITY_REASON, "llamenos:availability-reason");
        assert_eq!(LABEL_RING_GROUP_NAME, "llamenos:ring-group-name");
        assert_eq!(LABEL_SHIFT_NAME, "llamenos:shift-name");
        assert_eq!(LABEL_SHIFT_OVERRIDE_NOTE, "llamenos:shift-override-note");
        assert_eq!(LABEL_TEAM_ENCRYPT, "llamenos:team-field:v1");
        assert_eq!(LABEL_TAG_ENCRYPT, "llamenos:tag-field:v1");
        assert_eq!(LABEL_ENTITY_TYPE_DEFINITION, "llamenos:entity-type-def:v1");
        assert_eq!(LABEL_SFRAME_NONCE, "llamenos:sframe-nonce:v1");
        assert_eq!(LABEL_SHAMIR_COMMIT, "llamenos:shamir-commit:v1");
        assert_eq!(LABEL_BACKUP_HKDF_INFO, "llamenos:backup:v1");
        assert_eq!(
            LABEL_DEVICE_ENCRYPTION_SEED,
            "llamenos:device-encryption-seed:v1"
        );
        assert_eq!(LABEL_LOCKDOWN_INTENT, "llamenos:lockdown-intent:v1");
        assert_eq!(LABEL_FIREHOSE_AGENT_SEAL, "llamenos:firehose:agent-seal");
        assert_eq!(
            LABEL_FIREHOSE_BUFFER_ENCRYPT,
            "llamenos:firehose:buffer-encrypt"
        );
        assert_eq!(LABEL_FIREHOSE_REPORT_WRAP, "llamenos:firehose:report-wrap");
        assert_eq!(HMAC_IVR_MEDIA_URL, "llamenos:ivr-media-url:v1");
        assert_eq!(
            HMAC_SIP_VOLUNTEER_SECRET,
            "llamenos:sip-volunteer-secret:v1"
        );
        assert_eq!(
            LABEL_DEVICE_PROVISION_BUNDLE,
            "llamenos:device-provision-bundle:v1"
        );
        assert_eq!(
            LABEL_DEVICE_PROVISION_CLAIM,
            "llamenos:device-provision-claim:v1"
        );
        assert_eq!(
            LABEL_AUDIT_USER_KEY_SERVER_SEAL,
            "llamenos:audit-user-key-server-seal:v1"
        );
        assert_eq!(HMAC_BAN_PREFIX, "llamenos:ban:");
        assert_eq!(LABEL_BAN_KEY_DERIVE, "llamenos:ban-key-derive:v1");
        assert_eq!(LABEL_BAN_KEY_FINGERPRINT, "llamenos:ban-key-fingerprint:v1");
        assert_eq!(
            LABEL_MEMBER_KEY_FINGERPRINT,
            "llamenos:member-key-fingerprint:v1"
        );
        assert_eq!(LABEL_CALLER_NUMBER_SEAL, "llamenos:caller-number-seal:v1");
        assert_eq!(LABEL_USER_PHONE_SEAL, "llamenos:user-phone-seal:v1");
        assert_eq!(
            LABEL_DEVICE_PUSH_TOKEN_SEAL,
            "llamenos:device-push-token-seal:v1"
        );
        assert_eq!(LABEL_USER_NAME_SEAL, "llamenos:user-name-seal:v1");
        assert_eq!(LABEL_INVITE_CONTACT_SEAL, "llamenos:invite-contact-seal:v1");
        assert_eq!(LABEL_DEVICE_NAME_SEAL, "llamenos:device-name-seal:v1");
        assert_eq!(HMAC_MESSAGING_CONTACT_PREFIX, "llamenos:messaging-contact:");
        assert_eq!(
            LABEL_MESSAGING_CONTACT_HUB_KEY,
            "llamenos:messaging-contact-hub-key:v1"
        );
        assert_eq!(LABEL_CALL_RECORDING_SEAL, "llamenos:call-recording-seal:v1");
        assert_eq!(LABEL_PROVIDER_REF_KEY, "llamenos:provider-ref-key:v1");
        assert_eq!(LABEL_CASE_COMMENT, "llamenos:case-comment");
        assert_eq!(LABEL_HUB_KEY_ROTATION, "llamenos:hub-key-rotation:v1");
    }

    /// Verify registry index stability.
    ///
    /// A hand-maintained spot-check of index -> CONSTANT, and partial: it names
    /// 69 of the 110 indices (1-4, 6-15, 17-25, 27-40, 42-45 and 96 are absent),
    /// and it cannot see a changed label STRING behind an unchanged constant
    /// name. `label_registry_indices_are_append_only` below is the complete
    /// form — index -> string for every entry, pinned in a snapshot file. This
    /// test is kept as a readable, redundant cross-check, not as the guard.
    #[test]
    fn registry_indices_stable() {
        assert_eq!(id_to_label(0), Some(LABEL_NOTE_KEY));
        assert_eq!(id_to_label(5), Some(LABEL_MESSAGE));
        assert_eq!(id_to_label(16), Some(AUTH_PREFIX));
        assert_eq!(id_to_label(26), Some(LABEL_PUSH_WAKE));
        assert_eq!(id_to_label(41), Some(LABEL_PUK_SIGN));
        assert_eq!(id_to_label(46), Some(LABEL_DEVICE_AUTH));
        assert_eq!(id_to_label(52), Some(LABEL_MLS_PROVISION));
        assert_eq!(id_to_label(53), None); // tombstone (was LABEL_ECIES_V2_SALT)
        assert_eq!(id_to_label(54), Some(LABEL_PROVISIONING_SALT));
        assert_eq!(id_to_label(55), Some(LABEL_BLIND_INDEX_FIELD));
        assert_eq!(id_to_label(56), Some(LABEL_HUB_PTK));
        assert_eq!(id_to_label(57), Some(NOSTR_EVENT_TAG));
        assert_eq!(id_to_label(58), Some(LABEL_PROVISION_PREFIX));
        assert_eq!(id_to_label(59), Some(LABEL_STRONGHOLD));
        assert_eq!(id_to_label(60), Some(LABEL_STORAGE_CREDENTIAL_WRAP));
        assert_eq!(id_to_label(61), Some(LABEL_SERVER_NOSTR_SIGNING_KEY));
        assert_eq!(id_to_label(62), Some(LABEL_SERVER_NOSTR_SIGNING_KEY_INFO));
        assert_eq!(id_to_label(63), Some(LABEL_SERVER_EVENT_ENCRYPTION_KEY));
        assert_eq!(
            id_to_label(64),
            Some(LABEL_SERVER_EVENT_ENCRYPTION_KEY_INFO)
        );
        assert_eq!(id_to_label(65), Some(LABEL_HUB_EVENT_EPOCH));
        assert_eq!(id_to_label(66), Some(LABEL_SERVER_SIGNING_KEY));
        assert_eq!(id_to_label(67), Some(LABEL_SERVER_SIGNING_INFO));
        assert_eq!(id_to_label(68), Some(LABEL_WS_CHALLENGE));
        assert_eq!(id_to_label(69), Some(LABEL_AUDIT_USER_KEY_WRAP));
        assert_eq!(id_to_label(70), Some(LABEL_ERASURE_OVERRIDE_SIG));
        assert_eq!(id_to_label(71), Some(LABEL_AUDIT_DETAILS));
        assert_eq!(id_to_label(72), Some(LABEL_DEVICE_WIPE_SIG));
        assert_eq!(id_to_label(73), Some(LABEL_RECOVERY_GROUP_SHARE_WRAP));
        assert_eq!(id_to_label(74), Some(LABEL_RECOVERY_PUK_SEED_WRAP));
        assert_eq!(id_to_label(75), Some(LABEL_RECOVERY_SHARE_CONTRIBUTE));
        assert_eq!(id_to_label(76), Some(LABEL_RECOVERY_LIVENESS_PROOF));
        assert_eq!(id_to_label(77), Some(LABEL_PLATFORM_ROLE_NAME_ENCRYPT));
        assert_eq!(id_to_label(78), Some(LABEL_PLATFORM_ROLE_DESC_ENCRYPT));
        assert_eq!(id_to_label(79), Some(LABEL_HUB_ROLE_ENCRYPT));
        assert_eq!(id_to_label(80), Some(LABEL_SAS_DERIVE));
        assert_eq!(id_to_label(81), Some(LABEL_AVAILABILITY_REASON));
        assert_eq!(id_to_label(82), Some(LABEL_RING_GROUP_NAME));
        assert_eq!(id_to_label(83), Some(LABEL_SHIFT_NAME));
        assert_eq!(id_to_label(84), Some(LABEL_SHIFT_OVERRIDE_NOTE));
        assert_eq!(id_to_label(85), Some(LABEL_TEAM_ENCRYPT));
        assert_eq!(id_to_label(86), Some(LABEL_TAG_ENCRYPT));
        assert_eq!(id_to_label(87), Some(LABEL_ENTITY_TYPE_DEFINITION));
        assert_eq!(id_to_label(88), Some(LABEL_SFRAME_NONCE));
        assert_eq!(id_to_label(89), Some(LABEL_SHAMIR_COMMIT));
        assert_eq!(id_to_label(90), Some(LABEL_BACKUP_HKDF_INFO));
        assert_eq!(id_to_label(91), Some(LABEL_DEVICE_ENCRYPTION_SEED));
        assert_eq!(id_to_label(92), Some(LABEL_LOCKDOWN_INTENT));
        assert_eq!(id_to_label(93), Some(LABEL_FIREHOSE_AGENT_SEAL));
        assert_eq!(id_to_label(94), Some(LABEL_FIREHOSE_BUFFER_ENCRYPT));
        assert_eq!(id_to_label(95), Some(LABEL_FIREHOSE_REPORT_WRAP));
        assert_eq!(id_to_label(96), Some(HMAC_IVR_MEDIA_URL));
        assert_eq!(id_to_label(97), Some(LABEL_DEVICE_AUTH_NO_NONCE));
        assert_eq!(id_to_label(98), Some(HMAC_SIP_VOLUNTEER_SECRET));
        assert_eq!(id_to_label(99), Some(LABEL_DEVICE_PROVISION_BUNDLE));
        assert_eq!(id_to_label(100), Some(LABEL_DEVICE_PROVISION_CLAIM));
        assert_eq!(id_to_label(101), Some(LABEL_AUDIT_USER_KEY_SERVER_SEAL));
        assert_eq!(id_to_label(102), Some(HMAC_BAN_PREFIX));
        assert_eq!(id_to_label(103), Some(LABEL_BAN_KEY_DERIVE));
        assert_eq!(id_to_label(104), Some(LABEL_CALLER_NUMBER_SEAL));
        assert_eq!(id_to_label(105), Some(HMAC_MESSAGING_CONTACT_PREFIX));
        assert_eq!(id_to_label(106), Some(LABEL_MESSAGING_CONTACT_HUB_KEY));
        assert_eq!(id_to_label(107), Some(LABEL_CALL_RECORDING_SEAL));
        assert_eq!(id_to_label(108), Some(LABEL_PROVIDER_REF_KEY));
        assert_eq!(id_to_label(109), Some(LABEL_CASE_COMMENT));
        assert_eq!(id_to_label(117), Some(LABEL_USER_PHONE_SEAL));
        assert_eq!(id_to_label(118), Some(LABEL_DEVICE_PUSH_TOKEN_SEAL));
        assert_eq!(id_to_label(119), Some(LABEL_USER_NAME_SEAL));
        assert_eq!(id_to_label(120), Some(LABEL_INVITE_CONTACT_SEAL));
        assert_eq!(id_to_label(121), Some(LABEL_DEVICE_NAME_SEAL));
        assert_eq!(id_to_label(132), Some(LABEL_BAN_KEY_FINGERPRINT));
        assert_eq!(id_to_label(133), Some(LABEL_MEMBER_KEY_FINGERPRINT));
    }

    /// Verify bidirectional lookup (skipping tombstoned indices).
    #[test]
    fn label_id_roundtrip() {
        for (i, &label) in LABEL_REGISTRY.iter().enumerate() {
            if label.is_empty() {
                // Tombstoned index — id_to_label returns None, label_to_id("") returns None
                assert_eq!(
                    id_to_label(i as u8),
                    None,
                    "tombstone at index {i} should return None"
                );
                continue;
            }
            assert_eq!(
                label_to_id(label),
                Some(i as u8),
                "label_to_id failed for {label}"
            );
            assert_eq!(
                id_to_label(i as u8),
                Some(label),
                "id_to_label failed for index {i}"
            );
        }
    }

    /// Verify unknown IDs return None.
    #[test]
    fn unknown_id_returns_none() {
        assert_eq!(id_to_label(255), None);
        assert_eq!(label_to_id("nonexistent:label"), None);
    }

    #[test]
    fn label_lookup_is_hashmap_backed() {
        // Round-trip all labels
        for (i, &label) in LABEL_REGISTRY.iter().enumerate() {
            if !label.is_empty() {
                assert_eq!(label_to_id(label), Some(i as u8));
                assert_eq!(id_to_label(i as u8), Some(label));
            }
        }
        // Unknown labels
        assert_eq!(label_to_id("llamenos:nonexistent:v1"), None);
        assert_eq!(label_to_id(""), None);
    }

    /// Verify no duplicate labels in registry (tombstones excluded).
    #[test]
    fn no_duplicate_labels() {
        let mut seen = std::collections::HashSet::new();
        for &label in LABEL_REGISTRY {
            if label.is_empty() {
                continue; // skip tombstoned slots
            }
            assert!(seen.insert(label), "duplicate label in registry: {label}");
        }
    }

    /// CI GUARD: Every label in crypto-labels.json must exist in LABEL_REGISTRY and vice versa.
    /// This prevents the drift that has been found 4 times — if you add a label to one place,
    /// this test forces you to add it to the other.
    #[test]
    fn label_registry_matches_json() {
        let json_str = include_str!("../../../packages/protocol/crypto-labels.json");
        let json: serde_json::Value =
            serde_json::from_str(json_str).expect("crypto-labels.json is valid JSON");
        let labels_obj = json["labels"]
            .as_object()
            .expect("crypto-labels.json has 'labels' object");

        // Every label in JSON must exist in LABEL_REGISTRY with the correct value
        for (key, value) in labels_obj {
            let expected_value = value
                .as_str()
                .unwrap_or_else(|| panic!("label {key} value is not a string"));
            assert!(
                LABEL_REGISTRY.contains(&expected_value),
                "Label {key} = \"{expected_value}\" exists in crypto-labels.json but NOT in LABEL_REGISTRY"
            );
        }

        // Every non-tombstone label in LABEL_REGISTRY must exist in JSON
        for (idx, &label) in LABEL_REGISTRY.iter().enumerate() {
            if label.is_empty() {
                continue;
            } // tombstone
            let found = labels_obj.values().any(|v| v.as_str() == Some(label));
            assert!(
                found,
                "Label at index {idx} = \"{label}\" exists in LABEL_REGISTRY but NOT in crypto-labels.json"
            );
        }
    }

    /// CI GUARD: Label count in LABEL_REGISTRY (excluding tombstones) must match JSON count.
    #[test]
    fn label_count_matches_json() {
        let json_str = include_str!("../../../packages/protocol/crypto-labels.json");
        let json: serde_json::Value =
            serde_json::from_str(json_str).expect("crypto-labels.json is valid JSON");
        let json_count = json["labels"]
            .as_object()
            .expect("crypto-labels.json has 'labels' object")
            .len();
        let registry_count = LABEL_REGISTRY.iter().filter(|l| !l.is_empty()).count();
        assert_eq!(
            registry_count, json_count,
            "LABEL_REGISTRY has {registry_count} labels but crypto-labels.json has {json_count}"
        );
    }

    // =========================================================================
    // REGISTRY APPEND-ONLY GUARD (#1646)
    //
    // `LABEL_REGISTRY`'s index is each label's pinned identity, so index ->
    // label-string is a contract: it is not carried on the wire, but the specs
    // and docs cite it, and it must keep meaning what it meant. Inserting,
    // reordering, removing or re-using an index silently reassigns an identity.
    //
    // The three pre-existing guards cannot see this. `label_registry_matches_json`
    // and `label_count_matches_json` compare SET MEMBERSHIP and COUNT; both are
    // order-blind by construction (and `serde_json::Map` is a `BTreeMap` here,
    // since `preserve_order` is off, so they iterate the JSON alphabetically and
    // could not observe file order even if they tried). `no_duplicate_labels`
    // rejects a repeated string but is perfectly happy with a swap.
    //
    // Note what is deliberately NOT guarded: `packages/protocol/crypto-labels.json`
    // order. That file is a JSON object whose member order is incidental, it is
    // the source of truth for label STRINGS and codegen only, and its order has
    // never matched the registry (they diverge from index 7). A guard asserting
    // they match would be asserting something untrue of main, and making it true
    // would invent an ordering nothing reads. The registry's own indices are the
    // pinned identities, so they are what gets pinned.
    // =========================================================================

    /// The exact bytes of `label-registry.wire.snapshot`, rendered from the
    /// live `LABEL_REGISTRY`. Header included, so regenerating reproduces the
    /// file byte-for-byte.
    fn render_label_registry_snapshot() -> String {
        let mut out = String::new();
        out.push_str(SNAPSHOT_HEADER);
        for (idx, &label) in LABEL_REGISTRY.iter().enumerate() {
            let rendered = if label.is_empty() { TOMBSTONE } else { label };
            out.push_str(&format!("{idx}\t{rendered}\n"));
        }
        out
    }

    const TOMBSTONE: &str = "<TOMBSTONE>";

    const SNAPSHOT_HEADER: &str = "\
# LABEL_REGISTRY snapshot — the pinned index -> label-string identities.
#
# Each line is `<index>\\t<label string>`, where <index> is the label's position
# in LABEL_REGISTRY. The index is not carried on the wire.
# `<TOMBSTONE>` is a permanently retired index.
#
# APPEND ONLY. An existing line may NEVER change: no insertion, no reordering,
# no removal, no reuse of a tombstoned index. Any of those reassigns an index
# that is already pinned to a label.
#
# Rust constant NAMES are intentionally absent: renaming a constant does not
# change a label, so it must not churn this file. Only the strings are pinned.
#
# To APPEND a label: add it to the end of LABEL_REGISTRY, then regenerate:
#   cargo test --manifest-path packages/crypto/Cargo.toml -- --ignored \\
#     --exact labels::tests::regenerate_label_registry_snapshot
# The resulting diff must be additions at the end ONLY. A reviewer who sees a
# changed or deleted line should reject the PR, not re-run the regenerator.
";

    /// CI GUARD: `LABEL_REGISTRY` indices are append-only and permanent.
    ///
    /// Fails on insertion, reordering, removal and tombstone reuse — and on a
    /// legitimate append until the snapshot is deliberately regenerated, so the
    /// new identity is visible in review rather than implicit.
    #[test]
    fn label_registry_indices_are_append_only() {
        let expected = include_str!("../label-registry.wire.snapshot");
        let actual = render_label_registry_snapshot();
        if actual == expected {
            return;
        }

        // Parse both into `index -> string`, ignoring comments/blank lines, so
        // the failure can name the offending index instead of dumping a diff.
        fn parse(s: &str) -> Vec<String> {
            s.lines()
                .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
                .enumerate()
                .map(|(pos, l)| {
                    let (idx, label) = l
                        .split_once('\t')
                        .unwrap_or_else(|| panic!("malformed snapshot line: {l:?}"));
                    assert_eq!(
                        idx.parse::<usize>().expect("snapshot index is a number"),
                        pos,
                        "snapshot line {pos} is numbered {idx}: the file must list every index \
                         from 0 upward with no gaps"
                    );
                    label.to_string()
                })
                .collect()
        }

        let pinned = parse(expected);
        let live = parse(&actual);

        // 1. Any index that already exists must be unchanged. This is the class
        //    that is never legitimate, so report it first and loudest.
        for (idx, (was, now)) in pinned.iter().zip(live.iter()).enumerate() {
            assert_eq!(
                was, now,
                "LABEL_REGISTRY index {idx} CHANGED: it was \"{was}\" and is now \"{now}\".\n\n\
                 An index is a label's pinned identity (it is not carried on the wire). Changing \
                 it reassigns an identity that is already pinned to \"{was}\".\n\n\
                 Indices are APPEND ONLY. If you inserted or reordered a label, move it to the \
                 END of LABEL_REGISTRY instead. If you removed one, restore it, or retire it in \
                 place by replacing its entry with \"\" (a tombstone, as index 53 already is) and \
                 regenerating the snapshot. Never re-use a tombstoned index.\n\n\
                 Do NOT silence this by regenerating packages/crypto/label-registry.wire.snapshot."
            );
        }

        // 2. Nothing may be dropped off the end either.
        assert!(
            live.len() >= pinned.len(),
            "LABEL_REGISTRY SHRANK from {} entries to {}: indices {}..{} were removed.\n\n\
             Retiring a label does not free its index — the index stays spent forever. Replace \
             the entry with \"\" in place (a tombstone, as index 53 already is) rather than \
             deleting it, then regenerate the snapshot.",
            pinned.len(),
            live.len(),
            live.len(),
            pinned.len() - 1
        );

        // 3. Only a pure append is left. Legitimate, but it is a wire-format
        //    change, so it has to be recorded deliberately.
        let appended: Vec<String> = live[pinned.len()..].to_vec();
        panic!(
            "LABEL_REGISTRY grew by {} entry/entries ({}) — a CONTRACT CHANGE for every \
             platform.\n\n\
             The append itself is fine; the snapshot has to record it so the new index is \
             visible in review. Regenerate:\n\n  \
             cargo test --manifest-path packages/crypto/Cargo.toml -- --ignored --exact \
             labels::tests::regenerate_label_registry_snapshot\n\n\
             Then confirm the diff to packages/crypto/label-registry.wire.snapshot is additions \
             at the END only, and add the label to packages/protocol/crypto-labels.json as well \
             (label_registry_matches_json enforces that).",
            appended.len(),
            appended.join(", ")
        );
    }

    /// Rewrites `packages/crypto/label-registry.wire.snapshot` from the live
    /// `LABEL_REGISTRY`. `#[ignore]`d: it is a deliberate maintenance action
    /// after an APPEND, never something CI runs.
    ///
    ///   cargo test --manifest-path packages/crypto/Cargo.toml -- --ignored \
    ///     --exact labels::tests::regenerate_label_registry_snapshot
    #[test]
    #[ignore = "writes label-registry.wire.snapshot; run deliberately after appending a label"]
    fn regenerate_label_registry_snapshot() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/label-registry.wire.snapshot");
        std::fs::write(path, render_label_registry_snapshot())
            .unwrap_or_else(|e| panic!("failed to write {path}: {e}"));
        println!("wrote {path} ({} entries)", LABEL_REGISTRY.len());
    }
}
