/**
 * #1136: a rate-limited WebSocket event was being marked 'delivered' in the durable
 * outbox even though publishToHub dropped it — the one safety net meant to redrive a
 * dropped event was recording the drop as a success instead.
 *
 * These tests exercise the REAL publishEvent/drainOutbox against a stubbed
 * EventOutbox and a stubbed ConnectionManager, asserting that:
 *   - a successful publishToHub() marks the outbox row delivered
 *   - a dropped (rate-limited) publishToHub() leaves it pending for redrive
 *     (via markFailed, never markDelivered)
 *
 * NOTE: apps/worker/__tests__/unit/ws-events.test.ts documents that vi.mock of this
 * module in ringing-service.test.ts poisons the module cache for Bun-test style
 * cross-file state. This file instead mocks only the leaf dependency
 * (../../lib/ws-manager's getConnectionManager) and imports the real ws-events.ts —
 * verified to run cleanly alongside the rest of the unit suite.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { KIND_CALL_RING, KIND_MESSAGE_NEW, KIND_CALL_UPDATE } from '@shared/event-kinds'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'
import type { Env } from '../../types'

const mockConnectionManager = {
  publishToHub: vi.fn<(hubId: string, kind: number, payload: string, epoch: number) => boolean>(),
}
/** Flip to null to model a process that never initialised its connection manager. */
const manager = vi.hoisted(() => ({ current: 'present' as 'present' | 'absent' }))

vi.mock('../../lib/ws-manager', () => ({
  getConnectionManager: () => (manager.current === 'present' ? mockConnectionManager : null),
}))

function makeOutbox() {
  return {
    enqueue: vi.fn().mockResolvedValue(1),
    markDelivered: vi.fn().mockResolvedValue(undefined),
    markFailed: vi.fn().mockResolvedValue(undefined),
    drainBatch: vi.fn().mockResolvedValue([]),
  }
}

function makeEnv(): Env {
  // publishEvent drops an event it cannot seal; give it the secret it seals with.
  return { SERVER_SECRET: 'a'.repeat(64) } as Env
}

describe('publishEvent — outbox delivery tracking (#1136)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  it('marks the outbox row delivered when publishToHub succeeds', async () => {
    mockConnectionManager.publishToHub.mockReturnValue(true)
    const { publishEvent, setEventOutbox } = await import('../../lib/ws-events')
    const outbox = makeOutbox()
    setEventOutbox(outbox as never)

    publishEvent(makeEnv(), KIND_CALL_RING, { type: 'call:ring', callId: 'CA-1' }, 'hub-1')
    // publishEvent's outbox path is a fire-and-forget promise chain — flush microtasks.
    await new Promise((r) => setTimeout(r, 0))

    expect(outbox.enqueue).toHaveBeenCalledTimes(1)
    expect(outbox.markDelivered).toHaveBeenCalledWith(1)
    expect(outbox.markFailed).not.toHaveBeenCalled()
  })

  it('does NOT mark delivered — and instead marks failed for redrive — when publishToHub drops the event (rate limited)', async () => {
    mockConnectionManager.publishToHub.mockReturnValue(false)
    const { publishEvent, setEventOutbox } = await import('../../lib/ws-events')
    const outbox = makeOutbox()
    setEventOutbox(outbox as never)

    publishEvent(makeEnv(), KIND_CALL_RING, { type: 'call:ring', callId: 'CA-2' }, 'hub-1')
    await new Promise((r) => setTimeout(r, 0))

    expect(outbox.enqueue).toHaveBeenCalledTimes(1)
    expect(outbox.markDelivered).not.toHaveBeenCalled()
    expect(outbox.markFailed).toHaveBeenCalledWith(1, expect.stringContaining('rate limited'))
  })
})

describe('drainOutbox — redrive tracking (#1136)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  it('marks a drained event delivered when publishToHub succeeds', async () => {
    mockConnectionManager.publishToHub.mockReturnValue(true)
    const { drainOutbox, setEventOutbox } = await import('../../lib/ws-events')
    const outbox = makeOutbox()
    outbox.drainBatch.mockResolvedValue([
      { id: 7, event: { hubId: 'hub-1', kind: KIND_CALL_RING, epoch: 1, payload: 'p' } },
    ])
    setEventOutbox(outbox as never)

    const delivered = await drainOutbox()

    expect(delivered).toBe(1)
    expect(outbox.markDelivered).toHaveBeenCalledWith(7)
    expect(outbox.markFailed).not.toHaveBeenCalled()
  })

  it('leaves a still-rate-limited event pending (markFailed, not markDelivered) rather than counting it delivered', async () => {
    mockConnectionManager.publishToHub.mockReturnValue(false)
    const { drainOutbox, setEventOutbox } = await import('../../lib/ws-events')
    const outbox = makeOutbox()
    outbox.drainBatch.mockResolvedValue([
      { id: 8, event: { hubId: 'hub-1', kind: KIND_CALL_RING, epoch: 1, payload: 'p' } },
    ])
    setEventOutbox(outbox as never)

    const delivered = await drainOutbox()

    expect(delivered).toBe(0)
    expect(outbox.markDelivered).not.toHaveBeenCalled()
    expect(outbox.markFailed).toHaveBeenCalledWith(8, expect.stringContaining('rate limited'))
  })
})

// ---------------------------------------------------------------------------
// Server-side drops are COUNTED, per reason (#2330): the log line alone is what
// made a relay that delivers nothing invisible.
// ---------------------------------------------------------------------------

describe('publishEvent — server-side drops are counted (#2330)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    manager.current = 'present'
    mockConnectionManager.publishToHub.mockReturnValue(true)
  })

  /** Read the series from the SAME module instance publishEvent was loaded with (resetModules above). */
  async function loadWithDropReader() {
    const events = await import('../../lib/ws-events')
    const metrics = await import('../../routes/metrics')
    const read = async (reason: string, kindGroup: string): Promise<number> => {
      const res = await metrics.default.request('/prometheus', { headers: { Authorization: 'Bearer t' } }, { METRICS_SCRAPE_TOKEN: 't' })
      const key = `llamenos_relay_events_dropped_total{reason="${reason}",kindGroup="${kindGroup}"}`
      const line = (await res.text()).split('\n').find((l) => l.startsWith(`${key} `))
      return line ? Number(line.slice(key.length + 1)) : NaN
    }
    return { ...events, read }
  }

  it('an event with no hub is counted as no_hub, under its kind group, and never carries the hub', async () => {
    const { publishEvent, read } = await loadWithDropReader()
    expect(await read('no_hub', 'calls')).toBe(0)
    publishEvent(makeEnv(), KIND_CALL_RING, { type: 'call:ring' }, '')
    expect(await read('no_hub', 'calls')).toBe(1)
  })

  it('a frame that cannot be sealed is counted as seal_failed: no secret, and a secret the crate rejects', async () => {
    const { publishEvent, read } = await loadWithDropReader()
    publishEvent({} as Env, KIND_MESSAGE_NEW, { type: 'message:new' }, 'hub-1')
    publishEvent({ SERVER_SECRET: 'not-hex' } as Env, KIND_MESSAGE_NEW, { type: 'message:new' }, 'hub-1')
    expect(await read('seal_failed', 'messages')).toBe(2)
    expect(mockConnectionManager.publishToHub).not.toHaveBeenCalled()
  })

  it('a missing connection manager is counted as no_connection_manager on the direct path (ephemeral kind: its own group is unknown)', async () => {
    manager.current = 'absent'
    const { publishEvent, read } = await loadWithDropReader()
    publishEvent(makeEnv(), 20001, { type: 'typing' }, 'hub-1')
    expect(await read('no_connection_manager', 'unknown')).toBe(1)
  })

  it('a missing connection manager is counted on the outbox path too, and the row stays pending for redrive', async () => {
    manager.current = 'absent'
    const { publishEvent, setEventOutbox, read } = await loadWithDropReader()
    const outbox = makeOutbox()
    setEventOutbox(outbox as never)

    publishEvent(makeEnv(), KIND_CALL_UPDATE, { type: 'call:update' }, 'hub-1')
    await new Promise((r) => setTimeout(r, 0))

    expect(await read('no_connection_manager', 'calls')).toBe(1)
    expect(outbox.markFailed).toHaveBeenCalledWith(1, expect.stringContaining('no connection manager'))
  })

  it('a failed outbox enqueue is counted as outbox_enqueue_failed, and the in-memory fan-out still happens', async () => {
    const { publishEvent, setEventOutbox, read } = await loadWithDropReader()
    const outbox = makeOutbox()
    outbox.enqueue.mockRejectedValue(new Error('outbox write failed'))
    setEventOutbox(outbox as never)

    publishEvent(makeEnv(), KIND_CALL_RING, { type: 'call:ring' }, 'hub-1')
    await new Promise((r) => setTimeout(r, 0))

    expect(await read('outbox_enqueue_failed', 'calls')).toBe(1)
    expect(mockConnectionManager.publishToHub).toHaveBeenCalledTimes(1)
  })

  it('a rate-limited publish (the manager returned false) counts under none of the four server-side reasons', async () => {
    mockConnectionManager.publishToHub.mockReturnValue(false)
    const { publishEvent, setEventOutbox, read } = await loadWithDropReader()
    setEventOutbox(makeOutbox() as never)

    publishEvent(makeEnv(), KIND_MESSAGE_NEW, { type: 'message:new' }, 'hub-1')
    await new Promise((r) => setTimeout(r, 0))

    for (const reason of ['no_hub', 'seal_failed', 'no_connection_manager', 'outbox_enqueue_failed']) {
      expect(await read(reason, 'messages')).toBe(0)
    }
    // (The manager counts its own rate_limited drop: see ws-manager.test.ts.)
  })
})
