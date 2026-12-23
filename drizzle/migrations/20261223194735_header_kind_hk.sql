-- 20261223194735_header_kind_hk: the header field `rk` is renamed `hk` (header kind; #3370 item 2,
-- wire spec §2.1). The grant field `rkind` keeps its name. Every stored header is renamed: the
-- document headers table's column, its primary key and check, and the headers kept as JSON on a
-- message row and in a thread-key generation's sealed tier.
ALTER TABLE "sealed_document_headers" RENAME COLUMN "rk" TO "hk";
--> statement-breakpoint
ALTER TABLE "sealed_document_headers" RENAME CONSTRAINT "sealed_document_headers_hub_id_type_ref_doc_id_tier_rk_rid_pk" TO "sealed_document_headers_hub_id_type_ref_doc_id_tier_hk_rid_pk";
--> statement-breakpoint
ALTER TABLE "sealed_document_headers" DROP CONSTRAINT "sealed_document_headers_rk_known";
--> statement-breakpoint
ALTER TABLE "sealed_document_headers" ADD CONSTRAINT "sealed_document_headers_hk_known" CHECK ("sealed_document_headers"."hk" IN (1, 2));
--> statement-breakpoint
UPDATE "messages"
SET "headers" = (
  SELECT jsonb_agg((h - 'rk') || jsonb_build_object('hk', h -> 'rk') ORDER BY ord)
  FROM jsonb_array_elements("headers") WITH ORDINALITY AS e(h, ord)
)
WHERE EXISTS (SELECT 1 FROM jsonb_array_elements("headers") AS e(h) WHERE h ? 'rk');
--> statement-breakpoint
UPDATE "thread_key_generations"
SET "sealed" = jsonb_set("sealed", '{headers}', (
  SELECT jsonb_agg((h - 'rk') || jsonb_build_object('hk', h -> 'rk') ORDER BY ord)
  FROM jsonb_array_elements("sealed" -> 'headers') WITH ORDINALITY AS e(h, ord)
))
WHERE EXISTS (SELECT 1 FROM jsonb_array_elements("sealed" -> 'headers') AS e(h) WHERE h ? 'rk');
