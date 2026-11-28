/**
 * The admin-client job runner's first job (#3133): signing pending members in.
 * What is under test is the job's decision against the verified state; the
 * signing and the compare-and-set are appendIntents' (hub-chain.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
}))

vi.mock('./api', () => ({ getPendingMembers: vi.fn(async () => ({ members: mocks.pending })) }))
vi.mock('./hub-chain', async importOriginal => ({
  ...(await importOriginal<typeof import('./hub-chain')>()),
  loadHubChain: vi.fn(async () => ({ ...mocks.status, verified: { state: mocks.state } })),
  appendIntents: vi.fn(async (_hub: string, _signer: string, decide: (v: { state: HubChainState }) => LinkIntent[]) => {
    mocks.decided.push(await decide({ state: mocks.state as HubChainState }))
  }),
}))

const { runAdminJobs } = await import('./admin-jobs')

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
