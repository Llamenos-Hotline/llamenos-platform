-- Users and blast subscribers are reached on Signal by username only (#4281).
--
-- Contacts registered by phone number are deleted, and their hashes queued so the notifier
-- deletes what it holds. `identifier_type` told the two kinds apart and is retired: nothing
-- writes it now, so it becomes nullable, and the next release stops declaring it
-- (docs/runbooks/migrations.md). In blocks, like the data statements of the previous
-- migrations, because the runner skips a bare one when it catches up an older database.
ALTER TABLE "user_signal_contacts" ALTER COLUMN "identifier_type" DROP NOT NULL;--> statement-breakpoint
DO $$
BEGIN
  INSERT INTO "signal_contact_unregistrations" ("identifier_hash")
    SELECT "notifier_hash" FROM "user_signal_contacts"
    WHERE "identifier_type" = 'phone' AND "notifier_hash" IS NOT NULL
    ON CONFLICT DO NOTHING;
  DELETE FROM "user_signal_contacts" WHERE "identifier_type" = 'phone';
END
$$;--> statement-breakpoint
-- Signal subscriptions. The identifier is sealed, so its kind is read from how the row came to be:
-- one a person made by messaging the hotline on Signal is filed under their account id and holds
-- exactly one verified Signal channel. Every other Signal channel was imported by an admin, or was
-- added to the row of a phone number, and goes; a row with no other channel goes with it. Some of
-- those rows are the only record of an opt-out: not every earlier one is in
-- messaging_suppressions. Deleting them messages nobody. Importing the person again files them
-- unverified, which no blast is sent to, and subscribing by message is new consent.
DO $$
BEGIN
  DELETE FROM "subscribers"
    WHERE "channels" @> '[{"type":"signal"}]'::jsonb
      AND "channels" <> '[{"type":"signal","verified":true}]'::jsonb
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements("channels") elem WHERE elem->>'type' IS DISTINCT FROM 'signal'
      );
  UPDATE "subscribers"
    SET "channels" = (
      SELECT jsonb_agg(elem) FROM jsonb_array_elements("channels") elem WHERE elem->>'type' IS DISTINCT FROM 'signal'
    )
    WHERE "channels" @> '[{"type":"signal"}]'::jsonb
      AND "channels" <> '[{"type":"signal","verified":true}]'::jsonb;
END
$$;
