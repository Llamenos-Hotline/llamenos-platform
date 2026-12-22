-- Claiming an instance through /auth/bootstrap is possible once (#3947). The
-- server used to ask "is there an active super-admin?", so an instance that lost
-- its last one could be claimed again by anybody. It now keeps a record that it
-- has had an admin, and never clears it.
--
-- Expand only: a new nullable column the previous release neither reads nor
-- writes. The backfill records instances that already have had an admin: any
-- account holding role-super-admin, active or not, or a completed setup (which
-- only an admin can complete). Both statements are re-runnable.
ALTER TABLE "system_settings" ADD COLUMN IF NOT EXISTS "first_admin_claimed_at" timestamp with time zone;--> statement-breakpoint
INSERT INTO "system_settings" ("id", "first_admin_claimed_at")
SELECT 1, now()
 WHERE EXISTS (SELECT 1 FROM "users" WHERE "roles" @> ARRAY['role-super-admin']::text[])
    OR EXISTS (SELECT 1 FROM "system_settings" WHERE "setup_completed")
ON CONFLICT ("id") DO UPDATE SET "first_admin_claimed_at" = now()
 WHERE "system_settings"."first_admin_claimed_at" IS NULL;
