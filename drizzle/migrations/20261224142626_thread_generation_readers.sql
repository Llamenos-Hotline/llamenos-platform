-- migration-safety: reset because #3068: thread-key generation signatures now cover a signed reader set, so every stored generation 2 or later stops verifying
-- 20261224142626_thread_generation_readers: a thread-key generation record signs its reader set
-- (#4035, wire spec §2.7): `readers`, the sorted group ids its `thread_key` tier is sealed to. A
-- signed generation (2 onwards) carries it; generation 1 does not.
--
-- A reset release (#3068, docs/runbooks/migrations.md "Reset releases"): the signature of every
-- generation written before this PR covers other bytes, so no client adopts it and the server
-- seals nothing to it. The deploy resets the database rather than migrating it; a stored
-- generation 2 or later would also fail the re-made check below.
ALTER TABLE "thread_key_generations" DROP CONSTRAINT "thread_key_generations_signed_after_1";--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD COLUMN "readers" jsonb;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD CONSTRAINT "thread_key_generations_signed_after_1" CHECK (("thread_key_generations"."gen" = 1) OR ("thread_key_generations"."signer" IS NOT NULL AND "thread_key_generations"."signer_user" IS NOT NULL AND "thread_key_generations"."sig" IS NOT NULL AND "thread_key_generations"."head_seq" IS NOT NULL AND "thread_key_generations"."head_hash" IS NOT NULL AND "thread_key_generations"."signer_user_head_seq" IS NOT NULL AND "thread_key_generations"."signer_user_head_hash" IS NOT NULL AND "thread_key_generations"."readers" IS NOT NULL));