ALTER TABLE "report_type_definitions" ADD COLUMN "number_prefix" text;--> statement-breakpoint
ALTER TABLE "report_type_definitions" ADD COLUMN "numbering_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "report_type_definitions" ADD COLUMN "allow_file_attachments" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "report_type_definitions" ADD COLUMN "template_version" text;