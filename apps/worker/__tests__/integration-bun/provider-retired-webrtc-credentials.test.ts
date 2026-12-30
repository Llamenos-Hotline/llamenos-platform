/**
 * A provider API secret saved for the retired provider-WebRTC feature does not
 * linger at rest (#3441), against real PostgreSQL, Bun-native driver.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/provider-retired-webrtc-credentials.test.ts
 *
 * Provider credentials are sealed under SERVER_KEK, which a SQL migration cannot
 * reach, so the strip runs at boot (`ProviderSetup.stripRetiredCredentials`).
 * Each case reads the stored column and decrypts it itself: a test that only
 * went through the service would pass against a service that reports a clean
 * config while the ciphertext still holds the secret.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { providerConfigs } from '../../db/schema'
import { ProviderSetup } from '../../services/provider-setup'
import { decryptCredentials, encryptCredentials, providerCredentialSeal } from '../../services/provider-setup/crypto'
import { RETIRED_PROVIDER_FIELDS } from '@protocol/schemas/settings'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const SERVER_KEK = 'cd'.repeat(32)
const setup = new ProviderSetup(db, SERVER_KEK, 'https://hotline.example')

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const SECRET = `pilot-api-secret-${suffix}`
/** These rows are platform-level (hubId null), so that is the record their credentials are sealed to. */
const PLATFORM_SEAL = providerCredentialSeal(null)

const ids: string[] = []

const KEPT = { accountSid: `AC${'0'.repeat(32)}`, authToken: `auth-${suffix}`, phoneNumber: '+15551234567' }
const RETIRED = { webrtcEnabled: true, apiKeySid: `SK${suffix}`, apiKeySecret: SECRET, twimlAppSid: `AP${suffix}` }

async function insert(label: string, credentials: string | null): Promise<string> {
  const id = `retired-webrtc-${label}-${suffix}`
  ids.push(id)
  await db.insert(providerConfigs).values({ id, hubId: null, providerType: 'twilio', credentials })
  return id
}

async function stored(id: string): Promise<string | null> {
  const [row] = await db.select({ credentials: providerConfigs.credentials }).from(providerConfigs).where(eq(providerConfigs.id, id))
  return row.credentials
}

afterAll(async () => {
  await db.delete(providerConfigs).where(inArray(providerConfigs.id, ids))
})

describe('stripRetiredCredentials', () => {
  it('removes every retired field from a sealed config and keeps the rest', async () => {
    const id = await insert('sealed', encryptCredentials({ ...KEPT, ...RETIRED }, PLATFORM_SEAL, SERVER_KEK))
    expect(decryptCredentials((await stored(id))!, PLATFORM_SEAL, SERVER_KEK).apiKeySecret).toBe(SECRET)

    expect(await setup.stripRetiredCredentials()).toBeGreaterThanOrEqual(1)

    const after = decryptCredentials((await stored(id))!, PLATFORM_SEAL, SERVER_KEK)
    for (const field of RETIRED_PROVIDER_FIELDS) expect(after).not.toHaveProperty(field)
    expect(after).toEqual(KEPT)
  })

  it('leaves the secret nowhere in the stored column, in the clear or in the old ciphertext', async () => {
    const id = await insert('column', encryptCredentials({ ...KEPT, ...RETIRED }, PLATFORM_SEAL, SERVER_KEK))
    const before = await stored(id)
    await setup.stripRetiredCredentials()
    const after = await stored(id)
    expect(after).not.toBe(before)
    expect(after).not.toContain(SECRET)
  })

  it('strips a plain-JSON config in place without sealing it', async () => {
    const id = await insert('plain', JSON.stringify({ ...KEPT, ...RETIRED }))
    await setup.stripRetiredCredentials()
    expect(JSON.parse((await stored(id))!)).toEqual(KEPT)
  })

  it('does not rewrite a config that carries none of them, and is idempotent', async () => {
    const id = await insert('clean', encryptCredentials(KEPT, PLATFORM_SEAL, SERVER_KEK))
    const before = await stored(id)
    await setup.stripRetiredCredentials()
    expect(await stored(id)).toBe(before)
    expect(await setup.stripRetiredCredentials()).toBe(0)
  })

  it('skips a row it cannot open and still strips the others', async () => {
    const unreadable = await insert('unreadable', 'not-ciphertext-and-not-json')
    const id = await insert('after-unreadable', encryptCredentials({ ...KEPT, ...RETIRED }, PLATFORM_SEAL, SERVER_KEK))
    await setup.stripRetiredCredentials()
    expect(await stored(unreadable)).toBe('not-ciphertext-and-not-json')
    expect(decryptCredentials((await stored(id))!, PLATFORM_SEAL, SERVER_KEK)).toEqual(KEPT)
  })

  it('a row with no credentials is left alone', async () => {
    const id = await insert('null', null)
    await setup.stripRetiredCredentials()
    expect(await stored(id)).toBeNull()
  })
})
