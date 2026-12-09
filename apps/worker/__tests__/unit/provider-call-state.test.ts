/**
 * `TelephonyAdapter.getCallState` (#3510) — what each provider's call-status
 * lookup is read as.
 *
 * The contract is asymmetric: `ended` only on the provider's positive statement
 * that the call is over, `live` when it says the call is up, and a REJECTION for
 * everything else. Settling a call that is still live frees a volunteer who is
 * talking to a caller, so every case below that is not a documented terminal
 * answer must reject — a 404, a 5xx, an unknown status string, a body that says
 * nothing — and the table pins that per provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderCallState, TelephonyAdapter } from '../../telephony/adapter'
import { TwilioAdapter } from '../../telephony/twilio'
import { SignalWireAdapter } from '../../telephony/signalwire'
import { VonageAdapter } from '../../telephony/vonage'
import { PlivoAdapter } from '../../telephony/plivo'
import { TelnyxAdapter } from '../../telephony/telnyx'
import { BandwidthAdapter } from '../../telephony/bandwidth'
import { AsteriskAdapter } from '../../telephony/asterisk'
import { FreeSwitchAdapter } from '../../telephony/freeswitch'
import { MockTelephonyAdapter } from '../../telephony/mock'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** One provider: how to build its adapter, and what its status lookup answers. */
interface ProviderCase {
  name: string
  adapter: () => TelephonyAdapter
  /** The URL(s) the lookup is expected to GET, in order. */
  urls: (sid: string) => string[]
  /** Responses that mean the call is up. */
  live: Response[][]
  /** Responses that mean it is over, with the end time they report. */
  ended: Array<{ responses: Response[]; endedAt?: string }>
  /** Responses that mean NOTHING — each must reject, never read as ended. */
  inconclusive: Array<{ why: string; responses: Response[] }>
}

const ISO = '2026-12-09T10:15:30.000Z'

const twilioLike = (base: string, build: () => TelephonyAdapter): ProviderCase => ({
  name: base,
  adapter: build,
  urls: (sid) => [`${base === 'twilio' ? 'https://api.twilio.com/2010-04-01/Accounts/AC1234567890' : 'https://myspace.signalwire.com/api/laml/2010-04-01/Accounts/11111111-2222-3333-4444-555555555555'}/Calls/${sid}.json`],
  live: [
    [json({ status: 'queued' })],
    [json({ status: 'ringing' })],
    [json({ status: 'in-progress' })],
  ],
  ended: [
    { responses: [json({ status: 'completed', end_time: ISO })], endedAt: ISO },
    { responses: [json({ status: 'busy', end_time: null })] },
    { responses: [json({ status: 'failed' })] },
    { responses: [json({ status: 'no-answer' })] },
    { responses: [json({ status: 'canceled' })] },
  ],
  inconclusive: [
    { why: '404 — the log is retained, so a missing call is a wrong lookup', responses: [json({ code: 20404 }, 404)] },
    { why: '500', responses: [new Response('boom', { status: 500 })] },
    { why: '401', responses: [new Response('no', { status: 401 })] },
    { why: 'an unknown status', responses: [json({ status: 'teleporting' })] },
    { why: 'no status', responses: [json({})] },
    { why: 'a non-JSON body', responses: [new Response('<html>', { status: 200 })] },
    { why: 'a JSON array', responses: [json([])] },
  ],
})

const CASES: ProviderCase[] = [
  twilioLike('twilio', () => new TwilioAdapter('AC1234567890', 'auth-token', '+15551234567')),
  twilioLike(
    'signalwire',
    () => new SignalWireAdapter('11111111-2222-3333-4444-555555555555', 'tok', '+15551234567', 'myspace'),
  ),
  {
    name: 'vonage',
    adapter: () => new VonageAdapter('key', 'secret', 'app-id', '+15551234567'),
    urls: (sid) => [`https://api.nexmo.com/v1/calls/${sid}`],
    live: [
      [json({ status: 'started' })],
      [json({ status: 'ringing' })],
      [json({ status: 'answered' })],
      [json({ status: 'machine' })],
    ],
    ended: [
      { responses: [json({ status: 'completed', end_time: ISO })], endedAt: ISO },
      { responses: [json({ status: 'busy' })] },
      { responses: [json({ status: 'cancelled' })] },
      { responses: [json({ status: 'failed' })] },
      { responses: [json({ status: 'rejected' })] },
      { responses: [json({ status: 'timeout' })] },
      { responses: [json({ status: 'unanswered' })] },
    ],
    inconclusive: [
      { why: '404', responses: [json({}, 404)] },
      { why: '503', responses: [new Response('', { status: 503 })] },
      { why: 'an unknown status', responses: [json({ status: 'mystery' })] },
      { why: 'no status', responses: [json({})] },
    ],
  },
  {
    name: 'plivo',
    adapter: () => new PlivoAdapter('MAAUTHID', 'token', '+15551234567'),
    urls: (sid) => [
      `https://api.plivo.com/v1/Account/MAAUTHID/Call/${sid}/?status=live`,
      `https://api.plivo.com/v1/Account/MAAUTHID/Call/${sid}/`,
    ],
    live: [[json({ call_status: 'in-progress' })]],
    ended: [
      // Not live, and the CDR names how it ended.
      { responses: [json({}, 404), json({ end_time: ISO, hangup_cause_name: 'Normal Hangup' })], endedAt: ISO },
      { responses: [json({}, 404), json({ hangup_cause_name: 'Normal Hangup' })] },
    ],
    inconclusive: [
      { why: 'not live and no CDR yet (the record can lag the hangup)', responses: [json({}, 404), json({}, 404)] },
      { why: 'a 500 on the live lookup', responses: [new Response('', { status: 500 })] },
      { why: 'not live and the CDR lookup fails', responses: [json({}, 404), new Response('', { status: 502 })] },
      { why: 'not live and a CDR that names no end', responses: [json({}, 404), json({ call_uuid: 'x' })] },
    ],
  },
  {
    name: 'telnyx',
    adapter: () => new TelnyxAdapter('KEY', 'conn-1', '+15551234567'),
    urls: (sid) => [`https://api.telnyx.com/v2/calls/${sid}`],
    live: [[json({ data: { is_alive: true } })]],
    ended: [{ responses: [json({ data: { is_alive: false, end_time: ISO } })], endedAt: ISO }],
    inconclusive: [
      {
        why: '404 — status lives only 10 minutes after the end, but it is also what a wrong id answers',
        responses: [json({ errors: [{ detail: 'Resource not found' }] }, 404)],
      },
      { why: '500', responses: [new Response('', { status: 500 })] },
      { why: 'no is_alive', responses: [json({ data: {} })] },
      { why: 'no data', responses: [json({})] },
    ],
  },
  {
    name: 'bandwidth',
    adapter: () => new BandwidthAdapter('acct', 'token', 'secret', 'app', '+15551234567'),
    urls: (sid) => [`https://voice.bandwidth.com/api/v2/accounts/acct/calls/${sid}`],
    live: [[json({ state: 'active' })]],
    ended: [
      { responses: [json({ state: 'disconnected', endTime: ISO, disconnectCause: 'hangup' })], endedAt: ISO },
    ],
    inconclusive: [
      { why: '404 — a hung-up call is kept for 7 days, so a missing one is a wrong lookup', responses: [json({}, 404)] },
      { why: '500', responses: [new Response('', { status: 500 })] },
      { why: 'a state it cannot vouch for', responses: [json({ state: 'initiated' })] },
      { why: 'no state', responses: [json({})] },
    ],
  },
]

describe('getCallState (#3510)', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const SID = 'CA0123456789abcdef'
  const called = () => fetchMock.mock.calls.map(([url]) => String(url))
  const methods = () => fetchMock.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method)

  for (const provider of CASES) {
    describe(provider.name, () => {
      it('asks the provider with a GET at its documented route — and never writes', async () => {
        const [first] = provider.live
        for (const response of first) fetchMock.mockResolvedValueOnce(response.clone())
        await provider.adapter().getCallState!(SID)
        expect(called()).toEqual(provider.urls(SID).slice(0, called().length))
        expect(new Set(methods())).toEqual(new Set(['GET']))
      })

      it.each(provider.live.map((responses, i) => [i, responses] as const))('reads a live answer (%i) as live', async (_i, responses) => {
        for (const response of responses) fetchMock.mockResolvedValueOnce(response.clone())
        await expect(provider.adapter().getCallState!(SID)).resolves.toEqual({ state: 'live' })
      })

      it.each(provider.ended.map((e, i) => [i, e] as const))('reads a terminal answer (%i) as ended', async (_i, { responses, endedAt }) => {
        for (const response of responses) fetchMock.mockResolvedValueOnce(response.clone())
        const state: ProviderCallState = await provider.adapter().getCallState!(SID)
        expect(state.state).toBe('ended')
        if (state.state !== 'ended') return
        if (endedAt) expect(state.endedAt?.toISOString()).toBe(new Date(endedAt).toISOString())
        else expect(state.endedAt).toBeUndefined()
      })

      it.each(provider.inconclusive.map((c) => [c.why, c.responses] as const))('REJECTS on %s — never read as ended', async (_why, responses) => {
        for (const response of responses) fetchMock.mockResolvedValueOnce(response.clone())
        await expect(provider.adapter().getCallState!(SID)).rejects.toThrow()
      })

      it('rejects when the provider cannot be reached', async () => {
        fetchMock.mockRejectedValue(new Error('network down'))
        await expect(provider.adapter().getCallState!(SID)).rejects.toThrow()
      })
    })
  }
})

/**
 * An adapter with no status lookup is a DECISION, not an omission: the calls
 * service leaves its in-progress calls to the provider's callback and the TTL.
 * This pins which adapters those are, so a new adapter has to pick a side — add
 * it to one list or the other — instead of silently landing in the unreconciled
 * group.
 */
describe('which adapters can be asked about a call (#3510)', () => {
  const WITH_LOOKUP = [TwilioAdapter, SignalWireAdapter, VonageAdapter, PlivoAdapter, TelnyxAdapter, BandwidthAdapter]
  // The SIP bridge's REST surface has no per-channel lookup (its `/status` reports counts only), and the
  // bridge reconciles its own tracked calls against the PBX when the PBX connection comes back. The
  // mock provider has no remote side to ask.
  const WITHOUT_LOOKUP = [AsteriskAdapter, FreeSwitchAdapter, MockTelephonyAdapter]

  it.each(WITH_LOOKUP.map((c) => [c.name, c] as const))('%s implements getCallState', (_name, adapter) => {
    expect(typeof adapter.prototype.getCallState).toBe('function')
  })

  it.each(WITHOUT_LOOKUP.map((c) => [c.name, c] as const))('%s has no getCallState, so its calls are never reconciled', (_name, adapter) => {
    expect('getCallState' in adapter.prototype).toBe(false)
  })
})
