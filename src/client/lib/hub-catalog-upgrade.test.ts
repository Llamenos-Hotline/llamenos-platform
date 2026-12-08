/**
 * Adopting a grown catalogue from an admin's device (#3648): what
 * `catalogUpgradeIntents` will sign when the client ships a newer catalogue
 * than the hub's verified chain is at.
 *
 * The real catalogue has one version, so this file grows it: version 2
 * introduces `shifts:manage`. Everything else in `@shared/permissions` is the
 * real module. The crate's verdict over the links (the upgrade and the
 * re-signed bundles verify; a bundle naming a version-2 id before the upgrade
 * is `chain_permission_after_catalog`) is pinned in packages/crypto; here the
 * question is what this device decides to sign.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubChainState } from '@protocol/schemas/hub-chain'

const SIGNER = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const mocks = vi.hoisted(() => ({
  bundles: [] as { bundle: string; permissions: string[] }[],
  served: 2,
  asked: [] as (number | undefined)[],
}))

vi.mock('@shared/permissions', async importOriginal => {
  const real = await importOriginal<typeof import('@shared/permissions')>()
  return {
    ...real,
    CATALOG_VERSION: 2,
    permissionIntroducedIn: (p: string) => (p === 'shifts:manage' ? 2 : 1),
  }
})
vi.mock('./api', () => ({
  getHubBundles: vi.fn(async (_hub: string, catalogVersion?: number) => {
    mocks.asked.push(catalogVersion)
    return { bundles: mocks.bundles, catalogVersion: mocks.served }
  }),
}))
vi.mock('./user-identity', () => ({ assertExtendsVerifiedHead: vi.fn(), initializeUserIdentity: vi.fn(), recordVerifiedHead: vi.fn(), toCryptoSigchainLink: (l: unknown) => l }))

const { catalogUpgradeIntents } = await import('./hub-chain')
const { adoptCatalog } = await import('./admin-jobs')

const H = (n: number) => n.toString(16).padStart(64, '0')
const ADMIN = ['hubs:manage-members', 'notes:read-all', 'settings:manage']

/** A verified version-1 chain: SIGNER holds `role-lead-admin`, OTHER holds `role-lead`. */
function stateAt(catalogVersion: number | undefined, signerPerms = ADMIN): HubChainState {
  return {
    hub: 'hub-1',
    head: { seq: 4, hash: H(4) },
    founder: SIGNER,
    bootstrap: 0,
    ...(catalogVersion === undefined ? {} : { catalogVersion }),
    bundles: [
      { bundle: 'role-lead-admin', permissions: signerPerms, permsHash: H(1) },
      { bundle: 'role-lead', permissions: ['calls:answer'], permsHash: H(2) },
    ],
    members: [
      { user: SIGNER, bundles: ['role-lead-admin'], permissions: signerPerms },
      { user: OTHER, bundles: ['role-lead'], permissions: ['calls:answer'] },
    ],
    userHeads: [],
    groups: [],
    connectors: [],
    rotations: [],
  }
}

beforeEach(() => {
  mocks.bundles = []
  mocks.served = 2
  mocks.asked = []
})

describe('catalogUpgradeIntents (#3648)', () => {
  it('signs the upgrade, then re-signs every bundle the growth added to — its own first in authority', async () => {
    mocks.bundles = [
      { bundle: 'role-lead-admin', permissions: [...ADMIN, 'shifts:manage'] },
      { bundle: 'role-lead', permissions: ['calls:answer', 'shifts:manage'] },
    ]
    const intents = await catalogUpgradeIntents('hub-1', SIGNER, stateAt(undefined))
    // The bundles are expanded at the version being adopted, not the chain's.
    expect(mocks.asked).toEqual([2])
    expect(intents).toEqual([
      { type: 'catalogUpgrade', version: 2 },
      { type: 'bundlePolicy', bundle: 'role-lead-admin', permissions: [...ADMIN, 'shifts:manage'].sort() },
      { type: 'bundlePolicy', bundle: 'role-lead', permissions: ['calls:answer', 'shifts:manage'] },
    ])
  })

  it('leaves a bundle as it is when the server names anything but growth for it', async () => {
    mocks.bundles = [
      { bundle: 'role-lead-admin', permissions: [...ADMIN, 'shifts:manage'] },
      // `notes:read-all` is a version-1 id: adding it is a role edit, not growth.
      { bundle: 'role-lead', permissions: ['calls:answer', 'notes:read-all', 'shifts:manage'] },
    ]
    const intents = await catalogUpgradeIntents('hub-1', SIGNER, stateAt(undefined))
    expect(intents.map(i => (i.type === 'bundlePolicy' ? i.bundle : i.type))).toEqual(['catalogUpgrade', 'role-lead-admin'])
  })

  it('refuses to re-sign a bundle with a new permission the signer will not itself hold', async () => {
    // The server names no growth for the signer's own bundle, but gives the
    // other bundle the new id: this device would grant what it lacks.
    mocks.bundles = [
      { bundle: 'role-lead-admin', permissions: ADMIN },
      { bundle: 'role-lead', permissions: ['calls:answer', 'shifts:manage'] },
    ]
    await expect(catalogUpgradeIntents('hub-1', SIGNER, stateAt(undefined))).rejects.toThrow(/will not hold: shifts:manage/)
  })

  it('refuses bundles the server expanded at a version other than the one being adopted', async () => {
    mocks.served = 1
    await expect(catalogUpgradeIntents('hub-1', SIGNER, stateAt(undefined))).rejects.toThrow(/catalogue 1, not the 2/)
  })

  it('signs nothing in a chain already at the shipped catalogue, or for a signer who does not manage roles', async () => {
    expect(await catalogUpgradeIntents('hub-1', SIGNER, stateAt(2))).toEqual([])
    expect(await catalogUpgradeIntents('hub-1', SIGNER, stateAt(undefined, ['notes:read-all', 'settings:manage']))).toEqual([])
    expect(mocks.asked).toEqual([])
  })

  it('the adopt-catalog admin job applies exactly when the chain is behind and the signer manages roles', () => {
    expect(adoptCatalog.applies(stateAt(undefined), SIGNER)).toBe(true)
    expect(adoptCatalog.applies(stateAt(2), SIGNER)).toBe(false)
    expect(adoptCatalog.applies(stateAt(undefined), OTHER)).toBe(false)
  })
})
