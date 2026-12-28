/**
 * Retention limits per category: the platform's floor, default and maximum, and
 * the hub's choice inside them (spec 2026-11-25-v2-retention-and-deletion R3).
 *
 * The platform's values live in `retention_platform_floors` and an operator
 * changes them at runtime. A column the operator has not set resolves to the
 * STARTING VALUE below, so a fresh database needs no seed row and a limit can
 * never be missing. The values are the operator-accepted starting points of
 * spec §4; they are data the operator edits, not policy this file enforces.
 */
import type { RetentionCategory } from '@protocol/schemas/retention'
import { RETENTION_CATEGORIES } from '@protocol/schemas/retention'
import type { Database } from '../db'
import { retentionPlatformFloors, retentionSettings } from '../db/schema'

export interface RetentionLimits {
  /** The shortest a hub may keep the category: the platform floor. */
  floorDays: number
  /** What a new hub starts at. */
  defaultDays: number
  /** The longest a hub may keep it: the platform maximum. */
  maxDays: number
}

/** Days. Floors are 30 across the board (the shortest window the API ever accepted), except the audit log's. */
const FLOOR_DAYS = 30
const YEAR = 365

/**
 * Floors no operator row can lower. The audit log must outlast the records it
 * describes, so it keeps a chain's history for at least two years, however the
 * platform's own floor rows are set (#3363).
 */
export const RETENTION_HARD_FLOORS: Partial<Record<RetentionCategory, number>> = {
  audit_log: 2 * YEAR,
}

export const RETENTION_STARTING_LIMITS: Record<RetentionCategory, RetentionLimits> = {
  call_records: { floorDays: FLOOR_DAYS, defaultDays: YEAR, maxDays: 3 * YEAR },
  notes: { floorDays: FLOOR_DAYS, defaultDays: 2 * YEAR, maxDays: 7 * YEAR },
  messages: { floorDays: FLOOR_DAYS, defaultDays: 180, maxDays: 2 * YEAR },
  audit_log: { floorDays: 2 * YEAR, defaultDays: 2 * YEAR, maxDays: 7 * YEAR },
  records: { floorDays: FLOOR_DAYS, defaultDays: 2 * YEAR, maxDays: 7 * YEAR },
  identities: { floorDays: FLOOR_DAYS, defaultDays: 180, maxDays: YEAR },
  bans: { floorDays: FLOOR_DAYS, defaultDays: YEAR, maxDays: 3 * YEAR },
  broadcasts: { floorDays: FLOOR_DAYS, defaultDays: 30, maxDays: 180 },
  security: { floorDays: FLOOR_DAYS, defaultDays: 90, maxDays: YEAR },
  devices: { floorDays: FLOOR_DAYS, defaultDays: 90, maxDays: YEAR },
  scheduling: { floorDays: FLOOR_DAYS, defaultDays: YEAR, maxDays: 2 * YEAR },
}

export interface PlatformLimitRow {
  category: string
  minRetentionDays: number
  defaultRetentionDays: number | null
  maxRetentionDays: number | null
}

/** One category's effective limits: the operator's row where set, the starting value elsewhere. */
export function resolveLimits(
  category: RetentionCategory,
  row: PlatformLimitRow | undefined,
): RetentionLimits {
  const start = RETENTION_STARTING_LIMITS[category]
  // The hard floor lifts the whole range with it, so a row written before the
  // floor existed (a default or maximum below it) still resolves ordered.
  const floorDays = Math.max(row?.minRetentionDays ?? start.floorDays, RETENTION_HARD_FLOORS[category] ?? 0)
  const defaultDays = Math.max(row?.defaultRetentionDays ?? start.defaultDays, floorDays)
  return {
    floorDays,
    defaultDays,
    maxDays: Math.max(row?.maxRetentionDays ?? start.maxDays, defaultDays),
  }
}

/** Every category's effective limits, from whatever rows the operator has written. */
export function resolveAllLimits(rows: readonly PlatformLimitRow[]): Record<RetentionCategory, RetentionLimits> {
  const byCategory = new Map(rows.map((r) => [r.category, r]))
  return Object.fromEntries(
    RETENTION_CATEGORIES.map((c) => [c, resolveLimits(c, byCategory.get(c))]),
  ) as Record<RetentionCategory, RetentionLimits>
}

/** The limits are ordered: floor <= default <= max. */
export function limitsAreOrdered(l: RetentionLimits): boolean {
  return l.floorDays <= l.defaultDays && l.defaultDays <= l.maxDays
}

/** A hub's choice, pulled into the platform's range. */
export function clampToLimits(days: number, l: RetentionLimits): number {
  return Math.min(Math.max(days, l.floorDays), l.maxDays)
}

// ---------------------------------------------------------------------------
// Default rows
// ---------------------------------------------------------------------------

/**
 * One `retention_settings` row per category, at the platform default, for a hub
 * that has none. Run in the transaction that creates the hub, so a hub never
 * exists without a lifetime for every category (#2186: a hub whose admin never
 * opened the retention screen used to keep everything for ever), and by the
 * daily purge for any hub that predates it. Never overwrites a row an admin set.
 */
export async function insertDefaultRetentionRows(
  db: Pick<Database, 'select' | 'insert'>,
  hubId: string,
  updatedBy: string,
): Promise<void> {
  const limits = resolveAllLimits(await db.select().from(retentionPlatformFloors))
  await db
    .insert(retentionSettings)
    .values(
      RETENTION_CATEGORIES.map((category) => ({
        hubId,
        category,
        retentionDays: limits[category].defaultDays,
        updatedBy,
      })),
    )
    .onConflictDoNothing()
}
