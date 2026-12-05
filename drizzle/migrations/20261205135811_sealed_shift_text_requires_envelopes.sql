-- #2820 (follow-up to #2819): the database refuses sealed shift free text with no envelopes.
--
-- #2819 (v0.21.18) added reason_envelopes / note_envelopes beside encrypted_reason /
-- encrypted_note and made the server write both or neither, but the release before it
-- still wrote the ciphertext column as a bare string, so the tightening could not land
-- in the same release. v0.21.18 is the release being replaced, and it writes both
-- columns together, so no write it makes is refused.
--
-- A row that still holds ciphertext with no envelopes is unreadable by anyone (the
-- content key is wrapped only in the envelopes). It is scrubbed first, as #2819 did
-- for the plaintext it replaced: the block or override keeps governing routing, only
-- the free text goes. A clean database scrubs 0 rows.
UPDATE "user_availability_blocks" SET "encrypted_reason" = NULL WHERE "encrypted_reason" IS NOT NULL AND "reason_envelopes" IS NULL;--> statement-breakpoint
UPDATE "shift_overrides" SET "encrypted_note" = NULL WHERE "encrypted_note" IS NOT NULL AND "note_envelopes" IS NULL;--> statement-breakpoint
-- migration-safety: constrain column public.shift_overrides.encrypted_note because the release that shipped #2819 (v0.21.18) writes encrypted_note only together with note_envelopes, and the server has refused a bare string at the schema since then
ALTER TABLE "shift_overrides" ADD CONSTRAINT "shift_overrides_note_sealed" CHECK ("shift_overrides"."encrypted_note" IS NULL OR "shift_overrides"."note_envelopes" IS NOT NULL);--> statement-breakpoint
-- migration-safety: constrain column public.user_availability_blocks.encrypted_reason because the release that shipped #2819 (v0.21.18) writes encrypted_reason only together with reason_envelopes, and the server has refused a bare string at the schema since then
ALTER TABLE "user_availability_blocks" ADD CONSTRAINT "user_availability_blocks_reason_sealed" CHECK ("user_availability_blocks"."encrypted_reason" IS NULL OR "user_availability_blocks"."reason_envelopes" IS NOT NULL);
