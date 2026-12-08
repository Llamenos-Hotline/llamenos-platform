-- migration-safety: reset because #3068: a hub ban reason moves from plaintext bans.reason to sealed encrypted_reason and reason_envelopes (#2191)
-- #2191: a hub ban's free-text reason is sealed on the client to the hub's admin readers
-- and the server stores ciphertext plus the envelopes that open it. `bans.reason` and
-- `ban_reentries.reason` held the admin's note about a caller as typed, so a seized database
-- read the organisation's own account of its callers ("harassing caller named Bob").
--
-- The plaintext columns are dropped, not scrubbed: every value in them is plaintext, there is
-- no sealed copy to restore, and the ban itself (the digest) is unaffected. Pre-production,
-- no data migration is owed. A platform-wide ban (hub_id IS NULL) has no reader set and
-- carries no free text, so its sealed columns must stay NULL, and the two columns are written
-- and cleared together.
--
-- Both tables now hold ciphertext, so each carries `crypto_format` like every other sealed-row
-- table (#2964): NOT NULL DEFAULT 1 stamps existing rows, and `<table>_crypto_format_known` admits
-- only the formats in packages/protocol/crypto-formats.json. A ban retiring to `ban_reentries`
-- carries its format with it.
ALTER TABLE "ban_reentries" ADD COLUMN "encrypted_reason" text;--> statement-breakpoint
ALTER TABLE "ban_reentries" ADD COLUMN "reason_envelopes" jsonb;--> statement-breakpoint
ALTER TABLE "bans" ADD COLUMN "encrypted_reason" text;--> statement-breakpoint
ALTER TABLE "bans" ADD COLUMN "reason_envelopes" jsonb;--> statement-breakpoint
ALTER TABLE "ban_reentries" DROP COLUMN "reason";--> statement-breakpoint
ALTER TABLE "bans" DROP COLUMN "reason";--> statement-breakpoint
ALTER TABLE "ban_reentries" ADD CONSTRAINT "ban_reentries_reason_is_sealed" CHECK (("ban_reentries"."encrypted_reason" IS NULL) = ("ban_reentries"."reason_envelopes" IS NULL));--> statement-breakpoint
ALTER TABLE "ban_reentries" ADD CONSTRAINT "ban_reentries_platform_has_no_reason" CHECK ("ban_reentries"."hub_id" IS NOT NULL OR "ban_reentries"."encrypted_reason" IS NULL);--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_reason_is_sealed" CHECK (("bans"."encrypted_reason" IS NULL) = ("bans"."reason_envelopes" IS NULL));--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_platform_has_no_reason" CHECK ("bans"."hub_id" IS NOT NULL OR "bans"."encrypted_reason" IS NULL);--> statement-breakpoint
ALTER TABLE "ban_reentries" ADD COLUMN "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "bans" ADD COLUMN "crypto_format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ban_reentries" ADD CONSTRAINT "ban_reentries_crypto_format_known" CHECK ("ban_reentries"."crypto_format" IN (1));--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_crypto_format_known" CHECK ("bans"."crypto_format" IN (1));
