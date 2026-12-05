-- #3442: referential-integrity Wave 5 (#2510): the ring set and the schedule are in one hub.
--
-- Every edge below used to be a plain FK, or none, on the parent's `id` alone, so the
-- database accepted a hub-A shift that names hub B's ring group, a hub-A override,
-- join request or reminder against hub B's shift, a hub-A team assigned a hub-B contact,
-- and a hub-A blast delivered to a hub-B subscriber. Each edge becomes a composite FK
-- on (parent_id, hub_id), which needs UNIQUE (id, hub_id) on the parent (satisfiable by
-- construction, `id` is the primary key).
--
-- push_reminders_sent and blast_deliveries had no hub column. hub_id arrives nullable on
-- both: the release this one replaces inserts without it, and blasts.hub_id and
-- subscribers.hub_id are nullable (#2404). A NULL skips the composite FK, so the plain
-- FKs on the parent ids stay as the orphan guard for them.
--
-- A row that already crosses hubs is removed, per edge, before the constraint is added.
-- Pre-production: no data migration is owed (#3263), but each removal is counted and
-- reported (RAISE WARNING `wave5: <edge>: <n> row(s) removed: <ids>`, which Postgres
-- writes to its server log at the default log_min_messages; the migration runner has no
-- hook for NOTICE), so what went is on record and a clean database reports 0.
-- The UNIQUE constraints come first: a composite FK needs its target to exist.
-- migration-safety: constrain column public.shifts.id because id is already the primary key, so no two rows can share an (id, hub_id) pair
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_id_hub_id_unique" UNIQUE("id","hub_id");--> statement-breakpoint
-- migration-safety: constrain column public.ring_groups.id because id is already the primary key, so no two rows can share an (id, hub_id) pair
ALTER TABLE "ring_groups" ADD CONSTRAINT "ring_groups_id_hub_id_unique" UNIQUE("id","hub_id");--> statement-breakpoint
-- migration-safety: constrain column public.teams.id because id is already the primary key, so no two rows can share an (id, hub_id) pair
ALTER TABLE "teams" ADD CONSTRAINT "teams_id_hub_id_unique" UNIQUE("id","hub_id");--> statement-breakpoint
-- migration-safety: constrain column public.contacts.id because id is already the primary key, so no two rows can share an (id, hub_id) pair
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_id_hub_id_unique" UNIQUE("id","hub_id");--> statement-breakpoint
-- migration-safety: constrain column public.blasts.id because id is already the primary key, so no two rows can share an (id, hub_id) pair
ALTER TABLE "blasts" ADD CONSTRAINT "blasts_id_hub_id_unique" UNIQUE("id","hub_id");--> statement-breakpoint
-- migration-safety: constrain column public.subscribers.id because id is already the primary key, so no two rows can share an (id, hub_id) pair
ALTER TABLE "subscribers" ADD CONSTRAINT "subscribers_id_hub_id_unique" UNIQUE("id","hub_id");--> statement-breakpoint
ALTER TABLE "push_reminders_sent" ADD COLUMN "hub_id" text;--> statement-breakpoint
ALTER TABLE "blast_deliveries" ADD COLUMN "hub_id" text;--> statement-breakpoint
-- Backfill the new hub columns from the parent each row already names.
UPDATE "push_reminders_sent" AS r SET "hub_id" = s."hub_id" FROM "shifts" AS s WHERE s."id" = r."shift_id" AND r."hub_id" IS NULL;--> statement-breakpoint
UPDATE "blast_deliveries" AS d SET "hub_id" = b."hub_id" FROM "blasts" AS b WHERE b."id" = d."blast_id" AND d."hub_id" IS NULL;--> statement-breakpoint
-- Count, report and remove the rows that cross hubs (or, for push_reminders_sent, name no
-- shift: that table had no FK at all). Order matters: a shift removed for naming another
-- hub's ring group takes its overrides, requests and reminders with it (their existing
-- cascade FKs are still in place here), so the later edges report only what is left.
DO $$
DECLARE
  n integer;
  ids text;
BEGIN
  WITH gone AS (
    DELETE FROM "shifts" s USING "ring_groups" g
     WHERE g."id" = s."ring_group_id" AND s."hub_id" IS NOT NULL AND g."hub_id" <> s."hub_id"
    RETURNING s."id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: shifts.ring_group_id: % row(s) removed: %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "shift_overrides" o
     WHERE o."shift_id" IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM "shifts" s WHERE s."id" = o."shift_id" AND s."hub_id" = o."hub_id")
    RETURNING o."id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: shift_overrides.shift_id: % row(s) removed: %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "shift_join_requests" q
     WHERE NOT EXISTS (SELECT 1 FROM "shifts" s WHERE s."id" = q."shift_id" AND s."hub_id" = q."hub_id")
    RETURNING q."id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: shift_join_requests.shift_id: % row(s) removed: %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "push_reminders_sent" r
     WHERE NOT EXISTS (SELECT 1 FROM "shifts" s WHERE s."id" = r."shift_id")
    RETURNING r."shift_id" || '/' || r."reminder_date" || '/' || r."pubkey" AS "id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: push_reminders_sent.shift_id: % row(s) removed: %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "contact_team_assignments" a
     WHERE NOT EXISTS (SELECT 1 FROM "contacts" c WHERE c."id" = a."contact_id" AND c."hub_id" = a."hub_id")
    RETURNING a."id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: contact_team_assignments.contact_id: % row(s) removed: %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "contact_team_assignments" a
     WHERE NOT EXISTS (SELECT 1 FROM "teams" t WHERE t."id" = a."team_id" AND t."hub_id" = a."hub_id")
    RETURNING a."id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: contact_team_assignments.team_id: % row(s) removed: %', n, coalesce(ids, '-');

  -- blast_deliveries: the blast's hub is the delivery's (backfilled above), so the blast
  -- edge cannot cross; the subscriber edge can.
  WITH gone AS (
    DELETE FROM "blast_deliveries" d
     WHERE d."hub_id" IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM "subscribers" u WHERE u."id" = d."subscriber_id" AND u."hub_id" = d."hub_id")
    RETURNING d."id"
  ) SELECT count(*), left(string_agg("id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave5: blast_deliveries.subscriber_id: % row(s) removed: %', n, coalesce(ids, '-');
END
$$;--> statement-breakpoint
-- The composite FKs replace the plain ones wherever the child's hub_id and the edge are
-- both NOT NULL: the composite alone refuses an orphan then, so nothing is lost.
ALTER TABLE "shift_overrides" DROP CONSTRAINT "shift_overrides_shift_id_shifts_id_fk";--> statement-breakpoint
ALTER TABLE "shift_join_requests" DROP CONSTRAINT "shift_join_requests_shift_id_shifts_id_fk";--> statement-breakpoint
ALTER TABLE "contact_team_assignments" DROP CONSTRAINT "contact_team_assignments_contact_id_contacts_id_fk";--> statement-breakpoint
ALTER TABLE "contact_team_assignments" DROP CONSTRAINT "contact_team_assignments_team_id_teams_id_fk";--> statement-breakpoint
-- migration-safety: constrain column public.shifts.ring_group_id because only a client naming another hub's ring group id could write a crossing shift, which is the defect this closes, and the removal above deleted every shift that already crossed
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_ring_group_hub_fk" FOREIGN KEY ("ring_group_id","hub_id") REFERENCES "public"."ring_groups"("id","hub_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.shift_overrides.shift_id because the shift-overrides route resolves the shift inside the caller's hub before it inserts, and the removal above deleted every override that already crossed
ALTER TABLE "shift_overrides" ADD CONSTRAINT "shift_overrides_shift_hub_fk" FOREIGN KEY ("shift_id","hub_id") REFERENCES "public"."shifts"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.shift_join_requests.shift_id because ShiftRequestsService.create resolves the shift inside the caller's hub before it inserts, and the removal above deleted every request that already crossed
ALTER TABLE "shift_join_requests" ADD CONSTRAINT "shift_join_requests_shift_hub_fk" FOREIGN KEY ("shift_id","hub_id") REFERENCES "public"."shifts"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.push_reminders_sent.shift_id because markReminderSent has no caller outside tests, so the previous release never inserts a row, and the removal above deleted every row naming no shift
ALTER TABLE "push_reminders_sent" ADD CONSTRAINT "push_reminders_sent_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.push_reminders_sent.shift_id because markReminderSent has no caller outside tests, so the previous release never inserts a row, and a NULL hub_id skips this constraint
ALTER TABLE "push_reminders_sent" ADD CONSTRAINT "push_reminders_sent_shift_hub_fk" FOREIGN KEY ("shift_id","hub_id") REFERENCES "public"."shifts"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.contact_team_assignments.contact_id because TeamsService.assignContacts resolves each contact inside the team's hub before it inserts, and the removal above deleted every assignment that already crossed
ALTER TABLE "contact_team_assignments" ADD CONSTRAINT "contact_team_assignments_contact_hub_fk" FOREIGN KEY ("contact_id","hub_id") REFERENCES "public"."contacts"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.contact_team_assignments.team_id because TeamsService.assignContacts resolves the team inside the caller's hub before it inserts, and the removal above deleted every assignment that already crossed
ALTER TABLE "contact_team_assignments" ADD CONSTRAINT "contact_team_assignments_team_hub_fk" FOREIGN KEY ("team_id","hub_id") REFERENCES "public"."teams"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.blast_deliveries.blast_id because the previous release inserts no hub_id, and a NULL hub_id skips this constraint
ALTER TABLE "blast_deliveries" ADD CONSTRAINT "blast_deliveries_blast_hub_fk" FOREIGN KEY ("blast_id","hub_id") REFERENCES "public"."blasts"("id","hub_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.blast_deliveries.subscriber_id because the previous release inserts no hub_id, and a NULL hub_id skips this constraint
ALTER TABLE "blast_deliveries" ADD CONSTRAINT "blast_deliveries_subscriber_hub_fk" FOREIGN KEY ("subscriber_id","hub_id") REFERENCES "public"."subscribers"("id","hub_id") ON DELETE cascade ON UPDATE no action;
