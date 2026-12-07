-- A volunteer's identity is kept sealed to the server, never in the clear (#2181, D3).
--
-- What was plaintext: `users.display_name` and `users.phone` (a volunteer's name and
-- personal number), `devices.push_token` / `devices.voip_token` (FCM/APNs
-- registration tokens that Google or Apple can resolve to a device and account),
-- `devices.device_name` (an OS-assigned name routinely carries its owner's), and
-- `invite_codes.name` / `invite_codes.phone` (the invitee, before they have even
-- accepted). A database dump, a backup or a replica was the volunteer roster.
--
-- Each is now sealed under SERVER_KEK with its own label and bound to its row
-- (apps/worker/lib/crypto.ts: `sealUserPhone`, `sealUserName`, `sealPushToken`,
-- `sealDeviceName`, `sealInviteContact`) and opened at the point of use. The server
-- must read a phone to dial the PSTN ring leg and a token to send a push, so for
-- those a server seal is the ceiling. It never needs a name; the end state for
-- names is a seal to the hub's admin readers (D3/A11), which every client must
-- adopt first. This migration is the at-rest half for all of them.
--
-- Expand/contract (docs/runbooks/migrations.md): this is the EXPAND and FORGET
-- release together. The sealed columns are new and nullable, so the previous
-- release's INSERTs and SELECTs, which name none of them, keep working. `users`,
-- `devices` and `invite_codes` now hold ciphertext, so each gains `crypto_format`
-- like every other sealed-row table (#2964): NOT NULL DEFAULT 1 stamps every
-- existing row, and the previous release's INSERTs, which do not name it, keep
-- working. The code and the drizzle schema no longer declare the plaintext
-- columns; the database keeps them for the previous release and a later migration
-- drops them.
--
-- What this file cannot do is seal the rows that already exist: AES-GCM under
-- SERVER_KEK needs the key, which lives in the application's environment, not in
-- the database. Boot does that (`IdentityService.sealStoredContactDetails`, run
-- before the server takes a request, the way messaging credentials were sealed in
-- #3031): it seals each plaintext row into the new column and clears the old one,
-- in the same statement, so no row is ever both.
--
-- What it can do is make sure no NEW plaintext lands in the legacy columns in the
-- meantime. During a rollout a previous-release pod still writes them; a write of
-- an actual value is REFUSED, loudly, rather than accepted into the clear or
-- silently dropped (a dropped number would quietly take a volunteer off the PSTN
-- ring list). An empty value, NULL, and the boot re-seal's own clearing are
-- allowed. The contract migration drops the legacy columns, the triggers and
-- their functions.
--
-- Every statement is re-runnable (ADD COLUMN IF NOT EXISTS; each CHECK constraint is
-- dropped IF EXISTS before it is added, since ADD CONSTRAINT has no IF NOT EXISTS;
-- CREATE OR REPLACE for the functions and triggers). The runner applies a file
-- statement by statement and records it only once all succeed, so a boot that dies
-- partway through runs the whole file again.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "name_sealed" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "phone_sealed" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "push_token_sealed" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "voip_token_sealed" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "device_name_sealed" text;--> statement-breakpoint
ALTER TABLE "invite_codes" ADD COLUMN IF NOT EXISTS "contact_sealed" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "invite_codes" ADD COLUMN IF NOT EXISTS "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_crypto_format_known";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_crypto_format_known" CHECK ("users"."crypto_format" IN (1));--> statement-breakpoint
ALTER TABLE "devices" DROP CONSTRAINT IF EXISTS "devices_crypto_format_known";--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_crypto_format_known" CHECK ("devices"."crypto_format" IN (1));--> statement-breakpoint
ALTER TABLE "invite_codes" DROP CONSTRAINT IF EXISTS "invite_codes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "invite_codes" ADD CONSTRAINT "invite_codes_crypto_format_known" CHECK ("invite_codes"."crypto_format" IN (1));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "refuse_plaintext_user_identity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."phone" IS NOT NULL AND NEW."phone" <> '')
     OR (NEW."display_name" IS NOT NULL AND NEW."display_name" <> '') THEN
    RAISE EXCEPTION 'users.phone and users.display_name are sealed (users.phone_sealed, users.name_sealed): refusing a plaintext value (#2181)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "refuse_plaintext_device_details"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."push_token" IS NOT NULL AND NEW."push_token" <> '')
     OR (NEW."voip_token" IS NOT NULL AND NEW."voip_token" <> '')
     OR (NEW."device_name" IS NOT NULL AND NEW."device_name" <> '') THEN
    RAISE EXCEPTION 'devices.push_token, devices.voip_token and devices.device_name are sealed (devices.push_token_sealed, devices.voip_token_sealed, devices.device_name_sealed): refusing a plaintext value (#2181)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "refuse_plaintext_invite_contact"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."name" IS NOT NULL AND NEW."name" <> '')
     OR (NEW."phone" IS NOT NULL AND NEW."phone" <> '') THEN
    RAISE EXCEPTION 'invite_codes.name and invite_codes.phone are sealed (invite_codes.contact_sealed): refusing a plaintext value (#2181)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "users_refuse_plaintext_identity" BEFORE INSERT OR UPDATE OF "phone", "display_name" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "refuse_plaintext_user_identity"();--> statement-breakpoint
CREATE OR REPLACE TRIGGER "devices_refuse_plaintext_details" BEFORE INSERT OR UPDATE OF "push_token", "voip_token", "device_name" ON "devices"
  FOR EACH ROW EXECUTE FUNCTION "refuse_plaintext_device_details"();--> statement-breakpoint
CREATE OR REPLACE TRIGGER "invite_codes_refuse_plaintext_contact" BEFORE INSERT OR UPDATE OF "name", "phone" ON "invite_codes"
  FOR EACH ROW EXECUTE FUNCTION "refuse_plaintext_invite_contact"();
