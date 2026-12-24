CREATE TABLE "provisional_admin_headers" (
	"hub_id" text NOT NULL,
	"source" text NOT NULL,
	"doc_id" text NOT NULL,
	"gen" integer NOT NULL,
	"rid" text NOT NULL,
	"epoch" integer NOT NULL,
	"thread_id" text NOT NULL,
	"message_id" text,
	CONSTRAINT "provisional_admin_headers_hub_id_source_doc_id_gen_pk" PRIMARY KEY("hub_id","source","doc_id","gen"),
	CONSTRAINT "provisional_admin_headers_source_known" CHECK ("provisional_admin_headers"."source" IN ('message', 'generation')),
	CONSTRAINT "provisional_admin_headers_message_named" CHECK (("provisional_admin_headers"."source" = 'message') = ("provisional_admin_headers"."message_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "provisional_admin_headers" ADD CONSTRAINT "provisional_admin_headers_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provisional_admin_headers" ADD CONSTRAINT "provisional_admin_headers_thread_id_conversations_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provisional_admin_headers" ADD CONSTRAINT "provisional_admin_headers_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provisional_admin_headers_thread_idx" ON "provisional_admin_headers" USING btree ("thread_id");