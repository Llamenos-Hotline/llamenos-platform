ALTER TABLE "sealed_file_segments" ADD COLUMN "stored_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sealed_file_tombstones" ADD COLUMN "collect_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sealed_files" ADD COLUMN "writes_until" timestamp with time zone;--> statement-breakpoint
-- A tombstone inherits the file's writes_until, so the collector does not confirm a
-- prefix empty while a segment write in flight could still land in it. On a
-- conflict the later of the two times stands. Re-runnable, as the trigger's own
-- migration (20261227181433_sealed_files.sql) explains.
CREATE OR REPLACE FUNCTION sealed_files_tombstone() RETURNS trigger AS $$
BEGIN
  INSERT INTO sealed_file_tombstones (file_id, hub_id, collect_after) VALUES (OLD.id, OLD.hub_id, OLD.writes_until)
  ON CONFLICT (hub_id, file_id) DO UPDATE SET collect_after = GREATEST(sealed_file_tombstones.collect_after, EXCLUDED.collect_after);
  -- A document's headers go with it on every path, cascades included.
  DELETE FROM sealed_document_headers WHERE hub_id = OLD.hub_id AND type_ref = 'file' AND doc_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
