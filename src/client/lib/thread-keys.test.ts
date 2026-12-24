/**
 * Desktop thread keys (#2961, wire §2.7). The crate's decisions — verifying a
 * generation record, minting, sealing, opening — are the crate's, tested there
 * and through the thread-key vectors and conversation-thread-keys.test.ts; what
 * is under test here is which generation this module seals to, and when it
 * mints.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import type { ThreadGeneration } from '@protocol/schemas/sealed'

const USER = 'a'.repeat(64)
const SMS = '1'.repeat(32)
const ADMINS = '2'.repeat(32)
const HEAD = { seq: 4, hash: 'f'.repeat(64) }

const mocks = vi.hoisted(() => ({
  calls: [] as { op: string; request: Record<string, unknown> }[],
  generations: [] as unknown[],
  posted: [] as unknown[],
  state: null as unknown,
  lockListeners: [] as (() => void)[],
  /** Generations whose signer the crate calls no longer current, by `gen`. */
  signerLeft: new Set<number>(),
  /** The keyring refuses to mint: a reader group awaits a removal rotation. */
  rotationPending: false,
}))

vi.mock('./key-manager', () => ({
  isUnlocked: () => true,
  getPublicKeyHex: () => USER,
  onLock: (cb: () => void) => { mocks.lockListeners.push(cb); return () => {} },
  onUnlock: () => () => {},
  KeyLockedError: class KeyLockedError extends Error {},
}))
vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  v2Call: vi.fn(async (_user: string, op: string, request: Record<string, unknown>) => {
    mocks.calls.push({ op, request })
    if (op === 'mintThread' && mocks.rotationPending) throw new Error('rotation_pending: group 11… awaits rotation after a removal')
    if (op === 'mintThread') return generation(request.gen as number, true, [[SMS, 2], [ADMINS, 1]])
    if (op === 'threadSignerCurrent') return { current: !mocks.signerLeft.has((request.record as { gen: number }).gen) }
    return { gen: 1 }
  }),
}))
vi.mock('./api', () => ({
  getThreadGenerations: vi.fn(async () => ({ generations: mocks.generations })),
  postThreadGeneration: vi.fn(async (_hub: string, _id: string, body: { generation: unknown }) => {
    mocks.posted.push(body.generation)
    mocks.generations.push(body.generation)
    return { ok: true }
  }),
}))
vi.mock('./hub-chain', () => {
  class HubSealingStoppedError extends Error {
    constructor(readonly hubId: string, readonly status: { kind: string }) {
      super(`Sealing is stopped in hub ${hubId}: its authority chain is ${status.kind}`)
    }
  }
  return {
    HubSealingStoppedError,
    isServerBehindRefusal: (err: unknown) => err instanceof HubSealingStoppedError && err.status.kind === 'behind',
    loadHubChain: vi.fn(async () => ({ kind: 'verified', verified: { state: mocks.state } })),
  }
})
vi.mock('./group-keys', () => ({
  openTier: vi.fn(),
  // The tier's plaintext crosses as bytes (#3247), recorded here as the text it carries.
  // Sealing goes through the one gated seal (`group-keys.ts`), never straight to the crate.
  sealFormat2: vi.fn(async (request: Record<string, unknown>, plaintext: Uint8Array) => {
    mocks.calls.push({ op: 'sealTier', request: { ...request, plaintext: new TextDecoder().decode(plaintext) } })
    return { tier: 6, blob: 'ab', headers: [] }
  }),
}))

const tk = await import('./thread-keys')

/** A generation whose signed reader set is `readers`, by default its headers' groups, sorted (#4035). */
function generation(gen: number, signed: boolean, headers: Array<[string, number]>, readers: string[] = headers.map(([rid]) => rid).sort()): ThreadGeneration {
  return {
    record: { thread: 'conv-1', gen, format: 2, pk: '00', signer: signed ? USER : null, signerUser: signed ? USER : null, head: signed ? HEAD : null, signerUserHead: signed ? HEAD : null, readers: signed ? readers : null, sig: signed ? '0'.repeat(128) : null },
    sealed: { tier: 5, blob: '00', headers: headers.map(([rid, epoch]) => ({ tier: 5, hk: 1, rid, epoch, head: HEAD, enc: '00', ct: '00' })) },
  } as ThreadGeneration
}

const group = (group: string, subject: string, epoch: number) => ({ group, kind: 'purpose' as const, subject, epoch, format: 2, pk: '00', reason: 'create' as const, members: [] as string[] })
const STATE = { groups: [group(SMS, 'perm:conversations:claim-sms', 2), group(ADMINS, 'admin', 1)] } as unknown as HubChainState
const WAITING = { id: 'conv-1', channelType: 'sms', assignedTo: null }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.calls = []
  mocks.posted = []
  mocks.generations = []
  mocks.state = STATE
  mocks.signerLeft = new Set()
  mocks.rotationPending = false
  for (const l of mocks.lockListeners) l()
})

describe('generationIsFresh', () => {
  it('is fresh only when signed and sealed to exactly the reader rule\'s groups at their current epochs', () => {
    expect(tk.generationIsFresh(generation(2, true, [[SMS, 2], [ADMINS, 1]]), WAITING, STATE)).toBe(true)
    // Generation 1 is the server's: no client seals to it.
    expect(tk.generationIsFresh(generation(1, false, [[SMS, 2], [ADMINS, 1]]), WAITING, STATE)).toBe(false)
    // The responders rotated since: a removed member still holds epoch 1.
    expect(tk.generationIsFresh(generation(2, true, [[SMS, 1], [ADMINS, 1]]), WAITING, STATE)).toBe(false)
    // After a claim the readers are the assignee's user group and admins.
    expect(tk.generationIsFresh(generation(2, true, [[SMS, 2], [ADMINS, 1]]), { ...WAITING, assignedTo: USER }, STATE)).toBe(false)
  })

  it('compares the SIGNED reader set with the rule, not the served headers (#4035)', () => {
    // Headers that match the rule over a signed set that does not: the set is what was signed.
    expect(tk.generationIsFresh(generation(2, true, [[SMS, 2], [ADMINS, 1]], [ADMINS]), WAITING, STATE)).toBe(false)
    expect(tk.generationIsFresh(generation(2, true, [[SMS, 2], [ADMINS, 1]], [ADMINS, SMS, 'ff'.repeat(16)].sort()), WAITING, STATE)).toBe(false)
  })
})

describe('freshGeneration', () => {
  it('opening a thread mints generation 2 over the server\'s generation 1, and not again once it is fresh', async () => {
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]])]
    expect((await tk.freshGeneration('hub-1', WAITING)).gen).toBe(2)
    expect((await tk.freshGeneration('hub-1', WAITING)).gen).toBe(2)
    expect(mocks.posted).toHaveLength(1)
  })

  it('a reader-fresh generation another device minted is opened, but never sealed to: this device mints its own', async () => {
    // Served headers are metadata a server could rewrite; only a reader set this
    // device chose is one it may seal to.
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]]), generation(2, true, [[SMS, 2], [ADMINS, 1]])]
    expect((await tk.freshGeneration('hub-1', WAITING)).gen).toBe(2)
    expect(mocks.posted).toHaveLength(0)

    await tk.sealThreadMessage('hub-1', WAITING, 'msg-1', 'hello')
    const seal = mocks.calls.find(c => c.op === 'sealTier')!
    expect((seal.request.threads as Array<{ gen: number }>)[0]!.gen).toBe(3)
    // The text is the byte argument, never hex inside the request (#3247).
    expect(seal.request.plaintext).toBe('hello')
    expect(seal.request).not.toHaveProperty('plaintextHex')
    expect(mocks.posted).toHaveLength(1)

    // Its own generation, still fresh, is reused.
    await tk.sealThreadMessage('hub-1', WAITING, 'msg-2', 'again')
    expect(mocks.posted).toHaveLength(1)
  })

  it('forgets what it minted when the key locks', async () => {
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]])]
    await tk.sealThreadMessage('hub-1', WAITING, 'msg-1', 'hello')
    for (const l of mocks.lockListeners) l()
    await tk.sealThreadMessage('hub-1', WAITING, 'msg-2', 'after unlock')
    expect(mocks.posted.map(g => (g as ThreadGeneration).record.gen)).toEqual([2, 3])
  })

  it('runs one thread\'s key work one run at a time, and threadKeySettled waits for it', async () => {
    // A run begun for the waiting readers must land before a claim changes them:
    // the server would refuse it as a reader set its rule no longer names.
    const api = await import('./api')
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    vi.mocked(api.postThreadGeneration).mockImplementationOnce(async (_hub, _id, body) => {
      await held
      mocks.posted.push(body.generation)
      mocks.generations.push(body.generation)
      return { ok: true }
    })
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]])]
    const first = tk.freshGeneration('hub-1', WAITING)
    const second = tk.freshGeneration('hub-1', WAITING)
    let settled = false
    const waiting = tk.threadKeySettled('hub-1', 'conv-1').then(() => { settled = true })
    await vi.waitFor(() => expect(mocks.calls.some(c => c.op === 'mintThread')).toBe(true))
    expect(settled).toBe(false)
    // The second run has not started: it would have read the thread again.
    expect(vi.mocked(api.getThreadGenerations)).toHaveBeenCalledTimes(1)
    release()
    expect((await first).gen).toBe(2)
    // The second run starts from what the first stored, and finds it fresh.
    expect((await second).gen).toBe(2)
    await waiting
    expect(settled).toBe(true)
    expect(mocks.posted).toHaveLength(1)
  })

  it('a generation whose signer left is stale, as the server calls it: this device mints the next and seals to that (#3247)', async () => {
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]]), generation(2, true, [[SMS, 2], [ADMINS, 1]])]
    expect((await tk.freshGeneration('hub-1', WAITING)).gen).toBe(2)
    expect(mocks.posted).toHaveLength(0)

    // Generation 2's signing device is removed, or its signer's role revoked.
    mocks.signerLeft.add(2)
    expect((await tk.freshGeneration('hub-1', WAITING)).gen).toBe(3)
    expect(mocks.posted).toHaveLength(1)
    // This device's own generation: a signer that leaves stales it too.
    mocks.signerLeft.add(3)
    await tk.sealThreadMessage('hub-1', WAITING, 'msg-1', 'hello')
    const seal = mocks.calls.filter(c => c.op === 'sealTier').at(-1)!
    expect((seal.request.threads as Array<{ gen: number }>)[0]!.gen).toBe(4)
    expect(mocks.calls.filter(c => c.op === 'threadSignerCurrent').map(c => (c.request.record as { gen: number }).gen)).toEqual([2, 2, 3])
  })

  it('mints for the assignee and admins once the thread is claimed', async () => {
    mocks.state = { groups: [...(STATE.groups), { ...group('3'.repeat(32), USER, 1), kind: 'user' as const }] } as unknown as HubChainState
    mocks.generations = [generation(2, true, [[SMS, 2], [ADMINS, 1]])]
    await tk.freshGeneration('hub-1', { ...WAITING, assignedTo: USER })
    const mint = mocks.calls.find(c => c.op === 'mintThread')!
    expect(mint.request.readers).toEqual([{ kind: 'user', subject: USER }, { kind: 'purpose', subject: 'admin' }])
  })
})

describe('sealReply while a reader group awaits a removal rotation (#3247)', () => {
  // The keyring refuses every seal and mint for a pending group. A reply the
  // carrier transmits in clear is not refused for that: the server seals it.
  it('on a carrier channel, a keyring refusal leaves the reply to the server to seal', async () => {
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]])]
    mocks.rotationPending = true
    expect(await tk.sealReply('hub-1', WAITING, 'msg-1', 'hello')).toBeNull()
    expect(mocks.calls.some(c => c.op === 'sealTier')).toBe(false)
    expect(mocks.posted).toHaveLength(0)
  })

  it('on a thread no carrier transmits, the refusal stands', async () => {
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]])]
    mocks.rotationPending = true
    await expect(tk.sealReply('hub-1', { ...WAITING, channelType: 'web' }, 'msg-1', 'hello')).rejects.toThrow(/^rotation_pending:/)
  })

  it('any other failure is not a reason to hand the server the reply', async () => {
    mocks.state = null
    const hubChain = await import('./hub-chain')
    vi.mocked(hubChain.loadHubChain).mockResolvedValueOnce({ kind: 'fork' } as never)
    await expect(tk.sealReply('hub-1', WAITING, 'msg-1', 'hello')).rejects.toThrow(/Sealing is stopped in hub hub-1/)
  })

  it('on a carrier channel, a server behind this device after a restore leaves the reply to the server to seal (#3729)', async () => {
    mocks.state = null
    const hubChain = await import('./hub-chain')
    vi.mocked(hubChain.loadHubChain).mockResolvedValueOnce({ kind: 'behind' } as never)
    expect(await tk.sealReply('hub-1', WAITING, 'msg-1', 'hello')).toBeNull()
    expect(mocks.calls.some(c => c.op === 'sealTier')).toBe(false)
    expect(mocks.posted).toHaveLength(0)
  })

  it('on a thread no carrier transmits, a behind server still refuses the reply', async () => {
    mocks.state = null
    const hubChain = await import('./hub-chain')
    vi.mocked(hubChain.loadHubChain).mockResolvedValueOnce({ kind: 'behind' } as never)
    await expect(tk.sealReply('hub-1', { ...WAITING, channelType: 'web' }, 'msg-1', 'hello')).rejects.toThrow(/Sealing is stopped/)
  })

  it('with no refusal, the reply is sealed by this device', async () => {
    mocks.generations = [generation(1, false, [[SMS, 2], [ADMINS, 1]])]
    expect(await tk.sealReply('hub-1', WAITING, 'msg-1', 'hello')).toEqual({ tier: 6, blob: 'ab', headers: [] })
  })
})
