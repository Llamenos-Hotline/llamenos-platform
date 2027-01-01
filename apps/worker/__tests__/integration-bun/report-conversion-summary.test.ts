/**
 * A case made from a report carries the summary the converting client sealed — real PostgreSQL.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/report-conversion-summary.test.ts
 *
 * Why this exists (#4323): `convert-from-report` stored a case with no summary at all. The
 * record contract requires one, so a client that decodes it strictly (iOS) could not read
 * the hub's case list once it held such a case.
 *
 * Requires postgres at DATABASE_URL with migrations applied
 * (`bun scripts/worktree-db.ts use-isolated`). Rows created here are deleted on teardown.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { caseInteractions, caseRecords, conversations, entityTypeDefinitions, hubs, reportCases } from '../../db/schema'
import { CasesService } from '../../services/cases'
import { createSettingsDomain } from '../../services/settings-domain'
import { convertFromReportBodySchema, recordSchema } from '@protocol/schemas/records'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const { entitySchema } = createSettingsDomain(db)
const cases = new CasesService(db, {} as never)

const HUB = `hub-conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const AUTHOR = 'a1'.repeat(32)
const SUMMARY = 'ab'.repeat(48)
const ENVELOPES = [{ pubkey: AUTHOR, enc: 'b'.repeat(64), ct: 'c'.repeat(96) }]
let caseType = ''

async function freshReport(): Promise<string> {
  const [report] = await db.insert(conversations).values({
    hubId: HUB, channelType: 'web', contactIdentifierHash: 'f1'.repeat(32), metadata: { type: 'report' },
  }).returning()
  return report.id
}

beforeAll(async () => {
  await db.insert(hubs).values({ id: HUB, name: HUB, slug: HUB, createdBy: AUTHOR })
  caseType = (await entitySchema.createEntityType({
    hubId: HUB, name: 'conv_case', label: 'Case', labelPlural: 'Cases', category: 'case',
    statuses: [{ value: 'open', label: 'Open', order: 0 }], defaultStatus: 'open', closedStatuses: [],
    fields: [], numberingEnabled: false,
  })).id
})

afterAll(async () => {
  const rows = await db.select({ id: caseRecords.id }).from(caseRecords).where(eq(caseRecords.hubId, HUB))
  const ids = rows.map(r => r.id)
  if (ids.length > 0) {
    await db.delete(caseInteractions).where(inArray(caseInteractions.caseId, ids))
    await db.delete(reportCases).where(inArray(reportCases.caseId, ids))
  }
  await db.delete(caseRecords).where(eq(caseRecords.hubId, HUB))
  await db.delete(conversations).where(eq(conversations.hubId, HUB))
  await db.delete(entityTypeDefinitions).where(eq(entityTypeDefinitions.hubId, HUB))
  await db.delete(hubs).where(eq(hubs.id, HUB))
})

/** The row as it leaves the server, with NULL columns absent (the schema's `.optional()`). */
function wire(row: object): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(row)) as Record<string, unknown>
  return Object.fromEntries(Object.entries(json).filter(([, v]) => v !== null))
}

describe('report to case conversion', () => {
  it('stores the sealed summary, so the case satisfies the record contract', async () => {
    const result = await cases.convertFromReport({
      reportId: await freshReport(), entityTypeId: caseType, additionalFields: {},
      encryptedSummary: SUMMARY, summaryEnvelopes: ENVELOPES, hubId: HUB, createdBy: AUTHOR,
    })

    const record = await cases.get(result.recordId)
    expect(record.encryptedSummary).toBe(SUMMARY)
    expect(record.summaryEnvelopes).toEqual(ENVELOPES)
    expect(recordSchema.safeParse(wire(record)).error?.issues ?? []).toEqual([])
  })

  it('takes a summary only together with its envelopes', () => {
    const body = { reportId: crypto.randomUUID(), entityTypeId: crypto.randomUUID() }
    expect(convertFromReportBodySchema.safeParse({ ...body, encryptedSummary: SUMMARY }).success).toBe(false)
    expect(convertFromReportBodySchema.safeParse({ ...body, summaryEnvelopes: ENVELOPES }).success).toBe(false)
    expect(convertFromReportBodySchema.safeParse({ ...body, encryptedSummary: SUMMARY, summaryEnvelopes: ENVELOPES }).success).toBe(true)
    // Clients that send neither are still accepted.
    expect(convertFromReportBodySchema.safeParse(body).success).toBe(true)
  })
})
