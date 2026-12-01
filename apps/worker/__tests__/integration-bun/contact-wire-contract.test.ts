/**
 * A contact's PII tier survives the round trip through the directory routes (#3109) —
 * real PostgreSQL, Bun-native driver, the real contacts router behind the real `hubContext`.
 *
 * MUST run under `bun test`, NOT vitest (`users.hub_roles` is `bun-jsonb`):
 *   bun test apps/worker/__tests__/integration-bun/contact-wire-contract.test.ts
 *
 * Why this exists: the routes returned the Drizzle row as it came, so the PII column left the
 * server as `encryptedPii` while `contactSchema` and the create/update bodies declare
 * `encryptedPII`. A contact was written as `encryptedPII` and read back as `encryptedPii`; the
 * generated clients decoded the field as absent and no client could open a PII tier. Nothing
 * noticed because no test read a PII tier BACK through the API. This one writes it through
 * POST, reads it through every route that answers a contact, and opens it with the admin's key.
 *
 * Requires postgres at DATABASE_URL with migrations applied and the Rust crypto library.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { contacts, devices, hubs, users } from '../../db/schema'
import { AuditService } from '../../services/audit'
import { ContactsService } from '../../services/contacts'
import { IdentityService } from '../../services/identity'
import { ServiceError } from '../../services/service-error'
import { createSettingsDomain } from '../../services/settings-domain'
import { hubContext } from '../../middleware/hub'
import contactsRoutes from '../../routes/contacts-v2'
import type { AppEnv } from '../../types'
import { DEFAULT_ROLES, resolvePermissions, type Role } from '@shared/permissions'
import { contactSchema, contactListResponseSchema } from '@protocol/schemas/contacts-v2'
import { caseOpen, caseSeal } from '@llamenos/crypto/ffi'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const identity = new IdentityService(db)
const settings = createSettingsDomain(db)
const audit = new AuditService(db)
const services = { identity, contacts: new ContactsService(db), ...settings, audit }

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const createdUsers: string[] = []
const createdHubs: string[] = []

/** Columns of the `contacts` row that are not part of the contract and must never be answered. */
const ROW_ONLY_COLUMNS = ['encryptedPii', 'deletedAt', 'mergedIntoId', 'needsReencryption', 'cryptoFormat']

afterAll(async () => {
  if (createdHubs.length > 0) {
    await db.delete(contacts).where(inArray(contacts.hubId, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

async function setup() {
  const secret = x25519.utils.randomSecretKey()
  const deviceKey = bytesToHex(x25519.getPublicKey(secret))
  const pubkey = bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
  await db.insert(users).values({ pubkey, displayName: 'wire-admin', hubRoles: [], roles: [] })
  createdUsers.push(pubkey)
  await db.insert(devices).values({ pubkey, platform: 'desktop', x25519Pubkey: deviceKey })
  const hubId = `hub-wire-${suite}-${pubkey.slice(0, 8)}`
  await settings.hubs.createHubWithoutChain(
    {
      id: hubId, name: 'wire', slug: hubId, status: 'active', timezone: 'UTC', createdBy: pubkey,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    },
    { pubkey, roleIds: ['role-hub-admin'] },
  )
  createdHubs.push(hubId)
  const hubRoles = [{ hubId, roleIds: ['role-hub-admin'] }]

  const allRoles = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' })) as unknown as Role[]
  const app = new Hono<AppEnv>()
  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ error: err.message }, err.status as 400 | 403 | 404 | 409)
    throw err
  })
  app.use('*', async (c, next) => {
    c.set('pubkey', pubkey)
    c.set('user', { pubkey, active: true, roles: [], hubRoles } as unknown as AppEnv['Variables']['user'])
    c.set('allRoles', allRoles)
    c.set('permissions', resolvePermissions([], allRoles))
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    await next()
  })
  const hubScoped = new Hono<AppEnv>()
  hubScoped.use('*', hubContext)
  hubScoped.route('/directory', contactsRoutes)
  app.route('/api/hubs/:hubId', hubScoped)

  const env = { ENVIRONMENT: 'test', HMAC_SECRET: 'f'.repeat(64) }
  const request = (path: string, init?: RequestInit) => app.request(`/api/hubs/${hubId}/directory${path}`, init, env)
  return { hubId, secret, deviceKey, request }
}

describe('a contact written with a PII tier reads back with it, in the declared shape', () => {
  it('POST, GET /:id, GET /, lookup and search all answer `encryptedPII` and no column outside the contract', async () => {
    const { hubId, secret, deviceKey, request } = await setup()

    const summary = caseSeal('summary', JSON.stringify({ displayName: 'W. C.' }), [deviceKey])
    const pii = caseSeal('fields', JSON.stringify({ legalName: 'Wire Contract' }), [deviceKey])
    const identifierHash = `ih-${suite}`
    const body = {
      hubId,
      identifierHashes: [identifierHash],
      trigramTokens: [`tri${suite}`],
      encryptedSummary: summary.encryptedContent,
      summaryEnvelopes: summary.readerEnvelopes,
      encryptedPII: pii.encryptedContent,
      piiEnvelopes: pii.readerEnvelopes,
    }
    const created = await request('', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect(created.status).toBe(201)
    const createdJson = await created.json() as Record<string, unknown>
    const id = createdJson.id as string

    const answers: Record<string, unknown>[] = [createdJson]
    const got = await request(`/${id}`)
    expect(got.status).toBe(200)
    answers.push(await got.json() as Record<string, unknown>)

    const listed = await request('')
    expect(listed.status).toBe(200)
    const listJson = contactListResponseSchema.parse(await listed.json())
    expect(listJson.contacts).toHaveLength(1)
    answers.push(listJson.contacts[0] as unknown as Record<string, unknown>)
    // The raw list body, not the parsed one: parse() strips the keys this test is looking for.
    const rawList = (await (await request('')).json()) as { contacts: Record<string, unknown>[] }
    answers.push(rawList.contacts[0])

    const looked = await request(`/lookup/${identifierHash}`)
    expect(looked.status).toBe(200)
    answers.push(((await looked.json()) as { contact: Record<string, unknown> }).contact)

    const searched = await request(`/search?tokens=tri${suite}`)
    expect(searched.status).toBe(200)
    answers.push(((await searched.json()) as { contacts: Record<string, unknown>[] }).contacts[0])

    for (const answer of answers) {
      // The PII tier is there, under the contract's spelling, and opens for the admin.
      expect(answer.encryptedPII).toBe(pii.encryptedContent)
      expect(answer.piiEnvelopes).toEqual(pii.readerEnvelopes)
      expect(JSON.parse(caseOpen('fields', secret, { encryptedContent: answer.encryptedPII as string, readerEnvelopes: answer.piiEnvelopes as typeof pii.readerEnvelopes }))).toEqual({ legalName: 'Wire Contract' })
      // The wire shape is exactly the declared one: nothing the contract does not name.
      for (const column of ROW_ONLY_COLUMNS) expect(answer).not.toHaveProperty(column)
      const parsed = contactSchema.strict().safeParse(answer)
      expect(parsed.error?.issues ?? []).toEqual([])
    }
  })

  it('a contact with no PII tier omits it rather than answering null', async () => {
    const { hubId, deviceKey, request } = await setup()
    const summary = caseSeal('summary', JSON.stringify({ displayName: 'No PII' }), [deviceKey])
    const created = await request('', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hubId, encryptedSummary: summary.encryptedContent, summaryEnvelopes: summary.readerEnvelopes }),
    })
    expect(created.status).toBe(201)
    const json = await created.json() as Record<string, unknown>
    expect(json).not.toHaveProperty('encryptedPII')
    expect(json).not.toHaveProperty('piiEnvelopes')
    expect(contactSchema.strict().safeParse(json).error?.issues ?? []).toEqual([])
  })
})
