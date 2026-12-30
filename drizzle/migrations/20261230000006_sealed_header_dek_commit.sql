-- migration-safety: reset because #3068: every sealed tier blob now carries a commitment to its DEK, so no stored format-2 blob opens
-- 20261230000006_sealed_header_dek_commit: a document's headers name its blob's commitment
-- (#3674, wire spec §2.6). The server serves it with each re-wrap work item, so the device's
-- crate refuses a header that wraps another key before it is posted.
--
-- A reset release (#3068, docs/runbooks/migrations.md "Reset releases"): a blob written before
-- this change is 32 bytes short of the new layout, which no client opens. The deploy resets the
-- database rather than migrating it.
ALTER TABLE "sealed_document_headers" ADD COLUMN "dek_commit" text NOT NULL;
