CREATE TABLE "server_secret_checks" (
	"secret" text PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"unacknowledged_fingerprint" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
