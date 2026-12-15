-- migration-safety: reset because #3068: format-2 group grants, sealed headers, index-key wraps and thread keys arrive, and every sealed table's crypto_format is checked against the known formats
CREATE TABLE "group_grants" (
	"hub_id" text NOT NULL,
	"group_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"crypto_format" smallint DEFAULT 2 NOT NULL,
	"rkind" smallint NOT NULL,
	"rkey_id" text NOT NULL,
	"owner_user" text NOT NULL,
	"puk_generation" integer DEFAULT 0 NOT NULL,
	"enc" text NOT NULL,
	"ct" text NOT NULL,
	"granter_user" text NOT NULL,
	"granter_device" text NOT NULL,
	"granter_head_seq" integer NOT NULL,
	"granter_head_hash" text NOT NULL,
	"sig" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_grants_hub_id_group_id_epoch_rkey_id_pk" PRIMARY KEY("hub_id","group_id","epoch","rkey_id"),
	CONSTRAINT "group_grants_crypto_format_known" CHECK ("group_grants"."crypto_format" IN (1, 2)),
	CONSTRAINT "group_grants_rkind_known" CHECK ("group_grants"."rkind" IN (1, 2, 3)),
	CONSTRAINT "group_grants_epoch_positive" CHECK ("group_grants"."epoch" >= 1)
);
--> statement-breakpoint
CREATE TABLE "index_key_wraps" (
	"hub_id" text NOT NULL,
	"group_id" text NOT NULL,
	"version" integer NOT NULL,
	"epoch" integer NOT NULL,
	"enc" text NOT NULL,
	"ct" text NOT NULL,
	"crypto_format" smallint DEFAULT 2 NOT NULL,
	CONSTRAINT "index_key_wraps_hub_id_group_id_version_epoch_pk" PRIMARY KEY("hub_id","group_id","version","epoch"),
	CONSTRAINT "index_key_wraps_crypto_format_known" CHECK ("index_key_wraps"."crypto_format" IN (1, 2))
);
--> statement-breakpoint
CREATE TABLE "sealed_document_headers" (
	"hub_id" text NOT NULL,
	"doc_id" text NOT NULL,
	"type_ref" text NOT NULL,
	"schema_version" integer NOT NULL,
	"tier" smallint NOT NULL,
	"rk" smallint NOT NULL,
	"rid" text NOT NULL,
	"epoch" integer NOT NULL,
	"head_seq" bigint NOT NULL,
	"head_hash" text NOT NULL,
	"enc" text NOT NULL,
	"ct" text NOT NULL,
	"crypto_format" smallint DEFAULT 2 NOT NULL,
	CONSTRAINT "sealed_document_headers_doc_id_tier_rk_rid_pk" PRIMARY KEY("doc_id","tier","rk","rid"),
	CONSTRAINT "sealed_document_headers_crypto_format_known" CHECK ("sealed_document_headers"."crypto_format" IN (1, 2)),
	CONSTRAINT "sealed_document_headers_rk_known" CHECK ("sealed_document_headers"."rk" IN (1, 2)),
	CONSTRAINT "sealed_document_headers_tier_known" CHECK ("sealed_document_headers"."tier" BETWEEN 1 AND 7)
);
--> statement-breakpoint
CREATE TABLE "thread_key_generations" (
	"hub_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"gen" integer NOT NULL,
	"crypto_format" smallint DEFAULT 2 NOT NULL,
	"pk" text NOT NULL,
	"signer" text,
	"signer_user" text,
	"sig" text,
	"sealed" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_key_generations_thread_id_gen_pk" PRIMARY KEY("thread_id","gen"),
	CONSTRAINT "thread_key_generations_crypto_format_known" CHECK ("thread_key_generations"."crypto_format" IN (1, 2)),
	CONSTRAINT "thread_key_generations_gen_positive" CHECK ("thread_key_generations"."gen" >= 1),
	CONSTRAINT "thread_key_generations_signed_after_1" CHECK (("thread_key_generations"."gen" = 1) OR ("thread_key_generations"."signer" IS NOT NULL AND "thread_key_generations"."signer_user" IS NOT NULL AND "thread_key_generations"."sig" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "shift_overrides" DROP CONSTRAINT "shift_overrides_crypto_format_known";--> statement-breakpoint
ALTER TABLE "entity_type_templates" DROP CONSTRAINT "entity_type_templates_crypto_format_known";--> statement-breakpoint
ALTER TABLE "shifts" DROP CONSTRAINT "shifts_crypto_format_known";--> statement-breakpoint
ALTER TABLE "audit_user_keys" DROP CONSTRAINT "audit_user_keys_crypto_format_known";--> statement-breakpoint
ALTER TABLE "subscribers" DROP CONSTRAINT "subscribers_crypto_format_known";--> statement-breakpoint
ALTER TABLE "hub_keys" DROP CONSTRAINT "hub_keys_crypto_format_known";--> statement-breakpoint
ALTER TABLE "hubs" DROP CONSTRAINT "hubs_crypto_format_known";--> statement-breakpoint
ALTER TABLE "platform_role_envelopes" DROP CONSTRAINT "platform_role_envelopes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "roles" DROP CONSTRAINT "roles_crypto_format_known";--> statement-breakpoint
ALTER TABLE "active_calls" DROP CONSTRAINT "active_calls_crypto_format_known";--> statement-breakpoint
ALTER TABLE "affinity_groups" DROP CONSTRAINT "affinity_groups_crypto_format_known";--> statement-breakpoint
ALTER TABLE "call_records" DROP CONSTRAINT "call_records_crypto_format_known";--> statement-breakpoint
ALTER TABLE "case_interactions" DROP CONSTRAINT "case_interactions_crypto_format_known";--> statement-breakpoint
ALTER TABLE "case_records" DROP CONSTRAINT "case_records_crypto_format_known";--> statement-breakpoint
ALTER TABLE "contact_identifiers" DROP CONSTRAINT "contact_identifiers_crypto_format_known";--> statement-breakpoint
ALTER TABLE "contact_relationships" DROP CONSTRAINT "contact_relationships_crypto_format_known";--> statement-breakpoint
ALTER TABLE "contacts" DROP CONSTRAINT "contacts_crypto_format_known";--> statement-breakpoint
ALTER TABLE "events" DROP CONSTRAINT "events_crypto_format_known";--> statement-breakpoint
ALTER TABLE "evidence" DROP CONSTRAINT "evidence_crypto_format_known";--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_crypto_format_known";--> statement-breakpoint
ALTER TABLE "firehose_connections" DROP CONSTRAINT "firehose_connections_crypto_format_known";--> statement-breakpoint
ALTER TABLE "firehose_message_buffer" DROP CONSTRAINT "firehose_message_buffer_crypto_format_known";--> statement-breakpoint
ALTER TABLE "firehose_window_keys" DROP CONSTRAINT "firehose_window_keys_crypto_format_known";--> statement-breakpoint
ALTER TABLE "hub_recovery_group_shares" DROP CONSTRAINT "hub_recovery_group_shares_crypto_format_known";--> statement-breakpoint
ALTER TABLE "hub_storage_credentials" DROP CONSTRAINT "hub_storage_credentials_crypto_format_known";--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_crypto_format_known";--> statement-breakpoint
ALTER TABLE "note_replies" DROP CONSTRAINT "note_replies_crypto_format_known";--> statement-breakpoint
ALTER TABLE "notes" DROP CONSTRAINT "notes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "provider_configs" DROP CONSTRAINT "provider_configs_crypto_format_known";--> statement-breakpoint
ALTER TABLE "puk_envelopes" DROP CONSTRAINT "puk_envelopes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "recovery_session_contributions" DROP CONSTRAINT "recovery_session_contributions_crypto_format_known";--> statement-breakpoint
ALTER TABLE "report_cases" DROP CONSTRAINT "report_cases_crypto_format_known";--> statement-breakpoint
ALTER TABLE "ring_groups" DROP CONSTRAINT "ring_groups_crypto_format_known";--> statement-breakpoint
ALTER TABLE "signal_message_queue" DROP CONSTRAINT "signal_message_queue_crypto_format_known";--> statement-breakpoint
ALTER TABLE "tags" DROP CONSTRAINT "tags_crypto_format_known";--> statement-breakpoint
ALTER TABLE "teams" DROP CONSTRAINT "teams_crypto_format_known";--> statement-breakpoint
ALTER TABLE "user_availability_blocks" DROP CONSTRAINT "user_availability_blocks_crypto_format_known";--> statement-breakpoint
ALTER TABLE "user_recovery_envelopes" DROP CONSTRAINT "user_recovery_envelopes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "user_role_envelopes" DROP CONSTRAINT "user_role_envelopes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "user_signal_contacts" DROP CONSTRAINT "user_signal_contacts_crypto_format_known";--> statement-breakpoint
ALTER TABLE "group_grants" ADD CONSTRAINT "group_grants_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "index_key_wraps" ADD CONSTRAINT "index_key_wraps_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sealed_document_headers" ADD CONSTRAINT "sealed_document_headers_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_key_generations" ADD CONSTRAINT "thread_key_generations_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "group_grants_owner_idx" ON "group_grants" USING btree ("hub_id","owner_user");--> statement-breakpoint
CREATE INDEX "sealed_document_headers_recipient_idx" ON "sealed_document_headers" USING btree ("hub_id","rid","epoch");--> statement-breakpoint
CREATE INDEX "thread_key_generations_hub_idx" ON "thread_key_generations" USING btree ("hub_id");--> statement-breakpoint
ALTER TABLE "shift_overrides" ADD CONSTRAINT "shift_overrides_crypto_format_known" CHECK ("shift_overrides"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "entity_type_templates" ADD CONSTRAINT "entity_type_templates_crypto_format_known" CHECK ("entity_type_templates"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_crypto_format_known" CHECK ("shifts"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "audit_user_keys" ADD CONSTRAINT "audit_user_keys_crypto_format_known" CHECK ("audit_user_keys"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "subscribers" ADD CONSTRAINT "subscribers_crypto_format_known" CHECK ("subscribers"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "hub_keys" ADD CONSTRAINT "hub_keys_crypto_format_known" CHECK ("hub_keys"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "hubs" ADD CONSTRAINT "hubs_crypto_format_known" CHECK ("hubs"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "platform_role_envelopes" ADD CONSTRAINT "platform_role_envelopes_crypto_format_known" CHECK ("platform_role_envelopes"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_crypto_format_known" CHECK ("roles"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "active_calls" ADD CONSTRAINT "active_calls_crypto_format_known" CHECK ("active_calls"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "affinity_groups" ADD CONSTRAINT "affinity_groups_crypto_format_known" CHECK ("affinity_groups"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "call_records" ADD CONSTRAINT "call_records_crypto_format_known" CHECK ("call_records"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "case_interactions" ADD CONSTRAINT "case_interactions_crypto_format_known" CHECK ("case_interactions"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "case_records" ADD CONSTRAINT "case_records_crypto_format_known" CHECK ("case_records"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "contact_identifiers" ADD CONSTRAINT "contact_identifiers_crypto_format_known" CHECK ("contact_identifiers"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "contact_relationships" ADD CONSTRAINT "contact_relationships_crypto_format_known" CHECK ("contact_relationships"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_crypto_format_known" CHECK ("contacts"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_crypto_format_known" CHECK ("events"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_crypto_format_known" CHECK ("evidence"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_crypto_format_known" CHECK ("files"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "firehose_connections" ADD CONSTRAINT "firehose_connections_crypto_format_known" CHECK ("firehose_connections"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "firehose_message_buffer" ADD CONSTRAINT "firehose_message_buffer_crypto_format_known" CHECK ("firehose_message_buffer"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "firehose_window_keys" ADD CONSTRAINT "firehose_window_keys_crypto_format_known" CHECK ("firehose_window_keys"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "hub_recovery_group_shares" ADD CONSTRAINT "hub_recovery_group_shares_crypto_format_known" CHECK ("hub_recovery_group_shares"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "hub_storage_credentials" ADD CONSTRAINT "hub_storage_credentials_crypto_format_known" CHECK ("hub_storage_credentials"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_crypto_format_known" CHECK ("messages"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "note_replies" ADD CONSTRAINT "note_replies_crypto_format_known" CHECK ("note_replies"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_crypto_format_known" CHECK ("notes"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "provider_configs" ADD CONSTRAINT "provider_configs_crypto_format_known" CHECK ("provider_configs"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "puk_envelopes" ADD CONSTRAINT "puk_envelopes_crypto_format_known" CHECK ("puk_envelopes"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "recovery_session_contributions" ADD CONSTRAINT "recovery_session_contributions_crypto_format_known" CHECK ("recovery_session_contributions"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "report_cases" ADD CONSTRAINT "report_cases_crypto_format_known" CHECK ("report_cases"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "ring_groups" ADD CONSTRAINT "ring_groups_crypto_format_known" CHECK ("ring_groups"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "signal_message_queue" ADD CONSTRAINT "signal_message_queue_crypto_format_known" CHECK ("signal_message_queue"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "tags" ADD CONSTRAINT "tags_crypto_format_known" CHECK ("tags"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_crypto_format_known" CHECK ("teams"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "user_availability_blocks" ADD CONSTRAINT "user_availability_blocks_crypto_format_known" CHECK ("user_availability_blocks"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "user_recovery_envelopes" ADD CONSTRAINT "user_recovery_envelopes_crypto_format_known" CHECK ("user_recovery_envelopes"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "user_role_envelopes" ADD CONSTRAINT "user_role_envelopes_crypto_format_known" CHECK ("user_role_envelopes"."crypto_format" IN (1, 2));--> statement-breakpoint
ALTER TABLE "user_signal_contacts" ADD CONSTRAINT "user_signal_contacts_crypto_format_known" CHECK ("user_signal_contacts"."crypto_format" IN (1, 2));