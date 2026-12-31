-- Signal contacts are found by a hash the server cannot compute (#2137, D2).
--
-- Every hash in `identifier_hash` was made with a key derived from HMAC_SECRET, which the
-- server holds, so it could be recomputed for a guessed number. The signal-notifier now
-- issues the hash under a key of its own, kept in `notifier_hash`. An old hash cannot be
-- converted without the number behind it, and the notifier discards its side at startup,
-- so a contact without a `notifier_hash` is not registered and its owner registers again.
--
-- Expand/contract (docs/runbooks/migrations.md): the previous release still names
-- `identifier_hash`, so the column stays, now nullable; the next release stops declaring
-- it and the one after drops it with the trigger and its function. What cannot wait is
-- the data: every old hash is erased here, and the trigger keeps the column NULL while it
-- exists, because a previous-release pod can still write one during a rollout. The
-- previous release reads NULL as a contact the notifier does not know.
--
-- The trigger exists before the scrub, so no write falls between the two. Every statement
-- is re-runnable: a boot that dies partway through runs the whole file again.
ALTER TABLE "user_signal_contacts" ADD COLUMN IF NOT EXISTS "notifier_hash" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_signal_contacts_notifier_hash_idx" ON "user_signal_contacts" USING btree ("notifier_hash");--> statement-breakpoint
ALTER TABLE "user_signal_contacts" ALTER COLUMN "identifier_hash" DROP NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS "user_signal_contacts_hash_idx";--> statement-breakpoint
CREATE OR REPLACE FUNCTION "discard_app_signal_hash"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."identifier_hash" := NULL;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "user_signal_contacts_discard_app_hash" BEFORE INSERT OR UPDATE ON "user_signal_contacts"
  FOR EACH ROW EXECUTE FUNCTION "discard_app_signal_hash"();--> statement-breakpoint
-- In a block because the runner skips a bare UPDATE when it catches up a database from before
-- its ledger, and this one has to run there too.
DO $$
BEGIN
  UPDATE "user_signal_contacts" SET "identifier_hash" = NULL WHERE "identifier_hash" IS NOT NULL;
END
$$;--> statement-breakpoint
-- The notifier used to share this schema and now has its own (#2147). An installation
-- that made that move still has the tables it left here, readable by the app's role:
-- the identifiers, encrypted under a token the app holds, and an audit log that may name
-- numbers. Nothing reads them.
-- migration-safety: allow table public.signal_identifiers because the app never declared or read it, and the notifier replaced it with signal_contacts (#2137)
DROP TABLE IF EXISTS "public"."signal_identifiers";--> statement-breakpoint
DO $$
BEGIN
  -- Only where the notifier has moved: a development stack may still run it in this schema. There
  -- the audit log stays, without the old hashes, unless the notifier already cleared them: once it
  -- has made signal_contacts, the hashes in the log are ones it issued.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'signal_notifier') THEN
    -- migration-safety: allow table public.signal_audit_log because the app never declared or read it, and the notifier keeps its own in the signal_notifier schema (#2147)
    DROP TABLE IF EXISTS "public"."signal_audit_log";
  ELSIF to_regclass('public.signal_audit_log') IS NOT NULL AND to_regclass('public.signal_contacts') IS NULL THEN
    UPDATE "public"."signal_audit_log" SET "identifier_hash" = NULL WHERE "identifier_hash" IS NOT NULL;
  END IF;
END
$$;
