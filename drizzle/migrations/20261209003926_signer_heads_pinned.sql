-- migration-safety: reset because #3068: grant and thread-key generation signatures now pin the signer's heads, so rows signed without them no longer verify
-- #2961: a thread-key generation and a grant are judged where they were signed, so each now
-- records the heads its signature pins: a generation its hub head and its signer's user-chain
-- head (null only for the server-minted generation 1, as the CHECK says), a grant its
-- granter's user-chain head beside granter_head. Both tables arrive in this same pending
-- release (20261201082115, reset by #3068). A database that already ran that release's
-- earlier migrations may hold grants and signed generations from before this one: their
-- signatures cover no heads, so no verifier accepts them now. They are removed first —
-- an admin device's pending-grant job re-grants every epoch, and the next client to open a
-- thread mints its next generation; the server-minted generation 1 is unsigned and stays.
DELETE FROM "group_grants";--> statement-breakpoint
DELETE FROM "thread_key_generations" WHERE "gen" > 1;--> statement-breakpoint
ALTER TABLE "thread_key_generations" DROP CONSTRAINT "thread_key_generations_signed_after_1";--> statement-breakpoint
ALTER TABLE "group_grants" ADD COLUMN "granter_user_head_seq" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "group_grants" ADD COLUMN "granter_user_head_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD COLUMN "head_seq" integer;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD COLUMN "head_hash" text;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD COLUMN "signer_user_head_seq" integer;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD COLUMN "signer_user_head_hash" text;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD CONSTRAINT "thread_key_generations_signed_after_1" CHECK (("thread_key_generations"."gen" = 1) OR ("thread_key_generations"."signer" IS NOT NULL AND "thread_key_generations"."signer_user" IS NOT NULL AND "thread_key_generations"."sig" IS NOT NULL AND "thread_key_generations"."head_seq" IS NOT NULL AND "thread_key_generations"."head_hash" IS NOT NULL AND "thread_key_generations"."signer_user_head_seq" IS NOT NULL AND "thread_key_generations"."signer_user_head_hash" IS NOT NULL));