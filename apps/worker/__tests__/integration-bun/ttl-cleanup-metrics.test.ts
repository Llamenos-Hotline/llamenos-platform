/**
 * Cleanup metrics from a row that holds `{}` — real PostgreSQL, Bun-native driver.
 *
 *   bun test apps/worker/__tests__/integration-bun/ttl-cleanup-metrics.test.ts
 *
 * `system_settings.cleanup_metrics` is NOT NULL DEFAULT '{}', so a fresh or reset
 * row holds `{}`, never null. `runCleanup` took a stored `{}` as its metrics
 * (`?? empty` only replaces null), every `+=` turned a missing count into NaN,
 * JSON stored NaN as null, and `GET /settings/cleanup-metrics` then answered a
 * body its own `cleanupMetricsResponseSchema` rejects — which the backend BDD
 * OpenAPI sweep reports whenever the periodic cleanup has run since a reset.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { eq } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { systemSettings } from '../../db/schema'
import { TtlCleanupService } from '../../services/ttl-cleanup'
import { getSettings, SINGLETON_ID } from '../../services/system-settings-row'
import { cleanupMetricsResponseSchema } from '@protocol/schemas/settings'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const service = new TtlCleanupService(db)

let saved: unknown
afterAll(async () => {
  if (saved !== undefined) await db.update(systemSettings).set({ cleanupMetrics: saved }).where(eq(systemSettings.id, SINGLETON_ID))
})

describe('cleanup metrics', () => {
  it('a cleanup over the column default `{}` stores numbers, and the route body passes its schema', async () => {
    saved = (await getSettings(db)).cleanupMetrics
    await db.update(systemSettings).set({ cleanupMetrics: {} }).where(eq(systemSettings.id, SINGLETON_ID))

    const ran = await service.runCleanup()
    expect(Number.isFinite(ran.rateLimitEntriesDeleted)).toBe(true)
    expect(Number.isFinite(ran.captchaChallengesDeleted)).toBe(true)
    expect(ran.lastCleanupAt).not.toBeNull()

    const stored = await service.getCleanupMetrics()
    const parsed = cleanupMetricsResponseSchema.safeParse({ settings: stored, identity: {}, conversation: {} })
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
  })
})
