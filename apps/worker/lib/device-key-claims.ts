/**
 * Device key claims (#2496; spec 2026-11-25-v2-device-linking-and-recovery §6,
 * L5): a device public key belongs to ONE user, across all users.
 *
 * Every write that names a device key — a sigchain link (services/crypto-keys.ts)
 * or a device registration (services/identity.ts registerDevice) — claims it in
 * `device_key_claims` inside its own transaction. A key another user already
 * holds refuses the write. No native FFI here, so identity.ts can import it
 * statically.
 */
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { deviceKeyClaims, sigchainLinks, users } from '../db/schema'

type Tx = Parameters<Database['transaction']>[0] extends (tx: infer T, ...rest: never[]) => unknown ? T : never

/** A device public key a link or registration names, and what kind it is. */
export interface DeviceKeyClaim {
  key: string
  kind: 'signing' | 'encryption'
}

/**
 * A write named a device key it may not claim: one another user already holds
 * (#2496), or one whose device was revoked (#3945). Both get this one message,
 * which names neither the other user nor the key: a refusal must not tell the
 * caller whose key it tried to register (user identity protection), nor
 * whether a key it holds was revoked.
 */
export class DeviceKeyReusedError extends Error {
  readonly status = 409 as const
  constructor() {
    super('device key is held by another user or by a revoked device (#2496, #3945)')
    this.name = 'DeviceKeyReusedError'
  }
}

const HEX_KEY = /^[0-9a-f]+$/i

/**
 * Every device key a sigchain link names: its signer and the payload's
 * `devicePubkey` (signing), `deviceEncryptionPubkey` (X25519) and
 * `encryptionPubkey` (X-Wing). Mirrors the keys packages/crypto
 * `verify_sigchain` records in `namedKeys`, so the server's uniqueness and the
 * clients' cross-chain refusal cover the same keys.
 */
export function deviceKeysNamedBy(link: { signerPubkey?: string; payload: unknown }): DeviceKeyClaim[] {
  const payload = (link.payload ?? {}) as Record<string, unknown>
  const named: DeviceKeyClaim[] = []
  const add = (value: unknown, kind: DeviceKeyClaim['kind']) => {
    if (typeof value === 'string' && value !== '' && HEX_KEY.test(value)) named.push({ key: value.toLowerCase(), kind })
  }
  add(link.signerPubkey, 'signing')
  add(payload.devicePubkey, 'signing')
  add(payload.deviceEncryptionPubkey, 'encryption')
  add(payload.encryptionPubkey, 'encryption')
  return named
}

/**
 * Claim `keys` for `userPubkey`, inside the caller's transaction. A key already
 * claimed by ANOTHER user throws `DeviceKeyReusedError` and the caller's
 * transaction rolls back. Re-claiming a key the same user already holds is a
 * no-op. Claims are permanent (see `deviceKeyClaims`).
 *
 * Another user's identity key (`users.pubkey`) is refused too, even before that
 * user's first device has claimed it: a user row exists from invite or admin
 * creation on, so a member who has seen it could otherwise claim it first and
 * lock its owner out of their own genesis.
 *
 * A revoked device's key (#3945) is refused too, for any user: revocation is
 * permanent, so a registration or a sigchain `device_add` /
 * `recovery-device-add` cannot put that device back, and a revoked device
 * cannot sign a link. The one exception is `removing`: the keys of the device a
 * `device_remove` link takes off the chain, which may be revoked already (the
 * server revokes a device with or without a signed link).
 *
 * A user's claims are written under a lock on their `users` row, taken first.
 * The two claimants order their locks the same way through it: a device
 * registration holds the row FOR UPDATE before claiming, and a sigchain append
 * needs the row (its `sigchain_links` foreign key) after claiming. A claim
 * written before the row lock let the append hold an uncommitted claim while
 * waiting on the registration's row, and the registration wait on that claim —
 * a deadlock Postgres broke by failing one of them (#3133).
 */
export async function claimDeviceKeys(
  tx: Tx,
  userPubkey: string,
  keys: readonly DeviceKeyClaim[],
  removing: readonly string[] = [],
): Promise<void> {
  if (keys.length === 0) return
  await tx.select({ pubkey: users.pubkey }).from(users).where(eq(users.pubkey, userPubkey)).for('key share')
  const unique = [...new Map(keys.map(k => [k.key.toLowerCase(), { key: k.key.toLowerCase(), kind: k.kind }])).values()]
  const removed = new Set(removing.map(k => k.toLowerCase()))
  const revoked = await revokedDeviceKeysAmong(tx, unique.map(k => k.key).filter(k => !removed.has(k)))
  if (revoked.length > 0) throw new DeviceKeyReusedError()
  const identities = await tx
    .select({ pubkey: users.pubkey })
    .from(users)
    .where(inArray(users.pubkey, unique.map(k => k.key)))
  if (identities.some(u => u.pubkey !== userPubkey)) throw new DeviceKeyReusedError()
  await tx
    .insert(deviceKeyClaims)
    .values(unique.map(k => ({ key: k.key, userPubkey, kind: k.kind })))
    .onConflictDoNothing({ target: deviceKeyClaims.key })
  const held = await tx
    .select({ userPubkey: deviceKeyClaims.userPubkey })
    .from(deviceKeyClaims)
    .where(inArray(deviceKeyClaims.key, unique.map(k => k.key)))
  if (held.some(h => h.userPubkey !== userPubkey)) throw new DeviceKeyReusedError()
}

/**
 * Mark a revoked device's keys revoked (#3945), inside the revoking
 * transaction. The device row is deleted; the claim is what outlives it, so it
 * is what every later authentication and registration consults. A key with no
 * claim yet (a device registered before claims existed) is claimed revoked; a
 * key another user holds is left alone, and revoking twice keeps the first time.
 */
export async function revokeDeviceKeys(
  tx: Tx,
  userPubkey: string,
  keys: readonly DeviceKeyClaim[],
): Promise<void> {
  if (keys.length === 0) return
  const unique = [...new Map(keys.map(k => [k.key.toLowerCase(), { key: k.key.toLowerCase(), kind: k.kind }])).values()]
  await tx
    .insert(deviceKeyClaims)
    .values(unique.map(k => ({ key: k.key, userPubkey, kind: k.kind, revokedAt: sql`now()` })))
    .onConflictDoUpdate({
      target: deviceKeyClaims.key,
      set: { revokedAt: sql`coalesce(${deviceKeyClaims.revokedAt}, now())` },
      setWhere: eq(deviceKeyClaims.userPubkey, userPubkey),
    })
}

/** The keys among `keys` whose device was revoked (#3945), lowercased. */
export async function revokedDeviceKeysAmong(db: Database | Tx, keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return []
  const rows = await db
    .select({ key: deviceKeyClaims.key })
    .from(deviceKeyClaims)
    .where(and(inArray(deviceKeyClaims.key, keys.map(k => k.toLowerCase())), isNotNull(deviceKeyClaims.revokedAt)))
  return rows.map(r => r.key)
}

/** The sigchain link types that put a device on a user's chain. */
export const DEVICE_ADDING_LINKS: ReadonlySet<string> = new Set(['genesis', 'device_add', 'recovery-device-add'])

/** Whether `payload` names the device whose Ed25519 key is `devicePubkey`, in either hex case. */
export function namesDevice(payload: unknown, devicePubkey: string): boolean {
  const named = (payload as { devicePubkey?: unknown } | null)?.devicePubkey
  return typeof named === 'string' && named.toLowerCase() === devicePubkey.toLowerCase()
}

/**
 * The devices a user's sigchain currently authorises, as Ed25519 key → the
 * X25519 key the chain names for it (genesis / device_add
 * `deviceEncryptionPubkey`), or `null` for a user with no chain yet. Mirrors the
 * device-set walk of packages/crypto `verify_sigchain` (device_remove removes by
 * key). Used to bind a device registration to the chain (#2496): once a user
 * has a chain, a registration may name only a device the chain authorises, with
 * the X25519 key the chain gives it.
 */
export async function chainDeviceEncryptionKeys(
  tx: Tx,
  userPubkey: string,
): Promise<Map<string, string | undefined> | null> {
  const rows = await tx
    .select({ linkType: sigchainLinks.linkType, payload: sigchainLinks.payload })
    .from(sigchainLinks)
    .where(eq(sigchainLinks.userPubkey, userPubkey))
    .orderBy(asc(sigchainLinks.seqNo))
  if (rows.length === 0) return null
  const devices = new Map<string, string | undefined>()
  for (const row of rows) {
    const p = (row.payload ?? {}) as { devicePubkey?: unknown; deviceEncryptionPubkey?: unknown }
    const device = typeof p.devicePubkey === 'string' ? p.devicePubkey.toLowerCase() : undefined
    const x25519 = typeof p.deviceEncryptionPubkey === 'string' ? p.deviceEncryptionPubkey.toLowerCase() : undefined
    if (!device) continue
    if (DEVICE_ADDING_LINKS.has(row.linkType)) {
      devices.set(device, x25519)
    } else if (row.linkType === 'device_remove') {
      devices.delete(device)
    }
  }
  return devices
}

/** A registration names a device or key its user's sigchain does not authorise. */
export class DeviceNotInChainError extends Error {
  readonly status = 409 as const
  constructor(detail: string) {
    super(`device registration does not match the user's sigchain (#2496): ${detail}`)
    this.name = 'DeviceNotInChainError'
  }
}
