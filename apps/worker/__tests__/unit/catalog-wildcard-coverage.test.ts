/**
 * `boundToCatalog` answers from an index of what each wildcard covers instead of
 * asking `permissionGranted` id by id. This holds the two together: for every
 * wildcard at every version, the same ids in the same order.
 *
 * The index only shows in the output where a version withholds part of a
 * wildcard, and in the real catalogue no version from 1 up does. So this file
 * gives every id a version of its own: each version is then a different cut
 * through the catalogue, and an id missing from the index, or extra in it,
 * changes an answer.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../packages/protocol/hub-chain-permissions.json', async importOriginal => {
  const real = (await importOriginal<{ default: { catalogVersions: { version: number; permissions: string[]; readerPurposes: string[] }[] } }>()).default
  return {
    default: {
      ...real,
      catalogVersions: real.catalogVersions
        .flatMap(v => v.permissions)
        .map((permission, i) => ({
          version: i + 1,
          permissions: [permission],
          readerPurposes: i === 0 ? real.catalogVersions.flatMap(v => v.readerPurposes) : [],
        })),
    },
  }
})

const { CATALOG_VERSION, PERMISSION_CATALOG, boundToCatalog, permissionGranted, permissionIntroducedIn } = await import('@shared/permissions')

const IDS = Object.keys(PERMISSION_CATALOG)
const WILDCARDS = [
  '*',
  ...new Set(IDS.map(id => `${id.split(':')[0]}:*`)),
  // Covering nothing: an unknown domain, an empty one, a deeper wildcard.
  'nope:*', ':*', 'calls:answer:*',
]
// Below the first version, every version, and one past the newest.
const VERSIONS = Array.from({ length: CATALOG_VERSION + 2 }, (_, v) => v)

describe('boundToCatalog expands every wildcard as permissionGranted matches it', () => {
  it('gives every catalogue id a version of its own', () => {
    expect(new Set(IDS.map(permissionIntroducedIn)).size).toBe(IDS.length)
    expect(CATALOG_VERSION).toBe(IDS.length)
  })

  it.each(WILDCARDS)('%s at every version', wildcard => {
    const covered = IDS.filter(id => permissionGranted([wildcard], id))
    for (const version of VERSIONS) {
      // An id named on its own is bounded by the version alone.
      const nameable = covered.filter(id => boundToCatalog([id], version).length === 1)
      expect(boundToCatalog([wildcard], version), `version ${version}`)
        // A wildcard covering nothing confers nothing (#3949).
        .toEqual(covered.length > 0 && nameable.length === covered.length ? [wildcard] : nameable)
    }
  })
})
