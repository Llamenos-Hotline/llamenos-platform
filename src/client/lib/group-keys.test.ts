/**
 * The desktop's format-2 keyring steps (#2961). The crate's decisions (which
 * epochs this signer may grant, the four grant checks, the re-wrap itself) are
 * the crate's and are tested there and through the v2 vectors; what is under
 * test here is what this module does with the crate's answers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import type { GroupGrant, SealedHeader } from '@protocol/schemas/sealed'
import { CATALOG_VERSION, hubPurposeGroups } from '@shared/permissions'
import { ApiError } from './api/client'

const USER = 'a'.repeat(64)
const GROUP = 'b'.repeat(32)
const HEAD = { seq: 4, hash: 'f'.repeat(64) }

const mocks = vi.hoisted(() => ({
  unlocked: true,
  calls: [] as { op: string; request: Record<string, unknown> }[],
  answers: {} as Record<string, unknown>,
  posted: [] as unknown[][],
  rewraps: [] as unknown[],
  replaced: true,
  stale: [] as unknown[],
  /** When set, answers each `header-work` page by its cursor instead of `stale`. */
  headerWork: null as null | ((body: { cursor?: string }) => unknown),
  lockListeners: [] as (() => void)[],
  unlockListeners: [] as (() => void)[],
  /** The secure store's erasure-revoke notices, by admin, then hub. */
  erasureStore: new Map<string, Record<string, string[]>>(),
  /** The durable grant outbox, per hub (the secure store, stood in for). */
  outbox: new Map<string, GroupGrant[]>(),
  myGrants: [] as GroupGrant[],
  index: [{ group: 'b'.repeat(32), epoch: 1, rkeyId: 'c'.repeat(64) }] as { group: string; epoch: number; rkeyId: string }[],
  postFails: null as Error | null,
  openResults: [] as (Uint8Array | Error)[],
  chainLoads: 0,
  chainHead: 4,
}))

vi.mock('./key-manager', () => ({
  isUnlocked: () => mocks.unlocked,
  getPublicKeyHex: () => USER,
  onLock: (cb: () => void) => { mocks.lockListeners.push(cb); return () => {} },
  onUnlock: (cb: () => void) => { mocks.unlockListeners.push(cb); return () => {} },
  KeyLockedError: class KeyLockedError extends Error {},
}))
vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  v2Call: vi.fn(async (_user: string, op: string, request: Record<string, unknown>) => {
    mocks.calls.push({ op, request })
    const a = mocks.answers[op]
    if (a instanceof Error) throw a
    return typeof a === 'function' ? (a as (r: unknown) => unknown)(request) : a
  }),
  v2OpenTier: vi.fn(async () => {
    const next = mocks.openResults.shift() ?? new Uint8Array()
    if (next instanceof Error) throw next
    return next
  }),
  getGrantOutbox: vi.fn(async (hub: string) => mocks.outbox.get(hub) ?? []),
  updateGrantOutbox: vi.fn(async (hub: string, change: (prev: GroupGrant[]) => GroupGrant[]) => {
    const next = change(mocks.outbox.get(hub) ?? [])
    mocks.outbox.set(hub, next)
    return next
  }),
  getErasureNotices: vi.fn(async (by: string) => mocks.erasureStore.get(by) ?? {}),
  updateErasureNotices: vi.fn(async (by: string, change: (prev: Record<string, string[]>) => Record<string, string[]>) => {
    const next = change(mocks.erasureStore.get(by) ?? {})
    mocks.erasureStore.set(by, next)
    return next
  }),
}))
vi.mock('./hub-chain', () => ({
  rejectionCode: (err: unknown) => /^([a-z_]+):/.exec(err instanceof Error ? err.message : String(err))?.[1],
  loadHubChain: vi.fn(async () => {
    mocks.chainLoads++
    return { kind: 'verified', verified: { state: { head: { seq: mocks.chainHead, hash: 'f'.repeat(64) } } } }
  }),
}))
vi.mock('./api', () => ({
  getMyGrants: vi.fn(async () => ({ grants: mocks.myGrants })),
  getGrantIndex: vi.fn(async () => ({ existing: mocks.index })),
  postGrants: vi.fn(async (_hub: string, body: { grants: unknown[] }) => {
    if (mocks.postFails) throw mocks.postFails
    mocks.posted.push(body.grants)
    return { stored: body.grants.length }
  }),
  postHeaderWork: vi.fn(async (_hub: string, body: { cursor?: string }) => (mocks.headerWork ? mocks.headerWork(body) : { items: mocks.stale, cursor: null, deleted: 0, waiting: 0, lapsed: 0 })),
  postRewrap: vi.fn(async (_hub: string, body: unknown) => { mocks.rewraps.push(body); return { replaced: mocks.replaced } }),
}))

const gk = await import('./group-keys')
/** The groups of a hub whose chain is at the newest catalogue, which {@link state} is. */
const PURPOSE_GROUPS = hubPurposeGroups(CATALOG_VERSION)

function header(over: Partial<SealedHeader> = {}): SealedHeader {
  return { tier: 4, hk: 1, rid: GROUP, epoch: 1, head: HEAD, enc: '0'.repeat(2240), ct: '0'.repeat(96), ...over }
}

function state(over: Partial<HubChainState> = {}): HubChainState {
  return { catalogVersion: CATALOG_VERSION, groups: [], rotations: [], members: [], bundles: [], ...over } as unknown as HubChainState
}

const purpose = (subject: string, group = GROUP) => ({ group, kind: 'purpose' as const, subject, epoch: 1, format: 2, pk: '00', reason: 'create' as const, members: [] as string[] })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.unlocked = true
  mocks.calls = []
  mocks.answers = {}
  mocks.posted = []
  mocks.rewraps = []
  mocks.replaced = true
  mocks.stale = []
  mocks.headerWork = null
  mocks.outbox = new Map()
  mocks.myGrants = []
  mocks.index = [{ group: GROUP, epoch: 1, rkeyId: 'c'.repeat(64) }]
  mocks.postFails = null
  mocks.openResults = []
  mocks.chainLoads = 0
  mocks.chainHead = 4
})

describe('nextGroupEpochLink', () => {
  it('creates the first missing reader-purpose group before anything else', async () => {
    mocks.answers.rotateGroup = { seq: 5 }
    const all = PURPOSE_GROUPS.map(g => g.subject)
    const have = state({ groups: all.slice(1).map((s, i) => purpose(s, String(i).repeat(32))) })
    expect(await gk.nextGroupEpochLink('hub-1', have, HEAD)).toEqual({ seq: 5 })
    expect(mocks.calls).toEqual([{ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { kind: 'purpose', subject: all[0] }, reason: 'create' } }])
  })

  // #3949: the crate refuses a group for a purpose the chain has not adopted, and
  // the job signs the first missing one. Asked for `shift-availability`, a hub at
  // version 1 would never get `shift-overrides` or a responders group.
  it('at catalogue 1, skips the purposes a later version introduced and creates the rest', async () => {
    mocks.answers.rotateGroup = { seq: 5 }
    const v1 = hubPurposeGroups(1).map(g => g.subject)
    expect(PURPOSE_GROUPS.map(g => g.subject).filter(s => !v1.includes(s))).toEqual(['members', 'shift-availability'])
    for (const catalogVersion of [undefined, 1]) {
      mocks.calls = []
      const have = state({ catalogVersion, groups: ['admin', 'call-history', 'members'].map((s, i) => purpose(s, String(i).repeat(32))) })
      await gk.nextGroupEpochLink('hub-1', have, HEAD)
      expect(mocks.calls.map(c => (c.request as { target: unknown }).target)).toEqual([{ kind: 'purpose', subject: 'shift-overrides' }])
    }
    // Once the chain adopts version 2, the same hub gets the new group.
    mocks.calls = []
    await gk.nextGroupEpochLink('hub-1', state({ catalogVersion: 2, groups: v1.map((s, i) => purpose(s, String(i).repeat(32))) }), HEAD)
    expect(mocks.calls.map(c => (c.request as { target: unknown }).target)).toEqual([{ kind: 'purpose', subject: 'shift-availability' }])
  })

  it("creates every channel's responders group once the reader purposes exist (#2961 §2.7)", async () => {
    mocks.answers.rotateGroup = { seq: 6 }
    const have = state({ groups: PURPOSE_GROUPS.map(g => g.subject).filter(s => !s.startsWith('perm:')).map((s, i) => purpose(s, String(i).repeat(32))) })
    expect(await gk.nextGroupEpochLink('hub-1', have, HEAD)).toEqual({ seq: 6 })
    expect(mocks.calls).toEqual([{ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { kind: 'purpose', subject: 'perm:conversations:claim-sms' }, reason: 'create' } }])
    expect(PURPOSE_GROUPS.filter(g => g.subject.startsWith('perm:')).map(g => g.subject)).toEqual([
      'perm:conversations:claim-sms',
      'perm:conversations:claim-whatsapp',
      'perm:conversations:claim-signal',
      'perm:conversations:claim-rcs',
      'perm:conversations:claim-web',
    ])
  })

  it('rotates a group a departed member still reads, with reason removal', async () => {
    const due = { group: GROUP, kind: 'purpose', subject: 'admin', epoch: 1, departed: ['e'.repeat(64)], firstMembers: [], reason: 'removal' as const }
    // A user group is its subject's to sign: listed for the admin to see, never rotated here.
    const theirs = { group: '9'.repeat(32), kind: 'user', subject: 'd'.repeat(64), epoch: 1, departed: [''], firstMembers: [], reason: 'removal' as const }
    mocks.answers.rotationPending = { pending: [theirs, due] }
    mocks.answers.rotateGroup = { seq: 9 }
    const have = state({ groups: PURPOSE_GROUPS.map((g, i) => purpose(g.subject, i === 0 ? GROUP : String(i).repeat(32))) })
    expect(await gk.nextGroupEpochLink('hub-1', have, HEAD)).toEqual({ seq: 9 })
    expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { group: GROUP }, reason: 'removal' } })
    expect(gk.groupKeysPendingWork('hub-1')?.rotationPending).toEqual([theirs, due])
  })

  it('signs the reason the crate derived: a first member is first_member, never removal (#3725)', async () => {
    const joined = { group: GROUP, kind: 'purpose', subject: 'admin', epoch: 1, departed: [], firstMembers: ['e'.repeat(64)], reason: 'first_member' as const }
    mocks.answers.rotationPending = { pending: [joined] }
    mocks.answers.rotateGroup = { seq: 9 }
    const have = state({ groups: PURPOSE_GROUPS.map((g, i) => purpose(g.subject, i === 0 ? GROUP : String(i).repeat(32))) })
    expect(await gk.nextGroupEpochLink('hub-1', have, HEAD)).toEqual({ seq: 9 })
    expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { group: GROUP }, reason: 'first_member' } })
  })

  it('judges the pending list against the server\'s grant index, and rotates an unheld epoch with reason restore (#3729)', async () => {
    const unheld = { group: GROUP, kind: 'purpose', subject: 'admin', epoch: 2, departed: [], firstMembers: [], reason: 'restore' as const }
    mocks.answers.rotationPending = { pending: [unheld] }
    mocks.answers.rotateGroup = { seq: 9 }
    const have = state({ groups: PURPOSE_GROUPS.map((g, i) => purpose(g.subject, i === 0 ? GROUP : String(i).repeat(32))) })
    expect(await gk.nextGroupEpochLink('hub-1', have, HEAD)).toEqual({ seq: 9 })
    // The crate is handed the index it judges "unheld" from; the client decides nothing.
    expect(mocks.calls.find(c => c.op === 'rotationPending')?.request).toEqual({ hub: 'hub-1', existing: mocks.index })
    expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { group: GROUP }, reason: 'restore' } })
  })

  it('answers null once every group exists and none is pending rotation', async () => {
    mocks.answers.rotationPending = { pending: [] }
    const have = state({ groups: PURPOSE_GROUPS.map((g, i) => purpose(g.subject, String(i).repeat(32))) })
    expect(await gk.nextGroupEpochLink('hub-1', have, HEAD)).toBeNull()
    expect(mocks.calls.map(c => c.op)).toEqual(['rotationPending'])
  })

  it('refuses while the key is locked', async () => {
    mocks.unlocked = false
    await expect(gk.nextGroupEpochLink('hub-1', state(), HEAD)).rejects.toThrow()
    expect(mocks.calls).toEqual([])
  })
})

describe('scheduledRotationDue (decision 4)', () => {
  const DAY = 24 * 60 * 60 * 1000
  const clock = () => {
    const seen = new Map<string, string>()
    return { seen, getItem: (k: string) => seen.get(k) ?? null, setItem: (k: string, v: string) => { seen.set(k, v) } }
  }
  const weekly = state({ groups: [purpose('admin')], rotations: [{ group: GROUP, periodDays: 7 }] })

  it('starts the clock the first time this device sees an epoch, and rotates nothing yet', () => {
    const c = clock()
    expect(gk.scheduledRotationDue('hub-1', weekly, 1_000, c)).toBeNull()
    expect([...c.seen.values()]).toEqual(['1000'])
  })

  it('is due once the declared period has passed on this device', () => {
    const c = clock()
    gk.scheduledRotationDue('hub-1', weekly, 1_000, c)
    expect(gk.scheduledRotationDue('hub-1', weekly, 1_000 + 7 * DAY - 1, c)).toBeNull()
    expect(gk.scheduledRotationDue('hub-1', weekly, 1_000 + 7 * DAY, c)).toBe(GROUP)
  })

  it('measures a new epoch from when it is first seen, not from the epoch it replaced', () => {
    const c = clock()
    gk.scheduledRotationDue('hub-1', weekly, 1_000, c)
    const rotated = state({ groups: [{ ...purpose('admin'), epoch: 2 }], rotations: [{ group: GROUP, periodDays: 7 }] })
    expect(gk.scheduledRotationDue('hub-1', rotated, 1_000 + 8 * DAY, c)).toBeNull()
  })

  it('never schedules a group with no policy, or a user group', () => {
    const c = clock()
    const none = state({ groups: [purpose('admin')], rotations: [] })
    expect(gk.scheduledRotationDue('hub-1', none, 1_000, c)).toBeNull()
    const user = state({ groups: [{ ...purpose('x'), kind: 'user' as const }], rotations: [{ group: GROUP, periodDays: 7 }] })
    gk.scheduledRotationDue('hub-1', user, 1_000, c)
    expect(gk.scheduledRotationDue('hub-1', user, 1_000 + 30 * DAY, c)).toBeNull()
  })

  it('makes nextGroupEpochLink rotate with reason schedule once nothing else is pending', async () => {
    mocks.answers.rotationPending = { pending: [] }
    mocks.answers.rotateGroup = { seq: 12 }
    const have = state({
      groups: PURPOSE_GROUPS.map((g, i) => purpose(g.subject, i === 0 ? GROUP : String(i).repeat(32))),
      rotations: [{ group: GROUP, periodDays: 7 }],
    })
    const key = `${gk.EPOCH_FIRST_SEEN_KEY}:hub-sched:${GROUP}:1`
    localStorage.setItem(key, String(Date.now() - 8 * DAY))
    try {
      expect(await gk.nextGroupEpochLink('hub-sched', have, HEAD)).toEqual({ seq: 12 })
      expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-sched', signerUserHead: HEAD, target: { group: GROUP }, reason: 'schedule' } })
    } finally {
      localStorage.removeItem(key)
    }
  })
})

describe('nextOwnUserGroupLink', () => {
  it("creates this user's own user group, signed by its own device", async () => {
    mocks.answers.rotateGroup = { seq: 2 }
    expect(await gk.nextOwnUserGroupLink('hub-1', state(), HEAD)).toEqual({ seq: 2 })
    expect(mocks.calls[0]?.request.target).toEqual({ kind: 'user', subject: USER })
  })

  it('signs nothing once it exists and is not due a rotation', async () => {
    const have = state({ groups: [{ ...purpose(USER), kind: 'user' }] })
    // Another member's user group being due is not this device's to sign.
    mocks.answers.rotationPending = { pending: [{ group: '9'.repeat(32), kind: 'user', subject: 'd'.repeat(64), epoch: 1, departed: [''], firstMembers: [], reason: 'removal' as const }] }
    expect(await gk.nextOwnUserGroupLink('hub-1', have, HEAD)).toBeNull()
    expect(mocks.calls.map(c => c.op)).toEqual(['rotationPending'])
  })

  it('rotates it, with reason removal, when the crate says it is due', async () => {
    const have = state({ groups: [{ ...purpose(USER), kind: 'user' }] })
    mocks.answers.rotationPending = { pending: [{ group: GROUP, kind: 'user', subject: USER, epoch: 1, departed: [''], firstMembers: [], reason: 'removal' as const }] }
    mocks.answers.rotateGroup = { seq: 7 }
    expect(await gk.nextOwnUserGroupLink('hub-1', have, HEAD)).toEqual({ seq: 7 })
    expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { group: GROUP }, reason: 'removal' } })
  })

  it('rotates it with reason restore when the grant index leaves its epoch unheld (#3729 rule 9)', async () => {
    const have = state({ groups: [{ ...purpose(USER), kind: 'user' }] })
    mocks.answers.rotationPending = { pending: [{ group: GROUP, kind: 'user', subject: USER, epoch: 3, departed: [], firstMembers: [], reason: 'restore' as const }] }
    mocks.answers.rotateGroup = { seq: 7 }
    expect(await gk.nextOwnUserGroupLink('hub-1', have, HEAD)).toEqual({ seq: 7 })
    expect(mocks.calls.find(c => c.op === 'rotationPending')?.request).toEqual({ hub: 'hub-1', existing: mocks.index })
    expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: HEAD, target: { group: GROUP }, reason: 'restore' } })
  })

  it('rotates it with reason device once one of this user\'s devices is removed, pinning the post-removal head (#3605)', async () => {
    const have = state({ groups: [{ ...purpose(USER), kind: 'user' }] })
    const afterRemoval = { seq: HEAD.seq + 1, hash: 'e'.repeat(64) }
    mocks.answers.rotationPending = { pending: [{ group: GROUP, kind: 'user', subject: USER, epoch: 1, departed: [USER], device: true, firstMembers: [], reason: 'device' as const }] }
    mocks.answers.rotateGroup = { seq: 8 }
    expect(await gk.nextOwnUserGroupLink('hub-1', have, afterRemoval)).toEqual({ seq: 8 })
    expect(mocks.calls.at(-1)).toEqual({ op: 'rotateGroup', request: { hub: 'hub-1', signerUserHead: afterRemoval, target: { group: GROUP }, reason: 'device' } })
  })
})

describe('missingRotationPolicies (decision 4)', () => {
  it('declares a weekly rotation for admin and members only, once', () => {
    const admin = purpose('admin', '1'.repeat(32))
    const members = purpose('members', '2'.repeat(32))
    const history = purpose('call-history', '3'.repeat(32))
    expect(gk.missingRotationPolicies(state({ groups: [admin, members, history] }))).toEqual([
      { type: 'rotationPolicy', group: admin.group, periodDays: 7 },
      { type: 'rotationPolicy', group: members.group, periodDays: 7 },
    ])
    expect(gk.missingRotationPolicies(state({ groups: [admin, members], rotations: [{ group: admin.group, periodDays: 30 }] }))).toEqual([
      { type: 'rotationPolicy', group: members.group, periodDays: 7 },
    ])
  })
})

describe('grantPendingEpochs', () => {
  it('hands the existing index to the crate and uploads its grants in batches the route accepts', async () => {
    const grants = Array.from({ length: 1001 }, (_, i) => ({ epoch: i }) as unknown as GroupGrant)
    mocks.answers.pendingGrants = { grants, unreachable: [] }
    expect(await gk.grantPendingEpochs('hub-1')).toBe(1001)
    expect(mocks.calls[0]?.request).toEqual({ hub: 'hub-1', existing: [{ group: GROUP, epoch: 1, rkeyId: 'c'.repeat(64) }] })
    expect(mocks.posted.map(b => b.length)).toEqual([500, 500, 1])
  })

  it('keeps everything it could not grant for the admin view, never drops it (#1105)', async () => {
    const unreachable = [
      { group: GROUP, epoch: 1, user: 'e'.repeat(64), reason: 'no_device_key' },
      { group: GROUP, epoch: 1, user: '', reason: 'escrow_rotated' },
    ]
    mocks.answers.pendingGrants = { grants: [], unreachable }
    expect(await gk.grantPendingEpochs('hub-2')).toBe(0)
    expect(mocks.posted).toEqual([])
    expect(gk.groupKeysPendingWork('hub-2')?.unreachable).toEqual(unreachable)
  })
})

describe('opening at a writer head ahead of the verified chain', () => {
  const doc = { hub: 'hub-1', typeRef: 'tag', doc: 'tag-1', schemaVersion: 1 }

  it('fetches and verifies through the head, then retries the same open', async () => {
    mocks.chainHead = 8
    mocks.openResults = [new Error('head_ahead: fetch forward'), new TextEncoder().encode('opened')]
    const sealed = { format: 2, blob: '00', headers: [header({ head: { seq: 8, hash: 'e'.repeat(64) } })] }
    expect(new TextDecoder().decode(await gk.openTier(doc, 'hub', sealed))).toBe('opened')
    expect(mocks.chainLoads).toBe(1)
    const { v2OpenTier } = await import('./platform')
    expect(vi.mocked(v2OpenTier)).toHaveBeenCalledTimes(2)
  })

  it('keeps refusing when the verified fetch does not reach the future head', async () => {
    mocks.chainHead = 7
    mocks.openResults = [new Error('head_ahead: fetch forward'), new TextEncoder().encode('must not open')]
    const sealed = { format: 2, blob: '00', headers: [header({ head: { seq: 8, hash: 'e'.repeat(64) } })] }
    await expect(gk.openTier(doc, 'hub', sealed)).rejects.toThrow(/^head_ahead:/)
    expect(mocks.chainLoads).toBe(1)
    const { v2OpenTier } = await import('./platform')
    expect(vi.mocked(v2OpenTier)).toHaveBeenCalledTimes(1)
  })
})

describe('rewrapStaleHeaders (A4, #3716)', () => {
  const commit = 'ab'.repeat(32)
  const doc = { hub: 'hub-1', typeRef: 'tag', doc: 'tag-1', schemaVersion: 1 }
  const item = (h: SealedHeader, d = doc, headers: SealedHeader[] = [h]) => ({ source: 'document' as const, kind: 'rewrap' as const, doc: d, tier: h.tier, commit, header: h, headers, to: { group: h.rid } })

  it("re-wraps each group header to its group's current epoch, opened through that header alone, compare-and-set on the old one", async () => {
    const old = header({ epoch: 1 })
    const other = header({ rid: 'c'.repeat(32), epoch: 3 })
    const moved = header({ epoch: 2 })
    mocks.stale = [item(old, doc, [old, other])]
    mocks.answers.rewrap = moved
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    // No other header of the tier is offered to open through (#4034 review F1).
    expect(mocks.calls[0]).toEqual({ op: 'rewrap', request: { format: 2, doc, tier: 'hub', commit, header: old, to: { group: GROUP } } })
    expect(mocks.rewraps).toEqual([{ source: 'document', doc, from: { tier: 4, hk: 1, rid: GROUP, epoch: 1 }, to: moved }])
  })

  it('counts, and walks past, a header this device holds no secret for, and one that lost the race', async () => {
    mocks.stale = [item(header()), item(header(), { ...doc, doc: 'tag-2' })]
    let n = 0
    mocks.answers.rewrap = () => {
      if (n++ === 0) throw new Error('no_held_epoch: no secret')
      return header({ epoch: 2 })
    }
    mocks.replaced = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 0, pending: 2, lapsed: 0 })
    expect(warn).toHaveBeenCalledOnce()
    expect(gk.groupKeysPendingWork('hub-1')?.rewrapPending).toBe(2)
    warn.mockRestore()
  })

  it('adds a missing declared reader through the tier\'s headers, posting it with no `from`', async () => {
    const held = header({ rid: 'c'.repeat(32), tier: 6 })
    const added = header({ tier: 6, epoch: 2 })
    const mdoc = { ...doc, typeRef: 'message', thread: 'conv-1' }
    mocks.stale = [{ source: 'message', kind: 'add', doc: mdoc, tier: 6, commit, headers: [held], to: { group: GROUP } }]
    mocks.answers.addReader = added
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.calls[0]).toEqual({ op: 'addReader', request: { format: 2, doc: mdoc, tier: 'message', commit, headers: [held], to: { group: GROUP } } })
    expect(mocks.rewraps).toEqual([{ source: 'message', doc: mdoc, from: null, to: added }])
  })

  it('re-wraps a stale header through another one, handing the crate the generation to prove the target from, and posts `via` (#3716 ruling 2, #4035)', async () => {
    const opener = header({ rid: 'c'.repeat(32), tier: 5, epoch: 3 })
    const stale = header({ tier: 5, epoch: 1 })
    const moved = header({ tier: 5, epoch: 2 })
    const gdoc = { hub: 'hub-1', typeRef: 'thread-key', doc: 'conv-1', schemaVersion: 2 }
    const generation = { record: { thread: 'conv-1', gen: 2, format: 2, pk: 'ab'.repeat(32), signer: 'cd'.repeat(32), signerUser: 'ef'.repeat(32), head: { seq: 3, hash: '01'.repeat(32) }, signerUserHead: { seq: 1, hash: '02'.repeat(32) }, readers: [GROUP, 'c'.repeat(32)], sig: '03'.repeat(64) }, sealed: { tier: 5, blob: 'aa', headers: [opener, stale] } }
    mocks.stale = [{ source: 'generation', kind: 'rewrap', doc: gdoc, tier: 5, commit, header: stale, via: opener, headers: [opener, stale], to: { group: GROUP }, generation }]
    mocks.answers.rewrap = moved
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.calls[0]).toEqual({ op: 'rewrap', request: { format: 2, doc: gdoc, tier: 'thread-key', commit, header: stale, to: { group: GROUP }, via: opener, generation } })
    expect(mocks.rewraps).toEqual([{ source: 'generation', doc: gdoc, from: { tier: 5, hk: 1, rid: GROUP, epoch: 1 }, via: { tier: 5, hk: 1, rid: 'c'.repeat(32), epoch: 3 }, to: moved }])
  })

  it('adds a group the generation proves a reader, handing the crate the generation (#3716 ruling 4, #4035)', async () => {
    const held = header({ rid: 'c'.repeat(32), tier: 5 })
    const added = header({ tier: 5, epoch: 2 })
    const gdoc = { hub: 'hub-1', typeRef: 'thread-key', doc: 'conv-1', schemaVersion: 2 }
    const generation = { record: { thread: 'conv-1', gen: 2, format: 2, pk: 'ab'.repeat(32), signer: null, signerUser: null, head: null, signerUserHead: null, readers: null, sig: null }, sealed: { tier: 5, blob: 'aa', headers: [held] } }
    mocks.stale = [{ source: 'generation', kind: 'add', doc: gdoc, tier: 5, commit, headers: [held], to: { group: GROUP }, generation }]
    mocks.answers.addReader = added
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.calls[0]).toEqual({ op: 'addReader', request: { format: 2, doc: gdoc, tier: 'thread-key', commit, headers: [held], to: { group: GROUP }, generation } })
    expect(mocks.rewraps).toEqual([{ source: 'generation', doc: gdoc, from: null, to: added }])
  })

  it('reports lapsed headers apart from re-wrap pending, which clears (#4035)', async () => {
    mocks.headerWork = () => ({ items: [], cursor: null, deleted: 0, waiting: 0, lapsed: 4 })
    expect(await gk.rewrapStaleHeaders('hub-lp')).toEqual({ replaced: 0, pending: 0, lapsed: 4 })
    expect(gk.groupKeysPendingWork('hub-lp')?.rewrapPending).toBe(0)
    expect(gk.groupKeysPendingWork('hub-lp')?.rewrapLapsed).toBe(4)
  })

  it("writes a role manager's admin header in place of a provisional one, posting that one as `from`", async () => {
    const held = header({ rid: 'c'.repeat(32), tier: 6 })
    const provisional = header({ tier: 6, epoch: 2, ct: 'ab'.repeat(48) })
    const added = header({ tier: 6, epoch: 2 })
    const mdoc = { ...doc, typeRef: 'message', thread: 'conv-1' }
    mocks.stale = [{ source: 'message', kind: 'add', doc: mdoc, tier: 6, commit, headers: [held], replaces: provisional, to: { group: GROUP } }]
    mocks.answers.addReader = added
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.calls[0]).toEqual({ op: 'addReader', request: { format: 2, doc: mdoc, tier: 'message', commit, headers: [held], to: { group: GROUP } } })
    expect(mocks.rewraps).toEqual([{ source: 'message', doc: mdoc, from: { tier: 6, hk: 1, rid: GROUP, epoch: 2 }, to: added }])
  })

  it('stops at a rate limit and resumes at the same cursor next run, so the tail of a long pass is reached (#4034 review F2)', async () => {
    const asked: Array<string | undefined> = []
    let limited = true
    mocks.headerWork = ({ cursor }) => {
      asked.push(cursor)
      if (cursor === undefined) return { items: [], cursor: 't:page-2', deleted: 0, waiting: 0, lapsed: 0 }
      if (limited) throw new ApiError(429, '{"code":"rate_limited"}')
      return { items: [], cursor: null, deleted: 0, waiting: 0, lapsed: 0 }
    }
    expect(await gk.rewrapStaleHeaders('hub-rl')).toEqual({ replaced: 0, pending: 1, lapsed: 0 })
    expect(gk.groupKeysPendingWork('hub-rl')?.rewrapPending).toBe(1)
    limited = false
    expect(await gk.rewrapStaleHeaders('hub-rl')).toEqual({ replaced: 0, pending: 0, lapsed: 0 })
    expect(asked).toEqual([undefined, 't:page-2', 't:page-2'])
    // A finished pass starts the next run from the front.
    const before = asked.length
    await gk.rewrapStaleHeaders('hub-rl')
    expect(asked.slice(before)).toEqual([undefined, 't:page-2'])
  })

  it('does nothing with a move a server serves, however it names the readers: no mint, no re-wrap, nothing posted (#4034 review round 4, F1)', async () => {
    const mdoc = { ...doc, typeRef: 'message', doc: 'm-1', thread: 'conv-1' }
    const moved = header({ tier: 6, hk: 2, rid: 'e'.repeat(32), epoch: 1 })
    // What a lying server would serve: the accomplice as the thread's assignee.
    mocks.stale = [{ source: 'message', kind: 'move', doc: mdoc, tier: 6, commit, header: moved, headers: [moved], to: { thread: 'conv-1', channelType: 'sms', assignedTo: 'a'.repeat(64) } }]
    mocks.answers.rewrap = () => { throw new Error('nothing may be re-wrapped') }
    mocks.answers.mintThread = () => { throw new Error('nothing may be minted') }
    expect(await gk.rewrapStaleHeaders('hub-mv')).toEqual({ replaced: 0, pending: 1, lapsed: 0 })
    expect(mocks.calls).toEqual([])
    expect(mocks.rewraps).toEqual([])
  })

  it("reports the server's `waiting` headers as re-wrap pending, so the admin view never reads done over them (#4034 review F3)", async () => {
    mocks.headerWork = ({ cursor }) => (cursor === undefined
      ? { items: [], cursor: 't:', deleted: 0, waiting: 2, lapsed: 0 }
      : { items: [], cursor: null, deleted: 0, waiting: 1, lapsed: 0 })
    expect(await gk.rewrapStaleHeaders('hub-w')).toEqual({ replaced: 0, pending: 3, lapsed: 0 })
    expect(gk.groupKeysPendingWork('hub-w')?.rewrapPending).toBe(3)
  })

  it("on a responder's device, adds the admin header and nothing else a page holds — not even another group's add — and reports nothing to the admin view", async () => {
    const held = header({ rid: 'c'.repeat(32), tier: 6 })
    const added = header({ tier: 6, epoch: 2 })
    const mdoc = { ...doc, typeRef: 'message', thread: 'conv-1' }
    const stale = header({ epoch: 1 })
    mocks.stale = [
      item(stale),
      { source: 'message', kind: 'add', doc: { ...mdoc, doc: 'other' }, tier: 6, headers: [held], to: { group: 'd'.repeat(32) } },
      { source: 'message', kind: 'add', doc: { ...mdoc, doc: 'provisional' }, tier: 6, headers: [held], replaces: header({ tier: 6 }), to: { group: GROUP } },
      { source: 'message', kind: 'add', doc: mdoc, tier: 6, commit, headers: [held], to: { group: GROUP } },
    ]
    mocks.answers.addReader = added
    mocks.answers.rewrap = () => { throw new Error('a responder must not re-wrap') }
    expect(await gk.rewrapStaleHeaders('hub-r', { adminOnly: GROUP })).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.calls.map(c => c.op)).toEqual(['addReader'])
    expect(mocks.rewraps).toEqual([{ source: 'message', doc: mdoc, from: null, to: added }])
    expect(gk.groupKeysPendingWork('hub-r')?.rewrapPending).toBeUndefined()
  })

  it('alerts on a header that wraps another key, and repairs it through another header of the tier (#3674)', async () => {
    const wrong = header({ tier: 6, epoch: 1 })
    const opener = header({ rid: 'c'.repeat(32), tier: 6, epoch: 3 })
    const moved = header({ tier: 6, epoch: 2 })
    const mdoc = { ...doc, typeRef: 'message', thread: 'conv-1' }
    mocks.stale = [{ source: 'message', kind: 'rewrap', doc: mdoc, tier: 6, commit, header: wrong, headers: [wrong, opener], to: { group: GROUP } }]
    mocks.answers.rewrap = (r: { via?: SealedHeader }) => {
      if (!r.via) throw new Error('header_key_mismatch: wraps another key')
      return moved
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.replaced = false
    // Until the server takes the repair, the alert stands.
    await gk.rewrapStaleHeaders('hub-1')
    expect(gk.groupKeyAlerts('hub-1')).toMatchObject([{ hub: 'hub-1', code: 'header_key_mismatch' }])
    mocks.replaced = true
    mocks.rewraps = []
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.rewraps).toEqual([{ source: 'message', doc: mdoc, from: { tier: 6, hk: 1, rid: GROUP, epoch: 1 }, via: { tier: 6, hk: 1, rid: 'c'.repeat(32), epoch: 3 }, to: moved }])
    expect(gk.groupKeyAlerts('hub-1')).toEqual([])
    error.mockRestore()
  })

  it('leaves a header that wraps another key pending and alerted when no other header repairs it (#3674)', async () => {
    mocks.stale = [item(header(), { ...doc, doc: 'tag-bad' })]
    mocks.answers.rewrap = () => { throw new Error('header_key_mismatch: wraps another key') }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 0, pending: 1, lapsed: 0 })
    expect(mocks.rewraps).toEqual([])
    expect(gk.groupKeyAlerts('hub-1').map(a => a.code)).toEqual(['header_key_mismatch'])
    for (const l of mocks.lockListeners) l()
    expect(gk.groupKeyAlerts('hub-1')).toEqual([])
    warn.mockRestore()
    error.mockRestore()
  })

  it.each(['header_key_mismatch', 'decryption_failed'])("discards a provisional admin header the crate refuses with %s under its generation (#4035 item 8, #3674)", async (code) => {
    const provisional = header({ tier: 5, epoch: 2 })
    const gdoc = { hub: 'hub-1', typeRef: 'thread-key', doc: 'conv-1', schemaVersion: 2 }
    const generation = { record: { thread: 'conv-1', gen: 2 }, sealed: { tier: 5, blob: 'aa', headers: [provisional] } }
    mocks.stale = [{ source: 'generation', kind: 'rewrap', doc: gdoc, tier: 5, commit, header: provisional, replaces: provisional, headers: [provisional], to: { group: GROUP }, generation }]
    mocks.answers.rewrap = () => { throw new Error(`${code}: not the tier's key`) }
    expect(await gk.rewrapStaleHeaders('hub-1')).toEqual({ replaced: 1, pending: 0, lapsed: 0 })
    expect(mocks.rewraps).toEqual([{ source: 'generation', doc: gdoc, from: { tier: 5, hk: 1, rid: GROUP, epoch: 2 }, to: null }])
  })
})

describe('openTier on a header that wraps another key (#3674)', () => {
  it('raises an alert the next successful open of that tier clears', async () => {
    const doc = { hub: 'hub-open', typeRef: 'tag', doc: 'tag-1', schemaVersion: 1 }
    const sealed = { format: 2, blob: 'aa', headers: [header()] }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.openResults = [new Error('header_key_mismatch: wraps another key')]
    await expect(gk.openTier(doc, 'hub', sealed)).rejects.toThrow('header_key_mismatch')
    expect(gk.groupKeyAlerts('hub-open')).toMatchObject([{ code: 'header_key_mismatch' }])
    mocks.openResults = [new Error('no_held_epoch: no secret')]
    await expect(gk.openTier(doc, 'hub', sealed)).rejects.toThrow('no_held_epoch')
    expect(gk.groupKeyAlerts('hub-open')).toHaveLength(1)
    await gk.openTier(doc, 'hub', sealed)
    expect(gk.groupKeyAlerts('hub-open')).toEqual([])
    error.mockRestore()
  })
})

describe('locking', () => {
  it('drops the remembered alerts, held epochs and pending work', async () => {
    mocks.answers.pendingGrants = { grants: [], unreachable: [{ group: GROUP, epoch: 1, user: USER, reason: 'no_device_key' }] }
    await gk.grantPendingEpochs('hub-3')
    expect(gk.groupKeysPendingWork('hub-3')).toBeDefined()
    for (const l of mocks.lockListeners) l()
    expect(gk.groupKeysPendingWork('hub-3')).toBeUndefined()
    expect(gk.heldEpochs('hub-3')).toEqual([])
  })
})

describe('erasure-driven revokes (#2961 Model 3)', () => {
  beforeEach(() => { mocks.erasureStore = new Map() })

  it('records each member this device signed out on the server\'s word once, per hub, and tells the banner', async () => {
    const heard: string[] = []
    const stop = gk.onGroupKeysChange(hub => heard.push(hub))
    await gk.noteErasureRevoked('hub-e', 'e'.repeat(64), USER)
    await gk.noteErasureRevoked('hub-e', 'e'.repeat(64), USER)
    await gk.noteErasureRevoked('hub-e', 'f'.repeat(64), USER)
    stop()
    expect(gk.erasureRevocations('hub-e')).toEqual(['e'.repeat(64), 'f'.repeat(64)])
    expect(gk.erasureRevocations('hub-other')).toEqual([])
    expect(heard.length).toBeGreaterThan(0)
    expect(new Set(heard)).toEqual(new Set(['hub-e']))
    // Kept in the secure store, never in plain web storage.
    expect(mocks.erasureStore.get(USER)).toEqual({ 'hub-e': ['e'.repeat(64), 'f'.repeat(64)] })
    expect(localStorage.length).toBe(0)
  })

  it('survives a lock and a restart until the admin dismisses it, and a locked device shows nothing (#3247)', async () => {
    await gk.noteErasureRevoked('hub-l', 'e'.repeat(64), USER)
    await gk.noteErasureRevoked('hub-m', 'f'.repeat(64), USER)
    // The job runs unattended: the device locks before any admin looks.
    mocks.unlocked = false
    for (const l of mocks.lockListeners) l()
    expect(gk.erasureRevocations('hub-l')).toEqual([])
    // Unlocked again in a restarted app: a fresh module, the same device.
    mocks.unlocked = true
    vi.resetModules()
    const restarted = await import('./group-keys')
    for (const l of mocks.unlockListeners) l()
    await vi.waitFor(() => expect(restarted.erasureRevocations('hub-l')).toEqual(['e'.repeat(64)]))
    // Only an admin's dismissal removes it, and only for that hub.
    await restarted.dismissErasureRevocations('hub-l')
    expect(restarted.erasureRevocations('hub-l')).toEqual([])
    expect(restarted.erasureRevocations('hub-m')).toEqual(['f'.repeat(64)])
    expect(mocks.erasureStore.get(USER)).toEqual({ 'hub-m': ['f'.repeat(64)] })
  })

  it('is stored for the admin the job ran as, even if the device locked after the revoke', async () => {
    mocks.unlocked = false
    for (const l of mocks.lockListeners) l()
    await gk.noteErasureRevoked('hub-n', 'e'.repeat(64), USER)
    expect(mocks.erasureStore.get(USER)).toEqual({ 'hub-n': ['e'.repeat(64)] })
    mocks.unlocked = true
    for (const l of mocks.unlockListeners) l()
    await vi.waitFor(() => expect(gk.erasureRevocations('hub-n')).toEqual(['e'.repeat(64)]))
  })
})

describe('the grant outbox: a fresh epoch is never only in memory (#2961)', () => {
  const NEW = 'd'.repeat(32)
  const grant = (owner: string, rkey: string, group = NEW, epoch = 2) =>
    ({ hub: 'hub-o', group, epoch, rkeyId: rkey.repeat(64), ownerUser: owner }) as unknown as GroupGrant
  const mine = grant(USER, '1')
  const theirs = grant('e'.repeat(64), '2')
  const input = { links: [], userChains: [] } as never

  it("writes this user's own grants to the outbox BEFORE the upload, and empties it once the server has them", async () => {
    mocks.answers.pendingGrants = { grants: [mine, theirs], unreachable: [] }
    let atUpload: GroupGrant[] = []
    mocks.postFails = null
    const { postGrants } = await import('./api')
    vi.mocked(postGrants).mockImplementationOnce(async (_hub, body) => {
      atUpload = [...(mocks.outbox.get('hub-o') ?? [])]
      mocks.posted.push(body.grants)
      return { stored: body.grants.length }
    })
    expect(await gk.grantPendingEpochs('hub-o')).toBe(2)
    expect(atUpload).toEqual([mine])
    expect(mocks.outbox.get('hub-o')).toEqual([])
    expect(gk.groupKeysPendingWork('hub-o')?.grantsPending).toEqual([])
  })

  it('a failed upload rejects, keeps the outbox and shows the rotation as grants pending', async () => {
    mocks.answers.pendingGrants = { grants: [mine, theirs], unreachable: [] }
    mocks.postFails = new Error('grant_unknown_group')
    await expect(gk.grantPendingEpochs('hub-o')).rejects.toThrow('grant_unknown_group')
    expect(mocks.outbox.get('hub-o')).toEqual([mine])
    expect(gk.groupKeysPendingWork('hub-o')?.grantsPending).toEqual([NEW])
    // The next run retries; the server takes it, and the outbox is empty.
    mocks.postFails = null
    expect(await gk.grantPendingEpochs('hub-o')).toBe(2)
    expect(mocks.outbox.get('hub-o')).toEqual([])
  })

  it('drops an outbox grant once the server index lists it', async () => {
    mocks.outbox.set('hub-o', [mine])
    mocks.index = [{ group: NEW, epoch: 2, rkeyId: '1'.repeat(64) }]
    mocks.answers.pendingGrants = { grants: [], unreachable: [] }
    await gk.grantPendingEpochs('hub-o')
    expect(mocks.outbox.get('hub-o')).toEqual([])
  })

  it('every verification re-adopts the outbox first, so a lock or a restart loses nothing', async () => {
    mocks.outbox.set('hub-o', [mine])
    const served = grant(USER, '3', GROUP, 1)
    mocks.myGrants = [served]
    mocks.answers.loadHub = {}
    mocks.answers.adoptGrants = { adopted: [], alerts: [] }
    mocks.answers.heldEpochs = { held: [{ group: NEW, epoch: 2 }, { group: GROUP, epoch: 1 }] }
    await gk.syncKeyring('hub-o', input)
    expect(mocks.calls.find(c => c.op === 'adoptGrants')?.request).toEqual({ hub: 'hub-o', grants: [mine, served] })
    expect(mocks.outbox.get('hub-o')).toEqual([mine])
    expect(gk.groupKeysPendingWork('hub-o')?.grantsPending).toEqual([NEW])
  })

  it('drops an outbox grant whose epoch the keyring does not hold after adoption: it opens nothing here', async () => {
    mocks.outbox.set('hub-o', [mine])
    mocks.answers.loadHub = {}
    mocks.answers.adoptGrants = { adopted: [], alerts: [] }
    mocks.answers.heldEpochs = { held: [] }
    await gk.syncKeyring('hub-o', input)
    expect(mocks.outbox.get('hub-o')).toEqual([])
  })

  it('a rotation needs no outbox: its grants came with its link, so after a lock the next verification adopts it from the server', async () => {
    // #3247: the rotation's own grant was stored with its link. The lock right
    // after the append drops everything this module and the keyring held…
    for (const l of mocks.lockListeners) l()
    expect(gk.heldEpochs('hub-o')).toEqual([])
    // …and the next verification adopts the epoch from what the server serves.
    mocks.myGrants = [mine]
    mocks.answers.loadHub = {}
    mocks.answers.adoptGrants = { adopted: [{ group: NEW, epoch: 2 }], alerts: [] }
    mocks.answers.heldEpochs = { held: [{ group: NEW, epoch: 2 }] }
    await gk.syncKeyring('hub-o', input)
    expect(mocks.calls.find(c => c.op === 'adoptGrants')?.request).toEqual({ hub: 'hub-o', grants: [mine] })
    expect(gk.heldEpochs('hub-o')).toEqual([{ group: NEW, epoch: 2 }])
    // Nothing to stash or upload on the way: no pending-grant step runs.
    expect(mocks.calls.map(c => c.op)).not.toContain('pendingGrants')
    expect(mocks.outbox.get('hub-o') ?? []).toEqual([])
  })
})
