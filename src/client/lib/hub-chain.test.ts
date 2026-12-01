/**
 * The desktop hub-chain gate (#2963): what loading a hub's chain concludes, and
 * that sealing in a hub fails CLOSED unless this device verified its chain.
 *
 * The crate's own verdicts (which chains are forks, which links unauthorised)
 * are pinned by the vectors through the production readers — the Tauri command
 * test in apps/desktop/src/crypto.rs and the bun:ffi reader. Here the crate
 * call is stubbed to answer as the crate does, and what is under test is this
 * module's handling of those answers: anchors, verdicts, the sealing gate.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const SIGNER = 'a'.repeat(64)
const mocks = vi.hoisted(() => ({
  pages: [] as { links: unknown[]; head: unknown; hasMore: boolean }[],
  anchors: new Map<string, { seq: number; hash: string }>(),
  verify: vi.fn(),
  fetchFails: false,
  /** The users the crate names as the chain's signers (`usersNamed`). */
  signers: [] as string[],
  /** What fetching a signer's user chain fails with, if anything. */
  sigchainFails: null as Error | null,
  appended: [] as unknown[],
  appendFails: [] as unknown[],
  bundles: [] as { bundle: string; permissions: string[] }[],
}))

vi.mock('./api', () => ({
  getHubChainPage: vi.fn(async () => {
    if (mocks.fetchFails) throw new Error('network down')
    return mocks.pages.shift() ?? { links: [], head: null, hasMore: false }
  }),
  getSigchain: vi.fn(async () => {
    if (mocks.sigchainFails) throw mocks.sigchainFails
    return { links: [{ seqNo: 1 }] }
  }),
  appendHubChainLink: vi.fn(async (_hub: string, link: unknown) => {
    const failure = mocks.appendFails.shift()
    if (failure) throw failure
    mocks.appended.push(link)
    return { head: null }
  }),
  createHub: vi.fn(),
  getHubFounding: vi.fn(),
  getHubBundles: vi.fn(async () => ({ bundles: mocks.bundles })),
  getPendingHubChainPage: vi.fn(),
  createInvite: vi.fn(),
  getActiveHub: vi.fn(),
}))
vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  getHubChainAnchor: vi.fn(async (hub: string) => mocks.anchors.get(hub) ?? null),
  setHubChainAnchor: vi.fn(async (hub: string, head: { seq: number; hash: string }) => { mocks.anchors.set(hub, head) }),
  hubChainCall: vi.fn(async (op: string, req: unknown) => {
    if (op === 'usersNamed') return { users: mocks.signers }
    if (op === 'verifySigchain') return { userPubkey: SIGNER, activeDevicePubkeys: [SIGNER], headSeq: 1, headHash: 'e'.repeat(64) }
    return mocks.verify(req)
  }),
  // The crate builds and signs: the stand-in only echoes the intent and the head it makes.
  hubChainSign: vi.fn(async (req: { prev: { seq: number }; intent: unknown }) => ({
    link: { seq: req.prev.seq + 1, intent: req.intent },
    head: { seq: req.prev.seq + 1, hash: (req.prev.seq + 1).toString(16).padStart(64, '0') },
  })),
  getDevicePubkeys: vi.fn(async () => ({ signingPubkeyHex: SIGNER })),
}))
vi.mock('./user-identity', () => ({ assertExtendsVerifiedHead: vi.fn(), initializeUserIdentity: vi.fn(), recordVerifiedHead: vi.fn(), toCryptoSigchainLink: (l: unknown) => l }))

const { assertHubSealable, HubChainUncheckedError, HubSealingStoppedError, hubChainStatus, loadHubChain, setMemberBundles, ensureBundlesDefined } = await import('./hub-chain')
const { ApiError } = await import('./api/client')

const H = (n: number) => n.toString(16).padStart(64, '0')
const link = (hub: string, seq: number) => ({ hub, seq, entryHash: H(seq), signerUser: H(99), body: { type: seq === 1 ? 'genesis' : 'policy' } })
const verified = (hub: string, seq: number) => ({ hub, head: { seq, hash: H(seq) }, state: {}, stateHash: H(0), alerts: [] })

let hubCounter = 0
function newHub(): string {
  hubCounter += 1
  return `hub-${hubCounter}`
}

beforeEach(() => {
  mocks.pages = []
  mocks.fetchFails = false
  mocks.signers = []
  mocks.sigchainFails = null
  mocks.verify.mockReset()
  mocks.appended = []
  mocks.appendFails = []
  mocks.bundles = []
})

describe('loadHubChain', () => {
  it('verifies through the crate against the stored anchor, then advances the anchor', async () => {
    const hub = newHub()
    mocks.anchors.set(hub, { seq: 1, hash: H(1) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 2))
    const status = await loadHubChain(hub)
    expect(status.kind).toBe('verified')
    expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ anchor: { seq: 1, hash: H(1) } }))
    expect(mocks.anchors.get(hub)).toEqual({ seq: 2, hash: H(2) })
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
  })

  it('records a fork when the crate refuses with chain_fork, keeps the anchor, and stops sealing', async () => {
    const hub = newHub()
    mocks.anchors.set(hub, { seq: 2, hash: H(2) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockRejectedValue(new Error('chain_fork: the served chain has a different link at the trusted seq 2'))
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.anchors.get(hub)).toEqual({ seq: 2, hash: H(2) })
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
  })

  it('records an unauthorised link as refused and stops sealing', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockRejectedValue(new Error('chain_unauthorised_signer: x may not sign a role_grant link at seq 2'))
    expect(await loadHubChain(hub)).toMatchObject({ kind: 'refused', code: 'chain_unauthorised_signer' })
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
  })

  it('logs the crate\'s code and detail when it refuses a chain, so an intermittent refusal is captured', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockRejectedValue(new Error('chain_unauthorised_signer: x may not sign a role_grant link at seq 2'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await loadHubChain(hub)
      expect(logged).toHaveBeenCalledWith(expect.stringContaining(`hub ${hub}: the chain was refused (chain_unauthorised_signer): chain_unauthorised_signer: x may not sign a role_grant link at seq 2`))
    } finally {
      logged.mockRestore()
    }
  })

  it('refuses a valid chain of ANOTHER hub served for this one', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified('some-other-hub', 1))
    expect(await loadHubChain(hub)).toMatchObject({ kind: 'refused', code: 'chain_hub_mismatch' })
    expect(mocks.anchors.has(hub)).toBe(false)
  })

  it('treats an empty chain as a fork once this device holds an anchor for the hub', async () => {
    const hub = newHub()
    mocks.anchors.set(hub, { seq: 3, hash: H(3) })
    expect((await loadHubChain(hub)).kind).toBe('fork')
  })

  it('fetches every page forward', async () => {
    const hub = newHub()
    mocks.pages = [
      { links: [link(hub, 1)], head: null, hasMore: true },
      { links: [link(hub, 2)], head: null, hasMore: false },
    ]
    mocks.verify.mockReturnValue(verified(hub, 2))
    await loadHubChain(hub)
    expect(mocks.verify.mock.calls[0][0].links).toHaveLength(2)
  })
})

describe('"could not check" is never a refusal (#3133)', () => {
  // A timed-out, 5xx or 429 request for a signer's user chain, while the
  // verifier's inputs are gathered, once read as "a change nobody authorised".
  it('a signer\'s user chain that cannot be fetched rejects the load: no verdict is recorded, and sealing is refused', async () => {
    const hub = newHub()
    mocks.signers = [SIGNER]
    // Worded like a crate code on purpose: what keeps a gathering failure out
    // of the verdict is WHERE it is gathered (before the crate is asked, as on
    // iOS and Android), not how the transport happens to word its error.
    mocks.sigchainFails = new Error('request_timeout: the sigchain request was aborted after 30s')
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 2))
    await expect(loadHubChain(hub)).rejects.toThrow('the sigchain request was aborted')
    expect(hubChainStatus(hub)).toBeUndefined()
    // The crate was never asked, so nothing it could say was guessed at.
    expect(mocks.verify).not.toHaveBeenCalled()
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubChainUncheckedError)
    expect(hubChainStatus(hub)?.kind).not.toBe('refused')
  })

  it('an earlier verdict is kept, not overwritten, when a re-check cannot be performed', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 1))
    expect((await loadHubChain(hub)).kind).toBe('verified')
    mocks.signers = [SIGNER]
    mocks.sigchainFails = new Error('API error 429: rate limited')
    mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
    await expect(loadHubChain(hub)).rejects.toThrow('rate limited')
    expect(hubChainStatus(hub)?.kind).toBe('verified')
  })

  it('a crate call that fails without a closed code (an IPC failure) rejects the load instead of being read as a refusal', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
    mocks.verify.mockRejectedValue(new Error('hub-chain call could not reach the crate (HTTP 502)'))
    await expect(loadHubChain(hub)).rejects.toThrow('could not reach the crate')
    expect(hubChainStatus(hub)).toBeUndefined()
  })
})

describe('the anchor never moves backwards (#3133 review)', () => {
  it('two concurrent loads of one hub share ONE verification; a shorter chain served after it cannot roll the anchor back', async () => {
    const hub = newHub()
    mocks.anchors.set(hub, { seq: 1, hash: H(1) })
    // The server answers the first request with the true chain (head 3) and
    // holds it back; a second caller (the banner beside the sealing gate)
    // arrives meanwhile. Later it serves a shorter chain (head 2).
    mocks.pages = [
      { links: [link(hub, 1), link(hub, 2), link(hub, 3)], head: null, hasMore: false },
      { links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false },
    ]
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve })
    mocks.verify.mockImplementation(async (req: { links: unknown[] }) => {
      if (req.links.length === 3) {
        await firstHeld
        return verified(hub, 3)
      }
      return verified(hub, 2)
    })
    const first = loadHubChain(hub)
    const second = loadHubChain(hub)
    releaseFirst()
    expect(await second).toBe(await first)
    expect(mocks.verify).toHaveBeenCalledTimes(1)
    expect(mocks.anchors.get(hub)).toEqual({ seq: 3, hash: H(3) })
    // The shorter chain, verified next, is checked against the advanced anchor
    // and cannot move it back.
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.verify.mock.calls[1][0]).toMatchObject({ anchor: { seq: 3, hash: H(3) } })
    expect(mocks.anchors.get(hub)).toEqual({ seq: 3, hash: H(3) })
  })

  it('refuses a verified head at the anchored seq with a different hash, as a fork, keeping the anchor', async () => {
    const hub = newHub()
    mocks.anchors.set(hub, { seq: 2, hash: H(2) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue({ ...verified(hub, 2), head: { seq: 2, hash: H(77) } })
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.anchors.get(hub)).toEqual({ seq: 2, hash: H(2) })
  })

  it('refuses a verified head below the anchor, as a fork', async () => {
    const hub = newHub()
    mocks.anchors.set(hub, { seq: 3, hash: H(3) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 2))
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.anchors.get(hub)).toEqual({ seq: 3, hash: H(3) })
  })
})

describe('assertHubSealable fails closed', () => {
  it('loads and verifies the chain first when this device has no verdict yet', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 1))
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
    expect(mocks.verify).toHaveBeenCalledTimes(1)
  })

  it('refuses to seal in a hub the server says has no chain', async () => {
    const hub = newHub()
    expect((await loadHubChain(hub)).kind).toBe('none')
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
  })

  it('re-verifies once a verification is older than its lifetime, and refuses if the re-check fails', async () => {
    const hub = newHub()
    mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 1))
    await assertHubSealable(hub)
    vi.useFakeTimers({ now: Date.now() + 6 * 60 * 1000 })
    try {
      mocks.fetchFails = true
      await expect(assertHubSealable(hub)).rejects.toThrow(HubChainUncheckedError)
      await expect(assertHubSealable(hub)).rejects.toThrow('network down')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses to seal when the chain cannot be fetched', async () => {
    const hub = newHub()
    mocks.fetchFails = true
    await expect(assertHubSealable(hub)).rejects.toThrow(HubChainUncheckedError)
    await expect(assertHubSealable(hub)).rejects.toThrow('network down')
  })
})

describe('role writes are signed links built from intent (#3133)', () => {
  const MEMBER = 'b'.repeat(64)
  /** A verified chain at `seq` where the signer holds `signerPerms` and MEMBER holds `memberBundles`. */
  const chainAt = (hub: string, seq: number, signerPerms: string[], memberBundles: string[], defined: string[]) => {
    const page = { links: [link(hub, 1)], head: null, hasMore: false }
    mocks.pages = [page, page, page, page]
    // The chain the crate verifies grows by every link appended.
    mocks.verify.mockImplementation(() => ({
      ...verified(hub, seq + mocks.appended.length),
      state: {
        bootstrap: 0,
        founder: SIGNER,
        bundles: defined.map(b => ({ bundle: b, permissions: [], permsHash: H(1) })),
        members: [
          { user: SIGNER, bundles: ['role-hub-admin'], permissions: signerPerms },
          ...(memberBundles.length ? [{ user: MEMBER, bundles: memberBundles, permissions: [] }] : []),
        ],
      },
    }))
  }
  const intents = () => (mocks.appended as { intent: unknown }[]).map(l => l.intent)

  it('grants what the member lacks and revokes what they hold beyond it, on the verified head', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], ['role-reviewer'], ['role-reviewer', 'role-volunteer'])
    await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])
    expect(intents()).toEqual([
      { type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' },
      { type: 'roleRevoke', user: MEMBER, bundle: 'role-reviewer' },
    ])
    expect((mocks.appended[0] as { seq: number }).seq).toBe(5)
    expect(mocks.anchors.get(hub)).toEqual({ seq: 6, hash: H(6) })
  })

  it('defines an undefined bundle first, with the permissions the client ships for a default role', async () => {
    const hub = newHub()
    const { DEFAULT_ROLES, expandPermissions } = await import('@shared/permissions')
    const volunteer = expandPermissions(DEFAULT_ROLES.find(r => r.id === 'role-volunteer')!.permissions)
    mocks.bundles = [{ bundle: 'role-volunteer', permissions: volunteer }]
    chainAt(hub, 2, ['hubs:manage-members', ...volunteer], [], [])
    await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])
    expect(intents()).toEqual([
      { type: 'bundlePolicy', bundle: 'role-volunteer', permissions: volunteer },
      { type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' },
    ])
  })

  it('refuses to sign a server-named set that differs from a default role\'s own', async () => {
    const hub = newHub()
    mocks.bundles = [{ bundle: 'role-volunteer', permissions: ['calls:answer', 'hubs:manage-members'] }]
    chainAt(hub, 2, ['*'], [], [])
    await expect(ensureBundlesDefined(hub, SIGNER, ['role-volunteer'])).rejects.toThrow(/not the role's own/)
    expect(mocks.appended).toEqual([])
  })

  it('refuses to sign a bundle granting a permission the signer does not hold', async () => {
    const hub = newHub()
    mocks.bundles = [{ bundle: 'custom-bundle', permissions: ['calls:answer', 'settings:manage'] }]
    chainAt(hub, 2, ['hubs:manage-members', 'calls:answer'], [], [])
    await expect(ensureBundlesDefined(hub, SIGNER, ['custom-bundle'])).rejects.toThrow(/does not hold: settings:manage/)
    expect(mocks.appended).toEqual([])
  })

  it('a lost head race (409) re-reads, re-decides and re-signs', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], [], ['role-volunteer'])
    mocks.appendFails = [new ApiError(409, '{"code":"chain_head_moved"}')]
    await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])
    expect(intents()).toEqual([{ type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' }])
  })

  it('a chain_last_admin refusal (409) is not retried: re-signing the same intent cannot succeed', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], [], ['role-volunteer'])
    const refusal = new ApiError(409, '{"code":"chain_last_admin"}')
    mocks.appendFails = [refusal, new ApiError(409, '{"code":"chain_last_admin"}')]
    await expect(setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])).rejects.toBe(refusal)
    // One attempt, refused; the second queued refusal was never reached.
    expect(mocks.appendFails).toHaveLength(1)
    expect(mocks.appended).toEqual([])
  })
})

