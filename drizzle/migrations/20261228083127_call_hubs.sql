CREATE TABLE "call_hubs" (
	"call_id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "call_hubs" ADD CONSTRAINT "call_hubs_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_hubs_created_at_idx" ON "call_hubs" USING btree ("created_at");