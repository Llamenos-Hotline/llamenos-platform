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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { HubChainVerified, LinkIntent } from '@protocol/schemas/hub-chain'
import type { AdminJob } from './admin-jobs'

const SIGNER = 'a'.repeat(64)
// The anchors and held chains are stored for real: platform.ts writes them to
// the device vault over IPC, and the IPC mock's vault (tests/mocks/tauri-core.ts)
// refuses any record name the Rust vault refuses (apps/desktop/src/vault.rs —
// the two allowlists are pinned equal by vault-records.test.ts). A stand-in for
// the storage functions could never see that allowlist (#3721 review).
vi.hoisted(() => { vi.stubEnv('PLAYWRIGHT_TEST', 'true') })
vi.mock('@tauri-apps/api/core', async () => await import('../../../tests/mocks/tauri-core'))
const mocks = vi.hoisted(() => ({
  pages: [] as { links: unknown[]; head: unknown; hasMore: boolean }[],
  /** The secure store's erasure-revoke notices, by admin, then hub. */
  erasureNotices: new Map<string, Record<string, string[]>>(),
  /** The `ApiError` class hub-chain.ts was loaded with (set once, after the imports). */
  ApiError: null as (typeof import('./api/client'))['ApiError'] | null,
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
  /** What fetching ONE user's chain fails with: a signer the server's chain does not name is refused it (403). */
  sigchainFailsFor: new Map<string, Error>(),
  /** The user chain the server stores per user, when a test sets one; otherwise a one-link chain. */
  userChains: new Map<string, { seqNo: number; signerPubkey: string; entryHash: string }[]>(),
  /** The user-chain head each hub link pins (by the link's entryHash): `usersNamed` names its user. */
  pins: new Map<string, { user: string; seq: number }>(),
  appended: [] as unknown[],
  appendFails: [] as unknown[],
  /** The server answers every append with success and keeps none of them. */
  dropsAppends: false,
  bundles: [] as { bundle: string; permissions: string[] }[],
  invitesCreated: [] as unknown[],
  templateRoles: [] as string[],
  /** The crate's verdict per invite record, by `sig`: a record verifies unless listed. */
  refusedInvites: new Set<string>(),
  /** Whether the key manager is unlocked: only then does the keyring follow the chain. */
  unlocked: false,
  /** The unlocked user, when it is not SIGNER. */
  user: null as string | null,
  /** Every group whose current epoch the crate would call stale, until a link rotates it. */
  stale: [] as { group: string; kind: string; subject: string; epoch: number; departed: string[]; firstMembers: string[]; reason: string }[],
  /**
   * The grants the server stores, in the order it stored them: a rotation's
   * with its link (#3247), the pending-grant job's by upload.
   */
  granted: [] as unknown[],
  /**
   * The crate keyring's secrets in this process (group ids): what a lock or a
   * dead process loses. A secret comes back only from a grant the server stores.
   */
  keyring: new Set<string>(),
  /** The durable grant outbox, per hub (the secure store, stood in for). */
  outbox: new Map<string, unknown[]>(),
  /** What the grant upload fails with, if anything. */
  grantsFail: null as Error | null,
  /** The restore hold the chain read reports (#3729 rule 7), and each lift asked for, by head. */
  restoreHoldUntil: undefined as string | undefined,
  lifted: [] as { hub: string; head: { seq: number; hash: string }; anchor: { seq: number; hash: string } }[],
  /** The members the server reports erased. */
  erased: [] as string[],
  /** While set, a group epoch's append waits on it: a re-key held open. */
  epochGate: null as Promise<void> | null,
  /**
   * The process dies after this many group epochs have landed: the next
   * epoch's append never answers, and `died` is called. `null`: it lives.
   */
  dieAfterEpochs: null as number | null,
  died: null as (() => void) | null,
  /** Locks the key manager once this many group epochs have landed (`null`: never). */
  lockAfterEpochs: null as number | null,
  /** The active hub the keyring banner shows. */
  currentHub: null as string | null,
}))

vi.mock('@/lib/config', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/config')>()),
  useConfig: () => ({ currentHubId: mocks.currentHub }),
}))
vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key) }),
}))

vi.mock('./key-manager', async importOriginal => ({
  ...(await importOriginal<typeof import('./key-manager')>()),
  isUnlocked: () => mocks.unlocked,
  getPublicKeyHex: () => mocks.user ?? SIGNER,
}))

vi.mock('./api', () => ({
  getHubChainPage: vi.fn(async (hub: string) => {
    if (mocks.fetchFails) throw new Error('network down')
    const held = mocks.restoreHoldUntil === undefined ? {} : { restoreHoldUntil: mocks.restoreHoldUntil }
    const stored = mocks.server.get(hub)
    if (stored) return { links: [...stored], head: null, hasMore: false, ...held }
    return { ...(mocks.pages.shift() ?? { links: [], head: null, hasMore: false }), ...held }
  }),
  liftHubRestoreHold: vi.fn(async (hub: string, head: { seq: number; hash: string }, anchor: { seq: number; hash: string }) => {
    mocks.lifted.push({ hub, head, anchor })
    return { wasHeld: true }
  }),
  getSigchain: vi.fn(async (user: string) => {
    if (mocks.sigchainFails) throw mocks.sigchainFails
    const refused = mocks.sigchainFailsFor.get(user)
    if (refused) throw refused
    return { links: mocks.userChains.get(user) ?? [{ seqNo: 1, signerPubkey: user }] }
  }),
  appendHubChainLink: vi.fn(async (hub: string, link: unknown, grants?: unknown[]) => {
    const rotates = (link as { rotate?: string }).rotate !== undefined
    const epochsLanded = (mocks.appended as { rotate?: string }[]).filter(l => l.rotate).length
    if (rotates && mocks.dieAfterEpochs !== null && epochsLanded >= mocks.dieAfterEpochs) {
      mocks.died?.()
      return new Promise<never>(() => {})
    }
    if (rotates && mocks.epochGate) await mocks.epochGate
    const failure = mocks.appendFails.shift()
    if (failure) throw failure
    const stored = mocks.server.get(hub)
    if (stored && !mocks.dropsAppends) {
      const l = link as { seq: number; entryHash: string }
      // The server stores only a link at its head + 1; anything else loses the head race.
      if (l.seq !== stored.length + 1) {
        // The ApiError class hub-chain.ts was loaded with: a test that resets the
        // module registry (the re-key tests) would make a fresh import here a
        // different class, which hub-chain's `instanceof` does not recognise.
        throw new mocks.ApiError!(409, JSON.stringify({ error: 'moved', code: 'chain_head_moved', head: null }))
      }
      stored.push(l)
    }
    mocks.appended.push(link)
    // One transaction: the link and the grants sent with it.
    mocks.granted.push(...(grants ?? []))
    if (rotates && mocks.lockAfterEpochs !== null && epochsLanded + 1 >= mocks.lockAfterEpochs) {
      // The lock right after the 201: the keyring is zeroed (`lockCrypto`).
      mocks.unlocked = false
      mocks.keyring.clear()
    }
    return { head: null }
  }),
  createHub: vi.fn(),
  getHubFounding: vi.fn(),
  getHubBundles: vi.fn(async () => ({ bundles: mocks.bundles, catalogVersion: 1 })),
  getPendingHubChainPage: vi.fn(),
  createInvite: vi.fn(async (body: unknown) => { mocks.invitesCreated.push(body); return { invite: { code: (body as { code: string }).code } } }),
  getInviteDefaultRoles: vi.fn(async () => ({ roleIds: mocks.templateRoles })),
  getActiveHub: vi.fn(),
  getErasedMembers: vi.fn(async () => ({ members: mocks.erased })),
  getPendingMembers: vi.fn(async () => ({ members: [] })),
  postHeaderWork: vi.fn(async () => ({ items: [], cursor: null, deleted: 0, waiting: 0, lapsed: 0 })),
  getMyGrants: vi.fn(async () => ({ grants: (mocks.granted as { ownerUser: string }[]).filter(g => g.ownerUser === SIGNER) })),
  getGrantIndex: vi.fn(async () => ({ existing: (mocks.granted as { group: string; epoch: number; rkeyId: string }[]).map(({ group, epoch, rkeyId }) => ({ group, epoch, rkeyId })) })),
  postGrants: vi.fn(async (_hub: string, body: { grants: unknown[] }) => {
    if (mocks.grantsFail) throw mocks.grantsFail
    mocks.granted.push(...body.grants)
    return { stored: body.grants.length }
  }),
}))
vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  getErasureNotices: vi.fn(async (by: string) => mocks.erasureNotices.get(by) ?? {}),
  updateErasureNotices: vi.fn(async (by: string, change: (prev: Record<string, string[]>) => Record<string, string[]>) => {
    const next = change(mocks.erasureNotices.get(by) ?? {})
    mocks.erasureNotices.set(by, next)
    return next
  }),
  hubChainCall: vi.fn(async (op: string, req: unknown) => {
    if (op === 'usersNamed') {
      const { links } = req as { links: { entryHash: string }[] }
      const pinned = links.flatMap(l => { const pin = mocks.pins.get(l.entryHash); return pin ? [pin.user] : [] })
      return { users: [...new Set([...mocks.signers, ...pinned])] }
    }
    if (op === 'verifyInvite') {
      const { invite } = req as { invite: { sig: string; inviter: string; bundles: string[] } }
      if (mocks.refusedInvites.has(invite.sig)) throw new Error('invite_bad_signature: signature by inviterDevice does not verify')
      return { hub: 'x', inviter: invite.inviter, inviteCodeHash: H(7), bundles: invite.bundles, anchor: { seq: 1, hash: H(1) } }
    }
    if (op === 'verifySigchain') {
      // A test's user chain (`userChain` in the #3729 tests) verifies as a whole unless a link is forged.
      const chain = (req as { links?: { signerPubkey: string; entryHash?: string }[] }).links ?? []
      if (chain.length > 0 && chain.every(l => l.entryHash !== undefined)) {
        if (chain.some(l => l.entryHash === 'forged')) throw new Error('sigchain_bad_signature: a link signature does not verify')
        return { userPubkey: chain[0].signerPubkey, activeDevicePubkeys: [SIGNER], headSeq: chain.length, headHash: chain[chain.length - 1].entryHash }
      }
      return { userPubkey: SIGNER, activeDevicePubkeys: [SIGNER], headSeq: 1, headHash: 'e'.repeat(64) }
    }
    if (op === 'verifyBehind') return mocks.verifyBehind(req)
    return mocks.verify(req)
  }),
  // The crate builds and signs: the stand-in only echoes the intent and the head it makes.
  // The crate hashes the code and builds the record; the stand-in echoes the intent it was handed.
  hubInviteSign: vi.fn(async (intent: { hub: string; code: string; bundles: string[]; anchor: unknown; inviter: string; inviterUserHead: unknown }) => ({
    hub: intent.hub, inviteCodeHash: H(7), bundles: intent.bundles, anchor: intent.anchor, inviter: intent.inviter,
    inviterUserHead: intent.inviterUserHead, inviterDevice: SIGNER, sig: 's'.repeat(128),
  })),
  // A genesis has no `prev`: it is seq 1.
  hubChainSign: vi.fn(async (req: { hub: string; prev: { seq: number } | null; signerUser: string; signerUserHead: { seq: number; hash: string }; intent: unknown }) => {
    const seq = (req.prev?.seq ?? 0) + 1
    return {
      link: { hub: req.hub, seq, entryHash: seq.toString(16).padStart(64, '0'), signerUser: req.signerUser, signerUserHead: req.signerUserHead, intent: req.intent },
      head: { seq, hash: seq.toString(16).padStart(64, '0') },
    }
  }),
  getDevicePubkeys: vi.fn(async () => ({ signingPubkeyHex: SIGNER })),
  getGrantOutbox: vi.fn(async (hub: string) => mocks.outbox.get(hub) ?? []),
  updateGrantOutbox: vi.fn(async (hub: string, change: (prev: unknown[]) => unknown[]) => {
    const next = change(mocks.outbox.get(hub) ?? [])
    mocks.outbox.set(hub, next)
    return next
  }),
  // The crate's keyring: a group stays stale until an appended link rotates it.
  // A rotation's secret is in `keyring` (this process) from the moment it is
  // built; it is held only while the chain signs it, and after a lock or a
  // restart only if a grant the server stores brings it back.
  v2Call: vi.fn(async (_user: string, op: string, req: KeyringRequest) => keyringCall(op, req)),
  // A tier's plaintext crosses as bytes (#3247); the seal is the same keyring's.
  v2SealTier: vi.fn(async (req: KeyringRequest) => keyringCall('sealTier', req)),
}))
type KeyringRequest = { target?: { group?: string; subject?: string }; reason?: string; grants?: { group: string; ownerUser: string }[]; existing?: { group: string }[]; groups?: { subject: string }[] }
function keyringCall(op: string, req: KeyringRequest): unknown {
  {
    const landed = (mocks.appended as { rotate?: string }[]).flatMap(l => (l.rotate ? [l.rotate] : []))
    const held = () => [...mocks.keyring].filter(g => landed.includes(g))
    // As the crate derives it from the chain: a memberless group is pending for
    // its first members only once a grant to one of them has landed.
    const grantedUsers = (mocks.appended as { intent?: { type: string; user?: string } }[])
      .flatMap(l => (l.intent?.type === 'roleGrant' && l.intent.user ? [l.intent.user] : []))
    const pendingNow = () => mocks.stale.filter(g => !landed.includes(g.group)
      && (g.departed.length > 0 || g.firstMembers.some(u => grantedUsers.includes(u))))
    if (op === 'rotationPending') return { pending: pendingNow() }
    if (op === 'rotateGroup') {
      // A `create` names the purpose group's subject; the stand-in uses it as the group id.
      const group = (req.target?.group ?? req.target?.subject) as string
      mocks.keyring.add(group)
      return {
        link: { rotate: group, reason: req.reason, body: { type: 'group_epoch', group, epoch: 2 } },
        grants: [{ group, epoch: 2, rkeyId: group, ownerUser: SIGNER }],
        unreachable: [],
      }
    }
    if (op === 'pendingGrants') {
      const stored = new Set((req.existing ?? []).map(g => g.group))
      return { grants: held().filter(group => !stored.has(group)).map(group => ({ group, epoch: 2, rkeyId: group, ownerUser: SIGNER })), unreachable: [] }
    }
    if (op === 'adoptGrants') {
      const adopted = (req.grants ?? []).filter(g => g.ownerUser === SIGNER && landed.includes(g.group))
      for (const g of adopted) mocks.keyring.add(g.group)
      return { adopted: adopted.map(g => ({ group: g.group, epoch: 2 })), alerts: [] }
    }
    if (op === 'heldEpochs') return { held: held().map(group => ({ group, epoch: 2 })) }
    // As the crate's keyring refuses a seal to a group awaiting its removal rotation.
    if (op === 'sealTier') {
      const subjects = (req.groups ?? []).map(g => g.subject)
      const pending = pendingNow().filter(g => subjects.includes(g.subject))
      if (pending.length > 0) throw new Error(`rotation_pending: group ${pending[0].group} awaits rotation after a removal`)
      return { blob: 'b', headers: [] }
    }
    return {}
  }
}
vi.mock('./user-identity', () => ({
  initializeUserIdentity: vi.fn(),
  recordVerifiedHead: vi.fn(),
  heldOwnUserChain: vi.fn(async () => []),
  resubmitLostOwnLinks: vi.fn(async () => 0),
  replayLostUserLinks: vi.fn(async () => 0),
  servedOwnChain: vi.fn(async (user: string) => (await (await import('./api')).getSigchain(user)).links),
  toCryptoSigchainLink: (l: unknown) => l,
}))

// Loaded before platform.ts is (through `importOriginal` below): platform.ts
// imports '@tauri-apps/api/core' as it loads, and an import made while a mock
// factory runs resolves to the real package, which has no IPC to talk to.
await import('@tauri-apps/api/core')
const { appendIntents, appendKeyringLinks, assertHubSealable, completeFounding, foundHub, signGenesis, HubChainResubmitStalledError, HubChainUncheckedError, HubChainWriteIncompleteError, HubSealingStoppedError, hubChainsSettled, hubChainStatus, hubRestoreHeld, liftRestoreHold, loadHubChain, resubmitHeldLinks, setMemberBundles, changeMemberBundles, LastRoleError, signMemberIn, ensureBundlesDefined, createAnchoredInvite, verifyInviteRecords } = await import('./hub-chain')
const { ApiError } = await import('./api/client')
mocks.ApiError = ApiError
const { getHubChainAnchor, getHubChainHeld, setHubChainAnchor, setHubChainHeld, v2Call, v2SealTier, wipeVaultFile } = await import('./platform')
const { mockVaultStorageKey } = await import('../../../tests/mocks/vault-storage')
const { createHub, getHubChainPage, getHubFounding, getMyGrants } = await import('./api')
const { erasureRevocations, grantPendingEpochs, groupKeyAlerts, groupKeysPendingWork, heldEpochs, nextRemovalEpochLink, refreshRotationPending, sealHubValue, sealNotesExport, sealTier } = await import('./group-keys')
const { isRekeyingRefusal, writeFailureMessage } = await import('./rekeying')
const { ADMIN_JOBS, revokeErasedMembers, runAdminJobs, USER_WORK_YIELD } = await import('./admin-jobs')
const { GroupKeysBanner } = await import('@/components/group-keys-banner')
/** The groups of a hub whose chain is at catalogue 1, as this file's chains are. */
const HUB_PURPOSE_SUBJECTS = (await import('@shared/permissions')).hubPurposeGroups(1).map(g => g.subject)

afterEach(() => cleanup())

const H = (n: number) => n.toString(16).padStart(64, '0')
/** A link at `seq`; signed by the user `mocks.pins` names for it (at the head it names), else by H(99). */
const link = (hub: string, seq: number) => {
  const pin = mocks.pins.get(H(seq))
  return { hub, seq, entryHash: H(seq), signerUser: pin?.user ?? H(99), signerUserHead: { seq: pin?.seq ?? 1, hash: H(0) }, body: { type: seq === 1 ? 'genesis' : 'policy' } }
}
const verified = (hub: string, seq: number) => ({ hub, head: { seq, hash: H(seq) }, state: {}, stateHash: H(0), alerts: [] })

let hubCounter = 0
function newHub(): string {
  hubCounter += 1
  return `hub-${hubCounter}`
}

beforeEach(() => {
  mocks.epochGate = null
  mocks.dieAfterEpochs = null
  mocks.died = null
  mocks.lockAfterEpochs = null
  mocks.currentHub = null
  mocks.pages = []
  mocks.fetchFails = false
  mocks.signers = []
  mocks.sigchainFails = null
  mocks.sigchainFailsFor.clear()
  mocks.userChains.clear()
  mocks.pins.clear()
  mocks.verify.mockReset()
  mocks.verifyBehind.mockReset()
  mocks.server.clear()
  mocks.appended = []
  mocks.appendFails = []
  mocks.dropsAppends = false
  mocks.bundles = []
  mocks.invitesCreated = []
  mocks.templateRoles = []
  mocks.refusedInvites = new Set()
  mocks.unlocked = false
  mocks.user = null
  mocks.stale = []
  mocks.granted = []
  mocks.keyring = new Set()
  mocks.outbox = new Map()
  mocks.grantsFail = null
  mocks.restoreHoldUntil = undefined
  mocks.lifted = []
})

describe('loadHubChain', () => {
  it('verifies through the crate against the stored anchor, then advances the anchor', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 1, hash: H(1) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 2))
    const status = await loadHubChain(hub)
    expect(status.kind).toBe('verified')
    expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ anchor: { seq: 1, hash: H(1) } }))
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 2, hash: H(2) })
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
  })

  it('records a fork when the crate refuses with chain_fork, keeps the anchor, and stops sealing', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 2, hash: H(2) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockRejectedValue(new Error('chain_fork: the served chain has a different link at the trusted seq 2'))
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 2, hash: H(2) })
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
  })

  // Every fork verdict reaches the crate's keyring too, not only this module's
  // status: the seal itself then refuses, whichever caller asks for it.
  it.each([
    ['the crate refuses the chain', 2, () => { mocks.verify.mockRejectedValue(new Error('chain_fork: a different link at the trusted seq 2')) }],
    ['the server serves no chain', 0, () => {}],
    ['the verified head does not extend the anchor', 1, (hub: string) => { mocks.verify.mockReturnValue(verified(hub, 1)) }],
  ])('a fork stops the keyring and every format-2 seal: %s', async (_name, served, arrange) => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 2, hash: H(2) })
    mocks.pages = [{ links: Array.from({ length: served }, (_, i) => link(hub, i + 1)), head: null, hasMore: false }]
    arrange(hub)
    mocks.unlocked = true
    vi.mocked(v2Call).mockClear()
    vi.mocked(v2SealTier).mockClear()
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(vi.mocked(v2Call).mock.calls).toContainEqual([SIGNER, 'markForked', { hub }])
    const plaintext = new Uint8Array([1])
    await expect(sealHubValue(hub, 'tag', 'doc-1', { label: 'x' })).rejects.toBeInstanceOf(HubSealingStoppedError)
    await expect(sealTier({ hub, typeRef: 'tag', doc: 'doc-1', schemaVersion: 1 }, 'hub', plaintext, [])).rejects.toBeInstanceOf(HubSealingStoppedError)
    await expect(sealNotesExport(hub, plaintext)).rejects.toBeInstanceOf(HubSealingStoppedError)
    expect(v2SealTier).not.toHaveBeenCalled()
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
    expect(await getHubChainAnchor(hub)).toBeNull()
  })

  it('treats an empty chain as a fork once this device holds an anchor for the hub', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 3, hash: H(3) })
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

describe('storing a verdict is not part of the verdict (#3721 review)', () => {
  // The vault's errors read `vault: …` — the shape of a crate rejection code.
  // A store that fails after the crate verified the chain must be "could not
  // check", never a refusal of a healthy chain.
  it('a vault write that fails while storing a verified chain rejects the load: no verdict, sealing paused, the anchor kept', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 1, hash: H(1) })
    mocks.server.set(hub, [link(hub, 1), link(hub, 2)])
    mocks.verify.mockReturnValue(verified(hub, 2))
    const full = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('vault: cannot write vault.json: No space left on device')
    })
    try {
      await expect(loadHubChain(hub)).rejects.toThrow('vault: cannot write')
      expect(hubChainStatus(hub)).toBeUndefined()
      await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubChainUncheckedError)
      expect(hubChainStatus(hub)).toBeUndefined()
    } finally {
      full.mockRestore()
    }
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 1, hash: H(1) })
    // Once the vault takes writes again, the next check verifies and stores both.
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 2, hash: H(2) })
    expect(await getHubChainHeld(hub)).toMatchObject({ head: { seq: 2, hash: H(2) }, links: [link(hub, 1), link(hub, 2)] })
  })

  it('the held chains of two hubs written at once are both kept', async () => {
    const [a, b] = [newHub(), newHub()]
    const held = (hub: string) => ({ head: { seq: 1, hash: H(1) }, links: [link(hub, 1)] as never[], userChains: [] })
    await Promise.all([setHubChainHeld(a, held(a)), setHubChainHeld(b, held(b))])
    expect(await getHubChainHeld(a)).toEqual(held(a))
    expect(await getHubChainHeld(b)).toEqual(held(b))
  })
})

describe('the anchor never moves backwards (#3133 review)', () => {
  it('two concurrent loads of one hub share ONE verification; a shorter chain served after it cannot roll the anchor back', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 1, hash: H(1) })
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
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 3, hash: H(3) })
    // The shorter chain, verified next, is checked against the advanced anchor
    // and cannot move it back.
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.verify.mock.calls[1][0]).toMatchObject({ anchor: { seq: 3, hash: H(3) } })
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 3, hash: H(3) })
  })

  it('refuses a verified head at the anchored seq with a different hash, as a fork, keeping the anchor', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 2, hash: H(2) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue({ ...verified(hub, 2), head: { seq: 2, hash: H(77) } })
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 2, hash: H(2) })
  })

  it('refuses a verified head below the anchor, as a fork', async () => {
    const hub = newHub()
    await setHubChainAnchor(hub, { seq: 3, hash: H(3) })
    mocks.pages = [{ links: [link(hub, 1), link(hub, 2)], head: null, hasMore: false }]
    mocks.verify.mockReturnValue(verified(hub, 2))
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 3, hash: H(3) })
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
    // The chain the crate verifies grows by every link appended, and its state
    // is what those links make it: appendIntents re-verifies after writing and
    // succeeds only once the chain holds what it was asked to write.
    mocks.verify.mockImplementation(() => {
      // The signer's own bundle is defined: a founder holding an undefined one has an unfinished founding.
      const bundles = new Set(['role-hub-admin', ...defined])
      const held = new Set(memberBundles)
      for (const { intent } of mocks.appended as { intent?: { type: string; bundle: string; user?: string } }[]) {
        if (!intent) continue
        if (intent.type === 'bundlePolicy') bundles.add(intent.bundle)
        if (intent.type === 'roleGrant' && intent.user === MEMBER) held.add(intent.bundle)
        if (intent.type === 'roleRevoke' && intent.user === MEMBER) held.delete(intent.bundle)
      }
      return {
        ...verified(hub, seq + mocks.appended.length),
        state: {
          bootstrap: 0,
          founder: SIGNER,
          bundles: [...bundles].map(b => ({ bundle: b, permissions: [], permsHash: H(1) })),
          members: [
            { user: SIGNER, bundles: ['role-hub-admin'], permissions: signerPerms },
            ...(held.size ? [{ user: MEMBER, bundles: [...held], permissions: [] }] : []),
          ],
        },
      }
    })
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
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 6, hash: H(6) })
  })

  // Adding or removing one role leaves the others alone (#4311), whatever the
  // screen that asked had last read.
  it('applies a change to the roles the verified chain says the member holds', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], ['role-reviewer'], ['role-reviewer', 'role-volunteer'])
    await changeMemberBundles(hub, SIGNER, MEMBER, held => [...held, 'role-volunteer'])
    expect(intents()).toEqual([{ type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' }])
  })

  it('removes one role and keeps the rest', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], ['role-reviewer', 'role-volunteer'], ['role-reviewer', 'role-volunteer'])
    await changeMemberBundles(hub, SIGNER, MEMBER, held => [...held].filter(b => b !== 'role-volunteer'))
    expect(intents()).toEqual([{ type: 'roleRevoke', user: MEMBER, bundle: 'role-volunteer' }])
  })

  // The screen that asked may have shown another role beside this one, so nobody
  // has confirmed that the member leaves the hub (#4311).
  it('signs nothing when taking one role away would leave the member with none', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], ['role-volunteer'], ['role-volunteer'])
    await expect(changeMemberBundles(hub, SIGNER, MEMBER, held => [...held].filter(b => b !== 'role-volunteer')))
      .rejects.toBeInstanceOf(LastRoleError)
    expect(intents()).toEqual([])
  })

  it('removes the member when that is what was asked for', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], ['role-volunteer'], ['role-volunteer'])
    await setMemberBundles(hub, SIGNER, MEMBER, [])
    expect(intents()).toEqual([{ type: 'roleRevoke', user: MEMBER, bundle: 'role-volunteer' }])
  })

  it('defines an undefined bundle first, with the permissions the client ships for a default role', async () => {
    const hub = newHub()
    const { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } = await import('@shared/permissions')
    const volunteer = expandPermissions(DEFAULT_ROLES.find(r => r.id === 'role-volunteer')!.permissions, CATALOG_VERSION)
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

  it('a partial revoke followed by an empty re-decision still rotates the removal', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], ['role-a', 'role-b'], ['role-a', 'role-b'])
    const crate = mocks.verify.getMockImplementation()!
    mocks.verify.mockImplementation(() => {
      const v = crate()
      // The second revoke lost its race, but another admin's identical one landed:
      // the next verified state has nothing left for this run to revoke.
      if (mocks.appended.length > 0) v.state.members = v.state.members.filter((m: { user: string }) => m.user !== MEMBER)
      return v
    })
    mocks.unlocked = true
    mocks.stale = [{ group: 'admin', kind: 'purpose', subject: 'admin', epoch: 1, departed: [MEMBER], firstMembers: [], reason: 'removal' }]
    mocks.appendFails = [undefined, new ApiError(409, '{"code":"chain_head_moved"}')]

    await (await setMemberBundles(hub, SIGNER, MEMBER, [])).rekeyed

    expect((mocks.appended as { intent?: { type: string }; rotate?: string }[]).map(l => l.intent?.type ?? l.rotate)).toEqual(['roleRevoke', 'admin'])
    expect(groupKeysPendingWork(hub)?.rotationPending ?? []).toEqual([])
  })

  it('a partial first-member grant followed by an empty re-decision still rotates the group', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], [], ['role-a', 'role-b'])
    const crate = mocks.verify.getMockImplementation()!
    mocks.verify.mockImplementation(() => {
      const v = crate()
      // Another admin landed the second grant after this one's first succeeded.
      if (mocks.appended.length > 0) {
        v.state.members = v.state.members.filter((m: { user: string }) => m.user !== MEMBER)
        v.state.members.push({ user: MEMBER, bundles: ['role-a', 'role-b'], permissions: [] })
      }
      return v
    })
    mocks.unlocked = true
    mocks.stale = [{ group: 'fax', kind: 'purpose', subject: 'fax', epoch: 1, departed: [], firstMembers: [MEMBER], reason: 'first_member' }]
    mocks.appendFails = [undefined, new ApiError(409, '{"code":"chain_head_moved"}')]

    await (await setMemberBundles(hub, SIGNER, MEMBER, ['role-a', 'role-b'])).rekeyed

    expect((mocks.appended as { intent?: { type: string }; rotate?: string }[]).map(l => l.intent?.type ?? l.rotate)).toEqual(['roleGrant', 'fax'])
    expect(groupKeysPendingWork(hub)?.rotationPending ?? []).toEqual([])
  })

  it('a write is reported done only once the verified chain holds it; one that never shows up fails, naming what is left', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], [], ['role-volunteer'])
    // The crate keeps verifying a chain without the grant, however often it lands.
    mocks.verify.mockImplementation(() => ({
      ...verified(hub, 4 + mocks.appended.length),
      state: { bootstrap: 0, founder: SIGNER, bundles: ['role-hub-admin', 'role-volunteer'].map(bundle => ({ bundle, permissions: [], permsHash: H(1) })), members: [{ user: SIGNER, bundles: ['role-hub-admin'], permissions: ['hubs:manage-members'] }] },
    }))
    mocks.pages = Array.from({ length: 8 }, () => ({ links: [link(hub, 1)], head: null, hasMore: false }))
    const err = await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer']).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HubChainWriteIncompleteError)
    expect((err as InstanceType<typeof HubChainWriteIncompleteError>).remaining).toEqual([{ type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' }])
    // The link it landed is never signed a second time: it stopped and said so.
    expect(intents()).toHaveLength(1)
  })

  it('a grant another admin revokes right after it landed is not signed again', async () => {
    const hub = newHub()
    chainAt(hub, 4, ['hubs:manage-members'], [], ['role-a', 'role-b'])
    const crate = mocks.verify.getMockImplementation()!
    // Once role-a's grant is on the chain, another device's revocation follows it.
    mocks.verify.mockImplementation(() => {
      const v = crate()
      for (const m of v.state.members) if (m.user === MEMBER) m.bundles = m.bundles.filter((b: string) => b !== 'role-a')
      return v
    })
    const err = await setMemberBundles(hub, SIGNER, MEMBER, ['role-a', 'role-b']).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HubChainWriteIncompleteError)
    expect((err as InstanceType<typeof HubChainWriteIncompleteError>).remaining).toEqual([{ type: 'roleGrant', user: MEMBER, bundle: 'role-a' }])
    expect(intents().filter(i => (i as { bundle: string }).bundle === 'role-a')).toHaveLength(1)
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

describe('a removal rotates in the same action (#2961)', () => {
  const MEMBER = 'b'.repeat(64)
  const group = (id: string, departed: string[], kind = 'purpose') => ({ group: id, kind, subject: id, epoch: 1, departed, firstMembers: [] as string[], reason: 'removal' })
  /** A chain where the signer manages roles and MEMBER holds `memberBundles` until revoked. */
  const chainOf = (hub: string, memberBundles: string[], signerPerms = ['hubs:manage-members']) => {
    mocks.unlocked = true
    mocks.pages = Array.from({ length: 24 }, () => ({ links: [link(hub, 1)], head: null, hasMore: false }))
    mocks.verify.mockImplementation(() => {
      const held = new Set(memberBundles)
      for (const { intent } of mocks.appended as { intent?: { type: string; bundle: string; user?: string } }[]) {
        if (!intent) continue
        if (intent.type === 'roleGrant' && intent.user === MEMBER) held.add(intent.bundle)
        if (intent.type === 'roleRevoke' && intent.user === MEMBER) held.delete(intent.bundle)
      }
      return {
        ...verified(hub, 4 + mocks.appended.length),
        state: {
          bootstrap: 0,
          founder: SIGNER,
          bundles: ['role-hub-admin', 'role-volunteer', 'role-reviewer'].map(b => ({ bundle: b, permissions: [], permsHash: H(1) })),
          members: [
            { user: SIGNER, bundles: ['role-hub-admin'], permissions: signerPerms },
            ...(held.size ? [{ user: MEMBER, bundles: [...held], permissions: [] }] : []),
          ],
        },
      }
    })
  }
  /** The groups whose grants the server stored, in order. */
  const granted = () => (mocks.granted as { group: string }[]).map(g => g.group)
  /** What was appended, in order: each role intent, and each group epoch as `reason:group`. */
  const appended = () => (mocks.appended as { intent?: { type: string }; rotate?: string; reason?: string }[])
    .map(l => (l.rotate ? `${l.reason}:${l.rotate}` : l.intent?.type))

  it('signs the revoke, then a removal epoch for every group the member could hold, and grants them', async () => {
    const hub = newHub()
    chainOf(hub, ['role-volunteer'])
    mocks.stale = [
      group('members', [MEMBER]),
      // Not theirs to rotate here: a user group (only its subject signs), and a
      // group stale for someone else (the background job's).
      group('theirs', [MEMBER], 'user'),
      group('escrowed', ['']),
      group('responders', [MEMBER, '']),
    ]
    await (await setMemberBundles(hub, SIGNER, MEMBER, [])).rekeyed
    expect(appended()).toEqual(['roleRevoke', 'removal:members', 'removal:responders'])
    expect(granted()).toEqual(['members', 'responders'])
    expect(groupKeysPendingWork(hub)?.rotationPending.map(p => p.group)).toEqual(['theirs', 'escrowed'])
  })

  it('a role change that takes a bundle away rotates in the same action too', async () => {
    const hub = newHub()
    chainOf(hub, ['role-reviewer'])
    mocks.stale = [group('admin', [MEMBER])]
    await (await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])).rekeyed
    expect(appended()).toEqual(['roleGrant', 'roleRevoke', 'removal:admin'])
  })

  // The UI reports a removal or a role change when its links land (#3247). The
  // re-key is one removal epoch per group, each on a fresh verification, and it
  // must not hold a dialog open. It must still finish before anything else
  // appends to the hub. Until it lands the crate refuses to seal to those groups.
  it('resolves once the revoke lands; the re-key holds the hub queue until it ends', async () => {
    const hub = newHub()
    chainOf(hub, ['role-volunteer'])
    mocks.stale = [group('members', [MEMBER])]
    let open!: () => void
    mocks.epochGate = new Promise<void>(resolve => { open = resolve })
    const change = await setMemberBundles(hub, SIGNER, MEMBER, [])
    // The removal stands before its re-key has appended anything.
    expect(appended()).toEqual(['roleRevoke'])
    let queuedDone = false
    let settled = false
    // Queued on the hub after the removal: it runs only once the re-key ends.
    const queued = loadHubChain(hub).then(() => { queuedDone = true })
    const allSettled = hubChainsSettled().then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(queuedDone).toBe(false)
    expect(settled).toBe(false)
    expect(appended()).toEqual(['roleRevoke'])
    open()
    await change.rekeyed
    expect(appended()).toEqual(['roleRevoke', 'removal:members'])
    expect(granted()).toEqual(['members'])
    await Promise.all([queued, allSettled])
    expect(queuedDone).toBe(true)
    expect(settled).toBe(true)
  })

  // Every hub keeps at least one admin. The server refuses the revoke that would
  // strand it. Under the contract above that refusal must still reach the
  // caller, so the UI shows an error and keeps the confirmation open, and the
  // re-key must not run.
  it('a last-admin refusal rejects the change and re-keys nothing', async () => {
    const hub = newHub()
    chainOf(hub, ['role-hub-admin'])
    mocks.stale = [group('admin', [MEMBER])]
    const refusal = new ApiError(409, '{"code":"chain_last_admin"}')
    mocks.appendFails = [refusal]
    await expect(setMemberBundles(hub, SIGNER, MEMBER, [])).rejects.toBe(refusal)
    await hubChainsSettled()
    expect(appended()).toEqual([])
    expect(granted()).toEqual([])
  })

  it('a refused rotation leaves the removal standing and the groups rotation pending', async () => {
    const hub = newHub()
    chainOf(hub, ['role-volunteer'])
    mocks.stale = [group('members', [MEMBER]), group('responders', [MEMBER])]
    // The revoke lands; the first epoch lands; the second is refused.
    mocks.appendFails = [undefined, undefined, new ApiError(500, '{"error":"unavailable"}')]
    await expect(setMemberBundles(hub, SIGNER, MEMBER, []).then(c => c.rekeyed)).resolves.toBeDefined()
    expect(appended()).toEqual(['roleRevoke', 'removal:members'])
    expect(groupKeysPendingWork(hub)?.rotationPending.map(p => p.group)).toEqual(['responders'])
    // The epoch that did land is still handed out: only this device holds its secret.
    expect(granted()).toEqual(['members'])
  })

  it('a join rotates nothing: new members are granted the existing epochs (#2961 Model 5)', async () => {
    const hub = newHub()
    chainOf(hub, [])
    // Stale for an earlier reason: a join is no authority to act on it.
    mocks.stale = [group('members', [MEMBER])]
    await (await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])).rekeyed
    expect(appended()).toEqual(['roleGrant'])
  })

  // #2961 ruling on empty groups, invariant 11: a group gets its first member
  // through a grant an admin client signs, so that admin is online at that
  // moment. It rotates the group in the same pass; no other admin is waited on.
  describe('a grant that gives a memberless group its first member rotates it in the same pass', () => {
    const firstMemberOf = (id: string, members: string[]) => ({ group: id, kind: 'purpose', subject: id, epoch: 1, departed: [] as string[], firstMembers: members, reason: 'first_member' })

    it('the same admin pass leaves the group NOT pending, and the rotation grants the new member', async () => {
      const hub = newHub()
      chainOf(hub, [])
      // Memberless `fax`: not pending until the grant lands, which the stand-in
      // derives from the appended links as the crate does from the chain.
      mocks.stale = [firstMemberOf('fax', [MEMBER])]
      expect(await refreshRotationPending(hub)).toEqual([])
      await (await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])).rekeyed
      expect(appended()).toEqual(['roleGrant', 'first_member:fax'])
      expect(granted()).toEqual(['fax'])
      expect(groupKeysPendingWork(hub)?.rotationPending ?? []).toEqual([])
      expect(await refreshRotationPending(hub)).toEqual([])
      // Not shown as a removal's re-key.
      expect(groupKeysPendingWork(hub)?.rekeying ?? []).toEqual([])
      expect(groupKeysPendingWork(hub)?.rekeyFailures ?? []).toEqual([])
    })

    it('rotates only the groups this grant gave its first member, not one pending for another reason', async () => {
      const hub = newHub()
      chainOf(hub, [])
      const OTHER = 'c'.repeat(64)
      mocks.stale = [firstMemberOf('fax', [MEMBER]), group('members', [OTHER]), firstMemberOf('sms', [OTHER])]
      await (await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])).rekeyed
      expect(appended()).toEqual(['roleGrant', 'first_member:fax'])
      expect(groupKeysPendingWork(hub)?.rotationPending.map(p => p.group)).toEqual(['members'])
    })

    it('a role change that both revokes and grants rotates the first-member group with the removal', async () => {
      const hub = newHub()
      chainOf(hub, ['role-reviewer'])
      mocks.stale = [group('admin', [MEMBER]), firstMemberOf('fax', [MEMBER])]
      await (await setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer'])).rekeyed
      expect(appended()).toEqual(['roleGrant', 'roleRevoke', 'removal:admin', 'first_member:fax'])
      expect(groupKeysPendingWork(hub)?.rotationPending ?? []).toEqual([])
    })

    it('a refused rotation leaves the grant standing and the group rotation pending for maintain-groups', async () => {
      const hub = newHub()
      chainOf(hub, [])
      mocks.stale = [firstMemberOf('fax', [MEMBER])]
      // The grant lands; the rotation is refused.
      mocks.appendFails = [undefined, new ApiError(500, '{"error":"unavailable"}')]
      await expect(setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer']).then(c => c.rekeyed)).resolves.toBeDefined()
      expect(appended()).toEqual(['roleGrant'])
      expect(groupKeysPendingWork(hub)?.rotationPending.map(p => p.group)).toEqual(['fax'])
      // The admin job's step is the backstop: `maintain-groups` rotates every
      // pending group (nextGroupEpochLink's removal step) on its next run.
      await appendKeyringLinks(hub, SIGNER, (_v, head) => nextRemovalEpochLink(hub, head))
      expect(appended()).toEqual(['roleGrant', 'first_member:fax'])
      expect(await refreshRotationPending(hub)).toEqual([])
    })

    it('signing a pending member in rotates in the same pass (signMemberIn)', async () => {
      const hub = newHub()
      chainOf(hub, [])
      mocks.stale = [firstMemberOf('fax', [MEMBER])]
      await signMemberIn(hub, SIGNER, MEMBER, v => v.state.members.some(m => m.user === MEMBER)
        ? []
        : [{ type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' }])
      expect(appended()).toEqual(['roleGrant', 'first_member:fax'])
      expect(granted()).toEqual(['fax'])
      expect(await refreshRotationPending(hub)).toEqual([])
    })

    it('signMemberIn rotates nothing when it signed no grant', async () => {
      const hub = newHub()
      chainOf(hub, [])
      mocks.stale = [firstMemberOf('fax', [MEMBER])]
      await signMemberIn(hub, SIGNER, MEMBER, () => [])
      expect(appended()).toEqual([])
    })
  })

  it('a failed grant upload after a rotation loses nothing: the rotation\'s grants were stored with its link (#3247)', async () => {
    const hub = newHub()
    chainOf(hub, ['role-hub-admin', 'role-volunteer'])
    mocks.stale = [group('admin', [MEMBER])]
    mocks.grantsFail = new ApiError(400, '{"error":"grant_unknown_group"}')
    await expect(setMemberBundles(hub, SIGNER, MEMBER, ['role-volunteer']).then(c => c.rekeyed)).resolves.toBeDefined()
    expect(appended()).toEqual(['roleRevoke', 'removal:admin'])
    // Stored in the append's own transaction, before any upload could fail.
    expect(granted()).toEqual(['admin'])
    // Nothing was left for the failing upload: nothing pending, nothing on disk.
    expect(mocks.outbox.get(hub) ?? []).toEqual([])
    expect(groupKeysPendingWork(hub)?.grantsPending ?? []).toEqual([])
    mocks.grantsFail = null
    await grantPendingEpochs(hub)
    expect(granted()).toEqual(['admin'])
  })

  it('a signer the removal leaves without role management signs no epoch', async () => {
    const hub = newHub()
    chainOf(hub, ['role-volunteer'], ['calls:answer'])
    mocks.stale = [group('members', [MEMBER])]
    await (await setMemberBundles(hub, SIGNER, MEMBER, [])).rekeyed
    expect(appended()).toEqual(['roleRevoke'])
  })

  // Who is erased is the server's word: a lying server can have this device sign
  // a real member out. The server's audit entry may not say so; this device does.
  it('an erasure-driven revoke is shown on the device that signed it', async () => {
    const hub = newHub()
    chainOf(hub, ['role-volunteer'])
    mocks.erased = [MEMBER]
    try {
      await runAdminJobs([hub], SIGNER, [revokeErasedMembers])
    } finally {
      mocks.erased = []
    }
    expect(appended()).toEqual(['roleRevoke'])
    expect(erasureRevocations(hub)).toEqual([MEMBER])
  })

  it("an admin's own removal is not shown as an erasure's", async () => {
    const hub = newHub()
    chainOf(hub, ['role-volunteer'])
    await (await setMemberBundles(hub, SIGNER, MEMBER, [])).rekeyed
    expect(appended()).toEqual(['roleRevoke'])
    // A notice on every revoke would hide the one a server talked this device into.
    expect(erasureRevocations(hub)).toEqual([])
  })

  // #3247 review: setMemberBundles resolves once the revoke lands and the
  // re-key runs on as `rekeyed`. Each of the four properties that returning
  // early must keep is pinned here.
  describe('a re-key that runs on after the change resolved (#3247)', () => {
    /** A chain whose reader groups all exist and declare their rotation, so the admin jobs decide only removals. */
    const fullChainOf = (hub: string, memberBundles: string[]) => {
      chainOf(hub, memberBundles)
      const base = mocks.verify.getMockImplementation()
      if (!base) throw new Error('chainOf sets the verdict')
      const purposes = ['admin', 'members', 'call-history', 'shift-overrides', ...RESPONDER_SUBJECTS]
      mocks.verify.mockImplementation((req: unknown) => {
        const v = base(req) as { state: Record<string, unknown> }
        return {
          ...v,
          state: {
            ...v.state,
            groups: [
              ...purposes.map(subject => ({ group: subject, kind: 'purpose', subject, epoch: 1, members: [] })),
              { group: 'own', kind: 'user', subject: SIGNER, epoch: 1, members: [SIGNER] },
            ],
            rotations: ['admin', 'members'].map(group => ({ group, periodDays: 7 })),
          },
        }
      })
    }
    const RESPONDER_SUBJECTS = HUB_PURPOSE_SUBJECTS.filter(s => !['admin', 'members', 'call-history', 'shift-overrides'].includes(s))
    // Rotated in this order: `members`, the group every hub value is sealed to, last.
    const stalePurposes = () => [group('call-history', [MEMBER]), group('members', [MEMBER])]

    // 1. Interrupted re-key. The removal is a chain link; "rotation pending" is
    // what the crate computes from the chain, not a flag this process holds.
    // So a process that dies between the revoke and the last epoch leaves
    // nothing that only it could finish: a fresh process's job run rotates
    // the rest, and the hub is not left refusing seals forever.
    it('1. a re-key the app dies part-way through resumes on the next start', async () => {
      const hub = newHub()
      fullChainOf(hub, ['role-volunteer'])
      mocks.stale = stalePurposes()
      let died!: () => void
      const dead = new Promise<void>(resolve => { died = resolve })
      mocks.died = died
      // One epoch lands; the process dies while the second is in flight.
      mocks.dieAfterEpochs = 1
      // The first life, in a module instance of its own: what dies with the
      // process (its hub queue, held forever by the append that never
      // answers) dies with that instance.
      vi.resetModules()
      const first = { chain: await import('./hub-chain'), keys: await import('./group-keys') }
      const change = await first.chain.setMemberBundles(hub, SIGNER, MEMBER, [])
      await dead
      expect(appended()).toEqual(['roleRevoke', 'removal:call-history'])
      // While it ran, the admin was told; sealing to the unrotated group is refused.
      expect(first.keys.groupKeysPendingWork(hub)?.rekeying).toEqual([MEMBER])
      const refused = await first.keys.sealHubValue(hub, 'tag', 'doc-1', { label: 'x' }).catch((err: unknown) => err)
      expect(isRekeyingRefusal(refused)).toBe(true)
      void change // never settles: its process is gone

      // The next start: a new process, its module state and its keyring empty.
      // The server's chain and grants, the anchors and the outbox are what survive.
      mocks.keyring.clear()
      mocks.dieAfterEpochs = null
      vi.resetModules()
      const next = { jobs: await import('./admin-jobs'), keys: await import('./group-keys') }
      mocks.pages = Array.from({ length: 24 }, () => ({ links: [link(hub, 1)], head: null, hasMore: false }))
      expect(next.keys.groupKeysPendingWork(hub)).toBeUndefined()
      // Before any job runs, the groups are still refused: pending is the chain's, not the dead process's.
      expect(isRekeyingRefusal(await next.keys.sealHubValue(hub, 'tag', 'doc-1', { label: 'x' }).catch((err: unknown) => err))).toBe(true)
      // The job runner's run on unlock (AdminJobRunner: ADMIN_JOBS on every member hub).
      await next.jobs.runAdminJobs([hub], SIGNER, next.jobs.ADMIN_JOBS)
      expect(appended()).toEqual(['roleRevoke', 'removal:call-history', 'removal:members'])
      expect(next.keys.groupKeysPendingWork(hub)?.rotationPending).toEqual([])
      // Both new epochs are handed out, each stored with its link: the one that
      // landed before the crash, and the one after it from this run.
      expect(new Set(granted())).toEqual(new Set(['call-history', 'members']))
      // The epoch whose secret died with the first process is held again, from
      // the grant the server stored with its link (#3247).
      expect(next.keys.heldEpochs(hub)).toContainEqual({ group: 'call-history', epoch: 2 })
      // And sealing is open again.
      await expect(next.keys.sealHubValue(hub, 'tag', 'doc-1', { label: 'x' })).resolves.toBeDefined()
    })

    // 2. No floating failure. A re-key that stops reaches the log and the
    // admin's banner, and nothing rejects unobserved.
    it('2. a re-key that fails is logged and shown in the banner, and never rejects unobserved', async () => {
      const hub = newHub()
      chainOf(hub, ['role-volunteer'])
      mocks.currentHub = hub
      mocks.stale = [group('members', [MEMBER])]
      // The revoke lands; the epoch is refused.
      mocks.appendFails = [undefined, new ApiError(503, '{"error":"unavailable"}')]
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        render(createElement(GroupKeysBanner))
        const change = await setMemberBundles(hub, SIGNER, MEMBER, [])
        await act(async () => { await change.rekeyed })
        await hubChainsSettled()
        // The log.
        expect(logged).toHaveBeenCalledWith(expect.stringContaining('a key rotation is pending'), expect.any(ApiError))
        // The UI: an alert naming the member and what stopped the re-key.
        const alert = screen.getByTestId('group-keys-rekey-failed')
        expect(alert.getAttribute('role')).toBe('alert')
        expect(alert.textContent).toContain('groupKeys.admin.rekeyFailedBody')
        expect(alert.textContent).toContain(MEMBER.slice(0, 8))
        expect(alert.textContent).toContain('unavailable')
        expect(groupKeysPendingWork(hub)?.rekeying).toEqual([])
        // Nothing floated: give any stray rejection a macrotask to surface.
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(unhandled).not.toHaveBeenCalled()
        // The removal stands, and the group stays refused until it is rotated.
        expect(appended()).toEqual(['roleRevoke'])
        expect(groupKeysPendingWork(hub)?.rotationPending.map(p => p.group)).toEqual(['members'])
      } finally {
        process.off('unhandledRejection', unhandled)
        logged.mockRestore()
      }
    })

    it('2. a failed re-key stops being shown once its groups are rotated', async () => {
      const hub = newHub()
      fullChainOf(hub, ['role-volunteer'])
      mocks.stale = [group('members', [MEMBER])]
      mocks.appendFails = [undefined, new ApiError(503, '{"error":"unavailable"}')]
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await (await setMemberBundles(hub, SIGNER, MEMBER, [])).rekeyed
        expect(groupKeysPendingWork(hub)?.rekeyFailures.map(f => f.user)).toEqual([MEMBER])
        await runAdminJobs([hub], SIGNER, ADMIN_JOBS)
        expect(appended()).toEqual(['roleRevoke', 'removal:members'])
        expect(groupKeysPendingWork(hub)?.rekeyFailures).toEqual([])
      } finally {
        logged.mockRestore()
      }
    })

    // 3. Cancellation. The re-key belongs to the hub's queue, not to the
    // caller: a caller that goes away does not stop it part-way.
    it('3. a caller that goes away does not stop the re-key; it finishes inside the hold', async () => {
      const hub = newHub()
      chainOf(hub, ['role-volunteer'])
      mocks.stale = [group('members', [MEMBER]), group('responders', [MEMBER])]
      let open!: () => void
      mocks.epochGate = new Promise<void>(resolve => { open = resolve })
      // The caller takes the change and is gone (a closed dialog, a page left):
      // it never looks at `rekeyed`.
      await setMemberBundles(hub, SIGNER, MEMBER, [])
      const queued = appendKeyringLinks(hub, SIGNER, async () => null).then(() => appended())
      open()
      // Whatever queued behind it sees the whole re-key, never a part of it.
      expect(await queued).toEqual(['roleRevoke', 'removal:members', 'removal:responders'])
      expect(granted()).toEqual(['members', 'responders'])
    })

    // A dependency the re-key awaits being cancelled (the request timeout
    // aborting an append) is that dependency failing: the re-key reports it,
    // as any failure, and does not pass it on as a cancellation of anything.
    it('3. an aborted append mid-re-key is a failure of that append: reported, the chain whole, the queue released', async () => {
      const hub = newHub()
      chainOf(hub, ['role-volunteer'])
      mocks.currentHub = hub
      mocks.stale = [group('members', [MEMBER]), group('responders', [MEMBER])]
      const aborted = new DOMException('The operation was aborted.', 'AbortError')
      mocks.appendFails = [undefined, undefined, aborted]
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const change = await setMemberBundles(hub, SIGNER, MEMBER, [])
        await expect(change.rekeyed).resolves.toBeDefined()
        expect(logged).toHaveBeenCalledWith(expect.stringContaining('a key rotation is pending'), aborted)
        // Every link landed whole or not at all: the first epoch stands, the second never did.
        expect(appended()).toEqual(['roleRevoke', 'removal:members'])
        expect(granted()).toEqual(['members'])
        expect(groupKeysPendingWork(hub)?.rotationPending.map(p => p.group)).toEqual(['responders'])
        expect(groupKeysPendingWork(hub)?.rekeyFailures).toEqual([{ user: MEMBER, error: aborted.message }])
        // The hold is released: the hub's queue runs on.
        await expect(loadHubChain(hub)).resolves.toMatchObject({ kind: 'verified' })
      } finally {
        logged.mockRestore()
      }
    })

    // A lock is the one thing that stops the re-key part-way: the keyring is
    // gone. It stops at a link boundary, the removal stands, and the next
    // unlock's job run finishes the rotation. The epoch that landed in the
    // instant before the lock is not lost with the keyring: its grants were
    // stored with its link, and the next pass re-adopts it (#3247).
    it('3. a lock part-way stops the re-key at a link boundary; the next job run finishes it', async () => {
      const hub = newHub()
      fullChainOf(hub, ['role-volunteer'])
      mocks.stale = stalePurposes()
      mocks.lockAfterEpochs = 1
      const change = await setMemberBundles(hub, SIGNER, MEMBER, [])
      await expect(change.rekeyed).resolves.toBeDefined()
      await hubChainsSettled()
      expect(appended()).toEqual(['roleRevoke', 'removal:call-history'])
      // Locked right after that epoch's 201: no process holds its secret now.
      expect(mocks.keyring.has('call-history')).toBe(false)
      // Locked: nothing is recorded as a failure (locking dropped the state).
      expect(groupKeysPendingWork(hub)?.rekeyFailures ?? []).toEqual([])
      mocks.unlocked = true
      mocks.lockAfterEpochs = null
      await runAdminJobs([hub], SIGNER, ADMIN_JOBS)
      expect(appended()).toEqual(['roleRevoke', 'removal:call-history', 'removal:members'])
      expect(groupKeysPendingWork(hub)?.rotationPending).toEqual([])
      // The later pass recovered the epoch the lock interrupted.
      expect(heldEpochs(hub)).toContainEqual({ group: 'call-history', epoch: 2 })
    })

    // 4. Visible while pending. While the re-key runs, a seal to an affected
    // group is refused (`rotation_pending`) and the UI says the hub is
    // re-keying: the banner, and the message a refused write shows.
    it('4. while the re-key runs, a seal to its groups is refused and the UI says re-keying', async () => {
      const hub = newHub()
      chainOf(hub, ['role-volunteer'])
      mocks.currentHub = hub
      mocks.stale = [group('members', [MEMBER])]
      let open!: () => void
      mocks.epochGate = new Promise<void>(resolve => { open = resolve })
      render(createElement(GroupKeysBanner))
      const change = await setMemberBundles(hub, SIGNER, MEMBER, [])
      const banner = await screen.findByTestId('group-keys-alert')
      expect(banner.textContent).toContain('groupKeys.admin.rekeying')
      expect(banner.textContent).not.toContain('groupKeys.admin.rotationPending')
      const refused = await sealHubValue(hub, 'tag', 'doc-1', { label: 'x' }).catch((err: unknown) => err)
      expect(isRekeyingRefusal(refused)).toBe(true)
      const t = (key: string) => key
      expect(writeFailureMessage(refused, t, 'common.error')).toBe('groupKeys.rekeyingRefusal')
      // The server's refusal of a tier it seals says the same.
      expect(writeFailureMessage(new ApiError(400, '{"code":"rotation_pending"}'), t, 'common.error')).toBe('groupKeys.rekeyingRefusal')
      // Any other failure is not dressed up as a re-key.
      expect(writeFailureMessage(new Error('network down'), t, 'common.error')).toBe('common.error')
      open()
      await act(async () => { await change.rekeyed })
      expect(screen.queryByTestId('group-keys-alert')?.textContent ?? '').not.toContain('groupKeys.admin.rekeying')
      await expect(sealHubValue(hub, 'tag', 'doc-1', { label: 'x' })).resolves.toBeDefined()
    })
  })
})

describe('a grant ahead of the chain this device read (#3247)', () => {
  // The server commits a rotation's link and its grants in one transaction, but
  // a client reads the chain and the grants in two requests. A rotation that
  // lands between them serves a grant whose epoch the chain just read does not
  // hold yet. The grant is judged again on a chain read AFTER it, and only that
  // verdict is a refusal.
  const EPOCH = 'e'.repeat(32)
  const grantOf = (group: string) => ({ group, epoch: 2, rkeyId: group, ownerUser: SIGNER })
  /** A `group_epoch` link: the stand-in crate's chain holds the epoch once it holds this link. */
  const epochLink = (hub: string, seq: number, group: string) => ({ ...link(hub, seq), body: { type: 'group_epoch', group, epoch: 2 } })

  /** The epochs of the chain the keyring last loaded, and what it holds: the crate's rule, a grant opens only for an epoch on the loaded chain. */
  let loaded: Set<string>
  let heldNow: Set<string>
  let errors: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    loaded = new Set()
    heldNow = new Set()
    mocks.unlocked = true
    mocks.verify.mockImplementation((req: { links: { hub: string; seq: number }[] }) => ({
      ...verified(req.links[0].hub, req.links.length),
      state: { groups: [], members: [] },
    }))
    vi.mocked(v2Call).mockImplementation((async (_user: string, op: string, req: { chain?: { links: { body: { group?: string } }[] }; grants?: { group: string; epoch: number }[] }) => {
      if (op === 'loadHub') {
        loaded = new Set(req.chain!.links.flatMap(l => l.body.group ?? []))
        return {}
      }
      if (op === 'adoptGrants') {
        const known = req.grants!.filter(g => loaded.has(g.group))
        for (const g of known) heldNow.add(g.group)
        return {
          adopted: known.map(({ group, epoch }) => ({ group, epoch })),
          alerts: req.grants!.filter(g => !loaded.has(g.group)).map(g => ({ hub: 'x', group: g.group, epoch: g.epoch, code: 'unknown_epoch', detail: '' })),
        }
      }
      if (op === 'heldEpochs') return { held: [...heldNow].map(group => ({ group, epoch: 2 })) }
      throw new Error(`unexpected keyring op ${op}`)
    }) as never)
    errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(getHubChainPage).mockClear()
    vi.mocked(getMyGrants).mockClear()
  })
  afterEach(() => {
    vi.mocked(v2Call).mockImplementation((async (_user: string, op: string, req: KeyringRequest) => keyringCall(op, req)) as never)
    errors.mockRestore()
  })

  /** Another client's rotation commits — link and grant together — after this device's chain read, before its grants read. */
  const rotationLandsBetweenTheReads = (hub: string) => {
    vi.mocked(getMyGrants).mockImplementationOnce(async () => {
      mocks.server.get(hub)!.push(epochLink(hub, 2, EPOCH))
      mocks.granted.push(grantOf(EPOCH))
      return { grants: mocks.granted } as never
    })
  }

  it('a rotation committed between the chain read and the grants read is adopted, not refused', async () => {
    const hub = newHub()
    mocks.server.set(hub, [link(hub, 1)])
    rotationLandsBetweenTheReads(hub)

    const status = await loadHubChain(hub)

    expect(errors).not.toHaveBeenCalled()
    expect(groupKeyAlerts(hub)).toEqual([])
    expect(heldEpochs(hub)).toEqual([{ group: EPOCH, epoch: 2 }])
    // The verdict is on the chain that holds the epoch, and the anchor with it.
    expect(status).toMatchObject({ kind: 'verified', verified: { head: { seq: 2 } } })
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 2, hash: H(2) })
    // The SAME grants are judged again: reading them afresh would reopen the window.
    expect(getMyGrants).toHaveBeenCalledTimes(1)
    expect(getHubChainPage).toHaveBeenCalledTimes(2)
  })

  it('a grant for an epoch the chain never signed is refused, loudly, after one fresh read of the chain', async () => {
    const hub = newHub()
    mocks.server.set(hub, [link(hub, 1)])
    mocks.granted = [grantOf(EPOCH)]

    await loadHubChain(hub)

    expect(errors).toHaveBeenCalledTimes(1)
    expect(errors).toHaveBeenCalledWith(`[group-keys] hub ${hub}: 1 grant(s) refused`, ['unknown_epoch'])
    expect(groupKeyAlerts(hub).map(a => a.code)).toEqual(['unknown_epoch'])
    expect(heldEpochs(hub)).toEqual([])
    // Bounded: a server serving a forged grant buys one more read, never a loop.
    expect(getHubChainPage).toHaveBeenCalledTimes(2)
    expect(getMyGrants).toHaveBeenCalledTimes(1)
  })

  it('a forged grant beside a raced one: the raced epoch is adopted and only the forged one is refused', async () => {
    const hub = newHub()
    mocks.server.set(hub, [link(hub, 1)])
    mocks.granted = [grantOf('f'.repeat(32))]
    rotationLandsBetweenTheReads(hub)

    await loadHubChain(hub)

    expect(groupKeyAlerts(hub).map(a => a.group)).toEqual(['f'.repeat(32)])
    expect(heldEpochs(hub)).toEqual([{ group: EPOCH, epoch: 2 }])
    expect(errors).toHaveBeenCalledTimes(1)
  })

  it('a chain that cannot be read again rejects the load: neither adopted nor called refused', async () => {
    const hub = newHub()
    mocks.server.set(hub, [link(hub, 1)])
    vi.mocked(getMyGrants).mockImplementationOnce(async () => {
      mocks.fetchFails = true
      return { grants: [grantOf(EPOCH)] } as never
    })

    await expect(loadHubChain(hub)).rejects.toThrow('network down')

    expect(hubChainStatus(hub)).toBeUndefined()
    expect(groupKeyAlerts(hub)).toEqual([])
    expect(heldEpochs(hub)).toEqual([])
  })

  it('grants served to a user who has since locked are not adopted for the one who unlocks next', async () => {
    const hub = newHub()
    mocks.server.set(hub, [link(hub, 1)])
    rotationLandsBetweenTheReads(hub)
    // The second user unlocks while the chain is read again.
    const page = () => ({ links: [...mocks.server.get(hub)!], head: null, hasMore: false }) as never
    vi.mocked(getHubChainPage)
      .mockImplementationOnce(async () => page())
      .mockImplementationOnce(async () => {
        mocks.user = 'd'.repeat(64)
        return page()
      })

    await loadHubChain(hub)

    // Their own grants are asked for; the first user's list is not reused.
    expect(getMyGrants).toHaveBeenCalledTimes(2)
  })
})

describe('founding a hub (#3247 review)', () => {
  /**
   * A server that serves the new hub's genesis once it is created, and a
   * crate whose verdict follows what was appended to it: the founder holds
   * their founding bundle, and each `create` epoch that landed is a purpose
   * group with the founder in it.
   */
  async function serveNewHubs() {
    const { CATALOG_VERSION } = await import('@shared/permissions')
    mocks.unlocked = true
    let hub = ''
    vi.mocked(getHubFounding).mockResolvedValue({ bundles: [{ bundle: 'role-founder-custom', permissions: ['hubs:manage-members'] }], catalogVersion: CATALOG_VERSION })
    vi.mocked(createHub).mockImplementation(async (body) => {
      hub = body.id
      mocks.pages = Array.from({ length: 48 }, () => ({ links: [link(hub, 1)], head: null, hasMore: false }))
      return { hub: { id: body.id, name: body.name } } as Awaited<ReturnType<typeof createHub>>
    })
    mocks.verify.mockImplementation(() => {
      const created = (mocks.appended as { rotate?: string; reason?: string }[]).filter(l => l.reason === 'create' && l.rotate)
      return {
        // The genesis, then every link this test's server stored.
        ...verified(hub, 1 + mocks.appended.length),
        state: {
          bootstrap: 0,
          founder: SIGNER,
          catalogVersion: CATALOG_VERSION,
          bundles: [{ bundle: 'role-founder-custom', permissions: ['hubs:manage-members'], permsHash: H(1) }],
          members: [{ user: SIGNER, bundles: ['role-founder-custom'], permissions: ['hubs:manage-members'] }],
          // The founder's own user group is the one whose subject is their key.
          groups: created.map(l => ({ group: l.rotate, kind: l.rotate === SIGNER ? 'user' : 'purpose', subject: l.rotate, epoch: 2, members: [SIGNER] })),
          rotations: [],
        },
      }
    })
    return CATALOG_VERSION
  }

  it("the founder holds every purpose group's first epoch once the founding's group step ends, so no banner says it waits for an admin", async () => {
    const catalogVersion = await serveNewHubs()
    const { hub, groups } = await foundHub(SIGNER, { name: 'New hub', timezone: 'UTC' })
    await groups
    // The founding links, then a `create` epoch for every purpose group, each stored with its grants.
    const subjects = (await import('@shared/permissions')).hubPurposeGroups(catalogVersion).map(g => g.subject)
    const rotations = (mocks.appended as { rotate?: string; reason?: string }[]).filter(l => l.rotate)
    expect(rotations.map(l => `${l.reason}:${l.rotate}`)).toEqual(subjects.map(s => `create:${s}`))
    expect(new Set((mocks.granted as { group: string }[]).map(g => g.group))).toEqual(new Set(subjects))

    // Switching to the hub verifies its chain and loads its keyring, as the hub list does.
    await loadHubChain(hub.id)
    expect(heldEpochs(hub.id).map(e => e.group).sort()).toEqual([...subjects].sort())
    mocks.currentHub = hub.id
    render(createElement(GroupKeysBanner))
    expect(document.querySelector('[data-alert-kind="waiting-for-admin"]')).toBeNull()
  })

  // The create-hub dialog waits on foundHub. It used to wait for every group
  // link too, about a dozen round trips, so on a slow link it hung (#4000).
  it('answers once the hub and its policies are committed, before any group link, and reports the groups as they land', async () => {
    const catalogVersion = await serveNewHubs()
    let release!: () => void
    mocks.epochGate = new Promise<void>(resolve => { release = resolve })
    const { hub, groups } = await foundHub(SIGNER, { name: 'New hub', timezone: 'UTC' })
    const total = (await import('@shared/permissions')).hubPurposeGroups(catalogVersion).length
    // The hub and its bundle policy are on the server; no group link has landed.
    expect((mocks.appended as { rotate?: string }[]).filter(l => l.rotate)).toEqual([])
    await vi.waitFor(() => expect(groupKeysPendingWork(hub.id)?.foundingGroups).toEqual({ created: 0, total }))

    release()
    await groups
    expect((mocks.appended as { rotate?: string; reason?: string }[]).filter(l => l.rotate && l.reason === 'create')).toHaveLength(total)
    // The step has ended: no progress is left behind for the hub's row.
    expect(groupKeysPendingWork(hub.id)?.foundingGroups).toBeNull()
  })

  it("the setup wizard's founding of the first hub creates the purpose groups too", async () => {
    const catalogVersion = await serveNewHubs()
    // As SetupWizard founds the first hub: it signs the genesis, the server stores it
    // with the setup completion, and the device commits the founding.
    const id = crypto.randomUUID()
    const { genesis, policies } = await signGenesis(id, SIGNER)
    await createHub({ id, name: 'First hub', genesis })
    await (await completeFounding(id, genesis, policies)).groups
    const subjects = (await import('@shared/permissions')).hubPurposeGroups(catalogVersion).map(g => g.subject)
    expect((mocks.appended as { rotate?: string; reason?: string }[]).filter(l => l.rotate).map(l => `${l.reason}:${l.rotate}`))
      .toEqual(subjects.map(s => `create:${s}`))
  })

  it('a founding whose groups could not be made still founds the hub, and the admin jobs make them', async () => {
    const catalogVersion = await serveNewHubs()
    // The genesis is on the server; the first bundle policy lands; the first group epoch is refused.
    mocks.appendFails = [undefined, new ApiError(503, '{"error":"unavailable"}')]
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { hub, groups } = await foundHub(SIGNER, { name: 'New hub', timezone: 'UTC' })
      await groups
      expect(groupKeysPendingWork(hub.id)?.foundingGroups ?? null).toBeNull()
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('founding could not create the reader groups'), expect.any(ApiError))
      // Until a job run makes the groups, the founder is told the setup is unfinished.
      await loadHubChain(hub.id)
      mocks.currentHub = hub.id
      const { unmount } = render(createElement(GroupKeysBanner))
      expect(document.querySelector('[data-alert-kind="waiting-for-admin"]')).not.toBeNull()
      unmount()
      await runAdminJobs([hub.id], SIGNER, ADMIN_JOBS)
      const subjects = (await import('@shared/permissions')).hubPurposeGroups(catalogVersion).map(g => g.subject)
      const created = (mocks.appended as { rotate?: string; reason?: string }[]).filter(l => l.reason === 'create' && l.rotate !== SIGNER).map(l => l.rotate)
      expect(created).toEqual(subjects)
      render(createElement(GroupKeysBanner))
      expect(document.querySelector('[data-alert-kind="waiting-for-admin"]')).toBeNull()
    } finally {
      logged.mockRestore()
    }
  })
})

describe('keyring links (#2961)', () => {
  // The crate's keyring holds a group_epoch link's secret from the moment it
  // builds the link, and drops it at the next chain load if the chain does not
  // sign it. An append that finally fails must load the chain before it gives
  // up: the grant job that runs next would otherwise be refused for a group the
  // chain does not declare.
  const loadsOf = (hub: string) => {
    const page = { links: [link(hub, 1)], head: null, hasMore: false }
    mocks.pages = Array.from({ length: 8 }, () => page)
    mocks.verify.mockImplementation(() => verified(hub, 4))
  }
  /** A rotation as the crate's keyring builds it (only what this module reads). */
  const EPOCH_LINK = { link: { seq: 5, body: { type: 'group_epoch', group: 'g', epoch: 2 } }, grants: [], unreachable: [] }
  const next = () => vi.fn(async () => EPOCH_LINK as never)

  it('loads the chain again after the last lost head race, before the refusal propagates', async () => {
    const hub = newHub()
    loadsOf(hub)
    const moved = () => new ApiError(409, '{"code":"chain_head_moved"}')
    const last = moved()
    mocks.appendFails = [moved(), moved(), last]
    const build = next()
    await expect(appendKeyringLinks(hub, SIGNER, build)).rejects.toBe(last)
    expect(build).toHaveBeenCalledTimes(3)
    // Three attempts, each on a fresh verification, and one more after the last.
    expect(mocks.verify).toHaveBeenCalledTimes(4)
  })

  it('gives each link its own budget of lost races: losses before a link landed do not count against the next', async () => {
    // Another admin client creating the same groups wins some races and loses
    // some; a run that keeps landing links is making progress.
    const hub = newHub()
    loadsOf(hub)
    const moved = () => new ApiError(409, '{"code":"chain_head_moved"}')
    mocks.appendFails = [moved(), moved(), undefined, moved(), moved(), undefined]
    const build = vi.fn(async () => (mocks.appended.length >= 2 ? null : EPOCH_LINK) as never)
    await expect(appendKeyringLinks(hub, SIGNER, build)).resolves.toBeDefined()
    expect(mocks.appended).toHaveLength(2)
  })

  // The verified head in these tests is seq 4 (`loadsOf`).
  const movedPast = (seq: number) => new ApiError(409, JSON.stringify({ error: 'moved', code: 'chain_head_moved', head: { seq, hash: H(seq) } }))

  it('races lost to other devices\' links — the refusal names a head past the verified one — are their progress, not this link\'s failure', async () => {
    const hub = newHub()
    loadsOf(hub)
    mocks.appendFails = [movedPast(5), movedPast(6), movedPast(7), movedPast(8), movedPast(9)]
    const build = vi.fn(async () => (mocks.appended.length >= 1 ? null : EPOCH_LINK) as never)
    await expect(appendKeyringLinks(hub, SIGNER, build)).resolves.toBeDefined()
    expect(mocks.appended).toHaveLength(1)
  })

  it('a race lost with no newer link — built on a head the chain had passed — still gives up after three tries', async () => {
    const hub = newHub()
    loadsOf(hub)
    const last = movedPast(4)
    mocks.appendFails = [movedPast(4), movedPast(4), last, undefined]
    await expect(appendKeyringLinks(hub, SIGNER, next())).rejects.toBe(last)
    expect(mocks.appended).toEqual([])
  })

  // The keyring checks the signer head a rotation names against the user chains
  // the round's load handed it. This device's own chain can gain a link at any
  // moment — its identity setup finishing in the background (#4083) — so the
  // head is read before the load: the load's copy then always holds it.
  it('names a signer head the user chains the round verified with already hold, when the own chain grows mid-round', async () => {
    const hub = newHub()
    loadsOf(hub)
    mocks.signers = [SIGNER]
    const own = (n: number) => Array.from({ length: n }, (_, i) => ({ seqNo: i + 1, signerPubkey: SIGNER, entryHash: `own-${i + 1}` }))
    mocks.userChains.set(SIGNER, own(1))
    const { getSigchain } = await import('./api')
    // The first read of the own chain is the last one that sees the genesis alone.
    vi.mocked(getSigchain).mockImplementationOnce(async () => {
      const links = own(1)
      mocks.userChains.set(SIGNER, own(2))
      return { links } as never
    })
    const heads: { seq: number }[] = []
    const build = vi.fn(async (_v: unknown, head: { seq: number }) => {
      heads.push(head)
      return null
    })
    await appendKeyringLinks(hub, SIGNER, build)
    const handed = (mocks.verify.mock.calls.at(-1)?.[0] as { userChains: { signerPubkey: string }[][] }).userChains
    const ownHanded = handed.find(c => c[0]?.signerPubkey === SIGNER) ?? []
    expect(heads).toHaveLength(1)
    expect(ownHanded.length).toBeGreaterThanOrEqual(heads[0].seq)
  })

  it('loads the chain again after any other refusal of the append', async () => {
    const hub = newHub()
    loadsOf(hub)
    const refusal = new ApiError(403, '{"error":"no"}')
    mocks.appendFails = [refusal]
    await expect(appendKeyringLinks(hub, SIGNER, next())).rejects.toBe(refusal)
    expect(mocks.verify).toHaveBeenCalledTimes(2)
  })

  // A run can be a dozen reader groups, each possibly losing head races to
  // other admin clients. Held across the run, the hub's queue kept every
  // action on the hub — an invite — waiting for all of them (#4010).
  it('holds the hub\'s queue one link at a time: an action queued mid-run waits for the link in flight, not for the run', async () => {
    const hub = newHub()
    loadsOf(hub)
    let open!: () => void
    mocks.epochGate = new Promise<void>(resolve => { open = resolve })
    const rotation = { ...EPOCH_LINK, link: { ...EPOCH_LINK.link, rotate: 'g' } }
    const build = vi.fn(async () => (mocks.appended.length >= 3 ? null : rotation) as never)
    const run = appendKeyringLinks(hub, SIGNER, build)
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1))
    const queued = appendIntents(hub, SIGNER, () => []).then(() => mocks.appended.length)
    open()
    // The link in flight landed first; the run's other two came after.
    expect(await queued).toBe(1)
    await expect(run).resolves.toBeDefined()
    expect(mocks.appended).toHaveLength(3)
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
        bundles: ['role-hub-admin', ...defined].map(b => ({ bundle: b, permissions: [], permsHash: H(1) })),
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

  // The invite link is what tells the invitee which chain to trust, so it is
  // built from what this device signed, never from the server's echo of it.
  it('returns the anchor and code this device signed, whatever the server echoes', async () => {
    const hub = newHub()
    chainWith(hub, ['role-volunteer'])
    const { createInvite } = await import('./api')
    vi.mocked(createInvite).mockImplementationOnce(async () => ({
      invite: { code: 'another-code', anchor: { hub, seq: 99, hash: 'f'.repeat(64) } },
    }) as Awaited<ReturnType<typeof createInvite>>)
    const invite = await createAnchoredInvite(SIGNER, { name: 'n', phone: '', roleIds: ['role-volunteer'], hubId: hub })
    expect(invite.anchor).toEqual({ hub, seq: 4, hash: H(4) })
    expect(invite.code).toMatch(/^[0-9a-f-]{36}$/)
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
      await setHubChainAnchor(hub, { seq: 1, hash: H(1) })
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
  type U = { signerPubkey: string; entryHash: string }[]
  /** As the crate checks every link's pinned signer head against the supplied user chains. */
  function checkPins(links: L[], userChains: U[] = []) {
    for (const l of links) {
      const pin = mocks.pins.get(l.entryHash)
      if (!pin) continue
      const chain = userChains.find(c => c[0]?.signerPubkey === pin.user)
      if (!chain) throw new Error(`chain_user_unknown: no user chain was supplied for ${pin.user}`)
      if (chain.length < pin.seq) throw new Error(`chain_user_head: ${pin.user}'s user chain has no link at seq ${pin.seq}`)
    }
  }

  function crateAnswers(hub: string) {
    mocks.verify.mockImplementation((req: { links: L[]; userChains?: U[]; anchor?: { seq: number; hash: string } }) => {
      const { links, anchor } = req
      if (anchor && links[anchor.seq - 1]?.entryHash !== anchor.hash) throw new Error('chain_fork: the served chain does not contain the trusted head')
      checkPins(links, req.userChains)
      return verified(hub, links.length)
    })
    mocks.verifyBehind.mockImplementation((req: { links: L[]; held: L[]; userChains?: U[]; anchor: { seq: number; hash: string } }) => {
      const { links, held, anchor } = req
      checkPins(held, req.userChains)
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
    expect(await getHubChainAnchor(hub)).toEqual({ seq: seqs, hash: H(seqs) })
    expect((await getHubChainHeld(hub))?.links).toEqual(chain)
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
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 5, hash: H(5) })
    expect((await getHubChainHeld(hub))?.links).toEqual(chain)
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
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 4, hash: H(4) })
    expect((await getHubChainHeld(hub))?.links).toEqual(chain)
  })

  it('a device holding no links beyond the restored head simply follows the restored chain', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 2)
    // The server is restored to a backup at seq 3 (this device last saw seq 2), then grows.
    const restored = [...chain, link(hub, 3)]
    mocks.server.set(hub, restored)
    expect((await loadHubChain(hub)).kind).toBe('verified')
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 3, hash: H(3) })
    expect(await getHubChainHeld(hub)).toMatchObject({ head: { seq: 3, hash: H(3) }, links: restored })
    expect(mocks.verifyBehind).not.toHaveBeenCalled()
    await expect(assertHubSealable(hub)).resolves.toBeUndefined()
  })

  it('a link this device appends joins the chain it holds, so a restore that loses it is proved behind', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 2)
    // Decided from the verified state, as every write is: wanted until the link is on the chain.
    await appendIntents(hub, SIGNER, ({ head }) => (head.seq === 2 ? [{ type: 'roleRevoke', user: SIGNER, bundle: 'b' }] : []))
    const own = mocks.appended[0]
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 3, hash: H(3) })
    expect(await getHubChainHeld(hub)).toMatchObject({ head: { seq: 3, hash: H(3) }, links: [...chain, own] })
    // The server is restored to before this device's own link.
    mocks.server.set(hub, [...chain])
    expect(await loadHubChain(hub)).toMatchObject({ kind: 'behind', behind: { resubmit: [own] } })
  })

  it('a held chain recorded before #3729 (no user chains) reads as holding none, and the next load records them', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 2)
    // The record as a build before #3729 wrote it: `{head, links}`, no `userChains`.
    const name = mockVaultStorageKey('llamenos-verified-hub-chain-links')
    const stored = JSON.parse(localStorage.getItem(name) ?? '{}') as Record<string, { userChains?: unknown }>
    delete stored[hub].userChains
    localStorage.setItem(name, JSON.stringify(stored))
    expect(await getHubChainHeld(hub)).not.toHaveProperty('userChains')

    expect(await loadHubChain(hub)).toMatchObject({ kind: 'verified' })

    expect(await getHubChainHeld(hub)).toEqual({ head: { seq: 2, hash: H(2) }, links: chain, userChains: [] })
  })

  it('a device that holds no links for the hub (an invite anchor only) cannot prove a restore: the fork stands', async () => {
    const hub = newHub()
    crateAnswers(hub)
    await setHubChainAnchor(hub, { seq: 4, hash: H(4) })
    mocks.server.set(hub, [link(hub, 1), link(hub, 2)])
    expect((await loadHubChain(hub)).kind).toBe('fork')
    expect(mocks.verifyBehind).not.toHaveBeenCalled()
  })

  it('a server that answers success but never keeps the links is given up on after three rounds, with an error a person can act on', async () => {
    const hub = newHub()
    crateAnswers(hub)
    const chain = await deviceVerified(hub, 5)
    mocks.server.set(hub, chain.slice(0, 3))
    expect((await loadHubChain(hub)).kind).toBe('behind')
    mocks.dropsAppends = true
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const err = await resubmitHeldLinks(hub).then(() => null, (e: unknown) => e)
      expect(err).toBeInstanceOf(HubChainResubmitStalledError)
      expect((err as Error).message).toMatch(/still serves a chain ending at seq 3, behind this device's seq 5/)
      expect((err as Error).message).toContain('ask the server operator')
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('It is not keeping the links it accepts'))
    } finally {
      logged.mockRestore()
    }
    // Three rounds of the two lost links, and not one post more.
    expect(mocks.appended).toEqual([...chain.slice(3), ...chain.slice(3), ...chain.slice(3)])
    // Nothing moved: still behind, sealing stopped, the anchor and held chain kept.
    expect(hubChainStatus(hub)?.kind).toBe('behind')
    await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
    expect(await getHubChainAnchor(hub)).toEqual({ seq: 5, hash: H(5) })
    expect((await getHubChainHeld(hub))?.links).toEqual(chain)
    // The hub's queue was released: once the server keeps links, a re-submission completes.
    mocks.dropsAppends = false
    expect((await resubmitHeldLinks(hub)).kind).toBe('verified')
    expect(mocks.server.get(hub)).toEqual(chain)
  })

  it('wiping the vault removes the held chains with the anchors: the links name members and their roles', async () => {
    const hub = newHub()
    crateAnswers(hub)
    await deviceVerified(hub, 2)
    await wipeVaultFile()
    expect(await getHubChainHeld(hub)).toBeNull()
    expect(await getHubChainAnchor(hub)).toBeNull()
    expect(localStorage.getItem(mockVaultStorageKey('llamenos-verified-hub-chain-links'))).toBeNull()
  })

  describe('the user chains a restore lost (#3729)', () => {
    const MEMBER = 'b'.repeat(64)
    const NEWCOMER = 'c'.repeat(64)
    const userLink = (user: string, seq: number) => ({ seqNo: seq, signerPubkey: user, entryHash: `${user.slice(0, 8)}-${seq}` })
    const userChain = (user: string, n: number) => Array.from({ length: n }, (_, i) => userLink(user, i + 1))

    it.each(['device_add', 'device_remove'])('a lost %s that a lost hub link pins is proved behind from the held user chain, never a fork', async () => {
      const hub = newHub()
      crateAnswers(hub)
      // MEMBER's user chain had 2 links at the backup; the lost third (a device
      // add or removal) is the head MEMBER's lost hub link at seq 4 pins.
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      mocks.pins.set(H(4), { user: MEMBER, seq: 3 })
      const chain = await deviceVerified(hub, 5)
      // The restore: the server's hub chain AND MEMBER's user chain are from the backup.
      mocks.server.set(hub, chain.slice(0, 3))
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      const status = await loadHubChain(hub)
      expect(status).toMatchObject({ kind: 'behind', behind: { servedHead: { seq: 3 }, resubmit: chain.slice(3) } })
      // Proved from what this device holds: the user chain it verified seq 4 with.
      const req = mocks.verifyBehind.mock.calls.at(-1)![0] as { userChains: U[] }
      expect(req.userChains.find(c => c[0].signerPubkey === MEMBER)).toHaveLength(3)
      await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
    })

    it('replays another member\'s lost user-chain links before the hub link that pins them, and every hub link goes up as a replay', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      mocks.pins.set(H(4), { user: MEMBER, seq: 3 })
      const chain = await deviceVerified(hub, 5)
      mocks.server.set(hub, chain.slice(0, 3))
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      expect((await loadHubChain(hub)).kind).toBe('behind')
      const order: string[] = []
      const identity = await import('./user-identity')
      const api = await import('./api')
      vi.mocked(identity.replayLostUserLinks).mockImplementation(async (user, held, upTo) => {
        if (user === MEMBER) order.push(`user chain of MEMBER to ${upTo} (holding ${held.length})`)
        return 0
      })
      const append = vi.mocked(api.appendHubChainLink).getMockImplementation()!
      vi.mocked(api.appendHubChainLink).mockImplementation(async (...args) => {
        order.push(`hub link ${(args[1] as { seq: number }).seq}${args[3] ? ` (replay, holding to ${args[3].heldSeq})` : ''}`)
        return append(...args)
      })
      try {
        expect((await resubmitHeldLinks(hub)).kind).toBe('verified')
      } finally {
        vi.mocked(api.appendHubChainLink).mockImplementation(append)
        vi.mocked(identity.replayLostUserLinks).mockImplementation(async () => 0)
      }
      // The member's device may be gone: this device puts their lost link back first.
      // Then every held user chain in full, so a lost removal past every pinned head goes back too.
      expect(order).toEqual(['user chain of MEMBER to 3 (holding 3)', 'hub link 4 (replay, holding to 5)', 'hub link 5 (replay, holding to 5)', 'user chain of MEMBER to 3 (holding 3)'])
      expect(mocks.server.get(hub)).toEqual(chain)
    })

    it('a user chain the server serves short of the one this device verified with goes back on every verification, and a refused replay leaves the hub verified', async () => {
      const hub = newHub()
      crateAnswers(hub)
      // MEMBER's hub link pins user seq 2; their third link (a device removal)
      // is pinned by no hub link, and a restore lost it while the hub chain survived.
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      mocks.pins.set(H(4), { user: MEMBER, seq: 2 })
      const chain = await deviceVerified(hub, 4)
      mocks.server.set(hub, chain)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      const identity = await import('./user-identity')
      const replays: string[] = []
      vi.mocked(identity.replayLostUserLinks).mockImplementation(async (user, held, upTo) => {
        replays.push(`${user === MEMBER ? 'MEMBER' : user} to ${upTo} (holding ${held.length})`)
        throw new Error('403')
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect((await loadHubChain(hub)).kind).toBe('verified')
        expect((await loadHubChain(hub)).kind).toBe('verified')
      } finally {
        errors.mockRestore()
        vi.mocked(identity.replayLostUserLinks).mockImplementation(async () => 0)
      }
      expect(replays).toEqual(['MEMBER to 3 (holding 3)', 'MEMBER to 3 (holding 3)'])
    })

    it('a first-time signer the restored server will not serve is proved behind from the held user chain, never a fork', async () => {
      const hub = newHub()
      crateAnswers(hub)
      // NEWCOMER's first hub link is the lost seq 4.
      mocks.userChains.set(NEWCOMER, userChain(NEWCOMER, 2))
      mocks.pins.set(H(4), { user: NEWCOMER, seq: 2 })
      const chain = await deviceVerified(hub, 4)
      mocks.server.set(hub, chain.slice(0, 3))
      // The restored chain names no NEWCOMER, so the server refuses their user chain.
      mocks.sigchainFailsFor.set(NEWCOMER, new Error('403 Forbidden'))
      vi.mocked((await import('./api')).getSigchain).mockClear()
      const status = await loadHubChain(hub)
      expect(status).toMatchObject({ kind: 'behind', behind: { resubmit: [chain[3]] } })
      expect(vi.mocked((await import('./api')).getSigchain).mock.calls.map(c => c[0])).not.toContain(NEWCOMER)
    })

    it('the same, where the first-time signer registered after the backup: the server holds no user chain for them at all', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(NEWCOMER, userChain(NEWCOMER, 2))
      mocks.pins.set(H(3), { user: NEWCOMER, seq: 2 })
      const chain = await deviceVerified(hub, 3)
      mocks.server.set(hub, chain.slice(0, 2))
      mocks.sigchainFailsFor.set(NEWCOMER, new Error('404 Not Found'))
      expect(await loadHubChain(hub)).toMatchObject({ kind: 'behind', behind: { resubmit: [chain[2]] } })
    })

    it('hub links re-submitted without their signer\'s user-chain links verify with the held user chain, never a fork', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      mocks.pins.set(H(3), { user: MEMBER, seq: 3 })
      await deviceVerified(hub, 3)
      // Another device re-submitted the hub links; MEMBER's lost user-chain link is not back yet.
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      expect((await loadHubChain(hub)).kind).toBe('verified')
      await expect(assertHubSealable(hub)).resolves.toBeUndefined()
    })

    it.each(['device_remove', 'device_add'])('a served user chain truncated before a held %s is not believed: the crate and the keyring get the held one', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      // MEMBER's seq 2 link pins MEMBER's head BEFORE the device add or removal:
      // that link is held because MEMBER's chain verifies as a whole.
      mocks.pins.set(H(2), { user: MEMBER, seq: 1 })
      await deviceVerified(hub, 2)
      // The server serves MEMBER's chain without its third link.
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      mocks.verify.mockClear()
      expect((await loadHubChain(hub)).kind).toBe('verified')
      const req = mocks.verify.mock.calls.at(-1)![0] as { userChains: U[] }
      expect(req.userChains.find(c => c[0].signerPubkey === MEMBER)).toHaveLength(3)
      // And the held record keeps the longer chain.
      expect((await getHubChainHeld(hub))!.userChains?.find(c => c[0].signerPubkey === MEMBER)).toHaveLength(3)
    })

    it('a user chain neither the server nor this device holds far enough is refused, never recorded as a fork', async () => {
      const hub = newHub()
      crateAnswers(hub)
      const chain = await deviceVerified(hub, 3)
      // The server now serves a hub chain whose seq 3 pins a MEMBER head nobody supplied.
      mocks.pins.set(H(3), { user: MEMBER, seq: 5 })
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      const status = await loadHubChain(hub)
      expect(status).toMatchObject({ kind: 'refused', code: 'chain_user_head' })
      expect(chain).toHaveLength(3)
      // Behind on a lost hub link AND unprovable on a user chain: refused, still never a fork.
      // (The shorter chain does not name MEMBER at all, so nobody supplied MEMBER's chain.)
      mocks.server.set(hub, chain.slice(0, 2))
      expect(await loadHubChain(hub)).toMatchObject({ kind: 'refused', code: 'chain_user_unknown' })
    })

    it('a served user chain that DIFFERS from the held one is refused, never proved behind', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      // MEMBER signed seq 2 (still served) and seq 4 (lost), so the restored chain names MEMBER.
      mocks.pins.set(H(2), { user: MEMBER, seq: 1 })
      mocks.pins.set(H(4), { user: MEMBER, seq: 3 })
      const chain = await deviceVerified(hub, 4)
      mocks.server.set(hub, chain.slice(0, 3))
      // MEMBER's chain is as long as before the restore was claimed, but rewritten at seq 2.
      mocks.userChains.set(MEMBER, [userLink(MEMBER, 1), { ...userLink(MEMBER, 2), entryHash: 'rewritten' }])
      // The served hub chain is short (`chain_fork`): with a rewritten user chain, the fork stands.
      const status = await loadHubChain(hub)
      expect(status.kind).toBe('fork')
      expect(status.kind === 'fork' && status.detail).toContain('differs from the one this device verified')
      expect(mocks.verifyBehind).not.toHaveBeenCalled()
    })

    it('a user-chain refusal with a rewritten user chain is refused as diverged, not proved behind', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      mocks.pins.set(H(3), { user: MEMBER, seq: 3 })
      await deviceVerified(hub, 3)
      mocks.userChains.set(MEMBER, [userLink(MEMBER, 1), { ...userLink(MEMBER, 2), entryHash: 'rewritten' }])
      expect(await loadHubChain(hub)).toMatchObject({ kind: 'refused', code: 'chain_user_diverged' })
    })

    it('a valid hub chain served with a user chain that rewrites a held one is refused, and nothing it says is stored', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.userChains.set(MEMBER, userChain(MEMBER, 2))
      mocks.pins.set(H(2), { user: MEMBER, seq: 2 })
      await deviceVerified(hub, 2)
      mocks.server.get(hub)!.push(link(hub, 3))
      mocks.userChains.set(MEMBER, [userLink(MEMBER, 1), { ...userLink(MEMBER, 2), entryHash: 'rewritten' }])
      expect(await loadHubChain(hub)).toMatchObject({ kind: 'refused', code: 'chain_user_diverged' })
      // The anchor did not move, and the held user chain is the one this device verified.
      expect(await getHubChainAnchor(hub)).toEqual({ seq: 2, hash: H(2) })
      const held = (await getHubChainHeld(hub))!.userChains?.find(c => c[0].signerPubkey === MEMBER)
      expect(held?.map(l => l.entryHash)).toEqual(userChain(MEMBER, 2).map(l => l.entryHash))
      await expect(assertHubSealable(hub)).rejects.toBeInstanceOf(HubSealingStoppedError)
    })

    it('a user-chain link no held link pins is never held: a server cannot plant evidence past what the crate checked', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.pins.set(H(2), { user: MEMBER, seq: 2 })
      // The server appends a forged third link to MEMBER's chain, past anything a hub link pins.
      mocks.userChains.set(MEMBER, [...userChain(MEMBER, 2), { ...userLink(MEMBER, 3), entryHash: 'forged' }])
      await deviceVerified(hub, 2)
      expect((await getHubChainHeld(hub))!.userChains?.find(c => c[0].signerPubkey === MEMBER)?.map(l => l.entryHash)).toEqual(userChain(MEMBER, 2).map(l => l.entryHash))
      // The honest chain, served next, is not read as diverging.
      mocks.userChains.set(MEMBER, userChain(MEMBER, 3))
      expect((await loadHubChain(hub)).kind).toBe('verified')
    })

    it('a chain_user_unknown with no held chain to prove from is refused, not forked', async () => {
      const hub = newHub()
      crateAnswers(hub)
      mocks.server.set(hub, [link(hub, 1), link(hub, 2)])
      mocks.pins.set(H(2), { user: NEWCOMER, seq: 1 })
      // The server serves NEWCOMER an empty chain, and this device holds none to prove from.
      mocks.userChains.set(NEWCOMER, [])
      expect(await loadHubChain(hub)).toMatchObject({ kind: 'refused', code: 'chain_user_unknown' })
    })

    it('re-submits this user\'s own lost user-chain links before the hub links that pin them', async () => {
      const hub = newHub()
      crateAnswers(hub)
      const chain = await deviceVerified(hub, 4)
      mocks.server.set(hub, chain.slice(0, 2))
      const order: string[] = []
      const identity = await import('./user-identity')
      vi.mocked(identity.resubmitLostOwnLinks).mockImplementationOnce(async () => { order.push('own user chain'); return 2 })
      const api = await import('./api')
      const append = vi.mocked(api.appendHubChainLink).getMockImplementation()!
      vi.mocked(api.appendHubChainLink).mockImplementation(async (...args) => { order.push('hub link'); return append(...args) })
      try {
        expect((await resubmitHeldLinks(hub)).kind).toBe('verified')
      } finally {
        vi.mocked(api.appendHubChainLink).mockImplementation(append)
      }
      expect(order).toEqual(['own user chain', 'hub link', 'hub link'])
      expect(mocks.server.get(hub)).toEqual(chain)
    })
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

describe('the restore hold (#3729 rule 7)', () => {
  it('is read from the chain, and is gone once a read no longer reports it', async () => {
    const hub = newHub()
    mocks.server.set(hub, [link(hub, 1), link(hub, 2)])
    mocks.verify.mockReturnValue(verified(hub, 2))
    mocks.restoreHoldUntil = new Date(Date.now() + 3_600_000).toISOString()
    await loadHubChain(hub)
    expect(hubRestoreHeld(hub)).toBe(true)
    mocks.restoreHoldUntil = undefined
    await loadHubChain(hub)
    expect(hubRestoreHeld(hub)).toBe(false)
  })

  it('is lifted naming the head this device verified and the anchor it held BEFORE that read, and only when it verifies the hub current', async () => {
    const hub = newHub()
    // The anchor this device held before the lift's read: seq 1. The read
    // verifies seq 2 and moves the anchor there, but the server is told seq 1 —
    // what this device knew before it saw the server's chain.
    await setHubChainAnchor(hub, { seq: 1, hash: H(1) })
    mocks.server.set(hub, [link(hub, 1), link(hub, 2)])
    mocks.verify.mockReturnValue(verified(hub, 2))
    mocks.restoreHoldUntil = new Date(Date.now() + 3_600_000).toISOString()
    await liftRestoreHold(hub)
    expect(mocks.lifted).toEqual([{ hub, head: { seq: 2, hash: H(2) }, anchor: { seq: 1, hash: H(1) } }])
    expect(hubRestoreHeld(hub)).toBe(false)
    // A device with no anchor before the read held nothing it could vouch for.
    const fresh = newHub()
    mocks.server.set(fresh, [link(fresh, 1), link(fresh, 2)])
    mocks.verify.mockReturnValue(verified(fresh, 2))
    await expect(liftRestoreHold(fresh)).rejects.toThrow(/unanchored/)
    expect(mocks.lifted).toHaveLength(1)
    // A chain this device cannot verify — forked, refused, behind — vouches for nothing.
    const other = newHub()
    await setHubChainAnchor(other, { seq: 3, hash: H(3) })
    mocks.server.set(other, [link(other, 1), rewrittenLink(other, 2), link(other, 3)])
    mocks.verify.mockImplementation(() => { throw new Error('chain_fork: the served chain does not contain the trusted head') })
    await expect(liftRestoreHold(other)).rejects.toThrow(/not verified current/)
    expect(mocks.lifted).toHaveLength(1)
  })
})

/** A link at `seq` of a different history: same seq, another hash. */
function rewrittenLink(hub: string, seq: number) {
  return { ...link(hub, seq), entryHash: H(0x2000 + seq) }
}

// #4069: after unlock the admin job runner verifies and tops up every hub the
// user belongs to. With every hub's check queued at once, an admin in 36 hubs
// had every hub's queue held and an invite's append waited ~27s behind it.
// Background work now runs one hub and one step at a time and lets the user's
// chain work go first; per-hub order is never changed. What is measured is
// ORDER — which request the server saw first — never a duration.
describe("the user's chain work goes first; background maintenance yields (#4069)", () => {
  const HUBS = 52
  const MEMBER = 'b'.repeat(64)
  const TOP_UP: LinkIntent = { type: 'rotationPolicy', group: H(5), periodDays: 7 }
  const GRANT: LinkIntent = { type: 'roleGrant', user: MEMBER, bundle: 'role-volunteer' }
  type ServedLink = { hub: string; seq: number; intent?: LinkIntent; body?: { type: string } }

  /** What the server saw, in order: `check:<hub>` per chain read, `append:<hub>:<intent type>` per link stored. */
  let events: string[]
  /** The hub whose next chain read is held until `releaseCheck`, if any. */
  let holdCheckOf: string | null
  let releaseCheck: () => void
  /** The hub whose next appended link of this type is held until `releaseAppend`, if any. */
  let holdAppendOf: { hub: string; type: string } | null
  let releaseAppend: () => void
  type Passthrough = (...args: unknown[]) => Promise<unknown>
  let readPage: Passthrough
  let append: Passthrough

  /** The intent types each hub's served chain holds, as the crate's verified state for this test. */
  const intentsOf = (links: ServedLink[]) => links.map(l => l.intent?.type ?? l.body?.type ?? '?')
  /** A background top-up: one link per hub, decided afresh from the head it signs on. */
  const heldIntents = (v: HubChainVerified) => (v.state as unknown as { intents: string[] }).intents
  const topUp: AdminJob = {
    id: 'top-up',
    applies: () => true,
    async run(hubId) { await appendIntents(hubId, SIGNER, v => (heldIntents(v).includes(TOP_UP.type) ? [] : [TOP_UP])) },
  }
  /** The user's own append in `hubId` (an invite's bundle definition, a role change). */
  const userAppend = (hubId: string) => appendIntents(hubId, SIGNER, v => (heldIntents(v).includes(GRANT.type) ? [] : [GRANT]))
  const served = (hub: string) => mocks.server.get(hub) as unknown as ServedLink[]
  const servedIntents = (hub: string) => intentsOf(served(hub))

  beforeEach(async () => {
    const api = await import('./api')
    events = []
    holdCheckOf = null
    holdAppendOf = null
    mocks.verify.mockImplementation((req: { links: ServedLink[] }) => ({
      ...verified(req.links[0].hub, req.links.length),
      state: { intents: intentsOf(req.links) },
    }))
    readPage = vi.mocked(api.getHubChainPage).getMockImplementation() as Passthrough
    vi.mocked(api.getHubChainPage).mockImplementation((async (hub: string, ...rest: unknown[]) => {
      events.push(`check:${hub}`)
      if (hub === holdCheckOf) {
        holdCheckOf = null
        await new Promise<void>(resolve => { releaseCheck = resolve })
      }
      return readPage(hub, ...rest)
    }) as never)
    append = vi.mocked(api.appendHubChainLink).getMockImplementation() as Passthrough
    vi.mocked(api.appendHubChainLink).mockImplementation((async (hub: string, l: ServedLink, ...rest: unknown[]) => {
      const type = l.intent?.type ?? '?'
      if (holdAppendOf && holdAppendOf.hub === hub && holdAppendOf.type === type) {
        holdAppendOf = null
        events.push(`append-held:${hub}:${type}`)
        await new Promise<void>(resolve => { releaseAppend = resolve })
      }
      const answer = await append(hub, l, ...rest)
      events.push(`append:${hub}:${type}`)
      return answer
    }) as never)
  })
  afterEach(async () => {
    const api = await import('./api')
    vi.mocked(api.getHubChainPage).mockImplementation(readPage as never)
    vi.mocked(api.appendHubChainLink).mockImplementation(append as never)
  })

  function joinHubs(n: number): string[] {
    return Array.from({ length: n }, () => {
      const hub = newHub()
      mocks.server.set(hub, [link(hub, 1)])
      return hub
    })
  }

  it(`with ${HUBS} joined hubs, the user's append reaches the server before the background checks another hub`, async () => {
    const hubs = joinHubs(HUBS)
    const userHub = hubs[HUBS - 1]
    // The background's first check is in flight when the user acts.
    holdCheckOf = hubs[0]
    const run = runAdminJobs(hubs, SIGNER, [topUp])
    await vi.waitFor(() => expect(events).toEqual([`check:${hubs[0]}`]))

    const user = userAppend(userHub)
    releaseCheck()
    await user

    const userAt = events.indexOf(`append:${userHub}:roleGrant`)
    expect(userAt).toBeGreaterThan(-1)
    // Before the user's append: the one background check already in flight and
    // the user's own verification of its hub — nothing for the other 50 hubs.
    expect(events.slice(0, userAt)).toEqual([`check:${hubs[0]}`, `check:${userHub}`])

    // The background is not starved: once the user's work is done, every hub is
    // checked and topped up. The user's hub too, decided on the head the user's
    // append left: after it, never in place of it.
    await run
    for (const hub of hubs.slice(0, -1)) expect(servedIntents(hub), hub).toEqual(['genesis', 'rotationPolicy'])
    expect(servedIntents(userHub)).toEqual(['genesis', 'roleGrant', 'rotationPolicy'])
  })

  it("holds at most one hub's queue: no hub's check is queued before the background is ready to run it", async () => {
    const hubs = joinHubs(HUBS)
    holdCheckOf = hubs[0]
    const run = runAdminJobs(hubs, SIGNER, [topUp])
    await vi.waitFor(() => expect(events).toEqual([`check:${hubs[0]}`]))
    // While hub 0's check is held, every other hub's queue is free: a verification
    // a page asks for in hub 37 runs at once, beside the held one.
    await loadHubChain(hubs[37])
    expect(events).toEqual([`check:${hubs[0]}`, `check:${hubs[37]}`])
    releaseCheck()
    await run
  })

  it("per-hub order: a background append in flight in hub H lands first, the user's after it, and the next background step after both", async () => {
    const hubs = joinHubs(HUBS)
    const [h, next] = hubs
    const other = hubs[HUBS - 1]
    // Every hub checked, then the top-ups, hub by hub: H's top-up is held at the server.
    holdAppendOf = { hub: h, type: 'rotationPolicy' }
    const run = runAdminJobs(hubs, SIGNER, [topUp])
    await vi.waitFor(() => expect(events).toContain(`append-held:${h}:rotationPolicy`))

    // A user append in another hub waits for nothing the background holds.
    await userAppend(other)
    expect(servedIntents(other)).toEqual(['genesis', 'roleGrant'])

    // In H it queues behind the one item in flight, and is never run beside it.
    const user = userAppend(h)
    let userDone = false
    void user.then(() => { userDone = true })
    await vi.waitFor(() => expect(events.filter(e => e === `check:${h}`)).toHaveLength(2))
    expect(userDone).toBe(false)
    releaseAppend()
    await user

    // One at a time, in queue order, each link on the head the one before left:
    // seq 2 the background's, seq 3 the user's. No lost head race, nothing reordered.
    expect(servedIntents(h)).toEqual(['genesis', 'rotationPolicy', 'roleGrant'])
    expect(served(h).map(l => l.seq)).toEqual([1, 2, 3])
    // The background's next step started only after the user's append.
    await run
    expect(events.indexOf(`append:${h}:roleGrant`)).toBeLessThan(events.indexOf(`append:${next}:rotationPolicy`))
    // The other hub's top-up was decided after the user's append there: after it, not instead of it.
    expect(servedIntents(other)).toEqual(['genesis', 'roleGrant', 'rotationPolicy'])
    expect(servedIntents(h)).toEqual(['genesis', 'rotationPolicy', 'roleGrant'])
  })

  // The yield is BOUNDED (F1 of the #4073 review): `maintain-groups` is the
  // backstop that rotates a group a departed member can still read, so no
  // amount of user work, and no slow hub, may put background maintenance off
  // indefinitely.

  /**
   * A user who never stops acting in `hub`: two appends always outstanding —
   * one running, one queued behind it — each re-queued the moment it ends, so
   * the hub's queue is never empty until `stop`.
   */
  function relentlessUser(hub: string) {
    let stopped = false
    let landed = 0
    const loop = (): Promise<void> => (stopped ? Promise.resolve() : userAppend(hub).then(() => { landed++ }).then(loop))
    const ended = Promise.all([loop(), loop()])
    return { stop: async () => { stopped = true; await ended }, landed: () => landed, stopped: () => stopped }
  }

  it(`a user who never stops acting, in other hubs and in the background's own, delays each background step by at most ${USER_WORK_YIELD.rounds} rounds: every hub is still checked and topped up`, async () => {
    const hubs = joinHubs(6)
    // Hub 1 is another hub while the background works hubs 0 and 2–5, and its
    // own hub while it works hub 1; likewise hub 4.
    const users = [relentlessUser(hubs[1]), relentlessUser(hubs[4])]
    await runAdminJobs(hubs, SIGNER, [topUp])
    // The run ended while the user was still acting: it did not wait for them to stop.
    expect(users.every(u => !u.stopped())).toBe(true)
    const landed = users.reduce((n, u) => n + u.landed(), 0)
    await Promise.all(users.map(u => u.stop()))
    for (const hub of hubs) expect(servedIntents(hub), hub).toContain('rotationPolicy')
    // The bound: each of the run's steps (a check and a top-up per hub) spans
    // at most `rounds` rounds of waiting for what is queued, one wait behind
    // what is left in its own hub, and its own run, during which the other
    // busy hub goes on — each at most a hub's two outstanding user items, per
    // busy hub. So the user's items landing during the run are at most
    // steps × (rounds + 2) × 2 × busy hubs. Unbounded, the run never ends.
    const steps = hubs.length * 2
    expect(landed).toBeGreaterThan(0)
    expect(landed).toBeLessThanOrEqual(steps * (USER_WORK_YIELD.rounds + 2) * 2 * users.length)
  })

  it(`one hub with a long item delays the background's steps in other hubs by at most ${USER_WORK_YIELD.ms}ms each, not until it ends`, async () => {
    const hubs = joinHubs(5)
    const [slow, ...rest] = hubs
    // A long item in one hub — a removal's re-key, an append the server sits on.
    holdAppendOf = { hub: slow, type: 'roleGrant' }
    const long = userAppend(slow)
    await vi.waitFor(() => expect(events).toContain(`append-held:${slow}:roleGrant`))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let done = false
      const run = runAdminJobs(rest, SIGNER, [topUp]).then(() => { done = true })
      // Each of the run's steps (a check and a top-up per hub) yields to the
      // long item for at most USER_WORK_YIELD.ms, so the run ends within
      // steps × USER_WORK_YIELD.ms of clock time while the item is still held.
      const steps = rest.length * 2
      for (let advanced = 0; !done && advanced < steps; advanced++) await vi.advanceTimersByTimeAsync(USER_WORK_YIELD.ms)
      expect(done).toBe(true)
      await run
    } finally {
      vi.useRealTimers()
    }
    for (const hub of rest) expect(servedIntents(hub), hub).toEqual(['genesis', 'rotationPolicy'])
    expect(servedIntents(slow)).toEqual(['genesis'])
    releaseAppend()
    await long
    expect(servedIntents(slow)).toEqual(['genesis', 'roleGrant'])
  })
})
