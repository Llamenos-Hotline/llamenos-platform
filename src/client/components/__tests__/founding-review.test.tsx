/**
 * The founding review card (#3648): it appears only for an interrupted founding
 * the admin job will not finish on its own, shows the founder every permission
 * their custom role would carry, and "Approve" confirms THAT plan. What may be
 * signed, and what a confirmation refuses, is lib/hub-catalog-upgrade.test.ts's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { FoundingPlan } from '@/lib/hub-chain'

const HUB = 'hub-founding-review'
const ME = 'a'.repeat(64)

const mocks = vi.hoisted(() => ({
  shipped: false,
  plan: null as unknown,
  confirm: vi.fn(async () => ({})),
  toast: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isKeyUnlocked: true, publicKey: ME }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: mocks.toast }) }))
vi.mock('@/lib/api', () => ({ getActiveHub: () => HUB }))
vi.mock('@/lib/hub-chain', () => ({
  loadHubChain: vi.fn(async () => ({ kind: 'verified', verified: { state: {} } })),
  foundingIsShippedWork: vi.fn(() => mocks.shipped),
  reviewUnfinishedFounding: vi.fn(async () => mocks.plan),
  confirmFounding: mocks.confirm,
}))
vi.mock('@/lib/role-vocabulary', () => ({
  loadReadableRoles: vi.fn(async () => [{ id: 'role-custom', displayName: 'Coordinator' }]),
}))

const { FoundingReview } = await import('../founding-review')

const PLAN: FoundingPlan = { hubId: HUB, bundles: [{ bundle: 'role-custom', permissions: ['hubs:manage-members', 'notes:read-all'] }] }

beforeEach(() => {
  mocks.shipped = false
  mocks.plan = PLAN
  mocks.confirm.mockClear()
  mocks.toast.mockClear()
})
afterEach(cleanup)

async function show() {
  render(<FoundingReview />)
  await act(async () => {})
}

describe('FoundingReview', () => {
  it('shows nothing when the founding is finished, is the job\'s to finish, or is another hub\'s', async () => {
    mocks.plan = null
    await show()
    expect(screen.queryByTestId('founding-review')).toBeNull()
    cleanup()
    mocks.plan = PLAN
    mocks.shipped = true
    await show()
    expect(screen.queryByTestId('founding-review')).toBeNull()
    cleanup()
    mocks.shipped = false
    mocks.plan = { ...PLAN, hubId: 'another-hub' }
    await show()
    expect(screen.queryByTestId('founding-review')).toBeNull()
  })

  it('shows every permission the founder role would carry, and approving signs that plan', async () => {
    await show()
    const row = screen.getByTestId('founding-bundle')
    expect(row.textContent).toContain('Coordinator')
    for (const p of PLAN.bundles[0].permissions) expect(row.textContent).toContain(p)
    mocks.plan = null
    fireEvent.click(screen.getByTestId('founding-confirm'))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(HUB, ME, PLAN))
    await waitFor(() => expect(screen.queryByTestId('founding-review')).toBeNull())
  })

  it('says so when an approval is refused, and keeps the card', async () => {
    mocks.confirm.mockRejectedValueOnce(new Error('changed since you looked'))
    await show()
    fireEvent.click(screen.getByTestId('founding-confirm'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/./), 'error'))
    expect(screen.getByTestId('founding-review')).toBeTruthy()
  })
})
