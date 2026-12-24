CREATE TABLE "provisional_admin_headers" (
	"hub_id" text NOT NULL,
	"source" text NOT NULL,
	"doc_id" text NOT NULL,
	"gen" integer NOT NULL,
	"rid" text NOT NULL,
	"epoch" integer NOT NULL,
	CONSTRAINT "provisional_admin_headers_hub_id_source_doc_id_gen_pk" PRIMARY KEY("hub_id","source","doc_id","gen"),
	CONSTRAINT "provisional_admin_headers_source_known" CHECK ("provisional_admin_headers"."source" IN ('message', 'generation'))
);
--> statement-breakpoint
ALTER TABLE "provisional_admin_headers" ADD CONSTRAINT "provisional_admin_headers_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;