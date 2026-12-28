CREATE TABLE "audit_chain_heads" (
	"chain_key" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	"entry_hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
-- Every existing chain's tip becomes its head, so the guard holds for chains that
-- predate this table. Hub-less entries use ':platform', which hubIdSchema refuses.
INSERT INTO "audit_chain_heads" ("chain_key", "seq", "entry_hash")
SELECT DISTINCT ON (COALESCE("hub_id", ':platform')) COALESCE("hub_id", ':platform'), "seq", "entry_hash"
FROM "audit_log"
ORDER BY COALESCE("hub_id", ':platform'), "seq" DESC;--> statement-breakpoint
-- The audit log must outlast the records it describes: 730 days is its floor (#3363).
-- An operator row below it, and a hub's choice below it, are raised to it, keeping
-- floor <= default <= maximum (a NULL limit stays NULL: it means the starting value).
UPDATE "retention_platform_floors"
SET "min_retention_days" = 730,
    "default_retention_days" = CASE WHEN "default_retention_days" IS NULL THEN NULL ELSE GREATEST("default_retention_days", 730) END,
    "max_retention_days" = CASE WHEN "max_retention_days" IS NULL THEN NULL ELSE GREATEST("max_retention_days", 730) END
WHERE "category" = 'audit_log' AND "min_retention_days" < 730;--> statement-breakpoint
UPDATE "retention_settings" SET "retention_days" = 730 WHERE "category" = 'audit_log' AND "retention_days" < 730;
