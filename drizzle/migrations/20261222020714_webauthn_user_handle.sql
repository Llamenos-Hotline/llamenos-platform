-- migration-safety: reset because #3068: passkeys move to a random stored user handle and webauthn_challenges loses allowed_cred_ids (#3946)
-- Passkeys registered under the old handle no longer sign in, so none are carried over.
ALTER TABLE "users" ADD COLUMN "webauthn_user_handle" text;--> statement-breakpoint
ALTER TABLE "webauthn_challenges" DROP COLUMN "allowed_cred_ids";