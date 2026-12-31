// Infrastructure types — worker-internal only, never sent to client as wire format.
//
// Entity types that match @protocol/schemas exactly are re-exported below.
// Types with extra storage-only fields (encryptedSecretKey, callerNumber, etc.)
// are defined here as server-internal storage types.

import type { HubRoleAssignment, MessagingChannelType, RecipientEnvelope } from '@shared/types'
import type { OverLimitAction } from '@protocol/schemas/settings'

// ---------------------------------------------------------------------------
// Re-exports of entity types whose schema matches storage shape exactly
// ---------------------------------------------------------------------------
export type { Shift } from '@protocol/schemas/shifts'
export type { BanEntry } from '@protocol/schemas/bans'
export type { AuditLogEntry } from '@protocol/schemas/audit'
export type { EncryptedNote } from '@protocol/schemas/notes'
export type { InviteCode } from '@protocol/schemas/invites'
export type { WebAuthnSettings } from '@protocol/schemas/settings'

// ---------------------------------------------------------------------------
// Platform service interfaces (structural typing)
// ---------------------------------------------------------------------------

/** One page of a prefix listing: the objects, and where the next page starts. */
export interface BlobListPage {
  objects: Array<{ key: string; size: number; lastModified: Date }>
  /** Opaque; pass it back as `cursor`. Absent when the listing is complete. */
  nextCursor?: string
}

/** Blob storage interface (RustFS/S3-compatible). */
export interface BlobStorage {
  /**
   * `signal` aborts the request: a caller that has given up on a write closes its
   * connection, so the store does not go on to finish it after the caller's deadline.
   */
  put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array | string, opts?: { signal?: AbortSignal }): Promise<void>
  get(key: string): Promise<{ body: ReadableStream; size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>
  delete(key: string): Promise<void>
  /**
   * Bounded, paginated listing under `prefix`. A deletion that has to find every
   * blob a record owns, and the orphan report, enumerate with this: a key the
   * database no longer names can only be found by asking the store (#2364 gap 2).
   */
  list(prefix: string, opts?: { cursor?: string; limit?: number }): Promise<BlobListPage>
}

/** Transcription service interface (Whisper). */
export interface TranscriptionService {
  run(model: string, input: { audio: number[] }): Promise<{ text: string }>
}

export interface Env {
  // Transcription (CF: Ai binding, Node: Whisper HTTP client)
  AI: TranscriptionService

  // S3-compatible object storage — RustFS in every deployment
  // (apps/worker/lib/blob-storage.ts). Constructed at startup, never read
  // from the environment, so this name is internal only.
  BLOB_STORAGE: BlobStorage

  // Hub-scoped storage manager (RustFS with per-hub IAM)
  STORAGE_MANAGER?: import('../lib/storage-manager').StorageManager

  // Storage admin client for IAM operations
  STORAGE_ADMIN?: import('../lib/storage-admin').StorageAdminClient

  // Plain env vars / secrets (same on both platforms)
  TWILIO_ACCOUNT_SID: string
  TWILIO_AUTH_TOKEN: string
  TWILIO_PHONE_NUMBER: string
  // The platform admin's two keys, as two incompatible types — see
  // apps/worker/lib/hpke-recipient.ts. Ed25519 verifies the admin's request
  // signatures; X25519 is the HPKE recipient admin envelopes are sealed to.
  // The brands make `ADMIN_DECRYPTION_PUBKEY || ADMIN_PUBKEY` a type error
  // wherever a recipient is required (#1283): it used to type-check, and the
  // envelopes it produced were unopenable by anyone.
  ADMIN_PUBKEY: import('../lib/hpke-recipient').Ed25519AuthPubkey
  ADMIN_DECRYPTION_PUBKEY?: import('../lib/hpke-recipient').HpkeRecipientPubkey

  HOTLINE_NAME: string
  ENVIRONMENT: string
  /** https URL the invite page offers for installing the client (a store listing or download page). Omitted: the page offers no link. Must not name the organisation. */
  APP_DOWNLOAD_URL?: string
  WEBHOOK_BASE_URL?: string        // Public base URL used for webhook signature verification (prevents Host header spoofing)
  CORS_ALLOWED_ORIGINS?: string   // Comma-separated allowed browser origins (plain http(s) origins; no wildcard or "null"); no built-in default, required in production, https only there
  TRUST_PROXY_HEADERS?: string    // 'true' when a reverse proxy sits in front of the app; honoured only for peers in TRUSTED_PROXY_ADDRESSES
  TRUSTED_PROXY_ADDRESSES?: string // Comma-separated IPs/CIDRs (IPv4 or IPv6) the reverse proxy connects from; required in production while TRUST_PROXY_HEADERS=true
  /** Hashing key ONLY (phone/IP hashes, signed URLs). Encrypts nothing. */
  HMAC_SECRET: string
  /**
   * Key-encryption key for data the server must read back: provider
   * credentials, reply addresses, queued Signal sends. Distinct from
   * HMAC_SECRET and SERVER_SECRET (D6, #2171).
   */
  SERVER_KEK: string
  /**
   * Ban-list hash key. Delivered only as the `ban-hash-key` secret file —
   * never in `.env`, never in a config backup (D6, A16).
   */
  BAN_HASH_KEY: string
  /**
   * Messaging-thread hash key: HMAC(HKDF(key, hubId), identifier) names a
   * conversation's contact. Delivered only as the `messaging-hash-key` secret
   * file, a key of its own (D2, #2182).
   */
  MESSAGING_HASH_KEY: string
  /** Days to retain sent/dead Signal queue rows before the daily purge (default: 30). */
  SIGNAL_QUEUE_RETENTION_DAYS?: string
  /** Minutes without a heartbeat before a clock-in stops ringing and is reaped (default: 5; at least 3 heartbeats). */
  ACTIVE_SHIFT_STALE_AFTER_MINUTES?: string
  /** Seconds between runs of the stale clock-in reaper (default: 60; at most the stale window). */
  ACTIVE_SHIFT_REAP_INTERVAL_SECONDS?: string
  METRICS_SCRAPE_TOKEN?: string
  E2E_TEST_SECRET?: string
  DEV_RESET_SECRET?: string
  DEV_AUTH_BYPASS?: string           // "true" to skip Ed25519 signature verification (dev only)
  DEV_ROUTES_ENABLED?: string        // "true" to enable /test-* dev routes (dev only)


  // Server secret — hex 32 bytes used for HKDF key derivation (signing, encryption, auth)
  SERVER_SECRET?: string

  // Firehose inference agent seal key (hex 32 bytes — seals agent nsecs at rest)
  FIREHOSE_AGENT_SEAL_KEY?: string

  // Asterisk SIP bridge (optional — only when using Asterisk telephony adapter)
  SIP_BRIDGE_URL?: string         // HTTP base URL of the asterisk-bridge sidecar (e.g. http://asterisk-bridge:3000)

  // SSRF guard: hostnames of the stack's own sidecars that safeFetch's guard may reach although they
  // resolve to private (compose-network) addresses. Read from the process environment by
  // lib/ssrf-guard.ts, declared by the DEPLOY and never editable by an admin. Comma-separated; unset =
  // the compose service names (signal-bridge-filter, signal-notifier, sip-bridge, asterisk). When set it REPLACES
  // that default; the hosts of SIGNAL_NOTIFIER_URL, SIP_BRIDGE_URL and SIGNAL_BRIDGE_URL are always added.
  // Only needed when the sidecars are reached under other names (e.g. Helm service names). IP literals are ignored.
  SSRF_SIDECAR_HOSTS?: string

  // Signal notifier sidecar (signal notification service)
  SIGNAL_NOTIFIER_URL?: string         // HTTP base URL of the signal-notifier sidecar (canonical)
  SIGNAL_NOTIFIER_BEARER_TOKEN?: string // Shared bearer token for server→sidecar API auth (canonical)
  NOTIFIER_TOKEN_SECRET?: string  // HMAC secret for signing client registration tokens 

  // Per-volunteer SIP registrar (profile: asterisk/telephony — see telephony/registrar.ts).
  // Master secret from which each volunteer's unique PJSIP endpoint secret is
  // derived (HMAC-SHA256, domain-separated by HMAC_SIP_VOLUNTEER_SECRET). Not
  // the hub credential and not the ARI password: rotating it rotates every
  // volunteer's SIP secret at once.
  SIP_REGISTRAR_SECRET?: string // No fallback: in-app SIP is refused while unset
  // CoTURN relay (profile: telephony). Both must be set to mint the
  // time-limited TURN credentials /sip-token returns (RFC 8489 long-term
  // credentials against the coturn --static-auth-secret); either unset means
  // no relay is wired and clients get STUN-only ICE servers.
  TURN_HOST?: string            // Public host of the CoTURN server (also serves STUN on :3478)
  TURN_SECRET?: string          // The coturn --static-auth-secret (never the SIP secret)
  // The SIP edge's PUBLIC TLS trust anchor, published to clients in
  // /sip-token so they can VERIFY a self-hosted PBX certificate no public CA
  // vouches for — it reaches them over this app's own pinned HTTPS channel.
  // Unset = clients verify against the device trust store (correct only when
  // the edge serves a publicly-trusted certificate). Never key material:
  // readSipTlsTrustAnchor publishes certificate blocks only.
  SIP_TLS_CA_FILE?: string      // Path written by the SIP edge's entrypoint (sip-tls-cert.sh)
  SIP_TLS_CA_PEM?: string       // The same anchor inline; takes precedence over the file

  // GlitchTip/Sentry DSN for client-side crash reporting (Epic 293)
  GLITCHTIP_DSN?: string

  // ISO 3166-1 alpha-2 country a national-format phone number is read in (e.g. US, GB).
  // Served to clients in GET /api/config as `defaultPhoneCountry` (#3563) and used by
  // the server's own number normalisation. Unset = only numbers with a country code.
  DEFAULT_PHONE_COUNTRY?: string

  // Push notifications (Epic 86) — APNs (iOS)
  APNS_KEY_P8?: string       // Apple Push Notification auth key (PEM format)
  APNS_KEY_ID?: string       // Key ID from Apple Developer Portal
  APNS_TEAM_ID?: string      // Apple Developer Team ID
  APNS_BUNDLE_ID?: string    // APNs topic / iOS bundle identifier override (Issue #724).
                             // Defaults to org.llamenos.hotline (see lib/apns-topic.ts) —
                             // must match PRODUCT_BUNDLE_IDENTIFIER in apps/ios/project.yml.

  // Push notifications (Epic 86) — ntfy/UnifiedPush (Android)
  NTFY_URL?: string           // Self-hosted ntfy instance URL (e.g. http://ntfy:80)
  NTFY_AUTH_TOKEN?: string    // Bearer token for ntfy authentication
  NTFY_PUBLIC_URL?: string    // Device-facing URL of the same broker (e.g. https://push.example.org) when NTFY_URL is an internal address
  NTFY_ALLOWED_ORIGINS?: string // Comma-separated extra operator-approved UnifiedPush relay origins (never sent NTFY_AUTH_TOKEN)

  // Connection manager for WebSocket relay (initialized in server bootstrap)
  WS_MANAGER?: import('../lib/ws-manager').ConnectionManager
}

// ---------------------------------------------------------------------------
// Push Notification Types (Epic 86)
// ---------------------------------------------------------------------------

export interface DeviceRecord {
  platform: 'ios' | 'android' | 'desktop'
  /** Empty string for desktop devices, which register without a push token (#1548) */
  pushToken: string
  wakeKeyPublic: string      // X25519 pubkey (hex) for wake-tier HPKE
  /**
   * X25519 pubkey (hex) for full-tier HPKE and every other envelope sealed to
   * this device. Null when the client has not published one — in that case the
   * device gets no full-tier payload. It is NEVER substituted with the user's
   * Ed25519 auth pubkey, which is not an HPKE recipient (#1021).
   */
  x25519Pubkey: string | null
  registeredAt: string
  lastSeenAt: string
}

export type PushNotificationType = 'message' | 'voicemail' | 'shift_reminder' | 'assignment' | 'incident'

/** Wake-tier payload — decryptable without PIN (minimal metadata) */
export interface WakePayload {
  hubId: string          // identifies which hub this push belongs to
  type: PushNotificationType
  conversationId?: string
  channelType?: string
  shiftId?: string
  startsAt?: string
}

/** Full-tier payload — decryptable only with volunteer's device key */
export interface FullPushPayload extends WakePayload {
  previewText?: string
  duration?: number
  shiftName?: string
  role?: string
}

// ---------------------------------------------------------------------------
// Storage-level entity types (extra fields beyond API response schemas)
// ---------------------------------------------------------------------------

/**
 * Server-internal User record — includes storage-only fields
 * (encryptedSecretKey, hubRoles) not present in the API response schema.
 * See @protocol/schemas/users for the API response type.
 */
export interface User {
  pubkey: string
  name: string
  phone: string
  roles: string[]            // Global role IDs (e.g., ['role-super-admin', 'role-volunteer'])
  hubRoles?: HubRoleAssignment[]  // Per-hub role assignments, each role bounded to its catalogue version (#3648)
  active: boolean
  createdAt: string
  encryptedSecretKey: string // Admin-encrypted copy of the volunteer's signing seed
  transcriptionEnabled: boolean
  spokenLanguages: string[]  // Languages volunteer can take calls in (e.g. ['en', 'es'])
  uiLanguage: string         // Preferred UI language
  profileCompleted: boolean  // Whether first-login setup is done
  onBreak: boolean           // Temporarily unavailable (still on shift)
  callPreference: 'phone' | 'browser' | 'both'  // How to receive calls (default: 'phone')
  // Messaging channel capabilities (Epic 68)
  supportedMessagingChannels?: MessagingChannelType[]  // SMS, WhatsApp, Signal, RCS (empty = all)
  messagingEnabled?: boolean  // Whether volunteer can handle messaging conversations
  // Volunteer profile extensions (Epic 340)
  specializations?: string[]        // e.g., ["immigration", "domestic_violence", "legal_observer"]
  maxCaseAssignments?: number       // Capacity limit (0 = unlimited, default: 0)
  teamId?: string                   // Primary team assignment (e.g., "team-alpha")
  supervisorPubkey?: string         // Who reviews this volunteer's cases
}

/**
 * Server-internal CallRecord — callerNumber is required (routing data).
 * The API response schema (callRecordResponseSchema) has callerNumber optional
 * because it's added client-side after decryption.
 */
export interface CallRecord {
  id: string
  callerNumber: string
  answeredBy: string | null
  startedAt: string
  endedAt?: string
  duration?: number
  status: 'ringing' | 'in-progress' | 'completed' | 'unanswered'
  hasTranscription: boolean
  hasVoicemail: boolean
  recordingSid?: string
  hasRecording?: boolean
}

/**
 * Server-internal SpamSettings — all fields required (stored state).
 * The schema (spamSettingsSchema) uses optional fields for partial updates.
 */
export interface SpamSettings {
  voiceCaptchaEnabled: boolean
  rateLimitEnabled: boolean
  maxCallsPerMinute: number
  blockDurationMinutes: number
  /** What a caller over `maxCallsPerMinute` gets — see `overLimitActionSchema`. */
  overLimitAction: OverLimitAction
}

/**
 * Server-internal CallSettings — all fields required (stored state).
 * The schema (callSettingsSchema) uses optional fields for partial updates.
 */
export interface CallSettings {
  queueTimeoutSeconds: number   // 30-300, default 90
  voicemailMaxSeconds: number   // 30-300, default 120
  /**
   * Record answered calls at the telephony provider. Default FALSE (#1505) —
   * provider-side recording writes crisis-call audio to a third party's disk,
   * so a hub has to opt in, and the caller is told in the greeting when it is on.
   *
   * Never gates voicemail: that recording is caller-initiated.
   */
  recordCalls: boolean          // default false
}

/**
 * Server-internal WebAuthnCredential — full storage record.
 * The API response schema strips some fields.
 */
export interface WebAuthnCredential {
  id: string              // Base64URL credential ID
  publicKey: string       // Base64URL public key bytes
  counter: number         // Signature counter (clone detection)
  transports: string[]    // ['internal', 'hybrid', etc.]
  backedUp: boolean       // Cloud-synced passkey
  label: string           // User-assigned name ("My Phone")
  createdAt: string
  lastUsedAt: string
}

export interface ServerSession {
  token: string           // Random 256-bit hex
  pubkey: string          // Which user
  /** The Ed25519 signing key of the device the session belongs to (#3945), lowercase hex. */
  devicePubkey: string
  createdAt: string
  expiresAt: string       // 8-hour expiry
  /** Set when the session token was rotated during renewal. Client should store this as the new token. */
  newToken?: string
}

export interface AuthPayload {
  pubkey: string
  timestamp: number
  token: string
  /** Optional random nonce to prevent replay collisions in parallel requests */
  nonce?: string
}

// ---------------------------------------------------------------------------
// Encrypted call record history (Epic 77) — server-internal only
// ---------------------------------------------------------------------------

/**
 * Encrypted call record for history storage (Epic 77).
 *
 * Active calls remain as plaintext CallRecord (routing necessity).
 * When a call completes, sensitive metadata (answeredBy, full callerNumber)
 * is encrypted into an envelope and stored per-record as `callrecord:${id}`.
 *
 * Plaintext fields: timestamp, duration, status, hasTranscription, hasVoicemail
 * Encrypted fields: answeredBy, callerNumber (original hash), outcome details
 */
export interface EncryptedCallRecord {
  id: string
  startedAt: string              // Needed for ordering/pagination
  endedAt?: string               // Needed for duration display
  duration?: number              // Acceptable trade-off (no PII)
  status: 'completed' | 'unanswered'
  hasTranscription: boolean
  hasVoicemail: boolean
  hasRecording?: boolean
  recordingSid?: string          // Twilio ID (not PII, server needs to update post-encryption)

  // Envelope-pattern encryption for admin(s)
  encryptedContent: string       // hex: nonce(12) + ciphertext + tag(16) (AES-256-GCM)
  adminEnvelopes: RecipientEnvelope[]  // Per-record key wrapped for each admin
}

/**
 * Plaintext inside EncryptedCallRecord.encryptedContent.
 * Only visible after admin decryption.
 */
export interface CallRecordMetadata {
  answeredBy: string | null      // Volunteer pubkey
  callerNumber: string           // HMAC-hashed phone number
}

// ---------------------------------------------------------------------------
// Conversation / Messaging — server-internal storage types
// ---------------------------------------------------------------------------

export type ConversationStatus = 'active' | 'waiting' | 'closed'

/**
 * Server-internal Conversation record — lastMessageAt required, metadata has
 * customFieldValues. The API schema has some fields optional.
 */
export interface Conversation {
  id: string
  channelType: MessagingChannelType | 'web'
  contactIdentifierHash: string   // hashed phone/ID
  assignedTo?: string             // volunteer pubkey
  status: ConversationStatus
  createdAt: string
  updatedAt: string
  lastMessageAt: string
  messageCount: number
  metadata?: {
    linkedCallId?: string         // if conversation started from a call
    reportId?: string             // if conversation is a report thread
    type?: 'report'               // report conversations
    // PLAINTEXT: stored as the client sent it (routes/reports.ts), so the
    // server can read both — the old "encrypted" note here was wrong (#2395).
    reportTitle?: string
    reportCategory?: string
    customFieldValues?: string    // encrypted JSON of custom field values
  }
}

export type MessageDeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'failed'

/**
 * Encrypted message using the envelope pattern (Epic 74).
 *
 * Single ciphertext encrypted with a random per-message symmetric key.
 * The key is HPKE-wrapped separately for each authorized reader.
 * Domain separation label: 'llamenos:message'.
 */
export interface EncryptedMessage {
  id: string
  conversationId: string
  direction: 'inbound' | 'outbound'
  authorPubkey: string             // volunteer pubkey or 'system:inbound'
  encryptedContent: string         // hex: nonce(12) + ciphertext + tag(16) (AES-256-GCM)
  // Per-reader key envelopes (HPKE-wrapped message key)
  readerEnvelopes: RecipientEnvelope[]
  hasAttachments: boolean
  attachmentIds?: string[]         // references to encrypted blobs in object storage
  createdAt: string
  externalId?: string              // provider's message ID
  // Delivery status tracking (Epic 71)
  status?: MessageDeliveryStatus   // delivery status (default: 'pending' for outbound)
  deliveredAt?: string             // ISO timestamp when delivered
  readAt?: string                  // ISO timestamp when read (if supported)
  failureReason?: string           // failure code for failed messages (messaging/send-failure.ts)
  retryCount?: number              // number of retry attempts
}

/** @deprecated Use RecipientEnvelope from @shared/types instead. */
export type MessageKeyEnvelope = RecipientEnvelope

// ---------------------------------------------------------------------------
// Blast Delivery — server-internal delivery tracking (DB-backed)
// ---------------------------------------------------------------------------

/** Max retry attempts before marking delivery as permanently failed */
export const BLAST_MAX_RETRIES = 3

/** Base backoff in milliseconds — actual delay = base * 2^(attempt-1) */
export const BLAST_RETRY_BACKOFF_BASE_MS = 30_000

// ---------------------------------------------------------------------------
// Hono typed context
// ---------------------------------------------------------------------------

export type AppEnv = {
  Bindings: Env
  Variables: {
    pubkey: string
    user: User
    /** Effective permissions resolved from all roles */
    permissions: string[]
    /** All role definitions (loaded once per request) */
    allRoles: import('@shared/permissions').Role[]
    /** Current hub ID (set by hub middleware for hub-scoped routes) */
    hubId?: string
    /** Hub-scoped permissions (resolved for the current hub) */
    hubPermissions?: string[]
    /** Unique request ID for correlation (set by request-id middleware) */
    requestId: string
    /** Current session token (set by auth middleware for session-based auth) */
    sessionToken?: string
    /**
     * The Ed25519 signing key of the device making the request (#3945), lowercase
     * hex: the key that signed it, or the device its session belongs to. Set by
     * the auth middleware on every authenticated request.
     */
    devicePubkey: string
    /** Service registry — replaces DO stubs */
    services: import('../services').Services
  }
}
