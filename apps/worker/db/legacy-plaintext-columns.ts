/**
 * The plaintext columns the previous release wrote, which this release no longer
 * declares (#2181): `users.phone`, `devices.push_token`, `devices.voip_token`.
 *
 * They are NOT part of the schema (`db/schema/`, so drizzle-kit and the snapshot
 * never see them): the database keeps them until the contract migration drops
 * them. This file exists for the one reader that still needs them — the boot-time
 * re-seal, which moves every value into its sealed column and NULLs the old one
 * (`IdentityService.sealStoredContactDetails`). Nothing else may import it.
 */
import { pgTable, text } from 'drizzle-orm/pg-core'

export const legacyUserPhones = pgTable('users', {
  pubkey: text('pubkey').primaryKey(),
  phone: text('phone'),
  callPreference: text('call_preference'),
  phoneSealed: text('phone_sealed'),
})

export const legacyDeviceTokens = pgTable('devices', {
  id: text('id').primaryKey(),
  pushToken: text('push_token'),
  voipToken: text('voip_token'),
  pushTokenSealed: text('push_token_sealed'),
  voipTokenSealed: text('voip_token_sealed'),
})
