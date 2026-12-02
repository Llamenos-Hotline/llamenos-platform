-- migration-safety: reset because #3068: the escrow key is read from the hub chain only, so hubs.escrow_pubkey is dropped
ALTER TABLE "hubs" DROP COLUMN "escrow_pubkey";