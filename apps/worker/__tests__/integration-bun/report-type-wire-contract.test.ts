/**
 * The CMS report-types response carries every key its schema requires — real PostgreSQL.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/report-type-wire-contract.test.ts
 *
 * Why this exists (#2033): `report_type_definitions` had no column for
 * `allowFileAttachments`, `numberingEnabled`, `numberPrefix` or `templateVersion`. The
 * schema declares the first two with `.optional().default()`, which the Swift generator
 * reads as required, so iOS could not decode any hub's report types. What an admin or a
 * template set was also silently dropped.
 *
 * Requires postgres at DATABASE_URL with migrations applied
 * (`bun scripts/worktree-db.ts use-isolated`). Rows created here are deleted on teardown.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { z } from 'zod'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { hubs, reportTypeDefinitions } from '../../db/schema'
import { createSettingsDomain } from '../../services/settings-domain'
import { reportTypeDefinitionSchema } from '@protocol/schemas/report-types'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const { reportTypes: service } = createSettingsDomain(db)

const createdHubIds: string[] = []

async function freshHub(label: string): Promise<string> {
  const id = `hub-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  await db.insert(hubs).values({ id, name: `Report type contract ${label}`, slug: id, createdBy: 'integration-test' })
  createdHubIds.push(id)
  return id
}

afterAll(async () => {
  if (createdHubIds.length > 0) {
    await db.delete(reportTypeDefinitions).where(inArray(reportTypeDefinitions.hubId, createdHubIds))
    await db.delete(hubs).where(inArray(hubs.id, createdHubIds))
  }
})

function baseBody(hubId: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    hubId,
    name,
    label: name,
    labelPlural: `${name}s`,
    statuses: [{ value: 'open', label: 'Open', order: 0 }],
    defaultStatus: 'open',
    fields: [],
    ...extra,
  }
}

describe('CMS report-types wire contract', () => {
  it('emits every key the OUTPUT schema requires (what the Swift/Kotlin codegen reads)', async () => {
    const hubId = await freshHub('contract')
    await service.createCmsReportType(baseBody(hubId, 'contract_type'))
    const { reportTypes } = await service.getCmsReportTypes(hubId)
    expect(reportTypes).toHaveLength(1)

    const outputSchema = z.toJSONSchema(reportTypeDefinitionSchema, { io: 'output' }) as {
      required?: string[]
    }
    const required = outputSchema.required ?? []
    // Guard the guard: an empty list would make the check below vacuous.
    expect(required).toContain('allowFileAttachments')
    expect(required).toContain('numberingEnabled')

    const emitted = new Set(Object.keys(JSON.parse(JSON.stringify(reportTypes[0])) as object))
    expect(required.filter((key) => !emitted.has(key))).toEqual([])
    expect(reportTypes[0].allowFileAttachments).toBe(true)
    expect(reportTypes[0].numberingEnabled).toBe(false)
  })

  it('keeps the numbering, attachment and template settings on create and PATCH', async () => {
    const hubId = await freshHub('settings')
    const created = await service.createCmsReportType(baseBody(hubId, 'no_files', {
      allowFileAttachments: false,
      numberingEnabled: true,
      numberPrefix: 'RPT',
      templateVersion: '1.2.0',
    }))
    expect(await service.getCmsReportTypeById(created.id, hubId)).toMatchObject({
      allowFileAttachments: false,
      numberingEnabled: true,
      numberPrefix: 'RPT',
      templateVersion: '1.2.0',
    })

    // A PATCH that does not mention them resets nothing.
    const untouched = await service.updateCmsReportType(created.id, hubId, { label: 'renamed' })
    expect(untouched).toMatchObject({ allowFileAttachments: false, numberingEnabled: true, numberPrefix: 'RPT' })

    const flipped = await service.updateCmsReportType(created.id, hubId, {
      allowFileAttachments: true,
      numberingEnabled: false,
    })
    expect(flipped).toMatchObject({ allowFileAttachments: true, numberingEnabled: false })
  })

  it('keeps them through the replace-all write a template apply makes', async () => {
    const hubId = await freshHub('bulk')
    const source = await service.createCmsReportType(baseBody(hubId, 'bulk_type', {
      allowFileAttachments: false,
      numberingEnabled: true,
      numberPrefix: 'BLK',
      templateVersion: '2.0.0',
    }))
    await service.bulkSetCmsReportTypes({ reportTypes: [source], hubId })
    const { reportTypes } = await service.getCmsReportTypes(hubId)
    expect(reportTypes).toEqual([source])
  })
})
