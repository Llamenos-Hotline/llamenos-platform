/**
 * The stuck-call reaper's tick (#3510): archive what is past its TTL, then settle the in-progress
 * calls their provider says are over — through the hub-telephony resolver the scheduler hands it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startStaleCallReaperWorker, stopStaleCallReaperWorker } from '@worker/lib/stale-call-reaper-worker'
import type { CallsService } from '@worker/services/calls'

afterEach(() => {
  stopStaleCallReaperWorker()
  vi.useRealTimers()
})

/** Let the immediate first tick (an async chain) finish. */
const settleTick = () => vi.waitFor(() => undefined)

describe('stale call reaper tick', () => {
  it('reaps first, then reconciles with the resolver it was started with', async () => {
    const order: string[] = []
    const resolver = vi.fn(async () => null)
    const calls = {
      reapStaleCalls: vi.fn(async () => { order.push('reap'); return 0 }),
      purgeExpiredCallHubs: vi.fn(async () => {}),
      reconcileInProgressCalls: vi.fn(async (r: unknown) => {
        order.push('reconcile')
        expect(r).toBe(resolver)
        return { settled: 0, live: 0, unsupported: 0, unanswered: 0 }
      }),
    } as unknown as CallsService

    startStaleCallReaperWorker(calls, resolver)
    await vi.waitFor(() => expect(order).toEqual(['reap', 'reconcile']))
  })

  it('keeps ticking after a reconciliation failure — a provider outage must not stop the reaper', async () => {
    vi.useFakeTimers()
    const reconcile = vi.fn()
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValue({ settled: 0, live: 0, unsupported: 0, unanswered: 0 })
    const calls = {
      reapStaleCalls: vi.fn(async () => 0),
      purgeExpiredCallHubs: vi.fn(async () => {}),
      reconcileInProgressCalls: reconcile,
    } as unknown as CallsService

    startStaleCallReaperWorker(calls, async () => null)
    await vi.advanceTimersByTimeAsync(0)
    expect(reconcile).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
    expect(reconcile).toHaveBeenCalledTimes(2)
    await settleTick()
  })
})
