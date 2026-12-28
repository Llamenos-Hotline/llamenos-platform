/**
 * One rule decides who may see a conversation, on every way in (#3726) — real
 * router, real ConversationsService, real PostgreSQL, Bun-native driver.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/conversation-read-access.test.ts
 *
 * The defect: `GET /conversations/:id` let ANY hub member read the metadata of
 * ANY waiting conversation — including a waiting report — without the channel
 * or report permission that the list endpoint and `/messages` required. A
 * report is a `web`-channel conversation row, so a member who could claim `web`
 * also read waiting reports through `/messages`, though the reports permissions
 * say they may not.
 *
 * Every assertion is a status code from the real router for a caller defined by
 * its PERMISSIONS only — no role names, no ids. The agreement test then asks the
 * three ways in the same question of the same member and conversation and fails
 * if they answer differently.
 *
 * Requires postgres at DATABASE_URL with migrations applied
 * (`bun scripts/worktree-db.ts use-isolated`). Rows are deleted on teardown.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { conversations as conversationsTable, hubs } from '../../db/schema'
import { ConversationsService } from '../../services/conversations'
import conversationRoutes from '../../routes/conversations'
import type { AppEnv } from '../../types'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const service = new ConversationsService(db, 'ab'.repeat(32))

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const HUB = `hub-convaccess-${suite}`
const uniq = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('')
const key = (lead: string) => `${lead}${uniq}`.padEnd(64, '0')

const MEMBER = key('d1')
const ASSIGNEE = key('d2')
const REPORTER = key('d3')

interface Caller {
  pubkey: string
  permissions: string[]
}

/** A hub member holding no conversation or report permission at all. */
const nobody: Caller = { pubkey: MEMBER, permissions: ['notes:create'] }
const smsResponder: Caller = { pubkey: MEMBER, permissions: ['conversations:claim', 'conversations:claim-sms'] }
const webResponder: Caller = { pubkey: MEMBER, permissions: ['conversations:claim', 'conversations:claim-web'] }
const readAllConversations: Caller = { pubkey: MEMBER, permissions: ['conversations:read-all'] }
const readAllReports: Caller = { pubkey: MEMBER, permissions: ['reports:read-all'] }
const readAssignedReports: Caller = { pubkey: MEMBER, permissions: ['reports:read-assigned'] }
const reportAuthor: Caller = { pubkey: REPORTER, permissions: ['reports:create'] }

const ids = {
  waitingSms: `ca-waiting-sms-${suite}`,
  waitingReport: `ca-waiting-report-${suite}`,
  assignedReport: `ca-assigned-report-${suite}`,
  assignedSms: `ca-assigned-sms-${suite}`,
}

function appAs(caller: Caller, user: Partial<AppEnv['Variables']['user']> = {}) {
  const app = new Hono<AppEnv>()
  const hubScoped = new Hono<AppEnv>()
  hubScoped.use('*', async (c, next) => {
    c.set('hubId', c.req.param('hubId') as string)
    c.set('pubkey', caller.pubkey)
    c.set('permissions', caller.permissions)
    c.set('services', { conversations: service } as unknown as AppEnv['Variables']['services'])
    c.set('user', { pubkey: caller.pubkey, ...user } as AppEnv['Variables']['user'])
    await next()
  })
  hubScoped.route('/conversations', conversationRoutes)
  app.route('/api/hubs/:hubId', hubScoped)
  return app
}

async function statusOf(caller: Caller, path: string): Promise<number> {
  return (await appAs(caller).request(`/api/hubs/${HUB}/conversations${path}`)).status
}

/** Whether the list serves this id to the caller. */
async function listed(caller: Caller, id: string): Promise<boolean> {
  const res = await appAs(caller).request(`/api/hubs/${HUB}/conversations?limit=100`)
  const body = (await res.json()) as { conversations: { id: string }[] }
  return body.conversations.some(c => c.id === id)
}

beforeAll(async () => {
  await db.insert(hubs).values({ id: HUB, name: HUB, slug: HUB, createdBy: 'integration-test' })
  const base = { hubId: HUB, messageCount: 0 }
  await db.insert(conversationsTable).values([
    { ...base, id: ids.waitingSms, contactIdentifierHash: `hash-${suite}`, channelType: 'sms', status: 'waiting' },
    { ...base, id: ids.assignedSms, contactIdentifierHash: `hash-${suite}`, channelType: 'sms', status: 'active', assignedTo: ASSIGNEE },
    // A report is a `web`-channel conversation row whose contact is its author.
    { ...base, id: ids.waitingReport, contactIdentifierHash: REPORTER, channelType: 'web', status: 'waiting', metadata: { type: 'report', reportTitle: 'r' } },
    { ...base, id: ids.assignedReport, contactIdentifierHash: REPORTER, channelType: 'web', status: 'active', assignedTo: MEMBER, metadata: { type: 'report', reportTitle: 'r' } },
  ])
})

afterAll(async () => {
  await db.delete(hubs).where(eq(hubs.id, HUB))
})

describe('GET /conversations/:id — a waiting conversation', () => {
  it('refuses a member without the channel permission', async () => {
    expect(await statusOf(nobody, `/${ids.waitingSms}`)).toBe(403)
  })

  it('refuses a member who may claim only another channel', async () => {
    expect(await statusOf(webResponder, `/${ids.waitingSms}`)).toBe(403)
  })

  it('serves a member who may claim its channel', async () => {
    expect(await statusOf(smsResponder, `/${ids.waitingSms}`)).toBe(200)
  })

  it('serves a member with conversations:read-all', async () => {
    expect(await statusOf(readAllConversations, `/${ids.waitingSms}`)).toBe(200)
  })

  it('refuses a non-assignee a conversation that is no longer waiting', async () => {
    expect(await statusOf(smsResponder, `/${ids.assignedSms}`)).toBe(403)
  })

  it('serves the assignee their own conversation', async () => {
    expect(await statusOf({ pubkey: ASSIGNEE, permissions: [] }, `/${ids.assignedSms}`)).toBe(200)
  })

  it('refuses a member whose messaging is off, whatever they may claim', async () => {
    const res = await appAs(smsResponder, { messagingEnabled: false }).request(`/api/hubs/${HUB}/conversations/${ids.waitingSms}`)
    expect(res.status).toBe(403)
  })
})

describe('GET /conversations/:id — a waiting report', () => {
  it('refuses a member without the report permission', async () => {
    expect(await statusOf(nobody, `/${ids.waitingReport}`)).toBe(403)
  })

  it('refuses a member who may claim the report\'s web channel but holds no report permission', async () => {
    expect(await statusOf(webResponder, `/${ids.waitingReport}`)).toBe(403)
  })

  it('serves a member with reports:read-all', async () => {
    expect(await statusOf(readAllReports, `/${ids.waitingReport}`)).toBe(200)
  })

  it('serves its author', async () => {
    expect(await statusOf(reportAuthor, `/${ids.waitingReport}`)).toBe(200)
  })

  it('refuses reports:read-assigned for a report not assigned to them, serves it for one that is', async () => {
    expect(await statusOf(readAssignedReports, `/${ids.waitingReport}`)).toBe(403)
    expect(await statusOf(readAssignedReports, `/${ids.assignedReport}`)).toBe(200)
  })

  it('does not take conversations:read-all as the report permission', async () => {
    expect(await statusOf(readAllConversations, `/${ids.waitingReport}`)).toBe(403)
  })
})

describe('the list, /messages, /thread-keys and GET /:id agree', () => {
  const callers: [string, Caller][] = [
    ['no permission', nobody],
    ['claim-sms', smsResponder],
    ['claim-web', webResponder],
    ['conversations:read-all', readAllConversations],
    ['reports:read-all', readAllReports],
    ['reports:read-assigned', readAssignedReports],
    ['report author', reportAuthor],
    ['assignee', { pubkey: ASSIGNEE, permissions: [] }],
  ]
  const rows = [ids.waitingSms, ids.assignedSms, ids.waitingReport, ids.assignedReport]

  for (const [label, caller] of callers) {
    it(`gives one answer per conversation for: ${label}`, async () => {
      for (const id of rows) {
        const detail = await statusOf(caller, `/${id}`)
        expect([200, 403]).toContain(detail)
        expect(await statusOf(caller, `/${id}/messages`)).toBe(detail)
        expect(await statusOf(caller, `/${id}/thread-keys`)).toBe(detail)
        // The list never carries reports (they are listed under /reports);
        // for a conversation it carries exactly what the detail serves.
        if (id === ids.waitingSms || id === ids.assignedSms) {
          expect(await listed(caller, id)).toBe(detail === 200)
        } else {
          expect(await listed(caller, id)).toBe(false)
        }
      }
    })
  }
})
