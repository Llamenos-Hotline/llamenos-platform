ALTER TABLE "users" ADD COLUMN "webauthn_user_handle" text;--> statement-breakpoint
-- A passkey registered before this column carries the old user handle and can
-- no longer sign in (#3946). Sign-in requires its owner's stored handle, so a
-- credential whose owner has none is deleted: on upgrade, that is every one.
DELETE FROM "webauthn_credentials" WHERE "pubkey" IN (SELECT "pubkey" FROM "users" WHERE "webauthn_user_handle" IS NULL);
-- `webauthn_challenges.allowed_cred_ids` is no longer declared or used. It is not
-- dropped here: the release being replaced still writes and reads it
-- (docs/runbooks/migrations.md, "forget"). A later release drops it.
