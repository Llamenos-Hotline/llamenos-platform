/**
 * A clicked invite link hands its anchor on to the redemption screen (#3975):
 * dropping it here would turn an anchored invite into trust on first use.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import type { PendingInvite } from './platform'

const state = vi.hoisted(() => ({
  pending: null as PendingInvite | null,
  navigate: vi.fn(),
}))

vi.mock('@/lib/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  onInviteDeepLink: async () => () => {},
  takePendingInvite: async () => {
    const invite = state.pending
    state.pending = null
    return invite
  },
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => state.navigate }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isAuthenticated: false, isLoading: false }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))

const { useInviteDeepLink } = await import('./use-invite-deep-link')

function Host() {
  useInviteDeepLink()
  return null
}

const CODE = '3f6f1c2a-9b7d-4e1f-8a55-0c2d9e4b7a10'

afterEach(() => {
  cleanup()
  state.navigate.mockReset()
})

describe('useInviteDeepLink', () => {
  it('opens the redemption screen with the link\'s anchor', async () => {
    const anchor = `hub-1.7.${'c'.repeat(64)}`
    state.pending = { code: CODE, anchor }
    render(<Host />)
    await waitFor(() => expect(state.navigate).toHaveBeenCalledWith({ to: '/onboarding', search: { code: CODE, anchor } }))
  })

  it('opens it with the code alone when the link carried no anchor', async () => {
    state.pending = { code: CODE, anchor: null }
    render(<Host />)
    await waitFor(() => expect(state.navigate).toHaveBeenCalledWith({ to: '/onboarding', search: { code: CODE } }))
  })
})
