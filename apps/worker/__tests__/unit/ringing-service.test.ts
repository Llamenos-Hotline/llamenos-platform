import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { startParallelRinging, cancelLosingLegs, canAnswerInApp } from '../../services/ringing'
import { openCallerNumber, sealCallerNumber, serverDecrypt } from '../../lib/crypto'
import { hexToBytes } from '@noble/hashes/utils.js'
import { LABEL_CALLER_NUMBER_SEAL } from '@shared/crypto-labels'
import type { Env } from '../../types'
import type { Services } from '../../services'
import * as serviceFactories from '../../lib/service-factories'
import { resolveHubTelephonyConfig } from '../../lib/service-factories'
import { DEFAULT_ROLES } from '@shared/permissions'
import type { Role } from '@shared/permissions'
import { incCounter } from '../../routes/metrics'
import { publishEvent } from '../../lib/ws-events'
import { dispatchVoipPushFromService } from '../../lib/voip-push'
import { listReachableVolunteerEndpoints, volunteerRingEndpoint, volunteerSipUsername } from '../../telephony/registrar'
import { KIND_CALL_RING } from '@shared/event-kinds'
import { getCircuitBreaker, resetAllCircuitBreakers } from '../../lib/circuit-breaker'
import { AllDialsFailedError } from '../../telephony/adapter'
import { AsteriskAdapter } from '../../telephony/asterisk'
import { ringIdentityStub } from '../helpers/ring-identity'
import { scrapeText, scrapeValue } from '../helpers/metrics-scrape'

type UnroutableReason = 'no-volunteers' | 'no-available-volunteers' | 'telephony-failure' | 'ring-error'
/** The published `llamenos_calls_unroutable_total{reason}` series, read from the scrape. */
const unroutable = (reason: UnroutableReason) => scrapeValue('llamenos_calls_unroutable_total', `{reason="${reason}"}`)
let unroutableBefore: Record<UnroutableReason, number>
beforeEach(async () => {
  unroutableBefore = {
    'no-volunteers': await unroutable('no-volunteers'),
    'no-available-volunteers': await unroutable('no-available-volunteers'),
    'telephony-failure': await unroutable('telephony-failure'),
    'ring-error': await unroutable('ring-error'),
  }
})

const TEST_HMAC_SECRET = 'a'.repeat(64)
const TEST_KEK = 'c'.repeat(64)

/**
 * Every way a call row could carry a caller number (#2262, #4131), checked
 * without searching random ciphertext for short digit runs, which lowercase hex
 * spells by chance.
 *
 * The sealed field must be one sealed copy of the number and nothing else: hex of
 * exactly nonce + one byte per plaintext byte + tag, which AES-GCM authenticates
 * as a whole for this call. That is checked here, not through `openCallerNumber`,
 * so an opener taught to strip a plaintext prefix does not hide it. The full
 * digits (too long for chance) are also searched for, since a nonce is not
 * authenticated as plaintext would be. Every OTHER field is checked for any
 * plaintext fragment of the number. Returns the leaks found, empty when clean.
 */
function callerNumberLeaks(row: Record<string, unknown>, phone: string): string[] {
  const { callerNumberSealed, ...rest } = row
  const digits = phone.replace(/\D/g, '')
  const leaks: string[] = []

  // Plaintext fragments or a hash of the number in any field other than the sealed blob.
  const plain = JSON.stringify(rest)
  for (const fragment of [phone, digits, digits.slice(-4), digits.slice(-7)]) {
    if (plain.includes(fragment)) leaks.push(`plaintext fragment ${fragment} in a non-sealed field`)
  }
  for (const key of Object.keys(rest)) {
    if (/last4|phone|number|digits|caller/i.test(key)) leaks.push(`field named ${key}`)
  }
  for (const form of [phone, digits]) {
    if (plain.includes(createHash('sha256').update(form).digest('hex'))) leaks.push(`sha256 of ${form} in a non-sealed field`)
  }

  const sealed = String(callerNumberSealed ?? '')
  const sealedLength = (12 + Buffer.byteLength(phone, 'utf8') + 16) * 2
  if (!/^[0-9a-f]*$/.test(sealed)) leaks.push('sealed field is not lowercase hex')
  if (sealed.length !== sealedLength) leaks.push(`sealed field is ${sealed.length} characters, not ${sealedLength}`)
  if (sealed.includes(digits)) leaks.push('the number in the sealed field')
  try {
    const opened = serverDecrypt(hexToBytes(sealed), LABEL_CALLER_NUMBER_SEAL, hexToBytes(TEST_KEK), String(row.callId))
    if (new TextDecoder().decode(opened) !== phone) leaks.push('sealed field seals something other than the number')
  } catch {
    leaks.push('sealed field is not one sealed copy of the number')
  }
  return leaks
}

const mockAdapter = (serviceFactories as unknown as { __mockAdapter: { ringVolunteers: ReturnType<typeof vi.fn>; cancelRinging: ReturnType<typeof vi.fn> } }).__mockAdapter

vi.mock('../../lib/service-factories', () => {
  const mockAdapter = {
    ringVolunteers: vi.fn().mockResolvedValue([]),
    cancelRinging: vi.fn().mockResolvedValue(undefined),
  }
  return {
    getTelephonyFromService: vi.fn().mockResolvedValue(mockAdapter),
    getHubTelephonyFromService: vi.fn().mockResolvedValue(mockAdapter),
    // The provider a hub's calls go through — hub row, else instance-wide.
    // Null is an unconfigured hub, so no volunteer is in-app reachable.
    resolveHubTelephonyConfig: vi.fn().mockResolvedValue(null),
    __mockAdapter: mockAdapter,
  }
})

vi.mock('../../lib/voip-push', () => ({
  dispatchVoipPushFromService: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../lib/ws-events', () => ({
  publishEvent: vi.fn(),
}))

vi.mock('../../lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

// The unroutable counter is the REAL one, read back from the scrape: a recorder that is
// called but publishes under another name or label set is the defect it must catch.
vi.mock('../../routes/metrics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../routes/metrics')>()),
  incCounter: vi.fn(),
}))

/**
 * In-app reachability is read from the PBX itself (ARI endpoint state), which
 * these unit tests have no PBX for. The live proof that a reachable endpoint
 * is dialled — and that the INVITE arrives — is
 * deploy/docker/tests/telephony/asterisk-inapp-ring.e2e.ts; these tests pin
 * what ringing.ts does with the answer.
 */
vi.mock('../../telephony/registrar', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../telephony/registrar')>()),
  listReachableVolunteerEndpoints: vi.fn().mockResolvedValue(new Set<string>()),
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEnv(overrides?: Partial<Env>): Env {
  return {
    SERVER_SECRET: 'a'.repeat(64),
    HMAC_SECRET: TEST_HMAC_SECRET,
    SERVER_KEK: TEST_KEK,
    ...overrides,
  } as Env
}

function makeUser(overrides: {
  pubkey: string
  active?: boolean
  onBreak?: boolean
  callPreference?: string
  phone?: string | null
  /** Global role ids. Default: none — hub authority comes from hubRoles (#1037). */
  roles?: string[]
  hubRoles?: { hubId: string; roleIds: string[] }[]
}) {
  return {
    pubkey: overrides.pubkey,
    name: overrides.pubkey,
    active: overrides.active ?? true,
    onBreak: overrides.onBreak ?? false,
    callPreference: overrides.callPreference ?? 'phone',
    phone: 'phone' in overrides ? overrides.phone : '+15551234567',
    roles: overrides.roles ?? ([] as string[]),
    // Members of the hub the tests ring (hub-1) unless a test says otherwise
    hubRoles: overrides.hubRoles ?? [{ hubId: 'hub-1', roleIds: ['role-volunteer'] }],
  }
}

function makeServices(overrides: {
  /** Pubkeys the `shifts` schedule covers right now (the admin's consent). */
  onShiftPubkeys?: string[]
  /**
   * Pubkeys with an `active_shifts` row for the hub (the volunteer's consent).
   * Defaults to everyone scheduled, so a test that cares only about the
   * availability filters does not have to restate the clock-in state.
   */
  clockedInPubkeys?: string[]
  fallbackPubkeys?: string[]
  allUsers?: ReturnType<typeof makeUser>[]
  /** Pubkeys answering an in-progress call in any hub. */
  busyPubkeys?: string[]
  /** Pubkeys whose stored phone number does not open (#2181). */
  unopenablePhones?: string[]
}): Services {
  const {
    onShiftPubkeys = [],
    clockedInPubkeys = onShiftPubkeys,
    fallbackPubkeys = [],
    allUsers = [],
    busyPubkeys = [],
    unopenablePhones = [],
  } = overrides

  return {
    shifts: {
      getCurrentVolunteers: vi.fn().mockResolvedValue(onShiftPubkeys),
    },
    activeShifts: {
      listClockedInPubkeys: vi.fn().mockResolvedValue(new Set(clockedInPubkeys)),
    },
    callSettings: {
      getFallbackGroup: vi.fn().mockResolvedValue({ userPubkeys: fallbackPubkeys }),
    },
    messagingConfig: {
      isHubChannelEnabled: vi.fn().mockResolvedValue(true),
    },
    roles: {
      getRoles: vi.fn().mockResolvedValue({ roles: DEFAULT_ROLES as unknown as Role[] }),
    },
    identity: {
      ...ringIdentityStub(allUsers, unopenablePhones),
    },
    calls: {
      addCall: vi.fn().mockResolvedValue({ callId: 'CA-test', pushRef: 'push-ref-test' }),
      getBusyPubkeys: vi.fn().mockResolvedValue(new Set(busyPubkeys)),
      createCallToken: vi.fn().mockResolvedValue('token-abc'),
      recordRingSet: vi.fn().mockResolvedValue(undefined),
      recordRingLegs: vi.fn().mockResolvedValue(undefined),
      takeRingLegs: vi.fn().mockResolvedValue([]),
    },
  } as unknown as Services
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('startParallelRinging', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('creates the call record even when no volunteers are on shift and there is no fallback (#1043)', async () => {
    const services = makeServices({
      onShiftPubkeys: [],
      fallbackPubkeys: [],
    })

    const result = await startParallelRinging('CA-1', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(result).toEqual({ ringing: false, reason: 'no-volunteers', volunteersNotified: 0 })
    // The caller is queued and will leave a voicemail — a record must exist to attach it to
    expect(services.calls.addCall).toHaveBeenCalledWith('hub-1', {
      callId: 'CA-1',
      callerNumberSealed: expect.any(String),
      status: 'ringing',
    })
    // ...but nobody is rung and no ring event is published
    expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
    expect(publishEvent).not.toHaveBeenCalled()
    // ...and the operational emergency is counted for alerting
    expect(await unroutable('no-volunteers')).toBe(unroutableBefore['no-volunteers'] + 1)
  })

  it('uses fallback group when no one is on shift', async () => {
    const services = makeServices({
      onShiftPubkeys: [],
      fallbackPubkeys: ['pk-fallback'],
      allUsers: [
        makeUser({ pubkey: 'pk-fallback', active: true, phone: '+15559999999' }),
      ],
    })

    await startParallelRinging('CA-2', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    // The hub's own group — not the instance-wide one (#1017).
    expect(services.callSettings.getFallbackGroup).toHaveBeenCalledWith('hub-1')
    expect(services.calls.addCall).toHaveBeenCalled()
  })

  describe('hub membership (#1017)', () => {
    it("rings the called hub's fallback group and nobody from another hub", async () => {
      // hub-B's group is configured; the instance/hub-A group must never be consulted for it.
      const services = makeServices({
        onShiftPubkeys: [],
        fallbackPubkeys: ['pk-hubB-fallback'],
        allUsers: [
          makeUser({ pubkey: 'pk-hubB-fallback', roles: [], hubRoles: [{ hubId: 'hub-B', roleIds: ['role-volunteer'] }] }),
          makeUser({ pubkey: 'pk-hubA-only', roles: [], hubRoles: [{ hubId: 'hub-A', roleIds: ['role-volunteer'] }] }),
        ],
      })

      const result = await startParallelRinging('CA-hb1', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-B')

      expect(services.callSettings.getFallbackGroup).toHaveBeenCalledWith('hub-B')
      expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
      const rung = (services.calls.createCallToken as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0].volunteerPubkey)
      expect(rung).toEqual(['pk-hubB-fallback'])
    })

    it('does not ring a fallback volunteer who is not a member of the called hub', async () => {
      const services = makeServices({
        onShiftPubkeys: [],
        fallbackPubkeys: ['pk-hubA-only'],
        allUsers: [
          makeUser({ pubkey: 'pk-hubA-only', roles: [], hubRoles: [{ hubId: 'hub-A', roleIds: ['role-volunteer'] }] }),
        ],
      })

      const result = await startParallelRinging('CA-hb2', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-B')

      expect(result).toEqual({ ringing: false, reason: 'no-available-volunteers', volunteersNotified: 0 })
      // The call record exists before ringing is attempted (#1043) — nobody is rung for it
      expect(services.calls.addCall).toHaveBeenCalledTimes(1)
      expect(await unroutable('no-available-volunteers')).toBe(unroutableBefore['no-available-volunteers'] + 1)
      expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
    })

    it('does not ring an on-shift entry whose user has left the hub', async () => {
      const services = makeServices({
        onShiftPubkeys: ['pk-left', 'pk-member'],
        allUsers: [
          makeUser({ pubkey: 'pk-left', roles: [], hubRoles: [] }),
          makeUser({ pubkey: 'pk-member', roles: [], hubRoles: [{ hubId: 'hub-B', roleIds: ['role-volunteer'] }] }),
        ],
      })

      const result = await startParallelRinging('CA-hb3', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-B')

      expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    })

    it('rings a super admin who has no hub-scoped role (all-hub access)', async () => {
      const services = makeServices({
        onShiftPubkeys: [],
        fallbackPubkeys: ['pk-admin'],
        allUsers: [makeUser({ pubkey: 'pk-admin', roles: ['role-super-admin'], hubRoles: [] })],
      })

      const result = await startParallelRinging('CA-hb4', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-B')

      expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    })
  })

  it('rings the fallback group when everyone on shift is on break (#1055)', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-break'],
      fallbackPubkeys: ['pk-fallback'],
      allUsers: [
        makeUser({ pubkey: 'pk-break', onBreak: true }),
        makeUser({ pubkey: 'pk-fallback', phone: '+15559999999' }),
      ],
    })

    const result = await startParallelRinging('CA-fb1', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(services.callSettings.getFallbackGroup).toHaveBeenCalledWith('hub-1')
    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    const tokenArgs = (services.calls.createCallToken as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0].volunteerPubkey)
    expect(tokenArgs).toEqual(['pk-fallback'])
  })

  it('applies the same availability rules to the fallback group', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-break'],
      fallbackPubkeys: ['pk-fb-break', 'pk-fb-inactive'],
      allUsers: [
        makeUser({ pubkey: 'pk-break', onBreak: true }),
        makeUser({ pubkey: 'pk-fb-break', onBreak: true }),
        makeUser({ pubkey: 'pk-fb-inactive', active: false }),
      ],
    })

    const result = await startParallelRinging('CA-fb2', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(result).toEqual({ ringing: false, reason: 'no-available-volunteers', volunteersNotified: 0 })
    // The call record still exists so a voicemail has somewhere to land (#1043)
    expect(services.calls.addCall).toHaveBeenCalledTimes(1)
    expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
    expect(await unroutable('no-available-volunteers')).toBe(unroutableBefore['no-available-volunteers'] + 1)
  })

  /**
   * Ringing requires BOTH consents — on the schedule for the current window
   * (the admin's) AND clocked in (the volunteer's). Receiving a crisis call
   * must never be implicit.
   *
   * Before this, clocking in had no effect on who was rung at all: the
   * resolver read only the `shifts` schedule, so a scheduled volunteer rang
   * whether or not they clocked in, and a volunteer who clocked in without a
   * roster entry never rang.
   *
   * The `rung` helper asserts on who a phone leg was actually created for, so
   * these tests fail if the conjunct is removed rather than if a log line
   * changes.
   */
  describe('ringing requires both a schedule entry and a clock-in', () => {
    const rung = (services: Services) =>
      (services.calls.createCallToken as ReturnType<typeof vi.fn>).mock.calls
        .map(c => c[0].volunteerPubkey)

    it('scheduled and clocked in — RINGS', async () => {
      const services = makeServices({
        onShiftPubkeys: ['pk-both'],
        clockedInPubkeys: ['pk-both'],
        fallbackPubkeys: [],
        allUsers: [makeUser({ pubkey: 'pk-both', phone: '+15550000011' })],
      })

      const result = await startParallelRinging('CA-tt-both', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
      expect(rung(services)).toEqual(['pk-both'])
    })

    it('scheduled but NOT clocked in — does not ring', async () => {
      // The volunteer never gave their own consent. Nothing may ring them, and
      // with no fallback group configured the call is simply unroutable.
      const services = makeServices({
        onShiftPubkeys: ['pk-scheduled'],
        clockedInPubkeys: [],
        fallbackPubkeys: [],
        allUsers: [makeUser({ pubkey: 'pk-scheduled', phone: '+15550000012' })],
      })

      const result = await startParallelRinging('CA-tt-sched', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      expect(result).toEqual({ ringing: false, reason: 'no-volunteers', volunteersNotified: 0 })
      expect(rung(services)).toEqual([])
      expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
      // The call record still exists so a voicemail has somewhere to land (#1043)
      expect(services.calls.addCall).toHaveBeenCalledTimes(1)
    })

    it('clocked in but NOT scheduled — does not ring', async () => {
      // An admin never put them on the schedule. Clocking in cannot enroll you.
      const services = makeServices({
        onShiftPubkeys: [],
        clockedInPubkeys: ['pk-clocked'],
        fallbackPubkeys: [],
        allUsers: [makeUser({ pubkey: 'pk-clocked', phone: '+15550000013' })],
      })

      const result = await startParallelRinging('CA-tt-clock', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      expect(result).toEqual({ ringing: false, reason: 'no-volunteers', volunteersNotified: 0 })
      expect(rung(services)).toEqual([])
      expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
    })

    it('neither scheduled nor clocked in — does not ring', async () => {
      const services = makeServices({
        onShiftPubkeys: [],
        clockedInPubkeys: [],
        fallbackPubkeys: [],
        allUsers: [makeUser({ pubkey: 'pk-nobody', phone: '+15550000014' })],
      })

      const result = await startParallelRinging('CA-tt-none', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      expect(result).toEqual({ ringing: false, reason: 'no-volunteers', volunteersNotified: 0 })
      expect(rung(services)).toEqual([])
    })

    it('rings only the intersection when some of the scheduled roster clocked in', async () => {
      const services = makeServices({
        onShiftPubkeys: ['pk-in', 'pk-out'],
        clockedInPubkeys: ['pk-in', 'pk-not-scheduled'],
        fallbackPubkeys: ['pk-fallback'],
        allUsers: [
          makeUser({ pubkey: 'pk-in', phone: '+15550000015' }),
          makeUser({ pubkey: 'pk-out', phone: '+15550000016' }),
          makeUser({ pubkey: 'pk-not-scheduled', phone: '+15550000017' }),
          makeUser({ pubkey: 'pk-fallback', phone: '+15550000018' }),
        ],
      })

      const result = await startParallelRinging('CA-tt-mix', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
      expect(rung(services)).toEqual(['pk-in'])
      // A non-empty intersection is a manned hotline — the fallback is not consulted.
      expect(services.callSettings.getFallbackGroup).not.toHaveBeenCalled()
    })

    it('falls through to the fallback group when the schedule is populated but unmanned', async () => {
      // An unmanned schedule is now a far more likely state than before, so this
      // fall-through matters more, not less: the call must not be dropped.
      const services = makeServices({
        onShiftPubkeys: ['pk-scheduled-a', 'pk-scheduled-b'],
        clockedInPubkeys: [],
        fallbackPubkeys: ['pk-fallback'],
        allUsers: [
          makeUser({ pubkey: 'pk-scheduled-a', phone: '+15550000021' }),
          makeUser({ pubkey: 'pk-scheduled-b', phone: '+15550000022' }),
          makeUser({ pubkey: 'pk-fallback', phone: '+15550000023' }),
        ],
      })

      const result = await startParallelRinging('CA-tt-fb', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
      // The hub's own group (#1017), and the fallback is NOT itself gated on
      // clocking in — gating it would make an unmanned schedule silent.
      expect(services.callSettings.getFallbackGroup).toHaveBeenCalledWith('hub-1')
      expect(rung(services)).toEqual(['pk-fallback'])
    })

    it('reads the clock-in roster for the hub the call belongs to', async () => {
      const services = makeServices({
        onShiftPubkeys: ['pk-both'],
        clockedInPubkeys: ['pk-both'],
        allUsers: [makeUser({ pubkey: 'pk-both', roles: [], hubRoles: [{ hubId: 'hub-B', roleIds: ['role-volunteer'] }] })],
      })

      await startParallelRinging('CA-tt-hub', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-B')

      expect(services.activeShifts.listClockedInPubkeys).toHaveBeenCalledWith('hub-B')
    })
  })

  describe('a sealed phone number that does not open (#2181)', () => {
    it("costs only that volunteer's phone leg: everyone else's phone still rings, and the failure is counted", async () => {
      const services = makeServices({
        onShiftPubkeys: ['pk-damaged', 'pk-ok-1', 'pk-ok-2'],
        allUsers: [
          makeUser({ pubkey: 'pk-damaged', phone: '+15550000009' }),
          makeUser({ pubkey: 'pk-ok-1', phone: '+15550000001' }),
          makeUser({ pubkey: 'pk-ok-2', phone: '+15550000002' }),
        ],
        unopenablePhones: ['pk-damaged'],
      })

      const result = await startParallelRinging('CA-unopenable', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      // The call still rings, and the damaged volunteer stays in the ring set
      // (their app can still answer); only their PSTN leg is not dialled.
      expect(result).toEqual({ ringing: true, volunteersNotified: 3 })
      expect(services.calls.recordRingSet).toHaveBeenCalledWith('CA-unopenable', {
        volunteers: ['pk-damaged', 'pk-ok-1', 'pk-ok-2'],
        usedFallback: false,
      })
      expect(services.identity.openRingPhones).toHaveBeenCalledWith(['pk-damaged', 'pk-ok-1', 'pk-ok-2'])
      const dialled = mockAdapter.ringVolunteers.mock.calls[0][0].volunteers.map((v: { phone: string }) => v.phone)
      expect(dialled).toEqual(['+15550000001', '+15550000002'])
      const tokened = (services.calls.createCallToken as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0].volunteerPubkey)
      expect(tokened).toEqual(['pk-ok-1', 'pk-ok-2'])
      // Visible: one count per number that would not open.
      expect(vi.mocked(incCounter).mock.calls.filter(c => c[0] === 'llamenos_ring_phone_unopenable_total')).toHaveLength(1)
    })

    it('choosing who rings opens no seal, so a damaged row anywhere cannot stop the choice', async () => {
      const services = makeServices({
        onShiftPubkeys: ['pk-browser'],
        allUsers: [makeUser({ pubkey: 'pk-browser', callPreference: 'browser', phone: '+15550000001' })],
      })

      await startParallelRinging('CA-noopen', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

      // The roster is read for exactly the scheduled pubkeys, not the whole instance.
      expect(services.identity.getRingCandidates).toHaveBeenCalledWith(['pk-browser'])
      // An app-only volunteer has no phone leg, so no number is opened at all.
      expect(services.identity.openRingPhones).toHaveBeenCalledWith([])
    })
  })

  it('does not consult the fallback group when an on-shift volunteer is available', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      fallbackPubkeys: ['pk-fallback'],
      allUsers: [makeUser({ pubkey: 'pk-1' }), makeUser({ pubkey: 'pk-fallback' })],
    })

    await startParallelRinging('CA-fb3', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(services.callSettings.getFallbackGroup).not.toHaveBeenCalled()
    expect(mockAdapter.ringVolunteers.mock.calls[0][0].volunteers).toHaveLength(1)
  })

  it('does not ring a volunteer who is on a live call in any hub (#1018)', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-busy', 'pk-free'],
      busyPubkeys: ['pk-busy'],
      allUsers: [
        makeUser({ pubkey: 'pk-busy', phone: '+15550000001', hubRoles: [{ hubId: 'hub-b', roleIds: ['role-volunteer'] }] }),
        makeUser({ pubkey: 'pk-free', phone: '+15550000002', hubRoles: [{ hubId: 'hub-b', roleIds: ['role-volunteer'] }] }),
      ],
    })
    ;(services.calls.createCallToken as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ volunteerPubkey }: { volunteerPubkey: string }) => `tok-${volunteerPubkey}`,
    )

    const result = await startParallelRinging('CA-busy1', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-b')

    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    const rung = mockAdapter.ringVolunteers.mock.calls[0][0].volunteers.map((v: { callToken: string }) => v.callToken)
    expect(rung).toEqual(['tok-pk-free'])
  })

  it('falls back to the fallback group when everyone on shift is on a call (#1018)', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-busy'],
      fallbackPubkeys: ['pk-fallback'],
      busyPubkeys: ['pk-busy'],
      allUsers: [
        makeUser({ pubkey: 'pk-busy', hubRoles: [{ hubId: 'hub-b', roleIds: ['role-volunteer'] }] }),
        makeUser({ pubkey: 'pk-fallback', hubRoles: [{ hubId: 'hub-b', roleIds: ['role-volunteer'] }] }),
      ],
    })

    const result = await startParallelRinging('CA-busy2', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-b')

    expect(services.callSettings.getFallbackGroup).toHaveBeenCalledWith('hub-b')
    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
  })

  it('rings nobody when every candidate is on a live call, but still registers the call (#1018)', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-busy'],
      busyPubkeys: ['pk-busy'],
      allUsers: [makeUser({ pubkey: 'pk-busy' })],
    })

    const result = await startParallelRinging('CA-busy3', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-b')

    expect(result).toEqual({ ringing: false, reason: 'no-available-volunteers', volunteersNotified: 0 })
    // Being unroutable never suppresses the call record: the caller is in the queue and
    // will time out into voicemail, which needs a row to attach to (#1043).
    expect(services.calls.addCall).toHaveBeenCalledTimes(1)
    expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
  })

  it('filters out inactive volunteers', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-active', 'pk-inactive'],
      allUsers: [
        makeUser({ pubkey: 'pk-active', active: true }),
        makeUser({ pubkey: 'pk-inactive', active: false }),
      ],
    })

    await startParallelRinging('CA-3', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    // Call should be registered
    expect(services.calls.addCall).toHaveBeenCalled()
    // Only 1 volunteer should be rung (pk-active only)
    expect(mockAdapter.ringVolunteers).toHaveBeenCalled()
    const ringArgs = mockAdapter.ringVolunteers.mock.calls[0][0]
    expect(ringArgs.volunteers).toHaveLength(1)
  })

  it('filters out volunteers on break', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-working', 'pk-break'],
      allUsers: [
        makeUser({ pubkey: 'pk-working', active: true, onBreak: false }),
        makeUser({ pubkey: 'pk-break', active: true, onBreak: true }),
      ],
    })

    await startParallelRinging('CA-4', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(mockAdapter.ringVolunteers).toHaveBeenCalled()
    const ringArgs = mockAdapter.ringVolunteers.mock.calls[0][0]
    expect(ringArgs.volunteers).toHaveLength(1)
  })

  it('only rings phones for volunteers with phone preference and a phone number', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-phone', 'pk-browser', 'pk-both', 'pk-nophone'],
      allUsers: [
        makeUser({ pubkey: 'pk-phone', callPreference: 'phone', phone: '+15551111111' }),
        makeUser({ pubkey: 'pk-browser', callPreference: 'browser', phone: '+15552222222' }),
        makeUser({ pubkey: 'pk-both', callPreference: 'both', phone: '+15553333333' }),
        makeUser({ pubkey: 'pk-nophone', callPreference: 'phone', phone: null }),
      ],
    })

    await startParallelRinging('CA-5', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    // Should create tokens for pk-phone and pk-both (phone or both + has phone)
    // pk-browser has browser pref (no phone ring), pk-nophone has no phone number
    // Also verify the adapter was called with the correct number of volunteers
    expect(mockAdapter.ringVolunteers).toHaveBeenCalled()
    const ringArgs = mockAdapter.ringVolunteers.mock.calls[0][0]
    expect(ringArgs.volunteers).toHaveLength(2)
  })

  it('registers the incoming call with the caller number sealed, never hashed or in plaintext', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({ pubkey: 'pk-1' })],
    })

    const rawPhone = '+15559876543'
    await startParallelRinging('CA-6', rawPhone, 'http://localhost', makeEnv(), services, 'hub-1')

    expect(services.calls.addCall).toHaveBeenCalledWith('hub-1', {
      callId: 'CA-6',
      callerNumberSealed: expect.any(String),
      status: 'ringing',
    })
    const { callerNumberSealed } = (services.calls.addCall as ReturnType<typeof vi.fn>).mock.calls[0][1]
    // Sealed under SERVER_KEK and bound to this call: it opens only for 'CA-6'.
    expect(callerNumberLeaks({ callId: 'CA-6', callerNumberSealed, status: 'ringing' }, rawPhone)).toEqual([])
    expect(openCallerNumber(callerNumberSealed, 'CA-6', TEST_KEK)).toBe(rawPhone)
    expect(() => openCallerNumber(callerNumberSealed, 'CA-other', TEST_KEK)).toThrow()
  })

  it('keeps no part of the caller\'s number in the call row (#2262)', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({ pubkey: 'pk-1' })],
    })

    await startParallelRinging('CA-7', '+13035551234', 'http://localhost', makeEnv(), services, 'hub-1')

    const addCallArgs = (services.calls.addCall as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(callerNumberLeaks(addCallArgs, '+13035551234')).toEqual([])
    expect(Object.keys(addCallArgs).sort()).toEqual(['callId', 'callerNumberSealed', 'status'])
  })

  const sealedRow = (callerNumberSealed: string) => ({ callId: 'CA-x', callerNumberSealed, status: 'ringing' })

  it('the leak check catches a real leak in the call row (#4131)', () => {
    const phone = '+13035551234'
    const sealed = sealCallerNumber(phone, 'CA-x', TEST_KEK)
    const sha = (v: string) => createHash('sha256').update(v).digest('hex')
    const row = sealedRow(sealed)
    expect(callerNumberLeaks(row, phone)).toEqual([])
    expect(callerNumberLeaks({ ...row, callerLast4: '1234' }, phone)).not.toEqual([])
    expect(callerNumberLeaks({ ...row, status: 'ringing 1234' }, phone)).not.toEqual([])
    expect(callerNumberLeaks({ ...row, note: phone }, phone)).not.toEqual([])
    expect(callerNumberLeaks({ ...row, callerHash: sha(phone) }, phone)).not.toEqual([])
    for (const leaking of [
      sha(phone),
      Buffer.from(phone).toString('hex'),
      phone,
      // Plaintext beside the real ciphertext, which an opener could strip.
      `${phone}:${sealed}`,
      `5551234:${sealed}`,
      `1234:${sealed}`,
      `${sealed}5551234`,
      `${sealed}1234`,
      // Plaintext inside a value of the right length and alphabet.
      `${sealed.slice(0, 30)}5551234${sealed.slice(37)}`,
      `13035551234${sealed.slice(11)}`,
    ]) {
      expect(callerNumberLeaks(sealedRow(leaking), phone), leaking).not.toEqual([])
    }
  })

  it('a sealed value whose ciphertext happens to spell the last 4 digits is not a leak (#4131)', () => {
    // Every seal draws a fresh nonce: reseal until the hex spells them (about 1 in 900 does).
    let sealed = ''
    while (!sealed.includes('1234')) sealed = sealCallerNumber('+13035551234', 'CA-x', TEST_KEK)
    expect(callerNumberLeaks(sealedRow(sealed), '+13035551234')).toEqual([])
  })

  it('publishes call:ring to the hub that owns the call (#1013)', async () => {
    const { publishEvent } = await import('../../lib/ws-events')
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({ pubkey: 'pk-1', callPreference: 'browser' })],
    })

    await startParallelRinging('CA-ring', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(publishEvent).toHaveBeenCalledTimes(1)
    expect(publishEvent).toHaveBeenCalledWith(
      expect.anything(),
      KIND_CALL_RING,
      { type: 'call:ring', callId: 'CA-ring', pushRef: 'push-ref-test' },
      'hub-1',
    )
  })

  it('never rings a fallback-group user who holds no permission in the call\'s hub (#2460)', async () => {
    // A call that resolved to no hub used to skip this check entirely, so the
    // instance-wide fallback group rang whoever it named. Every call belongs to
    // a hub now, and membership is checked for every ring target.
    const { publishEvent } = await import('../../lib/ws-events')
    const services = makeServices({
      onShiftPubkeys: [],
      fallbackPubkeys: ['pk-nohub'],
      allUsers: [makeUser({ pubkey: 'pk-nohub', callPreference: 'both', roles: [], hubRoles: [] })],
    })

    const result = await startParallelRinging('CA-nohub', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(services.callSettings.getFallbackGroup).toHaveBeenCalledWith('hub-1')
    expect(result).toEqual({ ringing: false, reason: 'no-available-volunteers', volunteersNotified: 0 })
    expect(publishEvent).not.toHaveBeenCalled()
    expect(services.calls.createCallToken).not.toHaveBeenCalled()
  })

  it('does not throw on errors (catches internally)', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
    })
    // Make the roster read throw
    ;(services.identity.getRingCandidates as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('DB connection failed'),
    )

    // Should not throw — errors are caught, logged, and reported in the outcome
    await expect(
      startParallelRinging('CA-9', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1'),
    ).resolves.toEqual({ ringing: false, reason: 'error', volunteersNotified: 0 })
    // The record is created before anything that can fail, so the call is still tracked
    expect(services.calls.addCall).toHaveBeenCalledTimes(1)
    expect(await unroutable('ring-error')).toBe(unroutableBefore['ring-error'] + 1)
  })

  it('publishes ring-error when addCall rejects before any volunteer can be reached', async () => {
    const services = makeServices({ onShiftPubkeys: ['pk-1'] })
    ;(services.calls.addCall as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('database unavailable'))

    const result = await startParallelRinging('CA-add-failed', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(result).toEqual({ ringing: false, reason: 'error', volunteersNotified: 0 })
    expect(await unroutable('ring-error')).toBe(unroutableBefore['ring-error'] + 1)
    expect(await unroutable('telephony-failure')).toBe(unroutableBefore['telephony-failure'])
    expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
  })

  it('creates the call record before consulting shifts or users', async () => {
    const order: string[] = []
    const services = makeServices({ onShiftPubkeys: [] })
    ;(services.calls.addCall as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push('addCall'); return { pushRef: 'push-ref-test' } })
    ;(services.shifts.getCurrentVolunteers as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push('shifts'); return [] })

    await startParallelRinging('CA-order', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(order).toEqual(['addCall', 'shifts'])
  })

  it('skips volunteers with empty pubkey — no token created', async () => {
    const services = makeServices({
      onShiftPubkeys: [''],
      allUsers: [makeUser({ pubkey: '', active: true, phone: '+15551111111' })],
    })

    await startParallelRinging('CA-10', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    // Volunteers with falsy pubkeys are filtered out before token creation
    expect(services.calls.createCallToken).not.toHaveBeenCalled()
  })
})

// #1136: a total telephony provider outage (every dial attempt fails) must be reported
// as a failed ring — not the pre-existing lie where ringVolunteers resolving to an
// empty array still returned `{ ringing: true }`. These tests exercise the real
// AllDialsFailedError/CircuitOpenError contract by having the mocked adapter REJECT
// (what the real REST adapters do on a total outage — see telephony/adapter.ts),
// rather than resolve to `[]`.
describe('startParallelRinging — total telephony provider outage (#1136)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAllCircuitBreakers()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports ringing:false with a distinct reason, counts it, and opens the breaker after repeated total failures', async () => {
    mockAdapter.ringVolunteers.mockRejectedValue(new AllDialsFailedError(1))
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({ pubkey: 'pk-1' })],
    })

    let lastResult: Awaited<ReturnType<typeof startParallelRinging>> | undefined
    // failureThreshold for the hub's 'telephony:ringVolunteers' breaker is 5 — drive it to open.
    for (let i = 0; i < 5; i++) {
      const promise = startParallelRinging(`CA-outage-${i}`, '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')
      await vi.runAllTimersAsync()
      lastResult = await promise
    }

    expect(lastResult).toEqual({ ringing: false, reason: 'telephony-failure', volunteersNotified: 0 })
    // One count per failed call: the five dials, the last of them rejected by the open circuit.
    expect(await unroutable('telephony-failure')).toBe(unroutableBefore['telephony-failure'] + 5)

    const breaker = getCircuitBreaker({ name: 'telephony:ringVolunteers:hub-1' })
    expect(breaker.getState()).toBe('open')
  })

  it("one hub's total outage does not open the circuit for another hub", async () => {
    mockAdapter.ringVolunteers.mockRejectedValue(new AllDialsFailedError(1))
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({
        pubkey: 'pk-1',
        hubRoles: ['hub-a', 'hub-b'].map((hubId) => ({ hubId, roleIds: ['role-volunteer'] })),
      })],
    })

    for (let i = 0; i < 5; i++) {
      const promise = startParallelRinging(`CA-hub-a-${i}`, '+15551234567', 'http://localhost', makeEnv(), services, 'hub-a')
      await vi.runAllTimersAsync()
      await promise
    }
    expect(getCircuitBreaker({ name: 'telephony:ringVolunteers:hub-a' }).getState()).toBe('open')

    mockAdapter.ringVolunteers.mockReset().mockResolvedValue(['LEG-B'])
    const result = await startParallelRinging('CA-hub-b', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-b')

    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    expect(getCircuitBreaker({ name: 'telephony:ringVolunteers:hub-b' }).getState()).toBe('closed')

    // Per-hub isolation is a property of the registry; the SCRAPE carries one grouped series
    // and no hub id (a metric label must never carry a per-entity value).
    const scrape = await scrapeText()
    expect(scrape).toContain('llamenos_circuit_breaker_state{name="telephony:ringVolunteers"} 1')
    expect(scrape).toContain('llamenos_circuit_breakers_open{name="telephony:ringVolunteers"} 1')
    expect(scrape).not.toMatch(/telephony:ringVolunteers:/)
    expect(scrape).not.toContain('hub-a')
    expect(scrape).not.toContain('hub-b')
  })

  it('still reports ringing:true for a partial failure — some legs succeeding is not a provider outage', async () => {
    mockAdapter.ringVolunteers.mockResolvedValueOnce(['LEG-1'])
    const services = makeServices({
      onShiftPubkeys: ['pk-1', 'pk-2'],
      allUsers: [makeUser({ pubkey: 'pk-1' }), makeUser({ pubkey: 'pk-2' })],
    })

    const result = await startParallelRinging('CA-partial', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(result).toEqual({ ringing: true, volunteersNotified: 2 })
    expect(await unroutable('telephony-failure')).toBe(unroutableBefore['telephony-failure'])
  })

  it('reports ringing:true (reduced count) when phone legs totally fail but browser/VoIP volunteers were already notified', async () => {
    mockAdapter.ringVolunteers.mockRejectedValue(new AllDialsFailedError(1))
    const services = makeServices({
      onShiftPubkeys: ['pk-phone', 'pk-browser'],
      allUsers: [
        makeUser({ pubkey: 'pk-phone', callPreference: 'phone' }),
        makeUser({ pubkey: 'pk-browser', callPreference: 'browser', phone: null }),
      ],
    })

    const promise = startParallelRinging('CA-mixed', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')
    await vi.runAllTimersAsync()
    const result = await promise

    // Only the browser volunteer was actually reached — the phone volunteer was not.
    expect(result).toEqual({ ringing: true, reason: 'telephony-failure', volunteersNotified: 1 })
  })

  it('does not classify a non-outage ring error as telephony-failure, and still counts browser volunteers already notified', async () => {
    // A generic Error (not AllDialsFailedError / CircuitOpenError) — e.g. the bridge's 500.
    mockAdapter.ringVolunteers.mockRejectedValue(new Error('bridge request failed: 500'))
    const services = makeServices({
      onShiftPubkeys: ['pk-phone', 'pk-browser'],
      allUsers: [
        makeUser({ pubkey: 'pk-phone', callPreference: 'phone' }),
        makeUser({ pubkey: 'pk-browser', callPreference: 'browser', phone: null }),
      ],
    })

    const promise = startParallelRinging('CA-generic', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')
    await vi.runAllTimersAsync()
    const result = await promise

    expect(result).toEqual({ ringing: true, reason: 'error', volunteersNotified: 1 })
    expect(await unroutable('telephony-failure')).toBe(unroutableBefore['telephony-failure'])
    expect(await unroutable('ring-error')).toBe(unroutableBefore['ring-error'])
  })

  it('reports nobody reached when a non-outage ring error hits a phone-only call', async () => {
    mockAdapter.ringVolunteers.mockRejectedValue(new Error('bridge request failed: 500'))
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({ pubkey: 'pk-1' })],
    })

    const promise = startParallelRinging('CA-generic-phone', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')
    await vi.runAllTimersAsync()
    const result = await promise

    expect(result).toEqual({ ringing: false, reason: 'error', volunteersNotified: 0 })
    expect(await unroutable('ring-error')).toBe(unroutableBefore['ring-error'] + 1)
  })
})

// The block above rejects the mocked adapter directly. This one runs the REAL
// SipBridgeAdapter against the bridge's actual total-outage answer (a 502 with the
// machine-readable `all-dials-failed` code), so the worker-side classification and the
// bridge-side protocol cannot drift apart unnoticed (#1136).
describe('startParallelRinging — total PBX outage through the real sip-bridge adapter (#1136)', () => {
  const realFetch = globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
    resetAllCircuitBreakers()
    // Real timers: the adapter signs the request with WebCrypto and the retry backoff
    // (~2s) must elapse for real, which fake timers do not advance reliably.
    const adapter = new AsteriskAdapter('+15550000000', 'https://bridge.example.com', 'secret')
    mockAdapter.ringVolunteers.mockImplementation((params) => adapter.ringVolunteers(params))
    // A fresh Response per call: a body can be read once and the ring is retried.
    globalThis.fetch = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ ok: false, error: 'all-dials-failed', attempted: 1 }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    mockAdapter.ringVolunteers.mockReset().mockResolvedValue([])
  })

  it('reports telephony-failure (not a generic error) and counts the outage', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-1'],
      allUsers: [makeUser({ pubkey: 'pk-1' })],
    })

    const promise = startParallelRinging('CA-pbx-outage', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')
    const result = await promise

    expect(result).toEqual({ ringing: false, reason: 'telephony-failure', volunteersNotified: 0 })
    expect(await unroutable('telephony-failure')).toBe(unroutableBefore['telephony-failure'] + 1)
  })

  it('keeps counting browser volunteers that were already notified', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-phone', 'pk-browser'],
      allUsers: [
        makeUser({ pubkey: 'pk-phone', callPreference: 'phone' }),
        makeUser({ pubkey: 'pk-browser', callPreference: 'browser', phone: null }),
      ],
    })

    const promise = startParallelRinging('CA-pbx-mixed', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')
    const result = await promise

    expect(result).toEqual({ ringing: true, reason: 'telephony-failure', volunteersNotified: 1 })
  })
})

describe('first-pickup-wins: cancelling losing ring legs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('persists the leg SIDs returned by ringVolunteers and the set that was rung (#1176)', async () => {
    mockAdapter.ringVolunteers.mockResolvedValueOnce(['LEG-1', 'LEG-2', 'LEG-3'])
    const services = makeServices({
      onShiftPubkeys: ['pk-1', 'pk-2', 'pk-3'],
      allUsers: ['pk-1', 'pk-2', 'pk-3'].map(pubkey => makeUser({ pubkey })),
    })
    await startParallelRinging('CA-legs', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(services.calls.recordRingLegs).toHaveBeenCalledWith('CA-legs', ['LEG-1', 'LEG-2', 'LEG-3'])
    expect(services.calls.recordRingSet).toHaveBeenCalledWith('CA-legs', {
      volunteers: ['pk-1', 'pk-2', 'pk-3'],
      usedFallback: false,
    })
  })

  it('cancels all but the winner, reading the legs from the call row (#1176)', async () => {
    const services = makeServices({})
    vi.mocked(services.calls.takeRingLegs).mockResolvedValue(['LEG-1', 'LEG-2', 'LEG-3'])

    await cancelLosingLegs(makeEnv(), services, 'hub-1', 'CA-legs', 'LEG-2')

    expect(services.calls.takeRingLegs).toHaveBeenCalledWith('hub-1', 'CA-legs')
    expect(mockAdapter.cancelRinging).toHaveBeenCalledWith(['LEG-1', 'LEG-2', 'LEG-3'], 'LEG-2')
  })

  it('cancels every leg when the winner answered in-app (no winning phone leg)', async () => {
    const services = makeServices({})
    vi.mocked(services.calls.takeRingLegs).mockResolvedValue(['LEG-A', 'LEG-B'])
    await cancelLosingLegs(makeEnv(), services, 'hub-1', 'CA-inapp')
    expect(mockAdapter.cancelRinging).toHaveBeenCalledWith(['LEG-A', 'LEG-B'], undefined)
  })

  it('cancels a call\'s legs at most once', async () => {
    const services = makeServices({})
    // The row is cleared as it is read, so the second take finds nothing.
    vi.mocked(services.calls.takeRingLegs)
      .mockResolvedValueOnce(['LEG-A'])
      .mockResolvedValue([])
    await cancelLosingLegs(makeEnv(), services, 'hub-1', 'CA-once', 'LEG-X')
    await cancelLosingLegs(makeEnv(), services, 'hub-1', 'CA-once', 'LEG-X')
    expect(mockAdapter.cancelRinging).toHaveBeenCalledTimes(1)
  })

  it('does nothing for a call with no recorded legs', async () => {
    await cancelLosingLegs(makeEnv(), makeServices({}), 'hub-1', 'CA-unknown', 'LEG-X')
    expect(mockAdapter.cancelRinging).not.toHaveBeenCalled()
  })

  it('does not fail the answer when the leg read itself fails', async () => {
    const services = makeServices({})
    vi.mocked(services.calls.takeRingLegs).mockRejectedValue(new Error('db down'))
    await expect(cancelLosingLegs(makeEnv(), services, 'hub-1', 'CA-dbdown', 'LEG-X')).resolves.toBeUndefined()
    expect(mockAdapter.cancelRinging).not.toHaveBeenCalled()
  })

  it('does not fail the answer when the provider cancel call throws', async () => {
    const services = makeServices({})
    vi.mocked(services.calls.takeRingLegs).mockResolvedValue(['LEG-A'])
    mockAdapter.cancelRinging.mockRejectedValueOnce(new Error('provider down'))
    await expect(cancelLosingLegs(makeEnv(), services, 'hub-1', 'CA-boom', 'LEG-X')).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Hub isolation (#1037): only people who can act IN THIS HUB ring
// ---------------------------------------------------------------------------

describe('startParallelRinging — hub isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not ring a rostered volunteer who is no longer a member of the hub', async () => {
    const services = makeServices({
      onShiftPubkeys: ['pk-removed', 'pk-member'],
      allUsers: [
        makeUser({ pubkey: 'pk-removed', phone: '+15550000001', hubRoles: [] }),
        makeUser({ pubkey: 'pk-member', phone: '+15550000002' }),
      ],
    })

    await startParallelRinging('CA-iso', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    const rung = mockAdapter.ringVolunteers.mock.calls[0][0].volunteers.map((v: { phone: string }) => v.phone)
    expect(rung).toEqual(['+15550000002'])
  })

  it('does not ring a member of a different hub, nor a non-super-admin global role holder', async () => {
    // callPreference 'both' so a leak would show on every ring path: phone, relay, VoIP push
    const other = makeUser({ pubkey: 'pk-other-hub', callPreference: 'both', hubRoles: [{ hubId: 'hub-2', roleIds: ['role-volunteer'] }] })
    const globalOnly = makeUser({ pubkey: 'pk-global', callPreference: 'both', roles: ['role-volunteer'], hubRoles: [] })
    const services = makeServices({
      onShiftPubkeys: ['pk-other-hub', 'pk-global'],
      allUsers: [other, globalOnly],
    })

    const result = await startParallelRinging('CA-iso2', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    // Neither is eligible in hub-1, so the call is unroutable ...
    expect(result).toEqual({ ringing: false, reason: 'no-available-volunteers', volunteersNotified: 0 })
    // ... and nobody is told a caller is waiting, on any channel.
    expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
    expect(services.calls.createCallToken).not.toHaveBeenCalled()
    expect(publishEvent).not.toHaveBeenCalled()
    expect(dispatchVoipPushFromService).not.toHaveBeenCalled()
    // The call record is still created, in hub-1 only, so the caller can reach
    // voicemail (#1069 registers the call before any volunteer lookup).
    expect(services.calls.addCall).toHaveBeenCalledTimes(1)
    expect(services.calls.addCall).toHaveBeenCalledWith('hub-1', expect.objectContaining({ callId: 'CA-iso2' }))
  })
})

// ---------------------------------------------------------------------------
// In-app ringing (#1188)
// ---------------------------------------------------------------------------

/**
 * A registered in-app endpoint is inert until something sends it an INVITE.
 * A relay event and a VoIP push tell a client a call exists; neither makes the
 * endpoint ring. These pin that the ringing path now dials it — and, as
 * importantly, that it refuses to when the PBX cannot vouch for the
 * registration, when the volunteer asked for phone-only, or when anything
 * about the in-app path fails, because the phone legs must survive all three.
 */
describe('startParallelRinging — in-app legs', () => {
  const ASTERISK = { type: 'asterisk' }
  const PK = 'pk-inapp'
  const AOR = volunteerSipUsername(PK)
  const reachable = listReachableVolunteerEndpoints as unknown as ReturnType<typeof vi.fn>
  const provider = resolveHubTelephonyConfig as unknown as ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    reachable.mockResolvedValue(new Set<string>())
    provider.mockResolvedValue(ASTERISK)
    mockAdapter.ringVolunteers.mockResolvedValue([])
  })

  function servicesWith(users: ReturnType<typeof makeUser>[]) {
    return makeServices({ onShiftPubkeys: users.map(u => u.pubkey), allUsers: users })
  }

  const ringArgs = () => mockAdapter.ringVolunteers.mock.calls[0][0] as {
    volunteers: Array<{ phone: string; callToken: string }>
    appTargets?: Array<{ sipEndpoint: string; callToken: string }>
    pushRef?: string
  }

  it('hands the adapter the call\'s push ref, the value its VoIP push carries as call-id (#1019)', async () => {
    // The in-app leg's SIP Call-ID is minted by the PBX; the push ref is the only value the
    // INVITE and the push share, so it is what lets the app tell which call is ringing.
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set([AOR]))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone', 'leg-app'])

    await startParallelRinging('CA-app-ref', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(ringArgs().pushRef).toBe('push-ref-test')
  })

  it('dials the registered AOR as well as the phone, for a volunteer who has both', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set([AOR]))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone', 'leg-app'])
    const services = servicesWith([vol])
    ;(services.calls.createCallToken as unknown as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('token-phone')
      .mockResolvedValueOnce('token-app')

    await startParallelRinging('CA-app-1', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    // Both legs, in one adapter call, so both land in the one
    // first-pickup-wins registry and the loser is cancelled either way.
    const args = ringArgs()
    expect(args.volunteers).toEqual([{ phone: '+15550001111', callToken: 'token-phone' }])
    // A distinct token per leg: /user-answer resolves the token to decide,
    // atomically, which of this volunteer's two legs won.
    expect(args.appTargets).toEqual([{ sipEndpoint: volunteerRingEndpoint(AOR), callToken: 'token-app' }])
    expect(services.calls.createCallToken).toHaveBeenCalledTimes(2)
  })

  it('does not dial a volunteer who is scheduled but has not clocked in', async () => {
    // The operator's rule — ring = scheduled_now ∩ clocked_in — is inherited
    // from `available`, not re-derived for the in-app path. Reachability is
    // deliberately a yes here: the only thing keeping the INVITE away is the
    // missing clock-in.
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set([AOR]))
    const services = makeServices({
      onShiftPubkeys: [PK],
      clockedInPubkeys: [],
      fallbackPubkeys: [],
      allUsers: [vol],
    })

    const result = await startParallelRinging('CA-app-shift', '+15551234567', 'http://localhost', makeEnv(), services, 'hub-1')

    expect(result).toEqual({ ringing: false, reason: 'no-volunteers', volunteersNotified: 0 })
    expect(mockAdapter.ringVolunteers).not.toHaveBeenCalled()
    expect(reachable).not.toHaveBeenCalled()
  })

  it('rings a volunteer who has no phone at all — the whole point of in-app', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'browser', phone: null })
    reachable.mockResolvedValue(new Set([AOR]))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-app'])

    const result = await startParallelRinging('CA-app-2', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    const args = ringArgs()
    expect(args.volunteers).toEqual([])
    expect(args.appTargets).toEqual([{ sipEndpoint: volunteerRingEndpoint(AOR), callToken: expect.any(String) }])
  })

  it.each(['phone', 'both'])(
    'never places a PSTN leg for a user stored with no phone (\'\'), preference %s, while the in-app leg still rings (#3556)',
    async (callPreference) => {
      // `''` is what a user created without a phone is stored with. It must not become a
      // phone leg (a call to nothing), and must not cost a `both` user their in-app ring.
      const noPhone = makeUser({ pubkey: PK, callPreference, phone: '' })
      const withPhone = makeUser({ pubkey: 'pk-withphone', callPreference: 'phone', phone: '+15550002222' })
      reachable.mockResolvedValue(new Set([AOR]))
      mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone', 'leg-app'])

      await startParallelRinging('CA-app-nophone', '+15551234567', 'http://localhost', makeEnv(), servicesWith([noPhone, withPhone]), 'hub-1')

      const args = ringArgs()
      expect(args.volunteers.map(v => v.phone)).toEqual(['+15550002222'])
      expect(args.appTargets).toEqual(
        callPreference === 'both'
          ? [{ sipEndpoint: volunteerRingEndpoint(AOR), callToken: expect.any(String) }]
          : [],
      )
    },
  )

  it('does not dial a volunteer the PBX has no reachable registration for', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set(['vol_somebodyelse00']))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    await startParallelRinging('CA-app-3', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    // Their phone still rings. An INVITE to an endpoint with no live contact
    // would ring nobody while looking, to the caller, exactly like ringing.
    expect(ringArgs().volunteers.map(v => v.phone)).toEqual(['+15550001111'])
    expect(ringArgs().appTargets).toEqual([])
  })

  it('does not dial a volunteer who asked for phone-only, however reachable they are', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'phone', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set([AOR]))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    await startParallelRinging('CA-app-4', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(ringArgs().appTargets).toEqual([])
  })

  it('does not dial anyone in-app when the hub is on a vendor provider', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set([AOR]))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    provider.mockResolvedValue({ type: 'twilio' })

    await startParallelRinging('CA-app-5', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    // No vendor hosts a per-volunteer AOR (#1203), so the PBX is never asked
    // and no vendor adapter is ever handed an in-app target.
    expect(reachable).not.toHaveBeenCalled()
    expect(ringArgs().appTargets).toEqual([])
  })

  it('still rings phones, loudly, when the PBX will not report endpoint state', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockRejectedValue(new Error('ARI unreachable'))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    const result = await startParallelRinging('CA-app-6', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    expect(ringArgs().volunteers.map(v => v.phone)).toEqual(['+15550001111'])
    expect(ringArgs().appTargets).toEqual([])
    // Not silent: registered volunteers are not being rung in-app.
    expect(incCounter).toHaveBeenCalledWith('llamenos_inapp_ring_errors_total', { reason: 'reachability' })
  })

  it('still rings phones when the provider configuration itself cannot be read', async () => {
    // The in-app path runs inside the ring that places the phone legs. PSTN
    // ringing works today, and nothing here may cost a volunteer their phone
    // call — so this path is total, not merely careful.
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    provider.mockRejectedValue(new Error('settings unavailable'))
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    const result = await startParallelRinging('CA-app-9', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(result).toEqual({ ringing: true, volunteersNotified: 1 })
    expect(ringArgs().volunteers.map(v => v.phone)).toEqual(['+15550001111'])
    expect(ringArgs().appTargets).toEqual([])
    expect(incCounter).toHaveBeenCalledWith('llamenos_inapp_ring_errors_total', { reason: 'reachability' })
  })

  it('counts an INVITE the PBX refused instead of letting the leg vanish', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'both', phone: '+15550001111' })
    reachable.mockResolvedValue(new Set([AOR]))
    // Two legs asked for, one originated: the in-app INVITE was refused.
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    await startParallelRinging('CA-app-7', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(incCounter).toHaveBeenCalledWith('llamenos_ring_legs_refused_total', { reason: 'originate-failed' })
  })

  it('leaves a phone-only ring exactly as it was — no in-app field, no PBX query', async () => {
    const vol = makeUser({ pubkey: PK, callPreference: 'phone', phone: '+15550001111' })
    provider.mockResolvedValue(null)
    mockAdapter.ringVolunteers.mockResolvedValue(['leg-phone'])

    await startParallelRinging('CA-app-8', '+15551234567', 'http://localhost', makeEnv(), servicesWith([vol]), 'hub-1')

    expect(reachable).not.toHaveBeenCalled()
    expect(ringArgs().appTargets).toEqual([])
    expect(incCounter).not.toHaveBeenCalledWith('llamenos_ring_legs_refused_total', expect.anything())
  })
})

/**
 * `POST /calls/:id/answer` is a database write that connects nobody, so it may claim a
 * call only for a volunteer the caller can actually be bridged to in the app (#2168).
 */
describe('canAnswerInApp', () => {
  const PK = 'pk-answer'
  const AOR = volunteerSipUsername(PK)
  const reachable = listReachableVolunteerEndpoints as unknown as ReturnType<typeof vi.fn>
  const provider = resolveHubTelephonyConfig as unknown as ReturnType<typeof vi.fn>
  const ask = (callPreference: string) =>
    canAnswerInApp(makeEnv(), makeServices({ onShiftPubkeys: [PK], allUsers: [] }), 'hub-1', makeUser({ pubkey: PK, callPreference }) as never)

  beforeEach(() => {
    vi.clearAllMocks()
    reachable.mockResolvedValue(new Set<string>())
    provider.mockResolvedValue({ type: 'asterisk' })
  })

  it('is true for a volunteer whose app is registered on our PBX and who asked to be reached there', async () => {
    reachable.mockResolvedValue(new Set([AOR]))
    expect(await ask('both')).toBe(true)
    expect(await ask('browser')).toBe(true)
  })

  it('is false for a phone-only volunteer, however reachable their app is', async () => {
    reachable.mockResolvedValue(new Set([AOR]))
    expect(await ask('phone')).toBe(false)
  })

  it('is false when the app is not registered on the PBX', async () => {
    expect(await ask('both')).toBe(false)
  })

  it('is false on a hub whose provider is a cloud vendor — nobody there has an in-app leg', async () => {
    provider.mockResolvedValue({ type: 'twilio' })
    reachable.mockResolvedValue(new Set([AOR]))
    expect(await ask('both')).toBe(false)
    expect(reachable).not.toHaveBeenCalled()
  })

  it('is false when the hub has no telephony provider at all', async () => {
    provider.mockResolvedValue(null)
    expect(await ask('both')).toBe(false)
  })

  it('is false, not a throw, when the PBX cannot be asked', async () => {
    reachable.mockRejectedValue(new Error('PBX down'))
    expect(await ask('both')).toBe(false)
  })

  it('is true on the mock provider for any volunteer: a simulated call has no phone leg to answer instead', async () => {
    provider.mockResolvedValue({ type: 'mock' })
    expect(await ask('phone')).toBe(true)
  })
})
