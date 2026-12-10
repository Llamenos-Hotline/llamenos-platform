-- #2961 x #2181: users, devices and invite_codes gained crypto_format in #3443 with a CHECK
-- admitting only format 1, written without knowledge of format 2. Every sealed table's CHECK
-- admits the known formats (packages/protocol/crypto-formats.json), so these three widen to
-- (1, 2). The column default stays 1: their writers are SERVER_KEK seals, not ported to format 2.
ALTER TABLE "devices" DROP CONSTRAINT "devices_crypto_format_known";--> statement-breakpoint
ALTER TABLE "invite_codes" DROP CONSTRAINT "invite_codes_crypto_format_known";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_crypto_format_known";--> statement-breakpoint
-- migration-safety: constrain column public.devices.crypto_format because the new CHECK admits (1, 2), a superset of the (1) it replaces: every row the previous release writes passes it
ALTER TABLE "devices" ADD CONSTRAINT "devices_crypto_format_known" CHECK ("devices"."crypto_format" IN (1, 2));--> statement-breakpoint
-- migration-safety: constrain column public.invite_codes.crypto_format because the new CHECK admits (1, 2), a superset of the (1) it replaces: every row the previous release writes passes it
ALTER TABLE "invite_codes" ADD CONSTRAINT "invite_codes_crypto_format_known" CHECK ("invite_codes"."crypto_format" IN (1, 2));--> statement-breakpoint
-- migration-safety: constrain column public.users.crypto_format because the new CHECK admits (1, 2), a superset of the (1) it replaces: every row the previous release writes passes it
ALTER TABLE "users" ADD CONSTRAINT "users_crypto_format_known" CHECK ("users"."crypto_format" IN (1, 2));
