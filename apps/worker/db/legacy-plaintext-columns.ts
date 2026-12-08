/**
 * The plaintext columns the previous release wrote, which this release no longer
 * declares (#2181): `users.phone`, `users.display_name`, `devices.push_token`,
 * `devices.voip_token`, `devices.device_name`, `invite_codes.name` and
 * `invite_codes.phone`.
 *
 * They are NOT part of the schema (`db/schema/`, so drizzle-kit and the snapshot
 * never see them): the database keeps them until the contract migration drops
 * them. This file exists for the one reader that still needs them — the boot-time
 * re-seal, which moves every value into its sealed column and clears the old one
 * (`IdentityService.sealStoredContactDetails`). Nothing else may import it.
 */
import { pgTable, text } from 'drizzle-orm/pg-core'

export const legacyUserContacts = pgTable('users', {
  pubkey: text('pubkey').primaryKey(),
  phone: text('phone'),
  displayName: text('display_name'),
  callPreference: text('call_preference'),
  phoneSealed: text('phone_sealed'),
  nameSealed: text('name_sealed'),
})

export const legacyDeviceDetails = pgTable('devices', {
  id: text('id').primaryKey(),
  pushToken: text('push_token'),
  voipToken: text('voip_token'),
  deviceName: text('device_name'),
  pushTokenSealed: text('push_token_sealed'),
  voipTokenSealed: text('voip_token_sealed'),
  deviceNameSealed: text('device_name_sealed'),
})

export const legacyInviteContacts = pgTable('invite_codes', {
  code: text('code').primaryKey(),
  name: text('name'),
  phone: text('phone'),
  contactSealed: text('contact_sealed'),
})
