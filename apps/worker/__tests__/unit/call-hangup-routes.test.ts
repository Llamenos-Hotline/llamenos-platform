/**
 * In-app "Hang up" and "Ban & hang up" must disconnect the caller AT THE PROVIDER
 * (TelephonyAdapter.hangupCall), before the active call record is ended, and the
 * reported outcome must be what actually happened.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import calls from '@worker/routes/calls'
import { MockTelephonyAdapter } from '@worker/telephony/mock'
import { ServiceError } from '@worker/services/service-error'
import { sealCallerNumber } from '@worker/lib/crypto'
import type { AppEnv } from '@worker/types'

const PUBKEY = 'a'.repeat(64)
const HUB = 'hub-1'

const adapterRef: { current: MockTelephonyAdapter | null } = { current: null }

vi.mock('@worker/lib/service-factories', () => ({
  getTelephonyFromService: vi.fn(async () => adapterRef.current),
  getHubTelephonyFromService: vi.fn(async () => adapterRef.current),
}))

function mockAdapter(): MockTelephonyAdapter {
  if (!adapterRef.current) throw new Error('test expects a mock adapter')
  return adapterRef.current
}

function makeMock() {
  return new MockTelephonyAdapter(
    { ENVIRONMENT: 'development', DEV_ROUTES_ENABLED: 'true', DEV_RESET_SECRET: 'a'.repeat(32) },
    '+15555550100',
  )
}

const TEST_KEK = 'c'.repeat(64) // gitleaks:allow

const STARTED_AT = new Date('2026-10-03T12:00:00.000Z')

const activeCall = {
  callId: 'CA-caller-1',
  hubId: HUB,
  answeredBy: PUBKEY,
  callerNumberSealed: sealCallerNumber('+15554567890', 'CA-caller-1', TEST_KEK),
  status: 'in-progress',
  startedAt: STARTED_AT,
}

// A call_records row as the table defines it: started_at and encrypted_content are
// NOT NULL. The routes project these onto `callRecordResponseSchema`, so a mock that
// omits them would make the projection throw where the real row never could.
const endedRecord = {
  callId: activeCall.callId,
  hubId: HUB,
  answeredBy: PUBKEY,
  startedAt: STARTED_AT,
  endedAt: new Date('2026-10-03T12:04:00.000Z'),
  duration: 240,
  status: 'completed',
  encryptedContent: 'enc',
  adminEnvelopes: [],
}

function setup() {
  const order: string[] = []
  const callsSvc = {
    getActiveCallById: vi.fn().mockResolvedValue(activeCall),
    getActiveCallByCallId: vi.fn().mockResolvedValue(activeCall),
    getCallRecord: vi.fn().mockResolvedValue(endedRecord),
    endCall: vi.fn(async () => {
      order.push('endCall')
      return endedRecord
    }),
  }
  const services = {
    calls: callsSvc,
    records: { addBan: vi.fn().mockResolvedValue(undefined) },
    audit: { log: vi.fn().mockResolvedValue(undefined) },
    settings: {},
  }

  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', PUBKEY)
    c.set('permissions', ['*'])
    c.set('services', services as unknown as AppEnv['Variables']['services'])
    c.set('allRoles', [])
    c.set('requestId', 'req-1')
    c.set('hubId', HUB)
    c.env = { SERVER_KEK: TEST_KEK, BAN_HASH_KEY: 'b'.repeat(64) } as AppEnv['Bindings']
    await next()
  })
  app.route('/', calls)
  return { app, callsSvc, services, order }
}

// A ban's reason is sealed on the client or absent (#2191); these tests are about the hang-up,
// so the ban carries none. A plaintext `reason` is refused — see the last test below.
const post = (app: Hono<AppEnv>, path: string, body: Record<string, unknown> = {}) =>
  app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('provider hang-up on in-app call actions', () => {
  beforeEach(() => {
    adapterRef.current = makeMock()
  })

  describe('POST /:callId/hangup', () => {
    it('drops the caller leg at the provider before ending the record', async () => {
      const { app, callsSvc, order } = setup()
      const adapter = mockAdapter()
      const realHangup = adapter.hangupCall.bind(adapter)
      adapter.hangupCall = async (sid) => {
        order.push('hangupCall')
        await realHangup(sid)
      }

      const res = await post(app, '/CA-caller-1/hangup')

      expect(res.status).toBe(200)
      expect(adapter.actions).toEqual([{ type: 'hangup', callSid: 'CA-caller-1' }])
      expect(order).toEqual(['hangupCall', 'endCall'])
      expect(callsSvc.endCall).toHaveBeenCalledWith(HUB, 'CA-caller-1')
    })

    it('keeps the call active and returns 502 when the provider cannot disconnect the caller', async () => {
      const { app, callsSvc } = setup()
      mockAdapter().hangupCall = vi.fn().mockRejectedValue(new Error('Twilio hangup failed: 500'))

      const res = await post(app, '/CA-caller-1/hangup')

      expect(res.status).toBe(502)
      expect(callsSvc.endCall).not.toHaveBeenCalled()
    })

    it('returns the finished record when the provider callback already ended the call', async () => {
      const { app, callsSvc } = setup()
      callsSvc.endCall.mockRejectedValue(new ServiceError(404, 'Call not found'))

      const res = await post(app, '/CA-caller-1/hangup')

      expect(res.status).toBe(200)
      expect((await res.json()).call.id).toBe('CA-caller-1')
      expect(mockAdapter().actions).toEqual([{ type: 'hangup', callSid: 'CA-caller-1' }])
    })

    it('still ends the record when no telephony provider is configured (nothing to disconnect)', async () => {
      adapterRef.current = null
      const { app, callsSvc } = setup()

      const res = await post(app, '/CA-caller-1/hangup')

      expect(res.status).toBe(200)
      expect(callsSvc.endCall).toHaveBeenCalledWith(HUB, 'CA-caller-1')
    })
  })

  describe('POST /:callId/ban', () => {
    it('bans, disconnects the caller at the provider, then ends the record', async () => {
      const { app, services, order } = setup()
      const adapter = mockAdapter()
      const realHangup = adapter.hangupCall.bind(adapter)
      adapter.hangupCall = async (sid) => {
        order.push('hangupCall')
        await realHangup(sid)
      }

      const res = await post(app, '/CA-caller-1/ban')

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ banned: true, hungUp: true })
      expect(services.records.addBan).toHaveBeenCalledTimes(1)
      expect(adapter.actions).toEqual([{ type: 'hangup', callSid: 'CA-caller-1' }])
      expect(order).toEqual(['hangupCall', 'endCall'])
    })

    it('reports hungUp:false and keeps the call active when the provider disconnect fails', async () => {
      const { app, callsSvc, services } = setup()
      mockAdapter().hangupCall = vi.fn().mockRejectedValue(new Error('provider unreachable'))

      const res = await post(app, '/CA-caller-1/ban')

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ banned: true, hungUp: false })
      expect(services.records.addBan).toHaveBeenCalledTimes(1)
      expect(callsSvc.endCall).not.toHaveBeenCalled()
    })

    it('refuses a plaintext reason without banning or hanging up (#2191)', async () => {
      const { app, callsSvc, services } = setup()
      const adapter = mockAdapter()

      const res = await post(app, '/CA-caller-1/ban', { reason: 'abusive' })

      expect(res.status).toBe(400)
      expect(services.records.addBan).not.toHaveBeenCalled()
      expect(adapter.actions).toEqual([])
      expect(callsSvc.endCall).not.toHaveBeenCalled()
    })
  })
})
