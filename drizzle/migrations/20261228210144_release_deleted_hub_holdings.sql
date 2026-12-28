ALTER TABLE "channel_assignments" DROP CONSTRAINT "channel_assignments_hub_id_hubs_id_fk";
--> statement-breakpoint
ALTER TABLE "hub_numbers" DROP CONSTRAINT "hub_numbers_hub_id_hubs_id_fk";
--> statement-breakpoint
ALTER TABLE "channel_assignments" ALTER COLUMN "hub_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "hub_numbers" ALTER COLUMN "hub_id" DROP NOT NULL;--> statement-breakpoint
-- migration-safety: constrain column public.channel_assignments.hub_id because this same foreign key is already enforced and is re-created only to change its delete action
ALTER TABLE "channel_assignments" ADD CONSTRAINT "channel_assignments_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- migration-safety: constrain column public.hub_numbers.hub_id because this same foreign key is already enforced and is re-created only to change its delete action
ALTER TABLE "hub_numbers" ADD CONSTRAINT "hub_numbers_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE set null ON UPDATE no action;