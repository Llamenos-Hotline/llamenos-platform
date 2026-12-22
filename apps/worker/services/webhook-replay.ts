import { createHash } from 'crypto'
import { webhookNonces } from '../db/schema/webhook-nonces'
import { eq, lt } from 'drizzle-orm'
import { createLogger } from '../lib/logger'
import type { Database } from '../db'

const logger = createLogger('webhook-replay')

const DEFAULT_WINDOW_S = 300

/** What a claim needs: a `Database`, or the transaction the claim should commit or roll back with. */
type Claimer = Pick<Database, 'insert'>

/**
 * Claim this delivery's replay slot.
 * Returns true if this is the first delivery (proceed with processing).
 * Returns false if this is a replay (skip processing, return idempotent 200).
 *
 * Inside a transaction the slot is taken only if that transaction commits, and an
 * identical delivery claiming at the same moment waits for it: it is a replay if
 * the first one commits, and the first delivery if that one rolls back.
 */
export async function checkWebhookReplay(
  db: Claimer,
  provider: string,
  bodyText: string,
  windowSeconds: number = DEFAULT_WINDOW_S,
): Promise<boolean> {
  // ON CONFLICT, not a caught duplicate-key error: an error would abort the caller's transaction.
  const claimed = await db
    .insert(webhookNonces)
    .values({
      nonceHash: nonceHash(provider, bodyText),
      provider,
      expiresAt: new Date(Date.now() + windowSeconds * 1000),
    })
    .onConflictDoNothing()
    .returning({ nonceHash: webhookNonces.nonceHash })
  if (claimed.length > 0) return true
  logger.info('Webhook replay detected', { provider })
  return false
}

/** Has this delivery's slot already been claimed? Reads only; it claims nothing. */
export async function isWebhookReplay(
  db: Pick<Database, 'select'>,
  provider: string,
  bodyText: string,
): Promise<boolean> {
  const rows = await db
    .select({ nonceHash: webhookNonces.nonceHash })
    .from(webhookNonces)
    .where(eq(webhookNonces.nonceHash, nonceHash(provider, bodyText)))
    .limit(1)
  return rows.length > 0
}

function nonceHash(provider: string, bodyText: string): string {
  return createHash('sha256').update(`${provider}:${bodyText}`).digest('hex')
}

/**
 * Cleanup expired nonce records. Call periodically.
 */
export async function cleanupExpiredNonces(db: Database): Promise<void> {
  await db.delete(webhookNonces).where(
    lt(webhookNonces.expiresAt, new Date())
  )
}
