ALTER TABLE "puk_envelopes" ADD COLUMN IF NOT EXISTS "puk_dh_pubkey" text;--> statement-breakpoint
-- An envelope at a generation the user's chain already claims seals the seed that
-- puk_epoch names (#4083): record its key, so a later envelope of another seed is
-- refused. Rows at an unclaimed generation stay null — an unknown seed, superseded
-- by the next envelope written for that generation.
UPDATE "puk_envelopes" AS e
SET "puk_dh_pubkey" = l."payload"->>'dhPubkey'
FROM "sigchain_links" AS l
WHERE l."user_pubkey" = e."user_pubkey"
  AND l."link_type" = 'puk_epoch'
  AND (l."payload"->>'generation')::integer = e."generation"
  AND e."puk_dh_pubkey" IS NULL;
