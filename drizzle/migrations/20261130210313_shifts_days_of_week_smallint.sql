-- shifts.days (integer[]) -> shifts.days_of_week (smallint[]) (#3225).
--
-- Bun 1.3.5 throws ERR_POSTGRES_INVALID_BINARY_DATA decoding an EMPTY int4[] in a
-- parameterised result, and shifts.days defaulted to exactly that: a shift with
-- no days made INSERT ... RETURNING and every read of it by id throw. smallint[]
-- decodes. An in-place retype is refused by the migration gate (the previous
-- release still reads `days`), so this is the expand step: add the narrowed
-- column and backfill it. The drizzle schema stops declaring `days` in the same
-- release (the "forget" step); the column stays in the database, NOT NULL with a
-- default, so this release's INSERTs, which omit it, succeed. Dropping it is the
-- contract step, one release later.
ALTER TABLE "shifts" ADD COLUMN "days_of_week" smallint[] DEFAULT '{}'::smallint[] NOT NULL;--> statement-breakpoint
UPDATE "shifts" SET "days_of_week" = "days"::smallint[] WHERE cardinality("days") > 0;
