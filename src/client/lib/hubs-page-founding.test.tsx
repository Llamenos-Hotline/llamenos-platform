/**
 * The create-hub dialog closes once the hub exists, not once its reader groups
 * do (#4000). Founding a hub signs a dozen group links after the hub and its
 * bundle policies, one round trip each; the dialog used to wait for all of
 * them, so on a slow link it hung. Now `foundHub` answers with the groups
 * still being created, the dialog closes, the hub's row says how far the
 * groups have got, and the admin jobs — `maintain-groups`, the recovery for a
 * group step that stopped — run once that step has ended.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import type { FoundingGroupsProgress } from './group-keys'

const state = vi.hoisted(() => ({
  progress: new Map<string, FoundingGroupsProgress | null>(),
  listeners: new Set<(hubId: string) => void>(),
  releaseGroups: (() => {}) as () => void,
  founded: [] as string[],
  adminJobs: [] as string[][],
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: { component: unknown }) => options,
}))
const t = (key: string, opts?: Record<string, unknown>) => (opts && 'created' in opts ? `${key}:${String(opts.created)}/${String(opts.total)}` : key)
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ publicKey: 'pk-founder', hasPermission: () => true }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/config', () => ({ useConfig: () => ({ refreshMemberHubs: async () => {}, dropMemberHub: () => {} }) }))
vi.mock('@/components/phone-input', () => ({ PhoneInput: () => null }))
vi.mock('@/components/timezone-input', () => ({ TimezoneInput: () => null }))
vi.mock('@/lib/api', () => ({
  listHubs: async () => ({ hubs: [] }),
  updateHub: vi.fn(),
  deleteHub: vi.fn(),
}))
vi.mock('@/lib/admin-jobs', () => ({
  runAdminJobs: vi.fn(async (hubIds: string[]) => { state.adminJobs.push(hubIds) }),
}))
vi.mock('@/lib/group-keys', () => ({
  groupKeysPendingWork: (hubId: string) => (state.progress.has(hubId) ? { foundingGroups: state.progress.get(hubId) } : undefined),
  onGroupKeysChange: (l: (hubId: string) => void) => {
    state.listeners.add(l)
    return () => state.listeners.delete(l)
  },
}))
vi.mock('@/lib/hub-chain', () => ({
  foundHub: vi.fn(async (_founder: string, data: { name: string }) => {
    const id = `hub-${data.name}`
    state.founded.push(id)
    const groups = new Promise<void>(resolve => { state.releaseGroups = resolve })
    return {
      hub: { id, name: data.name, slug: data.name, status: 'active', createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z' },
      groups,
    }
  }),
}))

import { Route } from '@/routes/admin/hubs'

const HubsPage = (Route as unknown as { component: () => React.JSX.Element }).component

function report(hubId: string, progress: FoundingGroupsProgress | null) {
  state.progress.set(hubId, progress)
  for (const l of state.listeners) l(hubId)
}

describe('creating a hub (#4000)', () => {
  beforeEach(() => {
    state.progress.clear()
    state.founded.length = 0
    state.adminJobs.length = 0
  })
  afterEach(cleanup)

  it('closes the dialog once the hub exists, shows the groups as they land, and runs the admin jobs after', async () => {
    render(<HubsPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'hubs.createHub' }))
    fireEvent.change(await screen.findByLabelText('hubs.hubName'), { target: { value: 'riverside' } })
    fireEvent.submit(screen.getByLabelText('hubs.hubName').closest('form')!)

    // The groups have not been created, and the dialog is closed with the hub listed.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(state.founded).toEqual(['hub-riverside'])
    expect(screen.getByText('riverside')).toBeTruthy()
    expect(state.adminJobs).toEqual([])

    act(() => report('hub-riverside', { created: 3, total: 12 }))
    expect(screen.getByTestId('hub-founding-groups-hub-riverside').textContent).toBe('hubs.creatingGroups:3/12')

    // The step ends: the progress goes, and the admin jobs take over the hub.
    act(() => report('hub-riverside', null))
    expect(screen.queryByTestId('hub-founding-groups-hub-riverside')).toBeNull()
    await act(async () => { state.releaseGroups() })
    await waitFor(() => expect(state.adminJobs).toEqual([['hub-riverside']]))
  })
})
