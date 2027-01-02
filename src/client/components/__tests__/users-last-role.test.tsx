/**
 * Taking away a role that turns out to be the member's only one removes them from
 * the hub (#4311). The row may not know: another admin took their other role since
 * it was read. The hub's chain decides, so the page asks before it removes anyone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const HUB = 'hub-users'
const ME = 'a'.repeat(64)
// `packages/crypto/tests/fixtures/member-fingerprint.json`'s "alice": a real key.
const MEMBER = '69c145f315d29c172a18a318f530b389c0ce45eecd95eaa02ad69ca263e26df4'

const mocks = vi.hoisted(() => {
  class LastRoleError extends Error { held = ['role-volunteer'] }
  return { LastRoleError, change: vi.fn(), set: vi.fn(), toast: vi.fn() }
})

const member = { pubkey: MEMBER, name: 'Member', phone: '', roles: ['role-volunteer', 'role-reporter'], active: true }

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isAdmin: true, publicKey: ME }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: mocks.toast }) }))
vi.mock('@/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getActiveHub: () => HUB,
  listUsers: async () => ({ users: [member] }),
  listInvites: async () => ({ invites: [] }),
}))
vi.mock('@/lib/hub-chain', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/hub-chain')>()),
  LastRoleError: mocks.LastRoleError,
  changeMemberBundles: mocks.change,
  setMemberBundles: mocks.set,
}))
vi.mock('@/lib/admin-jobs', () => ({ requestAdminJobs: vi.fn() }))
vi.mock('@/lib/role-vocabulary', () => ({
  loadReadableRoles: async () => [
    { id: 'role-volunteer', displayName: 'Volunteer', permissions: [] },
    { id: 'role-reporter', displayName: 'Reporter', permissions: [] },
  ],
}))
vi.mock('@/lib/platform', async importOriginal => {
  const { memberKeyFingerprintMock } = await import('../../../../tests/mocks/member-fingerprint-mock')
  return {
    ...(await importOriginal<typeof import('@/lib/platform')>()),
    memberKeyFingerprint: async (pubkey: string) => memberKeyFingerprintMock(pubkey),
  }
})
vi.mock('@/components/pending-members-review', () => ({ PendingMembersReview: () => null }))
vi.mock('@/components/catalog-upgrade-review', () => ({ CatalogUpgradeReview: () => null }))
vi.mock('@/components/founding-review', () => ({ FoundingReview: () => null }))
vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children?: React.ReactNode }) => <a>{children}</a>,
}))

const { Route } = await import('@/routes/users')
const UsersPage = Route.options.component as React.ComponentType

/** What a landed change resolves with: the chain says the member holds `bundles`. */
const landed = (bundles: string[]) => ({
  verified: { state: { members: bundles.length ? [{ user: MEMBER, bundles }] : [] } },
  rekeyed: Promise.resolve(),
})

beforeEach(() => {
  mocks.change.mockReset()
  mocks.set.mockReset()
  mocks.toast.mockReset()
})
afterEach(cleanup)

/** Untick Volunteer in the member's role picker. */
async function takeVolunteer() {
  render(<UsersPage />)
  const picker = await screen.findByTestId('volunteer-row-role-select') as HTMLButtonElement
  await waitFor(() => expect(picker.disabled).toBe(false))
  fireEvent.click(picker)
  const option = (await screen.findAllByTestId('volunteer-row-role-option')).find(o => o.dataset.roleId === 'role-volunteer')!
  await act(async () => { fireEvent.click(option) })
}

describe('taking away the only role a member turns out to hold', () => {
  it('removes nobody until the admin confirms the removal', async () => {
    mocks.change.mockRejectedValue(new mocks.LastRoleError())
    mocks.set.mockResolvedValue(landed([]))
    await takeVolunteer()

    await screen.findByTestId('confirm-dialog')
    expect(mocks.set).not.toHaveBeenCalled()

    await act(async () => { fireEvent.click(screen.getByTestId('confirm-dialog-ok')) })
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith(HUB, ME, MEMBER, [])
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).toBeNull())
    expect(screen.getByTestId('volunteer-row-role-badge').textContent).toBe('\u2014')
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('removes nobody when the admin cancels', async () => {
    mocks.change.mockRejectedValue(new mocks.LastRoleError())
    await takeVolunteer()
    fireEvent.click(await screen.findByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).toBeNull())
    expect(mocks.set).not.toHaveBeenCalled()
    expect(screen.getByTestId('volunteer-row-role-badge').textContent).toBe('Volunteer')
  })

  it('asks nothing when the member keeps another role', async () => {
    mocks.change.mockResolvedValue(landed(['role-reporter']))
    await takeVolunteer()
    await waitFor(() => expect(screen.getByTestId('volunteer-row-role-badge').textContent).toBe('Reporter'))
    expect(screen.queryByTestId('confirm-dialog')).toBeNull()
  })
})
