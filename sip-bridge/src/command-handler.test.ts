import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AllRingLegsFailedError, CommandHandler, RING_ALL_DIALS_FAILED, legStatusFromCause, ringEndpoint, ringResponse } from './command-handler'
import { type BridgeClient, type BridgeEvent, type OriginateParams, newBridgeLegId } from './bridge-client'
import type { WebhookSender } from './webhook-sender'
import type { BridgeCommand, BridgeConfig, WebhookPayload } from './types'
import { logger } from './logger'

// ---- Fake BridgeClient: records every call, hands out predictable IDs ----

interface Call {
  method: string
  args: unknown[]
}

function fakeClient() {
  const calls: Call[] = []
  let seq = 0
  const track =
    (method: string, result?: () => unknown) =>
    async (...args: unknown[]) => {
      calls.push({ method, args })
      return result?.()
    }
  const client: BridgeClient = {
    connect: track('connect') as BridgeClient['connect'],
    disconnect: () => {},
    isConnected: () => true,
    onEvent: () => {},
    offEvent: () => {},
    originate: track('originate') as BridgeClient['originate'],
    hangup: track('hangup') as BridgeClient['hangup'],
    answer: track('answer') as BridgeClient['answer'],
    bridge: track('bridge', () => 'bridge-1') as BridgeClient['bridge'],
    destroyBridge: track('destroyBridge') as BridgeClient['destroyBridge'],
    playMedia: track('playMedia', () => `pb-${++seq}`) as BridgeClient['playMedia'],
    stopPlayback: track('stopPlayback') as BridgeClient['stopPlayback'],
    startMoh: track('startMoh') as BridgeClient['startMoh'],
    stopMoh: track('stopMoh') as BridgeClient['stopMoh'],
    recordChannel: track('recordChannel') as BridgeClient['recordChannel'],
    recordBridge: track('recordBridge') as BridgeClient['recordBridge'],
    stopRecording: track('stopRecording') as BridgeClient['stopRecording'],
    getRecordingFile: track('getRecordingFile', () => null) as BridgeClient['getRecordingFile'],
    deleteRecording: track('deleteRecording') as BridgeClient['deleteRecording'],
    setChannelVar: track('setChannelVar') as BridgeClient['setChannelVar'],
    getChannelVar: track('getChannelVar', () => '') as BridgeClient['getChannelVar'],
    healthCheck: track('healthCheck', () => ({ ok: true, latencyMs: 1 })) as BridgeClient['healthCheck'],
    listChannels: track('listChannels', () => []) as BridgeClient['listChannels'],
    listBridges: track('listBridges', () => []) as BridgeClient['listBridges'],
  }
  const of = (method: string) => calls.filter((c) => c.method === method).map((c) => c.args)
  return { client, calls, of }
}

// ---- Fake worker: answers each route with scripted commands (null = refuse) ----

interface Sent {
  path: string
  payload: WebhookPayload
  query?: Record<string, string>
}

function fakeWorker() {
  const sent: Sent[] = []
  const replies = new Map<string, BridgeCommand[] | null>()
  const webhook = {
    sendWebhookForCommands: async (path: string, payload: WebhookPayload, query?: Record<string, string>) => {
      sent.push({ path, payload, query })
      const reply = replies.get(path)
      return reply === undefined ? [] : reply
    },
  } as unknown as WebhookSender
  return {
    webhook,
    sent,
    reply(path: string, commands: BridgeCommand[] | null) {
      replies.set(path, commands)
    },
    to: (path: string) => sent.filter((s) => s.path === path),
  }
}

const config: BridgeConfig = {
  pbxType: 'asterisk',
  ariUrl: '',
  ariRestUrl: '',
  ariUsername: '',
  ariPassword: '',
  eslHost: '',
  eslPort: 8021,
  eslPassword: '',
  kamailioJsonrpcUrl: '',
  workerWebhookUrl: 'http://worker:3000',
  bridgeSecret: 'secret',
  bridgePort: 3000,
  bridgeHost: '0.0.0.0',
  stasisApp: 'llamenos',
  connectionTimeoutMs: 300_000,
}

const CALLER = 'caller-1'
const ts = '2026-09-29T00:00:00.000Z'
const CONTEXT = { callSid: CALLER, lang: 'es', hub: 'hub-1' }

const incoming = (channelId = CALLER, args: string[] = []): BridgeEvent => ({
  type: 'channel_create',
  channelId,
  callerNumber: '+15557770001',
  calledNumber: '+15550100',
  args,
  timestamp: ts,
})
/** An incoming call from `callerNumber` that arrived on the hotline number `calledNumber` */
const incomingOn = (channelId: string, callerNumber: string, calledNumber: string): BridgeEvent => ({
  type: 'channel_create',
  channelId,
  callerNumber,
  calledNumber,
  args: [],
  timestamp: ts,
})
const answered = (legId: string, token: string, parent = CALLER): BridgeEvent => ({
  type: 'channel_create',
  channelId: legId,
  callerNumber: '+15557770001',
  calledNumber: 's',
  args: ['dialed', parent, token],
  timestamp: ts,
})
/** The leg IDs the bridge chose, in the order it originated them */
const legIds = (originated: unknown[][]): string[] => originated.map(([opts]) => (opts as OriginateParams).channelId)
const LEG_ID = expect.stringMatching(/^llamenos-leg-[0-9a-f]{32}$/)
const hangup = (channelId: string, cause = 16): BridgeEvent => ({ type: 'channel_hangup', channelId, cause, causeText: '', timestamp: ts })
const dtmf = (digit: string, channelId = CALLER): BridgeEvent => ({ type: 'dtmf_received', channelId, digit, durationMs: 100, timestamp: ts })
const playbackDone = (playbackId: string, channelId = CALLER, failed = false): BridgeEvent => ({
  type: 'playback_finished',
  channelId,
  playbackId,
  failed,
  media: 'sound:http://app:3000/api/ivr-audio/rateLimited/es?exp=1&sig=secret',
  timestamp: ts,
})

const queueCmd: BridgeCommand = { action: 'queue', queueName: CALLER, waitMusicEvent: 'wait_music', exitEvent: 'queue_exit', metadata: CONTEXT }

describe('CommandHandler', () => {
  let pbx: ReturnType<typeof fakeClient>
  let worker: ReturnType<typeof fakeWorker>
  let handler: CommandHandler

  beforeEach(() => {
    vi.useFakeTimers()
    pbx = fakeClient()
    worker = fakeWorker()
    handler = new CommandHandler(pbx.client, worker.webhook, config)
  })

  afterEach(() => {
    handler.dispose()
    vi.useRealTimers()
  })

  /** A caller whose incoming webhook answered with a queue: they are holding, volunteers can be rung */
  async function queuedCaller(): Promise<void> {
    worker.reply('/api/telephony/incoming', [queueCmd])
    await handler.handleEvent(incoming())
  }

  describe('an incoming call', () => {
    it('is answered and announced to the worker, whose commands run on that channel', async () => {
      worker.reply('/api/telephony/incoming', [{ action: 'play', url: 'https://hub/audio/greeting.mp3' }])

      await handler.handleEvent(incoming())

      expect(pbx.of('answer')).toEqual([[CALLER]])
      expect(worker.to('/api/telephony/incoming')).toEqual([
        {
          path: '/api/telephony/incoming',
          payload: { event: 'incoming', channelId: CALLER, callerNumber: '+15557770001', calledNumber: '+15550100' },
          query: undefined,
        },
      ])
      // Remote audio is a `sound:` URI with the URL; a bare URL is not a valid ARI media URI.
      expect(pbx.of('playMedia')).toEqual([[CALLER, 'sound:https://hub/audio/greeting.mp3', expect.stringMatching(/^prompt-/)]])
    })

    it('is hung up when the worker refuses or cannot be reached — never left in silence', async () => {
      worker.reply('/api/telephony/incoming', null)
      await handler.handleEvent(incoming())
      expect(pbx.of('hangup')).toEqual([[CALLER]])
      expect(handler.getStatus().activeCalls).toBe(1) // until its hangup event arrives
      await handler.handleEvent(hangup(CALLER))
      expect(handler.getStatus().activeCalls).toBe(0)
    })

    it('reports a prompt the PBX could not play, without its signature, and still moves on', async () => {
      const errors = vi.spyOn(logger, 'error').mockImplementation(() => {})
      worker.reply('/api/telephony/incoming', [
        { action: 'play', url: 'http://app:3000/api/ivr-audio/rateLimited/es?exp=1&sig=secret' },
        { action: 'hangup' },
      ])
      await handler.handleEvent(incoming())
      await handler.handleEvent(playbackDone('pb-1', CALLER, true))

      expect(pbx.of('hangup')).toEqual([[CALLER]])
      const logged = errors.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(logged).toContain('the caller heard nothing: sound:http://app:3000/api/ivr-audio/rateLimited/es')
      expect(logged).not.toContain('secret')
      errors.mockRestore()
    })

    it('does not report a prompt the caller cut off by hanging up', async () => {
      const errors = vi.spyOn(logger, 'error').mockImplementation(() => {})
      worker.reply('/api/telephony/incoming', [{ action: 'play', url: 'http://app:3000/api/ivr-audio/greeting/es?exp=1&sig=secret' }])
      await handler.handleEvent(incoming())
      await handler.handleEvent({ type: 'hangup_requested', channelId: CALLER, timestamp: ts })
      await handler.handleEvent(playbackDone('pb-1', CALLER, true))
      expect(errors.mock.calls.map((args) => args.join(' ')).join('\n')).not.toContain('Prompt failed')
      errors.mockRestore()
    })

    it('plays a prompt to the end before hanging up, so a turned-away caller hears why', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'play', url: 'http://app:3000/api/ivr-audio/rateLimited/es' },
        { action: 'hangup' },
      ])
      await handler.handleEvent(incoming())
      expect(pbx.of('playMedia')).toHaveLength(1)
      expect(pbx.of('hangup')).toEqual([])

      await handler.handleEvent(playbackDone('pb-1'))
      expect(pbx.of('hangup')).toEqual([[CALLER]])
    })

    it('hangs up at once when nothing is playing', async () => {
      worker.reply('/api/telephony/incoming', [{ action: 'hangup' }])
      await handler.handleEvent(incoming())
      expect(pbx.of('hangup')).toEqual([[CALLER]])
    })

    it('still hangs up when the prompt finishes before the play request returns', async () => {
      // ARI names the playback as asked; a prompt whose fetch fails at once can
      // report PlaybackFinished before POST /play has answered.
      const racing: BridgeClient = {
        ...pbx.client,
        playMedia: async (channelId: string, media: string, playbackId?: string) => {
          pbx.calls.push({ method: 'playMedia', args: [channelId, media, playbackId] })
          await racer.handleEvent(playbackDone(playbackId ?? '', channelId))
          return playbackId ?? ''
        },
      }
      const racer = new CommandHandler(racing, worker.webhook, config)
      worker.reply('/api/telephony/incoming', [{ action: 'play', url: 'http://app:3000/api/ivr-audio/greeting/es' }, { action: 'hangup' }])
      await racer.handleEvent(incoming())
      expect(pbx.of('hangup')).toEqual([[CALLER]])
      racer.dispose()
    })

    it('logs and skips a command it does not understand instead of dropping it silently', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'playback', channelId: CALLER, media: 'x' } as unknown as BridgeCommand,
        { action: 'hangup' },
      ])
      await handler.handleEvent(incoming())
      // The command after the unknown one still runs.
      expect(pbx.of('hangup')).toEqual([[CALLER]])
    })
  })

  describe('gathering digits', () => {
    it('starts the input timeout only after the menu prompts finish, then posts no digits', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'play', url: 'http://app:3000/api/ivr-audio/greeting/es' },
        { action: 'play', url: 'http://app:3000/api/ivr-audio/greeting/en' },
        { action: 'gather', numDigits: 1, timeout: 8, callbackEvent: 'language_selected', metadata: { hub: 'hub-1' } },
      ])
      await handler.handleEvent(incoming())
      expect(pbx.of('playMedia')).toHaveLength(2)

      // Prompts take a while: the 8 s have not started yet.
      await vi.advanceTimersByTimeAsync(20_000)
      expect(worker.to('/api/telephony/language-selected')).toEqual([])

      await handler.handleEvent(playbackDone('pb-1'))
      await handler.handleEvent(playbackDone('pb-2'))
      await vi.advanceTimersByTimeAsync(7_999)
      expect(worker.to('/api/telephony/language-selected')).toEqual([])
      await vi.advanceTimersByTimeAsync(1)

      expect(worker.to('/api/telephony/language-selected')).toEqual([
        {
          path: '/api/telephony/language-selected',
          payload: { event: 'language-selected', channelId: CALLER, callerNumber: '+15557770001', calledNumber: '+15550100', digits: '' },
          query: { hub: 'hub-1' },
        },
      ])
    })

    it('lets the caller barge in: the first digit stops the prompts and a full entry posts at once', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'play', url: 'http://app:3000/api/ivr-audio/greeting/en' },
        { action: 'gather', numDigits: 1, timeout: 8, callbackEvent: 'language_selected', metadata: { hub: 'hub-1' } },
      ])
      worker.reply('/api/telephony/language-selected', [queueCmd])
      await handler.handleEvent(incoming())

      await handler.handleEvent(dtmf('2'))

      expect(pbx.of('stopPlayback')).toEqual([['pb-1']])
      expect(worker.to('/api/telephony/language-selected')[0].payload.digits).toBe('2')
      // …and the worker's answer runs on the caller's channel.
      expect(pbx.of('startMoh')).toEqual([[CALLER]])
    })

    it('posts at once when there is nothing to collect (single-language hotline)', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'gather', numDigits: 0, timeout: 0, callbackEvent: 'language_selected', metadata: { auto: '1', forceLang: 'es' } },
      ])
      await handler.handleEvent(incoming())
      expect(worker.to('/api/telephony/language-selected')).toMatchObject([{ payload: { digits: '' }, query: { auto: '1', forceLang: 'es' } }])
    })

    it('collects all four captcha digits and posts them with the call context', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'gather', numDigits: 4, timeout: 10, callbackEvent: 'captcha_response', metadata: CONTEXT },
      ])
      await handler.handleEvent(incoming())

      for (const d of '483') await handler.handleEvent(dtmf(d))
      expect(worker.to('/api/telephony/captcha')).toEqual([])
      await handler.handleEvent(dtmf('7'))

      expect(worker.to('/api/telephony/captcha')).toEqual([
        {
          path: '/api/telephony/captcha',
          payload: { event: 'captcha', channelId: CALLER, callerNumber: '+15557770001', calledNumber: '+15550100', digits: '4837' },
          query: CONTEXT,
        },
      ])
    })

    it('a finishOnKey press ends the gather at once and is posted with the digits (#2179)', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'gather', numDigits: 4, timeout: 10, finishOnKey: '*', callbackEvent: 'captcha_response', metadata: CONTEXT },
      ])
      await handler.handleEvent(incoming())

      await handler.handleEvent(dtmf('4'))
      expect(worker.to('/api/telephony/captcha')).toEqual([])
      await handler.handleEvent(dtmf('*'))

      expect(worker.to('/api/telephony/captcha')).toMatchObject([{ payload: { digits: '4*' }, query: CONTEXT }])
    })

    it('without finishOnKey a star is just collected — the gather waits for four keys or the timeout', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'gather', numDigits: 4, timeout: 10, callbackEvent: 'captcha_response', metadata: CONTEXT },
      ])
      await handler.handleEvent(incoming())

      await handler.handleEvent(dtmf('*'))
      expect(worker.to('/api/telephony/captcha')).toEqual([])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(worker.to('/api/telephony/captcha')).toMatchObject([{ payload: { digits: '*' } }])
    })

    it('posts no digits when the gather times out with no input', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'gather', numDigits: 4, timeout: 10, finishOnKey: '*', callbackEvent: 'captcha_response', metadata: CONTEXT },
      ])
      await handler.handleEvent(incoming())
      await vi.advanceTimersByTimeAsync(10_000)
      expect(worker.to('/api/telephony/captcha')).toMatchObject([{ payload: { digits: '' }, query: CONTEXT }])
    })

    it('a new gather replaces a pending one: the old timeout never fires', async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'gather', numDigits: 1, timeout: 5, callbackEvent: 'language_selected', metadata: { hub: 'hub-1' } },
      ])
      await handler.handleEvent(incoming())
      await handler.executeCommands(CALLER, [
        { action: 'gather', numDigits: 4, timeout: 10, callbackEvent: 'captcha_response', metadata: CONTEXT },
      ])

      await vi.advanceTimersByTimeAsync(9_999)
      expect(worker.sent.map((s) => s.path)).toEqual(['/api/telephony/incoming'])
      await vi.advanceTimersByTimeAsync(1)
      expect(worker.sent.map((s) => s.path)).toEqual(['/api/telephony/incoming', '/api/telephony/captcha'])
    })

    it('ignores digits when nothing is being gathered', async () => {
      await handler.handleEvent(incoming())
      await handler.handleEvent(dtmf('1'))
      expect(worker.sent.map((s) => s.path)).toEqual(['/api/telephony/incoming'])
    })
  })

  describe('the queue', () => {
    it('holds the caller on music and polls wait-music with the time waited', async () => {
      await queuedCaller()

      expect(pbx.of('startMoh')).toEqual([[CALLER]])
      expect(worker.to('/api/telephony/wait-music')).toMatchObject([{ payload: { event: 'wait-music', queueTime: 0 }, query: CONTEXT }])

      await vi.advanceTimersByTimeAsync(10_000)
      expect(worker.to('/api/telephony/wait-music')).toHaveLength(2)
      expect(worker.to('/api/telephony/wait-music')[1].payload.queueTime).toBe(10)
    })

    it('puts the caller back on music when a wait message that interrupted it finishes (#1316)', async () => {
      worker.reply('/api/telephony/wait-music', [{ action: 'play', url: 'http://app:3000/api/ivr-speech/wait.wav' }])
      await queuedCaller()
      expect(pbx.of('startMoh')).toEqual([[CALLER]])

      // The PBX ends music on hold when a prompt starts: nothing but this brings it back.
      await handler.handleEvent(playbackDone('pb-1'))
      expect(pbx.of('startMoh')).toEqual([[CALLER], [CALLER]])
    })

    it('does not start music for a caller who is no longer queued', async () => {
      worker.reply('/api/telephony/wait-music', [{ action: 'play', url: 'http://app:3000/api/ivr-speech/wait.wav' }])
      await queuedCaller()
      worker.reply('/api/telephony/wait-music', [{ action: 'leave_queue' }])
      await vi.advanceTimersByTimeAsync(10_000)

      await handler.handleEvent(playbackDone('pb-1'))
      expect(pbx.of('startMoh')).toEqual([[CALLER]])
    })

    it('leaves the queue for voicemail when the worker says so', async () => {
      worker.reply('/api/telephony/queue-exit', [
        { action: 'record', maxDuration: 120, finishOnKey: '#', callbackEvent: 'recording_complete', metadata: CONTEXT },
      ])
      await queuedCaller()
      const legs = await handler.ringVolunteers({ parentCallSid: CALLER, volunteers: [{ pubkey: 'tok-a', phone: '+15550200' }] })

      worker.reply('/api/telephony/wait-music', [{ action: 'leave_queue' }])
      await vi.advanceTimersByTimeAsync(10_000)

      expect(pbx.of('stopMoh')).toEqual([[CALLER]])
      expect(pbx.of('hangup')).toEqual([[legs[0]]]) // nobody keeps ringing for a caller in voicemail
      expect(worker.to('/api/telephony/queue-exit')).toMatchObject([{ payload: { event: 'queue-exit', result: 'leave' }, query: CONTEXT }])
      expect(pbx.of('recordChannel')).toEqual([
        [CALLER, { name: `voicemail-${CALLER}`, format: 'wav', maxDurationSeconds: 120, beep: true, terminateOn: '#' }],
      ])

      // No more wait-music polls once the caller has left the queue.
      const polls = worker.to('/api/telephony/wait-music').length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(worker.to('/api/telephony/wait-music')).toHaveLength(polls)
    })

    it('a caller hanging up in the queue is reported as a hangup and their ringing stops', async () => {
      await queuedCaller()
      const legs = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [
          { pubkey: 'tok-a', phone: '+15550200' },
          { pubkey: 'tok-b', phone: '+15550201' },
        ],
      })

      await handler.handleEvent(hangup(CALLER))

      expect(worker.to('/api/telephony/queue-exit')).toMatchObject([{ payload: { result: 'hangup' }, query: CONTEXT }])
      expect(pbx.of('hangup')).toEqual(legs.map((id) => [id]))
      // The cancelled legs' own hangups report nothing to the worker.
      for (const id of legs) await handler.handleEvent(hangup(id))
      expect(worker.to('/api/telephony/call-status')).toEqual([])
      expect(handler.getStatus()).toMatchObject({ activeCalls: 0, activeQueues: 0, ringingChannels: 0 })
    })
  })

  describe('ringing volunteers', () => {
    it('originates one leg per volunteer phone through the trunk, presenting the hotline number and carrying the parent call and token', async () => {
      await queuedCaller()
      const legs = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [
          { pubkey: 'tok-a', phone: '+15550200' },
          { pubkey: 'tok-b', phone: '+15550201' },
        ],
      })

      expect(legs).toHaveLength(2)
      expect(legs).toEqual(legIds(pbx.of('originate')))
      expect(new Set(legs).size).toBe(2)
      expect(pbx.of('originate')).toEqual([
        [{ channelId: LEG_ID, endpoint: 'PJSIP/+15550200@trunk', callerId: '+15550100', timeout: 30, appArgs: `dialed,${CALLER},tok-a` }],
        [{ channelId: LEG_ID, endpoint: 'PJSIP/+15550201@trunk', callerId: '+15550100', timeout: 30, appArgs: `dialed,${CALLER},tok-b` }],
      ])
      expect(handler.getStatus().ringingChannels).toBe(2)
    })

    // #3650: a phone leg goes out through a third-party carrier. It presents the
    // hotline number the call came in on, never the caller's own number.
    it('presents the number each call came in on, so a hotline with several numbers stays correct', async () => {
      worker.reply('/api/telephony/incoming', [queueCmd])
      await handler.handleEvent(incomingOn('caller-a', '+15557770011', '+15550111'))
      await handler.handleEvent(incomingOn('caller-b', '+15557770022', '+15550122'))

      await handler.ringVolunteers({ parentCallSid: 'caller-b', volunteers: [{ pubkey: 'tok-b', phone: '+15550201' }] })
      await handler.ringVolunteers({ parentCallSid: 'caller-a', volunteers: [{ pubkey: 'tok-a', phone: '+15550200' }] })

      expect(pbx.of('originate').map(([opts]) => (opts as { callerId: string }).callerId)).toEqual(['+15550122', '+15550111'])
    })

    it('presents the configured hotline number when the dialplan names no called number', async () => {
      handler.setHotlineNumber('+15550199')
      worker.reply('/api/telephony/incoming', [queueCmd])
      await handler.handleEvent(incomingOn(CALLER, '+15557770001', ''))

      await handler.ringVolunteers({ parentCallSid: CALLER, volunteers: [{ pubkey: 'tok-a', phone: '+15550200' }] })

      expect(pbx.of('originate')).toEqual([
        [{ channelId: LEG_ID, endpoint: 'PJSIP/+15550200@trunk', callerId: '+15550199', timeout: 30, appArgs: `dialed,${CALLER},tok-a` }],
      ])
    })

    it("puts the caller's number nowhere in what any leg is originated with — phone or in-app, caller ID, dial string or header", async () => {
      await queuedCaller()
      await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [
          { pubkey: 'tok-a', phone: '+15550200' },
          { pubkey: 'tok-b', phone: '+15550201' },
        ],
        appTargets: [{ callToken: 'tok-app', sipEndpoint: 'vol_0123456789abcdef_ring' }],
        pushRef: '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6',
      })

      // Over the WHOLE parameter set, serialised, so a field added later cannot
      // carry it unnoticed. The digits alone match it with or without the `+`.
      const originated = pbx.of('originate')
      expect(originated).toHaveLength(3)
      expect(JSON.stringify(originated)).not.toContain('5557770001')
    })

    it('rings nobody for a caller who already hung up', async () => {
      expect(await handler.ringVolunteers({ parentCallSid: 'gone', volunteers: [{ pubkey: 't', phone: '+2' }] })).toEqual([])
      expect(pbx.of('originate')).toEqual([])
    })

    it('rejects when every volunteer leg fails to originate (total trunk outage, #1136)', async () => {
      await queuedCaller()
      pbx.client.originate = async () => { throw new Error('trunk unreachable') }

      const err = await handler
        .ringVolunteers({
          parentCallSid: CALLER,
          volunteers: [
            { pubkey: 'tok-a', phone: '+15550200' },
            { pubkey: 'tok-b', phone: '+15550201' },
          ],
        })
        .catch((e: unknown) => e)

      // The typed error is what index.ts's /ring maps to the machine-readable 502.
      expect(err).toBeInstanceOf(AllRingLegsFailedError)
      expect((err as AllRingLegsFailedError).attempted).toBe(2)
    })

    it('does not reject when only some volunteer legs fail (partial outage, #1136)', async () => {
      await queuedCaller()
      const placed: string[] = []
      let calls = 0
      pbx.client.originate = async ({ channelId }) => {
        if (++calls === 1) throw new Error('trunk unreachable')
        placed.push(channelId)
      }

      const legs = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [
          { pubkey: 'tok-a', phone: '+15550200' },
          { pubkey: 'tok-b', phone: '+15550201' },
        ],
      })

      expect(legs).toEqual(placed)
      expect(legs).toHaveLength(1)
      // The refused leg is not left counted as ringing.
      expect(handler.getStatus().ringingChannels).toBe(1)
    })

    describe('/ring response (#1136)', () => {
      const request = { parentCallSid: CALLER, volunteers: [{ pubkey: 'tok-a', phone: '+15550200' }] }

      it('answers a total outage with a machine-readable 502, so the worker can tell it from any other failure', async () => {
        await queuedCaller()
        pbx.client.originate = async () => { throw new Error('trunk unreachable') }

        const response = await ringResponse(handler, request)

        expect(response.status).toBe(502)
        expect(await response.json()).toEqual({ ok: false, error: RING_ALL_DIALS_FAILED, attempted: 1 })
      })

      it('answers a caller who already hung up with an empty 200, which is not an outage', async () => {
        const response = await ringResponse(handler, { ...request, parentCallSid: 'gone' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, channelIds: [] })
      })

      it('answers a partial failure with the legs that were placed', async () => {
        await queuedCaller()
        const placed: string[] = []
        let calls = 0
        pbx.client.originate = async ({ channelId }) => {
          if (++calls === 1) throw new Error('trunk unreachable')
          placed.push(channelId)
        }

        const response = await ringResponse(handler, {
          ...request,
          volunteers: [...request.volunteers, { pubkey: 'tok-b', phone: '+15550201' }],
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, channelIds: placed })
      })

      it('answers any other failure with an uncoded 500', async () => {
        const response = await ringResponse({ ringVolunteers: async () => { throw new Error('boom') } }, request)

        expect(response.status).toBe(500)
        expect(await response.json()).toEqual({ ok: false, error: 'Command failed' })
      })
    })

    it('reports an unanswered leg with the status its hangup cause means', async () => {
      await queuedCaller()
      const [busy, noAnswer] = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [
          { pubkey: 'tok-a', phone: '+15550200' },
          { pubkey: 'tok-b', phone: '+15550201' },
        ],
      })

      await handler.handleEvent(hangup(busy, 17))
      await handler.handleEvent(hangup(noAnswer, 19))

      expect(worker.to('/api/telephony/call-status')).toMatchObject([
        { payload: { event: 'call-status', channelId: busy, status: 'busy' }, query: { callToken: 'tok-a' } },
        { payload: { event: 'call-status', channelId: noAnswer, status: 'no-answer' }, query: { callToken: 'tok-b' } },
      ])
    })

    it('originates an INVITE to a registered volunteer AOR, alongside their phone', async () => {
      await queuedCaller()
      const legs = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [{ pubkey: 'tok-phone', phone: '+15550200' }],
        appTargets: [{ callToken: 'tok-app', sipEndpoint: 'vol_0123456789abcdef_ring' }],
      })

      // Two parallel legs for one volunteer: the phone through the trunk, and
      // the app at its registered AOR — no trunk, and no caller number on the
      // in-app leg (the app shows only the last four, from its push).
      expect(legs).toHaveLength(2)
      expect(pbx.of('originate')).toEqual([
        [{ channelId: LEG_ID, endpoint: 'PJSIP/+15550200@trunk', callerId: '+15550100', timeout: 30, appArgs: `dialed,${CALLER},tok-phone` }],
        [{
          channelId: LEG_ID,
          endpoint: 'PJSIP/vol_0123456789abcdef_ring',
          callerId: 'Llamenos',
          timeout: 30,
          appArgs: `dialed,${CALLER},tok-app`,
          sipHeaders: { 'X-Llamenos-Call-Id': CALLER },
        }],
      ])
      expect(handler.getStatus().ringingChannels).toBe(2)
    })

    it('stamps the app call id and the push ref on the in-app leg only, so the app can join the INVITE to its call', async () => {
      await queuedCaller()
      await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [{ pubkey: 'tok-phone', phone: '+15550200' }],
        appTargets: [{ callToken: 'tok-app', sipEndpoint: 'vol_0123456789abcdef_ring' }],
        pushRef: '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6',
      })

      const [[phoneLeg], [appLeg]] = pbx.of('originate') as Array<[{ sipHeaders?: Record<string, string> }]>
      // A carrier never sees our call id or push reference.
      expect(phoneLeg.sipHeaders).toBeUndefined()
      expect(appLeg.sipHeaders).toEqual({
        'X-Llamenos-Call-Id': CALLER,
        'X-Llamenos-Push-Ref': '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6',
      })
    })

    it('an in-app endpoint the PBX refuses costs that leg, not the ring', async () => {
      await queuedCaller()
      const logged = vi.spyOn(logger, 'error').mockImplementation(() => {})
      const placed: string[] = []
      pbx.client.originate = async (opts) => {
        if (opts.endpoint.startsWith('PJSIP/vol_')) throw new Error('endpoint unreachable')
        placed.push(opts.channelId)
      }

      const legs = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [{ pubkey: 'tok-phone', phone: '+15550200' }],
        appTargets: [{ callToken: 'tok-app', sipEndpoint: 'vol_0123456789abcdef_ring' }],
      })

      // The phone leg still rings, and the refusal is reported, not swallowed.
      expect(legs).toEqual(placed)
      expect(legs).toHaveLength(1)
      expect(logged.mock.calls.map((args) => args.join(' ')).join('\n')).toContain(
        'Failed to ring in-app volunteer endpoint (PJSIP/vol_0123456789abcdef_ring)'
      )
      logged.mockRestore()
    })

    it('an in-app leg is cancelled by another volunteer winning the call', async () => {
      await queuedCaller()
      const [phone, app] = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [{ pubkey: 'tok-phone', phone: '+15550200' }],
        appTargets: [{ callToken: 'tok-app', sipEndpoint: 'vol_0123456789abcdef_ring' }],
      })
      handler.cancelRinging([phone, app], phone)
      await vi.advanceTimersByTimeAsync(0)
      expect(pbx.of('hangup')).toEqual([[app]])
    })

    it('cancelRinging hangs up every leg but the one kept', async () => {
      await queuedCaller()
      const [a, b, c] = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: ['a', 'b', 'c'].map((t) => ({ pubkey: t, phone: `+1555020${t}` })),
      })
      handler.cancelRinging([a, b, c], b)
      await vi.advanceTimersByTimeAsync(0)
      expect(pbx.of('hangup')).toEqual([[a], [c]])
    })
  })

  describe('a volunteer answering', () => {
    let legs: string[]

    beforeEach(async () => {
      await queuedCaller()
      legs = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [
          { pubkey: 'tok-a', phone: '+15550200' },
          { pubkey: 'tok-b', phone: '+15550201' },
        ],
      })
    })

    it('is accepted by the worker, bridged with the caller, recorded, and every other phone stops ringing', async () => {
      worker.reply('/api/telephony/user-answer', [{ action: 'bridge', queueName: CALLER, record: true }])
      const [winner, other] = legs

      await handler.handleEvent(answered(winner, 'tok-a'))

      expect(worker.to('/api/telephony/user-answer')).toMatchObject([
        { payload: { event: 'volunteer-answer', channelId: winner, callerNumber: '+15557770001' }, query: { callToken: 'tok-a' } },
      ])
      expect(pbx.of('stopMoh')).toEqual([[CALLER]])
      expect(pbx.of('hangup')).toEqual([[other]])
      expect(pbx.of('bridge')).toEqual([[CALLER, winner, { type: 'mixing', record: false }]])
      expect(pbx.of('recordBridge')).toEqual([['bridge-1', { name: `call-${CALLER}`, format: 'wav' }]])
      expect(handler.getStatus()).toMatchObject({ activeQueues: 0, activeBridges: 1 })

      // Bridged callers are no longer polled for wait music.
      const polls = worker.to('/api/telephony/wait-music').length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(worker.to('/api/telephony/wait-music')).toHaveLength(polls)
    })

    it('hangs up the leg when the worker refuses the answer (someone else got the call)', async () => {
      worker.reply('/api/telephony/user-answer', null)
      await handler.handleEvent(answered(legs[0], 'tok-a'))
      expect(pbx.of('hangup')).toEqual([[legs[0]]])
      expect(pbx.of('bridge')).toEqual([])
    })

    it('hangs up the volunteer if the caller left before the bridge', async () => {
      worker.reply('/api/telephony/user-answer', [{ action: 'bridge', queueName: 'someone-else', record: true }])
      await handler.handleEvent(answered(legs[0], 'tok-a'))
      expect(pbx.of('hangup')).toEqual([[legs[0]]])
      expect(pbx.of('bridge')).toEqual([])
    })

    describe('once bridged', () => {
      beforeEach(async () => {
        worker.reply('/api/telephony/user-answer', [{ action: 'bridge', queueName: CALLER, record: true }])
        await handler.handleEvent(answered(legs[0], 'tok-a'))
        pbx.calls.length = 0
      })

      it('the volunteer hanging up releases the caller and reports the leg completed', async () => {
        await handler.handleEvent(hangup(legs[0]))

        // The recording is stopped while the bridge still exists — its finish
        // event is published on the bridge and is lost once it is destroyed.
        expect(pbx.calls.map((c) => c.method)).toEqual(['stopRecording', 'hangup', 'destroyBridge'])
        expect(pbx.of('hangup')).toEqual([[CALLER]])
        expect(worker.to('/api/telephony/call-status')).toMatchObject([
          { payload: { channelId: legs[0], status: 'completed' }, query: { callToken: 'tok-a' } },
        ])
      })

      it('the caller hanging up takes the volunteer down, whose hangup then reports completed', async () => {
        await handler.handleEvent(hangup(CALLER))
        expect(pbx.of('hangup')).toEqual([[legs[0]]])
        expect(pbx.of('destroyBridge')).toEqual([['bridge-1']])
        expect(worker.to('/api/telephony/queue-exit')).toEqual([]) // they had left the queue

        await handler.handleEvent(hangup(legs[0]))
        expect(worker.to('/api/telephony/call-status')).toMatchObject([{ payload: { status: 'completed' }, query: { callToken: 'tok-a' } }])
        expect(handler.getStatus()).toMatchObject({ activeCalls: 0, activeBridges: 0 })
      })

      it('reports the finished call recording to call-recording', async () => {
        await handler.handleEvent(hangup(legs[0]))
        await handler.handleEvent({ type: 'recording_complete', channelId: 'bridge-1', recordingName: `call-${CALLER}`, timestamp: ts })

        expect(worker.to('/api/telephony/call-recording')).toMatchObject([
          {
            payload: { event: 'call-recording', channelId: CALLER, recordingStatus: 'done', recordingName: `call-${CALLER}` },
            query: { parentCallSid: CALLER },
          },
        ])
        expect(handler.getStatus().pendingRecordings).toBe(0)
      })
    })
  })

  describe('voicemail', () => {
    beforeEach(async () => {
      worker.reply('/api/telephony/incoming', [
        { action: 'record', maxDuration: 60, finishOnKey: '#', callbackEvent: 'recording_complete', metadata: CONTEXT },
      ])
      await handler.handleEvent(incoming())
    })

    it('a finished voicemail is reported, then the closing prompt plays and the call ends', async () => {
      worker.reply('/api/telephony/voicemail-complete', [
        { action: 'play', url: 'http://app:3000/api/ivr-speech/0123456789ab/es/R3JhY2lhcw.wav?sig=00' },
        { action: 'hangup' },
      ])

      await handler.handleEvent({ type: 'recording_complete', channelId: CALLER, recordingName: `voicemail-${CALLER}`, timestamp: ts })

      expect(worker.to('/api/telephony/voicemail-recording')).toMatchObject([
        { payload: { event: 'voicemail-recording', recordingStatus: 'done', recordingName: `voicemail-${CALLER}` }, query: CONTEXT },
      ])
      expect(worker.to('/api/telephony/voicemail-complete')).toMatchObject([{ query: CONTEXT }])
      // The thank-you is heard to the end before the call ends.
      expect(pbx.of('playMedia')).toHaveLength(1)
      expect(pbx.of('hangup')).toEqual([])
      await handler.handleEvent(playbackDone('pb-1'))
      expect(pbx.of('hangup')).toEqual([[CALLER]])
    })

    it('still reports the voicemail when the caller hung up to finish it', async () => {
      await handler.handleEvent(hangup(CALLER))
      await handler.handleEvent({ type: 'recording_complete', channelId: CALLER, recordingName: `voicemail-${CALLER}`, timestamp: ts })

      expect(worker.to('/api/telephony/voicemail-recording')).toMatchObject([{ payload: { recordingStatus: 'done' }, query: CONTEXT }])
      expect(worker.to('/api/telephony/voicemail-complete')).toEqual([]) // nobody left to thank
    })

    it('reports a failed recording as failed', async () => {
      await handler.handleEvent({ type: 'recording_failed', channelId: CALLER, recordingName: `voicemail-${CALLER}`, timestamp: ts })
      expect(worker.to('/api/telephony/voicemail-recording')).toMatchObject([{ payload: { recordingStatus: 'failed' } }])
    })
  })

  describe('Tier 5 SFrame calls', () => {
    beforeEach(async () => {
      worker.reply('/api/telephony/incoming', [queueCmd])
      await handler.handleEvent(incoming(CALLER, ['sframe']))
    })

    it('are bridged passthrough and never recorded, even when the worker asks', async () => {
      const [leg] = await handler.ringVolunteers({ parentCallSid: CALLER, volunteers: [{ pubkey: 'tok', phone: '+2' }] })
      worker.reply('/api/telephony/user-answer', [{ action: 'bridge', queueName: CALLER, record: true }])

      await handler.handleEvent(answered(leg, 'tok'))

      expect(pbx.of('bridge')).toEqual([[CALLER, leg, { type: 'passthrough', record: false }]])
      expect(pbx.of('recordBridge')).toEqual([])
    })

    it('refuse voicemail recording', async () => {
      await handler.executeCommands(CALLER, [{ action: 'record', maxDuration: 60, finishOnKey: '#', callbackEvent: 'recording_complete' }])
      expect(pbx.of('recordChannel')).toEqual([])
    })
  })

  // ================================================================
  // State loss / PBX reconnect regressions (#1154)
  // ================================================================

  describe('bridge teardown', () => {
    it('removes every bridge entry a channel appears in, not just the first', async () => {
      let seq = 0
      pbx.client.bridge = (async (...args: unknown[]) => {
        pbx.calls.push({ method: 'bridge', args })
        return `bridge-${++seq}`
      }) as BridgeClient['bridge']

      await queuedCaller()
      await handler.executeCommands('leg-a', [{ action: 'bridge', queueName: CALLER, record: false }])
      // The worker re-queues the caller and bridges a second volunteer, so two
      // bridge entries now name the same caller channel.
      await handler.executeCommands(CALLER, [queueCmd])
      await handler.executeCommands('leg-b', [{ action: 'bridge', queueName: CALLER, record: false }])
      expect(handler.getStatus().activeBridges).toBe(2)

      await handler.handleEvent(hangup(CALLER))

      // Stopping at the first match would leave bridge-2 — and its volunteer leg — live.
      expect(handler.getStatus().activeBridges).toBe(0)
      expect(pbx.of('destroyBridge')).toEqual([['bridge-1'], ['bridge-2']])
    })
  })

  describe('PBX reconciliation after a connection reset', () => {
    const reset = (): Promise<void> => handler.handleEvent({ type: 'connection_reset', timestamp: ts })
    const liveChannels = (ids: string[]): void => {
      pbx.client.listChannels = (async () =>
        ids.map((id) => ({ id, state: 'Up', caller: '+1' }))) as BridgeClient['listChannels']
    }
    /** A caller holding in their own queue (queue name = their channel, as the worker does). */
    async function holding(channelId: string): Promise<void> {
      worker.reply('/api/telephony/incoming', [
        { action: 'queue', queueName: channelId, waitMusicEvent: 'wait_music', exitEvent: 'queue_exit', metadata: CONTEXT },
      ])
      await handler.handleEvent(incoming(channelId))
    }

    it('tears down a queued caller whose channel vanished while events were lost', async () => {
      await holding('ch-gone')
      await holding('ch-alive')
      liveChannels(['ch-alive'])

      await reset()

      // The vanished caller's queue-exit webhook fired and its state is gone...
      expect(worker.to('/api/telephony/queue-exit')).toMatchObject([
        { payload: { channelId: 'ch-gone', result: 'hangup' } },
      ])
      // ...while the caller still on the PBX keeps theirs.
      expect(handler.getStatus()).toMatchObject({ activeCalls: 1, activeQueues: 1, untrackedChannels: 0 })
    })

    it('tears down all tracked state and hangs the channels up when the PBX cannot be enumerated', async () => {
      await holding('ch-a')
      pbx.client.listChannels = (async () => {
        throw new Error('pbx unreachable')
      }) as BridgeClient['listChannels']

      await reset()

      expect(handler.getStatus()).toMatchObject({ activeCalls: 0, activeQueues: 0 })
      expect(pbx.of('hangup')).toEqual([['ch-a']])
    })

    it('reports live channels it holds no state for instead of silently ignoring them', async () => {
      liveChannels(['orphan-1', 'orphan-2'])

      await reset()

      expect(handler.getStatus().untrackedChannels).toBe(2)
      // Not hung up: on Asterisk the channel list includes channels this bridge does not own.
      expect(pbx.of('hangup')).toEqual([])
    })

    it('does not tear down a call that begins while the channel list is in flight', async () => {
      let release: (v: Array<{ id: string; state: string; caller: string }>) => void = () => {}
      pbx.client.listChannels = (() =>
        new Promise((resolve) => {
          release = resolve
        })) as BridgeClient['listChannels']

      const pending = reset()
      await holding('ch-new') // arrives after the snapshot request, before the reply
      release([]) // ...and is therefore absent from the (stale) listing
      await pending

      expect(handler.getStatus().activeCalls).toBe(1)
    })

    it('tears down a ringing volunteer leg that vanished and reports call-status', async () => {
      await queuedCaller()
      const [leg] = await handler.ringVolunteers({
        parentCallSid: CALLER,
        volunteers: [{ pubkey: 'tok-a', phone: '+15550200' }],
      })
      expect(handler.getStatus().ringingChannels).toBe(1)
      liveChannels([CALLER])

      await reset()

      expect(handler.getStatus()).toMatchObject({ activeCalls: 1, ringingChannels: 0 })
      // Cause 38 (network out of order) is what the reconcile synthesizes for a
      // hangup event it never received.
      expect(worker.to('/api/telephony/call-status')).toMatchObject([
        { payload: { channelId: leg, status: 'failed' }, query: { callToken: 'tok-a' } },
      ])
    })
  })

  it('an unknown channel is never recorded (fails closed)', async () => {
    await handler.executeCommands('unknown', [{ action: 'record', maxDuration: 60, finishOnKey: '#', callbackEvent: 'recording_complete' }])
    expect(pbx.of('recordChannel')).toEqual([])
  })

  it('an answered leg without its parent call and token is hung up', async () => {
    await handler.handleEvent(answered('leg-x', ''))
    expect(pbx.of('hangup')).toEqual([['leg-x']])
    expect(worker.sent).toEqual([])
  })

  // #3707: a volunteer who answers must never be treated as a new caller.
  describe('a leg the bridge originated whose args cannot be recovered', () => {
    for (const [what, args] of [
      ['no args at all', undefined],
      ['empty args', []],
      ['args that are not a dialled leg', ['sframe']],
      ['a dialled leg naming nothing', ['dialed']],
    ] as const) {
      it(`with ${what}, is hung up and never becomes an incoming call`, async () => {
        const errors = vi.spyOn(logger, 'error').mockImplementation(() => {})
        const legId = newBridgeLegId()

        await handler.handleEvent({
          type: 'channel_create',
          channelId: legId,
          callerNumber: '+15550100',
          calledNumber: '+15550200',
          ...(args ? { args: [...args] } : {}),
          timestamp: ts,
        })

        expect(pbx.of('hangup')).toEqual([[legId]])
        expect(pbx.of('answer')).toEqual([])
        expect(worker.sent).toEqual([])
        expect(handler.getStatus()).toMatchObject({ activeCalls: 0 })
        const logged = errors.mock.calls.map((call) => call.join(' ')).join('\n')
        expect(logged).toContain(legId)
        expect(logged).not.toContain('+1555')
        errors.mockRestore()
      })
    }
  })

  describe('while a leg is still being originated', () => {
    /** Holds every originate open until released, as a PBX still setting the leg up */
    function holdOriginate(): { started: () => string[]; release: () => void } {
      const started: string[] = []
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      pbx.client.originate = async ({ channelId }) => {
        started.push(channelId)
        await held
      }
      return { started: () => started, release }
    }
    const ring = (): Promise<string[]> =>
      handler.ringVolunteers({ parentCallSid: CALLER, volunteers: [{ pubkey: 'tok-a', phone: '+15550200' }] })

    it('an answer that beats originate() is kept: the leg later reports completed', async () => {
      await queuedCaller()
      worker.reply('/api/telephony/user-answer', [{ action: 'bridge', queueName: CALLER, record: false }])
      const pbxSide = holdOriginate()
      const ringing = ring()
      const [legId] = pbxSide.started()
      await handler.handleEvent(answered(legId, 'tok-a'))
      pbxSide.release()
      await ringing

      expect(pbx.of('hangup')).toEqual([])
      await handler.handleEvent(hangup(legId))
      expect(worker.to('/api/telephony/call-status')).toMatchObject([{ payload: { status: 'completed' } }])
    })

    it('a caller hanging up cancels the leg, which is hung up again once the PBX has it', async () => {
      await queuedCaller()
      const pbxSide = holdOriginate()
      const ringing = ring()
      const [legId] = pbxSide.started()

      await handler.handleEvent(hangup(CALLER))
      // The first hangup may find no channel yet.
      expect(pbx.of('hangup')).toEqual([[legId]])
      pbxSide.release()
      await ringing

      expect(pbx.of('hangup')).toEqual([[legId], [legId]])
      expect(handler.getStatus()).toMatchObject({ ringingChannels: 0 })
    })

    it('reconciliation leaves it alone: the PBX does not list a channel it has not made', async () => {
      await queuedCaller()
      const pbxSide = holdOriginate()
      const ringing = ring()
      pbx.client.listChannels = (async () => [{ id: CALLER, state: 'Up', caller: '+1' }]) as BridgeClient['listChannels']

      await handler.handleEvent({ type: 'connection_reset', timestamp: ts })
      pbxSide.release()
      await ringing

      expect(worker.to('/api/telephony/call-status')).toEqual([])
      expect(handler.getStatus()).toMatchObject({ ringingChannels: 1 })
    })
  })
})

describe('ringEndpoint', () => {
  it('rings a phone through the PBX trunk, which on FreeSWITCH is the gateway named trunk', () => {
    expect(ringEndpoint('asterisk', '+15550200')).toBe('PJSIP/+15550200@trunk')
    // `sofia/internal/<phone>@trunk` would send to a HOST called trunk, past any gateway.
    expect(ringEndpoint('freeswitch', '+15550200')).toBe('sofia/gateway/trunk/+15550200')
  })
})

describe('legStatusFromCause', () => {
  it('maps Q.850 causes of unanswered legs', () => {
    expect(legStatusFromCause(17)).toBe('busy')
    expect(legStatusFromCause(18)).toBe('no-answer')
    expect(legStatusFromCause(19)).toBe('no-answer')
    expect(legStatusFromCause(21)).toBe('failed')
    expect(legStatusFromCause(34)).toBe('failed')
  })
})
