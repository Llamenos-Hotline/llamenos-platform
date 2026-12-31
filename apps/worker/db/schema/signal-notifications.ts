/**
 * Signal notification domain tables:
 *   - user_signal_contacts — hashed + encrypted Signal username per user
 *   - signal_contact_unregistrations — hashes the sidecar still has to delete
 *   - user_security_prefs  — per-user alert channel + disappearing timer settings
 */
import { index, pgTable, text, boolean, integer, timestamp } from 'drizzle-orm/pg-core'
import { jsonb } from '../bun-jsonb'
import { users } from './users'
import { cryptoFormatCheck, cryptoFormatColumn, CRYPTO_FORMAT_V1 } from '../crypto-format'

// ---------------------------------------------------------------------------
// user_signal_contacts
//
// App server stores ONLY a hash it cannot compute (zero-knowledge for the server).
// Identifiers live exclusively in the signal-notifier sidecar's store, encrypted at rest.
// The ciphertext + envelope allow the volunteer to recover their own identifier.
// ---------------------------------------------------------------------------

export const userSignalContacts = pgTable(
  'user_signal_contacts',
  {
    /** Primary key — one Signal contact per user */
    userPubkey: text('user_pubkey')
      .primaryKey()
      .references(() => users.pubkey, { onDelete: 'cascade' }),

    /** The opaque hash the sidecar issued for the identifier, under a key only it holds (#2137).
     *  The server uses this to dispatch without knowing the plaintext.
     *  NULL on a contact registered before the sidecar issued hashes: it is not registered. */
    identifierHash: text('notifier_hash'),

    /** Retired (#2137): the hash the previous release made with a key it held. A trigger keeps it
     *  NULL and nothing reads it. Declared for one more release, as the migration runbook requires
     *  of a column that was NOT NULL, then forgotten and dropped. */
    retiredAppHash: text('identifier_hash'),

    /** HPKE-encrypted Signal identifier (hex: nonce + ciphertext).
     *  Encrypted with a random per-entry symmetric key. */
    identifierCiphertext: text('identifier_ciphertext').notNull(),

    /** Per-reader key envelopes (HPKE-wrapped symmetric key for each authorized reader).
     *  Follows the same envelope pattern as E2EE notes and messages. */
    identifierEnvelope: jsonb('identifier_envelope')
      .notNull()
      .$type<{ recipientPubkey: string; encryptedKey: string }[]>()
      .default([]),

    /** Retired (#4281): said whether the identifier was a phone number or a username, and every
     *  one is a username now. Nothing writes or reads it. Declared for one more release, like
     *  `identifier_hash` above, then forgotten and dropped. */
    retiredIdentifierType: text('identifier_type'),

    /** Timestamp of last successful verification (sidecar confirmed delivery) */
    verifiedAt: timestamp('verified_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    cryptoFormat: cryptoFormatColumn(CRYPTO_FORMAT_V1),
  },
  (table) => [cryptoFormatCheck('user_signal_contacts', table.cryptoFormat), index('user_signal_contacts_notifier_hash_idx').on(table.identifierHash)]
)

export type UserSignalContactRow = typeof userSignalContacts.$inferSelect

/** A contact the sidecar can resolve. */
export type RegisteredSignalContact = UserSignalContactRow & { identifierHash: string }

// ---------------------------------------------------------------------------
// signal_contact_unregistrations
//
// A hash is the only handle the sidecar can delete an identifier by, so it is never forgotten
// while the sidecar may still hold one behind it. It is written here in the transaction that
// takes it out of user_signal_contacts, and before a new registration is confirmed; it leaves
// when the sidecar has deleted it, or in the transaction that stores the contact.
//
// Names no user: after an erasure the opaque hash is all that is left, until it is gone too.
// ---------------------------------------------------------------------------

export const signalContactUnregistrations = pgTable(
  'signal_contact_unregistrations',
  {
    identifierHash: text('identifier_hash').primaryKey(),
    /** Above 0 once the sidecar has been asked: the registration may be gone, so it cannot be stored. */
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('signal_contact_unregistrations_due_idx').on(table.nextAttemptAt)],
)

// ---------------------------------------------------------------------------
// user_security_prefs
//
// Per-user alert preferences. Created on first access with safe defaults.
// ---------------------------------------------------------------------------

export const userSecurityPrefs = pgTable('user_security_prefs', {
  userPubkey: text('user_pubkey')
    .primaryKey()
    .references(() => users.pubkey, { onDelete: 'cascade' }),

  /** Notification channel: 'web_push' or 'signal' */
  notificationChannel: text('notification_channel')
    .notNull()
    .default('web_push')
    .$type<'web_push' | 'signal'>(),

  /** Disappearing message timer in days (0 = off) */
  disappearingTimerDays: integer('disappearing_timer_days').notNull().default(1),

  /** Digest cadence: 'off', 'daily', 'weekly' */
  digestCadence: text('digest_cadence')
    .notNull()
    .default('weekly')
    .$type<'off' | 'daily' | 'weekly'>(),

  /** Alert on new device sign-in */
  alertOnNewDevice: boolean('alert_on_new_device').notNull().default(true),

  /** Alert on passkey add/remove */
  alertOnPasskeyChange: boolean('alert_on_passkey_change').notNull().default(true),

  /** Alert on PIN change */
  alertOnPinChange: boolean('alert_on_pin_change').notNull().default(true),

  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export type UserSecurityPrefsRow = typeof userSecurityPrefs.$inferSelect
