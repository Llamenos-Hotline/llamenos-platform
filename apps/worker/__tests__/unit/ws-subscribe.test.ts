import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createConnectionData, createWsHandler, MEMBERSHIP_READ_MIN_INTERVAL_MS, MEMBERSHIP_READ_TIMEOUT_MS } from '../../routes/ws'
import type { WsConnectionData } from '../../routes/ws'
import { initConnectionManager } from '../../lib/ws-manager'
import type { ConnectionManager } from '../../lib/ws-manager'
import { KIND_CALL_RING } from '@shared/event-kinds'

/**
 * A hub gained after the socket authenticated — created by the user, or one an
 * admin just confirmed them into — is subscribed on the same channel (#4299).
 * Driven through the real message handler and the real ConnectionManager, and
 * asserted through delivery.
 */

const PUBKEY = 'a'.repeat(64)
const handler = createWsHandler()
let manager: ConnectionManager

beforeEach(() => {
  vi.useFakeTimers()
  manager = initConnectionManager(new Uint8Array(32).fill(1))
})

afterEach(() => {
  vi.useRealTimers()
})

/** An authenticated socket whose membership at authentication was `hubs`. */
function connect(hubs: string[], membership: () => Promise<{ hubs: string[] } | null>) {
  const lookupUser = vi.fn(membership)
  const frames: Array<Record<string, unknown>> = []
  const data = createConnectionData(lookupUser)
  const socket = {
    data,
    readyState: 1,
    sendText: (text: string) => { frames.push(JSON.parse(text) as Record<string, unknown>) },
    send: (text: string) => { frames.push(JSON.parse(text) as Record<string, unknown>) },
    close: vi.fn(() => { socket.readyState = 3 }),
  }
  const ws = socket as unknown as import('bun').ServerWebSocket<WsConnectionData>
  data.authenticated = true
  data.connState = { pubkey: PUBKEY, ws: ws as unknown as WebSocket, hubs: new Set(hubs), lastReplayAt: 0 }
  manager.register(data.connState)
  const subscribe = (hubId: string) =>
    handler.message(ws, JSON.stringify({ type: 'subscribe', hubId, kinds: [KIND_CALL_RING] }))
  const replies = (type: string) => frames.filter(f => f.type === type).map(f => f.hubId)
  /** Run any membership read that is due, and the reply that follows it. */
  const settle = async () => { await vi.advanceTimersByTimeAsync(0) }
  return { socket, frames, lookupUser, subscribe, settle, replies }
}

describe('subscribing to a hub gained after authentication', () => {
  it('admits it and delivers its events on the same socket', async () => {
    const c = connect(['hub-1'], async () => ({ hubs: ['hub-1', 'hub-2'] }))

    c.subscribe('hub-2')
    await c.settle()
    manager.publishToHub('hub-2', KIND_CALL_RING, 'payload', 1)

    expect(c.replies('subscribed')).toEqual(['hub-2'])
    expect(c.replies('event')).toEqual(['hub-2'])
    expect(c.socket.close).not.toHaveBeenCalled()
  })

  it('refuses a hub the user is not a member of, after one shared read for a burst', async () => {
    const c = connect(['hub-1'], async () => ({ hubs: ['hub-1'] }))

    c.subscribe('hub-2')
    c.subscribe('hub-3')
    await c.settle()
    manager.publishToHub('hub-2', KIND_CALL_RING, 'payload', 1)

    expect(c.frames.filter(f => f.type === 'error').map(f => f.code)).toEqual(['not_member', 'not_member'])
    expect(c.replies('event')).toEqual([])
    expect(c.lookupUser).toHaveBeenCalledTimes(1)
  })

  it('admits a hub gained just after a read, once the minimum interval has passed', async () => {
    let member = false
    const c = connect(['hub-1'], async () => ({ hubs: member ? ['hub-1', 'hub-2'] : ['hub-1'] }))
    c.subscribe('global')
    await c.settle()

    member = true
    c.subscribe('hub-2')
    await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_MIN_INTERVAL_MS - 1)
    expect(c.lookupUser).toHaveBeenCalledTimes(1)
    expect(c.replies('subscribed')).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(c.lookupUser).toHaveBeenCalledTimes(2)
    expect(c.replies('subscribed')).toEqual(['hub-2'])
  })

  it('answers a subscribe sent during a read from a later read', async () => {
    let answer: (hubs: string[]) => void = () => {}
    const c = connect(['hub-1'], () => new Promise(resolve => { answer = hubs => resolve({ hubs }) }))
    c.subscribe('hub-2')
    await c.settle()

    // hub-3 is gained after the first read began, so that read cannot list it.
    c.subscribe('hub-3')
    answer(['hub-1', 'hub-2'])
    await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_MIN_INTERVAL_MS)
    answer(['hub-1', 'hub-2', 'hub-3'])
    await c.settle()

    expect(c.replies('subscribed')).toEqual(['hub-2', 'hub-3'])
    expect(c.lookupUser).toHaveBeenCalledTimes(2)
  })

  it('gives up on a lookup that never answers and reads again', async () => {
    let answers = false
    const c = connect(['hub-1'], () => answers
      ? Promise.resolve({ hubs: ['hub-1', 'hub-2'] })
      : new Promise(() => {}))
    c.subscribe('hub-2')
    await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_TIMEOUT_MS)
    expect(c.frames.filter(f => f.type === 'error').map(f => f.code)).toEqual(['not_member'])

    answers = true
    c.subscribe('hub-2')
    await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_MIN_INTERVAL_MS)
    expect(c.replies('subscribed')).toEqual(['hub-2'])
  })

  it('reads again when a membership is revoked while it is reading', async () => {
    let revoked = false
    const c = connect(['hub-1'], async () => {
      // What the first read saw, before the revocation landed mid-read.
      const hubs = revoked ? ['hub-1'] : ['hub-1', 'hub-2']
      if (!revoked) {
        revoked = true
        manager.evictMember(PUBKEY, 'hub-2')
      }
      return { hubs }
    })

    c.subscribe('hub-2')
    await c.settle()
    manager.publishToHub('hub-2', KIND_CALL_RING, 'payload', 1)

    expect(c.lookupUser).toHaveBeenCalledTimes(2)
    expect(c.replies('subscribed')).toEqual([])
    expect(c.replies('event')).toEqual([])
  })

  it('subscribes nothing when the read finds the account gone', async () => {
    const c = connect(['hub-1'], async () => null)

    c.subscribe('hub-2')
    await c.settle()
    manager.publishToHub('hub-2', KIND_CALL_RING, 'payload', 1)

    expect(c.socket.close).toHaveBeenCalledWith(4001, 'Account deactivated')
    expect(c.frames).toEqual([])
  })

  it('subscribes a hub listed at authentication without reading membership', () => {
    const c = connect(['hub-1'], async () => ({ hubs: ['hub-1'] }))

    c.subscribe('hub-1')

    expect(c.replies('subscribed')).toEqual(['hub-1'])
    expect(c.lookupUser).not.toHaveBeenCalled()
  })
})
