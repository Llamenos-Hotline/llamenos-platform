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
  /** The chain this device holds per hub (`getHubChainHeld`). */
  held: new Map<string, { head: { seq: number; hash: string }; links: unknown[] }>(),
  /**
   * A server's stored chain per hub: when a hub is here, reads serve it and
   * appends extend it (compare-and-set on seq, as the server does) — in
   * place of the canned `pages`.
   */
  server: new Map<string, { seq: number; entryHash: string }[]>(),
  verify: vi.fn(),
  verifyBehind: vi.fn(),
  fetchFails: false,
  /** The users the crate names as the chain's signers (`usersNamed`). */
  signers: [] as string[],
  /** What fetching a signer's user chain fails with, if anything. */
  sigchainFails: null as Error | null,
  appended: [] as unknown[],
  appendFails: [] as unknown[],
  bundles: [] as { bundle: string; permissions: string[] }[],
  invitesCreated: [] as unknown[],
  templateRoles: [] as string[],
  /** The crate's verdict per invite record, by `sig`: a record verifies unless listed. */
  refusedInvites: new Set<string>(),
}))

vi.mock('./api', () => ({
  getHubChainPage: vi.fn(async (hub: string) => {
    if (mocks.fetchFails) throw new Error('network down')
    const stored = mocks.server.get(hub)
    if (stored) return { links: [...stored], head: null, hasMore: false }
    return mocks.pages.shift() ?? { links: [], head: null, hasMore: false }
  }),
  getSigchain: vi.fn(async (user: string) => {
    if (mocks.sigchainFails) throw mocks.sigchainFails
    return { links: [{ seqNo: 1, signerPubkey: user }] }
  }),
  appendHubChainLink: vi.fn(async (hub: string, link: unknown) => {
    const failure = mocks.appendFails.shift()
    if (failure) throw failure
    const stored = mocks.server.get(hub)
    if (stored) {
      const l = link as { seq: number; entryHash: string }
      // The server stores only a link at its head + 1; anything else loses the head race.
      if (l.seq !== stored.length + 1) {
        const { ApiError } = await import('./api/client')
        throw new ApiError(409, JSON.stringify({ error: 'moved', code: 'chain_head_moved', head: null }))
      }
      stored.push(l)
    }
    mocks.appended.push(link)
    return { head: null }
  }),
  createHub: vi.fn(),
  getHubFounding: vi.fn(),
  getHubBundles: vi.fn(async () => ({ bundles: mocks.bundles })),
  getPendingHubChainPage: vi.fn(),
  createInvite: vi.fn(async (body: unknown) => { mocks.invitesCreated.push(body); return { invite: { code: (body as { code: string }).code } } }),
  getInviteDefaultRoles: vi.fn(async () => ({ roleIds: mocks.templateRoles })),
  getActiveHub: vi.fn(),
}))
vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  getHubChainAnchor: vi.fn(async (hub: string) => mocks.anchors.get(hub) ?? null),
  getHubChainHeld: vi.fn(async (hub: string) => mocks.held.get(hub) ?? null),
  setHubChainHeld: vi.fn(async (hub: string, held: { head: { seq: number; hash: string }; links: unknown[] }) => { mocks.held.set(hub, held) }),
  setHubChainAnchor: vi.fn(async (hub: string, head: { seq: number; hash: string }) => { mocks.anchors.set(hub, head) }),
  hubChainCall: vi.fn(async (op: string, req: unknown) => {
    if (op === 'usersNamed') return { users: mocks.signers }
    if (op === 'verifyInvite') {
      const { invite } = req as { invite: { sig: string; inviter: string; bundles: string[] } }
      if (mocks.refusedInvites.has(invite.sig)) throw new Error('invite_bad_signature: signature by inviterDevice does not verify')
      return { hub: 'x', inviter: invite.inviter, inviteCodeHash: H(7), bundles: invite.bundles, anchor: { seq: 1, hash: H(1) } }
    }
    if (op === 'verifySigchain') return { userPubkey: SIGNER, activeDevicePubkeys: [SIGNER], headSeq: 1, headHash: 'e'.repeat(64) }
    if (op === 'verifyBehind') return mocks.verifyBehind(req)
    return mocks.verify(req)
  }),
  // The crate builds and signs: the stand-in only echoes the intent and the head it makes.
  // The crate hashes the code and builds the record; the stand-in echoes the intent it was handed.
  hubInviteSign: vi.fn(async (intent: { hub: string; code: string; bundles: string[]; anchor: unknown; inviter: string; inviterUserHead: unknown }) => ({
    hub: intent.hub, inviteCodeHash: H(7), bundles: intent.bundles, anchor: intent.anchor, inviter: intent.inviter,
    inviterUserHead: intent.inviterUserHead, inviterDevice: SIGNER, sig: 's'.repeat(128),
  })),
  hubChainSign: vi.fn(async (req: { hub: string; prev: { seq: number }; intent: unknown }) => ({
    link: { hub: req.hub, seq: req.prev.seq + 1, entryHash: (req.prev.seq + 1).toString(16).padStart(64, '0'), intent: req.intent },
    head: { seq: req.prev.seq + 1, hash: (req.prev.seq + 1).toString(16).padStart(64, '0') },
  })),
  getDevicePubkeys: vi.fn(async () => ({ signingPubkeyHex: SIGNER })),
}))
vi.mock('./user-identity', () => ({ assertExtendsVerifiedHead: vi.fn(), initializeUserIdentity: vi.fn(), recordVerifiedHead: vi.fn(), toCryptoSigchainLink: (l: unknown) => l }))

const { appendIntents, assertHubSealable, HubChainUncheckedError, HubSealingStoppedError, hubChainStatus, loadHubChain, resubmitHeldLinks, setMemberBundles, ensureBundlesDefined, createAnchoredInvite, verifyInviteRecords } = await import('./hub-chain')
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
  mocks.verifyBehind.mockReset()
  mocks.server.clear()
  mocks.appended = []
  mocks.appendFails = []
  mocks.bundles = []
  mocks.invitesCreated = []
  mocks.templateRoles = []
  mocks.refusedInvites = new Set()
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


describe('invites are signed by the inviter (#3142)', () => {
  const chainWith = (hub: string, defined: string[]) => {
    const page = { links: [link(hub, 1)], head: null, hasMore: false }
    mocks.pages = [page, page, page, page]
    mocks.verify.mockImplementation(() => ({
      ...verified(hub, 4),
      state: {
        bootstrap: 0,
        founder: SIGNER,
        bundles: defined.map(b => ({ bundle: b, permissions: [], permsHash: H(1) })),
        members: [{ user: SIGNER, bundles: ['role-hub-admin'], permissions: ['hubs:manage-members', 'invites:create'] }],
      },
    }))
  }

  it('signs the chosen roles at the verified head, with the code it chose, and sends the signature with the invite', async () => {
    const hub = newHub()
    chainWith(hub, ['role-volunteer'])
    const invite = await createAnchoredInvite(SIGNER, { name: 'n', phone: '', roleIds: ['role-volunteer'], hubId: hub })
    const body = mocks.invitesCreated[0] as { code: string; roleIds: string[]; anchor: { hub: string; seq: number; hash: string }; inviterSignature: Record<string, unknown> }
    expect(invite.code).toBe(body.code)
    expect(body.code).toMatch(/^[0-9a-f-]{36}$/)
    expect(body.roleIds).toEqual(['role-volunteer'])
    expect(body.anchor).toEqual({ hub, seq: 4, hash: H(4) })
    expect(body.inviterSignature).toEqual({ inviterDevice: SIGNER, inviterUserHead: { seq: 1, hash: 'e'.repeat(64) }, sig: 's'.repeat(128) })
  })

  it('signs the hub template\'s default role when none is chosen, never an empty set', async () => {
    const hub = newHub()
    chainWith(hub, ['role-volunteer'])
    mocks.templateRoles = ['role-volunteer']
    await createAnchoredInvite(SIGNER, { name: 'n', phone: '', hubId: hub })
    expect((mocks.invitesCreated[0] as { roleIds: string[] }).roleIds).toEqual(['role-volunteer'])
  })

  it('refuses to mint an invite naming no role at all', async () => {
    const hub = newHub()
    chainWith(hub, [])
    await expect(createAnchoredInvite(SIGNER, { name: 'n', phone: '', hubId: hub })).rejects.toThrow(/Choose a role/)
    expect(mocks.invitesCreated).toEqual([])
  })

  describe('verifyInviteRecords', () => {
    const record = (inviter: string, sig: string) => ({ hub: 'h', inviteCodeHash: H(7), bundles: ['role-volunteer'], anchor: { seq: 1, hash: H(1) }, inviter, inviterUserHead: { seq: 1, hash: H(1) }, inviterDevice: inviter, sig })

    it('asks the crate about each record, with the inviter\'s own user chain and this device\'s anchor, and reports each verdict in place', async () => {
      const hub = newHub()
      mocks.anchors.set(hub, { seq: 1, hash: H(1) })
      mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
      mocks.signers = [SIGNER]
      mocks.refusedInvites = new Set(['bad'])
      const verdicts = await verifyInviteRecords(hub, [record('c'.repeat(64), 'good'), record('c'.repeat(64), 'bad')])
      expect(verdicts.map(v => v !== null)).toEqual([true, false])
      const { getSigchain } = await import('./api')
      // The chain's signers are fetched by the crate's own naming; the inviter, who signed no link, is fetched on top.
      expect(vi.mocked(getSigchain).mock.calls.map(c => c[0])).toContain('c'.repeat(64))
    })

    it('fetches each inviter\'s user chain once, whatever the case of the pubkey a record names it by', async () => {
      const hub = newHub()
      mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
      mocks.signers = [SIGNER]
      const { getSigchain } = await import('./api')
      vi.mocked(getSigchain).mockClear()
      // SIGNER signed a hub link, so its chain is fetched already; 'c' signed none.
      await verifyInviteRecords(hub, [record(SIGNER.toUpperCase(), 'one'), record('c'.repeat(64), 'two'), record('C'.repeat(64), 'three')])
      expect(vi.mocked(getSigchain).mock.calls.map(c => c[0]).sort()).toEqual([SIGNER, 'c'.repeat(64)])
    })

    it('rejects, not "refuses", when a user chain could not be fetched: that is not a verdict on the record', async () => {
      const hub = newHub()
      mocks.pages = [{ links: [link(hub, 1)], head: null, hasMore: false }]
      mocks.sigchainFails = new Error('503')
      await expect(verifyInviteRecords(hub, [record('c'.repeat(64), 'good')])).rejects.toThrow('503')
    })
  })
})

describe('a server restored from a backup is behind, not forked (#3717)', () => {
  type L = ReturnType<typeof link>
  /** A link at `seq` of a DIFFERENT history: same seq, another hash. */
  const rewritten = (hub: string, seq: number): L => ({ ...link(hub, seq), entryHash: H(0x1000 + seq) })

  /**
   * Answer as the crate does — the boundary itself is pinned in the crate
   * (`hub_chain::verify_hub_behind` tests) and over the real binding in the
   * worker's hub-chain-restore suite. `verify`: the served chain must hold the
   * anchor. `verifyBehind`: the served chain must be a strict prefix of the
   * held one, ending below the anchor.
   */
  function crateAnswers(hub: string) {
    mocks.verify.mockImplementation((req: { links: L[]; anchor?: { seq: number; hash: string } }) => {
      const { links, anchor } = req
      if (anchor && links[anchor.seq - 1]?.entryHash !== anchor.hash) throw new Error('chain_fork: the served chain does not contain the trusted head')
      return verified(hub, links.length)
    })
    mocks.verifyBehind.mockImplementation((req: { links: L[]; held: L[]; anchor: { seq: number; hash: string } }) => {
      const { links, held, anchor } = req
      if (links.length === 0 || links.length >= anchor.seq) throw new Error('chain_fork: not below the anchor')
      if (held[anchor.seq - 1]?.entryHash !== anchor.hash || held.length <= links.length) throw new Error('chain_fork: the held chain does not reach the anchor')
      if (links.some((l, i) => l.entryHash !== held[i].entryHash)) throw new Error(`chain_fork: a different link at seq ${links.findIndex((l, i) => l.entryHash !== held[i].entryHash) + 1}`)
      return { servedHead: { seq: links.length, hash: links[links.length - 1].entryHash }, resubmit: held.slice(links.length), verified: verified(hub, held.length) }
    })
  }

  /** This device verified `seqs` links of `hub` (so it holds them and anchors the last). */
  async function deviceVerified(hub: string, seqs: number): Promise<L[]> {
    const chain = Array.from({ length: seqs }, (_, i) => link(hub, i + 1))
    mocks.server.set(hub, [...chain])
    expect((await loadHubChain(hub)).kind).toBe('verified')
    expect(mocks.anchors.get(hub)).toEqual({ seq: seqs, hash: H(seqs) })
    expect(mocks.held.get(hub)?.links).toEqual(chain)
    return chain
  }

  it('reads a strict prefix of the held chain as behind, stops sealing, and resumes once it re-submits the lost links', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 5)
    // The server is restored to its backup, taken at seq 3.
    mocks.server.set(hub, chain.slice(0, 3))
    const status = await loadHubChain(hub)
    expect(status).toMatchObject({ kind: 'behind', behind: { servedHead: { seq: 3 }, resubmit: chain.slice(3) } })
    // The anchor did not move back, and the held chain was not cut to the server's.
    expect(mocks.anchors.get(hub)).toEqual({ seq: 5, hash: H(5) })
    expect(mocks.held.get(hub)?.links).toEqual(chain)
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
    // Re-submitting puts exactly the lost links back, in order, on the server's head.
    const after = await resubmitHeldLinks(hub)
    expect(after.kind).toBe('verified')
    expect(mocks.appended).toEqual(chain.slice(3))
    expect(mocks.server.get(hub)).toEqual(chain)
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
  })

  it('a device that was behind seals again once ANOTHER device re-submitted the links', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 4)
    mocks.server.set(hub, chain.slice(0, 2))
    expect((await loadHubChain(hub)).kind).toBe('behind')
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
    // Another member's device re-submits; this one re-checks at its next seal.
    mocks.server.set(hub, [...chain])
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
    expect(hubChainStatus(hub)?.kind).toBe('verified')
    expect(mocks.appended).toEqual([])
  })

  it('a re-submission racing another device\'s re-submission of the same links finishes on the chain', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 5)
    mocks.server.set(hub, chain.slice(0, 3))
    expect((await loadHubChain(hub)).kind).toBe('behind')
    // Another device lands seq 4 first: this device's seq 4 loses the head race.
    mocks.server.get(hub)!.push(chain[3])
    const { ApiError } = await import('./api/client')
    mocks.appendFails = [new ApiError(409, JSON.stringify({ error: 'moved', code: 'chain_head_moved', head: null }))]
    expect((await resubmitHeldLinks(hub)).kind).toBe('verified')
    expect(mocks.server.get(hub)).toEqual(chain)
  })

  it('a DIFFERENT link at an anchored seq is still a fork: nothing is re-submitted and sealing stays stopped', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 4)
    // As long as the anchor, but another link at the anchored seq 4.
    mocks.server.set(hub, [...chain.slice(0, 3), rewritten(hub, 4)])
    expect((await loadHubChain(hub)).kind).toBe('fork')
    // Shorter than the anchor, with a different link at seq 2 — a rewrite, not a restore.
    mocks.server.set(hub, [chain[0], rewritten(hub, 2)])
    const status = await loadHubChain(hub)
    expect(status.kind).toBe('fork')
    expect(status.kind === 'fork' && status.detail).toContain('not a restore')
    expect(await resubmitHeldLinks(hub)).toMatchObject({ kind: 'fork' })
    expect(mocks.appended).toEqual([])
    expect(mocks.server.get(hub)).toEqual([chain[0], rewritten(hub, 2)])
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
    expect(mocks.anchors.get(hub)).toEqual({ seq: 4, hash: H(4) })
    expect(mocks.held.get(hub)?.links).toEqual(chain)
  })

  it('a device holding no links beyond the restored head simply follows the restored chain', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 2)
    // The server is restored to a backup at seq 3 (this device last saw seq 2), then grows.
    const restored = [...chain, link(hub, 3)]
    mocks.server.set(hub, restored)
    expect((await loadHubChain(hub)).kind).toBe('verified')
    expect(mocks.anchors.get(hub)).toEqual({ seq: 3, hash: H(3) })
    expect(mocks.held.get(hub)).toEqual({ head: { seq: 3, hash: H(3) }, links: restored })
    expect(mocks.verifyBehind).not.toHaveBeenCalled()
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
  })

  it('a link this device appends joins the chain it holds, so a restore that loses it is proved behind', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 2)
    await appendIntents(hub, SIGNER, () => [{ type: 'roleRevoke', user: SIGNER, bundle: 'b' }])
    const own = mocks.appended[0]
    expect(mocks.anchors.get(hub)).toEqual({ seq: 3, hash: H(3) })
    expect(mocks.held.get(hub)).toEqual({ head: { seq: 3, hash: H(3) }, links: [...chain, own] })
    // The server is restored to before this device's own link.
    mocks.server.set(hub, [...chain])
    expect(await loadHubChain(hub)).toMatchObject({ kind: 'behind', behind: { resubmit: [own] } })
  })

  it('a device that holds no links for the hub (an invite anchor only) cannot prove a restore: the fork stands', async () => {
    const hub = newHub()
    crateAnswers(hub)
    mocks.anchors.set(hub, { seq: 4, hash: H(4) })
    mocks.server.set(hub, [link(hub, 1), link(hub, 2)])
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.verifyBehind).not.toHaveBeenCalled()
  })

  it('a signer\'s user chain that cannot be fetched while proving a restore rejects: no verdict, sealing paused', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 4)
    mocks.server.set(hub, chain.slice(0, 2))
    mocks.signers = [SIGNER]
    mocks.sigchainFails = new Error('503')
    await expect(loadHubChain(hub)).rejects.toThrow('503')
    expect(hubChainStatus(hub)?.kind).toBe('verified')
    expect(mocks.verifyBehind).not.toHaveBeenCalled()
  })
})
