-- A row a hub shred deletes is not put back by a write that lands after it (#4150),
-- and the follow-ups to the envelope guard of 20261228123013 (#4151).
--
-- The guard of 20261228123013 covers the tables a shred CLEARS. The tables it DELETES
-- rows from had none, and they hold what a shred exists to destroy: server-sealed
-- credentials and keys, every recovery path, and bearer secrets. A write that committed
-- just after the shred kept that material for a hub that reads `shredded`.
--
-- Both guards refuse through one function: take the hub-chain lock the shred holds
-- (shared, to commit), then read the hub's status. A new row is refused while a shred
-- is pending as well as after it; an envelope write only after it, as before.
--
-- A delete-rows guard fires on INSERT and on a change of the column that names the hub,
-- never on other updates: an update cannot bring a deleted row back, and erasure,
-- cleanup and status changes must keep working.
--
-- `provider_recordings` is deliberately not guarded: its row is the only handle on
-- caller audio a telephony provider still holds, and no key material or secret.
--
-- The tables and scopes are those of HUB_SHRED_TARGETS
-- (apps/worker/services/hub-shred-targets.ts); `hub-shred-write-guard.test.ts` fails
-- when a target has no trigger here.
--
-- Every statement is re-runnable (docs/runbooks/migrations.md).

-- The hub a row belongs to: its own column ('hub'), or its parent's.
CREATE OR REPLACE FUNCTION "hub_shred_row_hub"(p_row jsonb, p_scope text, p_key text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_ref text := p_row ->> p_key;
BEGIN
  CASE p_scope
    WHEN 'hub' THEN RETURN v_ref;
    WHEN 'notes' THEN RETURN (SELECT "hub_id" FROM "notes" WHERE "id" = v_ref);
    WHEN 'conversations' THEN RETURN (SELECT "hub_id" FROM "conversations" WHERE "id" = v_ref);
    WHEN 'case_records' THEN RETURN (SELECT "hub_id" FROM "case_records" WHERE "id" = v_ref);
    WHEN 'firehose_connections' THEN RETURN (SELECT "hub_id" FROM "firehose_connections" WHERE "id" = v_ref);
    WHEN 'recovery_sessions' THEN RETURN (SELECT "hub_id" FROM "recovery_sessions" WHERE "session_id" = v_ref);
    ELSE RAISE EXCEPTION 'hub shred guard: unknown scope %', p_scope;
  END CASE;
END
$$;--> statement-breakpoint

-- Refuse the write when the hub may not take it. The status is read AFTER the lock, so
-- a writer that waited behind the shred reads what the shred committed. That holds only
-- at READ COMMITTED, where each statement takes a new snapshot, so anything stricter is
-- refused rather than trusted.
CREATE OR REPLACE FUNCTION "hub_shred_refuse"(p_hub text, p_table text, p_refuse_pending boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_status text;
BEGIN
  IF p_hub IS NULL OR p_hub = '' THEN RETURN; END IF;
  IF current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION '% may only be written at READ COMMITTED: the hub shred guard reads the hub''s status after its lock', p_table
      USING ERRCODE = 'feature_not_supported';
  END IF;
  -- hubChainLockKey() (services/hub-chain.ts): the lock the shred takes exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtext('hub-chain:' || p_hub));
  SELECT "status" INTO v_status FROM "hubs" WHERE "id" = p_hub;
  IF v_status = 'shredded' THEN
    RAISE EXCEPTION 'hub % is shredded, so % may not be written', p_hub, p_table USING ERRCODE = 'LH409';
  END IF;
  IF p_refuse_pending AND v_status = 'shred_pending' THEN
    RAISE EXCEPTION 'a shred of hub % is pending, so % may not be written', p_hub, p_table USING ERRCODE = 'LH423';
  END IF;
END
$$;--> statement-breakpoint

-- Trigger arguments: scope, key, then the guarded columns. A write that leaves nothing
-- live (an erasure removing an envelope, the shred's own UPDATEs) passes.
CREATE OR REPLACE FUNCTION "hub_shred_write_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb := to_jsonb(NEW);
  v_val jsonb;
BEGIN
  FOR i IN 2 .. TG_NARGS - 1 LOOP
    v_val := v_row -> TG_ARGV[i];
    IF v_val IS NOT NULL AND jsonb_typeof(v_val) <> 'null' AND v_val <> '[]'::jsonb THEN
      PERFORM "hub_shred_refuse"("hub_shred_row_hub"(v_row, TG_ARGV[0], TG_ARGV[1]), TG_TABLE_NAME, false);
      EXIT;
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- Trigger arguments: scope, key.
CREATE OR REPLACE FUNCTION "hub_shred_row_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "hub_shred_refuse"("hub_shred_row_hub"(to_jsonb(NEW), TG_ARGV[0], TG_ARGV[1]), TG_TABLE_NAME, true);
  RETURN NEW;
END
$$;--> statement-breakpoint

-- An opt-out is never refused. Where the hub's status cannot be trusted (see
-- "hub_shred_refuse") it is recorded without the hub, which is the safe direction.
CREATE OR REPLACE FUNCTION "messaging_suppression_hub_shred_scrub"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."source_hub_id" IS NULL THEN RETURN NEW; END IF;
  IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('hub-chain:' || NEW."source_hub_id"));
    IF NOT EXISTS (SELECT 1 FROM "hubs" WHERE "id" = NEW."source_hub_id" AND "status" = 'shredded') THEN
      RETURN NEW;
    END IF;
  END IF;
  NEW."source_hub_id" := NULL;
  NEW."source_external_id" := NULL;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- The envelope guard fires on the column that names the hub too, so a row cannot be
-- moved into a shredded hub with its envelopes.
CREATE OR REPLACE TRIGGER "notes_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "author_envelope", "admin_envelopes", "field_envelopes" ON "notes"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'author_envelope', 'admin_envelopes', 'field_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "note_replies_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "note_id", "reader_envelopes" ON "note_replies"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('notes', 'note_id', 'reader_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "call_records_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "admin_envelopes" ON "call_records"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'admin_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "messages_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "conversation_id", "reader_envelopes", "headers" ON "messages"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('conversations', 'conversation_id', 'reader_envelopes', 'headers');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "files_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "recipient_envelopes", "encrypted_metadata" ON "files"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'recipient_envelopes', 'encrypted_metadata');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "case_records_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "summary_envelopes", "field_envelopes", "pii_envelopes" ON "case_records"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'summary_envelopes', 'field_envelopes', 'pii_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "case_interactions_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "case_id", "content_envelopes" ON "case_interactions"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('case_records', 'case_id', 'content_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "evidence_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "case_id", "description_envelopes" ON "evidence"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('case_records', 'case_id', 'description_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "report_cases_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "case_id", "notes_envelopes" ON "report_cases"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('case_records', 'case_id', 'notes_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "events_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "detail_envelopes" ON "events"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'detail_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "contacts_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "summary_envelopes", "pii_envelopes" ON "contacts"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'summary_envelopes', 'pii_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "contact_relationships_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "notes_envelopes" ON "contact_relationships"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'notes_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "affinity_groups_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "detail_envelopes" ON "affinity_groups"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'detail_envelopes');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "subscribers_hub_shred_write_guard" BEFORE INSERT OR UPDATE OF "hub_id", "encrypted_identifier" ON "subscribers"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_write_guard"('hub', 'hub_id', 'encrypted_identifier');--> statement-breakpoint
-- The reply address is deleted, not cleared (its column is NOT NULL), so it takes the
-- row guard below, which covers every write the envelope guard did and refuses earlier.
DROP TRIGGER IF EXISTS "contact_identifiers_hub_shred_write_guard" ON "contact_identifiers";--> statement-breakpoint
CREATE OR REPLACE TRIGGER "sealed_document_headers_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "sealed_document_headers"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "group_grants_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "group_grants"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "index_key_wraps_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "index_key_wraps"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "thread_key_generations_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "thread_key_generations"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "provisional_admin_headers_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "provisional_admin_headers"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "sealed_files_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "sealed_files"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "contact_identifiers_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "conversation_id" ON "contact_identifiers"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('conversations', 'conversation_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "hub_storage_credentials_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "hub_storage_credentials"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "provider_configs_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "provider_configs"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "signal_registrations_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "signal_registrations"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "a2p_registrations_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "a2p_registrations"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "firehose_message_buffer_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "connection_id" ON "firehose_message_buffer"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('firehose_connections', 'connection_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "firehose_window_keys_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "connection_id" ON "firehose_window_keys"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('firehose_connections', 'connection_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "firehose_connections_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "firehose_connections"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "recovery_liveness_challenges_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "recovery_liveness_challenges"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "hub_recovery_group_shares_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "hub_recovery_group_shares"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "hub_recovery_groups_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "hub_recovery_groups"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "user_recovery_envelopes_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "user_recovery_envelopes"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "recovery_session_contributions_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "session_id" ON "recovery_session_contributions"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('recovery_sessions', 'session_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "recovery_sessions_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "recovery_sessions"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "mls_pending_messages_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "mls_pending_messages"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "call_tokens_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "call_tokens"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "invite_codes_hub_shred_row_guard" BEFORE INSERT OR UPDATE OF "hub_id" ON "invite_codes"
  FOR EACH ROW EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');
