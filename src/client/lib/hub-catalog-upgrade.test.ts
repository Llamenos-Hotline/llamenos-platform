/**
 * Adopting a grown catalogue from an admin's device (#3648): what an
 * UNATTENDED run may sign (only shipped default bundles whose new set this
 * client computes itself, and only what `autoGrantable` would grant — never a
 * custom bundle, never role management or a reader purpose, never anything a
 * server named), what an admin is shown and confirms, and that an upgrade
 * which stops part way — after its `catalog` link, before the bundles are
 * re-signed — is finished by the next confirmation or run instead of being
 * left half-done, and never reported as done while it is not.
 *
 * This file runs under a two-version catalogue made the way
 * apps/worker/__tests__/unit/catalog-growth.test.ts makes it: everything after
 * version 1 is folded into version 2, and two version-1 ids, and the reader
 * purpose gated by one of them, move into it. Every module
 * — the client, `@shared/permissions` and the server's role resolution — then
 * sees the same two-version catalogue.
 *
 * The crate's verdict over the links (the upgrade and the re-signed bundles
 * verify; a bundle naming a version-2 id before the upgrade is
 * `chain_permission_after_catalog`; an upgrade signed by a non-admin or to an
 * unknown version is refused by name) is pinned in packages/crypto and the
 * hub-chain vectors. Here the crate is a small model of the state those links
 * produce, and what is under test is what this device decides to sign, and
 * how it behaves when its writes are interrupted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubChainState, LinkIntent } from '@protocol/schemas/hub-chain'

const GROWN = ['shifts:manage-fallback', 'shifts:manage-overrides']
const NEW_ID = GROWN[0]

vi.mock('../../../packages/protocol/hub-chain-permissions.json', async importOriginal => {
  const real = (await importOriginal<{ default: { catalogVersions: { version: number; permissions: string[]; readerPurposes: string[] }[] } }>()).default
  const v1 = real.catalogVersions[0]
  // Everything later than version 1, in one version.
  const later = real.catalogVersions.slice(1)
  return {
    default: {
      ...real,
      catalogVersions: [
        { ...v1, permissions: v1.permissions.filter(p => !GROWN.includes(p)), readerPurposes: v1.readerPurposes.filter(p => p !== 'shift-overrides') },
        { version: 2, permissions: [...later.flatMap(v => v.permissions), ...GROWN], readerPurposes: [...later.flatMap(v => v.readerPurposes), 'shift-overrides'] },
      ],
    },
  }
})

const SIGNER = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const THIRD = 'c'.repeat(64)
const H = (n: number) => n.toString(16).padStart(64, '0')

/**
 * The hub's chain as the crate derives it, and the server in front of it. A
 * link is applied the way the crate applies it: a `catalog` policy advances
 * the chain's version, a bundle policy records the version in force as the
 * bundle's own, and the head is a compare-and-set.
 */
const chain = vi.hoisted(() => ({
  state: undefined as unknown as HubChainState,
  /**
   * What each successive append does, in order: `null` lands it; an Error
   * fails it without landing; a function runs first (another device's link
   * landing ahead of it) and the append then loses the head race. Past the end
   * of the list every append lands.
   */
  appends: [] as (null | Error | (() => void))[],
  /** Every link that landed, in order. */
  landed: [] as LinkIntent[],
  /** The catalogue versions the bundles were asked for at. */
  asked: [] as (number | undefined)[],
  /** Bundles served instead of the server's own expansion, when set (decision tests). */
  served: undefined as undefined | { bundles: { bundle: string; permissions: string[] }[]; catalogVersion: number },
  anchors: new Map<string, { seq: number; hash: string }>(),
  /** The chain this device holds per hub (§5.7 "Server behind"). */
  held: new Map<string, unknown>(),
}))

vi.mock('./api', async () => {
  const { ApiError } = await import('./api/client')
  return {
    getHubChainPage: vi.fn(async (hub: string) => ({ links: [{ hub, seq: 1, entryHash: H(1), signerUser: SIGNER, signerUserHead: { seq: 1, hash: H(0) } }], head: null, hasMore: false })),
    getSigchain: vi.fn(async (user: string) => ({ links: [{ seqNo: 1, signerPubkey: user }] })),
    appendHubChainLink: vi.fn(async (_hub: string, link: { seq: number; intent: LinkIntent; signerUser: string }) => {
      const step = chain.appends.shift() ?? null
      if (step instanceof Error) throw step
      if (typeof step === 'function') step()
      if (link.seq !== chain.state.head.seq + 1) throw new ApiError(409, '{"code":"chain_head_moved"}')
      applyLink(link.signerUser, link.intent)
      return { head: chain.state.head }
    }),
    getHubBundles: vi.fn(async (_hub: string, catalogVersion?: number) => {
      chain.asked.push(catalogVersion)
      if (chain.served) return chain.served
      return serverBundles(catalogVersion ?? catalogVersionOf(chain.state))
    }),
    getPendingMembers: vi.fn(async () => ({ members: [] })),
    getPendingHubChainPage: vi.fn(),
    createHub: vi.fn(),
    getHubFounding: vi.fn(),
    createInvite: vi.fn(),
    getInviteDefaultRoles: vi.fn(),
    getActiveHub: vi.fn(),
  }
})
vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  getHubChainAnchor: vi.fn(async (hub: string) => chain.anchors.get(hub) ?? null),
  setHubChainAnchor: vi.fn(async (hub: string, head: { seq: number; hash: string }) => { chain.anchors.set(hub, head) }),
  getHubChainHeld: vi.fn(async (hub: string) => chain.held.get(hub) ?? null),
  setHubChainHeld: vi.fn(async (hub: string, held: unknown) => { chain.held.set(hub, held) }),
  hubChainCall: vi.fn(async (op: string, req?: { links?: { signerPubkey?: string }[] }) => {
    if (op === 'usersNamed') return { users: [] }
    // This device (SIGNER's key) is active in whichever user chain was asked for.
    if (op === 'verifySigchain') return { userPubkey: req?.links?.[0]?.signerPubkey ?? SIGNER, activeDevicePubkeys: [SIGNER], headSeq: 1, headHash: 'e'.repeat(64) }
    if (op === 'verify') return { hub: chain.state.hub, head: chain.state.head, state: structuredClone(chain.state), stateHash: H(0), alerts: [] }
    throw new Error(`unexpected crate call ${op}`)
  }),
  hubChainSign: vi.fn(async (req: { prev: { seq: number }; signerUser: string; signerUserHead: { seq: number; hash: string }; intent: LinkIntent }) => ({
    link: { seq: req.prev.seq + 1, intent: req.intent, signerUser: req.signerUser, signerUserHead: req.signerUserHead },
    head: { seq: req.prev.seq + 1, hash: H(req.prev.seq + 1) },
  })),
  getDevicePubkeys: vi.fn(async () => ({ signingPubkeyHex: SIGNER })),
}))
vi.mock('./user-identity', () => ({
  initializeUserIdentity: vi.fn(),
  recordVerifiedHead: vi.fn(),
  heldOwnUserChain: vi.fn(async () => []),
  resubmitLostOwnLinks: vi.fn(async () => 0),
  servedOwnChain: vi.fn(async (user: string) => (await (await import('./api')).getSigchain(user)).links),
  toCryptoSigchainLink: (l: unknown) => l,
}))

const { CATALOG_VERSION, DEFAULT_ROLES, READER_PURPOSE_PERMISSIONS, catalogVersionOf, expandPermissions, isInstanceLevel, permissionGranted, permissionIntroducedIn, resolveHubPermissions } = await import('@shared/permissions')
const { HubCatalogUpgradeBlockedError, HubCatalogUpgradeChangedError, HubChainWriteIncompleteError, HubFoundingBlockedError, HubFoundingChangedError, HubFoundingNeedsReviewError, catalogPlanIntents, completeUnfinishedFounding, confirmCatalogUpgrade, confirmFounding, ensureBundlesDefined, managesRoles, reviewCatalogUpgrade, reviewUnfinishedFounding, setMemberBundles, shippedCatalogPlan, unfinishedFoundingBundles } = await import('./hub-chain')
const { HubCatalogUpgradeNeedsAdminError, adoptCatalog, catalogUpgradeAwaitsAdmin, completeFounding, runAdminJobs, unattendedCatalogIntents } = await import('./admin-jobs')
const { holdsInHub } = await import('../../../apps/worker/lib/hub-admin')
const { chainDerivedHubRoles } = await import('../../../apps/worker/services/hub-chain')

const ROLE_MANAGEMENT = 'hubs:manage-members'
function rolePerms(id: string, version: number): string[] {
  const role = DEFAULT_ROLES.find(r => r.id === id)
  if (!role) throw new Error(`no default role ${id}`)
  return expandPermissions(role.permissions, version)
}
const ADMIN_V2_GROWTH = rolePerms('role-hub-admin', 2).filter(p => !rolePerms('role-hub-admin', 1).includes(p))
/** A bundle of the modelled chain, by id. */
function bundleOf(id: string) {
  const b = chain.state.bundles.find(x => x.bundle === id)
  if (!b) throw new Error(`bundle ${id} is not defined`)
  return b
}
/** The server's role catalogue: the shipped default roles. */
const catalog = DEFAULT_ROLES.map(r => ({ id: r.id, permissions: r.permissions, hubId: null }))
const allRoles = DEFAULT_ROLES.map(r => ({ ...r, createdAt: '', updatedAt: '' }))

/** What `GET /hubs/:id/bundles` answers: each hub-grantable default role, expanded at `version`. */
function serverBundles(version: number) {
  return {
    bundles: DEFAULT_ROLES.filter(r => !r.permissions.some(isInstanceLevel)).map(r => ({ bundle: r.id, permissions: expandPermissions(r.permissions, version) })),
    catalogVersion: version,
  }
}

/** Apply one landed link to the modelled chain, as the crate's replay does. */
function applyLink(signer: string, intent: LinkIntent): void {
  const st = chain.state
  const signerPerms = permissionsOf(st, signer)
  const mayManage = (st.bootstrap === 1 && signer === st.founder) || signerPerms.includes(ROLE_MANAGEMENT)
  if (!mayManage) throw new Error(`chain_unauthorised_signer: ${signer} may not sign a ${intent.type} link`)
  const at = catalogVersionOf(st)
  switch (intent.type) {
    case 'catalogUpgrade':
      if (intent.version <= at) throw new Error('chain_catalog_not_advancing')
      if (intent.version > CATALOG_VERSION) throw new Error('chain_catalog_unknown')
      st.catalogVersion = intent.version
      break
    case 'bundlePolicy': {
      const late = intent.permissions.find(p => permissionIntroducedIn(p) > at)
      if (late) throw new Error(`chain_permission_after_catalog: ${late}`)
      const bundle = { bundle: intent.bundle, permissions: [...intent.permissions].sort(), permsHash: H(9), ...(at === 1 ? {} : { catalogVersion: at }) }
      st.bundles = [...st.bundles.filter(b => b.bundle !== intent.bundle), bundle]
      st.bootstrap = 0
      break
    }
    case 'roleGrant':
    case 'roleRevoke': {
      const m = st.members.find(x => x.user === intent.user) ?? { user: intent.user, bundles: [], permissions: [] }
      m.bundles = intent.type === 'roleGrant' ? [...m.bundles, intent.bundle] : m.bundles.filter(b => b !== intent.bundle)
      st.members = [...st.members.filter(x => x.user !== intent.user), m]
      break
    }
    default:
      throw new Error(`unmodelled intent ${intent.type}`)
  }
  for (const m of st.members) m.permissions = permissionsOf(st, m.user)
  st.head = { seq: st.head.seq + 1, hash: H(st.head.seq + 1) }
  chain.landed.push(intent)
}

/** What `user` holds by the chain's defined bundles (the crate's `permissions_of`). */
function permissionsOf(st: HubChainState, user: string): string[] {
  const held = st.members.find(m => m.user === user)?.bundles ?? []
  return [...new Set(st.bundles.filter(b => held.includes(b.bundle)).flatMap(b => b.permissions))].sort()
}

/** Another device's link landing ahead of ours: a new member is granted the volunteer bundle. */
const anotherDevicesLink = () => applyLink(SIGNER, { type: 'roleGrant', user: `d${H(chain.landed.length).slice(1)}`, bundle: 'role-volunteer' })

/**
 * A hub founded before the catalogue grew: SIGNER holds the hub admin bundle,
 * OTHER the volunteer bundle, both signed under version 1 in a version-1 chain.
 */
function preGrowthHub(hub: string): HubChainState {
  const st: HubChainState = {
    hub,
    head: { seq: 5, hash: H(5) },
    founder: SIGNER,
    bootstrap: 0,
    bundles: [
      { bundle: 'role-hub-admin', permissions: rolePerms('role-hub-admin', 1), permsHash: H(1) },
      { bundle: 'role-volunteer', permissions: rolePerms('role-volunteer', 1), permsHash: H(2) },
    ],
    members: [
      { user: SIGNER, bundles: ['role-hub-admin'], permissions: [] },
      { user: OTHER, bundles: ['role-volunteer'], permissions: [] },
    ],
    userHeads: [],
    groups: [],
    connectors: [],
    rotations: [],
  }
  for (const m of st.members) m.permissions = permissionsOf(st, m.user)
  return st
}

/** The bundles still signed under an older catalogue version than the chain's. */
const bundlesBehind = () => chain.state.bundles.filter(b => catalogVersionOf(b) < catalogVersionOf(chain.state)).map(b => b.bundle)

/** SIGNER as the server sees them once the modelled chain is cached into `users.hub_roles`. */
function signerOnTheServer() {
  const derived = chainDerivedHubRoles(chain.state, catalog, chain.state.hub).get(SIGNER)
  const hubRoles = derived ? [{ hubId: chain.state.hub, roleIds: derived.roleIds, catalogVersions: derived.catalogVersions }] : []
  return { active: true, status: 'active', hubRoles, derived }
}

let hubCounter = 0
function newHub(state: (hub: string) => HubChainState = preGrowthHub): string {
  hubCounter += 1
  const hub = `hub-upgrade-${hubCounter}`
  chain.state = state(hub)
  return hub
}

beforeEach(() => {
  chain.appends = []
  chain.landed = []
  chain.asked = []
  chain.served = undefined
})

describe('the grown catalogue this file runs under', () => {
  it('version 2 introduces ids the hub admin role reaches by wildcard', () => {
    expect(CATALOG_VERSION).toBe(2)
    for (const p of GROWN) {
      expect(rolePerms('role-hub-admin', 1)).not.toContain(p)
      expect(rolePerms('role-hub-admin', 2)).toContain(p)
    }
  })
})

/** Review the upgrade as the admin would see it, and confirm exactly that. */
async function confirmAsShown(hub: string) {
  const plan = await reviewCatalogUpgrade(chain.state, SIGNER)
  if (!plan) throw new Error('nothing to review')
  return confirmCatalogUpgrade(hub, SIGNER, plan)
}

describe('an interrupted catalogue upgrade is resumed, never left half-done (#3648)', () => {
  it('stopped right after its catalog link: the unattended run leaves the admin bundle, the next confirmation re-signs the bundles, and the admin holds the new permissions and still reads what members create', async () => {
    const hub = newHub()
    // The hub admin bundle confers role management and reader purposes: the
    // job does not sign this upgrade; it waits for an admin.
    expect(adoptCatalog.applies(chain.state, SIGNER)).toBe(false)
    expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(true)
    // The catalog link lands; the connection drops before the first bundle.
    chain.appends = [null, new TypeError('Failed to fetch')]
    await expect(confirmAsShown(hub)).rejects.toThrow('Failed to fetch')
    // The half-done state: the chain adopted version 2, its bundles did not.
    expect(catalogVersionOf(chain.state)).toBe(2)
    expect(bundlesBehind()).toEqual(['role-hub-admin', 'role-volunteer'])

    // The admin jobs still sign nothing of it unattended …
    chain.landed = []
    await runAdminJobs([hub], SIGNER)
    expect(chain.landed).toEqual([])
    expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(true)
    // … and the next confirmation, from what the verified chain shows, finishes it.
    await confirmAsShown(hub)
    expect(bundlesBehind()).toEqual([])
    expect(chain.landed.filter(i => i.type === 'catalogUpgrade')).toHaveLength(0)
    const admin = bundleOf('role-hub-admin')
    expect(admin.permissions).toEqual(rolePerms('role-hub-admin', 2))
    expect(catalogVersionOf(admin)).toBe(2)

    // On the server: the admin is resolved at version 2, holds what version 2
    // added, and is still in the admin reader set every member's records are
    // sealed to.
    const signer = signerOnTheServer()
    expect(signer.derived).toEqual({ roleIds: ['role-hub-admin'], catalogVersions: { 'role-hub-admin': 2 } })
    const perms = resolveHubPermissions([], signer.hubRoles, allRoles, hub)
    for (const p of GROWN) expect(permissionGranted(perms, p), p).toBe(true)
    expect(holdsInHub(signer, hub, READER_PURPOSE_PERMISSIONS.admin, catalog)).toBe(true)
    expect(holdsInHub(signer, hub, READER_PURPOSE_PERMISSIONS['shift-overrides'], catalog)).toBe(true)
    // Nothing left: neither the job nor the review applies.
    expect(adoptCatalog.applies(chain.state, SIGNER)).toBe(false)
    expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(false)
  })

  it('stopped between two re-signed bundles: the next unattended run signs only what is still behind, from this client\'s own definition', async () => {
    const hub = newHub()
    chain.appends = [null, null, new TypeError('Failed to fetch')]
    await expect(confirmAsShown(hub)).rejects.toThrow('Failed to fetch')
    expect(bundlesBehind()).toEqual(['role-volunteer'])
    // What is left is a shipped default the job may grant: it finishes it,
    // with the set this client ships — whatever the server would say.
    chain.landed = []
    chain.asked = []
    chain.served = { bundles: [{ bundle: 'role-volunteer', permissions: [...rolePerms('role-volunteer', 2), 'notes:read-all'].sort() }], catalogVersion: 2 }
    expect(adoptCatalog.applies(chain.state, SIGNER)).toBe(true)
    await runAdminJobs([hub], SIGNER)
    expect(chain.landed).toEqual([{ type: 'bundlePolicy', bundle: 'role-volunteer', permissions: rolePerms('role-volunteer', 2) }])
    expect(chain.asked).toEqual([])
    expect(bundlesBehind()).toEqual([])
  })

  it('a head-moved race after the catalog link is not reported as success: the upgrade is finished before it resolves', async () => {
    const hub = newHub()
    // The catalog link lands; another device's link lands before our first
    // bundle, which loses the compare-and-set.
    chain.appends = [null, anotherDevicesLink]
    await confirmAsShown(hub)
    // It resolved, so it must have finished: no bundle left behind.
    expect(bundlesBehind()).toEqual([])
    expect(bundleOf('role-hub-admin').permissions).toEqual(rolePerms('role-hub-admin', 2))
  })

  it('a head that keeps moving fails loudly, naming what is left, and leaves the half-done state for the next confirmation', async () => {
    const hub = newHub()
    chain.appends = [null, anotherDevicesLink, anotherDevicesLink, anotherDevicesLink]
    const err = await confirmAsShown(hub).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HubChainWriteIncompleteError)
    expect((err as InstanceType<typeof HubChainWriteIncompleteError>).remaining.map(i => i.type)).toEqual(['bundlePolicy', 'bundlePolicy'])
    expect(bundlesBehind()).toEqual(['role-hub-admin', 'role-volunteer'])
    await runAdminJobs([hub], SIGNER)
    expect(bundlesBehind()).toEqual(['role-hub-admin', 'role-volunteer'])
    await confirmAsShown(hub)
    expect(bundlesBehind()).toEqual([])
  })

  it('a signer who loses role management mid-upgrade is refused by name, not told it succeeded', async () => {
    const hub = newHub()
    // Another admin revokes SIGNER's admin bundle between the catalog link and the bundles.
    chain.state.members.push({ user: THIRD, bundles: ['role-hub-admin'], permissions: [] })
    const plan = await reviewCatalogUpgrade(chain.state, SIGNER)
    if (!plan) throw new Error('nothing to review')
    chain.appends = [null, () => applyLink(THIRD, { type: 'roleRevoke', user: SIGNER, bundle: 'role-hub-admin' })]
    await expect(confirmCatalogUpgrade(hub, SIGNER, plan)).rejects.toBeInstanceOf(HubCatalogUpgradeBlockedError)
    expect(bundlesBehind()).toEqual(['role-hub-admin', 'role-volunteer'])
    // The other admin is shown it to finish.
    expect(catalogUpgradeAwaitsAdmin(chain.state, THIRD)).toBe(true)
  })
})

describe('an interrupted founding is resumed (§5.6)', () => {
  /** A hub whose founding stopped after the genesis: bootstrap, the founder's bundle undefined. */
  const unfinishedFounding = (hub: string): HubChainState => ({
    ...preGrowthHub(hub),
    head: { seq: 1, hash: H(1) },
    bootstrap: 1,
    catalogVersion: CATALOG_VERSION,
    bundles: [],
    members: [{ user: SIGNER, bundles: ['role-hub-admin'], permissions: [] }],
  })

  it('the founder\'s next run defines the genesis bundles, and the founder keeps managing roles', async () => {
    const hub = newHub(unfinishedFounding)
    expect(completeFounding.applies(chain.state, SIGNER)).toBe(true)
    await runAdminJobs([hub], SIGNER)
    expect(chain.landed[0]).toEqual({ type: 'bundlePolicy', bundle: 'role-hub-admin', permissions: rolePerms('role-hub-admin', CATALOG_VERSION) })
    expect(chain.state.bootstrap).toBe(0)
    expect(managesRoles(chain.state, SIGNER)).toBe(true)
    expect(completeFounding.applies(chain.state, SIGNER)).toBe(false)
  })

  it('defining any other bundle first defines the founder\'s, so ending bootstrap never strips the founder', async () => {
    const hub = newHub(unfinishedFounding)
    await ensureBundlesDefined(hub, SIGNER, ['role-volunteer'])
    expect(chain.landed.map(i => (i.type === 'bundlePolicy' ? i.bundle : i.type))).toEqual(['role-hub-admin', 'role-volunteer'])
    expect(managesRoles(chain.state, SIGNER)).toBe(true)
  })

  /** The same, founded with a CUSTOM founder role, whose set only the server can name. */
  const customFounding = (hub: string): HubChainState => ({
    ...unfinishedFounding(hub),
    members: [{ user: SIGNER, bundles: ['role-coordinator'], permissions: [] }],
  })
  const COORDINATOR = [ROLE_MANAGEMENT, 'notes:read-all', 'settings:manage'].sort()
  const serveCoordinator = (permissions: string[]) => { chain.served = { bundles: [{ bundle: 'role-coordinator', permissions }, ...serverBundles(CATALOG_VERSION).bundles], catalogVersion: CATALOG_VERSION } }

  it('a custom founder role is never defined unattended, nor on the side of another write: the server would choose what it grants', async () => {
    const hub = newHub(customFounding)
    serveCoordinator([...COORDINATOR, 'erasure:admin'])
    expect(completeFounding.applies(chain.state, SIGNER)).toBe(false)
    await runAdminJobs([hub], SIGNER)
    // Run past `applies`, as a race between the check and the run would.
    await expect(completeUnfinishedFounding(hub, SIGNER)).rejects.toBeInstanceOf(HubFoundingNeedsReviewError)
    await expect(ensureBundlesDefined(hub, SIGNER, ['role-volunteer'])).rejects.toBeInstanceOf(HubFoundingNeedsReviewError)
    await expect(setMemberBundles(hub, SIGNER, OTHER, ['role-volunteer'])).rejects.toBeInstanceOf(HubFoundingNeedsReviewError)
    expect(chain.landed).toEqual([])
    expect(chain.asked).toEqual([])
    expect(chain.state.bootstrap).toBe(1)
  })

  it('the founder is shown the custom role\'s permissions, and confirming signs exactly those', async () => {
    const hub = newHub(customFounding)
    serveCoordinator(COORDINATOR)
    const plan = await reviewUnfinishedFounding(chain.state, SIGNER)
    expect(plan).toEqual({ hubId: hub, bundles: [{ bundle: 'role-coordinator', permissions: COORDINATOR }] })
    if (!plan) throw new Error('nothing to review')
    expect(await reviewUnfinishedFounding(chain.state, OTHER)).toBeNull()
    // Between the look and the click, the server widens it.
    serveCoordinator([...COORDINATOR, 'erasure:admin'])
    await expect(confirmFounding(hub, SIGNER, plan)).rejects.toBeInstanceOf(HubFoundingChangedError)
    expect(chain.landed).toEqual([])
    serveCoordinator(COORDINATOR)
    await confirmFounding(hub, SIGNER, plan)
    expect(chain.landed).toEqual([{ type: 'bundlePolicy', bundle: 'role-coordinator', permissions: COORDINATOR }])
    expect(managesRoles(chain.state, SIGNER)).toBe(true)
    expect(await reviewUnfinishedFounding(chain.state, SIGNER)).toBeNull()
  })

  it('with two founder roles, the one that manages roles is signed first, and a race after it is not read as done', async () => {
    const hub = newHub(h => ({ ...customFounding(h), members: [{ user: SIGNER, bundles: ['role-archivist', 'role-coordinator'], permissions: [] }] }))
    const ARCHIVIST = ['notes:read-all']
    chain.served = { bundles: [{ bundle: 'role-archivist', permissions: ARCHIVIST }, { bundle: 'role-coordinator', permissions: COORDINATOR }, ...serverBundles(CATALOG_VERSION).bundles], catalogVersion: CATALOG_VERSION }
    const plan = await reviewUnfinishedFounding(chain.state, SIGNER)
    expect(plan?.bundles.map(b => b.bundle)).toEqual(['role-coordinator', 'role-archivist'])
    if (!plan) throw new Error('nothing to review')
    // The first policy lands and ends bootstrap; the second loses the head race.
    chain.appends = [null, anotherDevicesLink]
    await confirmFounding(hub, SIGNER, plan)
    expect(chain.state.bundles.map(b => b.bundle).sort()).toEqual(['role-archivist', 'role-coordinator'])
    expect(managesRoles(chain.state, SIGNER)).toBe(true)
  })

  it('a founder role the server strips of role management is refused: ending bootstrap with it would strip the founder', async () => {
    newHub(customFounding)
    serveCoordinator(['notes:read-all', 'settings:manage'])
    await expect(reviewUnfinishedFounding(chain.state, SIGNER)).rejects.toThrow('unable to manage it')
  })

  describe('interrupted between two bundle policies (#3651 review)', () => {
    /** Defined bundles' ids, in the order they landed. */
    const definedIds = () => chain.landed.flatMap(i => (i.type === 'bundlePolicy' ? [i.bundle] : []))
    /** Link `n` of the founding fails to land (the connection drops), after `n` landed. */
    const dropsAfter = (n: number) => { chain.appends = [...Array.from({ length: n }, () => null), new TypeError('Failed to fetch')] }
    const founded = (...bundles: string[]) => newHub(h => ({ ...unfinishedFounding(h), members: [{ user: SIGNER, bundles, permissions: [] }] }))

    // Three shipped roles. Whichever order the genesis names them in, the one
    // conferring role management is signed first, and everything it does not
    // cover is still defined by the resume once bootstrap has ended.
    for (const genesis of [['role-hub-admin', 'role-reviewer', 'role-volunteer'], ['role-volunteer', 'role-reviewer', 'role-hub-admin']]) {
      for (const cut of [1, 2]) {
        it(`shipped roles named ${genesis.join(', ')}, stopped after ${cut} polic${cut === 1 ? 'y' : 'ies'}: the next unattended run defines the rest`, async () => {
          const hub = founded(...genesis)
          dropsAfter(cut)
          await expect(completeUnfinishedFounding(hub, SIGNER)).rejects.toThrow('Failed to fetch')
          expect(chain.state.bundles).toHaveLength(cut)
          expect(chain.state.bootstrap).toBe(0)
          expect(managesRoles(chain.state, SIGNER)).toBe(true)
          // Out of bootstrap, with bundles still undefined: still unfinished work.
          expect(unfinishedFoundingBundles(chain.state)).toHaveLength(genesis.length - cut)
          expect(completeFounding.applies(chain.state, SIGNER)).toBe(true)
          await runAdminJobs([hub], SIGNER)
          expect(unfinishedFoundingBundles(chain.state)).toEqual([])
          expect([...definedIds()].sort()).toEqual([...genesis].sort())
          expect(definedIds()[0]).toBe('role-hub-admin')
          expect(completeFounding.applies(chain.state, SIGNER)).toBe(false)
        })
      }
    }

    it('a retry that resolves has defined every founder bundle: success is never reported with one outstanding', async () => {
      const hub = founded('role-hub-admin', 'role-reviewer', 'role-volunteer')
      dropsAfter(1)
      await expect(completeUnfinishedFounding(hub, SIGNER)).rejects.toThrow('Failed to fetch')
      const verified = await completeUnfinishedFounding(hub, SIGNER)
      expect(unfinishedFoundingBundles(verified.state)).toEqual([])
      expect(verified.state.bundles.map(b => b.bundle).sort()).toEqual(['role-hub-admin', 'role-reviewer', 'role-volunteer'])
    })

    it('a device that cannot sign them is told so, never that the founding is complete', async () => {
      const hub = founded('role-hub-admin', 'role-volunteer')
      dropsAfter(1)
      await expect(completeUnfinishedFounding(hub, SIGNER)).rejects.toThrow('Failed to fetch')
      chain.landed = []
      // Not the founder: nothing here is theirs to define.
      await expect(completeUnfinishedFounding(hub, OTHER)).rejects.toBeInstanceOf(HubFoundingBlockedError)
      // The founder, once another admin removed their role management.
      chain.state.members.push({ user: THIRD, bundles: ['role-hub-admin'], permissions: [] })
      applyLink(SIGNER, { type: 'roleRevoke', user: SIGNER, bundle: 'role-hub-admin' })
      chain.landed = []
      expect(managesRoles(chain.state, SIGNER)).toBe(false)
      await expect(completeUnfinishedFounding(hub, SIGNER)).rejects.toBeInstanceOf(HubFoundingBlockedError)
      expect(chain.landed).toEqual([])
    })

    // Two custom roles whose permissions are disjoint beyond role management.
    const ARCHIVIST = rolePerms('role-volunteer', CATALOG_VERSION).filter(p => !COORDINATOR.includes(p)).slice(0, 2)
    const AUDITOR = rolePerms('role-reviewer', CATALOG_VERSION).filter(p => !COORDINATOR.includes(p) && !ARCHIVIST.includes(p)).slice(0, 2)
    const serveCustom = (widened = false) => {
      chain.served = {
        bundles: [{ bundle: 'role-coordinator', permissions: COORDINATOR }, { bundle: 'role-archivist', permissions: widened ? [...ARCHIVIST, ...AUDITOR] : ARCHIVIST }, { bundle: 'role-auditor', permissions: widened ? [...AUDITOR, ...ARCHIVIST] : AUDITOR }, ...serverBundles(CATALOG_VERSION).bundles],
        catalogVersion: CATALOG_VERSION,
      }
    }
    const reviewed = async () => {
      const plan = await reviewUnfinishedFounding(chain.state, SIGNER)
      if (!plan) throw new Error('nothing to review')
      return plan
    }

    it('the fixture roles are disjoint', () => {
      expect(ARCHIVIST.length).toBeGreaterThan(0)
      expect(AUDITOR.length).toBeGreaterThan(0)
      expect(ARCHIVIST.some(p => COORDINATOR.includes(p) || AUDITOR.includes(p))).toBe(false)
    })

    for (const cut of [1, 2]) {
      it(`custom roles with disjoint permissions, stopped after ${cut} polic${cut === 1 ? 'y' : 'ies'}: the founder's confirmation of what they reviewed finishes it`, async () => {
        const hub = founded('role-coordinator', 'role-archivist', 'role-auditor')
        serveCustom()
        const plan = await reviewed()
        expect(plan.bundles.map(b => b.bundle)[0]).toBe('role-coordinator')
        dropsAfter(cut)
        await expect(confirmFounding(hub, SIGNER, plan)).rejects.toThrow('Failed to fetch')
        expect(chain.state.bootstrap).toBe(0)
        expect(chain.state.bundles).toHaveLength(cut)
        // What the founder was shown is what is still to sign, with the roles
        // they hold now covering none of the remaining permissions.
        const rest = await reviewUnfinishedFounding(chain.state, SIGNER)
        expect(rest?.bundles.map(b => b.bundle).sort()).toEqual(plan.bundles.slice(cut).map(b => b.bundle).sort())
        expect(await reviewUnfinishedFounding(chain.state, OTHER)).toBeNull()
        // The unattended job leaves a custom role alone.
        expect(completeFounding.applies(chain.state, SIGNER)).toBe(false)
        chain.landed = []
        await runAdminJobs([hub], SIGNER)
        expect(chain.landed).toEqual([])
        // Widened since they looked (whichever is left): refused, nothing signed.
        serveCustom(true)
        await expect(confirmFounding(hub, SIGNER, plan)).rejects.toBeInstanceOf(HubFoundingChangedError)
        expect(chain.landed).toEqual([])
        // As reviewed: signed, and nothing is left.
        serveCustom()
        await confirmFounding(hub, SIGNER, plan)
        expect(unfinishedFoundingBundles(chain.state)).toEqual([])
        expect(chain.state.bundles.map(b => b.bundle).sort()).toEqual(['role-archivist', 'role-auditor', 'role-coordinator'])
        expect(await reviewUnfinishedFounding(chain.state, SIGNER)).toBeNull()
      })
    }

    it('a confirmation from a founder who no longer manages roles is refused, not reported done', async () => {
      const hub = founded('role-coordinator', 'role-archivist')
      serveCustom()
      const plan = await reviewed()
      dropsAfter(1)
      await expect(confirmFounding(hub, SIGNER, plan)).rejects.toThrow('Failed to fetch')
      // Another admin, granted the coordinator bundle meanwhile, revokes the founder's.
      applyLink(SIGNER, { type: 'roleGrant', user: THIRD, bundle: 'role-coordinator' })
      applyLink(THIRD, { type: 'roleRevoke', user: SIGNER, bundle: 'role-coordinator' })
      chain.landed = []
      expect(managesRoles(chain.state, SIGNER)).toBe(false)
      await expect(confirmFounding(hub, SIGNER, plan)).rejects.toBeInstanceOf(HubFoundingBlockedError)
      expect(chain.landed).toEqual([])
    })

    it('someone who is not the founder cannot confirm it, and is not told it worked', async () => {
      const hub = founded('role-coordinator', 'role-archivist')
      serveCustom()
      const plan = await reviewed()
      dropsAfter(1)
      await expect(confirmFounding(hub, SIGNER, plan)).rejects.toThrow('Failed to fetch')
      await expect(confirmFounding(hub, OTHER, plan)).rejects.toBeInstanceOf(HubFoundingBlockedError)
    })

    it('another admin\'s writes are not held up by the founder\'s unreviewed custom role', async () => {
      const hub = founded('role-coordinator', 'role-archivist')
      serveCustom()
      dropsAfter(1)
      await expect(confirmFounding(hub, SIGNER, await reviewed())).rejects.toThrow('Failed to fetch')
      applyLink(SIGNER, { type: 'roleGrant', user: THIRD, bundle: 'role-coordinator' })
      chain.landed = []
      await setMemberBundles(hub, THIRD, OTHER, ['role-coordinator'])
      expect(chain.landed).toEqual([{ type: 'roleGrant', user: OTHER, bundle: 'role-coordinator' }])
      expect(unfinishedFoundingBundles(chain.state)).toEqual(['role-archivist'])
    })
  })
})

describe('a shipped role whose own definition changed is never dropped from the upgrade (#3651 review)', () => {
  // A version-1 hub whose admin bundle was signed when the role still carried
  // `retired`, and lacked `gained` — an old id this release adds to it.
  const RETIRED = 'system:view-platform'
  const GAINED = 'calls:answer'
  function changedRoleHub(hub: string): HubChainState {
    const st = preGrowthHub(hub)
    const admin = st.bundles[0]
    admin.permissions = [...admin.permissions.filter(p => p !== GAINED), RETIRED].sort()
    for (const m of st.members) m.permissions = permissionsOf(st, m.user)
    return st
  }

  it('the fixture is a change beyond growth', () => {
    expect(rolePerms('role-hub-admin', 2)).not.toContain(RETIRED)
    expect(rolePerms('role-hub-admin', 1)).toContain(GAINED)
  })

  it('an unattended run signs nothing, the catalog link included, even when nothing else is behind', async () => {
    const hub = newHub(changedRoleHub)
    // Every other bundle is one the job may re-sign; then, none is left at all.
    for (const bundles of [chain.state.bundles, [chain.state.bundles[0]]]) {
      chain.state.bundles = bundles
      expect(unattendedCatalogIntents(chain.state, SIGNER)).toBeNull()
      expect(adoptCatalog.applies(chain.state, SIGNER)).toBe(false)
      await runAdminJobs([hub], SIGNER)
      expect(chain.landed).toEqual([])
      expect(catalogVersionOf(chain.state)).toBe(1)
      expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(true)
    }
  })

  it('a changed role the job could otherwise grant waits for an admin too', async () => {
    const hub = newHub()
    const volunteer = bundleOf('role-volunteer')
    volunteer.permissions = volunteer.permissions.slice(1)
    // The admin bundle is current, so only the changed volunteer bundle is behind.
    chain.state.catalogVersion = 2
    chain.state.bundles[0] = { ...bundleOf('role-hub-admin'), permissions: rolePerms('role-hub-admin', 2), catalogVersion: 2 }
    for (const m of chain.state.members) m.permissions = permissionsOf(chain.state, m.user)
    expect(unattendedCatalogIntents(chain.state, SIGNER)).toBeNull()
    await runAdminJobs([hub], SIGNER)
    expect(chain.landed).toEqual([])
    expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(true)
  })

  it('the admin is shown what it adds and removes, and confirming brings the bundle to the shipped role', async () => {
    const hub = newHub(changedRoleHub)
    const plan = await reviewCatalogUpgrade(chain.state, SIGNER)
    expect(plan?.bundles[0]).toEqual({
      bundle: 'role-hub-admin', permissions: rolePerms('role-hub-admin', 2),
      added: [GAINED, ...ADMIN_V2_GROWTH].sort(), removed: [RETIRED], growth: false, shipped: true,
    })
    if (!plan) throw new Error('nothing to review')
    await confirmCatalogUpgrade(hub, SIGNER, plan)
    expect(bundlesBehind()).toEqual([])
    // The server resolves the admin again, in every reader set the new version has.
    expect(holdsInHub(signerOnTheServer(), hub, READER_PURPOSE_PERMISSIONS['shift-overrides'], catalog)).toBe(true)
    expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(false)
  })
})

describe('what a catalogue upgrade signs, and who decides (#3648)', () => {
  const ADMIN = ['hubs:manage-members', 'notes:read-all', 'settings:manage']
  /** An admin holding every permission version 2 knows: the strongest signer a server could borrow. */
  const EVERYTHING = expandPermissions(['*'], 2).filter(p => !isInstanceLevel(p))

  /**
   * A verified chain in which SIGNER holds the CUSTOM bundle `role-lead-admin`
   * and OTHER the CUSTOM bundle `role-lead`, both signed under `bundlesAt`,
   * installed as the modelled chain so the admin jobs run against it.
   */
  function stateAt(catalogVersion: number | undefined, signerPerms = ADMIN, bundlesAt?: number): HubChainState {
    const at = bundlesAt === undefined ? {} : { catalogVersion: bundlesAt }
    hubCounter += 1
    chain.state = {
      hub: `hub-custom-${hubCounter}`,
      head: { seq: 4, hash: H(4) },
      founder: SIGNER,
      bootstrap: 0,
      ...(catalogVersion === undefined ? {} : { catalogVersion }),
      bundles: [
        { bundle: 'role-lead-admin', permissions: signerPerms, permsHash: H(1), ...at },
        { bundle: 'role-lead', permissions: ['calls:answer'], permsHash: H(2), ...at },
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
    return chain.state
  }
  const serve = (bundles: { bundle: string; permissions: string[] }[], catalogVersion = 2) => { chain.served = { bundles, catalogVersion } }
  const growthToLead = () => serve([
    { bundle: 'role-lead-admin', permissions: [...EVERYTHING].sort() },
    { bundle: 'role-lead', permissions: ['calls:answer', NEW_ID] },
  ])

  // Item 3 of the #3651 review: this test used to have the client sign a
  // server-chosen addition to a custom bundle. It now asserts the refusal.
  it('the server proposes an addition to a custom bundle: an unattended run signs nothing, and never asks', async () => {
    const st = stateAt(undefined, EVERYTHING)
    growthToLead()
    // The signer holds every id the server adds — the check the old code
    // relied on passes — and still nothing is signed unattended.
    await runAdminJobs([st.hub], SIGNER)
    expect(chain.landed).toEqual([])
    expect(chain.asked).toEqual([])
    expect(catalogVersionOf(chain.state)).toBe(1)
    expect(bundleOf('role-lead').permissions).toEqual(['calls:answer'])
  })

  it('an unattended run cannot widen a custom bundle at all: not by the job, not by running it directly, not half-way through an upgrade', async () => {
    // The chain already adopted version 2; the custom bundles were left behind.
    const st = stateAt(2, EVERYTHING)
    growthToLead()
    expect(adoptCatalog.applies(st, SIGNER)).toBe(false)
    expect(unattendedCatalogIntents(st, SIGNER)).toBeNull()
    await runAdminJobs([st.hub], SIGNER)
    // Run past `applies`, as a race between the check and the run would.
    await expect(adoptCatalog.run(st.hub, SIGNER, st)).rejects.toBeInstanceOf(HubCatalogUpgradeNeedsAdminError)
    expect(chain.landed).toEqual([])
    expect(chain.asked).toEqual([])
    expect(bundleOf('role-lead').permissions).toEqual(['calls:answer'])
    // It is surfaced for an admin instead.
    expect(catalogUpgradeAwaitsAdmin(chain.state, SIGNER)).toBe(true)
  })

  it('a shipped default bundle conferring role management or a reader purpose is never re-signed unattended', async () => {
    const hub = newHub()
    // The hub admin role confers both, so autoGrantable refuses it.
    const readerPurpose = new Set<string>(Object.values(READER_PURPOSE_PERMISSIONS).flat())
    const perms = rolePerms('role-hub-admin', 2)
    expect(perms).toContain(ROLE_MANAGEMENT)
    expect(perms.some(p => readerPurpose.has(p))).toBe(true)
    expect(unattendedCatalogIntents(chain.state, SIGNER)).toBeNull()
    await runAdminJobs([hub], SIGNER)
    expect(chain.landed).toEqual([])
    expect(catalogVersionOf(chain.state)).toBe(1)
  })

  it('the unattended plan is this client\'s alone: shipped sets at the shipped version, custom bundles only named', () => {
    const st = preGrowthHub('hub-plan')
    st.bundles.push({ bundle: 'role-lead', permissions: ['calls:answer'], permsHash: H(3) })
    const plan = shippedCatalogPlan(st, SIGNER)
    expect(plan).toEqual({
      hubId: 'hub-plan',
      version: CATALOG_VERSION,
      adopt: true,
      bundles: [
        { bundle: 'role-hub-admin', permissions: rolePerms('role-hub-admin', 2), added: [...ADMIN_V2_GROWTH].sort(), removed: [], growth: true, shipped: true },
        { bundle: 'role-volunteer', permissions: rolePerms('role-volunteer', 2), added: [], removed: [], growth: true, shipped: true },
      ],
      custom: ['role-lead'],
      left: [],
    })
    expect(chain.asked).toEqual([])
  })

  it('an admin is shown the upgrade, custom additions included, and confirming signs exactly that', async () => {
    const st = stateAt(undefined, [...ADMIN, NEW_ID].sort())
    serve([
      { bundle: 'role-lead-admin', permissions: [...ADMIN, NEW_ID] },
      { bundle: 'role-lead', permissions: ['calls:answer', NEW_ID] },
    ])
    const plan = await reviewCatalogUpgrade(st, SIGNER)
    // The custom sets are expanded at the version being adopted, not the chain's.
    expect(chain.asked).toEqual([2])
    expect(plan?.bundles).toEqual([
      { bundle: 'role-lead-admin', permissions: [...ADMIN, NEW_ID].sort(), added: [], removed: [], growth: true, shipped: false },
      { bundle: 'role-lead', permissions: ['calls:answer', NEW_ID], added: [NEW_ID], removed: [], growth: true, shipped: false },
    ])
    if (!plan) throw new Error('nothing to review')
    await confirmCatalogUpgrade(st.hub, SIGNER, plan)
    expect(chain.landed).toEqual([
      { type: 'catalogUpgrade', version: 2 },
      { type: 'bundlePolicy', bundle: 'role-lead-admin', permissions: [...ADMIN, NEW_ID].sort() },
      { type: 'bundlePolicy', bundle: 'role-lead', permissions: ['calls:answer', NEW_ID] },
    ])
  })

  it('a confirmation is refused, with nothing signed, when what is left to sign is not what the admin was shown', async () => {
    const st = stateAt(undefined, EVERYTHING)
    serve([{ bundle: 'role-lead', permissions: ['calls:answer'] }])
    const plan = await reviewCatalogUpgrade(st, SIGNER)
    if (!plan) throw new Error('nothing to review')
    // Between the look and the click, the server widens what it names.
    growthToLead()
    await expect(confirmCatalogUpgrade(st.hub, SIGNER, plan)).rejects.toBeInstanceOf(HubCatalogUpgradeChangedError)
    expect(chain.landed).toEqual([])
  })

  it('in a chain already at the new version, an admin re-signs the bundles still behind, with no second catalog link', async () => {
    const st = stateAt(2, [...ADMIN, NEW_ID].sort())
    serve([
      { bundle: 'role-lead-admin', permissions: [...ADMIN, NEW_ID] },
      { bundle: 'role-lead', permissions: ['calls:answer', NEW_ID] },
    ])
    const plan = await reviewCatalogUpgrade(st, SIGNER)
    if (!plan) throw new Error('nothing to review')
    expect(catalogPlanIntents(st, SIGNER, plan)).toEqual([
      { type: 'bundlePolicy', bundle: 'role-lead-admin', permissions: [...ADMIN, NEW_ID].sort() },
      { type: 'bundlePolicy', bundle: 'role-lead', permissions: ['calls:answer', NEW_ID] },
    ])
  })

  it('re-signs a bundle that gained nothing, so a finished upgrade leaves no bundle behind', async () => {
    const st = stateAt(undefined)
    serve([
      { bundle: 'role-lead-admin', permissions: ADMIN },
      { bundle: 'role-lead', permissions: ['calls:answer'] },
    ])
    const plan = await reviewCatalogUpgrade(st, SIGNER)
    if (!plan) throw new Error('nothing to review')
    expect(catalogPlanIntents(st, SIGNER, plan)).toContainEqual({ type: 'bundlePolicy', bundle: 'role-lead', permissions: ['calls:answer'] })
  })

  it('leaves a custom bundle as it is when the server names anything but growth for it, and tells the admin so', async () => {
    const st = stateAt(undefined, [...ADMIN, NEW_ID].sort())
    serve([
      { bundle: 'role-lead-admin', permissions: [...ADMIN, NEW_ID] },
      // `notes:read-all` is a version-1 id: adding it is a role edit, not growth.
      { bundle: 'role-lead', permissions: ['calls:answer', 'notes:read-all', NEW_ID] },
    ])
    const plan = await reviewCatalogUpgrade(st, SIGNER)
    if (!plan) throw new Error('nothing to review')
    expect(catalogPlanIntents(st, SIGNER, plan).map(i => (i.type === 'bundlePolicy' ? i.bundle : i.type))).toEqual(['catalogUpgrade', 'role-lead-admin'])
    expect(plan.left).toEqual(['role-lead'])
    // A bundle left out that the admin was not told about is not confirmed past them.
    await expect(confirmCatalogUpgrade(st.hub, SIGNER, { ...plan, left: [] })).rejects.toBeInstanceOf(HubCatalogUpgradeChangedError)
    expect(chain.landed).toEqual([])
  })

  it('refuses to re-sign a bundle with a new permission the signer will not itself hold', async () => {
    // The server names no growth for the signer's own bundle, but gives the
    // other bundle the new id: this device would grant what it lacks.
    const st = stateAt(undefined)
    serve([
      { bundle: 'role-lead-admin', permissions: ADMIN },
      { bundle: 'role-lead', permissions: ['calls:answer', NEW_ID] },
    ])
    const plan = await reviewCatalogUpgrade(st, SIGNER)
    if (!plan) throw new Error('nothing to review')
    expect(() => catalogPlanIntents(st, SIGNER, plan)).toThrow(`will not hold: ${NEW_ID}`)
  })

  it('refuses custom sets the server expanded at a version other than the one being adopted', async () => {
    const st = stateAt(undefined)
    serve([], 1)
    await expect(reviewCatalogUpgrade(st, SIGNER)).rejects.toThrow(/catalogue 1, not the 2/)
  })

  it('signs nothing in a chain whose bundles are all at the shipped catalogue', async () => {
    const st = stateAt(2, ADMIN, 2)
    expect(shippedCatalogPlan(st, SIGNER)).toBeNull()
    expect(await reviewCatalogUpgrade(st, SIGNER)).toBeNull()
    expect(unattendedCatalogIntents(st, SIGNER)).toEqual([])
    expect(chain.asked).toEqual([])
  })

  it('refuses by name, rather than answering "nothing to do", when work is left that the signer may not sign', async () => {
    await expect(reviewCatalogUpgrade(stateAt(undefined, ['notes:read-all', 'settings:manage']), SIGNER)).rejects.toBeInstanceOf(HubCatalogUpgradeBlockedError)
    expect(() => shippedCatalogPlan(stateAt(2, ['notes:read-all', 'settings:manage']), SIGNER)).toThrow(HubCatalogUpgradeBlockedError)
    expect(chain.asked).toEqual([])
  })

  it('the adopt-catalog job applies only to unattended work; an upgrade with a custom bundle behind is the admin\'s', () => {
    expect(adoptCatalog.applies(stateAt(undefined), SIGNER)).toBe(false)
    expect(catalogUpgradeAwaitsAdmin(stateAt(undefined), SIGNER)).toBe(true)
    // The half-done upgrade: the chain is at 2, its bundles are not.
    expect(catalogUpgradeAwaitsAdmin(stateAt(2), SIGNER)).toBe(true)
    expect(catalogUpgradeAwaitsAdmin(stateAt(2, ADMIN, 2), SIGNER)).toBe(false)
    expect(catalogUpgradeAwaitsAdmin(stateAt(undefined), OTHER)).toBe(false)
  })
})
