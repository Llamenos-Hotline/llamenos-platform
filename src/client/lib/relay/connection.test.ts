/**
 * Remote wipe over the relay (#1093), and event keys that change under a live
 * connection (#4298).
 *
 * Drives a real `RelayConnection` through a scripted socket: challenge → auth →
 * authenticated, then server frames. Server signatures are real Ed25519 over the
 * exact strings the server signs (`apps/worker/lib/ws-manager.ts`), and
 * `ed25519Verify` is backed by @noble/curves, so a forged or misdirected
 * signature fails exactly as it would through the Rust verifier.
 *
 * The wipe is observed through its effects: `wipeKey()` called and the
 * `device:wiped` window event dispatched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@shared/encoding'
import { WS_PROTOCOL_VERSION } from '@protocol/schemas/ws-messages'
import { KIND_HUB_INCIDENT, KIND_HUB_KEYS } from '@shared/event-kinds'

const wipeKey = vi.fn(async () => {})
/** The epochs whose event key the client holds. */
const heldEpochs = new Set<number>()

vi.mock('../key-manager', () => ({ wipeKey }))

vi.mock('../platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../platform')>()),
  signWsChallenge: vi.fn(async () => '00'.repeat(64)),
  ed25519Verify: vi.fn(async (messageHex: string, sigHex: string, pubkeyHex: string) => {
    try {
      return ed25519.verify(hexToBytes(sigHex), hexToBytes(messageHex), hexToBytes(pubkeyHex))
    } catch {
      return false
    }
  }),
  // The scripted server sends event payloads in the clear: "decryption" is the
  // identity, so a test controls exactly what content the client sees.
  // The mocked keyring holds the epochs of the keys stored in it.
  setServerEventKeys: vi.fn(async (keys: ReadonlyArray<{ epoch: number }>) => {
    for (const key of keys) heldEpochs.add(key.epoch)
  }),
  openServerEvent: vi.fn(async (_hubId: string, _kind: number, epoch: number, payload: string) =>
    heldEpochs.has(epoch) ? { status: 'opened', json: payload } : { status: 'no_event_key' }),
}))

class ScriptedSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readyState = ScriptedSocket.CONNECTING
  readonly sent: string[] = []

  constructor() {
    super()
    queueMicrotask(() => {
      this.readyState = ScriptedSocket.OPEN
      this.dispatchEvent(new Event('open'))
    })
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.readyState === ScriptedSocket.CLOSED) return
    this.readyState = ScriptedSocket.CLOSED
    this.dispatchEvent(new Event('close'))
  }

  /** Deliver a server frame to the client. */
  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
  }
}

const sockets: ScriptedSocket[] = []

vi.mock('../net', () => ({
  createRelaySocket: vi.fn(() => {
    const socket = new ScriptedSocket()
    sockets.push(socket)
    return socket
  }),
}))

const { RelayConnection, EVENT_KEY_REFRESH_INTERVAL_MS } = await import('./connection')

const serverSecret = ed25519.utils.randomSecretKey()
const serverPubkey = bytesToHex(ed25519.getPublicKey(serverSecret))
const attackerSecret = ed25519.utils.randomSecretKey()
const devicePubkey = bytesToHex(ed25519.getPublicKey(ed25519.utils.randomSecretKey()))
const otherDevicePubkey = bytesToHex(ed25519.getPublicKey(ed25519.utils.randomSecretKey()))

function sign(secret: Uint8Array, message: string): string {
  return bytesToHex(ed25519.sign(utf8ToBytes(message), secret))
}

/** The frame `sendSignedWipeToUser(target, payload)` puts on the wire. */
function signedWipeFrame(
  target: string,
  opts: { ts?: number; secret?: Uint8Array; extra?: Record<string, unknown> } = {},
) {
  const ts = opts.ts ?? Date.now()
  const sig = sign(opts.secret ?? serverSecret, `${WS_PROTOCOL_VERSION}:device:wipe:${target}:${ts}`)
  return {
    type: 'device:wipe',
    reason: 'admin-erasure',
    timestamp: new Date(ts).toISOString(),
    ...opts.extra,
    sig,
    ts,
  }
}

/** A hub event the server genuinely signed, whose decrypted content is `content`. */
function signedHubEvent(hubId: string, kind: number, content: unknown, epoch = 1) {
  const ts = Date.now()
  const payload = JSON.stringify(content)
  const sig = sign(serverSecret, `${WS_PROTOCOL_VERSION}:${hubId}:${kind}:${epoch}:${payload}:${ts}`)
  return { type: 'event', v: WS_PROTOCOL_VERSION, hubId, kind, payload, epoch, ts, sig }
}

/** Let every in-flight verification settle: all mocks resolve without I/O. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

let wipedEvents: Array<{ reason: string }>
const onWiped = (e: Event) => wipedEvents.push((e as CustomEvent<{ reason: string }>).detail)

const fetchEventKeys = vi.fn(async (): Promise<Array<{ hubId: string; epoch: number; keyHex: string }>> => [])
const keysFor = (epoch: number) => [{ hubId: 'hub-1', epoch, keyHex: '00'.repeat(32) }]

async function connectAuthenticated() {
  const connection = new RelayConnection({
    relayUrl: 'ws://relay.test/ws', serverPubkey, devicePubkey, fetchEventKeys,
  })
  await connection.connect()
  const socket = sockets[sockets.length - 1]
  socket.receive({ type: 'challenge', nonce: 'ab'.repeat(32) })
  socket.receive({ type: 'authenticated', hubs: ['hub-1'] })
  await vi.waitFor(() => expect(connection.getState()).toBe('connected'))
  return { connection, socket }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', ScriptedSocket)
  sockets.length = 0
  wipeKey.mockClear()
  heldEpochs.clear()
  heldEpochs.add(1)
  fetchEventKeys.mockReset()
  fetchEventKeys.mockResolvedValue([])
  wipedEvents = []
  window.addEventListener('device:wiped', onWiped)
  localStorage.setItem('wipe-test-sentinel', '1')
})

afterEach(() => {
  window.removeEventListener('device:wiped', onWiped)
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('RelayConnection remote wipe', () => {
  it('wipes on a server-signed top-level device:wipe frame aimed at this device', async () => {
    const { connection, socket } = await connectAuthenticated()

    socket.receive(signedWipeFrame(devicePubkey, { extra: { targetUserId: devicePubkey, reason: 'user-erasure' } }))

    await vi.waitFor(() => expect(wipeKey).toHaveBeenCalledTimes(1))
    expect(wipedEvents).toEqual([{ reason: 'user-erasure' }])
    expect(localStorage.getItem('wipe-test-sentinel')).toBeNull()
    // The connection is torn down for good: no reconnect with a wiped key.
    expect(connection.getState()).toBe('disconnected')
    expect(socket.readyState).toBe(ScriptedSocket.CLOSED)
    await settle()
    expect(sockets).toHaveLength(1)
  })

  it('honours a device-revocation wipe that names this device', async () => {
    const { socket } = await connectAuthenticated()

    socket.receive(signedWipeFrame(devicePubkey, {
      extra: { targetDevicePubkey: devicePubkey, reason: 'device-revocation' },
    }))

    await vi.waitFor(() => expect(wipeKey).toHaveBeenCalledTimes(1))
    expect(wipedEvents).toEqual([{ reason: 'device-revocation' }])
  })

  it('never derives a wipe from encrypted hub-event content, however well signed', async () => {
    const { connection, socket } = await connectAuthenticated()
    const delivered: unknown[] = []
    connection.subscribe('hub-1', [1], (_kind, content) => delivered.push(content))

    socket.receive(signedHubEvent('hub-1', 1, { type: 'device:wipe', reason: 'admin-erasure' }))
    await settle()

    expect(wipeKey).not.toHaveBeenCalled()
    expect(wipedEvents).toEqual([])
    expect(localStorage.getItem('wipe-test-sentinel')).toBe('1')
    expect(connection.getState()).toBe('connected')
    // It is an ordinary (unknown-type) event, not swallowed by a wipe branch.
    expect(delivered).toEqual([{ type: 'device:wipe', reason: 'admin-erasure' }])
  })

  it('ignores a correctly signed wipe for a different device', async () => {
    const { connection, socket } = await connectAuthenticated()

    socket.receive(signedWipeFrame(otherDevicePubkey))
    socket.receive(signedWipeFrame(otherDevicePubkey, { extra: { targetDevicePubkey: otherDevicePubkey } }))
    await settle()

    expect(wipeKey).not.toHaveBeenCalled()
    expect(wipedEvents).toEqual([])
    expect(connection.getState()).toBe('connected')
  })

  it('ignores a validly signed wipe whose explicit target names another device', async () => {
    const { socket } = await connectAuthenticated()

    socket.receive(signedWipeFrame(devicePubkey, { extra: { targetDevicePubkey: otherDevicePubkey } }))
    socket.receive(signedWipeFrame(devicePubkey, { extra: { targetUserId: otherDevicePubkey } }))
    await settle()

    expect(wipeKey).not.toHaveBeenCalled()
    expect(wipedEvents).toEqual([])
  })

  it('ignores unsigned, forged and malformed wipe frames', async () => {
    const { socket } = await connectAuthenticated()

    socket.receive({ type: 'device:wipe', reason: 'admin-erasure', ts: Date.now() })
    socket.receive({ type: 'device:wipe', reason: 'admin-erasure', ts: Date.now(), sig: '' })
    socket.receive(signedWipeFrame(devicePubkey, { secret: attackerSecret }))
    socket.receive({ ...signedWipeFrame(devicePubkey), ts: Date.now() + 1 })
    socket.receive({ ...signedWipeFrame(devicePubkey), ts: String(Date.now()) })
    await settle()

    expect(wipeKey).not.toHaveBeenCalled()
    expect(wipedEvents).toEqual([])
  })

  it('ignores a genuinely signed wipe that is stale or from the future', async () => {
    const { socket } = await connectAuthenticated()

    socket.receive(signedWipeFrame(devicePubkey, { ts: Date.now() - 6 * 60 * 1000 }))
    socket.receive(signedWipeFrame(devicePubkey, { ts: Date.now() + 60 * 1000 }))
    await settle()

    expect(wipeKey).not.toHaveBeenCalled()
    expect(wipedEvents).toEqual([])
  })

  it('ignores a wipe that arrives before the socket authenticated', async () => {
    const connection = new RelayConnection({
      relayUrl: 'ws://relay.test/ws', serverPubkey, devicePubkey, fetchEventKeys,
    })
    await connection.connect()
    const socket = sockets[sockets.length - 1]

    socket.receive(signedWipeFrame(devicePubkey))
    await settle()

    expect(wipeKey).not.toHaveBeenCalled()
    expect(wipedEvents).toEqual([])
    connection.close()
  })

  it('wipes once even if the server sends the frame twice', async () => {
    const { socket } = await connectAuthenticated()
    const frame = signedWipeFrame(devicePubkey)

    socket.receive(frame)
    socket.receive(frame)
    await vi.waitFor(() => expect(wipeKey).toHaveBeenCalledTimes(1))
    await settle()

    expect(wipeKey).toHaveBeenCalledTimes(1)
    expect(wipedEvents).toHaveLength(1)
  })
})

describe('RelayConnection hub incident doorbell (KIND_HUB_INCIDENT)', () => {
  it('delivers the type-less {incidentId, state} payload to KIND_HUB_INCIDENT subscribers', async () => {
    const { connection, socket } = await connectAuthenticated()
    const delivered: Array<{ kind: number; content: unknown; hubId: string }> = []
    connection.subscribe('hub-1', [KIND_HUB_INCIDENT], (kind, content, hubId) => delivered.push({ kind, content, hubId }))

    socket.receive(signedHubEvent('hub-1', KIND_HUB_INCIDENT, { incidentId: 'inc-1', state: 'opened' }))
    await vi.waitFor(() => expect(delivered).toHaveLength(1))

    expect(delivered[0]).toEqual({
      kind: KIND_HUB_INCIDENT,
      content: { type: 'hub:incident', incidentId: 'inc-1', state: 'opened' },
      hubId: 'hub-1',
    })
    connection.close()
  })

  it('drops an incident payload carrying anything beyond {incidentId, state}', async () => {
    const { connection, socket } = await connectAuthenticated()
    const delivered: unknown[] = []
    connection.subscribe('hub-1', [KIND_HUB_INCIDENT], (_kind, content) => delivered.push(content))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    socket.receive(signedHubEvent('hub-1', KIND_HUB_INCIDENT, { incidentId: 'inc-1', state: 'opened', category: 'spam' }))
    await settle()

    expect(delivered).toEqual([])
    expect(errors).toHaveBeenCalledWith('[relay] hub incident event does not match its schema; dropped')
    errors.mockRestore()
    connection.close()
  })
})

describe('RelayConnection hub keys doorbell (KIND_HUB_KEYS)', () => {
  it('delivers the type-less {change} payload to KIND_HUB_KEYS subscribers', async () => {
    const { connection, socket } = await connectAuthenticated()
    const delivered: Array<{ kind: number; content: unknown; hubId: string }> = []
    connection.subscribe('hub-1', [KIND_HUB_KEYS], (kind, content, hubId) => delivered.push({ kind, content, hubId }))

    socket.receive(signedHubEvent('hub-1', KIND_HUB_KEYS, { change: 'grants' }))
    await vi.waitFor(() => expect(delivered).toHaveLength(1))

    expect(delivered[0]).toEqual({ kind: KIND_HUB_KEYS, content: { type: 'hub:keys', change: 'grants' }, hubId: 'hub-1' })
    connection.close()
  })

  it('drops a hub keys payload carrying anything beyond {change}', async () => {
    const { connection, socket } = await connectAuthenticated()
    const delivered: unknown[] = []
    connection.subscribe('hub-1', [KIND_HUB_KEYS], (_kind, content) => delivered.push(content))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    socket.receive(signedHubEvent('hub-1', KIND_HUB_KEYS, { change: 'chain', group: 'members', epoch: 2 }))
    await settle()

    expect(delivered).toEqual([])
    expect(errors).toHaveBeenCalledWith('[relay] hub keys event does not match its schema; dropped')
    errors.mockRestore()
    connection.close()
  })
})

describe('RelayConnection event keys', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A subscriber of hub-1 ring events, and the calls it has been rung for. */
  async function connectSubscribed() {
    const { connection, socket } = await connectAuthenticated()
    const rung: string[] = []
    connection.subscribe('hub-1', [1000], (_kind, content) => {
      if ('callId' in content) rung.push(String(content.callId))
    })
    return { connection, socket, rung }
  }

  const ring = (callId: string, epoch: number) =>
    signedHubEvent('hub-1', 1000, { type: 'call:ring', callId }, epoch)

  it('delivers rings under the next day\'s key after one refetch', async () => {
    const { connection, socket, rung } = await connectSubscribed()
    fetchEventKeys.mockResolvedValue(keysFor(2))

    socket.receive(ring('CA-1', 2))
    socket.receive(ring('CA-2', 2))

    await vi.waitFor(() => expect(rung).toEqual(['CA-1', 'CA-2']))
    expect(fetchEventKeys).toHaveBeenCalledTimes(1)
    connection.close()
  })

  it('keeps an event that arrives within the interval for the next request', async () => {
    const { connection, socket, rung } = await connectSubscribed()
    vi.useFakeTimers()
    // The first answer lacks the day's key; the second has it.
    fetchEventKeys.mockResolvedValueOnce([])
    fetchEventKeys.mockResolvedValue(keysFor(2))

    socket.receive(ring('CA-1', 2))
    await vi.advanceTimersByTimeAsync(0)
    socket.receive(ring('CA-2', 2))
    await vi.advanceTimersByTimeAsync(EVENT_KEY_REFRESH_INTERVAL_MS - 1)
    expect(fetchEventKeys).toHaveBeenCalledTimes(1)
    expect(rung).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(fetchEventKeys).toHaveBeenCalledTimes(2)
    expect(rung).toEqual(['CA-2'])
    connection.close()
  })

  it('makes no request for an event it opens, or after close', async () => {
    const { connection, socket, rung } = await connectSubscribed()
    vi.useFakeTimers()

    socket.receive(ring('CA-1', 1))
    await vi.advanceTimersByTimeAsync(0)
    expect(rung).toEqual(['CA-1'])

    socket.receive(ring('CA-2', 2))
    connection.close()
    await vi.advanceTimersByTimeAsync(EVENT_KEY_REFRESH_INTERVAL_MS)
    expect(fetchEventKeys).not.toHaveBeenCalled()
  })

  it('stores nothing when the answer lands after close', async () => {
    const { connection, socket } = await connectSubscribed()
    let answer: (keys: ReturnType<typeof keysFor>) => void = () => {}
    fetchEventKeys.mockImplementation(() => new Promise(resolve => { answer = resolve }))

    socket.receive(ring('CA-1', 2))
    await vi.waitFor(() => expect(fetchEventKeys).toHaveBeenCalledTimes(1))
    connection.close()
    answer(keysFor(2))
    await settle()

    expect(heldEpochs.has(2)).toBe(false)
  })
})
