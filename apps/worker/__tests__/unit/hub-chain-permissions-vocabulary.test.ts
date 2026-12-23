/**
 * The hub authority chain's permission vocabulary (#2963) as the hosts state
 * it: `packages/protocol/hub-chain-permissions.json` is the vocabulary the
 * crate evaluates (its own constants are pinned to the same file by
 * `hub_chain::tests::vocabulary_matches_protocol_json`), and the server's
 * reader purposes must agree with it, or the server's reader sets and the
 * chain's purpose groups name different members.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import vocabulary from '../../../../packages/protocol/hub-chain-permissions.json'
import { CATALOG_VERSION, PERMISSION_CATALOG, READER_PURPOSE_PERMISSIONS } from '@shared/permissions'

const sorted = (xs: readonly string[]) => [...xs].sort()

describe('hub-chain permission vocabulary', () => {
  it('the reader purposes match READER_PURPOSE_PERMISSIONS, purpose for purpose', () => {
    expect(Object.keys(vocabulary.readerPurposes).sort()).toEqual(Object.keys(READER_PURPOSE_PERMISSIONS).sort())
    for (const [purpose, perms] of Object.entries(READER_PURPOSE_PERMISSIONS)) {
      expect(sorted(vocabulary.readerPurposes[purpose as keyof typeof vocabulary.readerPurposes]), purpose).toEqual(sorted(perms))
    }
  })

  // #3648: the catalogue is versioned. Every id the server knows must belong
  // to exactly one version, so a permission added to PERMISSION_CATALOG
  // without appending a version fails HERE — otherwise it would count as a
  // version-1 id, and a wildcard in an existing hub's role would reach it with
  // no signature.
  it('every catalogue permission belongs to exactly one catalogue version, and nothing else does', () => {
    const versions = vocabulary.catalogVersions
    expect(versions.map(v => v.version)).toEqual(versions.map((_, i) => i + 1))
    const listed = versions.flatMap(v => v.permissions)
    expect(new Set(listed).size, 'a permission is introduced by two versions').toBe(listed.length)
    expect(sorted(listed)).toEqual(sorted(Object.keys(PERMISSION_CATALOG)))
    expect(CATALOG_VERSION).toBe(versions.length)
  })

  // A shipped version is never edited: a bundle signed under it was judged
  // against exactly this list, and an id slipped into it reaches a hub whose
  // admins signed nothing. To grow the catalogue, append a version and its hash.
  it('no shipped catalogue version has been edited', () => {
    expect(vocabulary.catalogVersions.map(v => createHash('sha256').update(JSON.stringify(v)).digest('hex'))).toEqual([
      '029233c2b0be709f0c2eae5dd1a4d1a4b2f6dd4d358da3fdb7e4587ec09c62c4',
      '8e074fa5dbfbe14af64d0267b257d743ddc43fe813adf73ea7c4cc660fce026d',
      '9c4d857f6b869a8dc18531d93c2bf86583f7f5ebceba6e72db0104d5cef769bc',
    ])
  })

  it('every reader purpose is introduced by exactly one catalogue version', () => {
    const listed = vocabulary.catalogVersions.flatMap(v => v.readerPurposes)
    expect(new Set(listed).size).toBe(listed.length)
    expect(sorted(listed)).toEqual(sorted(Object.keys(READER_PURPOSE_PERMISSIONS)))
  })

  it('role management is a permission of the catalog', async () => {
    const { PERMISSION_CATALOG } = await import('@shared/permissions')
    expect(Object.keys(PERMISSION_CATALOG)).toContain(vocabulary.roleManagement)
  })
})
