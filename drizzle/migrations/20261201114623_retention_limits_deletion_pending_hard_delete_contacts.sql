CREATE TABLE "deletion_pending" (
	"scope" text NOT NULL,
	"hub_id" text DEFAULT '' NOT NULL,
	"step" text NOT NULL,
	"pending_count" integer NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"first_failed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"incident_raised_at" timestamp with time zone,
	CONSTRAINT "deletion_pending_scope_hub_id_step_pk" PRIMARY KEY("scope","hub_id","step")
);
--> statement-breakpoint
ALTER TABLE "retention_platform_floors" ADD COLUMN "default_retention_days" integer;--> statement-breakpoint
ALTER TABLE "retention_platform_floors" ADD COLUMN "max_retention_days" integer;--> statement-breakpoint
-- Contacts are hard-deleted now (spec 2026-11-25 §5.2, #2186). The code stops declaring
-- `deleted_at` and `merged_into_id` (forget phase, docs/runbooks/migrations.md): the generated
-- DROP COLUMN statements are removed here and the columns stay, unused, until the contract
-- release drops them. Soft-deleted rows are deleted for real, because nothing reads the flag
-- any more and a row it hid would otherwise reappear.
DELETE FROM "contacts" WHERE "deleted_at" IS NOT NULL;