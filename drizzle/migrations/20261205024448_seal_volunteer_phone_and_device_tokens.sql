-- A volunteer's personal phone number and a device's push and VoIP tokens are kept
-- sealed to the server, never in the clear (#2181, D3).
--
-- `users.phone` held the volunteer's personal number; `devices.push_token` and
-- `devices.voip_token` held FCM/APNs registration tokens that Google or Apple can
-- resolve to a device and account. A database dump, a backup or a replica was the
-- volunteer roster. The server needs a number only to dial the PSTN ring leg and a
-- token only to send, so each is now sealed under SERVER_KEK (`sealUserPhone`,
-- `sealPushToken` in apps/worker/lib/crypto.ts; their own labels, each bound to the
-- row's user or device) and opened at the point of use.
--
-- Expand/contract (docs/runbooks/migrations.md): this is the EXPAND and FORGET
-- release together. The three sealed columns are new and nullable, so the previous
-- release's INSERTs and SELECTs, which name neither, keep working. `users` and
-- `devices` now hold ciphertext, so each gains `crypto_format` like every other
-- sealed-row table (#2964): NOT NULL DEFAULT 1 stamps every existing row, and the
-- previous release's INSERTs, which do not name it, keep working. The code and the
-- drizzle schema no longer declare `phone`, `push_token` or `voip_token`; the
-- database keeps them for the previous release and a later migration drops them.
--
-- What this file cannot do is seal the rows that already exist: AES-GCM under
-- SERVER_KEK needs the key, which lives in the application's environment, not in
-- the database. Boot does that (`IdentityService.sealStoredContactDetails`, run
-- before the server takes a request, the way messaging credentials were sealed in
-- #3031): it seals each plaintext row into the new column and NULLs the old one, in
-- the same statement, so no row is ever both.
--
-- What it can do is make sure no NEW plaintext lands in the legacy columns in the
-- meantime. During a rollout a previous-release pod still writes them; a write of
-- an actual number or token is REFUSED, loudly, rather than accepted into the
-- clear or silently dropped (a dropped number would quietly take a volunteer off
-- the PSTN ring list). An empty value, NULL, and the boot re-seal's own NULLing are
-- allowed. The contract migration drops the three columns, both triggers and both
-- functions.
--
-- Every statement is re-runnable (ADD COLUMN IF NOT EXISTS; each CHECK constraint is
-- dropped IF EXISTS before it is added, since ADD CONSTRAINT has no IF NOT EXISTS;
-- CREATE OR REPLACE for the functions and triggers). The runner applies a file
-- statement by statement and records it only once all succeed, so a boot that dies
-- partway through runs the whole file again.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "phone_sealed" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "push_token_sealed" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "voip_token_sealed" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN IF NOT EXISTS "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_crypto_format_known";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_crypto_format_known" CHECK ("users"."crypto_format" IN (1));--> statement-breakpoint
ALTER TABLE "devices" DROP CONSTRAINT IF EXISTS "devices_crypto_format_known";--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_crypto_format_known" CHECK ("devices"."crypto_format" IN (1));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "refuse_plaintext_user_phone"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."phone" IS NOT NULL AND NEW."phone" <> '' THEN
    RAISE EXCEPTION 'users.phone is sealed (users.phone_sealed): refusing a plaintext phone number (#2181)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "refuse_plaintext_device_tokens"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."push_token" IS NOT NULL AND NEW."push_token" <> '')
     OR (NEW."voip_token" IS NOT NULL AND NEW."voip_token" <> '') THEN
    RAISE EXCEPTION 'devices.push_token and devices.voip_token are sealed (devices.push_token_sealed, devices.voip_token_sealed): refusing a plaintext token (#2181)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "users_refuse_plaintext_phone" BEFORE INSERT OR UPDATE OF "phone" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "refuse_plaintext_user_phone"();--> statement-breakpoint
CREATE OR REPLACE TRIGGER "devices_refuse_plaintext_tokens" BEFORE INSERT OR UPDATE OF "push_token", "voip_token" ON "devices"
  FOR EACH ROW EXECUTE FUNCTION "refuse_plaintext_device_tokens"();
