/**
 * `hubRoutingReadiness` / `warnOnUnroutableHubs` — a hub that can ring nobody.
 *
 * A fresh install has no shift and no fallback group, so a call rings nobody.
 * That is the intended default (nobody is enrolled into receiving crisis calls
 * implicitly) but the deployment looks healthy: `/health/ready` passes and the
 * wizard reports complete. These pin the boot-time warning that says so, and
 * that it goes quiet the moment EITHER routing path is provisioned.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { currentRingDecision, hubRoutingReadiness, warnOnUnroutableHubs } from '../../services/routing-readiness'
import { resolveRingableVolunteers } from '../../services/ringing'
import { ringIdentityStub } from '../helpers/ring-identity'
import type { Services } from '../../services'
import { DEFAULT_ROLES } from '@shared/permissions'
import type { Role } from '@shared/permissions'

// vi.mock is hoisted above every const in this file, so the spies it closes
// over have to be created in a hoisted block too.
const { errorLog, warnLog } = vi.hoisted(() => ({ errorLog: vi.fn(), warnLog: vi.fn() }))

vi.mock('../../lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: warnLog, error: errorLog }),
}))

function makeServices(opts: {
  hubs?: Array<{ id: string; status: string }>
  shifts?: Record<string, Array<{ userPubkeys: string[] }>>
  fallback?: Record<string, string[]>
  getHubsThrows?: boolean
  /** Hubs that have switched voice off; every other hub takes calls. */
  voiceOff?: string[]
}): Services {
  const { hubs = [], shifts = {}, fallback = {}, getHubsThrows = false, voiceOff = [] } = opts
  return {
    hubs: {
      getHubs: vi.fn(async () => {
        if (getHubsThrows) throw new Error('postgres is down')
        return { hubs }
      }),
    },
    callSettings: {
      getFallbackGroup: vi.fn(async (hubId: string) => ({ userPubkeys: fallback[hubId] ?? [] })),
    },
    messagingConfig: {
      isHubChannelEnabled: vi.fn(async (hubId: string) => !voiceOff.includes(hubId)),
    },
    shifts: {
      list: vi.fn(async (hubId: string) => ({ shifts: shifts[hubId] ?? [] })),
    },
  } as unknown as Services
}

describe('hubRoutingReadiness', () => {
  beforeEach(() => vi.clearAllMocks())

  it('a fresh hub — no shift, no fallback group — can ring nobody', async () => {
    const readiness = await hubRoutingReadiness(makeServices({}), 'hub-1')

    expect(readiness).toEqual({
      hubId: 'hub-1',
      voiceEnabled: true,
      rosteredVolunteers: 0,
      fallbackVolunteers: 0,
      canEverRing: false,
    })
  })

  it('a shift naming a volunteer is enough, even outside its hours', async () => {
    const services = makeServices({ shifts: { 'hub-1': [{ userPubkeys: ['pk-a'] }] } })

    const readiness = await hubRoutingReadiness(services, 'hub-1')

    expect(readiness.rosteredVolunteers).toBe(1)
    expect(readiness.canEverRing).toBe(true)
  })

  it('a fallback group alone is enough', async () => {
    const services = makeServices({ fallback: { 'hub-1': ['pk-a', 'pk-b'] } })

    const readiness = await hubRoutingReadiness(services, 'hub-1')

    expect(readiness.fallbackVolunteers).toBe(2)
    expect(readiness.canEverRing).toBe(true)
  })

  it('a shift with an empty roster is not somebody to ring', async () => {
    const services = makeServices({ shifts: { 'hub-1': [{ userPubkeys: [] }] } })

    expect((await hubRoutingReadiness(services, 'hub-1')).canEverRing).toBe(false)
  })

  it('counts a volunteer on two shifts once', async () => {
    const services = makeServices({
      shifts: { 'hub-1': [{ userPubkeys: ['pk-a'] }, { userPubkeys: ['pk-a', 'pk-b'] }] },
    })

    expect((await hubRoutingReadiness(services, 'hub-1')).rosteredVolunteers).toBe(2)
  })
})

describe('warnOnUnroutableHubs', () => {
  beforeEach(() => vi.clearAllMocks())

  it('logs an error naming each hub a caller could not reach', async () => {
    const services = makeServices({
      hubs: [{ id: 'hub-empty', status: 'active' }, { id: 'hub-staffed', status: 'active' }],
      shifts: { 'hub-staffed': [{ userPubkeys: ['pk-a'] }] },
    })

    const unroutable = await warnOnUnroutableHubs(services)

    expect(unroutable.map(h => h.hubId)).toEqual(['hub-empty'])
    expect(errorLog).toHaveBeenCalledTimes(1)
    expect(errorLog.mock.calls[0][1]).toEqual({ hubId: 'hub-empty' })
    // The message has to tell the operator what to do about it.
    expect(errorLog.mock.calls[0][0]).toMatch(/fallback group/)
  })

  it('says nothing when every active hub can route', async () => {
    const services = makeServices({
      hubs: [{ id: 'hub-1', status: 'active' }],
      fallback: { 'hub-1': ['pk-a'] },
    })

    expect(await warnOnUnroutableHubs(services)).toEqual([])
    expect(errorLog).not.toHaveBeenCalled()
  })

  it('does not call a hub that has switched voice off "unreachable": it takes no calls (#2384)', async () => {
    const services = makeServices({
      hubs: [{ id: 'hub-signal-only', status: 'active' }, { id: 'hub-voice', status: 'active' }],
      voiceOff: ['hub-signal-only'],
    })

    const unroutable = await warnOnUnroutableHubs(services)

    // Both hubs have no shift and no fallback group; only the one that takes calls is a problem.
    expect(unroutable.map(h => h.hubId)).toEqual(['hub-voice'])
    expect(errorLog).toHaveBeenCalledTimes(1)
    expect(errorLog.mock.calls[0][1]).toEqual({ hubId: 'hub-voice' })
  })

  it('a hub with voice off and a full roster is still not a ring target', async () => {
    const services = makeServices({
      hubs: [{ id: 'hub-1', status: 'active' }],
      fallback: { 'hub-1': ['pk-a'] },
      voiceOff: ['hub-1'],
    })

    expect(await hubRoutingReadiness(services, 'hub-1')).toMatchObject({ voiceEnabled: false, canEverRing: true })
    expect(await warnOnUnroutableHubs(services)).toEqual([])
  })

  it('ignores hubs that are not active', async () => {
    const services = makeServices({ hubs: [{ id: 'hub-archived', status: 'archived' }] })

    expect(await warnOnUnroutableHubs(services)).toEqual([])
    expect(errorLog).not.toHaveBeenCalled()
  })

  it('never throws — a hotline still boots if the check itself fails', async () => {
    const services = makeServices({ getHubsThrows: true })

    await expect(warnOnUnroutableHubs(services)).resolves.toEqual([])
    expect(warnLog).toHaveBeenCalled()
    expect(errorLog).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// currentRingDecision — the read-only oracle for "would a call ring anybody?"
// ---------------------------------------------------------------------------

function makeUser(overrides: { pubkey: string; active?: boolean; onBreak?: boolean }) {
  return {
    pubkey: overrides.pubkey,
    name: overrides.pubkey,
    active: overrides.active ?? true,
    onBreak: overrides.onBreak ?? false,
    callPreference: 'phone',
    phone: '+15551234567',
    // Members of hub-1: global roles other than super-admin carry no authority
    // inside a hub (#1044), so the ring set comes from the hub assignment.
    roles: [] as string[],
    hubRoles: [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }] as Array<{ hubId: string; roleIds: string[] }>,
  }
}

function makeRingServices(opts: {
  voiceEnabled?: boolean
  scheduledNow?: string[]
  clockedIn?: string[]
  fallback?: string[]
  users?: ReturnType<typeof makeUser>[]
  busy?: string[]
}): Services {
  const { voiceEnabled = true, scheduledNow = [], clockedIn = [], fallback = [], users = [], busy = [] } = opts
  return {
    shifts: { getCurrentVolunteers: vi.fn().mockResolvedValue(scheduledNow) },
    activeShifts: {
      listActiveByHub: vi.fn().mockResolvedValue({
        activeShifts: clockedIn.map(pubkey => ({ pubkey, hubId: 'hub-1' })),
      }),
      listClockedInPubkeys: vi.fn().mockResolvedValue(new Set(clockedIn)),
    },
    callSettings: {
      getFallbackGroup: vi.fn().mockResolvedValue({ userPubkeys: fallback }),
    },
    roles: {
      getRoles: vi.fn().mockResolvedValue({ roles: DEFAULT_ROLES as unknown as Role[] }),
    },
    messagingConfig: {
      isHubChannelEnabled: vi.fn().mockResolvedValue(voiceEnabled),
    },
    identity: ringIdentityStub(users),
    calls: { getBusyPubkeys: vi.fn().mockResolvedValue(new Set(busy)) },
  } as unknown as Services
}

describe('currentRingDecision', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reports who would ring, from the schedule', async () => {
    const services = makeRingServices({
      scheduledNow: ['pk-a', 'pk-b'],
      clockedIn: ['pk-a', 'pk-b'],
      users: [makeUser({ pubkey: 'pk-a' }), makeUser({ pubkey: 'pk-b' })],
    })

    const decision = await currentRingDecision(services, 'hub-1')

    expect(decision).toEqual({
      hubId: 'hub-1',
      wouldRing: true,
      volunteerCount: 2,
      usingFallbackGroup: false,
      scheduledNow: 2,
      clockedIn: 2,
      pubkeys: ['pk-a', 'pk-b'],
    })
  })

  it('says the fallback group is carrying the hotline when nobody is on shift', async () => {
    const services = makeRingServices({
      scheduledNow: [],
      fallback: ['pk-fb'],
      users: [makeUser({ pubkey: 'pk-fb' })],
    })

    const decision = await currentRingDecision(services, 'hub-1')

    expect(decision.wouldRing).toBe(true)
    expect(decision.usingFallbackGroup).toBe(true)
    expect(decision.scheduledNow).toBe(0)
  })

  it('flags the fallback group even when it was reached because everyone on shift is unavailable', async () => {
    const services = makeRingServices({
      scheduledNow: ['pk-break'],
      clockedIn: ['pk-break'],
      fallback: ['pk-fb'],
      users: [makeUser({ pubkey: 'pk-break', onBreak: true }), makeUser({ pubkey: 'pk-fb' })],
    })

    const decision = await currentRingDecision(services, 'hub-1')

    expect(decision.pubkeys).toEqual(['pk-fb'])
    expect(decision.usingFallbackGroup).toBe(true)
    expect(decision.scheduledNow).toBe(1)
  })

  /**
   * The diagnosis a bare `wouldRing: false` cannot give: the roster is
   * populated and nobody is available, which is a different problem from an
   * empty roster and has a different fix.
   */
  it('distinguishes "rostered but nobody available" from "nobody rostered"', async () => {
    const unavailable = await currentRingDecision(makeRingServices({
      scheduledNow: ['pk-break'],
      clockedIn: ['pk-break'],
      users: [makeUser({ pubkey: 'pk-break', onBreak: true })],
    }), 'hub-1')
    expect(unavailable).toMatchObject({ wouldRing: false, scheduledNow: 1, clockedIn: 1, volunteerCount: 0 })

    const empty = await currentRingDecision(makeRingServices({}), 'hub-1')
    expect(empty).toMatchObject({ wouldRing: false, scheduledNow: 0, clockedIn: 0, volunteerCount: 0 })
  })

  it('a hub with voice switched off rings nobody, however well rostered and clocked in (#2384)', async () => {
    const build = (voiceEnabled: boolean) => makeRingServices({
      voiceEnabled,
      scheduledNow: ['pk-a'],
      clockedIn: ['pk-a'],
      fallback: ['pk-fb'],
      users: [makeUser({ pubkey: 'pk-a' }), makeUser({ pubkey: 'pk-fb' })],
    })

    const off = await currentRingDecision(build(false), 'hub-1')
    expect(off).toMatchObject({ wouldRing: false, volunteerCount: 0, pubkeys: [] })
    expect(await resolveRingableVolunteers(build(false), 'hub-1')).toBeNull()

    // The same roster with voice on does ring — the switch is what changed the answer.
    expect((await currentRingDecision(build(true), 'hub-1')).pubkeys).toEqual(['pk-a'])
  })

  it('reports exactly what the ringing resolver resolves, by derivation', async () => {
    const build = () => makeRingServices({
      scheduledNow: ['pk-ok', 'pk-break', 'pk-busy'],
      clockedIn: ['pk-ok', 'pk-break', 'pk-busy'],
      busy: ['pk-busy'],
      users: [
        makeUser({ pubkey: 'pk-ok' }),
        makeUser({ pubkey: 'pk-break', onBreak: true }),
        makeUser({ pubkey: 'pk-busy' }),
      ],
    })

    const decision = await currentRingDecision(build(), 'hub-1')
    const ringable = await resolveRingableVolunteers(build(), 'hub-1')

    expect(decision.pubkeys.sort()).toEqual((ringable?.available ?? []).map(v => v.pubkey).sort())
    expect(decision.pubkeys).toEqual(['pk-ok'])
  })
})
