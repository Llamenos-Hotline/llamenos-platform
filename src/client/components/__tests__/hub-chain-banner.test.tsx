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

// The anchors and held chains are stored for real, in the IPC mock's vault
// (tests/mocks/tauri-core.ts), which refuses any record name the Rust vault
// refuses (apps/desktop/src/vault.rs; vault-records.test.ts pins the two
// lists equal). A stand-in for the storage could never see that (#3721 review).
vi.hoisted(() => { vi.stubEnv('PLAYWRIGHT_TEST', 'true') })
vi.mock('@tauri-apps/api/core', async () => await import('../../../../tests/mocks/tauri-core'))

const mocks = vi.hoisted(() => ({
  sigchainFails: null as Error | null,
  verify: vi.fn(),
  verifyBehind: vi.fn(),
  /** The server's stored chain for the hub, by hub (default: one link). */
  served: new Map<string, { hub: string; seq: number; entryHash: string }[]>(),
  /** The server answers every append with success and keeps none of them. */
  dropsAppends: false,
}))

const config = vi.hoisted(() => ({ currentHubId: 'hub-banner' }))
vi.mock('@/lib/config', () => ({ useConfig: () => config }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isKeyUnlocked: true }) }))
vi.mock('@/lib/api', () => ({
  getHubChainPage: vi.fn(async (hub: string) => ({ links: [...(mocks.served.get(hub) ?? [{ hub: HUB, seq: 1, entryHash: H(1), signerUser: SIGNER, signerUserHead: { seq: 1, hash: H(0) } }])], head: null, hasMore: false })),
  getSigchain: vi.fn(async () => {
    if (mocks.sigchainFails) throw mocks.sigchainFails
    return { links: [{ seqNo: 1, signerPubkey: SIGNER }] }
  }),
  appendHubChainLink: vi.fn(async (hub: string, link: { hub: string; seq: number; entryHash: string }) => {
    if (!mocks.dropsAppends) mocks.served.get(hub)?.push(link)
    return { head: { seq: link.seq, hash: link.entryHash } }
  }),
  createHub: vi.fn(),
  createInvite: vi.fn(),
  getActiveHub: vi.fn(),
  getHubBundles: vi.fn(),
  getHubFounding: vi.fn(),
  getPendingHubChainPage: vi.fn(),
}))
vi.mock('@/lib/platform', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  hubChainCall: vi.fn(async (op: string, req: unknown) => (
    op === 'usersNamed' ? { users: [SIGNER] }
      : op === 'verifyBehind' ? mocks.verifyBehind(req)
      // A user chain is held to the pinned head, as one that does not verify alone is.
      : op === 'verifySigchain' ? { userPubkey: SIGNER, activeDevicePubkeys: [SIGNER], headSeq: 0, headHash: '' }
      : mocks.verify(req)
  )),
}))
vi.mock('@/lib/user-identity', () => ({
  initializeUserIdentity: vi.fn(),
  recordVerifiedHead: vi.fn(),
  heldOwnUserChain: vi.fn(async () => []),
  resubmitLostOwnLinks: vi.fn(async () => 0),
  servedOwnChain: vi.fn(async () => []),
  toCryptoSigchainLink: (l: unknown) => l,
}))

// Loaded before platform.ts is (through `importOriginal` above): an import made
// while a mock factory runs resolves to the real package, which has no IPC.
await import('@tauri-apps/api/core')
const { HubChainBanner, UNCHECKED_RETRY_BASE_MS } = await import('../hub-chain-banner')
const { setHubChainAnchor, setHubChainHeld } = await import('@/lib/platform')
const { assertHubSealable, HubChainUncheckedError, hubChainStatus } = await import('@/lib/hub-chain')
const { NetworkError } = await import('@/lib/api/client')
const { fireEvent } = await import('@testing-library/react')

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

  it('offers to re-submit the links a restored server lost, and clears once they are back (#3717)', async () => {
    vi.useRealTimers()
    const hub = 'hub-banner-restored'
    config.currentHubId = hub
    try {
      const chain = [1, 2, 3].map(seq => ({ hub, seq, entryHash: H(seq), signerUser: SIGNER, signerUserHead: { seq: 1, hash: H(0) } }))
      // This device verified seq 1..=3; the server was restored to seq 1.
      await setHubChainAnchor(hub, { seq: 3, hash: H(3) })
      await setHubChainHeld(hub, { head: { seq: 3, hash: H(3) }, links: chain as never[], userChains: [] })
      mocks.served.set(hub, chain.slice(0, 1))
      mocks.verify.mockImplementation((req: { links: typeof chain; anchor?: { seq: number; hash: string } }) => {
        if (req.anchor && req.links[req.anchor.seq - 1]?.entryHash !== req.anchor.hash) throw new Error('chain_fork: the served chain ends before the trusted head at seq 3')
        return { hub, head: { seq: req.links.length, hash: H(req.links.length) }, state: {}, stateHash: H(0), alerts: [] }
      })
      mocks.verifyBehind.mockImplementation((req: { links: typeof chain; held: typeof chain }) => ({
        servedHead: { seq: req.links.length, hash: H(req.links.length) },
        resubmit: req.held.slice(req.links.length),
        verified: { hub, head: { seq: 3, hash: H(3) }, state: {}, stateHash: H(0), alerts: [] },
      }))

      render(<HubChainBanner />)
      const alert = await screen.findByTestId('hub-chain-alert')
      expect(alert.dataset.alertKind).toBe('behind')
      expect(hubChainStatus(hub)?.kind).toBe('behind')
      await expect(assertHubSealable(hub)).rejects.toThrow('is behind this device')

      fireEvent.click(screen.getByTestId('hub-chain-resubmit'))
      await vi.waitFor(() => expect(hubChainStatus(hub)?.kind).toBe('verified'))
      expect(mocks.served.get(hub)).toEqual(chain)
      await vi.waitFor(() => expect(screen.queryByTestId('hub-chain-alert')).toBeNull())
      await expect(assertHubSealable(hub)).resolves.toBeUndefined()
    } finally {
      config.currentHubId = HUB
    }
  })

  it('tells the user to contact the server operator when the server accepts the links but never keeps them (#3721)', async () => {
    vi.useRealTimers()
    const hub = 'hub-banner-stalled'
    config.currentHubId = hub
    try {
      const chain = [1, 2, 3].map(seq => ({ hub, seq, entryHash: H(seq), signerUser: SIGNER, signerUserHead: { seq: 1, hash: H(0) } }))
      await setHubChainAnchor(hub, { seq: 3, hash: H(3) })
      await setHubChainHeld(hub, { head: { seq: 3, hash: H(3) }, links: chain as never[], userChains: [] })
      mocks.served.set(hub, chain.slice(0, 1))
      mocks.dropsAppends = true
      mocks.verify.mockImplementation(() => { throw new Error('chain_fork: the served chain ends before the trusted head at seq 3') })
      mocks.verifyBehind.mockImplementation((req: { links: typeof chain; held: typeof chain }) => ({
        servedHead: { seq: req.links.length, hash: H(req.links.length) },
        resubmit: req.held.slice(req.links.length),
        verified: { hub, head: { seq: 3, hash: H(3) }, state: {}, stateHash: H(0), alerts: [] },
      }))

      render(<HubChainBanner />)
      expect((await screen.findByTestId('hub-chain-alert')).dataset.alertKind).toBe('behind')
      fireEvent.click(screen.getByTestId('hub-chain-resubmit'))
      const stalled = await screen.findByTestId('hub-chain-resubmit-stalled')
      expect(stalled.textContent).toContain('Ask your server operator')
      expect(screen.queryByText("Couldn't restore them. Try again.")).toBeNull()
      expect(hubChainStatus(hub)?.kind).toBe('behind')
      await expect(assertHubSealable(hub)).rejects.toThrow('is behind this device')
    } finally {
      mocks.dropsAppends = false
      config.currentHubId = HUB
    }
  })
})
