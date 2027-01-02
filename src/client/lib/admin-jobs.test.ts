/**
 * The admin-client job runner and an admin's decision on pending members
 * (#3133, #3142, #3247). What is under test is what is decided against the
 * verified state and the inviter-signed records the crate verified; the signing
 * and the compare-and-set are appendIntents' (hub-chain.test.ts), and the
 * records' verdicts are the crate's (hub-invite.json vectors).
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
  /** The hubs on a restore hold, as their last chain read said (#3729 rule 7). */
  held: new Set<string>(),
}))

vi.mock('./api', () => ({
  getPendingMembers: vi.fn(async () => ({ members: mocks.pending })),
  getErasedMembers: vi.fn(async () => ({ members: mocks.erased })),
}))
vi.mock('./group-keys', () => ({
  grantPendingEpochs: vi.fn(async (hub: string) => { mocks.ran.push(`grant:${hub}`); return 0 }),
  rewrapStaleHeaders: vi.fn(async (hub: string, opts?: { adminOnly?: string }) => { mocks.ran.push(opts?.adminOnly ? `rewrap-admin-add:${opts.adminOnly}:${hub}` : `rewrap:${hub}`); return { replaced: 0, pending: 0 } }),
  nextGroupEpochLink: vi.fn(async () => { mocks.ran.push('nextGroupEpochLink'); return null }),
  nextMemberRemovalEpochLink: vi.fn(async () => { mocks.ran.push('nextMemberRemovalEpochLink'); return null }),
  nextGrantReportLink: vi.fn(async () => { mocks.ran.push('nextGrantReportLink'); return null }),
  nextOwnUserGroupLink: vi.fn(async () => { mocks.ran.push('nextOwnUserGroupLink'); return null }),
  missingRotationPolicies: vi.fn(() => [{ type: 'rotationPolicy', group: 'c'.repeat(32), periodDays: 7 }]),
  noteErasureRevoked: vi.fn(async (hub: string, user: string) => { mocks.noticed.push(`${hub}:${user}`) }),
}))
vi.mock('./hub-chain', async importOriginal => ({
  ...(await importOriginal<typeof import('./hub-chain')>()),
  appendKeyringLinks: vi.fn(async (_hub: string, _signer: string, next: (v: { state: HubChainState }, head: unknown) => Promise<unknown>) => {
    await next({ state: mocks.state as HubChainState }, { seq: 1, hash: '0'.repeat(64) })
  }),
  hubRestoreHeld: vi.fn((hub: string) => mocks.held.has(hub)),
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

const { ADMIN_JOBS, adoptCatalog, approvePendingMember, completeFounding, maintainOwnUserGroup, grantPendingEpochsJob, maintainGroups, reviewPendingMembers, reportUnopenableGrant, rotateAfterRemoval, rewrapStaleHeadersJob, revokeErasedMembers, runAdminJobs: runAll, adminJobsSettled, requestAdminJobs, startAdminJobScheduler } = await import('./admin-jobs')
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

/** A bundle's definition, its hash standing in for the crate's: one per permission set. */
const defined = (bundle: string, permissions: string[]) => ({ bundle, permissions, permsHash: `hash-of:${[...permissions].sort().join(',')}` })

function stateWith(opts: { adminPerms: string[]; defined: string[]; inviteeHolds?: string[] }): HubChainState {
  return {
    bootstrap: 0,
    founder: ADMIN,
    bundles: opts.defined.map(bundle => defined(bundle, BUNDLE_PERMS[bundle] ?? [])),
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

describe('a pending member is signed in only by an admin (#3247)', () => {
  // Every member reads what is sealed to `members`, and which key redeemed an
  // invite is the server's answer: no run of the jobs may act on it.
  it('no job signs one in, however plain the role and whatever the inviter signed', async () => {
    mocks.state = {
      ...stateWith({ adminPerms: ALL, defined: ['role-volunteer', 'role-reviewer'] }),
      groups: [],
      rotations: [],
    }
    for (const bundles of [['role-volunteer'], ['role-reviewer', 'role-volunteer']]) {
      mocks.pending = [pendingOf(bundles)]
      await runAll(['hub-1'], ADMIN)
    }
    expect(mocks.ran).toContain('grant:hub-1')
    expect(mocks.signedIn).toEqual([])
    expect((mocks.decided as LinkIntent[][]).flat().filter(i => i.type === 'roleGrant')).toEqual([])
  })
})

describe('reviewPendingMembers', () => {
  const kinds = async () => (await reviewPendingMembers('hub-1')).map(r => r.decision)

  it('asks for approval of every verified member, plain role or strong, naming the inviters behind it', async () => {
    mocks.pending = [
      pendingOf(['role-volunteer']),
      { ...pendingOf(['role-hub-admin']), pubkey: 'd'.repeat(64) },
      { ...pendingOf(['role-volunteer'], []), pubkey: 'e'.repeat(64) },
    ]
    const reviews = await reviewPendingMembers('hub-1')
    expect(reviews.map(r => r.decision.kind)).toEqual(['approval', 'approval', 'unverified'])
    expect(reviews[0].inviters).toEqual([INVITER])
    expect(reviews[1].inviters).toEqual([INVITER])
    expect(reviews[2].inviters).toEqual([])
  })

  it('a member with no inviter signature, or one the crate refused, is unverified', async () => {
    mocks.pending = [pendingOf(['role-volunteer'], [])]
    expect(await kinds(), 'no record at all: a server fabricated the member').toEqual([{ kind: 'unverified' }])
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.refused = new Set(['sig-role-volunteer'])
    expect(await kinds(), 'a record the crate refused').toEqual([{ kind: 'unverified' }])
  })

  it('names only what a verified record names: a bundle the server added to the list is not offered', async () => {
    mocks.pending = [pendingOf(['role-reviewer', 'role-volunteer'], [record(['role-volunteer'])])]
    expect(await kinds()).toEqual([{ kind: 'approval', bundles: ['role-volunteer'] }])
  })

  it('a member any of whose records the crate refused is unverified, whatever the others say', async () => {
    mocks.pending = [pendingOf(['role-reviewer', 'role-volunteer'], [record(['role-volunteer']), record(['role-reviewer'])])]
    mocks.refused = new Set(['sig-role-reviewer'])
    expect(await kinds()).toEqual([{ kind: 'unverified' }])
  })

  it('two members whose pending lists carry the same invite record are both unverified: a code has one redeemer', async () => {
    const shared = record(['role-volunteer'])
    mocks.pending = [pendingOf(['role-volunteer'], [shared]), { ...pendingOf(['role-volunteer'], [shared]), pubkey: 'd'.repeat(64) }]
    expect(await kinds()).toEqual([{ kind: 'unverified' }, { kind: 'unverified' }])
  })
})

describe('approvePendingMember', () => {
  it('signs exactly the bundles the verified records name, skipping one they already hold', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-hub-admin', 'role-volunteer'] })
    mocks.pending = [pendingOf(['role-hub-admin', 'role-volunteer'])]
    await approvePendingMember('hub-1', ADMIN, INVITEE, ['role-volunteer', 'role-hub-admin'])
    expect(mocks.decided).toEqual([[
      { type: 'roleGrant', user: INVITEE, bundle: 'role-hub-admin' },
      { type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' },
    ]])
    // Through signMemberIn: a group these grants give its first member rotates in the same pass.
    expect(mocks.signedIn).toEqual([INVITEE])
    mocks.decided = []
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-hub-admin', 'role-volunteer'], inviteeHolds: ['role-volunteer'] })
    await approvePendingMember('hub-1', ADMIN, INVITEE, ['role-volunteer', 'role-hub-admin'])
    expect(mocks.decided).toEqual([[{ type: 'roleGrant', user: INVITEE, bundle: 'role-hub-admin' }]])
  })

  // The admin approved what the bundle granted when it was reviewed; a policy
  // link can land before the grant is signed. Decided again on every head.
  it.each([
    ['the head the grant would be signed on', () => [redefined()]],
    ['a head a lost race re-reads', () => [mocks.state, redefined()]],
  ])('signs nothing when a bundle was redefined by %s', async (_name, heads) => {
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    mocks.heads = heads()
    await expect(approvePendingMember('hub-1', ADMIN, INVITEE, ['role-volunteer'])).rejects.toThrow('changed since you looked')
    expect(mocks.decided).toEqual([])
    expect(mocks.signedIn).toEqual([])
  })
  const redefined = (): HubChainState => ({ ...stateWith({ adminPerms: ALL, defined: [] }), bundles: [defined('role-volunteer', ['calls:answer', 'notes:read-all'])] }) as HubChainState

  it('still signs when the head moved but the approved bundle did not change', async () => {
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    mocks.heads = [mocks.state, stateWith({ adminPerms: ALL, defined: ['role-volunteer', 'role-reviewer'] })]
    await approvePendingMember('hub-1', ADMIN, INVITEE, ['role-volunteer'])
    expect(mocks.decided).toEqual([[{ type: 'roleGrant', user: INVITEE, bundle: 'role-volunteer' }]])
  })

  it('signs nothing on a head where this device no longer manages roles', async () => {
    mocks.pending = [pendingOf(['role-volunteer'])]
    mocks.state = stateWith({ adminPerms: ALL, defined: ['role-volunteer'] })
    mocks.heads = [stateWith({ adminPerms: ['calls:answer'], defined: ['role-volunteer'] })]
    await approvePendingMember('hub-1', ADMIN, INVITEE, ['role-volunteer'])
    expect(mocks.decided).toEqual([[]])
    expect(mocks.signedIn).toEqual([])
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
  function stateFor(perms: string[], inHub = true, groups: Array<{ group?: string; kind: string; subject: string; members: string[] }> = []): HubChainState {
    return {
      bootstrap: 0,
      founder: ADMIN,
      bundles: [],
      members: inHub ? [{ user: MEMBER, bundles: ['role-x'], permissions: perms }] : [],
      groups,
      rotations: [],
    } as unknown as HubChainState
  }

  it('run in production order: founding and catalog, removals, groups, grants, then re-wrap', () => {
    expect(ADMIN_JOBS.map(j => j.id)).toEqual([
      completeFounding.id, adoptCatalog.id, revokeErasedMembers.id, maintainGroups.id, rotateAfterRemoval.id, reportUnopenableGrant.id, maintainOwnUserGroup.id, grantPendingEpochsJob.id, rewrapStaleHeadersJob.id,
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
    await runAll(['hub-1'], MEMBER, ADMIN_JOBS)
    // It also looks for a removal rotation that is its to sign as a member of
    // the group (#3609): the crate names those, and signs no other.
    expect(mocks.ran).toEqual(['nextMemberRemovalEpochLink', 'nextGrantReportLink', 'nextOwnUserGroupLink', 'grant:hub-1'])
    expect(mocks.decided).toEqual([])
  })

  it('any member looks for the removal rotation a removal left pending (#3609)', async () => {
    mocks.state = stateFor(['calls:answer'])
    await runAll(['hub-1'], MEMBER, [rotateAfterRemoval])
    expect(mocks.ran).toEqual(['nextMemberRemovalEpochLink'])
    mocks.ran.length = 0
    mocks.state = stateFor([], false)
    await runAll(['hub-1'], MEMBER, [rotateAfterRemoval])
    expect(mocks.ran).toEqual([])
  })

  it('any member looks for a grant of theirs that did not open, to report it (#3609 ruling)', async () => {
    mocks.state = stateFor(['calls:answer'])
    await runAll(['hub-1'], MEMBER, [reportUnopenableGrant])
    expect(mocks.ran).toEqual(['nextGrantReportLink'])
    mocks.ran.length = 0
    mocks.state = stateFor([], false)
    await runAll(['hub-1'], MEMBER, [reportUnopenableGrant])
    expect(mocks.ran).toEqual([])
  })

  it("a responder runs the re-wrap pass for the mirror case's admin add only, never as a role manager (#3716)", async () => {
    mocks.state = stateFor(['conversations:claim-sms', 'conversations:read-assigned'], true, [
      { group: 'a'.repeat(32), kind: 'purpose', subject: 'admin', members: [ADMIN] },
      { group: 'b'.repeat(32), kind: 'purpose', subject: 'perm:conversations:claim-sms', members: [MEMBER] },
    ])
    await runAll(['hub-1'], MEMBER, [rewrapStaleHeadersJob])
    expect(mocks.ran).toEqual([`rewrap-admin-add:${'a'.repeat(32)}:hub-1`])
  })

  it('a member the route does not serve runs no re-wrap pass', async () => {
    mocks.state = stateFor(['calls:answer'], true, [{ kind: 'purpose', subject: 'perm:conversations:claim-sms', members: ['f'.repeat(64)] }])
    await runAll(['hub-1'], MEMBER, [rewrapStaleHeadersJob])
    expect(mocks.ran).toEqual([])
  })

  it('an assignee who is no longer a responder still runs the admin add: the job runs for every device the route serves (#4034 review F4)', async () => {
    mocks.state = stateFor(['conversations:read-assigned'], true, [
      { group: 'a'.repeat(32), kind: 'purpose', subject: 'admin', members: [ADMIN] },
      { group: 'b'.repeat(32), kind: 'purpose', subject: 'perm:conversations:claim-sms', members: [] },
    ])
    await runAll(['hub-1'], MEMBER, [rewrapStaleHeadersJob])
    expect(mocks.ran).toEqual([`rewrap-admin-add:${'a'.repeat(32)}:hub-1`])
  })

  it('a responders-group member the route refuses (no conversation read permission) runs no re-wrap pass (#4034 review F4)', async () => {
    mocks.state = stateFor(['conversations:claim-sms'], true, [
      { group: 'a'.repeat(32), kind: 'purpose', subject: 'admin', members: [ADMIN] },
      { group: 'b'.repeat(32), kind: 'purpose', subject: 'perm:conversations:claim-sms', members: [MEMBER] },
    ])
    await runAll(['hub-1'], MEMBER, [rewrapStaleHeadersJob])
    expect(mocks.ran).toEqual([])
  })

  it('a device whose user is not a member of the hub runs none of them', async () => {
    mocks.state = stateFor([], false)
    await runAll(['hub-1'], MEMBER, ADMIN_JOBS)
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
      await runAll(['hub-1'], ADMIN)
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
      await runAll(['hub-1'], ADMIN)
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

// #3729 rule 7: a hub on a restore hold may hold a short chain this device
// takes for current (one offline since the backup does), so no job signs
// anything in it until a role manager lifts the hold.
describe('runAdminJobs under a restore hold', () => {
  afterEach(() => mocks.held.clear())

  it('runs no job in a held hub, and every job in the hub beside it', async () => {
    mocks.state = stateWith({ adminPerms: ALL, defined: [] })
    mocks.held.add('hub-1')
    const ran: string[] = []
    const job = { id: 'probe', applies: () => true, async run(hubId: string) { ran.push(hubId) } }
    await runAll(['hub-1', 'hub-2'], ADMIN, [job])
    expect(ran).toEqual(['hub-2'])
    mocks.held.clear()
    await runAll(['hub-1'], ADMIN, [job])
    expect(ran).toEqual(['hub-2', 'hub-1'])
  })
})

// The runner's queue for an unlocked session (components/admin-job-runner.tsx,
// #4069): one run at a time, process-wide. A request made during a run joins
// the next one; a second run beside the first would double the background's
// share of every hub queue and of the network.
describe('the admin job scheduler', () => {
  function probe(id: string) {
    const ran: string[] = []
    const holds = new Map<string, () => void>()
    let live = 0
    let maxLive = 0
    const job = {
      id,
      applies: () => true,
      async run(hubId: string) {
        live++
        maxLive = Math.max(maxLive, live)
        ran.push(`${id}:${hubId}`)
        if (holds.has(hubId)) await new Promise<void>(resolve => { holds.set(hubId, resolve) })
        live--
      },
    }
    return { job, ran, hold: (hub: string) => holds.set(hub, () => {}), release: (hub: string) => { holds.get(hub)!(); holds.delete(hub) }, maxLive: () => maxLive }
  }
  beforeEach(() => { mocks.state = stateWith({ adminPerms: ALL, defined: [] }) })

  it('a request made while a run is in flight joins the next run, and a hub asked for in full and for grants runs once, in full', async () => {
    const all = probe('all')
    const grants = probe('grants')
    const s = startAdminJobScheduler(ADMIN, { all: [all.job], grants: [grants.job] })
    all.hold('hub-1')
    s.request(['hub-1', 'hub-2'], 'all')
    await vi.waitFor(() => expect(all.ran).toEqual(['all:hub-1']))
    s.request(['hub-3'], 'all')
    s.request(['hub-3', 'hub-4'], 'grants')
    all.release('hub-1')
    await adminJobsSettled()
    expect(all.ran).toEqual(['all:hub-1', 'all:hub-2', 'all:hub-3'])
    expect(grants.ran).toEqual(['grants:hub-4'])
    expect(all.maxLive()).toBe(1)
    s.stop()
  })

  it('stop drops what is queued and ends the run in flight at its next step', async () => {
    const all = probe('all')
    const s = startAdminJobScheduler(ADMIN, { all: [all.job], grants: [] })
    all.hold('hub-1')
    s.request(['hub-1', 'hub-2'], 'all')
    await vi.waitFor(() => expect(all.ran).toEqual(['all:hub-1']))
    s.request(['hub-3'], 'all')
    s.stop()
    all.release('hub-1')
    await adminJobsSettled()
    expect(all.ran).toEqual(['all:hub-1'])
    s.request(['hub-4'], 'all')
    await adminJobsSettled()
    expect(all.ran).toEqual(['all:hub-1'])
  })

  it("a new session's first run starts only once the last session's run has ended: never two at once", async () => {
    const first = probe('first')
    const second = probe('second')
    const a = startAdminJobScheduler(ADMIN, { all: [first.job], grants: [] })
    first.hold('hub-1')
    a.request(['hub-1'], 'all')
    await vi.waitFor(() => expect(first.ran).toEqual(['first:hub-1']))
    // The lock and the next unlock come while the first session's step is in flight.
    a.stop()
    const b = startAdminJobScheduler(ADMIN, { all: [second.job], grants: [] })
    b.request(['hub-2'], 'all')
    // One turn of the event loop: every microtask the second run could take runs.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(second.ran).toEqual([])
    first.release('hub-1')
    await adminJobsSettled()
    expect(second.ran).toEqual(['second:hub-2'])
    b.stop()
  })

  // F2 of the #4073 review: the pages' requests (a role change, a deactivation,
  // a deletion, a founding) join the session's scheduler, never a run beside it.
  it("a page's request joins the unlocked session's scheduler, and is dropped once the session ends", async () => {
    const all = probe('all')
    const s = startAdminJobScheduler(ADMIN, { all: [all.job], grants: [] })
    all.hold('hub-1')
    s.request(['hub-1'], 'all')
    await vi.waitFor(() => expect(all.ran).toEqual(['all:hub-1']))
    requestAdminJobs(['hub-2'])
    all.release('hub-1')
    await adminJobsSettled()
    expect(all.ran).toEqual(['all:hub-1', 'all:hub-2'])
    expect(all.maxLive()).toBe(1)
    s.stop()
    requestAdminJobs(['hub-3'])
    await adminJobsSettled()
    expect(all.ran).toEqual(['all:hub-1', 'all:hub-2'])
  })

  it('an awaited run starts only once the scheduled run in flight has ended: one run at a time, process-wide', async () => {
    const all = probe('all')
    const direct = probe('direct')
    const s = startAdminJobScheduler(ADMIN, { all: [all.job], grants: [] })
    all.hold('hub-1')
    s.request(['hub-1'], 'all')
    await vi.waitFor(() => expect(all.ran).toEqual(['all:hub-1']))
    const run = runAll(['hub-2'], ADMIN, [direct.job])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(direct.ran).toEqual([])
    all.release('hub-1')
    await run
    expect(direct.ran).toEqual(['direct:hub-2'])
    s.stop()
  })
})
