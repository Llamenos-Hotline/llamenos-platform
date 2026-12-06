/**
 * The group-keys banner (#2961): a refused grant is shown by its closed code
 * (A2), a device holding no epoch says it is waiting for an admin (Model 5,
 * #1105), and an admin sees the jobs' outstanding work. The keyring state is
 * lib/group-keys'; it is stood in for here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const HUB = 'hub-keys-banner'

const state = vi.hoisted(() => ({
  alerts: [] as { hub: string; group: string; epoch: number; code: string; detail: string }[],
  loaded: true,
  held: [] as { group: string; epoch: number }[],
  work: undefined as undefined | { unreachable: { group: string; user: string; reason: string }[]; rotationPending: { group: string; epoch: number; departed: string[] }[]; rewrapPending: number },
}))

vi.mock('@/lib/config', () => ({ useConfig: () => ({ currentHubId: HUB }) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key) }),
}))
vi.mock('@/lib/group-keys', () => ({
  groupKeyAlerts: () => state.alerts,
  keyringLoaded: () => state.loaded,
  heldEpochs: () => state.held,
  groupKeysPendingWork: () => state.work,
  onGroupKeysChange: () => () => {},
}))

const { GroupKeysBanner } = await import('../group-keys-banner')

beforeEach(() => {
  state.alerts = []
  state.loaded = true
  state.held = [{ group: 'g', epoch: 1 }]
  state.work = undefined
})
afterEach(() => cleanup())

describe('GroupKeysBanner', () => {
  it('shows nothing when this device holds its epochs and nothing is pending', () => {
    render(<GroupKeysBanner />)
    expect(screen.queryByTestId('group-keys-alert')).toBeNull()
  })

  it('names a refused grant by its closed code — never skipped silently (A2)', () => {
    state.alerts = [{ hub: HUB, group: 'g', epoch: 2, code: 'grant_epoch_key_mismatch', detail: 'check 4' }]
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-alert')
    expect(alert.getAttribute('data-alert-kind')).toBe('grant-refused')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('grant_epoch_key_mismatch')
  })

  it('says it is waiting for an admin when the loaded keyring holds no epoch (#1105)', () => {
    state.held = []
    render(<GroupKeysBanner />)
    expect(screen.getByTestId('group-keys-alert').getAttribute('data-alert-kind')).toBe('waiting-for-admin')
    expect(screen.getByText('groupKeys.waiting.title')).toBeTruthy()
  })

  it('says nothing about waiting before the keyring has loaded the hub', () => {
    state.held = []
    state.loaded = false
    render(<GroupKeysBanner />)
    expect(screen.queryByTestId('group-keys-alert')).toBeNull()
  })

  it("shows an admin the jobs' outstanding work: unreachable members, rotation and re-wrap pending", () => {
    state.work = {
      unreachable: [{ group: 'g', user: 'u1', reason: 'no_device_key' }, { group: 'h', user: 'u1', reason: 'no_device_key' }],
      rotationPending: [{ group: 'g', epoch: 1, departed: ['u2'] }],
      rewrapPending: 3,
    }
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-alert')
    expect(alert.getAttribute('data-alert-kind')).toBe('admin-pending')
    expect(alert.textContent).toContain('groupKeys.admin.unreachable {"count":1}')
    expect(alert.textContent).toContain('groupKeys.admin.rotationPending {"count":1}')
    expect(alert.textContent).toContain('groupKeys.admin.rewrapPending {"count":3}')
  })
})
