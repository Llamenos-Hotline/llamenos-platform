/**
 * The hub-chain banner (#2963, #3133): a chain that could not be CHECKED is
 * shown as "couldn't check, retrying" — never as "a change nobody authorised" —
 * and sealing in the hub stays refused until a check succeeds.
 *
 * The real lib/hub-chain runs; only the server and the crate are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

const HUB = 'hub-banner'
const SIGNER = 'a'.repeat(64)
const H = (n: number) => n.toString(16).padStart(64, '0')

const mocks = vi.hoisted(() => ({
  sigchainFails: null as Error | null,
  verify: vi.fn(),
}))

vi.mock('@/lib/config', () => ({ useConfig: () => ({ currentHubId: HUB }) }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isKeyUnlocked: true }) }))
vi.mock('@/lib/api', () => ({
  getHubChainPage: vi.fn(async () => ({ links: [{ hub: HUB, seq: 1, entryHash: H(1) }], head: null, hasMore: false })),
  getSigchain: vi.fn(async () => {
    if (mocks.sigchainFails) throw mocks.sigchainFails
    return { links: [{ seqNo: 1 }] }
  }),
  appendHubChainLink: vi.fn(),
  createHub: vi.fn(),
  createInvite: vi.fn(),
  getActiveHub: vi.fn(),
  getHubBundles: vi.fn(),
  getHubFounding: vi.fn(),
  getPendingHubChainPage: vi.fn(),
}))
vi.mock('@/lib/platform', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  getHubChainAnchor: vi.fn(async () => null),
  setHubChainAnchor: vi.fn(async () => {}),
  hubChainCall: vi.fn(async (op: string, req: unknown) => (op === 'usersNamed' ? { users: [SIGNER] } : mocks.verify(req))),
}))
vi.mock('@/lib/user-identity', () => ({
  assertExtendsVerifiedHead: vi.fn(),
  initializeUserIdentity: vi.fn(),
  recordVerifiedHead: vi.fn(),
  toCryptoSigchainLink: (l: unknown) => l,
}))

const { HubChainBanner, UNCHECKED_RETRY_BASE_MS } = await import('../hub-chain-banner')
const { assertHubSealable, HubChainUncheckedError, hubChainStatus } = await import('@/lib/hub-chain')
const { NetworkError } = await import('@/lib/api/client')

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('HubChainBanner', () => {
  it('shows "couldn\'t check" when a signer\'s user chain cannot be fetched, refuses sealing, and clears once a retry verifies', async () => {
    mocks.sigchainFails = new Error('API error 503: upstream timed out')
    mocks.verify.mockReturnValue({ hub: HUB, head: { seq: 1, hash: H(1) }, state: {}, stateHash: H(0), alerts: [] })

    render(<HubChainBanner />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // The server answered with a failure: that is reported as an error.
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not check its chain'), mocks.sigchainFails)

    const alert = screen.getByTestId('hub-chain-alert')
    expect(alert.dataset.alertKind).toBe('unchecked')
    expect(alert.textContent).toContain("Couldn't check this hub's authority record")
    expect(alert.textContent).not.toContain('nobody authorised')
    expect(hubChainStatus(HUB)?.kind).not.toBe('refused')
    await expect(assertHubSealable(HUB)).rejects.toBeInstanceOf(HubChainUncheckedError)

    // The transport recovers; the banner's retry verifies the chain.
    mocks.sigchainFails = null
    await act(async () => { await vi.advanceTimersByTimeAsync(UNCHECKED_RETRY_BASE_MS) })
    expect(hubChainStatus(HUB)?.kind).toBe('verified')
    expect(screen.queryByTestId('hub-chain-alert')).toBeNull()
    await expect(assertHubSealable(HUB)).resolves.toBeUndefined()
  })

  // Offline, the check cannot reach the server and the banner retries: the
  // "couldn't check" state is shown, but nothing went wrong, so nothing is
  // logged as an error (the desktop console guard fails a test on one).
  it('a check that never reached the server shows "couldn\'t check" and logs no error', async () => {
    mocks.sigchainFails = new NetworkError('Failed to fetch', new TypeError('Failed to fetch'))
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})

    render(<HubChainBanner />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByTestId('hub-chain-alert').dataset.alertKind).toBe('unchecked')
    await act(async () => { await vi.advanceTimersByTimeAsync(UNCHECKED_RETRY_BASE_MS) })

    expect(console.error).not.toHaveBeenCalled()
    expect(debug).toHaveBeenCalledTimes(2)
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('(attempt 2)'), mocks.sigchainFails)
    mocks.sigchainFails = null
  })
})
