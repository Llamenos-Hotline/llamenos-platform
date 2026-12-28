-- A hub shred is not undone by a write that lands after it (#3666).
--
-- The shred (`HubShredService.execute`) clears every format-1 envelope of the hub under
-- the hub's chain lock, held exclusively, and then asserts that nothing is left. About
-- fifteen services write those envelopes, and none of them took that lock: a write that
-- committed between the shred's clear and its assertion made the shred fail, and one
-- that committed after it put a readable wrap back on a shredded hub.
--
-- The precondition lives here, on the tables, so that a write path added later cannot
-- forget it. Before a row is written with a live envelope, the trigger takes the SAME
-- advisory lock the shred holds (shared, to commit) and reads the hub's status AFTER the
-- lock: a write that got in first commits before the shred starts clearing and is
-- cleared with the rest; one that arrives later waits for the shred, reads `shredded`
-- and is refused. A write that leaves nothing live (an erasure removing an envelope, the
-- shred's own UPDATEs) passes, so deleting is never blocked.
--
-- The columns and scopes are those of HUB_SHRED_TARGETS' `clear-envelopes` entries
-- (apps/worker/services/hub-shred-targets.ts), and the reply address the shred deletes
-- (`contact_identifiers`, sealed under the server's KEK, which a late write would leave
-- behind); `hub-shred-write-guard.test.ts` fails when a target has no trigger here, or
-- one with different columns.
--
-- Every statement is re-runnable (docs/runbooks/migrations.md): the runner applies a
-- file statement by statement, and a retry after a partial run must not fail on
-- "already exists".

-- Trigger arguments: scope, key, then the guarded columns.
--   'hub',         <hub column>                 the row names its hub itself
--   <parent table>, <foreign key column>        the hub is the parent's
CREATE OR REPLACE FUNCTION "hub_shred_write_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb := to_jsonb(NEW);
  v_val jsonb;
  v_hub text;
  v_live boolean := false;
BEGIN
  FOR i IN 2 .. TG_NARGS - 1 LOOP
    v_val := v_row -> TG_ARGV[i];
    IF v_val IS NOT NULL AND jsonb_typeof(v_val) <> 'null' AND v_val <> '[]'::jsonb THEN
      v_live := true;
      EXIT;
    END IF;
  END LOOP;
  IF NOT v_live THEN RETURN NEW; END IF;

  IF TG_ARGV[0] NOT IN ('hub', 'notes', 'conversations', 'case_records') THEN
    RAISE EXCEPTION 'hub_shred_write_guard on %: unknown scope %', TG_TABLE_NAME, TG_ARGV[0];
  END IF;
  v_hub := CASE TG_ARGV[0]
    WHEN 'hub' THEN v_row ->> TG_ARGV[1]
    WHEN 'notes' THEN (SELECT n."hub_id" FROM "notes" n WHERE n."id" = v_row ->> TG_ARGV[1])
    WHEN 'conversations' THEN (SELECT c."hub_id" FROM "conversations" c WHERE c."id" = v_row ->> TG_ARGV[1])
    WHEN 'case_records' THEN (SELECT r."hub_id" FROM "case_records" r WHERE r."id" = v_row ->> TG_ARGV[1])
  END;
  IF v_hub IS NULL THEN RETURN NEW; END IF;

  -- hubChainLockKey() (services/hub-chain.ts): the lock the shred takes exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtext('hub-chain:' || v_hub));
  IF EXISTS (SELECT 1 FROM "hubs" WHERE "id" = v_hub AND "status" = 'shredded') THEN
    RAISE EXCEPTION 'LLAMENOS_HUB_SHREDDED: hub % is shredded, so % may not be written with an envelope', v_hub, TG_TABLE_NAME
      USING ERRCODE = 'LH409';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "notes_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "author_envelope", "admin_envelopes", "field_envelopes" ON "notes"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'author_envelope', 'admin_envelopes', 'field_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "note_replies_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "reader_envelopes" ON "note_replies"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('notes', 'note_id', 'reader_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "call_records_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "admin_envelopes" ON "call_records"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'admin_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "messages_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "reader_envelopes", "headers" ON "messages"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('conversations', 'conversation_id', 'reader_envelopes', 'headers');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "files_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "recipient_envelopes", "encrypted_metadata" ON "files"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'recipient_envelopes', 'encrypted_metadata');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "contact_identifiers_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "encrypted_identifier" ON "contact_identifiers"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('conversations', 'conversation_id', 'encrypted_identifier');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "case_records_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "summary_envelopes", "field_envelopes", "pii_envelopes" ON "case_records"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'summary_envelopes', 'field_envelopes', 'pii_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "case_interactions_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "content_envelopes" ON "case_interactions"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('case_records', 'case_id', 'content_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "evidence_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "description_envelopes" ON "evidence"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('case_records', 'case_id', 'description_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "report_cases_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "notes_envelopes" ON "report_cases"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('case_records', 'case_id', 'notes_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "events_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "detail_envelopes" ON "events"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'detail_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "contacts_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "summary_envelopes", "pii_envelopes" ON "contacts"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'summary_envelopes', 'pii_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "contact_relationships_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "notes_envelopes" ON "contact_relationships"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'notes_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "affinity_groups_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "detail_envelopes" ON "affinity_groups"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'detail_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "subscribers_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "encrypted_identifier" ON "subscribers"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'encrypted_identifier');--> statement-breakpoint

-- An opt-out outlives the hub that received it (#2286), so it is never refused: a STOP
-- that reaches a shredded hub is recorded WITHOUT the hub it came through, which is what
-- the shred itself leaves. Taking the same lock first keeps one that lands during the
-- shred from becoming the residue its assertion would fail on.
CREATE OR REPLACE FUNCTION "messaging_suppression_hub_shred_scrub"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."source_hub_id" IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('hub-chain:' || NEW."source_hub_id"));
  IF EXISTS (SELECT 1 FROM "hubs" WHERE "id" = NEW."source_hub_id" AND "status" = 'shredded') THEN
    NEW."source_hub_id" := NULL;
    NEW."source_external_id" := NULL;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "messaging_suppressions_hub_shred_scrub" BEFORE INSERT OR UPDATE OF "source_hub_id", "source_external_id" ON "messaging_suppressions"
  FOR EACH ROW EXECUTE FUNCTION "messaging_suppression_hub_shred_scrub"();
