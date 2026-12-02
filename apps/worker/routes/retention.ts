import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { requirePermission } from '../middleware/permission-guard'
import {
  retentionSettingsResponseSchema,
  retentionFloorsResponseSchema,
  updateRetentionBodySchema,
  updateRetentionFloorsBodySchema,
  orphanReportQuerySchema,
  orphanReportResponseSchema,
  confirmOrphanDeleteBodySchema,
  confirmOrphanDeleteResponseSchema,
  type RetentionPlatformFloor,
} from '@protocol/schemas/retention'
import { RETENTION_CATEGORIES } from '@protocol/schemas/retention'
import { authErrors } from '../openapi/helpers'
import { audit } from '../services/audit'
import type { RetentionService } from '../services/retention'

const retention = new Hono<AppEnv>()

/** Every category's effective limits, so a category with no operator row still shows the value that applies. */
async function limitsResponse(service: RetentionService): Promise<RetentionPlatformFloor[]> {
  const [limits, rows] = await Promise.all([service.getLimits(), service.getFloors()])
  const byCategory = new Map(rows.map((r) => [r.category, r]))
  return RETENTION_CATEGORIES.map((category) => {
    const row = byCategory.get(category)
    return {
      category,
      minRetentionDays: limits[category].floorDays,
      defaultRetentionDays: limits[category].defaultDays,
      maxRetentionDays: limits[category].maxDays,
      updatedAt: row?.updatedAt?.toISOString() ?? '',
      updatedBy: row?.updatedBy ?? 'platform-default',
    }
  })
}

retention.get(
  '/',
  describeRoute({
    tags: ['Retention'],
    summary: 'Get hub retention settings',
    responses: {
      200: {
        description: 'Hub retention settings',
        content: {
          'application/json': {
            schema: resolver(retentionSettingsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('retention:manage'),
  async (c) => {
    const services = c.get('services')
    const hubId = c.get('hubId')
    if (!hubId) {
      return c.json({ error: 'Hub context required' }, 400)
    }
    const settings = await services.retention.getSettings(hubId)
    return c.json({
      settings: settings.map((s) => ({
        hubId: s.hubId,
        category: s.category,
        retentionDays: s.retentionDays,
        updatedAt: s.updatedAt?.toISOString() ?? '',
        updatedBy: s.updatedBy,
      })),
    })
  },
)

retention.patch(
  '/',
  describeRoute({
    tags: ['Retention'],
    summary: 'Update hub retention settings',
    responses: {
      200: {
        description: 'Retention settings updated',
        content: {
          'application/json': {
            schema: resolver(retentionSettingsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('retention:manage'),
  validator('json', updateRetentionBodySchema),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    const hubId = c.get('hubId')
    if (!hubId) {
      return c.json({ error: 'Hub context required' }, 400)
    }
    const body = c.req.valid('json')

    await services.retention.upsertSettings(hubId, body.settings, pubkey)

    await audit(
      services.audit,
      'retentionSettingsUpdated',
      pubkey,
      { categories: body.settings.map((s: { category: string }) => s.category) },
      undefined,
      hubId,
    )

    const settings = await services.retention.getSettings(hubId)
    return c.json({
      settings: settings.map((s) => ({
        hubId: s.hubId,
        category: s.category,
        retentionDays: s.retentionDays,
        updatedAt: s.updatedAt?.toISOString() ?? '',
        updatedBy: s.updatedBy,
      })),
    })
  },
)

retention.get(
  '/platform-floors',
  describeRoute({
    tags: ['Retention'],
    summary: 'Get platform retention floors',
    responses: {
      200: {
        description: 'Platform retention floors',
        content: {
          'application/json': {
            schema: resolver(retentionFloorsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('system:manage-instance'),
  async (c) => {
    const services = c.get('services')
    return c.json({ floors: await limitsResponse(services.retention) })
  },
)

retention.patch(
  '/platform-floors',
  describeRoute({
    tags: ['Retention'],
    summary: 'Update platform retention floors',
    responses: {
      200: {
        description: 'Platform floors updated',
        content: {
          'application/json': {
            schema: resolver(retentionFloorsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('system:manage-instance'),
  validator('json', updateRetentionFloorsBodySchema),
  async (c) => {
    const services = c.get('services')
    const pubkey = c.get('pubkey')
    const body = c.req.valid('json')

    const clamped = await services.retention.upsertLimits(body.floors, pubkey)

    await audit(services.audit, 'retentionFloorsUpdated', pubkey, {
      floors: body.floors,
      hubsClamped: clamped.length,
    }, undefined, c.get('hubId') ?? null)

    // A hub whose window the platform just moved is told in ITS audit log, where
    // its admins read it: the category, and the old and new window.
    for (const change of clamped) {
      await audit(services.audit, 'retentionSettingsClamped', pubkey, {
        category: change.category,
        from: change.from,
        to: change.to,
      }, undefined, change.hubId)
    }

    return c.json({ floors: await limitsResponse(services.retention) })
  },
)

// --- Orphans (R8): report first, delete only after the operator confirms ---

retention.get(
  '/orphans',
  describeRoute({
    tags: ['Retention'],
    summary: 'Report stored file blobs that no record references (counts and bytes only)',
    responses: {
      200: {
        description: 'One page of the orphan report',
        content: { 'application/json': { schema: resolver(orphanReportResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  requirePermission('system:manage-instance'),
  validator('query', orphanReportQuerySchema),
  async (c) => {
    const { cursor, limit } = c.req.valid('query')
    const scan = await c.get('services').deletion.scanOrphans({ cursor, limit })
    return c.json({
      orphanCount: scan.orphans.length,
      orphanBytes: scan.orphanBytes,
      deletableCount: scan.deletable.length,
      scanned: scan.scanned,
      ...(scan.nextCursor ? { nextCursor: scan.nextCursor } : {}),
    })
  },
)

retention.post(
  '/orphans/delete',
  describeRoute({
    tags: ['Retention'],
    summary: 'Delete the orphan blobs older than 7 days on the page the operator confirmed',
    responses: {
      200: {
        description: 'Orphans deleted',
        content: { 'application/json': { schema: resolver(confirmOrphanDeleteResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  requirePermission('system:manage-instance'),
  validator('json', confirmOrphanDeleteBodySchema),
  async (c) => {
    const services = c.get('services')
    const body = c.req.valid('json')
    const result = await services.deletion.deleteOrphans({
      cursor: body.cursor,
      limit: body.limit,
      expectedDeletable: body.expectedDeletableCount,
    })
    await audit(services.audit, 'orphanBlobsDeleted', c.get('pubkey'), { deleted: result.deleted }, undefined, null)
    return c.json({ deleted: result.deleted, ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}) })
  },
)

export default retention
