-- #2510 referential-integrity Wave 3a: a hub-owned row cannot name a hub that is not there.
--
-- Seventeen tables carried `hub_id text NOT NULL` with no foreign key to `hubs`, so the
-- database accepted a row for a hub that never existed (an orphan, or the '' sentinel),
-- and deleting a hub left its rows behind: the dev databases held 345 active_shifts,
-- 69 hub_recovery_groups, 58 recovery_sessions and 18 ring_groups for hubs that were
-- gone, and `purgeHub` had to name each table by hand to avoid it. Each one now has
-- `FOREIGN KEY (hub_id) REFERENCES hubs(id) ON DELETE CASCADE`.
--
-- Why CASCADE is right for each, and not RESTRICT:
--   * Every table holds state that has no meaning without its hub: the hub's schedule,
--     ring set, contact directory, retention and erasure configuration, recovery
--     enrolment and its in-flight sessions, firehose connections, blast settings, queued
--     key-revocation jobs and queued MLS messages. `purgeHub` already deleted all of them
--     by name in the same transaction (PURGE_HUB_NO_FK_TABLES); the cascade makes the
--     database do what the service did, so no reader loses a row it did not already lose.
--   * erasure_config and retention_settings are CONFIGURATION, not records of an erasure.
--     The erasure requests themselves (erasure_requests, a hub's shred record) are not
--     touched here: their hub_id is nullable and they are evidence.
--   * recovery_sessions and hub_recovery_groups are read only through a hub that exists
--     (the recovery routes sit under hubContext), so no code reads one after its hub is
--     gone. Their children (shares, contributions) already cascade from them.
--   * The one RESTRICT in the neighbourhood is shifts.ring_group_id -> ring_groups, and it
--     stays: purgeHub deletes shifts first, so a hub's ring groups go only after its shifts.
--
-- mls_pending_messages is constrained, not dropped: crypto-keys.ts and routes/mls.ts still
-- read and write it, so it is not dead until MLS is removed.
--
-- A row that already names a missing hub is removed before its constraint is added.
-- Pre-production: no data migration is owed (#3263), but each removal is counted and
-- reported (RAISE WARNING `wave3a: <table>: <n> row(s) removed for hub(s): <ids>`, which
-- Postgres writes to its server log at the default log_min_messages), so what went is on
-- record and a clean database reports 0. Children go before parents so a cascade never
-- hides a count. A shift that names a missing hub's ring group goes first, because
-- shifts.ring_group_id is RESTRICT and would otherwise refuse the ring group's removal.
DO $$
DECLARE
  n integer;
  ids text;
BEGIN
  WITH gone AS (
    DELETE FROM "shifts" s USING "ring_groups" g
     WHERE g."id" = s."ring_group_id" AND NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = g."hub_id")
    RETURNING s."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: shifts naming a ring group of a missing hub: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "contact_team_assignments" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: contact_team_assignments: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "contact_relationships" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: contact_relationships: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "shift_join_requests" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: shift_join_requests: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "shift_overrides" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: shift_overrides: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "user_availability_blocks" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: user_availability_blocks: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "active_shifts" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: active_shifts: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "ring_groups" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: ring_groups: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "contacts" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: contacts: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "affinity_groups" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: affinity_groups: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "firehose_connections" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: firehose_connections: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "hub_recovery_groups" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: hub_recovery_groups: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "recovery_sessions" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: recovery_sessions: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "mls_pending_messages" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: mls_pending_messages: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "retention_settings" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: retention_settings: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "erasure_config" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: erasure_config: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "blast_settings" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: blast_settings: % row(s) removed for hub(s): %', n, coalesce(ids, '-');

  WITH gone AS (
    DELETE FROM "envelope_revocation_jobs" x WHERE NOT EXISTS (SELECT 1 FROM "hubs" h WHERE h."id" = x."hub_id") RETURNING x."hub_id"
  ) SELECT count(*), left(string_agg(DISTINCT "hub_id", ','), 2000) INTO n, ids FROM gone;
  RAISE WARNING 'wave3a: envelope_revocation_jobs: % row(s) removed for hub(s): %', n, coalesce(ids, '-');
END
$$;--> statement-breakpoint
-- migration-safety: constrain column public.contact_team_assignments.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "contact_team_assignments" ADD CONSTRAINT "contact_team_assignments_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.contact_relationships.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "contact_relationships" ADD CONSTRAINT "contact_relationships_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.shift_join_requests.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "shift_join_requests" ADD CONSTRAINT "shift_join_requests_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.shift_overrides.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "shift_overrides" ADD CONSTRAINT "shift_overrides_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.user_availability_blocks.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "user_availability_blocks" ADD CONSTRAINT "user_availability_blocks_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.active_shifts.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "active_shifts" ADD CONSTRAINT "active_shifts_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.ring_groups.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "ring_groups" ADD CONSTRAINT "ring_groups_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.contacts.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.affinity_groups.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "affinity_groups" ADD CONSTRAINT "affinity_groups_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.firehose_connections.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "firehose_connections" ADD CONSTRAINT "firehose_connections_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.hub_recovery_groups.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "hub_recovery_groups" ADD CONSTRAINT "hub_recovery_groups_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.recovery_sessions.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "recovery_sessions" ADD CONSTRAINT "recovery_sessions_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.mls_pending_messages.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "mls_pending_messages" ADD CONSTRAINT "mls_pending_messages_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.retention_settings.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "retention_settings" ADD CONSTRAINT "retention_settings_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.erasure_config.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "erasure_config" ADD CONSTRAINT "erasure_config_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.blast_settings.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "blast_settings" ADD CONSTRAINT "blast_settings_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.envelope_revocation_jobs.hub_id because every writer takes the hub from a hubs row (hubContext on a route, the job's own hub otherwise), and the removal above deleted every row that already named a hub that does not exist
ALTER TABLE "envelope_revocation_jobs" ADD CONSTRAINT "envelope_revocation_jobs_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;
