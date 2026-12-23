/**
 * Identity domain tables: users, sessions, invite codes,
 * WebAuthn credentials/challenges, devices, provision rooms.
 */
import { relations, sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'
import { jsonb } from '../bun-jsonb'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

export const users = pgTable('users', {
  pubkey: text('pubkey').primaryKey(),
  roles: text('roles')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  /**
   * The volunteer's display name, sealed to the server (#2181): `sealUserName` —
   * SERVER_KEK, `LABEL_USER_NAME_SEAL`, AAD = `pubkey`. The server never needs the
   * name; the seal keeps it out of a dump, backup or replica. The plaintext
   * `display_name` column the previous release wrote is no longer declared; a
   * trigger refuses a write to it and the boot-time re-seal moves its rows here.
   */
  nameSealed: text('name_sealed'),
  /**
   * The volunteer's personal phone number, sealed to the server (#2181, D3):
   * `sealUserPhone` — SERVER_KEK, `LABEL_USER_PHONE_SEAL`, AAD = `pubkey`. The
   * server needs it only to dial the PSTN ring leg, so it is stored only while the
   * call preference includes PSTN (`phone` / `both`) and NULL otherwise. The
   * plaintext `phone` column the previous release wrote is no longer declared; a
   * trigger refuses a write to it and the boot-time re-seal moves its rows here.
   */
  phoneSealed: text('phone_sealed'),
  /**
   * The WebAuthn user handle of this member's passkeys: 32 random bytes,
   * base64url (`newUserHandle`), made at their first registration and kept.
   * Authenticators and passkey providers hold a copy, so it is derived from
   * nothing. NULL until then.
   */
  webauthnUserHandle: text('webauthn_user_handle'),
    // Valid values: 'active', 'inactive', 'erased' (EP08: set on account erasure)
    status: text('status').notNull().default('active'),
  hubRoles: jsonb('hub_roles').notNull().default([]),
  availability: text('availability').notNull().default('unavailable'),
  onBreak: boolean('on_break').default(false),
  callPreference: text('call_preference'),
  spokenLanguages: text('spoken_languages')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  uiLanguage: text('ui_language'),
  transcriptionEnabled: boolean('transcription_enabled').default(true),
  profileCompleted: boolean('profile_completed').default(false),
  active: boolean('active').notNull().default(true),
  encryptedSecretKey: text('encrypted_secret_key').default(''),
  supportedMessagingChannels: text('supported_messaging_channels')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  messagingEnabled: boolean('messaging_enabled'),
  specializations: text('specializations')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  maxCaseAssignments: integer('max_case_assignments'),
  teamId: text('team_id'),
  supervisorPubkey: text('supervisor_pubkey'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  /** The crypto format that wrote `name_sealed` and `phone_sealed` (#2964). */
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [cryptoFormatCheck('users', table.cryptoFormat)])

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

export const sessions = pgTable(
  'sessions',
  {
    id: text('id')
      .notNull()
      .$defaultFn(() => crypto.randomUUID()),
    token: text('token').primaryKey(),
    pubkey: text('pubkey')
      .notNull()
      .references(() => users.pubkey, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /**
     * The Ed25519 signing key of the device the session belongs to (#3945) —
     * for a passkey session, the device that registered the passkey. Revoking
     * that device ends the session. Null only on a row written before the
     * column existed, and such a session authenticates nothing.
     */
    devicePubkey: text('device_pubkey'),
    deviceInfo: jsonb('device_info'),
  },
  (table) => [
    index('sessions_pubkey_idx').on(table.pubkey),
    index('sessions_expires_at_idx').on(table.expiresAt),
    index('sessions_device_pubkey_idx').on(table.devicePubkey),
  ],
)

// ---------------------------------------------------------------------------
// invite_codes
// ---------------------------------------------------------------------------

export const inviteCodes = pgTable('invite_codes', {
  code: text('code').primaryKey(),
  /**
   * The invitee's name and phone, sealed to the server as one value (#2181):
   * `sealInviteContact` — SERVER_KEK, `LABEL_INVITE_CONTACT_SEAL`, AAD = `code`.
   * Redemption opens it and re-seals each value onto the new user's row. The
   * plaintext `name` / `phone` columns the previous release wrote are no longer
   * declared; a trigger refuses a write to them and the boot-time re-seal moves
   * their rows here. Nullable only because a previous-release pod's INSERT does
   * not name it; this release never writes an invite without it.
   */
  contactSealed: text('contact_sealed'),
  roleIds: text('role_ids')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  createdBy: text('created_by'),
  hubId: text('hub_id'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  usedBy: text('used_by'),
  /**
   * The inviter's verified hub-chain head when the invite was made (#3133, wire
   * spec §5.7): the redeemer becomes a pending member who verifies the chain
   * against it. Nullable only because a previous-release pod writes invites
   * without one; this release refuses to create an invite without it.
   */
  anchorSeq: integer('anchor_seq'),
  anchorHash: text('anchor_hash'),
  /**
   * The inviter's signed invite record (#3142, wire spec §5.7: `SignedHubInvite`),
   * which the crate verified against the hub chain when the invite was made.
   * Nullable only because a previous-release pod writes invites without one;
   * this release refuses to create one without it, and refuses to redeem one
   * that has none — a pending member needs an inviter's signature.
   */
  signedInvite: jsonb('signed_invite'),
  /** The crypto format that wrote `contact_sealed` (#2964). */
  cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
}, (table) => [cryptoFormatCheck('invite_codes', table.cryptoFormat)])

// ---------------------------------------------------------------------------
// webauthn_credentials
// ---------------------------------------------------------------------------

export const webauthnCredentials = pgTable(
  'webauthn_credentials',
  {
    credentialId: text('credential_id').primaryKey(),
    pubkey: text('pubkey')
      .notNull()
      .references(() => users.pubkey, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    backedUp: boolean('backed_up').default(false),
    label: text('label').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    /**
     * The Ed25519 signing key of the device that registered this passkey
     * (#3945). Sessions it signs in belong to that device, and revoking the
     * device deletes the passkey. Null only on a row written before the column
     * existed, and such a passkey signs nobody in.
     */
    devicePubkey: text('device_pubkey'),
  },
  (table) => [index('webauthn_credentials_pubkey_idx').on(table.pubkey)],
)

// ---------------------------------------------------------------------------
// webauthn_challenges
// ---------------------------------------------------------------------------

export const webauthnChallenges = pgTable(
  'webauthn_challenges',
  {
    challengeId: text('challenge_id').primaryKey(),
    challenge: text('challenge').notNull(),
    // RACE-08 Phase 2: Bind challenges to users to prevent cross-user consumption
    pubkey: text('pubkey'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('webauthn_challenges_pubkey_idx').on(table.pubkey),
  ],
)

// ---------------------------------------------------------------------------
// devices
// ---------------------------------------------------------------------------

export const devices = pgTable(
  'devices',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    pubkey: text('pubkey')
      .notNull()
      .references(() => users.pubkey, { onDelete: 'cascade' }),
    platform: text('platform').notNull(),
    /**
     * Push and VoIP tokens, sealed to the server (#2181, D3): `sealPushToken` —
     * SERVER_KEK, `LABEL_DEVICE_PUSH_TOKEN_SEAL`, AAD = this row's `id`. An
     * FCM/APNs token resolves to a device and account at Google or Apple, so a
     * dumped table must not hold one. The plaintext `push_token` / `voip_token`
     * columns the previous release wrote are no longer declared.
     */
    pushTokenSealed: text('push_token_sealed'),
    voipTokenSealed: text('voip_token_sealed'),
    wakeKeyPublic: text('wake_key_public'),
    // Phase 6 crypto: per-device key material for HPKE/PUK distribution
    ed25519Pubkey: text('ed25519_pubkey'),   // hex-encoded Ed25519 signing public key
    x25519Pubkey: text('x25519_pubkey'),     // hex-encoded X25519 key agreement public key
    // When `x25519_pubkey` last took its current value (#2143). `registered_at`
    // cannot stand in: a registration that matches an existing row by its
    // Ed25519 key OVERWRITES the X25519 key and leaves `registered_at` alone, so
    // a stolen session swapping in its own key would look as old as the device.
    // Moves only when the key's value actually changes, never on a re-register of
    // the same key.
    x25519SetAt: timestamp('x25519_set_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    registeredAt: timestamp('registered_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    /**
     * The device's name, sealed to the server (#2181): `sealDeviceName` — SERVER_KEK,
     * `LABEL_DEVICE_NAME_SEAL`, AAD = the device id. An OS-assigned device name
     * routinely carries its owner's name. The plaintext `device_name` column the
     * previous release wrote is no longer declared; a trigger refuses a write to it.
     */
    deviceNameSealed: text('device_name_sealed'),
    deviceModel: text('device_model'),
    osVersion: text('os_version'),
    appVersion: text('app_version'),
    lastIpHash: text('last_ip_hash'),
    /** The crypto format that wrote the sealed tokens and name (#2964). */
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [
    index('devices_pubkey_idx').on(table.pubkey),
    cryptoFormatCheck('devices', table.cryptoFormat),
  ],
)

// ---------------------------------------------------------------------------
// provision_rooms
// ---------------------------------------------------------------------------

export const provisionRooms = pgTable('provision_rooms', {
  roomId: text('room_id').primaryKey(),
  ephemeralPubkey: text('ephemeral_pubkey').notNull(),
  token: text('token').notNull(),
  status: text('status').notNull().default('waiting'),
  encryptedNsec: text('encrypted_nsec'),
  primaryPubkey: text('primary_pubkey'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  webauthnCredentials: many(webauthnCredentials),
  devices: many(devices),
}))

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, {
    fields: [sessions.pubkey],
    references: [users.pubkey],
  }),
}))

export const webauthnCredentialsRelations = relations(
  webauthnCredentials,
  ({ one }) => ({
    user: one(users, {
      fields: [webauthnCredentials.pubkey],
      references: [users.pubkey],
    }),
  }),
)

export const devicesRelations = relations(devices, ({ one }) => ({
  user: one(users, {
    fields: [devices.pubkey],
    references: [users.pubkey],
  }),
}))
