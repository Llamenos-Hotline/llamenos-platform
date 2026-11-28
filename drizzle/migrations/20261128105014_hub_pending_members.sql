CREATE TABLE "hub_pending_members" (
	"hub_id" text NOT NULL,
	"pubkey" text NOT NULL,
	"bundles" text[] NOT NULL,
	"invited_by" text,
	"anchor_seq" integer NOT NULL,
	"anchor_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hub_pending_members_hub_id_pubkey_pk" PRIMARY KEY("hub_id","pubkey")
);
--> statement-breakpoint
ALTER TABLE "invite_codes" ADD COLUMN "anchor_seq" integer;--> statement-breakpoint
ALTER TABLE "invite_codes" ADD COLUMN "anchor_hash" text;--> statement-breakpoint
ALTER TABLE "hub_pending_members" ADD CONSTRAINT "hub_pending_members_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hub_pending_members" ADD CONSTRAINT "hub_pending_members_pubkey_users_pubkey_fk" FOREIGN KEY ("pubkey") REFERENCES "public"."users"("pubkey") ON DELETE cascade ON UPDATE no action;