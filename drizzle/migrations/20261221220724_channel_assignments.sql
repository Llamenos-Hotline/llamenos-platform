CREATE TABLE "channel_assignments" (
	"channel" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "channel_assignments" ADD CONSTRAINT "channel_assignments_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_assignments_hub_idx" ON "channel_assignments" USING btree ("hub_id");