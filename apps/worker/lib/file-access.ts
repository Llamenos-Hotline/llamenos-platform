import type { Context } from 'hono'
import type { AppEnv } from '../types'
import { checkPermission } from '../middleware/permission-guard'

/**
 * Every key an envelope addressed to the caller can carry: their identity key
 * (a client may address its own envelope by it) and each X25519 key their
 * devices registered — what every other writer seals to, since an Ed25519
 * identity key is never an HPKE recipient (#1021). Matching the identity key
 * alone left every recipient but the uploader unable to find their envelope.
 */
export async function callerAddresses(c: Context<AppEnv>): Promise<Set<string>> {
  const pubkey = c.get('pubkey')
  const devices = await c.get('services').identity.getHpkeRecipients(pubkey)
  return new Set<string>([pubkey, ...devices])
}

/**
 * The part of a file's per-recipient lists (key envelopes, encrypted metadata)
 * the caller may see: all of it with `files:download-all`, otherwise only the
 * entries addressed to them. One rule for every route that returns a file's
 * envelopes or metadata, so no route can hand a recipient another's.
 */
export async function visibleToCaller<T extends { pubkey: string }>(
  c: Context<AppEnv>,
  entries: readonly T[] | null | undefined,
): Promise<T[]> {
  const all = entries ?? []
  if (checkPermission(c.get('permissions'), 'files:download-all')) return [...all]
  const mine = await callerAddresses(c)
  return all.filter((e) => mine.has(e.pubkey))
}

/**
 * `file` with its per-recipient lists cut down to what the caller may see
 * (see `visibleToCaller`) — for a route that returns whole file rows.
 */
export async function forCaller<
  F extends {
    recipientEnvelopes: unknown
    encryptedMetadata: unknown
  },
>(c: Context<AppEnv>, file: F): Promise<F> {
  const [recipientEnvelopes, encryptedMetadata] = await Promise.all([
    visibleToCaller(c, file.recipientEnvelopes as Array<{ pubkey: string }>),
    visibleToCaller(c, file.encryptedMetadata as Array<{ pubkey: string }>),
  ])
  return { ...file, recipientEnvelopes, encryptedMetadata }
}
