/**
 * The group-keys banner (#2961): a refused grant is shown by its closed code
 * (A2), a device holding no epoch says it is waiting for an admin (Model 5,
 * #1105), and an admin sees the jobs' outstanding work. The keyring state is
 * lib/group-keys'; it is stood in for here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { GroupKeysPendingWork } from '@/lib/group-keys'

const HUB = 'hub-keys-banner'

const state = vi.hoisted(() => ({
  alerts: [] as { hub: string; group: string; epoch: number; code: string; detail: string }[],
  loaded: true,
  held: [] as { group: string; epoch: number }[],
  required: [] as { group: string; epoch: number }[],
  work: undefined as undefined | GroupKeysPendingWork,
  revoked: [] as string[],
  dismissed: [] as string[],
}))

vi.mock('@/lib/config', () => ({ useConfig: () => ({ currentHubId: HUB }) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key) }),
}))
vi.mock('@/lib/group-keys', () => ({
  groupKeyAlerts: () => state.alerts,
  keyringLoaded: () => state.loaded,
  heldEpochs: () => state.held,
  requiredGroupEpochs: () => state.required,
  groupKeysPendingWork: () => state.work,
  erasureRevocations: () => state.revoked,
  dismissErasureRevocations: (hub: string) => { state.dismissed.push(hub) },
  onGroupKeysChange: () => () => {},
}))

const { GroupKeysBanner } = await import('../group-keys-banner')

beforeEach(() => {
  state.alerts = []
  state.loaded = true
  state.held = [{ group: 'g', epoch: 1 }]
  state.required = [{ group: 'g', epoch: 1 }]
  state.work = undefined
  state.revoked = []
  state.dismissed = []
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

  it('says it is waiting when an own-group epoch exists but another required grant is missing', () => {
    state.required = [{ group: 'own-user', epoch: 1 }, { group: 'members', epoch: 1 }]
    state.held = [{ group: 'own-user', epoch: 1 }]
    render(<GroupKeysBanner />)
    expect(screen.getByTestId('group-keys-alert').getAttribute('data-alert-kind')).toBe('waiting-for-admin')
  })

  it('keeps partial coverage waiting visible beside a refused-grant alert', () => {
    state.required = [{ group: 'own-user', epoch: 1 }, { group: 'members', epoch: 1 }]
    state.held = [{ group: 'own-user', epoch: 1 }]
    state.alerts = [{ hub: HUB, group: 'own-user', epoch: 1, code: 'grant_pk_mismatch', detail: '' }]
    render(<GroupKeysBanner />)
    expect(screen.getByTestId('group-keys-alert').getAttribute('data-alert-kind')).toBe('grant-refused')
    expect(screen.getByTestId('group-keys-waiting').getAttribute('data-alert-kind')).toBe('waiting-for-admin')
  })

  it('says nothing about waiting before the keyring has loaded the hub', () => {
    state.held = []
    state.loaded = false
    render(<GroupKeysBanner />)
    expect(screen.queryByTestId('group-keys-alert')).toBeNull()
  })

  it("shows an admin the jobs' outstanding work: unreachable members, rotation and re-wrap pending", () => {
    state.work = {
      unreachable: [{ group: 'g', epoch: 1, user: 'u1', reason: 'no_device_key' }, { group: 'h', epoch: 1, user: 'u1', reason: 'no_device_key' }],
      rotationPending: [{ group: 'g', kind: 'purpose', subject: 'members', epoch: 1, departed: ['u2'], firstMembers: [], reason: 'removal' }],
      rewrapPending: 3, rewrapLapsed: 2,
      grantsPending: [],
      rekeying: [],
      rekeyFailures: [],
      foundingGroups: null,
    }
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-alert')
    expect(alert.getAttribute('data-alert-kind')).toBe('admin-pending')
    expect(alert.textContent).toContain('groupKeys.admin.unreachable {"count":1}')
    expect(alert.textContent).toContain('groupKeys.admin.rotationPending {"count":1}')
    expect(alert.textContent).toContain('groupKeys.admin.rewrapPending {"count":3}')
    expect(alert.textContent).toContain('groupKeys.admin.rewrapLapsed {"count":2}')
    expect(alert.textContent).not.toContain('groupKeys.admin.escrowRotated')
    expect(alert.textContent).not.toContain('groupKeys.admin.refused')
  })

  it('reports epochs the escrow key does not cover and refused grants as themselves, never as waiting members', () => {
    state.work = {
      unreachable: [
        { group: 'g', epoch: 1, user: '', reason: 'escrow_rotated' },
        { group: 'h', epoch: 1, user: '', reason: 'escrow_rotated' },
        { group: 'g', epoch: 2, user: 'u1', reason: 'grant_pk_mismatch' },
        { group: 'g', epoch: 2, user: '', reason: 'grant_pk_mismatch' },
      ],
      rotationPending: [],
      rewrapPending: 0, rewrapLapsed: 0,
      grantsPending: [],
      rekeying: [],
      rekeyFailures: [],
      foundingGroups: null,
    }
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-alert')
    expect(alert.textContent).toContain('groupKeys.admin.escrowRotated {"count":2}')
    expect(alert.textContent).toContain('groupKeys.admin.refused {"count":2,"codes":"grant_pk_mismatch"}')
    expect(alert.textContent).not.toContain('groupKeys.admin.unreachable')
  })

  it('shows new epochs whose grants have not uploaded yet: the rotation is not finished (#2961)', () => {
    state.work = { unreachable: [], rotationPending: [], rewrapPending: 0, rewrapLapsed: 0, grantsPending: ['g', 'h'], rekeying: [], rekeyFailures: [], foundingGroups: null }
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-alert')
    expect(alert.getAttribute('data-alert-kind')).toBe('admin-pending')
    expect(alert.textContent).toContain('groupKeys.admin.grantsPending {"count":2}')
  })

  it('tells the admin whose device signed it that a member was revoked on the server\'s report of their erasure', () => {
    state.revoked = ['e'.repeat(64), 'f'.repeat(64)]
    render(<GroupKeysBanner />)
    const notice = screen.getByTestId('group-keys-erasure-revoked')
    expect(notice.getAttribute('role')).toBe('alert')
    expect(notice.querySelector('p')!.textContent).toBe(`groupKeys.admin.erasureRevoked {"count":2,"members":"${'e'.repeat(8)}…, ${'f'.repeat(8)}…"}`)
  })

  it('is dismissed only by the admin, for the hub on screen (#3247)', () => {
    state.revoked = ['e'.repeat(64)]
    render(<GroupKeysBanner />)
    expect(state.dismissed).toEqual([])
    fireEvent.click(screen.getByTestId('group-keys-erasure-revoked-dismiss'))
    expect(state.dismissed).toEqual([HUB])
  })

  it('shows the erasure notice beside a refused grant, never hidden behind it', () => {
    state.revoked = ['e'.repeat(64)]
    state.alerts = [{ hub: HUB, group: 'g', epoch: 2, code: 'grant_pk_mismatch', detail: '' }]
    render(<GroupKeysBanner />)
    expect(screen.getByTestId('group-keys-erasure-revoked')).toBeTruthy()
    expect(screen.getByTestId('group-keys-alert').getAttribute('data-alert-kind')).toBe('grant-refused')
  })

  it('shows no erasure notice when this device revoked no one on an erasure', () => {
    state.work = { unreachable: [], rotationPending: [{ group: 'g', kind: 'purpose', subject: 'members', epoch: 1, departed: ['u2'], firstMembers: [], reason: 'removal' }], rewrapPending: 0, rewrapLapsed: 0, grantsPending: [], rekeying: [], rekeyFailures: [], foundingGroups: null }
    render(<GroupKeysBanner />)
    expect(screen.queryByTestId('group-keys-erasure-revoked')).toBeNull()
    expect(screen.getByTestId('group-keys-alert').textContent).not.toContain('erasureRevoked')
  })

  // #3247: a removal's re-key runs on after the change resolved. While it
  // runs, sealing to its groups is refused, and the admin is told that the hub
  // is re-keying — not a generic "rotation pending".
  it('says the hub is re-keying while a removal re-key runs, instead of a generic rotation pending', () => {
    state.work = {
      unreachable: [],
      rotationPending: [{ group: 'g', kind: 'purpose', subject: 'members', epoch: 1, departed: ['u2'], firstMembers: [], reason: 'removal' }],
      rewrapPending: 0, rewrapLapsed: 0,
      grantsPending: [],
      rekeying: ['u2'],
      rekeyFailures: [],
      foundingGroups: null,
    }
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-alert')
    expect(alert.getAttribute('data-alert-kind')).toBe('admin-pending')
    expect(alert.textContent).toContain('groupKeys.admin.rekeying {"count":1}')
    expect(alert.textContent).not.toContain('groupKeys.admin.rotationPending')
  })

  it('shows a re-key that stopped as an alert, naming the member and what stopped it', () => {
    state.work = {
      unreachable: [],
      rotationPending: [{ group: 'g', kind: 'purpose', subject: 'members', epoch: 1, departed: ['e'.repeat(64)], firstMembers: [], reason: 'removal' }],
      rewrapPending: 0, rewrapLapsed: 0,
      grantsPending: [],
      rekeying: [],
      rekeyFailures: [{ user: 'e'.repeat(64), error: 'API error 503' }],
      foundingGroups: null,
    }
    render(<GroupKeysBanner />)
    const alert = screen.getByTestId('group-keys-rekey-failed')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('groupKeys.admin.rekeyFailedTitle {"count":1}')
    expect(alert.textContent).toContain(`groupKeys.admin.rekeyFailedBody {"member":"${'e'.repeat(8)}…","error":"API error 503"}`)
    // Beside the pending rotation it leaves, never instead of it.
    expect(screen.getByTestId('group-keys-alert').textContent).toContain('groupKeys.admin.rotationPending {"count":1}')
  })
})
