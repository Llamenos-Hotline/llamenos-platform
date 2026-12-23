ALTER TABLE "device_key_claims" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "device_pubkey" text;--> statement-breakpoint
ALTER TABLE "webauthn_credentials" ADD COLUMN "device_pubkey" text;--> statement-breakpoint
CREATE INDEX "sessions_device_pubkey_idx" ON "sessions" USING btree ("device_pubkey");--> statement-breakpoint
-- Every session and passkey so far was opened by the one key that could sign
-- for its user, the user's own (`users.pubkey`): a request signed by any other
-- key resolves to no user. That key is the device each belongs to (#3945).
UPDATE "sessions" SET "device_pubkey" = lower("pubkey") WHERE "device_pubkey" IS NULL;--> statement-breakpoint
UPDATE "webauthn_credentials" SET "device_pubkey" = lower("pubkey") WHERE "device_pubkey" IS NULL;
