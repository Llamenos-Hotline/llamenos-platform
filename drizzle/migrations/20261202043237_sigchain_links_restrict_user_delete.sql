-- migration-safety: reset because #3068: a user's sigchain is never deleted, so sigchain_links.user_pubkey stops cascading from users (#3278)
ALTER TABLE "sigchain_links" DROP CONSTRAINT "sigchain_links_user_pubkey_users_pubkey_fk";
--> statement-breakpoint
ALTER TABLE "sigchain_links" ADD CONSTRAINT "sigchain_links_user_pubkey_users_pubkey_fk" FOREIGN KEY ("user_pubkey") REFERENCES "public"."users"("pubkey") ON DELETE restrict ON UPDATE no action;