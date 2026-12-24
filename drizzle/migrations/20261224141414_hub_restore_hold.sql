ALTER TABLE "hubs" ADD COLUMN IF NOT EXISTS "restore_hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hubs" ADD COLUMN IF NOT EXISTS "restore_head_seq" integer;--> statement-breakpoint
ALTER TABLE "hubs" ADD COLUMN IF NOT EXISTS "restore_behind_seq" integer;
