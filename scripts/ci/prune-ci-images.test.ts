// @suite: repo
// scripts/ci/prune-ci-images.ts (#3797): which CI image versions the 14-day retention deletes.
import { describe, expect, test } from 'bun:test'
import { CI_PACKAGES, RETENTION_DAYS, selectVersionsToDelete, type PackageVersion } from './prune-ci-images'

const NOW = new Date('2026-12-18T12:00:00Z')
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * 86_400_000).toISOString()
const version = (id: number, age: number, tags: string[] = []): PackageVersion => ({
  id,
  created_at: daysAgo(age),
  metadata: { container: { tags } },
})
const ids = (vs: PackageVersion[]): number[] => vs.map((v) => v.id)
const none = new Set<string>()

describe('retention', () => {
  test('is 14 days', () => expect(RETENTION_DAYS).toBe(14))

  test('deletes versions older than 14 days and keeps younger ones', () => {
    const vs = [version(1, 15), version(2, 14.5), version(3, 13.9), version(4, 1)]
    expect(ids(selectVersionsToDelete('llamenos-ci-backend', vs, none, NOW))).toEqual([1, 2])
  })

  test('keeps an old version whose commit a running workflow is still testing', () => {
    const sha = 'c'.repeat(40)
    const vs = [version(1, 30, [`sha-${sha}`]), version(2, 30, [`sha-${'d'.repeat(40)}`])]
    expect(ids(selectVersionsToDelete('llamenos-ci-backend', vs, new Set([sha]), NOW))).toEqual([2])
  })

  test('an unreadable creation date is never a reason to delete', () => {
    const v = { id: 1, created_at: 'not a date', metadata: { container: { tags: [] } } }
    expect(selectVersionsToDelete('llamenos-ci-backend', [v], none, NOW)).toEqual([])
  })

  test('the cache package keeps every tagged version (the tag moves, so it is the live cache) and ages out untagged layers', () => {
    const vs = [version(1, 60, ['app']), version(2, 60), version(3, 2)]
    expect(ids(selectVersionsToDelete('llamenos-ci-cache', vs, none, NOW))).toEqual([2])
  })

  test('refuses to prune any package outside the CI packages, the release package above all', () => {
    for (const pkg of ['llamenos-platform', 'llamenos-ci', 'llamenos-ci-backend-extra', '']) {
      expect(() => selectVersionsToDelete(pkg, [version(1, 99)], none, NOW), pkg).toThrow(/not one of the CI packages/)
    }
  })

  test('names exactly the four image packages and the cache', () => {
    expect([...(CI_PACKAGES as readonly string[])].sort()).toEqual(
      ['llamenos-ci-asterisk', 'llamenos-ci-backend', 'llamenos-ci-cache', 'llamenos-ci-signal-notifier', 'llamenos-ci-sip-bridge'].sort(),
    )
  })
})
