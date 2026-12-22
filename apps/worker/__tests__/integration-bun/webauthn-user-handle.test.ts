/**
 * The WebAuthn user handle a member's passkeys are filed under: random, and the
 * same for one member for as long as their account exists (#3946).
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { users } from '../../db/schema'
import { IdentityService } from '../../services/identity'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const identity = new IdentityService(db, undefined, bytesToHex(randomBytes(32)))
const created: string[] = []

afterAll(async () => {
  if (created.length > 0) await db.delete(users).where(inArray(users.pubkey, created))
})

async function makeUser(): Promise<string> {
  const pubkey = bytesToHex(randomBytes(32))
  await db.insert(users).values({ pubkey })
  created.push(pubkey)
  return pubkey
}

describe('WebAuthn user handle', () => {
  it('is absent until a member first asks to register', async () => {
    expect(await identity.getWebAuthnUserHandle(await makeUser())).toBeNull()
  })

  it('is one 32-byte value per member, even when first asked for concurrently', async () => {
    const [member, other] = [await makeUser(), await makeUser()]

    const asked = await Promise.all(Array.from({ length: 8 }, () => identity.getOrCreateWebAuthnUserHandle(member)))
    const [handle] = asked

    expect(new Set(asked).size).toBe(1)
    expect(Buffer.from(handle, 'base64url')).toHaveLength(32)
    expect(await identity.getOrCreateWebAuthnUserHandle(member)).toBe(handle)
    expect(await identity.getWebAuthnUserHandle(member)).toBe(handle)
    expect(await identity.getOrCreateWebAuthnUserHandle(other)).not.toBe(handle)
  })

  it('is refused for a pubkey with no account', async () => {
    await expect(identity.getOrCreateWebAuthnUserHandle(bytesToHex(randomBytes(32)))).rejects.toThrow('User not found')
  })
})
