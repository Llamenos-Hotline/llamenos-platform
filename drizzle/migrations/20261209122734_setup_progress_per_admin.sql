-- migration-safety: reset because #3068: setup wizard progress moves from one per-deployment jsonb to one row per admin (#3522)
-- #3522: the setup wizard's progress was ONE record per deployment (`system_settings.setup_state`),
-- so two admins setting up one deployment overwrote each other with no conflict or warning.
--
-- What the record held splits in two:
--   - progress (the wizard's answers, the step reached, the channel picks) is one admin's, so it
--     becomes `setup_progress`, one row per user. Only the answers are stored; the step an admin
--     resumes at is derived from them and from the settings the deployment holds.
--   - the deployment's own facts (setup done, the hotline's name, the hub setup founded, whether the
--     reports channel was chosen) become typed columns on the singleton.
--
-- The jsonb is dropped, not carried over: pre-production, no data migration is owed, and a stored
-- step is exactly the cached claim this removes.
CREATE TABLE "setup_progress" (
	"user_pubkey" text PRIMARY KEY NOT NULL,
	"draft" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "setup_progress" ADD CONSTRAINT "setup_progress_user_pubkey_users_pubkey_fk" FOREIGN KEY ("user_pubkey") REFERENCES "public"."users"("pubkey") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_settings" ADD COLUMN "setup_completed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "system_settings" ADD COLUMN "hotline_name" text;--> statement-breakpoint
ALTER TABLE "system_settings" ADD COLUMN "founding_hub_id" text;--> statement-breakpoint
ALTER TABLE "system_settings" ADD COLUMN "reports_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "system_settings" DROP COLUMN "setup_state";
