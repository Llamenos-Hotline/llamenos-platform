-- Hardening of the hub shred guards of 20261228123013 and 20261229011658 (#4182).
--
-- 1. The guard functions named `hubs`, `notes`, `conversations` and the other parents
--    unqualified, and called `pg_advisory_xact_lock_shared` and `hashtext` unqualified,
--    so they resolved against the CALLER's search path. A session (or role default)
--    whose path put another schema first could make the guard read a different `hubs`
--    table, and the refusal stopped being a guarantee. Every guard function now pins
--    `search_path = pg_catalog, public, pg_temp`: the catalog first, then the schema every one
--    of these tables lives in. `pg_temp` is named, and last, because a path that omits it
--    searches the session's temporary schema FIRST for relations: a temp `hubs` would shadow
--    the real one.
--
-- 2. A child table is guarded through its parent: its trigger fires on insert or on a
--    change of the parent-id column and looks the parent's hub up. When the PARENT's own
--    `hub_id` changed, the children followed it with no check of their own: `conversations`
--    had no guard at all, and the envelope guard on `notes` and `case_records` refuses a
--    hub move only while the parent's own envelope columns are non-empty. A change of
--    `hub_id` on every parent scope of HUB_SHRED_TARGETS is now refused when the target
--    hub is shredded or shred-pending, whatever the parent's own columns hold.
--    `firehose_connections` and `recovery_sessions` already take the row guard on
--    INSERT OR UPDATE OF "hub_id", which covers a move.
--
-- `hub-shred-write-guard.test.ts` fails when a function does not pin its search path or a
-- parent scope has no trigger on a change of its hub.
--
-- Every statement is re-runnable (docs/runbooks/migrations.md).

CREATE OR REPLACE FUNCTION "hub_shred_row_hub"(p_row jsonb, p_scope text, p_key text) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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
CREATE OR REPLACE FUNCTION "hub_shred_refuse"(p_hub text, p_table text, p_refuse_pending boolean) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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
CREATE OR REPLACE FUNCTION "hub_shred_write_guard"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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
CREATE OR REPLACE FUNCTION "hub_shred_row_guard"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM "hub_shred_refuse"("hub_shred_row_hub"(to_jsonb(NEW), TG_ARGV[0], TG_ARGV[1]), TG_TABLE_NAME, true);
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "messaging_suppression_hub_shred_scrub"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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

-- A move is refused by the row guard's own function, so a moved parent is judged exactly
-- as a new row of a delete-rows table is. It fires only when the hub actually changes:
-- the parent's other updates, and an update that rewrites the same hub, are not a move.
CREATE OR REPLACE TRIGGER "notes_hub_shred_move_guard" BEFORE UPDATE OF "hub_id" ON "notes"
  FOR EACH ROW WHEN (OLD."hub_id" IS DISTINCT FROM NEW."hub_id") EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "conversations_hub_shred_move_guard" BEFORE UPDATE OF "hub_id" ON "conversations"
  FOR EACH ROW WHEN (OLD."hub_id" IS DISTINCT FROM NEW."hub_id") EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "case_records_hub_shred_move_guard" BEFORE UPDATE OF "hub_id" ON "case_records"
  FOR EACH ROW WHEN (OLD."hub_id" IS DISTINCT FROM NEW."hub_id") EXECUTE FUNCTION "hub_shred_row_guard"('hub', 'hub_id');
