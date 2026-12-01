/**
 * Retention step definitions (EP08).
 * Tests data retention policy configuration and platform floors.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { setLastResponse, getSharedState, setActingAdmin } from './shared-state'
import { RETENTION_CATEGORIES } from '@protocol/schemas/retention'
import {
  apiGet,
  apiPatch,
  apiPost,
  createUserViaApi,
} from '../../api-helpers'

// ── State ──────────────────────────────────────────────────────────

interface RetentionTestState {
  hubAdmin?: { seedHex: string; pubkey: string; deviceKey: string }
  superAdmin?: { seedHex: string; pubkey: string; deviceKey: string }
  volunteer?: { seedHex: string; pubkey: string; deviceKey: string }
  hubId?: string
}

const STATE_KEY = 'retention_test'

function getS(world: Record<string, unknown>): RetentionTestState {
  return getState<RetentionTestState>(world, STATE_KEY)
}

Before(async ({ world }) => {
  setState<RetentionTestState>(world, STATE_KEY, {})
})

// ── Given ──────────────────────────────────────────────────────────

Given('a hub admin user in hub {string}', async ({ request, world, workerHub }) => {
  const s = getS(world)
  s.hubAdmin = await createUserViaApi(request, { roleIds: ['role-hub-admin'], hubId: workerHub })
  s.hubId = workerHub
  setActingAdmin(world, s.hubAdmin)
})

// Shared step (see shared-state.ts setActingAdmin/getActingAdmin) — also used by
// admin/platform-bans.feature, which relies on the same literal step text.
Given('a super admin user', async ({ request, world }) => {
  const s = getS(world)
  s.superAdmin = await createUserViaApi(request, { roleIds: ['role-super-admin'] })
  setActingAdmin(world, s.superAdmin)
})

Given('a non-admin volunteer user', async ({ request, world }) => {
  const s = getS(world)
  s.volunteer = await createUserViaApi(request)
})

Given('a platform floor of {int} days for call_records', async ({ request, world }, days: number) => {
  const s = getS(world)
  expect(s.superAdmin).toBeDefined()
  const res = await apiPatch(request, '/retention/platform-floors', {
    floors: [{ category: 'call_records', minRetentionDays: days }],
  }, s.superAdmin!.deviceKey)
  expect(res.status).toBe(200)
})

// ── When ───────────────────────────────────────────────────────────

When('the retention admin GETs {string}', async ({ request, world }, path: string) => {
  const s = getS(world)
  const user = s.superAdmin ?? s.hubAdmin
  expect(user).toBeDefined()
  const resolvedPath = s.hubId ? path.replace('test-hub', s.hubId) : path
  const res = await apiGet(request, resolvedPath, user!.deviceKey)
  setLastResponse(world, res)
})

When('the admin PATCHes {string} with notes {int} days and messages {int} days', async ({ request, world }, path: string, noteDays: number, msgDays: number) => {
  const s = getS(world)
  const user = s.superAdmin ?? s.hubAdmin
  expect(user).toBeDefined()
  const resolvedPath = s.hubId ? path.replace('test-hub', s.hubId) : path
  const res = await apiPatch(request, resolvedPath, {
    settings: [
      { category: 'notes', retentionDays: noteDays },
      { category: 'messages', retentionDays: msgDays },
    ],
  }, user!.deviceKey)
  setLastResponse(world, res)
})

When('the admin PATCHes {string} with category {string}', async ({ request, world }, path: string, category: string) => {
  const s = getS(world)
  const user = s.superAdmin ?? s.hubAdmin
  expect(user).toBeDefined()
  const resolvedPath = s.hubId ? path.replace('test-hub', s.hubId) : path
  const res = await apiPatch(request, resolvedPath, {
    settings: [{ category, retentionDays: 365 }],
  }, user!.deviceKey)
  setLastResponse(world, res)
})

When('the admin PATCHes {string} with audit_log minimum {int} days', async ({ request, world }, path: string, days: number) => {
  const s = getS(world)
  expect(s.superAdmin).toBeDefined()
  const res = await apiPatch(request, path, {
    floors: [{ category: 'audit_log', minRetentionDays: days }],
  }, s.superAdmin!.deviceKey)
  setLastResponse(world, res)
})

When('the non-admin GETs {string}', async ({ request, world }, path: string) => {
  const s = getS(world)
  expect(s.volunteer).toBeDefined()
  const res = await apiGet(request, path, s.volunteer!.deviceKey)
  setLastResponse(world, res)
})

// ── Then ───────────────────────────────────────────────────────────

function expectEveryCategory(world: Record<string, unknown>) {
  const body = getSharedState(world).lastResponse?.data as { settings?: Array<{ category: string }> }
  expect((body?.settings ?? []).map((s) => s.category).sort()).toEqual([...RETENTION_CATEGORIES].sort())
}

Then('the response should contain a setting for every retention category', ({ world }) => {
  expectEveryCategory(world)
})

Then('the settings should still contain a setting for every retention category', ({ world }) => {
  expectEveryCategory(world)
})

Then('the settings should show {word} with retentionDays {int}', ({ world }, category: string, days: number) => {
  const body = getSharedState(world).lastResponse?.data as { settings?: Array<{ category: string; retentionDays: number }> }
  expect(body?.settings?.find((s) => s.category === category)?.retentionDays).toBe(days)
})

When('the admin PATCHes {string} with {word} {int} days', async ({ request, world }, path: string, category: string, days: number) => {
  const s = getS(world)
  const user = s.superAdmin ?? s.hubAdmin
  expect(user).toBeDefined()
  const resolvedPath = s.hubId ? path.replace('test-hub', s.hubId) : path
  const res = await apiPatch(request, resolvedPath, { settings: [{ category, retentionDays: days }] }, user!.deviceKey)
  setLastResponse(world, res)
})

When('the admin PATCHes {string} with bans default {int} days and minimum {int} days', async ({ request, world }, path: string, def: number, min: number) => {
  const s = getS(world)
  expect(s.superAdmin).toBeDefined()
  const res = await apiPatch(request, path, {
    floors: [{ category: 'bans', defaultRetentionDays: def, minRetentionDays: min }],
  }, s.superAdmin!.deviceKey)
  setLastResponse(world, res)
})

When('the super admin confirms deleting {int} orphans', async ({ request, world }, expected: number) => {
  const s = getS(world)
  expect(s.superAdmin).toBeDefined()
  const res = await apiPost(request, '/retention/orphans/delete', { expectedDeletableCount: expected }, s.superAdmin!.deviceKey)
  setLastResponse(world, res)
})

Then('the response should contain error about platform maximum', ({ world }) => {
  const body = getSharedState(world).lastResponse?.data as { error?: string }
  expect(body?.error).toContain('platform maximum')
})

Then('every retention category has a floor, a default and a maximum in order', ({ world }) => {
  const body = getSharedState(world).lastResponse?.data as {
    floors?: Array<{ category: string; minRetentionDays: number; defaultRetentionDays: number; maxRetentionDays: number }>
  }
  expect((body?.floors ?? []).map((f) => f.category).sort()).toEqual([...RETENTION_CATEGORIES].sort())
  for (const f of body.floors ?? []) {
    expect(f.minRetentionDays).toBeLessThanOrEqual(f.defaultRetentionDays)
    expect(f.defaultRetentionDays).toBeLessThanOrEqual(f.maxRetentionDays)
  }
})

Then('the orphan report states counts and bytes only', ({ world }) => {
  const body = getSharedState(world).lastResponse?.data as Record<string, unknown>
  for (const key of ['orphanCount', 'orphanBytes', 'deletableCount', 'scanned']) expect(typeof body[key]).toBe('number')
  // No key names, only counts: nothing in the answer identifies a file.
  expect(Object.keys(body).sort().filter((k) => !['nextCursor'].includes(k))).toEqual(['deletableCount', 'orphanBytes', 'orphanCount', 'scanned'])
})

Then('the response should contain error about platform floor', ({ world }) => {
  const state = getSharedState(world)
  const body = state.lastResponse?.data as { error?: string }
  expect(body?.error).toContain('platform floor')
})

Then('the response should contain a floors list', ({ world }) => {
  const state = getSharedState(world)
  const body = state.lastResponse?.data as { floors?: unknown[] }
  expect(Array.isArray(body?.floors)).toBe(true)
})

Then('the floors should show audit_log with minRetentionDays {int}', ({ world }, days: number) => {
  const state = getSharedState(world)
  const body = state.lastResponse?.data as { floors?: Array<{ category: string; minRetentionDays: number }> }
  const floor = body?.floors?.find((f) => f.category === 'audit_log')
  expect(floor?.minRetentionDays).toBe(days)
})
