CREATE TABLE "signal_contact_unregistrations" (
	"identifier_hash" text PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "signal_contact_unregistrations_due_idx" ON "signal_contact_unregistrations" USING btree ("next_attempt_at");