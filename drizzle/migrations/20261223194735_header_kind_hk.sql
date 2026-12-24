-- migration-safety: reset because #3068: hub chains whose group_epoch reasons do not match the cause the chain derives no longer verify (#3725), and every stored header's field rk is renamed hk
-- 20261223194735_header_kind_hk: the header field `rk` is renamed `hk` (header kind; #3370 item 2,
-- wire spec §2.1). The grant field `rkind` keeps its name. Every stored header is renamed: the
-- document headers table's column, its primary key and check, and the headers kept as JSON on a
-- message row and in a thread-key generation's sealed tier.
--
-- A reset release (#3068, docs/runbooks/migrations.md "Reset releases"): this PR's verifier
-- refuses a hub chain whose `group_epoch` signs a reason other than the cause the chain derives,
-- and clients before it signed `removal` for a first-member rotation and `schedule` with no
-- rotation policy. Every stage-2 hub's chain written before it stops verifying, so the deploy
-- resets the database rather than migrating it. The rename itself is not expand/contract for the
-- same reason: the previous release's rows do not survive the deploy.
--
-- The primary key is dropped and re-made over `hk`, as the check is below, rather than renamed in
-- place: a catch-up replay (scripts/run-migrations.ts) of a renamed constraint finds its old name
-- gone and fails, while a replayed drop is guarded and a replayed add is a tolerated collision.
ALTER TABLE "sealed_document_headers" RENAME COLUMN "rk" TO "hk";
--> statement-breakpoint
ALTER TABLE "sealed_document_headers" DROP CONSTRAINT "sealed_document_headers_hub_id_type_ref_doc_id_tier_rk_rid_pk";
--> statement-breakpoint
ALTER TABLE "sealed_document_headers" ADD CONSTRAINT "sealed_document_headers_hub_id_type_ref_doc_id_tier_hk_rid_pk" PRIMARY KEY("hub_id","type_ref","doc_id","tier","hk","rid");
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
