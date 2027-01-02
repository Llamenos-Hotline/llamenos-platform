/**
 * The timeline of a case made from a report satisfies the interaction contract — real
 * PostgreSQL, the real records router behind the real `hubContext`.
 *
 * MUST run under `bun test`, NOT vitest (`users.hub_roles` is `bun-jsonb`):
 *   bun test apps/worker/__tests__/integration-bun/report-conversion-timeline.test.ts
 *
 * Why this exists (#4324): `convert-from-report` wrote a timeline entry of type
 * `report_conversion`, which the contract's enum did not list. The generated clients decode
 * the type into an enum, so one such entry failed the whole list: iOS showed the case's
 * timeline as empty. The list also answered the row as it came, so a column the entry does
 * not use left the server as `null`, which the contract does not allow either.
 *
 * Requires postgres at DATABASE_URL with migrations applied
 * (`bun scripts/worktree-db.ts use-isolated`) and the Rust crypto library.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { caseInteractions, caseRecords, conversations, devices, hubs, reportCases, users } from '../../db/schema'
import { AuditService } from '../../services/audit'
import { CasesService } from '../../services/cases'
import { IdentityService } from '../../services/identity'
import { ServiceError } from '../../services/service-error'
import { createSettingsDomain } from '../../services/settings-domain'
import { hubContext } from '../../middleware/hub'
import recordsRoutes from '../../routes/records'
import type { AppEnv } from '../../types'
import { DEFAULT_ROLES, resolvePermissions, type Role } from '@shared/permissions'
import { caseInteractionSchema, interactionListResponseSchema } from '@protocol/schemas/interactions'
import { caseSeal } from '@llamenos/crypto/ffi'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const identity = new IdentityService(db)
const settings = createSettingsDomain(db)
const audit = new AuditService(db)
const cases = new CasesService(db, {} as never)
const services = { identity, cases, audit, ...settings }

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdHubs.length > 0) {
    const rows = await db.select({ id: caseRecords.id }).from(caseRecords).where(inArray(caseRecords.hubId, createdHubs))
    const ids = rows.map(r => r.id)
    if (ids.length > 0) {
      await db.delete(caseInteractions).where(inArray(caseInteractions.caseId, ids))
      await db.delete(reportCases).where(inArray(reportCases.caseId, ids))
    }
    await db.delete(caseRecords).where(inArray(caseRecords.hubId, createdHubs))
    await db.delete(conversations).where(inArray(conversations.hubId, createdHubs))
    await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  }
  if (createdUsers.length > 0) await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

/** A hub, its admin with a device, one case type and one report, behind the records router. */
async function setup() {
  const deviceKey = bytesToHex(x25519.getPublicKey(x25519.utils.randomSecretKey()))
  const pubkey = bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
  await db.insert(users).values({ pubkey, hubRoles: [], roles: [] })
  createdUsers.push(pubkey)
  await db.insert(devices).values({ pubkey, platform: 'desktop', x25519Pubkey: deviceKey })
  const hubId = `hub-timeline-${suite}-${pubkey.slice(0, 8)}`
  await settings.hubs.createHubWithoutChain(
    {
      id: hubId, name: 'timeline', slug: hubId, status: 'active', timezone: 'UTC', createdBy: pubkey,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    },
    { pubkey, roleIds: ['role-hub-admin'] },
  )
  createdHubs.push(hubId)
  const entityTypeId = (await settings.entitySchema.createEntityType({
    hubId, name: 'timeline_case', label: 'Case', labelPlural: 'Cases', category: 'case',
    statuses: [{ value: 'open', label: 'Open', order: 0 }], defaultStatus: 'open', closedStatuses: [],
    fields: [], numberingEnabled: false,
  })).id
  const [report] = await db.insert(conversations).values({
    hubId, channelType: 'web', contactIdentifierHash: 'f1'.repeat(32), metadata: { type: 'report' },
  }).returning()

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
  hubScoped.route('/records', recordsRoutes)
  app.route('/api/hubs/:hubId', hubScoped)

  const env = { ENVIRONMENT: 'test', HMAC_SECRET: 'f'.repeat(64) }
  const post = (path: string, body: unknown) => app.request(
    `/api/hubs/${hubId}/records${path}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    env,
  )
  const get = (path: string) => app.request(`/api/hubs/${hubId}/records${path}`, undefined, env)

  const summary = caseSeal('summary', JSON.stringify({ title: 'From a report' }), [deviceKey])
  const converted = await post('/convert-from-report', {
    reportId: report.id,
    entityTypeId,
    encryptedSummary: summary.encryptedContent,
    summaryEnvelopes: summary.readerEnvelopes,
  })
  expect(converted.status).toBe(201)
  const { recordId } = await converted.json() as { recordId: string }

  return { recordId, reportId: report.id, deviceKey, post, get }
}

describe('the timeline of a case made from a report', () => {
  it('lists the conversion, in the declared shape', async () => {
    const { recordId, reportId, get } = await setup()

    const listed = await get(`/${recordId}/interactions`)
    expect(listed.status).toBe(200)
    const body = await listed.json()

    expect(interactionListResponseSchema.safeParse(body).error?.issues ?? []).toEqual([])
    const timeline = interactionListResponseSchema.parse(body)
    expect(timeline.interactions.map(i => [i.interactionType, i.sourceId])).toEqual([['report_conversion', reportId]])
  })

  it('stays in the declared shape with a comment beside it', async () => {
    const { recordId, deviceKey, post, get } = await setup()

    const comment = caseSeal('comment', JSON.stringify({ text: 'noted' }), [deviceKey])
    const created = await post(`/${recordId}/interactions`, {
      interactionType: 'comment',
      interactionTypeHash: 'comment',
      encryptedContent: comment.encryptedContent,
      contentEnvelopes: comment.readerEnvelopes,
    })
    expect(created.status).toBe(201)
    expect(caseInteractionSchema.safeParse(await created.json()).error?.issues ?? []).toEqual([])

    const listed = await get(`/${recordId}/interactions`)
    const body = await listed.json()
    expect(interactionListResponseSchema.safeParse(body).error?.issues ?? []).toEqual([])
    expect(interactionListResponseSchema.parse(body).interactions.map(i => i.interactionType))
      .toEqual(['report_conversion', 'comment'])
  })

  it('lets no client write a conversion entry: only converting a report does', async () => {
    const { recordId, reportId, post, get } = await setup()

    const forged = await post(`/${recordId}/interactions`, {
      interactionType: 'report_conversion',
      sourceId: reportId,
      interactionTypeHash: 'report_conversion',
    })
    expect(forged.status).toBe(400)

    const listed = interactionListResponseSchema.safeParse(await (await get(`/${recordId}/interactions`)).json())
    expect(listed.data?.total).toBe(1)
  })

  it('cannot hold a type the contract does not list', async () => {
    const { recordId } = await setup()

    const write = db.insert(caseInteractions).values({
      caseId: recordId,
      interactionType: 'not_in_the_contract' as never,
      authorPubkey: 'a1'.repeat(32),
      interactionTypeHash: 'h',
    })
    await expect(write.then(() => 'written', (err: unknown) => String((err as { cause?: unknown }).cause ?? err)))
      .resolves.toContain('case_interactions_interaction_type_check')
  })
})
