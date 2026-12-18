/**
 * A retried setup completion names the hub the failed attempt founded (#2195).
 *
 * "Launch Hotline" can found the default hub on the server and then fail (one
 * of the admin's settings could not be stored). Pressing it again must not mint
 * a second hub id: the retry has to name the hub that exists, so that this
 * device commits that hub's founding policies and takes its genesis as its
 * anchor. The real SetupWizard, resumed at its quick-settings step and taken to the summary; the API, the
 * device key and the hub-chain signer are the test's.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SetupCompleteBody } from '@protocol/schemas'

const state = vi.hoisted(() => ({
  hubs: [] as { id: string }[],
  completeSetup: vi.fn(),
  signGenesis: vi.fn(async (hubId: string) => ({
    genesis: { hub: hubId, seq: 1, entryHash: `genesis-of-${hubId}` },
    policies: async () => [],
  })),
  completeFounding: vi.fn(async () => undefined),
  toast: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ unlockWithPin: vi.fn(), isKeyUnlocked: true, publicKey: 'a'.repeat(64) }),
}))
vi.mock('@/lib/config', () => ({ useConfig: () => ({ refreshConfig: async () => undefined }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: state.toast }) }))
vi.mock('@/lib/key-manager', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/key-manager')>()),
  hasStoredKey: async () => true,
}))
vi.mock('@/lib/device-registration', () => ({ ensureDeviceRegistered: async () => true }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@/lib/hub-chain', () => ({ signGenesis: state.signGenesis, completeFounding: state.completeFounding }))
// After launch the wizard shows the invite step; what it does is not under test here.
vi.mock('../StepInvite', () => ({ StepInvite: () => <div data-testid="invite-step" /> }))
vi.mock('@/lib/api', () => ({
  // Resume where the server derives this admin to be — the quick settings, with
  // voice selected: the hub's call settings are in the answers.
  getSetupState: async () => ({
    setupCompleted: false,
    completedSteps: ['identity', 'channels', 'providers'],
    nextStep: 'settings',
    draft: {
      selectedChannels: ['voice'],
      hotlineName: 'Retry Line',
      organization: '',
      hubUrl: '',
      language: 'en',
      voiceSettings: { queueTimeout: 45, voicemailMaxDuration: 200 },
      messagingSettings: { autoResponse: '', inactivityTimeout: 60, maxConcurrent: 3 },
      reportCategories: [],
    },
  }),
  saveSetupDraft: async () => ({ setupCompleted: false }),
  completeSetup: state.completeSetup,
  listHubs: async () => ({ hubs: [...state.hubs] }),
  setActiveHub: vi.fn(),
}))

afterEach(cleanup)

describe('a retried setup completion (#2195)', () => {
  it('names the hub the failed attempt founded, and commits that hub\'s founding', async () => {
    // Attempt 1: the server founds the hub this body names, then fails.
    state.completeSetup.mockImplementationOnce(async (body: Pick<SetupCompleteBody, 'hub'>) => {
      state.hubs.push({ id: body.hub!.id })
      throw new Error('500: a setting could not be stored')
    })
    // Attempt 2: the server completes; the hub already exists.
    state.completeSetup.mockImplementationOnce(async () => ({ setupCompleted: true }))

    const { SetupWizard } = await import('../SetupWizard')
    render(<SetupWizard />)

    // The wizard resumes at the quick settings; the summary that launches is one Next away.
    fireEvent.click(await screen.findByTestId('setup-next-btn'))
    const launch = await screen.findByTestId('setup-complete-btn')
    fireEvent.click(launch)
    await waitFor(() => expect(state.toast).toHaveBeenCalledWith(expect.any(String), 'error'))
    await waitFor(() => expect((screen.getByTestId('setup-complete-btn') as HTMLButtonElement).disabled).toBe(false))

    fireEvent.click(screen.getByTestId('setup-complete-btn'))
    await screen.findByTestId('invite-step')

    expect(state.completeSetup).toHaveBeenCalledTimes(2)
    const [first, retry] = state.completeSetup.mock.calls.map(([body]) => (body as Pick<SetupCompleteBody, 'hub' | 'settings'>))
    expect(retry.hub!.id).toBe(first.hub!.id)
    expect(retry.hub!.genesis).toEqual(first.hub!.genesis)
    expect(retry.settings).toEqual({ queueTimeoutSeconds: 45, voicemailMaxSeconds: 200 })
    expect(state.signGenesis).toHaveBeenCalledTimes(1)
    // The hub that exists is the one this device anchors and commits policies to.
    expect(state.hubs).toEqual([{ id: first.hub!.id }])
    expect(state.completeFounding).toHaveBeenCalledWith(first.hub!.id, first.hub!.genesis, expect.any(Function))
  })
})
