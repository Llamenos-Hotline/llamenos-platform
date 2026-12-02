-- migration-safety: reset because #3068: hub roles, tags and teams move from per-field hub-key ciphertext to one format-2 sealed blob, and hub_keys and platform_role_envelopes are dropped
ALTER TABLE "hub_keys" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_role_envelopes" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "hub_keys" CASCADE;--> statement-breakpoint
DROP TABLE "platform_role_envelopes" CASCADE;--> statement-breakpoint
ALTER TABLE "roles" DROP CONSTRAINT "roles_hub_role_is_sealed";--> statement-breakpoint
ALTER TABLE "roles" ALTER COLUMN "crypto_format" SET DEFAULT 2;--> statement-breakpoint
ALTER TABLE "tags" ALTER COLUMN "crypto_format" SET DEFAULT 2;--> statement-breakpoint
ALTER TABLE "teams" ALTER COLUMN "crypto_format" SET DEFAULT 2;--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "sealed_blob" text;--> statement-breakpoint
ALTER TABLE "tags" ADD COLUMN "sealed_blob" text NOT NULL;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "sealed_blob" text NOT NULL;--> statement-breakpoint
ALTER TABLE "hubs" DROP COLUMN "hub_key_generation";--> statement-breakpoint
ALTER TABLE "hubs" DROP COLUMN "hub_key_epoch";--> statement-breakpoint
ALTER TABLE "hubs" DROP COLUMN "hub_key_rotation_proof";--> statement-breakpoint
ALTER TABLE "hubs" DROP COLUMN "hub_key_rotation_check";--> statement-breakpoint
ALTER TABLE "hubs" DROP COLUMN "hub_key_rotation_due";--> statement-breakpoint
ALTER TABLE "roles" DROP COLUMN "encrypted_name";--> statement-breakpoint
ALTER TABLE "roles" DROP COLUMN "encrypted_description";--> statement-breakpoint
ALTER TABLE "tags" DROP COLUMN "encrypted_label";--> statement-breakpoint
ALTER TABLE "tags" DROP COLUMN "encrypted_category";--> statement-breakpoint
ALTER TABLE "teams" DROP COLUMN "encrypted_name";--> statement-breakpoint
ALTER TABLE "teams" DROP COLUMN "encrypted_description";--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_hub_role_is_sealed" CHECK ("roles"."hub_id" IS NULL OR "roles"."sealed_blob" IS NOT NULL);