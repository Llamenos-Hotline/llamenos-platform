/**
 * The admin-client job runner's first job (#3133): signing pending members in.
 * What is under test is the job's decision against the verified state; the
 * signing and the compare-and-set are appendIntents' (hub-chain.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubChainState, LinkIntent } from '@protocol/schemas/hub-chain'

const ADMIN = 'a'.repeat(64)
const BUNDLE_PERMS: Record<string, string[]> = {
  'role-volunteer': ['calls:answer'],
  'role-reviewer': ['notes:read-own'],
  'role-hub-admin': ['hubs:manage-members', 'notes:read-all', 'settings:manage'],
  'role-reader': ['notes:read-all'],
  'role-history': ['calls:read-history'],
}
const INVITEE = 'b'.repeat(64)
const mocks = vi.hoisted(() => ({
  pending: [] as { pubkey: string; bundles: string[]; invitedBy: string | null; createdAt: string }[],
  state: undefined as unknown,
  decided: [] as unknown[],
  status: { kind: 'verified' } as { kind: string; verified?: unknown },
  loadFails: null as Error | null,
  ran: [] as string[],
}))

vi.mock('./api', () => ({ getPendingMembers: vi.fn(async () => ({ members: mocks.pending })) }))
vi.mock('./group-keys', () => ({
  grantPendingEpochs: vi.fn(async (hub: string) => { mocks.ran.push(`grant:${hub}`); return 0 }),
  rewrapStaleHeaders: vi.fn(async (hub: string) => { mocks.ran.push(`rewrap:${hub}`); return { replaced: 0, pending: 0 } }),
  nextGroupEpochLink: vi.fn(async () => { mocks.ran.push('nextGroupEpochLink'); return null }),
  nextOwnUserGroupLink: vi.fn(async () => { mocks.ran.push('nextOwnUserGroupLink'); return null }),
  missingRotationPolicies: vi.fn(() => [{ type: 'rotationPolicy', group: 'c'.repeat(32), periodDays: 7 }]),
}))
vi.mock('./hub-chain', async importOriginal => ({
  ...(await importOriginal<typeof import('./hub-chain')>()),
  appendKeyringLinks: vi.fn(async (_hub: string, _signer: string, next: (v: { state: HubChainState }, head: unknown) => Promise<unknown>) => {
    await next({ state: mocks.state as HubChainState }, { seq: 1, hash: '0'.repeat(64) })
  }),
  loadHubChain: vi.fn(async () => {
    if (mocks.loadFails) throw mocks.loadFails
    return { ...mocks.status, verified: { state: mocks.state } }
  }),
  appendIntents: vi.fn(async (_hub: string, _signer: string, decide: (v: { state: HubChainState }) => LinkIntent[]) => {
    mocks.decided.push(await decide({ state: mocks.state as HubChainState }))
  }),
}))

const { ADMIN_JOBS, createOwnUserGroup, grantPendingEpochsJob, maintainGroups, rewrapStaleHeadersJob, runAdminJobs: runAll, signPendingMembers } = await import('./admin-jobs')
/** The signPendingMembers tests run that job alone; the stage-2 jobs have their own below. */
const runAdminJobs = (hubs: string[], signer: string) => runAll(hubs, signer, [signPendingMembers])
const { ApiError, NetworkError, NoSessionError } = await import('./api/client')

function stateWith(opts: { adminPerms: string[]; defined: string[]; inviteeHolds?: string[] }): HubChainState {
  return {
    bootstrap: 0,
    founder: ADMIN,
    bundles: opts.defined.map(bundle => ({ bundle, permissions: BUNDLE_PERMS[bundle] ?? [], permsHash: '0'.repeat(64) })),
    members: [
      { user: ADMIN, bundles: ['role-hub-admin'], permissions: opts.adminPerms },
      ...(opts.inviteeHolds ? [{ user: INVITEE, bundles: opts.inviteeHolds, permissions: [] }] : []),
    ],
  } as unknown as HubChainState
}

beforeEach(() => {
  mocks.pending = [{ pubkey: INVITEE, bundles: ['role-volunteer', 'role-reviewer'], invitedBy: ADMIN, createdAt: '' }]
  mocks.decided = []
  mocks.status = { kind: 'verified' }
  mocks.loadFails = null
  mocks.ran = []
})

describe('signPendingMembers', () => {
  it('a device that manages roles grants each invited bundle the chain defines and the invitee lacks', async () => {
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members', 'calls:answer', 'notes:read-own'], defined: ['role-volunteer', 'role-reviewer'], inviteeHolds: ['role-reviewer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[{ type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' }]])
  })

  it('grants nothing while an invited bundle is no longer defined', async () => {
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members', 'calls:answer', 'notes:read-own'], defined: ['role-volunteer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[]])
  })

  it('never auto-grants role management or a reader-purpose permission: the pending list is the server\'s word', async () => {
    const all = ['hubs:manage-members', 'notes:read-all', 'settings:manage', 'calls:answer', 'calls:read-history']
    for (const bundle of ['role-hub-admin', 'role-reader', 'role-history']) {
      mocks.pending = [{ pubkey: INVITEE, bundles: [bundle], invitedBy: ADMIN, createdAt: '' }]
      mocks.decided = []
      mocks.state = stateWith({ adminPerms: all, defined: [bundle] })
      await runAdminJobs(['hub-1'], ADMIN)
      expect(mocks.decided, bundle).toEqual([[]])
    }
  })

  it('never auto-grants a permission the signer does not hold', async () => {
    mocks.pending = [{ pubkey: INVITEE, bundles: ['role-volunteer'], invitedBy: ADMIN, createdAt: '' }]
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members'], defined: ['role-volunteer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[]])
  })

  it('does not run at all on a device whose user does not manage roles', async () => {
    mocks.state = stateWith({ adminPerms: ['calls:answer'], defined: ['role-volunteer', 'role-reviewer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([])
  })

  it('does not run in a hub whose chain did not verify', async () => {
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members'], defined: ['role-volunteer', 'role-reviewer'] })
    mocks.status = { kind: 'fork' }
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([])
  })
})

describe('the stage-2 jobs (#2961)', () => {
  const MEMBER = 'd'.repeat(64)
  function stateFor(perms: string[], inHub = true): HubChainState {
    return {
      bootstrap: 0,
      founder: ADMIN,
      bundles: [],
      members: inHub ? [{ user: MEMBER, bundles: ['role-x'], permissions: perms }] : [],
      groups: [],
      rotations: [],
    } as unknown as HubChainState
  }

  it('run in dependency order: members, then groups, then grants, then the re-wrap', () => {
    expect(ADMIN_JOBS.map(j => j.id)).toEqual([
      signPendingMembers.id, maintainGroups.id, createOwnUserGroup.id, grantPendingEpochsJob.id, rewrapStaleHeadersJob.id,
    ])
  })

  it('a role manager keeps the groups current, declares the scheduled rotations, grants and re-wraps', async () => {
    mocks.state = stateFor(['hubs:manage-members'])
    await runAll(['hub-1'], MEMBER, [maintainGroups, grantPendingEpochsJob, rewrapStaleHeadersJob])
    expect(mocks.ran).toEqual(['nextGroupEpochLink', 'grant:hub-1', 'rewrap:hub-1'])
    expect(mocks.decided).toEqual([[{ type: 'rotationPolicy', group: 'c'.repeat(32), periodDays: 7 }]])
  })

  it('a member without role management creates only its own user group and grants only what it may', async () => {
    mocks.state = stateFor(['calls:answer'])
    await runAll(['hub-1'], MEMBER, ADMIN_JOBS.filter(j => j.id !== signPendingMembers.id))
    expect(mocks.ran).toEqual(['nextOwnUserGroupLink', 'grant:hub-1'])
    expect(mocks.decided).toEqual([])
  })

  it('a device whose user is not a member of the hub runs none of them', async () => {
    mocks.state = stateFor([], false)
    await runAll(['hub-1'], MEMBER, ADMIN_JOBS.filter(j => j.id !== signPendingMembers.id))
    expect(mocks.ran).toEqual([])
  })

  it('runs in every member hub, not only the active one (multi-hub axiom)', async () => {
    mocks.state = stateFor(['hubs:manage-members'])
    await runAll(['hub-1', 'hub-2'], MEMBER, [grantPendingEpochsJob])
    expect(mocks.ran).toEqual(['grant:hub-1', 'grant:hub-2'])
  })
})

describe('runAdminJobs reporting', () => {
  afterEach(() => vi.restoreAllMocks())

  // Offline, every chain check fails to reach the server. The jobs wait for the
  // next run by design: that is a deferral, and logging it as an error made the
  // desktop suite's console guard fail the offline spec (#3133 merge group).
  it('a chain check the server never answered (offline, or the session ended) is not an error', async () => {
    for (const unreached of [new NetworkError('Failed to fetch', new TypeError('Failed to fetch')), new NoSessionError('/hubs/hub-1/chain')]) {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
      mocks.loadFails = unreached
      mocks.state = stateWith({ adminPerms: ['hubs:manage-members', 'calls:answer', 'notes:read-own'], defined: ['role-volunteer', 'role-reviewer'] })
      await runAdminJobs(['hub-1'], ADMIN)
      expect(mocks.decided, unreached.name).toEqual([])
      expect(error, unreached.name).not.toHaveBeenCalled()
      expect(debug, unreached.name).toHaveBeenCalledWith(expect.stringContaining('could not check its chain'), unreached)
      vi.restoreAllMocks()
    }
  })

  it('a chain check the server answered with an error, or that failed locally, is still an error', async () => {
    for (const failure of [new ApiError(500, '{"error":"boom"}'), new Error('IPC hubChainCall failed')]) {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      mocks.loadFails = failure
      await runAdminJobs(['hub-1'], ADMIN)
      expect(mocks.decided).toEqual([])
      expect(error).toHaveBeenCalledWith(expect.stringContaining('could not check its chain'), failure)
      vi.restoreAllMocks()
    }
  })
})
