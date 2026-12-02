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
--
-- A hard delete is the one `hardDeleteContacts` (apps/worker/services/contacts.ts) performs:
-- every row in CONTACT_DEPENDENT_TABLES that names the contact, in that order, then the
-- contact, with the group and case counters those rows fed. None of the three tables has a
-- foreign key to contacts, so nothing cascades and no later purge reaches them; whatever this
-- migration leaves would stay for good. Each delete takes every row that does not name a live
-- contact: those of the soft-deleted contacts, and those whose contact is already gone
-- (`delete` never removed case links before this release), which no join to contacts can
-- attribute and nothing else would ever find.
--
-- A contact soft-deleted by a merge first hands its case links to the contact it was merged
-- into, as `mergeContacts` does now (the old merge moved relationships and group memberships
-- but left case links behind). A merge chain is followed to its first live contact; a case
-- that already names that contact keeps its one link.
WITH RECURSIVE "chain" ("merged_id", "target", "depth") AS (
	SELECT "id", "merged_into_id", 1 FROM "contacts" WHERE "merged_into_id" IS NOT NULL AND "deleted_at" IS NOT NULL
	UNION ALL
	SELECT "chain"."merged_id", "c"."merged_into_id", "chain"."depth" + 1
	FROM "chain" JOIN "contacts" "c" ON "c"."id" = "chain"."target"
	WHERE "c"."deleted_at" IS NOT NULL AND "c"."merged_into_id" IS NOT NULL AND "chain"."depth" < 100
),
"survivor" AS (
	SELECT DISTINCT ON ("chain"."merged_id") "chain"."merged_id", "chain"."target"
	FROM "chain" JOIN "contacts" "t" ON "t"."id" = "chain"."target" AND "t"."deleted_at" IS NULL
	ORDER BY "chain"."merged_id", "chain"."depth"
),
"movable" AS (
	SELECT DISTINCT ON ("cc"."case_id", "s"."target") "cc"."case_id", "cc"."contact_id", "s"."target"
	FROM "case_contacts" "cc" JOIN "survivor" "s" ON "s"."merged_id" = "cc"."contact_id"
	WHERE NOT EXISTS (
		SELECT 1 FROM "case_contacts" "x" WHERE "x"."case_id" = "cc"."case_id" AND "x"."contact_id" = "s"."target"
	)
	ORDER BY "cc"."case_id", "s"."target", "cc"."added_at", "cc"."contact_id"
)
UPDATE "case_contacts" SET "contact_id" = "movable"."target"
FROM "movable"
WHERE "case_contacts"."case_id" = "movable"."case_id" AND "case_contacts"."contact_id" = "movable"."contact_id";--> statement-breakpoint
DELETE FROM "contact_relationships" "r"
WHERE NOT EXISTS (SELECT 1 FROM "contacts" "c" WHERE "c"."id" = "r"."contact_id_a" AND "c"."deleted_at" IS NULL)
	OR NOT EXISTS (SELECT 1 FROM "contacts" "c" WHERE "c"."id" = "r"."contact_id_b" AND "c"."deleted_at" IS NULL);--> statement-breakpoint
WITH "removed" AS (
	DELETE FROM "group_members" "m"
	WHERE NOT EXISTS (SELECT 1 FROM "contacts" "c" WHERE "c"."id" = "m"."contact_id" AND "c"."deleted_at" IS NULL)
	RETURNING "m"."group_id"
)
UPDATE "affinity_groups" SET "member_count" = GREATEST(0, "affinity_groups"."member_count" - "r"."n"), "updated_at" = now()
FROM (SELECT "group_id", count(*)::integer AS "n" FROM "removed" GROUP BY "group_id") "r"
WHERE "affinity_groups"."id" = "r"."group_id";--> statement-breakpoint
WITH "removed" AS (
	DELETE FROM "case_contacts" "l"
	WHERE NOT EXISTS (SELECT 1 FROM "contacts" "c" WHERE "c"."id" = "l"."contact_id" AND "c"."deleted_at" IS NULL)
	RETURNING "l"."case_id"
)
UPDATE "case_records" SET "contact_count" = GREATEST(0, "case_records"."contact_count" - "r"."n"), "updated_at" = now()
FROM (SELECT "case_id", count(*)::integer AS "n" FROM "removed" GROUP BY "case_id") "r"
WHERE "case_records"."id" = "r"."case_id";--> statement-breakpoint
DELETE FROM "contacts" WHERE "deleted_at" IS NOT NULL;