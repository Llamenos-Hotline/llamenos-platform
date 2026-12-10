-- #2961 x #2191: bans and ban_reentries gained crypto_format in the sealed-ban-reason migration
-- with a CHECK admitting only format 1, written without knowledge of format 2. Every sealed
-- table's CHECK admits the known formats (packages/protocol/crypto-formats.json), so these two
-- widen to (1, 2). The column default stays 1: a ban reason is sealed by `crate::ban_reason`,
-- which is not ported to format 2.
ALTER TABLE "ban_reentries" DROP CONSTRAINT "ban_reentries_crypto_format_known";--> statement-breakpoint
ALTER TABLE "bans" DROP CONSTRAINT "bans_crypto_format_known";--> statement-breakpoint
-- migration-safety: constrain column public.ban_reentries.crypto_format because the new CHECK admits (1, 2), a superset of the (1) it replaces: every row the previous release writes passes it
ALTER TABLE "ban_reentries" ADD CONSTRAINT "ban_reentries_crypto_format_known" CHECK ("ban_reentries"."crypto_format" IN (1, 2));--> statement-breakpoint
-- migration-safety: constrain column public.bans.crypto_format because the new CHECK admits (1, 2), a superset of the (1) it replaces: every row the previous release writes passes it
ALTER TABLE "bans" ADD CONSTRAINT "bans_crypto_format_known" CHECK ("bans"."crypto_format" IN (1, 2));
