/**
 * #3247: while a removal's re-key runs, the crate refuses to seal to the
 * groups the removed member could read (`rotation_pending`), and so does the
 * server for a tier it seals. That is the system working as designed — nothing
 * new reaches the removed member — so a write it refuses must say the hub is
 * re-keying. An admin told "failed" would retry, escalate, or decide the app
 * is broken.
 *
 * The real `writeFailureMessage` and `isRekeyingRefusal` decide the message;
 * the team mutation is stood in for, refusing as the crate and the server do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '@/lib/api/client'

const state = vi.hoisted(() => ({
  refusal: null as unknown,
  toasts: [] as { message: string; type?: string }[],
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/lib/toast', () => ({
  useToast: () => ({ toast: (message: string, type?: string) => { state.toasts.push({ message, type }) } }),
}))
vi.mock('@/lib/api', () => ({ listUsers: async () => ({ users: [] }) }))
vi.mock('@/lib/queries/teams', () => {
  const idle = () => ({ mutateAsync: async () => undefined, isPending: false })
  return {
    useTeams: () => ({ data: [], isLoading: false }),
    useCreateTeam: () => ({
      isPending: false,
      mutateAsync: async () => { throw state.refusal },
    }),
    useDeleteTeam: idle,
    useTeamMembers: () => ({ data: [], isLoading: false }),
    useAddTeamMembers: idle,
    useRemoveTeamMember: idle,
    useTeamContacts: () => ({ data: [], isLoading: false }),
    useAssignTeamContacts: idle,
    useUnassignTeamContact: idle,
  }
})

const { TeamsSection } = await import('../teams-section')

beforeEach(() => {
  state.toasts = []
  state.refusal = null
})
afterEach(() => cleanup())

async function createTeam(): Promise<{ message: string; type?: string }> {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamsSection />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByText('teams.createTeam'))
  fireEvent.change(screen.getByLabelText('teams.teamName'), { target: { value: 'Night shift' } })
  fireEvent.click(screen.getByText('common.save'))
  await waitFor(() => expect(state.toasts).toHaveLength(1))
  return state.toasts[0]
}

describe('a write refused while the hub re-keys (#3247)', () => {
  it("says the hub is re-keying when this device's crate refuses the seal (rotation_pending)", async () => {
    state.refusal = new Error('rotation_pending: group 3f… awaits rotation after a removal')
    expect(await createTeam()).toEqual({ message: 'groupKeys.rekeyingRefusal', type: 'error' })
  })

  it("says the hub is re-keying when the server refuses a tier it seals (rotation_pending)", async () => {
    state.refusal = new ApiError(400, '{"error":"Group awaits rotation after a removal","code":"rotation_pending"}')
    expect(await createTeam()).toEqual({ message: 'groupKeys.rekeyingRefusal', type: 'error' })
  })

  // #3725: while the `admin` group's current epoch is memberless nothing is
  // sealed; the user is told the hub has no admin and who can fix it.
  it("says the hub has no admin when this device's crate refuses the seal (epoch_memberless)", async () => {
    state.refusal = new Error('epoch_memberless: epoch 3 of the admin group 9a… was made while it had no members')
    expect(await createTeam()).toEqual({ message: 'groupKeys.adminMemberlessRefusal', type: 'error' })
  })

  it('says the hub has no admin when the server refuses the write (epoch_memberless)', async () => {
    state.refusal = new ApiError(400, '{"error":"The admin group has a memberless current epoch","code":"epoch_memberless"}')
    expect(await createTeam()).toEqual({ message: 'groupKeys.adminMemberlessRefusal', type: 'error' })
  })

  it('keeps the generic failure for anything else', async () => {
    state.refusal = new ApiError(500, '{"error":"unavailable"}')
    expect(await createTeam()).toEqual({ message: 'common.error', type: 'error' })
  })
})
