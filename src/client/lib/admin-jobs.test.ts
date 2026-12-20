/**
 * The admin-client job runner's first job (#3133, #3142): signing pending
 * members in. What is under test is the job's decision against the verified
 * state and the inviter-signed records the crate verified; the signing and the
 * compare-and-set are appendIntents' (hub-chain.test.ts), and the records'
 * verdicts are the crate's (hub-invite.json vectors).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubChainState, HubInviteVerified, LinkIntent, SignedHubInvite } from '@protocol/schemas/hub-chain'

const ADMIN = 'a'.repeat(64)
const INVITER = 'c'.repeat(64)
const BUNDLE_PERMS: Record<string, string[]> = {
  'role-volunteer': ['calls:answer'],
  'role-reviewer': ['notes:read-own'],
  'role-hub-admin': ['hubs:manage-members', 'notes:read-all', 'settings:manage'],
  'role-reader': ['notes:read-all'],
  'role-history': ['calls:read-history'],
}
const INVITEE = 'b'.repeat(64)

type Pending = { pubkey: string; bundles: string[]; invitedBy: string | null; createdAt: string; invites: SignedHubInvite[] }

const mocks = vi.hoisted(() => ({
  pending: [] as unknown[],
  /** Records the crate refuses, by `sig`. */
  refused: new Set<string>(),
  state: undefined as unknown,
  decided: [] as unknown[],
  status: { kind: 'verified' } as { kind: string; verified?: unknown },
  loadFails: null as Error | null,
  /**
   * The heads appendIntents re-reads after the job started, in order — each a
   * lost head race but the last. Empty: the head did not move, and the decide
   * callback sees `state`, the one the job reviewed.
   */
  heads: [] as unknown[],
  ran: [] as string[],
  erased: [] as string[],
  /** The erased members whose revoke the server refuses. */
  refusedRevokes: new Set<string>(),
  /** The erasure-driven revokes shown on this device, as `hub:user`. */
  noticed: [] as string[],
  /**
   * The members signed in through `signMemberIn` — whose grants it appends and
   * then, in the same hold, rotates every group they are the first member of.
   */
  signedIn: [] as string[],
}))

vi.mock('./api', () => ({
  getPendingMembers: vi.fn(async () => ({ members: mocks.pending })),
  getErasedMembers: vi.fn(async () => ({ members: mocks.erased })),
}))
vi.mock('./group-keys', () => ({
  grantPendingEpochs: vi.fn(async (hub: string) => { mocks.ran.push(`grant:${hub}`); return 0 }),
  rewrapStaleHeaders: vi.fn(async (hub: string) => { mocks.ran.push(`rewrap:${hub}`); return { replaced: 0, pending: 0 } }),
  nextGroupEpochLink: vi.fn(async () => { mocks.ran.push('nextGroupEpochLink'); return null }),
  nextOwnUserGroupLink: vi.fn(async () => { mocks.ran.push('nextOwnUserGroupLink'); return null }),
  missingRotationPolicies: vi.fn(() => [{ type: 'rotationPolicy', group: 'c'.repeat(32), periodDays: 7 }]),
  noteErasureRevoked: vi.fn(async (hub: string, user: string) => { mocks.noticed.push(`${hub}:${user}`) }),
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
  // The crate's verdict on each record: a record verifies unless it is `refused`.
  verifyInviteRecords: vi.fn(async (_hub: string, invites: readonly SignedHubInvite[]) =>
    invites.map((i): HubInviteVerified | null => mocks.refused.has(i.sig)
      ? null
      : { hub: i.hub, inviter: i.inviter, inviteCodeHash: i.inviteCodeHash, bundles: i.bundles, anchor: i.anchor })),
  // Like the real one, every attempt re-reads the head and decides afresh; what
  // the LAST attempt decides is what is signed.
  appendIntents: vi.fn(async (_hub: string, _signer: string, decide: (v: { state: HubChainState }) => LinkIntent[]) => {
    await decideAndSign(decide)
  }),
  // appendIntents, then the same-hold first-member rotation (hub-chain.test.ts
  // proves the rotation; here, that the job signs the member in through it).
  signMemberIn: vi.fn(async (_hub: string, _signer: string, member: string, decide: (v: { state: HubChainState }) => LinkIntent[]) => {
    const signed = await decideAndSign(decide)
    if (signed.some(i => i.type === 'roleGrant' && i.user === member)) mocks.signedIn.push(member)
  }),
}))

async function decideAndSign(decide: (v: { state: HubChainState }) => LinkIntent[]): Promise<LinkIntent[]> {
  const heads = mocks.heads.length > 0 ? mocks.heads : [mocks.state]
  let signed: LinkIntent[] = []
  for (const state of heads) signed = await decide({ state: state as HubChainState })
  if (signed.some(i => 'user' in i && mocks.refusedRevokes.has(i.user as string))) throw new Error('chain_last_admin')
  mocks.decided.push(signed)
  return signed
}

const { ADMIN_JOBS, adoptCatalog, approvePendingMember, completeFounding, maintainOwnUserGroup, grantPendingEpochsJob, maintainGroups, reviewPendingMembers, rewrapStaleHeadersJob, revokeErasedMembers, runAdminJobs: runAll, signPendingMembers } = await import('./admin-jobs')
/** The signPendingMembers tests run that job alone; the stage-2 jobs have their own below. */
const runAdminJobs = (hubs: string[], signer: string) => runAll(hubs, signer, [signPendingMembers])
const { ApiError, NetworkError, NoSessionError } = await import('./api/client')

let codes = 0
/** A record for a code of its own: a code has one redeemer, so no two fixtures share a hash. */
function record(bundles: string[], sig = `sig-${bundles.join('+')}`): SignedHubInvite {
  return {
    hub: 'hub-1',
    inviteCodeHash: String(++codes).padStart(64, '0'),
    bundles,
    anchor: { seq: 4, hash: '2'.repeat(64) },
    inviter: INVITER,
    inviterUserHead: { seq: 1, hash: '3'.repeat(64) },
    inviterDevice: INVITER,
    sig,
  }
}

/** A pending member the server lists with `bundles`, backed by one signed record per element of `records`. */
function pendingOf(bundles: string[], records: SignedHubInvite[] = [record(bundles)]): Pending {
  return { pubkey: INVITEE, bundles, invitedBy: INVITER, createdAt: '', invites: records }
}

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

const ALL = ['hubs:manage-members', 'notes:read-all', 'settings:manage', 'calls:answer', 'calls:read-history', 'notes:read-own']

beforeEach(() => {
  mocks.pending = [pendingOf(['role-volunteer', 'role-reviewer'])]
  mocks.refused = new Set()
  mocks.decided = []
  mocks.status = { kind: 'verified' }
  mocks.loadFails = null
  mocks.heads = []
  mocks.ran = []
  mocks.erased = []
  mocks.refusedRevokes = new Set()
  mocks.noticed = []
  mocks.signedIn = []
})

describe('signPendingMembers', () => {
  it('a device that manages roles grants each bundle a verified record names that the chain defines and the invitee lacks', async () => {
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members', 'calls:answer', 'notes:read-own'], defined: ['role-volunteer', 'role-reviewer'], inviteeHolds: ['role-reviewer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[{ type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' }]])
  })

  // #2961 invariant 11: the admin client that signs a group's first member in
  // rotates it in the same pass (signMemberIn; proven in hub-chain.test.ts).
  it('signs the member in through signMemberIn, which rotates a group the grant gives its first member', async () => {
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members', 'calls:answer', 'notes:read-own'], defined: ['role-volunteer', 'role-reviewer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.signedIn).toEqual([INVITEE])
  })

  it('grants nothing while an invited bundle is no longer defined', async () => {
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members', 'calls:answer', 'notes:read-own'], defined: ['role-volunteer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([])
  })

  it('never signs unattended a member with no inviter signature, or one the crate refused', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    mocks.pending = [pendingOf(['role-volunteer'], [])]
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided, 'no record at all: a server fabricated the member').toEqual([])
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.refused = new Set(['sig-role-volunteer'])
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided, 'a record the crate refused').toEqual([])
  })

  it('signs only what a verified record names: a bundle the server added to the list is not signed', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer', 'role-reviewer'] })
    // The server's list says volunteer + reviewer; the inviter signed only volunteer.
    mocks.pending = [pendingOf(['role-reviewer', 'role-volunteer'], [record(['role-volunteer'])])]
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[{ type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' }]])
  })

  it('a member any of whose records the crate refused is unverified, whatever the others say', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer', 'role-reviewer'] })
    mocks.pending = [pendingOf(['role-reviewer', 'role-volunteer'], [record(['role-volunteer']), record(['role-reviewer'])])]
    mocks.refused = new Set(['sig-role-reviewer'])
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([])
  })

  it('signs neither of two members whose pending lists carry the same invite record: a code has one redeemer', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    const shared = record(['role-volunteer'])
    mocks.pending = [pendingOf(['role-volunteer'], [shared]), { ...pendingOf(['role-volunteer'], [shared]), pubkey: 'd'.repeat(64) }]
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([])
  })

  it("never auto-grants role management or a reader-purpose permission, even on a verified record", async () => {
    for (const bundle of ['role-hub-admin', 'role-reader', 'role-history']) {
      mocks.pending = [pendingOf([bundle])]
      mocks.decided = []
      mocks.state = stateWith({ adminPerms: ALL, defined: [bundle] })
      await runAdminJobs(['hub-1'], ADMIN)
      expect(mocks.decided, bundle).toEqual([])
    }
  })

  // The review sorts the member from the state the job started with; a policy
  // link can land before the grant is signed. The decision must be made again
  // on the head the grant is signed on — not carried over from the review.
  it('signs nothing unattended when a bundle is widened to a reader purpose or role management between the review and the append', async () => {
    for (const widened of [['calls:answer', 'notes:read-all'], ['calls:answer', 'hubs:manage-members']]) {
      mocks.pending = [pendingOf(['role-volunteer'])]
      mocks.decided = []
      mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
      const atAppend = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
      atAppend.bundles[0].permissions = widened
      // Reviewed narrow; the head the grant would be signed on has it widened.
      mocks.heads = [atAppend]
      await runAdminJobs(['hub-1'], ADMIN)
      expect(mocks.decided, widened.join('+')).toEqual([[]])
    }
  })

  it('re-decides on every head a lost race re-reads: a widening that lands during the retries is not signed', async () => {
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    const widened = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    widened.bundles[0].permissions = ['calls:answer', 'calls:read-history']
    // First attempt: still narrow, and loses the head race. The retry reads the widened head.
    mocks.heads = [mocks.state, widened]
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[]])
  })

  it('still signs unattended when the head moved but the bundle stayed narrow', async () => {
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    mocks.heads = [mocks.state, stateWith({ adminPerms: ALL, defined: ['role-volunteer', 'role-reviewer'] })]
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([[{ type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' }]])
  })

  it('never auto-grants a permission the signer does not hold', async () => {
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.state = stateWith({ adminPerms: ['hubs:manage-members'], defined: ['role-volunteer'] })
    await runAdminJobs(['hub-1'], ADMIN)
    expect(mocks.decided).toEqual([])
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

describe('reviewPendingMembers', () => {
  it('sorts each pending member into unattended, approval or unverified, naming the inviters behind a verdict', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer', 'role-hub-admin'] })
    mocks.pending = [
      pendingOf(['role-volunteer']),
      { ...pendingOf(['role-hub-admin']), pubkey: 'd'.repeat(64) },
      { ...pendingOf(['role-volunteer'], []), pubkey: 'e'.repeat(64) },
    ]
    const reviews = await reviewPendingMembers('hub-1', mocks.state as HubChainState, ADMIN)
    expect(reviews.map(r => r.decision.kind)).toEqual(['unattended', 'approval', 'unverified'])
    expect(reviews[1].inviters).toEqual([INVITER])
    expect(reviews[2].inviters).toEqual([])
  })
})

describe('approvePendingMember', () => {
  it('signs the stronger bundles the job would not, for a member whose records verify', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-hub-admin', 'role-volunteer'] })
    mocks.pending = [pendingOf(['role-hub-admin', 'role-volunteer'])]
    await approvePendingMember('hub-1', ADMIN, INVITEE, ['role-volunteer', 'role-hub-admin'])
    expect(mocks.decided).toEqual([[
      { type: 'roleGrant', user: INVITEE, bundle: 'role-hub-admin' },
      { type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' },
    ]])
    // Through signMemberIn: a group these grants give its first member rotates in the same pass.
    expect(mocks.signedIn).toEqual([INVITEE])
  })

  it('signs nothing when the verified bundles are no longer the ones the admin looked at', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-hub-admin', 'role-volunteer'] })
    // The admin saw role-hub-admin alone; a second invite since added role-volunteer.
    mocks.pending = [pendingOf(['role-hub-admin', 'role-volunteer'])]
    await expect(approvePendingMember('hub-1', ADMIN, INVITEE, ['role-hub-admin'])).rejects.toThrow('changed since you looked')
    // ...and one that shrank is refused too.
    await expect(approvePendingMember('hub-1', ADMIN, INVITEE, ['role-hub-admin', 'role-reader', 'role-volunteer'])).rejects.toThrow('changed since you looked')
    expect(mocks.decided).toEqual([])
  })

  it('refuses a member with no valid inviter signature, and a hub that is not pending', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-hub-admin'] })
    mocks.pending = [pendingOf(['role-hub-admin'], [])]
    await expect(approvePendingMember('hub-1', ADMIN, INVITEE, ['role-hub-admin'])).rejects.toThrow('no valid inviter signature')
    await expect(approvePendingMember('hub-1', ADMIN, 'f'.repeat(64), [])).rejects.toThrow('Not a pending member')
    expect(mocks.decided).toEqual([])
  })

  it('refuses when the chain did not verify', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-hub-admin'] })
    mocks.status = { kind: 'fork' }
    await expect(approvePendingMember('hub-1', ADMIN, INVITEE, ['role-hub-admin'])).rejects.toThrow('not verified')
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

  it('run in production order: founding and catalog, removals and members, groups, grants, then re-wrap', () => {
    expect(ADMIN_JOBS.map(j => j.id)).toEqual([
      completeFounding.id, adoptCatalog.id, revokeErasedMembers.id, signPendingMembers.id, maintainGroups.id, maintainOwnUserGroup.id, grantPendingEpochsJob.id, rewrapStaleHeadersJob.id,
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

// Erasure signs no chain link: this job is what takes an erased member off the
// chain, which is what makes the groups they read "rotation pending" (Model 3).
describe('revokeErasedMembers', () => {
  const GONE = 'e'.repeat(64)
  const GONE_TOO = 'f'.repeat(64)
  function stateOf(perms: string[], members: [string, string[]][]): HubChainState {
    return {
      bootstrap: 0,
      founder: ADMIN,
      bundles: [],
      members: [
        { user: ADMIN, bundles: ['role-hub-admin'], permissions: perms },
        ...members.map(([user, bundles]) => ({ user, bundles, permissions: [] })),
      ],
    } as unknown as HubChainState
  }
  const revoke = () => runAll(['hub-1'], ADMIN, [revokeErasedMembers])

  it('revokes every bundle the verified chain shows each erased member holding, and no one else’s', async () => {
    mocks.state = stateOf(['hubs:manage-members'], [[GONE, ['role-volunteer', 'role-reviewer']], [INVITEE, ['role-volunteer']]])
    mocks.erased = [GONE]
    await revoke()
    expect(mocks.decided).toEqual([[
      { type: 'roleRevoke', user: GONE, bundle: 'role-reviewer' },
      { type: 'roleRevoke', user: GONE, bundle: 'role-volunteer' },
    ]])
    // Shown on this device: the server's audit entry is the server's to leave out.
    expect(mocks.noticed).toEqual([`hub-1:${GONE}`])
  })

  it('signs nothing for a listed member the head no longer holds: another admin device got there first', async () => {
    mocks.state = stateOf(['hubs:manage-members'], [])
    mocks.erased = [GONE]
    await revoke()
    expect(mocks.decided).toEqual([[]])
    // Nothing this device signed, so nothing to show.
    expect(mocks.noticed).toEqual([])
  })

  it('shows a revoke this device signed even when a lost race then finds the member gone', async () => {
    mocks.state = stateOf(['hubs:manage-members'], [[GONE, ['role-volunteer']]])
    mocks.heads = [mocks.state, stateOf(['hubs:manage-members'], [])]
    mocks.erased = [GONE]
    await revoke()
    expect(mocks.decided).toEqual([[]])
    // "The head moved" is the server's word too: it must not be what hides that
    // the server named this member erased and this device acted on it.
    expect(mocks.noticed).toEqual([`hub-1:${GONE}`])
  })

  it('never revokes this device’s own user, whatever the server lists', async () => {
    mocks.state = stateOf(['hubs:manage-members'], [])
    mocks.erased = [ADMIN]
    await revoke()
    expect(mocks.decided).toEqual([])
    expect(mocks.noticed).toEqual([])
  })

  it('does not run on a device whose user does not manage roles', async () => {
    mocks.state = stateOf(['calls:answer'], [[GONE, ['role-volunteer']]])
    mocks.erased = [GONE]
    await revoke()
    expect(mocks.decided).toEqual([])
  })

  it('a refused revoke is reported and does not leave the next erased member on the chain', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.state = stateOf(['hubs:manage-members'], [[GONE, ['role-volunteer']], [GONE_TOO, ['role-volunteer']]])
    mocks.erased = [GONE, GONE_TOO]
    mocks.refusedRevokes = new Set([GONE])
    await revoke()
    expect(mocks.decided).toEqual([[{ type: 'roleRevoke', user: GONE_TOO, bundle: 'role-volunteer' }]])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('revoke-erased-members'), expect.any(Error))
    // A refused append still shows what this device signed: some of it may have
    // landed, and a server refusing the rest must not be what hides it.
    expect(mocks.noticed).toEqual([`hub-1:${GONE}`, `hub-1:${GONE_TOO}`])
    error.mockRestore()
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

// Multi-hub axiom: a member hub's first chain check must not wait for another
// hub's jobs. A hub this device founded has a dozen reader groups to create,
// each on a fresh verification; checked one hub at a time, a new hub's chain
// was not checked for minutes behind them (offline-resilience.spec.ts, #3247).
describe('runAdminJobs across hubs', () => {
  it("checks every hub's chain before any hub's jobs run, so no hub's check waits on another's work", async () => {
    const { loadHubChain } = await import('./hub-chain')
    const checked = vi.mocked(loadHubChain)
    checked.mockClear()
    mocks.state = stateWith({ adminPerms: ALL, defined: [] })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const ran: string[] = []
    const slow = {
      id: 'slow',
      applies: () => true,
      async run(hubId: string) {
        ran.push(`start:${hubId}`)
        if (hubId === 'hub-1') await held
        ran.push(`end:${hubId}`)
      },
    }
    const run = runAll(['hub-1', 'hub-2', 'hub-3'], ADMIN, [slow])
    await vi.waitFor(() => expect(ran).toEqual(['start:hub-1']))
    // hub-1's jobs are still running: every other hub has been checked anyway.
    expect(checked.mock.calls.map(([hub]) => hub)).toEqual(['hub-1', 'hub-2', 'hub-3'])
    release()
    await run
    // The jobs themselves still run one hub at a time, in order.
    expect(ran).toEqual(['start:hub-1', 'end:hub-1', 'start:hub-2', 'end:hub-2', 'start:hub-3', 'end:hub-3'])
  })
})
