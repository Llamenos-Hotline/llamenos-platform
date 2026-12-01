CREATE TABLE "hub_pending_invites" (
	"hub_id" text NOT NULL,
	"pubkey" text NOT NULL,
	"invite_code_hash" text NOT NULL,
	"record" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hub_pending_invites_hub_id_invite_code_hash_pk" PRIMARY KEY("hub_id","invite_code_hash")
);
--> statement-breakpoint
ALTER TABLE "invite_codes" ADD COLUMN "signed_invite" jsonb;--> statement-breakpoint
ALTER TABLE "hub_pending_invites" ADD CONSTRAINT "hub_pending_invites_hub_id_pubkey_hub_pending_members_hub_id_pubkey_fk" FOREIGN KEY ("hub_id","pubkey") REFERENCES "public"."hub_pending_members"("hub_id","pubkey") ON DELETE cascade ON UPDATE no action;