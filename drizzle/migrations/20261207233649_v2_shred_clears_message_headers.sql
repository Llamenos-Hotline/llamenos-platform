-- #2961: a hub shred clears the headers of format-2 messages (their only wraps), so a
-- format-2 row may carry none. The constraint is strictly weaker than the one it replaces:
-- every row that passed before still passes.
ALTER TABLE "messages" DROP CONSTRAINT "messages_reader_shape_matches_format";--> statement-breakpoint
-- migration-safety: constrain column public.messages.crypto_format because the new CHECK only drops the at-least-one-header clause: the previous release writes format-1 rows with the default empty headers, which pass it
ALTER TABLE "messages" ADD CONSTRAINT "messages_reader_shape_matches_format" CHECK (("messages"."crypto_format" = 1 AND "messages"."headers" = '[]'::jsonb) OR ("messages"."crypto_format" = 2 AND "messages"."reader_envelopes" = '[]'::jsonb));