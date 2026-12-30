CREATE TABLE "erased_actors" (
	"actor_hash" text PRIMARY KEY NOT NULL,
	"erased_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erased_actors_actor_hash_check" CHECK ("erased_actors"."actor_hash" ~ '^[0-9a-f]{64}$')
);
