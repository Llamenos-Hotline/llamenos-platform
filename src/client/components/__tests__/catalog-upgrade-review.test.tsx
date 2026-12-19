/**
 * The catalogue-upgrade review card (#3648): it appears only for an upgrade
 * the admin job will not sign on its own, lists each role with exactly the
 * permissions re-signing adds, and "Upgrade" confirms THAT plan — the one
 * shown — through `confirmCatalogUpgrade`. What the job may sign unattended,
 * and what a confirmation refuses, is lib/hub-catalog-upgrade.test.ts's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { CatalogUpgradePlan } from '@/lib/hub-chain'

const HUB = 'hub-upgrade-review'
const ME = 'a'.repeat(64)

const mocks = vi.hoisted(() => ({
  awaits: true,
  plan: null as unknown,
  confirm: vi.fn(async () => ({})),
  toast: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isKeyUnlocked: true, publicKey: ME }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: mocks.toast }) }))
vi.mock('@/lib/api', () => ({ getActiveHub: () => HUB }))
vi.mock('@/lib/admin-jobs', () => ({ catalogUpgradeAwaitsAdmin: vi.fn(() => mocks.awaits) }))
vi.mock('@/lib/hub-chain', () => ({
  loadHubChain: vi.fn(async () => ({ kind: 'verified', verified: { state: {} } })),
  reviewCatalogUpgrade: vi.fn(async () => mocks.plan),
  confirmCatalogUpgrade: mocks.confirm,
}))
vi.mock('@/lib/role-vocabulary', () => ({
  loadReadableRoles: vi.fn(async () => [{ id: 'role-custom', displayName: 'Legal observer' }]),
}))

const { CatalogUpgradeReview } = await import('../catalog-upgrade-review')

const PLAN: CatalogUpgradePlan = {
  hubId: HUB,
  version: 2,
  adopt: true,
  bundles: [
    { bundle: 'role-custom', permissions: ['calls:answer', 'shifts:manage-fallback'], added: ['shifts:manage-fallback'], removed: [], growth: true, shipped: false },
    { bundle: 'role-volunteer', permissions: ['calls:answer'], added: [], removed: [], growth: true, shipped: true },
  ],
  custom: [],
  left: [],
}

beforeEach(() => {
  mocks.awaits = true
  mocks.plan = PLAN
  mocks.confirm.mockClear()
  mocks.toast.mockClear()
})
afterEach(cleanup)

async function show() {
  render(<CatalogUpgradeReview />)
  await act(async () => {})
}

describe('CatalogUpgradeReview', () => {
  it('shows nothing when no upgrade waits for an admin', async () => {
    mocks.awaits = false
    await show()
    expect(screen.queryByTestId('catalog-upgrade-review')).toBeNull()
  })

  it('lists each role with exactly what re-signing adds to it', async () => {
    await show()
    const rows = screen.getAllByTestId('catalog-upgrade-bundle')
    expect(rows.map(r => r.getAttribute('data-bundle'))).toEqual(['role-custom', 'role-volunteer'])
    expect(rows[0].textContent).toContain('Legal observer')
    expect(rows[0].textContent).toContain('shifts:manage-fallback')
    expect(rows[1].textContent).not.toContain('shifts:manage-fallback')
  })

  it('shows what re-signing a changed role takes away, and which roles the upgrade leaves as they are', async () => {
    mocks.plan = {
      ...PLAN,
      bundles: [{ bundle: 'role-hub-admin', permissions: ['calls:answer'], added: [], removed: ['calls:debug'], growth: false, shipped: true }],
      left: ['role-custom'],
    } satisfies CatalogUpgradePlan
    await show()
    expect(screen.getByTestId('catalog-upgrade-removed').textContent).toContain('calls:debug')
    expect(screen.queryByTestId('catalog-upgrade-added')).toBeNull()
    expect(screen.getByTestId('catalog-upgrade-left').textContent).toContain('Legal observer')
  })

  it('confirming signs the plan that was shown, and nothing else', async () => {
    await show()
    mocks.awaits = false
    fireEvent.click(screen.getByTestId('catalog-upgrade-confirm'))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(HUB, ME, PLAN))
    await waitFor(() => expect(screen.queryByTestId('catalog-upgrade-review')).toBeNull())
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/./), 'success')
  })

  it('says so when a confirmation is refused, and keeps the card', async () => {
    mocks.confirm.mockRejectedValueOnce(new Error('changed since you looked'))
    await show()
    fireEvent.click(screen.getByTestId('catalog-upgrade-confirm'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/./), 'error'))
    expect(screen.getByTestId('catalog-upgrade-review')).toBeTruthy()
  })
})
