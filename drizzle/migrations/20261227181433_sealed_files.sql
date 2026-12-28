CREATE TABLE "sealed_file_segments" (
	"file_id" text NOT NULL,
	"idx" integer NOT NULL,
	"sha256" text NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sealed_file_segments_file_id_idx_pk" PRIMARY KEY("file_id","idx")
);
--> statement-breakpoint
CREATE TABLE "sealed_file_tombstones" (
	"file_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sealed_file_tombstones_hub_id_file_id_pk" PRIMARY KEY("hub_id","file_id")
);
--> statement-breakpoint
CREATE TABLE "sealed_files" (
	"id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"owner_kind" text NOT NULL,
	"conversation_id" text,
	"case_record_id" text,
	"message_id" text,
	"uploaded_by" text NOT NULL,
	"uploader_kind" text DEFAULT 'device' NOT NULL,
	"uploader_device" text,
	"crypto_format" smallint DEFAULT 2 NOT NULL,
	"segments" integer NOT NULL,
	"padded_size" bigint NOT NULL,
	"prefix" text NOT NULL,
	"summary_blob" text NOT NULL,
	"file_blob" text NOT NULL,
	"summary_hash" text NOT NULL,
	"merkle_root" text,
	"signature" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "sealed_files_crypto_format_known" CHECK ("sealed_files"."crypto_format" IN (1, 2)),
	CONSTRAINT "sealed_files_owner_check" CHECK ((owner_kind = 'conversation' AND conversation_id IS NOT NULL AND case_record_id IS NULL)
       OR (owner_kind = 'case_record' AND case_record_id IS NOT NULL AND conversation_id IS NULL)
       OR (owner_kind = 'entity_field' AND conversation_id IS NULL AND case_record_id IS NULL)),
	CONSTRAINT "sealed_files_segments_positive" CHECK (segments >= 1),
	CONSTRAINT "sealed_files_complete_has_root" CHECK (status <> 'complete' OR merkle_root IS NOT NULL),
	CONSTRAINT "sealed_files_device_signature" CHECK (status <> 'complete' OR uploader_kind = 'server' OR (signature IS NOT NULL AND uploader_device IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "sealed_document_headers" DROP CONSTRAINT "sealed_document_headers_tier_known";--> statement-breakpoint
ALTER TABLE "sealed_file_segments" ADD CONSTRAINT "sealed_file_segments_file_id_sealed_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."sealed_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sealed_files" ADD CONSTRAINT "sealed_files_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sealed_files" ADD CONSTRAINT "sealed_files_conversation_hub_fk" FOREIGN KEY ("conversation_id","hub_id") REFERENCES "public"."conversations"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sealed_files" ADD CONSTRAINT "sealed_files_case_record_hub_fk" FOREIGN KEY ("case_record_id","hub_id") REFERENCES "public"."case_records"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sealed_files_hub_id_idx" ON "sealed_files" USING btree ("hub_id");--> statement-breakpoint
CREATE INDEX "sealed_files_conversation_idx" ON "sealed_files" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "sealed_files_case_record_idx" ON "sealed_files" USING btree ("case_record_id");--> statement-breakpoint
CREATE INDEX "sealed_files_pending_idx" ON "sealed_files" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sealed_files_hub_id_id_idx" ON "sealed_files" USING btree ("hub_id","id");--> statement-breakpoint
-- migration-safety: constrain column public.sealed_document_headers.tier because the previous release writes only tiers 1 to 7, and the widened check admits 1 to 8 (the file tier), so no row it writes is rejected
ALTER TABLE "sealed_document_headers" ADD CONSTRAINT "sealed_document_headers_tier_known" CHECK ("sealed_document_headers"."tier" BETWEEN 1 AND 8);--> statement-breakpoint
-- Every statement is re-runnable. The runner applies a file statement by statement
-- and records it only once all of them succeed, so a boot that dies partway through
-- runs this whole file again on the next boot, and a database predating the ledger
-- replays it once to reconcile; a bare CREATE FUNCTION / CREATE TRIGGER fails that
-- retry on "already exists" (42710) and no pod could start again. OR REPLACE swaps
-- each object in place, so sealed_files is never without its tombstone trigger
-- during a retry — the same idiom as 20261031214240_scrub_caller_last4.sql.
CREATE OR REPLACE FUNCTION sealed_files_tombstone() RETURNS trigger AS $$
BEGIN
  INSERT INTO sealed_file_tombstones (file_id, hub_id) VALUES (OLD.id, OLD.hub_id) ON CONFLICT DO NOTHING;
  -- A document's headers go with it on every path, cascades included.
  DELETE FROM sealed_document_headers WHERE hub_id = OLD.hub_id AND type_ref = 'file' AND doc_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER sealed_files_tombstone AFTER DELETE ON sealed_files FOR EACH ROW EXECUTE FUNCTION sealed_files_tombstone();
