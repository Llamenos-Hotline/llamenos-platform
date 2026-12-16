import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EslClient } from './esl-client'
import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { BridgeEvent } from '../bridge-client'
import { CommandHandler } from '../command-handler'
import { CALLBACK_PATHS, WORKER_PATHS, type BridgeCommand, type BridgeConfig, type WebhookPayload } from '../types'
import type { WebhookSender } from '../webhook-sender'

// ---- Fake FreeSWITCH Event Socket -------------------------------------------------
// vitest runs under Node, so Bun.connect is stubbed with a fake socket the test drives
// by hand — it plays the role of FreeSWITCH.

interface SocketHandlers {
  open(socket: FakeSocket): void
  data(socket: FakeSocket, data: Uint8Array): void
  close(socket: FakeSocket): void
  error(socket: FakeSocket, error: Error): void
  connectError(socket: FakeSocket, error: Error): void
}

class FakeSocket {
  readonly written: string[] = []
  ended = false
  constructor(private readonly handlers: SocketHandlers) {}

  write(text: string): void {
    this.written.push(text)
  }
  end(): void {
    this.ended = true
    this.handlers.close(this)
  }

  /** FreeSWITCH -> client */
  receive(raw: string): void {
    this.handlers.data(this, new TextEncoder().encode(raw))
  }
  /** FreeSWITCH drops the TCP connection */
  drop(): void {
    this.handlers.close(this)
  }

  authRequest(): void {
    this.receive('Content-Type: auth/request\n\n')
  }
  reply(text: string): void {
    this.receive(`Content-Type: command/reply\nReply-Text: ${text}\n\n`)
  }
  apiResponse(body: string): void {
    this.receive(`Content-Type: api/response\nContent-Length: ${body.length}\n\n${body}`)
  }
  event(headers: Record<string, string>): void {
    this.eventBody(`${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n`)
  }
  /** One event, body as FreeSWITCH sends it */
  eventBody(body: string): void {
    this.receive(`Content-Type: text/event-plain\nContent-Length: ${body.length}\n\n${body}`)
  }
  /** Run the full auth + subscribe handshake */
  handshake(): void {
    this.authRequest()
    this.reply('+OK accepted')
    this.reply('+OK event listener enabled plain')
  }
}

const SUBSCRIBE = 'event plain CHANNEL_CREATE CHANNEL_ANSWER CHANNEL_HANGUP_COMPLETE RECORD_STOP DTMF BACKGROUND_JOB\n\n'

// ---- Recorded events ---------------------------------------------------------------
// Verbatim event bodies from the FreeSWITCH the wire harness runs, captured while this
// bridge took a call from 15550142 to 15550100 and rang 15550101 (#3707).
type Recording =
  | 'channel-create-inbound'
  | 'channel-answer-inbound'
  | 'channel-create-leg'
  | 'channel-answer-leg'
  | 'background-job-invalid-gateway'

const recorded = (name: Recording): string => readFileSync(new URL(`./fixtures/esl/${name}.event`, import.meta.url), 'utf8')
/** The value of a header in a recorded event */
const header = (name: Recording, key: string): string => {
  const value = new RegExp(`^${key}: (.*)$`, 'm').exec(recorded(name))?.[1]
  if (!value) throw new Error(`${name} has no ${key} header`)
  return value
}
const RECORDED_CALLER = header('channel-create-inbound', 'Unique-ID')
const RECORDED_LEG = header('channel-answer-leg', 'Unique-ID')
/** A recorded leg event, as FreeSWITCH would send it for the leg `channelId` */
const legEvent = (name: 'channel-create-leg' | 'channel-answer-leg', channelId: string): string =>
  recorded(name).replaceAll(RECORDED_LEG, channelId)

/** The `bgapi originate` commands the client sent: the channel ID and job each one named */
function originations(sock: FakeSocket): Array<{ command: string; channelId: string; jobId: string }> {
  return sock.written
    .filter((w) => w.startsWith('bgapi originate '))
    .map((command) => ({
      command,
      channelId: /[{,]origination_uuid=([^,}]+)/.exec(command)?.[1] ?? '',
      jobId: /^Job-UUID: (\S+)$/m.exec(command)?.[1] ?? '',
    }))
}

/** Play a FreeSWITCH that makes the channel for every leg it is asked to originate */
function placeEveryLeg(sock: FakeSocket): void {
  const write = sock.write.bind(sock)
  sock.write = (text: string) => {
    write(text)
    const leg = originations(sock).find((o) => o.command === text)
    if (leg) queueMicrotask(() => sock.eventBody(legEvent('channel-create-leg', leg.channelId)))
  }
}

let sockets: FakeSocket[] = []

function stubBun(): void {
  vi.stubGlobal('Bun', {
    connect: vi.fn(async (opts: { socket: SocketHandlers }) => {
      const sock = new FakeSocket(opts.socket)
      sockets.push(sock)
      opts.socket.open(sock)
      return sock
    }),
  })
}

/** Let promise continuations run without advancing fake timers. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

async function connected(client: EslClient): Promise<FakeSocket> {
  const p = client.connect()
  await flush()
  const sock = sockets[sockets.length - 1]
  sock.handshake()
  await p
  return sock
}

describe('EslClient', () => {
  let client: EslClient

  beforeEach(() => {
    vi.useFakeTimers()
    sockets = []
    stubBun()
    client = new EslClient({ password: 'pw' })
  })

  afterEach(() => {
    client.disconnect()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('authenticates, subscribes to events once, and reports connected', async () => {
    const sock = await connected(client)
    expect(sock.written).toEqual(['auth pw\n\n', SUBSCRIBE])
    expect(client.isConnected()).toBe(true)
  })

  it('re-sends the event subscription after a dropped connection and reports connected again', async () => {
    const first = await connected(client)
    expect(first.written).toContain(SUBSCRIBE)

    first.drop()
    expect(client.isConnected()).toBe(false)

    await vi.advanceTimersByTimeAsync(1_500)
    expect(sockets).toHaveLength(2)
    const second = sockets[1]
    second.authRequest()
    expect(second.written).toEqual(['auth pw\n\n'])
    second.reply('+OK accepted')
    // The regression: this subscription used to be skipped on every reconnect.
    expect(second.written).toEqual(['auth pw\n\n', SUBSCRIBE])
    second.reply('+OK event listener enabled plain')

    expect(client.isConnected()).toBe(true)

    // ...and events on the new connection actually reach handlers
    const seen: BridgeEvent[] = []
    client.onEvent((e) => seen.push(e))
    second.event({ 'Event-Name': 'CHANNEL_CREATE', 'Unique-ID': 'abc', 'Caller-Caller-ID-Number': '+15550001' })
    expect(seen).toEqual([expect.objectContaining({ type: 'channel_create', channelId: 'abc' })])
  })

  it('does not let the auth +OK on a reconnect resolve an unrelated queued command', async () => {
    const first = await connected(client)
    first.drop()
    await vi.advanceTimersByTimeAsync(1_500)
    const second = sockets[1]

    // A command issued while the new connection is still handshaking must fail fast,
    // not sit in the queue where the auth +OK would resolve it.
    await expect(client.answer('uuid-1')).rejects.toThrow(/Not connected/)
    second.authRequest()
    second.reply('+OK accepted')
    second.reply('+OK event listener enabled plain')

    const pending = client.getChannelVar('uuid-1', 'x')
    second.apiResponse('value')
    await expect(pending).resolves.toBe('value')
  })

  it('emits connection_reset every time a handshake completes so the handler can reconcile', async () => {
    const seen: BridgeEvent['type'][] = []
    client.onEvent((e) => seen.push(e.type))
    const first = await connected(client)
    expect(seen).toEqual(['connection_reset'])

    first.drop()
    await vi.advanceTimersByTimeAsync(1_500)
    sockets[1].handshake()
    expect(seen).toEqual(['connection_reset', 'connection_reset'])
  })

  it('resets the reconnect backoff once a connection succeeds', async () => {
    const first = await connected(client)

    // Fail two reconnect attempts to grow the backoff (1s -> 2s -> 4s)...
    first.drop()
    await vi.advanceTimersByTimeAsync(1_500)
    sockets[1].drop()
    await vi.advanceTimersByTimeAsync(2_600)
    expect(sockets).toHaveLength(3)
    // ...then succeed.
    sockets[2].handshake()
    expect(client.isConnected()).toBe(true)

    // The next drop must reconnect after ~1s again, not stay at the grown delay.
    sockets[2].drop()
    await vi.advanceTimersByTimeAsync(1_300)
    expect(sockets).toHaveLength(4)
  })

  it('discards a partial frame from the dead connection instead of mis-framing the new stream', async () => {
    const first = await connected(client)
    // Half a frame: headers announce a 100-byte body that never arrives.
    first.receive('Content-Type: api/response\nContent-Length: 100\n\npartial')
    first.drop()

    await vi.advanceTimersByTimeAsync(1_500)
    const second = sockets[1]
    second.handshake() // would be swallowed by the stale buffer before the fix
    expect(client.isConnected()).toBe(true)
    expect(second.written).toContain(SUBSCRIBE)
  })

  it('rejects in-flight commands when the connection closes', async () => {
    const sock = await connected(client)
    const pending = client.getChannelVar('uuid-1', 'x')
    const assertion = expect(pending).rejects.toThrow(/closed/)
    sock.drop()
    await assertion
  })

  it('times out a command that never gets a reply, and does not misattribute the late reply', async () => {
    const sock = await connected(client)
    const slow = client.getChannelVar('uuid-1', 'slow')
    const slowAssertion = expect(slow).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(10_001)
    await slowAssertion

    const next = client.getChannelVar('uuid-1', 'next')
    sock.apiResponse('late-reply-for-slow') // belongs to the timed-out command
    sock.apiResponse('reply-for-next')
    await expect(next).resolves.toBe('reply-for-next')
  })

  it('does not reconnect after an explicit disconnect()', async () => {
    await connected(client)
    client.disconnect()
    expect(client.isConnected()).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(1)
  })

  it('a late close from a superseded socket does not tear down the live connection', async () => {
    const first = await connected(client)
    first.drop()
    await vi.advanceTimersByTimeAsync(1_500)
    const second = sockets[1]
    second.handshake()
    expect(client.isConnected()).toBe(true)

    first.drop() // duplicate/late close of the old socket
    expect(client.isConnected()).toBe(true)
  })

  it('does not reconnect after an authentication failure', async () => {
    const p = client.connect()
    const assertion = expect(p).rejects.toThrow(/Authentication failed/)
    await flush()
    sockets[0].authRequest()
    sockets[0].reply('-ERR invalid')
    await assertion
    sockets[0].drop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(1)
  })

  it('originate puts each SIP header on the INVITE as a sip_h_ channel variable', async () => {
    const sock = await connected(client)
    placeEveryLeg(sock)
    await client.originate({
      channelId: 'llamenos-leg-1',
      endpoint: 'sofia/internal/vol_0123456789abcdef',
      callerId: 'Llamenos',
      timeout: 30,
      sipHeaders: { 'X-Llamenos-Push-Ref': '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6' },
    })
    expect(originations(sock)[0].command).toContain('{ignore_display_updates=true,origination_caller_id_number=Llamenos,originate_timeout=30,sip_h_X-Llamenos-Push-Ref=3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6,origination_uuid=llamenos-leg-1}sofia/internal/vol_0123456789abcdef &park()')
  })

  it('originate makes the leg refuse display updates, whatever the SIP profile says (#3694)', async () => {
    const sock = await connected(client)
    placeEveryLeg(sock)
    // A bare leg, a leg with a caller ID, and a leg with everything: none can opt out.
    for (const params of [
      { channelId: 'llamenos-leg-1', endpoint: 'sofia/gateway/trunk/+15550200' },
      { channelId: 'llamenos-leg-2', endpoint: 'sofia/gateway/trunk/+15550200', callerId: '+15550100', timeout: 30 },
      { channelId: 'llamenos-leg-3', endpoint: 'sofia/internal/vol_0123456789abcdef', callerId: 'Llamenos', timeout: 30, sipHeaders: { 'X-Llamenos-Call-Id': 'c1' } },
    ]) {
      await client.originate(params)
      expect(originations(sock).at(-1)?.command).toMatch(/^bgapi originate \{ignore_display_updates=true[,}]/)
    }
  })

  it('originate refuses a SIP header value that could rewrite the dial string', async () => {
    const sock = await connected(client)
    await expect(
      client.originate({ channelId: 'llamenos-leg-1', endpoint: 'sofia/internal/x', sipHeaders: { 'X-Llamenos-Push-Ref': 'a,absolute_codec_string=PCMU}' } })
    ).rejects.toThrow(/Refusing SIP header value/)
    expect(originations(sock)).toEqual([])
  })

  // #3707: the app args must come back on the leg's events, and the connection must stay
  // usable while the volunteer's phone rings.
  describe('originate', () => {
    const params = { channelId: 'llamenos-leg-1', endpoint: 'sofia/gateway/trunk/+15550200', appArgs: 'dialed,parent-1,token-1' }

    it('sends the app args as one channel variable, in the background, under the given channel ID', async () => {
      const sock = await connected(client)
      placeEveryLeg(sock)
      await client.originate(params)

      const [sent] = originations(sock)
      expect(sent.command).toContain('llamenos_app_args=dialed\\,parent-1\\,token-1')
      expect(sent.channelId).toBe('llamenos-leg-1')
      expect(sent.jobId).not.toBe('')
    })

    it('resolves when the PBX has the leg — still ringing — and takes other commands until then', async () => {
      const sock = await connected(client)
      let placed = false
      const originating = client.originate(params).then(() => {
        placed = true
      })

      const other = client.getChannelVar('uuid-1', 'x')
      sock.apiResponse('value')
      await expect(other).resolves.toBe('value')
      await flush()
      expect(placed).toBe(false)

      sock.eventBody(legEvent('channel-create-leg', params.channelId))
      await originating
      expect(placed).toBe(true)
    })

    it('rejects when the PBX makes no channel for it', async () => {
      const sock = await connected(client)
      const originating = client.originate(params)
      const assertion = expect(originating).rejects.toThrow('originate failed: -ERR INVALID_GATEWAY')
      const [{ jobId }] = originations(sock)
      sock.eventBody(recorded('background-job-invalid-gateway').replaceAll(header('background-job-invalid-gateway', 'Job-UUID'), jobId))
      await assertion
    })

    it('rejects, and kills the leg in case it is placed later, when the PBX says nothing', async () => {
      const sock = await connected(client)
      const originating = client.originate(params)
      const assertion = expect(originating).rejects.toThrow(/unconfirmed/)
      await vi.advanceTimersByTimeAsync(10_001)
      await assertion
      expect(sock.written.at(-1)).toBe('api uuid_kill llamenos-leg-1\n\n')
    })

    it('rejects when the connection closes before the leg is confirmed', async () => {
      const sock = await connected(client)
      const originating = client.originate(params)
      const assertion = expect(originating).rejects.toThrow(/closed/)
      sock.drop()
      await assertion
    })

    it('refuses app args that could rewrite the dial string', async () => {
      const sock = await connected(client)
      await expect(client.originate({ ...params, appArgs: 'dialed,a},b' })).rejects.toThrow(/Refusing app args/)
      expect(originations(sock)).toEqual([])
    })
  })

  describe('recorded channel events', () => {
    async function translate(...bodies: string[]): Promise<BridgeEvent[]> {
      const sock = await connected(client)
      const seen: BridgeEvent[] = []
      client.onEvent((e) => seen.push(e))
      for (const body of bodies) sock.eventBody(body)
      return seen
    }

    it('an incoming call enters on CHANNEL_CREATE, with no app args', async () => {
      const seen = await translate(recorded('channel-create-inbound'), recorded('channel-answer-inbound'))
      expect(seen).toEqual([
        expect.objectContaining({ type: 'channel_create', channelId: RECORDED_CALLER, callerNumber: '15550142', calledNumber: '15550100', args: undefined }),
        expect.objectContaining({ type: 'channel_answer', channelId: RECORDED_CALLER }),
      ])
    })

    it("the bridge's leg enters only when answered, carrying the args it was originated with", async () => {
      expect(await translate(recorded('channel-create-leg'))).toEqual([])
      const sock = sockets[0]
      const seen: BridgeEvent[] = []
      client.onEvent((e) => seen.push(e))
      sock.eventBody(recorded('channel-answer-leg'))
      expect(seen).toEqual([
        expect.objectContaining({ type: 'channel_create', channelId: RECORDED_LEG, args: ['dialed', RECORDED_CALLER, 'volunteer-token-1'] }),
      ])
    })

    it('a leg whose answer carries no app args still enters as the leg it is', async () => {
      const seen = await translate(recorded('channel-answer-leg').replace(/^variable_llamenos_app_args: .*\n/m, ''))
      expect(seen).toEqual([expect.objectContaining({ type: 'channel_create', channelId: RECORDED_LEG, args: undefined })])
    })

    it('an outbound channel the bridge did not dial is not announced as a caller', async () => {
      expect(await translate(legEvent('channel-create-leg', '0b7f2c1e-0000-4000-8000-000000000001'))).toEqual([])
    })
  })

  it('listChannels parses FreeSWITCH `show channels as json`, including the empty reply', async () => {
    const sock = await connected(client)
    const p = client.listChannels()
    sock.apiResponse(JSON.stringify({ row_count: 1, rows: [{ uuid: 'u1', state: 'CS_EXECUTE', cid_num: '+1555' }] }))
    await expect(p).resolves.toEqual([{ id: 'u1', state: 'CS_EXECUTE', caller: '+1555' }])

    const empty = client.listChannels()
    sock.apiResponse('{"row_count":0}')
    await expect(empty).resolves.toEqual([])
  })

  // #2297: the worker stops tracking caller audio once this resolves.
  describe('deleteRecording', () => {
    it('removes the file, and treats an already-missing file as deleted', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'esl-rec-'))
      try {
        const file = path.join(dir, 'voicemail-1.wav')
        await writeFile(file, 'audio')
        await expect(client.deleteRecording(file)).resolves.toBeUndefined()
        await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(client.deleteRecording(file)).resolves.toBeUndefined()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('rejects when the file is still there and cannot be removed', async () => {
      if (process.getuid?.() === 0) return // root ignores directory permissions
      const dir = await mkdtemp(path.join(tmpdir(), 'esl-rec-'))
      const file = path.join(dir, 'voicemail-2.wav')
      await writeFile(file, 'audio')
      await chmod(dir, 0o500)
      try {
        await expect(client.deleteRecording(file)).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        await chmod(dir, 0o700)
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  // #3650, on the wire: a real inbound call drives the handler, and the handler's
  // legs go out through this real client. The originate command FreeSWITCH
  // receives — channel variables, dial string, cid arguments — must not carry the
  // caller's number.
  describe('ringing a volunteer for a real inbound call', () => {
    const handlerConfig: BridgeConfig = {
      pbxType: 'freeswitch',
      ariUrl: '',
      ariRestUrl: '',
      ariUsername: '',
      ariPassword: '',
      eslHost: 'localhost',
      eslPort: 8021,
      eslPassword: 'pw',
      kamailioJsonrpcUrl: '',
      workerWebhookUrl: 'http://worker:3000',
      bridgeSecret: 'secret',
      bridgePort: 3000,
      bridgeHost: '0.0.0.0',
      stasisApp: 'llamenos',
      connectionTimeoutMs: 60_000,
    }

    let handler: CommandHandler
    let posts: Array<{ path: string; channelId: string }>
    let answers: BridgeCommand[]

    beforeEach(() => {
      posts = []
      answers = []
      const worker = {
        sendWebhookForCommands: async (path: string, payload: WebhookPayload) => {
          posts.push({ path, channelId: payload.channelId })
          if (path === WORKER_PATHS.userAnswer) return answers
          if (path !== WORKER_PATHS.incoming) return []
          return [{ action: 'queue', queueName: payload.channelId, waitMusicEvent: 'wait_music', exitEvent: 'queue_exit' }]
        },
      } as unknown as WebhookSender
      handler = new CommandHandler(client, worker, handlerConfig)
    })

    afterEach(() => handler.dispose())

    /** The recorded caller dials the hotline and the handler takes the call */
    async function inboundCall(): Promise<FakeSocket> {
      const sock = await connected(client)
      placeEveryLeg(sock)
      // Answer every api command the handler sends.
      const write = sock.write.bind(sock)
      sock.write = (text: string) => {
        write(text)
        if (text.startsWith('api ')) queueMicrotask(() => sock.apiResponse('+OK'))
      }
      client.onEvent((e) => void handler.handleEvent(e))
      sock.eventBody(recorded('channel-create-inbound'))
      await flush()
      return sock
    }

    it("sends FreeSWITCH the hotline number as a phone leg's caller ID, and the caller's number in no originate", async () => {
      const sock = await inboundCall()

      await handler.ringVolunteers({
        parentCallSid: RECORDED_CALLER,
        volunteers: [{ pubkey: 'tok-phone', phone: '+15550200' }],
        appTargets: [{ callToken: 'tok-app', sipEndpoint: 'vol_0123456789abcdef_ring' }],
        pushRef: '3f9c0e2a7b1d4c58a6e0f1b2c3d4e5f6',
      })

      const sent = originations(sock).map((o) => o.command)
      expect(sent).toHaveLength(2)
      expect(sent[0]).toContain('origination_caller_id_number=15550100')
      expect(sent[0]).toContain(' XML default 15550100')
      // Both legs refuse the display update FreeSWITCH would send after answer (#3694).
      expect(sent[0]).toContain('ignore_display_updates=true')
      expect(sent[1]).toContain('ignore_display_updates=true')
      expect(sent[1]).toContain('origination_caller_id_number=Llamenos')
      // The whole command text of every originate, so a variable added later
      // cannot carry it unnoticed.
      expect(sent.join('\n')).not.toContain('15550142')
    })

    it('joins an answered volunteer leg to the caller, and never announces it as a call (#3707)', async () => {
      answers = [{ action: 'bridge', queueName: RECORDED_CALLER, record: false }]
      const sock = await inboundCall()
      const [legId] = await handler.ringVolunteers({ parentCallSid: RECORDED_CALLER, volunteers: [{ pubkey: 'volunteer-token-1', phone: '15550101' }] })

      sock.eventBody(legEvent('channel-answer-leg', legId))
      await flush()

      expect(posts).toEqual([
        { path: WORKER_PATHS.incoming, channelId: RECORDED_CALLER },
        { path: CALLBACK_PATHS.wait_music, channelId: RECORDED_CALLER },
        { path: WORKER_PATHS.userAnswer, channelId: legId },
      ])
      expect(sock.written).toContain(`api uuid_bridge ${RECORDED_CALLER} ${legId}\n\n`)
    })
  })
})
